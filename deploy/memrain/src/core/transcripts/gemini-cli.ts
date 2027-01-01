/**
 * Gemini CLI session logs (`~/.gemini/tmp/<project>/chats/session-*.jsonl`,
 * and the older single-JSON `session-*.json`).
 *
 * The streaming log opens with a metadata record (`sessionId`, `startTime`,
 * `kind`, ...), then one record per message, plus three edit operations the
 * CLI appends instead of rewriting the file: `$set` replaces metadata and the
 * message list, `$patch` updates, removes or reorders messages by id, and
 * `$rewindTo` drops a message and everything after it. The first two say what
 * the model is sent from then on, not what was said: see {@link GeminiLog}.
 * The legacy file is one object with a `messages` array.
 *
 * Only text turns are kept: `user` and `gemini` messages, without thinking
 * parts (`thought: true`), tool calls or tool output; `info`, `error` and
 * `warning` rows are CLI chatter. A sub-agent session (`kind: "subagent"`, or
 * a file one directory below `chats/`) is a prompt another agent wrote, so it
 * is never stamped as the person's own words.
 *
 * Reading the file is the CLI's job (`commands/transcripts.ts`); the checks
 * that refuse a symlinked session or one under a symlinked directory live here.
 */
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { titleFromText } from "./jsonl.ts";
import {
  asRecord,
  EMPTY_SESSION,
  toEpochMs,
  USER_TURNS_MISSING,
  type AdapterResult,
  type TranscriptAdapter,
  type TranscriptMessage,
} from "./types.ts";

type Rec = Record<string, unknown>;

interface GeminiMeta {
  sessionId?: string;
  startTime?: number | null;
  kind?: string;
}

/** Records another vendor's log carries; a Gemini log never has them. */
function isForeignRecord(obj: Rec): boolean {
  if ("parentUuid" in obj || "isSidechain" in obj) return true;
  if (obj["type"] === "session_meta" || obj["type"] === "session" || obj["type"] === "response_item" || obj["type"] === "event_msg") return true;
  if ("chat_messages" in obj || ("mapping" in obj && "current_node" in obj)) return true;
  if (asRecord(obj["message"]) !== null && (obj["type"] === "user" || obj["type"] === "assistant")) return true;
  return false;
}

function isMetadataRecord(obj: Rec): boolean {
  if (isForeignRecord(obj)) return false;
  if (typeof obj["sessionId"] !== "string" || !obj["sessionId"].trim()) return false;
  return (
    typeof obj["projectHash"] === "string" ||
    typeof obj["startTime"] === "string" ||
    typeof obj["lastUpdated"] === "string" ||
    Array.isArray(obj["messages"]) ||
    Array.isArray(obj["directories"]) ||
    typeof obj["kind"] === "string"
  );
}

function isMessageRecord(obj: Rec): boolean {
  if (isForeignRecord(obj)) return false;
  const t = obj["type"];
  if (t === "gemini") return true;
  if (t === "user" || t === "info" || t === "error" || t === "warning") {
    return typeof obj["id"] === "string" || typeof obj["timestamp"] === "string" || obj["content"] !== undefined || obj["displayContent"] !== undefined;
  }
  return false;
}

function isOpRecord(obj: Rec): boolean {
  return asRecord(obj["$set"]) !== null || asRecord(obj["$patch"]) !== null || typeof obj["$rewindTo"] === "string";
}

function partText(part: unknown): string {
  if (typeof part === "string") return part;
  const p = asRecord(part);
  if (!p || p["thought"] === true) return "";
  return typeof p["text"] === "string" ? p["text"] : "";
}

function decode(val: unknown): string {
  if (typeof val === "string") return val.trim();
  if (Array.isArray(val)) return val.map(partText).filter((s) => s.trim().length > 0).join("\n").trim();
  return partText(val).trim();
}

/** `displayContent` stands in only when `content` is missing: a turn whose
 *  content is thinking or a tool call stays a non-text turn. */
function messageText(msg: Rec): string {
  const c = msg["content"];
  return c === undefined || c === null ? decode(msg["displayContent"]) : decode(c);
}

const KNOWN_PART_KEYS = ["functionCall", "functionResponse", "inlineData", "fileData", "executableCode", "codeExecutionResult"];

function isKnownPart(part: unknown): boolean {
  if (typeof part === "string") return true;
  const p = asRecord(part);
  if (!p) return false;
  return typeof p["text"] === "string" || p["thought"] === true || KNOWN_PART_KEYS.some((k) => k in p);
}

/** A turn with no text the adapter understands (thinking, a tool call):
 *  left out on purpose, not unread. */
function isKnownNonTextTurn(msg: Rec): boolean {
  const c = msg["content"];
  if (c === undefined || c === null || c === "") return Array.isArray(msg["toolCalls"]) || Array.isArray(msg["thoughts"]) || c === "";
  if (Array.isArray(c)) return c.every(isKnownPart);
  return isKnownPart(c);
}

function mergeMeta(meta: GeminiMeta, src: Rec): void {
  if (!meta.sessionId && typeof src["sessionId"] === "string" && src["sessionId"].trim()) meta.sessionId = src["sessionId"].trim();
  meta.startTime ??= toEpochMs(src["startTime"]);
  // A later `$set` may name the session a sub-agent's; once any record says
  // so, the session stays one.
  const kind = typeof src["kind"] === "string" ? src["kind"].trim() : "";
  if (kind && (!meta.kind || kind === "subagent")) meta.kind = kind;
}

/** What Gemini CLI has itself answer to the summary it shortens a chat into. */
const SUMMARY_ACK = "Got it. Thanks for the additional context!";

/** Who says what, to tell a copy from a new turn: streamed text is stored in one piece or in several. */
function saidBy(msg: Rec | undefined): string {
  const text = msg?.["type"] === "user" || msg?.["type"] === "gemini" ? messageText(msg).replace(/\s+/g, "") : "";
  return text && `${msg!["type"]}:${text}`;
}

/** A summary the CLI wrote for the model, with its own answer after it. */
function isSummary(msg: Rec | undefined, after: Rec | undefined): boolean {
  if (msg?.["type"] !== "user" || after?.["type"] !== "gemini" || messageText(after) !== SUMMARY_ACK) return false;
  const text = messageText(msg);
  const open = text.indexOf("<state_snapshot>");
  return open >= 0 && text.includes("</state_snapshot>", open);
}

/** The CLI writes a history at once; an answer is never that quick. */
function sameWrite(a: Rec | undefined, b: Rec | undefined): boolean {
  return Math.abs(Date.parse(String(a?.["timestamp"])) - Date.parse(String(b?.["timestamp"]))) <= 50;
}

const idsIn = (list: unknown): string[] => (Array.isArray(list) ? list.filter((id): id is string => typeof id === "string") : []);

/**
 * The turns of one log, in the order they were said. When a chat gets long the
 * CLI replaces its older turns for the model: it writes a summary, its own
 * answer to it and copies of the latest turns as new messages, then removes
 * the old ones (`$patch.removeIds`, or a `$set` list without them). A request
 * that was cancelled is dropped the same way. Those turns were said, so they
 * stay, and the messages that only stand in for them are not turns. Only a
 * rewind the user made takes a turn back.
 */
class GeminiLog {
  readonly turns = new Map<string, Rec>();
  /** What a page saved before may show and must lose, with its id: turns taken back, stand-ins, replaced texts. */
  readonly removed: Array<[string, Rec]> = [];
  /** The ids of `turns` in order, a dropped one still among them, and the place of each that is there: the latest are found from the end. */
  private order: string[] = [];
  private placeOf = new Map<string, number>();
  /** When each message first came. */
  private firstSeen = new Map<string, number>();
  /** A copy's id with the id of the turn it copies; a summary's and its answer's with null. */
  private copyOf = new Map<string, string | null>();
  /** Each message as the log last wrote it. */
  private last = new Map<string, Rec>();
  /** What the model is sent, in that order. */
  private sent = new Set<string>();
  private withoutId = new Map<string, number>();
  private pendingRewind: string | null = null;

  add(msg: Rec): void {
    this.sent.add(this.put(msg));
  }

  private drop(turn: string): void {
    this.removed.push([turn, this.turns.get(turn)!]);
    this.turns.delete(turn);
    this.placeOf.delete(turn);
  }

  /** The text that says more stays, because a list can carry a shortened turn, unless this one was put in its place (`replaces`). */
  private put(msg: Rec, replaces = false): string {
    let id = msg["id"];
    if (typeof id !== "string" || id === "") {
      // Known by what it says and how often, so the same message in a later list is not a new one.
      const key = JSON.stringify([msg["type"], msg["timestamp"], msg["content"], msg["displayContent"]]);
      const nth = this.withoutId.get(key) ?? 0;
      this.withoutId.set(key, nth + 1);
      id = `__msg_${nth}_${key}`;
    }
    this.last.set(id as string, msg);
    if (!this.firstSeen.has(id as string)) this.firstSeen.set(id as string, this.firstSeen.size);
    let turn = id as string;
    const original = this.copyOf.get(turn);
    if (original === null) return turn;
    const newText = replaces && saidBy(msg) !== "";
    if (original !== undefined && newText) turn = original;
    else if (original !== undefined) {
      const [whole, now] = [saidBy(this.turns.get(original)), saidBy(msg)];
      if (now !== "" && (whole === "" || !(now.startsWith(whole) || whole.startsWith(now)))) this.copyOf.delete(turn);
      else if (now.length <= whole.length) return turn;
      else turn = original;
    }
    const earlier = this.turns.get(turn);
    if (earlier && !newText && saidBy(earlier).length > saidBy(msg).length) return id as string;
    if (earlier && saidBy(earlier) !== saidBy(msg)) this.removed.push([turn, earlier]);
    if (!earlier) this.placeOf.set(turn, this.order.push(turn) - 1);
    const keepsTime = earlier !== undefined && (turn !== id || toEpochMs(msg["timestamp"]) === null);
    this.turns.set(turn, keepsTime ? { ...msg, timestamp: earlier["timestamp"] } : msg);
    return id as string;
  }

  setList(list: readonly unknown[]): void {
    this.withoutId.clear();
    const before = [...this.sent];
    this.sent = new Set(list.flatMap((item) => {
      const msg = asRecord(item);
      return msg && isMessageRecord(msg) ? [this.put(msg)] : [];
    }));
    this.replaced(before.filter((id) => !this.sent.has(id)));
  }

  patch(patch: Rec): void {
    for (const raw of [patch, ...(Array.isArray(patch["updates"]) ? patch["updates"] : [])]) {
      const p = asRecord(raw);
      const existing = typeof p?.["id"] === "string" ? this.last.get(p["id"]) : undefined;
      if (!p || !existing) continue;
      this.put({
        ...existing,
        ...(p["content"] !== undefined ? { content: p["content"] } : {}),
        ...(p["displayContent"] !== undefined ? { displayContent: p["displayContent"] } : {}),
        ...(typeof p["timestamp"] === "string" ? { timestamp: p["timestamp"] } : {}),
      }, p["content"] !== undefined || p["displayContent"] !== undefined);
    }
    const gone = [...new Set(idsIn(patch["removeIds"]))].filter((id) => this.sent.has(id)).sort((a, b) => this.firstSeen.get(a)! - this.firstSeen.get(b)!);
    for (const id of gone) this.sent.delete(id);
    this.replaced(gone);
    const order = idsIn(patch["orderIds"]).filter((id) => this.sent.has(id));
    for (const id of order) this.sent.delete(id);
    for (const id of order) this.sent.add(id);
  }

  /** The log as releases before 2027 read it: what the model is sent at its end. */
  sentAtEnd(): Array<[string, Rec]> {
    return [...this.sent].map((id) => [id, this.last.get(id)!]);
  }

  private turnOf(id: string): string | null {
    const original = this.copyOf.get(id);
    return original === undefined ? id : original;
  }

  /** The model is no longer sent `gone`: of the messages written in their place, the ones that only stand in for them go. */
  private replaced(gone: readonly string[]): void {
    const old = gone.map((id) => ({ turn: this.turnOf(id), says: [saidBy(this.last.get(id)), saidBy(this.turns.get(this.turnOf(id) ?? ""))] }))
      .filter((o) => o.says.some((t) => t !== ""));
    if (old.length === 0) return;
    const end = old.reduce((n, o) => Math.max(n, 1 + (this.placeOf.get(o.turn ?? "") ?? -1)), 0);
    const sentIn = (from: number, to?: number) => this.order.slice(from, to).filter((id, i) => this.placeOf.get(id) === from + i && this.sent.has(id));
    const later = sentIn(end);
    const msg = (i: number) => this.turns.get(later[i] ?? "");
    let summary = -1;
    later.forEach((_, i) => { if (isSummary(msg(i), msg(i + 1))) summary = i; });
    const standIn = (id: string, turn: string | null) => {
      this.copyOf.set(id, turn);
      this.drop(id);
    };
    let stop = Math.max(summary, 0) + 1;
    while (stop < later.length && sameWrite(msg(stop - 1), msg(stop))) stop++;
    if (summary >= 0) {
      // Latest first: the copies are of the latest turns.
      const copies = later.slice(summary + 2, stop).reverse().map((id) => ({ id, says: saidBy(this.turns.get(id)) }));
      for (const id of later.slice(summary, summary + 2)) standIn(id, null);
      const free = new Map<string, typeof old>();
      for (const o of old) {
        if (o.turn === null) continue;
        for (const text of new Set(o.says)) {
          const same = free.get(text);
          if (same) same.push(o);
          else if (text !== "") free.set(text, [o]);
        }
      }
      const copied = new Set<(typeof old)[number]>();
      for (const { id, says } of copies) {
        const same = free.get(says) ?? [];
        let o = same.pop();
        while (o !== undefined && copied.has(o)) o = same.pop();
        if (o === undefined) continue;
        copied.add(o);
        standIn(id, o.turn);
      }
      return;
    }
    // No summary: a stand-in only when the whole history was written once more.
    const again = later.filter((id) => saidBy(this.turns.get(id)) !== "");
    if (old.length < 2 || stop < later.length || again.length !== old.length || sentIn(0, end).length > 0) return;
    if (again.every((id, i) => old[i]!.says.includes(saidBy(this.turns.get(id))))) again.forEach((id, i) => standIn(id, old[i]!.turn));
  }

  rewindTo(id: string): void {
    this.pendingRewind = id;
  }

  /**
   * Called with every record before it is applied, and without one at the end.
   * The CLI also writes `$rewindTo` for a request that was cancelled or
   * failed, and then, never after the user's own rewind, a `$set` of nothing
   * but the time: what was said stays said.
   */
  next(record?: Rec | null): void {
    const id = this.pendingRewind;
    this.pendingRewind = null;
    if (id === null || !this.sent.has(id)) return;
    const sent = [...this.sent];
    const back = sent.slice(sent.indexOf(id)).map((b) => this.turnOf(b));
    this.sent = new Set(sent.slice(0, sent.indexOf(id)));
    if (Object.keys(asRecord(record?.["$set"]) ?? {}).join() === "lastUpdated") return;
    const first = back.find((turn) => turn !== null && this.turns.has(turn));
    if (first === undefined) return;
    const still = new Set([...this.sent].map((s) => this.turnOf(s)));
    let found = false;
    for (const turn of [...this.turns.keys()]) {
      found ||= turn === first;
      if (found && !still.has(turn)) this.drop(turn);
    }
  }
}

function toTurn(id: string, msg: Rec, speaker: "User" | "Gemini", text: string): TranscriptMessage {
  return { id: id.startsWith("__msg_") ? "" : id, role: speaker === "User" ? "user" : "assistant", speaker, text, ts: toEpochMs(msg["timestamp"]) };
}

export function parseGeminiCliSession(records: readonly unknown[]): AdapterResult {
  const meta: GeminiMeta = {};
  const log = new GeminiLog();
  let recognized = false;
  let unreadable = 0;
  for (const raw of records) {
    const obj = asRecord(raw);
    log.next(obj);
    if (!obj) { unreadable++; continue; }
    if (isMetadataRecord(obj)) {
      recognized = true;
      mergeMeta(meta, obj);
      if (Array.isArray(obj["messages"])) log.setList(obj["messages"]);
      continue;
    }
    const set = asRecord(obj["$set"]);
    if (set) {
      recognized = true;
      mergeMeta(meta, set);
      if (Array.isArray(set["messages"])) log.setList(set["messages"]);
      continue;
    }
    if (typeof obj["$rewindTo"] === "string") {
      recognized = true;
      log.rewindTo(obj["$rewindTo"]);
      continue;
    }
    const patch = asRecord(obj["$patch"]);
    if (patch) {
      recognized = true;
      log.patch(patch);
      continue;
    }
    if (isMessageRecord(obj)) {
      recognized = true;
      log.add(obj);
      continue;
    }
    unreadable++;
  }
  log.next();

  const id = meta.sessionId ?? null;
  if (!recognized || id === null) {
    return { sessions: [], skipped: [{ index: 0, ...(id !== null ? { id } : {}), reason: "no gemini-cli session metadata" }], skippedMessages: 0 };
  }

  const turns: TranscriptMessage[] = [];
  const removed = log.removed.flatMap(([key, msg]) => {
    const text = msg["type"] === "user" || msg["type"] === "gemini" ? messageText(msg) : "";
    return text ? [toTurn(key, msg, msg["type"] === "user" ? "User" : "Gemini", text)] : [];
  });
  const said = [...log.turns];
  let skippedMessages = 0;
  let malformed = 0;
  for (const [i, [key, msg]] of said.entries()) {
    const type = msg["type"];
    if (type !== "user" && type !== "gemini") { skippedMessages++; continue; }
    const text = messageText(msg);
    if (!text) {
      skippedMessages++;
      if (!isKnownNonTextTurn(msg)) malformed++;
      continue;
    }
    // All that is left of turns the log no longer holds, and not the person's words.
    const lone = isSummary(msg, said[i + 1]?.[1]);
    if (lone) removed.push(toTurn(key, msg, "User", text));
    turns.push(toTurn(key, msg, type === "user" && !lone ? "User" : "Gemini", text));
  }

  if (turns.length === 0) {
    return { sessions: [], skipped: [{ index: 0, id, reason: malformed > 0 || unreadable > 0 ? "no user or assistant text" : EMPTY_SESSION }], skippedMessages };
  }
  const before = log.sentAtEnd().flatMap(([key, msg]) => {
    const text = msg["type"] === "user" || msg["type"] === "gemini" ? messageText(msg) : "";
    return text ? [toTurn(key, msg, msg["type"] === "user" ? "User" : "Gemini", text)] : [];
  });
  const subagent = meta.kind === "subagent";
  const reading = (said: TranscriptMessage[]) => ({
    title: titleFromText(said.find((t) => t.role === "user")?.text),
    startedAt: meta.startTime ?? said.find((t) => t.ts !== null)?.ts ?? null,
    messages: said,
    ...(subagent ? {} : { ownerBasis: "session_user" as const }),
  });
  if (!turns.some((t) => t.role === "user")) {
    return subagent
      ? { sessions: [], skipped: [{ index: 0, id, reason: "subagent session" }], skippedMessages }
      : { sessions: [], skipped: [{ index: 0, id, reason: USER_TURNS_MISSING }], skippedMessages };
  }
  return {
    sessions: [
      {
        format: "gemini-cli",
        id,
        ...reading(turns),
        ...(removed.length > 0 ? { removed } : {}),
        ...(before.some((t) => t.role === "user") && JSON.stringify(before) !== JSON.stringify(turns) ? { earlier: reading(before) } : {}),
      },
    ],
    skipped: [],
    skippedMessages: skippedMessages + unreadable,
  };
}

export const geminiCliAdapter: TranscriptAdapter = {
  format: "gemini-cli",
  detect: (items) => {
    for (const it of items) {
      const r = asRecord(it);
      if (!r) continue;
      if (isForeignRecord(r)) return false;
      if (isMetadataRecord(r) || isOpRecord(r)) return true;
      if (r["type"] === "gemini") return true;
    }
    return false;
  },
  parse: parseGeminiCliSession,
};

/** A legacy single-JSON session: one object carrying `sessionId` and `messages`. */
export function isLegacyGeminiSession(data: unknown): boolean {
  const r = asRecord(data);
  return r !== null && Array.isArray(r["messages"]) && isMetadataRecord(r);
}

interface ChatAncestry {
  tmpDir: string;
  /** Every directory from `tmp/` down to the file's own folder, in order. */
  dirs: string[];
  subagent: boolean;
}

/**
 * `<tmp>/<project>/chats/<file>`; a file in any folder below `chats/` is a
 * sub-agent's (the CLI writes them one level down, `chats/<parent>/<file>`).
 * Null when the path has no `tmp/<project>/chats/` above the file.
 */
function chatAncestry(file: string): ChatAncestry | null {
  const below: string[] = [];
  let dir = dirname(file);
  while (basename(dir) !== "chats") {
    const up = dirname(dir);
    if (up === dir) return null;
    below.unshift(dir);
    dir = up;
  }
  const chatsDir = dir;
  const projectDir = dirname(chatsDir);
  const tmpDir = dirname(projectDir);
  if (basename(tmpDir) !== "tmp" || tmpDir === projectDir) return null;
  return { tmpDir, dirs: [tmpDir, projectDir, chatsDir, ...below], subagent: below.length > 0 };
}

/** True for a path shaped like `<tmp>/<project>/chats/[<parent>/]<file>`. */
export function isGeminiChatPath(file: string): boolean {
  return chatAncestry(resolve(file)) !== null;
}

/** True for a file in a folder below `chats/`: a sub-agent's log. */
export function isGeminiSubagentPath(file: string): boolean {
  return chatAncestry(resolve(file))?.subagent === true;
}

/**
 * Why a Gemini CLI session file must not be read, or the identity of the file
 * the check saw (the read must open that same file). The file must not be a
 * symlink, no directory between it and `tmp/` may be one, and its real path
 * must stay under the real `tmp/`: a link planted in the chats tree would
 * otherwise import whatever file it points at. A path with a `..` step is
 * refused outright, so the lexical `tmp/` folder is the one a read reaches.
 */
export function geminiSessionRefusal(file: string): string | { dev: number; ino: number } {
  // The OS follows a link before `..` and path.resolve does not: refuse the
  // step rather than reason about which of the two a read would take.
  if (file.split(/[/\\]/).includes("..")) return `${file} has a ".." step; give the Gemini CLI session path without one`;
  let id: { dev: number; ino: number };
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink()) return `${file} is a symlink; a Gemini CLI session is read only from a regular file`;
    if (!st.isFile()) return `${file} is not a regular file`;
    id = { dev: st.dev, ino: st.ino };
  } catch (e) {
    return `cannot read ${file}: ${e instanceof Error ? e.message : String(e)}`;
  }
  const a = chatAncestry(resolve(file));
  if (!a) return id;
  for (const d of a.dirs) {
    try {
      const st = lstatSync(d);
      if (st.isSymbolicLink()) return `${d} is a symlink; refusing the Gemini CLI session under it`;
      if (!st.isDirectory()) return `${d} is not a directory`;
    } catch (e) {
      return `cannot read ${d}: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  try {
    const rel = relative(realpathSync.native(a.tmpDir), realpathSync.native(file));
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return `${file} resolves outside the Gemini CLI tmp directory`;
  } catch (e) {
    return `cannot resolve ${file}: ${e instanceof Error ? e.message : String(e)}`;
  }
  return id;
}

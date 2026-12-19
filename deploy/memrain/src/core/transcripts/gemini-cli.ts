/**
 * Gemini CLI session logs (`~/.gemini/tmp/<project>/chats/session-*.jsonl`,
 * and the older single-JSON `session-*.json`).
 *
 * The streaming log opens with a metadata record (`sessionId`, `startTime`,
 * `kind`, ...), then one record per message, plus three edit operations the
 * CLI appends instead of rewriting the file: `$set` replaces metadata and the
 * whole message list, `$patch` updates, removes or reorders messages by id,
 * and `$rewindTo` drops a message and everything after it (the user rewound
 * the conversation). The legacy file is one object with a `messages` array.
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

function applyPatch(messages: Map<string, Rec>, patch: Rec): void {
  const applyOne = (p: Rec) => {
    if (typeof p["id"] !== "string") return;
    const existing = messages.get(p["id"]);
    if (!existing) return;
    const next: Rec = { ...existing };
    if (p["content"] !== undefined) next["content"] = p["content"];
    if (p["displayContent"] !== undefined) next["displayContent"] = p["displayContent"];
    if (typeof p["timestamp"] === "string") next["timestamp"] = p["timestamp"];
    messages.set(p["id"], next);
  };
  if (typeof patch["id"] === "string") applyOne(patch);
  if (Array.isArray(patch["updates"])) for (const u of patch["updates"]) { const r = asRecord(u); if (r) applyOne(r); }
  if (Array.isArray(patch["removeIds"])) for (const id of patch["removeIds"]) if (typeof id === "string") messages.delete(id);
  if (Array.isArray(patch["orderIds"])) {
    const seen = new Set<string>();
    const ordered: Array<[string, Rec]> = [];
    for (const id of patch["orderIds"]) {
      if (typeof id === "string" && messages.has(id) && !seen.has(id)) {
        seen.add(id);
        ordered.push([id, messages.get(id)!]);
      }
    }
    const rest = [...messages.entries()].filter(([k]) => !seen.has(k));
    messages.clear();
    for (const [k, v] of [...rest, ...ordered]) messages.set(k, v);
  }
}

/** `$rewindTo: id` drops that message and everything written after it. */
function applyRewind(messages: Map<string, Rec>, rewindId: string): void {
  let found = false;
  for (const id of [...messages.keys()]) {
    if (id === rewindId) found = true;
    if (found) messages.delete(id);
  }
}

export function parseGeminiCliSession(records: readonly unknown[]): AdapterResult {
  const meta: GeminiMeta = {};
  const messages = new Map<string, Rec>();
  let synthetic = 0;
  let recognized = false;
  let unreadable = 0;
  const put = (msg: Rec) => {
    const id = typeof msg["id"] === "string" && msg["id"] ? msg["id"] : `__msg_${synthetic++}`;
    messages.set(id, msg);
  };
  const setAll = (arr: unknown[]) => {
    messages.clear();
    for (const it of arr) { const r = asRecord(it); if (r && isMessageRecord(r)) put(r); }
  };

  for (const raw of records) {
    const obj = asRecord(raw);
    if (!obj) { unreadable++; continue; }
    if (isMetadataRecord(obj)) {
      recognized = true;
      mergeMeta(meta, obj);
      if (Array.isArray(obj["messages"])) setAll(obj["messages"]);
      continue;
    }
    const set = asRecord(obj["$set"]);
    if (set) {
      recognized = true;
      mergeMeta(meta, set);
      if (Array.isArray(set["messages"])) setAll(set["messages"]);
      continue;
    }
    if (typeof obj["$rewindTo"] === "string") {
      recognized = true;
      applyRewind(messages, obj["$rewindTo"]);
      continue;
    }
    const patch = asRecord(obj["$patch"]);
    if (patch) {
      recognized = true;
      applyPatch(messages, patch);
      continue;
    }
    if (isMessageRecord(obj)) {
      recognized = true;
      put(obj);
      continue;
    }
    unreadable++;
  }

  const id = meta.sessionId ?? null;
  if (!recognized || id === null) {
    return { sessions: [], skipped: [{ index: 0, ...(id !== null ? { id } : {}), reason: "no gemini-cli session metadata" }], skippedMessages: 0 };
  }

  const turns: TranscriptMessage[] = [];
  let skippedMessages = 0;
  let malformed = 0;
  for (const [key, msg] of messages) {
    const type = msg["type"];
    if (type !== "user" && type !== "gemini") { skippedMessages++; continue; }
    const text = messageText(msg);
    if (!text) {
      skippedMessages++;
      if (!isKnownNonTextTurn(msg)) malformed++;
      continue;
    }
    turns.push({
      id: key.startsWith("__msg_") ? "" : key,
      role: type === "user" ? "user" : "assistant",
      speaker: type === "user" ? "User" : "Gemini",
      text,
      ts: toEpochMs(msg["timestamp"]),
    });
  }

  if (turns.length === 0) {
    return { sessions: [], skipped: [{ index: 0, id, reason: malformed > 0 || unreadable > 0 ? "no user or assistant text" : EMPTY_SESSION }], skippedMessages };
  }
  const subagent = meta.kind === "subagent";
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
        title: titleFromText(turns.find((t) => t.role === "user")?.text),
        startedAt: meta.startTime ?? turns.find((t) => t.ts !== null)?.ts ?? null,
        messages: turns,
        ...(subagent ? {} : { ownerBasis: "session_user" as const }),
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

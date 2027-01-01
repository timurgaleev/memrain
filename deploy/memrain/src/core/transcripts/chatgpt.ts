/**
 * ChatGPT data export (`conversations.json`). Each conversation is a tree:
 * `mapping` holds every node, `parent`/`children` link them, and a regenerated
 * answer is a sibling branch. `current_node` names the leaf the user last saw,
 * so walking parent pointers up from it yields exactly the chosen branch.
 * Sorting the whole mapping by time would interleave abandoned answers; they
 * are named as taken back, so a page that still shows one loses it.
 *
 * A spoken turn is an `audio_transcription` part. A canvas document is a call
 * to the canvas tool that carries the whole text; an edit of a passage in it
 * and a comment on it are not shown.
 */
import {
  asRecord,
  toEpochMs,
  type AdapterResult,
  type TranscriptAdapter,
  type TranscriptMessage,
  type TranscriptSession,
} from "./types.ts";

type Node = Record<string, unknown>;

const TEXT_CONTENT_TYPES = new Set(["text", "multimodal_text"]);

function nodeMessage(node: Node): Record<string, unknown> | null {
  return asRecord(node["message"]);
}

function messageTime(node: Node): number | null {
  const m = nodeMessage(node);
  return m ? toEpochMs(m["create_time"]) : null;
}

/** Every node with a message that no other node follows. */
function leaves(mapping: Record<string, unknown>): Array<[string, Node]> {
  return Object.entries(mapping).flatMap(([id, raw]) => {
    const node = asRecord(raw);
    if (!node || !nodeMessage(node)) return [];
    const children = Array.isArray(node["children"]) ? node["children"] : [];
    return children.some((c) => typeof c === "string" && asRecord(mapping[c]) !== null) ? [] : [[id, node] as [string, Node]];
  });
}

/** The leaf with the newest message time; the last one seen on a tie. */
function latestLeaf(mapping: Record<string, unknown>): string | null {
  let best: string | null = null;
  let bestTs = -Infinity;
  for (const [id, node] of leaves(mapping)) {
    const ts = messageTime(node) ?? -1;
    if (ts >= bestTs) {
      bestTs = ts;
      best = id;
    }
  }
  return best;
}

/** What was read of a conversation so far. */
interface Reading {
  /** Every node read, with the canvas document open after it. */
  canvas: Map<Node, Canvas>;
  /** Turns releases before 2027 did not read: spoken ones and canvas documents. */
  late: Set<TranscriptMessage>;
}

/** The turns of each node from the root to `leaf` that was not read before. Stops at a missing parent (orphan) or
 *  a node already visited (cycle) instead of throwing. */
function readBranch(mapping: Record<string, unknown>, leaf: string, read: Reading): Array<TranscriptMessage[] | null> {
  const path: Node[] = [];
  const seen = new Set<string>();
  let canvas: Canvas = {};
  let cur: string | null = leaf;
  while (cur !== null && !seen.has(cur)) {
    const node = asRecord(mapping[cur]);
    if (!node) break;
    const open = read.canvas.get(node);
    if (open !== undefined) {
      canvas = open;
      break;
    }
    seen.add(cur);
    path.push(node);
    const parent = node["parent"];
    cur = typeof parent === "string" ? parent : null;
  }
  return path.reverse().map((node) => {
    canvas = { ...canvas };
    read.canvas.set(node, canvas);
    return nodeTurns(node, canvas, read.late);
  });
}

function contentParts(message: Record<string, unknown>): unknown[] {
  const parts = asRecord(message["content"])?.["parts"];
  return Array.isArray(parts) ? parts : [];
}

function messageText(message: Record<string, unknown>): string {
  const type = asRecord(message["content"])?.["content_type"];
  if (typeof type !== "string" || !TEXT_CONTENT_TYPES.has(type)) return "";
  return contentParts(message).filter((p): p is string => typeof p === "string").join("\n").trim();
}

/** What was said aloud in a message. ChatGPT's words (`direction: "out"`) are its own, whoever the message is filed under. */
function spokenTurns(message: Record<string, unknown>, role: "user" | "assistant"): Array<Pick<TranscriptMessage, "role" | "text">> {
  const parts = contentParts(message);
  const written = new Set(parts.filter((p) => typeof p === "string").map((p) => p.trim()));
  const turns: Array<Pick<TranscriptMessage, "role" | "text">> = [];
  for (const raw of parts) {
    const part = asRecord(raw);
    const text = part?.["content_type"] === "audio_transcription" && typeof part["text"] === "string" ? part["text"].trim() : "";
    if (text === "" || written.has(text)) continue;
    const speaker = part!["direction"] === "out" ? "assistant" : role;
    const last = turns.at(-1);
    if (last?.role === speaker) last.text += `\n${text}`;
    else turns.push({ role: speaker, text });
  }
  return turns;
}

/** The canvas document last created on a branch: a later rewrite of it does not name it. */
interface Canvas { name?: string; type?: string }

const oneLine = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

/** The document a call to the canvas tool carries whole, or "" for any other call. */
function canvasText(message: Record<string, unknown>, canvas: Canvas): string {
  const creates = message["recipient"] === "canmore.create_textdoc";
  if (!creates && message["recipient"] !== "canmore.update_textdoc") return "";
  const inText = asRecord(message["content"])?.["text"];
  let call: Record<string, unknown> | null;
  try {
    call = asRecord(JSON.parse(typeof inText === "string" ? inText : contentParts(message).filter((p) => typeof p === "string").join("")));
  } catch {
    call = null;
  }
  const updates = Array.isArray(call?.["updates"]) ? call["updates"] : [];
  const rewrite = updates.length === 1 ? asRecord(updates[0]) : null;
  const body = creates ? call?.["content"] : rewrite?.["pattern"] === ".*" ? rewrite["replacement"] : null;
  if (creates) Object.assign(canvas, { name: oneLine(call?.["name"]), type: oneLine(call?.["type"]) });
  if (typeof body !== "string" || body.trim() === "") return "";
  const heading = `Canvas${canvas.name ? `: ${canvas.name}` : ""}${creates ? "" : " (edited)"}`;
  const language = /^code\/([\w+#.-]+)$/.exec(canvas.type ?? "")?.[1];
  if (language === undefined) return `${heading}\n\n${body.trim()}`;
  const fence = "`".repeat(Math.max(2, ...Array.from(body.matchAll(/`+/g), (m) => m[0].length)) + 1);
  return `${heading}\n\n${fence}${language}\n${body.trimEnd()}\n${fence}`;
}

function isHidden(message: Record<string, unknown>): boolean {
  const meta = asRecord(message["metadata"]);
  return meta?.["is_visually_hidden_from_conversation"] === true;
}

/** The turns of one node. Empty for a message that is none; null for the synthetic root, which carries no message at all. */
function nodeTurns(node: Node, canvas: Canvas, late: Set<TranscriptMessage>): TranscriptMessage[] | null {
  const message = nodeMessage(node);
  if (!message) return null;
  const role = asRecord(message["author"])?.["role"];
  if ((role !== "user" && role !== "assistant") || isHidden(message)) return [];
  // An assistant turn addressed to a tool is a tool call, not an answer.
  const recipient = message["recipient"];
  const toTool = typeof recipient === "string" && recipient !== "all";
  const written = { role, text: toTool ? "" : messageText(message) } as const;
  const turns = [written, ...(toTool ? [{ role, text: role === "assistant" ? canvasText(message, canvas) : "" } as const] : spokenTurns(message, role))];
  const id = typeof message["id"] === "string" ? message["id"] : typeof node["id"] === "string" ? node["id"] : "";
  const ts = toEpochMs(message["create_time"]);
  return turns.filter((t) => t.text !== "").map((t) => {
    const turn: TranscriptMessage = { id, role: t.role, speaker: t.role === "user" ? "User" : "ChatGPT", text: t.text, ts };
    if (t !== written) late.add(turn);
    return turn;
  });
}

function conversationId(conv: Record<string, unknown>): string | null {
  for (const k of ["conversation_id", "id"]) {
    const v = conv[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

export function parseChatGptExport(items: readonly unknown[]): AdapterResult {
  const sessions: TranscriptSession[] = [];
  const skipped: AdapterResult["skipped"] = [];
  let skippedMessages = 0;
  items.forEach((raw, index) => {
    const conv = asRecord(raw);
    const mapping = conv ? asRecord(conv["mapping"]) : null;
    if (!conv || !mapping) {
      skipped.push({ index, reason: "no mapping" });
      return;
    }
    const id = conversationId(conv);
    if (id === null) {
      skipped.push({ index, reason: "no conversation id" });
      return;
    }
    const current = conv["current_node"];
    const leaf =
      typeof current === "string" && asRecord(mapping[current]) !== null ? current : latestLeaf(mapping);
    if (leaf === null) {
      skipped.push({ index, id, reason: "no messages" });
      return;
    }
    const messages: TranscriptMessage[] = [];
    const read: Reading = { canvas: new Map(), late: new Set() };
    for (const turns of readBranch(mapping, leaf, read)) {
      if (turns?.length === 0) skippedMessages++;
      messages.push(...(turns ?? []));
    }
    if (messages.length === 0) {
      skipped.push({ index, id, reason: "no user or assistant text" });
      return;
    }
    // The turns of every branch but the chosen one: answers generated anew, questions edited.
    const removed = leaves(mapping).flatMap(([id]) => readBranch(mapping, id, read).flatMap((turns) => turns ?? []));
    const title = typeof conv["title"] === "string" && conv["title"].trim() ? conv["title"].trim() : null;
    const reading = (turns: TranscriptMessage[]) => ({
      title,
      startedAt: toEpochMs(conv["create_time"]) ?? turns.find((m) => m.ts !== null)?.ts ?? null,
      messages: turns,
      // An export holds the account holder's own conversations: the user turns are theirs.
      ownerBasis: "export_user" as const,
    });
    const before = messages.filter((m) => !read.late.has(m));
    sessions.push({
      format: "chatgpt",
      id,
      ...reading(messages),
      ...(removed.length > 0 ? { removed } : {}),
      ...(before.length > 0 && before.length < messages.length ? { earlier: reading(before) } : {}),
    });
  });
  return { sessions, skipped, skippedMessages };
}

export const chatGptAdapter: TranscriptAdapter = {
  format: "chatgpt",
  detect: (items) =>
    items.some((it) => {
      const r = asRecord(it);
      return r !== null && asRecord(r["mapping"]) !== null && "current_node" in r;
    }),
  parse: parseChatGptExport,
};

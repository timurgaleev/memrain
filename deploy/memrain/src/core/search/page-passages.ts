/**
 * Page text for the passages a search result shows: each page's row carries the
 * paragraphs that match the question best (question-passages.ts) in place of
 * the one chunk it was ranked by, and the first conversation comes whole while
 * it is short. Runs on hits that already passed every fence of the call.
 *
 * Every page is re-authorized here (source scope, visible document, folder
 * rules) and only the hit's own document is read, in ONE query for all hits. A
 * page that read does not return, and a failed read, keeps its chunk. Code is
 * left as it is: a symbol is its own passage.
 */
import type { Engine } from "../engine/interface.ts";
import { andSourceScope } from "../source-scope.ts";
import { visibilityClause } from "../visibility.ts";
import { overlapLength } from "./chunk-windows.ts";
import { pageFilterClauses } from "./filters.ts";
import { choosePassages, passageRoom, SEARCH_PASSAGES, type PassagePiece } from "./question-passages.ts";
import { cutMark } from "./snippet-cap.ts";

/** Pages read around their chunk; a lower row chooses among the passages of its own chunk. */
const READ_PAGES = 10;
/** Chunks read on each side of a ranked one. */
const READ_RADIUS = 6;
const LONG_LINE_CHARS = 500;
/** What a cut between words may add to a part, so that no single word is left over at the end. */
const WORD_ROOM = 20;
export const OMITTED = "[\u2026]";

const CONVERSATION_TYPES = ["conversation", "connector-chat", "connector-meeting", "meeting", "email", "connector-mail"];
/** `**Ana:** …`, `Ana (10:02): …`: a turn in a chat or a transcript. */
const TURN = /^(?:\*\*)?([\p{L}\p{N}][^:\n*]{0,60}):(?:\*\*)?(?=\s|$)/u;

interface PageChunk { doc: string; chunk_id: string; at: number; content: string; conversation: boolean }

async function readPages(
  engine: Engine, asked: ReadonlyArray<{ id: string; radius: number }>, sourceIds: readonly string[] | undefined,
): Promise<Map<string, PageChunk[]>> {
  const params: unknown[] = [asked.map((a) => a.id), asked.map((a) => a.radius)];
  const scope = andSourceScope("d.source_id", sourceIds, params);
  const typed = pageFilterClauses(params, { types: CONVERSATION_TYPES });
  const { rows } = await engine.query<Omit<PageChunk, "at"> & { at: number | string }>(
    `WITH hit AS (
       SELECT c.document_id, c.chunk_index, a.radius, (a.radius > 0${typed}) AS conversation
         FROM unnest($1::text[], $2::int[]) AS a(id, radius)
              JOIN chunks c ON c.id = a.id JOIN documents d ON d.id = c.document_id
        WHERE c.language IS NULL AND ${visibilityClause("d")}${scope}
     )
     SELECT DISTINCT ON (n.document_id, n.chunk_index) n.document_id AS doc, n.id AS chunk_id, n.chunk_index AS at, n.content, h.conversation
       FROM hit h JOIN chunks n ON n.document_id = h.document_id
      WHERE n.chunk_index BETWEEN h.chunk_index - h.radius AND h.chunk_index + h.radius AND n.language IS NULL
      ORDER BY n.document_id, n.chunk_index, n.id COLLATE "C"`,
    params,
  );
  const out = new Map<string, PageChunk[]>();
  for (const row of rows) {
    const own = out.get(row.doc) ?? [];
    own.push({ ...row, at: Number(row.at) });
    out.set(row.doc, own);
  }
  return out;
}

/** A text without a place to cut it, in parts of about one size and at most `most`, between words where it has them. */
function evenParts(text: string, most: number): string[] {
  const size = Math.min(most, Math.ceil(text.length / Math.ceil(text.length / most)) + WORD_ROOM);
  return text.match(new RegExp(`[\\s\\S]{1,${size}}(?=\\s|$)|[\\s\\S]{1,${size}}`, "gu"))!;
}

/** A page's chunks as one text, the overlap each repeats dropped, cut into lines of at most `most` characters; `ranked` are the lines of the hits' own chunks. */
function piecesOf(chunks: readonly PageChunk[], hits: ReadonlySet<string>, most: number): { pieces: PassagePiece[]; ranked: Set<number> } {
  const pieces: PassagePiece[] = [];
  const ranked = new Set<number>();
  const spans: Array<[number, number]> = [];
  let text = "";
  let run = 0;
  let base = 0;
  const flush = () => {
    let at = base;
    for (const line of text.split(/(?<=\n)/)) {
      const parts = line.length > LONG_LINE_CHARS ? line.split(/(?<=[.!?\u2026\u3002\uFF01\uFF1F])(?=[\s\u3040-\u9FFF])/u) : [line];
      parts.flatMap((part) => (part.length > most ? evenParts(part, most) : [part])).forEach((part, i) => {
        if (spans.some(([from, to]) => at < to && at + part.length > from)) ranked.add(pieces.length);
        pieces.push({ text: part, run, heading: i === 0 ? /^#{1,6}(?=\s)/.exec(part)?.[0].length ?? 0 : 0, speaker: i === 0 ? TURN.exec(part)?.[1] ?? null : null });
        at += part.length;
      });
    }
    base = at;
    spans.length = 0;
    text = "";
  };
  chunks.forEach((c, i) => {
    if (i > 0 && c.at !== chunks[i - 1]!.at + 1) { flush(); run++; }
    const shared = overlapLength(text, c.content);
    if (text && shared === 0) text += "\n\n";
    const from = base + text.length - shared;
    text += c.content.slice(shared);
    if (hits.has(c.chunk_id)) spans.push([from, base + text.length]);
  });
  flush();
  return { pieces, ranked };
}

/** The shown pieces in page order, a mark where something between two of them was left out. */
function shownText(pieces: readonly PassagePiece[], shown: ReadonlySet<number>): string {
  let out = "";
  let last = -1;
  for (const i of [...shown].sort((a, b) => a - b)) {
    if (last >= 0 && i !== last + 1) out = `${out.trimEnd()}\n\n${OMITTED}\n\n`;
    out += pieces[i]!.text;
    last = i;
  }
  return out.trim();
}

export interface PassageOptions {
  sourceIds?: readonly string[];
  /** The installation's own limit per row (MEMRAIN_SEARCH_SNIPPET_CHARS); 0 for none. */
  maxChars?: number;
  /** What the whole answer may hold, in tokens: a conversation never takes more than half of it. */
  budget?: number;
  /** False for a text that must not be cut, such as one holding a credential a cut would hide from the redaction. */
  mayCut?: (text: string) => boolean;
}

/**
 * `hits` with the matching passages as their `content`. A page found by several
 * of its chunks keeps one row, at its best place. `more_matches` counts the
 * passages that match about as well and were left out for size.
 */
export async function withMatchingPassages<T extends { chunkId: string; documentId: string; content: string; sourcePath: string; source_id?: string | null }>(
  engine: Engine, hits: readonly T[], query: string, opts: PassageOptions = {},
): Promise<Array<T & { more_matches?: number }>> {
  const byDoc = new Map<string, T[]>();
  for (const h of hits) byDoc.set(h.documentId, [...(byDoc.get(h.documentId) ?? []), h]);
  const docs = [...byDoc.keys()];
  if (docs.length === 0 || !query.trim()) return [...hits];
  let pages: Map<string, PageChunk[]>;
  try {
    pages = await readPages(engine, docs.flatMap((d, rank) =>
      byDoc.get(d)!.map((h) => ({ id: h.chunkId, radius: rank < READ_PAGES ? READ_RADIUS : 0 }))), opts.sourceIds);
  } catch {
    // Without the page text every row keeps the chunk it was ranked by.
    return [...hits];
  }
  const cap = opts.maxChars && opts.maxChars > 0 ? opts.maxChars : Number.POSITIVE_INFINITY;
  // A tenth stays free for the omission marks, so the cut that enforces the limit has nothing to take.
  const most = Math.max(1, Math.floor(cap * 0.9));
  const chatRoom = Math.min(SEARCH_PASSAGES.chat, cap, (opts.budget ?? Number.POSITIVE_INFINITY) * 2);
  const firstChat = docs.find((d) => pages.get(d)?.[0]?.conversation);
  const out = new Map<T, (T & { more_matches?: number }) | null>();
  for (const [rank, doc] of docs.entries()) {
    const own = byDoc.get(doc)!;
    const chunks = pages.get(doc);
    const ids = new Set(own.map((h) => h.chunkId));
    if (!chunks || !own.every((h) => chunks.some((c) => c.chunk_id === h.chunkId))) continue;
    const { pieces, ranked } = piecesOf(chunks, ids, most);
    const whole = pieces.map((p) => p.text).join("");
    if (opts.mayCut && !opts.mayCut(whole)) continue;
    // Whole means from the first chunk to the last: the read would have returned one more on each side.
    const last = Math.max(...chunks.filter((c) => ids.has(c.chunk_id)).map((c) => c.at));
    const complete = chunks[0]!.at === 0 && chunks.at(-1)!.at < last + READ_RADIUS && pieces.every((p) => p.run === 0);
    const room = passageRoom(SEARCH_PASSAGES, rank, most);
    const { shown, more } = doc === firstChat && complete && whole.length <= chatRoom
      ? { shown: new Set(pieces.keys()), more: 0 }
      : choosePassages(pieces, query, ranked, { ...room, most, ranked: room.ranked === true && cap === Number.POSITIVE_INFINITY });
    const content = shownText(pieces, shown);
    if (!content) continue;
    const cut = cap !== Number.POSITIVE_INFINITY && shown.size < pieces.length;
    own.forEach((h, i) => out.set(h, i > 0 ? null : { ...h, content, ...(cut ? cutMark(h, opts.sourceIds) : {}), ...(more > 0 ? { more_matches: more } : {}) }));
  }
  return hits.flatMap((h) => {
    const row = out.get(h);
    return row === undefined ? [h] : row === null ? [] : [row];
  });
}

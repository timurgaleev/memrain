/**
 * A turn already on a saved page stays when the chat file no longer holds it.
 * Tools shorten their own files (Gemini CLI replaces old turns with a summary)
 * and a person can import a shorter copy; neither says that anything was taken
 * back. One rule decides: a saved turn goes only when its message's id is known
 * and named, by the file or by what the adapter says was taken back
 * (`TranscriptSession.removed`: a rewind, an answer generated anew), or when its
 * whole text stands in the file at that place. Every other one stays, also when
 * it then stands there twice.
 *
 * The saved turns are read from the import's own part pages, one somebody else
 * wrote on as its last import left it. Pages from before 2027 name the message
 * of their first and last turn only.
 */
import type { Engine } from "../engine/interface.ts";
import { OUTSIDE_NEUTRALIZED } from "../fence-carry.ts";
import { neutralizeOutsideText } from "../neutralize-outside-text.ts";
import { lastImports, withoutOwnText, writtenOnSql } from "../own-text.ts";
import { PART_WRITERS, partPages, type PartOwner } from "../part-pages.ts";
import { keyMarkers, MARKER_FINGERPRINT } from "../secret-marker-key.ts";
import { fingerprintSecret } from "../secret-scan.ts";
import { INNER_IDS_KEY, overlapRepeats, type TurnBlock } from "./render.ts";

/** Every speaker the adapters write. Another line at the margin (a fence, a person's note) is not a turn. */
const HEADER_RE = /^(?:\[\d{2}:\d{2}\] )?(User|Agent|Claude|ChatGPT|Codex|Gemini): /;

/** The turns of one part page, without what was added under them. */
function pageBlocks(body: string): TurnBlock[] {
  const blocks: string[][] = [];
  let current: string[] | null = null;
  for (const line of body.split("\n")) {
    if (HEADER_RE.test(line)) blocks.push(current = [line]);
    else if (line === "" || line.startsWith("  ")) current?.push(line);
    else current = null;
  }
  return blocks.map((lines) => {
    // The blank line before the next turn is the separator, not text.
    while (lines.at(-1) === "") lines.pop();
    const text = lines.join("\n");
    const speaker = HEADER_RE.exec(text)![1]!;
    return { messageId: "", text, bytes: Buffer.byteLength(text, "utf8"), speaker, user: speaker === "User" || speaker === "Agent", index: -1 };
  });
}

/** The turns of one part page with the ids it names. */
function pageTurns(body: string, truth: Record<string, unknown> | null): TurnBlock[] {
  const text = withoutOwnText(body);
  const page = pageBlocks(truth?.[OUTSIDE_NEUTRALIZED] === 1 ? text : neutralizeOutsideText(text));
  const inner = truth?.[INNER_IDS_KEY];
  const ids = [truth?.["first_message_id"], ...(Array.isArray(inner) && inner.length === page.length - 2 ? inner : page.slice(2).map(() => "")), truth?.["last_message_id"]];
  return page.map((b, i) => ({ ...b, messageId: typeof ids[i] === "string" ? ids[i] : "" }));
}

/** A part repeats the last turn of the one before it, and never more (packBlocks). */
function repeatsLast(before: readonly TurnBlock[], page: readonly TurnBlock[]): boolean {
  const last = before.at(-1);
  return last !== undefined && page.length > 1 && last.text === page[0]!.text && last.messageId === page[0]!.messageId && overlapRepeats(last, page[1]!);
}

/** A part page as it is saved. */
export interface SavedPart {
  title: string | null;
  type: string;
  body: string;
  truth: Record<string, unknown> | null;
  /** The import's last text, when somebody else wrote on the page since. */
  imported: string | null;
}

export interface SavedTurns {
  blocks: TurnBlock[];
  /** The conversation's title and day as its first part has them. */
  title: string;
  date: string | null;
  /** When the import last wrote one of its pages, epoch ms. */
  at: number;
  /** Its pages by their address. */
  parts: Map<string, SavedPart>;
}

/** The turns the import saved for a conversation before, or null when it has no page. */
export async function readSavedTurns(engine: Engine, sourceId: string, owner: PartOwner, base: string): Promise<SavedTurns | null> {
  const prefix = `${base}-p`;
  // scope: upstream the import's own parts in its source, read to be written again; nothing leaves it.
  // No folder fence: a part a folder rule hides would look absent, and the import would write over its turns.
  const r = await engine.query<{ slug: string; type: string; title: string | null; markdown_body: string; compiled_truth: Record<string, unknown> | null; written_on: boolean; at: string | number }>(
    `SELECT p.slug, p.type, p.title, p.markdown_body, p.compiled_truth, ${writtenOnSql("p.slug", "$5", "NULL")} AS written_on,
            extract(epoch FROM COALESCE((SELECT MAX(i.written_at) FROM page_versions i WHERE i.slug = p.slug AND i.written_by = $5), p.updated_at)) * 1000 AS at
       FROM pages p
      WHERE p.slug LIKE $1 AND p.slug >= $2 AND p.slug < $3 AND p.source_id = $4 AND p.deleted_at IS NULL`,
    [`${prefix}%`, prefix, `${base}-q`, sourceId, PART_WRITERS.conversation_id],
  );
  const rows = r.rows.filter((row) => /^\d{1,6}$/.test(row.slug.slice(prefix.length)));
  if (rows.length === 0) return null;
  const own = new Set((await partPages(engine, sourceId, owner, rows.map((row) => row.slug))).filter((p) => p.part).map((p) => p.slug));
  const parts = rows.filter((row) => own.has(row.slug)).map((row) => ({ ...row, part: Number(row.slug.slice(prefix.length)) })).sort((a, b) => a.part - b.part);
  const first = parts[0];
  if (first === undefined) return null;
  // What a person added there is no turn, whatever it looks like: putPage keeps it on the page.
  const written = parts.filter((row) => row.written_on).map((row) => row.slug);
  const imports = written.length === 0 ? null : await lastImports(engine, written, PART_WRITERS.conversation_id, null);
  const blocks: TurnBlock[] = [];
  for (const { slug, markdown_body, compiled_truth: truth } of parts) {
    const last = imports?.get(slug);
    const page = last === undefined ? pageTurns(markdown_body, truth) : pageTurns(last.body, last.truth);
    blocks.push(...page.slice(repeatsLast(blocks, page) ? 1 : 0));
  }
  const date = first.compiled_truth?.["date"];
  return {
    blocks: blocks.map((b, i) => ({ ...b, index: -1 - i })),
    title: (first.title ?? "").replace(/ \(part \d{1,6}\)$/, ""),
    date: typeof date === "string" ? date : null,
    at: Math.max(...parts.map((row) => Number(row.at))),
    parts: new Map(parts.map((row) => [row.slug, { title: row.title, type: row.type, body: row.markdown_body, truth: row.compiled_truth, imported: imports?.get(row.slug)?.body ?? null }])),
  };
}

const MARKER = new RegExp(String.raw`\[REDACTED:[a-z0-9-]{1,64}:(${MARKER_FINGERPRINT})\]`);
/** Above this many comparisons a stretch is lined up by its next equal turn only. */
const MAX_CELLS = 4_000_000;

/** Whether `marked` is `text` with its credentials redacted: each marker carries the fingerprint of the value, or of the marker, in its place. */
function redacts(marked: string, text: string): boolean {
  const [start = "", ...rest] = marked.split(MARKER);
  if (rest.length === 0 || !text.startsWith(start)) return false;
  let at = start.length;
  for (let i = 0; i < rest.length; i += 2) {
    const after = rest[i + 1]!;
    const end = i + 2 === rest.length ? text.length - after.length : text.indexOf(after, at);
    const value = text.slice(at, end);
    if (end <= at || !text.startsWith(after, end) || (MARKER.exec(value)?.[1] ?? fingerprintSecret(value)) !== rest[i]) return false;
    at = end + after.length;
  }
  return at === text.length;
}

/** What names a turn's message: its speaker and id, "" without an id. One message can give several turns: a written and a
 *  spoken one, or the pieces of a long text. */
export const turnKey = (b: TurnBlock): string => b.messageId === "" ? "" : `${b.speaker}\n${b.messageId}`;

interface Turn {
  block: TurnBlock;
  key: string;
  /** The other side names this message too. */
  named: boolean;
  header: string;
  /** What was said, without its layout. */
  said: string;
  marked: boolean;
}

const namedIn = (blocks: readonly TurnBlock[]): Set<string> => new Set(blocks.map(turnKey).filter((key) => key !== ""));

function turnsOf(blocks: readonly TurnBlock[], other: ReadonlySet<string>): Turn[] {
  return blocks.map((block) => {
    const header = HEADER_RE.exec(block.text)?.[0] ?? "";
    const key = turnKey(block);
    const said = keyMarkers(block.text.slice(header.length).trim().replace(/\s+/g, " "));
    return { block, key, named: other.has(key), header, said, marked: MARKER.test(said) };
  });
}

/** A message both sides name is its own turn and no other; where one side has no id, the whole text says it. */
function sameTurn(a: Turn, b: Turn): boolean {
  if (a.named || b.named || (a.key !== "" && b.key !== "")) return a.key === b.key;
  return a.header === b.header && (a.said === b.said || (a.marked && redacts(a.said, b.said)) || (b.marked && redacts(b.said, a.said)));
}

/** The pairs of the same turn in the longest common order. */
function commonOrder(a: readonly Turn[], b: readonly Turn[]): Array<[number, number]> {
  let start = 0;
  while (start < a.length && start < b.length && sameTurn(a[start]!, b[start]!)) start++;
  let tail = 0;
  while (tail < a.length - start && tail < b.length - start && sameTurn(a.at(-1 - tail)!, b.at(-1 - tail)!)) tail++;
  const pairs: Array<[number, number]> = Array.from({ length: start }, (_, i) => [i, i]);
  const n = a.length - tail - start;
  const m = b.length - tail - start;
  const same = (i: number, j: number) => sameTurn(a[start + i]!, b[start + j]!);
  if (n * m > MAX_CELLS) {
    const sign = (t: Turn) => t.named ? t.key : t.header + t.said;
    const at = new Map<string, number[]>();
    for (let j = m - 1; j >= 0; j--) {
      const s = sign(b[start + j]!);
      const list = at.get(s);
      if (list) list.push(j);
      else at.set(s, [j]);
    }
    for (let i = 0, from = 0; i < n; i++) {
      const list = at.get(sign(a[start + i]!)) ?? [];
      while (list.length > 0 && (list.at(-1)! < from || !same(i, list.at(-1)!))) list.pop();
      const j = list.pop();
      if (j === undefined) continue;
      pairs.push([start + i, start + j]);
      from = j + 1;
    }
  } else if (n > 0 && m > 0) {
    const width = m + 1;
    const best = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        best[i * width + j] = same(i, j) ? 1 + best[(i + 1) * width + j + 1]! : Math.max(best[(i + 1) * width + j]!, best[i * width + j + 1]!);
      }
    }
    for (let i = 0, j = 0; i < n && j < m;) {
      if (same(i, j)) pairs.push([start + i++, start + j++]);
      else if (best[(i + 1) * width + j]! >= best[i * width + j + 1]!) i++;
      else j++;
    }
  }
  for (let k = tail; k > 0; k--) pairs.push([a.length - k, b.length - k]);
  return pairs;
}

/** `base` with the turns only `other` has, each where it stood and before what is new there; `base` itself when there is none. */
export function withMissing(base: readonly TurnBlock[], other: readonly TurnBlock[]): readonly TurnBlock[] {
  const [a, b] = [turnsOf(other, namedIn(base)), turnsOf(base, namedIn(other))];
  const out: TurnBlock[] = [];
  let [i, j] = [0, 0];
  for (const [pi, pj] of [...commonOrder(a, b), [a.length, b.length] as const]) {
    for (; i < pi; i++) if (!a[i]!.named) out.push(a[i]!.block);
    for (; j <= pj && j < b.length; j++) out.push(b[j]!.block);
    i = pi + 1;
  }
  return out.length === base.length ? base : out;
}

/** The file's turns, but a message the file cuts off as it is saved: whole. */
function withWholeTexts(now: readonly TurnBlock[], saved: readonly TurnBlock[]): readonly TurnBlock[] {
  const pieces = (blocks: readonly TurnBlock[]) => {
    const of = new Map<string, TurnBlock[]>();
    for (const b of blocks) {
      const key = turnKey(b);
      if (key !== "") of.set(key, [...(of.get(key) ?? []), b]);
    }
    return of;
  };
  // A long line is cut anywhere, so the pieces are compared without their white space.
  const text = (blocks: readonly TurnBlock[]) => keyMarkers(blocks.map((b) => b.text.replace(HEADER_RE, "")).join("").replace(/\s+/g, ""));
  const before = pieces(saved);
  const whole = new Map<string, readonly TurnBlock[]>();
  for (const [key, blocks] of pieces(now)) {
    const [was, is] = [before.get(key), text(blocks)];
    if (was === undefined) continue;
    const said = text(was);
    if (said.length > is.length && said.includes(is)) whole.set(key, was);
  }
  if (whole.size === 0) return now;
  const put = new Set<string>();
  return now.flatMap((b) => {
    const key = turnKey(b);
    const was = whole.get(key);
    if (was === undefined) return [b];
    if (put.has(key)) return [];
    put.add(key);
    return was;
  });
}

/** The file's turns with the saved ones it lost; `now` itself when it lost none. `removed`: the messages taken back, by turnKey. */
export function keepSavedTurns(saved: readonly TurnBlock[], now: readonly TurnBlock[], removed: ReadonlySet<string> = new Set()): readonly TurnBlock[] {
  const left = saved.filter((b) => !removed.has(turnKey(b)));
  return withMissing(withWholeTexts(now, left), left);
}

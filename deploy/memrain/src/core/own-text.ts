/**
 * What somebody wrote on an imported page. The page is rendered again whenever
 * its item changes, and that render never has this text, so it lives in one
 * section at the end that every import carries along. A reader that takes the
 * page's text for the sender's words leaves the section out (withoutOwnText).
 *
 * What somebody wrote is what the page holds and the import it was written on
 * does not. That is the importer's newest version, or the one a revert since
 * went back to: the text it brings is not a note.
 */
import type { Engine } from "./engine/interface.ts";
import { carryForwardFences, OUTSIDE_NEUTRALIZED, outsideTables } from "./fence-carry.ts";
import { stripFactsFence } from "./facts-fence.ts";
import { stripTakesFence } from "./synthesis/takes-fence.ts";

export const OWN_TEXT_HEADING = "## Notes added to this page";
/** Outside text cannot hold these as they are: neutralizeOutsideText changes them. */
export const OWN_TEXT_BEGIN = "<!--- memrain:own-text:begin -->";
export const OWN_TEXT_END = "<!--- memrain:own-text:end -->";
/** A section's begin mark, with its heading, or an end mark, each on a line of its own. */
const MARK_RE = new RegExp(`(?:^${OWN_TEXT_HEADING}[ \\t\\r]*\\n\\s*)?^${OWN_TEXT_BEGIN}[ \\t\\r]*$|^${OWN_TEXT_END}[ \\t\\r]*$`, "gm");
/** Notes without lines that are marks, so that they cannot end their own section. */
const MARK_LINE_RE = new RegExp(`^[ \\t]*(?:${OWN_TEXT_BEGIN}|${OWN_TEXT_END})[ \\t\\r]*$`, "gm");

/** A page's text without the sections, and the notes in them. A section runs from an end mark back to the nearest begin mark. */
export function splitOwnText(body: string): { rest: string; notes: string } {
  if (!body.includes(OWN_TEXT_END)) return { rest: body, notes: "" };
  let rest = "";
  let at = 0;
  const notes: string[] = [];
  let open: { start: number; notes: number } | null = null;
  for (const mark of body.matchAll(MARK_RE)) {
    const stop = mark.index + mark[0].length;
    if (!mark[0].startsWith(OWN_TEXT_END)) open = { start: mark.index, notes: stop };
    else if (open !== null) {
      rest += body.slice(at, open.start);
      notes.push(body.slice(open.notes, mark.index).trim());
      at = stop;
      open = null;
    }
  }
  return { rest: rest + body.slice(at), notes: notes.filter(Boolean).join("\n\n") };
}

/** A page's text for a reader that takes it for the words of its sender, its speakers or its file. */
export const withoutOwnText = (body: string): string => {
  const { rest, notes } = splitOwnText(body);
  return notes === "" && rest === body ? body : `${rest.trimEnd()}\n`;
};

/** The note that begins at `start`, without the text around it; null when none does. */
export function noteAt(body: string, start: number): string | null {
  const end = body.indexOf(OWN_TEXT_END, start);
  const begin = body.lastIndexOf(OWN_TEXT_BEGIN, start);
  return end === -1 || begin === -1 || body.lastIndexOf(OWN_TEXT_END, start) > begin ? null : body.slice(start, end).trim();
}

/** `body` with `own` in one section at its end. */
export function withOwnText(body: string, own: readonly string[]): string {
  const text = own.join("\n\n").replace(MARK_LINE_RE, "").trim();
  return text === "" ? body : `${body.trimEnd()}\n\n${OWN_TEXT_HEADING}\n\n${OWN_TEXT_BEGIN}\n${text}\n${OWN_TEXT_END}\n`;
}

/** The text of an import alone: without the notes and without the tables Memrain keeps on a page. */
export const imported = (body: string): string => {
  const { rest } = splitOwnText(body);
  return outsideTables(rest) ?? stripTakesFence(stripFactsFence(rest)).replace(/^## (?:Facts|Takes)[ \t]*$/gm, "");
};

/** The parts of `text` whose lines are in none of `known`; a line that is there twice counts twice. `last`: what follows the last known line. */
function added(text: string, known: readonly string[]): { parts: string[]; last: string } {
  const left = new Map<string, number>();
  for (const one of known) {
    const seen = new Map<string, number>();
    for (const line of one.split("\n")) seen.set(line.trim(), (seen.get(line.trim()) ?? 0) + 1);
    for (const [line, n] of seen) left.set(line, Math.max(n, left.get(line) ?? 0));
  }
  const parts: string[][] = [[]];
  for (const line of text.split("\n")) {
    const n = left.get(line.trim()) ?? 0;
    if (line.trim() !== "" && n > 0) {
      left.set(line.trim(), n - 1);
      parts.push([]);
    } else parts.at(-1)!.push(line);
  }
  const texts = parts.map((part) => part.join("\n").trimEnd().replace(/^\s*\n/, ""));
  return { parts: texts.filter(Boolean), last: texts.at(-1)! };
}

/** Memrain's own writers, which change a page but write nothing on it. Anyone may pick such a name; only they have no principal. */
const OWN_WRITERS = ["secrets-audit", "secrets-restore", "meeting-redact", "facts-consolidate", "memrain:facts-fence", "memex:facts-fence", "retention-detach", "trust-proposal"];
/** In a version's truth, never in a page's: the import changed a title or a label and left the text as somebody had it. */
export const TEXT_CARRIED = "text_carried";
/** Whether version `v` says what its writer wrote: a deletion, a restore and a rename have no text, and a carried one is somebody else's. */
export const holdsTextSql = (v: string): string => `NOT jsonb_exists_any(${v}.compiled_truth_snapshot, ARRAY['deleted_at', 'restored_at', 'renamed_from', '${TEXT_CARRIED}'])`;
const writerSql = (v: string, writer: string, principal: string) => `(${v}.written_by = ${writer} AND ${v}.written_by_principal IS NOT DISTINCT FROM ${principal} AND ${holdsTextSql(v)})`;

/** Whether somebody else wrote on page `slug` since `writer`, its importer, did. */
export const writtenOnSql = (slug: string, writer: string, principal: string): string =>
  // scope: upstream the one page the statement around it reads, by its slug
  `EXISTS (SELECT 1 FROM page_versions v WHERE v.slug = ${slug} AND ${holdsTextSql("v")} AND NOT COALESCE(${writerSql("v", writer, principal)}, FALSE)
     AND NOT (v.written_by_principal IS NULL AND COALESCE(v.written_by = ANY(ARRAY['${OWN_WRITERS.join("','")}']), FALSE)) AND COALESCE(v.written_by, '') NOT LIKE 'takes\\_%'
     AND v.version_n > (SELECT MAX(i.version_n) FROM page_versions i WHERE i.slug = ${slug} AND ${writerSql("i", writer, principal)}))`;

/** The importer's versions one comparison reads, and as many of everybody else; a revert to an older one brings its text back as a note. */
const VERSIONS_READ = 20;

const squeezed = (text: string): string => text.split("\n").filter((line) => line.trim() !== "").join("\n");
const textKey = (body: string): string => squeezed(imported(body)).trim();
/** Whether two versions of an import hold the same text, without the notes and tables on them. */
export const sameImport = (a: string, b: string): boolean => textKey(a) === textKey(b);

/** What `writer` gave page `slug`: its newest text (`last`), the one the page's text goes back to (`base`), and whether outside text was made safe in the newest. */
export async function importsOf(tx: Engine, slug: string, writer: string | null, principal: string | null): Promise<{ last: string; base: string; marked: boolean } | null> {
  const mine = `COALESCE(${writerSql("v", "$2", "$3")}, FALSE)`;
  const versions = (which: string): string =>
    // scope: upstream the page an import is about to replace, under its lock; its own earlier texts
    `(SELECT v.version_n, v.body_snapshot AS body, ${mine} AS mine, COALESCE(v.compiled_truth_snapshot->>$4 = '1', FALSE) AS marked FROM page_versions v
       WHERE v.slug = $1 AND ${which} ORDER BY v.version_n DESC LIMIT ${VERSIONS_READ})`;
  const { rows } = await tx.query<{ body: string; mine: boolean; marked: boolean }>(
    `${versions(mine)} UNION ALL ${versions(`NOT ${mine} AND ${holdsTextSql("v")}`)} ORDER BY version_n DESC`,
    [slug, writer, principal, OUTSIDE_NEUTRALIZED],
  );
  const at = rows.findIndex((r) => r.mine);
  if (at < 0) return null;
  const older = new Map<string, number>();
  for (let i = rows.length - 1; i > at; i--) older.set(textKey(rows[i]!.body), i);
  // The newest version since that says word for word what one before the last import said is a revert to it.
  const back = rows.slice(0, at).map((r) => older.get(textKey(r.body))).find((i) => i !== undefined);
  const base = back === undefined || sameImport(rows[back]!.body, rows[at]!.body) ? rows[at]! : rows.slice(back).find((r) => r.mine) ?? rows[at]!;
  return { last: rows[at]!.body, base: base.body, marked: rows[at]!.marked };
}

/** What `writer` last gave each of these pages: its text, and what it knew of it. */
export async function lastImports(db: Engine, slugs: readonly string[], writer: string, principal: string | null): Promise<Map<string, { body: string; truth: Record<string, unknown> | null }>> {
  // scope: upstream the pages of the one item the importer compares before it writes them
  const { rows } = await db.query<{ slug: string; body: string; truth: Record<string, unknown> | null }>(
    `SELECT DISTINCT ON (v.slug) v.slug, v.body_snapshot AS body, v.compiled_truth_snapshot AS truth FROM page_versions v
      WHERE v.slug = ANY($1::text[]) AND ${writerSql("v", "$2", "$3")} ORDER BY v.slug, v.version_n DESC`, [slugs, writer, principal]);
  return new Map(rows.map((r) => [r.slug, { body: r.body, truth: r.truth }]));
}

/**
 * What somebody wrote on `body`. `base`: the import they wrote it on, null when nobody else wrote on the page since.
 * What the text that comes now (`fresh`) says too is still theirs, but for a line whose secret was taken out since.
 */
export function ownTextOn(body: string, base: string | null, fresh: string): string[] {
  const { notes } = splitOwnText(body);
  return [notes, ...(base === null ? [] : added(imported(body), [imported(base), fresh.split("\n").filter((line) => line.includes("[REDACTED")).join("\n")]).parts)].filter(Boolean);
}

/** What somebody wrote on the pages an item leaves for a new address. */
export async function ownTextLeft(tx: Engine, slugs: readonly string[], sourceId: string, writer: string | null, principal: string | null, fresh: string): Promise<string[]> {
  const { rows } = await tx.query<{ slug: string; body: string; written_on: boolean }>(
    `SELECT p.slug, p.markdown_body AS body, ${writtenOnSql("p.slug", "$3", "$4")} AS written_on FROM pages p
      WHERE p.slug = ANY($1::text[]) AND p.source_id = $2 ORDER BY p.slug COLLATE "C"`,
    [slugs, sourceId, writer, principal],
  );
  const own: string[] = [];
  for (const p of rows) own.push(...ownTextOn(p.body, p.written_on ? (await importsOf(tx, p.slug, writer, principal))?.base ?? null : null, fresh));
  return own;
}

/** The notes of `brought` that are not on the page yet, where they stand as `here`. */
export const notYetHere = (brought: readonly string[], here: readonly string[]): string[] => added(brought.join("\n\n"), [here.join("\n")]).parts;

/** Whether a page is an import's: a mail, a chat, an event, a conversation, or a file. A correction takes the mark off the page; the version its importer wrote keeps it. */
export async function importedPage(tx: Engine, slug: string, truth: unknown): Promise<boolean> {
  const t = truth as Record<string, unknown> | null | undefined;
  if (t?.[OUTSIDE_NEUTRALIZED] === 1 || typeof t?.["truncated"] === "boolean") return true;
  // scope: upstream the one page the write around it holds, by its slug; yes or no
  const { rows } = await tx.query(`SELECT 1 FROM page_versions WHERE slug = $1 AND compiled_truth_snapshot->>$2 = '1' LIMIT 1`, [slug, OUTSIDE_NEUTRALIZED]);
  return rows.length > 0;
}

/** The import `fresh`, tables and all, with `own` under it; the page as it is when that says nothing new. */
export function importWithOwnText(page: string | null, fresh: string, own: readonly string[]): string {
  if (own.length === 0) return fresh;
  // The tables written since stand below the notes: only their order would change.
  if (page !== null && own.length === 1 && splitOwnText(page).notes === own[0]) {
    const [was, is] = [splitOwnText(page).rest, fresh];
    if (squeezed(was) === squeezed(is)) return page;
  }
  return withOwnText(fresh, own);
}

/**
 * A page of an import as somebody's write leaves it: what was added goes into
 * the section right away, so that nobody reads it as the sender's words. Text
 * added in the middle moves only when the import's own text is all still
 * there, in its order; a write that changes it is a correction and stays where it is.
 */
export function placeOwnText(before: string, after: string): string {
  const [was, now] = [imported(before), imported(after)];
  const { rest, notes } = splitOwnText(after);
  if (outsideTables(rest) === null || was.trimEnd() === now.trimEnd()) return after;
  const fresh = added(now, [was]);
  const lines = was.split("\n").map((line) => line.trim()).filter(Boolean);
  let next = 0;
  for (const line of now.split("\n")) if (line.trim() === lines[next]) next++;
  const kept = next === lines.length;
  const above = now.slice(0, now.lastIndexOf(fresh.last));
  // What follows is a note only below the import's own last line: with that line changed it is the correction.
  const below = above.trimEnd().endsWith(was.trimEnd().split("\n").at(-1)!.trim()) ? [fresh.last].filter(Boolean) : [];
  const own = kept ? fresh.parts : below;
  if (own.length === 0) return after;
  const text = kept ? was : above;
  return withOwnText(carryForwardFences({ slug: "", markdown_body: rest, compiled_truth: { [OUTSIDE_NEUTRALIZED]: 1 } }, text), [notes, ...own].filter(Boolean));
}

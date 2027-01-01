/**
 * A file longer than the extraction caps yields only its first part, so an
 * import states whether it stored the whole file: `truncated: true` or `false`
 * in the page's truth. An import without that statement is one of an earlier
 * version, and nobody knows. assertImportFits is the one place that says
 * whether a text may replace a page: a first part never replaces clearly more, and
 * what somebody wrote on a page since its last import is kept while that
 * import was a part or may have been one.
 */
import type { Engine } from "./engine/interface.ts";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { carryForwardFences, OUTSIDE_NEUTRALIZED, outsideTables, preservesOutsideText } from "./fence-carry.ts";
import { fenceBounds, type FenceKind } from "./fence-shared.ts";
import { cutTextRefusal, EDITED_PAGE_REFUSAL } from "./file-extract.ts";
import { neutralizeOutsideText } from "./neutralize-outside-text.ts";
import { OperationError } from "./operation-error.ts";
import { lockPageSlugs, PurgedContentError } from "./pages.ts";
import { holdsTextSql, withoutOwnText } from "./own-text.ts";
import { purgedRootSql } from "./purged-root.ts";
import { PART_WRITERS } from "./part-pages.ts";
import { guardSecrets } from "./secret-scan.ts";
import { andSourceScope } from "./source-scope.ts";

export const CUT_NOTE = "_Only part of this file's text is stored: it is longer than the extraction cap._";

/** A cut text as its page holds it; the page's truth carries `truncated: true` beside it. */
export const withCutNote = (text: string): string => `${text}\n\n${CUT_NOTE}`;

/** Outside text as a page holds it: the scans it goes through change its length. */
export const asStored = (slug: string, text: string): string => neutralizeOutsideText(guardSecrets(text, `page '${slug}'`).text);

/** Why an import was not written. `nothingNew`: the page got everything this text holds from an earlier import. */
export class PageKeptError extends OperationError {
  constructor(readonly nothingNew: boolean) { super("page_shrink_refused", EDITED_PAGE_REFUSAL); }
}

/** Anyone may pick a connector's name; only the server's own writers have no principal. */
const importerSql = (v: string) => `COALESCE(${v}.written_by LIKE 'folder:%' OR ${v}.written_by LIKE 'webhook:%' OR ${v}.written_by = 'capture-cli'
  OR (${v}.written_by LIKE '${PART_WRITERS.part_of}' AND ${v}.written_by_principal IS NULL), FALSE)`;

const takesSql = (v: string) => `COALESCE(${v}.written_by, '') LIKE 'takes\\_%'`;

/** Whether page version `v` holds what a file import stored. */
export const importedTextSql = (v: string): string => `(${importerSql(v)} AND ${holdsTextSql(v)})`;

interface ImportRow {
  body: string;
  title: string | null;
  type: string;
  /** The newest import that is still in the history; null when there is none. */
  imported: string | null;
  by: string | null;
  path: string | null;
  same_truth: boolean | null;
  /** What that import states, and what the page does: 'true', 'false' or nothing. */
  stated: string | null;
  page_states: string | null;
  /** Versions after it were pruned and a newer import may have been one of them. A prune keeps the newest version of each
   *  writer, so such an import has left a later one without a text: a rename. */
  pruned: boolean;
  /** An import wrote this page once. */
  ever: boolean;
  /** The text of the newest version after it that neither an import nor Memrain's own tables wrote. */
  edit: string | null;
  /** Somebody else deleted, restored or renamed the page as it is now, but for a note Memrain's table got since. */
  handled: boolean;
}

/** The last file import of a page. */
export interface LastImport {
  /** It stored only part of its file; null when it does not say. */
  cut: boolean | null;
  /** The page says something else now: its text, title, type or properties. Memrain's own tables are no edit, and neither is an edit taken back. */
  edited: boolean;
  /** The text it left, while its version is in the history. */
  text: string | null;
}

/** The tables Memrain keeps on a page, and the notes somebody added, are not part of its text. */
const sameText = (a: string, b: string): boolean => a === b || preservesOutsideText(withoutOwnText(a), withoutOwnText(b));
/** The line a folder push puts over a file's text; it names the file's time, which is no part of the text. */
const SOURCE_LINE = /^> Source file: `[^`\n]*` \(modified [^)\n]*\)\n\n/;
/** A page's text without those, that line and the note that it is a part. */
const plain = (body: string): string => (outsideTables(withoutOwnText(body)) ?? withoutOwnText(body)).replace(SOURCE_LINE, "").replace(CUT_NOTE, "").trim();
/** What tells whether two imports hold the same text of a file. */
export const importedTextHash = (body: string): string => createHash("sha256").update(plain(body), "utf8").digest("hex");
/**
 * Whether a page of an earlier version gets the text it has. It goes on not
 * saying whether it is a part, and gets no note: a new version is embedded
 * and read for facts again, for money.
 */
export const staysUnsaid = (last: LastImport | null, text: string): boolean =>
  last?.cut === null && last.text !== null && importedTextHash(last.text) === importedTextHash(text);
const byConnector = (page: ImportRow): boolean => page.by?.startsWith("connector-") === true;
const statement = (v: string | null): boolean | null => v === null ? null : v === "true";

/**
 * What the last file import of a live page left there; null when no import
 * wrote it. The import is found behind a rename. Where a prune removed it, the
 * page's own statement and a version somebody else wrote stand for it.
 */
export async function lastImport(db: Engine, slug: string, sourceId?: string): Promise<LastImport | null> {
  const params: unknown[] = [slug, OUTSIDE_NEUTRALIZED];
  const scope = andSourceScope("p.source_id", sourceId === undefined ? undefined : [sourceId], params);
  // scope: upstream asked only for a page the same caller writes; its text does not leave the import
  const page = (await db.query<ImportRow>(
    `SELECT p.markdown_body AS body, p.title, p.type, v.body_snapshot AS imported, v.written_by AS by,
            v.compiled_truth_snapshot->'source_file'->>'path' AS path,
            (p.compiled_truth - $2::text) = (v.compiled_truth_snapshot - $2::text) AS same_truth,
            v.compiled_truth_snapshot->>'truncated' AS stated, p.compiled_truth->>'truncated' AS page_states,
            EXISTS (SELECT 1 FROM page_version_pruned_hashes h WHERE h.slug = p.slug AND h.version_n > COALESCE(v.version_n, 0))
              AND (v.version_n IS NULL OR EXISTS (SELECT 1 FROM page_versions i WHERE i.slug = p.slug AND i.version_n > v.version_n AND ${importerSql("i")})) AS pruned,
            EXISTS (SELECT 1 FROM page_versions i WHERE i.slug = p.slug AND ${importerSql("i")}) AS ever,
            e.body_snapshot AS edit,
            EXISTS (SELECT 1 FROM page_versions i WHERE i.slug = p.slug AND i.version_n > COALESCE(v.version_n, 0) AND NOT ${importerSql("i")} AND NOT ${holdsTextSql("i")}
                      AND (i.hash_new = p.content_hash OR EXISTS (SELECT 1 FROM page_versions t WHERE t.slug = p.slug AND t.version_n > i.version_n AND ${takesSql("t")}))) AS handled
       FROM pages p
       LEFT JOIN LATERAL (SELECT * FROM page_versions i WHERE i.slug = p.slug AND ${importedTextSql("i")} ORDER BY version_n DESC LIMIT 1) v ON TRUE
       LEFT JOIN LATERAL (SELECT body_snapshot FROM page_versions i
                           WHERE i.slug = p.slug AND i.version_n > COALESCE(v.version_n, 0) AND NOT ${importerSql("i")} AND ${holdsTextSql("i")}
                             AND NOT ${takesSql("i")}
                           ORDER BY version_n DESC LIMIT 1) e ON TRUE
      WHERE p.slug = $1 AND p.deleted_at IS NULL${scope}`,
    params,
  )).rows[0];
  if (!page?.ever) return null;
  // Where the import itself may have been pruned, only a version of somebody else that is still what the page holds is a
  // sign of an edit: a page nobody touched has none, and an import written over an edit left another text.
  const editStands = page.handled || (page.edit !== null && sameText(page.edit, page.body));
  // A prune never takes the last first part; an import after it that did would have left its own statement on the page.
  const pruned = page.pruned && !(page.stated === "true" && page.page_states === "true");
  const lost = page.imported === null || pruned;
  const cut = statement(lost ? page.page_states : page.stated);
  return {
    // A connector says so only of a first part.
    cut: cut === null && !lost && byConnector(page) ? false : cut,
    edited: page.imported === null ? editStands : says(page, slug) && (!pruned || editStands),
    text: lost ? null : page.imported,
  };
}

/** Whether the page says something else than its import. */
function says(page: ImportRow, slug: string): boolean {
  if (page.same_truth !== true || !sameText(page.imported!, page.body)) return true;
  // The title and type a capture on the command line or a connector gave the page are not in its version.
  if (page.by === "capture-cli" || byConnector(page)) return false;
  const title = page.path === null ? null : asStored(slug, basename(page.path));
  return page.title !== title || page.type !== "note";
}

/** Whether the last import holds everything an incoming text does; `cut`: that text is a first part. */
const holdsAll = (slug: string, last: LastImport, text: string, cut: boolean): boolean => {
  if (last.text === null) return false;
  const had = plain(last.text);
  // A folder sync makes outside text safe, a push stores it as it is.
  return [plain(asStored(slug, text)), plain(text)].some((gets) => cut ? had.startsWith(gets) : had === gets);
};

export interface Import {
  text: string;
  /** Whether the text is only the first part of its file: null when its sender does not say, undefined for a text that is no file. */
  cut: boolean | null | undefined;
  /** Set by an import that keeps its own state of the file: whether these are the bytes the page was filled from. When the
   *  text is the same, nothing is written, for a new version is embedded and read for facts again, for money. A page that
   *  does not say whether it is a part goes on not saying it. */
  again?: boolean;
}

/** How much of a first part the first part of a changed file must reach; less looks like a lowered limit. */
const PART_OF_BEFORE = 0.9;

/**
 * Refuse an import that would take something away from the page it replaces.
 * Inside the write's transaction the page's lock is held until the write is
 * done.
 *
 *   - An edited page is kept while its last import was a part of the file, or
 *     while that is not known and the new text is a file's. It is also kept
 *     when the text holds nothing the last import did not.
 *   - A file whose page a person purged stays out (purged-items.ts).
 *   - A first part replaces only a page that was not known to be whole, and
 *     only when that page holds no more text. The parts of a split document
 *     are its text. A part of other bytes may be a little shorter than the part
 *     it replaces: how much text the limit leaves depends on the text.
 */
export async function assertImportFits(db: Engine, slug: string, incoming: Import, sourceId?: string): Promise<void> {
  await lockPageSlugs(db, slug);
  const { text, cut } = incoming;
  const last = await lastImport(db, slug, sourceId);
  if (last === null && cut !== undefined && (await db.query(`SELECT 1 WHERE ${purgedRootSql("ARRAY[$1::text]", "$2")} IS NOT NULL`, [slug, sourceId ?? "default"])).rows.length > 0) {
    throw new PurgedContentError(slug);
  }
  if (last && cut !== undefined) {
    // Of other bytes a shorter part is not the same text: the rest of the page is of the file as it was.
    const known = incoming.again === true ? cut === true || last.cut === null : incoming.again === false && cut === true && last.cut !== false;
    if ((last.edited || known) && holdsAll(slug, last, text, cut === true && (last.edited || incoming.again === true))) throw new PageKeptError(true);
  }
  if (last?.edited && (last.cut === true || (last.cut === null && cut !== undefined))) throw new PageKeptError(false);
  if (cut !== true) return;
  const params: unknown[] = [slug];
  const scope = andSourceScope("source_id", sourceId === undefined ? undefined : [sourceId], params);
  // scope: upstream asked only for the page a write of the same caller is about to replace; no text leaves it
  const { rows } = await db.query<{ slug: string; body: string; states: string | null }>(
    `SELECT slug, markdown_body AS body, compiled_truth->>'truncated' AS states
       FROM pages WHERE (slug = $1 OR compiled_truth->>'part_of' = $1) AND deleted_at IS NULL${scope} ORDER BY slug`,
    params,
  );
  const part = (p: { slug: string; states: string | null }): boolean => p.states === "true" || (p.slug === slug && last?.cut === null);
  const parts = rows.filter((p) => p.slug !== slug);
  const stored = parts.length > 0 ? parts : rows;
  // Both as a page holds them.
  const before = asStored(slug, stored.map((p) => p.body).join(""));
  const after = asStored(slug, text);
  // The contents page of a cut document says so too; one that does not was replaced by a complete text since.
  const replaced = parts.some(part) && rows.some((p) => p.slug === slug && !part(p));
  const least = incoming.again !== true && stored.every((p) => p.states === "true") ? PART_OF_BEFORE : 1;
  const room = (): boolean => plain(after).length >= least * stored.reduce((n, p) => n + plain(p.body).length, 0);
  if (!replaced && (stored.length === 0 || after === before || (stored.every(part) && room()))) return;
  throw new OperationError("page_shrink_refused", cutTextRefusal());
}

/** What the sender of a text says about it, for {@link Import}'s `cut`. A folder push of an earlier version says nothing. */
export const saidCut = (said: unknown, sourceUri: string, documentFormat?: unknown): boolean | null | undefined =>
  typeof said === "boolean" ? said : sourceUri.startsWith("folder:") || documentFormat !== undefined ? null : undefined;

/** What a client that sends files is told about a page before it sends one again; `text_hash` is the importedTextHash of the text it got last. */
export async function importAnswer(db: Engine, slug: string, sourceId?: string): Promise<{ stored_in_part: boolean | null; edited: boolean; text_hash: string | null }> {
  const last = await lastImport(db, slug, sourceId);
  return {
    stored_in_part: last === null ? false : last.cut,
    edited: last?.edited === true,
    text_hash: typeof last?.text === "string" ? importedTextHash(last.text) : null,
  };
}

/** Refuse to write over a page that was edited while it holds a part of its file, or may; `part`: a page of a split document, named so that a person finds it. */
export async function assertImportUnedited(db: Engine, slug: string, sourceId: string, part = false): Promise<void> {
  const last = await lastImport(db, slug, sourceId);
  if (!last?.edited || last.cut === false) return;
  throw part ? new OperationError("page_shrink_refused", `${EDITED_PAGE_REFUSAL} The page is “${slug}”.`) : new PageKeptError(false);
}

const TABLES: readonly FenceKind[] = ["facts", "takes"];
const tableOf = (body: string | null, kind: FenceKind): string | null => {
  const at = body === null ? null : fenceBounds(body, kind);
  return at === null || at.brand === "both" ? null : body!.slice(body!.indexOf(at.begin), body!.indexOf(at.end));
};

/**
 * A captured text with the tables that are on its page now. The text of a
 * capture is not outside text, so it may have a table of its own: that one
 * replaces the table its last capture left, never one that was changed since.
 */
export async function withPageTables(tx: Engine, slug: string, text: string, sourceId?: string): Promise<string> {
  const params: unknown[] = [slug];
  const scope = andSourceScope("source_id", sourceId === undefined ? undefined : [sourceId], params);
  // scope: upstream the page this capture is about to replace
  const page = (await tx.query<{ body: string }>(`SELECT markdown_body AS body FROM pages WHERE slug = $1 AND deleted_at IS NULL${scope}`, params)).rows[0];
  if (!page) return text;
  const last = await lastImport(tx, slug, sourceId);
  for (const kind of TABLES) {
    const [now, own] = [tableOf(page.body, kind), tableOf(text, kind)];
    if (now !== null && own !== null && now !== own && now !== tableOf(last?.text ?? null, kind)) throw new PageKeptError(false);
  }
  return carryForwardFences({ slug, markdown_body: page.body, compiled_truth: { [OUTSIDE_NEUTRALIZED]: 1 } }, text);
}

/**
 * A page keeps the tables Memrain added when its file is imported again, if
 * its text is known to have been made safe. Releases up to 0.103 lost that
 * mark when a table was added, or the page was edited. The import's own
 * version still has it, and everything added to the page since came from
 * Memrain or a person: put the mark back before the import is written over
 * the page, also one in the trash.
 */
export async function restoreTableMark(tx: Engine, slug: string, sourceId: string): Promise<void> {
  const page = (await tx.query<{ body: string }>(
    `SELECT p.markdown_body AS body FROM pages p
      WHERE p.slug = $1 AND p.source_id = $2 AND NOT jsonb_exists(p.compiled_truth, $3)
        AND (SELECT v.compiled_truth_snapshot->>$3 FROM page_versions v WHERE v.slug = p.slug AND ${importedTextSql("v")} ORDER BY v.version_n DESC LIMIT 1) = '1'`,
    [slug, sourceId, OUTSIDE_NEUTRALIZED],
  )).rows[0];
  // A table that cannot be read would be lost on the way.
  if (!page || outsideTables(withoutOwnText(page.body)) === null) return;
  await tx.query(`UPDATE pages SET compiled_truth = compiled_truth || jsonb_build_object($3::text, 1) WHERE slug = $1 AND source_id = $2`, [slug, sourceId, OUTSIDE_NEUTRALIZED]);
}

/**
 * Pages an import derives from one document: `<slug>/part-NNN` of a long file, `<session>-pN` of a transcript. Their
 * addresses are made up, so somebody else's page can already stand at one. Whoever writes parts asks here first.
 */
import type { Engine } from "./engine/interface.ts";
import { OperationError } from "./operation-error.ts";
import { OWN_TEXT_END } from "./own-text.ts";
import { lockPageSlugs } from "./pages.ts";

/** What a part's truth says it belongs to. */
export interface PartOwner { key: "part_of" | "conversation_id"; value: string }

/** Who writes the parts of each kind, as `written_by` (a LIKE pattern). Anyone may pick that name; only the server's own writers have no principal. */
export const PART_WRITERS = { part_of: "connector-%", conversation_id: "transcripts-ingest" } as const;

const BY_IMPORT = "v.written_by LIKE $5 AND v.written_by_principal IS NULL";
/** The version is `owner`'s import writing this very part. */
const OWN = `COALESCE(${BY_IMPORT} AND v.compiled_truth_snapshot->>$3 = $4 AND v.compiled_truth_snapshot->>'part' = substring(v.slug FROM '0*([0-9]+)$'), FALSE)`;
/** The import gave the part up, or took it back: neither holds a text. */
const OWN_MARK = `COALESCE(${BY_IMPORT} AND v.body_snapshot = '' AND v.compiled_truth_snapshot ?| ARRAY['deleted_at', 'restored_at'], FALSE)`;

/**
 * Of `slugs`, the live pages, told by their versions since the page began (its last deletion nobody undid), never by its
 * truth, which anyone can copy. `part`: `owner`'s import wrote it, so the import may write it again, also after a person
 * edited it. `untouched`: nobody else wrote it and it holds no note an import brought along, so it may be deleted.
 */
export async function partPages(db: Engine, sourceId: string, owner: PartOwner, slugs: readonly string[]): Promise<Array<{ slug: string; part: boolean; untouched: boolean }>> {
  if (slugs.length === 0) return [];
  // scope: upstream addresses an import of this source writes or gives up; only the address leaves it
  const r = await db.query<{ slug: string; part: boolean; untouched: boolean }>(
    `SELECT p.slug, p.source_id = $2 AND bool_or(${OWN}) AS part,
            p.source_id = $2 AND bool_or(${OWN}) AND bool_and(${OWN} OR ${OWN_MARK}) AND strpos(p.markdown_body, $6) = 0 AS untouched
       FROM pages p LEFT JOIN page_versions v ON v.slug = p.slug AND v.version_n > COALESCE((
              SELECT MAX(d.version_n) FROM page_versions d JOIN page_versions s ON s.slug = d.slug AND s.version_n = d.version_n + 1
               WHERE d.slug = p.slug AND d.body_snapshot = '' AND d.compiled_truth_snapshot ? 'deleted_at'
                 AND NOT (s.body_snapshot = '' AND s.compiled_truth_snapshot ? 'restored_at')), 0)
      WHERE p.slug = ANY($1::text[]) AND p.deleted_at IS NULL
      GROUP BY p.slug, p.source_id ORDER BY p.slug COLLATE "C"`,
    [slugs, sourceId, owner.key, owner.value, PART_WRITERS[owner.key], OWN_TEXT_END],
  );
  return r.rows;
}

/** How the refusal starts: what lets a list of accounts find it among the reasons items are held for. */
export const PART_ADDRESS_TAKEN = "Another page is saved at “";

/** One document's own trouble: several of them never mean that their source is failing. */
export class PartAddressTakenError extends OperationError {
  constructor(slug: string) {
    super("permission_denied",
      `${PART_ADDRESS_TAKEN}${slug}”, where a part of this document belongs. Copy what you need from that page to another one and delete it, then try this document again.`);
    this.name = "PartAddressTakenError";
  }
}

/** Refuse to write parts over a page that is not one of them; inside a write's transaction their locks are held until it ends. */
export async function assertPartsFree(db: Engine, sourceId: string, owner: PartOwner, slugs: readonly string[]): Promise<void> {
  await lockPageSlugs(db, ...slugs);
  const taken = (await partPages(db, sourceId, owner, slugs)).find((p) => !p.part);
  if (taken !== undefined) throw new PartAddressTakenError(taken.slug);
}

import { assertSqlAlias, quarantineFilterFragment } from "../quarantine.ts";
import { andMemberLineage } from "../member-isolation.ts";
import { mirrorPageSlugSql } from "../model-read-opt-out.ts";
import { normalizeScope } from "../source-scope.ts";
import { ownerOnlyLineageSql } from "../owner-only.ts";

/** Legacy canonical grades cannot establish which editable claim they judged. */
export function currentTakeGradeSql(grade: string, take: string): string {
  assertSqlAlias(grade);
  assertSqlAlias(take);
  return `(left(${grade}.evidence_signature, 71) = 'claim:' || encode(sha256(convert_to(${take}.claim_text, 'UTF8')), 'hex') || ':'
    OR (${take}.row_num IS NULL AND ${grade}.evidence_signature NOT LIKE 'claim:%'))`;
}

/** What Memrain's own check last said of the claim as it stands; null before one. */
export function latestVerdictSql(take: string): string {
  assertSqlAlias(take);
  return `(SELECT newest_grade.verdict FROM synth_take_grades newest_grade
    WHERE newest_grade.take_id = ${take}.id AND ${currentTakeGradeSql("newest_grade", take)}
    ORDER BY newest_grade.generated_at DESC, newest_grade.id DESC LIMIT 1)`;
}

/** `resolved_by` of a result Memrain recorded by itself. */
export const AUTO_RESOLVED_BY = "memrain:grade_takes";

/** A take whose outcome says something about judgement: in use, not turned down, and not a plain fact. */
export function countedTakeSql(take: string): string {
  assertSqlAlias(take);
  return `${take}.active AND ${take}.status <> 'rejected' AND ${take}.kind <> 'fact'`;
}

/** Nobody has said how it turned out. An answer written on a page may have no date that can be read. */
export function takeUnansweredSql(take: string): string {
  assertSqlAlias(take);
  return `${take}.resolved_quality IS NULL AND ${take}.resolved_at IS NULL`;
}

/** What a take says and the answer it has, as one value: a write that was made from an older one is refused. */
export function takeRevisionSql(take: string): string {
  assertSqlAlias(take);
  const columns = ["claim_text", "kind", "holder", "weight", "since_date", "until_date", "resolved_quality", "resolved_by", "resolved_source", "resolved_value", "resolved_unit"];
  return `md5(jsonb_build_array(${columns.map((c) => `${take}.${c}`).join(", ")}, extract(epoch FROM ${take}.resolved_at))::text)`;
}

/** A canonical page's existing mirrors may hold it before a subsequent write. */
export function takePageEligibleSql(alias: string, excludeDiary = false): string {
  assertSqlAlias(alias);
  const path = `CASE WHEN ${alias}.source_id = 'default' THEN ${alias}.slug ELSE ${alias}.source_id || '/' || ${alias}.slug END`;
  return `${alias}.deleted_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM documents take_mirror
     WHERE take_mirror.source_id = ${alias}.source_id
       AND take_mirror.source_path IN ('page://' || ${path}, 'page-truth://' || ${path})
       AND (take_mirror.deleted_at IS NOT NULL OR NOT (${quarantineFilterFragment("take_mirror")}))
  )${excludeDiary ? ` AND ${alias}.slug NOT LIKE 'life/diary/%' AND lower(btrim(${alias}.type)) NOT IN ('diary','journal')` : ""}`;
}

/** ` AND` the page is open to the caller: by folder rules, member lineage and, for a remote caller, owner-only lineage. */
export function takePageOpenSql(alias: string, remote = false): string {
  return `${andMemberLineage("page", `${alias}.slug`)}${remote ? ` AND ${ownerOnlyLineageSql("page", `${alias}.slug`)}` : ""}`;
}

/** row_num is the discriminator; a foreign document named like a slug is never its owner. */
export function takeOwnerSourceSql(alias: string, excludeDiary = false): string {
  assertSqlAlias(alias);
  return `(CASE WHEN ${alias}.row_num IS NOT NULL THEN (
    SELECT take_page.source_id FROM pages take_page WHERE take_page.slug = ${alias}.source_ref
      AND ${takePageEligibleSql("take_page", excludeDiary)}
  ) ELSE (
    SELECT take_doc.source_id FROM documents take_doc WHERE take_doc.id = ${alias}.source_ref
      AND take_doc.deleted_at IS NULL AND ${quarantineFilterFragment("take_doc")}
      AND NOT EXISTS (
        SELECT 1 FROM pages take_mirrored_page
         WHERE take_mirrored_page.source_id = take_doc.source_id
           -- Implied by the path match below, which no index serves.
           AND take_mirrored_page.slug = ${mirrorPageSlugSql("take_doc")}
           AND take_doc.source_path IN (
             'page://' || CASE WHEN take_doc.source_id = 'default' THEN take_mirrored_page.slug ELSE take_doc.source_id || '/' || take_mirrored_page.slug END,
             'page-truth://' || CASE WHEN take_doc.source_id = 'default' THEN take_mirrored_page.slug ELSE take_doc.source_id || '/' || take_mirrored_page.slug END)
           AND (take_mirrored_page.deleted_at IS NOT NULL
             ${excludeDiary ? "OR take_mirrored_page.slug LIKE 'life/diary/%' OR lower(btrim(take_mirrored_page.type)) IN ('diary','journal')" : ""})
      )
      ${excludeDiary ? `AND take_doc.source_path NOT LIKE '%/life/diary/%' AND take_doc.source_path NOT LIKE 'life/diary/%'
        AND lower(btrim(COALESCE(take_doc.frontmatter->>'type',''))) NOT IN ('diary','journal')` : ""}
  ) END)`;
}

export function takeOwnerFilterSql(alias: string, params: unknown[], options: {
  sourceIds?: readonly string[]; excludeDiary?: boolean;
} = {}): string {
  const owner = takeOwnerSourceSql(alias, options.excludeDiary);
  const sources = normalizeScope(options.sourceIds);
  // A remote read (the diary fence's caller) also skips a take drawn from an owner-only source.
  const lineage = (options.excludeDiary ? ` AND ${ownerOnlyLineageSql("take", `${alias}.id`)}` : "") + andMemberLineage("take", `${alias}.id`);
  if (sources !== undefined) {
    params.push(sources);
    return ` AND ${owner} = ANY($${params.length}::text[])${lineage}`;
  }
  if (options.excludeDiary) return ` AND ${owner} IS NOT NULL${lineage}`;
  // Preserve unscoped legacy rows without inventing an owner for grading or scoped reads.
  return ` AND (${owner} IS NOT NULL OR (${alias}.row_num IS NULL AND NOT EXISTS (
    SELECT 1 FROM documents take_origin WHERE take_origin.id = ${alias}.source_ref
      AND (take_origin.source_id IS NOT NULL OR take_origin.deleted_at IS NOT NULL OR NOT (${quarantineFilterFragment("take_origin")})))))${lineage}`;
}

export function takePrincipalSql(alias: string): string {
  assertSqlAlias(alias);
  return `(CASE WHEN ${alias}.row_num IS NOT NULL THEN (
    SELECT pv.written_by_principal FROM page_versions pv JOIN pages pp ON pp.slug = pv.slug AND pp.source_id = pv.source_id
     WHERE pp.slug = ${alias}.source_ref AND pp.deleted_at IS NULL ORDER BY pv.version_n DESC LIMIT 1
  ) ELSE NULL END)`;
}

/**
 * check_claims: before an agent states numbers, it checks them against the
 * allowed-claims pages the caller can read (frontmatter `claims: allowed`,
 * dated lines such as `- 2026-03-01: ARR is $2.1M. Source: billing export.`).
 * Matching is deterministic (core/claims/check.ts); no model is called.
 *
 * Pages are read at the caller's scope: its sources, the page read floor
 * (eligiblePageSql) and folder rules, so a line it cannot read never supports
 * or contradicts anything. A page written by an agent or from outside text
 * (trust tier agent or external) or held in quarantine is not used, and the
 * result names it under `skipped`: an agent must not approve its own claims.
 */
import type { Engine } from "../engine/interface.ts";
import { OperationError } from "../operation-error.ts";
import { andSourceScope } from "../source-scope.ts";
import { eligiblePageSql } from "../bounded-read.ts";
import { andFolderPage, andFolderSlug } from "../folder-access.ts";
import { isQuarantined } from "../quarantine.ts";
import { allowedLines, checkClaim, claimsWithin, extractClaims, type AllowedLine } from "./check.ts";

export const CHECK_CLAIMS_MAX_CHARS = 20_000;
const MAX_ALLOWED_PAGES = 200;
/** Allowed lines compared per call, the newest ones, and numbers checked per draft: every number is compared with every line. */
const MAX_ALLOWED_LINES = 2000;
const MAX_CLAIM_NUMBERS = 500;
export type SkipReason = "quarantined" | "external" | "written_by_agent";

export async function checkClaims(
  engine: Engine,
  text: unknown,
  opts: { sourceIds: string[] | undefined; remote: boolean },
): Promise<Record<string, unknown>> {
  if (typeof text !== "string" || !text.trim() || text.length > CHECK_CLAIMS_MAX_CHARS) {
    throw new OperationError("invalid_params", `check_claims: \`text\` must be 1 to ${CHECK_CLAIMS_MAX_CHARS} characters`, "Pass the draft, e.g. \"We have 20 paying customers.\"");
  }
  const params: unknown[] = [];
  const pages = (await engine.query<{ slug: string; source_id: string; markdown_body: string; trust_tier: string | null; compiled_truth: Record<string, unknown> | null }>(
    // scope: the caller's sources via andSourceScope, the read floor and folder rules
    `SELECT p.slug, p.source_id, p.markdown_body, p.trust_tier, p.compiled_truth
       FROM pages p
      WHERE p.compiled_truth->>'claims' = 'allowed' AND ${eligiblePageSql("p", opts.remote)}${andSourceScope("p.source_id", opts.sourceIds, params)}
        ${andFolderSlug("p.source_id", "p.slug")}${andFolderPage("p.slug")}
      ORDER BY p.updated_at DESC
      LIMIT ${MAX_ALLOWED_PAGES}`,
    params,
  )).rows;
  const lines: AllowedLine[] = [];
  const skipped: Array<{ slug: string; source_id: string; reason: SkipReason }> = [];
  let read = 0;
  for (const page of pages) {
    const reason: SkipReason | null = isQuarantined(page.compiled_truth) ? "quarantined"
      : page.trust_tier === "external" ? "external"
      : page.trust_tier === "agent" ? "written_by_agent"
      : null;
    if (reason) { skipped.push({ slug: page.slug, source_id: page.source_id, reason }); continue; }
    read++;
    lines.push(...allowedLines({ slug: page.slug, source_id: page.source_id, body: page.markdown_body }));
  }
  const linesTruncated = lines.length > MAX_ALLOWED_LINES;
  if (linesTruncated) lines.sort((a, b) => b.date.localeCompare(a.date)).splice(MAX_ALLOWED_LINES);
  const found = extractClaims(text);
  const checked = claimsWithin(found, MAX_CLAIM_NUMBERS);
  const claims = checked.map((claim) => checkClaim(claim, lines));
  const count = (status: string) => claims.filter((c) => c.status === status).length;
  const truncated = pages.length >= MAX_ALLOWED_PAGES;
  return {
    claims,
    summary: { supported: count("supported"), conflicts: count("conflicts"), not_found: count("not_found") },
    allowed_pages: read,
    ...(skipped.length ? { skipped } : {}),
    ...(truncated ? { pages_truncated: true } : {}),
    ...(linesTruncated ? { lines_truncated: true } : {}),
    ...(checked.length < found.length ? { claims_unchecked: found.length - checked.length } : {}),
    note: "not_found means no allowed claim covers the sentence, not that it is false."
      + (skipped.length ? ` ${skipped.length} allowed-claims page(s) were not used; skipped names each and why.` : "")
      + (truncated ? ` Only the ${MAX_ALLOWED_PAGES} most recently changed allowed-claims pages were read.` : "")
      + (linesTruncated ? ` Only the ${MAX_ALLOWED_LINES} newest allowed lines were compared.` : "")
      + (checked.length < found.length ? ` The last ${found.length - checked.length} claim(s) were not checked: send the rest of the draft in another call.` : ""),
  };
}

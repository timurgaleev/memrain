/**
 * `memrain connectors tiers --preview`: on the data as stored now, how many
 * pages each model-reading phase leaves out because they opt out of model
 * reads (model-read-opt-out.ts), per source and reason, and how many mail
 * pages carry each tier. Read-only, no model call.
 *
 * Each phase is counted over its coarse candidate set (type, length and the
 * slugs it never reads), not its exact next batch: its own watermarks and
 * caps are left out, so a count is the most it could have read of these pages.
 * The document phases share one count: each could gather any of those
 * documents (grading, auto-think and deep-synth through search). On-write
 * extraction is left out: it reads a page only when that page is written.
 * `on` says whether the phase's switch is set in this process's environment.
 */
import type { Engine } from "./engine/interface.ts";
import { EXTRACTION_ELIGIBLE_TYPES } from "./facts-extract.ts";
import { connectorPageSql } from "./connectors/page-kind.ts";
import { CONNECTOR_PAGE_TYPES } from "./connectors/render.ts";
import { ELIGIBLE_TYPES as CHRONICLE_TYPES, RESCUE_SLUG_PREFIXES as CHRONICLE_PREFIXES } from "./chronicle/eligibility.ts";
import { notSynthesizedDocSql, notSynthesizedPageSql } from "./page-index.ts";
import { docOptOutReasonSql, docOptOutSql, pageOptOutReasonSql, pageOptOutSql } from "./model-read-opt-out.ts";

export interface PhaseSkip { source_id: string; reason: string; pages: number }

export interface PhaseReport {
  phase: string;
  /** The switch that turns the phase on, and whether it is set here. */
  switch: string;
  on: boolean;
  /** Pages (or, for the document phases, documents) it leaves out. */
  skipped: number;
  by_source: PhaseSkip[];
}

export interface TierCount { source_id: string; tier: string; pages: number }

export interface ModelReadPreview {
  phases: PhaseReport[];
  /** Live mail pages per source and tier (`full` when unmarked). */
  mail_tiers: TierCount[];
}

// The switches these phases read take 1 or true (factsExtractionEnabled, contextualLlmEnabled and the rest).
const ON = new Set(["1", "true"]);

function lit(values: readonly string[]): string {
  return `(${values.map(v => `'${v.replace(/'/g, "''")}'`).join(",")})`;
}

interface PagePhase { phase: string; switch: string; where: string }

const MAIL = `'${CONNECTOR_PAGE_TYPES.mail}'`;

const PAGE_PHASES: readonly PagePhase[] = [
  { phase: "connector_facts", switch: "MEMRAIN_FACTS_EXTRACTION",
    where: `p.type IN ${lit([CONNECTOR_PAGE_TYPES.mail, CONNECTOR_PAGE_TYPES.chat, CONNECTOR_PAGE_TYPES.meeting])} AND length(btrim(p.markdown_body)) >= 80` },
  { phase: "facts_backfill", switch: "MEMRAIN_FACTS_EXTRACTION",
    where: `p.type IN ${lit(EXTRACTION_ELIGIBLE_TYPES)} AND length(btrim(p.markdown_body)) >= 80 AND NOT ${connectorPageSql("p")}` },
  { phase: "enrich_thin", switch: "MEMRAIN_ENRICH_THIN",
    where: `length(btrim(p.markdown_body)) >= 40 AND (EXISTS (SELECT 1 FROM links l WHERE l.source_slug = p.slug) OR EXISTS (SELECT 1 FROM links l WHERE l.target_slug = p.slug))` },
  { phase: "reflections", switch: "MEMRAIN_REFLECTIONS",
    where: `p.type IN ${lit(EXTRACTION_ELIGIBLE_TYPES)} AND length(btrim(p.markdown_body)) >= 200` },
  { phase: "patterns", switch: "MEMRAIN_PATTERNS", where: `p.slug LIKE 'reflections/%'` },
  { phase: "chronicle", switch: "MEMRAIN_AUTO_CHRONICLE",
    where: `(p.type IN ${lit(CHRONICLE_TYPES)} OR ${CHRONICLE_PREFIXES.map(pre => `p.slug LIKE '${pre}%'`).join(" OR ")}) AND p.type <> '${CONNECTOR_PAGE_TYPES.calendar}'` },
  { phase: "reply_judge", switch: "MEMRAIN_LOOPS_REPLY_JUDGE",
    where: `EXISTS (SELECT 1 FROM open_loops l WHERE l.page_slug = p.slug AND l.source_id = p.source_id AND l.status = 'open' AND l.loop_type IN ('unanswered_inbound', 'rsvp_owed', 'commitment_owed_by_me', 'decision_pending') AND l.detector <> 'manual')` },
  { phase: "digest_advice", switch: "MEMRAIN_DIGEST_ADVICE",
    where: `EXISTS (SELECT 1 FROM open_loops l WHERE l.page_slug = p.slug AND l.source_id = p.source_id AND l.loop_type IN ('unanswered_inbound', 'rsvp_owed', 'commitment_owed_by_me', 'commitment_owed_to_me', 'decision_pending'))` },
];

/** Phases that read documents (page mirrors and files) rather than pages: one count serves them all. */
const DOC_PHASES: ReadonlyArray<{ phase: string; switch: string }> = [
  { phase: "extract_atoms", switch: "MEMRAIN_DREAM_SYNTHESIS" },
  { phase: "propose_takes", switch: "MEMRAIN_DREAM_SYNTHESIS" },
  { phase: "grade_takes", switch: "MEMRAIN_DREAM_SYNTHESIS" },
  { phase: "drift", switch: "MEMRAIN_DRIFT" },
  { phase: "contextual_llm", switch: "MEMRAIN_CONTEXTUAL_LLM" },
  { phase: "auto_think", switch: "MEMRAIN_AUTO_THINK" },
  { phase: "deep_synth", switch: "MEMRAIN_DEEP_SYNTH" },
];

function report(phase: string, sw: string, env: NodeJS.ProcessEnv, rows: PhaseSkip[]): PhaseReport {
  return {
    phase, switch: sw, on: ON.has((env[sw] ?? "").trim().toLowerCase()),
    skipped: rows.reduce((n, r) => n + r.pages, 0), by_source: rows,
  };
}

const counted = (rows: Array<{ source_id: string; reason: string; n: number | string }>): PhaseSkip[] =>
  rows.map(r => ({ source_id: r.source_id, reason: r.reason, pages: Number(r.n) }));

export async function previewModelReads(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<ModelReadPreview> {
  const phases: PhaseReport[] = [];
  for (const ph of PAGE_PHASES) {
    const r = await engine.query<{ source_id: string; reason: string; n: number | string }>(
      // scope: operator-only the preview counts every source's opted-out pages per phase
      `SELECT p.source_id, ${pageOptOutReasonSql("p")} AS reason, count(*) AS n
         FROM pages p
        WHERE p.deleted_at IS NULL AND ${notSynthesizedPageSql("p")} AND (${ph.where}) AND ${pageOptOutSql("p")}
        GROUP BY 1, 2 ORDER BY 1, 2`,
    );
    phases.push(report(ph.phase, ph.switch, env, counted(r.rows)));
  }
  const docs = await engine.query<{ source_id: string; reason: string; n: number | string }>(
    // scope: operator-only the preview counts every source's opted-out documents
    `SELECT COALESCE(d.source_id, 'default') AS source_id, ${docOptOutReasonSql("d")} AS reason,
            count(*) AS n
       FROM documents d
      WHERE d.deleted_at IS NULL AND COALESCE(d.frontmatter->>'kind', '') <> 'code'
        AND ${notSynthesizedDocSql("d")} AND ${docOptOutSql("d")}
      GROUP BY 1, 2 ORDER BY 1, 2`,
  );
  const docRows = counted(docs.rows);
  for (const ph of DOC_PHASES) phases.push(report(ph.phase, ph.switch, env, docRows));
  const tiers = await engine.query<{ source_id: string; tier: string; n: number | string }>(
    // scope: operator-only the preview counts every source's mail pages per tier
    `SELECT p.source_id, COALESCE(p.compiled_truth->>'ingest_tier', 'full') AS tier, count(*) AS n
       FROM pages p WHERE p.deleted_at IS NULL AND p.type = ${MAIL}
      GROUP BY 1, 2 ORDER BY 1, 2`,
  );
  return { phases, mail_tiers: tiers.rows.map(r => ({ source_id: r.source_id, tier: r.tier, pages: Number(r.n) })) };
}

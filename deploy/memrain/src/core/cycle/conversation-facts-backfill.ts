/**
 * conversation-facts-backfill — opt-in, default-OFF cycle phase that runs the
 * on-write fact extractor over prose pages that have never been extracted, so a
 * transcript imported outside the MCP write path (bulk import, sync) still gets
 * its facts unattended, mapped onto memrain's per-page extractor.
 *
 * PAID (Bedrock Sonnet): follows MEMRAIN_FACTS_EXTRACTION unless overridden
 * by MEMRAIN_FACTS_BACKFILL (0 disables, 1 enables independently). The daemon
 * schedules it once per UTC day outside quiet hours; CLI can request it too.
 * A brain-wide USD budget (MEMRAIN_FACTS_BACKFILL_BUDGET_USD, default $1) and a
 * per-run page cap bound the spend; the phase stops cleanly when either is hit.
 *
 * Idempotency: a page is covered by a `facts_backfill_scans` row for its
 * (source_id, slug, content_hash, FACTS_EXTRACT_VERSION) — `zero_yield` when the
 * paid call read cleanly and yielded no new fact, `extracted` when it wrote
 * facts (mig 129). Editing the page or bumping the extractor version therefore
 * re-opens it. A page with no `extracted` row yet still counts as covered when
 * it has a fact authored by the on-write writer (`facts-extract`) keyed to its
 * (slug, source_id) — the coverage pages had before the watermark existed —
 * until a backfill run writes a watermark for it, and only while the page has
 * not been updated since the newest such fact. Malformed, truncated, budget
 * and model-error outcomes, a span the model declined to read (a refusal or a
 * content filter, even in halves), and extracted facts that failed to write,
 * write no row and stay retryable; a parked failure on the page's current body
 * also outranks that on-write coverage, so the retry is not hidden by the facts
 * the partial read already wrote, and so does a run the cap stopped with
 * windows unread (`facts_page_cuts`, mig 230).
 *
 * Resumable: every window read cleanly is remembered (`facts_window_reads`),
 * so a rerun skips it. A capped page resumes at its first unread window, and
 * an edit outside the text the extractor reads costs no call.
 *
 * FALLS-OPEN: a per-page failure is collected in `errors[]`; the phase never
 * throws (the cycle marks it `warn` when errors[] is non-empty).
 */
import type { Storage } from "../storage.ts";
import { runAsPath } from "../budget.ts";
import { connectorPageSql } from "../connectors/page-kind.ts";
import {
  EXTRACTION_ELIGIBLE_TYPES,
  FACTS_EXTRACT_VERSION,
  factsReadVersion,
  ON_WRITE_WRITER,
  extractFactsForPage,
  factsExtractionEnabled,
  type ExtractForPageResult,
} from "../facts-extract.ts";
import { resolveFactsModel } from "../llm/sonnet.ts";
import type { SonnetCallInput, SonnetFn } from "../llm/sonnet.ts";
import type { LlmFn } from "../llm/haiku.ts";
import { filterWorthwhile, worthGateEnabled } from "../synthesis/worth-gate.ts";
import { phaseFenceCheck } from "./phase-context.ts";
import { quarantineFilterFragment } from "../quarantine.ts";
import { modelReadablePageSql } from "../model-read-opt-out.ts";
import { PAGE_MIRROR_PATH_SQL, notSynthesizedPageSql, pageSourcePath } from "../page-index.ts";
import { recordSynthFailure, clearSynthFailure, type SynthPhase } from "../synthesis/synth-failures.ts";
import { resolveSonnetFn } from "../llm/sonnet.ts";
import { FACT_TYPE_SLOT_TAG_SYSTEM, SLOT_TAG_SYSTEM } from "../fact-slot-tagging.ts";
import {
  BATCH_MIN_RECORDS,
  batchLaneRequested,
  behindLedger,
  openBatchJobs,
  openBatchLane,
  returnStranded,
  type PickupReport,
  type SubmitReport,
} from "../llm/batch/lane.ts";
import type { BatchTransport } from "../llm/batch/aws.ts";

export interface ConversationFactsBackfillOptions {
  /** Cap on pages processed per run. Default 50. */
  maxPages?: number;
  /** Brain-wide USD ceiling for the run. Default from env / $1. */
  maxBudgetUsd?: number;
  /** Test seam — inject a fake model; also bypasses the MEMRAIN_FACTS_BACKFILL gate. */
  sonnetFn?: SonnetFn;
  modelId?: string;
  /**
   * Pre-screen each page with the cached Haiku worth gate before paying Sonnet
   * on it. Default from MEMRAIN_WORTH_GATE (OFF). The gate is fail-open — a judge
   * error keeps the page.
   */
  worthGate?: boolean;
  /** Haiku seam for the worth gate (tests). */
  worthLlmFn?: LlmFn;
  /**
   * Send the extraction calls through the Bedrock batch lane (half price,
   * answers applied on a later run). Default MEMRAIN_BEDROCK_BATCH (off).
   */
  batch?: boolean;
  /** Test seam: the batch lane's S3 and Bedrock calls. */
  batchTransport?: BatchTransport;
}

export interface ConversationFactsBackfillResult {
  ran: boolean;
  reason?: string;
  pagesConsidered: number;
  pagesProcessed: number;
  factsWritten: number;
  /** Pages memoized as zero-yield this run (skipped by later runs until edited). */
  zeroYieldRecorded: number;
  /** Pages the worth gate screened out before any Sonnet spend. */
  worthSkipped: number;
  spentUsd: number;
  budgetExhausted: boolean;
  errors: { slug: string; message: string }[];
  /** Pages left open because their request went to a Bedrock batch. */
  batchQueued?: number;
  /** What the batch lane did this run, when it is on. */
  batch?: { pickup: PickupReport; submit: SubmitReport | null };
}

const DEFAULT_MAX_PAGES = 50;
/** Pages one run may read on the batch lane: enough requests for a batch job. */
const BATCH_MAX_PAGES = 500;

export function backfillEnabled(
  env: string | undefined = process.env["MEMRAIN_FACTS_BACKFILL"],
  extractionEnv: string | undefined = process.env["MEMRAIN_FACTS_EXTRACTION"],
): boolean {
  if (env === undefined || env.trim() === "") return factsExtractionEnabled(extractionEnv);
  const v = (env ?? "").trim().toLowerCase();
  return v === "1" || v === "true";
}

function defaultBudgetUsd(): number {
  const raw = (process.env["MEMRAIN_FACTS_BACKFILL_BUDGET_USD"] ?? "").trim();
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 1.0;
}

/** A page the extraction routine reads: its live row and the body hash it is watermarked on. */
export interface FactsPageRow {
  slug: string;
  type: string;
  markdown_body: string;
  source_id: string;
  content_hash: string;
}

/** The spend wallet path the backfill's extraction calls are booked under. */
export const BACKFILL_SPEND_PATH = "conversation-facts-backfill";

export function conversationFactsBackfillPhase(
  storage: Storage,
  opts: ConversationFactsBackfillOptions = {},
): Promise<ConversationFactsBackfillResult> {
  return runAsPath(BACKFILL_SPEND_PATH, () => backfillRun(storage, opts));
}

async function backfillRun(
  storage: Storage,
  opts: ConversationFactsBackfillOptions,
): Promise<ConversationFactsBackfillResult> {
  const empty: ConversationFactsBackfillResult = {
    ran: false,
    pagesConsidered: 0,
    pagesProcessed: 0,
    factsWritten: 0,
    zeroYieldRecorded: 0,
    worthSkipped: 0,
    spentUsd: 0,
    budgetExhausted: false,
    errors: [],
  };

  const useBatch = opts.batch ?? batchLaneRequested();
  const model = resolveFactsModel(opts.modelId, "facts_extract");
  // Batches already sent are collected even with the lane or the backfill
  // turned off since: Bedrock billed them, so their cost must reach the ledger.
  // Collected only: what is turned off sends nothing.
  const extracts = opts.sonnetFn !== undefined || backfillEnabled();
  const inFlight = await openBatchJobs(storage.engine(), BACKFILL_SPEND_PATH);
  const opened = useBatch || inFlight > 0
    ? await openBatchLane(storage.engine(), {
      phase: BACKFILL_SPEND_PATH,
      model,
      ...(opts.batchTransport ? { transport: opts.batchTransport } : {}),
    })
    : null;
  // Asked for but unable to run: refused as a whole, so a misconfigured lane
  // never falls back to the full rate unseen.
  if (useBatch && opened && "unavailable" in opened) {
    return { ...empty, reason: opened.unavailable, errors: [{ slug: "bedrock-batch", message: opened.unavailable }] };
  }
  const lane = opened && !("unavailable" in opened) ? opened : null;
  const laneErrors = opened && "unavailable" in opened
    ? [{ slug: "bedrock-batch", message: `${inFlight} batch job(s) in flight cannot be collected: ${opened.unavailable}` }]
    : [];
  const pickup = lane ? await lane.pickup({ collectOnly: !useBatch || !extracts }) : null;
  if (!lane) await returnStranded(storage.engine(), BACKFILL_SPEND_PATH);
  for (const message of pickup?.errors ?? []) laneErrors.push({ slug: "bedrock-batch", message });

  // Tests inject a sonnetFn; live runs require extraction or backfill opt-in.
  if (!extracts) {
    return {
      ...empty,
      reason: "backfill disabled: enable MEMRAIN_FACTS_EXTRACTION or set MEMRAIN_FACTS_BACKFILL=1",
      errors: laneErrors,
      ...(pickup ? { batch: { pickup, submit: null } } : {}),
    };
  }

  const maxPages = opts.maxPages ?? (useBatch ? BATCH_MAX_PAGES : DEFAULT_MAX_PAGES);
  const cap = opts.maxBudgetUsd ?? defaultBudgetUsd();

  const rows = await storage.engine().query<FactsPageRow>(
    `SELECT p.slug, p.type, p.markdown_body, p.source_id, p.content_hash
       FROM pages p
      WHERE p.deleted_at IS NULL
        AND p.type = ANY($1::text[])
        AND length(btrim(p.markdown_body)) >= 80
        AND p.slug NOT LIKE 'wiki/agents/%'
        AND ${notSynthesizedPageSql("p")}
        -- A page that opts out of model reads (its truth or frontmatter) is never selected.
        AND ${modelReadablePageSql("p")}
        -- Connector text is extracted by the connector pipeline, under its own caps.
        AND NOT ${connectorPageSql("p")}
        -- A page the gate quarantined in search is not mined for facts either.
        AND NOT EXISTS (
          SELECT 1 FROM documents qd
           WHERE qd.source_path = ${PAGE_MIRROR_PATH_SQL}
             AND NOT (${quarantineFilterFragment("qd")})
        )
        AND NOT (
          -- Match on (source_slug, source_id): a same-slug page in ANOTHER
          -- source must not mask THIS page's un-extracted facts (pages are
          -- keyed by (slug, source_id), so slug alone over-skips cross-source).
          -- Only a body no newer than the newest such fact counts as covered:
          -- an edit since then re-opens the page.
          COALESCE(
            (SELECT max(f.written_at) FROM entity_facts f
              WHERE f.source_slug = p.slug
                AND f.source_id = p.source_id
                AND f.written_by = $2) >= p.updated_at,
            false
          )
          -- Once a run has watermarked the page, only the watermark below
          -- decides; an on-write fact from an older body must not hide an edit.
          AND NOT EXISTS (
            SELECT 1 FROM facts_backfill_scans x
             WHERE x.source_id = p.source_id
               AND x.slug = p.slug
               AND x.outcome = 'extracted'
          )
          AND NOT EXISTS (
            SELECT 1 FROM synth_failures pf
             WHERE pf.doc_id = ${PAGE_MIRROR_PATH_SQL} AND pf.phase = 'facts-backfill'
               AND pf.content_hash = p.content_hash AND pf.kind <> 'skipped'
          )
          -- A run the cap stopped mid-page wrote facts for the windows it read;
          -- they must not hide the windows it left, also after a later edit,
          -- until a run reads the whole body (facts-window-reads.ts).
          AND NOT EXISTS (
            SELECT 1 FROM facts_page_cuts pc
             WHERE pc.source_id = p.source_id AND pc.slug = p.slug
          )
        )
        -- Before LIMIT, so memoized zero-yield pages do not take this run's slots.
        -- A cut mark outranks the watermark: a later run (another model, on
        -- write) that the cap stopped on the same body still gets finished.
        AND (NOT EXISTS (
          SELECT 1 FROM facts_backfill_scans s
           WHERE s.source_id = p.source_id
             AND s.slug = p.slug
             AND s.content_hash = p.content_hash
             AND s.extractor_version = $4
        ) OR EXISTS (
          SELECT 1 FROM facts_page_cuts sc
           WHERE sc.source_id = p.source_id AND sc.slug = p.slug
        ))
        AND NOT EXISTS (
          SELECT 1 FROM synth_failures f
           WHERE f.doc_id = ${PAGE_MIRROR_PATH_SQL} AND f.phase = 'facts-backfill'
             AND f.content_hash = p.content_hash AND f.model = $5
             AND f.next_eligible_at > now()
        )
      ORDER BY p.updated_at DESC
      LIMIT $3`,
    [[...EXTRACTION_ELIGIBLE_TYPES], ON_WRITE_WRITER, maxPages, FACTS_EXTRACT_VERSION, model],
  );

  const result: ConversationFactsBackfillResult = { ...empty, ran: true, errors: laneErrors };
  let spent = 0;

  let pages = rows.rows;

  // Worth gate (opt-in): screen out low-signal pages with the cached Haiku
  // judge BEFORE any Sonnet spend. Fail-open — gate errors keep the page.
  if (opts.worthGate ?? worthGateEnabled()) {
    const gate = await filterWorthwhile(
      storage.engine(),
      pages.map((p) => ({ ref: p.slug, content: p.markdown_body })),
      opts.worthLlmFn ? { llmFn: opts.worthLlmFn } : {},
    );
    result.worthSkipped = gate.skipped;
    for (const e of gate.errors) {
      const idx = e.indexOf(": ");
      result.errors.push({
        slug: idx > 0 ? e.slice(0, idx) : "worth-gate",
        message: idx > 0 ? e.slice(idx + 2) : e,
      });
    }
    pages = pages.filter((p) => gate.kept.has(p.slug));
  }

  // On the lane, the extraction calls are captured for a batch; the slot
  // tagger runs on the normal route, since its answer is needed at once. With
  // fewer pages than a batch needs, or the lane off, stored answers come from
  // the ledger, a request in an open batch waits for it (also when that batch
  // cannot be collected now), and every other call takes the normal route.
  const base = resolveSonnetFn(opts.sonnetFn, { modelId: model, feature: "facts_extract" });
  const tagsSlots = (i: SonnetCallInput) => i.system === SLOT_TAG_SYSTEM || i.system === FACT_TYPE_SLOT_TAG_SYSTEM;
  const sonnetFn = lane
    ? lane.wrap(base, tagsSlots, { capture: useBatch && pages.length >= BATCH_MIN_RECORDS })
    : behindLedger(storage.engine(), BACKFILL_SPEND_PATH, model, base, tagsSlots);

  for (const page of pages) {
    await phaseFenceCheck();
    result.pagesConsidered += 1;
    // Brain-wide budget stop: if the prior spend already reached the cap, stop
    // before dispatching another paid call.
    if (spent >= cap) {
      result.budgetExhausted = true;
      break;
    }
    try {
      const out = await extractAndRecordPage(storage, page, {
        phase: "facts-backfill",
        model,
        sonnetFn,
        ...(opts.modelId ? { modelId: opts.modelId } : {}),
        // Give each page the remaining brain-wide headroom as its per-call cap.
        maxBudgetUsd: Math.max(cap - spent, 0.000001),
      });
      spent += out.result.spentUsd;
      result.factsWritten += out.result.factsWritten;
      result.pagesProcessed += 1;
      for (const message of out.errors) result.errors.push({ slug: page.slug, message });
      if (out.recorded === "zero_yield") result.zeroYieldRecorded += 1;
      if (out.result.absorbed === "batch_queued") result.batchQueued = (result.batchQueued ?? 0) + 1;
    } catch (e) {
      result.errors.push({
        slug: page.slug,
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  if (lane) {
    const submit = useBatch ? await lane.submit(Math.max(cap - spent, 0)) : null;
    if (submit?.refused) result.errors.push({ slug: "bedrock-batch", message: `batch not sent: ${submit.refused}` });
    if (submit?.error) result.errors.push({ slug: "bedrock-batch", message: submit.error });
    result.batch = { pickup: pickup!, submit };
  }

  result.spentUsd = Number(spent.toFixed(6));
  return result;
}

export interface ExtractPageOptions {
  /** The backoff phase a failed or declined read parks the page under. */
  phase: SynthPhase;
  /** The resolved extraction model: the backoff key and the watermark's model. */
  model: string;
  /** USD ceiling for this page's calls. */
  maxBudgetUsd: number;
  sonnetFn?: SonnetFn;
  modelId?: string;
  /** Author stamped on the written facts; omitted → the on-write writer. */
  writtenBy?: string;
  /** Write gate fails closed: a gate error is thrown and nothing of the batch lands. */
  gateOnError?: "throw";
  notabilityFilter?: "all" | "high-only";
  /** Extractor calls a long page may take; omitted → MEMRAIN_FACTS_MAX_WINDOWS. */
  maxWindows?: number;
}

export interface ExtractPageOutcome {
  result: ExtractForPageResult;
  /** Why the page stays open, one line per cause; empty for a clean read. */
  errors: string[];
  /** The watermark written for the body read, or null when the page stays open. */
  recorded: "zero_yield" | "extracted" | null;
  /** The page was parked under `phase` by this read (an unreadable answer or a declined span). */
  parked: boolean;
}

/**
 * One page through the paid extractor, then its bookkeeping: an unreadable
 * answer or a declined span parks the page under `phase`, a clean read clears
 * that and writes the watermark against the body it read. Throws what the
 * extractor throws (a gate error under `gateOnError`).
 */
export async function extractAndRecordPage(
  storage: Storage,
  page: FactsPageRow,
  opts: ExtractPageOptions,
): Promise<ExtractPageOutcome> {
  const r = await extractFactsForPage(storage, {
    slug: page.slug,
    type: page.type,
    body: page.markdown_body,
    sourceId: page.source_id,
    ...(opts.sonnetFn ? { sonnetFn: opts.sonnetFn } : {}),
    ...(opts.modelId ? { modelId: opts.modelId } : {}),
    ...(opts.writtenBy ? { writtenBy: opts.writtenBy } : {}),
    ...(opts.gateOnError ? { gateOnError: opts.gateOnError } : {}),
    ...(opts.notabilityFilter ? { notabilityFilter: opts.notabilityFilter } : {}),
    ...(opts.maxWindows ? { maxWindows: opts.maxWindows } : {}),
    maxBudgetUsd: opts.maxBudgetUsd,
  });
  const errors: string[] = [];
  const docId = pageSourcePath(page.slug, page.source_id);
  // A page whose paid call came back unreadable writes no fact row, so the
  // "has a written_by row" marker above never fires and the next run pays
  // for it again. Surface it (the cycle marks the phase `warn`) instead of
  // letting that loop bill silently forever.
  if (r.absorbed === "parse_failure" || r.absorbed === "output_truncated") errors.push(`extraction absorbed: ${r.absorbed}`);
  // A span the model declined leaves the page unfinished: it is parked
  // like a failed read and asked again after the backoff, never memoized.
  const declined = r.declinedRanges?.length ?? 0;
  if (declined > 0) errors.push(`the model declined ${declined} span(s); retried after the backoff`);
  // Parked once per read, whichever of the two it was.
  const parkKind = r.absorbed === "output_truncated" ? "truncated" as const
    : r.absorbed === "parse_failure" ? "unparseable" as const
      : declined > 0 ? "llm_error" as const : null;
  if (parkKind !== null) {
    await recordSynthFailure(storage.engine(), {
      docId, phase: opts.phase, contentHash: page.content_hash, model: opts.model, kind: parkKind,
    });
  }
  if (r.absorbed === null && declined === 0 && !r.held) await clearSynthFailure(storage.engine(), docId, opts.phase);
  // Facts that failed to write were never persisted: the page is not
  // empty, so it must stay open for the next run rather than be memoized.
  if (r.factsFailed > 0) errors.push(`${r.factsFailed} extracted fact(s) failed to write`);
  // A clean read is watermarked against the body it read, so an edit
  // re-opens the page; `zero_yield` when it wrote nothing new. A held page was
  // not read, or its facts were dropped: it stays open until it is released.
  if (r.held || r.absorbed !== null || r.factsFailed > 0 || declined > 0) return { result: r, errors, recorded: null, parked: parkKind !== null };
  const outcome = r.factsWritten === 0 ? "zero_yield" : "extracted";
  await storage.engine().query(
    `INSERT INTO facts_backfill_scans
       (source_id, slug, content_hash, extractor_version, outcome, facts_skipped, model_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT DO NOTHING`,
    [page.source_id, page.slug, page.content_hash, factsReadVersion(page.type), outcome, r.factsSkipped, opts.model],
  );
  return { result: r, errors, recorded: outcome, parked: false };
}

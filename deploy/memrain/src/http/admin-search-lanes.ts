/**
 * Two admin cards behind handleAdminApi's admin session, same-origin check
 * and cooldown: search result ranking (the rerank choice) and the Bedrock
 * batch lane. Both change their settings through the Settings save path
 * (POST /admin/api/settings, with its step-up); these routes read, test and close a batch whose answers never came.
 *
 *   GET  /admin/api/rerank        the two settings, the running choice, and the price and
 *                                 region of each choice
 *   POST /admin/api/rerank/test   {choice: "haiku"|"bedrock"}: one real rerank call (booked like
 *                                 any rerank), ok or the exact problem; one test per 3 seconds
 *   GET  /admin/api/batch-lane    the lane's settings, whether its role and bucket are set, the
 *                                 smallest batch and what it may cost, every reason it
 *                                 cannot send one now, and batches whose answers are missing
 *   POST /admin/api/batch-lane/resend  {id}: look for such a batch's answers once more and collect
 *                                 them ({collected: true}), or give up on it: its requests go out
 *                                 again on a later run
 */
import type { Engine } from "../core/engine/interface.ts";
import { settingViews } from "../core/settings-effective.ts";
import { probeRerank, rerankCostPer1000, type ProbeOptions, type RerankChoice } from "../core/search/rerank-probe.ts";
import { bedrockRerankModel, bedrockRerankRegion, rerankProvider } from "../core/search/bedrock-rerank.ts";
import { activeModeBundle, resolveKnob } from "../core/search/mode.ts";
import { resolveModel } from "../core/llm/resolve-model.ts";
import { awsRegion } from "../core/llm/gateway.ts";
import { BATCH_RATE, brainDailyCapUsd, configuredCycleDailyCapUsd, maxCostUsd, priceFor, spendPathCapKey } from "../core/budget.ts";
import { resolveFactsModel } from "../core/llm/sonnet.ts";
import { DEFAULT_EXTRACTION_MAX_TOKENS, EXTRACT_WINDOW_CHARS, EXTRACTOR_SYSTEM } from "../core/facts-extract.ts";
import { BACKFILL_SPEND_PATH, backfillEnabled } from "../core/cycle/conversation-facts-backfill.ts";
import type { BatchTransport } from "../core/llm/batch/aws.ts";
import {
  BATCH_MIN_RECORDS,
  BEDROCK_BATCH_BUCKET_ENV,
  BEDROCK_BATCH_ENV,
  BEDROCK_BATCH_PREFIX_ENV,
  BEDROCK_BATCH_ROLE_ENV,
  batchLaneConfig,
  batchLaneRequested,
  giveUpOnOutput,
  missingOutputs,
  openBatchJobs,
  waitingBatchRequests,
} from "../core/llm/batch/lane.ts";

export interface AdminSearchLanesDeps {
  /** Test seams: stub Bedrock clients for the rerank test. */
  probe?: ProbeOptions;
  /** Test seam: the storage a lost batch output is looked for in. */
  batchTransport?: BatchTransport;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export function isAdminSearchLanesPath(p: string): boolean {
  return p === "/admin/api/rerank" || p === "/admin/api/rerank/test" || p === "/admin/api/batch-lane" || p === "/admin/api/batch-lane/resend";
}

async function rerankOverview(engine: Engine): Promise<Response> {
  const { views, database } = await settingViews(engine, ["MEMRAIN_RERANK", "MEMRAIN_RERANK_PROVIDER"]);
  const on = resolveKnob(undefined, process.env.MEMRAIN_RERANK, activeModeBundle().rerank);
  return json({
    settings: { rerank: views.get("MEMRAIN_RERANK") ?? null, provider: views.get("MEMRAIN_RERANK_PROVIDER") ?? null },
    database,
    running: on ? rerankProvider() : "off",
    cost_per_1000: rerankCostPer1000(),
    haiku: { model: resolveModel("utility", undefined, "rerank"), region: awsRegion() },
    bedrock: { model: bedrockRerankModel(), region: bedrockRerankRegion() },
  });
}

let lastTest = 0;
const TEST_GAP_MS = 3000;

async function rerankTest(req: Request, deps: AdminSearchLanesDeps): Promise<Response> {
  const body = await req.json().catch(() => null) as { choice?: unknown } | null;
  const choice = body?.choice;
  if (choice !== "haiku" && choice !== "bedrock") return json({ error: "bad_request", message: "choice must be haiku or bedrock" }, 400);
  const now = Date.now();
  if (now - lastTest < TEST_GAP_MS) return json({ error: "rate_limited", message: "Wait a few seconds between tests." }, 429);
  lastTest = now;
  return json(await probeRerank(choice as RerankChoice, deps.probe ?? {}));
}

/** Test seam: forget the last test's time. */
export function resetRerankTestGap(): void {
  lastTest = 0;
}

const usdCap = (raw: string | undefined): number | null => {
  const t = raw?.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

const money = (usd: number) => `$${usd.toFixed(2)}`;

async function batchOverview(engine: Engine): Promise<Response> {
  const env = process.env;
  const keys = [BEDROCK_BATCH_ENV, BEDROCK_BATCH_ROLE_ENV, BEDROCK_BATCH_BUCKET_ENV, BEDROCK_BATCH_PREFIX_ENV, "MEMRAIN_FACTS_BACKFILL_BUDGET_USD"];
  const { views, database } = await settingViews(engine, keys);
  const model = resolveFactsModel(undefined, "facts_extract");
  const priced = priceFor(model) !== null;
  // An example, not a maximum: what a full window of plain English is held at (lane.ts worstUsd). The hold
  // counts bytes, and other alphabets take two or three for each character.
  const prompt = Buffer.byteLength(EXTRACTOR_SYSTEM, "utf8") + EXTRACT_WINDOW_CHARS + 64;
  const perRequest = maxCostUsd(model, { inputTokens: prompt, outputTokens: DEFAULT_EXTRACTION_MAX_TOKENS }) * BATCH_RATE;
  const minBatchUsd = perRequest * BATCH_MIN_RECORDS;
  const cfg = batchLaneConfig(env);
  const field = (k: string, re: RegExp): "set" | "unset" | "invalid" => {
    const v = (env[k] ?? "").trim();
    return v === "" ? "unset" : re.test(v) ? "set" : "invalid";
  };
  const role = field(BEDROCK_BATCH_ROLE_ENV, /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/);
  const bucket = field(BEDROCK_BATCH_BUCKET_ENV, /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/);

  const blockers: Array<{ code: string; text: string }> = [];
  if (!backfillEnabled()) blockers.push({ code: "no_backfill", text: "Fact extraction is off, so there is nothing to send in a batch. Turn on fact extraction first." });
  if (role !== "set" || bucket !== "set" || !cfg.ok) {
    blockers.push({ code: "no_role_bucket", text: "The batch role and storage bucket are not set. Whoever runs the server creates them first; then enter both below." });
  }
  if (!priced) blockers.push({ code: "no_price", text: `The facts model (${model}) has no price, so a batch cannot be held against your spending limits.` });
  const caps: Array<[number | null, string]> = [
    [usdCap(env.MEMRAIN_FACTS_BACKFILL_BUDGET_USD) ?? 1, "One fact-extraction run may spend"],
    [configuredCycleDailyCapUsd(env), "The regular upkeep may spend per day"],
    [usdCap(env[spendPathCapKey(BACKFILL_SPEND_PATH)]), "Fact extraction from older pages may spend per day"],
    [brainDailyCapUsd(env), "Memrain's daily limit is"],
  ];
  const tooSmall = priced ? caps.filter(([cap]) => cap !== null && cap < minBatchUsd) : [];
  for (const [cap, what] of tooSmall) {
    blockers.push({
      code: "cap_too_small",
      text: `${what} ${money(cap!)}, but the smallest batch (${BATCH_MIN_RECORDS} requests) can set aside about ${money(minBatchUsd)} at once. Raise that limit to at least ${money(Math.ceil(minBatchUsd * 100) / 100)}, more for text that is not in English, or the requests go the normal way at the full price.`,
    });
  }
  return json({
    settings: Object.fromEntries(keys.map((k) => [k, views.get(k) ?? null])),
    database,
    requested: batchLaneRequested(env),
    role,
    bucket,
    model,
    rate: BATCH_RATE,
    min_records: BATCH_MIN_RECORDS,
    min_batch_usd: priced ? minBatchUsd : null,
    open_jobs: await openBatchJobs(engine, BACKFILL_SPEND_PATH).catch(() => 0),
    waiting: await waitingBatchRequests(engine, BACKFILL_SPEND_PATH).catch(() => ({ requests: 0, usd: 0 })),
    missing: await missingOutputs(engine, BACKFILL_SPEND_PATH).catch(() => []),
    blockers,
  });
}

async function resendBatch(req: Request, engine: Engine, deps: AdminSearchLanesDeps): Promise<Response> {
  const body = await req.json().catch(() => null) as { id?: unknown } | null;
  if (typeof body?.id !== "string" || !/^\d{1,18}$/.test(body.id)) return json({ error: "bad_request", message: "id must name a batch" }, 400);
  let end: Awaited<ReturnType<typeof giveUpOnOutput>>;
  try {
    end = await giveUpOnOutput(engine, BACKFILL_SPEND_PATH, body.id, deps.batchTransport);
  } catch (err) {
    console.warn(`[memrain] batch ${body.id}: looking for its answers failed: ${err instanceof Error ? err.message : String(err)}`);
    return json({ error: "unavailable", message: "Memrain could not look for the answers, so nothing was changed. Check the storage bucket, then try again." }, 503);
  }
  if (end === null) return json({ error: "conflict", message: "This batch is not waiting any more. Reload the page." }, 409);
  return json({ ok: true, collected: end === "collected" });
}

export async function handleAdminSearchLanes(req: Request, url: URL, engine: Engine, deps: AdminSearchLanesDeps = {}): Promise<Response | null> {
  const p = url.pathname;
  if (!isAdminSearchLanesPath(p)) return null;
  if (p === "/admin/api/rerank/test") return req.method === "POST" ? rerankTest(req, deps) : json({ error: "method_not_allowed" }, 405);
  if (p === "/admin/api/batch-lane/resend") return req.method === "POST" ? resendBatch(req, engine, deps) : json({ error: "method_not_allowed" }, 405);
  if (req.method !== "GET") return json({ error: "method_not_allowed" }, 405);
  return p === "/admin/api/rerank" ? rerankOverview(engine) : batchOverview(engine);
}

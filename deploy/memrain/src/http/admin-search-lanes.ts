/**
 * Two admin cards behind handleAdminApi's admin session, same-origin check
 * and cooldown: search result ranking (the rerank choice) and the Bedrock
 * batch lane. Both change their settings through the Settings save path
 * (POST /admin/api/settings, with its step-up); these routes only read and test.
 *
 *   GET  /admin/api/rerank        the two settings, the running choice, and the price and
 *                                 region of each choice
 *   POST /admin/api/rerank/test   {choice: "haiku"|"bedrock"}: one real rerank call (booked like
 *                                 any rerank), ok or the exact problem; one test per 3 seconds
 *   GET  /admin/api/batch-lane    the lane's settings, whether its role and bucket are set, the
 *                                 smallest batch and what it may cost, and every reason it
 *                                 cannot send one now
 */
import type { Engine } from "../core/engine/interface.ts";
import { settingViews } from "../core/settings-effective.ts";
import { probeRerank, rerankCostPer1000, type ProbeOptions, type RerankChoice } from "../core/search/rerank-probe.ts";
import { bedrockRerankModel, bedrockRerankRegion, rerankProvider } from "../core/search/bedrock-rerank.ts";
import { resolveModel } from "../core/llm/resolve-model.ts";
import { awsRegion } from "../core/llm/gateway.ts";
import { BATCH_RATE, brainDailyCapUsd, configuredCycleDailyCapUsd, costUsd, priceFor, spendPathCapKey } from "../core/budget.ts";
import { resolveFactsModel } from "../core/llm/sonnet.ts";
import { DEFAULT_EXTRACTION_MAX_TOKENS, EXTRACT_WINDOW_CHARS, EXTRACTOR_SYSTEM } from "../core/facts-extract.ts";
import { BACKFILL_SPEND_PATH, backfillEnabled } from "../core/cycle/conversation-facts-backfill.ts";
import {
  BATCH_MIN_RECORDS,
  BEDROCK_BATCH_BUCKET_ENV,
  BEDROCK_BATCH_ENV,
  BEDROCK_BATCH_PREFIX_ENV,
  BEDROCK_BATCH_ROLE_ENV,
  batchLaneConfig,
  batchLaneRequested,
  openBatchJobs,
} from "../core/llm/batch/lane.ts";

export interface AdminSearchLanesDeps {
  /** Test seams: stub Bedrock clients for the rerank test. */
  probe?: ProbeOptions;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export function isAdminSearchLanesPath(p: string): boolean {
  return p === "/admin/api/rerank" || p === "/admin/api/rerank/test" || p === "/admin/api/batch-lane";
}

const flagOn = (v: string | undefined) => ["1", "true", "on", "yes"].includes((v ?? "").trim().toLowerCase());

async function rerankOverview(engine: Engine): Promise<Response> {
  const { views, database } = await settingViews(engine, ["MEMRAIN_RERANK", "MEMRAIN_RERANK_PROVIDER"]);
  const on = flagOn(process.env.MEMRAIN_RERANK);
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
  // The most one request may be held at (lane.ts worstUsd): its prompt bytes as tokens, plus the answer cap.
  const prompt = Buffer.byteLength(EXTRACTOR_SYSTEM, "utf8") + EXTRACT_WINDOW_CHARS + 64;
  const perRequest = costUsd(model, { inputTokens: prompt, outputTokens: DEFAULT_EXTRACTION_MAX_TOKENS }, prompt) * BATCH_RATE;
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
    blockers.push({ code: "no_role_bucket", text: "The batch role and storage bucket are not set. Create them with the hosting stack (bedrock_batch_enabled = true), then enter both below." });
  }
  if (!priced) blockers.push({ code: "no_price", text: `The facts model (${model}) has no price, so a batch cannot be held against your spending limits.` });
  const caps: Array<[string, number | null, string]> = [
    ["MEMRAIN_FACTS_BACKFILL_BUDGET_USD", usdCap(env.MEMRAIN_FACTS_BACKFILL_BUDGET_USD) ?? 1, "One fact-extraction run may spend"],
    ["MEMRAIN_CYCLE_MAX_USD_PER_DAY", configuredCycleDailyCapUsd(env), "The background cycle may spend per day"],
    [spendPathCapKey(BACKFILL_SPEND_PATH), usdCap(env[spendPathCapKey(BACKFILL_SPEND_PATH)]), "Fact extraction from older pages may spend per day"],
    ["MEMRAIN_DAILY_BUDGET_USD", brainDailyCapUsd(env), "The whole brain may spend per day"],
  ];
  const tooSmall = priced ? caps.filter(([, cap]) => cap !== null && cap < minBatchUsd) : [];
  for (const [key, cap, what] of tooSmall) {
    blockers.push({
      code: "cap_too_small",
      text: `${what} ${money(cap!)}, but the smallest batch (${BATCH_MIN_RECORDS} pages) is held at up to ${money(minBatchUsd)} at once. Raise ${key} to at least ${money(Math.ceil(minBatchUsd * 100) / 100)}, or the pages go the normal way at the full price.`,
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
    blockers,
  });
}

export async function handleAdminSearchLanes(req: Request, url: URL, engine: Engine, deps: AdminSearchLanesDeps = {}): Promise<Response | null> {
  const p = url.pathname;
  if (!isAdminSearchLanesPath(p)) return null;
  if (p === "/admin/api/rerank/test") return req.method === "POST" ? rerankTest(req, deps) : json({ error: "method_not_allowed" }, 405);
  if (req.method !== "GET") return json({ error: "method_not_allowed" }, 405);
  return p === "/admin/api/rerank" ? rerankOverview(engine) : batchOverview(engine);
}

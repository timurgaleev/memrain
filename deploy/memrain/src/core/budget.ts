/**
 * Money: what a paid Bedrock call costs, what it is allowed to cost, and where
 * the dollar went. Three layers, in that order:
 *
 *   - Pricing (`priceFor` / `costUsd`) — per-1M-token rates on Bedrock
 *     (eu-west-1 cross-region inference), matched by model-family substring so
 *     an exact version suffix doesn't have to be enumerated. Chat and
 *     embedding are separate tables: they bill on different axes.
 *   - Ceilings — the in-process `BudgetTracker` (one call site, one process)
 *     and the durable per-client reservation ledger below. A cap with NO
 *     pricing match HARD-FAILS: never spend against an unpriced model.
 *   - Attribution (`trackedInvoke`, bottom of file) — the chokepoint every
 *     paid call passes through, booking a labelled row per call (feature,
 *     spender, cycle phase, job, outcome, latency) and refusing a call that a
 *     client's, the brain's or the cycle's daily cap leaves no room for.
 */
import { randomUUID } from "node:crypto";
import { OperationError } from "./operation-error.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { noteWriteTiming } from "./write-timing.ts";
import { beginRequestCost } from "./request-cost.ts";
import { BedrockHalted, assertBedrockOpen, classifyBedrockError, mayHaveBilled, noteBedrockFailure, noteBedrockSuccess } from "./llm/bedrock-errors.ts";
import { keywordOnlyMode, withInflightCap } from "./llm/gateway.ts";
import { appendAudit, auditDir } from "./audit-week-file.ts";
import { withProviderLease } from "./jobs/rate-leases.ts";
import type { Engine } from "./engine/interface.ts";
import { legacyKey, settledKnob, storedKnobs } from "./runtime-config.ts";
import type { SonnetUsage } from "./llm/sonnet.ts";
import { PRICING_OVERRIDES_ENV, pricingOverrides, ratesAt, type ModelPricing, type PricingRow } from "./pricing-overrides.ts";

/**
 * Ledger key of the brain's own held calls (cycle, jobs, CLI) when a
 * brain-wide or cycle cap is on. Their ledger rows keep client_id NULL; only
 * the hold needs a key, since `mcp_spend_reservations.client_id` is NOT NULL.
 * No PAT may take this name (`patNameSpendConflict`).
 */
export const BRAIN_SPEND_ID = "memrain_brain";

/** The advisory lock every brain-wide and cycle cap check runs under. */
const BRAIN_SPEND_LOCK = "memrain_spend:brain";

export type { ModelPricing } from "./pricing-overrides.ts";

/** Anthropic's long-prompt boundary: a prompt of MORE than 100,000 input tokens pays the long tier. */
export const LONG_PROMPT_THRESHOLD_TOKENS = 100_000;

/** Bedrock per-1M CHAT pricing by model-family substring (lowercased match). */
export const MODEL_PRICING: { match: string; price: ModelPricing }[] = [
  // `opus` must precede `sonnet`/`haiku`: first substring match wins, and the
  // deep tier's opus id must not fall through to a cheaper row's pricing.
  // Claude 5 Opus: Anthropic list $4/$20 per 1M x the same 1.1 `eu.` regional
  // factor as the sonnet-5 and haiku-5 rows below. Precedes the family row.
  { match: "opus-5", price: { inputPer1M: 4.4, outputPer1M: 22.0 } },
  { match: "opus", price: { inputPer1M: 15.0, outputPer1M: 75.0 } },
  // The 5-generation rows precede their family row for the same reason. Rates
  // are the Bedrock `eu.` regional-profile card (list price + 10%).
  { match: "sonnet-5", price: { inputPer1M: 2.2, outputPer1M: 11.0 } },
  { match: "sonnet", price: { inputPer1M: 3.0, outputPer1M: 15.0 } },
  // Haiku 5.5 bills a prompt above 100,000 input tokens at 5x on every rate.
  { match: "haiku-5", price: { inputPer1M: 0.11, outputPer1M: 0.55,
    longPrompt: { thresholdTokens: LONG_PROMPT_THRESHOLD_TOKENS, inputPer1M: 0.55, outputPer1M: 2.75 } } },
  { match: "haiku", price: { inputPer1M: 1.0, outputPer1M: 5.0 } },
];

/**
 * Bedrock per-1M EMBEDDING pricing — a different axis from chat, so it is a
 * different table. An embedding call bills INPUT tokens only; there is no
 * output side at all, so `outputPer1M` is a truthful zero rather than a chat
 * rate borrowed to make the row typecheck. Consulted BEFORE the chat table so
 * a future embedder whose id happens to carry a chat family substring can
 * never be priced as a chat model.
 */
export const EMBEDDING_PRICING: { match: string; price: ModelPricing }[] = [
  // amazon.titan-embed-text-v2:0 — $0.02 per 1M input tokens.
  { match: "titan-embed", price: { inputPer1M: 0.02, outputPer1M: 0 } },
];

/**
 * Bedrock RERANK pricing: billed per search unit (one query over up to 100
 * document chunks), not per token. A rerank call reports its units as OUTPUT
 * tokens, so the rate here is dollars per 1M units: Amazon Rerank 1.0 at $1 per
 * 1,000 units in eu-central-1. Any other rerank model stays unpriced, so a cap
 * refuses it until the operator prices it in MEMRAIN_PRICING_OVERRIDES.
 */
export const RERANK_PRICING: { match: string; price: ModelPricing }[] = [
  { match: "amazon.rerank", price: { inputPer1M: 0, outputPer1M: 1000 } },
];

/**
 * The price of a model: the operator's MEMRAIN_PRICING_OVERRIDES first
 * (pricing-overrides.ts), then the embedding, rerank and chat tables.
 */
export function priceFor(modelId: string): ModelPricing | null {
  const id = modelId.toLowerCase();
  for (const { match, price } of ledgerPrices()) {
    if (id.includes(match)) return price;
  }
  for (const { match, price } of EMBEDDING_PRICING) {
    if (id.includes(match)) return price;
  }
  for (const { match, price } of RERANK_PRICING) {
    if (id.includes(match)) return price;
  }
  for (const { match, price } of MODEL_PRICING) {
    if (id.includes(match)) return price;
  }
  return null;
}

/**
 * Cost in USD for one call's token usage on a given model. `promptTokens` is
 * the request's whole prompt (cache reads and writes included), which picks
 * the long-prompt tier; without it the usage's input count stands in. `p` is
 * the price a batch was held at, when that is not the one in force.
 */
export function costUsd(modelId: string, usage: SonnetUsage, promptTokens?: number, p: ModelPricing | null = priceFor(modelId)): number {
  if (!p) return 0;
  const r = ratesAt(p, promptTokens ?? usage.inputTokens);
  return (
    (usage.inputTokens / 1_000_000) * r.inputPer1M +
    (usage.outputTokens / 1_000_000) * r.outputPer1M
  );
}

/** Bedrock bills a prompt-cache READ at ~10% and a cache WRITE at ~125% of the
 *  normal input rate. */
const CACHE_READ_RATE = 0.1;
const CACHE_WRITE_RATE = 1.25;

/** Token usage as the Converse API reports it, prompt-cache fields included. */
export interface ReportedUsage extends SonnetUsage {
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
}

/**
 * Fold prompt-cache tokens into an equivalent plain-input count. The price
 * table knows ONE input rate per model, so cached tokens have to be translated
 * into the uncached tokens they cost the same as — otherwise a cache read is
 * either dropped (spend under-reported) or charged at 10× its real price.
 */
/** A reported call's cost: cache tokens folded in, the tier chosen by the whole prompt. */
export function reportedCostUsd(modelId: string, u: ReportedUsage, price?: ModelPricing): number {
  return costUsd(modelId, chargeableUsage(u), promptTokensOf(u), price);
}

/** Every input token the request sent, cached or not: what the long-prompt tier is measured on. */
export function promptTokensOf(u: ReportedUsage): number {
  return u.inputTokens + (u.cacheReadInputTokens ?? 0) + (u.cacheWriteInputTokens ?? 0);
}

export function chargeableUsage(u: ReportedUsage): SonnetUsage {
  const cacheRead = u.cacheReadInputTokens ?? 0;
  const cacheWrite = u.cacheWriteInputTokens ?? 0;
  return {
    inputTokens: Math.ceil(
      u.inputTokens + cacheWrite * CACHE_WRITE_RATE + cacheRead * CACHE_READ_RATE,
    ),
    outputTokens: u.outputTokens,
  };
}

export type BudgetReason = "cost" | "no_pricing";

export class BudgetExhausted extends Error {
  constructor(
    public readonly reason: BudgetReason,
    message: string,
  ) {
    super(message);
    this.name = "BudgetExhausted";
  }
}

export interface BudgetSnapshot {
  spentUsd: number;
  maxCostUsd: number;
  callsRecorded: number;
}

/** Budget set aside for one call in flight; settle or release it exactly once. */
export interface BudgetHold {
  usd: number;
  done: boolean;
  /** What the wallet already counted for the calls sent under this hold; absent when none went through it. */
  counted?: number;
}

/** What one run has spent and holds against its cap, in this process. */
interface RunLedger {
  readonly capUsd: number;
  spent: number;
  held: number;
}

/** The trackers the current paid call runs under, outermost first, each with the caller's own hold on it. */
const _trackerScope = new AsyncLocalStorage<readonly { tracker: BudgetTracker; hold: BudgetHold }[]>();

export class BudgetTracker {
  /** @internal The wallet reserves and counts here (`reserveRuns`, `settleRuns`). */
  readonly run: RunLedger;
  private calls = 0;

  /**
   * `initialSpentUsd` seeds what has already been spent against this cap in an
   * earlier process — a resumed job starts from its persisted cost, not from
   * zero, so a crash cannot hand it a fresh budget.
   */
  constructor(
    private readonly maxCostUsd: number,
    private readonly label: string = "facts-extract",
    initialSpentUsd = 0,
  ) {
    this.run = { capUsd: maxCostUsd, held: 0, spent: Number.isFinite(initialSpentUsd) && initialSpentUsd > 0 ? initialSpentUsd : 0 };
  }

  /** Would recording this model's call (best-effort cost) exceed the cap? Used
   *  to skip a call BEFORE spending when the prior spend already left no room.
   *  An unpriced model is treated as "would exceed" — consistent with `record`,
   *  which hard-fails rather than spend against an unpriced model. */
  wouldExceed(modelId: string, estUsage: SonnetUsage): boolean {
    if (priceFor(modelId) === null) return true;
    return this.run.spent + this.run.held + costUsd(modelId, estUsage) > this.maxCostUsd;
  }

  /**
   * Set the estimate aside before the call, or return null when it would not
   * fit. Concurrent callers sharing one tracker each see the others' holds, so
   * a "would it fit?" check followed by an await no longer lets N of them pass
   * against the same headroom.
   */
  reserve(modelId: string, estUsage: SonnetUsage): BudgetHold | null {
    if (this.wouldExceed(modelId, estUsage)) return null;
    const usd = costUsd(modelId, estUsage);
    this.run.held += usd;
    return { usd, done: false };
  }

  /**
   * Grow a live hold to cover `estUsage` in total — a truncation retry replays
   * the call, so the hold must cover both, less what the wallet counted for the
   * first. The hold's own amount is not counted against itself. Returns false,
   * leaving the hold unchanged, when the larger amount would not fit (or the
   * model is unpriced).
   */
  widen(hold: BudgetHold, modelId: string, estUsage: SonnetUsage): boolean {
    if (hold.done || priceFor(modelId) === null) return false;
    const usd = costUsd(modelId, estUsage) - (hold.counted ?? 0);
    if (usd <= hold.usd) return true;
    if (this.run.spent + this.run.held - hold.usd + usd > this.maxCostUsd) return false;
    this.run.held += usd - hold.usd;
    hold.usd = usd;
    return true;
  }

  /**
   * Run the paid call `hold` was reserved for. `hold` is the caller's estimate;
   * the wallet replaces it with the most the call can cost before each send,
   * refuses the send when that does not fit, and counts the outcome here
   * itself. The caller still settles or releases `hold` as if it had made the
   * call: that adds nothing to what the wallet counted, and everything when the
   * call went around the wallet (an injected model in a test).
   */
  track<T>(hold: BudgetHold, fn: () => Promise<T>): Promise<T> {
    return _trackerScope.run([...(_trackerScope.getStore() ?? []), { tracker: this, hold }], fn);
  }

  /** Give a hold back without spending (the call failed before it cost). */
  release(hold: BudgetHold): void {
    if (hold.done) return;
    hold.done = true;
    this.run.held -= hold.usd;
  }

  /** Replace a hold with what the call actually used. Throws like `record`. */
  settle(hold: BudgetHold, modelId: string, usage: SonnetUsage): void {
    this.release(hold);
    if (hold.counted === undefined) this.record(modelId, usage);
    else this.assertWithinCap();
  }

  /**
   * Record a completed call's actual usage. Throws BudgetExhausted when the cap
   * is reached (cost) or the model has no pricing (no_pricing) — the cap is a
   * real ceiling. Writes a best-effort audit line.
   */
  record(modelId: string, usage: SonnetUsage): void {
    if (priceFor(modelId) === null) {
      throw new BudgetExhausted(
        "no_pricing",
        `no pricing for model '${modelId}' — refusing to spend against an unpriced model`,
      );
    }
    const c = costUsd(modelId, usage);
    this.run.spent += c;
    this.noteCall(modelId, usage, c);
    this.assertWithinCap();
  }

  private assertWithinCap(): void {
    if (this.run.spent > this.maxCostUsd) {
      throw new BudgetExhausted("cost", `budget exhausted: spent ${usdText(this.run.spent)} > cap ${usdText(this.maxCostUsd)} (label=${this.label})`);
    }
  }

  /** @internal Why the wallet refuses a call this tracker has no room for. */
  refusal(call: TrackedCall, worstUsd: number): BudgetExhausted {
    return new BudgetExhausted("cost",
      `budget of '${this.label}' has ${usdText(this.run.spent + this.run.held)} of its ${usdText(this.maxCostUsd)} spent or held; ` +
        `'${call.operation}' may cost up to ${usdText(worstUsd)} and was not sent`);
  }

  totalSpent(): number {
    return this.run.spent;
  }

  /** What the cap still leaves after spend and live holds. */
  headroomUsd(): number {
    return Math.max(0, this.maxCostUsd - this.run.spent - this.run.held);
  }

  snapshot(): BudgetSnapshot {
    return {
      spentUsd: this.run.spent,
      maxCostUsd: this.maxCostUsd,
      callsRecorded: this.calls,
    };
  }

  /** @internal Count and audit one call whose cost is already in `run`. */
  noteCall(modelId: string, usage: SonnetUsage, cost: number): void {
    this.calls += 1;
    const dir = auditDir();
    if (!dir) return;
    appendAudit(dir, {
      kind: "budget",
      label: this.label,
      model_id: modelId,
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      cost_usd: Number(cost.toFixed(6)),
      cumulative_usd: Number(this.run.spent.toFixed(6)),
      at: new Date().toISOString(),
    });
  }
}

// ---------------------------------------------------------------------------
// DB-backed spend ledger (migration 081) — durable, cross-process accounting
// behind oauth_clients.budget_usd_per_day. The in-process BudgetTracker above
// caps ONE call site within ONE process; this ledger is what makes a per-
// client daily cap real: actuals in mcp_spend_log, in-flight estimates in
// mcp_spend_reservations (reserve → settle/release, TTL-swept on crash).
// Amounts are stored as NUMERIC cents (fractional cents allowed); the API
// speaks USD.
// ---------------------------------------------------------------------------

/** Default reservation TTL — long enough for one LLM call, short enough that
 *  a crashed process frees its held budget quickly. */
export const SPEND_RESERVATION_TTL_MS = 120_000;

const CENTS_PER_USD = 100;
/** The ledger's smallest amount, 0.0001 cent ($0.000001). */
const UNITS_PER_CENT = 10_000;
const UNITS_PER_USD = UNITS_PER_CENT * CENTS_PER_USD;
/** Float noise of a sum or product, far below one unit. */
const UNIT_NOISE = 1e-6;

/**
 * The one step from a price to an amount the ledger counts, for a hold, a
 * charge and a check alike. A cost is rounded up to the smallest amount the
 * columns keep: rounded to nearest, a small embedding would cost nothing and
 * no limit would ever stop the next one.
 */
function usdToCents(usd: number): number;
function usdToCents(usd: number | null): number | null;
function usdToCents(usd: number | null): number | null {
  if (usd === null) return null;
  if (!Number.isFinite(usd) || usd < 0) {
    throw new Error(`spend amount must be a non-negative finite USD number (got ${usd})`);
  }
  const units = Math.ceil(usd * UNITS_PER_USD - UNIT_NOISE);
  return (usd > 0 ? Math.max(1, units) : 0) / UNITS_PER_CENT;
}

/** `usd` as the ledger keeps it, for an amount that is also written down beside it. */
export function ledgerUsd(usd: number): number {
  return usdToCents(usd) / CENTS_PER_USD;
}

/** An amount in a message, to the ledger's smallest unit and rounded up like it, so a comparison between two of them reads true. */
function usdText(usd: number): string {
  const s = (Math.ceil(usd * UNITS_PER_USD - UNIT_NOISE) / UNITS_PER_USD).toFixed(6);
  return `$${s.replace(/0{1,4}$/, "")}`;
}

/** Whether `cents` more do not fit a cap, compared in whole units of the ledger. */
function overCap(spentUsd: number, cents: number, capUsd: number): boolean {
  return Math.round(spentUsd * UNITS_PER_USD) + Math.round(cents * UNITS_PER_CENT) > capUsd * UNITS_PER_USD + UNIT_NOISE;
}

/** What a call cost above its hold, in the ledger's own units; 0 when it kept to it. */
function overrunUsdOf(actualUsd: number, heldUsd: number): number {
  return Math.max(0, usdToCents(actualUsd) - usdToCents(heldUsd)) / CENTS_PER_USD;
}

/**
 * A ledger statement that nobody else's rollback can undo or have made up.
 * PGLite has one session, where a bare statement lands in whatever transaction
 * another operation has open: a write would go with its rollback, a read would
 * see a limit nobody committed. There it waits for a transaction of its own.
 * On Postgres it is the one statement it always was.
 */
function standalone<T>(engine: Engine, fn: (tx: Engine) => Promise<T>): Promise<T> {
  return engine.kind === "pglite" ? engine.transaction(fn) : fn(engine);
}

/** UTC day start for the rolling per-day window (deterministic, session-
 *  timezone-independent — computed here, never via date_trunc in SQL). */
export function utcDayStart(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** Prefixes of generated OAuth client ids and enrollment ids, under both the
 *  current and the pre-rename name (existing ids keep theirs), and of the spend
 *  ids the brain books for people: chat owners, Telegram notes, webhooks and
 *  connector accounts. Spend is booked under a PAT's name, so a PAT named in any
 *  of these namespaces would share another principal's ledger key and cap, and
 *  be counted as that person's spend. */
export const RESERVED_SPEND_ID_PREFIXES = [
  "memrain_cl_", "memrain_enr_", "memex_cl_", "memex_enr_", "memrain_chat_",
  "telegram:", "webhook:", "connector:", "connector-facts:",
] as const;

/** Why `name` cannot be minted as a PAT name, or null when it is free to use. */
export function patNameSpendConflict(name: string): string | null {
  if (name === BRAIN_SPEND_ID) {
    return (
      `the token name "${BRAIN_SPEND_ID}" is reserved — it is the ledger key of ` +
      `the brain's own paid calls and would share their holds`
    );
  }
  const prefix = RESERVED_SPEND_ID_PREFIXES.find((p) => name.startsWith(p));
  if (prefix === undefined) return null;
  return (
    `token names starting with "${prefix}" are reserved for generated ids — ` +
    `spend is booked under the name and would share that id's ledger and cap`
  );
}

export interface SpendLogInput {
  clientId?: string | null;
  tokenName?: string | null;
  operation: string;
  /** Null when the model has no price: the cost is unknown, not zero. */
  costUsd: number | null;
  provider?: string | null;
  model?: string | null;
  /** What the provider reported; omitted when it reported nothing. */
  usage?: ReportedUsage;
  /** Cycle phase the call ran under (see `runWithSpendTags`). */
  phase?: string | null;
  /** Queued job the call ran under. */
  jobId?: string | null;
  outcome?: SpendOutcome | null;
  /** Time spent in the provider call. */
  latencyMs?: number | null;
  /** Wallet path the call was spent on (see `runInWallet`). */
  role?: string | null;
  /** Daemon, and the source its run serves, the call was spent for. */
  daemon?: string | null;
  daemonSource?: string | null;
  /** Part of `costUsd` above the call's hold: an accounting error to look into, counted by every cap like the rest. */
  overrunUsd?: number | null;
  /** The day the row counts on; default now. A batch books on the day its hold was taken. */
  at?: Date | null;
  /** `costUsd` is only the known part: nobody can say what the rest cost. */
  costIncomplete?: boolean;
}

/** How a booked call ended. `refused`: a limit stopped it, nothing was sent. `rejected`: the provider turned it away or was never reached, so it cost nothing. */
export type SpendOutcome = "ok" | "error" | "halted" | "refused" | "rejected";

/**
 * Append one completed paid call to the durable spend log. With `settle`, the
 * call's hold is settled by the same statement, so the call is never counted
 * twice (row + hold) nor dropped (hold gone, row missing), and the row counts on
 * the day the hold was taken, whose limit let the call through. A hold already
 * settled, or one that never was, writes nothing: then the answer is false.
 */
export async function logSpend(engine: Engine, e: SpendLogInput, settle?: { holdId: string; actualUsd: number | null }): Promise<boolean> {
  if (typeof e.operation !== "string" || e.operation.length === 0) {
    throw new Error("logSpend: operation must be a non-empty string");
  }
  const r = await standalone(engine, (tx) => tx.query(
    `${settle ? `WITH settled AS (
       UPDATE mcp_spend_reservations SET status = 'settled', actual_cents = $22, settled_at = NOW()
        WHERE reservation_id = $21 AND status IN ('pending', 'expired') RETURNING created_at)
     ` : ""}INSERT INTO mcp_spend_log (client_id, token_name, operation, spend_cents, provider, model,
                                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                                phase, job_id, outcome, latency_ms, role, daemon, daemon_source, overrun_cents, cost_incomplete, created_at)
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19,
            COALESCE($20::timestamptz, ${settle ? "settled.created_at) FROM settled" : "NOW())"}
     RETURNING id`,
    [
      e.clientId ?? null,
      e.tokenName ?? null,
      e.operation,
      usdToCents(e.costUsd),
      e.provider ?? null,
      e.model ?? null,
      e.usage ? e.usage.inputTokens : null,
      e.usage ? e.usage.outputTokens : null,
      e.usage ? (e.usage.cacheReadInputTokens ?? 0) : null,
      e.usage ? (e.usage.cacheWriteInputTokens ?? 0) : null,
      e.phase ?? null,
      e.jobId ?? null,
      e.outcome ?? null,
      e.latencyMs == null ? null : Math.max(0, Math.round(e.latencyMs)),
      e.role ?? null,
      e.daemon ?? null,
      e.daemonSource ?? null,
      e.overrunUsd ? usdToCents(e.overrunUsd) : null,
      e.costIncomplete ?? false,
      e.at ? e.at.toISOString() : null,
      ...(settle ? [settle.holdId, usdToCents(settle.actualUsd)] : []),
    ],
  ));
  return r.rows.length > 0;
}

/**
 * A client's spend so far in the current UTC day: settled actuals PLUS
 * currently-held (pending, unexpired) reservation estimates — so a check
 * during an in-flight call counts that call's held budget.
 */
export async function daySpendUsd(
  engine: Engine,
  clientId: string,
  now: Date = new Date(),
): Promise<number> {
  const dayStart = utcDayStart(now).toISOString();
  const r = await engine.query<{ actual: string | number | null; held: string | number | null }>(
    `SELECT
       (SELECT COALESCE(SUM(spend_cents), 0)
          FROM mcp_spend_log
         WHERE client_id = $1 AND created_at >= $2::timestamptz) AS actual,
       (SELECT COALESCE(SUM(estimated_cents), 0)
          FROM mcp_spend_reservations
         WHERE client_id = $1 AND status = 'pending'
           AND created_at >= $2::timestamptz
           AND expires_at > $3::timestamptz) AS held`,
    [clientId, dayStart, now.toISOString()],
  );
  const row = r.rows[0];
  const cents = Number(row?.actual ?? 0) + Number(row?.held ?? 0);
  return cents / CENTS_PER_USD;
}

/**
 * Everything the brain has spent so far in the current UTC day, every spender
 * together (clients, cycle, jobs, CLI): settled actuals plus pending holds.
 * `cycleOnly` narrows both to calls made under a cycle phase.
 */
async function brainWideDaySpend(engine: Engine, now: Date, cycleOnly: boolean): Promise<{ spentUsd: number; heldUsd: number }> {
  const dayStart = utcDayStart(now).toISOString();
  const phaseFilter = cycleOnly ? " AND phase IS NOT NULL" : "";
  const r = await engine.query<{ actual: string | number | null; held: string | number | null }>(
    `SELECT
       (SELECT COALESCE(SUM(spend_cents), 0)
          FROM mcp_spend_log
         WHERE created_at >= $1::timestamptz${phaseFilter}) AS actual,
       (SELECT COALESCE(SUM(estimated_cents), 0)
          FROM mcp_spend_reservations
         WHERE status = 'pending'
           AND created_at >= $1::timestamptz
           AND expires_at > $2::timestamptz${phaseFilter}) AS held`,
    [dayStart, now.toISOString()],
  );
  const row = r.rows[0];
  return { spentUsd: Number(row?.actual ?? 0) / CENTS_PER_USD, heldUsd: Number(row?.held ?? 0) / CENTS_PER_USD };
}

/** What the brain has spent today and what is only held, both as of one moment. */
export function brainDaySpend(engine: Engine, now: Date = new Date()): Promise<{ spentUsd: number; heldUsd: number }> {
  return brainWideDaySpend(engine, now, false);
}

/** The brain's spend so far today, every spender, held calls included. */
export async function brainDaySpendUsd(engine: Engine, now: Date = new Date()): Promise<number> {
  const day = await brainDaySpend(engine, now);
  return day.spentUsd + day.heldUsd;
}

/** The cycle's spend so far today: calls made under any cycle phase. */
export async function cycleDaySpendUsd(engine: Engine, now: Date = new Date()): Promise<number> {
  const day = await brainWideDaySpend(engine, now, true);
  return day.spentUsd + day.heldUsd;
}

/** A wallet day-cap key: the ledger columns a cap sums over, and their values. */
type WalletKey =
  | { col: "role"; role: string }
  | { col: "daemon"; daemon: string }
  | { col: "daemon_source"; daemon: string; source: string };

/** Today's spend under one wallet key, settled actuals plus pending holds. */
async function walletKeyDaySpendUsd(engine: Engine, key: WalletKey, now: Date): Promise<number> {
  const dayStart = utcDayStart(now).toISOString();
  // Column names come from the closed WalletKey union, never from input. A
  // row's role is its chain of nested paths (`outer/inner`), so a path's spend
  // includes every path that ran inside it.
  const where = key.col === "role" ? "$3 = ANY(string_to_array(role, '/'))"
    : key.col === "daemon" ? "daemon = $3"
    : "daemon = $3 AND daemon_source = $4";
  const params: unknown[] = [dayStart, now.toISOString(),
    key.col === "role" ? key.role : key.daemon,
    ...(key.col === "daemon_source" ? [key.source] : [])];
  const r = await engine.query<{ actual: string | number | null; held: string | number | null }>(
    `SELECT
       (SELECT COALESCE(SUM(spend_cents), 0)
          FROM mcp_spend_log
         WHERE created_at >= $1::timestamptz AND ${where}) AS actual,
       (SELECT COALESCE(SUM(estimated_cents), 0)
          FROM mcp_spend_reservations
         WHERE status = 'pending'
           AND created_at >= $1::timestamptz
           AND expires_at > $2::timestamptz AND ${where}) AS held`,
    params,
  );
  const row = r.rows[0];
  return (Number(row?.actual ?? 0) + Number(row?.held ?? 0)) / CENTS_PER_USD;
}

/** A wallet path's spend so far today, held calls included. */
export function roleDaySpendUsd(engine: Engine, role: string, now: Date = new Date()): Promise<number> {
  return walletKeyDaySpendUsd(engine, { col: "role", role }, now);
}

/** A daemon's spend so far today over every source, or for one source. */
export function daemonDaySpendUsd(
  engine: Engine,
  daemon: string,
  sourceId?: string,
  now: Date = new Date(),
): Promise<number> {
  return walletKeyDaySpendUsd(
    engine,
    sourceId === undefined ? { col: "daemon", daemon } : { col: "daemon_source", daemon, source: sourceId },
    now,
  );
}

export interface ClientBudgetCheck {
  /** False when a cap exists and today's spend (incl. held) already meets it. */
  allowed: boolean;
  /** The client's configured daily cap; null = no cap configured. */
  capUsd: number | null;
  spentUsd: number;
  /** Remaining headroom; null when uncapped. */
  remainingUsd: number | null;
}

/**
 * Check a client against its oauth_clients.budget_usd_per_day. A client with
 * no cap (NULL) — or an unknown client id (legacy PAT paths) — is allowed.
 */
export async function checkClientBudget(
  engine: Engine,
  clientId: string,
  now: Date = new Date(),
  knownCapUsd?: number | null,
): Promise<ClientBudgetCheck> {
  const capUsd = knownCapUsd !== undefined ? knownCapUsd : await lookupClientCap(engine, clientId);
  const spentUsd = await daySpendUsd(engine, clientId, now);
  if (capUsd === null || !Number.isFinite(capUsd)) {
    return { allowed: true, capUsd: null, spentUsd, remainingUsd: null };
  }
  return {
    allowed: spentUsd < capUsd,
    capUsd,
    spentUsd,
    remainingUsd: Math.max(0, capUsd - spentUsd),
  };
}

/** The cap stored for a spender id: an OAuth client's, else the active
 *  personal access token's of that name, else an enrollment's (whose cap
 *  falls back to its connector's; the live one of a replacement chain, which
 *  shares one spend key). null when none sets one. */
async function lookupClientCap(engine: Engine, clientId: string): Promise<number | null> {
  const r = await engine.query<{ budget_usd_per_day: string | number | null }>(
    `SELECT COALESCE(
       (SELECT budget_usd_per_day FROM oauth_clients WHERE client_id = $1),
       (SELECT MIN(budget_usd_per_day) FROM access_tokens WHERE name = $1 AND revoked_at IS NULL),
       (SELECT COALESCE(e.budget_usd_per_day, c.budget_usd_per_day)
          FROM oauth_enrollments e LEFT JOIN oauth_clients c ON c.client_id = e.client_id
         WHERE COALESCE(e.spend_id, e.id) = $1
         ORDER BY (e.revoked_at IS NULL) DESC, e.created_at DESC
         LIMIT 1)
     ) AS budget_usd_per_day`,
    [clientId],
  );
  const raw = r.rows[0]?.budget_usd_per_day ?? null;
  return raw === null ? null : Number(raw);
}

export interface ReserveSpendInput {
  clientId: string;
  /** The cap resolved when the caller authenticated; omitted = look it up. */
  capUsd?: number | null;
  estimatedUsd: number;
  model: string;
  provider: string;
  /** Reservation TTL override (ms). */
  ttlMs?: number;
  /** Clock seam (tests). */
  now?: Date;
  /** Cycle phase the hold counts against; null outside one. */
  phase?: string | null;
  /** Wallet keys the hold counts against; null outside a wallet path. */
  role?: string | null;
  daemon?: string | null;
  daemonSource?: string | null;
  /** Queued job the call is made for (see `jobSpendUsd`). */
  jobId?: string | null;
  /**
   * Also hold the estimate against the brain's day under this cap, in the same
   * transaction and under the brain-wide lock every paid call takes. A hold
   * that later covers calls (`runUnderHold`) needs it: those calls are not
   * checked against the brain's day again.
   */
  brainCapUsd?: number | null;
}

export type ReserveSpendResult =
  | { reserved: true; reservationId: string }
  | { reserved: false; reason: "budget_exhausted"; check: ClientBudgetCheck; scope?: "brain" };

/**
 * Pre-flight hold: reject when the client's cap leaves no room for the
 * ESTIMATE on top of today's spend (actuals + other holds), else insert a
 * pending reservation. The cap check + insert run under a per-client
 * advisory xact lock so racing reserves serialize instead of both reading
 * the pre-insert sum and overshooting the daily cap. Harmless on PGLite
 * (single connection — no concurrency to serialize).
 */
export async function reserveSpend(
  engine: Engine,
  input: ReserveSpendInput,
): Promise<ReserveSpendResult> {
  return engine.transaction((tx) => reserveWithin(tx, input));
}

/** Take the locks a day is checked under, always the brain's before the client's. The day itself is read after them: midnight may pass while one is awaited. */
async function lockDay(tx: Engine, brain: boolean, clientId: string | null): Promise<void> {
  for (const key of [...(brain ? [BRAIN_SPEND_LOCK] : []), ...(clientId === null ? [] : [`memrain_spend:${clientId}`])]) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [key]);
  }
}

/** `reserveSpend`'s body, for a caller already inside a transaction; `locked` when it holds the day's locks. */
async function reserveWithin(tx: Engine, input: ReserveSpendInput, locked = false): Promise<ReserveSpendResult> {
  const estCents = usdToCents(input.estimatedUsd);
  const brainCap = input.brainCapUsd ?? null;
  if (!locked) await lockDay(tx, brainCap !== null, input.capUsd !== null ? input.clientId : null);
  const now = input.now ?? new Date();
  if (brainCap !== null) {
    const spentUsd = await brainDaySpendUsd(tx, now);
    if (overCap(spentUsd, estCents, brainCap)) {
      return {
        reserved: false,
        reason: "budget_exhausted",
        scope: "brain",
        check: { allowed: false, capUsd: brainCap, spentUsd, remainingUsd: Math.max(0, brainCap - spentUsd) },
      };
    }
  }
  if (input.capUsd !== null) {
    const check = await checkClientBudget(tx, input.clientId, now, input.capUsd);
    if (check.capUsd !== null && overCap(check.spentUsd, estCents, check.capUsd)) {
      return { reserved: false, reason: "budget_exhausted", check };
    }
  }
  return { reserved: true, reservationId: await insertHold(tx, { ...input, now }) };
}

/** Write a pending hold. Under no cap this one statement is the whole reservation. */
async function insertHold(tx: Engine, input: ReserveSpendInput): Promise<string> {
  const now = input.now ?? new Date();
  const reservationId = randomUUID();
  await tx.query(
    `INSERT INTO mcp_spend_reservations
       (reservation_id, client_id, estimated_cents, model, provider, status, created_at, expires_at, phase,
        role, daemon, daemon_source, job_id)
     VALUES ($1, $2, $3, $4, $5, 'pending', $6::timestamptz, $7::timestamptz, $8, $9, $10, $11, $12)`,
    [
      reservationId,
      input.clientId,
      usdToCents(input.estimatedUsd),
      input.model,
      input.provider,
      now.toISOString(),
      new Date(now.getTime() + (input.ttlMs ?? SPEND_RESERVATION_TTL_MS)).toISOString(),
      input.phase ?? null,
      input.role ?? null,
      input.daemon ?? null,
      input.daemonSource ?? null,
      input.jobId ?? null,
    ],
  );
  return reservationId;
}

/**
 * Settle a reservation with the ACTUAL cost: marks it settled and records
 * `actual_cents` on the reservation row. Idempotent — a second settle of the
 * same id is a no-op.
 *
 * It deliberately writes NO mcp_spend_log row. Every paid call books itself
 * against the calling client (`runWithSpendClient` + `bookSpend`), so logging
 * the handler-reported total here would charge the same tokens twice. Do not
 * restore the INSERT without removing that booking first.
 */
export async function settleSpend(
  engine: Engine,
  reservationId: string,
  actualUsd: number,
): Promise<{ settled: boolean }> {
  const actualCents = usdToCents(actualUsd);
  return engine.transaction(async (tx) => {
    const upd = await tx.query<{
      client_id: string;
      model: string;
      provider: string;
    }>(
      `UPDATE mcp_spend_reservations
          SET status = 'settled', actual_cents = $2, settled_at = NOW()
        WHERE reservation_id = $1 AND status = 'pending'
        RETURNING client_id, model, provider`,
      [reservationId, actualCents],
    );
    const row = upd.rows[0];
    if (!row) return { settled: false };
    // No ledger row here. Every paid call now books itself against the calling
    // client (see `runWithSpendClient`), so writing the handler-reported total
    // again would charge the same tokens twice. The reservation keeps
    // `actual_cents` for the audit trail; the spend itself is already logged.
    return { settled: true };
  });
}

/** Release a hold without spending (the call failed before costing money): its actual is a known zero, unlike a hold that only lapsed. */
export async function releaseReservation(
  engine: Engine,
  reservationId: string,
): Promise<{ released: boolean }> {
  const r = await standalone(engine, (tx) => tx.query<{ reservation_id: string }>(
    `UPDATE mcp_spend_reservations
        SET status = 'expired', actual_cents = 0, settled_at = NOW()
      WHERE reservation_id = $1 AND status = 'pending'
      RETURNING reservation_id`,
    [reservationId],
  ));
  return { released: r.rows.length > 0 };
}

/** TTL sweep: expire pending holds whose window lapsed (crashed callers).
 *  Safe to run from any cycle phase; returns the count expired. */
export async function expireStaleReservations(
  engine: Engine,
  now: Date = new Date(),
): Promise<number> {
  const r = await engine.query<{ reservation_id: string }>(
    `UPDATE mcp_spend_reservations
        SET status = 'expired', settled_at = NOW()
      WHERE status = 'pending' AND expires_at <= $1::timestamptz
      RETURNING reservation_id`,
    [now.toISOString()],
  );
  return r.rows.length;
}

/**
 * Everything job `jobId` may have cost under `operation`: what the ledger
 * booked, plus the holds of attempts that never came back, whatever day they
 * were made. A hold is committed before its call is sent, so a job resumed
 * after a crash finds the attempt here even when its own row was never updated.
 * Holds do not name their operation: one left by a tool of the same job counts
 * too, on the safe side.
 */
export async function jobSpendUsd(engine: Engine, jobId: string, operation: string): Promise<number> {
  // scope: operator-only one job's own spend, read by the runner that owns it
  const r = await standalone(engine, (tx) => tx.query<{ cents: string | number }>(
    `SELECT (SELECT COALESCE(SUM(spend_cents), 0) FROM mcp_spend_log WHERE job_id = $1 AND operation = $2)
          + (SELECT COALESCE(SUM(estimated_cents), 0) FROM mcp_spend_reservations
              WHERE job_id = $1 AND actual_cents IS NULL AND status IN ('pending', 'expired')) AS cents`,
    [jobId, operation],
  ));
  return Number(r.rows[0]?.cents ?? 0) / CENTS_PER_USD;
}

// ---------------------------------------------------------------------------
// Paid-call chokepoint — the ONE wrapper every Bedrock invoke goes through.
//
// Before this, spend was un-attributable: eight sites each built their own
// command, the three search ones threaded no BudgetTracker at all, and the
// tracker itself only ever wrote to an audit FILE that is disabled unless
// MEMRAIN_AUDIT_DIR is set — so on the live deployment the cost was computed and
// thrown away. `trackedInvoke` books every call into mcp_spend_log under an
// operation label naming the feature, which is what makes "where did the $42
// go" answerable with a GROUP BY.
//
// It also writes the call's worst case down as a hold before sending, limit or
// not, and refuses the call when that would not fit a cap (holdLocally).
// ---------------------------------------------------------------------------

/** memrain's only paid provider. */
const DEFAULT_SPEND_PROVIDER = "bedrock";

export interface TrackedCall {
  /** The feature this call is spent ON — the ledger's attribution key. */
  operation: string;
  /** Resolved model id, as it actually went on the wire (prices the call). */
  model: string;
  /** Defaults to "bedrock". */
  provider?: string;
  /**
   * What the call can cost at most, held against a capped client's day before
   * it is sent. `input` is everything sent as plain input and `cachedInput` a
   * prompt-cache prefix (billed higher when it is written); both are bounded by
   * their UTF-8 byte length, since no token is shorter than a byte.
   */
  worstCase: { input: string; cachedInput?: string; maxOutputTokens: number };
  /**
   * How many times the wallet may send the call (default WALLET_MAX_ATTEMPTS).
   * Each attempt holds and books its own worst case. A caller that reserved for
   * exactly one request, or whose answer is worth less than a retry's latency,
   * passes 1.
   */
  maxAttempts?: number;
  /** The caller's own deadline or cancellation: once aborted, nothing more is sent. */
  signal?: AbortSignal;
  /** Send it from one of the process's model-call slots (`withInflightCap`). The wallet waits for the slot before it holds anything. */
  slot?: boolean;
}

/** Per-message framing the provider adds on top of the text (role markers,
 *  template tokens): small, but it is what a short intent call is made of. */
const WORST_CASE_OVERHEAD_TOKENS = 64;

/** The most `call` can cost; null when its model has no price or its output
 *  has no finite bound, since then no maximum exists to hold. */
export function worstCaseUsd(call: TrackedCall): number | null {
  if (priceFor(call.model) === null) return null;
  const w = call.worstCase;
  if (!Number.isFinite(w.maxOutputTokens) || w.maxOutputTokens < 0) return null;
  return maxCostUsd(call.model, {
    inputTokens: Buffer.byteLength(w.input, "utf8") + WORST_CASE_OVERHEAD_TOKENS,
    outputTokens: w.maxOutputTokens,
    cacheWriteInputTokens: w.cachedInput ? Buffer.byteLength(w.cachedInput, "utf8") : 0,
  });
}

/**
 * The most a request of at most `u` can cost. A bound past the long-prompt
 * threshold may still be billed as a short prompt, of the threshold's size at
 * most and of the dearest input first: where the long rates are the lower ones,
 * that can cost more.
 */
export function maxCostUsd(modelId: string, u: ReportedUsage): number {
  const full = reportedCostUsd(modelId, u);
  const threshold = priceFor(modelId)?.longPrompt?.thresholdTokens;
  if (threshold === undefined || promptTokensOf(u) <= threshold) return full;
  const cacheWriteInputTokens = Math.min(u.cacheWriteInputTokens ?? 0, threshold);
  const inputTokens = Math.min(u.inputTokens, threshold - cacheWriteInputTokens);
  const cacheReadInputTokens = Math.min(u.cacheReadInputTokens ?? 0, threshold - cacheWriteInputTokens - inputTokens);
  return Math.max(full, reportedCostUsd(modelId, { inputTokens, cacheWriteInputTokens, cacheReadInputTokens, outputTokens: u.outputTokens }));
}

/** A client's daily budget refused this call. Fallbacks that swallow errors
 *  (query expansion, intent, rerank) must rethrow it: the caller is owed the
 *  refusal, not a quietly degraded answer. */
export function isBudgetRefusal(err: unknown): boolean {
  return (
    (err instanceof OperationError && err.code === "budget_exhausted") ||
    err instanceof BudgetExhausted
  );
}

/** Sink a wrapped call reports its ACTUAL billed usage to, as soon as the
 *  model reports it — which may be well before the call returns. The answer's
 *  usage goes in as it came: one that is missing or lacks a count is an answer
 *  of unknown cost, kept at its worst case, never at zero. */
export interface SpendMeter {
  report(usage: { [K in keyof ReportedUsage]?: number | undefined } | undefined): void;
}

/** The provider's usage as the ledger takes it, or undefined when it names no cost. */
export function countedUsage(u: Parameters<SpendMeter["report"]>[0]): ReportedUsage | undefined {
  const known = (n: number | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  if (!u || !known(u.inputTokens) || !known(u.outputTokens)) return undefined;
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    ...(known(u.cacheReadInputTokens) ? { cacheReadInputTokens: u.cacheReadInputTokens } : {}),
    ...(known(u.cacheWriteInputTokens) ? { cacheWriteInputTokens: u.cacheWriteInputTokens } : {}),
  };
}

/**
 * The ledger's engine. A module-level sink rather than a threaded argument
 * because the paid sites are leaf helpers (embed a string, classify a query)
 * that have no business taking a database handle. Wired once by whoever opens
 * the DB; until then every paid call is refused, for nothing could count it.
 * A scratch database (`Storage.init({ scratch: true })`) never takes its place.
 */
let _ledgerEngine: Engine | null = null;

export function setSpendLedgerEngine(engine: Engine | null): void {
  _ledgerEngine = engine;
}

/**
 * The ledger of the work in scope: a command that borrows the owner's brain
 * (`runWithLedger`), and every attempt, which reads its ledger once and keeps
 * it until it is booked. Outside one, the process's engine above.
 */
interface LedgerScope {
  engine: Engine | null;
  /** The brain-wide cap, as this attempt read it. */
  brainCapUsd?: number | null;
  /** The operator's prices in this ledger; absent = not read, the environment's apply. */
  prices?: PricingRow[];
  /** Calls still running, which the borrowed ledger waits for before it closes. */
  pending?: Set<Promise<unknown>>;
}

const _ledgerScope = new AsyncLocalStorage<LedgerScope>();

function currentLedger(): Engine | null {
  const scope = _ledgerScope.getStore();
  return scope ? scope.engine : _ledgerEngine;
}

/** The operator's prices as the ledger in scope has them (its real environment, else its stored row). */
function ledgerPrices(): PricingRow[] {
  const scope = _ledgerScope.getStore();
  if (scope) return scope.prices ?? pricingOverrides();
  const raw = _ledgerEngine ? settledKnob(_ledgerEngine, PRICING_OVERRIDES_ENV) : undefined;
  return raw === undefined ? pricingOverrides() : pricingOverrides({ [PRICING_OVERRIDES_ENV]: raw ?? "" });
}

/**
 * Run `body` with `engine` as the ledger of every paid call it starts, and wait
 * for those calls before returning, so the caller may close it. The process's
 * own ledger is neither read nor changed. A transaction's handle is refused:
 * its rollback would take the charges back out of the count.
 */
export async function runWithLedger<T>(engine: Engine, body: () => Promise<T>): Promise<T> {
  if (engine.root || engine.inOpenTransaction?.()) throw new Error("runWithLedger: pass the database itself, outside any open transaction on it");
  const pending = new Set<Promise<unknown>>();
  // Unread prices stay unread here: each call reads them again and is refused when it cannot.
  const terms = await ledgerTerms(engine).catch(() => null);
  return _ledgerScope.run({ engine, pending, ...(terms ? { prices: terms.prices } : {}) }, async () => {
    try {
      return await body();
    } finally {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    }
  });
}

/**
 * The client a paid call is being made FOR, carried per-request rather than
 * threaded through every leaf helper. The paid sites are things like "embed
 * this string" and "classify this query"; handing each of them a client id
 * would touch every signature between the MCP boundary and Bedrock, and the
 * one that got missed would be the one that books to nobody. AsyncLocalStorage
 * keeps the attribution attached to the request instead, so a helper added
 * later is attributed without being told to be.
 *
 * Empty (operator CLI, cycle, internal token) books NULL exactly as before —
 * those have no per-client cap axis.
 */
const _spendClient = new AsyncLocalStorage<SpendClient | null>();

/**
 * Who a paid call is made for. `capUsd` is the daily cap resolved when the
 * caller authenticated: a number is the cap, null means verified uncapped, and
 * undefined means unknown, so the chokepoint looks it up per call.
 */
export interface SpendClient {
  clientId: string;
  capUsd?: number | null;
}

/** Run `fn` with every paid call inside it booked to `client`. A bare id is a
 *  client whose cap is not known yet. */
export function runWithSpendClient<T>(
  client: SpendClient | string | null | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const ctx = typeof client === "string" ? { clientId: client } : (client ?? null);
  return _spendClient.run(ctx && ctx.clientId ? ctx : null, fn);
}

/** The client id in scope for the current paid call, or null. */
export function currentSpendClient(): string | null {
  return _spendClient.getStore()?.clientId ?? null;
}

/** The whole spend context in scope, cap included — what a deferred job has to
 *  carry so it is capped exactly like the request that queued it. */
export function currentSpendContext(): SpendClient | null {
  return _spendClient.getStore() ?? null;
}

/**
 * What a paid call is spent under besides its feature and spender: the cycle
 * phase and the queued job running it. Carried like the spend client, so the
 * leaf helpers book it without being told. A call outside any phase or job
 * books NULL for that column.
 */
export interface SpendTags {
  phase?: string;
  jobId?: string;
}

const _spendTags = new AsyncLocalStorage<SpendTags>();

/** Run `fn` with `tags` on every paid call inside it. Tags merge over the
 *  enclosing ones: a job started inside a phase keeps the phase. Empty
 *  strings and undefined leave the enclosing value in place. */
export function runWithSpendTags<T>(tags: SpendTags, fn: () => T): T {
  const merged: SpendTags = { ..._spendTags.getStore() };
  if (tags.phase) merged.phase = tags.phase;
  if (tags.jobId) merged.jobId = tags.jobId;
  return _spendTags.run(merged, fn);
}

/** The tags in scope (a copy); `{}` outside any. */
export function currentSpendTags(): SpendTags {
  return { ..._spendTags.getStore() };
}

/**
 * A pending reservation that already counts a unit of work (a chat turn)
 * against the day. A paid call inside it moves its own worst case out of that
 * reservation into its own hold, in one transaction, so the day sees the work
 * once: the outer hold shrinks by exactly what the call holds. Every cap in
 * scope is still checked, the client's `capUsd` included: a cap that counted
 * the outer hold sees no difference, one that did not (a path the call runs
 * under, a limit lowered since) sees the call in full. An outer hold with less
 * left than the call may cost gives what it has, and the day must have room for
 * the rest. A closed one, or one taken on a day that is over, stays as it is.
 * Not carried into queued jobs: they outlive the work that queued them.
 */
const _outerHold = new AsyncLocalStorage<{ id: string; capUsd: number | null }>();

export function runUnderHold<T>(reservationId: string, fn: () => Promise<T>, capUsd: number | null = null): Promise<T> {
  return _outerHold.run({ id: reservationId, capUsd }, fn);
}

/** Take up to `cents` out of the pending outer hold `id` and say how much it gave: 0 when it is closed or not of the day of `now`. */
async function carveFromOuterHold(tx: Engine, id: string, cents: number, now: Date): Promise<number> {
  const r = await tx.query<{ taken: string | number }>(
    `UPDATE mcp_spend_reservations h
        SET estimated_cents = h.estimated_cents - o.taken
       FROM (SELECT reservation_id, LEAST(estimated_cents, $2::numeric) AS taken FROM mcp_spend_reservations
              WHERE reservation_id = $1 AND status = 'pending'
                AND created_at >= $3::timestamptz AND expires_at > $4::timestamptz
                FOR UPDATE) o
      WHERE h.reservation_id = o.reservation_id
      RETURNING o.taken`,
    [id, cents, utcDayStart(now).toISOString(), now.toISOString()],
  );
  return Number(r.rows[0]?.taken ?? 0);
}

/** Why a brain-wide or cycle daily cap refused a call; the prefix of its message. */
export const DAILY_CAP_REASON = "daily_cap";

/** Which cap refused a call: a day cap (brain, cycle, wallet path, daemon, one
 *  daemon source) or a wallet limit that no rollover clears (see WalletRefusal). */
export type SpendCapScope = "brain" | "cycle" | "role" | "daemon" | "daemon_source" | "external" | WalletRefusalScope;

/**
 * Why nothing paid is sent, for whoever tells a person: the day's limit is used
 * up, the limit is zero, this one request is larger than the whole limit, the
 * model has no price, the paid work itself is stopped (paused, or over its own
 * run or call cap), or the spending could not be checked.
 */
export type SpendStop = "day" | "zero" | "too_large" | "no_price" | "path" | "unchecked";

/** A brain-wide, cycle or wallet cap refused the call. Code `budget_exhausted`,
 *  so `isBudgetRefusal` holds too; `reason` survives the public envelope, which
 *  withholds the message. */
export class DailyCapRefusal extends OperationError {
  readonly reason = DAILY_CAP_REASON;
  constructor(
    readonly scope: SpendCapScope,
    message: string,
    suggestion: string,
    /** False when the next UTC day refuses it the same way (an unpriced
     *  model, a single call above the cap): only a config change helps. */
    readonly rollover: boolean = true,
    readonly stop: SpendStop = rollover ? "day" : "path",
  ) {
    super("budget_exhausted", `${DAILY_CAP_REASON}: ${message}`, suggestion);
  }
}

/** One client's own daily limit refused the call. Not a {@link DailyCapRefusal}: it ends that client's work, not a batch for everyone. */
export class ClientCapRefusal extends OperationError {
  constructor(message: string, suggestion: string, readonly stop: SpendStop) {
    super("budget_exhausted", message, suggestion);
  }
}

/**
 * The refusal of a client whose day has no room: `askedUsd` more, or none left
 * at all. Says to wait only when the next day would let the same call through.
 */
export function clientCapRefusal(check: ClientBudgetCheck, asked: { operation: string; usd: number } | null = null): ClientCapRefusal {
  const cap = check.capUsd ?? 0;
  const stop = dayStop(cap, asked?.usd ?? 0);
  return new ClientCapRefusal(
    `daily budget exhausted for this client (spent ${usdText(check.spentUsd)} of ${usdText(cap)}` +
      `${asked ? `; '${asked.operation}' may cost up to ${usdText(asked.usd)}` : ""}) — refused`,
    stop === "zero" ? "Paid calls are off for this client. Raise its daily limit to allow them."
      : stop === "too_large" ? "This request is larger than the client's full daily limit. Shorten it or raise the limit."
      : "Wait until midnight UTC, or raise the client's daily limit.",
    stop,
  );
}

/** Why a day limit refuses a call of up to `usd`: it is off, it is too small for this call on any day, or it is used up. */
function dayStop(capUsd: number, usd: number): "zero" | "too_large" | "day" {
  return capUsd === 0 ? "zero" : overCap(0, usdToCents(usd), capUsd) ? "too_large" : "day";
}

/** Why a budget refusal stopped the work; null for anything else. A run's ceiling is not a day limit. */
export function spendStopOf(err: unknown): SpendStop | null {
  if (isAccountingRefusal(err)) return "unchecked";
  if (err instanceof DailyCapRefusal || err instanceof ClientCapRefusal) return err.stop;
  if (err instanceof BudgetExhausted) return "path";
  return isBudgetRefusal(err) ? "day" : null;
}

/** Refused because the spending could not be counted (the ledger or the limit was not readable), not because a limit is reached. */
export function isAccountingRefusal(err: unknown): boolean {
  const scope = isDailyCapRefusal(err) ? (err as { scope?: unknown }).scope : null;
  return scope === "accounting" || scope === "unconfigured";
}

/** The call was refused by the brain's or the cycle's daily cap — not by a
 *  client's own budget. A batch loop stops for the UTC day on this. */
export function isDailyCapRefusal(err: unknown): boolean {
  return (
    err instanceof OperationError &&
    err.code === "budget_exhausted" &&
    (err as { reason?: unknown }).reason === DAILY_CAP_REASON
  );
}

/** A daily cap refusal the UTC day rollover clears: the day's spend, not the call itself, is over the cap. */
export function isRolloverDailyCapRefusal(err: unknown): boolean {
  return isDailyCapRefusal(err) && (err as { rollover?: unknown }).rollover !== false;
}

const _badCapWarned = new Set<string>();

/** A daily cap from the environment: a non-negative USD amount, else no cap.
 *  Blank is off; a malformed or negative value is off with one warning. */
function envCapUsd(name: string, env: NodeJS.ProcessEnv): number | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  const usd = Number(raw);
  if (Number.isFinite(usd) && usd >= 0) return usd;
  if (!_badCapWarned.has(`${name}=${raw}`)) {
    _badCapWarned.add(`${name}=${raw}`);
    console.warn(`[memrain] ${name}=${JSON.stringify(raw)} is not a non-negative USD amount — no cap applies`);
  }
  return null;
}

const BRAIN_CAP_KEY = "MEMRAIN_DAILY_BUDGET_USD";

/** The brain-wide daily cap over every paid call (`MEMRAIN_DAILY_BUDGET_USD`); null = none. */
export function brainDailyCapUsd(env: NodeJS.ProcessEnv = process.env): number | null {
  // For this process, what its ledger started with: the environment may hold an earlier database's value.
  const engine = env === process.env ? currentLedger() : null;
  const settled = engine ? settledKnob(engine, BRAIN_CAP_KEY) : undefined;
  if (settled !== undefined) return envCapUsd(BRAIN_CAP_KEY, { [BRAIN_CAP_KEY]: settled ?? "" });
  return envCapUsd(env[BRAIN_CAP_KEY]?.trim() ? BRAIN_CAP_KEY : legacyKey(BRAIN_CAP_KEY), env);
}

/**
 * What a paid call is held against and priced with in `engine`: the brain-wide
 * cap (null when none is set) and the operator's prices. Where the stored
 * settings were applied at the start (serve, the worker, the CLI) nothing is
 * asked. Elsewhere (a script that skipped `Storage.init`, a borrowed ledger,
 * MEMRAIN_NO_DB_CONFIG) the stored rows are read, once more after a failure.
 * Throws when they stay unread or hold a value nothing can count with.
 */
async function ledgerTerms(engine: Engine): Promise<{ brainCapUsd: number | null; prices: PricingRow[] }> {
  const keys = [BRAIN_CAP_KEY, PRICING_OVERRIDES_ENV];
  const values = new Map(keys.map((key) => [key, settledKnob(engine, key)]));
  const unread = keys.filter((key) => values.get(key) === undefined);
  if (unread.length > 0) {
    const read = (): Promise<Map<string, string | null>> => standalone(engine, (tx) => storedKnobs(tx, unread));
    for (const [key, value] of await read().catch(read)) values.set(key, value);
  }
  const raw = values.get(BRAIN_CAP_KEY)?.trim();
  const cap = raw ? Number(raw) : null;
  if (cap !== null && !(Number.isFinite(cap) && cap >= 0)) throw new Error("it is not an amount in dollars");
  return { brainCapUsd: cap, prices: pricingOverrides({ [PRICING_OVERRIDES_ENV]: values.get(PRICING_OVERRIDES_ENV) ?? "" }) };
}

/** Run one call's accounting on the ledger in scope, read once: its engine, its limit and its prices stay the same until it is booked. */
async function withLedgerTerms<T>(call: TrackedCall, fn: () => Promise<T>): Promise<T> {
  const engine = currentLedger();
  if (!engine) return _ledgerScope.run({ engine }, fn);
  let terms;
  try {
    terms = await ledgerTerms(engine);
  } catch (err) {
    throw await accountingDown(call, walletFrames(), "the daily limit could not be read", err);
  }
  return _ledgerScope.run({ engine, ...terms }, fn);
}

/** The configured cycle daily cap (`MEMRAIN_CYCLE_MAX_USD_PER_DAY`), whether or
 *  not a phase is in scope; null = none. */
export function configuredCycleDailyCapUsd(env: NodeJS.ProcessEnv = process.env): number | null {
  return envCapUsd("MEMRAIN_CYCLE_MAX_USD_PER_DAY", env);
}

/** The cycle daily cap as it applies to the current call: only under a phase. */
export function cycleDailyCapUsd(env: NodeJS.ProcessEnv = process.env): number | null {
  return currentSpendTags().phase ? configuredCycleDailyCapUsd(env) : null;
}

// ---------------------------------------------------------------------------
// Spend wallet — hierarchical caps over the ledger and holds above.
//
// A paid path runs its work inside `runInWallet`, naming itself (`role`) and,
// for a daemon, the daemon and the source that run serves. Every call inside
// is then held at its maximum possible cost against each cap in scope, all or
// nothing, before it is sent:
//
//   per call      callCapUsd       the call's own maximum, in process
//   per run       runCapUsd        everything this run holds or spent, in process
//   per path/day  dayCapUsd        the path's day, durable (ledger `role`)
//   per daemon    daemon.dayCapUsd       the daemon's day over all sources
//   per source    daemon.sourceDayCapUsd the daemon's day for this source
//   per client    the spend client's budget (runWithSpendClient), as before
//   whole brain   MEMRAIN_DAILY_BUDGET_USD, as before
//
// A path is nested inside another, and every enclosing path's caps still bind.
// Inside a wallet path, a call nobody can price, or whose output has no finite
// bound, is refused even with no cap set: the wallet cannot count it. A path
// marked `requiresBrainCap` (daemons, connectors, chat — paid paths added
// after the wallet) refuses every call while MEMRAIN_DAILY_BUDGET_USD is unset.
//
// After the call a hold is settled at the reported actual, which every cap
// counts in full. A hold is the maximum the call can cost, so an actual above it
// is an accounting error: the row names the excess (`overrun_cents`), the path is
// paused (spend_path_pauses) and doctor and the advisor report it until the
// operator resumes the path.
// ---------------------------------------------------------------------------

/** One daemon run's place in the wallet. */
export interface WalletDaemon {
  name: string;
  /** The source this run serves. */
  sourceId: string;
  /** Day cap over this daemon's calls for every source; null = none. */
  dayCapUsd?: number | null;
  /** Day cap over this daemon's calls for `sourceId` alone; null = none. */
  sourceDayCapUsd?: number | null;
}

export interface WalletPath {
  /** The path's ledger name: lowercase letters, digits and `_:.-`. */
  role: string;
  daemon?: WalletDaemon;
  /** A paid path added after the wallet: no call runs until the brain has a
   *  daily cap (MEMRAIN_DAILY_BUDGET_USD). */
  requiresBrainCap?: boolean;
  callCapUsd?: number | null;
  runCapUsd?: number | null;
  dayCapUsd?: number | null;
  /** Told which daily cap refused a call inside: `client`, or the scope of the cap above it. */
  onDayCapRefused?: (by: "client" | DurableCap["scope"]) => void;
}

interface WalletFrame {
  path: WalletPath;
  run: RunLedger | null;
}

const _wallet = new AsyncLocalStorage<readonly WalletFrame[]>();

const WALLET_ROLE_RE = /^[a-z0-9][a-z0-9_:.-]{0,99}$/;

function assertCap(what: string, v: number | null | undefined): void {
  if (v === null || v === undefined) return;
  if (!Number.isFinite(v) || v < 0) throw new Error(`runInWallet: ${what} must be a non-negative USD amount (got ${v})`);
}

/** Run `fn` as the wallet path `path`: every paid call inside is held against
 *  its caps and every enclosing path's, and booked under its name. A call is
 *  booked to one daemon run, so a daemon's path cannot run inside another's. */
export function runInWallet<T>(path: WalletPath, fn: () => Promise<T>): Promise<T> {
  if (!WALLET_ROLE_RE.test(path.role)) throw new Error(`runInWallet: invalid path name '${path.role}'`);
  assertCap("callCapUsd", path.callCapUsd);
  assertCap("runCapUsd", path.runCapUsd);
  assertCap("dayCapUsd", path.dayCapUsd);
  assertCap("daemon.dayCapUsd", path.daemon?.dayCapUsd);
  assertCap("daemon.sourceDayCapUsd", path.daemon?.sourceDayCapUsd);
  const other = path.daemon && walletFrames().find((f) => f.path.daemon && (f.path.daemon.name !== path.daemon!.name || f.path.daemon.sourceId !== path.daemon!.sourceId));
  if (other) throw new Error(`runInWallet: daemon '${path.daemon!.name}' cannot run inside daemon '${other.path.daemon!.name}': its calls would count for one of them only`);
  const run = path.runCapUsd === null || path.runCapUsd === undefined
    ? null
    : { capUsd: path.runCapUsd, spent: 0, held: 0 };
  return _wallet.run([...(_wallet.getStore() ?? []), { path, run }], fn);
}

function walletFrames(): readonly WalletFrame[] {
  return _wallet.getStore() ?? [];
}

/** The innermost wallet path in scope, or null outside every one. */
export function currentWalletPath(): WalletPath | null {
  const frames = walletFrames();
  return frames.length > 0 ? frames[frames.length - 1]!.path : null;
}

/** The paid paths that predate the wallet, each run through {@link runAsPath} or {@link paidPathWallet}. */
export const PAID_PATH_ROLES: readonly string[] = ["facts-extract", "conversation-facts-backfill", "connector-facts", "contextual-llm", "deep-synth"];

/** The setting that adds a day cap over one such path. */
export function spendPathCapKey(role: string): string {
  return `MEMRAIN_SPEND_PATH_${role.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_MAX_USD_PER_DAY`;
}

/**
 * The wallet path of a paid path that predates the wallet (facts extraction,
 * the facts backfill, the contextual-LLM tier, deep synthesis). It adds no cap
 * by default and does not wait for a brain cap: the path's own run cap (a
 * BudgetTracker at the value it always had) stays the one that binds. An
 * operator may add a day cap with MEMRAIN_SPEND_PATH_<ROLE>_MAX_USD_PER_DAY.
 */
export function paidPathWallet(role: string, env: NodeJS.ProcessEnv = process.env): WalletPath {
  const dayCap = envCapUsd(spendPathCapKey(role), env);
  return { role, ...(dayCap !== null ? { dayCapUsd: dayCap } : {}) };
}

/** Run `fn` as the existing paid path `role`, unless a wallet path is already
 *  in scope: then the enclosing path keeps naming (and capping) the spend. */
export function runAsPath<T>(role: string, fn: () => Promise<T>): Promise<T> {
  return walletFrames().length > 0 ? fn() : runInWallet(paidPathWallet(role), fn);
}

/**
 * The path, daemon and daemon source a call in scope is booked under. The
 * role is the chain of nested paths, outermost first (`outer/inner`), so each
 * enclosing path's day cap counts it; path names cannot contain `/`.
 */
function walletTags(): { role: string | null; daemon: string | null; daemonSource: string | null } {
  const frames = walletFrames();
  const daemon = frames.find((f) => f.path.daemon)?.path.daemon;
  return {
    role: frames.length > 0 ? frames.map((f) => f.path.role).join("/") : null,
    daemon: daemon?.name ?? null,
    daemonSource: daemon?.sourceId ?? null,
  };
}

/** Wallet refusals no UTC rollover clears: a config change, a smaller call or
 *  the operator resuming the path is what lets the next call through. */
export type WalletRefusalScope = "call" | "run" | "unconfigured" | "paused" | "no_pricing" | "accounting";

/** A wallet limit refused the call before it was sent. A non-rollover daily
 *  cap refusal, so batch loops and the job worker stop instead of retrying. */
export class WalletRefusal extends DailyCapRefusal {
  constructor(
    override readonly scope: WalletRefusalScope,
    readonly path: string,
    message: string,
    suggestion: string,
  ) {
    super(scope, message, suggestion, false, scope === "no_pricing" ? "no_price" : scope === "accounting" || scope === "unconfigured" ? "unchecked" : "path");
  }
}

/** A pause this process could not write yet; it holds here until it is written. */
interface PendingPause {
  reason: string;
  model: string;
  heldUsd: number;
  actualUsd: number;
}

/** Paths paused in this process whose pause row is not written yet: they stay
 *  paused here, and every later call on the path retries the write. */
const _pausedHere = new Map<string, PendingPause>();

export interface PausedSpendPath {
  path: string;
  reason: string;
  model: string | null;
  heldUsd: number | null;
  actualUsd: number | null;
  pausedAt: string;
}

/** Every path paused after an overrun and not yet resumed. */
export async function pausedSpendPaths(engine: Engine): Promise<PausedSpendPath[]> {
  // scope: operator-only a pause is brain-wide state about a paid path, read by doctor and the operator
  const r = await engine.query<{
    path: string; reason: string; model: string | null;
    held_cents: string | number | null; actual_cents: string | number | null; paused_at: string;
  }>(
    `SELECT path, reason, model, held_cents, actual_cents, paused_at::text AS paused_at
       FROM spend_path_pauses WHERE resolved_at IS NULL ORDER BY paused_at, path`,
  );
  return r.rows.map((row) => ({
    path: row.path,
    reason: row.reason,
    model: row.model,
    heldUsd: row.held_cents === null ? null : Number(row.held_cents) / CENTS_PER_USD,
    actualUsd: row.actual_cents === null ? null : Number(row.actual_cents) / CENTS_PER_USD,
    pausedAt: row.paused_at,
  }));
}

/** Resume a paused path. True when an open pause was resolved. */
export async function resumeSpendPath(engine: Engine, path: string, by: string): Promise<boolean> {
  _pausedHere.delete(path);
  const r = await engine.query<{ id: string }>(
    `UPDATE spend_path_pauses SET resolved_at = NOW(), resolved_by = $2
      WHERE path = $1 AND resolved_at IS NULL RETURNING id::text AS id`,
    [path, by.slice(0, 200)],
  );
  return r.rows.length > 0;
}

async function insertPause(tx: Engine, path: string, p: PendingPause): Promise<void> {
  await tx.query(
    `INSERT INTO spend_path_pauses (path, reason, model, held_cents, actual_cents)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (path) WHERE resolved_at IS NULL DO NOTHING`,
    [path, p.reason.slice(0, 500), p.model, usdToCents(p.heldUsd), usdToCents(p.actualUsd)],
  );
}

/** Write a pause row; false when the write failed. */
async function writePause(engine: Engine, path: string, p: PendingPause): Promise<boolean> {
  try {
    await standalone(engine, (tx) => insertPause(tx, path, p));
    return true;
  } catch (err) {
    console.warn(`[memrain] could not record the pause of spend path '${path}': ` +
      (err instanceof Error ? err.message : String(err)));
    return false;
  }
}

/**
 * Pause `path` in the table every process reads, so a resume from any process
 * (CLI, admin) lifts it everywhere and a restart keeps it. While that write
 * cannot happen, this process keeps the pause itself and retries the write on
 * the path's next call.
 */
async function pausePath(engine: Engine | null, path: string, reason: string, model: string, heldUsd: number, actualUsd: number): Promise<void> {
  console.warn(`[memrain] spend path '${path}' paused: ${reason}`);
  const pending = { reason, model, heldUsd, actualUsd };
  if (!engine || !(await writePause(engine, path, pending))) _pausedHere.set(path, pending);
}

/** The first path in `roles` with an open pause, or null. A pause still held
 *  only in this process is written first, and stays paused either way. */
async function firstPausedPath(engine: Engine | null, roles: string[]): Promise<string | null> {
  const local = roles.find((r) => _pausedHere.has(r));
  if (local !== undefined) {
    if (engine && (await writePause(engine, local, _pausedHere.get(local)!))) _pausedHere.delete(local);
    return local;
  }
  if (!engine) return null;
  // scope: operator-only pauses are brain-wide state about paid paths, never tenant data
  const r = await standalone(engine, (tx) => tx.query<{ path: string }>(
    `SELECT path FROM spend_path_pauses WHERE resolved_at IS NULL AND path = ANY($1::text[]) ORDER BY path LIMIT 1`,
    [roles],
  ));
  return r.rows[0]?.path ?? null;
}

/** Where a person sees and sets the limits. */
const SPEND_PAGE = "/admin#spend";

/** Refuse a call whose cost nothing could count: the limit, the ledger or the hold is out of reach. */
async function notCounted(call: TrackedCall, frames: readonly WalletFrame[], scope: "accounting" | "unconfigured", why: string, suggestion: string): Promise<WalletRefusal> {
  await bookRefusal(call);
  return new WalletRefusal(scope, frames.at(-1)?.path.role ?? currentSpendTags().phase ?? "job",
    `'${call.operation}' was not sent: ${why}`, suggestion);
}

/** The accounting could not be read or written; the call may be tried again once it can. */
function accountingDown(call: TrackedCall, frames: readonly WalletFrame[], what: string, err: unknown): Promise<WalletRefusal> {
  return notCounted(call, frames, "accounting", `${what} (${err instanceof Error ? err.message : String(err)})`,
    `Try again in a minute. If it stays so, check the daily limit on the Spend page (${SPEND_PAGE}).`);
}

/**
 * The checks a wallet path makes before anything is held: a paused path, a new
 * paid path with no brain cap, a call nobody can bound, a call over its
 * per-call cap. Each refusal is booked as a `refused` row and thrown.
 */
async function walletPreflight(
  call: TrackedCall,
  frames: readonly WalletFrame[],
  worst: number | null,
  engine: Engine | null,
): Promise<void> {
  const innermost = frames[frames.length - 1]!.path.role;
  const refuse = async (scope: WalletRefusalScope, path: string, message: string, suggestion: string): Promise<never> => {
    await bookRefusal(call);
    throw new WalletRefusal(scope, path, message, suggestion);
  };
  let paused: string | null;
  try {
    paused = await firstPausedPath(engine, [...new Set(frames.map((f) => f.path.role))]);
  } catch (err) {
    throw await accountingDown(call, frames, "the list of paused paths could not be read", err);
  }
  if (paused !== null) {
    await refuse("paused", paused,
      `spend path '${paused}' is paused after a call cost more than its hold; '${call.operation}' was not sent`,
      `Check the price table and the overrun in memrain doctor, then run: memrain spend resume ${paused}`);
  }
  const gated = frames.find((f) => f.path.requiresBrainCap === true);
  if (gated && engine && (_ledgerScope.getStore()?.brainCapUsd ?? null) === null) {
    await refuse("unconfigured", gated.path.role,
      `'${gated.path.role}' is a paid path that runs only under a brain-wide daily cap, and MEMRAIN_DAILY_BUDGET_USD is unset`,
      "Set MEMRAIN_DAILY_BUDGET_USD (for example 10) and restart.");
  }
  if (worst === null) {
    await refuse("no_pricing", innermost,
      `'${call.operation}' on model '${call.model}' has no price or no output bound, so its maximum cost is unknown`,
      "Price the model in MODEL_PRICING/EMBEDDING_PRICING and give the call an explicit maximum output.");
  }
  for (const f of frames) {
    const cap = f.path.callCapUsd;
    if (worst !== null && cap !== null && cap !== undefined && worst > cap) {
      await refuse("call", f.path.role,
        `'${call.operation}' may cost up to ${usdText(worst)}, over the ${usdText(cap)} per-call cap of '${f.path.role}'`,
        "Send less input or ask for less output, or raise the path's per-call cap.");
    }
  }
}

/** One send's place in this process's run limits: `usd` held on each, for the tracker holds it replaced. */
interface RunHold {
  usd: number;
  runs: RunLedger[];
  trackers: Set<BudgetTracker>;
  estimates: BudgetHold[];
}

/**
 * Hold `worst` against every run limit in scope, the wallet paths' run caps and
 * the enclosing trackers, all or none. A caller's estimate on a tracker gives
 * way to the maximum here: the two stand for the same call. Synchronous, so
 * racing calls in one process cannot both pass the same headroom.
 */
function reserveRuns(call: TrackedCall, frames: readonly WalletFrame[], worst: number | null): RunHold {
  const tracked = _trackerScope.getStore() ?? [];
  if (worst === null && tracked.length > 0) {
    throw new BudgetExhausted("no_pricing", `no pricing for model '${call.model}' — refusing to spend against an unpriced model`);
  }
  const usd = worst ?? 0;
  const over = frames.find((f) => f.run !== null && f.run.spent + f.run.held + usd > f.run.capUsd);
  if (over) {
    const r = over.run!;
    throw new WalletRefusal("run", over.path.role,
      `run of '${over.path.role}' has ${usdText(r.spent + r.held)} of its ${usdText(r.capUsd)} cap spent or held; ` +
        `'${call.operation}' may cost up to ${usdText(usd)} — refused`,
      "The run stops here; the next run starts with a fresh run cap.");
  }
  const trackers = new Set(tracked.map((t) => t.tracker));
  for (const t of trackers) {
    const estimated = tracked.reduce((sum, e) => sum + (e.tracker === t && !e.hold.done ? e.hold.usd : 0), 0);
    if (t.run.spent + t.run.held - estimated + usd > t.run.capUsd) throw t.refusal(call, usd);
  }
  for (const { tracker, hold } of tracked) {
    if (!hold.done) tracker.run.held -= hold.usd;
    hold.usd = 0;
    hold.counted ??= 0;
  }
  const runs = [...frames.flatMap((f) => f.run ?? []), ...[...trackers].map((t) => t.run)];
  for (const r of runs) r.held += usd;
  return { usd, runs, trackers, estimates: tracked.map((t) => t.hold) };
}

/** End a run hold at `spentUsd`: what the call cost, its maximum when nobody can say, 0 when it is known to have cost nothing. */
function settleRuns(held: RunHold, spentUsd: number, call?: TrackedCall, usage?: ReportedUsage): void {
  for (const r of held.runs) {
    r.held -= held.usd;
    r.spent += spentUsd;
  }
  for (const h of held.estimates) h.counted = (h.counted ?? 0) + spentUsd;
  if (call && spentUsd > 0) {
    for (const t of held.trackers) t.noteCall(call.model, usage ? chargeableUsage(usage) : { inputTokens: 0, outputTokens: 0 }, spentUsd);
  }
}

/** Bedrock bills batch inference at half the on-demand rate. */
export const BATCH_RATE = 0.5;

/** Whether a hold taken at `at` still covers what leaves now: a day's limit pays for that day's sends only. */
export const coversToday = (at: Date): boolean => utcDayStart(at).getTime() === utcDayStart().getTime();

/**
 * Count an answer that was paid for earlier (a batch) against the trackers in
 * scope, the way a call made now counts: at `usd`, what it was booked at or the
 * most it can have cost. `usage` undefined: the answer named none.
 */
export function countStoredAnswer(modelId: string, usage: ReportedUsage | undefined, usd: number): void {
  const call: TrackedCall = { operation: "stored-answer", model: modelId, worstCase: { input: "", maxOutputTokens: 0 } };
  const tracked = _trackerScope.getStore() ?? [];
  const trackers = new Set(tracked.map((t) => t.tracker));
  for (const { tracker, hold } of tracked) {
    if (!hold.done) tracker.run.held -= hold.usd;
    hold.usd = 0;
  }
  settleRuns({ usd: 0, runs: [...trackers].map((t) => t.run), trackers, estimates: tracked.map((t) => t.hold) }, usd, call, usage);
}

/** Model ids already warned about — one line per unpriced model, not per call. */
const _unpricedWarned = new Set<string>();

const _costNothing = new WeakSet<object>();

/**
 * Run a paid model call and book it.
 *
 * `send` receives a meter and reports the usage Bedrock billed. The booking
 * happens in a `finally`, so a call that reported usage and THEN threw (a
 * parse failure, a dimension check, an aborted read of a delivered response)
 * is still billed — those tokens were charged to the account whether or not
 * the caller got an answer out of them. A call that threw before any usage was
 * reported still writes a $0 row: the attempt is attributable even when it
 * bought nothing. When nobody can say whether it was billed (a timeout, a
 * broken connection, an answer without usage) its hold stays for the day.
 *
 * Every attempt goes the same way: wait for a slot, hold the call's maximum
 * against every limit in scope at once, check that the day and the caller are
 * still there, send, and end each hold once, as charged, known free or unknown.
 *
 * Under a provider lease limit (MEMRAIN_PROVIDER_LEASES, off by default) the
 * call first takes a slot of its model family; a call refused a slot is never
 * held, sent or booked.
 */
export async function trackedInvoke<T>(
  call: TrackedCall,
  send: (meter: SpendMeter) => Promise<T>,
): Promise<T> {
  refuseInTransaction(call);
  const run = { mayCost: false };
  const result = withProviderLease(currentLedger(), call.provider ?? DEFAULT_SPEND_PROVIDER, call.model,
    () => invokeTracked(call, send, run), { ownerJob: currentSpendTags().jobId ?? null });
  const pending = _ledgerScope.getStore()?.pending;
  pending?.add(result);
  try {
    return await result;
  } catch (err) {
    if (!run.mayCost && typeof err === "object" && err !== null) _costNothing.add(err);
    throw err;
  } finally {
    pending?.delete(result);
  }
}

/** Whether `err` came from a paid call known to have cost nothing: nothing was sent, or the provider turned every attempt away. It may be made again. */
export function costNothing(err: unknown): boolean {
  return typeof err === "object" && err !== null && _costNothing.has(err);
}

/**
 * A paid call inside an open transaction is refused before it touches the
 * database or waits for anything. On PGLite the transaction's rollback would
 * take the charge with it; on Postgres the call waits for a second connection
 * while the transaction keeps the first, and may be sent long after the
 * transaction failed. No refusal is booked: that write would wait the same way.
 */
function refuseInTransaction(call: TrackedCall): void {
  if (keywordOnlyMode() || !currentLedger()?.inOpenTransaction?.()) return;
  const err = new WalletRefusal("accounting", walletFrames().at(-1)?.path.role ?? currentSpendTags().phase ?? "job",
    `'${call.operation}' was not sent: it was started inside an open database transaction`,
    "Finish the transaction first, then make the call.");
  _costNothing.add(err);
  throw err;
}

/** The caller gave up before anything was sent. */
function refuseCancelled(call: TrackedCall): void {
  if (!call.signal?.aborted) return;
  const err = new Error(`'${call.operation}' was cancelled before it was sent`, { cause: call.signal.reason });
  err.name = "AbortError";
  throw err;
}

/**
 * Attempts the wallet makes of one call. The Bedrock clients send a single
 * attempt (`bedrockClientConfig`), so every request that can reach the model
 * passes through here and holds its own worst case: an SDK retry would bill
 * again outside the one hold the wallet took.
 */
export const WALLET_MAX_ATTEMPTS = 4;
const RETRY_BASE_MS = 100;
const THROTTLE_RETRY_BASE_MS = 500;
const RETRY_MAX_DELAY_MS = 20_000;

/** A per-call hold outlives any call; it only has to outlive the day it counts in. */
const CALL_HOLD_TTL_MS = 24 * 60 * 60 * 1000;

/** What one attempt did, read by the retry decision. */
interface AttemptState {
  sent: boolean;
  /** It was billed, or nobody can say that it was not. */
  mayCost: boolean;
  /** The answer arrived, whether or not it said what it cost. */
  answered: boolean;
}

/** Throttles, timeouts and server-side failures may pass on a later attempt; a
 *  caller's abort, a refused input or missing access will not. */
function retryableAttempt(err: unknown): boolean {
  if (err instanceof Error && err.name === "AbortError") return false;
  const cls = classifyBedrockError(err);
  return cls === "throttle" || cls === "timeout" || cls === "server";
}

/** The wait the service asked for (Retry-After, in seconds or as a date), in ms; 0 when it named none. */
function askedWaitMs(err: unknown): number {
  const headers = (err as { $response?: { headers?: Record<string, string> } } | null)?.$response?.headers ?? {};
  const raw = Object.entries(headers).find(([name]) => name.toLowerCase() === "retry-after")?.[1];
  if (raw === undefined) return 0;
  const ms = /^\d+$/.test(raw.trim()) ? Number(raw) * 1000 : Date.parse(raw) - Date.now();
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

/** Full-jitter exponential backoff, the SDK's own bases and ceiling, never shorter than the wait the service asked for. */
function retryDelayMs(err: unknown, attempt: number): number {
  const base = classifyBedrockError(err) === "throttle" ? THROTTLE_RETRY_BASE_MS : RETRY_BASE_MS;
  return Math.max(askedWaitMs(err), Math.random() * Math.min(RETRY_MAX_DELAY_MS, base * 2 ** (attempt - 1)));
}

/**
 * Retries every call of this process may still make, with the SDK's own
 * numbers. Many calls that fail together (an outage, a throttled account) use
 * it up and then fail at their first attempt, instead of each sending four;
 * calls that get through fill it again.
 */
const RETRY_BUDGET = 500;
const RETRY_COST = 5;
let retryBudget = RETRY_BUDGET;

/** Test seam: how much of the shared retry budget is left; called with no argument it is full again. */
export function __setRetryBudgetForTest(left = RETRY_BUDGET): void {
  retryBudget = left;
}

async function invokeTracked<T>(
  call: TrackedCall,
  send: (meter: SpendMeter) => Promise<T>,
  run: { mayCost: boolean },
): Promise<T> {
  if (keywordOnlyMode()) {
    throw new OperationError(
      "unsupported",
      `keyword-only mode (MEMRAIN_KEYWORD_ONLY) makes no model calls: ${call.operation} on ${call.model} was not sent`,
      "Semantic search, embeddings and synthesis need AWS Bedrock: unset MEMRAIN_KEYWORD_ONLY and provide AWS credentials.",
    );
  }
  const maxAttempts = Math.max(1, Math.floor(call.maxAttempts ?? WALLET_MAX_ATTEMPTS));
  for (let attempt = 1; ; attempt++) {
    const state: AttemptState = { sent: false, mayCost: false, answered: false };
    const once = async (): Promise<T> => {
      // A day that ended while the call was being held starts over: the new day has its own limit and prices.
      for (;;) {
        refuseCancelled(call);
        const done = await withLedgerTerms(call, () => attemptTracked(call, send, state));
        if (done) return done.result;
      }
    };
    try {
      refuseCancelled(call);
      const result = await (call.slot ? withInflightCap(once) : once());
      retryBudget = Math.min(RETRY_BUDGET, retryBudget + (attempt > 1 ? RETRY_COST : 1));
      return result;
    } catch (err) {
      // A hold refused before sending, a call whose answer arrived (it reached
      // the model and billed) and a caller that gave up are never retried.
      if (attempt >= maxAttempts || !state.sent || state.answered || call.signal?.aborted || !retryableAttempt(err)) throw err;
      const delay = retryDelayMs(err, attempt);
      // A longer wait than this belongs to the caller's next run, not to a held request.
      if (delay > RETRY_MAX_DELAY_MS || retryBudget < RETRY_COST) throw err;
      retryBudget -= RETRY_COST;
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (call.signal?.aborted) throw err;
    } finally {
      run.mayCost ||= state.mayCost;
    }
  }
}

/** One attempt: hold its worst case, send, settle and book it. Null when the day it was held for ended first: nothing was sent, nothing is held. */
async function attemptTracked<T>(
  call: TrackedCall,
  send: (meter: SpendMeter) => Promise<T>,
  state: AttemptState,
): Promise<{ result: T } | null> {
  let usage: ReportedUsage | undefined;
  const meter: SpendMeter = {
    // A second report REPLACES the first: one send is billed once.
    report: (u) => {
      usage = countedUsage(u);
      state.answered = true;
    },
  };
  // Batch work stops at a failure that would only repeat (expired credentials,
  // a model the account may not use, a spent quota) instead of paying for it
  // once per item. Nothing was sent, so nothing is held or booked.
  assertBedrockOpen(call.model);
  const refuseStart = performance.now();
  let hold: CallHold;
  try {
    hold = await holdLocally(call, worstCaseUsd(call), CALL_HOLD_TTL_MS);
    // The hold may have waited for a lock: what leaves must be covered by the
    // day it leaves on, and wanted by a caller and a run still there.
    try {
      refuseCancelled(call);
      assertBedrockOpen(call.model);
    } catch (err) {
      await giveBack(hold);
      throw err;
    }
    if (!coversToday(hold.day)) {
      await giveBack(hold);
      return null;
    }
  } finally {
    noteWriteTiming("ledgerMs", performance.now() - refuseStart);
  }
  const sendStart = performance.now();
  const settleRequestCost = beginRequestCost();
  let failure: unknown;
  let outcome: SpendOutcome = "ok";
  try {
    state.sent = true;
    const result = await send(meter);
    noteBedrockSuccess(call.model);
    return { result };
  } catch (err) {
    failure = err;
    outcome = err instanceof BedrockHalted ? "halted" : state.answered || mayHaveBilled(err) ? "error" : "rejected";
    noteBedrockFailure(call.model, err);
    throw err;
  } finally {
    const bookStart = performance.now();
    noteWriteTiming("sendMs", bookStart - sendStart);
    // A call cut off mid-flight, or answered without its usage, may have been
    // billed for all we know: its hold keeps counting the worst case for the
    // day rather than settling at $0.
    const keepHold = usage === undefined && (state.answered || failure === undefined || mayHaveBilled(failure));
    state.mayCost = keepHold || usage !== undefined;
    const actualUsd = usage && priceFor(call.model) ? reportedCostUsd(call.model, usage) : null;
    settleRequestCost(usage ? actualUsd : failure !== undefined && !keepHold ? 0 : null);
    settleRuns(hold.run, keepHold ? hold.usd : (actualUsd ?? 0), call, usage);
    await bookSpend(call, usage, hold, keepHold, { outcome, latencyMs: bookStart - sendStart });
    noteWriteTiming("ledgerMs", performance.now() - bookStart);
  }
}

/** A call's holds: the durable reservation with the day it was taken on, the run
 *  limits it counts against, and the amount held on each (0 for a call nobody can price). */
interface CallHold {
  id: string;
  day: Date;
  usd: number;
  run: RunHold;
}

/** Give back every hold of a call that was not sent. A durable one that cannot be given back lapses on its own. */
async function giveBack(hold: CallHold): Promise<void> {
  settleRuns(hold.run, 0);
  const engine = currentLedger();
  if (engine) await releaseReservation(engine, hold.id).catch(() => undefined);
}

/** Hold `worst` against the wallet path's checks, every run limit in scope and every durable day cap, all or none. */
async function holdLocally(call: TrackedCall, worst: number | null, holdTtlMs: number): Promise<CallHold> {
  const frames = walletFrames();
  if (frames.length > 0) await walletPreflight(call, frames, worst, currentLedger());
  let run: RunHold;
  try {
    run = reserveRuns(call, frames, worst);
  } catch (err) {
    await bookRefusal(call);
    throw err;
  }
  try {
    return { ...await holdDurable(call, frames, worst, holdTtlMs), usd: run.usd, run };
  } catch (err) {
    settleRuns(run, 0);
    throw err;
  }
}

/** A durable day cap a call is held against, and how to read its spend. */
interface DurableCap {
  scope: "brain" | "cycle" | "role" | "daemon" | "daemon_source";
  capUsd: number;
  spent: (tx: Engine, now: Date) => Promise<number>;
  /** Where to raise it, for the refusal's suggestion. */
  knob: string;
}

/** The wallet's durable day caps in scope, every enclosing path's included. */
function walletDurableCaps(frames: readonly WalletFrame[]): DurableCap[] {
  const caps: DurableCap[] = [];
  for (const f of frames) {
    const p = f.path;
    if (p.dayCapUsd !== null && p.dayCapUsd !== undefined) {
      caps.push({ scope: "role", capUsd: p.dayCapUsd, knob: `the day cap of '${p.role}'`,
        spent: (tx, now) => roleDaySpendUsd(tx, p.role, now) });
    }
    const d = p.daemon;
    if (d?.dayCapUsd !== null && d?.dayCapUsd !== undefined) {
      caps.push({ scope: "daemon", capUsd: d.dayCapUsd, knob: `daemon '${d.name}' cap_usd_per_day`,
        spent: (tx, now) => daemonDaySpendUsd(tx, d.name, undefined, now) });
    }
    if (d?.sourceDayCapUsd !== null && d?.sourceDayCapUsd !== undefined) {
      caps.push({ scope: "daemon_source", capUsd: d.sourceDayCapUsd, knob: `daemon '${d.name}' cap_usd_per_day for this source`,
        spent: (tx, now) => daemonDaySpendUsd(tx, d.name, d.sourceId, now) });
    }
  }
  return caps;
}

/**
 * Hold a paid call's worst-case cost against every durable daily cap in scope —
 * the calling client's, the wallet's path, daemon and daemon-source caps, the
 * cycle's and the brain's — or refuse it when the hold would not fit one of
 * them. Returns the reservation id and when it was taken. The hold is committed before the call is
 * sent, for the UTC day it is checked against, and the call is charged to that
 * same day whenever it ends.
 *
 * This is the chokepoint every paid Bedrock call passes through, so the caps
 * cover all of them, not only the ops `withClientSpend` wraps. Holding the
 * worst case BEFORE sending is what keeps concurrent calls inside the caps:
 * each one sees the others' holds under the same locks, where a bare
 * "spent < cap" check let K racing calls all pass and overshoot by K calls.
 * Near a cap this refuses a call whose actual cost would still have fit — the
 * error is on the safe side.
 *
 * Every cap above the client's is checked under ONE brain-wide advisory lock,
 * taken before the per-client one, so racing calls from any spender see each
 * other's holds. The call still takes ONE hold: under the client's id when a
 * client is in scope, else under `BRAIN_SPEND_ID`; every other sum counts the
 * hold by its phase, path or daemon columns whatever its key.
 *
 * With no cap in scope (the default) the hold is one insert with nothing to
 * check it against, so a call that dies mid-flight still leaves its worst case
 * in the day. A call nobody can price is let through only then, over a hold of
 * $0 that says so: without it a crash would leave no trace of the call. With no
 * ledger, a cap that cannot be read or a hold that cannot be written the call is
 * refused, whoever waits for it and whatever turn it belongs to: an uncounted
 * call has no limit.
 */
async function holdDurable(
  call: TrackedCall,
  frames: readonly WalletFrame[],
  worst: number | null,
  holdTtlMs: number,
): Promise<{ id: string; day: Date }> {
  const engine = currentLedger();
  // A script that opened the database without `Storage.init` would spend past the cap and leave no row.
  if (!engine) {
    throw await notCounted(call, frames, "unconfigured", "no database is open to count its cost against the daily limit",
      `Run it from a process that opened Memrain (the server, the worker or a memrain command). The daily limit is on the Spend page (${SPEND_PAGE}).`);
  }
  const brainCap = _ledgerScope.getStore()?.brainCapUsd ?? null;
  const ctx = currentSpendContext();
  const cycleCap = cycleDailyCapUsd();
  const walletCaps = walletDurableCaps(frames);
  let clientCap: number | null = null;
  if (ctx) {
    try {
      clientCap = ctx.capUsd !== undefined ? ctx.capUsd : await standalone(engine, (tx) => lookupClientCap(tx, ctx.clientId));
    } catch (err) {
      throw await accountingDown(call, frames, "its client's limit could not be read", err);
    }
  }
  const capped = clientCap !== null || brainCap !== null || cycleCap !== null || walletCaps.length > 0;
  const phase = currentSpendTags().phase ?? null;
  // A cap cannot be charged for a call nobody can price: it would book an
  // unknown cost and the cap would never see it. (A wallet path refused such
  // a call already, in its preflight.)
  if (worst === null && capped) {
    await bookRefusal(call);
    if (clientCap !== null) {
      throw new ClientCapRefusal(
        `'${call.operation}' uses model '${call.model}', which has no price, so it ` +
          `cannot be counted against this client's daily budget`,
        "Price the model in MODEL_PRICING/EMBEDDING_PRICING, or clear the client's budget.",
        "no_price",
      );
    }
    throw new DailyCapRefusal(
      brainCap !== null ? "brain" : "cycle",
      `'${call.operation}' uses model '${call.model}', which has no price, so it ` +
        `cannot be counted against the ${brainCap !== null ? "brain" : "cycle"} daily budget`,
      "Price the model in MODEL_PRICING/EMBEDDING_PRICING, or unset the daily cap.",
      false,
      "no_price",
    );
  }
  const holdUsd = worst ?? 0;
  const holdCents = usdToCents(holdUsd);
  const caps: DurableCap[] = [
    ...(brainCap !== null ? [{ scope: "brain" as const, capUsd: brainCap, knob: "MEMRAIN_DAILY_BUDGET_USD", spent: brainDaySpendUsd }] : []),
    ...(cycleCap !== null ? [{ scope: "cycle" as const, capUsd: cycleCap, knob: "MEMRAIN_CYCLE_MAX_USD_PER_DAY", spent: cycleDaySpendUsd }] : []),
    ...walletCaps,
  ];
  const tags = walletTags();
  type Held =
    | { held: string; day: Date }
    | { refused: DurableCap; spentUsd: number }
    | { refused: "client"; check: ClientBudgetCheck };
  let held: Held;
  const outer = _outerHold.getStore() ?? null;
  const hold: ReserveSpendInput = {
    clientId: ctx?.clientId ?? BRAIN_SPEND_ID,
    capUsd: null,
    estimatedUsd: holdUsd,
    model: call.model,
    provider: call.provider ?? DEFAULT_SPEND_PROVIDER,
    // Held for the rest of the day unless settled: a hold stranded by a
    // crash over-counts until the day rolls over instead of dropping out
    // while the call it stood for may still be billing.
    ttlMs: holdTtlMs,
    phase,
    jobId: currentSpendTags().jobId ?? null,
    ...tags,
  };
  const uncapped = async (): Promise<Held> => {
    const now = new Date();
    return { held: await standalone(engine, (tx) => insertHold(tx, { ...hold, now })), day: now };
  };
  try {
    held = !capped && outer === null ? await uncapped() : await engine.transaction(async (tx): Promise<Held> => {
      const ownCap = clientCap ?? outer?.capUsd ?? null;
      await lockDay(tx, caps.length > 0, ownCap === null ? null : hold.clientId);
      const now = new Date();
      const carved = outer === null ? 0 : await carveFromOuterHold(tx, outer.id, holdCents, now);
      const refuse = async (why: Held): Promise<Held> => {
        if (carved > 0) await tx.query(`UPDATE mcp_spend_reservations SET estimated_cents = estimated_cents + $2 WHERE reservation_id = $1`, [outer!.id, carved]);
        return why;
      };
      for (const cap of caps) {
        const spentUsd = await cap.spent(tx, now);
        if (overCap(spentUsd, holdCents, cap.capUsd)) return refuse({ refused: cap, spentUsd });
      }
      const r = await reserveWithin(tx, { ...hold, capUsd: ownCap, now }, true);
      return r.reserved ? { held: r.reservationId, day: now } : refuse({ refused: "client", check: r.check });
    });
  } catch (err) {
    throw await accountingDown(call, frames, "its cost could not be reserved", err);
  }
  if ("held" in held) return { id: held.held, day: held.day };
  await bookRefusal(call);
  const refusedBy = held.refused === "client" ? "client" : held.refused.scope;
  for (const f of frames) f.path.onDayCapRefused?.(refusedBy);
  if (held.refused !== "client") {
    const cap = held.refused;
    const stop = dayStop(cap.capUsd, holdUsd);
    const label = cap.scope === "role" || cap.scope === "daemon" || cap.scope === "daemon_source" ? cap.knob : `${cap.scope} daily budget`;
    throw new DailyCapRefusal(
      cap.scope,
      `${label} exhausted (spent ${usdText(held.spentUsd)} of ${usdText(cap.capUsd)}; ` +
        `'${call.operation}' may cost up to ${usdText(holdUsd)}) — refused`,
      stop === "zero" ? `Paid calls are off: this limit is $0. Raise ${cap.knob} to turn them on.`
        : stop === "too_large" ? `This request is larger than the full daily limit. Shorten it, or raise ${cap.knob}.`
        : `Wait until midnight UTC, or raise ${cap.knob}.`,
      stop === "day",
      stop,
    );
  }
  // Not BudgetExhausted: the MCP layer renders this code as a proper
  // `budget_exhausted` envelope, so the caller is told its budget ran out
  // rather than being handed a generic failure.
  throw clientCapRefusal(held.check, { operation: call.operation, usd: holdUsd });
}

// ---------------------------------------------------------------------------
// Batch lane (core/llm/batch/lane.ts): a batch job is held at submit and
// settled hours later, at pickup, in whichever process picks it up.
// ---------------------------------------------------------------------------

/** A batch hold outlives the job: Bedrock ends a job within 24 hours of its start. */
export const BATCH_HOLD_TTL_MS = 26 * 60 * 60 * 1000;

/** A batch job's hold: the reservation, the day it was taken on, and `end`, which tells the run the most the sent job can cost (0: not sent). */
export interface BatchHold {
  id: string;
  day: Date;
  end(sentUsd: number): void;
}

/**
 * Hold a batch job's worst case against every cap
 * a call in scope is held against: the wallet path's checks and run caps, and
 * the durable client, brain, cycle, path and daemon day caps. `quote` names that
 * worst case, already at the batch rate, with the prices the hold is checked at
 * (`priceFor` inside it), or null to hold nothing. Throws the refusal a paid call
 * would get. The run keeps the amount held until `end`: a job that was sent
 * counts as spent in this run, since its answers come back in a later one.
 */
export function holdBatchSpend(call: TrackedCall, quote: () => number | null): Promise<BatchHold | null> {
  refuseInTransaction(call);
  return withLedgerTerms(call, async () => {
    const worst = quote();
    if (worst === null) return null;
    const hold = await holdLocally(call, worst, BATCH_HOLD_TTL_MS);
    return { id: hold.id, day: hold.day, end: (sentUsd) => settleRuns(hold.run, sentUsd) };
  });
}

/**
 * Book a picked-up batch job: one ledger row at `actualUsd` (the batch rate)
 * with its summed usage, settling the job's hold, inside the caller's
 * transaction `tx` (a failure throws, so the caller retries the whole pickup).
 * The row counts on the day the hold was taken (`heldAt`), where the hold it
 * replaces was counted, so a later day's cap never pays for it. An actual
 * above the hold books the excess as overrun and pauses the path, as a paid
 * call does. With `open.usd` (some of the cost is unknown) the known part is
 * booked and only that much of the hold stays: the most the records of unknown
 * cost can come to. The row says two things apart from each other: that nobody
 * can price the job (`actualUsd` null), and that answers are missing or came
 * without their counts (`open.uncounted`). It keeps the phase the job was sent in.
 */
export async function settleBatchSpend(
  tx: Engine,
  call: TrackedCall,
  reservationId: string | null,
  heldUsd: number,
  heldAt: Date,
  usage: ReportedUsage | undefined,
  actualUsd: number | null,
  open: { usd: number | null; uncounted: boolean; phase: string | null } = { usd: null, uncounted: false, phase: null },
): Promise<void> {
  const role = walletTags().role;
  const overrun = role !== null && actualUsd !== null ? overrunUsdOf(actualUsd, heldUsd) : 0;
  const entry = {
    ...spendEntry(call, actualUsd, usage, { outcome: "ok", latencyMs: null }),
    ...(overrun > 0 ? { overrunUsd: overrun } : {}),
    ...(open.phase !== null ? { phase: open.phase } : {}),
    costIncomplete: open.uncounted,
    at: heldAt,
  };
  if (actualUsd !== null && overrun > 0) {
    // In the pickup's own transaction: a second connection may not be free, and the two belong together.
    const path = currentWalletPath()!.role;
    const reason = `overrun: batch '${call.operation}' on ${call.model} settled at $${actualUsd.toFixed(6)} against a hold of $${heldUsd.toFixed(6)}`;
    await insertPause(tx, path, { reason, model: call.model, heldUsd, actualUsd });
    console.warn(`[memrain] spend path '${path}' paused: ${reason}`);
  }
  if (open.usd !== null) {
    await logSpend(tx, entry);
    await tx.query(
      `UPDATE mcp_spend_reservations SET estimated_cents = LEAST(estimated_cents, $2)
        WHERE reservation_id = $1 AND status = 'pending'`,
      [reservationId, usdToCents(open.usd)],
    );
    return;
  }
  // The caller claimed the job, so a hold that is gone (settled by hand, or none) still leaves the charge to write.
  if (reservationId === null || !(await logSpend(tx, entry, { holdId: reservationId, actualUsd }))) {
    await logSpend(tx, entry);
  }
}

/** Book a refused call as a $0 `refused` row, best-effort: the refusal is
 *  attributable, and a failed write never replaces the refusal itself. */
async function bookRefusal(call: TrackedCall): Promise<void> {
  const engine = currentLedger();
  if (!engine) return;
  try {
    await logSpend(engine, spendEntry(call, 0, undefined, { outcome: "refused", latencyMs: null }));
  } catch (err) {
    console.warn(
      `[memrain] spend ledger write failed for refused '${call.operation}': ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

/** The ledger row for one call, attributed to the client and tags in scope. */
function spendEntry(
  call: TrackedCall,
  cost: number | null,
  usage: ReportedUsage | undefined,
  end: { outcome: SpendOutcome; latencyMs: number | null },
): SpendLogInput {
  const tags = currentSpendTags();
  return {
    operation: call.operation,
    costUsd: cost,
    ...(usage ? { usage } : {}),
    provider: call.provider ?? DEFAULT_SPEND_PROVIDER,
    model: call.model,
    clientId: currentSpendClient(),
    phase: tags.phase ?? null,
    jobId: tags.jobId ?? null,
    outcome: end.outcome,
    latencyMs: end.latencyMs,
    ...walletTags(),
  };
}

/**
 * Append one call to the durable ledger. Every failure is logged and swallowed:
 * accounting must never break a paid path, the same contract search telemetry
 * already keeps.
 *
 * A wallet-path call whose actual came out above its hold books the full
 * actual, names the excess as `overrun` and pauses its path. With `keepHold` (the call may have billed without reporting) the row is
 * written and the hold stays pending, still counting the call's worst case.
 */
async function bookSpend(
  call: TrackedCall,
  usage: ReportedUsage | undefined,
  hold: CallHold,
  keepHold: boolean,
  end: { outcome: SpendOutcome; latencyMs: number | null },
): Promise<void> {
  const engine = currentLedger();
  const priced = priceFor(call.model) !== null;
  if (!priced && !_unpricedWarned.has(call.model)) {
    _unpricedWarned.add(call.model);
    console.warn(
      `[memrain] spend ledger: no pricing for model '${call.model}' — its calls ` +
        `book an unknown (NULL) cost until MODEL_PRICING/EMBEDDING_PRICING learns it`,
    );
  }
  // Nothing reported books $0: nothing was billed, or the kept hold counts it. An unpriced model's cost is unknown.
  const cost = !usage ? 0 : priced ? reportedCostUsd(call.model, usage) : null;
  const role = walletTags().role;
  const overrun = role !== null && cost !== null ? overrunUsdOf(cost, hold.usd) : 0;
  const entry = { ...spendEntry(call, cost, usage, end), ...(overrun > 0 ? { overrunUsd: overrun } : {}) };
  if (overrun > 0) {
    const reason = `'${call.operation}' on ${call.model} reported $${(cost ?? 0).toFixed(6)} against a hold of $${hold.usd.toFixed(6)}`;
    await pausePath(engine, currentWalletPath()!.role, `overrun: ${reason}`, call.model, hold.usd, cost ?? 0);
  }
  if (!engine) return;
  try {
    // If this fails the hold stays pending and keeps counting its worst case.
    if (!(await logSpend(engine, entry, keepHold ? undefined : { holdId: hold.id, actualUsd: cost }))) {
      throw new Error("its hold is settled already");
    }
  } catch (err) {
    console.warn(
      `[memrain] spend ledger write failed for '${call.operation}': ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}

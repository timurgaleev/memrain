/**
 * Price overrides without a release: `MEMRAIN_PRICING_OVERRIDES` holds a JSON
 * object of per-1M-token USD rates keyed by a lowercase model-id substring,
 * consulted before the shipped tables in budget.ts (first key that matches
 * wins, in the order written):
 *
 *   {"sonnet-5": {"input": 2.2, "output": 11},
 *    "haiku-5": {"input": 0.11, "output": 0.55,
 *                "long": {"threshold": 100000, "input": 0.55, "output": 2.75}}}
 *
 * `long` is the long-prompt tier: a request whose prompt has more than
 * `threshold` input tokens pays these rates on all of it. Like every setting
 * it is read from the environment, where a stored runtime_config row lands at
 * the next start, so a new or repriced model needs a config change, not a
 * release. No module imports here, so the config schema can validate with it.
 */

export interface LongPromptTier {
  /** A prompt of MORE than this many input tokens pays the tier. */
  thresholdTokens: number;
  inputPer1M: number;
  outputPer1M: number;
}

export interface ModelPricing {
  /** USD per 1,000,000 input tokens. */
  inputPer1M: number;
  /** USD per 1,000,000 output tokens. */
  outputPer1M: number;
  /** Higher rates for a prompt above a size; absent when the model has one flat rate. */
  longPrompt?: LongPromptTier;
}

export type PricingRow = { match: string; price: ModelPricing };

export const PRICING_OVERRIDES_ENV = "MEMRAIN_PRICING_OVERRIDES";

/** Largest rate accepted, USD per 1M tokens: a typo of a few orders of magnitude is refused, not booked. */
const MAX_RATE_PER_1M = 1_000;
const MATCH_RE = /^[a-z0-9][a-z0-9._:-]{1,99}$/;

function rate(v: unknown, what: string): number {
  // Above 0: a zero rate would let a paid model spend under every cap without counting.
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || v > MAX_RATE_PER_1M) {
    throw new Error(`${what} must be a number above 0 and at most ${MAX_RATE_PER_1M} (USD per 1M tokens)`);
  }
  return v;
}

/** Parse the setting's value; throws with the first problem. Empty means no overrides. */
export function parsePricingOverrides(raw: string): PricingRow[] {
  if (raw.trim() === "") return [];
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new Error("is not JSON: write an object such as {\"sonnet-5\": {\"input\": 2.2, \"output\": 11}}");
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) throw new Error("must be a JSON object keyed by model-id substring");
  const rows: PricingRow[] = [];
  for (const [match, v] of Object.entries(obj as Record<string, unknown>)) {
    if (!MATCH_RE.test(match)) throw new Error(`key '${match.slice(0, 40)}' must be a lowercase model-id substring (2-100 of a-z 0-9 . _ : -)`);
    if (v === null || typeof v !== "object" || Array.isArray(v)) throw new Error(`'${match}' must be an object with input and output`);
    const e = v as Record<string, unknown>;
    const extra = Object.keys(e).filter((k) => k !== "input" && k !== "output" && k !== "long");
    if (extra.length > 0) throw new Error(`'${match}' has unknown field '${extra[0]}'`);
    const price: ModelPricing = { inputPer1M: rate(e.input, `'${match}'.input`), outputPer1M: rate(e.output, `'${match}'.output`) };
    if (e.long !== undefined) {
      const l = e.long as Record<string, unknown> | null;
      if (l === null || typeof l !== "object" || Array.isArray(l)) throw new Error(`'${match}'.long must be an object`);
      const t = l.threshold;
      if (typeof t !== "number" || !Number.isSafeInteger(t) || t < 1) throw new Error(`'${match}'.long.threshold must be a whole number of tokens above 0`);
      price.longPrompt = {
        thresholdTokens: t,
        inputPer1M: rate(l.input, `'${match}'.long.input`),
        outputPer1M: rate(l.output, `'${match}'.long.output`),
      };
    }
    rows.push({ match, price });
  }
  return rows;
}

let _cached: { raw: string; rows: PricingRow[] } | null = null;
const _warned = new Set<string>();

/**
 * The overrides in force. A value that does not parse is ignored as a whole
 * (the shipped tables price, a model they lack stays unpriced and refused)
 * and warned about once per value.
 */
export function pricingOverrides(env: NodeJS.ProcessEnv = process.env): PricingRow[] {
  const raw = env[PRICING_OVERRIDES_ENV] ?? "";
  if (_cached && _cached.raw === raw) return _cached.rows;
  let rows: PricingRow[] = [];
  try {
    rows = parsePricingOverrides(raw);
  } catch (err) {
    if (!_warned.has(raw)) {
      _warned.add(raw);
      console.warn(`[memrain] ${PRICING_OVERRIDES_ENV} ${err instanceof Error ? err.message : String(err)}; the shipped price table applies`);
    }
  }
  _cached = { raw, rows };
  return rows;
}

/** The rates a request with `promptTokens` input tokens pays: the long tier above its threshold. */
export function ratesAt(price: ModelPricing, promptTokens: number | undefined): { inputPer1M: number; outputPer1M: number } {
  const t = price.longPrompt;
  if (t && promptTokens !== undefined && Number.isFinite(promptTokens) && promptTokens > t.thresholdTokens) {
    return { inputPer1M: t.inputPer1M, outputPer1M: t.outputPer1M };
  }
  return { inputPer1M: price.inputPer1M, outputPer1M: price.outputPer1M };
}

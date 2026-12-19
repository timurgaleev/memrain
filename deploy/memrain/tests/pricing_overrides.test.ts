/**
 * Price math: the long-prompt tier (a prompt above its threshold pays the
 * higher rates on all of it) and MEMRAIN_PRICING_OVERRIDES, read at run time
 * and checked when stored.
 * Value: protects=the caps count a long prompt at what it bills, and a new or repriced model needs no release;
 * fails_when=a 100k+ prompt is priced at the base rate, the hold for it is, an override is ignored or beats nothing,
 * or a bad override is stored; why_new=new tier and setting; seam=process.env
 */
import { afterEach, describe, expect, it } from "bun:test";
import { costUsd, priceFor, reportedCostUsd, worstCaseUsd } from "../src/core/budget.ts";
import { parsePricingOverrides } from "../src/core/pricing-overrides.ts";
import { validateConfigValue } from "../src/core/runtime-config-schema.ts";

const HAIKU5 = "eu.anthropic.claude-haiku-5-5";
afterEach(() => { delete process.env.MEMRAIN_PRICING_OVERRIDES; });

describe("long-prompt tier", () => {
  it("prices a prompt above 100,000 tokens at the long rates, at and below it at the base", () => {
    const base = costUsd(HAIKU5, { inputTokens: 100_000, outputTokens: 1_000 });
    expect(base).toBeCloseTo(100_000 * 0.11 / 1e6 + 1_000 * 0.55 / 1e6, 12);
    const long = costUsd(HAIKU5, { inputTokens: 100_001, outputTokens: 1_000 });
    expect(long).toBeCloseTo(100_001 * 0.55 / 1e6 + 1_000 * 2.75 / 1e6, 12);
    // Cache tokens are part of the prompt: 60k plain + 50k cache reads is a long prompt.
    const cached = reportedCostUsd(HAIKU5, { inputTokens: 60_000, outputTokens: 0, cacheReadInputTokens: 50_000 });
    expect(cached).toBeCloseTo((60_000 + 5_000) * 0.55 / 1e6, 12);
  });
  it("holds a long call at the long rate", () => {
    const w = worstCaseUsd({ operation: "t", model: HAIKU5, worstCase: { input: "x".repeat(120_000), maxOutputTokens: 100 } })!;
    expect(w).toBeCloseTo((120_000 + 64) * 0.55 / 1e6 + 100 * 2.75 / 1e6, 12);
  });
});

describe("MEMRAIN_PRICING_OVERRIDES", () => {
  it("wins over the table, in the order written, at run time", () => {
    expect(priceFor("eu.anthropic.claude-sonnet-9-9")).not.toBeNull(); // the family row
    expect(priceFor("eu.example.new-model-1")).toBeNull();
    process.env.MEMRAIN_PRICING_OVERRIDES = JSON.stringify({
      "new-model": { input: 1, output: 2 },
      "sonnet-9": { input: 3, output: 4, long: { threshold: 10, input: 6, output: 8 } },
    });
    expect(priceFor("eu.example.new-model-1")).toEqual({ inputPer1M: 1, outputPer1M: 2 });
    expect(costUsd("eu.anthropic.claude-sonnet-9-9", { inputTokens: 11, outputTokens: 1 })).toBeCloseTo((11 * 6 + 8) / 1e6, 12);
  });
  it("is refused when stored wrong, and ignored on the host when set wrong", () => {
    expect(validateConfigValue("MEMRAIN_PRICING_OVERRIDES", "{\"sonnet-5\":{\"input\":2.2,\"output\":11}}").ok).toBe(true);
    for (const bad of ["nope", "[]", "{\"Sonnet\":{\"input\":1,\"output\":1}}", "{\"x1\":{\"input\":-1,\"output\":1}}", "{\"x1\":{\"input\":0,\"output\":0}}", "{\"x1\":{\"input\":1,\"output\":1,\"long\":{\"threshold\":5,\"input\":0,\"output\":1}}}",
      "{\"x1\":{\"input\":1}}", "{\"x1\":{\"input\":1,\"output\":1,\"extra\":2}}", "{\"x1\":{\"input\":1,\"output\":5000}}",
      "{\"x1\":{\"input\":1,\"output\":1,\"long\":{\"threshold\":0,\"input\":1,\"output\":1}}}"]) {
      expect(validateConfigValue("MEMRAIN_PRICING_OVERRIDES", bad).ok).toBe(false);
      expect(() => parsePricingOverrides(bad)).toThrow();
    }
    process.env.MEMRAIN_PRICING_OVERRIDES = "{broken";
    expect(priceFor(HAIKU5)).toEqual(expect.objectContaining({ inputPer1M: 0.11, outputPer1M: 0.55 }));
  });
});

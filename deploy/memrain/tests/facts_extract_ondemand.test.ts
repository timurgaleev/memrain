/**
 * On-demand fact extraction preview (backing the extract_facts MCP tool):
 * returns facts WITHOUT persisting, default-OFF, budget-guarded. Stubbed model,
 * no Bedrock.
 */
import { describe, expect, it } from "bun:test";
import { extractFactsOnDemand } from "../src/core/facts-extract.ts";
import { callSonnet, type SonnetFn } from "../src/core/llm/sonnet.ts";
import { brainDaySpendUsd, setSpendLedgerEngine } from "../src/core/budget.ts";
import { putPage } from "../src/core/pages.ts";
import { Storage } from "../src/core/storage.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const stub: SonnetFn = async (input) => {
  const m = input.user.match(/<turn>\s*([^:]+):/);
  const speaker = (m?.[1] ?? "someone").trim();
  return {
    text: JSON.stringify({
      facts: [
        { fact: `${speaker} likes tea`, kind: "preference", entity: speaker, confidence: 0.9, notability: "medium" },
      ],
    }),
    modelId: "eu.anthropic.claude-sonnet-4-6-v1:0",
    usage: { inputTokens: 100, outputTokens: 50 },
  };
};

describe("extractFactsOnDemand", () => {
  it("extracts facts from text via an injected model and reports spend", async () => {
    const r = await extractFactsOnDemand("Alice: I really enjoy a cup of tea", {
      sonnetFn: stub,
      maxBudgetUsd: 1.0,
    });
    expect(r.enabled).toBe(true);
    expect(r.facts.length).toBe(1);
    expect(r.facts[0]?.fact).toBe("Alice likes tea");
    expect(r.spentUsd).toBeGreaterThan(0);
    expect(r.skipped).toBeUndefined();
  });

  it("is default-OFF without the env gate and no injected model", async () => {
    const r = await extractFactsOnDemand("Alice: I like tea");
    expect(r.enabled).toBe(false);
    expect(r.facts).toEqual([]);
    expect(r.skipped).toBe("extraction_disabled");
  });

  it("returns empty (not error) for blank text", async () => {
    const r = await extractFactsOnDemand("   ", { sonnetFn: stub });
    expect(r.enabled).toBe(true);
    expect(r.facts).toEqual([]);
    expect(r.skipped).toBe("empty_text");
  });

  it("stops before spending when the budget is too small", async () => {
    const r = await extractFactsOnDemand("Alice: I like tea", {
      sonnetFn: stub,
      maxBudgetUsd: 0.0005, // below the worst-case per-call ceiling
    });
    expect(r.enabled).toBe(true);
    expect(r.facts).toEqual([]);
    expect(r.spentUsd).toBe(0);
    expect(r.skipped).toBe("budget_exhausted");
  });

  // Value: protects=the caller is told what was paid; fails_when=a cut-off answer whose longer retry fails, or the slot
  // tagging after a save, is left out of spentUsd; why_new=the stubs above never fail after a paid answer; seam=none
  it("reports what was paid when a retry fails, and what tagging the saved facts cost", async () => {
    const dir = mkdtempSync(join(tmpdir(), "memrain-ondemand-"));
    const storage = new Storage({ dbPath: join(dir, "db") });
    await storage.init();
    setSpendLedgerEngine(storage.engine());
    try {
      const modelId = "eu.anthropic.claude-haiku-4-5";
      let sends = 0;
      const client = { send: async () => {
        if (++sends > 1) throw Object.assign(new Error("too long"), { name: "ValidationException", $metadata: { httpStatusCode: 400 } });
        return { usage: { inputTokens: 1100, outputTokens: 4000 }, stopReason: "max_tokens" };
      } } as never;
      const cut = await extractFactsOnDemand("Alice: I like tea", { modelId, maxBudgetUsd: 0.1, sonnetFn: (i) => callSonnet(i, { modelId, client }) });
      expect(cut).toMatchObject({ facts: [], skipped: "model_error" });
      expect(sends).toBeGreaterThan(1);
      expect(cut.spentUsd).toBeCloseTo((1100 * 1 + 4000 * 5) / 1e6, 9);
      expect(await brainDaySpendUsd(storage.engine())).toBeCloseTo(cut.spentUsd, 6);

      // One call for the facts, one for the slot of the event about a person the brain knows.
      await putPage(storage, { slug: "people/alice-example", type: "person", title: "Alice Example" });
      const texts = [
        JSON.stringify({ facts: [{ fact: "Alice Example moved to Lisbon.", kind: "event", entity: "people/alice-example", confidence: 0.9, notability: "high" }] }),
        JSON.stringify({ slots: [] }),
      ];
      let calls = 0;
      const saved = await extractFactsOnDemand("Alice Example: I moved to Lisbon", {
        modelId, maxBudgetUsd: 1, persist: true, storage,
        sonnetFn: async () => ({ text: texts[calls++]!, modelId, usage: { inputTokens: 100, outputTokens: 50 } }),
      });
      expect(calls).toBe(2);
      expect(saved.spentUsd).toBeCloseTo(2 * (100 * 1 + 50 * 5) / 1e6, 9);
    } finally {
      setSpendLedgerEngine(null);
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

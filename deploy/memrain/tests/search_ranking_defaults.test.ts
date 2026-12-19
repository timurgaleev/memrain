/**
 * The ranking behaviours that are always on: exact lookup promotes only a page
 * the whole query names, the keyword arm fuses at half weight when it cannot
 * separate its top two pages (and at full weight when it can), and the
 * compiled-truth mirror is boosted x2 at low detail only.
 * Value: protects=default ranking stays as measured; fails_when=exact lookup reorders a query that names no page,
 * the keyword-confidence downweight stops reaching fusion or touches a decisive arm, or the truth boost leaks
 * outside low detail; why_new=coverage the per-flag tests carried before the flags were removed; seam=module spies
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as arm from "../src/core/search/arm-confidence.ts";
import * as fusion from "../src/core/search/page-fusion.ts";
import * as exact from "../src/core/search/exact-lookup.ts";
import { compiledTruthBoost } from "../src/core/search/stages/pipeline.ts";
import { FIXED_NOW, openRankFixture, runSearch, type RankFixture } from "./rank-flags-fixture.ts";

let fx: RankFixture;
beforeAll(async () => {
  setSystemTime(FIXED_NOW);
  fx = await openRankFixture();
});
afterAll(async () => {
  setSystemTime();
  await fx.close();
});

const weights = (spy: ReturnType<typeof spyOn>) => (spy.mock.calls[0]![1] as { weights: number[] }).weights;

describe("ranking defaults in hybridSearch", () => {
  const spies: Array<{ mockRestore: () => void }> = [];
  afterEach(() => {
    for (const s of spies.splice(0)) s.mockRestore();
  });

  it("exact lookup leaves the order alone for a query that names no page", async () => {
    const promote = spyOn(exact, "promoteExactLookup");
    spies.push(promote);
    const { hits } = await runSearch(fx.storage, "quandalore onboarding");
    expect(promote).toHaveBeenCalledTimes(1);
    const ids = (list: unknown) => (list as ReadonlyArray<{ chunkId: string }>).map((h) => h.chunkId);
    expect(ids(promote.mock.results[0]!.value)).toEqual(ids(promote.mock.calls[0]![0]));
    expect(hits[0]!.chunkId).not.toBe("quand_c0");
  });

  it("a tied keyword arm fuses at half weight; a decisive one keeps its full weight", async () => {
    const down = spyOn(arm, "downweightKeywordArm");
    const fuse = spyOn(fusion, "fuseByPage");
    spies.push(down, fuse);

    // "vehicle repair": two keyword rows tied, a vector winner neither names.
    await runSearch(fx.storage, "vehicle repair");
    expect(down.mock.results[0]!.value).toBe(true);
    const tied = weights(fuse)[1]!;
    down.mockClear();
    fuse.mockClear();
    down.mockReturnValueOnce(false);
    await runSearch(fx.storage, "vehicle repair");
    expect(tied).toBeCloseTo(weights(fuse)[1]! * arm.KEYWORD_WEAK_WEIGHT, 10);

    // "zephyr rollout": one page clearly leads the keyword arm.
    down.mockClear();
    fuse.mockClear();
    await runSearch(fx.storage, "zephyr rollout");
    expect(down.mock.results[0]!.value).toBe(false);
    const decisive = weights(fuse);
    down.mockClear();
    fuse.mockClear();
    down.mockReturnValueOnce(false);
    await runSearch(fx.storage, "zephyr rollout");
    expect(decisive).toEqual(weights(fuse));
  });
});

describe("compiledTruthBoost", () => {
  it("is x2 at low detail and 1 otherwise", () => {
    expect(compiledTruthBoost("low")).toBe(2);
    expect(compiledTruthBoost(undefined)).toBe(1);
    expect(compiledTruthBoost("medium")).toBe(1);
    expect(compiledTruthBoost("high")).toBe(1);
  });
});

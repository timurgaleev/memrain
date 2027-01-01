/**
 * The overnight steps join a tick ONLY in quiet hours, each when its own switch
 * is on. Pure phase-array logic — no Bedrock call.
 */
import { describe, expect, it } from "bun:test";
import { selectTickPhases, capEnv } from "../src/recipes/cycle.ts";
import { deepSynthEnabled, enabledSynthesisPhases, SYNTHESIS_PHASES } from "../src/core/cycle/index.ts";

const NONE = new Set<string>();

describe("selectTickPhases — synthesis gating", () => {
  it("flag OFF → never appends synthesis phases (quiet or not)", () => {
    for (const inQuiet of [true, false]) {
      const phases = selectTickPhases({ inQuiet, synthPhases: [], skipPhases: NONE });
      for (const s of SYNTHESIS_PHASES) expect(phases).not.toContain(s);
    }
  });

  it("steps ON + quiet → appends them all", () => {
    const phases = selectTickPhases({ inQuiet: true, synthPhases: SYNTHESIS_PHASES, skipPhases: NONE });
    for (const s of SYNTHESIS_PHASES) expect(phases).toContain(s);
  });

  it("flag ON + NON-quiet → no synthesis (synthesis is quiet-hours-only)", () => {
    const phases = selectTickPhases({ inQuiet: false, synthPhases: SYNTHESIS_PHASES, skipPhases: NONE });
    for (const s of SYNTHESIS_PHASES) expect(phases).not.toContain(s);
  });

  it("skipPhases still drops a synthesis phase when flag ON", () => {
    const phases = selectTickPhases({
      inQuiet: true,
      synthPhases: SYNTHESIS_PHASES,
      skipPhases: new Set(["synthesize-concepts"]),
    });
    expect(phases).not.toContain("synthesize-concepts");
    expect(phases).toContain("extract-atoms"); // the others still run
  });
});

describe("enabledSynthesisPhases", () => {
  it("starts a step by its own switch alone", () => {
    const night = (env: Record<string, string>) =>
      selectTickPhases({ inQuiet: true, synthPhases: enabledSynthesisPhases(env), skipPhases: NONE })
        .filter((p) => SYNTHESIS_PHASES.includes(p));
    expect(night({ MEMRAIN_REFLECTIONS: "1" })).toEqual(["reflections"]);
    expect(night({
      MEMRAIN_PATTERNS: "1", MEMRAIN_ENRICH_THIN: "1", MEMRAIN_AUTO_THINK: "1", MEMRAIN_DRIFT: "true",
      MEMRAIN_PEOPLE_SYNTH: "1", MEMRAIN_EDGE_CONTRADICTIONS: "1", MEMRAIN_PROBE_CONTRADICTIONS: "1",
    })).toEqual(["probe-contradictions", "edge-contradictions", "synthesize-people", "patterns", "enrich-thin", "auto-think", "drift"]);
    expect(night({})).toEqual([]);
  });

  it("topics and opinions start without the steps that have their own switch", () => {
    expect(enabledSynthesisPhases({ MEMRAIN_DREAM_SYNTHESIS: "1", MEMRAIN_REFLECTIONS: "0" }))
      .toEqual(["extract-atoms", "synthesize-concepts", "propose-takes", "grade-takes", "calibration-profile"]);
  });
});

// Value: protects=one switch stops the night and an update starts nothing; fails_when=the main switch leaves a step
// running, starts one by itself, or stops a feature with a card of its own.
describe("the main switch of the night", () => {
  const parts = {
    MEMRAIN_DREAM_SYNTHESIS: "1", MEMRAIN_DEEP_SYNTH: "1", MEMRAIN_PROBE_CONTRADICTIONS: "1", MEMRAIN_REFLECTIONS: "1",
    MEMRAIN_PATTERNS: "1", MEMRAIN_ENRICH_THIN: "1", MEMRAIN_AUTO_THINK: "1", MEMRAIN_DRIFT: "1",
  };
  const own = { MEMRAIN_PEOPLE_SYNTH: "1", MEMRAIN_EDGE_CONTRADICTIONS: "1" };
  it("off stops every part and nothing with its own card; on gives back what was chosen", () => {
    expect(enabledSynthesisPhases({ ...parts, ...own, MEMRAIN_OVERNIGHT: "0" })).toEqual(["edge-contradictions", "synthesize-people"]);
    expect(deepSynthEnabled({ ...parts, MEMRAIN_OVERNIGHT: "0" })).toBe(false);
    expect(enabledSynthesisPhases({ ...parts, MEMRAIN_OVERNIGHT: "1" })).toEqual(enabledSynthesisPhases(parts));
    expect(deepSynthEnabled({ ...parts, MEMRAIN_OVERNIGHT: "1" })).toBe(true);
  });
  it("starts nothing by itself", () => {
    expect([enabledSynthesisPhases({ MEMRAIN_OVERNIGHT: "1" }), deepSynthEnabled({ MEMRAIN_OVERNIGHT: "1" })]).toEqual([[], false]);
  });
});

describe("capEnv", () => {
  it("parses a positive integer", () => {
    expect(capEnv("40", 25)).toBe(40);
  });
  it("falls back on blank / garbage / non-positive", () => {
    expect(capEnv(undefined, 25)).toBe(25);
    expect(capEnv("", 25)).toBe(25);
    expect(capEnv("abc", 25)).toBe(25);
    expect(capEnv("0", 25)).toBe(25);
    expect(capEnv("-3", 25)).toBe(25);
  });
});

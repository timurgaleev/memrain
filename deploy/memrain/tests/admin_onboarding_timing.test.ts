/**
 * The owner checklist remembers when it was first read and when each step was
 * first seen done (config rows, timestamps only), and reports the setup time
 * once all six are done, never a made-up one for a brain set up before.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { OWNER_STEPS, recordOnboardingTiming, type OnboardingSteps, type OwnerStep } from "../src/core/admin-onboarding.ts";

let tmp: string;
let storage: Storage;
beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-onboarding-timing-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});
afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

function steps(done: OwnerStep[]): OnboardingSteps {
  const on = (s: OwnerStep) => done.includes(s);
  return {
    credential: { done: true },
    agent_connected: { done: on("agent_connected"), last_seen: null },
    first_page: { done: false, pages: 0 },
    first_search: { done: false, source: null },
    spend_limit: { done: on("spend_limit") },
    source: { done: on("source"), accounts: on("source") ? 1 : 0 },
    ask: { done: on("ask") },
    alerts: { done: on("alerts") },
    passkeys: { done: on("passkeys"), count: on("passkeys") ? 2 : 1 },
  };
}
const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 9, min));

describe("recordOnboardingTiming", () => {
  it("keeps each step's first done time and reports the minutes once all six are done", async () => {
    const e = storage.engine();
    let t = await recordOnboardingTiming(e, steps([]), at(0));
    expect(t).toEqual({ started_at: at(0).toISOString(), first_done: {}, setup_minutes: null });
    await recordOnboardingTiming(e, steps(["spend_limit", "source"]), at(4));
    // A step undone later keeps its first time; one done again does not move it.
    t = await recordOnboardingTiming(e, steps(["source", "ask"]), at(9));
    expect(t.first_done).toEqual({ spend_limit: at(4).toISOString(), source: at(4).toISOString(), ask: at(9).toISOString() });
    expect(t.setup_minutes).toBeNull();
    t = await recordOnboardingTiming(e, steps([...OWNER_STEPS]), at(23));
    expect(t.setup_minutes).toBe(23);
    expect((await recordOnboardingTiming(e, steps([...OWNER_STEPS]), at(50))).setup_minutes).toBe(23);
    // Only step names and times are stored.
    const rows = await e.query<{ key: string; value: string }>(`SELECT key, value FROM config WHERE key LIKE 'onboarding.%' ORDER BY key`);
    expect(rows.rows.length).toBe(7);
    for (const r of rows.rows) expect(Number.isNaN(Date.parse(r.value))).toBe(false);
  });

  it("reports no setup time for a brain already set up at the first read", async () => {
    const t = await recordOnboardingTiming(storage.engine(), steps([...OWNER_STEPS]), at(0));
    expect(Object.keys(t.first_done).length).toBe(6);
    expect(t.setup_minutes).toBeNull();
  });

  it("reports no setup time when part of setup was done before the first read", async () => {
    const e = storage.engine();
    await recordOnboardingTiming(e, steps(["spend_limit", "source", "ask", "alerts", "passkeys"]), at(0));
    const t = await recordOnboardingTiming(e, steps([...OWNER_STEPS]), at(30));
    expect(t.first_done.agent_connected).toBe(at(30).toISOString());
    expect(t.setup_minutes).toBeNull();
  });
});

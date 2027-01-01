/**
 * The update that gave each overnight step its own switch (core/night-at-update.ts): a step that
 * could not run before, because the old switch over all of them was off, does not start by itself.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deepSynthEnabled, enabledSynthesisPhases } from "../src/core/cycle/index.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { keepNightAsBeforeUpdate, nightNeedsNoUpdate } from "../src/core/night-at-update.ts";
import { bootBookkeeping, markGoodBoot } from "../src/core/settings-boot.ts";
import { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);

const STEPS = { MEMRAIN_REFLECTIONS: "1", MEMRAIN_PATTERNS: "1", MEMRAIN_DEEP_SYNTH: "1", MEMRAIN_PROBE_CONTRADICTIONS: "1" };
let tmp: string;
let storage: Storage;
let engine: Engine;
beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-night-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  engine = storage.engine();
  // As a brain from before the update is: nothing says it was looked at.
  await engine.query(`DELETE FROM config WHERE key LIKE 'overnight.%'`);
});
afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const save = async (rows: Record<string, string>) => {
  for (const [k, v] of Object.entries(rows)) await engine.query(`INSERT INTO runtime_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [k, v]);
};
/** What a start runs with: the server environment over the stored settings. */
async function start(server: Record<string, string> = {}): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...server };
  await keepNightAsBeforeUpdate(engine, env);
  const rows = env.MEMRAIN_NO_DB_CONFIG === "1" ? [] : (await engine.query<{ key: string; value: string }>(`SELECT key, value FROM runtime_config`)).rows;
  return { ...Object.fromEntries(rows.map((r) => [r.key, r.value])), ...env };
}

describe("the first start after the update", () => {
  it("starts no step that the old switch kept out, and leaves each step's own choice", async () => {
    await save({ MEMRAIN_DREAM_SYNTHESIS: "0", ...STEPS, MEMRAIN_EDGE_CONTRADICTIONS: "1" });
    const env = await start({ MEMRAIN_PEOPLE_SYNTH: "1" });
    expect(enabledSynthesisPhases(env)).toEqual([]);
    expect(deepSynthEnabled(env)).toBe(false);
    expect(env).toMatchObject({ MEMRAIN_OVERNIGHT: "0", MEMRAIN_EDGE_CONTRADICTIONS: "0", MEMRAIN_PEOPLE_SYNTH: "0", ...STEPS });
    // The next start holds the same, and the step the server sets comes free once it is taken out there.
    expect(enabledSynthesisPhases(await start({ MEMRAIN_PEOPLE_SYNTH: "1" }))).toEqual([]);
    await start();
    expect(enabledSynthesisPhases(await start({ MEMRAIN_PEOPLE_SYNTH: "1" }))).toEqual(["synthesize-people"]);
  });

  it("does the same where the old switch was never set, and not again after a person switched the night on", async () => {
    await save(STEPS);
    expect((await start()).MEMRAIN_OVERNIGHT).toBe("0");
    await save({ MEMRAIN_OVERNIGHT: "1" });
    expect(enabledSynthesisPhases(await start())).toEqual(["probe-contradictions", "reflections", "patterns"]);
  });

  it("changes nothing where the old switch was on, in the settings or in the server environment", async () => {
    await save({ MEMRAIN_DREAM_SYNTHESIS: "1", ...STEPS, MEMRAIN_EDGE_CONTRADICTIONS: "1" });
    const env = await start();
    expect(env.MEMRAIN_OVERNIGHT).toBeUndefined();
    expect(enabledSynthesisPhases(env)).toEqual(expect.arrayContaining(["extract-atoms", "probe-contradictions", "edge-contradictions", "reflections", "patterns"]));
    expect(deepSynthEnabled(env)).toBe(true);
    await engine.query(`DELETE FROM config WHERE key LIKE 'overnight.%'`);
    await save({ MEMRAIN_DREAM_SYNTHESIS: "0" });
    expect((await start({ MEMRAIN_DREAM_SYNTHESIS: "1" })).MEMRAIN_OVERNIGHT).toBeUndefined();
  });

  it("keeps them off in a later start that reads no stored settings, unless the server itself holds the old switch", async () => {
    const server = { MEMRAIN_REFLECTIONS: "1", MEMRAIN_PEOPLE_SYNTH: "1" };
    await start(server);
    expect(enabledSynthesisPhases(await start({ ...server, MEMRAIN_NO_DB_CONFIG: "1" }))).toEqual([]);
    await engine.query(`DELETE FROM config WHERE key LIKE 'overnight.%'`);
    expect(enabledSynthesisPhases(await start({ ...server, MEMRAIN_NO_DB_CONFIG: "1", MEMRAIN_DREAM_SYNTHESIS: "1" }))).toEqual(expect.arrayContaining(["reflections", "synthesize-people"]));
  });

  it("keeps a step off that both the server and the settings had on, once the server lets go of it", async () => {
    await save({ MEMRAIN_PEOPLE_SYNTH: "1" });
    expect(enabledSynthesisPhases(await start({ MEMRAIN_PEOPLE_SYNTH: "1" }))).toEqual([]);
    expect(enabledSynthesisPhases(await start())).toEqual([]);
    expect(enabledSynthesisPhases(await start())).toEqual([]);
    await save({ MEMRAIN_PEOPLE_SYNTH: "1" });
    expect(enabledSynthesisPhases(await start())).toEqual(["synthesize-people"]);
  });

  it("leaves a new brain alone", async () => {
    await nightNeedsNoUpdate(engine);
    expect((await start({ MEMRAIN_REFLECTIONS: "1" })).MEMRAIN_OVERNIGHT).toBeUndefined();
  });

  it("holds the steps off in a start that reads no stored settings", async () => {
    expect(enabledSynthesisPhases(await start({ MEMRAIN_NO_DB_CONFIG: "1", MEMRAIN_REFLECTIONS: "1", MEMRAIN_PEOPLE_SYNTH: "1" }))).toEqual([]);
    expect((await engine.query(`SELECT 1 FROM config WHERE key = 'overnight.kept_off_at_update'`)).rows).toEqual([]);
  });

  it("stays off in a safe start on settings saved before the update", async () => {
    await save({ MEMRAIN_DREAM_SYNTHESIS: "0", ...STEPS });
    await markGoodBoot(engine, await bootBookkeeping(engine, {}));
    await start();
    await bootBookkeeping(engine, {});
    await bootBookkeeping(engine, {});
    const safe = await bootBookkeeping(engine, {});
    expect(safe.safeMode).toBe(true);
    expect(enabledSynthesisPhases(Object.fromEntries(safe.rows!.map((r) => [r.key, r.value])))).toEqual([]);
  });
});

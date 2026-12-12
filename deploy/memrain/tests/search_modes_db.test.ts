/**
 * `memrain search modes` against a brain whose settings live in the database
 * (runtime_config). The view must open storage so the overlay applies stored
 * rows, then report each value with the origin the settings resolver gives it.
 *
 * Value: protects=search modes reports the mode the server runs when it is stored in the DB, with origin db;
 * fails_when=the command stops applying the runtime_config overlay or drops the origin; why_new=search_modes.test.ts
 * only covers env and defaults through the pure builder; seam=none (resolveSearchModes is what runSearchModes calls).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { legacyKey, setRuntimeConfig } from "../src/core/runtime-config.ts";
import { resolveSearchModes } from "../src/commands/search-modes.ts";

const dir = mkdtempSync(join(tmpdir(), "memrain-search-modes-db-"));
const dbPath = join(dir, "db");
const KEYS = ["SEARCH_MODE", "RERANK", "QUERY_CACHE"];

function clearEnv(): void {
  for (const k of KEYS) {
    delete process.env[`MEMRAIN_${k}`];
    delete process.env[legacyKey(`MEMRAIN_${k}`)];
  }
}

beforeAll(async () => {
  clearEnv();
  const seed = new Storage({ dbPath });
  await seed.init();
  await setRuntimeConfig(seed.engine(), "MEMRAIN_SEARCH_MODE", "balanced");
  // QUERY_CACHE is read live; title boost and near-dup are memoized per process.
  await setRuntimeConfig(seed.engine(), "MEMRAIN_QUERY_CACHE", "0");
  await seed.close();
});

afterEach(clearEnv);

afterAll(() => {
  clearEnv();
  rmSync(dir, { recursive: true, force: true });
});

type Knob = { value?: unknown; enabled?: boolean; origin?: string; decided_by?: string };

describe("search modes with settings stored in the database", () => {
  it("reports the stored mode with origin db, and the knobs it turns on", async () => {
    const m = await resolveSearchModes(new Storage({ dbPath }));
    expect(m.search_mode).toMatchObject({ value: "balanced", origin: "db", env: "MEMRAIN_SEARCH_MODE" });
    expect(m.knobs.query_cache as Knob).toMatchObject({ enabled: false, origin: "db" });
    // The balanced bundle turns rerank on; no per-knob setting exists.
    expect(m.knobs.rerank as Knob).toMatchObject({ enabled: true, origin: "default", decided_by: "search_mode" });
  });

  it("an environment value still wins over the stored row and says so", async () => {
    process.env["MEMRAIN_SEARCH_MODE"] = "tokenmax";
    process.env["MEMRAIN_RERANK"] = "0";
    const m = await resolveSearchModes(new Storage({ dbPath }));
    expect(m.search_mode).toMatchObject({ value: "tokenmax", origin: "env" });
    expect(m.knobs.rerank as Knob).toMatchObject({ enabled: false, origin: "env", decided_by: "MEMRAIN_RERANK" });
  });

  it("names a requested mode that falls back to the default", async () => {
    process.env["MEMRAIN_SEARCH_MODE"] = "fast";
    const m = await resolveSearchModes(new Storage({ dbPath }));
    expect(m.search_mode).toMatchObject({ value: "conservative", origin: "env", requested: "fast" });
  });
});

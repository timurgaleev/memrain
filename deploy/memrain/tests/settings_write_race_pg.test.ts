/**
 * Two admins saving the same setting at once against a real Postgres, where
 * two transactions do run concurrently (PGLite serializes them). Both start
 * from the same revision; exactly one write lands and the other gets a
 * conflict, for an update, for a create and for an unset. Skipped unless
 * MEMRAIN_TEST_POSTGRES_URL points at a scratch database with pgvector.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { PostgresEngine } from "../src/core/engine/postgres.ts";
import { Storage } from "../src/core/storage.ts";
import { writeSettings, type SettingChange } from "../src/core/settings-write.ts";
import { pgTestEngine } from "./helpers/pg-test-engine.ts";

const URL_ = process.env.MEMRAIN_TEST_POSTGRES_URL;
const KEY = "MEMRAIN_SEARCH_MODE";

describe.skipIf(!URL_)("settings writes race on Postgres", () => {
  let a: PostgresEngine;
  let b: PostgresEngine;

  beforeAll(async () => {
    a = pgTestEngine({ url: URL_! });
    b = pgTestEngine({ url: URL_! });
    await new Storage(a).init();
  });

  beforeEach(async () => {
    await a.query(`DELETE FROM runtime_config WHERE key IN ($1, 'MEMEX_SEARCH_MODE')`, [KEY]);
    await a.query(`DELETE FROM settings_audit WHERE key = $1`, [KEY]);
  });

  afterAll(async () => {
    await a.close();
    await b.close();
  });

  async function race(first: SettingChange, second: SettingChange) {
    const [x, y] = await Promise.all([
      writeSettings(a, [first], { via: "admin", who: "admin-a" }, { env: {} }),
      writeSettings(b, [second], { via: "admin", who: "admin-b" }, { env: {} }),
    ]);
    const audit = await a.query<{ n: string }>(`SELECT count(*)::text AS n FROM settings_audit WHERE key = $1`, [KEY]);
    return { oks: [x.ok, y.ok].sort(), loser: x.ok ? y : x, audited: Number(audit.rows[0]!.n) };
  }

  async function revision(): Promise<number> {
    const r = await a.query<{ revision: string }>(`SELECT revision::text AS revision FROM runtime_config WHERE key = $1`, [KEY]);
    return Number(r.rows[0]!.revision);
  }

  // Value: protects=no lost update between two admins; fails_when=the write stops being conditional
  // on the revision or the revision lock goes; why_new=new write path; seam=none
  for (let round = 0; round < 5; round++) {
    it(`two creates from no row: one wins (round ${round})`, async () => {
      const r = await race({ key: KEY, value: "balanced", expectedRevision: null }, { key: KEY, value: "aggressive", expectedRevision: null });
      expect(r.oks).toEqual([false, true]);
      expect(r.loser.results[0]).toMatchObject({ ok: false, error: "conflict" });
      expect(r.audited).toBe(1);
    });
  }

  it("two updates from the same revision: one wins", async () => {
    await writeSettings(a, [{ key: KEY, value: "conservative", expectedRevision: null }], { via: "admin", who: "seed" }, { env: {} });
    const rev = await revision();
    await a.query(`DELETE FROM settings_audit WHERE key = $1`, [KEY]);
    const r = await race({ key: KEY, value: "balanced", expectedRevision: rev }, { key: KEY, value: "aggressive", expectedRevision: rev });
    expect(r.oks).toEqual([false, true]);
    expect(r.audited).toBe(1);
  });

  it("an update and an unset from the same revision: one wins", async () => {
    await writeSettings(a, [{ key: KEY, value: "conservative", expectedRevision: null }], { via: "admin", who: "seed" }, { env: {} });
    const rev = await revision();
    await a.query(`DELETE FROM settings_audit WHERE key = $1`, [KEY]);
    const r = await race({ key: KEY, value: "balanced", expectedRevision: rev }, { key: KEY, value: null, expectedRevision: rev });
    expect(r.oks).toEqual([false, true]);
    expect(r.audited).toBe(1);
  });
});

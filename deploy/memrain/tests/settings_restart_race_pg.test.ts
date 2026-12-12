/**
 * Two restart requests at once against a real Postgres, where two
 * transactions do run concurrently (PGLite serializes them): the settings_boot
 * row lock lets exactly one through, so a double click or two admins cannot
 * both pass the limit. Also applies migration 217's safe-boot bookkeeping on
 * Postgres. Skipped unless MEMRAIN_TEST_POSTGRES_URL points at a scratch
 * database with pgvector.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { PostgresEngine } from "../src/core/engine/postgres.ts";
import { Storage } from "../src/core/storage.ts";
import { bootBookkeeping, markGoodBoot, requestRestart } from "../src/core/settings-boot.ts";
import { pgTestEngine } from "./helpers/pg-test-engine.ts";

const URL_ = process.env.MEMRAIN_TEST_POSTGRES_URL;

describe.skipIf(!URL_)("restart requests race on Postgres", () => {
  let a: PostgresEngine;
  let b: PostgresEngine;

  beforeAll(async () => {
    a = pgTestEngine({ url: URL_! });
    b = pgTestEngine({ url: URL_! });
    await new Storage(a).init();
  });

  beforeEach(async () => {
    await a.query(`DELETE FROM settings_audit WHERE action IN ('restart_requested', 'restart_completed', 'boot_safe_mode')`);
  });

  afterAll(async () => {
    await a.close();
    await b.close();
  });

  // Value: protects=the restart limit under concurrency; fails_when=the row lock goes; why_new=new route; seam=none
  for (let round = 0; round < 5; round++) {
    it(`two requests at once: one restart (round ${round})`, async () => {
      const [x, y] = await Promise.all([
        requestRestart(a, { supervised: true }),
        requestRestart(b, { supervised: true }),
      ]);
      expect([x.ok, y.ok].sort()).toEqual([false, true]);
      const n = await a.query<{ n: string }>(`SELECT count(*)::text AS n FROM settings_audit WHERE action = 'restart_requested'`);
      expect(Number(n.rows[0]!.n)).toBe(1);
    });
  }

  // Postgres binds parameters differently from PGLite (a timestamptz parameter loses its microseconds, a string
  // bound to jsonb is stored as a JSON string), so the good mark is checked here too.
  it("counts boots and marks a good one with its snapshot", async () => {
    await a.query(`INSERT INTO runtime_config (key, value, updated_at) VALUES ('MEMRAIN_ALERT_CONNECTOR_STALL_HOURS', '48', NOW())
                   ON CONFLICT (key) DO UPDATE SET value = '48'`);
    const boot = await bootBookkeeping(a, {});
    await a.query(`DELETE FROM runtime_config WHERE key = 'MEMRAIN_ALERT_CONNECTOR_STALL_HOURS'`);
    expect(boot.rows).toContainEqual({ key: "MEMRAIN_ALERT_CONNECTOR_STALL_HOURS", value: "48" });
    expect(boot.safeMode).toBe(false);
    expect(boot.attempts).toBeGreaterThanOrEqual(1);
    await markGoodBoot(a, boot);
    const r = await a.query<{ attempts: number; snapshot: string | null }>(
      `SELECT attempts, known_good_snapshot::text AS snapshot FROM settings_boot WHERE id = 1`,
    );
    expect(r.rows[0]!.attempts).toBe(0);
    expect(JSON.parse(r.rows[0]!.snapshot!)).toEqual(boot.rows);
  });
});

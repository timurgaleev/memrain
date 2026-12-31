/**
 * A statement that streamed some rows and then failed (division by zero,
 * statement_timeout) must not leave its row count behind on the connection:
 * the next statement would come back with empty slots in front of its rows.
 * Skipped unless MEMRAIN_TEST_POSTGRES_URL points at a scratch database.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { PostgresEngine } from "../src/core/engine/postgres.ts";
import { pgTestEngine } from "./helpers/pg-test-engine.ts";

const URL_ = process.env.MEMRAIN_TEST_POSTGRES_URL;

describe.skipIf(!URL_)("postgres driver after a query that failed mid-stream", () => {
  let engine: PostgresEngine;

  beforeAll(async () => {
    engine = pgTestEngine({ url: URL_!, max: 1 });
    await engine.ready();
  });

  afterAll(async () => {
    await engine.close();
  });

  it("a query that streamed rows then failed leaves no phantom rows for the next query", async () => {
    await expect(engine.query(
      `SELECT CASE WHEN g < 5 THEN g ELSE 1/(g-g) END AS v FROM generate_series(1,10) g`,
    )).rejects.toMatchObject({ code: "22012" });
    const r = await engine.query<{ x: number }>(`SELECT 1 AS x`);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]).toEqual({ x: 1 });
  });
  // Value: protects=a row found again by the timestamp it was read with; fails_when=the driver rounds a bound timestamptz
  // to milliseconds, alone or in an array; why_new=every other test bound values PGLite keeps whole; seam=none
  it("a timestamptz read as text and bound again keeps its microseconds", async () => {
    const at = "2026-01-02 03:04:05.123456+00";
    const r = await engine.query<{ one: boolean; many: boolean; date: boolean; zone: boolean }>(
      `SELECT $1::timestamptz = '${at}'::timestamptz AS one, '${at}'::timestamptz = ANY($2::timestamptz[]) AS many,
              $3::timestamptz = '2026-01-02 03:04:05.123+00'::timestamptz AS date, $4::timestamptz = '2026-01-02T00:00:00Z'::timestamptz AS zone`,
      [at, [at], new Date("2026-01-02T03:04:05.123Z"), "2026-01-02"]);
    expect(r.rows[0]).toEqual({ one: true, many: true, date: true, zone: true });
  });
});

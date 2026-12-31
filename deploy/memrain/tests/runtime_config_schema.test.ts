import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { CONFIG_KEY_TYPES, checkRuntimeConfigValues, validateConfigValue } from "../src/core/runtime-config-schema.ts";
import { listRuntimeConfig, setRuntimeConfig } from "../src/core/runtime-config.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

it("normalizes every flag, rejects invalid known values even with force, and preserves strings", () => {
  for (const [key, type] of Object.entries(CONFIG_KEY_TYPES)) {
    if (type === "flag") {
      expect(validateConfigValue(key, " TRUE ")).toEqual({ ok: true, value: "1" });
      expect(validateConfigValue(key.replace("MEMRAIN_", "MEMEX_"), "off")).toEqual({ ok: true, value: "0" });
      expect(validateConfigValue(key, "maybe", true).ok).toBe(false);
    }
  }
  expect(validateConfigValue("MEMRAIN_PG_POOL_MAX", "0004")).toEqual({ ok: true, value: "4" });
  for (const v of ["", "3.5", "1e3", "NaN", "9007199254740992"]) expect(validateConfigValue("MEMRAIN_PG_POOL_MAX", v).ok).toBe(false);
  // A number its reader would replace is refused, not stored and shown; a zero that means something stays.
  for (const [key, v] of [["MEMRAIN_ALERT_DISK_LOW_PERCENT", "0"], ["MEMRAIN_ALERT_DISK_LOW_PERCENT", "100"], ["MEMRAIN_ALERT_CONNECTOR_STALL_HOURS", "0"], ["MEMRAIN_ALERT_JOBS_FAILING_COUNT", "-1"], ["MEMRAIN_NOTIFICATIONS_RETENTION_DAYS", "0"]] as const) {
    expect([key, validateConfigValue(key, v, true).ok]).toEqual([key, false]);
  }
  for (const [key, v] of [["MEMRAIN_ALERT_DISK_LOW_PERCENT", "1"], ["MEMRAIN_ALERT_DISK_LOW_PERCENT", "99"], ["MEMRAIN_ALERT_JOBS_FAILING_CLEAR", "0"], ["MEMRAIN_ALERT_MIN_OPEN_MINUTES", "0"], ["MEMRAIN_CHAT_RETENTION_DAYS", "0"], ["MEMRAIN_NOTIFICATIONS_RETENTION_DAYS", "4000000"]] as const) {
    expect([key, validateConfigValue(key, v)]).toEqual([key, { ok: true, value: v }]);
  }
  expect(validateConfigValue("MEMRAIN_REQUIRE_WRITE_PRECONDITION", "warn")).toEqual({ ok: true, value: "warn" });
  expect(validateConfigValue("MEMRAIN_ANOMALY_SIGMA", "2.5")).toEqual({ ok: true, value: "2.5" });
  expect(validateConfigValue("toString", "x").ok).toBe(false);
  // A private-senders typo would let that sender's mail reach a model: refuse it rather than store it.
  expect(validateConfigValue("MEMRAIN_CONNECTOR_PRIVATE_SENDERS", "a@b.example, @clinic.example # family\nc@d.example")).toEqual({
    ok: true, value: "a@b.example, @clinic.example # family\nc@d.example",
  });
  for (const v of ["clinic.example", "a@b.example @", "@nodot"]) expect(validateConfigValue("MEMRAIN_CONNECTOR_PRIVATE_SENDERS", v).ok).toBe(false);
});

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`config values ${engine.name}`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  beforeAll(async () => { db = await engine.open(); });
  afterAll(async () => { await db.close(); });
  it("reports unknown, malformed and noncanonical rows without leaking values or rewriting them", async () => {
    const e = db.storage.engine();
    await setRuntimeConfig(e, "MEMRAIN_PRIVATE_FUTURE", "private-secret");
    await setRuntimeConfig(e, "MEMRAIN_GRAPH_SIGNALS", "true");
    await setRuntimeConfig(e, "MEMRAIN_PG_POOL_MAX", "bad-private-value");
    const before = await listRuntimeConfig(e);
    const report = await checkRuntimeConfigValues(e);
    expect(report.status).toBe("warn");
    expect(report.detail).toContain("MEMRAIN_PRIVATE_FUTURE: unknown key");
    expect(report.detail).toContain("MEMRAIN_GRAPH_SIGNALS: noncanonical value");
    expect(report.detail).toContain("MEMRAIN_PG_POOL_MAX: invalid value");
    expect(report.detail).not.toContain("private-secret");
    expect(report.detail).not.toContain("bad-private-value");
    expect(await listRuntimeConfig(e)).toEqual(before);
    await e.exec("DELETE FROM runtime_config");
    expect((await checkRuntimeConfigValues(e)).status).toBe("ok");
  });
});

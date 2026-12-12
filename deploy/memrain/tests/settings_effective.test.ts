/**
 * Effective value and origin per setting (core/settings-effective.ts): what the
 * admin Settings page shows. Pins the empty-env pin as "locked by environment
 * (empty)" with the shadowed row still visible, invalid rows, the pending
 * restart signal, and that a secret is reported only as set or unset.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { RuntimeConfigRow } from "../src/core/runtime-config.ts";
import { effectiveSettings, resolveEffectiveSettings, type EffectiveSetting } from "../src/core/settings-effective.ts";
import { checkSettingsEnvPinned } from "../src/core/doctor-ops.ts";
import { putRuntimeConfigRow } from "./helpers/runtime-config-row.ts";

const row = (key: string, value: string): RuntimeConfigRow => ({ key, value, updated_at: "2026-12-08 10:00:00+00" });
const one = (list: EffectiveSetting[], key: string): EffectiveSetting => {
  const s = list.find((x) => x.key === key);
  if (!s) throw new Error(`no ${key}`);
  return s;
};
const resolve = (env: Record<string, string>, rows: RuntimeConfigRow[], applied: Record<string, string> = {}) =>
  resolveEffectiveSettings(env, rows, new Map(Object.entries(applied)));

describe("resolveEffectiveSettings", () => {
  it("reports a real env value as locked by the environment", () => {
    const s = one(resolve({ MEMRAIN_RERANK: "1" }, []), "MEMRAIN_RERANK");
    expect(s).toMatchObject({ origin: "env", value: "1", locked: true, lockReason: "environment", dbValue: null });
  });

  it("shows an empty env pin as locked, with the row it shadows (Review Focus 1)", () => {
    const s = one(resolve({ MEMRAIN_RERANK: "" }, [row("MEMRAIN_RERANK", "1")]), "MEMRAIN_RERANK");
    expect(s).toMatchObject({ origin: "env_empty", value: "", locked: true, lockReason: "environment", dbValue: "1" });
    expect(s.pendingRestart).toBe(false);
  });

  it("reads the legacy env name as the environment too", () => {
    expect(one(resolve({ MEMEX_RERANK: "0" }, []), "MEMRAIN_RERANK")).toMatchObject({ origin: "env", value: "0" });
  });

  it("takes a stored row when the environment is silent", () => {
    const s = one(resolve({}, [row("MEMRAIN_RERANK", "1")], { MEMRAIN_RERANK: "1" }), "MEMRAIN_RERANK");
    expect(s).toMatchObject({ origin: "db", value: "1", locked: false, dbValue: "1", dbUpdatedAt: "2026-12-08 10:00:00+00" });
    expect(s.lockReason).toBeUndefined();
  });

  // Value: protects=the admin offers only the guard values it may write; fails_when=the list ignores
  // the stored value or offers a loosening one; why_new=guards became editable; seam=none
  it("lists the values the admin may set a guard to, tightest last; none for a guard with no order", () => {
    expect(one(resolve({}, []), "MEMRAIN_PUBLIC_WRITE").guardAllowed).toEqual(["0"]);
    expect(one(resolve({}, [row("MEMRAIN_PUBLIC_WRITE", "1")]), "MEMRAIN_PUBLIC_WRITE").guardAllowed).toEqual(["1", "0"]);
    expect(one(resolve({}, [row("MEMRAIN_WRITE_GATE_EXTERNAL", "quarantine")]), "MEMRAIN_WRITE_GATE_EXTERNAL").guardAllowed)
      .toEqual(["quarantine", "reject"]);
    expect(one(resolve({}, []), "MEMRAIN_SECRET_SCAN_ALLOW").guardAllowed).toEqual([]);
    expect(one(resolve({}, []), "MEMRAIN_RERANK").guardAllowed).toBeUndefined();
  });

  it("shows a guard's mode even when its name reads as sensitive (SECRET_SCAN_*)", () => {
    const s = one(resolve({}, [row("MEMRAIN_SECRET_SCAN_DISPOSITION", "reject")], { MEMRAIN_SECRET_SCAN_DISPOSITION: "reject" }), "MEMRAIN_SECRET_SCAN_DISPOSITION");
    expect(s).toMatchObject({ value: "reject", dbValue: "reject" });
  });

  it("prefers the MEMRAIN_ row over a legacy MEMEX_ row", () => {
    const s = one(resolve({}, [row("MEMEX_RERANK", "0"), row("MEMRAIN_RERANK", "1")]), "MEMRAIN_RERANK");
    expect(s.dbValue).toBe("1");
  });

  it("flags an invalid stored int, which the overlay skips, so no restart is pending", () => {
    const k = "MEMRAIN_ALERT_CONNECTOR_STALL_HOURS";
    const s = one(resolve({}, [row(k, "soon")], {}), k);
    expect(s).toMatchObject({ origin: "default", value: null, dbValue: "soon", pendingRestart: false });
    expect(s.invalid).toContain("integer");
  });

  it("reports what the process runs, not a row stored after boot", () => {
    const changed = one(resolve({}, [row("MEMRAIN_RERANK", "1")], { MEMRAIN_RERANK: "0" }), "MEMRAIN_RERANK");
    expect(changed).toMatchObject({ origin: "db", value: "0", dbValue: "1", pendingRestart: true });
    const added = one(resolve({}, [row("MEMRAIN_RERANK", "1")], {}), "MEMRAIN_RERANK");
    expect(added).toMatchObject({ origin: "default", value: null, dbValue: "1", pendingRestart: true });
  });

  it("marks nothing pending while the environment turns stored settings off", () => {
    const s = one(resolve({ MEMRAIN_NO_DB_CONFIG: "1" }, [row("MEMRAIN_RERANK", "1")], {}), "MEMRAIN_RERANK");
    expect(s).toMatchObject({ origin: "default", dbValue: "1", pendingRestart: false });
  });

  it("flags a restart key whose row differs from what boot applied, and only then", () => {
    expect(one(resolve({}, [row("MEMRAIN_RERANK", "1")], { MEMRAIN_RERANK: "0" }), "MEMRAIN_RERANK").pendingRestart).toBe(true);
    expect(one(resolve({}, [row("MEMRAIN_RERANK", "1")], {}), "MEMRAIN_RERANK").pendingRestart).toBe(true);
    expect(one(resolve({}, [], { MEMRAIN_RERANK: "1" }), "MEMRAIN_RERANK").pendingRestart).toBe(true);
    expect(one(resolve({}, [row("MEMRAIN_RERANK", "1")], { MEMRAIN_RERANK: "1" }), "MEMRAIN_RERANK").pendingRestart).toBe(false);
    expect(one(resolve({}, [], {}), "MEMRAIN_RERANK")).toMatchObject({ origin: "default", pendingRestart: false });
  });

  it("reports a secret as set or unset and never its value", () => {
    const set = one(resolve({ MEMRAIN_PUBLIC_BEARER: "sentinel-bearer" }, []), "MEMRAIN_PUBLIC_BEARER");
    expect(set).toMatchObject({ class: "secret", value: null, set: true, locked: true, lockReason: "secret", dbValue: null });
    expect(JSON.stringify(set)).not.toContain("sentinel-bearer");
    const unset = one(resolve({}, []), "MEMRAIN_PUBLIC_BEARER");
    expect(unset).toMatchObject({ set: false, value: null });
    const stored = one(resolve({}, [row("MEMRAIN_PUBLIC_BEARER", "sentinel-row")], { MEMRAIN_PUBLIC_BEARER: "sentinel-row" }), "MEMRAIN_PUBLIC_BEARER");
    expect(stored).toMatchObject({ origin: "db", set: true, value: null, dbValue: null });
    expect(JSON.stringify(stored)).not.toContain("sentinel-row");
  });

  it("names where a fetched secret comes from", () => {
    const s = one(resolveEffectiveSettings({ MEMRAIN_POSTGRES_URL: "postgres://u:p@h/db", SECRETS_PREFIX: "acme" }, [], new Map()), "MEMRAIN_POSTGRES_URL");
    expect(s.source).toBe("acme/memrain-postgres-url");
    expect(one(resolveEffectiveSettings({ MEMRAIN_POSTGRES_URL: "x" }, [], new Map()), "MEMRAIN_POSTGRES_URL").source).toBe("memex/memrain-postgres-url");
  });

  it("masks a sensitive-looking behaviour value", () => {
    const s = one(resolve({ MEMRAIN_PUBLIC_AUTH: "oauth" }, []), "MEMRAIN_PUBLIC_AUTH");
    expect(s.value).toBe("***");
  });

  it("locks an env-only key even with only a row, and never marks it pending", () => {
    const s = one(resolve({}, [row("MEMRAIN_MCP_FORCE_SURFACE", "starter")]), "MEMRAIN_MCP_FORCE_SURFACE");
    expect(s).toMatchObject({ origin: "default", locked: true, lockReason: "env_only", pendingRestart: false, dbValue: "starter" });
  });

  it("lists a cap family instance found in the environment or a row", () => {
    const list = resolve({ MEMRAIN_DAEMON_CYCLE_MAX_USD_PER_DAY: "2" }, [row("MEMRAIN_SPEND_PATH_FACTS_MAX_USD_PER_DAY", "1")]);
    expect(one(list, "MEMRAIN_DAEMON_CYCLE_MAX_USD_PER_DAY")).toMatchObject({ scope: "per_daemon", origin: "env" });
    expect(one(list, "MEMRAIN_SPEND_PATH_FACTS_MAX_USD_PER_DAY")).toMatchObject({ scope: "per_spend_path", dbValue: "1", pendingRestart: true });
  });

  it("works without the database, from the environment and what boot applied", () => {
    const list = resolveEffectiveSettings({ MEMRAIN_RERANK: "1" }, null, new Map([["MEMRAIN_DREAM_SYNTHESIS", "1"]]));
    expect(one(list, "MEMRAIN_RERANK").origin).toBe("env");
    expect(one(list, "MEMRAIN_DREAM_SYNTHESIS")).toMatchObject({ origin: "db", value: "1", dbValue: null, pendingRestart: false });
    expect(one(list, "MEMRAIN_THINK")).toMatchObject({ origin: "default", pendingRestart: false });
  });
});

describe("effectiveSettings against a database", () => {
  let dir: string;
  let storage: Storage;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "memrain-settings-eff-"));
    storage = new Storage({ dbPath: join(dir, "db") });
    await storage.init();
  });

  afterAll(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the stored rows", async () => {
    await putRuntimeConfigRow(storage.engine(), "MEMRAIN_ALERT_SOURCE_UNREAD", "0");
    const list = await effectiveSettings(storage.engine(), {}, new Map());
    expect(one(list, "MEMRAIN_ALERT_SOURCE_UNREAD")).toMatchObject({ origin: "default", dbValue: "0", pendingRestart: true });
  });

  it("throws when the rows cannot be read, so the caller can fall back", async () => {
    const broken = { query: async () => { throw new Error("down"); } } as unknown as Engine;
    await expect(effectiveSettings(broken, {}, new Map())).rejects.toThrow("down");
  });
});

describe("doctor settings-env-pinned", () => {
  it("warns with the names of behaviour keys the environment pins, empty pins included", async () => {
    const r = await checkSettingsEnvPinned({ MEMRAIN_RERANK: "", MEMRAIN_DREAM_SYNTHESIS: "1", MEMRAIN_POSTGRES_URL: "postgres://x", MEMRAIN_PG_POOL_MAX: "5" });
    expect(r.status).toBe("warn");
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("MEMRAIN_DREAM_SYNTHESIS");
    expect(r.detail).toContain("MEMRAIN_RERANK");
    expect(r.detail).not.toContain("MEMRAIN_POSTGRES_URL");
    expect(r.detail).not.toContain("MEMRAIN_PG_POOL_MAX");
    expect(r.detail).not.toContain("postgres://");
  });

  it("is ok when the environment pins no behaviour key", async () => {
    expect((await checkSettingsEnvPinned({ MEMRAIN_PG_POOL_MAX: "5" })).status).toBe("ok");
  });
});

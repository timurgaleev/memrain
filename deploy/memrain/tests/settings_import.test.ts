/**
 * importEnv copies behaviour settings out of the environment into
 * runtime_config, so the compose pins can go without changing what the brain
 * does. Pins that only non-empty behaviour values are copied, verbatim and
 * through the audited write path (via=import-env); that secrets, infra,
 * env-only and empty values are never copied; that an equal row is skipped
 * (a second run writes nothing) and an unequal one refuses the whole import
 * unless --overwrite; and that a dry run writes nothing.
 *
 * projectCutover is the preflight: what each unpinned key would run with
 * after the pins go (its stored row, else the imported value, else the
 * default) against what it runs with now. An empty pin reads as the default
 * today, so it differs only where a row it shadowed would come alive.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { importEnv, projectCutover } from "../src/core/settings-import.ts";
import { listSettingsAudit } from "../src/core/settings-write.ts";
import { putRuntimeConfigRow } from "./helpers/runtime-config-row.ts";

let tmp: string;
let storage: Storage;
let engine: Engine;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-settings-import-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  engine = storage.engine();
});

beforeEach(async () => {
  await engine.query(`DELETE FROM runtime_config`);
  await engine.query(`DELETE FROM settings_audit`);
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function rows(): Promise<Record<string, string>> {
  const r = await engine.query<{ key: string; value: string }>(`SELECT key, value FROM runtime_config ORDER BY key`);
  return Object.fromEntries(r.rows.map((x) => [x.key, x.value]));
}

const ENV = {
  MEMRAIN_RERANK: "1",
  MEMRAIN_TAKE_ENSEMBLE: "true",
  MEMRAIN_DAILY_BUDGET_USD: "3.00",
  MEMRAIN_TENANT_FAIL_CLOSED: "1",
  MEMRAIN_THINK: "",
  MEMRAIN_PUBLIC_BEARER: "bearer-value",
  MEMRAIN_CONNECTOR_KEK: "kek-value",
  MEMRAIN_POSTGRES_URL: "postgres://u:p@h/db",
  MEMRAIN_PUBLIC_URL: "https://brain.example.test",
  MEMRAIN_MAINTENANCE: "1",
  MEMRAIN_SUPERVISED: "1",
  MEMRAIN_TEST_PGLITE_TEMPLATE: "/tmp/x",
  MEMRAIN_NOT_A_SETTING: "1",
  PATH: "/usr/bin",
};

describe("importEnv", () => {
  it("a dry run refuses a value the write would refuse (too long), so it never promises an import --apply fails", async () => {
    const r = await importEnv(engine, { MEMRAIN_MCP_INSTRUCTIONS: "x".repeat(5000) }, { apply: false, who: "op" });
    expect(r.ok).toBe(false);
    expect(r.invalid).toEqual(["MEMRAIN_MCP_INSTRUCTIONS"]);
    expect(r.imported).toEqual([]);
  });

  it("imports only non-empty behaviour values, verbatim, and audits each as import-env", async () => {
    const r = await importEnv(engine, ENV, { apply: true, who: "op" });
    expect(r.ok).toBe(true);
    expect(r.imported.map((e) => e.key)).toEqual([
      "MEMRAIN_DAILY_BUDGET_USD", "MEMRAIN_RERANK", "MEMRAIN_TAKE_ENSEMBLE", "MEMRAIN_TENANT_FAIL_CLOSED",
    ]);
    // Verbatim: the reader that wants exactly "1" keeps seeing "true", as it does from env today.
    expect(await rows()).toEqual({
      MEMRAIN_DAILY_BUDGET_USD: "3.00",
      MEMRAIN_RERANK: "1",
      MEMRAIN_TAKE_ENSEMBLE: "true",
      MEMRAIN_TENANT_FAIL_CLOSED: "1",
    });
    const audit = (await listSettingsAudit(engine, {})).entries;
    expect(audit).toHaveLength(4);
    expect(new Set(audit.map((e) => `${e.via}/${e.action}/${e.actor}`))).toEqual(new Set(["import-env/set/op"]));
  });

  it("never copies a secret, infra, env-only, dead, unknown or empty value", async () => {
    const r = await importEnv(engine, ENV, { apply: false, who: "op" });
    expect(r.skipped.secret).toEqual(["MEMRAIN_CONNECTOR_KEK", "MEMRAIN_POSTGRES_URL", "MEMRAIN_PUBLIC_BEARER"]);
    expect(r.skipped.infra).toEqual(["MEMRAIN_MAINTENANCE", "MEMRAIN_PUBLIC_URL", "MEMRAIN_SUPERVISED"]);
    expect(r.skipped.dead).toEqual(["MEMRAIN_TEST_PGLITE_TEMPLATE"]);
    expect(r.skipped.unknown).toEqual(["MEMRAIN_NOT_A_SETTING"]);
    expect(r.skipped.empty).toEqual(["MEMRAIN_THINK"]);
    // The report never carries a secret's value.
    expect(JSON.stringify(r)).not.toMatch(/bearer-value|kek-value|u:p@/);
  });

  it("a dry run writes nothing", async () => {
    const r = await importEnv(engine, ENV, { apply: false, who: "op" });
    expect(r.ok).toBe(true);
    expect(r.imported).toHaveLength(4);
    expect(await rows()).toEqual({});
    expect((await listSettingsAudit(engine, {})).entries).toHaveLength(0);
  });

  it("is idempotent: a second run skips the rows it wrote and writes no audit row", async () => {
    await importEnv(engine, ENV, { apply: true, who: "op" });
    const again = await importEnv(engine, ENV, { apply: true, who: "op" });
    expect(again.ok).toBe(true);
    expect(again.imported).toEqual([]);
    expect(again.skippedEqual).toHaveLength(4);
    expect((await listSettingsAudit(engine, {})).entries).toHaveLength(4);
  });

  it("refuses the whole import on an unequal row, naming it, unless --overwrite", async () => {
    await putRuntimeConfigRow(engine, "MEMRAIN_RERANK", "0");
    const r = await importEnv(engine, ENV, { apply: true, who: "op" });
    expect(r.ok).toBe(false);
    expect(r.conflicts).toEqual(["MEMRAIN_RERANK"]);
    expect(await rows()).toEqual({ MEMRAIN_RERANK: "0" });

    const forced = await importEnv(engine, ENV, { apply: true, overwrite: true, who: "op" });
    expect(forced.ok).toBe(true);
    expect((await rows()).MEMRAIN_RERANK).toBe("1");
  });

  it("treats a legacy MEMEX_ row as the stored value", async () => {
    await putRuntimeConfigRow(engine, "MEMEX_RERANK", "1");
    const r = await importEnv(engine, { MEMRAIN_RERANK: "1" }, { apply: true, who: "op" });
    expect(r.skippedEqual).toEqual(["MEMRAIN_RERANK"]);
    expect(await rows()).toEqual({ MEMEX_RERANK: "1" });
  });

  it("--overwrite replaces an unequal legacy MEMEX_ row with a MEMRAIN_ one", async () => {
    await putRuntimeConfigRow(engine, "MEMEX_RERANK", "0");
    expect((await importEnv(engine, { MEMRAIN_RERANK: "1" }, { apply: true, who: "op" })).conflicts).toEqual(["MEMRAIN_RERANK"]);
    const forced = await importEnv(engine, { MEMRAIN_RERANK: "1" }, { apply: true, overwrite: true, who: "op" });
    expect(forced.ok).toBe(true);
    expect(await rows()).toEqual({ MEMEX_RERANK: "0", MEMRAIN_RERANK: "1" });
  });

  it("reports an invalid value even when a row holds the same text, since the overlay would skip that row", async () => {
    await putRuntimeConfigRow(engine, "MEMRAIN_RERANK_WINDOW", "lots");
    const r = await importEnv(engine, { MEMRAIN_RERANK_WINDOW: "lots" }, { apply: false, who: "op" });
    expect(r.ok).toBe(false);
    expect(r.invalid).toEqual(["MEMRAIN_RERANK_WINDOW"]);
  });

  it("refuses a value its setting's rule rejects, writing nothing", async () => {
    const r = await importEnv(engine, { MEMRAIN_RERANK: "1", MEMRAIN_RERANK_WINDOW: "lots" }, { apply: true, who: "op" });
    expect(r.ok).toBe(false);
    expect(r.invalid).toEqual(["MEMRAIN_RERANK_WINDOW"]);
    expect(await rows()).toEqual({});
  });
});

describe("projectCutover", () => {
  const unpin = ["MEMRAIN_RERANK", "MEMRAIN_THINK", "MEMRAIN_TAKE_ENSEMBLE"];

  it("is empty when every value is imported and every empty pin has no row behind it", () => {
    expect(projectCutover({ MEMRAIN_RERANK: "1", MEMRAIN_THINK: "", MEMRAIN_TAKE_ENSEMBLE: "true" }, [], unpin)).toEqual([]);
  });

  it("names a row an empty pin shadows, which would come alive", () => {
    expect(projectCutover({ MEMRAIN_THINK: "" }, [{ key: "MEMRAIN_THINK", value: "1" }], unpin)).toEqual([
      { key: "MEMRAIN_THINK", now: null, nowFrom: "default", after: "1", afterFrom: "db" },
    ]);
  });

  it("names a pinned value whose stored row differs, which the import refuses", () => {
    expect(projectCutover({ MEMRAIN_RERANK: "1" }, [{ key: "MEMRAIN_RERANK", value: "0" }], unpin)).toEqual([
      { key: "MEMRAIN_RERANK", now: "1", nowFrom: "env", after: "0", afterFrom: "db" },
    ]);
  });

  it("with overwrite, previews the value the import writes over an unequal row", () => {
    expect(projectCutover({ MEMRAIN_RERANK: "1" }, [{ key: "MEMRAIN_RERANK", value: "0" }], unpin, { overwrite: true })).toEqual([]);
  });

  it("ignores a shadowed row the overlay would skip as invalid", () => {
    expect(projectCutover({ MEMRAIN_RERANK: "" }, [{ key: "MEMRAIN_RERANK", value: "maybe" }], unpin)).toEqual([]);
  });

  it("ignores keys that stay pinned", () => {
    expect(projectCutover({ MEMRAIN_CHAT: "" }, [{ key: "MEMRAIN_CHAT", value: "1" }], unpin)).toEqual([]);
  });

  it("refuses a key that is not a behaviour setting, so a typo or a secret never reads as no change", () => {
    expect(() => projectCutover({ MEMRAIN_ADMIN_BOOTSTRAP: "x" }, [], ["MEMRAIN_ADMIN_BOOTSTRAP"])).toThrow(/MEMRAIN_ADMIN_BOOTSTRAP/);
    expect(() => projectCutover({}, [], ["MEMRAIN_RERNK"])).toThrow(/MEMRAIN_RERNK/);
  });

  it("knows stored rows never apply under MEMRAIN_NO_DB_CONFIG=1", () => {
    expect(projectCutover({ MEMRAIN_NO_DB_CONFIG: "1", MEMRAIN_RERANK: "1" }, [], unpin)).toEqual([
      { key: "MEMRAIN_RERANK", now: "1", nowFrom: "env", after: null, afterFrom: "default" },
    ]);
  });
});

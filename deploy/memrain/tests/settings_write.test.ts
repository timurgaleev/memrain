/**
 * writeSettings: the one write path behind the admin Settings page, `memrain
 * config set|unset` and `search tune --apply`. Pins that a value passes its
 * setting's own rule, that the environment, secrets and env-only keys are
 * refused, that the admin can only tighten a security guard, that a write is
 * conditional on the revision the writer saw (two admins racing: one wins,
 * one gets a conflict), that a batch is all-or-nothing, and that every change
 * leaves one audit row with redacted values, pruned to 180 days plus the
 * newest 200 rows.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import {
  listSettingsAudit,
  purgeSettingsAudit,
  settingsStepUp,
  writeSettings,
  type SettingsActor,
} from "../src/core/settings-write.ts";
import { purgePhase } from "../src/core/cycle/purge.ts";
import { applyTuneRecommendations } from "../src/commands/search-stats.ts";
import { putRuntimeConfigRow } from "./helpers/runtime-config-row.ts";
import { restoreEnvAfterAll } from "./helpers/restore-env.ts";

restoreEnvAfterAll();

const ADMIN: SettingsActor = { via: "admin", who: "admin" };
const CLI: SettingsActor = { via: "cli", who: "alice" };
const NO_ENV = { env: {} };

let tmp: string;
let storage: Storage;
let engine: Engine;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-settings-write-"));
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

async function revisionOf(key: string): Promise<number | null> {
  const r = await engine.query<{ revision: string }>(`SELECT revision::text AS revision FROM runtime_config WHERE key = $1`, [key]);
  return r.rows[0] ? Number(r.rows[0].revision) : null;
}

async function auditCount(): Promise<number> {
  const r = await engine.query<{ n: string }>(`SELECT count(*)::text AS n FROM settings_audit`);
  return Number(r.rows[0]!.n);
}

describe("writeSettings validates with the setting's own rule", () => {
  // Value: protects=a typo never reaches a stored row (boot-time crash or a silently dropped cap);
  // fails_when=validation is skipped on the write path; why_new=config set checked type only and the
  // admin had no write; seam=none
  it("an invalid int is refused and nothing is written or audited", async () => {
    const r = await writeSettings(engine, [{ key: "MEMRAIN_WORKER_DRAIN_MS", value: "8s", expectedRevision: null }], ADMIN, NO_ENV);
    expect(r.ok).toBe(false);
    expect(r.results[0]).toMatchObject({ key: "MEMRAIN_WORKER_DRAIN_MS", ok: false, error: "invalid" });
    expect(await rows()).toEqual({});
    expect(await auditCount()).toBe(0);
  });

  it("a dollar cap must be a dollar amount: the reader would otherwise drop the cap", async () => {
    const bad = await writeSettings(engine, [{ key: "MEMRAIN_DAILY_BUDGET_USD", value: "five", expectedRevision: null }], ADMIN, NO_ENV);
    expect(bad.results[0]).toMatchObject({ ok: false, error: "invalid" });
    const good = await writeSettings(engine, [{ key: "MEMRAIN_DAILY_BUDGET_USD", value: "2.5", expectedRevision: null }], ADMIN, NO_ENV);
    expect(good.ok).toBe(true);
  });

  it("a value with a control character or over 4096 bytes is refused", async () => {
    for (const value of ["a\u0000b", "a\nb", "x".repeat(4097)]) {
      const r = await writeSettings(engine, [{ key: "MEMRAIN_SEARCH_MODE", value, expectedRevision: null }], ADMIN, NO_ENV);
      expect(r.results[0]).toMatchObject({ ok: false, error: "invalid" });
    }
    expect(await rows()).toEqual({});
  });

  it("a flag is stored in its canonical spelling", async () => {
    const r = await writeSettings(engine, [{ key: "MEMRAIN_ALERT_SOURCE_UNREAD", value: "off", expectedRevision: null }], ADMIN, NO_ENV);
    expect(r.ok).toBe(true);
    expect(await rows()).toEqual({ MEMRAIN_ALERT_SOURCE_UNREAD: "0" });
  });

  it("the admin may only name a registered setting", async () => {
    const r = await writeSettings(engine, [{ key: "MEMRAIN_FUTURE_KNOB", value: "1", expectedRevision: null }], ADMIN, NO_ENV);
    expect(r.results[0]).toMatchObject({ ok: false, error: "unknown" });
    const path = await writeSettings(engine, [{ key: "PATH", value: "/evil", expectedRevision: null }], ADMIN, NO_ENV);
    expect(path.results[0]).toMatchObject({ ok: false, error: "unknown" });
  });
});

describe("writeSettings refuses what the database must not hold", () => {
  // Value: protects=a stored row is never silently shadowed, and secrets stay out of the admin path;
  // fails_when=the lock or secret check is dropped; why_new=no admin write existed; seam=none
  it("a key the environment sets is locked, even when it sets it empty", async () => {
    for (const env of [{ MEMRAIN_RERANK: "1" }, { MEMRAIN_RERANK: "" }, { MEMEX_RERANK: "0" }]) {
      const r = await writeSettings(engine, [{ key: "MEMRAIN_RERANK", value: "1", expectedRevision: null }], ADMIN, { env });
      expect(r.results[0]).toMatchObject({ ok: false, error: "locked" });
      expect((r.results[0] as { message: string }).message).toContain("environment");
    }
    const cli = await writeSettings(engine, [{ key: "MEMRAIN_RERANK", value: "1" }], CLI, { env: { MEMRAIN_RERANK: "" } });
    expect(cli.results[0]).toMatchObject({ ok: false, error: "locked" });
    expect(await rows()).toEqual({});
  });

  it("the admin cannot reset a locked key either: the hidden change would apply once the pin goes", async () => {
    await putRuntimeConfigRow(engine, "MEMRAIN_RERANK", "1");
    const r = await writeSettings(engine, [{ key: "MEMRAIN_RERANK", value: null, expectedRevision: 0 }], ADMIN, { env: { MEMRAIN_RERANK: "" } });
    expect(r.results[0]).toMatchObject({ ok: false, error: "locked" });
    expect(await rows()).toEqual({ MEMRAIN_RERANK: "1" });
  });

  // Value: protects=server settings (CORS, proxy trust, URLs) stay host-only even though the page
  // hides them; fails_when=the admin write path checks only env-only keys; why_new=found in the
  // security pass on this change; seam=none
  it("a server setting is not written or removed from the admin, even when no environment sets it", async () => {
    await putRuntimeConfigRow(engine, "MEMRAIN_HTTP_TRUST_PROXY", "0");
    for (const change of [
      { key: "MEMRAIN_HTTP_CORS_ORIGIN", value: "*", expectedRevision: null },
      { key: "MEMRAIN_HTTP_TRUST_PROXY", value: null, expectedRevision: 0 },
    ]) {
      const r = await writeSettings(engine, [change], ADMIN, NO_ENV);
      expect(r.results[0]).toMatchObject({ ok: false, error: "locked" });
    }
    expect(await rows()).toEqual({ MEMRAIN_HTTP_TRUST_PROXY: "0" });
  });

  it("deleting data on a schedule needs a step-up: retention and prune knobs", () => {
    expect(settingsStepUp(["MEMRAIN_REQUEST_LOG_RETENTION_DAYS"])).toBe(true);
    expect(settingsStepUp(["MEMRAIN_NOTIFICATIONS_RETENTION_DAYS"])).toBe(true);
    expect(settingsStepUp(["MEMRAIN_CODE_PRUNE"])).toBe(true);
  });

  it("an env-only key is locked", async () => {
    const r = await writeSettings(engine, [{ key: "MEMRAIN_PUBLIC_AUTH", value: "oauth", expectedRevision: null }], ADMIN, NO_ENV);
    expect(r.results[0]).toMatchObject({ ok: false, error: "locked" });
  });

  it("a secret is never written from the admin; a never-stored secret not even from the CLI", async () => {
    const admin = await writeSettings(engine, [{ key: "MEMRAIN_PUBLIC_BEARER", value: "tok", expectedRevision: null }], ADMIN, NO_ENV);
    expect(admin.results[0]).toMatchObject({ ok: false, error: "secret" });
    const cli = await writeSettings(engine, [{ key: "MEMRAIN_CONNECTOR_KEK", value: "k" }], CLI, NO_ENV);
    expect(cli.results[0]).toMatchObject({ ok: false, error: "secret" });
    expect(await rows()).toEqual({});
  });
});

describe("security guards only tighten from the admin", () => {
  // Value: protects=a stolen admin session cannot open the brain; fails_when=the direction check is
  // removed or the unset path skips it; why_new=no admin write existed; seam=none
  it("PUBLIC_WRITE 0→1 is refused, 1→0 is allowed", async () => {
    const open = await writeSettings(engine, [{ key: "MEMRAIN_PUBLIC_WRITE", value: "1", expectedRevision: null }], ADMIN, NO_ENV);
    expect(open.results[0]).toMatchObject({ ok: false, error: "guard_loosen_refused" });
    expect((open.results[0] as { message: string }).message).toContain("on the host");
    await putRuntimeConfigRow(engine, "MEMRAIN_PUBLIC_WRITE", "1");
    const close = await writeSettings(engine, [{ key: "MEMRAIN_PUBLIC_WRITE", value: "0", expectedRevision: 0 }], ADMIN, NO_ENV);
    expect(close.ok).toBe(true);
    expect(await rows()).toEqual({ MEMRAIN_PUBLIC_WRITE: "0" });
  });

  it("unsetting a guard is judged by the default it falls back to", async () => {
    await putRuntimeConfigRow(engine, "MEMRAIN_TENANT_FAIL_CLOSED", "1");
    const loosen = await writeSettings(engine, [{ key: "MEMRAIN_TENANT_FAIL_CLOSED", value: null, expectedRevision: 0 }], ADMIN, NO_ENV);
    expect(loosen.results[0]).toMatchObject({ ok: false, error: "guard_loosen_refused" });
    await putRuntimeConfigRow(engine, "MEMRAIN_PUBLIC_WRITE", "1");
    const tighten = await writeSettings(engine, [{ key: "MEMRAIN_PUBLIC_WRITE", value: null, expectedRevision: 0 }], ADMIN, NO_ENV);
    expect(tighten.ok).toBe(true);
    expect(await rows()).toEqual({ MEMRAIN_TENANT_FAIL_CLOSED: "1" });
  });

  it("an ordered guard moves only up its order; an unknown mode is invalid", async () => {
    await putRuntimeConfigRow(engine, "MEMRAIN_WRITE_GATE_EXTERNAL", "quarantine");
    const down = await writeSettings(engine, [{ key: "MEMRAIN_WRITE_GATE_EXTERNAL", value: "flag", expectedRevision: 0 }], ADMIN, NO_ENV);
    expect(down.results[0]).toMatchObject({ ok: false, error: "guard_loosen_refused" });
    const typo = await writeSettings(engine, [{ key: "MEMRAIN_WRITE_GATE_EXTERNAL", value: "rejekt", expectedRevision: 0 }], ADMIN, NO_ENV);
    expect(typo.results[0]).toMatchObject({ ok: false, error: "invalid" });
    const up = await writeSettings(engine, [{ key: "MEMRAIN_WRITE_GATE_EXTERNAL", value: "reject", expectedRevision: 0 }], ADMIN, NO_ENV);
    expect(up.ok).toBe(true);
  });

  it("a guard with no single safe direction (an allowlist, a byte cap) is not editable from the admin", async () => {
    for (const [key, value] of [["MEMRAIN_SECRET_SCAN_ALLOW", "0123456789abcdef"], ["MEMRAIN_MAX_BODY_BYTES", "1024"]] as const) {
      const r = await writeSettings(engine, [{ key, value, expectedRevision: null }], ADMIN, NO_ENV);
      expect(r.results[0]).toMatchObject({ ok: false, error: "guard_loosen_refused" });
    }
  });

  it("the CLI runs on the host, so it may loosen a guard", async () => {
    const r = await writeSettings(engine, [{ key: "MEMRAIN_PUBLIC_WRITE", value: "1" }], CLI, NO_ENV);
    expect(r.ok).toBe(true);
  });
});

describe("writes are conditional on the revision the writer saw", () => {
  // Value: protects=no silent overwrite between two admins or the CLI and the admin; fails_when=the
  // conditional check is dropped; why_new=config set was last-writer-wins with no record; seam=none
  it("a stale expected revision is a conflict carrying the current value", async () => {
    const first = await writeSettings(engine, [{ key: "MEMRAIN_SEARCH_MODE", value: "balanced", expectedRevision: null }], ADMIN, NO_ENV);
    expect(first.ok).toBe(true);
    const rev = await revisionOf("MEMRAIN_SEARCH_MODE");
    expect(rev).toBeGreaterThan(0);
    const cli = await writeSettings(engine, [{ key: "MEMRAIN_SEARCH_MODE", value: "aggressive" }], CLI, NO_ENV);
    expect(cli.ok).toBe(true);
    const stale = await writeSettings(engine, [{ key: "MEMRAIN_SEARCH_MODE", value: "conservative", expectedRevision: rev }], ADMIN, NO_ENV);
    expect(stale.results[0]).toMatchObject({
      ok: false,
      error: "conflict",
      current: { value: "aggressive", revision: await revisionOf("MEMRAIN_SEARCH_MODE") },
    });
    expect((await rows()).MEMRAIN_SEARCH_MODE).toBe("aggressive");
  });

  it("creating a key that someone else created meanwhile is a conflict; so is unsetting a changed one", async () => {
    await putRuntimeConfigRow(engine, "MEMRAIN_SEARCH_MODE", "balanced");
    const create = await writeSettings(engine, [{ key: "MEMRAIN_SEARCH_MODE", value: "x", expectedRevision: null }], ADMIN, NO_ENV);
    expect(create.results[0]).toMatchObject({ ok: false, error: "conflict" });
    const unset = await writeSettings(engine, [{ key: "MEMRAIN_SEARCH_MODE", value: null, expectedRevision: 7 }], ADMIN, NO_ENV);
    expect(unset.results[0]).toMatchObject({ ok: false, error: "conflict" });
    expect(await rows()).toEqual({ MEMRAIN_SEARCH_MODE: "balanced" });
  });

  it("two admins racing from the same revision: exactly one wins", async () => {
    const seen = null;
    const [a, b] = await Promise.all([
      writeSettings(engine, [{ key: "MEMRAIN_SEARCH_MODE", value: "balanced", expectedRevision: seen }], ADMIN, NO_ENV),
      writeSettings(engine, [{ key: "MEMRAIN_SEARCH_MODE", value: "aggressive", expectedRevision: seen }], { via: "admin", who: "admin-2" }, NO_ENV),
    ]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    const loser = a.ok ? b : a;
    expect(loser.results[0]).toMatchObject({ ok: false, error: "conflict" });
    expect(await auditCount()).toBe(1);
  });

  it("the expected revision of a legacy-only row is that row's", async () => {
    await putRuntimeConfigRow(engine, "MEMEX_SEARCH_MODE", "balanced");
    const r = await writeSettings(engine, [{ key: "MEMRAIN_SEARCH_MODE", value: "aggressive", expectedRevision: 0 }], ADMIN, NO_ENV);
    expect(r.ok).toBe(true);
    expect(await rows()).toEqual({ MEMEX_SEARCH_MODE: "balanced", MEMRAIN_SEARCH_MODE: "aggressive" });
  });
});

describe("a batch is all-or-nothing and every change is audited", () => {
  it("one bad key writes nothing", async () => {
    const r = await writeSettings(engine, [
      { key: "MEMRAIN_ALERT_SOURCE_UNREAD", value: "0", expectedRevision: null },
      { key: "MEMRAIN_WORKER_DRAIN_MS", value: "soon", expectedRevision: null },
    ], ADMIN, NO_ENV);
    expect(r.ok).toBe(false);
    expect(r.results.map((x) => x.ok)).toEqual([true, false]);
    expect(await rows()).toEqual({});
    expect(await auditCount()).toBe(0);
  });

  // Value: protects=an audit row per change, written with it, with credentials never in it;
  // fails_when=the audit insert moves out of the transaction or stops redacting; why_new=no settings
  // audit existed; seam=none
  it("writes one audit row per change with who, via, old and new value", async () => {
    await putRuntimeConfigRow(engine, "MEMRAIN_SEARCH_MODE", "balanced");
    const r = await writeSettings(engine, [
      { key: "MEMRAIN_SEARCH_MODE", value: "aggressive", expectedRevision: 0 },
      { key: "MEMRAIN_ALERT_SOURCE_UNREAD", value: "0", expectedRevision: null },
    ], ADMIN, NO_ENV);
    expect(r.ok).toBe(true);
    const { entries } = await listSettingsAudit(engine, {});
    expect(entries.map((e) => [e.key, e.action, e.via, e.actor, e.old_value, e.new_value, e.apply])).toEqual([
      ["MEMRAIN_ALERT_SOURCE_UNREAD", "set", "admin", "admin", null, "0", "restart"],
      ["MEMRAIN_SEARCH_MODE", "set", "admin", "admin", "balanced", "aggressive", "live"],
    ]);
  });

  it("redacts a credential's values in the audit, but keeps a guard's mode readable", async () => {
    const cli = await writeSettings(engine, [{ key: "MEMRAIN_INTERNAL_TOKEN", value: "supersecret" }], CLI, NO_ENV);
    expect(cli.ok).toBe(true);
    expect(JSON.stringify(await listSettingsAudit(engine, {}))).not.toContain("supersecret");
    // A sensitive key whose value is a connection URL: nothing of it survives, not only the password.
    await writeSettings(engine, [{ key: "MEMRAIN_CUSTOM_TOKEN", value: "postgres://u:pw@h/db?token=leak" }], CLI, { env: {}, force: true });
    expect(JSON.stringify(await listSettingsAudit(engine, {}))).not.toContain("leak");
    const { entries } = await listSettingsAudit(engine, { key: "MEMRAIN_INTERNAL_TOKEN" });
    expect(entries[0]).toMatchObject({ old_value: null, new_value: "***", via: "cli", actor: "alice" });
    // A secret-scan guard's name reads as sensitive, but its values are a closed set: a loosening must show.
    await putRuntimeConfigRow(engine, "MEMRAIN_SECRET_SCAN_DISPOSITION", "reject");
    expect((await writeSettings(engine, [{ key: "MEMRAIN_SECRET_SCAN_DISPOSITION", value: "flag" }], CLI, NO_ENV)).ok).toBe(true);
    const guard = await listSettingsAudit(engine, { key: "MEMRAIN_SECRET_SCAN_DISPOSITION" });
    expect(guard.entries[0]).toMatchObject({ old_value: "reject", new_value: "flag" });
  });

  it("a setting's history includes rows removed under its legacy spelling", async () => {
    await putRuntimeConfigRow(engine, "MEMEX_WORKER_DRAIN_MS", "7000");
    await writeSettings(engine, [{ key: "MEMEX_WORKER_DRAIN_MS", value: null, exact: true }], CLI, NO_ENV);
    const { entries } = await listSettingsAudit(engine, { key: "MEMRAIN_WORKER_DRAIN_MS" });
    expect(entries.map((e) => [e.key, e.action, e.old_value])).toEqual([["MEMEX_WORKER_DRAIN_MS", "unset", "7000"]]);
  });

  it("unset removes both spellings and records the old value; unsetting nothing is not a change", async () => {
    await putRuntimeConfigRow(engine, "MEMEX_SEARCH_MODE", "old");
    await putRuntimeConfigRow(engine, "MEMRAIN_SEARCH_MODE", "new");
    const r = await writeSettings(engine, [{ key: "MEMRAIN_SEARCH_MODE", value: null, expectedRevision: 0 }], ADMIN, NO_ENV);
    expect(r.ok).toBe(true);
    expect(r.results[0]).toMatchObject({ ok: true, removed: ["MEMEX_SEARCH_MODE", "MEMRAIN_SEARCH_MODE"] });
    expect(await rows()).toEqual({});
    const again = await writeSettings(engine, [{ key: "MEMRAIN_SEARCH_MODE", value: null }], CLI, NO_ENV);
    expect(again.results[0]).toMatchObject({ ok: true, removed: [] });
    const { entries } = await listSettingsAudit(engine, {});
    expect(entries.map((e) => [e.action, e.old_value, e.new_value])).toEqual([["unset", "new", null]]);
  });

  it("the audit pages newest first by cursor and filters by key", async () => {
    for (let i = 0; i < 5; i++) {
      await writeSettings(engine, [{ key: "MEMRAIN_WORKER_DRAIN_MS", value: String(1000 + i) }], CLI, NO_ENV);
    }
    await writeSettings(engine, [{ key: "MEMRAIN_ALERT_SOURCE_UNREAD", value: "0" }], CLI, NO_ENV);
    const p1 = await listSettingsAudit(engine, { limit: 2, key: "MEMEX_WORKER_DRAIN_MS" });
    expect(p1.entries.map((e) => e.new_value)).toEqual(["1004", "1003"]);
    expect(p1.next_cursor).not.toBeNull();
    const p2 = await listSettingsAudit(engine, { limit: 10, key: "MEMRAIN_WORKER_DRAIN_MS", cursor: p1.next_cursor! });
    expect(p2.entries.map((e) => e.new_value)).toEqual(["1002", "1001", "1000"]);
    expect(p2.next_cursor).toBeNull();
  });
});

describe("settings_audit retention", () => {
  // Value: protects=the audit stays bounded without losing recent history; fails_when=the purge
  // drops rows inside 180 days or the newest 200; why_new=new table; seam=none
  it("keeps everything from the last 180 days and the newest 200 rows, deletes the rest", async () => {
    const insert = (n: number, days: number, key: string) => engine.query(
      `INSERT INTO settings_audit (at, actor, via, action, key)
       SELECT NOW() - make_interval(days => $2::int), 'cli', 'cli', 'set', $3 FROM generate_series(1, $1::int)`,
      [n, days, key],
    );
    await insert(50, 10, "MEMRAIN_RECENT");
    await insert(10, 300, "MEMRAIN_OLD_GONE");
    await insert(200, 300, "MEMRAIN_OLD_NEWEST");
    expect(await purgeSettingsAudit(engine)).toBe(10);
    const left = await engine.query<{ key: string; n: string }>(
      `SELECT key, count(*)::text AS n FROM settings_audit GROUP BY key ORDER BY key`,
    );
    expect(left.rows).toEqual([{ key: "MEMRAIN_OLD_NEWEST", n: "200" }, { key: "MEMRAIN_RECENT", n: "50" }]);
    expect(await purgeSettingsAudit(engine)).toBe(0);
  });

  it("runs in the cycle's purge phase", async () => {
    await engine.query(
      `INSERT INTO settings_audit (at, actor, via, action, key)
       SELECT NOW() - interval '900 days', 'cli', 'cli', 'set', 'MEMRAIN_X' FROM generate_series(1, 203)`,
    );
    const r = await purgePhase(engine);
    expect(r.purged_settings_audit).toBe(3);
    expect(r.errors).toEqual([]);
  });

  it("deletes nothing while the table holds 200 rows or fewer", async () => {
    await engine.query(
      `INSERT INTO settings_audit (at, actor, via, action, key)
       SELECT NOW() - interval '900 days', 'cli', 'cli', 'set', 'MEMRAIN_X' FROM generate_series(1, 200)`,
    );
    expect(await purgeSettingsAudit(engine)).toBe(0);
  });
});

describe("search tune --apply", () => {
  // Value: protects=a refused recommendation leaves none applied; fails_when=recommendations are
  // written one by one again; why_new=the shared write path can now refuse a pinned knob; seam=none
  it("applies its recommendations all-or-nothing", async () => {
    const rec = (cmd: string) => ({ knob: "x", current: "", suggested: "", reason: "", apply_command: cmd });
    process.env.MEMRAIN_RERANK = "";
    try {
      await expect(applyTuneRecommendations(engine, [
        rec("memrain config set MEMRAIN_SEARCH_MODE balanced"),
        rec("memrain config set MEMRAIN_RERANK 1"),
      ] as never)).rejects.toThrow("nothing was applied");
    } finally {
      delete process.env.MEMRAIN_RERANK;
    }
    expect(await rows()).toEqual({});
  });

  it("names as applied only what the settings writer stored", async () => {
    const rec = (cmd: string) => ({ knob: "x", current: "", suggested: "", reason: "", apply_command: cmd });
    const set = rec("memrain config set MEMRAIN_SEARCH_MODE balanced");
    expect(await applyTuneRecommendations(engine, [set, rec("run the reindex by hand")] as never)).toEqual([set] as never);
  });
});

describe("step-up is decided from the registry", () => {
  it("is needed when any changed key costs money, picks a model or is a guard", () => {
    expect(settingsStepUp(["MEMRAIN_ALERT_SOURCE_UNREAD"])).toBe(false);
    expect(settingsStepUp(["MEMRAIN_ALERT_SOURCE_UNREAD", "MEMRAIN_DAILY_BUDGET_USD"])).toBe(true);
    expect(settingsStepUp(["MEMRAIN_PUBLIC_WRITE"])).toBe(true);
    expect(settingsStepUp(["MEMRAIN_UTILITY_MODEL"])).toBe(true);
    expect(settingsStepUp(["MEMRAIN_NOT_A_KEY"])).toBe(true);
  });
});

describe("one write path", () => {
  // Value: protects=every production writer audits and validates; fails_when=a new caller writes
  // runtime_config directly; why_new=search tune and config wrote rows unaudited; seam=none
  it("no production code outside settings-write.ts writes runtime_config", () => {
    const src = join(import.meta.dir, "../src");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) {
          if (name !== "migrations" && name !== "migrations-down") walk(p);
          continue;
        }
        if (!p.endsWith(".ts")) continue;
        const rel = relative(src, p);
        if (rel === "core/settings-write.ts" || rel === "core/runtime-config.ts") continue;
        const text = readFileSync(p, "utf8");
        if (/\b(?:setRuntimeConfig|unsetRuntimeConfig\w*)\(/.test(text) || /(?:INSERT INTO|UPDATE|DELETE FROM)\s+runtime_config\b/.test(text)) {
          offenders.push(rel);
        }
      }
    };
    walk(src);
    expect(offenders).toEqual([]);
  });
});

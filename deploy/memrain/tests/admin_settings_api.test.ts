/**
 * GET /admin/api/settings and GET /admin/api/system behind the admin session:
 * the read-only Settings page's data. Pins that no secret value ever reaches
 * the response, that only the operator's admin session is let in, and that
 * the page still answers when the stored settings cannot be read.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { createAdminAuth } from "../src/http/admin.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { settingsRegistry } from "../src/core/settings-registry.ts";
import { putRuntimeConfigRow } from "./helpers/runtime-config-row.ts";
import { applyFreshInstallDefaults } from "../src/core/fresh-install.ts";
import { writeSettings } from "../src/core/settings-write.ts";
import { listDaemons } from "../src/core/daemons/registry.ts";
import { daemonCapKey } from "../src/core/daemons/caps.ts";
import { PAID_PATH_ROLES, paidPathWallet, spendPathCapKey } from "../src/core/budget.ts";
import { FACTS_SPEND_PATH } from "../src/core/facts-extract.ts";
import { BACKFILL_SPEND_PATH } from "../src/core/cycle/conversation-facts-backfill.ts";
import { CONNECTOR_FACTS_PHASE } from "../src/core/cycle/connector-facts.ts";
import { CONTEXTUAL_LLM_LABEL } from "../src/core/search/contextual-llm.ts";

const BOOT = "boot-secret";
const ORIGIN = "http://localhost:8080";
let tmp: string;
let storage: Storage;
let auth: ReturnType<typeof createAdminAuth>;
let cookie: string;
const touched: string[] = [];

let fresh = false;
let cooldownUntil: number | null = null;
const call = (path: string, init?: RequestInit, s: Storage = storage) =>
  handleAdminApi(new Request(`${ORIGIN}${path}`, init), new URL(`${ORIGIN}${path}`), {
    storage: s,
    requireAdmin: auth.requireAdmin,
    sessionFresh: async () => fresh,
    sessionCooldown: () => cooldownUntil,
  });
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, { method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

function setEnv(key: string, value: string): void {
  touched.push(key);
  process.env[key] = value;
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-admin-settings-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  auth = createAdminAuth({ bootstrapToken: BOOT });
  const login = await auth.handleAuthRoute(
    new Request(`${ORIGIN}/admin/login`, { method: "POST", body: JSON.stringify({ token: BOOT }) }),
    new URL(`${ORIGIN}/admin/login`),
  );
  cookie = (login!.headers.get("Set-Cookie") ?? "").split(";")[0]!;
});

afterEach(async () => {
  for (const k of touched.splice(0)) delete process.env[k];
  fresh = false;
  cooldownUntil = null;
  await storage.engine().query(`DELETE FROM runtime_config`);
  await storage.engine().query(`DELETE FROM settings_audit`);
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("GET /admin/api/settings", () => {
  it("401s without an admin session", async () => {
    expect((await call("/admin/api/settings"))?.status).toBe(401);
    expect((await call("/admin/api/system"))?.status).toBe(401);
  });

  it("401s for a member's /app session cookie", async () => {
    expect((await call("/admin/api/settings", { headers: { cookie: "memrain_app=member-session" } }))?.status).toBe(401);
  });

  it("returns every setting with its value and origin", async () => {
    setEnv("MEMRAIN_RERANK", "");
    await putRuntimeConfigRow(storage.engine(), "MEMRAIN_RERANK", "1");
    const res = (await call("/admin/api/settings", { headers: { cookie } }))!;
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json() as {
      settings: Array<{ key: string; origin: string; locked: boolean; dbValue: string | null; label: string; doc: string; domain: string }>;
      pending: string[];
      process: { started_at: string; supervised: boolean };
      database: string;
    };
    expect(body.database).toBe("ok");
    expect(body.settings.length).toBeGreaterThanOrEqual(settingsRegistry().length);
    expect(body.settings.find((s) => s.key === "MEMRAIN_RERANK")).toMatchObject({ origin: "env_empty", locked: true, dbValue: "1" });
    expect(body.settings.every((s) => s.label && s.doc && s.domain)).toBe(true);
    expect(Array.isArray(body.pending)).toBe(true);
    expect(typeof body.process.started_at).toBe("string");
    expect(typeof body.process.supervised).toBe("boolean");
  });

  it("never serializes a secret's value from the environment or the database", async () => {
    const secrets = settingsRegistry().filter((d) => d.class === "secret").map((d) => d.key);
    // Exactly these: a secret added without its class, or one dropped from the list, shows up here.
    expect(secrets).toEqual([
      "MEMRAIN_ADMIN_BOOTSTRAP", "MEMRAIN_CONNECTOR_KEK", "MEMRAIN_CONNECTOR_KEK_FILE", "MEMRAIN_CONTROL_URL",
      "MEMRAIN_GITHUB_TOKEN", "MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET", "MEMRAIN_INTERNAL_TOKEN",
      "MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET", "MEMRAIN_NOTIFY_WEBHOOK_SECRET", "MEMRAIN_NOTIFY_WEBHOOK_SECRET_FILE",
      "MEMRAIN_NOTIFY_WEBHOOK_URL", "MEMRAIN_POSTGRES_DIRECT_URL", "MEMRAIN_POSTGRES_URL", "MEMRAIN_PUBLIC_BEARER",
      "MEMRAIN_SLACK_OAUTH_CLIENT_SECRET",
    ]);
    for (const k of secrets) setEnv(k, `S3NTINEL-${k}`);
    await putRuntimeConfigRow(storage.engine(), "MEMEX_PUBLIC_BEARER", "S3NTINEL-ROW");
    const text = await (await call("/admin/api/settings", { headers: { cookie } }))!.text();
    expect(text).not.toContain("S3NTINEL");
    const body = JSON.parse(text) as { settings: Array<{ key: string; set?: boolean }> };
    expect(body.settings.find((s) => s.key === "MEMRAIN_PUBLIC_BEARER")?.set).toBe(true);
  });

  it("answers from the environment when the stored settings cannot be read", async () => {
    setEnv("MEMRAIN_RERANK", "1");
    const broken = { engine: () => ({ query: async () => { throw new Error("db down"); } }) } as unknown as Storage;
    const res = (await call("/admin/api/settings", { headers: { cookie } }, broken))!;
    expect(res.status).toBe(200);
    const body = await res.json() as { database: string; settings: Array<{ key: string; origin: string }> };
    expect(body.database).toBe("unavailable");
    expect(body.settings.find((s) => s.key === "MEMRAIN_RERANK")?.origin).toBe("env");
  });

  it("says when the environment turns stored settings off", async () => {
    setEnv("MEMRAIN_NO_DB_CONFIG", "1");
    const body = await (await call("/admin/api/settings", { headers: { cookie } }))!.json() as { database: string; pending: string[] };
    expect(body.database).toBe("disabled");
    expect(body.pending).toEqual([]);
  });

  it("reports the stored row's revision, which a write must name", async () => {
    await putRuntimeConfigRow(storage.engine(), "MEMRAIN_SEARCH_MODE", "balanced");
    const body = await (await call("/admin/api/settings", { headers: { cookie } }))!.json() as { settings: Array<{ key: string; dbRevision: number | null }> };
    expect(body.settings.find((s) => s.key === "MEMRAIN_SEARCH_MODE")?.dbRevision).toBe(0);
    expect(body.settings.find((s) => s.key === "MEMRAIN_RERANK")?.dbRevision).toBeNull();
  });
});

describe("GET /admin/api/settings: values the new-install defaults wrote", () => {
  it("labels a value as set at install until someone changes it", async () => {
    await applyFreshInstallDefaults(storage.engine(), {});
    type Row = { key: string; dbValue: string | null; setAtInstall?: boolean };
    const read = async () => ((await (await call("/admin/api/settings", { headers: { cookie } }))!.json()) as { settings: Row[] }).settings;
    const before = await read();
    expect(before.find((x) => x.key === "MEMRAIN_CHAT")).toMatchObject({ dbValue: "1", setAtInstall: true });
    expect(before.find((x) => x.key === "MEMRAIN_RERANK")?.setAtInstall).toBeUndefined();
    await writeSettings(storage.engine(), [{ key: "MEMRAIN_CHAT", value: "0" }], { via: "cli", who: "operator" }, { env: {} });
    const after = await read();
    expect(after.find((x) => x.key === "MEMRAIN_CHAT")?.setAtInstall).toBeUndefined();
    expect(after.find((x) => x.key === "MEMRAIN_DAEMONS")).toMatchObject({ setAtInstall: true });
  });
});

describe("GET /admin/api/settings: the System block and the caps", () => {
  type Row = { key: string; default: string | null; scope: string; origin: string };
  const settingsOf = async () => await (await call("/admin/api/settings", { headers: { cookie } }))!.json() as {
    settings: Row[];
    process: { version: string; supervised: boolean };
    safe_boot: { safe_mode: boolean; known_good_at: string | null; known_good_revision: number | null } | null;
  };

  it("reports the running version stamp beside the start time", async () => {
    setEnv("MEMRAIN_VERSION", "v0.45.0-2-gc83fb5d");
    expect((await settingsOf()).process.version).toBe("v0.45.0-2-gc83fb5d");
  });

  it("reports the last known-good settings revision", async () => {
    await storage.engine().query(`UPDATE settings_boot SET known_good_at = NOW(), known_good_revision = 7 WHERE id = 1`);
    try {
      expect((await settingsOf()).safe_boot).toMatchObject({ safe_mode: false, known_good_revision: 7 });
    } finally {
      await storage.engine().query(`UPDATE settings_boot SET known_good_at = NULL, known_good_revision = NULL WHERE id = 1`);
    }
  });

  it("lists a day and a run cap for every paid daemon, with the daemon's own default", async () => {
    const rows = (await settingsOf()).settings;
    for (const d of listDaemons().filter((x) => x.paid)) {
      const day = rows.find((r) => r.key === daemonCapKey(d.name, "DAY"));
      const run = rows.find((r) => r.key === daemonCapKey(d.name, "RUN"));
      expect(day).toMatchObject({ scope: "per_daemon", origin: "default", default: d.defaultCapUsdPerDay === undefined ? "off" : String(d.defaultCapUsdPerDay) });
      expect(run).toMatchObject({ scope: "per_daemon", default: d.defaultCapUsdPerRun === undefined ? "off" : String(d.defaultCapUsdPerRun) });
    }
    expect(listDaemons().some((x) => x.paid)).toBe(true);
  });

  it("lists a day cap for every paid path that predates the wallet, at the key the path reads", async () => {
    const rows = (await settingsOf()).settings;
    expect([...PAID_PATH_ROLES].sort()).toEqual([BACKFILL_SPEND_PATH, CONNECTOR_FACTS_PHASE, CONTEXTUAL_LLM_LABEL, "deep-synth", FACTS_SPEND_PATH].sort());
    for (const role of PAID_PATH_ROLES) {
      const key = spendPathCapKey(role);
      expect(paidPathWallet(role, { [key]: "1.5" }).dayCapUsd).toBe(1.5);
      expect(rows.find((r) => r.key === key)).toMatchObject({ scope: "per_spend_path", origin: "default", default: "off" });
    }
  });

  it("lists a stored cap once, with its stored value waiting for a restart", async () => {
    const key = spendPathCapKey("deep-synth");
    await putRuntimeConfigRow(storage.engine(), key, "2");
    expect((await settingsOf()).settings.filter((r) => r.key === key)).toEqual([expect.objectContaining({ dbValue: "2", pendingRestart: true, default: "off" })]);
  });
});

describe("POST /admin/api/settings", () => {
  const low = { key: "MEMRAIN_ALERT_JOBS_FAILING", value: "0", expected_revision: null };
  const paid = { key: "MEMRAIN_DAILY_BUDGET_USD", value: "3", expected_revision: null };

  // Value: protects=the gates in front of the write path (session, same origin, cooldown, step-up
  // decided from the registry); fails_when=any gate is dropped or the step-up trusts the request;
  // why_new=the page was read-only; seam=sessionFresh/sessionCooldown deps (the real passkey step-up
  // has its own tests)
  it("401s without a session", async () => {
    const res = (await call("/admin/api/settings", { method: "POST", headers: { origin: ORIGIN }, body: JSON.stringify({ changes: [low] }) }))!;
    expect(res.status).toBe(401);
  });

  it("refuses a cross-origin POST", async () => {
    expect((await post("/admin/api/settings", { changes: [low] }, { origin: "https://evil.example" }))!.status).toBe(403);
  });

  it("refuses a session still in its post-enroll cooldown", async () => {
    cooldownUntil = Date.now() + 60_000;
    const res = (await post("/admin/api/settings", { changes: [low] }))!;
    expect(res.status).toBe(403);
    expect((await res.json() as { error: string }).error).toBe("cooldown");
  });

  it("a low-risk key saves without a step-up and is audited as the admin", async () => {
    const res = (await post("/admin/api/settings", { changes: [low] }))!;
    expect(res.status).toBe(200);
    const body = await res.json() as { ok: boolean; results: Array<{ key: string; ok: boolean; applied: string }> };
    expect(body.results).toEqual([expect.objectContaining({ key: "MEMRAIN_ALERT_JOBS_FAILING", ok: true, applied: "restart" })]);
    const audit = await (await call("/admin/api/settings/audit", { headers: { cookie } }))!.json() as { entries: Array<{ key: string; via: string; actor: string; new_value: string }>; next_cursor: string | null };
    expect(audit.entries[0]).toMatchObject({ key: "MEMRAIN_ALERT_JOBS_FAILING", via: "admin", actor: "admin", new_value: "0" });
  });

  it("a key that costs money needs a fresh step-up, whatever else the batch holds", async () => {
    const refused = (await post("/admin/api/settings", { changes: [low, paid] }))!;
    expect(refused.status).toBe(403);
    expect((await refused.json() as { error: string }).error).toBe("reauth_required");
    fresh = true;
    expect((await post("/admin/api/settings", { changes: [low, paid] }))!.status).toBe(200);
  });

  it("loosening a guard is refused even after a step-up", async () => {
    fresh = true;
    const res = (await post("/admin/api/settings", { changes: [{ key: "MEMRAIN_PUBLIC_WRITE", value: "1", expected_revision: null }] }))!;
    expect(res.status).toBe(409);
    const body = await res.json() as { ok: boolean; results: Array<{ error: string; message: string }> };
    expect(body.ok).toBe(false);
    expect(body.results[0]!.error).toBe("guard_loosen_refused");
  });

  it("an env-locked key is refused with the reason", async () => {
    // The test preload sets MEMRAIN_ALERT_SOURCE_UNREAD=0 in the environment.
    const res = (await post("/admin/api/settings", { changes: [{ key: "MEMRAIN_ALERT_SOURCE_UNREAD", value: "1", expected_revision: null }] }))!;
    expect(res.status).toBe(409);
    expect((await res.json() as { results: Array<{ error: string }> }).results[0]!.error).toBe("locked");
  });

  it("an invalid value is a 400 and a stale revision a 409 with the current value", async () => {
    const bad = (await post("/admin/api/settings", { changes: [{ key: "MEMRAIN_WORKER_DRAIN_MS", value: "soon", expected_revision: null }] }))!;
    expect(bad.status).toBe(400);
    await putRuntimeConfigRow(storage.engine(), "MEMRAIN_ALERT_JOBS_FAILING", "1");
    const stale = (await post("/admin/api/settings", { changes: [low] }))!;
    expect(stale.status).toBe(409);
    expect((await stale.json() as { results: Array<{ error: string; current: { value: string } }> }).results[0]).toMatchObject({ error: "conflict", current: { value: "1" } });
  });

  it("refuses a malformed body: no expected revision, a duplicate key, too many changes", async () => {
    for (const changes of [
      [{ key: "MEMRAIN_ALERT_JOBS_FAILING", value: "0" }],
      [low, low],
      [low, { ...low, key: "MEMEX_ALERT_JOBS_FAILING" }],
      Array.from({ length: 51 }, (_, i) => ({ key: `MEMRAIN_K${i}`, value: "1", expected_revision: null })),
      [],
      [{ key: 5, value: "1", expected_revision: null }],
    ]) {
      expect((await post("/admin/api/settings", { changes }))!.status).toBe(400);
    }
  });

  it("a write never answers with a secret's value", async () => {
    setEnv("MEMRAIN_PUBLIC_BEARER", "S3NTINEL-BEARER");
    const text = await (await post("/admin/api/settings", { changes: [{ key: "MEMRAIN_PUBLIC_BEARER", value: "x", expected_revision: null }] }))!.text();
    expect(text).not.toContain("S3NTINEL");
  });
});

describe("GET /admin/api/system", () => {
  it("reports when this process started and whether a supervisor restarts it", async () => {
    setEnv("MEMRAIN_VERSION", "v9.9.9");
    const res = (await call("/admin/api/system", { headers: { cookie } }))!;
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(["boot_id", "started_at", "supervised", "version"]);
    expect(body.version).toBe("v9.9.9");
    expect(body.supervised).toBe(false);
  });

  it("reads the supervisor flag the way every flag is read", async () => {
    setEnv("MEMRAIN_SUPERVISED", "true");
    const body = await (await call("/admin/api/system", { headers: { cookie } }))!.json() as { supervised: boolean };
    expect(body.supervised).toBe(true);
  });
});

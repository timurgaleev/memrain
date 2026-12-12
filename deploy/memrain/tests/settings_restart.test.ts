/**
 * Restart Memrain from the admin: POST /admin/api/system/restart.
 *
 * Pins that only the operator's admin session with a fresh passkey step-up,
 * from our own origin and outside a post-enroll cooldown, can ask; that a
 * brain with no supervisor to bring it back refuses; that the limit (one per
 * 2 minutes, six per hour) is read from settings_audit, so a restart cannot
 * reset it; that each accepted request leaves a restart_requested audit row
 * naming the pending settings; and that the process is asked to exit only
 * after the 202 has been built.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { createAdminAuth } from "../src/http/admin.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { requestRestart, RESTART_EXIT_DELAY_MS } from "../src/core/settings-boot.ts";
import { putRuntimeConfigRow } from "./helpers/runtime-config-row.ts";

const BOOT = "boot-secret";
const ORIGIN = "http://localhost:8080";
const PATH = "/admin/api/system/restart";
let tmp: string;
let storage: Storage;
let auth: ReturnType<typeof createAdminAuth>;
let cookie: string;
let fresh = false;
let cooldownUntil: number | null = null;
let exits = 0;

const call = (init: RequestInit) =>
  handleAdminApi(new Request(`${ORIGIN}${PATH}`, init), new URL(`${ORIGIN}${PATH}`), {
    storage,
    requireAdmin: auth.requireAdmin,
    sessionFresh: async () => fresh,
    sessionCooldown: () => cooldownUntil,
    restartProcess: () => { exits++; },
  });
const post = (headers: Record<string, string> = {}) =>
  call({ method: "POST", headers: { cookie, origin: ORIGIN, "content-type": "application/json", ...headers }, body: "{}" });

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-settings-restart-"));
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
  delete process.env.MEMRAIN_SUPERVISED;
  fresh = false;
  cooldownUntil = null;
  exits = 0;
  await storage.engine().query(`DELETE FROM settings_audit`);
  await storage.engine().query(`DELETE FROM runtime_config`);
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function requestedAt(agoS: number, completed = true): Promise<void> {
  const id = `old-${Math.random()}`;
  await storage.engine().query(
    `INSERT INTO settings_audit (actor, via, action, request_id, at) VALUES ('admin', 'admin', 'restart_requested', $1, NOW() - make_interval(secs => $2))`,
    [id, agoS],
  );
  if (completed) {
    await storage.engine().query(
      `INSERT INTO settings_audit (actor, via, action, request_id, at) VALUES ('boot', 'boot', 'restart_completed', $1, NOW() - make_interval(secs => $2))`,
      [id, agoS - 5],
    );
  }
}

describe("requestRestart", () => {
  const engine = () => storage.engine();

  it("refuses when no supervisor would bring Memrain back", async () => {
    expect(await requestRestart(engine(), { supervised: false })).toEqual({ ok: false, error: "not_supervised" });
    expect((await engine().query(`SELECT 1 FROM settings_audit`)).rows).toHaveLength(0);
  });

  it("records the request with the pending settings by name, never their values", async () => {
    const r = await requestRestart(engine(), { supervised: true, pending: ["MEMRAIN_RERANK", "MEMRAIN_JOB_CONCURRENCY"] });
    expect(r.ok).toBe(true);
    const a = await engine().query<{ action: string; via: string; new_redacted: string; request_id: string }>(
      `SELECT action, via, new_redacted, request_id FROM settings_audit`,
    );
    expect(a.rows).toEqual([{ action: "restart_requested", via: "admin", new_redacted: "MEMRAIN_RERANK,MEMRAIN_JOB_CONCURRENCY", request_id: (r as { requestId: string }).requestId }]);
  });

  // Value: protects=a stolen session cannot restart-loop the brain; fails_when=the limit is kept in memory
  // or the windows change; why_new=new; seam=none
  it("refuses a second request while one is in flight, and within 2 minutes of the last", async () => {
    expect((await requestRestart(engine(), { supervised: true })).ok).toBe(true);
    expect(await requestRestart(engine(), { supervised: true })).toMatchObject({ ok: false, error: "in_flight" });
    await engine().query(`DELETE FROM settings_audit`);
    await requestedAt(60);
    const r = await requestRestart(engine(), { supervised: true });
    expect(r).toMatchObject({ ok: false, error: "rate_limited" });
    expect((r as { retryAfterS: number }).retryAfterS).toBeGreaterThan(55);
    expect((r as { retryAfterS: number }).retryAfterS).toBeLessThanOrEqual(60);
  });

  it("refuses the seventh request within an hour", async () => {
    for (const ago of [3500, 3000, 2400, 1800, 1200, 600]) await requestedAt(ago);
    const r = await requestRestart(engine(), { supervised: true });
    expect(r).toMatchObject({ ok: false, error: "rate_limited" });
    expect((r as { retryAfterS: number }).retryAfterS).toBeGreaterThan(90);
    expect((r as { retryAfterS: number }).retryAfterS).toBeLessThanOrEqual(100);
  });

  it("allows one again once the windows have passed", async () => {
    for (const ago of [4000, 3000, 2400, 1800, 1200, 600]) await requestedAt(ago);
    expect((await requestRestart(engine(), { supervised: true })).ok).toBe(true);
  });
});

describe("POST /admin/api/system/restart", () => {
  it("401s without an admin session, and for a member's /app cookie", async () => {
    expect((await call({ method: "POST", headers: { origin: ORIGIN }, body: "{}" }))?.status).toBe(401);
    expect((await call({ method: "POST", headers: { origin: ORIGIN, cookie: "memrain_app=member" }, body: "{}" }))?.status).toBe(401);
  });

  it("403s a cross-origin request", async () => {
    fresh = true;
    expect((await post({ origin: "https://evil.example" }))?.status).toBe(403);
    expect(exits).toBe(0);
  });

  it("403s a session in its post-enroll cooldown", async () => {
    fresh = true;
    cooldownUntil = Date.now() + 60_000;
    expect((await post())?.status).toBe(403);
  });

  it("needs a fresh passkey step-up", async () => {
    process.env.MEMRAIN_SUPERVISED = "1";
    const res = (await post())!;
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "reauth_required" });
    expect(exits).toBe(0);
  });

  it("409s when not supervised, and does not exit", async () => {
    fresh = true;
    const res = (await post())!;
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("not_supervised");
    await Bun.sleep(RESTART_EXIT_DELAY_MS + 100);
    expect(exits).toBe(0);
  });

  it("202s, then asks the process to exit once, after the response", async () => {
    process.env.MEMRAIN_SUPERVISED = "1";
    fresh = true;
    await putRuntimeConfigRow(storage.engine(), "MEMRAIN_RERANK", "1");
    const res = (await post())!;
    expect(res.status).toBe(202);
    const body = await res.json() as { request_id: string; pending: string[] };
    expect(body.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.pending).toContain("MEMRAIN_RERANK");
    expect(exits).toBe(0);
    await Bun.sleep(RESTART_EXIT_DELAY_MS + 100);
    expect(exits).toBe(1);
  });

  it("429s with Retry-After inside the 2-minute window", async () => {
    process.env.MEMRAIN_SUPERVISED = "1";
    fresh = true;
    await requestedAt(30);
    const res = (await post())!;
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(80);
    expect(exits).toBe(0);
  });

  it("answers GET with 405", async () => {
    expect((await call({ headers: { cookie } }))?.status).toBe(405);
  });
});

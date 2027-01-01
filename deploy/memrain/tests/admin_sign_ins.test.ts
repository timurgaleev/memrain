/**
 * A sign-in to Admin over a restart of the server (core/admin-sign-ins.ts, http/admin.ts admit): it stays, and one that
 * was ended never comes back. The passkey cases are in admin_passkey_flow.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { createAdminAuth, type AdminAuth } from "../src/http/admin.ts";
import { startServer } from "../src/http/server.ts";

const BOOT = "boot-secret-0123456789-abcdefghij-xyz";
const ORIGIN = "https://brain.example.com";
let tmp: string;
let storage: Storage;
let auth: AdminAuth;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-sign-ins-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(async () => {
  await storage.engine().query(`DELETE FROM admin_sign_ins`);
  auth = await started();
});

/** `serve` counts each start (core/settings-boot.ts), a release from before the table too. */
const count = () => storage.engine().query(`UPDATE settings_boot SET last_boot_id = gen_random_uuid()::text WHERE id = 1`);
async function started(secret: string | null = BOOT): Promise<AdminAuth> {
  await count();
  const a = createAdminAuth({ bootstrapToken: secret ?? `made-at-start-${Math.random()}`, ...(secret === null ? { bootstrapGenerated: true } : {}), publicUrl: ORIGIN, storage });
  await a.startSignIns();
  return a;
}

// A POST without an Origin: no browser sent it, so the check for another site's page does not apply.
const req = (path: string, cookie = "", body?: unknown) => new Request(`http://localhost:8080${path}`, {
  method: body === undefined ? "GET" : "POST", headers: { cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const ask = async (a: AdminAuth, path: string, cookie: string, body: unknown = {}) => (await a.handleAuthRoute(req(path, cookie, body), new URL(`http://localhost:8080${path}`)))!;
const cookieOf = (res: Response) => res.headers.getSetCookie().find((c) => /^memrain_admin=[0-9a-f]/.test(c))?.split(";")[0] ?? null;
async function signIn(a: AdminAuth, token = BOOT): Promise<string> {
  const res = await ask(a, "/admin/login", "", { token });
  expect(res.status).toBe(200);
  return cookieOf(res)!;
}
/** What the server does with every request: read the sign-in, then ask. */
async function signedIn(a: AdminAuth, cookie: string): Promise<boolean> {
  const r = req("/admin/api/stats", cookie);
  await a.admit(r);
  return a.requireAdmin(r);
}
const broken = async (pattern: RegExp, run: () => Promise<void>) => {
  const real = storage.engine.bind(storage);
  const wrap = (e: ReturnType<typeof real>): ReturnType<typeof real> => new Proxy(e, {
    get(t, p) {
      if (p === "query") return async (sql: string, params?: unknown[]) => { if (pattern.test(sql)) throw new Error("injected failure"); return t.query(sql, params as never); };
      if (p === "transaction") return (fn: (tx: typeof t) => Promise<unknown>) => t.transaction((tx) => fn(wrap(tx)));
      const v = (t as unknown as Record<string | symbol, unknown>)[p];
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  storage.engine = () => wrap(real());
  try { await run(); } finally { storage.engine = real; }
};

describe("a restart", () => {
  // Value: protects=an update of the server signs the owner out no more; fails_when=the sign-in lives in memory only, with the secret or with a one-time link.
  it("keeps a sign-in made with the secret and one made with a link", async () => {
    const secret = await signIn(auth);
    const r = new Request("http://localhost:8080/admin/api/issue-magic-link", { method: "POST", headers: { authorization: `Bearer ${BOOT}` } });
    const { url } = (await (await auth.handleAuthRoute(r, new URL(r.url)))!.json()) as { url: string };
    const path = new URL(url).pathname;
    const link = cookieOf((await auth.handleAuthRoute(req(path), new URL(`http://localhost:8080${path}`)))!)!;
    for (let i = 0; i < 2; i += 1) {
      auth = await started();
      expect([await signedIn(auth, secret), await signedIn(auth, link), await signedIn(auth, `memrain_admin=${"0".repeat(64)}`)]).toEqual([true, true, false]);
    }
  });

  it("works through the running server, the first request after the start included", async () => {
    const open = () => startServer({ host: "127.0.0.1", port: 0, storage, publicBearerToken: "pub-bearer-for-test", adminBootstrapToken: BOOT, internalToken: "internal-token-for-test" });
    const first = open();
    const at = (s: typeof first, path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${s.port}${path}`, init);
    const cookie = cookieOf(await at(first, "/admin/login", { method: "POST", body: JSON.stringify({ token: BOOT }) }))!;
    await first.stop();
    await count();
    const second = open();
    try {
      expect((await at(second, "/admin/api/stats", { headers: { cookie } })).status).toBe(200);
      expect((await at(second, "/admin/api/stats")).status).toBe(401);
      await broken(/FROM admin_sign_ins/, async () => {
        expect((await at(second, "/admin/api/stats", { headers: { cookie } })).status).toBe(503);
      });
      expect((await at(second, "/admin/api/stats", { headers: { cookie } })).status).toBe(200);
    } finally {
      await second.stop();
    }
  });

  it("keeps the hash of the cookie, never the cookie", async () => {
    const id = (await signIn(auth)).split("=")[1]!;
    const rows = JSON.stringify((await storage.engine().query(`SELECT * FROM admin_sign_ins`)).rows);
    expect(rows).toContain(createHash("sha256").update(id).digest("hex"));
    expect(rows).not.toContain(id);
    expect(rows).not.toContain(BOOT);
  });
});

describe("a sign-in that was ended never comes back", () => {
  // Value: protects=ending a sign-in is final; fails_when=the row stays behind a sign-out, a new secret, or a release that does not know the table.
  it("after a sign-out, and after signing out everywhere", async () => {
    const [one, two, three] = [await signIn(auth), await signIn(auth), await signIn(auth)];
    expect((await ask(auth, "/admin/api/sign-out", one)).status).toBe(200);
    auth = await started();
    expect([await signedIn(auth, one), await signedIn(auth, two)]).toEqual([false, true]);
    // `three` was not seen since the restart; it is counted and ended all the same.
    expect(await (await ask(auth, "/admin/api/sign-out-everywhere", two)).json()).toEqual({ revoked_sessions: 2 });
    auth = await started();
    expect([await signedIn(auth, two), await signedIn(auth, three)]).toEqual([false, false]);
  });

  it("when everybody is signed out while a link is being used", async () => {
    const owner = await signIn(auth);
    const r = new Request("http://localhost:8080/admin/api/issue-magic-link", { method: "POST", headers: { authorization: `Bearer ${BOOT}` } });
    const path = new URL(((await (await auth.handleAuthRoute(r, new URL(r.url)))!.json()) as { url: string }).url).pathname;
    const open = () => auth.handleAuthRoute(req(path), new URL(`http://localhost:8080${path}`));
    const real = storage.engine.bind(storage);
    let first = true;
    storage.engine = () => new Proxy(real(), {
      get(t, p) {
        if (p === "query") return async (sql: string, params?: unknown[]) => {
          if (first && /INSERT INTO admin_sign_ins/.test(sql)) { first = false; expect((await ask(auth, "/admin/api/sign-out-everywhere", owner)).status).toBe(200); }
          return t.query(sql, params as never);
        };
        const v = (t as unknown as Record<string | symbol, unknown>)[p];
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    try { expect(cookieOf((await open())!)).toBeNull(); } finally { storage.engine = real; }
    expect(first).toBe(false);
    expect((await storage.engine().query(`SELECT 1 FROM admin_sign_ins`)).rows).toEqual([]);
    expect((await open())!.status).toBe(401);
  });

  it("after the secret changed, also when the old one is set again", async () => {
    const cookie = await signIn(auth);
    auth = await started("another-secret-0123456789-abcdefghij");
    expect(await signedIn(auth, cookie)).toBe(false);
    auth = await started();
    expect(await signedIn(auth, cookie)).toBe(false);
  });

  it("stays while the server makes its own secret at each start, and ends once the owner sets one", async () => {
    auth = createAdminAuth({ bootstrapToken: "made-at-start", bootstrapGenerated: true, publicUrl: ORIGIN, storage });
    const cookie = await signIn(auth, "made-at-start");
    auth = await started(null);
    expect(await signedIn(auth, cookie)).toBe(true);
    expect(await signedIn(await started(), cookie)).toBe(false);
  });

  it("after a release that does not know the table ran in between", async () => {
    const cookie = await signIn(auth);
    await count();
    auth = await started();
    expect(await signedIn(auth, cookie)).toBe(false);
  });

  it("after its time", async () => {
    const cookie = await signIn(auth);
    await storage.engine().query(`UPDATE admin_sign_ins SET expires_at = now() - interval '1 second'`);
    expect(await signedIn(await started(), cookie)).toBe(false);
  });

  it("in another process on the same brain", async () => {
    const cookie = await signIn(auth);
    const other = createAdminAuth({ bootstrapToken: BOOT, publicUrl: ORIGIN, storage });
    expect(await signedIn(other, cookie)).toBe(true);
    await ask(auth, "/admin/api/sign-out", cookie);
    expect(await signedIn(other, cookie)).toBe(false);
  });
});

describe("a store that fails means signed out", () => {
  // Value: protects=nobody is let in on a sign-in that cannot be checked or ended later; fails_when=the memory answers instead, or a failed sign-out says it worked.
  it("no sign-in that cannot be written", async () => {
    await broken(/INSERT INTO admin_sign_ins/, async () => {
      const res = await ask(auth, "/admin/login", "", { token: BOOT });
      expect({ status: res.status, cookie: cookieOf(res) }).toEqual({ status: 503, cookie: null });
    });
  });

  it("no entry while it cannot be read, and entry again after that", async () => {
    const cookie = await signIn(auth);
    await broken(/FROM admin_sign_ins/, async () => {
      const r = req("/admin/api/stats", cookie);
      expect(await auth.admit(r)).toBe(false);
      expect(auth.requireAdmin(r)).toBe(false);
    });
    expect(await signedIn(auth, cookie)).toBe(true);
  });

  it("a sign-out that cannot be written says so, and the person can press it again", async () => {
    const cookie = await signIn(auth);
    const other = await signIn(auth);
    await broken(/DELETE FROM admin_sign_ins/, async () => {
      for (const path of ["/admin/api/sign-out", "/admin/api/sign-out-everywhere"]) {
        const res = await ask(auth, path, cookie);
        expect({ path, status: res.status, cleared: res.headers.getSetCookie().length }).toEqual({ path, status: 503, cleared: 0 });
      }
    });
    expect((await ask(auth, "/admin/api/sign-out-everywhere", cookie)).status).toBe(200);
    expect([await signedIn(auth, cookie), await signedIn(auth, other)]).toEqual([false, false]);
  });
});

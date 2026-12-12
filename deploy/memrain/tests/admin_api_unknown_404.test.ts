/**
 * An unknown admin data route answers 404, never the SPA's index.html. The
 * team routes (members, groups, spend per person) are not in this edition;
 * through the SPA fallback they would have answered 200 with HTML.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { startServer, type ServerHandle } from "../src/http/server.ts";
import type { Storage } from "../src/core/storage.ts";

const PUBLIC = "https://brain.example.test";
const HOST = "brain.example.test";
const BOOT = `boot-${randomBytes(12).toString("hex")}`;
const SPA = { "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors", "sec-fetch-dest": "empty" };

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`unknown admin data routes (${name})`, () => {
  let server: ServerHandle | null = null;
  let db: { storage: Storage; close: () => Promise<void> } | null = null;

  afterEach(async () => {
    if (server) await server.stop();
    server = null;
    if (db) await db.close();
    db = null;
  });

  // Value: protects=a removed admin route cannot look alive; fails_when=GET /admin/api/<unknown> falls through to the
  // SPA's index.html again; why_new=the team routes were removed from this edition; seam=startServer over HTTP
  it("answers 404 for removed team routes and any unknown data path", async () => {
    db = await open();
    const port = await freePort();
    server = startServer({ host: "127.0.0.1", port, storage: db.storage, mcpEnabled: false, adminBootstrapToken: BOOT, publicUrl: PUBLIC });
    // A signed-in admin: an anonymous request is refused before routing.
    const login = await fetch(`http://127.0.0.1:${port}/admin/login`, {
      method: "POST",
      headers: { host: HOST, ...SPA, origin: PUBLIC, "content-type": "application/json" },
      body: JSON.stringify({ token: BOOT }),
    });
    expect(login.status).toBe(200);
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
    for (const path of ["/admin/api/spend/people", "/admin/api/members", "/admin/api/groups", "/admin/api/no-such-route"]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: { host: HOST, ...SPA, cookie } });
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type") ?? "").not.toContain("text/html");
    }
  });
});

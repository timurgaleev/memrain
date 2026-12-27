/**
 * The Connections page's Google Drive folder exclusion: GET drive-folders lists
 * the folders under a parent (My Drive's root by default) with which are left
 * out; POST saves the whole excluded set as a scope change, which raises the
 * account's drive_scope_revision and turns its stored cursor into a relist in
 * the same transaction. GET drive-scope reports how many items that relist
 * holds, and POST drive-scope/confirm releases only the holds of the current
 * revision. The same gates as the shared drive picker apply. Both engines; no
 * request leaves the process.
 */
import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { GOOGLE_ACCESS_TOKEN, GOOGLE_REFRESH_TOKEN } from "./helpers/google-calendar-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, getAccount, setAccountStatus, storeCredential, type ConnectorAccount } from "../src/core/connectors/accounts.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import { GOOGLE_DRIVE_READONLY, googleProvider } from "../src/core/connectors/google/provider.ts";
import { DRIVE_STREAM, parseDriveCursor } from "../src/core/connectors/google/drive.ts";
import { readCursor, writeCursor } from "../src/core/connectors/sync-store.ts";
import { handleAdminConnectors, type AdminConnectorDeps } from "../src/http/admin-connectors.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";

const kek = kekFromBytes(randomBytes(32));
const ORIGIN = "https://brain.example.test";
const OWNER = "owner@example.test";
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: "env-client.apps.googleusercontent.com",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-client-secret-value",
};
const FOLDER = "application/vnd.google-apps.folder";

interface Call { url: URL; method: string }
interface World { tree: Record<string, Array<{ id: string; name: string }>>; calls: Call[] }

/** Drive's files.list for the folders under one parent. */
function driveFetch(world: World): FetchFn {
  return async (raw, init) => {
    const url = new URL(raw);
    world.calls.push({ url, method: init.method ?? "GET" });
    if (new Headers(init.headers).get("authorization") !== `Bearer ${GOOGLE_ACCESS_TOKEN}`) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (url.origin !== "https://www.googleapis.com" || url.pathname !== "/drive/v3/files") return Response.json({ error: { code: 404 } }, { status: 404 });
    const m = /^'([\w-]+)' in parents and mimeType = '([^']+)' and trashed = false$/.exec(url.searchParams.get("q") ?? "");
    if (!m || m[2] !== FOLDER) return Response.json({ error: { code: 400 } }, { status: 400 });
    return Response.json({ files: world.tree[m[1]!] ?? [] });
  };
}

function deps(storage: Storage, world: World, extra: Partial<AdminConnectorDeps> = {}): AdminConnectorDeps {
  const providers = new ProviderRegistry();
  providers.register(googleProvider());
  return {
    storage,
    publicUrl: ORIGIN,
    adminSessionId: () => "sess-1",
    status: () => ({ enabled: true, kekId: kek.id, reason: null }),
    kek: () => kek,
    providers,
    fetch: driveFetch(world),
    env: ENV,
    ...extra,
  };
}

const get = (path: string) => new Request(`${ORIGIN}${path}`);
const post = (path: string, body: unknown) =>
  new Request(`${ORIGIN}${path}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) });

async function call(req: Request, d: AdminConnectorDeps): Promise<Response> {
  const res = await handleAdminConnectors(req, new URL(req.url), d);
  if (!res) throw new Error(`route not handled: ${req.method} ${req.url}`);
  return res;
}

async function googleAccount(engine: Engine, config: Record<string, unknown> = {}, services = ["drive"]): Promise<ConnectorAccount> {
  await registerSource(engine, { id: "gdrive", kind: "drive", pathPrefix: "drive/" });
  const account = await createAccount(engine, {
    sourceId: "gdrive", provider: "google", services, principalRef: "admin:operator", accountLabel: OWNER, config,
  });
  await storeCredential(engine, kek, account, { access_token: GOOGLE_ACCESS_TOKEN, refresh_token: GOOGLE_REFRESH_TOKEN }, {
    scopes: [GOOGLE_DRIVE_READONLY], expiresAt: null,
  });
  return account;
}

const world = (): World => ({
  tree: { root: [{ id: "fZeta", name: "Zeta" }, { id: "fCode", name: "code" }, { id: "fAlpha", name: "Alpha" }], fCode: [{ id: "fSrc", name: "src" }] },
  calls: [],
});
const folders = (id: string, parent?: string) => `/admin/api/connectors/accounts/${id}/drive-folders${parent ? `?parent=${encodeURIComponent(parent)}` : ""}`;
const scope = (id: string) => `/admin/api/connectors/accounts/${id}/drive-scope`;
const count = async (e: Engine, accountId: string, state: string) =>
  Number((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM connector_items WHERE account_id = $1 AND held_reason = $2`, [accountId, state])).rows[0]!.n);
const DELTA = JSON.stringify({ v: 1, mode: "delta", token: "tok-5", pageToken: null, since: null, listedAt: "2026-12-01T00:00:00.000Z", incomplete: false, formats: 2 });

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`admin Google Drive folder exclusion (${name})`, () => {
  // Value: protects=the folder tree the owner picks from, with the saved exclusions ticked; fails_when=the query
  // lists files or another parent, the order is unstable, a token reaches the response, or a request is not a GET.
  it("lists the folders under a parent, sorted, with the excluded ones marked and no token", async () => {
    const db = await open();
    try {
      const account = await googleAccount(db.storage.engine(), { drive_excluded_folders: ["fCode"] });
      const w = world();
      const res = await call(get(folders(account.id)), deps(db.storage, w));
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(GOOGLE_ACCESS_TOKEN);
      expect(text).not.toContain(GOOGLE_REFRESH_TOKEN);
      expect(JSON.parse(text)).toEqual({
        parent: "root",
        complete: true,
        folders: [
          { id: "fAlpha", name: "Alpha", excluded: false },
          { id: "fCode", name: "code", excluded: true },
          { id: "fZeta", name: "Zeta", excluded: false },
        ],
        excluded: ["fCode"],
        revision: 0,
        max: 200,
      });
      const sub = await (await call(get(folders(account.id, "fCode")), deps(db.storage, w))).json() as { folders: unknown[] };
      expect(sub.folders).toEqual([{ id: "fSrc", name: "src", excluded: false }]);
      expect(w.calls.every(c => c.method === "GET")).toBe(true);
      expect((await call(get(folders(account.id, "x' or name contains 'y")), deps(db.storage, w))).status).toBe(400);
      expect(w.calls.length).toBe(2);
    } finally { await db.close(); }
  });

  // Value: protects=saving exclusions as one scope change (config, revision and a relist cursor together), an
  // unchanged set changing nothing and a removal relisting again; fails_when=the cursor is not reset, the revision
  // does not move, other settings are lost, or an invalid or oversized set is saved.
  it("saves a changed set as a scope change that relists, and leaves an unchanged set alone", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await googleAccount(e, { keep: "me" });
      await writeCursor(e, account.id, DRIVE_STREAM, DELTA);
      const w = world();

      const saved = await call(post(folders(account.id), { folders: ["fCode", "fCode", "fZeta"] }), deps(db.storage, w));
      expect(await saved.json()).toEqual({ ok: true, folders: ["fCode", "fZeta"], revision: 1, changed: true });
      expect((await getAccount(e, account.id))!.config).toEqual({ keep: "me", drive_excluded_folders: ["fCode", "fZeta"], drive_scope_revision: 1 });
      const relist = parseDriveCursor(await readCursor(e, account.id, DRIVE_STREAM))!;
      expect(relist).toMatchObject({ mode: "full", token: "tok-5", pageToken: null, scope: 1, retire: 1 });
      expect(relist.since).not.toBeNull();
      // Until that relist ends, the picker must be able to say that the next sync still has to look.
      const seen = async () => (await call(get(scope(account.id)), deps(db.storage, w))).json();
      expect(await seen()).toMatchObject({ revision: 1, ready: false, held: 0 });
      await writeCursor(e, account.id, DRIVE_STREAM, JSON.stringify({ ...JSON.parse(DELTA), scope: 1 }));
      expect(await seen()).toMatchObject({ revision: 1, ready: true, held: 0 });

      // The same set in another order is no change: no new revision, the cursor stays.
      await writeCursor(e, account.id, DRIVE_STREAM, DELTA);
      expect(await (await call(post(folders(account.id), { folders: ["fZeta", "fCode"] }), deps(db.storage, w))).json())
        .toEqual({ ok: true, folders: ["fCode", "fZeta"], revision: 1, changed: false });
      expect(await readCursor(e, account.id, DRIVE_STREAM)).toBe(DELTA);

      expect(await (await call(post(folders(account.id), { folders: [] }), deps(db.storage, w))).json())
        .toEqual({ ok: true, folders: [], revision: 2, changed: true });
      expect(parseDriveCursor(await readCursor(e, account.id, DRIVE_STREAM))).toMatchObject({ mode: "full", scope: 2, retire: 2 });

      for (const bad of [{ folders: "fCode" }, { folders: ["bad id/.."] }, { folders: [7] }, {}]) {
        expect((await call(post(folders(account.id), bad), deps(db.storage, w))).status).toBe(400);
      }
      const many = await call(post(folders(account.id), { folders: Array.from({ length: 201 }, (_, i) => `f${i}`) }), deps(db.storage, w));
      expect(many.status).toBe(400);
      expect(await many.json()).toMatchObject({ error: "too_many_folders" });
      expect((await getAccount(e, account.id))!.config.drive_scope_revision).toBe(2);
      // Saving asks Google nothing.
      expect(w.calls).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=the preview and confirm reaching only this scope change's holds, the account-wide confirm and
  // reject never reaching them, and a revision saved between the preview and the confirm refusing it; fails_when=
  // the count or the confirm reaches an untagged hold, the general path releases a scope hold, or a stale revision
  // releases anything.
  it("previews and confirms only the holds of the current scope revision", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await googleAccount(e, { drive_excluded_folders: ["fCode"], drive_scope_revision: 2 });
      const T1 = "2026-12-07T10:00:00.000Z";
      const hold = (id: string, rev: number | null, at = T1) => e.query(
        `INSERT INTO connector_items (account_id, external_id, page_slug, first_seen_at, last_seen_at, deleted_upstream_at, held_reason, scope_revision)
         VALUES ($1, $2, $3, $4, $4, $4, 'mass_delete', $5)`,
        [account.id, `gdrive:${id}`, `drive/x/${id}`, at, rev],
      );
      await hold("now1", 2);
      await hold("now2", 2);
      await hold("older", 1);
      await hold("untagged", null);
      const w = world();
      const preview = await (await call(get(scope(account.id)), deps(db.storage, w))).json() as { revision: number; excluded: string[]; held: number; digest: string };
      expect(preview).toMatchObject({ revision: 2, excluded: ["fCode"], held: 2 });
      expect(preview.digest).toMatch(/^[0-9a-f]{64}$/);
      const snapshot = { revision: 2, count: preview.held, digest: preview.digest };

      // The account-wide confirm and reject see the untagged hold only.
      const held = `/admin/api/connectors/accounts/${account.id}/deletions`;
      const acct = async (action: string) => {
        const { checking } = await (await call(get(held), deps(db.storage, w))).json() as { checking: { count: number; digest: string } };
        return (await call(post(`${held}/${action}`, { kind: "checking", ...checking }), deps(db.storage, w))).json();
      };
      expect(await acct("confirm")).toEqual({ ok: true, confirmed: 1 });
      await hold("untagged2", null);
      expect(await acct("reject")).toEqual({ ok: true, kept: 1 });
      await e.query(`DELETE FROM connector_items WHERE external_id IN ('gdrive:untagged', 'gdrive:untagged2')`);
      await hold("untagged", null);

      // A folder save that lands between the preview (revision 2) and the confirm: refused, nothing released.
      await e.query(`UPDATE connector_accounts SET config = config || '{"drive_scope_revision": 3}'::jsonb WHERE id = $1`, [account.id]);
      expect((await call(post(`${scope(account.id)}/confirm`, snapshot), deps(db.storage, w))).status).toBe(409);
      expect(await count(e, account.id, "delete_confirmed")).toBe(0);
      await e.query(`UPDATE connector_accounts SET config = config || '{"drive_scope_revision": 2}'::jsonb WHERE id = $1`, [account.id]);

      const stale = await call(post(`${scope(account.id)}/confirm`, { ...snapshot, revision: 1 }), deps(db.storage, w));
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: "stale_preview" });
      for (const bad of [{ ...snapshot, count: 3 }, { ...snapshot, digest: "0".repeat(64) }, { revision: 2, count: 2 }, { ...snapshot, digest: "x" }, {}]) {
        expect((await call(post(`${scope(account.id)}/confirm`, bad), deps(db.storage, w))).status).toBe(409);
      }
      // A hold added after the preview with the very same timestamp: the set differs, refused.
      await hold("tied", 2);
      expect((await call(post(`${scope(account.id)}/confirm`, snapshot), deps(db.storage, w))).status).toBe(409);
      // A swap that keeps the count: one previewed hold leaves, another arrives.
      await e.query(`DELETE FROM connector_items WHERE account_id = $1 AND external_id IN ('gdrive:now2')`, [account.id]);
      expect((await call(post(`${scope(account.id)}/confirm`, snapshot), deps(db.storage, w))).status).toBe(409);
      expect(await count(e, account.id, "delete_confirmed")).toBe(0);
      // Back to the previewed set: now1 and now2.
      await e.query(`DELETE FROM connector_items WHERE account_id = $1 AND external_id = 'gdrive:tied'`, [account.id]);
      await hold("now2", 2);

      expect(await (await call(post(`${scope(account.id)}/confirm`, snapshot), deps(db.storage, w))).json()).toEqual({ ok: true, confirmed: 2 });
      const states = (await e.query<{ external_id: string; held_reason: string }>(
        `SELECT external_id, held_reason FROM connector_items WHERE account_id = $1 ORDER BY external_id`, [account.id])).rows;
      expect(states).toEqual([
        { external_id: "gdrive:now1", held_reason: "delete_confirmed" },
        { external_id: "gdrive:now2", held_reason: "delete_confirmed" },
        { external_id: "gdrive:older", held_reason: "mass_delete" },
        { external_id: "gdrive:untagged", held_reason: "mass_delete" },
      ]);
      expect(await (await call(get(scope(account.id)), deps(db.storage, w))).json()).toMatchObject({ held: 0 });
      expect(w.calls).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=the routes' gates; fails_when=a Google account without Drive, a parked account or a closed
  // connector feature can list or save folders, or a wrong method is handled.
  it("refuses an account without Drive, a parked one for the picker, and stays closed while connectors are off", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const calendarOnly = await googleAccount(e, {}, ["calendar"]);
      for (const req of [get(folders(calendarOnly.id)), post(folders(calendarOnly.id), { folders: [] }), get(scope(calendarOnly.id))]) {
        const res = await call(req, deps(db.storage, w));
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ error: "no_drive" });
      }

      const parked = await createAccount(e, { sourceId: "gdrive", provider: "google", services: ["drive"], principalRef: "admin:operator", accountLabel: "other@example.test" });
      await setAccountStatus(e, parked.id, "needs_reconnect");
      const res = await call(post(folders(parked.id), { folders: ["fCode"] }), deps(db.storage, w));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "not_connected" });
      expect((await getAccount(e, parked.id))!.config).toEqual({});

      const off = deps(db.storage, w, { status: () => ({ enabled: false, kekId: null, reason: "MEMRAIN_CONNECTORS_ENABLED is not set" }), kek: () => null });
      for (const req of [get(folders(parked.id)), get(scope(parked.id)), post(`${scope(parked.id)}/confirm`, { revision: 1 })]) {
        expect((await call(req, off)).status).toBe(403);
      }
      expect(await handleAdminConnectors(get(`${scope(parked.id)}/confirm`), new URL(`${ORIGIN}${scope(parked.id)}/confirm`), deps(db.storage, w))).toBeNull();
      expect(await handleAdminConnectors(post(scope(parked.id), {}), new URL(`${ORIGIN}${scope(parked.id)}`), deps(db.storage, w))).toBeNull();
      expect(w.calls).toEqual([]);
    } finally { await db.close(); }
  });
});

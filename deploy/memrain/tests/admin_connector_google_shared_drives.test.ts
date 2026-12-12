/**
 * The Connections page's Google shared drive picker: GET lists the shared
 * drives a Google account connected with Drive is a member of (`drives.list`,
 * following `nextPageToken`) with which of them it reads, and POST saves the
 * owner's choice as `config.shared_drives`, or `null` to read every shared
 * drive again. Unset reads every shared drive and an empty list reads none, as
 * the adapter does. Only drives Google lists for the account are accepted, the
 * count is capped, an account without Drive or not active is refused, no
 * token reaches a response, and every Drive request is a GET. Both engines; no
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
import { sharedDriveAllowlist } from "../src/core/connectors/google/drive.ts";
import { toSyncAccount } from "../src/core/connectors/runtime.ts";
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
const ENG = "0AEngineeringDrive1Uk9PVA";
const SALES = "0ASalesDrive22Uk9PVA";
const HR = "0AHrDrive333Uk9PVA";

interface Call { url: URL; method: string }
interface World { pages: Array<Array<Record<string, unknown>>>; status?: number; calls: Call[] }

/** Drive's drives.list, one page per entry of `pages`, each naming the next. */
function driveFetch(world: World): FetchFn {
  return async (raw, init) => {
    const url = new URL(raw);
    world.calls.push({ url, method: init.method ?? "GET" });
    if (new Headers(init.headers).get("authorization") !== `Bearer ${GOOGLE_ACCESS_TOKEN}`) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (url.origin !== "https://www.googleapis.com" || url.pathname !== "/drive/v3/drives") return Response.json({ error: { code: 404 } }, { status: 404 });
    if (world.status) return Response.json({ error: { code: world.status, errors: [{ reason: "insufficientPermissions" }] } }, { status: world.status });
    const page = Number((url.searchParams.get("pageToken") ?? "p0").slice(1));
    const next = page + 1 < world.pages.length ? { nextPageToken: `p${page + 1}` } : {};
    return Response.json({ kind: "drive#driveList", drives: world.pages[page] ?? [], ...next });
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

const drive = (id: string, name: string) => ({ kind: "drive#drive", id, name });
const world = (pages: Array<Array<Record<string, unknown>>> = [[drive(SALES, "Sales"), drive(ENG, "Engineering")], [drive(HR, "HR")]]): World => ({ pages, calls: [] });
const path = (id: string) => `/admin/api/connectors/accounts/${id}/shared-drives`;
/** What the adapter reads for the account as stored now: null for every shared drive. */
const allowlist = async (e: Engine, id: string) => {
  const set = sharedDriveAllowlist(toSyncAccount((await getAccount(e, id))!));
  return set === null ? null : [...set];
};

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`admin Google shared drive picker (${name})`, () => {
  // Value: protects=the picker showing every shared drive Google lists, across pages, and an unset list as "every
  // drive read"; fails_when=only the first page is shown, unset reads as none, or a token reaches the response.
  it("lists every page of the shared drives and reads an unset list as every drive, with no token", async () => {
    const db = await open();
    try {
      const account = await googleAccount(db.storage.engine());
      const w = world();
      const res = await call(get(path(account.id)), deps(db.storage, w));
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(GOOGLE_ACCESS_TOKEN);
      expect(text).not.toContain(GOOGLE_REFRESH_TOKEN);
      expect(JSON.parse(text)).toEqual({
        all: true,
        complete: true,
        drives: [
          { id: ENG, name: "Engineering", listed: true, selected: true },
          { id: HR, name: "HR", listed: true, selected: true },
          { id: SALES, name: "Sales", listed: true, selected: true },
        ],
      });
      expect(w.calls.map(c => c.url.searchParams.get("pageToken"))).toEqual([null, "p1"]);
      expect(w.calls.every(c => c.method === "GET")).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=the saved list the adapter reads, an empty list meaning no shared drive and null going back to
  // every drive; fails_when=saving drops other settings, an empty choice reads as every drive, or there is no way back.
  it("saves the chosen drives, an empty choice reads none, and null reads every drive again", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await googleAccount(e, { keep: "me" });
      const res = await call(post(path(account.id), { drives: [HR, ENG, HR] }), deps(db.storage, world()));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, all: false, drives: [HR, ENG] });
      expect((await getAccount(e, account.id))!.config).toEqual({ keep: "me", shared_drives: [HR, ENG] });
      expect(await allowlist(e, account.id)).toEqual([HR, ENG]);
      const listed = await (await call(get(path(account.id)), deps(db.storage, world()))).json() as { all: boolean; drives: Array<{ id: string; selected: boolean }> };
      expect(listed.all).toBe(false);
      expect(listed.drives.filter(d => d.selected).map(d => d.id)).toEqual([ENG, HR]);

      await call(post(path(account.id), { drives: [] }), deps(db.storage, world()));
      expect(await allowlist(e, account.id)).toEqual([]);

      expect(await (await call(post(path(account.id), { drives: null }), deps(db.storage, world()))).json()).toEqual({ ok: true, all: true, drives: [] });
      expect(await allowlist(e, account.id)).toBeNull();
      expect((await getAccount(e, account.id))!.config.keep).toBe("me");
    } finally { await db.close(); }
  });

  // Value: protects=only drives Google lists for the account are saved, within the adapter's cap; fails_when=any id
  // is accepted or the cap is not enforced.
  it("refuses a drive Google does not list, a malformed body and more drives than the cap", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await googleAccount(e, { shared_drives: [ENG] });
      const unknown = await call(post(path(account.id), { drives: ["0ANotMine"] }), deps(db.storage, world()));
      expect(unknown.status).toBe(400);
      expect(await unknown.json()).toMatchObject({ error: "unknown_drive" });
      for (const drives of ["all", ["bad id/../x"], [42], undefined]) {
        expect((await call(post(path(account.id), { drives }), deps(db.storage, world()))).status).toBe(400);
      }
      const many = Array.from({ length: 201 }, (_, i) => `0ADrive${i}`);
      const w = world([many.slice(0, 100).map((id) => drive(id, id)), many.slice(100, 200).map((id) => drive(id, id)), many.slice(200).map((id) => drive(id, id))]);
      const capped = await call(post(path(account.id), { drives: many }), deps(db.storage, w));
      expect(capped.status).toBe(400);
      expect(await capped.json()).toMatchObject({ error: "too_many_drives" });
      expect(w.calls).toEqual([]);
      // The saved Engineering drive is not in this listing: kept, it would make 201, so it is unticked.
      const over = await call(post(path(account.id), { drives: many.slice(0, 200) }), deps(db.storage, w));
      expect(over.status).toBe(400);
      expect(await over.json()).toMatchObject({ error: "too_many_drives" });
      expect((await call(post(path(account.id), { drives: many.slice(0, 200), untick: [ENG] }), deps(db.storage, w))).status).toBe(200);
      expect((await getAccount(e, account.id))!.config.shared_drives).toEqual(many.slice(0, 200));
    } finally { await db.close(); }
  });

  // Value: protects=a saved shared drive the capped listing never showed staying selected until the owner unticks
  // it, and the listing saying it is incomplete; fails_when=saving from a truncated list silently drops that drive,
  // so the next relist retires its files.
  it("says a listing past the cap is incomplete and keeps a saved drive it did not show until it is unticked", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const many = Array.from({ length: 201 }, (_, i) => `0ADrive${String(i).padStart(3, "0")}`);
      const late = many[200]!;
      const account = await googleAccount(e, { shared_drives: [late] });
      const w = world([many.slice(0, 100), many.slice(100, 200), many.slice(200)].map((ids) => ids.map((id) => drive(id, id))));
      const listed = await (await call(get(path(account.id)), deps(db.storage, w))).json() as { all: boolean; complete: boolean; drives: Array<{ id: string; name: string; listed: boolean; selected: boolean }> };
      expect(listed.all).toBe(false);
      expect(listed.complete).toBe(false);
      expect(listed.drives.filter(d => d.listed).length).toBe(200);
      expect(listed.drives.filter(d => !d.listed)).toEqual([{ id: late, name: late, listed: false, selected: true }]);

      expect((await call(post(path(account.id), { drives: [many[0]!] }), deps(db.storage, w))).status).toBe(200);
      expect(await allowlist(e, account.id)).toEqual([many[0]!, late]);
      expect((await call(post(path(account.id), { drives: [many[0]!], untick: [late] }), deps(db.storage, w))).status).toBe(200);
      expect(await allowlist(e, account.id)).toEqual([many[0]!]);
      expect((await call(post(path(account.id), { drives: [], untick: [42] }), deps(db.storage, w))).status).toBe(400);
    } finally { await db.close(); }
  });

  // Value: protects=the picker's gates; fails_when=a Google account without Drive, a parked account or a closed
  // connector feature can list or save shared drives.
  it("refuses an account without Drive, one that is not active, and stays closed while connectors are off", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const calendarOnly = await googleAccount(e, {}, ["calendar"]);
      const w = world();
      const none = await call(get(path(calendarOnly.id)), deps(db.storage, w));
      expect(none.status).toBe(400);
      expect(await none.json()).toMatchObject({ error: "no_drive" });

      const account = await createAccount(e, { sourceId: "gdrive", provider: "google", services: ["drive"], principalRef: "admin:operator", accountLabel: "other@example.test" });
      await setAccountStatus(e, account.id, "needs_reconnect");
      const parked = await call(post(path(account.id), { drives: [] }), deps(db.storage, w));
      expect(parked.status).toBe(409);
      expect(await parked.json()).toMatchObject({ error: "not_connected" });

      const off = deps(db.storage, w, { status: () => ({ enabled: false, kekId: null, reason: "MEMRAIN_CONNECTORS_ENABLED is not set" }), kek: () => null });
      expect((await call(get(path(calendarOnly.id)), off)).status).toBe(403);
      expect(w.calls).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=a refused listing saves nothing and says why; fails_when=a 403 saves the choice or reads as no drives.
  it("says when Google refuses to list shared drives, without saving", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await googleAccount(e, { shared_drives: [ENG] });
      const res = await call(post(path(account.id), { drives: [] }), deps(db.storage, { ...world(), status: 403 }));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "missing_scope" });
      expect((await getAccount(e, account.id))!.config).toEqual({ shared_drives: [ENG] });
    } finally { await db.close(); }
  });
});

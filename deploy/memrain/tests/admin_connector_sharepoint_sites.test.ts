/**
 * The Connections page's SharePoint site picker: GET lists the sites Graph's
 * site search finds for a Microsoft account connected with SharePoint
 * (following `@odata.nextLink`), with which of them it reads, and POST saves
 * the owner's choice as Graph site ids in `config.sharepoint_sites`. Only
 * sites Graph lists for the account are accepted, the count is capped, an
 * account without SharePoint or not active is refused, no token reaches a
 * response, and every Graph request is a GET. Both engines; no request leaves
 * the process.
 */
import { describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { MS_ACCESS_TOKEN, MS_REFRESH_TOKEN } from "./helpers/microsoft-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, getAccount, setAccountStatus, storeCredential, type ConnectorAccount } from "../src/core/connectors/accounts.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import { microsoftProvider, SITES_READ_ALL } from "../src/core/connectors/microsoft/provider.ts";
import { handleAdminConnectors, type AdminConnectorDeps } from "../src/http/admin-connectors.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";

const kek = kekFromBytes(randomBytes(32));
const ORIGIN = "https://brain.example.test";
const OWNER = "owner@contoso.example.test";
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "00000000-0000-4000-8000-00000000c11e",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-ms-client-secret-value",
};
const siteId = (n: number) => `contoso.sharepoint.com,${n.toString(16).padStart(8, "0")}-1111-4111-8111-aaaaaaaaaaa1,22222222-2222-4222-8222-bbbbbbbbbbb2`;
const TEAM = siteId(1);
const SALES = siteId(2);
const HR = siteId(3);
const site = (id: string, name: string) => ({ id, name: name.toLowerCase(), displayName: name, webUrl: `https://contoso.sharepoint.com/sites/${name}` });

interface Call { url: URL; method: string }
interface World { pages: Array<Record<string, unknown>[]>; status?: number; calls: Call[] }

/** Graph's site search, one page per entry of `pages`, each linking the next. */
function graphFetch(world: World): FetchFn {
  return async (raw, init) => {
    const url = new URL(raw);
    world.calls.push({ url, method: init.method ?? "GET" });
    if (new Headers(init.headers).get("authorization") !== `Bearer ${MS_ACCESS_TOKEN}`) return Response.json({ error: "unauthorized" }, { status: 401 });
    if (url.origin !== "https://graph.microsoft.com" || url.pathname !== "/v1.0/sites" || url.searchParams.get("search") !== "*") {
      return Response.json({ error: { code: "itemNotFound" } }, { status: 404 });
    }
    if (world.status) return Response.json({ error: { code: "accessDenied" } }, { status: world.status });
    const page = Number(url.searchParams.get("page") ?? "0");
    const next = page + 1 < world.pages.length ? { "@odata.nextLink": `https://graph.microsoft.com/v1.0/sites?search=*&page=${page + 1}` } : {};
    return Response.json({ value: world.pages[page] ?? [], ...next });
  };
}

function deps(storage: Storage, world: World, extra: Partial<AdminConnectorDeps> = {}): AdminConnectorDeps {
  const providers = new ProviderRegistry();
  providers.register(microsoftProvider());
  return {
    storage,
    publicUrl: ORIGIN,
    adminSessionId: () => "sess-1",
    status: () => ({ enabled: true, kekId: kek.id, reason: null }),
    kek: () => kek,
    providers,
    fetch: graphFetch(world),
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

async function microsoftAccount(engine: Engine, config: Record<string, unknown> = {}, services = ["sharepoint"]): Promise<ConnectorAccount> {
  await registerSource(engine, { id: "files", kind: "drive", pathPrefix: "files/" });
  const account = await createAccount(engine, {
    sourceId: "files", provider: "microsoft", services, principalRef: "admin:operator", accountLabel: OWNER, config,
  });
  await storeCredential(engine, kek, account, { access_token: MS_ACCESS_TOKEN, refresh_token: MS_REFRESH_TOKEN }, {
    scopes: [SITES_READ_ALL], expiresAt: null,
  });
  return account;
}

const world = (pages: Array<Record<string, unknown>[]> = [[site(TEAM, "Team"), site(SALES, "Sales")], [site(HR, "HR")]]): World => ({ pages, calls: [] });
const path = (id: string) => `/admin/api/connectors/accounts/${id}/sharepoint-sites`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`admin SharePoint site picker (${name})`, () => {
  it("lists every page of the sites the account can read and which it reads, by id or URL, with no token", async () => {
    const db = await open();
    try {
      const account = await microsoftAccount(db.storage.engine(), { sharepoint_sites: [TEAM.toUpperCase(), "https://contoso.sharepoint.com/sites/HR/"] });
      const w = world();
      const res = await call(get(path(account.id)), deps(db.storage, w));
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).not.toContain(MS_ACCESS_TOKEN);
      expect(text).not.toContain(MS_REFRESH_TOKEN);
      expect(JSON.parse(text)).toEqual({
        sites: [
          { id: HR, name: "HR", web_url: "https://contoso.sharepoint.com/sites/HR", listed: true, selected: true },
          { id: SALES, name: "Sales", web_url: "https://contoso.sharepoint.com/sites/Sales", listed: true, selected: false },
          { id: TEAM, name: "Team", web_url: "https://contoso.sharepoint.com/sites/Team", listed: true, selected: true },
        ],
        complete: true,
      });
      expect(w.calls.map(c => c.url.searchParams.get("page"))).toEqual([null, "1"]);
      expect(w.calls.every(c => c.method === "GET")).toBe(true);
    } finally { await db.close(); }
  });

  it("leaves out entries without a Graph site id and lists none when Graph finds none", async () => {
    const db = await open();
    try {
      const account = await microsoftAccount(db.storage.engine());
      const odd = world([[{ id: "not-a-site", displayName: "Odd" }, { displayName: "No id" }, site(TEAM, "Team")]]);
      expect(await (await call(get(path(account.id)), deps(db.storage, odd))).json()).toEqual({
        sites: [{ id: TEAM, name: "Team", web_url: "https://contoso.sharepoint.com/sites/Team", listed: true, selected: false }],
        complete: true,
      });
      expect(await (await call(get(path(account.id)), deps(db.storage, world([[]])))).json()).toEqual({ sites: [], complete: true });
    } finally { await db.close(); }
  });

  it("saves the chosen site ids, deduplicated, keeping other settings, and an empty choice reads no site", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const OLD = "https://contoso.sharepoint.com/sites/Old";
      const account = await microsoftAccount(e, { keep: "me", sharepoint_sites: [OLD] });
      const res = await call(post(path(account.id), { sites: [TEAM, HR, TEAM.toUpperCase()] }), deps(db.storage, world()));
      expect(res.status).toBe(200);
      // A saved site the listing did not include stays until it is unticked.
      expect(await res.json()).toEqual({ ok: true, sites: [TEAM, HR, OLD] });
      await call(post(path(account.id), { sites: [TEAM, HR], untick: [`${OLD}/`] }), deps(db.storage, world()));
      expect((await getAccount(e, account.id))!.config).toEqual({ keep: "me", sharepoint_sites: [TEAM, HR] });

      await call(post(path(account.id), { sites: [] }), deps(db.storage, world()));
      expect((await getAccount(e, account.id))!.config).toEqual({ keep: "me", sharepoint_sites: [] });
    } finally { await db.close(); }
  });

  it("refuses a site Graph does not list, a malformed body and more sites than the cap", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await microsoftAccount(e, { sharepoint_sites: [TEAM] });
      const unknown = await call(post(path(account.id), { sites: [siteId(99)] }), deps(db.storage, world()));
      expect(unknown.status).toBe(400);
      expect(await unknown.json()).toMatchObject({ error: "unknown_site" });
      for (const sites of ["all", ["https://contoso.sharepoint.com/sites/Team"], [42], undefined]) {
        expect((await call(post(path(account.id), { sites }), deps(db.storage, world()))).status).toBe(400);
      }
      const many = Array.from({ length: 51 }, (_, i) => siteId(i + 1));
      const w = world([many.map((id, i) => site(id, `Site${i}`))]);
      const capped = await call(post(path(account.id), { sites: many }), deps(db.storage, w));
      expect(capped.status).toBe(400);
      expect(await capped.json()).toMatchObject({ error: "too_many_sites" });
      expect(w.calls).toEqual([]);
      expect((await call(post(path(account.id), { sites: many.slice(0, 50) }), deps(db.storage, w))).status).toBe(200);
      expect(((await getAccount(e, account.id))!.config.sharepoint_sites as string[]).length).toBe(50);
    } finally { await db.close(); }
  });

  // Value: protects=a saved site the capped listing never showed staying selected until the owner unticks it, and
  // the listing saying it is incomplete; fails_when=saving from a truncated list silently drops that site, so its
  // libraries stop syncing and their files are retired.
  it("says a listing past the cap is incomplete and keeps a saved site it did not show until it is unticked", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const many = Array.from({ length: 201 }, (_, i) => siteId(i + 1));
      const late = many[200]!;
      const account = await microsoftAccount(e, { sharepoint_sites: [late] });
      const w = world([many.slice(0, 100), many.slice(100, 200), many.slice(200)].map((ids) => ids.map((id, i) => site(id, `S${id.slice(23, 31)}${i}`))));
      const listed = await (await call(get(path(account.id)), deps(db.storage, w))).json() as { complete: boolean; sites: Array<{ id: string; name: string; web_url: string | null; listed: boolean; selected: boolean }> };
      expect(listed.complete).toBe(false);
      expect(listed.sites.filter(s => s.listed).length).toBe(200);
      expect(listed.sites.filter(s => !s.listed)).toEqual([{ id: late, name: late, web_url: null, listed: false, selected: true }]);

      expect((await call(post(path(account.id), { sites: [many[0]!] }), deps(db.storage, w))).status).toBe(200);
      expect((await getAccount(e, account.id))!.config.sharepoint_sites).toEqual([many[0]!, late]);
      expect((await call(post(path(account.id), { sites: [many[0]!], untick: [late] }), deps(db.storage, w))).status).toBe(200);
      expect((await getAccount(e, account.id))!.config.sharepoint_sites).toEqual([many[0]!]);
      expect((await call(post(path(account.id), { sites: [], untick: "all" }), deps(db.storage, w))).status).toBe(400);
    } finally { await db.close(); }
  });

  it("refuses an account without SharePoint, one that is not active, and stays closed while connectors are off", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const outlook = await microsoftAccount(e, {}, ["onedrive"]);
      const w = world();
      const none = await call(get(path(outlook.id)), deps(db.storage, w));
      expect(none.status).toBe(400);
      expect(await none.json()).toMatchObject({ error: "no_sharepoint" });

      const account = await createAccount(e, { sourceId: "files", provider: "microsoft", services: ["sharepoint"], principalRef: "admin:operator", accountLabel: "other@contoso.example.test" });
      await setAccountStatus(e, account.id, "needs_reconnect");
      const parked = await call(post(path(account.id), { sites: [] }), deps(db.storage, w));
      expect(parked.status).toBe(409);
      expect(await parked.json()).toMatchObject({ error: "not_connected" });

      const off = deps(db.storage, w, { status: () => ({ enabled: false, kekId: null, reason: "MEMRAIN_CONNECTORS_ENABLED is not set" }), kek: () => null });
      expect((await call(get(path(outlook.id)), off)).status).toBe(403);
      expect(w.calls).toEqual([]);
    } finally { await db.close(); }
  });

  it("says when Microsoft refuses to list sites, without saving", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await microsoftAccount(e, { sharepoint_sites: [TEAM] });
      const w = { ...world(), status: 403 };
      const res = await call(post(path(account.id), { sites: [] }), deps(db.storage, w));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "missing_scope" });
      expect((await getAccount(e, account.id))!.config).toEqual({ sharepoint_sites: [TEAM] });
    } finally { await db.close(); }
  });
});

/**
 * The OneDrive and SharePoint adapter against a recorded Microsoft Graph
 * (driveItem delta, `/content` with its redirect to a storage host, site and
 * library lookups), on both engines: connects that ask for Files.Read.All or
 * Sites.Read.All alone, and an Outlook connect that asks for neither; a first
 * delta round that writes one page per readable file and refuses unsupported,
 * oversize and encrypted ones with a reason; a second round that updates, and
 * a `deleted` facet that soft-deletes; Graph's 410 resync that enumerates the
 * drive again and retires what it lacks, while any other error leaves the
 * cursor alone; one cursor per SharePoint library, only for listed sites; a
 * round interrupted mid-way that resumes where it stopped; and downloads that
 * never carry the bearer token to the storage host. Every request is a GET.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { collect } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeCfb } from "./helpers/cfb.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { MS_ACCESS_TOKEN, MS_ROTATED_ACCESS_TOKEN, microsoftFetch, type MicrosoftWorld } from "./helpers/microsoft-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { credentialMeta, getAccount, setAccountConfig, setAccountEnabled, type ConnectorAccount } from "../src/core/connectors/accounts.ts";
import { completeConnect, ConnectError, connectorCallbackUri, startConnect, type ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { builtinProviders, ProviderRegistry } from "../src/core/connectors/providers.ts";
import { ConnectorClient, type FetchFn } from "../src/core/connectors/client.ts";
import { priorSkip, readCursor, skipStillHolds, writeCursor } from "../src/core/connectors/sync-store.ts";
import { EXTRACT_FORMATS_REVISION, extractLimitsFromEnv, withFormatsRevision } from "../src/core/file-extract.ts";
import { runConnectorSync, type SyncAccount } from "../src/core/connectors/sync-engine.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { FILES_READ_ALL, microsoftProvider, SITES_READ_ALL } from "../src/core/connectors/microsoft/provider.ts";
import {
  graphDrivePlan,
  isDownloadHost,
  isDriveResync,
  microsoftDriveAdapter,
  ONEDRIVE_STREAM,
  parseGraphDriveCursor,
  sharepointSites,
  sharepointStream,
} from "../src/core/connectors/microsoft/drive.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { renamePage } from "../src/core/pages.ts";
import { OperationError } from "../src/core/operation-error.ts";
import { deterministicEmbed } from "./det-embed.ts";

// Each case connects and syncs a whole account on a fresh database, and documents are extracted in a child process.
setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const SESSION = `admin-session-id-${"o".repeat(24)}`;
const SOURCE = "files";
const T0 = Date.parse("2026-11-16T10:00:00Z");
const DAY = 86_400_000;
const GRAPH = "https://graph.microsoft.com";
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "00000000-0000-4000-8000-00000000c11e",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-ms-client-secret-value",
};
const ME_DRIVE = "b!meDrive0001";
const LIB_A = "b!libraryAlpha01";
const LIB_B = "b!libraryBeta002";
const LIB_OTHER = "b!libraryOther03";
const SITE_TEAM = "contoso.sharepoint.com,11111111-1111-4111-8111-aaaaaaaaaaa1,22222222-2222-4222-8222-bbbbbbbbbbb2";
const SITE_OTHER = "contoso.sharepoint.com,33333333-3333-4333-8333-ccccccccccc3,44444444-4444-4444-8444-ddddddddddd4";
const DOWNLOAD_HOST = "contoso-my.sharepoint.com";
const FIXTURES = join(import.meta.dir, "fixtures", "documents");
const fixture = (name: string) => new Uint8Array(readFileSync(join(FIXTURES, name)));
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const grant = (scope: string) => `https://graph.microsoft.com/${scope} https://graph.microsoft.com/User.Read profile openid email`;

type Json = Record<string, unknown>;

/** Graph's answer to a delta token it no longer holds. */
const RESYNC = { error: { code: "resyncRequired", message: "Resync required.", innerError: { code: "resyncChangesApplyDifferences" } } };

interface Call {
  url: URL;
  method: string;
  authorization: string | null;
}

/** One recorded drive: its items as a full round lists them, and the change rounds by token. */
interface DriveState {
  items: Json[];
  /** The token the end of a full round hands out. */
  latest: string;
  changes: Record<string, { value: Json[]; next: string } | { status: number; body: Json }>;
  /** Answer for a full round's page offset, instead of the page. */
  failAt?: Record<number, { status: number; body: Json }>;
}

interface GraphWorld {
  drives: Record<string, DriveState>;
  /** Bytes of each file's content, by item id. */
  content: Record<string, Uint8Array | string>;
  /** Site path (`contoso.sharepoint.com:/sites/Team`) → site id. */
  sites: Record<string, string>;
  /** Site id → its drives. */
  libraries: Record<string, Json[]>;
  /** The host `/content` redirects to. */
  downloadHost?: string;
  /** The storage host answers every download with this instead of the file. */
  downloadReply?: { status: number; body: string };
  calls: Call[];
  ms: MicrosoftWorld;
}

function fileItem(id: string, name: string, mimeType: string, extra: Json = {}, drive = ME_DRIVE): Json {
  return {
    id, name, size: 2048, createdDateTime: "2026-10-01T09:00:00Z", lastModifiedDateTime: "2026-11-01T09:00:00Z",
    webUrl: `https://${DOWNLOAD_HOST}/personal/owner/Documents/${encodeURIComponent(name)}`,
    file: { mimeType, hashes: { quickXorHash: `qx-${id}` } }, parentReference: { driveId: drive }, ...extra,
  };
}

/** The access token, and the one a refresh on a later day rotates it to. */
const BEARERS = new Set([`Bearer ${MS_ACCESS_TOKEN}`, `Bearer ${MS_ROTATED_ACCESS_TOKEN}`]);

const deltaRoot = (drive: string) => (drive === ME_DRIVE ? "/v1.0/me/drive/root/delta" : `/v1.0/drives/${drive}/root/delta`);

function graphFetch(world: GraphWorld): FetchFn {
  const ms = microsoftFetch(world.ms);
  return async (raw, init) => {
    const url = new URL(raw);
    if (url.hostname === "login.microsoftonline.com" || (url.origin === GRAPH && url.pathname === "/v1.0/me")) return ms(raw, init);
    const authorization = new Headers(init.headers).get("authorization");
    world.calls.push({ url, method: init.method ?? "GET", authorization });
    if (url.hostname === (world.downloadHost ?? DOWNLOAD_HOST)) {
      const id = url.searchParams.get("UniqueId") ?? "";
      if (world.downloadReply) return new Response(world.downloadReply.body, { status: world.downloadReply.status, headers: { "content-type": "application/json" } });
      const c = world.content[id];
      return c === undefined ? new Response("gone", { status: 404 }) : new Response(c, { status: 200, headers: { "content-type": "application/octet-stream" } });
    }
    if (url.origin !== GRAPH) return new Response("unexpected host", { status: 599 });
    if (!BEARERS.has(authorization ?? "")) return Response.json({ error: { code: "InvalidAuthenticationToken" } }, { status: 401 });
    const p = url.pathname;
    const site = /^\/v1\.0\/sites\/(.+)$/.exec(p);
    if (site && !site[1]!.endsWith("/drives")) {
      const id = world.sites[decodeURIComponent(site[1]!)];
      return id === undefined ? Response.json({ error: { code: "itemNotFound" } }, { status: 404 }) : Response.json({ id });
    }
    const libs = /^\/v1\.0\/sites\/([^/]+)\/drives$/.exec(p);
    if (libs) {
      const value = world.libraries[decodeURIComponent(libs[1]!)];
      return value === undefined ? Response.json({ error: { code: "itemNotFound" } }, { status: 404 }) : Response.json({ value });
    }
    const content = /^\/v1\.0\/(?:me\/drive|drives\/[^/]+)\/items\/([^/]+)\/content$/.exec(p);
    if (content) {
      const id = decodeURIComponent(content[1]!);
      if (world.content[id] === undefined) return Response.json({ error: { code: "itemNotFound" } }, { status: 404 });
      const location = `https://${world.downloadHost ?? DOWNLOAD_HOST}/_layouts/15/download.aspx?UniqueId=${id}&tempauth=temp-${id}`;
      return new Response(null, { status: 302, headers: { location } });
    }
    const mine = p.replace("/v1.0/me/drive", `/v1.0/drives/${ME_DRIVE}`);
    const one = /^\/v1\.0\/drives\/([^/]+)(?:\/root|\/items\/([^/]+))?$/.exec(mine);
    if (one) {
      const held = world.drives[one[1]!];
      const found = held !== undefined && (one[2] === undefined ? { id: one[1] } : held.items.find((i) => i.id === decodeURIComponent(one[2]!)));
      return found ? Response.json(found) : Response.json({ error: { code: "itemNotFound" } }, { status: 404 });
    }
    const drive = Object.keys(world.drives).find((d) => p === deltaRoot(d));
    if (drive === undefined) return Response.json({ error: { code: "itemNotFound" } }, { status: 404 });
    const state = world.drives[drive]!;
    const token = url.searchParams.get("token");
    if (token !== null) {
      // `token=latest` hands out a delta link from now on; nothing changed since, unless the test says otherwise.
      if (token === "latest") return Response.json({ value: [], "@odata.deltaLink": `${GRAPH}${deltaRoot(drive)}?token=now` });
      const round = state.changes[token] ?? (token === "now" ? { value: [], next: "now" } : undefined);
      if (round === undefined) return Response.json(RESYNC, { status: 410 });
      if ("status" in round) return Response.json(round.body, { status: round.status });
      return Response.json({ value: round.value, "@odata.deltaLink": `${GRAPH}${deltaRoot(drive)}?token=${round.next}` });
    }
    const top = Number(url.searchParams.get("$top") ?? "200");
    const offset = Number(url.searchParams.get("$skiptoken") ?? "0");
    const failure = state.failAt?.[offset];
    if (failure) return Response.json(failure.body, { status: failure.status });
    const value = state.items.slice(offset, offset + top);
    const more = offset + top < state.items.length;
    const link = more
      ? { "@odata.nextLink": `${GRAPH}${deltaRoot(drive)}?$top=${top}&$skiptoken=${offset + top}` }
      : { "@odata.deltaLink": `${GRAPH}${deltaRoot(drive)}?token=${state.latest}` };
    return Response.json({ value, ...link });
  };
}

function oneDriveWorld(): GraphWorld {
  return {
    calls: [], ms: { calls: [], grantedScope: grant(FILES_READ_ALL) }, sites: {}, libraries: {},
    drives: {
      [ME_DRIVE]: {
        latest: "t1",
        changes: {},
        items: [
          { id: "root0", name: "root", root: {}, folder: { childCount: 3 } },
          { id: "dir1", name: "Projects", folder: { childCount: 2 }, parentReference: { driveId: ME_DRIVE } },
          fileItem("pdf1", "quarterly.pdf", "application/pdf"),
          fileItem("docx1", "quarterly.docx", DOCX),
          // Graph types plenty of Office files as octet-stream: read by extension.
          fileItem("txt1", "notes.txt", "application/octet-stream"),
          { id: "nb1", name: "Notebook", package: { type: "oneNote" }, parentReference: { driveId: ME_DRIVE } },
          fileItem("img1", "photo.jpg", "image/jpeg", { image: { width: 10, height: 10 } }),
          fileItem("zip1", "archive.zip", "application/zip"),
          fileItem("big1", "huge.pdf", "application/pdf", { size: 64 * 1024 * 1024 }),
          fileItem("lock1", "locked.pdf", "application/pdf"),
        ],
      },
    },
    content: {
      pdf1: fixture("quarterly.pdf"),
      docx1: fixture("quarterly.docx"),
      txt1: "Plain notes\nShip the OneDrive connector after Drive.",
      lock1: fixture("quarterly-locked.pdf"),
      zip1: "PK not read", big1: "never read",
    },
  };
}

/** The item ids whose content was asked of Graph. */
const contentIds = (calls: readonly Call[]) =>
  calls.map((c) => /\/items\/([^/]+)\/content$/.exec(c.url.pathname)?.[1]).filter((id): id is string => id !== undefined);

function syncAccount(services: string[], config: Json = {}): SyncAccount {
  return {
    id: "00000000-0000-4000-8000-0000000000f1", sourceId: SOURCE, provider: "microsoft", enabled: true, status: "active",
    itemCapDaily: 5000, spendCapUsdDaily: 1, accountLabel: "owner@example.test", services, config,
  };
}

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

describe("microsoft drive adapter units", () => {
  it("ships OneDrive and SharePoint as explicit-only read services that write into a drive source", () => {
    const ms = builtinProviders().get("microsoft")!;
    expect(ms.services.onedrive).toMatchObject({ scopes: [FILES_READ_ALL], sourceKinds: ["drive"], explicitOnly: true });
    expect(ms.services.sharepoint).toMatchObject({ scopes: [SITES_READ_ALL], sourceKinds: ["drive"], explicitOnly: true });
    for (const s of Object.values(ms.services).flatMap((svc) => svc.scopes)) expect(s).toMatch(/\.Read(\.All)?$/);
    expect(ms.sync!.adapter(syncAccount(["onedrive"]), { env: {} }).streams(syncAccount(["onedrive"]))).toEqual([ONEDRIVE_STREAM]);
    // SharePoint streams are found per run, never listed up front.
    expect(microsoftDriveAdapter(syncAccount(["sharepoint"])).streams(syncAccount(["sharepoint"]))).toEqual([]);
  });

  it("downloads documents by type or extension, leaves media out and refuses the rest", () => {
    expect(graphDrivePlan("application/pdf", "a.pdf")).toEqual({ how: "download", ext: ".pdf" });
    expect(graphDrivePlan("application/octet-stream", "a.docx")).toEqual({ how: "download", ext: ".docx" });
    expect(graphDrivePlan(DOCX, "untitled")).toEqual({ how: "download", ext: ".docx" });
    expect(graphDrivePlan("text/x-log", "run.log")).toEqual({ how: "download", ext: ".txt" });
    for (const m of ["image/png", "video/mp4", "audio/mpeg"]) expect(graphDrivePlan(m, "x").how).toBe("skip");
    expect(graphDrivePlan("application/zip", "a.zip").how).toBe("refuse");
    expect(graphDrivePlan("application/msword", "a.doc")).toEqual({ how: "download", ext: ".doc" });
    expect(graphDrivePlan("application/vnd.ms-outlook", "untitled")).toEqual({ how: "download", ext: ".msg" });
    expect(graphDrivePlan("application/octet-stream", "Budget.XLS")).toEqual({ how: "download", ext: ".xls" });
    expect(graphDrivePlan("application/x-msdownload", "setup.exe").how).toBe("refuse");
    expect(skipStillHolds({ code: "extract_unsupported", message: withFormatsRevision("x") }, extractLimitsFromEnv({}))).toBe(true);
    expect(skipStillHolds({ code: "extract_unsupported", message: "the file is not in a format the extractor reads" }, extractLimitsFromEnv({}))).toBe(false);
  });

  it("reads a stored cursor, and anything malformed or off Graph as none", () => {
    const st = { v: 1, link: "/v1.0/me/drive/root/delta?token=t1", full: false, since: null, listedAt: "2026-11-16T10:00:00.000Z" };
    expect(parseGraphDriveCursor(JSON.stringify(st))).toEqual({ ...st, incomplete: false } as never);
    expect(parseGraphDriveCursor(JSON.stringify({ ...st, incomplete: true }))!.incomplete).toBe(true);
    expect(parseGraphDriveCursor(JSON.stringify({ ...st, incomplete: "yes" }))).toBeNull();
    for (const bad of ["x", "{", JSON.stringify({ ...st, v: 2 }), JSON.stringify({ ...st, link: "https://evil.example.test/v1.0/me/drive/root/delta" }),
      JSON.stringify({ ...st, link: "/v1.0/me/messages" }), JSON.stringify({ ...st, full: "yes" }), JSON.stringify({ ...st, since: "later" })]) {
      expect(parseGraphDriveCursor(bad)).toBeNull();
    }
  });

  it("lists only SharePoint sites the account names, as site URLs or ids", () => {
    expect(sharepointSites(syncAccount(["sharepoint"]))).toEqual([]);
    expect(sharepointSites(syncAccount(["sharepoint"], {
      sharepoint_sites: [
        "https://contoso.sharepoint.com/sites/Team/", SITE_TEAM, "https://contoso.sharepoint.com",
        "http://contoso.sharepoint.com/sites/Team", "https://evil.example.test/sites/Team", "https://contoso.sharepoint.com/sites/a:b",
        "https://contoso.sharepoint.com:8443/sites/Team", "https://contoso.sharepoint.com/sites/a%3Ab", 7, "https://contoso.sharepoint.com/sites/Team",
      ],
    }))).toEqual([{ lookup: "/v1.0/sites/contoso.sharepoint.com:/sites/Team" }, { id: SITE_TEAM }, { lookup: "/v1.0/sites/contoso.sharepoint.com" }]);
  });

  it("takes only Graph's 410 resync answer as a lost delta state", () => {
    const res = (status: number, body: unknown) => ({ class: "forbidden" as const, status, body: null, next: null, error: "x", errorBody: body });
    expect(isDriveResync(res(410, RESYNC))).toBe(true);
    expect(isDriveResync(res(410, { error: { code: "syncStateNotFound" } }))).toBe(true);
    expect(isDriveResync(res(410, { error: { code: "gone" } }))).toBe(false);
    expect(isDriveResync(res(410, null))).toBe(false);
    expect(isDriveResync(res(400, { error: { code: "resyncRequired" } }))).toBe(false);
    expect(isDriveResync(res(404, { error: { code: "itemNotFound" } }))).toBe(false);
  });

  // Value: protects=the bearer token never reaches the storage host a download redirects to, and a redirect to an
  // unknown or non-https host is not followed; fails_when=the client forwards Authorization or follows any redirect.
  it("follows a download redirect once, to an allowed host, without the bearer token", async () => {
    const seen: Array<{ url: string; auth: string | null; redirect: RequestInit["redirect"] }> = [];
    let location = `https://${DOWNLOAD_HOST}/_layouts/15/download.aspx?UniqueId=f1&tempauth=secret-temp`;
    const fetch: FetchFn = async (raw, init) => {
      seen.push({ url: raw, auth: new Headers(init.headers).get("authorization"), redirect: init.redirect });
      if (raw.startsWith(GRAPH)) return new Response(null, { status: 302, headers: { location } });
      return new Response("file bytes", { status: 200 });
    };
    const client = new ConnectorClient({ origin: GRAPH, token: "graph-bearer-value", fetch, now: () => T0, sleep: async () => {}, maxRetries: 0 });
    const ok = await client.get("/v1.0/me/drive/items/f1/content", { binary: true, followDownload: isDownloadHost });
    expect(ok.class).toBe("ok");
    expect(new TextDecoder().decode(ok.body as Uint8Array)).toBe("file bytes");
    expect(seen.map((s) => [new URL(s.url).hostname, s.auth, s.redirect])).toEqual([
      ["graph.microsoft.com", "Bearer graph-bearer-value", "manual"],
      [DOWNLOAD_HOST, null, "manual"],
    ]);

    for (const bad of ["https://evil.example.test/steal", "http://contoso-my.sharepoint.com/x", "https://sharepoint.com.evil.example.test/x", "https://contoso-my.sharepoint.com:8443/x"]) {
      seen.length = 0;
      location = bad;
      const refused = await client.get("/v1.0/me/drive/items/f1/content", { binary: true, followDownload: isDownloadHost });
      expect(refused.redirectRefused).toBe(true);
      expect(refused.error).not.toContain("tempauth");
      expect(seen.length).toBe(1);
    }
    // Without followDownload a redirect is never followed.
    seen.length = 0;
    location = `https://${DOWNLOAD_HOST}/x`;
    expect((await client.get("/v1.0/me/drive/items/f1/content", { binary: true })).class).not.toBe("ok");
    expect(seen.length).toBe(1);
  });
});

const count = async (e: Engine, sql: string, params: unknown[] = []) =>
  Number((await e.query<{ n: number }>(sql, params)).rows[0]!.n);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`onedrive and sharepoint sync (${name})`, () => {
  function providers(): ProviderRegistry {
    const r = new ProviderRegistry();
    r.register(microsoftProvider());
    return r;
  }

  const redirectUri = connectorCallbackUri("https://brain.example.test", "microsoft");

  async function connect(storage: Storage, world: GraphWorld, services: string[], source = SOURCE): Promise<{ account: ConnectorAccount; scope: string | null }> {
    const e = storage.engine();
    await registerSource(e, { id: source, kind: "drive", pathPrefix: `${source}/` });
    await collect(e, "personal", [source]);
    const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: graphFetch(world), env: ENV, now: () => T0 };
    const started = await startConnect(deps, { provider: "microsoft", sourceId: source, services, principalRef: "admin:operator", session: { kind: "admin", id: SESSION }, redirectUri });
    const url = new URL(started.authorizeUrl);
    const { account } = await completeConnect(deps, { provider: "microsoft", state: url.searchParams.get("state"), code: "M.C512_test-auth-code", session: { kind: "admin", id: SESSION } });
    await setAccountEnabled(e, account.id, true);
    return { account: (await getAccount(e, account.id))!, scope: url.searchParams.get("scope") };
  }

  async function run(storage: Storage, world: GraphWorld, accountId: string, at: number = T0, env: NodeJS.ProcessEnv = ENV) {
    const rt = connectorRuntime(storage, {
      kek, providers: providers(), fetch: graphFetch(world), env, now: () => at, sleep: async () => {},
      embedFn: async (t: string) => deterministicEmbed(t),
    });
    const account = (await rt.loadAccount(accountId))!;
    return runConnectorSync(storage, account, rt.depsFor(account));
  }

  const cursorOf = async (e: Engine, accountId: string, stream = ONEDRIVE_STREAM) => parseGraphDriveCursor(await readCursor(e, accountId, stream));
  const pageOf = async (e: Engine, ext: string) =>
    (await e.query<{ slug: string; markdown_body: string; deleted_at: unknown; trust_tier: string; type: string; compiled_truth: Json }>(
      `SELECT slug, markdown_body, deleted_at, trust_tier, type, compiled_truth FROM pages WHERE compiled_truth->>'external_id' = $1`, [ext])).rows[0];
  const live = async (e: Engine, ext: string) => { const p = await pageOf(e, ext); return p !== undefined && p.deleted_at === null; };
  const softDeleted = async (e: Engine, ext: string) => { const p = await pageOf(e, ext); return p !== undefined && p.deleted_at !== null; };
  const graphMethods = (world: GraphWorld) => world.calls.map((c) => c.method);

  // Value: protects=each file service asks for its one read scope and an Outlook connect for neither, even while a
  // OneDrive account holds Files.Read.All; fails_when=a file scope becomes a companion of another service's connect.
  it("asks for Files.Read.All or Sites.Read.All only on their own connect, never on an Outlook one", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = oneDriveWorld();
      const onedrive = await connect(db.storage, world, ["onedrive"]);
      expect(onedrive.scope).toBe(`openid email offline_access User.Read ${FILES_READ_ALL}`);
      expect(onedrive.account.services).toEqual(["onedrive"]);

      world.ms.grantedScope = grant(SITES_READ_ALL);
      const sp = await connect(db.storage, world, ["sharepoint"], "spfiles");
      expect(sp.scope).toBe(`openid email offline_access User.Read ${SITES_READ_ALL}`);

      await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "mail/" });

      await collect(e, "personal", ["mail"]);
      const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: graphFetch(world), env: ENV, now: () => T0 };
      const outlook = new URL((await startConnect(deps, {
        provider: "microsoft", sourceId: "mail", services: ["outlook_mail"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION }, redirectUri,
      })).authorizeUrl);
      const scope = outlook.searchParams.get("scope")!;
      expect(scope).toContain("Mail.Read");
      expect(scope).not.toContain(FILES_READ_ALL);
      expect(scope).not.toContain(SITES_READ_ALL);
      // Microsoft hands back every scope the user consented to: accepted, not requested.
      world.ms.grantedScope = `https://graph.microsoft.com/Mail.Read ${grant(FILES_READ_ALL)}`;
      const { account } = await completeConnect(deps, { provider: "microsoft", state: outlook.searchParams.get("state"), code: "M.C512_test-auth-code", session: { kind: "admin", id: SESSION } });
      expect(account.services).toEqual(["outlook_mail"]);
    } finally { await db.close(); }
  });

  // Value: protects=the first round, the next round and the deleted facet leave the brain matching the drive, with
  // refusals recorded, no re-download of an unchanged file, no bearer on the storage host and GET requests only;
  // fails_when=any of those paths writes, skips or deletes the wrong file, leaks the token or sends a non-GET.
  it("enumerates, follows delta, soft-deletes a deleted item, and only ever reads", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = oneDriveWorld();
      const { account } = await connect(db.storage, world, ["onedrive"]);
      world.calls.length = 0;

      const first = await run(db.storage, world, account.id);
      expect(first.status).toBe("success");
      // Oversize, password-protected and unread-type files are skipped with a reason, not held.
      expect(first.counts.items_held).toBe(0);
      expect(first.counts.items_skipped).toBe(3);
      expect(await cursorOf(e, account.id)).toMatchObject({ link: "/v1.0/me/drive/root/delta?token=t1", full: false });
      // Folders, the root, OneNote, media, unsupported and oversize files are never fetched.
      expect(contentIds(world.calls).sort()).toEqual(["docx1", "lock1", "pdf1", "txt1"]);
      expect((await pageOf(e, "onedrive:pdf1"))!.markdown_body).toContain("## Page 2");
      expect((await pageOf(e, "onedrive:docx1"))!.markdown_body).toContain("Second page: hiring plan for the second office.");
      const txt = (await pageOf(e, "onedrive:txt1"))!;
      expect(txt.markdown_body).toContain("Ship the OneDrive connector after Drive.");
      expect(txt.markdown_body).toContain("OneDrive file");
      expect(txt.type).toBe("connector-file");
      expect(txt.trust_tier).toBe("external");
      expect(txt.compiled_truth).toMatchObject({
        origin: "connector", connector: "onedrive", kind: "file", name: "notes.txt", drive_id: ME_DRIVE,
        web_view_link: `https://${DOWNLOAD_HOST}/personal/owner/Documents/notes.txt`,
      });
      for (const id of ["root0", "dir1", "nb1", "img1", "zip1", "big1", "lock1"]) expect(await live(e, `onedrive:${id}`)).toBe(false);
      const skipped = (await e.query<{ external_id: string; fail_count: number; held_reason: string | null; last_error: string }>(
        `SELECT external_id, fail_count, held_reason, last_error FROM connector_items WHERE account_id = $1 AND last_error LIKE 'skipped:%' ORDER BY external_id`, [account.id])).rows;
      expect(skipped.map((r) => [r.external_id, r.fail_count, r.held_reason])).toEqual([["onedrive:big1", 0, null], ["onedrive:lock1", 0, null], ["onedrive:zip1", 0, null]]);
      expect(skipped.find((r) => r.external_id === "onedrive:lock1")!.last_error).toContain("password-protected");
      expect(skipped.find((r) => r.external_id === "onedrive:big1")!.last_error).toContain("extraction cap");
      // The storage host never saw the bearer token; Graph always did.
      const downloads = world.calls.filter((c) => c.url.hostname === DOWNLOAD_HOST);
      expect(downloads.length).toBe(4);
      expect(downloads.every((c) => c.authorization === null)).toBe(true);
      expect(world.calls.filter((c) => c.url.origin === GRAPH).every((c) => BEARERS.has(c.authorization ?? ""))).toBe(true);

      // The next round: the text file edited, the PDF deleted (Business leaves the name out).
      const methods = graphMethods(world);
      world.calls.length = 0;
      world.content.txt1 = "Plain notes\nThe OneDrive connector shipped.";
      world.drives[ME_DRIVE]!.changes.t1 = {
        next: "t2",
        value: [
          fileItem("txt1", "notes.txt", "application/octet-stream", { lastModifiedDateTime: "2026-11-17T08:00:00Z", file: { mimeType: "text/plain", hashes: { quickXorHash: "qx-txt1-v2" } } }),
          { id: "pdf1", deleted: { state: "deleted" }, parentReference: { driveId: ME_DRIVE } },
        ],
      };
      const delta = await run(db.storage, world, account.id, T0 + DAY);
      expect(delta.status).toBe("success");
      expect((await pageOf(e, "onedrive:txt1"))!.markdown_body).toContain("The OneDrive connector shipped.");
      expect(await softDeleted(e, "onedrive:pdf1")).toBe(true);
      expect(await live(e, "onedrive:docx1")).toBe(true);
      expect(contentIds(world.calls)).toEqual(["txt1"]);
      expect(await cursorOf(e, account.id)).toMatchObject({ link: "/v1.0/me/drive/root/delta?token=t2", full: false });

      methods.push(...graphMethods(world));
      expect(methods.length).toBeGreaterThan(8);
      expect(new Set(methods)).toEqual(new Set(["GET"]));
    } finally { await db.close(); }
  });

  // Value: protects=only Graph's 410 resync answer restarts the round, which then retires what the drive lacks
  // without downloading unchanged files; fails_when=another 4xx resets the cursor, or the resync round deletes
  // nothing or re-downloads everything.
  it("enumerates again only on Graph's 410 resync, and leaves the cursor alone on any other error", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = oneDriveWorld();
      world.drives[ME_DRIVE]!.items = [fileItem("a", "a.txt", "text/plain"), fileItem("b", "b.txt", "text/plain")];
      world.content = { a: "Body of a", b: "Body of b" };
      const { account } = await connect(db.storage, world, ["onedrive"]);
      expect((await run(db.storage, world, account.id)).status).toBe("success");
      const before = await readCursor(e, account.id, ONEDRIVE_STREAM);

      for (const failure of [
        { status: 404, body: { error: { code: "itemNotFound", message: "The resource could not be found." } } },
        { status: 400, body: { error: { code: "invalidRequest", message: "Invalid request" } } },
        { status: 410, body: { error: { code: "gone", message: "Gone" } } },
      ]) {
        world.drives[ME_DRIVE]!.changes.t1 = failure;
        world.calls.length = 0;
        const failed = await run(db.storage, world, account.id, T0 + DAY);
        expect(failed.status).not.toBe("success");
        expect(failed.http_status).toBe(failure.status);
        expect(await readCursor(e, account.id, ONEDRIVE_STREAM)).toBe(before);
        expect(await live(e, "onedrive:a") && await live(e, "onedrive:b")).toBe(true);
        expect(world.calls.some((c) => c.url.pathname === "/v1.0/me/drive/root/delta" && !c.url.searchParams.has("token"))).toBe(false);
      }

      // The token Graph no longer holds: the drive is enumerated again and what it lacks is soft-deleted.
      delete world.drives[ME_DRIVE]!.changes.t1;
      world.drives[ME_DRIVE]!.items = [world.drives[ME_DRIVE]!.items[0]!];
      world.drives[ME_DRIVE]!.latest = "t9";
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY)).status).toBe("success");
      expect(await softDeleted(e, "onedrive:b")).toBe(true);
      expect(await live(e, "onedrive:a")).toBe(true);
      expect(contentIds(world.calls)).toEqual([]);
      expect(await cursorOf(e, account.id)).toMatchObject({ link: "/v1.0/me/drive/root/delta?token=t9", full: false });
    } finally { await db.close(); }
  });

  // Value: protects=a round larger than one run resumes from its nextLink and rests on the deltaLink only after its
  // last page, through a stop at the item cap and a failing page; fails_when=the cursor passes an unsettled page or
  // the round restarts from the beginning.
  it("resumes an interrupted round where it stopped", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = oneDriveWorld();
      world.drives[ME_DRIVE]!.items = ["a", "b", "c"].map((id) => fileItem(id, `${id}.txt`, "text/plain"));
      world.content = { a: "Body of a", b: "Body of b", c: "Body of c" };
      const { account } = await connect(db.storage, world, ["onedrive"]);
      const env = { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "2" };
      world.calls.length = 0;

      const capped = await run(db.storage, world, account.id, T0, env);
      expect(capped.stop_reason).toBe("item_cap_reached");
      const mid = await cursorOf(e, account.id);
      expect(mid).toMatchObject({ full: true });
      expect(mid!.link).toContain("$skiptoken=2");

      world.drives[ME_DRIVE]!.failAt = { 2: { status: 500, body: { error: { code: "generalException" } } } };
      expect((await run(db.storage, world, account.id, T0 + 60_000, env)).status).toBe("partial");
      expect((await cursorOf(e, account.id))!.link).toBe(mid!.link);

      world.drives[ME_DRIVE]!.failAt = undefined;
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + 120_000, env)).status).toBe("success");
      const rounds = world.calls.filter((c) => c.url.pathname === "/v1.0/me/drive/root/delta" && !c.url.searchParams.has("token"));
      expect(rounds.map((c) => c.url.searchParams.get("$skiptoken"))).toEqual(["2"]);
      expect(contentIds(world.calls)).toEqual(["c"]);
      expect(await cursorOf(e, account.id)).toMatchObject({ link: "/v1.0/me/drive/root/delta?token=t1", full: false });
      for (const id of ["a", "b", "c"]) expect(await live(e, `onedrive:${id}`)).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=new and changed files arrive while the drive is still being listed, and the listing takes nothing
  // back; fails_when=changes wait for the end of the listing, or a listed copy older than the change is stored;
  // why_new=the first delta link came only with the last page of the listing, days later on a large drive.
  it("reads what changed at the start of every run while the drive is still being listed", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = oneDriveWorld();
      const text = (id: string, extra: Json = {}) => fileItem(id, `${id}.txt`, "text/plain", extra);
      const ids = Array.from({ length: 10 }, (_, i) => `f${i}`);
      const drive = world.drives[ME_DRIVE]!;
      drive.items = ids.map((id) => text(id));
      world.content = Object.fromEntries([...ids, "new1"].map((id) => [id, `Body of ${id}`]));
      const { account } = await connect(db.storage, world, ["onedrive"]);
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "2" };
      await run(db.storage, world, account.id, T0, env);
      const mid = (await cursorOf(e, account.id))!;
      expect(mid).toMatchObject({ full: true, live: "/v1.0/me/drive/root/delta?token=now" });

      // Later that day the listing's part is spent. A file is added, one not listed yet changes, a stored one is deleted.
      const edited = text("f8", { lastModifiedDateTime: "2026-11-16T10:30:00Z", file: { mimeType: "text/plain", hashes: { quickXorHash: "qx-f8-v2" } } });
      world.content.f8 = "Body of f8, edited";
      drive.changes.now = { next: "now2", value: [text("new1"), edited, { id: "f1", deleted: { state: "deleted" } }] };
      drive.changes.now2 = { next: "now2", value: [] };
      const second = await run(db.storage, world, account.id, T0 + 3_600_000, env);
      expect(second).toMatchObject({ status: "success", stop_reason: "backfill_deferred" });
      expect(await live(e, "onedrive:new1")).toBe(true);
      expect((await pageOf(e, "onedrive:f8"))!.markdown_body).toContain("edited");
      expect(await softDeleted(e, "onedrive:f1")).toBe(true);
      // The delta link moved with what was read, and the listing kept its place.
      expect(await cursorOf(e, account.id)).toMatchObject({ full: true, link: mid.link, live: "/v1.0/me/drive/root/delta?token=now2" });

      // The listing goes on and names f8 and f1 as they were before those changes: neither is taken back.
      const current = [...ids.filter((id) => id !== "f1").map((id) => (id === "f8" ? edited : text(id))), text("new1")];
      const listed = [text("f0"), text("f2"), text("f1"), ...ids.slice(3).map((id) => text(id))];
      const rt = connectorRuntime(db.storage, {
        kek, providers: providers(), env: ENV, now: () => T0 + DAY, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t),
        fetch: async (raw, init) => {
          drive.items = new URL(raw).pathname.endsWith("/root/delta") ? listed : current;
          return graphFetch(world)(raw, init);
        },
      });
      drive.changes.t1 = { next: "t1", value: [] };
      const row = (await rt.loadAccount(account.id))!;
      expect(await runConnectorSync(db.storage, row, rt.depsFor(row))).toMatchObject({ status: "success", stop_reason: null });
      const done = (await cursorOf(e, account.id))!;
      expect(done).toMatchObject({ full: false, link: "/v1.0/me/drive/root/delta?token=t1" });
      expect(done.live).toBeUndefined();
      expect((await pageOf(e, "onedrive:f8"))!.markdown_body).toContain("edited");
      expect(await live(e, "onedrive:f1")).toBe(false);
      for (const id of ids.filter((i) => i !== "f1" && i !== "f2")) expect(await live(e, `onedrive:${id}`)).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=a relisting spread over runs reads changes first too, whatever became of its delta link, and its
  // reconcile retires only what the listing shows gone; fails_when=the relisting drops the delta link it replaces, a
  // refused link stops or restarts the listing, or a file only the changes named counts as missing.
  it("follows changes through a weekly relisting over several runs, and past a delta link Graph gave up", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = oneDriveWorld();
      const text = (id: string) => fileItem(id, `${id}.txt`, "text/plain");
      const drive = world.drives[ME_DRIVE]!;
      drive.items = ["a", "b", "c", "gone"].map(text);
      world.content = Object.fromEntries(["a", "b", "c", "gone", "u", "v", "w", "x", "early", "late"].map((id) => [id, `Body of ${id}`]));
      const { account } = await connect(db.storage, world, ["onedrive"]);
      await run(db.storage, world, account.id);
      // A week on: `gone` went without an entry saying so, and four files nothing named are new to the listing.
      drive.items = ["u", "v", "w", "x", "a", "b", "c"].map(text);
      drive.changes.t1 = { next: "t2", value: [text("early")] };
      drive.latest = "t9";
      const env = { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "2" };
      const at = T0 + 8 * DAY;
      expect(await run(db.storage, world, account.id, at, env)).toMatchObject({ status: "success", stop_reason: "backfill_deferred" });
      expect(await live(e, "onedrive:early")).toBe(true);
      const first = (await cursorOf(e, account.id))!;
      expect(first).toMatchObject({ full: true, live: "/v1.0/me/drive/root/delta?token=t2" });
      expect(first.since).not.toBeNull();

      // Graph gave that link up (410): the listing goes on where it was, with a new one.
      expect((await run(db.storage, world, account.id, at + 900_000, env)).status).toBe("success");
      const second = (await cursorOf(e, account.id))!;
      expect(second).toMatchObject({ full: true, since: first.since, live: "/v1.0/me/drive/root/delta?token=now" });
      expect(second.link).not.toBe(first.link);

      drive.changes.now = { next: "now2", value: [text("late")] };
      drive.items = [...drive.items, text("early")];
      expect((await run(db.storage, world, account.id, at + 1_800_000)).status).toBe("success");
      expect(await cursorOf(e, account.id)).toMatchObject({ full: false, link: "/v1.0/me/drive/root/delta?token=t9" });
      expect(await softDeleted(e, "onedrive:gone")).toBe(true);
      for (const id of ["a", "b", "c", "u", "v", "w", "x", "early", "late"]) expect(await live(e, `onedrive:${id}`)).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=SharePoint reads only the libraries of the sites the account lists, each on its own cursor;
  // fails_when=an unlisted site is read, an absent list reads anything, or two libraries share one cursor.
  it("reads only listed SharePoint sites, one cursor per library", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world: GraphWorld = {
        calls: [], ms: { calls: [], grantedScope: grant(SITES_READ_ALL) },
        sites: { "contoso.sharepoint.com:/sites/Team": SITE_TEAM, "contoso.sharepoint.com:/sites/Other": SITE_OTHER },
        libraries: {
          [SITE_TEAM]: [
            { id: LIB_A, name: "Documents", driveType: "documentLibrary" },
            { id: LIB_B, name: "Contracts", driveType: "documentLibrary" },
            { id: "b!notALibrary9", name: "Pages", driveType: "business" },
          ],
          [SITE_OTHER]: [{ id: LIB_OTHER, name: "Documents", driveType: "documentLibrary" }],
        },
        drives: {
          [LIB_A]: { latest: "a1", changes: {}, items: [fileItem("x1", "plan.txt", "text/plain", {}, LIB_A)] },
          [LIB_B]: { latest: "b1", changes: {}, items: [fileItem("x1", "contract.txt", "text/plain", {}, LIB_B), fileItem("y1", "nda.txt", "text/plain", {}, LIB_B)] },
          [LIB_OTHER]: { latest: "o1", changes: {}, items: [fileItem("z1", "secret.txt", "text/plain", {}, LIB_OTHER)] },
        },
        content: { x1: "Library text", y1: "NDA text", z1: "Other site text" },
      };
      const { account } = await connect(db.storage, world, ["sharepoint"]);

      // No site listed: SharePoint reads nothing at all.
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id)).status).not.toBe("failed");
      expect(world.calls).toEqual([]);

      await setAccountConfig(e, account.id, { sharepoint_sites: ["https://contoso.sharepoint.com/sites/Team"] });
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id)).status).toBe("success");
      expect(await live(e, `sharepoint:${LIB_A}:x1`)).toBe(true);
      expect(await live(e, `sharepoint:${LIB_B}:x1`)).toBe(true);
      expect(await live(e, `sharepoint:${LIB_B}:y1`)).toBe(true);
      expect((await pageOf(e, `sharepoint:${LIB_A}:x1`))!.markdown_body).toContain("SharePoint file");
      expect(await pageOf(e, `sharepoint:${LIB_OTHER}:z1`)).toBeUndefined();
      expect(world.calls.some((c) => c.url.pathname.includes(SITE_OTHER) || c.url.pathname.includes(LIB_OTHER) || c.url.pathname.includes("Other"))).toBe(false);
      expect(await cursorOf(e, account.id, sharepointStream(LIB_A))).toMatchObject({ link: `/v1.0/drives/${LIB_A}/root/delta?token=a1` });
      expect(await cursorOf(e, account.id, sharepointStream(LIB_B))).toMatchObject({ link: `/v1.0/drives/${LIB_B}/root/delta?token=b1` });
      expect(await readCursor(e, account.id, sharepointStream("b!notALibrary9"))).toBeNull();

      // Each library moves on its own cursor: a deletion in B leaves A's page and cursor alone.
      world.drives[LIB_A]!.changes.a1 = { next: "a1", value: [] };
      world.drives[LIB_B]!.changes.b1 = { next: "b2", value: [{ id: "x1", deleted: {}, parentReference: { driveId: LIB_B } }] };
      expect((await run(db.storage, world, account.id, T0 + DAY)).status).toBe("success");
      expect(await softDeleted(e, `sharepoint:${LIB_B}:x1`)).toBe(true);
      expect(await live(e, `sharepoint:${LIB_A}:x1`)).toBe(true);
      expect((await cursorOf(e, account.id, sharepointStream(LIB_A)))!.link).toEndWith("token=a1");
      expect((await cursorOf(e, account.id, sharepointStream(LIB_B)))!.link).toEndWith("token=b2");

      // A file B's complete listing leaves out answers 404, as it would had the account lost access: its page stays.
      world.drives[LIB_B]!.items = [];
      world.drives[LIB_B]!.latest = "b9";
      delete world.drives[LIB_B]!.changes.b2;
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY)).counts).toMatchObject({ deletions_seen: 1, deletions_applied: 0 });
      expect(world.calls.some((c) => c.url.pathname === `/v1.0/drives/${LIB_B}/items/y1`)).toBe(true);
      expect(await live(e, `sharepoint:${LIB_B}:y1`)).toBe(true);
      expect(await count(e, `SELECT count(*)::int AS n FROM connector_items WHERE external_id = $1 AND proof_state = 'access_lost'`, [`sharepoint:${LIB_B}:y1`])).toBe(1);
      expect(new Set(graphMethods(world))).toEqual(new Set(["GET"]));
    } finally { await db.close(); }
  });

  // Value: protects=only a deleted facet or a complete listing deletes a file; fails_when=a 404 from /content for
  // a file the delta feed still lists soft-deletes its live page or lets the cursor pass it.
  it("keeps a page whose download answers 404 while the feed lists the file, and reads it again next run", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = oneDriveWorld();
      world.drives[ME_DRIVE]!.items = [fileItem("a", "a.txt", "text/plain")];
      world.content = { a: "First body of a" };
      const { account } = await connect(db.storage, world, ["onedrive"]);
      expect((await run(db.storage, world, account.id)).status).toBe("success");

      const edited = fileItem("a", "a.txt", "text/plain", { lastModifiedDateTime: "2026-11-17T08:00:00Z", file: { mimeType: "text/plain", hashes: { quickXorHash: "qx-a-v2" } } });
      world.drives[ME_DRIVE]!.changes.t1 = { next: "t2", value: [edited] };
      delete world.content.a;
      const failed = await run(db.storage, world, account.id, T0 + DAY);
      expect(failed.status).not.toBe("success");
      expect(await live(e, "onedrive:a")).toBe(true);
      expect((await pageOf(e, "onedrive:a"))!.markdown_body).toContain("First body of a");
      const row = (await e.query<{ fail_count: number; deleted_upstream_at: unknown }>(
        `SELECT fail_count, deleted_upstream_at FROM connector_items WHERE account_id = $1 AND external_id = 'onedrive:a'`, [account.id])).rows[0]!;
      expect(row.fail_count).toBeGreaterThan(0);
      expect(row.deleted_upstream_at).toBeNull();
      expect((await cursorOf(e, account.id))!.link).toEndWith("token=t1");

      world.content.a = "Second body of a";
      expect((await run(db.storage, world, account.id, T0 + DAY + 60_000)).status).toBe("success");
      expect((await pageOf(e, "onedrive:a"))!.markdown_body).toContain("Second body of a");
      expect((await cursorOf(e, account.id))!.link).toEndWith("token=t2");
    } finally { await db.close(); }
  });

  /** A OneDrive account synced once over a, b and c, whose next round Graph answers with a resync. */
  async function syncedThenResync(storage: Storage) {
    const world = oneDriveWorld();
    world.drives[ME_DRIVE]!.items = ["a", "b", "c"].map((id) => fileItem(id, `${id}.txt`, "text/plain"));
    world.content = { a: "Body of a", b: "Body of b", c: "Body of c" };
    const { account } = await connect(storage, world, ["onedrive"]);
    expect((await run(storage, world, account.id)).status).toBe("success");
    world.drives[ME_DRIVE]!.latest = "t9";
    return { world, account };
  }

  const itemRow = async (e: Engine, accountId: string, ext: string) =>
    (await e.query<{ fail_count: number; deleted_upstream_at: unknown }>(
      `SELECT fail_count, deleted_upstream_at FROM connector_items WHERE account_id = $1 AND external_id = $2`, [accountId, ext])).rows[0]!;

  // Value: protects=a full listing retires only what it positively did not list; fails_when=an entry with unknown
  // metadata is skipped silently and the reconcile then soft-deletes its page.
  it("keeps a page whose full-listing entry lacks its file facet, and reconciles nothing from that listing", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedThenResync(db.storage);
      // After the resync, b comes back without a file facet and c is not listed at all.
      world.drives[ME_DRIVE]!.items = [world.drives[ME_DRIVE]!.items[0]!, { id: "b", name: "b.txt", size: 9, parentReference: { driveId: ME_DRIVE } }];
      await run(db.storage, world, account.id, T0 + DAY);
      expect(await live(e, "onedrive:b")).toBe(true);
      expect((await itemRow(e, account.id, "onedrive:b")).fail_count).toBeGreaterThan(0);
      // The listing was not complete, so it retires nothing, c included.
      expect(await live(e, "onedrive:c")).toBe(true);
      expect(await live(e, "onedrive:a")).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=a file that turns into one Memrain no longer reads keeps its page instead of being reconciled
  // away; fails_when=an oversize or media entry of a complete listing goes unseen and its page is retired.
  it("keeps the pages of files a complete listing now skips or refuses", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedThenResync(db.storage);
      const [a, b] = world.drives[ME_DRIVE]!.items;
      world.drives[ME_DRIVE]!.items = [
        { ...a!, size: 64 * 1024 * 1024, lastModifiedDateTime: "2026-11-17T08:00:00Z" },
        { ...b!, name: "b.png", file: { mimeType: "image/png" }, image: {}, lastModifiedDateTime: "2026-11-17T08:00:00Z" },
      ];
      expect((await run(db.storage, world, account.id, T0 + DAY)).status).toBe("success");
      for (const id of ["a", "b"]) {
        expect(await live(e, `onedrive:${id}`)).toBe(true);
        expect((await itemRow(e, account.id, `onedrive:${id}`)).deleted_upstream_at).toBeNull();
      }
      // c is truly gone from a complete listing: retired.
      expect(await softDeleted(e, "onedrive:c")).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=a held file still listed keeps its page, and a held file a complete listing no longer includes
  // is retired; fails_when=the reconcile skips held items (a gone file's page is kept forever) or retires a held file
  // the listing did include while its hold was still waiting out its back-off.
  it("retires a held file a complete listing no longer includes, and keeps one it still includes", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedThenResync(db.storage);
      const [a, b, c] = world.drives[ME_DRIVE]!.items;
      const heldA = { ...a!, size: 64 * 1024 * 1024, lastModifiedDateTime: "2026-11-17T08:00:00Z" };
      world.drives[ME_DRIVE]!.items = [heldA, { ...b!, name: "b.png", file: { mimeType: "image/png" }, image: {}, lastModifiedDateTime: "2026-11-17T08:00:00Z" }, c!];
      expect((await run(db.storage, world, account.id, T0 + DAY)).status).toBe("success");
      const held = await e.query<{ external_id: string }>(
        `SELECT external_id FROM connector_items WHERE account_id = $1 AND held_reason IS NOT NULL ORDER BY external_id`, [account.id]);
      expect(held.rows.map(r => r.external_id)).toEqual(["onedrive:a", "onedrive:b"]);

      // Graph asks for a resync again: the listing includes a (still held, its back-off not over) and c, not b.
      await e.query(`UPDATE connector_items SET held_until = $2 WHERE account_id = $1 AND held_reason IS NOT NULL`,
        [account.id, new Date(T0 + 30 * DAY).toISOString()]);
      world.drives[ME_DRIVE]!.items = [heldA, c!];
      world.drives[ME_DRIVE]!.latest = "t10";
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY)).status).toBe("success");
      expect(await live(e, "onedrive:a")).toBe(true);
      expect(await softDeleted(e, "onedrive:b")).toBe(true);
      expect(await live(e, "onedrive:c")).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=a delta page without its `value` array, or with a link off Graph, fails instead of reading as
  // empty; fails_when=a full listing answered without `value` ends and reconciles every stored file away.
  it("fails a delta page without its value array or a usable link, deleting nothing", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedThenResync(db.storage);
      const realFetch = graphFetch(world);
      const broken = (body: Json): FetchFn => async (raw, init) => {
        const url = new URL(raw);
        if (url.origin === GRAPH && url.pathname === "/v1.0/me/drive/root/delta" && !url.searchParams.has("token")) return Response.json(body);
        return realFetch(raw, init);
      };
      for (const body of [{ "@odata.deltaLink": `${GRAPH}/v1.0/me/drive/root/delta?token=t9` }, { value: [], "@odata.nextLink": "https://evil.example.test/v1.0/x" }]) {
        const rt = connectorRuntime(db.storage, {
          kek, providers: providers(), fetch: broken(body), env: ENV, now: () => T0 + DAY, sleep: async () => {},
          embedFn: async (t: string) => deterministicEmbed(t),
        });
        const acct = (await rt.loadAccount(account.id))!;
        expect((await runConnectorSync(db.storage, acct, rt.depsFor(acct))).status).not.toBe("success");
        for (const id of ["a", "b", "c"]) expect(await live(e, `onedrive:${id}`)).toBe(true);
        // The lost delta link is given up, and the listing that replaces it has not begun.
        expect((await cursorOf(e, account.id))!.link).toBe("/v1.0/me/drive/root/delta");
      }
    } finally { await db.close(); }
  });

  // Value: protects=a file of a type no extractor reads is seen with its reason, never held or retried, an earlier
  // hold on it is released, and a file that had a page and turns unreadable keeps it under a hold; fails_when=
  // unsupported files count as failures or holds again.
  it("records a file of an unread type as seen without failing or holding it", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedThenResync(db.storage);
      const row = async (id: string) => (await e.query<{ fail_count: number; held_reason: string | null; last_error: string | null }>(
        `SELECT fail_count, held_reason, last_error FROM connector_items WHERE account_id = $1 AND external_id = $2`, [account.id, `onedrive:${id}`])).rows[0];
      world.drives[ME_DRIVE]!.changes.t1 = { next: "t2", value: [fileItem("zip1", "archive.zip", "application/zip")] };
      const r = await run(db.storage, world, account.id, T0 + DAY);
      expect(r.status).toBe("success");
      expect(r.counts.items_held).toBe(0);
      expect(await row("zip1")).toMatchObject({ fail_count: 0, held_reason: null });
      expect((await row("zip1"))!.last_error).toContain("unsupported_type");

      await e.query(`UPDATE connector_items SET fail_count = 1, held_reason = 'unsupported_type', held_until = $3 WHERE account_id = $1 AND external_id = $2`,
        [account.id, "onedrive:zip1", new Date(T0 + 30 * DAY).toISOString()]);
      const b = world.drives[ME_DRIVE]!.items[1]!;
      world.drives[ME_DRIVE]!.changes.t2 = {
        next: "t3",
        value: [fileItem("zip1", "archive.zip", "application/zip"), { ...b, name: "b.bin", file: { mimeType: "application/zip" }, lastModifiedDateTime: "2026-11-20T09:00:00Z" }],
      };
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY)).status).toBe("success");
      expect(await row("zip1")).toMatchObject({ fail_count: 0, held_reason: null });
      expect(await live(e, "onedrive:b")).toBe(true);
      expect((await row("b"))!.held_reason).not.toBeNull();
    } finally { await db.close(); }
  });

  // Value: protects=a script a build tool wrote makes no page, by its name before any download and by its text after one,
  // while code a person wrote is read; fails_when=every text type is taken for a document.
  it("leaves minified and generated code out, and reads code a person wrote", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedThenResync(db.storage);
      const code = { lib: "lib.min.js", app: "app.js", own: "report.js" };
      Object.assign(world.content, { lib: "x", app: "!function(){".padEnd(3_000, "var a=1;b(a);"), own: "// Sends the weekly report.\nexport function report() {\n  return 1;\n}\n" });
      world.drives[ME_DRIVE]!.changes.t1 = { next: "t2", value: Object.entries(code).map(([id, name]) => fileItem(id, name, "text/javascript")) };
      world.calls.length = 0;
      expect(await run(db.storage, world, account.id, T0 + DAY)).toMatchObject({ status: "success", counts: { items_held: 0 } });
      expect([await live(e, "onedrive:lib"), await live(e, "onedrive:app"), await live(e, "onedrive:own")]).toEqual([false, false, true]);
      expect(world.calls.some(c => c.url.pathname.includes("/lib/content"))).toBe(false);
    } finally { await db.close(); }
  });

  // Value: protects=Word, Excel and PowerPoint 97-2003 files and Outlook messages are downloaded and read, and one
  // skipped as an unread type before they were is read the next time it is listed, at the very same version;
  // fails_when=the legacy types stay refused, or the old unsupported_type skip keeps the file out.
  it("reads 97-2003 Office files and Outlook messages, including one skipped before as an unread type", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedThenResync(db.storage);
      const msg = makeCfb({
        "__properties_version1.0": new Uint8Array(32),
        "__substg1.0_0037001F": new Uint8Array(Buffer.from("Kickoff notes\0", "utf16le")),
        "__substg1.0_1000001F": new Uint8Array(Buffer.from("Agenda for the kickoff.", "utf16le")),
      });
      const items = [
        fileItem("doc1", "quarterly.doc", "application/msword"),
        fileItem("xls1", "sheets.xls", "application/vnd.ms-excel"),
        fileItem("ppt1", "slides.ppt", "application/vnd.ms-powerpoint"),
        fileItem("msg1", "kickoff.msg", "application/octet-stream"),
      ];
      world.content = { ...world.content, xls1: fixture("sheets.xls"), ppt1: fixture("slides.ppt"), msg1: msg };
      world.drives[ME_DRIVE]!.changes.t1 = { next: "t2", value: items };
      await run(db.storage, world, account.id, T0 + DAY);
      for (const [id, text] of [["xls1", "## Sheet: Q1"], ["ppt1", "## Slide 2"], ["msg1", "Subject: Kickoff notes"]] as const) {
        expect((await pageOf(e, `onedrive:${id}`))!.markdown_body).toContain(text);
      }

      // doc1 as a run before this release left it: seen at this version and skipped as a type no extractor read.
      const version = (await e.query<{ external_version: string }>(
        `SELECT external_version FROM connector_items WHERE account_id = $1 AND external_id = 'onedrive:doc1'`, [account.id])).rows[0]!.external_version;
      await e.query(`UPDATE connector_items SET fail_count = 0, held_reason = NULL, held_until = NULL,
        last_error = 'skipped: unsupported_type: files of this type are not read' WHERE account_id = $1 AND external_id = 'onedrive:doc1'`, [account.id]);
      expect(await priorSkip(e, account.id, "onedrive:doc1", version)).toEqual({ code: "unsupported_type", message: "files of this type are not read" });

      world.content.doc1 = fixture("quarterly.doc");
      world.calls.length = 0;
      for (const token of ["t1", "t2"]) world.drives[ME_DRIVE]!.changes[token] = { next: "t3", value: [items[0]!] };
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY)).status).toBe("success");
      expect(contentIds(world.calls)).toEqual(["doc1"]);
      const doc = (await pageOf(e, "onedrive:doc1"))!;
      expect(doc.markdown_body).toContain("Second page: hiring plan for the second office.");
      expect(doc.compiled_truth).toMatchObject({ format: "doc", name: "quarterly.doc" });
    } finally { await db.close(); }
  });

  // Value: protects=a file downloaded and refused as unsupported before the extractor read its format is downloaded
  // again unchanged, while a refusal under the current formats is not; fails_when=extract_unsupported holds for good
  // (the file is never read), or holds never (every unreadable file is downloaded on every listing).
  it("downloads again a file skipped as extract_unsupported under an older formats revision", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedThenResync(db.storage);
      const item = fileItem("xls1", "budget.bin", "application/octet-stream", { name: "budget.xls" });
      world.drives[ME_DRIVE]!.changes.t1 = { next: "t2", value: [item] };
      // No content yet: the 404 records the item at its version.
      await run(db.storage, world, account.id, T0 + DAY);
      const skipAs = (message: string) => e.query(`UPDATE connector_items SET fail_count = 0, held_reason = NULL, held_until = NULL,
        last_error = $2 WHERE account_id = $1 AND external_id = 'onedrive:xls1'`, [account.id, `skipped: extract_unsupported: ${message}`]);
      world.content.xls1 = fixture("sheets.xls");

      // Refused under the current formats: skipped again without a download.
      await skipAs(withFormatsRevision("the file is not in a format the extractor reads"));
      world.calls.length = 0;
      for (const token of ["t1", "t2"]) world.drives[ME_DRIVE]!.changes[token] = { next: "t2", value: [item] };
      await run(db.storage, world, account.id, T0 + 2 * DAY);
      expect(contentIds(world.calls)).toEqual([]);

      // Refused before this extractor (no revision named): downloaded and read.
      await skipAs("the file is not in a format the extractor reads");
      world.calls.length = 0;
      await run(db.storage, world, account.id, T0 + 3 * DAY);
      expect(contentIds(world.calls)).toEqual(["xls1"]);
      expect((await pageOf(e, "onedrive:xls1"))!.markdown_body).toContain("## Sheet: Q1");
    } finally { await db.close(); }
  });

  // Value: protects=a drive last listed under an older extractor is listed again at once, under the backfill caps,
  // so files skipped as unreadable are read a few per run instead of hundreds in one; fails_when=the re-read waits for
  // the weekly relist, or takes the run's own 500-item cap and floods the database in one run.
  it("lists a drive last listed under an older extractor again, paced by the backfill caps", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedThenResync(db.storage);
      const ids = ["x1", "x2", "x3", "x4", "x5"];
      world.drives[ME_DRIVE]!.items = ids.map((id) => fileItem(id, `${id}.xls`, "application/vnd.ms-excel"));
      world.content = Object.fromEntries(ids.map((id) => [id, fixture("sheets.xls")]));
      // The cursor as an earlier release left it: a delta link a day old, no formats revision.
      const old = (await cursorOf(e, account.id))!;
      const { formats: _formats, ...stale } = old;
      await writeCursor(e, account.id, ONEDRIVE_STREAM, JSON.stringify(stale), new Date(T0));
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2" };
      const read: string[] = [];
      for (let n = 1; n <= 3; n++) {
        world.calls.length = 0;
        await run(db.storage, world, account.id, T0 + n * 3_600_000, env);
        const got = contentIds(world.calls);
        expect(got.length).toBeLessThanOrEqual(2);
        read.push(...got);
      }
      expect(read.sort()).toEqual(ids);
      for (const id of ids) expect((await pageOf(e, `onedrive:${id}`))!.markdown_body).toContain("## Sheet: Q1");
      // Done: back on a delta link, marked with the current formats revision, and no longer a re-read.
      const after = (await cursorOf(e, account.id))!;
      expect(after).toMatchObject({ full: false, formats: EXTRACT_FORMATS_REVISION });
      expect(microsoftDriveAdapter(syncAccount(["onedrive"])).rereadListing!(JSON.stringify(after))).toBe(false);
    } finally { await db.close(); }
  });

  // Value: protects=a file that cannot be read until it changes (password-protected here) is skipped, not downloaded
  // again while unchanged, read again once it changes, and an old hold on it is released with its notice;
  // fails_when=permanent per-file states are held and retried, or a skipped file is re-downloaded every round.
  it("skips a file that cannot be read until it changes, and reads it again once it does", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedThenResync(db.storage);
      world.content.lock1 = fixture("quarterly-locked.pdf");
      world.drives[ME_DRIVE]!.changes.t1 = { next: "t2", value: [fileItem("lock1", "locked.pdf", "application/pdf")] };
      const r = await run(db.storage, world, account.id, T0 + DAY);
      expect(r.status).toBe("success");
      expect(r.counts.items_held).toBe(0);
      expect(r.counts.items_skipped).toBe(1);
      const row = async () => (await e.query<{ fail_count: number; held_reason: string | null; last_error: string | null }>(
        `SELECT fail_count, held_reason, last_error FROM connector_items WHERE account_id = $1 AND external_id = 'onedrive:lock1'`, [account.id])).rows[0]!;
      expect(await row()).toMatchObject({ fail_count: 0, held_reason: null });
      expect((await row()).last_error).toContain("extract_encrypted");

      // Seen again unchanged: skipped again without being downloaded.
      world.drives[ME_DRIVE]!.changes.t2 = { next: "t3", value: [fileItem("lock1", "locked.pdf", "application/pdf")] };
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY)).status).toBe("success");
      expect(contentIds(world.calls)).not.toContain("lock1");
      expect(await row()).toMatchObject({ fail_count: 0, held_reason: null });

      // A hold an earlier version left, with its notice: read once more, skipped, the hold released and the notice resolved.
      await e.query(`UPDATE connector_items SET fail_count = 1, held_reason = 'extract_encrypted', held_until = $2 WHERE account_id = $1 AND external_id = 'onedrive:lock1'`,
        [account.id, new Date(T0 + 30 * DAY).toISOString()]);
      await e.query(`INSERT INTO connector_notices (account_id, kind, detail, created_at) VALUES ($1, 'items_held', '1 item(s) held', now())`, [account.id]);
      world.drives[ME_DRIVE]!.changes.t3 = { next: "t4", value: [fileItem("lock1", "locked.pdf", "application/pdf")] };
      expect((await run(db.storage, world, account.id, T0 + 3 * DAY)).status).toBe("success");
      expect(await row()).toMatchObject({ fail_count: 0, held_reason: null });
      expect(await count(e, `SELECT count(*)::int AS n FROM connector_notices WHERE account_id = $1 AND kind = 'items_held' AND resolved_at IS NULL`, [account.id])).toBe(0);

      world.content.lock1 = fixture("quarterly.pdf");
      world.drives[ME_DRIVE]!.changes.t4 = {
        next: "t5", value: [fileItem("lock1", "locked.pdf", "application/pdf", { lastModifiedDateTime: "2026-11-25T09:00:00Z", file: { mimeType: "application/pdf", hashes: { quickXorHash: "qx-lock1-v2" } } })],
      };
      expect((await run(db.storage, world, account.id, T0 + 4 * DAY)).status).toBe("success");
      expect(await live(e, "onedrive:lock1")).toBe(true);
      expect((await pageOf(e, "onedrive:lock1"))!.markdown_body).toContain("## Page 2");
    } finally { await db.close(); }
  });

  // Value: protects=a file whose tries are spent at this revision is not downloaded when Graph lists it again;
  // fails_when=the adapter fetches the body before it looks at the hold; why_new=the engine test has no download.
  it("does not download a file again whose tries are spent", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedThenResync(db.storage);
      await e.query(`UPDATE connector_items SET fail_count = 10, held_reason = 'extract_corrupt', held_until = $2 WHERE account_id = $1 AND external_id = 'onedrive:a'`,
        [account.id, new Date(T0).toISOString()]);
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + DAY)).status).toBe("success");
      expect(contentIds(world.calls)).toEqual([]);
      expect(await live(e, "onedrive:a")).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=only a successful download whose body passes the cap is a permanently oversized file; a large
  // rate-limit or server-error body from the storage host stays a transient failure; fails_when=a capped 403 or
  // 503 body is skipped as oversize and that version is never read again.
  it("skips as oversize only a successful download past the cap, never a large error body", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const env = { ...ENV, MEMRAIN_FILE_EXTRACT_MAX_BYTES: "1000" };
      const world = oneDriveWorld();
      world.drives[ME_DRIVE]!.items = [fileItem("p1", "report.pdf", "application/pdf", { size: 100 })];
      world.content = { p1: new Uint8Array(5000) };
      const { account } = await connect(db.storage, world, ["onedrive"]);
      const lastError = async () => (await e.query<{ last_error: string | null }>(
        `SELECT last_error FROM connector_items WHERE account_id = $1 AND external_id = 'onedrive:p1'`, [account.id])).rows[0]?.last_error ?? "";
      for (const status of [403, 503]) {
        world.downloadReply = { status, body: JSON.stringify({ error: { code: "throttled", message: "x".repeat(5000) } }) };
        expect((await run(db.storage, world, account.id, T0, env)).status).not.toBe("success");
        expect(await lastError()).not.toContain("skipped:");
      }
      world.downloadReply = undefined;
      expect((await run(db.storage, world, account.id, T0, env)).status).toBe("success");
      expect(await lastError()).toContain("skipped: oversize");
    } finally { await db.close(); }
  });

  // Value: protects=a file skipped because of an extraction cap (too large, or no text before the row cap) is read
  // again once the cap is raised, the file version unchanged; fails_when=the stored skip is reused and the file is never read.
  it.each([
    { name: "report.pdf", mime: "application/pdf", bytes: () => fixture("quarterly.pdf"), cap: { MEMRAIN_FILE_EXTRACT_MAX_BYTES: "1000" }, why: "oversize" },
    { name: "late.csv", mime: "text/csv", bytes: () => new TextEncoder().encode("\n\n\ntotal,12\n"), cap: { MEMRAIN_FILE_EXTRACT_MAX_ROWS: "2" }, why: "extract_cut_short" },
  ])("reads a file skipped as $why again when the cap is raised", async ({ name, mime, bytes, cap, why }) => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = oneDriveWorld();
      world.drives[ME_DRIVE]!.items = [fileItem("p1", name, mime, { size: bytes().length })];
      world.content = { p1: bytes() };
      world.drives[ME_DRIVE]!.changes.t1 = { next: "t1", value: [world.drives[ME_DRIVE]!.items[0]!] };
      const { account } = await connect(db.storage, world, ["onedrive"]);
      expect((await run(db.storage, world, account.id, T0, { ...ENV, ...cap })).status).toBe("success");
      expect(await live(e, "onedrive:p1")).toBe(false);
      expect((await e.query<{ last_error: string }>(`SELECT last_error FROM connector_items WHERE external_id = 'onedrive:p1'`)).rows[0]!.last_error)
        .toStartWith(`skipped: ${why}: `);
      expect((await run(db.storage, world, account.id, T0 + DAY, ENV)).status).toBe("success");
      expect(await live(e, "onedrive:p1")).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=a downloaded text file stops at the extraction character cap and says so; fails_when=the
  // adapter reads text without the extractor's limits or drops the truncated mark.
  it("cuts a file's text at the extraction character cap and marks the page truncated", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = oneDriveWorld();
      world.drives[ME_DRIVE]!.items = [fileItem("long1", "long.txt", "text/plain")];
      world.content = { long1: `${"head ".repeat(8)}TAIL-MARKER ${"x".repeat(200)}` };
      const { account } = await connect(db.storage, world, ["onedrive"]);
      expect((await run(db.storage, world, account.id, T0, { ...ENV, MEMRAIN_FILE_EXTRACT_MAX_CHARS: "40" })).status).toBe("success");
      const page = (await pageOf(e, "onedrive:long1"))!;
      expect(page.markdown_body).toContain("head head");
      expect(page.markdown_body).not.toContain("TAIL-MARKER");
      expect(page.markdown_body).toContain("longer than the extraction cap");
      expect(page.compiled_truth.truncated).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=a OneDrive or SharePoint page keeps the slug its connector item points at, so an upstream
  // deletion still retires it; fails_when=a manual rename of such a page goes through.
  it("refuses a manual rename of a OneDrive page, so an upstream deletion still retires it", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = oneDriveWorld();
      world.drives[ME_DRIVE]!.items = [fileItem("a", "a.txt", "text/plain")];
      world.content = { a: "Body of a" };
      const { account } = await connect(db.storage, world, ["onedrive"]);
      expect((await run(db.storage, world, account.id)).status).toBe("success");
      const slug = (await pageOf(e, "onedrive:a"))!.slug;
      const err = await renamePage(db.storage, slug, "notes/kept-copy", { manual: true }).catch((x) => x);
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe("importer_managed");

      world.drives[ME_DRIVE]!.changes.t1 = { next: "t2", value: [{ id: "a", deleted: {} }] };
      expect((await run(db.storage, world, account.id, T0 + DAY)).status).toBe("success");
      expect(await softDeleted(e, "onedrive:a")).toBe(true);
      expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE slug = 'notes/kept-copy'`)).toBe(0);
    } finally { await db.close(); }
  });

  /** A world with the owner's OneDrive and one SharePoint site with one library. */
  function bothWorld(): GraphWorld {
    const w = oneDriveWorld();
    w.drives[ME_DRIVE]!.items = [fileItem("own1", "mine.txt", "text/plain")];
    w.content = { own1: "My own notes", x1: "Library text" };
    w.sites = { "contoso.sharepoint.com:/sites/Team": SITE_TEAM };
    w.libraries = { [SITE_TEAM]: [{ id: LIB_A, name: "Documents", driveType: "documentLibrary" }] };
    w.drives[LIB_A] = { latest: "a1", changes: {}, items: [fileItem("x1", "plan.txt", "text/plain", {}, LIB_A)] };
    return w;
  }

  /** Connect again into a source that already exists; `accountId` is the account row's own action. */
  async function connectAgain(storage: Storage, world: GraphWorld, services: string[], accountId?: string) {
    const e = storage.engine();
    const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: graphFetch(world), env: ENV, now: () => T0 };
    const started = await startConnect(deps, {
      provider: "microsoft", sourceId: SOURCE, services, principalRef: "admin:operator", session: { kind: "admin", id: SESSION }, redirectUri,
      ...(accountId === undefined ? {} : { accountId }),
    });
    const url = new URL(started.authorizeUrl);
    const done = await completeConnect(deps, { provider: "microsoft", state: url.searchParams.get("state"), code: "M.C512_test-auth-code", session: { kind: "admin", id: SESSION } });
    return { ...done, scope: url.searchParams.get("scope") };
  }

  const accountsIn = async (e: Engine) =>
    (await e.query<{ id: string; services: string[] }>(`SELECT id, services FROM connector_accounts WHERE source_id = $1`, [SOURCE])).rows;

  // Value: protects=one connect with both file services ticked makes one account that reads both, asking for both
  // file scopes and nothing of Outlook; fails_when=the pair is split, a scope is missing, or Mail/Calendar is asked.
  it("connects OneDrive and SharePoint together as one account", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = bothWorld();
      world.ms.grantedScope = `https://graph.microsoft.com/${FILES_READ_ALL} ${grant(SITES_READ_ALL)}`;
      const { account, scope } = await connect(db.storage, world, ["onedrive", "sharepoint"]);
      expect(account.services).toEqual(["onedrive", "sharepoint"]);
      expect(scope).toBe(`openid email offline_access User.Read ${FILES_READ_ALL} ${SITES_READ_ALL}`);
      expect(scope).not.toContain("Mail.Read");
      expect(scope).not.toContain("Calendars.Read");
      expect(await accountsIn(e)).toHaveLength(1);
    } finally { await db.close(); }
  });

  // Value: protects=adding OneDrive to a SharePoint account (the operator's report) keeps SharePoint, its sites and
  // its library cursors, and both kinds of stream then sync from the one account; fails_when=a second connect
  // replaces the account's services, so the site picker and the SharePoint sync silently disappear.
  it("adds OneDrive to a connected SharePoint account without dropping SharePoint, its sites or its cursors", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = bothWorld();
      world.ms.grantedScope = grant(SITES_READ_ALL);
      const { account } = await connect(db.storage, world, ["sharepoint"]);
      await setAccountConfig(e, account.id, { sharepoint_sites: ["https://contoso.sharepoint.com/sites/Team"] });
      expect((await run(db.storage, world, account.id)).status).toBe("success");
      expect(await live(e, `sharepoint:${LIB_A}:x1`)).toBe(true);

      // Microsoft answers the OneDrive grant with every scope the user consented to, Sites.Read.All included.
      world.ms.grantedScope = `https://graph.microsoft.com/${FILES_READ_ALL} ${grant(SITES_READ_ALL)}`;
      const again = await connectAgain(db.storage, world, ["onedrive"]);
      expect(again.reconnected).toBe(true);
      expect(again.account.id).toBe(account.id);
      expect(again.account.services).toEqual(["onedrive", "sharepoint"]);
      expect(again.account.config["sharepoint_sites"]).toEqual(["https://contoso.sharepoint.com/sites/Team"]);
      expect(await accountsIn(e)).toHaveLength(1);
      expect((await cursorOf(e, account.id, sharepointStream(LIB_A)))!.link).toEndWith("token=a1");

      world.drives[LIB_A]!.changes.a1 = { next: "a2", value: [] };
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + DAY)).status).toBe("success");
      expect(await live(e, "onedrive:own1")).toBe(true);
      expect(await live(e, `sharepoint:${LIB_A}:x1`)).toBe(true);
      // The library goes on from its own cursor: no full listing of it again.
      expect(world.calls.some((c) => c.url.pathname === `/v1.0/drives/${LIB_A}/root/delta` && c.url.searchParams.get("token") === "a1")).toBe(true);
      expect(world.calls.some((c) => c.url.pathname === `/v1.0/drives/${LIB_A}/root/delta` && c.url.searchParams.get("token") === null)).toBe(false);
      expect((await cursorOf(e, account.id, sharepointStream(LIB_A)))!.link).toEndWith("token=a2");
      expect((await cursorOf(e, account.id))!.link).toEndWith("token=t1");
    } finally { await db.close(); }
  });

  // Value: protects=the reverse order merges the same way; fails_when=adding SharePoint drops OneDrive.
  it("adds SharePoint to a connected OneDrive account without dropping OneDrive", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = bothWorld();
      const { account } = await connect(db.storage, world, ["onedrive"]);
      world.ms.grantedScope = `https://graph.microsoft.com/${FILES_READ_ALL} ${grant(SITES_READ_ALL)}`;
      const again = await connectAgain(db.storage, world, ["sharepoint"]);
      expect(again.account.id).toBe(account.id);
      expect(again.account.services).toEqual(["onedrive", "sharepoint"]);
      expect(await accountsIn(e)).toHaveLength(1);
    } finally { await db.close(); }
  });

  // Value: protects=the account row's Add action asks for every file service the account reads, and still nothing
  // of Outlook; fails_when=the request carries only the added scope, or widens into Mail or Calendars.
  it("asks for the union of the account's file scopes when the row adds a service", async () => {
    const db = await open();
    try {
      const world = bothWorld();
      world.ms.grantedScope = grant(SITES_READ_ALL);
      const { account } = await connect(db.storage, world, ["sharepoint"]);
      world.ms.grantedScope = `https://graph.microsoft.com/${FILES_READ_ALL} ${grant(SITES_READ_ALL)}`;
      const again = await connectAgain(db.storage, world, ["onedrive"], account.id);
      expect(again.scope).toBe(`openid email offline_access User.Read ${FILES_READ_ALL} ${SITES_READ_ALL}`);
      expect(again.account.services).toEqual(["onedrive", "sharepoint"]);
    } finally { await db.close(); }
  });

  // Value: protects=the row's Add action, which asks for both file scopes, says the kept service is no longer granted
  // when Microsoft leaves its scope out; fails_when=it reports a generic scope mismatch or rewrites the account.
  it("says service_not_granted when the row's Add grant leaves out a service the account already reads", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = bothWorld();
      world.ms.grantedScope = grant(SITES_READ_ALL);
      const { account } = await connect(db.storage, world, ["sharepoint"]);
      world.ms.grantedScope = grant(FILES_READ_ALL);
      const err = await connectAgain(db.storage, world, ["onedrive"], account.id).catch((x) => x);
      expect(err).toBeInstanceOf(ConnectError);
      expect((err as ConnectError).code).toBe("service_not_granted");
      expect((await getAccount(e, account.id))!.services).toEqual(["sharepoint"]);
      expect((await credentialMeta(e, account.id))!.scopes).toContain(SITES_READ_ALL);
      expect((await credentialMeta(e, account.id))!.scopes).not.toContain(FILES_READ_ALL);
    } finally { await db.close(); }
  });

  // Value: protects=a grant that no longer covers a service the account reads changes nothing, instead of keeping
  // a service the token cannot read or dropping it silently; fails_when=the account is rewritten either way.
  it("refuses a grant that does not cover a service the account already reads, and changes nothing", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = bothWorld();
      world.ms.grantedScope = grant(SITES_READ_ALL);
      const { account } = await connect(db.storage, world, ["sharepoint"]);
      // The owner withdrew SharePoint's consent at Microsoft: the OneDrive grant carries Files.Read.All only.
      world.ms.grantedScope = grant(FILES_READ_ALL);
      const err = await connectAgain(db.storage, world, ["onedrive"]).catch((x) => x);
      expect(err).toBeInstanceOf(ConnectError);
      expect((err as ConnectError).code).toBe("service_not_granted");
      const kept = (await getAccount(e, account.id))!;
      expect(kept.services).toEqual(["sharepoint"]);
      expect((await credentialMeta(e, account.id))!.scopes).toContain(SITES_READ_ALL);
    } finally { await db.close(); }
  });

});

/**
 * The Google Drive adapter against a recorded Drive v3 API (files.list,
 * changes, export, alt=media), on both engines: a connect that asks for
 * drive.readonly alone; a first listing that writes one page per readable
 * file (Docs, Sheets and Slides exported, PDF, Word and HTML downloaded and
 * extracted) and refuses unsupported, oversize and encrypted files with a
 * reason; a change feed that updates and soft-deletes; the weekly relist
 * that deletes what Google no longer lists without downloading unchanged
 * files again; and a listing interrupted mid-way that resumes where it
 * stopped, the change token committed only once the listing is through.
 * Every request the adapter sends to Drive is a GET.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { collect, runMigrationsSwitched } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeCfb } from "./helpers/cfb.ts";
import { answerHeld } from "./helpers/held-deletes.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { GOOGLE_ACCESS_TOKEN, GOOGLE_FIXTURES } from "./helpers/google-calendar-fake.ts";
import { addOwnerTables, NO_TABLES, OWNER_TABLES, ownerTables } from "./helpers/owner-tables.ts";
import { purgeDeletedPages } from "../src/core/pages-purge.ts";
import { registerSource } from "../src/core/sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { getAccount, setAccountEnabled, type ConnectorAccount } from "../src/core/connectors/accounts.ts";
import { completeConnect, connectorCallbackUri, startConnect, type ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { builtinProviders, ProviderRegistry } from "../src/core/connectors/providers.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import { claimDelete, confirmScopeDeletes, heldCounts, keepHeld, priorSkip, readCursor, scopeHeldPreview, writeCursor } from "../src/core/connectors/sync-store.ts";
import { EXTRACT_FORMATS_REVISION } from "../src/core/file-extract.ts";
import { runConnectorSync, type SyncAccount } from "../src/core/connectors/sync-engine.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { listAccountStatus } from "../src/core/connectors/account-status.ts";
import { checkConnectorHealth } from "../src/core/connectors/health.ts";
import { accountRef, shortHash } from "../src/core/connectors/model.ts";
import { GOOGLE_DRIVE_READONLY, GOOGLE_GMAIL_READONLY, googleProvider } from "../src/core/connectors/google/provider.ts";
import { changeDriveScope, DRIVE_STREAM, drivePlan, driveSeenSince, googleDriveAdapter, parseDriveCursor, sharedDriveAllowlist } from "../src/core/connectors/google/drive.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { renamePage } from "../src/core/pages.ts";
import { OperationError } from "../src/core/operation-error.ts";
import { deterministicEmbed } from "./det-embed.ts";

// Each case connects and syncs a whole account on a fresh database, and documents are extracted in a child process.
setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const SESSION = `admin-session-id-${"d".repeat(24)}`;
const SOURCE = "gdrive";
const OWNER = "owner@example.test";
const T0 = new Date("2026-11-16T10:00:00Z").getTime();
const DAY = 86_400_000;
const START = "start-token-100";
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: "env-client.apps.googleusercontent.com",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-client-secret-value",
};
const DRIVE_GRANT = `${GOOGLE_DRIVE_READONLY} openid https://www.googleapis.com/auth/userinfo.email`;
const FIXTURES = join(import.meta.dir, "fixtures", "documents");
const fixture = (name: string) => new Uint8Array(readFileSync(join(FIXTURES, name)));
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

type Json = Record<string, unknown>;

/** Google's answer to a page token it does not take (Drive v3 standard error). */
const INVALID_PAGE_TOKEN = {
  error: { code: 400, message: "Invalid Value", errors: [{ domain: "global", reason: "invalid", message: "Invalid Value", locationType: "parameter", location: "pageToken" }] },
};

/** Google's bare 400 for a page token issued under a grant that has since lapsed: no location, recorded on prod. */
const BARE_BAD_REQUEST = { error: { errors: [{ reason: "badRequest", message: "Bad Request" }] } };

interface Call {
  url: URL;
  method: string;
}

/** What one file answers when it is exported or downloaded. */
type Content = { bytes: Uint8Array | string; type?: string } | { status: number; body: Json };

/** A recorded Drive: the files it lists, their content, and the change pages by token. */
interface DriveWorld {
  files: Json[];
  content: Record<string, Content>;
  changes: Record<string, Json | { status: number; body: Json }>;
  /** Answer for a listing page token ("" for the first page), instead of the page itself. */
  listFailure?: Record<string, { status: number; body: Json } | undefined>;
  start: string;
  calls: Call[];
  /** The `scope` the token endpoint grants (Drive and sign-in by default). */
  grantedScope?: string;
  /** Lists answer `incompleteSearch: true`. */
  incompleteSearch?: boolean;
  /** Every listing page answers this body verbatim instead. */
  listReply?: Json;
  /** Files in the trash: no listing names them, and files.get says so. Any other file that is not listed answers 404, as one no longer shared does. */
  trashed?: Set<string>;
}

function file(id: string, name: string, mimeType: string, extra: Json = {}): Json {
  return {
    id, name, mimeType, createdTime: "2026-10-01T09:00:00.000Z", modifiedTime: "2026-11-01T09:00:00.000Z",
    webViewLink: `https://docs.google.com/document/d/${id}/edit`, capabilities: { canDownload: true }, ...extra,
  };
}

function respond(c: Content): Response {
  if ("status" in c) return Response.json(c.body, { status: c.status });
  return new Response(c.bytes, { status: 200, headers: { "content-type": c.type ?? "application/octet-stream" } });
}

function driveFetch(world: DriveWorld): FetchFn {
  return async (raw, init) => {
    const url = new URL(raw);
    const body = typeof init.body === "string" ? new URLSearchParams(init.body) : null;
    if (raw === "https://oauth2.googleapis.com/token") {
      return Response.json({ ...GOOGLE_FIXTURES.token, scope: world.grantedScope ?? DRIVE_GRANT });
    }
    if (raw === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json(GOOGLE_FIXTURES.userinfo);
    world.calls.push({ url, method: init.method ?? "GET" });
    if (url.origin !== "https://www.googleapis.com" || body !== null) return new Response("not found", { status: 404 });
    if (new Headers(init.headers).get("authorization") !== `Bearer ${GOOGLE_ACCESS_TOKEN}`) return Response.json({}, { status: 401 });
    const p = url.pathname;
    if (p === "/drive/v3/changes/startPageToken") return Response.json({ kind: "drive#startPageToken", startPageToken: world.start });
    if (p === "/drive/v3/about") return Response.json({ kind: "drive#about" });
    const drive = /^\/drive\/v3\/drives\/([^/]+)$/.exec(p);
    if (drive) return Response.json({ id: drive[1] });
    if (p === "/drive/v3/files") {
      const token = url.searchParams.get("pageToken");
      const failure = world.listFailure?.[token ?? ""];
      if (failure) return Response.json(failure.body, { status: failure.status });
      if (world.listReply) return Response.json(world.listReply);
      const size = Number(url.searchParams.get("pageSize"));
      const offset = token === null ? 0 : Number(token.slice(1));
      const files = world.files.slice(offset, offset + size);
      const next = offset + size < world.files.length ? { nextPageToken: `p${offset + size}` } : {};
      return Response.json({ kind: "drive#fileList", incompleteSearch: world.incompleteSearch === true, files, ...next });
    }
    if (p === "/drive/v3/changes") {
      const token = url.searchParams.get("pageToken") ?? "";
      // Nothing changed since the start token, unless the test says otherwise.
      const page = world.changes[token] ?? (token === world.start ? { newStartPageToken: token, changes: [] } : undefined);
      if (page === undefined) return Response.json(INVALID_PAGE_TOKEN, { status: 400 });
      return "status" in page && typeof page.status === "number" ? Response.json(page.body, { status: page.status }) : Response.json(page);
    }
    const m = /^\/drive\/v3\/files\/([^/]+)(\/export)?$/.exec(p);
    if (m) {
      const key = m[2] ? `${decodeURIComponent(m[1]!)}@${url.searchParams.get("mimeType")}` : decodeURIComponent(m[1]!);
      if (!m[2] && url.searchParams.get("alt") !== "media") {
        // files.get: the file's metadata.
        const id = decodeURIComponent(m[1]!);
        const known = world.files.find(f => f.id === id);
        const meta = world.trashed?.has(id) ? { ...known, id, trashed: true } : known;
        return meta === undefined ? Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 }) : Response.json(meta);
      }
      const c = world.content[key];
      return c === undefined ? Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 }) : respond(c);
    }
    return new Response("not found", { status: 404 });
  };
}

/** The files the first-sync tests list, and what each one answers. */
function firstWorld(): DriveWorld {
  return {
    start: START,
    calls: [],
    changes: {},
    files: [
      file("doc1", "Launch plan", "application/vnd.google-apps.document"),
      file("sheet1", "Sales", "application/vnd.google-apps.spreadsheet"),
      file("deck1", "Roadmap", "application/vnd.google-apps.presentation"),
      file("pdf1", "quarterly.pdf", "application/pdf", { size: "25853", md5Checksum: "a1" }),
      file("docx1", "quarterly.docx", DOCX, { size: "5855", md5Checksum: "b1" }),
      file("html1", "notes.html", "text/html", { size: "60", md5Checksum: "c1" }),
      file("folder1", "Projects", "application/vnd.google-apps.folder"),
      file("img1", "photo.png", "image/png", { size: "1000" }),
      file("zip1", "archive.zip", "application/zip", { size: "1000" }),
      file("big1", "huge.pdf", "application/pdf", { size: String(64 * 1024 * 1024) }),
      file("lock1", "locked.pdf", "application/pdf", { size: "23318", md5Checksum: "d1" }),
    ],
    content: {
      "doc1@text/plain": { bytes: "Launch plan\nShip the drive connector before the holidays.", type: "text/plain" },
      [`sheet1@${XLSX}`]: { bytes: fixture("sheets.xlsx") },
      "deck1@text/plain": { bytes: "Roadmap kickoff\nRisks and owners", type: "text/plain" },
      pdf1: { bytes: fixture("quarterly.pdf"), type: "application/pdf" },
      docx1: { bytes: fixture("quarterly.docx") },
      // Served as HTML: a downloaded file is data, not a challenge page.
      html1: { bytes: "<html><body><h2>Meeting notes</h2><p>Agreed on the pilot.</p></body></html>", type: "text/html" },
      lock1: { bytes: fixture("quarterly-locked.pdf"), type: "application/pdf" },
    },
  };
}

const itemKey = (id: string) => `gdrive:${id}`;
const pageSlug = (id: string) => `drive/${accountRef(OWNER, "google")}/${shortHash(`file:google_drive:${itemKey(id)}`)}`;
/** The Drive calls that fetched a file's content, by file id. */
const fetchedIds = (calls: readonly Call[]) => askedIds(calls.filter(c => c.url.pathname.endsWith("/export") || c.url.searchParams.get("alt") === "media"));
/** Those that named one file or folder, by its id. */
const askedIds = (calls: readonly Call[]) =>
  calls.map(c => /^\/drive\/v3\/files\/([^/]+)/.exec(c.url.pathname)?.[1]).filter((id): id is string => id !== undefined);

function syncAccount(config: Json = {}, services: string[] = ["drive"]): SyncAccount {
  return {
    id: "00000000-0000-4000-8000-00000000000d", sourceId: SOURCE, provider: "google", enabled: true, status: "active",
    itemCapDaily: 5000, spendCapUsdDaily: 1, accountLabel: OWNER, services, config,
  };
}

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

describe("google drive adapter units", () => {
  it("ships Drive in the built-in Google provider as a read-only service that writes into a drive source", () => {
    const google = builtinProviders().get("google")!;
    expect(google.services.drive!.scopes).toEqual([GOOGLE_DRIVE_READONLY]);
    expect(google.services.drive!.sourceKinds).toEqual(["drive"]);
    for (const s of Object.values(google.services).flatMap(svc => svc.scopes)) expect(s.endsWith(".readonly")).toBe(true);
    expect(googleDriveAdapter(syncAccount()).streams(syncAccount())).toEqual([DRIVE_STREAM]);
    expect(googleDriveAdapter(syncAccount({}, ["calendar"])).streams(syncAccount({}, ["calendar"]))).toEqual([]);
  });

  it("exports Google's formats, downloads documents, leaves folders and media out and refuses the rest", () => {
    expect(drivePlan("application/vnd.google-apps.document")).toEqual({ how: "export", mime: "text/plain", ext: ".txt" });
    expect(drivePlan("application/vnd.google-apps.spreadsheet")).toEqual({ how: "export", mime: XLSX, ext: ".xlsx" });
    expect(drivePlan("application/vnd.google-apps.presentation")).toEqual({ how: "export", mime: "text/plain", ext: ".txt" });
    for (const skip of ["application/vnd.google-apps.folder", "application/vnd.google-apps.shortcut", "application/vnd.google-apps.form",
      "application/vnd.google-apps.site", "application/vnd.google-apps.drawing", "application/vnd.google-apps.map", "image/png", "video/mp4"]) {
      expect(drivePlan(skip).how).toBe("skip");
    }
    expect(drivePlan("application/pdf")).toEqual({ how: "download", ext: ".pdf" });
    expect(drivePlan(DOCX)).toEqual({ how: "download", ext: ".docx" });
    expect(drivePlan("text/x-log")).toEqual({ how: "download", ext: ".txt" });
    expect(drivePlan("application/zip").how).toBe("refuse");
    expect(drivePlan("application/msword")).toEqual({ how: "download", ext: ".doc" });
    expect(drivePlan("application/vnd.ms-excel")).toEqual({ how: "download", ext: ".xls" });
    expect(drivePlan("application/vnd.ms-powerpoint")).toEqual({ how: "download", ext: ".ppt" });
    expect(drivePlan("application/vnd.ms-outlook")).toEqual({ how: "download", ext: ".msg" });
    expect(drivePlan("application/x-msdownload").how).toBe("refuse");
  });

  it("reads a stored cursor, and anything malformed as no cursor", () => {
    const st = { v: 1, mode: "full", token: "t1", pageToken: "p20", since: null, listedAt: null };
    expect(parseDriveCursor(JSON.stringify(st))).toEqual({ ...st, incomplete: false } as never);
    expect(parseDriveCursor(JSON.stringify({ ...st, incomplete: true }))!.incomplete).toBe(true);
    for (const bad of ["t1", "{x", JSON.stringify({ ...st, v: 2 }), JSON.stringify({ ...st, token: null }),
      JSON.stringify({ ...st, mode: "other" }), JSON.stringify({ ...st, since: "yesterday" }), JSON.stringify({ ...st, pageToken: "x".repeat(5000) })]) {
      expect(parseDriveCursor(bad)).toBeNull();
    }
  });

  it("reads every shared drive unless the account names some", () => {
    expect(sharedDriveAllowlist(syncAccount())).toBeNull();
    expect([...sharedDriveAllowlist(syncAccount({ shared_drives: ["0AAbc", "bad id", 7] }))!]).toEqual(["0AAbc"]);
    expect(sharedDriveAllowlist(syncAccount({ shared_drives: [] }))!.size).toBe(0);
  });
});

const count = async (e: Engine, sql: string, params: unknown[] = []) =>
  Number((await e.query<{ n: number }>(sql, params)).rows[0]!.n);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`google drive sync (${name})`, () => {
  function providers(): ProviderRegistry {
    const r = new ProviderRegistry();
    r.register(googleProvider());
    return r;
  }

  async function connect(storage: Storage, world: DriveWorld): Promise<{ account: ConnectorAccount; scope: string | null }> {
    const e = storage.engine();
    await registerSource(e, { id: SOURCE, kind: "drive", pathPrefix: "drive/" });
    await collect(e, "personal", [SOURCE]);
    const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: driveFetch(world), env: ENV, now: () => T0 };
    const started = await startConnect(deps, {
      provider: "google", sourceId: SOURCE, services: ["drive"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION },
      redirectUri: connectorCallbackUri("https://brain.example.test", "google"),
    });
    const url = new URL(started.authorizeUrl);
    const { account } = await completeConnect(deps, { provider: "google", state: url.searchParams.get("state"), code: "4/0test-auth-code", session: { kind: "admin", id: SESSION } });
    await setAccountEnabled(e, account.id, true);
    return { account: (await getAccount(e, account.id))!, scope: url.searchParams.get("scope") };
  }

  async function run(storage: Storage, world: DriveWorld, accountId: string, at: number = T0, env: NodeJS.ProcessEnv = ENV, maxPartBytes?: number) {
    const rt = connectorRuntime(storage, {
      kek, providers: providers(), fetch: driveFetch(world), env, now: () => at, sleep: async () => {},
      embedFn: async (t: string) => deterministicEmbed(t), ...(maxPartBytes ? { maxPartBytes } : {}),
    });
    const account = (await rt.loadAccount(accountId))!;
    return runConnectorSync(storage, account, rt.depsFor(account));
  }

  const cursorOf = async (e: Engine, accountId: string) => parseDriveCursor(await readCursor(e, accountId, DRIVE_STREAM));
  const live = (e: Engine, id: string) => count(e, `SELECT count(*)::int AS n FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [pageSlug(id)]);
  const softDeleted = (e: Engine, id: string) => count(e, `SELECT count(*)::int AS n FROM pages WHERE slug = $1 AND deleted_at IS NOT NULL`, [pageSlug(id)]);
  const proofState = async (e: Engine, accountId: string, id: string) =>
    (await e.query<{ proof_state: string | null }>(`SELECT proof_state FROM connector_items WHERE account_id = $1 AND external_id = $2`, [accountId, itemKey(id)])).rows[0]?.proof_state;
  const bodyOf = async (e: Engine, id: string) =>
    (await e.query<{ markdown_body: string }>(`SELECT markdown_body FROM pages WHERE slug = $1`, [pageSlug(id)])).rows[0]?.markdown_body ?? "";

  // Value: protects=the 203 down file; fails_when=it drops the drive kind under a live drive source or does not
  // round-trip; why_new=migration_down_files checks only that the file exists.
  it("migration 203 down refuses while a drive source exists, and round-trips once none does", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "drive", pathPrefix: "drive/" });
      await revertLaterThan(e, 203);
      await expect(revertMigration(e, 203)).rejects.toThrow("drive source exists");
      await e.query(`DELETE FROM sources WHERE id = $1`, [SOURCE]);
      await revertMigration(e, 203);
      await expect(e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('d', 'drive', 'drive/')`)).rejects.toThrow();
      expect((await runMigrationsSwitched(e)).applied.map(m => m.id)).toEqual(migrationIdsFrom(203));
    } finally { await db.close(); }
  });

  // Value: protects=a Drive connect asks for drive.readonly and nothing that writes; fails_when=the drive service
  // widens its scope or a connect for one source kind asks for another service's scope.
  it("connects a drive source asking for drive.readonly alone", async () => {
    const db = await open();
    try {
      const { account, scope } = await connect(db.storage, firstWorld());
      expect(scope).toBe(`openid email ${GOOGLE_DRIVE_READONLY}`);
      expect(account.services).toEqual(["drive"]);
    } finally { await db.close(); }
  });

  // Value: protects=a file restored from the bin is the same page, with the tables its owner added; fails_when=the
  // connector's write over its own deleted page starts a new one, or a purged page's tables come back.
  it("a file back from the bin has its owner's facts and takes again, unless the page was purged", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = firstWorld();
      const { account } = await connect(db.storage, world);
      await run(db.storage, world, account.id);
      const slug = pageSlug("doc1");
      await addOwnerTables(db.storage, slug);
      expect(await ownerTables(db.storage, slug)).toEqual(OWNER_TABLES);
      let token = START;
      const change = async (n: number, trashed: boolean) => {
        const next = `start-token-${n}`;
        world.changes[token] = { newStartPageToken: next, changes: [{ changeType: "file", fileId: "doc1", removed: false, file: { ...world.files[0]!, trashed } }] };
        world.trashed = new Set(trashed ? ["doc1"] : []);
        token = next;
        expect((await run(db.storage, world, account.id, T0 + n * 3_600_000)).status).toBe("success");
      };
      await change(1, true);
      expect(await softDeleted(e, "doc1")).toBe(1);
      await change(2, false);
      expect(await ownerTables(db.storage, slug)).toEqual(OWNER_TABLES);

      await change(3, true);
      await purgeDeletedPages(e, 0, undefined, { slugs: [slug] });
      await change(4, false);
      expect(await ownerTables(db.storage, slug)).toEqual(NO_TABLES);
    } finally { await db.close(); }
  });

  // Value: protects=the first listing, the change feed and the weekly relist each leave the brain matching the
  // drive (pages written, updated, soft-deleted once trashed, kept when only the access to them ended; refusals
  // recorded with a reason) with GET requests only and no download of an unchanged file; fails_when=any of those
  // paths writes, skips or deletes the wrong file, one unshared file loses its page, or the adapter sends a
  // non-GET request.
  it("lists, follows changes, relists, and only ever reads", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = firstWorld();
      const { account } = await connect(db.storage, world);
      const methods: string[] = [];
      world.calls.length = 0;

      const first = await run(db.storage, world, account.id);
      expect(first.status).toBe("success");
      // Oversize, password-protected and unread-type files are skipped with a reason, not held.
      expect(first.counts.items_held).toBe(0);
      expect(first.counts.items_skipped).toBe(3);
      // The change token is taken before the listing, and the stream rests on it afterwards.
      const paths = world.calls.map(c => c.url.pathname);
      expect(paths.indexOf("/drive/v3/changes/startPageToken")).toBeLessThan(paths.indexOf("/drive/v3/files"));
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: START, pageToken: null });
      // Folders, media, unsupported and oversize files are never fetched.
      expect(fetchedIds(world.calls).sort()).toEqual(["deck1", "doc1", "docx1", "html1", "lock1", "pdf1", "sheet1"]);

      expect(await bodyOf(e, "doc1")).toContain("Ship the drive connector before the holidays.");
      expect(await bodyOf(e, "sheet1")).toContain("## Sheet: Q2");
      expect(await bodyOf(e, "deck1")).toContain("Risks and owners");
      expect(await bodyOf(e, "pdf1")).toContain("## Page 2");
      expect(await bodyOf(e, "docx1")).toContain("Second page: hiring plan for the second office.");
      expect(await bodyOf(e, "html1")).toContain("Agreed on the pilot.");
      for (const id of ["folder1", "img1", "zip1", "big1", "lock1"]) expect(await live(e, id)).toBe(0);
      const page = (await e.query<{ type: string; trust_tier: string; compiled_truth: Json }>(
        `SELECT type, trust_tier, compiled_truth FROM pages WHERE slug = $1`, [pageSlug("doc1")])).rows[0]!;
      expect(page.type).toBe("connector-file");
      // Whoever shares a file with the account wrote its text: outside text, like mail.
      expect(page.trust_tier).toBe("external");
      expect(page.compiled_truth).toMatchObject({
        origin: "connector", connector: "google_drive", kind: "file", name: "Launch plan",
        mime_type: "application/vnd.google-apps.document", web_view_link: "https://docs.google.com/document/d/doc1/edit",
        modified_time: "2026-11-01T09:00:00.000Z",
      });
      const skipped = (await e.query<{ external_id: string; fail_count: number; held_reason: string | null; last_error: string }>(
        `SELECT external_id, fail_count, held_reason, last_error FROM connector_items WHERE account_id = $1 AND last_error LIKE 'skipped:%' ORDER BY external_id`, [account.id])).rows;
      expect(skipped.map(r => [r.external_id, r.fail_count, r.held_reason])).toEqual([[itemKey("big1"), 0, null], [itemKey("lock1"), 0, null], [itemKey("zip1"), 0, null]]);
      expect(skipped.find(r => r.external_id === itemKey("lock1"))!.last_error).toContain("password-protected");
      expect(skipped.find(r => r.external_id === itemKey("big1"))!.last_error).toContain("extraction cap");

      // The change feed: an edited doc, a file removed (deleted or unshared) and one trashed.
      const edited = { ...world.files[0]!, modifiedTime: "2026-11-17T08:00:00.000Z" };
      world.content["doc1@text/plain"] = { bytes: "Launch plan\nThe connector shipped.", type: "text/plain" };
      world.changes[START] = {
        nextPageToken: "start-token-101",
        changes: [{ changeType: "file", fileId: "doc1", removed: false, file: edited }, { changeType: "drive", driveId: "0AAx" }],
      };
      world.changes["start-token-101"] = {
        newStartPageToken: "start-token-200",
        changes: [
          { changeType: "file", fileId: "pdf1", removed: true },
          { changeType: "file", fileId: "docx1", removed: false, file: { ...world.files[4]!, trashed: true } },
        ],
      };
      world.files = world.files.filter(f => f.id !== "pdf1");
      methods.push(...world.calls.map(c => c.method));
      world.calls.length = 0;
      const delta = await run(db.storage, world, account.id, T0 + DAY);
      expect(delta.status).toBe("success");
      expect(await bodyOf(e, "doc1")).toContain("The connector shipped.");
      // Google does not say why pdf1 went, and answers 404 for it: access may be all that ended, so its page stays.
      expect(await live(e, "pdf1")).toBe(1);
      expect(await proofState(e, account.id, "pdf1")).toBe("access_lost");
      expect(await softDeleted(e, "docx1")).toBe(1);
      expect(await live(e, "sheet1")).toBe(1);
      expect(fetchedIds(world.calls)).toEqual(["doc1"]);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: "start-token-200" });

      // A week on, the relist: two files are gone without a change saying so, the deck to the trash and the HTML file for lost access.
      world.files = [edited, world.files[1]!];
      world.trashed = new Set(["deck1"]);
      world.changes["start-token-200"] = { newStartPageToken: "start-token-200", changes: [] };
      methods.push(...world.calls.map(c => c.method));
      world.calls.length = 0;
      const relist = await run(db.storage, world, account.id, T0 + 8 * DAY);
      expect(relist.status).toBe("success");
      expect(await softDeleted(e, "deck1")).toBe(1);
      expect(await proofState(e, account.id, "html1")).toBe("access_lost");
      for (const id of ["doc1", "sheet1", "html1", "pdf1"]) expect(await live(e, id)).toBe(1);
      // Unchanged files are not exported or downloaded again.
      expect(fetchedIds(world.calls)).toEqual([]);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: "start-token-200", listedAt: new Date(T0 + 8 * DAY).toISOString() });

      // Read-only: everything this connector asked Drive was a GET.
      methods.push(...world.calls.map(c => c.method));
      expect(methods.length).toBeGreaterThan(10);
      expect(new Set(methods)).toEqual(new Set(["GET"]));
    } finally { await db.close(); }
  });

  // Value: protects=a listing larger than one run resumes from its page token and commits the change token only
  // after its last page, through a stop at the item cap and a failing page; fails_when=the cursor advances past an
  // unsettled page, the listing restarts, or the delta token is stored before the listing is through.
  it("resumes an interrupted listing where it stopped and only then rests on the change token", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world: DriveWorld = {
        start: START, calls: [], changes: {},
        files: ["a", "b", "c"].map(id => file(id, `Doc ${id}`, "application/vnd.google-apps.document")),
        content: Object.fromEntries(["a", "b", "c"].map(id => [`${id}@text/plain`, { bytes: `Body of ${id}`, type: "text/plain" }])),
      };
      const { account } = await connect(db.storage, world);
      const env = { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "2" };
      const methods: string[] = [];
      world.calls.length = 0;

      const capped = await run(db.storage, world, account.id, T0, env);
      expect(capped.stop_reason).toBe("item_cap_reached");
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "full", token: START, pageToken: "p2" });
      expect(world.calls.some(c => c.url.pathname === "/drive/v3/changes")).toBe(false);
      methods.push(...world.calls.map(c => c.method));

      world.listFailure = { p2: { status: 500, body: { error: { code: 500, message: "Backend Error" } } } };
      world.calls.length = 0;
      const failed = await run(db.storage, world, account.id, T0 + 60_000, env);
      expect(failed.status).toBe("partial");
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "full", pageToken: "p2" });
      methods.push(...world.calls.map(c => c.method));

      world.listFailure = undefined;
      world.calls.length = 0;
      const done = await run(db.storage, world, account.id, T0 + 120_000, env);
      expect(done.status).toBe("success");
      // Only the last page is read again: no listing from the start and no new start token.
      const listings = world.calls.filter(c => c.url.pathname === "/drive/v3/files");
      expect(listings.map(c => c.url.searchParams.get("pageToken"))).toEqual(["p2"]);
      expect(world.calls.some(c => c.url.pathname === "/drive/v3/changes/startPageToken")).toBe(false);
      expect(fetchedIds(world.calls)).toEqual(["c"]);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: START });
      for (const id of ["a", "b", "c"]) expect(await live(e, id)).toBe(1);
      methods.push(...world.calls.map(c => c.method));
      expect(new Set(methods)).toEqual(new Set(["GET"]));
    } finally { await db.close(); }
  });

  // Value: protects=new and changed files arrive while the drive is still being listed, and the listing takes nothing
  // back; fails_when=the change feed waits for the end of the listing, its token does not move, or a listed copy older
  // than the change is stored; why_new=the feed was read only after the listing, for about ten days on a large drive.
  it("reads the change feed at the start of every run while the drive is still being listed", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const doc = (id: string, extra: Json = {}) => file(id, `Doc ${id}`, "application/vnd.google-apps.document", extra);
      const ids = Array.from({ length: 10 }, (_, i) => `f${i}`);
      const world: DriveWorld = {
        start: START, calls: [], changes: {}, files: ids.map(id => doc(id)), trashed: new Set(),
        content: Object.fromEntries([...ids, "new1"].map(id => [`${id}@text/plain`, { bytes: `Body of ${id}`, type: "text/plain" }])),
      };
      const { account } = await connect(db.storage, world);
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "2" };
      await run(db.storage, world, account.id, T0, env);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "full", token: START, pageToken: "p2" });

      // Later that day the listing's part is spent. A file is added, one not listed yet changes, a stored one is trashed.
      const listedLate = doc("f8");
      const changed = doc("f8", { modifiedTime: "2026-11-16T11:00:00.000Z" });
      world.content["f8@text/plain"] = { bytes: "Body of f8, edited", type: "text/plain" };
      world.files = [...world.files.map(f => (f.id === "f8" ? changed : f)), doc("new1", { modifiedTime: "2026-11-16T11:00:00.000Z" })];
      world.trashed!.add("f1");
      world.changes[START] = {
        newStartPageToken: "start-token-200",
        changes: [
          { changeType: "file", fileId: "new1", removed: false, file: world.files.at(-1)! },
          { changeType: "file", fileId: "f8", removed: false, file: changed },
          { changeType: "file", fileId: "f1", removed: false, file: { ...doc("f1"), trashed: true } },
        ],
      };
      world.changes["start-token-200"] = { newStartPageToken: "start-token-200", changes: [] };
      world.calls.length = 0;
      const second = await run(db.storage, world, account.id, T0 + 3_600_000, env);
      expect(second).toMatchObject({ status: "success", stop_reason: "backfill_deferred" });
      expect(await live(e, "new1")).toBe(1);
      expect(await bodyOf(e, "f8")).toContain("edited");
      expect(await softDeleted(e, "f1")).toBe(1);
      // The token moved with what was read, and the listing kept its place.
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "full", token: "start-token-200", pageToken: "p2", since: null });
      expect((await listAccountStatus(e, T0 + 3_600_000))[0]!.last_success_at).not.toBeNull();

      // The listing goes on and names f8 and f1 as they were before those changes: neither is taken back.
      const current = world.files;
      const byId = driveFetch(world);
      const stale: FetchFn = async (raw, init) => {
        world.files = new URL(raw).pathname === "/drive/v3/files" ? [...ids.map(id => (id === "f8" ? listedLate : doc(id))), current.at(-1)!] : current;
        if (new URL(raw).searchParams.get("pageToken") === "p2") world.files = [world.files[0]!, world.files[1]!, doc("f1"), ...world.files.slice(3)];
        return byId(raw, init);
      };
      const rt = connectorRuntime(db.storage, { kek, providers: providers(), fetch: stale, env: ENV, now: () => T0 + DAY, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t) });
      const row = (await rt.loadAccount(account.id))!;
      expect(await runConnectorSync(db.storage, row, rt.depsFor(row))).toMatchObject({ status: "success", stop_reason: null });
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: "start-token-200" });
      const f8 = (await e.query<{ compiled_truth: Json }>(`SELECT compiled_truth FROM pages WHERE slug = $1`, [pageSlug("f8")])).rows[0]!;
      expect(f8.compiled_truth.modified_time).toBe("2026-11-16T11:00:00.000Z");
      expect(await live(e, "f1")).toBe(0);
      for (const id of ids.filter(i => i !== "f1" && i !== "f2")) expect(await live(e, id)).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=a relisting spread over runs reads the feed too, and its reconcile still retires what only the listing
  // shows gone and nothing the feed brought; fails_when=`since` is lost or a file only the feed named counts as unseen.
  it("follows changes through a weekly relist over several runs, and reconciles at its end", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const doc = (id: string) => file(id, `Doc ${id}`, "application/vnd.google-apps.document");
      const world: DriveWorld = {
        start: START, calls: [], files: ["a", "b", "c", "gone"].map(doc), trashed: new Set(),
        changes: { [START]: { newStartPageToken: START, changes: [] } },
        content: Object.fromEntries(["a", "b", "c", "gone", "x", "y", "late"].map(id => [`${id}@text/plain`, { bytes: `Body of ${id}`, type: "text/plain" }])),
      };
      const { account } = await connect(db.storage, world);
      await run(db.storage, world, account.id);
      // A week on: `gone` went without a change saying so, and two files nothing named are new to the listing.
      world.files = ["x", "y", "a", "b", "c"].map(doc);
      world.trashed!.add("gone");
      const env = { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "2" };
      const at = T0 + 8 * DAY;
      const first = await run(db.storage, world, account.id, at, env);
      expect(first).toMatchObject({ status: "success", stop_reason: "backfill_deferred" });
      expect((await cursorOf(e, account.id))!.since).not.toBeNull();
      world.files = [...world.files, doc("late")];
      world.changes[START] = { newStartPageToken: "start-token-300", changes: [{ changeType: "file", fileId: "late", removed: false, file: doc("late") }] };
      world.changes["start-token-300"] = { newStartPageToken: "start-token-300", changes: [] };
      expect((await run(db.storage, world, account.id, at + 900_000)).status).toBe("success");
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: "start-token-300" });
      expect(await softDeleted(e, "gone")).toBe(1);
      for (const id of ["a", "b", "c", "x", "y", "late"]) expect(await live(e, id)).toBe(1);
    } finally { await db.close(); }
  });

  it("goes on listing with a new change token when Google refuses the old one, and lists again a day later", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const doc = (id: string) => file(id, `Doc ${id}`, "application/vnd.google-apps.document");
      const ids = ["a", "b", "c", "d"];
      const world: DriveWorld = {
        start: START, calls: [], files: ids.map(doc), changes: {},
        content: Object.fromEntries(ids.map(id => [`${id}@text/plain`, { bytes: `Body of ${id}`, type: "text/plain" }])),
      };
      const { account } = await connect(db.storage, world);
      await run(db.storage, world, account.id, T0, { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2" });
      world.changes[START] = { status: 400, body: INVALID_PAGE_TOKEN };
      world.start = "start-token-500";
      world.changes["start-token-500"] = { newStartPageToken: "start-token-500", changes: [] };
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + 900_000)).status).toBe("success");
      expect(world.calls.filter(c => c.url.pathname === "/drive/v3/files").map(c => c.url.searchParams.get("pageToken"))).toEqual(["p2"]);
      // What changed between the two tokens is unknown, so the drive is listed again soon instead of in a week.
      const rest = (await cursorOf(e, account.id))!;
      expect(rest).toMatchObject({ mode: "delta", token: "start-token-500" });
      expect(Date.parse(rest.listedAt!)).toBeLessThan(T0 - 5 * DAY);
    } finally { await db.close(); }
  });

  // Value: protects=a first listing larger than a day's cap finishes even when Google refuses each night's page token and
  // the listing starts over; fails_when=files stored on earlier days use up the caps again, so no day gets past them;
  // why_new=the restart test below has no daily cap.
  it("finishes a first listing over several days although its page token lapses every night", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const ids = Array.from({ length: 12 }, (_, i) => `f${String(i).padStart(2, "0")}`);
      const world: DriveWorld = {
        start: START, calls: [], changes: { [START]: { newStartPageToken: START, changes: [] } },
        files: ids.map(id => file(id, `Doc ${id}`, "application/vnd.google-apps.document")),
        content: Object.fromEntries(ids.map(id => [`${id}@text/plain`, { bytes: `Body of ${id}`, type: "text/plain" }])),
      };
      const { account } = await connect(db.storage, world);
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "4" };
      const stored: number[] = [];
      for (let day = 0; day < 4; day++) {
        world.listFailure = Object.fromEntries(["p2", "p4", "p6", "p8", "p10"].map(t => [t, { status: 400, body: INVALID_PAGE_TOKEN }]));
        for (let i = 0; i < 4; i++) {
          await run(db.storage, world, account.id, T0 + day * DAY + i * 900_000, env);
          world.listFailure = undefined; // a token issued today works today
        }
        stored.push(Number((await e.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pages WHERE deleted_at IS NULL AND compiled_truth->>'connector' = 'google_drive'`)).rows[0]!.n));
      }
      // The daily cap still holds: four new files a day.
      expect(stored.slice(0, 3)).toEqual([4, 8, 12]);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta" });
      // No file was fetched twice.
      expect(fetchedIds(world.calls).sort()).toEqual(ids);
    } finally { await db.close(); }
  });

  // Value: protects=a listing that starts over again and again and never gets past the same place says so, instead of
  // reading as a cap that the next run moves on from, and stops saying it once it gets further; fails_when=the cursor
  // forgets how far the listing came, or the run keeps the cap as its reason; why_new=the test above always gets further.
  it("reports a listing that keeps starting over at the same place as stalled", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const ids = Array.from({ length: 12 }, (_, i) => `f${String(i).padStart(2, "0")}`);
      const world: DriveWorld = {
        start: START, calls: [], changes: {}, files: [],
        content: Object.fromEntries(ids.map(id => [`${id}@text/plain`, { bytes: `Body of ${id}`, type: "text/plain" }])),
      };
      // Every file changes every day, so the ones listed before take up the day's cap again.
      const edited = (day: number) => ids.map(id =>
        file(id, `Doc ${id}`, "application/vnd.google-apps.document", { modifiedTime: new Date(T0 + day * DAY).toISOString() }));
      world.files = edited(0);
      const { account } = await connect(db.storage, world);
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2", MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "2" };
      const day = async (n: number, files: Json[]) => {
        world.files = files;
        // Google refuses the token of the day before once; one issued today works today.
        let stale = n > 0;
        world.listFailure = { get p2() { const refused = stale; stale = false; return refused ? { status: 400, body: INVALID_PAGE_TOKEN } : undefined; } };
        return run(db.storage, world, account.id, T0 + n * DAY, env);
      };
      const reasons: Array<string | null> = [];
      for (let n = 0; n < 4; n++) reasons.push((await day(n, edited(n))).stop_reason);
      // One listing and two that got no further may still be chance; the third in a row is not.
      expect(reasons).toEqual(["item_cap_reached", "backfill_deferred", "backfill_deferred", "listing_stalled"]);

      const [row] = await listAccountStatus(e, T0 + 3 * DAY);
      expect(row!.last_run).toMatchObject({ status: "partial", stop_reason: "listing_stalled" });
      expect(row!.last_run!.error).toContain("no further than about 2 files");
      const doctor = await checkConnectorHealth(e, T0 + 3 * DAY);
      expect(doctor.status).toBe("warn");
      expect(doctor.detail).toContain("no further than about 2 files");

      // The files rest for a day: they are free of the cap, and the listing gets further.
      expect((await day(4, world.files)).stop_reason).toBe("backfill_deferred");

      // A run that goes on from a token that works is not stalled, although an earlier listing had come further.
      await e.query(`UPDATE connector_cursors SET cursor = (cursor::jsonb || '{"reached":11,"restarts":3}'::jsonb)::text WHERE account_id = $1`, [account.id]);
      const { listed } = (await cursorOf(e, account.id)) as { listed: number };
      world.listFailure = undefined;
      expect((await run(db.storage, world, account.id, T0 + 4 * DAY + 900_000, env)).stop_reason).toBe("backfill_deferred");
      expect(((await cursorOf(e, account.id)) as { listed: number }).listed).toBeGreaterThan(listed);
    } finally { await db.close(); }
  });

  // Value: protects=a resumed listing Google answers with a bare 400 (a token from a lapsed grant) restarts once from
  // the first page and keeps its change token, while a failing restart surfaces its error and a first page's 400
  // is never retried; fails_when=the bare 400 stops every run, the restart loops, or a token-less 400 is retried.
  it("restarts a resumed listing once on Google's bare 400, and never retries a first page", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world: DriveWorld = {
        start: START, calls: [], changes: {},
        files: ["a", "b", "c"].map(id => file(id, `Doc ${id}`, "application/vnd.google-apps.document")),
        content: Object.fromEntries(["a", "b", "c"].map(id => [`${id}@text/plain`, { bytes: `Body of ${id}`, type: "text/plain" }])),
      };
      const { account } = await connect(db.storage, world);
      expect((await run(db.storage, world, account.id, T0, { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "2" })).stop_reason).toBe("item_cap_reached");
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "full", token: START, pageToken: "p2" });
      const listings = () => world.calls.filter(c => c.url.pathname === "/drive/v3/files").map(c => c.url.searchParams.get("pageToken"));

      // The restart fails too: its error is surfaced, after exactly one retry, and the cursor stays.
      world.listFailure = { p2: { status: 400, body: BARE_BAD_REQUEST }, "": { status: 400, body: BARE_BAD_REQUEST } };
      world.calls.length = 0;
      const failed = await run(db.storage, world, account.id, T0 + 60_000);
      expect(failed.status).not.toBe("success");
      expect(failed.http_status).toBe(400);
      expect(listings()).toEqual(["p2", null]);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "full", token: START, pageToken: "p2" });

      // The restart succeeds: the listing runs from the first page and rests on the change token it began from.
      world.listFailure = { p2: { status: 400, body: BARE_BAD_REQUEST } };
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + 120_000)).status).toBe("success");
      expect(listings()).toEqual(["p2", null]);
      expect(world.calls.some(c => c.url.pathname === "/drive/v3/changes/startPageToken")).toBe(false);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: START, pageToken: null });
      for (const id of ["a", "b", "c"]) expect(await live(e, id)).toBe(1);
    } finally { await db.close(); }

    // A first page sends no token: its 400 is the answer, not a stale token, and is not retried.
    const fresh = await open();
    try {
      const world = firstWorld();
      world.listFailure = { "": { status: 400, body: BARE_BAD_REQUEST } };
      const { account } = await connect(fresh.storage, world);
      world.calls.length = 0;
      const failed = await run(fresh.storage, world, account.id);
      expect(failed.status).not.toBe("success");
      expect(failed.http_status).toBe(400);
      expect(world.calls.filter(c => c.url.pathname === "/drive/v3/files").map(c => c.url.searchParams.get("pageToken"))).toEqual([null]);
    } finally { await fresh.close(); }
  });
  /** A drive account synced once over the given docs, at T0. */
  async function syncedDocs(storage: Storage, ids: string[], env: NodeJS.ProcessEnv = ENV) {
    const world: DriveWorld = {
      start: START, calls: [], changes: { [START]: { newStartPageToken: START, changes: [] } },
      files: ids.map(id => file(id, `Doc ${id}`, "application/vnd.google-apps.document")),
      content: Object.fromEntries(ids.map(id => [`${id}@text/plain`, { bytes: `Body of ${id}`, type: "text/plain" }])),
    };
    const { account } = await connect(storage, world);
    expect((await run(storage, world, account.id, T0, env)).status).toBe("success");
    return { world, account };
  }

  // Value: protects=a relist Google answered incompletely deletes nothing it left out, syncs what it returned and
  // is retried a day later; fails_when=the listing omits incompleteSearch or an incomplete listing reconciles.
  it("never deletes files an incomplete listing left out, and relists again a day later", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a", "b"]);
      world.files = [world.files[0]!];
      world.incompleteSearch = true;
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + 8 * DAY)).status).toBe("success");
      const listing = world.calls.find(c => c.url.pathname === "/drive/v3/files")!;
      expect(listing.url.searchParams.get("fields")).toContain("incompleteSearch");
      expect(await live(e, "a")).toBe(1);
      expect(await live(e, "b")).toBe(1);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", listedAt: new Date(T0 + 2 * DAY).toISOString(), incomplete: false });

      // A day later the relist comes again; complete this time, it deletes what is in the trash.
      world.incompleteSearch = false;
      world.trashed = new Set(["b"]);
      expect((await run(db.storage, world, account.id, T0 + 9 * DAY)).status).toBe("success");
      expect(await softDeleted(e, "b")).toBe(1);
      expect(await live(e, "a")).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=only Google's invalid-pageToken answer restarts the drive listing; fails_when=a 404 of the
  // change feed that does not name the page token (a missing resource) is read as a token to start over from.
  it("relists only when Google says the stored page token is invalid", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a", "b"]);

      // Any other error of the change feed fails the run; the cursor stays and nothing is listed.
      world.changes[START] = { status: 404, body: { error: { code: 404, message: "Not Found", errors: [{ domain: "global", reason: "notFound", message: "Not Found" }] } } };
      world.calls.length = 0;
      const failed = await run(db.storage, world, account.id, T0 + DAY);
      expect(failed.status).not.toBe("success");
      expect(failed.http_status).toBe(404);
      expect(world.calls.some(c => c.url.pathname === "/drive/v3/files")).toBe(false);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: START });

      // The token Google no longer takes: a fresh start token, then a relist that deletes what is in the trash.
      world.changes[START] = { status: 400, body: INVALID_PAGE_TOKEN };
      world.start = "start-token-900";
      world.files = [world.files[0]!];
      world.trashed = new Set(["b"]);
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY)).status).toBe("success");
      expect(world.calls.some(c => c.url.pathname === "/drive/v3/changes/startPageToken")).toBe(true);
      expect(await softDeleted(e, "b")).toBe(1);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: "start-token-900" });
    } finally { await db.close(); }
  });

  // Value: protects=a change token Google answers with a bare 400 or 410 (issued under a lapsed grant) is relisted
  // once like an invalid one, a 400 naming another parameter is not, and a relist that fails too surfaces its error
  // without another try; fails_when=the bare answer stops every run, a located 400 relists, or a failed relist
  // asks for the change feed or a start token again.
  it("relists once when Google answers the change token with a bare 400 or 410", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a", "b"]);
      const calls = (path: string) => world.calls.filter(c => c.url.pathname === path).length;

      // A 400 that names another parameter is that parameter's error, not a stale token: no relist.
      world.changes[START] = { status: 400, body: { error: { errors: [{ reason: "invalid", message: "Invalid Value", location: "spaces" }] } } };
      world.calls.length = 0;
      const refused = await run(db.storage, world, account.id, T0 + DAY / 2);
      expect(refused.http_status).toBe(400);
      expect([calls("/drive/v3/changes/startPageToken"), calls("/drive/v3/files")]).toEqual([0, 0]);

      world.changes[START] = { status: 400, body: BARE_BAD_REQUEST };
      world.start = "start-token-900";
      world.files = [world.files[0]!];
      world.trashed = new Set(["b"]);
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + DAY)).status).toBe("success");
      expect(await softDeleted(e, "b")).toBe(1);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: "start-token-900" });

      world.changes["start-token-900"] = { status: 410, body: BARE_BAD_REQUEST };
      world.start = "start-token-901";
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY)).status).toBe("success");
      expect(calls("/drive/v3/changes/startPageToken")).toBe(1);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: "start-token-901" });

      // The relist's first page fails too: one try each, the error surfaced, and the relist stays due.
      world.changes["start-token-901"] = { status: 400, body: BARE_BAD_REQUEST };
      world.listFailure = { "": { status: 400, body: BARE_BAD_REQUEST } };
      world.start = "start-token-902";
      world.calls.length = 0;
      const failed = await run(db.storage, world, account.id, T0 + 3 * DAY);
      expect(failed.status).not.toBe("success");
      expect(failed.http_status).toBe(400);
      expect([calls("/drive/v3/changes"), calls("/drive/v3/changes/startPageToken"), calls("/drive/v3/files")]).toEqual([1, 1, 1]);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "full", token: "start-token-902", pageToken: null });
      expect(await live(e, "a")).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=exported and plain-text files stop at the extraction character cap like extracted documents;
  // fails_when=the plain-text path stores text past MEMRAIN_FILE_EXTRACT_MAX_CHARS or does not mark it truncated.
  it("cuts plain text at the extraction character cap and marks the page truncated", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const env = { ...ENV, MEMRAIN_FILE_EXTRACT_MAX_CHARS: "40" };
      const world: DriveWorld = {
        start: START, calls: [], changes: {},
        files: [file("long1", "Long notes", "application/vnd.google-apps.document")],
        content: { "long1@text/plain": { bytes: `${"head ".repeat(8)}TAIL-MARKER ${"x".repeat(200)}`, type: "text/plain" } },
      };
      const { account } = await connect(db.storage, world);
      expect((await run(db.storage, world, account.id, T0, env)).status).toBe("success");
      const body = await bodyOf(e, "long1");
      expect(body).toContain("head head");
      expect(body).not.toContain("TAIL-MARKER");
      expect(body).toContain("longer than the extraction cap");
      const truth = (await e.query<{ compiled_truth: Json }>(`SELECT compiled_truth FROM pages WHERE slug = $1`, [pageSlug("long1")])).rows[0]!.compiled_truth;
      expect(truth.truncated).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=a stored Drive document, whole or in parts, from the first part of a longer version;
  // fails_when=the cut text is written over it, or compared with the contents page of a split document alone.
  it("keeps a complete document when a new version is cut at the character cap, also one stored in parts", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const line = (i: number) => `Line ${i} of the first version.\n\n`;
      const whole = Array.from({ length: 20 }, (_, i) => line(i)).join("");
      const world: DriveWorld = {
        start: START, calls: [], changes: {},
        files: [file("short", "Short", "application/vnd.google-apps.document"), file("parts", "Parts", "application/vnd.google-apps.document")],
        content: { "short@text/plain": { bytes: "Complete.", type: "text/plain" }, "parts@text/plain": { bytes: whole, type: "text/plain" } },
      };
      const { account } = await connect(db.storage, world);
      expect((await run(db.storage, world, account.id, T0, ENV, 300)).status).toBe("success");
      const stored = async () => (await e.query<{ slug: string; markdown_body: string }>(
        `SELECT slug, markdown_body FROM pages WHERE deleted_at IS NULL AND source_id = $1 ORDER BY slug`, [SOURCE])).rows;
      const before = await stored();
      expect(before.length).toBeGreaterThan(4);

      const changed = [file("short", "Short", "application/vnd.google-apps.document", { modifiedTime: "2026-11-02T09:00:00.000Z" }), file("parts", "Parts", "application/vnd.google-apps.document", { modifiedTime: "2026-11-02T09:00:00.000Z" })];
      world.files = changed;
      world.changes[START] = { newStartPageToken: "next", changes: changed.map((f) => ({ changeType: "file", fileId: f.id, removed: false, file: f })) };
      world.content["short@text/plain"] = { bytes: "x".repeat(2_000), type: "text/plain" };
      world.content["parts@text/plain"] = { bytes: "y".repeat(2_000), type: "text/plain" };
      await run(db.storage, world, account.id, T0 + DAY, { ...ENV, MEMRAIN_FILE_EXTRACT_MAX_CHARS: "400" }, 300);
      expect(await stored()).toEqual(before);
      const held = await e.query<{ held_reason: string; last_error: string }>(`SELECT held_reason, last_error FROM connector_items WHERE account_id = $1 AND held_reason IS NOT NULL`, [account.id]);
      expect(held.rows).toEqual([1, 2].map(() => ({ held_reason: "page_shrink_refused", last_error: expect.stringMatching(/longer than the limit.*MEMRAIN_FILE_EXTRACT_MAX_CHARS/) })));
    } finally { await db.close(); }
  });

  // Value: protects=drive.readonly is requested only by a Drive connect, never added to a Gmail connect because
  // another account holds it, while a Drive connect still asks for the scopes other accounts hold; fails_when=the
  // drive service becomes a combined-grant companion again, or a grant Google folds Drive into is refused.
  it("never asks for drive.readonly on a Gmail connect, and a Drive connect keeps the scopes others hold", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = firstWorld();
      await connect(db.storage, world);
      await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "mail/" });
      await collect(e, "personal", ["mail"]);
      const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: driveFetch(world), env: ENV, now: () => T0 };
      const redirectUri = connectorCallbackUri("https://brain.example.test", "google");
      const gmail = new URL((await startConnect(deps, {
        provider: "google", sourceId: "mail", services: ["gmail"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION }, redirectUri,
      })).authorizeUrl);
      expect(gmail.searchParams.get("scope")).toBe(`openid email ${GOOGLE_GMAIL_READONLY}`);
      // Google folds the Drive scope it already granted this client into the new grant: accepted, not requested.
      world.grantedScope = `${GOOGLE_GMAIL_READONLY} ${DRIVE_GRANT}`;
      const { account } = await completeConnect(deps, { provider: "google", state: gmail.searchParams.get("state"), code: "4/0test-auth-code", session: { kind: "admin", id: SESSION } });
      expect(account.services).toEqual(["gmail"]);

      // A Drive connect still asks for what the brain's other Google accounts hold, so its grant matches the request.
      await registerSource(e, { id: "drive2", kind: "drive", pathPrefix: "drive2/" });
      await collect(e, "personal", ["drive2"]);
      const drive = new URL((await startConnect(deps, {
        provider: "google", sourceId: "drive2", services: ["drive"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION }, redirectUri,
      })).authorizeUrl);
      expect(drive.searchParams.get("scope")).toBe(`openid email ${GOOGLE_GMAIL_READONLY} ${GOOGLE_DRIVE_READONLY}`);
    } finally { await db.close(); }
  });
  // Value: protects=only a removed or trashed change, or a complete relist, deletes a file; fails_when=a 404 from
  // export or alt=media for a file the change feed still lists soft-deletes its live page or lets the token pass it.
  it("keeps a page whose download answers 404 while the feed lists the file, and reads it again next run", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a"]);
      const edited = { ...world.files[0]!, modifiedTime: "2026-11-17T08:00:00.000Z" };
      world.changes[START] = { newStartPageToken: "start-token-400", changes: [{ changeType: "file", fileId: "a", removed: false, file: edited }] };
      delete world.content["a@text/plain"];
      const failed = await run(db.storage, world, account.id, T0 + DAY);
      expect(failed.status).not.toBe("success");
      expect(await live(e, "a")).toBe(1);
      expect(await bodyOf(e, "a")).toContain("Body of a");
      const row = (await e.query<{ fail_count: number; deleted_upstream_at: unknown }>(
        `SELECT fail_count, deleted_upstream_at FROM connector_items WHERE account_id = $1 AND external_id = $2`, [account.id, itemKey("a")])).rows[0]!;
      expect(row.fail_count).toBeGreaterThan(0);
      expect(row.deleted_upstream_at).toBeNull();
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: START });

      world.content["a@text/plain"] = { bytes: "Body of a, second edit", type: "text/plain" };
      expect((await run(db.storage, world, account.id, T0 + DAY + 60_000)).status).toBe("success");
      expect(await bodyOf(e, "a")).toContain("second edit");
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: "start-token-400" });
    } finally { await db.close(); }
  });

  // Value: protects=only a removed change or a trashed file deletes; a shared drive's own change is ignored and a
  // file change without its payload is read with files.get; fails_when=either kind of change deletes a live page, or
  // the token passes a file change that could not be read.
  it("ignores shared-drive changes and reads a file change that came without its file", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a", "b"]);

      // (a) A shared drive's own change, even one naming a file id, deletes nothing.
      world.changes[START] = { newStartPageToken: "start-token-500", changes: [{ changeType: "drive", driveId: "0AAx", fileId: "a" }] };
      expect(["success", "nothing_new"]).toContain((await run(db.storage, world, account.id, T0 + DAY)).status);
      expect(await live(e, "a")).toBe(1);
      expect(await cursorOf(e, account.id)).toMatchObject({ token: "start-token-500" });

      // (b) A file change without its file: read with files.get, then synced as usual.
      world.files[0] = { ...world.files[0]!, modifiedTime: "2026-11-18T08:00:00.000Z" };
      world.content["a@text/plain"] = { bytes: "Body of a, fetched again", type: "text/plain" };
      world.changes["start-token-500"] = { newStartPageToken: "start-token-600", changes: [{ changeType: "file", fileId: "a", removed: false }] };
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY)).status).toBe("success");
      expect(await live(e, "a")).toBe(1);
      expect(await bodyOf(e, "a")).toContain("fetched again");
      expect(await cursorOf(e, account.id)).toMatchObject({ token: "start-token-600" });

      // files.get cannot find it either: the page stays, the item fails and the token waits.
      world.files = [world.files[0]!];
      world.changes["start-token-600"] = { newStartPageToken: "start-token-700", changes: [{ changeType: "file", fileId: "b", removed: false }] };
      expect((await run(db.storage, world, account.id, T0 + 3 * DAY)).status).not.toBe("success");
      expect(await live(e, "b")).toBe(1);
      expect(await cursorOf(e, account.id)).toMatchObject({ token: "start-token-600" });
    } finally { await db.close(); }
  });

  // Value: protects=a relist retires only what it positively did not list; fails_when=an entry without its type is
  // skipped silently and the reconcile soft-deletes its page and every file the listing may have missed.
  it("keeps pages when a relist returns a file without its type, and reconciles nothing from that listing", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a", "b", "c"]);
      world.files = [world.files[0]!, { id: "b", name: "Doc b" }];
      await run(db.storage, world, account.id, T0 + 8 * DAY);
      for (const id of ["a", "b", "c"]) expect(await live(e, id)).toBe(1);
      const row = (await e.query<{ fail_count: number }>(
        `SELECT fail_count FROM connector_items WHERE account_id = $1 AND external_id = $2`, [account.id, itemKey("b")])).rows[0]!;
      expect(row.fail_count).toBeGreaterThan(0);
    } finally { await db.close(); }
  });

  // Value: protects=a file that turns into one Memrain no longer reads keeps its page through a relist; fails_when=an
  // oversize or media file goes unseen by the relist and its page is retired.
  it("keeps the pages of files a relist now skips or refuses", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a", "b", "c"]);
      const later = "2026-11-20T09:00:00.000Z";
      world.files = [
        { ...world.files[0]!, mimeType: "application/pdf", size: String(64 * 1024 * 1024), modifiedTime: later },
        { ...world.files[1]!, mimeType: "image/png", modifiedTime: later },
      ];
      world.trashed = new Set(["c"]);
      expect((await run(db.storage, world, account.id, T0 + 8 * DAY)).status).toBe("success");
      expect(await live(e, "a")).toBe(1);
      expect(await live(e, "b")).toBe(1);
      expect(await softDeleted(e, "c")).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=a held file still listed keeps its page, and a held file a complete relist no longer lists,
  // which is in the trash, is retired; fails_when=the reconcile skips held items (a gone file's page is kept forever) or retires a held file
  // the relist did list while its hold was still waiting out its back-off.
  it("retires a held file a complete relist no longer lists, and keeps one it still lists", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a", "b", "c"]);
      const later = "2026-11-20T09:00:00.000Z";
      const heldA = { ...world.files[0]!, mimeType: "application/pdf", size: String(64 * 1024 * 1024), modifiedTime: later };
      world.files = [heldA, { ...world.files[1]!, mimeType: "image/png", modifiedTime: later }, world.files[2]!];
      expect((await run(db.storage, world, account.id, T0 + 8 * DAY)).status).toBe("success");
      const held = await e.query<{ external_id: string }>(
        `SELECT external_id FROM connector_items WHERE account_id = $1 AND held_reason IS NOT NULL ORDER BY external_id`, [account.id]);
      expect(held.rows.map(r => r.external_id)).toEqual([itemKey("a"), itemKey("b")]);

      // The next relist lists a (still held, its back-off not over) and c; b is gone without a change saying so.
      await e.query(`UPDATE connector_items SET held_until = $2 WHERE account_id = $1 AND held_reason IS NOT NULL`,
        [account.id, new Date(T0 + 30 * DAY).toISOString()]);
      world.files = [heldA, world.files[2]!];
      world.trashed = new Set(["b"]);
      expect((await run(db.storage, world, account.id, T0 + 16 * DAY)).status).toBe("success");
      expect(await live(e, "a")).toBe(1);
      expect(await softDeleted(e, "b")).toBe(1);
      expect(await live(e, "c")).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=a listing or change page Google answered without its array, or with a page token that is not
  // one, fails the page instead of reading as empty or last; fails_when=a relist without `files` (or with a junk
  // nextPageToken) reconciles every stored file away, or a change page without `changes` moves the token on.
  it("fails a listing or change page without its array or with a junk page token, deleting nothing", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a", "b"]);
      for (const reply of [{ kind: "drive#fileList" }, { kind: "drive#fileList", files: [world.files[0]], nextPageToken: 42 }]) {
        world.listReply = reply;
        expect((await run(db.storage, world, account.id, T0 + 8 * DAY)).status).not.toBe("success");
        expect(await live(e, "a")).toBe(1);
        expect(await live(e, "b")).toBe(1);
        expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: START, listedAt: new Date(T0).toISOString() });
      }
      world.listReply = undefined;
      world.changes[START] = { newStartPageToken: "start-token-800" };
      expect((await run(db.storage, world, account.id, T0 + DAY)).status).not.toBe("success");
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", token: START });
    } finally { await db.close(); }
  });

  // Value: protects=a file of a type no extractor reads is a lasting state, not a failure: seen with its reason,
  // never held or retried, and a hold an earlier run left on it is released, while a file that once had a page and
  // turns unreadable keeps its page under a hold; fails_when=unsupported files count as failures or holds again.
  it("records a file of an unread type as seen without failing or holding it", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a", "b"]);
      const row = async (id: string) => (await e.query<{ fail_count: number; held_reason: string | null; last_error: string | null }>(
        `SELECT fail_count, held_reason, last_error FROM connector_items WHERE account_id = $1 AND external_id = $2`, [account.id, itemKey(id)])).rows[0];
      world.files.push(file("zip1", "archive.zip", "application/zip", { size: "1000" }));
      world.changes[START] = { newStartPageToken: "start-token-900", changes: [{ changeType: "file", fileId: "zip1", removed: false, file: world.files[2] }] };
      const r = await run(db.storage, world, account.id, T0 + DAY);
      expect(r.status).toBe("success");
      expect(r.counts.items_held).toBe(0);
      expect(await row("zip1")).toMatchObject({ fail_count: 0, held_reason: null });
      expect((await row("zip1"))!.last_error).toContain("unsupported_type");

      // A hold an earlier version left on it (fail_count 1, held as unsupported_type) is released when it is seen again.
      await e.query(`UPDATE connector_items SET fail_count = 1, held_reason = 'unsupported_type', held_until = $3 WHERE account_id = $1 AND external_id = $2`,
        [account.id, itemKey("zip1"), new Date(T0 + 30 * DAY).toISOString()]);
      // b, which had a page, turns into a type no extractor reads: its page stays, held.
      world.files[1] = { ...world.files[1]!, mimeType: "application/zip", modifiedTime: "2026-11-20T09:00:00.000Z" };
      world.changes["start-token-900"] = { newStartPageToken: "start-token-900", changes: [] };
      expect((await run(db.storage, world, account.id, T0 + 8 * DAY)).status).toBe("success");
      expect(await row("zip1")).toMatchObject({ fail_count: 0, held_reason: null });
      expect(await live(e, "b")).toBe(1);
      expect((await row("b"))!.held_reason).not.toBeNull();
    } finally { await db.close(); }
  });

  // Value: protects=a script a build tool wrote makes no page, by its name before any download and by its text after one,
  // while code a person wrote is read; fails_when=every text type is taken for a document.
  it("leaves minified and generated code out, and reads code a person wrote", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a"]);
      const code = { lib: "lib.min.js", app: "app.js", api: "api.ts", own: "report.js", stub: "Report.java" };
      const files = Object.entries(code).map(([id, name]) => file(id, name, "text/javascript", { size: "1000" }));
      Object.assign(world.content, { lib: { bytes: "x" }, app: { bytes: "!function(){".padEnd(3_000, "var a=1;b(a);") }, api: { bytes: "// Code generated by a tool. DO NOT EDIT.\nexport {};\n" }, own: { bytes: "// Sends the weekly report.\nexport function report() {\n  return 1;\n}\n" }, stub: { bytes: "public class Report {\n  void send() {\n    // TODO Auto-generated method stub\n  }\n}\n" } });
      world.files.push(...files);
      world.changes[START] = { newStartPageToken: START, changes: files.map(f => ({ changeType: "file", fileId: f.id, removed: false, file: f })) };
      const asked = () => world.calls.filter(c => c.url.searchParams.get("alt") === "media").map(c => c.url.pathname.split("/").at(-1));
      world.calls.length = 0;
      expect(await run(db.storage, world, account.id, T0 + DAY)).toMatchObject({ status: "success", counts: { items_held: 0 } });
      expect([await live(e, "lib"), await live(e, "app"), await live(e, "api"), await live(e, "own"), await live(e, "stub")]).toEqual([0, 0, 0, 1, 1]);
      expect(asked().sort()).toEqual(["api", "app", "own", "stub"]);
      // Not downloaded again while it stays the same.
      world.calls.length = 0;
      await run(db.storage, world, account.id, T0 + 2 * DAY);
      expect(asked()).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=Word, Excel and PowerPoint 97-2003 files and Outlook messages are downloaded and read, and one
  // skipped as an unread type before they were is read the next time it is listed, at the very same version;
  // fails_when=the legacy types stay refused, or the old unsupported_type skip keeps the file out.
  it("reads 97-2003 Office files and Outlook messages, including one skipped before as an unread type", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a"]);
      const msg = makeCfb({
        "__properties_version1.0": new Uint8Array(32),
        "__substg1.0_0037001F": new Uint8Array(Buffer.from("Kickoff notes\0", "utf16le")),
        "__substg1.0_1000001F": new Uint8Array(Buffer.from("Agenda for the kickoff.", "utf16le")),
      });
      const legacy = [
        file("doc1", "quarterly.doc", "application/msword", { size: "10240", md5Checksum: "m-doc1" }),
        file("xls1", "sheets.xls", "application/vnd.ms-excel", { size: "6144", md5Checksum: "m-xls1" }),
        file("ppt1", "slides.ppt", "application/vnd.ms-powerpoint", { size: "464896", md5Checksum: "m-ppt1" }),
        file("msg1", "kickoff.msg", "application/vnd.ms-outlook", { size: String(msg.length), md5Checksum: "m-msg1" }),
      ];
      world.files.push(...legacy);
      world.content.xls1 = { bytes: fixture("sheets.xls"), type: "application/vnd.ms-excel" };
      world.content.ppt1 = { bytes: fixture("slides.ppt"), type: "application/vnd.ms-powerpoint" };
      world.content.msg1 = { bytes: msg, type: "application/vnd.ms-outlook" };
      const changed = (f: Json) => ({ changeType: "file", fileId: f.id, removed: false, file: f });
      world.changes[START] = { newStartPageToken: "start-token-970", changes: legacy.map(changed) };
      await run(db.storage, world, account.id, T0 + DAY);
      expect(await bodyOf(e, "xls1")).toContain("## Sheet: Q1");
      expect(await bodyOf(e, "ppt1")).toContain("## Slide 2");
      expect(await bodyOf(e, "msg1")).toContain("Subject: Kickoff notes");

      // doc1 as a run before this release left it: seen at this version and skipped as a type no extractor read.
      const version = (await e.query<{ external_version: string }>(
        `SELECT external_version FROM connector_items WHERE account_id = $1 AND external_id = $2`, [account.id, itemKey("doc1")])).rows[0]!.external_version;
      await e.query(`UPDATE connector_items SET fail_count = 0, held_reason = NULL, held_until = NULL,
        last_error = 'skipped: unsupported_type: files of this type are not read' WHERE account_id = $1 AND external_id = $2`, [account.id, itemKey("doc1")]);
      expect(await priorSkip(e, account.id, itemKey("doc1"), version)).toEqual({ code: "unsupported_type", message: "files of this type are not read" });

      world.content.doc1 = { bytes: fixture("quarterly.doc"), type: "application/msword" };
      for (const token of [START, "start-token-970"]) world.changes[token] = { newStartPageToken: "start-token-980", changes: [changed(legacy[0]!)] };
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY)).status).toBe("success");
      expect(await bodyOf(e, "doc1")).toContain("Second page: hiring plan for the second office.");
    } finally { await db.close(); }
  });

  // Value: protects=a drive last listed under an older extractor is listed again at once, under the backfill caps,
  // so files skipped as unreadable are read a few per run instead of hundreds in one; fails_when=the re-read waits for
  // the weekly relist, or takes the run's own 500-item cap and floods the database in one run.
  it("lists a drive last listed under an older extractor again, paced by the backfill caps", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a"]);
      const ids = ["x1", "x2", "x3", "x4", "x5"];
      world.files.push(...ids.map((id) => file(id, `${id}.xls`, "application/vnd.ms-excel", { size: "6144", md5Checksum: `m-${id}` })));
      for (const id of ids) world.content[id] = { bytes: fixture("sheets.xls"), type: "application/vnd.ms-excel" };
      // The cursor as an earlier release left it: no formats revision.
      const { formats: _formats, ...stale } = (await cursorOf(e, account.id))!;
      await writeCursor(e, account.id, DRIVE_STREAM, JSON.stringify(stale), new Date(T0));
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2" };
      const read: string[] = [];
      for (let n = 1; n <= 3; n++) {
        world.calls.length = 0;
        await run(db.storage, world, account.id, T0 + n * 3_600_000, env);
        const got = fetchedIds(world.calls);
        // The cap, and at most the rest of one page: the unchanged file on the first page does not count.
        expect(got.length).toBeLessThanOrEqual(3);
        read.push(...got);
      }
      expect(read.sort()).toEqual(ids);
      for (const id of ids) expect(await bodyOf(e, id)).toContain("## Sheet: Q1");
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "delta", formats: EXTRACT_FORMATS_REVISION });
    } finally { await db.close(); }
  });

  // Value: protects=a file that cannot be read until it changes (password-protected here) is skipped, not downloaded
  // again while unchanged, read again once it changes, and an old hold on it is released with its notice;
  // fails_when=permanent per-file states are held and retried, or a skipped file is re-downloaded every relist.
  it("skips a file that cannot be read until it changes, and reads it again once it does", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a"]);
      world.files.push(file("lock1", "locked.pdf", "application/pdf", { size: "23318", md5Checksum: "d1" }));
      world.content.lock1 = { bytes: fixture("quarterly-locked.pdf"), type: "application/pdf" };
      world.changes[START] = { newStartPageToken: "start-token-950", changes: [{ changeType: "file", fileId: "lock1", removed: false, file: world.files[1] }] };
      const r = await run(db.storage, world, account.id, T0 + DAY);
      expect(r.status).toBe("success");
      expect(r.counts.items_held).toBe(0);
      expect(r.counts.items_skipped).toBe(1);
      const row = async () => (await e.query<{ fail_count: number; held_reason: string | null; last_error: string | null }>(
        `SELECT fail_count, held_reason, last_error FROM connector_items WHERE account_id = $1 AND external_id = $2`, [account.id, itemKey("lock1")])).rows[0]!;
      expect(await row()).toMatchObject({ fail_count: 0, held_reason: null });
      expect((await row()).last_error).toContain("extract_encrypted");

      // Seen again unchanged (the weekly relist): skipped again without being downloaded.
      world.changes["start-token-950"] = { newStartPageToken: "start-token-950", changes: [] };
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + 8 * DAY)).status).toBe("success");
      expect(fetchedIds(world.calls)).not.toContain("lock1");
      expect(await row()).toMatchObject({ fail_count: 0, held_reason: null });

      // A hold an earlier version left, with its notice: the next relist reads the file once more, skips it, releases
      // the hold and resolves the notice.
      await e.query(`UPDATE connector_items SET fail_count = 1, held_reason = 'extract_encrypted', held_until = $3 WHERE account_id = $1 AND external_id = $2`,
        [account.id, itemKey("lock1"), new Date(T0 + 30 * DAY).toISOString()]);
      await e.query(`INSERT INTO connector_notices (account_id, kind, detail, created_at) VALUES ($1, 'items_held', '1 item(s) held', now())`, [account.id]);
      expect((await run(db.storage, world, account.id, T0 + 16 * DAY)).status).toBe("success");
      expect(await row()).toMatchObject({ fail_count: 0, held_reason: null });
      expect(await count(e, `SELECT count(*)::int AS n FROM connector_notices WHERE account_id = $1 AND kind = 'items_held' AND resolved_at IS NULL`, [account.id])).toBe(0);

      // The owner removes the password: a new version is downloaded and written.
      world.files[1] = { ...world.files[1]!, md5Checksum: "d2", modifiedTime: "2026-11-25T09:00:00.000Z" };
      world.content.lock1 = { bytes: fixture("quarterly.pdf"), type: "application/pdf" };
      world.changes["start-token-950"] = { newStartPageToken: "start-token-960", changes: [{ changeType: "file", fileId: "lock1", removed: false, file: world.files[1] }] };
      expect((await run(db.storage, world, account.id, T0 + 17 * DAY)).status).toBe("success");
      expect(await live(e, "lock1")).toBe(1);
      expect(await bodyOf(e, "lock1")).toContain("## Page 2");
    } finally { await db.close(); }
  });

  // Value: protects=a file whose tries are spent at this revision is not downloaded by a relist, and a new revision is;
  // fails_when=the adapter fetches the body before it looks at the hold; why_new=the engine test has no download.
  it("does not download a file again whose tries are spent, until it changes", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a", "b"]);
      await e.query(`UPDATE connector_items SET fail_count = 10, held_reason = 'extract_corrupt', held_until = $3 WHERE account_id = $1 AND external_id = $2`,
        [account.id, itemKey("a"), new Date(T0).toISOString()]);
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + 8 * DAY)).status).toBe("success");
      expect(fetchedIds(world.calls)).toEqual([]);
      expect(await live(e, "a")).toBe(1);
      expect((await e.query(`SELECT fail_count, held_reason FROM connector_items WHERE account_id = $1 AND external_id = $2`, [account.id, itemKey("a")])).rows[0])
        .toMatchObject({ fail_count: 10, held_reason: "extract_corrupt" });

      world.files[0] = { ...world.files[0]!, modifiedTime: "2026-11-25T09:00:00.000Z" };
      world.content["a@text/plain"] = { bytes: "Body of a, repaired", type: "text/plain" };
      expect((await run(db.storage, world, account.id, T0 + 16 * DAY)).status).toBe("success");
      expect(await bodyOf(e, "a")).toContain("repaired");
    } finally { await db.close(); }
  });

  // Value: protects=only a successful download whose body passes the cap is a permanently oversized file; a large
  // rate-limit or server-error body stays a transient failure; fails_when=a capped 403 or 503 body is skipped as
  // oversize and that version is never read again.
  it("skips as oversize only a successful download past the cap, never a large error body", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const env = { ...ENV, MEMRAIN_FILE_EXTRACT_MAX_BYTES: "1000" };
      const world: DriveWorld = {
        start: START, calls: [], changes: {},
        files: [file("p1", "report.pdf", "application/pdf", { size: "100", md5Checksum: "p1" })],
        content: {},
      };
      const { account } = await connect(db.storage, world);
      const skippedRow = async () => (await e.query<{ last_error: string | null }>(
        `SELECT last_error FROM connector_items WHERE account_id = $1 AND external_id = $2`, [account.id, itemKey("p1")])).rows[0]?.last_error ?? "";
      for (const status of [403, 503]) {
        world.content.p1 = { status, body: { error: { code: status, message: "x".repeat(5000) } } };
        expect((await run(db.storage, world, account.id, T0, env)).status).not.toBe("success");
        expect(await skippedRow()).not.toContain("skipped:");
      }
      world.content.p1 = { bytes: new Uint8Array(5000), type: "application/pdf" };
      expect((await run(db.storage, world, account.id, T0, env)).status).toBe("success");
      expect(await skippedRow()).toContain("skipped: oversize");
    } finally { await db.close(); }
  });

  // Value: protects=a skip is reused only while its reason still holds: an oversize skip is read again once the
  // extraction cap is raised, and a download_refused skip once the owner allows downloads, the file version
  // unchanged; fails_when=the stored skip is reused and the file is never read.
  it("reads a skipped file again when the cap is raised or the owner allows downloads", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const small = { ...ENV, MEMRAIN_FILE_EXTRACT_MAX_BYTES: "1000" };
      const world: DriveWorld = {
        start: START, calls: [], changes: {},
        files: [
          file("p1", "report.pdf", "application/pdf", { md5Checksum: "p1" }),
          file("p2", "locked-down.pdf", "application/pdf", { size: "25853", md5Checksum: "p2", capabilities: { canDownload: false } }),
        ],
        content: { p1: { bytes: fixture("quarterly.pdf"), type: "application/pdf" }, p2: { bytes: fixture("quarterly.pdf"), type: "application/pdf" } },
      };
      const { account } = await connect(db.storage, world);
      const lastError = async (id: string) => (await e.query<{ last_error: string | null }>(
        `SELECT last_error FROM connector_items WHERE account_id = $1 AND external_id = $2`, [account.id, itemKey(id)])).rows[0]?.last_error ?? "";
      expect((await run(db.storage, world, account.id, T0, small)).status).toBe("success");
      expect(await lastError("p1")).toContain("skipped: oversize");
      expect(await lastError("p2")).toContain("skipped: download_refused");

      // Same cap, same files: neither is downloaded again.
      world.changes[START] = { newStartPageToken: START, changes: [] };
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + 8 * DAY, small)).status).toBe("success");
      expect(fetchedIds(world.calls)).toEqual([]);

      // The cap is raised and the owner allows downloads; neither file's version changed.
      world.files[1] = { ...world.files[1]!, capabilities: { canDownload: true } };
      expect((await run(db.storage, world, account.id, T0 + 16 * DAY, ENV)).status).toBe("success");
      expect(await live(e, "p1")).toBe(1);
      expect(await live(e, "p2")).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=a drive page keeps the slug its connector item points at, so a later upstream deletion still
  // retires it; fails_when=a manual rename of a drive page goes through and the item's page_slug goes stale.
  it("refuses a manual rename of a drive page, so an upstream deletion still retires it", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a"]);
      const err = await renamePage(db.storage, pageSlug("a"), "notes/kept-copy", { manual: true }).catch(x => x);
      expect(err).toBeInstanceOf(OperationError);
      expect((err as OperationError).code).toBe("importer_managed");
      expect(await live(e, "a")).toBe(1);

      world.changes[START] = { newStartPageToken: "start-token-300", changes: [{ changeType: "file", fileId: "a", removed: true }] };
      world.trashed = new Set(["a"]);
      expect((await run(db.storage, world, account.id, T0 + DAY)).status).toBe("success");
      expect(await softDeleted(e, "a")).toBe(1);
      expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE slug = 'notes/kept-copy'`)).toBe(0);
    } finally { await db.close(); }
  });

  /** A drive with doc `a` in folder `keep` and docs `b` and `c` in folder `code`, synced once at T0. */
  async function foldersSynced(storage: Storage) {
    const FOLDER = "application/vnd.google-apps.folder";
    const world: DriveWorld = {
      start: START, calls: [], changes: { [START]: { newStartPageToken: START, changes: [] } },
      files: [
        file("keep", "keep", FOLDER, { parents: ["root0"] }),
        file("code", "code", FOLDER, { parents: ["root0"] }),
        file("a", "Doc a", "application/vnd.google-apps.document", { parents: ["keep"] }),
        file("b", "Doc b", "application/vnd.google-apps.document", { parents: ["code"] }),
        file("c", "Doc c", "application/vnd.google-apps.document", { parents: ["code"] }),
        file("root0", "My Drive", FOLDER),
      ],
      content: Object.fromEntries(["a", "b", "c"].map(id => [`${id}@text/plain`, { bytes: `Body of ${id}`, type: "text/plain" }])),
    };
    const { account } = await connect(storage, world);
    expect((await run(storage, world, account.id, T0)).status).toBe("success");
    return { world, account };
  }

  const heldFor = async (e: Engine, accountId: string, revision: number) => (await scopeHeldPreview(e, accountId, revision)).held;
  /** The owner confirms what the preview shows right now. */
  const confirmAll = async (e: Engine, accountId: string, revision: number) =>
    confirmScopeDeletes(e, accountId, revision, await scopeHeldPreview(e, accountId, revision));

  const heldState = async (e: Engine, accountId: string, id: string) =>
    (await e.query<{ held_reason: string | null; scope_revision: number | null }>(
      `SELECT held_reason, scope_revision FROM connector_items WHERE account_id = $1 AND external_id = $2`, [accountId, itemKey(id)])).rows[0];

  // Value: protects=a folder exclusion retiring its files only after the owner confirms that scope change, and the
  // confirmation releasing no other hold; fails_when=saving does not relist, the relist deletes at once, the holds
  // are untagged, or the confirm also lets an unrelated held deletion through.
  it("holds what an excluded folder takes out, tagged with the scope revision, until the owner confirms that change", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await foldersSynced(db.storage);
      for (const id of ["a", "b", "c"]) expect(await live(e, id)).toBe(1);
      // A hold that is not this scope change's.
      await e.query(`INSERT INTO pages (slug, type, title, markdown_body, content_hash) VALUES ($1, 'note', 'Other', 'Other', 'h')`, [pageSlug("other")]);
      await e.query(
        `INSERT INTO connector_items (account_id, external_id, page_slug, first_seen_at, last_seen_at, deleted_upstream_at, held_reason)
         VALUES ($1, $2, $3, $4, $4, $4, 'mass_delete')`,
        [account.id, itemKey("other"), pageSlug("other"), new Date(T0).toISOString()],
      );

      const at = T0 + DAY;
      expect(await changeDriveScope(e, account.id, ["code"], new Date(at))).toBe(1);
      expect((await getAccount(e, account.id))!.config).toMatchObject({ drive_excluded_folders: ["code"], drive_scope_revision: 1 });
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "full", token: START, pageToken: null, scope: 1, retire: 1, since: new Date(at - 5 * 60_000).toISOString() });

      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, at + 60_000)).status).toBe("success");
      // Nothing is downloaded again for the files still read.
      expect(fetchedIds(world.calls).filter(id => ["a", "b", "c"].includes(id))).toEqual([]);
      for (const id of ["b", "c"]) {
        expect(await heldState(e, account.id, id)).toEqual({ held_reason: "mass_delete", scope_revision: 1 });
        expect(await live(e, id)).toBe(1);
      }
      expect(await heldState(e, account.id, "a")).toEqual({ held_reason: null, scope_revision: null });
      expect(await count(e, `SELECT count(*)::int AS n FROM connector_notices WHERE account_id = $1 AND kind = 'mass_delete_held' AND resolved_at IS NULL`, [account.id])).toBe(1);
      expect(await heldFor(e, account.id, 1)).toBe(2);
      // The account-wide decision sees only the unrelated hold; a reject leaves the scope change's holds held.
      expect((await heldCounts(e, [account.id])).get(account.id)).toMatchObject({ lost: 1, scope: 2 });
      expect(await answerHeld(e, account.id, keepHeld)).toBe(1);
      expect(await heldState(e, account.id, "b")).toEqual({ held_reason: "mass_delete", scope_revision: 1 });
      await e.query(`UPDATE connector_items SET held_reason = 'mass_delete', deleted_upstream_at = $3, proof_state = NULL WHERE account_id = $1 AND external_id = $2`,
        [account.id, itemKey("other"), new Date(T0).toISOString()]);

      expect(await confirmAll(e, account.id, 1)).toBe(2);
      expect((await run(db.storage, world, account.id, at + 120_000)).counts.deletions_applied).toBe(2);
      expect(await softDeleted(e, "b")).toBe(1);
      expect(await softDeleted(e, "c")).toBe(1);
      expect(await live(e, "a")).toBe(1);
      expect(await heldState(e, account.id, "other")).toEqual({ held_reason: "mass_delete", scope_revision: null });
      // The unrelated holds still wait for the owner.
      expect(await count(e, `SELECT count(*)::int AS n FROM connector_notices WHERE account_id = $1 AND kind = 'mass_delete_held' AND resolved_at IS NULL`, [account.id])).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=a file of a shared drive left out staying as the person chose for that drive, and any other one
  // waiting for the confirm; fails_when=a change of such a file counts as a deletion, is asked about by its id, or
  // undoes the choice to keep the drive's pages; why_new=the scope tests run without stored rows; seam=none
  it("leaves the kept pages of a shared drive left out alone when its files change, and holds the others for the confirm", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await syncedDocs(db.storage, ["a", "b"]);
      const inDrive = world.files.map(f => ({ ...f, driveId: "0AAteam01", modifiedTime: "2026-11-20T09:00:00.000Z" }));
      await changeDriveScope(e, account.id, ["code"], new Date(T0 + DAY));
      expect((await run(db.storage, world, account.id, T0 + DAY)).status).toBe("success");
      // What saving the drives without this one leaves, its pages kept.
      await e.query(`UPDATE connector_accounts SET config = config || '{"shared_drives": []}'::jsonb WHERE id = $1`, [account.id]);
      await e.query(`UPDATE connector_items SET last_error = 'left_out_kept' WHERE account_id = $1 AND external_id = $2`, [account.id, itemKey("a")]);
      const token = (await cursorOf(e, account.id))!.token;
      world.changes[token] = { newStartPageToken: token, changes: inDrive.map(f => ({ changeType: "file", fileId: String((f as { id?: unknown }).id), file: f })) };
      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY)).counts.deletions_applied).toBe(0);
      expect(await heldState(e, account.id, "a")).toEqual({ held_reason: null, scope_revision: null });
      expect(await count(e, `SELECT count(*)::int AS n FROM connector_items WHERE account_id = $1 AND last_error = 'left_out_kept'`, [account.id])).toBe(1);
      expect(await heldState(e, account.id, "b")).toEqual({ held_reason: "mass_delete", scope_revision: 1 });
      for (const id of ["a", "b"]) expect(await live(e, id)).toBe(1);
      expect(askedIds(world.calls)).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=a file read moments before its folder is excluded being held like any other; fails_when=the
  // relist's margin for clock steps counts it as listed, so it stays in the brain and may be sent to a model.
  it("holds a file that was synced a minute before its folder was excluded", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await foldersSynced(db.storage);
      await changeDriveScope(e, account.id, ["code"], new Date(T0 + 60_000));
      // Nothing is listed under the new folders yet, so nothing is known to be in scope.
      expect(driveSeenSince((await getAccount(e, account.id))!, await readCursor(e, account.id, DRIVE_STREAM))).toBe("infinity");
      expect((await run(db.storage, world, account.id, T0 + 120_000)).status).toBe("success");
      for (const id of ["b", "c"]) expect(await heldState(e, account.id, id)).toEqual({ held_reason: "mass_delete", scope_revision: 1 });
      expect(await heldState(e, account.id, "a")).toEqual({ held_reason: null, scope_revision: null });
      expect(driveSeenSince((await getAccount(e, account.id))!, await readCursor(e, account.id, DRIVE_STREAM))).toBe("-infinity");
    } finally { await db.close(); }
  });

  // Value: protects=removing an exclusion before the confirm bringing the files back through the same transition;
  // fails_when=the removal leaves the held files held, or the old revision's holds can still be confirmed.
  it("brings back held files when the exclusion is removed, through another relist", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await foldersSynced(db.storage);
      await changeDriveScope(e, account.id, ["code"], new Date(T0 + DAY));
      expect((await run(db.storage, world, account.id, T0 + DAY + 60_000)).status).toBe("success");
      expect(await heldFor(e, account.id, 1)).toBe(2);

      expect(await changeDriveScope(e, account.id, [], new Date(T0 + 2 * DAY))).toBe(2);
      expect(await cursorOf(e, account.id)).toMatchObject({ mode: "full", scope: 2, retire: 2 });
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY + 60_000)).status).toBe("success");
      for (const id of ["a", "b", "c"]) {
        expect((await heldState(e, account.id, id))!.held_reason).toBeNull();
        expect(await live(e, id)).toBe(1);
      }
      expect(await heldFor(e, account.id, 1)).toBe(0);
      expect(await heldFor(e, account.id, 2)).toBe(0);
      // Revision 1 is no longer the account's: nothing to confirm under it.
      expect(await confirmAll(e, account.id, 1)).toBeNull();
      expect(await bodyOf(e, "b")).toContain("Body of b");
    } finally { await db.close(); }
  });

  // Value: protects=a second folder change before the first is confirmed carrying its still-excluded holds over to
  // the new revision and bringing back the ones now read; fails_when=holds of the earlier revision are stranded
  // outside the preview, or a narrowed exclusion leaves files held.
  it("moves still-excluded holds to a new scope revision and brings back files a narrower exclusion reads again", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await foldersSynced(db.storage);
      expect(await changeDriveScope(e, account.id, ["code", "keep"], new Date(T0 + DAY))).toBe(1);
      expect((await run(db.storage, world, account.id, T0 + DAY + 60_000)).status).toBe("success");
      expect(await heldFor(e, account.id, 1)).toBe(3);

      // Narrowed before any confirm: `keep` is read again.
      expect(await changeDriveScope(e, account.id, ["code"], new Date(T0 + 2 * DAY))).toBe(2);
      expect(await heldFor(e, account.id, 1)).toBe(0);
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY + 60_000)).status).toBe("success");
      expect((await heldState(e, account.id, "a"))!.held_reason).toBeNull();
      for (const id of ["b", "c"]) expect(await heldState(e, account.id, id)).toEqual({ held_reason: "mass_delete", scope_revision: 2 });
      expect(await heldFor(e, account.id, 2)).toBe(2);

      // One confirm releases every hold still out of scope.
      expect(await confirmAll(e, account.id, 2)).toBe(2);
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY + 120_000)).counts.deletions_applied).toBe(2);
      expect(await softDeleted(e, "b")).toBe(1);
      expect(await softDeleted(e, "c")).toBe(1);
      expect(await live(e, "a")).toBe(1);
      expect(await count(e, `SELECT count(*)::int AS n FROM connector_notices WHERE account_id = $1 AND kind = 'mass_delete_held' AND resolved_at IS NULL`, [account.id])).toBe(0);
    } finally { await db.close(); }
  });

  // Value: protects=unticking a folder after its removal was confirmed but before the sync ran it keeping the
  // pages; fails_when=a superseding save releases only unconfirmed holds and the earlier confirm still deletes.
  it("keeps pages whose removal was confirmed when the folder is unticked before the next sync", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await foldersSynced(db.storage);
      await changeDriveScope(e, account.id, ["code"], new Date(T0 + DAY));
      expect((await run(db.storage, world, account.id, T0 + DAY + 60_000)).status).toBe("success");
      expect(await confirmAll(e, account.id, 1)).toBe(2);
      for (const id of ["b", "c"]) expect((await heldState(e, account.id, id))!.held_reason).toBe("delete_confirmed");

      expect(await changeDriveScope(e, account.id, [], new Date(T0 + DAY + 90_000))).toBe(2);
      for (const id of ["b", "c"]) expect(await heldState(e, account.id, id)).toEqual({ held_reason: null, scope_revision: null });
      const after = await run(db.storage, world, account.id, T0 + DAY + 120_000);
      expect(after.counts.deletions_applied).toBe(0);
      for (const id of ["a", "b", "c"]) {
        expect(await live(e, id)).toBe(1);
        expect(await softDeleted(e, id)).toBe(0);
      }
      expect(await heldFor(e, account.id, 2)).toBe(0);
    } finally { await db.close(); }
  });

  // Value: protects=a file moved into an excluded folder after a confirmed change waiting for the owner like the
  // relist's holds; fails_when=the change feed's deletion passes the guard (one file) and deletes it at once.
  it("holds a file moved into an excluded folder after the scope change, instead of deleting it", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await foldersSynced(db.storage);
      await changeDriveScope(e, account.id, ["code"], new Date(T0 + DAY));
      expect((await run(db.storage, world, account.id, T0 + DAY + 60_000)).status).toBe("success");
      expect(await confirmAll(e, account.id, 1)).toBe(2);
      expect((await run(db.storage, world, account.id, T0 + DAY + 120_000)).counts.deletions_applied).toBe(2);

      world.changes[START] = {
        newStartPageToken: START,
        changes: [{ changeType: "file", fileId: "a", removed: false, file: { ...world.files[2]!, parents: ["code"] } }],
      };
      const moved = await run(db.storage, world, account.id, T0 + 2 * DAY);
      expect(moved.counts.deletions_applied).toBe(0);
      expect(await heldState(e, account.id, "a")).toEqual({ held_reason: "mass_delete", scope_revision: 1 });
      expect(await live(e, "a")).toBe(1);
      expect(await heldFor(e, account.id, 1)).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=a folder save landing between a run reading its confirmed deletions and deleting them; fails_when=
  // the run deletes a page the save took back, or clears the row the save released.
  it("deletes nothing a folder save released after the run read its confirmed deletions", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await foldersSynced(db.storage);
      const at = T0 + DAY;
      await changeDriveScope(e, account.id, ["code"], new Date(at));
      expect((await run(db.storage, world, account.id, at + 60_000)).status).toBe("success");
      expect(await confirmAll(e, account.id, 1)).toBe(2);

      const rt = connectorRuntime(db.storage, {
        kek, providers: providers(), fetch: driveFetch(world), env: ENV, now: () => at + 120_000, sleep: async () => {},
        embedFn: async (t: string) => deterministicEmbed(t),
      });
      const acct = (await rt.loadAccount(account.id))!;
      const deps = rt.depsFor(acct);
      const inner = deps.onUpstreamDelete!;
      let saved = false;
      // The save lands while the run deletes `b`, after it read both confirmed rows and before it reaches `c`.
      const res = await runConnectorSync(db.storage, acct, {
        ...deps,
        onUpstreamDelete: async (s, d, fence) => {
          if (!saved) {
            saved = true;
            await changeDriveScope(e, account.id, [], new Date(at + 120_000));
          }
          return inner(s, d, fence);
        },
      });
      // The delete under way checks once more before it commits, so `b` stays too.
      expect({ applied: res.counts.deletions_applied, why: res.stop_reason }).toEqual({ applied: 0, why: "settings_changed" });
      for (const id of ["b", "c"]) expect(await live(e, id)).toBe(1);
      expect(await heldState(e, account.id, "c")).toEqual({ held_reason: null, scope_revision: null });
      expect((await heldState(e, account.id, "b"))!.held_reason).toBeNull();

      // The save's relist reads `b` again.
      expect((await run(db.storage, world, account.id, at + 180_000)).status).toBe("success");
      for (const id of ["a", "b", "c"]) expect(await live(e, id)).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=a deletion a stopped run had claimed never running once the folder change behind it is
  // superseded; fails_when=a later save leaves the claim in place, or the next sync replays a claim of an old revision.
  it("keeps the page of a claim a stopped run left, once a folder save or a newer revision supersedes it", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await foldersSynced(db.storage);
      await changeDriveScope(e, account.id, ["code"], new Date(T0 + DAY));
      expect((await run(db.storage, world, account.id, T0 + DAY + 60_000)).status).toBe("success");
      expect(await confirmAll(e, account.id, 1)).toBe(2);
      // A run claimed `b` and stopped before deleting it (no recordDeleteApplied).
      expect(await claimDelete(e, account.id, itemKey("b"), "delete_confirmed")).toBe(true);

      await changeDriveScope(e, account.id, [], new Date(T0 + DAY + 90_000));
      expect(await heldState(e, account.id, "b")).toEqual({ held_reason: null, scope_revision: null });
      const next = await run(db.storage, world, account.id, T0 + DAY + 120_000);
      expect(next.counts.deletions_applied).toBe(0);
      for (const id of ["a", "b", "c"]) {
        expect(await live(e, id)).toBe(1);
        expect(await softDeleted(e, id)).toBe(0);
      }

      // A claim whose revision is not the account's any more (no save released it) is released by the sync, not replayed.
      await changeDriveScope(e, account.id, ["code"], new Date(T0 + 2 * DAY));
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY + 60_000)).status).toBe("success");
      expect(await confirmAll(e, account.id, 3)).toBe(2);
      expect(await claimDelete(e, account.id, itemKey("c"), "delete_confirmed")).toBe(true);
      await e.query(`UPDATE connector_accounts SET config = config || '{"drive_scope_revision": 4}'::jsonb WHERE id = $1`, [account.id]);
      expect(await claimDelete(e, account.id, itemKey("b"), "delete_confirmed")).toBe(false);
      const replay = await run(db.storage, world, account.id, T0 + 2 * DAY + 120_000);
      expect(replay.counts.deletions_applied).toBe(0);
      expect(await live(e, "c")).toBe(1);
      expect(await softDeleted(e, "c")).toBe(0);
    } finally { await db.close(); }
  });

  // Value: protects=a listing and the change feed never fetching a file of which it is not known whether it lies in an
  // excluded folder, while keeping what it had; fails_when=a refused folder or malformed parents count as "no parents",
  // the held file is not seen by the relist (its page is deleted), or an account without exclusions asks for folders;
  // why_new=the read of one held file by its id has its own test (connectors_refetch), the listings had none.
  it("holds a listed or changed file whose folders cannot be read, without its content, until they can", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await foldersSynced(db.storage);
      const folders = () => askedIds(world.calls).filter((id) => ["keep", "code", "root0"].includes(id));
      const asked = () => fetchedIds(world.calls.filter((c) => c.url.pathname.endsWith("/export")));
      // Nothing is excluded yet: no folder is asked for.
      expect(folders()).toEqual([]);

      const doc = (id: string, extra: Json) => file(id, `Doc ${id}`, "application/vnd.google-apps.document", extra);
      const keep = world.files[0]!;
      const text = (id: string) => ({ [`${id}@text/plain`]: { bytes: `New body of ${id}`, type: "text/plain" } });
      Object.assign(world.content, text("a"), text("d"), text("f"), text("g"));
      // Google no longer describes `keep`; `a` changed under it, `d` is new under it.
      const changed = { modifiedTime: "2026-11-16T12:00:00.000Z" };
      world.files = [...world.files.slice(1).filter((f) => f.id !== "a"), doc("a", { ...changed, parents: ["keep"] }), doc("d", { parents: ["keep"] })];
      await changeDriveScope(e, account.id, ["code"], new Date(T0 + DAY));
      world.calls.length = 0;
      await run(db.storage, world, account.id, T0 + DAY + 60_000);
      expect(asked()).toEqual([]);
      // Both are held on the one answer.
      expect(folders().filter((id) => id === "keep")).toHaveLength(1);
      for (const id of ["a", "d"]) expect((await heldState(e, account.id, id))!.held_reason).toBe("folder_unread");
      expect(await live(e, "a")).toBe(1);
      expect(await bodyOf(e, "a")).toContain("Body of a");
      expect(await live(e, "d")).toBe(0);

      // The change feed: one file under the same folder, one whose own parents are malformed.
      const f = doc("f", { parents: ["keep"] });
      const g = doc("g", { parents: "?" });
      const change = (x: Json) => ({ changeType: "file", fileId: x.id, removed: false, file: x });
      world.changes[START] = { newStartPageToken: "t2", changes: [change(f), change(g)] };
      world.changes.t2 = { newStartPageToken: "t2", changes: [] };
      world.calls.length = 0;
      await run(db.storage, world, account.id, T0 + DAY + 120_000);
      expect(asked()).toEqual([]);
      for (const id of ["f", "g"]) expect((await heldState(e, account.id, id))!.held_reason).toBe("folder_unread");

      // Readable again: each is read by the retry of held items.
      world.files.push(keep, f, doc("g", { parents: ["keep"] }));
      expect((await run(db.storage, world, account.id, T0 + 3 * DAY)).status).toBe("success");
      for (const id of ["a", "d", "f", "g"]) {
        expect((await heldState(e, account.id, id))!.held_reason).toBeNull();
        expect(await bodyOf(e, id)).toContain(`New body of ${id}`);
      }
    } finally { await db.close(); }
  });

  // Value: protects=a file already in the brain counting as in scope only when its folders could be read; fails_when=
  // it is reported unchanged without its folders known, so its text may be sent to a model.
  it("holds an unchanged file whose folders cannot be read, keeps its page, and releases it once they can", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await foldersSynced(db.storage);
      const keep = world.files[0]!;
      world.files = world.files.slice(1);
      await changeDriveScope(e, account.id, ["code"], new Date(T0 + DAY));
      await run(db.storage, world, account.id, T0 + DAY + 60_000);
      expect(await heldState(e, account.id, "a")).toEqual({ held_reason: "folder_unread", scope_revision: null });
      expect(await live(e, "a")).toBe(1);
      world.files.push(keep);
      expect((await run(db.storage, world, account.id, T0 + 3 * DAY)).status).toBe("success");
      expect((await heldState(e, account.id, "a"))!.held_reason).toBeNull();
      expect(await bodyOf(e, "a")).toContain("Body of a");
    } finally { await db.close(); }
  });

  // Value: protects=a confirm releasing exactly the previewed holds; fails_when=a hold a sync added after the preview
  // is confirmed with them, or a stale preview releases anything.
  it("refuses a confirm once a later sync changed the previewed holds, and confirms a fresh preview exactly", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { world, account } = await foldersSynced(db.storage);
      await changeDriveScope(e, account.id, ["code"], new Date(T0 + DAY));
      expect((await run(db.storage, world, account.id, T0 + DAY + 60_000)).status).toBe("success");
      const preview = await scopeHeldPreview(e, account.id, 1);
      expect(preview.held).toBe(2);

      // `a` moves into the excluded folder; the next sync holds it after the preview was shown.
      world.changes[START] = {
        newStartPageToken: START,
        changes: [{ changeType: "file", fileId: "a", removed: false, file: { ...world.files[2]!, parents: ["code"] } }],
      };
      expect((await run(db.storage, world, account.id, T0 + 2 * DAY)).status).toBe("success");
      expect(await heldFor(e, account.id, 1)).toBe(3);

      // The previewed set changed: refused, whatever count is sent, and nothing changes.
      expect(await confirmScopeDeletes(e, account.id, 1, preview)).toBeNull();
      expect(await confirmScopeDeletes(e, account.id, 1, { ...preview, held: 3 })).toBeNull();
      for (const id of ["a", "b", "c"]) expect(await heldState(e, account.id, id)).toEqual({ held_reason: "mass_delete", scope_revision: 1 });

      // A fresh preview shows all three; its confirm releases exactly them.
      const again = await scopeHeldPreview(e, account.id, 1);
      expect(await confirmScopeDeletes(e, account.id, 1, again)).toBe(3);
      for (const id of ["a", "b", "c"]) expect((await heldState(e, account.id, id))!.held_reason).toBe("delete_confirmed");
    } finally { await db.close(); }
  });
});

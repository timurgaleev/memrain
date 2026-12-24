/**
 * C4: where a new source lands once the brain reads through collections.
 *
 * - The owner connecting an account into a source that sits in no collection
 *   chooses one (or keeps it private) before the provider redirect. The
 *   preview of who gains is shown first; the approval (expected revision, and a
 *   fresh step-up when it widens) rides on the connect state, and the callback
 *   places the source in the transaction that creates the account, only while
 *   the revision is unchanged. A pasted API key takes the same contract.
 * - Sources in no collection are listed (banner, doctor, source_unread alert)
 *   until placed or marked private; the place route previews, needs the
 *   revision and a step-up when it widens.
 * - Legacy mode: nothing of this applies.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { fakeProvider, testProvider } from "./helpers/connector-test-provider.ts";
import { FIREFLIES_KEY, ff, firefliesFetch } from "./helpers/fireflies-recorded.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { bindCredential, type MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { firefliesProvider } from "../src/core/connectors/fireflies.ts";
import { completeConnect, ConnectError, connectorCallbackUri, startConnect, type ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { ApiKeyConnectError, connectApiKey } from "../src/core/connectors/api-key-connect.ts";
import { CollectionError, placeSource } from "../src/core/collections.ts";
import { markSourcePrivate, unreadSources } from "../src/core/unread-sources.ts";
import { checkUnreadSources } from "../src/core/doctor-access.ts";
import { listNotifications, syncNotifications } from "../src/core/notifications/store.ts";
import { handleAdminConnectors, type AdminConnectorDeps } from "../src/http/admin-connectors.ts";
import { createAdminAuth } from "../src/http/admin.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { placeRegisteredSource } from "../src/commands/sources.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import type { Storage } from "../src/core/storage.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60_000);

const ORIGIN = "https://brain.example.test";
const kek = kekFromBytes(randomBytes(32));
const SESSION = "admin-session-id-aaaaaaaaaaaaaaaaaaaaaaaa";
const OPS: MemberActor = { actor: "ops", via: "cli" };
const ADMIN = { actor: "admin", via: "admin_api" } as const;
const ENV = {
  MEMRAIN_TEST_OAUTH_CLIENT_ID: "env-client-id", MEMRAIN_TEST_OAUTH_CLIENT_SECRET: "env-client-secret-value",
};
const REDIRECT = connectorCallbackUri(ORIGIN, "test");
const REVOKE_URL = "https://auth.provider.test/revoke";

function registry(): ProviderRegistry {
  const r = new ProviderRegistry();
  r.register(testProvider("test"));
  r.registerApiKey(firefliesProvider());
  return r;
}

const deps = (e: Engine, fetch: FetchFn): ConnectDeps => ({ engine: e, kek, providers: registry(), fetch, env: ENV });

async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "resolved";
  } catch (e) {
    if (e instanceof CollectionError || e instanceof ConnectError || e instanceof ApiKeyConnectError) return e.code;
    return `other: ${String(e)}`;
  }
}

const revision = async (e: Engine) => Number((await e.query<{ r: string }>(`SELECT revision::text AS r FROM access_state`)).rows[0]!.r);
const placedIn = async (e: Engine, id: string) =>
  (await e.query<{ c: string | null }>(`SELECT collection_id AS c FROM sources WHERE id = $1`, [id])).rows[0]!.c;
const count = async (e: Engine, table: string) => Number((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n);

async function token(e: Engine, name: string, member?: string): Promise<void> {
  await e.query(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb)`,
    [name, createHash("sha256").update(randomBytes(16)).digest("hex"), { source_id: "default" }],
  );
  if (member !== undefined) await bindCredential(e, member, { kind: "token", id: name }, OPS);
}

/**
 * Owner tom and member alice on a team brain; an open Personal and a
 * restricted Work collection; owner keys claude (all open + Work) and chatgpt
 * (all open); sources inbox (mailbox) and calls (meeting), in no collection.
 */
async function brain(e: Engine, model: "legacy" | "collections" = "collections"): Promise<void> {
  for (const [id, kind] of [["default", "other"], ["inbox", "mailbox"], ["calls", "meeting"], ["person-tom", "other"], ["person-alice", "other"]] as const) {
    await registerSource(e, { id, kind, pathPrefix: `/${id}` });
  }
  await seedMember(e, "tom", { personalSource: "person-tom" }, OPS);
  await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
  await setOwner(e, "tom");
  await token(e, "claude", "tom");
  await token(e, "chatgpt", "tom");
  if (model === "legacy") return;
  await e.query(`UPDATE access_state SET model = 'collections'`);
  await e.query(
    `INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ('personal', 'Personal', 'open', 'ops', 'migration'),
            ('work', 'Work', 'restricted', 'ops', 'migration')`,
  );
  await e.query(`UPDATE sources SET collection_id = 'personal' WHERE id = 'default'`);
  await e.query(
    `INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via)
     VALUES ('token', 'claude', 'all_open', 'ops', 'migration'), ('token', 'chatgpt', 'all_open', 'ops', 'migration')`,
  );
  await e.query(`INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ('work', 'token', 'claude', 'ops', 'migration')`);
}

const gainers = (diff: { gain: Array<{ kind: string; id: string; sources: string[] }> }) =>
  diff.gain.filter((g) => g.kind !== "member").map((g) => `${g.id}:${g.sources.join(",")}`);

async function begin(e: Engine, d: ConnectDeps, placement?: Parameters<typeof startConnect>[1]["placement"]) {
  const started = await startConnect(d, {
    provider: "test", sourceId: "inbox", services: ["mail"], principalRef: "admin:operator",
    session: { kind: "admin", id: SESSION }, redirectUri: REDIRECT, ...(placement === undefined ? {} : { placement }),
  });
  return new URL(started.authorizeUrl).searchParams.get("state")!;
}

const finish = (d: ConnectDeps, state: string) =>
  completeConnect(d, { provider: "test", state, code: "auth-code-1", session: { kind: "admin", id: SESSION } });

/** An engine whose transactions fail on the credential insert: a callback that dies after the placement was written. */
function crashingOnCredential(e: Engine): Engine {
  const wrap = (tx: Engine): Engine => ({
    ...tx,
    query: (async (sql: string, params?: unknown[]) => {
      if (/INSERT INTO connector_credentials/i.test(sql)) throw new Error("simulated crash");
      return tx.query(sql, params);
    }) as Engine["query"],
    transaction: (fn) => tx.transaction((inner) => fn(wrap(inner))),
  });
  return { ...e, query: e.query.bind(e), exec: e.exec.bind(e), transaction: (fn) => e.transaction((tx) => fn(wrap(tx))) } as Engine;
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`collections placement at connect (${name})`, () => {
  // Value: protects=F2/S2, an owner connect into an unplaced source cannot skip the choice, and the choice is bound
  // to the preview: the exact gaining credentials, the expected revision and a fresh step-up when it widens; the
  // callback places the source in the account's transaction; fails_when=a connect lands a source silently, a
  // widening placement skips the step-up or the revision, or the account and the placement are written apart.
  it("asks for a collection, binds the approval to the state and places in the callback", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await brain(e);
      const fake = fakeProvider();
      const d = deps(e, fake.fetch);
      expect(await failure(begin(e, d))).toBe("collection_required");
      expect(await count(e, "connector_oauth_states")).toBe(0);

      const preview = await placeSource(e, "inbox", "personal", { dryRun: true, who: ADMIN });
      expect(gainers(preview)).toEqual(["chatgpt:inbox", "claude:inbox"]);
      expect(await failure(begin(e, d, { collection: "personal" }))).toBe("revision_required");
      expect(await failure(begin(e, d, { collection: "personal", expectedRevision: preview.revision }))).toBe("reauth_required");
      expect(await failure(begin(e, d, { collection: "personal", expectedRevision: preview.revision - 1, stepUpFresh: true }))).toBe("revision_conflict");
      expect(await failure(begin(e, d, { collection: "nope", expectedRevision: preview.revision, stepUpFresh: true }))).toBe("not_found");
      expect(await count(e, "connector_oauth_states")).toBe(0);

      const state = await begin(e, d, { collection: "personal", expectedRevision: preview.revision, stepUpFresh: true });
      const row = (await e.query<Record<string, unknown>>(`SELECT place_collection_id, place_expected_revision::text AS rev, place_step_up FROM connector_oauth_states`)).rows[0]!;
      expect(row).toEqual({ place_collection_id: "personal", rev: String(preview.revision), place_step_up: true });
      expect(await placedIn(e, "inbox")).toBeNull();

      const done = await finish(d, state);
      expect(done.account.source_id).toBe("inbox");
      expect(await placedIn(e, "inbox")).toBe("personal");
      const audit = (await e.query<{ action: string; actor: string; via: string }>(
        `SELECT action, actor, via FROM collection_audit WHERE subject_source = 'inbox'`)).rows;
      expect(audit).toEqual([{ action: "place", actor: "admin", via: "admin_api" }]);
    } finally { await db.close(); }
  });

  // Value: protects=F2, a restricted collection reaches only its grantees, and the dry run that names them is the
  // one the approval is checked against; fails_when=the preview lists ChatGPT for Work, or the callback places
  // the source somewhere else than the state names.
  it("places into a restricted collection for its grantees only", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await brain(e);
      const d = deps(e, fakeProvider().fetch);
      const preview = await placeSource(e, "inbox", "work", { dryRun: true, who: ADMIN });
      expect(gainers(preview)).toEqual(["claude:inbox"]);
      await finish(d, await begin(e, d, { collection: "work", expectedRevision: preview.revision, stepUpFresh: true }));
      expect(await placedIn(e, "inbox")).toBe("work");
    } finally { await db.close(); }
  });

  // Value: protects=F2, access that changed between the preview and the callback stops the callback with nothing
  // written (no account, no placement) and the refused token revoked, so the owner previews again; fails_when=the
  // callback applies a placement whose reach nobody previewed.
  it("refuses the callback when access changed after the preview", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await brain(e);
      const fake = fakeProvider();
      const d = deps(e, fake.fetch);
      const preview = await placeSource(e, "inbox", "personal", { dryRun: true, who: ADMIN });
      const state = await begin(e, d, { collection: "personal", expectedRevision: preview.revision, stepUpFresh: true });
      await token(e, "late-key", "tom");
      await e.query(`INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ('token', 'late-key', 'all_open', 'ops', 'cli')`);
      expect(await revision(e)).toBeGreaterThan(preview.revision);
      expect(await failure(finish(d, state))).toBe("placement_changed");
      expect(await count(e, "connector_accounts")).toBe(0);
      expect(await count(e, "connector_credentials")).toBe(0);
      expect(await placedIn(e, "inbox")).toBeNull();
      expect(fake.calls.some((c) => c.url === REVOKE_URL)).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=F2 for "Keep private": the choice is bound to the callback, so an account never lands in a
  // source someone placed in a collection after the owner chose to keep it private; fails_when=the callback creates
  // the account and the new data reaches the readers of a collection the owner never chose.
  it("refuses the callback when a kept-private source was placed meanwhile", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await brain(e);
      const fake = fakeProvider();
      const d = deps(e, fake.fetch);
      const state = await begin(e, d, { collection: null });
      await placeSource(e, "inbox", "work", { dryRun: false, who: ADMIN, expectedRevision: await revision(e), stepUpFresh: true });
      expect(await failure(finish(d, state))).toBe("placement_changed");
      // A choice made before the source was placed is refused at start too, unless it names where it now sits.
      expect(await failure(begin(e, d, { collection: null }))).toBe("revision_conflict");
      expect(await failure(begin(e, d, { collection: "personal", expectedRevision: await revision(e), stepUpFresh: true }))).toBe("revision_conflict");
      expect(await failure(begin(e, d, { collection: "work", expectedRevision: await revision(e) }))).toBe("resolved");
      expect(await count(e, "connector_accounts")).toBe(0);
      expect(await placedIn(e, "inbox")).toBe("work");
      expect(fake.calls.some((c) => c.url === REVOKE_URL)).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=a callback that dies after the placement was written leaves neither the account nor the
  // placement; fails_when=the placement commits on its own and widens a read for a connect that never landed.
  it("leaves neither account nor placement when the callback crashes", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await brain(e);
      const audited = await count(e, "collection_audit");
      const preview = await placeSource(e, "inbox", "personal", { dryRun: true, who: ADMIN });
      const state = await begin(e, deps(e, fakeProvider().fetch), { collection: "personal", expectedRevision: preview.revision, stepUpFresh: true });
      const crashing = { ...deps(e, fakeProvider().fetch), engine: crashingOnCredential(e) };
      expect(await failure(finish(crashing, state))).toBe("other: Error: simulated crash");
      expect(await count(e, "connector_accounts")).toBe(0);
      expect(await placedIn(e, "inbox")).toBeNull();
      expect(await count(e, "collection_audit")).toBe(audited);
    } finally { await db.close(); }
  });

  // Value: protects=G2, "Keep private" leaves the source in no collection and the banner, the doctor and the
  // source_unread alert list it until it is placed or marked private; fails_when=an unplaced source with pages
  // goes unnoticed, or the alert stays open after the owner decided.
  it("keeps a source private on request and lists it until placed or marked", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await brain(e);
      const d = deps(e, fakeProvider().fetch);
      const state = await begin(e, d, { collection: null });
      // Keeping it private is recorded too: the callback checks the source is still in no collection.
      expect((await e.query(`SELECT place_collection_id, place_expected_revision IS NOT NULL AS bound FROM connector_oauth_states`)).rows)
        .toEqual([{ place_collection_id: null, bound: true }]);
      await finish(d, state);
      expect(await placedIn(e, "inbox")).toBeNull();
      const env = { MEMRAIN_ALERT_DISK_LOW: "0", MEMRAIN_ALERT_MIN_OPEN_MINUTES: "0", MEMRAIN_ALERT_SOURCE_UNREAD: "1" };
      // The kind's first run is its baseline (nothing pages for what was already there); the sources fill after it.
      await syncNotifications(e, { webhook: true, env });
      for (const s of ["inbox", "calls"]) await putPage(db.storage, { slug: `${s}/a`, markdown_body: "A page.", title: "a", source_id: s });

      expect(await unreadSources(e)).toEqual([
        { id: "calls", kind: "meeting", pages: 1, collection_id: null },
        { id: "inbox", kind: "mailbox", pages: 1, collection_id: null },
      ]);
      const doctor = await checkUnreadSources(e);
      expect(doctor.status).toBe("warn");
      expect(doctor.detail).toContain("2 source(s) sit in no collection");

      await syncNotifications(e, { webhook: true, env });
      const open_ = async () => (await listNotifications(e)).filter((n) => n.kind === "source_unread" && n.resolved_at === null).map((n) => n.ref).sort();
      expect(await open_()).toEqual(["calls", "inbox"]);

      const rev = await revision(e);
      await placeSource(e, "inbox", "personal", { dryRun: false, who: ADMIN, expectedRevision: rev, stepUpFresh: true });
      await markSourcePrivate(e, "calls");
      await syncNotifications(e, { webhook: true, env });
      expect(await open_()).toEqual([]);
      expect(await unreadSources(e)).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=G2, a placed source whose collection no live credential holds is still flagged with its
  // collection, so the banner can point at Collections, while a member's personal collection (read by the member's
  // own app, never granted on) is not; fails_when=a placed-but-unread source disappears, or every member without a
  // key raises a banner and an alert nobody can act on.
  it("flags a source in a collection no chat holds", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await brain(e);
      await e.query(`INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ('archive', 'Archive', 'restricted', 'ops', 'cli')`);
      await e.query(`UPDATE sources SET collection_id = 'archive' WHERE id = 'inbox'`);
      await putPage(db.storage, { slug: "inbox/a", markdown_body: "A page.", title: "a", source_id: "inbox" });
      await putPage(db.storage, { slug: "alice/a", markdown_body: "A page.", title: "a", source_id: "person-alice" });
      expect(await unreadSources(e)).toEqual([{ id: "inbox", kind: "mailbox", pages: 1, collection_id: "archive" }]);
    } finally { await db.close(); }
  });

  // Value: protects=F2 for a pasted API key: the same required choice (asked before the provider sees the key),
  // the same revision and step-up, and the placement in the account's own transaction; fails_when=a key connect
  // lands a source unplaced without a choice, or places it after access moved.
  it("takes the same contract for an API-key connect", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await brain(e);
      const user = ff("user");
      (user.body as { data: { user: { email: string } } }).data.user.email = "owner@example.test";
      const ffw = firefliesFetch({ user: () => user });
      const d = deps(e, ffw.fetch);
      const input = { provider: "fireflies", sourceId: "calls", apiKey: FIREFLIES_KEY, principalRef: "admin:operator" };
      expect(await failure(connectApiKey(d, input))).toBe("collection_required");
      expect(ffw.requests.length).toBe(0);

      const preview = await placeSource(e, "calls", "work", { dryRun: true, who: ADMIN });
      expect(gainers(preview)).toEqual(["claude:calls"]);
      expect(await failure(connectApiKey(d, { ...input, placement: { collection: "work", expectedRevision: preview.revision } }))).toBe("reauth_required");
      expect(await failure(connectApiKey(d, { ...input, placement: { collection: "personal", expectedRevision: preview.revision, stepUpFresh: true } }))).toBe("refused");
      await e.query(`INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ('later', 'Later', 'restricted', 'ops', 'cli')`);
      expect(await failure(connectApiKey(d, { ...input, placement: { collection: "work", expectedRevision: preview.revision, stepUpFresh: true } }))).toBe("revision_conflict");
      expect(await count(e, "connector_accounts")).toBe(0);
      expect(await placedIn(e, "calls")).toBeNull();

      const fresh = await placeSource(e, "calls", "work", { dryRun: true, who: ADMIN });
      const done = await connectApiKey(d, { ...input, placement: { collection: "work", expectedRevision: fresh.revision, stepUpFresh: true } });
      expect(done.account.source_id).toBe("calls");
      expect(await placedIn(e, "calls")).toBe("work");
    } finally { await db.close(); }
  });

  // Value: protects=`memrain sources register|add --collection`: a preview by default (nothing placed), --apply
  // places it at the revision that preview read; legacy refuses before anything is registered; fails_when=the CLI
  // places without --apply, or a legacy brain registers a source it then cannot place.
  it("places a source registered from the CLI only with --apply", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await brain(e);
      await registerSource(e, { id: "notes", kind: "vault", pathPrefix: "/notes" });
      const preview = await placeRegisteredSource(e, "notes", "personal", false);
      expect(preview).toMatchObject({ applied: false, collection: "personal" });
      expect(gainers(preview.diff)).toEqual(["chatgpt:notes", "claude:notes"]);
      expect(await placedIn(e, "notes")).toBeNull();
      const applied = await placeRegisteredSource(e, "notes", "personal", true);
      expect(applied.applied).toBe(true);
      expect(await placedIn(e, "notes")).toBe("personal");
    } finally { await db.close(); }
  });
});

describe("place route", () => {
  const BOOT = "boot-secret";

  async function harness(fresh: { value: boolean }) {
    const db = await storageEngines(undefined)[0]!.open();
    const auth = createAdminAuth({ bootstrapToken: BOOT });
    const login = await auth.handleAuthRoute(
      new Request("http://localhost:8080/admin/login", { method: "POST", body: JSON.stringify({ token: BOOT }) }),
      new URL("http://localhost:8080/admin/login"),
    );
    const cookie = (login!.headers.get("Set-Cookie") ?? "").split(";")[0]!;
    const call = async (path: string, body?: unknown, withCookie = true) => {
      const init: RequestInit = body === undefined ? {} : { method: "POST", body: JSON.stringify(body) };
      const r = new Request(`http://localhost:8080${path}`, { ...init, headers: withCookie ? { cookie, origin: "http://localhost:8080" } : {} });
      return (await handleAdminApi(r, new URL(r.url), { storage: db.storage, requireAdmin: auth.requireAdmin, sessionFresh: async () => fresh.value }))!;
    };
    return { db, e: db.storage.engine(), call };
  }

  // Value: protects=the place route: admin gates, the preview with the gaining credentials, expected_revision,
  // 409 on a moved revision, a fresh step-up when the placement widens; the banner listing in collections mode
  // carries the collections to choose from; fails_when=a stolen session widens a read, or a stale preview applies.
  it("previews, needs the revision and a step-up", async () => {
    const fresh = { value: false };
    const { db, e, call } = await harness(fresh);
    try {
      await brain(e);
      await putPage(db.storage, { slug: "inbox/a", markdown_body: "A page.", title: "a", source_id: "inbox" });
      expect((await call("/admin/api/sources/inbox/place", { collection_id: "personal", dry_run: true }, false)).status).toBe(401);

      const list = await (await call("/admin/api/sources/unread")).json() as Record<string, unknown>;
      expect(list).toMatchObject({
        model: "collections",
        sources: [{ id: "inbox", kind: "mailbox", pages: 1, collection_id: null }],
        collections: expect.arrayContaining([
          { id: "personal", display_name: "Personal", visibility: "open", personal_member_id: null },
          { id: "work", display_name: "Work", visibility: "restricted", personal_member_id: null },
        ]),
      });

      const dry = await call("/admin/api/sources/inbox/place", { collection_id: "personal", dry_run: true });
      expect(dry.status).toBe(200);
      const preview = (await dry.json() as { diff: { revision: number; gain: Array<{ kind: string; id: string; sources: string[] }> } }).diff;
      expect(gainers(preview)).toEqual(["chatgpt:inbox", "claude:inbox"]);
      expect((await call("/admin/api/sources/inbox/place", { collection_id: "personal" })).status).toBe(400);
      expect((await call("/admin/api/sources/inbox/place", { collection_id: "personal", expected_revision: preview.revision })).status).toBe(403);
      fresh.value = true;
      expect((await call("/admin/api/sources/inbox/place", { collection_id: "personal", expected_revision: preview.revision - 1 })).status).toBe(409);
      expect((await call("/admin/api/sources/nope/place", { collection_id: "personal", dry_run: true })).status).toBe(404);
      expect((await call("/admin/api/sources/inbox/place", { collection_id: 7, dry_run: true })).status).toBe(400);
      expect(await placedIn(e, "inbox")).toBeNull();
      const applied = await call("/admin/api/sources/inbox/place", { collection_id: "personal", expected_revision: preview.revision });
      expect(applied.status).toBe(200);
      expect(await placedIn(e, "inbox")).toBe("personal");
      expect((await (await call("/admin/api/sources/unread")).json() as { sources: unknown[] }).sources).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=the connect route's HTTP contract in collections mode: 400 collection_required, 403 without a
  // step-up for a widening placement, 409 on a moved revision; the connect form lists each source's collection
  // and the collections to choose from; fails_when=the dialog cannot tell a source is unplaced or the route
  // answers a missing choice with a redirect.
  it("maps the connect start's placement refusals", async () => {
    const fresh = { value: false };
    const db = await storageEngines(undefined)[0]!.open();
    try {
      const e = db.storage.engine();
      await brain(e);
      const d: AdminConnectorDeps = {
        storage: db.storage, publicUrl: ORIGIN, adminSessionId: () => SESSION, status: () => ({ enabled: true, kekId: kek.id, reason: null }),
        kek: () => kek, providers: registry(), fetch: fakeProvider().fetch, env: ENV, sessionFresh: async () => fresh.value,
      };
      const start = async (body: Record<string, unknown>) => {
        const req = new Request(`${ORIGIN}/admin/api/connectors/test/start`, {
          method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ source_id: "inbox", services: ["mail"], ...body }),
        });
        return (await handleAdminConnectors(req, new URL(req.url), d))!;
      };
      const listing = await (await handleAdminConnectors(new Request(`${ORIGIN}/admin/api/connectors`), new URL(`${ORIGIN}/admin/api/connectors`), d))!.json() as Record<string, unknown>;
      expect(listing.access_model).toBe("collections");
      expect((listing.sources as Array<Record<string, unknown>>).find((s) => s.id === "inbox")).toEqual({ id: "inbox", kind: "mailbox", collection_id: null, owner_only: false });
      expect((listing.collections as Array<{ id: string }>).map((c) => c.id)).toEqual(["personal", "work"]);

      const missing = await start({});
      expect(missing.status).toBe(400);
      expect(await missing.json()).toMatchObject({ error: "collection_required" });
      const rev = await revision(e);
      expect((await start({ collection_id: "personal", expected_revision: rev })).status).toBe(403);
      fresh.value = true;
      expect((await start({ collection_id: "personal", expected_revision: rev - 1 })).status).toBe(409);
      expect((await start({ collection_id: "personal", expected_revision: "x" })).status).toBe(400);
      const ok = await start({ collection_id: "personal", expected_revision: rev });
      expect(ok.status).toBe(200);
      expect((await start({ collection_id: null })).status).toBe(200);
    } finally { await db.close(); }
  });
});

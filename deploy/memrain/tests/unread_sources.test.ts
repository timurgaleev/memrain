/**
 * Sources no chat can read (core/unread-sources.ts): what counts as read, which
 * credentials are offered to open a source, the explicit grant through the
 * existing rescope paths, the admin routes, the doctor check and the
 * source_unread notification.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { bindCredential, disableMember, removeMember, type MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { InvalidTokenError, OAuthProvider } from "../src/core/oauth-provider.ts";
import { effectiveReadSourceIds } from "../src/core/auth-info.ts";
import { clientGrant, liveClientReadSources } from "../src/core/read-shared.ts";
import { collectionReads, withCollectionReads } from "../src/core/collection-access.ts";
import { memberAccess, memberRequired, throughMember } from "../src/core/members.ts";
import { collect, groupReads, readsAllOpen, readsExactly } from "./helpers/collections.ts";
import { countQueries } from "./helpers/query-count.ts";
import { credentialReadSets, markSourcePrivate, privateSources, unmarkSourcePrivate, unreadSources } from "../src/core/unread-sources.ts";
import { checkUnreadSources } from "../src/core/doctor-access.ts";
import { HEALTH_BASELINE_KEY, KIND_BASELINE_KEYS, listNotifications, syncNotifications } from "../src/core/notifications/store.ts";
import { notificationSentence } from "../src/core/notifications/messages.ts";
import { healthProblems } from "../src/core/notifications/health.ts";
import { createAdminAuth } from "../src/http/admin.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { seedGroup, seedGroupMember, seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const ids = (xs: Array<{ id: string }> | null) => {
  if (xs === null) throw new Error("readership unknown");
  return xs.map((x) => x.id);
};

async function page(storage: Storage, source: string, slug: string): Promise<void> {
  await putPage(storage, { slug, markdown_body: `A page in ${source}.`, title: slug, source_id: source });
}

/** A live token; `grant` undefined stores no source grant (reads the default source). */
async function token(e: Engine, name: string, grant?: string | string[]): Promise<string> {
  const r = await e.query<{ id: number | string }>(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb) RETURNING id`,
    [name, createHash("sha256").update(randomBytes(16)).digest("hex"), grant === undefined ? {} : { source_id: grant }],
  );
  return String(r.rows[0]!.id);
}

async function client(e: Engine, name: string, source: string, read: string[], mode: "client" | "enrollment" = "client"): Promise<string> {
  const p = new OAuthProvider({ engine: e });
  return (await p.registerClientManual(name, ["client_credentials"], "read write", [], source, read, undefined, undefined, mode)).clientId;
}

async function enrollment(e: Engine, clientId: string | null, source: string, used: boolean): Promise<string> {
  const id = `enr-${randomBytes(4).toString("hex")}`;
  await e.query(
    `INSERT INTO oauth_enrollments (id, code_hash, client_id, source_id, federated_read, expires_at, used_at)
     VALUES ($1, $2, $3, $4, ARRAY[$4], now() + interval '1 hour', $5)`,
    [id, randomBytes(16).toString("hex"), clientId, source, used ? new Date().toISOString() : null],
  );
  return id;
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`unread sources (${name})`, () => {
  // Value: protects=a token's read set taken as the verifier reads it, through the collections each is granted: two
  // sources, one, the default source, and a revoked token; fails_when=a source read by a live token is flagged, or
  // one read only by a revoked token or by nobody is not.
  it("reads a token's grant as the verifier does", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      for (const id of ["notes", "mail", "drive", "old"]) await registerSource(e, { id, kind: "other", pathPrefix: `${id}/` });
      for (const id of ["default", "notes", "mail", "drive", "old"]) await page(db.storage, id, `${id}/one`);
      expect(ids(await unreadSources(e))).toEqual(["default", "drive", "mail", "notes", "old"]);
      await token(e, "laptop", ["notes", "mail"]);
      await token(e, "phone", "drive");
      await token(e, "bare");
      await token(e, "gone", "old");
      for (const [name, reads] of [["laptop", ["notes", "mail"]], ["phone", ["drive"]], ["bare", ["default"]], ["gone", ["old"]]] as const) {
        await readsExactly(e, { kind: "token", id: name }, reads);
      }
      await e.query(`UPDATE access_tokens SET revoked_at = now() WHERE name = 'gone'`);
      expect(await unreadSources(e)).toEqual([{ id: "old", kind: "other", pages: 1, collection_id: "only-old" }]);
    } finally { await db.close(); }
  });

  // Value: protects=OAuth readership by grant mode: a live client-mode client reads its row's grant, a deleted one
  // reads nothing, an enrollment-mode client's row grants nothing and only a redeemed, unrevoked enrollment reads;
  // fails_when=a deleted client or an unused enrollment hides a source, or a redeemed enrollment does not count.
  it("reads OAuth clients by grant mode and enrollments only once redeemed", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      for (const id of ["chat", "gone", "team"]) await registerSource(e, { id, kind: "other", pathPrefix: `${id}/` });
      for (const id of ["chat", "gone", "team"]) await page(db.storage, id, `${id}/one`);
      await token(e, "laptop", "default");
      await readsExactly(e, { kind: "token", id: "laptop" }, ["default"]);
      const chat = await client(e, "ChatGPT", "chat", ["chat"]);
      await readsExactly(e, { kind: "client", id: chat }, ["chat"]);
      const dead = await client(e, "Old app", "gone", ["gone"]);
      await readsExactly(e, { kind: "client", id: dead }, ["gone"]);
      await e.query(`UPDATE oauth_clients SET deleted_at = now() WHERE client_id = $1`, [dead]);
      const shared = await client(e, "Team connector", "team", ["team"], "enrollment");
      // The team collection, granted to the client's redeemed enrollment (an enrollment-mode client's own row grants nothing).
      await collect(e, "only-team", ["team"], { visibility: "restricted" });
      expect(ids(await unreadSources(e))).toEqual(["gone", "team"]);
      const unused = await enrollment(e, shared, "team", false);
      await readsExactly(e, { kind: "enrollment", id: unused }, ["team"]).catch(() => {});
      expect(ids(await unreadSources(e))).toEqual(["gone", "team"]);
      const redeemed = await enrollment(e, shared, "team", true);
      await readsExactly(e, { kind: "enrollment", id: redeemed }, ["team"]);
      expect(ids(await unreadSources(e))).toEqual(["gone"]);
      await e.query(`UPDATE oauth_enrollments SET revoked_at = now()`);
      expect(ids(await unreadSources(e))).toEqual(["gone", "team"]);
    } finally { await db.close(); }
  });

  // Value: protects=what is never flagged: a source with no live page, the code corpus and a source marked
  // private; fails_when=an empty or deleted-only source, code, or an acknowledged source raises the warning.
  it("leaves out empty sources, code and sources marked private", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await token(e, "laptop", "default");
      await registerSource(e, { id: "empty", kind: "other", pathPrefix: "empty/" });
      await registerSource(e, { id: "repo", kind: "code", pathPrefix: "repo/" });
      await registerSource(e, { id: "diary", kind: "other", pathPrefix: "diary/" });
      await page(db.storage, "repo", "repo/main");
      await page(db.storage, "diary", "diary/today");
      await page(db.storage, "empty", "empty/gone");
      await e.query(`UPDATE pages SET deleted_at = now() WHERE source_id = 'empty'`);
      expect(ids(await unreadSources(e))).toEqual(["diary"]);
      const warn = await checkUnreadSources(e);
      expect(warn.status).toBe("warn");
      expect(warn.detail).toContain("diary (1 pages)");
      await markSourcePrivate(e, "diary");
      expect(await unreadSources(e)).toEqual([]);
      expect((await checkUnreadSources(e)).status).toBe("ok");
    } finally { await db.close(); }
  });

  // Value: protects=readership matching the verifier when every credential must name a member; fails_when=a client
  // the verifier refuses (bound to nobody) still hides an unread source.
  it("counts no unbound client as a reader when a member is required", async () => {
    const db = await open();
    const e = db.storage.engine();
    const saved = process.env.MEMRAIN_REQUIRE_MEMBER;
    try {
      await registerSource(e, { id: "drive", kind: "other", pathPrefix: "drive/" });
      await page(db.storage, "drive", "drive/a");
      const chat = await client(e, "ChatGPT", "drive", ["drive"]);
      await readsExactly(e, { kind: "client", id: chat }, ["drive"]);
      expect(await unreadSources(e)).toEqual([]);
      process.env.MEMRAIN_REQUIRE_MEMBER = "1";
      expect(ids(await unreadSources(e))).toEqual(["drive"]);
    } finally {
      if (saved === undefined) delete process.env.MEMRAIN_REQUIRE_MEMBER;
      else process.env.MEMRAIN_REQUIRE_MEMBER = saved;
      await db.close();
    }
  });

  // Value: protects=a private mark that is listed and can be taken back; fails_when=an acknowledged source vanishes
  // for good, or undoing it leaves the warning off.
  it("lists sources marked private and undoes the mark", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "diary", kind: "other", pathPrefix: "diary/" });
      await page(db.storage, "diary", "diary/a");
      await markSourcePrivate(e, "diary");
      expect(await privateSources(e)).toEqual([{ id: "diary", kind: "other" }]);
      expect(await unreadSources(e)).toEqual([]);
      expect(await unmarkSourcePrivate(e, "diary")).toBe(true);
      expect(await unmarkSourcePrivate(e, "diary")).toBe(false);
      expect(await privateSources(e)).toEqual([]);
      expect(ids(await unreadSources(e))).toEqual(["diary"]);
    } finally { await db.close(); }
  });

  // Value: protects=the batched readership deciding exactly what the verifier decides for every credential (tokens
  // through resolvePrincipal, clients and enrollments through liveClientReadSources), with members, groups and their
  // collections, a disabled member and a required member binding in play, in a fixed number of statements;
  // fails_when=the batch drifts from the verifier, or goes back to a query per credential.
  it("reads every credential's grant in one batch, exactly as the verifier does", async () => {
    const db = await open();
    const e = db.storage.engine();
    const saved = process.env.MEMRAIN_REQUIRE_MEMBER;
    try {
      for (const id of ["notes", "drive", "team", "person-alice", "person-bob", "person-carol"]) {
        await registerSource(e, { id, kind: "other", pathPrefix: `/${id}` });
      }
      await seedMember(e, "owner", {}, OPS);
      await setOwner(e, "owner");
      await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
      await seedMember(e, "bob", { personalSource: "person-bob" }, OPS);
      await seedMember(e, "carol", { personalSource: "person-carol" }, OPS);
      await seedGroup(e, "sales");
      await seedGroupMember(e, "sales", "bob");
      await groupReads(e, "sales", ["team"]);
      await token(e, "array", ["notes", "drive"]);
      await token(e, "scalar", "drive");
      await token(e, "bare");
      await token(e, "gone", "notes");
      await e.query(`UPDATE access_tokens SET revoked_at = now() WHERE name = 'gone'`);
      await token(e, "owner-key", "default");
      await bindCredential(e, "owner", { kind: "token", id: "owner-key" }, OPS);
      const bobKey = await token(e, "bob-key", "person-bob");
      await bindCredential(e, "bob", { kind: "token", id: "bob-key" }, OPS);
      await readsExactly(e, { kind: "token", id: "bob-key" }, ["person-bob", "team"]);
      await token(e, "carol-key", "person-carol");
      await bindCredential(e, "carol", { kind: "token", id: "carol-key" }, OPS);
      const unbound = await client(e, "ChatGPT", "notes", ["notes"]);
      const shared = await client(e, "Shared app", "default", ["default"]);
      await readsAllOpen(e, { kind: "client", id: shared });
      const bobApp = await client(e, "Bob app", "person-bob", ["person-bob"]);
      await bindCredential(e, "bob", { kind: "client", id: bobApp }, OPS);
      const team = await client(e, "Team connector", "team", ["team"], "enrollment");
      await enrollment(e, team, "team", true);
      await e.query(`UPDATE oauth_enrollments SET member_id = 'bob'`);
      await enrollment(e, null, "drive", true);
      // Neither of these reads: one was revoked after it was redeemed, the other was never redeemed.
      await enrollment(e, team, "person-carol", true);
      await e.query(`UPDATE oauth_enrollments SET revoked_at = now() WHERE source_id = 'person-carol'`);
      await enrollment(e, team, "notes", false);
      // Some credentials read through collections: an open one, and grants on restricted ones.
      await collect(e, "personal", ["notes"]);
      await readsExactly(e, { kind: "token", id: "array" }, ["notes", "drive"]);
      await readsAllOpen(e, { kind: "token", id: "owner-key" });
      await readsExactly(e, { kind: "client", id: unbound }, ["notes"]);
      // alice leaves (kept, read by nobody); carol is switched off.
      await disableMember(e, "alice", OPS);
      await removeMember(e, "alice", OPS);
      await disableMember(e, "carol", OPS);

      const provider = new OAuthProvider({ engine: e });
      const oneByOne = async () => {
        const out: Array<{ kind: string; id: string; reads: string[] | undefined }> = [];
        for (const t of (await e.query<{ id: string }>(`SELECT id::text AS id FROM access_tokens WHERE revoked_at IS NULL ORDER BY id`)).rows) {
          try {
            out.push({ kind: "token", id: t.id, reads: effectiveReadSourceIds(await provider.resolvePrincipal({ kind: "pat", id: t.id })) });
          } catch (err) {
            if (!(err instanceof InvalidTokenError)) throw err;
          }
        }
        for (const c of (await e.query<{ client_id: string; source_id: string | null; federated_read: string[] | null }>(
          `SELECT client_id, source_id, federated_read FROM oauth_clients WHERE deleted_at IS NULL AND tenant_mode = 'client' ORDER BY client_id`)).rows) {
          const reads = await liveClientReadSources(e, c);
          if (reads !== null) out.push({ kind: "client", id: c.client_id, reads });
        }
        // A live enrollment: redeemed, not revoked, under a live enrollment-mode client.
        for (const en of (await e.query<{ id: string; client_id: string | null; source_id: string; federated_read: string[] | null; member_id: string | null }>(
          `SELECT e.id, e.client_id, e.source_id, e.federated_read, e.member_id FROM oauth_enrollments e
            WHERE e.revoked_at IS NULL AND e.used_at IS NOT NULL
              AND EXISTS (SELECT 1 FROM oauth_clients c WHERE c.deleted_at IS NULL AND c.tenant_mode = 'enrollment'
                                                          AND (e.client_id IS NULL OR c.client_id = e.client_id))
            ORDER BY e.id`)).rows) {
          // As the verifier reads a token of this enrollment's grant (oauth-provider.ts throughCollections): the
          // enrollment's own collections, for its member (else its client's), after the member refusals.
          const clientMember = en.client_id === null ? null
            : (await e.query<{ member_id: string | null }>(`SELECT member_id FROM oauth_clients WHERE client_id = $1`, [en.client_id])).rows[0]?.member_id ?? null;
          const access = await memberAccess(e, [en.member_id, clientMember]);
          if ("refused" in throughMember({ sourceId: en.source_id }, access, memberRequired())) continue;
          const revision = Number((await e.query<{ r: string }>(`SELECT revision::text AS r FROM access_state`)).rows[0]!.r);
          const reads = await collectionReads(e, { kind: "enrollment", id: en.id, member: access?.memberId ?? null }, revision);
          out.push({ kind: "enrollment", id: en.id, reads: effectiveReadSourceIds(withCollectionReads(clientGrant(en), reads)) });
        }
        return out;
      };
      const sorted = (xs: Array<{ kind: string; id: string; reads: string[] | undefined }>) =>
        xs.map((x) => ({ kind: x.kind, id: x.id, reads: x.reads === undefined ? undefined : [...x.reads].sort() })).sort((a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`));

      const batch = await countQueries(e, () => credentialReadSets(e));
      expect(sorted(batch.result!)).toEqual(sorted(await oneByOne()));
      // carol's key is refused (disabled member) and the revoked key is not live; the rest are read.
      expect(batch.result!.filter((c) => c.kind === "token")).toHaveLength(5);
      expect(batch.result!.find((c) => c.id === bobKey)?.reads).toContain("team");
      expect(batch.result!.find((c) => c.id === bobKey)?.member).toBe("bob");
      expect(batch.result!.find((c) => c.id === unbound)?.member).toBeNull();
      expect(batch.result!.filter((c) => c.kind === "enrollment")).toHaveLength(2);
      expect(batch.count).toBe(2);

      process.env.MEMRAIN_REQUIRE_MEMBER = "1";
      const required = await credentialReadSets(e);
      expect(sorted(required!)).toEqual(sorted(await oneByOne()));
      expect(required!.some((c) => c.id === unbound)).toBe(false);
    } finally {
      if (saved === undefined) delete process.env.MEMRAIN_REQUIRE_MEMBER;
      else process.env.MEMRAIN_REQUIRE_MEMBER = saved;
      await db.close();
    }
  });

  // Value: protects=an owner-only and a call transcript source no credential reads stay flagged, and an archived
  // source is never flagged; fails_when=an owner-only or transcript source is hidden, or an archived one raises a warning.
  it("flags unread owner-only and transcript sources, and never an archived one", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "notes", kind: "other", pathPrefix: "/notes" });
      await registerSource(e, { id: "secret", kind: "other", pathPrefix: "/secret" });
      await registerSource(e, { id: "calls", kind: "transcript", pathPrefix: "/calls" });
      await registerSource(e, { id: "old", kind: "other", pathPrefix: "/old" });
      for (const id of ["notes", "secret", "calls", "old"]) await page(db.storage, id, `${id}/a`);
      await e.query(`UPDATE sources SET owner_only = true WHERE id = 'secret'`);
      await e.query(`UPDATE sources SET archived = true WHERE id = 'old'`);
      await token(e, "laptop", "default");
      expect(ids(await unreadSources(e))).toEqual(["calls", "notes", "secret"]);
    } finally { await db.close(); }
  });

  // Value: protects=the readership degrading exactly as the verifier does on a schema missing the columns it falls
  // back on, and answering "unknown" (no warning, no alert) on one it cannot read; fails_when=a missing column throws
  // out of the health check, or the batch reads a token differently from resolvePrincipal on an older schema.
  it("falls back like the verifier on missing columns, and answers unknown on an unreadable schema", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "drive", kind: "other", pathPrefix: "/drive" });
      await page(db.storage, "drive", "drive/a");
      const laptop = await token(e, "laptop", ["default", "drive"]);
      await readsExactly(e, { kind: "token", id: "laptop" }, ["default", "drive"]);
      await e.query(`ALTER TABLE access_tokens DROP COLUMN tool_surface CASCADE`);
      await e.query(`ALTER TABLE access_tokens DROP COLUMN min_trust CASCADE`);
      const expected = effectiveReadSourceIds(await new OAuthProvider({ engine: e }).resolvePrincipal({ kind: "pat", id: laptop }));
      expect((await credentialReadSets(e))?.find((c) => c.id === laptop)?.reads).toEqual(expected);
      expect(await unreadSources(e)).toEqual([]);

      await e.query(`ALTER TABLE oauth_enrollments DROP COLUMN used_at CASCADE`);
      expect(await unreadSources(e)).toBeNull();
      expect(await credentialReadSets(e)).toBeNull();
      const check = await checkUnreadSources(e);
      expect(check.status).toBe("warn");
      expect(check.detail).toStartWith("unknown:");
      const env = { MEMRAIN_ALERT_DISK_LOW: "0", MEMRAIN_ALERT_MIN_OPEN_MINUTES: "0", MEMRAIN_ALERT_SOURCE_UNREAD: "1" };
      expect((await healthProblems(e, { env })).filter((p) => p.kind === "source_unread")).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=source_unread opening once per source, baseline on its own first run even on a brain whose
  // other health checks ran long ago, and resolving once the source is readable or marked private;
  // fails_when=the upgrade pages for sources already unread, a source opens twice, or it never clears.
  it("raises source_unread once per source, baselines its first run and resolves it", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const env = { MEMRAIN_ALERT_DISK_LOW: "0", MEMRAIN_ALERT_MIN_OPEN_MINUTES: "0", MEMRAIN_ALERT_SOURCE_UNREAD: "1" };
      await e.query(`INSERT INTO config (key, value) VALUES ($1, 'earlier')`, [HEALTH_BASELINE_KEY]);
      for (const id of ["drive", "mail", "late"]) await registerSource(e, { id, kind: "other", pathPrefix: `${id}/` });
      await token(e, "laptop", "default");
      await page(db.storage, "drive", "drive/a");
      await page(db.storage, "mail", "mail/a");
      const deliveries = async () => (await e.query<{ ref: string; state: string; error: string | null }>(
        `SELECT n.ref, d.state, d.error FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id
          JOIN notification_channels c ON c.id = d.channel_id AND c.type = 'webhook' ORDER BY n.ref`)).rows;
      const open_ = async () => (await listNotifications(e)).filter((n) => n.kind === "source_unread" && n.resolved_at === null).map((n) => n.ref).sort();

      expect((await syncNotifications(e, { webhook: true, env })).opened).toBe(2);
      expect(await open_()).toEqual(["drive", "mail"]);
      expect(await deliveries()).toEqual([
        { ref: "drive", state: "cancelled", error: "baseline" },
        { ref: "mail", state: "cancelled", error: "baseline" },
      ]);
      expect((await e.query(`SELECT 1 FROM config WHERE key = $1`, [KIND_BASELINE_KEYS.source_unread])).rows.length).toBe(1);
      expect((await syncNotifications(e, { webhook: true, env })).opened).toBe(0);

      // Found after the first run: sent.
      await page(db.storage, "late", "late/a");
      expect((await syncNotifications(e, { webhook: true, env })).opened).toBe(1);
      expect((await deliveries()).find((d) => d.ref === "late")).toEqual({ ref: "late", state: "pending", error: null });
      expect(await notificationSentence(e, { kind: "source_unread", ref: "late" }, "alert")).toBe("No chat can read source late");

      await readsExactly(e, { kind: "token", id: "laptop" }, ["drive"]);
      await markSourcePrivate(e, "mail");
      expect((await syncNotifications(e, { webhook: true, env })).resolved).toBe(2);
      expect(await open_()).toEqual(["late"]);
      expect((await syncNotifications(e, { webhook: true, env: { ...env, MEMRAIN_ALERT_SOURCE_UNREAD: "0" } })).resolved).toBe(1);
    } finally { await db.close(); }
  });
});

describe("unread sources admin routes", () => {
  const BOOT = "boot-secret";
  async function harness(sessionFresh?: () => Promise<boolean>) {
    const db = await storageEngines(undefined)[0]!.open();
    const auth = createAdminAuth({ bootstrapToken: BOOT });
    const login = await auth.handleAuthRoute(
      new Request("http://localhost:8080/admin/login", { method: "POST", body: JSON.stringify({ token: BOOT }) }),
      new URL("http://localhost:8080/admin/login"),
    );
    const cookie = (login!.headers.get("Set-Cookie") ?? "").split(";")[0]!;
    const call = async (path: string, body?: unknown, withCookie = true, method = "POST") => {
      const init: RequestInit = body === undefined ? (method === "DELETE" ? { method } : {}) : { method, body: JSON.stringify(body) };
      const r = new Request(`http://localhost:8080${path}`, { ...init, headers: withCookie ? { cookie, origin: "http://localhost:8080" } : {} });
      return (await handleAdminApi(r, new URL(r.url), {
        storage: db.storage, requireAdmin: auth.requireAdmin, signGrantPlan: auth.signGrantPlan,
        sessionFresh: sessionFresh ?? auth.sessionFresh,
      }))!;
    };
    return { db, e: db.storage.engine(), call };
  }

  // Value: protects=the routes behind the admin session and same-origin gates: the listing names each unread source and
  // the collections it could go into, the old per-credential grant is refused (collections decide reads), placing a
  // source takes it off the list, and the private mark works; fails_when=a route answers without a session, the old
  // grant still widens a credential, or a placed source stays listed.
  it("lists unread sources with the collections to place them in, and marks private, behind the admin gates", async () => {
    const { db, e, call } = await harness();
    try {
      await registerSource(e, { id: "drive", kind: "other", pathPrefix: "drive/" });
      await registerSource(e, { id: "diary", kind: "other", pathPrefix: "diary/" });
      await page(db.storage, "drive", "drive/a");
      await page(db.storage, "diary", "diary/a");
      const laptop = await token(e, "laptop", "default");
      await collect(e, "personal", []);
      await readsAllOpen(e, { kind: "token", id: "laptop" });

      expect((await call("/admin/api/sources/unread", undefined, false)).status).toBe(401);
      expect((await call("/admin/api/sources/drive/grant", { credentials: [{ kind: "token", id: laptop }] }, false)).status).toBe(401);
      const list = await (await call("/admin/api/sources/unread")).json() as { model: string; sources: Array<{ id: string; collection_id: string | null }>; collections: Array<{ id: string }> };
      expect(list.model).toBe("collections");
      expect(list.sources.map((s) => [s.id, s.collection_id])).toEqual([["diary", null], ["drive", null]]);
      expect(list.collections.map((c) => c.id)).toContain("personal");

      // The old per-credential grant changes nothing any more: collections decide what a credential reads.
      const grant = await call("/admin/api/sources/drive/grant", { credentials: [{ kind: "token", id: laptop }], dry_run: true });
      expect(grant.status).toBe(409);
      expect(ids(await unreadSources(e))).toEqual(["diary", "drive"]);
      await collect(e, "personal", ["drive"]);
      expect(ids(await unreadSources(e))).toEqual(["diary"]);

      expect((await call("/admin/api/sources/diary/private-ok", {})).status).toBe(200);
      expect((await (await call("/admin/api/sources/unread")).json() as { private: unknown }).private).toEqual([{ id: "diary", kind: "other" }]);
      expect((await call("/admin/api/sources/diary/private-ok", undefined, false, "DELETE")).status).toBe(401);
      expect((await call("/admin/api/sources/diary/private-ok", undefined, true, "DELETE")).status).toBe(200);
      expect((await call("/admin/api/sources/diary/private-ok", undefined, true, "DELETE")).status).toBe(404);
      expect(ids((await (await call("/admin/api/sources/unread")).json() as { sources: Array<{ id: string }> }).sources)).toEqual(["diary"]);
    } finally { await db.close(); }
  });
});

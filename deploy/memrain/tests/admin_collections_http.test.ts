/**
 * The admin Collections routes (src/http/admin-collections.ts): the overview,
 * the who-can-read drawer, and every change behind the writers' contract
 * (preview, expected_revision, 409 on a moved revision, a fresh step-up when
 * anyone gains, an audit row).
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { bindCredential, type MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { createAdminAuth } from "../src/http/admin.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { groupReads } from "./helpers/collections.ts";
import { seedGroup, seedGroupMember, seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const HOST = "http://localhost:8080";
const CLAUDE = ["claude-code-mac", "claude-code-second", "claude-web"];

async function token(e: Engine, name: string, member?: string): Promise<void> {
  await e.query(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb)`,
    [name, createHash("sha256").update(randomBytes(16)).digest("hex"), { source_id: "default" }],
  );
  if (member !== undefined) await bindCredential(e, member, { kind: "token", id: name }, OPS);
}

/**
 * Owner tom and member alice (in group team); an open Personal (default) and a
 * restricted Work (work-sharepoint); three Claude keys read all open + Work,
 * chatgpt all open only; inbox sits in no collection.
 */
async function brain(e: Engine, model: "legacy" | "collections" = "collections"): Promise<void> {
  for (const [id, kind] of [["default", "other"], ["work-sharepoint", "drive"], ["inbox", "mailbox"], ["person-tom", "other"], ["person-alice", "other"]] as const) {
    await registerSource(e, { id, kind, pathPrefix: `/${id}` });
  }
  await seedMember(e, "tom", { personalSource: "person-tom" }, OPS);
  await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
  await setOwner(e, "tom");
  await seedGroup(e, "team");
  await seedGroupMember(e, "team", "alice");
  for (const name of [...CLAUDE, "chatgpt"]) await token(e, name, "tom");
  if (model === "legacy") return;
  await e.query(`UPDATE access_state SET model = 'collections'`);
  await e.query(
    `INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ('personal', 'Personal', 'open', 'ops', 'migration'),
            ('work', 'Work', 'restricted', 'ops', 'migration')`,
  );
  await e.query(`UPDATE sources SET collection_id = 'personal' WHERE id = 'default'`);
  await e.query(`UPDATE sources SET collection_id = 'work' WHERE id = 'work-sharepoint'`);
  for (const name of [...CLAUDE, "chatgpt"]) {
    await e.query(`INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ('token', $1, 'all_open', 'ops', 'migration')`, [name]);
  }
  for (const name of CLAUDE) {
    await e.query(`INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ('work', 'token', $1, 'ops', 'migration')`, [name]);
  }
}

type Ref = { kind: string; id: string; member: string | null; sources: string[] };
type Diff = { revision: number; known: boolean; widens?: true; gain: Ref[]; lose: Ref[] };
const gainers = (d: Diff) => d.gain.map((g) => `${g.kind}:${g.id}:${g.sources.join(",")}`);
const audits = async (e: Engine) => Number((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM collection_audit`)).rows[0]!.n);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`admin collections routes (${name})`, () => {
  const BOOT = "boot-secret";

  async function harness(fresh: { value: boolean }, publicBearer = false) {
    const db = await open();
    const auth = createAdminAuth({ bootstrapToken: BOOT });
    const login = await auth.handleAuthRoute(
      new Request(`${HOST}/admin/login`, { method: "POST", body: JSON.stringify({ token: BOOT }) }),
      new URL(`${HOST}/admin/login`),
    );
    const cookie = (login!.headers.get("Set-Cookie") ?? "").split(";")[0]!;
    const call = async (path: string, body?: unknown, headers: Record<string, string> = { cookie, origin: HOST }) => {
      const init: RequestInit = body === undefined ? {} : { method: "POST", body: JSON.stringify(body) };
      const r = new Request(`${HOST}${path}`, { ...init, headers });
      return (await handleAdminApi(r, new URL(r.url), { storage: db.storage, requireAdmin: auth.requireAdmin, publicBearer, sessionFresh: async () => fresh.value }))!;
    };
    return { db, e: db.storage.engine(), call };
  }

  /** Each change: a dry run, then 400 without the revision, 403 without a step-up when it widens, 409 on a moved one, then 200. */
  async function widening(call: Awaited<ReturnType<typeof harness>>["call"], fresh: { value: boolean }, path: string, body: Record<string, unknown>): Promise<Diff> {
    fresh.value = false;
    const dry = await call(path, { ...body, dry_run: true });
    expect(dry.status).toBe(200);
    const preview = (await dry.json() as { diff: Diff }).diff;
    expect(preview.known).toBe(true);
    expect(preview.gain.length).toBeGreaterThan(0);
    const noRevision = await call(path, body);
    expect(noRevision.status).toBe(400);
    expect((await noRevision.json() as { error: string }).error).toBe("revision_required");
    const noStepUp = await call(path, { ...body, expected_revision: preview.revision });
    expect(noStepUp.status).toBe(403);
    expect((await noStepUp.json() as { error: string }).error).toBe("reauth_required");
    fresh.value = true;
    const moved = await call(path, { ...body, expected_revision: preview.revision - 1 });
    expect(moved.status).toBe(409);
    expect((await moved.json() as { error: string }).error).toBe("revision_conflict");
    const applied = await call(path, { ...body, expected_revision: preview.revision });
    expect(applied.status).toBe(200);
    fresh.value = false;
    return preview;
  }

  // Value: protects=who-can-read: a restricted collection's readers are exactly the credentials granted it (ChatGPT, all
  // open only, is not one), and an unplaced source is a known "nobody", never unknown; fails_when=the drawer lists a chat
  // that cannot read the source, hides one that can, or reports an unplaced source as unknown.
  it("who-can-read lists the three Claude keys for a Work source, nobody for an unplaced one", async () => {
    const fresh = { value: false };
    const { db, e, call } = await harness(fresh);
    try {
      await brain(e);
      const work = await (await call("/admin/api/sources/work-sharepoint/who-can-read")).json() as {
        known: boolean; collection: string; credentials: Array<{ id: string; via: string; name: string }>; members: Array<{ id: string; via: string; groups: string[] }>;
      };
      expect(work.known).toBe(true);
      expect(work.collection).toBe("work");
      expect(work.credentials.map((c) => `${c.id}:${c.via}`)).toEqual(CLAUDE.map((c) => `${c}:grant`));
      expect(work.members).toEqual([{ id: "tom", via: "owner", groups: [] }]);
      const personal = await (await call("/admin/api/sources/default/who-can-read")).json() as { credentials: Array<{ id: string; via: string }> };
      expect(personal.credentials.map((c) => `${c.id}:${c.via}`)).toEqual([...CLAUDE, "chatgpt"].sort().map((c) => `${c}:open`));
      const inbox = await (await call("/admin/api/sources/inbox/who-can-read")).json();
      expect(inbox).toMatchObject({ known: true, collection: null, members: [], credentials: [], unscoped: [] });
      // A key whose grant names no source is outside collections: listed, so "nobody" never hides it.
      await e.query(`INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ('cli', $1, ARRAY['read'], '{}'::jsonb)`, ["c".repeat(64)]);
      expect(await (await call("/admin/api/sources/inbox/who-can-read")).json()).toMatchObject({ credentials: [], unscoped: ["cli"] });
      expect((await call("/admin/api/sources/nope/who-can-read")).status).toBe(404);
      // The owner's own app reads the owner's personal source even while it sits in no collection.
      expect(await (await call("/admin/api/sources/person-tom/who-can-read")).json()).toMatchObject({
        collection: null, members: [{ id: "tom", via: "owner", groups: [] }], credentials: [],
      });
      // One token name on two holders: each row reads with its own holder, so both are listed.
      await token(e, "shared-name", "alice");
      await e.query(`INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ('shared-name', $1, ARRAY['read'], $2::jsonb)`,
        ["d".repeat(64), { source_id: "default" }]);
      await e.query(`INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ('token', 'shared-name', 'all_open', 'ops', 'migration')`);
      const shared = await (await call("/admin/api/sources/default/who-can-read")).json() as { credentials: Array<{ id: string; member: string | null }> };
      expect(shared.credentials.filter((c) => c.id === "shared-name")).toEqual([expect.objectContaining({ member: null })]);
      const view = await (await call("/admin/api/collections")).json() as { credentials: Array<{ id: string; member: string | null; ceiling: string[] }> };
      expect(view.credentials.filter((c) => c.id === "shared-name").map((c) => `${c.member}:${c.ceiling.join(",")}`).sort()).toEqual(["alice:personal-alice", "null:personal,work"]);
      // A change to that name reaches both holders, and its preview names the one that loses a read.
      const narrowShared = (await (await call("/admin/api/credentials/token/shared-name/mode", { mode: "selected", dry_run: true })).json() as { diff: Diff }).diff;
      expect(narrowShared.lose.map((l) => `${l.id}:${l.member}:${l.sources.join(",")}`)).toEqual(["shared-name:null:default"]);
    } finally { await db.close(); }
  });

  // Value: protects=the overview the Collections page and the credential page draw from: each collection's sources, groups
  // and reading chats, each credential's mode, grants, ceiling and per-collection reads, with the revision to apply at;
  // fails_when=the matrix shows a read that does not exist or misses one, or a member credential's ceiling leaks Work.
  it("the overview names each collection's readers and each credential's mode, grants and ceiling", async () => {
    const fresh = { value: false };
    const { db, e, call } = await harness(fresh);
    try {
      await brain(e);
      await token(e, "alice-claude", "alice");
      await e.query(`INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ('token', 'alice-claude', 'selected', 'ops', 'migration')`);
      const view = await (await call("/admin/api/collections")).json() as {
        model: string; revision: number; known: boolean;
        collections: Array<{ id: string; visibility: string; sources: Array<{ id: string }>; groups: string[]; readers: Array<{ id: string; via: string }> }>;
        credentials: Array<{ id: string; member: string | null; mode: string | null; grants: string[]; ceiling: string[]; reads: Array<{ collection: string; via: string }> }>;
        members: Array<{ id: string }>;
      };
      expect(view).toMatchObject({ model: "collections", known: true });
      expect(view.revision).toBeGreaterThan(0);
      const work = view.collections.find((c) => c.id === "work")!;
      expect(work.sources.map((s) => s.id)).toEqual(["work-sharepoint"]);
      expect(work.readers.map((r) => r.id)).toEqual(CLAUDE);
      expect(view.collections.find((c) => c.id === "personal")!.readers.map((r) => `${r.id}:${r.via}`)).toEqual(
        ["chatgpt", ...CLAUDE].map((c) => `${c}:open`),
      );
      const chatgpt = view.credentials.find((c) => c.id === "chatgpt")!;
      expect(chatgpt).toMatchObject({ member: "tom", mode: "all_open", grants: [], reads: [{ collection: "personal", via: "open" }] });
      // The owner reaches every collection but another member's personal one (its own, empty here, included).
      expect(chatgpt.ceiling).toEqual(["personal", "personal-tom", "work"]);
      const alice = view.credentials.find((c) => c.id === "alice-claude")!;
      expect(alice).toMatchObject({ member: "alice", mode: "selected", grants: [], ceiling: ["personal-alice"], reads: [] });
      expect(view.members.map((m) => m.id)).toEqual(["alice", "tom"]);
    } finally { await db.close(); }
  });

  // Value: protects=the "who can read it" sentence for keys whose grant names no source; fails_when=the panel says "only"
  // while such a key reads the source, or names one the read path refuses; why_new=no other test asks who they are.
  it("the overview names, source by source, the keys without limits that really read it", async () => {
    const { db, e, call } = await harness({ value: false }, true);
    try {
      type View = { owner_reads_members: boolean; sources: Array<{ id: string; also: Array<{ id: string }> }> };
      const also = async (): Promise<Record<string, unknown>> => {
        const v = await (await call("/admin/api/collections")).json() as View;
        return { too: v.owner_reads_members, ...Object.fromEntries(v.sources.map((s) => [s.id, s.also.map((x) => x.id)])) };
      };
      await registerSource(e, { id: "me-mail", kind: "mailbox", pathPrefix: "/me-mail" });
      await registerSource(e, { id: "person-ora", kind: "other", pathPrefix: "/person-ora" });
      await seedMember(e, "ora", { personalSource: "person-ora" }, OPS);
      await setOwner(e, "ora");
      const free = async (id: string, member?: string) => {
        await token(e, id, member);
        await e.query(`UPDATE access_tokens SET permissions = '{}'::jsonb WHERE name = $1`, [id]);
      };
      await free("own-cli", "ora");
      await free("root");
      // One person: a key bound to nobody and the shared key read all but mail; nothing is kept from the owner.
      expect(await also()).toEqual({ too: true, default: ["own-cli", "root", "public"], "me-mail": ["own-cli"], "person-ora": ["own-cli", "root", "public"] });
      // Fail-closed mode refuses a key without a list, not the shared key.
      const saved = process.env.MEMRAIN_TENANT_FAIL_CLOSED;
      process.env.MEMRAIN_TENANT_FAIL_CLOSED = "1";
      try {
        expect(await also()).toEqual({ too: true, default: ["public"], "me-mail": [], "person-ora": ["public"] });
      } finally {
        if (saved === undefined) delete process.env.MEMRAIN_TENANT_FAIL_CLOSED;
        else process.env.MEMRAIN_TENANT_FAIL_CLOSED = saved;
      }
      // A server that asks every key to belong to a person refuses the one bound to nobody.
      const asks = process.env.MEMRAIN_REQUIRE_MEMBER;
      process.env.MEMRAIN_REQUIRE_MEMBER = "1";
      try {
        expect(await also()).toMatchObject({ default: ["own-cli", "public"] });
      } finally {
        if (asks === undefined) delete process.env.MEMRAIN_REQUIRE_MEMBER;
        else process.env.MEMRAIN_REQUIRE_MEMBER = asks;
      }

      // Marked for the owner only: their own key without limits still reads it, nothing else does.
      await registerSource(e, { id: "board", kind: "other", pathPrefix: "/board" });
      await e.query(`UPDATE sources SET owner_only = true WHERE id = 'board'`);
      expect(await also()).toMatchObject({ board: ["own-cli"] });
    } finally { await db.close(); }
  });

  // Value: protects=S2/S4 on every widening route: opening a collection, granting one to a chat, and widening a
  // credential's reads each need the previewed revision, a fresh step-up, and refuse a moved revision; an apply writes
  // an audit row; a narrowing revoke needs the revision but no step-up; fails_when=a stolen session or a stale preview widens a read.
  it("every widening route needs expected_revision and a fresh step-up, and 409s on a moved revision", async () => {
    const fresh = { value: false };
    const { db, e, call } = await harness(fresh);
    try {
      await brain(e);
      const before = await audits(e);

      const grant = await widening(call, fresh, "/admin/api/collections/work/grant", { grantee: { kind: "token", id: "chatgpt" } });
      expect(gainers(grant)).toEqual(["token:chatgpt:work-sharepoint"]);
      expect(await audits(e)).toBe(before + 1);

      const revokeDry = (await (await call("/admin/api/collections/work/revoke", { grantee: { kind: "token", id: "chatgpt" }, dry_run: true })).json() as { diff: Diff }).diff;
      expect(revokeDry.gain).toEqual([]);
      expect((await call("/admin/api/collections/work/revoke", { grantee: { kind: "token", id: "chatgpt" } })).status).toBe(400);
      expect((await call("/admin/api/collections/work/revoke", { grantee: { kind: "token", id: "chatgpt" }, expected_revision: revokeDry.revision })).status).toBe(200);

      const mode = await widening(call, fresh, "/admin/api/credentials/token/chatgpt/mode", { mode: "all_open", collections: ["work"] });
      expect(gainers(mode)).toEqual(["token:chatgpt:work-sharepoint"]);
      const scoped = await e.query<{ g: string }>(`SELECT grantee_id AS g FROM collection_grants WHERE collection_id = 'work' ORDER BY 1`);
      expect(scoped.rows.map((r) => r.g)).toEqual(["chatgpt", ...CLAUDE]);

      await token(e, "gemini", "tom");
      await e.query(`INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ('token', 'gemini', 'all_open', 'ops', 'migration')`);
      const open = await widening(call, fresh, "/admin/api/collections/work/visibility", { visibility: "open" });
      expect(gainers(open)).toEqual(["token:gemini:work-sharepoint"]);
      expect((await e.query<{ v: string }>(`SELECT visibility AS v FROM collections WHERE id = 'work'`)).rows[0]!.v).toBe("open");
      expect(await audits(e)).toBe(before + 4);

      // A member credential is never granted a collection outside its member's reach.
      await token(e, "alice-claude", "alice");
      await e.query(`INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ('board', 'Board', 'restricted', 'ops', 'migration')`);
      const outside = await call("/admin/api/collections/board/grant", { grantee: { kind: "token", id: "alice-claude" }, dry_run: true });
      expect(outside.status).toBe(400);
      expect((await outside.json() as { error: string }).error).toBe("refused");
      expect((await call("/admin/api/credentials/token/alice-claude/mode", { mode: "selected", collections: ["board"], dry_run: true })).status).toBe(400);

      // Narrowing a credential to nothing drops its grants in the same change: the revision, no step-up.
      fresh.value = false;
      const narrow = (await (await call("/admin/api/credentials/token/claude-web/mode", { mode: "selected", collections: [], dry_run: true })).json() as { diff: Diff }).diff;
      expect(narrow.gain).toEqual([]);
      expect(narrow.lose.map((l) => `${l.id}:${l.sources.join(",")}`)).toEqual(["claude-web:default,work-sharepoint"]);
      expect((await call("/admin/api/credentials/token/claude-web/mode", { mode: "selected", collections: [], expected_revision: narrow.revision })).status).toBe(200);
      expect((await e.query(`SELECT 1 FROM collection_grants WHERE grantee_id = 'claude-web'`)).rows).toEqual([]);

      // A grant nobody reads today (its member is disabled) still needs the step-up: it widens when the member is back.
      await token(e, "bob-claude", undefined);
      await seedMember(e, "bob", {}, OPS);
      await bindCredential(e, "bob", { kind: "token", id: "bob-claude" }, OPS);
      await e.query(`INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ('token', 'bob-claude', 'selected', 'ops', 'migration')`);
      await e.query(`INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ('board', 'group', 'team', 'ops', 'migration')`);
      await seedGroupMember(e, "team", "bob");
      await e.query(`UPDATE members SET status = 'disabled' WHERE id = 'bob'`);
      const dormant = (await (await call("/admin/api/collections/board/grant", { grantee: { kind: "token", id: "bob-claude" }, dry_run: true })).json() as { diff: Diff }).diff;
      expect(dormant.gain).toEqual([]);
      expect(dormant.widens).toBe(true);
      const refused = await call("/admin/api/collections/board/grant", { grantee: { kind: "token", id: "bob-claude" }, expected_revision: dormant.revision });
      expect(refused.status).toBe(403);
      expect((await e.query(`SELECT 1 FROM collection_grants WHERE grantee_id = 'bob-claude'`)).rows).toEqual([]);
      // A credential with grants but no scope row reads nothing; giving it any mode switches the grants on.
      await token(e, "bob-two", undefined);
      await e.query(`UPDATE access_tokens SET member_id = 'bob' WHERE name = 'bob-two'`);
      await e.query(`INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ('board', 'token', 'bob-two', 'ops', 'migration')`);
      const scoping = (await (await call("/admin/api/credentials/token/bob-two/mode", { mode: "selected", dry_run: true })).json() as { diff: Diff }).diff;
      expect(scoping.gain).toEqual([]);
      expect((await call("/admin/api/credentials/token/bob-two/mode", { mode: "selected", expected_revision: scoping.revision })).status).toBe(403);

      expect((await call("/admin/api/collections/work/grant", { grantee: { kind: "nope", id: "x" }, dry_run: true })).status).toBe(400);
      expect((await call("/admin/api/credentials/token/chatgpt/mode", { mode: "everything", dry_run: true })).status).toBe(400);
      expect((await call("/admin/api/collections/missing/visibility", { visibility: "open", dry_run: true })).status).toBe(404);
    } finally { await db.close(); }
  });

  // Value: protects=Lite grants no group from /admin, while a group grant a Pro database holds is still listed and
  // can be revoked (that only narrows); fails_when=the route writes a group grant, hides a stored one, or keeps the
  // operator from removing it.
  it("refuses a group grant but lists and revokes a stored one", async () => {
    const fresh = { value: true };
    const { db, e, call } = await harness(fresh);
    try {
      await brain(e);
      const held = await groupReads(e, "team", ["inbox"]);
      const before = await audits(e);
      for (const dry of [true, false]) {
        const r = await call("/admin/api/collections/work/grant", { grantee: { kind: "group", id: "team" }, ...(dry ? { dry_run: true } : { expected_revision: 1 }) });
        expect({ dry, status: r.status }).toEqual({ dry, status: 400 });
        expect((await r.json() as { message: string }).message).toContain("token | client | enrollment");
      }
      expect(await audits(e)).toBe(before);
      const groupsOf = async (id: string) =>
        ((await (await call("/admin/api/collections")).json()) as { collections: Array<{ id: string; groups: string[] }> }).collections.find((c) => c.id === id)?.groups;
      expect(await groupsOf(held)).toEqual(["team"]);
      expect(await groupsOf("work")).toEqual([]);

      const preview = await call(`/admin/api/collections/${held}/revoke`, { grantee: { kind: "group", id: "team" }, dry_run: true });
      expect(preview.status).toBe(200);
      const revision = Number((await e.query<{ r: string }>(`SELECT revision::text AS r FROM access_state WHERE id = 1`)).rows[0]!.r);
      const revoked = await call(`/admin/api/collections/${held}/revoke`, { grantee: { kind: "group", id: "team" }, expected_revision: revision });
      expect(revoked.status).toBe(200);
      expect(await groupsOf(held)).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=creating a collection (empty, widens nothing), and failing closed on a brain whose access model is not
  // collections (no brain has another since migration 221): the GETs answer read-only, every write refuses 409
  // access_model_legacy as the writers do; fails_when=a collection can be granted on such a brain.
  it("creates an empty collection; on a brain not reading through collections the GETs answer and every write refuses", async () => {
    const fresh = { value: true };
    const { db, e, call } = await harness(fresh);
    try {
      await brain(e);
      const made = await call("/admin/api/collections", { id: "board", display_name: "Board", visibility: "restricted" });
      expect(made.status).toBe(201);
      expect((await call("/admin/api/collections", { id: "board", display_name: "Board", visibility: "restricted" })).status).toBe(409);
      expect((await call("/admin/api/collections", { id: "Bad Id", display_name: "x", visibility: "open" })).status).toBe(400);
      expect((await call("/admin/api/collections", { id: "x", display_name: "x" })).status).toBe(400);
    } finally { await db.close(); }

    const legacy = await harness(fresh);
    try {
      await brain(legacy.e, "legacy");
      await legacy.e.query(`UPDATE access_state SET model = 'legacy'`);
      const view = await (await legacy.call("/admin/api/collections")).json() as { model: string; collections: unknown[] };
      expect(view).toMatchObject({ model: "legacy" });
      const who = await (await legacy.call("/admin/api/sources/default/who-can-read")).json();
      expect(who).toMatchObject({ model: "legacy", known: false });
      for (const [path, body] of [
        ["/admin/api/collections", { id: "board", display_name: "Board", visibility: "open" }],
        ["/admin/api/collections/work/grant", { grantee: { kind: "token", id: "chatgpt" }, expected_revision: 1 }],
        ["/admin/api/collections/work/visibility", { visibility: "open", expected_revision: 1 }],
        ["/admin/api/credentials/token/chatgpt/mode", { mode: "all_open", expected_revision: 1 }],
      ] as const) {
        const r = await legacy.call(path, body);
        expect(r.status).toBe(409);
        expect((await r.json() as { error: string }).error).toBe("access_model_legacy");
      }
    } finally { await legacy.db.close(); }
  });

  // Value: protects=S7: the routes are admin-only: no session is 401; fails_when=a caller without the admin session
  // learns who reads what or changes a grant.
  it("is admin-only: no session 401", async () => {
    const fresh = { value: true };
    const { db, e, call } = await harness(fresh);
    try {
      await brain(e);
      const routes: Array<[string, unknown]> = [
        ["/api/collections", undefined],
        ["/api/collections", { id: "x", display_name: "x", visibility: "open" }],
        ["/api/collections/work/visibility", { visibility: "open", dry_run: true }],
        ["/api/collections/work/grant", { grantee: { kind: "token", id: "chatgpt" }, dry_run: true }],
        ["/api/collections/work/revoke", { grantee: { kind: "token", id: "chatgpt" }, dry_run: true }],
        ["/api/credentials/token/chatgpt/mode", { mode: "all_open", dry_run: true }],
        ["/api/sources/work-sharepoint/who-can-read", undefined],
      ];
      for (const [path, body] of routes) {
        expect((await call(`/admin${path}`, body, { origin: HOST })).status).toBe(401);
      }
    } finally { await db.close(); }
  });
});

/**
 * The token verifier once the brain reads through collections
 * (core/collection-access.ts): a scoped credential reads exactly its
 * collections, cached against access_state.revision, so every access change
 * reaches the very next request; a failure to resolve refuses; the write
 * source is no longer read on its own; the batched readership and the agent
 * re-check give the same answer as the verifier.
 */
import { describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { bindCredential, disableMember, type MemberActor } from "../src/core/members.ts";
import { InvalidTokenError, OAuthProvider } from "../src/core/oauth-provider.ts";
import { credentialReadSets } from "../src/core/unread-sources.ts";
import { liveClientReadSources } from "../src/core/read-shared.ts";
import { grantCollection, placeSource, revokeCollection } from "../src/core/collections.ts";
import { effectiveReadSourceIds, NO_SOURCE_SENTINEL, resolveRequestedScope, sourceScopeOpts } from "../src/core/auth-info.ts";
import { unboundWarningDue } from "../src/core/collection-access.ts";
import { OperationError } from "../src/core/operation-error.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const CLI = { actor: "ops", via: "cli" } as const;

async function revision(e: Engine): Promise<number> {
  return Number((await e.query<{ r: string }>(`SELECT revision::text AS r FROM access_state`)).rows[0]!.r);
}

const apply = async (e: Engine) => ({ dryRun: false, who: CLI, expectedRevision: await revision(e) });

async function mintToken(e: Engine, name: string, source: string | null, member?: string): Promise<string> {
  const token = `memrain_test_${name}`;
  await e.query(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb)`,
    [name, createHash("sha256").update(token).digest("hex"), source === null ? {} : { source_id: source }],
  );
  if (member !== undefined) await bindCredential(e, member, { kind: "token", id: name }, OPS);
  return token;
}

/**
 * Owner tom; alice in group team; bob. Collections: personal (open: notes, mail), work (restricted: sp),
 * team (restricted, granted to group team: wiki), personal-alice, personal-bob. `shared` sits in no
 * collection, so a test sees when anything but collections opens a source.
 */
async function brain(e: Engine): Promise<void> {
  for (const id of ["default", "notes", "mail", "sp", "wiki", "shared", "fresh", "person-alice", "person-bob"]) {
    await registerSource(e, { id, kind: "other", pathPrefix: `/${id}` });
  }
  await seedMember(e, "tom", {}, OPS);
  await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_member', 'tom')`);
  await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
  await seedMember(e, "bob", { personalSource: "person-bob" }, OPS);
  await e.query(`INSERT INTO groups (id) VALUES ('team')`);
  await e.query(`INSERT INTO group_members (group_id, member_id) VALUES ('team', 'alice')`);
  await mintToken(e, "owner-all", "default", "tom");
  await mintToken(e, "owner-work", "default", "tom");
  await mintToken(e, "alice-key", "person-alice", "alice");
  await mintToken(e, "alice-bare", "person-alice", "alice");
  await mintToken(e, "bob-key", "person-bob", "bob");
  await mintToken(e, "loose-key", "default");
  await mintToken(e, "unscoped-key", null, "tom");

  await e.query(`UPDATE access_state SET model = 'collections'`);
  await e.query(
    `INSERT INTO collections (id, display_name, visibility, personal_member_id, actor, via) VALUES
       ('personal', 'Personal', 'open', NULL, 'ops', 'migration'), ('work', 'Work', 'restricted', NULL, 'ops', 'migration'),
       ('team', 'Team', 'restricted', NULL, 'ops', 'migration'),
       ('personal-alice', 'Alice', 'restricted', 'alice', 'ops', 'migration'), ('personal-bob', 'Bob', 'restricted', 'bob', 'ops', 'migration')
     ON CONFLICT (id) DO NOTHING`,
  );
  await e.query(`UPDATE sources SET collection_id = 'personal' WHERE id IN ('notes', 'mail')`);
  await e.query(`UPDATE sources SET collection_id = 'work' WHERE id = 'sp'`);
  await e.query(`UPDATE sources SET collection_id = 'team' WHERE id = 'wiki'`);
  await e.query(`UPDATE sources SET collection_id = 'personal-alice' WHERE id = 'person-alice'`);
  await e.query(`UPDATE sources SET collection_id = 'personal-bob' WHERE id = 'person-bob'`);
  await e.query(
    `INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES
       ('token', 'owner-all', 'all_open', 'ops', 'migration'), ('token', 'owner-work', 'selected', 'ops', 'migration'),
       ('token', 'alice-key', 'all_open', 'ops', 'migration'), ('token', 'bob-key', 'selected', 'ops', 'migration'),
       ('token', 'loose-key', 'all_open', 'ops', 'migration')`,
  );
  await e.query(
    `INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES
       ('team', 'group', 'team', 'ops', 'migration'), ('work', 'token', 'owner-work', 'ops', 'migration'),
       ('team', 'token', 'alice-key', 'ops', 'migration'), ('personal-alice', 'token', 'alice-key', 'ops', 'migration'),
       ('team', 'token', 'bob-key', 'ops', 'migration'), ('personal-bob', 'token', 'bob-key', 'ops', 'migration')`,
  );
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "accepted";
  } catch (e) {
    if (!(e instanceof InvalidTokenError)) throw e;
    return e.message;
  }
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`collections verifier (${name})`, () => {
  // Value: protects=the rule as the verifier applies it: all-open reads every open collection, a grant adds a
  // restricted one, a member reads only inside its ceiling (bob holds a team grant but is in no team group), the
  // legacy group share and the write source add nothing, an unscoped key stays unscoped;
  // fails_when=the collections branch is skipped, widens through groups or legacy lists, or ignores the ceiling.
  it("reads exactly scope ∩ ceiling, without the legacy widening", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await brain(e);
      const p = new OAuthProvider({ engine: e });
      const reads = async (n: string) => (await p.verifyAccessToken(`memrain_test_${n}`)).allowedSources;
      expect(await reads("owner-all")).toEqual(["mail", "notes"]);
      expect(await reads("owner-work")).toEqual(["sp"]);
      expect(await reads("alice-key")).toEqual(["person-alice", "wiki"]);
      expect(await reads("bob-key")).toEqual(["person-bob"]);
      expect(await reads("alice-bare")).toEqual([NO_SOURCE_SENTINEL]);
      // A key minted without a source reads the default floor in legacy, so it is scoped: no scope row, nothing.
      expect(await reads("unscoped-key")).toEqual([NO_SOURCE_SENTINEL]);
      // A grant that names no source at all (a client with neither a source nor a read set) stays out of the model.
      const loose = await p.registerClientManual("loose-client", ["client_credentials"], "read", [], "default");
      await e.query(`UPDATE oauth_clients SET source_id = NULL, federated_read = '{}' WHERE client_id = $1`, [loose.clientId]);
      const unscoped = await p.verifyAccessToken((await p.exchangeClientCredentials(loose.clientId, loose.clientSecret!)).access_token);
      expect(effectiveReadSourceIds(unscoped)).toBeUndefined();
      expect(unscoped.collectionScoped).toBeUndefined();
      const alice = await p.verifyAccessToken("memrain_test_alice-key");
      expect(alice).toMatchObject({ memberId: "alice", sourceId: "person-alice", collectionScoped: true });
      expect("readShared" in alice).toBe(false);
    } finally { await db.close(); }
  });

  // Value: protects=review focus 1 and the cache contract: with a warm cache, disabling the member refuses the
  // next request, and a placement, a revoke and a member re-bind each reach the very next request;
  // fails_when=a cached read set outlives the change (the revision is not read with the token row, or a trigger
  // is missing), or the member check moves behind the cache.
  it("lets no change wait behind a warm cache", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await brain(e);
      const p = new OAuthProvider({ engine: e });
      const reads = async (n: string) => (await p.verifyAccessToken(`memrain_test_${n}`)).allowedSources;
      expect(await reads("alice-key")).toEqual(["person-alice", "wiki"]);
      expect(await reads("alice-key")).toEqual(["person-alice", "wiki"]);
      expect(await reads("owner-all")).toEqual(["mail", "notes"]);

      await placeSource(e, "fresh", "personal", await apply(e));
      expect(await reads("owner-all")).toEqual(["fresh", "mail", "notes"]);
      expect(await reads("owner-work")).toEqual(["sp"]);

      await revokeCollection(e, "team", { kind: "token", id: "alice-key" }, await apply(e));
      expect(await reads("alice-key")).toEqual(["person-alice"]);
      await grantCollection(e, "team", { kind: "token", id: "alice-key" }, await apply(e));
      expect(await reads("alice-key")).toEqual(["person-alice", "wiki"]);

      // Leaving the group drops the ceiling, whatever the credential is granted.
      await e.query(`DELETE FROM group_members WHERE member_id = 'alice'`);
      expect(await reads("alice-key")).toEqual(["person-alice"]);

      await disableMember(e, "alice", OPS);
      expect(await refusal(p.verifyAccessToken("memrain_test_alice-key"))).toContain("member_disabled");
      const pat = (await e.query<{ id: string }>(`SELECT id::text AS id FROM access_tokens WHERE name = 'alice-key'`)).rows[0]!.id;
      expect(await refusal(p.resolvePrincipal({ kind: "pat", id: pat }))).toContain("member_disabled");
    } finally { await db.close(); }
  });

  // Value: protects=review focus 5: a resolver failure refuses the request (access_unresolved) and never falls
  // back to the legacy lists; a warm entry for the same revision still serves; fails_when=the error is swallowed
  // into the legacy path or into an unscoped grant.
  it("refuses when the read set cannot be resolved", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await brain(e);
      const p = new OAuthProvider({ engine: e });
      await e.query(`ALTER TABLE collection_grants RENAME TO collection_grants_away`);
      try {
        expect(await refusal(p.verifyAccessToken("memrain_test_alice-key"))).toContain("access_unresolved");
        expect(await refusal(p.verifyAccessToken("memrain_test_owner-all"))).toContain("access_unresolved");
      } finally {
        await e.query(`ALTER TABLE collection_grants_away RENAME TO collection_grants`);
      }
      expect((await p.verifyAccessToken("memrain_test_alice-key")).allowedSources).toEqual(["person-alice", "wiki"]);
    } finally { await db.close(); }
  });

  // Value: protects=fail closed on the model's own inputs: a grant with no scope row reads nothing, and an
  // access_state row that is gone refuses instead of reading through the legacy lists;
  // fails_when=a dropped scope row keeps its grants, or a missing model falls back to the legacy widening.
  it("reads nothing without a scope row and refuses without an access state", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await brain(e);
      const p = new OAuthProvider({ engine: e });
      expect((await p.verifyAccessToken("memrain_test_owner-work")).allowedSources).toEqual(["sp"]);
      await e.query(`DELETE FROM credential_scopes WHERE credential_id = 'owner-work'`);
      expect((await p.verifyAccessToken("memrain_test_owner-work")).allowedSources).toEqual([NO_SOURCE_SENTINEL]);
      await e.query(`DELETE FROM access_state`);
      expect(await refusal(p.verifyAccessToken("memrain_test_alice-key"))).toContain("access_unresolved");
    } finally { await db.close(); }
  });

  // Value: protects=I8: a credential with no collection reads nothing, not its write source either, whether it
  // names no source or names its write source; it still writes there;
  // fails_when=sourceScopeOpts or resolveRequestedScope falls back to the write source (Codex O1).
  it("reads nothing with no collection, and still writes its own source", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await brain(e);
      const p = new OAuthProvider({ engine: e });
      const bare = { ...(await p.verifyAccessToken("memrain_test_alice-bare")), isPublic: false };
      expect(sourceScopeOpts(bare)).toEqual({ sourceIds: [NO_SOURCE_SENTINEL] });
      expect(() => resolveRequestedScope(bare, "person-alice")).toThrow(OperationError);
      const keyed = { ...(await p.verifyAccessToken("memrain_test_alice-key")), isPublic: false };
      expect(resolveRequestedScope(keyed, "person-alice")).toEqual({ sourceId: "person-alice" });

      const put = await dispatchTool(db.storage, { name: "page_put", arguments: { slug: "notes/alice-bare", markdown_body: "mine" } }, { authInfo: bare });
      expect(JSON.parse(put.content[0]!.text).ok).toBe(true);
      expect((await e.query<{ source_id: string }>(`SELECT source_id FROM pages WHERE slug = 'notes/alice-bare'`)).rows[0]!.source_id).toBe("person-alice");
      const got = await dispatchTool(db.storage, { name: "page_get", arguments: { slug: "notes/alice-bare" } }, { authInfo: bare });
      expect(got.content[0]!.text).not.toContain("mine");
      const named = await dispatchTool(db.storage, { name: "page_get", arguments: { slug: "notes/alice-bare", source_id: "person-alice" } }, { authInfo: bare });
      expect(named.content[0]!.text).not.toContain("mine");
      const mine = await dispatchTool(db.storage, { name: "page_get", arguments: { slug: "notes/alice-bare" } }, { authInfo: keyed });
      expect(mine.content[0]!.text).toContain("mine");
    } finally { await db.close(); }
  });

  // Value: protects=I7: access.owner_reads_members on lets an owner credential granted a member's personal
  // collection read it, and turning it off removes that read on the very next request (config revision bump);
  // fails_when=the owner ceiling ignores the switch or a cached read set outlives it.
  it("follows access.owner_reads_members on the next request", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await brain(e);
      const p = new OAuthProvider({ engine: e });
      const reads = async () => (await p.verifyAccessToken("memrain_test_owner-work")).allowedSources;
      await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_reads_members', '1')`);
      await grantCollection(e, "personal-alice", { kind: "token", id: "owner-work" }, await apply(e));
      expect(await reads()).toEqual(["person-alice", "sp"]);
      await e.query(`UPDATE config SET value = '0' WHERE key = 'access.owner_reads_members'`);
      expect(await reads()).toEqual(["sp"]);
    } finally { await db.close(); }
  });

  // Value: protects=D2: an unbound scoped credential reads with the owner's ceiling and the log says so, at most once
  // per credential every 10 minutes; fails_when=it reads a member's personal collection, or the warning is lost or
  // floods the log on every request.
  it("reads an unbound credential with the owner's reach and warns", async () => {
    const db = await open();
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const e = db.storage.engine();
      await brain(e);
      const p = new OAuthProvider({ engine: e });
      expect((await p.verifyAccessToken("memrain_test_loose-key")).allowedSources).toEqual(["mail", "notes"]);
      await p.verifyAccessToken("memrain_test_loose-key");
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('"loose-key" is bound to no member')).length).toBe(1);
      expect(warn.mock.calls.every((c) => !String(c[0]).includes("memrain_test_"))).toBe(true);
      expect(unboundWarningDue(e, "token:loose-key", Date.now() + 11 * 60_000)).toBe(true);
      expect(unboundWarningDue(e, "token:loose-key", Date.now() + 12 * 60_000)).toBe(false);
    } finally {
      warn.mockRestore();
      await db.close();
    }
  });

  // Value: protects=one implementation: the batched readership (G2) and the agent re-check of a client answer
  // exactly what the verifier hands each credential in collections mode;
  // fails_when=either keeps the legacy widening or reads a different rule than the verifier.
  it("gives the readership and the client re-check the verifier's answer", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await brain(e);
      const p = new OAuthProvider({ engine: e });
      const reg = await p.registerClientManual("c-team", ["client_credentials"], "read", [], "default");
      await bindCredential(e, "alice", { kind: "client", id: reg.clientId }, OPS);
      await e.query(
        `INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ('team', 'client', $1, 'ops', 'cli')`,
        [reg.clientId],
      );
      await e.query(`INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ('client', $1, 'selected', 'ops', 'cli')
                     ON CONFLICT (credential_kind, credential_id) DO UPDATE SET mode = 'selected'`, [reg.clientId]);
      // The bind gave it Alice's own space; here it reads the team's collection alone.
      await revokeCollection(e, "personal-alice", { kind: "client", id: reg.clientId }, await apply(e));
      const viaToken = await p.verifyAccessToken((await p.exchangeClientCredentials(reg.clientId, reg.clientSecret!)).access_token);
      expect(viaToken.allowedSources).toEqual(["wiki"]);
      const row = (await e.query<{ client_id: string; source_id: string | null; federated_read: string[] | null }>(
        `SELECT client_id, source_id, federated_read FROM oauth_clients WHERE client_id = $1`, [reg.clientId])).rows[0]!;
      expect(await liveClientReadSources(e, row)).toEqual(["wiki"]);

      const sets = await credentialReadSets(e);
      const ids = new Map((await e.query<{ id: string; name: string }>(`SELECT id::text AS id, name FROM access_tokens`)).rows.map((r) => [r.id, r.name]));
      for (const s of sets!) {
        if (s.kind === "client") {
          expect({ id: s.id, reads: s.reads }).toEqual({ id: s.id, reads: s.id === reg.clientId ? ["wiki"] : s.reads });
          continue;
        }
        const n = ids.get(s.id)!;
        expect({ n, reads: s.reads }).toEqual({ n, reads: (await p.verifyAccessToken(`memrain_test_${n}`)).allowedSources });
      }
      expect(sets!.filter((s) => s.kind === "token").length).toBe(7);
    } finally { await db.close(); }
  });

  // Value: protects=fail closed on any access model but collections (no brain has another since migration 221): every
  // credential, scoped or not, is refused instead of reading through anything else; fails_when=a credential reads while
  // the model is not collections.
  it("refuses every credential while the model is not collections", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await brain(e);
      await e.query(`UPDATE access_state SET model = 'legacy'`);
      const p = new OAuthProvider({ engine: e });
      for (const key of ["alice-key", "alice-bare", "owner-all", "unscoped-key"]) {
        expect({ key, why: await refusal(p.verifyAccessToken(`memrain_test_${key}`)) }).toEqual({ key, why: expect.stringContaining("access_unresolved") });
      }
    } finally { await db.close(); }
  });
});

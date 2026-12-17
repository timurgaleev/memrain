/**
 * Sources a member holds for its own connectors (core/member-sources.ts,
 * migration 208) are private to that member exactly like its personal source:
 * its own credentials read them, nobody else does, no group share
 * opens them. While no member holds one, every read set, holder map and
 * predicate is what it was before the table existed.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { addFact } from "../src/core/facts.ts";
import { addMember, bindCredential, disableMember, MemberError, type MemberActor } from "../src/core/members.ts";
import { collect, groupReads, readsExactly, runMigrationsSwitched, asSwitchedByTest } from "./helpers/collections.ts";
import { settleHeldSource } from "../src/core/collection-holders.ts";
import { memberAppSources } from "../src/core/collection-access.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import {
  assertProvenanceForTeam, isolationFor, narrowMemberScope, readMemberSources, runWithIsolation, setOwnerReadsMembers, worldOrOwnSql,
} from "../src/core/member-isolation.ts";
import { liveClientReadSources, narrowGroupOnlyScope } from "../src/core/read-shared.ts";
import { chatOwnerAccess } from "../src/core/chat/chat-access.ts";
import { isOwnerConnectorSource, ownerIdentity } from "../src/core/owner-identity.ts";
import { createAccount } from "../src/core/connectors/accounts.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { builtinProviders } from "../src/core/connectors/providers.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { ensureMemberSource, heldSources, MemberSourceError } from "../src/core/member-sources.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { seedGroup, seedGroupMember, seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60000);

const OPS: MemberActor = { actor: "ops", via: "cli" };

async function mintPat(e: Engine, name: string, source: string | null): Promise<string> {
  const token = "memrain_" + randomBytes(24).toString("hex");
  await e.query(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb)`,
    [name, createHash("sha256").update(token).digest("hex"), source === null ? {} : { source_id: source }],
  );
  return token;
}

async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof MemberSourceError || e instanceof MemberError) return e.code;
    throw e;
  }
  return "no error";
}

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`member connector sources (${engine.name})`, () => {
  // Value: protects=one source per member and kind, registered once, never a takeover of a foreign source;
  // fails_when=a second or concurrent first connect registers another source or row, an existing source with
  // the id is rewritten into the member's, or an id over the source id limit is registered.
  it("ensureMemberSource registers the member's source once, even under concurrent first use", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    try {
      await seedMember(e, "alice", {}, OPS);
      await seedMember(e, "bob", {}, OPS);
      const ids = await Promise.all(Array.from({ length: 5 }, () => e.transaction((tx) => ensureMemberSource(tx, "alice", "mailbox"))));
      expect(new Set(ids)).toEqual(new Set(["m-alice-mailbox"]));
      expect(await e.transaction((tx) => ensureMemberSource(tx, "alice", "mailbox"))).toBe("m-alice-mailbox");
      expect(await e.transaction((tx) => ensureMemberSource(tx, "alice", "calendar"))).toBe("m-alice-calendar");
      expect((await e.query(`SELECT source_id, member_id, kind FROM member_sources ORDER BY source_id`)).rows).toEqual([
        { source_id: "m-alice-calendar", member_id: "alice", kind: "calendar" },
        { source_id: "m-alice-mailbox", member_id: "alice", kind: "mailbox" },
      ]);
      expect((await e.query(`SELECT id, kind, path_prefix FROM sources WHERE id LIKE 'm-%' ORDER BY id`)).rows).toEqual([
        { id: "m-alice-calendar", kind: "calendar", path_prefix: "tenant:m-alice-calendar" },
        { id: "m-alice-mailbox", kind: "mailbox", path_prefix: "tenant:m-alice-mailbox" },
      ]);

      await registerSource(e, { id: "m-bob-drive", kind: "other", pathPrefix: "/elsewhere" });
      expect(await failure(e.transaction((tx) => ensureMemberSource(tx, "bob", "drive")))).toBe("source_taken");
      expect((await e.query(`SELECT kind, path_prefix FROM sources WHERE id = 'm-bob-drive'`)).rows).toEqual([{ kind: "other", path_prefix: "/elsewhere" }]);
      expect((await e.query(`SELECT 1 FROM member_sources WHERE member_id = 'bob'`)).rows).toEqual([]);
      expect(await failure(e.transaction((tx) => ensureMemberSource(tx, "a".repeat(60), "calendar")))).toBe("source_id_invalid");
      expect(await failure(e.transaction((tx) => ensureMemberSource(tx, "Bad Id", "mailbox")))).toBe("member_invalid");
      expect(await failure(e.transaction((tx) => ensureMemberSource(tx, "bob", "transcript" as never)))).toBe("kind_invalid");
    } finally {
      await db.close();
    }
  });

  // Value: protects=a source registered through the normal path between ensureMemberSource's lookup and its insert
  // is refused, not rewritten into the member's (the advisory lock serializes only ensureMemberSource callers);
  // fails_when=the insert upserts over the other registration or records the member as its holder.
  it("a source registered with the same id meanwhile is never taken over", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    try {
      await seedMember(e, "bob", {}, OPS);
      let raced = false;
      // Statements run one by one on the engine, so the other registration commits before the member's insert.
      const racing = new Proxy(e, {
        get(target, prop, receiver) {
          if (prop !== "query") {
            const v = Reflect.get(target, prop, receiver) as unknown;
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
          }
          return async (sql: string, params?: unknown[]) => {
            if (!raced && /^\s*INSERT INTO sources\b/.test(sql)) {
              raced = true;
              await registerSource(target, { id: "m-bob-mailbox", kind: "other", pathPrefix: "/raced" });
            }
            return target.query(sql, params);
          };
        },
      });
      expect(await failure(ensureMemberSource(racing, "bob", "mailbox"))).toBe("source_taken");
      expect(raced).toBe(true);
      expect((await e.query(`SELECT kind, path_prefix FROM sources WHERE id = 'm-bob-mailbox'`)).rows).toEqual([{ kind: "other", path_prefix: "/raced" }]);
      expect((await e.query(`SELECT 1 FROM member_sources`)).rows).toEqual([]);
    } finally {
      await db.close();
    }
  });

  // Value: protects=no source is both a personal source and a connector source, and if one ever were (rows written
  // by hand), the connector holder alone holds it; fails_when=addMember names a connector source as personal, or a
  // doubly held source opens to its personal holder or to both.
  it("a connector source is never a personal source, and a doubly held one stays its connector holder's", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    try {
      for (const id of ["person-alice", "person-bob"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
      await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
      await e.transaction((tx) => ensureMemberSource(tx, "alice", "mailbox"));
      expect(await failure(addMember(e, "carl", { personalSource: "m-alice-mailbox" }, OPS))).toBe("source_shared");
      expect((await e.query(`SELECT 1 FROM members WHERE id = 'carl'`)).rows).toEqual([]);

      await seedMember(e, "bob", { personalSource: "person-bob" }, OPS);
      // A doubly held source (an inconsistent state the writers never make): taken out of bob's personal collection
      // in the same transaction, as the collection triggers require of a source whose holder is unclear.
      await e.transaction(async (tx) => {
        await tx.query(`UPDATE sources SET collection_id = NULL WHERE id = 'person-bob'`);
        await tx.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('person-bob', 'alice', 'drive')`);
      });
      const ms = await readMemberSources(e, true);
      expect(ms.holders.get("person-bob")).toBe("alice");
      expect(ms.personal.get("bob")).toBeUndefined();
      expect(ms.own.get("bob")).toBeUndefined();
      expect(ms.own.get("alice")).toEqual(["person-alice", "m-alice-mailbox", "person-bob"]);
      const all = ["person-alice", "person-bob", "m-alice-mailbox"];
      expect(isolationFor(ms, { member: "bob", owner: false }, ["person-bob"], all)?.readSet).toEqual([]);
      expect(runWithIsolation(isolationFor(ms, { member: "bob", owner: false }, ["person-bob"], all), null, () => worldOrOwnSql())).toBe("visibility = 'world'");
    } finally {
      await db.close();
    }
  });

  // Value: protects=the lifecycle helper lists exactly what a member holds; fails_when=a source handed over to
  // someone else still counts as the leaver's, or a received or connector source is missed.
  it("heldSources lists the personal, connector and received sources", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    try {
      for (const id of ["person-alice", "person-dana"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
      await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
      await seedMember(e, "dana", { personalSource: "person-dana" }, OPS);
      await e.transaction(async (tx) => {
        await ensureMemberSource(tx, "alice", "mailbox");
        await ensureMemberSource(tx, "alice", "drive");
      });
      expect(await heldSources(e, "alice")).toEqual(["person-alice", "m-alice-drive", "m-alice-mailbox"]);
      expect(await heldSources(e, "dana")).toEqual(["person-dana"]);
      await seedGroup(e, "staff");
      // As a transfer applied before 221 left it: dana names no source, alice holds hers in her personal collection.
      await e.transaction(async (tx) => {
        await tx.query(`UPDATE members SET personal_source_id = NULL WHERE id = 'dana'`);
        await tx.query(`INSERT INTO member_handovers (id, member_id, policy, recipient_member_id, personal_source_id, group_id, plan_hash, applied_digest, actor, via)
          VALUES ('mh_00000000000000ab', 'dana', 'transfer', 'alice', 'person-dana', 'staff', repeat('b', 64), 'd', 'ops', 'cli')`);
        await settleHeldSource(tx, "person-dana", OPS);
      });
      expect(await heldSources(e, "alice")).toEqual(["person-alice", "m-alice-drive", "m-alice-mailbox", "person-dana"]);
      expect(await heldSources(e, "dana")).toEqual([]);
    } finally {
      await db.close();
    }
  });

  // Value: protects=migration 208 is idempotent, its session CHECK holds, and its down refuses while a member
  // holds a source (dropping the table would make that source readable by everyone); fails_when=a rerun
  // applies anything, a state with no or two sessions is stored, or the down drops a held source's privacy.
  it("migration 208 reruns as a no-op and rolls back only once no member holds a source", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    try {
      expect((await runMigrations(e)).applied).toEqual([]);
      await registerSource(e, { id: "inbox", kind: "mailbox", pathPrefix: "/inbox" });
      const state = (admin: string | null, member: string | null, hash: string | null) => e.query(
        `INSERT INTO connector_oauth_states (state_hash, provider, source_id, principal_ref, admin_session_hash, member_id, member_session_hash,
           kek_id, nonce, pkce_verifier_enc, requested_scopes, redirect_uri, expires_at)
         VALUES ($1, 'google', 'inbox', 'p', $2, $3, $4, 'k', 'n', 'v', '{}', 'https://x.test/cb', now() + interval '10 minutes')`,
        [randomBytes(8).toString("hex"), admin, member, hash],
      );
      await state("a", null, null);
      await state(null, "alice", "h");
      await expect(state(null, null, null)).rejects.toThrow();
      await expect(state("a", "alice", "h")).rejects.toThrow();
      await expect(state(null, null, "h")).rejects.toThrow();

      await seedMember(e, "alice", {}, OPS);
      await e.transaction((tx) => ensureMemberSource(tx, "alice", "mailbox"));
      await asSwitchedByTest(e);
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      await revertMigration(e, 220);
      await revertMigration(e, 219);
      await revertMigration(e, 218);
      await revertMigration(e, 217);
      await revertMigration(e, 216);
      await revertMigration(e, 215);
      await revertMigration(e, 214);
      await revertMigration(e, 213);
      await revertMigration(e, 212);
      await revertMigration(e, 211);
      await revertMigration(e, 210);
      await revertMigration(e, 209);
      await expect(revertMigration(e, 208)).rejects.toThrow("holds a connector source");
      expect((await e.query(`SELECT source_id FROM member_sources`)).rows).toEqual([{ source_id: "m-alice-mailbox" }]);
      await e.query(`DELETE FROM sources WHERE id = 'm-alice-mailbox'`);
      expect((await e.query(`SELECT 1 FROM member_sources`)).rows).toEqual([]);
      await revertMigration(e, 208);
      await expect(e.query(`SELECT 1 FROM member_sources`)).rejects.toThrow();
      await expect(e.query(`SELECT member_id FROM connector_accounts`)).rejects.toThrow();
      expect((await e.query(`SELECT admin_session_hash FROM connector_oauth_states`)).rows).toEqual([{ admin_session_hash: "a" }]);
      expect((await runMigrationsSwitched(e)).applied.map((m) => m.id)).toEqual([208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally {
      await db.close();
    }
  });

  // Value: protects=a held connector source keeps the brain a team brain once one member is left enabled: the owner,
  // the admin panel and an unbound key read it only with the owner opt-in (the unbound key never); fails_when=the
  // isolation follows the enabled-member count alone, so disabling the second member opens the leaver's source.
  it("a connector source stays closed when one enabled member is left", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    const provider = new OAuthProvider({ engine: e });
    type Opts = Parameters<typeof dispatchTool>[2];
    const readable = async (opts: Opts, slug: string) => {
      const r = await dispatchTool(db.storage, { name: "page_get", arguments: { slug } }, opts);
      return r.isError !== true;
    };
    const verified = async (token: string): Promise<Opts> => ({ authInfo: { ...(await provider.verifyAccessToken(token)), isPublic: false } as AuthInfo });
    try {
      for (const id of ["person-alice", "person-ora"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
      for (const m of ["alice", "ora"]) await seedMember(e, m, { personalSource: `person-${m}` }, OPS);
      await setOwner(e, "ora");
      await e.transaction((tx) => ensureMemberSource(tx, "alice", "mailbox"));
      await putPage(db.storage, { slug: "mail/alice-invoice", markdown_body: "Invoice from the Lisbon office", source_id: "m-alice-mailbox" });
      await disableMember(e, "alice", OPS);
      expect((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM members WHERE status = 'enabled'`)).rows[0]!.n).toBe(1);
      expect((await e.query<{ several: boolean }>(`SELECT memrain_brain_serves_several() AS several`)).rows[0]!.several).toBe(true);

      const oraPat = await mintPat(e, "ora-pat", null);
      await bindCredential(e, "ora", { kind: "token", id: "ora-pat" }, OPS);
      const loose = await mintPat(e, "loose", null);
      const callers: Array<[string, Opts]> = [
        ["owner", { authInfo: { token: "t-ora", clientId: "ora", scopes: ["read", "write"], isPublic: false, memberId: "ora" } }],
        ["owner-pat", await verified(oraPat)],
        ["panel", { adminPanel: true }],
        ["unbound", await verified(loose)],
      ];
      for (const [who, opts] of callers) expect({ who, open: await readable(opts, "mail/alice-invoice") }).toEqual({ who, open: false });
      await setOwnerReadsMembers(e, true);
      try {
        // The owner's PAT reads through the grant it was bound with, which the opt-in does not widen.
        const widened = callers.filter(([who]) => who !== "owner-pat");
        const open = Object.fromEntries(await Promise.all(widened.map(async ([who, opts]) => [who, await readable(opts, "mail/alice-invoice")] as const)));
        expect(open).toEqual({ owner: true, panel: true, unbound: false });
      } finally {
        await setOwnerReadsMembers(e, false);
      }

      // One member alone, holding the source: an unbound key and the admin panel still do not read it.
      await e.query(`UPDATE members SET status = 'disabled' WHERE id = 'ora'`);
      await e.query(`UPDATE members SET status = 'enabled' WHERE id = 'alice'`);
      for (const [who, opts] of callers.filter(([w]) => w === "panel" || w === "unbound")) {
        expect({ who, open: await readable(opts, "mail/alice-invoice") }).toEqual({ who, open: false });
      }
      expect(await readable({ authInfo: { token: "t-alice", clientId: "alice", scopes: ["read"], isPublic: false, memberId: "alice" } }, "mail/alice-invoice")).toBe(true);
    } finally {
      await db.close();
    }
  });

  // Value: protects=a member's mail and calendar pages link people pages of the member's own source only;
  // fails_when=a participant matching the owner's people/ page gets a link from the member's page, which would let
  // the member learn which people the owner keeps through its own links.
  it("a member's connector page links no people page outside its own source", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    try {
      for (const [id, kind] of [["person-alice", "vault"], ["inbox", "mailbox"]] as const) await registerSource(e, { id, kind, pathPrefix: `/${id}` });
      await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
      await e.transaction((tx) => ensureMemberSource(tx, "alice", "mailbox"));
      await putPage(db.storage, { slug: "people/carol-ray", type: "person", markdown_body: "Carol.", compiled_truth: { aliases: ["carol@example.net"] } });
      const rt = connectorRuntime(db.storage, { kek: kekFromBytes(randomBytes(32)), providers: builtinProviders(), env: { MEMRAIN_CONNECTORS_ENABLED: "1" } });
      const linksFrom = async (source: string, label: string) => {
        const slug = `mail/${source}-thread`;
        await putPage(db.storage, { slug, markdown_body: "Hello", source_id: source });
        const a = await createAccount(e, { sourceId: source, provider: "google", services: ["gmail"], principalRef: "p", accountLabel: label });
        const sync = (await rt.loadAccount(a.id))!;
        await rt.depsFor(sync).onItemWritten!(db.storage, {
          externalId: `t-${source}`, version: null, slug, type: "mail", title: "Hello", body: "Hello", truth: {},
          enrich: { kind: "mail", occurredAt: "2026-11-01T08:00:00.000Z", participants: [{ name: "Carol Ray", email: "carol@example.net" }], bulk: false },
        });
        return (await e.query<{ target_slug: string }>(`SELECT target_slug FROM links WHERE source_slug = $1`, [slug])).rows.map((r) => r.target_slug);
      };
      expect(await linksFrom("inbox", "op@example.test")).toEqual(["people/carol-ray"]);
      expect(await linksFrom("m-alice-mailbox", "alice@example.test")).toEqual([]);
    } finally {
      await db.close();
    }
  });

  // Value: protects=I11, a member's own meeting and chat sources are read by her alone (and by the owner only with
  // access.owner_reads_members), on her unscoped key as on her scoped one, and no group share opens either;
  // fails_when=the call-transcript kinds stay closed even to their holder's unscoped key, another member, the owner
  // without the switch, an unbound key or the admin panel reads one, or a group share of one is accepted.
  it("a member's meeting and chat sources are read by their holder only (I11)", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    const provider = new OAuthProvider({ engine: e });
    type Opts = Parameters<typeof dispatchTool>[2];
    const readable = async (opts: Opts, slug: string) => (await dispatchTool(db.storage, { name: "page_get", arguments: { slug } }, opts)).isError !== true;
    const verified = async (token: string): Promise<Opts> => ({ authInfo: { ...(await provider.verifyAccessToken(token)), isPublic: false } as AuthInfo });
    const unscoped = (memberId: string): Opts => ({ authInfo: { token: `t-${memberId}`, clientId: memberId, scopes: ["read", "write"], isPublic: false, memberId } });
    const SLUGS = ["meeting/alice-standup", "chat/alice-day"];
    const opens = async (opts: Opts) => Object.fromEntries(await Promise.all(SLUGS.map(async (s) => [s, await readable(opts, s)] as const)));
    try {
      for (const id of ["team", "person-alice", "person-bob", "person-ora"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
      for (const m of ["alice", "bob", "ora"]) await seedMember(e, m, { personalSource: `person-${m}` }, OPS);
      await setOwner(e, "ora");
      await seedGroup(e, "staff");
      await groupReads(e, "staff", ["team"]);
      for (const m of ["alice", "bob", "ora"]) await seedGroupMember(e, "staff", m);
      await e.transaction(async (tx) => {
        await ensureMemberSource(tx, "alice", "meeting");
        await ensureMemberSource(tx, "alice", "chat");
      });
      await putPage(db.storage, { slug: "meeting/alice-standup", markdown_body: "Standup about the Porto launch", source_id: "m-alice-meeting" });
      await putPage(db.storage, { slug: "chat/alice-day", markdown_body: "Chat about the Porto launch", source_id: "m-alice-chat" });
      const tokens: Record<string, string> = {};
      for (const [name, member, source] of [["alice-pat", "alice", "person-alice"], ["bob-pat", "bob", "person-bob"], ["loose", null, null]] as const) {
        tokens[name] = await mintPat(e, name, source);
        if (member) await bindCredential(e, member, { kind: "token", id: name }, OPS);
        if (member && source) await readsExactly(e, { kind: "token", id: name }, [source, "team"]);
      }

      const both = { "meeting/alice-standup": true, "chat/alice-day": true };
      const neither = { "meeting/alice-standup": false, "chat/alice-day": false };
      expect(await opens(unscoped("alice"))).toEqual(both);
      expect(await opens(await verified(tokens["alice-pat"]!))).toEqual(both);
      expect((await narrowGroupOnlyScope(e, undefined, "alice")).closed).not.toContain("m-alice-meeting");
      expect((await narrowGroupOnlyScope(e, undefined, "bob")).closed).toEqual(expect.arrayContaining(["m-alice-chat", "m-alice-meeting"]));
      const others: Array<[string, Opts]> = [
        ["bob", unscoped("bob")], ["bob-pat", await verified(tokens["bob-pat"]!)], ["owner", unscoped("ora")],
        ["loose", await verified(tokens["loose"]!)], ["panel", { adminPanel: true }], ["public", { isPublic: true }],
      ];
      for (const [who, opts] of others) expect({ who, open: await opens(opts) }).toEqual({ who, open: neither });

      await setOwnerReadsMembers(e, true);
      try {
        expect(await opens(unscoped("ora"))).toEqual(both);
        expect(await opens({ adminPanel: true })).toEqual(both);
        expect(await opens(unscoped("bob"))).toEqual(neither);
        expect(await opens(await verified(tokens["loose"]!))).toEqual(neither);
      } finally {
        await setOwnerReadsMembers(e, false);
      }

      // A member's own source sits only in that member's personal collection: no group's collection may hold it.
      for (const src of ["m-alice-meeting", "m-alice-chat"]) await expect(collect(e, "group-staff", [src])).rejects.toThrow();
      expect((await e.query(`SELECT collection_id FROM sources WHERE id LIKE 'm-alice-%'`)).rows).toEqual([{ collection_id: "personal-alice" }, { collection_id: "personal-alice" }]);
      expect(await memberAppSources(e, "bob")).not.toContain("m-alice-meeting");
    } finally {
      await db.close();
    }
  });

  // Value: protects=a member's connector source is that member's alone on every read path: PAT and MCP, an
  // unscoped key, the member's read set, chat, an OAuth client, private facts, group shares and identity;
  // fails_when=another member, the owner without the opt-in, an unbound key or the admin panel reads it, the
  // member's own credentials do not, or a group share or identity attribution reaches it.
  it("a member's connector source is read by that member only", async () => {
    const db = await engine.open();
    const e = db.storage.engine();
    const provider = new OAuthProvider({ engine: e });
    type Opts = Parameters<typeof dispatchTool>[2];
    const call = async (name: string, args: Record<string, unknown>, opts: Opts) => {
      const r = await dispatchTool(db.storage, { name, arguments: args }, opts);
      return { isError: r.isError === true, body: JSON.parse(r.content[0]!.text) };
    };
    const verified = async (token: string): Promise<Opts> => ({ authInfo: { ...(await provider.verifyAccessToken(token)), isPublic: false } as AuthInfo });
    const readable = async (opts: Opts) => !(await call("page_get", { slug: "mail/alice-invoice" }, opts)).isError;
    const facts = async (opts: Opts) => {
      const r = await call("entity_facts", { entity_slug: "people/carol" }, opts);
      if (r.isError) throw new Error(JSON.stringify(r.body));
      return (r.body.facts as Array<{ fact: string }>).map((f) => f.fact).sort();
    };
    try {
      for (const id of ["team", "person-alice", "person-bob", "person-ora"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
      for (const m of ["alice", "bob", "ora"]) await seedMember(e, m, { personalSource: `person-${m}` }, OPS);
      await setOwner(e, "ora");
      await seedGroup(e, "staff");
      await groupReads(e, "staff", ["team"]);
      for (const m of ["alice", "bob", "ora"]) await seedGroupMember(e, "staff", m);
      // Adding the second member checked and recorded provenance on the team product; the seed skips that check.
      await assertProvenanceForTeam(e);
      await e.transaction(async (tx) => {
        await ensureMemberSource(tx, "alice", "mailbox");
        await ensureMemberSource(tx, "ora", "mailbox");
      });
      await putPage(db.storage, { slug: "mail/alice-invoice", markdown_body: "Invoice from the Lisbon office", source_id: "m-alice-mailbox" });
      await putPage(db.storage, { slug: "people/carol", type: "person", markdown_body: "Carol", source_id: "team" });
      await addFact(db.storage, { entity_slug: "people/carol", fact: "carol in alice mail", visibility: "private", source_id: "m-alice-mailbox" });
      await addFact(db.storage, { entity_slug: "people/carol", fact: "carol from team", visibility: "world", source_id: "team" });
      await addFact(db.storage, { entity_slug: "people/carol", fact: "alice own note", visibility: "private", source_id: "person-alice" });

      const tokens: Record<string, string> = {};
      for (const [name, member, source] of [["alice-pat", "alice", "person-alice"], ["bob-pat", "bob", "person-bob"],
        ["alice-nogrant", "alice", null], ["bob-nogrant", "bob", null], ["loose", null, "team"]] as const) {
        tokens[name] = await mintPat(e, name, source);
        if (member) await bindCredential(e, member, { kind: "token", id: name }, OPS);
        // A scoped key reads its own collection (a member's connector sources sit in it) and the team's; a member's key
        // with no recorded grant (pinned to default) reads that member's own collection only.
        if (source) await readsExactly(e, { kind: "token", id: name }, source === "team" ? ["team"] : [source, "team"]);
        else if (member) await readsExactly(e, { kind: "token", id: name }, [`person-${member}`]);
      }
      // A key that names no source at all (an MCP grant or an enrollment) reaches dispatch unscoped.
      const unscoped = (memberId: string): Opts => ({ authInfo: { token: `t-${memberId}`, clientId: memberId, scopes: ["read", "write"], isPublic: false, memberId } });

      const alicePat = await provider.verifyAccessToken(tokens["alice-pat"]!);
      expect([...(alicePat.allowedSources ?? [])].sort()).toEqual(["m-alice-mailbox", "person-alice", "team"]);
      expect(alicePat.sourceId).toBe("person-alice");
      expect((await provider.verifyAccessToken(tokens["bob-pat"]!)).allowedSources).not.toContain("m-alice-mailbox");
      expect((await provider.verifyAccessToken(tokens["loose"]!)).allowedSources).toEqual(["team"]);

      for (const opts of [await verified(tokens["alice-pat"]!), await verified(tokens["alice-nogrant"]!), unscoped("alice")]) {
        expect(await readable(opts)).toBe(true);
      }
      const others: Array<[string, Opts]> = [
        ["bob-pat", await verified(tokens["bob-pat"]!)], ["bob-nogrant", await verified(tokens["bob-nogrant"]!)], ["bob", unscoped("bob")],
        ["owner", unscoped("ora")], ["loose", await verified(tokens["loose"]!)], ["panel", { adminPanel: true }],
      ];
      for (const [who, opts] of others) expect({ who, open: await readable(opts) }).toEqual({ who, open: false });
      expect((await call("page_get", { slug: "mail/alice-invoice", source_id: "m-alice-mailbox" }, await verified(tokens["bob-pat"]!))).isError).toBe(true);
      expect(await readable({})).toBe(true);
      // Public ingress reads nothing on a team brain, bare or with a grant that names the connector source.
      const publicNaming: Opts = {
        isPublic: true,
        authInfo: { token: "p", clientId: "public", scopes: ["read"], sourceId: "team", allowedSources: ["team", "m-alice-mailbox"], isPublic: true },
      };
      for (const publicIngress of [{ isPublic: true }, publicNaming] as Opts[]) {
        expect(await readable(publicIngress)).toBe(false);
        expect(JSON.stringify((await call("entity_facts", { entity_slug: "people/carol" }, publicIngress)).body)).not.toContain("carol in alice mail");
        expect(JSON.stringify((await call("search_exact", { phrase: "Lisbon" }, publicIngress)).body)).not.toContain("alice-invoice");
      }
      for (const publicIngress of [{ isPublic: true }, publicNaming] as Opts[]) {
        expect((await call("page_get", { slug: "people/carol" }, publicIngress)).body.error).toBe("requester_scope_required");
      }

      expect(await facts(await verified(tokens["alice-pat"]!))).toEqual(["alice own note", "carol from team", "carol in alice mail"]);
      expect(await facts(await verified(tokens["bob-pat"]!))).toEqual(["carol from team"]);
      expect(await facts(unscoped("bob"))).toEqual(["carol from team"]);
      expect(await facts(unscoped("ora"))).not.toContain("carol in alice mail");

      await setOwnerReadsMembers(e, true);
      try {
        expect(await readable(unscoped("ora"))).toBe(true);
        expect(await readable({ adminPanel: true })).toBe(true);
        expect(await facts(unscoped("ora"))).toContain("carol in alice mail");
        expect(await readable(unscoped("bob"))).toBe(false);
        expect(await readable(await verified(tokens["loose"]!))).toBe(false);
      } finally {
        await setOwnerReadsMembers(e, false);
      }

      expect(await memberAppSources(e, "alice")).toEqual(["m-alice-mailbox", "person-alice", "team"]);
      expect(await memberAppSources(e, "bob")).toEqual(["person-bob", "team"]);
      expect((await chatOwnerAccess(e, "member:alice")).readSources).toContain("m-alice-mailbox");
      expect((await chatOwnerAccess(e, "member:bob")).readSources).not.toContain("m-alice-mailbox");

      const { clientId } = await provider.registerClientManual("alice agent", ["client_credentials"], "read", [], "person-alice");
      await e.query(`UPDATE oauth_clients SET member_id = 'alice' WHERE client_id = $1`, [clientId]);
      await readsExactly(e, { kind: "client", id: clientId }, ["person-alice"]);
      expect(await liveClientReadSources(e, { client_id: clientId, source_id: "person-alice", federated_read: null })).toContain("m-alice-mailbox");
      await e.query(`UPDATE oauth_clients SET member_id = 'bob' WHERE client_id = $1`, [clientId]);
      expect(await liveClientReadSources(e, { client_id: clientId, source_id: "person-alice", federated_read: null })).not.toContain("m-alice-mailbox");

      await expect(collect(e, "group-staff", ["m-alice-mailbox"])).rejects.toThrow();

      await createAccount(e, { sourceId: "m-alice-mailbox", provider: "google", services: ["gmail"], principalRef: "member:alice", accountLabel: "alice@example.test" });
      await createAccount(e, { sourceId: "m-ora-mailbox", provider: "google", services: ["gmail"], principalRef: "member:ora", accountLabel: "ora@example.test" });
      const aliceId = await ownerIdentity(e, { member: "alice", env: "" });
      expect(aliceId.identifiers).toEqual([{ kind: "connector_account", value: "alice@example.test", source_id: "m-alice-mailbox" }]);
      const oraId = await ownerIdentity(e, { env: "" });
      expect(oraId.identifiers).toEqual([{ kind: "connector_account", value: "ora@example.test", source_id: "m-ora-mailbox" }]);
      expect(oraId.skipped_sources).toEqual([{ source_id: "m-alice-mailbox", reason: "personal_source_of_other_member" }]);
      expect(await isOwnerConnectorSource(e, "m-alice-mailbox")).toBe(false);
      expect(await isOwnerConnectorSource(e, "m-ora-mailbox")).toBe(true);
    } finally {
      await db.close();
    }
  });
});

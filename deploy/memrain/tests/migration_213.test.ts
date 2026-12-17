import { describe, expect, it } from "bun:test";
import { runMigrationsSwitched, asSwitchedByTest } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { discoverMigrations, revertMigration, runMigrations } from "../src/core/migrate.ts";
import { registerSource } from "../src/core/sources.ts";
import { addMember } from "../src/core/members.ts";
import { ensureMemberSource, MEMBER_SOURCE_KINDS } from "../src/core/member-sources.ts";

const OPS = { actor: "ops", via: "cli" } as const;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`migration 213 (${name})`, () => {
  // Value: protects=a member holding a chat, meeting or github source of its own, an admin-consent state that names
  // no source and is bound to an admin session only, every connect state made before 213 reading as a connect, and
  // 213 reverting (refused while a member holds a kind 208 did not know) and reapplying cleanly;
  // fails_when=the kinds CHECK still refuses chat/meeting/github or accepts any other kind, an admin-consent state
  // can be bound to a member or name a source, a connect state can name no source, or the down file leaves the
  // purpose column, the nullable source or the wider CHECK behind.
  it("widens member source kinds, adds the admin-consent purpose, and reverts and reapplies", async () => {
    const db = await open();
    const e = db.storage.engine();
    const state = (opts: { purpose?: string; source?: string | null; admin?: string | null; member?: string | null; memberHash?: string | null }) => e.query(
      `INSERT INTO connector_oauth_states (state_hash, provider, source_id, principal_ref, admin_session_hash, member_id, member_session_hash,
         kek_id, nonce, pkce_verifier_enc, requested_scopes, redirect_uri, expires_at${opts.purpose === undefined ? "" : ", purpose"})
       VALUES ($1, 'microsoft', $2, 'p', $3, $4, $5, 'k', 'n', 'v', '{}', 'https://x.test/cb', now() + interval '10 minutes'${opts.purpose === undefined ? "" : ", $6"})`,
      [randomBytes(8).toString("hex"), opts.source === undefined ? "inbox" : opts.source, opts.admin === undefined ? "a" : opts.admin,
        opts.member ?? null, opts.memberHash ?? null, ...(opts.purpose === undefined ? [] : [opts.purpose])],
    );
    try {
      expect(Math.max(...discoverMigrations().map((m) => m.id))).toBe(227);
      expect([...MEMBER_SOURCE_KINDS]).toEqual(["mailbox", "calendar", "drive", "chat", "meeting", "github"]);
      await registerSource(e, { id: "inbox", kind: "mailbox", pathPrefix: "/inbox" });
      await addMember(e, "alice", {}, OPS);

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
      // Before 213: a connect state made the old way, and no member kind beyond mail, calendar and files.
      await state({});
      await expect(e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('inbox', 'alice', 'chat')`)).rejects.toThrow();
      expect((await runMigrationsSwitched(e)).applied.map((m) => m.id)).toEqual([213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      expect((await e.query(`SELECT purpose, source_id FROM connector_oauth_states`)).rows).toEqual([{ purpose: "connect", source_id: "inbox" }]);

      for (const kind of MEMBER_SOURCE_KINDS) expect(await e.transaction((tx) => ensureMemberSource(tx, "alice", kind))).toBe(`m-alice-${kind}`);
      await registerSource(e, { id: "odd", kind: "transcript", pathPrefix: "/odd" });
      await expect(e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('odd', 'alice', 'transcript')`)).rejects.toThrow();

      // An admin consent names no source and only ever an admin's session; a connect always names its source.
      await state({ purpose: "admin_consent", source: null });
      await expect(state({ purpose: "admin_consent", source: "inbox" })).rejects.toThrow();
      await expect(state({ purpose: "admin_consent", source: null, admin: null, member: "alice", memberHash: "h" })).rejects.toThrow();
      await expect(state({ purpose: "connect", source: null })).rejects.toThrow();
      await expect(state({ purpose: "other" })).rejects.toThrow();

      expect((await runMigrations(e)).applied).toEqual([]);

      // A member holding a kind 208 did not know keeps the down from running: the CHECK would no longer admit the row.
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
      await expect(revertMigration(e, 213)).rejects.toThrow("holds a chat, meeting or github source");
      await e.query(`DELETE FROM sources WHERE id IN ('m-alice-chat', 'm-alice-meeting', 'm-alice-github')`);
      await revertMigration(e, 213);
      await expect(e.query(`SELECT purpose FROM connector_oauth_states`)).rejects.toThrow();
      expect((await e.query(`SELECT count(*)::int AS n, count(source_id)::int AS named FROM connector_oauth_states`)).rows).toEqual([{ n: 1, named: 1 }]);
      await expect(state({ source: null })).rejects.toThrow();
      await expect(e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('odd', 'alice', 'meeting')`)).rejects.toThrow();
      expect((await e.query<{ kind: string }>(`SELECT kind FROM member_sources ORDER BY kind`)).rows.map((r) => r.kind)).toEqual(["calendar", "drive", "mailbox"]);

      expect((await runMigrationsSwitched(e)).applied.map((m) => m.id)).toEqual([213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });
});

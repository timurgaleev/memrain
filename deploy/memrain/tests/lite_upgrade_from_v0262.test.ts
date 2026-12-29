/**
 * A Lite v0.26.2 brain (migrations 1..196) upgraded by this build. The rows a
 * v0.26.2 install holds are seeded with plain SQL; the real migrator then runs
 * to the head, switching the brain to collections right before 221
 * (core/legacy-access-switch.ts). Every credential is read again through the
 * real token verifier and must read exactly what v0.26.2 gave it: its source
 * list (or the whole brain when it names none), nothing when v0.26.2 refused
 * it, and owner-only sources only when it reads as the owner. A brain the
 * switch cannot reproduce is refused, and the database stays at 220 untouched.
 * PGLite always; Postgres too when MEMRAIN_TEST_POSTGRES_URL is set.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGliteEngine } from "../src/core/engine/pglite.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { Storage } from "../src/core/storage.ts";
import { runMigrations } from "../src/core/migrate.ts";
import { OAuthProvider, type OAuthClientInfo } from "../src/core/oauth-provider.ts";
import { effectiveReadSourceIds, isNoSourceSentinel, type AuthInfo } from "../src/core/auth-info.ts";
import { callerIsOwner, readBrainAccess } from "../src/core/caller-access.ts";
import { narrowOwnerOnlyScope } from "../src/core/owner-only.ts";
import { LegacyAccessSwitchError } from "../src/core/legacy-access-switch.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { pgTestEngine } from "./helpers/pg-test-engine.ts";
import { migrationsThrough } from "./helpers/migration-120.ts";

setDefaultTimeout(120_000);

const PG_URL = process.env.MEMRAIN_TEST_POSTGRES_URL;
const POSTGRES_ONLY = process.env.MEMRAIN_TEST_POSTGRES_ONLY === "1";
const LITE_LAST = 196;
const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

interface Opened {
  engine: Engine;
  /** Postgres only: a second engine on the same database, as a second process would hold. */
  second?: () => Engine;
  close: () => Promise<void>;
}

async function migrateThrough(e: Engine, last: number): Promise<void> {
  const through = migrationsThrough(last);
  try {
    await runMigrations(e, through.dir);
  } finally {
    through.cleanup();
  }
}

async function openPglite(): Promise<Opened> {
  const tmp = mkdtempSync(join(tmpdir(), "lite-v0262-"));
  // The sharded runner's template is migrated to the head; this database must start at v0.26.2.
  const template = process.env.MEMRAIN_TEST_PGLITE_TEMPLATE;
  delete process.env.MEMRAIN_TEST_PGLITE_TEMPLATE;
  const engine = new PGliteEngine({ dbPath: join(tmp, "db") });
  try {
    await engine.ready();
  } finally {
    if (template !== undefined) process.env.MEMRAIN_TEST_PGLITE_TEMPLATE = template;
  }
  return { engine, close: async () => { await engine.close(); rmSync(tmp, { recursive: true, force: true }); } };
}

async function openPostgres(baseUrl: string): Promise<Opened> {
  const name = `lite_v0262_${process.pid}_${Math.floor(Math.random() * 1e9)}`;
  const admin = pgTestEngine({ url: baseUrl, max: 1 });
  await admin.exec(`CREATE DATABASE ${name}`);
  await admin.close();
  const u = new URL(baseUrl);
  u.pathname = `/${name}`;
  const engine = pgTestEngine({ url: u.toString(), max: 2 });
  await engine.ready();
  return {
    engine,
    second: () => pgTestEngine({ url: u.toString(), max: 2 }),
    close: async () => {
      await engine.close();
      const a = pgTestEngine({ url: baseUrl, max: 1 });
      try {
        await a.exec(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await a.close();
      }
    },
  };
}

const ENGINES: Array<{ name: string; open: () => Promise<Opened> }> = [
  ...(PG_URL && POSTGRES_ONLY ? [] : [{ name: "PGLite", open: openPglite }]),
  ...(PG_URL ? [{ name: "Postgres", open: () => openPostgres(PG_URL) }] : []),
];

/** Bearer → what v0.26.2 let it read (worked out by hand from that release's rules); null: v0.26.2 refused it. */
const PATS: Record<string, { member: string | null; minTrust: string | null; sources: string[] | null; reads: string[] | null }> = {
  // No source list: v0.26.2 pins it to 'default'.
  "pat-plain": { member: null, minTrust: null, sources: null, reads: ["default"] },
  "pat-scoped": { member: null, minTrust: null, sources: ["default", "work"], reads: ["default", "work"] },
  // Unbound, so not the owner: the owner-only source it lists stays closed.
  "pat-mail-unbound": { member: null, minTrust: null, sources: ["default", "mail"], reads: ["default"] },
  "pat-owner": { member: "ora", minTrust: null, sources: ["default", "mail"], reads: ["default", "mail"] },
  // Accepted, yet reads nothing: its only source is owner-only and it is not the owner's.
  "pat-mail-only": { member: null, minTrust: null, sources: ["mail"], reads: [] },
  // v0.26.2 refused both: bound to a member that is not the owner, and carrying a read floor.
  "pat-bob": { member: "bob", minTrust: null, sources: ["default", "work"], reads: null },
  "pat-floor": { member: null, minTrust: "member", sources: ["default", "work"], reads: null },
};
/**
 * OAuth access tokens of client-mode clients: one bound to the owner, one naming no source (the whole brain), and
 * two v0.26.2 refused (bound to a member that is not the owner; a read floor).
 */
const CLIENTS: Record<string, { member: string | null; source: string | null; minTrust?: string; reads: string[] | null }> = {
  "cl-owner": { member: "ora", source: "work", reads: ["work"] },
  "cl-open": { member: null, source: null, reads: ["default", "work"] },
  "cl-bob": { member: "bob", source: null, reads: null },
  "cl-floor": { member: null, source: "work", minTrust: "member", reads: null },
};
/**
 * Redeemed enrollments on the enrollment-mode client `cl-team`, each with a grant-bound access and refresh token:
 * one bound to the owner, one to a member that is not the owner (v0.26.2 refused it).
 */
const ENROLLMENTS: Record<string, { member: string; reads: string[] | null }> = {
  "enr-ok": { member: "ora", reads: ["default"] },
  "enr-bob": { member: "bob", reads: null },
};
/** Every bearer the fixture mints, with what v0.26.2 let it read. */
const BEARERS: Array<[string, string[] | null]> = [
  ...Object.entries(PATS).map(([n, p]) => [n, p.reads] as [string, string[] | null]),
  ...Object.entries(CLIENTS).map(([id, c]) => [`${id}-access`, c.reads] as [string, string[] | null]),
  ...Object.entries(ENROLLMENTS).map(([id, x]) => [`${id}-access`, x.reads] as [string, string[] | null]),
];
/** Refresh tokens → the client they rotate through, and whether v0.26.2 let the session go on. */
const REFRESH: Array<[string, string, boolean]> = [
  ...Object.entries(CLIENTS).map(([id, c]) => [`${id}-refresh`, id, c.reads !== null] as [string, string, boolean]),
  ...Object.entries(ENROLLMENTS).map(([id, x]) => [`${id}-refresh`, "cl-team", x.reads !== null] as [string, string, boolean]),
];
const bearer = (name: string) => `memrain_fixture_${name}`;

async function seedLiteBrain(
  e: Engine,
  clients: typeof CLIENTS = CLIENTS,
  pats: typeof PATS = PATS,
  enrollments: typeof ENROLLMENTS = ENROLLMENTS,
): Promise<void> {
  await e.exec(`
    INSERT INTO sources (id, kind, path_prefix, owner_only) VALUES ('work', 'other', '/work', false), ('mail', 'mailbox', 'mail:me', true);
    INSERT INTO members (id, status) VALUES ('ora', 'enabled'), ('bob', 'enabled');
    INSERT INTO config (key, value) VALUES ('access.owner_member', 'ora');
    INSERT INTO pages (slug, type, title, content_hash, markdown_body, source_id) VALUES
      ('notes/plan', 'note', 'Plan', 'h1', 'The plan for the lighthouse.', 'default'),
      ('work/roadmap', 'note', 'Roadmap', 'h2', 'Work roadmap.', 'work'),
      ('mail/private', 'note', 'Private', 'h3', 'Private ledger thread from the owner''s mailbox.', 'mail'),
      ('notes/junk', 'note', 'Junk', 'h4', 'Checking your browser before accessing example.com.', 'default');
    INSERT INTO documents (id, source_path, source_id, frontmatter) VALUES
      ('doc-junk', 'page://notes/junk', 'default', '{"quarantine":{"reason":"junk_pattern"}}'::jsonb),
      ('doc-held', 'mail://held', 'mail', '{"write_gate":{"binding":"b-held"}}'::jsonb);
    INSERT INTO write_gate_holds (source_id, document_id, target_ref, origin, reason_families, detector_version, binding)
      VALUES ('mail', 'doc-held', 'mail://held', 'external', ARRAY['ai_directive'], 'write-gate/v3', 'b-held');
  `);
  for (const [name, p] of Object.entries(pats)) {
    await e.query(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions, member_id, min_trust)
       VALUES ($1, $2, ARRAY['read','write'], $3::jsonb, $4, $5)`,
      [name, sha256(bearer(name)), JSON.stringify(p.sources ? { source_id: p.sources } : {}), p.member, p.minTrust],
    );
  }
  const exp = Math.floor(Date.now() / 1000) + 3600;
  for (const [id, c] of Object.entries(clients)) {
    await e.query(
      `INSERT INTO oauth_clients (client_id, client_name, grant_types, scope, source_id, federated_read, member_id, min_trust)
       VALUES ($1, $1, ARRAY['authorization_code','refresh_token'], 'read write', $2, $3::text[], $4, $5)`,
      [id, c.source, c.source ? [c.source] : [], c.member, c.minTrust ?? null],
    );
    for (const type of ["access", "refresh"]) {
      await e.query(
        `INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at) VALUES ($1, $2, $3, ARRAY['read','write'], $4)`,
        [sha256(bearer(`${id}-${type}`)), type, id, exp],
      );
    }
  }
  if (Object.keys(enrollments).length === 0) return;
  await e.query(
    `INSERT INTO oauth_clients (client_id, client_name, grant_types, scope, tenant_mode)
     VALUES ('cl-team', 'cl-team', ARRAY['authorization_code','refresh_token'], 'read write', 'enrollment')`,
  );
  for (const [id, x] of Object.entries(enrollments)) {
    await e.query(
      `INSERT INTO oauth_enrollments (id, code_hash, client_id, source_id, federated_read, expires_at, used_at, member_id)
       VALUES ($1, $2, 'cl-team', 'default', ARRAY['default'], now() + interval '1 day', now(), $3)`,
      [id, sha256(`code-${id}`), x.member],
    );
    for (const type of ["access", "refresh"]) {
      await e.query(
        `INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at, source_id, federated_read, grant_bound, grant_id, family_id)
         VALUES ($1, $2, 'cl-team', ARRAY['read','write'], $3, 'default', ARRAY['default'], true, $4, $5)`,
        [sha256(bearer(`${id}-${type}`)), type, exp, id, `fam-${id}`],
      );
    }
  }
}

/** What a verified bearer reads now: its grant, then the owner-only rule; null when the verifier refuses it. */
async function readsNow(e: Engine, provider: OAuthProvider, token: string): Promise<string[] | null> {
  let auth: AuthInfo;
  try {
    auth = { ...await provider.verifyAccessToken(token), isPublic: false };
  } catch {
    return null;
  }
  const brain = await readBrainAccess(e);
  const granted = narrowOwnerOnlyScope(effectiveReadSourceIds(auth), brain, !callerIsOwner(auth, brain)) ?? brain.allSources;
  return [...new Set(granted.filter((s) => !isNoSourceSentinel(s)))].sort();
}

/** Everything the switch could write, as JSON: unchanged means nothing was written. */
async function accessSnapshot(e: Engine): Promise<string> {
  const out: Record<string, unknown> = {};
  for (const [k, sql] of Object.entries({
    migrations: `SELECT max(id)::int AS id FROM migrations`,
    state: `SELECT model, revision::text AS revision, switched_by FROM access_state`,
    collections: `SELECT * FROM collections ORDER BY id`,
    grants: `SELECT collection_id, grantee_kind, grantee_id FROM collection_grants ORDER BY 1, 2, 3`,
    scopes: `SELECT credential_kind, credential_id, mode FROM credential_scopes ORDER BY 1, 2`,
    audit: `SELECT action, actor FROM collection_audit ORDER BY id`,
    revoked: `SELECT (SELECT array_agg(name ORDER BY name) FROM access_tokens WHERE revoked_at IS NOT NULL) AS pats,
                     (SELECT array_agg(client_id ORDER BY client_id) FROM oauth_clients WHERE deleted_at IS NOT NULL) AS clients,
                     (SELECT count(*)::int FROM oauth_tokens WHERE revoked_at IS NOT NULL) AS tokens`,
    placement: `SELECT id, collection_id FROM sources ORDER BY id`,
    lists: `SELECT to_regclass('group_sources')::text AS g, to_regclass('credential_read_shared')::text AS c`,
  })) out[k] = (await e.query(sql)).rows;
  return JSON.stringify(out);
}

for (const { name, open } of ENGINES) describe(`Lite v0.26.2 brain upgraded to the head (${name})`, () => {
  // Value: protects=every Lite v0.26.2 brain upgrades: migration 221 no longer refuses it, and no credential reads a
  // source more or less than it did; fails_when=the switch widens or narrows a credential, opens owner-only data to a
  // non-owner, or loses quarantine and write-gate state; why_new=the switch exists only in this build; seam=none
  it("switches to collections and every credential reads what it read before", async () => {
    const db = await open();
    const e = db.engine;
    try {
      await migrateThrough(e, LITE_LAST);
      await seedLiteBrain(e);
      const applied = (await runMigrations(e)).applied.map((m) => m.id);
      expect(applied[0]).toBe(LITE_LAST + 1);
      expect(applied.at(-1)).toBe(271);
      const state = (await e.query<{ model: string; switched_by: string }>(`SELECT model, switched_by FROM access_state`)).rows[0]!;
      expect(state).toEqual({ model: "collections", switched_by: "legacy-access-switch" });
      expect((await e.query(`SELECT action FROM collection_audit WHERE action = 'switch' AND actor = 'legacy-access-switch'`)).rows).toHaveLength(1);

      // Refused by v0.26.2: the verifier refuses them now too, because the switch revoked them.
      const provider = new OAuthProvider({ engine: e });
      for (const [token, want] of BEARERS) {
        expect({ token, reads: await readsNow(e, provider, bearer(token)) }).toEqual({ token, reads: want });
      }
      const switched = await e.query<{ after: { revoked: string[] } }>(`SELECT after FROM collection_audit WHERE action = 'switch'`);
      expect(switched.rows[0]!.after.revoked).toEqual([
        "an OAuth token of client cl-bob", "an OAuth token of client cl-bob", "an OAuth token of client cl-floor",
        "an OAuth token of client cl-floor", "an OAuth token of client cl-team", "an OAuth token of client cl-team",
        "client cl-bob", "client cl-floor", "enrollment enr-bob", "token pat-bob", "token pat-floor",
      ]);
      expect((await e.query(`SELECT id FROM oauth_enrollments WHERE revoked_at IS NOT NULL ORDER BY id`)).rows).toEqual([{ id: "enr-bob" }]);
      expect((await e.query(`SELECT count(*)::int AS n FROM oauth_tokens WHERE grant_id = 'enr-bob' AND revoked_at IS NULL`)).rows)
        .toEqual([{ n: 0 }]);
      expect((await e.query(`SELECT count(*)::int AS n FROM oauth_tokens WHERE grant_id = 'enr-ok' AND revoked_at IS NULL`)).rows)
        .toEqual([{ n: 2 }]);

      // Refresh through the real rotation: a session v0.26.2 refused cannot rotate; an accepted one rotates and the
      // new access token reads what the old one did.
      for (const [token, clientId, accepted] of REFRESH) {
        if (!accepted) {
          // A revoked client is no longer served by getClient; rotation only names the client id.
          await expect(provider.exchangeRefreshToken({ client_id: clientId } as OAuthClientInfo, bearer(token))).rejects.toThrow();
          continue;
        }
        const client = await provider.getClient(clientId);
        expect({ token, client: client?.client_id }).toEqual({ token, client: clientId });
        const rotated = await provider.exchangeRefreshToken(client!, bearer(token));
        const was = BEARERS.find(([t]) => t === token.replace(/-refresh$/, "-access"))![1];
        expect({ token, reads: await readsNow(e, provider, rotated.access_token) }).toEqual({ token, reads: was });
      }
      expect((await e.query(`SELECT name FROM access_tokens WHERE revoked_at IS NOT NULL ORDER BY name`)).rows)
        .toEqual([{ name: "pat-bob" }, { name: "pat-floor" }]);
      expect((await e.query(`SELECT client_id FROM oauth_clients WHERE deleted_at IS NOT NULL ORDER BY client_id`)).rows)
        .toEqual([{ client_id: "cl-bob" }, { client_id: "cl-floor" }]);

      const storage = new Storage(e);
      // A write through the path a client uses (verify, then dispatch): allowed where v0.26.2 accepted the key, except
      // for the client that names no source: it has nowhere to write until `auth rescope-client` gives it one.
      // Keyword-only, so the page index never reaches for an embedding provider.
      const keywordOnly = process.env.MEMRAIN_KEYWORD_ONLY;
      process.env.MEMRAIN_KEYWORD_ONLY = "1";
      // pat-mail-only names only an owner-only source as its write source: whether it may write there is decided by
      // dispatch rules the switch does not touch, so it is left out.
      const writers = BEARERS.filter(([t]) => t !== "pat-mail-only");
      try { for (const [token, want] of writers) {
        let outcome: string;
        try {
          const authInfo = { ...await provider.verifyAccessToken(bearer(token)), isPublic: false };
          const r = await dispatchTool(storage, { name: "page_put", arguments: { slug: `notes/w-${token}`, markdown_body: `Written by ${token}.` } }, { authInfo });
          outcome = r.isError === true ? `refused: ${r.content[0]!.text}` : "written";
        } catch (err) {
          outcome = `auth refused: ${err instanceof Error ? err.message : String(err)}`;
        }
        expect({ token, outcome }).toEqual({ token, outcome: want === null ? expect.stringMatching(/^auth refused/)
          : token === "cl-open-access" ? expect.stringContaining("no write source is granted") : "written" });
      } } finally {
        if (keywordOnly === undefined) delete process.env.MEMRAIN_KEYWORD_ONLY;
        else process.env.MEMRAIN_KEYWORD_ONLY = keywordOnly;
      }
      expect((await e.query(`SELECT slug FROM pages WHERE slug LIKE 'notes/w-%' ORDER BY slug`)).rows.map((r) => (r as { slug: string }).slug))
        .toEqual(writers.filter(([t, w]) => w !== null && t !== "cl-open-access").map(([t]) => `notes/w-${t}`).sort());
      const call = async (token: string, tool: string, args: Record<string, unknown>) => {
        const authInfo = { ...await provider.verifyAccessToken(bearer(token)), isPublic: false };
        const r = await dispatchTool(storage, { name: tool, arguments: args }, { authInfo });
        return { isError: r.isError === true, text: r.content[0]!.text };
      };
      // Owner-only stays closed to a non-owner and open to the owner.
      const hidden = await call("pat-mail-unbound", "page_get", { slug: "mail/private", source_id: "mail" });
      expect(hidden.isError).toBe(true);
      expect(hidden.text).not.toContain("Private ledger thread");
      expect((await call("pat-owner", "page_get", { slug: "mail/private", source_id: "mail" })).text).toContain("Private ledger thread");
      // Quarantine stays hidden from a credential's read.
      const junk = await call("pat-plain", "page_get", { slug: "notes/junk" });
      expect(junk.text).toContain("page_quarantined");
      expect(junk.text).not.toContain("Checking your browser");
      expect((await call("pat-plain", "page_get", { slug: "notes/plan" })).text).toContain("The plan for the lighthouse.");
      // The write-gate hold is untouched.
      expect((await e.query(`SELECT decision FROM write_gate_holds WHERE document_id = 'doc-held'`)).rows).toEqual([{ decision: null }]);

      expect((await runMigrations(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=two processes upgrading one brain at once (serve and a CLI) switch it once: the migrations lock
  // covers the switch and 221 together, so the second finds 221 done; fails_when=both run the switch, or the loser
  // fails on rows the winner wrote; why_new=as above; seam=none
  it("switches once when two runners race", async () => {
    const db = await open();
    if (!db.second) {
      await db.close();
      return; // PGLite serves one connection: nothing races.
    }
    const other = db.second();
    try {
      await migrateThrough(db.engine, LITE_LAST);
      await seedLiteBrain(db.engine);
      await other.ready();
      const [a, b] = await Promise.all([runMigrations(db.engine), runMigrations(other)]);
      expect([...a.applied, ...b.applied].filter((m) => m.id === 221)).toHaveLength(1);
      expect((await db.engine.query(`SELECT 1 FROM collection_audit WHERE action = 'switch'`)).rows).toHaveLength(1);
      expect((await db.engine.query<{ model: string }>(`SELECT model FROM access_state`)).rows[0]!.model).toBe("collections");
    } finally {
      await other.close();
      await db.close();
    }
  });

  // Value: protects=the common Lite brain, where every reading credential reads the same sources: they land in one
  // open collection and the credentials read every open collection, so a key made later can be given the brain the
  // same way; what only the owner read stays restricted; fails_when=the shared sources end up restricted, or the
  // owner-only source in the open collection; why_new=as above; seam=none
  it("puts what every credential reads in one open collection", async () => {
    const db = await open();
    const e = db.engine;
    try {
      await migrateThrough(e, LITE_LAST);
      await seedLiteBrain(e, {}, { "pat-plain": PATS["pat-plain"]!, "pat-owner": PATS["pat-owner"]! }, {});
      await runMigrations(e);
      const rows = async (sql: string) => (await e.query(sql)).rows;
      expect(await rows(`SELECT c.id, c.display_name, c.visibility, array_agg(s.id ORDER BY s.id) AS sources
                           FROM collections c JOIN sources s ON s.collection_id = c.id GROUP BY c.id ORDER BY c.id`)).toEqual([
        { id: "c-1", display_name: "Personal", visibility: "open", sources: ["default"] },
        { id: "c-2", display_name: "Collection 2", visibility: "restricted", sources: ["mail"] },
      ]);
      expect(await rows(`SELECT collection_id, grantee_kind, grantee_id FROM collection_grants ORDER BY 1`))
        .toEqual([{ collection_id: "c-2", grantee_kind: "token", grantee_id: "pat-owner" }]);
      expect(await rows(`SELECT credential_id, mode FROM credential_scopes ORDER BY 1`))
        .toEqual([{ credential_id: "pat-owner", mode: "all_open" }, { credential_id: "pat-plain", mode: "all_open" }]);
      const provider = new OAuthProvider({ engine: e });
      expect(await readsNow(e, provider, bearer("pat-plain"))).toEqual(["default"]);
      expect(await readsNow(e, provider, bearer("pat-owner"))).toEqual(["default", "mail"]);
    } finally { await db.close(); }
  });

  // Value: protects=a brain the switch cannot reproduce is refused with the credential named, and nothing is written:
  // the database stays at 220 on the legacy model; fails_when=the switch commits a widened read, or a refusal leaves a
  // half-written collection or a recorded 221; why_new=as above; seam=none (a real unprovable brain)
  it("refuses a brain it cannot reproduce, and leaves it at 220 untouched", async () => {
    const db = await open();
    const e = db.engine;
    try {
      await migrateThrough(e, LITE_LAST);
      // Another member holds 'work' as its personal source. Only that member's personal collection may hold it, so
      // the owner's keys that read it on v0.26.2 cannot keep it: the switch must stop.
      await seedLiteBrain(e);
      await e.query(`UPDATE members SET personal_source_id = 'work' WHERE id = 'bob'`);
      await migrateThrough(e, 220);
      const before = await accessSnapshot(e);
      let err: unknown;
      try {
        await runMigrations(e);
      } catch (x) {
        err = x;
      }
      expect(err).toBeInstanceOf(LegacyAccessSwitchError);
      const msg = (err as Error).message;
      expect(msg).toContain("token pat-scoped: read default, work; would read default");
      expect(msg).toContain("client cl-owner: read work; would read nothing");
      expect(msg).toContain("stays at migration 220");
      expect(msg).not.toContain("pat-plain");
      expect(await accessSnapshot(e)).toBe(before);
      expect(JSON.parse(before).state).toEqual([{ model: "legacy", revision: expect.any(String), switched_by: null }]);
    } finally { await db.close(); }
  });
});

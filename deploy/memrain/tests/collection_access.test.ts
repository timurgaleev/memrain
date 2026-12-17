/**
 * The collections rule (core/collection-access.ts): the pure read set and
 * ceiling, the member-isolation invariants over random brains (I1, I2), the
 * one-statement resolver held equal to the pure rule, the revision-checked
 * cache, the two follow-ups of migration 218 (a revoked credential bumps the
 * revision; an owner change re-checks every placement), and what it costs at
 * 200 members.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { revertMigration } from "../src/core/migrate.ts";
import { countQueries } from "./helpers/query-count.ts";
import { registerSource } from "../src/core/sources.ts";
import type { MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { credentialReadSets } from "../src/core/unread-sources.ts";
import {
  collectionCeiling,
  CollectionReadCache,
  collectionReadCacheFor,
  collectionReads,
  collectionReadSet,
  collectionSources,
  grantKey,
  readCollectionRows,
  readCredentialCollections,
  type CollectionRows,
} from "../src/core/collection-access.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(180_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };

function rows(spec: {
  collections: Array<[string, "open" | "restricted", string?]>;
  placement: Record<string, string>;
  grants?: Array<[string, string, string]>;
  scopes?: Record<string, "all_open" | "selected">;
  groups?: Record<string, string[]>;
  owner?: string | null;
  ownerReads?: boolean;
}): CollectionRows {
  return {
    collections: new Map(spec.collections.map(([id, visibility, personal]) => [id, { visibility, personal: personal ?? null }])),
    placement: new Map(Object.entries(spec.placement)),
    grants: new Set((spec.grants ?? []).map(([c, kind, id]) => grantKey(c, { kind, id }))),
    scopes: new Map(Object.entries(spec.scopes ?? {})),
    memberGroups: new Map(Object.entries(spec.groups ?? {})),
    owner: spec.owner === undefined ? "tom" : spec.owner,
    ownerReadsMembers: spec.ownerReads ?? false,
  };
}

const BRAIN = {
  collections: [["personal", "open"], ["work", "restricted"], ["team", "restricted"], ["personal-alice", "restricted", "alice"], ["personal-bob", "restricted", "bob"]] as Array<[string, "open" | "restricted", string?]>,
  placement: { notes: "personal", mail: "personal", sp: "work", wiki: "team", "person-alice": "personal-alice", "person-bob": "personal-bob" },
  groups: { alice: ["team"] },
};

/** Deterministic PRNG (mulberry32), so a failing property names its seed. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A random brain: members m0..m(n-1) (m0 the owner), groups, open/restricted/personal collections, any grant at all. */
function randomRows(seed: number, n = 60) {
  const r = rng(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const members = Array.from({ length: n }, (_, i) => `m${i}`);
  const groups = Array.from({ length: 10 }, (_, i) => `g${i}`);
  const collections: Array<[string, "open" | "restricted", string?]> = [];
  for (let i = 0; i < 15; i++) collections.push([`c${i}`, r() < 0.4 ? "open" : "restricted"]);
  for (const m of members.slice(1)) collections.push([`personal-${m}`, "restricted", m]);
  const placement: Record<string, string> = {};
  for (let i = 0; i < 120; i++) placement[`s${i}`] = pick(collections)[0];
  const creds = Array.from({ length: 50 }, (_, i) => ({ kind: "token" as const, id: `k${i}`, member: r() < 0.2 ? null : pick(members) }));
  // Forged rows included: a personal collection granted to a group or another member's key (the trigger would refuse them).
  const grants: Array<[string, string, string]> = [];
  for (let i = 0; i < 200; i++) grants.push([pick(collections)[0], "group", pick(groups)]);
  for (let i = 0; i < 300; i++) grants.push([pick(collections)[0], "token", pick(creds).id]);
  const scopes: Record<string, "all_open" | "selected"> = {};
  for (const c of creds) if (r() < 0.8) scopes[`token:${c.id}`] = r() < 0.5 ? "all_open" : "selected";
  const groupsOf: Record<string, string[]> = {};
  for (const m of members) groupsOf[m] = groups.filter(() => r() < 0.2);
  return { members, creds, rows: rows({ collections, placement, grants, scopes, groups: groupsOf, owner: "m0", ownerReads: r() < 0.3 }) };
}

describe("collection rule (pure)", () => {
  // Value: protects=the read rule's cases one by one (all-open, a grant, a missing scope row, a member's ceiling,
  // a group grant with no credential grant, a forged grant outside the ceiling, unbound, owner_reads_members);
  // fails_when=any branch of scope ∩ ceiling is wrong, e.g. a group grant reaches every credential of its members.
  it("reads scope ∩ ceiling", () => {
    const base = { ...BRAIN, grants: [["team", "group", "team"]] as Array<[string, string, string]> };
    const at = (extra: Partial<Parameters<typeof rows>[0]>, cred: { id: string; member: string | null }) =>
      collectionReadSet(rows({ ...base, ...extra, grants: [...base.grants, ...(extra.grants ?? [])] }), { kind: "token", ...cred });
    expect(at({ scopes: { "token:k": "all_open" } }, { id: "k", member: "tom" })).toEqual(["mail", "notes"]);
    expect(at({ scopes: { "token:k": "all_open" }, grants: [["work", "token", "k"]] }, { id: "k", member: "tom" })).toEqual(["mail", "notes", "sp"]);
    expect(at({ scopes: { "token:k": "selected" }, grants: [["work", "token", "k"]] }, { id: "k", member: "tom" })).toEqual(["sp"]);
    // No scope row: nothing, whatever is granted (fail closed).
    expect(at({ grants: [["work", "token", "k"]] }, { id: "k", member: "tom" })).toEqual([]);
    expect(at({}, { id: "k", member: "tom" })).toEqual([]);
    // A member: the group raises the ceiling only; the credential needs its own grant.
    expect(at({ scopes: { "token:a": "all_open" } }, { id: "a", member: "alice" })).toEqual([]);
    const sel = { "token:a": "selected", "token:b": "selected", "token:o": "selected" } as const;
    expect(at({ scopes: sel, grants: [["team", "token", "a"], ["personal-alice", "token", "a"]] }, { id: "a", member: "alice" })).toEqual(["person-alice", "wiki"]);
    expect(at({ scopes: sel, grants: [["work", "token", "a"], ["personal-bob", "token", "a"]] }, { id: "a", member: "alice" })).toEqual([]);
    expect(at({ scopes: sel, grants: [["team", "token", "b"]] }, { id: "b", member: "bob" })).toEqual([]);
    // Unbound reads as the owner; a personal collection only while the owner reads members.
    expect(at({ scopes: { "token:u": "all_open" }, grants: [["personal-alice", "token", "u"]] }, { id: "u", member: null })).toEqual(["mail", "notes"]);
    expect(at({ ownerReads: true, scopes: sel, grants: [["personal-alice", "token", "o"]] }, { id: "o", member: "tom" })).toEqual(["person-alice"]);
    expect(at({ owner: null, scopes: { "token:a": "all_open" }, grants: [["team", "token", "a"]] }, { id: "a", member: "alice" })).toEqual(["wiki"]);
  });

  // Value: protects=I1 and I2 over 30 random 60-member brains with forged grants: no member's ceiling holds another
  // member's personal collection, the owner's only while owner_reads_members is on, and every credential reads
  // inside its member's ceiling; fails_when=a group, a forged grant or the unbound path leaks a personal collection.
  it("keeps every member inside its own ceiling (I1, I2)", () => {
    for (let seed = 1; seed <= 30; seed++) {
      const { members, creds, rows: rs } = randomRows(seed);
      for (const m of members) {
        const foreign = [...collectionCeiling(rs, m)].filter((c) => {
          const p = rs.collections.get(c)!.personal;
          return p !== null && p !== m;
        });
        expect({ seed, m, foreign }).toEqual({ seed, m, foreign: m === rs.owner && rs.ownerReadsMembers ? foreign : [] });
      }
      for (const c of creds) {
        const cap = new Set(collectionSources(rs, collectionCeiling(rs, c.member)));
        const outside = collectionReadSet(rs, c).filter((s) => !cap.has(s));
        expect({ seed, c: c.id, outside }).toEqual({ seed, c: c.id, outside: [] });
      }
    }
  });

  // Value: protects=one cache per engine: two brains in one process with the same credential name, member and
  // revision number each get their own read set; fails_when=the cache is process-global, so one brain's tenant
  // reads are served to another's request.
  it("keeps each engine's read sets apart", async () => {
    const fake = (reads: string[]) => ({ query: async () => ({ rows: [{ revision: "5", reads }] }) }) as unknown as Engine;
    const a = fake(["a-only"]);
    const b = fake(["b-only"]);
    const cred = { kind: "token" as const, id: "k", member: null };
    expect(await collectionReads(a, cred, 5)).toEqual(["a-only"]);
    expect(await collectionReads(b, cred, 5)).toEqual(["b-only"]);
    expect(collectionReadCacheFor(a).get("token:k:", 5)).toEqual(["a-only"]);
  });

  // Value: protects=the cache: a hit needs the exact revision, a moved revision misses, and the oldest entry goes
  // past the cap; fails_when=a stale revision is served or the cache grows without bound.
  it("serves a read set only at its revision, within its cap", () => {
    const cache = new CollectionReadCache(3);
    cache.set("a", 5, ["x"]);
    expect(cache.get("a", 5)).toEqual(["x"]);
    expect(cache.get("a", 6)).toBeUndefined();
    expect(cache.get("a", 4)).toBeUndefined();
    cache.set("b", 5, []);
    cache.set("c", 5, []);
    cache.set("d", 5, []);
    expect(cache.size).toBe(3);
    expect(cache.get("a", 5)).toBeUndefined();
    expect(cache.get("d", 5)).toEqual([]);
  });
});

async function mintToken(e: Engine, name: string, source: string, member: string | null): Promise<string> {
  const token = `memrain_test_${name}`;
  await e.query(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions, member_id) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb, $4)`,
    [name, createHash("sha256").update(token).digest("hex"), { source_id: source }, member],
  );
  return token;
}

async function revision(e: Engine): Promise<number> {
  return Number((await e.query<{ r: string }>(`SELECT revision::text AS r FROM access_state`)).rows[0]!.r);
}

/** Write a random brain's rows into the database, triggers on: personal grants only where the guard allows them. */
async function seedRandom(e: Engine, seed: number): Promise<ReturnType<typeof randomRows>> {
  const world = randomRows(seed, 30);
  const { rows: rs, members, creds } = world;
  await e.query(`INSERT INTO members (id) SELECT unnest($1::text[])`, [members]);
  await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_member', 'm0'), ('access.owner_reads_members', $1)`, [rs.ownerReadsMembers ? "1" : "0"]);
  await e.query(`INSERT INTO groups (id) SELECT DISTINCT unnest($1::text[])`, [[...rs.memberGroups.values()].flat().concat("g0")]);
  for (const [m, gs] of rs.memberGroups) if (gs.length) await e.query(`INSERT INTO group_members (group_id, member_id) SELECT unnest($1::text[]), $2`, [gs, m]);
  for (const [id, c] of rs.collections) {
    await e.query(`INSERT INTO collections (id, display_name, visibility, personal_member_id, actor, via) VALUES ($1, $1, $2, $3, 'ops', 'cli')`, [id, c.visibility, c.personal]);
  }
  // Personal collections hold their member's own personal source; the rest go where the seed put them.
  for (const [src, c] of rs.placement) {
    const personal = rs.collections.get(c)!.personal;
    await registerSource(e, { id: src, kind: "other", pathPrefix: `/${src}` });
    if (personal !== null) await e.query(`UPDATE members SET personal_source_id = $1 WHERE id = $2 AND personal_source_id IS NULL`, [src, personal]);
    const held = (await e.query<{ h: string[] }>(`SELECT memrain_source_holders($1) AS h`, [src])).rows[0]!.h;
    if (personal === null || (held.length === 1 && held[0] === personal)) await e.query(`UPDATE sources SET collection_id = $2 WHERE id = $1`, [src, c]);
  }
  for (const c of creds) await mintToken(e, c.id, "s0", c.member);
  for (const [key, mode] of rs.scopes) {
    await e.query(`INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ('token', $1, $2, 'ops', 'cli')`, [key.slice("token:".length), mode]);
  }
  for (const g of rs.grants) {
    const [c, kind, id] = g.split("\0");
    try {
      await e.query(`INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ($1, $2, $3, 'ops', 'cli') ON CONFLICT DO NOTHING`, [c, kind, id]);
    } catch {
      // The guard refused a forged personal grant; the pure property test covers those.
    }
  }
  await e.query(`UPDATE access_state SET model = 'collections'`);
  return world;
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`collection resolver (${name})`, () => {
  // Value: protects=one rule: the verifier's single statement answers exactly what the pure rule answers over the
  // rows the batched callers read, for every credential of a random 30-member brain, forged non-personal grants
  // outside a member's ceiling included; fails_when=the SQL and the TypeScript rule drift apart.
  it("answers in one statement what the pure rule answers", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const { creds } = await seedRandom(e, 7);
      const rs = await readCollectionRows(e);
      expect(rs.state).toEqual({ model: "collections", revision: await revision(e) });
      let differing = 0;
      for (const c of creds) {
        const counted = await countQueries(e, () => readCredentialCollections(e, c));
        expect(counted.count).toBe(1);
        expect(counted.result.revision).toBe(await revision(e));
        if (JSON.stringify(counted.result.reads) !== JSON.stringify(collectionReadSet(rs, c))) differing++;
      }
      expect(differing).toBe(0);
      expect(creds.some((c) => collectionReadSet(rs, c).length > 0)).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=C1 follow-up 1: revoking a token or an enrollment, or deleting a client, moves the revision in
  // its own transaction; fails_when=a revoked credential's cached read set or a preview could survive its revoke.
  it("bumps the revision when a credential is revoked", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "s1", kind: "other", pathPrefix: "/s1" });
      await e.query(`INSERT INTO access_tokens (name, token_hash, scopes) VALUES ('k', 'h-k', ARRAY['read'])`);
      await e.query(`INSERT INTO oauth_clients (client_id, client_name) VALUES ('c', 'C')`);
      await e.query(
        `INSERT INTO oauth_enrollments (id, code_hash, client_id, source_id, federated_read, expires_at) VALUES ('en', 'h', 'c', 's1', ARRAY['s1'], now() + interval '1 day')`,
      );
      for (const sql of [
        `UPDATE access_tokens SET revoked_at = now() WHERE name = 'k'`,
        `UPDATE oauth_enrollments SET revoked_at = now() WHERE id = 'en'`,
        `UPDATE oauth_clients SET deleted_at = now() WHERE client_id = 'c'`,
      ]) {
        const before = await revision(e);
        await e.query(sql);
        expect({ sql, bumped: (await revision(e)) > before }).toEqual({ sql, bumped: true });
      }
      const before = await revision(e);
      await e.query(`UPDATE access_tokens SET last_used_at = now() WHERE name = 'k'`);
      expect(await revision(e)).toBe(before);
    } finally { await db.close(); }
  });

  // Value: protects=C1 follow-up 2: an owner change re-checks every placement at commit (raw SQL that leaves the
  // old owner's source in an open collection, or the new owner's in its personal one, is refused), and the CLI
  // owner change settles both in the same transaction; fails_when=a member's source stays readable by every
  // all-open credential after the owner moved, or the owner change cannot be made at all.
  it("re-checks placements when the owner changes", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      // Built as the switch found the brain: members added before it, then the collections written by hand.
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      for (const id of ["person-tom", "person-alice", "tom-mail"]) await registerSource(e, { id, kind: "other", pathPrefix: `/${id}` });
      await seedMember(e, "tom", { personalSource: "person-tom" }, OPS);
      await e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('tom-mail', 'tom', 'mailbox')`);
      await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_member', 'tom')`);
      await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
      await e.query(`UPDATE access_state SET model = 'collections'`);
      await e.query(
        `INSERT INTO collections (id, display_name, visibility, personal_member_id, actor, via) VALUES
           ('personal', 'Personal', 'open', NULL, 'ops', 'cli'), ('personal-alice', 'Alice', 'restricted', 'alice', 'ops', 'cli')`,
      );
      await e.query(`UPDATE sources SET collection_id = 'personal' WHERE id = 'person-tom'`);
      await e.query(`UPDATE sources SET collection_id = 'personal-alice' WHERE id = 'person-alice'`);

      await expect(e.query(`UPDATE config SET value = 'alice' WHERE key = 'access.owner_member'`)).rejects.toThrow("collection_guard");
      expect((await e.query<{ value: string }>(`SELECT value FROM config WHERE key = 'access.owner_member'`)).rows[0]!.value).toBe("tom");

      const before = await revision(e);
      await setOwner(e, "alice");
      const placed = await e.query<{ id: string; collection_id: string | null }>(
        `SELECT id, collection_id FROM sources WHERE id IN ('person-tom', 'person-alice', 'tom-mail') ORDER BY id`);
      // The old owner's unplaced connector source lands in its personal collection too, so its own keys keep it.
      expect(placed.rows).toEqual([
        { id: "person-alice", collection_id: null },
        { id: "person-tom", collection_id: "personal-tom" },
        { id: "tom-mail", collection_id: "personal-tom" },
      ]);
      expect(await revision(e)).toBeGreaterThan(before);
    } finally { await db.close(); }
  });

  // Value: protects=the budget at team scale: 200 members, 120 sources, 50 credentials, 40 collections, 10 groups.
  // The resolver is one statement per credential, a cached read set adds none (the verifier sends exactly the legacy
  // count on a hit and one more on a miss), and the readership stays at its two statements;
  // fails_when=the hot path grows a statement per member, group or collection, or the cache never hits.
  it("costs one statement on a miss and none on a hit at 200 members", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const members = Array.from({ length: 200 }, (_, i) => `m${String(i).padStart(3, "0")}`);
      await e.query(`INSERT INTO sources (id, kind, path_prefix) SELECT 's' || i, 'other', '/s' || i FROM generate_series(0, 119) i`);
      await e.query(`INSERT INTO members (id) SELECT unnest($1::text[])`, [members]);
      await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_member', 'm000')`);
      await e.query(`INSERT INTO groups (id) SELECT 'g' || i FROM generate_series(0, 9) i`);
      await e.query(`INSERT INTO group_members (group_id, member_id) SELECT 'g' || (i % 10), m FROM unnest($1::text[]) WITH ORDINALITY u(m, i)`, [members]);
      await e.query(
        `INSERT INTO collections (id, display_name, visibility, actor, via)
         SELECT 'c' || i, 'C' || i, CASE WHEN i < 10 THEN 'open' ELSE 'restricted' END, 'ops', 'cli' FROM generate_series(0, 39) i`);
      await e.query(`UPDATE sources SET collection_id = 'c' || (substr(id, 2)::int % 40) WHERE id ~ '^s[0-9]+$'`);
      await e.query(`INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) SELECT 'c' || (10 + i), 'group', 'g' || i, 'ops', 'cli' FROM generate_series(0, 9) i`);
      const creds = Array.from({ length: 50 }, (_, i) => ({ name: `k${i}`, member: i < 10 ? "m000" : members[i * 3]! }));
      for (const c of creds) await mintToken(e, c.name, "s0", c.member);
      await e.query(`INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) SELECT 'token', 'k' || i, 'all_open', 'ops', 'cli' FROM generate_series(0, 49) i`);
      await e.query(
        `INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via)
         SELECT 'c' || (10 + i % 30), 'token', 'k' || i, 'ops', 'cli' FROM generate_series(0, 49) i`);
      const p = new OAuthProvider({ engine: e });
      const verify = (c: { name: string }) => p.verifyAccessToken(`memrain_test_${c.name}`);

      // Warm once: the first verify of a token also stamps last_used_at, at most once a minute.
      for (const c of creds) await verify(c);

      collectionReadCacheFor(e).clear();
      const timings: number[] = [];
      let missStatements = 0;
      for (const c of creds) {
        const t0 = performance.now();
        const miss = await countQueries(e, () => verify(c));
        timings.push(performance.now() - t0);
        missStatements = Math.max(missStatements, miss.count);
        expect({ c: c.name, extra: miss.sql.filter((s) => s.includes("credential_scopes")).length }).toEqual({ c: c.name, extra: 1 });
      }
      let hitStatements = 0;
      for (const c of creds) {
        const hit = await countQueries(e, () => verify(c));
        hitStatements = Math.max(hitStatements, hit.count);
        expect({ c: c.name, extra: hit.sql.filter((s) => s.includes("credential_scopes")).length }).toEqual({ c: c.name, extra: 0 });
      }
      const miss20 = (await (async () => { collectionReadCacheFor(e).clear(); return countQueries(e, () => verify(creds[20]!)); })()).count;
      const hit20 = (await countQueries(e, () => verify(creds[20]!))).count;
      // A miss costs exactly one statement more than a hit, the same for every credential at this size.
      expect(miss20).toBe(hit20 + 1);
      expect(hitStatements).toBe(hit20);
      expect((await verify(creds[20]!)).allowedSources!.length).toBeGreaterThan(0);

      const sets = await countQueries(e, () => credentialReadSets(e));
      // The batched readership: the schema probe and one statement for every row, whatever the team's size.
      expect(sets.count).toBe(2);
      expect(sets.result!.length).toBe(50);

      timings.sort((a, b) => a - b);
      const p95 = timings[Math.floor(timings.length * 0.95)]!;
      console.log(`[bench ${name}] 200 members/120 sources/50 creds: verify miss p50=${timings[25]!.toFixed(2)}ms p95=${p95.toFixed(2)}ms; statements hit=${hitStatements} miss=${missStatements}; readership=${sets.count}`);
      expect(p95).toBeLessThan(250);
    } finally { await db.close(); }
  });
});

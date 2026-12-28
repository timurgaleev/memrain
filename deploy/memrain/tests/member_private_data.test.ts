/**
 * Private member data on a team brain (core/member-isolation.ts): every
 * member's personal source is its own; the owner's credential, an unbound
 * key, the admin panel and other members read none of it, nor what was
 * derived from it, unless the local operator turns on access.owner_reads_members
 * for the owner. A member reads its own private facts. The operator CLI
 * reads everything.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { addFact } from "../src/core/facts.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { renderFactsFence } from "../src/core/facts-fence.ts";
import { addTimelineEvent } from "../src/core/timeline.ts";
import { addLink } from "../src/core/links.ts";
import type { MemberActor } from "../src/core/members.ts";
import { groupReads } from "./helpers/collections.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { dispatchAgentTool } from "../src/core/agent/tools.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { andMemberLineage, assertProvenanceForTeam, isolationFor, memberPrivateSources, PROVENANCE_COMPLETE_KEY, readMemberSources, runWithIsolation, setOwnerReadsMembers, type MemberSources } from "../src/core/member-isolation.ts";
import { queryCacheKey } from "../src/core/search/query-cache.ts";
import { answerReadable, citationsReadable, recordAnswerEvidence } from "../src/core/chat/chat-access.ts";
import { recordRowHold } from "../src/core/write-gate-row-holds.ts";
import { synthesizeConceptsPhase } from "../src/core/synthesis/concepts.ts";
import { indexPageIntoSearch } from "../src/core/page-index.ts";
import { handleAdminApprovals } from "../src/http/admin-approvals.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { checkOwnerOnlySources } from "../src/core/doctor-access.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { appendChatMessage, createChatThread } from "../src/core/chat/store.ts";
import { createShare, openShare } from "../src/core/chat/share.ts";
import { handleAdminEval } from "../src/http/admin-eval.ts";
import { logIngest } from "../src/core/ingest-log.ts";
import { putRawData } from "../src/core/raw-data.ts";
import { seedGroup, seedGroupMember, seedMember } from "./helpers/member-seed.ts";

const OPS: MemberActor = { actor: "ops", via: "cli" };

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`private member data on a team brain (${engine.name})`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  let alicePrivateId = 0;
  const cred = (memberId: string | null, sources?: string[]): AuthInfo => ({
    token: `t-${memberId ?? "loose"}`, clientId: memberId ?? "loose", scopes: ["read", "write"], isPublic: false,
    ...(memberId ? { memberId } : {}),
    ...(sources ? { sourceId: sources[0], allowedSources: sources } : {}),
  });
  const alice = cred("alice", ["person-alice", "team"]);
  const bob = cred("bob", ["person-bob", "team"]);
  const owner = cred("ora");
  const loose = cred(null);
  type Opts = Parameters<typeof dispatchTool>[2];
  const panel: Opts = { adminPanel: true };
  const label = (opts: Opts) => (opts?.adminPanel ? "panel" : opts?.authInfo?.memberId ?? (opts?.authInfo ? "loose" : "operator"));
  const call = async (name: string, args: Record<string, unknown>, opts: Opts) => {
    const r = await dispatchTool(db.storage, { name, arguments: args }, opts);
    return { isError: r.isError === true, body: JSON.parse(r.content[0]!.text) };
  };
  const as = (a: AuthInfo): Opts => ({ authInfo: a });
  const facts = async (opts: Opts) => {
    const r = await call("entity_facts", { entity_slug: "people/carol" }, opts);
    if (r.isError) throw new Error(JSON.stringify(r.body));
    return (r.body.facts as Array<{ fact: string }>).map((f) => f.fact).sort();
  };
  const readable = async (slug: string, opts: Opts) => !(await call("page_get", { slug }, opts)).isError;
  const timeline = async (opts: Opts) =>
    ((await call("entity_timeline", { slug: "people/carol" }, opts)).body.timeline as Array<{ event: string }>).map((e) => e.event).sort();
  const links = async (opts: Opts) => JSON.stringify((await call("get_links", { slug: "people/carol" }, opts)).body);

  beforeAll(async () => {
    db = await engine.open();
    const e = db.storage.engine();
    for (const id of ["team", "person-alice", "person-bob", "person-ora"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
    await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
    await seedMember(e, "bob", { personalSource: "person-bob" }, OPS);
    await seedMember(e, "ora", { personalSource: "person-ora" }, OPS);
    await setOwner(e, "ora");
    await seedGroup(e, "staff");
    await groupReads(e, "staff", ["team"]);
    for (const m of ["alice", "bob", "ora"]) await seedGroupMember(e, "staff", m);
    // Adding the second member checked and recorded provenance on the team product; the seed skips that check.
    await assertProvenanceForTeam(e);

    await putPage(db.storage, { slug: "notes/alice-plan", markdown_body: "Alice plans a move to Porto", source_id: "person-alice" });
    await putPage(db.storage, { slug: "notes/bob-own", markdown_body: "Bob's own notes", source_id: "person-bob" });
    await putPage(db.storage, { slug: "people/carol", type: "person", markdown_body: "Carol", source_id: "team" });
    await putPage(db.storage, { slug: "concepts/relocation", type: "concept", markdown_body: "Relocation", source_id: "team" });
    await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', 'concepts/relocation', 'person-alice')`);
    await e.query(`WITH r AS (INSERT INTO raw_data (slug, source, data) VALUES ('concepts/relocation', 'synth', '{"from":"alice"}'::jsonb) RETURNING id)
      INSERT INTO raw_data_origins (raw_data_id, source_id) SELECT id, 'team' FROM r`);
    alicePrivateId = Number((await addFact(db.storage, { entity_slug: "people/carol", fact: "alice private on carol", visibility: "private", source_id: "person-alice" })).id);
    await addFact(db.storage, { entity_slug: "people/carol", fact: "alice world in own source", visibility: "world", source_id: "person-alice" });
    await addFact(db.storage, { entity_slug: "people/carol", fact: "carol from alice plan", visibility: "world", source_id: "team", source_slug: "notes/alice-plan" });
    await addFact(db.storage, { entity_slug: "people/carol", fact: "carol from team", visibility: "world", source_id: "team" });
    await addTimelineEvent(db.storage, { slug: "people/carol", occurred_at: "2026-11-02T10:00:00Z", event: "derived from alice", source_chunk_id: "body-timeline:notes/alice-plan:1", source_id: "team" });
    await addTimelineEvent(db.storage, { slug: "people/carol", occurred_at: "2026-11-03T10:00:00Z", event: "team event", source_id: "team" });
    await addLink(db.storage, { source_slug: "people/carol", target_slug: "notes/alice-plan", type: "mentions", source_id: "team" });
  });
  afterAll(async () => db.close());

  // Value: protects=on a team brain every caller but the operator CLI loses the other members' personal
  // sources; fails_when=the owner token, an unbound key, the admin panel or another member reads a member's page.
  it("a member's personal source is read only by that member and the operator CLI", async () => {
    expect(await readable("notes/alice-plan", as(alice))).toBe(true);
    for (const opts of [as(bob), as(owner), as(loose), panel]) expect(await readable("notes/alice-plan", opts)).toBe(false);
    expect(await readable("notes/alice-plan", {})).toBe(true);
    // Naming the source explicitly does not reopen it.
    expect((await call("page_get", { slug: "notes/alice-plan", source_id: "person-alice" }, as(owner))).isError).toBe(true);
    expect(await readable("notes/bob-own", as(alice))).toBe(false);
    expect((await call("search_exact", { phrase: "Porto" }, as(bob))).body.hits).toEqual([]);
    expect(((await call("search_exact", { phrase: "Porto" }, as(alice))).body.hits as Array<{ slug: string }>).map((h) => h.slug)).toEqual(["notes/alice-plan"]);
  });

  // Value: protects=a peer holding the internal token reads a team brain as the owner, like the admin panel, and the
  // hot-memory payload adds nothing past that; fails_when=/mcp with the internal token is exempted like the host CLI;
  // why_new=folder_rules_matrix covers folder rules on that ingress, not members' sources.
  it("the internal /mcp ingress reads the owner's sources and no other member's", async () => {
    const e = db.storage.engine();
    const ingress: Opts = { mcpIngress: true };
    await registerSource(e, { id: "alice-mail", kind: "other", pathPrefix: "/alice-mail" });
    await e.query(`INSERT INTO member_sources (member_id, source_id, kind) VALUES ('alice', 'alice-mail', 'mailbox')`);
    await putPage(db.storage, { slug: "mail/alice-rent", markdown_body: "Rent in Porto", source_id: "alice-mail" });
    await putPage(db.storage, { slug: "notes/ora-own", markdown_body: "Ora's own notes", source_id: "person-ora" });
    await putPage(db.storage, { slug: "notes/plain", markdown_body: "The owner's brain" });
    const hot = process.env.MEMRAIN_HOT_MEMORY_META;
    process.env.MEMRAIN_HOT_MEMORY_META = "1";
    try {
      for (const slug of ["notes/alice-plan", "mail/alice-rent", "notes/bob-own", "concepts/relocation"]) {
        expect({ slug, open: await readable(slug, ingress) }).toEqual({ slug, open: false });
        expect({ slug, open: await readable(slug, {}) }).toEqual({ slug, open: true });
      }
      for (const slug of ["notes/ora-own", "notes/plain", "people/carol"]) expect({ slug, open: await readable(slug, ingress) }).toEqual({ slug, open: true });
      expect(await facts(ingress)).toEqual(["carol from team"]);
      expect((await call("search_exact", { phrase: "Porto" }, ingress)).body.hits).toEqual([]);
      const meta = async (opts: Opts) => JSON.stringify((await dispatchTool(db.storage, { name: "page_get", arguments: { slug: "people/carol" } }, opts))._meta ?? {});
      expect(await meta({})).toContain("alice private on carol");
      expect(await meta(ingress)).not.toContain("alice");
    } finally {
      if (hot === undefined) delete process.env.MEMRAIN_HOT_MEMORY_META;
      else process.env.MEMRAIN_HOT_MEMORY_META = hot;
      await e.query(`DELETE FROM pages WHERE slug IN ('mail/alice-rent', 'notes/ora-own', 'notes/plain')`);
      await e.query(`DELETE FROM member_sources WHERE source_id = 'alice-mail'`);
      await e.query(`DELETE FROM sources WHERE id = 'alice-mail'`);
    }
  });

  // Value: protects=an operator's agent job puts no other member's page before the model, and still reads the owner's
  // brain; fails_when=a job with no AuthInfo is dispatched as the host CLI; why_new=agent tests inject their dispatch.
  it("an operator's agent job reads the owner's sources and no other member's", async () => {
    await putPage(db.storage, { slug: "notes/ora-own", markdown_body: "Ora's own notes", source_id: "person-ora" });
    await putPage(db.storage, { slug: "notes/plain", markdown_body: "The owner's brain" });
    try {
      const opens: string[] = [];
      for (const slug of ["notes/alice-plan", "notes/bob-own", "concepts/relocation", "notes/ora-own", "notes/plain", "people/carol"]) {
        if (!(await dispatchAgentTool(db.storage, "page_get", { slug })).isError) opens.push(slug);
      }
      expect(opens).toEqual(["notes/ora-own", "notes/plain", "people/carol"]);
      const recalled = (await dispatchAgentTool(db.storage, "entity_facts", { entity_slug: "people/carol" })).text;
      expect(recalled).toContain("carol from team");
      expect(recalled).not.toContain("alice private on carol");
    } finally {
      await db.storage.engine().query(`DELETE FROM pages WHERE slug IN ('notes/ora-own', 'notes/plain')`);
    }
  });

  // Value: protects=a remote member reads the private facts of its own personal source and nobody else does;
  // rows derived from its source stay its own; fails_when=a member cannot read back its private fact, or
  // another member, the owner or the admin panel reads it or a fact derived from it.
  it("private facts and derived rows follow the member", async () => {
    expect(await facts(as(alice))).toEqual(["alice private on carol", "alice world in own source", "carol from alice plan", "carol from team"]);
    for (const opts of [as(bob), as(owner), panel]) expect({ who: label(opts), f: await facts(opts) }).toEqual({ who: label(opts), f: ["carol from team"] });
    // An unbound key reads nothing at all on a brain that serves several people.
    expect((await call("entity_facts", { entity_slug: "people/carol" }, as(loose))).body.error).toBe("requester_scope_required");
    expect(await facts({})).toContain("alice private on carol");
    expect((await call("recall", { id: alicePrivateId }, as(alice))).isError).toBe(false);
    expect((await call("recall", { id: alicePrivateId }, as(bob))).isError).toBe(true);
    expect(await timeline(as(alice))).toEqual(["derived from alice", "team event"]);
    for (const opts of [as(bob), as(owner), panel]) expect({ who: label(opts), t: await timeline(opts) }).toEqual({ who: label(opts), t: ["team event"] });
    for (const opts of [as(bob), as(owner), panel]) expect(await links(opts)).not.toContain("alice-plan");
    expect(await links(as(alice))).toContain("notes/alice-plan");
  });

  // Value: protects=find_contradictions quotes a fact, and names a page, only to a caller that may read it;
  // fails_when=a side's private visibility, member lineage, source or forgotten state is not tested, or an asserted
  // pair is judged by the link's source alone; why_new=only owner-only facts, folder rules and take sides were covered.
  it("find_contradictions shows a side only to those who may read it", async () => {
    const e = db.storage.engine();
    const fact = async (text: string, visibility: "world" | "private", source_id: string, source_slug?: string) =>
      Number((await addFact(db.storage, { entity_slug: "people/dana", fact: text, visibility, source_id, ...(source_slug ? { source_slug } : {}) })).id);
    const plain = await fact("dana stays", "world", "team");
    const sides = {
      open: await fact("dana moves", "world", "team"),
      private: await fact("dana may leave", "private", "team"),
      lineage: await fact("dana told alice", "world", "team", "notes/alice-plan"),
      alice: await fact("dana is ill", "private", "person-alice"),
      foreign: await fact("dana elsewhere", "world", "person-bob"),
      gone: await fact("dana forgotten", "world", "team"),
    };
    await e.query(`UPDATE entity_facts SET forgotten_at = now() WHERE id = $1`, [sides.gone]);
    const own = await fact("dana is well", "world", "person-alice");
    const pair = (name: string, a: number | string, b: number, source: string) => e.query(
      `INSERT INTO synth_contradictions (pair_key, a_ref, a_kind, a_text, b_ref, b_kind, b_text, severity, axis, confidence, source_id, prompt_version, model_id)
       VALUES ($1, $2, 'fact', $1, $3, 'fact', 'dana', 'high', 'place', 0.9, $4, 'v1', 'm')`, [name, String(a), String(b), source]);
    for (const [name, id] of Object.entries(sides)) await pair(name, id, name === "alice" ? own : plain, name === "alice" ? "person-alice" : "team");
    await pair("no-id", "x", plain, "team");
    await pair("huge-id", "99999999999999999999", plain, "team");
    await addLink(db.storage, { source_slug: "people/carol", target_slug: "notes/alice-plan", type: "contradicts", source_id: "team" });
    try {
      const read = async (opts: Opts) => {
        const { body } = await call("find_contradictions", { limit: 50 }, opts);
        return { who: label(opts), probed: (body.probed as Array<{ a_text: string }>).map((p) => p.a_text).sort(), asserted: JSON.stringify(body.contradictions).includes("alice-plan") };
      };
      expect(await read(as(bob))).toEqual({ who: "bob", probed: ["open"], asserted: false });
      for (const opts of [as(owner), panel]) expect(await read(opts)).toEqual({ who: label(opts), probed: ["open", "private"], asserted: false });
      expect(await read(as(alice))).toEqual({ who: "alice", probed: ["alice", "lineage", "open"], asserted: true });
      expect(await read({})).toEqual({ who: "operator", probed: ["alice", "lineage", "open", "private"], asserted: true });
    } finally {
      await e.query(`DELETE FROM synth_contradictions`);
      await e.query(`DELETE FROM links WHERE type = 'contradicts'`);
      await e.query(`DELETE FROM entity_facts WHERE entity_slug = 'people/dana'`);
    }
  });

  // Value: protects=the owner's learned note quotes no fact or take read out of a member's source, and no take filed
  // under another source than the finding; fails_when=a side or a proposed take is joined by its key alone;
  // why_new=mcp_learned runs on a one-person brain.
  it("the learned note leaves out what was read out of a member's source", async () => {
    const e = db.storage.engine();
    await e.query(`INSERT INTO documents (id, source_path, source_id) VALUES ('doc-team', '/team/doc.md', 'team'), ('doc-ora', '/person-ora/doc.md', 'person-ora')`);
    const take = async (key: string, doc: string) => (await e.query<{ id: string }>(
      `INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, model_id) VALUES ($1, $2, 'h', 'v1', $1, 'm') RETURNING id::text AS id`, [key, doc])).rows[0]!.id;
    await take("take-open", "doc-team");
    await take("take-elsewhere", "doc-ora");
    const closed = await take("take-alice", "doc-team");
    await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('take', $1, 'person-alice')`, [closed]);
    const fact = async (text: string, source_slug?: string) =>
      String((await addFact(db.storage, { entity_slug: "people/dana", fact: text, visibility: "world", source_id: "team", written_by: "facts-extract", ...(source_slug ? { source_slug } : {}) })).id);
    const open = await fact("fact-open");
    const lineage = await fact("fact-alice", "notes/alice-plan");
    const pair = (name: string, kind: string, ref: string) => e.query(
      `INSERT INTO synth_contradictions (pair_key, a_ref, a_kind, a_text, b_ref, b_kind, b_text, source_id, prompt_version, model_id)
       VALUES ($1, $2, $3, $1, $4, 'fact', 'dana', 'team', 'v1', 'm')`, [name, ref, kind, open]);
    await pair("pair-open", "take", "take-open");
    await pair("pair-elsewhere", "take", "take-elsewhere");
    await pair("pair-take-alice", "take", "take-alice");
    await pair("pair-fact-alice", "fact", lineage);
    try {
      const read = async (opts: Opts) => ((await call("learned", { limit: 100, kinds: ["fact_added", "take_proposed", "conflict_found"] }, opts)).body.items as Array<{ summary: string }>)
        .map((i) => i.summary.split(" | ")[0]!).filter((s) => /^(pair|take|fact)-/.test(s)).sort();
      // The operator's read files every item, so the owner's read meets the ones it would not file itself.
      expect(await read({})).toEqual(["fact-alice", "fact-open", "pair-fact-alice", "pair-open", "pair-take-alice", "take-alice", "take-elsewhere", "take-open"]);
      expect(await read(as(owner))).toEqual(["fact-open", "pair-open", "take-elsewhere", "take-open"]);
    } finally {
      await e.query(`DELETE FROM learned_items`);
      await e.query(`DELETE FROM synth_contradictions`);
      await e.query(`DELETE FROM synth_takes`);
      await e.query(`DELETE FROM derived_origins WHERE row_kind = 'take'`);
      await e.query(`DELETE FROM documents WHERE id IN ('doc-team', 'doc-ora')`);
      await e.query(`DELETE FROM entity_facts WHERE entity_slug = 'people/dana'`);
    }
  });

  // Value: protects=a page derived from a member's source (a concept page) is closed with its history and raw
  // payloads, and extract_facts cannot read it; fails_when=any of page_get, page_versions, get_raw_data or
  // extract_facts source_ref hands it to another caller.
  it("a page derived from a member's source is closed on every page read", async () => {
    expect(await readable("concepts/relocation", as(alice))).toBe(true);
    for (const opts of [as(bob), as(owner), panel]) {
      expect({ who: label(opts), open: await readable("concepts/relocation", opts) }).toEqual({ who: label(opts), open: false });
      expect((await call("page_versions", { slug: "concepts/relocation" }, opts)).body.versions).toEqual([]);
      expect((await call("get_raw_data", { slug: "concepts/relocation" }, opts)).body.raw_data).toEqual([]);
      expect((await call("extract_facts", { source_ref: "concepts/relocation" }, opts)).isError).toBe(true);
    }
    expect((await call("get_raw_data", { slug: "concepts/relocation" }, as(alice))).body.raw_data).toHaveLength(1);
    expect((await call("extract_facts", { source_ref: "notes/alice-plan" }, as(bob))).isError).toBe(true);
  });

  // Value: protects=the owner opt-in is off by default, widens the owner token and admin panel only, and every
  // member's whoami says so while it is on; fails_when=the owner reads members by default, the opt-in reaches
  // another member or an unbound key, or a member is not told.
  it("the owner reads members only with access.owner_reads_members, and members are told", async () => {
    const e = db.storage.engine();
    expect((await call("whoami", {}, as(alice))).body.owner_reads_members).toBeUndefined();
    await setOwnerReadsMembers(e, true);
    try {
      expect(await readable("notes/alice-plan", as(owner))).toBe(true);
      expect(await readable("notes/alice-plan", panel)).toBe(true);
      expect(await facts(as(owner))).toContain("alice private on carol");
      expect(await facts(as(bob))).toEqual(["carol from team"]);
      expect(await readable("notes/alice-plan", as(loose))).toBe(false);
      for (const a of [alice, bob]) expect((await call("whoami", {}, as(a))).body.owner_reads_members).toBe(true);
      expect((await call("whoami", {}, as(owner))).body.owner_reads_members).toBeUndefined();
    } finally {
      await setOwnerReadsMembers(e, false);
    }
    expect(await readable("notes/alice-plan", as(owner))).toBe(false);
  });

  // Value: protects=a cached search result never crosses read sets, and a stored answer or share link is
  // re-checked against its owner's current access; fails_when=two read sets share a cache key, or an answer
  // citing a member's page is shown to the admin panel's owner.
  it("caches and stored answers follow the read set", async () => {
    const ms: MemberSources = { team: true, holders: new Map([["person-alice", "alice"]]), personal: new Map([["alice", "person-alice"]]), own: new Map([["alice", ["person-alice"]]]), ownerReadsMembers: false, provenanceRecorded: true };
    const forAlice = isolationFor(ms, { member: "alice", owner: false }, ["person-alice", "team"], []);
    const forBob = isolationFor(ms, { member: "bob", owner: false }, ["team"], []);
    const key = (iso: typeof forAlice) => runWithIsolation(iso, null, () => queryCacheKey("carol", 5, ["team"], false, "sig"));
    expect(key(forAlice)).not.toBe(key(forBob));
    expect(key(null)).toBe(queryCacheKey("carol", 5, ["team"], false, "sig"));
    const e = db.storage.engine();
    const cite = (slug: string) => [{ n: 1, slug, title: slug, kind: "page" as const }];
    expect(await citationsReadable(e, "operator", cite("people/carol"))).toBe(true);
    expect(await citationsReadable(e, "operator", cite("notes/alice-plan"))).toBe(false);
    expect(await citationsReadable(e, "member:alice", cite("notes/alice-plan"))).toBe(true);
    expect(await citationsReadable(e, "member:bob", cite("concepts/relocation"))).toBe(false);
  });

  // Value: protects=the admin panel's approval queue lists a held write to a member's personal source without its
  // text; fails_when=the panel reads a member's held content with the opt-in off.
  it("approvals withhold the text of held writes to a member's source", async () => {
    const e = db.storage.engine();
    const embedFn = async (t: string) => deterministicEmbed(t);
    await indexPageIntoSearch(db.storage, { slug: "notes/alice-plan", title: "plan", markdown_body: "Alice plans a move to Porto", source_id: "person-alice" }, { embedFn });
    const doc = (await e.query<{ id: string }>(`SELECT id FROM documents WHERE source_id = 'person-alice' LIMIT 1`)).rows[0]!.id;
    await e.query(
      `INSERT INTO write_gate_holds (source_id, document_id, target_ref, origin, reason_families, detector_version, binding, excerpt)
       VALUES ('person-alice', $1, 'notes/alice-plan', 'agent', ARRAY['x'], 'v', 'b', 'Porto secret excerpt')`, [doc]);
    await e.transaction((tx) => recordRowHold(tx, {
      kind: "fact", sourceId: "person-alice", slug: "people/carol", fields: [{ field: "fact", text: "held Porto fact" }],
      payload: { entity_slug: "people/carol", fact: "held Porto fact", source_id: "person-alice" },
      origin: "agent", tier: "member", families: ["x"], detectorVersion: "v", detectorError: false,
    }));
    const get = async (path: string) => {
      const url = new URL(`http://brain${path}`);
      return JSON.stringify(await (await handleAdminApprovals(new Request(url.href), url, db.storage))!.json());
    };
    const holds = await get("/admin/api/write-gate/holds?status=all");
    const rows = await get("/admin/api/write-gate/rows?status=all");
    expect(holds).not.toContain("Porto secret excerpt");
    expect(holds).toContain("member_personal_source");
    expect(rows).not.toContain("held Porto fact");
    for (const [claim, by] of [["alice's own Porto row", "member:alice"], ["an agent's Porto row", "client:bot"]]) {
      await putPage(db.storage, { slug: "notes/alice-table", source_id: "person-alice", written_by_principal: by!,
        markdown_body: `# t\n\n${renderFactsFence([{ rowNum: 1, claim: claim!, confidence: 1, kind: "fact", active: true }])}\n` });
    }
    const proposals = await get("/admin/api/trust/proposals");
    expect(proposals).toContain("notes/alice-table");
    expect(proposals).toContain("member_personal_source");
    expect(proposals).not.toContain("Porto row");
    await setOwnerReadsMembers(e, true);
    try {
      expect(await get("/admin/api/write-gate/holds?status=all")).toContain("Porto secret excerpt");
      expect(await get("/admin/api/write-gate/rows?status=all")).toContain("held Porto fact");
    } finally {
      await setOwnerReadsMembers(e, false);
    }
    await e.query(`DELETE FROM write_gate_row_holds WHERE source_id = 'person-alice'`);
    await e.query(`DELETE FROM write_gate_holds`);
  });

  // Value: protects=the admin request log shows a member's call parameters only to the member's own eyes: the
  // panel blanks them for every member but the owner unless the opt-in is on; fails_when=search text a member
  // typed reaches the panel.
  it("the request log blanks other members' parameters", async () => {
    const e = db.storage.engine();
    await e.query(`INSERT INTO access_tokens (name, token_hash, scopes, member_id) VALUES ('alice-pat', 'h-a', ARRAY['read'], 'alice'), ('ora-pat', 'h-o', ARRAY['read'], 'ora')`);
    await e.query(`INSERT INTO mcp_request_log (token_name, operation, params) VALUES
      ('alice-pat', 'search', '{"q":"alice porto query"}'::jsonb), ('ora-pat', 'search', '{"q":"owner query"}'::jsonb), (NULL, 'search', '{"q":"operator query"}'::jsonb)`);
    const get = async () => {
      const url = new URL("http://brain/admin/api/requests?page=1");
      return JSON.stringify(await (await handleAdminApi(new Request(url.href), url, { storage: db.storage, requireAdmin: () => true }))!.json());
    };
    const shown = await get();
    expect(shown).not.toContain("alice porto query");
    expect(shown).toContain("owner query");
    expect(shown).toContain("operator query");
    await setOwnerReadsMembers(e, true);
    try {
      expect(await get()).toContain("alice porto query");
    } finally {
      await setOwnerReadsMembers(e, false);
    }
    await e.query(`DELETE FROM mcp_request_log`);
    await e.query(`DELETE FROM access_tokens WHERE name IN ('alice-pat', 'ora-pat')`);
  });

  // Value: protects=a source id with a quote or a space is quoted, not refused, so one odd id cannot break every
  // read on a team brain, and cannot inject SQL; fails_when=the literal builder throws or emits an unbalanced quote.
  it("quotes any source id in the lineage literal", async () => {
    const e = db.storage.engine();
    const iso = { closed: ["it's a source"], ownSources: [], readSet: ["team", "x' OR true --", "a b/c"] };
    const sql = runWithIsolation(iso, null, () => andMemberLineage("fact", "f.id"));
    const r = await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM entity_facts f WHERE true${sql}`);
    expect(r.rows[0]!.n).toBeGreaterThanOrEqual(0);
    expect(sql).toContain("'x'' OR true --'");
  });

  // Value: protects=the doctor warns on a team brain whose older derived rows have no recorded origin, since
  // lineage cannot hide them; fails_when=a team brain with unrecorded lineage reports ok.
  it("doctor warns about unrecorded lineage on a team brain", async () => {
    const e = db.storage.engine();
    expect((await checkOwnerOnlySources(e)).status).toBe("ok");
    const saved = (await e.query<{ value: string }>(`SELECT value FROM config WHERE key = $1`, [PROVENANCE_COMPLETE_KEY])).rows[0]!.value;
    await e.query(`DELETE FROM config WHERE key = $1`, [PROVENANCE_COMPLETE_KEY]);
    try {
      const check = await checkOwnerOnlySources(e);
      expect(check.status).toBe("warn");
      expect(check.detail).toContain("members other than the one");
    } finally {
      await e.query(`INSERT INTO config (key, value) VALUES ($1, $2)`, [PROVENANCE_COMPLETE_KEY, saved]);
    }
  });

  // Value: protects=a transfer decides who holds a source even while a member still names it, whatever the row
  // order; a row derived from a deleted source stays hidden on a team brain (fail closed); fails_when=the
  // former holder keeps the source, or deleting a source reopens its derived rows.
  it("a transfer wins a source, and a deleted origin keeps its rows closed", async () => {
    const e = db.storage.engine();
    // A transfer row read inside a transaction that is then rolled back: the collection triggers check the moved
    // holder at commit, and this case is about who holds the source, not where it sits.
    const rolledBack = new Error("rolled back on purpose");
    await e.transaction(async (tx) => {
      await tx.query(`INSERT INTO member_handovers (id, member_id, policy, recipient_member_id, personal_source_id, group_id, plan_hash, applied_digest, actor, via)
        VALUES ('mh_00000000000000aa', 'alice', 'transfer', 'bob', 'person-alice', 'mh-00000000000000aa', $1, 'd', 'ops', 'cli')`, ["a".repeat(64)]);
      const ms = await readMemberSources(tx, true);
      expect(ms.holders.get("person-alice")).toBe("bob");
      expect(ms.personal.get("alice")).toBeUndefined();
      throw rolledBack;
    }).catch((x: unknown) => { if (x !== rolledBack) throw x; });
    expect((await e.query(`SELECT 1 FROM member_handovers`)).rows).toEqual([]);
    await registerSource(e, { id: "old-src", kind: "vault", pathPrefix: "/old" });
    await putPage(db.storage, { slug: "notes/old", markdown_body: "old", source_id: "old-src" });
    await addFact(db.storage, { entity_slug: "people/carol", fact: "carol from a deleted source", visibility: "world", source_id: "team", source_slug: "notes/old" });
    await e.query(`DELETE FROM pages WHERE source_id = 'old-src'`);
    await e.query(`DELETE FROM sources WHERE id = 'old-src'`);
    for (const opts of [as(alice), as(owner), panel]) expect(await facts(opts)).not.toContain("carol from a deleted source");
    expect(await facts({})).toContain("carol from a deleted source");
    await e.query(`DELETE FROM entity_facts WHERE fact = 'carol from a deleted source'`);
  });

  // Value: protects=a share link on a team brain is refused while the answer cites or read anything not every
  // enabled member can read, naming it; a stored answer with no evidence record is withheld; fails_when=a link
  // exposes a member's page or fact, or a legacy answer shows on a team brain.
  it("share links and stored answers check everything the answer read", async () => {
    const e = db.storage.engine();
    const op = { key: "operator", sourceId: "team", spendId: "memrain_chat_operator" };
    const thread = await createChatThread(e, op, "carol?");
    const answer = async (slug: string, evidence?: Parameters<typeof recordAnswerEvidence>[2]) => {
      const id = await appendChatMessage(e, thread, { role: "assistant", content: "About Carol.", status: "ok", citations: [{ n: 1, slug, title: slug, kind: "page" }] });
      if (evidence) await recordAnswerEvidence(e, id, evidence);
      return id;
    };
    const none = { pages: [], takes: [], facts: [], events: [] };
    const fine = await answer("people/carol", none);
    const cites = await answer("notes/alice-plan", none);
    const reads = await answer("people/carol", { ...none, facts: [alicePrivateId] });
    const legacy = await answer("people/carol");
    const share = (id: number) => createShare(e, op, id, "a long password 1");
    const ok = await share(fine);
    expect(ok.ok).toBe(true);
    expect(await share(cites)).toMatchObject({ ok: false, error: "not_team_readable", slugs: ["notes/alice-plan"] });
    expect(await share(reads)).toMatchObject({ ok: false, error: "not_team_readable", slugs: [`fact:${alicePrivateId}`] });
    expect(await share(legacy)).toMatchObject({ ok: false, error: "not_team_readable" });
    expect(await answerReadable(e, "operator", fine, [])).toBe(true);
    expect(await answerReadable(e, "operator", reads, [])).toBe(false);
    expect(await answerReadable(e, "operator", legacy, [])).toBe(false);
    if (ok.ok) expect((await openShare(e, ok.token, "a long password 1")).ok).toBe(true);
    await e.query(`DELETE FROM chat_threads WHERE id = $1`, [thread]);
  });

  // Value: protects=the admin eval queue withholds query text a member's keys sent, and get_ingest_log follows
  // the read set; fails_when=the panel reads a member's search text with the opt-in off, or the owner reads a
  // member's ingest summaries.
  it("eval captures and the ingest log follow the member", async () => {
    const e = db.storage.engine();
    await e.query(`INSERT INTO eval_candidates (tool_name, query, remote, meta) VALUES
      ('mcp.search', 'alice secret search', true, '{"member":"alice"}'::jsonb),
      ('mcp.search', 'owner search', true, '{"member":"ora"}'::jsonb),
      ('mcp.search', 'operator search', true, '{"member":null}'::jsonb),
      ('mcp.search', 'legacy search', true, '{}'::jsonb)`);
    const list = async () => {
      const url = new URL("http://brain/admin/api/eval/candidates");
      return JSON.stringify(await (await handleAdminEval(new Request(url.href), url, { storage: db.storage }))!.json());
    };
    const shown = await list();
    for (const q of ["alice secret search", "legacy search"]) expect(shown).not.toContain(q);
    for (const q of ["owner search", "operator search"]) expect(shown).toContain(q);
    await setOwnerReadsMembers(e, true);
    try {
      expect(await list()).toContain("alice secret search");
    } finally {
      await setOwnerReadsMembers(e, false);
    }
    // A label keeps the query text of the capture it came from.
    const caps = await e.query<{ id: number; query: string }>(`SELECT id, query FROM eval_candidates ORDER BY id`);
    for (const c of caps.rows) {
      await e.query(`INSERT INTO eval_queries (id, query, tag, source, candidate_id, expected_doc_ids) VALUES ($1, $2, 'good', 'labelled', $3, '[]'::jsonb)`,
        [`label-${c.id}`, `${c.query} label`, c.id]);
    }
    await e.query(`INSERT INTO eval_queries (id, query, tag, source, expected_doc_ids) VALUES ('typed', 'typed in the panel label', 'good', 'labelled', '[]'::jsonb)`);
    const labels = async () => {
      const url = new URL("http://brain/admin/api/eval/labels");
      return JSON.stringify(await (await handleAdminEval(new Request(url.href), url, { storage: db.storage }))!.json());
    };
    const shownLabels = await labels();
    for (const q of ["alice secret search label", "legacy search label"]) expect(shownLabels).not.toContain(q);
    for (const q of ["owner search label", "operator search label", "typed in the panel label"]) expect(shownLabels).toContain(q);
    await e.query(`DELETE FROM eval_candidates WHERE query = 'owner search'`);
    expect(await labels()).not.toContain("owner search label");
    await e.query(`DELETE FROM eval_queries`);
    await e.query(`DELETE FROM eval_candidates`);
    await logIngest(e, { source_type: "member-test", summary: "alice ingest summary", source_id: "person-alice" });
    const ingest = async (opts: Opts) => JSON.stringify((await call("get_ingest_log", { source_type: "member-test" }, opts)).body);
    expect(await ingest(as(alice))).toContain("alice ingest summary");
    for (const opts of [as(bob), as(owner), panel]) expect(await ingest(opts)).not.toContain("alice ingest summary");
  });

  // Value: protects=a raw payload is read only where it was written, whichever page later holds its slug; one
  // with no recorded origin is read by the operator CLI alone until the provenance backfill records it from an
  // unambiguous page history; fails_when=a payload follows its slug to readers of another source, any remote
  // key (the owner's included) reads an unrecorded one, or the backfill guesses across sources.
  it("raw payloads keep their origin", async () => {
    const e = db.storage.engine();
    await putPage(db.storage, { slug: "notes/moving", markdown_body: "moving", source_id: "person-alice" });
    await putRawData(db.storage, "notes/moving", "mail", { secret: "alice raw" }, "person-alice");
    await e.query(`UPDATE pages SET source_id = 'team' WHERE slug = 'notes/moving'`);
    const raw = async (opts: Opts) => JSON.stringify((await call("get_raw_data", { slug: "notes/moving" }, opts)).body);
    for (const opts of [as(bob), as(owner)]) expect(await raw(opts)).not.toContain("alice raw");
    await e.query(`DELETE FROM raw_data_origins`);
    for (const opts of [as(alice), as(bob), as(owner), panel]) expect(await raw(opts)).not.toContain("alice raw");
    expect(await raw({})).toContain("alice raw");
    // Its page lived in two sources (alice's, then the team's): the backfill leaves it unrecorded.
    const { provenanceBackfill } = await import("../src/core/owner-only.ts");
    const dry = await provenanceBackfill(e, { apply: false });
    expect(dry.raw_data.missing).toBeGreaterThanOrEqual(1);
    await provenanceBackfill(e, { apply: true });
    expect(await raw(as(alice))).not.toContain("alice raw");
    // One page history, one source: the backfill records it.
    await putPage(db.storage, { slug: "notes/plain", markdown_body: "plain", source_id: "team" });
    await e.query(`INSERT INTO raw_data (slug, source, data) VALUES ('notes/plain', 'x', '{"v":"team raw"}'::jsonb)`);
    expect((await call("get_raw_data", { slug: "notes/plain" }, as(bob))).body.raw_data).toEqual([]);
    expect((await provenanceBackfill(e, { apply: true })).raw_data.recorded).toBe(1);
    expect(JSON.stringify((await call("get_raw_data", { slug: "notes/plain" }, as(bob))).body)).toContain("team raw");
    await e.query(`DELETE FROM config WHERE key = 'access.provenance_backfilled_at'`);
    await e.query(`DELETE FROM raw_data WHERE slug = 'notes/plain'`);
    await e.query(`DELETE FROM pages WHERE slug = 'notes/plain'`);
    await e.query(`DELETE FROM pages WHERE slug = 'notes/moving'`);
    await e.query(`DELETE FROM raw_data WHERE slug = 'notes/moving'`);
  });

  // Value: protects=a misspelled slug's hint never names a page the caller cannot open, and the request log
  // masks another member's error text like its parameters; fails_when=a hint or an error leaks a member's page.
  it("slug hints and request-log errors follow the member", async () => {
    const hint = JSON.stringify((await call("page_get", { slug: "concepts/relocatio" }, as(bob))).body);
    expect(hint).not.toContain("concepts/relocation");
    const e = db.storage.engine();
    await e.query(`INSERT INTO access_tokens (name, token_hash, scopes, member_id) VALUES ('alice-pat2', 'h-a2', ARRAY['read'], 'alice')`);
    await e.query(`INSERT INTO mcp_request_log (token_name, operation, status, error_message) VALUES ('alice-pat2', 'page_get', 'error', 'no page notes/alice-plan-x')`);
    const url = new URL("http://brain/admin/api/requests?page=1");
    const shown = JSON.stringify(await (await handleAdminApi(new Request(url.href), url, { storage: db.storage, requireAdmin: () => true }))!.json());
    expect(shown).not.toContain("alice-plan-x");
    await e.query(`DELETE FROM mcp_request_log`);
    await e.query(`DELETE FROM access_tokens WHERE name = 'alice-pat2'`);
  });

  // Value: protects=atoms drawn from a member's personal source never feed a shared concept page; fails_when=
  // the concept phase reads them on a team brain.
  it("concept synthesis skips atoms from members' sources", async () => {
    const e = db.storage.engine();
    expect(await memberPrivateSources(e)).toEqual(["person-alice", "person-bob", "person-ora"]);
    for (const [key, ref] of [["atom-alice", "notes/alice-plan"], ["atom-team", "people/carol"]]) {
      await e.query(
        `INSERT INTO synth_atoms (atom_key, source_ref, source_kind, source_hash, title, body, concepts, model_id)
         VALUES ($1, $2, 'page', 'h', $1, 'body', '["relocation"]'::jsonb, 'test')`, [key, ref]);
    }
    const seen = await synthesizeConceptsPhase(e, { maxConcepts: 0, llmFn: async () => { throw new Error("no model in tests"); } });
    expect(seen.atomsSeen).toBe(1);
    await e.query(`DELETE FROM synth_atoms WHERE atom_key IN ('atom-alice', 'atom-team')`);
  });
});

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`team brain provenance (${engine.name})`, () => {
  // Value: protects=a brain cannot become a team brain while derived rows have no recorded origin, the refusal
  // names the provenance command, and a brain with nothing to record passes; fails_when=the team check passes
  // over unrecorded lineage.
  it("refuses a team brain until every derived row's origin is recorded", async () => {
    const db = await engine.open();
    try {
      const e = db.storage.engine();
      for (const id of ["team", "person-alice"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
      await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
      await putPage(db.storage, { slug: "notes/a", markdown_body: "a", source_id: "person-alice" });
      const f = await addFact(db.storage, { entity_slug: "people/carol", fact: "derived", visibility: "world", source_id: "team", source_slug: "notes/a" });
      await e.query(`DELETE FROM derived_origins WHERE row_kind = 'fact' AND row_id = $1`, [String(f.id)]);
      await expect(assertProvenanceForTeam(e)).rejects.toThrow(/memrain sources provenance --apply/);
      const { provenanceBackfill } = await import("../src/core/owner-only.ts");
      await provenanceBackfill(e, { apply: true });
      await assertProvenanceForTeam(e);
    } finally { await db.close(); }
  });

  // Value: protects=on a team brain whose older origins were never recorded, a derived row with no recorded
  // origin is hidden from every remote caller until the backfill runs; fails_when=such a row reaches a member.
  it("hides unrecorded derived rows on a team brain until the backfill", async () => {
    const db = await engine.open();
    try {
      const e = db.storage.engine();
      for (const id of ["team", "person-alice"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
      await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
      await seedMember(e, "bob", {}, OPS);
      await e.query(`DELETE FROM config WHERE key = $1`, [PROVENANCE_COMPLETE_KEY]);
      await putPage(db.storage, { slug: "notes/a", markdown_body: "a", source_id: "person-alice" });
      const f = await addFact(db.storage, { entity_slug: "people/carol", fact: "unrecorded derived", visibility: "world", source_id: "team", source_slug: "notes/a" });
      await e.query(`DELETE FROM derived_origins WHERE row_kind = 'fact' AND row_id = $1`, [String(f.id)]);
      const bob: AuthInfo = { token: "t", clientId: "bob", scopes: ["read"], isPublic: false, memberId: "bob", sourceId: "team", allowedSources: ["team"] };
      const facts = async () => JSON.stringify((await dispatchTool(db.storage, { name: "entity_facts", arguments: { entity_slug: "people/carol" } }, { authInfo: bob })).content[0]!.text);
      expect(await facts()).not.toContain("unrecorded derived");
      const { provenanceBackfill } = await import("../src/core/owner-only.ts");
      await provenanceBackfill(e, { apply: true });
      expect(await facts()).not.toContain("unrecorded derived");
      await addFact(db.storage, { entity_slug: "people/carol", fact: "plain team fact", visibility: "world", source_id: "team" });
      expect(await facts()).toContain("plain team fact");
    } finally { await db.close(); }
  });
});

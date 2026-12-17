/**
 * Folder rules (migration 201, core/folder-rules.ts, core/folder-access.ts):
 * the rule grammar, narrowing at once and widening behind a hash-bound apply,
 * the switch, who-can-read, lineage of model-written rows, and the read-time
 * SQL agreeing with the in-memory rule check. Every MCP read under the rules
 * is covered by folder_rules_matrix.test.ts.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { runMigrationsSwitched, asSwitchedByTest } from "./helpers/collections.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { addFact } from "../src/core/facts.ts";
import { addTimelineEvent } from "../src/core/timeline.ts";
import { registerSource } from "../src/core/sources.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { runWithIsolation } from "../src/core/member-isolation.ts";
import { andFolderPage, resolveFolderAccess } from "../src/core/folder-access.ts";
import { recordDerivationOrigins } from "../src/core/owner-only.ts";
import {
  addRule,
  applyPlan,
  applyTranscriptRule,
  FOLDER_RULES_COVERAGE_GAPS,
  folderRulesAllow,
  listRules,
  normalizeRuleInput,
  previewPlan,
  recordLineageRefs,
  removeRule,
  ruleIdForPrefix,
  vouchPages,
  setFolderRulesEnabled,
  whoCanRead,
  type FolderRule,
} from "../src/core/folder-rules.ts";
import { seedGroup, seedGroupMember, seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(120000);

const who = { actor: "ops", via: "cli" } as const;
let tmp: string;
let storage: Storage;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-folder-rules-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const e = storage.engine();
  await registerSource(e, { id: "team", kind: "vault", pathPrefix: "/team" });
  await registerSource(e, { id: "other", kind: "vault", pathPrefix: "/other" });
  for (const m of ["alice-x", "bob-x", "carol-x"]) await seedMember(e, m, {}, who);
  await seedGroup(e, "crew");
  await seedGroupMember(e, "crew", "alice-x");
  await seedGroupMember(e, "crew", "bob-x");
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const rule = (rule_id: string, prefix: string, readers: string[], source_id = "team"): FolderRule => ({ source_id, rule_id, prefix, readers });

describe("rule grammar", () => {
  // Value: protects=rules name a literal lower-case folder or one slug and real readers; fails_when=a pattern,
  // traversal, upper case or a malformed reader is stored and silently matches nothing or too much.
  it("refuses patterns, traversal, upper case, missing slashes and bad readers", () => {
    for (const prefix of ["partners/*/", "Partners/", "partners", "../x/", "/partners/", "a//b/", ""]) {
      expect(() => normalizeRuleInput({ source: "team", prefix, readers: ["alice-x"] })).toThrow();
    }
    expect(() => normalizeRuleInput({ source: "team", slug: "a/b/", readers: ["alice-x"] })).toThrow(/prefix/);
    expect(() => normalizeRuleInput({ source: "team", prefix: "a/", slug: "a", readers: ["alice-x"] })).toThrow(/not both/);
    expect(() => normalizeRuleInput({ source: "team", prefix: "a/", readers: ["Not Valid"] })).toThrow(/reader/);
    expect(() => normalizeRuleInput({ source: "team", prefix: "a/", readers: [] })).toThrow(/at least one reader/);
    expect(normalizeRuleInput({ source: "team", prefix: "partners/acme/", readers: ["bob-x,group:crew", "alice-x"] }))
      .toEqual(rule("partners-acme", "partners/acme/", ["group:crew", "member:alice-x", "member:bob-x"]));
    expect(normalizeRuleInput({ source: "team", slug: "notes/plan", readers: ["alice-x"] }).rule_id).toBe("notes-plan.page");
    expect(ruleIdForPrefix("a/".repeat(40)).length).toBeLessThanOrEqual(64);
  });

  // Value: protects=a folder rule covers what is under it, a page rule only its slug, and nested rules must all
  // pass; fails_when=a sibling folder sharing a name prefix is covered, or one passing rule opens a nested one.
  it("a folder covers the slugs under it, a page rule only itself, and nested rules all have to pass", () => {
    const rules = [rule("a", "a/", ["group:crew"]), rule("ab", "a/b/", ["member:alice-x"]), rule("p", "c/p", ["member:carol-x"])];
    const bob = ["member:bob-x", "group:crew"];
    expect(folderRulesAllow(rules, "team", "a/x", bob)).toBe(true);
    expect(folderRulesAllow(rules, "team", "a/b/x", bob)).toBe(false);
    expect(folderRulesAllow(rules, "team", "a/b/x", ["member:alice-x", "group:crew"])).toBe(true);
    expect(folderRulesAllow(rules, "team", "ab/x", [])).toBe(true);
    // A folder rule covers the folder's own page too.
    expect(folderRulesAllow(rules, "team", "a/b", bob)).toBe(false);
    expect(folderRulesAllow(rules, "team", "a", [])).toBe(false);
    expect(folderRulesAllow(rules, "team", "c/p", bob)).toBe(false);
    expect(folderRulesAllow(rules, "team", "c/p/q", bob)).toBe(true);
    expect(folderRulesAllow(rules, "other", "a/b/x", [])).toBe(true);
  });
});

describe("changes: narrowing now, widening behind a hash-bound apply", () => {
  // Value: protects=taking readers away and adding a rule apply at once, adding readers or removing a rule
  // wait for an apply bound to the previewed plan; fails_when=a widening applies without apply, or a stale
  // preview hash still applies.
  it("narrows at once and holds widening until apply --expect matches", async () => {
    const e = storage.engine();
    const added = await addRule(e, { source: "team", prefix: "hr/", readers: ["alice-x", "bob-x"] }, who);
    expect(added.applied.map((c) => c.kind)).toEqual(["added"]);
    expect(added.enforced).toBe(false);
    const narrowed = await addRule(e, { source: "team", prefix: "hr/", readers: ["alice-x"] }, who);
    expect(narrowed.applied.map((c) => c.kind)).toEqual(["readers_removed"]);
    expect(narrowed.rule.readers).toEqual(["member:alice-x"]);

    const widened = await addRule(e, { source: "team", prefix: "hr/", readers: ["alice-x", "carol-x"] }, who);
    expect(widened.held.map((c) => c.kind)).toEqual(["readers_added"]);
    expect(widened.rule.readers).toEqual(["member:alice-x"]);
    const plan = await previewPlan(e);
    expect(plan.changes.map((c) => `${c.prefix}:${c.kind}`)).toEqual(["hr/:readers_added"]);

    // The plan moves (a removal is now held too): the old hash is refused and nothing applies.
    await addRule(e, { source: "team", prefix: "legal/", readers: ["bob-x"] }, who);
    await removeRule(e, "team", "legal/", who);
    await expect(applyPlan(e, plan.plan_hash, who)).rejects.toThrow(/preview again/);
    expect((await listRules(e, "team")).rules.find((r) => r.prefix === "hr/")!.readers).toEqual(["member:alice-x"]);

    const fresh = await previewPlan(e);
    const applied = await applyPlan(e, fresh.plan_hash, who);
    expect(applied.applied.map((c) => `${c.prefix}:${c.kind}`).sort()).toEqual(["hr/:readers_added", "legal/:removed"]);
    const after = await listRules(e, "team");
    expect(after.rules.map((r) => [r.prefix, r.readers])).toEqual([["hr/", ["member:alice-x", "member:carol-x"]]]);
    expect(after.held).toEqual([]);
    const audit = await e.query<{ action: string; outcome: string }>(`SELECT action, outcome FROM access_rule_audit ORDER BY id`);
    expect(audit.rows.map((r) => `${r.action}:${r.outcome}`)).toEqual([
      "add:applied", "add:applied", "add:held", "add:applied", "remove:held", "apply:refused", "apply:applied",
    ]);
  });

  // Value: protects=rule ids are per source, so one prefix in two sources is two rules; fails_when=a rule in one
  // source restricts or replaces the same folder in another.
  it("the same prefix in a second source is its own rule", async () => {
    const e = storage.engine();
    await addRule(e, { source: "other", prefix: "hr/", readers: ["bob-x"] }, who);
    expect((await listRules(e, "team")).rules.find((r) => r.prefix === "hr/")!.readers).toEqual(["member:alice-x", "member:carol-x"]);
    expect((await listRules(e, "other")).rules.map((r) => r.readers)).toEqual([["member:bob-x"]]);
    await expect(addRule(e, { source: "nowhere", prefix: "hr/", readers: ["bob-x"] }, who)).rejects.toThrow(/no source/);
  });
});

describe("enforcement", () => {
  // Value: protects=the rules restrict nothing until switched on, and the switch refuses while any read path class
  // is listed as incomplete; fails_when=a stored rule restricts reads with the switch off, or the switch can be
  // turned on with a known gap.
  it("is off until switched on, and the switch refuses while the internal ingress is open", async () => {
    const e = storage.engine();
    const active = async () => (await e.query<{ a: boolean }>(`SELECT memrain_folder_rules_active() AS a`)).rows[0]!.a;
    expect(await active()).toBe(false);
    expect(FOLDER_RULES_COVERAGE_GAPS).toEqual([]);
    await expect(setFolderRulesEnabled(e, true, who, {})).rejects.toThrow(/MEMRAIN_INTERNAL_TOKEN/);
    expect(await active()).toBe(false);
    expect(await resolveFolderAccess(e, { member: "bob-x", owner: false })).toBeNull();
    await expect(applyTranscriptRule(e, { source: "team", slug: "meetings/standup", participants: ["alice-x"] }, { actor: "ops" }))
      .rejects.toThrow(/folder rules on/);
    await setFolderRulesEnabled(e, true, who, { MEMRAIN_INTERNAL_TOKEN: "internal" });
    expect(await active()).toBe(true);
    const bob = await resolveFolderAccess(e, { member: "bob-x", owner: false });
    expect(bob?.identity).toEqual(["group:crew", "member:bob-x"]);
    expect((await resolveFolderAccess(e, { member: null, owner: false }))?.identity).toEqual([]);
  });

  // Value: protects=the SQL predicate every read path uses and the in-memory rule check agree on every slug,
  // rule and identity; fails_when=the prefix test in memrain_slug_denied drifts from ruleCovers.
  it("the SQL predicate and the rule check agree on generated slugs, rules and identities", async () => {
    const e = storage.engine();
    await registerSource(e, { id: "prop", kind: "vault", pathPrefix: "/prop" });
    const segs = ["a", "b", "c"];
    const slugs = [...new Set(segs.flatMap((x) => segs.flatMap((y) => [`${x}/${y}/p`, `${x}/${y}`, `${x}/p`, `${x}`, `${x}${y}/p`])))];
    const rules = [rule("ra", "a/", ["group:crew"], "prop"), rule("rab", "a/b/", ["member:alice-x"], "prop"),
      rule("rc", "c/", ["member:carol-x", "member:bob-x"], "prop"), rule("rb", "b", ["member:alice-x"], "prop")];
    for (const r of rules) await addRule(e, { source: "prop", ...(r.prefix.endsWith("/") ? { prefix: r.prefix } : { slug: r.prefix }), readers: r.readers, id: r.rule_id }, who);
    for (const identity of [[], ["group:crew", "member:alice-x"], ["group:crew", "member:bob-x"], ["member:carol-x"]]) {
      const r = await e.query<{ slug: string }>(
        `SELECT s AS slug FROM unnest($1::text[]) AS s WHERE NOT memrain_slug_denied('prop', s, $2::text[]) ORDER BY s`, [slugs, identity]);
      expect({ identity, got: r.rows.map((x) => x.slug) }).toEqual({ identity, got: slugs.filter((s) => folderRulesAllow(rules, "prop", s, identity)).sort() });
    }
  });

  // Value: protects=who-can-read lists exactly the enabled members every covering rule admits; fails_when=it
  // reports a member one nested rule refuses, or invents readers for an uncovered slug.
  it("who-can-read names the members every covering rule admits", async () => {
    const e = storage.engine();
    const nested = await whoCanRead(e, "a/b/p", "prop");
    expect(nested.members).toEqual(["alice-x"]);
    expect(nested.rules.map((r) => r.prefix)).toEqual(["a/", "a/b/"]);
    expect((await whoCanRead(e, "a/x", "prop")).members).toEqual(["alice-x", "bob-x"]);
    expect((await whoCanRead(e, "a/x", "prop")).groups).toEqual(["crew"]);
    const open = await whoCanRead(e, "z/x", "prop");
    expect(open.members).toBeNull();
    expect(open.rules).toEqual([]);
  });

  // Value: protects=a page a model wrote follows the rules of what it read: unrecorded it is closed to anyone a
  // rule of its source refuses, recorded it is closed exactly when an input is; fails_when=an answer built from
  // a restricted page reads open, or a recorded answer from open inputs stays closed.
  it("a model-written page follows its inputs, and an unrecorded one is closed to anyone a rule refuses", async () => {
    const e = storage.engine();
    // Imported pages: written from outside, so tested by their own place only.
    await putPage(storage, { slug: "hr/salaries", markdown_body: "restricted", title: "Salaries", source_id: "team", written_by: "import" });
    await putPage(storage, { slug: "notes/open", markdown_body: "open", title: "Open", source_id: "team", written_by: "import" });
    for (const slug of ["answers/from-hr", "answers/from-open", "answers/unrecorded"]) {
      await putPage(storage, { slug, markdown_body: "an answer", title: slug, source_id: "team", written_by: "think" });
    }
    await recordLineageRefs(e, "page", "answers/from-hr", { pages: ["team/hr/salaries"], takes: [], facts: [], events: [] });
    await recordLineageRefs(e, "page", "answers/from-open", { pages: ["notes/open"], takes: [], facts: [], events: [] });
    const denied = async (slug: string, identity: string[]) =>
      (await e.query<{ d: boolean }>(`SELECT memrain_folder_row_denied('page', $1, $2::text[]) AS d`, [slug, identity])).rows[0]!.d;
    const bob = ["group:crew", "member:bob-x"];
    const alice = ["group:crew", "member:alice-x"];
    expect(await denied("answers/from-hr", bob)).toBe(true);
    expect(await denied("answers/from-hr", alice)).toBe(false);
    expect(await denied("answers/from-open", bob)).toBe(false);
    expect(await denied("answers/unrecorded", bob)).toBe(true);
    expect(await denied("answers/unrecorded", ["member:alice-x", "member:carol-x"])).toBe(false);
    // Every spelling of an input names the same page: source/slug, page:// path, the mirror document's path.
    for (const ref of ["team/hr/salaries", "page://team/hr/salaries", "page-truth://team/hr/salaries"]) {
      expect(await e.query<{ d: boolean }>(`SELECT memrain_ref_denied($1, $2::text[]) AS d`, [ref, bob]).then((r) => r.rows[0]!.d)).toBe(true);
    }
    // A spelling two pages answer to names both: the open default-source page literally slugged
    // `team/hr/salaries` does not shadow the restricted `hr/salaries` of source team.
    await putPage(storage, { slug: "team/hr/salaries", markdown_body: "decoy", title: "Decoy", source_id: "default", written_by: "import" });
    expect(await e.query<{ d: boolean }>(`SELECT memrain_ref_denied('team/hr/salaries', $1::text[]) AS d`, [bob]).then((r) => r.rows[0]!.d)).toBe(true);
    // A model rewrite after the inputs were recorded is unknown again until it records its own.
    await putPage(storage, { slug: "answers/from-open", markdown_body: "rewritten", title: "o", source_id: "team", written_by: "drift" });
    expect(await denied("answers/from-open", bob)).toBe(true);
    await recordLineageRefs(e, "page", "answers/from-open", { pages: ["notes/open"], takes: [], facts: [], events: [] });
    expect(await denied("answers/from-open", bob)).toBe(false);
    // An answer built on another answer carries that answer's inputs too.
    await putPage(storage, { slug: "answers/second-hand", markdown_body: "again", title: "again", source_id: "team", written_by: "think" });
    await recordLineageRefs(e, "page", "answers/second-hand", { pages: ["page://team/answers/from-hr"], takes: [], facts: [], events: [] });
    expect(await denied("answers/second-hand", bob)).toBe(true);
  });

  // Value: protects=a fact or timeline row taken from a page a model built from a restricted page is closed with
  // it, by the same full page test the page gets; fails_when=only the source page's own place or one level of its
  // inputs is tested, so a fact drawn from a think answer about hr/ reads open.
  it("a fact or timeline row from a page built on a restricted page is closed with it", async () => {
    const e = storage.engine();
    const bob = ["group:crew", "member:bob-x"];
    const alice = ["group:crew", "member:alice-x"];
    const rowDenied = async (kind: string, id: number, identity: string[]) =>
      (await e.query<{ d: boolean }>(`SELECT memrain_folder_row_denied($1, $2, $3::text[]) AS d`, [kind, String(id), identity])).rows[0]!.d;
    // restricted page -> think answer -> answer built on that answer -> fact and timeline row
    await putPage(storage, { slug: "answers/chain-1", markdown_body: "x", title: "c1", source_id: "team", written_by: "think", written_by_principal: "operator" });
    await recordLineageRefs(e, "page", "answers/chain-1", { pages: ["hr/salaries"], takes: [], facts: [], events: [] });
    await putPage(storage, { slug: "answers/chain-2", markdown_body: "x", title: "c2", source_id: "team", written_by: "think", written_by_principal: "operator" });
    // Recorded as is, without flattening, so the walk has to reach the restricted page itself.
    await e.query(`INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', 'answers/chain-2', 'ref', 'answers/chain-1'), ('page', 'answers/chain-2', 'none', '')`);
    const fact = await addFact(storage, { entity_slug: "notes/open", fact: "a fact from the chain", source_id: "team", source_slug: "answers/chain-2", visibility: "world" });
    const event = await addTimelineEvent(storage, { slug: "notes/open", occurred_at: "2026-01-02T00:00:00Z", event: "an event from the chain", source_chunk_id: "body-timeline:answers/chain-2:0" });
    expect(await rowDenied("fact", fact.id!, bob)).toBe(true);
    expect(await rowDenied("timeline", event.id!, bob)).toBe(true);
    expect(await rowDenied("fact", fact.id!, alice)).toBe(false);
    expect(await rowDenied("timeline", event.id!, alice)).toBe(false);
  });

  // Value: protects=the lineage walk is bounded: inputs within three steps are tested one by one, a cycle ends,
  // and inputs deeper than the cap deny (fail closed); fails_when=the walk recurses without end or a deep chain
  // reads open.
  it("walks at most three steps, ends on cycles and denies past the cap", async () => {
    const e = storage.engine();
    const bob = ["group:crew", "member:bob-x"];
    const chain = async (prefix: string, n: number, root: string) => {
      for (let i = 1; i <= n; i++) {
        await putPage(storage, { slug: `${prefix}/${i}`, markdown_body: "x", title: `${prefix} ${i}`, source_id: "team", written_by: "import" });
        await e.query(`INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', $1, 'ref', $2)`,
          [`${prefix}/${i}`, i === 1 ? root : `${prefix}/${i - 1}`]);
      }
    };
    const denied = async (slug: string) =>
      (await e.query<{ d: boolean }>(`SELECT memrain_folder_row_denied('page', $1, $2::text[]) AS d`, [slug, bob])).rows[0]!.d;
    await chain("notes/open-chain", 3, "notes/open");
    await chain("notes/hr-chain", 3, "hr/salaries");
    await chain("notes/deep-chain", 5, "notes/open");
    expect(await denied("notes/open-chain/3")).toBe(false);
    expect(await denied("notes/hr-chain/3")).toBe(true);
    expect(await denied("notes/deep-chain/3")).toBe(false);
    expect(await denied("notes/deep-chain/5")).toBe(true);
    await putPage(storage, { slug: "notes/loop-a", markdown_body: "x", title: "a", source_id: "team", written_by: "import" });
    await putPage(storage, { slug: "notes/loop-b", markdown_body: "x", title: "b", source_id: "team", written_by: "import" });
    await e.query(`INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', 'notes/loop-a', 'ref', 'notes/loop-b'), ('page', 'notes/loop-b', 'ref', 'notes/loop-a')`);
    expect(await denied("notes/loop-a")).toBe(false);
  });

  // Value: protects=a page counts as written from outside only when every version is (a credential's own write,
  // an importer or a connector); any other version with no recorded inputs closes it to a caller a rule of its
  // source refuses, whatever writer name it carries, until it is vouched for; fails_when=an unknown model
  // writer, or the operator's agent, reads as written from outside.
  it("judges every version: anything not written from outside, and not recorded, is closed", async () => {
    const e = storage.engine();
    const bob = ["group:crew", "member:bob-x"];
    const denied = async (slug: string) =>
      (await e.query<{ d: boolean }>(`SELECT memrain_folder_row_denied('page', $1, $2::text[]) AS d`, [slug, bob])).rows[0]!.d;
    await putPage(storage, { slug: "notes/from-member", markdown_body: "x", title: "m", source_id: "team", written_by: "claude", written_by_principal: "token:bob-laptop" });
    await putPage(storage, { slug: "notes/imported", markdown_body: "x", title: "i", source_id: "team", written_by: "import" });
    await putPage(storage, { slug: "notes/new-writer", markdown_body: "x", title: "n", source_id: "team", written_by: "some-new-synthesis", written_by_principal: "operator" });
    await putPage(storage, { slug: "notes/chat-saved", markdown_body: "x", title: "c", source_id: "team", written_by: "app-chat", written_by_principal: "member:bob-x" });
    expect(await denied("notes/from-member")).toBe(false);
    expect(await denied("notes/imported")).toBe(false);
    expect(await denied("notes/new-writer")).toBe(true);
    expect(await denied("notes/chat-saved")).toBe(true);
    // A later version by an unknown writer closes a page that was written from outside.
    await putPage(storage, { slug: "notes/imported", markdown_body: "y", title: "i", source_id: "team", written_by: "drift" });
    expect(await denied("notes/imported")).toBe(true);
    expect(await vouchPages(e, { slug: "notes/new-writer" }, who)).toEqual({ pages: 1 });
    expect(await denied("notes/new-writer")).toBe(false);
    expect((await vouchPages(e, { source: "team", prefix: "notes/" }, who)).pages).toBeGreaterThanOrEqual(2);
    expect(await denied("notes/imported")).toBe(false);
  });

  // Value: protects=owner-only lineage records the source of an input spelled as a page:// path or a document
  // path, not only a bare slug; fails_when=recordDerivationOrigins drops such an input and its answer reads open.
  it("records the origin source of an input in any spelling", async () => {
    const e = storage.engine();
    await putPage(storage, { slug: "answers/spelled", markdown_body: "x", title: "s", source_id: "default", written_by: "think" });
    await recordDerivationOrigins(e, "page", "answers/spelled", "default", { pages: ["page://team/hr/salaries"], takes: [], facts: [], events: [] });
    const r = await e.query<{ src: string }>(`SELECT origin_source_id AS src FROM derived_origins WHERE row_kind = 'page' AND row_id = 'answers/spelled'`);
    expect(r.rows.map((x) => x.src)).toContain("team");
  });

  // Value: protects=a restricted caller's guard is one InitPlan per statement and the rules are not evaluated per
  // row while switched off; fails_when=the guard is inlined as a per-row function call.
  it("guards each statement with a one-time InitPlan", async () => {
    const e = storage.engine();
    const access = await resolveFolderAccess(e, { member: "bob-x", owner: false });
    const sql = runWithIsolation(null, access, () => `SELECT slug FROM pages p WHERE p.deleted_at IS NULL${andFolderPage("p.slug")}`);
    expect(runWithIsolation(null, null, () => andFolderPage("p.slug"))).toBe("");
    const plan = (await e.query<Record<string, string>>(`EXPLAIN ${sql}`)).rows.map((r) => Object.values(r)[0]).join("\n");
    expect(plan).toMatch(/InitPlan/);
  });
});

describe("migration 201", () => {
  // Value: protects=201 reverts cleanly (rules, held changes, revisions, audit and lineage go) and reapplies
  // once; fails_when=the down file leaves a function or table behind or the forward run is not idempotent.
  it("reverts and reapplies", async () => {
    const e = storage.engine();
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
    await revertMigration(e, 208);
    await revertMigration(e, 207);
    await revertMigration(e, 206);
    await revertMigration(e, 205);
    await revertMigration(e, 204);
    await revertMigration(e, 203);
    await revertMigration(e, 202);
    await revertMigration(e, 201);
    const left = await e.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM information_schema.tables WHERE table_name IN ('access_rules', 'access_rule_pending', 'access_rule_revisions', 'access_rule_audit', 'derived_origin_refs'))::int
            + (SELECT count(*) FROM pg_proc WHERE proname LIKE 'memrain\\_%folder%' OR proname IN ('memrain_slug_denied', 'memrain_ref_denied', 'memrain_doc_slug', 'memrain_chunk_denied', 'memrain_model_page_unvouched'))::int AS n`);
    expect(left.rows[0]!.n).toBe(0);
    expect((await e.query(`SELECT 1 FROM config WHERE key = 'access.folder_rules_enabled'`)).rows).toEqual([]);
    expect((await runMigrationsSwitched(e)).applied.map((m) => m.id)).toEqual([201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
    expect((await runMigrations(e)).applied).toEqual([]);
    expect((await listRules(e)).rules).toEqual([]);
  });
});

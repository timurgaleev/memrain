/**
 * Folder rules on the write side: a caller a rule shuts out of a folder can
 * neither change what is there nor learn from a refusal that it is there.
 *
 * Every tool that names a page is called three times: by the shut-out member
 * on a page that exists, on an address with no page (the two answers must be
 * the same but for the address), and by a listed reader on a page of its own
 * (which must work). A page in an open folder that was built from a restricted
 * one is held to the same answers as a missing page.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { seedMember } from "./helpers/member-seed.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { PROVENANCE_COMPLETE_KEY } from "../src/core/member-isolation.ts";
import { addRule, applyPlan, previewPlan, recordLineageRefs, removeRule, setFolderRulesEnabled } from "../src/core/folder-rules.ts";
import { putPage } from "../src/core/pages.ts";
import { addFact } from "../src/core/facts.ts";

setDefaultTimeout(120000);

const SRC = "team-wiki";
const SECRET = "SALARYSECRET";
const BODY = `Alice earns 100, says ${SECRET}.\n\n<!--- memrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|\n| 1 | ${SECRET} is too low | take | world | 0.6 | 2026-01-01 | chat |\n<!--- memrain:takes:end -->\n`;
const who = { actor: "test", via: "cli" } as const;

let tmp: string;
let storage: Storage;

const member = (m: string): AuthInfo => ({ token: `t-${m}`, clientId: `c-${m}`, scopes: ["read", "write"], sourceId: SRC, allowedSources: [SRC], isPublic: false, memberId: m });
const bob = member("bob");
const hr = member("hr");

async function call(name: string, args: Record<string, unknown>, authInfo?: AuthInfo): Promise<{ text: string; ok: boolean }> {
  const r = await dispatchTool(storage, { name, arguments: args }, authInfo ? { authInfo } : {});
  const text = r.content[0]!.text;
  return { text, ok: r.isError !== true && (JSON.parse(text) as { ok?: boolean }).ok !== false };
}

/** The page as stored, with its version count: what a refused write must leave alone. */
async function stored(slug: string): Promise<string> {
  const r = await storage.engine().query(
    `SELECT p.markdown_body, p.deleted_at IS NULL AS live, (SELECT count(*)::int FROM page_versions v WHERE v.slug = p.slug) AS versions,
            (SELECT count(*)::int FROM tags t WHERE t.slug = p.slug) AS tags, (SELECT count(*)::int FROM timeline_events e WHERE e.slug = p.slug) AS events,
            (SELECT count(*)::int FROM raw_data d WHERE d.slug = p.slug) AS raw, (SELECT count(*)::int FROM links l WHERE p.slug IN (l.source_slug, l.target_slug)) AS links,
            (SELECT count(*)::int FROM entity_facts f WHERE f.entity_slug = p.slug AND f.forgotten_at IS NULL) AS facts
       FROM pages p WHERE p.slug = $1`, [slug]);
  return JSON.stringify(r.rows);
}

const seed = (slug: string) => putPage(storage, { slug, title: "T", markdown_body: BODY, source_id: SRC, written_by: "c-hr", written_by_principal: "client:c-hr" });

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-folder-writes-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const e = storage.engine();
  await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ($1, 'other', '/tw')`, [SRC]);
  for (const m of ["bob", "hr", "own"]) await seedMember(e, m, {}, who);
  await setOwner(e, "own");
  await e.query(`INSERT INTO config (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO NOTHING`, [PROVENANCE_COMPLETE_KEY]);
  await addRule(e, { source: SRC, prefix: "hr/", readers: ["member:hr"] }, who);
  await setFolderRulesEnabled(e, true, who, { MEMRAIN_INTERNAL_TOKEN: "x" });
  await seed("open/target");
});
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

interface WriteRow {
  tool: string;
  args: (slug: string) => Record<string, unknown>;
  /** The page is soft-deleted before the call. */
  deleted?: boolean;
  /** Makes a page or an entry at a free address, so a refusal by address alone is right and a page open by place is not held back. */
  creates?: boolean;
}

const ROWS: WriteRow[] = [
  { tool: "page_put", creates: true, args: (slug) => ({ slug, title: "X", markdown_body: "Replaced by the caller.", force: true, allow_shrink: true }) },
  { tool: "page_append", args: (slug) => ({ slug, content: "Added by the caller." }) },
  { tool: "page_edit", args: (slug) => ({ slug, expected_version: 1, edits: [{ old_text: "Alice", new_text: "Bob" }] }) },
  { tool: "page_edit", args: (slug) => ({ slug, expected_version: 7, edits: [{ old_text: "Alice", new_text: "Bob" }], request_id: "edit-1" }) },
  { tool: "page_revert", args: (slug) => ({ slug, version: 1 }) },
  { tool: "page_delete", args: (slug) => ({ slug }) },
  { tool: "page_delete", args: (slug) => ({ slug, expected_version: 7 }) },
  { tool: "page_restore", deleted: true, args: (slug) => ({ slug }) },
  { tool: "page_rename", args: (slug) => ({ from: slug, to: "open/moved", expected_version: 1 }) },
  { tool: "page_rename", args: (slug) => ({ from: slug, to: "open/moved", expected_version: 7 }) },
  { tool: "page_rename", args: (slug) => ({ from: slug, to: "open/target", expected_version: 1 }) },
  { tool: "add_tag", args: (slug) => ({ slug, tag: "zz" }) },
  { tool: "remove_tag", args: (slug) => ({ slug, tag: "zz" }) },
  { tool: "put_raw_data", args: (slug) => ({ slug, source: "m", data: { a: 1 } }) },
  { tool: "add_timeline_event", args: (slug) => ({ slug, occurred_at: "2026-01-01T00:00:00Z", event: "something happened" }) },
  { tool: "link", args: (slug) => ({ source_slug: slug, target_slug: "open/target", type: "knows" }) },
  { tool: "link", creates: true, args: (slug) => ({ source_slug: "open/target", target_slug: slug, type: "knows" }) },
  { tool: "unlink", args: (slug) => ({ source_slug: slug, target_slug: "open/target", type: "knows" }) },
  { tool: "unlink", args: (slug) => ({ source_slug: "open/target", target_slug: slug, type: "knows" }) },
  { tool: "takes_add", args: (slug) => ({ slug, expected_version: 1, claim: "tea is good", kind: "take", holder: "world", dry_run: true }) },
  { tool: "takes_update", args: (slug) => ({ slug, expected_version: 1, row_num: 1, weight: 0.5, dry_run: true }) },
  { tool: "takes_update", args: (slug) => ({ slug, expected_version: 7, row_num: 1, weight: 0.5, dry_run: true }) },
  { tool: "takes_update", args: (slug) => ({ slug, expected_version: 1, row_num: 1, weight: 0.5 }) },
  { tool: "takes_supersede", args: (slug) => ({ slug, expected_version: 1, row_num: 1, claim: "tea is fine", dry_run: true }) },
  { tool: "takes_resolve", args: (slug) => ({ slug, expected_version: 1, row_num: 1, quality: "correct", evidence: "seen", dry_run: true }) },
  { tool: "add_fact", creates: true, args: (slug) => ({ entity_slug: slug, fact: "The caller says hello." }) },
  { tool: "add_fact", creates: true, args: (slug) => ({ items: [{ entity_slug: slug, fact: "The caller says hello." }] }) },
  { tool: "ontology_propose", creates: true, args: (slug) => ({ entity: slug, dimension: "role", value: "clerk" }) },
];

describe("a write on a page a folder rule closes", () => {
  let n = 0;
  for (const row of ROWS) {
    const label = `${row.tool} ${JSON.stringify(row.args("<page>")).slice(0, 110)}`;
    it(label, async () => {
      n += 1;
      const [shut, absent, built, free, own] = [`hr/page-${n}`, `hr/none-${n}`, `open/built-${n}`, `open/none-${n}`, `hr/own-${n}`];
      for (const slug of [shut, built, own]) await seed(slug);
      // Built from a restricted page, in a folder no rule names.
      await recordLineageRefs(storage.engine(), "page", built, { pages: [shut], takes: [], facts: [], events: [] });
      if (row.deleted) await storage.engine().query(`UPDATE pages SET deleted_at = NOW() WHERE slug = ANY($1)`, [[shut, built, own]]);

      const before = await stored(shut);
      const refused = await call(row.tool, row.args(shut), bob);
      expect(refused.text).not.toContain(SECRET);
      expect(await stored(shut)).toBe(before);
      const missing = await call(row.tool, row.args(absent), bob);
      expect(refused.text.replaceAll(shut, "<page>")).toBe(missing.text.replaceAll(absent, "<page>"));

      if (!row.creates) {
        const beforeBuilt = await stored(built);
        const lineage = await call(row.tool, row.args(built), bob);
        expect(await stored(built)).toBe(beforeBuilt);
        const nothing = await call(row.tool, row.args(free), bob);
        expect(lineage.text.replaceAll(built, "<page>")).toBe(nothing.text.replaceAll(free, "<page>"));
      } else {
        expect(refused.ok).toBe(false);
        expect(refused.text).toContain("permission_denied");
      }

      // The listed reader still writes; a wrong version is its only refusal.
      const args = row.args(own);
      if (args.expected_version === 7 || args.to === "open/target") return;
      if (args.to !== undefined) args.to = `${String(args.to)}-${n}`;
      const allowed = await call(row.tool, args, hr);
      expect(allowed).toMatchObject({ ok: true });
    });
  }

  it("page_put does not replace a page built from a restricted one", async () => {
    await seed("hr/src");
    await seed("open/answer");
    await recordLineageRefs(storage.engine(), "page", "open/answer", { pages: ["hr/src"], takes: [], facts: [], events: [] });
    const before = await stored("open/answer");
    const r = await call("page_put", { slug: "open/answer", title: "X", markdown_body: "Replaced.", expected_version: 1 }, bob);
    expect(r.text).toContain("permission_denied");
    expect(await stored("open/answer")).toBe(before);
  });

  it("a rename into a closed folder is refused alike for a taken and a free address", async () => {
    await seed("hr/taken");
    await seed("open/mine");
    const taken = await call("page_rename", { from: "open/mine", to: "hr/taken", expected_version: 7 }, bob);
    const free = await call("page_rename", { from: "open/mine", to: "hr/free", expected_version: 7 }, bob);
    expect(taken.text).toContain("permission_denied");
    expect(taken.text.replaceAll("hr/taken", "<page>")).toBe(free.text.replaceAll("hr/free", "<page>"));
  });

  it("a renamed page keeps what it was built from", async () => {
    for (const slug of ["hr/plan", "open/digest", "open/second"]) await seed(slug);
    await recordLineageRefs(storage.engine(), "page", "open/digest", { pages: ["hr/plan"], takes: [], facts: [], events: [] });
    await recordLineageRefs(storage.engine(), "page", "open/second", { pages: ["open/digest"], takes: [], facts: [], events: [] });
    await storage.engine().query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', 'open/digest', 'own-private')`);
    expect((await call("page_rename", { from: "open/digest", to: "open/digest-2", expected_version: 1 })).ok).toBe(true);
    for (const slug of ["open/digest-2", "open/second"]) expect((await call("page_get", { slug }, bob)).text).toContain("not_found");
    const origins = await storage.engine().query<{ row_id: string }>(`SELECT row_id FROM derived_origins WHERE origin_source_id = 'own-private'`);
    expect(origins.rows.map((r) => r.row_id)).toEqual(["open/digest-2"]);
  });

  it("purge neither lists nor removes a closed page", async () => {
    await seed("hr/old");
    await seed("open/old");
    await storage.engine().query(`UPDATE pages SET deleted_at = NOW() - INTERVAL '90 days' WHERE slug IN ('hr/old', 'open/old')`);
    const admin: AuthInfo = { ...bob, scopes: ["read", "write", "admin"] };
    const plan = await call("purge_deleted_pages", { dry_run: true }, admin);
    expect(plan.text).toContain("open/old");
    expect(plan.text).not.toContain("hr/old");
    const { plan_hash } = JSON.parse(plan.text) as { plan_hash: string };
    expect((await call("purge_deleted_pages", { expected_plan_hash: plan_hash }, admin)).text).toContain('"count":1');
    expect(await stored("hr/old")).not.toBe("[]");
    expect(await stored("open/old")).toBe("[]");
  });

  it("add_fact does not retire a fact a rule closes", async () => {
    await seed("hr/pay");
    const old = await addFact(storage, { entity_slug: "people/alice", fact: "Alice earns 100", source_slug: "hr/pay", source_id: SRC, visibility: "world" });
    const r = await call("add_fact", { entity_slug: "people/alice", fact: "Alice earns 5", replaces: old.id }, bob);
    expect(r.text).toContain("not_live_or_out_of_scope");
    const live = await storage.engine().query<{ live: boolean }>(`SELECT forgotten_at IS NULL AS live FROM entity_facts WHERE id = $1`, [old.id]);
    expect(live.rows[0]!.live).toBe(true);
  });

  it("a permitted member links an existing page to a name with no page yet, and unlinks it", async () => {
    await seed("open/linker");
    const args = { source_slug: "open/linker", target_slug: "open/not-written-yet", type: "knows" };
    expect(await call("link", args, bob)).toMatchObject({ ok: true });
    expect(JSON.parse((await call("unlink", args, bob)).text)).toMatchObject({ removed: 1 });
    // The page the link starts from must exist, as before.
    expect((await call("link", { ...args, source_slug: "open/not-there" }, bob)).ok).toBe(false);
  });

  it("a page built from a restricted one is not a link target either", async () => {
    for (const slug of ["hr/src-link", "open/built-link", "open/from-link"]) await seed(slug);
    await recordLineageRefs(storage.engine(), "page", "open/built-link", { pages: ["hr/src-link"], takes: [], facts: [], events: [] });
    const r = await call("link", { source_slug: "open/from-link", target_slug: "open/built-link", type: "knows" }, bob);
    expect(r.text).toContain("permission_denied");
    expect(await stored("open/built-link")).toContain('"links":0');
  });

  it("a new single value neither ends nor names a value a rule closes", async () => {
    for (const slug of ["open/worker", "open/dated", "hr/site-a", "hr/site-b", "hr/site-old", "open/site-c"]) await seed(slug);
    const until = async (target: string) => (await storage.engine().query<{ until: string | null }>(
      `SELECT valid_until::text AS until FROM links WHERE target_slug = $1`, [target])).rows[0]!.until;
    const works = (source_slug: string, target_slug: string, dates: Record<string, string>) => ({ source_slug, target_slug, type: "works_at", ...dates });
    expect((await call("link", works("open/worker", "hr/site-a", { valid_from: "2025-01-01" }), hr)).ok).toBe(true);
    const next = await call("link", works("open/worker", "open/site-c", { valid_from: "2026-01-01" }), bob);
    expect(next.ok).toBe(false);
    expect(next.text).not.toMatch(/site-a|2025/);
    expect(await until("hr/site-a")).toBeNull();
    // A later hidden value would bound the new one: refused too, not shown through the end date.
    expect((await call("link", works("open/dated", "hr/site-b", { valid_from: "2027-01-01" }), hr)).ok).toBe(true);
    const early = await call("link", works("open/dated", "open/site-c", { valid_from: "2026-01-01" }), bob);
    expect(early.ok).toBe(false);
    expect(early.text).not.toMatch(/site-b|2027/);
    // The listed reader still moves on, and is told what ended.
    expect(JSON.parse((await call("link", works("open/worker", "open/site-c", { valid_from: "2026-01-01" }), hr)).text)).toMatchObject({ closed: "hr/site-a" });
    // A hidden value the new one leaves alone does not block it.
    expect((await call("link", works("open/target", "hr/site-old", { valid_from: "2020-01-01", valid_until: "2021-01-01" }), hr)).ok).toBe(true);
    expect((await call("link", works("open/target", "open/site-c", { valid_from: "2026-01-01" }), bob)).ok).toBe(true);
  });

  it("a restatement neither refreshes nor returns the claim a rule closes", async () => {
    await seed("hr/claims");
    const old = await addFact(storage, { entity_slug: "people/dora", fact: "Dora leads the shop", source_slug: "hr/claims", source_id: SRC, visibility: "world", written_by: "client:c-bob", confidence: 0.5 });
    const said = JSON.parse((await call("add_fact", { entity_slug: "people/dora", fact: "Dora leads the shop", confidence: 0.9 }, bob)).text) as { id: number; inserted: boolean };
    expect(said).toMatchObject({ inserted: true });
    expect(said.id).not.toBe(old.id!);
    const kept = await storage.engine().query<{ confidence: number }>(`SELECT confidence FROM entity_facts WHERE id = $1`, [old.id]);
    expect(Number(kept.rows[0]!.confidence)).toBe(0.5);
  });

  it("a receipt is not replayed once what it names is closed, and is again when it opens", async () => {
    await seed("later/quokka");
    const batch = { items: [{ entity_slug: "quokka", fact: "Quokkas smile." }], request_id: "batch-1" };
    const single = { entity_slug: "quokka", fact: "Quokkas hop.", request_id: "single-1" };
    for (const args of [batch, single]) expect((await call("add_fact", args, bob)).text).toContain("later/quokka");
    await addRule(storage.engine(), { source: SRC, prefix: "later/", readers: ["member:hr"] }, who);
    for (const args of [batch, single]) {
      const r = await call("add_fact", args, bob);
      expect(r.ok).toBe(false);
      expect(r.text).not.toContain("later/");
    }
    await removeRule(storage.engine(), SRC, "later/", who);
    await applyPlan(storage.engine(), (await previewPlan(storage.engine())).plan_hash, who);
    for (const args of [batch, single]) expect(JSON.parse((await call("add_fact", args, bob)).text)).toMatchObject({ replayed: true });
  });

  it("the operator writes anywhere", async () => {
    await seed("hr/op");
    expect((await call("page_append", { slug: "hr/op", content: "By the operator." })).ok).toBe(true);
    expect((await call("page_rename", { from: "hr/op", to: "open/op", expected_version: 2 })).ok).toBe(true);
  });
});

describe("a bare entity name", () => {
  it("never resolves to, or lists, a page a rule closes", async () => {
    await seed("hr/zebulon");
    const r = await call("add_fact", { entity_slug: "zebulon", fact: "Zebulon likes tea." }, bob);
    expect(r.text).not.toContain("hr/zebulon");
    expect((await call("add_fact", { entity_slug: "zebulon", fact: "Zebulon likes coffee." }, hr)).text).toContain("hr/zebulon");
  });
});

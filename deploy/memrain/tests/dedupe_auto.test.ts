/**
 * Automatic duplicate-person merges and the per-class counts: a pair merges
 * only when an email or phone is held by exactly those two person pages, the
 * names agree and nothing differs; the older page is kept; the preview hash
 * gates the apply; every merge is recorded and undoable; the daemon is off by
 * default; `dedupe classes` counts per class and samples by seed alone.
 * Value: protects=no wrong automatic merge and every merge reversible; fails_when=an ambiguous holder, a
 * conflict or a page in two groups merges, a stale plan applies, or a merge leaves no record; why_new=new auto path; seam=none
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { applyAutoMerges, dedupeClasses, mergeAutoPair, planAutoMerges, seededPick } from "../src/core/dedupe-auto.ts";
import { undoMergeRecord } from "../src/core/entity-merge.ts";
import { rejectDuplicatePair } from "../src/commands/dedupe.ts";
import { DEDUPE_AUTO_DAEMON } from "../src/core/dedupe-daemon.ts";
import { listDaemons } from "../src/core/daemons/registry.ts";

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-dedupe-auto-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function person(slug: string, title: string, truth: Record<string, unknown>, createdAt?: string): Promise<void> {
  await putPage(storage, { slug, type: "person", title, compiled_truth: truth, markdown_body: `${title}.` });
  if (createdAt) await storage.engine().query(`UPDATE pages SET created_at = $2::timestamptz WHERE slug = $1`, [slug, createdAt]);
}

const live = async (slug: string) =>
  (await storage.engine().query<{ live: boolean }>(`SELECT deleted_at IS NULL AS live FROM pages WHERE slug = $1`, [slug])).rows[0]?.live;

describe("dedupe auto", () => {
  it("plans only unique email/phone holders, keeps the older page, and applies behind the hash", async () => {
    await person("people/ana-lee", "Ana Lee", { email: "ana@example.net" }, "2024-01-01T00:00:00Z");
    await person("people/ana-lee-2", "Ana Lee", { emails: ["ANA@example.net"] }, "2025-01-01T00:00:00Z");
    // A phone three pages hold: ambiguous, links nothing.
    await person("people/bo-a", "Bo Kim", { phone: "+1 555 0100 200" });
    await person("people/bo-b", "Bo Kim", { phone: "+1 555 0100 200" });
    await person("people/bo-c", "Bo Kim", { phone: "+1 555 0100 200" });
    // Shared email but the names differ: a conflict.
    await person("people/cy-one", "Cy One", { email: "cy@example.net" });
    await person("people/cy-two", "Dee Two", { email: "cy@example.net" });
    // Shared phone but different LinkedIn: a veto.
    await person("people/ed-a", "Ed Park", { phone: "5550199001", linkedin: "in/ed-a" });
    await person("people/ed-b", "Ed Park", { phone: "5550199001", linkedin: "in/ed-b" });
    // A role mailbox is never a key for a person.
    await person("people/fi-a", "Fi Wong", { email: "team@example.net" });
    await person("people/fi-b", "Fi Wong", { email: "team@example.net" });

    const plan = await planAutoMerges(storage.engine());
    expect(plan.pairs).toEqual([{
      source_id: "default", from: "people/ana-lee-2", to: "people/ana-lee", group: expect.any(String), keys: ["email"], name: "Ana Lee",
      revisions: { from: expect.any(String), to: expect.any(String) },
    }]);
    expect(plan.plan_hash).toMatch(/^[0-9a-f]{16}$/);

    await expect(applyAutoMerges(storage, { expect: "0000000000000000" })).rejects.toThrow(/plan changed/);
    expect(await live("people/ana-lee-2")).toBe(true);

    const { outcomes } = await applyAutoMerges(storage, { expect: plan.plan_hash });
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.merged).toBe(true);
    expect(await live("people/ana-lee-2")).toBe(false);
    expect(await live("people/bo-a")).toBe(true);
    expect(await live("people/cy-two")).toBe(true);
    expect(await live("people/ed-b")).toBe(true);
    expect((await planAutoMerges(storage.engine())).pairs).toEqual([]);

    expect((await undoMergeRecord(storage, outcomes[0]!.merge_id!)).status).toBe("undone");
    expect(await live("people/ana-lee-2")).toBe(true);
  });

  it("sets aside a page in another group and skips a rejected pair", async () => {
    await person("people/gu-a", "Gu Lin", { email: "gu@example.net" });
    await person("people/gu-b", "Gu Lin", { email: "gu@example.net", github: "gulin" });
    await person("people/gu-c", "Gu Lin", { github: "gulin" });
    await person("people/ha-a", "Ha Moe", { phone: "5550123456" });
    await person("people/ha-b", "Ha Moe", { phone: "5550123456" });
    await rejectDuplicatePair(storage, "default", "people/ha-a", "people/ha-b");
    const plan = await planAutoMerges(storage.engine());
    expect(plan.pairs).toEqual([]);
    expect(plan.set_aside.map((s) => s.reason)).toEqual(["in_other_group"]);
  });

  it("never merges an untitled page, a first name alone, or a role mailbox", async () => {
    await person("people/x1", "", { email: "x@example.net" });
    await person("people/x2", "", { email: "x@example.net" });
    await person("people/jo-1", "Jo", { phone: "5550100777" });
    await person("people/jo-2", "Jo", { phone: "5550100777" });
    await person("people/ka-1", "Kai Moe", { email: "office@example.net" });
    await person("people/ka-2", "Kai Moe", { email: "office@example.net" });
    expect((await planAutoMerges(storage.engine())).pairs).toEqual([]);
  });

  it("works each pair's evidence out again under the merge's locks, from current rows", async () => {
    const e = storage.engine();
    await person("people/lu-a", "Lu Park", { email: "lu@example.net" }, "2024-01-01T00:00:00Z");
    await person("people/lu-b", "Lu Park", { email: "lu@example.net" }, "2025-01-01T00:00:00Z");
    const plan = await planAutoMerges(e);
    const pair = plan.pairs[0]!;
    // A third holder committed with an earlier timestamp (a writer whose transaction began before the plan).
    await person("people/lu-c", "Lu Park Jr", { email: "lu@example.net" });
    await e.query(`UPDATE pages SET updated_at = '2000-01-01T00:00:00Z' WHERE slug = 'people/lu-c'`);
    expect(await mergeAutoPair(storage, pair)).toMatchObject({ merged: false, reason: expect.stringMatching(/evidence changed/) });
    await e.query(`DELETE FROM pages WHERE slug = 'people/lu-c'`);
    // A stale plan carrying a page's new revision: the name changed meanwhile.
    await person("people/lu-b", "Lu Parks", { email: "lu@example.net" });
    const rev = (await e.query<{ r: string }>(`SELECT updated_at::text AS r FROM pages WHERE slug = 'people/lu-b'`)).rows[0]!.r;
    const stale = { ...pair, revisions: { ...pair.revisions, [pair.from === "people/lu-b" ? "from" : "to"]: rev } };
    expect(await mergeAutoPair(storage, stale)).toMatchObject({ merged: false, reason: expect.stringMatching(/evidence changed/) });
    await person("people/lu-b", "Lu Park", { email: "lu@example.net" });
    // A page written since the plan, and a pair recorded as different since.
    expect(await mergeAutoPair(storage, pair)).toMatchObject({ merged: false, reason: expect.stringMatching(/page changed/) });
    const fresh = await planAutoMerges(e);
    await rejectDuplicatePair(storage, "default", "people/lu-a", "people/lu-b");
    expect(await mergeAutoPair(storage, fresh.pairs[0]!)).toMatchObject({ merged: false, reason: expect.stringMatching(/evidence changed/) });
    expect(await live("people/lu-b")).toBe(true);
  });

  it("never merges across folders, a quarantined page, or a different owner-only lineage, in the plan or under the locks", async () => {
    const e = storage.engine();
    // Different parent folders: the kept page's folder rules would widen the folded page's readers.
    await person("people/mo-a", "Mo Ray", { email: "mo@example.net" });
    await person("clients/mo-b", "Mo Ray", { email: "mo@example.net" });
    // A quarantined mirror.
    await person("people/ny-a", "Ny Sol", { email: "ny@example.net" });
    await person("people/ny-b", "Ny Sol", { email: "ny@example.net" });
    await e.query(`INSERT INTO documents (id, source_path, source_id, frontmatter) VALUES ('ny-held', 'page://people/ny-b', 'default', '{"quarantine": {"reason": "x"}}'::jsonb)`);
    // One page derived from an owner-only source.
    await person("people/oz-a", "Oz Tan", { email: "oz@example.net" });
    await person("people/oz-b", "Oz Tan", { email: "oz@example.net" });
    await e.query(`INSERT INTO sources (id, kind, path_prefix, owner_only) VALUES ('dm', 'other', 'dm/', true)`);
    await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', 'people/oz-b', 'dm')`);
    // The control pair still merges.
    await person("people/pa-a", "Pa Lin", { email: "pa@example.net" });
    await person("people/pa-b", "Pa Lin", { email: "pa@example.net" });

    const plan = await planAutoMerges(e);
    expect(plan.pairs).toHaveLength(1);
    expect(plan.pairs[0]!.from.startsWith("people/pa-")).toBe(true);
    expect(plan.set_aside.filter((s) => s.reason === "readers_differ").map((s) => s.members[0]!.split("/")[1]!.slice(0, 2)).sort()).toEqual(["mo", "oz"]);
    expect(plan.pairs.some((p) => p.from.startsWith("people/ny-"))).toBe(false);

    // A pair planned before one page gained owner-only lineage is refused under the merge's locks.
    const pa = plan.pairs[0]!;
    await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', $1, 'dm')`, [pa.to]);
    expect(await mergeAutoPair(storage, pa)).toMatchObject({ merged: false, reason: expect.stringMatching(/owner-only lineage/) });
    expect(await live(pa.from)).toBe(true);
    // And one planned before a page was quarantined.
    await e.query(`DELETE FROM derived_origins WHERE row_id = $1`, [pa.to]);
    await e.query(`INSERT INTO documents (id, source_path, source_id, frontmatter) VALUES ('pa-held', $1, 'default', '{"quarantine": {"reason": "x"}}'::jsonb)`, [`page://${pa.to}`]);
    expect(await mergeAutoPair(storage, pa)).toMatchObject({ merged: false });
    expect(await live(pa.from)).toBe(true);
  });

  it("never merges a pair whose readers a rule, a participant share or the pages' inputs tell apart", async () => {
    const e = storage.engine();
    const rule = (src: string, prefix: string) => e.query(
      `INSERT INTO access_rules (source_id, prefix, rule_id, readers, revision, created_by) VALUES ($1, $2, $3, '{}', 1, 'test')`,
      [src, prefix, prefix.replace(/[^a-z0-9]+/g, "-").replace(/-$/, "")]);
    for (const [n, name] of [["qa", "Qa Rin"], ["ri", "Ri Sun"], ["so", "So Tam"], ["ta", "Ta Uhl"]] as const) {
      await person(`people/${n}-a`, name, { email: `${n}@example.net` }, "2024-01-01T00:00:00Z");
      await person(`people/${n}-b`, name, { email: `${n}@example.net` }, "2025-01-01T00:00:00Z");
    }
    // One rule covers the whole folder: it tells no two of these pages apart.
    await rule("default", "people/");
    expect((await planAutoMerges(e)).pairs).toHaveLength(4);
    // qa: a rule for one page only. ri: another source behind one page. so: one page a model wrote from an input.
    await rule("default", "people/qa-b");
    await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('team', 'other', 'team/')`);
    await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', 'people/ri-b', 'team')`);
    await e.query(`INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', 'people/so-b', 'ref', 'board/plan')`);
    const plan = await planAutoMerges(e);
    expect(plan.pairs.map((p) => p.from)).toEqual(["people/ta-b"]);
    expect(plan.set_aside.map((s) => `${s.members[0]!.slice(7, 9)} ${s.reason}`).sort()).toEqual(["qa readers_differ", "ri readers_differ", "so readers_differ"]);

    // Planned while equal, told apart before the merge: refused under its locks, nothing folded.
    const ta = plan.pairs[0]!;
    await rule("default", "people/ta-b");
    expect(await mergeAutoPair(storage, ta)).toMatchObject({ merged: false, reason: expect.stringMatching(/folder rule/) });
    await e.query(`DELETE FROM access_rules WHERE prefix = 'people/ta-b'`);
    await e.query(`INSERT INTO meeting_participant_sources (source_id, enabled_by) VALUES ('default', 'test')`);
    expect(await mergeAutoPair(storage, ta)).toMatchObject({ merged: false, reason: expect.stringMatching(/participants/) });
    expect(await live("people/ta-b")).toBe(true);
    await e.query(`DELETE FROM meeting_participant_sources`);
    expect(await mergeAutoPair(storage, ta)).toMatchObject({ merged: true });
  });

  it("stops between pairs once the run is aborted", async () => {
    await person("people/ra-a", "Ra Kim", { email: "ra@example.net" });
    await person("people/ra-b", "Ra Kim", { email: "ra@example.net" });
    const ctl = new AbortController();
    ctl.abort();
    const { plan, outcomes } = await applyAutoMerges(storage, { signal: ctl.signal });
    expect(plan.pairs).toHaveLength(1);
    expect(outcomes).toEqual([]);
    expect(await live("people/ra-b")).toBe(true);
  });

  it("the daemon is registered and off by default", () => {
    expect(DEDUPE_AUTO_DAEMON.defaultEnabled).toBe(false);
    expect(DEDUPE_AUTO_DAEMON.paid).toBe(false);
    expect(listDaemons().map((d) => d.name)).toContain("dedupe_auto");
  });
});

describe("dedupe classes", () => {
  it("counts groups per class and kind, and samples by seed alone", async () => {
    await person("people/ana-lee", "Ana Lee", { email: "ana@example.net" });
    await person("people/ana-lee-2", "Ana Lee", { email: "ana@example.net" });
    await person("people/hal", "Hal Example", { linkedin: "in/hal" });
    await person("people/hal-2", "Hal Example", { linkedin: "in/hal" });
    await person("people/cy-one", "Cy One", { email: "cy@example.net" });
    await person("people/cy-two", "Dee Two", { email: "cy@example.net" });
    const r = await dedupeClasses(storage.engine(), { sample: 1, seed: 7 });
    expect(r.groups).toBe(3);
    expect(r.by_class).toEqual({ clean: 1, likely: 1, conflict: 1 });
    expect(r.by_kind.person).toEqual({ clean: 1, likely: 1, conflict: 1 });
    expect(r.auto_eligible).toBe(1);
    expect(r.sample.conflict.map((g) => g.members)).toEqual([["people/cy-one", "people/cy-two"]]);
    expect(await dedupeClasses(storage.engine(), { sample: 1, seed: 7 })).toEqual(r);
  });

  it("seededPick is deterministic and returns every item when fewer", () => {
    const items = Array.from({ length: 20 }, (_, i) => i);
    expect(seededPick(items, 5, 42)).toEqual(seededPick(items, 5, 42));
    expect(seededPick(items, 5, 42)).not.toEqual(seededPick(items, 5, 43));
    expect(seededPick([1, 2], 5, 1).sort()).toEqual([1, 2]);
  });
});

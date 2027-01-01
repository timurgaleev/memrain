/**
 * Page rename primitive (Item 2) — carries substrate across a new slug within
 * the global-slug-PK model and leaves a durable redirect. PGLite-backed.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { appendPage, deletePage, getPage, putPage, renamePage, pageVersions } from "../src/core/pages.ts";
import { addLink, graphNeighbors } from "../src/core/links.ts";
import { addTag, getTags } from "../src/core/tags.ts";
import { resolveSlugWithAlias } from "../src/core/slug-aliases.ts";
import { purgeDeletedPages } from "../src/core/pages-purge.ts";
import { entityPageOf, isRejectedPair, readRejections, recordRejection, scanEntityPages } from "../src/core/entity-duplicates.ts";
import { pageThreadRef } from "../src/core/loops/conversations.ts";

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-rename-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("renamePage", () => {
  // Value: protects=what else hangs on a page's name (ratings, the facts reader's paid memory, the event's timeline rows, the owner of a link);
  // fails_when=a new or existing table is deleted with the old row or stays under the old name; why_new=only versions, links, tags and facts were checked.
  it("takes the ratings, the reader's memory, the event rows and the link owners along", async () => {
    const e = storage.engine();
    await putPage(storage, { slug: "meetings/a", type: "meeting", title: "A", markdown_body: "body" });
    await putPage(storage, { slug: "people/bob", type: "person" });
    await e.exec(`
      INSERT INTO retrieval_feedback (source_id, slug, principal_hash, tier, rating, signal) VALUES ('default', 'meetings/a', '${"a".repeat(64)}', 'owner', 1, 'explicit');
      INSERT INTO retrieval_weights (source_id, slug, weight, n, content_hash) VALUES ('default', 'meetings/a', 0.7, 1, 'h');
      INSERT INTO facts_window_reads (source_id, slug, read_key, facts) VALUES ('default', 'meetings/a', '${"a".repeat(64)}', 1);
      INSERT INTO facts_page_cuts (source_id, slug, content_hash) VALUES ('default', 'meetings/a', 'h');
      INSERT INTO facts_backfill_scans (source_id, slug, content_hash, extractor_version, outcome) VALUES ('default', 'meetings/a', 'h', 'v', 'extracted');
      INSERT INTO timeline_events (slug, occurred_at, event, source_label, source_id, event_slug) VALUES ('people/bob', now(), 'met', 'x', 'default', 'meetings/a');
      INSERT INTO links (source_slug, target_slug, type, source_id, link_source, origin_slug) VALUES ('people/bob', 'meetings/a', 'attended', 'default', 'frontmatter', 'meetings/a');`);
    expect((await renamePage(storage, "meetings/a", "meetings/b")).renamed).toBe(true);
    for (const [table, column] of [
      ["retrieval_feedback", "slug"], ["retrieval_weights", "slug"], ["facts_window_reads", "slug"], ["facts_page_cuts", "slug"],
      ["facts_backfill_scans", "slug"], ["timeline_events", "event_slug"], ["links", "origin_slug"],
    ] as const) {
      expect([table, (await e.query(`SELECT ${column} AS slug FROM ${table} WHERE ${column} LIKE 'meetings/%'`)).rows]).toEqual([table, [{ slug: "meetings/b" }]]);
    }
  });

  // Value: protects=the owner's "these are different people" and their answers about learned things; fails_when=a rename
  // brings the same question back, or the note loses the page; why_new=two people without an e-mail are kept apart by name alone.
  it("takes the 'different people' decision and the learned items along, whichever page is renamed", async () => {
    const e = storage.engine();
    for (const slug of ["people/anna", "people/anna-l"]) await putPage(storage, { slug, type: "person", title: "Anna Lee", markdown_body: "x" });
    const scan = () => scanEntityPages(e, {});
    const first = await scan();
    await recordRejection(e, entityPageOf(first, "default", "people/anna")!, entityPageOf(first, "default", "people/anna-l")!, "owner");
    await e.exec(`
      INSERT INTO learned_items (source_id, kind, target_key, subject_slug, detail, happened_at, state, decided_at) VALUES
        ('default', 'page_filled', 'people/anna#1', 'people/anna', '{"version": 1}', now(), 'kept', now()),
        ('default', 'fact_added', '7', 'people/anna', NULL, now(), 'pending', NULL),
        ('default', 'duplicate_to_confirm', 'dedupe/x', 'people/anna', '{"members": ["people/anna", "people/anna-l"]}', now(), 'pending', NULL),
        ('default', 'fact_added', '8', 'people/anna-l', NULL, now(), 'pending', NULL);`);
    // Sorts after the other page now, so the two sides of the pair change places.
    expect((await renamePage(storage, "people/anna", "people/zoe")).renamed).toBe(true);
    const pairs = async () => (await e.query(`SELECT a_slug, b_slug FROM entity_dedupe_rejections`)).rows;
    expect(await pairs()).toEqual([{ a_slug: "people/anna-l", b_slug: "people/zoe" }]);
    const now = await scan();
    expect(isRejectedPair(await readRejections(e), entityPageOf(now, "default", "people/zoe")!, entityPageOf(now, "default", "people/anna-l")!)).toBe(true);
    expect((await e.query(`SELECT target_key, subject_slug, detail->'members' AS members FROM learned_items ORDER BY id`)).rows).toEqual([
      { target_key: "people/zoe#1", subject_slug: "people/zoe", members: null },
      { target_key: "7", subject_slug: "people/zoe", members: null },
      { target_key: "dedupe/x", subject_slug: "people/zoe", members: ["people/zoe", "people/anna-l"] },
      { target_key: "8", subject_slug: "people/anna-l", members: null },
    ]);
    expect((await renamePage(storage, "people/anna-l", "people/anna-lee")).renamed).toBe(true);
    expect(await pairs()).toEqual([{ a_slug: "people/anna-lee", b_slug: "people/zoe" }]);
  });

  // Value: protects=a mute of one recording staying that recording's own; fails_when=a page moved onto the name of a
  // discarded one takes that one's mute, a mute stays behind when both names hold one, or a purge clears a mail thread's
  // or another source's mute; why_new=the extractor's test renames one muted page onto a name nobody muted.
  it("takes along only its own mute, and a purge clears the mute made from the page's name", async () => {
    const e = storage.engine();
    const mutes = async () => (await e.query<{ v: string }>(`SELECT value_hash AS v FROM loop_suppressions ORDER BY 1`)).rows.map((r) => r.v);
    const mute = (ref: string, source = "default", kind = "thread") => e.query(`INSERT INTO loop_suppressions (source_id, kind, value_hash) VALUES ($1, $2, $3)`, [source, kind, ref]);
    const ref = (slug: string) => pageThreadRef("default", slug);
    const provider = "0123456789abcdef";
    await e.exec(`INSERT INTO sources (id, kind, path_prefix) VALUES ('team', 'other', '/team')`);
    await mute(provider);
    await mute(ref("calls/a"), "team");
    await mute(ref("calls/a"), "default", "sender");
    const kept = [provider, ref("calls/a"), ref("calls/a")].sort();
    expect(await mutes()).toEqual(kept);

    // Purged: its mute goes, the others stay.
    await putPage(storage, { slug: "calls/a", type: "note" });
    await mute(ref("calls/a"));
    await deletePage(storage, "calls/a");
    expect(await mutes()).toHaveLength(4);
    expect((await purgeDeletedPages(e, 0)).count).toBe(1);
    expect(await mutes()).toEqual(kept);

    // A mute an earlier release left at a purged name does not follow the recording that takes the name.
    await mute(ref("calls/b"));
    await putPage(storage, { slug: "calls/c", type: "note" });
    await renamePage(storage, "calls/c", "calls/b");
    expect(await mutes()).toEqual(kept);
    // Both names hold one: the page's own moves, none is left behind.
    await mute(ref("calls/b"));
    await mute(ref("calls/c"));
    expect((await renamePage(storage, "calls/b", "calls/c")).moved).toMatchObject({ loop_mutes: 1 });
    expect(await mutes()).toEqual([...kept, ref("calls/c")].sort());
  });

  // Value: protects=the counts a rename reports; fails_when=a table is moved and left out of them; why_new=no test reads them.
  it("counts the promises and the other rows it moves", async () => {
    const e = storage.engine();
    await putPage(storage, { slug: "calls/a", type: "note", markdown_body: "body" });
    await e.exec(`
      INSERT INTO open_loops (source_id, page_slug, thread_ref, dedup_key, loop_type, detector, kind, summary, evidence, opened_at, last_activity_at)
      SELECT 'default', 'calls/a', '${pageThreadRef("default", "calls/a")}', 'llm:${pageThreadRef("default", "calls/a")}:' || i, 'commitment_owed_by_me', 'llm_extract', 'meeting', 'promise', '[]', now(), now() FROM generate_series(1, 2) i;
      INSERT INTO loop_extract_scans (source_id, page_slug, content_hash, outcome) VALUES ('default', 'calls/a', 'h', 'empty');
      INSERT INTO retrieval_weights (source_id, slug, weight, n, content_hash) VALUES ('default', 'calls/a', 0.7, 1, 'h');
      INSERT INTO facts_backfill_scans (source_id, slug, content_hash, extractor_version, outcome) VALUES ('default', 'calls/a', 'h', 'v', 'extracted');`);
    expect((await renamePage(storage, "calls/a", "calls/b")).moved).toMatchObject({
      open_loops: 2, loop_threads: 0, loop_mutes: 0, loop_extract_scans: 1, retrieval_weights: 1, retrieval_feedback: 0, facts_backfill_scans: 1, page_versions: 1,
    });
  });

  it("moves the page, carries versions/links/tags, and leaves a redirect", async () => {
    await putPage(storage, { slug: "people/bob", type: "person", title: "Bob", markdown_body: "v1" });
    await putPage(storage, { slug: "people/bob", type: "person", title: "Bob", markdown_body: "v2" });
    await putPage(storage, { slug: "companies/acme", type: "company" });
    // Outbound + inbound edges + a tag.
    await addLink(storage, { source_slug: "people/bob", target_slug: "companies/acme", type: "works_at" });
    await addLink(storage, { source_slug: "companies/acme", target_slug: "people/bob", type: "mentions" });
    await addTag(storage, "people/bob", "vip");

    const r = await renamePage(storage, "people/bob", "people/robert");
    expect(r.renamed).toBe(true);

    // Old slug is gone as an exact row but resolves through the redirect.
    const viaRedirect = await getPage(storage, "people/bob");
    expect(viaRedirect?.slug).toBe("people/robert");
    expect(await resolveSlugWithAlias(storage, "people/bob")).toBe("people/robert");

    // New page carries body + title + version history (+1 rename marker).
    const page = await getPage(storage, "people/robert");
    expect(page?.markdown_body).toBe("v2");
    expect(page?.title).toBe("Bob");
    const versions = await pageVersions(storage, "people/robert", 50);
    expect(versions.length).toBeGreaterThanOrEqual(3); // v1, v2, rename marker

    // Tag carried.
    expect(await getTags(storage, "people/robert")).toContain("vip");

    // Outbound edge carried (robert -> acme).
    const out = await graphNeighbors(storage, "people/robert", { direction: "outbound" });
    expect(out.some((l) => (l as { target_slug: string }).target_slug === "companies/acme")).toBe(true);

    // Inbound edge re-pointed (acme -> robert).
    const acmeOut = await graphNeighbors(storage, "companies/acme", { direction: "outbound" });
    expect(acmeOut.some((l) => (l as { target_slug: string }).target_slug === "people/robert")).toBe(true);
  });

  // Value: protects=a renamed conversation is not read and paid for again; fails_when=the record of the revision the
  // loops extractor read goes with the old name.
  it("keeps what the loops extractor read of the page", async () => {
    const p = await putPage(storage, { slug: "calls/intro", type: "call", allowAdHocType: true, markdown_body: "Ana: I will send it." });
    await storage.engine().query(`INSERT INTO loop_extract_scans (source_id, page_slug, content_hash, outcome) VALUES ('default', 'calls/intro', $1, 'empty')`, [p.content_hash]);
    await renamePage(storage, "calls/intro", "calls/first-call");
    expect((await storage.engine().query(`SELECT page_slug, content_hash FROM loop_extract_scans`)).rows).toEqual([{ page_slug: "calls/first-call", content_hash: p.content_hash }]);
  });

  it("is a no-op when the target slug already exists", async () => {
    await putPage(storage, { slug: "a", type: "note" });
    await putPage(storage, { slug: "b", type: "note" });
    const r = await renamePage(storage, "a", "b");
    expect(r.renamed).toBe(false);
    expect(r.reason).toMatch(/already exists/);
    // Both pages intact.
    expect((await getPage(storage, "a"))?.slug).toBe("a");
    expect((await getPage(storage, "b"))?.slug).toBe("b");
  });

  it("is a no-op when the source page is missing", async () => {
    const r = await renamePage(storage, "ghost", "somewhere");
    expect(r.renamed).toBe(false);
    expect(r.reason).toMatch(/not found/);
  });

  it("refuses to rename across tenants (scoped source)", async () => {
    // pages.source_id FKs -> sources (migration 047); register the tenant first.
    await storage.engine().query(
      "INSERT INTO sources (id, kind, path_prefix) VALUES ($1, 'other', $2) ON CONFLICT (id) DO NOTHING",
      ["tenant-a", "__tenant-a__"],
    );
    await putPage(storage, { slug: "x", type: "note", source_id: "tenant-a" });
    // Caller scoped to tenant-b cannot see (or move) tenant-a's page.
    const r = await renamePage(storage, "x", "y", { source_id: "tenant-b" });
    expect(r.renamed).toBe(false);
    // The page is untouched under tenant-a.
    expect((await getPage(storage, "x", ["tenant-a"]))?.slug).toBe("x");
  });

  it("does not resurrect a renamed-away slug via append (writes ignore redirects)", async () => {
    await putPage(storage, { slug: "people/bob", type: "person", markdown_body: "hi" });
    await renamePage(storage, "people/bob", "people/robert");
    // Append to the OLD slug must fail — it only holds a redirect now, not a page.
    await expect(
      appendPage(storage, { slug: "people/bob", content: "more" }),
    ).rejects.toThrow(/page not found/);
    // And the old slug was NOT recreated as a live page row.
    const canonical = await getPage(storage, "people/robert");
    expect(canonical?.markdown_body).toBe("hi"); // unchanged, no stray append
  });

  it("collapses a double rename into one redirect hop", async () => {
    await putPage(storage, { slug: "n1", type: "note" });
    await renamePage(storage, "n1", "n2");
    await renamePage(storage, "n2", "n3");
    // n1 forwards straight to n3, not to the intermediate n2.
    expect(await resolveSlugWithAlias(storage, "n1")).toBe("n3");
    expect((await getPage(storage, "n1"))?.slug).toBe("n3");
  });
});

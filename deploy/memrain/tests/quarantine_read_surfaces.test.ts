import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { addTimelineEvent } from "../src/core/timeline.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { junkPatternsOn } from "./helpers/junk-patterns.ts";

junkPatternsOn();

const auth: AuthInfo = { token: "test", clientId: "test", scopes: ["read", "write"],
  sourceId: "held-a", allowedSources: ["held-a"], isPublic: false };
const junk = "Checking your browser before accessing example.com. Cloudflare Ray ID: 8badf00d";
for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(engine.name, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  const call = async (name: string, args: Record<string, unknown>, remote = true) => {
    const r = await dispatchTool(db.storage, { name, arguments: args }, remote ? { authInfo: auth } : {});
    expect(r.isError).toBeFalsy();
    return JSON.parse(r.content[0]!.text);
  };
  beforeAll(async () => {
    db = await engine.open();
    for (const id of ["held-a", "held-b"]) await registerSource(db.storage.engine(), { id, kind: "vault", pathPrefix: `/${id}` });
    for (const slug of ["notes/held-one", "notes/held-two"]) {
      await call("page_put", { slug, type: "note", markdown_body: junk, compiled_truth: { secret: "held truth" } });
    }
    await call("page_append", { slug: "notes/held-one", content: "Second revision." });
    await putPage(db.storage, { slug: "notes/foreign", type: "note", markdown_body: "foreign secret", source_id: "held-b" });
    await putPage(db.storage, { slug: "notes/clean", type: "note", markdown_body: "normal content", source_id: "held-a" });
  });
  afterAll(async () => { await db.close(); });

  it("lists held metadata using a single batch lookup and preserves clean content", async () => {
    const query = spyOn(db.storage.engine(), "query");
    try {
      const r = await call("page_list", {});
      expect(r.pages.map((p: any) => p.slug).sort()).toEqual(["notes/clean", "notes/held-one", "notes/held-two"]);
      for (const page of r.pages.filter((p: any) => p.slug.includes("held"))) {
        expect(page.notice).toBe("page_quarantined");
        expect(page.quarantined.reason).toBe("junk_pattern");
        expect(page.markdown_body).toBeUndefined();
        expect(page.compiled_truth).toBeUndefined();
      }
      expect(r.pages.find((p: any) => p.slug === "notes/clean").markdown_body).toBe("normal content");
      expect(query.mock.calls.filter(([sql]) => sql.includes("FROM documents") && sql.includes("frontmatter"))).toHaveLength(1);
    } finally { query.mockRestore(); }
  });

  it("withholds the text of a held page in recent transcripts, and only from a remote caller", async () => {
    const shown = async (remote: boolean) => Object.fromEntries((await call("get_recent_transcripts", {}, remote)).transcripts.map((t: any) => [t.slug, [t.content, t.notice]]));
    const remote = await shown(true);
    expect(remote["notes/held-one"]).toEqual(["", "page_quarantined"]);
    expect(remote["notes/clean"]).toEqual(["normal content", undefined]);
    expect((await shown(false))["notes/held-two"]).toEqual([junk, undefined]);
  });

  it("withholds every revision snapshot and leaves version metadata", async () => {
    const r = await call("page_versions", { slug: "notes/held-one", include_body: true });
    expect(r.versions).toHaveLength(2);
    for (const v of r.versions) {
      expect(v.notice).toBe("page_quarantined");
      expect(v.quarantined.reason).toBe("junk_pattern");
      expect(v.body_snapshot).toBeUndefined();
      expect(v.compiled_truth_snapshot).toBeUndefined();
      expect(Number(v.version_n)).toBeGreaterThan(0);
    }
    expect((await call("page_versions", { slug: "notes/foreign", include_body: true })).versions).toEqual([]);
  });

  it("withholds recalled page content without leaking foreign pages", async () => {
    const r = await call("entity_recall", { slug: "notes/held-one" });
    expect(r.page.notice).toBe("page_quarantined");
    expect(r.page.quarantined.reason).toBe("junk_pattern");
    expect(r.page.markdown_body).toBeUndefined();
    expect(r.page.compiled_truth).toBeUndefined();
    expect(r.identity).toBeUndefined();
    expect((await call("entity_recall", { slug: "notes/foreign" })).page).toBeNull();
  });

  // Value: protects=events of a held page, or projected from one, reach no chronicle or trajectory read; fails_when=a
  // reader of timeline_events joins the pages without the quarantine test; why_new=entity_timeline alone had it.
  it("keeps the events of a held page out of chronicle and trajectory reads", async () => {
    const at = "2026-03-02T10:00:00Z";
    for (const slug of ["notes/held-one", "notes/clean"]) {
      await addTimelineEvent(db.storage, { slug, occurred_at: at, event: `event of ${slug}`, source_id: "held-a" });
    }
    await db.storage.engine().query(
      `INSERT INTO timeline_events (slug, event_slug, occurred_at, event, source_id) VALUES ('notes/clean', 'notes/held-two', $1, 'projected from held-two', 'held-a')`, [at]);
    for (const remote of [true, false]) {
      const reads: Array<[string, Record<string, unknown>]> = [
        ["chronicle_day", { date: "2026-03-02" }], ["chronicle_since", { since: "2026-03-01" }],
        ["chronicle_on_this_day", { date: "2027-03-02" }], ["find_trajectory", { entity_slug: "notes/clean" }],
        ["find_trajectory", { entity_slug: "notes/held-one" }],
      ];
      for (const [name, args] of reads) {
        const text = JSON.stringify(await call(name, args, remote));
        expect({ name, args, held: /event of notes\/held-one|projected from held-two/.test(text) }).toEqual({ name, args, held: false });
        if (args["entity_slug"] !== "notes/held-one") expect(text).toContain("event of notes/clean");
      }
    }
    expect((await call("chronicle_last_seen", { entity: "notes/held-one" })).last_date).toBeNull();
    expect((await call("chronicle_last_seen", { entity: "notes/clean" })).last_date).toBe("2026-03-02");
  });

  // Value: protects=an event written on an open page but drawn from a held document stays hidden in every timeline read;
  // fails_when=the hold is judged by the row's page and event page alone; why_new=the case above ties rows by slug only.
  it("hides an event tied to a held document by its chunk", async () => {
    const e = db.storage.engine();
    await e.query(`INSERT INTO documents (id, source_path, source_id, frontmatter)
      VALUES ('doc-held-mail', 'gmail:held-mail', 'held-a', '{"quarantine":{"reason":"junk_pattern"}}'::jsonb), ('doc-open-mail', 'gmail:open-mail', 'held-a', '{}'::jsonb)`);
    await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content)
      VALUES ('ch-held-mail', 'doc-held-mail', 0, 'held'), ('ch-open-mail', 'doc-open-mail', 0, 'open')`);
    const page = await e.query<{ id: string }>(`INSERT INTO chunks (id, document_id, chunk_index, content)
      SELECT 'ch-held-page', id, 900, 'held' FROM documents WHERE source_path = 'page://held-a/notes/held-one' RETURNING id`);
    expect(page.rows).toHaveLength(1);
    const ties = {
      "tied held meeting": "meeting-timeline:notes/held-one", "tied held body": "body-timeline:notes/held-two:0123456789abcdef",
      "tied held mail": "ch-held-mail", "tied held page chunk": "ch-held-page",
      "tied open meeting": "meeting-timeline:notes/clean", "tied open mail": "ch-open-mail", "tied gone chunk": "ch-gone",
    };
    for (const [event, source_chunk_id] of Object.entries(ties)) {
      await addTimelineEvent(db.storage, { slug: "notes/clean", occurred_at: "2026-05-04T10:00:00Z", event, source_chunk_id, source_id: "held-a" });
    }
    const open = ["tied gone chunk", "tied open mail", "tied open meeting"];
    for (const [name, args] of [
      ["chronicle_day", { date: "2026-05-04" }], ["find_trajectory", { entity_slug: "notes/clean" }],
      ["entity_timeline", { slug: "notes/clean" }],
    ] as Array<[string, Record<string, unknown>]>) {
      const text = JSON.stringify(await call(name, args));
      expect({ name, seen: Object.keys(ties).filter((event) => text.includes(event)).sort() }).toEqual({ name, seen: open });
    }
  });

  it("does not borrow another source's verdict for an ambiguous mirror path", async () => {
    await putPage(db.storage, { slug: "held-a/notes/held-one", type: "note", markdown_body: "default content", source_id: "default" });
    const r = await call("page_get", { slug: "held-a/notes/held-one" }, false);
    expect(r.page.markdown_body).toBe("default content");
    expect(r.quarantined).toBeUndefined();
  });

  it("lets operators inspect held content and its verdict on all surfaces", async () => {
    const list = await call("page_list", {}, false);
    const page = list.pages.find((p: any) => p.slug === "notes/held-one");
    expect(page.markdown_body).toContain(junk);
    expect(page.quarantined.reason).toBe("junk_pattern");
    expect(page.notice).toBeUndefined();
    const versions = (await call("page_versions", { slug: page.slug, include_body: true }, false)).versions;
    expect(versions[0].body_snapshot).toContain(junk);
    expect(versions[0].quarantined.reason).toBe("junk_pattern");
    const recall = await call("entity_recall", { slug: page.slug }, false);
    expect(recall.page.markdown_body).toContain(junk);
    expect(recall.page.quarantined.reason).toBe("junk_pattern");
  });
});

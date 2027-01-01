/**
 * The published-works catalog over time: one page per work whatever feed names
 * it, the owner's edits, full texts, pages of an earlier version, people and
 * topics, one work by its link, the list. Feeds and pages are saved answers on
 * a loopback fake; no model call.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { deletePage, getPage, putPage } from "../src/core/pages.ts";
import { purgeDeletedPages } from "../src/core/pages-purge.ts";
import { allowAgain } from "../src/core/purged-items.ts";
import { getTags } from "../src/core/tags.ts";
import { __allowLoopbackForTests } from "../src/core/net/guarded-fetch.ts";
import { addWork, fullTextEstimateUsd, listWorks, refreshWork, syncPublishedWorks, WORK_PAGE_TYPE, WORKS_WRITER, workSlug, type SyncDeps } from "../src/core/published-works.ts";
import { parseEarlierFeed } from "../src/core/published-works-parse.ts";
import { renderEarlierWork } from "../src/core/published-works-render.ts";
import { writeSettings } from "../src/core/settings-write.ts";
import { projectLiveSetting } from "../src/core/runtime-config.ts";
import { deterministicEmbed } from "./det-embed.ts";

const served: Record<string, { body: string | Buffer; type?: string; location?: string; meanwhile?: () => Promise<void> }> = {};
let server: ReturnType<typeof Bun.serve>;
let base: string;
let tmp: string;
let storage: Storage;
let embeds = 0;
const embedFn = async (t: string) => { embeds++; return deterministicEmbed(t); };

const long = Array.from({ length: 700 }, (_, i) => `word${i}`).join(" ");
interface Item { id?: string; title: string; link?: string; description?: string; content?: string; more?: string }
const rss = (title: string, ...items: Item[]) => `<rss version="2.0"><channel><title>${title}</title>${items.map((i) => `<item>${i.id ? `<guid isPermaLink="false">${i.id}</guid>` : ""}<title>${i.title}</title>
  ${i.link ? `<link>${i.link}</link>` : ""}${i.description ? `<description>${i.description}</description>` : ""}${i.content ? `<content:encoded><![CDATA[${i.content}]]></content:encoded>` : ""}${i.more ?? ""}</item>`).join("")}</channel></rss>`;
const serve = (path: string, body: string, type = "application/xml") => { served[path] = { body, type }; return `${base}/${path}`; };
const sync = (feeds: string[], deps: SyncDeps = {}) => syncPublishedWorks(storage, { feeds, embedFn, ...deps });
const pages = async () => (await storage.engine().query<{ slug: string; title: string; body: string; versions: number }>(
  `SELECT p.slug, p.title, p.markdown_body AS body, (SELECT count(*)::int FROM page_versions v WHERE v.slug = p.slug) AS versions
     FROM pages p WHERE p.slug LIKE 'works/%' AND p.deleted_at IS NULL ORDER BY p.title, p.slug`)).rows;

/** Delete a page for good, as the panel does. */
const purge = async (slug: string) => {
  await deletePage(storage, slug, "owner");
  expect((await purgeDeletedPages(storage.engine(), 0, undefined, { slugs: [slug], tombstone: true })).count).toBe(1);
};

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const hit = served[new URL(req.url).pathname.slice(1)];
      if (!hit) return new Response("gone", { status: 404 });
      await hit.meanwhile?.();
      if (hit.location) return new Response(null, { status: 302, headers: { location: hit.location } });
      return new Response(hit.body, { headers: { "content-type": hit.type ?? "application/xml" } });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  tmp = mkdtempSync(join(tmpdir(), "memrain-works-catalog-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  __allowLoopbackForTests(true);
});
afterAll(async () => {
  __allowLoopbackForTests(false);
  await storage.close();
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});
afterEach(async () => {
  for (const k of Object.keys(served)) delete served[k];
  for (const t of ["tags", "page_purges", "pages"]) await storage.engine().query(`DELETE FROM ${t}`);
});

/** A page as the version before this one wrote it. */
async function earlierPage(feed: string, title: string, index = 0): Promise<string> {
  const parsed = parseEarlierFeed(Buffer.from(served[new URL(feed).pathname.slice(1)]!.body));
  const work = parsed.works[index]!;
  const slug = workSlug(feed, work);
  await putPage(storage, { slug, type: WORK_PAGE_TYPE, allowAdHocType: true, title: work.title, markdown_body: renderEarlierWork(feed, title, work),
    written_by: WORKS_WRITER, onlyOverwriteWriter: WORKS_WRITER, source_id: "default", sealSecrets: false, outsideText: true });
  return slug;
}

describe("one page per work", () => {
  // Value: protects=a blog listed by two feeds, or moved to a new one, keeps one page per post at its old address;
  // fails_when=a page is looked up by feed and entry only.
  it("two feeds of one blog share the page, and a moved feed keeps it", async () => {
    const a = serve("a.xml", rss("Blog", { id: "1", title: "Post", link: "https://blog.example/post/" }));
    const b = serve("b.xml", rss("Blog mirror", { id: "x-9", title: "Post | Mirror", link: "http://www.blog.example/post?utm_source=b" }, { id: "x-8", title: "Only here", link: "https://blog.example/other" }));
    expect((await sync([a, b])).map((r) => [r.ok, r.written, r.unchanged])).toEqual([[true, 1, 0], [true, 1, 1]]);
    const before = await pages();
    expect(before.map((p) => p.title)).toEqual(["Only here", "Post"]);
    // While both are in the list the first one writes the page, however often they are read.
    expect((await sync([a, b])).map((r) => r.written)).toEqual([0, 0]);
    // The first feed is gone from the list: the other one takes the page over, at the address it has.
    expect((await sync([b]))[0]).toMatchObject({ ok: true, written: 1 });
    expect((await pages()).map((p) => [p.slug, p.title])).toEqual(before.map((p) => [p.slug, p.title === "Post" ? "Post | Mirror" : p.title]));
  });

  it("an entry with a new id is the same work, and two entries with one address and two titles are two", async () => {
    const a = serve("a.xml", rss("Blog", { id: "http://blog.example/?p=1", title: "Post", link: "https://blog.example/post" }));
    await sync([a]);
    serve("a.xml", rss("Blog", { id: "https://blog.example/?p=1", title: "Post", link: "https://blog.example/post" }));
    await sync([a]);
    expect(await pages()).toHaveLength(1);
    // A feed that only ever holds the newest episode, each linking to the show's page.
    const p = serve("p.xml", rss("Pod", { id: "e1", title: "Episode 1", link: "https://pod.example/all" }));
    await sync([p]);
    serve("p.xml", rss("Pod", { id: "e2", title: "Episode 2", link: "https://pod.example/all" }));
    expect((await sync([p]))[0]).toMatchObject({ ok: true, written: 1 });
    expect((await pages()).map((x) => x.title)).toEqual(["Episode 1", "Episode 2", "Post"]);
  });

  it("a deleted work, and one deleted for good, stay away under any feed", async () => {
    const a = serve("a.xml", rss("Blog", { id: "1", title: "Gone", link: "https://blog.example/gone" }, { id: "2", title: "Purged", link: "https://blog.example/purged" }));
    await sync([a]);
    const [gone, purged] = await pages();
    await deletePage(storage, gone!.slug, "owner");
    await storage.engine().query(`INSERT INTO page_purges (source_id, content_hash, slug) VALUES ('default', 'x', $1)`, [purged!.slug]);
    await storage.engine().query(`DELETE FROM pages WHERE slug = $1`, [purged!.slug]);
    const b = serve("b.xml", rss("Mirror", { id: "7", title: "Gone again", link: "https://blog.example/gone" }));
    // A new title does not bring the purged one back either.
    serve("a.xml", rss("Blog", { id: "1", title: "Gone", link: "https://blog.example/gone" }, { id: "2", title: "Purged, renamed", link: "https://blog.example/purged" }));
    expect((await sync([a, b])).map((r) => [r.ok, r.written, r.kept])).toEqual([[true, 0, 2], [true, 0, 1]]);
    expect(await pages()).toEqual([]);
  });

  // Value: protects=a work deleted for good does not return through a feed or a link that names it otherwise;
  // fails_when=the mark left behind knows the feed entry only, or blocks the other episodes of a show.
  it("a work deleted for good stays away from another feed and from its link, until it is allowed again", async () => {
    const link = serve("posts/one", "<title>Post</title><article><p>Text.</p></article>", "text/html");
    const a = serve("a.xml", rss("Blog", { id: "1", title: "Post", link }));
    const b = serve("b.xml", rss("Mirror", { id: "x-9", title: "Post | Mirror", link: `${link}?utm_source=b` }));
    await sync([a]);
    const { slug } = (await pages())[0]!;
    await purge(slug);
    expect((await sync([b, a])).map((r) => [r.ok, r.written, r.kept])).toEqual([[true, 0, 1], [true, 0, 1]]);
    await expect(addWork(storage, link, { feeds: [], embedFn })).rejects.toThrow("deleted for good");
    // The same blog gives its entry a new id.
    serve("a.xml", rss("Blog", { id: "new-1", title: "Post", link }));
    expect((await sync([a]))[0]).toMatchObject({ written: 0, kept: 1 });
    expect(await pages()).toEqual([]);
    await allowAgain(storage.engine(), "default", slug);
    expect((await sync([b]))[0]).toMatchObject({ written: 1 });
  });

  it("an episode deleted for good does not keep the show's other episodes out", async () => {
    const episode = (n: number): Item => ({ id: `e${n}`, title: `Episode ${n}`, link: "https://pod.example/all", description: `About ${n}.` });
    const p = serve("p.xml", rss("Pod", episode(1)));
    await sync([p]);
    await purge((await pages())[0]!.slug);
    serve("p.xml", rss("Pod", episode(2)));
    await sync([p]);
    serve("p.xml", rss("Pod", episode(3), episode(2), episode(1)));
    await sync([p]);
    expect((await pages()).map((x) => x.title)).toEqual(["Episode 2", "Episode 3"]);
  });

  it("knows a page of an earlier version by its link, and a work purged before by the words of its title", async () => {
    const a = serve("a.xml", rss("Blog", { id: "1", title: "Old", link: "https://blog.example/old" }));
    await purge(await earlierPage(a, "Blog"));
    // All that a purge before this one left: the page's address.
    await storage.engine().query(`INSERT INTO page_purges (source_id, content_hash, slug) VALUES ('default', 'x', 'works/how-we-moved-the-archive-0123456789'), ('default', 'x', 'works/news-0123456789')`);
    const b = serve("b.xml", rss("Mirror", { id: "7", title: "Old", link: "https://blog.example/old" }, { id: "8", title: "How we moved the archive", link: "https://blog.example/archive" },
      // One word says too little to keep a work out.
      { id: "9", title: "News", link: "https://blog.example/news" }));
    expect((await sync([b]))[0]).toMatchObject({ ok: true, written: 1, kept: 2 });
    expect((await pages()).map((x) => x.title)).toEqual(["News"]);
  });

  it("lists pages an earlier version made twice for one work, and changes neither", async () => {
    const a = serve("a.xml", rss("Blog", { id: "1", title: "Post", link: "https://blog.example/post" }));
    const b = serve("b.xml", rss("Mirror", { id: "1", title: "Post", link: "https://blog.example/post" }));
    const slugs = [await earlierPage(a, "Blog"), await earlierPage(b, "Mirror")];
    expect((await sync([a, b])).map((r) => [r.written, r.unchanged])).toEqual([[0, 1], [0, 1]]);
    const list = await listWorks(storage.engine(), { repeated: true });
    expect(list).toMatchObject({ total: 2, repeated: 2 });
    expect(list.works.map((w) => [w.slug, w.same_as[0]!.slug]).sort()).toEqual([slugs, [...slugs].reverse()].sort());
  });
});

describe("pages of an earlier version", () => {
  // Value: protects=an update costs nothing by itself; fails_when=the new page format rewrites and embeds the whole catalog again.
  it("stay as they are, without a write or an embedding, until the work changes or the owner asks", async () => {
    const entry = (title: string): Item => ({ id: "1", title, link: "https://blog.example/post", description: `${long.slice(0, 2600)}`, content: `<p>${long}</p>` });
    const a = serve("a.xml", rss("Blog", entry("Post"), { id: "2", title: "No page of its own", more: `<enclosure url="https://cdn.example/2.mp3" type="audio/mpeg"/>` }));
    const slug = await earlierPage(a, "Blog");
    await earlierPage(a, "Blog", 1);
    embeds = 0;
    expect((await sync([a]))[0]).toMatchObject({ ok: true, written: 0, unchanged: 2 });
    expect(embeds).toBe(0);
    expect((await listWorks(storage.engine())).works.map((w) => w.excerpt)).toEqual([true, true]);
    expect((await sync([a], { full: true }))[0]).toMatchObject({ ok: true, written: 2 });
    expect((await getPage(storage, slug))!.markdown_body).toContain("word699");
    expect((await sync([a], { full: true }))[0]).toMatchObject({ written: 0, unchanged: 2 });
    expect((await listWorks(storage.engine())).works.map((w) => w.excerpt)).toEqual([false, false]);
    expect(fullTextEstimateUsd(200)).toBeLessThan(0.2);
  });

  // Value: protects=an update costs nothing where the feed is byte for byte the same; fails_when=an entry the old release read
  // otherwise (a tag in a comment or in quoted text, another character set) counts as changed.
  it("stay as they are where the release before read the same entry otherwise", async () => {
    const entry = (id: string, more: string, n: number) => `<item>${id}${more}<link>https://blog.example/${n}</link><description>Teaser ${n}</description></item>`;
    const xml = `<?xml version="1.0" encoding="ISO-8859-1"?><rss version="2.0"><channel><!-- <title>Old name</title> --><title>Blog</title>${
      entry("<guid>a</guid>", "<!-- <title>Draft</title> --><title>Published</title>", 1)}${
      entry("<guid>b</guid>", "<content:encoded><![CDATA[<title>Inner</title> All of it.]]></content:encoded><title>Outer</title>", 2)}${
      entry("<!-- <guid>c-old</guid> --><guid>c</guid>", "<title>Third</title>", 3)}${
      entry("<guid>gr\u00FC\u00DFe</guid>", "<title>Gr\u00FC\u00DFe</title>", 4)}</channel></rss>`;
    served["old.xml"] = { body: Buffer.from(xml, "latin1") };
    const feed = `${base}/old.xml`;
    // What that release stored, word for word: title, entry and text as it read them.
    const was: Array<[key: string, title: string]> = [["a", "Draft"], ["b", "Inner"], ["c-old", "Third"], ["gr\uFFFD\uFFFDe", "Gr\uFFFD\uFFFDe"]];
    for (const [i, [key, title]] of was.entries()) {
      await putPage(storage, { slug: workSlug(feed, { key, title }), type: WORK_PAGE_TYPE, allowAdHocType: true, title,
        markdown_body: `- Link: https://blog.example/${i + 1}\n- Feed: Old name (${base}/\u2026)\n\nTeaser ${i + 1}\n`,
        written_by: WORKS_WRITER, onlyOverwriteWriter: WORKS_WRITER, source_id: "default", sealSecrets: false, outsideText: true });
    }
    const before = await pages();
    embeds = 0;
    expect((await sync([feed]))[0]).toMatchObject({ ok: true, written: 0, unchanged: 4 });
    expect([embeds, await pages()]).toEqual([0, before]);
    // A real change, or asking for the full texts, reads them as they are.
    served["old.xml"] = { body: Buffer.from(xml.replace("Teaser 3", "Said better"), "latin1") };
    expect((await sync([feed]))[0]).toMatchObject({ written: 1, unchanged: 3 });
    expect((await sync([feed], { full: true }))[0]).toMatchObject({ ok: true, written: 3, unchanged: 1 });
    expect((await pages()).map((p) => p.title)).toEqual(["Gr\u00FC\u00DFe", "Outer", "Published", "Third"]);
  });

  it("get the full text when their entry changes", async () => {
    const a = serve("a.xml", rss("Blog", { id: "1", title: "Post", link: "https://blog.example/post", description: "Teaser", content: `<p>${long}</p>` }));
    const slug = await earlierPage(a, "Blog");
    serve("a.xml", rss("Blog", { id: "1", title: "Post, corrected", link: "https://blog.example/post", description: "Teaser", content: `<p>${long}</p>` }));
    expect((await sync([a]))[0]).toMatchObject({ written: 1 });
    expect(await getPage(storage, slug)).toMatchObject({ title: "Post, corrected" });
    expect((await pages())[0]!.body).toContain("word699");
  });
});

// Value: protects=the newest text stays when a slow read ends after a newer one; fails_when=an answer is stored by when it is written, not by when it was asked for.
it("an answer read before a newer one was stored changes nothing", async () => {
  const entry = (title: string, text: string) => rss("Blog", { id: "1", title, link: "https://blog.example/post", content: text });
  const a = serve("a.xml", entry("Post", "First text."));
  await sync([a]);
  serve("a.xml", entry("Post", "Stale text."));
  served["a.xml"]!.meanwhile = async () => {
    serve("a.xml", entry("Post", "Newest text."));
    expect((await sync([a]))[0]).toMatchObject({ written: 1 });
    embeds = 0;
  };
  expect((await sync([a]))[0]).toMatchObject({ ok: true, written: 0, unchanged: 1 });
  expect([embeds, (await pages())[0]!.body.includes("Newest text.")]).toEqual([0, true]);
  // The next read counts again.
  serve("a.xml", entry("Post", "Newer still."));
  expect((await sync([a]))[0]).toMatchObject({ written: 1 });
});

// Value: protects=a feed the owner took off their list writes nothing more; fails_when=a read that is under way asks the list only at its start.
it("writes nothing for a feed of the setting that was removed while it was read", async () => {
  const a = serve("a.xml", rss("Blog", { id: "1", title: "Post", description: "Words." }));
  const engine = storage.engine();
  const store = (value: string | null) => writeSettings(engine, [{ key: "MEMRAIN_PUBLISHED_FEEDS", value }], { via: "admin", who: "t" });
  expect((await store(a)).ok).toBe(true);
  try {
    expect((await syncPublishedWorks(storage, { embedFn }))[0]).toMatchObject({ ok: true, written: 1 });
    const { slug } = (await pages())[0]!;
    serve("a.xml", rss("Blog", { id: "1", title: "Post", description: "Other words." }));
    // Removed by another process: this one still has the old list.
    await engine.query("DELETE FROM runtime_config WHERE key LIKE '%PUBLISHED_FEEDS'");
    embeds = 0;
    await expect(refreshWork(storage, slug, { embedFn })).rejects.toThrow("taken off the list");
    expect((await syncPublishedWorks(storage, { embedFn }))[0]).toMatchObject({ ok: false, written: 0 });
    expect([embeds, (await pages())[0]!.body.includes("Other words.")]).toEqual([0, false]);
  } finally {
    await store(null);
    projectLiveSetting("MEMRAIN_PUBLISHED_FEEDS", null);
  }
});

describe("the owner's edits", () => {
  const entry = (title: string, text: string): Item => ({ id: "1", title, link: "https://blog.example/post", description: text });
  const FACTS = "## Facts\n\n<!--- memrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n| 1 | It was well received | fact | 0.9 | world | medium |  |  | owner |  |\n<!--- memrain:facts:end -->";

  // Value: protects=a fact added to a work does not freeze the page; fails_when=any write of another writer counts as an edit.
  it("a fact or a note added to the page is no edit, a changed word is", async () => {
    const a = serve("a.xml", rss("Blog", entry("Post", "First text.")));
    await sync([a]);
    const [p] = await pages();
    await putPage(storage, { slug: p!.slug, markdown_body: `${p!.body}\nMy note below.\n\n${FACTS}\n`, written_by: "owner" });
    serve("a.xml", rss("Blog", entry("Post", "Second text.")));
    expect((await sync([a]))[0]).toMatchObject({ written: 1, kept: 0 });
    const after = (await pages())[0]!.body;
    expect(after).toContain("Second text.");
    expect(after).toContain("It was well received");
    expect(after).toContain("My note below.");

    await putPage(storage, { slug: p!.slug, markdown_body: after.replace("Second text.", "My own words."), written_by: "owner" });
    serve("a.xml", rss("Blog", entry("Post", "Third text.")));
    expect((await sync([a]))[0]).toMatchObject({ written: 0, kept: 1 });
    expect((await listWorks(storage.engine())).works[0]).toMatchObject({ edited: true, link: "https://blog.example/post" });
    // The owner asks for the new version: it comes, and the fact, the note and their words stay below it.
    expect(await refreshWork(storage, p!.slug, { feeds: [a], embedFn })).toMatchObject({ status: "updated", slug: p!.slug });
    const fresh = (await pages())[0]!.body;
    expect(fresh).toContain("Third text.");
    expect(fresh).toContain("It was well received");
    expect(fresh).toContain("My note below.");
    expect(fresh.indexOf("My own words.")).toBeGreaterThan(fresh.indexOf("## Notes added to this page"));
    expect((await listWorks(storage.engine())).works[0]).toMatchObject({ edited: false });
  });

  it("another work at the same address is no newer version of this one", async () => {
    const all = "https://show.example/all";
    const a = serve("a.xml", rss("Show", { id: "1", title: "Episode One", link: all, description: "First." }));
    await sync([a]);
    const [one] = await pages();
    serve("a.xml", rss("Show", { id: "2", title: "Episode Two", link: all, description: "Second." }));
    await expect(refreshWork(storage, one!.slug, { feeds: [a], embedFn })).rejects.toThrow("no newer version");
    expect((await pages()).map((p) => p.title)).toEqual(["Episode One"]);
  });

  it("a changed title is an edit, and a feed that names the work no more has no new version", async () => {
    const a = serve("a.xml", rss("Blog", entry("Post", "Text.")));
    await sync([a]);
    const [p] = await pages();
    await putPage(storage, { slug: p!.slug, title: "My title", written_by: "owner" });
    expect((await sync([a]))[0]).toMatchObject({ kept: 1 });
    delete served["a.xml"];
    await expect(refreshWork(storage, p!.slug, { feeds: [a], embedFn })).rejects.toThrow("Its feed could not be read: HTTP 404.");
    serve("a.xml", rss("Blog", { id: "2", title: "Another", link: "https://blog.example/another" }));
    await expect(refreshWork(storage, p!.slug, { feeds: [a], embedFn })).rejects.toThrow("no newer version");
  });

  // Value: protects=a page whose text the owner replaced can still take the new version, and gets no second page;
  // fails_when=the catalog looks for the work's mark on the page only.
  it("a page whose whole text was replaced is still known as the work", async () => {
    const a = serve("a.xml", rss("Blog", entry("Post", "First text.")));
    await sync([a]);
    const { slug } = (await pages())[0]!;
    await putPage(storage, { slug, markdown_body: "All my own words.", written_by: "owner" });
    const b = serve("b.xml", rss("Mirror", { ...entry("Post", "First text."), id: "x-9" }));
    await sync([a, b]);
    expect(await pages()).toHaveLength(1);
    expect(await refreshWork(storage, slug, { feeds: [a], embedFn })).toMatchObject({ status: "updated", slug });
    const fresh = (await pages())[0]!.body;
    expect(fresh).toContain("- Link: https://blog.example/post");
    expect(fresh.indexOf("All my own words.")).toBeGreaterThan(fresh.indexOf("## Notes added to this page"));
  });

  // Value: protects=a sentence the author took out goes from the page too; fails_when=any shorter text that the stored one holds counts as an excerpt.
  it("a correction that only takes words out is taken, in a description and in a full text", async () => {
    const [whole, corrected] = ["This offer is available worldwide. Expires Friday.", "This offer is available worldwide."];
    const a = serve("a.xml", rss("Blog", entry("Post", whole), { ...entry("Full", "Teaser"), id: "2", link: "https://blog.example/full", content: `<p>${whole}</p>` }));
    await sync([a]);
    serve("a.xml", rss("Blog", entry("Post", corrected), { ...entry("Full", "Teaser"), id: "2", link: "https://blog.example/full", content: `<p>${corrected}</p>` }));
    expect((await sync([a]))[0]).toMatchObject({ written: 2 });
    for (const p of await pages()) expect(p.body).not.toContain("Expires Friday");
  });

  it("a feed that gives the first sentences instead of the full text it gave before leaves the page whole", async () => {
    const text = `This offer is available worldwide. ${long}`;
    const a = serve("a.xml", rss("Blog", { ...entry("Post", "Teaser"), content: `<p>${text}</p>` }));
    await sync([a]);
    serve("a.xml", rss("Blog", entry("Post", "This offer is available worldwide.")));
    for (let i = 0; i < 2; i++) expect((await sync([a]))[0]).toMatchObject({ written: 0, unchanged: 1 });
    expect((await pages())[0]!.body).toContain("word699");
  });

  // Value: protects=a stored article outlives a feed that turns to excerpts; fails_when=the shorter text replaces it.
  it("an excerpt does not replace the whole text, a real change does", async () => {
    const a = serve("a.xml", rss("Blog", { ...entry("Post", "Teaser"), content: `<p>${long}</p>` }));
    await sync([a]);
    serve("a.xml", rss("Blog", entry("Post", `${long.slice(0, 400)} [&#8230;]`)));
    expect((await sync([a]))[0]).toMatchObject({ written: 0, unchanged: 1 });
    expect((await pages())[0]!.body).toContain("word699");
    const { slug, body } = (await pages())[0]!;
    await putPage(storage, { slug, markdown_body: body.replace(long, "My short version."), written_by: "owner" });
    await refreshWork(storage, slug, { feeds: [a], embedFn });
    const taken = (await pages())[0]!.body;
    expect(taken).toContain("word699");
    expect(taken.indexOf("My short version.")).toBeGreaterThan(taken.indexOf("## Notes added to this page"));
    serve("a.xml", rss("Blog", entry("Post", "Withdrawn: this article was wrong, see the new one.")));
    await sync([a]);
    expect((await pages())[0]!.body).not.toContain("word699");
  });
});

it("links authors, people in the title and topics that have exactly one page, and starts with the topics as tags", async () => {
  for (const [slug, type, title] of [["people/ann-lee", "person", "Ann Lee"], ["people/bo-ek", "person", "Bo Ek"], ["concepts/vector-search", "concept", "Vector search"],
    ["people/sam-doe", "person", "Sam Doe"], ["people/sam-doe-2", "person", "Sam Doe"]] as const) {
    await putPage(storage, { slug, type, title, markdown_body: title, written_by: "owner" });
  }
  const a = serve("a.xml", rss("Pod", { id: "1", title: "Search with Bo Ek", link: "https://pod.example/1",
    more: "<dc:creator>Ann Lee</dc:creator><podcast:person role=\"guest\">Sam Doe</podcast:person><category>Vector search</category><category>Cooking</category><itunes:duration>61</itunes:duration>" }));
  expect((await sync([a]))[0]).toMatchObject({ ok: true, written: 1 });
  const [p] = await pages();
  expect(p!.body).toContain("- By: [[people/ann-lee|Ann Lee]]\n- With: Sam Doe\n- Mentions: [[people/bo-ek|Bo Ek]]\n- Topics: [[concepts/vector-search|Vector search]], Cooking");
  const links = await storage.engine().query<{ target_slug: string }>(`SELECT target_slug FROM links WHERE source_slug = $1 ORDER BY 1`, [p!.slug]);
  expect(links.rows.map((r) => r.target_slug)).toEqual(["concepts/vector-search", "people/ann-lee", "people/bo-ek"]);
  expect((await getTags(storage, p!.slug)).sort()).toEqual(["cooking", "podcast", "vector search"]);
});

// Value: protects=an unchanged feed costs nothing; fails_when=a page that appears or goes elsewhere in the brain changes the work's own page.
it("writes and embeds nothing when only the pages it could link to changed, and links them when asked", async () => {
  const entry = (text: string): Item => ({ id: "1", title: "Search with Bo Ek", link: "https://pod.example/1", description: text, more: "<dc:creator>Ann Lee</dc:creator><category>Vector search</category>" });
  const a = serve("a.xml", rss("Pod", entry("Text.")));
  await sync([a]);
  const before = (await pages())[0]!;
  for (const [slug, type, title] of [["people/ann-lee", "person", "Ann Lee"], ["people/bo-ek", "person", "Bo Ek"], ["concepts/vector-search", "concept", "Vector search"]] as const) {
    await putPage(storage, { slug, type, title, markdown_body: title, written_by: "owner" });
  }
  embeds = 0;
  expect((await sync([a]))[0]).toMatchObject({ written: 0, unchanged: 1 });
  expect([embeds, (await pages())[0]]).toEqual([0, before]);
  expect(await refreshWork(storage, before.slug, { feeds: [a], embedFn })).toMatchObject({ status: "updated" });
  const linked = (await pages())[0]!;
  expect(linked.body).toContain("- By: [[people/ann-lee|Ann Lee]]\n- Mentions: [[people/bo-ek|Bo Ek]]\n- Topics: [[concepts/vector-search|Vector search]]");
  await deletePage(storage, "people/bo-ek", "owner");
  expect((await sync([a]))[0]).toMatchObject({ written: 0, unchanged: 1 });
  // The next change of the work brings its links up to date.
  serve("a.xml", rss("Pod", entry("New text.")));
  expect((await sync([a]))[0]).toMatchObject({ written: 1 });
  expect((await pages())[0]!.body).not.toContain("Mentions");
});

describe("one work by its link", () => {
  const article = (title: string, text: string) => `<html><head><title>${title}</title><meta property="og:site_name" content="Example Blog"></head><body><article><p>${text}</p></article></body></html>`;

  it("adds an article once, and the feed that names it later takes it over without shortening it", async () => {
    const link = serve("posts/one", article("One", long), "text/html; charset=utf-8");
    expect(await addWork(storage, link, { feeds: [], embedFn })).toMatchObject({ status: "added", title: "One" });
    expect(await addWork(storage, `${link}?utm_source=x`, { feeds: [], embedFn })).toMatchObject({ status: "exists" });
    const [p] = await pages();
    expect(p!.body).toContain("- Site: Example Blog");
    const a = serve("a.xml", rss("Blog", { id: "1", title: "One", link, description: "Another teaser, not the start of the text." }));
    await sync([a]);
    const [after, ...more] = await pages();
    expect(more).toEqual([]);
    expect(after!.slug).toBe(p!.slug);
    expect(after!.body).toContain("- Feed: Blog");
    expect(after!.body).toContain("word699");
  });

  it("takes the page's new version when asked, and brings a deleted work back", async () => {
    const link = serve("posts/two", article("Two", "Old text."), "text/html");
    const { slug } = await addWork(storage, link, { feeds: [], embedFn });
    serve("posts/two", article("Two", "New text."), "text/html");
    expect(await refreshWork(storage, slug, { feeds: [], embedFn })).toMatchObject({ status: "updated" });
    expect((await pages())[0]!.body).toContain("New text.");
    await deletePage(storage, slug, "owner");
    expect(await addWork(storage, link, { feeds: [], embedFn })).toMatchObject({ status: "added", slug });
    expect(await pages()).toHaveLength(1);
  });

  // Value: protects=a link cannot reach the host's own network, directly or through a redirect; fails_when=a fetch goes around the guard.
  it("refuses what is no public article", async () => {
    const deps = { feeds: [], embedFn };
    serve("f.xml", rss("Blog", { id: "1", title: "x" }));
    serve("front", article("Home", "x"), "text/html");
    served["inside"] = { body: "", location: "http://10.0.0.7/admin" };
    serve("a.pdf", "%PDF-1.7", "application/pdf");
    await expect(addWork(storage, `${base}/f.xml`, deps)).rejects.toThrow("That is a feed");
    await expect(addWork(storage, `${base}/inside`, deps)).rejects.toThrow("not a public address");
    await expect(addWork(storage, "http://10.0.0.7/x", deps)).rejects.toThrow("not a public address");
    await expect(addWork(storage, `${base}/a.pdf`, deps)).rejects.toThrow("not a web page");
    await expect(addWork(storage, `${base}/missing`, deps)).rejects.toThrow("HTTP 404");
    await expect(addWork(storage, "https://blog.example/post?token=abc", deps)).rejects.toThrow("carries a key");
    expect(await pages()).toEqual([]);
  });

  it("does not write once the caller may not any more", async () => {
    const link = serve("posts/three", article("Three", "Text."), "text/html");
    await expect(addWork(storage, link, { feeds: [], embedFn, guard: async () => { throw new Error("session ended"); } })).rejects.toThrow("session ended");
    expect(await pages()).toEqual([]);
  });
});

it("lists the catalog newest first, 50 at a time, and finds a work by title, author or feed", async () => {
  const day = (i: number) => new Date(Date.UTC(2026, 0, 1 + i)).toUTCString();
  const a = serve("a.xml", rss("Blog", ...Array.from({ length: 53 }, (_, i): Item => ({ id: `${i}`, title: `Post ${i}`, link: `https://blog.example/${i}`, more: `<pubDate>${day(i)}</pubDate>${i === 7 ? "<dc:creator>Ann Lee</dc:creator>" : ""}` }))));
  await sync([a]);
  const first = await listWorks(storage.engine());
  expect([first.total, first.works.length, first.works[0]!.title, first.works[0]!.published]).toEqual([53, 50, "Post 52", "2026-02-22"]);
  expect((await listWorks(storage.engine(), { offset: 50 })).works.map((w) => w.title)).toEqual(["Post 2", "Post 1", "Post 0"]);
  expect((await listWorks(storage.engine(), { q: "ann lee" })).works.map((w) => w.title)).toEqual(["Post 7"]);
  expect((await listWorks(storage.engine(), { q: "100%" })).total).toBe(0);
  expect(first.works[0]).toMatchObject({ kind: "Article", link: "https://blog.example/52", edited: false, excerpt: false, same_as: [] });
}, 60_000);

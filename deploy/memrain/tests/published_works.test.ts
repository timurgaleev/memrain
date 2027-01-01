/**
 * The published-works catalog: RSS, Atom and YouTube fixtures served by a
 * loopback fake (allowed through the guard's test hook only), one `work` page
 * per entry, no model call and no fact extraction, owner edits kept.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import { getFactsQueue } from "../src/core/facts-queue.ts";
import { EXTRACTION_ELIGIBLE_TYPES } from "../src/core/facts-extract.ts";
import { __allowLoopbackForTests } from "../src/core/net/guarded-fetch.ts";
import { countWorks, feedLabel, parseFeed, renderWork, syncPublishedWorks, WORK_PAGE_TYPE, workSlug } from "../src/core/published-works.ts";
import { extractMarkdownLinks, extractWikilinks } from "../src/core/links.ts";
import { parsePublishedFeeds, publishedWorksTargets } from "../src/core/published-works-config.ts";
import { validateConfigValue } from "../src/core/runtime-config-schema.ts";
import { deterministicEmbed } from "./det-embed.ts";

const fixture = (name: string): string => readFileSync(join(import.meta.dir, "fixtures", "published-works", name), "utf8");

let server: ReturnType<typeof Bun.serve>;
let base: string;
/** Feeds a test makes up, by path. */
const served: Record<string, string | Uint8Array<ArrayBuffer>> = {};
const rss = (...items: Array<{ id: string; title: string }>) =>
  `<rss version="2.0"><channel><title>Notes</title>${items.map((i) => `<item><guid>${i.id}</guid><title>${i.title}</title></item>`).join("")}</channel></rss>`;
let tmp: string;
let storage: Storage;
const embedFn = async (t: string) => deterministicEmbed(t);

beforeAll(async () => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const name = new URL(req.url).pathname.slice(1);
      if (served[name] !== undefined) return new Response(served[name], { headers: { "content-type": "application/xml" } });
      if (["rss.xml", "atom.xml", "youtube.xml"].includes(name)) {
        return new Response(fixture(name), { headers: { "content-type": "application/xml" } });
      }
      if (name === "html") return new Response("<html><body>not a feed</body></html>");
      return new Response("gone", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  tmp = mkdtempSync(join(tmpdir(), "memrain-works-"));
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
// One brain for the file, emptied after each test: opening one takes seconds.
afterEach(async () => {
  for (const t of ["tags", "pages"]) await storage.engine().query(`DELETE FROM ${t}`);
});

describe("parseFeed", () => {
  it("reads RSS 2.0", () => {
    const feed = parseFeed(fixture("rss.xml"));
    expect(feed.title).toBe("Example Blog");
    expect(feed.works).toHaveLength(2);
    const [a, b] = feed.works;
    expect(a).toMatchObject({
      key: "post-41",
      title: "Writing a search engine & living to tell",
      url: "https://blog.example.org/posts/search-engine",
      published: "2026-11-30T09:00:00.000Z",
    });
    expect(a!.summary).toContain("How the ranking works.");
    // A javascript: link is dropped; an unreadable date is left out.
    expect(b).toMatchObject({ key: "post-42", url: null, published: null, summary: "Plain text summary." });
  });

  it("reads Atom and a YouTube channel feed", () => {
    const atom = parseFeed(fixture("atom.xml"));
    expect(atom.title).toBe("Example Talks");
    expect(atom.works[0]).toMatchObject({
      key: "urn:example:talks:1",
      url: "https://talks.example.org/memory",
      published: "2026-10-05T16:30:00.000Z",
      summary: "A talk about memory.",
    });
    const yt = parseFeed(fixture("youtube.xml"));
    expect(yt.title).toBe("Example Channel");
    expect(yt.works[0]).toMatchObject({
      key: "yt:video:vid00000001",
      title: "Demo: the brain in five minutes",
      url: "https://www.youtube.com/watch?v=vid00000001",
      summary: "A short demo of the search.",
    });
  });

  // Value: protects=a feed whose first lines name another "feed…" tag; fails_when=the root tag is matched as a prefix.
  it("reads an RSS feed that carries feedburner tags", () => {
    const feed = parseFeed(`<?xml version="1.0"?><rss xmlns:feedburner="http://rssnamespace.example/feedburner"><channel><title>Burned</title>
      <feedburner:info uri="burned"/><feedburner:browserFriendly/><item><title>One</title><link>https://blog.example/one</link></item></channel></rss>`);
    expect(feed.title).toBe("Burned");
    expect(feed.works.map((w) => w.title)).toEqual(["One"]);
  });

  // Value: protects=an episode without a page of its own keeps a way to open it; fails_when=the audio file is ignored,
  // or a private feed's audio address (which opens the paid episode) is written to the page.
  it("links an episode without a page to its audio file, never to a private one", () => {
    const episode = (audio: string) => parseFeed(`<rss><channel><title>Pod</title><item><guid>e1</guid><title>Episode 1</title>
      <enclosure url="${audio}" length="1" type="audio/mpeg"/></item></channel></rss>`).works[0]!;
    expect(episode("https://cdn.example/audio/episode-1.mp3?source=feed").url).toBe("https://cdn.example/audio/episode-1.mp3");
    expect(episode("https://cdn.example/audio/episode-1.mp3?token=abc").url).toBeNull();
    expect(episode("https://cdn.example/private/8f14e45fceea167a5a36dedd4bea2543/1.mp3").url).toBeNull();
  });

  it("refuses a page that is not a feed", () => {
    expect(() => parseFeed("<html><body>hi</body></html>")).toThrow("not an RSS or Atom feed");
  });

  it("stays linear on a document of unclosed tags", () => {
    const t = performance.now();
    parseFeed(`<rss>${"<item><title>".repeat(50_000)}`);
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

describe("syncPublishedWorks", () => {
  it("writes one work page per entry, without a model call or fact extraction", async () => {
    const before = getFactsQueue().getCounters().enqueued;
    const feeds = [`${base}/rss.xml`, `${base}/atom.xml`, `${base}/youtube.xml`];
    const results = await syncPublishedWorks(storage, { feeds, embedFn });
    expect(results.map((r) => [r.ok, r.works, r.written])).toEqual([[true, 2, 2], [true, 1, 1], [true, 1, 1]]);

    const work = parseFeed(fixture("rss.xml")).works[0]!;
    const slug = workSlug(feeds[0]!, work);
    expect(slug).toMatch(/^works\/writing-a-search-engine-living-to-tell-[0-9a-f]{10}$/);
    const page = await getPage(storage, slug);
    expect(page?.type).toBe(WORK_PAGE_TYPE);
    expect(page?.title).toBe("Writing a search engine & living to tell");
    expect(page?.markdown_body).toContain("- Published: 2026-11-30");
    expect(page?.markdown_body).toContain("- Link: https://blog.example.org/posts/search-engine");
    expect(page?.markdown_body).toContain(`- Feed: Example Blog (${feeds[0]})`);
    // Feed text cannot plant a wikilink, a facts fence or a timeline line.
    expect(page?.markdown_body).not.toContain("[[Secret Page]]");
    expect(page?.markdown_body).not.toMatch(/<!--- memrain:facts/);
    expect(page?.markdown_body).not.toMatch(/^### 2026-01-01/m);

    expect(EXTRACTION_ELIGIBLE_TYPES).not.toContain(WORK_PAGE_TYPE);
    expect(getFactsQueue().getCounters().enqueued).toBe(before);
  });

  it("a feed URL's query values never reach the page or the report", async () => {
    const feeds = [`${base}/atom.xml?token=s3cr3t-value`];
    const [r] = await syncPublishedWorks(storage, { feeds, embedFn });
    expect(r!.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain("s3cr3t-value");
    const slug = workSlug(feeds[0]!, parseFeed(fixture("atom.xml")).works[0]!);
    const body = (await getPage(storage, slug))!.markdown_body;
    expect(body).not.toContain("s3cr3t-value");
    expect(body).toContain(`${base}/atom.xml?token=…`);
  });

  it("a link cannot plant a wikilink", () => {
    const body = renderWork("https://feed.example/rss?x=[[Feed]]", null, {
      key: "k", title: "t", url: "https://example.org/?q=[[Secret]]", published: null, summary: "",
    });
    expect(extractWikilinks(body)).toEqual([]);
  });

  it("a link cannot plant a markdown link to another page", () => {
    const body = renderWork("https://feed.example/rss", "[Feed](people/owner)", {
      key: "k", title: "t", url: null, published: null, summary: "See [notes](people/alice) and [x](../private/plan.md)",
    });
    expect(extractMarkdownLinks(body, "works/t-0123456789")).toEqual([]);
  });

  it("a token in the feed's path never reaches the label", () => {
    expect(feedLabel("https://feeds.example.com/private/a1b2c3d4e5f6a7b8c9d0/rss.xml")).toBe("https://feeds.example.com/private/…/rss.xml");
    expect(feedLabel("https://host.example/f/0f8fad5b-d9cb-469f-a165-70867728950e.rss")).toBe("https://host.example/…/…");
    expect(feedLabel("https://www.youtube.com/feeds/videos.xml?channel_id=UC123")).toBe("https://www.youtube.com/feeds/videos.xml?channel_id=…");
    expect(feedLabel("https://blog.example/feed/atom")).toBe("https://blog.example/feed/atom");
    // A short or letters-only token in the path is hidden too: only common feed words are shown.
    expect(feedLabel("https://blog.example/feed/sEcReTtOkEn/rss")).toBe("https://blog.example/feed/…/rss");
    expect(feedLabel("https://blog.example/u/abc123/rss.xml")).toBe("https://blog.example/…/…/rss.xml");
    // A token can be the name of a query parameter, not only its value.
    expect(feedLabel("https://blog.example/feed?private-token-abc123")).toBe("https://blog.example/feed?…=…");
    expect(feedLabel("https://blog.example/feed?key=1&sEcReTtOkEn&format=rss")).toBe("https://blog.example/feed?key=…&…=…&format=…");
  });

  it("a second run changes nothing, and an owner edit is kept", async () => {
    const feeds = [`${base}/atom.xml`];
    await syncPublishedWorks(storage, { feeds, embedFn });
    const slug = workSlug(feeds[0]!, parseFeed(fixture("atom.xml")).works[0]!);
    expect((await syncPublishedWorks(storage, { feeds, embedFn }))[0]).toMatchObject({ written: 0, unchanged: 1 });
    await putPage(storage, { slug, markdown_body: "My own notes on this talk.", written_by: "owner" });
    expect((await syncPublishedWorks(storage, { feeds, embedFn }))[0]).toMatchObject({ written: 0, kept: 1 });
    expect((await getPage(storage, slug))?.markdown_body).toContain("My own notes on this talk.");
  });

  // Value: protects=one page per work through a title edit upstream, and the same entry id in another feed staying a
  // work of its own; fails_when=the title is part of what finds the page, or the lookup ignores the feed.
  it("keeps a work's page when its title changes upstream", async () => {
    served["a.xml"] = rss({ id: "n1", title: "First title" });
    served["b.xml"] = rss({ id: "n1", title: "Another feed's work" });
    const feeds = [`${base}/a.xml`, `${base}/b.xml`];
    await syncPublishedWorks(storage, { feeds, embedFn });
    served["a.xml"] = rss({ id: "n1", title: "Better title" });
    const [again] = await syncPublishedWorks(storage, { feeds, embedFn });
    expect(again).toMatchObject({ ok: true, written: 1 });
    const pages = (await storage.engine().query<{ slug: string; title: string }>(`SELECT slug, title FROM pages WHERE type = 'work' ORDER BY title`)).rows;
    expect(pages.map((p) => p.title)).toEqual(["Another feed's work", "Better title"]);
    expect(pages[1]!.slug).toStartWith("works/first-title-");
  });

  // Value: protects=one page per work when the job and the command read a feed at the same time and its title changed
  // between their reads; fails_when=finding a work's page and making it are not one step. no_claim=PGLite runs one
  // transaction at a time, so the wait on the lock itself is Postgres's.
  it("two runs at once make one page for a work", async () => {
    served["a.xml"] = rss({ id: "n1", title: "First title" });
    const engine = storage.engine();
    const query = engine.query.bind(engine);
    let looked = 0;
    let bothLooked!: () => void;
    const both = new Promise<void>((resolve) => { bothLooked = resolve; });
    const spy = spyOn(engine, "query").mockImplementation((async (sql: string, params?: unknown[]) => {
      const r = await query(sql, params);
      if (!sql.includes("right(slug, 10)")) return r;
      looked++;
      if (looked === 1) served["a.xml"] = rss({ id: "n1", title: "Better title" });
      if (looked === 2) bothLooked();
      await both;
      return r;
    }) as typeof engine.query);
    const feeds = [`${base}/a.xml`];
    const first = syncPublishedWorks(storage, { feeds, embedFn });
    while (looked < 1) await Bun.sleep(5);
    const [[a], [b]] = await Promise.all([first, syncPublishedWorks(storage, { feeds, embedFn })]);
    spy.mockRestore();
    expect([a!.ok, b!.ok]).toEqual([true, true]);
    const pages = (await query<{ slug: string }>(`SELECT slug FROM pages WHERE type = 'work'`)).rows;
    expect(pages).toHaveLength(1);
  });

  // Value: protects=a work that cannot be stored costs only itself and the feed says so; fails_when=the rest of the
  // feed is dropped with it, or the feed reports success.
  it("stores the rest of a feed when one work fails, and reports it", async () => {
    served["a.xml"] = rss({ id: "n1", title: "Works" }, { id: "n2", title: "Breaks" }, { id: "n3", title: "Works too" });
    const flaky = async (t: string) => {
      if (t.includes("Breaks")) throw new Error("embedder down");
      return deterministicEmbed(t);
    };
    const engine = storage.engine();
    const query = engine.query.bind(engine);
    const spy = spyOn(engine, "query").mockImplementation(((sql: string, params?: unknown[]) =>
      params?.some((p) => p === "Breaks") ? Promise.reject(new Error("no room")) : query(sql, params)) as typeof engine.query);
    const [r] = await syncPublishedWorks(storage, { feeds: [`${base}/a.xml`], embedFn: flaky });
    spy.mockRestore();
    expect(r).toMatchObject({ ok: false, works: 3, written: 2 });
    expect(r!.error).toContain("1 of 3 works could not be stored");
  });

  // Value: protects=a feed that is not in UTF-8 reads as written; fails_when=the bytes are always decoded as UTF-8.
  it("reads a feed in the character set it names", async () => {
    const xml = (charset: string) => `<?xml version="1.0" encoding="${charset}"?><rss><channel><title>Caf\u00E9</title><item><guid>1</guid><title>Gr\u00FC\u00DFe aus Z\u00FCrich</title></item></channel></rss>`;
    served["latin.xml"] = new Uint8Array(Buffer.from(xml("ISO-8859-1"), "latin1"));
    // Names one, sends the other: the bytes decide.
    served["utf8.xml"] = new Uint8Array(Buffer.from(xml("ISO-8859-1"), "utf8"));
    await syncPublishedWorks(storage, { feeds: [`${base}/latin.xml`, `${base}/utf8.xml`], embedFn });
    const titles = (await storage.engine().query<{ title: string }>(`SELECT title FROM pages WHERE type = 'work'`)).rows.map((r) => r.title);
    expect(titles).toEqual(["Gr\u00FC\u00DFe aus Z\u00FCrich", "Gr\u00FC\u00DFe aus Z\u00FCrich"]);
  });

  // Value: protects=the card counts the catalog this job writes; fails_when=a page of the same type in another source is counted.
  it("counts the works of the catalog only", async () => {
    await syncPublishedWorks(storage, { feeds: [`${base}/atom.xml`], embedFn });
    await storage.engine().query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('notes', 'vault', 'page://notes/')`);
    await putPage(storage, { slug: "works/someone-elses", type: WORK_PAGE_TYPE, allowAdHocType: true, title: "Other", markdown_body: "x", written_by: "owner", source_id: "notes" });
    expect(await countWorks(storage.engine())).toBe(1);
  });

  it("a feed that resolves to a private address is refused and writes nothing", async () => {
    const lookup = async () => [{ address: "10.20.30.40", family: 4 }];
    const [r] = await syncPublishedWorks(storage, { feeds: ["http://feeds.example.org/rss"], fetch: { lookup }, embedFn });
    expect(r).toMatchObject({ ok: false, written: 0 });
    expect(r!.error).toContain("not a public address");
    const n = await storage.engine().query<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE type = 'work'`);
    expect(n.rows[0]!.n).toBe(0);
  });

  it("one failing feed does not stop the others", async () => {
    const results = await syncPublishedWorks(storage, { feeds: [`${base}/html`, `${base}/missing`, `${base}/atom.xml`], embedFn });
    expect(results.map((r) => r.ok)).toEqual([false, false, true]);
    expect(results[1]!.error).toBe("HTTP 404");
  });
});

describe("MEMRAIN_PUBLISHED_FEEDS", () => {
  it("parses a list, turns a YouTube channel into its feed and drops repeats", () => {
    expect(parsePublishedFeeds(" https://a.example/rss, https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa\nhttps://a.example/rss ")).toEqual([
      "https://a.example/rss",
      "https://www.youtube.com/feeds/videos.xml?channel_id=UCaaaaaaaaaaaaaaaaaaaaaa",
    ]);
    expect(parsePublishedFeeds(undefined)).toEqual([]);
  });

  it("is refused when saved with a bad entry or too many feeds", () => {
    expect(validateConfigValue("MEMRAIN_PUBLISHED_FEEDS", "https://a.example/rss").ok).toBe(true);
    expect(validateConfigValue("MEMRAIN_PUBLISHED_FEEDS", "file:///etc/passwd").ok).toBe(false);
    expect(validateConfigValue("MEMRAIN_PUBLISHED_FEEDS", "https://user:pw@a.example/rss").ok).toBe(false);
    const many = Array.from({ length: 21 }, (_, i) => `https://a.example/${i}`).join(" ");
    expect(validateConfigValue("MEMRAIN_PUBLISHED_FEEDS", many).ok).toBe(false);
  });

  it("the daemon has nothing to run until a feed is set", async () => {
    const prev = process.env.MEMRAIN_PUBLISHED_FEEDS;
    try {
      delete process.env.MEMRAIN_PUBLISHED_FEEDS;
      expect(await publishedWorksTargets()).toEqual([]);
      process.env.MEMRAIN_PUBLISHED_FEEDS = "https://a.example/rss";
      expect(await publishedWorksTargets()).toEqual([{ sourceId: "default" }]);
    } finally {
      if (prev === undefined) delete process.env.MEMRAIN_PUBLISHED_FEEDS;
      else process.env.MEMRAIN_PUBLISHED_FEEDS = prev;
    }
  });
});

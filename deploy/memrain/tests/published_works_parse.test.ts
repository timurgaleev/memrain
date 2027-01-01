/** Reading feeds and pages for the published-works catalog (core/published-works-parse.ts) and what makes two entries one work. No network, no store. */
import { describe, expect, it } from "bun:test";
import { capText, feedLinks, looksPrivate, MAX_TEXT_CHARS, parseFeed, readArticlePage, readDuration, readVideoPage, youtubeChannelId, youtubeVideoId } from "../src/core/published-works-parse.ts";
import { cleanUrl, onlyExcerpt, renderEarlierWork, renderWork, urlKey, workKeys } from "../src/core/published-works-render.ts";
import { extractMarkdownLinks, extractWikilinks } from "../src/core/links.ts";

const FEED = "https://blog.example/feed";
const item = (inner: string, channel = "") => parseFeed(`<rss version="2.0"><channel><title>Show</title><link>https://blog.example/</link>${channel}<item>${inner}</item></channel></rss>`).works[0]!;
const long = Array.from({ length: 900 }, (_, i) => `word${i}`).join(" ");

describe("the text and details of an entry", () => {
  // Value: protects=the article a feed carries is stored whole; fails_when=the excerpt beside it wins, or it is cut at the old 2,000 characters.
  it("takes the longest text of the entry", () => {
    const w = item(`<title>T</title><link>https://blog.example/t</link><description>Short teaser.</description>
      <content:encoded><![CDATA[<figure><iframe src="x"></iframe><figcaption>Cap</figcaption></figure><p>${long}</p><details><summary>More</summary>End.</details>]]></content:encoded>`);
    expect(w.text).toContain("word899");
    expect(w.text).toContain("End.");
    expect(w.text).not.toMatch(/<\/?(?:iframe|details|summary|figure)/);
    expect(w.summary).toBe("Short teaser.");
    expect(w.cut).toBe(false);
  });

  it("caps the text on a word and says so on the page", () => {
    const { text, cut } = capText("word ".repeat(MAX_TEXT_CHARS / 4));
    expect(cut).toBe(true);
    expect(text.length).toBeLessThanOrEqual(MAX_TEXT_CHARS);
    expect(text.endsWith("word")).toBe(true);
    const body = renderWork(FEED, "B", { key: "k", title: "t", url: "https://blog.example/t", published: null, summary: "", text, cut });
    expect(body).toContain("Only the first part of this text is stored");
  });

  it("reads kind, duration, topics, authors and guests, and never a mail address", () => {
    const w = item(`<title>Ep</title><link>https://blog.example/ep</link><author>ann@blog.example (Ann Lee)</author><dc:creator>Ann Lee</dc:creator>
      <itunes:duration>3723</itunes:duration><category>AI</category><category>ai</category><category>Uncategorized</category>
      <podcast:person role="guest">Bo Ek</podcast:person><podcast:person role="editor">Cy Dee</podcast:person>
      <enclosure url="https://cdn.example/ep.mp3" type="audio/mpeg"/>`);
    expect(w).toMatchObject({ kind: "podcast", duration: "1:02:03", tags: ["AI"], authors: ["Ann Lee"], guests: ["Bo Ek"], url: "https://blog.example/ep" });
    expect(item(`<title>A</title><link>https://blog.example/a</link><author>ann@blog.example</author>`).authors).toEqual([]);
    // The show's author stands in where the episode names nobody.
    expect(item(`<title>A</title><link>https://blog.example/a</link>`, "<itunes:author>Ann Lee and Bo Ek</itunes:author>").authors).toEqual(["Ann Lee", "Bo Ek"]);
    expect(item(`<title>A</title><link>https://blog.example/a</link>`).kind).toBe("article");
    expect(item(`<title>A</title><link>https://www.youtube.com/watch?v=vid00000001</link>`).kind).toBe("video");
  });

  it("reads Atom categories, authors and xhtml text", () => {
    const w = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title>T</title><entry><id>1</id><title>A &amp; B</title>
      <link rel="enclosure" type="audio/mpeg" href="https://cdn.example/1.mp3"/><link href="https://blog.example/a"/>
      <author><name>Ann Lee</name><email>ann@blog.example</email></author><category term="ai" label="Applied AI"/>
      <content type="xhtml"><div><p>One &lt;tag&gt;</p><p>Two</p></div></content></entry></feed>`).works[0]!;
    expect(w).toMatchObject({ url: "https://blog.example/a", authors: ["Ann Lee"], tags: ["Applied AI"], kind: "podcast" });
    expect(w.text).toBe("One <tag>\n\nTwo");
  });

  it("reads durations", () => {
    expect(["3723", "62:03", "1:02:03", "PT1H2M3S", "PT45S", "0", "soon", "00:00"].map(readDuration)).toEqual(["1:02:03", "1:02:03", "1:02:03", "1:02:03", "0:45", undefined, undefined, undefined]);
  });

  // Value: protects=tags inside an article's own markup; fails_when=CDATA is searched for the entry's tags.
  it("does not take a tag inside the article for the entry's own", () => {
    const w = item(`<content:encoded><![CDATA[<title>Wrong</title><category>wrong</category></item> text]]></content:encoded><title>Right</title><link>https://blog.example/r</link><category>right</category>`);
    expect(w).toMatchObject({ title: "Right", tags: ["right"] });
  });

  // Value: protects=feeds with letters whose lowercase is longer; fails_when=positions found in the lowercase copy are used on the original.
  it("keeps its place behind letters that grow in lowercase", () => {
    const feed = parseFeed(`<rss><channel><title>${"\u0130".repeat(40)}</title><item><guid>1</guid><title>\u0130stanbul notes</title></item></channel></rss>`);
    expect(feed.works.map((w) => w.title)).toEqual(["\u0130stanbul notes"]);
  });

  it("stays linear on hostile documents", () => {
    const t = performance.now();
    for (const piece of ["<!-- x -->", "<![CDATA[x]]>", "<!--", "<category>", "<link a='", "<content "]) {
      const text = piece.repeat(100_000);
      parseFeed(`<rss><channel><item><title>x</title><link>https://a.example/x</link>${text}</item></channel></rss>`);
      feedLinks(text, FEED);
      readArticlePage(`<article>${text}<nav>${text}`, FEED);
    }
    expect(performance.now() - t).toBeLessThan(5_000);
  });
});

describe("one work", () => {
  it("has one key whatever the link carries", () => {
    const key = urlKey("https://blog.example/post")!;
    for (const same of ["http://www.blog.example/post/", "https://blog.example/post?utm_source=rss&fbclid=1", "https://blog.example/post#comments"]) expect(urlKey(same)).toBe(key);
    for (const other of ["https://blog.example/post?s=12", "https://blog.example/#/post", "https://other.example/post"]) expect(urlKey(other)).not.toBe(key);
    for (const video of ["https://youtu.be/vid00000001?si=x", "https://m.youtube.com/watch?v=vid00000001&t=3", "https://www.youtube.com/shorts/vid00000001"]) expect(urlKey(video)).toBe("yt:vid00000001");
    expect(urlKey("https://blog.example/")).toBeNull();
    expect(cleanUrl("https://blog.example/?p=12&utm_medium=x")).toBe("https://blog.example?p=12");
    expect(youtubeVideoId("https://www.youtube.com/@name")).toBeNull();
  });

  // Value: protects=episodes that all link to the show's page stay apart; fails_when=a shared link is taken for the work's own.
  it("does not take a link several entries share for one of them", () => {
    const feed = parseFeed(`<rss><channel><title>Pod</title><link>https://pod.example/show</link>
      <item><guid>1</guid><title>One</title><link>https://pod.example/all</link></item><item><guid>2</guid><title>Two</title><link>https://pod.example/all</link></item>
      <item><guid>3</guid><title>Three</title><link>https://pod.example/show/</link></item><item><guid>4</guid><title>Four</title><link>https://pod.example/4</link></item></channel></rss>`);
    const keys = [...workKeys(FEED, feed).values()];
    expect(keys.slice(0, 3).every((k) => k.startsWith("item:"))).toBe(true);
    expect(new Set(keys).size).toBe(4);
    expect(keys[3]).toStartWith("url:");
  });

  it("knows an excerpt of a text it has", () => {
    const whole = `Title line\n\n${long}`;
    expect(onlyExcerpt(`${long.slice(0, 300)}\u2026`, whole)).toBe(true);
    expect(onlyExcerpt(`${long.slice(0, 300)}... Continue reading A title`, whole)).toBe(true);
    expect(onlyExcerpt("", whole)).toBe(true);
    expect(onlyExcerpt("A corrected and much shorter article, in other words.", whole)).toBe(false);
    expect(onlyExcerpt(`${whole} and more`, whole)).toBe(false);
  });
});

describe("the page of a work", () => {
  const work = { key: "k", title: "With Ann Lee", url: "https://blog.example/t", published: "2026-12-01T00:00:00.000Z", summary: "S", text: "Text", kind: "podcast" as const,
    duration: "1:02:03", tags: ["AI", "x]] [[people/secret"], authors: ["Bo Ek"], guests: ["Somebody Else"] };
  const pages = { name: (n: string) => (n === "Bo Ek" ? "people/bo-ek" : null), topic: (t: string) => (t === "AI" ? "concepts/ai" : null), inTitle: () => [{ name: "Ann Lee", slug: "people/ann-lee" }, { name: "Bo Ek", slug: "people/bo-ek" }] };

  it("links only people and topics that have a page", () => {
    const body = renderWork(FEED, "Show", work, { pages });
    expect(body).toContain("- Kind: Podcast episode, 1:02:03\n- By: [[people/bo-ek|Bo Ek]]\n- With: Somebody Else\n- Mentions: [[people/ann-lee|Ann Lee]]\n- Topics: [[concepts/ai|AI]]");
    expect(extractWikilinks(body).sort()).toEqual(["concepts/ai", "people/ann-lee", "people/bo-ek"]);
    expect(extractMarkdownLinks(renderWork(FEED, "[S](people/x)", { ...work, tags: ["[t](people/y)"] }), "works/t-0123456789")).toEqual([]);
  });

  it("still writes an earlier version's page byte for byte, to compare with", () => {
    expect(renderEarlierWork(FEED, "Show", work)).toBe("- Published: 2026-12-01\n- Link: https://blog.example/t\n- Feed: Show (https://blog.example/feed)\n\nS\n");
    expect(renderEarlierWork(FEED, null, { ...work, url: null, published: null, summary: "" })).toBe("- Feed: https://blog.example/feed\n");
  });
});

describe("web pages", () => {
  it("finds the feeds a page names, comments last", () => {
    expect(feedLinks(`<head><link rel="alternate" type="application/rss+xml" title="Comments" href="/comments/feed"><link rel=alternate type=application/atom+xml href=/atom.xml>
      <link rel="alternate" hreflang="de" href="/de"><link rel="stylesheet" href="/a.css"><!-- <link rel="alternate" type="application/rss+xml" href="/old"> --></head>`, "https://blog.example/home"))
      .toEqual(["https://blog.example/atom.xml", "https://blog.example/comments/feed"]);
  });

  it("reads an article's page", () => {
    const page = readArticlePage(`<html><head><title>Fallback</title><meta property="og:title" content="A &amp; B > C"><meta name="author" content="Ann Lee">
      <meta property="article:published_time" content="2026-11-30T10:00:00Z"><meta property="og:site_name" content="Example Blog"><meta property="article:tag" content="AI">
      <link rel="canonical" href="https://blog.example/posts/a"><script>var x = "<article>no</article>"</script></head>
      <body><nav>Menu</nav><article><p>Teaser</p></article><article><h1>A</h1><aside>Ad</aside><p>${long}</p><article>A comment</article></article><footer>F</footer></body></html>`, "https://blog.example/posts/a?utm_source=x");
    expect(page).toMatchObject({ title: "A & B > C", url: "https://blog.example/posts/a", published: "2026-11-30T10:00:00.000Z", authors: ["Ann Lee"], site: "Example Blog", tags: ["AI"], kind: "article" });
    expect(page.text).toContain("word899");
    expect(page.text).not.toMatch(/Ad\b|Menu|no<|Teaser/);
    // A canonical address on another site does not rename the page.
    expect(readArticlePage(`<link rel="canonical" href="https://other.example/x"><title>T</title>`, "https://blog.example/p").url).toBe("https://blog.example/p");
  });

  const watch = (data: string) => `<html><head><meta property="og:title" content="My talk"><link itemprop="name" content="Example Channel"><meta itemprop="datePublished" content="2026-12-01T12:00:00Z">
    <meta itemprop="duration" content="PT5M3S"></head><script>var r = {"playabilityStatus":{"status":"OK"},"videoDetails":{"shortDescription":"Line one\\nLine \\"two\\""${data}}</script></html>`;
  it("reads a video's page, and refuses one that is not public", () => {
    expect(readVideoPage(watch(""), "vid00000001")).toMatchObject({ refusal: null, title: "My talk", text: "Line one\nLine \"two\"", duration: "5:03", authors: ["Example Channel"], kind: "video", key: "yt:video:vid00000001" });
    expect(readVideoPage(watch(`,"isUnlisted":true`), "vid00000001").refusal).toContain("unlisted");
    expect(readVideoPage(watch(`,"isPrivate":true`), "vid00000001").refusal).toContain("private");
    expect(readVideoPage("<html>consent</html>", "vid00000001").refusal).toContain("could not be read");
  });

  it("finds a channel's id, the page's own before another one it names", () => {
    const own = `UC${"a".repeat(22)}`;
    expect(youtubeChannelId(`{"channelId":"UC${"b".repeat(22)}"} {"externalId":"${own}"}`)).toBe(own);
    expect(youtubeChannelId("<html></html>")).toBeNull();
  });
});

it("knows an address made for one person", () => {
  for (const mine of ["https://a.example/feed?token=1", "https://a.example/f.mp3?X-Amz-Signature=1", "https://www.patreon.com/rss/show", "https://a.example/private/rss", "https://a.example/0f8fad5b-d9cb-469f-a165-70867728950e.rss"]) expect([mine, looksPrivate(mine)]).toEqual([mine, true]);
  for (const open of ["https://a.example/feed", "https://a.example/posts/how-we-built-a-search-engine-in-go", "https://a.example/shows/0f8fad5b-d9cb-469f-a165-70867728950e/1.mp3", "https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa"]) expect([open, looksPrivate(open)]).toEqual([open, false]);
});

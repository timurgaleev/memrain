/**
 * From the address a person has to the feed behind it
 * (core/published-works-address.ts). Every answer is a saved one; an address
 * without a saved answer goes to the real network guard, which has to refuse it.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as guard from "../src/core/net/guarded-fetch.ts";
import { findFeed } from "../src/core/published-works-address.ts";

const CHANNEL = "UCaaaaaaaaaaaaaaaaaaaaaa";
const VIDEOS = "https://www.youtube.com/feeds/videos.xml";
const rss = (title: string) => `<rss version="2.0"><channel><title>${title}</title><item><title>One</title><link>https://blog.example/one</link></item></channel></rss>`;

const real = guard.guardedFetch;
let answers: Record<string, string | { status: number }>;
let asked: Array<{ url: string; cookie: string | undefined }>;
let spy: ReturnType<typeof spyOn>;

beforeEach(() => {
  asked = [];
  answers = {};
  spy = spyOn(guard, "guardedFetch").mockImplementation((async (url: string, opts: guard.GuardedFetchOptions) => {
    asked.push({ url, cookie: opts.headers?.cookie });
    const hit = answers[url];
    if (hit === undefined) return real(url, opts);
    const body = typeof hit === "string" ? hit : "";
    return { url, status: typeof hit === "string" ? 200 : hit.status, contentType: body.startsWith("<rss") ? "application/rss+xml" : "text/html", body: Buffer.from(body) };
  }) as typeof real);
});
afterEach(() => spy.mockRestore());

const refusal = (raw: string) => findFeed(raw).then(() => "found", (e: Error) => e.message);

describe("findFeed", () => {
  // Value: protects=a person can enter the address they know; fails_when=only youtube.com/channel/UC… is understood.
  it("finds a channel by its @name, its old addresses and its id", async () => {
    answers[`${VIDEOS}?channel_id=${CHANNEL}`] = rss("My channel");
    for (const path of ["@name", "c/name", "user/name"]) answers[`https://www.youtube.com/${path}`] = `<html><head><link rel="canonical" href="https://www.youtube.com/channel/${CHANNEL}"></head></html>`;
    for (const typed of ["@name", "youtube.com/@name", "https://m.youtube.com/@name/videos", "youtube.com/c/name", "https://www.youtube.com/user/name/about", `youtube.com/channel/${CHANNEL}/videos`]) {
      expect([typed, (await findFeed(typed)).feed]).toEqual([typed, `${VIDEOS}?channel_id=${CHANNEL}`]);
    }
    // The consent page a visitor from the EU gets first names no channel.
    expect(asked[0]).toEqual({ url: "https://www.youtube.com/@name", cookie: "SOCS=CAI" });
  });

  it("reads a playlist, and sends one video to the form for one link", async () => {
    answers[`${VIDEOS}?playlist_id=PLabcdefghijkl`] = rss("My list");
    expect((await findFeed("https://www.youtube.com/playlist?list=PLabcdefghijkl&si=x")).parsed.title).toBe("My list");
    expect(await refusal("https://youtu.be/abcdefghijk")).toContain("That is one video");
    answers["https://www.youtube.com/@nobody"] = { status: 404 };
    expect(await refusal("@nobody")).toBe("YouTube has no channel with that name.");
  });

  it("finds the feed a home page names, and takes a feed's own address", async () => {
    answers["https://blog.example/"] = `<html><head><link rel="alternate" type="application/rss+xml" title="Comments" href="/comments/feed"><link rel="alternate" type="application/rss+xml" href="/feed"></head></html>`;
    answers["https://blog.example/feed"] = rss("My blog");
    answers["https://blog.example/comments/feed"] = rss("Comments");
    expect(await findFeed("blog.example")).toMatchObject({ feed: "https://blog.example/feed", parsed: { title: "My blog" } });
    expect((await findFeed("https://blog.example/feed")).feed).toBe("https://blog.example/feed");
    answers["https://bare.example/"] = "<html><body>Hi</body></html>";
    expect(await refusal("bare.example")).toContain("does not name a feed");
  });

  it("finds a show on Apple Podcasts, and says where to look for one on Spotify", async () => {
    answers["https://itunes.apple.com/lookup?id=123456"] = JSON.stringify({ results: [{ feedUrl: "https://cdn.example/show.xml" }] });
    answers["https://cdn.example/show.xml"] = rss("My show");
    expect((await findFeed("https://podcasts.apple.com/de/podcast/my-show/id123456?i=1")).feed).toBe("https://cdn.example/show.xml");
    answers["https://itunes.apple.com/lookup?id=77"] = JSON.stringify({ results: [] });
    expect(await refusal("https://podcasts.apple.com/de/podcast/x/id77")).toContain("does not name a feed");
    expect(await refusal("https://open.spotify.com/show/abc")).toContain("spotify.com does not give out a show's feed");
  });

  // Value: protects=an address on the web cannot send Memrain into the server's own network; fails_when=a feed a page or Apple names is read without the guard.
  it("refuses a private address, typed or named by a page or by Apple", async () => {
    expect(await refusal("http://127.0.0.1/feed")).toContain("not a public");
    expect(await refusal("http://169.254.169.254/latest/meta-data")).toContain("not a public");
    expect(await refusal("http://user:pw@blog.example/")).toContain("cannot be used");
    answers["https://blog.example/"] = `<html><head><link rel="alternate" type="application/rss+xml" href="http://10.0.0.5/feed"></head></html>`;
    expect(await refusal("blog.example")).toContain("could not be read");
    answers["https://itunes.apple.com/lookup?id=5"] = JSON.stringify({ results: [{ feedUrl: "http://192.168.1.2/show.xml" }] });
    expect(await refusal("https://podcasts.apple.com/us/podcast/x/id5")).toContain("not a public");
  });
});

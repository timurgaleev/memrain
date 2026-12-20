/**
 * The SSRF guard for owner-supplied URLs: only public addresses, every
 * redirect re-checked, the resolved address pinned, size and time capped.
 * Loopback fakes stand in for the network only through the explicit test hook.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { __allowLoopbackForTests, FetchGuardError, guardedFetch, isPublicAddress } from "../src/core/net/guarded-fetch.ts";

let server: ReturnType<typeof Bun.serve>;
let base: string;
const seenHosts: string[] = [];

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      seenHosts.push(req.headers.get("host") ?? "");
      switch (url.pathname) {
        case "/ok":
          return new Response("<rss></rss>", { headers: { "content-type": "application/rss+xml" } });
        case "/big":
          return new Response("x".repeat(3000));
        case "/stream":
          return new Response(new ReadableStream({
            start(c) {
              for (let i = 0; i < 10; i++) c.enqueue(new TextEncoder().encode("y".repeat(500)));
              c.close();
            },
          }));
        case "/gzip":
          return new Response(Bun.gzipSync("hello"), { headers: { "content-encoding": "gzip" } });
        case "/slow":
          await Bun.sleep(500);
          return new Response("late");
        case "/to-private":
          return Response.redirect("http://10.0.0.7/feed", 302);
        case "/to-metadata":
          return Response.redirect("http://169.254.169.254/latest/meta-data/", 301);
        case "/to-v6-loopback-mapped":
          return Response.redirect("http://[::ffff:7f00:1]:1/", 302);
        case "/to-ftp":
          return Response.redirect("ftp://example.org/x", 302);
        case "/loop":
          return Response.redirect(`${base}/loop`, 302);
        case "/hop":
          return Response.redirect(`${base}/ok`, 307);
        default:
          return new Response("no", { status: 404 });
      }
    },
  });
  base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => server.stop(true));
afterEach(() => __allowLoopbackForTests(false));

const opts = { maxBytes: 1000, timeoutMs: 2000 };

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "none";
  } catch (e) {
    return e instanceof FetchGuardError ? e.code : `other: ${String(e)}`;
  }
}

describe("isPublicAddress", () => {
  const cases: [string, boolean][] = [
    ["8.8.8.8", true],
    ["93.184.216.34", true],
    ["2606:4700:4700::1111", true],
    ["10.0.0.1", false],
    ["172.16.5.4", false],
    ["172.31.255.255", false],
    ["192.168.1.1", false],
    ["127.0.0.1", false],
    ["169.254.169.254", false],
    ["100.64.0.1", false],
    ["0.0.0.0", false],
    ["224.0.0.1", false],
    ["255.255.255.255", false],
    ["198.18.0.1", false],
    ["::1", false],
    ["::", false],
    ["::ffff:127.0.0.1", false],
    ["::ffff:7f00:1", false],
    ["::ffff:8.8.8.8", false],
    ["64:ff9b::a00:1", false],
    ["fe80::1", false],
    ["fe80::1%en0", false],
    ["fd00::1", false],
    ["fc00::1", false],
    ["ff02::1", false],
    ["2002:a00:1::", false],
    ["2001:db8::1", false],
    ["2001::1", false],
    ["fd00:ec2::254", false],
    ["not-an-ip", false],
    ["1.2.3", false],
  ];
  for (const [ip, want] of cases) {
    it(`${ip} → ${want ? "public" : "refused"}`, () => expect(isPublicAddress(ip)).toBe(want));
  }
});

describe("guardedFetch", () => {
  it("refuses loopback without the test hook", async () => {
    expect(await code(guardedFetch(`${base}/ok`, opts))).toBe("not_public");
  });

  it("refuses numeric spellings of loopback", async () => {
    for (const u of ["http://2130706433/", "http://0177.0.0.1/", "http://0x7f.1/", "http://[::ffff:127.0.0.1]/", "http://[::1]/"]) {
      expect(await code(guardedFetch(u, opts))).toBe("not_public");
    }
  });

  it("refuses a non-loopback private literal even with the loopback hook on", async () => {
    __allowLoopbackForTests(true);
    expect(await code(guardedFetch("http://10.0.0.5/feed", opts))).toBe("not_public");
    expect(await code(guardedFetch("http://192.168.0.10:8080/feed", opts))).toBe("not_public");
    expect(await code(guardedFetch("http://169.254.169.254/latest/meta-data/", opts))).toBe("not_public");
  });

  it("refuses a name when any address it resolves to is private, before connecting", async () => {
    let asked = 0;
    const lookup = async () => {
      asked++;
      return [{ address: "93.184.216.34", family: 4 }, { address: "10.1.2.3", family: 4 }];
    };
    expect(await code(guardedFetch("http://feed.example.org/rss", { ...opts, lookup }))).toBe("not_public");
    expect(asked).toBe(1);
    const metadata = async () => [{ address: "169.254.169.254", family: 4 }];
    expect(await code(guardedFetch("http://feed.example.org/rss", { ...opts, lookup: metadata }))).toBe("not_public");
  });

  it("refuses other schemes and credentials", async () => {
    expect(await code(guardedFetch("ftp://example.org/x", opts))).toBe("scheme");
    expect(await code(guardedFetch("file:///etc/passwd", opts))).toBe("scheme");
    expect(await code(guardedFetch("http://user:pw@example.org/", opts))).toBe("credentials");
    expect(await code(guardedFetch("not a url", opts))).toBe("invalid_url");
  });

  it("connects to the checked address and keeps the name in Host", async () => {
    __allowLoopbackForTests(true);
    seenHosts.length = 0;
    const lookup = async () => [{ address: "127.0.0.1", family: 4 }];
    const res = await guardedFetch(`http://feed.example.test:${server.port}/ok`, { ...opts, lookup });
    expect(res.status).toBe(200);
    expect(res.body.toString()).toBe("<rss></rss>");
    expect(seenHosts).toEqual([`feed.example.test:${server.port}`]);
  });

  it("checks every redirect hop", async () => {
    __allowLoopbackForTests(true);
    expect(await code(guardedFetch(`${base}/to-private`, opts))).toBe("not_public");
    expect(await code(guardedFetch(`${base}/to-metadata`, opts))).toBe("not_public");
    expect(await code(guardedFetch(`${base}/to-v6-loopback-mapped`, opts))).toBe("not_public");
    expect(await code(guardedFetch(`${base}/to-ftp`, opts))).toBe("redirect");
    expect(await code(guardedFetch(`${base}/loop`, opts))).toBe("too_many_redirects");
    const res = await guardedFetch(`${base}/hop`, opts);
    expect(res.url).toBe(`${base}/ok`);
  });

  it("caps the body, declared or streamed, and refuses compressed bodies", async () => {
    __allowLoopbackForTests(true);
    expect(await code(guardedFetch(`${base}/big`, opts))).toBe("too_large");
    expect(await code(guardedFetch(`${base}/stream`, opts))).toBe("too_large");
    expect(await code(guardedFetch(`${base}/gzip`, opts))).toBe("encoding");
  });

  it("gives up at the deadline", async () => {
    __allowLoopbackForTests(true);
    expect(await code(guardedFetch(`${base}/slow`, { ...opts, timeoutMs: 100 }))).toBe("timeout");
  });

  it("refuses to run behind a proxy", async () => {
    const prev = process.env.HTTPS_PROXY;
    process.env.HTTPS_PROXY = "http://proxy.invalid:3128";
    try {
      expect(await code(guardedFetch("https://example.org/", opts))).toBe("proxy");
    } finally {
      if (prev === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = prev;
    }
  });
});

/**
 * The shared request budget of one organization (core/connectors/limiter.ts):
 * a Retry-After hold that lands while callers already wait for their slots
 * keeps every one of them back until it ends, and a client waits for its own
 * account's pace before it takes a slot of the shared budget.
 */
import { describe, expect, it } from "bun:test";
import { _resetLimitersForTesting, limiterCount, limiterFor, limiterKeys, ProviderLimiter } from "../src/core/connectors/limiter.ts";
import { ConnectorClient, connectorRequestTimeoutMs, type FetchFn } from "../src/core/connectors/client.ts";

/** A virtual clock: sleepers wake in time order, each after the others' pending work has run. */
function virtualClock() {
  let t = 0;
  const sleepers: Array<{ at: number; wake: () => void }> = [];
  let draining = false;
  const drain = async () => {
    if (draining) return;
    draining = true;
    for (;;) {
      for (let i = 0; i < 50; i++) await Promise.resolve();
      if (sleepers.length === 0) break;
      sleepers.sort((a, b) => a.at - b.at);
      const next = sleepers.shift()!;
      t = Math.max(t, next.at);
      next.wake();
    }
    draining = false;
  };
  return {
    now: () => t,
    sleep: (ms: number) => new Promise<void>((wake) => {
      sleepers.push({ at: t + ms, wake });
      void drain();
    }),
  };
}

describe("a hold on the shared budget", () => {
  // Value: protects=a 429 for one account stops every request of the organization already queued for a slot, not only
  // the ones queued after it; fails_when=a caller that reserved its slot before the hold sends at that slot anyway.
  it("keeps callers that already reserved a slot back until the hold ends", async () => {
    const clock = virtualClock();
    const limiter = new ProviderLimiter({ minSpacingMs: 50, now: clock.now, sleep: clock.sleep });
    const sent: number[] = [];
    const callers = Array.from({ length: 5 }, () => limiter.acquire().then(() => void sent.push(clock.now())));
    // The first caller goes at once; then a 429 asks the organization to wait 30 s.
    await Promise.resolve();
    limiter.hold(30_000);
    await Promise.all(callers);
    const held = sent.filter((at) => at > 0);
    expect(held).toHaveLength(4);
    expect(Math.min(...held)).toBeGreaterThanOrEqual(30_000);
    // Released one slot apart, not all at the hold's end.
    expect([...held].sort((a, b) => a - b).every((at, i, all) => i === 0 || at - all[i - 1]! >= 50)).toBe(true);
  });

  // Value: protects=the organization's budget holds at the moment requests are sent: an account takes a shared slot
  // only once its own pace lets it send, so no two requests of the organization leave closer than the shared spacing
  // and the other accounts get the slots a busy one is not ready to use; fails_when=a client takes the shared slot
  // first and then waits out its own spacing, sending late into another account's slot.
  it("sends no two requests of the organization closer than the shared spacing", async () => {
    const clock = virtualClock();
    const shared = new ProviderLimiter({ minSpacingMs: 50, now: clock.now, sleep: clock.sleep });
    const sentAt: number[] = [];
    const fetch: FetchFn = async () => {
      sentAt.push(clock.now());
      return Response.json({ value: [] });
    };
    const client = (account: string, pace: number) => new ConnectorClient({
      origin: "https://graph.example.test", token: `t-${account}`, fetch, now: clock.now, sleep: clock.sleep, sharedLimiter: shared,
      limiter: new ProviderLimiter({ minSpacingMs: pace, now: clock.now, sleep: clock.sleep }),
    });
    const done: Record<string, number> = {};
    const run = async (name: string, c: ConnectorClient, n: number) => {
      for (let i = 0; i < n; i++) await c.get("/v1.0/me/chats");
      done[name] = clock.now();
    };
    await Promise.all([run("busy", client("busy", 130), 40), ...Array.from({ length: 5 }, (_, i) => run(`o${i}`, client(`o${i}`, 130), 3))]);
    const sorted = [...sentAt].sort((a, b) => a - b);
    expect(Math.min(...sorted.slice(1).map((at, i) => at - sorted[i]!))).toBeGreaterThanOrEqual(50);
    for (let i = 0; i < 5; i++) expect(done[`o${i}`]!).toBeLessThan(done.busy!);
  });
});

describe("a per-run request allowance", () => {
  // Value: protects=an account's client says when it has sent its run's allowance, so the engine ends the run and
  // leaves the organization's budget to others; fails_when=the count is missing or counts nothing.
  it("is spent after the allowed number of requests", async () => {
    const fetch: FetchFn = async () => Response.json({ value: [] });
    const c = new ConnectorClient({ origin: "https://graph.example.test", token: "t", fetch, sleep: async () => {}, minSpacingMs: 0, requestAllowance: 3 });
    for (let i = 0; i < 2; i++) await c.get("/x");
    expect(c.allowanceSpent()).toBe(false);
    await c.get("/x");
    expect(c.allowanceSpent()).toBe(true);
    // Past it nothing more is sent: the request ends as the allowance's, not as the provider's answer.
    let fetched = 0;
    const counting = new ConnectorClient({ origin: "https://graph.example.test", token: "t", fetch: async () => { fetched++; return Response.json({}); }, sleep: async () => {}, minSpacingMs: 0, requestAllowance: 1 });
    await counting.get("/x");
    const over = await counting.get("/x");
    expect(fetched).toBe(1);
    expect(over).toMatchObject({ class: "rate_limited", allowanceSpent: true });
  });
});

describe("a hold longer than a caller may wait", () => {
  // Value: protects=a GitHub token whose hour is spent (or that drew a long secondary-limit wait) ends the runs queued
  // on it at once, instead of parking each of them in a worker slot until the hour resets; a short hold is still waited
  // out; fails_when=acquire sleeps through any hold however long, so 50 queued runs each hold a worker for up to an hour.
  it("refuses at once past maxHoldWaitMs and waits out a shorter hold", async () => {
    const clock = virtualClock();
    const limiter = new ProviderLimiter({ minSpacingMs: 10, maxHoldWaitMs: 60_000, now: clock.now, sleep: clock.sleep });
    limiter.hold(3_600_000);
    expect(await limiter.acquire()).toMatch(/wait 3600s/);
    expect(clock.now()).toBe(0);
    const short = new ProviderLimiter({ minSpacingMs: 10, maxHoldWaitMs: 60_000, now: clock.now, sleep: clock.sleep });
    short.hold(30_000);
    expect(await short.acquire()).toBeNull();
    expect(clock.now()).toBeGreaterThanOrEqual(30_000);
  });

  // Value: protects=a caller already queued when a long hold lands is refused too, not sent once its slot comes;
  // fails_when=only callers arriving after the hold check it.
  it("refuses a caller already queued when a long hold lands", async () => {
    const clock = virtualClock();
    const limiter = new ProviderLimiter({ minSpacingMs: 50, maxHoldWaitMs: 60_000, now: clock.now, sleep: clock.sleep });
    const results = Array.from({ length: 4 }, () => limiter.acquire());
    await Promise.resolve();
    limiter.hold(3_600_000);
    const out = await Promise.all(results);
    expect(out[0]).toBeNull();
    expect(out.slice(1).every((r) => r !== null && /wait/.test(r))).toBe(true);
  });
});

describe("conditional requests and a spent quota", () => {
  // Value: protects=a conditional request's 304 reads as nothing changed and hands back no body, and its ETag is handed
  // back on a 200 to send next time; fails_when=a 304 is classified as a refusal (the run fails on every quiet repository)
  // or the ETag is dropped (every run re-reads every repository).
  it("reads a 304 as not modified and returns the ETag of a 200", async () => {
    const answers = [
      new Response("[]", { status: 200, headers: { etag: "\"abc123\"", "content-type": "application/json" } }),
      new Response(null, { status: 304, headers: { etag: "\"abc123\"" } }),
      new Response(null, { status: 304 }),
    ];
    const seen: Array<string | null> = [];
    const fetch: FetchFn = async (_url, init) => {
      seen.push(new Headers(init.headers).get("if-none-match"));
      return answers.shift()!;
    };
    const c = new ConnectorClient({ origin: "https://api.example.test", token: "t", fetch, sleep: async () => {}, minSpacingMs: 0 });
    expect(await c.get("/x", { conditional: true })).toMatchObject({ class: "ok", status: 200, body: [], etag: "\"abc123\"" });
    expect(await c.get("/x", { conditional: true, headers: { "If-None-Match": "\"abc123\"" } })).toMatchObject({ class: "ok", status: 304, body: null, notModified: true });
    expect(seen[1]).toBe("\"abc123\"");
    // A request that did not ask conditionally still reads a 304 as before.
    expect((await c.get("/x")).class).toBe("forbidden");
  });

  // Value: protects=x-ratelimit-remaining 0 on a successful answer holds every client of the token until the reset, so
  // no queued caller spends a request only to be refused, and one that may not wait that long is refused without
  // sending; fails_when=the header is only read on a refusal, so every queued run sends once into a spent hour.
  it("holds every client of the budget until the reset once the quota is spent", async () => {
    const clock = virtualClock();
    const shared = new ProviderLimiter({ minSpacingMs: 0, maxHoldWaitMs: 60_000, now: clock.now, sleep: clock.sleep });
    let sent = 0;
    const fetch: FetchFn = async () => {
      sent++;
      return Response.json([], { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor((clock.now() + 3_600_000) / 1000)) } });
    };
    const client = () => new ConnectorClient({ origin: "https://api.example.test", token: "t", fetch, now: clock.now, sleep: clock.sleep, sharedLimiter: shared, minSpacingMs: 0 });
    expect((await client().get("/a")).class).toBe("ok");
    const later = await Promise.all([client().get("/b"), client().get("/c")]);
    expect(later.map((r) => r.class)).toEqual(["rate_limited", "rate_limited"]);
    expect(sent).toBe(1);
  });
});

describe("a request that never answers", () => {
  // A server that accepts the connection and never answers; the client reaches it through a fetch that maps the fixed
  // https origin onto it, so the abort travels down a real socket.
  const hang = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
  const viaHang: FetchFn = (url, init) => fetch(`http://127.0.0.1:${hang.port}${new URL(url).pathname}`, init);

  // Value: protects=a worker slot is never held forever by a provider that stops answering: each attempt is aborted
  // after the request timeout, retried as a network error, and the request then ends server_error; every attempt that
  // went out counts against the run's allowance once; fails_when=fetch has no signal, so the run hangs until the job
  // timeout (30 min) with the slot and its lock held.
  it("aborts each attempt at the timeout, retries it, and counts each attempt once", async () => {
    const c = new ConnectorClient({ origin: "https://api.example.test", token: "t", fetch: viaHang, sleep: async () => {}, minSpacingMs: 0, maxRetries: 1, timeoutMs: 100, requestAllowance: 5 });
    const started = Date.now();
    const res = await c.get("/x");
    expect(res).toMatchObject({ class: "server_error", status: 0 });
    expect(res.error).toContain("network error");
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(c.allowanceSpent()).toBe(false);
    await c.get("/x");
    // Two requests of two attempts each, then the fifth attempt spends the allowance.
    await c.get("/x");
    expect(c.allowanceSpent()).toBe(true);
  }, 10_000);

  it("reads the timeout from MEMRAIN_CONNECTOR_REQUEST_TIMEOUT_MS, 60 s by default", () => {
    expect(connectorRequestTimeoutMs({})).toBe(60_000);
    expect(connectorRequestTimeoutMs({ MEMRAIN_CONNECTOR_REQUEST_TIMEOUT_MS: "15000" })).toBe(15_000);
    expect(connectorRequestTimeoutMs({ MEMRAIN_CONNECTOR_REQUEST_TIMEOUT_MS: "nonsense" })).toBe(60_000);
  });
});

describe("the process-wide limiters", () => {
  // Value: protects=the limiter map stays bounded over months of 200 members rotating keys and tokens: a limiter idle
  // for an hour is dropped on a later lookup, but never one holding a provider's wait, one with a caller queued, or one
  // whose daily quota already counted requests today; fails_when=the map only grows, or eviction forgets a Retry-After
  // hold (the next caller sends into it) or a day's quota count.
  it("drops idle limiters, and keeps a held, busy or quota-counting one", async () => {
    _resetLimitersForTesting();
    let t = Date.parse("2026-12-03T09:00:00Z");
    const now = () => t;
    const sleep = async (ms: number) => { t += ms; };
    try {
      await limiterFor("idle", { minSpacingMs: 0, now, sleep }).acquire();
      await limiterFor("held", { minSpacingMs: 0, now, sleep }).acquire();
      limiterFor("held", { minSpacingMs: 0, now, sleep }).hold(4 * 3_600_000);
      await limiterFor("quota", { minSpacingMs: 0, dailyQuota: 500, now, sleep }).acquire();
      expect(limiterCount()).toBe(3);
      t += 2 * 3_600_000;
      limiterFor("fresh", { minSpacingMs: 0, now, sleep });
      expect(limiterKeys().sort()).toEqual(["fresh", "held", "quota"]);
      // Next UTC day: the quota count is no longer today's; the hold has ended.
      t = Date.parse("2026-12-04T02:00:00Z");
      limiterFor("fresh", { minSpacingMs: 0, now, sleep });
      expect(limiterKeys()).toEqual(["fresh"]);
    } finally {
      _resetLimitersForTesting();
    }
  });
});

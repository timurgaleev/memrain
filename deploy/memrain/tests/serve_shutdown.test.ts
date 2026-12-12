/**
 * Graceful shutdown, proven against a real Bun server rather than assumed:
 *   - Bun's `server.stop()` stops accepting and lets an in-flight request
 *     finish; `server.stop(true)` cuts it (the old shutdown called that);
 *   - stopHttpGracefully drains, but stops waiting once the drain window
 *     passes, so an endless stream cannot eat the container's stop grace
 *     period (Bun ignores stop(true) while a graceful stop is pending; the
 *     exit cuts what is left), and the admin live feed is closed first;
 *   - serve's shutdown drains HTTP first, then the daemons and the worker,
 *     then closes the database, then exits: 0 for a stop, the restart code
 *     when the admin asked for a restart.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { stopHttpGracefully } from "../src/http/server.ts";
import { runShutdown, RESTART_EXIT_CODE } from "../src/commands/serve.ts";
import { adminEventBus, handleAdminEventsRoute } from "../src/http/admin-events.ts";

const servers: { stop: (force?: boolean) => Promise<void> }[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop(true).catch(() => {});
});

function slowServer(delayMs: number) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch() {
      await Bun.sleep(delayMs);
      return new Response("done");
    },
  });
  servers.push(server);
  return server;
}

const settle = <T>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e }));

describe("Bun server.stop drain semantics", () => {
  // Value: protects=the premise the restart's drain rests on; fails_when=a Bun upgrade changes stop(); why_new=§5.7.4 marked it unverified; seam=none
  it("stop() lets an in-flight request finish; stop(true) cuts it", async () => {
    const graceful = slowServer(300);
    const inFlight = settle(fetch(`http://127.0.0.1:${graceful.port}/`).then((r) => r.text()));
    await Bun.sleep(50);
    await graceful.stop();
    expect(await inFlight).toEqual({ ok: true, v: "done" });

    const forced = slowServer(300);
    const cut = settle(fetch(`http://127.0.0.1:${forced.port}/`).then((r) => r.text()));
    await Bun.sleep(50);
    await forced.stop(true);
    expect((await cut).ok).toBe(false);
  });

  it("refuses a new connection once stop() has begun", async () => {
    const server = slowServer(300);
    const inFlight = fetch(`http://127.0.0.1:${server.port}/`);
    await Bun.sleep(50);
    const stopping = server.stop();
    const late = await settle(fetch(`http://127.0.0.1:${server.port}/`, { headers: { connection: "close" } }));
    expect(late.ok).toBe(false);
    await stopping;
    expect(await (await inFlight).text()).toBe("done");
  });
});

describe("stopHttpGracefully", () => {
  it("drains an in-flight request within the window", async () => {
    const server = slowServer(200);
    const inFlight = settle(fetch(`http://127.0.0.1:${server.port}/`).then((r) => r.text()));
    await Bun.sleep(30);
    expect(await stopHttpGracefully(server, 2_000)).toBe("drained");
    expect(await inFlight).toEqual({ ok: true, v: "done" });
  });

  it("gives up waiting when a response never ends, so the rest of shutdown still runs", async () => {
    const { server, end } = endlessServer();
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    const t0 = Date.now();
    expect(await stopHttpGracefully(server, 200)).toBe("timed_out");
    expect(Date.now() - t0).toBeLessThan(2_000);
    end();
    await res.body?.cancel();
  });
});

// A server whose responses stream until the test ends them (a client cancel does not end them server-side).
function endlessServer() {
  const open: ReadableStreamDefaultController[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch: () => new Response(new ReadableStream({
      start(c) {
        open.push(c);
        c.enqueue(new TextEncoder().encode(": open\n\n"));
      },
    }), { headers: { "content-type": "text/event-stream" } }),
  });
  servers.push(server);
  return { server, end: () => { for (const c of open.splice(0)) c.close(); } };
}

describe("Bun server.stop(true) after a pending stop()", () => {
  // Why the drain cannot fall back to stop(true): once a graceful stop is pending, Bun 1.3 ignores the
  // force and the open stream stays open. The process exit at the end of shutdown is what cuts it.
  // If a Bun upgrade makes this fail, stop(true) could become the drain's fallback.
  it("does not close a stream a graceful stop is waiting on", async () => {
    const { server, end } = endlessServer();
    const res = await fetch(`http://127.0.0.1:${server.port}/`);
    const reader = res.body!.getReader();
    void server.stop();
    await Bun.sleep(100);
    const forced = await Promise.race([server.stop(true).then(() => "closed"), Bun.sleep(500).then(() => "still open")]);
    expect(forced).toBe("still open");
    end();
    await reader.cancel();
  });
});

describe("adminEventBus.closeAll", () => {
  it("ends every live feed so it does not hold the drain open", async () => {
    const res = handleAdminEventsRoute(new Request("http://x/admin/events"), () => true)!;
    const reader = res.body!.getReader();
    adminEventBus.closeAll();
    let done = false;
    for (let i = 0; i < 5 && !done; i++) done = (await reader.read()).done;
    expect(done).toBe(true);
  });
});

describe("runShutdown", () => {
  function parts(log: string[], server: { stop: (force?: boolean) => Promise<void> }) {
    const step = (name: string) => async () => { log.push(name); };
    return {
      closeLiveFeeds: () => log.push("feeds"),
      stopHttp: async () => { await stopHttpGracefully(server, 2_000); log.push("http"); },
      stopFactsQueue: step("facts"),
      stopDaemons: step("daemons"),
      stopFolderWatchers: step("folders"),
      stopWorker: step("worker"),
      stopCycle: step("cycle"),
      closeStorage: step("storage"),
    };
  }

  // Value: protects=an MCP call in flight at a restart finishes before the brain stops; fails_when=the order
  // goes back to daemons-first or server.stop(true); why_new=the old order cut requests; seam=none
  it("finishes an in-flight request before the daemons stop, closes the DB last, then exits 0", async () => {
    const log: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch() {
        await Bun.sleep(300);
        log.push("request answered");
        return new Response("done");
      },
    });
    servers.push(server);
    const inFlight = fetch(`http://127.0.0.1:${server.port}/`).then((r) => r.text());
    await Bun.sleep(50);
    let code = null as number | null;
    await runShutdown(parts(log, server), { restart: false }, (c) => { code = c; });
    expect(await inFlight).toBe("done");
    expect(log).toEqual(["feeds", "request answered", "http", "facts", "daemons", "folders", "worker", "cycle", "facts", "storage"]);
    expect(code).toBe(0);
  });

  it("exits with the restart code when the admin asked for a restart", async () => {
    const server = slowServer(1);
    let code = null as number | null;
    await runShutdown(parts([], server), { restart: true }, (c) => { code = c; });
    expect(code).toBe(RESTART_EXIT_CODE);
    expect(RESTART_EXIT_CODE).not.toBe(0);
  });

  // Value: protects=a self-requested restart cannot hang the brain offline (no docker stop backs it up);
  // fails_when=the deadline goes; why_new=review finding; seam=none
  it("exits by the deadline when a step never finishes, once", async () => {
    const server = slowServer(1);
    const codes: number[] = [];
    const p = { ...parts([], server), stopDaemons: () => new Promise<void>(() => {}) };
    void runShutdown(p, { restart: true, deadlineMs: 100 }, (c) => { codes.push(c); });
    await Bun.sleep(300);
    expect(codes).toEqual([RESTART_EXIT_CODE]);
  });

  it("still closes the database and exits when a step throws", async () => {
    const server = slowServer(1);
    const log: string[] = [];
    const p = { ...parts(log, server), stopWorker: async () => { throw new Error("boom"); } };
    let code = null as number | null;
    await runShutdown(p, { restart: false }, (c) => { code = c; });
    expect(log.at(-1)).toBe("storage");
    expect(code).toBe(0);
  });
});

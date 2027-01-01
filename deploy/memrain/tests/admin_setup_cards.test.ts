/**
 * The admin cards for publications, search result ranking and the batch lane
 * (http/admin-works.ts, http/admin-search-lanes.ts) behind handleAdminApi:
 * only the owner's admin session gets in, a feed's token never reaches a
 * response or the change history, a feed change needs a fresh step-up, and
 * the settings these cards save apply to the running process at once.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { createAdminAuth } from "../src/http/admin.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { __allowLoopbackForTests } from "../src/core/net/guarded-fetch.ts";
import { probeRerank, probeProblem } from "../src/core/search/rerank-probe.ts";
import { handleAdminSearchLanes, resetRerankTestGap } from "../src/http/admin-search-lanes.ts";
import { BACKFILL_SPEND_PATH } from "../src/core/cycle/conversation-facts-backfill.ts";
import type { BatchTransport } from "../src/core/llm/batch/aws.ts";
import { setSpendLedgerEngine } from "../src/core/budget.ts";
import { __setAfterCommitForTests, writeSettings } from "../src/core/settings-write.ts";

const BOOT = "boot-secret";
const ORIGIN = "http://localhost:8080";
const TOKEN = "tok3n1234567890abcdef";
let tmp: string;
let storage: Storage;
let auth: ReturnType<typeof createAdminAuth>;
let cookie: string;
let fresh = false;
let feeds: ReturnType<typeof Bun.serve>;
let base: string;
const touched = new Set<string>();

const call = (path: string, init?: RequestInit) =>
  handleAdminApi(new Request(`${ORIGIN}${path}`, init), new URL(`${ORIGIN}${path}`), {
    storage,
    requireAdmin: auth.requireAdmin,
    sessionFresh: async () => fresh,
    publicUrl: "https://brain.example.test",
  });
const get = (path: string, c = cookie) => call(path, { headers: { cookie: c } });
const post = (path: string, body: unknown, c = cookie) =>
  call(path, { method: "POST", headers: { cookie: c, origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) });

function setEnv(key: string, value: string): void {
  touched.add(key);
  process.env[key] = value;
}

const RSS = readFileSync(join(import.meta.dir, "fixtures", "published-works", "rss.xml"), "utf8");

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-admin-cards-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  setSpendLedgerEngine(storage.engine());
  auth = createAdminAuth({ bootstrapToken: BOOT });
  const login = await auth.handleAuthRoute(
    new Request(`${ORIGIN}/admin/login`, { method: "POST", body: JSON.stringify({ token: BOOT }) }),
    new URL(`${ORIGIN}/admin/login`),
  );
  cookie = (login!.headers.get("Set-Cookie") ?? "").split(";")[0]!;
  feeds = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/blog") return new Response(`<html><head><link rel="alternate" type="application/rss+xml" href="/rss"></head></html>`, { headers: { "content-type": "text/html" } });
      if (p === "/guest-post") return new Response(`<html><head><title>Guest post</title></head><body><article><p>${"A text of mine elsewhere. ".repeat(20)}</p></article></body></html>`, { headers: { "content-type": "text/html" } });
      if (p.startsWith("/rss")) return new Response(RSS, { headers: { "content-type": "application/rss+xml" } });
      return new Response("<html>not a feed</html>", { headers: { "content-type": "text/html" } });
    },
  });
  base = `http://127.0.0.1:${feeds.port}`;
  __allowLoopbackForTests(true);
});

afterEach(async () => {
  fresh = false;
  for (const k of touched) delete process.env[k];
  touched.clear();
  // Live keys these tests save are projected; a reset through the write path takes them away again.
  for (const k of ["MEMRAIN_PUBLISHED_FEEDS", "MEMRAIN_RERANK"]) {
    fresh = true;
    await post("/admin/api/settings", { changes: [{ key: k, value: null, expected_revision: (await revision(k)) }] });
    fresh = false;
  }
  await storage.engine().query(`DELETE FROM runtime_config`);
  await storage.engine().query(`DELETE FROM settings_audit`);
});

afterAll(async () => {
  __allowLoopbackForTests(false);
  setSpendLedgerEngine(null);
  feeds.stop(true);
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function revision(key: string): Promise<number | null> {
  const r = await storage.engine().query<{ revision: string }>(`SELECT revision::text AS revision FROM runtime_config WHERE key = $1`, [key]);
  return r.rows[0] ? Number(r.rows[0].revision) : null;
}

const ROUTES: Array<[string, "GET" | "POST"]> = [
  ["/admin/api/works", "GET"], ["/admin/api/works/test", "POST"], ["/admin/api/works/feeds", "POST"], ["/admin/api/works/sync", "POST"],
  ["/admin/api/works/list", "GET"], ["/admin/api/works/link", "POST"], ["/admin/api/works/refresh", "POST"],
  ["/admin/api/rerank", "GET"], ["/admin/api/rerank/test", "POST"], ["/admin/api/batch-lane", "GET"],
  ["/admin/api/batch-lane/resend", "POST"],
];

describe("who may use the cards", () => {
  it("refuses every route without an admin session, and a forged session cookie the same way", async () => {
    for (const [path, method] of ROUTES) {
      for (const c of ["", "memrain_admin=not-a-session"]) {
        const res = method === "GET" ? await get(path, c) : await post(path, {}, c);
        expect([path, res?.status]).toEqual([path, 401]);
      }
    }
  });
});

describe("Your publications", () => {
  const feedUrl = () => `${base}/rss/${TOKEN}?key=${TOKEN}`;

  it("tests a feed, adds it masked, applies it at once and removes it", async () => {
    const tested = await (await post("/admin/api/works/test", { url: feedUrl() }))!.json() as Record<string, unknown>;
    expect(tested).toMatchObject({ ok: true, works: 2, estimate_usd: expect.any(Number) });
    expect(JSON.stringify(tested)).not.toContain(TOKEN);

    // Feeds cost embeddings, so a change asks for a fresh step-up like the Settings page.
    expect((await post("/admin/api/works/feeds", { add: feedUrl(), expected_revision: null }))!.status).toBe(403);
    fresh = true;
    const added = (await post("/admin/api/works/feeds", { add: feedUrl(), expected_revision: null }))!;
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({ ok: true, applied: "live" });
    expect(process.env.MEMRAIN_PUBLISHED_FEEDS).toBe(feedUrl());

    const view = await (await get("/admin/api/works"))!.text();
    expect(view).not.toContain(TOKEN);
    const body = JSON.parse(view) as { feeds: Array<{ index: number; label: string; kind: string }>; setting: { origin: string; masked: boolean; pendingRestart: boolean } };
    expect(body.feeds).toEqual([{ index: 0, label: `${base}/rss/…?key=…`, kind: "feed" }]);
    expect(body.setting).toMatchObject({ origin: "db", masked: true, pendingRestart: false });

    const settings = await (await get("/admin/api/settings"))!.text();
    expect(settings).not.toContain(TOKEN);
    const audit = await storage.engine().query<{ new_redacted: string }>(`SELECT new_redacted FROM settings_audit WHERE key = 'MEMRAIN_PUBLISHED_FEEDS'`);
    expect(audit.rows.length).toBe(1);
    expect(audit.rows[0]!.new_redacted).not.toContain(TOKEN);

    const removed = (await post("/admin/api/works/feeds", { remove: 0, expected_revision: await revision("MEMRAIN_PUBLISHED_FEEDS") }))!;
    expect(removed.status).toBe(200);
    expect(process.env.MEMRAIN_PUBLISHED_FEEDS).toBeUndefined();
  });

  it("refuses an address that is not a feed, a private address and a stale revision", async () => {
    fresh = true;
    expect((await post("/admin/api/works/feeds", { add: `${base}/page`, expected_revision: null }))!.status).toBe(400);
    __allowLoopbackForTests(false);
    const local = await (await post("/admin/api/works/test", { url: `${base}/rss` }))!.json() as { ok: boolean; error: string };
    __allowLoopbackForTests(true);
    expect(local.ok).toBe(false);
    expect((await post("/admin/api/works/feeds", { add: `${base}/rss`, expected_revision: 99 }))!.status).toBe(409);
  });

  it("syncs now and counts the catalog", async () => {
    fresh = true;
    await post("/admin/api/works/feeds", { add: `${base}/rss`, expected_revision: null });
    const res = await (await post("/admin/api/works/sync", {}))!.json() as { ok: boolean; results: unknown[]; catalog: number };
    expect(res.ok).toBe(true);
    expect(res.results.length).toBe(1);
    expect(res.catalog).toBe(2);
  });

  // Value: protects=an ordinary address works and the person sees the feed it led to; fails_when=the typed page is stored as the feed.
  it("finds the feed behind a page, and stores the feed and not the page", async () => {
    fresh = true;
    expect(await (await post("/admin/api/works/test", { url: `${base}/blog` }))!.json()).toMatchObject({ ok: true, label: `${base}/rss`, works: 2 });
    expect((await post("/admin/api/works/feeds", { add: `${base}/blog`, expected_revision: null }))!.status).toBe(200);
    expect(process.env.MEMRAIN_PUBLISHED_FEEDS).toBe(`${base}/rss`);
    const again = (await post("/admin/api/works/feeds", { add: `${base}/blog`, expected_revision: await revision("MEMRAIN_PUBLISHED_FEEDS") }))!;
    expect(again.status).toBe(400);
  });

  it("lists the works, adds one by its link, and names a page that cannot be added", async () => {
    const added = await (await post("/admin/api/works/link", { url: `${base}/guest-post?utm_source=x` }))!.json() as { slug: string };
    expect(added).toMatchObject({ ok: true, status: "added", title: "Guest post" });
    expect(await (await post("/admin/api/works/link", { url: `${base}/guest-post` }))!.json()).toMatchObject({ status: "exists", slug: added.slug });
    const found = await (await get("/admin/api/works/list?q=guest"))!.json() as { total: number; next: number | null; works: Array<{ slug: string }> };
    expect(found).toMatchObject({ total: 1, next: null, works: [{ slug: added.slug, edited: false, excerpt: false }] });
    expect((await get("/admin/api/works/list?offset=-1"))!.status).toBe(400);
    const feed = (await post("/admin/api/works/link", { url: `${base}/rss` }))!;
    expect([feed.status, (await feed.json() as { message: string }).message]).toEqual([400, "That is a feed, not one article. Add it to your feeds instead."]);
    expect((await post("/admin/api/works/refresh", { slug: "people/nobody" }))!.status).toBe(400);
  });

  // Value: protects=nothing is spent before the person saw the price; fails_when=asking for all full texts starts the run.
  it("names the pages and the most they cost before it stores the full texts", async () => {
    await storage.engine().query(`DELETE FROM pages WHERE type = 'work'`);
    await storage.engine().query(`INSERT INTO pages (slug, type, title, markdown_body, content_hash, source_id) VALUES ('works/old-0123456789', 'work', 'Old', '- Link: https://blog.example/old', 'x', 'default')`);
    const asked = await (await post("/admin/api/works/refresh", { all: true }))!.json() as { ok: boolean; pages: number; estimate_usd: number };
    expect(asked).toMatchObject({ ok: false, pages: 1 });
    expect(asked.estimate_usd).toBeGreaterThan(0);
    expect(asked.estimate_usd).toBeLessThan(0.01);
    expect(await (await post("/admin/api/works/refresh", { all: true, confirm: true }))!.json()).toMatchObject({ results: [] });
    expect(await (await get("/admin/api/works"))!.json()).toMatchObject({ catalog: 1, excerpts: 1 });
  });
});

describe("Search result ranking", () => {
  it("lists the choice with a price per 1000 searches for each", async () => {
    const body = await (await get("/admin/api/rerank"))!.json() as { running: string; cost_per_1000: { haiku: number; bedrock: number }; settings: Record<string, { apply: string }> };
    expect(body.running).toBe("off");
    expect(body.cost_per_1000.bedrock).toBeCloseTo(1, 6);
    expect(body.cost_per_1000.haiku).toBeGreaterThan(0);
    expect(body.settings.rerank?.apply).toBe("live");
  });

  it("a saved choice applies to searches at once", async () => {
    fresh = true;
    const res = (await post("/admin/api/settings", { changes: [{ key: "MEMRAIN_RERANK", value: "1", expected_revision: null }] }))!;
    expect(res.status).toBe(200);
    expect(process.env.MEMRAIN_RERANK).toBe("1");
    expect((await (await get("/admin/api/rerank"))!.json() as { running: string }).running).toBe("haiku");
  });

  it("says a model sorts when the level in use brings it, without the switch", async () => {
    setEnv("MEMRAIN_SEARCH_MODE", "balanced");
    expect((await (await get("/admin/api/rerank"))!.json() as { running: string }).running).toBe("haiku");
    setEnv("MEMRAIN_RERANK", "0");
    expect((await (await get("/admin/api/rerank"))!.json() as { running: string }).running).toBe("off");
  });

  it("the test names the exact problem, and refuses an unknown choice", async () => {
    const denied = Object.assign(new Error("User is not authorized to perform: bedrock:Rerank"), { name: "AccessDeniedException", $metadata: { httpStatusCode: 403 } });
    const out = await probeRerank("bedrock", { bedrockClient: { send: async () => { throw denied; } } as never });
    expect(out).toMatchObject({ ok: false, region: "eu-central-1" });
    expect(out.ok ? "" : out.problem).toStartWith("No permission to call amazon.rerank-v1:0 in eu-central-1");
    const ok = await probeRerank("bedrock", { bedrockClient: { send: async () => ({ results: [{ index: 1, relevanceScore: 0.9 }] }) } as never });
    expect(ok.ok).toBe(true);
    expect(probeProblem(Object.assign(new Error("x"), { name: "TimeoutError" }), "m", "r")).toContain("No answer");
    resetRerankTestGap();
    expect((await post("/admin/api/rerank/test", { choice: "cohere" }))!.status).toBe(400);
  });
});

describe("live apply", () => {
  it("projects nothing while stored settings are turned off on this server", async () => {
    setEnv("MEMRAIN_NO_DB_CONFIG", "1");
    fresh = true;
    expect((await post("/admin/api/settings", { changes: [{ key: "MEMRAIN_RERANK", value: "1", expected_revision: null }] }))!.status).toBe(200);
    expect(process.env.MEMRAIN_RERANK).toBeUndefined();
  });

  it("runs the stored winner when a later save lands between a save's commit and its projection", async () => {
    const e = storage.engine();
    const key = "MEMRAIN_RERANK_PROVIDER";
    let once = true;
    __setAfterCommitForTests(async () => {
      if (!once) return;
      once = false;
      await writeSettings(e, [{ key, value: "bedrock" }], { via: "cli", who: "t" });
    });
    try {
      await writeSettings(e, [{ key, value: "haiku" }], { via: "cli", who: "t" });
    } finally {
      __setAfterCommitForTests(null);
    }
    const row = await e.query<{ value: string }>(`SELECT value FROM runtime_config WHERE key = $1`, [key]);
    expect(row.rows[0]!.value).toBe("bedrock");
    expect(process.env[key]).toBe("bedrock");
    await writeSettings(e, [{ key, value: null }], { via: "cli", who: "t" });
  });
});

describe("Bedrock batch lane", () => {
  it("says why it cannot send a batch: role, bucket and a run budget below the smallest batch", async () => {
    setEnv("MEMRAIN_FACTS_BACKFILL", "1");
    setEnv("MEMRAIN_FACTS_BACKFILL_BUDGET_USD", "0.5");
    const body = await (await get("/admin/api/batch-lane"))!.json() as { role: string; bucket: string; min_records: number; min_batch_usd: number; blockers: Array<{ code: string; text: string }> };
    expect(body).toMatchObject({ role: "unset", bucket: "unset", min_records: 100 });
    expect(body.min_batch_usd).toBeGreaterThan(0.5);
    expect(body.blockers.map((b) => b.code)).toEqual(["no_role_bucket", "cap_too_small"]);
    expect(body.blockers[1]!.text).toStartWith("One fact-extraction run may spend $0.50");
    // Every reason in the words the pages use.
    setEnv("MEMRAIN_CYCLE_MAX_USD_PER_DAY", "0.5");
    setEnv("MEMRAIN_DAILY_BUDGET_USD", "0.5");
    const texts = ((await (await get("/admin/api/batch-lane"))!.json()) as typeof body).blockers.map((b) => b.text).join(" ");
    for (const words of ["The regular upkeep may spend per day $0.50", "Memrain's daily limit is $0.50"]) expect(texts).toContain(words);
    expect(texts).not.toMatch(/brain\b|background cycle/i);
    expect(body).toMatchObject({ open_jobs: 0, waiting: { requests: 0, usd: 0 }, missing: [] });
  });

  // Value: protects=the owner can end the wait for a lost batch output, once; fails_when=the card does not name it, or
  // the button closes another batch.
  it("names a finished batch whose answers never came and sends its pages again when asked", async () => {
    const e = storage.engine();
    const id = (await e.query<{ id: string }>(
      `INSERT INTO llm_batch_jobs (phase, model, client_token, bucket, input_key, output_prefix, records, reserved_usd, status, provider_status, ended_at)
       VALUES ($1, 'm', 'lost', 'b', 'in', 'out/', 100, 0.5, 'submitted', 'Completed', now() - interval '25 hours') RETURNING id::text AS id`, [BACKFILL_SPEND_PATH])).rows[0]!.id;
    let file: () => Promise<string | null> = async () => { throw new Error("S3 get: AccessDenied"); };
    const batchTransport = { getObject: () => file(), deleteObject: async () => {} } as unknown as BatchTransport;
    const resend = (body: unknown) => {
      const url = new URL(`${ORIGIN}/admin/api/batch-lane/resend`);
      return handleAdminSearchLanes(new Request(url.href, { method: "POST", body: JSON.stringify(body) }), url, e, { batchTransport });
    };
    try {
      const card = async () => (await (await get("/admin/api/batch-lane"))!.json() as { missing: unknown[] }).missing;
      expect(await card()).toEqual([expect.objectContaining({ id, max_usd: 1 })]);
      expect((await post("/admin/api/batch-lane/resend", { id: "1; DROP" }))!.status).toBe(400);
      expect((await post("/admin/api/batch-lane/resend", { id: "999999" }))!.status).toBe(409);
      expect((await resend({ id }))!.status).toBe(503);
      expect(await card()).toHaveLength(1);
      file = async () => null;
      expect(await (await resend({ id }))!.json()).toEqual({ ok: true, collected: false });
      expect(await card()).toEqual([]);
      expect((await resend({ id }))!.status).toBe(409);
      await e.query(`UPDATE llm_batch_jobs SET status = 'submitted', ended_at = now() - interval '25 hours'`);
      file = async () => "";
      expect(await (await resend({ id }))!.json()).toEqual({ ok: true, collected: true });
      expect(await card()).toEqual([]);
    } finally {
      await e.query(`DELETE FROM llm_batch_jobs`);
      await e.query(`DELETE FROM mcp_spend_log`);
    }
  });
});

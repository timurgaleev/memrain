// The admin API behind the publications, search ranking and batch lane cards,
// as the UI checks need it (http/admin-works.ts, admin-search-lanes.ts). Every
// POST is kept for the checks.

const row = (over: Record<string, unknown>) => ({
  type: "string", default: null, domain: "other", class: "behaviour", scope: "global", apply: "live", risk: "low", paid: false,
  label: "A setting", doc: "A setting.", value: null, origin: "default", locked: false, dbValue: null, dbUpdatedAt: null, dbRevision: null,
  pendingRestart: false, ...over,
});

export const cards = {
  posts: [] as Array<{ path: string; body: Record<string, unknown> }>,
  feeds: [{ index: 0, label: "https://blog.example.com/feed?key=…", kind: "feed" }] as Array<{ index: number; label: string; kind: string }>,
  reset() {
    this.posts = [];
    this.feeds = [{ index: 0, label: "https://blog.example.com/feed?key=…", kind: "feed" }];
  },
};


export async function cardsRoute(request: Request): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!/^\/admin\/api\/(works|rerank|batch-lane)/.test(path)) return null;
  if (request.method === "POST") {
    const body = await request.json().catch(() => ({})) as Record<string, unknown>;
    cards.posts.push({ path, body });
    switch (path) {
      case "/admin/api/works/test":
        return Response.json(String(body.url).includes("nofeed")
          ? { ok: false, error: "It could not be read as a feed: not an RSS or Atom feed." }
          : { ok: true, label: "https://news.example.org/rss", title: "Field notes", works: 12, estimate_usd: 0.0004 });
      case "/admin/api/works/feeds":
        if ("add" in body) cards.feeds.push({ index: cards.feeds.length, label: "https://news.example.org/rss", kind: "feed" });
        else cards.feeds = cards.feeds.filter((f) => f.index !== body.remove).map((f, i) => ({ ...f, index: i }));
        return Response.json({ ok: true, applied: "live", feeds: cards.feeds });
      case "/admin/api/works/link":
        return String(body.url).includes("gone")
          ? Response.json({ error: "invalid", message: "The address answered HTTP 404." }, { status: 400 })
          : Response.json({ ok: true, status: "added", slug: "works/guest-post-0000000001", title: "Guest post" });
      case "/admin/api/works/refresh":
        if (body.all !== true) return Response.json({ ok: true, status: "updated", slug: body.slug, title: "An edited post" });
        return Response.json(body.confirm === true ? { ok: true, results: [], catalog: 12 } : { ok: false, pages: 3, estimate_usd: 0.0015 });
      case "/admin/api/works/sync":
        return Response.json({ ok: true, catalog: 14, results: cards.feeds.map((f) => ({ feed: f.label, ok: true, works: 7, written: 2, unchanged: 5, kept: 0 })) });
      case "/admin/api/batch-lane/resend":
        return Response.json({ ok: true, collected: false });
      case "/admin/api/rerank/test":
        return Response.json(body.choice === "bedrock"
          ? { ok: false, model: "amazon.rerank-v1:0", region: "eu-central-1", problem: "No permission to call amazon.rerank-v1:0 in eu-central-1. Allow this server's AWS role to use it there." }
          : { ok: true, model: "haiku", region: "eu-west-1", ms: 420 });
      default:
        return Response.json({ ok: true });
    }
  }
  if (path === "/admin/api/works/list") {
    const query = new URL(request.url).searchParams;
    const row = (n: number, more: object = {}) => ({
      slug: `works/post-${n}`, title: `Post ${n}`, published: "2026-10-04", kind: "Article", link: `https://blog.example.com/post-${n}`,
      feed: "Example blog", excerpt: false, edited: false, same_as: [], ...more,
    });
    const all = [
      row(1, { title: "An edited post", edited: true }),
      row(2, { title: "An older post", excerpt: true }),
      row(3, { same_as: [{ slug: "works/post-4", title: "Post 4" }] }),
      ...Array.from({ length: 57 }, (_, i) => row(i + 4)),
    ].filter((w) => w.title.toLowerCase().includes((query.get("q") ?? "").toLowerCase()) && (query.get("repeated") !== "1" || w.same_as.length > 0));
    const offset = Number(query.get("offset") ?? 0);
    return Response.json({ total: all.length, repeated: 1, works: all.slice(offset, offset + 50), next: offset + 50 < all.length ? offset + 50 : null });
  }
  if (path === "/admin/api/works") {
    return Response.json({
      setting: row({ key: "MEMRAIN_PUBLISHED_FEEDS", label: "Published feeds", origin: "db", dbRevision: 4, masked: true, value: cards.feeds.map((f) => f.label).join(" "), dbValue: cards.feeds.map((f) => f.label).join(" ") }),
      database: "ok", feeds: cards.feeds, max: 20, catalog: 12, excerpts: 3, last_run: { at: "2026-11-09T06:17:00Z", outcome: "ok" }, scheduler: true,
    });
  }
  if (path === "/admin/api/rerank") {
    return Response.json({
      settings: {
        rerank: row({ key: "MEMRAIN_RERANK", label: "Reranking", type: "flag", default: "off (=1 on)", risk: "step_up", paid: true }),
        provider: row({ key: "MEMRAIN_RERANK_PROVIDER", label: "Rerank provider", default: "haiku", risk: "step_up" }),
      },
      database: "ok", running: "off", cost_per_1000: { haiku: 3.6, bedrock: 1 },
      haiku: { model: "haiku", region: "eu-west-1" }, bedrock: { model: "amazon.rerank-v1:0", region: "eu-central-1" },
    });
  }
  if (path === "/admin/api/batch-lane") {
    return Response.json({
      settings: {
        MEMRAIN_BEDROCK_BATCH: row({ key: "MEMRAIN_BEDROCK_BATCH", label: "Bedrock batch", type: "flag", default: "off", apply: "restart", risk: "step_up", paid: true }),
        MEMRAIN_BEDROCK_BATCH_ROLE_ARN: row({ key: "MEMRAIN_BEDROCK_BATCH_ROLE_ARN", label: "Bedrock batch role ARN", apply: "restart", risk: "step_up" }),
        MEMRAIN_BEDROCK_BATCH_BUCKET: row({ key: "MEMRAIN_BEDROCK_BATCH_BUCKET", label: "Bedrock batch bucket", apply: "restart", risk: "step_up" }),
        MEMRAIN_BEDROCK_BATCH_PREFIX: row({ key: "MEMRAIN_BEDROCK_BATCH_PREFIX", label: "Bedrock batch prefix", default: "bedrock-batch/", apply: "restart", risk: "step_up" }),
        MEMRAIN_FACTS_BACKFILL_BUDGET_USD: row({ key: "MEMRAIN_FACTS_BACKFILL_BUDGET_USD", label: "Facts backfill budget (USD)", default: "1.0", apply: "restart", risk: "step_up" }),
      },
      database: "ok", requested: false, role: "unset", bucket: "unset", model: "sonnet", rate: 0.5, min_records: 100,
      min_batch_usd: 4.8, open_jobs: 0, waiting: { requests: 0, usd: 0 }, missing: [],
      blockers: [
        { code: "no_role_bucket", text: "The batch role and storage bucket are not set. Whoever runs the server creates them first; then enter both below." },
        { code: "cap_too_small", text: "One fact-extraction run may spend $1.00, but the smallest batch (100 requests) can set aside about $4.80 at once. Raise that limit to at least $4.80, more for text that is not in English, or the requests go the normal way at the full price." },
      ],
    });
  }
  return null;
}

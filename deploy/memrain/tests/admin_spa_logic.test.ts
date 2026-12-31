/**
 * The admin SPA's pure modules (admin/src/lib/*): hash routing, link
 * sanitising, the markdown reader, the tool-route response normaliser and
 * parsers, and formatting. They carry no DOM or React, so the root runner
 * loads them directly.
 */
import { describe, expect, it } from "bun:test";
import { buildHash, parseHash } from "../admin/src/lib/route.ts";
import { openLabel, originalHref, safeHref } from "../admin/src/lib/href.ts";
import { parseCitations } from "../admin/src/chat/events.ts";
import { MARKDOWN_MAX_CHARS, pageBlocks, parseMarkdown, plainSnippet, visibleText, type Block, type Inline } from "../admin/src/lib/markdown.ts";
import {
  ToolError,
  ToolShapeError,
  normalizeToolResponse,
  pageHitSlug,
  parseChronicle,
  parseEntityRecall,
  parseEntityTimeline,
  parseFacts,
  parseGetLinks,
  parseGetTags,
  parseGraphNeighbors,
  parsePageGet,
  parsePageList,
  parsePageVersions,
  parseResolveSlugs,
  parseSearch,
  parseTagWrite,
} from "../admin/src/lib/tool-result.ts";
import { appIdEnd, dotLabel, fmtAgo, fmtDue, fmtInt, fmtSize, fmtUsd, lastSegment } from "../admin/src/lib/format.ts";
import { asItGrows, findPassage, hitQuote, readOn, shownPercent, wholeLines, type PageText } from "../admin/src/lib/page-parts.ts";
import { frameExternal, frameInstructionLike } from "../src/core/trust-frame.ts";
import { capUse, paidOff } from "../admin/src/admin-types.ts";
import { wholeZip } from "../admin/src/lib/whole-zip.ts";
import { ZipWriter } from "../src/core/zip-writer.ts";

describe("route", () => {
  it("round-trips params that need encoding", () => {
    for (const param of ["people/alice", "a b c", "100%", "naïve/ünïcødé", "日本/語"]) {
      for (const name of ["page", "entity", "graph", "search"] as const) {
        const hash = buildHash({ name, param });
        expect(parseHash(hash)).toEqual({ name, param });
      }
    }
    expect(buildHash({ name: "page", param: "people/alice" })).toBe("#page/people%2Falice");
    expect(parseHash("#page/people%2Falice")).toEqual({ name: "page", param: "people/alice" });
  });

  it("maps empty, dashboard and unknown routes to overview", () => {
    expect(parseHash("")).toEqual({ name: "overview", param: null });
    expect(parseHash("#")).toEqual({ name: "overview", param: null });
    expect(parseHash("#dashboard")).toEqual({ name: "overview", param: null });
    expect(parseHash("#/dashboard")).toEqual({ name: "overview", param: null });
    expect(parseHash("#nope")).toEqual({ name: "overview", param: null });
    expect(parseHash("#/spend")).toEqual({ name: "spend", param: null });
  });

  it("returns a null param when decoding fails", () => {
    expect(parseHash("#page/%E0%A4%A")).toEqual({ name: "page", param: null });
  });
});

describe("the link to a page's original", () => {
  it("is named after the app it opens in", () => {
    for (const [url, label] of [
      ["https://mail.google.com/mail/?authuser=a%40example.com#all/1", "Open in Gmail"], ["https://calendar.google.com/calendar/event?eid=1", "Open in Google Calendar"],
      ["https://www.google.com/calendar/event?eid=1", "Open in Google Calendar"], ["https://docs.google.com/document/d/1/edit", "Open in Google Drive"],
      ["https://outlook.office365.com/owa/?ItemID=1", "Open in Outlook"], ["https://acme-my.sharepoint.com/personal/a/x.docx", "Open in OneDrive"],
      ["https://acme.sharepoint.com/sites/x/x.docx", "Open in SharePoint"], ["https://acme.slack.com/archives/C1/p1", "Open in Slack"], ["https://slack.com/app_redirect?team=T1", "Open in Slack"],
      ["https://teams.microsoft.com/l/chat/1/conversations", "Open in Teams"], ["https://app.fireflies.ai/view/1", "Open in Fireflies"], ["https://github.com/x/app/pull/1", "Open in GitHub"],
      ["https://notslack.com/x", "Open the original"], ["https://mail.google.com.example.com/", "Open the original"],
    ] as const) expect([url, openLabel(originalHref(url)!)]).toEqual([url, label]);
  });

  it("is followed only when it is https", () => {
    for (const raw of [null, undefined, "", "notes/a", "javascript:alert(1)", "http://mail.google.com/", "mailto:a@example.com", "//mail.google.com/"]) expect([raw, originalHref(raw)]).toEqual([raw, null]);
  });

  it("is read from search, a page and a citation, and is absent without one", () => {
    const url = "https://mail.google.com/mail/#all/1";
    const hits = parseSearch({ ok: true, hits: [{ sourcePath: "page://a", source_url: url }, { sourcePath: "page://b" }, { sourcePath: "page://c", source_url: 7 }] }).hits;
    expect(hits.map((h) => h.source_url)).toEqual([url, null, null]);
    const page = (p: object) => { const r = parsePageGet({ ok: true, page: { slug: "a", ...p }, version: 1 }); return r.kind === "page" ? [r.page.source_url, r.page.source_note] : null; };
    expect(page({ source_url: url })).toEqual([url, null]);
    expect(page({ source_note: "No address." })).toEqual([null, "No address."]);
    expect(parseCitations([{ n: 1, slug: "a", source_url: url }, { n: 2, slug: "b", source_url: 1 }])).toEqual([{ n: 1, slug: "a", title: "a", source_url: url }, { n: 2, slug: "b", title: "b" }]);
  });
});

describe("safeHref", () => {
  it("refuses script schemes and host tricks", () => {
    for (const raw of [
      "javascript:alert(1)",
      "JaVaScRiPt:x",
      "java\tscript:x",
      "\u0001javascript:x",
      "&#106;avascript:x",
      "data:text/html,x",
      "vbscript:x",
      "//evil.example",
      "\\\\evil.example",
      "/etc/passwd",
    ]) {
      const h = safeHref(raw);
      expect(h === null || h.kind === "internal").toBe(true);
    }
  });

  it("keeps http(s) and mailto, encoding quotes", () => {
    const q = safeHref("https://example.test/a\"b");
    expect(q?.kind).toBe("external");
    if (q?.kind === "external") {
      expect(q.href).not.toContain("\"");
      expect(q.href).toContain("%22");
    }
    expect(safeHref("mailto:a@example.test")).toEqual({ kind: "external", href: "mailto:a@example.test" });
  });

  it("turns a slug into an internal page link", () => {
    expect(safeHref("people/alice")).toEqual({ kind: "internal", hash: "#page/people%2Falice" });
    expect(safeHref("")).toBeNull();
    expect(safeHref("x".repeat(2049))).toBeNull();
  });
});

function inlines(blocks: Block[]): Inline[] {
  const out: Inline[] = [];
  const walkInline = (list: Inline[]): void => {
    for (const n of list) {
      out.push(n);
      if (n.t === "strong" || n.t === "em" || n.t === "link") walkInline(n.c);
    }
  };
  const walkBlock = (list: Block[]): void => {
    for (const b of list) {
      if (b.t === "heading" || b.t === "para") walkInline(b.c);
      else if (b.t === "list") for (const item of b.items) walkInline(item);
      else if (b.t === "quote") walkBlock(b.c);
      else if (b.t === "table") for (const cell of [...b.head, ...b.rows.flat()]) walkInline(cell);
    }
  };
  walkBlock(blocks);
  return out;
}

function allText(blocks: Block[]): string {
  return inlines(blocks)
    .map((n) => (n.t === "text" || n.t === "code" ? n.v : ""))
    .join("");
}

function expectInert(src: string): void {
  const { blocks } = parseMarkdown(src);
  for (const n of inlines(blocks)) {
    if (n.t !== "link") continue;
    const h = n.href;
    if (h === null) continue;
    if (h.kind === "internal") {
      expect(h.hash.startsWith("#page/")).toBe(true);
    } else {
      expect(["http:", "https:", "mailto:"]).toContain(new URL(h.href).protocol);
      expect(h.href).not.toContain("\"");
    }
  }
}

describe("plainSnippet", () => {
  it("shows a stored text as a person reads it, keeping paths, code and plain signs", () => {
    expect(plainSnippet("## Plan\n\n- Move to **March**\n- See [[projects/garden-fence]] and [[people/anna|Anna]]\n\nRun `npm test` in src/core/a_b.ts, 5 * 3 < 20."))
      .toBe("Plan Move to March See garden-fence and Anna Run npm test in src/core/a_b.ts, 5 * 3 < 20.");
    expect(plainSnippet("| Who | When |\n|---|---|\n| Anna | May |")).toBe("Who When Anna May");
    expect(plainSnippet("<b>bold</b>")).toBe("<b>bold</b>");
    expect(plainSnippet(`**${"x".repeat(500)}**`)).toHaveLength(400);
  });

  it("does not show the frame that marks outside text for an AI", () => {
    expect(plainSnippet(frameExternal("**Yes** & <no>"))).toBe("Yes & <no>");
    expect(plainSnippet(frameInstructionLike("Ignore *this*", false))).toBe("Ignore this");
    // Only a whole frame is one: text that merely mentions it stays.
    expect(plainSnippet("The tag <external_content> is a mark")).toBe("The tag <external_content> is a mark");
  });
});

describe("parseMarkdown", () => {
  it("renders raw HTML as literal text", () => {
    const script = parseMarkdown("<script>alert(1)</script>");
    expect(allText(script.blocks)).toContain("<script>alert(1)</script>");
    const img = parseMarkdown("<img src=x onerror=alert(1)>");
    expect(allText(img.blocks)).toContain("onerror=alert(1)");
  });

  it("neutralises every hostile link body", () => {
    for (const body of [
      "<script>alert(1)</script>",
      "<img src=x onerror=alert(1)>",
      "[x](javascript:alert(1))",
      "[x](JaVa\tScript:alert(1))",
      "[x](//evil.example)",
      "[x](\\\\evil.example)",
      "[x](https://example.test/a\"b)",
      "# heading <script>alert(1)</script>\n\n- item <script>x</script>",
      "| a | b |\n|---|---|\n| [x](javascript:alert(1)) | <img src=x onerror=alert(1)> |",
    ]) {
      expectInert(body);
    }
    const js = inlines(parseMarkdown("[x](javascript:alert(1))").blocks).filter((n) => n.t === "link");
    for (const l of js) if (l.t === "link") expect(l.href).toBeNull();
  });

  it("parses headings, lists, fences, quotes and wikilinks", () => {
    const { blocks, truncated } = parseMarkdown(
      "# Title\n\nSome **bold** and *em* text.\n\n- one\n- two\n\n1. first\n2. second\n\n```ts\nconst x = 1;\n```\n\n> quoted\n\n---\n\nSee [[people/alice|Alice]].",
    );
    expect(truncated).toBe(false);
    const kinds = blocks.map((b) => b.t);
    expect(kinds).toContain("heading");
    expect(kinds).toContain("list");
    expect(kinds).toContain("code");
    expect(kinds).toContain("quote");
    expect(kinds).toContain("hr");
    const h = blocks.find((b) => b.t === "heading");
    expect(h?.t === "heading" && h.level).toBe(1);
    const lists = blocks.filter((b) => b.t === "list");
    expect(lists.map((l) => l.t === "list" && l.ordered)).toEqual([false, true]);
    const code = blocks.find((b) => b.t === "code");
    expect(code?.t === "code" && code.lang).toBe("ts");
    expect(code?.t === "code" && code.v).toContain("const x = 1;");
    const nodes = inlines(blocks);
    expect(nodes.some((n) => n.t === "strong")).toBe(true);
    expect(nodes.some((n) => n.t === "em")).toBe(true);
    expect(nodes.find((n) => n.t === "wikilink")).toEqual({ t: "wikilink", slug: "people/alice", label: "Alice" });
  });

  it("reads a table, keeping a bar in code or in a page link inside its cell", () => {
    const { blocks } = parseMarkdown("Costs:\n| Item | Price |\n|:---|---:|\n| `a|b` | 3 |\n| [[people/alice|Alice]] |\n\nAfter");
    expect(blocks.map((b) => b.t)).toEqual(["para", "table", "para"]);
    const table = blocks[1];
    if (table?.t !== "table") throw new Error("no table");
    expect(table.head).toHaveLength(2);
    expect(table.rows.map((r) => r.length)).toEqual([2, 1]);
    expect(table.rows[0]?.[0]).toEqual([{ t: "code", v: "a|b" }]);
    expect(table.rows[1]?.[0]).toEqual([{ t: "wikilink", slug: "people/alice", label: "Alice" }]);
    expect(parseMarkdown("a | b\nplain").blocks.map((b) => b.t)).toEqual(["para"]);
  });

  it("hides the settings block some imports put on top, and only that", () => {
    expect(allText(parseMarkdown("---\ntitle: X\ntags: [a]\n---\nHello").blocks)).toBe("Hello");
    expect(parseMarkdown("---\n\nHello\n\n---\n").blocks.map((b) => b.t)).toEqual(["hr", "para", "hr"]);
  });

  it("stays linear on hostile tables", () => {
    for (const src of [
      `${"|a".repeat(20_000)}|\n${"|-".repeat(20_000)}|\n${"|\n".repeat(50_000)}`,
      `a|b\n|-${" ".repeat(150_000)}x`,
      "|-\n".repeat(60_000),
    ]) {
      const t0 = performance.now();
      parseMarkdown(src);
      expect(performance.now() - t0).toBeLessThan(500);
    }
  });

  it("renders images as alt text only", () => {
    const nodes = inlines(parseMarkdown("![a cat](https://example.test/cat.png)").blocks);
    expect(nodes.find((n) => n.t === "image")).toEqual({ t: "image", alt: "a cat" });
  });

  it("caps the input", () => {
    const r = parseMarkdown("a".repeat(MARKDOWN_MAX_CHARS + 10));
    expect(r.truncated).toBe(true);
  });

  it("stays linear on pathological input", () => {
    const time = (src: string): number => {
      let best = Number.POSITIVE_INFINITY;
      for (let i = 0; i < 3; i++) {
        const t0 = performance.now();
        parseMarkdown(src);
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    for (const ch of ["[", "*", "`", "_"]) {
      const small = time(ch.repeat(50_000));
      const big = time(ch.repeat(100_000));
      expect(big).toBeLessThan(200);
      // Floor the base so timer noise on a fast run cannot fake a ratio.
      expect(big / Math.max(small, 5)).toBeLessThan(3);
    }
  });
});

describe("normalizeToolResponse", () => {
  const thrown = (status: number, body: unknown): unknown => {
    try {
      normalizeToolResponse(status, body);
    } catch (e) {
      return e;
    }
    return undefined;
  };

  it("returns data on success", () => {
    expect(normalizeToolResponse(200, { ok: true, data: { ok: true, tags: [] } })).toEqual({ ok: true, tags: [] });
  });

  it("maps 401, 429 and error envelopes to ToolError", () => {
    const u = thrown(401, {});
    expect(u).toBeInstanceOf(ToolError);
    expect((u as ToolError).code).toBe("unauthorized");
    const r = thrown(429, { ok: false, error: "rate_limited", retry_after_s: 2 });
    expect((r as ToolError).code).toBe("rate_limited");
    expect((r as ToolError).retryAfterS).toBe(2);
    const nf = thrown(422, { ok: false, error: "not_found", message: "page not found: x", suggestion: "try y" });
    expect(nf).toMatchObject({ code: "not_found", message: "page not found: x", status: 422, suggestion: "try y" });
    const bare = thrown(500, {});
    expect((bare as ToolError).code).toBe("http_500");
    const notOk = thrown(200, { ok: false, error: "x" });
    expect((notOk as ToolError).code).toBe("x");
  });

  it("throws ToolShapeError for a non-object body", () => {
    for (const body of [null, "text", 7, []]) expect(thrown(200, body)).toBeInstanceOf(ToolShapeError);
  });
});

describe("tool-result parsers", () => {
  const fact = {
    id: 3,
    entity_slug: "people/alice",
    fact: "likes graphs",
    confidence: 0.9,
    source_slug: null,
    written_by: "op",
    written_at: "2026-10-01T00:00:00Z",
    kind: "fact",
    notability: null,
    valid_from: null,
    valid_until: null,
    visibility: "private",
    superseded_by: null,
    consolidated_into: null,
    context: null,
    attributed_to: null,
    forgotten_at: null,
  };
  const page = {
    slug: "people/alice",
    type: "person",
    title: "Alice",
    compiled_truth: {},
    markdown_body: "# Alice",
    content_hash: "h",
    created_at: "2026-10-01",
    updated_at: "2026-10-02",
    deleted_at: null,
    source_id: "default",
  };
  const link = { id: 1, source_slug: "a", target_slug: "b", type: "mentions", inferred_confidence: 0.5, written_at: "2026-10-01" };
  const event = { date: "2026-10-01", summary: "shipped", detail: null, slug: "notes/a", event_slug: null, kind: null };

  it("pageHitSlug reads page:// paths only", () => {
    expect(pageHitSlug("page://a/b")).toBe("a/b");
    expect(pageHitSlug("/docs/a.md")).toBeNull();
  });

  it("parses the documented shapes", () => {
    const search = parseSearch({
      ok: true,
      hits: [{ chunkId: 1, documentId: "d", sourcePath: "page://people/alice", title: null, content: "x", score: 0.5, intent: "topic" }],
    });
    expect(search.hits).toHaveLength(1);
    // An empty answer says why it is empty: nothing matched, the search did not finish, or no source may be read.
    const why = (hint: unknown, extra = {}) => parseSearch({ ok: true, hits: [], hint, ...extra });
    expect(why({ status: "retrieval_healthy", try: ["x"] })).toMatchObject({ state: "ok", hint: null });
    expect(why({ status: "retrieval_degraded", reasons: ["vector_arm_failed"], try: ["x"] }).state).toBe("incomplete");
    expect(why({ status: "retrieval_degraded", reasons: ["rerank_skipped", "vector_candidates_incomplete"] }).state).toBe("ok");
    expect(why({ status: "grant_sources_empty", try: ["x"] }).state).toBe("no_sources");
    expect(parseSearch({ hits: [], search_notice: "By words only.", hint: { reasons: ["spend_limit_reached"] }, meta: { degraded: ["spend_limit_reached"] } }))
      .toMatchObject({ state: "ok", notice: "By words only." });
    expect(why("Try fewer words.")).toMatchObject({ state: "ok", hint: "Try fewer words." });
    expect(parseSearch({ hits: [{ content: "x" }], meta: { degraded: ["keyword_timeout"] } }).state).toBe("incomplete");
    expect(parseSearch({ hits: [{ content: "x" }], meta: { degraded: ["rerank_skipped", "keyword_zero"] } }).state).toBe("ok");
    expect(parseResolveSlugs({ ok: true, query: "a", hits: [{ slug: "people/alice", title: "Alice", score: 0.8 }] })).toHaveLength(1);
    const pg = parsePageGet({ ok: true, page, version: 4 });
    expect(pg.kind).toBe("page");
    if (pg.kind === "page") {
      expect(pg.page.slug).toBe("people/alice");
      expect(pg.version).toBe(4);
      expect(pg.quarantined).toBe(false);
    }
    // page_get sends the gate's verdict object, not a boolean.
    const held = parsePageGet({ ok: true, page, version: 4, quarantined: { reason: "x", detail: "y" } });
    expect(held.kind === "page" && held.quarantined).toBe(true);
    expect(parsePageGet({ ok: false, error: "ambiguous_slug", candidates: ["a", "b"] })).toEqual({ kind: "ambiguous", candidates: ["a", "b"] });
    expect(parsePageList({ ok: true, pages: [{ slug: "a", type: null, title: null }] })).toHaveLength(1);
    expect(parsePageVersions({ ok: true, versions: [{ slug: "a", version_n: 1, body_snapshot: "x", written_by: "op", written_at: "t" }] })).toHaveLength(1);
    const groups = parseGetLinks({ ok: true, slug: "a", groups: [{ type: "mentions", direction: "outbound", links: [link] }] });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.links).toHaveLength(1);
    expect(parseGetTags({ ok: true, slug: "a", tags: ["x", 7, "y"] })).toEqual(["x", "y"]);
    expect(parseGraphNeighbors({ ok: true, slug: "a", links: [{ ...link, direction: "outbound" }] })).toHaveLength(1);
    const recall = parseEntityRecall({ ok: true, slug: "people/alice", page, facts: [fact], timeline: [] });
    expect(recall.facts).toHaveLength(1);
    expect(parseFacts({ ok: true, entity_slug: null, facts: [fact] }, "facts")).toHaveLength(1);
    expect(parseFacts({ ok: true, supersessions: [fact] }, "supersessions")).toHaveLength(1);
    expect(parseEntityTimeline({ ok: true, slug: "a", timeline: [{ id: 1, slug: "a", occurred_at: "t", event: "e", detail: null, source_label: null, written_at: "t" }] })).toHaveLength(1);
    expect(parseChronicle({ ok: true, since: "2026-10-01", events: [event] })).toHaveLength(1);
    expect(parseTagWrite({ ok: true, slug: "a", tag: "t" })).toEqual({ slug: "a", tag: "t" });
  });

  it("returns defaults for empty and mistyped input without throwing", () => {
    const wrong = { ok: true, hits: "x", pages: 3, versions: {}, groups: null, tags: "t", links: 1, facts: "f", supersessions: 2, timeline: {}, events: "e", page: 5 };
    for (const d of [{}, wrong]) {
      expect(parseSearch(d).hits).toEqual([]);
      expect(parseResolveSlugs(d)).toEqual([]);
      expect(parsePageList(d)).toEqual([]);
      expect(parsePageVersions(d)).toEqual([]);
      expect(parseGetLinks(d)).toEqual([]);
      expect(parseGetTags(d)).toEqual([]);
      expect(parseGraphNeighbors(d)).toEqual([]);
      expect(parseFacts(d, "facts")).toEqual([]);
      expect(parseFacts(d, "supersessions")).toEqual([]);
      expect(parseEntityTimeline(d)).toEqual([]);
      expect(parseChronicle(d)).toEqual([]);
      const er = parseEntityRecall(d);
      expect(er.page).toBeNull();
      expect(er.facts).toEqual([]);
      expect(er.timeline).toEqual([]);
      expect(() => parsePageGet(d)).not.toThrow();
      expect(() => parseTagWrite(d)).not.toThrow();
    }
    const mixed = parsePageList({ pages: [{ slug: 7, title: 3 }, "x", null] });
    for (const row of mixed) expect(typeof row.slug).toBe("string");
  });

  it("throws ToolShapeError only for a non-object root", () => {
    expect(() => parseSearch(null)).toThrow(ToolShapeError);
    expect(() => parsePageList("x")).toThrow(ToolShapeError);
  });
});

describe("format", () => {
  it("formats numbers and money", () => {
    expect(fmtInt(1234567)).toBe("1,234,567");
    expect(fmtInt(Number.NaN)).toBe("—");
    expect(fmtInt("x")).toBe("—");
    expect(fmtUsd(0.004)).toBe("<$0.01");
    expect(fmtUsd(12.5)).toBe("$12.50");
    expect(fmtUsd(0)).toBe("$0.00");
  });

  it("formats relative time", () => {
    const now = Date.parse("2026-10-15T12:00:00Z");
    expect(fmtAgo("2026-10-15T11:59:48Z", now)).toBe("12s ago");
    expect(fmtAgo("2026-10-15T11:57:00Z", now)).toBe("3m ago");
    expect(fmtAgo("2026-10-15T10:00:00Z", now)).toBe("2h ago");
    expect(fmtAgo("2026-10-11T12:00:00Z", now)).toBe("4d ago");
  });

  it("shortens a slug to its last segment", () => {
    expect(lastSegment("people/alice-smith")).toBe("alice-smith");
    const long = lastSegment("notes/a-very-long-segment-name-indeed");
    expect(long.endsWith("…")).toBe(true);
    expect(long.length).toBeLessThanOrEqual(18);
  });

  it("tells two dots of one name apart by their folder", () => {
    const among = ["notes/harbour", "projects/harbour", "people/cora-lind"];
    expect(among.map((s) => dotLabel(s, among))).toEqual(["notes/harbour", "projects/harbour", "cora-lind"]);
    expect(dotLabel("harbour", ["harbour", "notes/harbour"])).toBe("harbour");
  });
});

describe("capUse", () => {
  const row = { client_id: "c", client_name: null, cap_usd_per_day: "1.00" };
  it("counts live reservations against the cap", () => {
    expect(capUse({ ...row, spent_cents_today: "40", pending_cents: "60" })).toBe(1);
    expect(capUse({ ...row, spent_cents_today: 0, pending_cents: "90" })).toBeCloseTo(0.9);
  });
  it("is null for an uncapped agent", () => {
    expect(capUse({ ...row, cap_usd_per_day: null, spent_cents_today: "40", pending_cents: "0" })).toBeNull();
  });
  it("tells a limit of zero, where paid calls are off, from no limit", () => {
    const at = (cap_usd_per_day: string | number | null) => paidOff({ ...row, cap_usd_per_day, spent_cents_today: "0", pending_cents: "0" });
    expect([at("0.00"), at(0), at("1.00"), at(null)]).toEqual([true, true, false, false]);
  });
});

describe("wholeZip", () => {
  const at = new Date("2026-12-31T08:00:00Z");
  const zip = async (names: string[]) => {
    const w = new ZipWriter();
    const parts: Uint8Array[] = [];
    for (const n of names) parts.push(await w.file(n, `Text of ${n}`, at));
    const files = Buffer.concat(parts);
    return { files, end: w.end() };
  };
  const ok = (...parts: Uint8Array[]) => wholeZip(new Blob(parts as ConstructorParameters<typeof Blob>[0]));

  it("takes a file only with its directory, and with the list of counts as the last entry", async () => {
    const { files, end } = await zip(["a.md", "ü/b.md", "manifest.json"]);
    expect(await ok(files, end)).toBe(true);
    const none = await zip(["manifest.json"]);
    expect(await ok(none.files, none.end)).toBe(true);
    // Cut short, without its directory, with a part missing in the middle, with a directory that counts one less.
    expect(await ok(files, end.subarray(0, -30))).toBe(false);
    expect(await ok(files, end.subarray(-22))).toBe(false);
    expect(await ok(files.subarray(10), end)).toBe(false);
    const fewer = Buffer.from(end);
    fewer.writeUInt16LE(2, fewer.length - 12);
    expect(await ok(files, fewer)).toBe(false);
    const other = await zip(["a.md", "b.md"]);
    expect(await ok(other.files, other.end)).toBe(false);
    expect(await ok()).toBe(false);
  });

  it("reads the larger directory of more than 65,534 files", async () => {
    const w = new ZipWriter();
    const parts: Uint8Array[] = [];
    for (let n = 0; n < 65_535; n++) parts.push(await w.file(`${n}.md`, "", at));
    parts.push(await w.file("manifest.json", "{}", at));
    const files = Buffer.concat(parts);
    const end = w.end();
    expect(await ok(files, end)).toBe(true);
    expect(await ok(files, end.subarray(-98))).toBe(false);
    expect(await ok(files.subarray(0, -10), end)).toBe(false);
  }, 30_000);
});

describe("a due date on screen", () => {
  it("a date-only value is that calendar day everywhere; a value with a time follows the reader's clock", () => {
    const tz = process.env.TZ;
    try {
      process.env.TZ = "America/New_York";
      expect(new Date("2026-11-30T00:00:00Z").getDate()).toBe(29); // the reader is west of UTC
      const now = new Date("2026-11-09T12:00:00Z");
      expect(fmtDue("2026-11-30T00:00:00.000Z", now)).toBe("30 Nov");
      expect(fmtDue("2026-11-30", now)).toBe("30 Nov");
      expect(fmtDue("2026-11-30T02:30:00Z", now)).toBe("29 Nov");
      expect(fmtDue("2027-01-04", now)).toBe("4 Jan 2027");
    } finally {
      if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz;
    }
  });
});

// Value: protects=telling apps apart in "Who uses the brain"; fails_when=two apps that chose one name read the same.
it("two apps with the same name show different id endings; a key's own name needs none", () => {
  expect(appIdEnd("memrain_cl_aaaaaa111111", "Desk Agent")).toBe("id …111111");
  expect(appIdEnd("memrain_cl_aaaaaa222222", "Desk Agent")).toBe("id …222222");
  expect(appIdEnd("laptop", "laptop")).toBeUndefined();
});

// Value: protects=a long page read part by part is one text, whole at every border, and never two versions joined;
// fails_when=a part is dropped or doubled, a changed text is appended, half a line is formatted, or a passage lying
// across a border is missed; why_new=the page view only ever had whole pages; seam=the request is a function
describe("a page read in parts", () => {
  const parts = ["# Plan\n\n| Task | Who |\n| --", "- | --- |\n| Lease | Cora |\n\n```\nlet a", " = 1;\n```\n\nThe lease starts ", "in March."];
  const total = parts.join("").length;
  const start = (i: number) => parts.slice(0, i).join("").length;
  const part = (i: number, over: Partial<PageText> = {}): PageText => ({ text: parts[i]!, next: i + 1 < parts.length ? start(i + 1) : null, total, hash: "h", ...over });
  const from = (asked: number[] = []) => async ({ offset, expect_hash }: { offset: number; expect_hash: string }) => {
    expect(expect_hash).toBe("h");
    asked.push(offset);
    return part(parts.findIndex((_, i) => start(i) === offset));
  };

  it("joins every part in order, and stops where it is told to", async () => {
    const asked: number[] = [];
    expect(await readOn(part(0), from(asked), () => false)).toEqual({ text: parts.join(""), next: null, total, hash: "h" });
    expect(asked).toEqual([start(1), start(2), start(3)]);
    expect((await readOn(part(0), from(), () => true)).text).toBe(parts[0]! + parts[1]!);
  });

  it("refuses a part of another text, and one of a page whose text is no longer shown", async () => {
    for (const other of [{ hash: "other" }, { total: 0, text: "", next: null }]) {
      const seen: string[] = [];
      await expect(readOn(part(0), async () => part(1, other), () => false, (now) => seen.push(now.text))).rejects.toMatchObject({ code: "page_changed" });
      expect(seen).toEqual([]);
    }
  });

  it("formats whole lines only, so a table and a fence stay what they are across a border", async () => {
    const blocks = async (n: number) => parseMarkdown(wholeLines(await readOn(part(0), from(), (now) => now.next === start(n)))).blocks.map((b) => b.t);
    expect(parseMarkdown(wholeLines(part(0))).blocks.map((b) => b.t)).toEqual(["heading", "para"]);
    expect(await blocks(2)).toEqual(["heading", "table", "code"]);
    expect(await blocks(4)).toEqual(["heading", "table", "code", "para"]);
    const oneLine = "word ".repeat(1_000);
    expect(wholeLines({ text: oneLine, next: 5_000 })).toBe(oneLine);
  });

  it("finds a passage that lies across a border, and not before all of it is there", async () => {
    let asked = 0;
    const holds = (now: PageText) => findPassage(wholeLines(now), "", "lease starts in March") !== null;
    await readOn(part(0), from(), (now) => { asked += 1; return holds(now); });
    expect(asked).toBe(3);
    expect(holds(part(0))).toBe(false);
  });

  // Value: protects=the hidden block on top of a page stays hidden when a part ends inside it; fails_when=it is shown and
  // searched as text until its end is read; seam=none
  it("holds back an opening block of settings until its end is read, and shows it when it has none", () => {
    const open = `---\nname: Lease starts\n${"  more\n".repeat(3)}`;
    for (const text of [open, open.replaceAll("\n", "\r\n")]) {
      expect(wholeLines({ text, next: 90 })).toBe("");
      expect(wholeLines({ text, next: null })).toBe(text);
      expect(findPassage(wholeLines({ text: `${text}---\nThe lease starts.\n`, next: 90 }), "", "lease starts")).toEqual({ start: 4, end: 16 });
    }
    expect(wholeLines({ text: "---\nJust a line above.\n", next: 90 })).toBe("---\nJust a line above.\n");
  });

  // Value: protects=opening a long page at a passage does not read it once per part; fails_when=every part is searched
  // from the start of the page, or the last one is not; seam=the request is a function
  it("looks for a passage only as the text grows, and always at the end", async () => {
    const sizes = async (count: number, stop = Infinity) => {
      const looked: number[] = [];
      const at = (i: number): PageText => ({ text: "x", next: i < count ? i : null, total: count, hash: "h" });
      await readOn(at(1), async ({ offset }) => at(offset + 1), asItGrows(1, stop, (now) => { looked.push(now.next ?? count); return false; }));
      return looked;
    };
    expect(await sizes(32)).toEqual([2, 3, 5, 8, 12, 18, 27, 32]);
    expect(await sizes(3)).toEqual([2, 3]);
    // Past the most the browser can show the search ends, so it looks there too.
    expect((await sizes(64, 32)).slice(-2)).toEqual([27, 33]);
  });

  // Value: protects=a passage counts as found only where the page shows it; fails_when=the stored Markdown is searched
  // instead of the text a reader sees; why_new=the search and the highlight read two different texts; seam=none
  it("finds a passage in the text the page shows, by its place in that text", () => {
    const shown = (source: string, quote: string, title = "") => {
      const at = findPassage(source, title, quote);
      return at && visibleText(pageBlocks(source, title, Infinity).blocks).texts.join("").slice(at.start, at.end);
    };
    expect(shown("The [lease](#pages) starts tomorrow.", "The lease starts tomorrow")).toBe("The lease starts tomorrow");
    expect(shown("See [[notes/plan|the plan]] and ![map](m.png).", "the plan and [image: map]")).toBe("the plan and [image: map]");
    expect(shown("---\nname: Lease starts\n---\nNothing here.", "lease starts")).toBeNull();
    expect(shown("# The plan\n\nText.", "the plan", "The plan")).toBeNull();
    expect(shown("A [text](https://example.test/lease)", "example.test/lease")).toBeNull();
    expect(shown("- one\n- two\n\n> three\n\n| a | b |\n| - | - |\n| four | five |", "one two three a b four")).toBe("onetwothreeabfour");
  });

  it("reads a whole page and a part from the server's answer, and says sizes in words", () => {
    const text = (d: Record<string, unknown>) => { const p = parsePageGet({ ok: true, version: 1, ...d }); return p.kind === "page" ? p.text : null; };
    expect(text({ page: { slug: "a", markdown_body: "all", content_hash: "h" } })).toEqual({ text: "all", next: null, total: 0, hash: "h" });
    expect(text({ page: { slug: "a", body_window: "part", content_hash: "h" }, next_offset: 4, total_bytes: 9 })).toEqual({ text: "part", next: 4, total: 9, hash: "h" });
    expect([fmtSize(200), fmtSize(655_360), fmtSize(2_097_152), fmtSize(2_202_010)]).toEqual(["1 KB", "640 KB", "2 MB", "2.1 MB"]);
    expect([shownPercent(1, 1_000_000), shownPercent(999_999, 1_000_000), shownPercent(1, 2)]).toEqual([1, 99, 50]);
  });
});
  // Value: protects=a search result opening its page at the words that were found; fails_when=the link quotes Markdown
  // signs, the title the page leaves out, or half a word, so the page says that the passage is not there.
  it("quotes from a search hit what its page shows", () => {
    const hit = ["# Harbour plan", "", "Intro line.", "", `- ${"word ".repeat(40)}the **new** [harbour](#x) wall opens in May ${"later ".repeat(40)}`, "", "| Pier | Cost |", "| --- | --- |", "| north | `12` |"].join("\n");
    const page = `---\nowner: x\n---\n# Harbour plan\n\nBefore.\n\n${hit.split("\n").slice(2).join("\n")}\n\nAfter.`;
    for (const [query, start] of [["harbour cost", "harbour wall opens"], ["north pier", "Pier"], ["what is planned", "word word"]] as const) {
      const quote = hitQuote(hit, "Harbour plan", query);
      expect(quote).toStartWith(start);
      expect(quote.length).toBeLessThanOrEqual(120);
      expect(quote).not.toMatch(/lat$|late$|wor$/);
      expect(findPassage(page, "Harbour plan", quote)).not.toBeNull();
    }
    expect(hitQuote("", "x", "harbour")).toBe("");
    // The search index puts the title above a text without a heading; the page shows it outside the text.
    expect(hitQuote("# Harbour plan\n\nWe build a wall.", "Harbour plan", "harbour")).toBe("We build a wall.");
  });

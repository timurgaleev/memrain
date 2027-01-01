/**
 * Content-sanity gate — the marker WRITER. Verifies the deterministic assessor
 * (junk / oversize / markup / clean) and the frontmatter stamper that stamps
 * the SAME quarantine / content_flag / embed_skip markers the read side honors,
 * then an end-to-end pass through the indexer chokepoint.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assessContentSanity,
  stampSanityMarkers,
  resolveOperatorLiterals,
  resolveDisabledPatterns,
  describeQuarantineTrip,
  ContentSanityBlockError,
  DEFAULT_BYTES_BLOCK,
} from "../src/core/content-sanity.ts";
import {
  isQuarantined,
  isContentFlagged,
  isNewQuarantineVerdict,
  auditQuarantine,
} from "../src/core/quarantine.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { isEmbedSkipped } from "../src/core/embed-skip.ts";
import { indexDocument } from "../src/core/indexer.ts";
import { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";

const embedFn = (t: string) => Promise.resolve(deterministicEmbed(t));

const CLEAN =
  "# Quarterly Plan\n\nThis quarter we ship the ingest gate. The team agreed to " +
  "prioritize retrieval quality over new surfaces, and to measure the impact " +
  "with a small evaluation harness before committing to the larger refactor.";

const JUNK =
  "Attention Required! | Cloudflare\n\nPlease enable cookies. Ray ID: 7abc. " +
  "Checking your browser before accessing the site.";

describe("assessContentSanity", () => {
  it("passes clean prose with no markers", () => {
    const r = assessContentSanity({ body: CLEAN, title: "Quarterly Plan" });
    expect(r.shouldQuarantine).toBe(false);
    expect(r.shouldFlag).toBe(false);
    expect(r.shouldSkipEmbed).toBe(false);
    expect(r.reasons).toHaveLength(0);
  });

  it("quarantines scraper junk on a built-in pattern", () => {
    const r = assessContentSanity({ body: JUNK, title: "Attention Required!" });
    expect(r.shouldQuarantine).toBe(true);
    expect(r.junk_pattern_matches.length).toBeGreaterThan(0);
    expect(r.shouldFlag).toBe(false); // hidden, not flagged
  });

  it("quarantines on an operator literal substring", () => {
    const r = assessContentSanity({
      body: "Sign in to your account to continue reading this article.",
      title: "Login",
      extra_literals: [{ name: "auth_wall", substring: "sign in to your account" }],
    });
    expect(r.shouldQuarantine).toBe(true);
    expect(r.literal_substring_matches).toContain("auth_wall");
  });

  it("soft-blocks an oversize body (embed_skip, not hide)", () => {
    const big = "word ".repeat(DEFAULT_BYTES_BLOCK / 4); // > 500KB
    const r = assessContentSanity({ body: big, title: "Big Transcript" });
    expect(r.oversize).toBe(true);
    expect(r.shouldSkipEmbed).toBe(true);
    expect(r.shouldQuarantine).toBe(false);
    expect(r.flag_reason).toBe("oversized");
  });

  it("flags a markup-heavy page in the warn window (searchable)", () => {
    // Nav-blob shape: mostly links + pipes, little prose, sized into the window.
    const row = "| [link](https://example.com/x) | [more](https://example.com/y) |\n";
    const r = assessContentSanity({ body: row.repeat(1200), title: "Nav" });
    expect(r.bytes).toBeGreaterThan(50_000);
    expect(r.shouldQuarantine).toBe(false);
    expect(r.shouldSkipEmbed).toBe(false);
    expect(r.flag_reason).toBe("markup_heavy");
  });

  it("exempts code pages from the markup pass", () => {
    const row = "| [x](https://example.com/x) |\n";
    const r = assessContentSanity({
      body: row.repeat(2000),
      title: "code",
      page_kind: "code",
    });
    expect(r.markup_ratio).toBeNull();
    expect(r.shouldFlag).toBe(false);
  });
});

describe("stampSanityMarkers", () => {
  it("stamps quarantine + embed_skip for junk without mutating input", () => {
    const fm: Record<string, unknown> = { title: "x" };
    const r = assessContentSanity({ body: JUNK, title: "Attention Required!" });
    const out = stampSanityMarkers(fm, r);
    expect(isQuarantined(out)).toBe(true);
    expect(isEmbedSkipped(out)).toBe(true);
    expect(isQuarantined(fm)).toBe(false); // input untouched
  });

  it("stamps a {reason, detail} content_flag for oversize", () => {
    const big = "word ".repeat(DEFAULT_BYTES_BLOCK / 4);
    const r = assessContentSanity({ body: big, title: "Big" });
    const out = stampSanityMarkers({}, r);
    expect(isEmbedSkipped(out)).toBe(true);
    expect(isContentFlagged(out)).toBe(true);
    expect((out.content_flag as { reason: string }).reason).toBe("oversized");
  });

  it("leaves clean frontmatter unchanged", () => {
    const r = assessContentSanity({ body: CLEAN, title: "Quarterly Plan" });
    const out = stampSanityMarkers({ title: "Quarterly Plan" }, r);
    expect(out).toEqual({ title: "Quarterly Plan" });
  });
});

describe("ContentSanityBlockError", () => {
  it("carries the assessment and the junk code token", () => {
    const r = assessContentSanity({ body: JUNK, title: "Attention Required!" });
    const err = new ContentSanityBlockError(r);
    expect(err.result).toBe(r);
    expect(err.message).toContain("PAGE_JUNK_PATTERN");
  });
});

describe("indexDocument content-sanity wiring", () => {
  let tmp: string;
  let storage: Storage;

  beforeEach(async () => {
    tmp = mkdtempSync(join(tmpdir(), "memrain-sanity-"));
    storage = new Storage({ dbPath: join(tmp, "db") });
    await storage.init();
    process.env.MEMRAIN_CONTENT_SANITY_JUNK_PATTERNS = "1";
  });
  afterEach(async () => {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
    delete process.env.MEMRAIN_CONTENT_SANITY_JUNK_PATTERNS;
    delete process.env.MEMRAIN_SANITY_DISPOSITION;
    delete process.env.MEMRAIN_NO_SANITY;
    delete process.env.MEMRAIN_CONTENT_SANITY_DISABLE;
  });

  async function quarantineAudit(): Promise<Array<{ source_ref: string; summary: string }>> {
    const r = await storage
      .engine()
      .query<{ source_ref: string; summary: string }>(
        "SELECT source_ref, summary FROM ingest_log WHERE source_type = 'quarantine' ORDER BY id",
      );
    return r.rows;
  }

  async function frontmatterOf(sourcePath: string): Promise<Record<string, unknown>> {
    const r = await storage
      .engine()
      .query<{ frontmatter: Record<string, unknown> }>(
        "SELECT frontmatter FROM documents WHERE source_path = $1",
        [sourcePath],
      );
    return r.rows[0]?.frontmatter ?? {};
  }

  const NOTE = "# Portal\n\nAccess denied when I open the portal. Anna asks the provider on Monday.";
  const write = (text: string, calls: string[] = []) =>
    indexDocument(storage, { sourcePath: "/note.md", text }, {
      embedFn: (t) => { calls.push(t); return embedFn(t); }, inferFrontmatter: false,
    });

  it("keeps a note that mentions an error page searchable unless the patterns are turned on", async () => {
    delete process.env.MEMRAIN_CONTENT_SANITY_JUNK_PATTERNS;
    await write(NOTE);
    expect(isQuarantined(await frontmatterOf("/note.md"))).toBe(false);
    expect(isEmbedSkipped(await frontmatterOf("/note.md"))).toBe(false);
  });

  it("does not bring back a page hidden earlier until its text changes, so no sweep pays for it", async () => {
    await write(NOTE);
    expect(isQuarantined(await frontmatterOf("/note.md"))).toBe(true);
    delete process.env.MEMRAIN_CONTENT_SANITY_JUNK_PATTERNS;
    const calls: string[] = [];
    await write(NOTE, calls);
    expect(isQuarantined(await frontmatterOf("/note.md"))).toBe(true);
    expect(calls).toEqual([]);
    expect(await quarantineAudit()).toHaveLength(1);
    await write(`${NOTE}\n\nFixed on Tuesday.`, calls);
    expect(isQuarantined(await frontmatterOf("/note.md"))).toBe(false);
    expect(calls.length).toBeGreaterThan(0);
  });

  it("hides scraper junk (quarantine + embed_skip) once the patterns are on", async () => {
    await indexDocument(
      storage,
      { sourcePath: "/junk.md", text: JUNK },
      { embedFn, inferFrontmatter: false },
    );
    const fm = await frontmatterOf("/junk.md");
    expect(isQuarantined(fm)).toBe(true);
    expect(isEmbedSkipped(fm)).toBe(true);
  });

  it("writes one audit row per trip naming the patterns, never the content", async () => {
    await indexDocument(
      storage,
      { sourcePath: "/junk.md", text: JUNK },
      { embedFn, inferFrontmatter: false },
    );
    await indexDocument(
      storage,
      { sourcePath: "/clean.md", text: CLEAN },
      { embedFn, inferFrontmatter: false },
    );
    const rows = await quarantineAudit();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.source_ref).toBe("/junk.md");
    expect(rows[0]!.summary).toStartWith("PAGE_JUNK_PATTERN: ");
    expect(rows[0]!.summary).toContain("cloudflare_checking_browser");
    expect(rows[0]!.summary).not.toContain("Ray ID");
  });

  it("re-indexing a held page does not audit the same trip again", async () => {
    for (const text of [JUNK, JUNK, `${JUNK}\n\nMore junk after the challenge.`]) {
      await indexDocument(
        storage,
        { sourcePath: "/junk-twice.md", text },
        { embedFn, inferFrontmatter: false },
      );
    }
    expect(isQuarantined(await frontmatterOf("/junk-twice.md"))).toBe(true);
    expect((await quarantineAudit()).map((r) => r.source_ref)).toEqual(["/junk-twice.md"]);
  });

  it("audits a reject-disposition trip before throwing", async () => {
    process.env.MEMRAIN_SANITY_DISPOSITION = "reject";
    await expect(
      indexDocument(
        storage,
        { sourcePath: "/junk-r.md", text: JUNK },
        { embedFn, inferFrontmatter: false },
      ),
    ).rejects.toBeInstanceOf(ContentSanityBlockError);
    expect((await quarantineAudit()).map((r) => r.source_ref)).toEqual(["/junk-r.md"]);
  });

  it("MEMRAIN_CONTENT_SANITY_DISABLE switches off the named patterns only", async () => {
    const tripped = assessContentSanity({ body: JUNK, title: "" }).junk_pattern_matches;
    process.env.MEMRAIN_CONTENT_SANITY_DISABLE = tripped.join(",");
    await indexDocument(
      storage,
      { sourcePath: "/junk-off.md", text: JUNK },
      { embedFn, inferFrontmatter: false },
    );
    expect(isQuarantined(await frontmatterOf("/junk-off.md"))).toBe(false);
    expect(await quarantineAudit()).toHaveLength(0);

    process.env.MEMRAIN_CONTENT_SANITY_DISABLE = tripped.slice(1).join(",");
    await indexDocument(
      storage,
      { sourcePath: "/junk-on.md", text: JUNK },
      { embedFn, inferFrontmatter: false },
    );
    expect(isQuarantined(await frontmatterOf("/junk-on.md"))).toBe(true);
  });

  it("throws on junk when disposition=reject", async () => {
    process.env.MEMRAIN_SANITY_DISPOSITION = "reject";
    await expect(
      indexDocument(
        storage,
        { sourcePath: "/junk2.md", text: JUNK },
        { embedFn, inferFrontmatter: false },
      ),
    ).rejects.toBeInstanceOf(ContentSanityBlockError);
  });

  it("indexes clean content with no markers", async () => {
    await indexDocument(
      storage,
      { sourcePath: "/clean.md", text: CLEAN },
      { embedFn, inferFrontmatter: false },
    );
    const fm = await frontmatterOf("/clean.md");
    expect(isQuarantined(fm)).toBe(false);
    expect(isEmbedSkipped(fm)).toBe(false);
    expect(isContentFlagged(fm)).toBe(false);
  });

  it("kill switch MEMRAIN_NO_SANITY=1 skips the gate", async () => {
    process.env.MEMRAIN_NO_SANITY = "1";
    await indexDocument(
      storage,
      { sourcePath: "/junk3.md", text: JUNK },
      { embedFn, inferFrontmatter: false },
    );
    const fm = await frontmatterOf("/junk3.md");
    expect(isQuarantined(fm)).toBe(false);
  });

  it("quarantines a page matching an operator-literal from MEMRAIN_SANITY_LITERALS_FILE", async () => {
    const litFile = join(tmp, "junk-substrings.txt");
    writeFileSync(litFile, "# operator junk list\n\nSPONSORED PARTNER CONTENT\n");
    process.env.MEMRAIN_SANITY_LITERALS_FILE = litFile;
    try {
      const body =
        "# Note\n\nThis page carries the SPONSORED PARTNER CONTENT banner the operator flagged as junk. " +
        "It looks like a normal note otherwise but should be quarantined by the operator literal.";
      await indexDocument(
        storage,
        { sourcePath: "/oplit.md", text: body },
        { embedFn, inferFrontmatter: false },
      );
      const fm = await frontmatterOf("/oplit.md");
      expect(isQuarantined(fm)).toBe(true);
      expect(isEmbedSkipped(fm)).toBe(true);
    } finally {
      delete process.env.MEMRAIN_SANITY_LITERALS_FILE;
    }
  });
});

describe("resolveOperatorLiterals", () => {
  it("parses one literal per line, skipping blanks and # comments", () => {
    const dir = mkdtempSync(join(tmpdir(), "memrain-oplit-"));
    const f = join(dir, "list.txt");
    writeFileSync(f, "# header comment\n\nFirst Junk String\n  Second Junk  \n# trailing comment\n");
    try {
      const lits = resolveOperatorLiterals(f);
      expect(lits.map((l) => l.substring)).toEqual(["First Junk String", "Second Junk"]);
      expect(lits.every((l) => l.applies_to === "both")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns [] for an unset var or an unreadable file (fail-open)", () => {
    expect(resolveOperatorLiterals(undefined)).toEqual([]);
    expect(resolveOperatorLiterals("")).toEqual([]);
    expect(resolveOperatorLiterals("/no/such/file/anywhere.txt")).toEqual([]);
  });
});

describe("per-pattern disable", () => {
  it("resolveDisabledPatterns splits, trims and lowercases; unset is empty", () => {
    expect([...resolveDisabledPatterns(" Access_Denied , ,operator_literal_2 ")]).toEqual([
      "access_denied",
      "operator_literal_2",
    ]);
    expect(resolveDisabledPatterns(undefined).size).toBe(0);
  });

  it("skips a disabled built-in and a disabled operator literal", () => {
    const base = {
      body: "Access denied\nSPONSORED",
      title: "",
      extra_literals: [{ name: "operator_literal_1", substring: "sponsored" }],
    };
    const on = assessContentSanity(base);
    expect(on.junk_pattern_matches).toEqual(["access_denied"]);
    expect(on.literal_substring_matches).toEqual(["operator_literal_1"]);
    expect(describeQuarantineTrip(on)).toBe(
      "PAGE_JUNK_PATTERN: access_denied, operator_literal_1",
    );

    const off = assessContentSanity({
      ...base,
      disabled_patterns: new Set(["access_denied", "operator_literal_1"]),
    });
    expect(off.shouldQuarantine).toBe(false);
    expect(off.reasons).not.toContain("junk_pattern");
  });
});

describe("quarantine audit bookkeeping", () => {
  const trip = assessContentSanity({ body: JUNK, title: "" });
  const stamped = stampSanityMarkers({}, trip);

  it("isNewQuarantineVerdict is true only for a changed or first verdict", () => {
    expect(trip.shouldQuarantine).toBe(true);
    expect(isNewQuarantineVerdict(null, trip)).toBe(true);
    expect(isNewQuarantineVerdict({ title: "x" }, trip)).toBe(true);
    expect(isNewQuarantineVerdict(stamped, trip)).toBe(false);
    expect(
      isNewQuarantineVerdict({ quarantine: { reason: "junk_pattern", detail: "access_denied" } }, trip),
    ).toBe(true);
    expect(isNewQuarantineVerdict(null, assessContentSanity({ body: CLEAN, title: "" }))).toBe(false);
  });

  it("an audit write failure warns instead of throwing", async () => {
    const failing = {
      query: () => Promise.reject(new Error("ingest_log unavailable")),
    } as unknown as Engine;
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (m: string) => void warned.push(m);
    try {
      await expect(auditQuarantine(failing, trip, "/x.md", null)).resolves.toBeUndefined();
    } finally {
      console.warn = warn;
    }
    expect(warned[0]).toContain("/x.md");
  });
});

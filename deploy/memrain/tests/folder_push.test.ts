/**
 * `memrain folder push` against a recording /ingest stand-in on port 0: what
 * travels (headers, slug, provenance line, extracted text), that a repeat run
 * sends only changes, and how refusals, a refused token, an emptied folder and
 * removed files are reported.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runFolder } from "../src/commands/folder.ts";
import { importedTextHash } from "../src/core/cut-text.ts";
import { EDITED_PAGE_REFUSAL } from "../src/core/file-extract.ts";
import { pushSlug } from "../src/core/folder-push.ts";

interface Received {
  auth: string | null;
  type: string | null;
  slug: string | null;
  uri: string | null;
  truncated: string | null;
  body: string;
}

let tmp: string;
let root: string;
let tokenFile: string;
let statePath: string;
let received: Received[];
/** Slugs the client asked about without sending a text, and what the stand-in says of them; null: a brain that does not know the question. */
let asked: string[];
let pages: Map<string, { stored_in_part: boolean; edited: boolean }> | null;
/** The last text accepted per slug: what the page holds. */
let stored: Map<string, { stored_in_part: boolean; text_hash: string }>;
/** Status the stand-in answers per slug; 202 when unset. */
let answers: Map<string, { status: number; error?: string; message?: string }>;
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
  stored = new Map();
  tmp = mkdtempSync(join(tmpdir(), "memrain-folder-push-"));
  tokenFile = join(tmp, "token");
  writeFileSync(tokenFile, "push-test-token\n");
  chmodSync(tokenFile, 0o600);
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const slug = req.headers.get("x-memrain-slug");
      if (req.headers.has("x-memrain-check")) {
        asked.push(slug!);
        expect(await req.text()).toBe("");
        return pages ? Response.json({ stored_in_part: false, edited: false, text_hash: null, ...stored.get(slug!), ...pages.get(slug!) }) : Response.json({ error: "empty_body" }, { status: 400 });
      }
      received.push({
        auth: req.headers.get("authorization"),
        type: req.headers.get("content-type"),
        slug,
        uri: req.headers.get("x-memrain-source-uri"),
        truncated: req.headers.get("x-memrain-truncated"),
        body: await req.text(),
      });
      const a = answers.get(slug ?? "") ?? answers.get("*");
      if (a) return Response.json({ error: a.error ?? "refused", message: a.message ?? "stand-in refusal" }, { status: a.status });
      const content_hash = createHash("sha256").update(received.at(-1)!.body).digest("hex");
      stored.set(slug!, { stored_in_part: received.at(-1)!.truncated === "1", text_hash: importedTextHash(received.at(-1)!.body) });
      return Response.json({ job_id: "j", content_hash, message: "Accepted." }, { status: 202 });
    },
  });
});

afterAll(() => {
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  received = [];
  asked = [];
  pages = new Map();
  answers = new Map();
});

async function push(extra: Partial<Parameters<typeof runFolder>[0]> = {}): Promise<{ code: number; out: Record<string, unknown> }> {
  const lines: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.join(" ")); });
  try {
    const code = await runFolder({
      sub: "push", url: `http://127.0.0.1:${server.port}`, tokenFile, path: root, sourceId: "laptop", statePath, ...extra,
    });
    return { code, out: JSON.parse(lines.join("\n")) as Record<string, unknown> };
  } finally {
    spy.mockRestore();
  }
}

describe("folder push", () => {
  // Value: protects=the push protocol and change detection; fails_when=the token, type, slug or provenance is
  // not sent, an unchanged file is sent again, or a folder file is written; why_new=new command; seam=none
  it("sends each readable file once as markdown at its slug, then only what changed", async () => {
    root = join(tmp, "share");
    statePath = join(tmp, "state", "laptop.json");
    mkdirSync(join(root, "Reports"), { recursive: true });
    writeFileSync(join(root, "a.md"), "# Alpha");
    writeFileSync(join(root, "Reports", "Q3 Plan.html"), "<p>Plan <i>three</i></p>");
    writeFileSync(join(root, "blob.bin"), new Uint8Array([0, 1, 2, 3, 0, 0, 9]));
    writeFileSync(join(root, ".DS_Store"), "x");
    const before = statSync(join(root, "a.md")).mtimeMs;

    const first = await push();
    expect(first.code).toBe(0);
    expect(first.out).toMatchObject({ sent: 2, failed: 1, stopped: null });
    expect(received.map(r => r.slug).sort()).toEqual(["folders/laptop/a-md", "folders/laptop/reports/q3-plan-html"]);
    const a = received.find(r => r.slug === "folders/laptop/a-md")!;
    expect(a.auth).toBe("Bearer push-test-token");
    expect(a.type).toBe("text/markdown; charset=utf-8");
    expect(a.uri).toBe("folder:laptop/a.md");
    expect(a.body).toMatch(/^> Source file: `a\.md` \(modified \d{4}-\d\d-\d\dT[^)]+\)\n\n# Alpha$/);
    expect(received.find(r => r.slug?.endsWith("q3-plan-html"))!.body).toContain("Plan three");
    expect(statSync(join(root, "a.md")).mtimeMs).toBe(before);
    expect(statSync(statePath).mode & 0o077).toBe(0);

    received = [];
    expect((await push()).out).toMatchObject({ sent: 0, unchanged: 2, failed_unchanged: 1 });
    expect(received).toEqual([]);

    writeFileSync(join(root, "a.md"), "# Alpha v2");
    expect((await push()).out).toMatchObject({ sent: 1, unchanged: 1 });
    expect(received.map(r => r.slug)).toEqual(["folders/laptop/a-md"]);
  });

  // Value: protects=refusals and deletions are reported, never silent; fails_when=a refused file is retried
  // forever, or a removed file disappears from the report; why_new=new; seam=none
  it("records a refused file until it changes and reports removed files with their slugs", async () => {
    writeFileSync(join(root, "big.md"), "large body");
    answers.set("folders/laptop/big-md", { status: 413, error: "payload_too_large" });
    const r = await push();
    expect(r.code).toBe(0);
    expect(r.out).toMatchObject({ ok: false, sent: 0, failed: 1 });
    expect((r.out.failures as unknown[])[0]).toMatchObject({ path: "big.md", code: "payload_too_large" });
    received = [];
    expect((await push()).out).toMatchObject({ failed_unchanged: 2 });
    expect(received).toEqual([]);

    rmSync(join(root, "Reports"), { recursive: true });
    const gone = await push();
    expect(gone.out.gone).toEqual([{ path: "Reports/Q3 Plan.html", slug: "folders/laptop/reports/q3-plan-html" }]);
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { files: Record<string, unknown> };
    expect(Object.keys(state.files)).not.toContain("Reports/Q3 Plan.html");
  });

  // Value: protects=a refused token stops the run and keeps state resumable; fails_when=the run keeps sending
  // after a 401 or records unsent files as sent; why_new=new; seam=none
  it("stops at a refused token and sends the file again next run", async () => {
    writeFileSync(join(root, "a.md"), "# Alpha v3");
    answers.set("*", { status: 401, error: "unauthorized" });
    const r = await push();
    expect(r.code).toBe(1);
    expect(String(r.out.stopped)).toContain("unauthorized");
    answers.clear();
    received = [];
    expect((await push()).out).toMatchObject({ sent: 1 });
    expect(received.map(r => r.slug)).toEqual(["folders/laptop/a-md"]);
  });

  // Value: protects=an unmounted folder changes nothing; fails_when=an emptied root forgets the state; why_new=new; seam=none
  it("refuses a missing or empty folder and leaves the state alone", async () => {
    const saved = readFileSync(statePath, "utf8");
    const away = join(tmp, "share-away");
    const { renameSync } = await import("node:fs");
    renameSync(root, away);
    mkdirSync(root);
    const r = await push();
    expect(r.code).toBe(1);
    expect(String(r.out.error)).toContain("nothing was sent");
    expect(readFileSync(statePath, "utf8")).toBe(saved);
    rmSync(root, { recursive: true });
    expect((await push()).code).toBe(1);
    renameSync(away, root);
  });

  // Value: protects=a file refused as unsupported before the extractor read its format is sent once it can be
  // read, though unchanged; fails_when=an old refusal keeps a now-readable .doc from ever being pushed; why_new=new;
  // seam=none
  it("sends a file refused as unsupported before the extractor read its format", async () => {
    root = join(tmp, "legacy");
    statePath = join(tmp, "state", "legacy.json");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "quarterly.doc"), readFileSync(join(import.meta.dir, "fixtures", "documents", "quarterly.doc")));
    const st = statSync(join(root, "quarterly.doc"));
    mkdirSync(join(tmp, "state"), { recursive: true });
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      files: {
        "quarterly.doc": {
          slug: "folders/laptop/quarterly-doc", size: st.size, mtime_ms: Math.trunc(st.mtimeMs), sha256: null,
          status: "failed", code: "unsupported", reason: "not a supported document format", final: true,
        },
      },
    }));
    expect((await push()).out).toMatchObject({ sent: 1, failed_unchanged: 0 });
    expect(received[0]!.body).toContain("Second page: hiring plan for the second office.");
  });

  // Value: protects=a file longer than the limit is sent as a cut text, and one the server refuses for that is not taken
  // for sent; fails_when=the cut travels unmarked, or the refusal is forgotten or repeated every run; seam=none
  it("says that a text was cut, and sends the file again once the limit is raised", async () => {
    root = join(tmp, "long");
    statePath = join(tmp, "state", "long.json");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "short.txt"), "short");
    writeFileSync(join(root, "long.txt"), "a".repeat(100));
    const before = process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS;
    process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "40";
    try {
      expect((await push()).out).toMatchObject({ sent: 2, failed: 0 });
      const of = (name: string) => received.find(r => r.slug === `folders/laptop/${name}`)!;
      expect(of("short-txt").truncated).toBe("0");
      expect(of("long-txt").truncated).toBe("1");
      expect(of("long-txt").body).toEndWith(`${"a".repeat(40)}\n\n_Only part of this file's text is stored: it is longer than the extraction cap._`);

      writeFileSync(join(root, "long.txt"), "b".repeat(120));
      answers.set("folders/laptop/long-txt", { status: 409, error: "page_shrink_refused" });
      expect((await push()).out).toMatchObject({
        sent: 0, failed: 1, failures: [{ path: "long.txt", code: "page_shrink_refused", reason: expect.stringMatching(/longer than the limit.*MEMRAIN_FILE_EXTRACT_MAX_CHARS/) }],
      });
      received = [];
      expect((await push()).out).toMatchObject({ failed_unchanged: 1 });
      expect(received).toEqual([]);

      process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "400";
      answers.clear();
      expect((await push()).out).toMatchObject({ sent: 1, failed: 0 });
      expect(received[0]).toMatchObject({ truncated: "0", body: expect.stringMatching(/b{120}$/) });
    } finally {
      if (before === undefined) delete process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS; else process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = before;
    }
  });

  // Value: protects=a raised limit takes effect on files that did not change, and the sender learns that a page was edited;
  // fails_when=a cut file is passed over for good, sent at every run, or its refusal is reported as the limit's; seam=none
  it("sends a cut file again once when the limit is raised, and says when its page was edited", async () => {
    root = join(tmp, "raised");
    statePath = join(tmp, "state", "raised.json");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "short.txt"), "short");
    writeFileSync(join(root, "long.txt"), "a".repeat(100));
    const before = process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS;
    try {
      process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "40";
      expect((await push()).out).toMatchObject({ sent: 2 });
      expect((await push()).out).toMatchObject({ sent: 0, unchanged: 2 });
      process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "20";
      expect((await push()).out).toMatchObject({ sent: 0, unchanged: 2 });

      process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "60";
      answers.set("*", { status: 409, error: "page_shrink_refused", message: EDITED_PAGE_REFUSAL });
      received = [];
      expect((await push()).out).toMatchObject({ sent: 0, unchanged: 1, failed: 1, failures: [{ path: "long.txt", reason: EDITED_PAGE_REFUSAL }] });
      // The page was put back since: the next run sends the file, though it did not change.
      answers.clear();
      expect((await push()).out).toMatchObject({ sent: 1, unchanged: 1 });

      process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "400";
      received = [];
      expect((await push()).out).toMatchObject({ sent: 1, unchanged: 1 });
      expect(received).toMatchObject([{ slug: "folders/laptop/long-txt", truncated: "0", body: expect.stringMatching(/a{100}$/) }]);
      process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "800";
      expect((await push()).out).toMatchObject({ sent: 0, unchanged: 2 });
    } finally {
      if (before === undefined) delete process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS; else process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = before;
    }
  });

  // Value: protects=a refused text does not travel again and again, and the file goes out by itself once its page is free;
  // fails_when=every run sends the whole file to the same refusal, or it is never sent again; seam=none
  it("asks about an edited page instead of sending the file again", async () => {
    root = join(tmp, "held");
    statePath = join(tmp, "state", "held.json");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "long.txt"), "a".repeat(100));
    const slug = "folders/laptop/long-txt";
    const held = async () => {
      answers.set("*", { status: 409, error: "page_shrink_refused", message: EDITED_PAGE_REFUSAL });
      expect((await push()).out).toMatchObject({ sent: 0, failed: 1, failures: [{ path: "long.txt", reason: EDITED_PAGE_REFUSAL }] });
      received = [];
      asked = [];
    };
    await held();
    pages!.set(slug, { stored_in_part: true, edited: true });
    for (let i = 0; i < 2; i++) expect((await push()).out).toMatchObject({ sent: 0, failed: 0, failed_unchanged: 1 });
    // The file changed as well: still nothing to send it to.
    writeFileSync(join(root, "long.txt"), "b".repeat(101));
    expect((await push()).out).toMatchObject({ sent: 0, failed_unchanged: 1 });
    expect(received).toEqual([]);
    expect(asked).toEqual([slug, slug, slug]);
    pages!.clear();
    answers.clear();
    expect((await push()).out).toMatchObject({ sent: 1, failed: 0 });
    expect(received).toMatchObject([{ slug, body: expect.stringMatching(/b{100}$/) }]);
    // A brain that cannot answer gets the file, as before.
    writeFileSync(join(root, "long.txt"), "c".repeat(102)); // another length: the time may be the same millisecond
    await held();
    pages = null;
    answers.clear();
    expect((await push()).out).toMatchObject({ sent: 1, failed: 0 });
  });

  // Value: protects=files an earlier version sent in part get the rest of their text; fails_when=they are passed over for
  // good, asked about at every run, or every file is sent again after the update; seam=none
  it("sends a file again once that an earlier version sent in part", async () => {
    root = join(tmp, "earlier");
    statePath = join(tmp, "state", "earlier.json");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "short.txt"), "short");
    writeFileSync(join(root, "long.txt"), "a".repeat(100));
    const [long, short] = ["folders/laptop/long-txt", "folders/laptop/short-txt"];
    const forget = () => {
      const state = JSON.parse(readFileSync(statePath, "utf8")) as { files: Record<string, { cut?: boolean; reason?: string; unconfirmed?: string }> };
      for (const f of Object.values(state.files)) { delete f.cut; delete f.reason; delete f.unconfirmed; }
      writeFileSync(statePath, JSON.stringify(state));
      received = [];
      asked = [];
    };
    const before = process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS;
    try {
      process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "40";
      expect((await push()).out).toMatchObject({ sent: 2 });
      expect(asked).toEqual([]);
      // A brain that does not know the question: asked once a run, nothing is sent.
      forget();
      pages = null;
      expect((await push()).out).toMatchObject({ sent: 0, unchanged: 2 });
      expect(asked).toEqual([long]);

      pages = new Map([[long, { stored_in_part: true, edited: false }]]);
      asked = [];
      // Less can be read now than the page holds: the file counts as stored.
      process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "20";
      answers.set(long, { status: 409, error: "page_shrink_refused", message: "shorter" });
      expect((await push()).out).toMatchObject({ sent: 0, unchanged: 2, failed: 0 });
      expect(asked).toEqual([long, short]);
      answers.clear();
      expect((await push()).out).toMatchObject({ sent: 0, unchanged: 2 });
      expect(asked).toHaveLength(2);

      forget();
      process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "400";
      expect((await push()).out).toMatchObject({ sent: 1, unchanged: 1 });
      expect(received).toMatchObject([{ slug: long, truncated: "0", body: expect.stringMatching(/a{100}$/) }]);
      received = [];
      expect((await push()).out).toMatchObject({ sent: 0, unchanged: 2 });
      expect(received).toEqual([]);
      // Asked once more whether the text sent just now is on its page, then never again.
      expect(asked).toEqual([long, short, long]);
      expect((await push()).out).toMatchObject({ sent: 0, unchanged: 2 });
      expect(asked).toHaveLength(3);
    } finally {
      if (before === undefined) delete process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS; else process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = before;
    }
  });

  // Value: protects=argument checks before any read or send; fails_when=a plain-http remote URL, a loose token
  // file or a relative path is accepted; why_new=new; seam=none
  it("refuses plain http to a remote host, a group-readable token file and a relative path", async () => {
    expect((await push({ url: "http://brain.example.com" })).out.error).toContain("https");
    const loose = join(tmp, "loose-token");
    writeFileSync(loose, "t");
    chmodSync(loose, 0o644);
    expect((await push({ tokenFile: loose })).out.error).toContain("chmod 600");
    expect((await push({ path: "share" })).out.error).toContain("absolute");
    expect(received).toEqual([]);
    expect(existsSync(join(root, ".memrain"))).toBe(false);
  });

  // Value: protects=slugs that fit an HTTP header and stay unique; fails_when=a non-ASCII name yields a header
  // fetch refuses, or two names share a slug; why_new=new; seam=none
  it("makes ASCII slugs and keeps colliding names apart", () => {
    expect(pushSlug("s", "Café/Résumé.docx", () => false)).toBe("folders/s/cafe/resume-docx");
    const first = pushSlug("s", "отчет.pdf", () => false);
    expect(first).toBe("folders/s/pdf");
    const second = pushSlug("s", "план.pdf", s => s === first);
    expect(second).toMatch(/^folders\/s\/pdf-[0-9a-f]{8}$/);
  });
});

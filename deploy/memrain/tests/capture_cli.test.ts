/**
 * `memrain capture` — quick-note capture: page write + search mirror in one
 * shot. Runs against a fresh PGLite via a temp config (the call_cli idiom);
 * the mirror uses the deterministic embed seam (no Bedrock).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCapture, defaultCaptureSlug, captureSlugSegment } from "../src/commands/capture.ts";
import { Storage } from "../src/core/storage.ts";
import { appendPage, getPage, putPage } from "../src/core/pages.ts";
import { renderTakesFence } from "../src/core/synthesis/takes-fence.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { deterministicEmbed } from "./det-embed.ts";

const tmp = mkdtempSync(join(tmpdir(), "memrain-capture-test-"));
const cfgDir = join(tmp, ".memex");
const cfgPath = join(cfgDir, "config.json");

beforeAll(() => {
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(
    cfgPath,
    JSON.stringify({
      database: { type: "pglite", path: join(cfgDir, "brain.pglite") },
      embedding: {
        provider: "bedrock-titan",
        model: "amazon.titan-embed-text-v2:0",
        region: "eu-west-1",
      },
      storage: {},
    }),
  );
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("defaultCaptureSlug", () => {
  it("kebabs the first non-empty line under capture/<date>-", () => {
    const d = new Date("2026-07-06T10:00:00Z");
    expect(defaultCaptureSlug("\n  Hello, World! Again\nrest", d)).toBe(
      "capture/2026-07-06-hello-world-again",
    );
    expect(captureSlugSegment("!!!")).toBe("note");
  });
});

describe("runCapture", () => {
  it("refuses a binary file instead of capturing it as text", async () => {
    const png = join(tmp, "shot.png");
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]));
    expect(await runCapture({ file: png, configPath: cfgPath })).toBe(1);
    const noMagic = join(tmp, "blob.bin");
    writeFileSync(noMagic, Buffer.from("text then a nul \u0000 byte"));
    expect(await runCapture({ file: noMagic, configPath: cfgPath })).toBe(1);
  });

  it("converts a document to text and names the page after the file", async () => {
    const xlsx = join(import.meta.dir, "fixtures", "documents", "sheets.xlsx");
    const code = await runCapture({ file: xlsx, configPath: cfgPath, json: true, embedFn: (t) => Promise.resolve(deterministicEmbed(t)) });
    expect(code).toBe(0);
    const storage = new Storage(JSON.parse(readFileSync(cfgPath, "utf-8")));
    await storage.init();
    try {
      const page = await getPage(storage, defaultCaptureSlug("sheets"));
      expect(page?.title).toBe("sheets");
      expect(page?.markdown_body).toContain("## Sheet: Q1\n\nProduct\tUnits\nWidget\t17");
    } finally {
      await storage.close();
    }
  }, 15000);

  it("refuses a document it cannot read, with the reason", async () => {
    const locked = join(import.meta.dir, "fixtures", "documents", "quarterly-locked.pdf");
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args.join(" "));
    try {
      expect(await runCapture({ file: locked, configPath: cfgPath })).toBe(1);
    } finally {
      console.error = original;
    }
    expect(errors.join("\n")).toContain("password-protected");
  });

  // Value: protects=a page captured from a whole document; fails_when=the first part of a longer one replaces it, or a
  // first cut capture does not say that it was cut, or one of an earlier version is written again only to say so; seam=none
  it("does not replace a page with the first part of a longer document", async () => {
    const file = join(tmp, "long.rtf");
    const capture = async (chars: number, slug = "capture/long") => {
      writeFileSync(file, `{\\rtf1 ${"a".repeat(chars)}}`);
      const said: string[] = [];
      const { log, error } = console;
      console.log = console.error = (...args: unknown[]) => void said.push(args.join(" "));
      try {
        const code = await runCapture({ file, slug, configPath: cfgPath, embedFn: (t) => Promise.resolve(deterministicEmbed(t)) });
        return { code, said: said.join("\n") };
      } finally {
        Object.assign(console, { log, error });
      }
    };
    const stored = async () => {
      const storage = new Storage(JSON.parse(readFileSync(cfgPath, "utf-8")));
      await storage.init();
      try { return await getPage(storage, "capture/long"); } finally { await storage.close(); }
    };
    const before = process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS;
    process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "40";
    try {
      const first = await capture(100);
      expect(first.code).toBe(0);
      expect(first.said).toContain("only its first part was captured");
      expect((await stored())?.compiled_truth.truncated).toBe(true);

      expect((await capture(30)).code).toBe(0);
      const refused = await capture(100);
      expect(refused.code).toBe(1);
      expect(refused.said).toMatch(/longer than the limit.*MEMRAIN_FILE_EXTRACT_MAX_CHARS.*nothing captured/);
      expect((await stored())?.markdown_body).toBe("a".repeat(30));

      const storage = new Storage(JSON.parse(readFileSync(cfgPath, "utf-8")));
      await storage.init();
      // As an earlier version left it.
      await putPage(storage, { slug: "capture/earlier", type: "note", title: "long", markdown_body: "a".repeat(40), written_by: "capture-cli" });
      await storage.close();
      expect(await capture(100, "capture/earlier")).toMatchObject({ code: 0, said: expect.stringContaining("(unchanged") });
    } finally {
      if (before === undefined) delete process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS; else process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = before;
    }
  }, 30000);

  // Value: protects=what a person or Memrain added to a captured page; fails_when=the same or another file, also a plain text
  // one, is captured over it, or a capture nobody touched is refused; seam=none
  it("keeps what was added to a captured page", async () => {
    const plain = join(tmp, "note.txt"); const rtf = join(tmp, "note.rtf");
    const capture = async (file: string, slug: string) => {
      const said: string[] = [];
      const { log, error } = console;
      console.log = console.error = (...args: unknown[]) => void said.push(args.join(" "));
      try {
        return { code: await runCapture({ file, slug, configPath: cfgPath, embedFn: (t) => Promise.resolve(deterministicEmbed(t)) }), said: said.join("\n") };
      } finally { Object.assign(console, { log, error }); }
    };
    const within = async <T>(fn: (storage: Storage) => Promise<T>): Promise<T> => {
      const storage = new Storage(JSON.parse(readFileSync(cfgPath, "utf-8")));
      await storage.init();
      try { return await fn(storage); } finally { await storage.close(); }
    };
    const body = (slug: string) => within(async (s) => (await getPage(s, slug))?.markdown_body);
    const own = `Text of the file.\n\n${"## Takes\n\n"}${renderTakesFence([{ rowNum: 1, claim: "The file's own", kind: "take", holder: "world", weight: 0.5, active: true }])}`;
    writeFileSync(plain, "first text");
    writeFileSync(rtf, "{\\rtf1 first text}");
    for (const [slug, first] of [["capture/edited-plain", plain], ["capture/edited-rtf", rtf]] as const) {
      const cap = process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS;
      if (first === rtf) process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "5";
      expect((await capture(first, slug)).code).toBe(0);
      if (cap === undefined) delete process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS; else process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = cap;
      await within(async (s) => {
        const page = (await getPage(s, slug))!;
        await putPage(s, { slug, markdown_body: page.markdown_body.replace("first", "My correction"), compiled_truth: page.compiled_truth, written_by: "owner" });
      });
      const edited = await body(slug);
      writeFileSync(plain, "second text");
      expect(await capture(plain, slug)).toMatchObject({ code: 1, said: expect.stringMatching(/The page was changed.*nothing captured/) });
      expect(await body(slug)).toBe(edited!);
      writeFileSync(plain, "first text");
    }

    // A note below the file's text is no correction of it: the new text comes in above it.
    expect((await capture(rtf, "capture/noted")).code).toBe(0);
    await within((s) => appendPage(s, { slug: "capture/noted", content: "My note", written_by: "owner" }));
    writeFileSync(rtf, "{\\rtf1 second text}");
    expect((await capture(rtf, "capture/noted")).code).toBe(0);
    expect(await body("capture/noted")).toMatch(/^second text\n[\s\S]*My note/);

    const slug = "capture/table";
    expect((await capture(plain, slug)).code).toBe(0);
    const add = (version: number) => within(async (s) => {
      const r = await dispatchTool(s, { name: "takes_add", arguments: { slug, expected_version: version, claim: "An added note", kind: "take", holder: "world" } });
      expect(r.isError, r.content[0]!.text).toBeFalsy();
    });
    await add(1);
    const tabled = await body(slug);
    // The same file again changes nothing.
    expect((await capture(plain, slug)).said).toContain("unchanged");
    expect(await body(slug)).toBe(tabled!);
    for (const text of ["second text", "third text"]) {
      writeFileSync(plain, text);
      expect((await capture(plain, slug)).code).toBe(0);
      expect(await body(slug)).toMatch(new RegExp(`^${text}\\n[^]*An added note`));
    }

    // A file's own table is the file's, until somebody adds to it.
    const mine = "capture/own-table";
    writeFileSync(plain, own);
    expect((await capture(plain, mine)).code).toBe(0);
    writeFileSync(plain, own.replace("The file's own", "The file's new"));
    expect((await capture(plain, mine)).code).toBe(0);
    expect(await body(mine)).not.toContain("The file's own");
    await within(async (s) => {
      const r = await dispatchTool(s, { name: "takes_add", arguments: { slug: mine, expected_version: 2, claim: "An added note", kind: "take", holder: "world" } });
      expect(r.isError, r.content[0]!.text).toBeFalsy();
    });
    writeFileSync(plain, own);
    expect((await capture(plain, mine)).code).toBe(1);
    expect(await body(mine)).toContain("An added note");
  }, 60000);

  it("refuses zero or multiple content sources", async () => {
    expect(await runCapture({ configPath: cfgPath })).toBe(1);
    expect(
      await runCapture({ text: "x", stdin: true, configPath: cfgPath }),
    ).toBe(1);
  });

  it("writes the page and mirrors it into search", async () => {
    const code = await runCapture({
      text: "Retrieval beats memory\n\nA quick captured thought.",
      slug: "capture/test-note",
      type: "note",
      configPath: cfgPath,
      json: true,
      embedFn: (t) => Promise.resolve(deterministicEmbed(t)),
    });
    expect(code).toBe(0);

    const storage = new Storage(
      JSON.parse(
        (await import("node:fs")).readFileSync(cfgPath, "utf-8"),
      ),
    );
    await storage.init();
    try {
      const page = await getPage(storage, "capture/test-note");
      expect(page).not.toBeNull();
      expect(page!.markdown_body).toContain("A quick captured thought.");
      // Search mirror landed as a page:// document.
      const doc = await storage
        .engine()
        .query<{ id: string }>(
          "SELECT id FROM documents WHERE source_path = 'page://capture/test-note'",
        );
      expect(doc.rows.length).toBe(1);
    } finally {
      await storage.close();
    }
    // A real PGLite write + full search mirror can exceed bun's 5s default on a
    // slow/loaded machine — give it headroom so a slow local run isn't a false fail.
  }, 15000);

  it("reads the body from --stdin via the seam", async () => {
    const code = await runCapture({
      stdin: true,
      readStdin: () => Promise.resolve("Stdin thought body"),
      slug: "capture/stdin-note",
      configPath: cfgPath,
      embedFn: (t) => Promise.resolve(deterministicEmbed(t)),
    });
    expect(code).toBe(0);
  });
});

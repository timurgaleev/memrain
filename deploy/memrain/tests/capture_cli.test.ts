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
import { getPage } from "../src/core/pages.ts";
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

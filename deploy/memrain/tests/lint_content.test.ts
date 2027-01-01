/**
 * File-content lint (`memrain lint <dir|file> [--fix]`) — the deterministic
 * page-quality rules + auto-repair. Pure/fs only — no storage boot.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintContent, fixContent } from "../src/core/lint.ts";
import { lintFiles } from "../src/commands/lint.ts";

const GOOD = `---
title: A clean page
type: note
created: 2026-01-01
---

# A clean page

## Facts

Real content here.
`;

const BAD = `Of course! Here is a detailed page about databases.
---
title: Databases
---

## History

Something happened on YYYY-MM-DD here.

## Empty one

## Sources

[Source: some report
without the closing bracket
`;

describe("lintContent", () => {
  it("flags the full rule set with stable rule names", () => {
    const issues = lintContent(BAD, "bad.md");
    const rules = issues.map((i) => i.rule);
    expect(rules).toContain("llm-preamble");
    expect(rules).toContain("placeholder-date");
    expect(rules).toContain("empty-section");
    expect(rules).toContain("broken-citation");
    // Content starts with the preamble, not '---' → no-frontmatter fires.
    expect(rules).toContain("no-frontmatter");
  });

  it("flags missing required frontmatter fields", () => {
    const issues = lintContent(`---\ntitle: x\n---\nbody\n`, "x.md");
    const rules = issues.map((i) => i.rule);
    expect(rules).toContain("missing-type");
    expect(rules).toContain("missing-created");
    expect(rules).not.toContain("missing-title");
  });

  it("passes a clean page", () => {
    expect(lintContent(GOOD, "good.md")).toEqual([]);
  });

  it("detects and repairs a ```markdown fence wrap", () => {
    const wrapped = "```markdown\n# Page\n\nreal text\n```\n";
    const issues = lintContent(wrapped, "w.md");
    expect(issues.some((i) => i.rule === "code-fence-wrap")).toBe(true);
    const fixed = fixContent(wrapped);
    expect(fixed.startsWith("# Page")).toBe(true);
    expect(fixed).not.toContain("```");
  });

  it("leaves a page alone that starts with a markdown sample and ends with another code block", () => {
    const page = "```markdown\n# Sample\n```\n\nThe text between.\n\n```js\nrun();\n```\n";
    expect(lintContent(page, "p.md").some((i) => i.rule === "code-fence-wrap")).toBe(false);
    expect(fixContent(page)).toBe(page);
  });

  it("unwraps by the outer fence's own closer, whatever its marker, and keeps the blocks inside", () => {
    const inner = "# Page\n\n```js\nrun();\n```\n\nreal text";
    for (const [open, close] of [["```markdown", "```"], ["````md", "````"], ["~~~markdown", "~~~"]]) {
      const wrapped = `${open}\n${inner}\n${close}\n`;
      expect(lintContent(wrapped, "w.md").some((i) => i.rule === "code-fence-wrap")).toBe(true);
      const fixed = fixContent(wrapped);
      expect(fixed).toBe(`${inner}\n`);
      expect(fixContent(fixed)).toBe(fixed);
    }
  });

  it("keeps blank lines inside a code block, collapses them outside", () => {
    const code = "```py\ndef a():\n    pass\n\n\n\ndef b():\n    pass\n```";
    expect(fixContent(`Intro\n\n\n\n${code}\n\n\n\nEnd\n`)).toBe(`Intro\n\n${code}\n\nEnd\n`);
  });

  it("keeps a first line that is the note's own text, and a quoted one further down", () => {
    for (const note of [
      "Sure! Here are the door codes: front 4512.\n\nBack 9921.\n",
      "Certainly. Here is what Bob agreed on: he pays 1.5 million by Friday.\n\nMore.\n",
      "Here is the page count of the book.\n\nIt has 300 pages.\n",
      "I've updated the page on the fridge.\n\nMilk is out.\n",
      "# Chat\n\nBob asked.\n\nSure! Here is the page:\n\nIt said no.\n",
      "Sure! Here is the page.\n",
      "Here is a page for Ana.\nShe wanted it today.\n",
    ]) {
      expect(fixContent(note)).toBe(note);
      expect(lintContent(note, "n.md").map((i) => i.rule)).not.toContain("llm-preamble");
    }
  });

  it("removes a line that only announces the page below it", () => {
    for (const line of ["Of course! Here is a detailed page about databases.", "Sure, here is the page for Ana Lee:", "I've created a brain page for Ana."]) {
      for (const page of ["# Ana\n\nText.\n", "Text.\n"]) {
        expect(fixContent(`${line}\n\n${page}`)).toBe(page);
        expect(lintContent(`${line}\n\n${page}`, "n.md").map((i) => i.rule)).toContain("llm-preamble");
      }
    }
    expect(fixContent("---\ntitle: A\n---\n\nSure! Here is the page:\n\n# A\n\nText.\n")).toBe("---\ntitle: A\n---\n\n# A\n\nText.\n");
    expect(fixContent("Sure! Here is the page:\n\n```markdown\n# A\n\nText.\n```\n")).toBe("# A\n\nText.\n");
  });

  it("fixContent strips LLM preambles and collapses blank craters", () => {
    const fixed = fixContent(BAD);
    expect(fixed.startsWith("Of course")).toBe(false);
    expect(fixed).not.toMatch(/\n{3,}/);
  });
});

describe("lintFiles (--fix / --dry-run)", () => {
  let dir: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "memrain-lint-files-"));
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "good.md"), GOOD);
    writeFileSync(join(dir, "sub", "bad.md"), BAD);
    writeFileSync(join(dir, "_ignored.md"), BAD); // underscore-prefixed skipped
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports without writing on dry-run", () => {
    const before = readFileSync(join(dir, "sub", "bad.md"), "utf-8");
    const r = lintFiles(dir, { fix: true, dryRun: true });
    expect(r.pagesScanned).toBe(2); // _ignored.md skipped
    expect(r.pagesWithIssues).toBe(1);
    expect(r.totalFixed).toBeGreaterThan(0);
    expect(readFileSync(join(dir, "sub", "bad.md"), "utf-8")).toBe(before);
  });

  it("--fix repairs the fixable subset in place", () => {
    const r = lintFiles(dir, { fix: true });
    expect(r.totalFixed).toBeGreaterThan(0);
    const after = readFileSync(join(dir, "sub", "bad.md"), "utf-8");
    expect(after.startsWith("Of course")).toBe(false);
    // Unfixable rules (placeholder-date etc.) still report on a re-lint.
    const again = lintFiles(dir);
    expect(again.issues.some((i) => i.rule === "placeholder-date")).toBe(true);
    expect(again.issues.some((i) => i.rule === "llm-preamble")).toBe(false);
  });

  it("lints a single file target", () => {
    const r = lintFiles(join(dir, "good.md"));
    expect(r.pagesScanned).toBe(1);
    expect(r.totalIssues).toBe(0);
  });

  it("throws on a missing target", () => {
    expect(() => lintFiles(join(dir, "nope"))).toThrow(/not found/);
  });
});

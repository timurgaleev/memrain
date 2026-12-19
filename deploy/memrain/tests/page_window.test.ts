import { expect, it } from "bun:test";
import { findSections, pageBodyWindow } from "../src/core/page-window.ts";

it("leaves a complete small page alone unless a window is requested", () => {
  expect(pageBodyWindow("small page")).toBeNull();
  expect(pageBodyWindow("small page", { maxBytes: 20 })).toMatchObject({
    body_window: "small page", partial: false, total_bytes: 10, next_offset: null,
  });
});

it("reassembles multibyte text through strictly advancing byte windows", () => {
  const body = "a😀界é\n".repeat(30);
  let offset = 0;
  let result = "";
  for (let i = 0; i < Buffer.byteLength(body); i++) {
    const window = pageBodyWindow(body, { offset, maxBytes: 5 })!;
    expect(Buffer.byteLength(window.body_window)).toBeLessThanOrEqual(5);
    expect(window.body_window).not.toContain("�");
    result += window.body_window;
    if (window.next_offset === null) break;
    expect(window.next_offset).toBeGreaterThan(offset);
    offset = window.next_offset;
  }
  expect(result).toBe(body);
});

it("advances offsets inside a code point and terminates offsets beyond the body", () => {
  expect(pageBodyWindow("😀abc", { offset: 2, maxBytes: 4 })).toMatchObject({ body_window: "abc", offset: 4, next_offset: null });
  expect(pageBodyWindow("😀abc", { offset: 100 })).toMatchObject({ body_window: "", offset: 7, next_offset: null });
});

it("reports UTF-8 heading offsets and ignores headings inside fenced code", () => {
  const prefix = "界\n```markdown\n# Hidden\n```\n";
  const window = pageBodyWindow(prefix + "## Visible\ncontent", { maxBytes: 4 })!;
  expect(window.headings).toEqual([{ text: "Visible", level: 2, offset: Buffer.byteLength(prefix) }]);
});

it("bounds the heading list and each heading even on adversarial input", () => {
  const window = pageBodyWindow(("# " + "x".repeat(500) + "\n").repeat(1000), { maxBytes: 4 })!;
  expect(window.headings).toHaveLength(200);
  expect(window.headings_truncated).toBe(true);
  expect(window.headings.every(h => h.text.length <= 200)).toBe(true);
});

it("finds sections by setext and closed ATX headings, not inside HTML comments or frontmatter", () => {
  const body = [
    "---", "# not a heading: frontmatter", "---",
    "<!--", "## Goals", "-->",
    "## Goals ##",
    "atx body",
    "",
    "Goals",
    "=====",
    "setext body",
    "",
    "Notes",
    "-----",
    "notes body",
    "",
  ].join("\n");
  const goals = findSections(body, "goals");
  expect(goals.map((s) => [s.heading, s.level, body.slice(s.start, s.end)])).toEqual([
    ["Goals", 2, "## Goals ##\natx body\n\n"],
    ["Goals", 1, "Goals\n=====\nsetext body\n\nNotes\n-----\nnotes body\n"],
  ]);
  expect(findSections(body, "not a heading: frontmatter")).toEqual([]);
  expect(findSections(body, "Notes").map((s) => s.level)).toEqual([2]);
  // A rule after a blank line or a list item is not an underline.
  expect(findSections("text\n\n---\n- item\n---\n", "text")).toEqual([]);
  expect(findSections("# C# tips #\nx\n", "C# tips").length).toBe(1);
  // A thematic break is not paragraph text a setext underline could turn into a heading.
  for (const rule of ["***", "___", "* * *", "_ _ _"]) expect(findSections(`${rule}\n---\n# Real\n`, rule)).toEqual([]);
});

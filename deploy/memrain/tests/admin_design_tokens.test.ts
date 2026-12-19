// The admin design rules (admin/DESIGN.md) that a grep can hold: five type
// tokens and no literal sizes, no colour literal in TSX, and few inline styles
// (the ones left carry values computed at runtime).
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../admin/src");
const css = readFileSync(join(SRC, "index.css"), "utf8");
const tsx = (readdirSync(SRC, { recursive: true }) as string[])
  .filter((f) => f.endsWith(".tsx"))
  .map((f) => ({ f, text: readFileSync(join(SRC, f), "utf8") }));

describe("admin design tokens", () => {
  test("every font size in the stylesheet is a type token, and there are at most six", () => {
    const sizes = new Set([...css.matchAll(/font-size:\s*([^;}]+)/g)].map((m) => m[1]!.trim()));
    const literal = [...sizes].filter((s) => /\d(px|rem)\b/.test(s) && !s.startsWith("var(") && !s.startsWith("calc(var("));
    expect(literal).toEqual([]);
    const tokens = new Set([...css.matchAll(/--fs-[a-z]+:\s*(\d+)px/g)].map((m) => m[1]));
    expect(tokens.size).toBeLessThanOrEqual(6);
  });

  test("no TSX file holds a hex colour", () => {
    expect(tsx.filter(({ text }) => /#[0-9a-f]{3,8}\b/i.test(text.replace(/url\(#\$\{[^}]+\}\)/g, ""))).map(({ f }) => f)).toEqual([]);
  });

  test("fewer than 20 inline styles, literal or held in a variable", () => {
    const n = tsx.reduce((sum, { text }) => sum + text.split("style={").length - 1, 0);
    expect(n).toBeLessThan(20);
  });
});

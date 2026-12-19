/**
 * docs/CLI_REFERENCE.md is generated from the CLI's command table, its flag
 * table and `memrain --help`. A new command, flag or help line without a
 * regenerated page fails here.
 * Value: protects=the published CLI reference matches what the CLI accepts; fails_when=a command or flag changes
 * and `bun scripts/gen-catalogs.ts` was not run; why_new=new generated page; seam=none
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CLI_COMMANDS } from "../src/cli-commands.ts";
import { renderCliReference } from "../src/cli-reference.ts";
import { cliUsageText } from "../scripts/cli-usage.ts";

const page = join(import.meta.dir, "..", "..", "..", "docs", "CLI_REFERENCE.md");

describe("CLI reference", () => {
  const md = renderCliReference(cliUsageText());

  it("has one row per command", () => {
    const rows = [...md.matchAll(/^\| `([^`]+)` \|/gm)].map((m) => m[1]!);
    expect(rows).toEqual(Object.keys(CLI_COMMANDS).sort());
  });

  it("carries the usage text", () => {
    expect(md).toContain("Usage: memrain <command> [options]");
    expect(md).toContain("connect claude-code|codex --issuer URL");
  });

  it("matches the committed page (run bun scripts/gen-catalogs.ts)", () => {
    expect(readFileSync(page, "utf8")).toBe(md);
  });
});

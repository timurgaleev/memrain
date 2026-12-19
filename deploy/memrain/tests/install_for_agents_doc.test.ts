/**
 * INSTALL_FOR_AGENTS.md is the page an agent follows word for word to connect
 * a brain. Every canary marker names a step and sits right above the fenced
 * block that step runs; every `memrain` command and flag in those blocks
 * exists; every tool it names is a real tool; every relative link resolves.
 * Value: protects=an agent following the install contract never runs a command, flag or tool that does not exist;
 * fails_when=a canary block is moved or emptied, a command or tool is renamed, or a linked doc disappears;
 * why_new=new doc; seam=none
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CLI_COMMANDS } from "../src/cli-commands.ts";
import { commandAcceptsFlag } from "../src/cli-args.ts";
import { extractCliReferences } from "../src/core/skillpack/lint.ts";
import { OPERATIONS } from "../src/mcp/operations.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const FILE = join(ROOT, "INSTALL_FOR_AGENTS.md");
const md = readFileSync(FILE, "utf8");
const CANARIES = ["health", "local", "token", "connect", "claude-code-plugin", "codex", "verify"];

describe("INSTALL_FOR_AGENTS.md", () => {
  it("every canary sits right above a non-empty fenced block", () => {
    const found = [...md.matchAll(/<!-- install-canary:([a-z0-9-]+) -->\n```[a-z]*\n([\s\S]*?)```/g)].map((m) => [m[1]!, m[2]!.trim()] as const);
    expect(found.map(([id]) => id)).toEqual(CANARIES);
    for (const [id, body] of found) expect(`${id}: ${body.length > 0}`).toBe(`${id}: true`);
    expect([...md.matchAll(/install-canary:/g)].length).toBe(CANARIES.length);
  });

  it("names only memrain commands, subcommands and flags that exist", () => {
    const refs = extractCliReferences(md);
    expect(refs.length).toBeGreaterThan(3);
    for (const ref of refs) {
      expect(`${ref.command}: ${ref.command in CLI_COMMANDS}`).toBe(`${ref.command}: true`);
      for (const flag of ref.flags) {
        expect(`${ref.command} ${flag}: ${commandAcceptsFlag(ref.command, flag, ref.subcommand) !== false}`).toBe(`${ref.command} ${flag}: true`);
      }
    }
  });

  it("names only real tools", () => {
    const names = new Set(OPERATIONS.map((o) => o.name));
    for (const tool of ["whoami", "context_pack", "search", "query", "list_skills", "get_skill", "propose_jobs"]) {
      expect(md).toContain(`\`${tool}\``);
      expect(names.has(tool)).toBe(true);
    }
  });

  it("every relative link resolves", () => {
    for (const m of md.matchAll(/\]\((?!https?:|#)([^)#]+)/g)) {
      const target = join(dirname(FILE), m[1]!);
      expect(`${m[1]}: ${existsSync(target)}`).toBe(`${m[1]}: true`);
    }
  });
});

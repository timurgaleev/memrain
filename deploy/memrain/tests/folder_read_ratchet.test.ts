/**
 * Backstop for folder rules (core/folder-access.ts): every SQL read of a
 * content table carries a folder-aware predicate, or is listed in
 * fixtures/folder_read_ratchet.json. That list is the baseline recorded when
 * the rules landed (operator-only reads, writes, lineage bookkeeping, reads
 * whose predicate arrives through a variable); its entries were not reviewed
 * one by one. It may only shrink: a new unguarded read, or an edit to a listed
 * one, fails here until it brings its predicate or is added deliberately. The
 * folder-denied matrix (folder_rules_matrix.test.ts) is the proof.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { literalsOf, unguardedReads, unguardedReadsOf } from "./helpers/folder-read-scan.ts";

const BASELINE = new Set(JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "folder_read_ratchet.json"), "utf8")) as string[]);

describe("folder rule read ratchet", () => {
  it("every unguarded content read is in the baseline", () => {
    const fresh = unguardedReads().filter((r) => !BASELINE.has(r.key)).map((r) => `${r.key} (line ${r.line})`);
    expect(fresh).toEqual([]);
  });

  it("judges each query on its own text", () => {
    const open = "$" + "{";
    const code = [
      `const a = \`SELECT slug FROM pages p WHERE p.deleted_at IS NULL${open}andFolderPage("p.slug")}\`;`,
      "const b = `SELECT f.fact FROM entity_facts f JOIN pages p ON p.slug = f.entity_slug`;",
      "// const c = `SELECT slug FROM pages`;",
      "const d = \"SELECT 1 FROM wanted_links w WHERE memrain_slug_denied(w.source_id, w.target_slug, $1)\";",
      `const e = \`outer ${open}x ? \`SELECT 1 FROM chat_messages\` : ""} tail\`;`,
    ].join("\n");
    expect(literalsOf(code).length).toBe(4);
    expect(unguardedReadsOf("f.ts", code).map((r) => r.line)).toEqual([2, 5]);
  });
});

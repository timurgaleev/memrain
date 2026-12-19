/**
 * Regenerate docs/ERRORS.md, docs/TOOLS.md and docs/CLI_REFERENCE.md from the code.
 *
 *   bun scripts/gen-catalogs.ts
 *
 * Run it after adding or changing an error code (src/core/operation-error.ts
 * and its entry in src/core/operation-error-docs.ts) or a tool
 * (src/mcp/operations.ts). tests/error_catalog.test.ts and
 * tests/tool_catalog.test.ts fail until the pages match a fresh render; so
 * does tests/cli_reference.test.ts after a CLI command, flag or help line
 * changes.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderErrorCatalog } from "../src/core/operation-error-docs.ts";
import { renderToolCatalog } from "../src/mcp/tool-catalog.ts";
import { renderCliReference } from "../src/cli-reference.ts";
import { cliUsageText } from "./cli-usage.ts";

const docs = join(import.meta.dir, "..", "..", "..", "docs");

const pages = [
  ["ERRORS.md", renderErrorCatalog()],
  ["TOOLS.md", renderToolCatalog()],
  ["CLI_REFERENCE.md", renderCliReference(cliUsageText())],
] as const;
for (const [name, body] of pages) {
  writeFileSync(join(docs, name), body);
  console.log(`wrote docs/${name}`);
}

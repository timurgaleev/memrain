/**
 * A page whose body repeats the facts fence (a second begin/end pair of the
 * same brand, outside code) must not lose the facts of the second block: the
 * reconcile reads only one block, so it refuses instead of deleting the rows
 * the other block holds.
 * Value: protects=facts stored from a page whose fence was split in two survive the next write of that page;
 * fails_when=the reconcile projects only the first block and deletes the second block's rows.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { renderFactsFence, type ParsedFact } from "../src/core/facts-fence.ts";
import { reconcileFactsForPage } from "../src/core/facts-reconcile.ts";
import { hasRepeatedFenceMarker } from "../src/core/fence-shared.ts";

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-fence-repeat-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const row = (rowNum: number, claim: string): ParsedFact => ({ rowNum, claim, confidence: 1, active: true });

async function putAndReconcile(body: string) {
  const r = await putPage(storage, { slug: "people/alice-example", type: "person", markdown_body: body });
  return reconcileFactsForPage(storage, "people/alice-example", r.content_hash);
}

const live = async () => (await storage.engine().query<{ fact: string }>(
  `SELECT fact FROM entity_facts WHERE entity_slug = 'people/alice-example' AND forgotten_at IS NULL ORDER BY row_num`)).rows.map(r => r.fact);

describe("repeated facts fence", () => {
  it("keeps the second block's facts instead of deleting them", async () => {
    await putAndReconcile(`# Alice\n\n## Facts\n${renderFactsFence([row(1, "lives in Lisbon"), row(2, "works at Acme")])}\n`);
    expect(await live()).toEqual(["lives in Lisbon", "works at Acme"]);

    const split = `# Alice\n\n## Facts\n${renderFactsFence([row(1, "lives in Lisbon")])}\n\n## More\n${renderFactsFence([row(2, "works at Acme")])}\n`;
    const result = await putAndReconcile(split);
    expect(result.removed).toBe(0);
    expect(result.skipped).toBe("repeated_fence");
    expect(await live()).toEqual(["lives in Lisbon", "works at Acme"]);
  });

  it("counts a marker only on its own line outside fenced code", () => {
    const one = renderFactsFence([row(1, "a")]);
    expect(hasRepeatedFenceMarker(`${one}\n`, "facts")).toBe(false);
    expect(hasRepeatedFenceMarker(`${one}\n\n\`\`\`\n${one}\n\`\`\`\n`, "facts")).toBe(false);
    expect(hasRepeatedFenceMarker(`${one}\n\n${one}\n`, "facts")).toBe(true);
  });
});

/**
 * extract-atoms and propose-takes pick a few documents a run, but their
 * discovery read the full chunk text of EVERY live document first. A brain of
 * ~42k documents (a synced Drive) ran that statement into the statement
 * timeout, so both phases failed every quiet tick. Discovery now pages through
 * the newest documents and stops once it has enough.
 *
 * Value: protects=discovery work stays bounded by the page size, not the brain
 * size; fails_when=discovery goes back to one statement over every document;
 * why_new=synthesis_takes/atoms tests use a handful of documents, where an
 * unbounded read is invisible; seam=none
 * no_claim=row counts stand in for the prod statement timeout
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { contentHash16, extractAtomsPhase } from "../src/core/synthesis/atoms.ts";
import { proposeTakesPhase } from "../src/core/synthesis/takes.ts";
import type { Storage } from "../src/core/storage.ts";
import { countQueries } from "./helpers/query-count.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

setDefaultTimeout(120_000);

const DOCS = 300;
const BODY = "A note about the project and what was decided in the meeting. ".repeat(10);

for (const eng of storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"])) {
  describe(`synthesis discovery is bounded (${eng.name})`, () => {
    let storage: Storage;
    let close: () => Promise<void>;

    beforeAll(async () => {
      ({ storage, close } = await eng.open());
      await storage.engine().exec(`
        INSERT INTO documents (id, source_path, title, updated_at)
          SELECT 'doc-' || g, '/vault/n' || g || '.md', 'N' || g, now() - (g || ' minutes')::interval
            FROM generate_series(1, ${DOCS}) g;
        INSERT INTO chunks (id, document_id, chunk_index, content)
          SELECT 'c-' || g, 'doc-' || g, 0, '${BODY}' || g FROM generate_series(1, ${DOCS}) g;
      `);
    });

    afterAll(async () => {
      await close();
    });

    it("extract-atoms reads only the newest documents it needs", async () => {
      const e = storage.engine();
      const seen: string[] = [];
      const { result, maxRows } = await countQueries(e, () => extractAtomsPhase(e, {
        maxDocs: 2,
        llmFn: async (input) => {
          seen.push(String((input as { user?: string }).user ?? ""));
          return { text: "[]", modelId: "fake" };
        },
      }));
      expect(result.documentsScanned).toBe(2);
      expect(maxRows).toBeLessThan(DOCS);
      expect(seen.some((u) => u.includes(`${BODY}1`))).toBe(true);
    });

    it("extract-atoms pages past documents already scanned", async () => {
      const e = storage.engine();
      // The 150 newest are stamped as scanned at their current content.
      for (let g = 1; g <= 150; g++) {
        await e.query(
          `UPDATE documents SET frontmatter = jsonb_build_object('atoms_scan_hash', $1::text) WHERE id = $2`,
          [contentHash16(`${BODY}${g}`), `doc-${g}`],
        );
      }
      const seen: string[] = [];
      const r = await extractAtomsPhase(e, {
        maxDocs: 2,
        llmFn: async (input) => {
          seen.push(String((input as { user?: string }).user ?? ""));
          return { text: "[]", modelId: "fake" };
        },
      });
      expect(r.documentsScanned).toBe(2);
      expect(seen.some((u) => u.includes(`${BODY}151`))).toBe(true);
      expect(seen.some((u) => u.includes(`${BODY}1\n`) || u.endsWith(`${BODY}1`))).toBe(false);
    });

    it("propose-takes reads only the newest documents it needs", async () => {
      const e = storage.engine();
      const { result, maxRows } = await countQueries(e, () => proposeTakesPhase(e, {
        maxDocs: 2,
        llmFn: async () => ({ text: "[]", modelId: "fake" }),
      }));
      expect(result.documentsScanned).toBe(2);
      expect(maxRows).toBeLessThan(DOCS);
    });
  });
}

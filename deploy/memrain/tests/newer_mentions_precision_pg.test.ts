/**
 * "Newer mentions" lists documents dated after the entity page, compared at
 * full precision. The page's updated_at travels as a microsecond string; bound
 * as a bare timestamptz parameter, postgres-js re-serializes it through
 * `new Date(x)` and drops the microseconds, so a document written earlier in
 * the same millisecond counted as newer.
 *
 * Value: protects=a document older than the page is never listed as newer;
 * fails_when=the cut-off loses sub-millisecond precision; why_new=no test
 * covered readNewerMentions' document arm; seam=none
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readNewerMentions } from "../src/core/context/newer-mentions.ts";
import { entityId } from "../src/core/entities.ts";
import { putPage } from "../src/core/pages.ts";
import type { Storage } from "../src/core/storage.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

for (const eng of storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"])) {
  describe(`newer mentions precision (${eng.name})`, () => {
    let storage: Storage;
    let close: () => Promise<void>;

    beforeEach(async () => {
      ({ storage, close } = await eng.open());
    });

    afterEach(async () => {
      await close();
    });

    it("leaves out a document written earlier in the same millisecond", async () => {
      await putPage(storage, { slug: "people/ana", type: "person", title: "Ana", markdown_body: "Ana." });
      const e = storage.engine();
      await e.exec(`
        UPDATE pages SET updated_at = '2026-12-01T10:00:00.123456Z' WHERE slug = 'people/ana';
        INSERT INTO documents (id, source_path, title, updated_at)
          VALUES ('d-old', '/vault/old.md', 'Old', '2026-12-01T10:00:00.123400Z'),
                 ('d-new', '/vault/new.md', 'New', '2026-12-01T10:00:00.123500Z');
        INSERT INTO chunks (id, document_id, chunk_index, content)
          VALUES ('c-old', 'd-old', 0, 'about [[ana]]'), ('c-new', 'd-new', 0, 'about [[ana]]');
        INSERT INTO entities (id, type, name) VALUES ('${entityId("wikilink", "ana")}', 'wikilink', 'ana');
        INSERT INTO entity_mentions (chunk_id, entity_id, surface_form)
          VALUES ('c-old', '${entityId("wikilink", "ana")}', 'ana'), ('c-new', '${entityId("wikilink", "ana")}', 'ana');
      `);
      const out = await readNewerMentions(storage, "people/ana", { includeDocuments: true });
      expect(out.map((m) => m.slug).sort()).toEqual(["/vault/new.md"]);
    });
  });
}

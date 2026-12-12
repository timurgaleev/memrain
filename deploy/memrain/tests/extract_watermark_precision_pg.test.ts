/**
 * The extract watermark must clear a document with sub-millisecond updated_at.
 *
 * The stamp carries the read updated_at back as a full-microsecond string. A
 * `$1::timestamptz` parameter makes the postgres-js driver re-serialize it
 * through `new Date(x)`, which drops the microseconds: every stamp landed up to
 * 999µs below updated_at, `updated_at > entities_extracted_at` stayed true for
 * every document, and the nightly extract phase re-walked the whole brain until
 * it ran out its deadline.
 *
 * Value: protects=a stamped document is not re-extracted; fails_when=the stamp
 * loses sub-millisecond precision on either engine; why_new=extract_incremental
 * runs on PGLite only, whose driver keeps the string; seam=none
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { extractAll } from "../src/core/extract.ts";
import type { Storage } from "../src/core/storage.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

for (const eng of storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"])) {
  describe(`extract watermark precision (${eng.name})`, () => {
    let storage: Storage;
    let close: () => Promise<void>;

    beforeEach(async () => {
      ({ storage, close } = await eng.open());
      await storage.raw().exec(`
        INSERT INTO documents (id, source_path, title, frontmatter, updated_at) VALUES
          ('d1', '/vault/a.md', 'A', '{}'::jsonb, '2026-12-01T10:00:00.123456Z');
        INSERT INTO chunks (id, document_id, chunk_index, content) VALUES
          ('d1c0', 'd1', 0, 'see [[Foo]]');
      `);
    });

    afterEach(async () => {
      await close();
    });

    it("a stamped document with microsecond updated_at is not walked again", async () => {
      expect((await extractAll(storage)).documents).toBe(1);
      expect((await extractAll(storage)).documents).toBe(0);
    });
  });
}

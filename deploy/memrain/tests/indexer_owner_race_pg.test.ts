/**
 * Two sources index the same path at the same moment, on a real Postgres where
 * the two transactions do run at once. Each reads "no such document" before the
 * other commits, so only the condition on the conflicting write itself
 * (core/indexer-tx.ts) keeps the second from replacing the first one's text.
 * Skipped unless MEMRAIN_TEST_POSTGRES_URL points at a scratch database.
 */
import { expect, it, setDefaultTimeout } from "bun:test";
import { writeDocumentTransaction } from "../src/core/indexer-tx.ts";
import { registerSource } from "../src/core/sources.ts";
import { waitForLockWaiter } from "./helpers/pg-test-engine.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

setDefaultTimeout(60_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) {
  // Two connections are needed to race: Postgres only.
  if (name !== "Postgres") continue;
  // Value: protects=one source's document is never replaced by another source's text; fails_when=the update on conflict
  // drops its owner condition, or its empty result is not read as a refusal; why_new=only argued from the SQL; seam=none
  it("the second of two sources writing one new path is refused, and the first keeps its text", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      for (const id of ["one", "two"]) await registerSource(e, { id, kind: "other", pathPrefix: `/${id}/` });
      const database = (await e.query<{ d: string }>(`SELECT current_database() AS d`)).rows[0]!.d;
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let written!: () => void;
      const holding = new Promise<void>((r) => { written = r; });
      const write = (sourceId: string, afterWrite?: () => Promise<void>) => writeDocumentTransaction(
        db.storage,
        { documentId: "d", sourcePath: "/shared/a.md", title: sourceId, frontmatter: {}, sourceId, ...(afterWrite ? { afterWrite } : {}) },
        [{ text: `written by ${sourceId}`, entities: [] }],
      );
      const first = write("one", async () => { written(); await gate; });
      await holding;
      const second = write("two").then(() => "stored", (err: Error) => err.message);
      try {
        await waitForLockWaiter(database, "the second writer waits for the first");
      } finally {
        release();
      }
      await first;
      expect(await second).toContain("is owned by another source");
      expect((await e.query(`SELECT d.source_id, d.title, c.content FROM documents d JOIN chunks c ON c.document_id = d.id`)).rows)
        .toEqual([{ source_id: "one", title: "one", content: "written by one" }]);
    } finally {
      await db.close();
    }
  });
}

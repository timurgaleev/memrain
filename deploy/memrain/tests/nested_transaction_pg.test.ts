/**
 * A dated line in a page's text becomes an entry of its timeline on both
 * databases. The page's sync holds a transaction and each entry opens its own
 * inside it; on Postgres that was refused, and the entry silently skipped.
 *
 * Value: protects=dated lines reach the timeline on Postgres under their
 * page's own source, and one refused step inside a transaction does not take
 * the rest with it; fails_when=a transaction handle refuses transaction() or
 * joins without a savepoint, or an entry is stamped with another source;
 * why_new=timeline_body.test.ts runs on PGLite, which joins; seam=none
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { putPage } from "../src/core/pages.ts";
import type { Storage } from "../src/core/storage.ts";
import { syncBodyTimelineForPage } from "../src/core/timeline-body.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

setDefaultTimeout(30000);

for (const eng of storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"])) {
  describe(`a transaction inside a transaction (${eng.name})`, () => {
    let storage: Storage;
    let close: () => Promise<void>;

    beforeEach(async () => {
      ({ storage, close } = await eng.open());
    });

    afterEach(async () => {
      await close();
    });

    it("stores the dated lines of a page", async () => {
      await putPage(storage, { slug: "projects/apollo", type: "concept", title: "Apollo", markdown_body: "## Timeline\n- 2026-02-01 — Contract drafted\n- 2026-02-10 — Contract signed\n" });
      expect(await syncBodyTimelineForPage(storage, "projects/apollo")).toMatchObject({ derived: 2, added: 2 });
      expect(await syncBodyTimelineForPage(storage, "projects/apollo")).toMatchObject({ derived: 2, added: 0 });
    });

    it("gives each entry the source of its page", async () => {
      await storage.engine().query("INSERT INTO sources (id, kind, path_prefix) VALUES ('team', 'other', 'team:')");
      await putPage(storage, { slug: "projects/apollo", type: "concept", title: "Apollo", markdown_body: "## Timeline\n- 2026-02-01 — Contract drafted\n", source_id: "team" });
      await syncBodyTimelineForPage(storage, "projects/apollo");
      expect((await storage.engine().query("SELECT source_id FROM timeline_events")).rows).toEqual([{ source_id: "team" }]);
    });

    it("rolls the inner work back with the outer", async () => {
      const e = storage.engine();
      await e.exec("CREATE TABLE nested_tx (n int PRIMARY KEY)");
      await expect(e.transaction(async (tx) => {
        await tx.transaction((inner) => inner.query("INSERT INTO nested_tx VALUES (1)"));
        throw new Error("outer");
      })).rejects.toThrow("outer");
      expect((await e.query("SELECT n FROM nested_tx")).rows).toEqual([]);
    });

    // PGLite joins the open transaction, so there a refused statement ends the whole of it.
    it.skipIf(eng.name === "PGLite")("keeps the outer work when an inner statement is refused and caught", async () => {
      const e = storage.engine();
      await e.exec("CREATE TABLE nested_tx (n int PRIMARY KEY)");
      await e.transaction(async (tx) => {
        await tx.query("INSERT INTO nested_tx VALUES (1)");
        await tx.transaction((inner) => inner.query("INSERT INTO nested_tx VALUES (1)")).catch(() => undefined);
        await tx.transaction((inner) => inner.query("INSERT INTO nested_tx VALUES (2)"));
      });
      expect((await e.query("SELECT n FROM nested_tx ORDER BY n")).rows).toEqual([{ n: 1 }, { n: 2 }]);
    });
  });
}

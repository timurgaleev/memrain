/**
 * A write that lands between a merge's before-image and its re-keying: every
 * row the merge changes is in its record, so an undo gives all of them back.
 * On Postgres the late row comes from a second session and commits; PGLite
 * has one session, so there the row is written inside the merge's own
 * transaction, on every attempt.
 * Value: protects=merge undo is complete under concurrent writers; fails_when=a merge moves a row it did not
 * record; why_new=entity_merge_undo has no concurrent writer; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { mergePage, undoMergeRecord } from "../src/core/entity-merge.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { putPage } from "../src/core/pages.ts";
import type { Storage } from "../src/core/storage.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

setDefaultTimeout(120_000);

const lateFact = (q: Pick<Engine, "query">, n: number) => q.query(
  `INSERT INTO entity_facts (entity_slug, fact, source_slug, source_id, written_by) VALUES ('people/third', $1, 'people/stub', 'default', 'import')`, [`late ${n}`]);

/** `storage` whose merge transaction lets `late` run right after its before-image was read. */
function interleaved(storage: Storage, late: (tx: Engine) => Promise<unknown>): Storage {
  const real = storage.engine();
  const engine = new Proxy(real, {
    get(target, key) {
      if (key !== "transaction") {
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? v.bind(target) : v;
      }
      return (fn: (tx: Engine) => Promise<unknown>) => target.transaction((tx) => fn(new Proxy(tx, {
        get(t, k) {
          const v = Reflect.get(t, k) as unknown;
          if (k !== "query") return typeof v === "function" ? v.bind(t) : v;
          return async (sql: string, params?: unknown[]) => {
            const r = await t.query(sql, params);
            // The last table the before-image locks.
            if (sql.includes("FROM slug_aliases t") && sql.includes("FOR UPDATE")) await late(tx);
            return r;
          };
        },
      })));
    },
  });
  return new Proxy(storage, { get: (t, k) => {
    if (k === "engine") return () => engine;
    const v = Reflect.get(t, k) as unknown;
    return typeof v === "function" ? v.bind(t) : v;
  } });
}

for (const engine of storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"])) {
  describe(`a merge with a concurrent writer (${engine.name})`, () => {
    const facts = async (storage: Storage) => (await storage.engine().query<{ fact: string; source_slug: string }>(
      `SELECT fact, source_slug FROM entity_facts ORDER BY id`)).rows;

    it("changes no row it has not recorded", async () => {
      const { storage, close } = await engine.open();
      try {
        for (const slug of ["people/stub", "people/kept"]) await putPage(storage, { slug, title: slug, markdown_body: `Page ${slug}.` });
        await lateFact(storage.engine(), 0);
        let n = 0;
        if (engine.name === "PGLite") {
          // The row is there on every attempt, so the merge gives up and leaves everything as it was.
          await expect(mergePage(interleaved(storage, (tx) => lateFact(tx, ++n)), "people/stub", "people/kept")).rejects.toThrow(/kept changing/);
          expect(n).toBeGreaterThan(1);
          expect(await facts(storage)).toEqual([{ fact: "late 0", source_slug: "people/stub" }]);
          return;
        }
        const merged = await mergePage(interleaved(storage, async () => { if (n++ === 0) await lateFact(storage.engine(), 1); }), "people/stub", "people/kept");
        expect(merged.merged).toBe(true);
        expect((await facts(storage)).map((f) => f.source_slug)).toEqual(["people/kept", "people/kept"]);
        expect(await undoMergeRecord(storage, merged.merge_id!)).toMatchObject({ status: "undone" });
        expect((await facts(storage)).map((f) => f.source_slug)).toEqual(["people/stub", "people/stub"]);
      } finally {
        await close();
      }
    });
  });
}

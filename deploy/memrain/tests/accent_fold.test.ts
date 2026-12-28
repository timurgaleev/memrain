// A name written with accents and the same name typed without them are one word
// to search, in both directions, on rows written after migration 265 at once and
// on older rows as soon as the maintenance cycle rewrote them. Until then a word
// typed with its accents finds the old rows and the new ones.
import { describe, expect, it } from "bun:test";
import { ACCENT_REFOLD_KEY, accentRefoldPhase } from "../src/core/cycle/accent-refold.ts";
import { runPhase } from "../src/core/cycle/index.ts";
import { matchQueryFacts } from "../src/core/facts-query-match.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { foldAccents } from "../src/core/search/accent-fold.ts";
import { exactMatchIndices } from "../src/core/search/intent-weights.ts";
import {
  keywordAddressSearch, keywordIdentifierSearch, keywordSearch, keywordSearchAliasRequired, keywordSearchRelaxed, keywordSearchScored, termPageCounts,
} from "../src/core/search/keyword.ts";
import { NOOP_PROGRESS } from "../src/core/output/progress.ts";
import { missingFromResults } from "../src/core/search/term-evidence.ts";
import { titleArmChunkIds } from "../src/core/search/title-arm.ts";
import { isTitlePhraseMatch } from "../src/core/search/title-match.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { revertLaterThan } from "./helpers/migrations.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => String.fromCodePoint(from + i));
const LETTERS = [...range(0xc0, 0x24f), ...range(0x1e00, 0x1eff), "e\u0301", "и\u0306", "ё", "й", "ό", "한", "が", "naïve", "Straße", "plain"];

async function addPage(e: Engine, id: string, title: string, content: string) {
  await e.query("INSERT INTO documents(id, source_path, title) VALUES($1, $2, $3)", [id, `notes/${id}`, title]);
  await e.query("INSERT INTO chunks(id, document_id, chunk_index, content) VALUES($1, $2, 0, $3)", [`${id}_c0`, id, content]);
}

/** The vector a chunk got before migration 265. */
const RAW = `setweight(to_tsvector('simple', COALESCE(symbol_name, '') || ' ' || COALESCE(array_to_string(parent_symbol_path, ' '), '') || ' ' || COALESCE(doc_comment, '')), 'A')
  || setweight(to_tsvector('simple', COALESCE(content, '')), 'B')`;

async function addOldPage(e: Engine, id: string, title: string, content: string) {
  await addPage(e, id, title, content);
  await e.query(`UPDATE chunks SET search_vector = ${RAW} WHERE id = $1`, [`${id}_c0`]);
}
const place = async (e: Engine) => (await e.query<{ value: string }>("SELECT value FROM config WHERE key = $1", [ACCENT_REFOLD_KEY])).rows[0]?.value;
const quick = { batch: 2, pauseMs: 0 };

describe("foldAccents", () => {
  it("takes accents off Latin letters and leaves case and other scripts alone", () => {
    expect(foldAccents("José Müller, Łódź, Søren, Straße, Ægir")).toBe("Jose Muller, Lodz, Soren, Strasse, AEgir");
    expect(foldAccents("Андрей Ёлкин")).toBe("Андрей Ёлкин");
  });

  it("title, exact-name and missing-word checks see one word", () => {
    expect(isTitlePhraseMatch("jose garcia notes", "José García notes")).toBe(true);
    expect(exactMatchIndices([{ title: "José García", slugs: ["people/x"] }, { title: null, slugs: ["people/jose-garcia"] }], "José Garcia").size).toBe(2);
    expect(missingFromResults("jose garcia", [{ title: "José", content: "García signed" }] as never)).toEqual([]);
    expect(missingFromResults("josé garcía", [{ title: "Jose", content: "Garcia signed" }] as never)).toEqual([]);
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`accents in search (${name})`, () => {
  it("SQL and code fold every letter the same way", async () => {
    const db = await open();
    try {
      const rows = (await db.storage.engine().query<{ t: string; folded: string }>(
        "SELECT t, memrain_fold_accents(t) AS folded FROM unnest($1::text[]) t", [LETTERS])).rows;
      expect(rows.filter((r) => r.folded !== foldAccents(r.t))).toEqual([]);
      expect(rows).toHaveLength(LETTERS.length);
    } finally { await db.close(); }
  });

  it("finds an accented name typed plain and a plain name typed with accents; old rows once they are rewritten", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      // Rows stored before the migration, then the migration over them, which leaves them alone.
      await revertLaterThan(e, 265);
      await revertMigration(e, 265);
      await addPage(e, "accented", "José García", "José García signed the lease");
      await addPage(e, "cyrillic", "Андрей", "Андрей подписал договор");
      await runMigrations(e);
      await addPage(e, "plain", "Rene Muller", "Rene Muller sold the van");
      await e.query("INSERT INTO entity_facts(entity_slug, fact) VALUES('people/jose-garcia', 'José García leads the Zürich office'), ('people/rene', 'Rene Muller owns a van')");

      expect(await keywordSearch(e, "José García", 10)).toEqual(["accented_c0"]);
      expect(await keywordSearch(e, "René Müller", 10)).toEqual(["plain_c0"]);
      expect(await keywordSearch(e, "Андрей", 10)).toEqual(["cyrillic_c0"]);
      expect(await titleArmChunkIds(e, "jose garcia")).toEqual(["accented_c0"]);
      expect(await titleArmChunkIds(e, "René Müller")).toEqual(["plain_c0"]);
      expect((await matchQueryFacts(e, "jose garcia zurich")).map((f) => f.fact)).toEqual(["José García leads the Zürich office"]);
      expect((await matchQueryFacts(e, "René Müller van")).map((f) => f.fact)).toEqual(["Rene Muller owns a van"]);
      expect(await keywordSearch(e, "jose garcia", 10)).toEqual([]);

      expect(await accentRefoldPhase(e)).toEqual({ done: true, looked: 3, changed: 1 });
      expect(await keywordSearch(e, "jose garcia", 10)).toEqual(["accented_c0"]);
      expect(await keywordSearch(e, "José García", 10)).toEqual(["accented_c0"]);
      expect((await keywordSearchRelaxed(e, "garcia pineapple", 10)).map((r) => r.id)).toEqual(["accented_c0"]);

      // Back to the release before: it looks for the word as typed only.
      await revertLaterThan(e, 265);
      await revertMigration(e, 265);
      expect((await e.query<{ id: string }>("SELECT id FROM chunks WHERE search_vector @@ plainto_tsquery('simple', 'García')")).rows).toEqual([{ id: "accented_c0" }]);
      expect(await place(e)).toBeUndefined();
    } finally { await db.close(); }
  });

  it("every keyword path finds an accented word on a row in the old form and on one in the new", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const text = "Jörg Müller <jm77@depot.example> renewed SAP_ID_77 for the Zürich depot";
      await addOldPage(e, "old", "Depot", text);
      await addPage(e, "new", "Depot", text);
      const both = ["new_c0", "old_c0"];
      const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();
      const strict = await keywordSearchScored(e, "Müller Zürich depot", 10);
      expect(ids(strict)).toEqual(both);
      // The second form adds nothing to the rank: a row holds one of the two.
      expect(strict[0]!.score).toBe(strict[1]!.score);
      const plain = (await e.query<{ rank: number }>("SELECT ts_rank_cd(search_vector, plainto_tsquery('simple', 'muller zurich depot')) AS rank FROM chunks WHERE id = 'new_c0'")).rows[0]!;
      expect(strict[0]!.score).toBeCloseTo(plain.rank, 6);
      expect(ids(await keywordIdentifierSearch(e, "what about SAP_ID_77 at Müller", 10))).toEqual(both);
      expect((await keywordSearchAliasRequired(e, "Jörg Müller", ["Zürich"], 10)).sort()).toEqual(both);
      expect(ids(await keywordSearchRelaxed(e, "Müller pineapple", 10))).toEqual(both);
      expect(ids(await keywordAddressSearch(e, "email of Jörg Müller", 10))).toEqual(both);
      expect(await termPageCounts(e, ["Müller", "depot"], undefined)).toEqual(new Map([["Müller", 2], ["depot", 2]]));
      // Each word on its own: an old row may hold one with and one without its accents.
      await addOldPage(e, "mixed", "Van", "Jörg Muller sold the van");
      expect(await keywordSearch(e, "Jörg Müller van", 10)).toEqual(["mixed_c0"]);
      // A letter typed as base and mark, and a quote or a backslash in the text.
      expect((await keywordSearch(e, "Mu\u0308ller Zu\u0308rich", 10)).sort()).toEqual(both);
      expect((await keywordSearch(e, "Jörg's \\ 'Müller'", 10))).toEqual([]);
    } finally { await db.close(); }
  });

  it("a query without an accent stays the one it was", async () => {
    const db = await open();
    try {
      const r = await db.storage.engine().query<{ t: string }>(
        `SELECT t FROM unnest($1::text[]) t WHERE memrain_keyword_query(t) IS DISTINCT FROM plainto_tsquery('simple', t)
            OR memrain_keyword_query(t, true) IS DISTINCT FROM phraseto_tsquery('simple', t)`,
        [["jose garcia", "Андрей Ёлкин", "foo-bar a.b@c.example 'x' <b>", "", "한국"]]);
      expect(r.rows).toEqual([]);
    } finally { await db.close(); }
  });

  it("the cycle rewrites old rows in batches up to a cap, goes on where it stopped and then rests", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      for (let i = 0; i < 9; i++) await addOldPage(e, `p${i}`, `Note ${i}`, i % 3 === 0 ? "plain words" : "the Müller file");
      await addPage(e, "p9", "Note 9", "a new Müller file");
      await e.query("UPDATE documents SET updated_at = '2026-01-01'");
      const before = await e.query("SELECT id, content, source_id FROM chunks ORDER BY id");
      const found = async () => (await keywordSearch(e, "muller", 20)).length;
      const xmins = async () => (await e.query<{ x: string }>("SELECT xmin::text AS x FROM chunks ORDER BY id")).rows.map((r) => r.x);
      expect(await found()).toBe(1);

      // A cap of 3 leaves room for one batch of 2: p0 p1, then p2 p3.
      expect(await accentRefoldPhase(e, { ...quick, maxChanged: 3 })).toEqual({ done: false, looked: 4, changed: 2 });
      expect(await place(e)).toBe("after p3_c0");
      expect(await found()).toBe(3);
      expect(await accentRefoldPhase(e, { ...quick, maxLooked: 2 })).toEqual({ done: false, looked: 2, changed: 2 });
      // The rest; the row the trigger wrote is right already and is not written again.
      expect(await accentRefoldPhase(e, quick)).toEqual({ done: true, looked: 4, changed: 2 });
      expect(await found()).toBe(7);
      expect(await place(e)).toBe("done");

      const rows = await xmins();
      expect(await accentRefoldPhase(e, quick)).toEqual({ done: true, looked: 0, changed: 0 });
      expect(await xmins()).toEqual(rows);
      expect((await e.query("SELECT id, content, source_id FROM chunks ORDER BY id")).rows).toEqual(before.rows);
      expect((await e.query("SELECT 1 FROM documents WHERE updated_at <> '2026-01-01'")).rows).toEqual([]);
    } finally { await db.close(); }
  });

  it("stops between two batches when the run is cancelled or its lock is gone", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      for (let i = 0; i < 6; i++) await addOldPage(e, `p${i}`, `Note ${i}`, "the Müller file");
      let checks = 0;
      const lost = await runPhase(e, "accent-refold", () => accentRefoldPhase(e, quick), NOOP_PROGRESS, undefined, undefined, async () => ++checks <= 1);
      expect(lost).toMatchObject({ status: "fail", error: "phase stopped: lock_stolen" });
      expect(await place(e)).toBe("after p1_c0");

      const run = new AbortController();
      setTimeout(() => run.abort("aborted"), 200);
      const started = Date.now();
      const cut = await runPhase(e, "accent-refold", () => accentRefoldPhase(e, { batch: 2, pauseMs: 60_000 }), NOOP_PROGRESS, run.signal);
      expect(cut.status).toBe("fail");
      expect(cut.orphaned).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(await place(e)).toBe("after p3_c0");
      expect(await accentRefoldPhase(e, quick)).toEqual({ done: true, looked: 2, changed: 2 });
    } finally { await db.close(); }
  });
});

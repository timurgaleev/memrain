/**
 * Page merge and rename carry the provenance of facts (`entity_facts.source_slug`):
 * a fact extracted from the page, about any entity, names the page it can now
 * be read on, so it stays visible after a merge and is still erased with the
 * page after a rename.
 * Value: protects=facts taken from a merged page survive, and facts taken from a renamed page are erased with it;
 * fails_when=the re-key misses source_slug, a third entity's fact, a projected collision, or the undo record;
 * why_new=merge and rename tests only checked facts by entity; seam=none
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mergePage, undoMergeRecord } from "../src/core/entity-merge.ts";
import { deletePage, putPage, renamePage } from "../src/core/pages.ts";
import { purgeDeletedPages } from "../src/core/pages-purge.ts";
import { addFact, listFacts } from "../src/core/facts.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

setDefaultTimeout(60_000);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) {
  describe(`fact provenance follows the page (${name})`, () => {
    let db: Awaited<ReturnType<typeof open>>;
    const ACME = "companies/acme";
    beforeEach(async () => {
      db = await open();
      for (const slug of ["people/stub", "people/canon", ACME, "notes/x"]) {
        await putPage(db.storage, { slug, title: slug, markdown_body: `body of ${slug}` });
      }
    });
    afterEach(async () => { await db.close(); });

    const rows = async () => (await db.storage.engine().query(
      "SELECT id, entity_slug, fact, source_slug, superseded_by, forgotten_at, forgotten_cause, forgotten_reason FROM entity_facts ORDER BY id",
    )).rows;
    const claims = async (slug: string) => (await listFacts(db.storage, slug, {})).map((f) => f.fact).sort();
    async function role(entity: string, source: string | null, hash = "hash", rest: { until?: string } = {}): Promise<number> {
      const r = await db.storage.engine().query<{ id: number }>(
        `INSERT INTO entity_facts (entity_slug, fact, dimension, value, value_hash, source_slug, valid_until)
         VALUES ($1, 'leads the team', 'role', 'lead', $2, $3, $4::date) RETURNING id`, [entity, hash, source, rest.until ?? null],
      );
      return Number(r.rows[0]!.id);
    }
    const row = async (id: number) => (await db.storage.engine().query<{ source_slug: string | null; forgotten_cause: string | null; superseded_by: number | null }>(
      "SELECT source_slug, forgotten_cause, superseded_by::int AS superseded_by FROM entity_facts WHERE id = $1", [id])).rows[0]!;

    it("a merge keeps the facts taken from the folded page, also after that page is purged", async () => {
      const s = db.storage;
      await addFact(s, { entity_slug: "people/stub", fact: "Ana leads the Berlin team", source_slug: "people/stub" });
      await addFact(s, { entity_slug: ACME, fact: "Acme pays Ana monthly", source_slug: "people/stub" });
      const pre = await rows();
      const merged = await mergePage(s, "people/stub", "people/canon");
      expect(merged.merged).toBe(true);
      expect(await claims("people/canon")).toEqual(["Ana leads the Berlin team"]);
      expect(await claims(ACME)).toEqual(["Acme pays Ana monthly"]);

      expect((await undoMergeRecord(s, merged.merge_id!)).status).toBe("undone");
      expect(await rows()).toEqual(pre);

      await mergePage(s, "people/stub", "people/canon");
      await s.engine().query("UPDATE pages SET deleted_at = NOW() - interval '400 days' WHERE slug = 'people/stub'");
      expect((await purgeDeletedPages(s.engine())).facts_retired).toBe(0);
      expect(await claims(ACME)).toEqual(["Acme pays Ana monthly"]);
    });

    it("a merge retires what would collide once both the entity and the source moved, and undo puts it back", async () => {
      const s = db.storage;
      const kept = await role("people/canon", "people/canon");
      const both = await role("people/stub", "people/stub");
      const acmeKept = await role(ACME, "people/canon");
      const acmeMoved = await role(ACME, "people/stub");
      const other = await role(ACME, "people/stub", "other hash");
      const history = await role(ACME, "people/stub", "hash", { until: "2024-01-01" });
      const pre = await rows();
      const merged = await mergePage(s, "people/stub", "people/canon");
      expect(merged.moved?.facts_retired).toBe(2);
      const retired = (by: number) => ({ source_slug: "people/canon", forgotten_cause: "supersede", superseded_by: by });
      const live = { source_slug: "people/canon", forgotten_cause: null, superseded_by: null };
      expect(await row(both)).toEqual(retired(kept));
      expect(await row(acmeMoved)).toEqual(retired(acmeKept));
      for (const id of [kept, acmeKept, other, history]) expect(await row(id)).toEqual(live);
      expect((await undoMergeRecord(s, merged.merge_id!)).status).toBe("undone");
      expect(await rows()).toEqual(pre);
    });

    it("undo refuses, changing nothing, when another entity's re-keyed fact changed since", async () => {
      const s = db.storage;
      const id = await role(ACME, "people/stub");
      const merged = await mergePage(s, "people/stub", "people/canon");
      await s.engine().query("UPDATE entity_facts SET confidence = 0.1 WHERE id = $1", [id]);
      const after = await rows();
      const undo = await undoMergeRecord(s, merged.merge_id!);
      expect(undo.status).toBe("refused");
      if (undo.status === "refused") expect(undo.drift).toEqual({ entity_facts: 1 });
      expect(await rows()).toEqual(after);
    });

    it("a merge leaves another source's facts alone", async () => {
      const s = db.storage;
      await s.engine().query("INSERT INTO sources (id, kind, path_prefix) VALUES ('other', 'other', 'other:a')");
      const id = await role(ACME, "people/stub");
      await s.engine().query("UPDATE entity_facts SET source_id = 'other' WHERE id = $1", [id]);
      await mergePage(s, "people/stub", "people/canon");
      expect((await row(id)).source_slug).toBe("people/stub");
    });

    it("a renamed page's facts are hidden with it and erased by its purge", async () => {
      const s = db.storage;
      await addFact(s, { entity_slug: ACME, fact: "Acme is codenamed Falcon", source_slug: "notes/x" });
      expect((await renamePage(s, "notes/x", "notes/y")).renamed).toBe(true);
      expect(await claims(ACME)).toEqual(["Acme is codenamed Falcon"]);
      await deletePage(s, "notes/y");
      expect(await claims(ACME)).toEqual([]);
      await s.engine().query("UPDATE pages SET deleted_at = NOW() - interval '400 days' WHERE slug = 'notes/y'");
      expect((await purgeDeletedPages(s.engine())).facts_retired).toBe(1);
      expect(await claims(ACME)).toEqual([]);
    });

    it("a rename onto a slug old facts still name retires the duplicate", async () => {
      const s = db.storage;
      const old = await role(ACME, "notes/y");
      const moving = await role(ACME, "notes/x");
      expect((await renamePage(s, "notes/x", "notes/y")).renamed).toBe(true);
      expect(await row(moving)).toEqual({ source_slug: "notes/y", forgotten_cause: "supersede", superseded_by: old });
      expect(await row(old)).toEqual({ source_slug: "notes/y", forgotten_cause: null, superseded_by: null });
    });
  });
}

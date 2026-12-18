/**
 * `memrain facts relink`: facts stored under a one-word key no page backs move
 * to the one page the key names (strict: redirect, basename, alias), or are
 * held on the page they came from with the name in the claim, through preview,
 * an apply pinned to the preview's hash, and a receipt whose undo restores
 * exactly. Ambiguous keys, fence rows, the owner's page and pages of another
 * source are never targets; the total fact count never changes.
 *
 * Value: protects=existing facts reaching the right person without deleting
 * any or crossing a source fence; fails_when=an apply lands after the facts
 * changed, a fact is lost or duplicated, two candidates are arbitrated, an
 * owner-only source's fact lands on a shared page, or an undo leaves a row
 * other than it was; why_new=extraction stops new one-word keys only; seam=none.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { applyFactsRelink, previewFactsRelink, undoFactsRelink } from "../src/core/facts-relink.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(120_000);

const saved = process.env["MEMRAIN_OWNER_ENTITY"];

async function fact(e: Engine, entity: string, text: string, sourceSlug: string | null, opts: { source?: string; rowNum?: number } = {}): Promise<number> {
  const r = await e.query<{ id: number }>(
    `INSERT INTO entity_facts (entity_slug, fact, source_slug, source_id, written_by, row_num, source_markdown_slug)
     VALUES ($1, $2, $3, $4, 'facts-extract', $5, $6) RETURNING id`,
    [entity, text, sourceSlug, opts.source ?? "default", opts.rowNum ?? null, opts.rowNum === undefined ? null : sourceSlug],
  );
  return Number(r.rows[0]!.id);
}

async function seed(storage: Storage) {
  const e = storage.engine();
  await putPage(storage, { slug: "people/igor-petrov", type: "person", title: "Igor Petrov", markdown_body: "Igor.", compiled_truth: { aliases: ["Igor"] } });
  await putPage(storage, { slug: "people/max-power", type: "person", title: "Max Power", markdown_body: "Max.", compiled_truth: { aliases: ["Max"] } });
  await putPage(storage, { slug: "people/max-mustermann", type: "person", title: "Max Mustermann", markdown_body: "Max.", compiled_truth: { aliases: ["Max"] } });
  await putPage(storage, { slug: "people/robin", type: "person", title: "Robin Hale", markdown_body: "Me.", compiled_truth: { aliases: ["Rob"] } });
  await putPage(storage, { slug: "meetings/m1", type: "meeting", markdown_body: "Igor, Anna, Max and Rob met." });
  await registerSource(e, { id: "inbox", kind: "mailbox", pathPrefix: "/inbox" });
  await e.query(`UPDATE sources SET owner_only = true WHERE id = 'inbox'`);
  await putPage(storage, { slug: "mail/inbox/t1", type: "connector-mail", allowAdHocType: true, markdown_body: "Igor signed.", source_id: "inbox" });
  await putPage(storage, { slug: "people/zed", type: "person", title: "Zed", markdown_body: "Zed." });
  return {
    igor: await fact(e, "people/igor", "Leads the data team.", "meetings/m1"),
    tea: await fact(e, "people/anna", "Likes green tea.", "meetings/m1"),
    office: await fact(e, "people/anna", "Anna runs the Berlin office.", "meetings/m1"),
    chess: await fact(e, "people/max", "Plays chess.", "meetings/m1"),
    signed: await fact(e, "people/igor", "Signed the contract.", "mail/inbox/t1", { source: "inbox" }),
    roadmap: await fact(e, "people/rob", "Owns the roadmap.", "meetings/m1"),
    fenced: await fact(e, "people/igor", "Fence row.", "meetings/m1", { rowNum: 1 }),
    ghost: await fact(e, "people/ghost", "Was there.", "notes/gone"),
    backed: await fact(e, "people/igor-petrov", "Speaks Russian.", "meetings/m1"),
    // A one-word key a page backs in another source is a real link (slugs are unique brain-wide): never moved.
    crossBacked: await fact(e, "people/zed", "Zed replied.", "mail/inbox/t1", { source: "inbox" }),
  };
}

const snapshot = async (e: Engine) => (await e.query(
  `SELECT id, entity_slug, fact, source_id, source_slug, context, visibility, forgotten_at, row_num FROM entity_facts ORDER BY id`)).rows;
const where = async (e: Engine, id: number) => (await e.query<{ entity_slug: string; fact: string; source_id: string; emb: boolean }>(
  `SELECT entity_slug, fact, source_id, embedding IS NOT NULL AS emb FROM entity_facts WHERE id = $1`, [id])).rows[0]!;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`facts relink (${name})`, () => {
  it("previews moves by the strict rules, refuses a changed preview, applies with the sum preserved and undoes exactly", async () => {
    process.env["MEMRAIN_OWNER_ENTITY"] = "people/robin";
    const db = await open();
    const e = db.storage.engine();
    try {
      const ids = await seed(db.storage);
      await e.query(`UPDATE entity_facts SET embedding = $1::vector WHERE id = ANY($2::bigint[])`,
        [JSON.stringify(Array.from({ length: 1024 }, () => 0.01)), [ids.tea, ids.office]]);
      const original = await snapshot(e);

      const p = await previewFactsRelink(e);
      expect(p.moves.map((m) => [m.id, m.source_id, m.to, m.fact_after, m.held])).toEqual([
        [ids.igor, "default", "people/igor-petrov", "Leads the data team.", false],
        [ids.tea, "default", "meetings/m1", "Anna: Likes green tea.", true],
        [ids.office, "default", "meetings/m1", "Anna runs the Berlin office.", true],
        // An owner-only source's fact stays in its source: the shared people/igor-petrov is not a candidate there.
        [ids.signed, "inbox", "mail/inbox/t1", "Igor: Signed the contract.", true],
      ]);
      expect(p.skipped).toEqual({ ambiguous: 1, owner_name: 1, fenced: 1, no_source_page: 1 });
      expect(p.ambiguous).toEqual([{ source_id: "default", key: "people/max", candidates: ["people/max-mustermann", "people/max-power"], facts: 1 }]);
      const count = (entity: string, source = "default") => p.entities.find((x) => x.entity_slug === entity && x.source_id === source);
      expect(count("people/igor")).toEqual({ source_id: "default", entity_slug: "people/igor", before: 2, after: 1 });
      expect(count("people/igor-petrov")).toEqual({ source_id: "default", entity_slug: "people/igor-petrov", before: 1, after: 2 });
      expect(count("people/anna")).toEqual({ source_id: "default", entity_slug: "people/anna", before: 2, after: 0 });
      expect(count("mail/inbox/t1", "inbox")).toEqual({ source_id: "inbox", entity_slug: "mail/inbox/t1", before: 0, after: 1 });
      expect(p.entities.reduce((n, x) => n + x.before, 0)).toBe(p.entities.reduce((n, x) => n + x.after, 0));

      // Facts that change after the preview refuse the apply; nothing moves.
      const late = await fact(e, "people/igor", "Joined in May.", "meetings/m1");
      await expect(applyFactsRelink(e, p.plan_hash, "test")).rejects.toMatchObject({ code: "preview_changed" });
      await expect(applyFactsRelink(e, "nothex", "test")).rejects.toMatchObject({ code: "expect_required" });
      expect((await snapshot(e)).filter((r) => Number((r as { id: number }).id) !== late)).toEqual(original);
      await e.query(`UPDATE entity_facts SET entity_slug = 'people/igor-petrov' WHERE id = $1`, [late]);
      const beforeApply = await snapshot(e);
      const total = Number((await e.query<{ n: string }>(`SELECT count(*) AS n FROM entity_facts`)).rows[0]!.n);

      const fresh = await previewFactsRelink(e);
      const r = await applyFactsRelink(e, fresh.plan_hash, "test");
      expect(r.receipt).toMatch(/^fr_[0-9a-f]{16}$/);
      expect(Number((await e.query<{ n: string }>(`SELECT count(*) AS n FROM entity_facts`)).rows[0]!.n)).toBe(total);
      expect(await where(e, ids.igor)).toEqual({ entity_slug: "people/igor-petrov", fact: "Leads the data team.", source_id: "default", emb: false });
      // A rewritten claim loses its embedding (the cycle embeds the new text); an unchanged one keeps it.
      expect(await where(e, ids.tea)).toEqual({ entity_slug: "meetings/m1", fact: "Anna: Likes green tea.", source_id: "default", emb: false });
      expect(await where(e, ids.office)).toEqual({ entity_slug: "meetings/m1", fact: "Anna runs the Berlin office.", source_id: "default", emb: true });
      expect(await where(e, ids.signed)).toEqual({ entity_slug: "mail/inbox/t1", fact: "Igor: Signed the contract.", source_id: "inbox", emb: false });
      for (const id of [ids.chess, ids.roadmap, ids.fenced, ids.ghost]) expect((await where(e, id)).entity_slug).toMatch(/^people\/(max|rob|igor|ghost)$/);
      expect(await where(e, ids.crossBacked)).toEqual({ entity_slug: "people/zed", fact: "Zed replied.", source_id: "inbox", emb: false });
      expect((await e.query(`SELECT state, actor FROM fact_relink_receipts WHERE id = $1`, [r.receipt])).rows).toEqual([{ state: "applied", actor: "test" }]);
      expect((await previewFactsRelink(e)).moves).toEqual([]);

      const undone = await undoFactsRelink(e, r.receipt!);
      expect(undone.restored).toBe(4);
      // Key, text, source and every other column but the embedding are as before (a cleared embedding is re-made by the cycle).
      expect(await snapshot(e)).toEqual(beforeApply);
      expect((await e.query(`SELECT state FROM fact_relink_receipts WHERE id = $1`, [r.receipt])).rows).toEqual([{ state: "undone" }]);
      await expect(undoFactsRelink(e, r.receipt!)).rejects.toMatchObject({ code: "receipt_undone" });
      await expect(undoFactsRelink(e, "fr_0000000000000000")).rejects.toMatchObject({ code: "receipt_not_found" });

      // An undo refuses, changing nothing, once a moved row no longer holds what the relink wrote.
      const second = await applyFactsRelink(e, (await previewFactsRelink(e)).plan_hash, "test");
      await e.query(`UPDATE entity_facts SET fact = 'Leads the platform team.' WHERE id = $1`, [ids.igor]);
      const held = await snapshot(e);
      await expect(undoFactsRelink(e, second.receipt!)).rejects.toMatchObject({ code: "undo_changed" });
      expect(await snapshot(e)).toEqual(held);
    } finally {
      if (saved === undefined) delete process.env["MEMRAIN_OWNER_ENTITY"];
      else process.env["MEMRAIN_OWNER_ENTITY"] = saved;
      await db.close();
    }
  });

  // Value: protects=an undo never brings a claim back live under a key where it was withdrawn after the relink;
  // fails_when=undo moves the row back by UPDATE, which the insert-time withdrawal trigger never sees; why_new=undo is new; seam=none
  it("refuses an undo, changing nothing, when the claim was withdrawn at its old key after the relink", async () => {
    process.env["MEMRAIN_OWNER_ENTITY"] = "people/robin";
    const db = await open();
    const e = db.storage.engine();
    try {
      const ids = await seed(db.storage);
      const r = await applyFactsRelink(e, (await previewFactsRelink(e)).plan_hash, "test");
      expect(r.moves.some((m) => m.id === ids.igor)).toBe(true);
      await e.query(
        `INSERT INTO fact_withdrawals (source_id, visibility, entity_slug, claim_key)
         SELECT source_id, visibility, 'people/igor', memrain_fact_claim_key(fact) FROM entity_facts WHERE id = $1`, [ids.igor]);
      const held = await snapshot(e);
      await expect(undoFactsRelink(e, r.receipt!)).rejects.toMatchObject({ code: "undo_changed" });
      expect(await snapshot(e)).toEqual(held);
    } finally {
      if (saved === undefined) delete process.env["MEMRAIN_OWNER_ENTITY"];
      else process.env["MEMRAIN_OWNER_ENTITY"] = saved;
      await db.close();
    }
  });

  it("moves only people/<one-word> keys: bare project, company and name keys and the owner's first name stay (the common shape)", async () => {
    process.env["MEMRAIN_OWNER_ENTITY"] = "people/ora-lee";
    const db = await open();
    const e = db.storage.engine();
    try {
      await putPage(db.storage, { slug: "people/ora-lee", type: "person", title: "Ora Lee", markdown_body: "Me.", compiled_truth: { aliases: ["Émile"] } });
      await putPage(db.storage, { slug: "people/igor-petrov", type: "person", title: "Igor Petrov", markdown_body: "Igor.", compiled_truth: { aliases: ["Igor"] } });
      await putPage(db.storage, { slug: "meetings/m1", type: "meeting", markdown_body: "Igor, Anna and Ora met about Memrain and Northwind." });
      // Most one-word keys in a real brain are projects, companies and products, and the owner's own name: none move.
      const bare: number[] = [];
      for (const [key, n] of [["memrain", 3], ["northwind", 2], ["ora", 2], ["igor", 2]] as const) {
        for (let i = 0; i < n; i++) bare.push(await fact(e, key, `${key} claim ${i}.`, "meetings/m1"));
      }
      const company = await fact(e, "companies/acme", "Acme raised a round.", "meetings/m1");
      const ownerName = await fact(e, "people/ora", "Booked the venue.", "meetings/m1");
      // The owner's alias "Émile" is stored as "émile"; the key is the folded slug.
      const ownerAlias = await fact(e, "people/emile", "Paid the deposit.", "meetings/m1");
      const igor1 = await fact(e, "people/igor", "Leads the data team.", "meetings/m1");
      const igor2 = await fact(e, "people/igor", "Speaks Russian.", "meetings/m1");
      const anna = await fact(e, "people/anna", "Likes green tea.", "meetings/m1");

      const p = await previewFactsRelink(e);
      expect(p.moves.map((m) => [m.id, m.from, m.to, m.held])).toEqual([
        [igor1, "people/igor", "people/igor-petrov", false],
        [igor2, "people/igor", "people/igor-petrov", false],
        [anna, "people/anna", "meetings/m1", true],
      ]);
      expect(p.skipped).toEqual({ owner_name: 2 });
      const moved = new Set(p.moves.map((m) => m.id));
      for (const id of [...bare, company, ownerName, ownerAlias]) expect(moved.has(id)).toBe(false);
      expect(p.entities.map((x) => x.entity_slug).sort()).toEqual(["meetings/m1", "people/anna", "people/igor", "people/igor-petrov"]);
    } finally {
      if (saved === undefined) delete process.env["MEMRAIN_OWNER_ENTITY"];
      else process.env["MEMRAIN_OWNER_ENTITY"] = saved;
      await db.close();
    }
  });
});

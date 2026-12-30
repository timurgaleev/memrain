/**
 * Finding the page behind a document must go by key.
 *
 * Matching only a path built from the page row read every page of the source
 * for every document. On a brain with 28,000 pages list_takes, takes_scorecard
 * and the calibration-profile phase hit the 30 s statement timeout, and a
 * search with slug_prefix or min_trust took over 30 s. Recording what a concept
 * page was built from looked up the page of every atom once per recorded ref:
 * it always timed out, so the concept was paid for again every night.
 *
 * Value: protects=takes reads, trust tiers and page filters finish on a large
 * brain and keep their answers; fails_when=a lookup reads all pages of a source
 * per document, or the key stops matching the built path; why_new=the other
 * tests use a handful of pages, where every plan is fast; seam=none
 * no_claim=rows read only, the prod timeout itself is not reproduced
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { Storage } from "../src/core/storage.ts";
import { documentPageSlugsSql, mirrorPageSlugSql } from "../src/core/model-read-opt-out.ts";
import { PAGE_MIRROR_PATH_SQL, PAGE_TRUTH_PATH_SQL } from "../src/core/page-index.ts";
import { recordConceptPageRefs } from "../src/core/folder-rules.ts";
import { pageFilterClauses } from "../src/core/search/filters.ts";
import { takeOwnerSourceSql } from "../src/core/synthesis/takes-owner.ts";
import { documentRankSql } from "../src/core/trust-tier.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

setDefaultTimeout(120_000);

const PAGES = 2_000;

/** Rows of `pages` (under `alias`) the query looked at, kept or filtered out. */
async function pagesRead(storage: Storage, alias: string, sql: string, params: unknown[] = []): Promise<number> {
  const { rows } = await storage.engine().query<{ "QUERY PLAN": unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
  const raw = rows[0]!["QUERY PLAN"];
  const plan = (typeof raw === "string" ? JSON.parse(raw) : raw) as { Plan: Record<string, any> }[];
  let read = -1;
  const walk = (node: Record<string, any>): void => {
    if (node["Alias"] === alias && node["Relation Name"] === "pages") {
      read = Math.max(read, 0) + (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"];
    }
    for (const child of node["Plans"] ?? []) walk(child);
  };
  walk(plan[0]!.Plan);
  return read;
}

for (const eng of storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"])) {
  describe(`page lookup of a document (${eng.name})`, () => {
    let storage: Storage;
    let close: () => Promise<void>;

    beforeAll(async () => {
      ({ storage, close } = await eng.open());
      const e = storage.engine();
      await e.exec(`
        INSERT INTO sources (id, kind, path_prefix) VALUES ('work', 'other', '__work__') ON CONFLICT DO NOTHING;
        INSERT INTO pages (slug, source_id, type, title, markdown_body, content_hash, deleted_at)
          SELECT s || '-n/p' || i, s, 'note', 'P', 'x', 'h', CASE WHEN i % 10 = 0 THEN now() END
            FROM generate_series(1, ${PAGES}) i, unnest(ARRAY['default', 'work']) s;
        INSERT INTO documents (id, source_path, title, source_id)
          SELECT s || '|' || scheme || '|' || i,
                 scheme || CASE s WHEN 'default' THEN '' ELSE s || '/' END || s || '-n/p' || i, 'P', s
            FROM generate_series(1, 20) i, unnest(ARRAY['default', 'work']) s,
                 unnest(ARRAY['page://', 'page-truth://']) scheme;
        UPDATE pages SET trust_tier = 'agent' WHERE slug LIKE '%-n/p1';
        INSERT INTO documents (id, source_path, title, source_id)
          SELECT s || '|file' || ext || '|1', s || '-n/p1' || ext, 'P', s
            FROM unnest(ARRAY['default', 'work']) s, unnest(ARRAY['', '.md', '.markdown']) ext;
        INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, kind, weight, status, model_id)
          SELECT id, id, 'h', 'v1', 'claim', 'judgment', 0.5, 'queued', 'fake' FROM documents WHERE id LIKE '%|page%';
        ANALYZE pages;
        ANALYZE documents;
        ANALYZE synth_takes;
      `);
    });

    afterAll(async () => {
      await close();
    });

    it("gives a take the source of its page, and no owner once that page is deleted", async () => {
      const { rows } = await storage.engine().query<{ source_ref: string; owner: string | null }>(
        `SELECT t.source_ref, ${takeOwnerSourceSql("t")} AS owner FROM synth_takes t`,
      );
      expect(rows.length).toBe(80);
      for (const r of rows) {
        const [source, , i] = r.source_ref.split("|");
        expect({ ref: r.source_ref, owner: r.owner }).toEqual({ ref: r.source_ref, owner: Number(i) % 10 === 0 ? null : source! });
      }
    });

    it("reads one page per take", async () => {
      const read = await pagesRead(storage, "take_mirrored_page", `SELECT ${takeOwnerSourceSql("t")} FROM synth_takes t`);
      // -1 when the plan has no such lookup. The index of deleted pages holds none for most takes, so it may read none.
      expect(read).toBeGreaterThanOrEqual(0);
      expect(read).toBeLessThanOrEqual(80);
    });

    it("ranks a document by its page, whichever path form names it, reading only that page", async () => {
      const e = storage.engine();
      const sql = `SELECT d.id, (${documentRankSql("d")})::int AS rank FROM documents d WHERE d.id LIKE '%|%' ORDER BY d.id`;
      const { rows } = await e.query<{ id: string; rank: number }>(sql);
      expect(rows.length).toBe(86);
      // Page p1 of each source is agent tier, every other page is the owner's.
      for (const r of rows) expect({ id: r.id, rank: r.rank }).toEqual({ id: r.id, rank: r.id.endsWith("|1") ? 1 : 3 });
      const read = await pagesRead(storage, "p", sql);
      expect(read).toBeGreaterThan(0);
      expect(read).toBeLessThanOrEqual(86);
    });

    it("ranks a document the same in the database function, reading only its page", async () => {
      const { rows, read } = await storage.engine().transaction(async (tx) => {
        const ranks = await tx.query<{ id: string; sql: number; fn: number }>(
          `SELECT d.id, (${documentRankSql("d")})::int AS sql, memrain_document_trust_rank(d.id) AS fn FROM documents d WHERE d.id LIKE '%|%'`,
        );
        const stats = "SELECT (seq_tup_read + idx_tup_fetch)::int AS n FROM pg_stat_xact_user_tables WHERE relname = 'pages'";
        const before = (await tx.query<{ n: number }>(stats)).rows[0]!.n;
        await tx.query("SELECT memrain_document_trust_rank(d.id) FROM documents d WHERE d.id LIKE '%|%'");
        return { rows: ranks.rows, read: (await tx.query<{ n: number }>(stats)).rows[0]!.n - before };
      });
      expect(rows.length).toBe(86);
      for (const r of rows) expect({ id: r.id, rank: r.fn }).toEqual({ id: r.id, rank: r.sql });
      expect(read).toBeGreaterThan(0);
      // The page itself and memrain_page_trust_rank's own read of it.
      expect(read).toBeLessThanOrEqual(2 * 86);
    });

    it("never narrows the path match, whatever the source, slug or path form", async () => {
      // Every pair of an odd page and an odd document the path match accepts must keep its key.
      const { rows } = await storage.engine().query<{ matched: number; lost: number }>(
        `WITH src(id) AS (SELECT unnest(ARRAY['default', 'a', 'c++', 'a/b', 'my.source', 'Ünï'])),
              slug(s) AS (SELECT unnest(ARRAY['x', 'a/x', 'a/a/x', 'x.md', 'x.markdown', 'page://x', 'page://a/x', 'page-truth://x', 'default/x', 'Ä/ß😀', '😀', 'X', 'c++/x', ''])),
              p AS (SELECT src.id AS source_id, slug.s AS slug FROM src, slug),
              path(v) AS (SELECT DISTINCT unnest(ARRAY[
                CASE WHEN source_id = 'default' THEN 'page://' || slug ELSE 'page://' || source_id || '/' || slug END,
                CASE WHEN source_id = 'default' THEN 'page-truth://' || slug ELSE 'page-truth://' || source_id || '/' || slug END,
                slug, slug || '.md', slug || '.markdown']) FROM p),
              d AS (SELECT path.v AS source_path, s.id AS source_id FROM path, (SELECT id FROM src UNION ALL SELECT NULL) s)
         SELECT count(*)::int AS matched, count(*) FILTER (WHERE (p.slug IN (${documentPageSlugsSql("d")})) IS NOT TRUE)::int AS lost
           FROM d JOIN p ON p.source_id = COALESCE(d.source_id, 'default')
            AND d.source_path IN (${PAGE_MIRROR_PATH_SQL}, ${PAGE_TRUTH_PATH_SQL}, p.slug, p.slug || '.md', p.slug || '.markdown')`,
      );
      expect(rows[0]!.matched).toBeGreaterThan(400);
      expect(rows[0]!.lost).toBe(0);
    });

    it("never narrows the mirror path match either", async () => {
      const { rows } = await storage.engine().query<{ matched: number; lost: number }>(
        `WITH p AS (SELECT i AS source_id, s AS slug
                      FROM unnest(ARRAY['default', 'a', 'c++', 'a/b', 'Ünï']) i,
                           unnest(ARRAY['x', 'a/x', 'a/a/x', 'x.md', 'page://x', 'page://a/x', 'default/x', 'Ä/ß😀', 'c++/x', '']) s),
              d AS (SELECT unnest(ARRAY[${PAGE_MIRROR_PATH_SQL}, ${PAGE_TRUTH_PATH_SQL}]) AS source_path, p.source_id FROM p)
         SELECT count(*)::int AS matched, count(*) FILTER (WHERE (p.slug = ${mirrorPageSlugSql("d")}) IS NOT TRUE)::int AS lost
           FROM d JOIN p ON p.source_id = d.source_id AND d.source_path IN (${PAGE_MIRROR_PATH_SQL}, ${PAGE_TRUTH_PATH_SQL})`,
      );
      expect(rows[0]!.matched).toBeGreaterThanOrEqual(100);
      expect(rows[0]!.lost).toBe(0);
    });

    it("records what a concept page was built from, looking up each atom's page once", async () => {
      const { rows, read } = await storage.engine().transaction(async (tx) => {
        await tx.exec(`
          INSERT INTO synth_concepts (concept_slug, title, narrative, model_id) VALUES ('topic', 'Topic', 'n', 'fake');
          INSERT INTO synth_atoms (atom_key, source_ref, source_kind, source_hash, title, body, model_id)
            SELECT 'k' || i, 'default|page://|' || i, 'document', 'h', 'A', 'b', 'fake' FROM generate_series(1, 9) i;
          INSERT INTO synth_concept_atoms (concept_slug, atom_id) SELECT 'topic', id FROM synth_atoms WHERE atom_key LIKE 'k%';
          INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id)
            SELECT 'page', slug, 'ref', 'origin-of-' || slug FROM pages WHERE source_id = 'default';
          ANALYZE derived_origin_refs;
          ANALYZE synth_atoms;
          ANALYZE synth_concept_atoms;
        `);
        const stats = "SELECT (seq_tup_read + idx_tup_fetch)::int AS n FROM pg_stat_xact_user_tables WHERE relname = 'pages'";
        const before = (await tx.query<{ n: number }>(stats)).rows[0]!.n;
        await recordConceptPageRefs(tx, "topic", "concepts/topic");
        const after = (await tx.query<{ n: number }>(stats)).rows[0]!.n;
        const refs = await tx.query<{ ref_kind: string; ref_id: string }>(
          "SELECT ref_kind, ref_id FROM derived_origin_refs WHERE row_kind = 'page' AND row_id = 'concepts/topic'",
        );
        return { rows: refs.rows.map((r) => `${r.ref_kind}:${r.ref_id}`).sort(), read: after - before };
      });
      const ids = [1, 2, 3, 4, 5, 6, 7, 8, 9];
      expect(rows).toEqual(["none:", ...ids.map((i) => `ref:default|page://|${i}`), ...ids.map((i) => `ref:origin-of-default-n/p${i}`)].sort());
      expect(read).toBeLessThanOrEqual(100);
    });

    it("filters documents by the slug prefix of their page, without reading the source once per document", async () => {
      const params: unknown[] = [];
      const sql = `SELECT d.id FROM documents d WHERE d.id LIKE '%|%'${pageFilterClauses(params, { slugPrefix: "work-n/p" })} ORDER BY d.id`;
      const { rows } = await storage.engine().query<{ id: string }>(sql, params);
      // 20 pages with two mirrors each, less the deleted p10 and p20, and p1 also as three files.
      expect(rows.length).toBe(39);
      expect(rows.every((r) => r.id.startsWith("work|"))).toBe(true);
      expect(await pagesRead(storage, "p", sql, params)).toBeLessThanOrEqual(2 * PAGES);
    });
  });
}

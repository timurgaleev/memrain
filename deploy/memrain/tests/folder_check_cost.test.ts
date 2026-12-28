// A restricted reader's search over many matching pages tests the folder rules
// on the ranked rows it returns, not on every match, and the rewritten rule
// functions (migration 265) answer exactly as the ones before them.
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Engine } from "../src/core/engine/interface.ts";
import type { FolderAccess } from "../src/core/folder-access.ts";
import { runWithIsolation } from "../src/core/member-isolation.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { keywordSearch } from "../src/core/search/keyword.ts";
import { vectorSearch } from "../src/core/search/vector.ts";
import { revertLaterThan } from "./helpers/migrations.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

setDefaultTimeout(180_000);

const DIM = 1024;
const PAGES = 400;
const FOLDERS = 10;
const reader = (identity: string[]): FolderAccess => ({ identity, revision: 1 });
const IDENTITIES = [[], ["member:ann"], ["group:sales", "member:bob"], ["group:sales"], ["group:legal", "member:ann"]];

/** A repeatable random sequence, so a failure names the same rows again. */
function sequence(seed: number): (n: number) => number {
  let x = seed;
  return (n) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor((x / 2147483648) * n); };
}

async function seed(e: Engine): Promise<void> {
  const pick = sequence(7);
  const slug = (i: number) => `folder-${i % FOLDERS}/page-${i}`;
  const slugs = Array.from({ length: PAGES }, (_, i) => slug(i));
  const authors = slugs.map(() => ["mcp", "client-a", "think", "", "connector-mail", "", "enrich", "operator"].slice(2 * pick(4)).slice(0, 2));
  await e.query("INSERT INTO pages(slug, title, type, markdown_body, content_hash) SELECT s, s, 'note', 'common report', s FROM unnest($1::text[]) s", [slugs]);
  await e.query(`INSERT INTO page_versions(slug, version_n, hash_new, body_snapshot, compiled_truth_snapshot, written_by, written_by_principal)
    SELECT s, 1, s, '', '{}'::jsonb, a, NULLIF(p, '') FROM unnest($1::text[], $2::text[], $3::text[]) t(s, a, p)`, [slugs, authors.map((a) => a[0]), authors.map((a) => a[1])]);
  await e.query("INSERT INTO documents(id, source_path, title) SELECT s, 'page://' || s, s FROM unnest($1::text[]) s", [slugs]);
  await e.query("INSERT INTO chunks(id, document_id, chunk_index, content) SELECT 'c-' || s, s, 0, 'common report' FROM unnest($1::text[]) s", [slugs]);
  const near = (i: number) => `[${Array.from({ length: DIM }, (_, k) => (k === 0 ? 1 : k === 1 ? i / PAGES : 0)).join(",")}]`;
  for (let i = 0; i < PAGES; i++) await e.query("INSERT INTO embeddings(chunk_id, model, vector) VALUES($1, 'm', $2::text::vector)", [`c-${slugs[i]}`, near(i)]);
  // Pages built from other pages, some through several steps and some in a circle.
  const refs = Array.from({ length: 150 }, () => [slug(pick(PAGES)), slug(pick(PAGES))]);
  await e.query("INSERT INTO derived_origin_refs(row_kind, row_id, ref_kind, ref_id) SELECT 'page', a, 'ref', b FROM unnest($1::text[], $2::text[]) t(a, b) ON CONFLICT DO NOTHING", [refs.map((r) => r[0]), refs.map((r) => r[1])]);
  await e.query("INSERT INTO derived_origin_refs(row_kind, row_id, ref_kind, ref_id) SELECT 'page', s, 'ref', 'gone-' || s FROM unnest($1::text[]) s", [slugs.filter((_, i) => i % 40 === 9)]);
  const readers = [["member:ann"], ["group:sales"], ["member:bob", "group:legal"], ["member:zoe"]];
  for (let f = 0; f < FOLDERS / 2; f++) {
    await e.query("INSERT INTO access_rules(source_id, prefix, rule_id, readers, revision, created_by) VALUES('default', $1, $2, $3::text[], 1, 'operator')", [`folder-${f}/`, `r${f}`, readers[f % readers.length]]);
  }
  await e.query("INSERT INTO access_rules(source_id, prefix, rule_id, readers, revision, created_by) VALUES('default', 'folder-7/page-7', 'one-page', '{member:bob}', 1, 'operator')");
  await e.query("INSERT INTO config(key, value) VALUES('access.folder_rules_enabled', '1') ON CONFLICT (key) DO UPDATE SET value = '1'");
}

/** Every page the identity may not read, by each of the page tests. */
async function denied(e: Engine, identity: string[]): Promise<unknown> {
  return (await e.query(
    `SELECT p.slug, memrain_doc_denied(p.source_id, 'page://' || p.slug, $1::text[]) AS doc, memrain_folder_row_denied('page', p.slug, $1::text[]) AS row,
            memrain_doc_denied(p.source_id, 'notes/' || p.slug || '.md', $1::text[]) AS file
       FROM pages p ORDER BY p.slug`, [identity])).rows;
}

describe("migration 265 folder rule functions", () => {
  // Value: protects=a rule a later migration added to one of these functions; fails_when=265 or its down file
  // copies an older definition and so opens pages that rule closes.
  it("carry the latest definition before it, in both directions", () => {
    const core = join(import.meta.dir, "..", "src", "core");
    const defs = (file: string) => new Map([...readFileSync(file, "utf8")
      .matchAll(/CREATE OR REPLACE FUNCTION (memrain_\w+)\([^\n]*\nLANGUAGE (?:sql|plpgsql) [A-Z]+ AS \$\$\n(.*?)\$\$;/gs)]
      .map((m) => [m[1]!, m[2]!.replace(/^#variable_conflict use_column\nBEGIN\n {2}RETURN(?: \(| QUERY)\n(.*?)\)?;\nEND;\n$/s, "$1").trim()]));
    const latest = new Map<string, string>();
    for (const f of readdirSync(join(core, "migrations")).filter((f) => f.endsWith(".sql") && Number.parseInt(f, 10) < 265).sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10))) {
      for (const [fn, body] of defs(join(core, "migrations", f))) latest.set(fn, body);
    }
    for (const file of ["migrations/265_accent_fold.sql", "migrations-down/265_accent_fold.down.sql"]) {
      const here = defs(join(core, file));
      expect(here.size).toBe(10);
      for (const [fn, body] of here) expect({ fn, body }).toEqual({ fn, body: latest.get(fn)! });
    }
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`folder rule tests in search (${name})`, () => {
  it("answer as they did before, and run on the ranked rows only", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seed(e);
      const now = [];
      for (const id of IDENTITIES) now.push(await denied(e, id));
      await revertLaterThan(e, 265);
      await revertMigration(e, 265);
      const before = [];
      for (const id of IDENTITIES) before.push(await denied(e, id));
      expect(now).toEqual(before);
      // The rules close some pages and leave some open to each of them, or the comparison says nothing.
      for (const rows of now as { doc: boolean }[][]) {
        const closed = rows.filter((r) => r.doc).length;
        expect(closed > 20 && closed < PAGES - 20).toBe(true);
      }
      await runMigrations(e);

      const query = Array.from({ length: DIM }, (_, k) => (k === 0 ? 1 : 0));
      const searches = {
        keyword: (n: number) => keywordSearch(e, "common report", n),
        "keyword, one per page": (n: number) => keywordSearch(e, "common report", n, { maxPool: true }),
        "meaning, folder weights": (n: number) => vectorSearch(e, query, n, { sourceBoost: true }),
        "meaning, one per page": (n: number) => vectorSearch(e, query, n, { maxPool: true }),
      };
      for (const [what, search] of Object.entries(searches)) for (const id of IDENTITIES) {
        const closed = new Set((await denied(e, id) as { slug: string; doc: boolean }[]).filter((r) => r.doc).map((r) => `c-${r.slug}`));
        const all = await search(PAGES);
        const mine = await runWithIsolation(null, reader(id), () => search(25));
        expect({ what, id, ids: mine }).toEqual({ what, id, ids: all.filter((c) => !closed.has(c)).slice(0, 25) });
      }

      // Every match tested would be 400 calls a search.
      await e.exec("CREATE SEQUENCE rule_tests");
      await e.exec("ALTER FUNCTION memrain_doc_denied(text, text, text[]) RENAME TO doc_denied_real");
      await e.exec(`CREATE FUNCTION memrain_doc_denied(src text, path text, identity text[]) RETURNS boolean LANGUAGE plpgsql VOLATILE AS
        $$ BEGIN PERFORM nextval('rule_tests'); RETURN doc_denied_real($1, $2, $3); END $$`);
      const calls = async () => Number((await e.query<{ n: string }>("SELECT nextval('rule_tests')::text AS n")).rows[0]!.n);
      for (const [what, search] of Object.entries(searches)) {
        const from = await calls();
        await runWithIsolation(null, reader(["member:ann"]), () => search(10));
        // The sketch path fills a pool of 4000 readable pages first, more than there are here.
        if (what === "meaning, folder weights") continue;
        expect({ what, few: (await calls()) - from < 100 }).toEqual({ what, few: true });
      }
    } finally { await db.close(); }
  });
});

/**
 * Redaction markers carry a keyed fingerprint (migration 262), and the ones
 * stored before are rewritten once. The database is put into the state the
 * version before left it in: markers with a plain SHA-256 prefix in every
 * kind of row, and the hashes that version computed over them.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { getPage, hashBody, putPage } from "../src/core/pages.ts";
import { compiledTruthHash, indexPageIntoSearch, pageSourcePath, pageTruthSourcePath, reconcilePageMirrors, serializeCompiledTruth } from "../src/core/page-index.ts";
import { markerRestampDue, NOT_SWEPT, restampMarkers, sweptTables, type RestampResult } from "../src/core/marker-restamp.ts";
import { capturePlace } from "../src/core/capture-order.ts";
import { keyedFingerprint, keyMarkers, loadSecretMarkerKey, setSecretMarkerKey } from "../src/core/secret-marker-key.ts";
import { fingerprintSecret, guardSecrets, scanSecrets } from "../src/core/secret-scan.ts";
import { contentHash16 } from "../src/core/synthesis/atoms.ts";
import { applySecretRestore, listSecretOriginals, previewSecretRestore, revealSecret } from "../src/core/secret-store.ts";
import { redactToolResult } from "../src/core/output-redaction.ts";

setDefaultTimeout(120_000);

// Obviously fake key shape, assembled so no literal key sits in the source.
const AWS = ["AK", "IA", "Q3EXAMPLE7WXYZ12"].join("");
const PLAIN = createHash("sha256").update(AWS).digest("hex").slice(0, 16);
const OLD = `[REDACTED:aws-access-key:${PLAIN}]`;
const embedFn = async (t: string) => deterministicEmbed(t);
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

const savedKek = process.env.MEMRAIN_CONNECTOR_KEK;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(name, () => {
  let db: Awaited<ReturnType<typeof open>>;
  let storage: Storage;
  let engine: Engine;
  let NEW: string;
  beforeEach(async () => {
    process.env.MEMRAIN_CONNECTOR_KEK = randomBytes(32).toString("base64");
    db = await open();
    storage = db.storage;
    engine = storage.engine();
    NEW = `[REDACTED:aws-access-key:${fingerprintSecret(AWS)}]`;
  });
  afterEach(async () => {
    await db.close();
    setSecretMarkerKey("0".repeat(64));
    if (savedKek === undefined) delete process.env.MEMRAIN_CONNECTOR_KEK;
    else process.env.MEMRAIN_CONNECTOR_KEK = savedKek;
  });

  const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => (await engine.query<{ v: T }>(sql, params)).rows[0]!.v;

  /** Write the keyed text of one page back to what the version before stored, hashes included. */
  async function toPlain(slug: string): Promise<void> {
    const paths = [pageSourcePath(slug, "default"), pageTruthSourcePath(slug, "default")];
    const back = (col: string) => `replace(${col}, '${NEW}', '${OLD}')`;
    const page = (await getPage(storage, slug))!;
    const plain = (text: string): string => text.replaceAll(NEW, OLD);
    const truthHash = (keep: (text: string) => string): string =>
      compiledTruthHash(serializeCompiledTruth(keep(page.title ?? slug), slug, JSON.parse(keep(JSON.stringify(page.compiled_truth)))));
    await engine.query(`UPDATE pages SET title = ${back("title")}, markdown_body = ${back("markdown_body")},
      compiled_truth = ${back("compiled_truth::text")}::jsonb, content_hash = $2 WHERE slug = $1`, [slug, hashBody(plain(page.markdown_body))]);
    const versions = await engine.query<{ n: number; body: string }>(`SELECT version_n::int AS n, body_snapshot AS body FROM page_versions WHERE slug = $1`, [slug]);
    for (const { n, body } of versions.rows) {
      await engine.query(`UPDATE page_versions SET body_snapshot = $3, compiled_truth_snapshot = ${back("compiled_truth_snapshot::text")}::jsonb,
        hash_new = $4 WHERE slug = $1 AND version_n = $2`, [slug, n, plain(body), hashBody(plain(body))]);
      await engine.query(`UPDATE page_versions SET hash_prev = $3 WHERE slug = $1 AND hash_prev = $2`, [slug, hashBody(body), hashBody(plain(body))]);
    }
    await engine.query(`UPDATE secret_store_occurrences SET marker = ${back("marker")} WHERE slug = $1`, [slug]);
    await engine.query(`UPDATE documents SET title = ${back("title")},
      frontmatter = replace(replace(${back("frontmatter::text")}, $2, $3), $4, $5)::jsonb WHERE source_path = ANY($1::text[])`,
      [paths, page.content_hash, hashBody(plain(page.markdown_body)), truthHash((t) => t), truthHash(plain)]);
    await engine.query(`UPDATE chunks SET content = ${back("content")} WHERE document_id IN (SELECT id FROM documents WHERE source_path = ANY($1::text[]))`, [paths]);
  }

  /** A run no other server stands in the way of. */
  async function sweep(): Promise<RestampResult> {
    const r = await restampMarkers(engine);
    if (r === null || r === "busy") throw new Error(`no run: ${r}`);
    return r;
  }

  /** The tables and columns that still hold the plain fingerprint, whatever the column. */
  async function plainLeft(): Promise<string[]> {
    const cols = await engine.query<{ t: string; c: string }>(
      `SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c JOIN information_schema.tables b USING (table_schema, table_name)
        WHERE c.table_schema = 'public' AND b.table_type = 'BASE TABLE' AND c.udt_name IN ('text', 'varchar', 'json', 'jsonb', '_text')`);
    const found: string[] = [];
    for (const { t, c } of cols.rows) {
      if (await one<number>(`SELECT count(*)::int AS v FROM "${t}" WHERE "${c}"::text LIKE '%${PLAIN}%'`) > 0) found.push(`${t}.${c}`);
    }
    return found.sort();
  }

  it("a new marker gives a reader nothing to test a guess against", async () => {
    await putPage(storage, { slug: "notes/new", markdown_body: `key ${AWS}\n` });
    const body = (await getPage(storage, "notes/new"))!.markdown_body;
    const key = await one<string>(`SELECT key AS v FROM secret_marker_key`);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(body).toBe(`key [REDACTED:aws-access-key:k:${createHmac("sha256", key).update(PLAIN).digest("hex").slice(0, 16)}]\n`);
    // Only the store's own lookup keeps the plain digits.
    expect(await plainLeft()).toEqual(["secret_store.fingerprint"]);
    expect(JSON.stringify(await listSecretOriginals(engine, {}))).not.toContain(PLAIN);
  });

  it("without the key a credential is refused loudly, never marked the old way", async () => {
    setSecretMarkerKey(null);
    expect(() => scanSecrets(`key ${AWS}`)).toThrow(/marker key is not loaded/);
    expect(() => guardSecrets(`see ${OLD}`, "x")).toThrow(/marker key is not loaded/);
    await expect(putPage(storage, { slug: "notes/none", markdown_body: `key ${AWS}\n` })).rejects.toThrow(/marker key is not loaded/);
    expect(scanSecrets("nothing here").text).toBe("nothing here");
    await loadSecretMarkerKey(engine);
    expect(scanSecrets(`key ${AWS}`).text).toBe(`key ${NEW}`);
  });

  it("restamps a page, its versions, its search copy and its kept original together, and nothing reads as changed", async () => {
    const slug = "notes/leak";
    await putPage(storage, { slug, title: `T ${AWS}`, markdown_body: `# A\n\nkey ${AWS}\n`, compiled_truth: { creds: [AWS] } });
    const put = await putPage(storage, { slug, title: `T ${AWS}`, markdown_body: `# A\n\nkey ${AWS}\nmore\n`, compiled_truth: { creds: [AWS] } });
    const page = (await getPage(storage, slug))!;
    await indexPageIntoSearch(storage, { slug, title: page.title, markdown_body: page.markdown_body, content_hash: put.content_hash, source_id: "default", compiled_truth: page.compiled_truth }, { embedFn });
    await toPlain(slug);
    const old = (await getPage(storage, slug))!;
    expect(old.markdown_body).toContain(OLD);
    await engine.query(`INSERT INTO facts_backfill_scans (source_id, slug, content_hash, extractor_version, outcome) VALUES
      ('default', $1, $2, 'v1', 'zero_yield'), ('default', 'notes/copy', 'h', $3, 'zero_yield')`, [slug, old.content_hash, `copy:${old.content_hash}:${slug}`]);
    await engine.query(`INSERT INTO facts_page_cuts (source_id, slug, content_hash) VALUES ('default', $1, $2)`, [slug, old.content_hash]);
    const updated = await one<string>(`SELECT updated_at::text AS v FROM pages WHERE slug = $1`, [slug]);
    const vectors = await one<string>(`SELECT md5(string_agg(chunk_id || vector::text, ',' ORDER BY chunk_id)) AS v FROM embeddings`);

    const r = await sweep();
    expect(r).toMatchObject({ pages: 1, left: 0 });
    expect(r.documents).toBeGreaterThan(0);
    expect(await plainLeft()).toEqual(["secret_store.fingerprint"]);

    const now = (await getPage(storage, slug))!;
    expect(now.markdown_body).toBe(page.markdown_body);
    expect(now.title).toBe(`T ${NEW}`);
    expect(now.compiled_truth).toEqual({ creds: [NEW] });
    expect(now.content_hash).toBe(hashBody(now.markdown_body));
    expect(await one<string>(`SELECT updated_at::text AS v FROM pages WHERE slug = $1`, [slug])).toBe(updated);
    const versions = await engine.query<{ body: string; prev: string | null; hash: string }>(
      `SELECT body_snapshot AS body, hash_prev AS prev, hash_new AS hash FROM page_versions WHERE slug = $1 ORDER BY version_n`, [slug]);
    expect(versions.rows).toHaveLength(2);
    for (const v of versions.rows) expect(v.hash).toBe(hashBody(v.body));
    expect(versions.rows[1]!.prev).toBe(versions.rows[0]!.hash);
    // Read already, cut already, a copy of this text: all under the new hash, so nobody pays for it again.
    expect(await one<number>(`SELECT count(*)::int AS v FROM facts_backfill_scans WHERE content_hash = $1 OR extractor_version = 'copy:' || $1 || ':notes/leak'`, [now.content_hash])).toBe(2);
    expect(await one<string>(`SELECT content_hash AS v FROM facts_page_cuts`)).toBe(now.content_hash);
    // Vectors stay, and the search copy is current: the reconcile has nothing to index again.
    expect(await one<string>(`SELECT md5(string_agg(chunk_id || vector::text, ',' ORDER BY chunk_id)) AS v FROM embeddings`)).toBe(vectors);
    expect(await reconcilePageMirrors(storage, { embedFn })).toMatchObject({ scanned: 0, mirrored: 0, removed: 0 });

    // The kept original is still found, by the marker shown now and by the one a person copied before.
    for (const fingerprint of [fingerprintSecret(AWS), PLAIN]) {
      const shown = await revealSecret(engine, { slug, fingerprint }, "t");
      expect(shown.value).toBe(AWS);
      expect(shown.fingerprint).toBe(fingerprintSecret(AWS));
    }
    const preview = await previewSecretRestore(engine, { slug, fingerprint: fingerprintSecret(AWS) });
    expect(preview.fields).toEqual(["body", "title", "truth"]);
    await applySecretRestore(storage, { slug, fingerprint: preview.fingerprint, expect: preview.hash }, "t");
    expect((await getPage(storage, slug))!.markdown_body).toContain(AWS);
  });

  it("reaches every other table, keeps a withdrawn claim withdrawn, and a second run writes nothing", async () => {
    await engine.query(`INSERT INTO entity_facts (entity_slug, fact, dimension, value, value_hash) VALUES ('people/a', $1, 'pin', $2, $3)`,
      [`uses ${OLD}`, `x ${OLD}`, sha(`x ${OLD}`.toLowerCase()).slice(0, 16)]);
    await engine.query(`INSERT INTO fact_withdrawals (source_id, visibility, entity_slug, claim_key) VALUES ('default', 'private', 'people/a', memrain_fact_claim_key($1))`, [`uses ${OLD}`]);
    await engine.query(`INSERT INTO raw_data (slug, source, data) VALUES ('people/a', 'test', $1::text::jsonb)`, [JSON.stringify({ deep: [{ k: OLD }] })]);
    await engine.query(`INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, kind, weight, status, model_id)
      VALUES ('tk', 'doc_x', 'h', 'v1', $1, 'fact', 0.5, 'queued', 'm')`, [`claim ${OLD}`]);
    await engine.query(`INSERT INTO synth_take_grades (take_id, prompt_version, evidence_signature, verdict, confidence, reasoning, model_id)
      SELECT id, 'v1', $1, 'unresolvable', 0.5, 'r', 'm' FROM synth_takes`, [`claim:${sha(`claim ${OLD}`)}:rest`]);
    await engine.query(`INSERT INTO members (id, display_name, own_names) VALUES ('m1', 'A', ARRAY['plain', $1])`, [OLD]);
    await engine.query(`INSERT INTO jobs (id, kind, payload) VALUES ('j1', 'x', $1::text::jsonb)`, [JSON.stringify({ text: OLD })]);
    await engine.query(`INSERT INTO ingest_log (source_type, source_ref, summary) VALUES
      ('secret-redacted', 'notes/a', $1), ('secret-revealed', 'notes/a', $2), ('note', 'n', $1)`,
      [`aws-access-key:${PLAIN}, private-key:${PLAIN}`, `aws-access-key:${PLAIN} by local-cli`]);

    const r = await sweep();
    expect(r.left).toBe(0);
    // Not a marker and not the scanner's own row: somebody else's text stays as it is.
    expect(await one<number>(`SELECT count(*)::int AS v FROM ingest_log WHERE summary LIKE '%${PLAIN}%'`)).toBe(1);
    await engine.query(`DELETE FROM ingest_log WHERE source_type = 'note'`);
    // An older withdrawal key hashes the old text; it stays beside the new one and shows nothing.
    expect(await plainLeft()).toEqual([]);

    const fp = fingerprintSecret(AWS);
    expect(await one<string>(`SELECT fact AS v FROM entity_facts`)).toBe(`uses ${NEW}`);
    expect(await one<string>(`SELECT value_hash AS v FROM entity_facts`)).toBe(sha(`x ${NEW}`.toLowerCase()).slice(0, 16));
    expect(await one<number>(`SELECT count(*)::int AS v FROM fact_withdrawals WHERE claim_key = memrain_fact_claim_key($1)`, [`uses ${NEW}`])).toBe(1);
    expect(await one<string>(`SELECT evidence_signature AS v FROM synth_take_grades`)).toBe(`claim:${sha(`claim ${NEW}`)}:rest`);
    expect(await one<string[]>(`SELECT own_names AS v FROM members WHERE id = 'm1'`)).toEqual(["plain", NEW]);
    expect((await engine.query<{ summary: string }>(`SELECT summary FROM ingest_log ORDER BY id`)).rows.map((x) => x.summary))
      .toEqual([`aws-access-key:${fp}, private-key:${fp}`, `aws-access-key:${fp} by local-cli`]);
    expect(await markerRestampDue(engine)).toBe(false);
    expect(await restampMarkers(engine)).toBeNull();
    await engine.query(`UPDATE secret_marker_key SET restamped_at = NULL`);
    expect(await restampMarkers(engine)).toEqual({ pages: 0, documents: 0, rows: 0, left: 0, kept: 0 });
  });

  it("goes on after a stop in the middle, and runs again after a time on the version before", async () => {
    for (const s of ["a", "b", "c"]) {
      await putPage(storage, { slug: `notes/${s}`, markdown_body: `key ${AWS} ${s}\n` });
      await toPlain(`notes/${s}`);
    }
    // The connection goes away while the second page is written.
    let writes = 0;
    const failing = new Proxy(engine, { get: (t, k) => k !== "transaction" ? Reflect.get(t, k, t) : (fn: (tx: Engine) => Promise<unknown>) =>
      t.transaction((tx) => fn(new Proxy(tx, { get: (i, p) => p !== "query" ? Reflect.get(i, p, i) : (sql: string, params?: unknown[]) => {
        if (sql.includes("UPDATE page_versions SET body_snapshot") && ++writes === 2) throw new Error("gone");
        return i.query(sql, params);
      } }))) });
    await expect(restampMarkers(failing)).rejects.toThrow("gone");
    // The page it stopped in is whole: neither its row nor its version moved.
    const half = await engine.query<{ body: string; v: string }>(
      `SELECT p.markdown_body AS body, v.body_snapshot AS v FROM pages p JOIN page_versions v ON v.slug = p.slug ORDER BY p.slug`);
    expect(half.rows.map((x) => [x.body.includes(NEW), x.v.includes(NEW)])).toEqual([[true, true], [false, false], [false, false]]);
    expect(await markerRestampDue(engine)).toBe(true);
    expect(await restampMarkers(engine)).toMatchObject({ pages: 2, left: 0 });
    expect(await markerRestampDue(engine)).toBe(false);

    // The version before writes a marker its own way and audits it its own way.
    await toPlain("notes/a");
    await engine.query(`INSERT INTO ingest_log (source_type, source_ref, summary) VALUES ('secret-redacted', 'notes/a', $1)`, [`aws-access-key:${PLAIN}`]);
    expect(await restampMarkers(engine)).toMatchObject({ pages: 1, left: 0 });
    expect(await plainLeft()).toEqual(["secret_store.fingerprint"]);
  });

  it("never merges a key of the old form into the same key of the new one", async () => {
    const both = { [OLD]: "first", [NEW]: "second", big: 1, inner: [{ [OLD]: OLD }] };
    // Text columns can hold JSON too, and a reader parses it.
    await engine.query(`INSERT INTO raw_data (slug, source, data) VALUES ('people/a', 'test', $1::text::jsonb)`, [JSON.stringify(both)]);
    await engine.query(`INSERT INTO hot_memory (entity_slug, fact) VALUES ('people/a', $1)`, [JSON.stringify(both)]);
    await engine.query(`INSERT INTO documents (id, source_path, frontmatter) VALUES ('d1', 'notes/x.md', $1::text::jsonb)`, [JSON.stringify(both)]);
    await putPage(storage, { slug: "notes/keys", markdown_body: "x\n" });
    await engine.query(`UPDATE pages SET compiled_truth = $1::text::jsonb`, [JSON.stringify(both)]);
    await engine.query(`UPDATE page_versions SET compiled_truth_snapshot = $1::text::jsonb`, [JSON.stringify(both)]);

    expect(await restampMarkers(engine)).toMatchObject({ left: 0, kept: 4 });
    const want = { [OLD]: "first", [NEW]: "second", big: 1, inner: [{ [OLD]: NEW }] };
    for (const sql of [`SELECT data AS v FROM raw_data`, `SELECT fact::jsonb AS v FROM hot_memory`, `SELECT frontmatter AS v FROM documents WHERE id = 'd1'`,
      `SELECT compiled_truth AS v FROM pages`, `SELECT compiled_truth_snapshot AS v FROM page_versions`]) {
      expect(await one<unknown>(sql)).toEqual(want);
    }
    expect(await markerRestampDue(engine)).toBe(false);
    // Nor does a later write of the page. A key with no twin beside it is keyed there.
    await putPage(storage, { slug: "notes/keys", markdown_body: "y\n", compiled_truth: want });
    expect((await getPage(storage, "notes/keys"))!.compiled_truth).toEqual({ ...want, inner: [{ [NEW]: NEW }] });
  });

  it("moves the stamp of an atom page's search copy with the hash of the document it came from", async () => {
    const text = `about ${OLD}`;
    const [from, to] = [contentHash16(text), contentHash16(`about ${NEW}`)];
    await engine.query(`INSERT INTO documents (id, source_path) VALUES ('doc_src', 'notes/src.md')`);
    await engine.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('doc_src_c0', 'doc_src', 0, $1)`, [text]);
    const slug = "atoms/one";
    await putPage(storage, { slug, title: "One", markdown_body: "one thing\n", compiled_truth: { atom_origin: { source_ref: "doc_src", source_hash: from } } });
    const page = (await getPage(storage, slug))!;
    await indexPageIntoSearch(storage, { slug, title: page.title, markdown_body: page.markdown_body, content_hash: page.content_hash, source_id: "default", compiled_truth: page.compiled_truth }, { embedFn });
    expect(await reconcilePageMirrors(storage, { embedFn })).toMatchObject({ scanned: 0 });

    expect(await restampMarkers(engine)).toMatchObject({ documents: 1, left: 0 });
    expect((await getPage(storage, slug))!.compiled_truth).toEqual({ atom_origin: { source_ref: "doc_src", source_hash: to } });
    expect(await reconcilePageMirrors(storage, { embedFn })).toMatchObject({ scanned: 0, mirrored: 0 });
  });

  it("is run by one server at a time, and a server that died does not hold it for good", async () => {
    await putPage(storage, { slug: "notes/a", markdown_body: `key ${AWS}\n` });
    await toPlain("notes/a");
    const other = (age: string) => engine.query(
      `INSERT INTO cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at, last_refreshed_at)
       VALUES ('memrain-marker-restamp', 1, 'other-host', NOW() - $1::interval, NOW() - $1::interval + interval '5 minutes', NOW() - $1::interval)`, [age]);
    await other("1 minute");
    expect(await restampMarkers(engine)).toBe("busy");
    expect((await getPage(storage, "notes/a"))!.markdown_body).toContain(OLD);
    await engine.query(`DELETE FROM cycle_locks`);
    await other("1 hour");
    const both = await Promise.all([restampMarkers(engine), restampMarkers(engine)]);
    expect(both.filter((r) => r === "busy")).toHaveLength(1);
    expect(both.find((r) => r !== "busy")).toMatchObject({ pages: 1, left: 0 });
    expect((await engine.query(`SELECT 1 FROM cycle_locks`)).rows).toHaveLength(0);
  });

  it("leaves a running agent job's payload alone and says that something is left", async () => {
    await engine.query(`INSERT INTO jobs (id, kind, payload, status, submitted_by, authority) VALUES ('j1', 'agent', $1::text::jsonb, 'pending', 'c', '{}'::jsonb)`, [JSON.stringify({ text: OLD })]);
    expect(await restampMarkers(engine)).toMatchObject({ rows: 0, left: 1 });
    expect(await markerRestampDue(engine)).toBe(true);
    await engine.query(`UPDATE jobs SET status = 'succeeded'`);
    expect(await restampMarkers(engine)).toMatchObject({ rows: 1, left: 0 });
  });

  it("covers every text column of the schema, or says why not", async () => {
    const cols = await engine.query<{ t: string; c: string }>(
      `SELECT c.table_name AS t, c.column_name AS c FROM information_schema.columns c JOIN information_schema.tables b USING (table_schema, table_name)
        WHERE c.table_schema = 'public' AND b.table_type = 'BASE TABLE' AND c.is_generated = 'NEVER'
          AND (c.data_type IN ('text', 'character varying', 'character', 'json', 'jsonb') OR c.udt_name IN ('_text', '_varchar', '_jsonb', '_json'))`);
    const swept = new Set((await sweptTables(engine)).flatMap((t) => t.columns.map((c) => `${t.name.slice(1, -1)}.${c.name}`)));
    expect(cols.rows.filter(({ t, c }) => !swept.has(`${t}.${c}`) && !(t in NOT_SWEPT)).map(({ t, c }) => `${t}.${c}`)).toEqual([]);
    // Each reason names a table that is there.
    expect(Object.keys(NOT_SWEPT).filter((table) => !cols.rows.some(({ t }) => t === table))).toEqual([]);
    // The three page tables are handled by name: a column added there must be judged by hand.
    const byHand = cols.rows.filter(({ t }) => ["pages", "page_versions", "secret_store_occurrences"].includes(t)).map(({ t, c }) => `${t}.${c}`).sort();
    expect(byHand).toEqual([
      "page_versions.body_snapshot", "page_versions.capture_id", "page_versions.change_reason", "page_versions.compiled_truth_snapshot", "page_versions.hash_new",
      "page_versions.hash_prev", "page_versions.slug", "page_versions.source_id", "page_versions.written_by", "page_versions.written_by_principal",
      "pages.compiled_truth", "pages.content_hash", "pages.contextual_retrieval_mode", "pages.markdown_body", "pages.slug", "pages.source_id",
      "pages.title", "pages.trust_tier", "pages.type",
      "secret_store_occurrences.field", "secret_store_occurrences.marker", "secret_store_occurrences.slug",
    ]);
  });

  it("keeps no plain marker of a credential's name in a capture's place", async () => {
    // page_versions.capture_id is this id, and the sweep above does not visit it.
    expect((await capturePlace(engine, `ingest:webhook:pat ${OLD}:k:hash`)).id).toBe(`ingest:webhook:pat ${NEW}:k:hash`);
  });

  it("while old markers wait, a guest reads the keyed form and an edit finds its text by either", async () => {
    await putPage(storage, { slug: "notes/wait", markdown_body: `key ${AWS} here\n` });
    await toPlain("notes/wait");
    const shown = redactToolResult({ content: [{ type: "text", text: JSON.stringify({ body: `key ${OLD}` }) }] }, new Set());
    expect(JSON.parse(shown.content[0]!.text)).toEqual({ body: `key ${NEW}` });
    await putPage(storage, { slug: "notes/wait", edits: [{ old_text: `${NEW} here`, new_text: "gone" }] });
    expect((await getPage(storage, "notes/wait"))!.markdown_body).toBe("key gone\n");

    await putPage(storage, { slug: "notes/wait", markdown_body: `key ${AWS} here\n` });
    await putPage(storage, { slug: "notes/wait", edits: [{ old_text: `${OLD} here`, new_text: "gone" }] });
    expect((await getPage(storage, "notes/wait"))!.markdown_body).toBe("key gone\n");
    // An old copy of the page sent back is stored keyed.
    await putPage(storage, { slug: "notes/wait", markdown_body: `key ${OLD}\n` });
    expect((await getPage(storage, "notes/wait"))!.markdown_body).toBe(`key ${NEW}\n`);
  });

  it("the key is named by no reader", async () => {
    expect(keyMarkers(NEW)).toBe(NEW);
    expect(keyedFingerprint(fingerprintSecret(AWS))).toBe(fingerprintSecret(AWS));
    const users = [...new Bun.Glob("**/*.ts").scanSync({ cwd: `${import.meta.dir}/../src` })];
    const naming: string[] = [];
    for (const f of users) if ((await Bun.file(`${import.meta.dir}/../src/${f}`).text()).includes("secret_marker_key")) naming.push(f);
    expect(naming.sort()).toEqual(["core/marker-restamp.ts", "core/page-version-prune.ts", "core/secret-marker-key.ts"]);
  });
});

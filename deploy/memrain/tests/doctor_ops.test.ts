/**
 * Ops-facing doctor probes (core/doctor-ops.ts): stale cycle locks, job queue
 * depth/wedge, applied-vs-available schema version, embedding-width drift.
 * PGLite in-process store; substrate tables come from the migrations run by
 * storage.init().
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { acquireWorkerLock, DEFAULT_WORKER_LOCK_ID } from "../src/core/jobs/worker-lock.ts";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import {
  checkStaleLocks,
  checkQueueHealth,
  checkSchemaVersion,
  checkEmbeddingWidth,
  checkInvalidIndexes,
  checkDuplicatePages,
  checkQuarantinedPages,
  checkJunkEntityHubs,
  checkFenceRowsWithoutMarkers,
  checkNamespaceOnlyTargets,
  checkDanglingSlugRedirects,
  checkOutsideContentFences,
} from "../src/core/doctor-ops.ts";
import { putPage } from "../src/core/pages.ts";
import { renderFactsFence } from "../src/core/facts-fence.ts";
import { reconcileFactsForPage } from "../src/core/facts-reconcile.ts";
import { buildRemediationEnvelope, runDoctor } from "../src/commands/doctor.ts";
import { buildRemediationPlan } from "../src/core/remediation.ts";
import { diffMigrationIds } from "../src/core/migrate.ts";
import { restoreExitCode } from "./helpers/exit-code.ts";

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-doctor-ops-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});
afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("checkStaleLocks", () => {
  it("reports none on a clean store", async () => {
    const r = await checkStaleLocks(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("ok");
    expect(r.detail).toContain("no stale");
  });

  it("counts a lock past its TTL", async () => {
    await storage.engine().exec(
      `INSERT INTO cycle_locks (id, holder_pid, ttl_expires_at)
       VALUES ('cycle:test', 123, NOW() - INTERVAL '1 hour')`,
    );
    const r = await checkStaleLocks(storage.engine());
    expect(r.ok).toBe(true); // informational — reclaimed on next acquire
    expect(r.detail).toContain("1 cycle lock");
  });
});

describe("checkQueueHealth", () => {
  it("reports empty on a clean store", async () => {
    const r = await checkQueueHealth(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("pending=0");
  });

  it("counts pending and flags a wedged running job", async () => {
    await storage.engine().exec(
      `INSERT INTO jobs (id, kind, status) VALUES ('j1', 'embed', 'pending')`,
    );
    await storage.engine().exec(
      `INSERT INTO jobs (id, kind, status, started_at)
       VALUES ('j2', 'embed', 'running', NOW() - INTERVAL '2 hours')`,
    );
    const r = await checkQueueHealth(storage.engine());
    expect(r.detail).toContain("pending=1");
    expect(r.ok).toBe(false); // j2 wedged past the 1h default threshold
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("wedged");
  });

  it("fails when due jobs have waited over an hour and no worker is alive, and only then", async () => {
    const engine = storage.engine();
    // Put off on purpose (a daily cap, a backoff), and one that only just came due.
    await engine.exec(
      `INSERT INTO jobs (id, kind, status, next_attempt_at) VALUES
         ('later', 'embed', 'pending', NOW() + INTERVAL '5 hours'), ('fresh', 'embed', 'pending', NOW() - INTERVAL '5 minutes')`,
    );
    expect((await checkQueueHealth(engine)).ok).toBe(true);

    await engine.exec(`INSERT INTO jobs (id, kind, status, next_attempt_at) VALUES ('due', 'embed', 'pending', NOW() - INTERVAL '2 hours')`);
    const nobody = await checkQueueHealth(engine);
    expect(nobody).toMatchObject({ ok: false, status: "fail" });
    expect(nobody.detail).toContain("1 due for over 3600s and no worker is running");

    // A long queue with a live worker is a backfill, not a fault.
    await acquireWorkerLock(engine, DEFAULT_WORKER_LOCK_ID, "host:1", 60);
    expect((await checkQueueHealth(engine)).ok).toBe(true);
    await engine.exec(`UPDATE worker_lock SET heartbeat_at = NOW() - INTERVAL '10 minutes'`);
    expect((await checkQueueHealth(engine)).ok).toBe(false);
  });
});

describe("checkSchemaVersion", () => {
  it("is up to date on a freshly migrated store", async () => {
    const r = await checkSchemaVersion(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("ok");
    expect(r.detail).toContain("up to date");
  });

  it("points the pending-migration hint at a verb the CLI actually dispatches", async () => {
    // Drop the top applied row so `available` outruns `applied` and the hint
    // branch fires.
    await storage
      .engine()
      .exec("DELETE FROM migrations WHERE id = (SELECT MAX(id) FROM migrations)");
    const r = await checkSchemaVersion(storage.engine());
    expect(r.ok).toBe(false);
    expect(r.status).toBe("fail");

    const verb = /run `memrain ([a-z-]+)`/.exec(r.detail)?.[1];
    expect(verb).toBeDefined();
    const cli = readFileSync(join(import.meta.dir, "../src/cli.ts"), "utf8");
    expect(cli).toContain(`case "${verb}":`);
  });

  it("warns, not 'up to date', when the DB holds a migration the build does not ship", async () => {
    // The rolled-back-image shape: MAX(id) alone would compare a higher applied
    // head against the build's files and call it current.
    await storage.engine().exec("INSERT INTO migrations (id, name) VALUES (99999, 'from_a_newer_image')");
    const r = await checkSchemaVersion(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("schema ahead");
    expect(r.detail).toContain("99999");
    expect(r.detail).not.toContain("up to date");
  });

  it("warns on a hole below the applied head", async () => {
    await storage.engine().exec("DELETE FROM migrations WHERE id = (SELECT MIN(id) FROM migrations)");
    const r = await checkSchemaVersion(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("gap");
  });
});

describe("diffMigrationIds", () => {
  it("reports nothing when the sets match", () => {
    expect(diffMigrationIds([1, 2, 3], [1, 2, 3])).toEqual({ ahead: [], gaps: [], pending: [] });
  });

  it("separates applied-but-unknown, holes and pending work", () => {
    expect(diffMigrationIds([1, 3, 5, 7], [1, 2, 3, 4, 5, 6, 8])).toEqual({
      ahead: [7],
      gaps: [2, 4, 6],
      pending: [8],
    });
  });

  it("flags a rollback whose head is still below the DB head", () => {
    const d = diffMigrationIds([1, 2, 3, 4], [1, 2, 3]);
    expect(d.ahead).toEqual([4]);
    expect(d.pending).toEqual([]);
  });

  it("treats an empty DB as all pending", () => {
    expect(diffMigrationIds([], [1, 2])).toEqual({ ahead: [], gaps: [], pending: [1, 2] });
  });
});

describe("checkEmbeddingWidth", () => {
  it("reports no embeddings on a fresh store", async () => {
    const r = await checkEmbeddingWidth(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("ok");
    expect(r.detail).toContain("no embeddings");
  });
});

describe("checkInvalidIndexes", () => {
  it("reports all valid on a freshly-migrated store", async () => {
    const r = await checkInvalidIndexes(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("ok");
    expect(r.detail).toContain("all indexes valid");
  });

  it("flips ok:false when an index is marked indisvalid=false", async () => {
    // Simulate a failed/interrupted build: build a throwaway index, then flip
    // its pg_index.indisvalid to false (what an aborted CONCURRENTLY leaves).
    const e = storage.engine();
    await e.exec(
      "CREATE INDEX IF NOT EXISTS doctor_test_idx ON documents(source_path)",
    );
    await e.exec(
      "UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'doctor_test_idx'::regclass",
    );
    const r = await checkInvalidIndexes(e);
    expect(r.ok).toBe(false);
    expect(r.status).toBe("fail");
    expect(r.detail).toContain("doctor_test_idx");
    // A concurrent HNSW rebuild holds two graphs; the advice is the non-concurrent rebuild.
    expect(r.detail).toContain("memrain hnsw rebuild");
    expect(r.detail).not.toContain("REINDEX INDEX CONCURRENTLY");
  });
});

describe("checkQuarantinedPages", () => {
  const insertDoc = (id: string, fm: Record<string, unknown>) =>
    storage.engine().query(
      `INSERT INTO documents (id, source_path, frontmatter) VALUES ($1, $2, $3::jsonb)`,
      [id, `notes/${id}.md`, JSON.stringify(fm)],
    );

  it("reports none on a clean store", async () => {
    const r = await checkQuarantinedPages(storage.engine());
    expect(r.status).toBe("ok");
    expect(r.detail).toBe("no quarantined pages");
  });

  it("warns with the count and the patterns ranked by pages held", async () => {
    const q = (detail: string) => ({ quarantine: { reason: "junk_pattern", detail } });
    await insertDoc("a", q("access_denied, cloudflare_ray_id"));
    await insertDoc("b", q("access_denied"));
    await insertDoc("c", q("operator_literal_1"));
    await insertDoc("d", { content_flag: { reason: "oversized", detail: "x" } });
    const r = await checkQuarantinedPages(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("3 quarantined page(s)");
    expect(r.detail).toContain("top patterns: access_denied=2, cloudflare_ray_id=1, operator_literal_1=1");
  });
});

describe("checkJunkEntityHubs", () => {
  const page = (slug: string, type: string, title: string) =>
    storage.engine().query(
      `INSERT INTO pages (slug, type, title, content_hash) VALUES ($1, $2, $3, $1)`,
      [slug, type, title],
    );
  const link = (from: string, to: string) =>
    storage.engine().query(
      `INSERT INTO links (source_slug, target_slug, type) VALUES ($1, $2, 'mentions')`,
      [from, to],
    );

  it("reports none when every entity page has a real name", async () => {
    await page("people/alice-smith", "person", "Alice Smith");
    await page("notes/team", "note", "Team");
    await page("companies/us", "company", "US");
    await page("concepts/it", "concept", "IT");
    // A topic hub the concepts phase mints: no entity is called that, but a concept is.
    await page("concepts/meetings", "concept", "Meetings");
    const r = await checkJunkEntityHubs(storage.engine());
    expect(r.status).toBe("ok");
    expect(r.detail).toBe("no junk-named entity pages");
  });

  it("warns with junk-named entity pages ranked by edge count", async () => {
    await page("people/unknown", "person", "Unknown");
    await page("companies/team", "company", "Team");
    await page("concepts/x1", "concept", "42");
    await page("people/alice-smith", "person", "Alice Smith");
    for (const n of ["a", "b", "c"]) await page(`notes/${n}`, "note", n);
    await link("notes/a", "companies/team");
    await link("notes/b", "companies/team");
    await link("companies/team", "notes/c");
    await link("notes/a", "people/unknown");
    await link("notes/a", "people/alice-smith");
    const r = await checkJunkEntityHubs(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("3 junk-named entity page(s)");
    expect(r.detail).toContain(
      "companies/team (3 links), people/unknown (1 links), concepts/x1 (0 links)",
    );
    expect(r.detail).not.toContain("alice");
  });

  it("ignores soft-deleted pages", async () => {
    await page("people/someone", "person", "Someone");
    await storage.engine().query(`UPDATE pages SET deleted_at = NOW() WHERE slug = 'people/someone'`);
    const r = await checkJunkEntityHubs(storage.engine());
    expect(r.status).toBe("ok");
  });
});

describe("checkDuplicatePages", () => {
  const insertPage = (slug: string, hash: string) =>
    storage.engine().exec(
      `INSERT INTO pages (slug, type, content_hash) VALUES ('${slug}', 'note', '${hash}')`,
    );

  it("reports none on a clean store", async () => {
    const r = await checkDuplicatePages(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("ok");
    expect(r.detail).toContain("no duplicate pages");
  });

  it("groups two live pages sharing source_id + content_hash", async () => {
    await insertPage("notes/a", "hash-dup");
    await insertPage("notes/b", "hash-dup");
    const r = await checkDuplicatePages(storage.engine());
    expect(r.ok).toBe(true); // informational — retrieval still works
    // The verdict is the typed field now; the old assertion could only have
    // pinned the `WARN:` prefix, which no consumer but one string match read.
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("1 duplicate page group");
    expect(r.detail).toContain("notes/a, notes/b");
  });

  it("leaves out connector pages, but still counts brain pages and pages retention handed to the brain", async () => {
    const withOrigin = (slug: string, hash: string, origin: string) =>
      storage.engine().query(
        `INSERT INTO pages (slug, type, content_hash, compiled_truth) VALUES ($1, 'calendar_event', $2, $3::jsonb)`,
        [slug, hash, JSON.stringify({ origin })],
      );
    await withOrigin("calendar/acct-a/meet", "hash-meet", "connector");
    await withOrigin("calendar/acct-b/meet", "hash-meet", "connector");
    expect(await checkDuplicatePages(storage.engine())).toMatchObject({ status: "ok", detail: "no duplicate pages" });

    await withOrigin("calendar/acct-a/kept", "hash-kept", "connector_detached");
    await withOrigin("calendar/acct-b/kept", "hash-kept", "connector_detached");
    await insertPage("notes/a", "hash-note");
    await insertPage("notes/b", "hash-note");
    const r = await checkDuplicatePages(storage.engine());
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("2 duplicate page group");
    expect(r.detail).toContain("calendar/acct-a/kept, calendar/acct-b/kept");
    expect(r.detail).not.toContain("meet");
  });

  it("ignores distinct hashes and soft-deleted twins", async () => {
    await insertPage("notes/a", "hash-one");
    await insertPage("notes/b", "hash-two");
    await insertPage("notes/c", "hash-two");
    await storage
      .engine()
      .exec("UPDATE pages SET deleted_at = NOW() WHERE slug = 'notes/c'");
    const r = await checkDuplicatePages(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("ok");
    expect(r.detail).toContain("no duplicate pages");
  });
});

describe("checkFenceRowsWithoutMarkers", () => {
  const savedMirror = process.env.MEMRAIN_PAGE_MIRROR_SYNC;
  beforeEach(() => {
    // Queue the search mirror instead of embedding through Bedrock.
    process.env.MEMRAIN_PAGE_MIRROR_SYNC = "0";
  });
  afterEach(() => {
    if (savedMirror === undefined) delete process.env.MEMRAIN_PAGE_MIRROR_SYNC;
    else process.env.MEMRAIN_PAGE_MIRROR_SYNC = savedMirror;
  });

  const fenced = `# A\n\n## Facts\n${renderFactsFence([
    { rowNum: 1, claim: "Likes tea.", confidence: 1, active: true },
    { rowNum: 2, claim: "Born 1990.", confidence: 1, active: true },
  ])}\n`;
  const putAndReconcile = async (slug: string, body: string) => {
    const r = await putPage(storage, { slug, type: "person", markdown_body: body });
    await reconcileFactsForPage(storage, slug, r.content_hash);
  };

  it("reports none on a clean store", async () => {
    const r = await checkFenceRowsWithoutMarkers(storage.engine());
    expect(r.status).toBe("ok");
    expect(r.ok).toBe(true);
  });

  it("ignores a page whose fence is still there", async () => {
    await putAndReconcile("people/kept", fenced);
    const r = await checkFenceRowsWithoutMarkers(storage.engine());
    expect(r.status).toBe("ok");
  });

  it("lists a page whose fence was dropped while its facts stayed", async () => {
    await putAndReconcile("people/kept", fenced);
    await putAndReconcile("people/dropped", fenced);
    await putAndReconcile("people/dropped", "Just prose now.");
    const r = await checkFenceRowsWithoutMarkers(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("warn");
    expect(r.detail).toStartWith("1 page(s)");
    expect(r.detail).toContain("people/dropped (2 facts)");
    expect(r.detail).not.toContain("people/kept");
    expect(r.detail).not.toContain("scanned");
  });

  it("says when the candidate scan hit its limit", async () => {
    await storage.engine().exec(
      `INSERT INTO pages (slug, type, content_hash, markdown_body)
         SELECT 'people/p' || g, 'person', 'h' || g, 'prose' FROM generate_series(1, 5001) g;
       INSERT INTO entity_facts (entity_slug, fact, source_markdown_slug)
         SELECT 'people/p' || g, 'f', 'people/p' || g FROM generate_series(1, 5001) g;`,
    );
    const r = await checkFenceRowsWithoutMarkers(storage.engine());
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("first 5000 scanned");
    // Seeding 5001 facts runs the per-row trust tier trigger (migration 184);
    // the check itself is fast, the setup outgrew the default 5s.
  }, 30_000);
});

describe("checkNamespaceOnlyTargets", () => {
  const sql = (q: string) => storage.engine().exec(q);
  const livePage = (slug: string) =>
    sql(`INSERT INTO pages (slug, type, content_hash) VALUES ('${slug}', 'note', 'h-${slug}')`);
  const link = (from: string, to: string) =>
    sql(`INSERT INTO links (source_slug, target_slug, type) VALUES ('${from}', '${to}', 'mentions')`);

  it("reports none on a clean store", async () => {
    const r = await checkNamespaceOnlyTargets(storage.engine());
    expect(r.status).toBe("ok");
    expect(r.ok).toBe(true);
  });

  it("ignores full slugs and bare targets that are no namespace", async () => {
    await livePage("people/x");
    await livePage("notes/a");
    await link("notes/a", "people/x");
    await link("notes/a", "inbox");
    const r = await checkNamespaceOnlyTargets(storage.engine());
    expect(r.status).toBe("ok");
  });

  it("lists a link that collapsed onto a namespace live slugs use", async () => {
    await livePage("people/x");
    await livePage("notes/a");
    await link("notes/a", "people");
    const r = await checkNamespaceOnlyTargets(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("warn");
    expect(r.detail).toStartWith("1 link(s)");
    expect(r.detail).toContain("notes/a -> people");
  });

  it("ignores a bare target that is itself a live page", async () => {
    await livePage("projects");
    await livePage("projects/x");
    await livePage("notes/a");
    await link("notes/a", "projects");
    const r = await checkNamespaceOnlyTargets(storage.engine());
    expect(r.status).toBe("ok");
  });

  const fact = (entity: string, forgotten = false) =>
    sql(`INSERT INTO entity_facts (entity_slug, fact${forgotten ? ", forgotten_at" : ""})
         VALUES ('${entity}', 'f-${entity}'${forgotten ? ", NOW()" : ""})`);

  it("counts live facts filed under a bare namespace, apart from links", async () => {
    await livePage("people/x");
    await livePage("notes/a");
    await link("notes/a", "people");
    await fact("people");
    await fact("people");
    await fact("people", true);
    await fact("people/x");
    const r = await checkNamespaceOnlyTargets(storage.engine());
    expect(r.status).toBe("warn");
    expect(r.detail).toStartWith("1 link(s) and 2 fact(s)");
    expect(r.detail).toContain("notes/a -> people");
    expect(r.detail).toMatch(/facts e\.g\. people \(fact #\d+\), people \(fact #\d+\)/);
  });

  it("warns on facts alone and skips facts on a live bare page", async () => {
    await livePage("people/x");
    await livePage("projects");
    await livePage("projects/y");
    await fact("people");
    await fact("projects");
    const r = await checkNamespaceOnlyTargets(storage.engine());
    expect(r.status).toBe("warn");
    expect(r.detail).toStartWith("0 link(s) and 1 fact(s)");
    expect(r.detail).not.toContain("projects");
  });

  it("ignores a namespace only soft-deleted pages use", async () => {
    await livePage("people/x");
    await livePage("notes/a");
    await sql(`UPDATE pages SET deleted_at = NOW() WHERE slug = 'people/x'`);
    await link("notes/a", "people");
    const r = await checkNamespaceOnlyTargets(storage.engine());
    expect(r.status).toBe("ok");
  });
});

describe("checkDanglingSlugRedirects", () => {
  const sql = (q: string) => storage.engine().exec(q);
  const alias = (from: string, to: string) =>
    sql(`INSERT INTO slug_aliases (alias_slug, canonical_slug) VALUES ('${from}', '${to}')`);

  it("reports none on a clean store", async () => {
    const r = await checkDanglingSlugRedirects(storage.engine());
    expect(r.status).toBe("ok");
    expect(r.ok).toBe(true);
  });

  it("ignores a redirect to a live page", async () => {
    await sql(`INSERT INTO pages (slug, type, content_hash) VALUES ('people/new', 'note', 'h1')`);
    await alias("people/old", "people/new");
    const r = await checkDanglingSlugRedirects(storage.engine());
    expect(r.status).toBe("ok");
  });

  it("lists redirects to a missing or soft-deleted page", async () => {
    await sql(`INSERT INTO pages (slug, type, content_hash) VALUES ('people/gone', 'note', 'h2')`);
    await sql(`UPDATE pages SET deleted_at = NOW() WHERE slug = 'people/gone'`);
    await alias("people/a", "people/nowhere");
    await alias("people/b", "people/gone");
    const r = await checkDanglingSlugRedirects(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("warn");
    expect(r.detail).toStartWith("2 slug redirect(s)");
    expect(r.detail).toContain("people/a -> people/nowhere");
    expect(r.detail).toContain("people/b -> people/gone");
  });
});

describe("checkOutsideContentFences", () => {
  // Assembled from fragments so this file never carries a live marker.
  const marker = ["<!", "--- ", "memrain", ":facts:begin -->"].join("");
  const legacy = ["<!", "--- ", "memex", ":takes:begin -->"].join("");
  const page = (slug: string, type: string, body: string, truth = "{}") =>
    storage.engine().exec(
      `INSERT INTO pages (slug, type, content_hash, markdown_body, compiled_truth) VALUES ('${slug}', '${type}', '${slug}', '${body}', '${truth}'::jsonb)`,
    );

  it("reports none on a clean store", async () => {
    await page("notes/plain", "note", "memrain: facts in prose is not a marker");
    const r = await checkOutsideContentFences(storage.engine());
    expect(r.status).toBe("ok");
    expect(r.ok).toBe(true);
    expect(r.detail).toContain("synthesis");
  });

  it("lists every live page type that carries a marker, skipping synthesis pages", async () => {
    await page("conversations/c1", "conversation", `hi\n${marker}\n`);
    await page("notes/n1", "note", `x\n${legacy}\n`);
    await page("synthesis/q1", "synthesis", `${marker}\n`);
    await page("notes/gone", "note", `${marker}\n`);
    await storage.engine().exec(`UPDATE pages SET deleted_at = NOW() WHERE slug = 'notes/gone'`);
    const r = await checkOutsideContentFences(storage.engine());
    expect(r.ok).toBe(true);
    expect(r.status).toBe("warn");
    expect(r.detail).toStartWith("2 page(s)");
    expect(r.detail).toContain("conversations/c1");
    expect(r.detail).toContain("notes/n1");
    expect(r.detail).not.toContain("synthesis/q1");
    expect(r.detail).not.toContain("notes/gone");
    expect(r.detail).toContain("synthesis");
  });

  it("skips a page an outside-text writer marked, and still lists an unmarked one", async () => {
    await page("github/o/r/issues/1", "github-issue", `body\n${marker}\n`, '{"outside_neutralized": 1}');
    await page("notes/planted", "note", `x\n${marker}\n`);
    const r = await checkOutsideContentFences(storage.engine());
    expect(r.status).toBe("warn");
    expect(r.detail).toStartWith("1 page(s)");
    expect(r.detail).toContain("notes/planted");
    expect(r.detail).not.toContain("github/o/r/issues/1");
  });
});

describe("ops probe exit-code invariant", () => {
  // Every ops probe reports both fields; `ok` is only the exit-code view of
  // `status`, so the two can never disagree about what fails the process.
  it("holds ok === (status !== 'fail') across every probe on a clean store", async () => {
    const e = storage.engine();
    for (const probe of [
      checkStaleLocks,
      checkQueueHealth,
      checkSchemaVersion,
      checkEmbeddingWidth,
      checkInvalidIndexes,
      checkDuplicatePages,
      checkFenceRowsWithoutMarkers,
      checkNamespaceOnlyTargets,
      checkDanglingSlugRedirects,
      checkOutsideContentFences,
    ]) {
      const r = await probe(e);
      expect(r.ok).toBe(r.status !== "fail");
    }
  });
});

describe("buildRemediationEnvelope", () => {
  it("stays green when every check passed and the plan is empty", () => {
    const checks = [
      { name: "config", ok: true },
      { name: "schema-version", ok: true },
    ];
    const env = buildRemediationEnvelope(
      buildRemediationPlan({ signals: checks.map((c) => ({ check: c.name, ok: c.ok })) }),
      checks,
    );
    expect(env.ok).toBe(true);
    expect(env.failing_checks).toBeUndefined();
  });

  it("cannot report an all-clear for a failing check the classifier has no action for", () => {
    // schema-version is not one of the check names classifyRemediation acts on,
    // so the plan comes back empty even though the brain is unhealthy.
    const checks = [
      { name: "config", ok: true },
      { name: "schema-version", ok: false },
    ];
    const plan = buildRemediationPlan({
      signals: checks.map((c) => ({ check: c.name, ok: c.ok })),
    });
    expect(plan.actions).toHaveLength(0);

    const env = buildRemediationEnvelope(plan, checks);
    expect(env.ok).toBe(false);
    expect(env.failing_checks).toEqual(["schema-version"]);
  });

  it("names every failing check, not just the first", () => {
    const checks = [
      { name: "pglite", ok: false },
      { name: "queue-health", ok: false },
      { name: "eval-trend", ok: true },
    ];
    const env = buildRemediationEnvelope(
      buildRemediationPlan({ signals: checks.map((c) => ({ check: c.name, ok: c.ok })) }),
      checks,
    );
    expect(env.ok).toBe(false);
    expect(env.failing_checks).toEqual(["pglite", "queue-health"]);
  });
});

/** The emitted `--remediate` envelope plus the exit code the run left behind. */
interface RemediateRun {
  emitted: {
    ok: boolean;
    submitted: boolean;
    mode: string;
    dry_run?: boolean;
    plan: { ok: boolean; failing_checks?: string[] };
  };
  exitCode: number | undefined;
}

/**
 * Drive the real `runDoctor` against a throwaway brain and capture what it
 * printed. Asserting on the envelope builder alone is what let the top-level
 * `ok` and the exit code drift from the plan's verdict, so the contract is
 * pinned on what a monitoring wrapper actually sees.
 */
async function runRemediate(dir: string, breakVault: boolean): Promise<RemediateRun> {
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "brain.pglite");
  const cfgPath = join(dir, "config.json");
  writeFileSync(
    cfgPath,
    JSON.stringify({
      database: { type: "pglite", path: dbPath },
      embedding: {
        provider: "bedrock-titan",
        model: "amazon.titan-embed-text-v2:0",
        region: "eu-west-1",
      },
      // An unreadable vault reds the `vault` check while the engine underneath
      // stays perfectly healthy — the case that used to report a green brain.
      storage: breakVault ? { vault: join(dir, "no-such-vault") } : {},
    }),
  );

  // os.homedir() caches at process start in Bun, so the config path is passed
  // explicitly; the vault env is cleared so the config's own value decides.
  const prevVault = process.env.MEMRAIN_VAULT_PATH;
  delete process.env.MEMRAIN_VAULT_PATH;
  const prevExit = process.exitCode;
  process.exitCode = 0;
  const captured: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => {
    captured.push(args.map(String).join(" "));
  };
  let exitCode: number | undefined;
  try {
    await runDoctor({ configPath: cfgPath, argv: ["--remediate"] });
    exitCode = process.exitCode;
  } finally {
    console.log = origLog;
    restoreExitCode(prevExit);
    if (prevVault !== undefined) process.env.MEMRAIN_VAULT_PATH = prevVault;
  }
  return { emitted: JSON.parse(captured.join("\n")), exitCode };
}

describe("doctor --remediate envelope", () => {
  it("refuses a cap that is not a number before any work, instead of running without one", async () => {
    for (const cap of [["--max-usd", "five"], ["--max-usd=0,50"], ["--max-usd="], ["--max-jobs", "ten"], ["--max-jobs", "-1"]]) {
      await expect(runDoctor({ configPath: join(tmp, "no-config.json"), argv: ["--remediate", "--execute", ...cap] }))
        .rejects.toThrow(/--max-(usd|jobs) needs a number/);
    }
  });

  it("reports ok and exits zero on a healthy brain", async () => {
    const { emitted, exitCode } = await runRemediate(join(tmp, "healthy"), false);
    expect(emitted.mode).toBe("remediate");
    expect(emitted.submitted).toBe(true);
    expect(emitted.dry_run).toBe(true); // no --execute / --yes
    expect(emitted.ok).toBe(true);
    expect(exitCode).toBe(0);
  });

  it("exits non-zero and reports ok:false when a check failed, while still saying the submission ran", async () => {
    const { emitted, exitCode } = await runRemediate(join(tmp, "broken"), true);
    expect(emitted.plan.failing_checks).toContain("vault");
    // The brain is not healthy, and a cron probe reads the exit code…
    expect(emitted.ok).toBe(false);
    expect(exitCode).toBe(1);
    // …while the submission itself ran fine, and that stays visible.
    expect(emitted.submitted).toBe(true);
  });
});

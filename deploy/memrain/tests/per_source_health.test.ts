/**
 * Per-source (per-tenant) health breakdown — collectPerSourceHealth. Seeds a
 * PGLite brain with docs across multiple source_ids (one fully embedded, one
 * with NO embeddings, one code-only, plus NULL-source docs) and asserts the
 * per-source rows, the '(unclassified)' NULL bucket, grant scoping, and that
 * the whole-brain metric is unaffected. No Bedrock.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import {
  brainHealthMetrics,
  collectPerSourceHealth,
  type PerSourceHealth,
} from "../src/core/source-health.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { runWithIsolation, type MemberIsolation } from "../src/core/member-isolation.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";

const dir = mkdtempSync(join(tmpdir(), "memrain-persrc-"));
let storage: Storage;

const ZERO_VEC = `[${Array(1024).fill(0).join(",")}]`;

function byId(rows: PerSourceHealth[]): Record<string, PerSourceHealth> {
  return Object.fromEntries(rows.map((r) => [r.source_id, r]));
}

beforeAll(async () => {
  storage = new Storage({ dbPath: join(dir, "db") });
  await storage.init();
  const e = storage.raw();

  // The sources registry has a FK from documents.source_id → sources.id.
  await e.query(
    `INSERT INTO sources (id, kind, path_prefix) VALUES
       ('vault', 'vault', 'notes/'),
       ('mail', 'vault', 'mail/')`,
  );

  // vault: 2 markdown chunks, BOTH embedded → 100% coverage.
  await e.query(
    `INSERT INTO documents (id, source_id, source_path, title, frontmatter, updated_at)
     VALUES ('v1', 'vault', 'notes/a.md', 'A', '{}'::jsonb, NOW())`,
  );
  await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('v1c0','v1',0,'alpha')`);
  await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('v1c1','v1',1,'beta')`);
  await e.query(`INSERT INTO embeddings (chunk_id, vector, model) VALUES ('v1c0', $1::vector, 'test')`, [ZERO_VEC]);
  await e.query(`INSERT INTO embeddings (chunk_id, vector, model) VALUES ('v1c1', $1::vector, 'test')`, [ZERO_VEC]);

  // mail: 2 markdown chunks, NONE embedded → 0% coverage (the broken tenant).
  await e.query(
    `INSERT INTO documents (id, source_id, source_path, title, frontmatter, updated_at)
     VALUES ('m1', 'mail', 'mail/x.md', 'X', '{}'::jsonb, NOW())`,
  );
  await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('m1c0','m1',0,'gamma')`);
  await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('m1c1','m1',1,'delta')`);

  // mail: a code-only doc → its chunk is graph-only, excluded from coverage.
  await e.query(
    `INSERT INTO documents (id, source_id, source_path, title, frontmatter, updated_at)
     VALUES ('m2', 'mail', 'mail/y.ts', 'y.ts', '{"kind":"code"}'::jsonb, NOW())`,
  );
  await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('m2c0','m2',0,'function g(){}')`);

  // NULL-source doc (no source_id) → the '(unclassified)' bucket.
  await e.query(
    `INSERT INTO documents (id, source_path, title, frontmatter, updated_at)
     VALUES ('u1', 'loose/z.md', 'Z', '{}'::jsonb, NOW())`,
  );
  await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('u1c0','u1',0,'epsilon')`);
});

afterAll(async () => {
  await storage.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("collectPerSourceHealth — unscoped (local)", () => {
  it("reports each source's counts + coverage and surfaces the NULL bucket", async () => {
    const rows = await collectPerSourceHealth(storage.raw());
    const m = byId(rows);

    // Three buckets: vault, mail, '(unclassified)'.
    expect(rows.map((r) => r.source_id).sort()).toEqual([
      "(unclassified)",
      "mail",
      "vault",
    ]);

    // vault: 1 doc, 2 embeddable chunks, both embedded → 100%.
    expect(m["vault"]!.document_count).toBe(1);
    expect(m["vault"]!.chunk_count).toBe(2);
    expect(m["vault"]!.embeddable_chunks).toBe(2);
    expect(m["vault"]!.embedded_chunks).toBe(2);
    expect(m["vault"]!.embed_coverage_pct).toBeCloseTo(1, 5);
    expect(m["vault"]!.code_chunks).toBe(0);

    // mail: 2 docs (1 markdown + 1 code), 3 chunks total, 2 embeddable & 0
    // embedded → 0% (the broken tenant), 1 code chunk excluded from coverage.
    expect(m["mail"]!.document_count).toBe(2);
    expect(m["mail"]!.chunk_count).toBe(3);
    expect(m["mail"]!.embeddable_chunks).toBe(2);
    expect(m["mail"]!.embedded_chunks).toBe(0);
    expect(m["mail"]!.embed_coverage_pct).toBe(0);
    expect(m["mail"]!.code_chunks).toBe(1);

    // unclassified NULL-source bucket is visible, not hidden.
    expect(m["(unclassified)"]!.document_count).toBe(1);
    expect(m["(unclassified)"]!.chunk_count).toBe(1);
    expect(m["(unclassified)"]!.embeddable_chunks).toBe(1);
    expect(m["(unclassified)"]!.embedded_chunks).toBe(0);
  });

  it("reports a non-negative lag per source", async () => {
    const rows = await collectPerSourceHealth(storage.raw());
    for (const r of rows) {
      expect(r.lag_seconds).not.toBeNull();
      expect(r.lag_seconds!).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("collectPerSourceHealth — scoped (remote grant)", () => {
  it("returns only granted sources and never the NULL bucket", async () => {
    const rows = await collectPerSourceHealth(storage.raw(), ["mail"]);
    expect(rows.map((r) => r.source_id)).toEqual(["mail"]);
    // No '(unclassified)' — a NULL source matches no grant.
    expect(rows.some((r) => r.source_id === "(unclassified)")).toBe(false);
    expect(rows[0]!.embed_coverage_pct).toBe(0);
  });

  it("an empty grant sees no rows", async () => {
    const rows = await collectPerSourceHealth(storage.raw(), []);
    expect(rows).toEqual([]);
  });
});

describe("whole-brain metric is unchanged by the per-source axis", () => {
  it("brainHealthMetrics aggregates all sources as before", async () => {
    const h = await brainHealthMetrics(storage.raw());
    // Embeddable across everything: vault 2 + mail 2 + unclassified 1 = 5.
    // Embedded: vault 2. Code: 1 (mail).
    expect(h.embeddable_chunks).toBe(5);
    expect(h.embedded_chunks).toBe(2);
    expect(h.code_chunks).toBe(1);
    expect(h.embed_coverage_pct).toBeCloseTo(2 / 5, 5);
  });
});

describe("health ignores documents on their way out", () => {
  it("drops soft-deleted and archived documents from every count", async () => {
    const e = storage.raw();
    const before = byId(await collectPerSourceHealth(e, ["vault"]))["vault"]!;
    const brainBefore = await brainHealthMetrics(e);
    await e.query(
      `INSERT INTO documents (id, source_id, source_path, title, frontmatter, updated_at, deleted_at)
       VALUES ('vgone', 'vault', 'notes/gone.md', 'Gone', '{}'::jsonb, NOW(), NOW())`,
    );
    await e.query(
      `INSERT INTO documents (id, source_id, source_path, title, frontmatter, updated_at, archived)
       VALUES ('varch', 'vault', 'notes/arch.md', 'Arch', '{}'::jsonb, NOW(), true)`,
    );
    await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('vgonec0','vgone',0,'x')`);
    await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('varchc0','varch',0,'y')`);
    try {
      const after = byId(await collectPerSourceHealth(e, ["vault"]))["vault"]!;
      expect(after.document_count).toBe(before.document_count);
      expect(after.embeddable_chunks).toBe(before.embeddable_chunks);
      expect((await brainHealthMetrics(e)).embeddable_chunks).toBe(brainBefore.embeddable_chunks);
    } finally {
      await e.query(`DELETE FROM documents WHERE id IN ('vgone', 'varch')`);
    }
  });
});

/** The tool's answer; an error's text is not always JSON, so only its flag counts. */
async function tool(name: string, authInfo?: AuthInfo, on: Storage = storage) {
  const r = await dispatchTool(on, { name, arguments: {} }, authInfo ? { authInfo } : {});
  return { isError: r.isError === true, body: r.isError ? null : JSON.parse(r.content[0]!.text) };
}

/** The same brain, where the scan over the chunks throws `error`. */
function failing(error: Error): Storage {
  const real = storage.engine();
  const engine = new Proxy(real, {
    get(target, key) {
      if (key === "query") {
        return (sql: string, params?: unknown[]) => /AS embeddable/.test(sql) ? Promise.reject(error) : target.query(sql, params);
      }
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  }) as Engine;
  return Object.create(storage, { engine: { value: () => engine } }) as Storage;
}
const TIMEOUT = () => Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
const BROKEN = () => Object.assign(new Error('relation "embeddings" does not exist'), { code: "42P01" });

describe("source_health over MCP", () => {
  // A credential that names no source: its read scope resolves to undefined, as the operator's does.
  const reader: AuthInfo = { token: "t", clientId: "reader", scopes: ["read"], isPublic: false };

  // Value: protects=no scope is not operator authority; fails_when=the roll-up or the NULL bucket follow readSources alone.
  it("gives a reader with no source grant its sources only, no whole-brain totals and no unclassified bucket", async () => {
    const { body } = await tool("source_health", reader);
    expect(body.health).toBeUndefined();
    expect(body.perSource.map((r: PerSourceHealth) => r.source_id)).toEqual(["mail", "vault"]);
  });

  it("gives the operator the whole-brain totals and the unclassified bucket", async () => {
    const { body } = await tool("source_health");
    expect(body.health.embeddable_chunks).toBe(5);
    expect(body.perSource.map((r: PerSourceHealth) => r.source_id)).toContain("(unclassified)");
  });

  it("says it could not check when the scan times out, and fails when the schema is broken", async () => {
    const slow = await tool("source_health", reader, failing(TIMEOUT()));
    expect(slow.isError).toBe(false);
    expect(slow.body).toEqual({ ok: true, perSource: null, could_not_check: expect.stringContaining("statement timeout") });
    expect((await tool("source_health", reader, failing(BROKEN()))).isError).toBe(true);
  });
});

describe("operator health tools", () => {
  it("get_status_snapshot keeps lag and jobs when the chunk scan times out, and fails when the schema is broken", async () => {
    const { isError, body } = await tool("get_status_snapshot", undefined, failing(TIMEOUT()));
    expect(isError).toBe(false);
    expect(body.health).toEqual({
      embeddable_chunks: null, embedded_chunks: null, embed_coverage_pct: null, code_chunks: null,
      lag_seconds: expect.any(Number), queue_depth: 0, failed_jobs_24h: 0,
      could_not_check: expect.stringContaining("statement timeout"),
    });
    expect((await tool("get_status_snapshot", undefined, failing(BROKEN()))).isError).toBe(true);
  });

  it("run_doctor reports a timed-out scan as not checked and any other failure as a failure", async () => {
    const coverage = async (e: Error) =>
      (await tool("run_doctor", undefined, failing(e))).body.checks.find((c: { name: string }) => c.name === "embed-coverage");
    expect(await coverage(TIMEOUT())).toMatchObject({ ok: true, status: "warn", detail: expect.stringContaining("could not check") });
    expect(await coverage(BROKEN())).toMatchObject({ ok: false, status: "fail" });
  });
});

describe("counts leave out page mirrors the caller may not read", () => {
  // Value: protects=a count tells a caller nothing about a page built from a source it may not read;
  // fails_when=the per-source queries filter by source only.
  it("for a caller with a read set, by the origin of the mirrored page", async () => {
    const e = storage.raw();
    await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('person-alice', 'vault', 'alice/'), ('team', 'vault', 'team/')`);
    for (const [id, path] of [["t1", "page://team/concepts/moves"], ["t2", "page-truth://team/concepts/moves"], ["t3", "page://team/concepts/open"]] as const) {
      await e.query(`INSERT INTO documents (id, source_id, source_path, title, frontmatter, updated_at) VALUES ($1, 'team', $2, 'T', '{}'::jsonb, NOW())`, [id, path]);
      await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ($1 || 'c', $1, 0, 'text')`, [id]);
    }
    await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', 'concepts/moves', 'person-alice')`);
    const as = async (readSet: string[]) => {
      const iso: MemberIsolation = { closed: [], ownSources: [], readSet };
      const row = (await runWithIsolation(iso, null, () => collectPerSourceHealth(e, ["team"])))[0]!;
      return [row.document_count, row.chunk_count];
    };
    expect(await as(["team"])).toEqual([1, 1]);
    expect(await as(["person-alice", "team"])).toEqual([3, 3]);
    expect((await collectPerSourceHealth(e, ["team"]))[0]!.document_count).toBe(3);
  });

  it("for a remote reader, a page built from an owner-only source", async () => {
    const e = storage.raw();
    await e.query(`UPDATE sources SET owner_only = true WHERE id = 'person-alice'`);
    expect((await collectPerSourceHealth(e, ["team"], { remote: true }))[0]!.document_count).toBe(1);
    expect((await collectPerSourceHealth(e, ["team"]))[0]!.document_count).toBe(3);
  });

  // Value: protects=a diary leaves no trace in a count or in the lag; fails_when=its mirror is counted for anyone but the operator.
  it("for anyone but the operator, a diary page by its address or its type", async () => {
    const e = storage.raw();
    await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('desk', 'vault', 'desk/')`);
    for (const [slug, type, age] of [["notes/open", "note", 7200], ["life/diary/2026-01-02", "note", 0], ["notes/day", " Journal", 0]] as const) {
      await e.query(`INSERT INTO pages (slug, type, title, markdown_body, content_hash, source_id) VALUES ($1, $2, 'T', 'text', 'h', 'desk')`, [slug, type]);
      for (const scheme of ["page", "page-truth"]) {
        const id = `desk-${scheme}-${slug}`;
        await e.query(
          `INSERT INTO documents (id, source_id, source_path, title, frontmatter, updated_at)
           VALUES ($1, 'desk', $2, 'T', '{}'::jsonb, NOW() - $3::int * INTERVAL '1 second')`, [id, `${scheme}://desk/${slug}`, age]);
        await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ($1, $2, 0, 'text')`, [`${id}-c`, id]);
      }
    }
    const reader = (await collectPerSourceHealth(e, ["desk"], { remote: true }))[0]!;
    expect([reader.document_count, reader.chunk_count, reader.embeddable_chunks]).toEqual([2, 2, 2]);
    expect(reader.lag_seconds).toBeGreaterThanOrEqual(7200);
    const own = (await collectPerSourceHealth(e, ["desk"]))[0]!;
    expect([own.document_count, own.chunk_count]).toEqual([6, 6]);
    expect(own.lag_seconds).toBeLessThan(7200);
    for (const isPublic of [false, true]) {
      const { body } = await tool("source_health", { token: "t", clientId: "reader", scopes: ["read"], isPublic });
      expect(body.perSource.find((r: PerSourceHealth) => r.source_id === "desk").document_count).toBe(2);
    }
  });
});

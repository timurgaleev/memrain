/**
 * Transcript ingest end to end on PGLite: idempotent re-runs, stale-part
 * deletion within one source, whole-session secret handling, vector coverage
 * of a long session, and the CLI's refusals and dry run.
 *
 * Credential fixtures are assembled at run time so no literal credential
 * shape sits in the repository.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setSecretMarkerKey } from "../src/core/secret-marker-key.ts";
import { Storage } from "../src/core/storage.ts";
import { deletePage, getPage, putPage, restorePage } from "../src/core/pages.ts";
import { parseFactsFence } from "../src/core/facts-fence.ts";
import { mirrorPage, pageSourcePath } from "../src/core/page-index.ts";
import { fingerprintSecret } from "../src/core/secret-scan.ts";
import { listRecentTranscripts } from "../src/core/transcripts-read.ts";
import { mergePage } from "../src/core/entity-merge.ts";
import { ingestSessions, prepareSession } from "../src/core/transcripts/ingest.ts";
import type { TranscriptSession } from "../src/core/transcripts/types.ts";
import { runTranscripts } from "../src/commands/transcripts.ts";
import { setRuntimeConfig } from "../src/core/runtime-config.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { restoreEnvAfterAll } from "./helpers/restore-env.ts";

restoreEnvAfterAll();

const embedFn = async (t: string) => deterministicEmbed(t);
const PAT = `memex_${"cd34".repeat(16)}`;
const T0 = Date.parse("2026-04-02T08:00:00Z");

function session(id: string, n: number, filler = 1500, text?: (i: number) => string): TranscriptSession {
  return {
    format: "chatgpt",
    id,
    title: `Session ${id}`,
    startedAt: T0,
    messages: Array.from({ length: n }, (_, i) => ({
      id: `${id}-m${i}`,
      role: i % 2 === 0 ? ("user" as const) : ("assistant" as const),
      speaker: i % 2 === 0 ? "User" : "ChatGPT",
      text: text ? text(i) : `turn ${i} ${"words about retrieval ".repeat(filler / 22)}`,
      ts: T0 + i * 1000,
    })),
  };
}

/** The conversation after its person took back everything past the first `n` turns. */
function rewound(long: TranscriptSession, n: number): TranscriptSession {
  return { ...long, messages: long.messages.slice(0, n), removed: long.messages.slice(n) };
}

async function count(storage: Storage, sql: string, params: unknown[] = []): Promise<number> {
  const r = await storage.engine().query<{ n: number }>(sql, params);
  return Number(r.rows[0]!.n);
}

async function liveParts(storage: Storage, base: string): Promise<string[]> {
  const r = await storage.engine().query<{ slug: string }>(
    `SELECT slug FROM pages WHERE slug LIKE $1 AND deleted_at IS NULL ORDER BY slug`,
    [`${base}-p%`],
  );
  return r.rows.map((x) => x.slug);
}

async function chunkCount(storage: Storage, slug: string, sourceId: string): Promise<number> {
  return count(
    storage,
    `SELECT COUNT(*)::int AS n FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.source_path = $1`,
    [pageSourcePath(slug, sourceId)],
  );
}

let tmp: string;
let storage: Storage;
const savedDisposition = process.env.MEMRAIN_SECRET_SCAN_DISPOSITION;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-transcripts-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  for (const id of ["alpha", "other"]) {
    await storage.engine().query(`INSERT INTO sources (id, kind, path_prefix) VALUES ($1, 'other', $2)`, [id, `/srv/${id}`]);
  }
});
afterEach(async () => {
  if (savedDisposition === undefined) delete process.env.MEMRAIN_SECRET_SCAN_DISPOSITION;
  else process.env.MEMRAIN_SECRET_SCAN_DISPOSITION = savedDisposition;
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("ingestSessions", () => {
  it("writes conversation parts under the source, and an unchanged re-run writes nothing", async () => {
    const s = session("abc", 60);
    const first = await ingestSessions(storage, [s], { sourceId: "default", embedFn, ref: "t" });
    expect(first.parts_written).toBeGreaterThan(1);
    const parts = await liveParts(storage, "transcripts/chatgpt/abc");
    expect(parts).toHaveLength(first.parts_written);
    const p1 = await getPage(storage, "transcripts/chatgpt/abc-p1");
    expect(p1).toMatchObject({ type: "conversation", source_id: "default" });
    expect(await chunkCount(storage, "transcripts/chatgpt/abc-p1", "default")).toBeGreaterThan(0);

    const versions = await count(storage, `SELECT COUNT(*)::int AS n FROM page_versions`);
    const logs = await count(storage, `SELECT COUNT(*)::int AS n FROM ingest_log`);
    expect(logs).toBe(1);
    const again = await ingestSessions(storage, [s], { sourceId: "default", embedFn, ref: "t" });
    expect(again).toMatchObject({ parts_written: 0, parts_deleted: 0, parts_unchanged: first.parts_written });
    expect(await count(storage, `SELECT COUNT(*)::int AS n FROM page_versions`)).toBe(versions);
    expect(await count(storage, `SELECT COUNT(*)::int AS n FROM ingest_log`)).toBe(logs);
  });

  it("a message line that is a fence marker stays searchable and never becomes facts", async () => {
    const begin = ["<!--- memrain", ":facts:begin -->"].join("");
    const end = ["<!--- memrain", ":facts:end -->"].join("");
    const quoted = [
      "the parser looks for these lines:",
      begin,
      "| # | claim | confidence |",
      "|---|---|---|",
      "| 1 | fenceBounds-needle | 1 |",
      end,
    ].join("\n");
    const s = { ...session("mk", 2), messages: [{ id: "m1", role: "user" as const, speaker: "User", text: quoted, ts: T0 }] };
    await ingestSessions(storage, [s], { sourceId: "default", embedFn, ref: "t" });
    const chunks = await storage.engine().query<{ content: string }>(
      `SELECT content FROM chunks WHERE content LIKE '%fenceBounds-needle%'`,
    );
    expect(chunks.rows).toHaveLength(1);
    expect(parseFactsFence((await getPage(storage, "transcripts/chatgpt/mk-p1"))!.markdown_body)).toEqual([]);
  });

  it("an inline mention of a fence marker was never a fence (control)", async () => {
    const begin = ["<!--- memrain", ":facts:begin -->"].join("");
    const quoted = `the parser looks for ${begin} and then rows like | 1 | inline-needle | 1 |`;
    const s = { ...session("mi", 2), messages: [{ id: "m1", role: "user" as const, speaker: "User", text: quoted, ts: T0 }] };
    await ingestSessions(storage, [s], { sourceId: "default", embedFn, ref: "t" });
    const chunks = await storage.engine().query<{ content: string }>(
      `SELECT content FROM chunks WHERE content LIKE '%inline-needle%'`,
    );
    expect(chunks.rows).toHaveLength(1);
  });

  it("stops once its signal aborts: a session it wrote is whole, the next one is not begun", async () => {
    const abort = new AbortController();
    const aborting = async (t: string) => {
      abort.abort(new Error("lost its claim"));
      return embedFn(t);
    };
    await expect(
      ingestSessions(storage, [session("cut", 60)], { sourceId: "default", embedFn: aborting, signal: abort.signal }),
    ).rejects.toThrow("lost its claim");
    const parts = prepareSession(session("cut", 60)).parts;
    expect(await liveParts(storage, "transcripts/chatgpt/cut")).toHaveLength(parts.length);
    expect(await chunkCount(storage, parts[1]!.slug, "default")).toBe(0);
    await expect(
      ingestSessions(storage, [session("never", 60)], { sourceId: "default", embedFn, signal: abort.signal }),
    ).rejects.toThrow("lost its claim");
    expect(await liveParts(storage, "transcripts/chatgpt/never")).toHaveLength(0);
  });

  it("soft-deletes the parts a rewound session no longer has, only in its own source", async () => {
    const long = session("shrink", 80);
    const first = await ingestSessions(storage, [long], { sourceId: "default", embedFn });
    expect(first.parts_written).toBeGreaterThanOrEqual(3);
    // A page in another source that happens to share the prefix.
    await putPage(storage, {
      slug: "transcripts/chatgpt/shrink-p99",
      type: "conversation",
      allowAdHocType: true,
      markdown_body: "User: someone else's page",
      source_id: "other",
    });

    const r = await ingestSessions(storage, [rewound(long, 4)], { sourceId: "default", embedFn });
    expect(r.parts_deleted).toBe(first.parts_written - 1);
    expect(await liveParts(storage, "transcripts/chatgpt/shrink")).toEqual([
      "transcripts/chatgpt/shrink-p1",
      "transcripts/chatgpt/shrink-p99",
    ]);
    expect(await chunkCount(storage, "transcripts/chatgpt/shrink-p2", "default")).toBe(0);
    expect(await chunkCount(storage, "transcripts/chatgpt/shrink-p1", "default")).toBeGreaterThan(0);
    expect((await getPage(storage, "transcripts/chatgpt/shrink-p99"))?.deleted_at).toBeNull();
  });

  it("stores a credential redacted in every part and audits it by fingerprint", async () => {
    const s = session("secret", 40, 1500, (i) => `turn ${i} token ${PAT} ${"padding text ".repeat(120)}`);
    const r = await ingestSessions(storage, [s], { sourceId: "default", embedFn });
    expect(r.parts_written).toBeGreaterThan(1);
    expect(r.redactions).toBe(40);
    for (const slug of await liveParts(storage, "transcripts/chatgpt/secret")) {
      const body = (await getPage(storage, slug))!.markdown_body;
      expect(body).not.toContain(PAT);
      expect(body).toContain(`[REDACTED:memex-pat:${fingerprintSecret(PAT)}]`);
    }
    const chunks = await storage.engine().query<{ content: string }>(`SELECT content FROM chunks`);
    for (const c of chunks.rows) expect(c.content).not.toContain(PAT);
    const audit = await storage.engine().query<{ summary: string; source_ref: string }>(
      `SELECT summary, source_ref FROM ingest_log WHERE source_type = 'secret-redacted'`,
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.source_ref).toBe("transcripts/chatgpt/secret");
    expect(audit.rows[0]!.summary).toContain(fingerprintSecret(PAT));
    expect(audit.rows[0]!.summary).not.toContain(PAT);
  });

  it("redacts a bare echo in the title and earlier messages of a value claimed later", () => {
    const token = "Zx9Kq2Lm7Np4Rt8Vw3Yb6Hd1Fg5";
    const s = session("echo", 3, 1500, (i) =>
      i === 0 ? `my token is ${token}, keep it` : i === 1 ? "noted" : `curl -H "Authorization: Bearer ${token}" https://api.example.com`,
    );
    const prepared = prepareSession({ ...s, title: `debugging ${token}` });
    expect(prepared.session.title).not.toContain(token);
    for (const m of prepared.session.messages) expect(m.text).not.toContain(token);
    expect(prepared.session.messages[0]!.text).toContain("[REDACTED:bearer-token-echo:");
    for (const p of prepared.parts) expect(p.body).not.toContain(token);
  });

  it("refuses the whole session under the reject disposition", async () => {
    process.env.MEMRAIN_SECRET_SCAN_DISPOSITION = "reject";
    // The credential sits in the last message, so a per-part scan would have
    // written the earlier parts first.
    const s = session("refused", 60, 1500, (i) => (i === 59 ? `late ${PAT}` : `turn ${i} ${"filler ".repeat(300)}`));
    const clean = session("fine", 2);
    const r = await ingestSessions(storage, [s, clean], { sourceId: "default", embedFn });
    expect(r).toMatchObject({ sessions_rejected: 1, parts_written: 1 });
    expect(await liveParts(storage, "transcripts/chatgpt/refused")).toEqual([]);
    expect(await count(storage, `SELECT COUNT(*)::int AS n FROM ingest_log WHERE source_type = 'secret-rejected'`)).toBe(1);
  });

  it("does not re-audit a refused session on an unchanged re-run", async () => {
    process.env.MEMRAIN_SECRET_SCAN_DISPOSITION = "reject";
    const s = session("again", 4, 1500, (i) => (i === 3 ? `late ${PAT}` : `turn ${i}`));
    for (let run = 0; run < 3; run++) {
      const r = await ingestSessions(storage, [s], { sourceId: "default", embedFn });
      expect(r.sessions_rejected).toBe(1);
    }
    expect(await count(storage, `SELECT COUNT(*)::int AS n FROM ingest_log`)).toBe(1);
  });

  it("audits flagged credentials once per written part, and not again on a re-run", async () => {
    process.env.MEMRAIN_SECRET_SCAN_DISPOSITION = "flag";
    const s = session("flagged", 40, 1500, (i) => `turn ${i} token ${PAT} ${"padding text ".repeat(120)}`);
    const first = await ingestSessions(storage, [s], { sourceId: "default", embedFn });
    expect(first.parts_written).toBeGreaterThan(1);
    expect((await getPage(storage, "transcripts/chatgpt/flagged-p1"))!.markdown_body).toContain(PAT);
    // Rows come from each written part, not from a session-level row on top.
    const refs = await storage.engine().query<{ source_ref: string }>(
      `SELECT DISTINCT source_ref FROM ingest_log WHERE source_type = 'secret-flagged' ORDER BY source_ref`,
    );
    expect(refs.rows.length).toBeGreaterThan(0);
    for (const r of refs.rows) expect(r.source_ref).toMatch(/flagged-p\d+$/);
    const logs = await count(storage, `SELECT COUNT(*)::int AS n FROM ingest_log`);
    const again = await ingestSessions(storage, [s], { sourceId: "default", embedFn });
    expect(again).toMatchObject({ parts_written: 0, parts_unchanged: first.parts_written });
    expect(await count(storage, `SELECT COUNT(*)::int AS n FROM ingest_log`)).toBe(logs);
  });

  it("fails a session whose part another source owns, and carries on with the rest", async () => {
    await putPage(storage, {
      slug: "transcripts/chatgpt/moved-p1",
      type: "conversation",
      allowAdHocType: true,
      markdown_body: "User: moved to a tenant",
      source_id: "other",
    });
    const r = await ingestSessions(storage, [session("moved", 2), session("after", 2)], {
      sourceId: "default",
      embedFn,
      ref: "t",
    });
    expect(r).toMatchObject({ sessions_failed: 1, sessions_rejected: 0, parts_written: 1 });
    expect(r.failed).toEqual([
      expect.objectContaining({ id: "moved", code: "permission_denied" }),
    ]);
    // The other tenant's slugs are not this caller's to learn.
    expect(r.failed[0]!.reason).not.toContain("moved-p1");
    expect(r.failed[0]!.reason).toContain("1 part(s)");
    expect((await getPage(storage, "transcripts/chatgpt/moved-p1"))!.source_id).toBe("other");
    expect(await liveParts(storage, "transcripts/chatgpt/after")).toEqual(["transcripts/chatgpt/after-p1"]);
    const log = await storage.engine().query<{ summary: string }>(
      `SELECT summary FROM ingest_log WHERE source_type = 'transcripts'`,
    );
    expect(log.rows).toHaveLength(1);
    expect(log.rows[0]!.summary).toContain("failed 1");
  });

  // Value: protects=a page a person keeps at an address a conversation would give one of its parts; fails_when=the import writes
  // over it, or deletes it as a part the conversation no longer has; why_new=only a part of another source was refused.
  it("never writes over, or deletes, a person's page at a part's address", async () => {
    const long = session("taken-one", 60);
    const parts = prepareSession(long).parts.map((p) => p.slug);
    expect(parts.length).toBeGreaterThan(1);
    const [first, second] = parts as [string, string];
    const base = first.slice(0, -"1".length);
    await putPage(storage, { slug: second, markdown_body: "a person's page", written_by: "person" });
    const refused = await ingestSessions(storage, [long, session("free-one", 2, 100)], { embedFn });
    expect(refused.failed).toEqual([{ id: "taken-one", code: "permission_denied", reason: expect.stringContaining(`“${second}”`) }]);
    expect((await getPage(storage, second))?.markdown_body).toBe("a person's page");
    expect(await getPage(storage, first)).toBeNull();

    // Past the end of a short conversation the page is only somebody's page.
    const past = `${base}${parts.length + 3}`;
    await putPage(storage, { slug: past, markdown_body: "another page", written_by: "person" });
    await deletePage(storage, second, "person");
    // Out of the way, and once written its own: also after a person's save dropped what it belongs to.
    expect((await ingestSessions(storage, [long], { embedFn })).sessions_failed).toBe(0);
    await putPage(storage, { slug: second, markdown_body: "edited by hand", compiled_truth: {}, written_by: "person" });
    expect((await ingestSessions(storage, [long], { embedFn })).sessions_failed).toBe(0);
    expect((await getPage(storage, past))?.markdown_body).toBe("another page");
  });

  it("fails a session whose part was merged away, and carries on with the rest", async () => {
    await ingestSessions(storage, [session("merged", 2)], { sourceId: "default", embedFn });
    await putPage(storage, { slug: "notes/canon", type: "note", markdown_body: "canonical", source_id: "default" });
    expect((await mergePage(storage, "transcripts/chatgpt/merged-p1", "notes/canon")).merged).toBe(true);

    const edited = session("merged", 2, 1500, (i) => `edited turn ${i}`);
    const r = await ingestSessions(storage, [edited, session("next", 2)], { sourceId: "default", embedFn });
    expect(r.sessions_failed).toBe(1);
    expect(r.failed[0]!.id).toBe("merged");
    expect(await liveParts(storage, "transcripts/chatgpt/next")).toEqual(["transcripts/chatgpt/next-p1"]);
  });

  it("writes nothing of a session when one of its parts was merged away", async () => {
    await ingestSessions(storage, [session("partial", 20)], { sourceId: "default", embedFn });
    await putPage(storage, { slug: "notes/canon", type: "note", markdown_body: "canonical", source_id: "default" });
    expect((await mergePage(storage, "transcripts/chatgpt/partial-p2", "notes/canon")).merged).toBe(true);

    const edited = { ...session("partial", 20, 1500, (i) => `edited ${i} token ${PAT} ${"padding text ".repeat(110)}`), removed: session("partial", 20).messages };
    const r = await ingestSessions(storage, [edited], { sourceId: "default", embedFn });
    expect(r).toMatchObject({ sessions_failed: 1, parts_written: 0 });
    expect((await getPage(storage, "transcripts/chatgpt/partial-p1"))!.markdown_body).toBe(prepareSession(session("partial", 20)).parts[0]!.body);
    const audit = await storage.engine().query<{ source_ref: string }>(
      `SELECT source_ref FROM ingest_log WHERE source_type = 'secret-redacted'`,
    );
    expect(audit.rows).toEqual([]);
  });

  it("splits a 5 MB session into searchable parts with vector coverage", async () => {
    const s = session("big", 2600, 2000);
    const r = await ingestSessions(storage, [s], { sourceId: "default", embedFn });
    expect(r.parts_written).toBeGreaterThanOrEqual(100);
    expect(r.mirror_failures).toBe(0);
    const docs = await storage.engine().query<{ source_path: string; skipped: boolean; chunks: number; vectors: number }>(
      `SELECT d.source_path,
              (d.frontmatter ? 'embed_skip') AS skipped,
              COUNT(c.id)::int AS chunks,
              COUNT(e.chunk_id)::int AS vectors
         FROM documents d
         LEFT JOIN chunks c ON c.document_id = d.id
         LEFT JOIN embeddings e ON e.chunk_id = c.id
        WHERE d.source_path LIKE 'page://transcripts/chatgpt/big-p%'
        GROUP BY d.source_path, d.frontmatter`,
    );
    expect(docs.rows).toHaveLength(r.parts_written);
    for (const d of docs.rows) {
      expect(d.skipped).toBe(false);
      expect(d.chunks).toBeGreaterThan(0);
      expect(d.vectors).toBe(d.chunks);
    }
  }, 180_000);

  it("lists ingested parts in get_recent_transcripts for their source only", async () => {
    await expect(ingestSessions(storage, [session("x", 2)], { sourceId: "nope" })).rejects.toThrow("unknown source");
    await ingestSessions(storage, [session("listed", 2)], { sourceId: "alpha", embedFn });
    const own = await listRecentTranscripts(storage.engine(), { sourceIds: ["alpha"] });
    expect(own.map((t) => [t.slug, t.type])).toEqual([["transcripts/chatgpt/listed-p1", "conversation"]]);
    expect(await listRecentTranscripts(storage.engine(), { sourceIds: [] })).toEqual([]);
    expect(await listRecentTranscripts(storage.engine(), { sourceIds: ["beta"] })).toEqual([]);
  });
});

describe("memrain transcripts ingest", () => {
  const cliTmp = mkdtempSync(join(tmpdir(), "memrain-transcripts-cli-"));
  const cfgPath = join(cliTmp, ".memex", "config.json");
  const exportPath = join(cliTmp, "conversations.json");
  let log: ReturnType<typeof spyOn>;

  beforeAll(() => {
    mkdirSync(join(cliTmp, ".memex"), { recursive: true });
    writeFileSync(
      cfgPath,
      JSON.stringify({
        database: { type: "pglite", path: join(cliTmp, ".memex", "brain.pglite") },
        embedding: { provider: "bedrock-titan", model: "amazon.titan-embed-text-v2:0", region: "eu-west-1" },
        storage: {},
      }),
    );
    writeFileSync(
      exportPath,
      JSON.stringify([
        {
          uuid: "cli-conv",
          name: "From the CLI",
          created_at: "2026-04-02T08:00:00Z",
          chat_messages: [
            { uuid: "u1", sender: "human", text: "Remember the deploy window", created_at: "2026-04-02T08:00:01Z" },
            { uuid: "u2", sender: "assistant", text: "Noted: Tuesdays.", created_at: "2026-04-02T08:00:02Z" },
          ],
        },
      ]),
    );
  });
  beforeEach(() => {
    log = spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => log.mockRestore());
  afterAll(() => rmSync(cliTmp, { recursive: true, force: true }));

  const lastJson = () => JSON.parse(String(log.mock.calls.at(-1)![0]));

  async function pagesInCliBrain(): Promise<number> {
    const cfg = JSON.parse(readFileSync(cfgPath, "utf-8"));
    const s = new Storage(cfg);
    await s.init();
    try {
      return await count(s, `SELECT COUNT(*)::int AS n FROM pages`);
    } finally {
      await s.close();
    }
  }

  it("refuses a binary file before parsing it", async () => {
    const bin = join(cliTmp, "export.bin");
    writeFileSync(bin, Buffer.from(`[{"uuid": "x"}] ${String.fromCharCode(0)} tail`));
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await runTranscripts({ sub: "ingest", file: bin, configPath: cfgPath })).toBe(1);
      expect(String(err.mock.calls[0]![0])).toContain("binary");
    } finally {
      err.mockRestore();
    }
  });

  it("exits non-zero on format drift", async () => {
    const odd = join(cliTmp, "odd.json");
    writeFileSync(odd, JSON.stringify([{ something: "else" }]));
    expect(await runTranscripts({ sub: "ingest", file: odd, json: true, configPath: cfgPath })).toBe(1);
    expect(lastJson()).toMatchObject({ ok: false, diagnostics: { format_drift: true, sessions: 0 } });
  });

  it("previews a chat that holds a credential without a brain to take the marker key from", async () => {
    const file = join(cliTmp, "with-key.json");
    const aws = ["AK", "IA", "Q3EXAMPLE7WXYZ12"].join("");
    writeFileSync(file, JSON.stringify([{
      uuid: "key-conv", name: "Keys", created_at: "2026-04-02T08:00:00Z",
      chat_messages: [{ uuid: "k1", sender: "human", text: `the key is ${aws}`, created_at: "2026-04-02T08:00:01Z" }],
    }]));
    setSecretMarkerKey(null);
    try {
      expect(await runTranscripts({ sub: "ingest", file, dryRun: true, json: true, configPath: cfgPath })).toBe(0);
      expect(lastJson()).toMatchObject({ ok: true, preview: { sessions: 1 } });
    } finally {
      setSecretMarkerKey("0".repeat(64));
    }
  });

  it("previews on --dry-run without writing, then imports for real", async () => {
    expect(await runTranscripts({ sub: "ingest", file: exportPath, dryRun: true, json: true, configPath: cfgPath })).toBe(0);
    expect(lastJson()).toMatchObject({
      ok: true,
      dry_run: true,
      diagnostics: { format: "claude-ai", format_drift: false, sessions: 1 },
      preview: { sessions: 1, parts: 1 },
    });
    expect(await pagesInCliBrain()).toBe(0);

    const run = () => runTranscripts({ sub: "ingest", file: exportPath, json: true, sourceId: "default", configPath: cfgPath, embedFn });
    expect(await run()).toBe(0);
    expect(lastJson().result).toMatchObject({ parts_written: 1, parts_deleted: 0 });
    expect(await run()).toBe(0);
    expect(lastJson().result).toMatchObject({ parts_written: 0, parts_unchanged: 1, parts_deleted: 0 });
  });

  // The switch lives in the database since 0.47; the gate must read it after the
  // stored settings apply, not from the bare environment of `docker exec`.
  it("--facts honours MEMRAIN_FACTS_EXTRACTION stored in the database", async () => {
    const prior = process.env.MEMRAIN_FACTS_EXTRACTION;
    delete process.env.MEMRAIN_FACTS_EXTRACTION;
    const s = new Storage(JSON.parse(readFileSync(cfgPath, "utf-8")));
    await s.init();
    try {
      await setRuntimeConfig(s.engine(), "MEMRAIN_FACTS_EXTRACTION", "1");
    } finally {
      await s.close();
    }
    delete process.env.MEMRAIN_FACTS_EXTRACTION;
    try {
      // Every part is already ingested, so no paid extraction call follows the gate.
      const code = await runTranscripts({
        sub: "ingest", file: exportPath, json: true, sourceId: "default", configPath: cfgPath, embedFn,
        facts: true, maxCostUsd: "0.01",
      });
      expect(lastJson()).not.toMatchObject({ ok: false });
      expect(code).toBe(0);
      expect(lastJson().result).toMatchObject({ parts_written: 0, parts_unchanged: 1 });
    } finally {
      if (prior === undefined) delete process.env.MEMRAIN_FACTS_EXTRACTION;
      else process.env.MEMRAIN_FACTS_EXTRACTION = prior;
    }
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`a part the conversation lost (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  beforeAll(async () => { db = await open(); });
  afterAll(async () => { await db.close(); });

  // Value: protects=a note saved at a dropped part's address while the import cleans up, and its place in search; fails_when=whose
  // page it is was asked before the lock, or search is cleared after it; why_new=no page changed during the cleanup.
  for (const when of ["before", "after"] as const) it(`keeps a note saved ${when} a part the conversation lost is deleted`, async () => {
    const storage = db.storage;
    const id = `race-${when}`;
    const long = session(id, 60);
    const slug = prepareSession(long).parts[1]!.slug;
    await ingestSessions(storage, [long], { embedFn });
    const engine = storage.engine();
    const transaction = engine.transaction.bind(engine);
    let state: "listed" | "saved" = "listed";
    const save = async () => {
      state = "saved";
      if (when === "before") await deletePage(storage, slug, "person");
      const put = await putPage(storage, { slug, markdown_body: "a new note", written_by: "person" });
      expect(await mirrorPage(storage, { slug, title: null, markdown_body: "a new note", content_hash: put.content_hash, source_id: "default" }, { remote: false, embedFn })).toBe(true);
    };
    const transactions = spyOn(engine, "transaction").mockImplementation((async (fn: Parameters<typeof engine.transaction>[0]) => {
      if (state === "listed" && when === "before") await save();
      const done = await transaction(fn);
      if (state === "listed" && when === "after" && (await getPage(storage, slug)) === null) await save();
      return done;
    }) as typeof engine.transaction);
    try {
      const result = await ingestSessions(storage, [rewound(long, 2)], { embedFn });
      expect(result.sessions_failed).toBe(0);
    } finally {
      transactions.mockRestore();
    }
    expect(state as string).toBe("saved");
    expect((await getPage(storage, slug))?.markdown_body).toBe("a new note");
    expect(await chunkCount(storage, slug, "default")).toBe(1);
  });

  // Value: protects=what somebody else wrote where a part of the conversation stood; fails_when=a page counts as the import's for a
  // word in its header or for an older version; why_new=only a note with nothing of the part in it was kept.
  for (const kind of ["edited", "copied", "blank", "restored"] as const) it(`leaves a page that is not only the import's when the conversation gets shorter (${kind})`, async () => {
    const storage = db.storage;
    const long = session(`left-${kind}`, 60);
    const part = prepareSession(long).parts[1]!;
    const { slug } = part;
    await ingestSessions(storage, [long], { embedFn });
    const text = "words of a person";
    if (kind === "blank") await putPage(storage, { slug, title: "only a title", markdown_body: "", allowEmptyBody: true, compiled_truth: {}, written_by: "person" });
    if (kind !== "edited") await deletePage(storage, slug, "person");
    if (kind === "restored") await restorePage(storage, slug, "person");
    else await putPage(storage, { slug, markdown_body: text, compiled_truth: kind === "copied" ? part.truth : {}, written_by: "person" });
    const page = (await getPage(storage, slug))!;
    expect(await mirrorPage(storage, { slug, title: page.title, markdown_body: page.markdown_body, content_hash: page.content_hash, source_id: "default" }, { remote: false, embedFn })).toBe(true);
    const chunks = await chunkCount(storage, slug, "default");
    expect(chunks).toBeGreaterThan(0);

    // The conversation as it was: an edited part stays as edited while the log says nothing new, somebody else's page is refused.
    const own = kind === "edited" || kind === "restored";
    if (!own) {
      expect((await ingestSessions(storage, [long], { embedFn })).failed).toEqual([{ id: long.id, code: "permission_denied", reason: expect.stringContaining(`“${slug}”`) }]);
    }
    const result = await ingestSessions(storage, [rewound(long, 2)], { embedFn });
    expect(result).toMatchObject({ sessions_failed: 0, parts_left: own ? 1 : 0 });
    expect(result.parts_deleted).toBeGreaterThan(0);
    expect((await getPage(storage, slug))?.markdown_body).toBe(page.markdown_body);
    expect(await chunkCount(storage, slug, "default")).toBe(chunks);
    if (own) {
      expect((await ingestSessions(storage, [long], { embedFn })).sessions_failed).toBe(0);
      expect((await getPage(storage, slug))?.markdown_body).toBe(page.markdown_body);
    }
  });

  // Value: protects=the newer of two imports of one conversation that run at once; fails_when=the older one goes on writing, or puts
  // its own text into search; why_new=no test ran two imports of one conversation together.
  for (const newer of [60, 40, 2]) it(`leaves the text of the import that began last (${newer} messages)`, async () => {
    const storage = db.storage;
    const id = `dual-${newer}`;
    const older = session(id, 50, 1400);
    const removed = [...session(id, 60).messages, ...older.messages];
    const revised = { ...session(id, newer, 1500, (i) => `revised ${i} ${"words about retrieval ".repeat(68)}`), removed };
    const wanted = prepareSession(revised).parts;
    await ingestSessions(storage, [session(id, 60)], { embedFn });
    let second: Awaited<ReturnType<typeof ingestSessions>> | null = null;
    let started = false;
    const overtake = async () => {
      if (started) return;
      started = true;
      second = await ingestSessions(storage, [revised], { embedFn });
    };
    const first = await ingestSessions(storage, [{ ...older, removed }], { embedFn: async (t) => {
      await overtake();
      return embedFn(t);
    } });
    expect(await liveParts(storage, `transcripts/chatgpt/${id}`)).toEqual(wanted.map((p) => p.slug).sort());
    for (const part of wanted) {
      expect((await getPage(storage, part.slug))?.markdown_body).toBe(part.body);
      expect(await chunkCount(storage, part.slug, "default")).toBeGreaterThan(0);
    }
    const found = await storage.engine().query<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.source_path LIKE $1 AND c.content NOT LIKE '%revised%'`, [`%transcripts/chatgpt/${id}-p%`]);
    expect(Number(found.rows[0]!.n)).toBe(0);
    expect(second).toMatchObject({ sessions_failed: 0 });
    expect(first).toMatchObject({ sessions_failed: 0, mirror_failures: 0 });
  });

  // Value: protects=a conversation from a log that was pushed earlier and runs later; fails_when=only imports that overlap are told apart.
  it("takes nothing back for an import accepted before the one that is saved", async () => {
    const storage = db.storage;
    const long = session("late", 60);
    const at = (minute: number) => ({ at: `2026-04-02T08:0${minute}:00Z`, id: "job" });
    await ingestSessions(storage, [long], { embedFn, place: at(2) });
    expect(await ingestSessions(storage, [rewound(long, 2)], { embedFn, place: at(1) })).toMatchObject({ parts_written: 0, parts_deleted: 0 });
    expect(await liveParts(storage, "transcripts/chatgpt/late")).toHaveLength(prepareSession(long).parts.length);
    expect(await ingestSessions(storage, [rewound(long, 2)], { embedFn, place: at(3) })).toMatchObject({ parts_written: 1 });
  });

  // Value: protects=an operator's cancel of a pushed log; fails_when=only the abort signal stops it, which comes late.
  it("writes no part once the check of its job fails, or when it is stopped halfway", async () => {
    const storage = db.storage;
    const beforeWrite = async () => { throw new Error("lost its claim on the job"); };
    await expect(ingestSessions(storage, [session("claim", 60)], { embedFn, beforeWrite })).rejects.toThrow("lost its claim");
    let checks = 0;
    const signal = { throwIfAborted: () => { if (++checks > 3) throw new Error("stopped"); } } as AbortSignal;
    await expect(ingestSessions(storage, [session("claim", 60)], { embedFn, signal })).rejects.toThrow("stopped");
    expect(await liveParts(storage, "transcripts/chatgpt/claim")).toHaveLength(0);
  });

  // Value: protects=the normal clean-up; fails_when=the import's own deletion or return of a part counts as somebody else's write.
  it("deletes its own parts each time the conversation gets shorter", async () => {
    const storage = db.storage;
    const long = session("again", 60);
    const parts = prepareSession(long).parts.length;
    for (let i = 0; i < 3; i++) {
      await ingestSessions(storage, [long], { embedFn });
      expect(await ingestSessions(storage, [rewound(long, 2)], { embedFn })).toMatchObject({ parts_deleted: parts - 1, parts_left: 0 });
      expect(await liveParts(storage, "transcripts/chatgpt/again")).toHaveLength(1);
    }
  });
});

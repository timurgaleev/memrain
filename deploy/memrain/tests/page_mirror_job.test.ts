/**
 * The search mirror of a written page, built inline (the default) or by a
 * `page_mirror` job (`MEMRAIN_PAGE_MIRROR_SYNC=0`).
 *
 * Locks: the default path is unchanged; a queued write says so and the job
 * builds the mirror; `wait_for_index` forces the inline path; the job trusts
 * the page row for the owner and treats a caller of unknown trust as untrusted;
 * a revert-shaped A->B->A sequence still ends with the right text mirrored; and
 * deleting a tenant's page drops its tenant-keyed mirror.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { deletePage, getPageExact, putPage, renamePage, restorePage } from "../src/core/pages.ts";
import { mirrorPage, mirrorPageVerdict, reconcilePageMirrors, removeGonePageFromSearch } from "../src/core/page-index.ts";
import { Queue } from "../src/core/jobs/queue.ts";
import { Worker } from "../src/core/jobs/worker.ts";
import { _resetHandlersForTesting, getHandler } from "../src/core/jobs/handlers.ts";
import { type JobRow, jobSpendClient } from "../src/core/jobs/types.ts";
import { registerPageMirrorHandler } from "../src/core/jobs/page-mirror-handler.ts";
import { deterministicEmbed } from "./det-embed.ts";

let tmp: string;
let storage: Storage;
let prevSync: string | undefined;

const embedFn = async (t: string) => deterministicEmbed(t);
const body = (word: string) =>
  `## Notes\n\nThis page talks about ${word} at enough length to be indexed as one chunk of prose ` +
  `that search can find, and it mentions ${word} again so the keyword arm matches it clearly.`;

beforeEach(async () => {
  prevSync = process.env.MEMRAIN_PAGE_MIRROR_SYNC;
  tmp = mkdtempSync(join(tmpdir(), "memrain-mirror-job-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  _resetHandlersForTesting();
  registerPageMirrorHandler(storage, { embedFn });
});
afterEach(async () => {
  if (prevSync === undefined) delete process.env.MEMRAIN_PAGE_MIRROR_SYNC;
  else process.env.MEMRAIN_PAGE_MIRROR_SYNC = prevSync;
  _resetHandlersForTesting();
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function put(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await dispatchTool(storage, { name: "page_put", arguments: args });
  expect(r.isError ?? false).toBe(false);
  return JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;
}

async function mirror(path: string): Promise<{ content: string; frontmatter: Record<string, unknown> } | null> {
  const r = await storage.engine().query<{ content: string; frontmatter: Record<string, unknown> }>(
    `SELECT string_agg(c.content, ' ' ORDER BY c.chunk_index) AS content, d.frontmatter
       FROM documents d JOIN chunks c ON c.document_id = d.id
      WHERE d.source_path = $1 GROUP BY d.frontmatter`,
    [path],
  );
  return r.rows[0] ?? null;
}

async function drain(): Promise<void> {
  await new Worker(new Queue(storage.engine()), { logger: () => {} }).drainOnce();
}

describe("where the mirror is built", () => {
  it("builds it inline by default and queues nothing", async () => {
    delete process.env.MEMRAIN_PAGE_MIRROR_SYNC;
    const res = await put({ slug: "notes/inline", markdown_body: body("otters") });
    expect("search_indexed" in res).toBe(true);
    expect(res.search_pending).toBeUndefined();
    const jobs = await storage.engine().query(`SELECT 1 FROM jobs WHERE kind = 'page_mirror'`);
    expect(jobs.rows).toHaveLength(0);
  });

  it("queues it when mirrors are asynchronous, and the job builds it", async () => {
    process.env.MEMRAIN_PAGE_MIRROR_SYNC = "0";
    const res = await put({ slug: "notes/queued", markdown_body: body("badgers") });
    expect(res.search_pending).toBe(true);
    expect(typeof res.search_job_id).toBe("string");
    expect(res.search_indexed).toBeUndefined();
    expect(await mirror("page://notes/queued")).toBeNull();

    await drain();
    const job = await new Queue(storage.engine()).get(res.search_job_id as string);
    expect(job?.status).toBe("succeeded");
    expect((await mirror("page://notes/queued"))?.content).toContain("badgers");
  });

  it("books a queued mirror to the writing client's spend id and cap, without a grant", async () => {
    process.env.MEMRAIN_PAGE_MIRROR_SYNC = "0";
    await storage.engine().query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('tenant-a', 'other', 'tenant:a')`);
    const r = await dispatchTool(
      storage,
      { name: "page_put", arguments: { slug: "notes/spent", markdown_body: body("herons") } },
      {
        authInfo: {
          token: "tok-a",
          clientId: "client-a",
          spendId: "enr-1",
          budgetUsdPerDay: 0.25,
          scopes: ["read", "write"],
          sourceId: "tenant-a",
          allowedSources: ["tenant-a"],
          isPublic: false,
        },
      },
    );
    expect(r.isError ?? false).toBe(false);
    const res = JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;
    const job = await new Queue(storage.engine()).get(res.search_job_id as string);
    // submittedBy names a grant's owner; a mirror runs under none.
    expect(job?.submittedBy).toBeNull();
    expect(job?.authority).toBeNull();
    expect(job?.payload).toMatchObject({ spendBy: "enr-1", spendCapUsd: 0.25 });
    // The cap it was queued under survives a token revoked before the run.
    expect(jobSpendClient(job!)).toEqual({ clientId: "enr-1", capUsd: 0.25 });

    const operator = await put({ slug: "notes/operator", markdown_body: body("egrets") });
    const opJob = await new Queue(storage.engine()).get(operator.search_job_id as string);
    expect(opJob?.submittedBy).toBeNull();
    expect(opJob?.payload.spendBy).toBeUndefined();
    expect(jobSpendClient(opJob!)).toBeNull();
  });

  it("builds it inline when the caller asks to wait for the index", async () => {
    process.env.MEMRAIN_PAGE_MIRROR_SYNC = "0";
    const res = await put({ slug: "notes/waited", markdown_body: body("herons"), wait_for_index: true });
    expect(res.search_pending).toBeUndefined();
    expect("search_indexed" in res).toBe(true);
  });

  it("ends an A -> B -> A sequence with A mirrored", async () => {
    // A content-addressed job id would collapse the second A onto the first,
    // long-finished job and never mirror it again.
    process.env.MEMRAIN_PAGE_MIRROR_SYNC = "0";
    await put({ slug: "notes/abba", markdown_body: body("apples") });
    await drain();
    await put({ slug: "notes/abba", markdown_body: body("bananas") });
    await drain();
    const again = await put({ slug: "notes/abba", markdown_body: body("apples") });
    expect(again.search_pending).toBe(true);
    await drain();
    expect((await mirror("page://notes/abba"))?.content).toContain("apples");
  });
});

describe("the page_mirror job", () => {
  it("files a tenant's page under the owner the page row names", async () => {
    await storage.engine().query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('tenant-a', 'other', 'tenant:a')`);
    await putPage(storage, { slug: "notes/tenant", markdown_body: body("lynx"), source_id: "tenant-a" });
    await new Queue(storage.engine()).enqueue({
      kind: "page_mirror",
      payload: { slug: "notes/tenant", remote: true },
      id: "page_mirror:test:tenant",
    });
    await drain();
    expect((await mirror("page://tenant-a/notes/tenant"))?.content).toContain("lynx");
    expect(await mirror("page://notes/tenant")).toBeNull();
  });

  it("treats a payload without a trust flag as an untrusted caller", async () => {
    const withMarker = `---\nembed_skip: true\n---\n\n${body("voles")}`;
    await putPage(storage, { slug: "notes/marker-remote", markdown_body: withMarker });
    await putPage(storage, { slug: "notes/marker-local", markdown_body: withMarker });
    const q = new Queue(storage.engine());
    await q.enqueue({ kind: "page_mirror", payload: { slug: "notes/marker-remote" }, id: "page_mirror:test:r" });
    await q.enqueue({ kind: "page_mirror", payload: { slug: "notes/marker-local", remote: false }, id: "page_mirror:test:l" });
    await drain();
    // A gate-owned marker is honoured only from an explicitly trusted write.
    const remoteMirror = await mirror("page://notes/marker-remote");
    const localMirror = await mirror("page://notes/marker-local");
    expect(remoteMirror).not.toBeNull();
    expect(localMirror).not.toBeNull();
    expect(remoteMirror!.frontmatter.embed_skip).toBeUndefined();
    expect(localMirror!.frontmatter.embed_skip).toBeDefined();
  });

  it("skips a page that is gone instead of failing", async () => {
    await new Queue(storage.engine()).enqueue({
      kind: "page_mirror",
      payload: { slug: "notes/never-existed", remote: true },
      id: "page_mirror:test:gone",
    });
    await drain();
    const job = await new Queue(storage.engine()).get("page_mirror:test:gone");
    expect(job?.status).toBe("succeeded");
    expect(job?.result).toMatchObject({ status: "skipped" });
  });

  it("fails a payload without a slug at once instead of retrying it", async () => {
    await new Queue(storage.engine()).enqueue({
      kind: "page_mirror",
      payload: { remote: true },
      id: "page_mirror:test:noslug",
      maxRetries: 3,
    });
    await drain();
    const job = await new Queue(storage.engine()).get("page_mirror:test:noslug");
    expect(job?.status).toBe("failed");
    expect(job?.lastError).toBe("unrecoverable: page_mirror: payload.slug is required");
  });
});

describe("the page_mirror job acts for one write", () => {
  it("skips when the body has moved on since its write", async () => {
    // Its trust flag describes the OLD write; the newer write queued its own job.
    const first = await putPage(storage, { slug: "notes/moved", markdown_body: body("ferns") });
    await putPage(storage, { slug: "notes/moved", markdown_body: body("mosses") });
    await new Queue(storage.engine()).enqueue({
      kind: "page_mirror",
      payload: { slug: "notes/moved", remote: false, contentHash: first.content_hash },
      id: "page_mirror:test:moved",
    });
    await drain();
    const job = await new Queue(storage.engine()).get("page_mirror:test:moved");
    expect(job?.result).toMatchObject({ status: "skipped", reason: "superseded" });
    expect(await mirror("page://notes/moved")).toBeNull();
  });

  it("skips a soft-deleted page", async () => {
    await putPage(storage, { slug: "notes/gone", markdown_body: body("reeds") });
    await dispatchTool(storage, { name: "page_delete", arguments: { slug: "notes/gone" } });
    await new Queue(storage.engine()).enqueue({
      kind: "page_mirror",
      payload: { slug: "notes/gone", remote: false },
      id: "page_mirror:test:deleted",
    });
    await drain();
    const job = await new Queue(storage.engine()).get("page_mirror:test:deleted");
    expect(job?.result).toMatchObject({ status: "skipped", reason: "page_not_found" });
    expect(await mirror("page://notes/gone")).toBeNull();
  });

  it("takes the mirror back out when the page is deleted while it embeds", async () => {
    _resetHandlersForTesting();
    let deleted = false;
    registerPageMirrorHandler(storage, {
      embedFn: async (t: string) => {
        if (!deleted) {
          deleted = true;
          await dispatchTool(storage, { name: "page_delete", arguments: { slug: "notes/racing" } });
        }
        return deterministicEmbed(t);
      },
    });
    await putPage(storage, { slug: "notes/racing", markdown_body: body("gulls") });
    await new Queue(storage.engine()).enqueue({
      kind: "page_mirror",
      payload: { slug: "notes/racing", remote: false },
      id: "page_mirror:test:racing",
    });
    await drain();
    const job = await new Queue(storage.engine()).get("page_mirror:test:racing");
    expect(job?.result).toMatchObject({ status: "skipped", reason: "deleted_while_mirroring" });
    expect(await mirror("page://notes/racing")).toBeNull();
  });

  // Value: protects=a note saved at the address of a page deleted a moment ago can be found; fails_when=the
  // clean-up after a deletion runs without asking again; why_new=the deletion and the clean-up are two steps; seam=none
  it("keeps a page saved again between its deletion and the clean-up", async () => {
    const slug = "notes/again";
    await putPage(storage, { slug, markdown_body: body("storks") });
    await mirrorPageVerdict(storage, (await getPageExact(storage, slug))!, { remote: false, embedFn });
    await removeGonePageFromSearch(storage, slug);
    expect(await mirror(`page://${slug}`)).not.toBeNull();
    await deletePage(storage, slug);
    await removeGonePageFromSearch(storage, slug);
    expect(await mirror(`page://${slug}`)).toBeNull();
  });

  // Value: protects=a live page whose search path is the older path of the deleted one; fails_when=the clean-up goes by the
  // path alone and takes another source's page, or one of the same source, out of search; seam=none
  it("takes only the deleted page's own documents out of search", async () => {
    const e = storage.engine();
    for (const id of ["work", "docs"]) await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ($1, 'other', $2)`, [id, `/${id}`]);
    const save = async (slug: string, source: string, word: string) => {
      await putPage(storage, { slug, markdown_body: body(word), source_id: source });
      await mirrorPageVerdict(storage, (await getPageExact(storage, slug))!, { remote: false, embedFn });
    };
    // One deleted page of another source, one of the same.
    for (const [live, gone, source] of [["notes/one", "work/notes/one", "docs"], ["notes/two", "work/notes/two", "work"]] as const) {
      await save(live, "work", "herons");
      await save(gone, source, "geese");
      expect(await mirror(`page://${source}/${gone}`)).not.toBeNull();
      const r = await dispatchTool(storage, { name: "page_delete", arguments: { slug: gone } });
      expect(r.isError ?? false).toBe(false);
      expect(await getPageExact(storage, gone)).toBeNull();
      expect((await mirror(`page://work/${live}`))?.content).toContain("herons");
      expect(await mirror(`page://${source}/${gone}`)).toBeNull();
    }
    // A page that is renamed leaves the other one alone as well.
    await save("notes/three", "work", "herons");
    await save("work/notes/three", "work", "geese");
    await renamePage(storage, "work/notes/three", "notes/moved", { source_id: "work", manual: true });
    expect((await mirror("page://work/notes/three"))?.content).toContain("herons");
    expect(await mirror("page://work/work/notes/three")).toBeNull();
    // An older path of a page's own is cleared with it.
    await save("notes/old", "work", "swans");
    await e.query(`UPDATE documents SET source_path = 'page://notes/old' WHERE source_path = 'page://work/notes/old'`);
    await deletePage(storage, "notes/old");
    await removeGonePageFromSearch(storage, "notes/old");
    expect(await mirror("page://notes/old")).toBeNull();
  });

  it("records one failure row for a failing page, not one per retry", async () => {
    _resetHandlersForTesting();
    registerPageMirrorHandler(storage, {
      embedFn: async () => {
        throw new Error("bedrock down");
      },
    });
    await putPage(storage, { slug: "notes/failing", markdown_body: body("terns") });
    const q = new Queue(storage.engine());
    await q.enqueue({
      kind: "page_mirror",
      payload: { slug: "notes/failing", remote: false },
      id: "page_mirror:test:failing",
      maxRetries: 2,
    });
    for (let i = 0; i < 3; i++) {
      await storage.engine().query(`UPDATE jobs SET next_attempt_at = NOW() WHERE id = 'page_mirror:test:failing'`);
      await drain();
    }
    expect((await q.get("page_mirror:test:failing"))?.status).toBe("failed");
    const rows = await storage.engine().query(
      `SELECT 1 FROM ingest_log WHERE source_type = 'page-mirror-failed' AND source_ref = 'notes/failing'`,
    );
    expect(rows.rows).toHaveLength(1);
  });
});

describe("an abandoned page_mirror attempt", () => {
  const job = { retryCount: 0, maxRetries: 3 } as JobRow;

  it("writes no mirror once its attempt is aborted", async () => {
    await putPage(storage, { slug: "notes/abandoned", markdown_body: body("voles") });
    const abort = new AbortController();
    abort.abort(new Error("lost its claim"));
    await expect(
      getHandler("page_mirror")!({ slug: "notes/abandoned", remote: false }, { job, signal: abort.signal }),
    ).rejects.toThrow("lost its claim");
    expect(await mirror("page://notes/abandoned")).toBeNull();
  });

  it("does not report success when the attempt is aborted while it embeds", async () => {
    _resetHandlersForTesting();
    const abort = new AbortController();
    registerPageMirrorHandler(storage, {
      embedFn: async (t: string) => {
        abort.abort(new Error("lost its claim"));
        return deterministicEmbed(t);
      },
    });
    await putPage(storage, { slug: "notes/midway", markdown_body: body("shrews") });
    await expect(
      getHandler("page_mirror")!({ slug: "notes/midway", remote: false }, { job, signal: abort.signal }),
    ).rejects.toThrow("lost its claim");
  });

  it("still takes the mirror out of a page deleted while it embeds, even when aborted", async () => {
    _resetHandlersForTesting();
    const abort = new AbortController();
    let deleted = false;
    registerPageMirrorHandler(storage, {
      embedFn: async (t: string) => {
        if (!deleted) {
          deleted = true;
          await dispatchTool(storage, { name: "page_delete", arguments: { slug: "notes/racing-abort" } });
          abort.abort(new Error("lost its claim"));
        }
        return deterministicEmbed(t);
      },
    });
    await putPage(storage, { slug: "notes/racing-abort", markdown_body: body("stoats") });
    await expect(
      getHandler("page_mirror")!({ slug: "notes/racing-abort", remote: false }, { job, signal: abort.signal }),
    ).rejects.toThrow("lost its claim");
    expect(await mirror("page://notes/racing-abort")).toBeNull();
  });
});

describe("deleting a page", () => {
  it("drops a tenant's mirror, not only the legacy one", async () => {
    await storage.engine().query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('tenant-a', 'other', 'tenant:a')`);
    await putPage(storage, { slug: "notes/doomed", markdown_body: body("moles"), source_id: "tenant-a" });
    await mirrorPage(
      storage,
      { slug: "notes/doomed", title: null, markdown_body: body("moles"), source_id: "tenant-a" },
      { remote: false, embedFn },
    );
    expect(await mirror("page://tenant-a/notes/doomed")).not.toBeNull();

    const r = await dispatchTool(storage, { name: "page_delete", arguments: { slug: "notes/doomed" } });
    expect(r.isError ?? false).toBe(false);
    expect(await mirror("page://tenant-a/notes/doomed")).toBeNull();
  });
});

/**
 * Value: protects=search holds the newest revision when an older mirror finishes
 * last; fails_when=the revision check inside the index transaction is dropped;
 * why_new=the cases above only cover a body that moved on before the job starts;
 * seam=none.
 */
describe("a mirror that finishes after a newer edit", () => {
  const SLUG = "notes/raced";
  const PATH = `page://${SLUG}`;
  const row = async () =>
    (await storage.engine().query<{ title: string | null; markdown_body: string; content_hash: string }>(
      "SELECT title, markdown_body, content_hash FROM pages WHERE slug = $1", [SLUG])).rows[0]!;
  /** Mirror the page as it is now, running `edit` while its text is being embedded. */
  const raced = async (edit: () => Promise<unknown>) => {
    const page = { slug: SLUG, ...(await row()) };
    let done = false;
    return mirrorPageVerdict(storage, page, {
      remote: false,
      embedFn: async (t) => {
        if (!done) {
          done = true;
          await edit();
        }
        return deterministicEmbed(t);
      },
    });
  };
  const mirrorNow = async () => mirrorPage(storage, { slug: SLUG, ...(await row()) }, { remote: false, embedFn });

  it("leaves the newer body in search", async () => {
    await putPage(storage, { slug: SLUG, type: "note", title: "T", markdown_body: body("herons") });
    const verdict = await raced(async () => {
      await putPage(storage, { slug: SLUG, type: "note", title: "T", markdown_body: body("magpies") });
      expect(await mirrorNow()).toBe(true);
    });
    expect((await mirror(PATH))!.content).toContain("magpies");
    expect((await mirror(PATH))!.content).not.toContain("herons");
    // Not indexed by this call: a write must not report search_indexed for it.
    expect(verdict).toEqual({ ok: false, superseded: true });
    const failures = await storage.engine().query("SELECT 1 FROM ingest_log WHERE source_type = 'page-mirror-failed'");
    expect(failures.rows).toHaveLength(0);
  });

  it("leaves a newer title in search although the body hash is the same", async () => {
    await putPage(storage, { slug: SLUG, type: "note", title: "Old name", markdown_body: body("herons") });
    await raced(async () => {
      await putPage(storage, { slug: SLUG, type: "note", title: "New name", markdown_body: body("herons") });
      expect(await mirrorNow()).toBe(true);
    });
    expect((await mirror(PATH))!.frontmatter["page_title"]).toBe("New name");
  });

  it("writes nothing when the newer revision has no mirror yet, and the cycle indexes that one", async () => {
    await putPage(storage, { slug: SLUG, type: "note", title: "T", markdown_body: body("herons") });
    await raced(() => putPage(storage, { slug: SLUG, type: "note", title: "T", markdown_body: body("magpies") }));
    expect(await mirror(PATH)).toBeNull();
    await reconcilePageMirrors(storage, { embedFn });
    expect((await mirror(PATH))!.content).toContain("magpies");
  });

  it("does not bring a page deleted meanwhile back into search", async () => {
    await putPage(storage, { slug: SLUG, type: "note", title: "T", markdown_body: body("herons") });
    await raced(() => deletePage(storage, SLUG));
    expect(await mirror(PATH)).toBeNull();
  });

  it("indexes the stored title when the title changed before the mirror started", async () => {
    await putPage(storage, { slug: SLUG, type: "note", title: "Old name", markdown_body: body("herons") });
    const before = { slug: SLUG, ...(await row()) };
    await putPage(storage, { slug: SLUG, type: "note", title: "New name", markdown_body: body("herons") });
    expect(await mirrorNow()).toBe(true);
    await mirrorPageVerdict(storage, before, { remote: false, embedFn });
    expect((await mirror(PATH))!.frontmatter["page_title"]).toBe("New name");
    expect((await mirror(PATH))!.content).not.toContain("Old name");
  });

  it("does not bring the old address of a renamed page back into search", async () => {
    await putPage(storage, { slug: SLUG, type: "note", title: "T", markdown_body: body("herons") });
    const before = { slug: SLUG, ...(await row()) };
    const verdict = await raced(() => renamePage(storage, SLUG, "notes/new-home"));
    expect(verdict).toEqual({ ok: false, superseded: true });
    expect(await mirror(PATH)).toBeNull();
    // And when the rename landed before the mirror even started.
    expect(await mirrorPageVerdict(storage, before, { remote: false, embedFn })).toEqual({ ok: false, superseded: true });
    expect(await mirror(PATH)).toBeNull();
  });

  it("still mirrors a page whose stored title differs from the caller's", async () => {
    await putPage(storage, { slug: SLUG, type: "note", title: "Stored", markdown_body: body("herons") });
    const page = { slug: SLUG, ...(await row()), title: "Caller's spelling" };
    expect(await mirrorPageVerdict(storage, page, { remote: false, embedFn })).toEqual({ ok: true });
    expect((await mirror(PATH))!.content).toContain("herons");
    expect((await mirror(PATH))!.frontmatter["page_title"]).toBe("Stored");
  });
});

/**
 * Value: protects=the mirror backstop reaches every page and removes no live
 * mirror; fails_when=empty pages use up the run's budget, or an orphan is
 * dropped without looking at the page again; why_new=no test ran the backstop
 * at its limit or against a concurrent restore; seam=none.
 */
describe("the mirror backstop", () => {
  it("is not used up by empty pages that have nothing to index", async () => {
    await putPage(storage, { slug: "notes/waiting", type: "note", title: "Waiting", markdown_body: body("herons") });
    for (const n of [1, 2]) {
      await putPage(storage, { slug: `notes/empty-${n}`, type: "note", markdown_body: "", allowEmptyBody: true });
      await putPage(storage, { slug: `notes/no-truth-${n}`, type: "note", markdown_body: "", allowEmptyBody: true, compiled_truth: { a: null } });
    }
    await putPage(storage, { slug: "notes/older-truth", type: "note", title: "O", markdown_body: body("terns"), compiled_truth: { summary: "wading bird" } });
    await storage.engine().query("UPDATE pages SET updated_at = NOW() - INTERVAL '1 day' WHERE slug IN ('notes/waiting', 'notes/older-truth')");
    for (let i = 0; i < 2; i++) await reconcilePageMirrors(storage, { embedFn, maxPerRun: 1 });
    expect(await mirror("page://notes/waiting")).not.toBeNull();
    expect(await mirror("page-truth://notes/older-truth")).not.toBeNull();
  });

  it("still removes the old mirror of a page that became empty", async () => {
    await putPage(storage, { slug: "notes/emptied", type: "note", title: "E", markdown_body: body("herons") });
    await reconcilePageMirrors(storage, { embedFn });
    await storage.engine().query("UPDATE pages SET title = NULL, markdown_body = '', content_hash = 'empty' WHERE slug = 'notes/emptied'");
    await reconcilePageMirrors(storage, { embedFn });
    expect(await mirror("page://notes/emptied")).toBeNull();
  });

  it("keeps the mirror of a page restored after it was listed as an orphan", async () => {
    await putPage(storage, { slug: "notes/back", type: "note", title: "B", markdown_body: body("herons"), compiled_truth: { summary: "wading bird" } });
    await reconcilePageMirrors(storage, { embedFn });
    await deletePage(storage, "notes/back");
    const engine = storage.engine();
    const query = engine.query.bind(engine);
    let listed = 0;
    // The restore lands right after the backstop read its orphan lists.
    engine.query = (async (sql: string, params?: unknown[]) => {
      const r = await query(sql, params);
      if (/LEFT JOIN pages p[\s\S]*p\.slug IS NULL AND d\.source_id IS NOT NULL/.test(sql) && ++listed === 2) {
        engine.query = query as typeof engine.query;
        await restorePage(storage, "notes/back", "test");
      }
      return r;
    }) as typeof engine.query;
    try {
      await reconcilePageMirrors(storage, { embedFn });
    } finally {
      engine.query = query as typeof engine.query;
    }
    expect(listed).toBe(2);
    expect(await mirror("page://notes/back")).not.toBeNull();
    expect(await mirror("page-truth://notes/back")).not.toBeNull();
  });
});

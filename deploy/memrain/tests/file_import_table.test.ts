/**
 * What an import of a file does to its page, for every state the two can be
 * in: what the last import said about itself, what happened to the page since,
 * what happened to the file, by folder sync and by folder push. The tables
 * below are the specification; each cell is run on a source of its own.
 *
 * The `released` rows start from what the released code really left behind
 * (fixtures/file_import_released.json, written by running Pro v0.103.0 and
 * Lite v0.59.0, whose output is the same), not from today's output with a
 * field removed.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deterministicEmbed } from "./det-embed.ts";
import released from "./fixtures/file_import_released.json" with { type: "json" };
import { storageEngines } from "./helpers/storage-engines.ts";
import { CUT_NOTE } from "../src/core/cut-text.ts";
import { outsideTables } from "../src/core/fence-carry.ts";
import { addFolderSource } from "../src/core/folder-source.ts";
import { pushFolder } from "../src/core/folder-push.ts";
import { syncFolderSource } from "../src/core/folder-sync.ts";
import { getHandler } from "../src/core/jobs/handlers.ts";
import { Queue } from "../src/core/jobs/queue.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { pageSourcePath } from "../src/core/page-index.ts";
import { applyVersionPrune, planVersionPrune } from "../src/core/page-version-prune.ts";
import { splitOwnText, withoutOwnText } from "../src/core/own-text.ts";
import { appendPage, deletePage, getPageExact, putPage, renamePage, restorePage, revertPage, type PageRow } from "../src/core/pages.ts";
import { handleIngestRoute, INGEST_CAPTURE_JOB_KIND, registerIngestCaptureHandler } from "../src/http/ingest.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";

const FILES = ["same", "touched", "longer", "changed", "moved", "removed", "grown"] as const;
type FileState = typeof FILES[number];
type PageState = "untouched" | "table" | "restored" | "edited" | "noted" | "deleted" | "renamed";
type Start = "released-cut" | "released-whole" | "cut" | "whole";
type Way = "sync" | "push";

/**
 * stays    nothing is written, embedded or reported, and nothing is sent but for a file that grew
 * whole    the page holds the whole text
 * new      the page holds the changed file, also a page that was in the trash
 * held     the page is left as it is and the file reported; once the page is deleted, the file's text follows
 * trash    the page is in the trash
 * here     the page is at the file's new address with the text it had, and in search
 * second   the new address got a page of its own; the old page is as it was
 * refused  a person moved the page: it is left there, and the file is reported
 * left     the file is reported as gone, its page is as it was
 *
 * edited: somebody put words in place of the file's; noted: they wrote below its text, which every import carries along.
 * grown: the file got more text behind the first part. A whole page has no such part; for it the file changed.
 */
const TABLE: Record<Way, Record<Start, string>> = {
  sync: {
    //                         same    touched longer  changed  moved   removed grown
    "released-cut": `
      untouched                stays   stays   whole   new      here    trash   stays
      restored                 stays   stays   whole   new      here    trash   stays
      table                    stays   stays   whole   new      here    trash   stays
      edited                   stays   stays   held    held     here    trash   stays
      deleted                  trash   trash   trash   new      second  trash   new
      renamed                  stays   stays   stays   refused  second  stays   refused`,
    "released-whole": `
      untouched                stays   stays   stays   new      here    trash
      restored                 stays   stays   stays   new      here    trash
      table                    stays   stays   stays   new      here    trash
      edited                   stays   stays   stays   held     here    trash
      deleted                  trash   trash   trash   new      second  trash
      renamed                  stays   stays   stays   refused  second  stays`,
    "cut": `
      untouched                stays   stays   whole   new      here    trash   stays
      restored                 stays   stays   whole   new      here    trash   stays
      table                    stays   stays   whole   new      here    trash   stays
      edited                   stays   stays   held    held     here    trash   stays
      noted                    stays   stays   whole   new      here    trash   stays
      deleted                  trash   trash   trash   new      second  trash   new
      renamed                  stays   stays   stays   refused  second  stays   refused`,
    "whole": `
      untouched                stays   stays   stays   new      here    trash
      restored                 stays   stays   stays   new      here    trash
      table                    stays   stays   stays   new      here    trash
      edited                   stays   stays   stays   new      here    trash
      noted                    stays   stays   stays   new      here    trash
      deleted                  trash   trash   trash   new      second  trash
      renamed                  stays   stays   stays   refused  second  stays`,
  },
  push: {
    "released-cut": `
      untouched                stays   stays   whole   new      second  left    stays
      restored                 stays   stays   whole   new      second  left    stays
      table                    stays   stays   whole   new      second  left    stays
      edited                   stays   stays   held    held     second  left    stays
      deleted                  trash   trash   trash   new      second  left    new
      renamed                  stays   stays   stays   refused  second  left    refused`,
    "released-whole": `
      untouched                stays   stays   stays   new      second  left
      restored                 stays   stays   stays   new      second  left
      table                    stays   stays   stays   new      second  left
      edited                   stays   stays   stays   held     second  left
      deleted                  trash   trash   trash   new      second  left
      renamed                  stays   stays   stays   refused  second  left`,
    "cut": `
      untouched                stays   stays   whole   new      second  left    stays
      restored                 stays   stays   whole   new      second  left    stays
      table                    stays   stays   whole   new      second  left    stays
      edited                   stays   stays   held    held     second  left    stays
      noted                    stays   stays   whole   new      second  left    stays
      deleted                  trash   trash   trash   new      second  left    new
      renamed                  stays   stays   stays   refused  second  left    refused`,
    "whole": `
      untouched                stays   stays   stays   new      second  left
      restored                 stays   stays   stays   new      second  left
      table                    stays   stays   stays   new      second  left
      edited                   stays   stays   stays   new      second  left
      noted                    stays   stays   stays   new      second  left
      deleted                  trash   trash   trash   new      second  left
      renamed                  stays   stays   stays   refused  second  left`,
  },
};

const TEXT = `${"abc def ".repeat(24)}tail`;
const PART = TEXT.slice(0, 40);
const CHANGED = "The file says this now.";
const EDIT = "My handwritten correction";
const NOTE = "My own note";
const WRITTEN = new Date("2026-12-30T10:00:00.000Z");
const CAP = "MEMRAIN_FILE_EXTRACT_MAX_CHARS"; const MIRROR = "MEMRAIN_PAGE_MIRROR_SYNC";
const before = { [CAP]: process.env[CAP], [MIRROR]: process.env[MIRROR] };
const chars = (n: number) => { process.env[CAP] = String(n); };
let embedded = 0;
/** Counts the calls a model would be paid for, but for the second file of every folder. */
const embedFn = async (t: string) => { if (!t.includes("another file")) embedded++; return deterministicEmbed(t); };

for (const engine of storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"])) describe(`a file and its page (${engine.name})`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  let tmp: string;
  let n = 0;
  beforeAll(async () => {
    tmp = mkdtempSync(join(tmpdir(), "memrain-import-table-"));
    process.env[MIRROR] = "0";
    db = await engine.open();
    registerIngestCaptureHandler(db.storage);
  }, 60_000);
  afterAll(async () => {
    await db.close();
    rmSync(tmp, { recursive: true, force: true });
    if (before[MIRROR] === undefined) delete process.env[MIRROR]; else process.env[MIRROR] = before[MIRROR];
  });
  afterEach(() => { if (before[CAP] === undefined) delete process.env[CAP]; else process.env[CAP] = before[CAP]; });

  const page = (slug: string) => getPageExact(db.storage, slug);

  const addTake = async (slug: string, version = 1) => {
    const r = await dispatchTool(db.storage, { name: "takes_add", arguments: { slug, expected_version: version, claim: "An added note", kind: "take", holder: "world" } });
    expect(r.isError, r.content[0]!.text).toBeFalsy();
  };

  /** A folder with one file and a source of its own, brought to `start` by the released code or by this one. */
  async function begin(way: Way, start: Start, tabled = false) {
    const id = `t${++n}`; const root = join(tmp, id); const slug = `folders/${id}/memo-txt`; const statePath = join(tmp, `${id}.json`); const e = db.storage.engine();
    mkdirSync(root);
    const write = (name: string, body: string) => { writeFileSync(join(root, name), body); utimesSync(join(root, name), WRITTEN, WRITTEN); };
    write("memo.txt", TEXT);
    await addFolderSource(e, { root, id });
    let sent: string[] = [];
    /** Between the brain's answer and the job that writes the text. */
    let meanwhile: (() => Promise<unknown>) | null = null;
    const token = `memrain_pat_${randomBytes(24).toString("hex")}`;
    await e.query(`INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, $3::text[], $4::text::jsonb)`,
      [id, createHash("sha256").update(token).digest("hex"), ["read", "write"], JSON.stringify({ source_id: id })]);
    const authInfo = { ...await new OAuthProvider({ engine: e }).verifyAccessToken(token), isPublic: false };
    const work = async (jobId: string) => {
      // As a worker has it.
      if ((await e.query(`UPDATE jobs SET status = 'running' WHERE id = $1 AND status = 'pending' RETURNING id`, [jobId])).rows.length === 0) return;
      const job = (await new Queue(e).get(jobId))!;
      await meanwhile?.();
      await Bun.sleep(5);
      await e.query(`UPDATE jobs SET status = 'running' WHERE id = $1`, [jobId]);
      try {
        await getHandler(INGEST_CAPTURE_JOB_KIND)!(job.payload, { job } as never);
        await e.query(`UPDATE jobs SET status = 'succeeded' WHERE id = $1`, [jobId]);
      } catch (err) {
        await e.query(`UPDATE jobs SET status = 'failed', last_error = $2 WHERE id = $1`, [jobId, (err as Error).message]);
      }
    };
    const run = async (worker = true): Promise<{ failures: Array<{ path: string; reason: string }>; gone: string[]; sent: string[] }> => {
      sent = [];
      if (way === "sync") return { ...await syncFolderSource(db.storage, id, { embedFn }), gone: [], sent };
      const accepted: string[] = [];
      const r = await pushFolder({
        root, sourceId: id, statePath, token, endpoint: "http://test/ingest", rules: { include: [], exclude: [] },
        fetchFn: (async (url: string, init: RequestInit) => {
          const res = await handleIngestRoute(new Request(url, init), { storage: db.storage, authInfo, allowRequest: () => true });
          if (init.body !== "") sent.push(String(init.body));
          if (res.status === 202) accepted.push(((await res.clone().json()) as { job_id: string }).job_id);
          return res;
        }) as typeof fetch,
      });
      expect(r.stopped).toBeNull();
      if (worker) for (const j of accepted) await work(j);
      return { failures: r.failures, gone: r.gone.map((g) => g.path), sent };
    };
    const cut = start.endsWith("cut");
    chars(cut ? 40 : 400);
    if (start.startsWith("released")) {
      const key = `${way}-${cut ? "cut" : "whole"}${tabled ? "-table" : ""}` as keyof typeof released;
      const { state, ...tables } = JSON.parse(JSON.stringify(released[key]).replaceAll("{id}", id).replaceAll("{root}", root)) as { state?: unknown } & Record<string, Array<Record<string, unknown>>>;
      for (const [table, rows] of Object.entries(tables)) for (const row of rows) {
        const cols = Object.keys(row).join(", ");
        await e.query(`INSERT INTO ${table} (${cols}) SELECT ${cols} FROM jsonb_populate_record(NULL::${table}, $1::text::jsonb)`, [JSON.stringify(row)]);
      }
      if (state) writeFileSync(statePath, JSON.stringify(state));
    } else {
      await run();
      // The next run confirms what this one sent.
      expect((await run()).sent).toEqual([]);
      if (tabled) await addTake(slug);
    }
    // So that the folder is never empty.
    write("other.txt", "another file");
    return { id, root, slug, write, run, work, sent: () => sent, during: (fn: typeof meanwhile) => { meanwhile = fn; } };
  }
  /** Words of a person in place of the file's. */
  const correct = async (t: { slug: string; id: string }, to = EDIT) => {
    const p = (await page(t.slug))!;
    await putPage(db.storage, { slug: t.slug, type: p.type, title: p.title!, compiled_truth: p.compiled_truth, markdown_body: p.markdown_body.replace("abc def", to), source_id: t.id, written_by: "owner" });
  };
  /** What is wrong with one cell of the table; nothing when it is as it should be. */
  async function cell(way: Way, start: Start, state: PageState, file: FileState, want: string): Promise<string[]> {
    const t = await begin(way, start, state === "table");
    const e = db.storage.engine(); const cut = start.endsWith("cut"); const away = `notes/${t.id}`; const next = `folders/${t.id}/memo-2-txt`;
    const by = "owner";
    if (state === "edited") await correct(t);
    if (state === "noted") await appendPage(db.storage, { slug: t.slug, content: NOTE, source_id: t.id, written_by: by });
    if (state === "deleted" || state === "restored") await deletePage(db.storage, t.slug, by, t.id);
    if (state === "restored") await restorePage(db.storage, t.slug, by, t.id);
    if (state === "renamed") expect((await renamePage(db.storage, t.slug, away, { source_id: t.id, written_by: by })).renamed).toBe(true);
    const home = state === "renamed" ? away : t.slug;
    const was = await page(home);
    const cost = async () => {
      const { rows: [r] } = await e.query<{ versions: number; jobs: number }>(
        `SELECT (SELECT count(*)::int FROM page_versions WHERE source_id = $1 AND slug NOT LIKE '%/other-txt') AS versions,
                (SELECT count(*)::int FROM jobs WHERE kind = 'page_mirror' AND payload->>'slug' = $2) AS jobs`, [t.id, home]);
      return { ...r!, embedded };
    };
    const paid = await cost();
    if (file === "touched") utimesSync(join(t.root, "memo.txt"), new Date(), new Date());
    if (file === "longer") chars(cut ? 400 : 800);
    if (file === "changed") writeFileSync(join(t.root, "memo.txt"), CHANGED);
    if (file === "grown") writeFileSync(join(t.root, "memo.txt"), `${TEXT} and more`);
    if (file === "moved") renameSync(join(t.root, "memo.txt"), join(t.root, "memo-2.txt"));
    if (file === "removed") rmSync(join(t.root, "memo.txt"));

    const first = await t.run();
    const memo = (r: typeof first) => ({ sent: r.sent.filter((b) => b.includes("`memo")).length, failures: r.failures.filter((f) => f.path.startsWith("memo")) });
    let { sent, failures } = memo(first);
    // What the job said about a pushed text is known at the next run.
    const second = memo(await t.run());
    failures = [...failures, ...second.failures];
    const versions = async () => (await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM page_versions WHERE source_id = $1`, [t.id])).rows[0]!.n;
    // Unreadable from here on: a run that opened the file would report it.
    const then = await versions(); const at = ["memo.txt", "memo-2.txt"].map((f) => join(t.root, f)).find((f) => existsSync(f));
    if (at) chmodSync(at, 0o000);
    const third = memo(await t.run());
    if (at) chmodSync(at, 0o600);
    const wrong: string[] = [];
    const must = (ok: boolean, what: string) => { if (!ok) wrong.push(`${way} ${start} ${state} ${file}: ${what}`); };
    must(second.sent === 0 && third.sent === 0, "a later run sent the text again");
    must(third.failures.length === 0 && then === await versions(), "a later run did not come to rest");

    const now = await page(home); const spent = await cost();
    const free = () => must(JSON.stringify(spent) === JSON.stringify(paid), `${JSON.stringify(paid)} became ${JSON.stringify(spent)}`);
    const text = (p: PageRow | null) => p === null ? null : (outsideTables(withoutOwnText(p.markdown_body)) ?? p.markdown_body).replace(/^> Source file: [^\n]+\n\n/, "").trim();
    const same = JSON.stringify([was?.markdown_body, was?.title, was?.compiled_truth]) === JSON.stringify([now?.markdown_body, now?.title, now?.compiled_truth]);
    const holds = (p: PageRow | null, body: string, truncated: boolean | undefined) => {
      must(text(p) === body.trim(), `the page holds ${JSON.stringify(text(p))}`);
      must(p?.compiled_truth.truncated === truncated, `the page says truncated: ${p?.compiled_truth.truncated}`);
      if (state === "table" && want !== "second") must(p?.markdown_body.includes("An added note") === true, "Memrain's table is gone");
      if (state === "noted" && want !== "second") must(splitOwnText(p?.markdown_body ?? "").notes === NOTE, "the note is gone");
    };
    const quiet = () => must(failures.length === 0, `reported: ${failures[0]?.reason}`);
    const noted = `${PART}\n\n${CUT_NOTE}`;
    const wrote = want === "whole" || want === "new" || want === "second";
    if (way === "push" && want !== "held" && want !== "refused") must(sent === (wrote || file === "grown" ? 1 : 0), `${sent} texts were sent`);
    if (want === "whole" || want === "new") quiet();
    if (want === "whole") holds(now, TEXT, false);
    else if (want === "new") holds(now, file === "grown" ? noted : CHANGED, file === "grown");
    else if (want === "stays" || want === "left") {
      quiet();
      must(same, "the page changed");
      free();
      if (want === "left") must(first.gone.includes("memo.txt"), "the removed file was not reported");
    } else if (want === "trash") {
      quiet();
      must(now === null, "the page is not in the trash");
      if (file !== "removed") free();
    } else if (want === "refused") {
      must(same && (await page(t.slug)) === null, "the page changed");
      must(failures.length === 1, `${failures.length} reports`);
      free();
    } else if (want === "here" || want === "second") {
      quiet();
      const there = await page(next);
      if (want === "second") {
        holds(there, cut ? noted : TEXT, cut);
        must(state === "deleted" ? now === null : same, "the old page changed");
      } else if (state === "edited") must(there?.markdown_body === was!.markdown_body && now === null, "the edit did not move along");
      else {
        // With another text it would be read for facts again.
        must(there?.markdown_body === was!.markdown_body, `the text became ${there?.markdown_body}`);
        must(there?.title === "memo-2.txt" && there.compiled_truth.truncated === (start === "released-cut" ? undefined : cut), `the page says ${JSON.stringify([there?.title, there?.compiled_truth])}`);
        must(spent.versions - paid.versions === 2 && spent.embedded - paid.embedded <= (state === "noted" ? 2 : 1), `the move cost ${JSON.stringify([paid, spent])}`);
        must(now === null, "the old page is still there");
      }
      if (way === "sync") {
        const found = await e.query(`SELECT 1 FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.source_path = $1`, [pageSourcePath(next, t.id)]);
        must(found.rows.length > 0, "the page is not in search");
      }
    } else if (want === "held") {
      must(same, "the page changed");
      free();
      must(failures.length === 1 && /was changed after.*delete the page and import again/.test(failures[0]!.reason), `reports: ${JSON.stringify(failures)}`);
      await deletePage(db.storage, t.slug, by, t.id);
      await t.run();
      must(text(await page(t.slug)) === (file === "changed" ? CHANGED : TEXT), "the deleted page did not come back with the file's text");
    } else must(false, `the table says ${want}`);
    return wrong;
  }

  // Value: protects=every state of a file and its page, from the released versions' real data on; fails_when=an edit is
  // written over, a first part stays for good, a page or its table is lost, or a text is sent at every run; seam=none
  for (const way of ["sync", "push"] as const) for (const start of Object.keys(TABLE[way]) as Start[]) {
    it(`${way} after ${start.startsWith("released") ? "a released" : "an"} import, ${start.endsWith("cut") ? "of a first part" : "whole"}`, async () => {
      const wrong: string[] = [];
      let cells = 0;
      for (const line of TABLE[way][start].trim().split("\n")) {
        const [state, ...wants] = line.trim().split(/\s+/);
        for (const [i, want] of wants.entries()) {
          cells++;
          wrong.push(...await cell(way, start, state as PageState, FILES[i]!, want));
        }
      }
      expect(cells).toBe((start.endsWith("cut") ? 7 : 6) * (start.startsWith("released") ? 6 : 7));
      expect(wrong).toEqual([]);
    }, 240_000);
  }

  // Value: protects=the way out the message names, on a page of an earlier version that has Memrain's own table; fails_when=
  // the import is held for good, because that version lost the mark of a safe text when it added the table.
  it("takes the file again after an edited page with a table was deleted", async () => {
    const t = await begin("sync", "released-cut", true);
    await correct(t);
    chars(400);
    expect((await t.run()).failures).toMatchObject([{ path: "memo.txt", code: "page_edited" }]);
    await deletePage(db.storage, t.slug, "owner", t.id);
    expect((await t.run()).failures).toEqual([]);
    const now = (await page(t.slug))!;
    expect(outsideTables(now.markdown_body)?.trim()).toBe(TEXT);
    expect(now.markdown_body).toContain("An added note");
    expect(now.markdown_body).not.toContain(EDIT);
  }, 60_000);

  // Value: protects=an edit whose own versions were pruned, on a page that was restored, got a note and moved after it;
  // fails_when=what is left of the history is not taken as a sign of the edit, and the file is written over it.
  for (const start of ["released-cut", "cut"] as const) it(`keeps an edit behind a restore, a note, a move and a prune (${start})`, async () => {
    const t = await begin("sync", start); const e = db.storage.engine();
    for (const c of ["one", "two"]) await correct(t, `${EDIT} ${c}`);
    await deletePage(db.storage, t.slug, "owner", t.id);
    await restorePage(db.storage, t.slug, "owner", t.id);
    await addTake(t.slug, 5);
    renameSync(join(t.root, "memo.txt"), join(t.root, "memo-2.txt"));
    await t.run();
    const slug = `folders/${t.id}/memo-2-txt`; const plan = await planVersionPrune(e, { keep: 1 });
    expect(plan.rows.filter((r) => r.slug === slug).map((r) => r.version_n)).toEqual([2, 3, 4]);
    await applyVersionPrune(e, { keep: 1, expect: plan.plan_hash, exportPath: join(tmp, `${t.id}.jsonl`) });
    chars(400);
    expect((await t.run()).failures).toMatchObject([{ path: "memo-2.txt", code: "page_edited" }]);
    expect((await page(slug))?.markdown_body).toContain(`${EDIT} two`);
  }, 60_000);

  // Value: protects=an edit made while an accepted text waits for its job; fails_when=the file counts as sent for good, its
  // text goes out at every run, or it never arrives once the edit is taken back; seam=the job runs after the edit
  it("does not count an accepted text as stored before its job says so", async () => {
    const t = await begin("push", "cut");
    chars(400);
    t.during(() => correct(t));
    expect((await t.run()).sent.filter((b) => b.includes("`memo"))).toHaveLength(1);
    t.during(null);
    expect(await t.run()).toMatchObject({ sent: [], failures: [{ path: "memo.txt", reason: expect.stringContaining("was changed after") }] });
    expect(await t.run()).toMatchObject({ sent: [], failures: [] });
    expect((await page(t.slug))?.markdown_body).toContain(EDIT);
    await revertPage(db.storage, t.slug, 1, "owner", t.id);
    expect((await t.run()).sent).toHaveLength(1);
    expect(await t.run()).toMatchObject({ sent: [], failures: [] });
    expect((await page(t.slug))?.markdown_body).toEndWith(TEXT);
  }, 60_000);

  // Value: protects=a file whose job is still waiting, or was refused for another reason than an edit; fails_when=it is sent
  // again, or its refusal is never told.
  it("asks about a waiting and a refused text without sending it again", async () => {
    const t = await begin("push", "whole"); const e = db.storage.engine();
    writeFileSync(join(t.root, "memo.txt"), CHANGED);
    expect((await t.run(false)).sent).toHaveLength(2);
    expect(await t.run(false)).toMatchObject({ sent: [], failures: [] });
    const { rows } = await e.query<{ id: string }>(`SELECT id FROM jobs WHERE kind = $1 AND payload->>'slug' = $2 AND status = 'pending'`, [INGEST_CAPTURE_JOB_KIND, t.slug]);
    expect(rows).toHaveLength(1);
    const fail = (why: string) => e.query(`UPDATE jobs SET status = 'failed', last_error = $2 WHERE id = $1`, [rows[0]!.id, why]);
    await fail("connection to 10.0.0.1 refused");
    const refused = await t.run(false);
    expect(refused).toMatchObject({ sent: [], failures: [{ path: "memo.txt", code: "not_stored" }] });
    expect(JSON.stringify(refused)).not.toContain("10.0.0.1");
    expect(await t.run(false)).toMatchObject({ sent: [], failures: [] });
    // The owner let the job run again.
    await e.query(`UPDATE jobs SET status = 'pending' WHERE id = $1`, [rows[0]!.id]);
    await t.work(rows[0]!.id);
    expect(await t.run(false)).toMatchObject({ sent: [], failures: [] });
    expect((await page(t.slug))?.markdown_body).toEndWith(CHANGED);
  }, 60_000);

  // Value: protects=an edit of a file taken back while the worker is behind; fails_when=the file as it is now is compared with the
  // page as it was, counts as stored, and the text that waited stays on the page for good; seam=the jobs run after both pushes
  for (const tail of ["", " and more"]) it(`sends a text again after the edit that waited was written (${tail === "" ? "the same file" : "another tail"})`, async () => {
    const t = await begin("push", "cut"); const e = db.storage.engine();
    writeFileSync(join(t.root, "memo.txt"), `new head ${TEXT}`);
    expect((await t.run(false)).sent.filter((b) => b.includes("`memo"))).toHaveLength(1);
    await Bun.sleep(5);
    writeFileSync(join(t.root, "memo.txt"), `${TEXT}${tail}`);
    expect((await t.run(false)).failures).toEqual([]);
    const { rows } = await e.query<{ id: string }>(`SELECT id FROM jobs WHERE kind = $1 AND payload->>'slug' = $2 AND status = 'pending' ORDER BY created_at`, [INGEST_CAPTURE_JOB_KIND, t.slug]);
    for (const { id } of rows) await t.work(id);
    await t.run();
    expect(await t.run()).toMatchObject({ sent: [], failures: [] });
    const now = (await page(t.slug))!;
    expect(now.markdown_body).toContain(`\n\n${PART}`);
    // Once the page has the text, more behind the limit is not written, also when no run asked about it yet.
    writeFileSync(join(t.root, "memo.txt"), `newer ${TEXT}`);
    await t.run();
    const { version, embeds } = { version: (await page(t.slug))!.version, embeds: embedded };
    writeFileSync(join(t.root, "memo.txt"), `newer ${TEXT} and still more`);
    await t.run();
    expect((await page(t.slug))!.version).toBe(version);
    expect(embedded).toBe(embeds);
  }, 60_000);

  // Value: protects=a long file edited so that its first part ends a little earlier, as spaces at the cut do; fails_when=its page
  // is never updated again, or a part cut under a lowered limit replaces it; why_new=the table's changed file is a whole one
  for (const way of ["sync", "push"] as const) it(`replaces a first part with one a little shorter, not with one much shorter (${way})`, async () => {
    const t = await begin(way, "cut");
    chars(38);
    writeFileSync(join(t.root, "memo.txt"), `new ${TEXT}`);
    expect((await t.run()).failures).toEqual([]);
    expect((await t.run()).failures).toEqual([]);
    expect((await page(t.slug))?.markdown_body).toContain(`new ${TEXT}`.slice(0, 38).trim());
    chars(20);
    writeFileSync(join(t.root, "memo.txt"), `newer ${TEXT}`);
    const failures = [...(await t.run()).failures, ...(await t.run()).failures];
    expect(failures).toMatchObject([{ path: "memo.txt", code: "page_shrink_refused", reason: expect.stringContaining("longer than the limit") }]);
    expect((await page(t.slug))?.markdown_body).toContain(`new ${TEXT}`.slice(0, 38).trim());
  }, 60_000);

  // Value: protects=a page a person wrote where a file lands; fails_when=a first part replaces a longer one, or a whole file
  // stops replacing it as it did.
  it("puts a file on a page no import wrote only when nothing is cut off", async () => {
    const t = await begin("sync", "whole");
    const slug = `folders/${t.id}/fresh-txt`;
    await putPage(db.storage, { slug, markdown_body: `${TEXT} and what a person wrote`, source_id: t.id, written_by: "owner" });
    t.write("fresh.txt", TEXT);
    chars(40);
    expect((await t.run()).failures).toMatchObject([{ path: "fresh.txt", code: "page_shrink_refused", reason: expect.stringContaining("longer than the limit") }]);
    expect((await page(slug))?.markdown_body).toEndWith("what a person wrote");
    chars(400);
    expect((await t.run()).failures).toEqual([]);
    expect(await page(slug)).toMatchObject({ markdown_body: TEXT, compiled_truth: { truncated: false } });
  }, 60_000);
});

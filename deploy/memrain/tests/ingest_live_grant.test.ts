/**
 * A queued capture or transcript push is written under the credential that
 * submitted it AS IT STANDS when the worker runs, not as it stood at
 * admission. The job carries a non-bearer reference to that credential (the
 * PAT row, the OAuth refresh family, or the OAuth token row); the worker
 * re-reads it and refuses for good when it was revoked, its client deleted,
 * or its grant no longer covers the write scope, the source or the slug.
 * A token that merely reached its access TTL is not revoked.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { readsExactly } from "./helpers/collections.ts";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { OAuthProvider, type OAuthClientInfo } from "../src/core/oauth-provider.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { registerSource } from "../src/core/sources.ts";
import { appendPage, deletePage, getPage, putPage, renamePage } from "../src/core/pages.ts";
import { renderFactsFence } from "../src/core/facts-fence.ts";
import { withCutNote } from "../src/core/cut-text.ts";
import { EDITED_PAGE_REFUSAL } from "../src/core/file-extract.ts";
import { Queue } from "../src/core/jobs/queue.ts";
import { planVersionPrune } from "../src/core/page-version-prune.ts";
import { runPageVersions } from "../src/commands/page-versions.ts";
import * as dispatch from "../src/mcp/dispatch.ts";
import { getHandler } from "../src/core/jobs/handlers.ts";
import { UnrecoverableJobError, type JobRow } from "../src/core/jobs/types.ts";
import {
  defaultSlugForEvent,
  handleIngestRoute,
  INGEST_CAPTURE_JOB_KIND,
  registerIngestCaptureHandler,
  TRANSCRIPTS_INGEST_JOB_KIND,
} from "../src/http/ingest.ts";

const REDIRECT = "https://client.example/cb";
const TRANSCRIPT_CT = "application/x-memrain-transcript+jsonl";
const claudeRaw = readFileSync(join(import.meta.dir, "fixtures", "transcripts", "claude-code-session.jsonl"), "utf-8");
const sha = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`ingest live grant ${engine.name}`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  let provider: OAuthProvider;
  let n = 0;

  beforeAll(async () => {
    db = await engine.open();
    provider = new OAuthProvider({ engine: db.storage.engine() });
    await registerSource(db.storage.engine(), { id: "acme", kind: "other", pathPrefix: "/acme" });
    await registerSource(db.storage.engine(), { id: "beta", kind: "other", pathPrefix: "/beta" });
  });
  afterAll(async () => { await db.close(); });
  beforeEach(() => { registerIngestCaptureHandler(db.storage); });

  const unique = () => `${++n}-${randomBytes(4).toString("hex")}`;

  /** What server.ts builds from a verified bearer. */
  function ingestAuth(info: Awaited<ReturnType<OAuthProvider["verifyAccessToken"]>>): AuthInfo {
    const { expiresAt: _e, resource: _r, clientName: _c, ...rest } = info;
    return { ...rest, isPublic: false };
  }

  async function mintPat(sourceId = "acme"): Promise<{ token: string; name: string }> {
    const token = `memrain_pat_${randomBytes(24).toString("hex")}`;
    const name = `pat-${unique()}`;
    await db.storage.engine().query(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, $3::text[], $4::text::jsonb)`,
      [name, sha(token), ["read", "write"], JSON.stringify({ source_id: sourceId })],
    );
    return { token, name };
  }

  async function webClient(boundSlugPrefixes?: string[]): Promise<OAuthClientInfo> {
    const { clientId } = await provider.registerClientManual(
      `web-${unique()}`, ["authorization_code", "refresh_token"], "read write", [REDIRECT], "acme",
      undefined, undefined, boundSlugPrefixes,
    );
    return (await provider.getClient(clientId))!;
  }

  async function signIn(client: OAuthClientInfo) {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const { redirectUrl } = await provider.authorize(client, { codeChallenge: challenge, redirectUri: REDIRECT });
    const code = new URL(redirectUrl).searchParams.get("code")!;
    return provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT);
  }

  async function machineToken(): Promise<{ clientId: string; secret: string; token: string }> {
    const { clientId, clientSecret } = await provider.registerClientManual(`m2m-${unique()}`, ["client_credentials"], "read write", [], "acme");
    const minted = await provider.exchangeClientCredentials(clientId, clientSecret!);
    return { clientId, secret: clientSecret!, token: minted.access_token };
  }

  async function queuedPayload(jobId: string): Promise<Record<string, unknown>> {
    const r = await db.storage.engine().query<{ payload: unknown }>(`SELECT payload FROM jobs WHERE id = $1`, [jobId]);
    const p = r.rows[0]!.payload;
    return (typeof p === "string" ? JSON.parse(p) : p) as Record<string, unknown>;
  }

  async function admitCapture(token: string, slug: string, body = `capture ${slug}`): Promise<string> {
    const auth = ingestAuth(await provider.verifyAccessToken(token));
    const res = await handleIngestRoute(
      new Request("http://test/ingest", { method: "POST", headers: { "content-type": "text/markdown", "x-memrain-slug": slug }, body }),
      { storage: db.storage, authInfo: auth, allowRequest: () => true, clientIp: "1.2.3.4" },
    );
    expect(res.status).toBe(202);
    return String(((await res.json()) as { job_id: string }).job_id);
  }

  /** One connector registered against `default`, with each sign-in approved
   *  into its own source: several people behind one client_id. */
  async function sharedClient(): Promise<OAuthClientInfo> {
    const { clientId } = await provider.registerClientManual(
      `shared-${unique()}`, ["authorization_code", "refresh_token"], "read write", [REDIRECT], "default",
    );
    return (await provider.getClient(clientId))!;
  }

  async function signInTo(client: OAuthClientInfo, sourceId: string) {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    // Each person's sign-in is an enrollment grant of its own, reading its source through a collection.
    const grantId = `enr-${randomBytes(4).toString("hex")}`;
    await db.storage.engine().query(
      `INSERT INTO oauth_enrollments (id, code_hash, client_id, source_id, federated_read, expires_at, used_at)
       VALUES ($1, $2, $3, $4, ARRAY[$4], now() + interval '1 hour', now())`,
      [grantId, randomBytes(16).toString("hex"), client.client_id, sourceId],
    );
    await readsExactly(db.storage.engine(), { kind: "enrollment", id: grantId }, [sourceId]);
    const { redirectUrl } = await provider.authorize(
      client,
      { codeChallenge: challenge, redirectUri: REDIRECT, scopes: ["read", "write"] },
      { sourceId, federatedRead: [sourceId], grantId },
    );
    const code = new URL(redirectUrl).searchParams.get("code")!;
    return provider.exchangeAuthorizationCode(client, code, undefined, REDIRECT);
  }

  const jobCount = async (ids: string[]) =>
    (await db.storage.engine().query(`SELECT 1 FROM jobs WHERE id = ANY($1::text[])`, [ids])).rows.length;

  async function runJob(kind: string, jobId: string): Promise<unknown> {
    const payload = await queuedPayload(jobId);
    try {
      return await getHandler(kind)!(payload, { job: { id: jobId } as JobRow });
    } catch (e) {
      return e;
    }
  }

  function expectRefused(outcome: unknown, reason: RegExp): void {
    expect(outcome).toBeInstanceOf(UnrecoverableJobError);
    expect((outcome as Error).message).toMatch(/^refused: /);
    expect((outcome as Error).message).toMatch(reason);
  }

  it("the job carries a principal reference, never the bearer", async () => {
    const pat = await mintPat();
    const jobId = await admitCapture(pat.token, `notes/ref-${unique()}`);
    const payload = await queuedPayload(jobId);
    expect(payload.principal).toMatchObject({ kind: "pat" });
    expect(JSON.stringify(payload)).not.toContain(pat.token);
  });

  it("writes when the PAT is unchanged", async () => {
    const pat = await mintPat();
    const slug = `notes/pat-ok-${unique()}`;
    const outcome = await runJob(INGEST_CAPTURE_JOB_KIND, await admitCapture(pat.token, slug));
    expect(outcome).not.toBeInstanceOf(Error);
    expect((await getPage(db.storage, slug))?.source_id).toBe("acme");
  });

  // Value: protects=a page an app keeps sending through /ingest takes each new text, also a much shorter one;
  // fails_when=the shorter text is taken for a cut-off draft, or `refuse` finds no version in the update;
  // why_new=the first update of a page was never tested under the write setting; seam=none
  it("writes a much shorter text over a long page under every write setting, and never an empty one", async () => {
    const pat = await mintPat();
    const before = process.env.MEMRAIN_REQUIRE_WRITE_PRECONDITION;
    const mirrorSync = process.env.MEMRAIN_PAGE_MIRROR_SYNC;
    // The search index is queued: building it asks AWS for embeddings.
    process.env.MEMRAIN_PAGE_MIRROR_SYNC = "0";
    const long = Array.from({ length: 12_000 }, (_, i) => `Line ${i} of the minutes.`).join("\n");
    try {
      for (const policy of ["off", "warn", "refuse"]) {
        process.env.MEMRAIN_REQUIRE_WRITE_PRECONDITION = policy;
        const slug = `notes/shorter-${unique()}`;
        const send = async (body: string) => runJob(INGEST_CAPTURE_JOB_KIND, await admitCapture(pat.token, slug, body));
        for (const body of [long, long.slice(0, 250_000), long.slice(0, 20_000)]) {
          expect([policy, await send(body)]).toEqual([policy, expect.objectContaining({ slug, changed: true })]);
          expect((await getPage(db.storage, slug))!.markdown_body).toBe(body);
        }
        expect(await send("\n \n")).toBeInstanceOf(UnrecoverableJobError);
        expect((await getPage(db.storage, slug))!.markdown_body).toBe(long.slice(0, 20_000));
      }
    } finally {
      if (before === undefined) delete process.env.MEMRAIN_REQUIRE_WRITE_PRECONDITION;
      else process.env.MEMRAIN_REQUIRE_WRITE_PRECONDITION = before;
      if (mirrorSync === undefined) delete process.env.MEMRAIN_PAGE_MIRROR_SYNC;
      else process.env.MEMRAIN_PAGE_MIRROR_SYNC = mirrorSync;
    }
  });

  describe("captures of one page", () => {
    const env = { MEMRAIN_PAGE_MIRROR_SYNC: "0", MEMRAIN_FILE_EXTRACT_MAX_CHARS: "400" };
    const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    beforeEach(() => { Object.assign(process.env, env); });
    afterEach(() => {
      for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    });

    const body = async (slug: string) => (await getPage(db.storage, slug))?.markdown_body;
    /** One attempt of a queued job as the worker makes it; the row stays claimed. */
    async function attempt(id: string) {
      const queue = new Queue(db.storage.engine());
      await db.storage.engine().query(`UPDATE jobs SET next_attempt_at = now() - interval '1 minute' WHERE id = $1`, [id]);
      await db.storage.engine().query(`UPDATE jobs SET next_attempt_at = now() + interval '1 day' WHERE id <> $1 AND status = 'pending'`, [id]);
      const job = (await queue.claim({ kinds: [INGEST_CAPTURE_JOB_KIND] }))!;
      expect(job.id).toBe(id);
      const outcome = await Promise.resolve(getHandler(job.kind)!(job.payload, {
        job, updateProgress: (p) => queue.updateProgress(job.id, job.claimGeneration, p),
      })).catch((e: unknown) => e);
      return { outcome, stop: () => queue.releaseForShutdown(job.id, job.claimGeneration), complete: () => queue.complete(job.id, job.claimGeneration, {}) };
    }

    // Value: protects=a capture that runs again after its worker stopped never writes over a newer text;
    // fails_when=each run reads the page's version anew; why_new=no test ran one job twice; seam=none
    it("replays a capture that was already saved, and does not write one over a newer text", async () => {
      const pat = await mintPat();
      const slug = `notes/twice-${unique()}`;
      const old = await admitCapture(pat.token, slug, "early text");
      const newer = await admitCapture(pat.token, slug, "newer text");
      const first = await attempt(old);
      expect(first.outcome).toMatchObject({ changed: true, version_n: 1 });
      expect(await first.stop()).toBe(true);
      const second = await attempt(newer);
      expect(second.outcome).toMatchObject({ changed: true, version_n: 2 });
      await second.complete();
      expect((await attempt(old)).outcome).toMatchObject({ replayed: true, version_n: 1 });
      expect(await body(slug)).toBe("newer text");

      // Stopped before it wrote: the page has moved on since, so the capture ends with the reason.
      const late = await admitCapture(pat.token, slug, "late text");
      const put = spyOn(dispatch, "dispatchTool").mockRejectedValueOnce(new Error("stopped before the write"));
      try { await (await attempt(late)).stop(); } finally { put.mockRestore(); }
      await putPage(db.storage, { slug, markdown_body: "a person's text", source_id: "acme" });
      expectRefused((await attempt(late)).outcome, /the page changed after this capture was accepted/);
      expect(await body(slug)).toBe("a person's text");
    });

    // Value: protects=of two captures of one page the one sent later stays, in whatever order the worker runs them, after a conflict and
    // a hand-back; fails_when=a first run takes the later text for the one it replaces, or a conflict forgets the version it ran for;
    // why_new=only a second run after a save was tested.
    it("never lets a capture sent earlier replace a later one, and lets an operator run it anyway", async () => {
      const pat = await mintPat();
      const queue = new Queue(db.storage.engine());
      const slug = `notes/order-${unique()}`;
      const send = async (text: string, to = slug) => { await Bun.sleep(5); return admitCapture(pat.token, to, text); };
      const early = await send("sent first");
      await (await attempt(await send("sent second"))).complete();
      const refused = await attempt(early);
      expectRefused(refused.outcome, /a capture sent later is already on it/);
      // Stopped before the failure was recorded: the next run refuses too.
      await refused.stop();
      const again = await attempt(early);
      expectRefused(again.outcome, /a capture sent later is already on it/);
      expect(await body(slug)).toBe("sent second");
      await queue.fail(early, (await queue.get(early))!.claimGeneration, String(again.outcome), { terminal: true });
      expect(await queue.retry(early)).toMatchObject({ status: "pending" });
      await (await attempt(early)).complete();
      expect(await body(slug)).toBe("sent first");

      // Pinned while the page did not exist; the later one is saved, then the first is resumed and stopped again.
      const next = `notes/order-${unique()}`;
      const pinned = await send("sent first", next);
      const put = spyOn(dispatch, "dispatchTool").mockRejectedValueOnce(new Error("stopped before the write"));
      try { await (await attempt(pinned)).stop(); } finally { put.mockRestore(); }
      await (await attempt(await send("sent second", next))).complete();
      for (let i = 0; i < 2; i++) {
        const run = await attempt(pinned);
        expectRefused(run.outcome, /was not written over the newer one/);
        await run.stop();
      }
      expect(await body(next)).toBe("sent second");
    });

    // Value: protects=the later of two captures that ran at once; fails_when=the earlier one's save reads as somebody's newer text and the
    // later one is refused; why_new=the version a run replaces was compared, not who wrote it.
    it("writes a later capture over an earlier one saved after it began, never over a person's text", async () => {
      const pat = await mintPat();
      const start = async (slug: string) => {
        const first = await admitCapture(pat.token, slug, "sent first");
        await Bun.sleep(5);
        const later = await admitCapture(pat.token, slug, "sent second");
        const put = spyOn(dispatch, "dispatchTool").mockRejectedValueOnce(new Error("stopped before the write"));
        try { await (await attempt(later)).stop(); } finally { put.mockRestore(); }
        await (await attempt(first)).complete();
        expect(await body(slug)).toBe("sent first");
        return later;
      };
      const slug = `notes/both-${unique()}`;
      expect((await attempt(await start(slug))).outcome).toMatchObject({ changed: true, version_n: 2 });
      expect(await body(slug)).toBe("sent second");

      const edited = `notes/both-${unique()}`;
      const later = await start(edited);
      await putPage(db.storage, { slug: edited, markdown_body: "a person's text", source_id: "acme" });
      expectRefused((await attempt(later)).outcome, /version_conflict/);
      expect(await body(edited)).toBe("a person's text");
    });

    /** Starts a capture and stops it before its write, as a worker that went down: the version it replaces is kept with the job. */
    async function begin(id: string) {
      const put = spyOn(dispatch, "dispatchTool").mockRejectedValueOnce(new Error("stopped before the write"));
      try { await (await attempt(id)).stop(); } finally { put.mockRestore(); }
    }
    const send = async (pat: { token: string }, slug: string, text: string) => { await Bun.sleep(5); return admitCapture(pat.token, slug, text); };
    const person = (slug: string, text: string) => putPage(db.storage, { slug, markdown_body: text, source_id: "acme", written_by: "person" });

    // Value: protects=a person's text that happens to equal a capture's; fails_when=a capture that changed nothing counts as the
    // writer of the version it found; why_new=only captures that wrote were stepped over in tests.
    it("does not take a person's version for a capture's because a capture with the same text ran after it", async () => {
      const pat = await mintPat();
      const slug = `notes/same-${unique()}`;
      const earlier = await send(pat, slug, "a person's text");
      const later = await send(pat, slug, "sent second");
      await begin(later);
      await person(slug, "a person's text");
      const same = await attempt(earlier);
      expect(same.outcome).toMatchObject({ replayed: true, version_n: 1 });
      await same.complete();
      expectRefused((await attempt(later)).outcome, /was not written over the newer one/);
      expect(await body(slug)).toBe("a person's text");

      // The other way round: the later capture changed nothing, and an earlier one still may not write over what it left.
      const other = `notes/same-${unique()}`;
      const first = await send(pat, other, "sent first");
      const second = await send(pat, other, "a person's text");
      await person(other, "a person's text");
      const unchanged = await attempt(second);
      expect(unchanged.outcome).toMatchObject({ replayed: true, version_n: 1 });
      await unchanged.complete();
      expectRefused((await attempt(first)).outcome, /was not written over the newer one/);
      expect(await body(other)).toBe("a person's text");

      // A version a capture did make stays its own when another capture finds it unchanged.
      const twice = `notes/same-${unique()}`;
      const made = await send(pat, twice, "one text");
      const again = await send(await mintPat(), twice, "one text");
      const last = await send(pat, twice, "last text");
      await begin(last);
      await (await attempt(made)).complete();
      await (await attempt(again)).complete();
      expect((await attempt(last)).outcome).toMatchObject({ changed: true, version_n: 2 });
    });

    // Value: protects=the order of captures after an operator removed a finished job, after pruning and after the receipts expired;
    // fails_when=the order is read from the job row or the receipt; why_new=every order test kept both.
    it("keeps the order of captures when the finished job and its receipt are gone", async () => {
      const pat = await mintPat();
      const queue = new Queue(db.storage.engine());
      const forget = async (id: string) => {
        expect(await queue.remove(id)).toBe(true);
        await db.storage.engine().query(`DELETE FROM write_requests`);
      };
      const slug = `notes/gone-${unique()}`;
      const early = await send(pat, slug, "sent first");
      const later = await send(pat, slug, "sent second");
      await (await attempt(later)).complete();
      await forget(later);
      const refused = await attempt(early);
      expectRefused(refused.outcome, /a capture sent later is already on it/);
      expect(await body(slug)).toBe("sent second");
      // An operator who runs it anyway means it.
      await queue.fail(early, (await queue.get(early))!.claimGeneration, String(refused.outcome), { terminal: true });
      await queue.retry(early);
      await (await attempt(early)).complete();
      expect(await body(slug)).toBe("sent first");

      // The other way round: the earlier one wrote and is gone, and the later one still replaces its text.
      const next = `notes/gone-${unique()}`;
      const wrote = await send(pat, next, "sent first");
      const waiting = await send(pat, next, "sent second");
      await begin(waiting);
      await (await attempt(wrote)).complete();
      await forget(wrote);
      expect((await attempt(waiting)).outcome).toMatchObject({ changed: true, version_n: 2 });
      expect(await body(next)).toBe("sent second");
    });

    // Value: protects=a text sent again after its first job was removed; fails_when=the new job is answered from the old one's receipt;
    // why_new=a removed job was never sent again in a test.
    it("writes a text sent again after its first job was removed", async () => {
      const pat = await mintPat();
      const slug = `notes/resent-${unique()}`;
      const first = await send(pat, slug, "sent twice");
      await (await attempt(first)).complete();
      await (await attempt(await send(pat, slug, "sent between"))).complete();
      expect(await new Queue(db.storage.engine()).remove(first)).toBe(true);
      expect(await send(pat, slug, "sent twice")).toBe(first);
      expect((await attempt(first)).outcome).toMatchObject({ changed: true, version_n: 3 });
      expect(await body(slug)).toBe("sent twice");
    });

    // Value: protects=one stable winner of two captures accepted in the same instant; fails_when=equal times read as "not later",
    // so whichever runs last stays; why_new=tests always spaced the captures.
    it("keeps the same one of two captures accepted at the same instant, in either order", async () => {
      const pat = await mintPat();
      for (const order of [[0, 1], [1, 0]] as const) {
        const slug = `notes/tie-${unique()}`;
        const ids = [await admitCapture(pat.token, slug, "text one"), await admitCapture(pat.token, slug, "text two")];
        await db.storage.engine().query(`UPDATE jobs SET created_at = '2026-01-02T03:04:05.678901Z' WHERE id = ANY($1::text[])`, [ids]);
        const winner = ids[0]! > ids[1]! ? "text one" : "text two";
        for (const i of order) await (await attempt(ids[i]!)).complete();
        expect(await body(slug)).toBe(winner);

        // One microsecond apart, the smaller id last: the time decides, on a driver that reads times as milliseconds too.
        const near = `notes/tie-${unique()}`;
        const pair = [await admitCapture(pat.token, near, "text one"), await admitCapture(pat.token, near, "text two")].sort();
        const texts = Object.fromEntries((await db.storage.engine().query<{ id: string; text: string }>(`SELECT id, payload->'event'->>'content' AS text FROM jobs WHERE id = ANY($1::text[])`, [pair])).rows.map((r) => [r.id, r.text]));
        await db.storage.engine().query(`UPDATE jobs SET created_at = '2026-01-02T03:04:05.678901Z'::timestamptz + (CASE WHEN id = $1 THEN interval '1 microsecond' ELSE interval '0' END) WHERE id = ANY($2::text[])`, [pair[0], pair]);
        for (const i of order) await (await attempt(pair[i]!)).complete();
        expect(await body(near)).toBe(texts[pair[0]!]);
      }
    });

    // Value: protects=a page that is not the one the capture first saw, under the same address and version number;
    // fails_when=the order stays behind at a rename, or a version number alone says it is the same page; why_new=no capture test moved a page.
    it("follows a page through a rename, a deletion and a purge", async () => {
      const pat = await mintPat();
      const at = `notes/moved-${unique()}`;
      const slug = `notes/target-${unique()}`;
      const early = await send(pat, slug, "sent first");
      await (await attempt(await send(pat, at, "sent second"))).complete();
      expect(await renamePage(db.storage, at, slug, { source_id: "acme" })).toMatchObject({ renamed: true });
      expectRefused((await attempt(early)).outcome, /a capture sent later is already on it/);
      expect(await body(slug)).toBe("sent second");

      const deleted = `notes/deleted-${unique()}`;
      const old = await send(pat, deleted, "sent first");
      await (await attempt(await send(pat, deleted, "sent second"))).complete();
      await deletePage(db.storage, deleted, "person", "acme");
      expectRefused((await attempt(old)).outcome, /a capture sent later is already on it/);

      const purged = `notes/purged-${unique()}`;
      await person(purged, "an old text");
      const pinned = await send(pat, purged, "sent for the old page");
      await begin(pinned);
      await db.storage.engine().query(`DELETE FROM pages WHERE slug = $1`, [purged]);
      await person(purged, "another page of the same name");
      expectRefused((await attempt(pinned)).outcome, /was not written over the newer one/);
      expect(await body(purged)).toBe("another page of the same name");
      // One sent for the new page starts over.
      expect((await attempt(await send(pat, purged, "sent for the new page"))).outcome).toMatchObject({ changed: true, version_n: 2 });
    });

    // Value: protects=a cut document that was saved before its worker stopped; fails_when=the page is judged again before the
    // receipt is looked up, so a saved capture is reported as refused; why_new=only complete captures were replayed.
    it("answers a cut capture that was saved from its receipt, whatever the page holds now", async () => {
      const pat = await mintPat();
      const slug = `notes/cut-replay-${unique()}`;
      const res = await handleIngestRoute(
        new Request("http://test/ingest", { method: "POST", headers: { "content-type": "text/markdown", "x-memrain-slug": slug, "x-memrain-truncated": "1" }, body: "the first part only" }),
        { storage: db.storage, authInfo: ingestAuth(await provider.verifyAccessToken(pat.token)), allowRequest: () => true, clientIp: "1.2.3.4" },
      );
      const cut = String(((await res.json()) as { job_id: string }).job_id);
      const saved = await attempt(cut);
      expect(saved.outcome).toMatchObject({ changed: true, version_n: 1 });
      await saved.stop();
      await person(slug, "the complete text a person saved");
      expect((await attempt(cut)).outcome).toMatchObject({ replayed: true, version_n: 1 });
      expect(await body(slug)).toBe("the complete text a person saved");
    });

    /** Makes a queued capture one that a release from before migration 284 accepted: that release stored no address. */
    const beforeUpdate = async (id: string) => {
      await db.storage.engine().query(`UPDATE jobs SET payload = payload - 'address' WHERE id = $1`, [id]);
      return id;
    };
    const mayBeThere = /^refused: ingest_capture: This text was sent before the update and its page exists\. It was not written; it may already be on the page\. Look at the page, then retry the job to write it anyway\.$/;

    // Value: protects=whatever stands on a page when a text that waited through the update runs; fails_when=its order is guessed from
    // times or versions; why_new=the guess missed a later text that changed nothing, an edit after the migration and a carried table.
    it("writes a text that waited through the update only where there is no page, until an operator retries it", async () => {
      const pat = await mintPat();
      const queue = new Queue(db.storage.engine());
      const slug = `notes/update-${unique()}`;
      const fence = renderFactsFence([{ rowNum: 1, claim: "The harbour is near", confidence: 1, kind: "fact", active: true }]);
      const cases: Record<string, (to: string) => Promise<unknown>> = {
        // Nothing on the page says that this one was sent later.
        unchanged: async (to) => { await person(to, "sent second"); await (await attempt(await send(pat, to, "sent second"))).complete(); },
        edited: (to) => person(to, "a person's text"),
        // Saved by the old release, with the table the page had.
        table: (to) => person(to, `sent first\n\n## Facts\n\n${fence}`),
        removed: async (to) => { await person(to, "sent first"); await deletePage(db.storage, to, "person", "acme"); },
      };
      for (const [name, before] of Object.entries(cases)) {
        const to = `${slug}-${name}`;
        const id = await beforeUpdate(await send(pat, to, "sent first"));
        await before(to);
        const kept = await body(to);
        const refused = await attempt(id);
        expectRefused(refused.outcome, mayBeThere);
        expect([name, await body(to)]).toEqual([name, kept]);
        // An operator who runs it anyway means it: once is enough.
        await queue.fail(id, (await queue.get(id))!.claimGeneration, String(refused.outcome), { terminal: true });
        await queue.retry(id);
        const again = await attempt(id);
        expect([name, again.outcome]).toEqual([name, expect.objectContaining({ changed: true })]);
        await again.complete();
        expect(await body(to)).toStartWith("sent first");
      }

      // Two for one new page: the first to run creates it, also when it was sent last.
      for (const order of [[0, 1], [1, 0]] as const) {
        const to = `${slug}-new-${order[0]}`;
        const ids = [await beforeUpdate(await send(pat, to, "text 0")), await beforeUpdate(await send(pat, to, "text 1"))];
        const first = await attempt(ids[order[0]]!);
        expect(first.outcome).toMatchObject({ changed: true, version_n: 1 });
        await first.stop();
        expectRefused((await attempt(ids[order[1]]!)).outcome, mayBeThere);
        // Stopped after its save: answered, whatever the page holds now.
        await person(to, "a person's text");
        expect((await attempt(ids[order[0]]!)).outcome).toMatchObject({ replayed: true, version_n: 1 });
        expect(await body(to)).toBe("a person's text");
      }

      // The page holds this very text.
      const same = `${slug}-same`;
      const done = await beforeUpdate(await send(pat, same, "sent first"));
      await person(same, "sent first");
      expect((await attempt(done)).outcome).toMatchObject({ slug: same, replayed: true, version_n: 1, source_kind: "webhook" });
      expect((await db.storage.engine().query(`SELECT 1 FROM page_versions WHERE slug = $1`, [same])).rows).toHaveLength(1);
    });

    // Value: protects=an operator's retry; fails_when=a cancelled capture keeps the version it first saw, or a saved one is written
    // again or refused; why_new=only a capture refused with a conflict was retried.
    it("starts a cancelled capture afresh on one retry, and answers one that was saved", async () => {
      const pat = await mintPat();
      const queue = new Queue(db.storage.engine());
      const slug = `notes/cancelled-${unique()}`;
      const id = await send(pat, slug, "sent first");
      await begin(id);
      expect(await queue.cancel(id)).toMatchObject({ status: "cancelled" });
      await person(slug, "a person's text");
      await queue.retry(id);
      const run = await attempt(id);
      expect(run.outcome).toMatchObject({ changed: true, version_n: 2 });
      await run.stop();
      await queue.cancel(id);
      await person(slug, "a newer text");
      await queue.retry(id);
      expect((await attempt(id)).outcome).toMatchObject({ replayed: true, version_n: 2 });
      expect(await body(slug)).toBe("a newer text");
    });

    // Value: protects=a person's text saved while a capture waited for its first run, and the order of the captures that waited with it;
    // fails_when=the version it replaces is read when it first runs; why_new=every edit in a test came after the first run.
    it("never writes over a person's text saved after the capture was accepted", async () => {
      const pat = await mintPat();
      const slug = `notes/accepted-${unique()}`;
      await person(slug, "as it was");
      const queued = [await send(pat, slug, "sent first"), await send(pat, slug, "sent second")];
      await (await attempt(queued[0]!)).complete();
      await (await attempt(queued[1]!)).complete();
      expect(await body(slug)).toBe("sent second");
      const waiting = await send(pat, slug, "sent third");
      await person(slug, "a person's text");
      const refused = await attempt(waiting);
      expectRefused(refused.outcome, /was not written over the newer one/);
      expect(await body(slug)).toBe("a person's text");
      const queue = new Queue(db.storage.engine());
      await queue.fail(waiting, (await queue.get(waiting))!.claimGeneration, String(refused.outcome), { terminal: true });
      await queue.retry(waiting);
      expect((await attempt(waiting)).outcome).toMatchObject({ changed: true });
      expect(await body(slug)).toBe("sent third");

      const made = `notes/accepted-${unique()}`;
      const forNone = await send(pat, made, "sent for no page");
      await person(made, "a person's page");
      expectRefused((await attempt(forNone)).outcome, /was not written over the newer one/);
      expect(await body(made)).toBe("a person's page");

      const legacy = `notes/accepted-${unique()}`;
      await person(legacy, "legacy text");
      await db.storage.engine().query(`DELETE FROM page_versions WHERE slug = $1`, [legacy]);
      const forLegacy = await send(pat, legacy, "sent for the legacy page");
      await person(legacy, "a person's text");
      expectRefused((await attempt(forLegacy)).outcome, /was not written over the newer one/);
      expect(await body(legacy)).toBe("a person's text");
    });

    // Value: protects=an operator's cancel, and the retry after it; fails_when=the run looks at its job only before it waits for the
    // page; why_new=every cancelled capture in a test had no run left; seam=dispatchTool is where the run waits.
    it("writes nothing for a run whose job was cancelled or taken over while it waited for the page", async () => {
      const pat = await mintPat();
      const queue = new Queue(db.storage.engine());
      const dispatchTool = dispatch.dispatchTool;
      for (const retried of [false, true]) {
        const slug = `notes/cancelled-${unique()}`;
        const id = await send(pat, slug, "sent first");
        const put = spyOn(dispatch, "dispatchTool").mockImplementationOnce(async (...args) => {
          await queue.cancel(id);
          if (retried) await queue.retry(id);
          return dispatchTool(...args);
        });
        try {
          const run = await attempt(id);
          expect(run.outcome).toBeInstanceOf(Error);
          expect(String(run.outcome)).toContain("lost its claim on the job");
        } finally { put.mockRestore(); }
        expect(await getPage(db.storage, slug)).toBeNull();
        if (!retried) {
          expect((await queue.get(id))!.status).toBe("cancelled");
          await queue.retry(id);
        }
        await (await attempt(await send(pat, slug, "sent second"))).complete();
        // Retried before the second text was sent, so it stays behind that one.
        expectRefused((await attempt(id)).outcome, /a capture sent later is already on it/);
        expect(await body(slug)).toBe("sent second");
      }
    });

    // Value: protects=a sender who goes back to an earlier text from being told that it is on its way; fails_when=the answer is the
    // same whether a job was queued or an old one was found; why_new=only the job id of a repeated text was compared.
    it("says what became of a text that was sent before instead of calling it queued", async () => {
      const pat = await mintPat();
      const slug = `notes/back-${unique()}`;
      const auth = ingestAuth(await provider.verifyAccessToken(pat.token));
      const say = async (text: string) => {
        const res = await handleIngestRoute(
          new Request("http://test/ingest", { method: "POST", headers: { "content-type": "text/markdown", "x-memrain-slug": slug }, body: text }),
          { storage: db.storage, authInfo: auth, allowRequest: () => true, clientIp: "1.2.3.4" },
        );
        expect(res.status).toBe(202);
        return (await res.json()) as { job_id: string; queued: boolean; status: string; message: string };
      };
      const first = await say("text A");
      expect(first).toMatchObject({ queued: true, status: "pending", message: expect.stringContaining("queued") });
      expect(await say("text A")).toMatchObject({ job_id: first.job_id, queued: false, status: "pending", message: expect.stringContaining("still waits") });
      await (await attempt(first.job_id)).complete();
      await (await attempt((await say("text B")).job_id)).complete();
      expect(await say("text A")).toMatchObject({ job_id: first.job_id, queued: false, status: "succeeded", message: expect.stringContaining("Nothing new was written") });
      expect(await body(slug)).toBe("text B");
      const waiting = (await say("text C")).job_id;
      await new Queue(db.storage.engine()).cancel(waiting);
      expect(await say("text C")).toMatchObject({ job_id: waiting, queued: false, status: "cancelled", message: expect.stringContaining("not stored") });
    });

    // Value: protects=the versions a waiting capture has to step over; fails_when=a prune takes them and the capture is refused as
    // if a person had written; why_new=no prune ran while a capture waited.
    it("leaves the versions of a page alone while a capture for it waits", async () => {
      const pat = await mintPat();
      const slug = `notes/pruned-${unique()}`;
      const other = `${slug}-other`;
      const ids = [await send(pat, slug, "one"), await send(pat, slug, "two")];
      const waiting = await send(pat, slug, "three");
      await begin(waiting);
      for (const id of ids) await (await attempt(id)).complete();
      for (const text of ["one", "two"]) await person(other, text);
      const planned = async () => (await planVersionPrune(db.storage.engine(), { keep: 1 })).rows.filter((r) => r.slug.startsWith(slug)).map((r) => [r.slug, r.version_n]);
      expect(await planned()).toEqual([[other, 1]]);
      const last = await attempt(waiting);
      expect(last.outcome).toMatchObject({ changed: true, version_n: 3 });
      // Running still.
      expect(await planned()).toEqual([[other, 1]]);
      await last.complete();
      expect(await planned()).toEqual([[slug, 1], [slug, 2], [other, 1]]);
    });

    // Value: protects=the page of a waiting text that named no address, and an owner who wonders why a page is not pruned;
    // fails_when=only a named address counts, or the preview is silent about the pages it leaves out; why_new=every waiting text named one.
    it("leaves out the page a text without an address waits for, and says so", async () => {
      const pat = await mintPat();
      const engine = db.storage.engine();
      const text = `no address ${unique()}`;
      const slug = defaultSlugForEvent({ content_hash: sha(text), source_id: "acme", received_at: new Date().toISOString() });
      const ids = [await send(pat, slug, "one"), await send(pat, slug, "two")];
      const res = await handleIngestRoute(
        new Request("http://test/ingest", { method: "POST", headers: { "content-type": "text/markdown" }, body: text }),
        { storage: db.storage, authInfo: ingestAuth(await provider.verifyAccessToken(pat.token)), allowRequest: () => true, clientIp: "1.2.3.4" },
      );
      const waiting = String(((await res.json()) as { job_id: string }).job_id);
      expect(await queuedPayload(waiting)).toMatchObject({ address: slug });
      await begin(waiting);
      for (const id of ids) await (await attempt(id)).complete();
      await engine.query(`UPDATE jobs SET created_at = now() - interval '30 days' WHERE id = $1`, [waiting]);
      await engine.query(`DELETE FROM jobs WHERE id <> $1 AND status IN ('pending', 'running')`, [waiting]);
      const out = { pages: 1, jobs: 1, oldest_job: waiting, oldest_at: expect.any(String), list: "memrain jobs list --kind ingest_capture --status pending,running --limit 500", show: `memrain jobs show ${waiting}`, cancel: "memrain jobs cancel <id>" };
      const planned = async () => {
        const plan = await planVersionPrune(engine, { keep: 1 });
        expect(plan.rows.filter((r) => r.slug === slug)).toEqual([]);
        return plan;
      };
      expect((await planned()).left_out).toEqual(out);
      const dir = mkdtempSync(join(tmpdir(), "memrain-left-out-"));
      const log = spyOn(console, "log").mockImplementation(() => {});
      const said = async (opts: Record<string, unknown>) => {
        log.mockClear();
        expect(await runPageVersions({ sub: "prune", storage: db.storage, keep: 1, ...opts })).toBe(0);
        return log.mock.calls.map((c) => String(c[0])).join("\n");
      };
      try {
        const lines = /1 page\(s\) left out: 1 sent text\(s\) wait for them, the oldest for 30 day\(s\).*memrain jobs list --kind ingest_capture.*memrain jobs show ingest:.*memrain jobs cancel <id>/s;
        expect(await said({})).toMatch(lines);
        expect(JSON.parse(await said({ json: true }))).toMatchObject({ left_out: out });
        const expect_ = (await planned()).plan_hash;
        expect(await said({ apply: true, expect: expect_, exportPath: join(dir, "a.jsonl") })).toMatch(lines);
      } finally {
        log.mockRestore();
        rmSync(dir, { recursive: true, force: true });
      }

      // Accepted by an older release: the address is worked out as the worker does.
      await beforeUpdate(waiting);
      expect((await planned()).left_out).toEqual(out);
      expect((await attempt(await send(pat, `${slug}-x`, "x"))).outcome).toMatchObject({ changed: true });
      await new Queue(engine).cancel(waiting);
      const plan = await planVersionPrune(engine, { keep: 1 });
      expect(plan.rows.filter((r) => r.slug === slug).map((r) => r.version_n)).toEqual([1]);
      expect(plan.left_out).toBeNull();
    });

    // Value: protects=a page whose history is missing takes a capture, and its old text stays readable;
    // fails_when=no history reads as no page; why_new=only the refusal of version zero was tested; seam=none
    it("writes over a page that has no version history, keeping the text it held as version 1", async () => {
      const pat = await mintPat();
      const slug = `notes/legacy-${unique()}`;
      await putPage(db.storage, { slug, markdown_body: "legacy text", source_id: "acme" });
      await db.storage.engine().query(`DELETE FROM page_versions WHERE slug = $1`, [slug]);
      const run = await attempt(await admitCapture(pat.token, slug, "captured text"));
      expect(run.outcome).toMatchObject({ changed: true, version_n: 2 });
      const kept = await db.storage.engine().query(`SELECT body_snapshot FROM page_versions WHERE slug = $1 ORDER BY version_n`, [slug]);
      expect(kept.rows).toEqual([{ body_snapshot: "legacy text" }, { body_snapshot: "captured text" }]);
    });

    // Value: protects=a document cut at the reading limit never replaces a longer or complete page;
    // fails_when=/ingest drops the extractor's `truncated`; why_new=no test sent a cut document; seam=none
    it("keeps the page when a document was cut at the limit, and says so before anything is queued", async () => {
      const pat = await mintPat();
      const auth = ingestAuth(await provider.verifyAccessToken(pat.token));
      const slug = `notes/cut-${unique()}`;
      const send = async (chars: number, letter: string, to = slug, headers: Record<string, string> = { "content-type": "application/rtf" }) => {
        const text = letter.repeat(chars);
        const res = await handleIngestRoute(
          new Request("http://test/ingest", { method: "POST", headers: { "x-memrain-slug": to, ...headers }, body: headers["content-type"] === "application/rtf" ? `{\\rtf1 ${text}}` : text }),
          { storage: db.storage, authInfo: auth, allowRequest: () => true, clientIp: "1.2.3.4" },
        );
        return { status: res.status, body: (await res.json()) as Record<string, string> };
      };
      const first = await send(900, "a");
      expect(first).toMatchObject({ status: 202, body: { truncated: true } });
      await (await attempt(first.body.job_id!)).complete();
      expect(await body(slug)).toBe(`${"a".repeat(400)}\n\n_Only part of this file's text is stored: it is longer than the extraction cap._`);

      // The stored text was cut too and is no longer than the new one.
      const second = await send(900, "b");
      expect(second.status).toBe(202);
      await (await attempt(second.body.job_id!)).complete();
      expect(await body(slug)).toStartWith("bbb");

      process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "200";
      const jobs = async () => (await db.storage.engine().query(`SELECT 1 FROM jobs`)).rows.length;
      const queued = await jobs();
      const refused = { status: 409, body: { error: "page_shrink_refused", message: expect.stringContaining("MEMRAIN_FILE_EXTRACT_MAX_CHARS") } };
      expect(await send(900, "c")).toMatchObject(refused);
      // A complete page is kept whatever its length, also from a client that read the file itself (folder push).
      const whole = `notes/whole-${unique()}`;
      await putPage(db.storage, { slug: whole, markdown_body: "short but complete", source_id: "acme" });
      expect(await send(900, "d", whole)).toMatchObject(refused);
      expect(await send(300, "e", whole, { "content-type": "text/markdown", "x-memrain-truncated": "1" })).toMatchObject(refused);
      expect(await jobs()).toBe(queued);

      // The page was written between the answer and the job.
      const race = `notes/race-${unique()}`;
      const admitted = await send(900, "f", race);
      expect(admitted.status).toBe(202);
      await putPage(db.storage, { slug: race, markdown_body: "written meanwhile", source_id: "acme" });
      expectRefused((await attempt(admitted.body.job_id!)).outcome, /was not written over the newer one/);
      expect(await body(race)).toBe("written meanwhile");

      // A capture sent earlier with the complete text lands after this one began: it is stepped over only by a text that fits.
      process.env.MEMRAIN_FILE_EXTRACT_MAX_CHARS = "400";
      const late = `notes/late-${unique()}`;
      const complete = await send(18, "h", late, { "content-type": "text/markdown", "x-memrain-truncated": "0" });
      await Bun.sleep(5);
      const cut = await send(900, "g", late);
      const put = spyOn(dispatch, "dispatchTool").mockRejectedValueOnce(new Error("stopped before the write"));
      try { await (await attempt(cut.body.job_id!)).stop(); } finally { put.mockRestore(); }
      await (await attempt(complete.body.job_id!)).complete();
      expectRefused((await attempt(cut.body.job_id!)).outcome, /page_shrink_refused/);
      expect(await body(late)).toBe("h".repeat(18));
    });
  });

  // Value: protects=a file of an earlier version with a credential, whose stored text the client cannot tell from its own;
  // fails_when=the same first part, sent once more, becomes a new version that is embedded and read again, for money; seam=none
  it("writes nothing for the same part of a file sent again, also with a credential in it", async () => {
    const pat = await mintPat();
    const auth = ingestAuth(await provider.verifyAccessToken(pat.token));
    const slug = `notes/again-${unique()}`;
    const part = `The key is ghp_${"a1B2c3D4e5F6".repeat(3)} and`;
    const send = async (time: string, text: string, headers: Record<string, string>) => {
      const res = await handleIngestRoute(
        new Request("http://test/ingest", { method: "POST", headers: { "content-type": "text/markdown", "x-memrain-slug": slug, "x-memrain-source-uri": "folder:laptop/memo.txt", ...headers }, body: `> Source file: \`memo.txt\` (modified ${time})\n\n${text}` }),
        { storage: db.storage, authInfo: auth, allowRequest: () => true, clientIp: "1.2.3.4" },
      );
      return { status: res.status, body: (await res.json()) as Record<string, string> };
    };
    // An earlier version did not say that it was a part.
    const first = await send("2026-12-01T00:00:00.000Z", part, {});
    await runJob(INGEST_CAPTURE_JOB_KIND, first.body.job_id!);
    const before = (await getPage(db.storage, slug))!;
    expect(before.markdown_body).not.toContain("ghp_");
    const again = { "x-memrain-truncated": "1", "x-memrain-again": "1" };
    expect(await send("2026-12-31T00:00:00.000Z", withCutNote(part), again)).toMatchObject({ status: 409, body: { nothing_new: true } });
    expect(await getPage(db.storage, slug)).toEqual(before);
    const longer = await send("2026-12-31T00:00:00.000Z", withCutNote(`${part} more`), again);
    expect(longer.status).toBe(202);
    await Bun.sleep(5);
    await runJob(INGEST_CAPTURE_JOB_KIND, longer.body.job_id!);
    expect((await getPage(db.storage, slug))?.compiled_truth.truncated).toBe(true);
  });

  // Value: protects=what a person wrote on a page a folder push filled from part of a file; fails_when=a longer part or the
  // whole file, pushed later, is written over it; seam=none
  it("keeps an edited page through later pushes of its file, cut or whole", async () => {
    const pat = await mintPat();
    const auth = ingestAuth(await provider.verifyAccessToken(pat.token));
    const slug = `notes/pushed-${unique()}`;
    const send = async (text: string, cut: boolean) => {
      const res = await handleIngestRoute(
        new Request("http://test/ingest", { method: "POST", headers: { "content-type": "text/markdown", "x-memrain-slug": slug, ...(cut ? { "x-memrain-truncated": "1" } : {}) }, body: text }),
        { storage: db.storage, authInfo: auth, allowRequest: () => true, clientIp: "1.2.3.4" },
      );
      return { status: res.status, body: (await res.json()) as Record<string, string> };
    };
    const land = async (text: string, cut: boolean) => {
      const r = await send(text, cut);
      expect(r.status).toBe(202);
      await Bun.sleep(5);
      return runJob(INGEST_CAPTURE_JOB_KIND, r.body.job_id!);
    };
    await land("first part", true);
    expect((await getPage(db.storage, slug))?.markdown_body).toBe("first part");
    // Nobody edited it: a longer part and then an edit.
    await land("first part, longer", true);
    /** What a client that sends files is told about the page before it sends one again. */
    const ask = async (to: string) => {
      const res = await handleIngestRoute(
        new Request("http://test/ingest", { method: "POST", headers: { "content-type": "text/markdown", "x-memrain-check": "1", ...(to ? { "x-memrain-slug": to } : {}) } }),
        { storage: db.storage, authInfo: auth, allowRequest: () => true, clientIp: "1.2.3.4" },
      );
      return [res.status, await res.json()];
    };
    expect(await ask(slug)).toEqual([200, { stored_in_part: true, edited: false, text_hash: sha("first part, longer") }]);
    // Admitted before the edit: the job looks again.
    const admitted = await send("first part and all the rest", false);
    expect(admitted.status).toBe(202);
    await appendPage(db.storage, { slug, content: "My handwritten correction", source_id: "acme", written_by: "owner" });
    const edited = (await getPage(db.storage, slug))!.markdown_body;
    expect(await send(`first part, ${"much ".repeat(20)}longer`, true)).toMatchObject({ status: 409, body: { error: "page_shrink_refused", message: EDITED_PAGE_REFUSAL } });
    expectRefused(await runJob(INGEST_CAPTURE_JOB_KIND, admitted.body.job_id!), /page_shrink_refused: The page was changed|version_conflict/);
    const jobs = async () => (await db.storage.engine().query(`SELECT 1 FROM jobs`)).rows.length;
    const queued = await jobs();
    expect(await send("first part and all the rest of the file", false)).toMatchObject({ status: 409, body: { error: "page_shrink_refused", message: EDITED_PAGE_REFUSAL } });
    expect(await ask(slug)).toEqual([200, { stored_in_part: true, edited: true, text_hash: sha("first part, longer") }]);
    // Nothing is said about a page the client may not write, and a question without a page is no capture.
    await registerSource(db.storage.engine(), { id: "closed", kind: "other", pathPrefix: "/closed" });
    const foreign = `notes/foreign-${unique()}`;
    await putPage(db.storage, { slug: foreign, markdown_body: "part", compiled_truth: { truncated: true }, source_id: "closed" });
    expect(await ask(foreign)).toEqual([200, { stored_in_part: false, edited: false, text_hash: null }]);
    expect(await ask("")).toMatchObject([400, { error: "invalid_slug" }]);
    expect(await jobs()).toBe(queued);
    expect((await getPage(db.storage, slug))?.markdown_body).toBe(edited);
    // Deleted by the owner: the file's text is taken again.
    await deletePage(db.storage, slug, "owner", "acme");
    await land("first part and all the rest of the file, again", false);
    expect((await getPage(db.storage, slug))?.markdown_body).toBe("first part and all the rest of the file, again");
  });

  // Value: protects=a page Memrain only added its table of facts to; fails_when=the table counts as an edit and the
  // file's text is refused, or the table is lost; seam=none
  it("takes the whole file over a partly stored page that only got a fact table", async () => {
    const pat = await mintPat();
    const slug = `notes/tabled-${unique()}`;
    const send = async (text: string, cut: boolean) => {
      const res = await handleIngestRoute(
        new Request("http://test/ingest", { method: "POST", headers: { "content-type": "text/markdown", "x-memrain-slug": slug, ...(cut ? { "x-memrain-truncated": "1" } : {}) }, body: text }),
        { storage: db.storage, authInfo: ingestAuth(await provider.verifyAccessToken(pat.token)), allowRequest: () => true, clientIp: "1.2.3.4" },
      );
      await Bun.sleep(5);
      return runJob(INGEST_CAPTURE_JOB_KIND, ((await res.json()) as { job_id: string }).job_id);
    };
    await send("first part\n", true);
    const page = (await getPage(db.storage, slug))!;
    const table = `## Facts\n\n${renderFactsFence([{ rowNum: 1, claim: "The harbour is near", confidence: 1, kind: "fact", active: true }])}`;
    await putPage(db.storage, { slug, type: page.type, title: page.title ?? undefined, compiled_truth: page.compiled_truth, markdown_body: `${page.markdown_body}\n${table}`, source_id: "acme", written_by: "facts-extract" });
    expect(await send("first part and all the rest\n", false)).not.toBeInstanceOf(Error);
    const body = (await getPage(db.storage, slug))!.markdown_body;
    expect(body).toStartWith("first part and all the rest\n");
    expect(body).toContain("The harbour is near");
  });

  it("refuses when the PAT is revoked after admission, keeping the raw capture", async () => {
    const pat = await mintPat();
    const slug = `notes/pat-revoked-${unique()}`;
    const jobId = await admitCapture(pat.token, slug);
    await db.storage.engine().query(`UPDATE access_tokens SET revoked_at = now() WHERE name = $1`, [pat.name]);
    expectRefused(await runJob(INGEST_CAPTURE_JOB_KIND, jobId), /revoked/);
    expect(await getPage(db.storage, slug)).toBeNull();
    expect(JSON.stringify(await queuedPayload(jobId))).toContain(`capture ${slug}`);
  });

  // Value: protects=a source only the owner may read, against text nobody else can check; fails_when=a key of another
  // person still captures into it once the brain serves several people, now or from the queue.
  it("refuses a capture into an owner-only source of a shared brain", async () => {
    const e = db.storage.engine();
    await registerSource(e, { id: "private", kind: "other", pathPrefix: "/private" });
    await setSourceOwnerOnly(e, "private", true);
    const pat = await mintPat("private");
    const auth = ingestAuth(await provider.verifyAccessToken(pat.token));
    const alone = `notes/alone-${unique()}`;
    expect(await runJob(INGEST_CAPTURE_JOB_KIND, await admitCapture(pat.token, alone))).not.toBeInstanceOf(Error);
    const queued = await admitCapture(pat.token, `notes/late-${unique()}`);
    await e.query(`INSERT INTO config (key, value) VALUES ('access.serves', 'several')`);
    try {
      expectRefused(await runJob(INGEST_CAPTURE_JOB_KIND, queued), /only for the brain owner/);
      const res = await handleIngestRoute(
        new Request("http://test/ingest", { method: "POST", headers: { "content-type": "text/markdown" }, body: "x" }),
        { storage: db.storage, authInfo: auth, allowRequest: () => true, clientIp: "1.2.3.4" },
      );
      expect(res.status).toBe(403);
    } finally {
      await e.query(`DELETE FROM config WHERE key = 'access.serves'`);
    }
  });

  it("refuses when the PAT loses the write scope", async () => {
    const pat = await mintPat();
    const slug = `notes/pat-narrow-${unique()}`;
    const jobId = await admitCapture(pat.token, slug);
    await db.storage.engine().query(`UPDATE access_tokens SET scopes = ARRAY['read'] WHERE name = $1`, [pat.name]);
    expectRefused(await runJob(INGEST_CAPTURE_JOB_KIND, jobId), /write scope/);
    expect(await getPage(db.storage, slug)).toBeNull();
  });

  it("refuses when the PAT's write source moved", async () => {
    const pat = await mintPat();
    const slug = `notes/pat-moved-${unique()}`;
    const jobId = await admitCapture(pat.token, slug);
    await db.storage.engine().query(
      `UPDATE access_tokens SET permissions = $2::text::jsonb WHERE name = $1`,
      [pat.name, JSON.stringify({ source_id: "beta" })],
    );
    expectRefused(await runJob(INGEST_CAPTURE_JOB_KIND, jobId), /source/);
    expect(await getPage(db.storage, slug)).toBeNull();
  });

  it("writes for an OAuth session whose access token only expired", async () => {
    const client = await webClient();
    const tokens = await signIn(client);
    const slug = `notes/oauth-expired-${unique()}`;
    const jobId = await admitCapture(tokens.access_token, slug);
    await db.storage.engine().query(`UPDATE oauth_tokens SET expires_at = 1 WHERE token_hash = $1`, [sha(tokens.access_token)]);
    expect(await runJob(INGEST_CAPTURE_JOB_KIND, jobId)).not.toBeInstanceOf(Error);
    expect(await getPage(db.storage, slug)).not.toBeNull();
  });

  it("writes for an OAuth session after its refresh token rotated", async () => {
    const client = await webClient();
    const tokens = await signIn(client);
    const slug = `notes/oauth-rotated-${unique()}`;
    const jobId = await admitCapture(tokens.access_token, slug);
    await provider.exchangeRefreshToken(client, tokens.refresh_token!);
    expect(await runJob(INGEST_CAPTURE_JOB_KIND, jobId)).not.toBeInstanceOf(Error);
    expect(await getPage(db.storage, slug)).not.toBeNull();
  });

  it("refuses when the OAuth session's refresh token is revoked", async () => {
    const client = await webClient();
    const tokens = await signIn(client);
    const slug = `notes/oauth-revoked-${unique()}`;
    const jobId = await admitCapture(tokens.access_token, slug);
    await provider.revokeToken(client, { token: tokens.refresh_token! });
    expectRefused(await runJob(INGEST_CAPTURE_JOB_KIND, jobId), /revoked/);
    expect(await getPage(db.storage, slug)).toBeNull();
  });

  it("refuses when the OAuth client is revoked", async () => {
    const client = await webClient();
    const tokens = await signIn(client);
    const slug = `notes/oauth-client-${unique()}`;
    const jobId = await admitCapture(tokens.access_token, slug);
    await provider.revokeClient(client.client_id, { actor: "test", via: "cli" });
    expectRefused(await runJob(INGEST_CAPTURE_JOB_KIND, jobId), /revoked|no longer exists/);
    expect(await getPage(db.storage, slug)).toBeNull();
  });

  it("refuses when the OAuth client is narrowed to read", async () => {
    const client = await webClient();
    const tokens = await signIn(client);
    const slug = `notes/oauth-narrow-${unique()}`;
    const jobId = await admitCapture(tokens.access_token, slug);
    await provider.rescopeClient(client.client_id, { sourceId: "acme", scopes: ["read"] }, { actor: "test", via: "cli" });
    expectRefused(await runJob(INGEST_CAPTURE_JOB_KIND, jobId), /write scope|revoked|no longer exists/);
    expect(await getPage(db.storage, slug)).toBeNull();
  });

  it("refuses when the OAuth client's slug prefixes no longer cover the slug", async () => {
    const client = await webClient(["notes"]);
    const tokens = await signIn(client);
    const slug = `notes/oauth-prefix-${unique()}`;
    const jobId = await admitCapture(tokens.access_token, slug);
    await db.storage.engine().query(`UPDATE oauth_clients SET bound_slug_prefixes = ARRAY['inbox'] WHERE client_id = $1`, [client.client_id]);
    expectRefused(await runJob(INGEST_CAPTURE_JOB_KIND, jobId), /prefix/);
    expect(await getPage(db.storage, slug)).toBeNull();
  });

  it("refuses a revoked client-credentials token even while the client holds another live one", async () => {
    const m2m = await machineToken();
    const slug = `notes/m2m-${unique()}`;
    const jobId = await admitCapture(m2m.token, slug);
    const other = await provider.exchangeClientCredentials(m2m.clientId, m2m.secret);
    expect((await provider.verifyAccessToken(other.access_token)).clientId).toBe(m2m.clientId);
    await provider.revokeToken((await provider.getClient(m2m.clientId))!, { token: m2m.token });
    expectRefused(await runJob(INGEST_CAPTURE_JOB_KIND, jobId), /revoked/);
    expect(await getPage(db.storage, slug)).toBeNull();
  });

  describe("one client, several principals", () => {
    it("identical bytes from two principals queue two jobs, each writing to its own source", async () => {
      const client = await sharedClient();
      const alice = await signInTo(client, "acme");
      const bob = await signInTo(client, "beta");
      const body = `shared capture ${unique()}`;
      const aliceSlug = `notes/alice-${unique()}`;
      const bobSlug = `notes/bob-${unique()}`;
      const aliceJob = await admitCapture(alice.access_token, aliceSlug, body);
      const bobJob = await admitCapture(bob.access_token, bobSlug, body);
      expect(bobJob).not.toBe(aliceJob);
      expect(await jobCount([aliceJob, bobJob])).toBe(2);

      expect(await runJob(INGEST_CAPTURE_JOB_KIND, aliceJob)).not.toBeInstanceOf(Error);
      expect(await runJob(INGEST_CAPTURE_JOB_KIND, bobJob)).not.toBeInstanceOf(Error);
      expect((await getPage(db.storage, aliceSlug))?.source_id).toBe("acme");
      expect((await getPage(db.storage, bobSlug))?.source_id).toBe("beta");
    });

    it("the same principal resubmitting the same bytes is still one job", async () => {
      const client = await sharedClient();
      const alice = await signInTo(client, "acme");
      const slug = `notes/again-${unique()}`;
      const first = await admitCapture(alice.access_token, slug);
      const second = await admitCapture(alice.access_token, slug);
      expect(second).toBe(first);
      expect(await jobCount([first])).toBe(1);
    });

    it("revoking one principal leaves the other's identical capture to run", async () => {
      const client = await sharedClient();
      const alice = await signInTo(client, "acme");
      const bob = await signInTo(client, "beta");
      const body = `revoked capture ${unique()}`;
      const aliceSlug = `notes/alice-rev-${unique()}`;
      const bobSlug = `notes/bob-rev-${unique()}`;
      const aliceJob = await admitCapture(alice.access_token, aliceSlug, body);
      const bobJob = await admitCapture(bob.access_token, bobSlug, body);
      await provider.revokeToken(client, { token: alice.refresh_token! });

      expectRefused(await runJob(INGEST_CAPTURE_JOB_KIND, aliceJob), /revoked/);
      expect(await runJob(INGEST_CAPTURE_JOB_KIND, bobJob)).not.toBeInstanceOf(Error);
      expect(await getPage(db.storage, aliceSlug)).toBeNull();
      expect((await getPage(db.storage, bobSlug))?.source_id).toBe("beta");
    });
  });

  describe("token sweep", () => {
    const tokenRow = async (token: string) =>
      (await db.storage.engine().query(`SELECT 1 FROM oauth_tokens WHERE token_hash = $1`, [sha(token)])).rows.length;
    const expire = (token: string) =>
      db.storage.engine().query(`UPDATE oauth_tokens SET expires_at = 1 WHERE token_hash = $1`, [sha(token)]);

    it("keeps an expired family-less token a queued capture names, and the capture writes", async () => {
      const m2m = await machineToken();
      const slug = `notes/sweep-kept-${unique()}`;
      const jobId = await admitCapture(m2m.token, slug);
      await expire(m2m.token);
      await provider.sweepExpiredTokens();
      expect(await tokenRow(m2m.token)).toBe(1);

      expect(await runJob(INGEST_CAPTURE_JOB_KIND, jobId)).not.toBeInstanceOf(Error);
      expect(await getPage(db.storage, slug)).not.toBeNull();

      await db.storage.engine().query(`UPDATE jobs SET status = 'succeeded' WHERE id = $1`, [jobId]);
      await provider.sweepExpiredTokens();
      expect(await tokenRow(m2m.token)).toBe(0);
    });

    it("keeps an expired session a queued capture names, and the capture writes", async () => {
      const client = await webClient();
      const tokens = await signIn(client);
      const slug = `notes/sweep-family-${unique()}`;
      const jobId = await admitCapture(tokens.access_token, slug);
      await expire(tokens.access_token);
      await expire(tokens.refresh_token!);
      await provider.sweepExpiredTokens();
      expect(await tokenRow(tokens.access_token)).toBe(1);
      expect(await tokenRow(tokens.refresh_token!)).toBe(1);

      expect(await runJob(INGEST_CAPTURE_JOB_KIND, jobId)).not.toBeInstanceOf(Error);
      expect(await getPage(db.storage, slug)).not.toBeNull();

      await db.storage.engine().query(`UPDATE jobs SET status = 'succeeded' WHERE id = $1`, [jobId]);
      await provider.sweepExpiredTokens();
      expect(await tokenRow(tokens.access_token)).toBe(0);
      expect(await tokenRow(tokens.refresh_token!)).toBe(0);
    });

    it("sweeps an expired family-less token no job names", async () => {
      const m2m = await machineToken();
      await expire(m2m.token);
      await provider.sweepExpiredTokens();
      expect(await tokenRow(m2m.token)).toBe(0);
    });
  });

  it("refuses a legacy capture job that names no principal", async () => {
    const pat = await mintPat();
    const slug = `notes/legacy-${unique()}`;
    const payload = await queuedPayload(await admitCapture(pat.token, slug));
    delete payload.principal;
    let outcome: unknown;
    try { outcome = await getHandler(INGEST_CAPTURE_JOB_KIND)!(payload, { job: {} as JobRow }); } catch (e) { outcome = e; }
    expectRefused(outcome, /principal/);
    expect(await getPage(db.storage, slug)).toBeNull();
  });

  describe("transcript push", () => {
    async function admitPush(token: string): Promise<string> {
      const auth = ingestAuth(await provider.verifyAccessToken(token));
      const res = await handleIngestRoute(
        new Request("http://test/ingest", { method: "POST", headers: { "content-type": TRANSCRIPT_CT }, body: claudeRaw }),
        { storage: db.storage, authInfo: auth, allowRequest: () => true, clientIp: "1.2.3.4" },
      );
      expect(res.status).toBe(202);
      return String(((await res.json()) as { job_id: string }).job_id);
    }
    const transcriptPages = async (sourceId: string) =>
      (await db.storage.engine().query(`SELECT slug FROM pages WHERE source_id = $1 AND slug LIKE 'transcripts/%'`, [sourceId])).rows;

    it("refuses when the pushing PAT is revoked, then a live one writes", async () => {
      const revoked = await mintPat("beta");
      const jobId = await admitPush(revoked.token);
      expect((await queuedPayload(jobId)).principal).toMatchObject({ kind: "pat" });
      await db.storage.engine().query(`UPDATE access_tokens SET revoked_at = now() WHERE name = $1`, [revoked.name]);
      expectRefused(await runJob(TRANSCRIPTS_INGEST_JOB_KIND, jobId), /revoked/);
      expect(await transcriptPages("beta")).toHaveLength(0);

      const live = await mintPat("beta");
      expect(await runJob(TRANSCRIPTS_INGEST_JOB_KIND, await admitPush(live.token))).not.toBeInstanceOf(Error);
      expect((await transcriptPages("beta")).length).toBeGreaterThan(0);
    });

    it("the same log from two principals on one client queues two jobs; revoking one leaves the other", async () => {
      const client = await sharedClient();
      const alice = await signInTo(client, "acme");
      const bob = await signInTo(client, "beta");
      const aliceJob = await admitPush(alice.access_token);
      const bobJob = await admitPush(bob.access_token);
      expect(bobJob).not.toBe(aliceJob);
      expect((await queuedPayload(aliceJob)).source_id).toBe("acme");
      expect((await queuedPayload(bobJob)).source_id).toBe("beta");
      expect(await admitPush(bob.access_token)).toBe(bobJob);

      await provider.revokeToken(client, { token: alice.refresh_token! });
      expectRefused(await runJob(TRANSCRIPTS_INGEST_JOB_KIND, aliceJob), /revoked/);
      expect(await runJob(TRANSCRIPTS_INGEST_JOB_KIND, bobJob)).toMatchObject({ sessions: 1 });
    });

    it("keeps an expired family-less token a queued push names", async () => {
      const m2m = await machineToken();
      const jobId = await admitPush(m2m.token);
      await db.storage.engine().query(`UPDATE oauth_tokens SET expires_at = 1 WHERE token_hash = $1`, [sha(m2m.token)]);
      await provider.sweepExpiredTokens();
      const left = await db.storage.engine().query(`SELECT 1 FROM oauth_tokens WHERE token_hash = $1`, [sha(m2m.token)]);
      expect(left.rows.length).toBe(1);
      expect((await queuedPayload(jobId)).principal).toMatchObject({ kind: "oauth_token" });
    });

    it("refuses a legacy push job that names no principal", async () => {
      const pat = await mintPat("beta");
      const payload = await queuedPayload(await admitPush(pat.token));
      delete payload.principal;
      let outcome: unknown;
      try { outcome = await getHandler(TRANSCRIPTS_INGEST_JOB_KIND)!(payload, { job: {} as JobRow }); } catch (e) { outcome = e; }
      expectRefused(outcome, /principal/);
    });
  });
});

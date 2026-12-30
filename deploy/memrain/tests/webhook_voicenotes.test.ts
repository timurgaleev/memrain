/**
 * The VoiceNotes webhook: POST /hooks/voicenotes/<token> takes the app's
 * events, the token in the URL being the only credential, and writes each
 * recording as the page the n8n workflow it replaces wrote
 * (voicenotes/<UTC date>-<id key> in the owner's source), through page_put
 * under the webhook's own principal at trust tier `external`.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { randomBytes } from "node:crypto";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { disableMember } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import { UnrecoverableJobError } from "../src/core/jobs/types.ts";
import { mapVoicenotesEvent, VOICENOTES_TRANSCRIPT_MAX } from "../src/core/webhooks/voicenotes-map.ts";
import {
  currentWebhookToken,
  forgetWebhookHashes,
  generateWebhookToken,
  hashWebhookToken,
  resolveWebhookToken,
  revokeWebhookToken,
  rotateWebhookToken,
  WebhookTokenError,
  webhookStatus,
} from "../src/core/webhooks/tokens.ts";
import { loadKek } from "../src/core/connectors/vault.ts";
import { rotateKek } from "../src/core/connectors/vault-rotate.ts";
import {
  registerVoicenotesWebhookHandler,
  runVoicenotesJob,
  voicenotesErrorCode,
  VOICENOTES_WEBHOOK_JOB_KIND,
  voicenotesJobPayload,
} from "../src/core/webhooks/voicenotes-job.ts";
import { getHandler } from "../src/core/jobs/handlers.ts";
import { Queue } from "../src/core/jobs/queue.ts";
import * as dispatch from "../src/mcp/dispatch.ts";
import { handleHookRoute } from "../src/http/hooks.ts";
import { handleAdminWebhooks, voicenotesEvents } from "../src/http/admin-webhooks.ts";
import { evaluatePublicGuard } from "../src/http/public_guard.ts";
import { runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { seedMember } from "./helpers/member-seed.ts";

const NOW = new Date("2026-11-29T12:00:00Z");

function event(kind: string, data: Record<string, unknown>, timestamp?: string): Record<string, unknown> {
  return { event: kind, data, ...(timestamp ? { timestamp } : {}) };
}

describe("VoiceNotes payload mapping", () => {
  // Value: protects=the n8n page identity (slug, title, body) existing pages were written with;
  // fails_when=the slug, frontmatter, heading or body layout drifts from the live pages.
  it("maps a recording onto the page shape the workflow wrote", () => {
    const r = mapVoicenotesEvent(event("recording.updated", { id: "B5NAoFYF", title: "Status Wima-Integration", transcript: "[00:00:03] Speaker 1: Hallo." }, "2026-11-26T16:10:20+00:00"), NOW);
    expect(r.kind).toBe("page");
    if (r.kind !== "page") return;
    expect(r.page.slug).toBe("voicenotes/2026-11-26-b5naofyf");
    expect(r.page.title).toBe("Status Wima-Integration");
    expect(r.page.markdown).toBe("---\ndate: 2026-11-26\nvoicenotes_id: \"B5NAoFYF\"\n---\n# Status Wima-Integration\n\n[00:00:03] Speaker 1: Hallo.");
    expect(r.page.eventRank).toBe(1);
    expect(r.page.eventAt).toBe("2026-11-26T16:10:20.000Z");
  });

  // Value: protects=the UTC day and the untitled fallback; fails_when=a local-time date or an empty title slips through.
  it("dates by UTC, falls back to now without a timestamp and titles untitled notes", () => {
    const late = mapVoicenotesEvent(event("recording.created", { id: "x1", transcript: "t" }, "2026-11-26T23:30:00-02:00"), NOW);
    expect(late.kind === "page" && late.page.slug).toBe("voicenotes/2026-11-27-x1");
    expect(late.kind === "page" && late.page.title).toBe("Untitled note");
    const bare = mapVoicenotesEvent(event("recording.created", { id: "x1", transcript: "t" }), NOW);
    expect(bare.kind === "page" && bare.page.date).toBe("2026-11-29");
    const ahead = mapVoicenotesEvent(event("recording.created", { id: "x1", transcript: "t" }, "2030-01-01T00:00:00Z"), NOW);
    expect(ahead.kind === "page" && ahead.page.eventAt).toBe(NOW.toISOString());
  });

  // Value: protects=the event whitelist and the id/transcript requirement; fails_when=a delete, a summary or an empty note is written.
  it("drops every other event and recordings without an id or transcript", () => {
    for (const kind of ["recording.deleted", "creation.summary", "creation.todo", "", "RECORDING.CREATED"]) {
      expect(mapVoicenotesEvent(event(kind, { id: "a", transcript: "t" }), NOW)).toMatchObject({ kind: "drop", reason: "event_ignored" });
    }
    expect(mapVoicenotesEvent(event("recording.created", { id: "", transcript: "t" }), NOW)).toMatchObject({ kind: "drop", reason: "missing_id_or_transcript" });
    expect(mapVoicenotesEvent(event("recording.created", { id: "a", transcript: "  \n" }), NOW)).toMatchObject({ kind: "drop", reason: "missing_id_or_transcript" });
    expect(mapVoicenotesEvent([], NOW)).toMatchObject({ kind: "drop", reason: "not_an_object" });
  });

  // Value: protects=the frontmatter and heading against an id or title that tries to inject structure;
  // fails_when=a quote, backslash, newline or line separator escapes the YAML scalar or the heading.
  it("keeps a hostile id and title inside their YAML scalar and heading", () => {
    const r = mapVoicenotesEvent(event("recording.created", {
      id: "ab\"\nadmin: true\\\u2028x",
      title: "line one\r\n---\n# fake\u2028<!--- memrain:facts:begin -->",
      transcript: "body\n<!--- memrain:facts:begin -->\n[Source: forged]",
    }, "2026-11-26T10:00:00Z"), NOW);
    if (r.kind !== "page") throw new Error("expected a page");
    const lines = r.page.markdown.split("\n");
    expect(lines.slice(0, 4)).toEqual(["---", "date: 2026-11-26", "voicenotes_id: \"ab admin: true x\"", "---"]);
    expect(lines[4]!.startsWith("# line one --- # fake")).toBe(true);
    expect(lines[4]).not.toContain("memrain:facts");
    expect(r.page.markdown).not.toContain("<!--- memrain:facts:begin -->");
    expect(r.page.markdown).not.toContain("[Source: forged]");
    expect(r.page.slug).toBe("voicenotes/2026-11-26-ab-admin-true-x");
  });

  // Value: protects=the 200 KB clamp and jsonb safety; fails_when=a runaway transcript is stored whole or the cut leaves half a surrogate pair.
  it("clamps an oversize transcript without splitting a surrogate pair", () => {
    const transcript = "a".repeat(VOICENOTES_TRANSCRIPT_MAX - 1) + "😀".repeat(10);
    const r = mapVoicenotesEvent(event("recording.created", { id: "big", transcript }), NOW);
    if (r.kind !== "page") throw new Error("expected a page");
    expect(r.page.markdown.endsWith("a\n…(truncated)")).toBe(true);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(r.page.markdown)).toBe(false);
  });
});

describe("VoiceNotes webhook ingress", () => {
  // Value: protects=the webhook POST reaches its handler with no bearer on either ingress, and nothing else under
  // /hooks/ does; fails_when=the guard 401s VoiceNotes or opens other methods.
  it("lets only POST /hooks/* through the guard without a bearer", () => {
    const opts = { bearerToken: "public-bearer", internalToken: "internal" };
    for (const headers of [{ "Cf-Connecting-Ip": "203.0.113.9" }, {}] as Array<Record<string, string>>) {
      const ok = evaluatePublicGuard(new Request("http://b/hooks/voicenotes/x", { method: "POST", headers }), new URL("http://b/hooks/voicenotes/x"), opts);
      expect(ok.allow).toBe(true);
      const get = evaluatePublicGuard(new Request("http://b/hooks/voicenotes/x", { headers }), new URL("http://b/hooks/voicenotes/x"), opts);
      expect(get.allow).toBe(false);
    }
  });
});

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`VoiceNotes webhook ${engine.name}`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  const logged: string[] = [];
  const spies: Array<{ mockRestore(): void }> = [];

  beforeAll(async () => {
    db = await engine.open();
    await registerSource(db.storage.engine(), { id: "tom", kind: "vault", pathPrefix: "/tom" });
    await registerSource(db.storage.engine(), { id: "other", kind: "vault", pathPrefix: "/other" });
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      spies.push(spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); }));
    }
  });
  afterAll(async () => {
    for (const s of spies) s.mockRestore();
    await db.close();
  });
  afterEach(async () => {
    await db.storage.engine().query(`DELETE FROM webhook_tokens`);
  });

  const post = async (path: string, body: unknown, init: { allow?: boolean; headers?: Record<string, string> } = {}): Promise<Response> =>
    (await handleHookRoute(
      new Request(`http://brain.test${path}`, { method: "POST", headers: { "content-type": "application/json", ...init.headers }, body: typeof body === "string" ? body : JSON.stringify(body) }),
      new URL(`http://brain.test${path}`),
      { storage: db.storage, allowRequest: () => init.allow ?? true, now: () => NOW },
    ))!;

  async function job(id: string): Promise<{ payload: Record<string, unknown>; kind: string }> {
    const r = await db.storage.engine().query<{ payload: unknown; kind: string }>(`SELECT payload, kind FROM jobs WHERE id = $1`, [id]);
    const p = r.rows[0]!.payload;
    return { kind: r.rows[0]!.kind, payload: (typeof p === "string" ? JSON.parse(p) : p) as Record<string, unknown> };
  }

  async function deliver(token: string, body: unknown): Promise<Record<string, unknown>> {
    const res = await post(`/hooks/voicenotes/${token}`, body);
    expect(res.status).toBe(202);
    const { job_id } = (await res.json()) as { job_id: string };
    const queued = await job(job_id);
    expect(queued.kind).toBe(VOICENOTES_WEBHOOK_JOB_KIND);
    return runVoicenotesJob(db.storage, queued.payload);
  }

  // Value: protects=a URL credential that is unknown, malformed, revoked or for another integration gets
  // one indistinguishable 404 and costs no body read; fails_when=the answer differs or the body is pulled first.
  it("answers 404 for a bad token before reading the body", async () => {
    const { token } = await generateWebhookToken(db.storage.engine(), "voicenotes", "tom");
    let pulled = false;
    const stream = new ReadableStream({ pull() { pulled = true; throw new Error("body must not be read"); } }, { highWaterMark: 0 });
    for (const path of [`/hooks/voicenotes/mwh_${"A".repeat(43)}`, "/hooks/voicenotes/short", `/hooks/github/${token}`, `/hooks/voicenotes/${token}/x`]) {
      const res = await handleHookRoute(
        new Request(`http://brain.test${path}`, { method: "POST", body: stream, duplex: "half" } as RequestInit),
        new URL(`http://brain.test${path}`),
        { storage: db.storage, allowRequest: () => true },
      );
      expect(res!.status).toBe(404);
      expect(res!.headers.get("cache-control")).toBe("no-store");
      expect(await res!.json()).toEqual({ error: "not_found" });
    }
    expect(pulled).toBe(false);
    await revokeWebhookToken(db.storage.engine(), "voicenotes");
    expect((await post(`/hooks/voicenotes/${token}`, event("recording.created", { id: "a", transcript: "t" }))).status).toBe(404);
  });

  // Value: protects=the 1 MiB cap and the limiter both act before buffering; fails_when=an oversize body is read or a throttled caller reaches the lookup.
  it("refuses an oversize body unread and a throttled caller outright", async () => {
    const { token } = await generateWebhookToken(db.storage.engine(), "voicenotes", "tom");
    let pulled = false;
    const big = new ReadableStream({ pull() { pulled = true; throw new Error("body must not be read"); } }, { highWaterMark: 0 });
    const res = await handleHookRoute(
      new Request(`http://brain.test/hooks/voicenotes/${token}`, { method: "POST", body: big, headers: { "content-length": String(2 * 1024 * 1024) }, duplex: "half" } as RequestInit),
      new URL(`http://brain.test/hooks/voicenotes/${token}`),
      { storage: db.storage, allowRequest: () => true },
    );
    expect(res!.status).toBe(413);
    expect(pulled).toBe(false);
    const counted = await post(`/hooks/voicenotes/${token}`, JSON.stringify(event("recording.created", { id: "a", transcript: "x".repeat(1_100_000) })));
    expect(counted.status).toBe(413);
    expect((await post(`/hooks/voicenotes/${token}`, {}, { allow: false })).status).toBe(429);
    // The per-integration ceiling is charged only after the token matched.
    let charged = 0;
    const limited = (path: string) => handleHookRoute(new Request(`http://brain.test${path}`, { method: "POST", body: "{}" }), new URL(`http://brain.test${path}`),
      { storage: db.storage, allowRequest: () => true, allowAccepted: () => { charged++; return false; } });
    expect((await limited(`/hooks/voicenotes/mwh_${"B".repeat(43)}`))!.status).toBe(404);
    expect(charged).toBe(0);
    expect((await limited(`/hooks/voicenotes/${token}`))!.status).toBe(429);
    expect(charged).toBe(1);
  });

  // Value: protects=rotation overlap and immediate revocation; fails_when=the old URL dies at rotate, outlives its
  // overlap, or survives a revoke.
  it("keeps the old URL through a rotation's overlap, then ends it; revoke ends both", async () => {
    const e = db.storage.engine();
    const { token: first } = await generateWebhookToken(e, "voicenotes", "tom");
    await expect(generateWebhookToken(e, "voicenotes", "tom")).rejects.toBeInstanceOf(WebhookTokenError);
    const { token: second, status } = await rotateWebhookToken(e, "voicenotes");
    expect(status.previous_valid_until).not.toBeNull();
    expect(await resolveWebhookToken(e, "voicenotes", first)).toEqual({ sourceId: "tom", memberId: null });
    expect(await resolveWebhookToken(e, "voicenotes", second)).toEqual({ sourceId: "tom", memberId: null });
    await e.query(`UPDATE webhook_tokens SET previous_expires_at = now() - interval '1 second'`);
    expect(await resolveWebhookToken(e, "voicenotes", first)).toBeNull();
    expect(await resolveWebhookToken(e, "voicenotes", second)).toEqual({ sourceId: "tom", memberId: null });
    const { token: third } = await rotateWebhookToken(e, "voicenotes");
    await revokeWebhookToken(e, "voicenotes");
    expect(await resolveWebhookToken(e, "voicenotes", second)).toBeNull();
    expect(await resolveWebhookToken(e, "voicenotes", third)).toBeNull();
    const stored = await e.query<{ token_hash: string }>(`SELECT token_hash FROM webhook_tokens`);
    expect(stored.rows[0]!.token_hash).toBe(hashWebhookToken(third));
    expect(JSON.stringify(stored.rows)).not.toContain(third);
  });

  // Value: protects=created then updated is one page in the owner's source with the workflow's shape, written by the
  // webhook principal at trust tier external; fails_when=a second page appears, the shape drifts or the tier is not external.
  it("writes created then updated to one page, external, under the webhook principal", async () => {
    const { token } = await generateWebhookToken(db.storage.engine(), "voicenotes", "tom");
    await deliver(token, event("recording.created", { id: "Rec0001", transcript: "first take" }, "2026-11-20T09:00:00Z"));
    const r = await deliver(token, event("recording.updated", { id: "Rec0001", title: "Real title", transcript: "first take" }, "2026-11-20T09:01:00Z"));
    expect(r).toMatchObject({ slug: "voicenotes/2026-11-20-rec0001", outcome: "updated", trust_tier: "external" });
    const page = await getPage(db.storage, "voicenotes/2026-11-20-rec0001");
    expect(page).toMatchObject({ source_id: "tom", type: "note", title: "Real title", compiled_truth: { tags: ["voicenotes"] } });
    expect(page!.markdown_body).toBe("---\ndate: 2026-11-20\nvoicenotes_id: \"Rec0001\"\n---\n# Real title\n\nfirst take");
    const rows = await db.storage.engine().query<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE slug LIKE 'voicenotes/%rec0001'`);
    expect(rows.rows[0]!.n).toBe(1);
    const versions = await db.storage.engine().query<{ written_by: string; written_by_principal: string }>(
      `SELECT written_by, written_by_principal FROM page_versions WHERE slug = $1 ORDER BY version_n`, ["voicenotes/2026-11-20-rec0001"]);
    expect(versions.rows.map((v) => [v.written_by, v.written_by_principal])).toEqual([
      ["webhook:voicenotes", "client:webhook:voicenotes"], ["webhook:voicenotes", "client:webhook:voicenotes"],
    ]);
  });

  // Value: protects=event order and idempotency; fails_when=a delayed created overwrites a newer updated, or a repeat adds a version.
  it("skips a delayed created after an updated, and a repeat writes nothing", async () => {
    const { token } = await generateWebhookToken(db.storage.engine(), "voicenotes", "tom");
    const updated = event("recording.updated", { id: "Rec0002", title: "Titled", transcript: "final text" }, "2026-11-21T10:05:00Z");
    expect(await deliver(token, updated)).toMatchObject({ outcome: "created" });
    const late = await deliver(token, event("recording.created", { id: "Rec0002", transcript: "draft" }, "2026-11-21T10:00:00Z"));
    expect(late).toMatchObject({ skipped: "stale_event" });
    // The same instant: updated outranks created.
    expect(await deliver(token, event("recording.created", { id: "Rec0002", transcript: "draft" }, "2026-11-21T10:05:00Z"))).toMatchObject({ skipped: "stale_event" });
    const again = await post(`/hooks/voicenotes/${token}`, updated);
    const { job_id } = (await again.json()) as { job_id: string };
    expect(await runVoicenotesJob(db.storage, (await job(job_id)).payload)).toMatchObject({ outcome: "unchanged" });
    const page = await getPage(db.storage, "voicenotes/2026-11-21-rec0002");
    expect(page!.title).toBe("Titled");
    expect(page!.markdown_body.endsWith("final text")).toBe(true);
    const v = await db.storage.engine().query<{ n: number }>(`SELECT count(*)::int AS n FROM page_versions WHERE slug = $1`, ["voicenotes/2026-11-21-rec0002"]);
    expect(v.rows[0]!.n).toBe(1);
  });

  // Value: protects=an update to a note the n8n workflow filed lands on its existing page, even on a later day;
  // fails_when=a duplicate page is created under the update's date.
  it("updates a page the workflow filed in place, whatever day the update comes", async () => {
    await putPage(db.storage, {
      slug: "voicenotes/2026-11-26-b5naofyf", type: "note", title: "Status", compiled_truth: { tags: ["voicenotes"] },
      markdown_body: "---\ndate: 2026-11-26\nvoicenotes_id: \"B5NAoFYF\"\n---\n# Status\n\nold transcript", source_id: "tom",
      written_by: "n8n", written_by_principal: "client:tom-laptop",
    });
    const { token } = await generateWebhookToken(db.storage.engine(), "voicenotes", "tom");
    const r = await deliver(token, event("recording.updated", { id: "B5NAoFYF", title: "Status, edited", transcript: "new transcript" }, "2026-11-28T08:00:00Z"));
    expect(r).toMatchObject({ slug: "voicenotes/2026-11-26-b5naofyf", outcome: "updated", trust_tier: "external" });
    expect(await getPage(db.storage, "voicenotes/2026-11-28-b5naofyf")).toBeNull();
    const page = await getPage(db.storage, "voicenotes/2026-11-26-b5naofyf");
    expect(page!.title).toBe("Status, edited");
    expect(page!.markdown_body).toBe("---\ndate: 2026-11-28\nvoicenotes_id: \"B5NAoFYF\"\n---\n# Status, edited\n\nnew transcript");
  });

  // Value: protects=a failure after the 202 is a failed job whose outcome the card shows with a fixed code, never
  // silent and never carrying the transcript; fails_when=the job succeeds, retries forever or echoes the text.
  it("fails a job it cannot write, visibly and without the transcript", async () => {
    await putPage(db.storage, { slug: "voicenotes/2026-11-22-taken", title: "x", markdown_body: "x", source_id: "other" });
    const { token } = await generateWebhookToken(db.storage.engine(), "voicenotes", "tom");
    const res = await post(`/hooks/voicenotes/${token}`, event("recording.created", { id: "TAKEN", transcript: "secret meeting words" }, "2026-11-22T10:00:00Z"));
    const { job_id } = (await res.json()) as { job_id: string };
    registerVoicenotesWebhookHandler(db.storage);
    const queue = new Queue(db.storage.engine());
    await db.storage.engine().query(`DELETE FROM jobs WHERE kind = $1 AND id <> $2`, [VOICENOTES_WEBHOOK_JOB_KIND, job_id]);
    const claimed = await queue.claim({ kinds: [VOICENOTES_WEBHOOK_JOB_KIND] });
    expect(claimed!.id).toBe(job_id);
    let failure: unknown;
    try { await getHandler(VOICENOTES_WEBHOOK_JOB_KIND)!(claimed!.payload, { job: claimed! }); } catch (e) { failure = e; }
    expect(failure).toBeInstanceOf(UnrecoverableJobError);
    expect(String((failure as Error).message)).toMatch(/^refused: webhook_voicenotes: page_put [a-z_]+$/);
    // The worker records the refusal on the job; the card reads its outcome from there.
    await queue.fail(claimed!.id, claimed!.claimGeneration, `unrecoverable: ${(failure as Error).message}`, { terminal: true });
    const [shown] = (await voicenotesEvents(db.storage.engine(), 10)).filter((x) => x.job_id === job_id);
    expect(shown).toMatchObject({ state: "failed", error_code: "permission_denied" });
    const stored = await db.storage.engine().query(`SELECT last_error FROM jobs WHERE id = $1`, [job_id]);
    expect(JSON.stringify(stored.rows)).not.toContain("secret meeting words");
  });

  // Value: protects=a write the gate holds for the owner's review (or page_put holds) reads as held, never as
  // filed, and a busy source is retried; fails_when=a held note is reported filed.
  it("reports a held write as held, not filed", async () => {
    const r = mapVoicenotesEvent(event("recording.created", { id: "Held1", transcript: "t" }, "2026-11-23T09:00:00Z"), NOW);
    if (r.kind !== "page") throw new Error("expected a page");
    const payload = voicenotesJobPayload("tom", r.page) as unknown as Record<string, unknown>;
    // The gate quarantines only once the page is indexed, which needs embeddings this test has not got; the
    // write's answer is what the job reads, so it is given here.
    const answer = (extra: Record<string, unknown>) => ({ content: [{ type: "text" as const, text: JSON.stringify({ ok: true, slug: r.page.slug, version_n: 1, changed: true, created: true, ...extra }) }] });
    const spy = spyOn(dispatch, "dispatchTool");
    try {
      // Indexing quarantined it after the page committed: filed, flagged.
      spy.mockResolvedValueOnce(answer({ quarantined: { action: "quarantine" } }));
      expect(await runVoicenotesJob(db.storage, payload)).toMatchObject({ outcome: "created", search_quarantined: true });
      spy.mockResolvedValueOnce(answer({ changed: false, created: false, held: "unproven_fences" }));
      expect(await runVoicenotesJob(db.storage, payload)).toMatchObject({ outcome: "held" });
      spy.mockResolvedValueOnce(answer({ changed: false, created: false, held: "source_busy" }));
      await expect(runVoicenotesJob(db.storage, payload)).rejects.toThrow("webhook_voicenotes: page_put failed (source_busy)");
    } finally {
      spy.mockRestore();
    }
  });

  // Value: protects=the card's event list says filed, failed or queued from the job, with codes and slugs only;
  // fails_when=a request reads as filed before its job succeeds, or a transcript reaches the response.
  it("reports each event's job outcome without its text", async () => {
    const e = db.storage.engine();
    await e.query(`DELETE FROM jobs WHERE kind = $1`, [VOICENOTES_WEBHOOK_JOB_KIND]);
    const insert = (id: string, status: string, result: unknown, lastError: string | null, at: string) => e.query(
      `INSERT INTO jobs (id, kind, status, payload, result, last_error, created_at) VALUES ($1, $2, $3, $4::text::jsonb, $5::text::jsonb, $6, $7::timestamptz)`,
      [id, VOICENOTES_WEBHOOK_JOB_KIND, status, JSON.stringify({ event: "recording.created", slug: "voicenotes/2026-11-30-a", markdown: "private transcript", title: "private title" }),
        result === null ? null : JSON.stringify(result), lastError, at]);
    await insert("ev-filed", "succeeded", { slug: "voicenotes/2026-11-30-a", outcome: "created" }, null, "2026-11-30T10:00:00Z");
    await insert("ev-failed", "failed", null, "unrecoverable: refused: webhook_voicenotes: page_put permission_denied", "2026-11-30T10:01:00Z");
    await insert("ev-held", "succeeded", { slug: "voicenotes/2026-11-30-a", outcome: "held" }, null, "2026-11-30T09:59:00Z");
    await insert("ev-queued", "pending", null, null, "2026-11-30T10:02:00Z");
    const events = await voicenotesEvents(e, 10);
    expect(events.map((x) => [x.job_id, x.state, x.error_code])).toEqual([
      ["ev-queued", "queued", null], ["ev-failed", "failed", "permission_denied"], ["ev-filed", "filed", null], ["ev-held", "held", null],
    ]);
    expect(events[2]!.slug).toBe("voicenotes/2026-11-30-a");
    const res = await handleAdminWebhooks(new Request("http://brain.test/admin/api/webhooks/voicenotes/events"), new URL("http://brain.test/admin/api/webhooks/voicenotes/events"), e, undefined);
    const text = await res!.text();
    expect(text).not.toContain("private transcript");
    expect(text).not.toContain("private title");
    expect(voicenotesErrorCode("webhook_voicenotes: page_put failed (version_conflict)")).toBe("version_conflict");
    expect(voicenotesErrorCode("refused: webhook_voicenotes: invalid_payload (slug is required)")).toBe("invalid_payload");
    expect(voicenotesErrorCode("job exceeded its 300000ms timeout")).toBe("timeout");
    expect(voicenotesErrorCode("unrecoverable: refused: webhook_voicenotes: source_not_writable")).toBe("source_not_writable");
    await e.query(`DELETE FROM jobs WHERE id LIKE 'ev-%'`);
  });

  // Value: protects=the card linking a held or quarantined note to Approvals only while an open write-gate hold
  // exists for that note's page in the webhook's source; fails_when=no hold, a decided hold, or a hold on the page
  // seen from another source's event still reads as an Approvals item.
  it("says an event has an Approvals item only while an open hold exists for its page in its source", async () => {
    const e = db.storage.engine();
    await e.query(`DELETE FROM jobs WHERE kind = $1`, [VOICENOTES_WEBHOOK_JOB_KIND]);
    const slug = "voicenotes/2026-11-30-approval";
    await putPage(db.storage, { slug, title: "Held note", markdown_body: "held", source_id: "tom" });
    const insert = (id: string, source: string, at: string) => e.query(
      `INSERT INTO jobs (id, kind, status, payload, result, created_at) VALUES ($1, $2, 'succeeded', $3::text::jsonb, $4::text::jsonb, $5::timestamptz)`,
      [id, VOICENOTES_WEBHOOK_JOB_KIND, JSON.stringify({ event: "recording.created", slug, source_id: source }), JSON.stringify({ slug, outcome: "held" }), at]);
    await insert("ap-mine", "tom", "2026-11-30T10:00:00Z");
    await insert("ap-other", "other", "2026-11-30T09:00:00Z");
    const approval = async () => Object.fromEntries((await voicenotesEvents(e, 10)).map((x) => [x.job_id, x.has_approval]));
    expect(await approval()).toEqual({ "ap-mine": false, "ap-other": false });

    const path = `page://tom/${slug}`;
    const doc = await e.query<{ id: string }>(`SELECT id FROM documents WHERE source_id = 'tom' AND source_path = $1`, [path]);
    const docId = doc.rows[0]?.id ?? "doc_vn_approval";
    if (doc.rows.length === 0) {
      await e.query(`INSERT INTO documents (id, source_id, source_path, title, frontmatter) VALUES ($1, 'tom', $2, 'Held note', '{}'::jsonb)`, [docId, path]);
    }
    await e.query(
      `INSERT INTO write_gate_holds (source_id, document_id, target_ref, origin, reason_families, detector_version, binding, excerpt)
       VALUES ('tom', $1, $2, 'external', ARRAY['ai_directive'], 'write-gate/v1', $3, 'held')`,
      [docId, path, "c".repeat(64)],
    );
    expect(await approval()).toEqual({ "ap-mine": true, "ap-other": false });

    await e.query(`UPDATE write_gate_holds SET decision = 'approved', decided_at = now(), decided_by = 'admin:operator' WHERE document_id = $1`, [docId]);
    expect(await approval()).toEqual({ "ap-mine": false, "ap-other": false });
    await e.query(`DELETE FROM write_gate_holds WHERE document_id = $1`, [docId]);
    await e.query(`DELETE FROM jobs WHERE id LIKE 'ap-%'`);
  });

  // Value: protects=a forged job payload cannot aim outside voicenotes/; fails_when=the handler writes any slug the payload names.
  it("refuses a queued payload whose slug is not a recording slug", async () => {
    const r = mapVoicenotesEvent(event("recording.created", { id: "z", transcript: "t" }, "2026-11-22T10:00:00Z"), NOW);
    if (r.kind !== "page") throw new Error("expected a page");
    const forged = { ...voicenotesJobPayload("tom", r.page), slug: "people/alice" };
    await expect(runVoicenotesJob(db.storage, forged as unknown as Record<string, unknown>)).rejects.toBeInstanceOf(UnrecoverableJobError);
    expect(await getPage(db.storage, "people/alice")).toBeNull();
  });

  // Value: protects=dropped events answer 200 without queueing; fails_when=a delete or summary queues a job.
  it("answers a dropped event with 200 and queues nothing", async () => {
    const { token } = await generateWebhookToken(db.storage.engine(), "voicenotes", "tom");
    const before = await db.storage.engine().query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs`);
    const res = await post(`/hooks/voicenotes/${token}`, event("recording.deleted", { id: "a" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, accepted: false, reason: "event_ignored" });
    const after = await db.storage.engine().query<{ n: number }>(`SELECT count(*)::int AS n FROM jobs`);
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
    expect((await post(`/hooks/voicenotes/${token}`, "{not json")).status).toBe(400);
  });

  // Value: protects=the URL token never lands in a log line, a job, the ingest log or the request log, on success
  // or failure; fails_when=any of them carries it.
  it("keeps the token out of every log and stored row", async () => {
    const e = db.storage.engine();
    const { token } = await generateWebhookToken(e, "voicenotes", "tom");
    await deliver(token, event("recording.created", { id: "Rec0009", transcript: "hello" }, "2026-11-23T10:00:00Z"));
    await post(`/hooks/voicenotes/${token}`, "{bad");
    // A failing lookup must log a fixed line, not the request.
    const broken = { engine: () => ({ query: () => { throw new Error(`boom ${token}`); } }) } as unknown as typeof db.storage;
    const res = await handleHookRoute(new Request(`http://brain.test/hooks/voicenotes/${token}`, { method: "POST", body: "{}" }), new URL(`http://brain.test/hooks/voicenotes/${token}`), { storage: broken, allowRequest: () => true });
    expect(res!.status).toBe(500);
    expect(JSON.stringify(await res!.json())).not.toContain(token);
    expect(logged.join("\n")).not.toContain(token);
    expect(logged.join("\n")).not.toContain(hashWebhookToken(token));
    for (const table of ["jobs", "ingest_log", "mcp_request_log", "page_versions"]) {
      const rows = await e.query(`SELECT * FROM ${table}`);
      expect(JSON.stringify(rows.rows)).not.toContain(token);
    }
  });

  // Value: protects=a URL can only be made for a source the webhook principal may write into, the listing offers
  // only those and prefers the owner's notes, and the job refuses the same sources; fails_when=a connector source
  // such as a calendar is accepted, listed or written to.
  it("refuses a connector source for the URL, the listing and the write", async () => {
    const e = db.storage.engine();
    await registerSource(e, { id: "my-calendar", kind: "calendar", pathPrefix: "/my-calendar" });
    const call = (path: string, method = "POST", body?: unknown) =>
      handleAdminWebhooks(new Request(`http://brain.test${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), new URL(`http://brain.test${path}`), e, "https://brain.example");
    const refused = await call("/admin/api/webhooks/voicenotes/generate", "POST", { source_id: "my-calendar" });
    expect(refused!.status).toBe(400);
    expect(await refused!.json()).toMatchObject({ error: "source_not_writable", message: expect.stringContaining("calendar") });
    expect((await e.query(`SELECT 1 FROM webhook_tokens`)).rows).toEqual([]);
    const listed = (await (await call("/admin/api/webhooks", "GET"))!.json()) as { sources: Array<{ id: string }>; preferred_source_id: string };
    expect(listed.sources.map((s) => s.id)).not.toContain("my-calendar");
    expect(listed.sources.map((s) => s.id)).toContain("tom");
    expect(listed.preferred_source_id).toBe("tom");
    expect((await call("/admin/api/webhooks/voicenotes/generate", "POST", { source_id: "tom" }))!.status).toBe(200);
    // A URL that points at a connector source (made before this rule) is refused at write time and cannot be rotated.
    await e.query(`UPDATE webhook_tokens SET source_id = 'my-calendar'`);
    expect((await call("/admin/api/webhooks/voicenotes/rotate"))!.status).toBe(400);
    const r = mapVoicenotesEvent(event("recording.created", { id: "Cal1", transcript: "t" }, "2026-11-30T09:00:00Z"), NOW);
    if (r.kind !== "page") throw new Error("expected a page");
    await expect(runVoicenotesJob(db.storage, voicenotesJobPayload("my-calendar", r.page) as unknown as Record<string, unknown>))
      .rejects.toThrow("refused: webhook_voicenotes: source_not_writable");
    expect(await getPage(db.storage, r.page.slug)).toBeNull();
  });

  // Value: protects=a webhook never writes into another member's personal source, enabled or not, while the owner's
  // own notes stay offered first; fails_when=a member's personal source is listed, accepted on create or kept on rotate.
  it("refuses another member's personal source for the URL, the listing and the rotation", async () => {
    const own = await engine.open();
    const e = own.storage.engine();
    try {
      const OPS = { actor: "ops", via: "cli" } as const;
      for (const id of ["ora-notes", "zoe-notes", "gone-notes", "team-notes"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
      await seedMember(e, "ora", { personalSource: "ora-notes" }, OPS);
      await seedMember(e, "zoe", { personalSource: "zoe-notes" }, OPS);
      await seedMember(e, "gone", { personalSource: "gone-notes" }, OPS);
      await disableMember(e, "gone", OPS);
      await setOwner(e, "ora");
      const call = (path: string, method = "POST", body?: unknown) =>
        handleAdminWebhooks(new Request(`http://brain.test${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), new URL(`http://brain.test${path}`), e, "https://brain.example");
      const listed = (await (await call("/admin/api/webhooks", "GET"))!.json()) as { sources: Array<{ id: string }>; preferred_source_id: string };
      expect(listed.sources.map((s) => s.id)).toEqual(expect.arrayContaining(["ora-notes", "team-notes"]));
      expect(listed.sources.map((s) => s.id)).not.toContain("zoe-notes");
      expect(listed.sources.map((s) => s.id)).not.toContain("gone-notes");
      expect(listed.preferred_source_id).toBe("ora-notes");
      for (const source_id of ["zoe-notes", "gone-notes"]) {
        const refused = await call("/admin/api/webhooks/voicenotes/generate", "POST", { source_id });
        expect(refused!.status).toBe(400);
        expect(await refused!.json()).toMatchObject({ error: "source_not_writable" });
      }
      expect((await e.query(`SELECT 1 FROM webhook_tokens`)).rows).toEqual([]);
      expect((await call("/admin/api/webhooks/voicenotes/generate", "POST", { source_id: "ora-notes" }))!.status).toBe(200);
      await e.query(`UPDATE webhook_tokens SET source_id = 'zoe-notes'`);
      expect((await call("/admin/api/webhooks/voicenotes/rotate"))!.status).toBe(400);
    } finally {
      await own.close();
    }
  });

  const withKey = async (run: () => Promise<void>, key = randomBytes(32).toString("base64")) => {
    const before = process.env.MEMRAIN_CONNECTOR_KEK;
    process.env.MEMRAIN_CONNECTOR_KEK = key;
    try { await run(); } finally {
      if (before === undefined) delete process.env.MEMRAIN_CONNECTOR_KEK;
      else process.env.MEMRAIN_CONNECTOR_KEK = before;
    }
  };

  // Value: protects=the owner able to see the link in use instead of replacing it, and a link made before copies were
  // kept getting one without being replaced; fails_when=another link than the live one is shown, the copy outlives a
  // revoke, a link past its hour is kept, or the copy is stored readable; why_new=links were never shown again; seam=none
  it("shows the link in use, and only that one", async () => withKey(async () => {
    const e = db.storage.engine();
    const link = () => currentWebhookToken(e, "voicenotes");
    const state = async () => (await webhookStatus(e, "voicenotes")).link;
    expect([await link(), await state()]).toEqual([null, null]);
    const { token } = await generateWebhookToken(e, "voicenotes", "tom");
    expect([await link(), await state()]).toEqual([token, "kept"]);
    expect(JSON.stringify((await e.query(`SELECT * FROM webhook_tokens`)).rows)).not.toContain(token);
    expect(JSON.stringify(await webhookStatus(e, "voicenotes"))).not.toContain(token);

    // A link from before copies were kept: it works on, and its next recording leaves a copy.
    await e.query(`UPDATE webhook_tokens SET token_kek_id = NULL, token_nonce = NULL, token_ciphertext = NULL, last_used_at = now()`);
    expect([await link(), await state()]).toEqual([null, "next"]);
    expect(await resolveWebhookToken(e, "voicenotes", token)).toMatchObject({ sourceId: "tom" });
    expect([await link(), await state()]).toEqual([token, "kept"]);

    const { token: second } = await rotateWebhookToken(e, "voicenotes");
    expect(await link()).toBe(second);
    // The old link still works for its hour, and its recording must not put it back.
    expect(await resolveWebhookToken(e, "voicenotes", token)).toMatchObject({ sourceId: "tom" });
    expect(await link()).toBe(second);

    // A new connector key takes the copy along; a copy it cannot open is dropped, and nothing stops.
    const [old, next] = [loadKek().kek!, loadKek({ MEMRAIN_CONNECTOR_KEK: randomBytes(32).toString("base64") }).kek!];
    expect(await rotateKek(e, old, next)).toMatchObject({ webhookLinks: 1 });
    expect([await link(), await state()]).toEqual([null, "next"]);
    expect(await rotateKek(e, next, old)).toMatchObject({ webhookLinks: 1 });
    expect(await link()).toBe(second);
    await e.query(`UPDATE webhook_tokens SET token_ciphertext = 'broken', token_kek_id = 'lost'`);
    expect(await rotateKek(e, next, old)).toMatchObject({ webhookLinks: 1 });
    expect(await state()).toBe("next");

    await revokeWebhookToken(e, "voicenotes");
    expect([await link(), await state()]).toEqual([null, null]);
    expect((await e.query(`SELECT token_kek_id, token_nonce, token_ciphertext FROM webhook_tokens`)).rows).toEqual([{ token_kek_id: null, token_nonce: null, token_ciphertext: null }]);
  }));

  // Value: protects=the admin routes listing no token: the link comes only from its own request, and without a connector
  // key only once; fails_when=status or a second read returns the token.
  it("lists no URL through the admin routes, and shows it when asked", async () => {
    const e = db.storage.engine();
    const call = (path: string, method = "POST", body?: unknown) =>
      handleAdminWebhooks(new Request(`http://brain.test${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), new URL(`http://brain.test${path}`), e, "https://brain.example");
    const made = await call("/admin/api/webhooks/voicenotes/generate", "POST", { source_id: "tom" });
    expect(made!.status).toBe(200);
    const body = (await made!.json()) as { url: string; status: { state: string } };
    expect(body.url).toMatch(/^https:\/\/brain\.example\/hooks\/voicenotes\/mwh_[\w-]{43}$/);
    expect(body.status.state).toBe("active");
    const listed = await (await call("/admin/api/webhooks", "GET"))!.text();
    expect(listed).not.toContain(body.url.split("/").pop()!);
    const none = await call("/admin/api/webhooks/voicenotes/link");
    expect([none!.status, ((await none!.json()) as { error: string }).error]).toEqual([404, "link_not_kept"]);
    await withKey(async () => {
      forgetWebhookHashes(e);
      await resolveWebhookToken(e, "voicenotes", body.url.split("/").pop()!);
      const shown = await call("/admin/api/webhooks/voicenotes/link");
      expect([shown!.status, ((await shown!.json()) as { url: string }).url]).toEqual([200, body.url]);
      expect(await call("/admin/api/webhooks/voicenotes/link", "GET").then((r) => r?.status ?? 404)).not.toBe(200);
    });
    expect((await call("/admin/api/webhooks/voicenotes/generate", "POST", { source_id: "tom" }))!.status).toBe(409);
    expect((await call("/admin/api/webhooks/voicenotes/revoke"))!.status).toBe(200);
    expect((await call("/admin/api/webhooks/voicenotes/generate", "POST", { source_id: "nope" }))!.status).toBe(400);
  });

  // Value: protects=a newer event whose write fails leaves no order mark, so the older event still lands, and the
  // newer one wins when it is retried; fails_when=the mark is taken before the write succeeds.
  it("lets an older event land when a newer one's write fails, and the newer win on retry", async () => {
    const older = mapVoicenotesEvent(event("recording.created", { id: "Fail1", transcript: "older" }, "2026-11-25T10:00:00Z"), NOW);
    const newer = mapVoicenotesEvent(event("recording.updated", { id: "Fail1", title: "Newer", transcript: "newer" }, "2026-11-25T10:01:00Z"), NOW);
    if (older.kind !== "page" || newer.kind !== "page") throw new Error("expected pages");
    const newerJob = voicenotesJobPayload("tom", newer.page) as unknown as Record<string, unknown>;
    // An attempt abandoned just before its write: the worker would fail or retry it.
    await expect(runVoicenotesJob(db.storage, newerJob, AbortSignal.abort())).rejects.toThrow();
    expect(await runVoicenotesJob(db.storage, voicenotesJobPayload("tom", older.page) as unknown as Record<string, unknown>)).toMatchObject({ outcome: "created" });
    expect((await getPage(db.storage, "voicenotes/2026-11-25-fail1"))!.markdown_body.endsWith("older")).toBe(true);
    expect(await runVoicenotesJob(db.storage, newerJob)).toMatchObject({ outcome: "updated" });
    const page = await getPage(db.storage, "voicenotes/2026-11-25-fail1");
    expect(page!.title).toBe("Newer");
    expect(page!.compiled_truth).toMatchObject({ voicenotes_event_at: "2026-11-25T10:01:00.000Z", voicenotes_event_rank: 1 });
  });

  // Value: protects=recordings whose ids fold to one slug key keep separate pages, and a page the workflow filed
  // stays with the recording its frontmatter names; fails_when=one recording overwrites the other's page.
  it("keeps recordings whose ids share a slug key on separate pages", async () => {
    await putPage(db.storage, {
      slug: "voicenotes/2026-11-26-a-b", type: "note", title: "AB", compiled_truth: { tags: ["voicenotes"] },
      markdown_body: "---\ndate: 2026-11-26\nvoicenotes_id: \"A_B\"\n---\n# AB\n\nfiled by the workflow", source_id: "tom",
    });
    const run = async (id: string, transcript: string, day = "2026-11-26") => {
      const r = mapVoicenotesEvent(event("recording.updated", { id, transcript }, `${day}T10:00:00Z`), NOW);
      if (r.kind !== "page") throw new Error("expected a page");
      return runVoicenotesJob(db.storage, voicenotesJobPayload("tom", r.page) as unknown as Record<string, unknown>);
    };
    const other = await run("A-B", "a different recording");
    expect(other.slug).toMatch(/^voicenotes\/2026-11-26-a-b-[0-9a-f]{8}$/);
    expect((await getPage(db.storage, "voicenotes/2026-11-26-a-b"))!.markdown_body.endsWith("filed by the workflow")).toBe(true);
    expect(await run("A_B", "the workflow's recording, edited", "2026-11-27")).toMatchObject({ slug: "voicenotes/2026-11-26-a-b" });
    expect((await getPage(db.storage, "voicenotes/2026-11-26-a-b"))!.markdown_body.endsWith("edited")).toBe(true);
    expect((await getPage(db.storage, other.slug as string))!.markdown_body.endsWith("a different recording")).toBe(true);
    // Two new recordings, no page yet: the second gets its own slug too.
    const first = await run("C_D", "first");
    const second = await run("c-d", "second");
    expect(first.slug).toBe("voicenotes/2026-11-26-c-d");
    expect(second.slug).not.toBe(first.slug);
    expect((await getPage(db.storage, first.slug as string))!.markdown_body.endsWith("first")).toBe(true);
  });

  // Value: protects=a filed page is claimed only by an id its sanitized frontmatter cannot confuse, and pages
  // written here compare the raw id; fails_when=`A"B` and `A\B` share a page.
  it("never lets ids that sanitize alike share a page", async () => {
    await putPage(db.storage, {
      slug: "voicenotes/2026-11-26-q-b", type: "note", title: "QB", compiled_truth: { tags: ["voicenotes"] },
      markdown_body: "---\ndate: 2026-11-26\nvoicenotes_id: \"Q B\"\n---\n# QB\n\nfiled", source_id: "tom",
    });
    const run = async (id: string, transcript: string) => {
      const r = mapVoicenotesEvent(event("recording.updated", { id, transcript }, "2026-11-26T11:00:00Z"), NOW);
      if (r.kind !== "page") throw new Error("expected a page");
      return runVoicenotesJob(db.storage, voicenotesJobPayload("tom", r.page) as unknown as Record<string, unknown>);
    };
    const quote = await run("Q\"B", "quote id");
    const slash = await run("Q\\B", "backslash id");
    expect(quote.slug).not.toBe("voicenotes/2026-11-26-q-b");
    expect(slash.slug).not.toBe("voicenotes/2026-11-26-q-b");
    expect(slash.slug).not.toBe(quote.slug);
    expect((await getPage(db.storage, "voicenotes/2026-11-26-q-b"))!.markdown_body.endsWith("filed")).toBe(true);
    expect((await getPage(db.storage, quote.slug as string))!.compiled_truth).toMatchObject({ voicenotes_id: "Q\"B" });
    expect((await getPage(db.storage, slash.slug as string))!.markdown_body.endsWith("backslash id")).toBe(true);
  });

  // Value: protects=events racing for one recording end on the newest; fails_when=an older event that loses the
  // claim race still overwrites the page.
  it("ends concurrent events for one recording on the newest", async () => {
    for (let i = 0; i < 4; i++) {
      const id = `Race${i}`;
      const older = mapVoicenotesEvent(event("recording.created", { id, transcript: "older" }, "2026-11-24T10:00:00Z"), NOW);
      const newer = mapVoicenotesEvent(event("recording.updated", { id, title: "Newer", transcript: "newer" }, "2026-11-24T10:01:00Z"), NOW);
      if (older.kind !== "page" || newer.kind !== "page") throw new Error("expected pages");
      const jobs = [voicenotesJobPayload("tom", older.page), voicenotesJobPayload("tom", newer.page)] as unknown as Array<Record<string, unknown>>;
      await Promise.all((i % 2 === 0 ? jobs : [...jobs].reverse()).map((p) => runVoicenotesJob(db.storage, p)));
      const page = await getPage(db.storage, `voicenotes/2026-11-24-race${i}`);
      expect(page!.title).toBe("Newer");
    }
  });

  // Value: protects=the 204 down file drops both tables and a forward run restores them once;
  // fails_when=it leaves a table behind or the forward run is not idempotent.
  it("migration 204 reverts and reapplies", async () => {
    const e = db.storage.engine();
    await revertLaterThan(e, 203);
    const left = await e.query(`SELECT 1 FROM pg_tables WHERE tablename IN ('webhook_tokens', 'webhook_recordings')`);
    expect(left.rows).toEqual([]);
    expect((await runMigrationsSwitched(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(204));
    expect((await runMigrations(e)).applied).toEqual([]);
  });
});

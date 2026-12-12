/**
 * Each person's own VoiceNotes URL (member-parity plan §2.3; invariants I10
 * and I14): a member's URL, kept from a team database, writes only into her
 * personal source, as her, and is dead while she is disabled. The owner's URL stays as
 * it was, the admin cannot aim it at anyone else's source, and he sees
 * members' URLs only by name and state unless he reads members' data.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { disableMember, type MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { getPage } from "../src/core/pages.ts";
import { callerMemberId } from "../src/core/member-write-guard.ts";
import { mapVoicenotesEvent } from "../src/core/webhooks/voicenotes-map.ts";
import { forgetWebhookHashes, generateWebhookToken, resolveWebhookToken, WebhookTokenError } from "../src/core/webhooks/tokens.ts";
import { runVoicenotesJob, voicenotesJobPayload } from "../src/core/webhooks/voicenotes-job.ts";
import * as dispatch from "../src/mcp/dispatch.ts";
import { handleHookRoute } from "../src/http/hooks.ts";
import { handleAdminWebhooks, voicenotesEvents } from "../src/http/admin-webhooks.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { hookRouteLimits } from "../src/http/server.ts";
import { countQueries } from "./helpers/query-count.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { seedEnable, seedMember } from "./helpers/member-seed.ts";

const OPS: MemberActor = { actor: "ops", via: "cli" };
const ORIGIN = "https://brain.example.test";
const NOW = new Date("2026-12-03T12:00:00Z");

const event = (id: string, transcript = "a recorded thought", at = "2026-12-02T09:00:00Z") =>
  ({ event: "recording.created", data: { id, transcript }, timestamp: at });

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`member VoiceNotes URLs (${engine.name})`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  let e: Engine;

  beforeAll(async () => {
    db = await engine.open();
    e = db.storage.engine();
    await registerSource(e, { id: "team-notes", kind: "vault", pathPrefix: "/team-notes" });
    for (const id of ["owner", "alice", "bob"]) {
      await registerSource(e, { id: `person-${id}`, kind: "other", pathPrefix: `/person-${id}` });
      await seedMember(e, id, { personalSource: `person-${id}` }, OPS);
    }
    await setOwner(e, "owner");
  });
  afterAll(async () => {
    await db.close();
  });

  const admin = async (path: string, method = "GET", body?: unknown) => {
    const r = new Request(`${ORIGIN}/admin/api/webhooks${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const res = await handleAdminWebhooks(r, new URL(r.url), e, ORIGIN);
    return res === null ? { status: 404, body: { error: "not_handled" } as Record<string, unknown> } : { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  /** A member's own URL into her personal source, as the team product made it. */
  const memberUrl = async (id: string) => (await generateWebhookToken(e, "voicenotes", `person-${id}`, id)).token;
  /** Enable a member again past the one-member cap, dropping the cached URL hashes as enableMember does. */
  const reenable = async (id: string) => {
    await seedEnable(e, id);
    forgetWebhookHashes(e);
  };
  const charged: string[] = [];
  const hook = async (token: string, body: unknown, allow = true) => {
    const path = `/hooks/voicenotes/${token}`;
    const res = await handleHookRoute(
      new Request(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      new URL(`${ORIGIN}${path}`),
      { storage: db.storage, allowRequest: () => true, allowAccepted: (key: string) => { charged.push(key); return allow; }, now: () => NOW },
    );
    return { status: res!.status, body: (await res!.json()) as Record<string, unknown> };
  };
  const jobPayload = async (id: unknown) => {
    const p = (await e.query<{ payload: unknown }>(`SELECT payload FROM jobs WHERE id = $1`, [id])).rows[0]!.payload;
    return (typeof p === "string" ? JSON.parse(p) : p) as Record<string, unknown>;
  };
  const tokens = async () => (await e.query<{ owner_key: string; member_id: string | null; source_id: string; revoked: boolean }>(
    `SELECT owner_key, member_id, source_id, revoked_at IS NOT NULL AS revoked FROM webhook_tokens ORDER BY owner_key`)).rows;
  const reset = async () => {
    await e.query(`DELETE FROM webhook_tokens`);
    await e.query(`DELETE FROM config WHERE key = 'webhooks.member_voicenotes'`);
    charged.length = 0;
  };

  // Value: protects=I10, a member's URL writing only into her own personal source, as her, under a spend client of her
  // own, whatever source the request names; fails_when=the body's source is used, the page lands anywhere else, the write
  // runs as the owner or the webhook client, or her spend books to the owner's webhook client.
  it("a member's URL writes only into her personal source, as her", async () => {
    await reset();
    await expect(generateWebhookToken(e, "voicenotes", "team-notes", "alice")).rejects.toBeInstanceOf(WebhookTokenError);
    const made = await generateWebhookToken(e, "voicenotes", "person-alice", "alice");
    expect(made.status).toMatchObject({ state: "active", source_id: "person-alice" });
    const token = made.token;
    expect(await tokens()).toEqual([{ owner_key: "member:alice", member_id: "alice", source_id: "person-alice", revoked: false }]);
    expect(await resolveWebhookToken(e, "voicenotes", token)).toEqual({ sourceId: "person-alice", memberId: "alice" });

    const accepted = await hook(token, event("AliceRec1"));
    expect(accepted.status).toBe(202);
    const payload = await jobPayload(accepted.body.job_id);
    expect(payload).toMatchObject({ source_id: "person-alice", member_id: "alice" });

    const seen: Array<{ clientId: string | undefined; memberId: string | undefined; principal: string | undefined; caller: string | undefined }> = [];
    const original = dispatch.dispatchTool;
    const spy = spyOn(dispatch, "dispatchTool").mockImplementation(async (storage, req, opts) => {
      seen.push({ clientId: opts?.authInfo?.clientId, memberId: opts?.authInfo?.memberId, principal: opts?.memberPrincipal, caller: callerMemberId() });
      return original(storage, req, opts);
    });
    try {
      expect(await runVoicenotesJob(db.storage, payload)).toMatchObject({ slug: "voicenotes/m-alice/2026-12-02-alicerec1", outcome: "created" });
    } finally { spy.mockRestore(); }
    expect(seen).toEqual([{ clientId: "webhook:voicenotes:member:alice", memberId: "alice", principal: "member:alice", caller: "alice" }]);
    expect(await getPage(db.storage, "voicenotes/m-alice/2026-12-02-alicerec1")).toMatchObject({ source_id: "person-alice" });
    const versions = await e.query<{ written_by_principal: string; source_id: string }>(
      `SELECT written_by_principal, source_id FROM page_versions WHERE slug = 'voicenotes/m-alice/2026-12-02-alicerec1'`);
    expect(versions.rows).toEqual([{ written_by_principal: "member:alice", source_id: "person-alice" }]);
  });

  // Value: protects=two people's recordings never sharing a page slug (slugs are unique across sources), so the same
  // recording id on the same day lands once in each holder's own source, and the owner's slugs stay as they were;
  // fails_when=a member's recording takes the owner's slug shape, or the second person's write fails on the first's page.
  it("files the same recording id and date once per person, each in her own source", async () => {
    await reset();
    const alice = await memberUrl("alice");
    const bob = await memberUrl("bob");
    const run = async (token: string) => runVoicenotesJob(db.storage, await jobPayload((await hook(token, event("SameRec", `said by ${token.slice(4, 8)}`))).body.job_id));
    expect(await run(alice)).toMatchObject({ slug: "voicenotes/m-alice/2026-12-02-samerec", outcome: "created" });
    expect(await run(bob)).toMatchObject({ slug: "voicenotes/m-bob/2026-12-02-samerec", outcome: "created" });
    expect(await getPage(db.storage, "voicenotes/m-alice/2026-12-02-samerec")).toMatchObject({ source_id: "person-alice" });
    expect(await getPage(db.storage, "voicenotes/m-bob/2026-12-02-samerec")).toMatchObject({ source_id: "person-bob" });
    // A queued member payload cannot name another person's slug space.
    const r = mapVoicenotesEvent(event("SameRec"), NOW);
    if (r.kind !== "page") throw new Error("expected a page");
    const forged = { ...voicenotesJobPayload("person-bob", r.page, "bob"), slug: "voicenotes/m-alice/2026-12-02-samerec" };
    await expect(runVoicenotesJob(db.storage, forged as unknown as Record<string, unknown>)).rejects.toThrow("invalid_payload");
    expect(voicenotesJobPayload("team-notes", r.page).slug).toBe("voicenotes/2026-12-02-samerec");
  });

  // Value: protects=I10 at run time, a queued recording re-checking its member and target before writing; fails_when=a
  // recording accepted before she was disabled, or one whose payload names a source that is not her personal one (a
  // forged or stale job), is written.
  it("a queued recording is dropped once its member is disabled or its target is not hers", async () => {
    const r = mapVoicenotesEvent(event("Queued1"), NOW);
    if (r.kind !== "page") throw new Error("expected a page");
    const queued = voicenotesJobPayload("person-bob", r.page, "bob") as unknown as Record<string, unknown>;
    expect(queued.member_id).toBe("bob");
    await disableMember(e, "bob", OPS);
    try {
      await expect(runVoicenotesJob(db.storage, queued)).rejects.toThrow("refused: webhook_voicenotes: member_not_live");
    } finally { await reenable("bob"); }
    expect(await getPage(db.storage, r.page.slug)).toBeNull();
    for (const source of ["person-alice", "team-notes", "person-owner"]) {
      const forged = voicenotesJobPayload(source, r.page, "bob") as unknown as Record<string, unknown>;
      await expect(runVoicenotesJob(db.storage, forged)).rejects.toThrow("refused: webhook_voicenotes: member_not_live");
    }
    expect(await getPage(db.storage, r.page.slug)).toBeNull();
    // The owner's job payload is the one 204 queued: no member field at all.
    expect(Object.keys(voicenotesJobPayload("team-notes", r.page))).not.toContain("member_id");
  });

  // Value: protects=§3 disable/re-enable and blind probing, a disabled member's URL answering exactly what an unknown URL
  // answers while its row is kept, and working again once she is enabled; fails_when=the URL keeps writing while she is
  // disabled, the 404 differs from an unknown token's, the row is deleted, or re-enabling does not revive it.
  it("a disabled member's URL is a plain 404 until she is enabled again", async () => {
    await reset();
    const token = await memberUrl("bob");
    const unknown = await hook(`mwh_${"Z".repeat(43)}`, event("Probe1"));
    expect(unknown).toEqual({ status: 404, body: { error: "not_found" } });
    await disableMember(e, "bob", OPS);
    try {
      expect(await hook(token, event("Bob1"))).toEqual(unknown);
      expect(await resolveWebhookToken(e, "voicenotes", token)).toBeNull();
      expect(await tokens()).toEqual([{ owner_key: "member:bob", member_id: "bob", source_id: "person-bob", revoked: false }]);
    } finally { await reenable("bob"); }
    expect((await hook(token, event("Bob1"))).status).toBe(202);
    // Charged per URL, never for one it did not match.
    expect(charged).toEqual(["voicenotes:member:bob"]);
  });

  // Value: protects=I14 and the owner's view, the operator URL never aimed at any person's source, members' URLs listed
  // by name and state only unless the owner reads members' data, a paged and searchable list, and the admin able to
  // revoke any member's URL but never to see or make one; fails_when=a member's personal source is offered or accepted
  // for the owner's URL, the list shows a member's source or dates while the switch is off, or a revoke misses.
  it("the admin keeps his own URL, lists members' URLs by name and state, and can revoke them", async () => {
    await reset();
    const listed = await admin("");
    const offered = (listed.body.sources as Array<{ id: string }>).map((s) => s.id);
    expect(offered).toEqual(expect.arrayContaining(["person-owner", "team-notes"]));
    for (const id of ["person-alice", "person-bob"]) expect(offered).not.toContain(id);
    expect((await admin("/voicenotes/generate", "POST", { source_id: "person-alice" })).body).toMatchObject({ error: "source_not_writable" });
    const own = await generateWebhookToken(e, "voicenotes", "team-notes");
    expect(await resolveWebhookToken(e, "voicenotes", own.token)).toEqual({ sourceId: "team-notes", memberId: null });

    await memberUrl("alice");
    await memberUrl("bob");
    await disableMember(e, "bob", OPS);
    try {
      const list = await admin("/voicenotes/members");
      expect(list.status).toBe(200);
      expect(list.body.members).toEqual([
        { member_id: "alice", member_name: null, state: "active" },
        { member_id: "bob", member_name: null, state: "paused" },
      ]);
      expect(list.body).toMatchObject({ total: 2, next_cursor: null });
      // The owner's own URL is his card, not a row of this list.
      expect(JSON.stringify(list.body)).not.toContain("team-notes");
      const paged = await admin("/voicenotes/members?limit=1");
      expect(paged.body).toMatchObject({ members: [{ member_id: "alice" }], next_cursor: "alice" });
      expect((await admin("/voicenotes/members?limit=1&cursor=alice")).body).toMatchObject({ members: [{ member_id: "bob" }], next_cursor: null });
      expect((await admin("/voicenotes/members?q=BO")).body).toMatchObject({ members: [{ member_id: "bob" }] });
      expect((await admin("/voicenotes/members?q=%25")).body).toMatchObject({ members: [] });

      await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_reads_members', '1')`);
      try {
        expect(((await admin("/voicenotes/members")).body.members as Array<Record<string, unknown>>)[0]).toMatchObject({ member_id: "alice", source_id: "person-alice", created_at: expect.any(String) });
      } finally {
        await e.query(`DELETE FROM config WHERE key = 'access.owner_reads_members'`);
      }

      expect((await admin("/voicenotes/members/revoke", "POST", { member_id: "alice" })).status).toBe(200);
      expect((await admin("/voicenotes/members/revoke", "POST", { member_id: "alice" })).status).toBe(404);
      expect((await admin("/voicenotes/members/revoke", "POST", { member_id: "nobody" })).status).toBe(404);
      expect(await tokens()).toEqual([
        { owner_key: "member:alice", member_id: "alice", source_id: "person-alice", revoked: true },
        { owner_key: "member:bob", member_id: "bob", source_id: "person-bob", revoked: false },
        { owner_key: "operator", member_id: null, source_id: "team-notes", revoked: false },
      ]);
      // The owner's URL is untouched by any of it.
      expect(await resolveWebhookToken(e, "voicenotes", own.token)).toEqual({ sourceId: "team-notes", memberId: null });
    } finally { await reenable("bob"); }

    // Members making their own URLs is a team switch this edition does not offer.
    const r = new Request(`${ORIGIN}/admin/api/webhooks/member-voicenotes`, { method: "POST", headers: { origin: ORIGIN }, body: JSON.stringify({ enabled: true }) });
    const res = await handleAdminApi(r, new URL(r.url), { storage: db.storage, publicUrl: ORIGIN, requireAdmin: () => true, sessionCooldown: () => null, sessionFresh: async () => true });
    expect(res?.status ?? 404).toBe(404);
  });

  // Value: protects=the per-URL inbound budget and its dedupe, a re-delivered event costing the sender nothing and
  // queueing nothing new, and one person's flood never spending another's budget; fails_when=the bucket is per
  // integration again, a re-delivery is charged, or a re-delivery queues a second job.
  it("charges each URL its own budget, and a re-delivery nothing", async () => {
    await reset();
    const alice = await memberUrl("alice");
    const own = await generateWebhookToken(e, "voicenotes", "team-notes");
    const first = await hook(alice, event("Dup1"));
    const again = await hook(alice, event("Dup1"));
    expect(again).toEqual(first);
    expect(charged).toEqual(["voicenotes:member:alice"]);
    await hook(own.token, event("Own1"));
    expect(charged).toEqual(["voicenotes:member:alice", "voicenotes:operator"]);
    // Over her budget she is refused; the owner's URL is not.
    expect((await hook(alice, event("Dup2"), false)).status).toBe(429);
    expect((await hook(own.token, event("Own2"))).status).toBe(202);
  });

  // Value: protects=a leaked URL costing a bounded number of body reads whoever sends to it and however often, a
  // budget of its own that another person's URL does not share; fails_when=bodies (up to 1 MiB each) are read and parsed
  // before any per-URL limit, so re-deliveries or a flood from many addresses read without bound.
  it("admits a bounded number of bodies per URL before reading any", async () => {
    await reset();
    const alice = await memberUrl("alice");
    const bob = await memberUrl("bob");
    const limits = hookRouteLimits();
    let read = 0;
    const send = async (token: string, i: number) => {
      const bytes = new TextEncoder().encode(JSON.stringify(event("Flood1")));
      const body = new ReadableStream({ pull(c) { read++; c.enqueue(bytes); c.close(); } }, { highWaterMark: 0 });
      const path = `/hooks/voicenotes/${token}`;
      const res = await handleHookRoute(new Request(`${ORIGIN}${path}`, { method: "POST", body, duplex: "half" } as RequestInit), new URL(`${ORIGIN}${path}`), {
        storage: db.storage,
        allowRequest: () => limits.allowRequest(`198.51.100.${i % 250}`, path),
        allowAccepted: limits.allowAccepted,
        admitUrl: limits.admitUrl,
      });
      return res!.status;
    };
    const statuses: number[] = [];
    for (let i = 0; i < 1000; i++) statuses.push(await send(alice, i));
    expect(read).toBeLessThanOrEqual(30);
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(970);
    // Bob's URL has its own admission budget.
    expect(await send(bob, 1)).toBe(202);
  });

  // Value: protects=a flood of well-formed random tokens from many addresses costing the database nothing past one read
  // of the live hashes, while real URLs still resolve; fails_when=each unknown token is looked up in the database.
  it("answers unknown tokens from memory, without a database query each", async () => {
    await reset();
    const alice = await memberUrl("alice");
    const counted = await countQueries(e, async () => {
      for (let i = 0; i < 1000; i++) {
        const token = `mwh_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
        expect(await resolveWebhookToken(e, "voicenotes", token)).toBeNull();
      }
    });
    expect(counted.count).toBeLessThanOrEqual(1);
    expect(await resolveWebhookToken(e, "voicenotes", alice)).toEqual({ sourceId: "person-alice", memberId: "alice" });
  });

  // Value: protects=a member disabled after the job's first check getting nothing written for her, not even the
  // recording's slug pin; fails_when=the webhook_recordings pin (or the page) is written outside the member guard.
  it("writes nothing, pin included, for a member disabled after the job's first check", async () => {
    await reset();
    await e.query(`DELETE FROM webhook_recordings`);
    const r = mapVoicenotesEvent(event("Late1"), NOW);
    if (r.kind !== "page") throw new Error("expected a page");
    const payload = voicenotesJobPayload("person-bob", r.page, "bob") as unknown as Record<string, unknown>;
    await disableMember(e, "bob", OPS);
    // The job's liveness check still sees her enabled: the disable commits right after it.
    const target = e as { query: Engine["query"] };
    const original = target.query;
    target.query = (async (sql: string, params?: unknown[]) => sql.includes("AS ok FROM members WHERE id = $1")
      ? { rows: [{ ok: true }] }
      : original.call(e, sql, params)) as Engine["query"];
    try {
      await expect(runVoicenotesJob(db.storage, payload)).rejects.toThrow();
    } finally {
      target.query = original;
      await reenable("bob");
    }
    expect(payload.slug).toBe("voicenotes/m-bob/2026-12-02-late1");
    expect((await e.query(`SELECT 1 FROM webhook_recordings WHERE external_id = 'Late1'`)).rows).toEqual([]);
    expect((await e.query(`SELECT 1 FROM pages WHERE slug = $1`, [payload.slug])).rows).toEqual([]);
  });

  // Value: protects=the owner's VoiceNotes card listing only his own URL's events, never a member's recording;
  // fails_when=a member's job (its slug, its outcome) shows on the owner's card.
  it("keeps members' recordings off the owner's events list", async () => {
    await reset();
    await e.query(`DELETE FROM jobs WHERE kind = 'webhook_voicenotes'`);
    const alice = await memberUrl("alice");
    const own = await generateWebhookToken(e, "voicenotes", "team-notes");
    const mine = await hook(own.token, event("OwnerRec"));
    await hook(alice, event("AliceRec2"));
    expect((await voicenotesEvents(e, 10)).map((x) => x.job_id)).toEqual([String(mine.body.job_id)]);
  });
});

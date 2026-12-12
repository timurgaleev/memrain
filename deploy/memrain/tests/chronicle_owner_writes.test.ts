/**
 * The on-write chronicle backstop for the brain owner's own writes: a write
 * made on an owner-bound credential (PAT or OAuth client) into a source it
 * owns, and the owner's VoiceNotes webhook, queue one chronicle_extract job,
 * as an operator write does. A member's credential, a member's webhook, a
 * write into a source another member holds and the public ingress never do.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import type { MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { mapVoicenotesEvent } from "../src/core/webhooks/voicenotes-map.ts";
import { runVoicenotesJob, voicenotesJobPayload } from "../src/core/webhooks/voicenotes-job.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { runChronicleExtract } from "../src/core/chronicle/extract-events.ts";
import { sharedPageHasForeignWriter } from "../src/core/chronicle/owner-authored.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { seedMember } from "./helpers/member-seed.ts";

const OPS: MemberActor = { actor: "ops", via: "cli" };
const NOW = new Date("2026-12-03T12:00:00Z");
const BODY =
  "Planning call with the team about the quarter: goals, owners for each one, the risks we see, and a weekly check on progress.";
const TRANSCRIPT =
  "Talked through the launch plan with the design lead: what ships first, who reviews the copy, and when we meet again next week.";

function credential(memberId: string, sourceId: string, isPublic = false): AuthInfo {
  return {
    token: `tok-${memberId}`,
    clientId: `pat-${memberId}`,
    scopes: ["read", "write"],
    sourceId,
    allowedSources: [sourceId],
    memberId,
    isPublic,
  };
}

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`chronicle for the owner's own writes (${engine.name})`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  let e: Engine;
  const saved = process.env["MEMRAIN_AUTO_CHRONICLE"];

  beforeAll(async () => {
    db = await engine.open();
    e = db.storage.engine();
    await registerSource(e, { id: "team-notes", kind: "vault", pathPrefix: "/team-notes" });
    for (const id of ["owner", "alice"]) {
      await registerSource(e, { id: `person-${id}`, kind: "other", pathPrefix: `/person-${id}` });
      await seedMember(e, id, { personalSource: `person-${id}` }, OPS);
    }
    await setOwner(e, "owner");
  });
  afterAll(async () => {
    await db.close();
  });
  beforeEach(() => {
    process.env["MEMRAIN_AUTO_CHRONICLE"] = "1";
  });
  afterEach(() => {
    if (saved === undefined) delete process.env["MEMRAIN_AUTO_CHRONICLE"];
    else process.env["MEMRAIN_AUTO_CHRONICLE"] = saved;
  });

  const jobsFor = async (slug: string): Promise<number> =>
    (await e.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM jobs WHERE kind = 'chronicle_extract' AND payload->>'slug' = $1`,
      [slug],
    )).rows[0]!.n;

  const put = async (slug: string, auth: AuthInfo, isPublic = false) => {
    const r = await dispatchTool(
      db.storage,
      { name: "page_put", arguments: { slug, type: "meeting", markdown_body: BODY } },
      { authInfo: auth, isPublic },
    );
    return JSON.parse(r.content[0]!.text) as { ok?: boolean; chronicle_backstop?: boolean; error?: string };
  };

  it("queues the job for the owner's credential writing into his own source", async () => {
    const r = await put("meetings/owner-pat", credential("owner", "person-owner"));
    expect(r.ok).toBe(true);
    expect(r.chronicle_backstop).toBe(true);
    expect(await jobsFor("meetings/owner-pat")).toBe(1);
  });

  it("queues the job for the owner's page_append too", async () => {
    await put("meetings/owner-append", credential("owner", "person-owner"));
    await e.query(`DELETE FROM jobs WHERE kind = 'chronicle_extract' AND payload->>'slug' = 'meetings/owner-append'`);
    const r = await dispatchTool(
      db.storage,
      { name: "page_append", arguments: { slug: "meetings/owner-append", content: "Follow-up: the owners confirmed their dates for the next review." } },
      { authInfo: credential("owner", "person-owner") },
    );
    expect(JSON.parse(r.content[0]!.text).ok).toBe(true);
    expect(await jobsFor("meetings/owner-append")).toBe(1);
  });

  it("queues nothing for a member's credential", async () => {
    const r = await put("meetings/alice-pat", credential("alice", "person-alice"));
    expect(r.ok).toBe(true);
    expect(r.chronicle_backstop).toBeUndefined();
    expect(await jobsFor("meetings/alice-pat")).toBe(0);
  });

  it("queues nothing for an owner-bound credential on the public ingress", async () => {
    await put("meetings/owner-public", credential("owner", "person-owner", true), true);
    expect(await jobsFor("meetings/owner-public")).toBe(0);
  });

  it("queues nothing for a scoped credential bound to no member", async () => {
    const r = await put("meetings/unbound-pat", { ...credential("owner", "team-notes"), memberId: undefined } as AuthInfo);
    expect(r.ok).toBe(true);
    expect(await jobsFor("meetings/unbound-pat")).toBe(0);
  });

  it("queues nothing for a credential bound to no member and no source on a team brain", async () => {
    const r = await put("meetings/unbound-unscoped", { token: "tok-x", clientId: "pat-x", scopes: ["read", "write"], isPublic: false });
    expect(r.ok).toBe(true);
    expect(await jobsFor("meetings/unbound-unscoped")).toBe(0);
  });

  it("on a shared source no member holds, queues the owner's page_put but not his page_append", async () => {
    const owner = credential("owner", "team-notes");
    expect((await put("meetings/shared-put", owner)).ok).toBe(true);
    expect(await jobsFor("meetings/shared-put")).toBe(1);
    await e.query(`DELETE FROM jobs WHERE kind = 'chronicle_extract' AND payload->>'slug' = 'meetings/shared-put'`);
    // An append or edit lands on a page members may have written to.
    const r = await dispatchTool(
      db.storage,
      { name: "page_append", arguments: { slug: "meetings/shared-put", content: "Follow-up from the team: dates confirmed for the next review." } },
      { authInfo: owner },
    );
    expect(JSON.parse(r.content[0]!.text).ok).toBe(true);
    expect(await jobsFor("meetings/shared-put")).toBe(0);
  });

  it("queues the job for the owner's VoiceNotes webhook", async () => {
    const m = mapVoicenotesEvent({ event: "recording.created", data: { id: "OwnerRec1", transcript: TRANSCRIPT }, timestamp: "2026-12-02T09:00:00Z" }, NOW);
    if (m.kind !== "page") throw new Error("mapping failed");
    const out = await runVoicenotesJob(db.storage, voicenotesJobPayload("team-notes", m.page) as unknown as Record<string, unknown>);
    expect(out).toMatchObject({ outcome: "created" });
    expect(await jobsFor(out.slug as string)).toBe(1);
  });

  it("queues nothing for a member's VoiceNotes webhook", async () => {
    const m = mapVoicenotesEvent({ event: "recording.created", data: { id: "AliceRec1", transcript: TRANSCRIPT }, timestamp: "2026-12-02T09:00:00Z" }, NOW);
    if (m.kind !== "page") throw new Error("mapping failed");
    const out = await runVoicenotesJob(db.storage, voicenotesJobPayload("person-alice", m.page, "alice") as unknown as Record<string, unknown>);
    expect(out).toMatchObject({ outcome: "created" });
    expect(await jobsFor(out.slug as string)).toBe(0);
  });

  it("the extract job skips a shared page a member wrote into, whoever queued it", async () => {
    await e.query(
      `INSERT INTO access_tokens (name, token_hash, member_id) VALUES ('pat-owner', 'h-owner', 'owner'), ('pat-alice', 'h-alice', 'alice')
       ON CONFLICT DO NOTHING`,
    );
    const slug = "meetings/shared-mixed";
    expect((await put(slug, credential("owner", "team-notes"))).ok).toBe(true);
    const operator = await dispatchTool(db.storage, { name: "page_append", arguments: { slug, content: "Operator note: the review moved to Friday." } }, {});
    expect(JSON.parse(operator.content[0]!.text).ok).toBe(true);
    expect(await sharedPageHasForeignWriter(e, slug, "team-notes")).toBe(false);
    const alice = await dispatchTool(
      db.storage,
      { name: "page_append", arguments: { slug, content: "Alice adds: my own notes on the budget." } },
      { authInfo: credential("alice", "team-notes") },
    );
    expect(JSON.parse(alice.content[0]!.text).ok).toBe(true);
    expect(await sharedPageHasForeignWriter(e, slug, "team-notes")).toBe(true);
    let judged = 0;
    const res = await runChronicleExtract(db.storage, {
      slug,
      sourceId: "team-notes",
      judge: async () => {
        judged++;
        return { events: [] };
      },
    });
    expect(res).toMatchObject({ status: "skipped", reason: "not_owner_authored" });
    expect(judged).toBe(0);
  });

  it("counts a version written on a credential it cannot resolve as someone else's", async () => {
    const slug = "meetings/shared-unknown";
    expect((await put(slug, credential("owner", "team-notes"))).ok).toBe(true);
    const gone = await dispatchTool(
      db.storage,
      { name: "page_append", arguments: { slug, content: "A note from a credential that no longer exists." } },
      { authInfo: { ...credential("owner", "team-notes"), clientId: "pat-gone" } },
    );
    expect(JSON.parse(gone.content[0]!.text).ok).toBe(true);
    expect(await sharedPageHasForeignWriter(e, slug, "team-notes")).toBe(true);
  });

  it("chronicle_backfill skips pages in a source another member holds", async () => {
    await e.query(`DELETE FROM jobs WHERE kind = 'chronicle_extract'`);
    const r = await dispatchTool(db.storage, { name: "chronicle_backfill", arguments: { limit: 500 } }, {});
    expect(JSON.parse(r.content[0]!.text).ok).toBe(true);
    expect(await jobsFor("meetings/owner-pat")).toBe(1);
    expect(await jobsFor("meetings/alice-pat")).toBe(0);
  });
});

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`chronicle on a one-person brain (${engine.name})`, () => {
  it("keeps the backstop for a credential bound to no member, as before", async () => {
    const db = await engine.open();
    const saved = process.env["MEMRAIN_AUTO_CHRONICLE"];
    process.env["MEMRAIN_AUTO_CHRONICLE"] = "1";
    try {
      const r = await dispatchTool(
        db.storage,
        { name: "page_put", arguments: { slug: "meetings/solo", type: "meeting", markdown_body: BODY } },
        { authInfo: { token: "tok-solo", clientId: "pat-solo", scopes: ["read", "write"], isPublic: false } },
      );
      expect(JSON.parse(r.content[0]!.text).ok).toBe(true);
      const n = await db.storage.engine().query<{ n: number }>(
        `SELECT count(*)::int AS n FROM jobs WHERE kind = 'chronicle_extract' AND payload->>'slug' = 'meetings/solo'`,
      );
      expect(n.rows[0]!.n).toBe(1);
    } finally {
      if (saved === undefined) delete process.env["MEMRAIN_AUTO_CHRONICLE"];
      else process.env["MEMRAIN_AUTO_CHRONICLE"] = saved;
      await db.close();
    }
  });
});

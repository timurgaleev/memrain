/**
 * Putting a loop off ("Later"), and asking once about a promise nobody followed up ("Still open?") before it is set
 * aside: core/loops/store.ts snoozeLoop and digestLoops, core/loops/freshness.ts, core/digest/content.ts and job.ts,
 * the item page (http/digest-routes.ts), What Memrain set aside (core/loops/set-aside.ts) and MCP loops_update.
 * Value: protects=nothing the person promised disappearing without a question, and nothing they put off coming back
 * early or never; fails_when=a postponed loop shows before its day, does not come back on it, or hides a newer
 * message, the judge or the sweep closes it meanwhile, a promise is set aside unasked though its person gets a
 * digest, is asked about twice, or stays for ever without an answer; why_new=both are new; seam=none
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { addMember, type MemberActor } from "../src/core/members.ts";
import { seedMember } from "./helpers/member-seed.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { setDaemonEnabledForAll } from "../src/core/daemons/controls.ts";
import { markConnected, saveBotToken, setBotSwitches } from "../src/core/telegram/store.ts";
import { chatOwnerAccess } from "../src/core/chat/chat-access.ts";
import { readDigest, shownLoops } from "../src/core/digest/content.ts";
import { runDigestJob, SendPacer } from "../src/core/digest/job.ts";
import { closeStaleExtracted } from "../src/core/loops/freshness.ts";
import { listLoops, markAsked, recordLoopThread, reopenJudgedLoop, snoozeLoop, sweepLoops } from "../src/core/loops/store.ts";
import type { ThreadLoopSignals } from "../src/core/loops/signals.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";

setDefaultTimeout(120_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const HOST = "https://brain.example.test";
const TZ = "Europe/Berlin";
const DAY_MS = 86_400_000;
const NOW = new Date("2026-12-21T06:00:00Z");
const TODAY = "2026-12-21";
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTOR_KEK: randomBytes(32).toString("base64"), MEMRAIN_DIGEST: "1", MEMRAIN_DAEMONS: "1", MEMRAIN_PUBLIC_URL: HOST,
};
const ago = (days: number) => new Date(NOW.getTime() - days * DAY_MS).toISOString();
const ahead = (days: number) => new Date(Date.now() + days * DAY_MS);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`later and still open (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  let n = 0;
  const loop = async (o: { days: number; source?: string; type?: string; detector?: string; who?: string | null; due?: string | null }) => {
    const slug = `notes/later-${n}`;
    await putPage(db.storage, { slug, title: `Note ${n}`, markdown_body: "x", source_id: o.source ?? "person-ora" });
    const r = await e.query<{ id: number }>(
      `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, counterparty_label, due_at, opened_at, last_activity_at)
       VALUES ($1, $2, $3, $4, 'meeting', $5, $6, $7, $8::timestamptz, $9::timestamptz, $9::timestamptz) RETURNING id`,
      [o.source ?? "person-ora", `later:${n}`, o.type ?? "commitment_owed_by_me", o.detector ?? "llm_extract", slug, `Promise ${n}`, o.who === undefined ? "Erik" : o.who, o.due ?? null, ago(o.days)],
    );
    n++;
    return Number(r.rows[0]!.id);
  };
  const row = async (id: number) => (await e.query<{ status: string; closed_by: string | null; asked: boolean }>(
    `SELECT status, closed_by, asked_at IS NOT NULL AS asked FROM open_loops WHERE id = $1`, [id])).rows[0]!;
  const digest = async (key = "operator", reader: string | null = null, now = NOW) => readDigest(e, await chatOwnerAccess(e, key), TODAY, TZ, { reader, now });
  const shown = async (key?: string, reader?: string | null, now?: Date) => {
    const s = shownLoops(await digest(key, reader ?? null, now));
    return { promises: s.promises.map((l) => l.id), ask: s.ask.map((l) => l.id) };
  };
  const enable = (on: boolean) => setDaemonEnabledForAll(e, { daemon: "digest", by: OPS.actor, enabled: on });

  beforeAll(async () => {
    db = await open();
    e = db.storage.engine();
    for (const m of ["ora", "alice"]) await registerSource(e, { id: `person-${m}`, kind: "vault", pathPrefix: `/person-${m}` });
    await addMember(e, "ora", { personalSource: "person-ora" }, OPS);
    // A member row kept from a database with members, holding its own source.
    await seedMember(e, "alice", { personalSource: "person-alice" });
    await setOwner(e, "ora");
    await saveBotToken(e, "123456789:AAH-telegram-test-token_abcdefghijklmnop", "brain_bot", ENV);
    await markConnected(e, "a".repeat(64), "b".repeat(64));
    await setBotSwitches(e, { enabled: true });
    await e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id, member_id, approved_at) VALUES (11, 'approved', '@o', 'l11', NULL, now())`);
    await enable(true);
  });
  beforeEach(async () => { await e.query(`DELETE FROM open_loops`); await e.query(`DELETE FROM digest_deliveries`); });
  afterAll(async () => { await db.close(); });

  // Value: protects=a promise with no person and no date being told of; fails_when=the digest leaves it out without a
  // word, counts one its person may not see or put off, or still says nothing waits; why_new=they were left out silently; seam=none
  it("counts the promises it leaves out because they name nobody and no date", async () => {
    const named = await loop({ days: 1 });
    await loop({ days: 1, who: null });
    await loop({ days: 2, who: null });
    await loop({ days: 1, who: null, source: "person-alice" });
    await loop({ days: 1, who: null, type: "commitment_owed_to_me" });
    const later = await loop({ days: 1, who: null });
    await snoozeLoop(e, ["person-ora"], later, ahead(14));
    const data = await digest();
    expect(data.promises.map((l) => l.id)).toEqual([named]);
    expect(data).toMatchObject({ promisesTotal: 1, unnamed: 2 });
    expect((await digest("member:alice", "alice")).unnamed).toBe(1);
  });

  it("hides a postponed loop until its day or a newer message, and nothing closes it meanwhile", async () => {
    const id = await loop({ days: 20 });
    const other = await loop({ days: 1 });
    expect(await snoozeLoop(e, ["person-alice"], id, ahead(14))).toBeNull();
    expect((await snoozeLoop(e, ["person-ora"], id, ahead(14)))?.snoozed_until).not.toBeNull();
    expect(await shown()).toEqual({ promises: [other], ask: [] });
    // Twenty days old: the sweep would set it aside if it were not kept.
    await sweepLoops(e, "person-ora", new Date());
    expect((await row(id)).status).toBe("open");

    // Its day has come.
    await e.query(`UPDATE open_loops SET snoozed_until = now() - interval '1 hour' WHERE id = $1`, [id]);
    const back = (await digest("operator", null, new Date())).promises.find((l) => l.id === id);
    expect(back).toMatchObject({ postponed: true });
    // Taken back at once.
    await snoozeLoop(e, ["person-ora"], other, ahead(14));
    expect((await reopenJudgedLoop(e, ["person-ora"], other))?.snoozed_until).toBeNull();
    expect((await shown("operator", null, new Date())).promises).toContain(other);
  });

  // Through the stored thread, as a mail sync writes it: an open promise's own activity never moves (extract.ts).
  it("shows a postponed promise early when the other side writes in its mail thread, not when its person does", async () => {
    for (const detector of ["llm_extract", "deterministic"]) {
      const id = await loop({ days: 1, detector });
      const threadRef = createHash("sha256").update(detector).digest("hex").slice(0, 16);
      const slug = (await e.query<{ page_slug: string }>(`UPDATE open_loops SET kind = 'mail', thread_ref = $2 WHERE id = $1 RETURNING page_slug`, [id, threadRef])).rows[0]!.page_slug;
      const thread = (...sent: Array<[mine: boolean, hours: number]>) => recordLoopThread(e, { sourceId: "person-ora", slug, signals: {
        v: 1, kind: "mail", threadRef, title: "Plan", messages: sent.map(([mine, hours]) => ({
          at: new Date(Date.now() + hours * 3_600_000).toISOString(), mine, toMe: !mine, from: mine ? "Ora" : "Erik", fromKey: mine ? "k-ora" : "k-erik",
          question: false, ack: false, promise: mine, machine: false, bulk: false, category: false,
        })) } as ThreadLoopSignals });
      const listed = async () => (await shown("operator", null, new Date())).promises.includes(id);
      await thread([true, -20]);
      await snoozeLoop(e, ["person-ora"], id, ahead(14));
      expect(await listed()).toBe(false);
      await thread([true, -20], [true, 1]);
      expect(await listed()).toBe(false);
      await thread([true, -20], [true, 1], [false, 2]);
      expect(await listed()).toBe(true);
      expect((await digest("operator", null, new Date())).promises.find((l) => l.id === id)?.postponed).toBeUndefined();
      expect((await listLoops(e, ["person-ora"])).find((l) => l.id === id)?.snoozed_until).toBeNull();
      // Put off again after reading it.
      await e.query(`UPDATE loop_threads SET last_activity_at = now() - interval '1 minute' WHERE page_slug = $1`, [slug]);
      await snoozeLoop(e, ["person-ora"], id, ahead(14));
      expect(await listed()).toBe(false);
    }
  });

  it("lists a postponed promise for a week from its day, asks once, then sets it aside; one kept stays", async () => {
    const id = await loop({ days: 40 });
    const kept = await loop({ days: 40 });
    const written = await loop({ days: 120, detector: "deterministic" });
    await snoozeLoop(e, ["person-ora"], kept, null);
    const cameBack = async (days: number) => {
      await snoozeLoop(e, ["person-ora"], id, ahead(1));
      await e.query(`UPDATE open_loops SET snoozed_until = $2, kept_at = $3 WHERE id = $1`, [id, ago(days), ago(days + 5)]);
    };
    await cameBack(3);
    expect(await shown()).toEqual({ promises: [id, written, kept], ask: [] });
    await cameBack(9);
    expect(await shown()).toEqual({ promises: [written, kept], ask: [id] });
    expect((await closeStaleExtracted(e, "person-ora", NOW, { env: ENV })).closed).toBe(0);
    await e.query(`UPDATE open_loops SET asked_at = $2 WHERE id = $1`, [id, ago(3.1)]);
    expect((await closeStaleExtracted(e, "person-ora", NOW, { env: ENV })).closed).toBe(1);
    expect((await row(kept)).status).toBe("open");
    // Found by rule, not by the model: gone with the months, its day counted too.
    await e.query(`UPDATE open_loops SET snoozed_until = $2, kept_at = $3 WHERE id = $1`, [written, ago(80), ago(110)]);
    await sweepLoops(e, "person-ora", NOW);
    expect((await row(written)).status).toBe("open");
    await e.query(`UPDATE open_loops SET snoozed_until = $2 WHERE id = $1`, [written, ago(95)]);
    await sweepLoops(e, "person-ora", NOW);
    expect(await row(written)).toMatchObject({ status: "stale", closed_by: "staleness" });
  });

  it("does not count as asked a promise its person put off or kept while the digest was on its way", async () => {
    const [off, kept, open] = [await loop({ days: 10 }), await loop({ days: 10 }), await loop({ days: 10 })];
    await snoozeLoop(e, ["person-ora"], off, ahead(14));
    await snoozeLoop(e, ["person-ora"], kept, null);
    await markAsked(e, [off, kept, open]);
    expect([(await row(off)).asked, (await row(kept)).asked, (await row(open)).asked]).toEqual([false, false, true]);
  });

  it("puts what its person asked to see again before older items", async () => {
    const back = await loop({ days: 1, type: "unanswered_inbound", detector: "deterministic" });
    for (let i = 0; i < 9; i++) await loop({ days: 3, type: "unanswered_inbound", detector: "deterministic" });
    await snoozeLoop(e, ["person-ora"], back, ahead(3));
    await e.query(`UPDATE open_loops SET snoozed_until = now() - interval '1 hour' WHERE id = $1`, [back]);
    expect(shownLoops(await digest("operator", null, new Date())).waiting[0]).toMatchObject({ id: back, postponed: true });
    // Those that came back days ago and were left alone do not hide the one of today.
    await e.query(`UPDATE open_loops SET snoozed_until = now() - interval '3 days', kept_at = now() - interval '5 days', reply_check = 'needed',
      reply_check_reason = (SELECT reply_check_reason FROM open_loops WHERE id = $1) WHERE id <> $1`, [back]);
    expect(shownLoops(await digest("operator", null, new Date())).waiting.slice(0, 2)).toMatchObject([{ id: back }, { postponed: true }]);
  });

  it("asks nobody about a leaver's promise handed over with the source, though the owner reads it", async () => {
    await registerSource(e, { id: "left", kind: "vault", pathPrefix: "/left" });
    const id = await loop({ days: 10, source: "left" });
    expect((await shown()).ask).toEqual([id]);
    await e.query(`INSERT INTO member_handovers (id, member_id, policy, recipient_member_id, personal_source_id, group_id, plan_hash, applied_digest, actor, via)
      VALUES ('mh_0123456789abcdef', 'ora', 'transfer', 'alice', 'left', 'g', $1, 'd', 'ops', 'cli')`, ["a".repeat(64)]);
    try {
      expect((await shown()).ask).toEqual([]);
      expect((await closeStaleExtracted(e, "left", NOW, { env: ENV })).closed).toBe(1);
    } finally {
      await e.query(`DELETE FROM member_handovers WHERE personal_source_id = 'left'`);
    }
  });

  it("asks about the oldest promise first, and about one a day however full the digest is", async () => {
    const newer = await loop({ days: 9 });
    const older = await loop({ days: 13 });
    expect((await shown()).ask).toEqual([older, newer]);
    for (let i = 0; i < 9; i++) await loop({ days: 1 });
    const s = await shown();
    expect([s.promises.length, s.ask]).toEqual([6, [older]]);
  });

  it("leaves out a promise that names nobody and has no due date, unless the person keeps it", async () => {
    const vague = await loop({ days: 1, who: null });
    const dated = await loop({ days: 1, who: null, due: ago(-2) });
    const byHand = await loop({ days: 1, who: null, detector: "manual" });
    expect((await shown()).promises.sort()).toEqual([dated, byHand].sort());
    await snoozeLoop(e, ["person-ora"], vague, null);
    expect((await shown()).promises).toContain(vague);
  });

  it("asks once about a promise nobody followed up, after a delivered digest, and sets it aside three days later", async () => {
    const recent = await loop({ days: 10 });
    const ancient = await loop({ days: 20 });
    const nobody = await loop({ days: 10, who: null });
    const decision = await loop({ days: 10, type: "decision_pending" });
    // Someone to ask: only what can be asked about waits for the question.
    expect((await closeStaleExtracted(e, "person-ora", NOW, { env: ENV })).closed).toBe(3);
    for (const id of [ancient, nobody, decision]) expect(await row(id)).toMatchObject({ status: "stale", closed_by: "staleness" });
    expect(await shown()).toEqual({ promises: [], ask: [recent] });

    const sent: string[] = [];
    let ok = false;
    const fetch: FetchFn = async (url, init) => {
      if (url.endsWith("/sendMessage")) {
        if (!ok) return Response.json({ ok: false, error_code: 400, description: "Bad Request" }, { status: 400 });
        sent.push(String((JSON.parse(String(init.body)) as { text: string }).text));
        return Response.json({ ok: true, result: { message_id: 1 } });
      }
      return Response.json({ ok: true, result: { url: "" } });
    };
    const noSleep = async () => {};
    const run = (window: string) => runDigestJob(e, { daemon: "digest", sourceId: "operator", window }, { env: ENV, fetch, now: () => NOW, sleep: noSleep, pacer: new SendPacer(0, () => 0, noSleep), retryDelaysMs: [] });
    // A digest that did not arrive asked nothing.
    await run(`${TODAY}T07:00@${TZ}`);
    expect((await row(recent)).asked).toBe(false);
    ok = true;
    await run(`${TODAY}T07:00@${TZ}`);
    expect(sent[0]).toContain("Still open?</b>\n1. ");
    expect(sent[0]).toContain("you said it on 11 Dec");
    expect((await row(recent)).asked).toBe(true);

    // The next days: not asked again, still answerable; then set aside.
    await e.query(`UPDATE open_loops SET asked_at = $2 WHERE id = $1`, [recent, ago(1)]);
    expect((await shown()).ask).toEqual([]);
    expect((await closeStaleExtracted(e, "person-ora", NOW, { env: ENV })).closed).toBe(0);
    await e.query(`UPDATE open_loops SET asked_at = $2 WHERE id = $1`, [recent, ago(3.1)]);
    expect((await closeStaleExtracted(e, "person-ora", NOW, { env: ENV })).closed).toBe(1);
  });

  it("asks nobody who gets no digest, and never the owner about a member's promise", async () => {
    const hers = await loop({ days: 10, source: "person-alice" });
    expect((await shown()).ask).toEqual([]);
    expect((await closeStaleExtracted(e, "person-alice", NOW, { env: ENV })).closed).toBe(1);
    expect((await row(hers)).status).toBe("stale");
    const mine = await loop({ days: 10 });
    const asked = await loop({ days: 10 });
    await e.query(`UPDATE open_loops SET asked_at = $2 WHERE id = $1`, [asked, ago(1)]);
    await enable(false);
    try {
      // One asked about keeps its days to answer, digest or not.
      expect((await closeStaleExtracted(e, "person-ora", NOW, { env: ENV })).closed).toBe(1);
      expect((await row(asked)).status).toBe("open");
    } finally {
      await enable(true);
    }
    expect((await row(mine)).status).toBe("stale");
  });

  it("puts a loop off from its page, lists it under Later and brings it back", async () => {
    const id = await loop({ days: 1 });
    const api = async (path: string, body?: unknown) => {
      const r = new Request(`${HOST}${path}`, { ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), headers: { origin: HOST } });
      const res = (await handleAdminApi(r, new URL(r.url), { storage: db.storage, requireAdmin: () => true }))!;
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    const ref = "ref-later-000001";
    await e.query(`INSERT INTO digest_deliveries (recipient, day, chat_id, state, sent_at, items, loop_ids, item_refs) VALUES ('operator', $1::date, 11, 'sent', now(), 1, ARRAY[$2]::bigint[], ARRAY[$3])`, [TODAY, id, ref]);
    const item = `/admin/api/digest/item/${ref}`;
    for (const days of [0, -1, 366, 1.5, "7", undefined]) expect((await api(item, { action: "later", days })).status).toBe(400);
    const put = await api(item, { action: "later", days: 14 });
    expect(put).toMatchObject({ status: 200, body: { result: "changed", item: { status: "open", can_undo: true } } });
    // The day itself, in the reader's zone: a browser elsewhere shows the same one.
    expect(put.body.item.postponed_until).toBe(new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(ahead(14)));

    const list = await api("/admin/api/loops/set-aside?kind=later");
    expect(list.body.items).toMatchObject([{ id, kind: "later", closed_at: null, back_on: put.body.item.postponed_until, closed_by: "you" }]);
    expect((await api("/admin/api/loops/set-aside/bring-back", { id })).status).toBe(200);
    expect((await api("/admin/api/loops/set-aside?kind=later")).body.items).toEqual([]);
    expect((await api("/admin/api/loops/set-aside/bring-back", { id })).status).toBe(409);
  });

  it("loops_update puts off and keeps a loop in the write source only, with a real day at most a year ahead", async () => {
    const id = await loop({ days: 1 });
    const call = async (args: Record<string, unknown>, sourceId = "person-ora") => {
      const r = await dispatchTool(db.storage, { name: "loops_update", arguments: { id, ...args } },
        { isPublic: false, authInfo: { token: "t", clientId: "c", scopes: ["read", "write"], sourceId, allowedSources: ["person-ora", "person-alice"], isPublic: false } });
      return JSON.parse(r.content[0]!.text) as Record<string, any>;
    };
    const day = ahead(30).toISOString().slice(0, 10);
    for (const until of [undefined, "soon", "2026-02-30", "2020-01-01", ahead(400).toISOString().slice(0, 10)]) expect((await call({ action: "later", until })).error).toBe("invalid_params");
    expect((await call({ action: "later", until: day }, "person-alice")).error).toBe("not_found");
    expect((await call({ action: "later", until: day, dry_run: true })).loop.snoozed_until).toBeNull();
    expect((await call({ action: "later", until: day })).loop).toMatchObject({ status: "open", reply_check: "needed" });
    expect((await shown("operator", null, new Date())).promises).toEqual([]);
    expect((await call({ action: "keep" })).loop.snoozed_until).toBeNull();
    expect((await shown("operator", null, new Date())).promises).toEqual([id]);
  });
});

/**
 * The freshness close for promises and decisions read out of pages (core/loops/freshness.ts): a model-extracted loop
 * counts as current only while its page was active within the window (MEMRAIN_LOOPS_FRESH_DAYS, 7 days by default)
 * or its due date is ahead or at most two days past; the sweep closes the rest as stale (closed_by staleness).
 * Value: protects=the morning digest listing only current promises; fails_when=a three-week-old voice note promise
 * stays open, a two-day-old one or one due next week closes, a loop the owner brought back closes again before a newer
 * revision, a header-detected or hand-made loop is touched, or the dry run writes; why_new=the freshness close is new;
 * seam=none
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { recordLoopThread, reopenJudgedLoop, sweepLoops } from "../src/core/loops/store.ts";
import { extractLoops } from "../src/core/loops/extract.ts";
import { renderMailThread } from "../src/core/connectors/render.ts";
import { closeStaleExtracted, loopsFreshDays } from "../src/core/loops/freshness.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const NOW = new Date("2026-12-21T08:00:00Z");
const DAY = 86_400_000;
const SRC = "voice";
const ago = (days: number) => new Date(NOW.getTime() - days * DAY).toISOString();

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`loops freshness (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  let n = 0;
  const loop = async (o: { days: number; type?: string; detector?: string; kind?: string; due?: string | null }) => {
    const slug = `voicenotes/note-${n}`;
    await putPage(db.storage, { slug, title: `Note ${n}`, markdown_body: "I will answer Erik about the agent.", source_id: SRC });
    const r = await e.query<{ id: number }>(
      `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, due_at, opened_at, last_activity_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz, $9::timestamptz, $9::timestamptz) RETURNING id`,
      [SRC, `llm:k${n}`, o.type ?? "commitment_owed_by_me", o.detector ?? "llm_extract", o.kind ?? "meeting", slug, `Answer Erik ${n}`, o.due ?? null, ago(o.days)],
    );
    n++;
    return Number(r.rows[0]!.id);
  };
  const state = async (id: number) => (await e.query<{ status: string; closed_by: string | null; reply_check_reason: string | null }>(
    `SELECT status, closed_by, reply_check_reason FROM open_loops WHERE id = $1`, [id])).rows[0]!;

  beforeAll(async () => {
    db = await open();
    e = db.storage.engine();
    await registerSource(e, { id: SRC, kind: "vault", pathPrefix: "/voice" });
  });
  afterAll(async () => { await db.close(); });

  // Value: protects=the original complaint, weeks-old voice-note promises in the digest; fails_when=the old one stays
  // open, a fresh one or one with a due date still near closes, or a header-detected or hand-made loop is closed.
  it("closes a 20-day-old voice-note promise as stale and keeps a 2-day-old one and one due ahead", async () => {
    const old = await loop({ days: 20 });
    const fresh = await loop({ days: 2 });
    const dueAhead = await loop({ days: 20, due: ago(-5) });
    const dueJustPast = await loop({ days: 20, due: ago(1) });
    const dueLongPast = await loop({ days: 20, due: ago(4) });
    const oldDecision = await loop({ days: 12, type: "decision_pending" });
    const oldOwedToMe = await loop({ days: 12, type: "commitment_owed_to_me", kind: "mail" });
    const header = await loop({ days: 20, type: "unanswered_inbound", detector: "deterministic", kind: "mail" });
    // NOW is 08:00 UTC; seven days and two hours ago is still the day seven days back: the digest's 7-day reminder day.
    const reminderDay = await loop({ days: 7 + 2 / 24 });
    const eightDays = await loop({ days: 8 });
    const manual = await loop({ days: 20, detector: "manual" });

    await sweepLoops(e, SRC, NOW);

    expect(await state(old)).toEqual({ status: "stale", closed_by: "staleness", reply_check_reason: "older than 7 days with no follow-up" });
    for (const id of [oldDecision, oldOwedToMe, dueLongPast, eightDays]) expect((await state(id)).closed_by).toBe("staleness");
    for (const id of [fresh, dueAhead, dueJustPast, header, manual, reminderDay]) expect((await state(id)).status).toBe("open");
  });

  // Value: protects=the owner's Bring back; fails_when=the next sweep closes a loop the owner put back, or a newer
  // revision does not end the protection.
  it("keeps a loop the owner brought back open until a newer revision", async () => {
    const id = await loop({ days: 30 });
    await sweepLoops(e, SRC, NOW);
    expect((await state(id)).status).toBe("stale");
    expect(await reopenJudgedLoop(e, undefined, id)).not.toBeNull();
    await sweepLoops(e, SRC, NOW);
    expect((await state(id)).status).toBe("open");
    // A newer revision names it again, 10 days later than the owner's Bring back, and nothing follows it up.
    await e.query(`UPDATE open_loops SET last_activity_at = kept_at + interval '1 second' WHERE id = $1`, [id]);
    await sweepLoops(e, SRC, new Date(NOW.getTime() + 10 * DAY));
    expect((await state(id)).status).toBe("stale");
  });

  // Value: protects=preview before data changes; fails_when=the dry run closes anything, or its counts disagree with
  // what the real run closes.
  it("previews per type and kind with examples, writing nothing, then closes the same", async () => {
    const a = await loop({ days: 9 });
    const b = await loop({ days: 15, type: "decision_pending" });
    const before = (await e.query(`SELECT id, status, closed_by, updated_at FROM open_loops ORDER BY id`)).rows;
    const dry = await closeStaleExtracted(e, SRC, NOW, { dryRun: true });
    expect((await e.query(`SELECT id, status, closed_by, updated_at FROM open_loops ORDER BY id`)).rows).toEqual(before);
    expect(dry.days).toBe(7);
    expect(dry.closed).toBe(2);
    expect(dry.groups.map((g) => [g.loop_type, g.kind, g.count])).toEqual([["commitment_owed_by_me", "meeting", 1], ["decision_pending", "meeting", 1]]);
    expect(dry.groups[0]!.examples[0]).toMatchObject({ id: a, summary: expect.stringContaining("Answer Erik") });
    const real = await closeStaleExtracted(e, SRC, NOW);
    expect(real.closed).toBe(2);
    for (const id of [a, b]) expect((await state(id)).status).toBe("stale");
  });

  // Value: protects=the admin setting; fails_when=a longer window still closes a 9-day-old promise, or a bad value
  // turns the close off or into something else.
  it("follows the window setting, with 7 days for anything not a day count", async () => {
    expect(loopsFreshDays({ MEMRAIN_LOOPS_FRESH_DAYS: "14" })).toBe(14);
    for (const v of [undefined, "", "0", "-3", "abc", "1.5", "400"]) expect(loopsFreshDays({ MEMRAIN_LOOPS_FRESH_DAYS: v })).toBe(7);
    const id = await loop({ days: 9 });
    expect((await closeStaleExtracted(e, SRC, NOW, { days: 14 })).closed).toBe(0);
    expect((await state(id)).status).toBe("open");
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`loops freshness and a newer revision (${name})`, () => {
  // Value: protects=an item named again coming back as current; fails_when=a newer revision that names a stale promise
  // leaves it closed, or reopens it with its old activity so the next sweep closes it at once.
  it("reopens a stale promise as today when a newer revision of its page names it again", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "/mail" });
      const me = "me@example.com";
      const quote = "I will send you the pilot deck on Thursday.";
      const message = (ageDays: number, body: string, from = me, to = "ana@example.net") => ({
        id: `r${ageDays}${from}`, messageIdHeader: null, subject: "Pilot", from: { name: null, email: from }, to: [{ name: null, email: to }], cc: [],
        date: new Date(Date.now() - ageDays * DAY).toISOString(), bodyText: body, bodyHtml: null, attachments: [], listUnsubscribe: false, categories: [],
      });
      const store = async (messages: ReturnType<typeof message>[]) => {
        const page = renderMailThread({ service: "gmail", accountLabel: me }, { threadId: "pilot", messages });
        await putPage(db.storage, { slug: `mail/${page.slug}`, title: page.title, markdown_body: page.body, source_id: "mail", compiled_truth: page.truth });
        await recordLoopThread(e, { sourceId: "mail", slug: `mail/${page.slug}`, signals: page.loop! });
      };
      const llm = async () => ({
        text: JSON.stringify({ commitments: [{ direction: "owed_by_me", text: "Send the pilot deck", counterparty_name: "Ana", counterparty_email: "ana@example.net", due_iso: null, quote }], decisions_pending: [] }),
        modelId: "stub", usage: { inputTokens: 100, outputTokens: 20 },
      });
      await store([message(20, quote)]);
      await extractLoops(e, "mail", { llmFn: llm, kinds: ["mail"] });
      await sweepLoops(e, "mail");
      expect((await e.query(`SELECT status, closed_by FROM open_loops WHERE detector = 'llm_extract'`)).rows).toEqual([{ status: "stale", closed_by: "staleness" }]);

      await store([message(20, quote), message(19, "Any news on the deck?", "ana@example.net", me)]);
      await extractLoops(e, "mail", { llmFn: llm, kinds: ["mail"] });
      const row = (await e.query<{ status: string; closed_by: string | null; reply_check_reason: string | null; fresh: boolean }>(
        `SELECT status, closed_by, reply_check_reason, last_activity_at > now() - interval '1 hour' AS fresh FROM open_loops WHERE detector = 'llm_extract'`)).rows;
      expect(row).toEqual([{ status: "open", closed_by: null, reply_check_reason: null, fresh: true }]);
      await sweepLoops(e, "mail");
      expect((await e.query(`SELECT status FROM open_loops WHERE detector = 'llm_extract'`)).rows).toEqual([{ status: "open" }]);
    } finally {
      await db.close();
    }
  });
});

/**
 * The morning digest with the reply judge active (core/digest/content.ts,
 * core/loops/store.ts digestLoops): it lists only loops the judge found needed
 * for their current state, with the judge's reason; loops it will still check
 * are one count line, loops it cannot check now are listed as "not checked"; a
 * calendar event the owner declined or does not attend is left out. With the
 * judge's switch off everything shows as before.
 *
 * Value: protects=a digest that names only what needs the owner, says why, and
 * never invents urgency for unchecked loops, and every open loop showing when
 * the judge cannot run; fails_when=a loop without a "needed" verdict for its
 * current state is listed as checked, a new judge version hides one that has
 * it, the count line is missing, a declined or someone else's event is shown,
 * or a paused, unpaid or switched-off judge leaves loops hidden.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { ensureMemberSource } from "../src/core/member-sources.ts";
import { groupReads } from "./helpers/collections.ts";
import { seedGroup, seedGroupMember, seedMember } from "./helpers/member-seed.ts";
import { logSpend } from "../src/core/budget.ts";
import { listLoops } from "../src/core/loops/store.ts";
import { chatOwnerAccess } from "../src/core/chat/chat-access.ts";
import { digestItemLoops, formatDigest, ownerAttends, readDigest } from "../src/core/digest/content.ts";
import { REPLY_JUDGE_VERSION, replyJudgeActive } from "../src/core/loops/daemon.ts";
import { judgeReplyLoops } from "../src/core/loops/reply-judge.ts";
import type { LlmFn } from "../src/core/llm/haiku.ts";
import { setDaemonEnabled, pauseDaemon } from "../src/core/daemons/controls.ts";
import type { CalendarLoopSignals } from "../src/core/loops/signals.ts";

const BERLIN = "Europe/Berlin";
const DAY = "2026-12-18";
const JUDGE_ENV = { MEMRAIN_LOOPS_REPLY_JUDGE: "1", MEMRAIN_DAEMONS: "1", MEMRAIN_DAILY_BUDGET_USD: "5" } as const;
const NOTHING = { events: [], eventsTotal: 0, promises: [], promisesTotal: 0, waiting: [], waitingTotal: 0, unchecked: 0 };
const ref = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

describe("ownerAttends", () => {
  const ev = (extra: Partial<CalendarLoopSignals>): CalendarLoopSignals => ({
    v: 1, kind: "calendar", threadRef: "0123456789abcdef", title: "x", start: "2026-12-18T09:00:00.000Z", status: "confirmed",
    organizerMine: false, organizer: "Anna", organizerKey: null, myResponse: "accepted", ...extra,
  });
  it("keeps what the owner organizes or attends, drops a decline and someone else's event", () => {
    expect(ownerAttends(ev({}))).toBe(true);
    expect(ownerAttends(ev({ myResponse: "needsaction" }))).toBe(true);
    expect(ownerAttends(ev({ organizerMine: true, myResponse: null }))).toBe(true);
    expect(ownerAttends(ev({ organizer: null, myResponse: null }))).toBe(true);
    expect(ownerAttends(ev({ myResponse: "declined" }))).toBe(false);
    expect(ownerAttends(ev({ myResponse: null }))).toBe(false);
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`digest with the reply judge (${name})`, () => {
  const before = new Map(Object.keys(JUDGE_ENV).map((k) => [k, process.env[k]]));
  const setEnv = (env: Record<string, string | undefined>) => {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  beforeEach(() => setEnv(JUDGE_ENV));
  afterEach(() => setEnv(Object.fromEntries(before)));

  async function setup() {
    const db = await open();
    const e = db.storage.engine();
    await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "mail/" });
    await setDaemonEnabled(e, { daemon: "loops_reply_judge", enabled: true, by: "test" });
    let n = 0;
    const loop = async (summary: string, verdict: { check: string | null; key: "current" | "v1" | null; reason?: string }, type = "unanswered_inbound") => {
      const slug = `mail/t/${n}`;
      await putPage(db.storage, { slug, markdown_body: summary, title: summary, source_id: "mail", written_by: "connector-mail" });
      const r = await e.query<{ id: number }>(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, counterparty_label, opened_at, last_activity_at)
         VALUES ('mail', $1, $2, 'deterministic', 'mail', $3, $4, $5, '2026-12-16T09:00:00Z', '2026-12-16T09:00:00Z') RETURNING id`,
        // The label as loops/detect.ts writes it into the summary.
        [`k${n++}`, type, slug, summary, /^(?:Reply owed to|You promised) (.+?): "/.exec(summary)?.[1] ?? null],
      );
      const id = Number(r.rows[0]!.id);
      if (verdict.check !== null) {
        await e.query(
          `UPDATE open_loops SET reply_check = $2, reply_check_reason = $3,
                  reply_check_key = CASE WHEN $4 = 'current' THEN '${REPLY_JUDGE_VERSION}:' ELSE 'v1:' END || to_char(last_activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
            WHERE id = $1`,
          [id, verdict.check, verdict.reason ?? null, verdict.key],
        );
      }
      return id;
    };
    const event = async (key: string, title: string, extra: Record<string, unknown>) => {
      const slug = `calendar/acc/${ref(key)}`;
      await putPage(db.storage, { slug, markdown_body: title, title, source_id: "mail", written_by: "connector-calendar" });
      const signals = { v: 1, kind: "calendar", threadRef: ref(key), title, start: "2026-12-18T09:00:00.000Z", status: "confirmed", organizerMine: false, organizer: "Anna", organizerKey: null, myResponse: "accepted", ...extra };
      await e.query(
        `INSERT INTO loop_threads (page_slug, source_id, kind, thread_ref, signals, last_activity_at) VALUES ($1, 'mail', 'calendar', $2, $3::text::jsonb, '2026-12-18T09:00:00Z')`,
        [slug, ref(key), JSON.stringify(signals)],
      );
    };
    return { db, e, loop, event };
  }

  it("lists needed loops with their reason, counts unchecked ones, hides the rest, and drops declined and foreign events", async () => {
    const { db, e, loop, event } = await setup();
    try {
      const needed = await loop(`Reply owed to Cora: "Staging access"`, { check: "needed", key: "current", reason: "asks for staging access by Friday [evidence: mail/t/0]" });
      await loop(`Reply owed to Igor: "Website feedback"`, { check: null, key: null });
      const rita = await loop(`Reply owed to Rita: "Opportunity"`, { check: "needed", key: "v1", reason: "a person asks" });
      // Moved on since its verdict: that one was about an older message.
      const moved = await loop(`Reply owed to Olga: "Contract"`, { check: "needed", key: "current", reason: "OLD_STATE" });
      await e.query(`UPDATE open_loops SET last_activity_at = '2026-12-17T09:00:00Z' WHERE id = $1`, [moved]);
      const reopened = await loop(`Reply owed to Sam: "Invoice"`, { check: "needed", key: "current", reason: "reopened by the owner" });
      const promise = await loop(`You promised Dana: "Send the deck"`, { check: "needed", key: "current", reason: "deck not sent yet" }, "commitment_owed_by_me");
      await e.query(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, opened_at, last_activity_at)
         VALUES ('mail', 'manual:1', 'unanswered_inbound', 'manual', 'mail', 'mail/t/0', 'Call the notary back', '2026-12-17T09:00:00Z', '2026-12-17T09:00:00Z')`,
      );
      await event("standup", "STANDUP", {});
      await event("declined", "DECLINED_TALK", { myResponse: "declined" });
      await event("foreign", "COLLEAGUE_OFFSITE", { myResponse: null });
      await event("own", "FOCUS_TIME", { organizerMine: true, myResponse: null });

      const access = await chatOwnerAccess(e, "operator");
      const data = await readDigest(e, access, DAY, BERLIN, { reader: null });
      const text = formatDigest(data, DAY, BERLIN);
      // The busy day, whole: a verdict of an older judge for the current state stands; no evidence slug, the reopen as the reader's own act, the unchecked ones only counted,
      // no declined or foreign event.
      expect(text).toBe([
        "☀️ <b>Good morning.</b> 5 things wait for you · 2 meetings",
        "Friday, 18 December",
        "",
        "<b>🤝 Your promises</b>",
        "1. <b>Dana</b> — Send the deck",
        "<i>deck not sent yet · since 16 Dec</i>",
        "",
        "<b>✉️ Waiting on you</b>",
        "2. <b>Cora</b> — Staging access",
        "<i>asks for staging access by Friday · since 16 Dec</i>",
        "3. <b>Rita</b> — Opportunity",
        "<i>a person asks · since 16 Dec</i>",
        "4. <b>Sam</b> — Invoice",
        "<i>kept by you · since 16 Dec</i>",
        "5. Call the notary back",
        "<i>since 17 Dec</i>",
        "",
        "<b>📅 Today</b>",
        "10:00  FOCUS_TIME",
        "10:00  STANDUP · Anna",
        "",
        "<i>Plus 2 more I haven't checked yet.</i>",
        "",
        "That's everything. Have a good Friday.",
      ].join("\n"));
      expect(data).toMatchObject({ waitingTotal: 4, promisesTotal: 1, unchecked: 2, notChecked: 0, eventsTotal: 2 });
      const manual = Number((await e.query<{ id: number }>(`SELECT id FROM open_loops WHERE dedup_key = 'manual:1'`)).rows[0]!.id);
      expect(digestItemLoops(data).map((l) => l.id!).sort((a, b) => a - b)).toEqual([needed, rita, reopened, promise, manual].sort((a, b) => a - b));

      // A day whose open loops all wait on the judge still gets one honest line, never an urgent list.
      const only = formatDigest({ ...NOTHING, unchecked: 1 }, DAY, BERLIN);
      expect(only).toContain("1 thing may wait for you\n");
      expect(only).toContain("<i>1 thing I haven't checked yet.</i>");
      expect(formatDigest({ ...NOTHING, unchecked: 2, eventsTotal: 1, events: [{ at: `${DAY}T09:00:00.000Z`, allDay: false, title: "x", organizer: null }] }, DAY, BERLIN))
        .toContain("2 things may wait for you · 1 meeting\n");
      expect(formatDigest(NOTHING, DAY, BERLIN)).toContain("Nothing waits for you today.");

      // The down path: with the judge's switch off every open loop is listed, without reasons, marks or a count line.
      setEnv({ MEMRAIN_LOOPS_REPLY_JUDGE: undefined });
      const off = formatDigest(await readDigest(e, access, DAY, BERLIN, { reader: null }), DAY, BERLIN);
      expect(off).toContain("Website feedback");
      expect(off).toContain("Opportunity");
      expect(off).not.toContain("checked");
      expect(off).not.toContain("asks for staging access");
    } finally { await db.close(); }
  });

  // Value: protects=open work on a day the judge cannot check it; fails_when=a spent or zero cap, a paused source or a
  // daemon switched off leaves unchecked loops as a count under "Nothing waits for you", or a source the judge can
  // still check is listed; why_new=the case above has a judge that can run; seam=none
  it("lists unchecked loops as not checked where the judge cannot run, after the checked ones", async () => {
    const { db, e, loop } = await setup();
    try {
      await loop(`Reply owed to Igor: "Website feedback"`, { check: null, key: null });
      const access = await chatOwnerAccess(e, "operator");
      const read = async () => formatDigest(await readDigest(e, access, DAY, BERLIN, { reader: null }), DAY, BERLIN);
      expect(await read()).toContain("1 thing may wait for you\n");
      expect(await read()).not.toContain("Website feedback");
      const listed = [
        "☀️ <b>Good morning.</b> 1 thing may wait for you",
        "Friday, 18 December",
        "",
        "<b>✉️ Waiting on you</b>",
        "1. <b>Igor</b> — Website feedback",
        "<i>not checked · since 16 Dec</i>",
        "",
        "That's everything. Have a good Friday.",
      ].join("\n");
      for (const env of [{ MEMRAIN_DAILY_BUDGET_USD: "0" }, { MEMRAIN_DAILY_BUDGET_USD: undefined }, { MEMRAIN_DAEMONS: undefined }]) {
        setEnv(env);
        expect([env, await read()]).toEqual([env, listed]);
        setEnv(JUDGE_ENV);
      }
      await pauseDaemon(e, { daemon: "loops_reply_judge", sourceId: "mail", by: "test" });
      expect(await read()).toBe(listed);
      await e.query(`UPDATE daemon_controls SET paused = false`);
      expect(await read()).not.toBe(listed);
      await logSpend(e, { operation: "think", costUsd: 5, outcome: "ok" });
      expect(await read()).toBe(listed);

      await loop(`Reply owed to Cora: "Staging access"`, { check: "needed", key: "current", reason: "asks for access" });
      const both = await read();
      expect(both).toContain("1 thing waits for you, 1 more may\n");
      expect(both.indexOf("1. <b>Cora</b>")).toBeGreaterThan(0);
      expect(both.indexOf("2. <b>Igor</b>")).toBeGreaterThan(both.indexOf("1. <b>Cora</b>"));
    } finally { await db.close(); }
  });

  // Value: protects=a loop the judge asked about without an answer; fails_when=a failed call or the wait after an
  // unreadable one leaves it a count under "may wait"; why_new=the case above has a judge that cannot be asked; seam=none
  it("lists a loop as not checked after a failed or unreadable judge call, until one succeeds", async () => {
    const { db, e, loop } = await setup();
    try {
      await loop(`Reply owed to Igor: "Website feedback"`, { check: null, key: null });
      const access = await chatOwnerAccess(e, "operator");
      const read = async () => formatDigest(await readDigest(e, access, DAY, BERLIN, { reader: null }), DAY, BERLIN);
      const says = (text: string | Error): LlmFn => async () => {
        if (text instanceof Error) throw text;
        return { text, modelId: "stub", usage: { inputTokens: 10, outputTokens: 10 } };
      };
      expect(await read()).not.toContain("Website feedback");
      for (const answer of [new Error("model down"), "no idea"]) {
        expect(await judgeReplyLoops(e, "mail", { llmFn: says(answer) })).toMatchObject({ candidates: 1, errors: 1 });
        expect(await read()).toContain("1. <b>Igor</b> — Website feedback\n<i>not checked · since 16 Dec</i>");
      }
      await e.query(`UPDATE open_loops SET reply_checked_at = now() - interval '7 hours'`);
      expect(await judgeReplyLoops(e, "mail", { llmFn: says('{"needs_reply": true, "reason": "asks for feedback"}') })).toMatchObject({ judged: 1 });
      expect(await read()).toContain("<i>asks for feedback · since 16 Dec</i>");
    } finally { await db.close(); }
  });

  // Value: protects=what the owner's private pages say, which the judge may have read; fails_when=a member who shares or
  // holds the mailbox reads the judge's reason in their digest or in a list scoped to their sources; why_new=the other
  // cases read as the operator; seam=none
  it("shows the judge's reason only to the operator", async () => {
    const { db, e, loop } = await setup();
    try {
      await seedMember(e, "dana");
      await seedGroup(e, "staff");
      await groupReads(e, "staff", ["mail"]);
      await seedGroupMember(e, "staff", "dana");
      await loop(`Reply owed to Cora: "Staging access"`, { check: "needed", key: "current", reason: "PRIVATE_NOTE about her offer" });
      const undone = await loop(`Reply owed to Sam: "Invoice"`, { check: "needed", key: "current", reason: "reopened by the owner" });
      const read = async (key: string, reader: string | null) => formatDigest(await readDigest(e, await chatOwnerAccess(e, key), DAY, BERLIN, { reader }), DAY, BERLIN);
      expect(await read("operator", null)).toContain("<i>PRIVATE_NOTE about her offer · since 16 Dec</i>");
      const shared = await read("member:dana", "dana");
      expect(shared).toContain("1. <b>Cora</b> — Staging access\n<i>since 16 Dec</i>");
      expect(shared).not.toContain("kept by you");

      const reasons = async (scope: string[] | undefined) => (await listLoops(e, scope)).map((l) => [l.id === undone, l.reply_check, l.reply_check_reason]).sort();
      expect(await reasons(undefined)).toEqual([[false, "needed", "PRIVATE_NOTE about her offer"], [true, "needed", "reopened by the owner"]]);
      expect(await reasons(["mail"])).toEqual([[false, "needed", null], [true, "needed", "reopened by the owner"]]);

      // Dana's own mailbox: the judge read as them, from pages that may be closed to them since.
      const held = await ensureMemberSource(e, "dana", "mailbox");
      await putPage(db.storage, { slug: "dana/t/0", markdown_body: "x", title: "x", source_id: held, written_by: "connector-mail" });
      await e.query(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, counterparty_label, opened_at, last_activity_at, reply_check, reply_check_key, reply_check_reason)
         SELECT $1, 'own', loop_type, detector, kind, 'dana/t/0', 'Reply owed to Cora: "Own mailbox"', 'Cora', opened_at, last_activity_at, reply_check, reply_check_key, reply_check_reason
           FROM open_loops WHERE reply_check_reason LIKE 'PRIVATE_NOTE%'`, [held]);
      const own = await read("member:dana", "dana");
      expect(own).toContain("Own mailbox");
      expect(own).not.toContain("PRIVATE_NOTE");
    } finally { await db.close(); }
  });

  it("asks for verdicts only while the judge is switched on, enabled, not paused and within a daily cap", async () => {
    const { db, e } = await setup();
    try {
      const env = { ...JUDGE_ENV };
      await setDaemonEnabled(e, { daemon: "loops_reply_judge", enabled: false, by: "test" });
      expect(await replyJudgeActive(e, env)).toBe(false);
      await setDaemonEnabled(e, { daemon: "loops_reply_judge", enabled: true, by: "test" });
      expect(await replyJudgeActive(e, env)).toBe(true);
      expect(await replyJudgeActive(e, { ...env, MEMRAIN_LOOPS_REPLY_JUDGE: "0" })).toBe(false);
      expect(await replyJudgeActive(e, { ...env, MEMRAIN_DAEMONS_DISABLED: "loops_reply_judge" })).toBe(false);
      expect(await replyJudgeActive(e, { ...env, MEMRAIN_DAEMONS: undefined })).toBe(false);
      // Without a brain-wide cap the scheduler runs no paid daemon: nothing would ever be checked.
      expect(await replyJudgeActive(e, { ...env, MEMRAIN_DAILY_BUDGET_USD: undefined })).toBe(false);
      // A cap that pays for no question more: the brain's, the daemon's, the run's.
      expect(await replyJudgeActive(e, { ...env, MEMRAIN_DAILY_BUDGET_USD: "0" })).toBe(false);
      expect(await replyJudgeActive(e, { ...env, MEMRAIN_DAEMON_LOOPS_REPLY_JUDGE_MAX_USD_PER_RUN: "0" })).toBe(false);
      await logSpend(e, { operation: "loops-reply-judge", costUsd: 1, daemon: "loops_reply_judge", daemonSource: "mail", outcome: "ok" });
      expect(await replyJudgeActive(e, env)).toBe(false);
      expect(await replyJudgeActive(e, { ...env, MEMRAIN_DAEMON_LOOPS_REPLY_JUDGE_MAX_USD_PER_DAY: "2" })).toBe(true);
      await e.query(`DELETE FROM mcp_spend_log`);
      // One source paused stops the judge there only.
      await pauseDaemon(e, { daemon: "loops_reply_judge", sourceId: "mail", by: "test" });
      expect(await replyJudgeActive(e, env, "mail")).toBe(false);
      expect(await replyJudgeActive(e, env, "other")).toBe(true);
      await pauseDaemon(e, { daemon: "loops_reply_judge", by: "test" });
      expect(await replyJudgeActive(e, env)).toBe(false);
    } finally { await db.close(); }
  });
});

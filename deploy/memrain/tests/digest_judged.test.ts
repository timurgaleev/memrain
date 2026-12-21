/**
 * The morning digest with the reply judge active (core/digest/content.ts,
 * core/loops/store.ts digestLoops): it lists only loops the judge found needed
 * for their current state, with the judge's reason; loops not checked yet are
 * one count line; a calendar event the owner declined or does not attend is
 * left out. With the judge off everything shows as before.
 *
 * Value: protects=a digest that names only what needs the owner, says why, and
 * never invents urgency for unchecked loops, and the down path (judge off or
 * paused) showing every open loop again; fails_when=a loop without a current
 * "needed" verdict is listed, a stale v1 verdict counts as checked, the count
 * line is missing, a declined or someone else's event is shown, or turning the
 * judge off leaves loops hidden.
 */
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { chatOwnerAccess } from "../src/core/chat/chat-access.ts";
import { digestShownLoopIds, formatDigest, ownerAttends, readDigest } from "../src/core/digest/content.ts";
import { REPLY_JUDGE_VERSION, replyJudgeActive } from "../src/core/loops/daemon.ts";
import { setDaemonEnabled, pauseDaemon } from "../src/core/daemons/controls.ts";
import type { CalendarLoopSignals } from "../src/core/loops/signals.ts";

const BERLIN = "Europe/Berlin";
const DAY = "2026-12-18";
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
  async function setup() {
    const db = await open();
    const e = db.storage.engine();
    await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "mail/" });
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
      await loop(`Reply owed to Rita: "Opportunity"`, { check: "needed", key: "v1", reason: "a person asks" });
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
      const data = await readDigest(e, access, DAY, BERLIN, { judged: true });
      const text = formatDigest(data, DAY, BERLIN);
      // The busy day, whole: no evidence slug, the reopen as the reader's own act, the unchecked ones only counted,
      // no declined or foreign event.
      expect(text).toBe([
        "☀️ <b>Good morning.</b> 2 meetings · 4 things wait for you",
        "Friday, 18 December",
        "",
        "<b>📅 Today</b>",
        "10:00  FOCUS_TIME",
        "10:00  STANDUP · Anna",
        "",
        "<b>🤝 Your promises</b>",
        "1. <b>Dana</b> — Send the deck",
        "<i>deck not sent yet · since 16 Dec</i>",
        "",
        "<b>✉️ Waiting on you</b>",
        "2. <b>Cora</b> — Staging access",
        "<i>asks for staging access by Friday · since 16 Dec</i>",
        "3. <b>Sam</b> — Invoice",
        "<i>reopened by you · since 16 Dec</i>",
        "4. Call the notary back",
        "<i>since 17 Dec</i>",
        "",
        "<i>Plus 2 more I haven't checked yet.</i>",
        "",
        "That's everything. Have a good Friday.",
      ].join("\n"));
      expect(data).toMatchObject({ waitingTotal: 3, promisesTotal: 1, unchecked: 2, eventsTotal: 2 });
      const manual = Number((await e.query<{ id: number }>(`SELECT id FROM open_loops WHERE dedup_key = 'manual:1'`)).rows[0]!.id);
      expect(digestShownLoopIds(data).sort((a, b) => a - b)).toEqual([needed, reopened, promise, manual].sort((a, b) => a - b));

      // A day whose open loops all wait on the judge still gets one honest line, never an urgent list.
      const only = formatDigest({ events: [], eventsTotal: 0, promises: [], promisesTotal: 0, waiting: [], waitingTotal: 0, unchecked: 1 }, DAY, BERLIN);
      expect(only).toContain("Nothing waits for you\n");
      expect(only).toContain("<i>1 thing I haven't checked yet.</i>");
      expect(formatDigest({ events: [], eventsTotal: 0, promises: [], promisesTotal: 0, waiting: [], waitingTotal: 0, unchecked: 0 }, DAY, BERLIN))
        .toContain("Nothing waits for you today.");

      // The down path: with the judge off every open loop is listed again, without reasons or a count line.
      const off = formatDigest(await readDigest(e, access, DAY, BERLIN, { judged: false }), DAY, BERLIN);
      expect(off).toContain("Website feedback");
      expect(off).toContain("Opportunity");
      expect(off).not.toContain("haven't checked yet");
      expect(off).not.toContain("asks for staging access");
    } finally { await db.close(); }
  });

  it("asks for verdicts only while the judge is switched on, enabled and not paused", async () => {
    const { db, e } = await setup();
    try {
      const env = { MEMRAIN_LOOPS_REPLY_JUDGE: "1", MEMRAIN_DAEMONS: "1" };
      expect(await replyJudgeActive(e, env)).toBe(false);
      await setDaemonEnabled(e, { daemon: "loops_reply_judge", enabled: true, by: "test" });
      expect(await replyJudgeActive(e, env)).toBe(true);
      expect(await replyJudgeActive(e, { ...env, MEMRAIN_LOOPS_REPLY_JUDGE: "0" })).toBe(false);
      expect(await replyJudgeActive(e, { ...env, MEMRAIN_DAEMONS_DISABLED: "loops_reply_judge" })).toBe(false);
      expect(await replyJudgeActive(e, { MEMRAIN_LOOPS_REPLY_JUDGE: "1" })).toBe(false);
      await pauseDaemon(e, { daemon: "loops_reply_judge", by: "test" });
      expect(await replyJudgeActive(e, env)).toBe(false);
    } finally { await db.close(); }
  });
});

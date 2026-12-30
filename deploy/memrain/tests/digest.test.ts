/**
 * The morning digest on Telegram (core/digest/): who gets one, what it says
 * from what that person may read, and that each chat gets it once a day.
 * Value: protects=a person's digest naming only what that person may read, sent only to that person's chats, once per
 * day, members only after /digest on; fails_when=another member's or an owner-only row reaches a digest, a digest goes
 * to someone else's chat, a recorded send repeats, or a member gets one without opting in.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { groupReads } from "./helpers/collections.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import type { MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { ensureMemberSource } from "../src/core/member-sources.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { addRule } from "../src/core/folder-rules.ts";
import { chatOwnerAccess } from "../src/core/chat/chat-access.ts";
import { markConnected, saveBotToken, setBotSwitches } from "../src/core/telegram/store.ts";
import { REPLIES, TELEGRAM_MESSAGE_MAX } from "../src/core/telegram/reply.ts";
import { classifyTelegramMessage, runTelegramUpdateJob } from "../src/core/telegram/job.ts";
import { DeferJobError } from "../src/core/jobs/types.ts";
import { setDaemonEnabled } from "../src/core/daemons/controls.ts";
import { enqueueDueDaemons } from "../src/core/daemons/scheduler.ts";
import { dayWindow, displayName, formatDigest, itemParts, readDigest, type DigestData, type DigestLoop } from "../src/core/digest/content.ts";
import { digestTargets, digestWanted } from "../src/core/digest/daemon.ts";
import { digestState } from "../src/core/digest/state.ts";
import { registerDigestDaemon, runDigestJob, SendPacer, settleDelivery } from "../src/core/digest/job.ts";
import { seedGroup, seedGroupLeave, seedGroupMember, seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(120_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const TOKEN = "123456789:AAH-telegram-test-token_abcdefghijklmnop";
const ENV: NodeJS.ProcessEnv = { MEMRAIN_CONNECTOR_KEK: randomBytes(32).toString("base64"), MEMRAIN_DIGEST: "1" };
const BERLIN = "Europe/Berlin";
const DAY = "2026-12-11";
const WINDOW = `${DAY}T07:00@${BERLIN}`;
const noSleep = async () => {};
const fastPacer = () => new SendPacer(0, () => 0, noSleep);

interface Call { method: string; body: Record<string, unknown> }
/** A Bot API stand-in: each call takes the next scripted answer, then 200 ok. */
function fakeTelegram(script: Array<{ status: number; body: unknown }> = []) {
  const calls: Call[] = [];
  const fetch: FetchFn = async (url, init) => {
    const m = /^https:\/\/api\.telegram\.org\/bot[^/]+\/(\w+)$/.exec(url);
    if (!m) throw new Error("not the Telegram API");
    calls.push({ method: m[1]!, body: JSON.parse(String(init.body)) as Record<string, unknown> });
    const next = script.shift();
    return next ? Response.json(next.body, { status: next.status }) : Response.json({ ok: true, result: { message_id: calls.length } });
  };
  return { calls, fetch, sent: () => calls.filter((c) => c.method === "sendMessage") };
}

const ref = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

describe("digest text", () => {
  const loop = (summary: string, extra: Partial<DigestLoop> = {}): DigestLoop =>
    ({ summary, loopType: "commitment_owed_by_me", openedAt: "2026-12-09T09:00:00.000Z", dueAt: null, remind: false, ...extra });
  const empty: DigestData = { events: [], eventsTotal: 0, promises: [], promisesTotal: 0, waiting: [], waitingTotal: 0 };

  // Value: protects=an empty day still getting a short message (silence reads as a broken bot); fails_when=a day with
  // no event, promise or waiting item sends nothing or a long digest.
  it("an empty day gets a short message", () => {
    expect(formatDigest(empty, DAY, BERLIN)).toBe("☀️ <b>Good morning.</b> Nothing waits for you today.\nFriday, 11 December\n\nEnjoy the quiet.");
  });

  // Value: protects=a digest fitting one Telegram message, cut between whole items; fails_when=the text passes 4,096
  // characters, a cut leaves an open <b> or <i>, splits an item from its italic line, or keeps the closing line.
  it("is cut to one Telegram message, on whole items", () => {
    const promises = Array.from({ length: 60 }, (_, i) => loop(`Promised 😀 <b>report</b> ${i} `.padEnd(400, "&"), { remind: true }));
    const text = formatDigest({ ...empty, promises, promisesTotal: 60 }, DAY, BERLIN);
    expect(text.length).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX);
    expect(text.endsWith("\n…")).toBe(true);
    expect(text.startsWith("☀️ <b>Good morning.</b> 60 things wait for you\nFriday, 11 December")).toBe(true);
    expect(text).not.toContain("That's everything");
    for (const line of text.split("\n")) {
      for (const tag of ["b", "i"]) expect(line.split(`<${tag}>`).length).toBe(line.split(`</${tag}>`).length);
    }
    const lines = text.split("\n");
    const lastItem = lines.map((l) => /^\d+\. /.test(l)).lastIndexOf(true);
    expect(lines[lastItem + 1]).toMatch(/^<i>since .*<\/i>$/);
    expect(text).not.toContain("<b>report");
  });

  // Value: protects=mail text never becoming markup; fails_when=a name, subject, reason, event title or organizer
  // with <, >, & or " reaches Telegram unescaped.
  it("escapes outside text", () => {
    const evil = loop(`Reply owed to <script>x</script> & "Co" <a@b.de>: "Q&A <b>now</b>"`, {
      loopType: "unanswered_inbound", counterparty: `<script>x</script> & "Co" <a@b.de>`, reason: "says </i><b>urgent</b> & more",
    });
    const plain = loop(`Do <i>this</i> & "that"`, { loopType: "unanswered_inbound" });
    const events = [{ at: "2026-12-11T09:00:00.000Z", allDay: false, title: "<b>Board</b> & co", organizer: "\"Eve\" <e@x.de>" }];
    const text = formatDigest({ ...empty, events, eventsTotal: 1, waiting: [evil, plain], waitingTotal: 2 }, DAY, BERLIN);
    expect(text).toContain("1. <b>&lt;script&gt;x&lt;/script&gt; &amp; &quot;Co</b> — Q&amp;A &lt;b&gt;now&lt;/b&gt;\n<i>says &lt;/i&gt;&lt;b&gt;urgent&lt;/b&gt; &amp; more · since 9 Dec</i>");
    expect(text).toContain("2. Do &lt;i&gt;this&lt;/i&gt; &amp; &quot;that&quot;\n<i>since 9 Dec</i>");
    expect(text).toContain("10:00  &lt;b&gt;Board&lt;/b&gt; &amp; co · &quot;Eve&quot; &lt;e@x.de&gt;");
    expect(text).not.toContain("<script>");
  });

  // Value: protects=an item read as its person and subject; fails_when=the email address shows, a bare address shows
  // whole, or a loop without a counterparty loses its summary.
  it("names the person without the address", () => {
    expect(displayName("Jonas Paul Klatt <jpk@x.de>")).toBe("Jonas Paul Klatt");
    expect(displayName("\"Klatt, Jonas\" <jpk@x.de>")).toBe("Klatt, Jonas");
    expect(displayName("<jpk@x.de>")).toBe("jpk");
    expect(displayName("jpk@x.de")).toBe("jpk");
    expect(itemParts({ summary: `Reply owed to Jonas <j@x.de>: "Search Console"`, counterparty: "Jonas <j@x.de>" })).toEqual({ name: "Jonas", subject: "Search Console" });
    expect(itemParts({ summary: "Call the notary back", counterparty: null })).toBeNull();
    expect(itemParts({ summary: "Model wrote this", counterparty: "Jonas" })).toBeNull();
  });

  // Value: protects=a due day in another year being told from the one a few days away; fails_when=a promise due in a
  // year reads as due next week, or an overdue one from last winter as due soon.
  it("names the year of a due day half a year or more away in another year", () => {
    const due = (dueAt: string) => loop(`Due ${dueAt}`, { dueAt: `${dueAt}T00:00:00.000Z`, dueIsDate: true });
    const promises = [due("2027-12-31"), due("2027-01-08"), due("2025-12-30"), due("2026-01-05")];
    const text = formatDigest({ ...empty, promises, promisesTotal: 4 }, DAY, BERLIN);
    expect(text.match(/<i>.*due.*<\/i>/g)).toEqual(["<i>due 31 Dec 2027</i>", "<i>due 8 Jan</i>", "<i>was due 30 Dec 2025</i>", "<i>was due 5 Jan</i>"]);
  });

  // Value: protects=sections listing the top 5 with the rest counted, times in Berlin, a due date instead of the age,
  // and no "URGENT"; fails_when=more than 5 items are listed, the count is wrong, a time is shown in UTC, or a due day
  // is named wrong.
  it("lists the top 5 per section, Berlin times, due days", () => {
    const events = Array.from({ length: 7 }, (_, i) => ({ at: `2026-12-11T0${i + 1}:30:00.000Z`, allDay: false, title: `Meeting ${i}`, organizer: i === 0 ? "Anna" : null }));
    const rsvp = (who: string, title: string, dueAt: string) => loop(`RSVP owed to ${who}: "${title}"`, { loopType: "rsvp_owed", counterparty: who, dueAt });
    const waiting = [
      rsvp("Anna", "Board", "2026-12-11T15:00:00.000Z"),
      rsvp("Ben", "Offsite", "2026-12-12T15:00:00.000Z"),
      rsvp("Cleo", "Retro", "2026-12-14T09:00:00.000Z"),
      rsvp("Dirk", "Party", "2026-12-24T18:00:00.000Z"),
      loop("Reply owed to Carl: \"Contract\"", { loopType: "unanswered_inbound", counterparty: "Carl", openedAt: "2026-12-10T08:00:00.000Z" }),
    ];
    const text = formatDigest({ ...empty, events, eventsTotal: 7, waiting, waitingTotal: 6 }, DAY, BERLIN);
    expect(text.split("\n")[0]).toBe("☀️ <b>Good morning.</b> 6 things wait for you · 7 meetings");
    expect(text).toContain("<b>📅 Today</b>\n02:30  Meeting 0 · Anna\n03:30  Meeting 1");
    expect(text).toContain("06:30  Meeting 4\nand 2 more");
    expect(text).not.toContain("Meeting 5");
    expect(text).not.toContain("URGENT");
    expect(text).toContain("1. <b>Anna</b> — Board\n<i>asks for your answer · due today</i>");
    expect(text).toContain("2. <b>Ben</b> — Offsite\n<i>asks for your answer · due tomorrow</i>");
    expect(text).toContain("3. <b>Cleo</b> — Retro\n<i>asks for your answer · due Monday</i>");
    expect(text).toContain("4. <b>Dirk</b> — Party\n<i>asks for your answer · due 24 Dec</i>");
    expect(text).toContain("5. <b>Carl</b> — Contract\n<i>since 10 Dec</i>\nand 1 more");
    expect(text.endsWith("\n\nThat's everything. Have a good Friday.")).toBe(true);
  });

  // Value: protects=the first line, the one a notification previews, counting only what the message shows; fails_when=
  // a day with meetings only, or one reply only, reads wrong.
  it("meetings only, and one reply only", () => {
    const meetings = formatDigest({ ...empty, events: [{ at: "2026-12-11T00:00:00.000Z", allDay: true, title: "Offsite", organizer: null }], eventsTotal: 1 }, DAY, BERLIN);
    expect(meetings).toBe([
      "☀️ <b>Good morning.</b> Nothing waits for you · 1 meeting", "Friday, 11 December", "",
      "<b>📅 Today</b>", "All day  Offsite", "", "That's everything. Have a good Friday.",
    ].join("\n"));
    const reply = loop(`Reply owed to Jonas Paul Klatt <jpk@example.com>: "Search Console"`, {
      id: 7, loopType: "unanswered_inbound", counterparty: "Jonas Paul Klatt <jpk@example.com>", openedAt: "2026-12-10T08:00:00.000Z",
      reason: "asks whether you can grant Search Console access",
    });
    expect(formatDigest({ ...empty, waiting: [reply], waitingTotal: 1 }, DAY, BERLIN)).toBe([
      "☀️ <b>Good morning.</b> 1 thing waits for you", "Friday, 11 December", "",
      "<b>✉️ Waiting on you</b>", "1. <b>Jonas Paul Klatt</b> — Search Console",
      "<i>asks whether you can grant Search Console access · since 10 Dec</i>", "", "That's everything. Have a good Friday.",
    ].join("\n"));
  });

  // Value: protects=an all-day event shown as "all day", first, not as 01:00;
  // fails_when=an all-day event prints a Berlin clock time or sorts among the timed ones.
  it("shows all-day events as all day", () => {
    const events = [
      { at: "2026-12-11T07:00:00.000Z", allDay: false, title: "Standup", organizer: null },
      { at: "2026-12-11T00:00:00.000Z", allDay: true, title: "Holiday", organizer: null },
    ];
    const text = formatDigest({ ...empty, events: [events[1]!, events[0]!], eventsTotal: 2 }, DAY, BERLIN);
    expect(text).toContain("<b>📅 Today</b>\nAll day  Holiday\n08:00  Standup");
    expect(text).not.toContain("01:00");
  });

  // Value: protects=a Berlin day being 23 hours on the spring change and 25 on the autumn one; fails_when=a fixed UTC
  // offset or a 24-hour day decides what "today" is.
  it("Berlin day boundaries across DST", () => {
    expect(dayWindow("2026-03-29", BERLIN)).toEqual(["2026-03-28T23:00:00.000Z", "2026-03-29T22:00:00.000Z"]);
    expect(dayWindow("2026-10-25", BERLIN)).toEqual(["2026-10-24T22:00:00.000Z", "2026-10-25T23:00:00.000Z"]);
    expect(dayWindow("2026-07-01", BERLIN)).toEqual(["2026-06-30T22:00:00.000Z", "2026-07-01T22:00:00.000Z"]);
  });

  // Value: protects=sends of one bot spaced to at most 25 a second; fails_when=two waits return closer than 40 ms apart.
  it("paces sends to 25 a second", async () => {
    let t = 0;
    const at: number[] = [];
    const pacer = new SendPacer(40, () => t, async (ms) => { t += ms; });
    for (let i = 0; i < 60; i++) {
      await pacer.wait();
      at.push(t);
    }
    for (let i = 0; i + 25 < at.length; i++) expect(at[i + 25]! - at[i]!).toBeGreaterThanOrEqual(1000);
    expect(at.slice(0, 3)).toEqual([0, 40, 80]);
  });

  // Value: protects=/digest routing to the digest switch and nothing else; fails_when=/digest is saved as a note or an
  // unknown argument changes the setting.
  it("routes /digest", () => {
    expect(classifyTelegramMessage("/digest on", false)).toEqual({ kind: "digest", body: "on" });
    expect(classifyTelegramMessage("/digest@x_bot OFF", false)).toEqual({ kind: "digest", body: "off" });
    expect(classifyTelegramMessage("/digest", false)).toEqual({ kind: "digest", body: "" });
    expect(classifyTelegramMessage("/digest maybe", false)).toEqual({ kind: "help", body: "" });
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`digest (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  let bobMail = "";
  let n = 0;

  const loop = async (source: string, slug: string, summary: string, openedAt: string, type = "commitment_owed_by_me", dueAt: string | null = null) => {
    // Written by a connector, as loop pages are: a page a model wrote in a source with folder rules is held back.
    await putPage(db.storage, { slug, markdown_body: summary, title: summary, source_id: source, written_by: "connector-mail" });
    await e.query(
      `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, opened_at, last_activity_at, due_at)
       VALUES ($1, $2, $3, 'deterministic', 'mail', $4, $5, $6, $6, $7)`,
      [source, `k${n++}`, type, slug, summary, openedAt, dueAt],
    );
  };
  const event = async (source: string, key: string, title: string, start: string, extra: Record<string, unknown> = {}, body = title) => {
    const slug = `calendar/acc/${ref(key)}`;
    await putPage(db.storage, { slug, markdown_body: body, title, source_id: source, written_by: "connector-calendar" });
    const signals = { v: 1, kind: "calendar", threadRef: ref(key), title, start, status: "confirmed", organizerMine: false, organizer: "Anna", organizerKey: null, myResponse: "accepted", ...extra };
    const all = [start, ...((extra.occurrences as string[] | undefined) ?? [])].sort();
    await e.query(
      `INSERT INTO loop_threads (page_slug, source_id, kind, thread_ref, signals, last_activity_at) VALUES ($1, $2, 'calendar', $3, $4::text::jsonb, $5)`,
      [slug, source, ref(key), JSON.stringify(signals), all.at(-1)],
    );
  };
  const digestOf = async (key: string, day = DAY) => formatDigest(await readDigest(e, await chatOwnerAccess(e, key), day, BERLIN), day, BERLIN);
  const run = (key: string, tg = fakeTelegram(), extra: Record<string, unknown> = {}) =>
    runDigestJob(e, { daemon: "digest", sourceId: key, window: WINDOW, ...extra }, { env: ENV, fetch: tg.fetch, sleep: noSleep, pacer: fastPacer(), retryDelaysMs: [1, 1] });
  const delivery = async (recipient: string, chat: number) => (await e.query<{ state: string; attempts: number; unsure: number; error: string | null }>(
    `SELECT state, attempts, unsure, error FROM digest_deliveries WHERE recipient = $1 AND day = $2::date AND chat_id = $3`, [recipient, DAY, chat])).rows[0] ?? null;

  beforeAll(async () => {
    db = await open();
    e = db.storage.engine();
    for (const id of ["team", "secret", "person-ora", "person-alice", "person-bob", "person-dana"]) {
      await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
    }
    for (const m of ["ora", "alice", "bob", "dana"]) await seedMember(e, m, { personalSource: `person-${m}` }, OPS);
    await setOwner(e, "ora");
    await seedGroup(e, "staff");
    await groupReads(e, "staff", ["team"]);
    for (const m of ["alice", "bob"]) await seedGroupMember(e, "staff", m);
    await e.transaction(async (tx) => { bobMail = await ensureMemberSource(tx, "bob", "mailbox"); });
    await setSourceOwnerOnly(e, "secret", true);
    await addRule(e, { source: "team", prefix: "hr/", readers: ["member:bob"] }, { actor: "test", via: "cli" });
    await e.query(`INSERT INTO config (key, value) VALUES ('access.folder_rules_enabled', '1')`);

    await saveBotToken(e, TOKEN, "brain_bot", ENV);
    await markConnected(e, "a".repeat(64), "b".repeat(64));
    await setBotSwitches(e, { enabled: true });
    for (const [chat, member] of [[11, null], [21, "alice"], [31, "bob"], [41, "dana"]] as const) {
      await e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id, member_id, approved_at) VALUES ($1, 'approved', $2, $3, $4, now())`,
        [chat, `@c${chat}`, `l${chat}`, member]);
    }

    const at = "2026-12-09T09:00:00.000Z";
    await loop("person-ora", "notes/ora", "ORA_PRIVATE promise", at);
    await loop("secret", "notes/secret", "OWNER_SECRET promise", at);
    await loop("person-alice", "notes/alice", "ALICE_OWN promise", at);
    await loop("person-bob", "notes/bob", "BOB_PERSONAL promise", at);
    await loop(bobMail, "mail/bob", "BOB_MAIL promise", at);
    await loop("team", "team/plan", "TEAM_SHARED promise", at);
    await loop("team", "hr/salaries", "TEAM_HR promise", at);
    await event("team", "standup", "TEAM_STANDUP", "2026-12-11T08:30:00.000Z");
    await event("person-bob", "bob-dentist", "BOB_DENTIST", "2026-12-11T10:00:00.000Z");
  });
  afterAll(async () => {
    await db.close();
  });

  // Value: protects=each digest built from its reader's own read set: a member's personal and connector sources, an
  // owner-only source and a folder rule; fails_when=a member sees another member's personal or connector rows, an
  // owner-only row, or a row a folder rule closes to them, or the owner sees a member's private rows.
  it("reads only what each person may read", async () => {
    const all = ["ORA_PRIVATE", "OWNER_SECRET", "ALICE_OWN", "BOB_PERSONAL", "BOB_MAIL", "TEAM_SHARED", "TEAM_HR", "TEAM_STANDUP", "BOB_DENTIST"];
    const seen = async (key: string) => all.filter((w) => digestText.get(key)!.includes(w));
    const digestText = new Map<string, string>();
    for (const key of ["operator", "member:alice", "member:bob"]) digestText.set(key, await digestOf(key));
    expect(await seen("member:alice")).toEqual(["ALICE_OWN", "TEAM_SHARED", "TEAM_STANDUP"]);
    expect(await seen("member:bob")).toEqual(["BOB_PERSONAL", "BOB_MAIL", "TEAM_SHARED", "TEAM_HR", "TEAM_STANDUP", "BOB_DENTIST"]);
    expect(await seen("operator")).toEqual(["ORA_PRIVATE", "OWNER_SECRET", "TEAM_SHARED", "TEAM_STANDUP"]);
    expect(digestText.get("member:alice")).toContain("09:30  TEAM_STANDUP · Anna");
  });

  // Value: protects=members getting nothing until they opt in, and /digest on|off switching it for the person whatever
  // chat it comes from; fails_when=a member is a target by default, the command changes another person's setting, or
  // the owner's /digest off leaves the owner a target.
  it("members are off by default; /digest on and off", async () => {
    const targets = async () => (await digestTargets(e, ENV)).map((t) => t.sourceId);
    expect(await targets()).toEqual(["operator"]);
    expect(await digestTargets(e, {})).toEqual([]);
    expect(await run("member:alice")).toMatchObject({ skipped: "not_wanted" });

    const tg = fakeTelegram();
    let update = 7000;
    const say = (chat: string, member: string | null, text: string) =>
      runTelegramUpdateJob(db.storage, { update_id: update++, chat_id: chat, member_id: member, link_id: `l${chat}`, text }, { env: ENV, fetch: tg.fetch, sendRetryDelaysMs: [1] });
    await say("21", "alice", "/digest on");
    await say("31", "bob", "/digest on");
    expect(await targets()).toEqual(["member:alice", "member:bob", "operator"]);
    expect(await digestWanted(e, "dana")).toBe(false);
    await say("11", null, "/digest off");
    await say("31", "bob", "/digest off");
    await say("31", "bob", "/digest");
    expect(await targets()).toEqual(["member:alice"]);
    expect(tg.sent().map((c) => [c.body.chat_id, c.body.text])).toEqual([
      ["21", REPLIES.digestOn], ["31", REPLIES.digestOn], ["11", REPLIES.digestOff], ["31", REPLIES.digestOff], ["31", REPLIES.digestStatus(false)],
    ]);
    await say("11", null, "/digest on");
    await say("31", "bob", "/digest on");
    // A member's choice with the feature off says so.
    const off = fakeTelegram();
    await runTelegramUpdateJob(db.storage, { update_id: update++, chat_id: "41", member_id: "dana", link_id: "l41", text: "/digest on" }, { env: { ...ENV, MEMRAIN_DIGEST: "0" }, fetch: off.fetch, sendRetryDelaysMs: [1] });
    expect(off.sent()[0]!.body.text).toBe(REPLIES.digestOn + REPLIES.digestNotYet);
    await say("41", "dana", "/digest off");
  });

  // Value: protects=a digest going only to its person's own chats and once per chat per day, a retry or a caught-up run
  // sending only what is missing; fails_when=the owner's digest reaches a member chat or the reverse, or a recorded
  // send is sent again.
  it("sends to the person's own chats, once a day", async () => {
    const tg = fakeTelegram();
    expect(await run("operator", tg)).toMatchObject({ chats: { "11": "sent" } });
    expect(await run("member:alice", tg)).toMatchObject({ chats: { "21": "sent" } });
    expect(tg.sent().map((c) => c.body.chat_id)).toEqual(["11", "21"]);
    expect(String(tg.sent()[0]!.body.text)).toContain("ORA_PRIVATE");
    expect(String(tg.sent()[1]!.body.text)).not.toContain("ORA_PRIVATE");
    expect(String(tg.sent()[1]!.body.text)).toContain("ALICE_OWN");

    const again = fakeTelegram();
    expect(await run("operator", again)).toMatchObject({ chats: { "11": "already" } });
    expect(await run("member:alice", again)).toMatchObject({ chats: { "21": "already" } });
    expect(again.sent()).toEqual([]);
    expect(await delivery("operator", 11)).toEqual({ state: "sent", attempts: 1, unsure: 0, error: null });
    expect((await digestState(e, null, { ...ENV, MEMRAIN_DAEMONS: "1" })).last_sent_at).not.toBeNull();
  });

  // Value: protects=a send cut off between the call and its record being repeated once at most; fails_when=a chat
  // left `sending` is never sent again or is sent a third time.
  it("a crash between send and record resends once at most", async () => {
    // Bob's call went out and the run died before recording it.
    await e.query(`INSERT INTO digest_deliveries (recipient, day, chat_id, state, updated_at) VALUES ('member:bob', $1::date, 31, 'sending', now() - interval '5 minutes')`, [DAY]);
    const tg = fakeTelegram();
    expect(await run("member:bob", tg)).toMatchObject({ chats: { "31": "sent" } });
    expect(await delivery("member:bob", 31)).toEqual({ state: "sent", attempts: 2, unsure: 1, error: null });
    // Left `sending` again (another crash): two calls may have reached it, so no third.
    await e.query(`UPDATE digest_deliveries SET state = 'sending', sent_at = NULL, updated_at = now() - interval '5 minutes' WHERE recipient = 'member:bob' AND chat_id = 31`);
    expect(await run("member:bob", tg)).toMatchObject({ chats: { "31": "already" } });
    expect(tg.sent()).toHaveLength(1);
  });

  // Value: protects=a 429 waited out by its retry_after, and a long one handing the job back to the queue without
  // losing what was sent; fails_when=a 429 drops the digest, retries at once, or a deferred run sends twice.
  it("429 retry_after", async () => {
    const day = "2026-12-12";
    const window = `${day}T07:00@${BERLIN}`;
    const waits: number[] = [];
    const tg = fakeTelegram([{ status: 429, body: { ok: false, error_code: 429, parameters: { retry_after: 2 } } }]);
    const r = await runDigestJob(e, { sourceId: "operator", window }, { env: ENV, fetch: tg.fetch, sleep: async (ms) => { waits.push(ms); }, pacer: fastPacer() });
    expect(r).toMatchObject({ chats: { "11": "sent" } });
    expect(waits).toEqual([2000]);
    expect(tg.sent()).toHaveLength(2);

    const long = fakeTelegram([{ status: 429, body: { ok: false, error_code: 429, parameters: { retry_after: 120 } } }]);
    const deferred = await runDigestJob(e, { sourceId: "member:alice", window }, { env: ENV, fetch: long.fetch, sleep: noSleep, pacer: fastPacer() }).catch((x: unknown) => x);
    expect(deferred).toBeInstanceOf(DeferJobError);
    expect((await e.query(`SELECT state, error FROM digest_deliveries WHERE recipient = 'member:alice' AND day = $1::date`, [day])).rows)
      .toEqual([{ state: "failed", error: "telegram_rate_limited" }]);
    const later = fakeTelegram();
    expect(await runDigestJob(e, { sourceId: "member:alice", window }, { env: ENV, fetch: later.fetch, sleep: noSleep, pacer: fastPacer() }))
      .toMatchObject({ chats: { "21": "sent" } });
    expect(later.sent()).toHaveLength(1);
  });

  // Value: protects=a person with nothing today still getting the short message, recorded once with no items;
  // fails_when=an empty day sends nothing (reads as a broken bot), sends a long digest, or is not recorded.
  it("an empty day sends a short message", async () => {
    const tg = fakeTelegram();
    await e.query(`UPDATE members SET digest_opt_in = true WHERE id = 'dana'`);
    expect(await run("member:dana", tg)).toMatchObject({ items: 0, chats: { "41": "sent" } });
    expect(tg.sent().map((c) => [c.body.chat_id, c.body.parse_mode, c.body.reply_markup])).toEqual([["41", "HTML", undefined]]);
    expect(String(tg.sent()[0]!.body.text)).toContain("Nothing waits for you today.");
    expect(await delivery("member:dana", 41)).toEqual({ state: "sent", attempts: 1, unsure: 0, error: null });
    expect((await e.query(`SELECT items FROM digest_deliveries WHERE recipient = 'member:dana' AND day = $1::date`, [DAY])).rows).toEqual([{ items: 0 }]);
    await e.query(`UPDATE members SET digest_opt_in = false WHERE id = 'dana'`);
  });

  // Value: protects=a promise marked as a reminder on exactly the Berlin day it turns 3 and 7 days old, even outside the
  // top 5; fails_when=a reminder is missed, falls on 2 or 4 days, or a 4-day-old promise opened one second earlier is one.
  it("reminders at exactly 3 and 7 days", async () => {
    // Six older promises push the reminders out of the top 5.
    for (let i = 0; i < 6; i++) await loop("person-dana", `notes/old-${i}`, `OLD_${i} promise`, `2026-11-0${i + 1}T09:00:00.000Z`);
    await loop("person-dana", "notes/r3", "R3 promise", "2026-12-07T23:00:00.000Z");
    await loop("person-dana", "notes/r4", "R4 promise", "2026-12-07T22:59:59.000Z");
    await loop("person-dana", "notes/r7", "R7 promise", "2026-12-04T12:00:00.000Z");
    await loop("person-dana", "notes/r2", "R2 promise", "2026-12-09T09:00:00.000Z");
    const text = await digestOf("member:dana");
    expect(text).toContain("2. R3 promise\n<i>since 8 Dec</i>");
    expect(text).toContain("1. R7 promise\n<i>since 4 Dec</i>");
    expect(text).not.toContain("R4 promise");
    expect(text).not.toContain("R2 promise");
    // Seven numbered items at most, the two reminders first.
    expect(text).toContain("and 3 more");
    expect(text).toContain("\n7. ");
    expect(text).not.toContain("\n8. ");
    expect(text).toContain("3. OLD_0 promise");
  });

  // Value: protects=today's calendar being the Berlin day, a series counted by today's occurrence and a cancelled event
  // left out; fails_when=an event of the next Berlin day (still today in UTC) is listed, an occurrence today is missed, or
  // a cancelled event shows.
  it("calendar follows the Berlin day across DST", async () => {
    await event("person-dana", "late", "AUTUMN_LATE", "2026-10-25T22:30:00.000Z");
    await event("person-dana", "next", "AUTUMN_NEXT_DAY", "2026-10-25T23:00:00.000Z");
    await event("person-dana", "series", "AUTUMN_SERIES", "2026-10-01T07:00:00.000Z", { occurrences: ["2026-10-24T21:59:00.000Z", "2026-10-25T08:00:00.000Z"] });
    await event("person-dana", "gone", "AUTUMN_CANCELLED", "2026-10-25T09:00:00.000Z", { status: "cancelled" });
    await event("person-dana", "spring", "SPRING_MIDNIGHT", "2026-03-29T22:00:00.000Z");
    const autumn = await digestOf("member:dana", "2026-10-25");
    expect(autumn).toContain("09:00  AUTUMN_SERIES");
    expect(autumn).toContain("23:30  AUTUMN_LATE");
    expect(autumn).not.toContain("AUTUMN_NEXT_DAY");
    expect(autumn).not.toContain("AUTUMN_CANCELLED");
    expect(autumn.indexOf("AUTUMN_SERIES")).toBeLessThan(autumn.indexOf("AUTUMN_LATE"));
    expect(await digestOf("member:dana", "2026-03-29")).not.toContain("SPRING_MIDNIGHT");
    expect(await digestOf("member:dana", "2026-03-30")).toContain("00:00  SPRING_MIDNIGHT");
  });

  // Value: protects=an all-day event and a due date being the same day in every time zone, and a meeting at 00:00 UTC
  // staying a meeting; fails_when=New York is shown tomorrow's holiday today, or "due today" a day early, or a call at
  // 00:00 UTC reads "All day"; why_new=the Berlin case above has timed events only; seam=none
  it("a date is the same day in New York, Berlin and Auckland; a meeting at midnight UTC keeps its time", async () => {
    const day = "2026-11-10";
    const midnight = `${day}T00:00:00.000Z`;
    const next = "2026-11-11T00:00:00.000Z";
    const page = (when: string) => `# X\n\nCalendar event · confirmed\n\nWhen: ${when}\n\nWhen: ${when.includes("T") ? day : midnight}`;
    await event("person-dana", "holiday", "HOLIDAY_NEW", midnight, { allDay: true });
    await event("person-dana", "holiday-old", "HOLIDAY_OLD", midnight, {}, page(`${day} to 2026-11-11`));
    await event("person-dana", "holiday-next", "HOLIDAY_NEXT", next, { allDay: true });
    await event("person-dana", "holiday-series", "HOLIDAY_SERIES", "2026-11-03T00:00:00.000Z", { allDay: true, occurrences: [midnight, "2026-11-17T00:00:00.000Z"] });
    await event("person-dana", "call", "CALL_NEW", next, { allDay: false });
    await event("person-dana", "call-old", "CALL_OLD", next, {}, page(`${next} to 2026-11-11T01:00:00.000Z`));
    const read = async (tz: string) => formatDigest(await readDigest(e, await chatOwnerAccess(e, "member:dana"), day, tz), day, tz).split("\n").filter((l) => /_(?:NEW|OLD|NEXT|SERIES|DUE)/.test(l));
    const holidays = ["All day  HOLIDAY_NEW · Anna", "All day  HOLIDAY_OLD · Anna", "All day  HOLIDAY_SERIES · Anna"];
    expect(await read("America/New_York")).toEqual([...holidays, "19:00  CALL_NEW · Anna", "19:00  CALL_OLD · Anna"]);
    expect(await read(BERLIN)).toEqual(holidays);
    expect(await read("Pacific/Auckland")).toEqual(holidays);

    await loop("person-dana", "notes/dana-due", "INVOICE promise", "2026-11-09T09:00:00.000Z", "commitment_owed_by_me", midnight);
    await loop("person-dana", "notes/dana-call", "TIMED promise", "2026-11-09T09:00:00.000Z", "commitment_owed_by_me", next);
    await e.query(`UPDATE open_loops SET detector = 'llm_extract' WHERE summary = 'INVOICE promise'`);
    try {
      const due = async (tz: string) => formatDigest(await readDigest(e, await chatOwnerAccess(e, "member:dana"), day, tz), day, tz).split("\n")
        .flatMap((l, i, all) => (/(?:INVOICE|TIMED) promise/.test(l) && all[i + 1] ? [`${l.replace(/^\d+\. /, "")}: ${all[i + 1]!.replace(/<[^>]*>/g, "")}`] : []));
      expect(await due("America/New_York")).toEqual(["INVOICE promise: due today", "TIMED promise: due today"]);
      expect(await due(BERLIN)).toEqual(["INVOICE promise: due today", "TIMED promise: due tomorrow"]);
    } finally {
      await e.query(`DELETE FROM open_loops WHERE source_id = 'person-dana'`);
    }
  });

  // Value: protects=an outcome recorded only on a row still `sending`; fails_when=a late "failed" overwrites a chat
  // another run already recorded as sent, so a later run sends it again.
  it("settles only a sending row", async () => {
    const d = { recipient: "operator", day: "2026-12-20", chatId: "11", items: 1 };
    await e.query(`INSERT INTO digest_deliveries (recipient, day, chat_id, state, sent_at) VALUES ('operator', '2026-12-20', 11, 'sent', now())`);
    await settleDelivery(e, d, "failed", "telegram_forbidden");
    expect((await e.query(`SELECT state, error FROM digest_deliveries WHERE day = '2026-12-20'`)).rows).toEqual([{ state: "sent", error: null }]);
    expect(await runDigestJob(e, { sourceId: "operator", window: `2026-12-20T07:00@${BERLIN}` }, { env: ENV, fetch: fakeTelegram().fetch, sleep: noSleep, pacer: fastPacer() }))
      .toMatchObject({ chats: { "11": "already" } });
  });

  // Value: protects=a chat Telegram may already have reached; fails_when=a call of unknown outcome stays `sending`, or a
  // later run of the day sends it again; why_new=the crash case has no outcome at all; seam=none
  it("ends a call of unknown outcome as uncertain and never repeats it that day", async () => {
    const day = "2026-12-19";
    const window = `${day}T07:00@${BERLIN}`;
    const tg = fakeTelegram([{ status: 502, body: { ok: false, error_code: 502 } }]);
    const go = () => runDigestJob(e, { sourceId: "operator", window }, { env: ENV, fetch: tg.fetch, sleep: noSleep, pacer: fastPacer() });
    expect(await go()).toMatchObject({ chats: { "11": "unsure" } });
    expect((await e.query(`SELECT state, error FROM digest_deliveries WHERE day = $1::date`, [day])).rows).toEqual([{ state: "failed", error: "uncertain" }]);
    await e.query(`UPDATE digest_deliveries SET updated_at = now() - interval '5 minutes' WHERE day = $1::date`, [day]);
    expect(await go()).toMatchObject({ chats: { "11": "already" } });
    expect(tg.sent()).toHaveLength(1);
  });

  // Value: protects=a run stopped by a shutdown sending nothing further; fails_when=an aborted run keeps sending.
  it("stops when the job is aborted", async () => {
    const stop = new AbortController();
    stop.abort();
    const tg = fakeTelegram();
    const r = await runDigestJob(e, { sourceId: "operator", window: `2026-12-21T07:00@${BERLIN}` }, { env: ENV, fetch: tg.fetch, sleep: noSleep, pacer: fastPacer() }, stop.signal)
      .catch((x: unknown) => x);
    expect(r).toBeInstanceOf(Error);
    expect(tg.sent()).toEqual([]);
    expect((await e.query(`SELECT 1 FROM digest_deliveries WHERE day = '2026-12-21'`)).rows).toEqual([]);
  });

  // Value: protects="and N more" counting only rows the reader may see, and a member never getting a diary page's
  // loop; fails_when=rows hidden by owner-only lineage are counted in a member's digest, or a diary loop reaches a
  // member while the owner still sees it.
  it("counts only what the reader may see; no diary for members", async () => {
    for (let i = 0; i < 5; i++) await loop("person-alice", `notes/a-old-${i}`, `A_OLD_${i} promise`, `2026-11-0${i + 1}T09:00:00.000Z`);
    for (const slug of ["team/derived-1", "team/derived-2"]) {
      await loop("team", slug, `HIDDEN ${slug} promise`, "2026-12-10T09:00:00.000Z");
      await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', $1, 'secret')`, [slug]);
    }
    await loop("team", "life/diary/2026-12-01", "DIARY promise", "2026-12-01T09:00:00.000Z");
    const alice = await digestOf("member:alice");
    expect(alice).not.toContain("HIDDEN");
    expect(alice).not.toContain("DIARY");
    // Visible: five A_OLD, then ALICE_OWN and TEAM_SHARED: seven, and nothing counted beyond them.
    expect(alice).toContain("7 things wait for you");
    for (const own of ["A_OLD_4", "ALICE_OWN", "TEAM_SHARED"]) expect(alice).toContain(`${own} promise`);
    expect(alice).not.toMatch(/and \d+ more/);
    const owner = await digestOf("operator");
    expect(owner).toContain("DIARY promise");
  });

  // Value: protects=each chat's digest built from the person's access at its own send; fails_when=a source taken away
  // while the first chat was sent still reaches the person's second chat.
  it("a read taken away mid-run does not reach the next chat", async () => {
    await e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id, member_id, approved_at) VALUES (22, 'approved', '@c22', 'l22', 'alice', now())`);
    // The oldest open promise, so it heads the list while alice may read the team source.
    await loop("team", "team/early", "TEAM_EARLY promise", "2026-01-01T09:00:00.000Z");
    const calls: string[] = [];
    let revoked = false;
    const fetch: FetchFn = async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { chat_id: string; text: string };
      calls.push(`${body.chat_id}:${body.text.includes("TEAM_EARLY")}`);
      if (!revoked) {
        revoked = true;
        await seedGroupLeave(e, "staff", "alice");
      }
      return Response.json({ ok: true, result: { message_id: calls.length } });
    };
    try {
      const r = await runDigestJob(e, { sourceId: "member:alice", window: `2026-12-22T07:00@${BERLIN}` }, { env: ENV, fetch, sleep: noSleep, pacer: fastPacer() });
      expect(r).toMatchObject({ chats: { "21": "sent", "22": "sent" } });
      expect(calls).toEqual(["21:true", "22:false"]);
    } finally {
      await seedGroupMember(e, "staff", "alice");
      await e.query(`DELETE FROM telegram_chats WHERE chat_id = 22`);
    }
  });

  // Value: protects=the send checks made after the pacing wait; fails_when=a person who opts out while a send waits
  // for its pacing slot still gets that send.
  it("an opt-out during the pacing wait stops that chat's send", async () => {
    await e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id, member_id, approved_at) VALUES (22, 'approved', '@c22', 'l22', 'alice', now())`);
    let waits = 0;
    class OptOutOnSecondWait extends SendPacer {
      override async wait(): Promise<void> {
        if (++waits === 2) await e.query(`UPDATE members SET digest_opt_in = false WHERE id = 'alice'`);
      }
    }
    const tg = fakeTelegram();
    try {
      const r = await runDigestJob(e, { sourceId: "member:alice", window: `2026-12-23T07:00@${BERLIN}` },
        { env: ENV, fetch: tg.fetch, sleep: noSleep, pacer: new OptOutOnSecondWait(0) });
      expect(r).toMatchObject({ chats: { "21": "sent", "22": "revoked" } });
      expect(tg.sent().map((c) => c.body.chat_id)).toEqual(["21"]);
      expect((await e.query(`SELECT chat_id::text AS chat FROM digest_deliveries WHERE day = '2026-12-23'`)).rows).toEqual([{ chat: "21" }]);
    } finally {
      await e.query(`UPDATE members SET digest_opt_in = true WHERE id = 'alice'`);
      await e.query(`DELETE FROM telegram_chats WHERE chat_id = 22`);
    }
  });

  // Value: protects=rows the reader may not see never pushing visible ones out of the digest or its count; fails_when=
  // 250 owner-only-derived promises ranked first leave 3 visible ones unlisted, or are counted.
  it("hidden rows do not crowd out visible ones", async () => {
    await registerSource(e, { id: "person-erin", kind: "vault", pathPrefix: "/person-erin" });
    await seedMember(e, "erin", { personalSource: "person-erin" }, OPS);
    for (let i = 0; i < 250; i++) {
      const slug = `notes/erin-hidden-${i}`;
      await loop("person-erin", slug, `HIDDEN_${i} promise`, new Date(Date.parse("2026-10-01T00:00:00Z") + i * 60_000).toISOString());
      await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', $1, 'secret')`, [slug]);
    }
    for (const k of [1, 2, 3]) await loop("person-erin", `notes/erin-${k}`, `ERIN_${k} promise`, `2026-12-0${k}T09:00:00.000Z`);
    const text = await digestOf("member:erin");
    for (const k of [1, 2, 3]) expect(text).toContain(`ERIN_${k} promise`);
    expect(text).not.toContain("HIDDEN_");
    expect(text).not.toContain("more");
  });

  // Value: protects=one digest per person per morning from the scheduler, a restart inside the catch-up age catching
  // up once and one past it skipping the day; fails_when=a person is queued twice for one morning, a restart at 09:00
  // misses the digest, or a 13:30 restart sends a stale one.
  it("one run per person per day, restart catch-up", async () => {
    registerDigestDaemon(e, { env: ENV, fetch: fakeTelegram().fetch, sleep: noSleep, pacer: fastPacer() });
    await setDaemonEnabled(e, { daemon: "digest", by: "test", enabled: true });
    const env = { ...ENV, MEMRAIN_DAEMONS: "1" };
    const prev = process.env.MEMRAIN_DIGEST;
    process.env.MEMRAIN_DIGEST = "1";
    const digestRuns = async (at: string) => (await enqueueDueDaemons(e, new Date(at), { env, log: () => {} }))
      .filter((r) => r.daemon === "digest").map((r) => [r.sourceId, r.outcome]);
    try {
      // Down from 06:00 to 09:00 Berlin: the first tick queues the 07:00 window, once per person.
      expect(await digestRuns("2026-12-13T08:00:00Z")).toEqual([["member:alice", "queued"], ["member:bob", "queued"], ["operator", "queued"]]);
      expect(await digestRuns("2026-12-13T08:01:00Z")).toEqual([["member:alice", "already_queued"], ["member:bob", "already_queued"], ["operator", "already_queued"]]);
      // The window record lost (a restart mid-tick): the job id still holds the morning.
      await e.query(`UPDATE daemon_controls SET last_window = NULL WHERE daemon = 'digest'`);
      expect(await digestRuns("2026-12-13T08:02:00Z")).toEqual([["member:alice", "already_queued"], ["member:bob", "already_queued"], ["operator", "already_queued"]]);
      const ids = (await e.query<{ id: string }>(`SELECT id FROM jobs WHERE kind = 'digest' ORDER BY id`)).rows.map((r) => r.id);
      expect(ids).toEqual(["daemon:digest:member:alice:2026-12-13T07:00@Europe/Berlin", "daemon:digest:member:bob:2026-12-13T07:00@Europe/Berlin", "daemon:digest:operator:2026-12-13T07:00@Europe/Berlin"]);
      // Down until 13:30 Berlin the next day: the 07:00 window is past the 6 h catch-up age.
      expect(await digestRuns("2026-12-14T12:30:00Z")).toEqual([["member:alice", "window_too_old"], ["member:bob", "window_too_old"], ["operator", "window_too_old"]]);
    } finally {
      if (prev === undefined) delete process.env.MEMRAIN_DIGEST;
      else process.env.MEMRAIN_DIGEST = prev;
    }
  });
});

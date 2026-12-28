/**
 * Microsoft Teams end to end, on both engines, through the real runtime,
 * sync engine and renderers against a fake Graph: Teams chats land as
 * untrusted chat pages in their own chat source, transcripts as meeting
 * pages in their own meeting source, each with meeting credentials removed;
 * a transcript page links the calendar event page by its slug; and a second
 * run does not read a stored transcript again. A longer history chosen after
 * the first sync loads what lies before it beside the live cursor, which stays
 * as it was. No request leaves the process.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { OWNER_MEMBER_KEY } from "../src/core/brain-owner.ts";
import { registerSource } from "../src/core/sources.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import type { Storage } from "../src/core/storage.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, setAccountEnabled, storeCredential } from "../src/core/connectors/accounts.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { runConnectorSync } from "../src/core/connectors/sync-engine.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { microsoftProvider } from "../src/core/connectors/microsoft/provider.ts";
import { calendarEventSlug, TEAMS_TRANSCRIPTS_STREAM } from "../src/core/connectors/microsoft/teams-transcripts.ts";
import { accountRef, PROVIDER_USER_ID, REF_SCOPE, shortHash } from "../src/core/connectors/model.ts";
import { olderStream } from "../src/core/connectors/older.ts";
import { parseTeamsChatCursor, TEAMS_CHAT_STREAM } from "../src/core/connectors/microsoft/teams-chat.ts";
import { readCursor, writeCursor } from "../src/core/connectors/sync-store.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { deterministicEmbed } from "./det-embed.ts";

setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const OWNER = "owner@example.test";
const T0 = Date.parse("2026-11-16T10:00:00Z");
const ACCESS = ["acc", "ess", "-teams-e2e"].join("");
const REFRESH = ["ref", "resh", "-teams-e2e"].join("");
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "00000000-0000-4000-8000-00000000c11e",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-ms-client-secret-value",
};
const CHAT = "19:chat-e2e@thread.v2";
const TRANSCRIPT_SCOPES = ["Calendars.Read", "OnlineMeetings.Read", "OnlineMeetingTranscript.Read.All"];
const JOIN = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_e2e%40thread.v2/0?context=%7b%7d";

const message = (id: string, created: string, text: string) => ({
  id, messageType: "message", createdDateTime: created, lastModifiedDateTime: created, deletedDateTime: null, replyToId: null,
  from: { user: { id: "user-ada", displayName: "Ada" }, application: null }, body: { contentType: "text", content: text },
});

function fakeGraph(paths: string[]): FetchFn {
  return async (raw) => {
    const url = new URL(raw);
    paths.push(url.pathname);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    switch (url.pathname) {
      case "/v1.0/me/chats":
        return json({ value: [{ id: CHAT, chatType: "group", topic: "Budget", lastMessagePreview: { createdDateTime: "2026-11-16T09:00:00.000Z" } }] });
      case `/v1.0/chats/${encodeURIComponent(CHAT)}/messages`:
        return json({ value: [message("m1", "2026-11-16T09:00:00.000Z", "Dial in, Passcode: 739215")] });
      case "/v1.0/me/calendarView":
        return json({
          value: [{
            id: "ev-1", iCalUId: "ical-e2e", subject: "Budget review", type: "singleInstance", isCancelled: false,
            start: { dateTime: "2026-11-15T14:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-11-15T15:00:00.0000000", timeZone: "UTC" },
            onlineMeeting: { joinUrl: JOIN }, organizer: { emailAddress: { name: "Ada", address: "ada@example.test" } }, attendees: [],
          }],
        });
      case "/v1.0/me/onlineMeetings":
        return json({ value: [{ id: "meeting-e2e" }] });
      case "/v1.0/me/onlineMeetings/meeting-e2e/transcripts":
        return json({ value: [{ id: "tr-e2e", createdDateTime: "2026-11-15T14:01:00Z", endDateTime: "2026-11-15T14:59:00Z" }] });
      case "/v1.0/me/onlineMeetings/meeting-e2e/transcripts/tr-e2e/content":
        return new Response("WEBVTT\n\n00:00:01.000 --> 00:00:04.000\n<v Ada>Numbers look fine, Passcode: 739215</v>\n", { status: 200, headers: { "content-type": "text/vtt" } });
      default:
        throw new Error(`unexpected request ${url.pathname}`);
    }
  };
}

/** Connect Microsoft accounts of OWNER and sync them against the fake Graph; each request's path goes to `paths`. */
function teamsWorld(storage: Storage, paths: string[], fetch: FetchFn = fakeGraph(paths)) {
  const e = storage.engine();
  const providers = new ProviderRegistry();
  providers.register(microsoftProvider());
  const run = async (accountId: string, now = T0, env: NodeJS.ProcessEnv = {}) => {
    const rt = connectorRuntime(storage, {
      kek, providers, fetch, env: { ...ENV, ...env }, now: () => now, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t),
    });
    const loaded = (await rt.loadAccount(accountId))!;
    return runConnectorSync(storage, loaded, rt.depsFor(loaded));
  };
  const connect = async (sourceId: string, service: string, scopes: string[], config: Record<string, unknown> = {}) => {
    const account = await createAccount(e, {
      sourceId, provider: "microsoft", services: [service], principalRef: "admin:operator", accountLabel: OWNER, config: { [PROVIDER_USER_ID]: "user-self", ...config },
    });
    await storeCredential(e, kek, account, { access_token: ACCESS, refresh_token: REFRESH }, { scopes: [...scopes, "User.Read", "offline_access"], expiresAt: new Date(T0 + 3_000_000) });
    await setAccountEnabled(e, account.id, true);
    return account.id;
  };
  return { run, connect };
}

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`Teams connector (${name})`, () => {
  it("writes chats and transcripts into their own sources, redacted, the transcript linked to its calendar event", async () => {
    const db = await open();
    try {
      const e: Engine = db.storage.engine();
      await registerSource(e, { id: "work-teams", kind: "chat", pathPrefix: "chat/" });
      await registerSource(e, { id: "work-transcripts", kind: "meeting", pathPrefix: "meeting/" });
      const paths: string[] = [];
      const { run, connect } = teamsWorld(db.storage, paths);

      const chatAccount = await connect("work-teams", "teams_chat", ["Chat.Read"]);
      expect((await run(chatAccount)).status).toBe("success");
      const chatPages = (await e.query<{ slug: string; type: string; source_id: string; compiled_truth: string; body: string }>(
        `SELECT slug, type, source_id, compiled_truth::text AS compiled_truth, markdown_body AS body FROM pages WHERE source_id = 'work-teams' AND deleted_at IS NULL`,
      )).rows;
      expect(chatPages).toHaveLength(1);
      expect(chatPages[0]!.type).toBe("connector-chat");
      expect(chatPages[0]!.compiled_truth).toContain("untrusted");
      expect(chatPages[0]!.body).not.toContain("739215");
      // The day's first message, in the form Microsoft documents for a message in a chat.
      const url = (await e.query<{ url: string }>(`SELECT source_url AS url FROM connector_items WHERE page_slug = $1`, [chatPages[0]!.slug])).rows[0]!.url;
      expect(url).toMatch(/^https:\/\/teams\.microsoft\.com\/l\/message\/[^/?]+\/[^/?]+\?context=/);
      expect(new URL(url).searchParams.get("context")).toBe('{"contextType":"chat"}');

      const txAccount = await connect("work-transcripts", "teams_transcripts", ["Calendars.Read", "OnlineMeetings.Read", "OnlineMeetingTranscript.Read.All"]);
      expect((await run(txAccount)).status).toBe("success");
      const meeting = (await e.query<{ slug: string; type: string; body: string; compiled_truth: string }>(
        `SELECT slug, type, markdown_body AS body, compiled_truth::text AS compiled_truth FROM pages WHERE source_id = 'work-transcripts' AND deleted_at IS NULL`,
      )).rows;
      expect(meeting).toHaveLength(1);
      expect(meeting[0]!.type).toBe("connector-meeting");
      expect(meeting[0]!.body).toContain("Ada: Numbers look fine");
      expect(meeting[0]!.body).not.toContain("739215");
      const eventSlug = calendarEventSlug(OWNER, "ical-e2e");
      expect(meeting[0]!.compiled_truth).toContain(eventSlug);
      const edge = await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM links WHERE source_slug = $1 AND target_slug = $2`, [meeting[0]!.slug, eventSlug]);
      expect(edge.rows[0]!.n).toBe(1);
      // Nothing of either kind reached the other's source.
      expect(Number((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE source_id = 'default' AND type LIKE 'connector-%'`)).rows[0]!.n)).toBe(0);

      paths.length = 0;
      expect((await run(txAccount)).status).toBe("nothing_new");
      expect(paths.some(p => p.endsWith("/content"))).toBe(false);
    } finally { await db.close(); }
  });

  // Value: protects=on a brain other people use, the owner's Teams chats stop going into a source they may read, and
  // what is stored stays as it is; fails_when=the sync goes on, deletes something, or stops a one-person brain's or a
  // member's own account; why_new=only Slack stopped; seam=none
  it("stops the owner's Teams chats into an open source once the brain has other members", async () => {
    const db = await open();
    try {
      const e: Engine = db.storage.engine();
      await registerSource(e, { id: "work-teams", kind: "chat", pathPrefix: "chat/" });
      await registerSource(e, { id: "ann-teams", kind: "chat", pathPrefix: "ann/" });
      const paths: string[] = [];
      const { run, connect } = teamsWorld(db.storage, paths);
      const stored = async () => (await e.query<{ slug: string; body: string }>(
        `SELECT slug, markdown_body AS body FROM pages WHERE source_id = 'work-teams' AND deleted_at IS NULL ORDER BY slug`,
      )).rows;
      const account = await connect("work-teams", "teams_chat", ["Chat.Read"]);
      expect((await run(account)).status).toBe("success");
      const before = await stored();
      expect(before).toHaveLength(1);

      // Members a team edition's database already holds.
      await e.query(`INSERT INTO members (id) VALUES ('ann'), ('ben')`);
      paths.length = 0;
      expect(await run(account)).toMatchObject({
        status: "forbidden", stop_reason: "forbidden",
        error: "the owner's own Teams chats sync only into an owner-only source; turn the source owner-only on",
      });
      expect(paths).toEqual([]);
      expect(await stored()).toEqual(before);

      const anns = await connect("ann-teams", "teams_chat", ["Chat.Read"]);
      await e.query(`UPDATE connector_accounts SET member_id = 'ann' WHERE id = $1`, [anns]);
      await e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('ann-teams', 'ann', 'chat')`);
      expect((await run(anns)).status).toBe("success");

      await setSourceOwnerOnly(e, "work-teams", true);
      expect((await run(account)).status).toBe("nothing_new");
    } finally { await db.close(); }
  });

  const PLAIN = calendarEventSlug(OWNER, "ical-e2e");
  const OWN = `calendar/${accountRef(OWNER, "microsoft", "work-calendar")}/${shortHash("ical:ical-e2e")}`;
  // Alice's calendar account holds the address's plain ref; `mine` adds the owner's, with a ref of its own;
  // `asMember` keeps the owner's transcripts account under the owner's member id.
  const CASES: Array<{ title: string; mine: boolean; asMember?: boolean; link: string | null }> = [
    { title: "links the event page of a calendar account with a ref of its own, not the one of another owner", mine: true, link: OWN },
    { title: "links no event page when only a calendar account of another owner writes them", mine: false, link: null },
    { title: "links the owner's calendar from a transcripts account stored under the owner's member id", mine: true, asMember: true, link: OWN },
  ];
  for (const c of CASES) it(c.title, async () => {
    const db = await open();
    try {
      const e: Engine = db.storage.engine();
      await registerSource(e, { id: "work-transcripts", kind: "meeting", pathPrefix: "meeting/" });
      await registerSource(e, { id: "m-alice-calendar", kind: "calendar", pathPrefix: "m-alice-calendar/" });
      await registerSource(e, { id: "work-calendar", kind: "calendar", pathPrefix: "calendar/" });
      const { run, connect } = teamsWorld(db.storage, []);
      await e.query(`INSERT INTO members (id, display_name) VALUES ('alice', 'Alice')`);
      const hers = await connect("m-alice-calendar", "outlook_calendar", ["Calendars.Read"]);
      await e.query(`UPDATE connector_accounts SET member_id = 'alice' WHERE id = $1`, [hers]);
      if (c.mine) await connect("work-calendar", "outlook_calendar", ["Calendars.Read"], { [REF_SCOPE]: "work-calendar" });
      const transcripts = await connect("work-transcripts", "teams_transcripts", TRANSCRIPT_SCOPES);
      if (c.asMember === true) {
        await e.query(`INSERT INTO members (id, display_name) VALUES ('olga', 'Olga')`);
        await e.query(`INSERT INTO config (key, value) VALUES ($1, 'olga')`, [OWNER_MEMBER_KEY]);
        await e.query(`UPDATE connector_accounts SET member_id = 'olga' WHERE id = $1`, [transcripts]);
      }
      expect((await run(transcripts)).status).toBe("success");
      const page = (await e.query<{ body: string; event: string | null; dedupe: string | null }>(
        `SELECT markdown_body AS body, compiled_truth->>'calendar_event' AS event, compiled_truth->>'event_dedupe_key' AS dedupe
           FROM pages WHERE source_id = 'work-transcripts' AND deleted_at IS NULL`,
      )).rows[0]!;
      expect(page.event).toBe(c.link);
      expect(page.body.includes("Calendar event: ")).toBe(c.link !== null);
      if (c.link !== null) expect(page.body).toContain(`[[${c.link}]]`);
      expect(page.body).not.toContain(PLAIN);
      expect(page.dedupe).toBe(shortHash("ical:ical-e2e"));
    } finally { await db.close(); }
  });
});

const DAY = 86_400_000;
/** Between runs of one test: the stored credential is good for fifty minutes. */
const STEP = 180_000;
const at = (days: number, minutes = 0): string => new Date(T0 - days * DAY + minutes * 60_000).toISOString();
const dayOf = (days: number): string => at(days).slice(0, 10);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`Teams, a longer history (${name})`, () => {
  const configure = (e: Engine, id: string, config: Record<string, unknown>) =>
    e.query(`UPDATE connector_accounts SET config = config || $2::text::jsonb WHERE id = $1`, [id, JSON.stringify(config)]);
  const covered = async (e: Engine, id: string, stream: string) => JSON.parse((await readCursor(e, id, olderStream(stream)))!) as { covered: number; range: { pos: string | null } | null };
  const pages = async (e: Engine, source: string) => (await e.query<{ slug: string; title: string; body: string }>(
    `SELECT slug, title, markdown_body AS body FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY title`, [source])).rows;

  type Message = ReturnType<typeof message>;
  /** Two chats with a filterable message history; `box` may change between runs. */
  const chatGraph = (box: Record<string, Message[]>, calls: URL[]): FetchFn => async (raw) => {
    const url = new URL(raw);
    calls.push(url);
    const last = (list: Message[]) => list.map(m => m.createdDateTime).sort().at(-1);
    if (url.pathname === "/v1.0/me/chats") {
      return Response.json({ value: Object.entries(box).map(([id, list]) => ({ id, chatType: "group", topic: id.slice(3, 8), lastMessagePreview: { createdDateTime: last(list) } })) });
    }
    const id = decodeURIComponent(/^\/v1\.0\/chats\/([^/]+)\/messages$/.exec(url.pathname)![1]!);
    const key = url.searchParams.get("$orderby")!.split(" ")[0] as "createdDateTime" | "lastModifiedDateTime";
    const [prop, op, value] = (url.searchParams.get("$filter") ?? "").split(" ");
    if (prop !== "" && prop !== key) throw new Error("Graph ignores a filter that does not match the order");
    const keep = (m: Message) => prop === "" || (op === "lt" ? m[key] < value! : m[key] > value!);
    return Response.json({ value: (box[id] ?? []).filter(keep).sort((a, b) => (a[key] < b[key] ? 1 : -1)).slice(0, Number(url.searchParams.get("$top"))) });
  };
  const BUSY = "19:busy0@thread.v2";
  const QUIET = "19:quiet@thread.v2";
  const history = (): Record<string, Message[]> => ({
    [BUSY]: [message("b1", at(1), "recent words"), message("b2", at(60, 5), "sixty late"), message("b3", at(60), "sixty early"), message("b4", at(90), "ninety words")],
    [QUIET]: [message("q1", at(100), "hundred words"), message("q2", at(100, 1), "hundred more")],
  });

  it("chats: loads the older days beside the live cursor, a page at a time, and deletes nothing", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "work-teams", kind: "chat", pathPrefix: "chat/" });
      const calls: URL[] = [];
      const { run, connect } = teamsWorld(db.storage, [], chatGraph(history(), calls));
      const id = await connect("work-teams", "teams_chat", ["Chat.Read"], { retention_days: 0 });
      expect((await run(id)).status).toBe("success");
      expect(await pages(e, "work-teams")).toHaveLength(1);
      const live = parseTeamsChatCursor(await readCursor(e, id, TEAMS_CHAT_STREAM))!;

      await configure(e, id, { history_from: at(365) });
      const one = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "1" };
      const counts: number[] = [];
      for (let i = 0; i < 4; i++) {
        const r = await run(id, T0 + i * 1000, one);
        expect(r.counts.deletions_seen).toBe(0);
        counts.push((await pages(e, "work-teams")).length);
      }
      // One more stored day a run, from the place the run before ended.
      expect(counts).toEqual([2, 3, 4, 4]);
      expect(await covered(e, id, TEAMS_CHAT_STREAM)).toMatchObject({ covered: Date.parse(at(365)), range: null });
      const bodies = (await pages(e, "work-teams")).map(p => p.body).join("\n");
      for (const text of ["recent words", "sixty early", "sixty late", "ninety words", "hundred words", "hundred more"]) expect(bodies).toContain(text);
      const now = parseTeamsChatCursor(await readCursor(e, id, TEAMS_CHAT_STREAM))!;
      expect({ floor: now.floor, marks: now.marks, queue: now.queue, listing: now.listing }).toEqual({ floor: live.floor, marks: live.marks, queue: [], listing: null });

      // Nothing left: no more message is asked for.
      calls.length = 0;
      await run(id, T0 + 10_000);
      expect(calls.map(c => c.pathname)).toEqual(["/v1.0/me/chats"]);
    } finally { await db.close(); }
  });

  it("chats: an edit in a day the longer history loaded is followed, with the day's other messages kept, also in a chat quiet until then", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "work-teams", kind: "chat", pathPrefix: "chat/" });
      const box = history();
      const calls: URL[] = [];
      const { run, connect } = teamsWorld(db.storage, [], chatGraph(box, calls));
      const id = await connect("work-teams", "teams_chat", ["Chat.Read"], { retention_days: 0 });
      await run(id);
      await configure(e, id, { history_from: at(365) });
      await run(id, T0 + 1000);
      expect(await pages(e, "work-teams")).toHaveLength(4);

      box[BUSY]![1] = { ...box[BUSY]![1]!, lastModifiedDateTime: at(0, 5), body: { contentType: "text", content: "sixty corrected" } };
      box[QUIET]![0] = { ...box[QUIET]![0]!, lastModifiedDateTime: at(0, 5), body: { contentType: "text", content: "hundred corrected" } };
      for (const chat of [BUSY, QUIET]) box[chat]!.push(message(`${chat}-new`, at(0, 6), "today's words"));
      calls.length = 0;
      await run(id, T0 + 10 * 60_000);
      const after = await pages(e, "work-teams");
      expect(after).toHaveLength(6);
      const day = (days: number) => after.find(p => p.title.endsWith(dayOf(days)))!.body;
      expect(day(60)).toContain("sixty corrected");
      expect(day(60)).toContain("sixty early");
      expect(day(100)).toContain("hundred corrected");
      expect(day(100)).toContain("hundred more");
      // The quiet chat had no watermark: what changed since the live floor was asked for, not its whole past.
      expect(calls.filter(c => c.pathname.includes(encodeURIComponent(QUIET)))[0]!.searchParams.get("$filter")).toBe(`lastModifiedDateTime gt ${at(30)}`);
    } finally { await db.close(); }
  });

  // Value: protects=a message sent while a round over the chats takes several runs is stored by the next run, whichever
  // chat it is in, with a cursor from before too, and the round still stores every day once; fails_when=it waits for its
  // chat's turn, or the look moves the round's queue or watermarks; why_new=no test adds messages while a round is open.
  it("chats: reads new messages first in every run of a first sync that takes several", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "work-teams", kind: "chat", pathPrefix: "chat/" });
      const box: Record<string, Message[]> = {
        [BUSY]: [1, 2, 3, 4, 5].map(d => message(`b${d}`, at(d), `busy minus ${d}`)),
        [QUIET]: [3, 6].map(d => message(`q${d}`, at(d), `quiet minus ${d}`)),
      };
      const calls: URL[] = [];
      const { run, connect } = teamsWorld(db.storage, [], chatGraph(box, calls));
      const id = await connect("work-teams", "teams_chat", ["Chat.Read"], { retention_days: 0 });
      const one = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "1" };
      const state = async () => parseTeamsChatCursor(await readCursor(e, id, TEAMS_CHAT_STREAM))!;
      const today = async () => (await pages(e, "work-teams")).filter(p => p.title.endsWith(dayOf(0))).map(p => p.body).join("\n");

      await run(id, T0, one);
      expect(await pages(e, "work-teams")).toHaveLength(1);
      const open1 = await state();
      expect(open1.queue).toHaveLength(2);
      for (const chat of [BUSY, QUIET]) box[chat]!.push(message(`${chat}-new`, at(0, 2), `sent meanwhile in ${chat.slice(3, 8)}`));
      await run(id, T0 + STEP, one);
      expect(await today()).toContain("sent meanwhile in busy0");
      expect(await today()).toContain("sent meanwhile in quiet");
      const open2 = await state();
      expect(open2.queue.map(q => [q.id, q.mark])).toEqual(open1.queue.map(q => [q.id, q.mark]));
      expect(open2.marks).toEqual(open1.marks);

      // A cursor from before the new messages were read apart.
      await writeCursor(e, id, TEAMS_CHAT_STREAM, JSON.stringify({ ...open2, live: undefined }), new Date(T0));
      box[QUIET]!.push(message("q-more", at(0, 5), "and one more"));
      calls.length = 0;
      await run(id, T0 + 2 * STEP, one);
      expect(await today()).toContain("and one more");
      // One list, and one look and one walk for each chat with something new since then.
      expect(calls.filter(c => c.pathname === "/v1.0/me/chats")).toHaveLength(1);
      expect(calls.filter(c => c.pathname.includes(encodeURIComponent(QUIET)))).toHaveLength(2);

      for (let i = 3; i < 12; i++) await run(id, T0 + i * STEP, one);
      const after = await state();
      expect(after).toMatchObject({ queue: [], listing: null });
      expect(after.live).toBeUndefined();
      const bodies = (await pages(e, "work-teams")).map(p => p.body).join("\n");
      for (const m of Object.values(box).flat()) expect(bodies).toContain(m.body.content);
      expect(await pages(e, "work-teams")).toHaveLength(9);
      const versions = (await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM page_versions WHERE slug IN (SELECT slug FROM pages WHERE source_id = 'work-teams' AND title NOT LIKE $1)`, [`%${dayOf(0)}`])).rows[0]!.n;
      expect(versions).toBe(7);
    } finally { await db.close(); }
  });

  it("chats: a day age deleted is loaded again once it is kept longer", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "work-teams", kind: "chat", pathPrefix: "chat/" });
      const { run, connect } = teamsWorld(db.storage, [], chatGraph(history(), []));
      const id = await connect("work-teams", "teams_chat", ["Chat.Read"], { retention_days: 0 });
      await run(id);
      await configure(e, id, { history_from: at(365) });
      await run(id, T0 + 1000);
      await e.query(`DELETE FROM pages WHERE source_id = 'work-teams' AND title LIKE $1`, [`%${dayOf(90)}`]);
      await configure(e, id, { retention_days: 70 });
      await run(id, T0 + 2000);
      expect((await pages(e, "work-teams")).some(p => p.title.endsWith(dayOf(90)))).toBe(false);
      await configure(e, id, { retention_days: 365 });
      await run(id, T0 + 3000);
      expect((await pages(e, "work-teams")).find(p => p.title.endsWith(dayOf(90)))?.body).toContain("ninety words");
    } finally { await db.close(); }
  });

  interface Meeting { id: string; start: string; content?: number; list?: number }
  const joinOf = (m: Meeting) => `https://teams.microsoft.com/l/meetup-join/19%3a${m.id}%40thread.v2/0?context=%7b%7d`;
  const meetingGraph = (meetings: Meeting[], paths: string[]): FetchFn => async (raw) => {
    const url = new URL(raw);
    const p = url.pathname;
    paths.push(p);
    const end = (m: Meeting) => new Date(Date.parse(m.start) + 60_000).toISOString();
    const utc = (iso: string) => ({ dateTime: iso.slice(0, -1), timeZone: "UTC" });
    if (p === "/v1.0/me/calendarView") {
      const [from, to] = [url.searchParams.get("startDateTime")!, url.searchParams.get("endDateTime")!];
      return Response.json({ value: meetings.filter(m => m.start >= from && m.start < to).map(m => ({
        id: m.id, iCalUId: m.id, subject: m.id, type: "singleInstance", start: utc(m.start), end: utc(end(m)), onlineMeeting: { joinUrl: joinOf(m) }, attendees: [],
      })) });
    }
    if (p === "/v1.0/me/onlineMeetings") {
      const m = meetings.find(x => url.searchParams.get("$filter") === `JoinWebUrl eq '${encodeURIComponent(joinOf(x))}'`)!;
      return Response.json({ value: [{ id: m.id }] });
    }
    const [, id, content] = /^\/v1\.0\/me\/onlineMeetings\/([^/]+)\/transcripts(\/.+\/content)?$/.exec(p)!;
    const m = meetings.find(x => x.id === id)!;
    const status = content === undefined ? m.list : m.content;
    if (status !== undefined) return Response.json({ error: { code: "NotFound" } }, { status });
    if (content === undefined) return Response.json({ value: [{ id: `tr-${id}`, createdDateTime: m.start, endDateTime: end(m) }] });
    return new Response(`WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v Ada>Words of ${id}</v>\n`, { headers: { "content-type": "text/vtt" } });
  };
  const contents = (paths: string[]) => paths.filter(p => p.endsWith("/content")).length;

  it("transcripts: loads older days, 25 a run, passes over what Microsoft no longer has, and reads again what age deleted", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "work-transcripts", kind: "meeting", pathPrefix: "meeting/" });
      const old = Array.from({ length: 27 }, (_, i): Meeting => ({ id: `old${String(i).padStart(2, "0")}`, start: at(40, i * 2) }));
      const paths: string[] = [];
      const meetings: Meeting[] = [{ id: "recent", start: at(1) }, ...old,
        { id: "gone-content", start: at(45), content: 404 }, { id: "gone-list", start: at(46), list: 404 }, { id: "first", start: at(50) }];
      const { run, connect } = teamsWorld(db.storage, paths, meetingGraph(meetings, paths));
      const id = await connect("work-transcripts", "teams_transcripts", ["Calendars.Read", "OnlineMeetings.Read", "OnlineMeetingTranscript.Read.All"], { retention_days: 0 });
      await run(id);
      expect((await pages(e, "work-transcripts")).map(p => p.title)).toEqual(["recent"]);
      const live = JSON.parse((await readCursor(e, id, TEAMS_TRANSCRIPTS_STREAM))!);
      expect(live.floor).toBe(at(30));

      await configure(e, id, { history_from: at(60) });
      paths.length = 0;
      await run(id, T0 + 1000);
      expect(contents(paths)).toBe(25);
      expect(await pages(e, "work-transcripts")).toHaveLength(26);
      expect((await covered(e, id, TEAMS_TRANSCRIPTS_STREAM)).range!.pos).toMatch(/\|meeting:[0-9a-f]{16}$/);

      const second = await run(id, T0 + 2000);
      expect(second.counts).toMatchObject({ items_failed: 0, items_held: 0, deletions_seen: 0 });
      expect(await pages(e, "work-transcripts")).toHaveLength(29);
      expect((await covered(e, id, TEAMS_TRANSCRIPTS_STREAM)).range).toBeNull();
      expect(JSON.parse((await readCursor(e, id, TEAMS_TRANSCRIPTS_STREAM))!).floor).toBe(live.floor);
      paths.length = 0;
      await run(id, T0 + 3000);
      expect(contents(paths)).toBe(0);

      await e.query(`DELETE FROM pages WHERE source_id = 'work-transcripts' AND title = 'first'`);
      await configure(e, id, { retention_days: 48 });
      await run(id, T0 + 4000);
      await configure(e, id, { retention_days: 365 });
      paths.length = 0;
      await run(id, T0 + 5000);
      expect((await pages(e, "work-transcripts")).map(p => p.title)).toContain("first");
      // Only that one: what still has its page is not fetched again.
      expect(paths.filter(p => p.endsWith("/content"))).toEqual(["/v1.0/me/onlineMeetings/first/transcripts/tr-first/content"]);
    } finally { await db.close(); }
  });

  // Value: protects=a meeting held while the first pass still walks its days is stored by the next run, with a cursor from
  // before too; fails_when=it waits until the pass reaches today; why_new=no test adds a meeting while a pass is open.
  it("transcripts: reads the newest days first in every run of a first pass that takes several", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "work-transcripts", kind: "meeting", pathPrefix: "meeting/" });
      const meetings = Array.from({ length: 12 }, (_, i): Meeting => ({ id: `past${String(i + 3).padStart(2, "0")}`, start: at(i + 3) }));
      const paths: string[] = [];
      const { run, connect } = teamsWorld(db.storage, paths, meetingGraph(meetings, paths));
      const id = await connect("work-transcripts", "teams_transcripts", TRANSCRIPT_SCOPES, { retention_days: 0 });
      const two = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2" };
      const titles = async () => (await pages(e, "work-transcripts")).map(p => p.title).sort();
      const state = async () => JSON.parse((await readCursor(e, id, TEAMS_TRANSCRIPTS_STREAM))!) as Record<string, unknown>;

      await run(id, T0, two);
      expect(await titles()).toEqual(["past13", "past14"]);
      meetings.push({ id: "new1", start: at(0, 2) });
      await run(id, T0 + STEP, two);
      expect(await titles()).toEqual(["new1", "past11", "past12", "past13", "past14"]);
      const { live, ...old } = await state();
      expect(live).toBe(at(0, 3));

      // A cursor from before the newest days were read apart.
      await writeCursor(e, id, TEAMS_TRANSCRIPTS_STREAM, JSON.stringify(old), new Date(T0));
      meetings.push({ id: "new2", start: at(0, 4) });
      paths.length = 0;
      await run(id, T0 + 2 * STEP, two);
      expect(await titles()).toEqual(["new1", "new2", "past09", "past10", "past11", "past12", "past13", "past14"]);
      expect(contents(paths)).toBe(3);

      for (let i = 3; i < 9; i++) await run(id, T0 + i * STEP, two);
      expect(await titles()).toEqual(meetings.map(m => m.id).sort());
      expect(await state()).toEqual({ v: 1, scannedTo: expect.any(String), pos: null, floor: at(30) });
      expect((await e.query<{ n: number }>(`SELECT max(n)::int AS n FROM (SELECT count(*) AS n FROM page_versions GROUP BY slug) v`)).rows[0]!.n).toBe(1);
    } finally { await db.close(); }
  });

  it("transcripts: days a shorter choice skipped during the first pass load once a longer one is chosen again", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "work-transcripts", kind: "meeting", pathPrefix: "meeting/" });
      const meetings: Meeting[] = [{ id: "recent", start: at(1) }, { id: "forty", start: at(40) }, { id: "first", start: at(59) }];
      const { run, connect } = teamsWorld(db.storage, [], meetingGraph(meetings, []));
      const id = await connect("work-transcripts", "teams_transcripts", ["Calendars.Read", "OnlineMeetings.Read", "OnlineMeetingTranscript.Read.All"], { retention_days: 0 });
      // As a run that stopped two days into a first pass over sixty leaves it.
      await writeCursor(e, id, TEAMS_TRANSCRIPTS_STREAM, JSON.stringify({ v: 1, scannedTo: null, pos: at(58), floor: at(60) }), new Date(T0));
      await configure(e, id, { history_from: at(10) });
      await run(id);
      expect((await pages(e, "work-transcripts")).map(p => p.title)).toEqual(["recent"]);
      await configure(e, id, { history_from: at(60) });
      await run(id, T0 + 1000);
      expect((await pages(e, "work-transcripts")).map(p => p.title).sort()).toEqual(["first", "forty", "recent"]);
    } finally { await db.close(); }
  });

  it("transcripts: a member's first sync keeps to 14 days, and the history they choose reaches further", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "m-alice-meetings", kind: "meeting", pathPrefix: "m-alice-meetings/" });
      await e.query(`INSERT INTO members (id, display_name) VALUES ('alice', 'Alice')`);
      const meetings: Meeting[] = [{ id: "recent", start: at(1) }, { id: "twenty", start: at(20) }, { id: "fifty", start: at(50) }];
      const { run, connect } = teamsWorld(db.storage, [], meetingGraph(meetings, []));
      const id = await connect("m-alice-meetings", "teams_transcripts", ["Calendars.Read", "OnlineMeetings.Read", "OnlineMeetingTranscript.Read.All"]);
      await e.query(`UPDATE connector_accounts SET member_id = 'alice' WHERE id = $1`, [id]);
      await run(id);
      expect((await pages(e, "m-alice-meetings")).map(p => p.title)).toEqual(["recent"]);
      await configure(e, id, { history_from: at(60) });
      await run(id, T0 + 1000);
      expect((await pages(e, "m-alice-meetings")).map(p => p.title)).toEqual(["fifty", "recent", "twenty"]);
    } finally { await db.close(); }
  });
});

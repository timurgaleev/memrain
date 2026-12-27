/**
 * A held item is fetched again by its id (SyncAdapter.refetch): what each
 * adapter asks its provider for, and that the answer comes back under the very
 * id that is held, or the hold would never end. The engine's side (when it
 * asks, how a failure is counted) is in connectors_sync_engine.test.ts.
 *
 * Value: protects=every adapter can read one held item without its stream listing it;
 * fails_when=an adapter loses refetch, asks for another object, or renders it under another id;
 * why_new=the engine tests use a fake adapter; seam=none; no_claim=answers are hand-written, not recorded
 */
import { describe, expect, it } from "bun:test";
import type { ConnectorClient, ConnectorResponse } from "../src/core/connectors/client.ts";
import type { RefetchResult, SyncAccount, SyncAdapter } from "../src/core/connectors/sync-engine.ts";
import { shortHash } from "../src/core/connectors/model.ts";
import { firefliesAdapter } from "../src/core/connectors/fireflies.ts";
import { githubAdapter } from "../src/core/connectors/github-account.ts";
import { googleCalendarAdapter } from "../src/core/connectors/google/calendar.ts";
import { googleContactsAdapter } from "../src/core/connectors/google/contacts.ts";
import { googleDriveAdapter } from "../src/core/connectors/google/drive.ts";
import { googleGmailAdapter } from "../src/core/connectors/google/gmail.ts";
import { outlookCalendarAdapter } from "../src/core/connectors/microsoft/calendar.ts";
import { outlookContactsAdapter } from "../src/core/connectors/microsoft/contacts.ts";
import { microsoftDriveAdapter } from "../src/core/connectors/microsoft/drive.ts";
import { outlookMailAdapter } from "../src/core/connectors/microsoft/mail.ts";
import { teamsChatAdapter } from "../src/core/connectors/microsoft/teams-chat.ts";
import { teamsTranscriptsAdapter } from "../src/core/connectors/microsoft/teams-transcripts.ts";
import { slackAdapter } from "../src/core/connectors/slack/adapter.ts";
import type { Engine } from "../src/core/engine/interface.ts";

const NOW = Date.parse("2026-11-16T10:00:00Z");
const OWNER = "owner@example.test";
const FLOOR = "2026-08-18T10:00:00.000Z";
const now = () => NOW;
const env: NodeJS.ProcessEnv = {};

/** A provider's answers by the first path fragment that matches; anything else is a 404. */
type World = Record<string, unknown>;

function clientOf(world: World, asked: string[]): ConnectorClient {
  const answer = (path: string): ConnectorResponse => {
    asked.push(decodeURIComponent(path));
    const key = Object.keys(world).find((k) => decodeURIComponent(path).startsWith(k));
    const body = key === undefined ? 404 : world[key];
    if (typeof body === "number") return { class: body >= 500 ? "server_error" : "forbidden", status: body, body: null, next: null, error: `HTTP ${body}` };
    return { class: "ok", status: 200, body, next: null, error: null };
  };
  return { get: async (path: string) => answer(path), post: async (path: string) => answer(path), allowanceSpent: () => false } as unknown as ConnectorClient;
}

const account = (services: string[], config: Record<string, unknown> = {}): SyncAccount => ({
  id: "00000000-0000-4000-8000-00000000000c", sourceId: "src", provider: "p", enabled: true, status: "active",
  itemCapDaily: 5000, spendCapUsdDaily: 1, accountLabel: OWNER, services, config,
});

async function refetch(c: { adapter: SyncAdapter; id: string; version?: string; cursor?: unknown; world: World; libraries?: boolean; holds?: boolean }): Promise<{ got: RefetchResult | null; asked: string[] }> {
  const asked: string[] = [];
  const client = clientOf(c.world, asked);
  if (c.libraries) await c.adapter.discoverStreams!({ client, account: account([]) });
  asked.length = 0;
  const cursor = c.cursor === undefined ? null : JSON.stringify(c.cursor);
  return { got: await c.adapter.refetch!({ client, account: account([]), externalId: c.id, version: c.version ?? null, cursor: async () => cursor, holds: async () => c.holds ?? true }), asked };
}

const GCAL = { v: 1, mode: "delta", timeMin: FLOOR, token: "t", pageToken: null, since: null, listedAt: FLOOR };
const OCAL = { v: 1, mode: "delta", timeMin: FLOOR, timeMax: "2027-01-01T00:00:00.000Z", link: "/v1.0/me/calendarView/delta?$deltatoken=d", atRest: true, since: null, listedAt: FLOOR };
const GMAIL = { v: 1, historyId: "9", historyPage: null, pending: null, floorMs: Date.parse(FLOOR), walk: null, coveredLowMs: null, widenFloorMs: null, backfill: null };
const MAIL = { v: 1, floorMs: Date.parse(FLOOR), link: "/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=d", linkKind: "delta", pending: null };
const CHAT = { v: 1, floor: FLOOR, marks: {}, queue: [], listing: null };

const gev = (over: Record<string, unknown> = {}) => ({
  id: "e1", etag: "\"1\"", status: "confirmed", iCalUID: "e1@example.test", summary: "Review",
  start: { dateTime: "2026-11-18T09:00:00Z" }, end: { dateTime: "2026-11-18T10:00:00Z" }, ...over,
});
const utc = (at: string) => ({ dateTime: `${at}.0000000`, timeZone: "UTC" });
const oev = (over: Record<string, unknown> = {}) => ({
  id: "E1", changeKey: "c1", type: "singleInstance", iCalUId: "UID1", subject: "Review",
  start: utc("2026-11-18T09:00:00"), end: utc("2026-11-18T10:00:00"), isCancelled: false, isAllDay: false, ...over,
});
const gfile = (over: Record<string, unknown> = {}) => ({ id: "f1", name: "Plan", mimeType: "application/vnd.google-apps.document", modifiedTime: "2026-11-10T09:00:00Z", ...over });
const ofile = (over: Record<string, unknown> = {}) => ({ id: "F1", name: "plan.txt", file: { mimeType: "text/plain" }, size: 4, lastModifiedDateTime: "2026-11-10T09:00:00Z", ...over });
const bytes = new TextEncoder().encode("The plan is ready.");
const gthread = (over: Record<string, unknown> = {}) => ({
  id: "th1", historyId: "12", messages: [{
    id: "m1", threadId: "th1", internalDate: String(NOW - 86_400_000), labelIds: ["INBOX"],
    payload: { mimeType: "text/plain", headers: [{ name: "From", value: "ana@example.net" }, { name: "Subject", value: "Plan" }], body: { data: Buffer.from("Hello").toString("base64url") } }, ...over,
  }],
});
const omessage = { id: "M1", conversationId: "C1", parentFolderId: "folder-inbox", receivedDateTime: "2026-11-15T09:00:00Z", subject: "Plan", from: { emailAddress: { address: "ana@example.net" } }, body: { contentType: "text", content: "Hello" } };
const CHAT_ID = "19:abc@thread.v2";
const chatMessage = { id: "1", messageType: "message", createdDateTime: "2026-11-12T09:00:00Z", lastModifiedDateTime: "2026-11-12T09:00:00Z", from: { user: { id: "u", displayName: "Ana" } }, body: { contentType: "text", content: "Hello" } };
const JOIN = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_x%40thread.v2/0";
const TRANSCRIPT = `transcript:${shortHash("MEET1:T1")}`;
const TRANSCRIPT_AT = "2026-11-12T09:01:00.000Z|2026-11-12T09:30:00.000Z";
const slackTs = `${Date.parse("2026-11-12T09:00:00Z") / 1000}.000100`;
const GKEY = shortHash("gcal:primary");
const OKEY = shortHash("ocal:primary");

const gcal = () => googleCalendarAdapter(account(["calendar"]), { now, env });
const ocal = () => outlookCalendarAdapter(account(["outlook_calendar"]), { now, env });
const gdrive = (config = {}) => googleDriveAdapter(account(["drive"], config), { now, env });
const msdrive = () => microsoftDriveAdapter(account(["onedrive"]), { now, env });
const gmail = () => googleGmailAdapter(account(["gmail"]), { now, env });
// The mail adapter reads its folders' cursors itself: they name every folder ever synced.
const mailCursors = { query: async (sql: string) => ({ rows: sql.includes("FROM connector_cursors") ? [{ stream: "outlook_mail:inbox", cursor: JSON.stringify(MAIL) }] : [] }) } as unknown as Engine;
const omail = () => outlookMailAdapter(account(["outlook_mail"], { mail_folders: ["inbox"] }), { now, env, engine: mailCursors });
const chat = () => teamsChatAdapter(account(["teams_chat"]), { now, env });
const transcripts = () => teamsTranscriptsAdapter(account(["teams_transcripts"]), { now, env });
const slack = () => slackAdapter(account(["channels"], { channels: ["C0AAAAAAA"] }), { now, env });
const fireflies = () => firefliesAdapter(account(["fireflies"]), { now, engine: null as never });
const github = () => githubAdapter(account(["issues"], { repos: ["Example/App"] }), { env });
const gcontacts = () => googleContactsAdapter(account(["contacts"], { contacts_confirmed: true }), { now, env });
const ocontacts = () => outlookContactsAdapter(account(["outlook_contacts"], { contacts_confirmed: true }), { now, env });

const transcriptWorld: World = {
  "/v1.0/me/calendarView": { value: [oev({ isOnlineMeeting: true, start: utc("2026-11-12T09:00:00"), end: utc("2026-11-12T10:00:00"), onlineMeeting: { joinUrl: JOIN } })] },
  "/v1.0/me/onlineMeetings?": { value: [{ id: "MEET1" }] },
  "/v1.0/me/onlineMeetings/MEET1/transcripts/T1/content": "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n<v Ana>Hello there</v>\n",
  "/v1.0/me/onlineMeetings/MEET1/transcripts": { value: [{ id: "T1", createdDateTime: "2026-11-12T09:01:00Z", endDateTime: "2026-11-12T09:30:00Z" }] },
};
const slackWorld: World = {
  "/api/conversations.info": { ok: true, channel: { id: "C0AAAAAAA", name: "general", is_member: true } },
  "/api/conversations.history": { ok: true, messages: [{ ts: slackTs, user: "U0AAAAAAA", text: "Hello" }] },
  "/api/users.info": { ok: true, user: { id: "U0AAAAAAA", profile: { display_name: "Ana" } } },
};

type Case = { name: string; adapter: () => SyncAdapter; id: string; version?: string; cursor?: unknown; world: World; first: string; libraries?: boolean };
const items: Case[] = [
  { name: "google calendar", adapter: gcal, id: `${GKEY}:e1`, cursor: GCAL, world: { "/calendar/v3/calendars/primary/events/e1": gev() }, first: "/calendar/v3/calendars/primary/events/e1" },
  { name: "outlook calendar", adapter: ocal, id: `${OKEY}:E1`, cursor: OCAL, world: { "/v1.0/me/events/E1": oev() }, first: "/v1.0/me/events/E1" },
  { name: "google drive", adapter: gdrive, id: "gdrive:f1", world: { "/drive/v3/files/f1/export": bytes, "/drive/v3/files/f1": gfile() }, first: "/drive/v3/files/f1?" },
  { name: "onedrive", adapter: msdrive, id: "onedrive:F1", world: { "/v1.0/me/drive/items/F1/content": bytes, "/v1.0/me/drive/items/F1": ofile() }, first: "/v1.0/me/drive/items/F1?" },
  { name: "gmail", adapter: gmail, id: "th1", cursor: GMAIL, world: { "/gmail/v1/users/me/threads/th1": gthread() }, first: "/gmail/v1/users/me/threads/th1?" },
  { name: "outlook mail", adapter: omail, id: "C1", cursor: MAIL, world: { "/v1.0/me/mailFolders/inbox": { id: "folder-inbox" }, "/v1.0/me/mailFolders/sentitems": { id: "folder-sent" }, "/v1.0/me/messages?$filter=conversationId eq 'C1'": { value: [omessage] } }, first: "/v1.0/me/mailFolders/" },
  { name: "teams chat", adapter: chat, id: `${CHAT_ID}:2026-11-12`, cursor: CHAT, world: { [`/v1.0/chats/${CHAT_ID}/messages`]: { value: [chatMessage] }, [`/v1.0/chats/${CHAT_ID}`]: { id: CHAT_ID, chatType: "group", topic: "Plans" } }, first: `/v1.0/chats/${CHAT_ID}` },
  { name: "teams transcripts", adapter: transcripts, id: TRANSCRIPT, version: TRANSCRIPT_AT, world: transcriptWorld, first: "/v1.0/me/calendarView" },
  { name: "slack", adapter: slack, id: "C0AAAAAAA:2026-11-12", world: slackWorld, first: "/api/conversations.info" },
  { name: "fireflies", adapter: fireflies, id: "ff1", world: { "/graphql": { data: { transcript: { id: "ff1", title: "Sync", date: NOW - 86_400_000, duration: 30, sentences: [{ index: 0, speaker_name: "Ana", text: "Hello", raw_text: "Hello", start_time: 0 }] } } } }, first: "/graphql" },
  { name: "github", adapter: github, id: "example/app#7", world: { "/repos/Example/App/issues/7": { number: 7, title: "Bug", state: "open", html_url: "https://github.com/Example/App/issues/7", body: "Broken", user: { login: "ana" }, created_at: FLOOR, updated_at: FLOOR, labels: [] } }, first: "/repos/Example/App/issues/7" },
  { name: "google contacts", adapter: gcontacts, id: "gpeople:people/c1", world: { "/v1/people/c1": { resourceName: "people/c1", etag: "e", names: [{ displayName: "Ana Lee" }], emailAddresses: [{ value: "ana@example.net" }] } }, first: "/v1/people/c1?" },
  { name: "outlook contacts", adapter: ocontacts, id: "mscontact:K1", world: { "/v1.0/me/contacts/K1": { id: "K1", changeKey: "c", displayName: "Ana Lee", emailAddresses: [{ address: "ana@example.net" }] } }, first: "/v1.0/me/contacts/K1?" },
];

describe("fetching one held item again", () => {
  for (const c of items) {
    it(`${c.name}: reads the item under the id that is held, and a refusal stays a failure with its status`, async () => {
      const { got, asked } = await refetch({ ...c, adapter: c.adapter() });
      expect(asked[0]!.startsWith(c.first)).toBe(true);
      expect(got).toMatchObject({ kind: "item", item: { externalId: c.id } });
      expect((got as { item: { failure?: unknown; skipped?: unknown } }).item.failure).toBeUndefined();
      expect((got as { item: { slug?: string } }).item.slug).toBeString();
      const refused = await refetch({ ...c, adapter: c.adapter(), world: {} });
      expect(refused.got).toMatchObject({ kind: "failed", response: { class: "forbidden" } });
    });
  }

  it("tells a provider's own deletion from an item outside what the account reads", async () => {
    const deleted: Array<[SyncAdapter, string, unknown, World]> = [
      [gcal(), `${GKEY}:e1`, GCAL, { "/calendar": gev({ status: "cancelled" }) }],
      [ocal(), `${OKEY}:E1`, OCAL, { "/v1.0": oev({ isCancelled: true }) }],
      [gdrive(), "gdrive:f1", undefined, { "/drive": gfile({ trashed: true }) }],
      [gmail(), "th1", GMAIL, { "/gmail": gthread({ labelIds: ["TRASH"] }) }],
      [chat(), `${CHAT_ID}:2026-11-12`, CHAT, { [`/v1.0/chats/${CHAT_ID}/messages`]: { value: [{ ...chatMessage, deletedDateTime: "2026-11-13T09:00:00Z" }] }, "/v1.0/chats": { id: CHAT_ID } }],
    ];
    for (const [adapter, id, cursor, world] of deleted) expect((await refetch({ adapter, id, cursor, world })).got).toEqual({ kind: "deleted" });
    // Teams lists deleted messages too: a day without any may only be hidden from someone added to the chat again.
    const hidden = { [`/v1.0/chats/${CHAT_ID}/messages`]: { value: [] }, "/v1.0/chats": { id: CHAT_ID } };
    expect((await refetch({ adapter: chat(), id: `${CHAT_ID}:2026-11-12`, cursor: CHAT, world: hidden })).got).toEqual({ kind: "missing" });
    const old = { start: { dateTime: "2026-01-05T09:00:00Z" }, end: { dateTime: "2026-01-05T10:00:00Z" } };
    const released: Array<[SyncAdapter, string, unknown, World]> = [
      [gcal(), `${GKEY}:e1`, GCAL, { "/calendar": gev(old) }],
      [gcal(), `${shortHash("gcal:unticked@example.test")}:e1`, GCAL, {}],
      [gcal(), `calendar:${shortHash("gcal:unticked@example.test")}`, GCAL, {}],
      [ocal(), `${OKEY}:E1`, OCAL, { "/v1.0": oev({ start: utc("2026-01-05T09:00:00"), end: utc("2026-01-05T10:00:00") }) }],
      [msdrive(), "sharepoint:other:F1", undefined, {}],
      [chat(), `${CHAT_ID}:2026-01-05`, CHAT, {}],
      [github(), "example/unticked#7", undefined, {}],
    ];
    for (const [adapter, id, cursor, world] of released) expect((await refetch({ adapter, id, cursor, world })).got).toEqual({ kind: "released" });
  });

  // Value: protects=a held Drive file is not read while an outage hides whether it lies under an excluded folder;
  // fails_when=a folder that could not be looked up reads as one outside the excluded ones.
  it("does not read a held Drive file whose folders cannot be checked against the excluded ones", async () => {
    const adapter = () => gdrive({ drive_excluded_folders: ["folder-excluded-1"] });
    const file = { "/drive/v3/files/f1/export": bytes, "/drive/v3/files/f1": gfile({ parents: ["folder-parent-01"] }) };
    const down = await refetch({ adapter: adapter(), id: "gdrive:f1", world: { ...file, "/drive/v3/files/folder-parent-01": 503 } });
    expect(down.got).toMatchObject({ kind: "failed", response: { class: "server_error", status: 503 } });
    expect(down.asked.some((p) => p.includes("/export"))).toBe(false);
    // Checked and outside the excluded folders: read.
    const checked = { ...file, "/drive/v3/files/folder-parent-01": { id: "folder-parent-01" } };
    expect((await refetch({ adapter: adapter(), id: "gdrive:f1", world: checked })).got).toMatchObject({ kind: "item", item: { slug: expect.any(String) } });
  });

  // Value: protects=a held Drive file under a folder Google will not describe is not read while the account excludes
  // folders: it stays held with a reason; fails_when=a refused, missing or malformed folder counts as one
  // outside the excluded ones, also the second time it is met; why_new=the test above covers an outage only.
  it("keeps a Drive file held when a folder above it cannot be read, and reads it for an account that excludes none", async () => {
    const parent = "/drive/v3/files/folder-parent-01";
    const grand = "/drive/v3/files/folder-grand-001";
    const file = { "/drive/v3/files/f1/export": bytes, "/drive/v3/files/f1": gfile({ parents: ["folder-parent-01"] }) };
    const worlds: World[] = [
      { ...file, [parent]: 403 }, file, { ...file, [parent]: { id: "folder-other-001" } }, { ...file, [parent]: { id: "folder-parent-01", parents: "?" } },
      { ...file, [parent]: { id: "folder-parent-01", parents: ["folder-grand-001"] }, [grand]: 403 },
    ];
    for (const world of worlds) {
      const adapter = gdrive({ drive_excluded_folders: ["folder-excluded-1"] });
      for (let time = 0; time < 2; time++) {
        const { got, asked } = await refetch({ adapter, id: "gdrive:f1", world });
        expect(got).toMatchObject({ kind: "item", item: { externalId: "gdrive:f1", failure: { code: "folder_unread", holdNow: true } } });
        expect(asked.some((p) => p.includes("/export"))).toBe(false);
      }
      expect((await refetch({ adapter: gdrive(), id: "gdrive:f1", world })).got).toMatchObject({ kind: "item", item: { slug: expect.any(String) } });
    }
  });

  it("does not ask for a held Drive file's folders or content once the run no longer holds the account", async () => {
    const world = { "/drive/v3/files/f1/export": bytes, "/drive/v3/files/f1": gfile({ parents: ["folder-parent-01"] }), "/drive/v3/files/folder-parent-01": { id: "folder-parent-01" } };
    for (const adapter of [gdrive(), gdrive({ drive_excluded_folders: ["folder-excluded-1"] })]) {
      const { asked } = await refetch({ adapter, id: "gdrive:f1", world, holds: false });
      expect(asked).toHaveLength(1);
    }
  });

  it("leaves a hold that names no item, or whose stream has not listed yet, to its stream", async () => {
    const none: Array<[SyncAdapter, string, unknown]> = [
      [gcal(), `calendar:${GKEY}`, GCAL], [gcal(), `${GKEY}:e1`, undefined], [ocal(), `calendar:${OKEY}`, OCAL],
      [chat(), "chat:abc", CHAT], [transcripts(), "meeting:abc", undefined], [slack(), "C0AAAAAAA:access", undefined], [gmail(), "th1", undefined],
    ];
    for (const [adapter, id, cursor] of none) {
      const { got, asked } = await refetch({ adapter, id, cursor, world: {} });
      expect(got).toBeNull();
      expect(asked).toEqual([]);
    }
  });
});

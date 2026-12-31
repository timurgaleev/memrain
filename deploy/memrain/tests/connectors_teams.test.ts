/**
 * The Microsoft Teams services against a fake Microsoft Graph, without a
 * database: the provider's two read-only services and their source kinds;
 * chats listed, each with its own lastModifiedDateTime watermark, rendered as
 * chat days by the shared renderer with meeting credentials removed; an
 * incremental round that re-renders only the days an edit or a new message
 * touched and deletes a day left empty; a run's item budget resumed without
 * losing a day; and meeting transcripts found through the calendar's join
 * links, read as WebVTT, linked to the calendar event page instead of
 * duplicating it, with the tenant's transcript policy reported plainly.
 */
import { describe, expect, it } from "bun:test";
import { ConnectorClient, type FetchFn } from "../src/core/connectors/client.ts";
import { accountRef, shortHash } from "../src/core/connectors/model.ts";
import type { PageResult, RenderedSyncItem, SyncAccount, SyncAdapter, SyncItem } from "../src/core/connectors/sync-engine.ts";
import { microsoftProvider } from "../src/core/connectors/microsoft/provider.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { parseTeamsChatCursor, TEAMS_CHAT_STREAM, teamsChatAdapter, teamsMessageText } from "../src/core/connectors/microsoft/teams-chat.ts";
import { calendarEventSlug, parseVtt, TEAMS_TRANSCRIPTS_STREAM, teamsTranscriptsAdapter } from "../src/core/connectors/microsoft/teams-transcripts.ts";

const GRAPH = ["https://graph", "microsoft", "com"].join(".");
const TOKEN = ["acc", "ess", "-teams-value"].join("");
const OWNER = "owner@example.test";
const SELF = "user-self";
const T0 = Date.parse("2026-11-16T10:00:00Z");
const CHAT_A = "19:chat-a@unq.gbl.spaces";
const CHAT_B = "19:chat-b@thread.v2";
const CHAT_OLD = "19:chat-old@thread.v2";

interface Reply {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
}

interface Call {
  url: URL;
  accept: string | null;
}

/** A fake Graph: `route` answers each request; every request is recorded. */
function graph(route: (url: URL, call: Call) => Reply | null) {
  const calls: Call[] = [];
  const fetch: FetchFn = async (raw, init) => {
    const url = new URL(raw);
    const headers = (init.headers ?? {}) as Record<string, string>;
    const call = { url, accept: headers.Accept ?? null };
    calls.push(call);
    const r = route(url, call);
    if (r === null) throw new Error(`unexpected request ${url.pathname}${url.search}`);
    const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    const type = typeof r.body === "string" ? "text/vtt" : "application/json";
    return new Response(text, { status: r.status ?? 200, headers: { "content-type": type, ...r.headers } });
  };
  const client = new ConnectorClient({ origin: GRAPH, token: TOKEN, fetch, now: () => T0, sleep: async () => {}, maxRetries: 0 });
  return { calls, client };
}

function account(service: string, config: Record<string, unknown> = {}): SyncAccount {
  return {
    id: "00000000-0000-4000-8000-0000000000c7", sourceId: "work-teams", provider: "microsoft", enabled: true, status: "active",
    itemCapDaily: 5000, spendCapUsdDaily: 1, accountLabel: OWNER, services: [service], config: { provider_user_id: SELF, ...config },
  };
}

const rendered = (items: SyncItem[]): RenderedSyncItem[] => items.filter((i): i is RenderedSyncItem => i.failure === undefined);

async function page(adapter: SyncAdapter, client: ConnectorClient, stream: string, cursor: string | null, perRun = 500) {
  const res = await adapter.page({ client, account: account("x"), stream, cursor, page: 0, budget: { remaining: perRun, perRun } });
  if (!res.ok) throw new Error(`page failed: ${res.response.error}`);
  return res as Extract<PageResult, { ok: true }>;
}

/** Run a stream to its end the way the engine does, one page at a time. */
async function drain(adapter: SyncAdapter, client: ConnectorClient, stream: string, cursor: string | null, perRun = 500) {
  const items: SyncItem[] = [];
  const deletions: string[] = [];
  let at = cursor;
  for (let i = 0; i < 50; i++) {
    const res = await page(adapter, client, stream, at, perRun);
    items.push(...res.items);
    deletions.push(...(res.deletions ?? []));
    if (res.checkpoint !== null) at = res.checkpoint;
    if (res.done || res.spent) return { items, deletions, cursor: at };
  }
  throw new Error("stream never finished");
}

const user = (id: string, displayName: string) => ({ user: { id, displayName, userIdentityType: "aadUser" }, application: null, device: null });

function msg(id: string, created: string, opts: { modified?: string; from?: "self" | "ada" | "bob"; text?: string; html?: string; type?: string; deleted?: boolean } = {}) {
  const from = opts.from === "self" ? user(SELF, "Owner") : opts.from === "bob" ? user("user-bob", "Bob") : user("user-ada", "Ada");
  return {
    id, messageType: opts.type ?? "message", createdDateTime: created, lastModifiedDateTime: opts.modified ?? created,
    deletedDateTime: opts.deleted ? opts.modified ?? created : null, replyToId: null, from: opts.type === "systemEventMessage" ? null : from,
    body: opts.html !== undefined ? { contentType: "html", content: opts.html } : { contentType: "text", content: opts.text ?? "" },
  };
}

const chat = (id: string, chatType: string, topic: string | null, preview: string) => ({
  id, chatType, topic, lastUpdatedDateTime: preview, lastMessagePreview: { id: "p", createdDateTime: preview, isDeleted: false },
});

const JOIN_LINK = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_x%40thread.v2/0?context=%7b%7d";

/** Messages of chat A, newest first, as Graph lists them by createdDateTime. */
const chatAMessages = [
  msg("a4", "2026-11-16T09:00:00.000Z", { html: `<p>Join here ${JOIN_LINK}</p><p>Passcode: 482913</p>` }),
  msg("a3", "2026-11-16T08:00:00.000Z", { from: "self", html: "<p>Sure, <at id=\"0\">Ada</at>, I will send it <attachment id=\"x1\"></attachment></p>" }),
  msg("a2", "2026-11-15T17:00:00.000Z", { type: "systemEventMessage" }),
  msg("a1", "2026-11-15T16:00:00.000Z", { text: "Can you share the deck?" }),
];
const chatBMessages = [msg("b1", "2026-11-15T12:00:00.000Z", { from: "bob", text: "Launch moves to Friday." })];

function messagesRoute(byChat: Record<string, Array<ReturnType<typeof msg>>>, opts: { split?: boolean } = {}) {
  return (url: URL): Reply | null => {
    const m = /^\/v1\.0\/chats\/([^/]+)\/messages$/.exec(url.pathname);
    if (m === null) return null;
    const all = byChat[decodeURIComponent(m[1]!)] ?? [];
    const orderby = url.searchParams.get("$orderby");
    const filter = url.searchParams.get("$filter") ?? "";
    const top = Number(url.searchParams.get("$top") ?? "50");
    if (orderby === "lastModifiedDateTime desc") {
      const gt = /^lastModifiedDateTime gt (\S+)$/.exec(filter);
      const changed = all.filter(x => gt === null || Date.parse(x.lastModifiedDateTime) > Date.parse(gt[1]!))
        .sort((x, y) => Date.parse(y.lastModifiedDateTime) - Date.parse(x.lastModifiedDateTime));
      return { body: { value: changed.slice(0, top) } };
    }
    if (orderby === "createdDateTime desc") {
      const lt = /^createdDateTime lt (\S+)$/.exec(filter);
      const list = all.filter(x => lt === null || Date.parse(x.createdDateTime) < Date.parse(lt[1]!));
      const skip = Number(url.searchParams.get("$skiptoken") ?? "0");
      const size = opts.split ? 2 : 50;
      const chunk = list.slice(skip, skip + size);
      const nextSkip = skip + size;
      const nextUrl = new URL(url.toString());
      nextUrl.searchParams.set("$skiptoken", String(nextSkip));
      const next = nextSkip < list.length ? nextUrl.toString() : undefined;
      return { body: { value: chunk, ...(next ? { "@odata.nextLink": next } : {}) } };
    }
    return null;
  };
}

describe("microsoft provider: Teams services", () => {
  it("declares Teams chats and meeting transcripts as read-only services of their own source kinds", () => {
    const ms = microsoftProvider();
    expect(ms.services.teams_chat).toMatchObject({ scopes: ["Chat.Read"], sourceKinds: ["chat"] });
    expect(ms.services.teams_transcripts).toMatchObject({
      scopes: ["Calendars.Read", "OnlineMeetings.Read", "OnlineMeetingTranscript.Read.All"],
      sourceKinds: ["meeting"],
    });
    for (const s of Object.values(ms.services).flatMap(x => x.scopes)) expect(/write/i.test(s)).toBe(false);
    expect(ms.normalizeScope!("https://graph.microsoft.com/chat.read")).toBe("Chat.Read");
    expect(ms.normalizeScope!("https://graph.microsoft.com/OnlineMeetingTranscript.Read.All")).toBe("OnlineMeetingTranscript.Read.All");
    expect(ms.normalizeScope!("onlinemeetings.read")).toBe("OnlineMeetings.Read");
  });

  it("hands each Teams account the adapter of its service", () => {
    const ms = microsoftProvider();
    expect(ms.sync!.adapter(account("teams_chat"), { env: {} }).streams(account("teams_chat"))).toEqual([TEAMS_CHAT_STREAM]);
    expect(ms.sync!.adapter(account("teams_transcripts"), { env: {} }).streams(account("teams_transcripts"))).toEqual([TEAMS_TRANSCRIPTS_STREAM]);
  });
});

describe("teams chat message text", () => {
  it("turns a message's HTML into text: mentions keep the name, attachments become a marker, emoji keep their alt", () => {
    expect(teamsMessageText({ contentType: "html", content: "<p>Hi <at id=\"0\">Ada</at> <emoji id=\"smile\" alt=\"🙂\" title=\"Smile\"></emoji></p><attachment id=\"1\"></attachment>" }))
      .toBe("Hi Ada 🙂\n[attachment]");
    expect(teamsMessageText({ contentType: "text", content: "plain <b>stays</b>" })).toBe("plain <b>stays</b>");
    expect(teamsMessageText(null)).toBe("");
  });
});

describe("teams chat adapter", () => {
  const listRoute = (chats: unknown[]) => (url: URL): Reply | null =>
    url.pathname === "/v1.0/me/chats" ? { body: { value: chats } } : null;

  function world(chats: unknown[], byChat: Record<string, Array<ReturnType<typeof msg>>>, opts: { split?: boolean } = {}) {
    const list = listRoute(chats);
    const messages = messagesRoute(byChat, opts);
    return graph(url => list(url) ?? messages(url));
  }

  it("renders each recent chat as chat days on the first sync, credentials and system messages left out", async () => {
    const g = world([
      chat(CHAT_A, "oneOnOne", null, "2026-11-16T09:00:00.000Z"),
      chat(CHAT_B, "group", "Launch plan", "2026-11-15T12:00:00.000Z"),
      chat(CHAT_OLD, "group", "Old", "2026-09-01T12:00:00.000Z"),
    ], { [CHAT_A]: chatAMessages, [CHAT_B]: chatBMessages }, { split: true });
    const adapter = teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} });
    const out = await drain(adapter, g.client, TEAMS_CHAT_STREAM, null);

    const items = rendered(out.items);
    expect(items.map(i => i.externalId).sort()).toEqual([`${CHAT_A}:2026-11-15`, `${CHAT_A}:2026-11-16`, `${CHAT_B}:2026-11-15`]);
    const today = items.find(i => i.externalId === `${CHAT_A}:2026-11-16`)!;
    expect(today.type).toBe("connector-chat");
    expect(today.slug.startsWith(`chat/${accountRef(OWNER, "microsoft")}/`)).toBe(true);
    expect(today.body).not.toContain("482913");
    expect(today.body).not.toContain("meetup-join");
    expect(today.body).toContain("Sure, Ada, I will send it");
    expect(today.title).toBe("#Ada · 2026-11-16");
    // A direct chat with the owner's own messages tells replies apart for the loop detector.
    expect(today.enrich?.loop?.kind).toBe("chat");
    const launch = items.find(i => i.externalId === `${CHAT_B}:2026-11-15`)!;
    expect(launch.title).toBe("#Launch plan · 2026-11-15");
    expect(items.find(i => i.externalId === `${CHAT_A}:2026-11-15`)!.body).not.toContain("systemEvent");
    // The chat whose last message is older than the history window is never read.
    expect(g.calls.some(c => c.url.pathname.includes(encodeURIComponent(CHAT_OLD)))).toBe(false);

    const state = parseTeamsChatCursor(out.cursor)!;
    expect(state.queue).toEqual([]);
    expect(state.marks[shortHash(`tchat:${CHAT_A}`)]).toBe("2026-11-16T09:00:00.000Z");
    expect(state.marks[shortHash(`tchat:${CHAT_B}`)]).toBe("2026-11-15T12:00:00.000Z");
  });

  // Value: protects=I12 at the adapter: a member's own Teams chat stamps her as the speaker of her own messages;
  // fails_when=the adapter renders without the account's member and her lines read as the brain owner's.
  it("names the member who connected the account as the speaker of its own messages", async () => {
    const g = world([chat(CHAT_A, "oneOnOne", null, "2026-11-16T09:00:00.000Z")], { [CHAT_A]: chatAMessages });
    const hers = { ...account("teams_chat"), memberId: "alice" };
    const out = await drain(teamsChatAdapter(hers, { now: () => T0, env: {} }), g.client, TEAMS_CHAT_STREAM, null);
    const today = rendered(out.items).find(i => i.externalId === `${CHAT_A}:2026-11-16`)!;
    expect(today.truth!["speaker_owner"]).toEqual({ label: "Owner", basis: "is_from_me", turns: 1, member: "alice" });
  });

  it("re-renders only the days a change touched, and deletes a day left without messages", async () => {
    const first = world([
      chat(CHAT_A, "oneOnOne", null, "2026-11-16T09:00:00.000Z"),
      chat(CHAT_B, "group", "Launch plan", "2026-11-15T12:00:00.000Z"),
    ], { [CHAT_A]: chatAMessages, [CHAT_B]: chatBMessages });
    const run1 = await drain(teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} }), first.client, TEAMS_CHAT_STREAM, null);

    const later = T0 + 3_600_000;
    const edited = msg("a1", "2026-11-15T16:00:00.000Z", { modified: "2026-11-16T10:20:00.000Z", text: "Can you share the final deck?" });
    const g = world([
      chat(CHAT_A, "oneOnOne", null, "2026-11-16T10:30:00.000Z"),
      chat(CHAT_B, "group", "Launch plan", "2026-11-16T10:40:00.000Z"),
    ], {
      [CHAT_A]: [msg("a5", "2026-11-16T10:30:00.000Z", { text: "Thanks!" }), ...chatAMessages.slice(0, 3), edited],
      [CHAT_B]: [
        msg("b2", "2026-11-16T10:40:00.000Z", { from: "bob", text: "New date is set." }),
        msg("b1", "2026-11-15T12:00:00.000Z", { from: "bob", modified: "2026-11-16T10:41:00.000Z", deleted: true }),
      ],
    });
    const out = await drain(teamsChatAdapter(account("teams_chat"), { now: () => later, env: {} }), g.client, TEAMS_CHAT_STREAM, run1.cursor);

    const ids = rendered(out.items).map(i => i.externalId).sort();
    expect(ids).toEqual([`${CHAT_A}:2026-11-15`, `${CHAT_A}:2026-11-16`, `${CHAT_B}:2026-11-16`]);
    expect(rendered(out.items).find(i => i.externalId === `${CHAT_A}:2026-11-15`)!.body).toContain("final deck");
    expect(out.deletions).toEqual([`${CHAT_B}:2026-11-15`]);
    const detect = g.calls.find(c => c.url.pathname.includes(encodeURIComponent(CHAT_A)) && c.url.searchParams.get("$orderby") === "lastModifiedDateTime desc")!;
    expect(detect.url.searchParams.get("$filter")).toBe("lastModifiedDateTime gt 2026-11-16T09:00:00.000Z");
    const marks = parseTeamsChatCursor(out.cursor)!.marks;
    expect(marks[shortHash(`tchat:${CHAT_A}`)]).toBe("2026-11-16T10:30:00.000Z");
    expect(marks[shortHash(`tchat:${CHAT_B}`)]).toBe("2026-11-16T10:41:00.000Z");
  });

  it("leaves a chat alone when nothing was posted since its watermark", async () => {
    const first = world([chat(CHAT_B, "group", "Launch plan", "2026-11-15T12:00:00.000Z")], { [CHAT_B]: chatBMessages });
    const run1 = await drain(teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} }), first.client, TEAMS_CHAT_STREAM, null);
    const g = world([chat(CHAT_B, "group", "Launch plan", "2026-11-15T12:00:00.000Z")], { [CHAT_B]: chatBMessages });
    const out = await drain(teamsChatAdapter(account("teams_chat"), { now: () => T0 + 60_000, env: {} }), g.client, TEAMS_CHAT_STREAM, run1.cursor);
    expect(out.items).toEqual([]);
    expect(g.calls.map(c => c.url.pathname)).toEqual(["/v1.0/me/chats"]);
  });

  it("picks up an edit in a recently active chat with no new message, once the hourly edit check comes round", async () => {
    const first = world([chat(CHAT_A, "oneOnOne", null, "2026-11-16T09:00:00.000Z")], { [CHAT_A]: chatAMessages });
    const run1 = await drain(teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} }), first.client, TEAMS_CHAT_STREAM, null);
    // A cursor written before the edit check still reads.
    expect(parseTeamsChatCursor(JSON.stringify({ ...JSON.parse(run1.cursor!), editsAt: undefined }))).not.toBeNull();
    const edited = msg("a1", "2026-11-15T16:00:00.000Z", { modified: "2026-11-16T10:05:00.000Z", text: "Can you share the final deck?" });
    const messages = [...chatAMessages.slice(0, 3), edited];
    // The chat list still shows 09:00 as the last message: an edit does not move it.
    const listed = [chat(CHAT_A, "oneOnOne", null, "2026-11-16T09:00:00.000Z")];

    const soon = world(listed, { [CHAT_A]: messages });
    const quiet = await drain(teamsChatAdapter(account("teams_chat"), { now: () => T0 + 10 * 60_000, env: {} }), soon.client, TEAMS_CHAT_STREAM, run1.cursor);
    expect(quiet.items).toEqual([]);
    expect(soon.calls.map(c => c.url.pathname)).toEqual(["/v1.0/me/chats"]);

    const g = world(listed, { [CHAT_A]: messages });
    const out = await drain(teamsChatAdapter(account("teams_chat"), { now: () => T0 + 3_600_000, env: {} }), g.client, TEAMS_CHAT_STREAM, quiet.cursor);
    const items = rendered(out.items);
    expect(items.map(i => i.externalId)).toEqual([`${CHAT_A}:2026-11-15`]);
    expect(items[0]!.body).toContain("final deck");
    expect(parseTeamsChatCursor(out.cursor)!.marks[shortHash(`tchat:${CHAT_A}`)]).toBe("2026-11-16T10:05:00.000Z");
  });

  // Value: protects=an edit or a deletion in a chat nobody writes in any more reaches the stored day; fails_when=only chats with a recent message are asked for edits.
  it("picks up an edit in a chat quiet for weeks within a week, asking it once", async () => {
    const listed = [chat(CHAT_A, "oneOnOne", null, "2026-11-16T09:00:00.000Z")];
    const first = world(listed, { [CHAT_A]: chatAMessages });
    let cursor = (await drain(teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} }), first.client, TEAMS_CHAT_STREAM, null)).cursor;
    // Ten days on the chat is no longer a recent one.
    const quietAt = T0 + 10 * 86_400_000;
    cursor = (await drain(teamsChatAdapter(account("teams_chat"), { now: () => quietAt, env: {} }), first.client, TEAMS_CHAT_STREAM, cursor)).cursor;
    const edited = msg("a1", "2026-11-15T16:00:00.000Z", { modified: "2026-11-26T11:00:00.000Z", text: "Can you share the final deck?" });
    const g = world(listed, { [CHAT_A]: [...chatAMessages.slice(0, 3), edited] });
    const items: RenderedSyncItem[] = [];
    let asked = 0;
    for (let h = 1; h <= 7 * 24; h++) {
      const out = await drain(teamsChatAdapter(account("teams_chat"), { now: () => quietAt + h * 3_600_000, env: {} }), g.client, TEAMS_CHAT_STREAM, cursor);
      cursor = out.cursor;
      items.push(...rendered(out.items));
      asked = g.calls.filter(c => c.url.searchParams.get("$orderby") === "lastModifiedDateTime desc").length;
    }
    expect(items.map(i => i.externalId)).toEqual([`${CHAT_A}:2026-11-15`]);
    expect(items[0]!.body).toContain("final deck");
    expect(asked).toBe(1);
    // A week without a run is made up in the next one.
    const late = world(listed, { [CHAT_A]: [...chatAMessages.slice(0, 3), edited] });
    await drain(teamsChatAdapter(account("teams_chat"), { now: () => quietAt + 15 * 86_400_000, env: {} }), late.client, TEAMS_CHAT_STREAM, cursor);
    expect(late.calls.filter(c => c.url.searchParams.get("$orderby") === "lastModifiedDateTime desc")).toHaveLength(1);
  });

  it("an edit round over more recent chats than one queue holds checks every one of them", async () => {
    const ids = Array.from({ length: 520 }, (_, i) => `19:chat-${String(i).padStart(3, "0")}@thread.v2`);
    const last = "2026-11-16T09:00:00.000Z";
    const chats = ids.map(id => chat(id, "group", "Busy", last));
    const lastId = ids.at(-1)!;
    const byChat: Record<string, Array<ReturnType<typeof msg>>> = {};
    for (const id of ids) byChat[id] = [msg(`${id}-1`, last)];
    byChat[lastId] = [msg(`${lastId}-1`, last, { modified: "2026-11-16T10:30:00.000Z", text: "edited at the end of the list" })];
    // Graph lists chats 50 a page.
    const g = graph((url) => {
      if (url.pathname === "/v1.0/me/chats") {
        const skip = Number(url.searchParams.get("$skiptoken") ?? "0");
        const next = new URL(url.toString());
        next.searchParams.set("$skiptoken", String(skip + 50));
        return { body: { value: chats.slice(skip, skip + 50), ...(skip + 50 < chats.length ? { "@odata.nextLink": next.toString() } : {}) } };
      }
      return messagesRoute(byChat)(url);
    });
    const state = {
      v: 1, floor: "2026-10-17T10:00:00.000Z", marks: Object.fromEntries(ids.map(id => [shortHash(`tchat:${id}`), last])),
      queue: [], listing: null, editsAt: new Date(T0 - 2 * 3_600_000).toISOString(),
    };
    const adapter = teamsChatAdapter(account("teams_chat"), { now: () => T0 + 3_600_000, env: {} });
    let at: string | null = JSON.stringify(state);
    const items: SyncItem[] = [];
    for (let i = 0; ; i++) {
      if (i > 2000) throw new Error("stream never finished");
      const res = await page(adapter, g.client, TEAMS_CHAT_STREAM, at);
      items.push(...res.items);
      if (res.checkpoint !== null) at = res.checkpoint;
      if (res.done) break;
    }
    expect(rendered(items).map(i => i.externalId)).toEqual([`${lastId}:2026-11-16`]);
  });

  it("stores one day per page when the run's budget allows one, and resumes below it", async () => {
    const g = world([chat(CHAT_A, "oneOnOne", null, "2026-11-16T09:00:00.000Z")], { [CHAT_A]: chatAMessages });
    const adapter = teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} });
    const listed = await page(adapter, g.client, TEAMS_CHAT_STREAM, null, 1);
    const first = await page(adapter, g.client, TEAMS_CHAT_STREAM, listed.checkpoint, 1);
    expect(rendered(first.items).map(i => i.externalId)).toEqual([`${CHAT_A}:2026-11-16`]);
    expect(first.done).toBe(false);
    expect(parseTeamsChatCursor(first.checkpoint)!.queue[0]!.hi).toBe("2026-11-16T00:00:00.000Z");
    const second = await page(adapter, g.client, TEAMS_CHAT_STREAM, first.checkpoint, 1);
    expect(rendered(second.items).map(i => i.externalId)).toEqual([`${CHAT_A}:2026-11-15`]);
    expect(second.done).toBe(true);
    const resumed = g.calls.filter(c => c.url.searchParams.get("$orderby") === "createdDateTime desc").at(-1)!;
    expect(resumed.url.searchParams.get("$filter")).toBe("createdDateTime lt 2026-11-16T00:00:00.000Z");
  });

  it("reports a refused chat list as forbidden, naming the permission", async () => {
    const g = graph(url => (url.pathname === "/v1.0/me/chats" ? { status: 403, body: { error: { code: "Forbidden", message: "Missing scope permissions" } } } : null));
    const res = await teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} })
      .page({ client: g.client, account: account("teams_chat"), stream: TEAMS_CHAT_STREAM, cursor: null, page: 0 });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.response.class).toBe("forbidden");
    expect(res.response.error).toContain("Chat.Read");
    expect(g.calls).toHaveLength(1);
  });

  it("holds a chat Graph no longer shows instead of stopping the others", async () => {
    const list = listRoute([chat(CHAT_A, "oneOnOne", null, "2026-11-16T09:00:00.000Z"), chat(CHAT_B, "group", "Launch plan", "2026-11-15T12:00:00.000Z")]);
    const messages = messagesRoute({ [CHAT_B]: chatBMessages });
    const g = graph(url => list(url)
      ?? (url.pathname.includes(encodeURIComponent(CHAT_A)) ? { status: 404, body: { error: { code: "NotFound" } } } : messages(url)));
    const out = await drain(teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} }), g.client, TEAMS_CHAT_STREAM, null);
    const failed = out.items.filter(i => i.failure !== undefined);
    expect(failed).toHaveLength(1);
    expect(failed[0]!.failure).toMatchObject({ code: "chat_unavailable", holdNow: true });
    expect(rendered(out.items).map(i => i.externalId)).toEqual([`${CHAT_B}:2026-11-15`]);
  });

  // Value: protects=a chat Graph refused for a while loses nothing: everything since its last stored message is read once
  // it is shown again, and its held failure is settled; fails_when=the refusal moves the chat's watermark to now, or the
  // failure stays open for good; why_new=the test above never lets the chat come back.
  it("reads what a refused chat holds since its last stored message once Graph shows it again", async () => {
    const at = (h: number) => new Date(T0 + h * 3_600_000).toISOString();
    const adapterAt = (h: number) => teamsChatAdapter(account("teams_chat"), { now: () => T0 + h * 3_600_000, env: {} });
    const before = world([chat(CHAT_A, "oneOnOne", null, "2026-11-16T09:00:00.000Z")], { [CHAT_A]: chatAMessages });
    const first = await drain(adapterAt(0), before.client, TEAMS_CHAT_STREAM, null);

    const missed = msg("a5", at(1), { text: "The numbers changed" });
    const list = listRoute([chat(CHAT_A, "oneOnOne", null, at(1))]);
    const refusing = graph(url => list(url) ?? { status: 403, body: { error: { code: "Forbidden" } } });
    const refused = await drain(adapterAt(2), refusing.client, TEAMS_CHAT_STREAM, first.cursor);
    expect(refused.items.map(i => i.failure?.code)).toEqual(["chat_unavailable"]);

    // Shown again with nothing newer than what was missed.
    const back = world([chat(CHAT_A, "oneOnOne", null, at(1))], { [CHAT_A]: [missed, ...chatAMessages] });
    const adapter = adapterAt(3);
    const listed = await page(adapter, back.client, TEAMS_CHAT_STREAM, refused.cursor);
    const read = await page(adapter, back.client, TEAMS_CHAT_STREAM, listed.checkpoint);
    expect(rendered(read.items).map(i => i.body.includes("The numbers changed"))).toEqual([true]);
    expect(read.cleared).toEqual([refused.items[0]!.externalId]);
  });

  // Value: protects=in a group chat only a message that names the owner or quotes one of theirs is addressed to them,
  // while a one-to-one chat stays addressed throughout; fails_when=every group message counts as a reply the owner
  // owes; no_claim=the shape of mentions and quoted replies follows Graph's documentation, not a recorded tenant.
  it("marks a group message as addressed to the owner only when it names or answers them", async () => {
    const mention = (id: string) => [{ id: 0, mentionText: "x", mentioned: { user: { id, displayName: "x" }, application: null } }];
    const quote = (id: string) => [{ id: "q", contentType: "messageReference", content: JSON.stringify({ messageId: "g1", messageSender: { user: { id } } }) }];
    const group = [
      { ...msg("g5", "2026-11-15T12:05:00.000Z", { from: "bob", text: "Bob to Ada?" }), attachments: quote("user-ada") },
      { ...msg("g4", "2026-11-15T12:04:00.000Z", { from: "bob", text: "On your point: why?" }), attachments: quote(SELF) },
      { ...msg("g3", "2026-11-15T12:03:00.000Z", { text: "Bob, ready?" }), mentions: mention("user-bob") },
      { ...msg("g2", "2026-11-15T12:02:00.000Z", { text: "Owner, can you check?" }), mentions: mention(SELF) },
      msg("g1", "2026-11-15T12:01:00.000Z", { text: "Who is in today?" }),
    ];
    const g = world([chat(CHAT_A, "oneOnOne", null, "2026-11-16T09:00:00.000Z"), chat(CHAT_B, "group", "Launch plan", "2026-11-15T12:05:00.000Z")],
      { [CHAT_A]: chatAMessages, [CHAT_B]: group });
    const items = rendered((await drain(teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} }), g.client, TEAMS_CHAT_STREAM, null)).items);
    const toMe = (id: string) => {
      const loop = items.find(i => i.externalId === id)!.enrich?.loop;
      return loop?.kind === "chat" ? loop.messages.map(m => m.toMe) : null;
    };
    expect(toMe(`${CHAT_B}:2026-11-15`)).toEqual([false, true, false, true, false]);
    expect(toMe(`${CHAT_A}:2026-11-15`)).toEqual([true]);
  });

  it("reads a day longer than one walk to its end instead of storing part of it", async () => {
    const busy = Array.from({ length: 1001 }, (_, i) => msg(`busy-${i}`, new Date(Date.parse("2026-11-15T23:00:00.000Z") - i * 60_000).toISOString(), { text: `line ${i}` }));
    const older = msg("older", "2026-11-14T08:00:00.000Z", { text: "yesterday" });
    const g = world([chat(CHAT_B, "group", "Launch plan", "2026-11-15T23:00:00.000Z")], { [CHAT_B]: [...busy, older] });
    const out = await drain(teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} }), g.client, TEAMS_CHAT_STREAM, null);
    const day = rendered(out.items).find(i => i.externalId === `${CHAT_B}:2026-11-15`)!;
    expect(day.body).toContain("1001 messages");
    expect(rendered(out.items).map(i => i.externalId)).toContain(`${CHAT_B}:2026-11-14`);
  });

  it("removes meeting credentials from a chat's topic and its people's names too", async () => {
    const named = { ...msg("n1", "2026-11-15T12:00:00.000Z", { text: "hello" }), from: user("user-x", "Dial-in Passcode: 551234") };
    const g = world([chat(CHAT_B, "group", "Standup Passcode: 482913", "2026-11-15T12:00:00.000Z")], { [CHAT_B]: [named] });
    const out = await drain(teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} }), g.client, TEAMS_CHAT_STREAM, null);
    const page = rendered(out.items)[0]!;
    expect(`${page.title}\n${page.body}`).not.toContain("482913");
    expect(page.body).not.toContain("551234");
  });

  it("keeps listing chats past one page cap, across pages of the stream", async () => {
    const chats = Array.from({ length: 22 }, (_, i) => chat(`19:many-${i}@thread.v2`, "group", `Chat ${i}`, "2026-11-15T12:00:00.000Z"));
    const byChat = Object.fromEntries(chats.map(c => [c.id, [msg(`m-${c.id}`, "2026-11-15T12:00:00.000Z", { text: "hi" })]]));
    const messages = messagesRoute(byChat);
    const g = graph((url) => {
      if (url.pathname !== "/v1.0/me/chats") return messages(url);
      const at = Number(url.searchParams.get("$skiptoken") ?? "0");
      const next = new URL(url.toString());
      next.searchParams.set("$skiptoken", String(at + 1));
      return { body: { value: [chats[at]], ...(at + 1 < chats.length ? { "@odata.nextLink": next.toString() } : {}) } };
    });
    const out = await drain(teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} }), g.client, TEAMS_CHAT_STREAM, null);
    expect(rendered(out.items)).toHaveLength(22);
  });
});

describe("teams history chosen by a person", () => {
  const ago = (days: number) => T0 - days * 86_400_000;
  const iso = (days: number) => new Date(ago(days)).toISOString();
  const budget = { remaining: 500, perRun: 500 };

  it("chats: a first sync starts at the chosen history, and the live floor never follows a later choice", async () => {
    const g = graph(url => (url.pathname === "/v1.0/me/chats" ? { body: { value: [] } } : null));
    const chosen = teamsChatAdapter(account("teams_chat", { history_from: iso(700), retention_days: 0 }), { now: () => T0, env: {} });
    const { cursor } = await drain(chosen, g.client, TEAMS_CHAT_STREAM, null);
    expect(chosen.older!.floor(TEAMS_CHAT_STREAM, cursor!)).toBe(ago(700));
    const longer = teamsChatAdapter(account("teams_chat", { history_from: iso(1000), retention_days: 0 }), { now: () => T0, env: {} });
    expect(longer.older!.floor(TEAMS_CHAT_STREAM, cursor!)).toBe(ago(700));
  });

  it("chats: renders the days both ends fall in whole, goes on at its place, and passes over a chat that is gone", async () => {
    // Noon and evening of the last day, on both sides of `to`, and the same of the first day around `from`.
    const list = [msg("n4", "2026-10-10T18:00:00.000Z", { text: "after the end" }), msg("n3", "2026-10-10T06:00:00.000Z", { text: "before the end" }),
      msg("n2", "2026-09-10T18:00:00.000Z", { text: "after the start" }), msg("n1", "2026-09-10T06:00:00.000Z", { text: "before the start" }), msg("n0", "2026-09-09T06:00:00.000Z", { text: "too old" })];
    const listed = [chat(CHAT_A, "group", "A", "2026-11-16T09:00:00.000Z"), chat(CHAT_B, "group", "B", "2026-10-10T18:00:00.000Z"),
      { ...chat(CHAT_OLD, "group", "New", "2026-11-16T09:00:00.000Z"), createdDateTime: "2026-11-01T00:00:00Z" }];
    const messages = messagesRoute({ [CHAT_B]: list });
    const g = graph((url) => {
      if (url.pathname === "/v1.0/me/chats") return { body: { value: listed } };
      return url.pathname.includes(encodeURIComponent(CHAT_A)) ? { status: 404, body: { error: { code: "NotFound" } } } : messages(url);
    });
    const load = async (first: string | null) => {
      const adapter = teamsChatAdapter(account("teams_chat"), { now: () => T0, env: {} });
      const items: SyncItem[] = [];
      let pos: string | null = first;
      const places: string[] = [];
      do {
        const r = await adapter.older!.page!({ client: g.client, account: account("teams_chat"), stream: TEAMS_CHAT_STREAM,
          from: Date.parse("2026-09-10T12:00:00Z"), to: Date.parse("2026-10-10T12:00:00Z"), pos, budget: { remaining: 1, perRun: 1 } });
        if (!r.ok) throw new Error(r.response.error!);
        items.push(...r.items);
        pos = r.pos;
        if (pos !== null) places.push(pos);
      } while (pos !== null);
      return { items, places };
    };
    const whole = await load(null);
    expect(whole.items.map(i => i.externalId)).toEqual([`${CHAT_B}:2026-10-10`, `${CHAT_B}:2026-09-10`]);
    const [last, first] = rendered(whole.items).map(i => i.body);
    expect(last).toContain("after the end");
    expect(last).toContain("before the end");
    expect(first).toContain("after the start");
    expect(first).toContain("before the start");
    // A chat begun after the range is not asked for its messages.
    expect(g.calls.some(c => c.url.pathname.includes(encodeURIComponent(CHAT_OLD)))).toBe(false);
    const place = `${shortHash(`tchat:${CHAT_B}`)}@2026-10-10`;
    expect(whole.places).toContain(place);
    expect((await load(place)).items.map(i => i.externalId)).toEqual([`${CHAT_B}:2026-09-10`]);
    // A place it cannot read starts the range over.
    expect((await load("something else")).items).toHaveLength(2);
  });

  it("chats and transcripts: a held item of the longer history is fetched again, one before it is released", async () => {
    const chosen = { history_from: iso(90), retention_days: 0 };
    const day = iso(60).slice(0, 10);
    const messages = messagesRoute({ [CHAT_A]: [msg("h1", `${day}T08:00:00.000Z`, { text: "held words" })] });
    const g = graph(url => (url.pathname === `/v1.0/chats/${encodeURIComponent(CHAT_A)}` ? { body: { id: CHAT_A, chatType: "group", topic: "A" } }
      : url.pathname === "/v1.0/me/calendarView" ? { body: { value: [] } } : messages(url)));
    const chats = teamsChatAdapter(account("teams_chat", chosen), { now: () => T0, env: {} });
    const transcripts = teamsTranscriptsAdapter(account("teams_transcripts", chosen), { now: () => T0, env: {} });
    const again = async (adapter: SyncAdapter, externalId: string, version: string | null) => (await adapter.refetch!({
      client: g.client, account: account("x"), externalId, version, holds: async () => true,
      cursor: async () => JSON.stringify({ v: 1, floor: iso(30), marks: {}, queue: [], listing: null }) }))!.kind;
    expect(await again(chats, `${CHAT_A}:${day}`, null)).toBe("item");
    expect(await again(chats, `${CHAT_A}:${iso(100).slice(0, 10)}`, null)).toBe("released");
    expect(await again(transcripts, "transcript:x", `${iso(60)}|${iso(60)}`)).toBe("failed");
    expect(await again(transcripts, "transcript:x", `${iso(100)}|${iso(100)}`)).toBe("released");
  });

  // Value: protects=a chat left out is asked for on no path: the list, a queue an earlier run left, an older load, a
  // single read; fails_when=any of them fetches its messages again, or its watermark is lost with the queue; seam=none
  it("chats: asks for nothing of a chat left out, on any path, and keeps where it was read to", async () => {
    const list = [chat(CHAT_A, "group", "A", "2026-11-16T09:00:00.000Z"), chat(CHAT_B, "group", "B", "2026-11-15T12:00:00.000Z")];
    const messages = messagesRoute({ [CHAT_A]: chatAMessages, [CHAT_B]: chatBMessages });
    const g = graph(url => (url.pathname === "/v1.0/me/chats" ? { body: { value: list } } : messages(url)));
    const acc = account("teams_chat", { exclude_chats: [CHAT_B] });
    const adapter = teamsChatAdapter(acc, { now: () => T0, env: {} });
    const queued = { id: CHAT_B, type: "group", topic: "B", detected: true, mark: iso(5), days: ["2026-11-15"], lo: "2026-11-15T00:00:00.000Z", hi: null };
    const mark = { [shortHash(`tchat:${CHAT_B}`)]: iso(5) };
    const out = await drain(adapter, g.client, TEAMS_CHAT_STREAM, JSON.stringify({ v: 1, floor: iso(30), marks: mark, listing: null, queue: [queued] }));
    expect(rendered(out.items).map(i => i.externalId).sort()).toEqual([`${CHAT_A}:2026-11-15`, `${CHAT_A}:2026-11-16`]);
    expect(parseTeamsChatCursor(out.cursor)!.marks).toMatchObject(mark);
    expect(parseTeamsChatCursor(out.cursor)!.queue).toEqual([]);

    let pos: string | null = null;
    do {
      const r = await adapter.older!.page!({ client: g.client, account: acc, stream: TEAMS_CHAT_STREAM, from: Date.parse("2026-10-01T00:00:00Z"), to: T0, pos, budget: { remaining: 9, perRun: 9 } });
      if (!r.ok) throw new Error(r.response.error!);
      expect(r.items.every(i => i.externalId.startsWith(CHAT_A))).toBe(true);
      pos = r.pos;
    } while (pos !== null);
    const again = await adapter.refetch!({ client: g.client, account: acc, externalId: `${CHAT_B}:2026-11-15`, version: null, cursor: async () => out.cursor, holds: async () => true });
    expect(again).toEqual({ kind: "released" });
    expect(g.calls.some(c => c.url.pathname.includes(encodeURIComponent(CHAT_B)))).toBe(false);
  });

  it("chats: a cursor naming more changed days than a year has still reads, up to what one detect step can find", () => {
    const days = Array.from({ length: 500 }, (_, i) => iso(i + 1).slice(0, 10)).reverse();
    const queued = (d: string[]) => JSON.stringify({ v: 1, floor: iso(1000), marks: {}, listing: null,
      queue: [{ id: CHAT_A, type: "group", topic: null, detected: true, mark: iso(0), days: d, lo: `${d[0]}T00:00:00.000Z`, hi: null }] });
    expect(parseTeamsChatCursor(queued(days))?.queue[0]!.days).toHaveLength(500);
    expect(parseTeamsChatCursor(queued(["2020-01-01", ...days]))).toBeNull();
  });

  it("transcripts: the live floor is the stored one, or for an older cursor the default window's, never the later choice", () => {
    const at = (config: Record<string, unknown>, cursor: unknown, memberId: string | null = null) =>
      teamsTranscriptsAdapter({ ...account("teams_transcripts", config), memberId }, { now: () => T0, env: {} }).older!.floor(TEAMS_TRANSCRIPTS_STREAM, JSON.stringify(cursor));
    const done = { v: 1, scannedTo: iso(0), pos: null };
    expect(at({ history_from: iso(200) }, { ...done, floor: iso(35) })).toBe(ago(35));
    expect(at({ history_from: iso(200) }, done)).toBe(ago(30));
    expect(at({ history_from: iso(200) }, done, "alice")).toBe(ago(14));
    // Not known while the first pass is still reading.
    expect(at({}, { v: 1, scannedTo: null, pos: iso(20), floor: iso(30) })).toBeNull();
  });

  it("transcripts: a tenant that turned them off stops an older load too", async () => {
    const g = graph((url) => {
      if (url.pathname === "/v1.0/me/calendarView") {
        return { body: { value: [{ id: "e", iCalUId: "e", subject: "x", type: "singleInstance", start: { dateTime: "2026-10-01T08:00:00", timeZone: "UTC" }, end: { dateTime: "2026-10-01T09:00:00", timeZone: "UTC" }, onlineMeeting: { joinUrl: JOIN_LINK } }] } };
      }
      if (url.pathname === "/v1.0/me/onlineMeetings") return { body: { value: [{ id: "m" }] } };
      return { status: 403, body: { error: { code: "Forbidden", innerError: { code: "GraphAccessToTranscriptsDisabled" } } } };
    });
    const acct = account("teams_transcripts");
    const r = await teamsTranscriptsAdapter(acct, { now: () => T0, env: {} }).older!.page!({
      client: g.client, account: acct, stream: TEAMS_TRANSCRIPTS_STREAM, from: Date.parse("2026-10-01T00:00:00Z"), to: Date.parse("2026-10-02T00:00:00Z"), pos: null, budget });
    expect(r.ok).toBe(false);
  });
});

describe("webvtt transcripts", () => {
  it("reads speakers from voice tags, joins a speaker's consecutive cues, and drops cue ids and inline tags", () => {
    const vtt = [
      "WEBVTT",
      "",
      "3a7c1d/12-0",
      "00:00:01.000 --> 00:00:02.500",
      "<v Ada Lovelace>Good morning,</v>",
      "",
      "00:00:02.500 --> 00:00:04.000",
      "<v Ada Lovelace>let us <c.loud>start</c>.</v>",
      "",
      "00:00:04.000 --> 00:00:05.000",
      "<v Bob>Agreed.</v>",
      "",
      "00:00:05.000 --> 00:00:06.000",
      "No speaker here",
    ].join("\r\n");
    expect(parseVtt(vtt)).toEqual([
      { speaker: "Ada Lovelace", text: "Good morning, let us start." },
      { speaker: "Bob", text: "Agreed." },
      { speaker: "", text: "No speaker here" },
    ]);
    expect(parseVtt("not a transcript")).toEqual([]);
  });

  it("reads the unattributed format, which has cues but no WEBVTT header", () => {
    expect(parseVtt("00:00:16.246 --> 00:00:17.726\nThis is a transcript test.\n\n00:00:18.000 --> 00:00:19.000\nSecond line.\n"))
      .toEqual([{ speaker: "", text: "This is a transcript test. Second line." }]);
  });

  it("reads cues whose offsets are negative, as Graph may write them", () => {
    const mixed = ["WEBVTT", "", "-00:00:01.500 --> 00:00:00.500", "<v Ada>Before zero.</v>", "", "00:00:00.500 --> 00:00:02.000", "<v Bob>After zero.</v>", ""].join("\n");
    expect(parseVtt(mixed)).toEqual([{ speaker: "Ada", text: "Before zero." }, { speaker: "Bob", text: "After zero." }]);
    const allNegative = "-00:00:03.000 --> -00:00:02.000\nFirst.\n\n-00:00:02.000 --> -00:00:01.000\nSecond.\n";
    expect(parseVtt(allNegative)).toEqual([{ speaker: "", text: "First. Second." }]);
  });
});

describe("teams transcripts adapter", () => {
  const joinOne = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_one%40thread.v2/0?context=%7b%22Tid%22%3a%22t%22%7d";
  const joinTwo = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_two%40thread.v2/0?context=%7b%7d";
  const event = (id: string, iCalUId: string, subject: string, start: string, end: string, join: string | null, extra: Record<string, unknown> = {}) => ({
    id, iCalUId, subject, type: "singleInstance", isCancelled: false,
    start: { dateTime: start, timeZone: "UTC" }, end: { dateTime: end, timeZone: "UTC" },
    isOnlineMeeting: join !== null, onlineMeeting: join === null ? null : { joinUrl: join },
    organizer: { emailAddress: { name: "Ada", address: "ada@example.test" } },
    attendees: [{ type: "required", emailAddress: { name: "Bob", address: "bob@example.test" }, status: { response: "accepted" } }],
    ...extra,
  });
  const events = [
    event("ev-1", "ical-e1", "Weekly sync", "2026-11-15T14:00:00.0000000", "2026-11-15T15:00:00.0000000", joinOne),
    event("ev-2", "ical-occ", "Standup", "2026-11-16T08:00:00.0000000", "2026-11-16T08:30:00.0000000", joinTwo, { type: "occurrence", seriesMasterId: "series-1" }),
    event("ev-3", "ical-e3", "Lunch", "2026-11-15T12:00:00.0000000", "2026-11-15T13:00:00.0000000", null),
  ];
  const vttOne = [
    "WEBVTT", "",
    "00:00:01.000 --> 00:00:02.000", "<v Ada>First point.</v>", "",
    "00:00:02.000 --> 00:00:03.000", "<v Ada>Second point.</v>", "",
    "00:00:03.000 --> 00:00:04.000", "<v Bob>Dial in again, Passcode: 551234</v>", "",
  ].join("\n");

  function transcriptWorld(opts: { disabled?: boolean; masterDown?: boolean; contentDenied?: boolean } = {}) {
    return graph((url, call): Reply | null => {
      const p = url.pathname;
      if (p === "/v1.0/me/calendarView") return { body: { value: events } };
      if (p === "/v1.0/me/events/series-1") return opts.masterDown ? { status: 503, body: { error: { code: "ServiceUnavailable" } } } : { body: { id: "series-1", iCalUId: "ical-series" } };
      if (p === "/v1.0/me/onlineMeetings") {
        const filter = url.searchParams.get("$filter");
        if (filter === `JoinWebUrl eq '${encodeURIComponent(joinOne)}'`) return { body: { value: [{ id: "meeting-one" }] } };
        if (filter === `JoinWebUrl eq '${encodeURIComponent(joinTwo)}'`) return { body: { value: [{ id: "meeting-two" }] } };
        return { body: { value: [] } };
      }
      if (opts.disabled && p.endsWith("/transcripts")) {
        return { status: 403, body: { error: { code: "Forbidden", message: "disabled", innerError: { code: "GraphAccessToTranscriptsDisabled" } } } };
      }
      if (p === "/v1.0/me/onlineMeetings/meeting-one/transcripts") {
        return { body: { value: [{ id: "tr-1", meetingId: "meeting-one", createdDateTime: "2026-11-15T14:02:00Z", endDateTime: "2026-11-15T14:58:00Z" }] } };
      }
      if (p === "/v1.0/me/onlineMeetings/meeting-two/transcripts") {
        return {
          body: {
            value: [
              { id: "tr-2", meetingId: "meeting-two", createdDateTime: "2026-11-16T08:01:00Z", endDateTime: "2026-11-16T08:29:00Z" },
              { id: "tr-3", meetingId: "meeting-two", createdDateTime: "2026-11-16T09:55:00Z", endDateTime: null },
            ],
          },
        };
      }
      if (p === "/v1.0/me/onlineMeetings/meeting-one/transcripts/tr-1/content") return opts.contentDenied ? { status: 403, body: { error: { code: "Forbidden" } } } : { body: vttOne };
      if (p === "/v1.0/me/onlineMeetings/meeting-two/transcripts/tr-2/content") {
        if (call.accept === "application/vnd.microsoft.graph.transcript+text") return { body: "00:00:01.000 --> 00:00:03.000\nHello all\n" };
        return { status: 403, body: { error: { code: "Forbidden", innerError: { code: "SpeakerAttributionNotAllowed" } } } };
      }
      return null;
    });
  }

  it("stores each finished transcript as a meeting page linked to its calendar event page", async () => {
    const g = transcriptWorld();
    const adapter = teamsTranscriptsAdapter(account("teams_transcripts"), { now: () => T0, env: {} });
    const out = await drain(adapter, g.client, TEAMS_TRANSCRIPTS_STREAM, null);
    const items = rendered(out.items);
    expect(items).toHaveLength(2);

    const ref = accountRef(OWNER, "microsoft");
    const weekly = items.find(i => i.title === "Weekly sync")!;
    expect(weekly.type).toBe("connector-meeting");
    expect(weekly.body).toContain("Ada: First point. Second point.");
    expect(weekly.body).not.toContain("551234");
    const eventSlug = `calendar/${ref}/${shortHash("ical:ical-e1")}`;
    expect(weekly.body).toContain(`Calendar event: [[${eventSlug}]]`);
    expect(weekly.truth!.calendar_event).toBe(eventSlug);
    expect(weekly.truth!.event_dedupe_key).toBe(shortHash("ical:ical-e1"));
    // The meeting page is its own page, never a second copy of the event.
    expect(weekly.dedupeKey ?? null).toBeNull();
    expect(weekly.slug.startsWith(`meeting/${ref}/2026-11-15-`)).toBe(true);
    expect(weekly.enrich?.participants.map(p => p.name)).toEqual(expect.arrayContaining(["Ada", "Bob"]));

    // An occurrence links to its series' page, whose key is the master's iCalUID.
    const standup = items.find(i => i.title === "Standup")!;
    expect(standup.body).toContain(`[[calendar/${ref}/${shortHash("ical:ical-series")}]]`);
    // The tenant keeps speakers out: the unattributed text is read instead.
    expect(standup.body).toContain("Speaker: Hello all");

    const encoded = g.calls.find(c => c.url.pathname === "/v1.0/me/onlineMeetings")!;
    expect(encoded.url.search).toContain(encodeURIComponent(encodeURIComponent(joinOne).slice(0, 20)));
    // A transcript still being written is left for a later run.
    expect(g.calls.some(c => c.url.pathname.includes("tr-3"))).toBe(false);
    expect(JSON.parse(out.cursor!)).toEqual({ v: 1, scannedTo: new Date(T0).toISOString(), pos: null, floor: "2026-10-17T10:00:00.000Z" });
    // The window is read one day at a time (with the day before, for meetings that ran late), so no listing cap can skip a meeting.
    const views = g.calls.filter(c => c.url.pathname === "/v1.0/me/calendarView");
    expect(views.length).toBeGreaterThanOrEqual(30);
    for (const v of views) expect(Date.parse(v.url.searchParams.get("endDateTime")!) - Date.parse(v.url.searchParams.get("startDateTime")!)).toBeLessThanOrEqual(2 * 86_400_000);
  });

  // Value: protects=two members on one Teams meeting each keep their own copy of its transcript, named by their own
  // account, so neither page collides with or overwrites the other; fails_when=the meeting slug drops the account
  // ref and the second member's sync writes over the first member's page.
  it("gives two members on one meeting a page each", async () => {
    const pages = async (label: string, memberId: string) => {
      const acct = { ...account("teams_transcripts"), accountLabel: label, memberId };
      const out = await drain(teamsTranscriptsAdapter(acct, { now: () => T0, env: {} }), transcriptWorld().client, TEAMS_TRANSCRIPTS_STREAM, null);
      return rendered(out.items).filter(i => i.title === "Weekly sync");
    };
    const [alice] = await pages("alice@example.test", "alice");
    const [bob] = await pages("bob@example.test", "bob");
    expect(alice!.slug.startsWith(`meeting/${accountRef("alice@example.test", "microsoft")}/2026-11-15-`)).toBe(true);
    expect(bob!.slug.startsWith(`meeting/${accountRef("bob@example.test", "microsoft")}/2026-11-15-`)).toBe(true);
    expect(alice!.slug).not.toBe(bob!.slug);
    expect(alice!.externalId).toBe(bob!.externalId);
  });

  // Value: protects=a run fetches at most 25 transcripts per account and lists the rest again on the next run;
  // fails_when=a member with a busy calendar pulls every transcript of the window in one run.
  it("fetches at most 25 transcripts in one run and resumes the rest", async () => {
    const join = (i: number) => `https://teams.microsoft.com/l/meetup-join/19%3abusy_${i}%40thread.v2/0?context=%7b%7d`;
    const busy = Array.from({ length: 30 }, (_, i) => event(`ev-b${i}`, `ical-b${i}`, `Call ${i}`, `2026-11-15T${String(8 + Math.floor(i / 4)).padStart(2, "0")}:${String((i % 4) * 15).padStart(2, "0")}:00.0000000`,
      `2026-11-15T${String(8 + Math.floor(i / 4)).padStart(2, "0")}:${String((i % 4) * 15 + 10).padStart(2, "0")}:00.0000000`, join(i)));
    const g = graph((url): Reply | null => {
      const p = url.pathname;
      if (p === "/v1.0/me/calendarView") return { body: { value: busy } };
      if (p === "/v1.0/me/onlineMeetings") {
        const i = busy.findIndex((_, n) => url.searchParams.get("$filter") === `JoinWebUrl eq '${encodeURIComponent(join(n))}'`);
        return { body: { value: i < 0 ? [] : [{ id: `meeting-b${i}` }] } };
      }
      const list = /^\/v1\.0\/me\/onlineMeetings\/meeting-b(\d+)\/transcripts$/.exec(p);
      if (list) {
        const ev = busy[Number(list[1])]!;
        const at = `${ev.start.dateTime.slice(0, 19)}Z`;
        return { body: { value: [{ id: `tr-b${list[1]}`, createdDateTime: at, endDateTime: at }] } };
      }
      if (/\/transcripts\/tr-b\d+\/content$/.test(p)) return { body: vttOne };
      return null;
    });
    const adapter = teamsTranscriptsAdapter(account("teams_transcripts"), { now: () => T0, env: {} });
    const first = await drain(adapter, g.client, TEAMS_TRANSCRIPTS_STREAM, JSON.stringify({ v: 1, scannedTo: null, pos: "2026-11-15T00:00:00.000Z" }));
    expect(rendered(first.items)).toHaveLength(25);
    expect(g.calls.filter(c => c.url.pathname.endsWith("/content"))).toHaveLength(25);
    // The cut slice is listed again by the next run, which fetches what is left.
    expect(JSON.parse(first.cursor!).pos).toBe("2026-11-15T00:00:00.000Z");
    const next = teamsTranscriptsAdapter(account("teams_transcripts"), { now: () => T0, env: {} });
    const res = await next.page({ client: g.client, account: account("teams_transcripts"), stream: TEAMS_TRANSCRIPTS_STREAM, cursor: first.cursor, page: 0, budget: { remaining: 500, perRun: 500 } });
    expect(res.ok && rendered(res.items).length).toBe(25);

    // A run whose older turn comes first keeps half the limit for the new ones.
    const turn = teamsTranscriptsAdapter(account("teams_transcripts"), { now: () => T0, env: {} });
    const older = await turn.older!.page!({ client: g.client, account: account("teams_transcripts"), stream: TEAMS_TRANSCRIPTS_STREAM, from: Date.parse("2026-11-15T00:00:00Z"), to: Date.parse("2026-11-16T00:00:00Z"), pos: null, budget: { remaining: 500, perRun: 500 } });
    expect(older.ok && [rendered(older.items).length, older.spent]).toEqual([12, true]);
    const live = await turn.page({ client: g.client, account: account("teams_transcripts"), stream: TEAMS_TRANSCRIPTS_STREAM, cursor: first.cursor, page: 0, budget: { remaining: 500, perRun: 500 } });
    expect(live.ok && rendered(live.items).length).toBe(13);
  });

  // Value: protects=a member's first transcript pass reads at most the last 14 days, the owner's keeps its window;
  // fails_when=200 members' first syncs each walk 30 days (or a longer configured window) of calendar.
  it("reads at most 14 days back on a member's first pass", async () => {
    const views = async (memberId: string | null) => {
      const g = transcriptWorld();
      await drain(teamsTranscriptsAdapter({ ...account("teams_transcripts", { history_days: 40 }), memberId }, { now: () => T0, env: {} }), g.client, TEAMS_TRANSCRIPTS_STREAM, null);
      const starts = g.calls.filter(c => c.url.pathname === "/v1.0/me/calendarView").map(c => Date.parse(c.url.searchParams.get("startDateTime")!));
      // Each slice is listed with the day before it, for meetings that ran past midnight.
      return Math.round((T0 - Math.min(...starts)) / 86_400_000) - 1;
    };
    expect(await views("alice")).toBe(14);
    expect(await views(null)).toBe(40);
  });

  // Value: protects=an account's run stops at its request allowance even inside one page of many meetings, keeps what it
  // finished, and the next run resumes after the last meeting it fully read, so a calendar of hundreds of meetings is
  // read through in a few runs and never from scratch; fails_when=the allowance is checked only between pages (a page
  // sends 500 requests), the cut loses the page, or the next run starts the day over and never gets past the cut.
  it("stops at the run's request allowance inside a page and resumes after the last meeting it read", async () => {
    const join = (i: number) => `https://teams.microsoft.com/l/meetup-join/19%3amany_${i}%40thread.v2/0?context=%7b%7d`;
    const hh = (i: number) => `${String(Math.floor(i / 12) + 1).padStart(2, "0")}:${String((i % 12) * 5).padStart(2, "0")}`;
    const many = Array.from({ length: 250 }, (_, i) => event(`ev-m${i}`, `ical-m${i}`, `Call ${i}`, `2026-11-15T${hh(i)}:00.0000000`, `2026-11-15T${hh(i)}:04:00.0000000`, join(i)));
    const calls: string[] = [];
    const fetch: FetchFn = async (raw) => {
      const url = new URL(raw);
      calls.push(url.pathname);
      const p = url.pathname;
      if (p === "/v1.0/me/calendarView") return Response.json({ value: many });
      if (p === "/v1.0/me/onlineMeetings") {
        const i = many.findIndex((_, n) => url.searchParams.get("$filter") === `JoinWebUrl eq '${encodeURIComponent(join(n))}'`);
        return Response.json({ value: i < 0 ? [] : [{ id: `meeting-m${i}` }] });
      }
      if (/^\/v1\.0\/me\/onlineMeetings\/meeting-m\d+\/transcripts$/.test(p)) return Response.json({ value: [] });
      return Response.json({ error: { code: "NotFound" } }, { status: 404 });
    };
    let cursor: string | null = JSON.stringify({ v: 1, scannedTo: null, pos: "2026-11-15T00:00:00.000Z" });
    const perRun: number[] = [];
    let done = false;
    for (let run = 0; run < 8 && !done; run++) {
      const before = calls.length;
      const client = new ConnectorClient({ origin: GRAPH, token: TOKEN, fetch, now: () => T0, sleep: async () => {}, maxRetries: 0, minSpacingMs: 0, requestAllowance: 300 });
      const adapter = teamsTranscriptsAdapter(account("teams_transcripts"), { now: () => T0, env: {} });
      for (let page = 0; page < 10; page++) {
        const res = await adapter.page({ client, account: account("teams_transcripts"), stream: TEAMS_TRANSCRIPTS_STREAM, cursor, page, budget: { remaining: 500, perRun: 500 } });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        if (res.checkpoint !== null) cursor = res.checkpoint;
        if (res.done) done = true;
        if (res.done || res.spent) break;
      }
      perRun.push(calls.length - before);
    }
    expect(done).toBe(true);
    expect(Math.max(...perRun)).toBeLessThanOrEqual(300);
    expect(calls).toContain("/v1.0/me/onlineMeetings/meeting-m249/transcripts");
    // Each day's slice also lists the day before (meetings that ran past midnight), so the 250 meetings are read in
    // both slices: four runs of at most 300 requests. A resumed run skips what an earlier run of its slice read: only
    // the meeting a run stopped in is looked up again.
    expect(perRun.length).toBe(4);
    expect(calls.filter((c) => c === "/v1.0/me/onlineMeetings").length).toBeLessThanOrEqual(500 + perRun.length);
  });

  /** Pages of the stream until one fails or the stream is done; the last result. */
  async function firstFailure(g: ReturnType<typeof transcriptWorld>) {
    const adapter = teamsTranscriptsAdapter(account("teams_transcripts"), { now: () => T0, env: {} });
    let cursor: string | null = null;
    for (let i = 0; i < 60; i++) {
      const res = await adapter.page({ client: g.client, account: account("teams_transcripts"), stream: TEAMS_TRANSCRIPTS_STREAM, cursor, page: i });
      if (!res.ok || res.done) return res;
      if (res.checkpoint !== null) cursor = res.checkpoint;
    }
    throw new Error("stream never finished");
  }

  it("reports transcripts turned off for the organization as forbidden, by its code", async () => {
    const res = await firstFailure(transcriptWorld({ disabled: true }));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.response.class).toBe("forbidden");
    expect(res.response.error).toContain("GraphAccessToTranscriptsDisabled");
  });

  it("holds a transcript Graph will not show at its own version, so the held check can skip it later", async () => {
    const out = await drain(teamsTranscriptsAdapter(account("teams_transcripts"), { now: () => T0, env: {} }), transcriptWorld({ contentDenied: true }).client, TEAMS_TRANSCRIPTS_STREAM, null);
    const failed = out.items.filter(i => i.failure !== undefined);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ version: "2026-11-15T14:02:00.000Z|2026-11-15T14:58:00.000Z", failure: { code: "transcript_unavailable", holdNow: true } });
    expect(rendered(out.items).map(i => i.title)).toEqual(["Standup"]);
  });

  it("does not spend the run's budget on a transcript the engine holds", async () => {
    const heldId = `transcript:${shortHash("meeting-one:tr-1")}`;
    const engine = {
      query: async (sql: string, params: unknown[]) => (sql.includes("FROM connector_items WHERE account_id = $1 AND external_id = $2") && params[1] === heldId
        ? {
            rows: [{
              external_id: heldId, external_version: "2026-11-15T14:02:00.000Z|2026-11-15T14:58:00.000Z", page_slug: null, dedupe_key: null, content_hash: null,
              deleted_upstream_at: null, fail_count: 3, held_reason: "repeated_failure", held_until: new Date(T0 + 86_400_000).toISOString(),
            }],
          }
        : { rows: [] }),
    } as unknown as Engine;
    const g = transcriptWorld();
    const adapter = teamsTranscriptsAdapter(account("teams_transcripts"), { now: () => T0, env: {}, engine });
    const res = await adapter.page({
      client: g.client, account: account("teams_transcripts"), stream: TEAMS_TRANSCRIPTS_STREAM,
      cursor: JSON.stringify({ v: 1, scannedTo: null, pos: "2026-11-15T10:00:00.000Z" }), page: 0, budget: { remaining: 1, perRun: 1 },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(rendered(res.items).map(i => i.title)).toEqual(["Standup"]);
    expect(res.done).toBe(true);
    expect(g.calls.some(c => c.url.pathname.endsWith("/tr-1/content"))).toBe(false);
  });

  it("finds meetings on every selected calendar, not only the default one", async () => {
    const joinThree = "https://teams.microsoft.com/l/meetup-join/19%3ameeting_three%40thread.v2/0?context=%7b%7d";
    const board = event("ev-9", "ical-board", "Board review", "2026-11-15T16:00:00.0000000", "2026-11-15T17:00:00.0000000", joinThree);
    const g = graph((url): Reply | null => {
      const p = url.pathname;
      if (p === "/v1.0/me/calendarView") return { body: { value: [] } };
      if (p === "/v1.0/me/calendars/cal-2/calendarView") return { body: { value: [board] } };
      // A selected calendar that was deleted does not stop the others.
      if (p === "/v1.0/me/calendars/cal-gone/calendarView") return { status: 404, body: { error: { code: "ErrorItemNotFound" } } };
      if (p === "/v1.0/me/onlineMeetings") return { body: { value: [{ id: "meeting-three" }] } };
      if (p === "/v1.0/me/onlineMeetings/meeting-three/transcripts") {
        return { body: { value: [{ id: "tr-9", createdDateTime: "2026-11-15T16:01:00Z", endDateTime: "2026-11-15T16:59:00Z" }] } };
      }
      if (p === "/v1.0/me/onlineMeetings/meeting-three/transcripts/tr-9/content") return { body: vttOne };
      return null;
    });
    const acct = account("teams_transcripts", { calendars: ["cal-gone", "cal-2"] });
    const out = await drain(teamsTranscriptsAdapter(acct, { now: () => T0, env: {} }), g.client, TEAMS_TRANSCRIPTS_STREAM, null);
    const items = rendered(out.items);
    expect(items.map(i => i.title)).toEqual(["Board review"]);
    expect(items[0]!.body).toContain(`[[calendar/${accountRef(OWNER, "microsoft")}/${shortHash("ical:ical-board")}]]`);
    expect(out.items.filter(i => i.failure !== undefined)).toEqual([]);
  });

  // Value: protects=a transcript carrying the title and time of the call it was made in, on a sync and on a
  // single read; fails_when=the next call on the same link takes it, or a call opened early no longer finds its own; why_new=only one occurrence per link was tested; seam=none
  it("files a transcript under the call it was made in, when calls on one link follow each other", async () => {
    const at = (hm: string) => `2026-11-15T${hm}:00Z`;
    const call = (id: string, title: string, from: string, to: string, email: string) => event(id, `ical-${id}`, title, `2026-11-15T${from}:00.0000000`, `2026-11-15T${to}:00.0000000`, joinOne,
      { organizer: { emailAddress: { name: title, address: email } }, attendees: [] });
    const calls = [call("a", "First", "14:00", "14:30", "first@example.test"), call("b", "Second", "14:30", "15:00", "second@example.test")];
    const made: Record<string, [string, string, string]> = {
      inside: ["14:20", "14:25", "First"],
      start: ["14:02", "14:28", "First"],
      over: ["14:10", "14:40", "First"],
      opened: ["14:27", "14:58", "Second"],
      early: ["13:50", "13:58", "First"],
      late: ["15:05", "15:15", "Second"],
    };
    const world = () => graph((url): Reply | null => {
      const p = url.pathname;
      if (p === "/v1.0/me/calendarView") return { body: { value: calls } };
      if (p === "/v1.0/me/onlineMeetings") return { body: { value: [{ id: "m" }] } };
      if (p === "/v1.0/me/onlineMeetings/m/transcripts") return { body: { value: Object.entries(made).map(([id, [from, to]]) => ({ id, meetingId: "m", createdDateTime: at(from), endDateTime: at(to) })) } };
      return p.endsWith("/content") ? { body: vttOne } : null;
    });
    const idOf = (name: string) => `transcript:${shortHash(`m:${name}`)}`;
    const adapter = () => teamsTranscriptsAdapter(account("teams_transcripts"), { now: () => T0, env: {} });
    const items = rendered((await drain(adapter(), world().client, TEAMS_TRANSCRIPTS_STREAM, null)).items);
    const titles = Object.fromEntries(Object.keys(made).map((name) => [name, items.find((i) => i.externalId === idOf(name))?.title]));
    expect(titles).toEqual(Object.fromEntries(Object.entries(made).map(([name, [, , title]]) => [name, title])));

    const again = await adapter().refetch!({ client: world().client, account: account("x"), externalId: idOf("inside"), version: `2026-11-15T14:20:00.000Z|x`,
      holds: async () => true, cursor: async () => null });
    expect(again).toMatchObject({ kind: "item", item: { title: "First" } });
  });

  // Value: protects=the call a transcript is filed under when two calendar entries begin together on one link; fails_when=the entry Graph
  // happens to list first is taken before the other is looked at, or copies of one event stop counting as one;
  // why_new=calls on one link always began at different times; seam=none
  it("tells two entries that begin together on one link apart, and copies of one event not", async () => {
    const entry = (uid: string, to: string, extra: Record<string, unknown> = {}) => event(`id-${uid}`, uid, uid, "2026-11-15T14:00:00.0000000", `2026-11-15T${to}:00.0000000`, joinOne,
      { organizer: { emailAddress: { name: uid, address: `${uid}@example.test` } }, attendees: [], ...extra });
    const read = async (mine: unknown[], theirs: unknown[] = []) => {
      const world = graph((url): Reply | null => {
        const p = url.pathname;
        if (p.endsWith("/calendarView")) return { body: { value: p.includes("/calendars/") ? theirs : mine } };
        if (p === "/v1.0/me/onlineMeetings") return { body: { value: [{ id: "m" }] } };
        if (p === "/v1.0/me/onlineMeetings/m/transcripts") return { body: { value: [{ id: "t", meetingId: "m", createdDateTime: "2026-11-15T14:40:00Z", endDateTime: "2026-11-15T14:50:00Z" }] } };
        return p.endsWith("/content") ? { body: vttOne } : null;
      });
      const config = theirs.length > 0 ? { calendars: ["primary", "shared-1"] } : {};
      const [item] = rendered((await drain(teamsTranscriptsAdapter(account("teams_transcripts", config), { now: () => T0, env: {} }), world.client, TEAMS_TRANSCRIPTS_STREAM, null)).items);
      return { title: item!.title, linked: JSON.stringify(item).includes("calendar_event") };
    };
    const short = entry("short", "14:15"), long = entry("long", "15:00"), other = entry("other", "15:00");
    for (const both of [[short, long], [long, short]]) expect(await read(both)).toEqual({ title: "long", linked: true });
    for (const both of [[long, other], [other, long]]) expect(await read(both)).toEqual({ title: expect.not.stringMatching(/long|other/), linked: false });
    // One event on two calendars, which give it different ids.
    expect(await read([long], [{ ...long, id: "id-copy" }])).toEqual({ title: "long", linked: true });
    // Nothing on the link was on when it was made: nobody's call.
    const early = event("id-a", "a", "a", "2026-11-15T09:00:00.0000000", "2026-11-15T09:30:00.0000000", joinOne), noon = event("id-b", "b", "b", "2026-11-15T12:00:00.0000000", "2026-11-15T12:30:00.0000000", joinOne, { attendees: [] });
    expect((await read([early, noon])).linked).toBe(false);
  });

  // Value: protects=the call a transcript is filed under; fails_when=a transcript that ended before a call began, or one
  // that fits two calls, is filed under a guess, with that call's title or calendar page; why_new=every call had an end.
  it("files nothing under a call it cannot be sure of", async () => {
    type Call = [title: string, from: string, to: string | null, email: string];
    const read = async (calls: Call[], from: string, to: string) => {
      const events = calls.map(([title, start, end, email], i) => {
        const e = event(`e${i}`, `ical-${i}`, title, `2026-11-15T${start}:00.0000000`, `2026-11-15T${end ?? start}:00.0000000`, joinOne, { organizer: { emailAddress: { name: title, address: email } }, attendees: [] });
        return end === null ? { ...e, end: undefined } : e;
      });
      const world = graph((url): Reply | null => {
        const p = url.pathname;
        if (p === "/v1.0/me/calendarView") return { body: { value: events } };
        if (p === "/v1.0/me/onlineMeetings") return { body: { value: [{ id: "m" }] } };
        if (p === "/v1.0/me/onlineMeetings/m/transcripts") return { body: { value: [{ id: "t", meetingId: "m", createdDateTime: `2026-11-15T${from}:00Z`, endDateTime: `2026-11-15T${to}:00Z` }] } };
        return p.endsWith("/content") ? { body: vttOne } : null;
      });
      const [item] = rendered((await drain(teamsTranscriptsAdapter(account("teams_transcripts"), { now: () => T0, env: {} }), world.client, TEAMS_TRANSCRIPTS_STREAM, null)).items);
      return { title: item!.title, event: calls.map((_, i) => `ical-${i}`).find((uid) => JSON.stringify(item).includes(calendarEventSlug(OWNER, uid))) ?? null, start: item!.truth!.occurred_at };
    };
    const first: Call = ["First", "14:00", null, "first@example.test"], second: Call = ["Second", "14:30", "15:00", "second@example.test"];
    const at = (hm: string) => `2026-11-15T${hm}:00.000Z`;
    const unsure = (hm: string) => ({ title: expect.not.stringMatching(/First|Second/), event: null, start: at(hm) });
    // It ended before the second began, and the first may well have run until then.
    expect(await read([first, second], "14:20", "14:25")).toEqual({ title: "First", event: "ical-0", start: at("14:00") });
    // The second holds all of it.
    expect((await read([first, second], "14:35", "14:50")).title).toBe("Second");
    // Begun in the first, whose end nobody gave, and most of it in the second.
    expect(await read([first, second], "14:20", "14:45")).toEqual(unsure("14:20"));
    // Between two calls: the first ran over, or the second was opened early.
    const ended: Call = ["First", "14:00", "14:20", "first@example.test"];
    expect(await read([ended, second], "14:25", "14:28")).toEqual(unsure("14:25"));
    // Two at once on one link.
    expect(await read([["First", "14:00", "15:00", "first@example.test"], ["Second", "14:10", "15:00", "second@example.test"]], "14:35", "14:50")).toEqual(unsure("14:35"));
    // The same title either way: nothing is guessed about it.
    expect(await read([ended, ["First", "14:30", "15:00", "first@example.test"]], "14:25", "14:28")).toEqual({ title: "First", event: null, start: at("14:25") });
    // A call long over does not count.
    expect((await read([["First", "09:00", null, "first@example.test"], second], "14:25", "14:28")).title).toBe("Second");
  });

  it("stops rather than store a transcript without its calendar link when the series cannot be read", async () => {
    const res = await firstFailure(transcriptWorld({ masterDown: true }));
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.response.class).toBe("server_error");
  });
});

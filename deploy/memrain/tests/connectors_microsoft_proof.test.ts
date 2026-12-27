/**
 * What the Microsoft adapters answer when a waiting deletion is asked about
 * (proveContainer, then proveGone, on an adapter that has read nothing yet),
 * through the real connector client against a fake Graph.
 *
 * Value: protects=a page goes only for an item Microsoft shows to be deleted, never for lost access, an outage or a
 * folder nobody chose; fails_when=a refusal, an unreadable 404, another drive, a chat left or a SharePoint 404 reads as
 * gone, or a deleted item never does; why_new=the sync tests of each adapter ask about one missing item at most;
 * seam=none; no_claim=the fake stands in for Graph: which status a lost permission gives, and that an archived message
 * is not listed, come from Microsoft's documentation or are taken as unknown.
 */
import { describe, expect, it } from "bun:test";
import { addFolder, FOLDERS, GRAPH_ACCESS_TOKEN, moveFolder, outlookFetch, outlookWorld, type GraphMessage, type OutlookWorld } from "./helpers/outlook-mail-fake.ts";
import { ConnectorClient, type FetchFn } from "../src/core/connectors/client.ts";
import { shortHash } from "../src/core/connectors/model.ts";
import type { ProofContext, ProofVerdict } from "../src/core/connectors/settle-held.ts";
import type { RefetchResult, SyncAccount, SyncAdapter } from "../src/core/connectors/sync-engine.ts";
import { outlookCalendarAdapter } from "../src/core/connectors/microsoft/calendar.ts";
import { outlookContactsAdapter } from "../src/core/connectors/microsoft/contacts.ts";
import { microsoftDriveAdapter } from "../src/core/connectors/microsoft/drive.ts";
import { outlookMailAdapter } from "../src/core/connectors/microsoft/mail.ts";
import { teamsChatAdapter } from "../src/core/connectors/microsoft/teams-chat.ts";

type Json = Record<string, unknown>;

const NOW = Date.parse("2026-12-01T10:00:00.000Z");
const DAY = 86_400_000;
const ago = (days: number) => new Date(NOW - days * DAY).toISOString();
const DRIVE = "b!ownDrive01";
const LIBRARY = "b!library001";
const TEAM = "AAMkCalTeam=";
const CHAT = "19:chat@thread.v2";
const calendarItem = (calendar: string, event: string) => `${shortHash(`ocal:${calendar}`)}:${event}`;

function account(service: string, config: Json = {}): SyncAccount {
  return {
    id: "00000000-0000-4000-8000-0000000000f2", sourceId: "s", provider: "microsoft", enabled: true, status: "active",
    itemCapDaily: 5000, spendCapUsdDaily: 1, accountLabel: "owner@example.test", services: [service], config,
  };
}

const clientOf = (fetch: FetchFn) => new ConnectorClient({
  origin: "https://graph.microsoft.com", tokenSource: { token: async () => GRAPH_ACCESS_TOKEN, refresh: async () => GRAPH_ACCESS_TOKEN },
  fetch, now: () => NOW, sleep: async () => {}, maxRetries: 0, maxWaitMs: 1000,
});

interface Asked { evidence?: ProofContext["evidence"]; truth?: Json }

/** One item, asked about as the engine does: its container first, and the item only when that is open. */
async function prove(adapter: SyncAdapter, acc: SyncAccount, externalId: string, fetch: FetchFn, { evidence = "absent", truth = {} }: Asked = {}): Promise<ProofVerdict> {
  const ctx: ProofContext = { client: clientOf(fetch), account: acc, externalId, evidence, page: { slug: "x", truth } };
  const container = await adapter.proveContainer!(ctx);
  return container.verdict === "open" ? adapter.proveGone!(ctx) : container;
}

const graphError = (status: number, code: string) => () => Response.json({ error: { code, message: "refused" } }, { status });
const NOT_FOUND = graphError(404, "itemNotFound");

/** Answers by path; what is not named is not found. `paths` collects what was asked. */
function graph(routes: Record<string, () => Response>, paths: string[] = []): FetchFn {
  return async (raw) => {
    const path = decodeURIComponent(new URL(raw).pathname);
    paths.push(path);
    return (routes[path] ?? NOT_FOUND)();
  };
}
const ok = (body: Json) => () => Response.json(body);

const SOURCES: Array<{
  name: string;
  acc: SyncAccount;
  adapter: typeof outlookContactsAdapter;
  id: string;
  container: string;
  item: string;
  truth?: Json;
  /** The verdict when the item is there, and when it answers 404 or 410 though its container is open. */
  there: ProofVerdict["verdict"];
  notFound: ProofVerdict["verdict"];
}> = [
  { name: "Outlook contacts", acc: account("outlook_contacts", { contacts_confirmed: true }), adapter: outlookContactsAdapter, id: "mscontact:c1", container: "/v1.0/me/contacts", item: "/v1.0/me/contacts/c1", there: "alive", notFound: "gone" },
  { name: "the default Outlook calendar", acc: account("outlook_calendar"), adapter: outlookCalendarAdapter, id: calendarItem("primary", "e1"), container: "/v1.0/me/calendar", item: "/v1.0/me/events/e1", there: "alive", notFound: "gone" },
  { name: "a selected Outlook calendar", acc: account("outlook_calendar", { calendars: [TEAM] }), adapter: outlookCalendarAdapter, id: calendarItem(TEAM, "e1"), container: `/v1.0/me/calendars/${TEAM}`, item: `/v1.0/me/calendars/${TEAM}/events/e1`, there: "alive", notFound: "gone" },
  { name: "OneDrive", acc: account("onedrive"), adapter: microsoftDriveAdapter, id: "onedrive:f1", container: "/v1.0/me/drive", item: "/v1.0/me/drive/items/f1", truth: { drive_id: DRIVE }, there: "alive", notFound: "gone" },
  { name: "SharePoint", acc: account("sharepoint"), adapter: microsoftDriveAdapter, id: `sharepoint:${LIBRARY}:f1`, container: `/v1.0/drives/${LIBRARY}/root`, item: `/v1.0/drives/${LIBRARY}/items/f1`, truth: { drive_id: LIBRARY }, there: "alive", notFound: "no_access" },
  // Their items are read as a list, which has no 404 of its own.
  { name: "Outlook mail", acc: account("outlook_mail"), adapter: outlookMailAdapter, id: "conv-1", container: "/v1.0/me/mailFolders/inbox", item: "/v1.0/me/messages", there: "postponed", notFound: "postponed" },
  { name: "Teams chats", acc: account("teams_chat"), adapter: teamsChatAdapter, id: `${CHAT}:2026-11-20`, container: `/v1.0/chats/${CHAT}`, item: `/v1.0/chats/${CHAT}/messages`, there: "postponed", notFound: "postponed" },
];

const REFUSALS: Array<[string, () => Response, Partial<ProofVerdict> & Json]> = [
  ["401", graphError(401, "InvalidAuthenticationToken"), { verdict: "stop" }],
  ["403", graphError(403, "accessDenied"), { verdict: "postponed", why: "http_403" }],
  ["429", graphError(429, "TooManyRequests"), { verdict: "stop" }],
  ["503", graphError(503, "serviceNotAvailable"), { verdict: "postponed", why: "http_503", outage: true }],
  ["a 404 that is no JSON", () => new Response("<html>not found</html>", { status: 404 }), { verdict: "postponed", why: "unreadable" }],
];

describe("the proof of a Microsoft deletion", () => {
  for (const s of SOURCES) it(`${s.name}: only the item's own answer decides`, async () => {
    const open = { [s.container]: ok({ id: DRIVE }) };
    const ask = (routes: Record<string, () => Response>, paths?: string[], evidence?: ProofContext["evidence"]) =>
      prove(s.adapter(s.acc, { now: () => NOW }), s.acc, s.id, graph(routes, paths), { truth: s.truth, evidence });

    expect((await ask({ ...open, [s.item]: ok({ id: "f1" }) })).verdict).toBe(s.there);
    for (const evidence of ["absent", "explicit", null] as const) {
      expect((await ask({ ...open }, [], evidence)).verdict).toBe(s.notFound);
      expect((await ask({ ...open, [s.item]: graphError(410, "itemNotFound") }, [], evidence)).verdict).toBe(s.notFound);
    }
    for (const [label, response, verdict] of REFUSALS) {
      expect([label, await ask({ ...open, [s.item]: response })]).toMatchObject([label, verdict]);
      // The container refuses: the item is not even asked for.
      const paths: string[] = [];
      expect([label, await ask({ [s.container]: response, [s.item]: NOT_FOUND }, paths)]).toMatchObject([label, verdict]);
      expect(paths).not.toContain(s.item);
    }
    const paths: string[] = [];
    expect(await ask({}, paths)).toMatchObject({ verdict: "postponed", why: "http_404" });
    expect(paths).not.toContain(s.item);
  });

  it("names one container per calendar, drive, library and chat, and none for a mailbox or an address book", () => {
    const key = (s: { adapter: typeof outlookContactsAdapter; acc: SyncAccount }, externalId: string) =>
      s.adapter(s.acc).containerKey?.({ externalId } as ProofContext) ?? null;
    expect(SOURCES.map((s) => key(s, s.id))).toEqual([
      null, shortHash("ocal:primary"), shortHash(`ocal:${TEAM}`), "onedrive", `sharepoint:${LIBRARY}`, null, CHAT,
    ]);
  });

  it("a cancelled event and a file marked deleted are gone; an event of a calendar no longer selected is a person's to decide", async () => {
    const calendar = account("outlook_calendar");
    expect(await prove(outlookCalendarAdapter(calendar), calendar, calendarItem("primary", "e1"), graph({
      "/v1.0/me/calendar": ok({ id: "c" }), "/v1.0/me/events/e1": ok({ id: "e1", isCancelled: true }),
    }))).toEqual({ verdict: "gone" });
    const drive = account("onedrive");
    expect(await prove(microsoftDriveAdapter(drive), drive, "onedrive:f1", graph({
      "/v1.0/me/drive": ok({ id: DRIVE }), "/v1.0/me/drive/items/f1": ok({ id: "f1", deleted: { state: "deleted" } }),
    }))).toEqual({ verdict: "gone" });
    const asked: string[] = [];
    expect(await prove(outlookCalendarAdapter(calendar), calendar, calendarItem(TEAM, "e1"), graph({}, asked))).toEqual({ verdict: "no_access" });
    expect(asked).toEqual([]);
  });

  it("OneDrive: a 404 counts only on the drive the page came from, whatever the case of its id, and only as itemNotFound", async () => {
    const acc = account("onedrive");
    const ask = (now: string, truth: Json, item = NOT_FOUND) => prove(microsoftDriveAdapter(acc), acc, "onedrive:f1", graph({
      "/v1.0/me/drive": ok({ id: now }), "/v1.0/me/drive/items/f1": item,
    }), { truth, evidence: "explicit" });
    expect((await ask(DRIVE.toUpperCase(), { drive_id: DRIVE })).verdict).toBe("gone");
    expect((await ask("b!anotherDrive", { drive_id: DRIVE })).verdict).toBe("no_access");
    expect((await ask(DRIVE, {})).verdict).toBe("no_access");
    expect((await ask(DRIVE, { drive_id: DRIVE }, graphError(404, "generalException"))).verdict).toBe("postponed");
  });

  describe("Outlook mail", () => {
    const acc = (config: Json = {}) => account("outlook_mail", config);
    const message = (id: string, folder: string, days = 5): GraphMessage =>
      ({ id, conversationId: "conv-1", parentFolderId: FOLDERS[folder] ?? folder, receivedDateTime: ago(days) }) as GraphMessage;
    const ask = (w: OutlookWorld, asked: Asked = { truth: { last_activity_at: ago(5) } }, config: Json = {}) =>
      prove(outlookMailAdapter(acc(config), { now: () => NOW }), acc(config), "conv-1", outlookFetch(w), asked);

    it("a conversation nobody finds is gone, unless it is old enough for an online archive", async () => {
      const empty = () => outlookWorld({ messages: [] });
      expect((await ask(empty(), { truth: { last_activity_at: ago(364) } })).verdict).toBe("gone");
      expect((await ask(empty(), { truth: { last_activity_at: ago(366) } })).verdict).toBe("no_access");
      expect((await ask(empty(), { truth: {}, evidence: "explicit" })).verdict).toBe("no_access");
    });

    it("the whole mailbox is asked: in Deleted Items or below it gone, one message anywhere else there", async () => {
      const w = outlookWorld({ messages: [message("m1", "deleteditems"), message("m2", "deleteditems", 500)] });
      const old = addFolder(w, "Old", FOLDERS.deleteditems);
      w.messages.push(message("m3", old));
      expect((await ask(w)).verdict).toBe("gone");
      for (const folder of ["inbox", "archive", "junkemail", addFolder(w, "Clients")]) {
        w.messages[2] = message("m3", folder);
        expect([folder, (await ask(w)).verdict]).toEqual([folder, "alive"]);
      }
    });

    it("mail in a folder a person left out is gone by that choice, and by deletion once the folder itself is deleted", async () => {
      const w = outlookWorld({ messages: [] });
      const clients = addFolder(w, "Clients");
      w.messages.push(message("m1", clients), message("m2", "deleteditems"));
      const config = { mail_left_out_ids: [clients] };
      expect(await ask(w, undefined, config)).toEqual({ verdict: "gone", leftOut: true });
      moveFolder(w, clients, FOLDERS.deleteditems!);
      expect(await ask(w, undefined, config)).toEqual({ verdict: "gone" });
    });

    it("a folder that cannot be read, or an answer of the wrong shape, decides nothing", async () => {
      const w = outlookWorld({ messages: [message("m1", "deleteditems")] });
      w.unreadable.add("deleteditems");
      expect(await ask(w)).toEqual({ verdict: "postponed", why: "folder_unread" });
      w.unreadable.clear();
      const clients = addFolder(w, "Clients");
      w.messages.push(message("m2", clients));
      w.unreadable.add(clients);
      expect(await ask(w)).toEqual({ verdict: "postponed", why: "folder_unread" });
      for (const body of [{}, { value: [{ parentFolderId: "x" }] }, { value: [], "@odata.nextLink": "https://elsewhere.example.test/next" }]) {
        w.conversation = () => ({ status: 200, body });
        expect(await ask(w)).toEqual({ verdict: "postponed", why: "unreadable" });
      }
    });
  });

  it("Teams: a day of deleted messages is gone, one without any message only when the feed said so, and a chat left out is not asked about", async () => {
    const acc = account("teams_chat");
    const id = `${CHAT}:2026-11-20`;
    const message = (at: string, over: Json = {}) => ({
      id: at, messageType: "message", createdDateTime: at, lastModifiedDateTime: at, deletedDateTime: null, body: { contentType: "text", content: "Hello" },
      from: { user: { id: "u1", displayName: "Ana" } }, ...over,
    });
    const day = "2026-11-20T09:00:00Z";
    const before = message("2026-11-19T09:00:00Z");
    const ask = (value: Json[], evidence: ProofContext["evidence"]) => prove(teamsChatAdapter(acc, { now: () => NOW }), acc, id, graph({
      [`/v1.0/chats/${CHAT}`]: ok({ id: CHAT }), [`/v1.0/chats/${CHAT}/messages`]: ok({ value }),
    }), { evidence });
    expect((await ask([message(day), before], "explicit")).verdict).toBe("alive");
    expect((await ask([message(day, { deletedDateTime: "2026-11-21T09:00:00Z" }), before], "absent")).verdict).toBe("gone");
    expect((await ask([before], "explicit")).verdict).toBe("gone");
    expect((await ask([before], "absent")).verdict).toBe("no_access");
    expect((await ask([before], null)).verdict).toBe("no_access");

    const out = account("teams_chat", { exclude_chats: [CHAT] });
    const asked: string[] = [];
    expect(await prove(teamsChatAdapter(out), out, id, graph({}, asked), { evidence: "explicit" })).toEqual({ verdict: "no_access" });
    expect(asked).toEqual([]);
  });

  it("an item read again by its id that answers 404 is missing, not deleted; a refusal is neither", async () => {
    const cursors: Record<string, string> = {
      outlook_calendar: JSON.stringify({ v: 1, mode: "delta", timeMin: ago(90), timeMax: ago(-90), link: "/v1.0/me/calendarView/delta?$deltatoken=x", atRest: true, since: null, listedAt: ago(1) }),
      teams_chat: JSON.stringify({ v: 1, floor: ago(30), marks: {}, queue: [] }),
    };
    const again = async (s: (typeof SOURCES)[number], routes: Record<string, () => Response>): Promise<RefetchResult["kind"] | null> => {
      const out = await s.adapter(s.acc, { now: () => NOW }).refetch!({
        client: clientOf(graph(routes)), account: s.acc, externalId: s.id, version: null, cursor: async () => cursors[s.acc.services![0]!] ?? null, holds: async () => true,
      });
      return out?.kind ?? null;
    };
    const byId = SOURCES.filter((s) => !["Outlook mail", "SharePoint"].includes(s.name));
    for (const s of byId) {
      expect([s.name, await again(s, {})]).toEqual([s.name, "missing"]);
      const refused = { [s.item]: graphError(403, "accessDenied"), [s.container]: graphError(403, "accessDenied") };
      expect([s.name, await again(s, refused)]).toEqual([s.name, "failed"]);
    }
  });
});

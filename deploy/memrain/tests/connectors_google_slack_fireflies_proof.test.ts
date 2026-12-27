/**
 * What the Google, Slack and Fireflies adapters answer when a waiting deletion
 * is asked about (proveContainer, then proveGone, on an adapter that has read
 * nothing yet), through the real connector client against canned answers.
 *
 * Value: protects=a page goes only for an item its provider shows to be deleted, never for lost access, an outage or a
 * place nobody chose any more; fails_when=a refusal, an unreadable 404, an unshared file, someone else's calendar or
 * meeting, or a channel left reads as gone, or a deleted item never does; why_new=the sync tests of each adapter ask
 * about a few missing items only; seam=none; no_claim=the answers are canned: which status a lost permission gives comes
 * from the providers' documentation, no live provider is asked.
 */
import { describe, expect, it } from "bun:test";
import { ConnectorClient, type FetchFn } from "../src/core/connectors/client.ts";
import { shortHash } from "../src/core/connectors/model.ts";
import type { ProofContext, ProofVerdict } from "../src/core/connectors/settle-held.ts";
import type { SyncAccount, SyncAdapter } from "../src/core/connectors/sync-engine.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { firefliesAdapter } from "../src/core/connectors/fireflies.ts";
import { googleCalendarAdapter } from "../src/core/connectors/google/calendar.ts";
import { googleContactsAdapter } from "../src/core/connectors/google/contacts.ts";
import { googleDriveAdapter } from "../src/core/connectors/google/drive.ts";
import { googleGmailAdapter } from "../src/core/connectors/google/gmail.ts";
import { slackAdapter } from "../src/core/connectors/slack/adapter.ts";

type Json = Record<string, unknown>;
type Routes = Record<string, () => Response>;

const NOW = Date.parse("2026-12-01T10:00:00.000Z");
const CHANNEL = "C0AAAAAAA";
const SHARED_DRIVE = "0AsharedDrive1";
const TEAM = "team@group.calendar.example.test";
const calendarItem = (calendar: string) => `${shortHash(`gcal:${calendar}`)}:e1`;

const ok = (body: Json) => () => Response.json(body);
const status = (code: number) => () => Response.json({ error: { code, message: "refused" } }, { status: code });
const NOT_FOUND = status(404);
/** GraphQL's refusals come with HTTP 200. */
const refusedByFireflies = (code: string) => ok({ errors: [{ code, message: "refused", extensions: { code } }], data: null });

interface Source {
  name: string;
  origin: string;
  service: string;
  config?: Json;
  adapter: (account: SyncAccount) => SyncAdapter;
  id: string;
  /** What the stored page says. */
  truth?: Json;
  container: string;
  open: () => Response;
  item: string;
  there: () => Response;
  /** The item is not there any more, and the verdict without and with the provider having called it deleted before. */
  missing: () => Response;
  absent: ProofVerdict["verdict"];
  explicit: ProofVerdict["verdict"];
}

const google = "https://www.googleapis.com";
const now = () => NOW;
const GMAIL: Source = {
  name: "Gmail", origin: "https://gmail.googleapis.com", service: "gmail", adapter: (a) => googleGmailAdapter(a, { now }),
  id: "t1", container: "/gmail/v1/users/me/profile", open: ok({ emailAddress: "owner@example.test" }),
  item: "/gmail/v1/users/me/threads/t1", there: ok({ id: "t1", messages: [{ id: "m1", labelIds: ["INBOX"] }] }), missing: NOT_FOUND, absent: "gone", explicit: "gone",
};
const DRIVE: Source = {
  name: "a file of My Drive", origin: google, service: "google_drive", adapter: (a) => googleDriveAdapter(a, { now }),
  id: "gdrive:f1", container: "/drive/v3/about", open: ok({ kind: "drive#about" }),
  item: "/drive/v3/files/f1", there: ok({ id: "f1", trashed: false }), missing: NOT_FOUND, absent: "no_access", explicit: "gone",
};
const IN_SHARED_DRIVE: Source = { ...DRIVE, name: "a file of a shared drive", truth: { drive_id: SHARED_DRIVE }, container: `/drive/v3/drives/${SHARED_DRIVE}`, open: ok({ id: SHARED_DRIVE }) };
const CALENDAR: Source = {
  name: "the primary Google calendar", origin: google, service: "google_calendar", adapter: (a) => googleCalendarAdapter(a, { now }),
  id: calendarItem("primary"), container: "/calendar/v3/users/me/calendarList/primary", open: ok({ id: "owner@example.test", accessRole: "owner" }),
  item: "/calendar/v3/calendars/primary/events/e1", there: ok({ id: "e1", status: "confirmed" }), missing: NOT_FOUND, absent: "gone", explicit: "gone",
};
const TEAM_CALENDAR: Source = {
  ...CALENDAR, name: "a calendar someone shared", config: { calendars: [TEAM] }, id: calendarItem(TEAM), container: `/calendar/v3/users/me/calendarList/${TEAM}`,
  open: ok({ id: TEAM, accessRole: "reader" }), item: `/calendar/v3/calendars/${TEAM}/events/e1`, absent: "no_access",
};
const CONTACTS: Source = {
  name: "Google contacts", origin: "https://people.googleapis.com", service: "contacts", config: { contacts_confirmed: true }, adapter: (a) => googleContactsAdapter(a, { now }),
  id: "gpeople:people/c1", container: "/v1/people/me/connections", open: ok({ connections: [] }),
  item: "/v1/people/c1", there: ok({ resourceName: "people/c1", metadata: {} }), missing: NOT_FOUND, absent: "gone", explicit: "gone",
};
const day = (...messages: Json[]) => ok({ ok: true, messages, has_more: false, response_metadata: { next_cursor: "" } });
const HELLO = { ts: `${Date.parse("2026-11-12T09:00:00Z") / 1000}.000100`, user: "U0ANA00001", text: "Hello" };
const info = (over: Json = {}) => ok({ ok: true, channel: { id: CHANNEL, name: "general", is_member: true, ...over } });
const SLACK: Source = {
  name: "Slack", origin: "https://slack.com", service: "slack", config: { channels: [CHANNEL] }, adapter: (a) => slackAdapter(a, { now }),
  id: `${CHANNEL}:2026-11-12`, container: "/api/conversations.info", open: info(),
  item: "/api/conversations.history", there: day(HELLO), missing: day(), absent: "gone", explicit: "gone",
};
const FIREFLIES: Source = {
  name: "Fireflies, a meeting of the key's owner", origin: "https://api.fireflies.ai", service: "fireflies", adapter: (a) => firefliesAdapter(a, { engine: null as unknown as Engine, now }),
  id: "tr1", truth: { organized_by_account: true }, container: "FirefliesUser", open: ok({ data: { user: { user_id: "u1", email: "owner@example.test" } } }),
  item: "FirefliesTranscriptExists", there: ok({ data: { transcript: { id: "tr1" } } }), missing: refusedByFireflies("object_not_found"), absent: "gone", explicit: "gone",
};
const OTHERS_MEETING: Source = { ...FIREFLIES, name: "Fireflies, someone else's meeting", truth: { organized_by_account: false }, absent: "no_access", explicit: "no_access" };
const SOURCES = [GMAIL, DRIVE, IN_SHARED_DRIVE, CALENDAR, TEAM_CALENDAR, CONTACTS, SLACK, FIREFLIES, OTHERS_MEETING];

/** An adapter that has read nothing yet, and a client the routes answer; `asked` collects what was asked. */
function fresh(s: Source, routes: Routes, asked: string[] = []) {
  const account: SyncAccount = {
    id: "00000000-0000-4000-8000-0000000000f3", sourceId: "s", provider: "p", enabled: true, status: "active",
    itemCapDaily: 5000, spendCapUsdDaily: 1, accountLabel: "owner@example.test", services: [s.service], config: s.config ?? {},
  };
  const fetch: FetchFn = async (raw, init) => {
    const path = decodeURIComponent(new URL(raw).pathname);
    const at = path === "/graphql" ? /query (\w+)/.exec(String(init.body))![1]! : path;
    asked.push(at);
    return (routes[at] ?? NOT_FOUND)();
  };
  const client = new ConnectorClient({
    origin: s.origin, tokenSource: { token: async () => "t", refresh: async () => "t" }, fetch, now, sleep: async () => {}, maxRetries: 0, maxWaitMs: 1000,
  });
  return { account, client, adapter: s.adapter(account) };
}

/** One item, asked about as the engine does: its container first, and the item only when that is open. */
async function prove(s: Source, routes: Routes, { evidence = "absent", asked = [] }: { evidence?: ProofContext["evidence"]; asked?: string[] } = {}): Promise<ProofVerdict> {
  const { account, client, adapter } = fresh(s, routes, asked);
  const ctx: ProofContext = { client, account, externalId: s.id, evidence, page: { slug: "x", truth: s.truth ?? {} } };
  const container = await adapter.proveContainer!(ctx);
  return container.verdict === "open" ? adapter.proveGone!(ctx) : container;
}

/** The verdict when the container is open and the item answers this. */
const answered = async (s: Source, item: () => Response, evidence: ProofContext["evidence"] = "absent") =>
  (await prove(s, { [s.container]: s.open, [s.item]: item }, { evidence })).verdict;

const REFUSALS: Array<[string, () => Response, Json]> = [
  ["401", status(401), { verdict: "stop" }],
  ["403", status(403), { verdict: "postponed", why: "http_403" }],
  ["429", status(429), { verdict: "stop" }],
  ["503", status(503), { verdict: "postponed", why: "http_503", outage: true }],
  ["a 404 that is no JSON", () => new Response("<html>not found</html>", { status: 404 }), { verdict: "postponed", why: "unreadable" }],
];

describe("the proof of a Google, Slack or Fireflies deletion", () => {
  for (const s of SOURCES) it(`${s.name}: only the item's own answer decides`, async () => {
    expect(await answered(s, s.there)).toBe("alive");
    expect(await answered(s, s.missing)).toBe(s.absent);
    expect(await answered(s, s.missing, null)).toBe(s.absent);
    expect(await answered(s, s.missing, "explicit")).toBe(s.explicit);
    for (const [label, response, verdict] of REFUSALS) {
      expect([label, await prove(s, { [s.container]: s.open, [s.item]: response })]).toMatchObject([label, verdict]);
      // The container refuses: the item is not even asked for.
      const asked: string[] = [];
      expect([label, await prove(s, { [s.container]: response, [s.item]: s.missing }, { asked })]).toMatchObject([label, verdict]);
      expect(asked).not.toContain(s.item);
    }
    const asked: string[] = [];
    expect(await prove(s, { [s.item]: s.missing }, { asked, evidence: "explicit" })).toMatchObject({ verdict: "postponed", why: "http_404" });
    expect(asked).not.toContain(s.item);
  });

  it("Gmail: gone when every message is in Trash or Spam, there with one message anywhere else", async () => {
    const thread = (...labels: string[][]) => answered(GMAIL, ok({ id: "t1", messages: labels.map((labelIds, i) => ({ id: `m${i}`, labelIds })) }));
    expect(await thread(["TRASH"], ["SPAM", "UNREAD"])).toBe("gone");
    for (const elsewhere of [[], ["DRAFT"], ["CATEGORY_PROMOTIONS"], ["SENT"]]) expect(await thread(["TRASH"], elsewhere)).toBe("alive");
    expect(await answered(GMAIL, ok({ id: "t1", messages: [] }))).toBe("postponed");
    expect(await answered(GMAIL, ok({ id: "t2", messages: [{ id: "m1", labelIds: ["TRASH"] }] }))).toBe("postponed");
  });

  it("Drive: a file in the bin is gone, one that moved to a shared drive is there", async () => {
    expect(await answered(DRIVE, ok({ id: "f1", trashed: true }))).toBe("gone");
    expect(await answered(DRIVE, ok({ id: "f1", trashed: false, driveId: SHARED_DRIVE }))).toBe("alive");
    expect(await answered(DRIVE, ok({ kind: "drive#file" }))).toBe("postponed");
  });

  it("Google calendar: a cancelled event is gone, a 404 only on an own calendar, and a calendar no longer selected is a person's to decide", async () => {
    for (const s of [CALENDAR, TEAM_CALENDAR]) expect(await answered(s, ok({ id: "e1", status: "cancelled" }))).toBe("gone");
    expect(await answered({ ...TEAM_CALENDAR, open: ok({ id: TEAM, accessRole: "owner" }) }, NOT_FOUND)).toBe("gone");
    expect(await answered({ ...TEAM_CALENDAR, open: ok({ id: TEAM, accessRole: "writer" }) }, NOT_FOUND)).toBe("no_access");
    const asked: string[] = [];
    expect(await prove({ ...TEAM_CALENDAR, config: {} }, {}, { asked, evidence: "explicit" })).toEqual({ verdict: "no_access" });
    expect(asked).toEqual([]);
  });

  it("Google contacts: a contact marked deleted, or one Google gave a new name, is gone under its old one", async () => {
    expect(await answered(CONTACTS, ok({ resourceName: "people/c1", metadata: { deleted: true } }))).toBe("gone");
    expect(await answered(CONTACTS, ok({ resourceName: "people/c9", metadata: { previousResourceNames: ["people/c1"] } }))).toBe("gone");
    expect(await answered(CONTACTS, ok({ resourceName: "people/c9", metadata: {} }))).toBe("postponed");
  });

  it("Slack: one blank answer does not empty a day, and a channel the app cannot read proves nothing", async () => {
    const answers = [day(), day(HELLO)];
    expect(await answered(SLACK, () => answers.shift()!())).toBe("alive");

    const slackError = (error: string) => ok({ ok: false, error });
    const channel = async (open: () => Response, over: Partial<Source> = {}) => {
      const s = { ...SLACK, ...over, open };
      const asked: string[] = [];
      return [(await prove(s, { [s.container]: open, [s.item]: s.missing }, { asked, evidence: "explicit" })).verdict, asked.includes(s.item)];
    };
    expect(await channel(slackError("channel_not_found"))).toEqual(["no_access", false]);
    expect(await channel(info({ is_member: false }))).toEqual(["no_access", false]);
    expect(await channel(info({ is_private: true }))).toEqual(["no_access", false]);
    // Taken off the allowlist since the run began, as the stored account says.
    const stored = { query: async () => ({ rows: [{ config: { channels: [] } }] }) } as unknown as Engine;
    expect(await channel(info(), { adapter: (a) => slackAdapter(a, { now, engine: stored }) })).toEqual(["no_access", false]);
    expect(await channel(slackError("invalid_auth"))).toEqual(["stop", false]);
    expect(await channel(slackError("internal_error"))).toEqual(["postponed", false]);
    // Shut out between the two questions.
    expect(await answered(SLACK, slackError("channel_not_found"), "explicit")).toBe("no_access");
    expect(await answered(SLACK, slackError("invalid_auth"))).toBe("stop");
  });

  // The answers in turn: the day twice, then what lies before it.
  it("Slack: an empty day of a workspace that hides older messages is gone only when something before it is shown", async () => {
    const hiding = (...messages: Json[]) => ok({ ok: true, messages, has_more: false, is_limited: true });
    const older = { ...HELLO, ts: `${Date.parse("2026-06-02T09:00:00Z") / 1000}.000100` };
    const inTurn = (...answers: Array<() => Response>) => () => (answers.length > 1 ? answers.shift()! : answers[0]!)();
    const OLD = { ...SLACK, id: `${CHANNEL}:2026-08-20` };
    for (const evidence of ["absent", "explicit"] as const) {
      // Slack says it hides messages, or the day is past the 90 days a free workspace shows.
      expect(await answered(SLACK, hiding(), evidence)).toBe("no_access");
      expect(await answered(OLD, day(), evidence)).toBe("no_access");
      expect(await answered(SLACK, inTurn(hiding(), hiding(), hiding(older)), evidence)).toBe("gone");
      expect(await answered(OLD, inTurn(day(), day(), day(older)), evidence)).toBe("gone");
    }
    expect(await answered({ ...SLACK, id: `${CHANNEL}:2026-09-03` }, day())).toBe("gone");
    expect(await answered(OLD, inTurn(day(), day(), status(503)))).toBe("postponed");
    expect(await answered(OLD, inTurn(day(), day(), status(429)))).toBe("stop");
  });

  it("Fireflies: a page stored before it said whose meeting it is waits for a person, and a refused key stops", async () => {
    expect(await answered({ ...FIREFLIES, truth: {} }, FIREFLIES.missing)).toBe("no_access");
    expect(await answered(FIREFLIES, refusedByFireflies("auth_failed"))).toBe("stop");
    expect(await answered(FIREFLIES, ok({ data: { transcript: null } }))).toBe("postponed");
  });

  it("an item read again by its id that answers 404 is missing, not deleted; a refusal is neither", async () => {
    const floor = "2026-09-02T10:00:00.000Z";
    const cursors: Record<string, Json> = {
      gmail: { v: 1, historyId: "9", historyPage: null, pending: null, floorMs: Date.parse(floor), walk: null, coveredLowMs: null, widenFloorMs: null, backfill: null },
      google_calendar: { v: 1, mode: "delta", timeMin: floor, token: "t", pageToken: null, since: null, listedAt: floor },
    };
    for (const s of [GMAIL, DRIVE, CALENDAR, TEAM_CALENDAR, CONTACTS, FIREFLIES]) {
      const again = async (item: () => Response) => {
        const { account, client, adapter } = fresh(s, { [s.container]: s.open, [s.item]: item, FirefliesTranscript: item });
        const cursor = async () => (cursors[s.service] === undefined ? null : JSON.stringify(cursors[s.service]));
        return (await adapter.refetch!({ client, account, externalId: s.id, version: null, cursor, holds: async () => true }))?.kind;
      };
      expect([s.name, await again(s.missing)]).toEqual([s.name, "missing"]);
      expect([s.name, await again(status(403))]).toEqual([s.name, "failed"]);
    }
  });

  it("names one container per calendar, drive and channel, and none for a mailbox, an address book or a key", () => {
    const keys = SOURCES.map((s) => fresh(s, {}).adapter
      .containerKey?.({ externalId: s.id, page: { slug: "x", truth: s.truth ?? {} } } as ProofContext) ?? null);
    expect(keys).toEqual([null, "", SHARED_DRIVE, shortHash("gcal:primary"), shortHash(`gcal:${TEAM}`), null, CHANNEL, null, null]);
  });
});

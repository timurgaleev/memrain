/**
 * The Microsoft provider and its Outlook calendar adapter against recorded
 * Graph responses (tests/fixtures/connectors/outlook-calendar.json), on both
 * engines: connect over PKCE with a read-only grant (Graph answers the scope
 * list in its own spelling and leaves the OpenID scopes out), a windowed
 * first calendar-view delta whose delta link is committed only after the last
 * page, a delta round that updates, cancels and removes events, a lost sync
 * state that re-lists the window and deletes what is gone, a weekly relist
 * that moves the window forward, a longer history or keep time that relists at
 * once and deletes nothing, a vanished secondary calendar, a throttled
 * request waited out, and a refused refresh that parks the account. The
 * pure parts (time parsing, response mapping, recurrence, the join-URL
 * scrub) and render parity with Google Calendar are checked without a
 * database.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { collect } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { deltaCalls, GRAPH_ACCESS_TOKEN, GRAPH_FIXTURES, graphFetch, MS_TOKEN_URL, type GraphWorld } from "./helpers/graph-calendar-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { getAccount, setAccountConfig, setAccountEnabled, type ConnectorAccount } from "../src/core/connectors/accounts.ts";
import { completeConnect, ConnectError, connectorCallbackUri, disconnectAccount, startConnect, type ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { builtinProviders, normalizeTenant, oauthEndpoints, ProviderRegistry } from "../src/core/connectors/providers.ts";
import { ConnectorClient } from "../src/core/connectors/client.ts";
import { readCursor, writeCursor } from "../src/core/connectors/sync-store.ts";
import { runConnectorSync, type SyncAccount } from "../src/core/connectors/sync-engine.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { accountRef, shortHash, type ConnectorContext } from "../src/core/connectors/model.ts";
import { renderCalendarEvent } from "../src/core/connectors/render.ts";
import { normalizeGoogleEvent } from "../src/core/connectors/google/calendar.ts";
import { MICROSOFT_CALENDARS_READ, microsoftProvider } from "../src/core/connectors/microsoft/provider.ts";
import {
  graphTime,
  listOutlookCalendars,
  normalizeOutlookEvent,
  OUTLOOK_PREFER,
  outlookCalendarAdapter,
  outlookCalendarStream,
  parseOutlookCursor,
  recurrenceToRrule,
} from "../src/core/connectors/microsoft/calendar.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";

setDefaultTimeout(30_000);

const kek = kekFromBytes(randomBytes(32));
const SESSION = `admin-session-id-${"m".repeat(24)}`;
const SOURCE = "cal";
const OWNER = "owner@example.test";
const T0 = Date.parse("2026-11-16T10:00:00Z");
const DAY = 86_400_000;
const T1 = T0 + DAY;
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "00000000-0000-4000-8000-00000000c11e",
  MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-ms-client-secret-value",
};
const SKIP_PATH = "/v1.0/me/calendarView/delta?$skiptoken=skip-page-2";
const DELTA_ONE = "/v1.0/me/calendarView/delta?$deltatoken=delta-one";
const TEAM = "AAMkCalTeam0001=";

const eventKey = (eventId: string, calendar = "primary") => `${shortHash(`ocal:${calendar}`)}:${eventId}`;
const pageSlug = (iCalUId: string) => `calendar/${accountRef(OWNER, "microsoft")}/${shortHash(`ical:${iCalUId}`)}`;
const E1 = pageSlug("040000008200E00074C5B7101A82E0080000000001E1");
const E2 = pageSlug("040000008200E00074C5B7101A82E0080000000003E2");
const E3 = pageSlug("040000008200E00074C5B7101A82E0080000000004E3");
const S1 = pageSlug("040000008200E00074C5B7101A82E0080000000005S1");

/** The first sync: two delta pages, then the series' master and instances. */
function firstSyncWorld(): GraphWorld {
  return {
    calls: [],
    delta: (_cal, q) => (q.get("$skiptoken") === "skip-page-2" ? "deltaFirstPage2" : q.get("$deltatoken") === "delta-one" ? "deltaChanges" : "deltaFirstPage1"),
    event: (_cal, id) => (id === "AAMkS1master=" ? "seriesS1Master" : { status: 404, body: GRAPH_FIXTURES.errorItemNotFound! }),
    instances: () => "instancesS1",
  };
}

function syncAccount(config: Record<string, unknown> = {}, services: string[] = ["outlook_calendar"]): SyncAccount {
  return {
    id: "00000000-0000-4000-8000-00000000000b", sourceId: SOURCE, provider: "microsoft", enabled: true, status: "active",
    itemCapDaily: 5000, spendCapUsdDaily: 1, accountLabel: OWNER, services, config,
  };
}

const ctx = (service: ConnectorContext["service"]): ConnectorContext => ({ service, accountLabel: OWNER });

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

describe("microsoft provider", () => {
  it("ships in the built-in registry with read-only calendar access on the v2.0 endpoints of the common tenant", () => {
    const ms = builtinProviders().get("microsoft");
    expect(ms).not.toBeNull();
    expect(oauthEndpoints(ms!).authorizeUrl).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
    expect(oauthEndpoints(ms!).tokenUrl).toBe(MS_TOKEN_URL);
    // The identity platform has no RFC 7009 endpoint for a delegated refresh token.
    expect(ms!.revokeUrl).toBeUndefined();
    expect(ms!.baseScopes).toEqual(["openid", "email", "offline_access", "User.Read"]);
    expect(ms!.services.outlook_calendar!.scopes).toEqual([MICROSOFT_CALENDARS_READ]);
    expect(ms!.services.outlook_calendar!.sourceKinds).toEqual(["calendar"]);
    expect(OUTLOOK_PREFER).toContain("outlook.timezone=\"UTC\"");
    expect(OUTLOOK_PREFER).toContain("odata.maxpagesize=");
    expect(ms!.sync?.apiOrigin).toBe("https://graph.microsoft.com");
    // Nothing it can ask for writes.
    const all = [...ms!.baseScopes, ...Object.values(ms!.services).flatMap(s => s.scopes)];
    for (const s of all) expect(/write/i.test(s)).toBe(false);
  });

  it("takes a tenant segment that names a tenant and refuses one that does not", () => {
    for (const ok of ["common", "organizations", "consumers", "0f0e0d0c-0b0a-4908-8706-a50403020100", "contoso.onmicrosoft.com"]) expect(normalizeTenant(ok)).toBe(ok);
    for (const bad of ["evil.example/../x", "common?x=1", "", "a b", "x/y"]) expect(normalizeTenant(bad)).toBeNull();
    const ms = microsoftProvider();
    expect(oauthEndpoints(ms, "organizations").authorizeUrl).toBe("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize");
    // A tenant that is not one never reaches a URL.
    expect(() => oauthEndpoints(ms, "x/y")).toThrow();
    expect(builtinProviders().get("google")).not.toBeNull();
  });

  it("maps Graph's spelling of a granted scope back to the requested one", () => {
    const ms = microsoftProvider();
    expect(ms.normalizeScope!("https://graph.microsoft.com/Calendars.Read")).toBe("Calendars.Read");
    expect(ms.normalizeScope!("calendars.read")).toBe("Calendars.Read");
    expect(ms.normalizeScope!("User.Read")).toBe("User.Read");
    expect(ms.normalizeScope!("https://graph.microsoft.com/Calendars.ReadWrite")).toBe("Calendars.ReadWrite");
  });

  it("identifies the account by its sign-in name, a guest by its Graph mail address, lowercased", async () => {
    const ms = microsoftProvider();
    const w: GraphWorld = { calls: [], delta: () => "deltaEmpty" };
    expect(await ms.identify({ fetch: graphFetch(w), accessToken: GRAPH_ACCESS_TOKEN, tokenResponse: {} })).toEqual({ label: OWNER, mailbox: OWNER, userId: "00000000-0000-4000-8000-0000000000aa" });
    expect(w.calls[0]!.url.toString()).toBe("https://graph.microsoft.com/v1.0/me?$select=id,mail,userPrincipalName");
    const personal: GraphWorld = { calls: [], delta: () => "deltaEmpty", me: { id: "x", mail: null, userPrincipalName: "Someone@Outlook.example" } };
    expect(await ms.identify({ fetch: graphFetch(personal), accessToken: GRAPH_ACCESS_TOKEN, tokenResponse: {} }))
      .toEqual({ label: "someone@outlook.example", mailbox: "someone@outlook.example", userId: "x" });
    // A work account signs in with a UPN that need not receive mail: the mailbox address is Graph's mail.
    const work: GraphWorld = { calls: [], delta: () => "deltaEmpty", me: { id: "x", mail: "Owner@Example.test", userPrincipalName: "O.Wner@corp.example.test" } };
    expect(await ms.identify({ fetch: graphFetch(work), accessToken: GRAPH_ACCESS_TOKEN, tokenResponse: {} }))
      .toEqual({ label: "o.wner@corp.example.test", mailbox: OWNER, userId: "x" });
    // No address at all (a personal account that signs in with a phone number): its sign-in name, and no mailbox.
    const nameless: GraphWorld = { calls: [], delta: () => "deltaEmpty", me: { id: "x", mail: null, userPrincipalName: "not-an-address" } };
    expect(await ms.identify({ fetch: graphFetch(nameless), accessToken: GRAPH_ACCESS_TOKEN, tokenResponse: {} }))
      .toEqual({ label: "not-an-address", userId: "x", noAddress: true });
    const idless: GraphWorld = { calls: [], delta: () => "deltaEmpty", me: { mail: "Owner@Example.test", userPrincipalName: OWNER } };
    await expect(ms.identify({ fetch: graphFetch(idless), accessToken: GRAPH_ACCESS_TOKEN, tokenResponse: {} })).rejects.toThrow();
  });
});

describe("outlook calendar, pure parts", () => {
  it("reads Graph's seven-digit UTC times and all-day dates, and refuses a zone it did not ask for", () => {
    expect(graphTime({ dateTime: "2026-11-18T09:00:00.0000000", timeZone: "UTC" }, false)).toBe("2026-11-18T09:00:00.000Z");
    expect(graphTime({ dateTime: "2026-11-18T09:00:00.1234567", timeZone: "UTC" }, false)).toBe("2026-11-18T09:00:00.123Z");
    expect(graphTime({ dateTime: "2026-11-18T09:00:00", timeZone: "Etc/UTC" }, false)).toBe("2026-11-18T09:00:00.000Z");
    expect(graphTime({ dateTime: "2026-11-20T00:00:00.0000000", timeZone: "UTC" }, true)).toBe("2026-11-20");
    expect(graphTime({ dateTime: "2026-11-18T09:00:00.0000000", timeZone: "Pacific Standard Time" }, false)).toBeNull();
    expect(graphTime({ dateTime: "yesterday", timeZone: "UTC" }, false)).toBeNull();
    expect(graphTime(null, false)).toBeNull();
  });

  it("turns each recurrence pattern into the RRULE Google would show", () => {
    const rule = (pattern: Record<string, unknown>, range: Record<string, unknown> = { type: "noEnd", startDate: "2026-01-05" }) =>
      recurrenceToRrule({ pattern, range });
    expect(rule({ type: "daily", interval: 1 })).toEqual(["RRULE:FREQ=DAILY"]);
    expect(rule({ type: "daily", interval: 3 })).toEqual(["RRULE:FREQ=DAILY;INTERVAL=3"]);
    expect(rule({ type: "weekly", interval: 1, daysOfWeek: ["monday", "wednesday"] })).toEqual(["RRULE:FREQ=WEEKLY;BYDAY=MO,WE"]);
    expect(rule({ type: "absoluteMonthly", interval: 1, dayOfMonth: 15 })).toEqual(["RRULE:FREQ=MONTHLY;BYMONTHDAY=15"]);
    expect(rule({ type: "relativeMonthly", interval: 2, daysOfWeek: ["thursday"], index: "last" })).toEqual(["RRULE:FREQ=MONTHLY;INTERVAL=2;BYDAY=TH;BYSETPOS=-1"]);
    expect(rule({ type: "absoluteYearly", interval: 1, month: 3, dayOfMonth: 9 })).toEqual(["RRULE:FREQ=YEARLY;BYMONTH=3;BYMONTHDAY=9"]);
    expect(rule({ type: "relativeYearly", interval: 1, month: 11, daysOfWeek: ["thursday"], index: "fourth" })).toEqual(["RRULE:FREQ=YEARLY;BYMONTH=11;BYDAY=TH;BYSETPOS=4"]);
    expect(rule({ type: "weekly", interval: 1, daysOfWeek: ["friday"] }, { type: "endDate", startDate: "2026-01-02", endDate: "2026-06-26" }))
      .toEqual(["RRULE:FREQ=WEEKLY;BYDAY=FR;UNTIL=20260626"]);
    expect(rule({ type: "daily", interval: 1 }, { type: "numbered", startDate: "2026-01-02", numberOfOccurrences: 10 })).toEqual(["RRULE:FREQ=DAILY;COUNT=10"]);
    for (const bad of [{ type: "hourly", interval: 1 }, { type: "weekly", interval: 1, daysOfWeek: ["someday"] }, { type: "daily", interval: 0 }]) {
      expect(rule(bad)).toBeNull();
    }
    expect(recurrenceToRrule(null)).toBeNull();
  });

  it("maps the owner's own answer from responseStatus and drops rooms", () => {
    const base = (GRAPH_FIXTURES.deltaFirstPage1!.value as Record<string, unknown>[])[0]!;
    const e1 = normalizeOutlookEvent("primary", base, [OWNER])!;
    expect(e1.attendees).toEqual([
      { name: "Ana Lee", email: "ana@example.net", response: "accepted" },
      { name: "Owner Example", email: "owner@example.test", response: "needsAction" },
    ]);
    expect(e1.status).toBe("confirmed");
    expect(e1.start).toBe("2026-11-18T09:00:00.000Z");
    expect(e1.organizer).toEqual({ name: "Dan Park", email: "dan@example.org" });

    // An organizer who asked for no answer is owed none.
    const noAnswer = normalizeOutlookEvent("primary", { ...base, responseRequested: false }, [OWNER])!;
    expect(noAnswer.attendees.find(a => a.email === OWNER)!.response).toBe("not requested");
    // Invited through a list: the owner is not among the attendees and is added with their own answer.
    const viaList = normalizeOutlookEvent("primary", { ...base, attendees: [(base.attendees as unknown[])[0]] }, [OWNER])!;
    expect(viaList.attendees.at(-1)).toEqual({ name: null, email: OWNER, response: "needsAction" });
    const mine = normalizeOutlookEvent("primary", { ...base, isOrganizer: true, organizer: { emailAddress: { address: OWNER } }, attendees: [] }, [OWNER])!;
    expect(mine.attendees).toEqual([]);
    expect(normalizeOutlookEvent("primary", { ...base, isCancelled: true }, [OWNER])!.status).toBe("cancelled");
    expect(normalizeOutlookEvent("primary", { ...base, start: { dateTime: "2026-11-18T09:00:00", timeZone: "W. Europe Standard Time" } }, [OWNER])).toBeNull();
  });

  it("keeps an online meeting as a flag and never its join link", () => {
    const e3 = (GRAPH_FIXTURES.deltaFirstPage2!.value as Record<string, unknown>[])[1]!;
    const event = normalizeOutlookEvent("primary", e3, [OWNER])!;
    expect(event.onlineMeeting).toBe(true);
    const page = renderCalendarEvent(ctx("outlook_calendar"), event);
    expect(page.body).toContain("Online meeting: yes");
    expect(page.body).toContain("Quarterly check-in.");
    expect(page.body).not.toContain("teams.microsoft.com");
    expect(page.body).not.toContain("meetup-join");
    expect(JSON.stringify(page.truth)).not.toContain("teams.microsoft.com");
  });

  it("renders an Outlook event byte for byte like the same event from Google Calendar", () => {
    const outlook = {
      id: "AAMkGolden=", type: "singleInstance", iCalUId: "golden-0001@example.test", subject: "Budget review",
      body: { contentType: "html", content: "<p>Bring the numbers.</p>" },
      start: { dateTime: "2026-12-01T14:00:00.0000000", timeZone: "UTC" }, end: { dateTime: "2026-12-01T15:00:00.0000000", timeZone: "UTC" },
      isAllDay: false, isCancelled: false, isOrganizer: false, responseRequested: true, responseStatus: { response: "notResponded" },
      location: { displayName: "Room 2" },
      organizer: { emailAddress: { name: "Dan Park", address: "dan@example.org" } },
      attendees: [
        { type: "required", status: { response: "tentativelyAccepted" }, emailAddress: { name: "Ana Lee", address: "ana@example.net" } },
        { type: "required", status: { response: "none" }, emailAddress: { name: "Owner Example", address: OWNER } },
      ],
    };
    const google = {
      id: "golden0001", iCalUID: "golden-0001@example.test", status: "confirmed", summary: "Budget review",
      description: "<p>Bring the numbers.</p>", location: "Room 2",
      start: { dateTime: "2026-12-01T15:00:00+01:00" }, end: { dateTime: "2026-12-01T15:00:00Z" },
      organizer: { email: "dan@example.org", displayName: "Dan Park" },
      attendees: [
        { email: "ana@example.net", displayName: "Ana Lee", responseStatus: "tentative" },
        { email: OWNER, displayName: "Owner Example", responseStatus: "needsAction", self: true },
      ],
    };
    const o = renderCalendarEvent(ctx("outlook_calendar"), normalizeOutlookEvent("primary", outlook, [OWNER])!);
    const g = renderCalendarEvent(ctx("google_calendar"), normalizeGoogleEvent("primary", google)!);
    // Same event key; each provider's copy is its own account's page.
    expect(o.slug).toBe(pageSlug("golden-0001@example.test"));
    expect(g.slug).toBe(`calendar/${accountRef(OWNER, "google")}/${shortHash("ical:golden-0001@example.test")}`);
    expect(o.title).toBe(g.title);
    expect(o.body).toBe(g.body);
    const { connector: oc, external_id: oe, account: oa, ...oRest } = o.truth;
    const { connector: gc, external_id: ge, account: ga, ...gRest } = g.truth;
    expect([oc, gc]).toEqual(["outlook_calendar", "google_calendar"]);
    expect([oa, ga]).toEqual([accountRef(OWNER, "microsoft"), accountRef(OWNER, "google")]);
    expect(oe).not.toBe(ge);
    expect(oRest).toEqual(gRest);
    // The open-loop detector reads the same reply state from both.
    expect(o.loop).toEqual(g.loop);
  });

  it("renders an Outlook series like the same Google series, occurrences included", () => {
    const master = GRAPH_FIXTURES.seriesS1Master!;
    const occurrences = [
      { start: "2026-11-09T08:00:00.000Z", end: "2026-11-09T08:30:00.000Z", status: "confirmed" as const },
      { start: "2026-11-16T08:00:00.000Z", end: "2026-11-16T08:30:00.000Z", status: "confirmed" as const },
    ];
    const google = {
      id: "s1", iCalUID: master.iCalUId, status: "confirmed", summary: "Weekly sync", description: "<p>Status round.</p>",
      recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO"],
      start: { dateTime: "2023-11-06T08:00:00Z" }, end: { dateTime: "2023-11-06T08:30:00Z" },
      organizer: { email: "ana@example.net", displayName: "Ana Lee" },
      attendees: [{ email: OWNER, displayName: "Owner Example", responseStatus: "accepted" }],
    };
    const o = renderCalendarEvent(ctx("outlook_calendar"), normalizeOutlookEvent("primary", master, [OWNER], { list: occurrences, truncated: false })!);
    const g = renderCalendarEvent(ctx("google_calendar"), normalizeGoogleEvent("primary", google, { list: occurrences, truncated: false })!);
    expect(o.body).toBe(g.body);
    expect(o.body).toContain("Repeats: RRULE:FREQ=WEEKLY;BYDAY=MO");
  });

  it("names calendar streams by hash and reads a stored cursor, refusing anything malformed", () => {
    const adapter = outlookCalendarAdapter(syncAccount({ calendars: [TEAM] }));
    const streams = adapter.streams(syncAccount());
    expect(streams).toEqual([outlookCalendarStream("primary"), outlookCalendarStream(TEAM)]);
    expect(streams.join(" ")).not.toContain(TEAM);
    expect(outlookCalendarAdapter(syncAccount({}, [])).streams(syncAccount({}, []))).toEqual([]);

    const pass = { v: 1, mode: "full", timeMin: "2026-08-18T10:00:00.000Z", timeMax: "2027-02-14T10:00:00.000Z", link: SKIP_PATH, atRest: false, since: null, listedAt: null };
    expect(parseOutlookCursor(JSON.stringify(pass))).toEqual(pass as never);
    for (const bad of [
      "{not json", "plain-token", JSON.stringify({ ...pass, v: 2 }), JSON.stringify({ ...pass, mode: "x" }),
      JSON.stringify({ ...pass, link: "https://graph.microsoft.com/v1.0/me" }), JSON.stringify({ ...pass, link: "//evil.example/x" }),
      JSON.stringify({ ...pass, timeMin: "soon" }), JSON.stringify({ ...pass, mode: "delta", link: null }),
      JSON.stringify({ ...pass, link: `/v1.0/${"x".repeat(20_000)}` }),
    ]) expect(parseOutlookCursor(bad)).toBeNull();
    expect(parseOutlookCursor(null)).toBeNull();
  });

  it("lists the owner's own calendars, default first, and leaves out ones others share (Calendars.Read cannot read them)", async () => {
    const w: GraphWorld = { calls: [], delta: () => "deltaEmpty" };
    const client = new ConnectorClient({ origin: "https://graph.microsoft.com", token: GRAPH_ACCESS_TOKEN, fetch: graphFetch(w), sleep: async () => {} });
    expect(await listOutlookCalendars(client, [OWNER])).toEqual([
      { id: "AAMkCalDefault01=", summary: "Calendar", primary: true, accessRole: "writer" },
      { id: TEAM, summary: "Team", primary: false, accessRole: "reader" },
    ]);
  });

  it("lists a personal account's calendars: it names their properties, and owns one Graph names no owner for", async () => {
    // outlook.com has answered 500 to a calendar list that does not name its properties.
    const w: GraphWorld = { calls: [], delta: () => "deltaEmpty", calendars: "calendarsPersonal", calendarsNeedSelect: true };
    const client = new ConnectorClient({ origin: "https://graph.microsoft.com", token: GRAPH_ACCESS_TOKEN, fetch: graphFetch(w), sleep: async () => {}, maxRetries: 0 });
    expect(await listOutlookCalendars(client, ["someone@outlook.example.test"])).toEqual([
      { id: "AQMkPersonalDefault=", summary: "Calendar", primary: true, accessRole: "writer" },
      // Listed under /me/calendars with no owner address: the account's own. A bad field costs that field, not the list.
      { id: "AQMkPersonalFamily=", summary: "Family", primary: false, accessRole: "writer" },
      { id: "AQMkPersonalBirthdays=", summary: "Birthdays", primary: false, accessRole: "reader" },
      { id: "AQMkPersonalOdd=", summary: "AQMkPersonalOdd=", primary: false, accessRole: "reader" },
    ]);
    const listed = w.calls.find(c => c.url.pathname === "/v1.0/me/calendars")!;
    expect(listed.url.searchParams.get("$select")).toBe("id,name,isDefaultCalendar,owner,canEdit");
  });

  it("waits out a 429 for as long as Retry-After asks, and stops rate_limited when it does not clear", async () => {
    let refusals = 1;
    const w: GraphWorld = {
      calls: [],
      delta: () => (refusals-- > 0 ? { status: 429, retryAfter: "7", body: GRAPH_FIXTURES.errorThrottled! } : "deltaEmpty"),
    };
    const sleeps: number[] = [];
    const client = new ConnectorClient({
      origin: "https://graph.microsoft.com", token: GRAPH_ACCESS_TOKEN, fetch: graphFetch(w), minSpacingMs: 0, sleep: async ms => { sleeps.push(ms); },
    });
    const cursor = JSON.stringify({ v: 1, mode: "delta", timeMin: "2026-08-18T10:00:00.000Z", timeMax: "2027-02-14T10:00:00.000Z", link: DELTA_ONE, atRest: true, since: null, listedAt: new Date(T0).toISOString() });
    const ok = await outlookCalendarAdapter(syncAccount(), { now: () => T0 }).page({ client, account: syncAccount(), stream: outlookCalendarStream("primary"), cursor, page: 0 });
    expect(ok.ok).toBe(true);
    expect(sleeps).toEqual([7000]);

    refusals = 100;
    const stuck = await outlookCalendarAdapter(syncAccount(), { now: () => T0 }).page({ client, account: syncAccount(), stream: outlookCalendarStream("primary"), cursor, page: 0 });
    expect(stuck.ok).toBe(false);
    if (!stuck.ok) expect(stuck.response.class).toBe("rate_limited");
  });
});

const count = async (e: Engine, sql: string, params: unknown[] = []) =>
  Number((await e.query<{ n: number }>(sql, params)).rows[0]!.n);
const live = (e: Engine, slug: string) => count(e, `SELECT count(*)::int AS n FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [slug]);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`outlook calendar sync (${name})`, () => {
  function providers(): ProviderRegistry {
    const r = new ProviderRegistry();
    r.register(microsoftProvider());
    return r;
  }

  async function connect(storage: Storage, world: GraphWorld, env: NodeJS.ProcessEnv = ENV): Promise<ConnectorAccount> {
    const e = storage.engine();
    await registerSource(e, { id: SOURCE, kind: "calendar", pathPrefix: "calendar/" });
    await collect(e, "personal", [SOURCE]);
    const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: graphFetch(world), env, now: () => T0 };
    const started = await startConnect(deps, {
      provider: "microsoft", sourceId: SOURCE, services: ["outlook_calendar"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION },
      redirectUri: connectorCallbackUri("https://brain.example.test", "microsoft"),
    });
    const state = new URL(started.authorizeUrl).searchParams.get("state")!;
    const { account } = await completeConnect(deps, { provider: "microsoft", state, code: "M.C512_test-auth-code", session: { kind: "admin", id: SESSION } });
    await setAccountEnabled(e, account.id, true);
    return (await getAccount(e, account.id))!;
  }

  async function run(storage: Storage, world: GraphWorld, accountId: string, env: NodeJS.ProcessEnv = ENV, at: number = T0) {
    const rt = connectorRuntime(storage, {
      kek, providers: providers(), fetch: graphFetch(world), env, now: () => at, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t),
    });
    const account = (await rt.loadAccount(accountId))!;
    return runConnectorSync(storage, account, rt.depsFor(account));
  }

  async function cursor(e: Engine, accountId: string, calendar = "primary") {
    return parseOutlookCursor(await readCursor(e, accountId, outlookCalendarStream(calendar)));
  }

  it("connects over PKCE asking only for Calendars.Read, and accepts Graph's answer of the grant", async () => {
    const db = await open();
    try {
      const world = firstSyncWorld();
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "calendar", pathPrefix: "calendar/" });
      await collect(e, "personal", [SOURCE]);
      const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: graphFetch(world), env: ENV, now: () => T0 };
      const started = await startConnect(deps, {
        provider: "microsoft", sourceId: SOURCE, services: ["outlook_calendar"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION },
        redirectUri: connectorCallbackUri("https://brain.example.test", "microsoft"),
      });
      const url = new URL(started.authorizeUrl);
      expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
      expect(url.searchParams.get("client_id")).toBe(ENV.MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID!);
      expect(url.searchParams.get("scope")).toBe("openid email offline_access User.Read Calendars.Read");
      expect(url.searchParams.get("code_challenge_method")).toBe("S256");
      expect(url.searchParams.get("response_mode")).toBe("query");
      expect(url.searchParams.get("prompt")).toBe("select_account");

      const { account } = await completeConnect(deps, {
        provider: "microsoft", state: url.searchParams.get("state"), code: "M.C512_test-auth-code", session: { kind: "admin", id: SESSION },
      });
      expect(account.account_label).toBe(OWNER);
      expect(account.enabled).toBe(false);
      const exchange = world.calls.find(c => c.url.toString() === MS_TOKEN_URL)!;
      expect(exchange.body?.get("code_verifier")).toMatch(/^[\w-]{43}$/);
      expect(exchange.body?.get("client_secret")).toBe(ENV.MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET!);
    } finally { await db.close(); }
  });

  it("disconnects without a revocation endpoint: the credential is deleted, nothing is sent to Microsoft", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = firstSyncWorld();
      const account = await connect(db.storage, world);
      world.calls.length = 0;
      const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: graphFetch(world), env: ENV, now: () => T0 };
      expect(await disconnectAccount(deps, account.id)).toEqual({ revoked: false, credentialKept: false });
      expect(world.calls).toEqual([]);
      expect((await getAccount(e, account.id))!.status).toBe("revoked");
      expect(await count(e, "SELECT count(*)::int AS n FROM connector_credentials WHERE account_id = $1", [account.id])).toBe(0);
    } finally { await db.close(); }
  });

  it("refuses a grant that carries write access, and says it could not revoke it", async () => {
    const db = await open();
    try {
      const world = { ...firstSyncWorld(), grantedScope: "https://graph.microsoft.com/Calendars.Read https://graph.microsoft.com/Calendars.ReadWrite https://graph.microsoft.com/User.Read openid profile email" };
      const err = await connect(db.storage, world).catch(e => e);
      expect(err).toBeInstanceOf(ConnectError);
      expect((err as ConnectError).code).toBe("scope_mismatch");
      expect(await count(db.storage.engine(), "SELECT count(*)::int AS n FROM connector_accounts")).toBe(0);
    } finally { await db.close(); }
  });

  it("a run cap below Graph's page size still finishes the calendar over several runs instead of replaying the first page", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const env = { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "20" };
      const at = (ms: number) => new Date(ms).toISOString().replace("Z", "");
      const events = Array.from({ length: 50 }, (_, i) => ({
        id: `AAMkCap${String(i).padStart(4, "0")}=`, iCalUId: `cap-${i}@example.test`, type: "singleInstance", subject: `Slot ${i}`,
        start: { dateTime: at(T0 + i * 3_600_000), timeZone: "UTC" }, end: { dateTime: at(T0 + i * 3_600_000 + 1_800_000), timeZone: "UTC" },
        isAllDay: false, isCancelled: false, isOrganizer: true, organizer: { emailAddress: { name: "Owner Example", address: OWNER } }, attendees: [],
      }));
      // Graph honours odata.maxpagesize and pages with a skip token; the last page carries the delta link.
      const world: GraphWorld = {
        calls: [],
        delta: (_cal, q, prefer) => {
          const from = Number(q.get("$skiptoken")?.replace("off:", "") ?? "0");
          const size = Number(/odata\.maxpagesize=(\d+)/.exec(prefer ?? "")?.[1] ?? "1000");
          const to = Math.min(events.length, from + size);
          const body: Record<string, unknown> = { value: events.slice(from, to) };
          if (to < events.length) body["@odata.nextLink"] = `https://graph.microsoft.com/v1.0/me/calendarView/delta?$skiptoken=off:${to}`;
          else body["@odata.deltaLink"] = "https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=cap-delta";
          return { status: 200, body };
        },
      };
      const account = await connect(db.storage, world, env);
      world.calls.length = 0;
      const results = [];
      for (let i = 0; i < 3; i++) results.push(await run(db.storage, world, account.id, env));
      expect(results.map(r => r.status)).toEqual(["partial", "success", "success"]);
      expect(await cursor(e, account.id)).toMatchObject({ mode: "delta", link: "/v1.0/me/calendarView/delta?$deltatoken=cap-delta", atRest: true });
      expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL`, [SOURCE])).toBe(50);
      // Every page asked for no more than one run may store, and none was read twice.
      const calls = deltaCalls(world);
      expect(calls.map(c => /odata\.maxpagesize=(\d+)/.exec(c.prefer ?? "")?.[1])).toEqual(["20", "20", "20"]);
      expect(calls.map(c => c.url.searchParams.get("$skiptoken"))).toEqual([null, "off:20", "off:40"]);
      for (const c of world.calls.filter(c => c.url.origin === "https://graph.microsoft.com")) expect(c.prefer).toContain('outlook.timezone="UTC"');
    } finally { await db.close(); }
  });

  it("first sync: windows the delta, commits the delta link after the last page, renders series and links attendees", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = firstSyncWorld();
      const account = await connect(db.storage, world);
      const { putPage } = await import("../src/core/pages.ts");
      await putPage(db.storage, { slug: "people/ana-lee", markdown_body: "Ana.", compiled_truth: { aliases: ["ana@example.net"] } });
      world.calls.length = 0;

      const result = await run(db.storage, world, account.id);
      expect(result.status).toBe("success");
      const calls = deltaCalls(world);
      expect(calls).toHaveLength(2);
      expect(Date.parse(calls[0]!.url.searchParams.get("startDateTime")!)).toBe(T0 - 90 * DAY);
      expect(Date.parse(calls[0]!.url.searchParams.get("endDateTime")!)).toBe(T0 + 90 * DAY);
      expect(calls[1]!.url.searchParams.get("$skiptoken")).toBe("skip-page-2");
      expect(calls[1]!.url.searchParams.get("startDateTime")).toBeNull();
      for (const c of world.calls.filter(c => c.url.origin === "https://graph.microsoft.com")) expect(c.prefer).toBe(OUTLOOK_PREFER);
      expect(await cursor(e, account.id)).toMatchObject({ mode: "delta", link: DELTA_ONE, atRest: true, listedAt: new Date(T0).toISOString() });

      const single = (await e.query<{ title: string; markdown_body: string; compiled_truth: Record<string, unknown> }>(
        `SELECT title, markdown_body, compiled_truth FROM pages WHERE slug = $1 AND source_id = $2`, [E1, SOURCE])).rows[0]!;
      expect(single.title).toBe("Roadmap review");
      expect(single.compiled_truth).toMatchObject({ origin: "connector", trust: "untrusted", connector: "outlook_calendar", external_id: eventKey("AAMkE1single=") });
      expect(single.markdown_body).toContain("Agenda: review the roadmap.");
      expect(single.markdown_body).toContain("Ana Lee <ana@example.net> (accepted)");
      expect(single.markdown_body).toContain("Owner Example <owner@example.test> (needsAction)");
      expect(single.markdown_body).not.toContain("resource.example.test");
      const links = (await e.query<{ target_slug: string; type: string }>(`SELECT target_slug, type FROM links WHERE source_slug = $1`, [E1])).rows;
      expect(links).toEqual([{ target_slug: "people/ana-lee", type: "attended" }]);
      const state = (await e.query<{ kind: string; signals: Record<string, unknown> }>(`SELECT kind, signals FROM loop_threads WHERE page_slug = $1`, [E1])).rows;
      expect(state).toEqual([expect.objectContaining({ kind: "calendar", signals: expect.objectContaining({ myResponse: "needsaction", organizerMine: false }) })]);

      const series = (await e.query<{ markdown_body: string; compiled_truth: Record<string, unknown> }>(
        `SELECT markdown_body, compiled_truth FROM pages WHERE slug = $1`, [S1])).rows[0]!;
      expect(series.markdown_body).toContain("Repeats: RRULE:FREQ=WEEKLY;BYDAY=MO");
      expect(series.markdown_body).toContain("2026-11-09T08:00:00.000Z");
      expect(series.markdown_body).toContain("2026-11-23T09:00:00.000Z");
      // A cancelled occurrence is not listed.
      expect(series.markdown_body).not.toContain("2026-11-30");
      expect(series.compiled_truth.last_activity_at).toBe("2026-11-23T09:30:00.000Z");
      // Two occurrences named the series; it was fetched once.
      expect(world.calls.filter(c => c.url.pathname === `/v1.0/me/events/${encodeURIComponent("AAMkS1master=")}`)).toHaveLength(1);
      const inst = world.calls.find(c => c.url.pathname.endsWith("/instances"))!;
      expect(Date.parse(inst.url.searchParams.get("startDateTime")!)).toBe(T0 - 90 * DAY);
      expect(Date.parse(inst.url.searchParams.get("endDateTime")!)).toBe(T0 + 90 * DAY);

      const allday = (await e.query<{ markdown_body: string }>(`SELECT markdown_body FROM pages WHERE slug = $1`, [E2])).rows[0]!;
      expect(allday.markdown_body).toContain("When: 2026-11-20 to 2026-11-21");
      const online = (await e.query<{ markdown_body: string }>(`SELECT markdown_body FROM pages WHERE slug = $1`, [E3])).rows[0]!;
      expect(online.markdown_body).toContain("Online meeting: yes");
      expect(online.markdown_body).not.toContain("teams.microsoft.com");
      expect(JSON.stringify(result)).not.toContain(GRAPH_ACCESS_TOKEN);
      expect(JSON.stringify(result)).not.toContain(OWNER);
    } finally { await db.close(); }
  });

  it("keeps the next link, never a delta link, when a pass stops part-way, and resumes from it", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = firstSyncWorld();
      const account = await connect(db.storage, world);
      world.delta = (_cal, q) => (q.get("$skiptoken") === "skip-page-2" ? { status: 429, retryAfter: "3600", body: GRAPH_FIXTURES.errorThrottled! } : "deltaFirstPage1");
      const stopped = await run(db.storage, world, account.id);
      expect(stopped.status).toBe("partial");
      expect(await cursor(e, account.id)).toMatchObject({ mode: "full", link: SKIP_PATH, atRest: false });

      world.calls.length = 0;
      world.delta = firstSyncWorld().delta;
      const resumed = await run(db.storage, world, account.id);
      expect(resumed.status).toBe("success");
      expect(deltaCalls(world).map(c => c.url.searchParams.get("$skiptoken"))).toEqual(["skip-page-2"]);
      expect(await cursor(e, account.id)).toMatchObject({ mode: "delta", link: DELTA_ONE, atRest: true });
      expect(await live(e, E2)).toBe(1);
    } finally { await db.close(); }
  });

  it("a delta round updates a moved event, deletes a cancelled one and a removed one, and closes nothing it should not", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = firstSyncWorld();
      const account = await connect(db.storage, world);
      expect((await run(db.storage, world, account.id)).status).toBe("success");
      world.calls.length = 0;

      const result = await run(db.storage, world, account.id, ENV, T1);
      expect(result.status).toBe("success");
      expect(deltaCalls(world).map(c => `${c.url.pathname}${c.url.search}`)).toEqual([DELTA_ONE]);
      expect(result.counts.deletions_applied).toBe(2);
      expect(await live(e, E2)).toBe(0);
      expect(await live(e, E3)).toBe(0);
      const moved = (await e.query<{ title: string; markdown_body: string }>(`SELECT title, markdown_body FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [E1])).rows[0]!;
      expect(moved.title).toBe("Roadmap review (moved)");
      expect(moved.markdown_body).toContain("2026-11-19T09:00:00.000Z");
      expect(await live(e, S1)).toBe(1);
      expect(await cursor(e, account.id)).toMatchObject({ mode: "delta", link: "/v1.0/me/calendarView/delta?$deltatoken=delta-two", atRest: true });
    } finally { await db.close(); }
  });

  for (const lost of [
    { label: "410 Gone", answer: { status: 410, body: { error: { code: "resyncRequired", message: "Resync required." } } } },
    { label: "syncStateNotFound", answer: { status: 400, body: GRAPH_FIXTURES.errorSyncStateNotFound! } },
  ]) {
    it(`a lost sync state (${lost.label}) re-lists a fresh window and deletes what the listing no longer has`, async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        const world = firstSyncWorld();
        const account = await connect(db.storage, world);
        expect((await run(db.storage, world, account.id)).status).toBe("success");
        world.calls.length = 0;
        world.delta = (_cal, q) => (q.get("$deltatoken") === "delta-one" ? lost.answer : "deltaRelistOnly");
        // The series is deleted too, so its id does not answer either.
        world.event = () => ({ status: 404, body: GRAPH_FIXTURES.errorItemNotFound! });

        const result = await run(db.storage, world, account.id, ENV, T1);
        expect(result.status).toBe("success");
        const calls = deltaCalls(world);
        expect(calls.map(c => c.url.searchParams.get("$deltatoken"))).toEqual(["delta-one", null]);
        // The floor stays the first sync's; the horizon moves with the clock.
        expect(Date.parse(calls[1]!.url.searchParams.get("startDateTime")!)).toBe(T0 - 90 * DAY);
        expect(Date.parse(calls[1]!.url.searchParams.get("endDateTime")!)).toBe(T1 + 90 * DAY);
        expect(result.counts.deletions_applied).toBe(3);
        expect(await live(e, E1)).toBe(1);
        for (const gone of [E2, E3, S1]) expect(await live(e, gone)).toBe(0);
        expect(await cursor(e, account.id)).toMatchObject({ mode: "delta", link: "/v1.0/me/calendarView/delta?$deltatoken=delta-three", listedAt: new Date(T1).toISOString() });
      } finally { await db.close(); }
    });
  }

  it("re-lists once a week so the window's horizon keeps moving", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = firstSyncWorld();
      const account = await connect(db.storage, world);
      expect((await run(db.storage, world, account.id)).status).toBe("success");
      world.calls.length = 0;
      world.delta = () => "deltaEmpty";
      const later = T0 + 8 * DAY;
      expect((await run(db.storage, world, account.id, ENV, later)).status).toBe("success");
      const calls = deltaCalls(world);
      // What changed since the last round, then the fresh window.
      expect(calls.map(c => c.url.searchParams.get("$deltatoken"))).toEqual(["delta-one", null]);
      expect(Date.parse(calls[1]!.url.searchParams.get("endDateTime")!)).toBe(later + 90 * DAY);
      expect(await cursor(e, account.id)).toMatchObject({ link: "/v1.0/me/calendarView/delta?$deltatoken=delta-empty", listedAt: new Date(later).toISOString() });
    } finally { await db.close(); }
  });

  it("a selected secondary calendar is re-listed through the v1.0 calendar view at most hourly, and what it no longer lists goes", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = firstSyncWorld();
      const account = await connect(db.storage, world);
      await setAccountConfig(e, account.id, { calendars: [TEAM] });
      const E4 = pageSlug("040000008200E00074C5B7101A82E0080000000006E4");
      const views = () => world.calls.filter(c => c.url.pathname === `/v1.0/me/calendars/${encodeURIComponent(TEAM)}/calendarView`);
      world.view = () => "secondaryView";

      expect((await run(db.storage, world, account.id)).status).toBe("success");
      expect(views()).toHaveLength(1);
      expect(Date.parse(views()[0]!.url.searchParams.get("startDateTime")!)).toBe(T0 - 90 * DAY);
      expect(Date.parse(views()[0]!.url.searchParams.get("endDateTime")!)).toBe(T0 + 90 * DAY);
      // Never the per-calendar delta, which v1.0 does not document.
      expect(world.calls.some(c => c.url.pathname.includes("/calendars/") && c.url.pathname.endsWith("/delta"))).toBe(false);
      expect(await live(e, E4)).toBe(1);
      expect((await e.query<{ compiled_truth: Record<string, unknown> }>(`SELECT compiled_truth FROM pages WHERE slug = $1`, [E4])).rows[0]!.compiled_truth)
        .toMatchObject({ connector: "outlook_calendar", external_id: eventKey("AAMkE4team=", TEAM) });

      world.calls.length = 0;
      expect((await run(db.storage, world, account.id, ENV, T0 + 30 * 60_000)).status).not.toBe("failed");
      expect(views()).toHaveLength(0);

      world.view = () => "secondaryViewEmpty";
      const later = await run(db.storage, world, account.id, ENV, T0 + 2 * 3_600_000);
      expect(views()).toHaveLength(1);
      expect(later.counts.deletions_applied).toBe(1);
      expect(await live(e, E4)).toBe(0);
      // The default calendar's events are untouched by the secondary's reconcile.
      expect(await live(e, E1)).toBe(1);
    } finally { await db.close(); }
  });

  const graphEvent = (id: string, uid: string, changeKey: string, startMs: number, subject: string) => ({
    ...(GRAPH_FIXTURES.secondaryView!.value as Record<string, unknown>[])[0]!, id, iCalUId: uid, changeKey, subject,
    start: { dateTime: new Date(startMs).toISOString().slice(0, -1), timeZone: "UTC" },
    end: { dateTime: new Date(startMs + 3_600_000).toISOString().slice(0, -1), timeZone: "UTC" },
  });
  const deltaOf = (value: unknown[]) => ({ status: 200, body: { value, "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=rest" } });

  // Value: protects=an event on the default calendar and a selected one updates from the default calendar's copy, and
  // the hourly view of the other calendar never puts the old details back; fails_when=the copies settle as duplicates
  // of each other or the last one listed wins; why_new=the secondary-calendar test shares no event between the two.
  it("keeps an event on two calendars up to date from its default-calendar copy", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const uid = "040000008200E00074C5B7101A82E00800000000SHARED";
      let own: unknown[] = [graphEvent("AAMkOwn=", uid, "ck-1", T0 + DAY, "Budget call")];
      let team: unknown[] = [graphEvent("AAMkTeam=", uid, "tk-1", T0 + DAY, "Budget call")];
      const world: GraphWorld = { calls: [], delta: () => deltaOf(own), view: () => ({ status: 200, body: { value: team } }) };
      const account = await connect(db.storage, world);
      await setAccountConfig(e, account.id, { calendars: [TEAM] });
      const titles = async () => (await e.query<{ title: string }>(`SELECT title FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [pageSlug(uid)])).rows.map(r => r.title);
      expect((await run(db.storage, world, account.id)).status).toBe("success");
      expect(await titles()).toEqual(["Budget call"]);
      own = [graphEvent("AAMkOwn=", uid, "ck-2", T0 + 5 * DAY, "Budget call MOVED")];
      team = [graphEvent("AAMkTeam=", uid, "tk-2", T0 + DAY, "Budget call")];
      await run(db.storage, world, account.id, ENV, T1);
      expect(await titles()).toEqual(["Budget call MOVED"]);
      own = [];
      team = [graphEvent("AAMkTeam=", uid, "tk-3", T0 + DAY, "Budget call")];
      await run(db.storage, world, account.id, ENV, T1 + DAY);
      expect(await titles()).toEqual(["Budget call MOVED"]);
    } finally { await db.close(); }
  });

  // Value: protects=an event that ended before the relist's window is not deleted for being absent from it, while one
  // inside the window that is absent is; fails_when=the reconcile ignores the window Graph was asked for.
  it("does not take an event that left the window for a deleted one", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const uid = (n: number) => `040000008200E00074C5B7101A82E0080000000WIN${n}`;
      const old = graphEvent("AAMkOld=", uid(1), "ck-1", T0 - 25 * DAY, "Kept meeting");
      const inside = graphEvent("AAMkIn=", uid(2), "ck-1", T0 - 5 * DAY, "Removed meeting");
      let listed: unknown[] = [old, inside];
      const world: GraphWorld = { calls: [], delta: () => deltaOf(listed) };
      const account = await connect(db.storage, world);
      await setAccountConfig(e, account.id, { retention_days: 30 });
      await run(db.storage, world, account.id);
      expect([await live(e, pageSlug(uid(1))), await live(e, pageSlug(uid(2)))]).toEqual([1, 1]);
      await e.query(`UPDATE connector_items SET held_reason = 'retention_kept' WHERE account_id = $1 AND external_id LIKE '%AAMkOld='`, [account.id]);
      listed = [graphEvent("AAMkNew=", uid(3), "ck-1", T0 + 20 * DAY, "Next")];
      await run(db.storage, world, account.id, ENV, T0 + 9 * DAY);
      expect([await live(e, pageSlug(uid(1))), await live(e, pageSlug(uid(2))), await live(e, pageSlug(uid(3)))]).toEqual([1, 0, 1]);
    } finally { await db.close(); }
  });

  // Value: protects=an event Graph reports as `@removed` only because it was moved out of the window keeps its page,
  // and one of that kind that is deleted loses it; fails_when=`@removed` counts as the provider's own deletion;
  // why_new=the delta-round test removes a deleted event only; seam=none
  it("asks about an event the delta reports as removed: moved out of the window it stays, deleted it goes", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const uid = (n: number) => `040000008200E00074C5B7101A82E0080000000MOV${n}`;
      const far = graphEvent("AAMkFar=", uid(1), "ck-2", T0 + 200 * DAY, "Moved far ahead");
      let changes: unknown[] = [];
      const world: GraphWorld = {
        calls: [], event: (_c, id) => (id === "AAMkFar=" ? { status: 200, body: far } : { status: 404, body: GRAPH_FIXTURES.errorItemNotFound! }),
        delta: (_c, q) => deltaOf(q.has("$deltatoken") ? changes : [1, 2].map(n => graphEvent(n === 1 ? "AAMkFar=" : "AAMkGone=", uid(n), "ck-1", T0 + n * DAY, `Meeting ${n}`))),
      };
      const account = await connect(db.storage, world);
      await run(db.storage, world, account.id);
      changes = ["AAMkFar=", "AAMkGone="].map(id => ({ id, "@removed": { reason: "deleted" } }));
      const result = await run(db.storage, world, account.id, ENV, T1);
      expect(result.counts).toMatchObject({ deletions_seen: 2, deletions_applied: 1 });
      expect([await live(e, pageSlug(uid(1))), await live(e, pageSlug(uid(2)))]).toEqual([1, 0]);
      expect((await e.query<{ title: string }>(`SELECT title FROM pages WHERE slug = $1`, [pageSlug(uid(1))])).rows[0]!.title).toBe("Moved far ahead");
    } finally { await db.close(); }
  });

  /** A calendar that lists the events of the range asked for, never more than 1,825 days, and answers a delta link with no change. */
  const viewOf = (events: () => ReturnType<typeof graphEvent>[]): GraphWorld => {
    const inside = (q: URLSearchParams) => {
      const [from, to] = [Date.parse(q.get("startDateTime")!), Date.parse(q.get("endDateTime")!)];
      if (to - from > 1825 * DAY) return null;
      return events().filter(ev => Date.parse(`${ev.end.dateTime}Z`) > from && Date.parse(`${ev.start.dateTime}Z`) < to);
    };
    const refused = { status: 400, body: { error: { code: "ErrorInvalidRequest", message: "the range is too long" } } };
    return {
      calls: [],
      delta: (_c, q) => {
        const value = q.has("$deltatoken") ? [] : inside(q);
        return value === null ? refused : deltaOf(value);
      },
      view: (_c, q) => {
        const value = inside(q);
        return value === null ? refused : { status: 200, body: { value } };
      },
    };
  };
  const past = (days: number) => graphEvent(`AAMkP${days}=`, `040000008200E00074C5B7101A82E008000000P${days}`, "ck-1", T0 - days * DAY, `P${days}`);
  const back = (days: number) => ({ history_from: new Date(T0 - days * DAY).toISOString(), retention_days: days + 30 });
  const stored = async (e: Engine) =>
    (await e.query<{ title: string }>(`SELECT title FROM pages WHERE slug LIKE 'calendar/%' AND deleted_at IS NULL`)).rows.map(r => r.title).sort();
  const listedBack = async (e: Engine, id: string) =>
    outlookCalendarAdapter(syncAccount((await getAccount(e, id))!.config), { now: () => T0, env: ENV }).older!.floor(outlookCalendarStream("primary"), (await readCursor(e, id, outlookCalendarStream("primary")))!);

  it("a longer history chosen later relists at once from its start, on every calendar, and deletes nothing", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = viewOf(() => [past(1), past(100), past(300), past(400)]);
      const inner = world.view!;
      world.view = (c, q) => (c === TEAM ? { status: 200, body: { value: Date.parse(q.get("startDateTime")!) < T0 - 200 * DAY ? [past(250)] : [] } } : inner(c, q));
      const account = await connect(db.storage, world);
      await setAccountConfig(e, account.id, { calendars: [TEAM] });
      await run(db.storage, world, account.id);
      expect(await stored(e)).toEqual(["P1"]);
      expect(await listedBack(e, account.id)).toBe(T0 - 90 * DAY);

      await setAccountConfig(e, account.id, back(365));
      world.calls.length = 0;
      // Within the hour, when a listed calendar is otherwise left alone.
      const result = await run(db.storage, world, account.id, ENV, T0 + 60_000);
      expect(deltaCalls(world).map(c => c.url.searchParams.get("startDateTime"))).toEqual([null, new Date(T0 - 365 * DAY).toISOString()]);
      expect(result.counts.deletions_applied + result.counts.deletions_held).toBe(0);
      expect(await stored(e)).toEqual(["P1", "P100", "P250", "P300"]);
      expect(await listedBack(e, account.id)).toBe(T0 - 365 * DAY);

      // Done once, and a shorter choice takes nothing away, weekly relist included.
      await setAccountConfig(e, account.id, { history_from: new Date(T0 - 30 * DAY).toISOString() });
      world.calls.length = 0;
      await run(db.storage, world, account.id, ENV, T1);
      expect(deltaCalls(world).map(c => c.url.searchParams.has("$deltatoken"))).toEqual([true]);
      const weekly = await run(db.storage, world, account.id, ENV, T0 + 9 * DAY);
      expect(weekly.counts.deletions_applied + weekly.counts.deletions_held).toBe(0);
      expect(await stored(e)).toEqual(["P1", "P100", "P250", "P300"]);
    } finally { await db.close(); }
  });

  it("lists the recent days of another calendar with years of history hourly, and all of it once a day, which alone deletes", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      let team = [past(1), past(300), past(410)];
      const world = viewOf(() => team);
      world.delta = () => deltaOf([]);
      const account = await connect(db.storage, world);
      await setAccountConfig(e, account.id, { calendars: [TEAM], ...back(500) });
      const starts = () => world.calls.filter(c => c.url.pathname.endsWith("/calendarView")).map(c => (T0 - Date.parse(c.url.searchParams.get("startDateTime")!)) / DAY);
      await run(db.storage, world, account.id);
      expect(await stored(e)).toEqual(["P1", "P300", "P410"]);
      expect(starts()).toEqual([500]);

      // One is gone and one moved far back: the recent days cannot tell them apart, the day's whole listing can.
      const moved = past(1);
      Object.assign(moved, { changeKey: "ck-2", start: past(405).start, end: past(405).end });
      team = [moved, past(410), past(2)];
      world.calls.length = 0;
      await run(db.storage, world, account.id, ENV, T0 + 2 * 3_600_000);
      expect(starts()).toEqual([90 - 2 / 24]);
      expect(await stored(e)).toEqual(["P1", "P2", "P300", "P410"]);
      world.calls.length = 0;
      await run(db.storage, world, account.id, ENV, T0 + DAY);
      expect(starts()).toEqual([500]);
      expect(await stored(e)).toEqual(["P1", "P2", "P410"]);

      // A longer history chosen between two whole listings is read at once.
      world.calls.length = 0;
      await setAccountConfig(e, account.id, back(700));
      await run(db.storage, world, account.id, ENV, T0 + DAY + 60_000);
      expect(starts()).toEqual([700]);
    } finally { await db.close(); }
  });

  it("a window past one view's range is listed in parts, resumes between them, and only its end reconciles", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      let events = [past(2900), past(2000), past(1500), past(1)];
      const world = viewOf(() => events);
      const account = await connect(db.storage, world);
      await run(db.storage, world, account.id);
      await setAccountConfig(e, account.id, back(3000));
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2" };
      world.calls.length = 0;
      // Everything new was read; only the older events wait.
      expect(await run(db.storage, world, account.id, env, T1)).toMatchObject({ status: "success", stop_reason: "backfill_deferred" });
      expect(await stored(e)).toEqual(["P1", "P2000", "P2900"]);
      expect(await cursor(e, account.id)).toMatchObject({ mode: "full", link: null, part: new Date(T1 + (90 - 1825) * DAY).toISOString() });
      expect(await listedBack(e, account.id)).toBe(T0 - 90 * DAY);
      await run(db.storage, world, account.id, env, T1 + 3_600_000);
      expect(await stored(e)).toEqual(["P1", "P1500", "P2000", "P2900"]);
      expect(world.calls.filter(c => c.url.pathname === "/v1.0/me/calendarView")).toHaveLength(1);
      expect(await listedBack(e, account.id)).toBe(T0 - 3000 * DAY);
      expect((await cursor(e, account.id))!.part).toBeUndefined();

      events = events.filter(ev => ev.subject !== "P2000");
      const weekly = await run(db.storage, world, account.id, ENV, T0 + 9 * DAY);
      expect(weekly.counts.deletions_applied).toBe(1);
      expect(await stored(e)).toEqual(["P1", "P1500", "P2900"]);
    } finally { await db.close(); }
  });

  // Value: protects=a meeting booked while years of history load is there by the next run, also once the day's
  // history allowance is used up; fails_when=the changes wait for the relisting to end. why_new=no test changed the
  // calendar between two runs of one relisting.
  it("reads new changes first in every run of a relisting that takes several", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = viewOf(() => [past(2900), past(2000), past(1500), past(1)]);
      const listing = world.delta;
      let changed: unknown[] = [];
      world.delta = (c, q, prefer) => (q.has("$deltatoken") ? deltaOf(changed) : listing(c, q, prefer));
      const account = await connect(db.storage, world);
      await run(db.storage, world, account.id);
      await setAccountConfig(e, account.id, back(3000));
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "2" };
      await run(db.storage, world, account.id, env, T1);
      expect(await stored(e)).toEqual(["P1", "P2000", "P2900"]);
      changed = [past(3)];
      await run(db.storage, world, account.id, env, T1 + 3_600_000);
      expect(await stored(e)).toEqual(["P1", "P2000", "P2900", "P3"]);
      changed = [];
      await run(db.storage, world, account.id, ENV, T1 + 2 * 3_600_000);
      expect(await stored(e)).toEqual(["P1", "P1500", "P2000", "P2900", "P3"]);
      expect(await cursor(e, account.id)).toMatchObject({ mode: "delta", atRest: true });
      expect(await listedBack(e, account.id)).toBe(T0 - 3000 * DAY);
    } finally { await db.close(); }
  });

  // Value: protects=a meeting booked while the first listing of either kind of calendar takes several runs is stored by
  // the next run, with the day's history allowance used up, and both listings still end whole; fails_when=the new event
  // waits for the listing's end, or a refused filter or a cursor without a place for the changes stops the listing.
  // why_new=the test above has a delta link to follow.
  it("reads new events first in every run of a first listing that takes several, on every calendar", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = viewOf(() => []);
      // Each calendar lists two events, one a page.
      const listing = (id: string, days: number[]) => (q: URLSearchParams) => {
        const at = Number(q.get("$skiptoken") ?? 0);
        const value = days.slice(at, at + 1).map(past);
        const path = id === "primary" ? "/v1.0/me/calendarView/delta" : `/v1.0/me/calendars/${encodeURIComponent(id)}/calendarView`;
        if (at + 1 < days.length) return { status: 200, body: { value, "@odata.nextLink": `https://graph.microsoft.com${path}?$skiptoken=${at + 1}` } };
        return id === "primary" ? deltaOf(value) : { status: 200, body: { value } };
      };
      const own = listing("primary", [10, 11, 12]);
      const team = listing(TEAM, [20, 21, 22]);
      world.delta = (_c, q) => own(q);
      world.view = (_c, q) => team(q);
      let changed: Record<string, unknown[]> = {};
      let refused = false;
      const asked: string[] = [];
      world.modified = (c, q) => {
        if (c === "primary") asked.push(q.get("$filter")!);
        return refused ? { status: 400, body: { error: { code: "ErrorInvalidUrlQueryFilter" } } } : { status: 200, body: { value: changed[c] ?? [] } };
      };
      const account = await connect(db.storage, world);
      await setAccountConfig(e, account.id, { calendars: [TEAM] });
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY: "2" };
      await run(db.storage, world, account.id, env);
      expect(await stored(e)).toEqual(["P10", "P20"]);
      changed = { primary: [past(-1), past(-200)], [TEAM]: [past(-2)] };
      await run(db.storage, world, account.id, env, T0 + 3_600_000);
      // One further ahead than a calendar is read stays out, as it does in a listing.
      expect(await stored(e)).toEqual(["P-1", "P-2", "P10", "P20"]);
      expect(Date.parse(asked[0]!.replace("lastModifiedDateTime ge ", ""))).toBeLessThanOrEqual(T0);
      // A round begun before the changes were kept.
      for (const calendar of ["primary", TEAM]) {
        const st = JSON.parse((await readCursor(e, account.id, outlookCalendarStream(calendar)))!);
        delete st.changes;
        await writeCursor(e, account.id, outlookCalendarStream(calendar), JSON.stringify(st));
      }
      changed = { primary: [past(-3)], [TEAM]: [past(-4)] };
      await run(db.storage, world, account.id, env, T0 + 2 * 3_600_000);
      expect(await stored(e)).toEqual(["P-1", "P-2", "P-3", "P-4", "P10", "P20"]);
      refused = true;
      for (let i = 1; i < 3; i++) await run(db.storage, world, account.id, env, T0 + i * DAY);
      expect(await stored(e)).toEqual(["P-1", "P-2", "P-3", "P-4", "P10", "P11", "P12", "P20", "P21", "P22"]);
      expect(await cursor(e, account.id)).toMatchObject({ mode: "delta", atRest: true });
      const rest = (await cursor(e, account.id, TEAM))!;
      expect(rest).toMatchObject({ link: null, atRest: false });
      expect([await cursor(e, account.id), rest].every(st => st!.listedAt !== null && !("changes" in st!))).toBe(true);
    } finally { await db.close(); }
  });

  it("an event that age deleted comes back once the keep time is longer", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = viewOf(() => [past(-20), past(20)]);
      const account = await connect(db.storage, world);
      await setAccountConfig(e, account.id, { retention_days: 30 });
      await run(db.storage, world, account.id);
      expect(await stored(e)).toEqual(["P-20", "P20"]);
      await run(db.storage, world, account.id, ENV, T0 + 12 * DAY);
      await run(db.storage, world, account.id, ENV, T0 + 13 * DAY);
      expect(await stored(e)).toEqual(["P-20"]);
      await setAccountConfig(e, account.id, { retention_days: 365 });
      const result = await run(db.storage, world, account.id, ENV, T0 + 14 * DAY);
      expect(result.counts.deletions_applied).toBe(0);
      expect(await stored(e)).toEqual(["P-20", "P20"]);
    } finally { await db.close(); }
  });

  it("a cursor from before the listed start was kept relists nothing for an account that chose nothing", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = viewOf(() => [past(200)]);
      const account = await connect(db.storage, world);
      await writeCursor(e, account.id, outlookCalendarStream("primary"), JSON.stringify({
        v: 1, mode: "delta", timeMin: new Date(T0 - 500 * DAY).toISOString(), timeMax: new Date(T0 + 89 * DAY).toISOString(), link: DELTA_ONE, atRest: true, since: null, listedAt: new Date(T0 - DAY).toISOString(),
      }));
      await run(db.storage, world, account.id);
      await run(db.storage, world, account.id, ENV, T1);
      expect(deltaCalls(world).map(c => c.url.searchParams.get("$deltatoken"))).toEqual(["delta-one", "rest"]);
      expect(await stored(e)).toEqual([]);
    } finally { await db.close(); }
  });

  it("a selected calendar Graph no longer has is one failing item; the default calendar still syncs", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = firstSyncWorld();
      const account = await connect(db.storage, world);
      await setAccountConfig(e, account.id, { calendars: [TEAM] });
      const inner = world.delta;
      world.delta = inner;
      world.view = () => ({ status: 404, body: GRAPH_FIXTURES.errorItemNotFound! });
      const result = await run(db.storage, world, account.id);
      expect(result.counts.items_failed).toBe(1);
      expect(world.calls.some(c => c.url.pathname === `/v1.0/me/calendars/${encodeURIComponent(TEAM)}/calendarView`)).toBe(true);
      expect(await live(e, E1)).toBe(1);
      expect(await cursor(e, account.id)).toMatchObject({ link: DELTA_ONE });
    } finally { await db.close(); }
  });

  it("a refused refresh parks the account for a reconnect and leaves its cursor where it was", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const world = firstSyncWorld();
      const account = await connect(db.storage, world);
      expect((await run(db.storage, world, account.id)).status).toBe("success");
      const before = await readCursor(e, account.id, outlookCalendarStream("primary"));
      // The access token is past its hour and Microsoft refuses the refresh token.
      world.refuseRefresh = true;
      const result = await run(db.storage, world, account.id, ENV, T0 + 2 * 3_600_000);
      expect(result.stop_reason).toBe("needs_reconnect");
      expect((await getAccount(e, account.id))!.status).toBe("needs_reconnect");
      expect(await readCursor(e, account.id, outlookCalendarStream("primary"))).toBe(before);
    } finally { await db.close(); }
  });
});

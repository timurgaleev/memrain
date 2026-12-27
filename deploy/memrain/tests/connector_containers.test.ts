/**
 * Leaving a container out of what an account reads, the same for every
 * service: a Slack channel, a Teams chat, a Google or Outlook calendar, a
 * SharePoint site, a GitHub repository, a shared drive. Each case connects an
 * account of two containers against a small recorded provider, syncs it with
 * the real engine, and leaves one out through the owner's routes: its pages
 * are kept, or removed by the count the preview showed; a removal that was
 * interrupted goes on; taken back, the pages come back without a second copy
 * and reading goes on; and what a run had fetched when the container was left
 * out is never written. Both engines. No request leaves the process.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { connectedAccount, TEST_OWNER, type TestService } from "./helpers/connected-account.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { fineToken, githubFetch } from "./helpers/github-fake.ts";
import { SLACK_BOT_TOKEN, slackFetch, slackTs } from "./helpers/slack-fake.ts";
import { addFact, listFacts } from "../src/core/facts.ts";
import { deletePage } from "../src/core/pages.ts";
import { createAccount, setAccountConfig } from "../src/core/connectors/accounts.ts";
import { applyRemovals, leaveContainersOut, previewContainers, restoreTakenBack } from "../src/core/connectors/containers.ts";
import { DELETE_APPLYING, LEFT_OUT_KEPT, markScopeHeld, readCursor, recordItemFailure, recordItemSettled, RETENTION_KEPT, writeCursor } from "../src/core/connectors/sync-store.ts";
import { olderStream } from "../src/core/connectors/older.ts";
import { TEAMS_CHAT_STREAM } from "../src/core/connectors/microsoft/teams-chat.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import { connectorFactsSeenSince, inScopeSql } from "../src/core/cycle/connector-facts.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";

setDefaultTimeout(120_000);

type Json = Record<string, unknown>;
const OWNER = TEST_OWNER;
const DAY = 86_400_000;
const NOW = Date.now();
const ago = (days: number, hour = 9) => new Date(Math.floor(NOW / DAY) * DAY - days * DAY + hour * 3_600_000).toISOString();
const TOKEN = ["acc", "ess-containers"].join("");

interface Service extends TestService {
  readsB: NonNullable<TestService["readsB"]>;
  itemsB: NonNullable<TestService["itemsB"]>;
  name: string;
  route: string;
  kind: string;
  /** Container B, as `containers/*` names it. */
  b: string;
  without: Json;
  with: Json;
}

const oauth = { access_token: TOKEN, refresh_token: ["ref", "resh-containers"].join("") };
const microsoft = (scopes: string[]) => ({ provider: "microsoft", scopes: [...scopes, "User.Read", "offline_access"], secret: oauth });
const notFound = () => Response.json({ error: { code: "itemNotFound" } }, { status: 404 });

const CHAT = (x: string) => `19:chat-${x}@thread.v2`;
const TEAM_CAL = "team0abc123@group.calendar.google.com";
const OUTLOOK_CAL = "AAMkCalTeam0001=";
const LIB = (x: string) => `b!library${x}00001`;
const SITE = (x: string) => `contoso.sharepoint.com,${x.repeat(8)}-1111-4111-8111-aaaaaaaaaaa1,22222222-2222-4222-8222-bbbbbbbbbbb2`;
const DRIVE = (x: string) => `0A${x}Drive1234567890Uk9PVA`;
const DOC = "application/vnd.google-apps.document";

const teams: FetchFn = async (raw) => {
  const url = new URL(raw);
  if (url.pathname === "/v1.0/me/chats") {
    return Response.json({ value: ["a", "b"].map((x) => ({ id: CHAT(x), chatType: "group", topic: `Topic ${x}`, createdDateTime: ago(30), lastMessagePreview: { createdDateTime: ago(1) } })) });
  }
  const id = ["a", "b"].find((x) => url.pathname === `/v1.0/chats/${encodeURIComponent(CHAT(x))}/messages`);
  if (id === undefined) return notFound();
  return Response.json({ value: [1, 2].map((d) => ({
    id: `m${d}`, messageType: "message", createdDateTime: ago(d), lastModifiedDateTime: ago(d), deletedDateTime: null, replyToId: null,
    from: { user: { id: "user-ada", displayName: "Ada" }, application: null }, body: { contentType: "text", content: `Chat ${id} day ${d}` },
  })) });
};

const google: FetchFn = async (raw) => {
  const url = new URL(raw);
  if (url.pathname === "/calendar/v3/users/me/calendarList") {
    return Response.json({ items: [{ id: OWNER, summary: OWNER, accessRole: "owner", primary: true }, { id: TEAM_CAL, summary: "Team", accessRole: "reader" }] });
  }
  const cal = /^\/calendar\/v3\/calendars\/([^/]+)\/events$/.exec(url.pathname)?.[1];
  if (cal === undefined) return Response.json({ error: { code: 404 } }, { status: 404 });
  if (url.searchParams.has("syncToken")) return Response.json({ items: [], nextSyncToken: "t2" });
  const x = decodeURIComponent(cal) === TEAM_CAL ? "b" : "a";
  return Response.json({
    nextSyncToken: "t1",
    items: [1, 2].map((d) => ({
      id: `ev${x}${d}`, status: "confirmed", updated: ago(3), summary: `Event ${x}${d}`, iCalUID: `ev${x}${d}@google.com`,
      organizer: { email: OWNER }, start: { dateTime: ago(d) }, end: { dateTime: ago(d, 10) }, eventType: "default",
    })),
  });
};

const outlook: FetchFn = async (raw) => {
  const url = new URL(raw);
  if (url.pathname === "/v1.0/me/calendars") {
    return Response.json({ value: [
      { id: OUTLOOK_CAL, name: "Team", isDefaultCalendar: false, canEdit: false, owner: { address: OWNER } },
      { id: "AAMkCalDefault01=", name: "Calendar", isDefaultCalendar: true, canEdit: true, owner: { address: OWNER } },
    ] });
  }
  const events = (x: string) => [1, 2].map((d) => ({
    id: `ev${x}${d}`, iCalUId: `ical-${x}${d}`, subject: `Event ${x}${d}`, type: "singleInstance", isCancelled: false, lastModifiedDateTime: ago(3),
    start: { dateTime: ago(d).slice(0, 19), timeZone: "UTC" }, end: { dateTime: ago(d, 10).slice(0, 19), timeZone: "UTC" },
    organizer: { emailAddress: { name: "Owner", address: OWNER } }, attendees: [],
  }));
  if (url.pathname === "/v1.0/me/calendarView/delta") {
    const first = !url.searchParams.has("$deltatoken");
    return Response.json({ value: first ? events("a") : [], "@odata.deltaLink": "https://graph.microsoft.com/v1.0/me/calendarView/delta?$deltatoken=t1" });
  }
  if (/^\/v1\.0\/me\/calendars\/[^/]+\/calendarView$/.test(url.pathname)) return Response.json({ value: events("b") });
  return notFound();
};

const sharepoint: FetchFn = async (raw) => {
  const url = new URL(raw);
  if (url.pathname === "/v1.0/sites") return Response.json({ value: ["a", "b"].map((x) => ({ id: SITE(x), displayName: `Site ${x}`, webUrl: `https://contoso.sharepoint.com/sites/${x}` })) });
  for (const x of ["a", "b"]) {
    if (url.pathname === `/v1.0/sites/${SITE(x)}/drives`) return Response.json({ value: [{ id: LIB(x), name: "Documents", driveType: "documentLibrary" }] });
    if (url.pathname === `/v1.0/drives/${LIB(x)}/root/delta`) {
      const value = url.searchParams.has("token") ? [] : [1, 2].map((n) => ({
        id: `F${x.toUpperCase()}${n}`, name: `file-${x}${n}.txt`, size: 20, createdDateTime: ago(9), lastModifiedDateTime: ago(3),
        file: { mimeType: "text/plain", hashes: { quickXorHash: `h${x}${n}` } }, parentReference: { driveId: LIB(x), id: "ROOT" },
      }));
      return Response.json({ value, "@odata.deltaLink": `https://graph.microsoft.com/v1.0/drives/${LIB(x)}/root/delta?token=t1` });
    }
    if (url.pathname.startsWith(`/v1.0/drives/${LIB(x)}/items/`) && url.pathname.endsWith("/content")) {
      return new Response(null, { status: 302, headers: { location: `https://contoso.sharepoint.com/download?of=${x}` } });
    }
  }
  if (url.hostname === "contoso.sharepoint.com") return new Response(`Text of site ${url.searchParams.get("of")}`);
  return notFound();
};

const sharedDrives: FetchFn = async (raw) => {
  const url = new URL(raw);
  const p = url.pathname;
  if (p === "/drive/v3/drives") return Response.json({ drives: ["a", "b"].map((x) => ({ id: DRIVE(x), name: `Drive ${x}` })) });
  if (p === "/drive/v3/changes/startPageToken") return Response.json({ startPageToken: "tok-1" });
  if (p === "/drive/v3/changes") return Response.json({ changes: [], newStartPageToken: "tok-2" });
  if (p === "/drive/v3/files") {
    return Response.json({ files: ["a", "b"].flatMap((x) => [1, 2].map((n) => ({ id: `doc-${x}${n}`, name: `Doc ${x}${n}`, mimeType: DOC, modifiedTime: ago(3), driveId: DRIVE(x) }))) });
  }
  const doc = /^\/drive\/v3\/files\/(doc-[ab]\d)\/export$/.exec(p)?.[1];
  return doc === undefined ? Response.json({ error: { code: 404 } }, { status: 404 }) : new Response(`Body of ${doc}`);
};

const slackWorld = () => slackFetch({
  channels: { C0AAAAAAA1: { name: "general" }, C0BBBBBBB1: { name: "plans" } },
  messages: Object.fromEntries(["C0AAAAAAA1", "C0BBBBBBB1"].map((c) => [c, [1, 2].map((d) => ({ ts: slackTs(ago(d)), user: "U0ADA00001", text: `In ${c} day ${d}` }))])),
  users: { U0ADA00001: { name: "ada", real_name: "Ada" } }, calls: [],
});

const GH = fineToken("owner");
const issue = (n: number) => ({ number: n, title: `Issue ${n}`, updated_at: ago(n) });

const SERVICES: Service[] = [
  {
    name: "a Slack channel", provider: "slack", services: ["slack"], source: { id: "src", kind: "chat", pathPrefix: "chat/" }, scopes: ["channels:history", "channels:read", "users:read"],
    secret: { access_token: SLACK_BOT_TOKEN, token_type: "bot" }, config: { pasted_token: true, channels: ["C0AAAAAAA1", "C0BBBBBBB1"] }, fetch: slackWorld,
    readsB: (url, init) => url.pathname === "/api/conversations.history" && `${url.search}${String(init.body)}`.includes("C0BBBBBBB1"),
    route: "channels", kind: "slack", b: "C0BBBBBBB1", without: { channels: ["C0AAAAAAA1"] }, with: { channels: ["C0AAAAAAA1", "C0BBBBBBB1"] },
    itemsB: (id) => id.startsWith("C0BBBBBBB1:"),
  },
  {
    name: "a Teams chat", ...microsoft(["Chat.Read"]), services: ["teams_chat"], source: { id: "src", kind: "chat", pathPrefix: "chat/" }, config: {}, fetch: () => teams,
    readsB: (url) => url.pathname === `/v1.0/chats/${encodeURIComponent(CHAT("b"))}/messages`,
    route: "teams-chats", kind: "teams_chat", b: CHAT("b"), without: { exclude: [CHAT("b")] }, with: { exclude: [] }, itemsB: (id) => id.startsWith(CHAT("b")),
  },
  {
    name: "a Google calendar", provider: "google", services: ["calendar"], source: { id: "src", kind: "calendar", pathPrefix: "calendar/" },
    scopes: ["https://www.googleapis.com/auth/calendar.readonly"], secret: oauth, config: { calendars: [TEAM_CAL] }, fetch: () => google,
    readsB: (url) => url.pathname === `/calendar/v3/calendars/${encodeURIComponent(TEAM_CAL)}/events`,
    route: "calendars", kind: "calendar", b: TEAM_CAL, without: { calendars: [] }, with: { calendars: [TEAM_CAL] }, itemsB: (id) => /:evb\d/.test(id),
  },
  {
    name: "an Outlook calendar", ...microsoft(["Calendars.Read"]), services: ["outlook_calendar"], source: { id: "src", kind: "calendar", pathPrefix: "calendar/" },
    config: { calendars: [OUTLOOK_CAL] }, fetch: () => outlook, readsB: (url) => /^\/v1\.0\/me\/calendars\/[^/]+\/calendarView$/.test(url.pathname),
    route: "calendars", kind: "calendar", b: OUTLOOK_CAL, without: { calendars: [] }, with: { calendars: [OUTLOOK_CAL] }, itemsB: (id) => /:evb\d/.test(id),
  },
  {
    name: "a SharePoint site", ...microsoft(["Sites.Read.All"]), services: ["sharepoint"], source: { id: "src", kind: "drive", pathPrefix: "files/" },
    config: { sharepoint_sites: [SITE("a"), SITE("b")] }, fetch: () => sharepoint, readsB: (url) => url.hostname === "contoso.sharepoint.com" && url.searchParams.get("of") === "b",
    route: "sharepoint-sites", kind: "sharepoint_site", b: SITE("b"), without: { sites: [SITE("a")] }, with: { sites: [SITE("a"), SITE("b")] },
    itemsB: (id) => id.startsWith(`sharepoint:${LIB("b")}:`),
  },
  {
    name: "a GitHub repository", provider: "github", services: ["github"], source: { id: "src", kind: "github", pathPrefix: "github/" }, scopes: [], secret: { access_token: GH },
    config: { repos: ["acme/Aa", "acme/Bb"] }, fetch: () => githubFetch({ calls: [], tokens: { [GH]: { login: "owner-gh", repos: { "acme/Aa": [issue(1), issue(2)], "acme/Bb": [issue(1), issue(2)] } } } }),
    readsB: (url) => url.pathname.toLowerCase() === "/repos/acme/bb/issues",
    route: "repos", kind: "github_repo", b: "acme/Bb", without: { repos: ["acme/Aa"] }, with: { repos: ["acme/Aa", "acme/Bb"] }, itemsB: (id) => id.startsWith("acme/bb#"),
  },
  {
    name: "a shared drive", provider: "google", services: ["drive"], source: { id: "src", kind: "drive", pathPrefix: "files/" },
    // No list saved: every shared drive is read.
    scopes: ["https://www.googleapis.com/auth/drive.readonly"], secret: oauth, config: {}, fetch: () => sharedDrives, readsB: (url) => url.pathname.startsWith("/drive/v3/files/doc-b"),
    route: "shared-drives", kind: "shared_drive", b: DRIVE("b"), without: { drives: [DRIVE("a")] }, with: { drives: null }, itemsB: (id) => id.startsWith("gdrive:doc-b"),
  },
];

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`leaving a container out (${name})`, () => {
  for (const svc of SERVICES) {
    // Value: protects=for every service, the person removes exactly the pages she was shown and gets them back whole;
    // fails_when=a stale count deletes, a page of the other container goes, a page left out is read or deleted again by a
    // sync, taking it back writes a second copy or none, or it forgets that she kept an old page past its window; seam=none
    it(`removes the pages of ${svc.name} by the count shown, and brings them back`, async () => {
      const db = await open();
      try {
        const t = await connectedAccount(db.storage, svc);
        expect(await t.sync()).toMatchObject({ status: "success" });
        const all = await t.live();
        expect(all).toHaveLength(4);
        expect(await t.items()).toHaveLength(2);
        const aged = (await t.items())[0]!.external_id;
        await t.e.query(`UPDATE connector_items SET held_reason = '${RETENTION_KEPT}' WHERE external_id = $1`, [aged]);

        const named = { kind: svc.kind, ids: [svc.b] };
        expect((await t.post("containers/preview", named)).body).toEqual({ pages: 2, removing: 0 });
        expect(await t.post("containers/remove", { ...named, count: 2 })).toMatchObject({ status: 409, body: { error: "still_read" } });
        const config = (await t.row()).config;
        expect(await t.post(svc.route, { ...svc.without, pages: "remove" })).toMatchObject({ status: 400 });
        expect(await t.post(svc.route, { ...svc.without, pages: "remove", count: 3 })).toMatchObject({ status: 409, body: { error: "stale_preview", pages: 2 } });
        expect((await t.row()).config).toEqual(config);
        expect(await t.live()).toEqual(all);

        expect(await t.post(svc.route, { ...svc.without, pages: "remove", count: 2 })).toMatchObject({ status: 200, body: { ok: true, removed: 2, remaining: 0 } });
        const gone = (await t.items()).map((r) => r.slug);
        const rest = all.filter((s) => !gone.includes(s));
        expect(rest).toHaveLength(2);
        expect(await t.live()).toEqual(rest);
        await t.sync();
        expect(await t.live()).toEqual(rest);
        expect((await t.post("containers/preview", named)).body).toEqual({ pages: 0, removing: 0 });

        const back = await t.post(svc.route, svc.with);
        expect(back).toMatchObject({ status: 200, body: { ok: true } });
        expect(back.body.removed).toBeUndefined();
        await t.sync();
        expect(await t.live()).toEqual(all);
        expect(await t.items()).toEqual((await t.items()).map((r) => ({ ...r, there: true, page: true, last_error: null })));
        expect(await t.items()).toHaveLength(2);
        expect((await t.e.query(`SELECT external_id, held_reason FROM connector_items WHERE held_reason IS NOT NULL`)).rows).toEqual([{ external_id: aged, held_reason: RETENTION_KEPT }]);
      } finally { await db.close(); }
    });

    // Value: protects=pages the person chose to keep stay, also through a full listing a week later, and can still be
    // removed afterwards; fails_when=keeping is not the default, a relist takes them for deleted, or a later removal
    // finds nothing; seam=none
    it(`keeps the pages of ${svc.name} when asked nothing, and removes them later`, async () => {
      const db = await open();
      try {
        const t = await connectedAccount(db.storage, svc);
        await t.sync();
        const all = await t.live();
        expect(await t.post(svc.route, svc.without)).toMatchObject({ status: 200, body: { ok: true } });
        t.requests.length = 0;
        await t.sync(Date.now() + 8 * DAY);
        await t.sync(Date.now() + 8 * DAY);
        expect(await t.live()).toEqual(all);
        expect((await t.items()).map((r) => [r.there, r.page])).toEqual([[true, true], [true, true]]);

        const named = { kind: svc.kind, ids: [svc.b] };
        expect((await t.post("containers/preview", named)).body).toEqual({ pages: 2, removing: 0 });
        expect(await t.post("containers/remove", { ...named, count: 2 })).toMatchObject({ status: 200, body: { ok: true, removed: 2, remaining: 0 } });
        expect(await t.live()).toHaveLength(2);
      } finally { await db.close(); }
    });

    // Value: protects=what a person leaves out is not read for facts, though its pages are kept, for every service;
    // fails_when=the facts phase misses the mark, or a later sync takes it off; seam=the scope rule alone, as calendar
    // and GitHub pages are not of a type read for facts
    it(`reads no kept page of ${svc.name} for facts`, async () => {
      const db = await open();
      try {
        const t = await connectedAccount(db.storage, svc);
        await t.sync();
        const forFacts = async () => (await t.e.query<{ slug: string }>(
          `SELECT p.slug FROM pages p WHERE p.source_id = 'src' AND ${inScopeSql("$2")} ORDER BY p.slug`, [t.id, await connectorFactsSeenSince(t.e, t.id)])).rows.map((r) => r.slug);
        const left = (await t.items()).map((r) => r.slug);
        let transcripts: string[] = [];
        if (svc.kind === "calendar" && svc.provider === "microsoft") {
          // One Teams transcript for a meeting of each calendar; connecting keeps transcripts on an account of their own.
          await t.e.query(`UPDATE connector_accounts SET services = services || '{teams_transcripts}' WHERE id = $1`, [t.id]);
          const other = (await t.live()).find((s) => !left.includes(s))!;
          transcripts = ["calendar/transcript-a", "calendar/transcript-b"];
          for (const [i, event] of [other, left[0]!].entries()) {
            await t.e.query(`INSERT INTO pages (slug, type, title, markdown_body, content_hash, source_id, compiled_truth)
              SELECT $1, 'connector-meeting', 'Transcript', 'Said.', $1, source_id, compiled_truth || jsonb_build_object('calendar_event', slug) FROM pages WHERE slug = $2`, [transcripts[i], event]);
            await t.e.query(`INSERT INTO connector_items (account_id, external_id, page_slug) VALUES ($1, 'transcript:' || $2, $2)`, [t.id, transcripts[i]]);
          }
          left.push(transcripts[1]!);
        }
        const all = await t.live();
        expect(all).toHaveLength(4 + transcripts.length);
        expect(await forFacts()).toEqual(all);
        expect(await t.post(svc.route, svc.without)).toMatchObject({ status: 200, body: { ok: true } });
        const rest = all.filter((s) => !left.includes(s));
        expect(await forFacts()).toEqual(rest);
        // Without the service nothing asks this fake for transcripts.
        await t.e.query(`UPDATE connector_accounts SET services = array_remove(services, 'teams_transcripts') WHERE id = $1`, [t.id]);
        await t.sync(Date.now() + 8 * DAY);
        expect(await t.live()).toEqual(all);
        expect((await forFacts()).filter((s) => left.includes(s))).toEqual([]);
        if (svc.kind === "shared_drive") {
          // Left out before kept pages were marked: the account's list of drives says it.
          await t.e.query(`UPDATE connector_items SET last_error = NULL WHERE last_error = '${LEFT_OUT_KEPT}'`);
          expect((await forFacts()).filter((s) => left.includes(s))).toEqual([]);
        }
      } finally { await db.close(); }
    });

    // Value: protects=risk "left out while a run holds what it fetched": leaving out stops the reading at once;
    // fails_when=the run goes on and stores a page of the container after the person left it out; seam=none
    it(`writes nothing of ${svc.name} left out while a run holds what it fetched`, async () => {
      const db = await open();
      try {
        const t = await connectedAccount(db.storage, svc);
        let saved = 0;
        t.hook.before = async () => { saved = (await t.post(svc.route, svc.without)).status; };
        await t.sync();
        expect(saved).toBe(200);
        expect(await t.items()).toEqual([]);
        await t.sync();
        expect(await t.items()).toEqual([]);
        expect(await t.live()).toHaveLength(2);
      } finally { await db.close(); }
    });
  }

  const github = SERVICES.find((s) => s.kind === "github_repo")!;

  // Value: protects=a removal that stopped half way is finished by asking again, or by the next sync, and taking the
  // container back in between stops it; fails_when=an interrupted removal leaves live pages for good, or deletes one of
  // a container already taken back; seam=none
  it("goes on with a removal that was interrupted", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, github);
      await t.sync();
      const match = { prefixes: ["acme/bb#"], ids: [] };
      const interrupt = async () => {
        await setAccountConfig(t.e, t.id, { repos: ["acme/Aa"] });
        const r = await t.e.transaction(async (tx) => leaveContainersOut(tx, await t.row(), match, new Date(), { count: (await previewContainers(tx, await t.row(), match)).pages }));
        // One is claimed and the process ends there; the other was never reached.
        await t.e.query(`UPDATE connector_items SET held_reason = '${DELETE_APPLYING}' WHERE external_id = $1`, [r!.removing[0]]);
        return r!.removing;
      };
      const removing = await interrupt();
      expect(removing).toHaveLength(2);
      expect(await applyRemovals(db.storage, await t.row(), removing, 0)).toEqual({ removed: 0, remaining: 2 });
      expect(await t.live()).toHaveLength(4);
      expect((await t.post("containers/preview", { kind: "github_repo", ids: ["acme/bb"] })).body).toEqual({ pages: 0, removing: 2 });
      expect((await t.post("containers/remove", { kind: "github_repo", ids: ["acme/bb"], count: 0 })).body).toEqual({ ok: true, removed: 2, remaining: 0 });
      expect(await t.live()).toHaveLength(2);

      await t.post("repos", github.with);
      await t.sync();
      expect(await t.live()).toHaveLength(4);
      await interrupt();
      await t.sync();
      expect(await t.live()).toHaveLength(2);

      await t.post("repos", github.with);
      await t.sync();
      const again = await interrupt();
      await t.post("repos", github.with);
      expect(await applyRemovals(db.storage, await t.row(), again, Date.now() + 5000)).toEqual({ removed: 0, remaining: 0 });
      await t.sync();
      expect(await t.live()).toHaveLength(4);
    } finally { await db.close(); }
  });

  // Value: protects=an old page the person kept past its window, when the first tries to read it again after the take-back
  // fail; fails_when=the failure or the rewrite after it clears `retention_kept`, and a sweep deletes the page for good;
  // seam=the item's outcomes are recorded directly
  it("remembers a page kept past its window through a failed relisting", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, github);
      await t.sync();
      const [one] = await t.items();
      const item = { accountId: t.id, externalId: one!.external_id, now: new Date() };
      const hold = async () => (await t.e.query<{ held_reason: string | null }>(`SELECT held_reason FROM connector_items WHERE external_id = $1`, [one!.external_id])).rows[0]!.held_reason;
      const settled = (version: string) => recordItemSettled(t.e, { ...item, version, pageSlug: one!.slug, dedupeKey: null, contentHash: "h" });
      await t.e.query(`UPDATE connector_items SET held_reason = '${RETENTION_KEPT}', external_version = NULL WHERE external_id = $1`, [one!.external_id]);
      await recordItemFailure(t.e, { ...item, version: "v1", code: "fetch_failed", message: "once" });
      expect(await hold()).toBe(RETENTION_KEPT);
      await settled("v1");
      await settled("v1");
      expect(await hold()).toBe(RETENTION_KEPT);
      // A change of its own starts its window again.
      await settled("v2");
      expect(await hold()).toBeNull();
    } finally { await db.close(); }
  });

  // Value: protects=what the person removes a second time stays removed, though a run was about to bring it back;
  // fails_when=the run asks whether it may go on before the restore and not in its transaction, so the page returns after
  // the account said it is gone; seam=`holds`, where the choice lands between the check and the restore
  it("brings no page back that is removed again while a run restores it", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, github);
      await t.sync();
      await t.post("repos", { ...github.without, pages: "remove", count: 2 });
      const gone = await t.live();
      expect(gone).toHaveLength(2);
      const restore = (meanwhile: () => Promise<unknown>) => {
        let landed: Promise<unknown> | null = null;
        return restoreTakenBack(db.storage, { id: t.id, sourceId: "src", provider: "github" }, {
          holds: async () => { await (landed ??= meanwhile()); return true; }, writtenBy: "connector-github",
        });
      };
      await t.post("repos", github.with);
      let saved = 0;
      await restore(async () => { saved = (await t.post("repos", { ...github.without, pages: "remove", count: 0 })).status; });
      expect(saved).toBe(200);
      expect(await t.live()).toEqual(gone);
      await t.sync();
      expect(await t.live()).toEqual(gone);

      // Its sync switched off meanwhile: the pages wait for the next run.
      await t.post("repos", github.with);
      await restore(() => t.e.query(`UPDATE connector_accounts SET enabled = FALSE WHERE id = $1`, [t.id]));
      expect(await t.live()).toEqual(gone);
      await t.e.query(`UPDATE connector_accounts SET enabled = TRUE WHERE id = $1`, [t.id]);
      await t.sync();
      expect(await t.live()).toHaveLength(4);
    } finally { await db.close(); }
  });

  // Value: protects=a file moved from a drive left out into one still read is read like any other: a failure is tried
  // again, and its deletion takes the page; fails_when=the old mark outlives the move, so the failure is not recorded and
  // the file stays as it was for good; seam=none
  it("tries a file again that failed after it moved out of a left-out drive", async () => {
    const db = await open();
    try {
      const svc = SERVICES.find((s) => s.kind === "shared_drive")!;
      const changed = { id: "doc-b1", name: "Doc b1", mimeType: DOC, modifiedTime: ago(0, 0), driveId: DRIVE("a"), parents: ["fold1"] };
      let step: "before" | "unreadable" | "readable" | "deleted" = "before";
      const tokens = { before: "tok-2", unreadable: "tok-3", readable: "tok-3", deleted: "tok-4" };
      const world: FetchFn = async (raw, init) => {
        const url = new URL(raw);
        if (url.pathname === "/drive/v3/changes" && step !== "before") {
          const fresh = url.searchParams.get("pageToken") !== tokens[step];
          const change = { changeType: "file", removed: false, fileId: "doc-b1", file: { ...changed, trashed: step === "deleted" } };
          return Response.json({ changes: fresh ? [change] : [], newStartPageToken: tokens[step] });
        }
        if (url.pathname === "/drive/v3/files/fold1") {
          return step === "unreadable" ? Response.json({ error: { code: 403, errors: [{ reason: "insufficientFilePermissions" }] } }, { status: 403 })
            : Response.json({ id: "fold1", mimeType: "application/vnd.google-apps.folder", parents: [] });
        }
        if (url.pathname === "/drive/v3/files/doc-b1") return Response.json(changed);
        if (step === "readable" && url.pathname === "/drive/v3/files/doc-b1/export") return new Response("Body after the move");
        return sharedDrives(raw, init);
      };
      const t = await connectedAccount(db.storage, { ...svc, config: { drive_excluded_folders: ["zzzfolder0001"] }, fetch: () => world });
      const item = async () => (await t.e.query<{ last_error: string | null; fail_count: number; body: string }>(
        `SELECT ci.last_error, ci.fail_count, p.markdown_body AS body FROM connector_items ci JOIN pages p ON p.slug = ci.page_slug WHERE ci.external_id = 'gdrive:doc-b1' AND p.deleted_at IS NULL`)).rows[0];
      await t.sync();
      await t.post(svc.route, svc.without);
      expect((await item())!.last_error).toBe(LEFT_OUT_KEPT);
      step = "unreadable";
      await t.sync();
      expect((await item())!.fail_count).toBe(1);
      expect((await item())!.last_error).not.toBe(LEFT_OUT_KEPT);
      step = "readable";
      await t.sync(Date.now() + DAY / 12);
      expect(await item()).toMatchObject({ last_error: null, fail_count: 0, body: expect.stringContaining("Body after the move") });
      step = "deleted";
      await t.sync(Date.now() + DAY / 6);
      expect(await item()).toBeUndefined();
    } finally { await db.close(); }
  });

  // Value: protects=a folder left out in a drive still read holds its files whatever they were marked before the move;
  // fails_when=the old mark stays beside the folder's hold, so a "keep" answer leaves the item out for good; seam=none
  it("ends the mark of a left-out container when a folder holds the item", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, github);
      await t.sync();
      await t.post("repos", github.without);
      const [one, two] = await t.items();
      expect(await markScopeHeld(t.e, t.id, [one!.external_id], new Date(), 7)).toBe(1);
      expect((await t.items()).map((i) => i.last_error)).toEqual([null, two!.last_error]);
      expect(two!.last_error).toBe(LEFT_OUT_KEPT);
    } finally { await db.close(); }
  });

  // Value: protects=the pages of another account whose name differs only in its case, which are called the same;
  // fails_when=a removal takes them, though deleting an account's data refuses for the same reason; seam=none
  it("removes nothing while another account shares the pages' name", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, github);
      await t.sync();
      await createAccount(t.e, { sourceId: "src", provider: "github", services: ["github"], principalRef: "admin:operator", accountLabel: "OWNER-GH" });
      expect(await t.post("repos", { ...github.without, pages: "remove", count: 2 })).toMatchObject({ status: 409, body: { error: "shared_owner" } });
      expect((await t.row()).config["repos"]).toEqual(github.config["repos"]);
      expect(await t.post("repos", github.without)).toMatchObject({ status: 200, body: { ok: true } });
      expect(await t.post("containers/remove", { kind: "github_repo", ids: ["acme/bb"], count: 2 })).toMatchObject({ status: 409, body: { error: "shared_owner" } });
      expect(await t.live()).toHaveLength(4);
    } finally { await db.close(); }
  });

  // Value: protects=only what comes from the container alone goes, what a folder change holds waits for its own confirm,
  // and a container whose pages are all purged is read anew; fails_when=a page another container also gave is removed or
  // counted, a held row loses its scope_revision, or purged pages never come back; seam=none
  it("leaves shared pages and folder holds alone, and reads a purged container again from its history", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, github);
      await t.sync();
      const [one, two] = await t.items();
      const other = (await t.e.query<{ external_id: string }>(`SELECT external_id FROM connector_items WHERE external_id LIKE 'acme/aa#%' ORDER BY 1 LIMIT 1`)).rows[0]!.external_id;
      const own = (await t.e.query<{ page_slug: string }>(`SELECT page_slug FROM connector_items WHERE external_id = $1`, [other])).rows[0]!.page_slug;
      await t.e.query(`UPDATE connector_items SET page_slug = $1 WHERE external_id = $2`, [one!.slug, other]);
      await t.e.query(`UPDATE connector_items SET held_reason = 'mass_delete', deleted_upstream_at = NOW(), scope_revision = 3 WHERE external_id = $1`, [two!.external_id]);
      expect((await t.post("containers/preview", { kind: "github_repo", ids: ["acme/bb"] })).body).toEqual({ pages: 0, removing: 0 });
      expect(await t.post("repos", { ...github.without, pages: "remove", count: 0 })).toMatchObject({ status: 200, body: { removed: 0 } });
      expect(await t.live()).toHaveLength(4);
      expect((await t.e.query(`SELECT held_reason, scope_revision, last_error FROM connector_items WHERE external_id = $1`, [two!.external_id])).rows)
        .toEqual([{ held_reason: "mass_delete", scope_revision: 3, last_error: null }]);

      // The other item points at its own page again, and both of the container's pages are gone for good.
      await t.e.query(`UPDATE connector_items SET page_slug = $1 WHERE external_id = $2`, [own, other]);
      await t.e.query(`UPDATE connector_items SET held_reason = NULL, scope_revision = NULL, last_error = 'left_out_removed' WHERE external_id = $1`, [two!.external_id]);
      for (const { slug } of [one!, two!]) await deletePage(db.storage, slug, "test");
      await t.e.query(`DELETE FROM pages WHERE slug = ANY($1::text[])`, [[one!.slug, two!.slug]]);
      await t.post("repos", github.with);
      await t.sync();
      expect((await t.items()).map((r) => [r.external_id, r.there, r.page])).toEqual([[one!.external_id, true, true], [two!.external_id, true, true]]);
    } finally { await db.close(); }
  });

  // Value: protects=an item a folder change once held, and settled since, belongs to its container like any other;
  // fails_when=its old scope_revision keeps it out of the count, the removal or the mark that keeps its page; seam=none
  it("counts and removes an item whose folder hold is over", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, github);
      await t.sync();
      const [one] = await t.items();
      await t.e.query(`UPDATE connector_items SET scope_revision = 3 WHERE external_id = $1`, [one!.external_id]);
      expect(await t.post("repos", { ...github.without, pages: "remove", count: 2 })).toMatchObject({ status: 200, body: { removed: 2, remaining: 0 } });
    } finally { await db.close(); }
  });

  // Value: protects=what the person chose outlives a late failure of the run it ended; fails_when=the failure clears the
  // mark or the confirmed deletion, so the page stays unseen by later previews; seam=none
  it("keeps the choice when a run it ended reports a failure afterwards", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, github);
      await t.sync();
      const [one, two] = await t.items();
      const fail = (externalId: string) => recordItemFailure(t.e, { accountId: t.id, externalId, version: "later", code: "enrich_failed", message: "late", now: new Date(), holdNow: true });
      const states = async () => (await t.e.query<{ last_error: string; held_reason: string | null }>(
        `SELECT last_error, held_reason FROM connector_items WHERE external_id LIKE 'acme/bb#%' ORDER BY external_id`)).rows;
      await t.e.transaction(async (tx) => leaveContainersOut(tx, await t.row(), { prefixes: [], ids: [one!.external_id] }, new Date(), { count: 1 }));
      await t.e.transaction(async (tx) => leaveContainersOut(tx, await t.row(), { prefixes: [], ids: [two!.external_id] }, new Date()));
      const chosen = await states();
      expect(chosen).toEqual([{ last_error: "left_out_removed", held_reason: "delete_confirmed" }, { last_error: LEFT_OUT_KEPT, held_reason: null }]);
      for (const i of [one!, two!]) await fail(i.external_id);
      expect(await states()).toEqual(chosen);
    } finally { await db.close(); }
  });

  // Value: protects=a page whose other copy waits for the owner's answer is not taken with the container;
  // fails_when=it is counted or deleted, and the owner then keeps a copy whose page is gone; seam=none
  it("leaves a page alone while its other copy's deletion waits for an answer", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, github);
      await t.sync();
      const [one] = await t.items();
      const other = (await t.e.query<{ external_id: string }>(`SELECT external_id FROM connector_items WHERE external_id LIKE 'acme/aa#%' ORDER BY 1 LIMIT 1`)).rows[0]!.external_id;
      await t.e.query(`UPDATE connector_items SET page_slug = $1, held_reason = 'mass_delete', deleted_upstream_at = NOW() WHERE external_id = $2`, [one!.slug, other]);
      expect(await t.post("repos", { ...github.without, pages: "remove", count: 1 })).toMatchObject({ status: 200, body: { removed: 1, remaining: 0 } });
      expect(await t.live()).toContain(one!.slug);
    } finally { await db.close(); }
  });

  // Value: protects=a page left with its container stays although its item was gone already, and is asked about again once
  // the container is read again; fails_when=a run deletes it while it is left out, or a person's Keep is forgotten; seam=none
  it("keeps the pages whose deletions waited when a container is left out with its pages", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, github);
      await t.sync();
      const [one, two] = await t.items();
      const wait = (id: string, set: string) => t.e.query(`UPDATE connector_items SET deleted_upstream_at = NOW(), deletion_evidence = 'explicit', ${set} WHERE external_id = $1`, [id]);
      await wait(one!.external_id, `held_reason = 'delete_pending'`);
      await wait(two!.external_id, `held_reason = 'mass_delete', proof_state = 'kept', proof_tries = 2, held_until = NOW()`);
      const states = async () => (await t.e.query<Record<string, unknown>>(
        `SELECT held_reason, last_error, proof_state AS state, proof_tries::int AS tries, held_until FROM connector_items WHERE external_id LIKE 'acme/bb#%' ORDER BY external_id`)).rows;
      const pages = await t.live();
      await t.post("repos", { ...github.without, pages: "keep" });
      await t.sync();
      expect(await t.live()).toEqual(pages);
      expect(await states()).toMatchObject([{ held_reason: "mass_delete", last_error: LEFT_OUT_KEPT, state: null }, { held_reason: "mass_delete", last_error: LEFT_OUT_KEPT, state: "kept" }]);
      await t.post("repos", github.with);
      expect(await states()).toEqual([
        { held_reason: "mass_delete", last_error: null, state: null, tries: 0, held_until: null }, { held_reason: "mass_delete", last_error: null, state: "kept", tries: 0, held_until: null },
      ]);
    } finally { await db.close(); }
  });

  // Value: protects=a container taken back is whole again: a page purged meanwhile returns and restored events are back in
  // the chronicle; fails_when=the stream goes on from its cursor and never lists them again; seam=none
  it("fills in what went for good, and the chronicle, when a calendar is taken back", async () => {
    const db = await open();
    try {
      const svc = SERVICES.find((s) => s.name === "a Google calendar")!;
      const t = await connectedAccount(db.storage, svc);
      await t.sync();
      const chronicle = async () => Number((await t.e.query<{ n: number }>(`SELECT count(*)::int AS n FROM timeline_events WHERE source_id = 'src'`)).rows[0]!.n);
      const [pages, rows] = [await t.live(), await chronicle()];
      expect(rows).toBeGreaterThan(0);
      await t.post(svc.route, { ...svc.without, pages: "remove", count: 2 });
      expect(await chronicle()).toBeLessThan(rows);
      await t.e.query(`DELETE FROM pages WHERE slug = $1`, [(await t.items())[0]!.slug]);
      await t.post(svc.route, svc.with);
      await t.sync();
      expect(await t.live()).toEqual(pages);
      expect(await chronicle()).toBe(rows);
      expect((await t.items()).every((i) => i.there && i.page)).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=a library an earlier version read, of a site not listed any more, does not block the others for good;
  // fails_when=every SharePoint preview answers not_ready while it exists, or a site without a known library is counted as
  // empty; seam=none
  it("tells a site's pages apart beside a library no site is known for", async () => {
    const db = await open();
    try {
      const svc = SERVICES.find((s) => s.kind === "sharepoint_site")!;
      const t = await connectedAccount(db.storage, svc);
      await t.sync();
      const old = { v: 1, link: "/v1.0/drives/b!olderlibrary01/root/delta?token=t1", full: false, since: null, listedAt: ago(9), incomplete: false };
      await writeCursor(t.e, t.id, "sharepoint:b!olderlibrary01", JSON.stringify(old));
      expect(await t.post("containers/preview", { kind: "sharepoint_site", ids: [svc.b] })).toEqual({ status: 200, body: { pages: 2, removing: 0 } });
      expect(await t.post("containers/preview", { kind: "sharepoint_site", ids: [SITE("c")] })).toMatchObject({ status: 409, body: { error: "not_ready" } });
    } finally { await db.close(); }
  });

  // Value: protects=facts of removed pages are hidden with them and come back with them; fails_when=a fact of a removed
  // page is still read, or stays hidden after the container is taken back; seam=none
  it("hides the facts of removed pages and shows them again", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, github);
      await t.sync();
      const [one] = await t.items();
      await addFact(db.storage, { entity_slug: "people/ada-example", fact: "Ships the widget in May", source_slug: one!.slug, source_id: "src", written_by: "test" });
      const facts = async () => (await listFacts(db.storage, "people/ada-example")).map((f) => f.fact);
      expect(await facts()).toEqual(["Ships the widget in May"]);
      await t.post("repos", { ...github.without, pages: "remove", count: 2 });
      expect(await facts()).toEqual([]);
      await t.post("repos", github.with);
      await t.sync();
      expect(await facts()).toEqual(["Ships the widget in May"]);
    } finally { await db.close(); }
  });

  // Value: protects=a Teams chat taken back is read through its whole chosen history; fails_when=an older load that went
  // by without the chat counts as done, or a chat with no page left keeps its old watermark; seam=none
  it("starts the older load over for a Teams chat taken back", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, SERVICES.find((s) => s.kind === "teams_chat")!);
      await t.sync();
      await t.post("teams-chats", { exclude: [CHAT("b")] });
      expect((await t.items()).map((r) => r.last_error)).toEqual([LEFT_OUT_KEPT, LEFT_OUT_KEPT]);
      await writeCursor(t.e, t.id, olderStream(TEAMS_CHAT_STREAM), "{}");
      await t.post("teams-chats", { exclude: [] });
      expect(await readCursor(t.e, t.id, olderStream(TEAMS_CHAT_STREAM))).toBeNull();
      expect((await t.items()).map((r) => r.last_error)).toEqual([null, null]);
    } finally { await db.close(); }
  });

  it("refuses a kind or an id the account cannot have", async () => {
    const db = await open();
    try {
      const t = await connectedAccount(db.storage, github);
      for (const body of [{ kind: "folder", ids: ["x"] }, { kind: "constructor", ids: ["x"] }, { kind: "slack", ids: ["C0BBBBBBB1"] }, { kind: "github_repo", ids: [] }, { kind: "github_repo", ids: ["no slash"] }, { kind: "github_repo", ids: [5] }]) {
        expect({ body, status: (await t.post("containers/preview", body)).status }).toEqual({ body, status: 400 });
      }
      expect((await t.post("containers/remove", { kind: "github_repo", ids: ["acme/zz"] })).status).toBe(400);
      expect((await t.post("repos", { ...github.with, pages: "burn" })).status).toBe(400);
    } finally { await db.close(); }
  });
});

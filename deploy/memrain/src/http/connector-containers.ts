/**
 * Leaving a container out of what an account reads, and taking it back, one
 * way for every service: a Slack channel or conversation, a Teams chat, a
 * calendar, a SharePoint site, a GitHub repository, a shared drive. For the
 * admin's Connections page (admin-connectors.ts), on an account the caller
 * already checked. What happens to the stored pages is
 * core/connectors/containers.ts.
 *
 *   previewLeavingOut   {kind, ids}: how many stored pages come only from these containers
 *   removeLeftOut       {kind, ids, count}: remove the pages of containers left out before, or go on with a removal
 *   pagesChoice         what a picker's save says of the pages: `pages` "keep" (the default) or "remove" with `count`
 *   settleContainers    the picker's save itself, in its transaction (saveList in connector-pickers.ts)
 *   finishRemoval       after it: deletes the pages, up to REMOVE_FOR_MS; the next sync does the rest
 *
 * A removal deletes nothing when `count` is not how many pages go now: 409
 * `stale_preview` with the number as it is. Nor when another account of the
 * source writes pages under the same name, so that whose they are cannot be
 * told: 409 `shared_owner`, as for deleting an account's data. Left-out
 * folders of Google Drive and of OneDrive and SharePoint are not here: their
 * pages are found by a new listing, previewed and confirmed
 * (connector-drive-pickers.ts, connector-microsoft-pickers.ts).
 */
import type { ConnectorAccount } from "../core/connectors/accounts.ts";
import {
  applyRemovals, forgetStreams, holdsNothing, leaveContainersOut, listAgain, previewContainers, takeContainersBack, type ContainerMatch,
} from "../core/connectors/containers.ts";
import { parseRepoRef } from "../core/connectors/github.ts";
import { calendarStream, GOOGLE_CALENDAR_SERVICE, selectedCalendars } from "../core/connectors/google/calendar.ts";
import { DRIVE_STREAM, GOOGLE_DRIVE_SERVICE, isSharedDriveId, sharedDriveAllowlist, widerListingCursor } from "../core/connectors/google/drive.ts";
import { OUTLOOK_CALENDAR_SERVICE, outlookCalendarStream } from "../core/connectors/microsoft/calendar.ts";
import { librariesOfSites, SHAREPOINT_SERVICE, sharepointItemPrefix, sharepointStream, siteName } from "../core/connectors/microsoft/drive.ts";
import { chatItemId, excludedChats, forgetTeamsChats, isTeamsChatId, TEAMS_CHAT_SERVICE, TEAMS_CHAT_STREAM } from "../core/connectors/microsoft/teams-chat.ts";
import { TEAMS_TRANSCRIPTS_SERVICE, TEAMS_TRANSCRIPTS_STREAM } from "../core/connectors/microsoft/teams-transcripts.ts";
import { olderStream } from "../core/connectors/older.ts";
import { toSyncAccount } from "../core/connectors/runtime.ts";
import { isSlackConversationId, isSlackUserAccount, readsConversation, selectedChannels, slackStream } from "../core/connectors/slack/adapter.ts";
import { readCursor, writeCursor } from "../core/connectors/sync-store.ts";
import type { Engine } from "../core/engine/interface.ts";
import { ACCOUNT_NOT_FOUND, SHARED_OWNER, sharesOwner, STALE_PREVIEW, type AccountActor } from "./connector-account-actions.ts";
import type { PickerDeps } from "./connector-pickers.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

type Body = Record<string, unknown> | null;

/** How long one request deletes pages before it leaves the rest to the next sync. */
const REMOVE_FOR_MS = 20_000;
/** Containers one call names at most, and how long an id may be. */
const MAX_IDS = 2000;
const MAX_ID_CHARS = 2048;

/** What the items of some containers look like, and the streams that read them. */
interface Found {
  match: ContainerMatch;
  streams: string[];
  /** It cannot be told yet which of the account's items are theirs. */
  unknown?: boolean;
}

interface Kind {
  /** Whether the account can have such containers. */
  has(account: ConnectorAccount): boolean;
  /** One spelling per container; null for a value that names none. */
  id(value: string): string | null;
  /** Whether the account reads it as its settings stand. */
  reads(account: ConnectorAccount, id: string): boolean;
  /** `reads`: the settings that say which other containers are read. */
  find(engine: Engine, account: ConnectorAccount, ids: readonly string[], reads: ConnectorAccount): Found | Promise<Found>;
}

const found = (prefixes: string[], ids: string[], streams: string[], rest: Partial<ContainerMatch> = {}): Found => ({ match: { prefixes, ids, ...rest }, streams });
const listOf = (account: ConnectorAccount, key: string): string[] => {
  const raw = account.config[key];
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : [];
};
const plain = (value: string): string => value;

const KINDS = {
  slack: {
    has: (a) => a.provider === "slack",
    id: (v) => (isSlackConversationId(v) ? v : null),
    reads: (a, id) => (isSlackUserAccount(toSyncAccount(a)) ? readsConversation(a, id) : selectedChannels(a).includes(id)),
    find: (_e, _a, ids) => found(ids.map((c) => `${c}:`), [], ids.map(slackStream)),
  },
  teams_chat: {
    has: (a) => a.services.includes(TEAMS_CHAT_SERVICE),
    id: (v) => (isTeamsChatId(v) ? v : null),
    reads: (a, id) => !excludedChats(a).has(id),
    // One stream reads every chat: what it remembers of one is dropped from its cursor (rewind).
    find: (_e, _a, ids) => found(ids.map((c) => `${c}:`), ids.map(chatItemId), []),
  },
  calendar: {
    has: (a) => a.services.includes(GOOGLE_CALENDAR_SERVICE) || a.services.includes(OUTLOOK_CALENDAR_SERVICE),
    id: plain,
    reads: (a, id) => selectedCalendars(toSyncAccount(a)).includes(id),
    find: (_e, a, ids) => {
      const streams = ids.map(a.provider === "google" ? calendarStream : outlookCalendarStream);
      const keys = streams.map((s) => s.slice(s.indexOf(":") + 1));
      // The account's Teams transcripts are read through the same calendars.
      return found(keys.map((k) => `${k}:`), keys.map((k) => `calendar:${k}`), streams, { transcripts: a.services.includes(TEAMS_TRANSCRIPTS_SERVICE) });
    },
  },
  sharepoint_site: {
    has: (a) => a.services.includes(SHAREPOINT_SERVICE),
    id: siteName,
    reads: (a, id) => listOf(a, "sharepoint_sites").some((s) => siteName(s) === id),
    find: async (engine, a, ids, reads) => {
      const still = listOf(reads, "sharepoint_sites").flatMap((s) => siteName(s) ?? []);
      const { driveIds, unknown } = await librariesOfSites(engine, a.id, ids, still);
      return { ...found(driveIds.map(sharepointItemPrefix), [], driveIds.map(sharepointStream)), unknown };
    },
  },
  github_repo: {
    has: (a) => a.provider === "github",
    id: (v) => (parseRepoRef(v) === null ? null : v.toLowerCase()),
    reads: (a, id) => listOf(a, "repos").some((r) => r.toLowerCase() === id),
    find: (_e, _a, ids) => found(ids.flatMap((r) => [`${r}#`, `repo:${r}#`]), ids.map((r) => `repo:${r}:access`), ids.map((r) => `repo:${r}`)),
  },
  shared_drive: {
    has: (a) => a.services.includes(GOOGLE_DRIVE_SERVICE),
    id: (v) => (isSharedDriveId(v) ? v : null),
    reads: (a, id) => sharedDriveAllowlist(toSyncAccount(a))?.has(id) ?? true,
    // One stream reads every drive: it lists them anew instead (rewind).
    find: (_e, _a, ids) => found([], [], [], { driveIds: [...ids] }),
  },
} satisfies Record<string, Kind>;

export type ContainerKind = keyof typeof KINDS;

/** What a person chose for the pages of what they leave out. */
export interface PagesChoice {
  /** Remove them, when exactly this many go; absent, they are kept. */
  remove?: { count: number };
}

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const COUNT_NEEDED = { error: "count is required", message: "Send count, the number of pages the preview showed." };

/** What a save's body says of the pages; without `pages` they are kept. */
export function pagesChoice(body: Body): PagesChoice | Response {
  if (body?.pages === undefined || body.pages === "keep") return {};
  if (body.pages !== "remove") return json({ error: "pages must be keep or remove" }, 400);
  return isCount(body.count) ? { remove: { count: body.count } } : json(COUNT_NEEDED, 400);
}

const NOT_READY = { error: "not_ready", message: "Which stored pages come from this site is known after the account's next sync. Sync it once, then try again. A site left out before this version has to be picked and synced once more first." };

/** The containers a save ends and begins to read, as Kind.id spells them. */
export interface ContainerChange {
  kind: ContainerKind;
  left: readonly string[];
  back: readonly string[];
  /** More is read than before, whether or not anything of it is stored: every shared drive instead of a list. */
  widened?: boolean;
}

/** What a save changes for the containers `ids` names: `before` and `after` are the account's row with the old settings and the new. */
export function containerChange(kind: ContainerKind, before: ConnectorAccount, after: ConnectorAccount, ids: readonly string[]): ContainerChange {
  const k = KINDS[kind] as Kind;
  const all = [...new Set(ids.flatMap((v) => k.id(v) ?? []))];
  return { kind, left: all.filter((id) => k.reads(before, id) && !k.reads(after, id)), back: all.filter((id) => !k.reads(before, id) && k.reads(after, id)) };
}

/**
 * The part of a save that is about stored pages, in the transaction that
 * writes the new settings: `before` is the account's row as locked, `after`
 * the same with those settings. The items to delete once it committed
 * (finishRemoval), or a refusal, which has written nothing.
 */
export async function settleContainers(
  tx: Engine, before: ConnectorAccount, after: ConnectorAccount, change: ContainerChange, choice: PagesChoice, now = new Date(),
): Promise<string[] | Response> {
  const kind = KINDS[change.kind] as Kind;
  let removing: string[] = [];
  if (change.left.length > 0) {
    const { match, unknown } = await kind.find(tx, before, change.left, after);
    if (unknown === true && choice.remove !== undefined) return json(NOT_READY, 409);
    if (choice.remove !== undefined && await sharesOwner(tx, before)) return json(SHARED_OWNER, 409);
    const out = await leaveContainersOut(tx, before, match, now, choice.remove);
    if (out === null) return json({ ...STALE_PREVIEW, ...await previewContainers(tx, before, match) }, 409);
    removing = out.removing;
  } else if (choice.remove !== undefined && choice.remove.count !== 0) {
    return json({ ...STALE_PREVIEW, pages: 0, removing: 0 }, 409);
  }
  // Containers never read before, the usual case, are one read together however many were picked.
  const all = change.back.length > 0 ? await kind.find(tx, before, change.back, before) : null;
  const fresh = all !== null && await holdsNothing(tx, before, all.match);
  if (fresh) await forgetStreams(tx, before.id, all.streams);
  const reread: string[] = fresh ? [...change.back] : [];
  for (const id of fresh ? [] : change.back) {
    const { match, streams } = await kind.find(tx, before, [id], before);
    const back = await takeContainersBack(tx, before, match);
    if (back === "kept") continue;
    reread.push(id);
    await (back === "empty" ? forgetStreams : listAgain)(tx, before.id, streams);
  }
  if (change.back.length > 0 || change.widened === true) await rewind(tx, before, change.kind, reread, now);
  return removing;
}

/** What one stream that reads many containers must read again once some came back; `reread` are those whose pages were removed. */
async function rewind(tx: Engine, account: ConnectorAccount, kind: ContainerKind, reread: readonly string[], now: Date): Promise<void> {
  if (kind === "calendar" && account.services.includes(TEAMS_TRANSCRIPTS_SERVICE)) {
    // Its passes went by without the calendar's meetings; the transcripts it stored are listed again unchanged.
    await forgetStreams(tx, account.id, [TEAMS_TRANSCRIPTS_STREAM]);
  } else if (kind === "teams_chat") {
    // An older load may have gone by without these chats: it starts over, and finds the others unchanged.
    await tx.query(`DELETE FROM connector_cursors WHERE account_id = $1 AND stream = $2`, [account.id, olderStream(TEAMS_CHAT_STREAM)]);
    const cursor = await readCursor(tx, account.id, TEAMS_CHAT_STREAM);
    if (cursor !== null && reread.length > 0) await writeCursor(tx, account.id, TEAMS_CHAT_STREAM, forgetTeamsChats(cursor, reread), now);
  } else if (kind === "shared_drive") {
    const cursor = widerListingCursor(await readCursor(tx, account.id, DRIVE_STREAM), now.getTime());
    if (cursor !== null) await writeCursor(tx, account.id, DRIVE_STREAM, cursor, now);
  }
}

/** The shared drives the account has files stored of: with no list saved it reads every one, so only its pages name them. */
export async function storedSharedDrives(engine: Engine, account: ConnectorAccount): Promise<string[]> {
  const r = await engine.query<{ id: string }>(
    // scope: operator-only the pages of the one account the caller locked
    `SELECT DISTINCT p.compiled_truth->>'drive_id' AS id FROM connector_items ci JOIN pages p ON p.slug = ci.page_slug
      WHERE ci.account_id = $1 AND left(ci.external_id, 7) = 'gdrive:' AND p.compiled_truth->>'drive_id' IS NOT NULL`,
    [account.id],
  );
  return r.rows.map((row) => row.id);
}

/** Delete the pages a committed save marked, and what the answer says of it; nothing when the pages are kept. */
export async function finishRemoval(
  deps: PickerDeps, account: ConnectorAccount, choice: PagesChoice, removing: readonly string[],
): Promise<{ removed?: number; remaining?: number }> {
  if (choice.remove === undefined) return {};
  try {
    return await applyRemovals(deps.storage, account, removing, Date.now() + REMOVE_FOR_MS);
  } catch (e) {
    // The choice is saved and the pages are marked: the next sync deletes them.
    console.error("[connector-containers] removal stopped:", e instanceof Error ? e.name : "error");
    return { removed: 0, remaining: removing.length };
  }
}

/** The containers a body names, all of the kind it names and one the account can have. */
function named(account: ConnectorAccount, body: Body): { name: ContainerKind; kind: Kind; ids: string[] } | Response {
  const name = body?.kind;
  if (typeof name !== "string" || !Object.hasOwn(KINDS, name)) return json({ error: `kind must be one of ${Object.keys(KINDS).join(", ")}` }, 400);
  const kind = KINDS[name as ContainerKind] as Kind;
  if (!kind.has(account)) return json({ error: "no_containers", message: "This account reads nothing of that kind." }, 400);
  const raw = body!.ids;
  const ids = Array.isArray(raw) && raw.length > 0 && raw.length <= MAX_IDS
    ? raw.map((v) => (typeof v === "string" && v !== "" && v.length <= MAX_ID_CHARS ? kind.id(v) : null)) : [null];
  if (ids.includes(null)) return json({ error: "ids must be a list of what to leave out" }, 400);
  return { name: name as ContainerKind, kind, ids: [...new Set(ids as string[])] };
}

/** The account as it would be without these containers, for the sites a library is still read through. */
function without(account: ConnectorAccount, ids: readonly string[]): ConnectorAccount {
  const sites = listOf(account, "sharepoint_sites").filter((s) => !ids.includes(siteName(s) ?? ""));
  return { ...account, config: { ...account.config, sharepoint_sites: sites } };
}

/** How many stored pages come only from the containers named, read now or left out already. */
export async function previewLeavingOut(account: ConnectorAccount, deps: PickerDeps, body: Body): Promise<Response> {
  const n = named(account, body);
  if (n instanceof Response) return n;
  const engine = deps.storage.engine();
  const { match, unknown } = await n.kind.find(engine, account, n.ids, without(account, n.ids));
  if (unknown === true) return json(NOT_READY, 409);
  return json(await previewContainers(engine, account, match));
}

/** Remove the pages of containers that are left out already: ones kept until now, or the rest of a removal that was interrupted. */
export async function removeLeftOut(account: ConnectorAccount, deps: PickerDeps, body: Body, by: AccountActor): Promise<Response> {
  const n = named(account, body);
  if (n instanceof Response) return n;
  const count = body!.count;
  if (!isCount(count)) return json(COUNT_NEEDED, 400);
  const choice: PagesChoice = { remove: { count } };
  const removing = await deps.storage.engine().transaction(async (tx) => {
    const now = await by.lock(tx);
    if (now === null) return json(ACCOUNT_NOT_FOUND, 404);
    if (n.ids.some((id) => n.kind.reads(now, id))) {
      return json({ error: "still_read", message: "The account still reads some of these; leave them out first." }, 409);
    }
    const r = await settleContainers(tx, now, now, { kind: n.name, left: n.ids, back: [] }, choice);
    if (!(r instanceof Response)) await by.audit(tx, { kind: n.name, containers: n.ids.length, pages: count });
    return r;
  });
  if (removing instanceof Response) return removing;
  return json({ ok: true, ...await finishRemoval(deps, account, choice, removing) });
}

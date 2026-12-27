/**
 * What a Microsoft account reads of Teams chats, OneDrive and SharePoint
 * folders, for the admin's Connections page (admin-connectors.ts), on an
 * account the caller already checked. Its calendars and SharePoint sites are
 * in connector-pickers.ts.
 *
 *   teamsChatPicker        the account's chats by name; saves {exclude, untick} as `config.exclude_chats`
 *   microsoftFolders       the drives, or the folders under one, with which are left out
 *   saveMicrosoftFolders   {folders}: the whole set left out, saved as a scope change (changeMicrosoftDriveScope)
 *   microsoftScope         the change's revision, whether every drive finished listing under it, how many items it holds and a `digest` of which
 *   confirmMicrosoftScope  {revision, count, digest}: lets the next run delete exactly those items, or answers 409
 */
import type { ConnectorAccount } from "../core/connectors/accounts.ts";
import type { ConnectorClient, ConnectorResponse } from "../core/connectors/client.ts";
import {
  changeMicrosoftDriveScope,
  isMicrosoftFolderKey,
  listMicrosoftDrives,
  listMicrosoftFolders,
  MAX_MS_EXCLUDED_FOLDERS,
  microsoftExcludedFolders,
  microsoftScopeReady,
  microsoftScopeRevision,
  ONEDRIVE_SERVICE,
  SHAREPOINT_SERVICE,
} from "../core/connectors/microsoft/drive.ts";
import { excludedChats, isTeamsChatId, listTeamsChats, MAX_EXCLUDED_CHATS, TEAMS_CHAT_SERVICE, type TeamsChatEntry } from "../core/connectors/microsoft/teams-chat.ts";
import { PROVIDER_USER_ID } from "../core/connectors/model.ts";
import { connectorRuntime, toSyncAccount } from "../core/connectors/runtime.ts";
import type { SyncAccount } from "../core/connectors/sync-engine.ts";
import { confirmScopeDeletes, scopeHeldPreview } from "../core/connectors/sync-store.ts";
import { ReauthRequiredError } from "../core/connectors/types.ts";
import type { Engine } from "../core/engine/interface.ts";
import { ACCOUNT_NOT_FOUND, STALE_PREVIEW, type AccountActor } from "./connector-account-actions.ts";
import { AccountListCache, saveList, untickList, type PickerDeps, type PickerSave } from "./connector-pickers.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

const RECONNECT = { error: "not_connected", message: "Microsoft refused the account's access; reconnect it." };

/** One Graph listing with the account's own credential; a refusal becomes the response the picker shows. */
async function graphRead<T extends { ok: true }>(
  account: ConnectorAccount,
  deps: PickerDeps,
  what: { name: string; scope: string; service: string },
  list: (client: ConnectorClient, sync: SyncAccount) => Promise<T | { ok: false; response: ConnectorResponse }>,
): Promise<T | Response> {
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}),
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  let res: T | { ok: false; response: ConnectorResponse };
  try {
    res = await list(wiring.client(sync, await wiring.tokenSource(sync, () => {})), sync);
  } catch (e) {
    if (e instanceof ReauthRequiredError) return json(RECONNECT, 409);
    console.error(`[connector-microsoft-pickers] ${what.name} list failed:`, e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  if (res.ok) return res;
  if (res.response.reauth === true) return json(RECONNECT, 409);
  if (res.response.class === "forbidden") {
    return json({ error: "missing_scope", message: `Microsoft refused to list ${what.name} for this account (${what.scope}); reconnect it with ${what.service} ticked.` }, 409);
  }
  return json({ error: "provider_unavailable" }, 502);
}

/** The process's chat listings. */
export const sharedChatListCache = new AccountListCache<{ chats: TeamsChatEntry[]; complete: boolean }>();

/** The name each chat's latest stored page shows, by chat id. */
async function storedChatNames(engine: Engine, accountId: string): Promise<Map<string, string>> {
  const r = await engine.query<{ chat: string; title: string }>(
    // scope: operator-only the pages of the one account the caller checked
    `SELECT DISTINCT ON (chat) left(ci.external_id, -11) AS chat, p.title
       FROM connector_items ci JOIN pages p ON p.slug = ci.page_slug
      WHERE ci.account_id = $1 AND ci.external_id ~ ':[0-9]{4}-[0-9]{2}-[0-9]{2}$' AND p.compiled_truth->>'connector' = '${TEAMS_CHAT_SERVICE}'
      ORDER BY chat, ci.external_id DESC`,
    [accountId],
  );
  // renderChatDay titles a day `#<name> · <day>`; a chat it had no name for says so.
  return new Map(r.rows.flatMap((row) => {
    const name = /^#(.+) · \d{4}-\d{2}-\d{2}$/.exec(row.title)?.[1];
    return name === undefined || name === "Teams chat" ? [] : [[row.chat, name]];
  }));
}

/**
 * The Teams chats an account reads: `save` null lists its chats by name, the
 * latest first, and which are left out, plus the ones left out that the
 * listing did not include (`listed: false`), and whether it is complete;
 * otherwise saves `exclude` (ids from that list) as `config.exclude_chats`. A
 * chat left out before that the listing did not include stays out unless it is
 * named in `untick`. Every other chat is read, new ones included. The stored
 * pages of a chat left out are kept or removed as `pages` and `count` say.
 */
export async function teamsChatPicker(account: ConnectorAccount, deps: PickerDeps, save: PickerSave): Promise<Response> {
  if (account.provider !== "microsoft" || !account.services.includes(TEAMS_CHAT_SERVICE) || !deps.providers.get("microsoft")) {
    return json({ error: "no_chats", message: "Only a Microsoft account connected with Teams chats has chats to leave out." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its chats." }, 409);
  const body = save?.body ?? null;
  const untick = untickList(body?.untick);
  if (save !== null && (!body || !Array.isArray(body.exclude) || !body.exclude.every(isTeamsChatId))) {
    return json({ error: "invalid_body", message: "Send exclude: a list of chat ids." }, 400);
  }
  if (untick === null) return json({ error: "untick must be a list of chat ids" }, 400);

  let listed = sharedChatListCache.get(account.id);
  if (listed === null) {
    const known = await storedChatNames(deps.storage.engine(), account.id);
    const self = account.config[PROVIDER_USER_ID];
    const res = await graphRead(account, deps, { name: "Teams chats", scope: "Chat.Read", service: "Teams chats" },
      (client) => listTeamsChats(client, typeof self === "string" && self !== "" ? self : null, known));
    if (res instanceof Response) return res;
    listed = { chats: res.chats, complete: res.complete };
    sharedChatListCache.set(account.id, listed);
  }
  const known = new Set(listed.chats.map((c) => c.id));

  if (save === null) {
    const out = excludedChats(account);
    return json({
      chats: [
        ...listed.chats.map((c) => ({ id: c.id, name: c.name, type: c.type, last_at: c.lastAt, listed: true, excluded: out.has(c.id) })),
        ...[...out].filter((id) => !known.has(id)).map((id) => ({ id, name: null, type: null, last_at: null, listed: false, excluded: true })),
      ],
      complete: listed.complete,
      max: MAX_EXCLUDED_CHATS,
    });
  }

  const chosen = [...new Set(body!.exclude as string[])];
  const dropped = new Set(untick);
  return saveList(account, deps, save, { key: "exclude_chats", kind: "teams_chat", as: "exclude" }, (before) => {
    const out = excludedChats(before);
    // One this listing lacks can only be one that is out already.
    if (chosen.some((c) => !known.has(c) && !out.has(c))) return json({ error: "unknown_chat", message: "Pick chats from the list Microsoft shows for this account." }, 400);
    const next = [...new Set([...chosen, ...[...out].filter((c) => !known.has(c) && !dropped.has(c))])];
    return next.length <= MAX_EXCLUDED_CHATS ? next : json({ error: "too_many_chats", message: `Leave out at most ${MAX_EXCLUDED_CHATS} chats.` }, 400);
  });
}

/** The refusal for an account whose folders cannot be picked. */
function noFolders(account: ConnectorAccount, deps: PickerDeps): Response | null {
  const files = account.services.includes(ONEDRIVE_SERVICE) || account.services.includes(SHAREPOINT_SERVICE);
  if (account.provider === "microsoft" && files && deps.providers.get("microsoft")) return null;
  return json({ error: "no_drive", message: "Only a Microsoft account connected with OneDrive or SharePoint has folders to leave out." }, 400);
}
const reconnectForFolders = () => json({ error: "not_connected", message: "Reconnect the account before picking its folders." }, 409);

/**
 * With `parent` null the drives whose folders can be left out (`key` is the
 * parent of their top folders); otherwise the folders under it. Which are left
 * out is in `excluded`, as the keys a save takes.
 */
export async function microsoftFolders(account: ConnectorAccount, deps: PickerDeps, parent: string | null): Promise<Response> {
  const refused = noFolders(account, deps);
  if (refused) return refused;
  if (account.status !== "active") return reconnectForFolders();
  if (parent !== null && !isMicrosoftFolderKey(parent)) return json({ error: "parent must be the key of a drive or a folder" }, 400);
  const out = microsoftExcludedFolders(account);
  const rest = { excluded: out, revision: microsoftScopeRevision(account), max: MAX_MS_EXCLUDED_FOLDERS };
  const what = { name: "folders", scope: "Files.Read.All or Sites.Read.All", service: "OneDrive or SharePoint" };
  if (parent === null) {
    const listed = await graphRead(account, deps, what, listMicrosoftDrives);
    return listed instanceof Response ? listed : json({ drives: listed.drives, ...rest });
  }
  const listed = await graphRead(account, deps, what, (client) => listMicrosoftFolders(client, parent));
  if (listed instanceof Response) return listed;
  return json({ parent, complete: listed.complete, folders: listed.folders.map((f) => ({ ...f, excluded: out.includes(f.key) })), ...rest });
}

/** Save `folders`, the whole set left out, when it differs from the saved one. */
export async function saveMicrosoftFolders(account: ConnectorAccount, deps: PickerDeps, body: Record<string, unknown> | null, by: AccountActor): Promise<Response> {
  const refused = noFolders(account, deps);
  if (refused) return refused;
  if (account.status !== "active") return reconnectForFolders();
  // A drive's top is no folder: a site or OneDrive is left out as a whole where it is picked.
  if (!body || !Array.isArray(body.folders) || !body.folders.every((f) => isMicrosoftFolderKey(f) && !f.endsWith(":root"))) {
    return json({ error: "folders must be a list of folder keys" }, 400);
  }
  const chosen = [...new Set(body.folders as string[])];
  if (chosen.length > MAX_MS_EXCLUDED_FOLDERS) return json({ error: "too_many_folders", message: `Leave out at most ${MAX_MS_EXCLUDED_FOLDERS} folders.` }, 400);
  return deps.storage.engine().transaction(async (tx) => {
    const before = await by.lock(tx);
    if (before === null) return json(ACCOUNT_NOT_FOUND, 404);
    const excluded = microsoftExcludedFolders(before);
    if (chosen.length === excluded.length && chosen.every((f) => excluded.includes(f))) {
      return json({ ok: true, folders: excluded, revision: microsoftScopeRevision(before), changed: false });
    }
    const revision = await changeMicrosoftDriveScope(tx, account.id, chosen);
    if (revision === null) return json(ACCOUNT_NOT_FOUND, 404);
    await by.audit(tx, { from: excluded.length, to: chosen.length, revision });
    return json({ ok: true, folders: chosen, revision, changed: true });
  });
}

/** What the current folder choice holds for removal; `ready` once every drive finished listing under it, and nothing to confirm before. */
export async function microsoftScope(account: ConnectorAccount, deps: PickerDeps): Promise<Response> {
  const refused = noFolders(account, deps);
  if (refused) return refused;
  const revision = microsoftScopeRevision(account);
  const engine = deps.storage.engine();
  const ready = await microsoftScopeReady(engine, account);
  const preview = revision > 0 && ready ? await scopeHeldPreview(engine, account.id, revision) : null;
  return json({ revision, excluded: microsoftExcludedFolders(account), ready, held: preview?.held ?? 0, digest: preview?.digest ?? null });
}

export async function confirmMicrosoftScope(account: ConnectorAccount, deps: PickerDeps, body: Record<string, unknown> | null, by: AccountActor): Promise<Response> {
  const refused = noFolders(account, deps);
  if (refused) return refused;
  const rev = body?.revision;
  const count = body?.count;
  const digest = body?.digest;
  if (typeof rev !== "number" || !(rev > 0) || !Number.isSafeInteger(count) || (count as number) < 0
    || typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) return json(STALE_PREVIEW, 409);
  return deps.storage.engine().transaction(async (tx) => {
    const now = await by.lock(tx);
    if (now === null) return json(ACCOUNT_NOT_FOUND, 404);
    if (!(await microsoftScopeReady(tx, now))) return json(STALE_PREVIEW, 409);
    const confirmed = await confirmScopeDeletes(tx, account.id, rev, { held: count as number, digest });
    if (confirmed === null) return json(STALE_PREVIEW, 409);
    await by.audit(tx, { revision: rev, confirmed });
    return json({ ok: true, confirmed });
  });
}

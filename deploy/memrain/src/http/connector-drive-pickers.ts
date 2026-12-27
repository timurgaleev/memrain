/**
 * What a Google account reads of Drive, for the admin's Connections page
 * (admin-connectors.ts), on an account the caller already checked.
 *
 *   sharedDrivePicker  which shared drives it reads
 *   driveFolders       the folders under one folder, with which are left out
 *   saveDriveFolders   {folders}: the whole set left out, saved as a scope change (changeDriveScope)
 *   driveScope         the change's revision, how many items it holds, a `digest` of which, and `ready` once a sync has looked
 *   confirmDriveScope  {revision, count, digest}: lets the next run delete exactly those items, or answers 409
 *
 * Each save locks the account's row through `by` and decides on what is stored then.
 */
import { setAccountConfig, type ConnectorAccount } from "../core/connectors/accounts.ts";
import type { ConnectorClient, ConnectorResponse } from "../core/connectors/client.ts";
import {
  changeDriveScope,
  DRIVE_STREAM,
  driveExcludedFolders,
  driveScopeRevision,
  GOOGLE_DRIVE_SERVICE,
  isSharedDriveId,
  listDriveFolders,
  listSharedDrives,
  MAX_EXCLUDED_FOLDERS,
  MAX_SHARED_DRIVES,
  parseDriveCursor,
} from "../core/connectors/google/drive.ts";
import { connectorRuntime, toSyncAccount } from "../core/connectors/runtime.ts";
import { confirmScopeDeletes, readCursor, scopeHeldPreview } from "../core/connectors/sync-store.ts";
import { ReauthRequiredError } from "../core/connectors/types.ts";
import { ACCOUNT_NOT_FOUND, STALE_PREVIEW, type AccountActor } from "./connector-account-actions.ts";
import { containerChange, finishRemoval, pagesChoice, settleContainers, storedSharedDrives } from "./connector-containers.ts";
import { untickList, type PickerDeps, type PickerSave } from "./connector-pickers.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** One Drive listing with the account's own credential; a refusal becomes the response the picker shows. */
async function driveRead<T extends { ok: true }>(
  account: ConnectorAccount,
  deps: PickerDeps,
  what: string,
  list: (client: ConnectorClient) => Promise<T | { ok: false; response: ConnectorResponse }>,
): Promise<T | Response> {
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}),
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  let res: T | { ok: false; response: ConnectorResponse };
  try {
    const client = wiring.client(sync, await wiring.tokenSource(sync, () => {}));
    res = await list(client);
  } catch (e) {
    if (e instanceof ReauthRequiredError) return json({ error: "not_connected", message: "Google refused the account's access; reconnect it." }, 409);
    console.error(`[connector-drive-pickers] ${what} list failed:`, e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
  if (res.ok) return res;
  if (res.response.reauth === true) return json({ error: "not_connected", message: "Google refused the account's access; reconnect it." }, 409);
  if (res.response.class === "forbidden") {
    return json({ error: "missing_scope", message: `Google refused to list ${what} for this account (drive.readonly); reconnect it with Drive ticked.` }, 409);
  }
  return json({ error: "provider_unavailable" }, 502);
}

function readableSharedDrives(account: ConnectorAccount, deps: PickerDeps) {
  return driveRead(account, deps, "shared drives", listSharedDrives);
}

/** The refusal for an account that reads no Google Drive; `what` it would have. */
function noDrive(account: ConnectorAccount, deps: PickerDeps, what: string): Response | null {
  if (account.provider === "google" && account.services.includes(GOOGLE_DRIVE_SERVICE) && deps.providers.get("google")) return null;
  return json({ error: "no_drive", message: `Only a Google account connected with Drive has ${what}.` }, 400);
}

/** The account's saved shared drives; null while no list is saved and every one is read. */
function savedDrives(account: ConnectorAccount): string[] | null {
  const raw = account.config["shared_drives"];
  return Array.isArray(raw) ? [...new Set(raw.filter(isSharedDriveId))] : null;
}

/**
 * The Google shared drive picker: `save` null lists the shared drives the
 * account is a member of and which of them it reads, plus the saved drives the
 * listing did not include (`listed: false`), and whether the listing is
 * complete. Otherwise it saves `drives` (ids from a fresh listing) as
 * `config.shared_drives`, or `drives: null` to read every shared drive again.
 * A saved drive the listing did not include is kept unless it is named in
 * `untick`: a listing capped at 200 drives must not drop a drive it never
 * showed. `all` is true while no list is saved: every shared drive is read. An
 * empty list reads no shared drive; the account's own drive and files shared
 * with it are read either way. The stored pages of a drive left out are kept
 * or removed as `pages` and `count` say (connector-containers.ts).
 */
export async function sharedDrivePicker(
  account: ConnectorAccount, deps: PickerDeps, save: PickerSave,
): Promise<Response> {
  const refused = noDrive(account, deps, "shared drives to pick");
  if (refused) return refused;
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its shared drives." }, 409);

  const body = save?.body ?? null;
  let untick: string[] = [];
  if (save !== null) {
    if (!body) return json({ error: "invalid body" }, 400);
    if (body.drives !== null && (!Array.isArray(body.drives) || !body.drives.every(isSharedDriveId))) {
      return json({ error: "drives must be a list of shared drive ids, or null for every shared drive" }, 400);
    }
    if (Array.isArray(body.drives) && new Set(body.drives).size > MAX_SHARED_DRIVES) {
      return json({ error: "too_many_drives", message: `At most ${MAX_SHARED_DRIVES} shared drives.` }, 400);
    }
    const u = untickList(body.untick);
    if (u === null) return json({ error: "untick must be a list of saved shared drive ids" }, 400);
    untick = u;
  }

  const listed = await readableSharedDrives(account, deps);
  if (listed instanceof Response) return listed;
  const known = new Set(listed.drives.map((d) => d.id));

  if (save === null) {
    const saved = savedDrives(account);
    const configured = new Set(saved);
    return json({
      all: saved === null,
      complete: listed.complete,
      drives: [
        ...listed.drives.map((d) => ({ id: d.id, name: d.name, listed: true, selected: saved === null || configured.has(d.id) })),
        ...[...configured].filter((d) => !known.has(d)).map((d) => ({ id: d, name: d, listed: false, selected: true })),
      ],
    });
  }

  const chosen = body!.drives === null ? null : [...new Set(body!.drives as string[])];
  if (chosen?.some((d) => !known.has(d))) return json({ error: "unknown_drive", message: "Pick shared drives from the list this account can read." }, 400);
  const choice = pagesChoice(body);
  if (choice instanceof Response) return choice;
  const done = await deps.storage.engine().transaction(async (tx) => {
    const before = await save.by.lock(tx);
    if (before === null) return json(ACCOUNT_NOT_FOUND, 404);
    const saved = savedDrives(before);
    const dropped = new Set(untick);
    const next = chosen === null ? null : [...chosen, ...(saved ?? []).filter((d) => !known.has(d) && !dropped.has(d))];
    if (next !== null && next.length > MAX_SHARED_DRIVES) {
      return json({ error: "too_many_drives", message: `At most ${MAX_SHARED_DRIVES} shared drives, counting the saved drives not in the current list; untick some.` }, 400);
    }
    // No saved list reads every drive: the ones that end or begin then are those with stored pages.
    const ids = [...await storedSharedDrives(tx, before), ...(saved ?? []), ...(next ?? [])];
    const after = { ...before, config: { ...before.config, shared_drives: next } };
    const change = { ...containerChange("shared_drive", before, after, ids), widened: saved !== null && next === null };
    const removing = await settleContainers(tx, before, after, change, choice);
    if (removing instanceof Response) return removing;
    await setAccountConfig(tx, account.id, { shared_drives: next });
    // How many, never which; null is every shared drive.
    await save.by.audit(tx, { from: saved?.length ?? null, to: next?.length ?? null, ...(choice.remove ? { pages: choice.remove.count } : {}) });
    return { next, removing };
  });
  if (done instanceof Response) return done;
  return json({ ok: true, all: done.next === null, drives: done.next ?? [], ...await finishRemoval(deps, account, choice, done.removing) });
}

/** The refusal for an account whose Drive folders cannot be picked. */
const noFolders = (account: ConnectorAccount, deps: PickerDeps) => noDrive(account, deps, "folders to leave out");
const reconnectForFolders = () => json({ error: "not_connected", message: "Reconnect the account before picking its folders." }, 409);

/** The folders under `parent` (a folder id, or "root" for My Drive) and which are left out. */
export async function driveFolders(account: ConnectorAccount, deps: PickerDeps, parent: string): Promise<Response> {
  const refused = noFolders(account, deps);
  if (refused) return refused;
  if (account.status !== "active") return reconnectForFolders();
  if (!isSharedDriveId(parent)) return json({ error: "parent must be a folder id or root" }, 400);
  const listed = await driveRead(account, deps, "folders", (client) => listDriveFolders(client, parent));
  if (listed instanceof Response) return listed;
  const out = driveExcludedFolders(account);
  return json({
    parent,
    complete: listed.complete,
    folders: listed.folders.map((f) => ({ ...f, excluded: out.has(f.id) })),
    excluded: [...out],
    revision: driveScopeRevision(account),
    max: MAX_EXCLUDED_FOLDERS,
  });
}

/** Save `folders`, the whole set left out, when it differs from the saved one. */
export async function saveDriveFolders(account: ConnectorAccount, deps: PickerDeps, body: Record<string, unknown> | null, by: AccountActor): Promise<Response> {
  const refused = noFolders(account, deps);
  if (refused) return refused;
  if (account.status !== "active") return reconnectForFolders();
  if (!body || !Array.isArray(body.folders) || !body.folders.every(isSharedDriveId)) {
    return json({ error: "folders must be a list of folder ids" }, 400);
  }
  const chosen = [...new Set(body.folders as string[])];
  if (chosen.length > MAX_EXCLUDED_FOLDERS) return json({ error: "too_many_folders", message: `Leave out at most ${MAX_EXCLUDED_FOLDERS} folders.` }, 400);
  return deps.storage.engine().transaction(async (tx) => {
    const before = await by.lock(tx);
    if (before === null) return json(ACCOUNT_NOT_FOUND, 404);
    const excluded = [...driveExcludedFolders(before)];
    if (chosen.length === excluded.length && chosen.every((f) => excluded.includes(f))) {
      return json({ ok: true, folders: excluded, revision: driveScopeRevision(before), changed: false });
    }
    const revision = await changeDriveScope(tx, account.id, chosen, new Date());
    if (revision === null) return json(ACCOUNT_NOT_FOUND, 404);
    await by.audit(tx, { from: excluded.length, to: chosen.length, revision });
    return json({ ok: true, folders: chosen, revision, changed: true });
  });
}

export async function driveScope(account: ConnectorAccount, deps: PickerDeps): Promise<Response> {
  const refused = noFolders(account, deps);
  if (refused) return refused;
  const revision = driveScopeRevision(account);
  const engine = deps.storage.engine();
  const preview = revision > 0 ? await scopeHeldPreview(engine, account.id, revision) : null;
  const st = parseDriveCursor(await readCursor(engine, account.id, DRIVE_STREAM));
  const ready = st !== null && (st.scope ?? 0) === revision && st.retire === undefined;
  return json({ revision, excluded: [...driveExcludedFolders(account)], ready, held: preview?.held ?? 0, digest: preview?.digest ?? null });
}

export async function confirmDriveScope(account: ConnectorAccount, deps: PickerDeps, body: Record<string, unknown> | null, by: AccountActor): Promise<Response> {
  const refused = noFolders(account, deps);
  if (refused) return refused;
  const rev = body?.revision;
  const count = body?.count;
  const digest = body?.digest;
  if (typeof rev !== "number" || !(rev > 0) || !Number.isSafeInteger(count) || (count as number) < 0
    || typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) return json(STALE_PREVIEW, 409);
  return deps.storage.engine().transaction(async (tx) => {
    if (await by.lock(tx) === null) return json(ACCOUNT_NOT_FOUND, 404);
    const confirmed = await confirmScopeDeletes(tx, account.id, rev, { held: count as number, digest });
    if (confirmed === null) return json(STALE_PREVIEW, 409);
    await by.audit(tx, { revision: rev, confirmed });
    return json({ ok: true, confirmed });
  });
}

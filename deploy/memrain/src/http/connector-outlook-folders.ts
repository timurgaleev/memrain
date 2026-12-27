/**
 * Which folders of an Outlook mailbox an account reads, for the admin's
 * Connections page (admin-connectors.ts), on an account the caller already
 * checked.
 *
 *   outlookFolderPicker  one level of the folder tree with which are read; on the top level also every chosen
 *                        folder by name, and what is stored from each
 *   saveOutlookFolders   {folders, left_out}: the whole set read. `left_out` says what happens to the mail of a
 *                        folder this drops: "keep" it, or "remove" what is stored from that folder alone
 *
 * Nothing is removed here. After "remove" the next sync reads the stored
 * conversations of that folder again and deletes the ones that lie nowhere
 * else, recoverably for 30 days; more of them than the mass-delete guard
 * allows wait for a yes with their count (confirmDeletions).
 */
import type { ConnectorAccount } from "../core/connectors/accounts.ts";
import {
  chosenFolders, changeOutlookFolders, currentFolders, FolderReader, FolderReadStopped, folderStock, isOutlookFolderId, leftOutFolders, listOutlookFolders,
  MAX_MAIL_FOLDERS, OUTLOOK_GONE_FOLDERS, OUTLOOK_SYNCABLE_FOLDERS,
} from "../core/connectors/microsoft/mail-folders.ts";
import { OUTLOOK_MAIL_SERVICE } from "../core/connectors/microsoft/mail.ts";
import { connectorRuntime, toSyncAccount } from "../core/connectors/runtime.ts";
import { ReauthRequiredError } from "../core/connectors/types.ts";
import type { ConnectorClient } from "../core/connectors/client.ts";
import { ACCOUNT_NOT_FOUND, type AccountActor } from "./connector-account-actions.ts";
import type { PickerDeps } from "./connector-pickers.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const REFUSED = { error: "not_connected", message: "Microsoft refused the account's access; reconnect it." };

function refusal(account: ConnectorAccount, deps: PickerDeps): Response | null {
  if (account.provider !== "microsoft" || !account.services.includes(OUTLOOK_MAIL_SERVICE) || !deps.providers.get("microsoft")) {
    return json({ error: "no_mail_folders", message: "Only a Microsoft account connected with Outlook mail has mail folders to pick." }, 400);
  }
  if (account.status !== "active") return json({ error: "not_connected", message: "Reconnect the account before picking its mail folders." }, 409);
  return null;
}

/** Reads the mailbox with the account's own credential; a refusal becomes the response the picker shows. */
async function mailRead<T>(account: ConnectorAccount, deps: PickerDeps, read: (client: ConnectorClient) => Promise<T>): Promise<T | Response> {
  const runtime = connectorRuntime(deps.storage, {
    kek: deps.kek()!, providers: deps.providers, ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.env ? { env: deps.env } : {}),
  });
  const sync = toSyncAccount(account);
  const wiring = runtime.depsFor(sync);
  try {
    return await read(wiring.client(sync, await wiring.tokenSource(sync, () => {})));
  } catch (e) {
    if (e instanceof ReauthRequiredError || (e instanceof FolderReadStopped && e.response.reauth === true)) return json(REFUSED, 409);
    if (e instanceof FolderReadStopped && e.response.status === 404) return json({ error: "unknown_folder", message: "That folder is not there any more. Load the list again." }, 404);
    if (e instanceof FolderReadStopped && e.response.class === "forbidden") {
      return json({ error: "missing_scope", message: "Microsoft refused to list mail folders for this account (Mail.Read); reconnect it with Outlook mail ticked." }, 409);
    }
    console.error("[connector-outlook-folders] mail folder list failed:", e instanceof Error ? e.name : "error");
    return json({ error: "provider_unavailable" }, 502);
  }
}

/** The mailbox's own ids of `names`; one it does not name is left out. */
async function wellKnownIds(reader: FolderReader, names: readonly string[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  for (const name of names) {
    const id = await reader.wellKnown(name);
    if (id !== null) ids.set(name, id);
  }
  return ids;
}

/**
 * The folders under `parent`, or the mailbox's top folders for null. Search
 * and hidden folders, Junk, Deleted Items, Drafts and Outbox are not offered.
 */
export async function outlookFolderPicker(account: ConnectorAccount, deps: PickerDeps, parent: string | null): Promise<Response> {
  const refused = refusal(account, deps);
  if (refused) return refused;
  if (parent !== null && !isOutlookFolderId(parent)) return json({ error: "parent must be a folder id" }, 400);
  const saved = chosenFolders(account) !== null;
  const read = await mailRead(account, deps, async (client) => {
    const reader = new FolderReader(client);
    const listed = await listOutlookFolders(client, parent);
    const names = await wellKnownIds(reader, parent === null || !saved ? OUTLOOK_SYNCABLE_FOLDERS : []);
    const gone = new Set((await wellKnownIds(reader, parent === null ? OUTLOOK_GONE_FOLDERS : [])).values());
    const chosen = currentFolders(account, names);
    const kinds = new Map([...names].map(([name, id]) => [id, name]));
    const folders = listed.folders.filter((f) => !gone.has(f.id))
      .map((f) => ({ id: f.id, name: f.name, children: f.children, kind: kinds.get(f.id) ?? null, selected: chosen.includes(f.id) }));
    const level = { parent, complete: listed.complete, folders, saved, left_out: leftOutFolders(account), max: MAX_MAIL_FOLDERS };
    if (parent !== null) return { ...level, selected: chosen.map((id) => ({ id })) };
    const stock = await folderStock(deps.storage.engine(), account, chosen);
    const selected = [];
    for (const id of chosen) {
      // The page may show a chosen folder before its branch of the tree is opened.
      const known = folders.find((f) => f.id === id)?.name;
      const folder = known === undefined ? await reader.folder(id) : null;
      selected.push({ id, name: known ?? (typeof folder === "object" && folder !== null ? folder.name : null), deleted: folder !== null && await reader.chosenPlace(id) === "gone", ...stock.folders.get(id)! });
    }
    return { ...level, selected, unplaced: stock.unplaced };
  });
  return read instanceof Response ? read : json(read);
}

/** Save `folders`, the whole set of folders read. */
export async function saveOutlookFolders(account: ConnectorAccount, deps: PickerDeps, body: Record<string, unknown> | null, by: AccountActor): Promise<Response> {
  const refused = refusal(account, deps);
  if (refused) return refused;
  if (!body || !Array.isArray(body.folders) || !body.folders.every(isOutlookFolderId)) return json({ error: "folders must be a list of mail folder ids" }, 400);
  if (body.left_out !== undefined && body.left_out !== "keep" && body.left_out !== "remove") return json({ error: "left_out must be keep or remove" }, 400);
  const chosen = [...new Set(body.folders as string[])];
  if (chosen.length > MAX_MAIL_FOLDERS) return json({ error: "too_many_folders", message: `At most ${MAX_MAIL_FOLDERS} mail folders.` }, 400);

  const looked = await mailRead(account, deps, async (client) => {
    const reader = new FolderReader(client);
    const names = await wellKnownIds(reader, OUTLOOK_SYNCABLE_FOLDERS);
    const had = new Set(currentFolders(account, names));
    for (const id of chosen.filter((f) => !had.has(f))) {
      const folder = await reader.folder(id);
      // A folder is stored by the id Graph itself gives it, never by a name.
      if (typeof folder === "string" || folder.id !== id || folder.hidden || await reader.place(id) !== "filed") return null;
    }
    return { names, had };
  });
  if (looked instanceof Response) return looked;
  if (looked === null) return json({ error: "unknown_folder", message: "Pick mail folders from the list. Junk, Deleted Items, Drafts, Outbox and the folders in them are never read." }, 400);

  return deps.storage.engine().transaction(async (tx) => {
    const before = await by.lock(tx);
    if (before === null) return json(ACCOUNT_NOT_FOUND, 404);
    const now = currentFolders(before, looked.names);
    if (now.length !== looked.had.size || now.some((id) => !looked.had.has(id))) {
      return json({ error: "account_changed", message: "The folders were changed meanwhile. Load the list again." }, 409);
    }
    const dropped = now.filter((id) => !chosen.includes(id)).length;
    if (dropped === 0 && chosen.length === now.length && chosenFolders(before) !== null) return json({ ok: true, folders: chosen, changed: false });
    if (dropped > 0 && body.left_out === undefined) {
      return json({ error: "left_out_required", message: "Say whether the mail stored from the folders you leave out stays or is removed.", dropped }, 400);
    }
    const change = await changeOutlookFolders(tx, before, { chosen, remove: body.left_out === "remove", names: looked.names }, new Date());
    // How many, never which.
    await by.audit(tx, { from: now.length, to: chosen.length, dropped: change.dropped.length, taken_back: change.back.length, left_out: dropped > 0 ? body.left_out : null });
    return json({ ok: true, folders: chosen, changed: true });
  });
}

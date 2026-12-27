/**
 * What one connected account reads, by route: the table behind
 * `/admin/api/connectors/accounts/:id/<path>` (admin-connectors.ts), which has
 * checked the account and says who saves.
 */
import type { ConnectorAccount } from "../core/connectors/accounts.ts";
import type { AccountActor } from "./connector-account-actions.ts";
import { previewLeavingOut, removeLeftOut } from "./connector-containers.ts";
import { confirmDriveScope, driveFolders, driveScope, saveDriveFolders, sharedDrivePicker } from "./connector-drive-pickers.ts";
import { confirmMicrosoftScope, microsoftFolders, microsoftScope, saveMicrosoftFolders, sharedChatListCache, teamsChatPicker } from "./connector-microsoft-pickers.ts";
import { outlookFolderPicker, saveOutlookFolders } from "./connector-outlook-folders.ts";
import { calendarPicker, githubRepoPicker, sharepointSitePicker, slackChannelPicker, type PickerDeps, type PickerSave } from "./connector-pickers.ts";

type Body = Record<string, unknown> | null;

export interface AccountRoute {
  /** GET; `parent` is the folder whose content is asked for. */
  read?: (account: ConnectorAccount, deps: PickerDeps, parent: string | null) => Response | Promise<Response>;
  /** POST. */
  save?: (account: ConnectorAccount, deps: PickerDeps, body: Body, by: AccountActor) => Promise<Response>;
  /** The save's audit row, after the caller's own prefix; absent, it changes nothing worth one. */
  audit?: string;
  /** The largest body, in bytes; absent, the caller's own cap. */
  bodyCap?: number;
}

/** Room for 200 folders, sites or drives by id, and as many unticked. */
const LIST_BODY = 128 * 1024;
/** Room for 2,000 chats or containers by id. */
const LONG_LIST_BODY = 512 * 1024;

/** A picker that lists and saves in one function, as a route. */
const pickerRoute = (audit: string, pick: (account: ConnectorAccount, deps: PickerDeps, save: PickerSave) => Promise<Response>, bodyCap = LIST_BODY): AccountRoute => ({
  read: (account, deps) => pick(account, deps, null),
  save: (account, deps, body, by) => pick(account, deps, { body, by }),
  audit, bodyCap,
});

export const PICKER_ROUTES: Readonly<Record<string, AccountRoute>> = {
  calendars: pickerRoute("calendars", calendarPicker),
  channels: pickerRoute("channels", slackChannelPicker),
  "sharepoint-sites": pickerRoute("sharepoint_sites", sharepointSitePicker),
  repos: pickerRoute("repos", githubRepoPicker),
  "shared-drives": pickerRoute("shared_drives", sharedDrivePicker),
  "teams-chats": pickerRoute("teams_chats", teamsChatPicker, LONG_LIST_BODY),
  "mail-folders": { read: outlookFolderPicker, save: saveOutlookFolders, audit: "mail_folders", bodyCap: LIST_BODY },
  "drive-folders": { read: (account, deps, parent) => driveFolders(account, deps, parent ?? "root"), save: saveDriveFolders, audit: "drive_folders", bodyCap: LIST_BODY },
  "drive-scope": { read: driveScope },
  "drive-scope/confirm": { save: confirmDriveScope, audit: "scope_deletions_confirmed" },
  "ms-folders": { read: microsoftFolders, save: saveMicrosoftFolders, audit: "ms_folders", bodyCap: LIST_BODY },
  "ms-scope": { read: microsoftScope },
  "ms-scope/confirm": { save: confirmMicrosoftScope, audit: "scope_deletions_confirmed" },
  "containers/preview": { save: previewLeavingOut, bodyCap: LONG_LIST_BODY },
  "containers/remove": { save: removeLeftOut, audit: "left_out_removed", bodyCap: LONG_LIST_BODY },
};

/** A connected, reconnected or disconnected account lists its sites, chats and repositories afresh. */
export function forgetListings(deps: Pick<PickerDeps, "siteCache" | "repoCache">, accountId: string): void {
  deps.siteCache?.forget(accountId);
  sharedChatListCache.forget(accountId);
  deps.repoCache?.forget(accountId);
}

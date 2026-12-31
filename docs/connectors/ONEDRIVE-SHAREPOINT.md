# How to connect OneDrive and SharePoint

This guide connects a Microsoft account's OneDrive, and the document libraries
of the SharePoint sites you choose, to Memrain. When you finish, every document
in them lands in the brain as one page per file, and edits and deletions follow
every 15 minutes.

Memrain asks Microsoft for read access only: it never creates, changes, moves,
shares or deletes a file. Every request it sends to Microsoft Graph is a read.

## What syncs

- **OneDrive** (service `onedrive`): every file in the connected account's own
  OneDrive, personal or work. Files other people shared with the account sit
  in their drives, not in this one, and are not read.
- **SharePoint** (service `sharepoint`): the document libraries of the sites
  you choose on the account's row (its `sharepoint_sites`
  setting), and nothing else.
  Without that list SharePoint reads no site at all; Memrain never walks the
  tenant's sites on its own. See [Choose the SharePoint sites](#5-choose-the-sharepoint-sites).
- **Documents** (PDF, Word, Excel and PowerPoint including the 97-2003
  `.doc`, `.xls` and `.ppt`, Outlook `.msg` messages, OpenDocument, RTF, HTML,
  CSV, Markdown and plain text) are downloaded and read by the same extractor as
  `memrain capture --file` and folder sources, with its caps
  (`MEMRAIN_FILE_EXTRACT_*`, [CONFIGURATION.md](../CONFIGURATION.md)). Office
  files in SharePoint are ordinary files: nothing is exported. A file is
  recognised by its type, or by its extension when Graph calls it
  `application/octet-stream`.
- **Left out without a trace:** folders, OneNote notebooks, images, audio,
  video and fonts.
- **Skipped with a reason** (not a failure, not held, no notice): any other
  file type (`unsupported_type`; `.zip` archives included), minified or
  generated code (`generated_code`; code a person wrote is read), a
  file over `MEMRAIN_FILE_EXTRACT_MAX_BYTES` (`oversize`), a file Microsoft
  flagged as malware (`malware`), and a password-protected or textless file
  (`extract_encrypted`, `extract_empty`; a scanned PDF has no text layer).
  Such a file cannot be read until it changes: it is not downloaded again
  while it stays the same, and is read again as soon as it changes. Generated
  code stored before 0.52.0 keeps its page; delete such a page by hand if you
  do not want it. A file
  whose text starts past an extraction cap (`extract_cut_short`) is read again
  once the cap is raised and the listing names it, like an `oversize` one.
  When an
  update teaches Memrain new file types, the drive is listed again on its
  next run, at the pace of a first sync (`MEMRAIN_CONNECTOR_BACKFILL_*`), and
  files skipped as `unsupported_type` or `extract_unsupported` are read then,
  unchanged. Each run
  counts them as `skipped`, and the reason stays on the account's item
  (`skipped: <code>: <reason>`).
- **Held with a reason**, one held item each on the account (the
  **Connected accounts** page counts them): a damaged file, an extraction that ran
  out of time, and one Graph refuses to read; these are tried again. A file that
  had a page and turns unreadable for one of the reasons above is held too, and keeps
  its page. A text longer than
  `MEMRAIN_FILE_EXTRACT_MAX_CHARS` is cut there and its page says so.
  A cut text never replaces a page that is clearly longer (by more than a tenth) or holds a whole text: the file
  is held (`page_shrink_refused`) and its page stays.
- **Changes.** Each drive and each library is read with Graph's delta query
  and keeps its own cursor. The first run lists the whole drive; later runs
  read only what changed. A large drive is listed over several runs, and each
  of them reads what changed first. A file that did not change is not
  downloaded again.
- **Deletions.** A file Graph reports deleted (or moved out of the drive) is
  soft-deleted from the brain (recoverable with `page_restore` until the
  purge). Many at once are [checked one by one](./ENABLE.md#when-items-disappear-at-the-service)
  first. Once a week, and whenever Graph says the stored delta token is no
  longer valid (`410 Gone` with a resync code), the drive is listed again from
  the start, and Memrain asks about any stored file that complete listing did
  not include. In your OneDrive, a file Microsoft then does not find was
  deleted, and its page goes. In SharePoint the same answer can also mean that
  your access was taken away, so the page stays until you choose **Keep them**
  or **Remove** on the account. Any other error leaves the cursor where it was and the run is
  tried again. A held file (refused, or one Memrain no longer reads) keeps
  its page while the listing still includes it; once a complete listing no
  longer does, Memrain asks about it like any other file. Held files are counted as
  `items_held` on the account.
- **Pages.** One page per file at `drive/<account hash>/<file hash>`, keyed by
  the drive and item id, so a renamed or moved file keeps its page. The page
  carries the file's name, type, last modified time and its OneDrive or
  SharePoint link; its compiled truth records the same (`name`, `mime_type`,
  `modified_time`, `web_view_link`, `drive_id`). **Open in OneDrive** or **Open
  in SharePoint** opens the file
  ([who sees it](./ENABLE.md#the-link-back-to-the-original)). Pages do not expire: they stay
  while the file exists upstream (`MEMRAIN_CONNECTOR_RETENTION_DAYS_FILE`
  sets a window if you want one). A page cannot be renamed by hand, so a later
  deletion upstream still finds it.

File text is outside text, like mail: anyone who can put a file in the drive
or library can put words in it. It goes through the secret scan (credentials
redacted), quarantine and write gate like every connector item, its pages are
marked `external` trust, and a drive source is never federated.

**Downloads.** Graph answers a file's `/content` with a redirect to a
short-lived, pre-authenticated URL on a Microsoft storage host
(`*.sharepoint.com`, or for a personal OneDrive `*.1drv.com`,
`*.livefilestore.com` or `*.microsoftpersonalcontent.com`). Memrain follows it
once, over https, only to those hosts, and **without** the Graph access token:
the token is only ever sent to `graph.microsoft.com`. A redirect anywhere else
is not followed and the file is retried on the next run.

## Prerequisites

- Connectors are on: [ENABLE.md](./ENABLE.md) steps 1 to 4.
- The Microsoft app from [MICROSOFT.md](./MICROSOFT.md) Part 1, saved in
  Memrain. OneDrive and SharePoint use the same app as Outlook and Teams.

## What Memrain asks for

| Service | Delegated permission | Why |
|---|---|---|
| every connect | `openid`, `email`, `offline_access`, `User.Read` | To learn which account connected and keep access |
| `onedrive` | `Files.Read.All` | To read the files of the account's OneDrive |
| `sharepoint` | `Sites.Read.All` | To resolve the listed sites and read their document libraries |

Each is asked for only when you tick that service on the connect form. An
Outlook mail, calendar or Teams connect never asks for either. Microsoft
answers every grant with all the permissions the user ever consented to for
the app, so an Outlook grant may come back carrying `Files.Read.All`; Memrain
accepts it, since it did not ask, and that account still reads only its own
service.

`Sites.Read.All` lets the signed-in user's token read every site that user
can open; Memrain itself reads only the sites you list. Both permissions are
read-only. Personal Microsoft accounts have no SharePoint; use `onedrive` only.

## Steps

### 1. Add the permissions to the app

In the [Microsoft Entra admin center](https://entra.microsoft.com), open
**Identity > Applications > App registrations**, then your Memrain app, then
**API permissions > Add a permission > Microsoft Graph > Delegated
permissions**. Add:

- `Files.Read.All`, for OneDrive;
- `Sites.Read.All`, for SharePoint.

Add only the ones you will connect. Do not add any `ReadWrite` permission.

### 2. Grant admin consent where the tenant requires it

Many work tenants do not let users consent to `Files.Read.All` or
`Sites.Read.All` themselves. If yours does not, an administrator chooses
**Grant admin consent for <organization>** on the same **API permissions**
page (or approves the request from the admin consent workflow). Without it the
connect stops with `admin_consent_required`.
[MICROSOFT-IT-REQUEST.md](./MICROSOFT-IT-REQUEST.md) is a request you can adapt
for your IT administrator. A personal account consents for itself. On a team
brain, the owner approves the app for the whole organization from the admin
console instead ([MICROSOFT.md Part 5](./MICROSOFT.md#part-5-approve-memrain-for-your-organization)).

### 3. Register a drive source

```bash
docker exec deploy-memrain-1 bun run src/cli.ts sources register my-files --kind drive --path-prefix drive/
```

The form offers OneDrive and SharePoint only for a source of kind
`drive` (migration 203). One account can carry both services into one source,
or use one source each. OneDrive is the account's own files; SharePoint is the
company's sites, which you choose after connecting ([step 5](#5-choose-the-sharepoint-sites)).

### 4. Connect and turn sync on

1. Open **Connected accounts**, tab **Add account**.
   Under **Files**, tick **OneDrive**, **SharePoint libraries** or both, pick
   the drive source under **Save into**, and choose the button, which names what
   will be read (**Connect OneDrive**, **Connect SharePoint** or **Connect
   OneDrive and SharePoint**). Neither is ticked for you: SharePoint asks for
   `Sites.Read.All`, which many work tenants keep for an administrator and a
   personal account cannot use. With one ticked, the form says the other is left out.
2. Sign in and allow the permissions shown.
3. Choose **Finish connecting**, then **Turn sync on**. Nothing is read before
   that.

To add the other service later, choose **Add OneDrive** or **Add SharePoint**
on the account's row. It asks Microsoft for both permissions in one grant and
adds the service to the same account: the account keeps the service it had,
its chosen sites and its sync position, and its sync stays on or off as it was.
Connecting again from the form into the same source with the same Microsoft
account does the same, and the form says so. Signing in there as another
account adds a second account beside the first.

A connect never removes OneDrive or SharePoint from an account. If Microsoft no
longer grants the permission of a service the account already reads (its
consent was withdrawn), the connect is refused with `service_not_granted` and
nothing changes; use the row's **Add** action, which asks for every service the
account reads. To stop a service, disconnect the account (and delete its data
if you want the pages gone), then connect again with only the service you want.

If the account was connected before you added the permissions, connect it
again with the service ticked: an earlier grant does not carry them.

### 5. Choose the SharePoint sites

Choose **SharePoint sites** on the account, under **Manage** on **Connected
accounts**. The
list is what Microsoft's site search (`GET /sites?search=*`) finds with the
account's own access, up to 200 sites. Tick the sites whose document libraries
should be read and choose **Save sites**: only the sites you tick are read, at
most 50. Saving with nothing ticked reads no site. The button shows only while
the account is connected and connectors are on.

When Microsoft finds more than 200 sites, the picker says the list is
incomplete. A site already selected that the list does not show appears under
**Selected, not in the current list** and stays selected until you untick it
there; saving never drops it on its own.

Every run resolves the chosen sites to their document libraries again, so a
library added to a chosen site is picked up. A chosen site Graph no longer
finds is skipped with a warning in the log. Unticking a site stops its sync.
Choose whether the pages already synced from it stay or are removed
([how that works](./ENABLE.md#leave-something-out-of-an-account)).

For automation, the picker writes the account setting `sharepoint_sites`
(its `config`), the list of sites whose document libraries are read. Each
entry is either a site URL on your tenant, such as
`https://contoso.sharepoint.com/sites/Finance` (the site itself, not a
library or a file inside it; `https://contoso.sharepoint.com` is the root
site), or a Graph site id
(`contoso.sharepoint.com,<site collection id>,<web id>`). Anything else is
ignored, and at most 50 sites are read. The picker shows a site as ticked when
the list names it by either form, and saves Graph site ids. A site the search
does not list cannot be picked; saving replaces the whole list.

With `connector_sync` enabled ([ENABLE.md](./ENABLE.md) step 6), the first
sync starts within 15 minutes. A new drive fills gradually over a day or
more, so the database takes it evenly: until its first full listing is
through, each run stores at most 100 files
(`MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN`) and the account at most 2,000 a
day (`MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY`), and a run waits while more
than 300 jobs are queued (`MEMRAIN_CONNECTOR_BACKPRESSURE_QUEUE`). A
5,000-file drive takes about three days. After that, changes sync at the
normal caps: `MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN` files (500) per run and the
account's daily item cap (5,000). Each run carries on from the page the last
one stopped at. OneDrive and each SharePoint library still in its first
listing share those caps in equal turns, so a large OneDrive does not hold
the libraries back until it is through.

The site list is fetched only when the picker opens, and kept for 10 minutes
per account. A sync never lists sites: it reads only the ones saved.

### Leave folders out

You can leave out up to 200 folders of OneDrive and of the libraries of your
chosen sites (account setting `ms_excluded_folders`). Everything inside a folder
you leave out goes with it.

1. Open **Manage** on the account on **Connected accounts** and choose **Folders to leave out**.
   Choose OneDrive or a library, then browse to the folder.
2. Tick the folders to leave out and save. Memrain lists the drives again.
3. When that is done, the same place shows how many stored files the change
   removes. Nothing is removed until you confirm that number.

Until you confirm, those files stay in search. To keep them, untick the folder
and save. A folder you take back is listed and read again. A file moved into a
left-out folder leaves the brain the same way as one you deleted, and one moved
out of it is read. No file of the account is read for facts until its drive was
listed under the new choice.

If a chosen site no longer exists at Microsoft and had a folder left out, untick
that site. Until you do, the count does not appear and facts stay paused.

## Turning it off

OneDrive and SharePoint are off until all of these hold: connectors are on
(`MEMRAIN_CONNECTORS_ENABLED=1`), a drive source exists, an account is
connected to it with the service ticked, and its sync is turned on.

To stop them, choose **Turn sync off** on the account.
`MEMRAIN_CONNECTORS_ENABLED=0` stops every connector. Disconnecting deletes the
stored token; withdraw the consent itself at Microsoft
([MICROSOFT.md](./MICROSOFT.md#withdrawing-access)). Pages already synced stay
in the brain unless you also delete the account's data (**Delete its data…**).

## Verification

After the first clean run the account reads **Syncing** with a recent **Last
sync**, and `connectors status` lists it with `last run success`:

```bash
docker exec deploy-memrain-1 bun run src/cli.ts connectors status
```

Search the brain for a sentence from one of your documents.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Connect stops with `admin_consent_required` | The tenant keeps consent for these permissions with an administrator | [Step 2](#2-grant-admin-consent-where-the-tenant-requires-it), then connect again |
| SharePoint account syncs, but nothing arrives | No site is ticked (`sharepoint_sites` is empty), or it lists a library or file URL instead of the site | [Step 5](#5-choose-the-sharepoint-sites) |
| **SharePoint sites** says Microsoft refused to list sites | The grant lacks `Sites.Read.All` | Connect again with **sharepoint** ticked |
| Runs stop `forbidden` right away | The grant lacks `Sites.Read.All` or `Files.Read.All` (connected before the permission was added) | Connect again with the service ticked |
| Connect stops with `service_not_granted` | Microsoft no longer grants the permission of a service the account already reads | **Add OneDrive** or **Add SharePoint** on the account's row, and allow every permission shown |
| Files fail with `download_host` | Graph redirected a download to a host Memrain does not know | Report it; the files are tried again on every run |

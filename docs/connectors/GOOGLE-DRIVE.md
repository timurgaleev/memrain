# How to connect Google Drive

This guide connects a Google Drive to Memrain. When you finish, every
document the Google account can read lands in the brain as one page per file,
and edits, deletions and lost access follow every 15 minutes.

Memrain asks Google for read access only: it never creates, changes, moves,
shares or deletes a file. Every request it sends to Drive is a read.

## What syncs

- **Which files.** Everything the connected account can open: its own drive,
  files shared with it, and the shared drives it is a member of. To read only
  some shared drives, see [Limit shared drives](#limit-shared-drives-optional).
- **Google Docs and Slides** are exported as plain text; **Google Sheets** as
  a workbook, read sheet by sheet under `## Sheet: <name>` (a CSV export
  would keep only the first sheet).
- **Uploaded documents** (PDF, Word, Excel and PowerPoint including the
  97-2003 `.doc`, `.xls` and `.ppt`, Outlook `.msg` messages, OpenDocument,
  RTF, HTML, CSV, Markdown and plain text) are downloaded and read by the same
  extractor as `memrain capture --file` and folder sources, with its caps
  (`MEMRAIN_FILE_EXTRACT_*`, [CONFIGURATION.md](../CONFIGURATION.md)).
- **Left out without a trace:** folders, shortcuts, Google Forms, Sites,
  Drawings and Maps, images, audio, video and fonts.
- **Skipped with a reason** (not a failure, not held, no notice): any other
  file type (`unsupported_type`), minified or generated code
  (`generated_code`; code a person wrote is read), a file over
  `MEMRAIN_FILE_EXTRACT_MAX_BYTES` (`oversize`), one whose owner blocked
  downloads (`download_refused`), a document Google will not export because
  it is too large (`export_too_large`), and a password-protected or textless
  file (`extract_encrypted`, `extract_empty`; a scanned PDF has no text
  layer). Such a file cannot be read until it changes: it is not downloaded
  again while it stays the same, and is read again as soon as it changes.
  Generated code stored before 0.52.0 keeps its page; delete such a page by
  hand if you do not want it.
  A file whose text starts past an extraction cap (`extract_cut_short`) is
  read again once the cap is raised and the listing names it, like an
  `oversize` one.
  When an update teaches Memrain new file types, the drive is listed again
  on its next run, at the pace of a first sync (`MEMRAIN_CONNECTOR_BACKFILL_*`),
  and files skipped as `unsupported_type` or `extract_unsupported` are read
  then, unchanged.
  Each run counts them as `skipped`, and the reason stays on the account's
  item (`skipped: <code>: <reason>`).
- **Held with a reason**, one held item each on the account (the
  **Connected accounts** page counts them): a damaged file, an extraction that ran
  out of time, and a refusal by Google; these are tried again. A file that had a
  page and turns unreadable for one of the reasons above is held too, and keeps its
  page.
- **Deletions.** A file you move to the bin is soft-deleted from the brain
  (recoverable with `page_restore` until the purge); many at once are
  [checked one by one](./ENABLE.md#when-items-disappear-at-the-service)
  first. Every sync reads the changes first, also while a large drive is
  still being listed. Once a week the whole drive is listed again; files that
  did not change are not downloaded again. Memrain asks about each file Google no
  longer lists. Google gives the same "not found" for a file deleted for good
  and for one no longer shared with the account, so such a page stays until
  you choose **Keep them** or **Remove** on the account.
  When Google marks a listing incomplete (`incompleteSearch`, which can
  happen across many shared drives), nothing it left out is deleted: the
  files it returned are synced, a warning is logged, and the listing is tried
  again a day later. A held file (refused, or one Memrain no longer reads)
  keeps its page while Google still lists it; once a complete relist no
  longer does, Memrain asks about it like any other file. Held files are counted as
  `items_held` on the account. A plain-text file or exported document longer than `MEMRAIN_FILE_EXTRACT_MAX_CHARS` is cut there and its page says
  so. A cut text never replaces a page that is clearly longer (by more than a tenth) or holds a whole text: the
  file is held (`page_shrink_refused`) and its page stays.
- **Pages.** One page per file at `drive/<account hash>/<file hash>`, keyed by
  the file id, so a renamed or moved file keeps its page. The page carries
  the file's name, type, last modified time and Google link, and its compiled
  truth records the same (`name`, `mime_type`, `modified_time`,
  `web_view_link`, `drive_id`). **Open in Google Drive** opens the file
  ([who sees it](./ENABLE.md#the-link-back-to-the-original)). Drive pages do not expire: they stay while
  the file exists upstream (`MEMRAIN_CONNECTOR_RETENTION_DAYS_FILE` sets a
  window if you want one).

Drive text is outside text, like mail: anyone who can share a file with the
account can put words in it. It goes through the secret scan (credentials
redacted), quarantine and write gate like every connector item, its pages
are marked `external` trust, and a drive source is never federated.

## Prerequisites

- Connectors are on: [ENABLE.md](./ENABLE.md) steps 1 to 4.
- The Google OAuth client from [GOOGLE.md](./GOOGLE.md) steps 1 to 6. Drive
  uses the same Google Cloud project and client as Calendar and Gmail.

## What Memrain asks for

| Scope | Why |
|---|---|
| `openid`, `email` | To learn which Google account connected |
| `https://www.googleapis.com/auth/drive.readonly` | To list and read the files the account can open |

`drive.readonly` is asked for only when you connect a drive source. A
Calendar or Gmail connect or reconnect never asks for it, even once Drive is
connected. Google merges every scope you granted one client into each new
grant, so such a grant may still come back carrying `drive.readonly`; Memrain
accepts it, since it did not ask for it, and the account still reads only its
own service. The Drive connect, for its part, also asks for the read-only
scopes your other Google accounts already hold, so its grant matches the
request exactly.

`drive.readonly` is a **restricted** scope in Google's terms, like
`gmail.readonly`: an app in production needs Google's verification and a
security assessment, and an app left in **Testing**, used only by you and
your test users, does not. Keep the app in Testing, or use an **Internal**
app in a Workspace organization ([GOOGLE.md](./GOOGLE.md),
[the 7-day reconnect](./GOOGLE.md#the-7-day-reconnect)).

## Steps

### 1. Turn on the Google Drive API

In the same Google Cloud project as your client, open **APIs & Services >
Library**, search for **Google Drive API**, open it and choose **Enable**.
Without it the connect works but every sync fails with `accessNotConfigured`.

### 2. Add the scope to the consent screen

Open **Google Auth platform > Data Access**, choose **Add or remove scopes**,
add `.../auth/drive.readonly` (filter by "drive.readonly") and save. The
account you connect must be a test user (**Audience > Test users**) while the
app is External and in Testing.

### 3. Register a drive source

```bash
docker exec deploy-memrain-1 bun run src/cli.ts sources register my-drive --kind drive --path-prefix drive/
```

The form only offers sources of the kind a service writes into, so Drive has
nowhere to go without one. The `drive` kind needs migration 203.

### 4. Connect and turn sync on

1. Open **Connected accounts**, tab **Add account**.
   In the **Google** panel choose **Google Drive**, pick the drive source under
   **Save into** and choose **Connect Google**.
2. Sign in with the test user and allow read access to Drive.
3. Choose **Finish connecting**, then **Turn sync on**. Nothing is read
   before that.

If Calendar or Gmail were connected before Drive was added to the consent
screen, nothing else needs doing: their accounts keep their own grant.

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
one stopped at. When Google no longer takes the listing's page token, the
listing starts over; files stored before count toward no cap then. If it
starts over three times in a row without getting further, the run ends with
`listing_stalled` and the account shows it with the reason.

### Limit shared drives (optional)

By default the account reads every shared drive it is a member of, including
ones added later. To read only some, choose **Shared drives** on the Drive
account, under **Manage** on **Connected accounts**. The
list is what Google's `drives.list` returns with the account's own access, up to
200 drives. Pick **Only the ticked shared drives**, tick the ones to read and
choose **Save shared drives**:

- **Every shared drive** (the default): no list is saved, and new shared
  drives are read as the account joins them.
- **Only the ticked shared drives**: only those are read, at most 200. With
  none ticked, no shared drive is read.

When Google lists more than 200 shared drives, the picker says the list is
incomplete. A drive already selected that the list does not show appears under
**Selected, not in the current list** and stays selected until you untick it
there; saving never drops it on its own.

Either way the account's own drive and files shared with it directly are
always read. The button shows only while the account is connected and
connectors are on. The choice is stored as the account setting
`shared_drives` (shared drive ids; unset or `null` reads every shared drive,
an empty list none). When you leave a shared drive out, choose whether its files
stay in the brain or are removed
([how that works](./ENABLE.md#leave-something-out-of-an-account)).

### Leave folders out (optional)

Choose **Folders to leave out** on the Drive account to browse the folder tree from My
Drive and tick **Don't index** on up to 200 folders (setting
`drive_excluded_folders`). A file is left out when every folder it sits in lies
under a ticked one; a file also placed in a folder that is read stays. While
folders are ticked, any file whose folders Google does not let
Memrain read is not fetched: it is held until they can be read, and the page it
already had stays. Saving a
changed set lists the drive again. The files that listing no longer shows are
held, nothing is deleted, and the picker shows their count with a **Delete**
button that confirms only that change. Held files stay in search until you
confirm their removal; to keep them, untick the folder. Only that confirm, or
unticking the folder and saving, settles them: the account's general
held-deletion confirm and keep leave them as they are. Saving again before the
next sync has deleted them replaces the change, an earlier confirm included:
the new relisting holds what is still left out, and an unticked folder's files
stay.

## Turning it off

Drive is off until all of these hold: connectors are on
(`MEMRAIN_CONNECTORS_ENABLED=1`), a drive source exists, an account is
connected to it and its sync is turned on.

**To stop Drive alone, choose Turn sync off on the Drive account; do not
disconnect it.** `MEMRAIN_CONNECTORS_ENABLED=0` stops every connector.
Disconnecting revokes the token at Google, and Google revokes a grant as a
whole: a Calendar or Gmail of the same Google account connected with the same
client turns `needs_reconnect` too ([GOOGLE.md](./GOOGLE.md#disconnecting)).
Pages already synced stay in the brain unless you also delete the account's
data (**Delete its data…**).

## Verification

After the first clean run the account reads **Syncing** with a recent
**Last sync**, and `connectors status` lists it with `last run success`:

```bash
docker exec deploy-memrain-1 bun run src/cli.ts connectors status
```

Search the brain for a sentence from one of your documents.

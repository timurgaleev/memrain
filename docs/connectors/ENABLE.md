# How to turn on connectors

This guide takes a running Memrain from "connectors off" to syncing your
calendar, mail and meetings into the brain: Google Calendar, Gmail, Outlook
mail and calendar (Microsoft 365 or a personal Microsoft account), Slack
channels, and Fireflies. It lists the switches
in the order they must be thrown. Each one is safe alone, and nothing is
fetched from a provider until every one of them is in place.

A brand-new install starts with the last three of these four gates open and a
$1.00 daily limit; an existing install keeps its settings. The connector key
and the connected account are always yours to add. All four gates must be open
for a sync run:

| Gate | Where it lives | What happens while it is closed |
|---|---|---|
| Connector key (`MEMRAIN_CONNECTOR_KEK`) | Secrets Manager, fetched into `deploy/.secrets/memrain.env` | Connectors stay closed; `memrain doctor` says why |
| `MEMRAIN_CONNECTORS_ENABLED=1` | `runtime_config` (`memrain config set`) | No account is connected, synced or queued |
| `MEMRAIN_DAILY_BUDGET_USD` | `runtime_config` (admin panel, **System → All settings**, or `memrain config set`) | Paid daemons, `connector_sync` included, never start (`no_brain_cap`) |
| `MEMRAIN_DAEMONS=1` and `connector_sync` enabled | `runtime_config`, then `memrain daemons enable` | Nothing schedules a sync |

## Prerequisites

- A deployed stack that is healthy on the current release:
  `memrain auth doctor` and `/health` are clean.
- `MEMRAIN_PUBLIC_URL` is set (bootstrap writes it from your domain). Google
  and Microsoft send you back to an address built from it, and the connect
  flow refuses to start without it.
- Shell access to the host (SSM Session Manager) and an AWS profile that can
  run `terraform plan` against the stack's S3 state, from your private ops
  directory (the one with the filled `backend.hcl` and `terraform.tfvars`).

The commands below run on the host from `/opt/memrain` unless they start with
`terraform` or `aws` on your machine. `memrain` means
`docker exec deploy-memrain-1 bun run src/cli.ts`.

## Steps

### 1. Check the starting point

```bash
docker exec deploy-memrain-1 bun run src/cli.ts doctor
```

The `connector-accounts` line should read
`connectors are off (MEMRAIN_CONNECTORS_ENABLED is not set)`. Fix anything else
doctor flags before you go on.

### 2. Create the connector key

Follow [KEY.md](./KEY.md): create the secret with terraform (shown as a plan,
applied only after you agree to it), put 32 random bytes in it, then fetch it:

```bash
bash deploy/secrets/fetch-secrets.sh    # prints "[secrets] connector key fetched"
bash deploy/deploy.sh
```

Doctor still says connectors are off: it checks the key only once the switch
in the next step is on.

### 3. Turn connectors on

```bash
docker exec deploy-memrain-1 bun run src/cli.ts config set MEMRAIN_CONNECTORS_ENABLED 1
docker restart deploy-memrain-1
docker exec deploy-memrain-1 bun run src/cli.ts doctor     # connector-accounts: connectors on, no account connected
```

If doctor says `connectors requested but closed: <reason>` instead, the key did
not load; the reason names the problem (see Troubleshooting).

The setting is stored in the database, so it survives the `.env` rewrite that
every bootstrap run does, and it is read at start-up, hence the restart.
`deploy.sh` is not enough here: it leaves an unchanged container running, so the
process would never read the new setting. It
is deliberately not in the compose `environment:` allowlist: an entry there,
even an empty one, would hide the stored setting. With it on, the
**Connected accounts** page in the admin panel opens and you can store OAuth clients and
connect accounts. Nothing syncs yet.

### 4. Set the brain-wide daily budget

`connector_sync` embeds every new page it writes, so it is a paid daemon, and
paid daemons do not run at all without a brain-wide cap. Set the cap in the
admin panel under **System → All settings**, or in the container, then restart
Memrain (the panel's **Restart Memrain**, or `docker restart deploy-memrain-1`):

```bash
docker exec deploy-memrain-1 bun run src/cli.ts config set MEMRAIN_DAILY_BUDGET_USD 1.00
docker restart deploy-memrain-1
docker exec deploy-memrain-1 bun run src/cli.ts config get MEMRAIN_DAILY_BUDGET_USD   # -> 1.00
```

`1.00` covers the whole brain, not only connectors: every paid call in a UTC
day counts against it. Pick a value you are happy to spend on a bad day.

> Before 0.47.0 this cap lived in the host `.env`. If `config set` refuses it
> as set by the environment, run the one-time import in
> [UPGRADING.md](../../UPGRADING.md) first.

### 5. Connect your accounts

Each connector writes into a source of its own kind, never into a source that
holds your notes: retention and upstream deletes only ever run in such a
source. The form offers only sources of the right kind, and offers to add one
when there is none. To register them yourself first (the id and prefix are yours
to choose):

```bash
docker exec deploy-memrain-1 bun run src/cli.ts sources register me-calendar --kind calendar --path-prefix calendar/
docker exec deploy-memrain-1 bun run src/cli.ts sources register me-mail --kind mailbox --path-prefix mail/        # Gmail
docker exec deploy-memrain-1 bun run src/cli.ts sources register me-meetings --kind meeting --path-prefix meeting/   # Fireflies
docker exec deploy-memrain-1 bun run src/cli.ts sources register team-chat --kind chat --path-prefix chat/           # Slack
```

Then connect the account in the admin panel: **Connected accounts**, tab **Add
account**. **All accounts** lists each one with its state and last sync, and
**Providers** holds your own OAuth apps. The guides below go through it service
by service.

Last, let your agents read it. A new source enters no token's or OAuth
client's read set on its own, and Memrain never widens one for you. Once the
source holds pages and no live credential reads it, the **Connected accounts**
page shows a banner for it: "No app can read <source> (<N> documents).", with
an unticked box for each key and app you hold. Tick the ones that
should read it, press **Preview** to see each read set before and after, then
**Apply** (a passkey step-up when you have one). Apply changes every ticked
credential or none: if one changed since the preview, nothing is applied and you
preview again. **Hide this warning** marks a source you
mean no agent to read, and the banner goes; the page lists such sources under
**Hidden warnings**, with **Show the warning again**. The same warning shows in `memrain doctor`
(`unread-sources`) and as the `source_unread` notification.

From the command line instead: add the source to an OAuth client's read set
with `rescope-client`, preview with `--dry-run` (only the read set should
change), then run the same command without it:

```bash
docker exec deploy-memrain-1 bun run src/cli.ts auth rescope-client <client_id> --source <its write source> \
  --federated-read <its current read sources>,me-calendar --dry-run
```

For a personal access token, `set-read-sources` replaces the whole read set:
list every source it reads today and add the new one at the end, then check
that `before` and `after` differ only by `me-calendar` before you run it
without `--dry-run`:

```bash
docker exec deploy-memrain-1 bun run src/cli.ts auth permissions <token-name> set-read-sources <current read sources>,me-calendar --dry-run
```

- Google Calendar: [GOOGLE.md](./GOOGLE.md) (a Google Cloud OAuth client of
  your own, then the Connect button).
- Gmail: [GMAIL.md](./GMAIL.md) (the same Google client, the Gmail API turned
  on, and a `mailbox` source).
- Outlook mail and Outlook calendar: [MICROSOFT.md](./MICROSOFT.md) (a
  Microsoft Entra app of your own, and a `mailbox` and a `calendar` source of
  their own, not the Google ones, each connected on its own).
- Slack: [SLACK.md](./SLACK.md) (a Slack app of your own, then the Connect
  button or its pasted bot token, and a `chat` source).
- Teams chats and meeting transcripts: [MICROSOFT.md](./MICROSOFT.md), Part 4
  (three more permissions on the same Entra app, one of them with admin
  consent, and a `chat` and a `meeting` source).
- Fireflies: [FIREFLIES.md](./FIREFLIES.md) (an API key).
- GitHub: [GITHUB.md](./GITHUB.md) (a fine-grained personal access token, and a
  `github` source).

Everything a connector writes is text from outside the brain: anyone can put
words in a meeting title or a transcript. It passes the write gate for outside
sources (`MEMRAIN_WRITE_GATE_EXTERNAL`, `flag` by default), and text that reads
like instructions to an AI is stored marked and read back inside a stronger
frame, never acted on.

### 6. Start the scheduler and enable `connector_sync`

```bash
docker exec deploy-memrain-1 bun run src/cli.ts config set MEMRAIN_DAEMONS 1
docker restart deploy-memrain-1
docker exec deploy-memrain-1 bun run src/cli.ts daemons enable connector_sync
docker exec deploy-memrain-1 bun run src/cli.ts daemons status
```

`status` lists `connector_sync` as enabled and paid. It runs every 15 minutes
for each source that has an enabled, active account, and skips quiet hours. To
enable it for one source only, add `--source <id>`.

### 7. Check the caps

Three caps apply to every sync run, and the lowest one wins:

| Cap | Default | Change it with |
|---|---|---|
| Brain-wide, per UTC day | none (step 4 set it) | `memrain config set MEMRAIN_DAILY_BUDGET_USD 2`, then restart |
| `connector_sync`, all sources, per day | `$5` | `memrain config set --force MEMRAIN_DAEMON_CONNECTOR_SYNC_MAX_USD_PER_DAY 2`, then `docker restart deploy-memrain-1` |
| One account, per day | `$1.00` and 5,000 items | the account's own settings |

A run also stops after 500 items (`MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN`) and
picks up where it stopped on the next run. Each page asked of a provider is
sized to fit in one run, so a lower cap makes a backfill take more runs
instead of reading the same first page again every run. A newly connected
source fills gradually over a day or more: while a stream is in its first
listing, a run takes at most 100 items from it
(`MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN`) and the account at most 2,000 a
day (`MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY`), and a run skips that first
listing while more than 300 jobs wait in the queue
(`MEMRAIN_CONNECTOR_BACKPRESSURE_QUEUE`). Changes and deletions of sources
already synced are not slowed down. Every one of these is described in
[CONFIGURATION.md](../CONFIGURATION.md).
What happens to pages whose items disappear is
[further down](#when-items-disappear-at-the-service).

### 8. Watch the first two days

Look at these at least daily for 48 hours before you rely on the data:

```bash
docker exec deploy-memrain-1 bun run src/cli.ts doctor             # connector-accounts, connector-health, spend-wallet
docker exec deploy-memrain-1 bun run src/cli.ts connectors status  # every account: state, last clean sync, last run
docker exec deploy-memrain-1 bun run src/cli.ts daemons status
docker exec deploy-memrain-1 bun run src/cli.ts spend --days 2     # where the money went, against the daily caps
```

`connectors status --json` prints the same, with each account's last run
(status, stop reason, HTTP status, counts) for a script to read.

## How far back an account goes

Every account that reads by date has a **How far back** row under **Manage** on
the **Connected accounts** page: mail, calendars, Slack, Teams chats and
transcripts, and Fireflies. Drives, contacts and GitHub read everything that is
there, so they have no such row.

Choose **Change** to go further back or less far:

- **Further back** loads the older items from the next sync on, newest first,
  after the new ones and inside the daily limit for a first load
  (`MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY`) and the account's own daily limits. It
  asks for your passkey.
- Items are deleted once they are older than Memrain keeps them, so a longer
  history also keeps this one account's items for that long. The dialog says so
  before you start. That time wins over **How long we keep things** for this
  account only, and choosing a shorter history later does not shorten it.
- **Less far** stops loading older items and deletes nothing.
- For Gmail and Outlook mail, Memrain counts the older mail first and shows what
  making it searchable costs. The other services cannot be counted without reading them,
  so there the daily limits are what bounds the cost.

What a service itself does not hand out stays out, whatever you choose: Slack's
free plan hides messages older than 90 days, and Microsoft offers a meeting's
transcript only until the meeting expires.

## Leave something out of an account

You choose what each account reads, under **Manage** on its row on the
**Connected accounts** page.

| Account | What you can leave out |
|---|---|
| Google Calendar, Outlook calendar | Any calendar but the main one |
| Outlook mail | Mail folders: only the ones you choose are read, at most 30 ([Outlook folders](./MICROSOFT.md#choose-the-outlook-mail-folders)) |
| Google Drive | Shared drives, and folders |
| OneDrive, SharePoint | Folders ([how](./ONEDRIVE-SHAREPOINT.md#leave-folders-out)); for SharePoint also whole sites |
| Teams chats | Single chats ([how](./MICROSOFT.md#leave-teams-chats-out)) |
| Slack | Channels, or conversations of your own Slack |
| GitHub | Repositories |

Gmail, contacts, Teams transcripts, Fireflies, VoiceNotes and Telegram have
nothing of this kind to leave out. A Teams transcripts account finds its
meetings through your main calendar, whatever you chose on the calendar account.

**What happens to the pages already stored.** When you leave out a calendar,
chat, channel, site, repository or shared drive, you choose:

- **Keep** (the default): the pages stay in search. Nothing new is read. They stay as long as your other pages do.
- **Remove**: you see how many pages go, and exactly that many are removed. If
  the number changed since you looked, nothing is removed and you see the new
  number. A page that also comes from something the account still reads stays.

You can keep the pages now and remove them later. Removed pages can be brought
back for 30 days. Choosing the same thing again brings them back too, and reads
its history again within the account's daily limits, so a large one takes
several syncs.

Outlook mail folders ask the same question but remove at the next syncs, not at
once. Folders in Google Drive, OneDrive and SharePoint work in two steps: the
drive is listed again first, then you see how many files that removes and
confirm it.

A SharePoint site needs one sync after this update before its pages can be
removed. A site you left out before the update has to be chosen again and
synced once first.

**Facts.** The pages of a chat, channel, site or shared drive you leave out are
not read for facts, even when you keep them. Calendars and GitHub are never read
for facts. Outlook mail is the exception: mail of a folder you left out and kept
can still be read. Facts already saved from kept pages stay. Facts read from
pages you remove go with them.

## The link back to the original

A page that came from an account links back to where it came from: **Open in Gmail**,
**Open in Slack**, **Open in Google Drive**. You see the link on the page, beside each search
result and each source of an answer in **Ask**, and on the page of a morning digest item.
Your AI app gets it as `source_url` on the results of `search`, `query` and `page_get`.

Who gets it depends on what it opens:

- **Mail, chats, calendars and meetings:** only you. The link opens in your own mailbox or
  calendar and names your address. You get it in the admin and through your own tokens and
  connected apps.
- **Files and GitHub:** every token that may read the page. Google, Microsoft or GitHub then
  checks who opens it, as always.
- A worker's token (`memrain auth worker`) and an app connected with an enrollment code get
  the links of files and GitHub only. If the enrolled app is yours, bind it with
  `memrain member bind <id> --enrollment <enrollment-id>`.
- In a database moved over from Memrain Pro that still has several members, a token bound to
  nobody gets the links of files and GitHub only, unless it holds the admin scope. Nobody gets
  a link into another member's account.
- The public address of the brain never gives a `source_url`.

The link is added to what you see at that moment. Memrain does not write it into the page's
text, send it to the model that answers in Ask, or keep it with a saved conversation. A file's
or a GitHub item's page also names its link in its own text, as before.

| Service | What opens | Good to know |
|---|---|---|
| Gmail | The conversation, in the account it belongs to | Gmail does not document this address, so it may change. |
| Outlook mail | The newest message of the conversation | |
| Google Calendar | The event | Google gives the link with the event. For events synced before this release Memrain builds it in the same form, which Google does not document, so it may change. |
| Outlook calendar | The event | |
| Slack | The first message of that day | Days synced before this release open the channel. |
| Teams chats | The first message of that day | Days synced before this release open the chat. |
| Fireflies | The transcript | |
| Google Drive, OneDrive, SharePoint | The file | A link over 2,000 characters is left out. |
| GitHub | The issue or pull request | |
| Google Contacts, Outlook contacts, Teams transcripts | No link | Google and Microsoft give apps no address for these. The page says so. |

For Outlook mail and Fireflies, links for what was synced earlier are filled in little by
little, one page of the service's list in each sync, without reading any mail or transcript
again. Until its turn comes, such a page has no link.

## When items disappear at the service

An item that is only missing does not count as deleted, and a large deletion is not
applied at once: more than 200 items in one run, or at least 10 that are more than 5%
of the account's items (`MEMRAIN_CONNECTOR_MASS_DELETE_*`). Memrain asks the service
about each of them first, up to 100 in every sync, and the pages stay in search until
then. You see this on the account on the **Connected accounts** page:

| What it says | Where | What it means | What to do |
|---|---|---|---|
| N items are gone at Google. Memrain asks Google about each | under **Manage** | The check is running. Only what was deleted there is removed. | Nothing. **Keep them** and **Remove now** are there if you do not want to wait. |
| N items at Google can no longer be opened | on the account | The service does not say whether they were deleted or the account lost access. Their pages stay. | **Keep them** or **Remove**. |
| N files are in folders that were left out | on the account | Leaving out that folder waits for a yes. | Answer under **Manage**, **Folders to leave out**. |
| N pages are older than this account keeps | on the account | More pages passed the age limit at once than Memrain deletes without asking. | **Keep them** or **Delete for good**. These cannot be restored. |
| N pages were removed because they were deleted at Google | under **Manage** | The service confirmed the deletion. | Nothing, or **Bring them back** before the date it names (30 days). They then stay, although they are gone at Google. |

If the items changed while you were deciding, nothing is removed: the page shows the
new number and asks again. `memrain connectors deletions <account-id> --prove` shows
what the next check would find and writes no page. You get one alert, and only when
something waits for you ([NOTIFICATIONS.md](../NOTIFICATIONS.md)).

## Meeting credentials in pages stored earlier

Mail, calendar, chat and meeting-summary pages are stored without online-meeting credentials: meeting
ids, passcodes, dial-in PINs, one-tap dial strings, SIP addresses and Teams,
Zoom, Webex and Google Meet join links (with the Teams "Meeting options" and
dial-in links, which carry the same ids), plus a password or PIN a mail spells
out under a label. A page stored before a release that stripped them keeps them until its
item changes upstream, which for mail is never. Clean those pages in place:

```bash
docker exec deploy-memrain-1 bun run src/cli.ts connectors redact-meetings            # dry run: pages and credentials per source
docker exec deploy-memrain-1 bun run src/cli.ts connectors redact-meetings --apply --yes
```

`--source ID` limits either run to one source. Each changed page gets a new
version written by `meeting-redact` and is mirrored into search again; the
pages still age out under connector retention. Earlier versions in the
page's history keep the text they had. A page the output reports as not
re-indexed yet is re-indexed by the cycle's mirror-pages phase; until then
search can still return its old text. A second dry run should report 0
pages.

## Optional: facts from mail, chats, meetings and documents

Connector pages are left out of fact extraction until an account opts in.
The `connector-facts` cycle phase then extracts facts from that account's
mail, chat and meeting pages (never calendar entries, contacts or GitHub issues
and pull requests), or from the documents
of a Google Drive, OneDrive or SharePoint account, at most 50 pages per
account per run, on Haiku (`MEMRAIN_CONNECTOR_FACTS_MODEL`), under the
account's own daily dollar cap. That cap is separate from the account's sync
cap, so a spent facts cap never stops the sync; the brain-wide
`MEMRAIN_DAILY_BUDGET_USD` still applies. Facts are stored private, HIGH
notability only, written by `connector-facts:<account-id>`, and an
instruction-like fact goes to the write gate's hold queue instead of the
brain.

Of a file account only PDF, Word, PowerPoint, OpenDocument text and slides,
RTF, Google Docs and Google Slides are read, each through its first five
windows (about 60,000 characters). Tables, plain text, Markdown, web pages and
code are never read for facts; they stay searchable. An edited document is
read again; a new name or date alone does not count as an edit. A file without
text (a scan) and a copy of a file the same account already read cost no model
call; the copy is read once the first file is deleted, held or changed.
Documents have their own instructions, separate from the ones for mail and
chats: each claim names its people and its contract, a period that ended is
written as ended, and textbook pages, templates and standard clauses are left
out. A claim without a date of its own is dated by the file's modified date.
Documents read before v0.48.1 are not read again for this. While a drive is being listed again, for example after you
changed the folders Memrain leaves out, only files that listing has already
shown are read. What you left out is not read
([the rule and its limits](#leave-something-out-of-an-account)). Changing a source to or from the `drive` kind turns the switch
of its accounts off. A file account whose switch was on before v0.46.0, when files were
not read, is turned off by migration 254: turn it on again to start.

```bash
docker exec deploy-memrain-1 bun run src/cli.ts connectors facts <account-id>                         # dry run: pages and estimated cost
docker exec deploy-memrain-1 bun run src/cli.ts connectors facts <account-id> --enable --cap 1 --apply
docker exec deploy-memrain-1 bun run src/cli.ts connectors facts <account-id> --disable --apply
docker exec deploy-memrain-1 bun run src/cli.ts connectors facts <account-id> --forget --apply         # exports, then withdraws
```

`--enable` refuses unless `MEMRAIN_WRITE_GATE_ROWS=quarantine` (and
`MEMRAIN_WRITE_GATE_EXTERNAL` does not lower it), `MEMRAIN_DAILY_BUDGET_USD`
is set, the model has a price, and the account's source is a mailbox, chat,
meeting or drive source, so its facts are written at the external tier the gate
checks. The cap is at most $20 a day. The phase also needs
`MEMRAIN_FACTS_EXTRACTION=1`. `--forget --apply` writes the account's facts to
a 0600 JSON file (`--export F`, else one in the working directory) and then
forgets them. Only that account's rows are touched: the same claim held by
another account or by you stays, and a claim is withdrawn (not written again by
a later run) only when no other writer holds it.

## Optional: the notification webhook secret

Memrain can sign the notifications it posts to a webhook of yours with an
HMAC secret. Skip this section if you do not use a webhook; nothing else
depends on it.

1. In your private ops directory set the opt-in variable and plan:

   ```hcl
   enable_notify_webhook_secret = true
   ```

   ```bash
   terraform plan -var-file=terraform.tfvars
   ```

   Expect one `aws_secretsmanager_secret.notify_webhook[0]` to create and an
   in-place update of the instance role's inline policy (the
   `SecretsReadConnectors` statement now names this secret too). Apply only
   when the plan shows exactly that.

2. Generate a secret of 64 hex characters into a private file and store it in
   `<secrets_prefix>/memrain-notify-webhook`:

   ```bash
   umask 077
   openssl rand -hex 32 > webhook.secret
   aws secretsmanager put-secret-value \
     --secret-id <secrets_prefix>/memrain-notify-webhook \
     --secret-string file://webhook.secret \
     --region <region>
   ```

   Give the same value to the receiver so it can check signatures, then delete
   the local file. Hex keeps the value free of `$` and quotes, which compose
   would otherwise read specially in an env file.

3. Fetch it and redeploy:

   ```bash
   bash deploy/secrets/fetch-secrets.sh     # [secrets] notification webhook secret fetched
   bash deploy/deploy.sh
   ```

The secret lands in `memrain.env` as `MEMRAIN_NOTIFY_WEBHOOK_SECRET`. Delivery
also needs the receiver's `https` address in `MEMRAIN_NOTIFY_WEBHOOK_URL`
(see [CONFIGURATION.md](../CONFIGURATION.md)); with a secret and no address,
webhook delivery stays off.

## Verification

- `memrain connectors status` shows each account with a recent clean run.
- A meeting from your calendar appears in the brain: `search` for its title.
- `memrain daemons status` shows a recent run of `connector_sync` and no
  failures in a row.

## Turning it off

| How fast | Command | Effect |
|---|---|---|
| Now, no restart | `memrain daemons pause connector_sync` | No new sync runs; `resume` undoes it |
| Now, no restart | `memrain daemons pause all` | Every daemon stops scheduling |
| On restart | `memrain config set MEMRAIN_CONNECTORS_ENABLED 0`, then `docker restart deploy-memrain-1` | Connectors closed: no account is synced, no token is opened |

Pages already written stay in the brain in every case. Removing an account's
data is a separate, explicit action.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| doctor: `connectors requested but closed: no connector key: ...` | The secret has no value yet, or fetch-secrets ran before you filled it | Fill it ([KEY.md](./KEY.md)), rerun `fetch-secrets.sh`, redeploy |
| doctor: `... MEMRAIN_CONNECTOR_KEK must decode to 32 bytes` (or `is not base64`) | The value is not base64 of exactly 32 bytes | Put a new value in with [KEY.md](./KEY.md) step 3 before any account is connected |
| `daemons status` shows `connector_sync` but it never runs | `MEMRAIN_DAEMONS` is not `1` in the running process, or no daily budget | Recheck steps 4 and 6; `status` says `MEMRAIN_DAEMONS is not 1` when that is it |
| The **Connected accounts** page answers `connectors_disabled` | Step 3 not applied, or the key failed to load | `docker exec deploy-memrain-1 bun run src/cli.ts doctor` names the reason |
| An account shows `needs_reconnect` | The provider refused its token (expired or revoked). A reason with `unauthorized_client` (`connectors status` and `doctor` show it) means the provider would not renew this one account with the app: for a work account, its organization most likely disabled or removed the app, and only that account stops | Choose **Reconnect** on its row on the **Connected accounts** page (after `unauthorized_client`, once that organization's administrator has restored the app); the sync resumes from where it stopped. For Google in Testing mode, see [GOOGLE.md](./GOOGLE.md#the-7-day-reconnect); for Microsoft, [MICROSOFT.md](./MICROSOFT.md#keeping-access-alive) |
| A notification says **OAuth app refused by its provider**, and the provider's accounts stop with `client_rejected` | The provider refused the app itself on a renewal (`invalid_client`: an expired or wrong client secret, or a deleted app). Every account of the app would fail alike, so they wait without a reconnect and try once an hour | Create a new client secret for the app and save it with the same client ID under **Use your own OAuth app** (**Connected accounts**, tab **Providers**); syncing resumes at once. For Microsoft, see [MICROSOFT.md](./MICROSOFT.md#renewing-the-secret) |
| `connectors status` lists an account as `sync on` with `no run recorded yet` | `connector_sync` has not run for it since this release, or connectors are off (the first line says `connectors: off (...)`) | Fix the reason on that first line (step 3); otherwise wait for the next 15-minute window and check `daemons status` (step 6) if it stays |
| `memrain config set MEMRAIN_CONNECTORS_ENABLED 1` prints `WARN — environment ... overrides this stored value` | The variable is also set in the container environment, which wins | Remove it from wherever it is set (a compose override or the `.env`) |

## Related

- [KEY.md](./KEY.md): create, back up and rotate the connector key.
- [GOOGLE.md](./GOOGLE.md): Google Cloud project and OAuth client for Calendar.
- [GMAIL.md](./GMAIL.md): Gmail with the same Google client.
- [MICROSOFT.md](./MICROSOFT.md): Microsoft Entra app for Outlook mail and calendar.
- [SLACK.md](./SLACK.md): Slack app, bot token and channel picker.
- [FIREFLIES.md](./FIREFLIES.md): Fireflies API key.
- [GITHUB.md](./GITHUB.md): GitHub fine-grained token and repository picker.
- [LOOPS.md](./LOOPS.md): who is waiting on whom (`memrain waiting`, `loops_sweep`).
- [CONFIGURATION.md](../CONFIGURATION.md): every connector and daemon setting.

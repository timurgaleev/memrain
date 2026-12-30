# How to connect Outlook mail and calendar (personal and work accounts)

This guide connects a personal Microsoft account (outlook.com, hotmail.com,
live.com) and a work or school account (Microsoft 365) to Memrain, each with
its Outlook mail and its Outlook calendar, through **one** Microsoft app that
you own. When you finish, four sources fill up on their own: your personal
mail, your personal calendar, your work mail and your work calendar.

Memrain only ever reads. It never sends, moves, flags or deletes mail, and
never creates or changes an event. No Memrain company sits between you and
Microsoft: the app is registered in your own Microsoft directory, and your
server talks to Microsoft directly.

You do this once, in three parts:

1. [Register one app for both accounts](#part-1-register-one-app-for-both-accounts) (about 20 minutes).
2. [Create the four sources and decide who may read them](#part-2-four-sources-and-who-may-read-them) (10 minutes).
3. [Connect](#part-3-connect): your personal account first, then, after your IT
   administrator approves the app, your work account.

Later, and only if you want it, [Part 4](#part-4-add-teams-work-account)
adds your work account's Teams chats and meeting transcripts to the same app,
and [ONEDRIVE-SHAREPOINT.md](./ONEDRIVE-SHAREPOINT.md) adds OneDrive files and
the document libraries of the SharePoint sites you choose.
[Part 5](#part-5-approve-memrain-for-your-organization) approves the app for
your organization from Memrain's admin console instead of the Entra admin
center.

A section for your IT administrator, a copy-and-paste request to send them
([MICROSOFT-IT-REQUEST.md](./MICROSOFT-IT-REQUEST.md)) and a list of
[things never to do](#never-do-this) follow.

## Before you start

- **Connectors are on.** [ENABLE.md](./ENABLE.md) steps 1 to 4.
- **Your server has a public `https` address.** `MEMRAIN_PUBLIC_URL` holds it
  (bootstrap writes it from your domain). Microsoft sends your browser back
  to an address built from it.
- **A Microsoft directory that your personal account owns.** Microsoft no
  longer lets an app be registered outside a directory (also called a
  tenant). You register the app in a directory of your personal account, not
  in your company's: your company's directory belongs to your employer, and
  the app would go with your job.
  - To see whether your personal account already has one, sign in with it at
    the [Microsoft Entra admin center](https://entra.microsoft.com). If it
    opens a directory (often named **Default Directory**), you have one.
    With the [Azure CLI](https://learn.microsoft.com/cli/azure/install-azure-cli)
    on your own computer you can also list them:

    ```bash
    az login --allow-no-subscriptions        # sign in with your personal account
    az account show --query tenantId -o tsv  # the directory you are in now
    az account tenant list                   # every directory you can use
    ```

  - If you have none, create one for free by
    [signing up for Azure](https://azure.microsoft.com/pricing/purchase-options/azure-account)
    with your personal account. Sign-up asks for a phone number and a credit
    or debit card (not prepaid); nothing is charged unless you move to
    pay-as-you-go. The free Azure subscription is disabled after 30 days
    unless you upgrade it, but the directory and the app you register in it
    do not need a subscription and stay. Nothing you do in this guide costs
    money.
  - Microsoft blocks a directory it sees as inactive (`AADSTS5000225`) and
    deletes it, with your app, 20 days later unless you ask Microsoft
    support to reactivate it
    ([inaccessible tenants](https://learn.microsoft.com/entra/fundamentals/inaccessible-tenant)).
    Nobody signs in to this directory day to day, so sign in to the admin
    center with your personal account now and then; renewing the secret
    each year ([Renewing the secret](#renewing-the-secret)) is one such
    sign-in.
  - Do **not** use a Microsoft 365 Developer Program sandbox for this: it is
    for testing only, lasts up to 90 days, and is deleted with everything in
    it ([Developer Program FAQ](https://learn.microsoft.com/office/developer-program/microsoft-365-developer-program-faq)).
  - The admin center asks for a second sign-in factor (an authenticator app
    or a passkey): Microsoft requires it for everyone who changes anything
    there ([mandatory MFA](https://learn.microsoft.com/entra/identity/authentication/concept-mandatory-multifactor-authentication)).
    Set it up when it asks.
- **Time for your IT administrator.** Your company almost certainly lets only
  an administrator approve an app that reads mail. Plan on sending them the
  request in [MICROSOFT-IT-REQUEST.md](./MICROSOFT-IT-REQUEST.md) and waiting
  for an answer before you connect the work account.

## The plan at a glance

| Account | What is read | Source (kind) |
|---|---|---|
| Personal (outlook.com) | Outlook mail | `outlook-mail` (mailbox) |
| Personal (outlook.com) | Outlook calendar | `outlook-calendar` (calendar) |
| Work (Microsoft 365) | Outlook mail | `work-mail` (mailbox) |
| Work (Microsoft 365) | Outlook calendar | `work-calendar` (calendar) |

All four use the same app, with **Who can sign in** set to `common`. Your
Gmail and Google Calendar sources (in these guides `me-mail` and
`me-calendar`) are not touched and never receive Outlook data.

## Part 1. Register one app for both accounts

### 1. Find your redirect URI

Microsoft only sends a sign-in back to an address registered in the app. For
Memrain it is your public address followed by
`/admin/connectors/callback/microsoft`. For a brain at `brain.example.com`:

```
https://brain.example.com/admin/connectors/callback/microsoft
```

Print yours on the host:

```bash
docker exec deploy-memrain-1 sh -c 'echo "${MEMRAIN_PUBLIC_URL%/}/admin/connectors/callback/microsoft"'
```

The **Connected accounts** page shows the same line with a **Copy** button, on
the **Providers** tab under **Use your own OAuth app** in the **Microsoft** panel.
Microsoft compares it letter for letter, so copy it rather than typing it.

### 2. Register the app

1. Sign in to the [Microsoft Entra admin center](https://entra.microsoft.com)
   with your **personal** account. If you see several directories, use the
   **Settings** icon in the top menu to switch to your own.
2. Open **Entra ID > App registrations** and choose **New registration**.
3. **Name**: something you and your IT administrator will recognise, for
   example `Memrain for <your name>`. It is shown on every consent screen.
4. **Supported account types**: choose **Any Entra ID Tenant + Personal
   Microsoft accounts**. Older screens call it "Accounts in any
   organizational directory and personal Microsoft accounts". This is the
   only type that lets both your personal and your work account sign in.
5. Leave **Redirect URI** empty here; step 3 adds it with the right platform.
6. Choose **Register**. The app's **Overview** page opens. Note the
   **Application (client) ID**: Memrain and your IT administrator need it.

### 3. Add the redirect URI as a Web platform

1. In the app, under **Manage**, open **Authentication**.
2. Choose **Add Redirect URI** (or **Add a platform**) and pick the **Web**
   tile. Not **Single-page application**: Microsoft ends access granted to
   that platform after 24 hours
   ([refresh tokens](https://learn.microsoft.com/entra/identity-platform/refresh-tokens)).
3. Paste the line from step 1 as the **Redirect URI**, leave
   **Front-channel logout URL** empty, and choose **Configure**.

### 4. Create the client secret

1. In the app, open **Certificates & secrets > Client secrets** and choose
   **New client secret**.
2. Enter a description with the year (for example `memrain-2026`) and pick
   **12 months**.
3. Choose **Add**, then copy the **Value** column at once. Microsoft shows
   the value only now; after you leave the page it is hidden for good. The
   **Secret ID** next to it is **not** the secret.
4. Put the value in your password manager, never in a file on the server or
   in the repository.
5. Note the date in the **Expires** column. You enter it in
   [step 6](#6-save-the-app-in-memrain), and Memrain reminds you before it:
   when the secret expires, every Microsoft account stops syncing until you
   save a new one (see [Renewing the secret](#renewing-the-secret)).

An app of this type holds **at most two secrets** at a time
([validation differences by account type](https://learn.microsoft.com/entra/identity-platform/supported-accounts-validation)).
That is enough to add a new one before the old one is removed.

### 5. Add exactly six permissions

1. In the app, open **API permissions**. `User.Read` is already there.
2. Choose **Add a permission > Microsoft Graph > Delegated permissions**.
3. Tick `Mail.Read`, `Calendars.Read`, `offline_access`, `openid` and
   `email` (the last three sit under **OpenId permissions**).
4. Choose **Add permissions**. **Configured permissions** now lists exactly
   these six, all **Delegated**:

| Permission | Why Memrain asks for it |
|---|---|
| `openid`, `email` | To learn which account connected |
| `offline_access` | To keep syncing after you close the browser |
| `User.Read` | To read your own profile: the account's name and the address your mail arrives at |
| `Mail.Read` | To read your mail |
| `Calendars.Read` | To read your calendar |

Add **nothing else** now (Teams adds its own three in
[Part 4](#part-4-add-teams-work-account), and only then): no `Mail.ReadWrite`,
`Mail.Send`, `Calendars.ReadWrite`, `Calendars.Read.Shared`, and no
**Application permissions** at all. Memrain
does not use them, and they cost you twice:

- When your IT administrator approves the app, they approve every permission
  listed here. An extra permission then rides along in every access the work
  account grants, and Memrain refuses such a grant (`scope_mismatch`): the
  work account cannot connect. A personal account may still connect, which
  hides the problem until then.
- An application permission lets an app read **every** mailbox of an
  organization, without anyone signed in. No IT administrator should approve
  that for a personal tool, and Memrain has no use for it.

### 6. Save the app in Memrain

1. Open the admin console (`https://<your host>/admin/`) and sign in.
2. On the **Connected accounts** page, open the **Providers** tab and, in the
   **Microsoft** panel, **Use your own OAuth app**.
3. Paste the **Application (client) ID** under **Client ID** and the secret
   **Value** under **Client secret**.
4. Under **Secret ends on**, enter the date from the **Expires** column.
5. Under **Who can sign in**, choose **Work, school and personal accounts
   (common)**.
6. Choose **Save app**. The panel shows the saved client, who can sign in and
   the day the secret ends.

For an app you saved without a date, choose **Add the day its secret ends**
next to it. That does not ask for the secret again.

Why `common` and nothing else, when a personal and a work account share the
app:

- `organizations` and a company's directory ID or domain shut out personal
  accounts: your personal account could neither renew nor reconnect.
- `consumers` shuts out work and school accounts.
- `common` lets both in; the account's own directory still decides what the
  work account may do.

Memrain seals the secret with the connector key ([KEY.md](./KEY.md)); it is
never shown again, logged or returned. Once accounts are connected, the page
asks you to confirm before you change the app's ID or **Who can sign in**, or
remove the app, and every Microsoft account then has to be reconnected (see
[Never do this](#never-do-this)). A new secret for the same app and the same
**Who can sign in** needs no confirmation and no reconnect.

(A server-wide app can also come from the process environment,
`MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID`, `_SECRET` and `_TENANT`; see
[CONFIGURATION.md](../CONFIGURATION.md). On a deployed stack use the form: it
keeps the secret out of files and shell history.)

## Part 2. Four sources, and who may read them

### 7. Look at the sources you have

```bash
docker exec deploy-memrain-1 bun run src/cli.ts sources list
```

If an id from [the plan](#the-plan-at-a-glance) is already taken, choose
another one for the new source: never register an existing id again (it
overwrites that source's settings).

### 8. Register the four sources

Each source holds one account's one service. There is no command to rename a
source, and read permissions name it by its id, so pick the ids once. On the
host:

```bash
docker exec deploy-memrain-1 bun run src/cli.ts sources register outlook-mail --kind mailbox --path-prefix outlook-mail/
docker exec deploy-memrain-1 bun run src/cli.ts sources register outlook-calendar --kind calendar --path-prefix outlook-calendar/
docker exec deploy-memrain-1 bun run src/cli.ts sources register work-mail --kind mailbox --path-prefix work-mail/
docker exec deploy-memrain-1 bun run src/cli.ts sources register work-calendar --kind calendar --path-prefix work-calendar/
```

Reload the **Connected accounts** page afterwards so it lists them.

### 9. Decide which agents may read them

A new source is read by nobody yet, except credentials without any source
limit: an unscoped token or client reads **every** source, the new ones
included, from the moment they exist. Decide for each of your clients and
tokens whether it should see your personal mail, and separately whether it
should see `work-mail` and `work-calendar`: your employer may have rules
about where work mail goes, and the request to your IT administrator
([MICROSOFT-IT-REQUEST.md](./MICROSOFT-IT-REQUEST.md)) names every client
you let read them.

See what each one reads now:

```bash
docker exec deploy-memrain-1 bun run src/cli.ts auth list-clients
docker exec deploy-memrain-1 bun run src/cli.ts auth list
```

For an OAuth client, the read list you give replaces the whole list. Name
every source it reads today, then the new ones. Preview first:

```bash
docker exec deploy-memrain-1 bun run src/cli.ts auth rescope-client <client_id> --source <its write source> \
  --federated-read <its current read sources>,outlook-mail,outlook-calendar --dry-run
```

Run the same command without `--dry-run` only if the preview's `changed` list
holds `federated_read` and nothing else, and every count under
`revoked_unbound` is `0`. Anything more means the command would also move the
client's write source or end its sessions: check `--source` and try again.

For a personal access token, the same with `set-read-sources`:

```bash
docker exec deploy-memrain-1 bun run src/cli.ts auth permissions <token-name> set-read-sources <current read sources>,outlook-mail,outlook-calendar --dry-run
```

Check that `before` and `after` differ only by the new sources (a source
missing from `after` is one the token would stop reading), then run it again
without `--dry-run`. Add `work-mail` and `work-calendar` the same way, only
to the clients and tokens you decided may read them.

## Part 3. Connect

Connect the personal account first. It needs nobody's approval, so it proves
the app works before you involve your IT administrator.

### 10. Connect your personal account

1. Open **Connected accounts**, tab **Add account**.
   In the **Microsoft** panel choose **Outlook mail** under **Read** and
   `outlook-mail` under **Save into**, then choose **Connect Microsoft**.
2. Microsoft asks which account to use. Pick your personal account. If the
   same address shows twice, pick the one marked **Personal account**.
3. Microsoft shows the permissions, with the app marked **unverified**: the
   app has no verified publisher because it is your own. Choose **Accept**.
4. Back on your server, choose **Finish connecting**. The account appears,
   with sync off.
5. Choose **Turn sync on**. Nothing is read before that.
6. Repeat with **Outlook calendar** under **Read** and `outlook-calendar` under
   **Save into**.

With `connector_sync` enabled ([ENABLE.md](./ENABLE.md) step 6), the first
sync starts within 15 minutes.

### 11. Ask your IT administrator to approve the app

Send [MICROSOFT-IT-REQUEST.md](./MICROSOFT-IT-REQUEST.md), filled in with the
app's name, its client ID and your company's directory (its directory ID or
domain; IT knows it). The [section for your IT administrator](#for-your-it-administrator)
below has the details they may ask for. Do not try to connect the work
account before they confirm. Microsoft would show one of two screens:

- **Need admin approval**: your company has no way to ask from there. Memrain
  then says "Ask your Microsoft 365 admin to grant consent".
- **Approval required** (your company has the admin consent workflow on):
  you can type a reason and choose **Request approval**; Microsoft confirms
  with **Request sent**, and **Back to app** brings you to Memrain, which
  says the access was not granted (`consent_declined`). That request reaches
  IT's **Admin consent requests** list, and may hold only the mail or only
  the calendar, whichever you were connecting. Send the IT request all the
  same: its link approves mail and calendar at once.

### 12. Connect your work account, on your company device

Your company may only allow sign-ins from its own devices, so do this on
your work computer, in its usual browser, signed in to the Memrain admin
console there.

1. Choose **Outlook mail** under **Read** and `work-mail` under **Save
   into**, then **Connect Microsoft**.
2. Pick your work account. If the same address shows twice, pick the one
   marked **Work or school account**.
3. After your administrator's approval Microsoft usually asks nothing more,
   or shows the permissions once more: choose **Accept**.
4. Choose **Finish connecting**, then **Turn sync on**.
5. Repeat with **Outlook calendar** and `work-calendar`.

### 13. Pick calendars (optional)

Each calendar account syncs its default calendar, and its first sync reads
the last 90 days and the next 90. To add your other calendars, choose
**Calendars** on the account's row, tick them, and choose **Save calendars**. Up
to 19 calendars besides the default. To read further back, in mail as well as
in calendars, choose **Change** next to **How far back** on the account's row
([how that works](./ENABLE.md#how-far-back-an-account-goes)).

Only calendars the account owns are offered. A calendar a colleague shares
with you, or a group calendar, is not: reading another user's calendar needs
`Calendars.Read.Shared`, which Memrain does not ask for. Microsoft tracks
changes for the default calendar only, so another calendar is read whole at
most once an hour: its changes can be up to an hour late.

While a first sync or the weekly full read of a calendar takes several runs,
each run first reads the events added or changed since the run before. An
event deleted meanwhile leaves when that read ends.

When you untick a calendar, choose whether its pages stay or are removed
([how that works](./ENABLE.md#leave-something-out-of-an-account)).

### Choose the Outlook mail folders

An Outlook mail account reads Inbox and Sent Items until you choose something
else. Open **Manage** on the account's row and choose the mail folders. You can
tick Archive and your own folders, at most 30. Junk, Deleted Items, Drafts,
Outbox and the folders in them are never read and are not offered.

- A folder inside a chosen folder is not read until you tick it too.
- The first sync of a new folder goes back as far as the account does. While it
  takes several runs, each run first reads the mail that arrived since the run
  before. Mail you move or delete meanwhile is followed when that sync ends.
- Mail you file from a chosen folder into another one stays in Memrain. Mail
  that was never stored is not read from a folder you did not choose.
- When you leave a folder out, choose whether its mail stays or is removed.
  Removing takes only conversations with no message in another folder. It
  happens at the next syncs, after each conversation is read again. Your choice
  is the yes: Memrain does not ask again, however many go.
- Removed mail comes back when you choose the folder again. For 30 days the
  `page_restore` tool brings back a single page too. To remove mail you kept
  earlier, choose the folder again first, then leave it out with remove.

If you delete a chosen folder in Outlook, its mail is treated as deleted. The
choice is stored as the account setting `mail_folder_ids`.

## Part 4. Add Teams (work account)

Teams is optional and added on its own, after Outlook works. It reads two
things of your **work** account, each into a source of its own:

- **Teams chats**: your 1:1, group and meeting chats, one page per chat and
  day. Channel messages in teams are **not** read.
- **Teams meeting transcripts**: the transcript of a scheduled Teams meeting
  you organized or were invited to, one page per transcript, linked to that
  meeting's page from your work calendar. The calendar page is not written
  twice.

Personal Microsoft accounts have no Teams chats or transcripts through
Microsoft Graph; Teams works with a work or school account only. An app
saved for one organization (its directory ID or domain under **Who can sign
in**) works as well as one saved for `common`.

As everywhere, Memrain only reads: it never posts a message, joins a meeting
or changes a chat. Join links, meeting IDs, passcodes and dial-in PINs are
removed from chat text and transcripts before anything is stored
([ENABLE.md](./ENABLE.md)). Nothing syncs until you turn sync on for each
account, and an account costs nothing before that.

### 14. Add three permissions to the app

1. In the [Microsoft Entra admin center](https://entra.microsoft.com), open
   **Applications > App registrations**, your Memrain app, then **API
   permissions**.
2. Choose **Add a permission > Microsoft Graph > Delegated permissions** and
   tick `Chat.Read`, `OnlineMeetings.Read` and
   `OnlineMeetingTranscript.Read.All`. Choose **Add permissions**.
3. **Configured permissions** now lists nine, all **Delegated**:

| Permission | Why Memrain asks for it | Admin consent |
|---|---|---|
| `Chat.Read` | To read your Teams chats | not required |
| `OnlineMeetings.Read` | To find a calendar meeting's Teams meeting from its join link | not required |
| `OnlineMeetingTranscript.Read.All` | To read the transcripts of your meetings | **required** |

Transcripts also use `Calendars.Read`, which the app already has: Memrain
finds your Teams meetings through your calendar, because Microsoft offers
no way to list a user's transcripts with delegated access (the
organization-wide listing takes application permissions, which Memrain never
asks for).

These three are Memrain's own, so a mail or calendar connect that comes back
carrying them is still accepted; anything beyond the nine is refused
(`scope_mismatch`).

No **Application permissions**, no `ChannelMessage.Read.All`, and no
"protected API" request. Microsoft's extra approval for Teams protected APIs
(the request form at `aka.ms/teamsgraph/requestaccess`) is for apps that read
Teams data with application permissions, without a signed-in user; Memrain
reads only as you, with delegated permissions, and needs none.

### 15. Grant admin consent

`OnlineMeetingTranscript.Read.All` needs an administrator's consent even for
your own transcripts. If you are your directory's administrator:

1. In **API permissions**, choose **Grant admin consent for _your
   organization_** and confirm. Every row's **Status** turns to a green
   **Granted for _your organization_**.
2. Check that Teams lets apps read transcripts. In the
   [Teams admin center](https://admin.teams.microsoft.com), transcription has
   to be on for your meetings (your meeting policy), and Microsoft Graph
   access to transcripts must not be turned off for the organization
   ([manage transcript API access](https://learn.microsoft.com/microsoftteams/meeting-transcript-api-access)).
   With it off, every transcript request answers
   `GraphAccessToTranscriptsDisabled`.

If someone else administers your directory, send them this step, with the
three permissions and the app's client ID; the
[section for your IT administrator](#for-your-it-administrator) explains the
rest. Do not connect Teams before they confirm.

Grant admin consent once more whenever the app's permissions change.

### 16. Register the two Teams sources

```bash
docker exec deploy-memrain-1 bun run src/cli.ts sources register work-teams --kind chat --path-prefix work-teams/
docker exec deploy-memrain-1 bun run src/cli.ts sources register work-transcripts --kind meeting --path-prefix work-transcripts/
docker exec deploy-memrain-1 bun run src/cli.ts sources owner-only work-teams on
```

The last command makes `work-teams` readable by you alone. Your Teams chats
include your one-to-one ones, so Memrain connects them only into an owner-only
source. While the source holds that account or pages it read, it cannot be
made shared again or given to a group: disconnect the account and erase its
data (**Delete its data…**) first.

As in [step 7](#7-look-at-the-sources-you-have), check `sources list` first
and never register an id that exists.

### 17. Let the right agents read them

Add `work-teams` and `work-transcripts` to the read sources of the clients
and tokens that may see your work conversations, exactly as in
[step 9](#9-decide-which-agents-may-read-them): preview with `--dry-run`,
name every source the client reads today plus the new ones, and check that
nothing else changes. `work-teams` is owner-only, so it opens only to a client
or token that is bound to you as the owner, whatever the others are given.

```bash
docker exec deploy-memrain-1 bun run src/cli.ts auth rescope-client <client_id> --source <its write source> \
  --federated-read <its current read sources>,work-teams,work-transcripts --dry-run
docker exec deploy-memrain-1 bun run src/cli.ts auth permissions <token-name> set-read-sources <current read sources>,work-teams,work-transcripts --dry-run
```

Run each again without `--dry-run` once the preview shows only the new
sources added.

### 18. Add Teams

On your work computer, signed in to the Memrain admin console:

1. Open **Connected accounts**, tab **Add account**.
   In the **Microsoft** panel choose **Teams chats** under **Read** and
   `work-teams` under **Save into**. The button reads **Add Teams**: choose it.
2. Pick your work account. After the admin consent of step 15 Microsoft
   usually asks nothing more; if it shows the permissions, choose **Accept**.
3. Choose **Finish connecting**, then **Turn sync on**.
4. Repeat with **Teams meeting transcripts** and `work-transcripts`.

The first chat sync reads the last 30 days, the first transcript sync the
transcripts of the last 30 days' meetings. A transcript is read once its
meeting's transcription has stopped, within 15 minutes of the next sync. Both
go further back with **How far back** on the account's row
([how that works](./ENABLE.md#how-far-back-an-account-goes)): chats as far as
Microsoft still holds them, transcripts only until their meeting expires.

### Leave Teams chats out

Every chat you are in is read, new ones included. To leave some out, open
**Manage** on the Teams chats account and choose the chats that are not read, at
most 2,000 (account setting `exclude_chats`). Nothing of a chat you leave out is read from then on. Choose
whether its pages stay or are removed
([how that works](./ENABLE.md#leave-something-out-of-an-account)).

### How Teams syncs, and its limits

- A chats account that already reads into a source that is not owner-only
  keeps syncing while you are the only person in the brain. Should a database
  from the team edition hold other members, its syncs stop as `forbidden`, and
  what is stored stays: `memrain sources owner-only <source> on` starts them
  again.
- Each chat keeps its own place: a sync reads only the chats with a message
  newer than the last one stored, and renders again only the days a new or
  changed message falls on. A day left with no message is deleted.
- When one round over the chats takes several runs (a first sync, or many busy
  chats), each run first reads the new messages of every chat. An edit or a
  deletion waits for the next round. Transcripts work the same way: while the
  first sync goes through its days, each run first reads the last two days.
- An edit or a deletion in a chat whose last message is at most three days old
  is seen within an hour: once an hour a sync also checks those chats, one
  request each. A chat quiet for longer is checked once a week, each in its
  own hour, or as soon as it gets a new message.
- A chat day is stored whole up to 10,000 messages; past that, only its
  newest 10,000.
- A transcript needs a calendar event with a Teams join link, on your default
  calendar or one of the calendars ticked for the account. An instant
  meeting ("Meet now") has none, and Microsoft does not offer its transcript
  this way either. A recurring meeting's transcripts link to the series'
  calendar page. A transcript recorded more than a day after its meeting's
  scheduled start (an old join link used again) is not found.
- The link to the calendar page works when the work calendar is connected
  with the same account ([step 12](#12-connect-your-work-account-on-your-company-device)).
- Microsoft keeps a meeting's transcripts only until the meeting expires; a
  transcript already stored stays until its retention window ends (365 days;
  chats 180), set with `MEMRAIN_CONNECTOR_RETENTION_DAYS_MEETING` and
  `_CHAT` ([CONFIGURATION.md](../CONFIGURATION.md)).
- If your tenant turns speaker names off for transcripts, Memrain reads the
  same transcript without speakers instead.
- A chat or meeting Microsoft no longer shows you (you left the chat, the
  meeting is gone) is held on its own; the rest keep syncing. The pages of a
  chat you left stay.
- Microsoft does not report a deleted transcript, so Memrain never removes a
  meeting's page for it: the page stays until you remove it or it is older
  than the account keeps.

## Part 5. Approve Memrain for your organization

Teams meeting transcripts and SharePoint need an administrator's consent.
Instead of granting it in the Entra admin center ([step 15](#15-grant-admin-consent)),
an administrator can approve Memrain for the organization from Memrain's own
admin console. The approval covers one organization; a personal Microsoft
account cannot use Teams or SharePoint.

### 19. List every permission in the app

Approving uses `https://graph.microsoft.com/.default`, which grants exactly
the delegated permissions the app registration lists, nothing more. In the
app's **API permissions**, **Configured permissions** must list all of these,
each **Delegated**:

| Permission | For |
|---|---|
| `openid`, `email`, `offline_access`, `User.Read` | Every connect |
| `Mail.Read`, `Calendars.Read` | Outlook mail and calendar |
| `Files.Read.All` | OneDrive |
| `Chat.Read` | Teams chats |
| `OnlineMeetings.Read`, `OnlineMeetingTranscript.Read.All` | Teams meeting transcripts |
| `Sites.Read.All` | SharePoint |

Add the missing ones as in [step 14](#14-add-three-permissions-to-the-app)
and [ONEDRIVE-SHAREPOINT.md](./ONEDRIVE-SHAREPOINT.md#1-add-the-permissions-to-the-app).
A permission added after the approval is not covered: approve again.

**Who can sign in** must be your organization's directory, `organizations`
or `common`. With `consumers` the approval is refused (`invalid_tenant`):
personal accounts have no administrator.

### 20. Approve from the admin console

1. Sign in to Memrain's admin console. On the **Connected accounts** page, open
   the **Providers** tab, choose **Approve for my organisation** in the
   **Microsoft** panel and confirm with your passkey.
2. Memrain sends you to Microsoft's admin consent page
   (`https://login.microsoftonline.com/<tenant>/v2.0/adminconsent`, where
   `<tenant>` is the directory saved under **Who can sign in**, or
   `organizations` for `common`), with the redirect URI the app already has
   (`<public URL>/admin/connectors/callback/microsoft`). Nothing new is
   registered.
3. Sign in with a Microsoft 365 (Entra) administrator account of the
   organization, review the permissions and choose **Accept**.
4. Back on the **Connected accounts** page, the panel reads **Approved for
   organization _tenant_ on _date_**.

If you choose **Cancel** or refuse, Memrain shows `consent_declined` and
records nothing. Step 3 needs an administrator account of the organization;
any other account cannot approve. An app saved for one directory records
only that directory's approval (`tenant_mismatch` otherwise). The line on the
panel is for you to read: Memrain decides nothing on it, and what you may
connect is Microsoft's answer to your own connect.

### Limits

- **One request budget per organization.** Microsoft Graph throttles per app
  and per organization, so every Microsoft account of one organization shares
  one budget of about 20 requests a second, keyed by the organization's
  tenant id (read from the sign-in at connect, or at the next token renewal
  for an account connected earlier; until then its sign-in domain). Personal
  Microsoft accounts each keep their own budget. When
  Graph answers `429` or `503` with **Retry-After**, every account of that
  organization waits, the requests already queued included. Each account
  keeps its own pace (one request every 250 ms) and sends at most 300 Graph
  requests per sync run (`MEMRAIN_MICROSOFT_REQUESTS_PER_RUN`); the run then
  ends and the next one resumes where it stopped, so one busy account never
  holds the whole budget. The budget lives in the app process: run one app
  container per brain.
- **Transcripts.** The first transcript sync reads at most the last 14
  days, and each run fetches at most 25 transcripts per account; the rest
  follow on the next runs. While older meetings are still being read in, they
  take at most half of that, so new meetings are never kept waiting. Transcripts
  are found through your own calendar, with your delegated access only: no
  organization-wide transcript listing and no Graph subscriptions.
- **SharePoint sites** are listed only in the picker, and the list is kept
  for 10 minutes per account. A sync never lists sites; it reads the ones
  picked.
- **Spread syncs.** Syncs of all sources are spread evenly over each
  15-minute window, in source id order, so they never start at the same
  moment. A window queued late (the app was down for part of it) is
  spread over what is left of it, and over at least a minute, so its last
  syncs may start just after the next window opens. A first sync runs as a
  long job, so short jobs keep a worker free. A sync that reaches its 300
  requests stops between two requests, keeps what it finished, and the next
  run picks up after the last meeting it read through.

## For your IT administrator

This part is written for the administrator of your company's Microsoft 365.
[MICROSOFT-IT-REQUEST.md](./MICROSOFT-IT-REQUEST.md) is the short version to
send.

**What the app is.** A personal memory that reads one employee's own Outlook
mail (Inbox and Sent Items, or the folders they choose) and calendar and keeps them searchable for that
employee. It runs on the employee's own server, which talks to Microsoft
Graph directly. Where the mail and events go from there
([PRIVACY.md](../../PRIVACY.md#where-the-data-goes) has the details):

- **Storage:** the employee's own AWS account, in the region their server
  runs in; access tokens are stored encrypted.
- **Processing:** the text is indexed for search with Amazon Bedrock under
  that AWS account, and, when the employee asks the server for a written
  answer, read by a Claude model on Amazon Bedrock. Cross-region inference
  can take these calls to other regions the employee allows. Amazon does not
  train models on them.
- **Readers:** the AI assistants the employee connects to the server read
  search results, which can include work mail and events. The request names
  them.
- **Transit:** with the default ingress (Cloudflare Tunnel), requests to the
  server pass through Cloudflare.

**What it asks for.** Six **delegated** Microsoft Graph permissions, all
read-only: `openid`, `email`, `offline_access`, `User.Read`, `Mail.Read`,
`Calendars.Read`. No application permissions: it acts only for a signed-in
user and reads only that user's own mailbox and calendar. If the employee
adds Teams ([Part 4](#part-4-add-teams-work-account)), three more delegated
read permissions follow: `Chat.Read` (the user's own chats, not channels),
`OnlineMeetings.Read` and `OnlineMeetingTranscript.Read.All` (transcripts of
meetings the user organized or was invited to); the last always needs an
administrator's consent, and the link below then approves all nine.

**Why it needs you.** The app is registered in the employee's own directory,
not yours, and its publisher is not verified. Your organization's consent
settings (Microsoft's managed default included) keep consent to an app that
reads mail for an administrator
([app consent policies](https://learn.microsoft.com/entra/identity/enterprise-apps/manage-app-consent-policies)).
Microsoft may also flag such an app as risky, which only an administrator can
consent to
([consent errors](https://learn.microsoft.com/entra/identity/enterprise-apps/application-sign-in-unexpected-user-consent-error)).

**Who can approve it.** A Privileged Role Administrator, Cloud Application
Administrator, Application Administrator or AI Administrator
([grant tenant-wide admin consent](https://learn.microsoft.com/entra/identity/enterprise-apps/grant-admin-consent)).

**How to approve it.** Open this address in a browser, signed in with an
administrator account, review the permissions and choose **Accept**:

```
https://login.microsoftonline.com/<company-tenant-id-or-domain>/v2.0/adminconsent?client_id=<client-id>&scope=https://graph.microsoft.com/.default&redirect_uri=https://<host>/admin/connectors/callback/microsoft
```

- `<company-tenant-id-or-domain>`: your directory ID, or one of your verified
  domains (for example `contoso.com`).
- `<client-id>`: the app's Application (client) ID.
- `https://<host>/admin/connectors/callback/microsoft`: the employee's
  redirect URI, exactly as registered in the app.

`.default` asks for exactly the permissions the app lists, the six above
([admin consent protocol](https://learn.microsoft.com/entra/identity-platform/v2-admin-consent)).
After **Accept**, Microsoft opens the employee's server, which shows **Admin
consent recorded at Microsoft**. Close that tab; there is nothing to do on
it.

**The two portal buttons do not work here.** **App registrations > API
permissions > Grant admin consent** only exists for apps registered in your
own directory, and **Enterprise apps > Permissions > Grant admin consent**
only for an app already present in it, which this one is not until someone
consents. Use the link above.

**Restrict it to the one employee.** The link grants tenant-wide consent:
every user of your organization could then sign in to the app without being
asked, and the app is the employee's, so that user's mail would go to the
employee's server, not to the user. Microsoft:
"granting tenant-wide admin consent to an application allows all users to
access the application unless otherwise restricted"
([grant tenant-wide admin consent](https://learn.microsoft.com/entra/identity/enterprise-apps/grant-admin-consent)).
So do one of these:

- After granting consent, open **Entra ID > Enterprise apps > the app >
  Properties**, set **Assignment required?** to **Yes**, and under **Users and
  groups** assign only the employee.
- Or, instead of the link, grant consent for that one user only, with
  Microsoft Graph PowerShell
  ([grant consent on behalf of a single user](https://learn.microsoft.com/entra/identity/enterprise-apps/grant-consent-single-user)):

  ```powershell
  Connect-MgGraph -Scopes "User.ReadBasic.All Application.ReadWrite.All DelegatedPermissionGrant.ReadWrite.All AppRoleAssignment.ReadWrite.All"
  $clientSp = Get-MgServicePrincipal -Filter "appId eq '<client-id>'"
  if (-not $clientSp) { $clientSp = New-MgServicePrincipal -AppId "<client-id>" }
  $graphSp = Get-MgServicePrincipal -Filter "displayName eq 'Microsoft Graph'"
  $user = Get-MgUser -UserId "<employee@company.example>"
  New-MgOauth2PermissionGrant -ClientId $clientSp.Id -ConsentType "Principal" -PrincipalId $user.Id `
    -ResourceId $graphSp.Id -Scope "openid email offline_access User.Read Mail.Read Calendars.Read"
  ```

**Conditional Access.** Your policies apply each time the server renews its
access, not only at sign-in. A policy that requires a compliant or managed
device, or a sign-in from your network or country, would block those
renewals from the server, which is neither. If such a policy covers all
cloud apps, please tell the employee: the app needs an exclusion, or the
server's public IP address as a trusted location, to keep working.

**Taking it back.** Delete the app under **Entra ID > Enterprise apps**, or
remove its permissions there, at any time. That ends its access for
everyone at once.

## Never do this

- **Change the app's ID or Who can sign in while accounts are connected.**
  Access granted to one app, or through one tenant, does not renew with
  another: every Microsoft account stops and must be reconnected. Memrain
  asks before it lets you.
- **Connect Outlook into the Gmail or Google Calendar sources** (`me-mail`,
  `me-calendar`) or any source a Google account writes into. Each provider
  keeps its own sources, so syncing and deleting stay apart.
- **Connect one Microsoft account into two sources of the same kind** (your
  personal mail into both `outlook-mail` and `work-mail`): you get every
  conversation twice.
- **Run `sources register` again with an id that exists.** It overwrites that
  source's settings. Check `sources list` first.
- **Pick the wrong account** when Microsoft asks which one to use: personal
  mail into `work-mail` mixes your private mail with your work sources.
  **Reconnect** on a row accepts only the account that row belongs to and
  refuses any other (`identity_mismatch`), whatever its address. A first
  connect with **Connect Microsoft** it cannot check: it adds whichever
  account you pick to the source you chose.
- **Reset the secret without `--append`.** `az ad app credential reset`
  deletes every existing secret unless you append, and Memrain's stops
  working at once.
- **Add application permissions, or any permission beyond the six.** See
  [step 5](#5-add-exactly-six-permissions).
- **Leave sync off for 90 days or more.** Microsoft ends access that has not
  been used for 90 days; the account then needs a reconnect.
- **Count on a password change to end Memrain's access.** Microsoft keeps
  access granted to a server-side app like Memrain alive when you change your
  password ([token revocation](https://learn.microsoft.com/entra/identity-platform/refresh-tokens#token-revocation)).
  To end it, follow [Withdrawing access](#withdrawing-access).

## Renewing the secret

The client secret expires (12 months in [step 4](#4-create-the-client-secret)).
When it does, Microsoft refuses the app, every Microsoft account stops
syncing, and Memrain shows one notification, **OAuth app refused by its
provider**. Nothing needs reconnecting: save a new secret and syncing resumes.

Better, renew it before the date. If you entered it, Memrain opens the
notification **App secret ends soon** 30 days before, sends it once more 7 days
before if you have not acted, and names the secret in `memrain doctor`
(`connector-health`). Notifications reach Telegram and other channels as
described in [NOTIFICATIONS.md](../NOTIFICATIONS.md). Memrain cannot read the
date from Microsoft: without one it cannot remind you, and neither can it for an
app set only in the server environment. To renew:

1. Create the new secret, **added** to the old one. In the admin center:
   **Certificates & secrets > New client secret**. Or with the Azure CLI on
   your own computer, signed in to your personal directory:

   ```bash
   az ad app credential reset --id <client-id> --append --display-name memrain-2027 --years 1 --query password -o tsv
   ```

   The command prints the new secret: copy it into the next step and nowhere
   else. If the app already holds two secrets, delete the older one first
   (step 3).
2. In Memrain, under **Use your own OAuth app**, save the **same client ID**
   with the new secret, its own end date and the same **Who can sign in**. No
   confirmation, no reconnect. The reminder closes. A new secret saved without
   a date has none: the old date is not kept.
3. Delete the old secret: in the admin center, or with

   ```bash
   az ad app credential list --id <client-id>
   az ad app credential delete --id <client-id> --key-id <keyId of the old secret>
   ```

## What is stored

- **Mail:** the folders you chose, or Inbox and Sent Items, from 90 days before
  the first sync on, or as far back as you chose under **How far back**. One
  page per conversation: subject, people, dates, the text of each message,
  and attachment names, types and sizes (never their contents). A
  conversation with a message in a chosen folder is read whole, and its
  messages in Junk, Deleted Items or Drafts, or in another folder and never
  stored before, are dropped before the page is written. (`Mail.Read` itself
  covers the whole mailbox; Microsoft has no read permission limited to some
  folders.) Mail you file into another folder stays. A conversation that is
  deleted is soft-deleted (restorable until the usual purge). When its
  messages are only missing, or many go at once, Memrain
  [asks first](./ENABLE.md#when-items-disappear-at-the-service): it looks in the whole
  mailbox. All messages in Deleted Items, or none left at all, means deleted.
  If none is left and the newest one is more than a year old, the page stays
  until you choose: it may lie in your online archive, which Microsoft does
  not let Memrain read.
- **Calendar:** one page per event, and one per recurring series with its
  occurrences inside the window. Rooms and equipment are not listed as
  attendees. An online meeting is noted as `Online meeting: yes`; its join
  link is not stored. A cancelled or deleted event is soft-deleted the same
  way. An event that only left the window Memrain reads keeps its page.
- **Links:** the address of each item in Outlook or Teams, shown as **Open in
  Outlook** and **Open in Teams**: a conversation's newest message, the event,
  a chat day's first message
  ([who sees it](./ENABLE.md#the-link-back-to-the-original)). A Teams
  transcript has none, because Microsoft gives apps no address for it. Look
  for it in the meeting's recap in Teams.
- **Loops** ([LOOPS.md](./LOOPS.md)): a message someone sent you that waits on
  your answer opens a reply-owed loop, and an invitation you have not
  answered opens an `rsvp_owed` loop to its organizer.

Everything stored is text from outside the brain: it passes the write gate
for outside sources, as Gmail's does ([ENABLE.md](./ENABLE.md)).

## Keeping access alive

Microsoft's access for an account lasts 90 days and renews each time it is
used ([refresh tokens](https://learn.microsoft.com/entra/identity-platform/refresh-tokens)).
Memrain renews it whenever a sync runs, about once an hour. So:

- While an account syncs, its access renews itself.
- While sync is off, nothing renews it. The account row shows **Access ends**
  90 days after it was last used, and from 15 days before that it turns into
  a warning with **Reconnect now**. From that day a notification and doctor
  say so too.
- If the access ends anyway, or an administrator revokes your sessions, or
  your company's sign-in rules now ask for a fresh sign-in, the account turns
  `needs_reconnect` and syncing pauses with nothing lost. Choose
  **Reconnect** on its row; the sync carries on from where it stopped.
- If the **app** is refused (an expired or wrong secret), see
  [Renewing the secret](#renewing-the-secret): no account needs reconnecting.
- If your company disables or removes the app, only the work account turns
  `needs_reconnect` (`connectors status` shows `unauthorized_client` in its
  reason); your personal account keeps syncing. Ask IT to restore the app,
  then reconnect.

## Pausing and withdrawing access

**To pause, choose Turn sync off.** Nothing is read while it is off, and
**Turn sync on** carries on from where it stopped. Mind the 90 days above.

### Withdrawing access

1. **Disconnect** the account in Memrain (type its name to confirm). Memrain
   deletes the access it stored and stops syncing. Pages already synced stay
   until you also delete the account's data (**Delete its data…**).
2. Remove the consent at Microsoft, since Microsoft gives an app no way to
   withdraw it for you:
   - **Personal account:** open
     [account.live.com/consent/Manage](https://account.live.com/consent/Manage)
     (or [account.microsoft.com/privacy/app-access](https://account.microsoft.com/privacy/app-access)),
     find the app by its name and remove its access.
   - **Work account:** ask your IT administrator to remove the app's
     permissions or delete it under **Enterprise apps**. You can remove your
     own consent at [myapplications.microsoft.com](https://myapplications.microsoft.com)
     (**...** on the app, **Manage your application**, **Revoke Permissions**),
     but not your administrator's.

Deleting the app registration in your directory ends every account's access
at once.

## Verification

On the **Connected accounts** page each of the four accounts reads **Syncing** and,
after the first clean run, **Last sync** shows when. From the host:

```bash
docker exec deploy-memrain-1 bun run src/cli.ts connectors status
docker exec deploy-memrain-1 bun run src/cli.ts doctor
```

`connectors status` lists the four accounts as `sync on` with a recent clean
sync; `doctor` (`connector-accounts`, `connector-health`, `notifications`)
names any account that needs a reconnect and an app Microsoft refused. Search
the brain for the subject of a mail, or the title of a meeting, from this
week.

## Troubleshooting

Microsoft's sign-in errors start with `AADSTS`
([error codes](https://learn.microsoft.com/entra/identity-platform/reference-error-codes)).
Microsoft may change them; Memrain only uses them to choose a clearer
message.

| Symptom | Cause | Fix |
|---|---|---|
| Microsoft shows `AADSTS50011` (reply URL does not match) | The registered redirect URI differs from what Memrain sent | [Step 3](#3-add-the-redirect-uri-as-a-web-platform): paste the exact line from step 1 under the **Web** platform |
| Microsoft shows `AADSTS50194` (not configured as a multi-tenant application) | The app's account type is single tenant | [Step 2](#2-register-the-app): the app must be **Any Entra ID Tenant + Personal Microsoft accounts** (in the app, **Authentication**, **Supported account types**) |
| Microsoft shows `AADSTS50020` (account does not exist in tenant) | **Who can sign in** names one directory (an ID or a domain), and the account is not in it: a personal account, or another organization's | [Step 6](#6-save-the-app-in-memrain): choose `common`, confirm, then reconnect every account |
| Microsoft shows `AADSTS700016` (application not found in the directory) | The client ID is wrong, or the app was deleted | Check the client ID on the app's **Overview** page and save it again ([step 6](#6-save-the-app-in-memrain)) |
| Microsoft shows `AADSTS5000225` (tenant blocked due to inactivity) when you sign in to the admin center, and every Microsoft account stops | Microsoft blocked your app's directory as inactive; after 20 days it deletes the directory and the app for good | Contact Microsoft support at once to reactivate the directory ([inaccessible tenants](https://learn.microsoft.com/entra/fundamentals/inaccessible-tenant)); afterwards sign in now and then ([Before you start](#before-you-start)) |
| Microsoft shows **Need admin approval** or **Approval required**, or Memrain says to ask your Microsoft 365 admin (`admin_consent_required`) | Your company keeps consent to this app for an administrator, or Microsoft flagged the app as risky (`AADSTS90094`, `90095`, `65001`, `90093`, `900941`, `900981`) | [Step 11](#11-ask-your-it-administrator-to-approve-the-app), then connect again |
| Memrain says the access was not granted (`consent_declined`) | You chose **Cancel**, or you asked an administrator for approval and chose **Back to app** (`AADSTS65004`) | After a Cancel, connect again and choose **Accept**. After a request, wait until IT has approved the app, then connect again |
| Memrain says you signed in with a different account than the one this row belongs to (`identity_mismatch`) | On a **Reconnect** you picked another account than the row's, or the other of a personal and a work account that share one address | **Reconnect** again and pick the account named on the row (**Personal account** or **Work or school account**). Nothing was changed |
| Memrain says the account came with no email address | The personal account signs in with a phone number | Nothing to fix: it is listed under its sign-in name or ID |
| Memrain reports `scope_mismatch` | A permission was declined, or the app lists permissions beyond the six (nine with Teams; an administrator approved them all) | [Step 5](#5-add-exactly-six-permissions) (and [step 14](#14-add-three-permissions-to-the-app) for Teams): keep exactly those; then ask IT to approve again and connect again |
| Memrain reports `token_exchange` | Microsoft refused the sign-in code: most often the secret's **ID** pasted instead of its **Value**, or `offline_access` missing | Save the secret's value ([step 6](#6-save-the-app-in-memrain)), or add `offline_access` ([step 5](#5-add-exactly-six-permissions)), then connect again |
| A notification says **OAuth app refused by its provider**; accounts stop with `client_rejected` | The secret expired or is wrong (`invalid_client`, `AADSTS7000222` or `7000215`) | [Renewing the secret](#renewing-the-secret); no reconnect needed |
| One account turns `needs_reconnect`, the others keep syncing, and `connectors status` or `doctor` shows `unauthorized_client` in its reason (`7000112`: the app is disabled; `700016`: not in that directory) | That account's organization disabled or removed the app (for the work account, your IT administrator did) | Ask IT whether they disabled or removed the app and to restore it ([For your IT administrator](#for-your-it-administrator)), then **Reconnect** on its row. A new secret does not help |
| Your IT administrator's browser shows **Admin consent recorded at Microsoft** | That is the end of their approval | Nothing: close the tab and connect the work account ([step 12](#12-connect-your-work-account-on-your-company-device)) |
| The work account connects, then turns `needs_reconnect` within hours | A Conditional Access policy blocks the server's renewals | Ask IT about [Conditional Access](#for-your-it-administrator) |
| The account turns `needs_reconnect` after weeks | 90 days without use, or sessions revoked | **Reconnect** on its row; see [Keeping access alive](#keeping-access-alive) |
| The form asks for a new source instead of showing **Save into** | No source of the chosen kind | Add one there, or do [step 8](#8-register-the-four-sources) and reload the page |
| The **Connected accounts** page answers `no_client` | No app is saved for Microsoft | [Step 6](#6-save-the-app-in-memrain) |
| The **Connected accounts** page answers `redirect_uri` | `MEMRAIN_PUBLIC_URL` is unset or not `https` | Fix the domain in your stack settings and redeploy |
| You lost the client secret | Microsoft shows the value only when it is created | [Renewing the secret](#renewing-the-secret) |
| `source_not_owner_only` when you connect Teams chats, or a Teams chats account stops as `forbidden` and names an owner-only source | Its source can be read by other people, and your one-to-one chats would go into it | `memrain sources owner-only <source> on`, then connect again; a stopped account goes on with its next sync |
| A Teams chats account stops as `forbidden` and names `Chat.Read` | The app lacks `Chat.Read`, or the account's grant does not hold it | [Step 14](#14-add-three-permissions-to-the-app), then **Reconnect** the account |
| A Teams transcripts account stops as `forbidden` and names `GraphAccessToTranscriptsDisabled` | Your organization turned Graph access to transcripts off | [Step 15](#15-grant-admin-consent): a Teams administrator turns it back on. The account is asked again at each scheduled sync, once, and needs no reconnect |
| Adding Teams says to ask your Microsoft 365 admin (`admin_consent_required`) | `OnlineMeetingTranscript.Read.All` has no admin consent yet | [Step 15](#15-grant-admin-consent), then **Add Teams** again |
| Teams chats sync but transcripts never appear | Transcription is off for your meetings, or the meetings have no event on your calendar | [Step 15](#15-grant-admin-consent) and [How Teams syncs](#how-teams-syncs-and-its-limits) |
| **Approve for my organisation** answers `invalid_tenant` | **Who can sign in** is `consumers`: personal accounts have no administrator | [Step 19](#19-list-every-permission-in-the-app): save the app for your organization's directory, `organizations` or `common` |

## Related

- [MICROSOFT-IT-REQUEST.md](./MICROSOFT-IT-REQUEST.md): the request to send
  your IT administrator.
- [ENABLE.md](./ENABLE.md): the order to switch connectors on.
- [KEY.md](./KEY.md): the connector key that seals the client secret and the
  tokens.
- [ONEDRIVE-SHAREPOINT.md](./ONEDRIVE-SHAREPOINT.md): OneDrive and
  SharePoint files, through the same app.
- [GMAIL.md](./GMAIL.md) and [GOOGLE.md](./GOOGLE.md): the same for a Google
  account.
- [LOOPS.md](./LOOPS.md): who is waiting on whom, from your mail.

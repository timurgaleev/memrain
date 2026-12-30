# How to connect Slack

Connected to Memrain, the Slack channels you pick land in the brain as one
page per channel per day: who said what, and when, with each thread's replies
under the message that started it. Memrain reads with a bot of a Slack app you
create for your own workspace. It only reads: it never posts, reacts or joins
a channel by itself.

## Prerequisites

- Connectors are on and scheduled: [ENABLE.md](./ENABLE.md) steps 1 to 4 and
  step 6 (connector key, connectors on, a brain-wide daily budget, and the
  scheduler with `connector_sync` enabled). Without step 4 and step 6 no sync
  ever runs; `daemons status` must list `connector_sync` as enabled.
- A source of kind `chat` to hold the channels. The form offers
  only sources of that kind, so register one first:

  ```bash
  docker exec deploy-memrain-1 bun run src/cli.ts sources register team-chat --kind chat --path-prefix chat/
  ```

  Then add it to the read sources of the agents that should see it
  ([ENABLE.md](./ENABLE.md) step 5).
- `MEMRAIN_PUBLIC_URL` set to the brain's https address, if you connect with
  the Connect button (option A below). Slack sends you back to it.
- You can create apps in the Slack workspace, or a workspace admin does it for
  you. Some workspaces only let admins install apps; then an admin approves
  the install.

## What Memrain reads, and what it never reads

- **Only the channels you pick.** Nothing syncs until you tick channels in the
  channel picker, and the bot must be a member of each one: Slack does not let
  a bot read a channel it was not invited to.
- **Public channels** need three bot scopes: `channels:history` (the
  messages), `channels:read` (the channel's name, for the picker) and
  `users:read` (people's names instead of ids).
- **Private channels** are off by default. They need two more scopes,
  `groups:history` and `groups:read`, ticking **Private channels too** when you
  connect, and the bot invited to each private channel.
- **Direct messages are never read with the bot.** A bot only sees messages
  sent to the bot itself, so there is nothing useful there, and the bot is
  never given the `im:` scopes. Your own direct messages are read only when
  you connect your own Slack ([Your own Slack](#your-own-slack)).
- Files are listed by name only (`[file: report.pdf]`). Their contents are
  never downloaded.
- Memrain refuses a token or a grant with any other scope, such as
  `chat:write`. A write scope means the app could post as the bot, and Memrain
  never needs that.

## Step 1. Create the Slack app

1. Open [api.slack.com/apps](https://api.slack.com/apps) and sign in to the
   workspace.
2. Choose **Create New App**, then **From scratch**.
3. **App Name**: anything you like, for example `Memrain`. **Pick a workspace**:
   the workspace whose channels you want. Choose **Create App**.

Keep the app in this one workspace. Do not turn on distribution under
**Manage Distribution**: Slack gives apps distributed to other workspaces
outside the Slack Marketplace much lower limits on reading channel history,
while an app installed only in your own workspace keeps the normal limits.

If you prefer, choose **From a manifest** instead and paste this, with your
brain's address in place of `<host>` (leave out the `groups:` lines to stay
with public channels):

```yaml
display_information:
  name: Memrain
features:
  bot_user:
    display_name: Memrain
    always_online: false
oauth_config:
  redirect_urls:
    - https://<host>/admin/connectors/callback/slack
  scopes:
    bot:
      - channels:history
      - channels:read
      - users:read
      - groups:history
      - groups:read
settings:
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false
```

With the manifest, the scopes and the redirect URL are already set: go on to
step 3.

## Step 2. Give the bot its scopes and the redirect URL

1. In the app's left menu, open **OAuth & Permissions**.
2. Under **Redirect URLs**, choose **Add New Redirect URL**, enter
   `https://<host>/admin/connectors/callback/slack` (your brain's address in
   place of `<host>`; the **Connected accounts** page shows the exact URL with
   a copy button, on its **Providers** tab under **Use your own OAuth app**),
   choose **Add**, then **Save URLs**.
3. Under **Scopes**, in **Bot Token Scopes** (not User Token Scopes), choose
   **Add an OAuth Scope** and add `channels:history`, `channels:read` and
   `users:read`. For private channels add `groups:history` and `groups:read`
   too.
4. Leave **token rotation** off. Memrain stores the bot token and uses it as it
   is; with rotation on, Slack expires the token every 12 hours.
5. Leave **PKCE** off too (Slack cannot switch it back off). Memrain connects
   with the app's client secret and sends no PKCE challenge.

## Step 3. Connect Memrain

Pick one of the two ways. Both end the same: one sealed bot token for the
workspace and a Slack account on the **Connected accounts** page, with its sync off.

### Option A: the Connect button (your app's client ID and secret)

1. In the Slack app, open **Basic Information**. Under **App Credentials**,
   copy the **Client ID**, then choose **Show** next to **Client Secret** and
   copy it.
2. Open the admin console (`https://<host>/admin/`), sign in, and go to
   **Connected accounts**.
3. On the **Providers** tab, in the **Slack** panel, open **Use your own OAuth
   app**, paste the client ID
   and the client secret, and choose **Save app**. The secret is sealed with
   the connector key and never shown again. (Instead of the form, an operator
   can set `MEMRAIN_SLACK_OAUTH_CLIENT_ID` and `MEMRAIN_SLACK_OAUTH_CLIENT_SECRET`
   in the server's environment; an app saved in the form wins.)
4. On the tab **Add account**, in the **Slack** panel, keep **Public channels** ticked, tick
   **Private channels too** only if you want them, pick the `chat` source under
   **Save into**, leave **Slack bot token (optional)** empty, and choose
   **Connect Slack**.
5. Slack shows what the app may read. Choose **Allow**. Slack sends you back to
   the brain; choose **Finish connecting** on the page that opens.

### Option B: paste the bot token

1. In the Slack app, open **OAuth & Permissions** and choose **Install to
   Workspace** (or **Reinstall to Workspace**), then **Allow**.
2. Copy the **Bot User OAuth Token**. It starts with `xoxb-`.
3. On the **Connected accounts** page, tab **Add account**, in the **Slack** panel, pick the `chat` source,
   paste the token into **Slack bot token (optional)** and choose
   **Connect Slack**.

Paste the token into that form only. Do not put it in `.env`, a chat with your
agent, or a brain page. Memrain checks it with Slack (`auth.test`) before it
stores anything: a user token (`xoxp-`) is refused, and so is a token that
holds any scope beyond the read scopes above. Whether private channels are
offered follows from the token's scopes.

A script can call the same route with an admin session cookie and the brain's
own `Origin`:

```
POST /admin/api/connectors/slack/key
{"source_id": "<chat source>", "api_key": "<the bot token>"}
```

## Step 4. Invite the bot to each channel

In Slack, open each channel you want in the brain and type:

```
/invite @Memrain
```

(use your app's name). Or open the channel's details, then **Integrations**,
then **Add apps**. For a private channel, invite the bot the same way.

## Step 5. Pick the channels and switch sync on

1. On the **Connected accounts** page, find the Slack row (it is named after the
   workspace), choose **Manage**, then **Channels**.
2. Tick the channels to sync. A channel the bot is not in yet says so and
   cannot be ticked: invite the bot (step 4), then open **Channels** again.
3. Choose **Save channels**. A channel's first sync reads the last 14 days; to
   go further back, choose **Change** next to **How far back** on the account's
   row ([how that works](./ENABLE.md#how-far-back-an-account-goes)). On Slack's
   free plan nothing older than 90 days can be read.
4. Choose **Turn sync on**. The next sync run (every 15 minutes by default)
   reads the channels, provided `connector_sync` is enabled (see Prerequisites).

## How syncing works

- Each channel day is one page in the `chat` source, in UTC days. A thread
  reply stays with the message that started the thread, with its own date
  when it came on a later day. A private channel's pages say "Private chat
  channel day" under the title and carry `private: true` in their truth.
- **Open in Slack** on the page opens the day's first message; a day stored
  before links were kept opens the channel
  ([who sees it](./ENABLE.md#the-link-back-to-the-original)).
- When a channel turns private in Slack, the days already stored become
  private too, older ones included, from the stored copy and without asking
  Slack (a day Slack no longer returns is kept, not deleted). Up to 200 days
  are re-marked per run (never more than half of a run's item budget); a
  longer history finishes over the next runs. This happens even when the
  account was not granted private channels, and when Slack no longer shows
  the channel to the bot (not found, or the bot removed from it): a channel
  turned private with the bot taken out answers that way.
- `private: true` is a label, not access control: who reads a page is decided
  by its source. Keep private channels in an owner-only source
  (`memrain sources owner-only <source> on`); `memrain connectors status`
  warns about private pages in a source that is not.
- Every run reads each channel's last three days again, and today, with one
  history request per day. A day whose messages did not change costs that one
  request: its threads are not read and nothing is written. An edited or
  deleted message, or a new reply, rebuilds that day's page at once. An edit
  to a thread reply does not change the messages Slack lists for the day, so
  each of those days also reads its threads once a day; such an edit shows up
  by the next UTC day.
- When a channel's first sync takes several runs, each run first reads the
  newest days (today and up to three before it), and then goes on with the
  older ones. A message sent now is in the brain after the next run.
- Once a day the 30 days before those are listed again too, and a day with a
  new reply in one of its threads, or an edited or deleted message, is
  rebuilt. An edit to a reply that old is not seen, and nothing older than
  about 33 days is read again. When Slack limits the app's requests, this
  check waits for the next day.
- A channel day is stored whole up to 5,000 messages; past that, only its
  newest 5,000. A thread keeps its first 5,000 replies. Such a page says it
  holds only part of the day and carries `truncated: true` in its truth.
- A day whose messages were all deleted in Slack is deleted from the brain the
  way any connector deletion is (recoverable for 30 days, see
  [PRIVACY.md](../../PRIVACY.md)). Memrain reads such a day twice before it
  believes it is empty, and
  [again before many go at once](./ENABLE.md#when-items-disappear-at-the-service).
  The days of a channel the account can no longer read stay until you choose.
- Slack's free plan hides messages older than 90 days without deleting them. A
  day stored before Slack hid it keeps its page.
- Taking a channel off the list stops reading it. Choose whether its pages stay
  or are removed ([how that works](./ENABLE.md#leave-something-out-of-an-account)).
  **Delete its data…** on the account removes everything the account brought in.
- A channel the bot was removed from, or a private channel the account was not
  granted, is held as one failing item on the account; the other channels keep
  syncing. The hold clears by itself once the channel can be read again.
- Slack's rate limits are waited out when Slack says how long to wait (up to a
  minute). A longer wait ends the run as partial, and the next run carries on
  from where it stopped.
- Everything synced is outside text: it is marked untrusted, credentials found
  in it are cut out, and it never counts as an instruction to an agent.
  Reading costs nothing in model calls; only the usual embeddings of new pages
  are paid, under the account's daily cap.

## Your own Slack

Besides the workspace bot, you can connect your own Slack in the admin panel:
**Connected accounts → Add account**, then **My own Slack instead** in the
**Slack** panel. You sign in to Slack as yourself and Memrain reads, with your
own token, every conversation you are in: public and private channels, group
messages and direct messages.

### What to set up once

The same Slack app serves the bot and your own sign-in. In the app at
`api.slack.com/apps`:

1. Open **OAuth & Permissions**. Under **Scopes**, in **User Token Scopes**
   (not Bot Token Scopes), add `channels:history`, `channels:read`,
   `groups:history`, `groups:read`, `im:history`, `im:read`, `mpim:history`,
   `mpim:read` and `users:read`. No write scope.
2. Keep the redirect URL from step 2, the app's client ID and secret saved in
   the Slack panel (option A, step 3), token rotation off and PKCE off.
3. Keep the app internal to the workspace. Slack gives apps distributed
   outside it far lower history limits.

A pasted token is always the bot's. Your own token comes only through the
Connect button, so it is always tied to the Slack user who signed in.

### What lands, and who sees it

- Everything lands in a chat source you made owner-only
  (`memrain sources owner-only <source> on`). Memrain refuses your own Slack
  into any other source. While the source holds that account or pages it
  read, it cannot be made shared again: disconnect the account and erase its
  data (**Delete its data…**) first. One page per conversation per UTC day, as
  for the bot.
- Direct messages, group messages and private channels say "Private chat"
  under the title and carry `private: true`. A direct message is titled with
  the other person's name, a group message with the others in it.
- Your own messages are marked as yours, so answers from the brain know which
  speaker you are.
- In a group message or a private channel, a message waits for your reply only
  when it mentions you or answers in a thread you started or wrote in. An
  `@here` or `@channel` does not count, and public channels are never judged
  ([LOOPS.md](./LOOPS.md)).
- **Conversations** next to the account lists every conversation you are in;
  untick one to skip it. Choose whether what was already read stays or is
  removed ([how that works](./ENABLE.md#leave-something-out-of-an-account)).
- New conversations are picked up on the next run, and one you leave is no
  longer read (its pages stay).

The account is shown as `<workspace> (@<name>)`. A Slack user can be connected
once in the brain; a second connect of the same user is refused
(`account_not_owned`).

### Limits

Slack's history limit is per app and workspace (about 50 requests a minute),
shared by the bot and your own sign-in. Every account of one workspace queues
on one budget, and all of them wait together when Slack answers 429 with a
Retry-After. Each run makes at most 300 requests
(`MEMRAIN_SLACK_REQUESTS_PER_RUN`) and continues where it stopped on the next
run; each run starts at a different conversation, so a long list is covered
over several runs. A run reads each conversation once (one history request for
all its days). A public channel that another account of the workspace read
within the last 15 minutes is taken from that read instead of asking Slack
again. A channel that any list shows private or archived is never shared that
way. The shared reads stay in the app's memory, at most 64 MB by default
(`MEMRAIN_SLACK_SHARED_WINDOW_BYTES`, `0` turns sharing off; 100 busy public
channels take about 28 MB): run one app container per brain.

Disconnecting your own Slack revokes its token at Slack (`auth.revoke`); the
bot's connection does not change. With token rotation on, Memrain revokes the
access token (Slack's auth.revoke takes no refresh token) and renews an
expired one first. Leave rotation off all the same, as for the bot.

## Disconnecting

**Disconnect…** on the account revokes the bot token at Slack (`auth.revoke`)
and drops it from the brain. A pasted token is revoked too: to connect again,
reinstall the app in Slack and paste the new token. The synced pages stay
until you delete them with **Delete its data…**. To remove the app from Slack
altogether, open the app's **Basic Information** page and choose
**Delete App** at the bottom.

## Troubleshooting

| What you see | Why | Fix |
|---|---|---|
| `no_client` when you choose Connect Slack | No Slack app saved and none in the environment | Save the app's client ID and secret (option A, step 3), or paste a bot token (option B) |
| Slack says the redirect URL does not match | The app's Redirect URLs lack the brain's callback address | Add `https://<host>/admin/connectors/callback/slack` exactly (step 2) |
| `token_exchange` after Slack's consent screen | PKCE may have been switched on for the app; Memrain connects without it | Paste the bot token instead (option B), or create a new app with PKCE left off |
| `scope_mismatch` | The token or grant has a scope beyond the read scopes, such as `chat:write` | Remove the extra scope under **OAuth & Permissions**, reinstall the app, connect again |
| `key_invalid` when pasting | Not a bot token (a user token starts with `xoxp-`) | Copy the **Bot User OAuth Token** (`xoxb-`); your own Slack connects with the Connect button |
| `scope_mismatch` on your own Slack | The app lacks a user scope, or has a user write scope | Add exactly the user scopes in [Your own Slack](#your-own-slack), remove any other, connect again |
| `account_not_owned` on your own Slack | That Slack user is already connected in the brain | Disconnect the existing account first |
| `service_combination` | The workspace's channels and **My own Slack instead** were ticked together | Connect one at a time |
| `source_not_owner_only` | The owner's own Slack was pointed at a chat source others may read | `memrain sources owner-only <source> on`, then connect again |
| A channel cannot be ticked in the picker | The bot is not in the channel | `/invite @<your app>` in the channel (step 4) |
| No private channels in the picker | The account has no private-channel scopes | Add `groups:history` and `groups:read`, reinstall, connect again with **Private channels too** |
| The account shows `needs_reconnect` | Slack no longer accepts the token (revoked, app removed or reinstalled) | Connect again: option A, or paste the new token (option B) |
| A held item `slack_not_in_channel` | The bot was removed from a picked channel | Invite it back; the hold clears on the next run |

## Related

- [ENABLE.md](./ENABLE.md): turn connectors on.
- [KEY.md](./KEY.md): the connector key that seals the token.
- [CONFIGURATION.md](../CONFIGURATION.md): `MEMRAIN_SLACK_OAUTH_CLIENT_ID`,
  `MEMRAIN_SLACK_OAUTH_CLIENT_SECRET` and the shared connector settings.

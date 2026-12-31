# Notifications and health alerts

Memrain tells the owner when something needs attention: a connector that lost
its authorization, pages that wait to be kept or removed, or something that simply
stopped working. Every notification shows in the admin panel under **System →
Problems** and in `memrain doctor` (`notifications`). Channels send it on to Telegram,
Slack, Teams, Google Chat or a signed webhook.

A notification is a pointer, not a copy. It holds a kind, a reference (an
account id, a source, a path) and a link into the admin. Messages are built
from labels only: a connector's name, a count, hours, gigabytes. They never
carry page text, a transcript, a mail subject, an address or an error body.

## What each alert means

| Kind | Message | Opens when | Clears when |
|---|---|---|---|
| `webhook_failing` | VoiceNotes meetings are not saved: the last 3 recordings failed | The last 3 VoiceNotes webhook jobs of a source all failed (`MEMRAIN_ALERT_WEBHOOK_FAILING_COUNT`). No recordings at all never alerts: silence looks the same as an outage. A revoked integration never alerts. | The next recording saves, or the integration is revoked. Quiet days alone never clear it. |
| `connector_stalled` | Google Drive sync has not worked for 6 hours | An enabled, active account has had no clean run for 6 hours, or 3 hours for a mailbox or calendar (`MEMRAIN_ALERT_CONNECTOR_STALL_HOURS`, `_MAIL`). A run that found nothing new counts as clean. Quiet hours do not count, two 15-minute sync slots are added, and a never-synced account ages from when it was set up. Nothing alerts while connectors, the scheduler or `connector_sync` are off or paused, or while a first backfill is still taking items or deferring under backpressure; past the first backfill only a clean run counts, except that an account that reads only files (Google Drive, OneDrive, SharePoint) opens no alert while a whole drive is listed again, for example after folders were excluded: its runs end on their item cap and the listing moved in the last 36 hours. A run that finds the cap already spent counts as the run before it did. | The next clean run, or while a whole drive is listed again the next run that takes files and ends on its item cap, under the same 36-hour condition. |
| `telegram_webhook_lost` | Telegram is not delivering messages to Memrain: the bot has no webhook | Telegram reports the bot's webhook missing, pointing elsewhere, or failing (a delivery error in the last 30 minutes with updates waiting). Checked at most every 15 minutes. | Telegram reports the webhook back, or the bot is connected again. |
| `jobs_failing` | 12 background jobs failed in the last hour | More than 10 jobs ended failed in the last hour (`MEMRAIN_ALERT_JOBS_FAILING_COUNT`), not counting notification runs or VoiceNotes ingest. | 3 or fewer in the last hour (`MEMRAIN_ALERT_JOBS_FAILING_CLEAR`). |
| `disk_low` | Server disk is almost full: 1.8 GB free | Under 15 % or 2 GB free on the filesystem holding `/` (`MEMRAIN_ALERT_DISK_*`). The container shares the host disk, so a full docker build cache shows here. | Over 20 % and 2 GB free. |
| `source_unread` | No app can read source me-drive | A source holds live pages that no live credential reads (`MEMRAIN_ALERT_SOURCE_UNREAD`); the code corpus and sources marked private are left out. Its first run is baseline. | A credential is opened to it on the **Connected accounts** page, or its warning is hidden there. |
| `folder_stopped` | Folder team-drive on the server has not been readable for 7 hours | A folder source that `folder_sync` reads has been offline for 6 hours, as its own scans found it, or many of its files are gone at once and Memrain kept their pages (`MEMRAIN_ALERT_FOLDER_STOPPED`). Quiet hours do not count. A folder that nothing reads on a schedule never alerts. Its first run is baseline. | A scan reads the folder again. For missing files: they are back, or whoever runs the server confirms them with `memrain folder sync <source> --allow-mass-delete`. |
| `client_secret_ending` | The client secret of your Microsoft app ends on 16 Nov 2028; its accounts stop syncing then | The end date you saved with your own OAuth app is 30 days away or less, or has passed (`MEMRAIN_ALERT_CLIENT_SECRET_ENDING`). Sent once more 7 days before if it is still open. An app without a date never alerts. | A new secret or a later date is saved, or the app is removed. |
| `needs_reconnect` | A connector needs to be reconnected | An account lost its authorization. | It is reconnected. |
| `access_ending` | A connector's access ends soon | A Microsoft sign-in that nothing used has 15 days or less of its 90 left, or is past them: every sync renews it, so this is an account whose sync is off. Or a GitHub token is 14 days or less from its own end date. | The account syncs again, is reconnected, or is disconnected. |
| `deletions_held` | A connector has pages that wait to be kept or removed | Something on the account needs a person: items that can no longer be opened at the service, files in a folder that was left out, or more pages past the age limit than are deleted without asking. Sent once, however many follow. Never for items Memrain is still asking the service about: that settles by itself. | Nothing on the account waits for an answer any more: it was given, or the items can be opened again. |
| `items_held` | Some connector items are held | Items failed repeatedly. | They are read, or the owner retries them. |
| `spend_path_paused`, `daemon_auto_paused`, `write_gate_hold`, `oauth_client_rejected` | (one sentence each) | As before: a spend path paused, a daemon auto-paused, writes held, an OAuth app refused. | The problem is resolved. |

Health alerts stay open for at least 30 minutes once opened
(`MEMRAIN_ALERT_MIN_OPEN_MINUTES`), so a check that flaps does not page and
then say "works again" minutes later. `client_secret_ending` closes at once,
because you end it yourself. Each kind has its own switch:
`MEMRAIN_ALERT_<KIND>=0` turns it off, and its open notification closes
without a recovery message. docs/CONFIGURATION.md lists every setting.

## Turning delivery on

Notifications show in the admin without anything else. Sending them anywhere
needs the `notifications` daemon:

```bash
# in the server environment
MEMRAIN_DAEMONS=1
# once
memrain daemons enable notifications
```

The daemon runs every 5 minutes. It checks the Telegram webhook, reconciles
the notifications, sends what is due on each channel and purges old ones.
Channels are sent to side by side, at most 5 messages each per run, and no
send starts after 3 minutes, so a channel that times out cannot hold up the
others.
`memrain doctor` warns when deliveries wait for more than an hour.

## Channels

The card **Where problems are sent** on **System → Problems** lists every channel and
whether it is sending. For each channel you can:

- choose **Health alerts only**, to skip the other kinds;
- untick **Say when fixed**, to skip the recovery message;
- use **Send test** to send one test message.

Each channel keeps its own delivery state and retries a failed send after 5,
15, 60 and 240 minutes, then marks it failed. One channel failing never holds
up another.

A recovery message ("Google Drive sync works again") goes only to a channel
that got the alert. When a problem comes back within the hour:

- a channel that was told it was fixed hears about it again;
- a channel that was never told it was fixed is not told twice.

Turning alerts on does not page for what was already wrong. A new channel's
first reconcile, and the health checks' first run on a brain, record what is
open at that moment as baseline (a cancelled delivery with error `baseline`):
it is not sent, gets no recovery message, and stays on the admin page.

A channel added later gets the problems that open from then on. A removed
channel takes its pending messages with it. Narrowing a channel to health
alerts cancels what it no longer carries.

### Telegram

Telegram is set up on its own card. See docs/connectors/TELEGRAM.md:

1. Save the bot token.
2. Connect.
3. Link your chat.
4. Tick **Tell the owner about problems**.

The Telegram channel then appears as sending. A lost Telegram webhook is never
sent through Telegram. Add a second channel to hear about it; with none, the
**Problems** page and `memrain doctor` show it and say it cannot be sent
anywhere.

### Slack

1. In Slack, create an app with **Incoming Webhooks** on, add a webhook to the
   channel, and copy its URL (`https://hooks.slack.com/services/...`).
2. On **System → Problems**, select **Add a channel**, pick Slack, paste the
   URL, name it, and select **Add channel**. The admin asks for your passkey
   when the session needs a step-up.
3. Select **Send test**.

### Teams

Use a Workflows webhook: in the Teams channel, choose **Workflows** and then
**Post to a channel when a webhook request is received**. Copy the URL it
gives (`https://<name>.<region>.logic.azure.com/workflows/...`). A classic
Incoming Webhook connector URL (`https://<tenant>.webhook.office.com/webhookb2/...`)
also works while Microsoft still runs them. Add it as for Slack, picking
Teams. Messages arrive as an Adaptive Card with one line of text.

### Google Chat

In the Google Chat space, open **Apps & integrations**, then **Webhooks**, add
one and copy its URL
(`https://chat.googleapis.com/v1/spaces/<space>/messages?key=...&token=...`).
Add it as for Slack, picking Google Chat.

### The morning digest in a channel

A Slack, Teams or Google Chat channel can also carry your morning digest:
tick it under **My settings → Morning digest → Send to** (see
[DIGEST.md](./DIGEST.md)). Everyone who can read the channel sees your whole
digest (names, subjects, reasons), so use a channel only you read.

### Signed webhook

The signed webhook is set with `MEMRAIN_NOTIFY_WEBHOOK_URL` and its secret
(docs/CONFIGURATION.md). It sends `{version, id, kind, link, created_at}`
signed with HMAC-SHA256. Recovery messages are off for it by default. When
switched on, a resolved problem sends the same id with `event: "resolved"` and
`x-memrain-event: resolved`.

Delivery is at least once, so drop a POST you already have. Compare three
headers together: `x-memrain-notification-id`, `x-memrain-event` (`opened` or
`resolved`) and `x-memrain-generation`. The generation starts at 1 and goes up
when the same notification is told again: the second reminder before a client
secret ends, or a problem that comes back soon after it was resolved. A
receiver that compares only the id, or the id and the event, misses those.

It is sent like a Slack or Teams message (below): the host is resolved once
and refused when any answer is loopback, private or link-local, the
connection goes to that same address, no redirect is followed, at most 64 KiB
of the answer is read, and the POST times out after 10 seconds.

## Email delivery

The morning digest can also go out by email, through an SMTP server you
choose. Set it up under **System → Services**, card **Email**: the
server, port, connection security, user name, password and From address, then
**Send test email**, which goes to the address under **Send a test to**.

- **Use your own domain.** The From address should be on a domain you
  control, with SPF and DKIM set up for it at your mail provider; without
  them digests land in spam.
- **Microsoft 365 and Google Workspace** restrict plain SMTP sign-in. Use an
  app password for the account, where your admin allows it, or a sending
  relay: Amazon SES (SMTP credentials from the SES console), Postmark or
  Mailgun each give a server, a user and a password for this form.
- **Always encrypted.** Port 587 uses STARTTLS and port 465 TLS; a server
  that does not offer encryption is refused, and its certificate is checked.
  Mail goes only to a public address, resolved once per send (a relay on the
  same host or network needs `MEMRAIN_SMTP_ALLOW_PRIVATE`, docs/CONFIGURATION.md).
- **The password is sealed** in the connector vault, never shown again, and
  kept only for the server and user it was saved with: change either and
  enter it again.
- **Unsubscribe in one click.** Every digest email carries `List-Unsubscribe`
  and `List-Unsubscribe-Post` (RFC 8058), so the mail client's unsubscribe
  button works. Opening the link only shows a page with a button; the button
  stops the digest at that address. No email has a tracking pixel.
- **Bounces.** When the receiving server refuses the address three times in
  a row, Memrain stops sending to it and opens an `email_bouncing`
  notification. Check the address and switch it on again.

## How channel URLs are kept

A Slack, Teams or Google Chat webhook URL is a credential: whoever has it can post into
the channel. Memrain keeps it as follows:

- **Sealed.** The URL is encrypted in the connector vault (AES-256-GCM under
  `MEMRAIN_CONNECTOR_KEK`), bound to its channel row. `memrain connectors
  rotate-kek` reseals it with the other connector secrets.
- **Never shown again.** Only the URL's host is shown. The URL is never
  returned by the API or written to a log.
- **Checked against known hosts.** It must be https to `hooks.slack.com`,
  `*.webhook.office.com`, `*.logic.azure.com` or `chat.googleapis.com`
  (`/v1/spaces/<space>/messages` with only `key` and `token`), in their URL
  shape, with no credentials, port or fragment.
- **Sent safely.** Each send resolves the host once and refuses a loopback,
  private or link-local address. It connects to that same address, follows no
  redirect, reads at most 64 KiB of the answer and times out after 10
  seconds.
- **No secret in error codes.** A delivery error is a short code (`http_500`,
  `timeout`, `private_address`, `vault_unreadable`), never a response body.

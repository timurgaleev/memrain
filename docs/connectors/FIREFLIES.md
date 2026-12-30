# How to connect Fireflies

Fireflies records and transcribes your meetings. Connected to Memrain, each
meeting lands in the brain as a meeting page with its transcript and summary. Fireflies has no OAuth sign-in for this: you give Memrain an API key.

## Prerequisites

- Connectors are on: [ENABLE.md](./ENABLE.md) steps 1 to 3.
- A source of kind `meeting` to hold the meetings. The form offers
  only sources of that kind, and offers to add one when there is none
  ([ENABLE.md](./ENABLE.md) step 5).
- A Fireflies account whose meetings you want in the brain.

## What the key can do

A Fireflies API key belongs to one Fireflies user and is sent as a bearer
token (`Authorization: Bearer <key>`) to `https://api.fireflies.ai/graphql`.
Fireflies documents no read-only or scoped key: the same key can also call the
API's write operations (deleting a transcript the user owns, for example).
Memrain only sends read queries with it, never a mutation, and stores it sealed with the connector key
([KEY.md](./KEY.md)), like an OAuth token. It is never shown again after you
save it, and never written to a log.

Anyone who has the key can act as that Fireflies user through the API, so
treat it like a password.

## Steps

### 1. Copy your API key from Fireflies

1. Sign in at [app.fireflies.ai](https://app.fireflies.ai).
2. Open **Integrations**, then **Fireflies API**.
3. Copy the API key.

(Source: [Fireflies API authorization](https://docs.fireflies.ai/fundamentals/authorization).)

### 2. Paste it into Memrain

1. Open the admin console (`https://<your host>/admin/`) and sign in.
2. Open **Connected accounts**, tab **Add account**.
   In the **Fireflies** panel, pick the `meeting` source under **Save into**.
3. Paste the key into **Fireflies API key** and choose **Connect Fireflies**.

Paste the key into that form only. Do not put it in `.env`, a chat with your
agent, or a brain page.

The form posts to the admin API, which a script can call the same way with an
admin session cookie and the brain's own `Origin` (admin writes refuse any
other origin):

```
POST /admin/api/connectors/fireflies/key
{"source_id": "<meeting source>", "api_key": "<your key>"}
```

Memrain asks Fireflies who owns the key (the `user` query), seals the key, and
answers with the account; the key is never echoed back. A new account starts
with its sync off: switch it on from its row. Saving a working
key again for the same Fireflies user replaces the sealed key and resumes an
account paused as `needs_reconnect` from where it stopped.

### 3. Let it sync

With `connector_sync` enabled ([ENABLE.md](./ENABLE.md) step 6), the account
syncs within 15 minutes. The first sync reads the last 90 days of meetings.
To go further back, choose **Change** next to **How far back** on the account's row
([how that works](./ENABLE.md#how-far-back-an-account-goes)).
Every later run reads again the 48 hours before where it stopped. A meeting
Fireflies is still processing waits until it has a summary (see below).

## What lands in the brain

Each transcript becomes one meeting page in the source you picked:
participants, the Fireflies summary and action items once Fireflies has
produced them, and the transcript as speaker turns with the time each turn
began. A long transcript is stored whole across part pages. Participants who
already have a `people/` page in that source or the default source get an
`attended` link; everyone else becomes a wanted entry, never a page.

The page has **Open in Fireflies**, the link Fireflies gives for the transcript
([who sees it](./ENABLE.md#the-link-back-to-the-original)).

Everything a transcript holds is outside text from whoever spoke in the
meeting. It is secret-scanned, marked untrusted and passes the write gate as
outside text; nothing in it is ever acted on.

## How a sync works

- The first run lists transcripts created in the last 90 days; later runs list
  the window since the previous run plus 48 hours, 50 transcripts a request.
  A window longer than one page is listed again (up to three passes) until a
  pass finds no transcript it had not seen, so a
  meeting added or deleted while the run pages through the list is not
  skipped; a list that keeps changing leaves the window open for the next run.
- While that window stays open over several runs, each run first lists the last 48
  hours and stores the new meetings in it, and then goes on with the rest. This
  costs one more list request a run.
- A transcript with no summary yet is not stored. Its id and summary status
  are kept; it is fetched again when the listing shows its summary status
  changed, and once 48 hours after the meeting began (it is then stored
  without one). It leaves the queue once stored or gone from Fireflies. One
  whose fetch fails three times, or still fails seven days after the meeting,
  is dropped from the queue and held on the account.
- A transcript whose title, time, length, people or summary status changed is
  fetched again, and one younger than 48 hours is read again once a day so an
  edit to its text lands. Fireflies reports no edit time, so an edit made later
  than that is not picked up.
- About once a day every transcript id the key can see is listed. A stored
  transcript missing from that list is asked for by id. When Fireflies answers
  "not found" for a meeting the key's owner organized, it was deleted: its
  page and parts are soft-deleted with a receipt that
  holds no meeting text, out of search at once and restorable with
  `page_restore` for 30 days, after which the purge removes them for good
  (see [PRIVACY.md](../../PRIVACY.md)). For someone else's meeting, or one
  stored before Memrain noted whose it is, the same answer can mean it is no
  longer shared with you, so the page
  [stays until you choose](./ENABLE.md#when-items-disappear-at-the-service).
- A key Fireflies refuses pauses the account as `needs_reconnect`, opens a
  notice and keeps every page and cursor.

## Rate limits

Fireflies limits API calls per plan (checked against
[Fireflies API limits](https://docs.fireflies.ai/fundamentals/limits)):

| Plan | Per minute | Per day |
|---|---|---|
| Free | 30 | 500 |
| Pro | 60 | 5,000 |
| Business | 60 per paid seat, pooled, up to 1,200 | no daily cap |
| Enterprise | 60 per paid seat, pooled, up to 2,400 | no daily cap |

The daily quota resets at midnight UTC. Past a limit Fireflies answers
`429 Too Many Requests` with a `Retry-After` header; the run stops `partial`
and the next run continues from where it stopped. Memrain spaces its calls at
least two seconds apart, under every plan's per-minute limit. The spacing and
the daily count belong to the key: one key pasted into two sources shares
them. On the Free plan a first sync of a busy 90 days can take
more than one day.

## Verification

```bash
docker exec deploy-memrain-1 bun run src/cli.ts connectors status
```

The Fireflies account is listed under `accounts:` with a recent clean sync and
its last run. Search the brain for the title of a recent meeting.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| The account shows `needs_reconnect` | Fireflies refused the key (revoked or regenerated) | Copy the current key from Fireflies, choose **Enter the Fireflies key again** on the account's row, and save it under **Connect Fireflies** into the same source |
| Runs stop `partial` every day | The daily quota of your plan is used up | Wait for midnight UTC; the backlog drains over the next days |
| A recent meeting is missing | Fireflies has not produced its summary yet | It is stored once the summary exists, or 48 hours after the meeting began |
| A meeting has no summary | Fireflies produced none within 48 hours of the meeting | Nothing to fix; the transcript is stored without one |
| The **Connected accounts** page answers `connectors_disabled` | Connectors are off or the connector key did not load | [ENABLE.md](./ENABLE.md) step 3 |

## Disconnecting

Each account is pinned to the Fireflies user whose key connected it (Fireflies'
user id). A new key for the same address but another Fireflies user is refused
(`identity_mismatch`), so a reused address never brings another person's
meetings into this source. An account connected before this pin is pinned by
the next key saved for it.

Disconnect the account on **Connected accounts**, under **Manage**. Memrain deletes the stored key.
The key itself stays valid in Fireflies: regenerate it there if you want it
dead. Pages already synced stay in the brain unless you also remove the
account's data.

## Related

- [ENABLE.md](./ENABLE.md): the order to switch connectors on.
- [KEY.md](./KEY.md): the connector key that seals the API key.
- [GOOGLE.md](./GOOGLE.md): Google Calendar, which Fireflies meetings link to.

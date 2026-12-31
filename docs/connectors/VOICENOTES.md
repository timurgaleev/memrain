# How to connect VoiceNotes

[VoiceNotes](https://voicenotes.com) records and transcribes meetings: calls in
Zoom, Teams, Google Meet and Slack, and conversations in person. With its
webhook pointed at Memrain, every new or changed recording lands in the brain as
a page a few seconds later. No connector key and no
`MEMRAIN_CONNECTORS_ENABLED` are needed: VoiceNotes sends, Memrain listens.

Every recording is a meeting. It is listed under **Library → Meetings** beside
the transcripts of Teams and Fireflies and the meetings written by hand, with
VoiceNotes named as its recorder, and `page_list {kind: "meeting"}` returns it.
The keep time of a connected account's meetings does not apply: Memrain never
deletes a recording from VoiceNotes by age.

## How it works

VoiceNotes posts each event as JSON to a URL you give it, and it signs nothing
and sends no auth header. The URL is therefore the only credential:
`https://<your host>/hooks/voicenotes/<token>`, with a token of 32 random bytes.
Memrain checks a request against the token's SHA-256. Beside it, it keeps a copy
of the token sealed with the connector key (AES-256-GCM), so that you can look up
the URL you use; without `MEMRAIN_CONNECTOR_KEK` there is no copy and the URL is
shown once. You can show, rotate or revoke it.

Each accepted event is queued as a `webhook_voicenotes` job and written as one
page per recording:

- **Slug**: `voicenotes/<YYYY-MM-DD>-<id>`, the date of the event's timestamp in
  UTC and the recording id in lowercase. The slug is keyed on the id alone, so
  the untitled `created` event and the titled `updated` that follows land on the
  same page. A later edit stays on the page the recording first got, even on
  another day, and so does an edit to a recording filed before this webhook existed.
  Ids that fold to the same slug (`A_B` and `a-b`) get separate pages: the
  second gets a short hash of its id appended. Pages written here keep the raw
  id in their header (`voicenotes_id`); a page filed by the old workflow is
  reused only by an id that its frontmatter quotes unchanged.
- **Page**: type `note` (a meeting all the same: its place says so), tag `voicenotes` (plus `voicenotes_event_at` and
  `voicenotes_event_rank` in its header, the newest event applied), the recording title as page title
  and `#` heading, the transcript as body (cut at 200,000 characters), and
  `date` plus `voicenotes_id` in the frontmatter.
- **Your own changes**: rename the page and later edits of the recording follow
  it; it stays a meeting. Text you add on a new line after the transcript stays
  below it when VoiceNotes sends a newer transcript. Change the transcript itself
  and the page is yours: a newer one is not written over it, and the card says so.
  When the lines you added repeat how the newer transcript ends, Memrain cannot
  tell yours from the recording's, so it keeps your page as it is.
- **A deleted page**: delete the page and it stays deleted. A later edit of the
  recording is held, and the card says so; an event older than what the page
  holds is skipped as usual. Restore the page, then change the recording in
  VoiceNotes: the next change is written again, the held one is not sent twice.
- **Kept events**: `recording.created` and `recording.updated`, with an id and a
  transcript. Deletes, summaries, to-do lists and main points are answered `200`
  and dropped.
- **Order**: events are applied by their timestamp (an `updated` wins a tie),
  so a `created` that arrives late cannot overwrite a newer `updated`. An event
  whose write fails does not block older ones, and wins again when retried.
  Sending the same event again changes nothing.
- **Trust**: the page is written through the normal write path (secret scan,
  quarantine and write gate, versions), as `webhook:voicenotes`, never as you,
  and its trust tier is `external`: a transcript is outside text.

## Steps

### 1. Generate the URL in Memrain

1. Open the admin console (`https://<your host>/admin/`) and sign in.
2. Under **System → Services**, on the **VoiceNotes** card, pick the source the
   meetings are written into and select **Make a link**. Confirm with your passkey
   when asked. Only your own sources (kind `vault`, `memory` or `other`) are
   offered; the one with your notes is preselected. A connector's source (a
   calendar, a mailbox, a drive) is refused with `400`: its connector writes it,
   and the job would refuse to write there too.
3. Copy the URL. With a connector key on the server, **Show the link** on the same
   card shows it again; without one it is shown only now.

VoiceNotes calls the URL from the internet, so your host must be reachable
there (the Cloudflare tunnel or the Caddy ingress); `POST /hooks/*` needs no
bearer.

### 2. Add it in VoiceNotes

1. In VoiceNotes open **Settings → Integrations → Webhooks** and add a webhook.
2. Paste the URL.
3. Enable **Creating notes** and **Updating notes**. Other events are dropped
   anyway, they only add noise.

(Source: [VoiceNotes: set up webhooks](https://help.voicenotes.com/en/articles/9895482-set-up-webhooks).)

### 3. Check it

Make a short recording. Its trail is request accepted → job queued → job
outcome, and only a filed outcome means the meeting is in the brain:

1. **Request accepted**: VoiceNotes got `202`. The time of the last recording
   moves and **System → Calls by apps** shows a `webhook_voicenotes` call. Nothing is written yet.
2. **Job queued**: a `webhook_voicenotes` job waits for the worker, usually for
   seconds.
3. **Job outcome**: read it on the VoiceNotes card or under **System → Tasks**,
   **Runs that failed or wait**. A
   filed recording also shows as a `webhook:voicenotes` row in `get_ingest_log`;
   a failed job writes no ingest-log row, its outcome lives on the job.

The VoiceNotes card lists the latest events with their outcome, each linked
to where you can act on it:

- **Filed**: linked to the page.
- **Filed, held out of search**: the page is in the brain, but indexing held it
  out of search. When the write gate opened an item for it, the link goes to
  **To review**, where you save it anyway or keep it out. Otherwise the quarantine check
  held it: the link opens the page, and `memrain quarantine clear <slug>` on the
  brain host releases it.
- **Not filed, held**: the page write itself was held, so nothing was written.
  If an item waits under **To review** the link goes there; otherwise it goes to the job,
  and the card says why (for example the transcript was edited by hand,
  and the webhook leaves such a page alone).
- **Skipped**: a newer event already holds the page.
- **Queued**: not written yet.
- **Failed**: a fixed error code (`source_not_writable`, `permission_denied`,
  `version_conflict`, `timeout`, `stall`, …; never the transcript's text), linked to
  the `webhook_voicenotes` runs under **System → Tasks**
  (`#jobs/webhook_voicenotes`), which show each job's error as such a code.

## Show, rotate or revoke

- **Show the link**, on the VoiceNotes card, asks for your passkey and shows the
  URL in use. A URL made before 0.59.0 can be shown once the next recording has
  arrived through it; until then the card says so.
- **Replace the link** asks first, then makes a new URL. The old one keeps
  working for an hour, long enough to paste the new one into VoiceNotes.
- **Stop the link** ends the URL, and an old one still in its hour, at once. A
  revoked or unknown URL answers `404`, the same answer as one that never existed.
  Use it the moment a URL may have leaked, then make a new one.

## Limits

- 30 requests a minute per sending address, checked before the URL is looked
  up; then, for a URL that matched and before its body is read, a burst of 30
  and 120 requests an hour; then a burst of 120 and 1,000 events a day. Both
  apply to the URL. Over either limit the answer is `429`. Requests
  with a wrong URL do not count against the real one, and neither does an event
  sent again while its first delivery is queued or filed: it is answered with
  the same job.
- An event timestamp more than five minutes in the future counts as the time it
  arrived, so it cannot freeze a page against later updates.
- A body over 1 MiB is refused with `413` before it is read.
- The token is kept out of every log line, error, job and request-log row, and
  every answer carries `Cache-Control: no-store`. Memrain's own proxies do not
  log request paths (cloudflared at its default level, the Caddy ingress without
  an access log); if you put another proxy in front, keep its access log off
  for `/hooks/` or have it drop the path.
- The transcript is secret-scanned when it arrives, before it is queued, and
  a credential in it is redacted there. The original of a redacted value is not
  kept.

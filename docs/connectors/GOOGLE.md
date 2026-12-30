# How to connect Google Calendar

This guide sets up a Google Cloud OAuth client of your own and connects your
calendar to Memrain. When you finish, your meetings land in the brain as
calendar pages and show up in the chronicle.

Memrain asks Google for read access only: it never creates, changes or
deletes an event. The client is yours (bring your own, "BYO"): no Memrain
project sits between you and Google. The same project and client also serve
Gmail and Google Drive: see [GMAIL.md](./GMAIL.md) and
[GOOGLE-DRIVE.md](./GOOGLE-DRIVE.md) once this guide is done.

## Prerequisites

- Connectors are on: [ENABLE.md](./ENABLE.md) steps 1 to 3.
- `MEMRAIN_PUBLIC_URL` is your public `https://` address (bootstrap writes it
  from your domain). Google sends your browser back to an address built from
  it.
- A Google account that can create a Google Cloud project. For a company
  calendar, the Workspace admin may have to allow it.

## What Memrain asks for

| Scope | Why |
|---|---|
| `openid`, `email` | To learn which Google account connected; the account is labelled with its verified address |
| `https://www.googleapis.com/auth/calendar.readonly` | To read your calendars and events |

The connect flow requests exactly these and refuses a grant that adds or drops
one. Google merges every scope a user granted one client into each new grant,
so once Gmail is connected with the same client, a calendar connect also asks
for `gmail.readonly` ([GMAIL.md](./GMAIL.md)); the calendar account still
reads only calendars. `calendar.readonly` is a sensitive scope in Google's terms: fine for an
app in Testing with you as a test user, but it needs Google's verification
before an app in production can show it to anyone else.

Gmail's `gmail.readonly` is a **restricted** scope, a stricter class: an app
in production that asks for it needs Google's verification and a security
assessment. Google exempts an app used only by you or a few people you know,
and an app left in the **Testing** publishing status that only its test users
can reach
([restricted scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification),
"Exceptions to verification requirements"). A brain of your own stays in
Testing, with the 7-day token below; see [GMAIL.md](./GMAIL.md).

## Steps

### 1. Find your redirect URI

Google only sends a sign-in back to an address you registered in advance. For
Memrain that address is the origin of `MEMRAIN_PUBLIC_URL` followed by
`/admin/connectors/callback/google`. For a brain at `brain.example.com`:

```
https://brain.example.com/admin/connectors/callback/google
```

Print yours on the host:

```bash
docker exec deploy-memrain-1 sh -c 'echo "${MEMRAIN_PUBLIC_URL%/}/admin/connectors/callback/google"'
```

Only the scheme, host and port of `MEMRAIN_PUBLIC_URL` count: a path on it is
dropped. Copy the line exactly: Google compares it character by character.

### 2. Create a Google Cloud project

1. Open the [Google Cloud console](https://console.cloud.google.com/) and sign
   in with the Google account that owns the calendar (or a Workspace admin
   account).
2. In the project picker, choose **New project**, name it (for example
   `memrain-connectors`) and create it. Make sure it is selected.

### 3. Turn on the Google Calendar API

1. Open **APIs & Services > Library**.
2. Search for **Google Calendar API**, open it and choose **Enable**.

Without this, the connect works but every sync fails with an
`accessNotConfigured` error.

### 4. Configure the consent screen

1. Open **Google Auth platform > Branding**. If it says the platform is not
   configured yet, choose **Get started**.
2. Under **App information**, enter an app name (for example
   `Memrain on brain.example.com`) and your address as **User support email**.
   Choose **Next**.
3. Under **Audience**, pick the user type:
   - **Internal** if the project belongs to a Google Workspace organization and
     only accounts of that organization will connect. Internal apps have no
     test-user list and no 7-day token limit.
   - **External** for a personal `gmail.com` account, or any account outside
     your organization. The app starts in **Testing**.
4. Enter a contact address, accept the Google API Services User Data Policy,
   and create.
5. External only: open **Audience**, and under **Test users** choose
   **Add users**, add the Google account whose calendar you will connect, and
   save. An External app in Testing refuses every account not on this list
   (at most 100).
6. Open **Data Access**, choose **Add or remove scopes**, and add
   `openid`, `.../auth/userinfo.email` and `.../auth/calendar.readonly`
   (filter by "calendar.readonly" to find it). Save.

Leave the app in Testing. Publishing it to production with
`calendar.readonly` sends it into Google's verification review, which a brain
of your own does not need. Read [the 7-day reconnect](#the-7-day-reconnect)
before you decide.

### 5. Create the OAuth client

1. Open **Google Auth platform > Clients** and choose **Create client**.
2. **Application type**: **Web application**. **Name**: anything, for example
   `memrain`; only you see it.
3. Under **Authorized redirect URIs**, choose **Add URI** and paste the line
   from step 1. Add nothing under **Authorized JavaScript origins**.
4. Choose **Create**.
5. Copy the **Client ID** and the **Client secret** from the dialog now.
   Google shows the full secret only at creation; afterwards the console masks
   it, and a lost secret means adding a new one to the client.

A Google client secret has no end date, so Memrain asks for none. It works
until you disable or delete it. Google does delete a client that nothing has
used for six months, and mails you 30 days before
([Manage OAuth Clients](https://support.google.com/cloud/answer/15549257)).

Put both in your password manager, not in a file in the repository or on the
host.

### 6. Store the client in Memrain

1. Open the admin console (`https://<your host>/admin/`) and sign in.
2. On the **Connected accounts** page, open the **Providers** tab and, in the
   **Google** panel, **Use your own OAuth app**. It also shows the redirect URL
   from step 1, with a copy button.
3. Paste the client ID and client secret and choose **Save app**.

Memrain seals the secret with the connector key ([KEY.md](./KEY.md)) before it
is stored; it is never shown again, logged or returned by the API. A new
secret for the same client ID replaces the stored one and connected accounts
keep working. A different client ID is another app: Google renews an
account's access only for the app that granted it, so while accounts are
connected the page asks you to confirm, and after the replacement every
connected Google account must be reconnected. Each account remembers the app
that connected it; if the app changes some other way (the environment
variables below), that account asks for a reconnect instead of sending its
token to the new app.

(Alternatively, `MEMRAIN_GOOGLE_OAUTH_CLIENT_ID` and
`MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET` in the process environment are used when
no client is stored. The form is the recommended path: it keeps the secret out
of `.env` files and shell history.)

### 7. Connect your calendar

1. Open **Connected accounts**, tab **Add account**.
   In the **Google** panel choose **Google Calendar**, pick a source of kind
   `calendar` under **Save into** and choose **Connect Google**. When no such
   source exists, the form offers to add one.
2. Google opens. Sign in with the test user from step 4, and allow the access
   it lists. On an app in Testing, Google first warns that it has not verified
   the app; continue, since it is your own.
3. Google sends you back to the redirect URI. Choose **Finish connecting**; the
   page posts back to Memrain and the account appears as connected, sync off.
4. Choose **Turn sync on** for the account. Nothing is read before that.

With `connector_sync` enabled ([ENABLE.md](./ENABLE.md) step 6), the first
sync starts within 15 minutes.

### 8. Pick calendars (optional)

Memrain syncs your primary calendar and reads the last 90 days of it on the
first sync. To add other calendars the account can read, choose **Calendars**
on the account's row. It lists what Google lists for the account (busy-only
calendars are not offered), with primary ticked and locked. Choose **Save
calendars**; the next sync picks them up. The button shows while connectors are on and the account is
connected.

Up to 19 calendars besides primary. To read more than the last 90 days, choose
**Change** next to **How far back** on the account's row
([how that works](./ENABLE.md#how-far-back-an-account-goes)); it applies to all of
the account's calendars, those already synced included.

While a first sync or the weekly full read takes several runs, each run first
reads the events added, changed or cancelled since the run before.

When you untick a calendar, choose whether its pages stay or are removed
([how that works](./ENABLE.md#leave-something-out-of-an-account)).

Each page has **Open in Google Calendar**, the event's own link
([who sees it](./ENABLE.md#the-link-back-to-the-original)).

An event cancelled or deleted in Google Calendar takes its page with it. An event
that is only missing, or many that go at once, are
[asked about one by one](./ENABLE.md#when-items-disappear-at-the-service) first. In a
calendar someone shared with you, "not found" can also mean that you may no longer see
the event, so its page stays until you choose.

The page uses `GET` and `POST /admin/api/connectors/accounts/<account id>/calendars`
(`{"calendars": ["<calendar id>", ...]}`); a script needs
your admin session cookie and, on the `POST`, the brain's own `Origin`.

## The 7-day reconnect

Google limits refresh tokens for apps that are not published. From Google's
[OAuth 2.0 documentation](https://developers.google.com/identity/protocols/oauth2#expiration),
"Refresh token expiration": an app with an **External** user type and a
publishing status of **Testing** is issued a refresh token that expires in
7 days, unless the only scopes are name, email address and profile.
`calendar.readonly` and `gmail.readonly` are not among those, so this applies.

Memrain cannot ask Google whether the app is in Testing, so it reads the
signs. The 7 days count from the last consent; every reconnect starts them
again.

- While the grant is fresh, the account's row shows **Access ends**, the date
  7 days after consent. `memrain connectors status` prints the same date.
- From day five the row turns that into a warning with **Reconnect now**, and
  `memrain doctor` (`connector-health`) warns.
- When Google ends the grant, the account turns `needs_reconnect` and syncing
  pauses. No data is lost. The row, doctor and the reconnect notification say
  that the 7-day limit is the likely cause. Choose **Reconnect** on the row;
  the sync carries on from where it stopped.
- A grant that keeps syncing more than 7 days after consent shows the app is
  not in Testing (published, or Internal). The advance warning then goes away
  for every account connected with the same client ID since that consent, and
  stays away when one of them is reconnected. It comes back when Google ends
  one of those grants after about 7 days all the same, for example for an
  account outside the Workspace that trusts the app, until a later grant
  outlives the limit. A client ID you replace starts over.

Ways out, from least to most effort:

| Option | When it fits |
|---|---|
| Reconnect weekly | A personal brain; it takes a minute |
| **Internal** user type | The calendar belongs to a Google Workspace organization that owns the project |
| Publish the app | You need it to keep working for External accounts; `calendar.readonly` then needs Google's verification |

Two more Google rules can end a token early: a token unused for six months
expires, and Google keeps at most 100 refresh tokens per Google account per
client, silently revoking the oldest past that. Every connect issues a new
refresh token and Memrain keeps only the newest; the one it replaces is not
revoked, so it counts toward that limit until it expires.

## Verification

On the **Connected accounts** page the Google account reads **Syncing** and, after the
first clean run, **Last sync** shows when. From the host:

```bash
docker exec deploy-memrain-1 bun run src/cli.ts connectors status
```

The Google account is listed under `accounts:` as `sync on` (or `sync off`
until you switch it on) and, after the first run, with a recent clean sync and
`last run success` or `nothing_new`. Search the brain for the title of a
meeting from this week.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Google shows `Error 400: redirect_uri_mismatch` | The registered URI differs from what Memrain sent | Register the exact line from step 1 in the client (step 5), including `https` and no trailing slash |
| Google shows `Error 403: access_denied` | The account is not a test user of an External app in Testing | Add it under **Audience > Test users** (step 4) |
| Back in Memrain, the page reports `scope_mismatch` | A scope box was unticked on Google's consent page | Connect again and allow every listed access |
| Back in Memrain, the page reports `scope_mismatch_not_revoked` or `identity_not_revoked` | The grant was refused while a connected account of the same Google user (same Google id) is here, or one whose Google id is not known yet, so Memrain stored nothing and left the grant in place rather than risk ending that account's access | Connect again and allow every listed access |
| The account shows the notice "the provider names it by another address" | It was connected before Memrain recorded Google's id for each account, and Google now names it by another address (renamed, or another user behind the grant), so its id was not recorded | Disconnect it and connect it again under the address Google now shows |
| Back in Memrain, the page reports `provider_denied` | You chose **Cancel** on Google's consent page | Connect again |
| The **Connected accounts** page answers `no_client` | No OAuth client is stored for Google | Step 6 |
| The **Connected accounts** page answers `redirect_uri` | `MEMRAIN_PUBLIC_URL` is unset or not `https` | Fix the domain in your stack settings and redeploy |
| Syncs fail with `accessNotConfigured` | The Google Calendar API is off in the project | Step 3 |
| The account turns `needs_reconnect` about 7 days after you connected | The Testing-mode 7-day token limit | **Reconnect** on the row; see [the 7-day reconnect](#the-7-day-reconnect) |
| No **Calendars** button on the account | Connectors are off, or the account needs a reconnect | Turn connectors on ([ENABLE.md](./ENABLE.md) step 3) or reconnect |
| You lost the client secret | Google shows it only at creation | Add a new secret to the client in **Clients**, store it with step 6, then delete the old secret in Google |

## Disconnecting

Disconnect the account on **Connected accounts**, under **Manage**. Memrain revokes the token at
Google, then deletes the stored credential. Google revokes a grant as a whole:
every account of the same Google user connected with the same client holds
it. So while another account of that Google user (Gmail, Calendar or Drive)
stays connected, Memrain deletes only this account's credential and does not
revoke; the last one to go revokes the grant. Memrain tells Google users apart
by Google's id (`sub`), recorded at connect, or at the next token renewal for
an account connected before it was recorded; while any connected Google
account has no recorded id yet, a disconnect does not revoke (doctor's
`connector-accounts` check counts them). If Google cannot be reached, the
account is parked as `error` (`revoke_failed`) and the credential is kept so
the disconnect can be retried. You can also remove the access from
the Google side at [myaccount.google.com/permissions](https://myaccount.google.com/permissions).
Pages already synced stay in the brain unless you also remove the account's
data.

## Related

- [ENABLE.md](./ENABLE.md): the order to switch connectors on.
- [KEY.md](./KEY.md): the connector key that seals the client secret and the
  tokens.
- [FIREFLIES.md](./FIREFLIES.md): meeting transcripts.

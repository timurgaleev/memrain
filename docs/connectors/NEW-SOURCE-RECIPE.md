# Recipe: a new source

How to build a connector for a source Memrain does not read yet (Dropbox, Box,
Notion, Confluence, a CRM, an ERP, a database) as one small package: a few
files, a test against a fake API, one review loop, one deploy. Every rule
below was paid for in a review of a connector that has already shipped
(Google Drive, OneDrive and SharePoint, Slack, Fireflies, VoiceNotes).

Paths are relative to `deploy/memrain/` unless they start with `docs/`.

- The starting point for a pull connector is
  `src/core/connectors/_template/adapter.ts` and its test,
  `tests/connectors_template.test.ts`. Copy both.
- The shipped adapters to read next to it: `src/core/connectors/google/drive.ts`
  (Changes API, start token before listing) and
  `src/core/connectors/microsoft/drive.ts` (delta links, per-library streams,
  download redirects, a site picker).

## 1. Pick the shape

| The source... | Build | Like |
|---|---|---|
| has an API that lists items and reports changes (a cursor, a delta link, an events feed), and the account owner can grant read access with OAuth or an API key | **Pull**: a sync adapter run by the connector engine every 15 minutes | Google Drive, OneDrive, Slack, Fireflies |
| sends events to a URL and has no usable read API, or the account owner will not grant one | **Push**: a webhook URL whose token is the credential, each event queued as a job | VoiceNotes (`src/http/hooks.ts`, `src/core/webhooks/`) |
| is files on a disk, a network share or an export someone drops somewhere | **Folder import**: no new code; a folder source (`memrain sources add --kind folder --path DIR`), or `memrain folder push` from the customer's machine for a hosted brain | folder sources |
| is a database (SQL, a CRM's warehouse export) | **Pull** if it has a change column (`updated_at`, a row version) and a read-only role; otherwise an export into a folder | |

Prefer pull. It is the only shape where Memrain knows what was deleted: a push
integration only learns what the sender chooses to send, and a folder import
only what the folder still holds. Use push when the provider has no read API,
and folder import when all you can get is files.

A database or ERP behind a firewall is not reachable from a brain in the cloud: run
an export on the far side into a folder and use `memrain folder push`,
or agree on a read-only replica the brain can reach.

## 2. Build a pull connector

### Files to add

| File | What goes in it |
|---|---|
| `src/core/connectors/<provider>/adapter.ts` | The SyncAdapter, copied from `_template/adapter.ts` |
| `src/core/connectors/<provider>/provider.ts` | The ConnectorProvider (OAuth) or ApiKeyProvider (pasted key): endpoints, services, scopes, source kinds, `sync.apiOrigin`, `sync.adapter` |
| `tests/connectors_<provider>.test.ts` | Copied from `tests/connectors_template.test.ts`, the fake API replaced with the provider's recorded responses |
| `tests/helpers/<provider>-fake.ts` | The fake API when it grows past a screen |
| `docs/connectors/<PROVIDER>.md` | The owner's guide, written like `GOOGLE-DRIVE.md` |

### Files to change

| File | Change |
|---|---|
| `src/core/connectors/providers.ts` | Register the provider in `builtinProviders()` |
| `src/core/connectors/model.ts` | Add the service to `ConnectorService` and `SERVICE_PROVIDER`; the compiler then names every other per-service table |
| `src/core/connectors/render.ts` | Reuse a renderer (`renderDriveFile` for documents, `renderChatDay`, `renderMeeting`, ...). Add a label to `DRIVE_LABELS` if the page should say where the file came from. A new data kind needs its own renderer and the source-kind work in section 3 |
| `src/http/connector-pickers.ts`, its routes in `src/http/admin-connectors.ts`, `admin/src/pages/` | Only when the account must be scoped (sites, drives, channels, projects): a picker, section 4. It saves through `saveList`, on the locked row and with an audit row |
| `docs/README.md`, `CHANGELOG.md` | The guide in the Connectors table; one `[Unreleased]` line |

### Step by step

1. **Read the provider's API docs for four answers**, and write them at the
   top of the adapter: how a full listing pages; how changes are read and
   what cursor they hand out; how the provider says a cursor is no longer
   valid (the exact status and code); how a deletion, a trash and a lost
   permission appear in the change feed. If the feed cannot report lost
   access, plan a weekly full relisting (`microsoft/drive.ts`
   `RELIST_EVERY_MS`).
2. **Pick the scopes.** The narrowest read-only scope per service, declared in
   `ProviderService.scopes`. A service that reads a lot (all files) is
   `explicitOnly`, so connecting mail never asks for files. Never add a scope
   to an existing service's grant to make a new one work.
3. **Copy the template** and map the provider's listing, change feed and
   content read onto it. Keep the cursor a versioned JSON object, and make
   `parse...Cursor` return null for anything it did not write.
4. **Key every item** with a stream prefix (`<provider>:` or
   `<provider>:<container>:`), so a full listing reconciles only its own
   items.
5. **Read content** through `ConnectorClient.get` with `binary` and
   `maxBytes`, then `fileText` (`src/core/folder-files.ts`), which applies the
   extractor's size, time, memory and character caps. A provider that
   redirects downloads gets `followDownload` with an allow-list of its storage
   hosts; the client never sends the token there.
6. **Render** with the shared renderer for the kind, through
   `syncItemFromPage`. Never build a page body or compiled truth by hand: the
   renderer does the secret scan, the outside-text neutralizing and the
   `origin: connector` truth that deletion is fenced by.
7. **Prove a deletion.** Report what the provider calls deleted in
   `deletions`, and what is only absent (a feed's "removed", a 404 by id) in
   `missing`. Then answer for one item in `proveGone`, and for what holds it
   (its drive, calendar, chat or mailbox) in `proveContainer`, with one name per
   container in `containerKey`. Send every response through `proofRefusal`
   first, and decide by its status, never its class. Where lost access can
   answer the same as a deletion, a 404 is `no_access`, unless the provider
   once called the item deleted and says somewhere that this word never means
   lost access. An item that is there but in a place nobody chose is `alive`.
   A provider that reports no deletion gets no proof: say so where the service
   declares its limits.
8. **Give the link back to the original.** Put the provider's own web link on the
   item as `sourceUrl`, add its hosts to `src/core/connectors/source-link.ts`
   (it stays out of the page), and say there whose link it is: one person's, or
   any reader's. Where the provider has none, set `ProviderService.noLink` to a
   sentence that says why.
9. **Register** the provider and run the template's test cases against the
   real adapter.
10. **Write the owner's guide** and the CHANGELOG line.

## 3. A new source kind

Most new sources reuse a kind: documents are `drive`, messages `chat`,
recordings `meeting`. A CRM, an ERP or a ticket system may need its own kind
(its retention, trust and sharing differ). A new kind touches every list
below; miss one and the kind reads wrong somewhere.

| Where | What |
|---|---|
| `src/core/sources.ts` | `SourceKind`, `SOURCE_KINDS`, and `EXTERNAL_SOURCE_KINDS` when outsiders can write into it |
| `src/core/migrations/NNN_sources_kind_<kind>.sql` and `.down.sql` | The `sources_kind_check` constraint and `memrain_write_trust_tier` (external), replaced whole as in migration 203; the down file refuses while a source of the kind exists |
| `src/core/groups.ts` | `GROUP_ONLY_SOURCE_KINDS` for personal data shared only through a group; `UNSHARED_SOURCE_KINDS` for data never shared |
| `src/core/read-shared.ts`, `src/mcp/dispatch.ts` | Follow what those lists do for unscoped non-owner reads and for derived rows (the lineage fence) |
| `src/core/pages.ts` | The manual rename guard's importer-managed kinds, so a renamed page cannot escape an upstream deletion |
| `src/core/connectors/model.ts` | `ConnectorDataKind`, `CONNECTOR_KINDS`, `SOURCE_KIND_FOR` |
| `src/core/connectors/render.ts` | `CONNECTOR_PAGE_TYPES` and the renderer |
| `src/core/connectors/retention.ts` | `DEFAULT_RETENTION_DAYS`, and the hint in `assertConnectorSource` |
| `src/core/search/source-boost.ts` | The kind's search weight |
| `src/core/notifications/health.ts` | `MAIL_KINDS` if the kind must alert on a stall sooner |
| `tests/deletion_inventory.test.ts` | Every new table with a slug or source column gets a disposition |
| `tests/fixtures/folder_read_ratchet.json`, `tests/fixtures/operator_scope_parity.json` | Re-record when the SQL text of a listed read changes (`MEMRAIN_RECORD_OPERATOR_PARITY=1`), and review the diff |
| Migration tests that revert earlier migrations | Revert the new one first (see the change that added 203) |

## 4. Checklist

A capability is for every source that can have it, from the first release:
mail, chat, calendars, meetings and files alike. Where a provider cannot, its
declaration says why (`ProviderService.history` and `limit` are the pattern),
so the page can say it too. "Only for Gmail" is an unfinished change, not a
limitation to document.

Tick every box in the review round that closes the package. Each one is a bug
a reviewer found in a shipped connector.

### Deletion

- [ ] Only an explicit deletion event deletes an item unasked. What the end of
      a complete enumeration did not see is missing, and goes only after
      `proveGone`.
- [ ] `proveGone` and `proveContainer` work on an adapter that has read nothing
      yet, and a 401, 403, 429, 5xx, a 404 that is no JSON and a container that
      is gone never answer `gone`.
- [ ] A listing that is incomplete (the provider says so, an entry lacks its
      id or type, a page was skipped) deletes nothing and is retried.
- [ ] A read error, a 404 on a listed item, a missing payload field or an
      unexpected body never deletes: the item fails without a hold, or the
      page fails.
- [ ] A response of the wrong shape fails the page; it is never read as an
      empty listing.
- [ ] Deletions go through the engine (`deletions`, `missing`, `reconcile`),
      behind the mass-delete guard. The adapter never deletes a page itself.

### Cursor

- [ ] The adapter returns a `checkpoint` per page and never writes a cursor;
      the engine moves it only after every item of the page settled.
- [ ] A cursor is reset only on the provider's confirmed invalid-cursor
      answer (its exact status and code). A 404, a 5xx, a timeout or an
      unexpected body fails the run and leaves the cursor alone.
- [ ] The listing's change cursor covers changes made during the listing
      (take a start token before listing when the provider allows it).
- [ ] An unreadable stored cursor starts a first listing; it is never
      guessed at.
- [ ] A listing that can take several runs keeps a second position for what
      arrives meanwhile, in an optional cursor field, and `loadsOld`
      answers false until this run has read it. The listing still reports
      everything itself, so nothing depends on the second position.

### Caps and load

- [ ] A fetched page is settled whole; page size stays within
      `budget.perRun` (or `remaining`), one size for a whole listing.
- [ ] `firstListing(cursor)` is implemented, so a first listing takes the
      backfill caps (`MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN`, `..._PER_DAY`)
      and is deferred under queue pressure.
- [ ] Every text path is capped: downloads by `maxBytes`, text by the
      extractor's `maxChars` through `fileText`, error bodies never quoted.
- [ ] An unchanged item is sent as `unchanged` from its stored row and not
      downloaded again.

### Per-item refusals

- [ ] What cannot be read until the item changes (unsupported type,
      oversize, encrypted, empty, blocked by its owner) is a `skipped` item,
      not a failure or a hold.
- [ ] Whatever decides the skip is in the version, or is checked on every
      read (the size cap), so a change of version, cap or permission reads
      the item again.
- [ ] A file that had a page and now cannot be read is held with its reason,
      which keeps the page.
- [ ] A transient refusal (403 that is not a rate limit, timeout, damaged
      file) fails without a hold and is retried; the engine holds it after
      repeated failures.
- [ ] Failure messages are fixed text and codes, never the item's text, name
      or URL.

### Access and secrets

- [ ] GET only. The client talks to one origin (`sync.apiOrigin` or the
      service's `apiOrigin`); pagination links are checked to stay on it.
- [ ] Scopes are explicit per service and read-only; a new service never
      widens another service's grant (`explicitOnly` for broad reads).
- [ ] Download redirects go only to allow-listed hosts, without the token.
- [ ] The credential lives in the vault (`connector_credentials`, sealed
      with the row's AAD). A new sealed column or table is added to
      `vault-rotate.ts` and its rotate-kek test.
- [ ] Nothing logs a token, a URL with a token, an address or item text.

### Trust and reads

- [ ] The source kind is external in `memrain_write_trust_tier` and in
      `EXTERNAL_SOURCE_KINDS`.
- [ ] Personal data kinds are group-only (`GROUP_ONLY_SOURCE_KINDS`) or
      unshared; rows derived from them are covered by the lineage fence.
- [ ] A service that reads a person's own one-to-one or group chats is named in
      `src/core/connectors/private-chats.ts`, so the owner's go only into an
      owner-only source.
- [ ] The kind is importer-managed in the manual rename guard.
- [ ] Every source-kind list in section 3 is updated, the ratchet and parity
      fixtures re-recorded and their diff reviewed.

### Operations

- [ ] `connector_stalled` fires for the new account kind (it does for any
      active account whose runs are recorded; check the backfill markers
      keep a slow first listing from alerting while it progresses).
- [ ] Scoping (sites, drives, channels, projects) uses the picker pattern
      (`src/http/connector-pickers.ts`): list what the account can read, save
      the owner's choice in the account's `config`, read nothing that is not
      listed.
- [ ] `memrain doctor` and the **Connected accounts** page show the account and its
      last run without new code; if not, say why.
- [ ] The owner's guide covers: what syncs, what is skipped or held, how
      deletions follow, the scopes and why, setup, limits, troubleshooting.
- [ ] One CHANGELOG `[Unreleased]` line.

## 5. Build a push integration

Read `src/http/hooks.ts`, `src/core/webhooks/tokens.ts`,
`src/core/webhooks/voicenotes-map.ts` and `voicenotes-job.ts`.

1. Add the integration to `WEBHOOK_INTEGRATIONS` (`tokens.ts`). The URL token
   is the credential: 32 random bytes shown once, only its hash stored,
   rotation with an overlap, revocation at once. If the sender signs its
   requests, verify the signature too, with the secret sealed in the vault.
2. Map the event in a pure function (`<integration>-map.ts`): validate every
   field, cap every text, drop event kinds you do not handle with a reason.
3. Queue a durable job (`src/core/jobs/kinds.ts`) and answer 202; never write
   the page in the request. The job writes through the same page write path
   as MCP (secret scan, quarantine, write gate) under the integration's own
   principal with the `external` trust ceiling.
4. Order events by the provider's own time, recorded on the page in the same
   transaction as the body, so a late older event never overwrites a newer
   one; re-delivery of the same event changes nothing.
5. A push integration learns deletions only from deletion events. Without
   them, say in the guide that a page stays until the owner deletes it.
6. Admin: a webhook URL can point only at a source it may write into
   (`webhookTargetRefusal`); job errors show as fixed codes under
   **System → Tasks**;
   `webhook_failing` alerts when the last events of a source all failed.

## 6. Test matrix

Copy `tests/connectors_template.test.ts` and keep its cases; they are marked
"template" below. The rows marked "yours" are not in the template test: write
them for your connector. Run on both engines (`storageEngines`).

| Case | Expect | Test |
|---|---|---|
| First listing, more than one page | Every readable item written, the folder or container left out, one request per page at the backfill page size, cursor on the change feed | template |
| Delta | Only the items the change feed names are read and rewritten | template |
| An item listed again at its stored version | Sent as unchanged, not downloaded again | yours |
| Deletion event | The item handed to the deletion handler; cursor advanced | template |
| Relisting with an entry it cannot describe | Nothing deleted; listed again a day later, and that complete listing deletes what it lacks | template |
| A file a complete relisting left out, its id answering 200, 403 or a 404 that is no JSON | No deletion, the page unchanged | template |
| The proof: gone, there, moved, 401, 403, 429, 5xx, a 404 that is no JSON, a container that is gone | `gone` only for the first (`tests/connectors_microsoft_proof.test.ts` is an example) | yours |
| Provider's expired-cursor answer | A full relisting that reconciles | template |
| Any other error of the change feed (404, 410 without the code, 5xx) | No relisting, no deletion, cursor unchanged | template |
| A change page without `has_more` | The page fails, nothing written, cursor unchanged | template |
| A change page without its next cursor | The page fails, nothing written, cursor unchanged | yours |
| A listed item whose read answers 404 | No deletion, the page unchanged, cursor unchanged; read and written once it answers again | template |
| Two pages, the second with a failing item | Cursor at the end of the first page | template |
| Oversize, unsupported, encrypted, empty, blocked | Skipped with its code; read again after it changes or the cap rises | yours |
| An item that had a page and becomes unreadable | Held, page kept | yours |
| Rate limit, 5xx past the retry cap | Run partial, cursor unchanged | yours |
| 401 after refresh | Account `needs_reconnect`, cursors kept | yours |
| Text that quotes a live token | Redacted on the page | yours |
| Every request | GET (template), on the provider's origin, the token never sent to a download host (yours) | both |
| Connect | The exact scopes per service; a grant that differs is refused | yours |
| Scoping picker | Only listed containers read; an unknown one skipped with a warning, its pages kept | yours |

Before a fix, prove the regression test red against the unfixed adapter (break
the line, run the test, see it fail for the intended reason, restore).

## 7. Review rounds

Run the review loop until a round finds nothing. Give the reviewer the diff,
the provider's API doc links and this file. One prompt per round:

1. **Deletion safety.** "List every code path in `<adapter>` that leads to a
   deletion or a reconcile. For each, name the provider response that
   triggers it and show that an incomplete listing, a read error, a 404, a
   missing field or a malformed body cannot reach it."
2. **Cursor.** "Show where each cursor value comes from and when it is handed
   to the engine. Can the stored cursor move past an item that was not
   settled? Is there any response other than `<the provider's invalid-cursor
   answer>` that resets it? What happens to changes made during the first
   listing?"
3. **Caps and refusals.** "For each per-item outcome (written, unchanged,
   skipped, failed, held), name the inputs that produce it. Which skips can
   never be undone, and which change re-reads them? Is every text capped? Can
   one large item or one large page exceed memory or the run's caps by more
   than one page?"
4. **Access.** "List every request the adapter sends: method, host, headers.
   Can a token reach another host through a link, a redirect or a download?
   Are the scopes the narrowest read-only ones, and does connecting this
   service change any other service's grant?"
5. **Reads and trust.** "Which callers can read the new source's pages and
   the rows derived from them (facts, concepts, search hits)? Check the
   source-kind lists in docs/connectors/NEW-SOURCE-RECIPE.md section 3
   against the diff."
6. **Docs.** "Does the owner's guide match the code: what syncs, what is
   skipped, held or deleted, the scopes, the limits?"

## 8. Rollout

1. **Local gates** (CLAUDE.md, ship workflow step 1): `make audit`,
   `make scrub-audit`, `make typecheck`, the connector's tests, `make test-pg`
   when a migration is in the package, then the full sharded suite once per
   release.
2. **Deploy** with `bash deploy/deploy.sh`. When the package carries a
   migration, take a data manifest before and after
   (`deploy/memrain/scripts/sql/data-manifest.sql`, see
   docs/CONFIGURATION.md) and explain every line of the diff: only the
   constraint and function the migration names may change.
3. **Operator setup**: the OAuth app or API key at the provider, the client
   id and secret through the admin panel (**Connected accounts → Providers**) or
   the documented env names, the connector switch on (docs/connectors/ENABLE.md).
4. **Live smoke** on the operator's own account before anyone relies on it: connect,
   first run, an edit, a deletion, an item that must be skipped, and a search
   that finds a synced page. Check the run counts on the **Connected accounts**
   page and that no `connector_stalled` alert opened.
5. **Setup** from the owner's guide, with the provider's administrator when
   it needs consent.

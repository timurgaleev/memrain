# TODO: Memrain

Only what is still open. What shipped is in [`CHANGELOG.md`](./CHANGELOG.md); the
history of closed items is in git. Paths without a folder in front are under
`deploy/memrain/src/`.

Each line says what is missing and where it lives. When an item is done, delete
its line in the same change. A new item is one line in the section it belongs to.

## Decisions to make

These wait for a choice, not for code.

- **An owner's credential can approve a rule it proposed itself.** Refusing only the approval closes nothing, because the same credential can save an active rule. It would need owner rules saved by an assistant to wait as proposals, and a card on the To review page (`core/rules/standing-rules.ts`).
- **A merge does not carry lineage to the kept page.** Moving the closed page's origins either narrows the kept page or opens pages built from the closed one. Today such a page is hidden, nothing leaks (`core/entity-merge.ts`, `moveLineage` in `core/pages.ts`).
- **Concept pages cleaned before 0.52.0 keep their older versions**, which can quote purged text. Removing them needs a preview first (`core/synthesis/derived-cleanup.ts`; the versions before the one whose `change_reason` names a purge).
- **Two sources cannot both hold a page with the same name, and a refused name tells that it exists elsewhere.** A slug is unique in the whole brain. The cure is a key of source and slug: a large migration through every reader (`core/migrations/015_pages.sql`, `core/pages.ts`). The worth gate that keys on the slug alone goes with it (`core/cycle/conversation-facts-backfill.ts`), and so does the mirror path clash below.
- **Real row-level security in the database** needs a role without BYPASSRLS (`terraform/`, `core/migrations/049*`, `082*`).
- **A later write brings a deleted page back.** Keep, or refuse (`core/pages.ts`).
- **Undo for "forget this fact".** A forgotten claim can never be learned again; nothing removes a row of `fact_withdrawals` (`core/facts-recall.ts`).
- **Background search mirror for page writes** is built and off; the default stays inline (`core/jobs/page-mirror-handler.ts`).
- **Take judges lose their temperature spread on models that reject a temperature**, so the anchor judge is no longer stable. Only with `MEMRAIN_TAKE_ENSEMBLE=1`. Recommended: accept (`core/synthesis/takes.ts`).
- **Takes are graded after 182 days, and a take without a holder belongs to `world`.** Keep both defaults? (`core/synthesis/takes.ts`, `core/migrations/091_takes_holder.sql`)
- **Default daily spend limit for a new client.** None is set today; the brain-wide limit still counts (`commands/auth.ts`, `http/admin-api.ts`).
- **Bedrock posture:** no guardrail setting, invocation logging is off, one older model family and one region outside the EU are allowed (`terraform/iam.tf`, `terraform/variables.tf`).
- **Judged-answer benchmark:** the retrieval half is built; the judged half costs money and needs a place to run (`eval/longmemeval/`).
- **Agent writes, fan-out and stored agent definitions.** The read-only agent is live (`core/agent/`).
- **More code languages.** Today TypeScript, TSX, Python, Bash, Go and SQL (`core/chunkers/parsers.ts`).
- **Automatic skill rewriting and idea generation.** Only the paid skill check exists (`core/skillopt/`).
- **`MEMRAIN_REQUIRE_WRITE_PRECONDITION`:** choose the policy after a look at the clients in use. The guard against a large shrink is inactive while it is off.
- **OAuth details that need a check with the real connectors first:** an empty `resource=` reads as absent, and Basic together with body credentials is accepted (`http/oauth-endpoints.ts`); the root metadata advertises its own `resource` value (`http/oauth-metadata.ts`).
- **`enroll --replaces`** keeps the spend key and budget when the source changes, and stays bound to the old client (`core/oauth-provider.ts`). Documented as intended; keep or refuse.
- **`invalidate-tokens` for one grant also ends other grants' pending codes and the client's agent jobs** (`core/oauth-provider.ts`). Recommended: document it.
- **No alarm path on a fresh install.** `alarm_email` creates a mail topic and no alarm, although `terraform output alarm_notifications` says it sends alerts (`terraform/cloudwatch.tf`, `terraform/outputs.tf`). Decide which alarms, if any.
- **No access log on the Caddy path** (`scripts/bootstrap.sh`). MCP calls are already recorded in `mcp_request_log`. Recommended: skip.

## Facts, takes and pages

- One claim stated on two pages by the same writer is one row; purging the first page retires what the second still states (`core/facts.ts`, the collapse key).
- A single-value link cannot hold two periods, such as A, then B, then A again (`core/links.ts`).
- Page titles are not part of the evidence hash of a competing link. Adding them would judge and pay for every stored verdict again (`core/synthesis/edge-contradictions.ts`).
- A merge of two entities does not carry verdicts on competing links; a rename does (`core/entity-merge.ts`).
- Timeline entries of a page that keeps models away still reach the background trajectory (`core/insights.ts`).
- If a writer ever stores a contradiction side of kind `page`, it must store the page's source with it (`core/synthesis/contradictions.ts`, `CONTRADICTION_REFS` in `derived-cleanup.ts`).
- An atom page hidden because its item was deleted upstream does not come back with the item (`writeAtomPage` in `core/synthesis/atoms.ts`).
- A concept page that cannot be written is narrated again every night, because the hash of its pages is stored only after the write (`core/synthesis/concepts.ts`).
- The neighbour scan for duplicates compares folded JSON text, so an escaped or specially cased value can be missed (`scanEntityNeighborhood` in `core/entity-duplicates.ts`).
- The change cue for slots reads English, German and Russian; it was measured on made-up sentences only (`core/fact-slots.ts`).
- Facts stored before slots existed carry none until their page is read again; a paid re-tag command is not built.
- The digest counts learned items but cannot keep or undo one. It needs the items with their ids, stored digest items and two actions, in mail and Telegram too (`core/digest/content.ts`, `core/learning/learned.ts`).
- A new default-source page whose first segment is the id of another source gets the same mirror path as that source's page. The second one never becomes searchable; nothing leaks (`pageSourcePath` in `core/page-index.ts`).
- After a prune took versions of a page between an assistant's and a later one of the owner's, a row of the assistant's can count as the owner's: its change then waits on the To review page instead of being saved. The guess leans that way on purpose (`core/fence-guard.ts`).

## Write gate and secrets

- A failing receipt or hold statement aborts the writer's transaction. It fails closed; a savepoint would need a change of the `Engine` interface (`core/write-gate-rows.ts`).
- `write-gate scan --documents` cannot read a facts table inside a document that is not a page, because its text is not stored (`core/write-gate-scan.ts`).
- A held consolidated copy names no page of origin, so a purge leaves the hold waiting. A release then stores nothing (`core/cycle/consolidate-facts.ts`).
- Event pages written before 0.52.0 keep the owner's trust level until they are written again (`core/chronicle/extract-events.ts`).
- The whole-brain secret audit redacts a value again that the owner restored on a page (`core/secret-audit.ts`).
- The same audit keeps no originals from facts, takes, timeline entries, raw data and chunks (`core/secret-audit.ts`).
- The audit does not list `trust_proposals.proposed_row` as a store. Only a value a newer scanner recognises could be missed there (`core/secret-audit.ts`).
- A new scanner version does not rescan by itself; `memrain doctor` warns and names the command (`core/doctor-secrets.ts`). By choice.

## Connectors

- GitHub: reviews and comments on issues and pull requests are not read (`core/connectors/github.ts`).
- GitHub: the command-line sync keeps no item rows, so it does not notice deletions; the connected account does (`core/connectors/github.ts`).
- Slack huddles have no connection of their own: Slack gives apps the notes of a huddle, not its transcript, so a huddle becomes a meeting only when VoiceNotes records it (`core/connectors/slack/`).
- Slack: an edit to an old reply, and a reply in a thread older than about 33 days, is not seen (`core/connectors/slack/adapter.ts`).
- Outlook: the change feed covers the main calendar only; changes in other calendars come with their listing (`core/connectors/microsoft/calendar.ts`).
- A run reads what is new before it goes on with a long listing. Should a provider serve that listing from an older snapshot, an item changed meanwhile shows its older state until the listing ends and the changes after it are read (`core/connectors/{google,microsoft}/{calendar,contacts}.ts`).
- Disconnecting two accounts of one app at the same moment can leave the shared access standing at the provider (`core/connectors/oauth-connect.ts`).
- The owner's private-sender list applies after a restart and does not mark stored mail again by itself: `memrain connectors tiers` does (`core/mail-tier-restamp.ts`).
- A failed read of a page's image waits up to 128 hours before the next try; there is no "try now" (`core/folder-sync.ts`).
- Generated code stored before 0.52.0 stays in search. Taking those pages out in one go needs a preview and a yes; nothing does it yet (`core/connectors/generated-code.ts`).

## Search and context

- Timeline events are not in the word search; pages are (`core/page-index.ts`). Needs a search eval before and after.
- "Mueller" does not find "Müller": the fold gives "muller" (`core/search/accent-fold.ts`).
- Page aliases and excluded words (`-word`) still need the accents (`core/page-aliases.ts`).
- Names that were merged under one id before 0.52.0 stay together until their page is indexed again; `memrain doctor` counts them (`core/entities.ts`).
- A cancelled search leaves its SQL running until the 30-second limit (`core/engine/postgres.ts`).
- Vector scan memory and the cap on scanned rows are the defaults; changing them needs an EXPLAIN on a live database (`core/search/vector.ts`).
- The check for incomplete candidates runs for every caller; skipping it needs a p95 measurement first (`core/search/hybrid.ts`).
- S3 Vectors instead of pgvector: measured 2026-12-19, not worth it. Look again when the vector index passes about twice the database's cache, or the vector p95 passes 150 ms.

## Models and spend

- A batch job is booked at the price in force when it is picked up, not when it was sent (`core/llm/batch/lane.ts`).
- Very small output limits leave no text on models that always think (`core/search/intent.ts`, `core/search/expansion.ts`; the floor belongs in `generationFields`, `core/llm/gateway.ts`).
- The pattern for the 5-generation models has no boundary, so a later "50" would match (`CLAUDE_5` in `core/llm/gateway.ts`).
- Two comments still give temperature 0 as the reason for a larger retry (`core/llm/output-limits.ts`, `core/llm/truncation.ts`).
- `bench` refuses to run on a host with fact dedup on, because its embedder cannot be replaced (`core/bench/fidelity-harness.ts`).
- `MEMRAIN_DAEMON_LOOPS_EXTRACT_MAX_USD_PER_DAY` has no row of its own in `docs/CONFIGURATION.md`, only a mention in the `MEMRAIN_LOOPS_EXTRACT` row.

## Access and sign-in

- Ordinary access keys have no end date at creation; only worker keys do (`auth create` in `commands/auth.ts`, and the admin form).
- Transcript page names are the same for every source, so the source that pushes a session id first owns the name (`core/transcripts/render.ts`). New transcripts could carry the source.
- "Digest off", pressed in the same instant as a new bot token is saved, can be lost (`setDigestWanted` in `core/digest/daemon.ts`, `saveBotToken` in `core/telegram/store.ts`). Pressing it again is enough.

## Jobs, database and install

- A job handler that ignores its abort for more than a second can still write until the process ends (`core/jobs/worker.ts`).
- A cancelled running job stops at its next lease renewal, at most 100 seconds later (`core/jobs/dag.ts`).
- The unused column `chunks.ts` and its index are still there. Dropping them locks the table, so measure on a copy and pick a quiet window (`core/migrations/001_initial.sql`).
- The functions left in `core/hot_memory.ts` after the clean-up have no caller either; the table is still cleaned by purge and merge.
- `cloudflared` has no compose profile in the base file; only the overlay from `scripts/bootstrap.sh` parks it. Adding one needs a planned deploy: a host without `COMPOSE_PROFILES` would lose its tunnel (`deploy/docker-compose.yml`).
- The benchmark reset empties 14 tables between fixtures; skipping empty ones would save about 20 ms a call but breaks ids that restart (`core/bench/`). Recommended: leave it.

## Decided against

Do not open these again without a new reason.

- **Storage and scope:** git or markdown as the store of record; a model provider other than Bedrock; a schema or skill registry; sync between brains; audio; image search.
- **Public bearer:** it can read raw graph edges, page names and link types without text (`mcp/dispatch.ts`, `http/public_guard.ts`). Accepted.
- **Connectors:** any message of your own after a mention in a group counts as the answer.
- **Search:** `jit = off` on search statements (no such case measured); a date boost on top of the date filter, and demoting thin contact pages (each needs a paired eval first); a query-embedding cache; paging through every keyword match; page-level exclusions.
- **Overview charts:** an index on `written_at` for `page_versions` and `entity_facts`. With 200,000 rows each it saved 6 to 77 ms of 101 to 524 ms.
- **Secrets that came through a connector** stay in older versions of a page and are not scrubbed; one split across two messages stays too.
- **Today's priorities:** the advice rechecks its promises before a digest shows it, not the later pages its words rest on. A page deleted or closed in the hour between the two can still be quoted once (`core/digest/advice-store.ts`).
- **Items read from documents and mail:** only the advice lines strip links. The digest shows an item's own summary as written, links included, and does not name the document it came from (`core/digest/render.ts`).
- **Write gate:** look-alike letters outside the folding maps, double-encoded text, and a habit described in one's own mail. The gate flags, the owner decides.
- **Profile import and export; the learned note for an owner under folder rules.** Not asked for.
- **Sign-in:** reuse of a refresh token inside the 60-second grace window does not revoke; a derived issuer only warns at start; open self-registration stays unlimited behind its warning name.
- **Background phases:** enrichment and drift use one 12-hour pause for a source, not one mark for each item; a forced re-index reads one page for atoms again.
- **Migrations** build indexes inside their transaction; the large vector index is built outside them (`core/vector-index.ts`).
- **Auto-think and the event-loop watchdog** stay off until their own acceptance checks have passed.

## Lint rule for slow patterns

A pattern that `make lint-ts` reports as slow may be disabled only with a
measurement in the comment, taken through the exported function at the largest
input the code allows. Numbers from the bare pattern have been wrong both ways.

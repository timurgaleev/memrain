# MCP tools

<!-- Generated from deploy/memrain/src/mcp/operations.ts.
     Do not edit by hand: run `bun scripts/gen-catalogs.ts` in deploy/memrain. -->

Memrain serves 119 tools over MCP. This page lists each one with the
parameters it accepts — the same definitions clients receive from `tools/list`.
A client only sees the tools its credential may call, so a token may list
fewer. From a shell, `memrain call <tool> --args '<json>'` runs any of them
locally. Errors are described in [ERRORS.md](ERRORS.md).

- **Scope** is what the credential needs.
- **Effect** is `read-only`, `writes`, or `writes, destructive` when the tool
  can overwrite or delete; `idempotent` means repeating the same call changes
  nothing more.
- **Operator only** tools expose brain-wide state and are refused to tenant
  credentials.
- **Pack** is where `tools/list` shows the tool: `core` on every connection,
  or a tool pack loaded with `request_tools` (see [Tool packs](#tool-packs)).

| Scope | Who may call |
|---|---|
| read | Any caller that can see the brain; results are limited to the sources the credential may read. |
| write | A credential with a write source; changes land only in sources it may write. |
| admin | A credential granted the `admin` scope. |
| agent | A credential granted the `agent` scope; these queue background work that may spend. |

## Tool packs

`tools/list` shows the core tools, so a session starts with a smaller tool list.
The rest are in packs. An agent calls `request_tools` to see the packs and the
tools in each it may call, and `request_tools {"pack": "<name>"}` to add one:
the answer carries the pack's schemas, the pack joins that credential's
`tools/list`, and a client that accepts an SSE answer is sent
`notifications/tools/list_changed`.

- Packs change only what is listed. Every tool the credential's grant allows
  stays callable by name, listed or not, and a pack never lists a tool the
  grant refuses. `whoami` reports `callable_tools` (the grant) and `tool_packs`.
- Each credential (a personal access token, an OAuth session) keeps its own
  packs, in memory, for 24 hours without a request; a restart drops them.
  Sessions that share one credential share its packs. The
  listing stays under the session context budget: loading a pack that would
  pass it drops the least recently loaded pack from the list (still callable).
- Hosts that do not reload `tools/list` mid-session (it may be the case for
  Claude.ai, ChatGPT, Cursor or Codex) list a loaded pack from their next
  session; the `request_tools` answer carries the schemas meanwhile. Every tool
  named in the server instructions and every daily-use tool is in core.
- `MEMRAIN_MCP_TOOL_PACKS=off` lists every callable tool again
  ([CONFIGURATION.md](CONFIGURATION.md)).

| Pack | What it holds | Tools |
|---|---|---|
| `code` | Code symbol definitions, references, callers, callees, blast radius and call flow. | `code_def`, `code_refs`, `code_callers`, `code_callees`, `code_blast`, `code_flow` |
| `takes` | Takes (opinions with reasoning), their status, scorecards and calibration. | `takes_add`, `takes_update`, `takes_resolve`, `takes_search`, `list_takes`, `set_take_status`, `takes_scorecard`, `takes_calibration`, `get_calibration_profile` |
| `graph` | Link graph traversal, orphans, wanted pages, experts, contradictions, trajectories and anomalies. | `graph_neighbors`, `graph_query`, `traverse_graph`, `relational_recall`, `list_link_sources`, `find_orphans`, `wanted_pages`, `find_experts`, `find_contradictions`, `find_trajectory`, `find_anomalies`, `get_recent_salience` |
| `chronicle` | Dated events: day views, since a date, on this day, last seen, and backfill. | `chronicle_day`, `chronicle_since`, `chronicle_on_this_day`, `chronicle_last_seen`, `volunteer_chronicle`, `chronicle_backfill` |
| `ontology` | Ontology dimensions, entries, proposals and conflicts. | `ontology_get`, `ontology_propose`, `ontology_dimensions`, `ontology_conflicts` |
| `ops` | Brain health, jobs, ingest logs, raw data, source status and maintenance. | `stats`, `advisor`, `list_concepts`, `jobs_submit`, `jobs_cancel`, `jobs_list`, `jobs_get`, `jobs_logs`, `retry_job`, `get_job_progress`, `daemons_status`, `get_status_snapshot`, `run_doctor`, `quarantine_list`, `extraction_review`, `purge_deleted_pages`, `index`, `log_ingest`, `get_ingest_log`, `put_raw_data`, `get_raw_data`, `submit_agent`, `get_agent_job`, `source_health`, `sources_status` |
| `review` | What the background runs learned (keep and undo by id), number checks of a draft against allowed claims, jobs to propose and the first-session suggestion. | `learned`, `check_claims`, `propose_jobs`, `first_session` |
| `agent` | The owner's agent action policy, budget holds before a spend, the ledger of outside actions, and skills agents write. | `policy_check`, `policy_reserve`, `log_action`, `ledger`, `skills_manage` |

## All tools

| Tool | Scope | Effect | Operator only | Pack |
|---|---|---|---|---|
| [`search_exact`](#search_exact) | read | read-only | no | core |
| [`search`](#search) | read | read-only | no | core |
| [`index`](#index) | write | writes, destructive | no | ops |
| [`backlinks`](#backlinks) | read | read-only | no | core |
| [`stats`](#stats) | read | read-only | yes | ops |
| [`source_health`](#source_health) | read | read-only | no | ops |
| [`log_friction`](#log_friction) | write | writes | no | core |
| [`page_put`](#page_put) | write | writes, destructive, idempotent | no | core |
| [`page_append`](#page_append) | write | writes | no | core |
| [`page_edit`](#page_edit) | write | writes, destructive | no | core |
| [`page_rename`](#page_rename) | write | writes, destructive | no | core |
| [`page_delete`](#page_delete) | write | writes, destructive, idempotent | no | core |
| [`page_restore`](#page_restore) | write | writes, idempotent | no | core |
| [`page_revert`](#page_revert) | write | writes, destructive | no | core |
| [`page_get`](#page_get) | read | read-only | no | core |
| [`page_list`](#page_list) | read | read-only | no | core |
| [`page_versions`](#page_versions) | read | read-only | no | core |
| [`link`](#link) | write | writes, idempotent | no | core |
| [`unlink`](#unlink) | write | writes, destructive, idempotent | no | core |
| [`graph_neighbors`](#graph_neighbors) | read | read-only | no | graph |
| [`graph_query`](#graph_query) | read | read-only | no | graph |
| [`traverse_graph`](#traverse_graph) | read | read-only | no | graph |
| [`add_fact`](#add_fact) | write | writes | no | core |
| [`add_timeline_event`](#add_timeline_event) | write | writes | no | core |
| [`entity_facts`](#entity_facts) | read | read-only | no | core |
| [`fact_supersessions`](#fact_supersessions) | read | read-only | no | core |
| [`entity_timeline`](#entity_timeline) | read | read-only | no | core |
| [`entity_recall`](#entity_recall) | read | read-only | no | core |
| [`jobs_submit`](#jobs_submit) | read | writes | yes | ops |
| [`jobs_cancel`](#jobs_cancel) | read | writes, destructive | yes | ops |
| [`jobs_list`](#jobs_list) | read | read-only | yes | ops |
| [`jobs_get`](#jobs_get) | read | read-only | yes | ops |
| [`jobs_logs`](#jobs_logs) | read | read-only | yes | ops |
| [`daemons_status`](#daemons_status) | read | read-only | yes | ops |
| [`loops_list`](#loops_list) | read | read-only | no | core |
| [`loops_update`](#loops_update) | write | writes, idempotent | no | core |
| [`submit_agent`](#submit_agent) | agent | writes | no | ops |
| [`get_agent_job`](#get_agent_job) | agent | read-only | no | ops |
| [`get_chunks`](#get_chunks) | read | read-only | no | core |
| [`resolve_slugs`](#resolve_slugs) | read | read-only | no | core |
| [`add_tag`](#add_tag) | write | writes, idempotent | no | core |
| [`remove_tag`](#remove_tag) | write | writes, destructive, idempotent | no | core |
| [`get_tags`](#get_tags) | read | read-only | no | core |
| [`relational_recall`](#relational_recall) | read | read-only | no | graph |
| [`get_links`](#get_links) | read | read-only | no | core |
| [`list_link_sources`](#list_link_sources) | read | read-only | no | graph |
| [`find_orphans`](#find_orphans) | read | read-only | no | graph |
| [`wanted_pages`](#wanted_pages) | read | read-only | no | graph |
| [`find_experts`](#find_experts) | read | read-only | no | graph |
| [`find_contradictions`](#find_contradictions) | read | read-only | no | graph |
| [`find_trajectory`](#find_trajectory) | read | read-only | no | graph |
| [`get_recent_salience`](#get_recent_salience) | read | read-only | no | graph |
| [`find_anomalies`](#find_anomalies) | read | read-only | no | graph |
| [`recall`](#recall) | read | read-only | no | core |
| [`forget_fact`](#forget_fact) | write | writes, destructive, idempotent | no | core |
| [`correct`](#correct) | write | writes, destructive, idempotent | no | core |
| [`learned`](#learned) | write | writes, destructive | no | review |
| [`check_claims`](#check_claims) | read | read-only | no | review |
| [`propose_jobs`](#propose_jobs) | write | writes | no | review |
| [`first_session`](#first_session) | write | writes | no | review |
| [`policy_check`](#policy_check) | read | read-only | no | agent |
| [`policy_reserve`](#policy_reserve) | write | writes | no | agent |
| [`log_action`](#log_action) | write | writes, destructive | no | agent |
| [`ledger`](#ledger) | read | read-only | no | agent |
| [`skills_manage`](#skills_manage) | write | writes, destructive | no | agent |
| [`get_brain_identity`](#get_brain_identity) | read | read-only | no | core |
| [`whoami`](#whoami) | read | read-only | no | core |
| [`request_tools`](#request_tools) | read | read-only | no | core |
| [`purge_deleted_pages`](#purge_deleted_pages) | admin | writes, destructive | no | ops |
| [`query`](#query) | read | read-only | no | core |
| [`code_callers`](#code_callers) | read | read-only | no | code |
| [`code_callees`](#code_callees) | read | read-only | no | code |
| [`code_def`](#code_def) | read | read-only | no | code |
| [`code_refs`](#code_refs) | read | read-only | no | code |
| [`code_blast`](#code_blast) | read | read-only | no | code |
| [`code_flow`](#code_flow) | read | read-only | no | code |
| [`volunteer_context`](#volunteer_context) | read | read-only | no | core |
| [`context_delta`](#context_delta) | read | read-only | no | core |
| [`quarantine_list`](#quarantine_list) | admin | writes | yes | ops |
| [`reveal_secret`](#reveal_secret) | admin | writes | yes | not listed |
| [`extraction_review`](#extraction_review) | admin | writes | yes | ops |
| [`context_pack`](#context_pack) | read | read-only | no | core |
| [`advisor`](#advisor) | read | read-only | yes | ops |
| [`list_brain_skillpack`](#list_brain_skillpack) | read | read-only | no | core |
| [`list_concepts`](#list_concepts) | read | read-only | yes | ops |
| [`list_takes`](#list_takes) | read | read-only | no | takes |
| [`set_take_status`](#set_take_status) | write | writes, idempotent | no | takes |
| [`takes_add`](#takes_add) | write | writes | no | takes |
| [`takes_update`](#takes_update) | write | writes, destructive | no | takes |
| [`takes_resolve`](#takes_resolve) | write | writes, destructive | no | takes |
| [`takes_search`](#takes_search) | read | read-only | no | takes |
| [`get_calibration_profile`](#get_calibration_profile) | read | read-only | no | takes |
| [`takes_scorecard`](#takes_scorecard) | read | read-only | no | takes |
| [`takes_calibration`](#takes_calibration) | read | read-only | no | takes |
| [`extract_facts`](#extract_facts) | write | writes | no | core |
| [`list_skills`](#list_skills) | read | read-only | no | core |
| [`get_skill`](#get_skill) | read | read-only | no | core |
| [`get_recent_transcripts`](#get_recent_transcripts) | read | read-only | no | core |
| [`think`](#think) | write | writes | no | core |
| [`put_raw_data`](#put_raw_data) | write | writes, destructive, idempotent | no | ops |
| [`get_raw_data`](#get_raw_data) | read | read-only | no | ops |
| [`log_ingest`](#log_ingest) | write | writes | no | ops |
| [`get_ingest_log`](#get_ingest_log) | read | read-only | no | ops |
| [`retry_job`](#retry_job) | write | writes | yes | ops |
| [`get_job_progress`](#get_job_progress) | read | read-only | yes | ops |
| [`sources_list`](#sources_list) | read | read-only | no | core |
| [`sources_status`](#sources_status) | read | read-only | no | ops |
| [`get_status_snapshot`](#get_status_snapshot) | read | read-only | yes | ops |
| [`run_doctor`](#run_doctor) | read | read-only | yes | ops |
| [`chronicle_day`](#chronicle_day) | read | read-only | no | chronicle |
| [`chronicle_since`](#chronicle_since) | read | read-only | no | chronicle |
| [`chronicle_on_this_day`](#chronicle_on_this_day) | read | read-only | no | chronicle |
| [`chronicle_last_seen`](#chronicle_last_seen) | read | read-only | no | chronicle |
| [`ontology_get`](#ontology_get) | read | read-only | no | ontology |
| [`ontology_propose`](#ontology_propose) | write | writes | no | ontology |
| [`ontology_dimensions`](#ontology_dimensions) | read | read-only | no | ontology |
| [`ontology_conflicts`](#ontology_conflicts) | read | read-only | no | ontology |
| [`volunteer_chronicle`](#volunteer_chronicle) | read | read-only | no | chronicle |
| [`chronicle_backfill`](#chronicle_backfill) | write | writes | yes | chronicle |

## Read tools

### search_exact

Scope: read. Effect: read-only. Pack: core.

Find literal substrings in live page bodies and compiled truth, without ranking or embeddings. Returns slug, title, source_id and one snippet per matching page. complete:true means every match was returned; false means limit or a 2-second timeout. scanned counts eligible pages examined (null on timeout). Scoped to your sources; excludes hidden pages. Internal-only.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `phrase` | string | yes | Literal phrase, 1 to 500 characters. %, _ and backslash have no special meaning. |
| `case_sensitive` | boolean | no |  |
| `slug_prefix` | string | no |  |
| `type` | string | no |  |
| `limit` | integer (1–200) | no | Maximum matching pages; default 100. |

### search

Scope: read. Effect: read-only. Pack: core.

Ranked vector+keyword chunks, paths and titles. Language/symbol/date/type/slug-prefix filters precede limits and bypass cache. Broad concept/set questions can use query expand:true (paid, default-off); search has no expand. Hits are not exhaustive. meta exposes vectorEnabled/degraded; intent/mode/cache/counts are operator-only. missing_from_results lists query words no hit holds (operator: missing_term_pages counts pages holding each); filter_hint suggests since/until. source_url links a hit to its original where you may have it. Empty results include a recovery hint.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `source_ids` | string[] | no | ≤100 exact source IDs within your grant (omitted: whole grant). [] reads nothing; a forbidden ID refuses. |
| `types` | string[] | no | ≤20 lower-case page types; matches live pages and their mirrors/file twins, never non-page documents. Empty: no filter. |
| `kind` | string (one of `meeting`, `other`) | no | meeting: every meeting, whatever recorded it (VoiceNotes, Teams, Fireflies, by hand); other: the rest. |
| `slug_prefix` | string | no | Literal canonical slug prefix (e.g. projects/x/), no wildcards; applied before limits. |
| `q` | string | yes | Natural-language query. -word or -"a phrase" drops rows whose title or text holds it. |
| `k` | integer (1–100) | no | Number of hits to return. Default 20. |
| `min_trust` | string (one of `owner`, `member`, `agent`, `external`) | no | Lowest tier kept: owner>member>agent>external. Hits report trust_tier. |
| `token_budget` | integer (1–200000) | no | Cap returned title + content (~chars/4 tokens), including trust frames. Keep whole hits in rank order; stop before the first that overflows. Omitted: mode default. |
| `lang` | string | no | Code chunks of this language only (e.g. 'typescript'). |
| `symbol_kind` | string | no | Chunks of this symbol kind (e.g. 'function', 'class'). |
| `since` | string | no | Keep hits whose content date (effective, else updated) is >= this: ISO-8601 date/datetime or a duration back from now (7d/2w/6m/1y). |
| `until` | string | no | Upper bound on the content date: ISO date/time (YYYY-MM-DD includes the whole day), or duration back from now: 7d/2w/6m/1y. |
| `near_symbol` | string | no | Anchor retrieval at this qualified symbol (e.g. 'BrainEngine::searchKeyword'); its chunks join the candidates and seed the code-graph walk. Code corpora only. |
| `walk_depth` | integer (0–2) | no | Code-graph walk depth (default 0 = off); score decays per hop. Code corpora only; bypasses the query cache. |
| `explain` | boolean | no | Stamp each hit with per-signal ranking attribution (base, boosts, rerank delta). Bypasses the query cache. |
| `offset` | integer (0–1000) | no | Skip the first N ranked hits (pagination), after ranking. |
| `mode` | string (one of `conservative`, `balanced`, `tokenmax`) | no | Per-call search mode bundle. Operator only; a tenant token's mode is silently ignored. |

### backlinks

Scope: read. Effect: read-only. Pack: core.

Find what links to a target. Default type `wikilink`: `name` (a page name or slug, any script) is resolved to its canonical page slug, redirects and declared aliases included, and the pages linking to it are returned (`sourcePath` is the page's `page://` path, `surfaceForm` the target slug). Type `tag` / `date`: documents whose chunks mention that tag or date.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes |  |
| `type` | string (one of `wikilink`, `tag`, `date`) | no |  |
| `limit` | integer (1–1000) | no |  |

### stats

Scope: read. Effect: read-only. Pack: ops. Operator only.

Counts of indexed documents / chunks / embeddings. Cheap; no Bedrock calls.

No parameters.

### source_health

Scope: read. Effect: read-only. Pack: ops.

Source-scoped document/chunk counts, embeddable coverage (excluding code), and staleness lag. Only local/unscoped callers see the NULL-source (unclassified) bucket and whole-brain health roll-up. Read-only, cheap, no Bedrock.

No parameters.

### page_get

Scope: read. Effect: read-only. Pack: core.

Read a page or error on absence. fuzzy:true resolves a unique fuzzy miss; multiple candidates return ambiguous_slug + candidates. include_deleted:true exposes soft-deleted pages with deleted_at for restoration. Pass returned version as expected_version on later writes to guard races. source_url links to the original (mail, event, chat, file, pull request) where you may have it.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `source_id` | string | no | Owning source from a search result; narrows the caller's read grant, never expands it. |
| `version` | integer (1–2147483647) | no | Read stored body/truth/hash plus written_at; version differs from current_version. Identity/title stay current. Missing snapshot: version_not_found. Only for the owner, or a page in a source you hold or write with no folder closed to you. |
| `offset` | integer (0–9007199254740991) | no | UTF-8 byte offset for a body window; use the returned next_offset to continue. |
| `max_bytes` | integer (4–262144) | no | Body window size in UTF-8 bytes (default 256 KiB). Windows return body_window instead of markdown_body; use page_edit or page_append to change a page. |
| `lines` | string | no | Body lines "N-M" (1-based, "N-" to the end); returns numbered body_lines and total_lines instead of the body. |
| `grep` | string | no | Only body lines containing this text (case-insensitive substring, not a regex; "a\|b" matches either), numbered, with total_matches. |
| `context` | integer (0–5) | no | Lines either side of each grep match (default 0). |
| `section` | string | no | Only the sections under this heading (to the next same-or-higher heading). |
| `known_as_of` | string | no | ISO time: the page as stored then (latest version written by that time). |
| `fuzzy` | boolean | no | Fuzzy slug resolution on a miss (default false). |
| `include_deleted` | boolean | no | Surface soft-deleted pages (default false). |
| `include_quarantined` | boolean | no | Admin-only quarantined body access. Others receive metadata, quarantined and notice:page_quarantined, without body. |

### page_list

Scope: read. Effect: read-only. Pack: core.

List pages; sort defaults to updated_desc (newest first). tag is normalized; since is an ISO timestamp; limit default 50. include_deleted:true adds soft-deleted pages with deleted_at.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `source_ids` | string[] | no | ≤100 exact source IDs within your grant (omitted: whole grant). [] reads nothing; a forbidden ID refuses. |
| `type` | string | no |  |
| `kind` | string (one of `meeting`, `other`) | no | meeting: every meeting, whatever recorded it, newest meeting first, with held_at and recorded_by; other: the rest. |
| `group` | string (one of `files`, `emails`, `calendar`, `chats`, `notes`) | no | Every page of a group, whatever its type; notes: all in no other group. Meetings: use kind. |
| `recorded_by` | string (one of `voicenotes`, `teams_transcripts`, `fireflies`, `hand`) | no | Only meetings this service recorded; hand: written by a person. |
| `since` | string | no |  |
| `tag` | string | no | Filter to pages carrying this tag. |
| `sort` | string (one of `updated_desc`, `updated_asc`, `created_desc`, `slug`) | no |  |
| `include_deleted` | boolean | no | Include soft-deleted pages (default false). |
| `include_body` | boolean | no | Include markdown_body and compiled_truth (default true). Set false for metadata-only listing. |
| `slug_prefix` | string | no | Literal slug prefix, e.g. projects/x/ for a subtree. No wildcards or relative paths. |
| `cursor` | string | no | Opaque next_cursor from a previous page with the same filters, sort and source access. Limit and include_body may change. complete:true means no more rows at read time. |
| `limit` | integer (1–100) | no |  |

### page_versions

Scope: read. Effect: read-only. Pack: core.

Version history, newest first. Metadata by default; include_body:true adds body/truth snapshots, for the owner or a page in a source you hold or write with no folder closed to you. Operator/admin callers also receive written_by_principal (null for legacy/internal versions).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `limit` | integer (1–200) | no |  |
| `include_body` | boolean | no | Include body_snapshot and compiled_truth_snapshot (default false). Quarantine and public redaction still apply. |

### graph_neighbors

Scope: read. Effect: read-only. Pack: graph.

Links touching slug, newest first, with direction per row. Select outbound, inbound or both and optional type.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | string (one of `all`, `active`, `expired`, `future`) | no | Manual link validity; default all; end date exclusive. |
| `as_of` | string | no | YYYY-MM-DD for a status other than all; default today UTC. |
| `slug` | string | yes |  |
| `type` | string | no | Filter to a single link type. |
| `direction` | string (one of `outbound`, `inbound`, `both`) | no | Default `both`. |
| `limit` | integer (1–1000) | no |  |

### graph_query

Scope: read. Effect: read-only. Pack: graph.

Typed links matching type and at least one of source_slug/target_slug; e.g. works_at + a person source finds their companies, or a company target finds its people.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | string (one of `all`, `active`, `expired`, `future`) | no | Manual link validity; default all; end date exclusive. |
| `as_of` | string | no | YYYY-MM-DD for a status other than all; default today UTC. |
| `type` | string | yes |  |
| `source_slug` | string | no |  |
| `target_slug` | string | no |  |
| `limit` | integer (1–1000) | no |  |

### traverse_graph

Scope: read. Effect: read-only. Pack: graph.

Breadth-first graph walk; each node appears once at shortest depth. truncated means eligible nodes within max_depth exceeded limit: narrow type/depth. Defaults: direction outbound, max_depth 3, limit 100.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | string (one of `all`, `active`, `expired`, `future`) | no | Manual link validity; default all; end date exclusive. |
| `as_of` | string | no | YYYY-MM-DD for a status other than all; default today UTC. |
| `start_slug` | string | yes |  |
| `direction` | string (one of `outbound`, `inbound`, `both`) | no |  |
| `type` | string | no |  |
| `max_depth` | integer (1–10) | no |  |
| `limit` | integer (1–1000) | no |  |

### entity_facts

Scope: read. Effect: read-only. Pack: core.

Entity facts by confidence (default) or recency; omit entity_slug for cross-entity recall. Filters: since (written_at), source_slug, session, grep, visibility. include_forgotten adds tombstones (internal only). A newer location/employer/role value ends the older one (`slot`).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `entity_slug` | string | no | Entity to scope to. Omit for a cross-entity recall. |
| `query` | string | no | Semantic focus: one Titan embedding of first 512 characters, cosine ≥0.35; also facts_groups without entity_slug. Public ignores it; unavailable embedding returns normal order + hint. |
| `since` | string | no |  |
| `source_slug` | string | no |  |
| `order` | string (one of `confidence`, `recency`) | no |  |
| `session` | string | no | Capture session id. |
| `grep` | string | no | Case-insensitive substring of the fact. |
| `visibility` | string (one of `private`, `world`) | no |  |
| `include_forgotten` | boolean | no |  |
| `include_ended` | boolean | no | Keep ended slot values, marked. |
| `known_as_of` | string | no | ISO time: what the brain knew then. |
| `limit` | integer (1–1000) | no |  |

### fact_supersessions

Scope: read. Effect: read-only. Pack: core.

Supersession audit log: facts retired WITH a replacement pointer (forgotten_at + superseded_by both set), newest retirement first. Each row is the RETIRED fact; superseded_by points at its replacement. limit default 50. Tenant-scoped. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `entity_slug` | string | no | Confine to one entity's ledger. |
| `since` | string | no | ISO lower bound on forgotten_at. |
| `limit` | integer (1–1000) | no |  |

### entity_timeline

Scope: read. Effect: read-only. Pack: core.

Chronological event log for a page. Newest-first. Optional `since` / `until` date bounds.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `since` | string | no |  |
| `until` | string | no |  |
| `limit` | integer (1–1000) | no |  |

### entity_recall

Scope: read. Effect: read-only. Pack: core.

One-shot 'what do I know about X?': the entity's page (compiled_truth + body), top-confidence facts and the latest timeline events in one call. The page is null when the entity is only a soft-stub (facts and timeline, page not yet promoted). A fact conflicting with another visible typed claim lists the peer ids in contested_with.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `query` | string | no | Optional semantic fact focus (e.g. funding history), replacing confidence order; falls back to confidence when embedding is unavailable. |
| `fact_limit` | integer (1–200) | no |  |
| `timeline_limit` | integer (1–200) | no |  |
| `redact_body` | boolean | no | Strip markdown_body from the page row. Forced on for the public bearer; default false otherwise. |
| `token_budget` | integer (≥ 1) | no | Approximate whole-response token cap over serialized visible rows after redaction; unused page/facts/timeline shares are reallocated and the body truncated. budget reports facts_dropped, timeline_dropped, page_truncated, page_dropped; page:null with page_dropped means it did not fit, not absence. |
| `include_pending` | boolean | no | Add `pending_consolidation_count` (live facts not yet folded into a consolidated take); omitted when false. |

### jobs_submit

Scope: read. Effect: writes. Pack: ops. Operator only.

Submit a durable job; `kind` must be a registered handler kind. Idempotent when `idempotency_key` is provided (re-submit returns the existing row). Optional `parent_job_id` records a fan-out edge so the parent can detect fan-in via the child-done inbox. WRITE — refused on public ingress.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `kind` | string | yes |  |
| `payload` | object | no |  |
| `priority` | integer (1–10) | no |  |
| `max_retries` | integer (0–10) | no |  |
| `parent_job_id` | string | no |  |
| `idempotency_key` | string | no |  |
| `not_before` | string | no |  |
| `timeout_ms` | integer (1–2147483647) | no |  |

### jobs_cancel

Scope: read. Effect: writes, destructive. Pack: ops. Operator only.

Cancel a pending or running job; a running one stops at its next lease renewal. By default cascades to all pending descendants. WRITE — refused on public ingress.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | string | yes |  |
| `cascade` | boolean | no |  |
| `reason` | string | no |  |

### jobs_list

Scope: read. Effect: read-only. Pack: ops. Operator only.

List jobs newest-first; since is an ISO timestamp; limit default 100.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | string | no |  |
| `kind` | string | no |  |
| `parent_job_id` | string | no |  |
| `since` | string | no |  |
| `limit` | integer (1–1000) | no |  |

### jobs_get

Scope: read. Effect: read-only. Pack: ops. Operator only.

Get the full detail of a job including payload, result, children, and unread child-done inbox count.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | string | yes |  |

### jobs_logs

Scope: read. Effect: read-only. Pack: ops. Operator only.

Compact log view of a job: status, retries, last_error, children count + status breakdown, unread inbox count. Designed to fit in a single chat reply.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | string | yes |  |

### daemons_status

Scope: read. Effect: read-only. Pack: ops. Operator only.

Daemons: schedule, pauses, last run, failure streak, next window, scheduler leader. Operator only.

No parameters.

### loops_list

Scope: read. Effect: read-only. Pack: core.

Open loops in your mail, chats, meetings, calendar, notes and documents: replies owed or awaited, your promises, unanswered invites. No LLM. Summaries are outside text; stale=true: no sync in 24h.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | string (one of `open`, `done`, `dropped`, `stale`, `all`) | no |  |
| `type` | string (one of `unanswered_inbound`, `unanswered_outbound`, `commitment_owed_by_me`, `commitment_owed_to_me`, `rsvp_owed`, `decision_pending`) | no |  |
| `limit` | integer (1–200) | no |  |

### get_chunks

Scope: read. Effect: read-only. Pack: core.

Return a page's (or document's) content chunks in order. Pass `slug` (resolved through the page's page://<slug> search mirror) or `source_path` (a raw document). At least one is required. Returns at most limit chunks (default 200), ordered by chunk_index with an id tie-break; truncated:true means more remain. Continue with from_index increased by the number returned.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | no |  |
| `source_path` | string | no |  |
| `from_index` | integer (0–9007199254740991) | no | Zero-based position in the ordered, source-filtered result (default 0). |
| `limit` | integer (1–200) | no |  |

### resolve_slugs

Scope: read. Effect: read-only. Pack: core.

Resolve names to live slugs: exact slug, then fuzzy title/slug. exact:true matches only slug/title/basename/declared alias/email (compiled_truth.email or identity.email; email needs body access). Reports ambiguity even at limit:1. Hits: slug,title,score,referenced_by_count (distinct visible referring pages in scope).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `query` | string | yes |  |
| `exact` | boolean | no |  |
| `limit` | integer (1–100) | no |  |

### get_tags

Scope: read. Effect: read-only. Pack: core.

List a page's tags in lexical order. Empty list for an unknown or untagged page.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |

### relational_recall

Scope: read. Effect: read-only. Pack: graph.

No-LLM relational query about a seed entity ('who works at acme', 'founders of companies alice invested in', up to 3 hops). Returns [{slug, relation, depth, path?}].

| Parameter | Type | Required | Description |
|---|---|---|---|
| `query` | string | yes | The question; -word drops a slug whose name holds it. |
| `limit` | integer (1–200) | no |  |
| `depth` | integer (1–6) | no |  |

### get_links

Scope: read. Effect: read-only. Pack: core.

Edges touching slug, grouped by type and outbound/inbound direction (source/target respectively). Groups sort by type, outbound first; edges newest first. limit caps each direction; default 1000.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | string (one of `all`, `active`, `expired`, `future`) | no | Manual link validity; default all; end date exclusive. |
| `as_of` | string | no | YYYY-MM-DD for a status other than all; default today UTC. |
| `slug` | string | yes |  |
| `limit` | integer (1–1000) | no |  |

### list_link_sources

Scope: read. Effect: read-only. Pack: graph.

The link-type catalogue with live per-type edge counts. Every KNOWN_LINK_TYPES entry is returned (count 0 when unused), plus any ad-hoc type present in the graph (known:false). Ordered by count DESC then type ASC. Returns [{type, count, known}].

No parameters.

### find_orphans

Scope: read. Effect: read-only. Pack: graph.

Pages with zero inbound links — nothing in the graph references them. The natural enrichment targets (a page nobody links to is new or forgotten). Newest-first; limit default 50. Deterministic, no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `type` | string | no | Restrict to a single page type (e.g. person). |
| `limit` | integer (1–1000) | no |  |
| `strict` | boolean | no | Only pages with no live page linked in either direction (the count the advisor reports). |
| `dead_links` | boolean | no | Return the links that point to a page that no longer exists instead: [{source_slug, target_slug, type}]. |

### wanted_pages

Scope: read. Effect: read-only. Pack: graph.

Unresolved targets linked by live visible pages in your sources, most-referenced first. Returns target_slug,referenced_by,sample_from (≤3 slugs),surface,first_seen. Hidden pages never count. Limit default 50. Deterministic, no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `limit` | integer (1–200) | no |  |

### find_experts

Scope: read. Effect: read-only. Pack: graph.

With topic: person/company expertise from hybrid search × relationship recency (6-month half-life) × salience. Without topic: graph hubs by distinct live in/out neighbours, excluding unresolved stubs. type overrides topic candidates or filters hubs. Limit default 5; deterministic, no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `topic` | string | no | Topic query; omitted returns graph hubs. |
| `type` | string | no | Restrict to a single page type (overrides the person/company default in topic mode). |
| `explain` | boolean | no | Topic mode only: include the per-result factor breakdown (expertise, recency, salience) behind `score`. |
| `limit` | integer (1–200) | no |  |

### find_contradictions

Scope: read. Effect: read-only. Pack: graph.

Read conflicts without an LLM call. Default returns explicit contradicts page edges and cached opt-in probe findings (severity/axis/confidence/resolution_command; empty before probing). slug filters either edge endpoint; limit default 20. mode:typed finds overlapping numeric disagreements; use entity_slug, not slug/severity.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `mode` | string (one of `typed`) | no | typed: deterministic overlapping numeric conflicts in the same unit/period/month/source. Omit for asserted/probed findings. |
| `entity_slug` | string | no | Exact entity filter for typed mode only. |
| `slug` | string | no | Substring filter; matches either side of the pair (case-insensitive). |
| `severity` | string (one of `low`, `medium`, `high`) | no | Filter the probed findings by severity (edges have no severity axis). |
| `limit` | integer (1–200) | no |  |

### find_trajectory

Scope: read. Effect: read-only. Pack: graph.

Chronological 'how did this entity change?' log for one slug — the merged, oldest-first view of its entity_facts ledger and its timeline_events. Each fact anchors at its valid_from (else written_at); each event at occurred_at. since/until bound that anchor; limit default 100. Deterministic, no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `entity_slug` | string | yes | The entity to chart (e.g. companies/acme, people/alice). |
| `metric` | string | no | Filter to a single canonical metric label (claim_metric, e.g. 'mrr'); timeline events are excluded for a metric query. |
| `kind` | string (one of `metric`, `event`, `all`) | no | metric: typed-claim facts only; event: event_type facts + timeline events; all (default): merged chronology. |
| `since` | string | no | Lower bound (ISO timestamp) on the point's anchor date. |
| `until` | string | no | Upper bound (ISO timestamp). |
| `limit` | integer (1–500) | no |  |

### get_recent_salience

Scope: read. Effect: read-only. Pack: graph.

Live pages ranked by the deterministic `salience` score (high-emotion tags + graph link-degree, recomputed each cycle) — the 'what matters' read. No LLM, no Bedrock. Surfaces page slugs/titles — hidden from public ingress.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `type` | string | no | Filter to a single page type (exact match), e.g. person. |
| `days` | integer (≥ 1) | no | Only pages updated within the last N days. Omit for all-time. |
| `slug_prefix` | string | no | Optional slug-prefix filter, e.g. 'people' or 'projects/x'. |
| `recency_bias` | string (one of `flat`, `on`) | no | flat (default): pure salience order; on: salience x 1/(1+days_old), 'what's been salient lately'. |
| `limit` | integer (1–200) | no | Max rows (default 20). |

### find_anomalies

Scope: read. Effect: read-only. Pack: graph.

Live-graph outliers: degree_outlier (degree ≥ mean + sigma·stddev) and stale_salient (high salience, updated_at older than staleDays). Uses structural signals, not retrieval/access counters. No LLM; public forbidden (page slugs/titles).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `sigma` | number (≥ 0) | no | Std-devs above the mean degree to flag a hub (default 2). |
| `staleDays` | integer (≥ 1) | no | Days an updated_at must lag to count a salient page stale (default 90). |
| `salienceFloor` | number (0–1) | no | Salience floor for the stale_salient class (default 0.5). |
| `limit` | integer (1–200) | no | Max rows per anomaly kind (default 20). |

### recall

Scope: read. Effect: read-only. Pack: core.

Read ONE known numeric fact id: claim, confidence, source and metadata. Unknown/forgotten ids error. For discovery use entity_facts (entity facts), entity_recall (entity context) or search (corpus); this is neither search nor listing.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | integer (≥ 1) | yes | Fact id (entity_facts.id). |

### check_claims

Scope: read. Effect: read-only. Pack: review.

Check the numbers in a draft before stating them, against allowed-claims pages you can read (frontmatter claims: allowed; dated lines like `- 2026-03-01: ARR is $2.1M`). Per sentence: supported (with the cited line), conflicts (lines with another number) or not_found, which means no allowed claim covers it, not that it is false. Pages written by an agent or from outside text are skipped. No LLM.

Call shape: `{text}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `text` | string | yes | The draft, at most 20,000 characters. |

### policy_check

Scope: read. Effect: read-only. Pack: agent.

Before an outside action for the user (send, spend, publish, delete, sign up, book...), ask whether the owner's agent policy allows it: allow, ask, deny or none (no rule: ask). Ask the user first whenever requires_approval is true. Without verb: the rules that apply to you. To hold money before a spend, call policy_reserve. No LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `verb` | string (one of `send`, `publish`, `spend`, `delete`, `sign_up`, `call`, `book`, `cancel`, `submit`, `renew`, `other`) | no | The outside action; omit to list the rules. |
| `amount` | number (≥ 0) | no | Money involved. |
| `currency` | string | no | Three-letter code for amount, e.g. USD. |
| `merchant` | string | no | Merchant or service, when a rule may name it. |
| `to` | string (one of `self`, `household`, `known`, `new`) | no | Who it reaches. |

### ledger

Scope: read. Effect: read-only. Pack: agent.

The outside actions you can read: totals for a window (minutes saved confirmed vs estimated; spent and saved per currency split by claim basis; live holds; never added into one figure), or with entries: true the actions newest first, or one action by action_id or request_id (after a lost response, read it instead of acting again). No LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `since` | string | no | <n>d (default 30d) or an ISO date. |
| `entries` | boolean | no | List the actions instead of totals. |
| `verb` | string (one of `send`, `publish`, `spend`, `delete`, `sign_up`, `call`, `book`, `cancel`, `submit`, `renew`, `other`) | no | Only this verb (entries). |
| `status` | string (one of `reserved`, `proposed`, `done`, `failed`, `cancelled`) | no | Only this status (entries). |
| `limit` | integer (1–200) | no | Most entries (default 50). |
| `action_id` | string | no | Read one action. |
| `request_id` | string | no | Read the action you sent with this request_id. |

### get_brain_identity

Scope: read. Effect: read-only. Pack: core.

Brain identity + counters for a thin-client banner. Returns the running version, the storage engine kind, and corpus counts (documents / chunks / embeddings / pages / sources) plus the brain's earliest created_at. Counts only — no slugs, titles, or bodies. Cheap; no Bedrock.

No parameters.

### whoami

Scope: read. Effect: read-only. Pack: core.

Show the calling identity and grant: client_id, scopes, write_source, read_sources, is_public, operator, bound_slug_prefixes, takes_holders, budget_usd_per_day, spent_today_usd, spend_id, callable_tools and tool_packs. Unscoped read_sources is null; absent grant fields are null. callable_tools is every tool you may call, listed or in an unloaded pack. explain names tools: each comes back callable or not, with reason and fix. Reveals only the caller's auth context, no corpus or Bedrock call.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `explain` | string[] | no | Tool names (at most 20) to explain: callable, reason, fix. |

### request_tools

Scope: read. Effect: read-only. Pack: core.

Load more tools. tools/list shows the core tools; the rest are in packs. {} lists each pack and the tools in it you may call; {pack} adds a pack to your tools/list and returns its schemas; {tools} returns schemas by name. Never adds a tool your grant refuses, and a granted tool is callable whether listed or not. A host that does not reload tools/list mid-session lists the pack from its next session. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `pack` | string (one of `code`, `takes`, `graph`, `chronicle`, `ontology`, `ops`, `review`, `agent`) | no | Pack to add. |
| `tools` | string[] | no | Tool names, at most 20. |

### query

Scope: read. Effect: read-only. Pack: core.

Hybrid retrieval with detail, salience/recency, date/code filters, offset and adaptive_return. expand is paid (mode default); mode overrides are operator-only. refine+weights uses deterministic two-query RRF. Otherwise returns search meta; counts are operator-only. token_budget without k considers 100 hits; explicit k wins. Adds ≤3 lexical ledger facts within budget, respecting source/visibility/diary fences; chunk filters affect hits. missing_from_results, filter_hint and source_url as in search. Empty results include a recovery hint.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `source_ids` | string[] | no | ≤100 exact source IDs within your grant (omitted: whole grant). [] reads nothing; a forbidden ID refuses. |
| `types` | string[] | no | ≤20 lower-case page types; matches live pages and their mirrors/file twins, never non-page documents. Empty: no filter. |
| `kind` | string (one of `meeting`, `other`) | no | meeting: every meeting, whatever recorded it (VoiceNotes, Teams, Fireflies, by hand); other: the rest. |
| `slug_prefix` | string | no | Literal canonical slug prefix (e.g. projects/x/), no wildcards; applied before limits. |
| `q` | string | yes | Natural-language query. -word or -"a phrase" drops rows whose title or text holds it. |
| `k` | integer (1–100) | no | Number of hits to return. Default 20; without refine, token_budget and no k uses up to 100 candidates. |
| `min_trust` | string (one of `owner`, `member`, `agent`, `external`) | no | Lowest tier kept, as in search; also filters ledger facts. |
| `offset` | integer (0–1000) | no | Skip the first N ranked hits (pagination). |
| `expand` | boolean | no | Force paid LLM query expansion (Haiku) on/off. Omit = mode-bundle default (OFF in conservative/balanced). |
| `detail` | string (one of `low`, `medium`, `high`) | no | low = 1 chunk per page (compiled-truth brevity), medium (default) = per-page dedup, high = all chunks, no temporal source-boost. |
| `mode` | string (one of `conservative`, `balanced`, `tokenmax`) | no | Search mode bundle for this call. Operator-only; a tenant token's mode is silently ignored. |
| `salience` | string (one of `off`, `on`, `strong`) | no | Mattering bias (pages.salience: emotional weight, link degree, takes). Omit = auto-detect from phrasing. |
| `recency` | string (one of `off`, `on`, `strong`) | no | Recency boost (per-prefix hyperbolic freshness lift). 'strong' for 'today / right now'. Omit = auto-detect. |
| `since` | string | no | Keep only hits whose content date is >= this ISO-8601 date. |
| `until` | string | no | Keep only hits whose content date is <= this ISO-8601 date. |
| `lang` | string | no | Filter to chunks of a source language (code corpora). |
| `symbol_kind` | string | no | Filter to chunks of a symbol kind (code corpora). |
| `near_symbol` | string | no | Anchor retrieval at this qualified symbol name (code corpora). |
| `walk_depth` | integer (0–2) | no | Structural walk depth (code corpora). |
| `token_budget` | integer (1–200000) | no | Cap total returned content size (~chars/4 tokens). |
| `adaptive_return` | boolean | no | Return a TIGHT intent-sized set instead of the full top-K (never empty when matches exist; first page only). |
| `explain` | boolean | no | Stamp per-hit ranking attribution. Bypasses the query cache. |
| `window` | integer (0–2) | no | Neighbour chunks per side of each hit. |
| `refine` | string | no | LEGACY refinement: second term for the deterministic weighted-RRF blend. When set, only k/weights apply. |
| `primary_weight` | number (≥ 0) | no | RRF weight for the primary query (refine mode). Default 1. |
| `refine_weight` | number (≥ 0) | no | RRF weight for the refine term (refine mode). Default 1. |

### code_callers

Scope: read. Effect: read-only. Pack: code.

Call sites for symbol name (surface,chunk,path), with language/kind/line bounds and authorized opening snippets. Empty reads carry scoped readiness {state,code_documents,symbols}: not_built/indexing/no_symbols/ready; only ready proves absence. Limit default 200. Deterministic, no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Bare symbol name to find callers of (e.g. `hybridSearch`). |
| `limit` | integer (1–1000) | no |  |
| `lang` | string | no | Only this source language (e.g. `typescript`). |

### code_callees

Scope: read. Effect: read-only. Pack: code.

Callees of target path:line (innermost definition) or symbol; qualified names restrict sites. resolved_symbol is definition or null. Returns language/kind/line bounds and authorized opening snippets. Empty reads carry scoped readiness; only ready proves absence. Limit default 200. Deterministic, no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `target` | string | yes | `<path>:<line>` of a symbol body (e.g. `src/x.ts:42`), or a symbol name, bare or qualified (e.g. `save` or `Repo::save`). |
| `limit` | integer (1–1000) | no |  |
| `lang` | string | no | Only this source language (e.g. `typescript`). |

### code_def

Scope: read. Effect: read-only. Pack: code.

Find code-def mentions for symbol name across indexed code: surface form, chunk, source path, language, kind, line bounds and an authorized opening snippet. Empty reads carry scoped readiness: not_built, indexing, no_symbols or ready. Only ready proves absence. Deterministic, no LLM; limit default 200.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Bare symbol name to locate definitions of (e.g. `hybridSearch`, `Storage`). |
| `limit` | integer (1–1000) | no |  |
| `lang` | string | no | Only this source language (e.g. `typescript`). |

### code_refs

Scope: read. Effect: read-only. Pack: code.

Non-call code-ref mentions for symbol name (imports/type uses/other references); complements code_callers. Includes language/kind/line bounds and authorized opening snippets. Empty reads carry scoped readiness {state,code_documents,symbols}: not_built/indexing/no_symbols/ready; only ready proves absence. Limit default 200. Deterministic, no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Bare symbol name to find references to (e.g. `hybridSearch`). |
| `limit` | integer (1–1000) | no |  |
| `lang` | string | no | Only this source language (e.g. `typescript`). |

### code_blast

Scope: read. Effect: read-only. Pack: code.

Transitive callers by BFS depth for change-impact checks. Defaults: depth 5, max_nodes 200. Returns result (ok/not_found/ambiguous), depth_groups, cycles_detected, truncation and optional candidates/did_you_mean. Nodes: symbol,chunk_id,def_chunk_id,resolved (definition-backed vs by-name). Empty reads carry scoped readiness; only ready proves absence. No LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `symbol` | string | yes | Bare or qualified symbol name (e.g. `performSync` or `Foo::performSync`). |
| `depth` | integer (1–8) | no | Hop cap. Default 5. |
| `max_nodes` | integer (1–200) | no | Result-set cap. Default 200. |
| `exact` | boolean | no | Skip bare-name disambiguation; treat `symbol` as an exact qualified name. |
| `lang` | string | no | Walk only this source language; omitted: the start symbol's, when all its definitions share one. |

### code_flow

Scope: read. Effect: read-only. Pack: code.

Transitive callees by BFS depth; code_blast envelope plus terminal_nodes [{symbol,sink_kind:db_call/http_call/file_io/process_exec}]. Defaults: depth 8, max_nodes 200. Language-specific names detect sinks; generic get/put/read/write do not. Empty reads carry readiness; only ready proves absence. No LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `symbol` | string | yes | Entry-point symbol name (bare or qualified). |
| `depth` | integer (1–12) | no | Hop cap. Default 8. |
| `max_nodes` | integer (1–200) | no | Result-set cap. Default 200. |
| `exact` | boolean | no | Skip bare-name disambiguation; treat `symbol` as an exact qualified name. |
| `lang` | string | no | Walk only this source language; omitted: the start symbol's, when all its definitions share one. |

### volunteer_context

Scope: read. Effect: read-only. Pack: core.

Resolve rolling-window entity mentions to page pointers: alias .9/title .8/slug-suffix .6, +.05 for newest-turn or ≥2-turn mentions; confidence gate and cap N. Returns [{slug,title,display,confidence,arm,rationale,synopsis}]. Deterministic, no Bedrock. Public forbidden (slugs/titles/synopses). stats:true gives approximate per-arm used/volunteered precision from last_retrieved_at.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `window` | string | no | Conversation window text. 'user:'/'assistant:' line prefixes set the role; unprefixed input is one user turn. Required unless stats:true. |
| `prior_context` | string | no | Already-surfaced context (pointer blocks / opened page bodies). Pages whose slug appears here are not re-volunteered. |
| `max_pages` | integer (1–5) | no | Max pages volunteered (default 3). |
| `min_confidence` | number (0–1) | no | Confidence gate (default 0.7). At the default, slug-suffix matches never volunteer. |
| `session_id` | string | no | Opaque session id stamped on each logged volunteer event. |
| `turn` | integer (≥ 0) | no | Turn number stamped on each logged volunteer event. |
| `stats` | boolean | no | Return per-arm used/volunteered precision stats instead of volunteering. |
| `days` | integer (1–3650) | no | Stats window in days (default 30; stats mode only). |

### context_delta

Scope: read. Effect: read-only. Pack: core.

Bounded recent pages (metadata), facts and events since a date/UTC timestamp; each section has truncated and time_basis. Not a complete change log/snapshot. Read-only, no retrieval touch/inference; internal-only.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `since` | string | yes | YYYY-MM-DD or UTC ISO timestamp. |
| `limit` | integer (1–100) | no | Maximum items per section; default 20. |
| `source_ids` | string[] | no | Narrow within your source grant; [] reads nothing. |

### context_pack

Scope: read. Effect: read-only. Pack: core.

Budgeted entity cards (title,type,facts,events; no body), up to 8: explicit slugs first, then window entities at the volunteer gate. Adds top decayed facts across the grant, minus card duplicates. token_budget prioritizes cards; budget reports drops. Hidden and missing slugs both yield no card. Conflicting facts carry contested_with. Pages pinned by MEMRAIN_CONTEXT_CORE_SLUGS come first as core. Stateless, no LLM; internal-only.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slugs` | array | no | Entity page slugs to build cards for, in priority order (array of strings). |
| `window` | string | no | Conversation window text; entities it names fill the card slots left after `slugs`. 'user:'/'assistant:' line prefixes set the role. |
| `max_entities` | integer (1–8) | no | Max entity cards (default 5). |
| `facts_limit` | integer (1–25) | no | Max brain facts after the cards (default 10). |
| `token_budget` | integer (200–8000) | no | Token budget for cards + facts (default 1500). |
| `min_trust` | string (one of `owner`, `member`, `agent`, `external`) | no | Lowest tier kept for cards, facts, core. |
| `include_rules` | boolean | no | Add your active standing rules (saved with correct) as a labelled rules section. |
| `profile` | boolean | no | Add your own profile (facts saved with add_fact facet) as a labelled profile block. |
| `session_start` | boolean | no | Session start (the plugin hook): adds rules and profile, the first-session suggestion for the owner, and `text`, the whole pack as labelled plain text (at most 6000 chars). |

### advisor

Scope: read. Effect: read-only. Pack: ops. Operator only.

Ranked, read-only "what to do next" for this brain: pending migrations, version drift, stalled/failed jobs, low embedding coverage, and setup smells. Each finding has a severity (high/medium/low/info), a why-it-matters, and the exact fix command. Never mutates, never calls an LLM. Tell the user; ask before running any fix. Internal-only.

No parameters.

### list_brain_skillpack

Scope: read. Effect: read-only. Pack: core.

Read the served deploy/skills catalog (also list_skills): slug, description, triggers, mutating flag, usable_tools/unavailable_tools for your grant. Retrieve with get_skill; listing does not install skills. Host CLI: memrain skillpack builds a tarball + SHA-256 manifest; skillpack lint checks actual tools/commands.

No parameters.

### list_concepts

Scope: read. Effect: read-only. Pack: ops. Operator only.

List synthesized concept pages (LLM-derived from the corpus by the synthesize-concepts cycle phase): concept_slug, title, tier (T1/T2/T3), atom_count, narrative. Ordered by atom_count DESC. Read-only; internal-only (derived over private notes).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `limit` | integer (1–200) | no | Max rows (default 50). |

### list_takes

Scope: read. Effect: read-only. Pack: takes.

List synthesized 'takes' (opinionated claims the propose-takes phase derived, optionally graded): take_key, claim_text, kind, weight, domain, status (queued/accepted/rejected). Advisory only — never mutates notes. Read-only; internal-only.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | string (one of `queued`, `accepted`, `rejected`, `graded`) | no | Filter by review status. |
| `kind` | string | no | Filter to one take kind (e.g. bet, judgment). |
| `domain` | string | no | Filter to one domain tag. |
| `holder` | string | no | Filter to one holder (world \| brain \| people/<slug> \| companies/<slug>). |
| `sort` | string (one of `generated_at`, `weight`) | no | Sort key. Default generated_at (newest first). |
| `offset` | integer (0–10000) | no | Skip the first N rows. |
| `limit` | integer (1–200) | no | Max rows (default 50). |

### takes_search

Scope: read. Effect: read-only. Pack: takes.

Fuzzy-search synthesized 'takes' by claim text (pg_trgm similarity + substring fallback), ranked best-match first: take_key, claim_text, kind, weight, domain, status. Read-only; internal-only.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `q` | string | yes | Claim text to match. |
| `limit` | integer (1–200) | no | Max rows (default 50). |

### get_calibration_profile

Scope: read. Effect: read-only. Pack: takes.

The latest narrative calibration/bias profile (from the calibration-profile phase): grade tallies, accuracy, pattern statements, bias tags. Read-only; internal-only. Null when no profile has been generated yet.

No parameters.

### takes_scorecard

Scope: read. Effect: read-only. Pack: takes.

Read latest grades of synthesized takes: total/graded/resolved, verdict counts, accuracy=correct/(correct+incorrect), partial_rate, Brier score over correct/incorrect bets versus stated weight. Zero before opt-in grading. Filter domain/holder and generated since/until; source and holder grants apply. Internal-only, no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `domain` | string | no | Filter to takes tagged with this domain. |
| `holder` | string | no | Holder (world\|brain\|<slug>), within the token's takes-holder allow-list. |
| `since` | string | no | Only takes generated on/after this ISO date (YYYY-MM-DD). |
| `until` | string | no | Only takes generated on/before this ISO date (YYYY-MM-DD). |

### takes_calibration

Scope: read. Effect: read-only. Pack: takes.

Reliability buckets for latest correct/incorrect take grades: observed hit-rate vs mean stated weight. bucket_size in (0,1], default .1. Empty before grading. Filter domain/holder within source/holder grants. Internal-only, read-only, no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `bucket_size` | number (0–1) | no | Bucket width in (0,1]. Default 0.1. |
| `domain` | string | no | Filter to takes tagged with this domain. |
| `holder` | string | no | Holder (world\|brain\|<slug>), within the token's takes-holder allow-list. |

### list_skills

Scope: read. Effect: read-only. Pack: core.

Find skills in this brain's local pack by task. With query, rank by slug, description and triggers (exact slug first), returning up to 5 by default. Without arguments, return the full byte-ordered catalog. Each entry includes triggers, tools split into usable_tools/unavailable_tools for your grant, mutating, requires and writes_to. Fetch a match with get_skill. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `query` | string | no | Task or skill name, at most 200 characters. |
| `limit` | integer (1–50) | no | Maximum skills; default 5 with query, otherwise all. |

### get_skill

Scope: read. Effect: read-only. Pack: core.

Fetch one brain-resident skill's full markdown body by slug (as returned by list_skills). Returns {slug, description, body, frontmatter, usable_tools, unavailable_tools, needs_pack when a usable tool is in an unloaded pack}, or an error when the slug is unknown. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Skill slug exactly as returned by list_skills. |

### get_recent_transcripts

Scope: read. Effect: read-only. Pack: core.

Recently-ingested conversation transcript pages (types: meeting, email, journal, note), newest-first, within a day window. Returns each page's slug/type/title/updated_at plus a summary or the body (see summary). Tenant-scoped. Surfaces page bodies — hidden from public ingress. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `days` | integer (≥ 0) | no | Only pages updated within the last N days. Default 30. |
| `summary` | boolean | no | true (default) returns a ~300-char summary; false returns the body capped at 100 KB. |
| `limit` | integer (1–200) | no | Max rows (default 50). |

### get_raw_data

Scope: read. Effect: read-only. Pack: ops.

Read a page's raw_data sidecar rows, newest first. limit default 50. Tenant-scoped via the owning page. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `source` | string | no | Filter to one data-source label. |
| `limit` | integer (1–200) | no |  |

### get_ingest_log

Scope: read. Effect: read-only. Pack: ops.

Recent ingestion-log entries, newest first, scoped to the caller's read set. limit default 20. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `source_type` | string | no | Filter to one event family. |
| `limit` | integer (1–50) | no |  |

### get_job_progress

Scope: read. Effect: read-only. Pack: ops. Operator only.

Read a job's live progress envelope: status + the handler-reported `progress` JSON. Cheap poll target while a long job runs. Operator-only; read-only.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | string | yes | Job id (see jobs_list). |

### sources_list

Scope: read. Effect: read-only. Pack: core.

List registered sources (id, kind, path_prefix, policies, boost weight). A scoped caller sees ONLY the sources its grant covers; the operator sees all. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `kind` | string | no | Filter by source kind. |

### sources_status

Scope: read. Effect: read-only. Pack: ops.

Per-source diagnostic: the source row plus its live health (document/chunk counts, embed coverage, staleness lag, failed jobs). A scoped caller may only query a source inside its grant. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | string | yes | Source id. |

### get_status_snapshot

Scope: read. Effect: read-only. Pack: ops. Operator only.

One-shot operational snapshot for thin-client status: version, corpus stats, brain health (embed coverage, staleness, job queue), query-cache state, and the active job worker lock. Operator-only (exposes whole-brain operational state); read-only; no Bedrock.

No parameters.

### run_doctor

Scope: read. Effect: read-only. Pack: ops. Operator only.

Run the thin-client brain health checks and return a structured report: config-free engine checks only (stats, embed coverage/staleness, tenancy/federation health, OAuth client hygiene, source routing, job worker liveness). Operator-only; read-only; never mutates; no LLM.

No parameters.

### chronicle_day

Scope: read. Effect: read-only. Pack: chronicle.

Life-chronicle timeline for one UTC calendar day (or the ISO week containing it, with `week:true`). Returns the projected events — each a summary/detail joined to its depth page and, for an event projection, the event kind. `narrative:true` also returns a day-by-day prose rendering. Tenant-scoped. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `date` | string | yes | UTC calendar day, YYYY-MM-DD. |
| `week` | boolean | no | Expand to the ISO week (Mon–Sun) containing `date`. |
| `kind` | string | no | Filter event projections by event.kind (e.g. 'meeting'). |
| `narrative` | boolean | no | Also return a readable day-by-day prose summary. |
| `limit` | integer (1–1000) | no | Max events (default 200). |

### chronicle_since

Scope: read. Effect: read-only. Pack: chronicle.

Life-chronicle events on or after a date, oldest-first. Returns the projected timeline rows. Tenant-scoped. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `since` | string | yes | Lower-bound UTC date, YYYY-MM-DD (inclusive). |
| `kind` | string | no | Filter event projections by event.kind. |
| `limit` | integer (1–1000) | no | Max events (default 20). |

### chronicle_on_this_day

Scope: read. Effect: read-only. Pack: chronicle.

Life-chronicle 'on this day': events from the same month+day in prior years, most-recent-first. `date` defaults to today (UTC). Tenant-scoped. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `date` | string | no | Target day, YYYY-MM-DD. Defaults to today (UTC). |
| `limit` | integer (1–1000) | no | Max events (default 50). |

### chronicle_last_seen

Scope: read. Effect: read-only. Pack: chronicle.

When an entity last appeared in the life chronicle — the most recent timeline day its own page or an event's `who` array references it, plus days_ago. Tenant-scoped. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `entity` | string | yes | Entity slug (e.g. people/alice) or name to match. |

### ontology_get

Scope: read. Effect: read-only. Pack: ontology.

An entity's live per-dimension ontology: the current value on each axis (role, employer, location, …), confidence, provenance, bi-temporal validity. `asof` time-travels; `min_confidence` floors rows; `include_quarantined` adds unconfirmed dimensions. Non-operators see world rows only, never diary values. Tenant-scoped, read-only, no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `entity` | string | yes | Entity slug (e.g. people/alice). |
| `asof` | string | no | Resolve the ontology as of this YYYY-MM-DD (valid-time travel). |
| `min_confidence` | number (0–1) | no | Drop rows below this confidence. |
| `include_quarantined` | boolean | no | Include quarantined (novel/unconfirmed) dimensions. |

### ontology_dimensions

Scope: read. Effect: read-only. Pack: ontology.

Which dimension axes exist across the (scoped) corpus and how heavily each is used — [{dimension, entities, observations}], busiest first. Tenant-scoped. Read-only; no LLM.

No parameters.

### ontology_conflicts

Scope: read. Effect: read-only. Pack: ontology.

Entities whose currently-open observations on one dimension disagree — at least two distinct values from at least two distinct sources. For non-operator callers, diary-sourced values are stripped and a conflict that no longer disagrees after that stripping is dropped. Tenant-scoped. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `min_confidence` | number (0–1) | no | Floor the observations considered. |

### volunteer_chronicle

Scope: read. Effect: read-only. Pack: chronicle.

Push-based chronicle context: the recent timeline plus the validity-resolved ontology for the named entities, composed with zero LLM. Non-operator callers get a redacted view (diary-sourced + private-visibility ontology stripped). Tenant-scoped. Read-only; no LLM.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `days` | integer (1–50) | no | Lookback window for the recent timeline (default 7). |
| `entities` | array | no | Entity slugs to resolve current ontology for (array or comma-separated string). |

## Write tools

### index

Scope: write. Effect: writes, destructive. Pack: ops.

Index a markdown document. Either pass `path` (an absolute path the daemon can read) or `sourcePath` + `text` (in-memory).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `path` | string | no | Absolute path to a .md file. |
| `sourcePath` | string | no |  |
| `text` | string | no |  |

### log_friction

Scope: write. Effect: writes. Pack: core.

Record a friction event: retrieval missed, an answer felt wrong, a tool errored, OR a recall was unexpectedly good (`delight`). From a skill, include extra.skill = '<skill-slug>' so `memrain friction propose-fix` groups it with that skill. Set severity on negative kinds for triage.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `kind` | string (one of `search-miss`, `wrong-answer`, `tool-error`, `low-confidence`, `other`, `delight`, `phase-marker`, `interrupted`) | yes |  |
| `query` | string | no |  |
| `reason` | string | no |  |
| `sourcePath` | string | no |  |
| `severity` | string (one of `confused`, `error`, `blocker`, `nit`) | no |  |
| `extra` | object | no |  |

### page_put

Scope: write. Effect: writes, destructive, idempotent. Pack: core.

Create/replace a DB-canonical page; identical content is a no-op, changes append history. Prefer page_edit for partial changes. Mirrors normally return search_indexed; queued ones return search_pending + search_job_id; wait_for_index waits. MEMRAIN_REQUIRE_WRITE_PRECONDITION makes missing expected_version/force warn or refuse with precondition_required + current_version. Public writes need MEMRAIN_PUBLIC_WRITE=1.

Call shape: `{slug, markdown_body, expected_version?}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `reason` | string | no | Optional one-line reason, ≤500 code points, trimmed and secret-scanned; stored only with a new version. |
| `slug` | string | yes | kebab-case identifier with optional `/` namespaces (e.g. people/alice, journal/2026/05/2026-05-18). New slugs cannot have repeated or trailing hyphens in any segment; existing slugs remain writable. |
| `type` | string | no | Optional: concept/person/company/meeting/idea/journal/note/email/event/decision/task/source. Inferred from slug prefix (people/→person), else note. Other types require allowAdHocType:true. |
| `title` | string | no |  |
| `compiled_truth` | object | no | Editable jsonb header (tags, related slugs, tier, enriched_at, …). |
| `markdown_body` | string | no |  |
| `written_by` | string | no | Optional caller id for the audit trail (skill slug, recipe, …). |
| `allowAdHocType` | boolean | no |  |
| `allow_empty_body` | boolean | no | Clear the page's body on purpose. Without it an empty markdown_body over a page that has one is refused; an OMITTED markdown_body keeps the current body. |
| `allow_shrink` | boolean | no | Needed to replace a page over 256 KiB with any shorter body, one over 128 KiB with a piece of itself, or, under the write-precondition policy, one over 32 KiB with less than half. For a partial change use page_edit or page_append. |
| `wait_for_index` | boolean | no | Index before returning even when mirrors are queued, so the page is searchable on return. Slower. |
| `expected_version` | integer (≥ 0) | no | page_get version or page_versions version_n; 0 requires absence (deleted pages keep versions: use current_version from a failed 0). Mismatch writes nothing, returns current_version. Omit: unconditional, subject to precondition policy. |
| `force` | boolean | no | Deliberate unconditional overwrite; not with expected_version. |
| `refuse_lowering` | boolean | no | Refuse with trust_lowering_refused, writing nothing, if this write would lower the page's trust tier. |
| `request_id` | string | no | Optional retry id (1-128 chars), retained 7 days. Same id+args replays the first result (replayed:true) without writing; changed args refused. |

### page_append

Scope: write. Effect: writes. Pack: core.

Append to an existing page body and add a version; use page_put to create. Search readiness returns search_indexed, or search_pending + search_job_id for queued mirrors (normally seconds). wait_for_index:true waits for search readiness. Public writes require MEMRAIN_PUBLIC_WRITE=1.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `content` | string | yes |  |
| `written_by` | string | no |  |
| `wait_for_index` | boolean | no | Index before returning even when mirrors are queued, so the page is searchable on return. Slower. |
| `refuse_lowering` | boolean | no | Refuse with trust_lowering_refused, writing nothing, if this write would lower the page's trust tier. |
| `request_id` | string | no | Optional retry id (1-128 chars), retained 7 days. Same id+args replays the first result (replayed:true) without writing; changed args refused. |

### page_edit

Scope: write. Effect: writes, destructive. Pack: core.

Atomically apply 1..50 ordered exact-text or heading-section body replacements, keeping title/frontmatter. Copy unique old_text from page_get; misses/duplicates give edit_no_match/edit_ambiguous_match. Facts/takes fences are protected (edit_protected_span). Requires expected_version; a conflict returns current_version. Returns version and a diff capped at 8 KB (diff_truncated). Indexing as page_put; wait_for_index waits. Public writes need MEMRAIN_PUBLIC_WRITE=1.

Call shape: `{slug, expected_version, edits:[{old_text, new_text}]}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `reason` | string | no | Optional one-line reason, ≤500 code points, trimmed and secret-scanned; stored only with a new version. |
| `slug` | string | yes | The page to edit; it must exist. |
| `expected_version` | integer (≥ 1) | yes | The page's current version (`version` from page_get). On a mismatch nothing is written and the error names the current version. |
| `edits` | object[] | yes | 1 to 50 replacements, applied in order, all or nothing. |
| `written_by` | string | no | Optional caller id for the audit trail (skill slug, recipe, …). |
| `wait_for_index` | boolean | no | Index before returning even when mirrors are queued, so the change is searchable on return. Slower. |
| `refuse_lowering` | boolean | no | Refuse with trust_lowering_refused, writing nothing, if this write would lower the page's trust tier. |
| `request_id` | string | no | Optional retry id (1-128 chars), retained 7 days. Same id+args replays the first result (replayed:true) without writing; changed args refused. |

### page_rename

Scope: write. Effect: writes, destructive. Pack: core.

Rename a page, carrying its history, facts, links and timeline and redirecting the old slug. Requires expected_version from page_get. Refuses imported pages; rename them upstream. Old search mirrors are removed immediately; the next cycle indexes the new slug. Both slugs must be within your write grant. Static public bearer: forbidden.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `from` | string | yes |  |
| `to` | string | yes |  |
| `expected_version` | integer (≥ 1) | yes |  |

### page_delete

Scope: write. Effect: writes, destructive, idempotent. Pack: core.

Idempotent soft-delete: sets deleted_at, retains page and version history. Requires source-scoped write or internal token; static public bearer forbidden.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `reason` | string | no | Optional one-line reason, ≤500 code points, trimmed and secret-scanned; stored only with a new version. |
| `slug` | string | yes |  |
| `written_by` | string | no |  |
| `expected_version` | integer (≥ 0) | no | page_get version or page_versions version_n; 0 requires absence (deleted pages keep versions: use current_version from a failed 0). Mismatch writes nothing, returns current_version. Omit: unconditional, subject to precondition policy. |
| `force` | boolean | no | Deliberate unconditional overwrite; not with expected_version. |

### page_restore

Scope: write. Effect: writes, idempotent. Pack: core.

Undelete a soft-deleted page (clears deleted_at). The inverse of page_delete; no-op if the page is missing or already live. Requires source-scoped write or internal token; static public bearer forbidden.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `written_by` | string | no |  |

### page_revert

Scope: write. Effect: writes, destructive. Pack: core.

Restore a prior body snapshot as a NEW version, retaining history. version names the target version_n from page_versions. Requires source-scoped write or internal token; static public bearer forbidden. Refused where a folder rule in that source is closed to you.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `reason` | string | no | Optional one-line reason, ≤500 code points, trimmed and secret-scanned; stored only with a new version. |
| `slug` | string | yes |  |
| `version` | integer (≥ 1) | yes |  |
| `written_by` | string | no |  |
| `expected_version` | integer (≥ 0) | no | page_get version or page_versions version_n; 0 requires absence (deleted pages keep versions: use current_version from a failed 0). Mismatch writes nothing, returns current_version. Omit: unconditional, subject to precondition policy. |
| `force` | boolean | no | Deliberate unconditional overwrite; not with expected_version. |

### link

Scope: write. Effect: writes, idempotent. Pack: core.

Assert a typed source→target link; repeating (source,target,type) updates confidence/chunk_id. Confidence defaults 1. works_at/located_at hold one value at a time: a new dated value closes the open one; an overlap, or no valid_from once dated, is refused (link_interval_conflict). Public writes require MEMRAIN_PUBLIC_WRITE=1.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `valid_from` | string | no | Optional inclusive start YYYY-MM-DD. Omission preserves the stored bound; an existing bound cannot change. |
| `valid_until` | string | no | Optional exclusive end YYYY-MM-DD. Must follow valid_from; an existing bound cannot change. |
| `source_slug` | string | yes | The source page slug. Must reference an existing page (FK constraint). |
| `target_slug` | string | yes | The target slug (soft reference; the page may or may not yet exist). Loose names like `Alice Smith` are normalised to `alice-smith`. |
| `type` | string | yes | One of: wikilink, mentions, works_at, attended, founded, advises, invested_in, knows, met, located_at, related_to, supersedes, contradicts. Pass allowAdHocType=true to accept other types. |
| `confidence` | number (0–1) | no | Default 1.0 for agent-asserted edges. Use <1.0 only for deterministic-extractor outputs whose surface form was ambiguous. |
| `source_chunk_id` | string | no |  |
| `allowAdHocType` | boolean | no |  |

### unlink

Scope: write. Effect: writes, destructive, idempotent. Pack: core.

Remove a manually created typed link. Returns removed and derived_from_text for edges still supplied by markdown/frontmatter/mentions; edit the source page with page_edit to remove those. Idempotent. Requires source-scoped write or internal token; static public bearer forbidden.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `source_slug` | string | yes |  |
| `target_slug` | string | yes |  |
| `type` | string | yes |  |

### add_fact

Scope: write. Effect: writes. Pack: core.

Record an entity claim; corrections create new facts. An identical entity/source/writer claim refreshes (inserted:false). A withdrawn claim stays withdrawn across case/whitespace (withdrawn:true,id:null). private (default) is operator-only; tenants use world to recall writes. Provenance: source_slug/source_chunk_id/written_by, else caller; public cannot set written_by. replaces supersedes a live fact. Batch ≤20 items inherits top-level defaults; all validate first. Returns saved/failed/outcomes; all-failed is a tool error, mixed is status:partial. Public: no items/replaces; writes need MEMRAIN_PUBLIC_WRITE=1.

Call shape: `{entity_slug, fact} or {entity_slug, items:[{fact}]}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `valid_from` | string | no | Date the claim became true (YYYY-MM-DD or ISO timestamp, stored as its UTC date). |
| `kind` | string (one of `event`, `preference`, `commitment`, `belief`, `fact`) | no |  |
| `notability` | string (one of `high`, `medium`, `low`) | no |  |
| `claim_metric` | string | no | Metric name; normalized to lower-case snake_case. |
| `claim_value` | number | no | Finite numeric value; put the unit in claim_unit. |
| `claim_unit` | string | no |  |
| `claim_period` | string | no |  |
| `entity_slug` | string | no | Entity (e.g. people/alice); required unless every batch item names one. A bare name resolves uniquely within your write source (entity_resolved_from), else stays unchanged with entity_unresolved and ≤5 candidates. Qualified slugs need not exist. |
| `fact` | string | no | Short claim, one sentence. Required unless `items` is given. |
| `confidence` | number (0–1) | no |  |
| `source_slug` | string | no | Page the fact was extracted from. |
| `source_chunk_id` | string | no |  |
| `written_by` | string | no |  |
| `visibility` | string (one of `private`, `world`) | no | Who may read it back: private (default) is operator-only; world also tenant-scoped and public callers. Public ingress always writes private. |
| `request_id` | string | no | Optional retry id (1-128 chars), retained 7 days. Same id+args replays the first result (replayed:true) without writing; changed args refused. |
| `facet` | string | no | Save a profile fact about yourself: size.<item>, brand, diet, allergy, style, constraint, schedule, household, instruction or other. Sets claim_metric; entity_slug defaults to your profile. |
| `replaces` | integer (≥ 1) | no | Id of a live fact in your own source that this fact replaces. Not combinable with `items` (put it on the item instead). |
| `items` | array | no | Batch 1..20 {fact,entity_slug?,confidence?,visibility?,replaces?}, instead of fact. Items override top-level valid_from/kind/notability/claim_metric/value/unit/period defaults. |

### add_timeline_event

Scope: write. Effect: writes. Pack: core.

Append a timeline event to an existing page. Returns the stored row (the original on a duplicate), read-redacted. Correct a mistake with a new event describing the correction; the original remains. Idempotent on (slug, occurred_at, source_chunk_id) when source_chunk_id is given. Refused on public ingress unless MEMRAIN_PUBLIC_WRITE=1.

Call shape: `{slug, occurred_at, event}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes | The page the event is attached to. Must reference an existing page (FK CASCADE). |
| `occurred_at` | string | yes | When the event happened (ISO-8601). Not when it was recorded. |
| `event` | string | yes |  |
| `source_chunk_id` | string | no |  |
| `request_id` | string | no | Optional retry id (1-128 chars), retained 7 days. Same id+args replays the first result (replayed:true) without writing; changed args refused. |

### loops_update

Scope: write. Effect: writes, idempotent. Pack: core.

Change a loop from loops_list in your write source. done/dropped closes it. reopen puts back a loop the reply judge closed (closed_by not_reply_needed) or the owner closed (owner_not_needed, owner_done), or postponed, and keeps the judge off it until a newer message. later hides an open loop from the digest until the start of day until; keep leaves it on the list. mute_* stops new loops for that sender/thread and closes its open reply-owed loops (closed); unmute_* re-judges those from stored replies: reopened, answered, stayed_muted, unverifiable. dry_run previews. Unknown or closed id: not_found.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | integer (≥ 1) | yes |  |
| `action` | string (one of `done`, `dropped`, `later`, `keep`, `reopen`, `mute_sender`, `mute_thread`, `unmute_sender`, `unmute_thread`) | yes |  |
| `until` | string | no | later: YYYY-MM-DD, at most a year ahead. |
| `dry_run` | boolean | no |  |

### add_tag

Scope: write. Effect: writes, idempotent. Pack: core.

Add a tag to a page (normalized: trim + lowercase). Idempotent. The page must exist. WRITE — refused on public ingress unless the operator sets MEMRAIN_PUBLIC_WRITE=1.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `tag` | string | yes |  |

### remove_tag

Scope: write. Effect: writes, destructive, idempotent. Pack: core.

Remove a tag from a page. Idempotent (removing an absent tag is a no-op). Requires source-scoped write or internal token; static public bearer forbidden.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `tag` | string | yes |  |

### forget_fact

Scope: write. Effect: writes, destructive, idempotent. Pack: core.

Durably withdraw by id within entity/source/visibility, retiring identical live copies (withdrawn_duplicates). Re-add/extraction/import cannot revive it; no undo, audit kept. Repeats no-op; unknown id: found:false. Optional reason. Returns ≤5 similar_active rewordings to confirm separately. Needs owning-source write; static public forbidden.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | integer (≥ 1) | no | Fact id to forget (entity_facts.id); id or fact_id is required. |
| `fact_id` | integer (≥ 1) | no | Alias of id: the fact_id other tools return. |
| `reason` | string | no | Optional audit note stored on the forgotten row. |

### correct

Scope: write. Effect: writes, destructive, idempotent. Pack: core.

Only when the user states a standing rule (rule, their words): saves rules/me/<name> and replaces (corrected_fact) or withdraws fact_id in one call. The brain owner's rule is active at once; anyone else's stays proposed, fact unchanged, until the owner approves (next says so). A fact fix with no rule: add_fact with replaces. {rule_id} reads a rule; the owner passes decision approve/reject/retire. dry_run previews. No LLM.

Call shape: `{rule, fact_id?, corrected_fact?, entity?} or {rule_id, decision?}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `rule` | string | no | The standing rule in the user's words, at most 300 characters. |
| `fact_id` | integer (≥ 1) | no | The wrong fact (entity_facts id). |
| `corrected_fact` | string | no | The right fact; omit to withdraw fact_id. |
| `entity` | string | no | The page the fact is about; defaults to the fact's own. |
| `rule_id` | string | no | rules/me/<name>: read that rule, or decide it. |
| `decision` | string (one of `approve`, `reject`, `retire`) | no | With rule_id, owner only. |
| `dry_run` | boolean | no | Preview the rule and the fact change; writes nothing. |

### learned

Scope: write. Effect: writes, destructive. Pack: review.

Brain owner only: what the background runs learned since `since` (default the last 24 h): facts extractors saved, conflicting claims, proposed takes, pages the enrichment pass filled, possible duplicate people. Each item has a stable id; questions first. keep marks items (a take is accepted); undo goes through the owning path: fact withdrawn, take rejected, page reverted (refused if edited since), newer conflicting fact withdrawn, duplicate pair recorded as different. dry_run previews undo. No LLM.

Call shape: `{} or {action: keep|undo, ids: [..]}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `action` | string (one of `list`, `keep`, `undo`) | no | list (default), keep or undo. |
| `ids` | integer[] | no | Item ids from list, at most 100 (keep/undo). |
| `since` | string | no | ISO date or timestamp, within 30 days; default 24 hours ago. |
| `limit` | integer (1–100) | no | Most items listed (default 15). |
| `kinds` | string[] | no | Only these kinds. |
| `reason` | string | no | Why it was wrong; recorded on the undo. |
| `dry_run` | boolean | no | With undo: what each undo would do; changes nothing. |

### propose_jobs

Scope: write. Effect: writes. Pack: review.

Brain owner only: up to three jobs your agent could take on, from open loops already in the brain (no LLM): things waiting on the owner, replies owed, replies to chase. Each has a rank, count, page slugs, a sentence (counts only), an estimate with its arithmetic (an assumption; never add across jobs), the skill that does it and an offer id. Offer one job at a time and ask before acting; accept or decline records the user's answer (accept needs the offer id and refuses a job that changed since). Declined jobs are not offered again.

Call shape: `{} or {action: accept|decline, signal, offer}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `action` | string (one of `list`, `accept`, `decline`) | no | list (default), accept or decline. |
| `signal` | string (one of `waiting_on_you`, `owe_reply`, `chase_replies`) | no | The job's signal (accept/decline). |
| `offer` | string | no | The job's offer id from list (accept). |
| `days` | integer (1–90) | no | How many days back to look (default 7). |

### first_session

Scope: write. Effect: writes. Pack: review.

Brain owner only: whether the first-session suggestion is armed (it rides context_pack session_start for the first 3 sessions of a brain younger than 14 days), and why not; action off stops it for good and reads the stored state back (say stopped only when verified is true).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `action` | string (one of `status`, `off`) | no | status (default) or off. |

### policy_reserve

Scope: write. Effect: writes. Pack: agent.

Before a spend: check the policy and its day/week/month budgets and hold the amount for 24 h in one locked step, so two agents never both take the last of a budget. Returns the policy answer, the budgets left and the hold; deny holds nothing; a spent budget turns the answer into ask, or refuses when the owner enforces it. Settle with log_action {action_id, status: done, spent}. Reuse request_id only to replay.

Call shape: `{verb: "spend", amount: 40, currency: "USD", summary: "...", request_id: "<uuid>"}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `verb` | string (one of `send`, `publish`, `spend`, `delete`, `sign_up`, `call`, `book`, `cancel`, `submit`, `renew`, `other`) | no | The outside action. |
| `amount` | number (≥ 0) | no | The amount to hold. |
| `currency` | string | no | Three-letter code, e.g. USD. |
| `summary` | string | no | What you are about to do, at most 200 characters. |
| `merchant` | string | no | Merchant or service. |
| `to` | string (one of `self`, `household`, `known`, `new`) | no | Who it reaches. |
| `harness` | string | no | The agent or harness that will act. |
| `request_id` | string | no | A UUID; reuse it only to replay the same call. |

### log_action

Scope: write. Effect: writes, destructive. Pack: agent.

Record an outside action you took for the user, or settle a policy_reserve hold (action_id). An amount needs evidence (a page slug you can read) or estimated: true; saved goes with saved_period, never annualized. minutes_saved is an estimate until the owner confirms it. Reuse request_id only to replay.

Call shape: `{verb: "cancel", summary: "...", saved: 12, currency: "USD", saved_period: "monthly", evidence: ["inbox/x"]}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `verb` | string (one of `send`, `publish`, `spend`, `delete`, `sign_up`, `call`, `book`, `cancel`, `submit`, `renew`, `other`) | no | The outside action. |
| `summary` | string | no | What was done, at most 200 characters (required when new). |
| `status` | string (one of `proposed`, `done`, `failed`, `cancelled`) | no | Default done. |
| `counterparty` | string | no | Merchant, service or person. |
| `harness` | string | no | The agent or harness that acted. |
| `currency` | string | no | Three-letter code for spent/saved. |
| `spent` | number (≥ 0) | no | Money spent. |
| `saved` | number (≥ 0) | no | Money saved, with saved_period. |
| `saved_period` | string (one of `once`, `monthly`, `yearly`) | no | Period of saved. |
| `estimated` | boolean | no | The amount is an estimate. |
| `minutes_saved` | integer (0–100000) | no | Minutes saved. |
| `evidence` | string[] | no | Page slugs backing the amount, at most 10. |
| `action_id` | string | no | The hold or proposed action to settle. |
| `request_id` | string | no | A UUID; reuse it only to replay. |

### skills_manage

Scope: write. Effect: writes, destructive. Pack: agent.

Skills you write for recurring work, kept in the brain: draft (SKILL.md text with frontmatter) -> check (pack lint: tools and commands exist; no shadowing a shipped skill or trigger; no secrets; no text steering the agent past its user; private names listed). Show the user the report: the owner puts a checked, unchanged version live on the brain host with memrain skills enable; you cannot. Then it is served by list_skills/get_skill, labelled agent-written. rollback (to a version that was live before), retire, diff, list. Yours or the owner's only. No LLM.

Call shape: `{action: draft|check|rollback|retire|diff|list, name, body?, version?}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `action` | string (one of `list`, `draft`, `check`, `rollback`, `retire`, `diff`) | no | What to do. |
| `name` | string | no | Skill name: 2-63 of a-z, 0-9, -. |
| `body` | string | no | Full SKILL.md text (draft), at most 16 KB once checked. |
| `version` | integer (≥ 1) | no | Version to check or diff against (default the latest). |

### set_take_status

Scope: write. Effect: writes, idempotent. Pack: takes.

Set a synthesized take's review status: mark it 'accepted' or 'rejected' by take_key. Advisory only — never mutates notes, only the take's own review flag. Tenant-scoped: a take_key that isn't yours is a no-op. Internal-only.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `take_key` | string | yes | The take's take_key (from list_takes). |
| `status` | string (one of `accepted`, `rejected`) | yes | New review status. |

### takes_add

Scope: write. Effect: writes. Pack: takes.

Append a canonical takes-fence row; retain other rows/history. Requires owned page, current version and permitted holder; records authenticated actor. dry_run previews; optional plan_hash pins it. Static public forbidden.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes | Owning live page slug. |
| `expected_version` | integer (≥ 1) | yes | Required current page version. |
| `dry_run` | boolean | no | Preview the bounded row diff without writes or model calls. |
| `plan_hash` | string | no | Optional SHA-256 from the matching preview. |
| `reason` | string | no | Optional version reason, up to 500 Unicode code points. |
| `wait_for_index` | boolean | no | Wait for the search mirror after applying. |
| `claim` | string | yes | Single-line claim, up to 4000 Unicode code points. |
| `kind` | string (one of `fact`, `take`, `bet`, `hunch`, `prediction`, `judgment`) | yes |  |
| `weight` | number (0–1) | no |  |
| `since` | string | no | Start date, YYYY-MM-DD. |
| `until` | string | no | End date, YYYY-MM-DD; requires since. |
| `source` | string | no | Single-line citation, up to 4000 Unicode code points. |
| `holder` | string | yes | world, brain, people/<slug> or companies/<slug>; constrained by the credential. |

### takes_update

Scope: write. Effect: writes, destructive. Pack: takes.

Patch a canonical takes row at the required page version; retain unrelated bytes/rows and holder. Changed claims clear old resolution. dry_run previews; plan_hash pins it. Static public forbidden.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes | Owning live page slug. |
| `expected_version` | integer (≥ 1) | yes | Required current page version. |
| `dry_run` | boolean | no | Preview the bounded row diff without writes or model calls. |
| `plan_hash` | string | no | Optional SHA-256 from the matching preview. |
| `reason` | string | no | Optional version reason, up to 500 Unicode code points. |
| `wait_for_index` | boolean | no | Wait for the search mirror after applying. |
| `row_num` | integer (1–2147483647) | yes |  |
| `claim` | string | no | Single-line claim, up to 4000 Unicode code points. |
| `kind` | string (one of `fact`, `take`, `bet`, `hunch`, `prediction`, `judgment`) | no |  |
| `weight` | number (0–1) | no |  |
| `since` | string | no | Start date, YYYY-MM-DD. |
| `until` | string | no | End date, YYYY-MM-DD; requires since. |
| `source` | string | no | Single-line citation, up to 4000 Unicode code points. |
| `active` | boolean | no | False retracts the row using strikethrough; true reactivates it. |

### takes_resolve

Scope: write. Effect: writes, destructive. Pack: takes.

Resolve an active take atomically in its page/ledger. Requires current version and holder permission; actor/time are server-set. dry_run previews; plan_hash pins the request, but apply's timestamp may change after_hash. Static public forbidden.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes | Owning live page slug. |
| `expected_version` | integer (≥ 1) | yes | Required current page version. |
| `dry_run` | boolean | no | Preview the bounded row diff without writes or model calls. |
| `plan_hash` | string | no | Optional SHA-256 from the matching preview. |
| `reason` | string | no | Optional version reason, up to 500 Unicode code points. |
| `wait_for_index` | boolean | no | Wait for the search mirror after applying. |
| `row_num` | integer (1–2147483647) | yes |  |
| `quality` | string (one of `correct`, `incorrect`, `partial`, `unresolvable`) | yes |  |
| `evidence` | string | no | Single-line evidence, up to 4000 Unicode code points. |
| `value` | number | no | Finite numeric result, preserved without display rounding. |
| `unit` | string | no |  |

### extract_facts

Scope: write. Effect: writes. Pack: core.

Extract events, preferences, commitments and beliefs from text OR a source_ref page in your grant. Preview by default; persist:true needs write scope and stores rows in your source. entity_hints steer; session_id and visibility stamp stored facts. Input is sanitized and DATA-fenced. Paid, budget-guarded Bedrock; enabled:false unless MEMRAIN_FACTS_EXTRACTION=1. Internal-only.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `text` | string | no | Raw conversation/transcript text to extract from. Provide this OR `source_ref`. |
| `source_ref` | string | no | A page slug whose markdown_body is extracted (tenant-scoped). Provide this OR `text`. |
| `persist` | boolean | no | Write the extracted facts to the ledger (default false = preview only). Requires a write grant. |
| `entity_hints` | string | no | Comma/space-separated canonical entity slugs to steer the extractor. |
| `session_id` | string | no | Capture-session id stamped on persisted facts. |
| `visibility` | string (one of `private`, `world`) | no | Default visibility for persisted facts (default private). |

### think

Scope: write. Effect: writes. Pack: core.

Multi-hop cited synthesis from pages, takes, graph and trajectories, with conflicts/gaps. Paid, budget-guarded Sonnet; off unless MEMRAIN_THINK=1 (ran:false). save writes synthesis/<slug> + evidence; take queues its anchor-pinned headline; both operator-only, else ignored. rounds 1..3 feeds gaps into scoped retrieval. synthesis_status: ok/empty_answer/not_json/output_truncated/no_llm/search_failed/model_unusable/llm_error. A failed composition keeps synthesis:null and adds a cited extractive fallback (no model call, never saved).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `question` | string | yes | The question to think about. |
| `anchor` | string | no | Pull the entity subgraph + trajectory around this slug (required for take:true). |
| `rounds` | integer (1–3) | no | Gather/synthesize rounds; each extra round is a fresh paid call under the run budget. Default 1. |
| `save` | boolean | no | Persist the synthesis as a page + evidence rows. Operator-only; ignored otherwise. |
| `take` | boolean | no | Queue the answer's headline claim as a synth_take on `anchor`. Operator-only; ignored otherwise. |
| `model` | string | no | Model id override for the synthesis call. |
| `since` | string | no | Only gather pages whose content date is >= this ISO date. |
| `until` | string | no | Only gather pages whose content date is <= this ISO date. |
| `with_calibration` | boolean | no | Inject the calibration anti-bias block (opt-in). |
| `k` | integer (1–50) | no | Page hits to gather (default 12). |
| `max_takes` | integer (1–100) | no | Take rows to gather (default 20). |
| `reference_date` | string | no | The day to treat as today when reading relative dates in the question (YYYY-MM-DD, not in the future). Default: today in the brain's time zone. |

### put_raw_data

Scope: write. Effect: writes, destructive, idempotent. Pack: ops.

Upsert a page payload keyed by (slug,source), REPLACING the prior payload, not keeping history; max 1 MB. source is a data-provider/importer label, not tenant ownership. Requires a live page (else not_found) in the caller’s write source. Write; public forbidden.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes | The owning page slug; must be a live page. |
| `source` | string | yes | Data-source label, e.g. an importer name. |
| `data` | object | yes | The raw payload (plain JSON object, <= 1 MB serialized). |

### log_ingest

Scope: write. Effect: writes. Pack: ops.

Append one ingestion-event row to the audit log (importer/webhook runs, absorb outcomes). Stamped with the caller's write source. WRITE.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `source_type` | string | yes | Event family, e.g. 'facts:absorb' or an importer name. |
| `source_ref` | string | yes | What was ingested (path, URL, slug). |
| `pages_updated` | array | no | Slugs touched by the run (array of strings). |
| `summary` | string | no | One-line human outcome summary. |

### retry_job

Scope: write. Effect: writes. Pack: ops. Operator only.

Re-queue a failed or cancelled job for another attempt (status -> pending, next_attempt_at = now). Returns the refreshed row, or found:false when the id is unknown or the job is not in a retryable state. Operator-only. WRITE — refused on public ingress.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | string | yes | Job id (see jobs_list). |

### ontology_propose

Scope: write. Effect: writes. Pack: ontology.

Record a dimensional observation about an entity (entity has dimension=value, e.g. role=advisor). Sourced, confidence-weighted, and bi-temporal: a novel dimension lands quarantined, a same-value re-observation corroborates, a different value supersedes forward (or closes a backdated interval). WRITE — refused on public ingress.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `entity` | string | yes | Entity slug the claim is about (e.g. people/alice). |
| `dimension` | string | yes | Axis name (e.g. role, employer, location). |
| `value` | string | yes | The value on that axis. |
| `source` | string | no | Provenance page slug (source_slug); omit for a manual claim. |
| `confidence` | number (0–1) | no | Default 0.7. |
| `valid_from` | string | no | Start of validity, YYYY-MM-DD. Default today; null = -infinity. |
| `visibility` | string (one of `private`, `world`) | no | Row visibility (default private). |

### chronicle_backfill

Scope: write. Effect: writes. Pack: chronicle. Operator only.

Enqueue one paid chronicle-extract job per eligible scoped conversation page, excluding diary/events. Returns pages_enqueued and per-page MEMRAIN_CHRONICLE_WRITE_BUDGET_USD for worst-case spend. dry_run:true counts only. Operator-only write; public forbidden.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `dry_run` | boolean | no | Count eligible pages without enqueuing (default false). |
| `limit` | integer (1–500) | no | Max pages to sweep (default 100). |

## Admin tools

### purge_deleted_pages

Scope: admin. Effect: writes, destructive. Pack: ops.

HARD-delete pages soft-deleted over older_than_hours ago (default 720) with versions, aliases, links, raw_data, tags, redirects, facts on them, synthesis output and secret originals only they held. Returns slugs, count, ttl_hours, per-table counts. Admin scope in the owning source or internal token; never the public bearer.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `older_than_hours` | number (≥ 0) | no | Age cutoff in hours. Pages soft-deleted longer ago than this are reaped. Default 720 (30 days). |
| `slugs` | string[] | no | Only these slugs, and only those soft-deleted past the cutoff; their text is tombstoned so no later write brings it back (memrain unpurge clears it). Omit to reap every expired page. |
| `dry_run` | boolean | no | Reap nothing; return `planned` (the slugs a real run would reap now) and its `plan_hash`. |
| `expected_plan_hash` | string | no | The `plan_hash` of an earlier dry run. The purge is refused unless the plan still hashes the same, so exactly the reviewed pages go. |

### quarantine_list

Scope: admin. Effect: writes. Pack: ops. Operator only.

Operator-only, read-only quarantined IDs/sources/paths/fixed reason codes. No titles, bodies or free-form details. Default 20.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `limit` | integer (1–100) | no |  |
| `source_ids` | string[] | no | Narrow to exact sources; [] reads nothing. |

### reveal_secret

Scope: admin. Effect: writes. Pack: not listed. Operator only.

Admin panel only, audited: kept original of a page's redaction marker.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `fingerprint` | string | yes |  |

### extraction_review

Scope: admin. Effect: writes. Pack: ops. Operator only.

Operator-only metadata candidates: missing same-source entity pages and similar facts from at most 200 recent eligible rows; scanned/scan_truncated report bounds. No queues, merges, deletes or models.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `limit` | integer (1–100) | no |  |
| `source_ids` | string[] | no | Narrow to exact sources; [] reads nothing. |

## Agent tools

### submit_agent

Scope: agent. Effect: writes. Pack: ops.

Queue a read-only research agent under your own grant: it reads only your sources with your client's read tools, spends your daily budget, and stops if your grant changes. Returns a job_id; poll get_agent_job. Needs the 'agent' scope, a client daily budget and a free concurrency slot. Writes nothing.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `task` | string | yes | What the agent should find out, in plain language (at most 8 KB). |
| `max_usd` | number | no | Spend ceiling for this job in USD; clamped to the brain's per-job ceiling. |

### get_agent_job

Scope: agent. Effect: read-only. Pack: ops.

Status and answer of an agent job you submitted with submit_agent: status, stop_reason, final_text, cost_usd, turns and an error when it failed. A job that is not yours reads as not found.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `job_id` | string | yes |  |

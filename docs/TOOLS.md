# MCP tools

<!-- Generated from deploy/memrain/src/mcp/operations.ts.
     Do not edit by hand: run `bun scripts/gen-catalogs.ts` in deploy/memrain. -->

Memrain serves 125 tools over MCP. This page lists each one with the
parameters it accepts — the same definitions clients receive from `tools/list`.
A client only sees the tools its credential may call, so a token may list
fewer. From a shell, `memrain call <tool> --args '<json>'` runs any of them
locally. Errors are described in [ERRORS.md](ERRORS.md).

- **Scope** is what the credential needs.
- **Effect** is `read-only`, `writes`, or `writes, destructive` when the tool
  can overwrite or delete; `idempotent` means repeating the same call changes
  nothing more.
- **Operator only** tools expose brain-wide state and are refused to tenant
  credentials. The brain owner's own app, with the `admin` scope and no folder
  rules on, may read `stats`, `advisor`, `daemons_status`, `get_status_snapshot`, `run_doctor`.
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
| `takes` | Takes (opinions with reasoning), their status, scorecards and calibration. | `takes_add`, `takes_update`, `takes_supersede`, `takes_resolve`, `takes_search`, `list_takes`, `set_take_status`, `takes_scorecard`, `takes_calibration`, `get_calibration_profile` |
| `graph` | Link graph traversal, orphans, wanted pages, experts, contradictions, trajectories and anomalies. | `graph_neighbors`, `graph_query`, `traverse_graph`, `relational_recall`, `list_link_sources`, `find_orphans`, `wanted_pages`, `find_experts`, `find_contradictions`, `find_trajectory`, `find_anomalies`, `get_recent_salience` |
| `chronicle` | Dated events: day views, since a date, on this day, last seen, and backfill. | `chronicle_day`, `chronicle_since`, `chronicle_on_this_day`, `chronicle_last_seen`, `volunteer_chronicle`, `chronicle_backfill` |
| `ontology` | Dated traits of people and companies: role, employer, location, what was true when, and where sources disagree; and the kinds of pages. | `ontology_get`, `ontology_propose`, `ontology_dimensions`, `ontology_conflicts`, `page_kinds`, `page_kind_explain`, `page_kinds_change` |
| `ops` | Many pages in one call, brain health, jobs, ingest logs, raw data, source status and maintenance. | `stats`, `advisor`, `list_concepts`, `jobs_submit`, `jobs_cancel`, `jobs_list`, `jobs_get`, `jobs_logs`, `retry_job`, `get_job_progress`, `daemons_status`, `get_status_snapshot`, `run_doctor`, `quarantine_list`, `extraction_review`, `purge_deleted_pages`, `page_put_many`, `index`, `log_ingest`, `get_ingest_log`, `put_raw_data`, `get_raw_data`, `submit_agent`, `get_agent_job`, `source_health`, `sources_status` |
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
| [`page_put`](#page_put) | write | writes, idempotent | no | core |
| [`page_put_many`](#page_put_many) | write | writes | no | ops |
| [`page_append`](#page_append) | write | writes | no | core |
| [`page_edit`](#page_edit) | write | writes | no | core |
| [`page_rename`](#page_rename) | write | writes, destructive | no | core |
| [`page_delete`](#page_delete) | write | writes, destructive, idempotent | no | core |
| [`page_restore`](#page_restore) | write | writes, idempotent | no | core |
| [`page_revert`](#page_revert) | write | writes, destructive | no | core |
| [`page_get`](#page_get) | read | read-only | no | core |
| [`fetch`](#fetch) | read | read-only | no | core |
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
| [`correct`](#correct) | write | writes, idempotent | no | core |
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
| [`takes_update`](#takes_update) | write | writes | no | takes |
| [`takes_supersede`](#takes_supersede) | write | writes | no | takes |
| [`takes_resolve`](#takes_resolve) | write | writes | no | takes |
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
| [`page_kinds`](#page_kinds) | read | read-only | no | ontology |
| [`page_kind_explain`](#page_kind_explain) | read | read-only | no | ontology |
| [`page_kinds_change`](#page_kinds_change) | admin | writes, destructive | no | ontology |
| [`volunteer_chronicle`](#volunteer_chronicle) | read | read-only | no | chronicle |
| [`chronicle_backfill`](#chronicle_backfill) | write | writes | yes | chronicle |

## Read tools

### search_exact

Scope: read. Effect: read-only. Pack: core.

Find pages that contain an exact phrase: a name, number, code or quote that search by meaning may miss. One snippet per page. complete:false means the limit or a 2-second timeout was reached.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `phrase` | string | yes | 1 to 500 characters, taken literally. |
| `case_sensitive` | boolean | no |  |
| `slug_prefix` | string | no |  |
| `type` | string | no |  |
| `limit` | integer (1–200) | no | Most pages returned (default 100). |

### search

Scope: read. Effect: read-only. Pack: core.

Find pages by meaning and words. Use it first for a question about the user's people, projects, mail or past work. Each hit has the passages that match ([…] marks text left out) and its date. Hits are not exhaustive: raise k or use offset for a whole set. If `more` is there, call again with more.next.arguments. missing_from_results: query words no hit holds. source_url opens the original.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `source_ids` | string[] | no | Exact source ids, at most 100. Omit: all you may read; [] reads nothing. |
| `types` | string[] | no | Page types, lower case, at most 20. |
| `kind` | string (one of `meeting`, `other`) | no | meeting: every meeting, whatever recorded it; other: the rest. |
| `slug_prefix` | string | no | Pages under this address, e.g. projects/x/. |
| `q` | string | yes | The question in plain words. -word or -"a phrase" drops hits with it. |
| `k` | integer (1–100) | no | Hits to return (default 20). |
| `min_trust` | string (one of `owner`, `member`, `agent`, `external`) | no | Lowest writer kept: owner > member > agent > external. |
| `token_budget` | integer (1–200000) | no | Most text to return, in tokens; whole hits only. |
| `lang` | string | no | Code in this language, e.g. typescript. |
| `symbol_kind` | string | no | Code symbols of this kind, e.g. function. |
| `since` | string | no | Dated on or after: ISO date, or 7d/2w/6m/1y back. |
| `until` | string | no | Dated on or before; same forms. |
| `near_symbol` | string | no | Code: start near this qualified symbol. |
| `walk_depth` | integer (0–2) | no | Code: steps along the call graph (default 0). |
| `explain` | boolean | no | Show why each hit ranks where it does. |
| `offset` | integer (0–1000) | no | Skip the first N hits. |
| `cursor` | string | no | From `more.next`: the hits that did not fit. |
| `mode` | string (one of `conservative`, `balanced`, `tokenmax`) | no | Owner only; ignored for others. |

### backlinks

Scope: read. Effect: read-only. Pack: core.

Pages that link to a page (type wikilink, the default), or documents that mention a tag or a date.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Page name or slug, tag, or date. |
| `type` | string (one of `wikilink`, `tag`, `date`) | no |  |
| `limit` | integer (1–1000) | no |  |

### stats

Scope: read. Effect: read-only. Pack: ops. Operator only, and the brain owner's own app with the `admin` scope.

How much is indexed: documents, pieces of text, embeddings.

No parameters.

### source_health

Scope: read. Effect: read-only. Pack: ops.

How much of each source is indexed and how far it is behind. Only the owner sees text that belongs to no source, and the total for the whole brain.

No parameters.

### page_get

Scope: read. Effect: read-only. Pack: core.

Read one page in full, or a part of it. Use it after search, before you quote or change a page. Keep `version`: writes ask for it as expected_version. source_url opens the original.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | no | One page; or give slugs. |
| `slugs` | string[] | no | Several pages, or a folder as projects/x/*, in one answer; `more` reads on. |
| `source_id` | string | no | Source from the search hit, when a slug exists in several. |
| `version` | integer (1–2147483647) | no | Read this older version instead (own pages only). |
| `offset` | integer (0–9007199254740991) | no | Byte to start at: next_offset from the last part. |
| `max_bytes` | integer (4–262144) | no | Size of one part in bytes. Returns body_window. |
| `lines` | string | no | Lines "N-M" or "N-". |
| `grep` | string | no | Only lines with this text; "a\|b" matches either. |
| `context` | integer (0–5) | no | Lines around each grep match. |
| `section` | string | no | Only the text under this heading. |
| `known_as_of` | string | no | ISO time: the page as it was then. |
| `fuzzy` | boolean | no | Accept a near-miss slug. |
| `include_deleted` | boolean | no | Also deleted pages. |
| `include_quarantined` | boolean | no | Admin only. |

### fetch

Scope: read. Effect: read-only. Pack: core.

For apps that read with a search and fetch pair, such as ChatGPT: the text of one search hit as {id, title, text, url, metadata}. metadata.next_id reads a long page on. Other apps: page_get.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | string | yes | The hit's slug. |

### page_list

Scope: read. Effect: read-only. Pack: core.

List pages by type, date, tag or folder, newest first. Use it for "all my…" and "latest…"; use search for a topic. next_cursor continues.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `source_ids` | string[] | no | Exact source ids, at most 100. Omit: all you may read; [] reads nothing. |
| `type` | string | no |  |
| `kind` | string (one of `meeting`, `other`) | no | meeting: every meeting, newest first; other: the rest. |
| `group` | string (one of `files`, `emails`, `calendar`, `chats`, `notes`) | no | All files, emails, calendar entries, chats or notes. |
| `recorded_by` | string (one of `voicenotes`, `teams_transcripts`, `fireflies`, `hand`) | no | Meetings this service recorded; hand: written by a person. |
| `since` | string | no | ISO time of the last change. |
| `tag` | string | no |  |
| `sort` | string (one of `updated_desc`, `updated_asc`, `created_desc`, `slug`) | no |  |
| `include_deleted` | boolean | no | Also deleted pages. |
| `include_body` | boolean | no | Default true; false is much shorter. |
| `slug_prefix` | string | no | Pages under this address, e.g. projects/x/. |
| `name` | string | no | Part of the title or address, or a pattern: people/*berg. |
| `where` | object | no | By page fields: {status: "active"}; a list matches any. |
| `cursor` | string | no | next_cursor, with the same filters. |
| `limit` | integer (1–100) | no | Default 50. |

### page_versions

Scope: read. Effect: read-only. Pack: core.

History of a page, newest first.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `limit` | integer (1–200) | no |  |
| `include_body` | boolean | no | With the text of each version (own pages only). |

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

List facts, most certain first. Give entity_slug for one person or project; omit it to look across all.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `entity_slug` | string | no |  |
| `query` | string | no | Rank by closeness to this text. |
| `since` | string | no | Saved on or after (ISO). |
| `source_slug` | string | no |  |
| `order` | string (one of `confidence`, `recency`) | no |  |
| `session` | string | no |  |
| `grep` | string | no | Only facts with this text. |
| `visibility` | string (one of `private`, `world`) | no |  |
| `include_forgotten` | boolean | no | Also withdrawn facts. |
| `include_ended` | boolean | no | Also values that have ended. |
| `known_as_of` | string | no | ISO time: what was known then. |
| `limit` | integer (1–1000) | no |  |

### fact_supersessions

Scope: read. Effect: read-only. Pack: core.

Facts that were replaced, newest first, each with the id of its replacement.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `entity_slug` | string | no |  |
| `since` | string | no | Replaced on or after (ISO). |
| `limit` | integer (1–1000) | no |  |

### entity_timeline

Scope: read. Effect: read-only. Pack: core.

Dated events on a page, newest first.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `since` | string | no | ISO date. |
| `until` | string | no | ISO date. |
| `limit` | integer (1–1000) | no |  |

### entity_recall

Scope: read. Effect: read-only. Pack: core.

Everything known about one person, company or project in one call: page, top facts, latest events. Use it for "what do I know about X?". page:null: no page yet, or it did not fit (see budget). contested_with lists facts that disagree.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `query` | string | no | Put facts on this subject first. |
| `fact_limit` | integer (1–200) | no |  |
| `timeline_limit` | integer (1–200) | no |  |
| `redact_body` | boolean | no | Leave out the page text. |
| `token_budget` | integer (≥ 1) | no | Most text to return, in tokens; budget says what was left out. |
| `include_pending` | boolean | no | Count facts not yet summed up. |

### jobs_submit

Scope: read. Effect: writes. Pack: ops. Operator only.

Queue a background job; `kind` is one the server knows. The same idempotency_key returns the job already there. parent_job_id ties it to a parent, which is told when it ends.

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

Cancel a waiting or running job, and by default every waiting job under it. A running one stops at its next check-in.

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

Scope: read. Effect: read-only. Pack: ops. Operator only, and the brain owner's own app with the `admin` scope.

Daemons: schedule, pauses, last run, failure streak, next window, scheduler leader. Owner only.

No parameters.

### loops_list

Scope: read. Effect: read-only. Pack: core.

To-dos found in mail, chats, meetings, calendar and documents: replies owed or awaited, promises, unanswered invites. Use it for "what do I owe?" and "who owes me?". Summaries quote other people's text. stale:true: not synced for 24 hours.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | string (one of `open`, `done`, `dropped`, `stale`, `all`) | no | Default open. |
| `type` | string (one of `unanswered_inbound`, `unanswered_outbound`, `commitment_owed_by_me`, `commitment_owed_to_me`, `rsvp_owed`, `decision_pending`) | no |  |
| `person` | string | no | Only with this person: page, name or e-mail. |
| `id` | integer (≥ 1) | no | One to-do, whatever its status. |
| `limit` | integer (1–200) | no |  |

### get_chunks

Scope: read. Effect: read-only. Pack: core.

The indexed pieces of a page or document, in order. To read a page use page_get. truncated:true: raise from_index by the number returned.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | no | Page, or give source_path. |
| `source_path` | string | no |  |
| `from_index` | integer (0–9007199254740991) | no | First piece to return. |
| `limit` | integer (1–200) | no | Default 200. |

### resolve_slugs

Scope: read. Effect: read-only. Pack: core.

Find the page address for a name, e-mail or phone number. Several close matches: ask the user which one.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `query` | string | yes |  |
| `exact` | boolean | no | Only the exact slug, title, alias, e-mail or phone. |
| `limit` | integer (1–100) | no |  |

### get_tags

Scope: read. Effect: read-only. Pack: core.

List a page's tags.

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

Links to and from a page, by type and direction.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | string (one of `all`, `active`, `expired`, `future`) | no | By dates on the link (default all). |
| `as_of` | string | no | With status: YYYY-MM-DD (default today). |
| `slug` | string | yes |  |
| `limit` | integer (1–1000) | no | Per direction (default 1000). |

### list_link_sources

Scope: read. Effect: read-only. Pack: graph.

The link-type catalogue with live per-type edge counts. Every KNOWN_LINK_TYPES entry is returned (count 0 when unused), plus any ad-hoc type present in the graph (known:false). Ordered by count DESC then type ASC. Returns [{type, count, known}].

No parameters.

### find_orphans

Scope: read. Effect: read-only. Pack: graph.

Pages no other page links to, newest first (default 50): new or forgotten ones worth connecting.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `type` | string | no | Restrict to a single page type (e.g. person). |
| `limit` | integer (1–1000) | no |  |
| `strict` | boolean | no | Only pages with no live page linked in either direction (the count the advisor reports). |
| `dead_links` | boolean | no | Return the links that point to a page that no longer exists instead: [{source_slug, target_slug, type}]. |

### wanted_pages

Scope: read. Effect: read-only. Pack: graph.

Pages that are linked to but do not exist yet, most wanted first (default 50), each with up to 3 pages that name it.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `limit` | integer (1–200) | no |  |

### find_experts

Scope: read. Effect: read-only. Pack: graph.

Who knows about a topic: people and companies, by how much you have on them and how recent the contact is. Without topic: the best connected pages.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `topic` | string | no | Topic query; omitted returns graph hubs. |
| `type` | string | no | Restrict to a single page type (overrides the person/company default in topic mode). |
| `explain` | boolean | no | Topic mode only: include the per-result factor breakdown (expertise, recency, salience) behind `score`. |
| `limit` | integer (1–200) | no |  |

### find_contradictions

Scope: read. Effect: read-only. Pack: graph.

Statements in this memory that disagree; costs nothing. With entity_slug: all of one person, company or project, newest first, with the facts that say so; read it before you state a disputed fact. Without: pages marked as contradicting each other, and what the last check found. mode typed: numbers that differ for the same time.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `mode` | string (one of `typed`) | no | typed: only numbers of the same unit, period and month. |
| `entity_slug` | string | no | One person, company or project: everything kept about it that disagrees. |
| `slug` | string | no | Pairs with this in either address. |
| `severity` | string (one of `low`, `medium`, `high`) | no | Only findings of the last check this serious. |
| `limit` | integer (1–200) | no |  |

### find_trajectory

Scope: read. Effect: read-only. Pack: graph.

How a person, company or project changed over time: its facts and events in one list, oldest first (default 100).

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

The pages that matter most now, by strong feelings in them and by how many pages link to them.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `type` | string | no | Filter to a single page type (exact match), e.g. person. |
| `days` | integer (≥ 1) | no | Only pages updated within the last N days. Omit for all-time. |
| `slug_prefix` | string | no | Optional slug-prefix filter, e.g. 'people' or 'projects/x'. |
| `recency_bias` | string (one of `flat`, `on`) | no | flat (default): pure salience order; on: salience x 1/(1+days_old), 'what's been salient lately'. |
| `limit` | integer (1–200) | no | Max rows (default 20). |

### find_anomalies

Scope: read. Effect: read-only. Pack: graph.

Pages that stand out: linked far more than the rest (degree_outlier), or important but not touched for staleDays (stale_salient).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `sigma` | number (≥ 0) | no | Std-devs above the mean degree to flag a hub (default 2). |
| `staleDays` | integer (≥ 1) | no | Days an updated_at must lag to count a salient page stale (default 90). |
| `salienceFloor` | number (0–1) | no | Salience floor for the stale_salient class (default 0.5). |
| `limit` | integer (1–200) | no | Max rows per anomaly kind (default 20). |

### recall

Scope: read. Effect: read-only. Pack: core.

Read one fact by its id, with its source. To look for facts use entity_facts.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | integer (≥ 1) | yes | Fact id. |

### check_claims

Scope: read. Effect: read-only. Pack: review.

Check the numbers in a draft BEFORE you state them, against pages marked claims: allowed. Per sentence: supported (with the line), conflicts (another number) or not_found: no allowed claim covers it, which does not make it false.

Call shape: `{text}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `text` | string | yes | The draft, at most 20,000 characters. |

### policy_check

Scope: read. Effect: read-only. Pack: agent.

BEFORE you send, spend, publish, delete, sign up or book something for the user, ask here whether the owner's rules allow it: allow, ask, deny or none. Ask the user first whenever requires_approval is true; with none, your app's own approvals decide. Without verb: the rules that apply to you. To hold money, call policy_reserve.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `verb` | string (one of `send`, `publish`, `spend`, `delete`, `sign_up`, `call`, `book`, `cancel`, `dispute`, `submit`, `return`, `use`, `renew`, `remind`, `other`) | no | The outside action; omit to list the rules. |
| `amount` | number (≥ 0) | no | Money involved; a rule with a limit asks without it. 0 if it costs nothing. |
| `currency` | string | no | Three-letter code for amount, e.g. USD. |
| `merchant` | string | no | Merchant or service, when a rule may name it. |
| `to` | string (one of `self`, `household`, `known`, `new`) | no | Who it reaches. |

### ledger

Scope: read. Effect: read-only. Pack: agent.

The outside actions on record. Totals for a window, minutes confirmed and estimated apart, money per currency; never add them into one figure. entries: true lists the actions, newest first; action_id or request_id reads one. After a lost response read it here instead of acting again.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `since` | string | no | <n>d (default 30d) or an ISO date. |
| `entries` | boolean | no | List the actions instead of totals. |
| `verb` | string (one of `send`, `publish`, `spend`, `delete`, `sign_up`, `call`, `book`, `cancel`, `dispute`, `submit`, `return`, `use`, `renew`, `remind`, `other`) | no | Only this verb (entries). |
| `status` | string (one of `reserved`, `proposed`, `done`, `failed`, `cancelled`, `reversed`) | no | Only this status (entries). |
| `counterparty` | string | no | Only this merchant, service or person. |
| `limit` | integer (1–200) | no | Most entries (default 50). |
| `before` | string | no | next_before of the last page, for older entries. |
| `action_id` | string | no | Read one action. |
| `request_id` | string | no | Read the action you sent with this request_id. |

### get_brain_identity

Scope: read. Effect: read-only. Pack: core.

Version and counts of this memory: pages, documents, sources.

No parameters.

### whoami

Scope: read. Effect: read-only. Pack: core.

Who you are here and what you may do: scopes, sources, daily budget, callable_tools. Use explain when a tool is refused.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `explain` | string[] | no | Up to 20 tool names: may you call each, why not, and how to fix it. |

### request_tools

Scope: read. Effect: read-only. Pack: core.

Get more tools than tools/list shows: pages, links and tags, code, opinions, link graph, events, jobs, agent rules. {} lists them by pack, one line each; {tools} adds tools by name to your list; {pack} adds a whole pack. The schemas come back at once, and you may call a tool you were shown here even if your app does not list it yet.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `pack` | string (one of `core`, `code`, `takes`, `graph`, `chronicle`, `ontology`, `ops`, `review`, `agent`) | no | A whole pack. |
| `tools` | string[] | no | Tools to add by name, at most 20. |

### query

Scope: read. Effect: read-only. Pack: core.

Like search, for broad or vague questions: also adds up to 3 matching facts, and can favour recent or important pages. Use search for a plain lookup.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `source_ids` | string[] | no | As in search. |
| `types` | string[] | no | As in search. |
| `kind` | string (one of `meeting`, `other`) | no | As in search. |
| `slug_prefix` | string | no | As in search. |
| `q` | string | yes | The question in plain words; -word excludes. |
| `k` | integer (1–100) | no | Hits to return (default 20). |
| `min_trust` | string (one of `owner`, `member`, `agent`, `external`) | no | As in search. |
| `offset` | integer (0–1000) | no | Skip the first N hits. |
| `cursor` | string | no | From `more.next`. |
| `expand` | boolean | no | Reword the question with a paid model call first. Off by default. |
| `detail` | string (one of `low`, `medium`, `high`) | no | low: one passage per page; medium (default); high: every passage. |
| `mode` | string (one of `conservative`, `balanced`, `tokenmax`) | no | Owner only; ignored for others. |
| `salience` | string (one of `off`, `on`, `strong`) | no | Favour important pages. Omit: decided from the question. |
| `recency` | string (one of `off`, `on`, `strong`) | no | Favour recent pages; strong for 'today'. Omit: decided from the question. |
| `since` | string | no | ISO date. |
| `until` | string | no | ISO date. |
| `lang` | string | no | Code only, as in search. |
| `symbol_kind` | string | no | Code only. |
| `near_symbol` | string | no | Code only. |
| `walk_depth` | integer (0–2) | no | Code only. |
| `token_budget` | integer (1–200000) | no | Most text to return, in tokens. |
| `adaptive_return` | boolean | no | Return a short set sized to the question. |
| `explain` | boolean | no | Show why each hit ranks there. |
| `window` | integer (0–2) | no | Passages to add on each side of a hit. |
| `refine` | string | no | Old form: a second query blended by weight. |
| `primary_weight` | number (≥ 0) | no | With refine (default 1). |
| `refine_weight` | number (≥ 0) | no | With refine (default 1). |

### code_callers

Scope: read. Effect: read-only. Pack: code.

BEFORE you change a function's signature or behaviour, run this: every place that calls it, with file, line and snippet. An empty answer proves nothing unless readiness.state is ready.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Bare symbol name to find callers of (e.g. `hybridSearch`). |
| `limit` | integer (1–1000) | no |  |
| `lang` | string | no | Only this source language (e.g. `typescript`). |

### code_callees

Scope: read. Effect: read-only. Pack: code.

BEFORE you rewrite or move a function, run this: what it calls, by symbol or path:line. An empty answer proves nothing unless readiness.state is ready.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `target` | string | yes | `<path>:<line>` of a symbol body (e.g. `src/x.ts:42`), or a symbol name, bare or qualified (e.g. `save` or `Repo::save`). |
| `limit` | integer (1–1000) | no |  |
| `lang` | string | no | Only this source language (e.g. `typescript`). |

### code_def

Scope: read. Effect: read-only. Pack: code.

Find where a symbol is defined: file, line and snippet. Use it instead of a text search for a name. An empty answer proves nothing unless readiness.state is ready.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Bare symbol name to locate definitions of (e.g. `hybridSearch`, `Storage`). |
| `limit` | integer (1–1000) | no |  |
| `lang` | string | no | Only this source language (e.g. `typescript`). |

### code_refs

Scope: read. Effect: read-only. Pack: code.

Where a symbol is imported, used as a type or named without a call. Run it with code_callers BEFORE you rename or delete it. An empty answer proves nothing unless readiness.state is ready.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Bare symbol name to find references to (e.g. `hybridSearch`). |
| `limit` | integer (1–1000) | no |  |
| `lang` | string | no | Only this source language (e.g. `typescript`). |

### code_blast

Scope: read. Effect: read-only. Pack: code.

BEFORE you edit a shared function, run this to see what can break: its callers, their callers, by distance. result: ok, not_found or ambiguous (see candidates). An empty answer proves nothing unless readiness.state is ready.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `symbol` | string | yes | Bare or qualified symbol name (e.g. `performSync` or `Foo::performSync`). |
| `depth` | integer (1–8) | no | Hop cap. Default 5. |
| `max_nodes` | integer (1–200) | no | Result-set cap. Default 200. |
| `exact` | boolean | no | Skip bare-name disambiguation; treat `symbol` as an exact qualified name. |
| `lang` | string | no | Walk only this source language; omitted: the start symbol's, when all its definitions share one. |

### code_flow

Scope: read. Effect: read-only. Pack: code.

Follow a function down to where it ends: database, network, file or process calls (terminal_nodes). Use it to learn what an entry point does. An empty answer proves nothing unless readiness.state is ready.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `symbol` | string | yes | Entry-point symbol name (bare or qualified). |
| `depth` | integer (1–12) | no | Hop cap. Default 8. |
| `max_nodes` | integer (1–200) | no | Result-set cap. Default 200. |
| `exact` | boolean | no | Skip bare-name disambiguation; treat `symbol` as an exact qualified name. |
| `lang` | string | no | Walk only this source language; omitted: the start symbol's, when all its definitions share one. |

### volunteer_context

Scope: read. Effect: read-only. Pack: core.

Give the last turns of the conversation; get the pages of the people and projects named in them. Use it when the talk moves to a new subject.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `window` | string | no | The last turns; 'user:' and 'assistant:' mark who spoke. |
| `prior_context` | string | no | Text you already have; its pages are left out. |
| `max_pages` | integer (1–5) | no | Default 3. |
| `min_confidence` | number (0–1) | no | Default 0.7. |
| `session_id` | string | no | For the usage log. |
| `turn` | integer (≥ 0) | no | For the usage log. |
| `stats` | boolean | no | Return usage counts instead. |
| `days` | integer (1–3650) | no | With stats (default 30). |

### context_delta

Scope: read. Effect: read-only. Pack: core.

What changed since a date: recent pages, facts and events. Use it to catch up.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `since` | string | yes | YYYY-MM-DD or ISO time. |
| `limit` | integer (1–100) | no | Per part (default 20). |
| `source_ids` | string[] | no | As in search. |

### context_pack

Scope: read. Effect: read-only. Pack: core.

Short cards (facts, events) for the people and projects in play, plus the top facts. Call it at the start of a session. An entity without a card is missing or not visible to you.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slugs` | array | no | Pages to make cards for, first ones first (list of text). |
| `window` | string | no | Conversation text; people and projects in it get cards too. |
| `max_entities` | integer (1–8) | no | Cards (default 5). |
| `facts_limit` | integer (1–25) | no | Facts after the cards (default 10). |
| `token_budget` | integer (200–8000) | no | Default 1500. |
| `min_trust` | string (one of `owner`, `member`, `agent`, `external`) | no | As in search. |
| `include_rules` | boolean | no | Add the user's standing rules. |
| `profile` | boolean | no | Add the user's own profile. |
| `session_start` | boolean | no | For the start of a session: adds rules, profile and news, and `text`, the whole pack as plain text. |

### advisor

Scope: read. Effect: read-only. Pack: ops. Operator only, and the brain owner's own app with the `admin` scope.

What to do next to keep this brain healthy: open migrations, old versions, failed jobs, missing embeddings, setup faults. Each has a severity, the reason and the command that fixes it. Tell the user, and ask before you run a fix.

No parameters.

### list_brain_skillpack

Scope: read. Effect: read-only. Pack: core.

List every skill with its triggers and the tools it uses. To find one for a task use list_skills.

No parameters.

### list_concepts

Scope: read. Effect: read-only. Pack: ops. Operator only.

Themes found across the notes, the biggest first, each with a short text and how many notes support it.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `limit` | integer (1–200) | no | Max rows (default 50). |

### list_takes

Scope: read. Effect: read-only. Pack: takes.

Opinions found in the notes, with weight, domain and status (queued, accepted, rejected). They are proposals; the notes are not changed.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `status` | string (one of `queued`, `accepted`, `rejected`, `graded`) | no | Filter by review status. |
| `state` | string (one of `open`, `overdue`, `undated`, `resolved`) | no | Filter by deadline and result: open (deadline ahead), overdue (passed, no result yet), undated, resolved. |
| `kind` | string | no | Filter to one take kind (e.g. bet, judgment). |
| `domain` | string | no | Filter to one domain tag. |
| `holder` | string | no | Filter to one holder (world \| brain \| people/<slug> \| companies/<slug>). |
| `sort` | string (one of `generated_at`, `weight`) | no | Sort key. Default generated_at (newest first). |
| `offset` | integer (0–10000) | no | Skip the first N rows. |
| `limit` | integer (1–200) | no | Max rows (default 50). |

### takes_search

Scope: read. Effect: read-only. Pack: takes.

Find opinions (takes) by the words of the claim, best match first, with weight, domain and status.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `q` | string | yes | Claim text to match. |
| `limit` | integer (1–200) | no | Max rows (default 50). |

### get_calibration_profile

Scope: read. Effect: read-only. Pack: takes.

How well past opinions held up, in words: accuracy, patterns, biases. Null until it has been made.

No parameters.

### takes_scorecard

Scope: read. Effect: read-only. Pack: takes.

How good past opinions were: right, wrong, accuracy and Brier score. Without a filter also by_holder and by_source, the twelve with most results each. `few` marks a score from fewer than 10 results: do not lean on it.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `domain` | string | no | Filter to takes tagged with this domain. |
| `holder` | string | no | Holder (world\|brain\|<slug>), within the token's takes-holder allow-list. |
| `since` | string | no | Only takes generated on/after this ISO date (YYYY-MM-DD). |
| `until` | string | no | Only takes generated on/before this ISO date (YYYY-MM-DD). |

### takes_calibration

Scope: read. Effect: read-only. Pack: takes.

Whether stated confidence matched the results: hit rate against weight, in steps of bucket_size (default 0.1). Empty until opinions have results.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `bucket_size` | number (0–1) | no | Bucket width in (0,1]. Default 0.1. |
| `domain` | string | no | Filter to takes tagged with this domain. |
| `holder` | string | no | Holder (world\|brain\|<slug>), within the token's takes-holder allow-list. |

### list_skills

Scope: read. Effect: read-only. Pack: core.

Find a procedure kept in this memory for the task at hand. Read the match with get_skill.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `query` | string | no | The task in a few words. |
| `limit` | integer (1–50) | no | Default 5 with query, else all. |

### get_skill

Scope: read. Effect: read-only. Pack: core.

Read one skill: its steps and the tools you may use.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `name` | string | yes | Slug from list_skills. |

### get_recent_transcripts

Scope: read. Effect: read-only. Pack: core.

Latest meetings, mails, journal entries and notes, newest first. Use it to catch up on recent days.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `days` | integer (≥ 0) | no | Default 30. |
| `summary` | boolean | no | true (default): about 300 characters each; false: the text. |
| `limit` | integer (1–200) | no | Default 50. |

### get_raw_data

Scope: read. Effect: read-only. Pack: ops.

Read the raw data importers saved for a page, newest first (default 50).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `source` | string | no | Filter to one data-source label. |
| `limit` | integer (1–200) | no |  |

### get_ingest_log

Scope: read. Effect: read-only. Pack: ops.

What was brought in lately, newest first (default 20).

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

List the sources you may read (mail accounts, folders, apps) with their ids.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `kind` | string | no | Filter by source kind. |

### sources_status

Scope: read. Effect: read-only. Pack: ops.

State of one source: how much is indexed, how far it is behind, failed jobs.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | string | yes | Source id. |

### get_status_snapshot

Scope: read. Effect: read-only. Pack: ops. Operator only, and the brain owner's own app with the `admin` scope.

Owner only: one look at the whole brain: version, counts, health, job queue and the running job.

No parameters.

### run_doctor

Scope: read. Effect: read-only. Pack: ops. Operator only, and the brain owner's own app with the `admin` scope.

Owner only: run the health checks and return a report: index, sources, connected apps, jobs. Changes nothing.

No parameters.

### chronicle_day

Scope: read. Effect: read-only. Pack: chronicle.

What happened on one day, or in its week with week:true. narrative:true adds it as prose. Days are in UTC.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `date` | string | yes | UTC calendar day, YYYY-MM-DD. |
| `week` | boolean | no | Expand to the ISO week (Mon–Sun) containing `date`. |
| `kind` | string | no | Filter event projections by event.kind (e.g. 'meeting'). |
| `narrative` | boolean | no | Also return a readable day-by-day prose summary. |
| `limit` | integer (1–1000) | no | Max events (default 200). |

### chronicle_since

Scope: read. Effect: read-only. Pack: chronicle.

What happened since a date, oldest first.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `since` | string | yes | Lower-bound UTC date, YYYY-MM-DD (inclusive). |
| `kind` | string | no | Filter event projections by event.kind. |
| `limit` | integer (1–1000) | no | Max events (default 20). |

### chronicle_on_this_day

Scope: read. Effect: read-only. Pack: chronicle.

What happened on this day in earlier years, latest year first. date defaults to today (UTC).

| Parameter | Type | Required | Description |
|---|---|---|---|
| `date` | string | no | Target day, YYYY-MM-DD. Defaults to today (UTC). |
| `limit` | integer (1–1000) | no | Max events (default 50). |

### chronicle_last_seen

Scope: read. Effect: read-only. Pack: chronicle.

When a person, company or project last came up in the events, and how many days ago.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `entity` | string | yes | Entity slug (e.g. people/alice) or name to match. |

### ontology_get

Scope: read. Effect: read-only. Pack: ontology.

What is true of one person or company: role, employer, location and other traits, each with its source and dates. asof asks about an earlier day. learned_from_notes is what was read out of notes and nobody confirmed.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `entity` | string | yes | Page of the person or company, e.g. people/alice, or its name. |
| `asof` | string | no | What was true on this day, YYYY-MM-DD. |
| `min_confidence` | number (0–1) | no | Leave out values less certain than this. |
| `include_quarantined` | boolean | no | Add values that wait for confirmation. |

### ontology_dimensions

Scope: read. Effect: read-only. Pack: ontology.

Which traits are kept (role, employer, location, …) and how often each is used.

No parameters.

### ontology_conflicts

Scope: read. Effect: read-only. Pack: ontology.

People and companies for whom two sources give different values of one trait.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `min_confidence` | number (0–1) | no | Leave out values less certain than this. |

### page_kinds

Scope: read. Effect: read-only. Pack: ontology.

The kinds a page can have (person, meeting, contract, …), how many pages each has, and words on pages that are no kind. For the owner also folders worth a kind of their own.

No parameters.

### page_kind_explain

Scope: read. Effect: read-only. Pack: ontology.

One kind of page: its other words, what follows from it, how many pages it has and the newest ones.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `kind` | string | yes | Its name or another of its words, e.g. contract. |

### volunteer_chronicle

Scope: read. Effect: read-only. Pack: chronicle.

Recent events and current traits of the people and projects you name. Use it before a meeting or a call.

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

Report a problem with the memory: a search miss, a wrong answer, a tool error. Use delight for a surprisingly good result.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `kind` | string (one of `search-miss`, `wrong-answer`, `tool-error`, `low-confidence`, `other`, `delight`, `phase-marker`, `interrupted`) | yes |  |
| `query` | string | no |  |
| `reason` | string | no |  |
| `sourcePath` | string | no |  |
| `severity` | string (one of `confused`, `error`, `blocker`, `nit`) | no | For problems. |
| `extra` | object | no | From a skill, pass {skill: "<slug>"}. |

### page_put

Scope: write. Effect: writes, idempotent. Pack: core.

Save a whole page: create it, or replace its full body. Use it for a text worth keeping: notes, a decision, a summary. For one claim use add_fact; for a small change page_edit; to add at the end page_append. Saving the same content again changes nothing. search_pending: search finds it in a few seconds.

Call shape: `{slug, markdown_body, expected_version?}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `reason` | string | no | Why, in one line (at most 500 characters). |
| `slug` | string | yes | Address in kebab-case, e.g. people/alice or projects/x/plan. |
| `type` | string | no | concept, person, company, meeting, idea, journal, note, email, event, decision, task, source or one from page_kinds. Omit: taken from the slug. Others need allowAdHocType. |
| `title` | string | no |  |
| `compiled_truth` | object | no | Page fields as an object: tags, email, status, … |
| `markdown_body` | string | no | The whole body. Omit: the body stays. |
| `written_by` | string | no | Typed by you or a skill: who wrote it, for the history. |
| `allowAdHocType` | boolean | no |  |
| `allow_empty_body` | boolean | no | Needed to clear a body on purpose. |
| `allow_shrink` | boolean | no | Needed to replace a very large page with a much shorter text. |
| `wait_for_index` | boolean | no | Wait until search can find it. Slower. |
| `expected_version` | integer (≥ 0) | no | `version` from page_get; 0: the page must not exist yet. If it changed meanwhile nothing is written. |
| `force` | boolean | no | Overwrite whatever is there. |
| `refuse_lowering` | boolean | no | Refuse if this would lower the page's trust. |
| `request_id` | string | no | Your id for this call; a retry with the same id does not write twice. |

### page_put_many

Scope: write. Effect: writes. Pack: ops.

Save up to 50 whole pages in one call, each as page_put would. The answer says for every page whether it was saved, or why not; a refused page does not stop the others.

Call shape: `{pages: [{slug, markdown_body, expected_version?}]}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `pages` | object[] | yes | Each as page_put takes it, all its fields allowed. |
| `request_id` | string | no | Your id for this call; sent again with the same id, a saved page is not written twice. |

### page_append

Scope: write. Effect: writes. Pack: core.

Add text to the end of an existing page. page_put creates a page.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `content` | string | yes |  |
| `written_by` | string | no |  |
| `wait_for_index` | boolean | no | Wait until search can find it. Slower. |
| `refuse_lowering` | boolean | no | Refuse if this would lower the page's trust. |
| `request_id` | string | no | Your id for this call; a retry with the same id does not write twice. |

### page_edit

Scope: write. Effect: writes. Pack: core.

Change parts of an existing page: replace exact text, or the section under a heading. All edits apply or none. Copy old_text from page_get. Fact and take tables are protected. Returns the new version and a diff.

Call shape: `{slug, expected_version, edits:[{old_text, new_text}]}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `reason` | string | no | Why, in one line (at most 500 characters). |
| `slug` | string | yes |  |
| `expected_version` | integer (≥ 1) | yes | `version` from page_get. |
| `edits` | object[] | yes | 1 to 50 edits, in order. |
| `written_by` | string | no | Typed by you or a skill: who wrote it, for the history. |
| `wait_for_index` | boolean | no | Wait until search can find it. Slower. |
| `refuse_lowering` | boolean | no | Refuse if this would lower the page's trust. |
| `request_id` | string | no | Your id for this call; a retry with the same id does not write twice. |

### page_rename

Scope: write. Effect: writes, destructive. Pack: core.

Move a page to a new address. History, facts and links move with it and the old address redirects. Imported pages are renamed where they come from.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `from` | string | yes |  |
| `to` | string | yes |  |
| `expected_version` | integer (≥ 1) | yes |  |

### page_delete

Scope: write. Effect: writes, destructive, idempotent. Pack: core.

Delete a page. page_restore brings it back.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `reason` | string | no | Why, in one line (at most 500 characters). |
| `slug` | string | yes |  |
| `written_by` | string | no |  |
| `expected_version` | integer (≥ 0) | no | `version` from page_get; 0: the page must not exist yet. If it changed meanwhile nothing is written. |
| `force` | boolean | no | Overwrite whatever is there. |

### page_restore

Scope: write. Effect: writes, idempotent. Pack: core.

Bring back a deleted page.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `written_by` | string | no |  |

### page_revert

Scope: write. Effect: writes, destructive. Pack: core.

Put an older body back as a new version. Facts and events saved since stay (listed in saved_since). Refused where a folder is closed to you.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `reason` | string | no | Why, in one line (at most 500 characters). |
| `slug` | string | yes |  |
| `version` | integer (≥ 1) | yes | version_n from page_versions. |
| `written_by` | string | no |  |
| `expected_version` | integer (≥ 0) | no | `version` from page_get; 0: the page must not exist yet. If it changed meanwhile nothing is written. |
| `force` | boolean | no | Overwrite whatever is there. |

### link

Scope: write. Effect: writes, idempotent. Pack: core.

Connect two pages with a typed link, e.g. a person works_at a company. Saving it again updates it. works_at and located_at hold one value at a time: give valid_from, and the old one ends.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `valid_from` | string | no | First day, YYYY-MM-DD. |
| `valid_until` | string | no | Day after the last, YYYY-MM-DD. |
| `source_slug` | string | yes | An existing page. |
| `target_slug` | string | yes | The other page; it need not exist yet. |
| `type` | string | yes | wikilink, mentions, works_at, attended, founded, advises, invested_in, knows, met, located_at, related_to, supersedes or contradicts. Others need allowAdHocType. |
| `confidence` | number (0–1) | no | Default 1. |
| `source_chunk_id` | string | no |  |
| `allowAdHocType` | boolean | no |  |

### unlink

Scope: write. Effect: writes, destructive, idempotent. Pack: core.

Remove a typed link. A link that comes from the page's text stays (derived_from_text): change the text.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `source_slug` | string | yes |  |
| `target_slug` | string | yes |  |
| `type` | string | yes |  |

### add_fact

Scope: write. Effect: writes. Pack: core.

Save one claim about a person, company or project, in one sentence: a preference, date, role, promise. Use it when the user says "remember that…". To correct a fact pass replaces. items saves up to 20 at once. The same claim again is not doubled; withdrawn:true means it was removed before and stays out.

Call shape: `{entity_slug, fact} or {entity_slug, items:[{fact}]}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `valid_from` | string | no | Since when it is true (YYYY-MM-DD). |
| `kind` | string (one of `event`, `preference`, `commitment`, `belief`, `fact`) | no |  |
| `notability` | string (one of `high`, `medium`, `low`) | no |  |
| `claim_metric` | string | no | For a number: its name, e.g. revenue. |
| `claim_value` | number | no | The number; unit in claim_unit. |
| `claim_unit` | string | no |  |
| `claim_period` | string | no |  |
| `entity_slug` | string | no | Whom it is about, e.g. people/alice, or a name. Needed unless each item has one. |
| `fact` | string | no | One short sentence. |
| `confidence` | number (0–1) | no |  |
| `source_slug` | string | no | Page it comes from. |
| `source_chunk_id` | string | no |  |
| `written_by` | string | no |  |
| `visibility` | string (one of `private`, `world`) | no | private (default): only the owner of this memory can read it back; world: everyone with access here. Not the owner? Use world. |
| `request_id` | string | no | Your id for this call; a retry with the same id does not write twice. |
| `facet` | string | no | A fact about the user: size.<item>, brand, diet, allergy, style, constraint, schedule, household, instruction or other. |
| `replaces` | integer (≥ 1) | no | Id of the fact this one corrects. |
| `items` | array | no | 1 to 20 {fact, entity_slug?, confidence?, visibility?, replaces?}; other fields are shared. |

### add_timeline_event

Scope: write. Effect: writes. Pack: core.

Add a dated event to an existing page: a meeting held, a move, a release. Correct a mistake with a new event.

Call shape: `{slug, occurred_at, event}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes | An existing page. |
| `occurred_at` | string | yes | When it happened (ISO). |
| `event` | string | yes |  |
| `source_chunk_id` | string | no |  |
| `request_id` | string | no | Your id for this call; a retry with the same id does not write twice. |

### loops_update

Scope: write. Effect: writes, idempotent. Pack: core.

Change a to-do from loops_list: done or dropped closes it, later hides it until a day, reopen brings it back. mute_* stops to-dos from that sender or thread.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | integer (≥ 1) | yes |  |
| `action` | string (one of `done`, `dropped`, `later`, `keep`, `reopen`, `mute_sender`, `mute_thread`, `unmute_sender`, `unmute_thread`) | yes |  |
| `until` | string | no | With later: YYYY-MM-DD. |
| `dry_run` | boolean | no | Show, change nothing. |

### add_tag

Scope: write. Effect: writes, idempotent. Pack: core.

Add a tag to a page.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `tag` | string | yes |  |

### remove_tag

Scope: write. Effect: writes, destructive, idempotent. Pack: core.

Remove a tag from a page.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes |  |
| `tag` | string | yes |  |

### forget_fact

Scope: write. Effect: writes, destructive, idempotent. Pack: core.

Withdraw a wrong or unwanted fact for good: it is not learned again. To correct it, use add_fact with replaces. similar_active lists close rewordings; ask the user about those.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | integer (≥ 1) | no | Fact id; or give fact_id. |
| `fact_id` | integer (≥ 1) | no | Same as id. |
| `reason` | string | no | Why, for the history. |

### correct

Scope: write. Effect: writes, idempotent. Pack: core.

Save a standing rule the user states ("never…", "always…") and, in the same call, replace or withdraw the fact it makes wrong. A fact fix without a rule: add_fact with replaces. The owner's rule works at once; anyone else's waits for the owner (see next).

Call shape: `{rule, fact_id?, corrected_fact?, entity?} or {rule_id, decision?}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `rule` | string | no | The rule in the user's words, at most 300 characters. |
| `fact_id` | integer (≥ 1) | no | The wrong fact. |
| `corrected_fact` | string | no | The right fact; omit to withdraw fact_id. |
| `entity` | string | no | Page the fact is about. |
| `rule_id` | string | no | rules/me/<name>: read or decide this rule. |
| `decision` | string (one of `approve`, `reject`, `retire`) | no | With rule_id, owner only. |
| `dry_run` | boolean | no | Show, change nothing. |

### learned

Scope: write. Effect: writes, destructive. Pack: review.

Brain owner only: what the background runs learned since `since`: facts saved, conflicting claims, conflicts settled by date, proposed takes, pages filled in or written overnight, promises found, possible duplicate people; questions first. Each has a stable id; new: true until a list showed it. keep marks items; keep with all only on the user's word, and never for a question. undo takes the change back (a page edited since is refused). days counts per day.

Call shape: `{} or {action: keep|undo, ids: [..], versions: {..}} or {action: keep, all: true}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `action` | string (one of `list`, `keep`, `undo`, `days`) | no | list (default), keep, undo, or days (counts per day, default 30 days). |
| `ids` | integer[] | no | Item ids from list, at most 100 (keep/undo). |
| `versions` | object | no | With undo of a night_page: {id: target.version as listed}; without it the undo is refused. |
| `all` | boolean | no | With keep, instead of ids: every change already listed. |
| `since` | string | no | ISO date or timestamp, within 30 days; default 7 days ago. |
| `limit` | integer (1–100) | no | Most items listed (default 15). |
| `kinds` | string[] | no | Only these kinds. |
| `reason` | string | no | Why it was wrong; recorded on the undo. |
| `dry_run` | boolean | no | With undo: what each undo would do; changes nothing. |

### propose_jobs

Scope: write. Effect: writes. Pack: review.

Brain owner only: up to three jobs you could take on, from the open to-dos: waiting on the owner, replies owed, replies to chase. Offer one at a time and ask before acting; the time saved is an assumption, never add it up. accept or decline records the user's answer; a declined job is not offered again.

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
| `verb` | string (one of `send`, `publish`, `spend`, `delete`, `sign_up`, `call`, `book`, `cancel`, `dispute`, `submit`, `return`, `use`, `renew`, `remind`, `other`) | no | The outside action. |
| `amount` | number (≥ 0) | no | The amount to hold. |
| `currency` | string | no | Three-letter code, e.g. USD. |
| `summary` | string | no | What you are about to do, at most 200 characters. |
| `merchant` | string | no | Merchant or service. |
| `to` | string (one of `self`, `household`, `known`, `new`) | no | Who it reaches. |
| `harness` | string | no | The agent or harness that will act. |
| `request_id` | string | no | A UUID; reuse it only to replay the same call. |

### log_action

Scope: write. Effect: writes, destructive. Pack: agent.

Record an outside action you took for the user, or settle a policy_reserve hold (action_id). An amount needs evidence (a page slug you can read) or estimated: true; saved goes with saved_period, never annualized. minutes_saved is an estimate until the owner confirms it. Refunded or undone in full: action_id with status reversed; to correct an action, log the right one with supersedes. Reuse request_id only to replay.

Call shape: `{verb: "cancel", summary: "...", saved: 12, currency: "USD", saved_period: "monthly", evidence: ["inbox/x"]}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `verb` | string (one of `send`, `publish`, `spend`, `delete`, `sign_up`, `call`, `book`, `cancel`, `dispute`, `submit`, `return`, `use`, `renew`, `remind`, `other`) | no | The outside action. |
| `summary` | string | no | What was done, at most 200 characters (required when new). |
| `status` | string (one of `proposed`, `done`, `failed`, `cancelled`, `reversed`) | no | Default done; reversed undoes a done action_id. |
| `counterparty` | string | no | Merchant, service or person. |
| `harness` | string | no | The agent or harness that acted. |
| `currency` | string | no | Three-letter code for spent/saved. |
| `spent` | number (≥ 0) | no | Money spent. |
| `saved` | number (≥ 0) | no | Money saved, with saved_period. |
| `saved_period` | string (one of `once`, `monthly`, `yearly`) | no | Period of saved. |
| `estimated` | boolean | no | The amount is an estimate. |
| `minutes_saved` | integer (0–480) | no | Minutes saved. |
| `evidence` | string[] | no | Page slugs backing the amount, at most 10. |
| `action_id` | string | no | The hold or proposed action to settle, or the done one to reverse. |
| `supersedes` | string | no | The action_id this new action corrects. |
| `request_id` | string | no | A UUID for a new action, not with action_id; reuse it only to replay. |

### skills_manage

Scope: write. Effect: writes, destructive. Pack: agent.

Skills you write for recurring work, kept in the brain. draft (SKILL.md text) -> check -> show the user the report. Only the owner puts a checked version live, on the brain host with memrain skills enable; you cannot. Then list_skills and get_skill serve it, marked as written by an agent. rollback goes back to a version that was live; also retire, diff, list. Yours or the owner's only.

Call shape: `{action: draft|check|rollback|retire|diff|list, name, body?, version?}`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `action` | string (one of `list`, `draft`, `check`, `rollback`, `retire`, `diff`) | no | What to do. |
| `name` | string | no | Skill name: 2-63 of a-z, 0-9, -. |
| `body` | string | no | Full SKILL.md text (draft), at most 16 KB once checked. |
| `version` | integer (≥ 1) | no | Version to check or diff against (default the latest). |

### set_take_status

Scope: write. Effect: writes, idempotent. Pack: takes.

Mark a proposed take (an opinion found in the notes) accepted or rejected. The notes themselves do not change.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `take_key` | string | yes | The take's take_key (from list_takes). |
| `status` | string (one of `accepted`, `rejected`) | yes | New review status. |

### takes_add

Scope: write. Effect: writes. Pack: takes.

Add an opinion with its weight and reasons to a page's takes table. Needs your own page and its current version. dry_run shows the result; pass its plan_hash to save exactly that.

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

Scope: write. Effect: writes. Pack: takes.

Change an opinion in a page's takes table. A changed claim loses its old result. dry_run shows the result; pass its plan_hash to save exactly that.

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

### takes_supersede

Scope: write. Effect: writes. Pack: takes.

Replace an opinion with a new one when somebody changed their mind: the old row is struck and kept, the new one is added. To fix the wording use takes_update, to record a result takes_resolve. dry_run shows the result; pass its plan_hash to save exactly that.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `slug` | string | yes | Owning live page slug. |
| `expected_version` | integer (≥ 1) | yes | Required current page version. |
| `dry_run` | boolean | no | Preview the bounded row diff without writes or model calls. |
| `plan_hash` | string | no | Optional SHA-256 from the matching preview. |
| `reason` | string | no | Optional version reason, up to 500 Unicode code points. |
| `wait_for_index` | boolean | no | Wait for the search mirror after applying. |
| `row_num` | integer (1–2147483647) | yes |  |
| `claim` | string | yes | Single-line claim, up to 4000 Unicode code points. |
| `kind` | string (one of `fact`, `take`, `bet`, `hunch`, `prediction`, `judgment`) | no |  |
| `weight` | number (0–1) | no | Default: the old weight minus 0.1. |
| `since` | string | no | Start date, YYYY-MM-DD. |
| `until` | string | no | End date, YYYY-MM-DD; requires since. |
| `source` | string | no | Single-line citation, up to 4000 Unicode code points. |
| `holder` | string | no | Default: who held the old one. world, brain, people/<slug> or companies/<slug>. |

### takes_resolve

Scope: write. Effect: writes. Pack: takes.

Record how an opinion turned out. Needs the page's current version. dry_run shows the result; pass its plan_hash to save it.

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

Pull events, preferences, promises and beliefs out of a text or a page with a paid model. Shows them only; persist:true saves them. To save a claim you already know use add_fact.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `text` | string | no | Text, or give source_ref. |
| `source_ref` | string | no | Page slug. |
| `persist` | boolean | no | Save what is found (default false). |
| `entity_hints` | string | no | Slugs it is likely about, by comma. |
| `session_id` | string | no |  |
| `visibility` | string (one of `private`, `world`) | no | Default private. |

### think

Scope: write. Effect: writes. Pack: core.

A reasoned answer with citations across many pages, made by a paid model. Use it for a hard question search cannot settle. ran:false: it is turned off here; use search.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `question` | string | yes |  |
| `anchor` | string | no | Start from this page. |
| `rounds` | integer (1–3) | no | Default 1; each more is another paid call. |
| `save` | boolean | no | Owner only: keep the answer as a page. |
| `take` | boolean | no | Owner only: keep the main claim; needs anchor. |
| `model` | string | no | Another model id. |
| `since` | string | no | ISO date. |
| `until` | string | no | ISO date. |
| `with_calibration` | boolean | no | Add how past opinions turned out. |
| `k` | integer (1–50) | no | Pages to read (default 12). |
| `max_takes` | integer (1–100) | no | Opinions to read (default 20). |
| `reference_date` | string | no | The day to treat as today (YYYY-MM-DD). |

### put_raw_data

Scope: write. Effect: writes, destructive, idempotent. Pack: ops.

Keep the raw data an importer got for a page (at most 1 MB). It replaces what this source label saved before; no history. The page must exist.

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

Owner only: put a failed or cancelled job back in the queue. found:false: unknown id, or nothing to retry.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | string | yes | Job id (see jobs_list). |

### ontology_propose

Scope: write. Effect: writes. Pack: ontology.

Save what is true of a person or company, e.g. role = advisor. A newer value ends the older ones. An older-dated value that says otherwise waits for the user to choose, so give valid_to for what is over: worked there 2020 to 2024.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `entity` | string | yes | Page of the person or company, e.g. people/alice, or its name. |
| `dimension` | string | yes | The trait, e.g. role, employer, location. |
| `value` | string | yes | What it is, e.g. advisor. |
| `source` | string | no | Page it was read on. Omit when the user said it. |
| `confidence` | number (0–1) | no | Default 0.7. |
| `valid_from` | string | no | True since, YYYY-MM-DD. Default today. |
| `valid_to` | string | no | No longer true from, YYYY-MM-DD. Alone it ends the value that stands now. |
| `confirmed` | boolean | no | The user said this value is the right one: the others that stand now end. |
| `visibility` | string (one of `private`, `world`) | no | Who may read it. Default private. |

### chronicle_backfill

Scope: write. Effect: writes. Pack: chronicle. Operator only.

Owner only: queue one PAID model job per older conversation page to find its events. Run dry_run:true first and tell the user the number of pages and the most it can cost.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `dry_run` | boolean | no | Count eligible pages without enqueuing (default false). |
| `limit` | integer (1–500) | no | Max pages to sweep (default 100). |

## Admin tools

### purge_deleted_pages

Scope: admin. Effect: writes, destructive. Pack: ops.

Delete for good the pages deleted more than older_than_hours ago (default 720), with their versions, facts, links and tags. Cannot be undone. Needs admin rights in the source.

| Parameter | Type | Required | Description |
|---|---|---|---|
| `older_than_hours` | number (≥ 0) | no | Age cutoff in hours. Pages soft-deleted longer ago than this are reaped. Default 720 (30 days). |
| `slugs` | string[] | no | Only these pages, if deleted long enough ago. Their text is blocked from coming back with a later write or import. Omit: every page past the limit. |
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

### page_kinds_change

Scope: admin. Effect: writes, destructive. Pack: ontology.

Brain owner only: add, change or remove kinds of pages. Without plan_hash it shows what would change and which pages would move. Show that to the user; after their yes send the same changes with plan_hash. All of it is done or nothing. No text changes and nothing is paid.

Call shape: `{changes: [{op: add, one: Contract, folders: [contracts], move_pages: true}]}, then the same with plan_hash`

| Parameter | Type | Required | Description |
|---|---|---|---|
| `changes` | object[] | yes | At most 20. |
| `plan_hash` | string | no | From the preview the user said yes to. |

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

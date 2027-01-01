# ARCHITECTURE.md

This page shows what runs where: the AWS resources, the containers, and how a
request reaches Memrain. It is for people who run, change or review the
infrastructure. To install Memrain, start with
[docs/QUICKSTART.md](./docs/QUICKSTART.md); for a plain tour of how it answers
a question, read [docs/HOW-IT-WORKS.md](./docs/HOW-IT-WORKS.md).

> Source-of-truth diagram + inventory for the `memrain` stack.
> Updated alongside every terraform / compose / systemd change.

## Topology

```
   MCP clients (Claude Code, Codex,                 the owner in a browser
   claude.ai, ChatGPT, Copilot)                     (admin panel, passkey)
                │                                          │
   https://brain.example.com/mcp          https://brain.example.com/admin
                └──────────────────┬───────────────────────┘
                                   ▼
                  cloudflared (sidecar)  or  caddy (ingress_mode = "caddy")
                                   │
                ┌── docker-compose internal bridge ──┐
                                   │
     memrain  (/health · /mcp · /ingest · /hooks · OAuth · /admin)
       ├─ maintenance cycle, in-process (memrain-cycle lock)
       ├─ jobs worker + daemon scheduler (daemons opt-in: MEMRAIN_DAEMONS=1)
       │    connector_sync · notifications · loops_sweep · digest
       └─ connector sync  ──►  Google · Microsoft Graph · Slack · Fireflies
                                   │      · GitHub   (read-only, opt-in)
     Bedrock Titan v2 (embeddings; none with MEMRAIN_KEYWORD_ONLY=1)
       + opt-in Claude Haiku, Sonnet, Opus (facts, synthesis, think, Ask)
                                   │
          RDS Postgres + pgvector  (directly, or through PgBouncer)
                                   │
                  EFS (container runtime state, operator content)
                                   │
       AWS Secrets Manager (incl. the optional connector key)
```

The stack runs as one VPC + one EC2 + one RDS + one EFS in a single AWS
region. There are no autoscaling groups, no orchestrator and no external
message broker: one server process runs the requests, the maintenance cycle,
the jobs worker and the daemons.

Without AWS, the same container runs on an embedded PGLite database with
keyword-only search (`deploy/docker-compose.local.yml`, `make local-up`).

## Container inventory

| Container | Image | Owns |
|---|---|---|
| `memrain` | built from `deploy/memrain/` (Bun + Alpine) | The brain: page store with version history, markdown and code chunking, Titan embeddings, hybrid keyword + vector search, links, tags, facts, timelines, the code graph, the MCP server (112 tools), Memrain's own OAuth 2.1 server, the passkey-protected admin panel, the maintenance cycle, and, each off until switched on (a brand-new install starts with some of them on), the daemons, connectors, the Telegram bot and the **Ask** chat. Every route except `GET /health`, the OAuth metadata and flow endpoints (`/.well-known/*`, `/authorize`, `/token`, `/register`, `/revoke`), the `/admin` pages (which carry their own sign-in), the `/hooks/*` endpoints (each carries its own secret) and `/s/` share links (when on; the link's password is the credential) needs a credential. `POST /mcp` is the agent contract. Answer synthesis is the MCP client's job, except in the opt-in `think` tool and Ask. |
| `cloudflared` | `cloudflare/cloudflared:2025.4.0` (upstream) | Public HTTPS ingress (Cloudflare Tunnel), the default `ingress_mode`. The dashboard routes `brain.example.com/mcp` to Memrain on the internal docker bridge. |
| `caddy` | `caddy:2.10` (upstream) | The alternative ingress (`ingress_mode = "caddy"`): terminates TLS with Let's Encrypt on the instance's own public IP, no tunnel. Runs as a compose override, so exactly one of the two ingress containers exists per deployment. See [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md#alternative-caddy-ingress-no-cloudflare). |

Inter-container ports are not exposed to the host. `cloudflared` reaches the
Memrain MCP server over the compose `internal` bridge network on
`memrain:18790`. The service also answers to the network alias `memex`, so an
ingress configured before the rename to Memrain keeps working.

`/health` answers `ok`, the running build stamp and `edition: "lite"`.

## Memrain server — internal modules

| Module | Responsibility |
|---|---|
| `commands/serve.ts` | Boot: refuses to start when `MEMRAIN_TENANT_ID` or `MEMRAIN_CONTROL_URL` is set (`core/startup-guard.ts`; every CLI entry point checks the same), opens the engine, runs migrations, starts the HTTP server, the maintenance cycle, the jobs worker and the daemon scheduler, and drains them before shutdown. |
| `core/engine/{factory,pglite,postgres,interface}.ts` | Engine abstraction. `factory.makeEngine(config)` returns either a PGLite or a postgres-js adapter; both implement the same `transaction()` surface so the migration runner is atomic on either backend. |
| `core/migrate.ts` | Single-transaction migration runner: each migration's SQL and its `migrations` row commit together. |
| `core/legacy-access-switch.ts` | Runs inside migration 221 on a 0.26 brain: moves the per-credential source lists to collections, proves every credential reads what it read before, and revokes the credentials 0.26.2 refused. A difference rolls back to 220. |
| `core/pages.ts` + `core/page-edit.ts` + `core/page-index.ts` | The page store: versioned writes under a per-slug lock, conditional writes (`expected_version`), soft delete, revert, rename with redirects, and the page's search mirror written inline after each change. |
| `core/indexer.ts` + `core/chunkers/recursive.ts` + `core/sweep.ts` | Indexing: markdown split into passages, embedded, stored. A chunk whose text is unchanged keeps its stored vector. A spent budget or a passing Bedrock failure stores the chunk without a vector for the cycle to fill; a failure that would repeat aborts before the database is touched. `sweep.ts` backs `memrain reindex` over a markdown folder. |
| `core/embedding.ts` + `core/embed-backfill.ts` + `core/embed-skip.ts` + `core/embedding-input-hash.ts` | Titan v2 embeddings (1024 dimensions). Each vector stores a signature (model, width) and a hash of its exact input, so only changed input is re-embedded. `embed-skip.ts` marks oversize or junk content as keyword-only. |
| `core/search/*` | Hybrid search (`hybrid.ts`): Postgres full-text and pgvector arms with the source scope, visibility and filters pushed into both, reciprocal rank fusion, at most two chunks per page, token budget, plus graph signals and relational recall. `exact.ts` backs `search_exact`. By default no model call except the query embedding; query expansion, intent and rerank (Haiku) are opt-in (`MEMRAIN_SEARCH_MODE`). |
| `core/content-sanity.ts` + `core/quarantine.ts` | Ingest quality gate at the indexer: scraper junk is quarantined (kept, out of search, never embedded), oversize content is kept keyword-only, markup-heavy content is flagged. |
| `core/secret-scan*.ts` + `core/secret-store.ts` + `core/vault.ts` | Credentials in a page write are replaced by `[REDACTED:<kind>:<fingerprint>]` markers before storage. The originals are sealed with AES-256-GCM under the connector key and bound to their page and source, so `memrain secrets reveal|restore` can act on them. Without the key nothing is kept. |
| `core/facts*` | Facts about entities: on-write and on-demand extraction (paid, default off), reconcile, supersession and contested values; `add_fact` / `forget_fact` write them. |
| `core/synthesis/*` + `core/llm/*` | Opt-in synthesis: atoms, concepts, takes and their grading, reflections, patterns, contradiction probes, deep synthesis and `think`. Each phase runs only when its switch is on and under its own budget. |
| `core/chronicle*` + `core/timeline*` | Timelines and the chronicle: day, since and last-seen views built from dated events. |
| `core/code-graph.ts` + `core/code-*.ts` + `core/chunkers/code.ts` | The code index: definitions, callers, callees, references, flow and blast radius for TypeScript, JavaScript, Python and Go. |
| `core/connectors/*` | Connectors: provider adapters (Google, Microsoft Graph, Slack, Fireflies, GitHub), the token vault, the sync engine, retention and meeting-credential redaction. See [Connectors](#connectors). |
| `core/file-extract*` | Text out of PDF, Office, OpenDocument, Outlook and RTF files, in a bounded child process. |
| `core/cycle/*` + `core/daemons/*` + `core/jobs/*` | The maintenance cycle, the daemon scheduler and the jobs worker. See [Background work](#background-work). |
| `core/chat/*` + `http/chat-api.ts` + `http/share.ts` | The **Ask** chat: one `think` synthesis per answer under a per-answer hold, threads, saving an answer as a page, optional share links. |
| `core/loops/*` | Open loops: reply-owed, waiting, promise and invitation detection over connector pages, with no model call. |
| `core/notifications/*` + `core/digest/*` + `core/email/*` + `http/telegram-hook.ts` | Owner notifications (admin, doctor, signed webhook, Telegram, Slack, Teams, Google Chat), the morning digest and where it is sent, outgoing email, and the Telegram bot. |
| `core/write-gate*.ts` + `core/trust-tier.ts` + `core/trust-frame.ts` | The write gate: a deterministic detector for text that reads as instructions to an AI, run when outside text (and, if switched on, agent text) is indexed. Rows record the least trusted writer; outside and agent text is read back inside a trust frame. |
| `core/output-redaction.ts` | Read-side credential scan over every retrieval result returned to a non-operator caller. |
| `core/scope.ts` + `core/source-scope.ts` + `core/visibility.ts` | Source scoping. Every row carries a `source_id`; application-layer scoping plus write-time fail-closed checks confine each remote credential (OAuth client / PAT) to its granted sources. `scope.ts` defines the scope hierarchy (`admin` ⊃ `write` ⊃ `read`). |
| `core/caller-access.ts` + `core/owner-only.ts` | Who the brain's owner is and which sources are owner-only. An owner-only source is read only by the local operator and a credential bound to the owner; for everyone else it does not exist. |
| `core/collections.ts` + `core/collection-access.ts` | Collections: named sets of sources. A credential reads the collections granted to it, or every open one; a scoped credential with no grant reads nothing. |
| `core/members.ts` | The member table. Lite holds one member, the owner: an add while any member that is not removed exists, or enabling a second one, is refused (`lite_single_member`). Members a Pro database brings stay isolated from each other. |
| `core/oauth-provider.ts` + `http/oauth-endpoints.ts` + `http/oauth-metadata.ts` | Memrain's own OAuth 2.1 server and token verifier (see [OAuth flow](#oauth-flow)). Personal access tokens resolve through the same verifier. A credential can carry a read floor (`min_trust`). |
| `mcp/operations.ts` + `mcp/dispatch.ts` | The tool contract (names, parameters, scopes) and the handlers. The JSON Schema in `tools/list` is generated from `operations.ts`. |
| `mcp/visibility.ts` + `mcp/surface.ts` | The one predicate behind `tools/list` and `tools/call`: the ingress walls (public denylist, internal-token wall) and the per-credential gates (fail-closed write source, operator-only tools, per-op scope, slug-bound deny-by-default, tool surface). A listed tool is never refused for scope or permission. Argument-level refusals (a slug outside the bound prefixes) stay in dispatch. |
| `mcp/http_transport.ts` + `mcp/rate_limit.ts` | MCP JSON-RPC handler. Public and internal traffic use separate token-bucket limiters (public keyed on Cloudflare's `Cf-Connecting-Ip`); an optional per-token limit sits behind authentication. Idle buckets are evicted, so memory stays bounded. |
| `http/public_guard.ts` | Detects a public request, checks the static bearer in constant time, and keeps the destructive and raw-text tools off the static bearer (constructive writes only with `MEMRAIN_PUBLIC_WRITE=1`). |
| `http/admin*.ts` | The admin panel: passkey sign-in (WebAuthn), setup links, recovery codes, and the API behind its pages: Home, Ask, Library, To review, My settings, Connected accounts, Apps, Who can read what, Features, Spend and System. |
| `http/body_limit.ts` + `core/path_guard.ts` | 1 MiB POST body cap (`MEMRAIN_MAX_BODY_BYTES`). The `index` tool's `path` form is confined to `MEMRAIN_VAULT_PATHS` / `MEMRAIN_CODE_PATHS`, symlinks resolved, with a dotfile / `.env` / `.git` / `.ssh` / credentials deny-list inside the roots. |
| `core/write-requests.ts` | Retry-safe writes: a `request_id` claims a `write_requests` row keyed by caller grant, tool and id, so a retry replays the stored result. |
| `core/budget.ts` | The spend ledger and wallet: every paid call (Titan or Claude) with a known price is held at its maximum cost before it is sent, then settled; day caps per brain, client, daemon and path. See [Scheduler and spend wallet](#scheduler-and-spend-wallet). |
| `core/transcripts/*` | Transcript import behind `memrain transcripts ingest`: ChatGPT, Claude.ai, Codex rollout and Claude Code session adapters; only what was said is kept, secrets are redacted, long sessions split at message boundaries. |
| `core/doctor-*.ts` + `commands/doctor.ts` | The checks behind `memrain doctor` and the `run_doctor` tool. Read-only. |

## Access

Agents reach Memrain over MCP. The owner also uses the admin panel, which
carries its own passkey sign-in. The request path:

```mermaid
flowchart LR
  client["MCP client"] --> auth["Credential check<br/>OAuth token, PAT or static bearer"]
  auth --> tools["MCP tools<br/>POST /mcp"]
  tools -->|"pages, search"| db[("Postgres + pgvector<br/>pages · chunks · embeddings")]
  tools -->|"query, changed passages"| titan["Bedrock Titan v2"]
  titan -->|"embeddings"| db
  tools -.->|"opt-in: think, extract_facts"| claude["Bedrock Claude"]
  hk["Maintenance cycle<br/>in-process"] -->|"purge, mirror, embed gaps, links, timeline"| db
```

In detail:

```
MCP client (Claude Code / Copilot / Codex)
      │  Authorization: Bearer <OAuth token | personal access token | public bearer>
      ▼
https://brain.example.com/mcp   →  cloudflared  →  memrain:18790  POST /mcp
      │
      └─ tools/call { name: "search", arguments: { q, k } }  → hybrid retrieval
         (memrain returns cited chunks; the MCP client composes the answer)
```

Hard guarantees:

- **Every request has a credential.** A public `/mcp` request carries an
  OAuth access token, a personal access token or, if configured, the static
  public bearer (`MEMRAIN_PUBLIC_AUTH=oauth` drops the static bearer). A
  request from the docker bridge carries `MEMRAIN_INTERNAL_TOKEN`.
- **Static bearer is read-mostly.** The destructive writes and the tools that
  return raw text, slugs or tags are never reachable with it; constructive
  writes only with `MEMRAIN_PUBLIC_WRITE=1`. Its read results omit page bodies
  unless `MEMRAIN_PUBLIC_READ_BODIES=1`.
- **Grants, not trust.** An OAuth client or token reads only the collections
  granted to it and writes only to its write source, within its scopes, optionally only under its bound slug prefixes and on
  a narrowed tool surface. `stats` and `run_doctor` are operator-only.
- **`tools/list` is what the caller can call** (`mcp/visibility.ts`). Each
  tool carries MCP `annotations` (`readOnlyHint`, `destructiveHint`,
  `idempotentHint`) derived from its scope.
- **Outside text is framed.** Retrieved text from outside or from an agent is
  returned inside an escaped `<external_content>` frame; text the write gate
  flagged carries an extra notice.

### OAuth flow

Memrain is its own OAuth 2.1 authorization server and protected resource
(`http/oauth-endpoints.ts`, `http/oauth-metadata.ts`, `core/oauth-provider.ts`).

- **Discovery.** Protected-resource metadata (RFC 9728) is served at the path
  form `/.well-known/oauth-protected-resource/mcp`, which a client pointed at
  `<issuer>/mcp` derives, and at the bare path for clients that cached it; both
  name `resource: <issuer>/mcp`. The `/mcp` 401 challenge points at the path
  form, and a request with no credential gets no `invalid_token` error code.
  Both metadata documents advertise `scopes_supported: ["read", "write"]`.
  Any other `/.well-known/` probe is a 404.
- **Resource binding (RFC 8707).** The `resource` approved at `/authorize`
  (`<issuer>` or `<issuer>/mcp`, stored as `<issuer>/mcp`) carries into the
  access and refresh tokens and survives rotation; any other value is
  `invalid_target`, at `/token` before the code or refresh token is consumed.
  `/mcp` refuses a token bound to another resource; unbound tokens (older
  tokens, PATs, `client_credentials`) are accepted. The issuer comes from
  `MEMRAIN_PUBLIC_URL`, or from the request when that is unset.
- **Codes.** A code records the client's `grant_revision`; a rescope between
  `/authorize` and `/token` makes it `invalid_grant`. `grant_types` is
  enforced on both grants, and `/authorize` redirects carry RFC 9207 `iss`.
  Dynamic client registration (`/register`) is off unless
  `MEMRAIN_ENABLE_DCR` turns it on.
- **Refresh families.** Every token minted from one sign-in shares a
  `family_id`, and a rotated refresh token leaves its hash in
  `oauth_refresh_consumed`. A replay within 60 seconds is refused as a
  retry; a later replay is refused and logged as reuse, and with
  `MEMRAIN_OAUTH_REFRESH_REUSE_REVOKE=1` the whole family is deleted. Per-client
  access and refresh lifetimes override the 1 hour / 30 day defaults.
- **Enrollment.** On an enrollment-mode client the operator issues one-time
  codes (`memrain auth enroll`, or the admin Enroll page) that pin a single
  authorization to a source; codes are single-use, expiring and revocable, and
  only their SHA-256 is stored. `invalidate-tokens` drops a client's tokens and
  codes without touching the client or its secret, and `revoke-client` marks
  the client deleted and deletes its tokens, keeping its grant history and
  spend rows.

## AWS resource inventory

| Layer | Resource | Created by | Notes |
|---|---|---|---|
| Network | VPC, public subnet, IGW, route table | `terraform/vpc.tf` | Single AZ for the live instance. |
| Network | Security group | `terraform/ec2.tf` | Nothing inbound in tunnel mode. Conditional SSH egress (only when `use_ssh_deploy_key = true`). |
| Compute | EC2 (`t4g.medium` by default, on-demand) | `terraform/compute.tf` | `lifecycle.ignore_changes = [ami, user_data]` — never replace on plan. |
| Compute | EIP | `terraform/compute.tf` | Public IP for the Cloudflare Tunnel edge port (7844) or Caddy. |
| Storage | EFS file system + mount target | `terraform/efs.tf` | Container runtime state and the operator content mounted read-only at `/memory`. Optional AWS Backup policy. |
| Storage | RDS Postgres 16 (`db.t4g.micro` by default) | `terraform/rds.tf` | The brain; `pgvector` enabled, storage encrypted, 7-day backups. Chunk embeddings are stored as `halfvec(1024)` with an HNSW index (migration 191) so the index stays inside the instance's small cache. Never rebuild that index with `REINDEX ... CONCURRENTLY` on a small instance. |
| Storage | S3 — terraform state | `terraform/main.tf` (partial backend) | Bucket supplied via `terraform/backend.hcl` from `make init`. |
| Storage | S3 — scripts | `terraform/ec2.tf` | `<project>-scripts-<account_id>`; holds `scripts/bootstrap.sh`. |
| Identity | IAM role + instance profile | `terraform/iam.tf` | Bedrock invoke on Titan Text Embeddings v2 and the Claude Haiku, Sonnet and Opus models the paid features use, region- and model-scoped; Secrets Manager read/rotate on its own prefix; CloudWatch Logs write. |
| Secrets | AWS Secrets Manager | `terraform/secrets.tf` | All credentials live here. Naming: `<secrets_prefix>/<name>`. |
| Observability | CloudWatch log group | `terraform/cloudwatch.tf` | `/<project>/app`, 14-day retention. |
| Observability | SNS topic + email subscription | `terraform/cloudwatch.tf` | Conditional on `alarm_email != ""`. |
| Audit | CloudTrail | `terraform/cloudtrail.tf` | Conditional on `enable_cloudtrail = true`. Multi-region trail by default — captures IAM/STS calls regardless of source region. |

## Background work

Three loops run inside the server process.

- **Maintenance cycle** (`core/cycle/*`, on by default, `MEMRAIN_CYCLE=0`
  turns it off). Its default phases are deterministic: lint, embed stale and
  missing vectors (chunks, facts), mirror pages, extract links and timeline
  entries, resolve code edges, reconcile links, purge orphans and
  soft-deleted pages past their window, recompute salience, snapshot. The only
  paid calls they make are Titan embeddings. The synthesis and facts phases
  are opt-in and each checks its own switch. A run holds the `memrain-cycle`
  row in `cycle_locks`, so two processes never overlap.
  `MEMRAIN_CYCLE_SKIP_PHASES` and `MEMRAIN_CYCLE_MAX_USD_PER_DAY` narrow it.
- **Jobs worker** (`core/jobs/*`, on by default). Runs jobs that a command, a
  hook or an agent queues: imports, webhooks, connector syncs, agent jobs.
- **Daemon scheduler** (`core/daemons/*`, `MEMRAIN_DAEMONS=1`; on in a new
  AWS install).
  See [Scheduler and spend wallet](#scheduler-and-spend-wallet).

`MEMRAIN_MAINTENANCE=1` turns off every background write.

## Platform layer

Around the brain sit connectors that read outside accounts, background
daemons under hard spend caps, trust tiers with a write gate, the **Ask**
chat, open loops and notifications. A new AWS install starts with a
$1.00 daily AI cap and with connectors, the daemon scheduler and Ask on; an
upgrade keeps its settings. The digest and the Telegram bot stay off until the
operator switches them on. Two parts are always on: trust tiers are recorded on new writes, and the write gate checks
outside text in `flag` mode.

### Connectors

- **Gates.** Connectors open only with a usable connector key and
  `MEMRAIN_CONNECTORS_ENABLED=1`. Syncing also needs the scheduler
  (`MEMRAIN_DAEMONS=1`), the `connector_sync` daemon enabled, and a brain-wide
  `MEMRAIN_DAILY_BUDGET_USD`, because each written page is embedded.
  [docs/connectors/ENABLE.md](./docs/connectors/ENABLE.md) is the order.
- **Vault.** OAuth tokens and the operator's own OAuth client secrets are
  sealed with AES-256-GCM under a key-encryption key that never reaches the
  database (`<secrets_prefix>/memrain-connector-kek`). Without a key,
  connectors stay closed; nothing is stored in the clear.
- **Sources by kind.** Every account writes into a source of its kind and
  never into a notes source: `mailbox`, `calendar`, `chat`, `meeting`,
  `drive`, `github` and `webhook`. These are outside sources.
- **Sync engine.** One run per account under a run lock and the account's
  daily item and dollar caps. A cursor moves only once every item up to its
  checkpoint is written, so an interrupted run resumes without a gap. Every
  item goes through the normal page write as outside text.
- **Deletes and retention.** An item deleted at the provider soft-deletes its
  page. Past the mass-delete guard, and for an item that is only missing, the
  deletion is held and the next runs ask the provider about each item by its id
  (`settle-held.ts`): one proven gone goes without a question, and one the
  account can no longer open keeps its page until you decide. Retention windows (`MEMRAIN_CONNECTOR_RETENTION_DAYS_*`) hard-delete old
  pages; a page the owner edited after the last sync is kept.

### Scheduler and spend wallet

- **Daemons.** `MEMRAIN_DAEMONS=1` starts an in-process scheduler next to the
  jobs worker: `connector_sync` (every 15 minutes, paid), `notifications`,
  `loops_sweep` and the morning digest (`MEMRAIN_DIGEST=1`).
  `memrain daemons enable|disable|pause|resume|status` steer them, and five
  failed runs in a row pause a daemon.
- **Wallet.** Every paid call with a known price is held in the spend ledger
  at its maximum cost before it is sent and settled afterwards, so a cap counts
  calls in flight. With no cap set the hold is written all the same, without a
  ceiling, and a model without a known price is allowed: a row "cost unknown"
  is written before its request. With a cap that model is refused. A call that
  cannot be held is refused, also inside an Ask turn. Each attempt is allowed,
  held and charged on one UTC day, the one it starts on, so work that runs past
  midnight is checked again against the new day, and so is a call that waited
  for a free slot. Every enclosing limit (day, cycle, client, daemon, run) is
  asked for the call's full maximum at once. A hold is released only when
  the request was never sent or the provider rejected it before running it
  (invalid, no access, not found, throttled). After any other failure, and for
  an answer without its token counts, it stays for the rest of the UTC day.
  Positive costs round up to the ledger's smallest unit, $0.000001. The nightly
  purge closes holds that ran out; a charge that arrives later still settles
  them. A paid call is refused inside an open database transaction, whose
  rollback would erase its hold, and a daemon's path does not run inside
  another daemon's. A job picked up again counts the calls of the attempt that
  died. A batch is priced once, when it is sent, and that price is kept on its
  job; a request it left unanswered keeps its own maximum on hold and is not
  sent again before the next UTC day. A batch Bedrock refused, also because it
  was busy, was not sent. Collecting batches never sends one: a
  send Bedrock never confirmed is given up after 25 hours, and its requests go
  out under the limits of that day. A search whose paid step the brain day
  refuses sends no further paid step: it answers with word matches, or without
  the skipped step.
  Caps stack and the lowest wins: the brain day (`MEMRAIN_DAILY_BUDGET_USD`),
  the cycle day, each daemon's day and run caps, each feature's budget and
  per-client caps. Paid daemons, connectors and Ask do not call a model at all
  without the brain day cap. A call that costs more
  than its hold counts in full, and its path is paused until `memrain spend resume <path>`.
- **Approvals.** What an autonomous writer would change can be held for the
  owner on the To review page.

### Trust tiers and the write gate

- **Tiers.** Pages and facts record the least trusted writer they have had:
  `owner`, `agent` or `external` (text in an outside source). Rows derived from
  other text take the least trusted tier of what they came from. A credential
  can carry a read floor (`min_trust`).
- **Write gate.** A deterministic check, with no model call, runs when
  outside or agent text is indexed. It looks for text that reads as
  instructions to an AI. `MEMRAIN_WRITE_GATE_EXTERNAL` (default `flag`) and
  `MEMRAIN_WRITE_GATE_AGENT` (default `off`) choose between `flag`,
  `quarantine` (out of search until `memrain write-gate approve|reject`) and,
  for outside text only, `reject`.
- **Paid phases skip outside text** unless the operator opts an account in:
  facts backfill and the contextual LLM tier leave connector pages alone, and
  connector facts run only for accounts switched on with their own cap.

### Ask

The admin **Ask** page (`MEMRAIN_CHAT=1`, which also needs
`MEMRAIN_DAILY_BUDGET_USD`) answers from the brain through one `think`
synthesis per answer. The model gets no tools and writes nothing. Each answer
is held at `MEMRAIN_CHAT_ANSWER_MAX_USD` before the first call, inside a day
cap and the brain day. With `MEMRAIN_CHAT_SHARE=1` an answer can be shared by
a password-protected link under `/s/`. The Telegram bot answers questions
through the same path. See [docs/CHAT.md](./docs/CHAT.md).

On the host, two optional systemd timers ship in `deploy/systemd/`:
`memrain-rotate-bearer.timer` (not installed by bootstrap) rotates
`<secrets_prefix>/memrain-public-bearer`, restages `.secrets/memrain.env` and
restarts `memrain`; `memrain-eval-probe.timer` replays the eval set nightly
into `eval_snapshots` under a per-run USD ceiling. Static checks in `tests/test_systemd_units.py` ensure every
shipped unit references a script that exists in the repo.

## Storage layout

```
/mnt/<project>-efs/<project>/      # EFS mount on the EC2 host
└── memrain/                       # Memrain runtime config

/mnt/<project>-efs/workspace/memory  # operator content, mounted read-only at /memory

/opt/<project>/                    # repo checkout (cloned by bootstrap.sh)
├── .env                           # rendered by bootstrap.sh on first boot (re-run by hand via SSM)
├── deploy/                        # compose + container build contexts
├── scripts/                       # bootstrap, init, audit, helpers
└── terraform/                     # infra-as-code
```

The authoritative store is Postgres (RDS on AWS, PGLite locally), evolved by
the numbered migration runner (`core/migrate.ts`, through migration 223). The
main tables:

- `pages` and their version history, `slug_aliases` (redirects after a
  rename), tags, and typed `links` with optional validity dates.
- `documents`, `chunks` and `embeddings` — the search index, with each
  vector's signature and input hash.
- `sources` — every row carries a `source_id`; a source can be owner-only or
  federated (`memrain sources federate <id>`: unscoped reads reach it).
- `collections`, `collection_grants` and `credential_scopes` — what each
  credential reads; `members` — the owner.
- `entity_facts`, timeline events, takes and the `synth_*` tables — facts and
  synthesis output.
- `connector_*`, `open_loops`, `notifications`, `chat_threads` and
  `chat_messages`, `jobs` and `daemon_controls`.
- The secret store (migration 180): sealed originals of redacted credentials
  and the places their markers landed.
- `write_gate_holds` and `write_gate_row_holds` — text the write gate held.
- `oauth_clients`, `oauth_codes`, `oauth_tokens`, `oauth_refresh_consumed`,
  `oauth_enrollments` and `access_tokens` (personal access tokens, hash only),
  plus the admin passkey tables.
- `write_requests` — one row per caller grant, tool and `request_id`.
- `mcp_request_log` — one row per tool call from a credential (and every call
  with `MEMRAIN_REQUEST_LOG_DB=1`), trimmed by the cycle.
- The spend ledger and its reservations, and `cycle_locks`.

The migrations are the same files as Memrain Pro's, so a Lite database moves
to Pro in place, and a Pro database runs on Lite (see
[UPGRADING.md](./UPGRADING.md)).

## Secrets — what goes where

| Secret name (under `<secrets_prefix>/`) | Consumer | Set by |
|---|---|---|
| `cloudflared-tunnel-token` | cloudflared | Manual; from the Cloudflare Zero Trust dashboard. Only in tunnel mode. |
| `memrain-postgres-url` | Memrain | terraform — auto-populated from the RDS endpoint. |
| `memrain-public-bearer` | Memrain | terraform — `random_password` at apply. Memrain checks incoming static public bearers against it. Static unless the optional `memrain-rotate-bearer.timer` is installed. |
| `memrain-internal-token` | Memrain (internal ingress) | terraform — `random_password` at apply; the credential for requests from the docker bridge. |
| `github-deploy-key` | bootstrap | terraform — conditional, only when `use_ssh_deploy_key = true`. |
| `memrain-connector-kek` (optional) | Memrain (as `MEMRAIN_CONNECTOR_KEK`): seals connector tokens and the originals the secret scan redacts | terraform creates the empty secret when `enable_connector_kek_secret = true`; the operator puts the value in by hand. Without it, connectors stay closed and redacted originals are not kept. |

`deploy/secrets/fetch-secrets.sh` reads these into the on-host
`deploy/.secrets/*.env` files. Containers `env_file:` mount those at
container start; Memrain reads `MEMRAIN_PUBLIC_BEARER` from `memrain.env`.

## Deploy flow

```bash
# From a maintainer laptop:
git push origin main

# From any shell on the EC2 (use AWS SSM Session Manager):
cd /opt/<project>
git pull --ff-only
bash deploy/secrets/fetch-secrets.sh                   # only if a secret changed
bash deploy/deploy.sh                                  # stamps, builds, waits healthy,
                                                       # then asserts the running
                                                       # container serves that stamp
```

The boot flow (cold start from a new instance):

1. cloud-init writes `/etc/stack-env` from terraform user_data vars.
2. cloud-init downloads `scripts/bootstrap.sh` from the scripts S3 bucket.
3. `bootstrap.sh` installs docker, mounts EFS, clones the repo,
   conditionally fetches the SSH deploy key, renders `/opt/<project>/.env`,
   runs `fetch-secrets.sh`, and brings up the two-container compose
   stack (`memrain` and its ingress).

## Why this shape

- **Single EC2, no orchestrator.** One person's memory does not need a
  fleet. The whole stack survives a
  `docker compose up -d --build`.
- **One process.** The cycle, the jobs worker and the daemons run inside the
  server process under database locks; the queue is a Postgres table, so
  there is no broker to keep in step.
- **EFS for state, RDS for the brain.** EFS keeps runtime state and operator
  content across instance replacements. RDS keeps the brain across container
  rebuilds (PGLite on EFS lost data on SIGKILL, which is why the AWS deploy
  uses RDS).
- **Cloudflare Tunnel, no public ports.** In tunnel mode the EC2 security
  group opens nothing inbound; cloudflared dials out on tcp/7844 only. SSH is
  opt-in via `ssh_allowed_cidr`; SSM Session Manager is the default access
  path.
- **Paid models are opt-in.** By default Titan v2 is the one model call:
  ranking, filtering and safety checks are deterministic, so a search costs
  one embedding and a page write costs one per changed passage. Claude models
  run only for features the operator switches on, under caps, and the
  instance role can invoke only the models they use.
- **MCP for agents, no agent framework.** Agents reach Memrain over plain MCP
  JSON-RPC: one contract, no bespoke API.
- **Scoped credentials.** Every row carries a `source_id`. Enforcement is
  application-layer scoping plus write-time fail-closed checks; Postgres RLS
  is not the enforcement (migration 049 enables RLS only when the migrating
  role has BYPASSRLS, which a stock RDS role lacks, and adds no policies).
  Each remote credential sees only its granted sources, so a leaked app token
  does not expose the whole brain.

## Out of scope

- Multi-region failover.
- Read replicas / horizontal scaling.
- ASG + spot fleet (the current shape is one on-demand instance with
  `lifecycle.ignore_changes`).

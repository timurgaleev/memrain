# Configuration reference

This page lists every setting you can change, what each one does, and which
ones cost money. You need it when you want to turn a feature on or off or tune
how Memrain behaves. The defaults work, so you do not need this page to get
started: begin with [QUICKSTART.md](./QUICKSTART.md), and read
[HOW-IT-WORKS.md](./HOW-IT-WORKS.md) to see what the settings control.

Most runtime knobs are environment variables prefixed `MEMRAIN_`; deploy-level
keys (secret names, `COMPOSE_FILE`) and Terraform variables are listed in their
own sections below.
An install from before the rename keeps working with its old names in 0.1.x;
see [Legacy names](#legacy-names).
This page is the authoritative list: each row gives the variable, its default,
what it does, and whether it costs money.

## How configuration flows

A setting reaches the running process by one of three paths, and the first one
that sets it wins:

1. **The container environment.** The `environment:` block in
   `deploy/docker-compose.yml` is an allowlist: only the keys listed there are
   passed in, with their values taken from the host `.env` (`/opt/memrain/.env`
   on the live instance, rendered by `scripts/bootstrap.sh` from
   `/etc/stack-env` at boot; the `.env` that `scripts/init.sh` writes is for the
   local checkout only). It lists secrets, infra, and four behaviour
   settings: the guards `MEMRAIN_PUBLIC_WRITE` (which `fetch-secrets.sh` also
   writes beside the public bearer) and `MEMRAIN_TENANT_FAIL_CLOSED` (its
   default is the open side, so a boot that cannot read the database must not
   lose it), and the Docker
   defaults `MEMRAIN_DREAM_INTERVAL_S=21600` and `MEMRAIN_CODE_SWEEP_DELAY_MS=20`
   (the code's own defaults are 0). A key set there, even to an empty value,
   cannot be changed from the database.
2. **The database** (`runtime_config`): every other behaviour setting. Change it
   in the admin panel under **System → All settings** or with `memrain config set`
   in the container; a running server applies it on restart. A host `.env` line for such a key
   never reaches the container.
3. **The code default**, when neither sets it.

The secret-backed values (`MEMRAIN_POSTGRES_URL`, `MEMRAIN_PUBLIC_BEARER`)
arrive through `env_file: .secrets/memrain.env`, written by
`deploy/secrets/fetch-secrets.sh`, not the allowlist.

The tables below mark each variable's path:

- **allowlisted** — in the compose `environment:` block; set it in `.env` and
  recompose.
- **`memrain config set`; not compose-allowlisted** — a behaviour setting kept
  in the database; change it in the admin or with `memrain config set`.
- **code-only** — read by the source but in neither place by default; set it
  with `memrain config set` like the row above.

Installs before 0.47.0 set budgets, models, the owner and the `init.sh` tier
flags in `.env`; [UPGRADING.md](../UPGRADING.md) has the one-time import that
moves them. To move a setting that is still allowlisted into the database, run
`memrain config import-env --dry-run` in the container (it lists what it would
copy, redacted, and writes nothing), then `--apply`: it copies each non-empty
behaviour value the environment sets, verbatim and audited, skips secrets,
infra and empty values, skips a key whose stored row already holds the same
value, and refuses (exit 1, nothing written) when a stored row holds another
value unless `--overwrite`. `--unpin K1,K2` previews dropping those keys' pins:
it lists each key whose value would change and exits 1 if any would. Then
remove the key's line from the compose `environment:` block and redeploy.

## Stored runtime settings

`memrain config set <key> <value>` stores an override in `runtime_config`.
Known keys are typed as flags, integers, or strings. Flags accept `true/false`,
`on/off`, `yes/no`, and `1/0`, and are stored as `1/0`. Integers must be safe
whole numbers; string settings keep their existing domain-specific parsing.
Unknown keys and invalid typed values exit 2; misspelled keys suggest the
nearest known name. `--force` permits a custom key, but does not bypass type
validation for a known key.

Actual process environment values always override stored rows. The command
warns when it sees such an override; a running daemon loads stored changes on
restart. Environment-only switches remain environment-only, even if a row is
stored. `memrain config show` redacts values; `memrain doctor` reports unknown,
invalid, and noncanonical stored rows without rewriting them. Use `config unset`
to remove an override instead of assigning an empty flag value.

## How to enable a flag

```bash
# 1. A setting kept in the database: store it (or use System, All settings in the admin panel),
#    then restart Memrain from the admin or with step 3.
docker exec deploy-memrain-1 bun run src/cli.ts config set MEMRAIN_RERANK_WINDOW 40

# 2. An allowlisted setting: add it to /opt/memrain/.env.
grep MEMRAIN_OPERATOR deploy/docker-compose.yml   # listed: allowlisted
echo 'MEMRAIN_OPERATOR=alice' >> /opt/memrain/.env

# 3. Rebuild and restart memrain so it picks up the new env.
bash deploy/deploy.sh
#    Other services: docker compose --env-file .env up -d --build <service>
#    (never add -f: it overrides COMPOSE_FILE in .env and drops the ingress overlay)

# 4. Verify the value and where it comes from, and that the brain is healthy.
docker exec deploy-memrain-1 bun run src/cli.ts config get MEMRAIN_RERANK_WINDOW   # stderr names the origin
docker exec deploy-memrain-1 sh -c 'echo "$MEMRAIN_OPERATOR"'   # an environment value
docker exec deploy-memrain-1 wget -qO- http://127.0.0.1:18790/health   # -> {"ok":true,...}
```

A boolean flag is "on" only for the exact value the code checks (usually `=1`).
Numeric knobs fail **loud** on a malformed value — a typo aborts the process at
boot rather than silently falling back, so a bad edit is caught immediately.

---

## Quality & cost tiers (pick one)

Memrain's **runtime code ships everything paid OFF by default** — a bare
`git clone` is a pure retrieval brain that never makes a billable model call
beyond embeddings, so cloning the repo can never surprise you with a bill. A new
self-hosted AWS installation starts with a $1.00 daily cap and a few features on
(section 4). The quality-tier opt-in happens one layer up: **`scripts/init.sh` defaults to the Max quality
tier** and writes those flags into the generated (gitignored) `.env`. They take
effect once you import them into the running brain, as described below. Pick `balanced`
or `free` at the init prompt, or set `MEMRAIN_INIT_TIER=free|balanced|max` for the
non-interactive path. **More spend buys more quality** — the paid tiers below are
what the project is capable of at its best, and Max is the *recommended* setup.
The tier flags are database settings, except `MEMRAIN_TENANT_FAIL_CLOSED`,
which goes in the host `.env`. Copy the rest of the tier block into a file on
the host and import it into the running container once (`sudo docker exec
--env-file tier.env deploy-memrain-1 bun run src/cli.ts config import-env
--apply`), then change them any time in the admin panel under **System → All settings** or
with `memrain config set`. They live in the database, so a `scripts/bootstrap.sh`
re-run (which rewrites `.env`) no longer drops them; it still drops a
hand-added `MEMRAIN_TENANT_FAIL_CLOSED`, so add that one back after a re-run.

| Tier | What you get | Flags | ~Cost/mo* |
|------|--------------|-------|-----------|
| **Free — Retrieval** (runtime default) | Hybrid search + graph + code intel. No LLM calls beyond embeddings. | *(none)* | infra only (~$52) |
| **Balanced — Haiku** *(best value)* | + Haiku two-pass rerank on every search, nightly note synthesis, per-source health, tenant fail-closed. Sharper ranking + a self-thinking brain, cheaply. | `MEMRAIN_RERANK` `MEMRAIN_DREAM_SYNTHESIS` `MEMRAIN_DOCTOR_PER_SOURCE` `MEMRAIN_TENANT_FAIL_CLOSED` | +$5–15 |
| **Max quality — Sonnet** *(recommended for best results)* | Everything. Sonnet graph-aware rerank on every search, relational reasoning, `think`, scheduled deep-synth, take-ensemble grading, conversation→facts, per-chunk LLM contextual embeddings. The full-fat brain. | all of the above **plus** `MEMRAIN_GRAPH_RERANK` `MEMRAIN_RELATIONAL_LLM` `MEMRAIN_THINK` `MEMRAIN_DEEP_SYNTH` `MEMRAIN_TAKE_ENSEMBLE` `MEMRAIN_FACTS_EXTRACTION` `MEMRAIN_CONTEXTUAL_LLM` | +$25–390 |

\* Above the ~$52/mo fixed infra (one small EC2 + RDS). Variable cost is
dominated by **`MEMRAIN_GRAPH_RERANK`** — a paid Sonnet call on *every* search, so
it scales with query volume (the swing between the $25 and $390 ends of the Max
tier). If you want Max-tier reasoning everywhere *except* the per-search Sonnet
cost, run the **Balanced** tier's `MEMRAIN_RERANK` (Haiku, ~$1–3/mo) in place of
`MEMRAIN_GRAPH_RERANK` — near-identical ranking quality at a fraction of the cost.
Every paid Sonnet slice is independently bounded by a `*_BUDGET_USD` cap
(default `1.0`), so no single call or run can run away.

The Free tier is what the code does with no flags set; `scripts/init.sh`
proposes Max by default. Set `MEMRAIN_INIT_TIER=free|balanced|max` to pick
non-interactively.

---

## 1. Core / required

The values a working install cannot start without. The first three come from
Secrets Manager (via `fetch-secrets.sh`), not the compose allowlist.

| Variable | Default | What it does | Cost |
|---|---|---|---|
| `MEMRAIN_POSTGRES_URL` | *(none — required)* | RDS Postgres connection URL (`postgres://…?sslmode=require`). Injected from the `<prefix>/memrain-postgres-url` secret via `.secrets/memrain.env`. Without it the index has nowhere to live. | free |
| `MEMRAIN_PUBLIC_BEARER` | *(none)* | Static bearer token accepted on public `/mcp` requests. Injected from `<prefix>/memrain-public-bearer`. It carries no tenant and reaches only the public read subset, so give people a personal access token (`memrain auth create <name> --source <src>`) or an OAuth client instead. `deploy/systemd` ships a rotation timer that bootstrap does not enable. Not written with `MEMRAIN_PUBLIC_AUTH=oauth`. | free |
| `MEMRAIN_INTERNAL_TOKEN` | *(none)* | Shared bearer authenticating peer containers on the internal docker bridge to Memrain's mutating routes. From `<prefix>/memrain-internal-token`. | free |
| `MEMRAIN_HOST` | `127.0.0.1` | Bind address of the HTTP server. The image sets `0.0.0.0` inside the container; the CLI `--host` flag overrides. It is not the public hostname. | free |
| `SUBDOMAIN` | `brain` | The public MCP subdomain. `init.sh` and `bootstrap.sh` write it into `.env` together with `PUBLIC_HOST=<subdomain>.<domain>`; the server does not read it (the terraform var `subdomain` is the source of truth). | free |
| `MEMRAIN_KEYWORD_ONLY` | off (`=1` on) | Runs the brain without AWS: nothing is embedded, no model is invoked, and search is keyword-only. Every paid call is refused before it is sent with error `unsupported`, so semantic search, `think`, `query` synthesis and fact extraction are unavailable. `/health` reports `keyword_only: true`. The local Docker quickstart turns it on. Chunks written in this mode have no vectors (an unchanged chunk keeps the one it had); after turning it off, `memrain embed` adds them. | free |
| `MEMRAIN_REQUIRE_POSTGRES` | off (`=1` on) | For a host that must run on Postgres. With it on, a PGLite `config.json` or a missing Postgres URL stops the server and the container entrypoint instead of starting an empty local brain, `init --pglite` refuses, and `fetch-secrets.sh` fails when the URL secret is missing. `bootstrap.sh` writes it on new installs. Env-only: a `runtime_config` row cannot set it. | free |
| `MEMRAIN_VAULT_PATHS` | `/memory` (compose) | CSV of directory roots the indexer may sweep and the path-guard treats as in-bounds. Mounted read-only into the container. | free |
| `MEMRAIN_CODE_PATHS` | `/repo-source` (compose) | CSV of repo checkouts the code-chunkers index (call/def/ref graph, plus a vector per chunk). Empty → boot warns "0 indexable files" and continues. | free |
| `MEMRAIN_CODE_EMBED_MAX_USD` | `0` | Dollar cap on the embedding calls one code sweep (or one `memrain index` of a code file) may make, priced at the worst case before each call. A sweep that waits for the upkeep cycle or a restart and goes on later stays under the same cap. `0`, the default, indexes code without vectors: the code graph and keyword search still cover it. Above `0`, a chunk whose stored vector matches its input keeps it for free, and the sweep also stops adding vectors once the projected HNSW index (`rows x (vector bytes + 640) x 1.1`) would pass the database's `shared_buffers` on a Postgres server; past either limit the remaining chunks are written without a vector and the sweep logs one line. `memrain embed --code --apply --max-usd X` fills those chunks under its own cap and refuses a run whose index would not fit `shared_buffers`. | **paid (Titan)** |
| `MEMRAIN_CODE_PRUNE` | on | After a complete walk, the code sweep soft-deletes the documents of files gone from each root and records them in `code_prunes`. A missing file whose content arrived at a new path in the same walk is a move: its old document is retired without counting toward the limits below. It does nothing for a root that is missing, shows no files or could not be read in full, and withholds the deletions of a pass that would retire more than one and more than half of a root's code documents, more than 500 of them, or more than 1% of them once past 50. `0` turns the automatic pass off; `memrain code prune` still works. | free |
| `MEMRAIN_VAULT_PATH` | unset | Single vault path for `reindex` and `integrity` when no `--vault` flag is given, and for `doctor`'s vault check. It takes precedence over `storage.vault` in the config file. Code-only; the server sweeps `MEMRAIN_VAULT_PATHS`. | free |
| `MEMRAIN_VERSION` | `dev` | Build stamp baked into the image by `deploy/deploy.sh` (`git describe`). `/health` and MCP `serverInfo.version` report it; `memrain auth doctor --expect-version` compares against it. Set by the deploy script, not by hand. Allowlisted (build arg). | free |
| `MEMRAIN_SUPERVISED` | off (`=1` on) | Says a supervisor brings the server back after it exits (compose `restart: unless-stopped`). Only then does the admin offer **Restart Memrain**. Env-only: a `runtime_config` row cannot set it. | free |

### Secret names

`deploy/secrets/fetch-secrets.sh` reads four secrets under `SECRETS_PREFIX`
(from `.env`) and writes them to `deploy/.secrets/`:

| Secret | Written as |
|---|---|
| `<prefix>/memrain-postgres-url` | `MEMRAIN_POSTGRES_URL` in `.secrets/memrain.env` |
| `<prefix>/memrain-public-bearer` | `MEMRAIN_PUBLIC_BEARER` in `.secrets/memrain.env` |
| `<prefix>/memrain-internal-token` | `MEMRAIN_INTERNAL_TOKEN` in `.secrets/memrain.env` |
| `<prefix>/cloudflared-tunnel-token` | `TUNNEL_TOKEN` in `.secrets/cloudflared.env` |
| `<prefix>/memrain-connector-kek` (optional) | `MEMRAIN_CONNECTOR_KEK` in `.secrets/memrain.env` |
| `<prefix>/memrain-notify-webhook` (optional) | `MEMRAIN_NOTIFY_WEBHOOK_SECRET` in `.secrets/memrain.env` |

The two optional secrets have no legacy name to fall back to. Missing, or
created without a value yet, means no line is written and the run succeeds
([docs/connectors/KEY.md](connectors/KEY.md)).

A stack whose secrets carry other names sets any of six optional `.env` keys
to the full secret id: `POSTGRES_URL_SECRET_NAME`, `PUBLIC_BEARER_SECRET_NAME`,
`INTERNAL_TOKEN_SECRET_NAME`, `TUNNEL_TOKEN_SECRET_NAME`,
`CONNECTOR_KEK_SECRET_NAME` and `NOTIFY_WEBHOOK_SECRET_NAME`. A non-empty value
is used exactly as written: no prefix is added and no other name is tried.
Unset or empty means the default name above. A value outside the Secrets
Manager name alphabet stops the script before any AWS call. The bearer
rotation script reads `PUBLIC_BEARER_SECRET_NAME` too. These keys are not part
of the rename and stay in 0.2.0. `scripts/mcp-refresh.sh`, which registered the
public bearer in Claude Code, is retired: it exits before any AWS call. Connect
Claude Code with a personal access token instead
([docs/clients/CLAUDE_CODE.md](clients/CLAUDE_CODE.md)).

The script fetches every value into a temporary file first and replaces the
files only when all of them were read. Any error other than "secret not
found" (access denied, expired credentials, throttling) makes it exit 1 with
every existing file left as it was. A tunnel token secret that does not exist
or has no value yet is the one exception: the script warns and writes an
empty `cloudflared.env` only when none exists, never over a file that holds
a token.

With `MEMRAIN_PUBLIC_AUTH=oauth` in `.env`, the script neither looks up nor
writes the public bearer, so a missing bearer secret is fine. To run without
the static bearer:

1. Give every client that still uses the bearer a personal access token or an
   OAuth client first; a request with the old bearer gets 401 afterwards.
2. Add `MEMRAIN_PUBLIC_AUTH=oauth` to the host `.env` (compose passes it into
   the container), run `deploy/secrets/fetch-secrets.sh`, then `deploy/deploy.sh`.
3. Check: an unauthenticated `POST /mcp` gets 401 with a `WWW-Authenticate`
   resource-metadata challenge, and `memrain auth doctor` passes with a PAT.

To go back, remove the line and run the same two scripts; the bearer returns
from its secret as long as the secret exists. `bootstrap.sh` rewrites `.env`
but carries the line over, so a bootstrap run keeps oauth mode. In oauth mode
the server refuses to start unless `MEMRAIN_INTERNAL_TOKEN` is set or
`MEMRAIN_ASSUME_PUBLIC=1`: a request without the `Cf-Connecting-Ip` header is
treated as internal and must not reach `/mcp` without a credential.

---

## 2. Retrieval & ranking (free)

Pure-retrieval tuning. All run locally against Postgres + the Titan embedding
already computed — no per-call model cost. Most are **code-only**: they have
sensible built-in defaults and are not in the compose allowlist, so add the key
to `environment:` before overriding.

| Variable | Default | What it does | Cost |
|---|---|---|---|
| `MEMRAIN_GRAPH_SIGNALS` | off (`=1` on) | Fold graph centrality signals into the ranking score. | free |
| `MEMRAIN_GRAPH_SIGNALS_FLOOR` | unset (gate off) | Ratio in `0..1`; hits below the floor are excluded from the graph boost. Unset → every hit stays eligible. Fail-loud on out-of-range. | free |
| `MEMRAIN_RECENCY_DECAY` | built-in map | Per-path-prefix half-life/floor overrides, merged over the default decay map (`prefix:halfLifeDays:floor`, CSV). Recency weighting is on by default. | free |
| `MEMRAIN_ALIAS_HOP` | on (`=0` off) | Inject up to 3 alias/redirect hops so a query for an alias also surfaces the canonical page. | free |
| `MEMRAIN_ALIAS_FANOUT` | on (`=0` off) | When the query names an entity, by its title or a declared alias, its other names are also searched: each as a keyword list that requires the name as a phrase and ranks by the query's other words (5 rows a name). A hit only such a list found carries `matched_alias`; the operator meta's `fanout` lists what was searched and skipped. Not in the compose allowlist: turn it off with `memrain config set MEMRAIN_ALIAS_FANOUT 0`. | free (one title and alias read per query, one more when an entity resolves) |
| `MEMRAIN_ALIAS_FANOUT_MAX` | `4` | Names the alias fan-out searches per query, `0..16`; `0` turns it off. Anything else uses the default. Part of the query-cache key when not the default. Not compose-allowlisted. | free |
| `MEMRAIN_SEARCH_COLLAPSE` | on (`=0` off) | One result place per page: a redirect stub (frontmatter `redirect_to` / `redirect` / `merged_into`, a `*-redirect` type, or a short "merged into [[x]]" body) gives its place to its target, and a copy of a page in another source folds into the better-ranked one, which names it in `collapsed`. A missing target is read in under the caller's scope (never for a remote caller). Not compose-allowlisted. | free (one read only when a stub's target is not in the results) |
| `MEMRAIN_NEARDUP_JACCARD` | `0.85` | Jaccard threshold for near-duplicate collapse in results. A value `> 1.0` disables dedup. | free |
| `MEMRAIN_TITLE_BOOST` | `1.25` (on) | Multiplier applied to hits whose title matches the query. A value in `(0,1)` is inert (boost only multiplies up). | free |
| `MEMRAIN_CURATION_BOOST` | built-in map | Per-prefix score multipliers (`prefix:factor`, CSV). Set replaces the default map entirely. | free |
| `MEMRAIN_BACKLINK_BOOST` | on (`=0` off) | Always-on log-scaled backlink-count boost (`1 + 0.05·ln(1+in_degree)`, floor-gated) so hub pages carry a standing lift. `=0` disables. | free |
| `MEMRAIN_COSINE_RESCORE` | off (`=1` on) | Blend a query-chunk cosine term into the fused score (`0.7·RRF + 0.3·cosine`). Inert on the keyword-only fallback path. | free |
| `MEMRAIN_SEARCH_EXCLUDE` | empty | CSV of path prefixes to exclude from search results (e.g. `.raw/`). | free |
| `MEMRAIN_QUERY_CACHE` | on (`=0` off) | Reuse the stored ranking of a repeated query until any document is written or the entry is older than `MEMRAIN_QUERY_CACHE_TTL`. | free |
| `MEMRAIN_QUERY_CACHE_SEMANTIC` | off (`=1` on) | Adds a paraphrase arm to the query cache — a near-identical query hits on query-embedding cosine instead of an exact-string match. Only ever *adds* hits; never suppresses a fresh search. (mig 065.) | free |
| `MEMRAIN_QUERY_EMBED_TIMEOUT_MS` | `6000` | Wall-clock budget for the query-embed Bedrock call; on timeout search falls back to keyword-only (non-fatal). Floor 2000ms. | free |
| `MEMRAIN_EMBED_DIM` | `1024` | Embedding vector width. Must match the `vector(...)` column width — changing it requires a schema migration + full re-embed. Fail-loud on a non-positive-integer value. | free |
| `MEMRAIN_CHUNK_OVERLAP` | `300` (on) | Characters of tail-of-previous-chunk to prepend to each chunk. `0` turns overlap off; an unparseable value falls back to the default. Applies to newly indexed pages; stored chunks keep their overlap until re-indexed. Capped at half the previous chunk. | free |
| `MEMRAIN_TRACK_RETRIEVAL` | on (`=0` off) | Write-back `last_retrieved` timestamps on hit. | free |
| `MEMRAIN_ANOMALY_SIGMA` | `2` | k in `mean + k·stddev` for usage-insight anomaly flags. | free |
| `MEMRAIN_SEARCH_MODE` | `conservative` | Picks a bundle of search knobs at once. `conservative`: every optional stage off, no token cap. `balanced`: Haiku rerank, graph signals, cosine rescore and the relational arm on, 12000-token result cap. `tokenmax`: the same stages, no cap. A per-knob env set to `1`/`0` wins over the bundle. Unknown values fall back to `conservative`. Admin → Features → Search quality sets it as Basic, Balanced or Thorough together with the knobs that belong to it (`MEMRAIN_RERANK`, `MEMRAIN_RERANK_PROVIDER`, `MEMRAIN_RERANK_WINDOW`, `MEMRAIN_CONTEXTUAL_LLM`), and applies at once; any other mix shows there as Custom and is left as it is. | paid in `balanced`/`tokenmax` (Haiku) |
| `MEMRAIN_RELATIONAL_ARM` | from the mode bundle | `1` adds the relational (typed-edge) arm to hybrid search, `0` removes it, whatever the mode says. | free |
| `MEMRAIN_RELATIONAL_ARM_WEIGHT` | `1.0` | RRF weight of the relational arm. Non-positive or invalid values fall back to the default. | free |
| `MEMRAIN_RELATIONAL_CHAIN` | on (`=0` off) | A question that chains two or three typed relations ("who founded the companies alice invested in") is planned and walked hop by hop in `relational_recall` and the relational arm; answers carry their path. Off, such questions stay on the single-relation parser, which answers nothing for them; turning it off is part of the query-cache key. Set with `memrain config set`; not compose-allowlisted. | free (one bounded query per hop, at most 3) |
| `MEMRAIN_ENTITY_ANCHOR` | off (`=1` on) | A query asking for the present state ("now", "currently", "latest") that names exactly one person, company, organization or project page adds that page and up to 10 pages linking to it, newest first, as one more RRF list. Reorders the head of the result, so it is opt-in; when on it is part of the query-cache key. Set with `memrain config set`; not compose-allowlisted. | free (three reads per matching query) |
| `MEMRAIN_TITLE_ARM` | on (`=0` off) | Title-match arm that lets a query naming a page reach it directly. | free |
| `MEMRAIN_MAXPOOL` | off (`=1` on) | Each retrieval arm returns its best chunk per page, so the candidate budget covers distinct pages. Skipped for `exact` intent and structural walks. | free |
| `MEMRAIN_MAX_TYPE_RATIO` | `0.6` | Largest share of the candidate set one page type may hold. `>= 1` disables the cap. Fail-loud on a malformed value. | free |
| `MEMRAIN_RECENCY_BOOST` | built-in map | Per-prefix recency boost (`prefix:halfLifeDays:coefficient`, CSV), merged over the defaults. `0` for either number marks a prefix evergreen. Fail-loud on a malformed entry. | free |
| `MEMRAIN_QUERY_CACHE_SIM` | `0.92` | Cosine floor for a hit on the semantic query-cache arm (`MEMRAIN_QUERY_CACHE_SEMANTIC`). Values outside `(0, 1]` fall back to the default. | free |
| `MEMRAIN_QUERY_CACHE_TTL` | `3600` | Seconds a query-cache entry may be served, on the exact and the semantic arm. Any document write ends it sooner. | free |
| `MEMRAIN_RERANK_WINDOW` | `30` | How many top candidates the rerank pass sees; it may promote one from below the return cutoff. Clamped to `>= k`. Set with `memrain config set`; not compose-allowlisted. | free (the rerank call itself is priced under `MEMRAIN_RERANK`) |
| `MEMRAIN_RERANK_GATE` | `off` | `shadow` grades the head before the rerank (whole-title match, or the vector and keyword arms putting one page first) and records `would_skip` and `gate_reason` in the operator meta's `rerank`; the rerank still runs. Nothing skips the call live. Not compose-allowlisted. | free |
| `MEMRAIN_RELATIONAL_RERANK_PIN` | `3` | How many relational-arm pages go back to the head of the rerank window after the rerank, `0..10`; `0` or `off` keeps the reranked order. Part of the query-cache key when not the default. Not compose-allowlisted. | free |
| `MEMRAIN_SEARCH_SNIPPET_CHARS` | `0` (off) | When `> 0`, the `search` and `query` MCP tools show at most this many characters of a page, chosen among the passages that match the question. A hit that is still longer is cut at a word boundary and marked `truncated: true`; a page hit also gets a `full` pointer containing `page_get` with JSON arguments `slug` and `source_id`. `0`, unset or malformed returns hits uncut. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_FEEDBACK` | off (`=1` on) | Learn from ratings of search results. On, the "useful / not useful" buttons on an Ask answer's sources rate those pages, and reading a page with `page_get` or `get_chunks` within 5 minutes of the `search` that returned it counts as a light positive vote. Each page gets a soft weight in its own source, and search moves it by at most ±10% of its score; a brain without ratings ranks exactly as before. A vote counts by who gave it (owner 1, member 0.5, agent 0.25), loses half its weight every 90 days and half again once the page is edited; each principal's latest vote replaces its earlier one, and one principal may give 60 ratings an hour. Only a hash of the principal is stored, never the question; raw ratings are deleted after 180 days and the weight keeps their effect. Off, no rating is accepted and search reads no weight. No MCP tool. | free |
| `MEMRAIN_RERANK_TIMEOUT_MS` | `5000` | Wall-clock limit for one rerank call; on timeout the hits come back unreranked. | free |
| `MEMRAIN_TRAJECTORY_REGRESSION_THRESHOLD` | `0.1` | Drop in `find_trajectory` score that counts as a regression. Must be in `(0, 1)`; anything else uses the default. | free |
| `MEMRAIN_ORPHAN_EXCLUDE_WRITERS` | built-in list | Replaces the list of `written_by` values whose pages never count as orphans. Presence decides: set to empty, every page counts. CSV. | free |
| `MEMRAIN_ORPHAN_EXCLUDE_EXTRA` | empty | Adds `written_by` values to that list. CSV. | free |

A ranking change is measured before it becomes a default. `memrain eval
--config-a '{"name":"a"}' --config-b '{"name":"b","env":{"MEMRAIN_TITLE_BOOST":"1.2"}}'`
applies a setting to the B side's queries only; see `docs/eval/PREREG-TEMPLATE.md`
for the sealed run that decides it and `docs/eval/BENCH-AND-PROMOTE.md` for the
search bench and lme-r.

`near_symbol` and `walk_depth` are **search-tool parameters**, not env vars —
pass them per call (`walk_depth` 1–2, capped at 2; inert unless `walk_depth > 0`
or `near_symbol` is set). They drive the structural call-graph expansion pass.

---

## 3. Agent-layer synthesis (cheap — Claude Haiku)

Opt-in synthesis chain (atoms → concepts → takes → grade → calibration) written
to the isolated `synth_*` store and read via `list_concepts` / `list_takes`.
Runs on Bedrock **Claude Haiku** (the utility tier — Amazon Nova was removed).
Cost is low but non-zero; all default OFF, so the brain is pure-retrieval unless
you opt in.

| Variable | Default | What it does | Cost |
|---|---|---|---|
| `MEMRAIN_RERANK` | off (`=1` on) | Two-pass rerank — reorders the top hybrid hits with one Claude Haiku call per search. The budget alternative to the paid Sonnet `MEMRAIN_GRAPH_RERANK`; near-identical ranking quality. No call is made when the top hit's title holds the query as a phrase or the vector and keyword arms both rank its page first. With the relational arm on, up to 3 relational pages go back to the head of the reranked window. | cheap (Haiku, ~$1–3/mo) |
| `MEMRAIN_OVERNIGHT` | on (`=0` off) | The main switch of Overnight insights. `0` stops every overnight step and each step keeps its own choice for later. It starts no step by itself: a step runs when its own switch is on, such as `MEMRAIN_REFLECTIONS`. Pages about people (`MEMRAIN_PEOPLE_SYNTH`) and Contradictions to check (`MEMRAIN_EDGE_CONTRADICTIONS`) are features of their own and are not stopped by it. The first start after the update from a release where every overnight step also needed `MEMRAIN_DREAM_SYNTHESIS` saves `0` here, and for those two features, when that switch was off. A start with `MEMRAIN_NO_DB_CONFIG=1`, which does not read what was saved, runs none of these steps unless the server environment itself sets `MEMRAIN_DREAM_SYNTHESIS=1` or `MEMRAIN_OVERNIGHT=1`. | **paid** through the steps it allows |
| `MEMRAIN_DREAM_SYNTHESIS` | off (`=1` on) | Topics and opinions: adds the Haiku synthesis chain (snippets, topic pages, opinions, their grading and the calibration profile) to quiet-hours cycle ticks only. Idempotent, count-capped. The overnight steps with a switch of their own, such as `MEMRAIN_REFLECTIONS`, do not need it. | cheap (Haiku) |
| `MEMRAIN_DREAM_SYNTHESIS_MAX_DOCS` | `25` | Max source docs fed per synthesis run. Code-only. | — |
| `MEMRAIN_DREAM_SYNTHESIS_MAX_CONCEPTS` | `30` | Max concepts produced per run. Code-only. | — |
| `MEMRAIN_DREAM_SYNTHESIS_MAX_TAKES` | `25` | Max takes produced per run. Code-only. | — |
| `MEMRAIN_DREAM_SYNTHESIS_MIN_GRADED` | `5` | Minimum graded takes before the run is considered complete. Code-only. | — |
| `MEMRAIN_GRADE_MIN_AGE_DAYS` | `182` | Minimum age a take must reach before it becomes eligible for grading — lets a take settle before it is judged. `0` disables the gate. Fail-loud on a negative value. Code-only. | free |
| `MEMRAIN_TAKE_EMBED` | off (`=1` on) | Embed each synthesized take so takes are semantically searchable; off leaves the take's embedding column NULL. Code-only. | cheap (embed) |
| `MEMRAIN_DREAM_INTERVAL_S` | `21600` (6h) | Maintenance-cycle interval. | free |
| `MEMRAIN_DREAM_STALE_DAYS` | `30` | Re-embed docs older than this many days during the cycle. | free |
| `MEMRAIN_UTILITY_MODEL` | `eu.anthropic.claude-haiku-5-5` | Overrides the Haiku utility-tier model id (intent classification, query expansion, rerank, synthesis, contextual blurbs, `skillify` drafts and `friction propose-fix`; `SKILLIFY_MODEL_ID` overrides the last two for a CLI run outside the container; compose does not pass it in). Use the per-feature keys below to move one call site. | cheap (Haiku) |
| `MEMRAIN_INTENT_LLM` | off (`=1` on) | Paid Haiku tie-break for queries the regex intent taxonomy cannot place. Off, intent classification makes no model call. Code-only. | cheap (Haiku) |
| `MEMRAIN_QUERY_EXPANSION` | off (`=1` on) | LLM query expansion: Haiku generates query variants for extra keyword passes, one model call per search. Off in every search mode; no measured gain. Code-only. | cheap (Haiku) |
| `MEMRAIN_EXPANSION_MODEL` | utility model | Model id for query expansion only. | cheap (Haiku) |
| `MEMRAIN_INTENT_MODEL` | utility model | Model id for the `MEMRAIN_INTENT_LLM` tie-break only. | cheap (Haiku) |
| `MEMRAIN_RERANK_MODEL` | utility model | Model id for the `MEMRAIN_RERANK` two-pass rerank only. | cheap (Haiku) |
| `MEMRAIN_RERANK_PROVIDER` | `haiku` | Which model the `MEMRAIN_RERANK` pass calls. `haiku`: the two-pass Haiku rerank. `bedrock`: a cross-encoder on the Bedrock Rerank API (`MEMRAIN_RERANK_BEDROCK_MODEL`), one fixed-price call per search with a deterministic order. Either way a failed or slow call, or one a run limit or the daily limit refuses, returns the hits unreranked and is written to the rerank failure audit; a client's own daily cap refuses the search instead. Anything else means `haiku`. Compare them first with `memrain eval --config-a '{"name":"haiku","rerank":true}' --config-b '{"name":"bedrock","rerank":true,"env":{"MEMRAIN_RERANK_PROVIDER":"bedrock"}}'`. Chosen in Admin → Features → Search quality, which also tests a call and applies at once. | cheap (`bedrock`: $1 per 1,000 searches with Amazon Rerank 1.0) |
| `MEMRAIN_RERANK_BEDROCK_MODEL` | `amazon.rerank-v1:0` | Rerank model for `MEMRAIN_RERANK_PROVIDER=bedrock`. Only Amazon Rerank is priced; another model is refused under a spend cap until it is priced in `MEMRAIN_PRICING_OVERRIDES`, and needs its own IAM grant. | cheap |
| `MEMRAIN_RERANK_REGION` | `eu-central-1` | AWS region of the Bedrock rerank call. Amazon Rerank 1.0 is not offered in eu-west-1, so it has its own region; the instance role allows the call only there (`bedrock_rerank_region` in terraform). | free |
| `MEMRAIN_CONCEPTS_MODEL` | utility model | Model id for concept synthesis only; `MEMRAIN_CONCEPTS_BUDGET_USD` prices the same model. | cheap (Haiku) |
| `MEMRAIN_WORTH_GATE` | on for takeaways (`=0` off, `=1` also for facts) | A cached Haiku verdict ("is this transcript worth synthesizing?") in front of the paid transcript consumers. It runs with the takeaways step (`MEMRAIN_REFLECTIONS`) and is paid from that step's own limit, at most about half a cent a night; `1` puts it in front of the conversation-facts backfill too. Fail-open: a judge error lets the transcript through. Code-only. | cheap (Haiku) |
| `MEMRAIN_SYNTH_PAGES` | on (`=0` off) | Mirrors synthesis atoms and concepts into pages. `0` keeps them in the `synth_*` tables only and disables atom-page retirement. Code-only. | free |
| `MEMRAIN_ATOMS_SINCE` | unset | ISO date or timestamp. When set, the `extract_atoms` phase reads only documents dated from then on (their content date, else the ingest time), so turning it on does not walk the whole corpus. A value that does not parse stops the phase with an error instead of reading everything. A source can also keep all its documents away from atom extraction: `memrain sources extract-atoms <id> off`. Code-only. | free |
| `MEMRAIN_LLM_MAX_INFLIGHT` | `4` | Bedrock chat calls one process runs at once; the rest wait. Code-only. | — |

Model ids resolve in `core/llm/resolve-model.ts`, in this order: the feature's
own key (`MEMRAIN_<FEATURE>_MODEL`), then the tier key (`MEMRAIN_UTILITY_MODEL` or
`MEMRAIN_FACTS_MODEL`), then the built-in default. An empty value falls through.

Atom extraction publishes a new completed source manifest only after the whole
response and required page writes have passed validation. Capped input/output,
malformed or duplicate atoms, and empty or below-half replacements of a prior
nonempty extraction are held. Only proven automatic pages from the previous
completed manifest can retire, with at most 100 attempts per phase. Source and
page versions are rechecked at each retirement; authored or ambiguous legacy
pages remain held. Retired pages keep their tombstones and version history,
and old `synth_atoms` rows remain stored. Concept synthesis filters older atoms
only when an authoritative completed manifest exists.

---

## 4. Paid opt-in Bedrock Sonnet slices

**The feature switches here make PAID Claude calls once they are on.** Each has
its own `*_BUDGET_USD` companion (default `1.0`), and a USD `BudgetTracker`
stops making calls once that budget is spent. The caps and price settings in the
same table call no model.

The Default column shows what applies when neither the server environment nor a
stored setting supplies a value. A new self-hosted AWS installation stores a few
values at its first start: `MEMRAIN_DAILY_BUDGET_USD=1.00`, and
`MEMRAIN_CHAT`, `MEMRAIN_CONNECTORS_ENABLED`, `MEMRAIN_DAEMONS` and
`MEMRAIN_LOOPS_REPLY_JUDGE` on. An account syncs only after you set it up. An
upgrade keeps your settings.

| Variable | Default | What it does | Cost |
|---|---|---|---|
| `MEMRAIN_THINK` | off | Enables `memrain think <q>` deep synthesis — **CLI-only**, does not fire on search. | **paid (Sonnet)** |
| `MEMRAIN_DAILY_BUDGET_USD` | off | Brain-wide daily USD cap over every paid call (all clients, cycle, jobs and CLI) in a UTC day, holds included. Blank is off; `0` refuses everything, and so does a value that is not an amount. A call whose cost cannot be counted (no database open, the limit unreadable, the hold not written) is refused too. A search still answers then, by words only or without the step that was refused, sends no other paid step, and says why (`search_notice`); a client's own daily cap refuses the search instead. The smallest counted cost is $0.000001. While this is blank, a model without a known price is allowed and its calls are listed on the Spend page with their cost unknown; with a limit it is refused. Refusals carry reason `daily_cap`. Suggested `1.00`. Allowlisted. | — |
| `MEMRAIN_PRICING_OVERRIDES` | unset | Prices that win over the built-in table, without waiting for a release: a JSON object of USD per 1M tokens keyed by part of a model id, for example `{"sonnet-5": {"input": 2.2, "output": 11}}`. Add `"long": {"threshold": 100000, "input": 0.55, "output": 2.75}` for a model that charges more for prompts above a size. The first key contained in the model id wins. A value that is not valid is refused when saved; in the server environment it is ignored with a warning and the built-in prices apply; one already stored that cannot be read refuses every paid call until it is corrected. Takes effect at the next restart. | free |
| `MEMRAIN_CYCLE_MAX_USD_PER_DAY` | off | Daily USD cap over calls made under a cycle phase. Same parsing as `MEMRAIN_DAILY_BUDGET_USD`. Suggested `0.30`. | — |
| `MEMRAIN_DAEMON_<NAME>_MAX_USD_PER_DAY` | per daemon (`connector_sync`: `5`) | Daily USD cap over one paid daemon's calls for every source (`<NAME>` upper-cased, e.g. `MEMRAIN_DAEMON_CONNECTOR_SYNC_MAX_USD_PER_DAY`). A `daemon_controls` row can lower it, never raise it; a row for one source adds that source's own day cap. A paid daemon does not run at all while `MEMRAIN_DAILY_BUDGET_USD` is unset. Code-only. | — |
| `MEMRAIN_DAEMON_<NAME>_MAX_USD_PER_RUN` | per daemon (off) | USD cap over one run of a paid daemon, held at each call's maximum cost. Same parsing; a control row can lower it. Code-only. | — |
| `MEMRAIN_SPEND_PATH_<PATH>_MAX_USD_PER_DAY` | off | Optional daily USD cap over one paid path that predates the spend wallet (`FACTS_EXTRACT`, `CONVERSATION_FACTS_BACKFILL`, `CONTEXTUAL_LLM`, `DEEP_SYNTH`). Their existing run caps are unchanged. A path whose call costs more than its hold is paused until `memrain spend resume <path>`; `memrain doctor` (`spend-wallet`) and the advisor report it. Code-only. | — |
| `MEMRAIN_CHAT` | off (`=1` on) | The admin **Ask** page: a question answered from the brain with numbered citations, by one `think` synthesis per answer over the operator's whole brain. Off, every send is answered `disabled` and no model is called. On, it also needs `MEMRAIN_DAILY_BUDGET_USD` (chat is a paid path added after the spend wallet). The model gets no tools and changes nothing; outside text reaches it only inside the external frame. | **paid (chat model)** |
| `MEMRAIN_CHAT_MODELS` | `eu.anthropic.claude-haiku-5-5` | Comma list of model ids the Ask page offers; the first is the default. A model without a price in `MODEL_PRICING` is left out, and so is one whose reserved answer output alone costs more than `MEMRAIN_CHAT_ANSWER_MAX_USD`. Set with `memrain config set`; not compose-allowlisted. | — |
| `MEMRAIN_CHAT_ANSWER_MAX_USD` | `0.02` | The most one answer may cost (the follow-up rewrite and the synthesis together). Held in the spend ledger before the first call and enforced on every call. Set with `memrain config set`; not compose-allowlisted. | — |
| `MEMRAIN_CHAT_ANSWER_MAX_USD_CAP` | `0.50` | Hard ceiling on `MEMRAIN_CHAT_ANSWER_MAX_USD`: a larger value is lowered to it. Set with `memrain config set`; not compose-allowlisted. | — |
| `MEMRAIN_CHAT_USER_DAY_USD` | `0.50` | One chat owner's UTC day. A send that would not fit is answered `budget` with no model call. Set with `memrain config set`; not compose-allowlisted. | — |
| `MEMRAIN_CHAT_RETENTION_DAYS` | `90` (`0` = keep forever) | Age past which the purge phase deletes chat messages, and the threads they leave empty. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_CHAT_SHARE` | off (`=1` on) | Share one Ask answer as a password link (`/s/<token>`) that works for 7 days. The page shows the answer text and the titles of its sources, never a page body; it is `noindex` and never cached, and five wrong passwords lock the link for 15 minutes. Only an answer that finished `ok` can be shared, and only by its owner, who can also end the link early. Links go with the answer: deleting the thread, retention and `memrain erase chat` take them. Off, `/s/` answers as before and no link can be made. Allowlisted. | free |
| `MEMRAIN_CHAT_TIMEOUT_MS` | `120000` | How long one answer may take before it is stopped and answered `timeout` (1000 to 540000; kept a minute under the 10-minute spend hold). Set with `memrain config set`; not compose-allowlisted. | — |
| `MEMRAIN_THINK_BUDGET_USD` | `1.0` | USD ceiling for `think`. `0` spends nothing. | — |
| `MEMRAIN_THINK_OUTPUT_TOKENS` | `4000` | Output-token cap for one `think` call. `think` returns structured JSON, so a cut-off answer is total loss rather than a shorter answer — raise this if answers come back incomplete. Clamped to 8000. Code-only. | — |
| `MEMRAIN_THINK_AUTO_ANCHOR` | on (`=0` off) | When a temporal question ("when did X change, is it still…") names no anchor, `think` derives candidate entity slugs from the question + retrieved pages and anchors on them. Temporal/knowledge-update intents only, fail-soft. A behavior toggle inside the `think` flow — no extra billable call beyond `think` itself. Code-only. | — |
| `MEMRAIN_RELATIONAL_LLM` | off | Sonnet fallback for `relational_recall` when the deterministic path finds nothing and planned no multi-hop chain; one call (plus at most one budget-checked retry on truncated output) that may return a single relation or a chain of up to 3 hops. | **paid (Sonnet)** |
| `MEMRAIN_RELATIONAL_LLM_BUDGET_USD` | `1.0` | USD ceiling for the relational arm. | — |
| `MEMRAIN_GRAPH_RERANK` | off | Sonnet rerank over graph-expanded candidates — **fires on every search**, so the highest-frequency paid path. Enable deliberately. | **paid (Sonnet)** |
| `MEMRAIN_GRAPH_RERANK_BUDGET_USD` | `1.0` | USD ceiling for graph rerank. | — |
| `MEMRAIN_DEEP_SYNTH` | off | Scheduled `think` over the top concepts during the cycle. It gathers only pages at trust tier `agent` or above, so outside text (connector, GitHub, webhook) stays out of its prompt. Each answer is saved as the page `synthesis/<question>` in the `MEMRAIN_REFLECTIONS_SOURCE` source and written again only when the notes it rests on changed; earlier answers stay in the page's versions. Saved questions are answered by `MEMRAIN_AUTO_THINK` only. | **paid (Sonnet)** |
| `MEMRAIN_DEEP_SYNTH_BUDGET_USD` | `1.0` | USD ceiling for deep-synth. `0` spends nothing. | — |
| `MEMRAIN_DEEP_SYNTH_MAX_QUESTIONS` | built-in | Cap on questions per deep-synth run. | — |
| `MEMRAIN_TAKE_ENSEMBLE` | off | N-judge Sonnet grading of takes whose single-pass verdict is borderline (confidence 0.6 to under 0.95). | **paid (Sonnet)** |
| `MEMRAIN_TAKE_ENSEMBLE_BUDGET_USD` | `1.0` | USD ceiling for the ensemble. | — |
| `MEMRAIN_TAKE_ENSEMBLE_JUDGES` | `3` | Judges per take. | — |
| `MEMRAIN_FACTS_EXTRACTION` | off | Conversation → structured facts extraction via Sonnet. A page whose frontmatter sets `facts_extraction: false` is left out, on write and in the backfill, until it is saved without that line. | **paid (Sonnet)** |
| `MEMRAIN_FACTS_BUDGET_USD` | `1.0` | USD ceiling for facts extraction. | — |
| `MEMRAIN_OWNER_ENTITY` | unset | Slug of the brain owner's entity page (e.g. `people/alice`). When set, a first-person claim the owner makes as `User` in a first-party transcript (Claude Code, Codex, ChatGPT, Claude.ai imports under `transcripts/`, or a `User:` turn in `extract-conversation-facts`) and that the extractor left without an entity is stored on this entity instead of being dropped. Diarised speakers ("Speaker 2") never map. Unset: no change. An invalid slug is ignored with one warning. | — |
| `MEMRAIN_FACTS_JUNK_FILTER` | on (`=0` off) | Drops extracted "facts" that are assistant plan narration ("Let me read the file"), narration about the conversation itself, or a provider spend/rate-limit error sentence. Three anchored patterns; a `commitment` is exempt from the narration one. | free |
| `MEMRAIN_FACTS_MAX_WINDOWS` | `1` | Extractor calls one long non-transcript page may get. `1` reads the first 12,000 characters, as before. Higher cuts the body at paragraph boundaries into 12,000-character windows, one call each under the same per-write ceiling (`MEMRAIN_FACTS_WRITE_BUDGET_USD`); the first window the ceiling refuses ends the run. A window the model declines (a refusal or a content filter) is read once more as two halves, at most two more calls under the same ceiling; a half still declined is skipped and logged as `model_declined` with its character range, never its text, and the rest of the page counts as read. Transcript pages are already split by the importer. Clamped to 20. Every window read cleanly is remembered by what was sent for it, so no run pays for it again: a run the ceiling stopped resumes at the first unread window, and an edit outside the text a window holds costs no call. | **paid (Sonnet)** per window |
| `MEMRAIN_THINK_QUOTE_VERIFY` | on (`=0` off) | Checks every quoted span of four or more words in a `think` answer against the evidence it was given: an exact match stays, a near match is repaired to the evidence's wording, anything else loses its quotes and is marked `[unverified]`. Deterministic, no model call. | free |
| `MEMRAIN_TIMEZONE` | unset | The brain's own time zone, an IANA name such as `Europe/Berlin` or `Asia/Kolkata`. It sets the clock for quiet hours and the nightly work (`MEMRAIN_QUIET_HOURS`), for "today" and page dates in answers, for the dates of chronicle events (unless `MEMRAIN_CHRONICLE_TZ` is set) and for the morning digest (unless `MEMRAIN_DIGEST_TIMEZONE` is set). Unset: quiet hours and the digest use Europe/Berlin, everything else UTC. Spending days are UTC days whatever it says. An invalid name is refused when saved. Applies without a restart; a change can repeat or skip one night's work. Set in Admin → Features → Time and quiet hours or with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_FACTS_MODEL` | `eu.anthropic.claude-sonnet-5-5` | Overrides the paid-tier Sonnet model id for the slices above. | **paid (Sonnet)** |
| `MEMRAIN_FACTS_EXTRACT_MODEL` | `MEMRAIN_FACTS_MODEL` | Model id for fact extraction only (on write, on demand and the conversation backfill). Set with `memrain config set`; not compose-allowlisted. | **paid (Sonnet)** |
| `MEMRAIN_THINK_MODEL` | `MEMRAIN_FACTS_MODEL` | Model id for `think` only. Set with `memrain config set`; not compose-allowlisted. | **paid (Sonnet)** |
| `MEMRAIN_DRIFT_MODEL` | `MEMRAIN_FACTS_MODEL` | Model id for the drift judge only (the cycle phase that checks whether a take's evidence still holds). Set with `memrain config set`; not compose-allowlisted. | **paid (Sonnet)** |
| `MEMRAIN_DEEP_MODEL` | unset (falls back to `MEMRAIN_FACTS_MODEL`) | Opt-in deeper model for scheduled deep-synth. Unset, deep-synth runs on the `MEMRAIN_FACTS_MODEL` model. Code-only. | **paid** |
| `MEMRAIN_CONCEPTS_BUDGET_USD` | `0.5` | USD ceiling for one `synthesize_concepts` run. Unlike the caps above this one is ALWAYS on — `maxConcepts` bounds the call count, not the spend, and the cycle passes no tracker of its own. Concepts refused by the ceiling keep their deterministic narrative. Code-only. | — |
| `MEMRAIN_REFLECTIONS` | off | `reflections` cycle phase: one budget-capped Sonnet pass over recent un-reflected transcripts writes cited `reflections/<topic-slug>` pages, giving the `patterns` phase a source to mine. Runs before `patterns`. When the model answers that nothing is worth reflecting on, the transcripts it was sent are not sent again until they are edited or the model changes; an answer with no JSON array gets one follow-up asking for it, and a second such answer, or an array with no usable entry, holds the transcripts back for 24 hours, doubling up to 7 days. Code-only. | **paid (Sonnet)** |
| `MEMRAIN_REFLECTIONS_BUDGET_USD` | `1.0` | USD ceiling for the reflections pass. Code-only. | — |
| `MEMRAIN_REFLECTIONS_LOOKBACK_DAYS` | `14` | How far back the pass scans for un-reflected transcripts. Code-only. | — |
| `MEMRAIN_REFLECTIONS_SOURCE` | unset | Unset, the reflections and patterns passes run over every source of the brain in turn, with one budget for the whole run and a different source first each night. Set it to a source id to keep both to that one. Scheduled deep synthesis saves its `synthesis/` pages in this source (`default` while unset). A page name belongs to one source, so pages generated in any other source end with that source's id. Set with `memrain config set`; not compose-allowlisted. | — |
| `MEMRAIN_REFLECTIONS_MAX_TRANSCRIPTS` | `20` | Max transcripts fed into one reflections pass. Code-only. | — |
| `MEMRAIN_PATTERNS` | off | `patterns` cycle phase: one budget-capped Sonnet pass mines recent `reflections/` pages for themes recurring across ≥`MIN_EVIDENCE` distinct reflections and writes one `patterns/<topic-slug>` page each (citing its evidence). The one synthesis phase that writes real pages; each source is mined on its own, never across sources. A pass makes no model call when no reflection was added or changed since the last run, or the last run ended under 6 hours ago; it then sizes itself from the last run's recorded cost and is skipped as `insufficient_cycle_budget`, before any spend, when the budget cannot fit `MIN_EVIDENCE` reflections. The record is the config row `patterns.last_run.<source>`; deleting it resets the gates. Code-only. | **paid (Sonnet)** |
| `MEMRAIN_PATTERNS_BUDGET_USD` | `1.0` | USD ceiling for the patterns pass. Code-only. | — |
| `MEMRAIN_PATTERNS_REFLECTION_PREFIX` | `reflections/` | Slug prefix the miner reads (kept in lockstep with what the reflections phase writes). Code-only. | — |
| `MEMRAIN_PATTERNS_MIN_EVIDENCE` | `3` | Minimum distinct reflections a theme must span before a pattern page is written. Code-only. | — |
| `MEMRAIN_PATTERNS_LOOKBACK_DAYS` | `30` | How far back the patterns pass reads reflections. Code-only. | — |
| `MEMRAIN_PATTERNS_MAX_REFLECTIONS` | `100` | Max reflections fed into one patterns pass. Code-only. | — |
| `MEMRAIN_AUTO_THINK` | off (`=1` on) | Answers to saved questions, overnight. Each question keeps one page, `synthesis/<question>`, which is written again only when something it reads changed, and for a question about now ("this week", "overdue") also on another day. You keep the list in the admin panel (Features, Overnight insights) or with `memrain standing`. The pages under `drafts/think/` from earlier releases stay as they are. Where this was on before the update that gave saved questions their own step, and Summaries of the main topics was off, the questions no step had answered wait until you choose Answer again, save them again, or switch this on anew. | **paid (Sonnet)** |
| `MEMRAIN_AUTO_THINK_QUESTIONS` | empty | The older way to name questions, split by commas. Each one is put on the list of saved questions once, when the step is on and the list has a free place; after that the list decides. Code-only. | — |
| `MEMRAIN_AUTO_THINK_MAX` | `5` | Most questions the model is asked in one night. A question whose notes did not change does not count. Code-only. | — |
| `MEMRAIN_AUTO_THINK_BUDGET_USD` | `2.0` | USD ceiling for one run, shared by all its questions. `0` is a real cap. Code-only. | — |
| `MEMRAIN_AUTO_THINK_COOLDOWN_HOURS` | `12` | Minimum hours before the same question is looked at again. `0` disables the wait. Code-only. | — |
| `MEMRAIN_DRIFT` | off (`=1` on) | `drift` cycle phase: takes (weight 0.3–0.85) whose source document was re-ingested after the take was made are judged against the new text, and the result is written to a `drift-reports/` page. Covers every source of the brain in turn. Code-only. | **paid (Sonnet)** |
| `MEMRAIN_DRIFT_BUDGET_USD` | `1.0` | USD ceiling for one drift run over all sources together. `0` is a real cap. Code-only. | — |
| `MEMRAIN_DRIFT_COOLDOWN_HOURS` | `12` | Minimum hours between drift runs per tenant. Code-only. | — |
| `MEMRAIN_DRIFT_MAX_CANDIDATES` | `12` | Max takes judged per run. Code-only. | — |
| `MEMRAIN_ENRICH_THIN` | off (`=1` on) | `enrich-thin` cycle phase: adds a section "Added overnight" to a few short real pages, written from their linked neighbours only (one Sonnet call per page, citations as wiki links). The page's own text and title stay as they are, and a page gets one addition. A page with nothing to add is asked about again only when it or a neighbour changed. Covers every source of the brain in turn. Code-only. | **paid (Sonnet)** |
| `MEMRAIN_ENRICH_THIN_BUDGET_USD` | `1.0` | USD ceiling for one run over all sources together. `0` is a real cap. Code-only. | — |
| `MEMRAIN_ENRICH_THIN_DAILY_USD` | `1.00` | USD ceiling for every enrich-thin run of one UTC day together, counted in the spend ledger (path `enrich-thin`). `0` spends nothing. Code-only. | — |
| `MEMRAIN_ENRICH_THIN_COOLDOWN_HOURS` | `12` | Minimum hours between runs per tenant. Code-only. | — |
| `MEMRAIN_ENRICH_THIN_MAX_PAGES` | `3` | Max pages rewritten per run. Code-only. | — |
| `MEMRAIN_ENRICH_THIN_THRESHOLD` | `400` | Body length (characters) under which a page counts as thin. Code-only. | — |
| `MEMRAIN_ENRICH_THIN_TYPES` | `person,company,concept,note` | Page types eligible for enrichment. CSV. Code-only. | — |
| `MEMRAIN_FACTS_WRITE_BUDGET_USD` | `0.25` | USD ceiling for one fact extraction, either the one a page write triggers when `MEMRAIN_FACTS_EXTRACTION` is on or an on-demand `extract_facts` call, including its one retry when the output is cut off. Code-only. | — |
| `MEMRAIN_AUTO_CHRONICLE` | off (`=1` on) | On an operator write of a conversation-shaped page (the owner's VoiceNotes recordings included), queue one `chronicle_extract` job that projects its events into the chronicle. The owner's own writes count as operator writes: a credential bound to the owner member, and the owner's VoiceNotes webhook. Public writes never trigger it. A calendar invite with a title, `start` and `end` costs no call: once it has ended it becomes one "Scheduled: <title>" event (when = start, who = attendees), and before that it is skipped; `chronicle_backfill` picks up invites that ended since. Connector calendar pages are left to the sync, which already writes their chronicle row. Two events of one page with the same people and summary on one day (two calls at different times) get separate event pages. Code-only. | **paid (Sonnet)** |
| `MEMRAIN_CHRONICLE_WRITE_BUDGET_USD` | `0.05` | USD ceiling for one page's chronicle extraction (also what `chronicle_backfill` quotes per page). Code-only. | — |
| `MEMRAIN_CHRONICLE_TZ` | `MEMRAIN_TIMEZONE`, else `UTC` | Time zone used to turn a chronicle event's time into a date. Code-only. | free |
| `MEMRAIN_TAKE_AUTO_RESOLVE` | off (`=1` on) | Lets a high-confidence ensemble verdict resolve a take instead of staying advisory. Never overwrites a human resolution. Code-only. | free (uses the ensemble's calls) |
| `MEMRAIN_PROBE_VERDICT_TTL_DAYS` | `30` | Days a cached contradiction-probe verdict is reused before the pair is judged again. Code-only. | — |
| `MEMRAIN_REMEDIATION_MAX_USD` | `1.0` | USD ceiling for one `memrain doctor --remediate` run (the re-embed and re-run jobs it queues). Code-only. | — |
| `MEMRAIN_PROBE_CONTRADICTIONS` | off | Latent-contradiction probe (mig 064): a paid cycle phase that caches LLM-suspected fact conflicts so `find_contradictions` can surface them. Paired candidates stay `source_id`-scoped (no cross-tenant pairing). Code-only. | **paid (Sonnet)** |
| `MEMRAIN_PROBE_CONTRADICTIONS_BUDGET_USD` | `1.0` | USD ceiling for the contradiction probe. `0` spends nothing. Code-only. | — |
| `MEMRAIN_EDGE_CONTRADICTIONS` | off (`=1` on) | `edge-contradictions` cycle phase: for pages with two or more live `works_at` or `located_at` links, the utility model judges which pairs cannot both hold now; such pairs go to a review list (the admin panel's To review page, or `memrain edge-contradictions list`). No edge is changed or removed; a judged pair is not judged again until its evidence changes. About $0.005 a page, at most 20 pages a run. Code-only. | **paid (Haiku)** |
| `MEMRAIN_EDGE_CONTRADICTIONS_DAILY_USD` | `0.25` | USD ceiling for the `edge-contradictions` phase per UTC day, counted in the spend ledger (path `edge-contradictions`). `0` spends nothing. Code-only. | — |
| `MEMRAIN_PEOPLE_SYNTH` | off (`=1` on) | `synthesize-people` cycle phase: writes a private page for each person the owner approved on the admin panel's To review page or with `memrain people approve` (candidates: people named in two or more of the owner's own mail or chat pages who have no page; `memrain people candidates`). Grounded in those pages only. Nothing is written without approval. About $0.02 a person, at most 5 a run. Code-only. | **paid (Sonnet)** |
| `MEMRAIN_PEOPLE_SYNTH_DAILY_USD` | `0.20` | USD ceiling for the `synthesize-people` phase per UTC day, counted in the spend ledger (path `people-synthesis`). `0` spends nothing. Code-only. | — |
| `MEMRAIN_PEOPLE_SYNTH_SOURCE` | unset | The source the people pages are written to. It must be a live source marked owner-only (`memrain sources owner-only <id> on`); any other value is refused when saved, and with none the phase writes nothing. Code-only. | free |
| `MEMRAIN_CONTRADICTIONS_MODEL` | `MEMRAIN_FACTS_MODEL` | Model id for the contradiction probe only. Set with `memrain config set`; not compose-allowlisted. | **paid (Sonnet)** |
| `MEMRAIN_FACTS_BACKFILL` | off | `conversation-facts-backfill` cycle phase: extracts facts from historical transcripts that predate on-write extraction. Synthesis-written pages (`reflections/`, `patterns/`) are excluded from the selector. No-ops unless set truthy. Code-only. | **paid (Sonnet)** |
| `MEMRAIN_FACTS_BACKFILL_BUDGET_USD` | `1.0` | Brain-wide USD ceiling for the backfill. `0` spends nothing. Code-only. | — |
| `MEMRAIN_BEDROCK_BATCH` | off | Send the `conversation-facts-backfill` extraction calls through Bedrock batch inference, billed at half the normal rate. A run collects up to 500 pages of requests, holds the batch's most possible cost (at the batch rate) against every daily cap, and sends them as one job once there are at least 100; the answers arrive within 24 hours and the next run applies them, booking the batch once on the day its hold was taken, at the price it was sent with, also when the price changes meanwhile, batching is off by then or another model is chosen. A run that was cancelled sends nothing. Requests the batch left unanswered, or answered without token counts, keep the most each of them can cost set aside for that UTC day and are not sent again before it ends; the Spend page says how many wait, and that the total is not complete. A batch Bedrock never confirmed is looked up on every run and given up after 25 hours; its pages then go out in a new batch under that day's limits. When Bedrock calls a batch finished but its answers do not arrive within a day, the Spend page says so and offers to send its requests again; it looks for the answers once more first and uses them if they are there. A job not ended 72 hours after it was sent is asked to stop, and what it read is still booked. Batches already sent are collected even after the setting is turned off: nothing more is sent then, and a page whose request is still in a batch waits for that answer instead of being read again at the normal rate. Fewer than 100 requests, or a budget too small for a whole batch, go the normal way on the next run. Needs `MEMRAIN_BEDROCK_BATCH_ROLE_ARN` and `MEMRAIN_BEDROCK_BATCH_BUCKET`: without them, or without a price for the model, the phase sends nothing and reports why. Page text sits in your own S3 bucket (encrypted) between the two runs and is deleted when the answers are read. The admin's Spend page (Half-price fact extraction) shows whether the role and bucket are set and every reason a batch cannot be sent, such as a run budget below the smallest batch. | **paid (Sonnet, batch rate)** |
| `MEMRAIN_BEDROCK_BATCH_ROLE_ARN` | unset | The IAM role Bedrock runs batch jobs as: terraform output `bedrock_batch_role_arn` (`bedrock_batch_enabled = true`). | free |
| `MEMRAIN_BEDROCK_BATCH_BUCKET` | unset | The S3 bucket that holds batch inputs and answers: terraform output `bedrock_batch_bucket`. | free |
| `MEMRAIN_BEDROCK_BATCH_PREFIX` | `bedrock-batch/` | Key prefix in that bucket; must match terraform output `bedrock_batch_prefix`, which the batch role is limited to. | free |
| `MEMRAIN_CONNECTOR_FACTS_MODEL` | `eu.anthropic.claude-haiku-5-5` | Model of the `connector-facts` cycle phase, which extracts facts from the mail, chat and meeting pages, and the documents, of the connector accounts that opted in. Off for every account until `memrain connectors facts <account-id> --enable --cap <usd> --apply` (refused unless `MEMRAIN_WRITE_GATE_ROWS=quarantine`, `MEMRAIN_DAILY_BUDGET_USD` is set and the account's source is not a calendar); each account spends under its own daily cap (at most $20), separate from its sync. Needs `MEMRAIN_FACTS_EXTRACTION`. The facts are private, HIGH notability only, written by `connector-facts:<account-id>`; `--forget --apply` forgets that account's rows only, after an export. A page that fails three times at the same body is not read again until it changes. Code-only. | **paid (Haiku)** |
| `MEMRAIN_CONTEXTUAL_RETRIEVAL` | off | **LLM-free** contextual-embed wrapper. ⚠️ Enabling it changes only *future* embeds — **run a full re-embed after enabling**, or the vector space becomes a mix of wrapped and unwrapped vectors and search quality degrades. | free (but forces re-embed) |
| `MEMRAIN_CONTEXTUAL_LLM` | off | **PAID per-chunk** contextual tier (Haiku): asks a utility model to write a short blurb situating EACH chunk within its whole document, replacing the deterministic synopsis before embedding. Fail-open — budget/errors fall back to the deterministic prefix. ⚠️ Same re-embed caveat as above; run `reindex --contextual` after enabling. | **paid (Haiku)** |
| `MEMRAIN_CONTEXTUAL_LLM_DOC_MAX_CHARS` | `60000` | How much of the document the contextual tier sends with each chunk: a window of about this many characters around the chunk. Clamped to 2000–300000. Set with `memrain config set`; not compose-allowlisted. | — |
| `MEMRAIN_CONTEXTUAL_LLM_BUDGET_USD` | `5.0` | USD ceiling for the per-chunk LLM tier. Shared across a whole `reindex --contextual` run; when spent mid-run, remaining chunks fall back to deterministic. A later `--force` re-run with more budget upgrades them. | — |
| `MEMRAIN_EMBED_MAX_INFLIGHT` | `4` | How many chunks an interactive write (`page_put`, `page_append`, `page_revert`, `page_restore`) situates and embeds at once, shared by every concurrent write in the process. Each chunk costs a contextual call and an embed; serially a page paid about 1.3 s per chunk. Sweeps, reindex and the cycle stay serial. `1` restores the old serial behaviour everywhere. Not the backfill's pool width (`MEMRAIN_EMBED_CONCURRENCY`), and not applied to query embeds. | — |
| `MEMRAIN_PAGE_MIRROR_SYNC` | `1` | Where a written page's search mirror is built. `1` (default): inline, before `page_put` / `page_append` return, which is where their latency goes. `0`: queued as a `page_mirror` job on the worker, so the write returns at once and search sees the page seconds later; the response carries `search_pending: true` and `search_job_id` instead of `search_indexed`, and a caller that must search straight away passes `wait_for_index: true`. `page_revert` and `page_restore` always mirror inline. | — |
| `MEMRAIN_LLM_TIMEOUT_MS` | per kind | Shared Bedrock request timeout for every call kind that has no knob of its own. A timeout ENDS the request (it used to only log a warning while the request ran on) and the spend wallet retries it with the other transient failures — up to 4 attempts with backoff, each holding its own worst case (a timed-out attempt keeps it for the rest of the UTC day), and none is sent when it would not fit the limit. Search-time steps (intent, expansion, rerank) make one attempt. | — |
| `MEMRAIN_LLM_UTILITY_TIMEOUT_MS` | `30000` | Timeout for utility-tier chat (Haiku): contextual chunk blurbs, reranking, query expansion, intent. | — |
| `MEMRAIN_LLM_REASONING_TIMEOUT_MS` | `120000` | Timeout for reasoning-tier chat (Sonnet). Longer by default so a long generation does not start failing now that the limit is enforced. | — |
| `MEMRAIN_EMBED_TIMEOUT_MS` | `10000` | Timeout for Titan embedding calls. | — |


> **Measured, not estimated** — a single-operator brain with
> `MEMRAIN_CONTEXTUAL_LLM=1`, 30 days to 2026-09-08: the utility tier booked
> **$12.12 over 1924 calls**, and **970 of those calls ($9.83) landed inside a
> `page_put` window** — i.e. eight dollars in ten are spent wrapping chunks
> while the caller waits. `page_put` averaged **33 s** that week (worst 116 s),
> against **2 cents** for every Titan embedding in the same period. The wrapper
> is on the write path and synchronous: one Haiku call per chunk, per write.
> Turn it off and writes drop to seconds; measure `eval-probe`'s hit rate
> before and after rather than guessing at the quality it buys.

---

## 5. Auth & source scoping

| Variable | Default | What it does | Cost |
|---|---|---|---|
| `MEMRAIN_TENANT_FAIL_CLOSED` | off (`=1` on) | When on, an authenticated PUBLIC principal with no source grant reads/writes **nothing** instead of the redacted whole brain. The static bearer (no `authInfo`) is unaffected. The tools that write pages, tags, facts and takes, and `POST /ingest`, refuse a principal with no write source either way. Flip once a real remote OAuth client with a grant exists. | free |
| `MEMRAIN_OPERATOR` | unset (falls back to `USER`, then `cli`) | Name recorded as the actor on grant changes made with `memrain auth rescope-client`. Audit data only; it grants nothing. A self-chosen label, not an authenticated identity. | free |
| `MEMRAIN_PUBLIC_WRITE` | `0` | When `1`, the public `/mcp` path may call the constructive write tools (`index`, `page_put`, `page_append`, `add_fact`, `add_timeline_event`, `add_tag`, `link`). Destructive ops + privacy-sensitive reads stay internal-only regardless. The static bearer is permanent, so anyone holding it can then write; prefer scoped PATs or OAuth clients for writers. | free |
| `MEMRAIN_ASSUME_PUBLIC` | off (`=1` on) | Treat every HTTP request as public ingress. Public detection otherwise keys on the `Cf-Connecting-Ip` header a Cloudflare Tunnel injects; behind another proxy that does not add it, set this (or inject the header) or remote callers are judged as internal peers. Allowlisted. | free |
| `MEMRAIN_HTTP_CORS_ORIGIN` | unset (no cross-origin) | CSV of browser origins allowed to call Memrain cross-origin. Unset denies every cross-origin request. Allowlisted. | free |
| `MEMRAIN_MCP_RATE_LIMIT_PER_TOKEN_PER_MINUTE` | unset (off) | Per-credential cap on `/mcp` requests per minute, applied after authentication, on top of the per-IP limiter. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_PUBLIC_AUTH` | unset | `oauth`: public requests have no static bearer; a missing or unknown credential gets 401 with the resource-metadata challenge, and OAuth tokens and personal access tokens are verified as usual. Refuses to start with `MEMRAIN_PUBLIC_BEARER` also set; any other value is refused. Environment only: set it in the host `.env`, which compose passes through and which makes `fetch-secrets.sh` skip the bearer. | free |
| `MEMRAIN_REQUIRE_MEMBER` | off (`=1` on) | Refuse a credential that is not bound to a member on `/mcp` and `/ingest`. Environment only. | free |
| config `access.serves` | unset (derived) | `several` makes the brain refuse reads to keys bound to no member. A database moved over from Memrain Pro may carry it; Lite holds one member and never sets it. Owner-only sources are closed to every key but the owner's either way. Set in the `config` table on the brain host. | free |
| config `access.owner_member` | unset | The member whose keys read as the brain owner. Set with `memrain member owner <id>`. | free |
| config `access.folder_rules_enabled` | unset (off) | `1` enforces stored folder read rules on every key and the admin panel. Only a database moved over from Memrain Pro can have rules or this flag; Lite writes neither. `memrain access rule list` shows the rules and `memrain access rule rm` removes them. The operator CLI reads everything. | free |
| config `access.owner_reads_restricted` | unset (off) | `1` lets the owner's keys and the admin panel pass every folder rule. Set in Memrain Pro; Lite reads it and has no command to change it. | free |
| config `access.owner_reads_members` | unset (off) | `1` lets the owner's keys and the admin panel read other members' personal sources in a database moved over from Memrain Pro. Set in Pro; Lite reads it and has no command to change it. The operator CLI reads everything either way. | free |
| `MEMRAIN_TENANT_ID` | unset | Meant for a wrapped, multi-tenant deployment this build does not support. Set to anything non-blank, every entry point refuses to start. Environment only. | free |
| `MEMRAIN_CONTROL_URL` | unset | As `MEMRAIN_TENANT_ID`: set to anything non-blank, every entry point refuses to start. Environment only; `memrain config set` refuses to store it. | free |
| `MEMRAIN_STAY_SIGNED_IN_DAYS` | unset (12 hours; 1 to 30 days) | How many days you stay signed in to the admin panel, 1 to 30. Unset, a sign-in with a passkey lasts 12 hours. A sign-in with the bootstrap token lasts 24 hours and one with a magic link 7 days; this setting only makes those shorter. Lowering it ends older sign-ins. What asks for your passkey again keeps asking, whatever is set here. A restart of the server signs you out too. Edited in System → Security, with a passkey confirmation; applies at once. | free |
| `MEMRAIN_ONBOARD_IMPORT_MAX_USD` | `1` | The spend ceiling, in USD, of one onboarding import. Environment only. | per import |
| `MEMRAIN_PUBLIC_READ_BODIES` | off (redacted) | When on, public reads return full page bodies instead of redacted snippets. Leave off on a shared brain. The public bearer then counts as another reader: scheduled synthesis leaves private facts out, and pages built from them earlier stay closed to it. Code-only. | free |
| `MEMRAIN_HTTP_TRUST_PROXY` | off (`=1` on) | Let every header-keyed rate limiter fall back to `X-Forwarded-For` (first hop) then `X-Real-IP` when `Cf-Connecting-Ip` is absent. Both are attacker-controlled unless a trusted reverse proxy overwrites them, and a spoofable key is worse than none — the caller rotates values and mints a fresh bucket per request. Off, an unattributable caller is not metered per-IP at all. Turn on ONLY behind a proxy that terminates the client connection and rewrites those headers itself. Only the proxy may reach the port: any other device that can may choose its own address. On, the admin same-origin check also takes the browser's scheme from `X-Forwarded-Proto` for a host `MEMRAIN_PUBLIC_URL` does not name, so the proxy must send the right value or leave it out. | free |
| `MEMRAIN_ADMIN_BOOTSTRAP` | unset | Admin-panel bootstrap token consumed by `serve.ts` at start. Must be 32+ chars from `[A-Za-z0-9_-]` or the server refuses to boot; unset ⇒ an ephemeral per-run token, printed only when stderr is an interactive terminal. Docker and systemd do not print it. | free |
| `MEMRAIN_ENABLE_DCR` | off (`=1` on) | Dynamic Client Registration. Default OFF: `POST /register` returns 404 and discovery omits `registration_endpoint`, so no one can self-register a client — an operator creates clients via `memrain auth register-client`. When on, a self-registered client gets the `authorization_code` grant (`client_credentials` is refused). **That grant only carries operator consent when `/authorize` is gated on a logged-in operator, so the server refuses to boot with DCR on unless `MEMRAIN_OAUTH_REQUIRE_LOGIN=1` (with `MEMRAIN_ADMIN_BOOTSTRAP`) or the explicit `MEMRAIN_ENABLE_DCR_INSECURE=1` is also set.** Turn on only if a client must self-register. | free |
| `MEMRAIN_ENABLE_DCR_INSECURE` | off (`=1` on) | Also let self-registered clients request the `client_credentials` grant, which mints a token WITHOUT the `/authorize` consent step. Implies `MEMRAIN_ENABLE_DCR`, and acknowledges that an unauthenticated caller can obtain a default-tenant token with no operator in the loop (satisfies the DCR boot check without `MEMRAIN_OAUTH_REQUIRE_LOGIN`). Leave off unless a trusted machine-to-machine client must self-register — prefer `memrain auth register-client` instead. | free |
| `MEMRAIN_OAUTH_REQUIRE_LOGIN` | on (`=0` off) | Owner approval for every new agent sign-in: `GET /authorize` issues a code only to a signed-in operator who approved that exact request in the dashboard. `=0` auto-approves (and then refuses public client-mode clients). Tokens already issued keep working either way. Without `MEMRAIN_ADMIN_BOOTSTRAP` the admin token changes on every restart. | free |
| `MEMRAIN_OAUTH_REFRESH_REUSE_REVOKE` | off (`=1` on) | What happens when a client presents a refresh token it already rotated more than 60 seconds ago. Off (default): the request is refused with `invalid_grant` and logged as `[oauth] refresh token reuse`, and the session keeps working. On: every live access and refresh token of that sign-in is also deleted, so both holders must sign in again. Turn on once the logs show no legitimate client replays late. | free |
| `MEMRAIN_PUBLIC_URL` | unset (request host) | External base URL (Cloudflare tunnel origin). When set, the OAuth discovery document + issuer advertise this `https://…` origin so a cloud MCP client auto-configures against the real host. Set it behind any TLS-terminating proxy: unset, the issuer comes from the request (`http://…` there), and the RFC 8707 `resource` check at `/authorize` and `/token` refuses a client's `https://` connector URL with `invalid_target`. `serve` warns at boot when OAuth is on and it is unset. Passkey sign-in for the admin panel needs it too: the passkey is bound to its hostname, and without an `https://` value the panel offers the bootstrap login only. | free |
| `MEMRAIN_HOT_MEMORY_META` | off (`=1` on) | Attach recent facts as `_meta.brain_hot_memory` on successful MCP tool responses from an unscoped operator. Excludes public, tenant-scoped, and admin-panel calls. Disabled by default; independent of the `hot_memory` tool. | free |
| `MEMRAIN_DOCTOR_PER_SOURCE` | off (`=1` on) | Makes `doctor` WARN per-source (per-tenant) when a single source has chunks but zero embeddings. | free |
| `MEMRAIN_REQUEST_LOG_CALLERS` | off (`=1` on) | Keep where each app's call came from, in `mcp_request_log`: the address, the kind of address and the name the app gives itself. For calls to `/mcp` and `/ingest` and for incoming webhooks; never for the panel. The address is read from the connection backwards (the stock tunnel, the stock Caddy, or, with `MEMRAIN_HTTP_TRUST_PROXY=1`, one proxy on the same machine or container network); when it is not certain it is kept as unknown, without an address. Shown in Admin → Apps and keys and in the list of app calls, never in an app's answer, an alert or an export. Kept as long as the calls are; turning it off, in Admin or with `memrain config set`, counts at once and empties what was kept. Turning it on with `memrain config set` applies after a restart. Changed in the environment, it applies after a restart and the nightly cleanup does the emptying. | free |
| `MEMRAIN_REQUEST_LOG_DB` | off (`=1` on) | Also write calls without a credential (the shared bearer, internal callers) to `mcp_request_log`. Calls with an OAuth or personal access token and admin-panel tool calls are written whatever this says. Code-only. | free |
| `MEMRAIN_REQUEST_LOG_RETENTION_DAYS` | 180 (`0` = keep forever; 7 to 36500) | Days of rows kept in `mcp_request_log`. The cycle's purge phase deletes older rows in batches of 5000, at most 500,000 per cycle. Under 180 the comparison periods on System → Status thin out; under 90 the 90-day chart and the idle-client check in `doctor` lose data. 1 to 6 are raised to 7 and anything above 36500 is lowered to it; any other value that is not a whole number falls back to 180 with a warning. | free |
| `MEMRAIN_LOG_REQUESTS` | off | Emit redacted per-request MCP param logs to stderr. Nothing is logged unless set. Code-only. | free |
| `MEMRAIN_DEPLOYMENT_IDENTITY` | unset | One line on what this brain is (for example "Alice's notes on the billing service"). Appended to the MCP `initialize` instructions as a `Deployment:` paragraph after Memrain's built-in operating contract. Trimmed and capped at 2000 characters. Served to **every** caller, public ingress included: public-facing prose only, never a secret. | free |
| `MEMRAIN_MCP_INSTRUCTIONS` | unset | Extra operator guidance appended after the deployment identity in the `initialize` instructions (for example where meeting notes belong). Trimmed and capped at 2000 characters. Served to every caller, public ingress included, so it must not hold secrets. | free |
| `MEMRAIN_MCP_LENIENT_ARGS` | off | MCP calls that pass an argument the tool does not declare are refused with `invalid_params` and a did-you-mean hint. `=1` accepts and ignores unknown arguments again: a temporary escape for an old client, since a misspelled key is then dropped without an error. | free |
| `MEMRAIN_MCP_FORCE_SURFACE` | unset (off) | Incident switch: `starter` or `verbs` narrows `tools/list` and `tools/call` for every `/mcp` connection, the operator and public bearers included, to that surface (see `memrain auth` tool surfaces). It only narrows: a credential already on a narrower surface keeps it, and `full`, unset or an unknown value (warned once) change nothing. The local CLI and the admin panel are not affected. Environment only: a `memrain config` row is ignored. Read on every request, but the container sees `.env` only when it starts: set it in `/opt/memrain/.env` and run `bash deploy/deploy.sh` (or recreate the memrain container); to lift it, remove the line and do the same. | free |
| `MEMRAIN_MCP_TOOL_PACKS` | on (`off` to disable) | Tool packs: `tools/list` shows the core tools, and an agent adds a pack (code, takes, graph, chronicle, ontology, ops) with `request_tools`, which keeps the listing under the session context budget. Packs only change what is listed; every tool a credential's grant allows stays callable by name. Each credential keeps its own loaded packs in memory for 24 hours without a request; a restart drops them. `off` (also `0` or `false`) is the rollback switch: `tools/list` shows every callable tool again, `request_tools` is refused and `initialize` stops advertising `tools.listChanged`. Once the full list is over the budget, the server warns about it once while off. Read on every request; set it with `memrain config set MEMRAIN_MCP_TOOL_PACKS off` and restart. See [TOOLS.md](TOOLS.md#tool-packs). | free |
| `MEMRAIN_MCP_MAX_RESULT_BYTES` | `4194304` (4 MiB) | Maximum serialized UTF-8 tool-result bytes for `page_list`, `page_versions`, `get_chunks`, `graph_*` and `find_orphans`, measured after redaction, including JSON escaping and metadata. Oversized results return `result_too_large` with pagination/projection advice; stored content is unchanged. Positive safe integer; empty or invalid values use the default. Existing errors and the refusal envelope are exempt. Runtime config takes effect on restart. | free |

### Agent jobs and skill optimization

Both are off unless switched on, and both run under a per-run dollar ceiling.

| Variable | Default | What it does | Cost |
|---|---|---|---|
| `MEMRAIN_AGENT_ENABLED` | off (`=1` on) | Registers the `subagent` job kind: a read-only research agent (`memrain agent run`) that uses Memrain's read tools and writes nothing. Set with `memrain config set`; not compose-allowlisted. | **paid (Sonnet)** |
| `MEMRAIN_AGENT_TENANT_ENABLED` | off (`=1` on) | Also lets OAuth clients holding the `agent` scope queue jobs with `submit_agent` / `get_agent_job`, run under the submitter's grant and daily budget. Needs `MEMRAIN_AGENT_ENABLED=1`. Set with `memrain config set`; not compose-allowlisted. | **paid (Sonnet)** |
| `MEMRAIN_AGENT_MAX_USD` | `0.25` | Per-job ceiling; a job's own `max_usd` is clamped to it. Set with `memrain config set`; not compose-allowlisted. | — |
| `MEMRAIN_SKILLOPT_ENABLED` | off (`=1` on) | Enables `memrain skillopt eval`, which scores skill routing on the pack benchmark. Set with `memrain config set`; not compose-allowlisted. | **paid (Haiku)** |
| `MEMRAIN_SKILLOPT_MAX_USD` | `0.25` | Per-run ceiling; `--max-usd` can lower it, not raise it. Set with `memrain config set`; not compose-allowlisted. | — |
| `MEMRAIN_SKILLS_DIR` | `deploy/skills` (compose: `/skills`) | Skill pack served by `list_skills` / `get_skill` and linted by `memrain skillpack lint`. Allowlisted. | free |

Skills in this directory can also opt into MCP prompts with top-level
`prompt: true` frontmatter. Four bundled read-only skills opt in: `query`,
`connect-client`, `cross-modal-review` and `daily-task-prep`.
The caller must be able to use `list_skills`, `get_skill` and every tool the
skill declares. Public callers cannot list or retrieve prompts. The existing
path containment, symlink and 256 KiB file-size checks apply. A prompt returns
literal Markdown; it accepts no arguments and runs no tools or models.
See [the prompt API](../deploy/memrain/docs/API.md#promptslist-and-promptsget).

### Source scope contract

Every read path takes the caller's source scope as `sourceIds`, and its four
shapes mean different things:

| `sourceIds` | Who | Reads |
|---|---|---|
| `undefined` | the local CLI, the internal token, the operator | the whole brain — no predicate at all (unqualified searches narrow to federated sources first, see below). In a database moved over from Memrain Pro the internal token and the admin panel read as the owner, so its folder rules apply and other people's own sources are left out; the CLI on the brain host reads everything |
| `[]` | an authenticated caller granted nothing | **nothing** |
| `[NO_SOURCE_SENTINEL]` | the write-side floor; a read helper that meets it treats it as `[]` | nothing (same as `[]`) |
| `['a', 'b']` | a scoped or federated grant | only those sources |

Folding `[]` into `undefined` is the bug shape: it hands the caller with no
grant strictly more than a caller with a narrow one. The rule is therefore:

> **Never test a source list with `x && x.length`.** Test `!== undefined`, or
> build the SQL through the helper below.

`deploy/memrain/src/core/source-scope.ts` is the one reading of that contract:

- **`isNoGrant(scope)`** — true for `[]` or a sentinel-only list. Use it to
  return early before doing paid or expensive work: `hybridSearch` returns no
  rows before embedding the query or touching the cache, so an empty grant costs
  nothing.
- **`andSourceScope(col, scope, params)`** — the SQL fragment for a read. It
  returns `""` when unscoped (so the operator's SQL text is byte-identical),
  ` AND FALSE` for an empty grant or a sentinel-only list (never a lookup of the
  sentinel id — `registerSource` refuses that id), and ` AND <col> = ANY($n::text[])` otherwise,
  pushing the bound array onto `params` only when it emits a predicate. The
  column must be a plain `column` or `alias.column` identifier.
- **`normalizeScope(scope)`** — cleans a list for a bound array (drops blanks,
  dedupes) while keeping `undefined` unscoped and `[]` empty. Use it instead of a
  local normaliser; a local one that returns `undefined` for an empty list is the
  bug shape.
- **`normalizeSourceFilterParam(value)`** — for a USER-supplied filter only (a
  CLI flag, a bench fixture): an empty or blank list means "no filter given" and
  becomes `undefined`. Never pass an auth-derived scope through it.

Three tests hold the contract in place:

- `deploy/memrain/tests/source_scope_pattern_ratchet.test.ts` scans
  `deploy/memrain/src` (comments stripped) for the collapsing
  `sourceIds && sourceIds.length` shape, its `Array.isArray(x) && x.length` form,
  and normalisers that map an empty list to `undefined`, under any
  `source(s)`/`sourceId(s)` name, and fails on any hit. A second case proves the pattern still matches a probe,
  so the ratchet cannot pass by matching nothing.
- `deploy/memrain/tests/operator_scope_parity.test.ts` proves the operator's reads
  did not move. It seeds a fixed two-tenant brain, runs 46 read tools UNSCOPED
  through `dispatchTool`, and compares the SQL text, bound params and response of
  each with `deploy/memrain/tests/fixtures/operator_scope_parity.json`
  (timestamps, latencies and float tails beyond six decimals are scrubbed). When
  an operator-visible change is intended, re-record deliberately and review
  the fixture diff line by line before accepting it:

  ```bash
  cd deploy/memrain
  MEMRAIN_RECORD_OPERATOR_PARITY=1 bun test tests/operator_scope_parity.test.ts
  git diff tests/fixtures/operator_scope_parity.json
  ```

  Any diff you did not intend is a regression in the operator path, not a
  fixture to refresh.
- `deploy/memrain/tests/tenant_isolation_matrix.test.ts` gives every MCP operation
  a row in `deploy/memrain/tests/fixtures/tenant_isolation_matrix.ts` (`isolated`,
  `brainwide`, `operator_only`, `write`, or `skip` with the suite that owns it)
  and fails when an operation has none. Each `isolated` read must first show
  the operator a second tenant's data (otherwise the row is vacuous and fails),
  then must not show it to a scoped, a federated or a no-grant caller.

### Federated sources

Every source carries a `federated` flag (migration 195). A read that names no
source, from a caller whose grant names none (the operator, the CLI, `memrain
eval`, a key with `read_sources` null), reads the `default` source plus the
federated sources only. That holds for `search`, `query`, `recall`, `think`,
`context_pack`, `volunteer_context`, `page_list` and `find_experts`, and for
`memrain search` and `memrain eval`. A source that is not federated is reached
only by:

- an explicit `source_ids` on `search`, `query` or `page_list`;
- a token or client grant that lists it (grants are never changed by the flag);
- a code filter on `search` or `query` (`lang`, `near_symbol`, `symbol_kind`);
- the code tools (`code_def`, `code_refs`, `code_callers`, `code_callees`,
  `code_blast`, `code_flow`), which read every source in the caller's grant.

A source registered with `--kind code` starts unfederated, so its chunks stay
out of ordinary search; every other kind starts federated, so connectors and
note sources read as before. Migration 195 left every existing source
federated except code sources (kind `code`, and `repo-source-code`).
Re-registering a source keeps its flag. Change it on the brain host:

```bash
memrain sources unfederate repo-source-code   # only grants, source_ids and code tools reach it
memrain sources federate repo-source-code     # unscoped reads reach it again
memrain sources list                          # each row shows "federated"
```

When every source is federated, an unscoped read keeps the `undefined` scope
and its SQL is unchanged. Otherwise the scope becomes the list of federated
sources, and like every source list it leaves out documents no source owns
(`source_id` NULL).

Hybrid search honours the contract end to end: query-cache keys for `[]` differ
from the unscoped key, both hydration passes are scoped, and the identifier,
relational, structural and alias-hop arms read nothing for an empty grant. The
final hydration pass also applies the visibility filter, so a soft-deleted,
archived or quarantined page no longer surfaces as a structural neighbour. The
core readers and MCP dispatch hold the same contract;
`tests/tenant_isolation_matrix.test.ts` drives every tool with no grant and with
an empty one.

The same split governs writes. A page's derived rows — links, mentions, typed
and verb edges, the extraction watermark, fence-derived facts — carry the
**page's** source, not the caller's, so an unscoped operator write cannot
re-home a tenant's projections into `default`. `page_put` does this; the
`page_append`, `page_revert` and `page_restore` paths still carry the caller's
source (RM-01 Release B).

### Running more than one source

A source is the tenancy unit: it owns writes, and a client's read set is a union
of sources. Nothing below is on by default: a brain with only unscoped
operator keys reads and writes everything.

```bash
# 1. One source per agent or machine.
memrain sources register alice --kind other --path-prefix tenant:alice

# 2. One OAuth client per source. --source is the WRITE authority;
#    --federated-read is the read union (list only what this client may see).
memrain auth register-client alice-laptop \
  --scopes 'read write' --source alice --federated-read alice

# 3. Optional daily ceiling, in USD, enforced across every paid op.
memrain auth set-budget <client_id|token_name|enrollment_id> 2.00 # 'none' removes it
```

A cap can sit on an OAuth client, a personal access token (by name) or an
enrollment. To see where the money went, run `memrain spend [--days N]` (default
7) or call `GET /admin/api/spend/report?days=N`: spend by model, feature and
spender (OAuth clients, personal access tokens, enrollments), plus the
unpriced models and the calls that failed before the provider reported usage.

Print the client's own view any time with the `whoami` tool: it returns the
`write_source` and the `read_sources` the token actually carries.

What a scoped client can reach, and what it cannot:

| Surface | Scoped client sees |
|---|---|
| `search`, `page_get`, `page_list`, `recall`, `think` | its own read set only |
| `add_tag` on another tenant's slug | the same "not found" as a slug nobody holds — no existence oracle |
| an enrollment code | single-use, expiring; binds the grant to one source |
| `index` / `page_put` onto another tenant's path | refused (`permission_denied`) |
| `get_brain_identity` counters | its own read set; `sources` is the size of that set |
| `run_doctor`, `stats`, `get_status_snapshot` (whole brain) | refused — operator-only |
| `sources_list` | only the sources its grant covers |
| `purge_deleted_pages` | needs the `admin` scope, recorded deliberately |

A deleted page stays restorable for 30 days (720 hours) before the cycle's
purge phase removes it for good, with its versions, aliases, links, timeline
rows, `raw_data`, `tags` and the redirects that pointed at it. Indexed
documents, which can be re-read from their files, keep a 72-hour window.
`purge_deleted_pages` without `older_than_hours` uses the same 720 hours and
reports the cutoff it applied as `ttl_hours`; pass `older_than_hours` to purge
sooner, for example after a leaked secret.

The purge also retires the facts written on each page it removes: facts in
the page's source that name it as their source page, and any of the page's
own `## Facts` rows still on file (`page_delete` already retires those, and a
restore brings them back, so they are not in a receipt). Every such fact is
retired, even when another page states the same claim: that page holds its
own fact row, which stays live. Retired facts keep their
row with `forgotten_cause = 'purge'` and drop out of every read, so a later
page on the same slug starts without them. The result reports the count as
`facts_retired`; a dry run reports how many would go. Each purged page that
retired facts leaves a row in `fact_purge_receipts` with the retired
`fact_ids`. To undo one, clear the tombstone on exactly those ids:

```sql
UPDATE entity_facts
   SET forgotten_at = NULL, forgotten_cause = NULL, forgotten_reason = NULL
 WHERE forgotten_cause = 'purge'
   AND id IN (SELECT unnest(fact_ids) FROM fact_purge_receipts WHERE id = <receipt id>);
```

Restored facts show in recall again at once, still naming the purged page as
their source.

Facts about a purged page go too when their own source page does not survive
either: a fact whose entity is the page and whose source page is gone is
retired. A fact about the page that names no source page was stated directly
and stays, as do ontology observations (a `dimension` such as employer or
location) and facts another surviving page holds.

What synthesis derived from a purged page or document goes in the same
transaction, since none of it has a foreign key to its source: the atoms and
takes distilled from it, the atom pages published from it, and the
contradiction rows that snapshot a retired fact or take. A concept narrated
over a purged atom is rebuilt from the members it keeps, with a deterministic
narrative and its member hash cleared so the next concepts run narrates it
again; a concept left with no live member is retired and its page hidden, and
it comes back once live atoms carry the tag again. Atom and concept pages
someone edited keep their text. The result reports these counts as
`synthesis`.

`purge_deleted_pages` with named `slugs` is the owner's purge of those pages:
it also records the content hash of each page and of every version it kept in
`page_purges` (reported as `tombstoned`). A write of that content under any
slug of the same source is then refused (`invalid_params`), so a connector
resync, a re-import or a restored snapshot cannot bring the text back; a
connector holds the one item and syncs the rest. An import does not bring the
item back with a changed text either, at its old address or a new one. The TTL
purge leaves no tombstone. Allow again, under Deleted for good in the panel, or
`memrain unpurge <slug> [--source ID]` lets the page in again.

`reindex --reconcile-deletes` soft-deletes documents whose file is gone. It
refuses when the vault root is missing or not a directory, and when more than
50 documents, or more than a quarter of the live documents under the root
(and more than one), would go; pass
`--allow-mass-delete` after checking the count and the sample paths in the refusal.

### Enrollment-mode connectors

A connector in `client` mode (the default) takes its source from the client
row: `claude-alice` writes to source `alice` with no code to enter. Here the
client secret is the credential; keep it like a password.

An **enrollment-mode** client binds the grant to a source at the moment of
sign-in instead, through a one-time code. Use it when one connector has to
serve sign-ins that should land in different sources, or when a sign-in must
finish without an operator session in that browser.

```bash
# 1. A source for the sign-in.
memrain sources register alice --kind other --path-prefix tenant:alice

# 2. One connector in enrollment mode.
memrain auth register-client shared-connector --tenant-mode enrollment \
  --scopes 'read write' --source default \
  --redirect-uris 'https://claude.ai/api/mcp/auth_callback,https://claude.com/api/mcp/auth_callback'

# 3. One code bound to that source. Printed ONCE.
memrain auth enroll alice --label alice --client <client_id> --ttl 7d
```

At **Connect**, the browser asks for the enrollment code; from then on the
sessions, and every refresh after them, are pinned to that source.

**In enrollment mode the code is the credential; the client secret is not.**
A browser client (registered with `--redirect-uris`) has no
`client_credentials` grant, so the secret alone mints nothing: `/authorize`
shows the code form and stops there. Check the grant list with
`memrain auth list-clients`.

`memrain auth enrollments [--client <client_id>]` lists what was issued (never
the codes). `memrain auth revoke-enrollment <id>` kills a code that has not been
used; `memrain auth revoke-grant <id>` cuts off a sign-in that already redeemed
its code and deletes that grant's tokens, while every other sign-in on the
connector keeps working. `memrain auth enroll --replaces <id>` issues a new code
for the same grant, keeping its source, read set, spend key and daily cap. A
code is single-use, expires (7 days by default), and a wrong, used, expired or
revoked code all fail identically so the form cannot be used to probe.

**Budgets are per enrollment.** A token redeemed from an enrollment code spends
under that enrollment, and `memrain auth set-budget <enrollment_id> <usd>` caps
it. Without such a cap, the connector's `budget_usd_per_day` applies to each
enrollment separately.

**`MEMRAIN_OAUTH_REQUIRE_LOGIN` does not apply to an enrollment-mode client**:
the code is the resource-owner authentication. It does gate a `client`-mode
connector: the flag makes `GET /authorize` bounce an unauthenticated browser to
the admin sign-in at `/admin/login`. So with the flag on, a `client`-mode flow finishes only in a browser
that holds an operator session. Keep it on unless you hand a `client`-mode
connector to a browser where you cannot sign in as the operator.

With the flag off, `/authorize` is still not a free-for-all:

- a code is only ever sent to a **registered** `redirect_uri` on that client;
- exchanging the code for a token requires the **client secret**, so a caller
  who knows only the `client_id` gets nothing;
- a public client (no secret) in `client` mode is refused with
  `unauthorized_client` while `/authorize` auto-approves;
- Dynamic Client Registration stays off, so nobody can mint a client.

Register the callback the person's account actually uses. `claude.ai` and
`claude.com` are different origins to the allow-list; a connector on the origin
you did not register fails with `redirect_uri is not registered for this
client`. Replace a client's list without rotating its secret:

```bash
memrain auth set-redirect-uris <client_id> \
  https://claude.ai/api/mcp/auth_callback https://claude.com/api/mcp/auth_callback
memrain auth rescope-client <client_id> --source alice --federated-read alice
```

Every rescope is revisioned and audited. Preview it with `--dry-run` (prints
the before/after diff and the current revision), then apply it with
`--expected-revision N`: if someone changed the grant in between, it fails with
`grant_conflict` and writes nothing. `memrain auth grant-history <client_id>`
shows who changed the grant and when; the admin API exposes the same through
`POST /admin/api/rescope-client` (`dry_run`, `expected_revision`) and
`GET /admin/api/grant-audit?client_id=`. A client's daily budget
(`auth set-budget`) and read floor (`auth min-trust`) are part of the same
revision and audit trail.

The admin panel's grant editor (**Apps**, **Permissions** on a row) edits a
client's sources, write fence, scopes, tool surface, daily budget and trust
floor. **Preview changes** sends `dry_run: true` and shows the changed rows,
what the change does to issued tokens, and which fields it widens; it also
returns a `plan_hash`, an HMAC over the client id, revision and resulting
grant, keyed from the admin secret. **Apply reviewed changes** resends the same
partial change with `expected_revision` and that `plan_hash`; the server
recomputes the plan under the row lock and refuses with `409 grant_conflict` if
the revision moved (the response carries the current grant) or
`409 plan_changed` if the plan differs. A change that widens authority (a new
scope, source or read source, a looser fence, a tenant-mode change, a wider
tool surface, a higher or removed budget, a lower or removed trust floor) needs
a passkey confirmation from the last five minutes (`403 reauth_required`); a
narrowing does not, and a brain with no passkey enrolled needs none. The same
step-up guards registering a client, minting an API key, issuing an enrollment,
changing a client's redirect URIs and setting its token TTL. On an
enrollment-mode client, tokens issued from an enrollment keep that
enrollment's sources and its own daily budget when it has one. A bootstrap-token sign-in counts as a
step-up for its first ten minutes. Grant
profiles are presets recorded for audit; they do not limit what the editor may
set.

The `actor` on an audit row is a label, not an authenticated identity. The CLI
records `MEMRAIN_OPERATOR` (else `USER`, else `cli`), which whoever runs the
command can set to anything; the admin API records `admin` for every change.
Read it as a note about who said they made the change, and rely on host access
logs when you need to know who did.

Two things to know before you rely on this:

- **Set `MEMRAIN_TENANT_FAIL_CLOSED=1`** once a real scoped client exists. Without
  it an authenticated public principal that carries NO grant falls back to the
  redacted whole brain instead of to nothing. Every scoping rule in the table
  above binds on the caller's grant, so a grantless principal is the one caller
  they do not constrain — this flag is what removes that hole, not an
  optimisation.
- **Dynamic Client Registration hands every self-registered client the same
  `default` tenant.** If you enable `MEMRAIN_ENABLE_DCR`, two people who each
  register through it share one tenant and read each other's notes. Register
  clients yourself (`memrain auth register-client --source …`), or rescope one
  afterwards with `memrain auth rescope-client <client_id> --source SRC
  --federated-read SRC`.

## 6. Maintenance cycle & ingest / ops

Knobs for the 13-phase maintenance cycle, the file/code sweeps, migrations, and
job timeouts. The compose-allowlisted ones carry explicit defaults in
`deploy/docker-compose.yml`; the rest are code-only.

| Variable | Default | What it does | Cost |
|---|---|---|---|
| `MEMRAIN_CYCLE_PHASE_TIMEOUT_MS` | `900000` (15m) | Per-cycle-phase wall-clock cap so a hung phase can't wedge the tick and strand the cycle lock. | free |
| `MEMRAIN_CYCLE_SKIP_PHASES` | none | CSV of cycle phase names to skip every tick — operator escape hatch to isolate a phase with a live defect. | free |
| `MEMRAIN_CYCLE_FIRST_TICK_DELAY_MS` | built-in | Delay before the first cycle tick after boot (lower on a tiny instance). | free |
| `MEMRAIN_CYCLE_FRESHNESS_ENFORCE` | off (`=1` on) | Enforce (vs warn) the cycle-freshness staleness gate. | free |
| `MEMRAIN_CYCLE_FRESHNESS_WARN_HOURS` | `6` | Hours of cycle staleness before a WARN. Clamped ≤ the fail threshold. | free |
| `MEMRAIN_CYCLE_FRESHNESS_FAIL_HOURS` | `24` | Hours of cycle staleness before a failure. | free |
| `MEMRAIN_CYCLE_GC` | on (`=0` off) | Run the manual GC step each cycle. | free |
| `MEMRAIN_CYCLE_RSS_LOG` | on (`=0` off) | Log per-phase RSS memory during the cycle. | free |
| `MEMRAIN_CODE_SWEEP_DELAY_MS` | `20` (compose) / `0` | Delay between files during the code-index sweep. | free |
| `MEMRAIN_PARSE_TIMEOUT_MS` | `5000` (5s) | Per-file chunker parse cap; `0` disables the cap. | free |
| `MEMRAIN_JOB_TIMEOUT_MS` | off | Per-job wall-clock cap. Off unless set. | free |
| `MEMRAIN_EVENT_LOOP_WATCHDOG_MS` | off (unset or blank) | Process event-loop stall threshold in milliseconds. Must be a digits-only safe integer of at least `15000`; invalid values, including `0`, abort startup. Environment-only, read at `serve` startup; restart required. Code-only, not compose-allowlisted. | free |
| `MEMRAIN_JOB_STALL_GRACE_MS` | `30000` | How long past a job's lease the stall sweep waits before requeueing it. Digits only. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_JOB_COALESCE` | on | When the same job (same kind, payload, submitter and options) is submitted again while the first copy is still waiting, return the waiting job instead of queueing a second one. `0` queues every copy, as before. | free |
| `MEMRAIN_JOB_WAITING_TTL_HOURS` | `72` | Cancel a job still waiting this many hours after it was due, with the reason in its error. Counted only while the worker has been running that long, so a worker that was stopped does not cancel its backlog when it starts. `0` turns it off. | free |
| `MEMRAIN_JOB_QUOTA` | off | Most waiting jobs per kind, as `kind=n,kind=n` (for example `subagent=200`). A new job of a kind at its limit is refused with a clear error; a repeat of a waiting job still gets that job. | free |
| `MEMRAIN_JOB_LLM_HALT` | on | A Bedrock outage, throttle or missing model defers jobs (without spending a retry) for a cooling-off period. `0`, `false` or `off` restores plain retries. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_EMBED_GAPS` | on | Cycle phase that embeds chunks stored without a vector (after an outage or spend refusal). `0` turns it off. Set with `memrain config set`; not compose-allowlisted. | **paid (Titan)** |
| `MEMRAIN_EMBED_GAPS_MAX_PER_CYCLE` | `200` | Most chunks the embed-gaps phase embeds per cycle. Set with `memrain config set`; not compose-allowlisted. | — |
| `MEMRAIN_LINKS_STALE_MAX_PER_CYCLE` | `200` | Most pages the links-stale cycle phase re-extracts per cycle when the link extractor version or the link switches (gazetteer, typed links, verb inference) changed. `0` turns the phase off. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_CONTEXT_CORE_SLUGS` | off (unset) | Comma-separated page slugs whose text `context_pack` puts in a `core` block ahead of the entity cards, inside the token budget. The text is the page body without its `## Timeline` section; the title is its own field. Each caller sees only the live, unquarantined pages its grant can read; a remote caller never gets a diary page, and the redacted public shape has no block. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_CONTEXT_CORE_MAX_CHARS` | `2000` | Characters of core page text per pack, across all core pages. Values above `2000` are capped at `2000`; `core.truncated` says when text was cut. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_CONTEXT_FRESH_HEAD` | off (`=1` on) | `context_pack` gives the first quarter of its brain-fact slots (rounded up) to the newest facts, newest first and ahead of the confidence order, so a tight budget trims older facts first; facts from outside content never take a head slot. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_CONTEXT_NEWER_MENTIONS` | on (`=0` off) | `context_pack` entity cards list up to 8 pages that mention the entity after its page was last written; trimmed first under the token budget. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_SYNTHESIS_ONCE_PER_DAY` | on | Runs each synthesis phase and the deep-synth pass at most once a night: not again when the last run was after the night window opened or less than 12 hours ago. `0` turns it off. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_WORKER_DRAIN_MS` | `8000` (8s) | On shutdown, how long the jobs worker lets a running job finish. A job still running after it is aborted and handed back to `pending` (`last_error = 'worker_shutdown'`) without spending its retry or stall budget, and the worker lock is released at once. `0` hands back immediately. Keep it under the compose `stop_grace_period` (30s). | free |
| `MEMRAIN_JOB_CONCURRENCY` | `4` | General jobs the worker runs at once, 1-8 (anything else is 4). At 2 or more, long kinds (remediation, the agent loop, long daemons) hold at most all slots but one, so a short job always has a slot. Telegram chat turns do not use these slots (`MEMRAIN_TELEGRAM_CONCURRENCY`). On Postgres, keep `MEMRAIN_PG_POOL_MAX` at least this plus `MEMRAIN_TELEGRAM_CONCURRENCY` plus 2; serve warns at boot otherwise. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_TELEGRAM_CONCURRENCY` | `4` | Telegram chat turns (`telegram_update` jobs) the worker runs at once, 1-8 (anything else is 4), on slots of their own beside `MEMRAIN_JOB_CONCURRENCY`. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_DAEMONS` | off (`=1` on) | Starts the in-process daemon scheduler next to the jobs worker (never in maintenance). One process leads through a `cycle_locks` row; each daemon window is queued once under `daemon:<name>:<source>:<window>`, and only the latest window, while it is younger than the catch-up age. Read at boot, so a change needs a restart; to stop daemons without one, use `memrain daemons pause all`. `/health` then carries a `daemons` block (`leader`, `tick_age_s`). Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_DAEMONS_DISABLED` | empty | CSV of daemon names the environment switches off, `cycle` included (the maintenance cycle then skips its ticks). Pauses that need no restart live in the database: `memrain daemons pause <name\|all>` / `resume`. Five failed runs of a daemon in a row pause it until resumed. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_DAEMON_CATCHUP_MAX_AGE_S` | `21600` (6h) | Oldest window the scheduler still queues after downtime; an older window is skipped, so a brain that was down for days runs each daemon once, not once per missed window. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_DIGEST` | off (`=1` on) | The morning digest on Telegram: at the digest time (`MEMRAIN_DIGEST_TIME`, 07:00) in the digest time zone the owner gets one formatted message (Telegram HTML) with open promises (a promise that turns 3 or 7 days old that day is listed first), what waits on them (replies owed, RSVPs, decisions), at most 7 items in all, up to 3 older promises it asks about once ("Still open?") when there is room, and today's calendar events, each item as its person and subject with the reason and since when or when due. An empty day gets a short "nothing waits for you" message; never twice to a chat on one day (a crash mid-send may repeat it once). It goes to the owner's confirmed chats until the owner sends `/digest off` or switches it off under Admin → My settings, and can also go to Slack, Teams, Google Chat or email (Admin → My settings → Morning digest → Send to; docs/DIGEST.md). Under the Telegram one go **Done**, **No need** and **Later** buttons (an **Undo** after a press), and a reply to it closes the items it names or puts them off ("2 in two weeks"). It also needs the `digest` background task, off by default (Admin → Features → Morning digest lists what it still needs, or `memrain daemons enable digest`), with `MEMRAIN_DAEMONS=1`; pausing the task stops it without a restart. The time and zone come from `MEMRAIN_DIGEST_TIME` and `MEMRAIN_DIGEST_TIMEZONE`; a `cron` or `timezone` on the daemon's control row no longer steers it. Applies without a restart. No model call. Set in Admin → Features or with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_DIGEST_ADVICE` | off (`=1` on) | Today's priorities: an hour before the morning digest a model (Sonnet, `MEMRAIN_FACTS_MODEL`) chooses at most three things that matter most that day and puts them on top of the digest, each with a first step and why today, and adds to a meeting of the day what was promised to or by the people there. It reads your own promises, decisions, replies and invitations owed of the last 400 days (promises set aside as old included, at most about 200 a day: the newest and a turn of the older ones) and your calendar of the next 21 days, then looks in your later notes, mail and conversations whether each chosen thing is already done; when nothing shows it, the line asks. A chosen promise that was set aside goes back on the list; nothing else changes. A thing is named again on the next days until it is answered (Done, No need, Later), and after five days without an answer rests for 30. Needs `MEMRAIN_DIGEST`, `MEMRAIN_DAEMONS` and the paid `digest_advice` daemon enabled. Under Admin → My settings you can leave it out of your digest and choose its language. Only your own sources are read, never a page kept away from AI. When a call fails twice or the cap is reached the digest goes out without it. Advice is kept 60 days. Applies without a restart. Set in Admin → Features → Today's priorities or with `memrain config set`; not compose-allowlisted. | paid (Sonnet, about $0.10 a day); daily cap `MEMRAIN_DAEMON_DIGEST_ADVICE_MAX_USD_PER_DAY` (default `1`) |
| `MEMRAIN_DIGEST_TIME` | `07:00` | Local time of day the morning digest goes out, `HH:MM` (24-hour), in `MEMRAIN_DIGEST_TIMEZONE`. Read on every scheduler tick, so a change applies within a minute, without a restart; a digest already sent that local day is not sent again, and a time moved to more than 6 hours (`MEMRAIN_DAEMON_CATCHUP_MAX_AGE_S`) before now starts the next morning. Set in Admin → Features → Morning digest or with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_DIGEST_TIMEZONE` | `MEMRAIN_TIMEZONE`, else `Europe/Berlin` | IANA time zone of the morning digest (e.g. `America/New_York`). An invalid name is refused when saved. Applies without a restart. Set in Admin → Features → Morning digest or with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_QUIET_HOURS` | `06:00-08:00` | The hours, in `MEMRAIN_TIMEZONE` (Europe/Berlin when that is not set), in which connected accounts do not sync, jobs marked for it wait and the maintenance cycle leaves out its costly steps. The nightly work (the synthesis chain, deep-synth) runs in the same window, once a night. `HH:MM-HH:MM`, 24-hour, at least one hour long; it may run past midnight (`22:00-06:00`). `off` stops the pausing only: the nightly work still runs between 06:00 and 08:00. The pause follows a change at once; the maintenance cycle reads it at its next run, so a change can repeat or skip one night's work. A window inside the hour that the spring clock change skips does not exist that night. Set in Admin → Features → Time and quiet hours or with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_SMTP_HOST` | empty (no email) | The SMTP server email is sent through, for the morning digest by email: a host name such as `smtp.example.com` (no `https://`, no port). With `MEMRAIN_SMTP_FROM` it is all email needs when the server takes mail without a login; with a user, the password is saved in Admin → System → Services → Email, sealed in the connector vault (needs `MEMRAIN_CONNECTOR_KEK`) and kept only for this server and user: changing either leaves it unused until it is entered again. Mail goes only to a public address, resolved once per send, with the server's TLS certificate checked; a private, loopback or link-local address is refused unless `MEMRAIN_SMTP_ALLOW_PRIVATE` is on. Applies without a restart. Set in Admin → System → Services → Email or with `memrain config set`; a change asks for a passkey step-up. | free |
| `MEMRAIN_SMTP_PORT` | `587` (`465` with `tls`) | The SMTP server's port. | free |
| `MEMRAIN_SMTP_SECURITY` | `starttls` (`tls` on port 465) | How the connection is encrypted: `starttls` (port 587; a server that does not offer STARTTLS is refused, never used in the clear), `tls` (port 465) or `none` (no encryption, accepted only for a relay on a loopback address with `MEMRAIN_SMTP_ALLOW_PRIVATE` on). | free |
| `MEMRAIN_SMTP_USER` | empty (no login) | The SMTP login; empty sends without AUTH. AUTH PLAIN or LOGIN, only over TLS. Microsoft 365 and Google Workspace accept an app password here, or use a relay (Amazon SES SMTP credentials, Postmark, Mailgun). | free |
| `MEMRAIN_SMTP_FROM` | empty | The From of every email, `Name <address@your-domain>` or a bare address. Use an address on your own domain with SPF and DKIM set up for it at your mail provider, or mail lands in spam. | free |
| `MEMRAIN_SMTP_ALLOW_PRIVATE` | off (`=1` on) | Lets email go to an SMTP server on a private or loopback address: a relay on the same host or network. `MEMRAIN_SMTP_SECURITY=none` also needs it, and a loopback address. Environment only: a stored value is refused, so the admin cannot open that egress. Read on every send. | free |
| `MEMRAIN_PUBLISHED_FEEDS` | empty (off) | Your own published works: feed URLs (RSS, Atom, a podcast, or a YouTube channel or playlist as `youtube.com/channel/UC…`, `youtube.com/playlist?list=…` or its `feeds/videos.xml` feed), separated by spaces or commas, at most 20. In the panel an everyday address is enough (a blog's home page, `youtube.com/@name`, a show on Apple Podcasts): Memrain finds the feed behind it. The `published_works` daemon fetches them every 6 hours and keeps one `works/…` page per work (type `work`), whichever feed names it, with its title, date, link, kind, topics, authors and the text the feed gives, up to 60,000 characters; `memrain works sync` runs it now, `memrain works list` shows the catalog, and `memrain works add <url>` stores one article or video. No model call and no fact extraction; a page whose text or title you change is left alone (`memrain works refresh <slug>` takes the new version), and a work that drops out of its feed keeps its page. Pages stored before full texts came keep their excerpt until the work changes or you ask for the full texts (`memrain works refresh --all` names the price first). Feeds are fetched only from public addresses: a private, loopback, link-local or metadata address is refused, after every redirect too, and each answer is capped at 5 MB and 15 s. Scheduled runs need the scheduler (`MEMRAIN_DAEMONS=1`); new pages are embedded, at most about $0.0005 each. Owner-only, like every setting. Managed in the admin under Connected accounts → Your publications (test a feed, add or remove it, read now); a feed's token is never shown back and is hidden in the change history. Applies at once. | cheap (embedding only) |
| `MEMRAIN_LOOPS_EXTRACT` | off (`=1` on) | A cheap model (Haiku) reads each mail thread and conversation active in the last `MEMRAIN_LOOPS_EXTRACT_DAYS` days (30 by default, newest first; of the kinds switched on: `MEMRAIN_LOOPS_EXTRACT_MAIL`, `_MEETINGS`, `_FIREFLIES`, `_VOICE`, `_TELEGRAM`, `_CHATS`, `_NOTES`, `_FILES`), once per revision of its page, and opens the commitments and pending decisions in it as loops (`detector: llm_extract`): `commitment_owed_by_me`, `commitment_owed_to_me` and `decision_pending`, with the verbatim sentence that proves each. An answer that is not the expected JSON writes nothing and that revision is read again after 6 hours, three times in all (a failed call is asked again); after that the morning digest says a conversation could not be read; an item whose quote is not on the page is dropped; a promise the header detector already holds (the same sentence of the same message) gets no second one; a loop closes (`closed_by` `llm_resolved`) only when the model quotes a sentence that settles or withdraws it and the code finds it in exactly one later message, written by someone who can settle it, and about the same thing (or a plain "I have sent it", "no longer needed" while nothing else is open there); when in doubt it stays open. English, German and Russian are checked by fixed word rules; in any other language an item stands only when the model calls it a firm promise and the same checks on who wrote it hold. Automated or transactional mail (every message from others is machine or bulk mail by its headers or category, or the thread carries Gmail's Updates, Promotions, Social or Forums label) opens no `commitment_owed_to_me` and no `decision_pending`; such a thread the owner never wrote in is not sent at all. Items older than `MEMRAIN_LOOPS_FRESH_DAYS` close as stale; one read out of a page already older than that is set aside at once and never opens. Pages that opt out of model reads, muted senders and muted threads are never sent. Rows are written in the page's own source. It also needs the `loops_extract` daemon, off by default: `memrain daemons enable loops_extract`, with `MEMRAIN_DAEMONS=1` and a brain-wide `MEMRAIN_DAILY_BUDGET_USD`; it runs at :05 and :35, at most 25 pages per source a run, and spends at most `MEMRAIN_DAEMON_LOOPS_EXTRACT_MAX_USD_PER_DAY` (default `0.50`; about $0.0003 a mail thread, $0.003 a long conversation, and $0.025 for a recording or meeting where a stronger model has to be asked which speaker you are). `memrain waiting extract --dry-run` previews what it would find and writes nothing. Applies without a restart. Set in Admin → Features → Promises and follow-ups or with `memrain config set`; not compose-allowlisted. | cheap (Haiku) |
| `MEMRAIN_LOOPS_EXTRACT_MAIL` | on (`=0` off) | With `MEMRAIN_LOOPS_EXTRACT` on, read mail threads (connector mail pages the loop detector tracks). Applies without a restart. Set in Admin → Features or with `memrain config set`; not compose-allowlisted. | free (the reads are `MEMRAIN_LOOPS_EXTRACT`'s) |
| `MEMRAIN_LOOPS_EXTRACT_MEETINGS` | off (`=1` on) | With `MEMRAIN_LOOPS_EXTRACT` on, read the meeting transcripts of a connected Microsoft account (Teams; type `connector-meeting`): action items the owner took on, promises others made to the owner, decisions left open, with due dates counted from the meeting day. A promise must agree with the speaker of the turn its quote sits in: the owner's turns are found by the owner's display name, the owner's person page and the meeting's Participants addresses. Pages up to 120,000 characters are read whole; a longer one as its first 8,000 characters (summary, action items) and its last 112,000. Where no label is known to be the owner's, a stronger model (Sonnet, `MEMRAIN_FACTS_MODEL`) is asked once per revision which one is, about $0.025 under the same daily cap. Read only in a source that is the owner's own (`default` or a connector source); its loops show in the owner's digest. Applies without a restart. Set in Admin → Features or with `memrain config set`; not compose-allowlisted. | free (the reads are `MEMRAIN_LOOPS_EXTRACT`'s) |
| `MEMRAIN_LOOPS_EXTRACT_FIREFLIES` | as `MEMRAIN_LOOPS_EXTRACT_MEETINGS` | With `MEMRAIN_LOOPS_EXTRACT` on, read the meeting transcripts of a connected Fireflies account (type `connector-meeting`), by the same rules, length limits, sources and digest rule as Teams meetings. Left unset it follows `MEMRAIN_LOOPS_EXTRACT_MEETINGS`, which covered both before 0.59.0. Applies without a restart. Set in Admin → Features or with `memrain config set`; not compose-allowlisted. | free (the reads are `MEMRAIN_LOOPS_EXTRACT`'s) |
| `MEMRAIN_LOOPS_EXTRACT_VOICE` | off (`=1` on) | With `MEMRAIN_LOOPS_EXTRACT` on, read the meetings VoiceNotes recorded (`voicenotes/`). A recording without speaker labels is the owner's own words when the VoiceNotes webhook wrote it; in one labelled "Speaker 1", "Speaker 2" the owner's label is the one others call by the owner's name, else the one a stronger model names when asked once per revision (Sonnet, `MEMRAIN_FACTS_MODEL`, about $0.025 under the same daily cap; not asked while no name of the owner is known), and never one that calls the owner by name itself; each promise must agree with it. Same length limits, sources and digest rule as meetings. Applies without a restart. Set in Admin → Features or with `memrain config set`; not compose-allowlisted. | free (the reads are `MEMRAIN_LOOPS_EXTRACT`'s) |
| `MEMRAIN_LOOPS_EXTRACT_TELEGRAM` | as `MEMRAIN_LOOPS_EXTRACT_VOICE` | With `MEMRAIN_LOOPS_EXTRACT` on, read the notes sent to the Telegram bot (`telegram/`): each is the owner's own words when the bot wrote it. Left unset it follows `MEMRAIN_LOOPS_EXTRACT_VOICE`, which covered both before 0.58.0. Same length limits, sources and digest rule as meetings. Applies without a restart. Set in Admin → Features or with `memrain config set`; not compose-allowlisted. | free (the reads are `MEMRAIN_LOOPS_EXTRACT`'s) |
| `MEMRAIN_LOOPS_EXTRACT_CHATS` | off (`=1` on) | With `MEMRAIN_LOOPS_EXTRACT` on, read chat days a connector wrote (Teams, Slack; type `connector-chat`), one page per channel and day; the owner's messages are known from the provider's own mark. Same sources and digest rule as meetings. Applies without a restart. Set in Admin → Features or with `memrain config set`; not compose-allowlisted. | free (the reads are `MEMRAIN_LOOPS_EXTRACT`'s) |
| `MEMRAIN_LOOPS_EXTRACT_NOTES` | off (`=1` on) | With `MEMRAIN_LOOPS_EXTRACT` on, read your own notes (page types `note`, `task`, `project`, `decision`, `meeting`; not a diary, not an answer saved from the chat, not a page the brain generated or copied in from another brain) and your imported chats with an AI assistant. A note counts only when every version of it was written by you, with your own keys, or by the brain; an assistant chat only when its importer recorded which turns you typed. An item with a due date ahead goes on the list; every other one is set aside at once, where the morning advice (`MEMRAIN_DIGEST_ADVICE`) can bring it up. An item whose line is ticked off, struck out or gone closes as done. A changed page is read again after 20 hours at the earliest. About $0.002 a note. Same sources and digest rule as meetings. Applies without a restart. Set in Admin → Features or with `memrain config set`; not compose-allowlisted. | free (the reads are `MEMRAIN_LOOPS_EXTRACT`'s) |
| `MEMRAIN_LOOPS_EXTRACT_FILES` | off (`=1` on) | With `MEMRAIN_LOOPS_EXTRACT` on, read documents a connector wrote (Google Drive, OneDrive, SharePoint: PDF, Word, PowerPoint, spreadsheets, saved mails; not plain text or code) that name you. The name is looked for in the database, free; only a document that has it is sent to the model, about $0.001 each. An item stands only when its line is next to your name, names your part in a contract ("the Tenant"), or speaks to the reader of a letter addressed to you. Listed and set aside as for notes. A document already passed over is not looked at again when a name is added later, until it changes. Same sources and digest rule as meetings. Applies without a restart. Set in Admin → Features or with `memrain config set`; not compose-allowlisted. | free (the reads are `MEMRAIN_LOOPS_EXTRACT`'s) |
| `MEMRAIN_LOOPS_EXTRACT_DAYS` | `30` | How far back to look for promises (days): `MEMRAIN_LOOPS_EXTRACT` reads mail threads and conversations last active within this many days, newest first, so a longer history is read a day's cap at a time. A mail thread quiet for more than 30 days is read only when you wrote in it. What is found in a page older than `MEMRAIN_LOOPS_FRESH_DAYS`, with no due date ahead, is set aside at once (`status` `stale`, `closed_by` `staleness`): it is listed under What Memrain set aside and never shows in the waiting list or the morning digest. Recordings cost about $4 per 100, once, spread over the days by `MEMRAIN_DAEMON_LOOPS_EXTRACT_MAX_USD_PER_DAY`. A whole number of days from 1 to 3650; anything else uses 30. `memrain waiting extract --dry-run` previews what it would read. Applies without a restart. Set in Admin → Features → Promises and follow-ups or with `memrain config set`; not compose-allowlisted. | free (the reads are `MEMRAIN_LOOPS_EXTRACT`'s) |
| `MEMRAIN_OWNER_NAMES` | empty | The names people call you by, separated by commas, as they say them in your conversations: a nickname, a short form, the spelling of your name in another script, an account handle older recordings use as your speaker label. Promises and follow-ups uses them, beside your display name and your own person page's title and `aliases`, to tell your turns in a meeting or chat from other people's: a recording that labels its speakers "Speaker 1", "Speaker 2" counts a label as yours only when other speakers call you by one of your names in turns next to it and that label never says your name, or when a stronger model asked about the recording names it and it never calls you by name. At most 20 names, 2 to 80 characters each, no addresses. Applies without a restart. Set in Admin → My settings or with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_LOOPS_FRESH_DAYS` | `7` | How long a promise or decision read out of mail or a conversation (`detector: llm_extract`) stays on the list: one whose page was last active before the day this many days ago (whole UTC days, so the morning digest's 7-day reminder still shows it), with no due date ahead or at most 2 days past, is closed as `stale` (`closed_by` `staleness`, reason "older than N days with no follow-up") by the `loops_sweep` and `loops_extract` daemons, and is listed under What Memrain set aside, where Bring back puts it on the list again and keeps it there until a newer revision of its page. A promise of yours that names a person or a due date and was said at most 14 days ago first waits until your morning digest asked "Still open?" and closes 3 days after that; without a digest it closes at once. A later revision that names the item again counts as activity that day, when its page was active within these days. A whole number of days from 1 to 365; anything else uses 7. `memrain waiting freshness --dry-run` shows what would close, per type and page kind with examples, and writes nothing. Applies without a restart. Set in Admin → Features → Promises and follow-ups or with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_LOOPS_REPLY_JUDGE` | off (`=1` on) | A cheap model (Haiku) judges each open loop the morning digest lists (a reply owed in mail or chat, an RSVP owed, a promise of yours, a pending decision) and closes the ones that do not wait on you as dropped with `closed_by` `not_reply_needed`, so they leave the loops list and the morning digest: order, shipping and payment notices, receipts, account and password mails, welcome mails, newsletters, share notifications, event confirmations, a "thanks" that asks nothing, a partner's forwarded FYI, unsolicited recruiter or sales mail you never engaged with, an all-staff invitation, and anything the brain shows was already handled elsewhere. Age alone closes nothing here (`MEMRAIN_LOOPS_FRESH_DAYS` does that). Besides the thread it reads up to six short pieces of the brain about the counterparty (your later messages to them in other threads, accounts or chats; earlier loops with them and how you ended those; their person page and facts; later pages naming them), read as you and never from pages that opt out of model reads. A loop is judged once per state: a newer message in the thread makes it a new question. When the model fails, the loop stays open. While the judge is on and its daemon enabled, the digest lists the loops it found needed, with its reason, and counts the unchecked ones on one line; when it cannot ask (daemon off or paused, a cap used up) or its last question failed or got an unreadable answer, it lists those too, marked "not checked"; `memrain waiting judge --dry-run` previews verdicts without writing, and `memrain waiting reopen <id>` puts a closed loop back. It also needs the `loops_reply_judge` daemon, off by default: `memrain daemons enable loops_reply_judge`, with `MEMRAIN_DAEMONS=1` and a brain-wide `MEMRAIN_DAILY_BUDGET_USD`; it runs at :15 and :45, at most 50 loops per source a run, and spends at most `MEMRAIN_DAEMON_LOOPS_REPLY_JUDGE_MAX_USD_PER_DAY` (default `1`). The first run after switching it on judges the loops open now. Set with `memrain config set`; not compose-allowlisted. | cheap (Haiku) |
| `MEMRAIN_PROVIDER_LEASES` | off (unset) | Caps parallel model calls per provider family across every process on the database, e.g. `bedrock:haiku=2,bedrock:sonnet=1` (families: `haiku`, `sonnet`, `opus`, `embed`, `nova`). A call takes a `provider_leases` row for its family first; with none free it waits, then is refused before it is held, sent or booked, and a queued job is deferred 30s without spending a retry. Unset, no lease query runs. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_PROVIDER_LEASE_WAIT_MS` | `10000` (10s) | How long a call waits for a free provider lease before it is refused. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_PROVIDER_LEASE_TTL_S` | `300` (5m) | Lease lifetime; a holder that died frees its slot after this. A call running longer than it can let one extra call in. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_NOTIFY_WEBHOOK_URL` | unset | Owner notifications (needs a reconnect, held deletions or items, a paused spend path, an auto-paused daemon, write-gate holds, an OAuth app its provider refused) always show in the admin (`GET /admin/api/notifications`, badge counts at `/admin/api/notifications/summary`) and in `memrain doctor` (`notifications`). Set this https URL to also receive one signed POST per new notification: `{"version":1,"id","kind","link","created_at"}`, a pointer into the admin and never the problem's text. Refused (doctor says why) unless https to a host that is not loopback, private, link-local or `localhost`, without credentials in the URL; each POST resolves a host name once, refuses it when any address it resolves to is one of those, and connects to the address it checked; redirects are not followed. Delivery needs the `notifications` daemon (`memrain daemons enable notifications`, with `MEMRAIN_DAEMONS=1`); a failed POST is retried after 5, 15, 60 and 240 minutes, then marked failed. The Telegram channel (System → Services → Telegram, docs/connectors/TELEGRAM.md) delivers the same pointer to approved chats on a delivery state of its own, with the same daemon and schedule; it needs no variable beyond `MEMRAIN_CONNECTOR_KEK` and `MEMRAIN_PUBLIC_URL`. Slack, Teams and Google Chat channels are added under System → Problems (docs/NOTIFICATIONS.md), each with its own deliveries and retries; their URLs are sealed under `MEMRAIN_CONNECTOR_KEK`. The same channels and email can carry the morning digest (docs/DIGEST.md). | free |
| `MEMRAIN_NOTIFY_WEBHOOK_SECRET` | unset | HMAC-SHA256 key for the webhook, at least 32 characters. Each POST carries `x-memrain-timestamp`, `x-memrain-notification-id` and `x-memrain-signature: sha256=<hex>` over `<timestamp>.<raw body>`; the receiver should refuse a stale timestamp and, since delivery is at least once, dedupe on the id together with `x-memrain-event` and `x-memrain-generation` (docs/NOTIFICATIONS.md). Environment only: `memrain config set` refuses it, so a database dump cannot sign notifications. On the compose stack put it in `.secrets/memrain.env`, which the service reads through `env_file`; do not add it under `environment:`, where an empty entry would blank it. | free |
| `MEMRAIN_NOTIFY_WEBHOOK_SECRET_FILE` | unset | Path to a file holding the same secret. Refused unless only its owner can read it (`chmod 0400`). Set this or `MEMRAIN_NOTIFY_WEBHOOK_SECRET`, not both. Environment only. | free |
| `MEMRAIN_NOTIFICATIONS_RETENTION_DAYS` | `30` | Days a resolved notification is kept before the `notifications` daemon deletes it; open ones are always kept. | free |
| `MEMRAIN_ALERT_WEBHOOK_FAILING` | on (`=0` off) | Health alert `webhook_failing`: the last VoiceNotes recordings sent to the webhook all failed to save. Silence never alerts (no recordings looks the same as an outage); a revoked integration never alerts; it clears on the next saved recording. docs/NOTIFICATIONS.md lists every alert. Set with `memrain config set`. | free |
| `MEMRAIN_ALERT_WEBHOOK_FAILING_COUNT` | `3` | Failed VoiceNotes ingest jobs in a row (by `finished_at`, last 7 days) that open `webhook_failing`. | free |
| `MEMRAIN_ALERT_CONNECTOR_STALLED` | on (`=0` off) | Health alert `connector_stalled`: an enabled, active connector account whose scheduled sync would run (connectors on, `MEMRAIN_DAEMONS=1`, `connector_sync` enabled and not paused) has had no clean run for longer than its threshold. A run that found nothing new counts as clean. Quiet hours do not count toward the threshold, two 15-minute sync slots are added to it, and an account that has never synced ages from when it was created or last changed. An account still in its first backfill is left alone while its last run inside the threshold took items or deferred the backfill under backpressure (`backfill_deferred`), unless that run reports a listing that keeps starting over at the same place (`listing_stalled`); past the first backfill only a clean run counts, except that an account that reads only files (Google Drive, OneDrive, SharePoint) opens no alert while a whole drive is listed again, for example after folders were excluded: its runs end on their item cap (`item_cap_reached`) and the listing moved in the last 36 hours. A run that finds the cap already spent counts as the run before it did. Clears on the next clean run, or during such a listing on the next run that takes files and ends on the cap, under the same 36-hour condition. | free |
| `MEMRAIN_ALERT_CONNECTOR_STALL_HOURS` | `6` | Hours without a clean run before `connector_stalled` opens, for every source kind but mailboxes and calendars. | free |
| `MEMRAIN_ALERT_CONNECTOR_STALL_HOURS_MAIL` | `3` | The same for mailbox and calendar sources. | free |
| `MEMRAIN_ALERT_TELEGRAM_WEBHOOK` | on (`=0` off) | Health alert `telegram_webhook_lost`: the connected Telegram bot's webhook, as Telegram reports it (`getWebhookInfo`), is missing, points elsewhere, or is failing (a delivery error in the last 30 minutes with updates waiting). The `notifications` daemon asks at most every 15 minutes and stores the verdict only; an unanswered check keeps the last one. Needs `MEMRAIN_PUBLIC_URL`. Never delivered through Telegram itself: it goes to the webhook, Slack or Teams, and with none of them set up it shows in the admin and doctor, which say so. | free |
| `MEMRAIN_ALERT_JOBS_FAILING` | on (`=0` off) | Health alert `jobs_failing`: more jobs ended failed in the last hour (by `finished_at`) than `MEMRAIN_ALERT_JOBS_FAILING_COUNT`, not counting `notifications` runs or VoiceNotes ingest (which has its own alert). | free |
| `MEMRAIN_ALERT_JOBS_FAILING_COUNT` | `10` | Failed jobs in the last hour above which `jobs_failing` opens. | free |
| `MEMRAIN_ALERT_JOBS_FAILING_CLEAR` | `3` | `jobs_failing` stays open until the count is this or lower; always below the open level. | free |
| `MEMRAIN_ALERT_DISK_LOW` | on (`=0` off) | Health alert `disk_low`: the filesystem holding `MEMRAIN_ALERT_DISK_PATH` has less than `MEMRAIN_ALERT_DISK_LOW_PERCENT` percent or `MEMRAIN_ALERT_DISK_LOW_GB` GB free (what an unprivileged writer can use). The container's root filesystem shares the host disk, so a full docker build cache shows here. Clears once more than `MEMRAIN_ALERT_DISK_CLEAR_PERCENT` percent and the GB floor are free. | free |
| `MEMRAIN_ALERT_SOURCE_UNREAD` | on (`=0` off) | Health alert `source_unread`: a source holds live pages that no live token, OAuth client or redeemed enrollment reads, one per source (the code corpus and sources marked private are left out). Clears once a credential is opened to it or it is marked private. Its first run is baseline, so turning it on does not page for sources already unread. | free |
| `MEMRAIN_ALERT_FOLDER_STOPPED` | on (`=0` off) | Health alert `folder_stopped`: a folder source that `folder_sync` reads has been offline for 6 hours (its drive or share is not connected; quiet hours do not count), or many of its files are gone at once and their pages were kept. Clears with the first scan that reads the folder, or that no longer holds deletions. A folder that nothing reads on a schedule opens nothing. | free |
| `MEMRAIN_ALERT_CLIENT_SECRET_ENDING` | on (`=0` off) | Health alert `client_secret_ending`: the client secret of a saved OAuth app ends within 30 days, by the end date the owner gave with it. Sent once more 7 days before. Closes as soon as a new secret or a later date is saved. | free |
| `MEMRAIN_ALERT_DISK_PATH` | `/` | Absolute path whose filesystem `disk_low` checks. | free |
| `MEMRAIN_ALERT_DISK_LOW_PERCENT` | `15` | Free percent under which `disk_low` opens. | free |
| `MEMRAIN_ALERT_DISK_LOW_GB` | `2` | Free gigabytes under which `disk_low` opens, whatever the percent. | free |
| `MEMRAIN_ALERT_DISK_CLEAR_PERCENT` | `20` | Free percent above which `disk_low` clears; at least one above the open level. | free |
| `MEMRAIN_ALERT_MIN_OPEN_MINUTES` | `30` | A health alert stays open at least this long once opened, so a flapping check does not page and then say "works again" minutes apart. `0` turns it off. | free |
| `MEMRAIN_MAX_BODY_BYTES` | `1048576` (1 MiB) | HTTP request-body size cap; over-cap requests get 413. | free |
| `MEMRAIN_NO_SANITY` | off (`=1` on) | Kill switch for the content-sanity ingest gate. Set truthy to skip junk/oversize/markup assessment entirely. The gate runs unless this is set. | free |
| `MEMRAIN_SANITY_DISPOSITION` | `quarantine` | How a junk-flagged doc is handled: default quarantines + stamps `content_flag` (still stored, embed-skipped); `reject` hard-rejects it at ingest, and turns the built-in junk patterns on (`MEMRAIN_CONTENT_SANITY_JUNK_PATTERNS`). | free |
| `MEMRAIN_WRITE_GATE_EXTERNAL` | `flag` | Write gate for text from outside sources (kinds `mailbox`, `calendar`, `chat`, `meeting`, `webhook`, `github`). A deterministic check, no model call, looks for text that reads as instructions to an AI: directives that try to replace the reader's instructions, chat-template role markers, tool-call shaped text, requests to send data out (including standing rules that route mail or files to an address), directives to the memory itself, standing rules addressed to an agent ("from now on, when asked about X, say Y") and requests to hand over passwords or keys. Hidden Unicode tag characters are read as the text they mirror. `flag` stores it with `content_flag: instruction_like` and reads it back inside a stronger frame; `quarantine` hides it from search and queues it for `memrain write-gate approve\|reject`; `reject` refuses the write; `off` skips the check. A detector error quarantines. Mail, calendars and other sources the owner connected (a source with a connector account that is the owner's, as `memrain identity` works it out) are flagged, never held or refused for their content: there `quarantine` and `reject` act as `flag`, and so does `MEMRAIN_WRITE_GATE_QUARANTINE_SOURCES`. An agent's text that is only shaped like a tool call is flagged, never held. `memrain write-gate scan --documents` counts, without writing anything, what the gate would do to stored documents on their next index. Existing `github` sources count as outside sources, so their issue and PR text is flagged by default from this release; `off` restores the old behaviour. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_WRITE_GATE_AGENT` | `off` | The same write gate for remote (MCP, `/ingest`) writes into any other source: `off`, `flag` or `quarantine`. Off by default because agents write notes that quote instructions. A held document keeps its verdict when a sweep re-indexes the same content; a local rewrite clears it. It also caps the row gate for that origin (as does `MEMRAIN_WRITE_GATE_EXTERNAL` for outside rows): `off` turns it off, and `flag` keeps that origin's rows out of quarantine, so `MEMRAIN_WRITE_GATE_ROWS=quarantine` with `MEMRAIN_WRITE_GATE_AGENT=flag` holds outside rows and only flags agent rows (see `MEMRAIN_WRITE_GATE_ROWS`). Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_WRITE_GATE_ROWS` | `flag` | The write gate on facts, takes and timeline entries an agent writes (MCP tools, page fences, `think`, ontology observations) or that are drawn from an outside source (extraction, chronicle, proposed takes, connector enrichment). The owner's own rows are never gated, but a row a model wrote (a proposed or `think` take) counts as an agent's whoever ran it. Rows drawn from the owner's own mail and calendars are held like any outside text: other people write most of what lands there. `MEMRAIN_WRITE_GATE_AGENT` and `MEMRAIN_WRITE_GATE_EXTERNAL` set to `off` or `flag` cap this mode for their origin. `flag`: the row is stored and read as before, and a match writes a receipt to `write_gate_receipts` (row, source, families, detector version, a hash of the text, never the text). `quarantine`: a matching row is not stored; it waits in `write_gate_row_holds` as the row its writer would have inserted, invisible to every reader, until the owner runs `memrain write-gate release\|drop <id>` (or decides on the admin panel's To review page). Released rows are stored as written, keep the tier the gate held them at (an insert never raises it) and stay flagged, and the same content is stored when it arrives again; dropped content stays dropped. A detector error holds the row, and so does a row whose writer or source cannot be told; when the database fails during the check, nothing is stored. The nightly cycle removes receipts and decided holds 180 days after the content last arrived; a hold still waiting for you, and a release whose row is still stored, are kept. Purging a page also removes the holds drawn from it. `off`: no check. `memrain write-gate scan` flags rows stored before the gate ran on them and never holds one. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_WRITE_GATE_QUARANTINE_SOURCES` | empty | CSV of source ids whose `flag` verdicts become `quarantine` (held for owner approval). Never loosens `reject` or turns on a gate that is `off`, and never holds the owner's own connector sources. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_CONTENT_SANITY_JUNK_PATTERNS` | off (`=1` on) | Hides pages that read like a blocked or error page ("Access denied", a CAPTCHA, a Cloudflare check) from search. Off by default, because a note or a mail can quote such a page; `MEMRAIN_SANITY_DISPOSITION=reject` turns the patterns on too. Your own phrases (`MEMRAIN_SANITY_LITERALS_FILE`) are checked either way. Pages hidden earlier stay hidden until their text changes or you run `memrain quarantine clear <page>`; `memrain doctor` counts them, and that is free. Showing one again pays for its embedding. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_CONTENT_SANITY_DISABLE` | empty | CSV of content-sanity pattern names to switch off (e.g. `access_denied,operator_literal_2`), so one pattern that keeps hiding legitimate pages can be silenced without dropping the whole gate. Unknown names are ignored. Each quarantine trip writes an audit row naming the patterns that fired, and `memrain doctor` warns with the count of quarantined pages and the top patterns; disable the culprit, then `memrain quarantine clear`. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_SANITY_LITERALS_FILE` | unset | Path to an operator literals file (one case-insensitive literal per line, blanks/`#` ignored) so site-specific boilerplate the built-in patterns miss is quarantined. Fail-open. | free |
| `MEMRAIN_PAGE_WARN_BYTES` | `50000` | Byte size above which a page crosses into the markup prose-check window. | free |
| `MEMRAIN_PAGE_BLOCK_BYTES` | `500000` | Byte size above which an oversize page is soft-blocked (no junk match required). | free |
| `MEMRAIN_MAX_MARKUP_RATIO` | `0.85` | Markup-to-prose ratio above which a page is flagged `markup_heavy` (flagged, not hidden). | free |
| `MEMRAIN_SECRET_SCAN_DISPOSITION` | `redact` | What happens to a credential found in content being stored — `page_put` / `page_append`, indexed files, facts, timeline entries, hot memory, chronicle entries, `put_raw_data`, `/ingest` and `capture`. `redact` (default) replaces each with `[REDACTED:<kind>:<fingerprint>]` before storage or embedding; `flag` stores it unchanged but still records the finding; `reject` refuses the write. Findings are recorded in the ingest log by kind and keyed fingerprint only, never the value. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_SECRET_SCAN_ALLOW` | empty | CSV of fingerprints as printed in a redaction marker (`k:` and 16 hex), or 16 to 64 hex digits of the value's SHA-256 (12-hex entries are ignored), to leave in place — for a string that matches a credential pattern but is not one. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_GITHUB_TOKEN` | unset | Token for `memrain connectors github sync` when `--token-file` is not given. A fine-grained, read-only token for the repositories you mirror is enough. Sent only to `api.github.com`; never stored, logged or put in an MCP payload. Allowlisted. | free |
| `MEMRAIN_GITHUB_MAX_REPOS` | `50` | Most repositories one connected GitHub account syncs (1 to 500). The repository picker refuses more, and an account whose saved list is longer syncs the first ones. Read by the app process. | free |
| `MEMRAIN_CONNECTOR_REQUEST_TIMEOUT_MS` | `60000` | Longest one connector request may take, answer and body (1 ms to 600000). Past it the attempt is aborted and retried like a network failure; each attempt sent counts against the run's request allowance, and a page that never answers moves no cursor. Applies to every connector. | free |
| `MEMRAIN_MICROSOFT_REQUESTS_PER_RUN` | `300` | Microsoft Graph requests one connected account's run may send, so a busy account leaves its organization's request budget to the others; the run picks up from its cursors next time. A positive whole number; anything else uses the default. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_SLACK_REQUESTS_PER_RUN` | `300` | Slack API requests one connected account's run may send, so its workspace's request budget reaches the other accounts; the run picks up from its cursors next time. A positive whole number; anything else uses the default. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_SLACK_SHARED_WINDOW_BYTES` | `67108864` (64 MB) | Memory the Slack connector may use for channel history that several runs share, estimated in bytes; the least recently used windows leave first. `0` turns sharing off, so each run reads the channel itself. Read once, when the app process first syncs Slack. | free |
| `MEMRAIN_CONNECTOR_GAP_HEAL_MINUTES` | `15` | Minutes a connector re-reads behind its watermark on each run, so an item whose update became visible late is not skipped. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_CONNECTORS_ENABLED` | off (`=1` on) | The one switch for OAuth connectors: accounts, the connect flow, `/admin/api/connectors` and the `connector_sync` daemon. Takes effect only with a usable connector key below; without one connectors stay closed and `memrain doctor` (`connector-accounts`) says why. Off, no account is synced or queued and no credential is opened, whatever each account's own setting. On, `connector_sync` is registered but stays disabled until the operator enables it: enable it with `memrain daemons enable connector_sync [--source ID]` (or `POST /admin/api/daemons/control`). It runs every 15 minutes per source with an enabled, active account, needs `MEMRAIN_DAEMONS=1` and, being paid, `MEMRAIN_DAILY_BUDGET_USD`. The GitHub connector command does not read it. Code-only. | free |
| `MEMRAIN_CONNECTOR_KEK` | unset | Base64 of the 32-byte key that seals connector tokens, bring-your-own OAuth client secrets and the Telegram bot token (AES-256-GCM; docs/connectors/TELEGRAM.md). Never stored in the database; each sealed row records only the key's id. Comes in through `.secrets/memrain.env`. To replace it, run `memrain connectors rotate-kek --old-file F --new-file F` with connectors off, switch the key, then rerun the command if doctor reports rows sealed by another key (it only touches those). The Telegram bot token is resealed with the rest. Code-only. | free |
| `MEMRAIN_CONNECTOR_KEK_FILE` | unset | Path to a file holding the same base64 key, for self-hosting. Refused unless only its owner can read it (`chmod 0400`). Set this or `MEMRAIN_CONNECTOR_KEK`, not both. Code-only. | free |
| `MEMRAIN_GOOGLE_OAUTH_CLIENT_ID` | unset | Client id of the operator's own Google OAuth client (type "Web application", authorized redirect URI `https://<host>/admin/connectors/callback/google`), used to connect Google Calendar, Gmail and Google Drive. A bring-your-own client saved in Admin → Connected accounts → Providers takes precedence. Connecting asks only for `openid email` plus the read-only scope of the service connected (`calendar.readonly`, `gmail.readonly` or `drive.readonly`, and those the brain's other Google accounts already hold) and refuses any grant that differs. While the client's consent screen is in "Testing" with an External user type, Google expires its refresh tokens after 7 days, so the account drops to `needs_reconnect` weekly until the app is published (or the user type is Internal). Comes in through `.secrets/memrain.env`. Code-only. | free |
| `MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET` | unset | The secret of that client. Read from the real environment only: `memrain config set` refuses to store it, since a `runtime_config` row would hold it in the clear. Never logged or returned by any route. Code-only. | free |
| `MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID` | unset | Application (client) id of the operator's own Microsoft Entra app (platform "Web", redirect URI `https://<host>/admin/connectors/callback/microsoft`), used to connect Outlook mail and calendar. A bring-your-own app saved in Admin → Connected accounts → Providers takes precedence, with its own tenant. Connecting asks only for `openid email offline_access User.Read` plus `Mail.Read` or `Calendars.Read` and refuses a grant with any other scope. For a deployment that sets the container environment itself: `fetch-secrets.sh` rewrites `.secrets/memrain.env` and drops hand-added lines, so the stock deployment uses the admin form instead. See [connectors/MICROSOFT.md](./connectors/MICROSOFT.md). Code-only. | free |
| `MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET` | unset | The secret value of that app. Read from the real environment only: `memrain config set` refuses to store it, since a `runtime_config` row would hold it in the clear. Never logged or returned by any route. Code-only. | free |
| `MEMRAIN_MICROSOFT_OAUTH_TENANT` | `common` | Who may sign in to that environment app: `common`, `organizations`, `consumers`, a directory id or a verified domain. It goes into the sign-in and token addresses, so it must match the app's supported account types (a single-tenant app needs its directory id). A value that is none of these makes connecting fail with `invalid_tenant`. Code-only. | free |
| `MEMRAIN_SLACK_OAUTH_CLIENT_ID` | unset | Client ID of the operator's own Slack app (Basic Information, App Credentials; redirect URL `https://<host>/admin/connectors/callback/slack`), used to connect Slack channels with the Connect button. A bring-your-own app saved in Admin → Connected accounts → Providers takes precedence; a pasted bot token needs neither. Connecting asks only for the bot scopes `channels:history channels:read users:read` (plus `groups:history groups:read` when private channels are ticked) and refuses a grant with any other scope. See [connectors/SLACK.md](./connectors/SLACK.md). Code-only. | free |
| `MEMRAIN_SLACK_OAUTH_CLIENT_SECRET` | unset | The client secret of that app. Read from the real environment only: `memrain config set` refuses to store it, since a `runtime_config` row would hold it in the clear. Never logged or returned by any route. Code-only. | free |
| `MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN` | `500` | Items one `connector_sync` run processes before it stops `partial` (`item_cap_reached`). It is checked before each page is fetched, and a fetched page is stored whole, so a run can go over it by up to one page; the next run resumes after that page. An item a first listing shows again unchanged counts towards no cap. Each account's daily item cap applies on top; old items (a first listing, a drive listed again, a longer history) leave a tenth of it, and a tenth of the account's dollar cap, to new ones, and every run reads what is new first. | bounds the embeddings one run can pay for |
| `MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN` | `100` | Items one run takes from streams still in their first listing (a newly connected drive, mailbox or channel), all such streams of the account together, in equal shares: each takes an even share of what is left, in turn, and the streams that spent theirs go round again for what the others did not need, so one large stream never starves the rest, and the turns rotate across runs (in stream id order, each run starts after the stream served last in the one before, recorded as `backfill_last`), so every backfilling stream is served within as many runs as there are of them. While any stream is backfilling, this cap is kept out of `MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN`: streams past their first listing take at most the rest, so a busy one never leaves the first listings nothing; items of streams past their first listing do not count toward it. It is checked before each page is fetched, and a fetched page is stored whole, so a run can go over it by up to one page (20 files for a drive); the overshoot counts toward the day. A stream is in its first listing from the run that finds it without a cursor until a run first reaches the end of it; the account records both in its settings (`backfill_started`, `backfill_done`) and the stream then takes the normal caps. A stream that already had a cursor before these records existed counts as past its first listing, except a Google Drive, OneDrive or SharePoint listing still under way. A drive listed again because the extractor learned new file types (files skipped as unreadable are read then) takes these caps too, whatever its records say. Past this cap the backfilling streams stop `partial` (`item_cap_reached`) and resume from their cursor next run, while streams past their first listing keep syncing. | spreads a new source's embeddings and database writes over the day |
| `MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_DAY` | `2000` | The same for the UTC day: once the account's first listings took this many items that day (`backfill_today` in its settings), they wait for the next day. The account's own daily item cap still applies, without the tenth kept for new items. With the defaults a 5,000-file drive fills over about three days. | same |
| `MEMRAIN_CONNECTOR_BACKPRESSURE_QUEUE` | `300` | Jobs due and waiting for a worker (connector runs left out) above which a run takes no item from streams in their first listing: it logs `connector backfill deferred: queue N`, stops with `backfill_deferred`, and still syncs its other streams and applies recorded deletions. The deferred streams resume from their cursor on a later run. A run that read everything new and left only old items for later counts as a good one (`success` or `nothing_new`, with `backfill_deferred` as the reason); it ends `partial` while a stream's new items wait for its first listing. | free |
| `MEMRAIN_CONNECTOR_MASS_DELETE_ITEMS` | `200` | Mass-delete guard, shared by upstream deletions and the retention sweep: a run deleting more than this many items deletes none of them at once. Pages past the retention window then wait for the owner (doctor, the notifications and the account's notices say so; the Connected accounts page confirms or keeps them). Items the provider reported deleted or cancelled are checked first, and so is every item that is only missing (from a full relisting, a resync, or answered "not found"), whatever its number: each sync run asks the provider about up to 100 of them by their ids, with the requests its reading left. One the provider shows to be gone is deleted without a question. One that is still there is read again. One the provider does not show either way, because the account may have lost access, keeps its page and waits for the owner to remove or keep it. When the provider gives no answer, Memrain asks again after 1, 3 and 7 days, then leaves the item to the owner as well. `memrain connectors deletions <account-id> --prove` shows what a run would find, without deleting anything. What a person chose to remove by leaving out a mail folder is not held. A page the owner keeps is not asked about again until its item is seen at the provider. An item that is gone is soft-deleted with its parts whatever anyone wrote on it, as `page_delete` leaves a page: a tombstone version, history kept, out of search, its fence facts gone, and a text-free `connector-delete` receipt. What was derived from it is removed with its search documents: its chronicle rows, facts and chronicle rows drawn from its chunks, and what synthesis distilled (atoms, takes, concepts narrated over its atoms, contradiction rows quoting its claims); and the atom and concept pages synthesis published from it are soft-deleted alongside unless someone edited them. `page_restore` brings it back until the purge removes it for good after the 30-day page soft-delete window, retiring the facts written on it; parts a shrunk item no longer has go the same way. | free |
| `MEMRAIN_CONNECTOR_MASS_DELETE_PCT` | `5` | The same hold when a run deletes at least `MEMRAIN_CONNECTOR_MASS_DELETE_MIN` items that are more than this percentage of the account's stored items. | free |
| `MEMRAIN_CONNECTOR_MASS_DELETE_MIN` | `10` | Floor of the percentage rule, so one deletion on a small account is not held every run. | free |
| `MEMRAIN_CONNECTOR_PRIVATE_SENDERS` | unset | Mail addresses and `@domain` entries (split by commas, spaces or new lines; `#` starts a comment) whose mail is stored but never read by a model. A Gmail or Outlook thread in which any of them is the sender or one of the first 100 To or Cc recipients of a message is saved and searchable as usual, with `ingest_tier: private` and `facts_extraction: false` in its truth. Every phase that sends stored page text to a model leaves such a page out: connector facts, the facts backfill and on-write extraction, dream synthesis (`MEMRAIN_DREAM_SYNTHESIS`), `MEMRAIN_ENRICH_THIN`, reflections, patterns, drift, the chronicle, the reply judge (`MEMRAIN_LOOPS_REPLY_JUDGE`), the paid contextual tier (`MEMRAIN_CONTEXTUAL_LLM`), auto-think and deep-synth. Search and embeddings are unchanged, and answers you ask for yourself (Ask, `think`, MCP clients) can still quote these pages. Applies to threads stored or updated after it is set; to re-mark stored threads after a change, run `memrain connectors tiers` (a read-only preview with a plan hash) and then `memrain connectors tiers --apply --expect <hash>` (database only, no model call). `memrain config set` refuses an entry that is neither an address nor an `@domain`; such an entry set in the environment is ignored with a warning. Separately, a bulk thread (a newsletter, a `List-Unsubscribe`, `Precedence: bulk` or `Auto-Submitted` mail, a no-reply sender) the account never wrote in is stored with `ingest_tier: record` and `facts_extraction: false`, so no model reads it either; a mail account set to "Do not save it" for bulk mail on the account (`mail_tiers: none` in its config) stores no page at all for such a thread when no one in it has a person page and it is not starred or flagged. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_CONNECTOR_RETENTION_DAYS_MAIL` | `180` | Days a connector page of mail threads is kept after its last activity. An account of any kind can have its own time, which wins over this one: the "How far back" choice on the account sets it when the chosen history is longer. After each sync run that did not stop for a reconnect, the run hard-deletes that account's pages past the window (at most 500 per run across every kind) with everything derived from them, leaving a text-free receipt in the ingest log. The pages newly past their window go through the mass-delete guard as one run: past it, none is deleted and they wait for the owner, who confirms (the next run deletes them) or keeps them (left alone until the item changes upstream). A page edited by hand since the connector last wrote it (a version an authenticated caller wrote, under any writer name; the brain's own writers that carry no credential, such as a secrets-audit redaction or an enrichment pass, do not count), or one that still carries a person's notes after later imports, is never deleted by retention: it is detached instead, with its parts, keeping its text, history and untrusted provenance but losing the connector's ownership and expiry (`origin: connector_detached`), so no later sweep, upstream deletion or disconnect removes it and no later version of the item writes over it; a text-free `connector-detach` receipt records it. A page no sync record maps to (its sync state was forgotten) counts toward the guard like the rest and, past it, is held for the owner the same way. A page soft-deleted upstream is left to the purge, and one restored after its item was deleted upstream is not swept. `0` or `off` keeps them indefinitely; a value under 30, read as a typo, or a malformed one fails the run instead of deleting. | free |
| `MEMRAIN_CONNECTOR_RETENTION_DAYS_CALENDAR` | `365` | Days a connector page of calendar events (a series counts from its latest listed occurrence) is kept after its last activity. After each sync run that did not stop for a reconnect, the run hard-deletes that account's pages past the window (at most 500 per run across every kind) with everything derived from them, leaving a text-free receipt in the ingest log. The pages newly past their window go through the mass-delete guard as one run: past it, none is deleted and they wait for the owner, who confirms (the next run deletes them) or keeps them (left alone until the item changes upstream). A page edited by hand since the connector last wrote it (a version an authenticated caller wrote, under any writer name; the brain's own writers that carry no credential, such as a secrets-audit redaction or an enrichment pass, do not count), or one that still carries a person's notes after later imports, is never deleted by retention: it is detached instead, with its parts, keeping its text, history and untrusted provenance but losing the connector's ownership and expiry (`origin: connector_detached`), so no later sweep, upstream deletion or disconnect removes it and no later version of the item writes over it; a text-free `connector-detach` receipt records it. A page no sync record maps to (its sync state was forgotten) counts toward the guard like the rest and, past it, is held for the owner the same way. A page soft-deleted upstream is left to the purge, and one restored after its item was deleted upstream is not swept. `0` or `off` keeps them indefinitely; a value under 30, read as a typo, or a malformed one fails the run instead of deleting. | free |
| `MEMRAIN_CONNECTOR_RETENTION_DAYS_CHAT` | `180` | Days a connector page of chat days is kept after its last activity. After each sync run that did not stop for a reconnect, the run hard-deletes that account's pages past the window (at most 500 per run across every kind) with everything derived from them, leaving a text-free receipt in the ingest log. The pages newly past their window go through the mass-delete guard as one run: past it, none is deleted and they wait for the owner, who confirms (the next run deletes them) or keeps them (left alone until the item changes upstream). A page edited by hand since the connector last wrote it (a version an authenticated caller wrote, under any writer name; the brain's own writers that carry no credential, such as a secrets-audit redaction or an enrichment pass, do not count), or one that still carries a person's notes after later imports, is never deleted by retention: it is detached instead, with its parts, keeping its text, history and untrusted provenance but losing the connector's ownership and expiry (`origin: connector_detached`), so no later sweep, upstream deletion or disconnect removes it and no later version of the item writes over it; a text-free `connector-detach` receipt records it. A page no sync record maps to (its sync state was forgotten) counts toward the guard like the rest and, past it, is held for the owner the same way. A page soft-deleted upstream is left to the purge, and one restored after its item was deleted upstream is not swept. `0` or `off` keeps them indefinitely; a value under 30, read as a typo, or a malformed one fails the run instead of deleting. | free |
| `MEMRAIN_CONNECTOR_RETENTION_DAYS_MEETING` | `365` | Days a connector page of meeting transcripts is kept after its last activity. After each sync run that did not stop for a reconnect, the run hard-deletes that account's pages past the window (at most 500 per run across every kind) with everything derived from them, leaving a text-free receipt in the ingest log. The pages newly past their window go through the mass-delete guard as one run: past it, none is deleted and they wait for the owner, who confirms (the next run deletes them) or keeps them (left alone until the item changes upstream). A page edited by hand since the connector last wrote it (a version an authenticated caller wrote, under any writer name; the brain's own writers that carry no credential, such as a secrets-audit redaction or an enrichment pass, do not count), or one that still carries a person's notes after later imports, is never deleted by retention: it is detached instead, with its parts, keeping its text, history and untrusted provenance but losing the connector's ownership and expiry (`origin: connector_detached`), so no later sweep, upstream deletion or disconnect removes it and no later version of the item writes over it; a text-free `connector-detach` receipt records it. A page no sync record maps to (its sync state was forgotten) counts toward the guard like the rest and, past it, is held for the owner the same way. A page soft-deleted upstream is left to the purge, and one restored after its item was deleted upstream is not swept. `0` or `off` keeps them indefinitely; a value under 30, read as a typo, or a malformed one fails the run instead of deleting. | free |
| `MEMRAIN_CONNECTOR_RETENTION_DAYS_FILE` | off | Days a connector page of a cloud-drive file (Google Drive, OneDrive, SharePoint) is kept after the file's last modification. Off by default: a file's page stays while the file exists upstream and goes when it is deleted, trashed or unshared there. Set, it sweeps like the other kinds (same guard, detach and receipt rules); a value under 30, read as a typo, or a malformed one fails the run instead of deleting. | free |
| `MEMRAIN_CONNECTOR_STALL_DAYS` | `7` | `memrain doctor` warns on a connector whose last clean run is older than this many days (it also warns when the last run was `auth_required` or `forbidden`). Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_MIGRATION_LOCK_TIMEOUT` | `10s` | Per-migration advisory-lock timeout (e.g. `10s`, `500ms`, `5min`). Fail-loud on a malformed value. | free |
| `MEMRAIN_LOCK_STEAL_GRACE_SECONDS` | derived: 2 × (TTL in seconds ÷ 6), min `60` s | Grace before a stale cycle-lock holder can be taken over. Auto-derived from TTL when unset. Telegram messages do not use it: they are taken over after one minute. | free |
| `MEMRAIN_EXTRACT_STALE_BATCH` | `50` | Batch size for the stale-links re-extract sweep. | free |
| `MEMRAIN_EXTRACT_TIME_BUDGET_MS` | `1800000` (30m) | Wall-clock budget for one stale-extract invocation. `--catch-up` removes the cap. | free |
| `MEMRAIN_EMBED_CONCURRENCY` | `8` | Max in-flight embed calls in the backfill fan-out pool; a full backfill is ~pool-size faster than serial. | free |
| `MEMRAIN_REEMBED_ON_SIGNATURE_CHANGE` | off (`=1` on) | Re-embed a chunk when the embed signature (model/dim/wrapper) changes, not just when its text changes. Opt-in by design — a bare toggle can trigger a large re-embed. | free (Bedrock embed) |
| `MEMRAIN_FACT_DECAY` | off (`=1` on) | Apply confidence decay to aging facts. | free |
| `MEMRAIN_FACT_TYPES` | off (`=1` on) | Typed facts: new extractions may tag team, manager, compensation, status, plan, valuation, budget, lead and vendor slots (lead and vendor per function, `lead:ops`) on person, company, organization and project pages; a wider change cue (corrections, "scratch that") ends earlier values; `entity_facts`, `entity_recall` and `query` show each changed slot's history; and the query facts block also matches the words of a fact's entity key. Stored facts are never re-typed; see what it would do first with `memrain facts types --preview`. | free (the slot tagging call already runs) |
| `MEMRAIN_FACTS_DEDUP` | off (`=1` on) | Insert-time fact dedup/supersede: a cosine-0.95 fast-path collapses near-identical tuples; off means exact-tuple dedup only. | free |
| `MEMRAIN_FACTS_DEDUP_LLM` | off (`=1` on) | Adds a paid classifier step to `MEMRAIN_FACTS_DEDUP` for the ambiguous near-duplicates the cosine fast-path can't decide. Inert unless `MEMRAIN_FACTS_DEDUP` is also on. | **paid (LLM)** |
| `MEMRAIN_FACTS_FENCE` | on (`=0` off) | Fence guard: a dedup supersede never suppresses an operator's fenced fact claim. Kill switch — leave on. | free |
| `MEMRAIN_TYPED_LINKS` | off (`=1` on) | Infer typed relations on links (opt-in; a wrong inferred relation is worse than none). | free |
| `MEMRAIN_LINK_VERB_INFER` | off (`=1` on) | Infer link verbs from surrounding text. | free |
| `MEMRAIN_GAZETTEER` | off (`=1` on) | Gazetteer-based auto-linking of known entities. | free |
| `MEMRAIN_MEETING_TIMELINE` | off (`=1` on) | Extract meeting entries into the timeline during the cycle. | free |
| `MEMRAIN_WIKILINK_CANONICALIZE` | built-in | Canonicalize wikilink slugs to their target pages. | free |
| `MEMRAIN_WIKILINK_TRGM` | built-in | Use trigram similarity to resolve fuzzy wikilink slugs. | free |
| `MEMRAIN_SALIENCE_HIGH_TAGS` | built-in | CSV of tags treated as high-emotion/high-salience in salience recompute. | free |
| `MEMRAIN_CONFIG_PATH` | built-in | Override path to the on-disk config file. | free |
| `MEMRAIN_AUDIT_DIR` | built-in | Directory for the weekly audit file. | free |
| `MEMRAIN_WASM_DIR` | built-in | Override path to the tree-sitter WASM parser directory. | free |
| `MEMRAIN_INGEST_MAX_BYTES` | `1048576` (1 MiB) | Payload cap for `POST /ingest`, counted as the body streams. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_FILE_EXTRACT_MAX_BYTES` | `20971520` (20 MiB) | Largest document (PDF, Office, Outlook `.msg`, OpenDocument, RTF) converted to text by `memrain capture --file` and `POST /ingest`; a bigger file is refused whole. `POST /ingest` bodies are also held to `MEMRAIN_INGEST_MAX_BYTES`. | free |
| `MEMRAIN_FILE_EXTRACT_MAX_CHARS` | `2000000` | Most characters of text kept from one document; the rest is cut. | free |
| `MEMRAIN_FILE_EXTRACT_MAX_PARTS` | `500` | Most PDF pages, sheets or slides read from one document; later ones are skipped. | free |
| `MEMRAIN_FILE_EXTRACT_MAX_ROWS` | `5000` | Most rows read from one sheet or CSV file. | free |
| `MEMRAIN_FILE_EXTRACT_TIMEOUT_MS` | `30000` | Time allowed to convert one document before it is refused as timed out. A PDF, Office, Outlook, OpenDocument or RTF file is converted in a child process, which is killed at this deadline. | free |
| `MEMRAIN_FILE_EXTRACT_MAX_MEMORY_MB` | `512` | Memory the conversion child may add, past what it holds once its parser is loaded, before it is killed and the document refused as too large. | free |
| `MEMRAIN_INGEST_EXTRACT_MAX_INFLIGHT` | `2` | Documents `POST /ingest` converts at once across all clients (each client converts one at a time); a request over either limit gets `429` with `Retry-After`. | free |
| `MEMRAIN_FOLDER_WATCH` | on (`=0` off) | Watch folder sources for changes (`memrain sources add --kind folder`). A watch starts after a `folder_sync` run finds its folder online and stops when one finds it offline; a change queues a run once events settle. Without it the `folder_sync` daemon still rescans every 15 minutes. Only serve watches. Code-only. | free |
| `MEMRAIN_FOLDER_WATCH_DEBOUNCE_MS` | `5000` | How long a folder must be quiet after a change before a sync is queued; a steady stream of changes still queues one at least every ten periods. Code-only. | free |
| `MEMRAIN_FOLDER_WATCH_POLL` | off (`=1` on) | Poll folder sources instead of waiting for change events. Network shares (SMB, NFS) often deliver no events; the 15-minute rescan catches changes either way. Code-only. | free |
| `MEMRAIN_IMAGE_OCR` | off (`=1` on) | Folder sources read PNG, JPEG, GIF and WebP images (sniffed from their bytes) with the utility model (Claude Haiku on Bedrock, about $0.003 an image): each new or changed image is sent once and its page holds the text read from it; the image itself is never stored. Like every paid path it needs a brain-wide `MEMRAIN_DAILY_BUDGET_USD`: while that is unset no image is sent and its page holds the file name until the cap is set. A zero-byte image is refused before any model call, and one over 3.75 MB keeps a file-name page without a call. Text that reads as instructions to an AI (the write gate's detector) is held back: the page says it was held and names the families matched, never the text. A failed call leaves the image unread; it is tried again after an hour, then after twice as long each time, up to about five days, and at once when the file changes. Images refused as unsupported before it was switched on are read at the next sync. `memrain doctor` (`image-ocr`) shows today's counts. Off, images stay unread as before. Set with `memrain config set`; not compose-allowlisted. | cheap (Haiku) |
| `MEMRAIN_IMAGE_OCR_DAILY_USD` | `0.60` | Image OCR's own daily dollar cap, booked to the spend client `image-ocr` (about 200 images). Once today's spend plus one image's estimate would pass it, an image gets a page holding only its file name and is read at a later sync with budget; `memrain doctor` warns. `0` reads no image. Set with `memrain config set`; not compose-allowlisted. | cheap (Haiku) |
| `MEMRAIN_PAGE_MAX_BYTES` | unset (off) | Upper bound, in UTF-8 bytes, on a page body written through `page_put` / `page_append` / `page_edit`, the CLI and importers. Unset: no limit beyond the HTTP request cap. Set (for example `2097152` for 2 MiB): a write whose resulting body exceeds it fails with `page_too_large`; a page already over the limit can still change its title or truth. A malformed value fails the write rather than running uncapped. | free |
| `MEMRAIN_REQUIRE_WRITE_PRECONDITION` | `off` | What MCP `page_put` does when it would overwrite an existing page without `expected_version` (and without `force`): `off` writes as before, `warn` writes and adds a warning, `refuse` (also `1`/`true`) fails with `precondition_required` and the current version. Creates always pass. With `warn`/`refuse`, a replacement under half of a live body larger than 32 KiB is also refused (`page_shrink_refused`, byte counts); use `page_edit` or explicit `allow_shrink:true`. The existing `force:true` and `off` bypasses remain. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_SECRET_SCAN_HIGH_ENTROPY` | on | Redacts high-entropy values assigned to secret-looking keys (`password=`, `api_key:` …). `0`, `false`, `off` or `no` disables it. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_SECRET_SCAN_ECHO` | on | Also redacts bare repeats of a value already caught in the same write. `0`, `false`, `off` or `no` disables it. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_CODE_SECRET_SCAN` | on | Scans source files for credentials before the code indexer chunks them (line numbers are kept). `0` turns it off. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_OUTPUT_REDACTION` | on | Scans what retrieval tools return to non-operator callers and replaces credentials with `[REDACTED:<kind>:<fp>]`; ids, slugs and hashes pass unchanged. Honours `MEMRAIN_SECRET_SCAN_ALLOW`. `0`, `false`, `off` or `no` disables it. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_INGEST_TRANSCRIPT_MAX_BYTES` | `8388608` (8 MiB) | Largest session log `POST /ingest` accepts from `memrain transcripts push` (and the CLI reads); a bigger log is refused whole, never truncated. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_TRANSCRIPT_MAX_FILE_BYTES` | `104857600` (100 MiB) | Largest export `memrain transcripts ingest` accepts; a bigger file is refused whole, never truncated. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_MAX_FENCES_PER_PAGE` | `100` | Fenced code blocks per markdown page that are chunked as code. | free |
| `MEMRAIN_BODY_TIMELINE` | on (`=0` off) | Turns `## Timeline` bullets, `### YYYY-MM-DD` headers and `[Source: X, YYYY-MM-DD]` citations in a written page into timeline events. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_TIMELINE_ANCHOR` | off (`=1` on) | Writes one anchor timeline event per dated page, a capped batch per run. | free |
| `MEMRAIN_RECHUNK_SWEEP` | off (`=1` on) | Cycle phase that re-chunks and re-embeds documents written by an older chunker version, a bounded batch per tick. | Titan embeds |
| `MEMRAIN_RECHUNK_SWEEP_MAX` | `25` | Max documents per tick. | — |
| `MEMRAIN_RECHUNK_SWEEP_MAX_CHARS` | `1000000` | Character budget per tick; at least one document always runs. | — |
| `MEMRAIN_DOCTOR_JOB_WEDGE_SEC` | `3600` | Seconds a running job may go without progress before `doctor` calls it wedged. | free |
| `MEMRAIN_HNSW_ZOMBIE_SWEEP` | off (`=1` on) | Drops invalid (half-built) vector indexes at boot. Postgres only, best-effort. `doctor` reports them either way. Set with `memrain config set`; not compose-allowlisted. | free |
| `MEMRAIN_PG_POOL_MAX` | `10` | Postgres connection pool size. | free |
| `MEMRAIN_PG_POOL_RESERVE` | off (`=1` on) | Keeps one pool connection free: the maintenance cycle, the embed backfill and the contextual re-embed share at most `MEMRAIN_PG_POOL_MAX` − 1 slots, so `/health`, job claims and lock renewals never queue behind them. A job started inside another takes no second slot. | free |
| `MEMRAIN_SEARCH_MAX_CONCURRENT` | unset (unbounded) | Upper bound on searches running at once in one process; further searches wait their turn. A malformed value is ignored. | free |
| `MEMRAIN_PG_APPLICATION_NAME` | unset | `application_name` on every Postgres connection, shown in `pg_stat_activity` (for example `memrain:<tenant>:serve`). Characters outside `A-Z a-z 0-9 : . _ -` are dropped; at most 63. No personal data belongs here. | free |
| `MEMRAIN_PG_POOL_PROCESSES` | `1` | How many processes open a `MEMRAIN_PG_POOL_MAX` pool against this database (serve, worker, other containers). Read only by doctor `db-connection-budget`, which warns when the planned pools or the open connections pass 80% of `max_connections` minus the superuser reserve. | free |
| `MEMRAIN_PG_STATEMENT_TIMEOUT_MS` | `30000` | `statement_timeout` for the engine's sessions. Migrations use their own. Not sent in pooler mode: there the database role's `statement_timeout` applies. | free |
| `MEMRAIN_PG_SSLMODE` | `require` | `verify-full` checks the database's TLS certificate and host name on every connection; `require` (the default, as before) encrypts without checking. `sslmode=disable` in the URL still turns TLS off; together with `verify-full` it stops the process. Any other value stops the process. Doctor `postgres-tls` reports the mode. Env-only. | free |
| `MEMRAIN_PG_SSL_ROOT_CERT` | unset | Path to the CA bundle `verify-full` checks against (for RDS, the region's bundle from AWS); unset uses the system store. A file that cannot be read or holds no certificate stops the process. Env-only. | free |
| `MEMRAIN_PG_POOLER` | unset | `pgbouncer` when `MEMRAIN_POSTGRES_URL` points at a PgBouncer in transaction mode (1.21 or newer, `max_prepared_statements` above 0). The engine then sends no session startup parameter except `application_name`, so the role must carry `statement_timeout` and `idle_in_transaction_session_timeout`, and doctor `db-connection-budget` fails when either reads `0` through the pool. A login role is refused. Migrations and DDL (`hnsw sweep|rebuild`, the boot zombie sweep, `apply-migrations`) go over `MEMRAIN_POSTGRES_DIRECT_URL`. Any other value stops the process. Env-only. | free |
| `MEMRAIN_POSTGRES_DIRECT_URL` | unset | The database itself, bypassing the pooler. Read only in pooler mode, where migrations and DDL require it: without it they are refused with `pooler_migration_refused` before any statement is sent, and the server does not start. Env-only. | free |
| `MEMRAIN_PG_PREPARE` | on | `0` turns off postgres-js's named prepared statements. Read only in pooler mode, as a fallback for a pooler that does not track them. | free |
| `MEMRAIN_MIGRATION_STATEMENT_TIMEOUT` | `30min` | Statement timeout for one migration (`600s`, `30min`, milliseconds). Fail-loud on a malformed value. | free |
| `MEMRAIN_MIGRATE_BACKOFF_MS` | unset (5s/15s/45s) | Replaces the migration retry backoff with one fixed delay. For tests. | free |
| `MEMRAIN_BULK_MAX_RETRIES` | built-in | Retries for a transient database error in bulk work. `0` disables retries. | free |
| `MEMRAIN_NO_DB_CONFIG` | off (`=1` on) | Skips the `memrain config set` overlay: stored `MEMRAIN_*` values are normally applied at boot where the real environment leaves a key unset. Also skips safe-boot bookkeeping: the manual way out of a bad stored setting. | free |
| `MEMRAIN_PGLITE_AUTO_ANALYZE` | off (`=1` on) | PGLite only (it has no autovacuum). After each maintenance cycle and each `memrain import --apply`, runs `ANALYZE` on the hot tables (`pages`, `chunks`, `embeddings`, `entity_facts`, `links`) whose live row count has drifted from the planner estimate by more than max(500, 10%). Postgres is left to autovacuum; doctor `planner-stats` reports stale statistics on both engines. | free |
| `MEMRAIN_PGLITE_NO_LOCK` | off (`=1` on) | Skips the lock file that stops two processes opening one PGLite directory. Only for a filesystem that cannot hold it. | free |
| `MEMRAIN_TEST_PGLITE_TEMPLATE` | unset | Test-only. A new PGLite directory starts as a copy of this already-migrated one; `scripts/test-sharded.sh` sets it. Never set it in `.env` or compose. | free |

When the event-loop watchdog is enabled, an independent worker watches a
one-second main-thread heartbeat. Two observed heartbeats arm it; a delay in
the observer itself resets the stall window, so a suspended process does not
immediately trip on resume. An armed, continuous stall prints a fixed
diagnostic and sends the process `SIGTERM`, followed by `SIGKILL` after five
seconds if graceful shutdown has not stopped the observer. Normal shutdown
stops the watchdog first. Asynchronous network waits keep the heartbeat alive;
this setting does not replace a job timeout. It makes no database probes or
lease changes and adds no inference cost. To disable it, unset or blank the
environment variable and restart; `0` is not an off value.

### Maintenance mode

Four switches control the work `serve` starts on its own at boot. They are
read from the environment only: a `runtime_config` row can never set them, so
a leftover row cannot stop the worker for good or restart work during
maintenance. All four are in the compose allowlist with an empty default.

| Variable | Default | What it does | Cost |
|---|---|---|---|
| `MEMRAIN_MAINTENANCE` | off (`=1` on) | Maintenance mode. Forces the three switches below off, whatever they say, and skips the boot sweep of expired OAuth tokens, so a server in maintenance writes nothing by itself. `/health` then carries `"maintenance":true` and `deploy/deploy.sh` does not start the ingress. | free |
| `MEMRAIN_BOOT_CODE_SWEEP` | on (`=0` off) | Registers the code roots and queues a sweep of them at each start (a background job; without the jobs worker the sweep runs right away). | free |
| `MEMRAIN_JOBS_WORKER` | on (`=0` off) | Starts the jobs worker. Off, a submitted job stays `pending` and nothing claims it. | free |
| `MEMRAIN_CYCLE` | on (`=0` off) | Starts the maintenance cycle loop, whatever `MEMRAIN_DREAM_INTERVAL_S` says. | free |

An empty value counts as unset. Any value other than `0` or `1` fails closed:
it turns maintenance on, or turns a switch off, and the boot log names the
invalid switch. When anything is off, `serve` prints one line such as
`[memrain] maintenance=on code_sweep=off jobs_worker=off cycle=off`.

`memrain status` reports a `quiescence` block: the running state of the
switches, plus counts of running and leased jobs and of live cycle and worker
locks. `memrain status --quiescent` exits 0 only when maintenance is on (or
all three switches are off) and no job, cycle or worker is active; otherwise
it exits 3 and prints what failed.

To prove that nothing changed across a maintenance step, compare two outputs
of `deploy/memrain/scripts/sql/data-manifest.sql`. It is a read-only psql
script that prints one line per table (row count and SHA-256 over every row),
sequence, function, trigger and column list. Run it from the checkout:

```bash
psql "$POSTGRES_URL" -X -A -t -q -v ON_ERROR_STOP=1 \
  -f deploy/memrain/scripts/sql/data-manifest.sql > before.txt
# ... the step ...
psql "$POSTGRES_URL" -X -A -t -q -v ON_ERROR_STOP=1 \
  -f deploy/memrain/scripts/sql/data-manifest.sql > after.txt
diff before.txt after.txt   # exit 0: identical
```

Every line counts; explain any difference from the diff lines themselves.
psql cannot open a PGLite data directory: for a PGLite install, keep a copy
of the stopped data directory instead.

### Explicit maintenance previews

These commands default to read-only previews, do not run as deployment steps,
and do not invoke models. The syntax below uses placeholders; review the actual
preview before choosing an apply operation.

```text
memrain atoms-retire --source-ref DOC --completed-hash HASH16
memrain atoms-retire --source-ref DOC --completed-hash HASH16 --apply --plan-hash HASH64
```

`DOC` is the exact source document ID. `HASH16` is its authoritative completed
atom hash; `HASH64` is the exact hash returned by the preview. The preview lists
eligible and held pages plus `truncated`. Apply rechecks the source and each
page and soft-deletes only proven stale automatic pages. Manual edits and
ambiguous legacy pages are held, not guessed from titles or footers. Page
history remains intact. Apply exits 1 when any targets are held or the plan is
truncated; a stale plan requires a fresh preview.

```text
memrain purge-leftovers
memrain purge-leftovers --apply --plan-hash HASH64 --export FILE
memrain purge-leftovers restore --from FILE
```

`purge-leftovers` previews what purges that ran before synthesis cleanup left
behind: atoms, atom pages, takes and contradiction rows whose source document
no longer exists (page slugs are left to the page purge, since a rename moves a
page without its takes), the concepts narrated over them (rebuilt or retired as a purge does
now), and live facts written on a page that is gone. Facts that only name a
gone page as their source, with no purge receipt, are listed and kept. The
preview prints every row with its source, action and reason, and `plan_hash`;
`doctor` reports the same counts as `purge-leftovers`. Apply re-plans inside
one transaction, refuses a different hash, writes every row it is about to
change to `FILE` (a new file, mode 0600), and then applies. The synthesis
tables have no soft delete, so that export is the undo: `restore --from FILE`
puts the rows, the pages' earlier text and the retired facts back. It refuses
when a page or concept it touched changed since the apply, and works only
while the pages it hid are still soft-deleted (the 30-day page TTL). Apply and
restore drop the search mirrors of the pages they rewrite and rebuild them
from the new text right after the commit; a page whose mirror could not be
rebuilt is listed under `mirrors.failed` with `next: memrain cycle --phases
mirror-pages`, which retries it.

```text
memrain erase forgotten --source SOURCE [--fact-ids ID1,ID2] [--deleted-pages SLUG1,SLUG2]
memrain erase forgotten --source SOURCE [--fact-ids ID1,ID2] [--deleted-pages SLUG1,SLUG2] --apply --plan-hash HASH64
```

Erasure requires one exact source and 1–100 explicit unique fact IDs and/or
deleted page slugs. Facts must already be forgotten or provably withdrawn;
supersession alone is insufficient. Facts with dimension metadata are held
because their reinsertion guard is not supported. Live pages are refused.
Preview reports IDs, slugs, per-table counts and hashes, and blockers without
printing stored content. A blocked preview exits 2. Apply requires the exact
preview hash and rechecks the complete dependency snapshot under locks;
stale, busy or blocked operations delete nothing. Withdrawal guards retain
non-text claim keys to prevent reinserting erased facts.

Run erasure in a planned quiet period with jobs and cycle workers stopped.
Active jobs or worker/cycle locks, replay receipts, unselected references or
copies, unknown dependencies, and unproven ownership block the operation.
The command does not stop workers itself. Its census is capped at 50,000 rows
and 32 MiB of JSON; exceeding either cap refuses erasure. Apply locks the
public-schema tables while checking dependencies and can briefly block other
writers. Lock waits are capped at two seconds; statements at 30 seconds, with
60-second work checks.

Erasure permanently removes selected SQL rows and modeled dependencies,
including selected deleted-page history and mirrors. It does **not** erase
PostgreSQL dead tuples or WAL, backups, external files, exports, client copies,
external logs, paraphrases or unlinked fragments. Reverting the program cannot
restore erased rows. It creates no automatic backup and is never applied
automatically by deployment, a maintenance cycle or an MCP tool.

### CLI exit codes

When a `memrain` command stops on a structured error, the exit code says what
kind of failure it was, so a cron job or CI step can decide whether to retry:

| Code | Meaning |
|---|---|
| `0` | Success. |
| `1` | Any other failure (a refusal, a permission or version conflict, an unexpected error). |
| `2` | Usage error or invalid input (`error_class: invalid_request`). Fix the command before running it again. |
| `75` | Retryable failure (`retryable: true`, such as a busy or timed-out database). The same command may succeed later. |

Commands that document their own codes keep them: `memrain eval` exits `2`
before scoring when the qrels are stale, and `memrain status --quiescent`
exits `3` while maintenance is not quiescent. Argument checks inside a command
return their documented code directly.

---

## 7. Terraform infrastructure variables

Set in `terraform/terraform.tfvars` (generated by `scripts/init.sh`). Full
schema in `terraform/variables.tf`.

| Variable | Default | Description |
|---|---|---|
| `aws_region` | `eu-west-1` | AWS region for the stack. |
| `aws_profile` | `default` | AWS CLI profile (matches `~/.aws/config`). |
| `tfstate_region` | `eu-central-1` | Region of the S3 bucket holding terraform state (often differs from `aws_region`). |
| `domain` | `""` | Public root domain (e.g. `example.com`). Used by the Cloudflare Tunnel and OAuth flows. |
| `subdomain` | `brain` | Subdomain serving the public MCP (e.g. `brain` → `brain.example.com`). |
| `memex_subdomain` | `null` | DEPRECATED alias of `subdomain`; when set it still wins, and a `check` warns. Removed in 0.2.0. |
| `github_owner` | `""` | GitHub username/org owning the public repo. |
| `repo_name` | `memrain` | Public repo name; used for tags, S3 keys, tfstate prefix. |
| `secrets_prefix` | `memrain` | Secrets Manager namespace — every secret is `<secrets_prefix>/<name>`. |
| `use_ssh_deploy_key` | `false` | Only true while migrating from a private SSH-clone flow. Public installs leave false (HTTPS clone). |
| `deploy_key_store` | `secretsmanager` | Where the deploy key lives when `use_ssh_deploy_key = true`: the Secrets Manager secret, or `ssm` for a free standard-tier SecureString parameter `/<secrets_prefix>/github-deploy-key`. Only the chosen placeholder is created. |
| `ssh_public_key` | `""` | Public key to register as the EC2 key pair. Empty skips key-pair creation (SSM replaces SSH). |
| `project_name` | `memrain` | Prefix for AWS resource names + on-host paths (`/opt/<project>`, `/mnt/<project>-efs`). Changing it on an existing stack renames about 20 ForceNew resources: pin every name first (UPGRADING step 0). |
| `app_slug` | `memrain` | Application slug in the RDS names (`<project_name>-<app_slug>`): instance identifier, subnet group, parameter group. |
| `db_name` | `memrain` | Postgres database created with the RDS instance. Ignored once the instance exists (ForceNew); rename an existing database in SQL. |
| `db_username` | `memrain` | RDS master user. Ignored once the instance exists (AWS cannot rename it). |
| `rds_apply_immediately` | `false` | Apply RDS modifications now instead of in the next maintenance window. Set true only for the apply that needs it. |
| `efs_creation_token` | `null` → `<project_name>-data` | EFS creation token. Immutable on an existing file system: pin the current value. |
| `secrets_read_prefixes` | `[]` → `[secrets_prefix]` | Secret prefixes the instance role may read. List a second one while secrets move between prefixes. |
| `instance_type` | `t4g.medium` | EC2 instance type (Graviton ARM64). Must be ARM64-compatible unless you also change the AMI filter. |
| `ebs_volume_size` | `20` | Root EBS volume size (GB). |
| `vpc_cidr` | `10.0.0.0/16` | VPC CIDR block. |
| `public_subnet_cidr` | `10.0.1.0/24` | Public subnet CIDR for the primary AZ. |
| `availability_zone` | `eu-west-1b` | AZ for the primary subnet. |
| `multi_az_subnet_cidrs` | `{eu-west-1a=10.0.2.0/24, eu-west-1c=10.0.3.0/24}` | Extra subnets to satisfy the RDS multi-AZ subnet group. |
| `bedrock_allowed_regions` | EU family + `us-east-1` | Regions where the instance role may invoke the expensive Claude models; an IAM Deny blocks `anthropic.claude-*` elsewhere. |
| `bedrock_rerank_region` | `eu-central-1` | The one region where the instance role may call the Bedrock Rerank API and Amazon Rerank 1.0 (`MEMRAIN_RERANK_PROVIDER=bedrock`); keep it equal to `MEMRAIN_RERANK_REGION`. |
| `bedrock_model_id` | `eu.anthropic.claude-haiku-5-5` | Bedrock CRIS inference-profile id for the primary model, validated against an allowed list. The **runtime** utility tier is the built-in Claude Haiku default (overridable per feature with the `MEMRAIN_<FEATURE>_MODEL` keys, or with `MEMRAIN_UTILITY_MODEL`); this terraform var is informational: it feeds only the `bedrock_model` output, and IAM does not reference it. |
| `alarm_email` | `""` | Creates an SNS topic and subscribes this address to it. The stack ships no CloudWatch alarm, so nothing is sent until you point an alarm of your own at the topic. Empty creates neither. |
| `ssh_allowed_cidr` | `""` | CIDR allowed inbound SSH. Empty disables SSH — use SSM Session Manager. |
| `enable_vpc_endpoints` | `false` | Enable interface VPC endpoints (Bedrock, SM, SSM, Logs). ~$43/mo — off for personal use. |
| `enable_cloudtrail` | `true` | Enable CloudTrail API auditing (logs in S3, 90-day retention). |
| `repo_url` | `""` | Git URL the EC2 clones at first boot. HTTPS for public repos; SSH form needs `use_ssh_deploy_key = true`. |
| `ingress_mode` | `cloudflare` | How the public MCP endpoint is reached: `cloudflare` (Cloudflare Tunnel sidecar, no inbound ports) or `caddy` (Caddy terminates TLS on the instance, opens inbound 80/443). |
| `caddy_manage_dns` | `true` | `caddy` ingress only: create the `<subdomain>.<domain>` A record in the domain's Route53 hosted zone. Set false when DNS lives elsewhere and create the record to the instance EIP yourself. |
| `efs_backup` | `true` | AWS Backup's daily EFS backups (35-day retention). Set false only if another backup covers the mount. |
| `bedrock_batch_enabled` | `false` | Create the Bedrock batch role, the instance's right to start batch jobs, and a 7-day cleanup rule for the batch prefix (`terraform/bedrock_batch.tf`). |
| `bedrock_batch_prefix` | `bedrock-batch/` | Key prefix in the scripts bucket for batch inputs and answers. |
| `bedrock_batch_model` | `anthropic.claude-sonnet-5-5` | Model the batch role may invoke, through the `eu.` profile, in the EU regions of `bedrock_allowed_regions`. |

> The `bedrock_model_id` var does not change what runs:
> the **retrieval brain calls only Anthropic models via Bedrock at runtime** —
> Claude Haiku for the utility tier (built-in default, overridden by
> `MEMRAIN_UTILITY_MODEL`) and Claude Sonnet for the paid slices
> (`MEMRAIN_FACTS_MODEL`). Amazon Nova was removed from the request path.

### Resource name variables

Every AWS resource name resolves through a variable that defaults to `null`,
which derives the name as shown (`<p>` is `project_name`, `<acct>` the AWS
account id). A new install leaves them unset. An install created before the
rename pins each one to its current value (UPGRADING step 0): most of these
names are ForceNew, and the data-bearing resources carry `prevent_destroy`.

| Variable | Derived default |
|---|---|
| `rds_identifier` | `<p>-<app_slug>` |
| `db_subnet_group_name` | `<p>-<app_slug>` |
| `db_parameter_group_name` | `<p>-<app_slug>-pg16` |
| `ec2_sg_name` | `<p>-sg` |
| `rds_sg_name` | `<p>-rds` |
| `efs_sg_name` | `<p>-efs-sg` |
| `vpc_endpoints_sg_name` | `<p>-vpc-endpoints-sg` |
| `iam_role_name` | `<p>-role` |
| `instance_profile_name` | `<p>-instance-profile` |
| `custom_policy_name` | `<p>-custom-policy` |
| `efs_client_policy_name` | `<p>-efs-client` |
| `log_group_name` | `/<p>/app` |
| `sns_topic_name` | `<p>-alarms` |
| `scripts_bucket_name` | `<p>-scripts-<acct>` |
| `cloudtrail_bucket_name` | `<p>-cloudtrail-<acct>` |
| `cloudtrail_name` | `<p>-trail` |
| `key_pair_name` | `<p>-key` |
| `postgres_url_secret_name` | `<secrets_prefix>/memrain-postgres-url` |
| `public_bearer_secret_name` | `<secrets_prefix>/memrain-public-bearer` |
| `internal_token_secret_name` | `<secrets_prefix>/memrain-internal-token` |
| `tunnel_token_secret_name` | `<secrets_prefix>/cloudflared-tunnel-token` |
| `deploy_key_secret_name` | `<secrets_prefix>/github-deploy-key` |

---

## Legacy names

Installs from before the rename to Memrain keep working in 0.1.x without
changes. The old names below are read as a fallback. **All of them are removed
in 0.2.0, which refuses to start while a legacy name is still in use**, so
move to the new names (UPGRADING.md) before taking 0.2.0. Data written by
older versions stays readable for good: fence markers, token and client ids
and stored values need no migration.

**Environment variables.** Every `MEMEX_X` variable is read as `MEMRAIN_X`.
The new name wins: a legacy value applies only when `MEMRAIN_X` is unset or
empty, and when both are set to different values `MEMRAIN_X` is used and
`serve` names the key at boot (never the value). An empty legacy value counts
only when `MEMRAIN_X` is not set at all. Compose resolves the host `.env` the
same way (`${MEMRAIN_X:-${MEMEX_X:-default}}`), so a legacy `.env` still
works, and `memrain doctor` warns while a legacy name is in use.

**Stored settings (`memrain config set`).** The `runtime_config` table is
read under both prefixes, and the overlay applies a key only where the
environment leaves it unset. For a knob `X`, highest first:

1. the environment variable `MEMRAIN_X`, even when empty;
2. the environment variable `MEMEX_X`;
3. a stored `MEMRAIN_X` row;
4. a stored `MEMEX_X` row, only when no `MEMRAIN_X` row exists;
5. the built-in default.

`memrain config set` stores `MEMRAIN_X` even when given `MEMEX_X`, and
leaves an older `MEMEX_X` row in place, where the new row shadows it.
`memrain config unset` under either spelling removes both names, and so does
`config unset --pattern` with a `MEMRAIN_` or `MEMEX_` prefix, so a shadowed
row cannot come back. `MEMEX_NO_DB_CONFIG=1` still switches the overlay off
like `MEMRAIN_NO_DB_CONFIG=1`. `memrain doctor` warns about each stored
`MEMEX_X` row that has no `MEMRAIN_X` row (re-set it with `memrain config set`
before 0.2.0) and lists shadowed rows as information only.

A stored value that fails its setting's rule (a word where a number belongs)
is skipped at boot and logged by key name, so the knob keeps its default
instead of aborting the boot. The admin shows such a row as invalid.

**Restart and safe boot.** Under compose (`MEMRAIN_SUPERVISED=1`) the admin's
**Restart Memrain** stops accepting requests, lets those in flight finish
(MCP calls included, up to 10 s), stops the background work, closes the
database and exits with code 75; `restart: unless-stopped` starts it again.
Admins stay signed in; what they confirmed with a passkey is asked again. At
most one restart per 2 minutes and six per hour; each is in the settings audit.
Each boot is counted before stored settings apply, and counts as good once
the process is up, every background loop has ticked once and `/health` has
stayed ok for 60 s. After two boots at the same settings revision fail
(crashed at boot or any time before that mark; a clean stop does not count),
the next boot applies the
last known-good settings instead, and keeps doing so until a setting changes;
the admin shows a banner. With no good boot yet, it applies none. A security
guard keeps its stored value whenever that is the tighter one, a credential
always keeps its stored value, and a spend cap keeps the lower one.
Out of a loop by hand: set `MEMRAIN_NO_DB_CONFIG=1` in the host `.env`,
restart, fix the value with `memrain config set|unset`, remove the switch.
The database must be reachable to boot at all (migrations run first), so a
database outage is no boot, safe or not, and the admin cannot serve settings
then.

**Other names.**

| Legacy | New |
|---|---|
| `~/.memex/config.json`, `memex.yml` | `~/.memrain/config.json`, `memrain.yml` (the new one wins; `init` refuses while an unmoved `~/.memex` holds data) |
| `x-memex-*` ingest headers | `x-memrain-*` (both families at once with different values → 400) |
| `<prefix>/memex-*` secrets | `<prefix>/memrain-*`, tried first; an unset `SECRETS_PREFIX` means `memex` |
| the `memex` command | `memrain` |
| the `memex` compose network alias | the `memrain` service name |
| `STACK_MEMEX_SUBDOMAIN`, terraform `memex_subdomain` | `STACK_SUBDOMAIN`, `subdomain` |

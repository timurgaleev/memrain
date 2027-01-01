# Upgrading Memrain

The first part of this page is for people who run a release from before Memrain 0.1,
under the project's old name. It moves that install to 0.1 and keeps your
data. Installing for the first time? You do not need this page: start with
[docs/QUICKSTART.md](./docs/QUICKSTART.md), and read
[docs/HOW-IT-WORKS.md](./docs/HOW-IT-WORKS.md) to see how Memrain works.
Already on 0.1 or later? Skip to the section for your release, from
[0.1.x to 0.2](#from-01x-to-02) through [0.21 to 0.22](#from-021-to-022). Moving a
pre-Lite brain to Memrain Lite 0.26.0? Read [0.26.0](#0260). Moving a 0.26.x
brain to 0.27.0? Read [0.26.x → 0.27.0](#026x--0270).
Moving from 0.44.x to 0.45.0? Read [0.44.x → 0.45.0](#044x--0450).
Moving from 0.48.x to 0.49.0? Read [0.48.x → 0.49.0](#048x--0490).
Moving from 0.51 to 0.52? Read [From 0.51 to 0.52](#from-051-to-052).
Moving from 0.60 to 0.61? Read [From 0.60 to 0.61](#from-060-to-061).

Memrain was called memex before 0.1.0. This guide takes an install of a
pre-rename release (tags `memex-v1.x`) to Memrain 0.1.x without losing data.
Clients need no change: the URL, the OAuth issuer, the public bearer, PATs,
OAuth clients and refresh tokens all keep working.

Read the whole guide before you start. Steps 0 to 11 prepare the host with the
app stopped. Steps 12 to 14 are the **upgrade window**: the new release starts
in maintenance mode, you check it, and then you either reopen the service or
roll back. A rollback exists **only inside that window, before the service
reopens**. After you reopen there is no rollback to the old version, only
fixes forward on 0.1.x.

The paths below assume the default project name, so the old layout is
`/opt/memex`, `/mnt/memex-efs` and `/var/log/memex`. Substitute your own names
if you changed them. `example.com` stands for your domain.

## Before you start

- You need shell access to the host (SSM or SSH), the AWS CLI with access to
  the stack's secrets, `terraform` for the stack, `jq` and a `psql` client
  that reaches the database (for example from the `postgres:16` image).
- Plan for downtime: the service is stopped from step 3 until step 14.
- Do not run `memrain config set`, write pages, or create tokens or OAuth
  clients between step 12 and step 14. The window must stay free of writes so
  that a rollback is exact.

## 0. Pin the Terraform names (before pulling the new code)

Memrain 0.1 changes the Terraform defaults (`project_name`, `app_slug`,
`secrets_prefix`, `db_name`, `db_username` and the secret names). Most AWS
names are ForceNew, so an unpinned install would plan to replace its database
secrets and subnet group, and to rename the RDS instance in place. Pin every
name to its current value first. In `terraform/terraform.tfvars`, add the
stack's **current** values (`<p>` is usually `memex`):

- `project_name = "<p>"`, `app_slug = "memex"`, `secrets_prefix = "<p>"`,
  `db_name = "memex"`, `db_username = "memex"`,
  `efs_creation_token = "<p>-data"`;
- all 22 name variables at their current values (`rds_identifier`,
  `db_subnet_group_name`, `db_parameter_group_name`, the four security group
  names, the IAM role, instance profile and policy names, the log group, SNS
  topic, bucket, trail and key pair names, and the five secret names such as
  `postgres_url_secret_name = "<p>/memex-postgres-url"`); see "Resource name
  variables" in [docs/CONFIGURATION.md](docs/CONFIGURATION.md);
- `subdomain = "<your old memex_subdomain>"`, and remove `memex_subdomain`.

Keep the backend key as it is. Check every value against
`terraform state show <address>`.

Then check out the new release in the directory you run Terraform from and
run `terraform plan`. **Gate:** the plan may show only

- `has moved to` lines (resource addresses renamed through `moved` blocks),
- at most one in-place update of `aws_s3_object.bootstrap_script` (its etag),
- exactly one in-place update of the EC2 security group whose only change is
  the description of the Postgres (5432) egress rule,
- output changes.

It must say **0 to add, 0 to destroy**, and nothing may be replaced. Anything
else: stop and fix the pins. Terraform sets `prevent_destroy` on the database,
file system, instance, IP address, secrets and buckets, so a plan that would
destroy one of them fails before apply; an in-place rename such as a changed
`rds_identifier` is not caught that way, which is why you read the plan.

Apply this plan only while the stack is stopped (after step 3): the security
group update revokes and re-authorizes the Postgres egress rule.

The pins are the permanent supported configuration, also after 0.2.0.

- **Secret names cannot be changed by editing tfvars.** A new secret name is a
  replacement, which `prevent_destroy` refuses. Keep legacy-named secrets with
  the pins, plus the four `*_SECRET_NAME` keys in `.env` (step 17).
- **Never rename, re-create or delete a stack secret by hand.** Terraform
  would lose track of it, and the rotation permission in IAM is scoped to the
  pinned bearer name, so a hand-made copy silently breaks rotation.
- Flipping the other names later is optional. Before you flip
  `db_parameter_group_name` (which replaces the parameter group), compare
  `aws rds describe-db-parameters --db-parameter-group-name <current> --source user`
  with the `parameter` blocks in `terraform/rds.tf`, and move every extra
  parameter into code first. After the flip, the same command on the new group
  must list the same name/value pairs.

## 1. Back up

These backups are a disaster net. No planned step restores from them.

- A database snapshot or dump.
- A tar of `$EFS_MOUNT/memex`, the config directory the app mounts
  (`EFS_MOUNT` as set in the old `.env`), plus any `caddy-*` directories.
- `.env`, `deploy/.secrets/` (the old release reads `.secrets/memex.env`;
  0.1.x never writes that file), `/etc/stack-env`, `/etc/fstab`,
  `/etc/systemd/system/memex-*` and `/etc/<project>/`.

A tar of a running PGLite directory is not consistent. A PGLite install takes
its exact copy in step 12, after the stop.

## 2. Record the baseline

```bash
docker exec deploy-memex-1 bun run src/cli.ts status        # note stats.pages
systemctl list-unit-files 'memex-*.timer'     # note which timers are enabled
```

**PGLite install:** skip the `status` call. `serve` holds the PGLite data
directory, so `status` cannot open it next to the running server, and
`deploy.sh` has no page gate on PGLite.

## 3. Stop everything with the OLD checkout

Run these from the old checkout, with the old compose file:

```bash
sudo systemctl disable --now memex-eval-probe.timer memex-rotate-bearer.timer
docker compose --env-file .env stop
docker compose --env-file .env rm -f
docker ps          # must show no deploy-* container
```

Compose finds the files through the `COMPOSE_FILE` line in `.env`; an install
bootstrapped before that line existed needs `-f deploy/docker-compose.yml`
(plus its ingress overlay, if any). Do not use `down -v` or
`--remove-orphans`. Apply the step 0 plan now if you have not done so.

## 4. Move the mount point

```bash
sudo umount /mnt/memex-efs
sudo mkdir -p /mnt/memrain-efs
sudo sed -i 's#/mnt/memex-efs #/mnt/memrain-efs #' /etc/fstab
sudo systemctl daemon-reload
sudo mount -a -t efs
mountpoint -q /mnt/memrain-efs && echo mounted
```

The mount unit is now `mnt-memrain\x2defs.mount`.

## 5. Move the directories (same filesystem only)

Every move is a `mv` inside one filesystem, so nothing is copied and nothing
can be half-written. Check that each target does not exist yet before you
move:

```bash
cd /mnt/memrain-efs
test ! -e memrain && sudo mv memex memrain                    # the data dir
test ! -e memrain/memrain && sudo mv memrain/memex memrain/memrain   # the config dir the app mounts
test ! -e memrain-repo && sudo mv memex-repo memrain-repo     # the code-index clone
test ! -e /opt/memrain && sudo mv /opt/memex /opt/memrain
test ! -e /var/log/memrain && sudo mv /var/log/memex /var/log/memrain
test ! -e /etc/memrain && sudo mv /etc/memex /etc/memrain     # caddy installs only
```

Then confirm the operator config arrived intact:
`test -f /mnt/memrain-efs/memrain/memrain/config.json` and `cmp` it against the
step 1 backup.

The new compose file binds every host directory with
`create_host_path: false`. A directory that was not moved makes the start fail
instead of mounting a fresh empty directory where your data was expected.

## 6. `/etc/stack-env`

Set `STACK_PROJECT=memrain`. Add `STACK_SUBDOMAIN=<the value of
STACK_MEMEX_SUBDOMAIN>` and keep the old key. Leave `STACK_SECRETS_PREFIX`
unchanged.

## 7. `.env`, in this order

1. Rename `MEMEX_SUBDOMAIN` to `SUBDOMAIN` and `MEMEX_HOST` to `PUBLIC_HOST`.
   Do this first: `MEMRAIN_HOST` is the address the server binds to inside the
   container, not the public host.
2. `sed -i 's/^MEMEX_/MEMRAIN_/' .env` (the values stay).
3. Update the path keys (`EFS_MOUNT`, `EFS_REPO`, `REPO_DIR`) and
   `COMPOSE_FILE` to the new paths.
4. On a Postgres install, add `MEMRAIN_REQUIRE_POSTGRES=1`.
5. Leave `SECRETS_PREFIX`, `AWS_*` and `DOMAIN` unchanged.

Do not re-run bootstrap over a `.env` you edited by hand. On 0.1.x renaming the
keys is optional, because the old names are still read. It is **mandatory
before 0.2.0** (step 17).

## 8. Check out the new release

List your local-only tags first (the prune deletes them), then:

```bash
git fetch --prune --prune-tags --force origin
git checkout <release>          # e.g. v0.1.0
```

Do this in `/opt/memrain` **and** in the code-index clone
(`/mnt/memrain-efs/memrain-repo`). The releases before the rename are kept as
`memex-v1.x` tags.

## 9. Caddy installs only

Edit `/etc/memrain/compose.caddy.yml`: update the paths, and change
`memex:` to `memrain:` under `depends_on`. `deploy.sh` refuses an overlay that
still names the old service and prints the `sed` to fix it. The Caddyfile's
`memex:18790` keeps working in 0.1.x through the network alias.

## 10. Fetch the secrets

```bash
bash deploy/secrets/fetch-secrets.sh
grep -c '^MEMRAIN_POSTGRES_URL=postgres' deploy/.secrets/memrain.env   # must print 1
```

On a tunnel install, `deploy/.secrets/cloudflared.env` must be non-empty. A
non-zero exit leaves every file in `deploy/.secrets/` as it was: fix the cause
(usually IAM) and run it again. If your secrets keep names other than
`<prefix>/memrain-*` or `<prefix>/memex-*`, set the matching `*_SECRET_NAME`
keys in `.env` first (full secret ids; see "Secret names" in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md)).

## 11. systemd units

Install the `memrain-*` units from `deploy/systemd/`, remove the `memex-*`
units, and run `systemctl daemon-reload`. Do not enable any timer yet: the
eval probe writes to the database and the bearer rotation changes a secret,
and the window must stay free of both. Step 14.A enables them after the
reopen.

## 12. Start the new release in maintenance (the window opens)

1. **Baseline.** With the stack still stopped, take the baseline `B` of the
   untouched database:

   ```bash
   psql "$URL" -X -A -t -q -v ON_ERROR_STOP=1 \
     -f deploy/memrain/scripts/sql/data-manifest.sql > B.txt
   ```

   The script is read-only and never runs migrations; `$URL` is the Postgres
   URL from `deploy/.secrets/memrain.env`. **PGLite install:** psql cannot
   read a PGLite directory. Instead, `cp -a` the stopped data directory to a
   sibling path. That cold copy is the baseline and the rollback source.
2. Set `MEMRAIN_MAINTENANCE=1` in `.env`. The server then starts no background
   work (code sweep, jobs worker, cycle, token sweep). `deploy.sh` stops the
   ingress before the new app starts and does not start it again.
3. Deploy:

   ```bash
   DEPLOY_MIN_PAGES=<stats.pages from step 2> bash deploy/deploy.sh
   ```

   It must pass every gate and end with `HELD: maintenance on; ingress not
   started`. `deploy.sh` requires `db=postgres` and at least
   `DEPLOY_MIN_PAGES` pages, and stops the app otherwise. With no ingress,
   nothing outside can write.

   **PGLite install:** run `DEPLOY_ALLOW_PGLITE=1 bash deploy/deploy.sh`,
   without `DEPLOY_MIN_PAGES`. `status` cannot run next to `serve` on PGLite,
   so `deploy.sh` skips the page and OAuth gates there and refuses a page
   floor it cannot check.

## 13. Check inside the window

1. `docker exec deploy-memrain-1 bun run src/cli.ts status --quiescent` exits 0.
2. Take `P`, the same script against the running database
   (`> P.txt`), and compare. The filtered diff must exit 0:

   ```bash
   X=$'^(table\tmigrations\t|function\tmemrain_fact_|trigger\tentity_facts\\.entity_facts_withdrawn_on_insert\t)'
   diff <(grep -Ev "$X" B.txt) <(grep -Ev "$X" P.txt)
   ```

   The plain `diff B.txt P.txt` shows only migration 120's lines: the
   `migrations` table line, the two added `memrain_fact_*` functions and the
   changed `entity_facts_withdrawn_on_insert` trigger.
3. A failed `deploy.sh` gate or check → roll back (step 14.B). **Any other
   difference in the manifest diff → stop and investigate before you do
   anything else.** Something wrote during the window, and a rollback would
   no longer restore the baseline exactly.

**PGLite install:** skip 1 and 2. `status` cannot open the data directory
while `serve` holds it, and psql cannot read PGLite, so a PGLite install has
no in-window data check: the health and stamp gates of step 12 decide. A
rollback restores the step 12 cold copy, which is exact whatever happened in
the window.

## 14. Reopen or roll back

Decide once, inside the window.

**A. Reopen** (every gate green):

1. Remove `MEMRAIN_MAINTENANCE` from `.env` and run `bash deploy/deploy.sh`
   again (with `DEPLOY_ALLOW_PGLITE=1` on a PGLite install). It must end
   `OK: … db=<engine>, pages=N, ingress up` (`db=postgres` on a Postgres
   install; `pages=n/a` on PGLite).
2. Verify: `/health`; the OAuth discovery issuer is unchanged; an MCP call
   with an existing token and one with an existing PAT work; an OAuth refresh
   works.
3. Re-enable only the timers that were enabled in step 2, under their
   `memrain-*` names, and **never** a rotation timer that was disabled.
4. `docker rm deploy-memex-1` if it still exists (keep its image).

From here on there is **no rollback to the old version**. Problems are fixed
forward on 0.1.x; the step 1 backups are for a disaster restore only.

**B. Roll back** (a gate is red and the manifest diff is clean; only before A):

1. Stop the app and confirm that no other client session is open on the
   database.
2. Run the down migration from a one-off container of the new image:

   ```bash
   docker compose --env-file .env run --rm --no-deps --entrypoint bun memrain \
     run src/cli.ts apply-migrations --down 120 --yes
   ```

   If the new image also applied migration 121 (eval snapshot status), run
   `apply-migrations --down 121 --yes` first: each down only reverts the
   latest migration.

   `memrain eval gate` now scores distinct pages and keeps queries with no
   expected paths out of the averages. A baseline written before that is not
   judged against: the gate reports `scoring_changed` and asks for a new one
   (`memrain eval gate --write-baseline`).

   (or apply
   `deploy/memrain/src/core/migrations-down/120_memrain_rename.down.sql` with
   `psql -1 -f`). It refuses, and changes nothing, if 120 is not the latest
   migration, another session is open, or a page already carries a `memrain:`
   fence. **PGLite install:** skip 2 and 3; with the app stopped, put the
   step 12 copy of the data directory back in place of the current one.
3. Take `A`, the same script now. `diff B.txt A.txt` must exit 0 with no
   difference at all: the database is byte-identical to the baseline.
4. Stop the stack, reverse steps 5 and 4, restore the step 1 configuration
   backups **including `deploy/.secrets/`** and the `memex-*` units (never the
   data tar), remove the `memrain-*` units, run `systemctl daemon-reload`,
   check out the previous release (its `memex-v…` tag) and run its
   `deploy.sh`. Then re-enable the timers that were enabled in step 2.

## 15. What never changes

The URL and OAuth issuer, the public bearer, PATs, OAuth clients and refresh
tokens, `memex:` fence markers stored in pages, fact ids and embeddings, the
database master user, and existing `MEMEX_*` rows in `runtime_config`.

## 16. Clients

Nothing is required. Renaming a connector's display name is optional.

## 17. Before taking 0.2.0

0.2.0 removes the old configuration names and **refuses to start** while any
of them is still in use; it never ignores one. Upgrading straight from a
pre-rename release to 0.2.0 is not supported: pass through 0.1.x. On 0.1.x,
`memrain doctor` must show no legacy-name warning, which means:

- `.env` uses `MEMRAIN_*` keys only;
- no legacy-only `runtime_config` row: `memrain doctor` names each `MEMEX_*`
  row that has no `MEMRAIN_*` row; run `memrain config set <KEY> <value>` for
  it, which stores the `MEMRAIN_` name;
- the config directory is `~/.memrain`, and `config.json` embeds no
  `/home/bun/.memex/` paths;
- ingest clients send `x-memrain-*` headers;
- the secrets exist under `<prefix>/memrain-*`, **or** the four `.env` keys
  `POSTGRES_URL_SECRET_NAME`, `PUBLIC_BEARER_SECRET_NAME`,
  `INTERNAL_TOKEN_SECRET_NAME` and `TUNNEL_TOKEN_SECRET_NAME` name the ids you
  keep (these keys stay supported in 0.2.0);
- tunnel and proxy origins point at `memrain:18790`;
- scripts call `memrain`, not `memex`;
- `/etc/stack-env` has `STACK_SUBDOMAIN`, and Terraform uses `subdomain`
  and the new output names.

## From 0.1.x to 0.2

0.2 is a normal deploy: `bash deploy/deploy.sh` applies migrations 122 to 132
and 134 on start. Things to know:

- **Secret allowlist format.** `MEMRAIN_SECRET_SCAN_ALLOW` entries are now
  16 to 64 hex characters (a prefix of the value's SHA-256). Old 12-hex
  entries are ignored with one warning; redaction markers now carry 16 hex.
  Re-take any fingerprint you need from a fresh marker.
- **Retired scope names.** `sources_admin` and `users_admin` granted nothing
  and are removed from every client, token and PAT. Nothing else changes.
- **Narrowing applies to live tokens.** `auth rescope-client --scopes`
  rewrites the client's issued tokens at once; a token left with no scope is
  deleted.
- **New switches, all off or neutral by default:** the brain and cycle daily
  caps (`MEMRAIN_DAILY_BUDGET_USD`, `MEMRAIN_CYCLE_MAX_USD_PER_DAY`),
  `MEMRAIN_OWNER_ENTITY`, `MEMRAIN_REQUIRE_WRITE_PRECONDITION`. See
  docs/CONFIGURATION.md.
- **Rolling the image back past 0.2** needs the new migrations reverted first. Migration 132 replaces the `(entity_slug, fact,
  source_chunk_id)` unique index with a speaker-aware one, so an older image
  against a migrated database fails every chunk-sourced fact insert.
- **After deploying,** run `memrain secrets audit` once and read the dry run
  before deciding on `--apply --yes`, then `memrain reindex --source code
  --all` if code sources are indexed.

## From 0.2 to 0.3

0.3 is a normal deploy: `bash deploy/deploy.sh` applies migrations 135 to 138
and 140 on start. Things to know:

- **Ranking is unchanged.** The six `MEMRAIN_RANK_*` flags are off. Turn one
  on only after a paired A/B on your own corpus (`memrain eval qrels build`,
  then `memrain eval --config-a … --config-b …`; the evaluation guide that
  held the decision rule was removed in 0.26.0).
- **Links re-extract once.** The link extractor version moved, so every page
  is stale for links after the deploy. The `links-stale` cycle phase works
  through them, 200 pages per cycle (`MEMRAIN_LINKS_STALE_MAX_PER_CYCLE`), with
  no model calls; doctor reports link-extraction lag until it is done.
- **Code graph.** `CODE_CHUNKER_VERSION` is 3. Existing code documents keep
  their old call edges until the file changes; run
  `memrain reindex --source code --rechunk-stale` once to rebuild them now
  (CPU only, no embeddings).
- **Graph reads hide deleted, archived and quarantined pages.** Edges to
  names with no page at all, such as vault notes, are unchanged.
- **Rolling the image back past 0.3.** Migrations 135 to 140 only add a
  column, a table and indexes, so a 0.2 image runs against them (`/health`
  reports `schema_ahead`). Links pointing at pages created after the rollback
  are not reconnected until 0.3 runs again.

## From 0.8 to 0.9

0.9 is a normal deploy: `bash deploy/deploy.sh` applies migration 142 on
start. Things to know:

- **Scripts that call the passkey API without `Origin`.** Only
  `POST /admin/api/setup-links` with the valid bootstrap token is accepted
  without an `Origin` header. A wrong token there gets 403 (it was 401); any
  other passkey POST route answers 403 to a non-browser caller.
- **`X-Forwarded-Proto` must be right under `MEMRAIN_HTTP_TRUST_PROXY=1`.**
  For a host that `MEMRAIN_PUBLIC_URL` does not name, admin POSTs must come
  from a page on the scheme the proxy reports. A proxy that omits the header
  changes nothing; Caddy and Cloudflare Tunnel set it correctly.
- **Passkey sign-in needs the user handle.** Every authenticator returns it
  for the discoverable credentials the panel registers; one that does not can
  no longer sign in.
- **A setup link or recovery code is retired after five reservations.** Only
  a new reservation counts (the lease lapsed, or another browser); retrying in
  the same browser within 15 minutes does not. A burned link is replaced by
  minting a new one; a burned recovery code is one of ten, and the Security
  page says so.
- **Rolling the image back past 0.9.** Migration 142 only adds two columns
  with a default, so a 0.8 image runs against it (`/health` reports
  `schema_ahead`); `migrations-down/142_admin_reservation_cap.down.sql`
  removes them.

## From 0.9 to 0.10

0.10 is a normal deploy with no migration. One thing to know:

- **Request-log rows older than 180 days are deleted.** The cycle's purge
  phase now prunes `mcp_request_log`, at most 500,000 rows per cycle, so a
  large backlog clears over several cycles. To keep every row, set
  `MEMRAIN_REQUEST_LOG_RETENTION_DAYS=0` in `.env` **before** upgrading;
  deleted rows come back only from a database backup. To see what the first
  run will remove:
  `SELECT count(*) FROM mcp_request_log WHERE created_at < now() - interval '180 days'`.

## From 0.17 to 0.18

0.18 is a normal deploy: `bash deploy/deploy.sh` applies migrations 151 to 175
on start. They add tables, columns, indexes and triggers, and widen the list
of allowed source kinds (`chat`, `meeting`); no existing row is rewritten. Rows written before 0.18 get no stored trust tier: it is derived
when they are read. Each of these migrations has a down file in
`deploy/memrain/src/core/migrations-down/`.

Nothing is required. Connectors, daemons other than `cycle`, Ask and members
are off until you switch them on. Two things are active from the upgrade on:
new writes record a trust tier, and the write gate checks outside text (below).

### The one default that changes

**Outside text now passes the write gate in `flag` mode.** Outside sources are
those of kind `mailbox`, `calendar`, `chat`, `meeting`, `webhook` and
`github`. Existing `github` sources count, so issue and PR text that reads as
instructions to an AI is stored with `content_flag: instruction_like` and read
back inside a stronger frame. Nothing is deleted or hidden in `flag` mode. The
gate runs each time an outside document is indexed, so existing GitHub pages
pick up a verdict on their next sync or sweep. To keep the 0.17 behaviour:

```bash
memrain config set MEMRAIN_WRITE_GATE_EXTERNAL off
```

### Other changes to know

- **Deep synthesis reads no outside text.** With `MEMRAIN_DEEP_SYNTH` on, it
  now gathers only pages at trust tier `agent` or above, so GitHub and webhook
  pages no longer reach its prompt. (Connector pages, new in 0.18, are also
  left out of facts extraction and the contextual-LLM tier.)
- **Paid daemons need a brain-wide cap.** A paid daemon does not start while
  `MEMRAIN_DAILY_BUDGET_USD` is unset.
- **Facts extraction may use up to 4,000 output tokens per call**, and a
  truncated answer is retried once with 8,000 when the caller's budget allows
  it, so one call can cost more than before.

### What you can switch on, and where

| Feature | Switch | Guide |
|---|---|---|
| Brain-wide daily cap (needed by Ask and every paid daemon) | `MEMRAIN_DAILY_BUDGET_USD` in the host `.env`, then `bash deploy/deploy.sh` | [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) |
| Ask, the admin chat | `MEMRAIN_CHAT=1` in the host `.env` | removed in 0.26.0 |
| Connectors (Gmail, calendars, Outlook, Teams, Slack, Fireflies) | the connector key, `memrain config set MEMRAIN_CONNECTORS_ENABLED 1`, `memrain config set MEMRAIN_DAEMONS 1`, `memrain daemons enable connector_sync` | removed in 0.26.0 |
| Open loops | `memrain daemons enable loops_sweep` (with connectors syncing) | removed in 0.26.0 |
| Owner notifications by webhook | `MEMRAIN_NOTIFY_WEBHOOK_URL` and its secret, `memrain daemons enable notifications` | [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) |
| Members, groups, offboarding | `memrain member add`, `memrain group add`, `memrain member remove <id> --erase-personal-source`; `MEMRAIN_REQUIRE_MEMBER=1` | removed in 0.26.0 |
| Stricter write gate | `memrain config set MEMRAIN_WRITE_GATE_EXTERNAL quarantine` (or `reject`); `memrain config set MEMRAIN_WRITE_GATE_AGENT flag` | [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) |
| PgBouncer | `MEMRAIN_PG_POOLER=pgbouncer` and `MEMRAIN_POSTGRES_DIRECT_URL` | [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) |

## From 0.18 to 0.19

0.19 is a normal deploy: `bash deploy/deploy.sh` applies migrations 176 and 177
on start. Both have a down file in `deploy/memrain/src/core/migrations-down/`.

- **Migration 176** adds two partial indexes on `hot_memory` (`source_slug`
  and `superseded_by`), so purging or renaming a page stops scanning the whole
  table. It is a plain `CREATE INDEX`: writes to `hot_memory` wait while it
  builds, and the deploy waits with them. The 10-second lock timeout
  (`MEMRAIN_MIGRATION_LOCK_TIMEOUT`) only bounds the wait for the lock; the
  build itself runs under the 30-minute migration statement timeout. Check the
  table's size first (`SELECT count(*) FROM hot_memory`); on a large one,
  deploy at a quiet time.
- **Migration 177** ends the backoff of facts-backfill pages parked on a reply
  the output cap cut. Their attempt count stays. The next scheduled backfill
  reads them again under its usual daily budget and page cap, so the first
  backfill after the upgrade may spend a little more than usual.
- **The secret scanner is now version 7.** `memrain doctor` warns that the last
  secrets audit used an older scanner until you run `memrain secrets audit`
  again. It is a dry run; `memrain secrets audit --apply --yes` redacts what it
  finds.

## From 0.19 to 0.20

0.20 is a normal deploy: `bash deploy/deploy.sh` applies migrations 178 and 179
on start. Both have a down file in `deploy/memrain/src/core/migrations-down/`.

- **New agent sign-ins wait for your approval.** `MEMRAIN_OAUTH_REQUIRE_LOGIN`
  is now on unless set to `0`, `false`, `no` or `off`. A client connecting for
  the first time is sent to `/admin/login`, and after you sign in the dashboard
  names the client and where its code would go; nothing is issued until you
  approve. Tokens already issued and their refresh tokens keep working, and an
  enrollment-mode client still signs in with its one-time code. To keep the old
  auto-approve behaviour, set `MEMRAIN_OAUTH_REQUIRE_LOGIN=0` in `.env` before
  deploying. Public client-mode clients that the old default refused can
  connect again once you approve them.
- **Migration 178** adds `page_purges`, the hash-only tombstone that keeps an
  explicitly purged page's text from being written back by a resync.
  `memrain purge-leftovers` previews what older purges left behind; it changes
  nothing without `--apply`.
- **Migration 179** adds `write_gate_receipts`. Facts, takes and timeline
  entries an agent writes or that land in an outside source are checked by the
  write gate in flag mode; a match writes a receipt and nothing else. Set
  `MEMRAIN_WRITE_GATE_AGENT=off` or `MEMRAIN_WRITE_GATE_EXTERNAL=off` to skip
  an origin.

## From 0.20 to 0.21

0.21 is a normal deploy: `bash deploy/deploy.sh` applies migration 180 on
start. It has a down file in `deploy/memrain/src/core/migrations-down/`.

- **Migration 180** adds `secret_store` and `secret_store_occurrences`. From
  now on a page write keeps the credential its redaction removed, sealed under
  the connector key (`MEMRAIN_CONNECTOR_KEK` or `MEMRAIN_CONNECTOR_KEK_FILE`).
  Without that key nothing is kept and writes go ahead as before. Values
  redacted before the upgrade were never kept and cannot be recovered. See
  SECURITY.md, "Kept originals".
- **Transcripts get three more rules**: cookie values, `.netrc` passwords and a
  label whose value sits alone on the next line or message. They run on
  `memrain transcripts ingest` and `push` only, and keep what they redact in
  the secret store. To rescan transcripts stored before the upgrade, run
  `memrain secrets audit --transcripts` (a dry run that prints counts and page
  slugs), then `--apply --yes`, which refuses without the connector key.
- **The secret scanner is now version 8.** `memrain doctor` warns that the last
  secrets audit used an older scanner until you run `memrain secrets audit`
  again.

## From 0.21 to 0.22

0.22 is a normal deploy: `bash deploy/deploy.sh` applies migrations 181 to 186
on start. Each has a down file in `deploy/memrain/src/core/migrations-down/`.

- **Requester scope on a shared brain.** Once a brain serves several people
  (two or more enabled members, or config `access.serves` = `several`), a key
  bound to no member and no source, and the static public bearer, are refused
  for reads with `requester_scope_required`. A brain with one member is not
  affected. Run `memrain doctor` first: the check `unscoped-shared-reads`
  lists every key that would be refused, with its fix.
- **Migration 181** adds owner-only sources. Rows derived before the upgrade
  stay open until `memrain sources provenance --apply` records their origins
  (run it without `--apply` first; it changes metadata only).
- **Migration 182** adds fact slots. Only new extractions are tagged.
- **Migrations 184 to 186** add trust tiers on derived rows, trust proposals
  and per-credential read floors. Only new rows get a derived tier; no stored
  row is rewritten. No credential has a read floor until you set one with
  `memrain auth min-trust`. The 185 down file refuses while a proposal is
  pending, and the 186 down file while a live credential has a floor.
- **Migration 183** adds `write_gate_row_holds` and lets `write_gate_receipts`
  name a hold with verdict `quarantine`. Nothing changes until you set
  `MEMRAIN_WRITE_GATE_ROWS=quarantine`: facts, takes and timeline entries stay
  in flag mode. Before switching, run `memrain write-gate scan --dry-run` to see
  how many stored rows the detector matches, then `memrain write-gate scan` to
  record flag receipts for them; the scan never holds or changes a row. The
  down file refuses while rows are still held.
- **The write gate's detector is now `write-gate/v2`.** It adds standing rules
  addressed to an agent, credential requests and address-routing rules, and
  reads hidden tag characters. A document from an outside or agent source is
  checked again when it is next indexed, so a stored document can gain a flag;
  with `MEMRAIN_WRITE_GATE_EXTERNAL=quarantine` (or a source in
  `MEMRAIN_WRITE_GATE_QUARANTINE_SOURCES`) it can be held. Before switching
  documents to quarantine, run `memrain write-gate scan --documents` (count
  only, nothing written) and `memrain write-gate scan --dry-run` for rows.
  The owner's own connector mail and calendars are never held for their
  content. A row hold the owner released or dropped under v1 keeps that
  decision.

## 0.26.0

0.26.0 is Memrain Lite: one person's brain with 29 MCP tools. It keeps pages,
links, tags, hybrid search, the safety checks and the credentials, and drops
everything else. It is a major release because existing clients and
credentials can stop working. Read this section before you deploy.

### Stay on 0.25.x if you use any of these

Facts and fact extraction, takes and synthesis, `think` and the admin Ask chat,
connectors (Gmail, calendars, Outlook, Teams, Slack, Fireflies, GitHub), open
loops, owner notifications, members and groups, the code index and `code_*`
tools, entities, graph, timelines and chronicle, the agent and skill jobs,
automatic session capture through `/ingest`, or share links. 0.26.0 has none of
them. Pin the `v0.25.0` tag and keep deploying it; nothing in 0.26.0 is needed
to keep a 0.25 brain running.

### What is removed

- **MCP tools.** 79 tools go. Kept: `add_tag`, `backlinks`,
  `get_brain_identity`, `get_chunks`, `get_links`, `get_tags`, `index`, `link`,
  `page_append`, `page_delete`, `page_edit`, `page_get`, `page_list`,
  `page_put`, `page_rename`, `page_restore`, `page_revert`, `page_versions`,
  `purge_deleted_pages`, `remove_tag`, `resolve_slugs`, `run_doctor`,
  `search`, `search_exact`, `sources_list`, `sources_status`, `stats`,
  `unlink`, `whoami`. A call to any other tool, `query`, `recall` and
  `context_pack` included, answers `not_found` with `unknown tool: <name>`.
  Parameters of removed features (`mode`, `min_trust`, `walk_depth` and
  similar) are refused as unknown arguments, as any unknown argument is;
  `MEMRAIN_MCP_LENIENT_ARGS=1` still drops them instead.
- **MCP prompts and the server-side skill pack.** `list_skills` and
  `get_skill` are gone and no skill is served as a prompt. The Claude Code and
  Codex plugin ships three skills, rewritten for the kept tools:
  `connect-client`, `query` and `ingest`. The `setup` and `brain-upgrade` skills go
  with the rest, and with them the legacy "set up memex" and "update memex"
  triggers.
- **Background work.** The jobs worker, the daemons and the six-phase
  maintenance cycle are gone. One hourly pass inside `memrain serve` does the
  deterministic upkeep: purge pages past their soft-delete window, rebuild
  missing search mirrors, embed chunks that have no vector, sweep expired
  OAuth tokens, expire unsettled spend holds, and trim the request log and
  pre-Lite chat history past their retention.
- **CLI commands** of the removed features (`think`, `extract*`, `jobs`,
  `daemons`, `connectors`, `member`, `group`, `trust`, `cycle`, `eval*`,
  `bench`, `code`, `skill*` and others). `memrain --help` lists what is left;
  `sources`, `quarantine`, `write-gate` and `secrets` stay.
- **Admin pages.** The panel keeps sign-in, Health, Pages, page view, Search,
  Agents and Security. Ask, Office, Graph, Timeline, Spend, Jobs, Approvals,
  Notifications, Connections and the others go; the write-gate and
  quarantine queues are worked with the CLI, and Health shows how many items
  wait in each.
- **Paid models.** Nothing calls a chat model. The only paid calls are Bedrock
  Titan text embeddings, under the brain's daily cap and each client's own cap.
  The Terraform policy for the instance role now allows Titan embeddings only.
- **Deploy pieces.** The `memrain-eval-probe` timer, the skill-pack mount and
  every compose variable of a removed feature. A removed variable left in your
  `.env` does nothing.

### Your data stays where it is

0.26.0 adds no migration and changes no stored row on its own: the schema
stays at migration 196. Rows of the removed features (facts, timeline events,
takes, chat threads, connector accounts and their sealed credentials, jobs,
loops, notifications, members and groups) stay in the database untouched, and
a brain moved back to 0.25.x finds them as it left them. What does change:

- Page writes no longer refresh what earlier releases derived from a page (facts, timeline
  events, takes), so those rows go stale. A put of the page on 0.25.x refreshes
  them.
- Purging a page still removes what was derived from it, as it did on 0.25.
- A rename still moves the page's timeline and fact rows to the new slug.
- Hourly housekeeping trims pre-Lite chat history older than
  `MEMRAIN_CHAT_RETENTION_DAYS` (default 90; `0` keeps all), as the pre-Lite cycle
  did.

### Credentials that stop working

A credential is refused with `credential_unsupported` when:

- it is bound to a member who is not the brain's enabled owner (the member
  named in config `access.owner_member`). One bound to the owner keeps
  working and still reads owner-only sources; one bound to no member works as
  before.
- it carries a trust floor (`min_trust`). For an OAuth client, open it in the
  admin panel and tick "Remove the trust floor". For a personal access token,
  revoke it (`memrain auth revoke <name>`) and create a new one
  (`memrain auth create <name>`).

Before the upgrade, note which agents use a credential issued for a team
member or one with a trust floor, and issue unbound replacements for the ones
you keep.

`MEMRAIN_REQUIRE_MEMBER=1` keeps refusing every credential bound to no member
(`member_required`). Since this build accepts no member but the owner, the
switch now means "owner-bound credentials only", and with no owner named in
`access.owner_member` it refuses every credential. Either unset it, or keep it
and bind each credential you use to the owner (`memrain auth create <name>
--member <owner-id>` for a personal access token).

### Housekeeping off-switches

An install that had switched its pre-Lite cycle off keeps its rows: the purge,
mirror, embed and retention steps obey the switches the cycle obeyed.

- `MEMRAIN_CYCLE=0` (environment only) turns housekeeping off entirely.
- `MEMRAIN_MAINTENANCE=1` turns it off together with the boot token sweep, and
  makes `deploy.sh` hold ingress.
- `MEMRAIN_DAEMONS_DISABLED` naming `cycle`, or a paused `daemon_controls` row
  for every daemon or for the cycle, keeps those four steps off.
- `MEMRAIN_CYCLE_SKIP_PHASES` naming `purge` keeps purge and retention off;
  naming `mirror-pages` or `embed-gaps` keeps that step off.
- `MEMRAIN_EMBED_GAPS=0` turns off the embed step alone.

While housekeeping runs, its token-sweep and spend-hold steps run every hour
whatever the switches above say, as they ran outside the pre-Lite cycle.
`MEMRAIN_CYCLE=0` and `MEMRAIN_MAINTENANCE=1` stop the whole pass, those two
steps included. The boot token sweep still runs on every start unless
maintenance is on. A spend hold past its expiry stops counting against the
daily caps on its own; only its row waits for the next pass.

### Upgrade

1. Back up the database (step 1 above applies).
2. Disable the eval probe timer, which calls a command that no longer exists:
   `sudo systemctl disable --now memrain-eval-probe.timer`, then remove its two
   unit files from `/etc/systemd/system/` and run `sudo systemctl daemon-reload`.
3. Check out the release and run `bash deploy/deploy.sh`. No migration runs.
4. Run `memrain doctor`. One informational line counts the pre-Lite feature rows
   this build leaves unused.
5. From your ops directory, run `terraform plan`. Expect one in-place update
   of the instance role's inline policy (the Bedrock statement) and nothing
   destroyed or replaced; then `terraform apply`.
6. Update the plugin in each client, and replace any credential refused above.

`/health` now carries `"edition": "lite"`, so a check can tell this build
apart.

### Going back to 0.25.x

The schema is unchanged, so going back is a checkout of `v0.25.0` and
`bash deploy/deploy.sh`, with no down migration. Put a plan of the 0.25
Terraform back the same way if you applied the narrower policy, and re-enable
the eval probe timer if you used it.

## 0.26.x → 0.27.0

0.27.0 brings every single-person feature back into Lite: facts, synthesis,
the chronicle and timelines, `think`, the Ask chat and share links, the code
index, connectors, open loops, the Telegram bot and morning digest,
notifications, background workers with approvals, skills and evals. The MCP
surface grows from 29 to 108 tools. Teams (members beyond the owner, groups,
invites, the member portal, offboarding) and managed hosting are Memrain Pro
and are not in this release.

### What runs on its own after the upgrade

Every feature that calls a Claude model is off until you switch it on. What
does run by default:

- **Migrations 197 to 223** apply on the first start (see below).
- **The maintenance cycle** replaces the hourly housekeeping pass of 0.26. Its
  default phases are deterministic; the only paid calls they make are Titan
  embeddings for chunks, facts and gaps that have no vector, as in 0.26.
  `MEMRAIN_CYCLE=0` still turns it off, and the off-switches listed under
  0.26.0 still apply.
- **The jobs worker**, which runs only jobs you or an agent queue.

What stays off until you set it: connectors (`MEMRAIN_CONNECTORS_ENABLED`),
the daemons (`MEMRAIN_DAEMONS`), the Ask chat (`MEMRAIN_CHAT`), the morning
digest (`MEMRAIN_DIGEST`), fact extraction (`MEMRAIN_FACTS_EXTRACTION`),
`think` (`MEMRAIN_THINK`), the synthesis phases, query expansion and model
rerank (`MEMRAIN_SEARCH_MODE` stays `conservative`), and the automatic
chronicle. The daemons, connectors and the chat also refuse every paid call
until `MEMRAIN_DAILY_BUDGET_USD` is set, and each paid feature has its own
budget on top. [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) lists every
switch with its default and cost.

### How access moves to collections

0.26 read through a source list on each credential. 0.27 reads through
collections: each credential reads the collections it is granted. Migration
221 removes the old lists, and it refuses a non-empty brain that still reads
through them. Every 0.26 brain with pages or credentials does, so the migrator
runs a switch first, inside 221's transaction:

1. It records what each live credential read on 0.26.2: its source list, or
   the whole brain when it named none, and no owner-only source unless it
   reads as the owner.
2. It writes collections that give each credential exactly those reads.
3. It reads every credential again with the new code and compares. Any
   difference rolls the whole transaction back.
4. It revokes the credentials 0.26.2 already refused: those bound to a member
   who is not the owner, and those carrying a trust floor (`min_trust`). They
   did not work on 0.26.2, and 0.27 would accept them. The audit log names each
   one.

If it cannot prove equal reads, nothing is written, the database stays at
migration 220, and the start fails with a list of the differences. To get past
it: start v0.26.2 on the database again, revoke each credential the message
lists (`memrain auth revoke <name>`, `memrain auth revoke-client <client_id>`,
`memrain auth revoke-enrollment <id>`) or move what it reads, then start 0.27.0
again.

### A Pro database on Lite

A database from Memrain Pro starts on Lite without migrations to apply.
Existing members stay, and each member's personal sources stay closed to the
others. Lite then refuses:

- adding a member while any member that is not removed exists, and enabling a
  member while another one is enabled (`lite_single_member`);
- granting a collection to a group. Revoking an existing group grant still
  works, and stored group grants are still read;
- offboarding. `memrain doctor` warns about an offboarding still queued.
  Finish offboarding in Pro before you move the database.

### IAM

The paid features call Claude Haiku, Sonnet and Opus on Bedrock. The instance
role in `terraform/iam.tf` now allows those models next to Titan embeddings,
still region- and model-scoped. Without the new policy, every paid feature
fails with an access error; search and writes keep working.

### Upgrade

1. Back up the database (step 1 above applies).
2. From your ops directory, run `terraform plan`. Expect an in-place update of
   the instance role's inline policy (the Bedrock statement) and nothing
   destroyed or replaced; then `terraform apply`.
3. Check out the release and run `bash deploy/deploy.sh`. Watch the log for
   the migration 221 switch; on a refusal, follow the steps above.
4. Run `memrain doctor`.
5. Install the systemd units again if you want the nightly eval probe
   (`memrain-eval-probe.timer`); the 0.26 upgrade removed it.
6. Update the plugin in each client.
7. Switch on what you want, one feature at a time, after setting
   `MEMRAIN_DAILY_BUDGET_USD`.

`/health` still reports `"edition": "lite"`.

### Going back to 0.26.x

Restore the backup from step 1 and deploy `v0.26.2`. Down files exist for
migrations 197 to 223, but they do not bring back the credentials the switch
revoked.


## 0.44.x → 0.45.0

Most installs only deploy the new release: `git pull --ff-only`, then
`bash deploy/deploy.sh`. The first start applies migration 253 and marks, once,
older pages that were built from what only you may read. If you start in
maintenance mode and such a page is still unmarked, the server answers only
`/health` until a normal start.

If you use the half-price batch lane (`bedrock_batch_enabled = true`), the
server needs one more permission. It looks up a batch job whose answer was lost
instead of paying for it twice. Without the permission, that job stays
unresolved and its requests wait.

- With the Terraform in this repository: run `make plan` and `make apply` once.
  Expect an in-place update of the instance role's batch policy, and nothing
  destroyed or replaced.
- With your own policy for the role: allow `bedrock:ListModelInvocationJobs` on
  `*`. The action takes no narrower resource.


## 0.48.x → 0.49.0

0.49.0 is a normal deploy: `git pull --ff-only`, then `bash deploy/deploy.sh`.
The first start applies migration 257, which adds columns this edition does not
use and changes no data.

- **Outlook mail:** mail you file from Inbox or Sent Items to another folder now
  stays. If an account already waits for your yes to deletions that came from
  filing mail, choose **Keep them**.
- **SharePoint:** sync a site once after the upgrade before you remove its pages. A
  site you left out before the upgrade has to be chosen again and synced once first.

Rollback: stop the app, run `apply-migrations --down 257 --yes` from a one-off
container of the 0.49.0 image, then deploy `v0.48.1`.


## 0.49.x → 0.50.0

0.50.0 is a normal deploy: `git pull --ff-only`, then `bash deploy/deploy.sh`.
The first start applies migration 258, which adds three columns to
`connector_items` and changes no existing row's data.

**Held deletions settle themselves.** Deletions that wait for your yes before the
upgrade are checked at the provider, up to 100 in each sync run of the account. What
is really gone is removed, and **Bring them back** under **Manage** restores it for 30
days. What Memrain can no longer open keeps its page and waits for you.

To look first, or to keep every page that waits now, switch the account's sync off on
the **Sources** page before you upgrade. After the deploy, run this. It writes nothing:

```bash
memrain connectors deletions <account-id> --prove
```

Then choose **Keep them** if you want the pages to stay, and switch the sync on again.
A **Keep them** from before the upgrade does not count here: 0.49 did not remember it.

**Outlook folders left out with "remove".** A large removal that waited for your yes no
longer waits: the next syncs remove that mail. Choose the folder again before you
upgrade if you want to keep it.

Rollback: stop the app, run `apply-migrations --down 258 --yes` from a one-off
container of the 0.50.0 image, then deploy `v0.49.0`. Do not skip the first two steps.
The 0.49 app does not know which pages you chose to keep, so without them it shows those
pages as waiting for a yes again, and confirming would delete them. Also after the two
steps 0.49 does not remember what you kept: at its next full listing it deletes those
pages again when they are few. Leave the account's sync off until you upgrade again, if
you want to keep them.


## 0.50.x → 0.51.0

0.51.0 is a normal deploy: `git pull --ff-only`, then `bash deploy/deploy.sh`.
The first start applies migrations 259 and 260, which add one column each (what the
promises reader left out, and the link back to the original). Nothing is read again.
Links for older Outlook mail and Fireflies meetings fill in over the next syncs, one
list page each.

**Time zone and quiet hours are settings now.** Nothing changes while you leave them
alone: quiet hours stay 06:00 to 08:00 (Europe/Berlin), and dates in answers stay in UTC.
Both are on the **Features** page, in the **Time and quiet hours** card.

If you already set `MEMRAIN_TIMEZONE`, more follows it after the upgrade:

- Quiet hours and the nightly work move to 06:00 to 08:00 in that zone. Before,
  they were always 06:00 to 08:00 Europe/Berlin.
- Timeline entries made from conversations get their date in that zone, unless
  `MEMRAIN_CHRONICLE_TZ` is set. Entries already saved keep their date.

To keep the timeline as it was, set `MEMRAIN_CHRONICLE_TZ` to `UTC`.

A change of the zone or of the hours, this upgrade included, can repeat or skip one
night's work. The nightly thinking steps now run once a night instead of once a UTC
day, and the paid pass over your top topics (`MEMRAIN_DEEP_SYNTH`) runs once a night
too, also when the maintenance cycle runs several times in the window. Days of the
spending limits stay UTC days.

Rollback: stop the app, run `apply-migrations --down 260 --yes`, then `--down 259 --yes`,
from a one-off container of the 0.51.0 image, then deploy `v0.50.0`.

## From 0.51 to 0.52

0.52.0 is a normal deploy: `git pull --ff-only`, then `bash deploy/deploy.sh`.
The first start applies migrations 261 to 266. 266 drops an empty table that nothing
used.

**Marks of removed passwords are rewritten once.** The mark `[REDACTED:...]` carried
part of a plain hash, which let a reader test guesses against it. The first start makes
a key and rewrites the marks in the background; the server answers meanwhile. If a weak
password stood behind such a mark in text others could read, change that password. Old
exports and backups keep the old marks.

**Accents.** New text is searchable with and without its accents at once. Text stored
before the upgrade is found at once when you type the accents, and without them once
the maintenance cycle has rewritten it: up to 5,000 passages a run, every 6 hours by
default. `memrain cycle --phases accent-refold` runs the next part now.

**An assistant's change to your fact or take rows waits for you** on the Approvals page
instead of being saved. Its answer lists the rows that stayed as `kept_rows`.

**A key with no source of its own writes nothing.** It was refused page writes before,
and now facts, links and timeline entries too. `memrain auth list` shows the source of
each key.

**Terraform state lock.** New installs lock the state. For an existing one add
`use_lockfile = true` to your `backend.hcl`; the profile must be able to write and
delete the `.tflock` object beside the state.

Rollback: decide the waiting row proposals first; 0.51 does not know them and would
read one as a fact proposal. Then stop the app, run `apply-migrations --down 266 --yes`,
and the same for 265, 264, 263, 262 and 261, from a one-off container of the 0.52.0
image, then deploy `v0.51.1`. 0.51 shows the rewritten marks as text and does not reveal
or restore what stands behind them; the next upgrade does again.

## From 0.52 to 0.53

0.53.0 is a normal deploy: `git pull --ff-only`, then `bash deploy/deploy.sh`.
The first start applies migration 267, which adds three columns and changes no row.

**Check that your morning digest is on.** Open **Features → Morning digest** after the
upgrade: it says whether the digest goes out and, if not, what stops it. Saving **Send
it** as on now switches its background task on too.

**The digest is shorter**: at most seven items, things to do before the calendar, and no
line about what was learned overnight (the `learned` tool still lists it).

Rollback: stop the app, run `apply-migrations --down 267 --yes` from a one-off container
of the 0.53.0 image, then deploy `v0.52.0`. Items put off for later are then simply on
the list again.

## From 0.53 to 0.54

0.54.0 is a normal deploy: `git pull --ff-only`, then `bash deploy/deploy.sh`.
The first start applies migrations 268 to 270, which add three columns and two tables,
widen one check and change no row.

**What to do first** is off after the upgrade. Turn it on under **Features → What to do
first**; it needs the morning digest, background tasks and its own task, and costs about
$0.10 a day, at most $1 a day (`MEMRAIN_DAEMON_DIGEST_ADVICE_MAX_USD_PER_DAY`).

**Conversations are read once more.** With promises from conversations on, a meeting,
voice note or chat of the last 30 days that is older than 7 days is read again, whole, and
a recording with unnamed voices costs a question to the stronger model (about $4 for 100
recordings). It stays inside the daily limit of that task. To read further back, set
**How far back (days)** on the Features card.

**Notes and documents** are two new switches on the same card, both off after the upgrade.

Rollback: stop the app, run `apply-migrations --down 270 --yes`, then `--down 269 --yes`
and `--down 268 --yes`, from a one-off container of the 0.54.0 image, then deploy
`v0.53.0`. Stored advice, its switch and the items read from notes and documents are gone;
other promises stay as they are.

## From 0.54 to 0.55

0.55.0 is a normal deploy: `git pull --ff-only`, then `bash deploy/deploy.sh`.
The first start applies migration 271, which adds three tables and changes no row.
Nothing uses them yet.

**My settings** is a new menu entry. It holds where your morning digest goes and whether
you want it, whether it starts with Today's priorities and in which language, and the
names people call you. Nothing you switched on changes.

**Without a Telegram bot** your digest is on until you switch it off there. It still goes
out only when Slack, Teams, Google Chat or email is chosen under **Send to**, as before.

**New names**, same settings behind them: What to do first is Today's priorities, Promises
and to-dos from conversations is Promises and follow-ups, Close what needs no answer is
Reply check, Links that disagree is Contradictions to check, Repair missed text is Search
catch-up, Better search order is Best match first. Search mode is Search depth, and its
Conservative is Basic.

Rollback: stop the app, run `apply-migrations --down 271 --yes` from a one-off container
of the 0.55.0 image, then deploy `v0.54.0`. If you switched your digest off without a
Telegram bot, 0.54 sends it again; untick the places under **Send to** first.

## From 0.55 to 0.56

0.56.0 is a normal deploy: `git pull --ff-only`, then `bash deploy/deploy.sh`. There is
nothing to do by hand. The first start applies migrations 272 to 275, which add columns
this edition does not use and widen two checks. No row changes.

**The menu is new.** Your own pages stand under **Mine**, the server's under **This
server**. Old links and bookmarks open the new pages:

| Before | Now |
| --- | --- |
| Settings → Setup guide | Home |
| Activity → Approvals | To review |
| Sources | Connected accounts |
| Sources → Channels: Telegram, email, VoiceNotes | System → Services |
| Sources → Channels: Slack, Teams, Google Chat | System → Problems, under Where problems are sent |
| Connect an app | Apps |
| Sharing → Collections | Who can read what |
| Sharing → Access | Who can read what → Rules |
| Activity → Status | System → Status |
| Activity → Notifications | System → Problems |
| Activity → Background tasks, Jobs | System → Tasks |
| Activity → Request log, Calibration, Labelling, Office | System, under For experts (Request log is Calls by apps) |
| Settings → All settings, Security | System → All settings, Security |
| Settings → Glossary | Glossary, at the foot of the menu |

**How long you stay signed in** does not change: 12 hours after a passkey sign-in. To make
it 1 to 30 days, set it under **System → Security → Stay signed in**
(`MEMRAIN_STAY_SIGNED_IN_DAYS`). A restart or a deploy still signs you out.

Rollback: stop the app, run `apply-migrations --down 275 --yes`, then `--down 274 --yes`,
`--down 273 --yes` and `--down 272 --yes`, from a one-off container of the 0.56.0 image,
then deploy `v0.55.0`. A sign-in lasts 12 hours again, whatever was set. One harmless
trace stays: the check on `member_web_sessions.via` still admits `oidc`, which 0.55.0
never writes.

## From 0.56 to 0.57

0.57.0 is a normal deploy: `git pull --ff-only`, then `bash deploy/deploy.sh`. There is
nothing to do by hand. The first start applies migration 276, which adds a column for the
shown name of a key to `access_tokens`. It is empty on every row there is: a key without
one shows the name it has. Migration 277 adds two indexes on `pages` and changes no row.

**If the deploy stops with "fewer than the N before this deploy"**: 0.56 also counts
deleted pages, and the new version clears those deleted over 30 days ago as it starts. When
only those are missing, run `bash deploy/deploy.sh` once more. From 0.57 on, only live pages
are compared.

**Logs, spend and access rules** still refer to a key's first name, which never changes. A
script that creates keys with `POST /admin/api/api-keys` keeps working: `name` is as
before, and `label`, the shown name, may be sent instead of it or beside it.

Rollback: stop the app, run `apply-migrations --down 277 --yes`, then `--down 276 --yes`, from
a one-off container of the 0.57.0 image, then deploy `v0.56.1`. The names given to keys are forgotten; every key
keeps working.

## From 0.57 to 0.59

0.58.0 and 0.59.0 are normal deploys: `git pull --ff-only`, then `bash deploy/deploy.sh`. There is
nothing to do by hand.

- **0.58.0**, migration 278: notes sent to the Telegram bot have their own switch for promises. Until you set it, it
  follows the switch of VoiceNotes.
- **0.59.0**, migration 279: Fireflies has its own switch, which follows the one of Teams until you set it. Migration 280
  adds a place for a sealed copy of the VoiceNotes link, so that it can be shown again.

The way back is under "Going back below 0.59" in the next section: undone without the preparation, a source you
turned off can be read again.

## From 0.59 to 0.60

0.60.0 is a normal deploy: `git pull --ff-only`, then `bash deploy/deploy.sh`. The script
stops the old server first; if you start Memrain another way, never let an old server run
beside the new one. Let running agent jobs finish before you update: a paid call one of
them was cut off in before migration 283 does not say which job it was for, so that job,
picked up again after the update, does not count the call against its own limit. The daily
limits count it.

The first start applies migration 281, which lets a folder that is no longer read raise a
notice, and **migration 283**, which keeps with every batch the price it was sent at and with
every request the most it can cost. A batch already out during the update is collected as
before. There is no migration 282 in this edition. **Migration 284** keeps with each page
which text sent to `/ingest` came last, so that a text sent earlier never replaces it, also
after its finished job was removed. It adds three empty columns and rewrites nothing. Normally no text waits
during an update. One that does is written only when its page does not exist yet. Otherwise it is not written, and its job
says that it may already be on the page: look at the page, then retry the job to write it anyway. A text sent after the
update is written only over the page as it was when the text was accepted, or over texts accepted before it. Sending the
same text again writes nothing new: the answer has `queued: false` and the state of the first job. The status code stays 202.

**A call that costs more than was set aside** now counts in full against your limits; until
now only the amount set aside counted. **At the daily limit** search goes on by words only and
says so, and a paid call whose cost cannot be counted is refused.

**Undo buttons sent to Telegram before the update** no longer change anything. The bot says
where to bring the item back in Admin.

**A Telegram message** that is being worked on during a normal restart goes on right after the start, at the latest about 70
seconds later. After a crash it goes on after about six minutes.

**A file longer than the reading limit** is stored in part. When you or an app then change its page, later imports leave the
page alone, also when the whole file can be read by then, and list the file as failed with the reason. To take the text of the
file, copy what you want to keep from the page, delete the page and import again. A note or fact Memrain added to the page is
no such change. The same holds for a document of a connected drive: when a document stored in part changes, a page you edited
is left alone and the document is listed as failed; for a document split over several pages, the message names the page. A
document stored whole is replaced by its new version, and your edit is in the page's history. `memrain capture --file` follows
the same rule for every file, also plain text, and keeps the tables Memrain added to the page. A title you changed on a captured
page is replaced by the next capture and is not in the page's history.

Earlier versions did not record whether a file was stored whole. The first folder import after the update therefore reads each
file they stored once more, except images. A page that has the text already is not written again, so this costs no model calls;
a page that holds only a part gets the rest if the limits allow it. A page you changed since is left alone; it is listed only
when its file has text the page never got. A file whose time changed, or that got longer only behind the limit, does not
change its page. After you raise `MEMRAIN_FILE_EXTRACT_MAX_CHARS`, `MEMRAIN_FILE_EXTRACT_MAX_PARTS` or
`MEMRAIN_FILE_EXTRACT_MAX_ROWS`, files of a folder that are stored in part are read again once. A raised limit does not make a
connector read unchanged documents again: they get the rest of their text when the document changes, as before.

Update the server before the computers that send folders to it. Their first run after the update asks the server one short
question for each file sent before, once, and every run asks once about the files the run before it sent.

**A half-price batch sent by the earlier version** whose model has no price now is collected with its answers. Its cost is shown
as unknown, and what was set aside for it counts until midnight UTC.

Rollback, in this order:

1. While 0.60 still runs, let it collect the half-price batches it has out, until the card Half-price fact
   extraction on Spend no longer says that one is out. Migration 283
   undone means that a batch still out is charged at the price in force when it is collected.
2. Stop what sends to it (apps, imports, the Telegram bot). Let it send the Telegram replies it still keeps. 0.59 sends a kept reply that has a button as raw JSON, without the
   button. None is left when `SELECT count(*) FROM telegram_updates WHERE pending_reply IS NOT NULL` gives 0.
3. Stop the server.
4. Run `apply-migrations --down 284 --yes`, then `--down 283 --yes` and `--down 281 --yes`, from a one-off container of the 0.60.0 image.
5. Deploy `v0.59.0`.

Undoing the migrations deletes for good; pages, facts and promises stay:

- 284: the order of the texts sent to `/ingest`. A text sent earlier that still waits can then replace a later one.
- 283: the price kept with each batch, the most each request in it can cost, which agent job a paid call was for, and the
  marks that part of a cost is unknown. A call the provider turned away is counted as one Memrain refused.
- 281: the notices about folders that are no longer read.

**Going back below 0.59** also undoes 280 and 279, and below 0.58 also 278. The older release has one switch where the
newer one has two. Never just clear the separate switch: its meetings or notes then follow the shared one and are read
although you turned them off. Do the whole preparation before step 3, while 0.60 runs. Every other `memrain` command
that opens the database puts the undone migrations back.

- Set `MEMRAIN_LOOPS_EXTRACT` to 0.
- Where Teams or Fireflies is off, set `MEMRAIN_LOOPS_EXTRACT_MEETINGS` to 0 and check it with
  `memrain config get MEMRAIN_LOOPS_EXTRACT_MEETINGS`. Only then clear `MEMRAIN_LOOPS_EXTRACT_FIREFLIES`.
- For 278 do the same with `MEMRAIN_LOOPS_EXTRACT_VOICE` and `MEMRAIN_LOOPS_EXTRACT_TELEGRAM`.
- A switch may also be set in the environment, or stored under its old `MEMEX_` name: treat it the same way.

Undoing 280 also deletes the stored copies of VoiceNotes links. The links keep working, but cannot be shown again.

Then stop the server and run all the `--down` steps one after the other, from the highest number to the lowest.
`apply-migrations` refuses while one of the separate switches is set; the down file run with `psql` does not see the
environment. Set `MEMRAIN_LOOPS_EXTRACT` back once the older release runs.

## From 0.60 to 0.61

**Overnight steps.** Each overnight step now has a switch of its own and no longer needs
`MEMRAIN_DREAM_SYNTHESIS`. No paid step starts because of the update: where that setting was
off, the first start saves the main switch of Overnight insights as off, and also the switches
of Pages about people and Contradictions to check if they were on. Your choice for each step
is kept. Summaries of the main topics did run without that setting and stop there too. To
start the steps you want, switch Overnight insights on under Features. A start with
`MEMRAIN_NO_DB_CONFIG=1` runs none of them, unless the server environment sets
`MEMRAIN_DREAM_SYNTHESIS=1` or `MEMRAIN_OVERNIGHT=1`.

**Saved questions.** They are answered only while Answers to saved questions is on. Summaries
of the main topics no longer answers them. Questions you saved earlier that no step answered
so far are not asked because of the update: choose Answer again at a question, or save it
again, to have it answered.

**Going back.** Undoing migration 294 deletes your Keep and Undo decisions on pages and promises
found overnight. Two statements you called both right are shown again. Make a backup first.

Undoing 290 turns rules that allowed an app to spend or cancel, but asked you each time, into
"ask". The undo files of 288 and 291 stop, and say what to do, while you added kinds of pages,
or while a refund an app reported is not confirmed.

**Sign-in.** This update signs every admin out of the panel once. Later restarts do not.

**Apps and scripts.** `/admin/api/calibration/profile` is gone: use
`/admin/api/predictions/summary`. `log_action` refuses `request_id` together with `action_id`.
Apps limited to the holder `world` see fewer new opinions, because a found opinion now names who
holds it. An app of yours with the `admin` scope can read the server's health from now on: take
"Change settings and read server health" away under its permissions if you do not want that.

**Behind a proxy.** With `MEMRAIN_HTTP_TRUST_PROXY=1` the call log believes the proxy's header only
from the same machine or container network. Calls through a proxy elsewhere show "Not certain".

# Deployment — zero to live

This page is the long, step-by-step path to running Memrain in your own AWS
account, with every setting and check explained. Read it when you want to know
exactly what each step does, or when something in the install goes wrong. The
short path is [QUICKSTART.md](./QUICKSTART.md); new to Memrain? Read
[HOW-IT-WORKS.md](./HOW-IT-WORKS.md) first.

A linear self-host guide: from an empty AWS account to a running MCP retrieval
brain your Claude Code (or any MCP client) can query at
`https://<subdomain>.<domain>/mcp`.

The stack is one small EC2 instance running Docker Compose (the `memrain`
container + a `cloudflared` sidecar), an RDS Postgres index, an EFS data tree,
and Secrets Manager for credentials. Public ingress is a **Cloudflare Tunnel**,
not an ALB — the instance opens no inbound web ports.

Throughout, replace placeholders: `example.com` (your domain), `<subdomain>`
(default `brain`), `<account-id>`, `<instance-id>`, `<your-profile>`,
`<your-region>` (default `eu-west-1`), `<prefix>` (secrets prefix, default
`memrain`), `<project>` (project name, default `memrain`), `<scripts-bucket>`
(default `<project>-scripts-<account-id>`, or `scripts_bucket_name` if set).

---

## 1. Prerequisites

- **An AWS account** with credentials configured locally (`aws configure` / an
  `~/.aws/config` profile).
- **Bedrock Anthropic access unlocked for the account.** Bedrock model access
  is now enabled by default (the console *Model access* page is gone), but
  Anthropic models additionally require a **one-time use-case form** per
  account (or once at the AWS Organization's management account) before the
  first invoke — until it is submitted, every Claude call fails with
  `Model use case details have not been submitted for this account` while
  embeddings work fine, so the brain looks half-broken. Submit it either from
  the Bedrock console model catalog (open any Anthropic model → use case
  details) or via the CLI (`aws bedrock put-use-case-for-model-access`), then
  verify with:

  ```bash
  aws bedrock get-foundation-model-availability \
    --model-id anthropic.claude-haiku-5-5 \
    --query agreementAvailability.status   # expect "AVAILABLE"
  ```

  The models the brain uses: **Amazon Titan Text Embeddings V2** (indexing —
  no form needed), **Claude Haiku 5.5** (utility tier), **Claude Sonnet 5.5**
  (only if you turn on any paid slice). See the AWS docs on
  [model access](https://docs.aws.amazon.com/bedrock/latest/userguide/model-access.html)
  for the current procedure.
- **Terraform ≥ 1.11**.
- **[Bun](https://bun.sh)**: `make plan` and `make apply` run the audit gate first,
  and its scope lint needs it.
- **A domain** you control, plus a **Cloudflare account** (free tier is fine) —
  the public MCP ingress runs over a Cloudflare Tunnel.

  > **Running behind a different reverse proxy (Caddy, nginx, an ALB)?**
  > Public-request detection keys on the `Cf-Connecting-Ip` header the
  > Cloudflare edge injects. Behind any other ingress you MUST either
  > inject that header at the proxy or set `MEMRAIN_ASSUME_PUBLIC=1` in the
  > container env — otherwise every request classifies as internal and
  > `/mcp` is served **without auth**. After any ingress change, verify:
  > an unauthenticated `POST /mcp` must return 401.
  >
  > If that proxy forwards the client IP only as `X-Forwarded-For` /
  > `X-Real-IP`, also set `MEMRAIN_HTTP_TRUST_PROXY=1`. Without it those headers
  > are ignored (they are caller-spoofable), so every public caller shares one
  > rate-limit bucket and the brute-force throttle on bearer verification is
  > skipped entirely. Set it **only** when the proxy overwrites the header it
  > forwards; a proxy that appends a client-supplied value lets callers mint a
  > fresh bucket per request.
- An **S3 bucket** for terraform state (any region; you'll name it during init).

---

## 2. Clone and initialize

```bash
git clone https://github.com/<your-github-username>/memrain.git
cd memrain
scripts/init.sh
```

`scripts/init.sh` is interactive. It prompts for your AWS account id, region,
profile, project name (default `memrain`; it drives AWS resource names and the
host path `/opt/<project>`), **domain**, subdomain (default `brain`), GitHub
owner/repo, secrets prefix (default `memrain`), the tfstate bucket + region +
key (default `<project>/terraform.tfstate`), optional alarm email / SSH CIDR,
whether to clone over an SSH deploy key (default `false`, for a public repo),
and a **feature tier** (default **Max quality** — the full paid Sonnet brain;
the installer opts you into the recommended tier). It then writes three
**gitignored** files atomically:

- `.env` — runtime config for compose + scripts (`PUBLIC_HOST` becomes
  `<subdomain>.<domain>`, `MEMRAIN_PUBLIC_WRITE=0`, plus the chosen tier's
  feature flags). The tier default is **Max**; pick `balanced` or `free` at the
  prompt, or set `MEMRAIN_INIT_TIER=free|balanced|max` for the non-interactive
  path. These flags only take effect once you import them into the running
  brain — a bare `git clone` (whose runtime code defaults stay OFF) never bills. See
  [CONFIGURATION.md](CONFIGURATION.md#quality--cost-tiers-pick-one).
  This `.env` stays on your machine: the host's `/opt/<project>/.env` is
  rendered by bootstrap without any tier flags, so the deployed brain runs
  with the code defaults until you import them. The tier flags are database
  settings, except `MEMRAIN_TENANT_FAIL_CLOSED`, which goes in the host's
  `.env` (then `sudo bash deploy/deploy.sh`). Once the stack is up (step 10),
  copy the rest of the tier block into a file on the host, e.g. `/root/tier.env`, and run
  `sudo docker exec --env-file /root/tier.env deploy-memrain-1 bun run src/cli.ts config import-env --apply`,
  then restart Memrain (`sudo docker restart deploy-memrain-1`). From then on
  **System → All settings** in the admin panel changes them.
- `terraform/terraform.tfvars` — terraform inputs.
- `terraform/backend.hcl` — the S3 partial-backend config.

Before `plan`, check two things init.sh does not write into
`terraform.tfvars`:

- **Region.** Only `aws_region` is written. `availability_zone` (default
  `eu-west-1b`) and `multi_az_subnet_cidrs` (default `eu-west-1a` /
  `eu-west-1c`) keep their defaults, so for any other region set both in
  `terraform.tfvars` to AZs of that region, or `apply` fails on the subnets.
  Pick an EU region: the IAM policy and the default Claude model ids use the
  `eu.*` cross-region inference profiles.
- **SSH.** Setting the SSH CIDR only opens port 22; no key pair exists unless
  you also set `ssh_public_key` in `terraform.tfvars` by hand. Without it, use
  SSM.

Run `make audit` afterward to confirm no identifier leaked into a tracked file.

---

## 3. Provision infrastructure (terraform)

```bash
terraform -chdir=terraform init -backend-config=backend.hcl
terraform -chdir=terraform plan       # review every resource before applying
terraform -chdir=terraform apply
```

This creates the VPC, the EC2 instance (Graviton `t4g.medium` by default), the
EFS filesystem, the RDS Postgres 16 instance (`db.t4g.micro`, private,
encrypted, deletion-protected), the Secrets Manager secrets, IAM roles scoped to
Bedrock + Secrets Manager, and (by default) CloudTrail.

With `efs_backup = true` (the default) the first apply also turns on AWS Backup
for the file system, so the identity that runs it needs `backup:*` and
`iam:CreateServiceLinkedRole` besides the rights for the resources above.

The instance boots and runs its first-boot bootstrap (step 6) while `apply` is
still running, so anything bootstrap reads must exist before `apply` or be
followed by the refresh steps below. The instance id and a ready SSM command
come from the outputs:

```bash
terraform -chdir=terraform output -raw instance_id
terraform -chdir=terraform output -raw ssm_command
```

The RDS instance has `deletion_protection = true` and takes a final snapshot —
`terraform destroy` will not silently drop your index.

### Backup evidence and page import

From an operator host with AWS CLI, the selected profile and region:

```bash
memrain backup status --rds-instance <db-id> --efs-id <fs-id>
memrain backup status --copy-report /private/restore-check.json
```

The first command reads RDS retention, the latest available automated snapshot
and its age, and EFS backup policy. It uses only AWS
[`describe-db-instances`](https://docs.aws.amazon.com/cli/latest/reference/rds/describe-db-instances.html),
[`describe-db-snapshots`](https://docs.aws.amazon.com/cli/latest/reference/rds/describe-db-snapshots.html)
and [`describe-backup-policy`](https://docs.aws.amazon.com/cli/latest/reference/efs/describe-backup-policy.html).
Missing read permissions are reported; this command never changes IAM or backup
settings. A policy being enabled does not prove a completed recovery point.
Snapshot results are capped at 1,000 and flag truncation. Exit zero means the
requested inspection succeeded, not that its retention or age meets your policy.

`--copy-report` reads the JSON stdout saved from `memrain migrate-engine`
(copy or `--verify-only`), including its completion time and per-table counts
and hashes. A dry-run report cannot pass. Older receipts without a completion
time report it as unknown; the file's modification time is shown separately.
Only the listed tables were checked. This is supplied evidence, not a new
restore test or proof that the receipt belongs to this database.

```bash
memrain export --dir /private/page-export --source <source-id>
memrain import --dir /private/page-export --source <target-source-id>
# Repeat the same inputs with the exact plan_hash returned by the preview:
memrain import --dir /private/page-export --source <target-source-id> \
  --apply --plan-hash <reviewed-hash>
```

Import creates pages only in an already registered source. It rejects any
existing slug, including soft-deleted pages and pages owned by another source.
The default preview performs no database writes or migrations. Its manifest
pins the source, slugs, titles, types, bodies and file digests; changed input
invalidates the hash before any page is created. A conflict found during
preflight refuses the entire batch, including legacy pages with no versions.
A concurrent write or later failure stops apply, reports the exact already
created slugs, and leaves those creates intact. Review before retrying.
Symlinks are refused; limits are 1 MiB per file, 100 MiB and 10,000
pages per import. Ordinary write validation and credential redaction still apply.

Import does not invoke fact extraction or paid indexing. Search mirrors are
deferred to reconciliation. For a controlled restore, keep the daemon's
maintenance/extraction loop paused until the imported pages are reviewed;
resuming it can run normal backfills and embedding work. Markdown export covers
page title, type and body, not facts, versions, grants or the rest of the database.
A full restore uses RDS PITR/snapshots or the verified `migrate-engine` command
(the internal `engine-copy` implementation), followed by a restore drill.
Installing the import command does not perform a restore: keep a separate
receipt for the actual source, target, created pages and verification.

### Restore drill (RDS)

A backup counts once it has been restored. Run this drill after the first
deploy and then about twice a year. It restores into a **new, temporary**
instance and never touches the live one, the terraform state or the running
service.

1. Note what the live brain holds, as the drill's expected values:

   ```bash
   # on the host
   docker exec deploy-memrain-1 bun -e 'const r=await fetch("http://localhost:18790/health");console.log(await r.text())'
   ```

   and, through `psql` or `bun -e` with the live `MEMRAIN_POSTGRES_URL`:
   `SELECT max(id), count(*) FROM migrations`,
   `SELECT count(*) FROM pages WHERE deleted_at IS NULL`,
   `SELECT max(updated_at) FROM pages`.

2. Restore the latest restorable time into a new instance in the same subnet
   group and security group (names from `terraform output` or the RDS console):

   ```bash
   aws rds restore-db-instance-to-point-in-time \
     --source-db-instance-identifier <db-id> \
     --target-db-instance-identifier <db-id>-drill \
     --use-latest-restorable-time \
     --db-subnet-group-name <subnet-group> \
     --vpc-security-group-ids <rds-sg-id> \
     --db-parameter-group-name <parameter-group> \
     --no-publicly-accessible --no-multi-az --no-deletion-protection
   aws rds wait db-instance-available --db-instance-identifier <db-id>-drill
   ```

   To test a snapshot instead, use `restore-db-instance-from-db-snapshot` with
   `--db-snapshot-identifier <snapshot-id> --db-instance-identifier <db-id>-drill`
   in place of the source, target and restore-time flags; the rest are the same.

3. Check the copy from the host (same VPC). The restored instance keeps the
   source's master user and password, so the live URL with only the host
   swapped for the drill endpoint reaches it. Run the step 1 queries against it.
   The copy reflects the restore point, not the moment you ran step 1:
   `max(updated_at)` shows how recent that point is, the page count may trail
   the live one by the writes made since, and a migration applied after the
   restore point is missing from it. Every difference must be explained by that
   gap; anything else is a failed drill. Record the restore point, both sets of
   numbers and how long the restore took.

4. Delete the drill instance. Check the identifier twice: it must end in
   `-drill`.

   ```bash
   aws rds delete-db-instance --db-instance-identifier <db-id>-drill \
     --skip-final-snapshot --delete-automated-backups
   ```

The drill instance is created outside terraform on purpose: it is temporary,
terraform never learns about it and the next `plan` stays clean. Never point
the running service at it.

### Deletion protection

Terraform sets `lifecycle { prevent_destroy = true }` on every resource that
holds data or that clients depend on:

- the RDS instance (`aws_db_instance`) and its subnet group (`aws_db_subnet_group`),
- the EFS file system (`aws_efs_file_system`),
- the EC2 instance (`aws_instance`) and its Elastic IP (`aws_eip`, a caddy
  install's DNS points at it),
- every Secrets Manager secret (`aws_secretsmanager_secret`; they are created
  with `recovery_window_in_days = 0`, so a destroy would delete at once),
- the scripts and CloudTrail buckets (`aws_s3_bucket`).

A plan that would destroy or replace one of them **errors before apply**. That
is the intent: a renamed variable or a changed default must never delete the
database, the file system or a secret. When a plan fails this way, pin the
name that changed (UPGRADING step 0) instead of removing the guard.

`prevent_destroy` does not cover in-place updates. The RDS identifier is one:
an unpinned `rds_identifier` (or a changed `project_name`/`app_slug` behind it)
renames the instance in place, with no destroy for the guard to catch. The
endpoint changes, while the stored Postgres URL secret keeps the old host, so
the app loses its database. Read every plan before applying it; UPGRADING
step 0 lists the only changes an upgrade plan may show.

A deliberate teardown (`terraform destroy`, `make destroy`) needs a local edit
that is never committed:

1. Take a final backup first: an RDS snapshot, a copy of the EFS data
   directory, and a copy of every secret value you cannot regenerate.
2. Remove the `prevent_destroy` lines from the resources you are tearing down.
3. Set `deletion_protection = false` on the RDS instance and apply that change.
4. Run the destroy, then discard the local edit.

---

## 4. Fill the one empty secret

Terraform creates most secrets fully populated:

- `<prefix>/memrain-postgres-url` — **auto-filled** from the RDS instance
  (username, generated password, endpoint, port, db). No action needed.
- `<prefix>/memrain-public-bearer` — **auto-generated** 48-char token.
- `<prefix>/memrain-internal-token` — **auto-generated** 48-char token.

In the default install exactly one secret is created as an **empty
placeholder** you must fill by hand:

- `<prefix>/cloudflared-tunnel-token` — empty until you create the tunnel
  (step 5). The host has already booted by then, so step 5 ends with a secrets
  refetch on the host. Until that runs, the `cloudflared` container loops
  forever trying to authenticate and the public ingress never comes up.

With `use_ssh_deploy_key = true` terraform creates a second empty placeholder,
`<prefix>/github-deploy-key`. First boot needs it to clone the repo, and that
boot runs during `apply`: fill it with `put-secret-value` as soon as `apply`
has created it, or re-run bootstrap afterwards (step 6). With
`deploy_key_store = "ssm"` it is an SSM SecureString parameter
`/<prefix>/github-deploy-key` instead, filled with `aws ssm put-parameter
--overwrite` ([deploy/secrets/README.md](../deploy/secrets/README.md)).

Read the auto-generated bearer (you'll need it for the MCP client in step 8):

```bash
aws secretsmanager get-secret-value \
  --secret-id <prefix>/memrain-public-bearer \
  --profile <your-profile> --region <your-region> \
  --query SecretString --output text
```

---

## 5. Create the Cloudflare Tunnel

1. In the Cloudflare **Zero Trust** dashboard → **Networks → Tunnels**, create a
   tunnel (connector type: *Cloudflared*).
2. Add a **public hostname** route: `<subdomain>.example.com` →
   `http://memrain:18790` (the container name + internal port; cloudflared shares
   the compose network with Memrain).
3. Copy the tunnel **token** and store it in the placeholder secret:

   ```bash
   aws secretsmanager put-secret-value \
     --secret-id <prefix>/cloudflared-tunnel-token \
     --secret-string '<tunnel-token>' \
     --profile <your-profile> --region <your-region>
   ```

4. The host booted during step 3 with an empty token. In an SSM session on the
   host, refetch the secrets and recreate `cloudflared` (a plain `restart`
   keeps the old, empty env):

   ```bash
   cd /opt/<project>
   sudo bash deploy/secrets/fetch-secrets.sh
   sudo docker compose --env-file .env up -d cloudflared
   ```

The tunnel runs with `--protocol http2` (see `deploy/docker-compose.yml`) so it
works even when the security group only allows TCP egress on 7844.

### Alternative: Caddy ingress (no Cloudflare)

If the domain's DNS cannot live in Cloudflare (a common case: the zone
already serves production email from Route53 and its nameservers must not
move), set `ingress_mode = "caddy"` in `terraform.tfvars` and skip this
step entirely. Then:

- terraform opens inbound 80/443 (tcp + udp for HTTP/3) on the instance SG
  and — with `caddy_manage_dns = true` (default) — points
  `<subdomain>.<domain>` at the instance EIP in the domain's Route53 zone
  (the public hosted zone must already exist in the account);
- bootstrap runs **Caddy** as a hardened compose override
  (`/etc/<project>/compose.caddy.yml`): automatic Let's Encrypt issuance
  and renewal, certificate state on EFS (survives instance replacement),
  the `cloudflared` service parked behind an unused compose profile;
- the container gets `MEMRAIN_ASSUME_PUBLIC=1`, so bearer auth is enforced
  for **every** request — do not remove it; without it a request that
  reaches Memrain without the `Cf-Connecting-Ip` header would be treated as
  internal and served without auth;
- bootstrap ends with an auth smoke test: an unauthenticated `POST /mcp`
  must return 401. Repeat that check after any ingress change;
- bootstrap records the resolved compose file set as `COMPOSE_FILE` in
  `/opt/<project>/.env`. Run compose from that directory **without** a
  hand-passed `-f` — an explicit `-f` overrides `COMPOSE_FILE` and drops the
  overlay, which makes `docker compose ... --remove-orphans` delete the only
  ingress container and lets a bare `up -d` start the parked `cloudflared`
  with an empty token. `deploy/deploy.sh` reads the same variable.

In this mode terraform creates no cloudflared tunnel-token secret at all
(`aws_secretsmanager_secret.cloudflared_tunnel_token` is `count`-gated on
`ingress_mode`). Upgrading an existing caddy install that already has the
empty placeholder will plan a destroy of it — expected. If that secret was
previously deleted by hand it sits in scheduled-deletion limbo and AWS
rejects the destroy; run `aws secretsmanager restore-secret --secret-id
<prefix>/cloudflared-tunnel-token` first, then apply.

### Admin surface and OAuth consent

Create `<prefix>/memrain-admin-bootstrap` with a 32+ character value from
`[A-Za-z0-9_-]` (`openssl rand -hex 32`). Terraform does not
create this secret; do it by hand, ideally **before** `terraform apply`:

```bash
aws secretsmanager create-secret \
  --name <prefix>/memrain-admin-bootstrap \
  --secret-string "$(openssl rand -hex 32)" \
  --profile <your-profile> --region <your-region>
```

Bootstrap reads it and writes `MEMRAIN_ADMIN_BOOTSTRAP` into `.env`; with owner
approval on (`MEMRAIN_OAUTH_REQUIRE_LOGIN`, a database setting, on by default),
`/authorize` waits for a signed-in operator. Bootstrap only reads it on a run, so a secret created
after first boot has no effect until you re-run bootstrap (step 6) and then
`sudo bash deploy/deploy.sh` from `/opt/<project>` (on a brain with no pages
yet: `sudo DEPLOY_ALLOW_EMPTY=1 bash deploy/deploy.sh`, see step 10). Leave the secret empty and
the server mints a fresh token every restart. Owner approval stays on either
way (it is the default); only `MEMRAIN_OAUTH_REQUIRE_LOGIN=0` makes `/authorize`
auto-approve — on a caddy install that consent screen is directly on the
public internet.

**Signing in from a browser without an operator session.** The bootstrap
token and the panel owner's passkeys are the only admin credentials, so with
the flag on, a connector flow finishes only in a browser that holds an operator
session. Where that does not fit, use an enrollment-mode client: the one-time
code is the resource-owner authentication, the gate is not consulted for it,
and the sign-in is pinned to its own source. See "Enrollment-mode connectors"
in [CONFIGURATION.md](./CONFIGURATION.md#enrollment-mode-connectors).

### Passkey sign-in for the panel owner

The person who runs the panel signs in with a passkey: Touch ID, Face ID,
Windows Hello or a hardware key. No
password and no email are involved, and the bootstrap token stays the
operator's emergency way in. A sign-in lasts 12 hours; **System → Security →
Stay signed in** makes it 1 to 30 days (`MEMRAIN_STAY_SIGNED_IN_DAYS`), and
sensitive actions ask for the passkey as before.

Passkeys need `MEMRAIN_PUBLIC_URL` set to the `https://` address people open
the panel on; the passkey is bound to that hostname. Without it the panel shows
the bootstrap login only and `serve` logs why at boot.

Give the owner a one-time setup link:

```bash
# on the host, inside the app container (or wherever the CLI reaches the DB)
memrain admin setup-link            # valid 24 h
memrain admin setup-link --ttl 72   # up to 72 h
```

Or, with the bootstrap token, from anywhere:

```bash
curl -X POST -H "Authorization: Bearer $MEMRAIN_ADMIN_BOOTSTRAP" \
  https://<host>/admin/api/setup-links
```

On a PGLite install the CLI cannot open the database while the server runs;
use the API call. Send the link over a channel only the owner reads. It works
once; minting a new link revokes every unused one.

Opening the link creates the passkey and shows ten recovery codes once. Each
code works once and lets the owner register a new passkey after losing every
device; keep them offline.

A passkey created from a recovery code, or from a setup link while another
passkey already exists, starts in a 24-hour cooldown: it can use the panel but cannot
mint API keys, register or change OAuth clients, approve connector requests,
rename or revoke passkeys, replace recovery codes, mint links or sign everyone out.
That limits what a stolen link or code can do before the owner notices the
"new passkey" warning, which only an older passkey or the operator can dismiss.
The owner's first passkey created from a setup link has no cooldown, so a new
client can connect agents right away. That also holds after every passkey has
been revoked: whoever opens the next live setup link becomes the owner with no
cooldown, so mint links only when you mean to hand them over. If a link or code may have leaked: sign in with the
bootstrap token, revoke the unknown passkey on the **Security** page, mint a new
link and replace the recovery codes.

A setup link or recovery code can be reserved at most five times. A redeem
holds it for one browser for 15 minutes; retrying in that browser within those
15 minutes is free and does not extend them, but a redeem after they lapse, or
from another browser, counts. The fifth reservation raises a notice on the
**Security** page; after that the link or code is refused. Mint a new link
if that happens. Sign-out-everywhere releases every reserved recovery code.

Operator sessions (bootstrap token or magic link) can do sensitive actions,
such as minting a setup link or revoking a passkey, for 10 minutes once a
passkey exists. After that, step up with a passkey or sign in again with the
bootstrap token.

### Scheduled units

`deploy/systemd/` ships the nightly retrieval-quality probe and the daily
bearer rotation. Bootstrap writes them to `/etc/systemd/system` with this
install's path and leaves a unit that is already there alone. It does **not**
enable them; do it deliberately:

```bash
sudo systemctl enable --now memrain-eval-probe.timer
```

An install whose bootstrap ran before this step existed adds them by hand:

```bash
cd /opt/<project>
for u in deploy/systemd/*.{service,timer}; do
  sed "s#/opt/memrain/#$PWD/#g" "$u" | sudo tee "/etc/systemd/system/$(basename "$u")" >/dev/null
done
sudo systemctl daemon-reload
```

Both read `AWS_REGION` from `/opt/<project>/.env`. Enable
`memrain-rotate-bearer.timer` only once you know what consumes the public
bearer — rotation breaks any client holding the old value.

---

## 6. First boot

The EC2 `user_data` runs `scripts/bootstrap.sh` once, on first boot
(cloud-init runs user_data once per instance; after a reboot the stack comes
back through docker's restart policies, and `.env` and secrets are not
refreshed). On that boot it:

- installs Docker + the pinned Docker Compose v2 plugin (sha256-verified),
- mounts EFS and seeds the canonical data dirs,
- HTTPS-clones the repo into `/opt/memrain` (SSH only when
  `use_ssh_deploy_key = true`),
- renders `/opt/memrain/.env` from the terraform env contract,
- runs `deploy/secrets/fetch-secrets.sh` to pull secrets into
  `deploy/.secrets/`,
- `docker compose … up -d --build`.

Memrain runs its DB migrations at container start — no manual migrate step. The
tunnel token is filled after this boot, so the ingress comes up only after the
refetch at the end of step 5.

Connect to the host with SSM (no SSH needed; `terraform output -raw
ssm_command` prints this with the instance id filled in):

```bash
aws ssm start-session --target <instance-id> \
  --profile <your-profile> --region <your-region>
```

The SSM session runs as `ssm-user`, and the repo, `.env` and `deploy/.secrets/`
are root-owned, so host commands need `sudo`. Bootstrap is idempotent; to re-run
it (after creating a secret it reads, or to re-render `.env`):

```bash
aws s3 cp s3://<scripts-bucket>/scripts/bootstrap.sh /tmp/b.sh && sudo bash /tmp/b.sh
```

A re-run rewrites `/opt/<project>/.env` from scratch, so any line you added to
it by hand (`MEMRAIN_TENANT_FAIL_CLOSED` among them) is lost and has to be
added again. The other feature flags and the tier live in the database and
survive it.

---

### Self-issued auth after a config reset

The first boot runs `memrain init --postgres` on an empty config volume and
writes `memrain.yml` with `auth.selfIssued.enabled: true`. The database keeps
its OAuth clients and personal access tokens across a volume reset, so
recreating or wiping the config volume turns every client and token that is
still valid in the database back on. Revoked and expired ones stay dead.
Before resetting the volume, list what is live with `memrain auth
list-clients` and `memrain auth list`, and revoke anything you no longer want.

## 7. Index your first content

The container mounts your content read-only at `/memory`
(`MEMRAIN_VAULT_PATHS`) and the code checkout at `/repo-source`
(`MEMRAIN_CODE_PATHS`). Content written through MCP (`page_put`, `add_fact`, …)
is indexed immediately. Markdown *files* dropped into the EFS
`workspace/memory` tree are indexed with one directory-level command (there is
no `memrain` alias inside the container — go through the CLI entry point):

```bash
sudo docker exec deploy-memrain-1 bun run src/cli.ts reindex --source vault --vault /memory
```

It is incremental (unchanged files are skipped); add `--all` to force a full
pass and `--reconcile-deletes` to drop pages whose files were removed. Code
roots (`MEMRAIN_CODE_PATHS`) are swept by a background job queued at each serve start, a few minutes after
it, which starts over when a restart cuts it off; `reindex --source code`
re-sweeps them after a `git pull`. A deploy moves the checkout to the deployed
commit; when it stands on a commit the deploying checkout does not have, for
example because that one is shallow, the deploy warns and leaves it as it is.

For a bounded chunker upgrade, use
[`reindex --rechunk-stale`](../deploy/memrain/docs/OPERATIONS.md#bounded-chunker-upgrade).
It previews by default and requires a reviewed hash to apply; it does not
combine an incremental sweep or deletion reconciliation with the upgrade.
Unchanged Markdown version-2 mirrors stay out of automatic rechunking even
though new writes use version 3.

To rebuild the code graph (definitions, references, callers, callees) in
place, force a full code pass:

```bash
sudo docker exec deploy-memrain-1 bun run src/cli.ts reindex --source code --all
```

A chunk whose text is unchanged keeps its vector, so a forced pass pays only
for new or changed code, under `MEMRAIN_CODE_EMBED_MAX_USD` (default $0: code
is indexed without vectors unless you set it). Run it once after upgrading
past the release that stopped the entity re-extract from deleting code symbol
mentions, or whenever an empty `code_def` reports readiness `no_symbols` while
code documents exist.

Readiness `unknown` means that the last sweep did not read everything: a folder
of `MEMRAIN_CODE_PATHS` is missing, is empty although files were indexed from
it, or could not be opened. The boot log and the hint the command line gets name
the folder. The sweep looks again every hour; `memrain reindex --source code`
looks at once. A folder that is gone for good goes out of `MEMRAIN_CODE_PATHS`.

Code chunks indexed with embedding off, or past that cap, have no vector
until you fill them. Price it first, then run it under an explicit cap:

```bash
sudo docker exec deploy-memrain-1 bun run src/cli.ts embed --code
sudo docker exec deploy-memrain-1 bun run src/cli.ts embed --code --apply --max-usd 0.50
```

The dry run prints the count, `estimatedUsd` and `costUpperBoundUsd`; a cap at
the upper bound finishes in one run. A smaller cap stops cleanly
(`capReached: true`) and the same command continues from what is left. It also
prints `vectorIndex`: the HNSW index now and after the run (`indexMb`,
`projectedMb`) next to `sharedBuffersMb`. On a small instance every vector
search reads an index that does not fit `shared_buffers` from disk, so
`--apply` refuses a run with `fits: false` before any call; size it down with
`--limit`.
`bun run src/cli.ts eval code` before and after shows how many code chunks
carry a vector and what that did to hit@5.

The 6-hour maintenance cycle maintains the existing corpus (re-embeds stale
documents, housekeeping) — it does **not** ingest new files on its own in
the DB-canonical design. If search misses content you expect, check the
embed backlog on the host: `sudo docker exec deploy-memrain-1 bun run src/cli.ts embed --dry-run`.

---

## 8. Hook up an MCP client (Claude Code)

Add the server to `~/.claude.json` (global) or a project `.claude.json`:

```jsonc
{
  "mcpServers": {
    "memrain": {
      "type": "http",
      "url": "https://<subdomain>.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <token-from-step-4>"
      }
    }
  }
}
```

Or via the CLI:

```bash
claude mcp add --transport http memrain https://<subdomain>.example.com/mcp \
  --header "Authorization: Bearer <token-from-step-4>"
```

Restart Claude Code. The read tools appear under `memrain.*` (`search`,
`backlinks`, `page_{get,list,versions}`, `graph_{neighbors,query}`,
`traverse_graph`, `entity_{facts,timeline,recall}`, `source_health`,
`whoami`). Write tools are filtered from the public surface unless
`MEMRAIN_PUBLIC_WRITE=1`. The static public bearer is also denied `query`,
`think`, every `code_*` tool, `volunteer_context`, the `find_*` analytics, the
takes/calibration tools, `recall`, `get_chunks`, `get_tags`,
`relational_recall`, `stats`, the `jobs_*` tools and more
(`FORBIDDEN_MCP_TOOLS_FROM_PUBLIC` in `http/public_guard.ts`); use a personal
access token (`memrain auth create <name>`) or an OAuth client for those. The
bearer is static unless you install the optional `memrain-rotate-bearer` timer
(section 5).

---

Before relying on recall, add the [brain-first instruction block](clients/CLAUDE_CODE.md#make-the-agent-use-it) to `CLAUDE.md`, or the [Codex block](clients/CODEX.md#make-the-agent-use-it) to `AGENTS.md`. Both guides include an optional fixed-text prompt reminder.

## 9. Verify

```bash
# Health — expect {"ok":true,...}
curl -s https://<subdomain>.example.com/health

# One search through the public MCP
curl -s https://<subdomain>.example.com/mcp \
  -H "Authorization: Bearer <token-from-step-4>" \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call",
       "params":{"name":"search","arguments":{"q":"hello","k":3}}}'
```

On the host you can also check container health directly:

```bash
sudo docker inspect deploy-memrain-1 --format '{{.State.Health.Status}}' # healthy
```

---

## 10. Updates

Deploy is via SSM to the live host, not platform CI. In an SSM session on the
instance:

```bash
cd /opt/memrain
sudo git pull --ff-only
sudo bash deploy/deploy.sh # stamps the image with git describe, waits for healthy
sudo docker inspect deploy-memrain-1 --format '{{.State.Health.Status}}'
sudo docker exec deploy-memrain-1 wget -qO- http://localhost:18790/health    # {"ok":true,...,"version":"<new stamp>"}
```

Check that `version` in `/health` matches the stamp `deploy.sh` just built.

If the database does not answer while the server starts, the server keeps
trying instead of exiting. Until it is ready, `/health` answers 503 with
`"error":"db_unavailable"` (no database yet) or `"error":"starting"`
(migrations and start checks are running), and every other address answers 503.
A wrong password or a failed migration still ends the process.

`deploy.sh` refuses a brain with 0 pages: it stops `memrain` and leaves the
ingress down. On a fresh install that has indexed nothing yet, run
`sudo DEPLOY_ALLOW_EMPTY=1 bash deploy/deploy.sh`. The other knobs, all shell
env: `DEPLOY_MIN_PAGES` (page floor), `DEPLOY_ALLOW_PGLITE=1` (accept a PGLite
database), `DEPLOY_ALLOW_INGRESS_IN_MAINTENANCE=1` (rehearsal only) and
`DEPLOY_STATUS_TIMEOUT` (seconds per status read, default 60). After a healthy
deploy the script removes Docker build cache older than a day and untagged
images, so repeated builds do not fill the root disk; `DEPLOY_SKIP_PRUNE=1`
keeps them.

The container's memory cap is `MEMRAIN_MEM_LIMIT` in the host `.env` (compose
`mem_limit`, default `3000m`); compose reads it, the app does not. Size it to
the instance.

Then check the brain from outside, the way a client reaches it. From a checkout
on your own machine, with a token in a private file (the command refuses a file
that group or others can read, a symlink, or a secret passed on the command
line):

```bash
mkdir -p ~/.config/memrain && umask 077; printf '{"token":"%s"}' "$PAT" > ~/.config/memrain/doctor-token.json
cd deploy/memrain
bun run src/cli.ts auth doctor https://brain.example.com \
  --token-file ~/.config/memrain/doctor-token.json \
  --expect-operator --expect-version "$(git describe --tags)"
```

The remote doctor checks `/health` and its build stamp, both OAuth discovery
documents, a `client_credentials` mint (with `--client-file` holding
`{client_id, client_secret}`; a token file skips it), MCP `initialize` (its
`serverInfo.version` must equal the `/health` stamp, which catches a stale
container still answering), `tools/list`, `whoami`, and the caller's scope
(`--expect-source ID` for a tenant client; `--expect-operator` for the
operator's PAT, which passes only when `whoami` reports `is_public: false` and
a read scope that covers the `default` source — the static public bearer
fails it). Redirects are never followed: any 3xx fails the check and names
where it pointed, so neither the client secret nor the bearer is re-sent. It exits 0 when every check passes, 1 on any failure and 2
on a usage error; `--json` prints the full report.

For
a service other than `memrain`: `sudo docker compose --env-file .env up -d --build
<service>` (no `-f`: it would override the `COMPOSE_FILE` line in `.env` and
drop the Caddy overlay).

Rebuild only the service(s) that changed. Infrastructure changes go through
`terraform plan` / `apply` against the S3 state — never mutate a
terraform-managed resource with ad-hoc CLI/console calls.

To enable optional features (synthesis, paid Sonnet slices, tenancy flags,
retrieval tuning), see [CONFIGURATION.md](./CONFIGURATION.md). They are
database settings: change them in the admin panel under **System → All settings** or with
`memrain config set` in the container, and they survive a bootstrap re-run.

### Switching a running host to the SSM deploy key

For a host that HTTPS-clones today and must pull a private repo from now on.
The steps set up the key by hand instead of re-running bootstrap, which would
also rewrite `.env` and restart the stack.

1. Terraform (Terraform ≥ 1.11 for the write-only `value_wo`; the repo pins
   1.14.3 in `.terraform-version`). Set `use_ssh_deploy_key = true` and
   `deploy_key_store = "ssm"` in `terraform.tfvars`, then `terraform plan`.
   Expect one parameter to be created and three in-place changes: the instance
   policy (`DeployKeyParameterRead`), the security group (SSH egress) and the
   bootstrap script object. Apply only after that plan is reviewed. Once a
   state has been written by a newer Terraform, never run an older one against
   it.

2. On your own machine: make the key, register it on the private repo as a
   read-only deploy key, and store it. Delete the local copy afterwards.

   ```bash
   ssh-keygen -t ed25519 -N '' -C memrain-host -f ./deploy_key
   gh repo deploy-key add ./deploy_key.pub --repo <owner>/<private-repo> --title memrain-host
   aws ssm put-parameter --name /<prefix>/github-deploy-key --type SecureString \
     --overwrite --value file://deploy_key --region <region>
   rm -f ./deploy_key ./deploy_key.pub
   ```

   `gh repo deploy-key add` creates a read-only key unless given
   `--allow-write`.

3. On the host, in an SSM session, as root (`sudo -i`). Replace
   `<owner>/<private-repo>` first; the script stops at the first error, and
   before it touches git when the parameter does not hold a private key. The
   three host-key lines are `deploy/ssh/github_known_hosts`.

   ```bash
   bash -s <<'SWITCH'
   set -euo pipefail
   umask 077
   set_env() {  # replace the line, or add it when absent
     if grep -q "^$1=" /etc/stack-env; then
       sed "s|^$1=.*|$1=$2|" /etc/stack-env > /etc/stack-env.new
       cat /etc/stack-env.new > /etc/stack-env && rm -f /etc/stack-env.new
     else echo "$1=$2" >> /etc/stack-env; fi
   }
   set_env STACK_USE_SSH_DEPLOY_KEY true
   set_env STACK_DEPLOY_KEY_STORE ssm
   set_env STACK_REPO_URL git@github.com:<owner>/<private-repo>.git
   . /etc/stack-env
   KEY="/root/.ssh/${STACK_PROJECT}_deploy_key"
   KNOWN="/root/.ssh/github_known_hosts"
   install -d -m 700 /root/.ssh
   (umask 077 && aws ssm get-parameter --name "/${STACK_SECRETS_PREFIX}/github-deploy-key" \
     --with-decryption --query Parameter.Value --output text \
     --region "$STACK_AWS_REGION" > "${KEY}.new")
   if ! grep -q 'PRIVATE KEY-----' "${KEY}.new"; then
     rm -f "${KEY}.new"
     echo "the parameter does not hold a private key (still the placeholder?): redo step 2" >&2
     exit 1
   fi
   mv -f "${KEY}.new" "$KEY"
   cat > "$KNOWN" <<'KNOWN_HOSTS'
   github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl
   github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=
   github.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=
   KNOWN_HOSTS
   chmod 644 "$KNOWN"
   git -C "/opt/${STACK_PROJECT}" config core.sshCommand \
     "ssh -i '${KEY}' -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile='${KNOWN}'"
   git -C "/opt/${STACK_PROJECT}" remote set-url origin "$STACK_REPO_URL"
   git -C "/opt/${STACK_PROJECT}" fetch origin
   SWITCH
   ```

   The `/etc/stack-env` lines make a later bootstrap re-run fetch the key and
   pin the host keys the same way.

4. Deploy as above: `git pull --ff-only` (the private branch must contain the
   commit the host runs), then `bash deploy/deploy.sh`, and verify.

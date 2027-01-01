# Security Policy

For a short answer to "what does it protect, and what not", read
[What Memrain protects](docs/WHAT-IT-PROTECTS.md).

This policy covers the open-source Memrain Lite software that you install and
run yourself, in your own AWS account or on your own machine.

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security problems.

Instead, report it privately through GitHub's private vulnerability reporting
(this repository's **Security** tab, then **Report a vulnerability**). Include:

- A short description of the issue.
- A minimal reproduction (steps, code snippet, or commit hash).
- Your assessment of the impact.

Expect a first reply within five business days. Coordinated disclosure
once a fix lands is the norm; if you need a faster path, say so in the
first message.

## Scope

This repo describes a self-hostable stack for one person. Anything that
could let an unauthorized actor read or modify another deploy's data —
even when both deploys are running on different AWS accounts — is in
scope. Examples:

- Secret leakage via committed files.
- Bedrock IAM privilege escalation.
- MCP bearer-token bypass on `brain.<domain>`.
- A credential reading or writing outside its collections and write source,
  or seeing an owner-only source it should not.
- A paid model call made while its feature is off, or past a spend cap.
- A connector token, webhook secret or Telegram secret readable in clear, or
  a hook endpoint accepting a request without its secret.
- A share link readable without its password, or after it was revoked.
- A second member added or enabled on a Lite brain.
- Cloudflare Tunnel auth bypass.
- Reading a kept secret original out of the database, a log or a response
  without the admin passkey session.

## Out of scope

- Findings that require maintainer-level AWS console access.
- Findings against Amazon Bedrock, Cloudflare, or any AWS service —
  report those to AWS / Cloudflare.

## Hardening defaults

- All secrets live in AWS Secrets Manager, never in code. Terraform
  generates the initial database password, the public bearer and the
  internal token, so those values are also in Terraform state: keep the
  state bucket encrypted and access-restricted.
- The audit gate (`make audit`) blocks pushes that contain
  maintainer-private identifiers.
- The public MCP bearer can rotate daily, but the timer is opt-in —
  install `deploy/systemd/memrain-rotate-bearer.*` by hand (bootstrap does
  not), otherwise the token is static.
- `MEMRAIN_PUBLIC_WRITE` defaults to `0` — a fresh clone cannot accept
  mutating MCP traffic without an explicit opt-in.
- Every feature that calls a Claude model is off by default. One exception: a
  new AWS install starts with a $1.00 daily cap, the Ask chat and the reply
  judge switched on (with connected accounts and background tasks); an upgrade
  keeps its settings. With a cap set, each paid call is held at its
  maximum cost before it is sent; paid daemons, connectors and Ask refuse to call a model until `MEMRAIN_DAILY_BUDGET_USD` is set. The
  instance role can invoke only the Titan and Claude models the code uses, in
  the configured region (`terraform/iam.tf`).
- Admin-panel passkeys are bound to the `MEMRAIN_PUBLIC_URL` origin; every
  passkey POST checks `Origin`, and challenges are single-use and expire after
  5 minutes. A passkey added through a setup link or recovery code spends 24
  hours in a cooldown, a link or code can be reserved at most five times, and
  refused sign-ins (401) take a fixed minimum time. Sign-out-everywhere waits
  for in-flight passkey operations, so none of them outlives it.

## Connector credentials and notifications

Connectors are off until the operator sets a
connector key and `MEMRAIN_CONNECTORS_ENABLED=1`, connects an account from the
admin panel and switches its sync on. With the switch off no credential is
opened and nothing is synced or queued.

- **Token vault.** Refresh and access tokens, Fireflies API keys and
  bring-your-own OAuth client secrets are sealed with AES-256-GCM before they
  reach the database. Each sealed row records only the key's id. Routes and
  logs never return or print a credential; a token a provider echoes into
  synced text is redacted before the page is written.
- **The connector key** is described under [The secret-store key](#the-secret-store-key).
- **Least access.** Google is asked only for `openid email` plus
  `calendar.readonly` for a calendar source, `gmail.readonly` for a mailbox
  source and `drive.readonly` for a drive source. Google merges the scopes a
  user granted one client, so a connect also asks for the read-only scopes the
  brain's other Google accounts already hold, except `drive.readonly`, which
  only a Drive connect asks for; nothing beyond those three read scopes is
  ever requested, and the Drive adapter only sends GET requests. A grant other
  than the request, or than exactly the connected service's own scopes, is
  refused and revoked. OneDrive (`Files.Read.All`) and SharePoint
  (`Sites.Read.All`) are asked for only by their own Microsoft connect, never
  by an Outlook or Teams one; SharePoint reads only the sites the account
  lists, and a file download's redirect is followed once, to Microsoft storage
  hosts only, without the Graph access token. Connector text has credentials redacted
  before it is written, whatever `MEMRAIN_SECRET_SCAN_DISPOSITION` says.
  Fireflies keys carry the owner's full API access (Fireflies offers no scoped
  key); Memrain only sends read queries with one.
- **Outside text.** Everything a connector syncs is stored as untrusted
  outside text, passes the write gate and is read back inside a trust frame;
  nothing in it is acted on.
- **Hook endpoints.** `/hooks/telegram/…` and `/hooks/<integration>/<token>` (VoiceNotes and
  other webhooks) each check their own random secret; Memrain stores only its
  SHA-256 hash, and a wrong secret is a `404`.
- **Unsubscribe links.** `/email/unsubscribe/<token>` in a digest email needs no
  login. The token is signed, a `GET` changes nothing, and a `POST` can only
  stop the digest to that one address.
- **Admin routes** for connectors, notifications, autonomy and approvals sit
  behind the admin passkey session and its same-origin check on writes.
  Disconnect and delete everything need the account's name typed back, and
  delete everything also needs the hash of the preview it deletes.
- **Notification webhook.** `MEMRAIN_NOTIFY_WEBHOOK_URL` must be https to a
  host that is not loopback, private, link-local or `localhost`, with no
  credentials in the URL. Each POST resolves the host name once, refuses it
  when any address is one of those, and connects to the address it checked,
  so a name that changes its answer cannot redirect the POST (no DNS
  rebinding); redirects are not followed. Each POST is signed
  (HMAC-SHA256 over the timestamp and raw body, secret from
  `<prefix>/memrain-notify-webhook`) and carries only a pointer: kind, id,
  admin link and time.

## The secret-store key

Redacted originals and connector credentials are sealed with AES-256-GCM
under one key, the connector key (KEK): `MEMRAIN_CONNECTOR_KEK`,
`MEMRAIN_CONNECTOR_KEK_FILE`, the Secrets Manager secret
`<prefix>/memrain-connector-kek` and the Terraform resource `connector_kek`.

- It is 32 random bytes written as base64. Each sealed row records only the
  key's id, never the key. It is never stored in the database (`memrain config
  set` refuses it), a log, `/health` or an error message.
- Without a usable key no original is kept and the write goes ahead with the
  marker, and connectors stay closed; nothing is ever stored in the clear.
  `memrain connectors rotate-kek` replaces the key.
- On AWS, set `enable_connector_kek_secret = true` in `terraform.tfvars`;
  Terraform creates the secret empty, so the value never sits in Terraform
  state. Generate the key into a private file and put it in from that file:

  ```bash
  umask 077
  openssl rand -base64 32 > kek.b64
  aws secretsmanager put-secret-value --secret-id <prefix>/memrain-connector-kek \
    --secret-string file://kek.b64 --region <region>
  ```

  Back `kek.b64` up offline, delete it, then run
  `bash deploy/secrets/fetch-secrets.sh` and `bash deploy/deploy.sh`.
  `fetch-secrets.sh` writes it into `deploy/.secrets/memrain.env` (mode 0400).
  Never add it to the compose `environment:` block: an entry there, even an
  empty one, replaces the fetched value.
- Without AWS, point `MEMRAIN_CONNECTOR_KEK_FILE` at a file only its owner can
  read (mode 0400 or 0600). Set one of the two variables, never both.
- Losing the key loses the kept originals and the connector credentials, not
  the pages: every page keeps its markers, and each account can be connected
  again.

## Software bill of materials

Every GitHub release from v0.10.1 on carries two CycloneDX 1.7 JSON files,
built by `.github/workflows/sbom.yml` from the release tag:

- `memrain-vX.Y.Z-server.cdx.json`: the server's production Bun dependencies
  (`deploy/memrain/bun.lock`).
- `memrain-vX.Y.Z-admin.cdx.json`: the admin panel's runtime dependencies
  (`deploy/memrain/admin/bun.lock`), which are bundled into the panel.

Each lists the packages of a `bun install --frozen-lockfile --production`,
which is what the image installs, with versions, package URLs and declared
licences. To check a download:

```bash
gh release download vX.Y.Z --pattern 'memrain-vX.Y.Z-*'
sha256sum -c memrain-vX.Y.Z-server.cdx.json.sha256 memrain-vX.Y.Z-admin.cdx.json.sha256
```

The checksum only shows that the file arrived intact; it comes from the same
release. Not covered: build-only tooling (Vite, test and lint packages), the
container base image and its OS packages (the image is built on your host and
not published), and Terraform providers. Licence texts stay in `THIRD_PARTY_NOTICES.md`.

## If a secret reached the brain

Every write path redacts credential-shaped text before it is stored: vendor
key prefixes, Memrain's own tokens, JWTs, PEM private keys, passwords inside
URLs, HTTP Basic and Bearer credentials, and high-entropy `KEY=`/`TOKEN=`/
`PASSWORD=` assignments. The scanner also recognizes bounded, single-layer
Unicode escapes and selected zero-width inserts, percent-encoded URL
separators, and base64 credential assignments that decode to a complete
recognized vendor key. It does not normalize arbitrary prose or decode
arbitrary blobs recursively. Agent transcripts (`memrain transcripts ingest`) also get
rules no other write runs, because a header name or a label is a much
weaker signal than a credential's own shape: cookie values after a `Cookie:`
or `Set-Cookie:` header or a curl `-b`/`--cookie` argument (names, attributes
and values under 8 characters stay), a `.netrc` password (one line, or a
`password` line inside a multi-line `machine` stanza), a password label with
its value on the same line (`password: hunter2`), the password half of a
user/password pair (`login: alice / s3cret!`), a password flag (`--password
X`, openssl `-passin pass:X`), a password piped into `sudo -S`, a value alone
under a `Password` heading or named right after it (`X (the new password)`), a cell under a password column or after a
password key cell in a Markdown table, and a key, token or password label
that ends a line or a message with the value alone on the next one.
Placeholders, setting names such as `PASSWORD_FILE=`, code references and
common words after a label stay. No pattern set is complete, and text stored before a rule existed
keeps what it carried. If you find a live credential in the brain:

1. **Rotate the credential first.** Anything a connected agent could read is
   exposed, whatever happens to the stored copy.
2. **Find every stored copy**, on the host:

   ```bash
   memrain secrets audit            # dry run; add --json for the full list
   ```

   It rescans pages, page versions, chunks, and the facts, timeline events,
   synthesis rows and raw data, with the current rules and lists each hit by store,
   row, field, kind, fingerprint and line. It never prints the value. The
   fingerprint is the one in the `[REDACTED:<kind>:<fingerprint>]` marker.
   Jobs are also scanned, including JSON keys, but reported only as aggregate
   counts by status and secret kind: no payloads, job IDs or per-job
   fingerprints. `--kinds jobs` selects that audit alone. Under `--source`,
   jobs are explicitly skipped because payload metadata is not authoritative
   ownership.
   It does not read slugs, document titles and frontmatter, the query cache
   or the ingest log; check those by hand if the value could be there.
3. **Redact them:**

   ```bash
   memrain secrets audit --apply --yes
   ```

   To rescan stored agent transcripts with the transcript rules, run
   `memrain secrets audit --transcripts` (add `--slug-prefixes P/,Q/` for
   other agent-written prefixes; connector pages are skipped whatever the
   prefix). It reports counts by kind and the page slugs, nothing else. Its
   `--apply --yes` refuses without the secret-store key: every value it redacts
   is kept in the secret store in the same transaction that writes the new
   version, and a page is rewritten only when putting each original back over
   its marker gives the stored text exactly. Older versions of those pages
   keep what they held. The whole-brain audit keeps the originals of pages and
   their versions too when the connector key is loaded, but does not need it.

   A live page gets a new version written by `secrets-audit` and is mirrored
   into search again. Older versions are rewritten in place and stamped
   `scrubbed_at`, so their `hash_new` no longer matches their body. Every
   other supported row is rewritten in place, and only if it still holds the
   text that was scanned; a row that changed in between is reported, so run
   the audit again. Each rewrite leaves a `secret-audit-redacted` ingest-log row with
   kinds and fingerprints only.
   Jobs remain read-only even with `--apply --yes`: active and terminal
   payloads, keys, authority and status are never rewritten or pruned. Hits
   are reported as withheld, keep the audit unclean and return exit status 1.
   Deploying new scanner rules does not scrub stored data; run a fresh dry
   audit before choosing any corrective action.
4. **Re-embed what the audit rewrote.** A rewritten chunk keeps the embedding
   computed from its old text until it is embedded again (`memrain reindex`).
5. **Check the other copies.** Database backups and snapshots, the vault or
   repository the text came from (and its git history), and any export
   directory still hold the value.
6. `memrain doctor` reports `secret-exposure`: a warning while the brain has
   never been audited, the last audit used older scanner rules or is more
   than 30 days old, or its hits were never redacted.

Add a fingerprint to `MEMRAIN_SECRET_SCAN_ALLOW` only for a value you have
confirmed is not a credential.

### What a marker shows

`[REDACTED:<kind>:k:<16 hex>]`. The digits are an HMAC of the value under a
random key each brain makes for itself, so the same value gives the same
marker inside one brain, and a reader cannot test guesses against it. The key
is in the database (`secret_marker_key`) and no tool, page, `memrain export`
or log shows it. That protects against people who read pages, not against
someone who holds the whole database or a full copy of it: they hold the key
too.

Markers written before v0.52 had no `k:` and showed the first digits of the
value's plain SHA-256, which let a reader guess a weak password. The first
start of the new version rewrites them in the background, in pages, versions,
search copies, facts and every other table, and goes on at the next start if
it is stopped. Embeddings are kept and no page version is added. Files that
left the database keep the old form: exports, earlier backups and snapshots,
the audit files on disk. A weak password that stood behind an old marker in
text others could read should be changed. Reveal, restore and `page_edit`
accept a marker copied in the old form.

### Kept originals (the secret store)

When a page write (`page_put`, `page_append`, `page_edit`, the CLI) replaces
a credential with its marker, the value it removed is kept in the
`secret_store` table, sealed with AES-256-GCM under the secret-store key
(see above) and bound to its source and fingerprint. Without that key nothing
is kept and the write goes ahead. Transcript ingest keeps them too. Values
redacted before the store existed, and anything the whole-brain `memrain
secrets audit --apply` redacted before v0.52, were not kept and cannot be
recovered. Only a
page's body, title and compiled truth are kept: a value redacted in a version's
change reason, a timeline entry, a fact, a take, raw data or a link's context
is gone for good. No log, receipt, response or ingest-log row
carries a value; only `reveal` does.

On the host:

```bash
memrain secrets originals [--slug S]           # kinds, fingerprints and pages, never a value
memrain secrets reveal <slug> <fingerprint>    # the original behind a marker on that page
memrain secrets restore <slug> <fingerprint>   # preview putting a false positive back
memrain secrets restore <slug> <fingerprint> --apply --plan-hash <hash>
memrain secrets backup                         # encrypted export, see below
memrain secrets restore-backup <file>
```

The MCP tool `reveal_secret` runs only from the admin panel session. No MCP
client lists or calls it, the internal token included, so an agent steered by
text it read cannot pull a kept credential back out; every OAuth or personal
token and the public ingress are refused too. Every reveal and restore leaves a
`secret-revealed` / `secret-restored` ingest-log row (kind, fingerprint,
actor) and, with `MEMRAIN_AUDIT_DIR` set, a line in the 0600 audit file.

A restore acts only on the page the redaction wrote the marker to, and only
while that live page still holds it: a marker copied into another page binds
to nothing. It writes a new page version, and from then on the value is
allowed in that source, so later edits leave it in place. Purging a page
removes its places in the store and every original no other page holds.
A page rename takes its places with it. A backup opens only under the key it
was sealed with.

The database backup already carries the store. `memrain secrets backup`
also writes one encrypted export to `<config dir>/secret-store/backups/`
(on a Docker install, the persistent config mount): every entry as stored
plus where it occurs, sealed again under the secret-store key, so no slug,
fingerprint or kind is in clear. It restores only where the same key is
loaded, and only for originals whose page is live and still holds the
marker, so a restore never brings back what a purge removed. `memrain
doctor` reports `secret-store`: a warning when kept originals cannot be read
with the loaded key, when no page holds an entry any more, or when the store
changed since the last backup.

## Known accepted risks

These are documented choices, not bugs — report only if you've found a
way to break the assumed envelope.

- A maintainer who deploys with default settings exposes a read-only
  MCP server at `brain.<domain>/mcp`. The bearer token gates access; the
  optional daily rotation timer (`deploy/systemd/memrain-rotate-bearer.*`,
  installed by hand) bounds the blast radius of a leaked token. Without
  it the bearer is static until rotated manually.
- Public read tools redact note bodies by default
  (`MEMRAIN_PUBLIC_READ_BODIES=1` opts in); write tools are filtered from
  discovery and rejected from the public surface, and require
  `MEMRAIN_INTERNAL_TOKEN` even on the internal path.

# conversation-archive: edge cases, failure handling and verification

Companion to [SKILL.md](SKILL.md). Read it before a first import, before any
import of more than a few sessions, and when something leaked or went
missing.

Conventions: `conventions/ask-before-acting.md`,
`conventions/untrusted-content.md`, `conventions/test-before-bulk.md`.

## Who will read it

Old chats hold private thinking, other people's names and sometimes
credentials. Before any import:

1. `whoami` on the connection that will write. Note `write_source`,
   `read_sources` and `bound_slug_prefixes`.
2. Ask the user who else reads that source: team members, shared clients,
   groups. If anyone else does, or nobody can say, stop and get an explicit yes
   to that audience, or pick a personal source.
3. Keep the dry run, the import and every read-back on that one connection
   and that one source.

## Privacy scan before writing

The importer redacts credentials only. It does not remove phone numbers,
street addresses, ID numbers, account numbers or private emails. Before the
real run:

- scan the export on the user's machine for those, plus anything the importer
  might miss (signed URLs with `X-Amz-Signature=`, `token=` or `password=`
  query values, recovery codes, seed phrases);
- report counts by kind, never the values themselves;
- if the user wants them gone, redact a copy of the export and import the
  copy. Never print a found secret into the chat.

## What costs money

Ask before each of these (`conventions/ask-before-acting.md`):

- **Embedding.** The dry run reports bytes to embed; a large export is a
  real embedding bill with a paid provider. Say the size and ask.
- **Fact extraction.** `--facts --max-cost-usd <N>` on ingest, or
  `memrain extract-conversation-facts <file> --budget <usd>`. Only with a
  budget the user or operator named.
- **Chronicle backfill.** `chronicle_backfill` queues one paid extraction per
  conversation page. Run it with `{"dry_run": true}` first and show
  `pages_enqueued` with the per-page budget before the real call.

A provider that refuses a part ends that step: report it, naming the model,
and do not retry it reworded or on another model.

## Large exports: ramp in waves

For more than about 50 sessions:

1. Dry run the whole export and show the counts.
2. Import a first wave (`--since <ISO>` for a recent slice), then read three
   to five of the parts it wrote: roles, timestamps and turn order must be
   right.
3. Import the rest only after that check, in larger waves, running the gap
   diff between waves.

One provider, one route. Never write some sessions of a provider through the
importer and others as hand-made pages: the gap diff cannot see hand-made
pages and the next import duplicates them.

## Gap diff details

- List the source side by session id or date (export entries, files in the
  log directory).
- List the archive for the same window, looping `page_list` with its
  `cursor` until it reports no more rows:

```
page_list {"type": "conversation", "slug_prefix": "transcripts/codex/", "limit": 100}
page_list {"type": "conversation", "slug_prefix": "transcripts/codex/", "limit": 100, "cursor": "<next cursor>"}
```

- Compare by session id, not by count: a session that grew since the last
  import adds parts, so counts move while nothing is missing.

## Leak recovery

If a real credential is found on a written page:

1. Tell the user at once to rotate it. Rotation is the fix; editing the page
   is not.
2. Say plainly that editing or redacting the page does not scrub earlier
   page versions, backups or exports already taken.
3. The operator rescans with `memrain secrets audit --transcripts`.
4. Removing the page for good is the operator's call: deleting it soft-deletes
   it, and only the operator's purge removes it and its versions. Never purge
   without the user's explicit yes for that page.

## Remote connections

Over a remote connection only the brain's MCP tools and the client's own
tools exist.

- `memrain transcripts ingest`, `memrain transcripts status`,
  `memrain secrets audit` and `memrain extract-conversation-facts` need the
  brain's database. They run on the operator's side. Stop and hand the exact
  command to the operator instead of trying another route.
- What a remote user can do: push session logs with
  `memrain transcripts push` (a `write` token in a 0600 file), and read the
  archive with `search`, `page_list` and `page_get`.
- A ChatGPT or Claude.ai export cannot be pushed. Never paste its text into
  the chat or write it as pages to get around that.

## When it fails

- **Push refused with `permission_denied`:** the token has no write source or
  the session falls outside its prefixes. Grant question for the operator.
- **Dry run and real run counts differ:** stop and diff; another import may
  have run in between.
- **A wave writes parts with wrong roles or missing turns:** stop, report the
  slugs, and hand the parse problem to the operator. Do not fix parts by hand.
- **`budget_exhausted`:** report what finished; a larger cap is a new ask.

## Output additions

Add to the SKILL.md report:

- target source and who reads it (as confirmed);
- privacy scan: counts by kind, and whether a redacted copy was imported;
- paid steps run, each with its cap, or "none";
- waves run and the gap diff after the last one;
- leak handling, if any: credential kind (never the value), rotation asked,
  operator audit run.

## Anti-patterns

- Importing private chats into a shared source without an explicit yes.
- Treating the importer's credential redaction as a full privacy scan.
- Running embedding, fact extraction or chronicle backfill without asking.
- Mixing the importer and hand-made pages for one provider.
- Telling the user an edit removed a leaked credential.

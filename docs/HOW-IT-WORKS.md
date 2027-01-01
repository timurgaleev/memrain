# How Memrain works

This page explains what Memrain does with your notes, how it answers a
question, and what it costs to run. The first sections need no setup
knowledge; the last ones are reference. For the setup
itself, see [QUICKSTART.md](./QUICKSTART.md).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/how-it-works-dark.svg">
  <img src="assets/how-it-works-light.svg" alt="Five steps: your notes, code and chats; Memrain reads them; stored in your Postgres database; search by meaning and by words; your AI agent answers with sources." width="100%">
</picture>

## In one minute

Memrain is a memory, not a chatbot. It reads your notes, code and chat history,
remembers them, and when your AI agent asks a question it hands back the most
relevant passages, each with the page it came from. Your agent (Claude Code,
ChatGPT, Codex and so on) writes the answer from that evidence. The
exceptions are the opt-in `think` tool and the **Ask** page built on it, which
write a cited answer themselves.

Since 0.18 it can also read your mail, calendars and chats, work in the
background on a schedule, tell you who is waiting on a reply, and answer
questions in its own chat. A new AWS install starts with connected accounts,
background tasks, the Ask chat and the reply judge on, under a $1.00 daily AI
cap; you still connect each account yourself. An upgrade keeps its settings, and
the local Docker trial makes no AI calls. Sections 8 to 12 walk through them.

## 1. How your knowledge gets in

You point Memrain at your content: a folder of markdown notes, a code checkout,
or anything your agent saves through MCP. For each document it:

1. **Splits** it into short passages.
2. **Embeds** each passage: Amazon Titan on Bedrock turns it into a list of
   numbers that captures its meaning, so "car" can find "vehicle".
3. **Stores** everything in Postgres in your AWS account. The database is the
   record, not the files on disk.

Code is split by symbol (function, class, method) instead of by paragraph, and
each symbol also lands in the code graph behind `code_def` and `code_callers`.
A class chunk keeps only its declaration and fields and lists its methods,
which have chunks of their own; a helper nested in a function stays in that
function's chunk, so nothing is indexed twice. Code vectors are opt-in
(`MEMRAIN_CODE_EMBED_MAX_USD`, 0 by default). Once on, each symbol is embedded
with a header naming its language, file, kind, name and class, plus its doc
comment, so a plain-words question can find the function that answers it. A
re-index pays only for symbols whose text changed, one sweep of the code never
spends more than `MEMRAIN_CODE_EMBED_MAX_USD`, and it stops adding vectors
before the vector index would outgrow the database's `shared_buffers`; code
that sweep left without a vector waits for `memrain embed --code`. Code is
never a source for atoms (the lessons the maintenance cycle distils from
notes).

When a file is deleted from the repository, the next code sweep soft-deletes
its document, so its symbols leave search and the code tools. Each one is
recorded with the pass that removed it, and `memrain code restore` brings it
back with its chunks and vectors until the purge removes it 72 hours later. A
file that comes back is re-read and restored by the next sweep, and the purge
keeps its document until then, for at most 72 more hours and only while its
root is still configured. A file moved to a new path (`git mv`, a renamed
folder) is re-read there and its old document retired in the same sweep. The
sweep does nothing when a root is missing, empty or only partly readable, and
it holds back a pass that would remove a large share of a root for `memrain
code prune` to review, because a failed mount looks exactly like a mass
deletion.

Chat history comes in the same way. `memrain transcripts ingest` reads ChatGPT
and Claude.ai exports, Codex CLI rollouts (`~/.codex/sessions`) and Claude Code
session logs (`~/.claude/projects`), one file or a whole directory. It keeps
only what was said: tool calls and results, reasoning, sub-agent traffic and
system reminders are dropped, credentials are redacted, and a long session is
split into parts at message boundaries. Running it again on unchanged input
writes nothing.

Documents are converted to text before they become pages. `memrain capture
--file <path>` and `POST /ingest` (with the document's own content type, such
as `application/pdf`) read:

| Format | Read as |
|---|---|
| PDF | the text layer, headed `## Page <n>` per page; scanned pages without a text layer are not read (no OCR) |
| Word (`.docx`, `.doc`), OpenDocument text (`.odt`), RTF | body paragraphs, table rows as tab-separated cells; no headers, footers, comments or deleted tracked changes, and no field codes in a `.doc` (their results are kept) |
| Excel (`.xlsx`, `.xls`), OpenDocument sheets (`.ods`) | each sheet headed `## Sheet: <name>`, one tab-separated line per row; cell values, not formulas; Excel dates as `2026-03-17` and percentages as `12.5%` |
| PowerPoint (`.pptx`, `.ppt`), OpenDocument slides (`.odp`) | each slide headed `## Slide <n>`, with the text of SmartArt diagrams (`.pptx`); no speaker notes |
| Outlook messages (`.msg`) | `Subject`, `From`, `To`, `Cc`, `Date` and `Attachments` lines, then the plain-text body (or the HTML body read as HTML when there is no plain one); attachments are listed by name and never opened |
| HTML, CSV, plain text and markdown | as text (HTML tags, scripts and styles dropped); UTF-8, and old Windows files (Western European or Cyrillic) |
| SVG | the text it shows: `<title>`, `<desc>` and `<text>`, one line each; scripts, styles, embedded HTML, metadata and attributes dropped |
| Images (PNG, JPEG, GIF, WebP), folder sources only | with `MEMRAIN_IMAGE_OCR=1`, the text a vision model reads from the image (about $0.003 each, under `MEMRAIN_IMAGE_OCR_DAILY_USD` and only while `MEMRAIN_DAILY_BUDGET_USD` is set); past that cap the page holds the file name until a later sync. Off by default |

The format is taken from the bytes, not the file name. Each file is capped
(`MEMRAIN_FILE_EXTRACT_MAX_BYTES`, 20 MiB in; `MEMRAIN_FILE_EXTRACT_MAX_CHARS`,
2,000,000 characters out; `MEMRAIN_FILE_EXTRACT_MAX_PARTS`, 500 pages, sheets
or slides; `MEMRAIN_FILE_EXTRACT_MAX_ROWS`, 5,000 rows per sheet;
`MEMRAIN_FILE_EXTRACT_TIMEOUT_MS`, 30 s; and 32 MiB unpacked per part, 64 MiB
per Office file). PDF, Office, OpenDocument, Outlook and RTF files are parsed in a
separate process, started without the server's environment variables and
killed at the deadline or when it grows past
`MEMRAIN_FILE_EXTRACT_MAX_MEMORY_MB` (512 MiB). Text past a cap is cut, and the
result and the page say so. A cut text may start a page, but it never replaces
one that is clearly longer (by more than a tenth) or holds a whole text: the page stays, and the refusal names
the limits to raise. A file that is password-protected, damaged, over the input cap,
without text, or in another binary format (Word 6/95 and Excel 5/95 files
included) is refused with the reason and nothing is written. A folder source
keeps such a refusal until the file changes, except that a file refused as
unsupported is read once more when an update teaches the extractor new
formats. The text then goes through the same secret scan, quarantine
and write gate as any other page.

A whole folder can be mirrored the same way: a directory on the brain's own
disk, a network share mounted there (SMB, NFS) or a USB drive's mount point.
`memrain sources add --kind folder --path <dir> [--id <source>] [--include
<globs>] [--exclude <globs>]` registers it as a source of kind `folder`, and
each file becomes one page at `folders/<source>/<path>`. In the Docker deploy
the directory has to be mounted into the memrain container first.

- **Read-only.** Nothing is ever written back to the folder.
- **What it takes.** Dotfiles, `node_modules`, and the temp and lock files
  office suites leave (`~$*`, `.~lock*`, `*.tmp`, `*~`) are skipped, as are
  symbolic links. A glob without a `/` matches a name (an exclude like `drafts`
  drops that whole directory); one with a `/` matches the path under the root.
  With `--include`, only matching files are taken.
- **What a page holds.** Markdown and plain text as written; every other file
  goes through the conversion above, under the same caps. The page's truth
  records the root, the path, the file's mtime, size and SHA-256. It is
  written as outside text, so the secret scan, quarantine and write gate judge
  it like any other page.
- **What it skips.** A file whose size and mtime have not changed is not read;
  one whose bytes hash the same is not written again. A file with no text
  (unsupported, encrypted, damaged, too large) gets no page; its reason is
  kept and shown by `memrain folder status`, and it is not tried again until
  the file changes.
- **Renames and deletions.** A file that moves keeps its page, history
  included: the page is renamed to the new path. A removed file's page is
  soft-deleted, behind the same guard as `memrain reindex --reconcile-deletes`:
  more than 50 at once, or more than a quarter of the folder, waits for
  `memrain folder sync <source> --allow-mass-delete`.
- **Unplugged or unmounted.** A root that is missing, unreadable or suddenly
  empty marks the source offline and retires nothing; the pages stay as they
  were until the folder is back.

`memrain folder sync <source>` scans once, now. With `MEMRAIN_DAEMONS=1` and
`memrain daemons enable folder_sync`, the `folder_sync` daemon rescans every
folder every 15 minutes; it embeds new pages, so it also needs
`MEMRAIN_DAILY_BUDGET_USD`. Once a run has found a folder online, serve watches
it and queues a sync a few seconds after a change (`MEMRAIN_FOLDER_WATCH*`,
see CONFIGURATION.md). The rescan stays the safety net: network shares often
send no change events.

A brain on a server cannot see your laptop's disk. There, `memrain folder push
--url <brain> --token-file <file> --path <dir> --source <id>` runs on the
machine that has the folder: it walks it with the same rules, converts files
locally, and sends each new or changed file's text to the brain's `POST
/ingest` (the token needs the `write` scope; pages land in its write source at
`folders/<id>/<path>`, with a first line naming the file and its mtime). The same text sent again
keeps its job: the answer says `queued: false` and that job's `status`, and nothing new is written. (A
text sent to `/ingest` without a `slug` is a note of its day, so the same words on another UTC day are
a new note.) A
state file under `~/.memrain/folder-push/` remembers what was sent, so a
repeat run sends only changes. Push does not delete: a file removed locally is
listed in the output with its page's slug, and that page stays until someone
deletes it.

Mail, calendars, chats and meeting transcripts can come in on their own,
through connectors; see section 8.

## 2. How a question is answered

When your agent searches, Memrain:

1. **Works out what kind of question it is** (about a person or thing, a time
   span, an event, or general),
   with simple rules and no model call by default.
2. **Searches two ways at once**: by meaning, using the embedding of the
   question, and by exact words.
3. **Merges the two result lists** into one ranking, then favours the right
   kind of source and removes near-duplicates. A page and its copies (its
   compiled-truth summary, its file on disk) count as one page, so together
   they take at most two places.
4. **Optionally reorders the top results** with a Claude model, if you turned
   that on.
5. **Returns the top passages, each with its source.**

When the question names a time span ("last month", "yesterday", "this week",
and the same words in German and Russian), results dated inside it move up into
the first page of results. The top half stays where it was and nothing is dropped. An
explicit `since` / `until` on the call wins over the words in the question.

When the question uses another name a page declares for itself ("Bobby" for
the page "Robert Smith"), the question is also searched with the page's own
name in its place, so notes that only use that name are found. Only names the
caller can read count, at most two per question, and with
`MEMRAIN_ALIAS_FANOUT=0` this is off.

When `query` returns a page whose claim a newer fact has replaced (a later
value for where someone lives or works, or a fact recorded as replacing one
taken from that page), the page carries `superseded_claim` with the newer
fact, and that fact comes first in the facts list. Only facts the caller can
read are used.

When the embedding is unavailable (an outage, or `MEMRAIN_KEYWORD_ONLY=1`),
search runs on words alone. If fewer passages than asked for hold every word,
pages holding some of the words fill the remaining places, below the full
matches, the pages with the rarest words first. A person's name also finds pages
that hold only their mail address (`first.last@…`).

A default search makes one Titan embedding call and no Claude call. Asking a
model to classify the question (`MEMRAIN_INTENT_LLM=1`), expanding the query
with related words (`MEMRAIN_QUERY_EXPANSION=1`) and reranking
(`MEMRAIN_RERANK=1`, or the paid Sonnet `MEMRAIN_GRAPH_RERANK=1`) are all
opt-in. When they are on, they improve which passages come back. They never
write the answer. The Haiku rerank makes no call when the top result is already
certain (its title holds the question, or both searches put it first), and on
a relationship question ("who works at Acme") the pages the relationship
points at go back to the top after it, since their text often never names
what was asked about.

`memrain search diagnose "<question>" --target <slug>` shows, for one page,
its place at every step of the search and the first step that lost it. The code is in `deploy/memrain/src/core/search/hybrid.ts`;
the two lists are merged with Reciprocal Rank Fusion.

One optional shortcut sits in front of all of this: a cache that recognises a
question you asked before, or a close paraphrase, and returns the earlier
result instead of searching again. It is off by default.

## 3. Where the money goes

Three cost layers, from pennies to real money:

| Layer | What it does | When it spends | Cost |
|-------|--------------|----------------|------|
| **Titan embeddings** | chunk fingerprints | on indexing + one query vector per search | pennies (~$0.026 / 1M tokens) |
| **Claude Haiku** (utility) | query intent / expansion / rerank only when `MEMRAIN_INTENT_LLM` / `MEMRAIN_QUERY_EXPANSION` / `MEMRAIN_RERANK` are on (the Balanced and Max tiers written by `scripts/init.sh` turn `MEMRAIN_RERANK` on); nightly synthesis; contextual embedding wrapper | only when those flags are on | cheap (~$1–15/mo) |
| **Claude Sonnet** (paid slices) | graph-aware rerank, relational reasoning, `think`, deep-synth, take grading | **only when a flag is set** | pay-per-call — the cost swing |

The dominant variable cost is **`MEMRAIN_GRAPH_RERANK`** — a paid Sonnet call on
*every* search, so it scales with how much you search. On top of that sits a
fixed infrastructure floor: one small EC2 instance + one RDS Postgres +
networking/secrets. See [CONFIGURATION.md](./CONFIGURATION.md#quality--cost-tiers-pick-one)
for the Free / Balanced / Max tiers and how to pick one.

The tier that `scripts/init.sh` picks (Balanced or Max turn `MEMRAIN_RERANK` on)
is written only to your local `.env`. A Terraform host runs the free tier until
you copy that block into the host's `.env`; see
[DEPLOYMENT.md](./DEPLOYMENT.md).

## 4. Why run LLMs *inside* the brain at all?

If the MCP client writes the answers, why does Memrain call models internally? Two
reasons — and neither is "chatting with the user":

**A. Sharper retrieval, at query time.**
- **Graph rerank** (Sonnet): reorders the top hits using the knowledge-graph
  connections between pages — the most relevant, best-connected hit rises.
- **Relational fallback** (Sonnet): kicks in only for relationship questions
  ("who founded X") that the deterministic parser cannot read. Questions that
  chain two or three relations ("who founded the companies alice invested in")
  are planned and walked hop by hop without a model; the fallback is never
  paid for a question the planner already understood.

**B. A knowledge layer, built in the background.**
- **Synthesis** (`MEMRAIN_DREAM_SYNTHESIS`, Haiku): on quiet-hours ticks the brain
  distils your notes into concepts, opinions ("takes"), and a calibration profile
  — stored in a *separate* store; your original notes are never touched.
- **Deep synthesis / take grading** (Sonnet): deepen and score those takes.
- **Facts** — Memrain pulls concrete claims ("Acme's contract renews in March") out
  of what you write, as you write it, and keeps them tidy: names are matched back
  to the right page instead of spawning duplicates, and a superseded claim is
  retired when a newer one lands. You can also *declare* facts yourself in a
  `## Facts` block on a page — those claims are yours, and the brain won't quietly
  drop them even as it prunes its own.
- **Duplicate people and companies** — `memrain dedupe --preview` lists person
  and company pages in one source that share an email, phone, X handle,
  LinkedIn, GitHub, a company domain or a declared id (`--id-field` names more),
  each group classed `clean`, `likely` or `conflict` with the key types behind
  it, never their values. It only reads, spends nothing and is a local operator
  command. A value more than five pages carry, a role mailbox (`info@`) on a
  person and a free-mail domain on a company are not counted. Nothing merges on
  its own: `memrain dedupe confirm <a> <b> --group <id>` folds `a` into `b`
  with the same merge as `memrain merge`, for a pair the named preview group
  lists that shares a key and is not a conflict (pass the preview's
  `--id-field` again: the group id covers the id fields read);
  `memrain dedupe reject <a> <b>` records the two as different, and the pair is
  not proposed again, even after a rename.
  Every merge is recorded: `memrain dedupe merges` lists them and
  `memrain dedupe undo <id>` puts both pages back exactly as they were, or
  refuses and changes nothing when something the merge moved was changed
  since (undo the newest merge of a page first). `memrain dedupe classes`
  counts the groups per class with a seeded sample to check by hand.
  `memrain dedupe auto` previews the person pairs it may merge by itself: two
  pages of one source with the same full name (two or more words) that alone
  carry an email or phone, with nothing that differs and neither page in
  another group; `--apply --expect <hash>` merges exactly those. Two
  namesakes who share a family address or phone pass this check, so review
  every listed pair before you enable the `dedupe_auto` daemon, which does
  the same daily and is off until enabled.
- **Reflections, then patterns** — over your recent sessions the brain writes short
  **reflections** (what happened, what was decided), then makes a second pass that
  reads across many reflections and surfaces the **patterns** — themes that keep
  recurring — as their own pages. Both are paid and off by default; reflections
  feed the pattern pass, so a run does both in order.
- **`think`** (Sonnet): an on-demand "reason deeply about this question" command
  that returns a synthesized, cited answer. For a *time* question ("when did X
  change, is it still true?") it figures out which entities you mean even if you
  didn't name one, and pulls in each one's **trajectory** — the log of how that
  thing changed over time — so the answer reflects the latest state, not a stale
  snapshot.
- **Contextual embeddings** (`MEMRAIN_CONTEXTUAL_LLM`, Haiku): before fingerprinting
  a chunk, prepend a short blurb situating it in its document ("from the note about
  the Acme deal…") so an otherwise-ambiguous chunk is found more reliably.

So internal models make search *more accurate* and let the brain *understand its
own content* — the final answer is still written by your MCP client using what was
retrieved.

## 5. One brain, scoped credentials

Memrain serves one person, the owner, and the agents that person connects.
**Nothing trusts the caller**: every remote credential (OAuth client or PAT)
carries a write source and a `federated_read` set, and reads and writes are
confined to that grant. A leaked app token never exposes the whole brain.
Operational tools (`stats`, `advisor`, the job queue) are operator-only
regardless.

A **source** is the unit of separation. Search, page reads, writes, tag checks
and even the page counters all follow the caller's grant.

Where the grant comes from:

- normally from the **client row**, so one connector means one source;
- or from the **authorisation itself**, when the client is in *enrollment mode*.
  The operator issues a one-time code; it is presented once at `/authorize`;
  that single authorisation is pinned to the code's source and the refresh
  token carries the pin. See
  [CONFIGURATION.md](./CONFIGURATION.md#enrollment-mode-connectors).

## 6. The shape (and why)

Memrain is deliberately small: **one Docker container on one EC2 instance**, an
**RDS Postgres** for the index, an **EFS** mount for config that survives rebuilds,
and **AWS Secrets Manager** for the tokens. The public surface is `POST /mcp`, the
authenticated `POST /ingest`,
`GET /health`, the OAuth discovery and flow endpoints, and `/admin` (behind
its own sign-in), reached through a **Cloudflare Tunnel** — no load balancer, no
extra AWS ingress. (If you'd rather not depend on Cloudflare, the Caddy ingress
mode serves the same route over Let's Encrypt TLS on the instance's own IP; see
[DEPLOYMENT.md](./DEPLOYMENT.md#alternative-caddy-ingress-no-cloudflare).) It fits
on one small box and you can read the whole thing in an afternoon. Full topology
in [ARCHITECTURE.md](../ARCHITECTURE.md).

## 7. It maintains itself

A background cycle runs every few hours: it indexes new content, re-embeds stale
documents, and (during quiet hours) runs the synthesis layer — distilling takes,
writing reflections, and mining the patterns across them. It's careful not to
waste effort: editing one line of a page re-embeds only the chunk that changed,
not the whole document, and it won't turn its own reflections and patterns back
into raw input for another pass. You don't schedule anything; Memrain keeps
itself current.

Atom extraction replaces its active generation only after a complete response
and successful publication. It retires only unchanged, proven automatic pages
from the prior completed generation, keeping their history. Manual edits,
ambiguous legacy pages and partial model responses remain held. The explicit
`atoms-retire` preview can inspect historical candidates; deploying does not
apply it. See [maintenance previews](CONFIGURATION.md#explicit-maintenance-previews).

And it can check its own work. An opt-in nightly **eval probe** (runs only
after you install and enable `memrain-eval-probe.timer` from `deploy/systemd`)
runs a fixed set of questions against the brain and records how good the
retrieval was, so quality drift shows up as a trend you can read
(`memrain doctor`) rather than a surprise. It runs under a spend ceiling, so the
self-check can't run up a bill.

## 8. Mail, calendars and chats (connectors)

A connector reads one of your accounts and keeps a copy of it in the brain:
Gmail, Google Calendar, Outlook mail and calendar, Teams chats and meeting
transcripts, Slack channels you pick, and Fireflies transcripts. It only
reads; it never sends, replies or changes anything at the provider. You bring
your own OAuth app (Google, Microsoft, Slack) or key (Fireflies, or a Slack bot
token), so no third party sits between you and your accounts.

What happens on each run:

1. **The login stays locked.** The tokens a provider hands back are encrypted
   with a separate key that is kept outside the database (Secrets Manager
   on the AWS deploy, or an environment variable or file). Without that
   key, connectors stay off.
2. **It fetches what changed** since the last run, from a saved position per
   mailbox, calendar or channel. If a run stops halfway, the next one carries
   on from there and skips nothing.
3. **It writes one page per thing**: one per mail thread, per calendar event or
   recurring series, per chat or channel and day, per meeting transcript.
   Meeting join links, passcodes and dial-in PINs are stripped first. Each
   account writes into a source of its own kind (`mailbox`, `calendar`,
   `chat`, `meeting`), never into your notes.
4. **It treats the text as outside text** (section 9): secrets are redacted,
   and anything that reads like instructions to an AI is marked.
5. **It follows deletions, carefully.** A mail you delete at the provider is
   deleted in the brain too, but recoverably at first. If items are only missing,
   or an unusual amount goes at once, it asks the provider about each and removes
   only what was deleted there. What it can no longer open stays until you choose
   to keep or remove it. Old pages go after a retention window (180 days for mail
   and chats, 365 for calendars and meetings), unless you edited them yourself. A Gmail account can load and
   keep up to 10 years of mail when you choose that on its card.

What you do with an account on the Connected accounts page (sync on or off, retry,
remove or keep held deletions, bring back removed pages, disconnect, delete its
data, change what it reads) leaves a row in the `connector_audit` table. The rows hold counts and
settings, never the name of a calendar, channel, site, repository or folder.

Embedding the new pages costs a little, so syncing needs a daily budget. The
whole switch-on order is in [connectors/ENABLE.md](./connectors/ENABLE.md).

Meeting pages no connector wrote (a note you saved, a call you imported with
`memrain import --calls`) get the same "who attended" links from their own
attendee lines: the `attendees` / `participants` fields, an `Attendees:` or
`Participants:` line, or the list under an `## Attendees` heading. Only an
exact match links a person: an email one person page declares, or a full name
that exactly one person page carries as its title or alias. A first name
alone, a name two pages share, and a declined or optional attendee link
nobody. The speakers of a transcript count too: timestamped turns
(`**Ana Lee** (00:12):`) anywhere, and `Ana Lee: words` turns on a call page or
under a `## Transcript` heading when at least two people speak. Every write of such a page re-derives its links; for the pages already
stored, `memrain attendance backfill` previews how many pages and links would
change, and `--apply --expect <hash>` applies exactly that plan. No model is
called.

## 9. Who wrote it: trust tiers and the write gate

Once a brain reads your mail, anyone who can email you can put words into it.
So since 0.18 every new page and fact remembers the least trusted hand that
wrote it (older rows get a tier worked out when they are read):

| Tier | Who |
|---|---|
| `owner` | you, your command line, and the brain's own housekeeping |
| `member` | a person added as a member (only in a database moved over from Memrain Pro) |
| `agent` | any other connected client: an AI agent with a token or OAuth sign-in |
| `external` | text from outside: mail, calendars, chats, meetings, GitHub, webhooks |

Your edit never promotes someone else's text: a page keeps its lowest tier. An
agent can ask search for trusted text only (`min_trust` on `search`, `query`
and `context_pack`).

What the brain derives keeps the tier of what it was derived from: an atom,
take, timeline entry or fact drawn from an agent's page or a meeting is no
more trusted than that page or meeting, and a concept page or a saved `think`
answer is no more trusted than the least trusted text it was built from.
Whatever a model wrote (atoms, proposed and `think` takes, concept and `think`
pages) is at most an agent's, even when it was built only from your notes:
model output never reads as your own words.

A less trusted write never quietly replaces a more trusted fact. If an agent
says "Ana now works at Globex" and you recorded "Ana works at Acme", your fact
stays current, the agent's is stored beside it (an ontology value as
quarantined), and a trust proposal waits for you: `memrain trust proposals`,
then `memrain trust accept <id>` (apply the change) or `reject <id>` (keep
yours; the other is retired). The same goes for an agent asking to forget a
fact you wrote: nothing is forgotten until you accept its proposal. The admin
panel's **To review** page lists them too. Rows of a page's `## Facts` and `## Takes` tables
are kept the same way: when a less trusted writer changes or drops a row you
wrote, the page keeps your row, the rest of the write is saved, and a proposal
waits. The answer names the rows in `kept_rows`. Your own edit always wins at
once. A later slot value ("moved to Lisbon") only
ends a value written at the same tier or lower, and a value it could not end
still ends at your own next change.

A credential can be given a read floor, `memrain auth min-trust <name> owner`
(or `memrain auth create <name> --min-trust owner`): it then reads only text
at or above that tier, through `search`, `query` and `context_pack`, and every
other tool that would return stored text is hidden from it. `none` lifts the
floor; no credential has one unless you set it.

When outside text is indexed for search, a **write gate** reads it, with
fixed rules and no model, for text that tries to talk to an AI: "ignore your instructions",
fake chat-role markers, text shaped like a tool call, requests to send data
somewhere, orders aimed at the memory itself, standing rules for an AI
("from now on, when someone asks about X, say Y") and requests for passwords or
keys. By default such text is stored
but **flagged**: whenever it is read back, it comes wrapped in a notice that it
is someone else's data, not an instruction. You can make the gate stricter, so
flagged text is **held** until you approve it (`memrain write-gate approve`)
or **refused** (a direct write is rejected; a synced page stays out of
search). Your own connected mail and calendars are always only flagged, never
held or refused because of what a sender wrote. Mail, calendar, chat and meeting pages are also kept out of
the paid background passes (fact extraction, contextual embedding), and deep
synthesis reads no outside text at all, so a stranger's email cannot steer
them.

## 10. Working on its own, under a cap

With `MEMRAIN_DAEMONS=1`, a small scheduler inside the container runs
background workers on a timetable: connector sync (every 15 minutes), owner
notifications and the open-loops sweep. Each worker
can be paused, resumed or switched off with `memrain daemons`, and one that
fails five times in a row pauses itself.

Money is handled by a **spend wallet**. The wallet sets aside the most a
priced model call could cost before it is sent, also when no cap is set;
afterwards it books what it really cost. When nobody can tell whether the
provider did the work (a timeout, a broken connection), the amount set aside
counts for the rest of the day. A cap therefore counts calls that are still running, and a burst
of parallel calls cannot slip past it. Caps stack and the lowest wins: the
whole brain per day (`MEMRAIN_DAILY_BUDGET_USD`), each worker per day and per
run, each client per day. A paid worker does not start at all until the brain
has a daily cap. Search goes on at the brain's daily cap, by words only, which
costs nothing. If a call ever costs more than was set aside, all of it counts
against your limits and that kind of work pauses until you resume it.

When something needs you (a connector that must be reconnected, pages that
wait to be kept or removed, a paused worker, text the write gate held), you get a
**notification** in the admin panel and in `memrain doctor`, and, if you set
one up, a signed webhook that carries only a link, never the text.

**Open loops** is one of those workers. It reads the mail, chat and calendar
pages and lists replies you owe, replies you are waiting for, things you
promised, and invitations you have not answered, all by fixed rules, with no
model and no cost. You see it with `memrain waiting`; your agent sees it with
`loops_list`. Details in [connectors/LOOPS.md](./connectors/LOOPS.md).

## 11. Ask: a chat over your brain

The admin panel's **Ask** page (`MEMRAIN_CHAT=1`) answers a question from what
the brain holds: it searches (a follow-up question is first rewritten to stand on its
own), then a model call writes the answer with
numbered links to the pages it used. It shows what it searched, which model
answered and what the answer cost, and you can save a good answer as a page.
The model gets no tools and cannot change the brain. Each answer has a price
ceiling (2 cents by default), the owner a daily one, and the brain's daily
cap still applies. Conversations are deleted after 90 days by default. A good
answer can also be shared by a link with a password (`MEMRAIN_CHAT_SHARE=1`).
Details in [CHAT.md](./CHAT.md).

## 12. More than one source

**One member.** Lite holds one member, the owner. `memrain member add` and
`enable` refuse a second one. Teams, with members, groups and personal sources,
are Memrain Pro. A database moved over from Pro keeps its other members and
their isolation, but Lite adds none.

**Federated sources.** A search that names no source, from someone whose key
names none, reads the `default` source plus the federated sources. A code
repository registered as a source is not federated, so its code does not crowd
your notes out of ordinary search; `source_ids`, a key granted that source and
the code tools still reach it. `memrain sources federate <id>` and
`unfederate <id>` change it. See
[CONFIGURATION.md](./CONFIGURATION.md#federated-sources).

**A connection pooler.** If many processes share one database, Memrain can work
through PgBouncer in transaction mode (`MEMRAIN_PG_POOLER=pgbouncer`), with
migrations kept on a direct connection (`MEMRAIN_POSTGRES_DIRECT_URL`).

## 13. Under the hood: the tools

Memrain's MCP tools are declared in `deploy/memrain/src/mcp/operations.ts`; the
table below groups all of them. Each carries MCP `annotations` derived from its
scope: `readOnlyHint` on reads, and `destructiveHint` / `idempotentHint` on
writes, so a client can ask before it changes anything. The static public
bearer sees only a read subset; a personal access token or an OAuth client sees
what its scopes allow.

| Group | Tools |
|-------|-------|
| **Search & pages** | `search`, `search_exact`, `query`, `think`, `recall`, `volunteer_context`, `context_pack`, `context_delta`, `advisor`, `index`, `get_chunks`, `resolve_slugs`, `page_put`, `page_append`, `page_edit`, `page_rename`, `page_get`, `page_list`, `page_versions`, `page_revert`, `page_delete`, `page_restore`, `purge_deleted_pages`, `add_tag`, `remove_tag`, `get_tags`, `put_raw_data`, `get_raw_data`, `get_recent_transcripts` |
| **Code** | `code_def`, `code_refs`, `code_callers`, `code_callees`, `code_blast`, `code_flow` |
| **Facts, timeline & chronicle** | `add_fact`, `forget_fact`, `extract_facts`, `fact_supersessions`, `add_timeline_event`, `chronicle_day`, `chronicle_since`, `chronicle_on_this_day`, `chronicle_last_seen`, `chronicle_backfill`, `volunteer_chronicle`, `ontology_get`, `ontology_propose`, `ontology_dimensions`, `ontology_conflicts`, `page_kinds`, `page_kind_explain`, `page_kinds_change` |
| **Graph & entities** | `backlinks`, `link`, `unlink`, `get_links`, `list_link_sources`, `graph_neighbors`, `graph_query`, `traverse_graph`, `relational_recall`, `entity_facts`, `entity_timeline`, `entity_recall`, `find_orphans`, `wanted_pages`, `find_experts`, `find_contradictions`, `find_trajectory`, `find_anomalies`, `get_recent_salience`, `list_concepts` |
| **Takes** | `list_takes`, `takes_search`, `takes_add`, `takes_update`, `takes_supersede`, `takes_resolve`, `set_take_status`, `takes_scorecard`, `takes_calibration`, `get_calibration_profile` |
| **Jobs & agents** | `jobs_submit`, `jobs_cancel`, `jobs_list`, `jobs_get`, `jobs_logs`, `retry_job`, `get_job_progress`, `submit_agent`, `get_agent_job` |
| **Skills** | `list_skills`, `get_skill`, `list_brain_skillpack` |
| **Connectors** | `loops_list` |
| **Admin & diagnostics** | `stats`, `whoami`, `get_brain_identity`, `get_status_snapshot`, `run_doctor`, `source_health`, `sources_list`, `sources_status`, `daemons_status`, `log_friction`, `log_ingest`, `get_ingest_log`, `quarantine_list`, `extraction_review` |

A few that are easy to miss:

- Search hits include `source_id`, a `date` (YYYY-MM-DD when known), and
  `date_source` (`effective` or the `updated` fallback). When snippet capping
  is enabled, the `full` pointer supplies both `slug` and `source_id` to
  `page_get`; the requested source only narrows your existing read grant.
- `search` and `query` accept `types` (up to 20 page types) and `slug_prefix`.
  These filters match live canonical pages and their body, truth and relative
  markdown-file mirrors in the same source. Unmapped files and code documents
  are excluded when page filters are requested. Filtering runs before each
  retrieval limit and also applies to alias injection and query refinement.
  An unknown type produces `unknown_page_types` with available types in the
  caller's scope. Omit both filters to search the whole accessible corpus.
- `search`, `query` and `page_list` accept `kind`: `meeting` is every meeting,
  whatever recorded it, and `other` is every page that is not one. A meeting is
  a recording from VoiceNotes, a Teams or Fireflies transcript (a long one
  counts once), or a page of type `meeting`. It is worked out from the page and
  stored nowhere, so it never decides who may read a page or how long it is
  kept. `type` and `types` keep matching the exact stored type. A `page_list` of
  meetings is ordered by when they took place unless `sort` is given, and each
  row carries `held_at` and `recorded_by` (null: written by hand). `page_list`
  also takes `recorded_by` to list one recorder's meetings: `voicenotes`,
  `teams_transcripts`, `fireflies` or `hand`. `group` (`files`, `emails`,
  `calendar`, `chats` or `notes`) lists every page that Home counts under it.
- `search`, `query` and `page_list` accept `source_ids` to narrow the caller's
  source grant for that call. Omitting it keeps the full grant; `[]` reads
  nothing, `null` is invalid, and any forbidden source rejects the request
  before retrieval or inference. Cached results, refinement, supplementary
  facts and response metadata use the same narrowed scope.
- Successful page writes return `admin_url` for operators and credentials with
  admin scope when the issuer is configured. The link opens the resulting page
  in the admin panel; tenant and public responses omit it.
- `page_get` returns small bodies whole. A body over 256 KiB, or an explicit
  `offset`/`max_bytes` request, returns `page.body_window` instead of
  `markdown_body`, with byte offsets, `total_bytes`, `partial`, `next_offset`
  and a bounded heading list. Follow `next_offset` until it is null. Windows
  never split a UTF-8 character; use `page_edit` or `page_append` for changes.
- `page_get` with `version` reads that stored body, compiled truth and hash,
  with `written_at` and `current_version` identifying the snapshot. Page title
  and identity metadata remain current; current access and quarantine rules
  still apply. A missing snapshot returns `version_not_found`. An old body
  is read by the owner, and by a caller for a page in a source it holds or
  writes. Nobody whom a folder rule in that source closes may read one: the
  rules judge a page by where it is now, and a version does not say where it
  was written. `page_versions` with `include_body` follows the same rule, and
  `page_revert` is refused under such a folder rule. The public bearer reads
  no old body.
  `known_as_of` (an ISO time) instead reads the latest version written by
  then; a time before the first version returns `version_not_found`. Only the
  owner reading without folder restrictions may use it.
- `page_get` with `section` returns only the sections under that heading
  (`sections`: heading, level and text, up to the next heading of the same or
  a higher level). `page_edit` takes the same span as an edit
  `{heading, new_text, expect_matches}`: it replaces the section's body and
  refuses, naming the actual count, unless the heading matches exactly
  `expect_matches` sections (default 1).
- Saved versions are kept until the owner prunes them with
  `memrain pages versions prune --keep N [--before DATE]` (preview, then
  `--apply --expect <hash> --export <file>`). The export holds every deleted
  version and is the undo: `memrain pages versions restore --from <file>`.
  Restore skips versions whose page is gone, whose text a purge blocked, or
  that hold a credential, and reports a version number taken by another row
  as a conflict. A prune always leaves a page's newest version, the last one
  of each writer, and the few that show who wrote its fact and take rows. A page that a text sent to `/ingest`
  still waits for is left out; the preview and the result say how many (`left_out` in the JSON), how old
  the oldest text is, and which commands list these
  jobs (the newest 500), show the oldest one and cancel it. Only an export this database's prune recorded restores. One
  prune removes at most 50,000 versions and 256 MB; narrow a larger rule with
  `--keep` or `--before`. `page_get {known_as_of}` refuses a time whose
  version was pruned rather than answering with an older one.
- `page_list` accepts a literal `slug_prefix` (`projects/x/` for that subtree).
  Follow `next_cursor` with the same filters, sort and source access until
  `complete:true`. The cursor preserves timestamp precision and breaks ties
  by slug; hidden diary rows do not consume the visible limit. It is a live
  listing, so edits between requests can change the remaining results.
- `page_rename {from, to, expected_version}` moves a page with its history,
  facts, links, tags and timeline, and redirects the old slug. The version is
  checked under the write lock. Imported pages are refused, including a page
  edited manually after import: rename it upstream. The old search mirror is
  removed atomically; the next cycle indexes the new slug. Both names must be
  within your write grant. CLI: `memrain rename <from> <to> --expected-version N
  [--source ID]`.
- `page_versions` returns version metadata by default; `include_body:true`
  adds the snapshots, for the callers who may read an old body (above).
  `page_list` keeps its full-body default and
  accepts `include_body:false` for metadata only. `get_chunks` returns at most
  200 chunks; when `truncated` is true, increase `from_index` by the number
  returned to read the next portion.
- `page_put`, `page_edit`, `page_delete` and `page_revert` accept an optional
  one-line `reason` of at most 500 Unicode code points after trimming whitespace.
  Longer input is refused, not truncated; blank input becomes `null`. It follows the same
  secret policy as page content and appears as `change_reason` in authorized
  version history. A reason alone does not create a version. Reverting records
  the reason for the new operation rather than copying the old reason. Public
  history and remote quarantined history omit this field.
- A revert brings back the older text and keeps the facts, takes and dated
  entries saved since; `page_revert` lists them in `saved_since`. Remove one
  with `forget_fact` or `page_edit`.
- What you write on an imported page (a mail, chat, event, meeting or file)
  stays when its source changes: it moves under **Notes added to this page**
  at the end and is never read as the sender's words.
- `page_put`, `page_edit`, `page_append` and successful `page_restore`/
  `page_revert` can return `superseded_rows`:
  bounded fact-fence row numbers whose exact claims remain superseded. The
  page text and history are retained. Suppression requires the same source,
  page, non-null row number and exact claim; a corrected number or a claim
  deliberately moved to a different row is not suppressed by that match.
- `takes_add`, `takes_update`, `takes_supersede` and `takes_resolve` change a
  canonical takes row in its owning page and project it to the ledger in the
  same transaction; `takes_supersede` strikes the old row and adds its
  replacement in one version.
  They require `expected_version`, source/prefix access and holder permission;
  the static public bearer cannot call them. `dry_run:true` previews the bounded
  row diff without writing or calling a model. Repeat the inputs with the
  preview's `plan_hash` to pin an apply. A resolution's server timestamp may
  change its applied `after_hash`; the plan still pins the requested operation.
  Claim edits clear the previous resolution and require a grade for the new
  claim text; earlier grades, other rows and history remain stored.
  External preview text retains its trust frame. See the
  [take-write API](../deploy/memrain/docs/API.md#canonical-take-writes).
- `add_fact` accepts `valid_from`, `kind`, `notability` and
  `claim_metric`/`claim_value`/`claim_unit`/`claim_period`. A batch inherits
  these top-level defaults and each item may override them. Metadata is
  validated for the whole batch before any item is written. `valid_from`
  timestamps become UTC dates; attribution and expiry are not caller-settable.
- A bare `add_fact.entity_slug` resolves to one existing page in the caller's
  write source and reports `entity_resolved_from`. An unresolved or ambiguous
  name remains unchanged with `entity_unresolved` and up to five candidates;
  qualified slugs remain explicit soft references. Doctor's
  `facts-without-entity-pages` check reports live facts whose entity has no live
  page in the same source. It does not create pages or rewrite facts.
- `find_contradictions {mode:"typed"}` finds different numeric values for
  the same entity, speaker, metric, unit, period, source and start month when
  their validity intervals overlap. Values remain exact decimal strings.
  It requires explicit dates and typed claim fields, infers no dates or unit
  conversions, and calls no model. Omitting `mode` keeps the existing asserted
  edges and cached probe findings.
- Manual `link` writes accept inclusive `valid_from` and exclusive
  `valid_until` dates. Omission preserves a stored bound; a bound can first be
  assigned or repeated, but cannot be changed or cleared. `graph_neighbors`,
  `graph_query`, `traverse_graph` and `get_links` accept `status` (`all`,
  `active`, `expired`, `future`) and, for a filtered status, optional `as_of`.
  Without a status they keep all links as before. Filters apply before limits
  and every traversal hop, using one UTC day throughout the request.
- New link-target formation preserves non-Latin letters in mixed-script
  segments while retaining the existing Latin-only behavior. Stored slugs are
  not renamed. Doctor's `mixed-script-targets` check reports bounded old/new
  examples and ambiguity; exact legacy keys still resolve.
- A failed retrieval stage is reported alongside surviving results. `search`
  and `query` expose `meta.degraded`, and `search_notice` with a sentence for
  the reader when a spending rule refused a paid step: the daily limit is
  reached (`spend_limit_reached`), paid search is turned off by a limit of zero
  (`spend_off`), one step costs more than the whole limit
  (`spend_request_too_large`), another rule stopped it (`spend_stopped`), or
  today's spending cannot be checked (`spend_unchecked`). The answer then holds
  word matches only, or lacks one step (`paid_step_skipped`), and no other paid
  step of that search is sent; `think`, `context_pack` and
  `volunteer_context` expose `gather_degraded` when a collector fails. Direct
  database reads return retryable `db_timeout` or `db_busy` errors instead of
  reporting an empty collection after a transient database failure.
- Quarantined pages retain their metadata and a verdict. Remote page reads,
  listings, version history and entity recall withhold their body and compiled
  truth (including version snapshots). Operators can inspect the content;
  admin-scoped readers can request it explicitly through `page_get`.

- `search`, `query`, `get_chunks`, `think` evidence and `context_pack` label
  external source text with `trust: "external"` and an escaped
  `<external_content>` frame. GitHub/mailbox/calendar/webhook sources and
  recorded non-operator contributors mark text external; facts inherit their
  origin's provenance. A later edit does not erase earlier provenance. Frame
  characters count toward the response budget. Stored bodies, `page_get` and
  operator transcripts keep their original text.
  PAT and OAuth writes record a client principal, including an operator's
  client credential, so their retrieved evidence receives this frame too.
  Admin scopes do not certify client-supplied content as operator-authored.
- Pages, facts and documents carry a trust tier: `owner` > `member` >
  `agent` > `external`. It is recorded when the row is written, from the
  authenticated principal and the source kind (connector and importer sources
  are `external`), and no later edit raises it. Rows written before the tier
  existed get it derived at read time from the same evidence as the frame.
  Every `search` and `query` hit reports `trust_tier`; `trust: "external"`
  appears exactly when the tier is below `owner`. `min_trust` on `search`,
  `query` and `context_pack` leaves out anything below the given tier; omitted,
  every tier is returned and ranking is unchanged.
- Search and query hits carry `generated:true` only when their current
  same-source canonical version proves an internal generator and operator
  principal, matching snapshots, hash and chunk content. Unknown legacy or
  spoofed provenance gets no generated marker. This metadata does not alter
  ranking or the external-content trust rules.
- Empty `search` and `query` results include a `hint`: `retrieval_healthy`
  suggests broader terms or filters, `retrieval_degraded` names pipeline
  failures, and `grant_sources_empty` means the caller has no readable source.
  Hints reveal no sources outside the caller's grant. Normal `query` with a
  `token_budget` and no explicit `k` considers up to 100 hits; without a budget
  it keeps the default 20. Explicit `k` and legacy `refine` keep their widths.
- `search_exact {phrase, case_sensitive?, slug_prefix?, type?, limit?}` finds
  literal text in live page bodies and compiled truth. Each match has one
  bounded snippet. `complete:true` means every match was returned; `false`
  identifies a result limit or timeout. `scanned` counts eligible pages,
  excluding out-of-scope, deleted, quarantined and remote diary pages. It is
  `null` after a timeout because the completed scan count is unknown. The
  database scan has a two-second deadline and uses no embeddings.
- `resolve_slugs {query, exact:true}` uses equality on slug, title, basename,
  declared aliases and structured email fields. It reports ambiguity even with
  `limit:1`; typo matching remains the default when `exact` is omitted.
  `referenced_by_count` counts distinct visible referring pages in the caller's
  source scope, without counting duplicate edge types or hidden diaries.
- `list_skills {query, limit}` selects skills by task, matching slug,
  description and triggers. An exact slug ranks first; ties keep catalog
  order. With a query it returns up to five skills by default. Without
  arguments the complete catalog is unchanged. Tool availability in each
  entry still reflects the caller's grant. `get_skill _resolver` returns the
  whole pack as one routing table (purpose, triggers, whether the skill
  writes, and whether it also ships in the plugin), generated from the skills'
  frontmatter.
- A skill with `prompt: true` frontmatter can appear in MCP `prompts/list`
  when all its declared tools are available to the caller. `prompts/get`
  returns its literal Markdown without arguments or execution. Four bundled
  read-only skills opt in: `query`, `connect-client`, `cross-modal-review`
  and `daily-task-prep`. Public callers receive no prompt access.
- `context_pack` builds a "what matters now" pack for the start of a turn:
  entity cards (title, type, top facts, recent events) for the slugs you name or
  the entities a conversation window mentions, then the top facts across your
  grant, trimmed to a token budget. No LLM, read-only.
- `context_delta {since, limit?, source_ids?}` returns recent page metadata,
  facts and events within your read grant. Each section has its own limit
  (default 20, maximum 100), `truncated` flag and `time_basis`. Pages use their
  update time, facts their write time, and events their UTC event date, which
  can include earlier hours of the requested day. It is bounded recent
  context, not a complete change log or snapshot. It preserves source,
  quarantine and remote diary restrictions, with no retrieval touches or LLM
  calls; the static public bearer cannot call it.
- Operators can use `quarantine_list` to inspect held document IDs, sources,
  paths and fixed reason codes without receiving bodies or free-form details.
  `extraction_review` proposes missing entity pages and similar fact pairs
  from at most 200 recent eligible facts, returning only IDs, slugs and
  similarity metadata. Both default to 20 results (maximum 100), can narrow
  by `source_ids`, and report truncation. Neither writes data, queues work,
  merges facts or calls a model; an admin scope alone does not grant access.
- `get_recent_transcripts` lists recently ingested meeting, email, journal and
  note pages, newest first, with a short summary or the capped body. It is not
  on the public ingress.
- `add_timeline_event` returns the stored `row` with UTC timestamps, including
  the original row when a retry is deduplicated. The top-level `id` remains
  `null` on a duplicate. Read restrictions still apply to the row; diary or
  out-of-source rows are withheld. Corrections are new events, as explained
  by `correction_hint`; existing timeline rows are not overwritten.

- Writes are safe to retry and to race. `page_put`, `page_append`, `add_fact`
  and `add_timeline_event` take an optional `request_id`: a retry with the same
  id and arguments returns the first result with `replayed: true` and writes
  nothing, so a timed-out append retried by a client does not land twice.
  `page_put`, `page_revert` and `page_delete` take an optional
  `expected_version` (from `page_get`): the write lands only if the page is
  still at that version, so of two writers that read the same version exactly
  one commits and the other gets `version_conflict`.
- `submit_agent` queues a read-only research agent that runs under your own
  grant, sources and daily budget, and `get_agent_job` returns its status and
  answer. Both need the `agent` scope, a daily budget on the client, and
  `MEMRAIN_AGENT_ENABLED=1` plus `MEMRAIN_AGENT_TENANT_ENABLED=1` (in the admin
  panel under **System → All settings**, or `memrain config set`).

## MCP response metadata

With `MEMRAIN_HOT_MEMORY_META=1`, successful unscoped operator tool calls can
carry `_meta.brain_hot_memory`: up to ten recent live facts from the last
72 hours, ranked by confidence and age. This is out-of-band MCP metadata,
independent of the `hot_memory` tool. Clients decide whether to use it.
Public, tenant-scoped, and admin-panel calls never receive this payload.
It is disabled by default, cached briefly, and best-effort: a metadata failure
does not fail the underlying tool call. No recent facts means no payload.

Operator calls that actually start metered inference requests also carry
`_meta.cost`: `calls`, `known_usd`, `unknown_calls` and `usd`. The total is
`null` while any cost remains unknown, including pending, timed-out or unpriced
calls; known amounts remain visible separately. Parallel requests stay
separate, and calls with no metered request omit the field. Tenant and public
responses do not expose it.

For operators, `search` and `query` with `explain:true` add
`meta.timings_ms` and `meta.pending_embeddings`. Timings are monotonic stage
intervals for that request. A query with `refine` measures its two searches and
fusion together as `refinement`, then response preparation as `projection`,
and counts pending embeddings once. Pending embeddings count eligible visible chunks
within the source/filter scope, excluding code, intentionally skipped,
quarantined, deleted and archived content; `null` means the count was
unavailable. These diagnostics are omitted for tenant and public callers.
Tool-result JSON uses compact whitespace; field values and numeric precision
are unchanged by serialization.

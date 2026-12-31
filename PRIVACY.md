# Memrain — Privacy Policy

**Effective:** see git history of this file
**Operator:** you, the person running this install — `<your-email>`
**Service:** Memrain Lite, a self-hosted memory server for one person's AI agents.

This policy covers the open-source Memrain Lite software that you install and
run yourself, in your own AWS account or on your own machine.

Access is limited to the operator and to the clients and tokens the operator
creates. There are no public sign-ups and no marketing list.

## What data the app touches

Memrain stores what the operator and the operator's agents write into it, and
what the operator tells it to fetch:

| Source | What we read |
|---|---|
| Pages written over MCP | The title, body and tags an agent writes with `page_put`, `page_append`, `page_edit` or `index`. |
| Markdown notes | Files the operator imports or indexes from under the configured `MEMRAIN_VAULT_PATHS`. |
| Code corpus | Source files under the configured `MEMRAIN_CODE_PATHS`. |
| Chat history | ChatGPT, Claude, Codex and Claude Code exports the operator imports with `memrain transcripts ingest`, and sessions the capture hooks send to `/ingest`. |
| Google Calendar (connector, off by default) | Events of the calendars the operator picks, read-only (`calendar.readonly`, plus `openid email` to name the account): title, time, location, organizer, attendees' names and addresses, description, recurrence and occurrences. |
| Gmail (connector, off by default) | Mail of the last 90 days, or of the longer time the operator chooses for the account (up to 10 years), and new mail, read-only (`gmail.readonly`, plus `openid email` to name the account), without Spam, Trash, drafts or threads wholly in Promotions or Social, and nothing older than the first sync's window: per thread the subject, senders' and recipients' names and addresses, dates, labels, each message's text with quoted history cut, and each attachment's name, type and size. Attachment contents are never downloaded. |
| Google Drive (connector, off by default) | Files the connected account can open (its own drive, files shared with it, and its shared drives, or only the shared drives the operator lists), read-only (`drive.readonly`, plus `openid email` to name the account): per file its name, type, last modified time, Google link and text. Docs and Slides are exported as text and Sheets as a workbook; PDF, Office (97-2003 formats included), Outlook `.msg`, OpenDocument, RTF, HTML and text files are downloaded and their text extracted, and the downloaded bytes are not kept. Folders, shortcuts, Forms, Sites, Drawings, Maps and media files are not read. |
| Outlook mail (connector, off by default) | Mail of a personal or work Microsoft account, read-only (`Mail.Read`, plus `openid email offline_access User.Read` to name the account and keep access), from Inbox and Sent Items, or the folders you choose, from 90 days before the first sync on, or the longer time chosen for the account: per conversation the subject, people's names and addresses, dates, each message's text, and each attachment's name, type and size; messages of the conversation in Junk, Deleted Items or Drafts, or in a folder you did not choose and never stored before, are dropped before the page is written. Mail you file into another folder later stays. Attachment contents are never downloaded. |
| Outlook calendar (connector, off by default) | Events of the account's default calendar and of the calendars the operator picks, read-only (`Calendars.Read`, plus the same sign-in scopes): title, time, location, organizer, attendees' names and addresses (rooms and equipment left out), description, recurrence and occurrences, and whether it is an online meeting (never its join link). |
| OneDrive and SharePoint (connector, off by default) | Files of the connected Microsoft account's own OneDrive (`Files.Read.All`) and of the document libraries of the SharePoint sites the operator lists (`Sites.Read.All`), read-only, plus the same sign-in scopes as Outlook: per file its name, type, last modified time, OneDrive or SharePoint link and text. PDF, Office (97-2003 formats included), Outlook `.msg`, OpenDocument, RTF, HTML and text files are downloaded and their text extracted, and the downloaded bytes are not kept. Folders, OneNote notebooks and media files are not read, nor are files shared from other people's drives. |
| Slack (connector, off by default) | Messages of the channels the operator picks and invited the bot to, read-only (bot scopes `channels:history channels:read users:read`, plus `groups:history groups:read` only for private channels): per channel and day each message's author name, time and text, thread replies, and attached files' names. Direct messages are never read, and file contents are never downloaded. |
| Teams chats (connector, off by default) | The work account's own 1:1, group and meeting chats, read-only (`Chat.Read`, plus the same sign-in scopes), from 30 days before the first sync on: per chat and day the chat's topic, each message's author name, time and text, with join links, meeting IDs and passcodes removed. Attachments, files and cards become a marker and are never downloaded; channel messages are not read. |
| Teams meeting transcripts (connector, off by default) | Transcripts of scheduled Teams meetings the work account organized or was invited to, read-only (`OnlineMeetingTranscript.Read.All`, `OnlineMeetings.Read`, and `Calendars.Read` to find the meetings): the meeting's title, time and invitees from the calendar, and the transcript as speaker turns, with meeting credentials removed. |
| Fireflies (connector, off by default) | Meeting transcripts the operator's API key can see: title, time, participants, the Fireflies summary and action items, and the transcript as speaker turns. Memrain sends Fireflies read queries only. |
| GitHub (connector, off by default) | Issues and pull requests of the repositories a fine-grained, read-only token can see: title, state, labels and description. |
| Webhooks such as VoiceNotes (off until the operator creates a hook URL) | What the sender posts to its hook URL, for example a voice note's transcript. |
| Telegram bot (off until the operator sets a bot token) | Messages sent to the operator's own bot from a chat the operator linked and confirmed. |
| Published works feeds (off until the operator sets `MEMRAIN_PUBLISHED_FEEDS`) | The operator's own feed URLs (RSS, Atom or a YouTube channel feed), fetched every 6 hours and only from public internet addresses: per work its title, date, link and the feed's own summary. Nothing else is fetched from the feed's site, and a token in a feed URL (its query values, or a long path segment with a digit) is not shown on the page. |

Connectors are off unless the operator sets a connector key, turns on
`MEMRAIN_CONNECTORS_ENABLED`, connects an account from the admin panel and
switches its sync on (docs/connectors/ENABLE.md). A synced event, mail thread
or transcript is written to the brain as a page marked as outside text, and
chunked and embedded like any other page.

Credentials found in what is written are cut out before it is stored; the
originals are kept encrypted with AES-256-GCM under the secret-store key,
which lives in AWS Secrets Manager or a file only its owner can read, never in
the database (see SECURITY.md). Connector credentials (Google and Microsoft
refresh tokens, Slack bot tokens, API keys) and the outgoing mail server's
password are stored encrypted the same way
under the connector key.

## Where the data goes

All processing happens inside the operator's own AWS account in the
configured region:

- **Indexed text excerpts** and their **vector embeddings** are stored
  in **AWS RDS for PostgreSQL** in a private VPC subnet, encrypted at
  rest.
- **AWS Bedrock** turns text into embeddings with Amazon Titan Text
  Embeddings v2, in the configured region. This is on by default: every
  write, and the maintenance cycle's embed phases for anything still without
  a vector. With `MEMRAIN_KEYWORD_ONLY=1` nothing is sent to Bedrock at all.
- **Claude models on AWS Bedrock** (Haiku, Sonnet, Opus) receive page text
  only for the paid features below. Each one is **off by default**; the
  operator switches it on, and it runs under its own budget. The background
  ones (daemons, connector facts) and the Ask chat also refuse to call a
  model until the operator sets a brain-wide daily cap,
  `MEMRAIN_DAILY_BUDGET_USD`. One exception: a new AWS install starts with a
  $1.00 daily cap, the Ask chat and the reply judge switched on (with
  connected accounts and background tasks). An upgrade keeps your settings,
  and you can switch each of these off on the Features page. The local
  Docker trial makes no AI calls.

  | Feature | Switch | What the model sees |
  |---|---|---|
  | Ask chat, and Telegram questions | `MEMRAIN_CHAT` | The question, the passages retrieved for it, and the thread so far |
  | `think` and deep synthesis | `MEMRAIN_THINK`, `MEMRAIN_DEEP_SYNTH` | The question and the pages retrieved for it |
  | Fact extraction | `MEMRAIN_FACTS_EXTRACTION` | Written pages and imported conversations |
  | Connector facts | `MEMRAIN_FACTS_EXTRACTION` plus a per-account switch and cap | Mail, chat and meeting pages of that account |
  | Synthesis, reflections, patterns | `MEMRAIN_DREAM_SYNTHESIS`, `MEMRAIN_REFLECTIONS`, `MEMRAIN_PATTERNS` and their phases | Pages, takes and imported conversations |
  | Automatic chronicle, drift, enrichment, auto-think | `MEMRAIN_AUTO_CHRONICLE`, `MEMRAIN_DRIFT`, `MEMRAIN_ENRICH_THIN`, `MEMRAIN_AUTO_THINK` | The pages each one works on |
  | Query expansion, rerank, intent | `MEMRAIN_QUERY_EXPANSION`, `MEMRAIN_RERANK`, `MEMRAIN_INTENT_LLM`, or `MEMRAIN_SEARCH_MODE` other than `conservative` | The search query and candidate passages |
  | Contextual retrieval | `MEMRAIN_CONTEXTUAL_LLM` | Each document and its chunks |
  | Agent and skill jobs | `MEMRAIN_AGENT_ENABLED`, `MEMRAIN_SKILLOPT_ENABLED` | What the job reads |
  | Reply judge for mail loops | `MEMRAIN_LOOPS_REPLY_JUDGE` plus the `loops_reply_judge` daemon | The last 3,000 characters of a mail thread with an open reply-owed loop (never a thread with one of `MEMRAIN_CONNECTOR_PRIVATE_SENDERS`) |
  | Promises and follow-ups | `MEMRAIN_LOOPS_EXTRACT` and a switch for each kind (`_MAIL`, `_MEETINGS`, `_VOICE`, `_CHATS`, `_NOTES`, `_FILES`) | The mail threads, conversations, notes, AI chats and documents of those kinds from the last `MEMRAIN_LOOPS_EXTRACT_DAYS` days, once per revision; of the documents only those that name the person (never a thread with one of `MEMRAIN_CONNECTOR_PRIVATE_SENDERS`) |
  | Today's priorities | `MEMRAIN_DIGEST_ADVICE` plus the `digest_advice` daemon | One person's own open and set-aside promises, the meetings of the day, and short passages from their later mail, notes and conversations that could show a promise is done |
  | Batch fact backfill | `MEMRAIN_BEDROCK_BATCH` plus a batch role and bucket | The same pages as fact extraction. They wait as a file in the operator's own S3 bucket, under the batch prefix, until the answers are read; the file is then deleted, and a bucket rule removes any leftover after 7 days |

  With `MEMRAIN_RERANK_PROVIDER=bedrock`, the rerank goes to **Amazon Rerank
  1.0** on Bedrock instead of a Claude model: it receives the search query and
  the candidate passages (each one's title and first 600 characters), in
  `MEMRAIN_RERANK_REGION`, by default `eu-central-1`, because the model is not
  offered in every region. It is off by default, like the Haiku rerank.

  docs/CONFIGURATION.md lists every switch with its default and cost. Bedrock
  requests stay inside AWS, though cross-region inference profiles can route
  them to other regions the operator allows. Amazon's standard Bedrock
  data-handling terms apply (no model training on customer prompts).

Stored data stays in your AWS account. Query results go to the MCP client you
connect, and with the default Cloudflare Tunnel, requests pass through
Cloudflare. A connected connector calls only its provider's API with the
stored credential. Telegram messages pass through Telegram's servers. A morning
digest sent to Slack, Teams, Google Chat or email passes through that service or
the mail server the operator set, and holds names, subjects and reasons. An Ask
answer the operator shares by link can be read by anyone who has the link
until the operator revokes it. Owner notifications, when the operator sets
`MEMRAIN_NOTIFY_WEBHOOK_URL`, send the configured receiver a signed pointer
and never the problem's text. There are no analytics SDKs, no advertising
trackers and no third-party SaaS observability. No vendor analytics or
third-party telemetry; Memrain's own search telemetry, request and spend logs
stay in your account, alongside CloudWatch application logs.

## Who can access the data

The operator, and the agents the operator gives a credential. Access is gated
behind:

- AWS IAM policies scoped to the operator's account.
- A bearer token for the public read API at
  `<subdomain>.<your-domain>`, optionally rotated daily by the
  `memrain-rotate-bearer` systemd timer.
- The ingress in front of the EC2 instance. The host has an Elastic IP;
  with the default Cloudflare Tunnel its security group admits no inbound
  web traffic, and in Caddy mode 80/tcp and 443/tcp+udp are open; SSH (22) opens only when
  `ssh_allowed_cidr` is set.

## Data retention and deletion

The operator may delete all stored data at any time by truncating the
`documents`, `chunks`, and `embeddings` tables in the RDS PostgreSQL
database, or destroying the database (`make destroy`).

The request log (`mcp_request_log`) records each tool call made with an OAuth
or personal access token, and each admin-panel tool call: who called, which
tool, how long it took, whether it worked and a redacted summary of the
arguments. Rows older than 180 days are deleted automatically; the operator
sets the window with `MEMRAIN_REQUEST_LOG_RETENTION_DAYS` (`0` keeps every
row).

A deleted page drops out of search at once and stays restorable with
`page_restore` for 30 days; the maintenance cycle then purges it, its
history and what was derived from it for good.

A connector page is hard-deleted once its last activity is older than its
window: 365 days for calendar events and meetings, 180 for mail threads and
chat days, set per kind with `MEMRAIN_CONNECTOR_RETENTION_DAYS_<KIND>`. One
account can have a longer time of its own, set when you choose to load older
items for it (**How far back**). The sweep runs after each sync run, so an
account whose sync is off or that is disconnected keeps what it has until it
syncs again or you delete its data. A page deleted at the provider is
soft-deleted in the brain and purged 30 days later. When many items go at
once, or one is only missing, Memrain first asks the provider about each and
removes only what was deleted there. What the account can no longer open stays
until you remove it.
Disconnecting an account drops its stored credential; the synced pages stay
until the operator deletes them on the Connected accounts page.

There is no support inbox to email — the operator runs the entire
stack.

## Children's privacy

This stack is not intended for use by anyone under 18. No data about
minors is knowingly collected.

## Changes to this policy

The current text lives at `PRIVACY.md` in the GitHub repository.
Updates are committed there with a new date in the **Effective** field
above.

## Contact

For any inquiry: `<your-email>`.

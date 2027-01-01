<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo/logo-lockup-dark.svg">
  <img src="docs/assets/logo/logo-lockup.svg" alt="Memrain" width="320">
</picture>

**Long-term memory for your AI agents.**<br>
Your notes, decisions, mail, meetings and code, searchable from Claude, ChatGPT, GitHub Copilot and Codex. Every result points to the page it came from.

<img src="docs/assets/hero.webp" alt="A note, a code file, a chat bubble and a sticky note, each on a thin thread that runs into one small shared store." width="100%">

[![License: MIT](https://img.shields.io/badge/license-MIT-070A14?style=flat-square)](./LICENSE)
![MCP-native](https://img.shields.io/badge/works%20with-any%20MCP%20client-5B6478?style=flat-square)
![Self-hosted](https://img.shields.io/badge/runs%20in-your%20AWS%20account-8A93A8?style=flat-square)

</div>

**Memrain Lite is one person's memory for their AI agents.** It is free and
open source (MIT) and runs in your own AWS account, so you pay only your AWS
bill: about $52 a month for the server and database, plus embedding and Claude
model calls on Bedrock. It also runs on your own computer without AWS; search
then matches words only. A new AWS install starts with a $1.00
daily AI cap and with the Ask chat, connected accounts, background tasks and the
reply judge on; you can switch each of them off on the Features page. Search and
indexing use a paid embedding model. The other features that call a Claude model
are off until you turn them on, and an upgrade keeps your settings. **To start, follow
[docs/QUICKSTART.md](./docs/QUICKSTART.md).**

## Editions

**Memrain Lite** is this repository: MIT, free, for one person, self-hosted in
your own AWS account or on your own computer. It holds everything Memrain does for one person: pages,
search, facts, synthesis, connectors, the Ask chat, the code index and the
background workers.

**Memrain Pro** adds what only a team or a hosting operator needs: members
beyond the owner, groups, invites, the member portal, offboarding, and managed
hosting. See [memrain.com/pricing](https://memrain.com/pricing/). A Lite
database moves to Pro in place.

## Why

- **Your agent forgets.** Every new chat starts from zero, so you paste the same context again and again.
- **Your knowledge is scattered.** Decisions sit in notes, the reasons in old chats, the details in other places.
- **Answers without sources are guesses.** You cannot check an answer that does not say where it came from.

Memrain keeps your notes as pages in one place and lets every agent you use
search them. Each result points to the exact page it came from.

## What you get

| | |
|---|---|
| <img src="docs/assets/feature-memory.webp" alt="A small answer card tied by a thread to the highlighted line of the page it came from." width="260"> | **Answers you can check.** Ask "what did we decide about the auth flow?" and get the passages from your own notes, each with the page it came from. Your agent writes the answer; Memrain supplies the evidence. |

- **Pages with history.** Every write keeps a version; read, revert or
  restore any of them. Rename a page and its links and history follow it.
- **Search by meaning and by words.** A keyword arm and a vector arm (Bedrock
  Titan embeddings), fused into one ranked list, plus an exact-phrase lookup.
  Without AWS it runs keyword-only. Query expansion and a model rerank are
  optional.
- **Links, tags and a graph.** `[[wikilinks]]` are linked on write; typed links,
  tags, backlinks and graph walks answer "what points here".
- **Facts and timelines.** Claims about people, companies and projects, with
  their dates; a corrected fact is marked superseded, not overwritten, and
  conflicting values are flagged as contested.
- **Synthesis.** Concepts, takes, reflections, patterns and deep `think`
  answers written from your pages, each run under its own budget.
- **Chronicle.** What happened on a day, since a date or when you last saw
  someone, built from meetings, mail and pages.
- **Ask.** A chat in the admin panel that answers from your brain with numbered
  sources, shows what each answer cost, and can share an answer by link
  ([docs/CHAT.md](./docs/CHAT.md)).
- **Connectors.** Read-only sync of Gmail, Google Calendar and Drive, Outlook
  mail and calendar, OneDrive and SharePoint, Teams chats and transcripts,
  Slack, Fireflies, GitHub, local folders and webhooks such as VoiceNotes
  ([docs/connectors/ENABLE.md](./docs/connectors/ENABLE.md)). PDF, Word, Excel,
  PowerPoint and Outlook files become text.
- **Open loops.** Replies you owe, replies you wait for and promises, found in
  your mail, chats and calendars
  ([docs/connectors/LOOPS.md](./docs/connectors/LOOPS.md)).
- **Code index.** Definitions, callers, references and blast radius for
  TypeScript, JavaScript, Python and Go.
- **Chat history import.** ChatGPT, Claude, Codex and Claude Code exports
  become searchable pages ([docs/TRANSCRIPTS.md](./docs/TRANSCRIPTS.md)), and
  capture hooks can send new sessions as they happen.
- **Telegram and notifications.** A Telegram bot, a morning digest on
  Telegram, Slack, Teams, Google Chat or by email
  ([docs/DIGEST.md](./docs/DIGEST.md)), and notices when a connector stalls or
  a cap is reached ([docs/NOTIFICATIONS.md](./docs/NOTIFICATIONS.md)).
- **Background work under caps.** A maintenance cycle and scheduled workers
  with approvals for what they would write. Every paid call with a known price is
  held at its maximum cost before it is sent.
- **Secrets stripped on the way in.** API keys, tokens, private keys and
  database passwords it recognises are redacted before anything is stored, by
  default; the originals
  are kept encrypted for you alone.
- **Guarded writes.** Text written as instructions to an AI is held by the
  write gate, odd content is quarantined, and owner-only sources stay hidden
  from every other credential.
- **Skills and evals.** A skill pack for your agents, and a bench to measure
  retrieval before you change a setting.

### The 125 tools

A client may call up to 125 MCP tools ([docs/TOOLS.md](./docs/TOOLS.md)); its
scopes, its tool surface and the ingress it comes through decide which. They
cover search, pages, links and tags, facts and entities, timelines and the
chronicle, synthesis and takes, the code graph, open loops, skills, sources and
the brain's own health. `tools/list` starts with the core memory tools; an
agent adds the rest in packs with `request_tools`
([docs/TOOLS.md](./docs/TOOLS.md#tool-packs)).

Coming from 0.26 or earlier? Read
[UPGRADING.md](./UPGRADING.md#026x--0270) first.

## See it work

<div align="center">
  <img src="docs/assets/demo.svg" alt="An agent asks what was decided about an approach; Memrain returns cited passages from the owner's notes, and the agent answers from them." width="720">
</div>

## How it works

Memrain does the remembering. It returns ranked passages with their sources,
and your agent writes the answer from them; the opt-in Ask chat and `think`
tool are the exceptions. A search costs one embedding call and, by default, no
chat-model call. The full pipeline is in
[docs/HOW-IT-WORKS.md](./docs/HOW-IT-WORKS.md).

## Get started

**Self-host (free software; you pay your AWS bill).** You need an AWS account
with Bedrock access, Terraform, the AWS CLI, [Bun](https://bun.sh) (the audit
that `make plan` runs first needs it), an S3 bucket for Terraform state, and a
domain on Cloudflare (or on Route53, with the Caddy option). Fork the repo to
your GitHub account, then:

```bash
git clone https://github.com/<your-github-username>/memrain.git && cd memrain
make init      # answers a few questions and writes your config
make plan && make apply
```

The full walkthrough, from the tunnel token to your first search, is in
[docs/QUICKSTART.md](./docs/QUICKSTART.md).

**Try it on your laptop.** No servers, one embedded database. With Docker
alone, `make local-up` runs a keyword-only brain that needs no AWS account (see
[Try it locally without AWS](./docs/QUICKSTART.md#try-it-locally-without-aws)).
Semantic search needs AWS credentials for the embeddings; see
[Try it locally](./docs/QUICKSTART.md#try-it-locally).

## Connect your agent

Every client uses the same `https://<your-host>/mcp` address.

| Client | Guide |
|---|---|
| Claude Code | [docs/clients/CLAUDE_CODE.md](./docs/clients/CLAUDE_CODE.md) |
| GitHub Copilot (VS Code) | [docs/clients/COPILOT.md](./docs/clients/COPILOT.md) |
| Codex CLI | [docs/clients/CODEX.md](./docs/clients/CODEX.md) |
| claude.ai (Pro, Max) | [docs/clients/CLAUDE_AI.md](./docs/clients/CLAUDE_AI.md) |
| ChatGPT | [docs/clients/CHATGPT.md](./docs/clients/CHATGPT.md) |

## Security and privacy

- **Your data stays in your AWS account.** Notes, index and database live there. Only what an agent retrieves goes to that agent's model; with the default Cloudflare Tunnel, that traffic passes through Cloudflare. No vendor analytics or third-party telemetry; Memrain's own search telemetry, request and spend logs stay in your account.
- **Secrets are stripped on the way in.** Pasted AWS keys, API tokens, private keys and database passwords are redacted by default before they are stored or embedded. No pattern set is complete, so rotate a credential that leaked.
- **Every agent has its own key.** Personal access tokens and OAuth clients you approve with a passkey, each scoped to its sources and tools, each with an optional daily cap, each revocable on its own. Details in [SECURITY.md](./SECURITY.md).

To report a vulnerability, see [SECURITY.md](./SECURITY.md).

## When Memrain is not the right fit

- You do not want to run anything in AWS. Without it, Memrain runs on your own machine keyword-only (`make local-up`).
- You want a general chat app. Memrain is the memory behind your agent; its Ask page only answers from what the brain holds.
- You want one memory for a team. This edition serves one person; members and groups are in Memrain Pro.

## Documentation

| Doc | What is in it |
|---|---|
| [docs/QUICKSTART.md](./docs/QUICKSTART.md) | Install, connect, credentials, day-to-day operation |
| [docs/README.md](./docs/README.md) | Every document, one line each |
| [docs/HOW-IT-WORKS.md](./docs/HOW-IT-WORKS.md) | How ingest, search, connectors, caps and the safety checks work, what it costs |
| [docs/TOOLS.md](./docs/TOOLS.md) | The 125 MCP tools and their parameters |
| [docs/CHAT.md](./docs/CHAT.md) | The Ask chat: turning it on, money, privacy |
| [docs/connectors/ENABLE.md](./docs/connectors/ENABLE.md) | Sync mail, calendars, chats, meetings and files |
| [docs/TRANSCRIPTS.md](./docs/TRANSCRIPTS.md) | Importing ChatGPT, Claude, Codex and Claude Code history |
| [docs/DEPLOYMENT.md](./docs/DEPLOYMENT.md) | Every install and update step in detail |
| [docs/CONFIGURATION.md](./docs/CONFIGURATION.md) | Every setting, its default, budgets |
| [PRIVACY.md](./PRIVACY.md) | What leaves your account, and which features call a model |
| [ARCHITECTURE.md](./ARCHITECTURE.md) | What runs where, and the security model |
| [UPGRADING.md](./UPGRADING.md) · [CHANGELOG.md](./CHANGELOG.md) | Upgrades and release history |

## Contributing

Issues and pull requests are welcome. Please open an issue before anything that
adds infrastructure or changes how Memrain is deployed. The local checks and
test commands are in [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

[MIT](./LICENSE)

The Memrain name and logo are not covered by the MIT licence; use them only to refer to this project.

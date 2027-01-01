# Transcripts

Memrain stores chat history as `conversation` pages under
`transcripts/<format>/<session>-p<n>`. Each session is redacted for
credentials, split into parts small enough to embed and extract from, and
written idempotently: re-importing an unchanged session writes nothing.
A turn that is saved stays when a later copy of the session no longer holds
it, because tools shorten their own files. One rule decides what goes: a saved
turn is removed only when its message's id is known and named (you rewound it in Gemini CLI, generated the
ChatGPT answer anew, or the file has another text for it), or when its whole
text stands in the file at that place. Everything else stays, even if it then
stands there twice. A message the file only cuts off keeps its longer saved
text. A page stored before 2027 knows the ids of its first and last turn only,
so a turn taken back in the middle of it stays.
A chat an older release stored without the voice, canvas or queued turns
described below stays as it is until the conversation goes on.
A session is written whole or not at all. Of two imports of one session, the
text of the one that began last stays. One that began earlier and writes later
only adds turns that were never saved; a pushed log that is sent again counts
from when it was first sent. A turn that only the later log took back, before
any import saved it, can come in that way; the next import of that log takes it
out again.
Transcripts get rules other writes do not: cookie values after a
`Cookie:`/`Set-Cookie:` header or a curl `-b`/`--cookie` argument, a `.netrc`
password, a password label with its value on the same line, the password half
of a `login: user / password` pair, a password flag (`--password X`), a cell
under a password column of a Markdown table, and a key, token or password
label whose value sits alone on the next line or opens the next message. With the connector key set, every value a
redaction removes is kept in the secret store (see SECURITY.md, "Kept
originals"); `memrain secrets audit --transcripts` rescans transcripts already
stored. Re-import keeps established managed Facts/Takes fences while replacing the
imported text outside them. If an older page's fence provenance cannot be
proven, the importer reports `unproven_fences` and leaves its body, versions
and facts intact for review.

There are two ways in:

- **`memrain transcripts ingest`** runs where the brain's database is
  reachable (the server, or a local brain) and reads files directly.
- **`memrain transcripts push`** runs on a laptop and sends one session log to
  a remote brain's `POST /ingest`.

## Ingest

```bash
memrain transcripts ingest <path> [--format auto|chatgpt|claude-ai|codex|claude-code|gemini-cli]
                                  [--source ID] [--since ISO|auto] [--no-embed]
                                  [--facts --max-cost-usd N] [--dry-run] [--json]
```

`<path>` is a ChatGPT or Claude.ai export, a Codex rollout, a Claude Code
session log, a Gemini CLI session (`~/.gemini/tmp/<project>/chats/session-*.jsonl`,
or the older `session-*.json`), or a directory of session logs. A directory
of Gemini CLI sessions needs `--format gemini-cli` to pick up the legacy
`.json` files.

Gemini CLI sessions keep every user and Gemini text turn that was said, also
those the CLI later replaced with a summary for its model (`$set`, `$patch`);
the summary itself is left out. `$rewindTo` drops the rewound turn and
everything after it, unless it stands for a cancelled request. Thinking parts,
tool calls and info/error rows are left out. A sub-agent session (`kind: "subagent"`, or a file in a folder
below `chats/`) is imported but never marked as your own words. A session
file that is a symlink, or that sits under a symlinked folder of the
`tmp/<project>/chats` tree, is refused. `transcripts push` does not take
Gemini CLI sessions.

- `--dry-run` parses, redacts and splits without writing, and prints what the
  run would cost (sessions, parts, bytes to embed).
- `--since <ISO>` keeps only sessions whose last message is newer than that
  time. `--since auto` uses the watermark that the last clean run over the
  same path and source left. A run moves the watermark only when nothing was
  refused, failed or malformed, and only without an explicit `--since`, so a
  partial run never makes the next one skip sessions. Releases up to 0.44.0
  dropped what you typed after a slash command (`/ship move the launch`). To
  add it to sessions they imported, run once without `--since`: that reads
  every session of the path again and also writes the pages you corrected or
  deleted again. A pushed log gets it the next time you push it after the session
  went on.
- `--no-embed` writes the pages and leaves search indexing to the cycle's
  `mirror-pages` phase, which indexes and embeds a bounded batch per run.
  Pages stay unsearchable until the cycle reaches them; the standard AWS
  setup runs it every six hours.
- `--facts --max-cost-usd N` runs the paid fact extractor over the parts this
  run wrote, stopping at N dollars. It needs `MEMRAIN_FACTS_EXTRACTION=1`.

The command exits non-zero when it does not recognise the format, when a
session was refused for carrying a credential under the `reject` disposition,
or when a session log has assistant turns but no user turn
(`user_turns_missing`). That last case usually means the agent changed how it
records user turns, so the session is skipped rather than imported half
empty. The other logs in a directory are still imported.

A log with a session id but no text turn (a session opened and closed without
a word, or one whose every turn was harness traffic) is empty, not drift:
`transcripts ingest` lists it as skipped with `empty_session`, and
`transcripts push` exits 0 and prints `<path>: empty session, nothing sent`.
A log whose turns the importer cannot read (an unknown content block or event
kind) is still reported as a format change.

What you type after a Claude Code slash command is kept as a turn that starts
with the command's name. The command's own bookkeeping and output are not.

A Claude Code turn that is only pasted content (`<pasted_content>` blocks)
stays in the transcript, but it does not name the session and is not counted
as something the user typed.

Claude Code also records, as user turns, messages the harness delivered rather
than the person typed. User records whose `origin.kind` is
`task-notification`, `peer` (another agent's message) or `auto-continuation`
are skipped, as are `queue-operation` records. Records with `origin.kind`
`human` or `channel`, an unknown kind, or no `origin` at all (older logs) are
kept. An AskUserQuestion answer is imported as a user turn, one
`header → answer` line per answered question. So are a prompt typed while
Claude was busy (a `queued_command` attachment) and the words typed when
refusing a tool, the latter only when Claude Code itself recorded the refusal.

From a ChatGPT export, what was said by voice is kept under who said it, and a
canvas document as its text, each time it was written whole. Edits of a passage
in a canvas and comments on it are left out.

## Status

```bash
memrain transcripts status [--source ID] [--json]
```

Shows sessions and parts per source and format, pushed logs by job status, and
the `--since auto` watermark for each path.

## Repair agent-session attribution

When a local Codex or Claude Code log proves that a stored transcript came
from an agent session, preview its fact-attribution repair on the operator
host:

```bash
memrain transcripts repair-origin /private/session-logs --source <source-id> --json
# Repeat the same source and logs with the preview's exact plan_hash:
memrain transcripts repair-origin /private/session-logs --source <source-id> \
  --apply --plan-hash <reviewed-hash> --json
```

The preview connects without migrations or writes. The hash covers local
log digests, matching page versions/content and fact IDs/attribution. Apply
rechecks the targets under locks and changes only eligible attribution from
unset/`user` to `other`; text, IDs and page history remain intact. Changed
evidence or a uniqueness collision refuses the entire repair. Incomplete or
unrecognized logs are refused. Keep the apply receipt private: it includes
the old attribution needed to review or reverse the metadata change.
Deployment does not run this repair or establish that any sessions were fixed.

## Push from a laptop

```bash
memrain transcripts push <path> --url https://brain.example.com \
  --token-file ~/.config/memrain/push-token [--hook-stdin] [--dry-run] [--json]
```

- `<path>` must be a `.jsonl` session log under `~/.claude/projects` or
  `~/.codex/sessions`. Push resolves every symlink in the path first and
  refuses a file outside those directories, as well as a file that is itself a
  symlink.
- The token is a bearer token with the `write` scope. Keep it in a file only
  you can read (`chmod 600`). Push refuses a token file that other users can
  read, and it never accepts a token on the command line.
- `--url` must be `https`. Plain `http` is accepted only for `localhost`.
- The file is capped at `MEMRAIN_INGEST_TRANSCRIPT_MAX_BYTES` (default 8 MiB)
  on both ends. A bigger file is refused whole, never truncated.

The server checks the log the same way `transcripts ingest` does, against the
token's own write source and slug-prefix grant, and scans it for credentials
before anything is queued. It answers `202` with a job id. The
`transcripts_ingest` job then writes the pages. Pushing the same file twice
reuses the same job: the answer then says `"queued": false` with that job's
`status`, and a job that had failed is started again, in its old place among the logs of its
session. A file whose session was deleted for good and let in again is stored
again, and so is one whose job left a session out. The job records which token queued it (a reference,
never the token) and, just before writing, checks that token again as it
stands then: if it was revoked, its client deleted, or its grant no longer
covers the `write` scope, the source or the session's slug prefix, the job is
refused for good and the reason is kept on the job. A job whose session could
not be saved fails too, with the reason, and the next push of that log starts it
again. A part that search could not take in is tried again by a job of its own,
and an import that finds its pages unchanged indexes only the parts search does
not have. A token that only reached
its expiry while the job waited still counts, as long as its session was not
revoked. Jobs queued before this check existed name no token and are refused
the same way; push the log again. No answer carries the log's
text; refusals give an error code and counts:

| Status | `error` | Meaning |
|---|---|---|
| 200 | | `{"ok": true, "queued": false, "reason": "empty_session", "format": …}`: the log has a session id but no text turn; nothing was queued. |
| 400 | `transcript_unreadable` | No session could be read from the body. |
| 400 | `user_turns_missing` | Assistant turns but no user turn. |
| 400 | `secret_in_content` | A credential, under the `reject` disposition. |
| 400 | `invalid_content` | U+0000 in the body, or U+0000 or an unpaired surrogate in a session once parsed (a `\u0000` or lone `\ud800` escape); nothing was queued. Every `POST /ingest` body is refused the same way for U+0000. |
| 403 | `permission_denied` | No write source, or the session is outside the token's bound prefixes. |
| 413 | | Over `MEMRAIN_INGEST_TRANSCRIPT_MAX_BYTES`. |
| 415 | `unsupported_transcript` | A log that is not from Codex or Claude Code. |
| 429 | `push_in_flight` | Another push from the same client is still being read; retry after `Retry-After`. |

### Claude Code session hook

Nothing is installed for you. To push every Claude Code session when it ends,
add a `SessionEnd` hook to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "cd / && exec /absolute/path/to/bun /absolute/path/to/memrain/deploy/memrain/src/cli.ts transcripts push --hook-stdin --url https://brain.example.com --token-file ~/.config/memrain/push-token"
          }
        ]
      }
    ]
  }
}
```

Bun loads `bunfig.toml` preloads and `.env` from the current directory, and a
hook starts in the directory where the session ended, so a plain `memrain` or
`bun` there would run a cloned repository's code with your push token. `cd /`
and absolute paths to `bun` and `cli.ts` (no `PATH` lookup, no shebang) keep
the hook out of its reach.

With `--hook-stdin`, push reads `transcript_path` from the JSON that Claude
Code passes to the hook. It reports any failure on stderr and still exits 0,
so a brain that is unreachable never breaks the session.

### Codex session hook

Codex supports `SessionEnd` (local CLI checked at 0.167.0). Merge the same
`hooks.SessionEnd` object above into `~/.codex/hooks.json`, adding `"timeout": 3`
next to `"type": "command"`. Keep `cd /` and both absolute executable paths.
Codex supplies `transcript_path`, which `--hook-stdin` accepts. Review and trust
the definition in `/hooks` before it can run.

Session-end hooks have a three-second maximum and run synchronously. A slow
upload may be interrupted; check stderr and retry manually. Closing a session
triggers the hook, switching conversations does not. See the
[official hook contract](https://learn.chatgpt.com/docs/hooks#sessionend).
Do not install this upload on every `Stop`: a growing transcript has a new
content hash, so successive turns can create successive imported pages.

For manual capture or a scheduled job, push one rollout at a time:

```bash
memrain transcripts push ~/.codex/sessions/2026/10/01/rollout-<id>.jsonl \
  --url https://brain.example.com --token-file ~/.config/memrain/push-token
```

`--since` also accepts a relative lookback (`7d`, `2w`, `6m`, `1y`), using the
same parser as retrieval. Months mean 30 days and years 365 days. `auto` keeps
its transcript-watermark meaning. The `friction`, `eval-export`, and `reports`
commands accept the same date/duration forms alongside their existing numeric
hour values; their existing maximum lookback limits still apply.

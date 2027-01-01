# How to connect GitHub

Memrain reads the issues and pull requests of the GitHub repositories you
pick. Each one lands in the brain as a page with its title, state, labels,
description, comments and reviews, and `#123` references become links between
pages.

There are two ways in:

- **Connect GitHub** in the admin panel, on **Connected accounts**: you paste a
  fine-grained personal access token, pick repositories, and the connector syncs
  them every 15 minutes. This page is about this way.
- `memrain connectors github sync` from the command line, with a token file.
  It writes under `github/<owner>/<repo>/…` and does not change.

## What the token can do

Memrain takes only a **fine-grained** personal access token (it starts with
`github_pat_`). A fine-grained token is limited to the repositories you choose
on GitHub and to the permissions you give it, and it can be read-only.

A **classic** token (`ghp_…`) can write to every repository its user can, so
Memrain refuses it before asking GitHub anything. Any other GitHub credential
(an OAuth or app token) is refused too.

GitHub does not let Memrain read back which permissions a fine-grained token
has, so the token's limits are the ones you set below. Memrain only ever sends
`GET` requests with it, to `api.github.com` only. It is stored sealed with the
connector key ([KEY.md](./KEY.md)), never shown again after you save it, and
never written to a log.

## Prerequisites

- Connectors are on: [ENABLE.md](./ENABLE.md) steps 1 to 3.
- A source of kind `github` to hold the pages
  (`memrain sources register <id> --kind github --path-prefix <prefix>/`).

## Steps

### 1. Make a fine-grained token

Press **Connect GitHub**. It opens GitHub's page for a new fine-grained token
in a new tab (on GitHub: your picture → **Settings** → **Developer settings** →
**Personal access tokens** → **Fine-grained tokens** → **Generate new token**).
There:

1. **Token name**: for example `Memrain`. Pick an **Expiration** you are happy
   to renew.
2. **Resource owner**: your own account, or the organization whose
   repositories you want. An organization may need to approve the token first.
3. **Repository access**: **Only select repositories**, then pick the ones
   Memrain should read.
4. **Permissions → Repository permissions**, all **Read-only**:
   - **Metadata**: always on, read-only.
   - **Issues**: needed to read issues.
   - **Pull requests**: needed to read pull requests.
   - **Contents**: optional. Memrain does not read files today.

   Leave everything else at **No access**, and add no **Account permissions**.
5. **Generate token** and copy it.

### 2. Paste it

Paste the token into **GitHub fine-grained token** next to **Connect GitHub**
and press **Save GitHub token**. Memrain asks GitHub who the token belongs to
(`GET /user`) and names the account after your GitHub login.

Pick the `github` source in the form first. A GitHub login can be connected
once in the brain, into one source.

### 3. Pick repositories

Press **Repositories** on the account's row. The list is GitHub's list for
this token. Tick the ones to read (at most 50 per account, or
`MEMRAIN_GITHUB_MAX_REPOS`) and **Save**. Then turn the account's sync on.

When you untick a repository later, choose whether its pages stay or are removed
([how that works](./ENABLE.md#leave-something-out-of-an-account)).

## What syncs

Each picked repository's issues and pull requests, newest change last. The
first sync of a large repository is spread over several runs, and each run first
reads what was opened or changed since the run before. After that, a
run asks for what changed since the last one. A repository with no change
answers `304 Not Modified`, which does not count against the token's limit.
About once a week Memrain also checks the full list for items that moved or
disappeared.

Comments, reviews and comments on the lines of a pull request stand on the
item's own page, under **Comments**, **Reviews** and **Review comments**, so
whoever may read the item reads them and nobody else. They are read when an
item is new or changes on GitHub; a new comment is such a change. An item that
was stored before Memrain read comments keeps its page as it is until then. A
review you have not submitted yet is never read. Of a very long discussion the
first 1,000 comments are read, and the page says so. When the token may not
read one of these lists, the page says that too, and the item is stored with
the rest.

A list that breaks off half way, or that GitHub refuses after Memrain has read
it before, never takes the place of what the page holds. The page stays as it
was, and Memrain asks for the item again by itself: after an hour, six hours,
then once a day, ten times at most, and afresh when the item changes. GitHub
also says how many comments an item has. When that number is another one than
when they were read, as after a deleted comment, Memrain reads them again, at
the latest with the weekly check. A comment somebody only edited is read with
the item's next change.

Pages are named `github/<account>/<owner>/<repo>/issues/<n>` and
`…/pulls/<n>`, where `<account>` is a short code for your GitHub login, so
they never clash with the command-line pages.

Each page has **Open in GitHub**
([who sees it](./ENABLE.md#the-link-back-to-the-original)).

Issue and pull request text and comments are written by whoever can open or
answer one, so they are stored as outside text: the write gate reads them, and
credentials in them are redacted. Issues and pull requests are not read for facts, so the account has
no fact extraction to turn on; they stay searchable.

GitHub's list of changes does not name a deleted issue, or one moved to
another repository. So once a week Memrain lists each repository whole and
[asks GitHub about each issue](./ENABLE.md#when-items-disappear-at-the-service)
that is no longer in the list. Its page goes only when GitHub says the issue
was deleted or moved. When GitHub answers only "not found", the page stays:
that is also what it says when the token lost access. The command-line sync
does not do this check; delete such a page in Memrain yourself. A
command-line sync sends about 300 requests, ends as `partial` when more is
left, and the next one goes on. An item whose comments fail in three runs no
longer holds the others up; later runs ask for it by its number.

A repository the token can no longer read (access removed, renamed, deleted)
is skipped with a note and the other repositories go on. If GitHub refuses
the token itself (deleted or expired), the account shows **Needs reconnect**:
paste a new token and sync goes on where it stopped. GitHub names a token's
end date with every answer; Memrain keeps it, and `memrain doctor` warns from
14 days before.

## Rate limits

GitHub allows 5,000 requests an hour per token, plus short-term "secondary"
limits. Memrain:

- keeps every request of one token at least 750 ms apart, so one token never
  sends more than 4,800 an hour, whatever reads it (sync runs, the picker);
- makes at most 300 requests per sync run and continues where it stopped on
  the next run. An item takes one request for its comments when it has any, and
  a pull request two more for its reviews, so the first sync of a repository
  with many pull requests takes more runs;
- when GitHub says the token must wait (`Retry-After`, or no requests left
  until `x-ratelimit-reset`), holds every caller of that token. A wait of up
  to a minute is waited out; a longer one ends the run, and the next run goes
  on;
- spreads every account's sync over each 15-minute window, and runs a first
  sync in the long job lane, so several accounts never start together.

The request budget lives in the app process: run one app container per brain.

## Disconnect

**Disconnect** deletes Memrain's sealed copy of the token and stops the sync.
Memrain cannot withdraw a personal access token, so **delete the token itself
on GitHub**: **Settings** → **Developer settings** → **Personal access tokens**
→ **Fine-grained tokens**, then the token's **Delete**. The disconnect message
links there.
The pages already read stay until you delete them (**Delete its data…** on
the account).

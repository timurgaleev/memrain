# Who is waiting on whom

Memrain reads your mail, chat and calendar connector pages and lists the
conversations someone is waiting on: a reply you owe, a reply you are waiting
for, something you promised to do, an invitation you have not answered. It uses
fixed rules over the provider's own fields and the text of each message. No
model is called and nothing is spent.

You see the list with `memrain waiting`, and an agent sees it through the MCP
tool `loops_list`.

Which loops you get depends on the connectors you run:

| Connector | Loops |
|---|---|
| Google Calendar or Outlook calendar ([GOOGLE.md](./GOOGLE.md), [MICROSOFT.md](./MICROSOFT.md)) | RSVP owed, today |
| A mail connector (Gmail or Outlook mail) | reply owed, waiting on them, your promise, once that connector is connected; until then there are no mail loops |
| A chat connector (Slack, Teams) | the same three for direct conversations, once its adapter marks direct conversations and your own messages |

Fireflies meeting notes carry no reply state and add nothing here.

## Prerequisites

- Connectors are on and at least one account syncs: [ENABLE.md](./ENABLE.md)
  steps 1 to 6.
- That account writes into a source of kind `mailbox`, `calendar` or `chat`.
  The connect form only offers sources of the connector's kind, so register
  one first, for example
  `memrain sources register me-calendar --kind calendar --path-prefix calendar/`.
  A `meeting` source (Fireflies) has no reply state and is ignored.
- `MEMRAIN_DAEMONS=1` in the running process (ENABLE.md step 6).

`memrain` means `docker exec deploy-memrain-1 bun run src/cli.ts` on the host,
and `bun run src/cli.ts` in a checkout.

## What counts as a loop

| Loop | When it opens | When it closes |
|---|---|---|
| Reply owed (`unanswered_inbound`) | Their last message is to you (in To), 12 h old or more | You reply |
| Waiting on them (`unanswered_outbound`) | Your last message asks a question, 72 h old or more | They reply |
| Your promise (`commitment_owed_by_me`) | Your message says "I'll send…", "Let me check…", "Will do", 24 h old or more | You write again in the thread; one you put back closes only as described under [Promises and decisions read by a model](#promises-and-decisions-read-by-a-model-optional) or by you |
| RSVP owed (`rsvp_owed`) | You are invited, have not answered, and the meeting (or a listed occurrence of a series) is ahead | You answer, the last listed occurrence starts, or it is cancelled |

A reply, waiting or promise loop with no activity for 90 days closes as
`stale` (`closed_by: staleness`) instead of staying in the list; an RSVP closes
when the meeting starts, however early the invitation came.

These never open a loop:

- newsletters and list mail (`List-Unsubscribe`, `List-Id`, `Precedence: bulk`,
  a no-reply `Reply-To`), and mail filed under promotions, social or forums
  from someone you never wrote to in the thread;
- auto-replies and tracker notices (`Auto-Submitted`), no-reply senders and chat
  bots; these also never count as an answer;
- calendar invitations and responses sent by mail;
- mail where you are only in Cc or Bcc;
- a thanks-only message from them, and their answer to your question that asks
  nothing back;
- your thanks-only reply to their question, which also does not count as your
  answer;
- a thread where you are the only participant;
- anything whose last activity is older than 14 days.

A chat conversation is judged only when the adapter marks it as a direct
conversation and says which messages are yours. That holds for one-to-one and
group chats in Teams, and for the direct messages, group messages and private
channels of a person's own Slack. In a group only a message that names you, or
answers you (a quoted reply in Teams, a thread you started or wrote in on
Slack), is one you owe a reply to. Public channels, and what the Slack
workspace bot reads, are never judged.

## Turn it on

The reply state of each item is stored when the connector sync writes it. The
`loops_sweep` daemon turns those states into loops every 30 minutes. A new
installation turns it on at its first start. On an older one it is off until
you turn it on:

```sh
docker exec deploy-memrain-1 bun run src/cli.ts daemons enable loops_sweep
docker exec deploy-memrain-1 bun run src/cli.ts daemons status
```

The switch is read on every scheduler tick, so no restart is needed. To see
loops before the first window, sweep now:

```sh
docker exec deploy-memrain-1 bun run src/cli.ts waiting sweep
```

Items stored before this version get their reply state the next time they
change upstream.

### Promises and decisions read by a model (optional)

The rules above read headers only. With `MEMRAIN_LOOPS_EXTRACT=1` and the
`loops_extract` daemon enabled, a cheap model (Haiku) also reads each mail
thread active in the last 30 days (`MEMRAIN_LOOPS_EXTRACT_DAYS`, see
[How far back it reads](#how-far-back-it-reads)), once per change of its page, and opens what
it states in words: promises you made (`commitment_owed_by_me`), promises made
to you (`commitment_owed_to_me`) and questions or choices nobody has settled
(`decision_pending`). Each such loop (`detector: llm_extract`) carries the
sentence that proves it; an item whose sentence is not in the thread is
dropped. A promise the header rules already hold (the same sentence of the same
message) gets no second one; a sentence with two promises ("I will send the
deck and I will book the room") gives two. A loop closes
(`closed_by: llm_resolved`) only when the model quotes a sentence that settles
or withdraws it and the code agrees: the sentence stands in exactly one later
message, someone who can settle the promise wrote it (whoever made it, or the
other person saying it arrived or is no longer needed), and it names what was
promised, or is a plain "I have sent it" or "no longer needed" while nothing
else is open in the thread. English, German and Russian are
checked by fixed word rules. In any other language the model must call the sentence
a firm promise, or the later one done or cancelled, and the same checks on who wrote
it and where apply; what it does not vouch for is left out. When in doubt the loop stays open until it is settled, closed by you, or too old
(`MEMRAIN_LOOPS_FRESH_DAYS`). A promise you put back closes only on such a
sentence written after that, or by you. Mail that opts out of model reads, and
muted senders and threads, are never sent. It spends at most
`MEMRAIN_DAEMON_LOOPS_EXTRACT_MAX_USD_PER_DAY` (default $0.50; about $0.0003
a thread):

```sh
docker exec deploy-memrain-1 bun run src/cli.ts config set MEMRAIN_LOOPS_EXTRACT 1
docker exec deploy-memrain-1 bun run src/cli.ts daemons enable loops_extract
```

The same switches are on **Features → Promises and follow-ups**, and
apply without a restart.

Automated and transactional mail (a shop's delivery notice, a bank's or a
utility's confirmation, a support ticket system) opens no promise to you and
no pending decision: a thread where every message from someone else is
machine or bulk mail by its headers or category, or that Gmail files under
Updates, Promotions, Social or Forums. Such a thread you never wrote in is not
sent to the model at all; in one you wrote in, only your own promises are
kept. `waiting extract --dry-run` lists such a page as `skipped:
transactional`. Loops of those types opened from automated mail before this
rule close with one command, preview first:

```sh
docker exec deploy-memrain-1 bun run src/cli.ts waiting cleanup-transactional --dry-run
docker exec deploy-memrain-1 bun run src/cli.ts waiting cleanup-transactional
```

They close as dropped (`closed_by: transactional`) and are listed under What
Memrain set aside, where Bring back puts one back for good.

#### How long a promise stays

Work promised in a meeting is usually followed up where the
brain does not look (a client's chat, a call), so a promise or decision read
out of a page stays on the list only while the page was active in the last
`MEMRAIN_LOOPS_FRESH_DAYS` days (default 7), or while its due date is ahead or
at most two days past. The `loops_sweep` and `loops_extract` daemons close the
rest as `stale` (`closed_by: staleness`, reason "older than 7 days with no
follow-up"); they are listed under What Memrain set aside, and Bring back keeps
one open until a newer version of its page. A newer version of the page that
names the item again counts from that day, when the page itself was active
within those days.

A promise of yours is asked about first. When it names a person or a due date
and was said at most 14 days ago, it stays until your morning digest has asked
"Still open?", and closes three days after that without an answer. When you get
no digest there is nobody to ask, and it closes at once. Set the days on **Features
→ Promises and follow-ups → Keep on the list for (days)**. Preview
before anything closes:

```sh
docker exec deploy-memrain-1 bun run src/cli.ts waiting freshness --dry-run
```

It prints how many would close per type and page kind (mail, meeting, chat),
with a few examples, and writes nothing; without `--dry-run` it closes them now
instead of at the next sweep.

#### How far back it reads

`MEMRAIN_LOOPS_EXTRACT_DAYS` (default 30, up to 3650) is how far back to look
for promises. Newest pages come first, at most 25 a run, inside the same daily
cap, so a year of history is read over some days. A mail thread quiet for more
than 30 days is read only when you wrote in it.

What is found in a page older than `MEMRAIN_LOOPS_FRESH_DAYS`, with no due date
ahead or at most two days past, is stored already set aside: it never shows in
the waiting list or the morning digest, and is listed under What Memrain set
aside with the reason "older than 7 days with no follow-up". One you ended
stays ended when its page is read again. **Today's priorities**
([DIGEST.md](../DIGEST.md)) can bring one back on the day it matters.

```sh
docker exec deploy-memrain-1 bun run src/cli.ts config set MEMRAIN_LOOPS_EXTRACT_DAYS 365
```

A conversation an earlier version read (cut in the middle, its speakers
unknown) is read once more when it is older than `MEMRAIN_LOOPS_FRESH_DAYS`.

#### Conversations: meetings, chats, Telegram notes

Mail is read by default; each other kind of conversation has its own switch,
off until turned on (on the same page, or `config set`):

| Switch | Reads |
|---|---|
| `MEMRAIN_LOOPS_EXTRACT_MAIL` (on) | mail threads |
| `MEMRAIN_LOOPS_EXTRACT_VOICE` | meetings VoiceNotes recorded (`voicenotes/`) |
| `MEMRAIN_LOOPS_EXTRACT_MEETINGS` | meetings from Teams, of a connected Microsoft account |
| `MEMRAIN_LOOPS_EXTRACT_FIREFLIES` (as `_MEETINGS` until set) | meetings from a connected Fireflies account |
| `MEMRAIN_LOOPS_EXTRACT_TELEGRAM` (as `_VOICE` until set) | notes sent to the Telegram bot (`telegram/`) |
| `MEMRAIN_LOOPS_EXTRACT_CHATS` | chat days a connector wrote (Teams, Slack) |
| `MEMRAIN_LOOPS_EXTRACT_NOTES` | your own notes, and your imported chats with an AI assistant ([below](#notes-ai-chats-and-documents)) |
| `MEMRAIN_LOOPS_EXTRACT_FILES` | documents of a connected drive that name you ([below](#notes-ai-chats-and-documents)) |

Nothing else is read: no transcript of a session an agent ran by itself, no
page the brain wrote itself (`synthesis/`, `reflections/`, `patterns/`,
`atoms/`), no diary (`life/`), no page copied in from another brain.

From a meeting the model names the action items you took on
("I'll send the offer by Friday", or a task given to you by name), promises
others made to you, and decisions left open that wait on you; a due date is
counted from the day of the conversation. Each item must quote a sentence of
the page word for word, in its own language, and must agree with who said it:

- your turns are found by your name (your display name, your person
  page's title and its `aliases`, the names in **Names people call me** under
  **My settings** (`MEMRAIN_OWNER_NAMES`), say your name
  in another script, and the meeting's Participants addresses that are yours)
  or, in a chat, by the provider's own mark on your messages;
- a speaker label that is one of those names counts as you too, so an
  account handle that older recordings use as a speaker label goes into the
  same **Names people call me** field;
- a recording labelled "Speaker 1", "Speaker 2" names no one, so code reads
  which label is you from the words, in a talk of two: a speaker who calls you
  by name ("Mark, ...", "thanks, Mark"; not reported speech such as "she told
  me: Mark, ...") speaks to someone else, and the label that address goes to
  (the one who answers) is you, when it never says or calls your name itself.
  When the reading model names another label, the recording has no label of yours;
- where that shows nothing (three speakers or more, or nobody says your name),
  a stronger model (Sonnet) is asked once per change of the page which label
  is you, for recordings and meetings, when a name of yours is known. Its
  answer counts only when it is certain or likely, names one or two labels of
  the page, and none of them calls you by name. Without a label of yours, no
  promise of yours or to you and no open decision is kept from the recording;
- a Telegram note, and a recording without speaker labels, is your own words
  only when your own bot or VoiceNotes webhook wrote it (also the same
  account's earlier n8n import, `written_by` `n8n-voicenotes`, from one of
  your own credentials, before the webhook's first write);
- a speaker's words never open another speaker's turn: a meeting's turns are
  its transcript lines, a recording's its time stamps;
- a promise of yours must sit in one of your turns, and a turn that calls you
  by name is someone else's whatever its label says ("Mark, I'll send you the
  price within an hour" is a promise to you); a retold one ("Alex said he'll
  send it", "I was told: I will pay") counts for nobody. A promise to you must sit in someone else's turn.
  A quote outside every turn (a meeting's summary) counts for nobody. Anything
  else is dropped, and that reading closes nothing;
- an open decision must say so in its quote (a question, or "decide",
  "choose", "approve" and the like), and a musing ("maybe", "let's think about
  it in May") only with an explicit "we need to decide". It must be yours to
  make: in one of your turns, or in someone else's turn that puts it to "you"
  (calling you by name, or in a talk of two). Another speaker's own choice
  ("we", "our team needs to decide", a client team's technical decisions) is
  dropped.

A page is read whole up to 120,000 characters; a longer one as its first 8,000
(a meeting's summary and action items) and its last 112,000 (how it ended).
One call per page revision, at most 4,000 tokens back: about $0.003 for a long
transcript, less for a short one, and about $0.025 more where the stronger model
is asked who you are; mail stays about $0.0003 a thread.

#### Notes, AI chats and documents

Nobody says these to anyone, so who spoke cannot decide whose a to-do is:

- **a note** is read only when every version of it was written by you, by one
  of your own keys, or by the brain. One somebody else wrote into the same
  source is not, nor is an answer saved from the chat (`chats/`);
- **a chat with an AI assistant** is read only when its importer recorded which
  turns are yours. What the assistant says it will do is no promise of yours.
  Chats imported before that was recorded are skipped, at no cost;
- **a document** (PDF, Word, PowerPoint, a spreadsheet, a saved mail; not plain
  text or code) is read only when it names you. The name is looked for in the
  database, at no cost. An item stands only when its line is next to your
  name, names your part in a contract ("the Tenant"), or speaks to the reader
  of a letter addressed to you.

A note holds dozens of lines, so only an item with a date ahead goes on the
list. The others are set aside at once (reason "written in a note or a document
without a date ahead"), where **Today's priorities** can bring one up. An item
counts from the day its line was first written. A line you tick off (`[x]`),
strike out or delete closes its item. At most six items are kept from one page,
and a changed page is read again after 20 hours at the earliest. A note costs
about $0.002, a document about $0.001.

#### Whose items they are

A conversation, note or document is read only in a source that is
yours: `default`, or a connector source. A source your own VoiceNotes URL
writes to, that no connector writes, is yours too, but only for the recordings
that URL wrote there (under its own principal) or the same account's earlier
n8n import did; anything else in it is not read, and another URL pointing
there makes it nobody's. Its loops are written in that source, behind the
page's own read rules, and show in your morning digest. A project source a
client pushes into names nobody as "me" and is not read.

Preview before turning a kind on; it asks the model (and pays for it) but
writes nothing, not even the record that a page was read:

```sh
docker exec deploy-memrain-1 bun run src/cli.ts waiting extract --dry-run --kind meeting --limit 5
```

It prints per page its slug, kind, each item (type, counterparty, quote, due
date, and why one would be dropped or set aside at once), who the stronger
model says you are where it was asked, and the cost.

### Reply check (optional)

With `MEMRAIN_LOOPS_REPLY_JUDGE=1` and the `loops_reply_judge` daemon enabled,
a cheap model (Haiku) looks at each open reply owed, RSVP owed, promise and
pending decision once per state, and closes the ones that do not wait on you
(dropped, `closed_by` `not_reply_needed`). Besides the thread it reads up to six
short pieces of what your brain holds about the person: messages you wrote to
them later in another thread, account or chat; earlier loops with them and how
you ended those; their person or company page and a few facts; and later notes,
meetings or calls that name them. So a partner's forwarded FYI, a recruiter's
cold mail, a pitch you never engaged with, a mail you answered from your other
account and an all-staff invitation leave the list, while a concrete question
to you that is still open stays. The judge does not
close a promise for its age: that is the rule under
[How long a promise stays](#how-long-a-promise-stays). The context is read as you, under your
folder rules, and pages that opt out of model reads are never sent. Each
verdict keeps a short reason and the page it rests on, shown by `waiting` and
`loops_list`.

```sh
docker exec deploy-memrain-1 bun run src/cli.ts config set MEMRAIN_LOOPS_REPLY_JUDGE 1
docker exec deploy-memrain-1 bun run src/cli.ts waiting judge --dry-run --include-closed 20
docker exec deploy-memrain-1 bun run src/cli.ts daemons enable loops_reply_judge
```

`waiting judge --dry-run` asks the same questions and writes nothing: per loop
it prints the verdict, the reason, the evidence page and the context pages it
was shown, then the spend (each question is a paid model call).
`--include-closed N` also asks about the N loops closed last as not needed,
`--source` and `--limit` narrow it. While the judge runs, the morning digest
lists only what it found needed, with the reason, and counts the loops it has
not checked yet on one line. When it cannot ask about an account's loops (the
daemon is disabled or paused, or a daily cap is used up), or its last question
there failed or got an answer it could not read, the digest lists the unchecked
ones after the others, marked "not checked", so an open loop is never hidden.
The judge's reason can rest on a page outside a caller's sources, so a caller
limited to some sources (`loops_list` with a scoped token, `waiting --source`)
gets no reason. **What Memrain set aside** lists what it closed,
with its reason, the promises set aside as too old or as automated mail, and
what you marked Not needed or Done or put off for later, in the
admin panel under **System → Problems**. Its **Bring back** button (or `waiting reopen <id>`,
or `loops_update` with `reopen`) puts back a loop, and the judge leaves it until
a newer message arrives; a promise of yours that you put back stays open
whatever else is written in the thread. With the switch off the digest lists every
open loop, unmarked.

## Read the list

```sh
docker exec deploy-memrain-1 bun run src/cli.ts waiting
docker exec deploy-memrain-1 bun run src/cli.ts waiting --type rsvp_owed --limit 20 --json
```

`waiting` refuses when the newest mail, chat or calendar sync is older than 24
hours, or when none ever ran. It prints the accounts that are behind and their
state (for example `needs_reconnect`). Fix the sync first; `--stale` shows the
list anyway, marked stale. When one account is fresh and another is behind, the
list is shown with a `behind:` line naming the one whose loops may be missing.

`loops_list` answers the same list for an MCP client, only from the sources the
client's grant can read, and refused on the public bearer. Each summary carries
a mail subject and a sender's name, so it comes framed as outside text, and the
answer says `stale: true` when no sync landed in 24 hours.

## Close and mute

```sh
docker exec deploy-memrain-1 bun run src/cli.ts waiting done 42      # handled
docker exec deploy-memrain-1 bun run src/cli.ts waiting drop 42      # not a real loop
docker exec deploy-memrain-1 bun run src/cli.ts waiting mute sender 42 --dry-run
docker exec deploy-memrain-1 bun run src/cli.ts waiting mute sender 42
docker exec deploy-memrain-1 bun run src/cli.ts waiting mute thread 42
docker exec deploy-memrain-1 bun run src/cli.ts waiting unmute sender 42
```

A loop you close stays closed until the thread moves on. A mute stops new loops
from that sender or thread and closes its open reply-owed loops (dropped, with
`closed_by` `muted`); promises and RSVPs keep their state. `--dry-run` lists what
a mute would close and changes nothing.

An unmute re-judges each loop the mute closed from the stored reply state, with
the same page rules as the sweep: a loop you answered since is closed as done,
one still owed reopens, one another mute still covers stays closed, and one
whose thread has no page left stays closed (`closed_by` `unmuted`). Loops you
closed yourself are never touched.

To see a loop again on another day, put it off: **Later** in the digest or on
the item's page, or `loops_update` with `later` and `until`. An item already put
off keeps its date when an older view or digest button puts it off again; the
answer names the date in force. It stays open and
leaves the digest until that day, or until the other side writes again in its
mail thread (for a mail or chat you owe an answer, until a new message). From
that day it counts as new: a promise nobody mentions for a week is asked about
and then set aside. `keep` leaves it on the list and keeps the judge off it.

`loops_update` does the same for an MCP client (`done`, `dropped`, `later`,
`keep`, `reopen`, `mute_sender`, `mute_thread`, `unmute_sender`, `unmute_thread`, with
`dry_run`), only inside the client's write source: a source the grant only reads
is out of reach, a client with no write source is refused, and the public bearer
never sees the tool.

## What is stored

Per connector item, a few flags and times: each message's sender as the page
shows it (name and address) and a hash of the address, whether you were in To,
and whether it was list mail, an auto-reply, a question, a promise or a thanks.
No message body is kept. A loop stores its type, a one-line summary (subject and
counterparty), and a pointer to the page. Mutes store a hash, never an address.

Thread states and loops are deleted with their page, and everything goes with
the source. A loop on a page that is deleted upstream is dropped on the next
sweep.

## Turn it off

```sh
docker exec deploy-memrain-1 bun run src/cli.ts daemons disable loops_sweep
```

Existing loops stay as they were; reply states keep being recorded by the sync.

## Related

- [ENABLE.md](./ENABLE.md): turning connectors and the scheduler on.
- [GOOGLE.md](./GOOGLE.md): connecting Google Calendar.

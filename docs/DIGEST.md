# The morning digest, wherever you read

Every morning Memrain can send you one message: the promises you have
not kept yet, what waits on you and today's calendar. A day with nothing in
it gets a short "Nothing waits for you today". It goes out at the digest time
(07:00 unless changed) in the digest time zone.

The message is short on purpose: the first line says how many things wait for
you, then come at most seven items, things to do before the calendar. The rest
is counted as "and N more" and stays in the list in Memrain. A promise that
names no person and no date is not listed; the digest says how many of those are
open and links to the list.

**Today's priorities.** With **Features → Today's priorities** on, an AI model
picks at most three things that matter most that day, an hour before the
digest, and they come first in it under "Today's priorities": one first step
each, why today and about how long it takes. A meeting of the day can get a line of
its own: what you promised the people there, what they promised you, or what to
have ready.

It reads your promises, decisions, replies and invitations owed of the last 400
days, the ones set aside as old included, and your calendar for the next three
weeks. Before it names a thing it looks in your later notes, mail and
conversations whether it is already done. When nothing shows it, the line asks
you instead of telling you. An old promise it names goes back on your list, so
**Done**, **No need** and **Later** work on it. It changes nothing else.

A thing comes back the next mornings until you answer. After five days without
an answer it rests for a month. The digest never waits for the model: when a
call fails or the daily limit is reached, it goes out without this part.

Under **My settings** you can leave it out of your digest and choose the
language it is written in. It reads only your own sources and never a page kept away from
AI. It costs about $0.10 a day, at most the daily limit of $1
(`MEMRAIN_DAEMON_DIGEST_ADVICE_MAX_USD_PER_DAY`).

**Still open?** A promise read out of a meeting or a chat that
nobody mentioned for a week is not dropped without a word. When it names a
person or a date and is at most 14 days old, the digest asks about it once, the
oldest first: one a day when the list is full, up to three when there is room. Press Done, No need or Later;
without an answer it is set aside three days later, and you can bring it back
from **What Memrain set aside**.

**When something may be missing** the digest says so in its last lines: an
account of yours that has not synced for a day, or a conversation the model
could not read after three tries.

With the **Reply check** on (see [connectors/LOOPS.md](./connectors/LOOPS.md)), an
item it could not check today is listed as "not checked", and the first line
says how many things wait for you and how many more may.

Turn it on under **Features → Morning digest** (the switch, the time and the
time zone), with background tasks and the **Morning digest** task (**System →
Tasks**) on. **My settings** holds your own part: a switch that stops your digest
and starts it again, with or without a Telegram bot, and where it goes. It also
says when the last one was sent and when the next one goes out, or what stops it.

## Where it goes

Under **My settings → Morning digest → Send to** you choose where your digest
goes:

- **Telegram**: every chat you linked and confirmed (see
  [connectors/TELEGRAM.md](./connectors/TELEGRAM.md)). New chats are added
  ticked; untick one to stop the digest there.
- **Slack, Teams, Google Chat**: any channel you added under
  **System → Problems**, **Where problems are sent** (see
  [NOTIFICATIONS.md](./NOTIFICATIONS.md)). Everyone who can read that channel sees
  your whole digest: names, subjects and reasons. Pick a channel only you read.
- **Email**: an address you type in. Email needs an outgoing mail server set
  up under **System → Services**, card **Email**; each email has a one-click
  unsubscribe link that stops only that address.

## Acting on an item

- **Telegram**: each item has **Done**, **No need** and **Later** buttons, with
  **Undo** after a press, which takes back that answer and no later one. Later
  hides an item for a week; an item already put off
  keeps its date, and the bot names it. You can also answer in
  your own words: "2 and 3 are done", "put 2 off for two weeks", "back to this
  on Monday", "keep 4".
- **Slack, Teams, Google Chat and email**: each item links to its page in
  the admin panel. The page asks you to sign in as usual, then shows the
  item with **Done**, **No need**, **Later** (a week, two weeks or a month) and
  **Undo**, and a link to the mail, chat
  or meeting it came from. The link in the digest itself grants nothing: a
  forwarded link, or one seen by someone else in a channel, opens only with
  your admin sign-in.

An item you put off comes back in the digest of the day you named, first in its list and marked "you
asked to see it again". It comes back earlier when the other side writes again in
its mail thread, or when a request you put off gets a new message. A week after
its day it is treated like any other: asked about once, then set aside. Until then it is listed under **What Memrain set aside → Later**,
where **Bring back** returns it at once.

## Delivery

Each destination gets at most one digest a day. When a send's outcome is not
known (a timeout, a dropped connection), Memrain records it as `uncertain` and
does not send it again that day; a mail server that did not answer before it
was given the message is tried again. One known limit: when Memrain stops
between sending to Telegram and recording it, the chat can get the same digest
a second time, because a repeated digest is better than a lost one.

A Slack, Teams or Google Chat destination that is refused three days in a row
(a removed webhook) stops and shows "stopped after repeated errors" under Send
to; tick it again to retry. An email address that the receiving
server refuses three times in a row is paused and opens an `email_bouncing`
notification (see [NOTIFICATIONS.md](./NOTIFICATIONS.md)); switching it on
again, changing the address or removing it clears the count.

Formats: Slack gets Block Kit (at most 50 blocks), Teams an Adaptive Card
(about 28 KB at most), Google Chat a card (32 KB at most). A digest too long
for its channel lists fewer items and ends with "and N more" and a link to
the full list. The email subject names only the day ("Your morning digest -
Friday, 11 December"), never an item.

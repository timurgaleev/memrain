# The morning digest, wherever you read

Every morning Memrain can send you one message: today's calendar, the
promises you have not kept yet and what waits on you. A day with nothing in
it gets a short "Nothing waits for you today". It goes out at the digest time
(07:00 unless changed) in the digest time zone.

With the reply judge on (see [connectors/LOOPS.md](./connectors/LOOPS.md)), an
item it could not check today is listed as "not checked", and the first line
says how many things wait for you and how many more may.

The digest ends with one line on what the background runs
learned since yesterday ("Learned since yesterday: 12 facts, 1 page filled in,
2 to review."), the same items the `learned` tool lists. It is a count only,
and it is not there when nothing was learned.

Turn it on under **Features → Morning digest** (the switch, the time and the
time zone), with background tasks and the **Morning digest** task on.

## Where it goes

Under **Features → Morning digest → Send to** you choose where your digest
goes:

- **Telegram**: every chat you linked and approved (see
  [connectors/TELEGRAM.md](./connectors/TELEGRAM.md)). New chats are added
  ticked; untick one to stop the digest there.
- **Slack, Teams, Google Chat**: any channel you added under **Sources →
  Channels** (see [NOTIFICATIONS.md](./NOTIFICATIONS.md)). Everyone who can
  read that channel sees your whole digest: names, subjects and reasons. Pick
  a channel only you read.
- **Email**: an address you type in. Email needs an outgoing mail server set
  up under **Sources → Channels → Email**; each email has a one-click
  unsubscribe link that stops only that address.

## Acting on an item

- **Telegram**: each item has **Done** and **Not needed** buttons, with
  **Undo** after a press, and a reply such as "2 and 3 are done" closes what
  it names.
- **Slack, Teams, Google Chat and email**: each item links to its page in
  the Memrain admin. The page asks you to sign in as usual, then shows the
  item with **Done**, **Not needed** and **Undo**, and a link to the mail, chat
  or meeting it came from. The link in the digest itself grants nothing: a
  forwarded link, or one seen by someone else in a channel, opens only with
  your admin sign-in.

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

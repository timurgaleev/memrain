# How to connect Telegram

A Telegram bot of your own lets you ask the brain and save notes from your
phone, and tells you when a notification opens. One bot serves the brain; you
link your own chat to it. A question gets an answer from the same engine as
the admin's **Ask**: the same model, spend caps and history. Anything else is
saved as a note.

## How it works

- **Inbound.** Memrain points the bot's webhook at
  `https://<your host>/hooks/telegram/<path token>` with Telegram's
  `secret_token`. Every update must carry both: the random path token and the
  `X-Telegram-Bot-Api-Secret-Token` header. Each is hashed and compared in
  constant time on its own; either wrong is a `404`. Memrain stores only their
  SHA-256 hashes.
- **Linking a chat.** You ask Memrain for a link on the Telegram card in the
  admin and get `https://t.me/<bot>?start=<code>`. The code works once, for
  10 minutes, and Memrain keeps only its SHA-256; a new link spends the
  earlier one, and you get at most 5 links an hour. Opening the link and
  pressing **Start** ties that chat to you, but **unconfirmed**: the bot sends
  a 6-digit number ("Open Memrain and confirm this chat with the number …")
  and answers, saves and notifies nothing until you type that number under
  **Is this you?** in Memrain, next to the chat's name and numeric id.
  Memrain keeps only the number's SHA-256; five wrong numbers drop the chat.
  So a link someone else uses gets them nothing: the number went to their
  chat, not to you, and you see a chat you do not know and select **Not me**.
  An unconfirmed chat not confirmed within 10 minutes is dropped. A chat
  already linked stays as it is: a link used in it changes nothing, and the
  bot says the chat is linked to someone else. You may keep several confirmed
  chats. A `/start` without a valid code, any message from a chat
  nobody linked, and every group chat get no reply at all. Only text
  messages are read. Chats belong to the bot: saving a token for another
  bot, or deleting the token, clears them.
- **Questions and notes.** `/ask <text>` is always a question and
  `/note <text>` and a forwarded message always a note. Any other text is
  read by a short utility-model call (Haiku, booked as `telegram-intent`) in
  whatever language it is written: a question (with or without a `?`, and
  questions about the bot itself), a note, or feedback on the morning digest
  (below); small talk is answered as a question. If that call fails or the
  budget refuses it, a message ending in `?` is a question and anything else
  a note. A note is saved as the page `telegram/<date>-<update id>` in
  your own personal source, or `default` on a brain without one, through the
  same write gate, secret scan and quarantine as any write. `/start` and
  `/help` say how to use the bot. A question that replies to one of the
  bot's messages (the digest, an earlier answer) gets that message as
  context; the chat engine still has no tools.
- **The morning digest.** Once you switch it on under **Features →
  Morning digest** in the admin, you get one message every morning at the
  time and in the time zone set there (07:00 unless changed): open
  promises, what waits on you and today's calendar; a day with nothing in it
  gets a short "Nothing waits for you". `/digest off` in your chat stops it,
  `/digest on` starts it again, and so does the switch under **My
  settings**. A digest goes to a chat at most once per
  local day, even when the time or zone changes after it went out. The same
  digest can also go to Slack, Teams, Google Chat or email
  ([DIGEST.md](../DIGEST.md), which also describes **Today's
  priorities**); each linked chat is one of its destinations
  and can be unticked there.
- **Acting on the digest.** The digest numbers promises and items waiting
  on you, and each item has **Done**, **No need** and **Later** buttons. A press
  marks the item in the digest (✓, ✕ or ⏰, its bold and italics kept) and
  swaps its buttons for **Undo**. A reply to the digest, or a plain message within a day of it,
  such as "I don't need to answer these emails" or "2 and 3 are done",
  closes the items it names (or all of them), and the bot lists what changed
  with an **Undo** button. Later hides an item for 7 days (one already put off keeps
  its date, and the bot names it); a reply such as
  "put 2 off for two weeks" or "back to this on Monday" hides it until that day
  (a year at most; with no day named, 7 days), and "keep 4" leaves it on the
  list. Every action is checked on the server: the chat
  still linked and confirmed, the item listed in that digest in that chat,
  the loop still open and in your own sources, under the folder rules. A
  button carries one id (an **Undo** also the time of the answer it takes back)
  and nothing else is taken from it. An item answered again since then stays as
  it is, and the digest shows how it stands. An **Undo** from before the update
  that added that time changes nothing: the bot says to bring the item back from
  **What Memrain set aside**. No need
  closes the loop as dropped with `closed_by` `owner_not_needed`, Done as
  done with `owner_done`; both show in `loops_list` and in **What Memrain
  set aside** (admin panel: **System → Problems**), and reopen with **Undo**,
  that list's **Bring back**, `memrain waiting reopen <id>` or
  `loops_update` `reopen`. A bot
  connected before buttons existed gets its webhook pointed here again,
  once, before the first digest with items, so Telegram sends button
  presses too; until that worked the digest has no buttons.
- **Answers.** A message from a confirmed chat is queued as a durable
  `telegram_update` job and Telegram gets its `200` at once. The job asks the
  same chat engine as the panel's **Ask**. The per-answer cap
  (`MEMRAIN_CHAT_ANSWER_MAX_USD`), your daily cap
  (`MEMRAIN_CHAT_USER_DAY_USD`, shared with **Ask**)
  and the brain's (`MEMRAIN_DAILY_BUDGET_USD`) all apply, and the model gets
  no tools. A message is a question or a note, never an instruction. Each
  Telegram chat keeps one conversation, listed under **Ask**. The chat and its
  link are checked again before the answer or note, and before every send: a
  chat unlinked while a message waits gets nothing.
- **Replies** are plain text (no Markdown or HTML parsing): the answer, then a
  `Sources:` line with the cited pages' titles, then, when
  `MEMRAIN_PUBLIC_URL` is set, a link that opens the conversation in the
  admin. A reply is cut to Telegram's 4,096 characters. When a cap refuses the
  answer, or nothing in the brain answers it, the bot says so in one sentence.
- **Webhook health.** The card asks Telegram (`getWebhookInfo`, at most once
  every 30 seconds) whether the bot's webhook really points at this brain,
  and shows it: delivering here, missing, or going to another host; updates
  waiting at Telegram; and Telegram's last delivery error with its time. When
  the webhook is missing or elsewhere, **Reconnect** points it back here. The
  card refreshes every 10 seconds while it is open.
- **Dedupe.** Telegram delivers at least once. Each `update_id` is taken once,
  so a re-delivered update is not answered or saved twice, and each gets at
  most one chat turn: if a restart interrupts an answer, the bot asks you to
  try again instead of paying for a second one. A note's page is named by its
  update id, so a re-run writes nothing new.
- **Notifications.** With **Tell the owner about problems** ticked, each new
  notification goes to each of your confirmed chats as one message: its kind and
  a link to it in the admin panel, never the problem's own text. Telegram delivery has its own state and
  retries, apart from the signed webhook (`MEMRAIN_NOTIFY_WEBHOOK_URL`): after
  5, 15, 60 and 240 minutes, then it is marked failed. A lost Telegram webhook
  is never sent here; add a Slack or Teams channel to hear about it
  (docs/NOTIFICATIONS.md).
- **The token.** The bot token is sealed in the connector vault (AES-256-GCM
  under `MEMRAIN_CONNECTOR_KEK`) and opened only to call
  `https://api.telegram.org`. It is never shown again, never logged, and
  Telegram errors are reduced to fixed codes such as `telegram_network`.

## Before you start

- `MEMRAIN_CONNECTOR_KEK` (or `MEMRAIN_CONNECTOR_KEK_FILE`) is set: it seals
  the bot token. `MEMRAIN_CONNECTORS_ENABLED` is not needed.
- `MEMRAIN_PUBLIC_URL` is the brain's `https://` address, reachable from the
  internet (the Cloudflare tunnel or the Caddy ingress). `POST /hooks/*` needs
  no bearer.
- Chat is on (`MEMRAIN_CHAT=1` with `MEMRAIN_DAILY_BUDGET_USD`), as for **Ask**.
- Notifications need the `notifications` daemon, as the webhook does:
  `MEMRAIN_DAEMONS=1` and `memrain daemons enable notifications`.

## Steps

### 1. Get a bot token

In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot` and
follow the prompts, or `/token` for a bot you already have. Copy the token
(`123456789:AA…`).

### 2. Save it and connect

1. Open the admin console (`https://<your host>/admin/`) and sign in.
2. Under **System → Services**, on the **Telegram** card, paste the token and select
   **Save token**. Memrain checks it with Telegram (`getMe`) before sealing it.
   Confirm with your passkey when asked.
3. Select **Connect**. Memrain calls `setWebhook` with a new path token and
   secret. Telegram keeps one webhook per bot, so this replaces whatever the
   bot was pointed at before (an n8n workflow, say) at once.
4. Tick **Answer messages**, and **Tell the owner about problems** if you want
   notifications there.

### 3. Link your chat

1. On the Telegram card, select **Link my Telegram** and confirm with your
   passkey. Open the link on the device where you use Telegram and press
   **Start**. The bot answers "Open Memrain and confirm this chat with the
   number …"
2. Within a few seconds the chat appears at the top of the card under **Is
   this you?**, with your `@username` and the chat's numeric id. Type the
   number, select **Confirm** and confirm with your passkey.
3. Ask the bot something, ending with `?`. The answer arrives within the chat
   engine's time limit (two minutes at most). Send anything else and it is
   saved as a note.
4. **Send a test to the owner** sends one message to each of your own confirmed
   chats.

A brain upgraded from a version where you approved chats keeps them, but
unconfirmed and without a number: they answer nothing until you select
**Confirm** (with your passkey) or **Not me** for each under **Is this you?**.
Confirm one only if it is your own Telegram.

## Moving a bot from another tool

Telegram sends a bot's updates to one webhook only, and a tool that is still
active can take the bot back (n8n re-registers its Telegram Trigger whenever
the workflow is activated or saved). In this order:

1. Save the bot token in Memrain (step 2 above), but do not connect yet.
2. In the old tool, deactivate every workflow or trigger that uses this bot,
   so nothing re-registers its webhook.
3. Select **Connect** in Memrain last.
4. Check the card: it must say Telegram delivers to this brain, with no
   recent delivery error. If it names another host, something re-registered
   the bot: deactivate it and select **Reconnect**.
5. Link your chat (step 3 above), confirm it, and ask a question.

To go back, see Rollback below.

## Disconnect, revoke, roll back

- **Disconnect** calls `deleteWebhook`; from that moment the hook refuses
  updates with `404`, whatever Telegram says.
- **Unlink** next to a chat stops answering it at once, whoever holds it.
  **Not me** drops an unconfirmed chat.
- **Delete token** disconnects and removes the sealed token.
- **Rollback** to another receiver: point the bot's webhook back there. For an
  n8n Telegram Trigger, deactivating and reactivating the workflow registers
  its webhook again. By hand:
  `curl -sS "https://api.telegram.org/bot<token>/setWebhook" -d url=<old URL>`.
  Either replaces Memrain's webhook; Memrain stops receiving updates.
- A connector key rotation (`memrain connectors rotate-kek`) reseals the stored
  token with the other connector secrets; nothing needs pasting again.

## Limits

- Telegram calls from a few addresses for every chat, so the limit per sending
  address before anything is looked up is wide: a burst of 2,000, then 50 a
  second. Over it the answer is `429`.
- A re-delivered update is dropped before any limit is charged. Then each
  confirmed chat has its own limit, a burst of 20 and 60 messages an hour, and
  all confirmed chats together 20,000 a day. Chats nobody confirmed (a
  stranger, a `/start`, a chat waiting for its number) have small buckets of
  their own (5 per chat, 2,000 an hour together), so they cannot use up the
  confirmed chats' budget. Over a limit Telegram still gets `200`, never a
  `429` it would retry: the message is dropped, and a confirmed chat is told
  once an hour that some messages were skipped. The limits are per process
  and start over on a restart.
- Chat turns run on worker slots of their own (`MEMRAIN_TELEGRAM_CONCURRENCY`,
  default 4), beside the general ones (`MEMRAIN_JOB_CONCURRENCY`), so a burst
  of questions does not hold back syncs and notifications, nor a long sync
  the answers.
- A reply that did not reach Telegram (no connection) is retried twice. One
  Telegram rate limits (`429`) is sent again after Telegram's `retry_after`,
  up to 10 minutes; a wait over 30 seconds puts the job back in the queue
  instead of holding a worker slot, and the chat stays held for the reply. A
  send whose outcome is unknown (a timeout, a `5xx`, a broken answer) is
  retried once at most: in rare cases, when Telegram took a message and then
  timed out, a reply or notification arrives twice. It only ever goes to the
  same chat that asked (or, for a notification, the owner's chat).
- A reply goes out under a send lease, with no database transaction open
  while Telegram answers. The lease ends when Telegram answers; after an
  unknown outcome it holds the chat for 10 minutes. A `/start` or a
  confirmation for a chat whose reply of an earlier linking may still be
  delivered waits for it: the bot says
  "try the link again in a few seconds", and neither the code nor the number
  is spent.
- The Telegram card lists 100 chats at a time, with **Show more** and the
  total.
- A body over 64 KiB is refused with `413` before it is read.
- One answer at a time: a message sent while an earlier answer (from Telegram
  or **Ask**) is still running gets "An answer is still on
  its way".
- The path token is kept out of every log line, error, job and response, and
  every answer carries `Cache-Control: no-store`. Memrain's own proxies do not
  log request paths; keep any proxy you add in front from logging `/hooks/`.
- `telegram_updates` keeps update ids and states for 14 days, never message
  text. The question and answer are stored as an **Ask** conversation and
  follow its retention (`MEMRAIN_CHAT_RETENTION_DAYS`). Link codes are kept as
  hashes for a day, then deleted. The maintenance cycle's purge phase deletes
  them, unconfirmed chats past their confirm time and ended send leases, in
  batches of 1,000; an expired unconfirmed chat is hidden and frees the chat
  before then.

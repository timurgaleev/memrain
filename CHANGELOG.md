# Changelog

All notable changes to this project are documented in this file. The format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Releases were renumbered to 0.x: the ones first tagged 1.x and 2.x are 0.1 to 0.25
now, as listed under [Version numbers](#version-numbers).

### Version numbers

Each old minor release became the next 0.x minor, in order; the patch number is
kept, so 1.15.1 is 0.16.1. The archive tags of the pre-rename releases below
keep their names.

<details>
<summary>Old → new</summary>

| Old | New |
| --- | --- |
| 1.0.x | 0.1.x |
| 1.1.x | 0.2.x |
| 1.2.x | 0.3.x |
| 1.3.x | 0.4.x |
| 1.4.x | 0.5.x |
| 1.5.x | 0.6.x |
| 1.6.x | 0.7.x |
| 1.7.x | 0.8.x |
| 1.8.x | 0.9.x |
| 1.9.x | 0.10.x |
| 1.10.x | 0.11.x |
| 1.11.x | 0.12.x |
| 1.12.x | 0.13.x |
| 1.13.x | 0.14.x |
| 1.14.x | 0.15.x |
| 1.15.x | 0.16.x |
| 1.16.x | 0.17.x |
| 2.0.x | 0.18.x |
| 2.1.x | 0.19.x |
| 2.2.x | 0.20.x |
| 2.3.x | 0.21.x |
| 2.4.x | 0.22.x |
| 2.5.x | 0.23.x |
| 2.6.x | 0.24.x |
| 2.7.x | 0.25.x |

</details>

## [Unreleased]

## [0.63.0] — 2027-01-02

### Changed
- Two statements that disagree are settled at night when their dates give the answer: the older one
  ends on the day the newer one starts. This needs a later start, a newer statement that is no less
  trusted and open to every reader of the older one, and a clear succession: two values of one trait,
  a figure whose newer text says that it changed, or a pair the paid comparison called outdated.
  Everything else still waits under **Contradictions to check**. No model is called. Each decision is
  under **Written overnight** and in `learned` as `conflict_settled`, with an Undo; if the newer
  statement is later withdrawn as wrong, the older one holds again.
- Two figures that one page gives for one day (two offers, a line and its total) no longer count as a
  disagreement. Migration 295 removes the open questions about such pairs; the facts stay.

## [0.62.0] — 2027-01-02

### Removed

- **The skill optimizer.** `memrain skillopt eval`, the `skill-optimizer` skill and the settings `MEMRAIN_SKILLOPT_ENABLED` and `MEMRAIN_SKILLOPT_MAX_USD` are gone. It was off by default and every run cost money. Your own agent improves a skill now, without a paid check: ask it to "optimize this skill" and the `skillify` skill tests it on three real tasks, makes the smallest edit, and keeps the edit only if it did better. Your skills, their versions and the free routing test stay. If you had set one of the two settings, `memrain config unset` removes the leftover line; it has no effect any more.

## [0.61.0] — 2027-01-01

### Added

- **Predictions**, a page with the predictions found in your notes. Say whether each came true; Results shows who and what was right most often. It replaces Calibration. A deadline named in the sentence, such as "by June 2027", is understood, and Find dates does it for older predictions, free, after showing what it found.
- **What apps may do** (Apps): choose one of three ready-made sets of rules or write your own in plain words, see what your apps reported, and put the skills they wrote live, off or back. Also `memrain policy preset`.
- **Kinds of pages** (Features): add kinds such as contracts or customers, give them folders, and move the notes already there after a preview. Memrain suggests a kind when a folder holds many plain notes; none is switched on by itself.
- **Saved questions**: keep a list of questions and get one page per question, kept up to date overnight.
- **Written overnight** (To review): every page, fact and promise the night added in the last 7 days, with Keep and Undo and how often an app opened the page.
- **Two notes that disagree are shown to you.** A different job, employer or other trait of one person appears in Approvals with both sources; before, the newer note silently won. Two figures for the same thing and month are listed under Contradictions to check, without any AI call. A change planned for a later day leaves today's value in place until then.
- Your publications: Test also estimates what making a feed searchable can cost.
- **GitHub comments, reviews and comments on lines** are on the page of their issue or pull request. They are read when an item is new or changes; items stored before stay as they are until they change on GitHub.
- The code tools understand JavaScript (.js, .jsx, .mjs, .cjs), and say when the index is not ready, is being read, or could not be checked.
- **Where calls come from**: Memrain can keep the internet address of each call and the name the app gives itself. Off until you turn it on under Calls by apps; turning it off deletes what was kept.
- For apps: read many pages in one call, save up to 50 in one call (`page_put_many`), ask for one tool by its name, open a page with `fetch`, list to-dos by person or number, list pages by their own fields, find a person by phone number or mail address, and see everything about one person that disagrees. New tools: `takes_supersede`, `page_kinds`, `page_kind_explain`, `page_kinds_change`.
- An agent sees what is left of a budget before it acts, can correct or undo an action it reported, and knows four more kinds of action: dispute, return, use, remind.
- Two health checks, `abandoned-threads` and `calibration-freshness`.
- **What you write on an imported page stays.** Your words on a mail, chat, file or meeting page survive the next import, under "Notes added to this page", and are never read as the sender's words. A correction you make there stays until the text at the source changes.
- **Deleted for good stays out**, also when the item changes at its source. "Deleted for good" on Notifications lists these items, and Allow again lets one back in.
- **Your publications by the address you know**: a blog's home page, `youtube.com/@name`, a playlist or a show on Apple Podcasts. Memrain finds the feed and shows it before you add it. Add a single post or video by its link, and search the whole catalog.
- **Each of your works is stored with its full text** (up to 60,000 characters), kind, length, topics, authors and guests, on one page per work. Works stored earlier keep their excerpt until they change or you press Get the full texts, which names the price first. New commands: `memrain works list`, `works add`, `works refresh`.
- **Forwarded messages in Slack and Teams keep their text**, with who wrote the original and when.
- Text in SmartArt diagrams on PowerPoint slides is read. The ChatGPT import keeps voice conversations and canvas documents; the Claude Code import keeps what you typed while it was busy and why you refused a tool.
- Apps: **Sign everyone out** ends every sign-in of one app and keeps its permissions. Calls by apps opens a call to show which kinds of things the app sent.
- A page in the docs says what Memrain protects, and what it does not.

### Changed

- **Overnight insights is one card with a main switch.** Turning it on shows the price first and starts only Takeaways; turning it off stops every part and keeps each part's choice. Each step has its own switch, and topics and opinions share one row. Nothing starts because of the update: where the old chain was off, the steps stay off. See UPGRADING.md.
- **Nothing is paid for twice at night.** A saved question, topic summary or track record is asked again only when something it reads changed. A spending limit of 0 means no spending for topic summaries, the contradiction check, `think` and the facts backfill.
- **Connected apps load a tool list about 30% smaller**, with no tool removed. New connections start with a short list and ask for more when needed; existing ones keep theirs. Change it under the app's permissions, "Shown at the start".
- Apps limited to Everyday tools can now also correct a fact, add an event, list to-dos, ask for more tools and use `fetch`. Apps save what you ask them to keep and replace a fact when you correct it; ordinary saves are no longer marked as destructive, deletes still are. Errors say what to do next.
- **Allowing an app to spend, cancel, sign up, dispute, book or renew now means "allowed, but ask me each time"**, and so does anything else that costs money. `--without-asking` means no question. Rules you have today do not change, except that a rule with a limit asks when the app names no amount. Without any rule, apps follow their own approvals. A new rule takes the place of the old one about the same thing.
- Minutes an app saved count as confirmed only when you repeat the number. Money it says came back frees a limit only after you confirm it. The ledger shows totals per merchant or person. `log_action` refuses `request_id` together with `action_id`, and the same `request_id` with other content.
- **A prediction is judged only after its deadline and only by what happened later.** Your answer always wins. Those already judged are not judged again unless you start it, after seeing the price.
- An opinion of somebody more trusted is replaced as a whole or not at all; `takes_add` puts another view beside it. A found opinion names who holds it, so apps limited to the holder `world` see fewer new ones. `/admin/api/calibration/profile` is gone; use `/admin/api/predictions/summary`.
- "Learned on its own" on Home fills by itself and keeps its list for 60 days, and your agent tells you at the start of a session how many new things there are.
- Your own app, if you allow "Change settings and read server health", can read the server's health. About spaces it does not read it gets only numbers. An app that has this permission today can do so after the update.
- The code index is read by a background job after each start, so a restart no longer loses it. `MEMRAIN_CODE_EMBED_MAX_USD` holds for a whole sweep, restarts included. When a code folder is missing, empty or unreadable, the code tools say `unknown`.
- With `MEMRAIN_HTTP_TRUST_PROXY=1` the call log believes the proxy's header only from the same machine or container network. A conversation pushed by `memrain transcripts push` shows in Calls by apps.
- **Plain questions are also searched by their words**, not only by meaning. Results show the paragraphs that answer; a short chat, meeting or mail thread comes whole. An answer too large for the app names the rest, with a ready call for the next part. A good match in an ordinary folder is no longer pushed below a weak one in a favoured folder.
- **Search quality is one choice**: Basic, Balanced or Thorough, with the price of each. It applies at once. Your present settings stay; if they match no level the card says Custom. Thorough no longer rewrites the question with an AI call and sorts 50 results again instead of 30.
- **You stay signed in to Admin when Memrain restarts.** It asks for your passkey again before a sensitive change. This update itself still signs every admin out once. Migration 286.
- Status shows background tasks with the reason when one failed, Tasks says what worked and what failed in the last 24 hours, and Office uses the same names as Tasks.
- Going back to an older version of a page keeps the facts, takes and dated entries saved since, and the answer lists them.
- The word patterns that held back "junk" pages are off by default. Pages held earlier stay held; `memrain quarantine` and the doctor count them.
- `memrain jobs cancel`, `retry`, `remove` and `submit` refuse `--dry-run`, which they accepted and ignored. `memrain jobs` and `memrain config` refuse extra words instead of dropping them: put a value with spaces in quotes.
- Servers with Caddy send pages compressed.

### Fixed

- **Your own words on an old mail or chat page are kept**: a page that carries your notes is never deleted by the age limit, and a note written while the page moves to another month is not lost.
- **A chat is saved whole or not at all**, two imports at the same time no longer lose a turn, and a saved message is removed only when its own id or its whole text says so, never because a similar one came in. An older log that arrives late adds what is missing and replaces nothing. An interrupted import is completed by the next one, and a long chat that did not change is imported again quickly.
- **Expand short pages no longer replaces the text and title of a page.** It adds a section below and keeps the page's own words, fields and other names.
- An archived document was erased when its archive time ended. It stays until somebody deletes it.
- On the built-in database, a request no longer sees or loses data because of another request's unfinished transaction.
- A saved page is never reported as failed when a later step fails.
- Predictions: a result entered by hand counts, changing it keeps its evidence, a rejected opinion no longer comes back when its note changes, and editing a note no longer removes its predictions from the record. Outdated opinions reads opinions on pages, skips answered ones, and no longer pays for the same ones every night.
- A recurring theme could come from one single conversation. It now needs three.
- `memrain page-retype` could overwrite the kind of a page that changed while it ran, and editing a file in a synced folder set the kind of its page back to "note".
- In a code file without functions or classes, each part showed the line numbers of the whole file. A GitHub comment list that breaks off half way no longer replaces the full one.
- A text sent to `/ingest` no longer stores the sender's address and app name in its background job.
- **A database restart no longer fails running work.** Memrain waits and tries again, and a job whose work is done is not run, and not paid, a second time. A result the database refuses for good closes the job as failed, with the reason.
- **Saving pages at the same time no longer makes the writers wait for each other.** A large page is written in batches, and the shared counter is held only for the last moment of the write.
- **Answers written under or between quoted mail are stored**, with English, German and Russian reply headers, and text a mail hides from its reader is left out. Mail already stored stays as it is until the thread gets a new message.
- **Importing mail reads the text about four times faster**, so the first import of a large mailbox takes less processor time.
- **Excel dates and percentages read as you see them.** A date was stored as a number such as 46098, and 12.5% as 0.125. Text files from older Windows programs are no longer full of "�". Save a file again to get this for one read before.
- **A chat imported again from a shorter file keeps its earlier messages.** Messages you took back still go. A pushed chat that could not be saved says so, and the next push tries again.
- Words such as "left" are read in context, in English, German and Russian: "She left a note" no longer ends where somebody works.
- A note, a fact or a tag on the page of one of your publications no longer stops its updates. Feeds from FeedBurner and feeds that are not in UTF-8 are read correctly. An unchanged feed no longer rewrites its pages.
- Imported agent chats hide three more kinds of password: piped into `sudo -S`, under a "Password" heading, and followed by "(the new password)".
- The same note sent to `/ingest` on another day is kept as a new note. `memrain transcripts push` says when a log was sent before, and sends a log whose job had failed again.
- Embedding stops when the model does not answer twice in a row. `memrain doctor` reports jobs that waited for over an hour while no worker runs, and refuses a `--max-usd` or `--max-jobs` that is not a number.
- A first start in a database that holds another program's tables is refused, and nothing in it is changed.
- "These are different people" stays decided after a page is renamed. `memrain lint --fix` removes only a line that announces the page, never a line with content. `memrain page-versions prune` no longer fails when the export file is slow to write.

## [0.60.1] — 2026-12-31

### Fixed

- **Dated lines in a page's text reach its timeline on Postgres.** A dated bullet under a `## Timeline` heading, a `### 2026-12-01 — title` heading or a `[Source: X, 2026-12-01]` note was stored with the page and left out of its timeline. An existing page gets its missing entries the next time its text is changed.

## [0.60.0] — 2026-12-31

### Added

- **All your promises on one page.** Promises in the menu lists what you promised, what others promised you, who waits for your answer, and older promises to check, with Done, Not needed, Later and Undo. Search, source and date narrow the list.
- **Forget a wrong fact.** Matching copies go too, and the same source does not teach it again.
- **Download the pages** gives one ZIP file of plain text files.

### Changed

- **Every paid model call goes one way.** Its full maximum is set aside in one step against every limit that applies, before it is sent, and settled once afterwards: charged, known to be free, or unknown. An unknown one counts until midnight UTC. A call that cost more than was set aside now counts in full. Migration 283 keeps the price a half-price batch was sent at.
- **Search goes on at the daily limit.** It finds pages by words only and says so (`search_notice`).
- **Spend tells what is not known.** "Spent today" and "Set aside today, cost not known yet" are two figures; a limit of zero reads "paid calls are off"; a total with calls of unknown cost says it is not complete.
- **Long pages open in parts**, with Show all. A passage opens at its place.
- **A recording sent again keeps your work.** Text you added to its page stays, a transcript you changed is not replaced, and a page you deleted stays deleted. The VoiceNotes card says what happened to the last recording.
- **Undo in Telegram takes back only its own answer.** An Undo button sent before this release changes nothing and says where to bring the item back.
- **To review** reaches and searches every proposal and held entry, and says what a yes does.
- Below 1100 px every table is a list of cards with its labels. Numbers that wait for a restart, failed reads and unknown values each say so instead of showing an old value or 0.

### Fixed

- **A cut text never replaces a whole or clearly longer one**, and a capture that runs late or again does not write over a newer one or over what a person saved.
- **Renaming a page keeps its promises, answers and mutes**, also while the page is being read for promises.
- **Answers check their quotes and sources**, and Search and Ask say when they did not finish.
- **Topic pages of a large memory are not written, and paid for, again every night** when their sources and the model are unchanged.
- A file of exactly the size limit is no longer reported as cut; `allow_shrink` works on pages over 256 KB.
- A folder on the server that is no longer read raises an alert. Migration 281.
- The Promises list opens in about a tenth of a second on a large memory; it took two seconds.
- The address book can never be opened to others.
- **Revoking a key ends that key only** and is recorded. A name that several active keys share is refused; `memrain auth revoke <name> --id <id>` names one.
- "Save them in" for pages about people is a list of the sources that work, not a free text field.
- **One run at a time works on a Telegram message.** A note sent twice never writes over a page, a question gets one answer, and a reply Telegram accepted is not sent again while the server runs. After a restart a pressed button is finished without doing the action again, and quick presses leave the buttons as the items stand.
- **Approving a replacement for a standing rule finishes** on Postgres; the card stayed in the list. A correction sent or approved while its page is being renamed no longer leaves a card that cannot be approved, or a second copy of the fact.
- A Telegram message that arrives in the moment the server stops is no longer lost, and a finished answer is kept and sent when the database fails for a moment.
- A new Telegram link stays on the page when an earlier link was used.
- Two apps never read the same when you give access: part of their ids is shown until they differ.
- Lists of notifications no longer skip entries made in the same millisecond.
- When a conversation or a long document gets shorter, a part that somebody else wrote on stays as it is, and search still finds it. The transcript import says how many it left. A page of yours that only names a part or a document in its header stays too, also when the document is deleted at its source or the account is disconnected.
- `pages versions prune` leaves out a page that a sent text still waits for, and says how many pages these are, how old the oldest text is, and how to see or cancel the oldest one. It keeps the last imported text of a page, unless the import said that the text is whole.
- Retrying a text sent to `/ingest` that was not written starts it afresh, also after it was cancelled. One that was written is not written again. Cancelling a text that is being written stops it, unless it was saved already.
- `/ingest` says when a text was sent before and what became of it, instead of calling it queued. Nothing new is written then.
- Two imports of one conversation at the same time no longer mix or delete each other's parts: the one that began last stays.
- A page that holds only the first part of a long file keeps your edits, also after the file was renamed and old versions were pruned, for folders, connected drives and `memrain capture --file`. The file is held back and not sent again on every run. Files of a folder stored in part are read again once after you raise the limit. Files stored by an earlier version, which did not say whether the text is whole, are read again once after the update; a page whose text stays the same is not written again and costs nothing.
- A folder push no longer leaves an undone edit on the page when the server was behind and still had that edit to write: the next push puts the file's text back.
- A folder push reports a file that the server accepted but could not store, at its next run. Before, it counted as sent. A new file time alone sends nothing.
- `memrain capture --file` no longer writes over a captured page you edited, and keeps the notes and facts Memrain added to it.
- A note or fact Memrain adds to an imported page no longer stops later imports of its file.
- A moved file whose page is held back stays in search. Deleting or renaming a page never removes another page from search.
- Stop, and the end of the day, are checked right before a half-price batch is sent. Spend shows an unknown cost as unknown, not as $0, also when you set a price later.
- A note saved at the address of a page that was just deleted, or whose file was just removed, keeps its place in search.

## [0.59.0] — 2026-12-30

### Added

- **The VoiceNotes link can be shown again.** Services in Admin has Show the link next to an active link: whether it works, when it was made and the last recording that came through it. The server keeps a sealed copy under the connector key and asks for your passkey first; a link made before this release can be shown after its next recording arrives. Without a connector key no copy is kept and the card says so. Migration 280.
- **`page_list` takes `recorded_by`** (`voicenotes`, `teams_transcripts`, `fireflies` or `hand`) to list the meetings of one recorder.

### Changed

- **Teams and Fireflies are separate.** Each has its own filter on the Meetings page and its own switch for promises (`MEMRAIN_LOOPS_EXTRACT_FIREFLIES`) under Features. Until it is set, the Fireflies switch follows the one it was part of, so nothing starts or stops being read. Migration 279.
- **Replace the link asks first.** It says that the link in VoiceNotes stops working and that recordings do not arrive until the new one is pasted there; nothing changes until that is confirmed.

### Fixed

- **The Meetings page shows meetings, each with what recorded it.** The panel dropped the filter on its way to the server, so the page listed every page and marked them "Written by hand". For the same reason "Only meetings" in the panel's search had no effect and Load more on a page list repeated the first page. The panel's own checks now refuse an argument the server would drop.
- **A list of long pages opens in the panel.** Lists were read with the full text of every page, which they do not show; 50 long transcripts passed the size limit of an answer and the page showed an error.

## [0.58.0] — 2026-12-30

### Added

- **One place for every meeting.** Library has a Meetings page: every recorded conversation, newest first by when it took place, with a small mark for what recorded it (VoiceNotes, Teams, Fireflies). Meetings recorded before are there too. Nothing was moved: addresses, links, history, facts and promises stay as they were.
- **Search and lists can show meetings only.** `search`, `query` and `page_list` take `kind: "meeting"` or `kind: "other"`; the pages of a meeting list carry `held_at` and `recorded_by`. Search in the panel has the same choice.

### Changed

- **What VoiceNotes records is called a meeting everywhere**: Home, Library, page view, settings, notifications, docs. It was shown as notes or voice notes, one heading with what is sent to the Telegram bot.
- **Notes sent to the Telegram bot have their own switch** for promises, `MEMRAIN_LOOPS_EXTRACT_TELEGRAM`, under Features. Until it is set it follows VoiceNotes' switch, so nothing starts or stops being read. Migration 278 adds it to the stored reading choices.
- **A promise that two recordings of one meeting hold is listed once.** When VoiceNotes and Teams both recorded a call, a promise in the same words, to the same person and with the same date shows once in the list, in the digest and in the advice. The other is kept and comes back when the first one's page goes.

### Fixed

- **`get_recent_transcripts` no longer shows a remote caller the text of a page that is held back** for looking like junk or an attack; it gives the title and why, as `page_list` does.

## [0.57.2] — 2026-12-30

### Fixed

- **With a daily limit set, no paid call leaves uncounted.** A script that opened the database without the spending log could call the models past `MEMRAIN_DAILY_BUDGET_USD`, and nothing showed on the Spend page. Such a call is now refused before it is sent.
- Commands that skip the database upgrade, such as `memrain import-calls`, now write what they spend to the spending log and count against the daily limit.

## [0.57.1] — 2026-12-30

### Fixed

- **A newly added app signed in but found nothing.** An app added in Admin or with `memrain auth register-client` had no permission to read anything. It now reads what is open to new apps, from its first call. Apps that already work are not changed. If an app you added earlier finds nothing, open **Permissions** and choose what it reads.
- A new code issued to replace an old sign-in reads what the old one read, instead of nothing.
- Cutting off a sign-in also cancels a new code that was waiting to replace it.

### Changed

- Where a brain has a named owner, an app added in Admin is the owner's at once.
- **Add an app** no longer offers "Also reads": it had no effect, because what an app reads is set under **Permissions**. The steps for Claude and ChatGPT now say what happens after **Connect**.
- `memrain auth enroll --replaces` refuses another source or read list: the new code reads what the old one read.

## [0.57.0] — 2026-12-30

### Added

- **You name your keys.** Under Apps, a new key gets the name you type, such as "Claude Code, laptop", and **Rename** under **Manage** changes it later. The key keeps working. Every list, log and chart shows the new name.
- **Home says how much Memrain holds for you**: files, emails, calendar and meetings, chats, notes and facts. Each number opens the list behind it.
- **Pages** lets you choose a type from a list with the number of pages of each.
- **Facts** finds people and topics that have facts but no page yet, with how many facts each has.

### Changed

- Held facts and notes on To review can be searched and are shown a page at a time, so an old one can always be reached.
- Problems and Labelling show the whole list, a page at a time, with the real total.
- Timeline shows up to 1,000 events instead of 20, the last 7 days newest first, has a search field, and says so when there are more. Apps that call `chronicle_since` or `chronicle_on_this_day` with a higher `limit` get what they ask for.
- A page shows up to 200 of its versions instead of 10, and Facts about a person or topic up to 200 facts instead of 50.
- File types, spaces, accounts, apps and AI models are shown by plain names instead of internal ones.
- Lists that refresh themselves keep every row that was opened with Show more.

### Fixed

- The graph says so again when a page has more than the 60 links it draws.
- An update no longer stops, with the server left off, because pages deleted over 30 days ago were cleared as it started. The check now compares live pages.
- The numbers on Home, the list of facts and the graph's most connected pages no longer read every page's text from the database.
- A list that could not load its next page stopped without a word. It now says so and offers **Try again**.
- The page list and the graph's most connected pages open several times faster on a large brain.

## [0.56.1] — 2026-12-30

### Fixed

- The morning digest names the year of a due date that is far away: "due 31 Dec 2027", not "due 31 Dec".
- A priority made of several promises shows the earliest due date among those still open, not the first promise's.

## [0.56.0] — 2026-12-30

### Added

- **A menu in two parts.** **Mine** has Home, Ask, Library, To review and My settings. **This server** has Connected accounts, Apps, Who can read what, Features, Spend and System. Library holds Search, Pages, Graph and Timeline as tabs; System holds everything about the server itself. On a phone the tabs are one list.
- **Who can read what** answers in a sentence. Choose a source and read who can see it. One button changes it and says who gains and who loses before anything is saved. The table is still there under **Show as a table**.
- **Stay signed in.** Choose under System → Security how long a sign-in lasts, 1 to 30 days (`MEMRAIN_STAY_SIGNED_IN_DAYS`). Until you do, it is 12 hours as before. Lowering it ends older sign-ins at once. What needs your passkey still asks for it, and a restart of the server still signs you out.
- **Services**, under System, holds what the server itself is connected to: the Telegram bot, the sending mail address and the VoiceNotes link.
- The daily limit can be changed on **Spend**.
- A feature that is on but waits for something else says **Waiting**, why, and has a button that fixes it.

### Changed

- New names: Sources is **Connected accounts**, Connect an app is **Apps**, Sharing is **Who can read what**, Access is **Rules**, Approvals is **To review**, Notifications is **Problems**, Background tasks and Jobs are **Tasks**, Request log is **Calls by apps**, Activity and Settings are now **System**. Old addresses open the new pages.
- The setup guide is gone. What is left to do stands on Home.
- Each notice says in plain words what happened and which page fixes it.
- On To review the buttons say what they do: **Keep it out** or **Save anyway**.

### Fixed

- **Sign out everywhere** says so when it could not end the setup links nobody has used. You stay signed in on that browser and can press it again. Before, it looked finished.
- Deciding on a held page while an app was saving it could fail. Both now go through.
- A key without limits is now listed at every source it can read on Who can read what. Before, the page left such keys out.

## [0.55.0] — 2026-12-29

### Added

- **My settings.** Your own choices have a page: whether you want the morning digest and where it goes, whether it starts with Today's priorities and in which language, and the names people call you.
- **A page for each feature** says what it does, with an example, what it reads, who sees the result, what it costs and what happens when you turn it off. Its detailed settings are there too, so a card on Features shows only its main switch. Switching off something others depend on names what stops with it.

### Changed

- Clearer names: What to do first is now Today's priorities, Promises and to-dos from conversations is Promises and follow-ups, Close what needs no answer is Reply check, Links that disagree is Contradictions to check, Repair missed text is Search catch-up, Better search order is Best match first, and Search mode is Search depth. The settings behind them are the same.
- Without a Telegram bot your digest has a switch of its own. Before, you had to untick every place it goes to. The choice stays when you add a bot or forget it.

### Fixed

- Switching Today's priorities off while the model is choosing them stops them that morning too. Before, the finished advice was still stored and could put an old promise back on your list.

## [0.54.0] — 2026-12-29

### Added

- **What to do first.** An hour before the morning digest an AI model picks at most three things that matter most that day and puts them on top, each with a first step and why today. It looks through a year of your promises, checks in your later mail, notes and conversations whether they are already done, and asks when it cannot tell. Before a meeting it reminds you what you and the people there promised each other. Off until switched on under Features → What to do first.
- **How far back.** Promises and to-dos from conversations can be read from more than the last 30 days: set the days on the Features card (`MEMRAIN_LOOPS_EXTRACT_DAYS`). Old ones do not flood the list: they are kept under What Memrain set aside.
- **Notes, AI chats and documents.** Promises and to-dos are also read from your own notes, your chats with an AI assistant, and documents in Google Drive, OneDrive and SharePoint that name you. What has a date ahead goes on your list; the rest waits for What to do first. Two switches on the same card, off until you turn them on.
- In a recording that names its voices only "Speaker 1", "Speaker 2", a stronger model is asked once which one is you, so your promises in it are no longer missed.

### Changed

- A long conversation is read whole, up to 120,000 characters, instead of its beginning and end.
- The value card no longer counts promises set aside for their age as closed.
- `loops_list` leaves out items read out of a page the caller may not see.

## [0.53.0] — 2026-12-29

### Added

- **Put it off.** Each item of the morning digest has a **Later** button, and in Telegram you can answer in your own words: "put 2 off for two weeks", "back to this on Monday". The item leaves the digest and comes back that day, or earlier when the other side writes again. The same works on the item's page in Memrain and for assistants (`loops_update` with `later` or `keep`).
- **Still open?** A promise from a meeting, a voice note or a chat no longer disappears after a week without a word. When it names a person or a date, the digest asks about it once, the oldest first, three a day at most.
- The digest says when something may be missing: an account that has not synced for a day, or a conversation the model could not read.
- Features and Notifications show the same state of the digest: on or not, where it goes, when the last one was sent, when the next one goes out, and what stops it. `daemons_status` has it for assistants.

### Changed

- The digest is shorter. The first line says how many things wait for you, things to do come before the calendar, and there are at most seven items. The line about what Memrain learned overnight is gone (the `learned` tool still lists it).
- The reply judge no longer closes a promise from a conversation because it is three days old.
- A mail someone waits for an answer to is listed after 12 hours, not 24, so yesterday afternoon's mail is in this morning's digest.
- The button "Not needed" is now "No need".

### Fixed

- The morning digest could be shown as not active while it was being sent. **Send it** now switches its background task on as well, and every page reads the same state.
- A conversation the model answered about in an unreadable way was never read again. It is now tried three times, six hours apart.

## [0.52.0] — 2026-12-28

### Added

- **Your rows stay yours.** An assistant's page write no longer changes or drops a fact or take row that you, or a more trusted writer, put on the page. The rest of the write is saved, your row stays, and what the assistant wanted waits for your decision on the Approvals page (or `memrain trust proposals`). The answer lists the rows that stayed in `kept_rows`.
- Memrain warns 15 days before Microsoft ends a sign-in that nothing used for 90 days, and 14 days before a GitHub token ends: as a notice, in `memrain doctor` and on the account.
- **Private senders** have a card of their own under Sources, Accounts.
- A running job can be cancelled. Cancelling a job also cancels every waiting job below it.
- Names with accents are found with and without them: "Jose" finds "José", "Muller" finds "Müller". No page is embedded again.
- A promise nobody asked for ("I will send it on Tuesday") is looked for in mail and chats.
- Statements in German and Russian such as "moved to" or "left the company" now replace the older value, as they did in English.
- `find_orphans` can list the unlinked pages (`strict`) and the dead links (`dead_links`) the advisor counts.
- `memrain doctor` lists the files a folder sweep could not take, with the reason, and names that older versions merged by mistake.

### Changed

- The mark left where a password or key was removed no longer lets a reader test guesses against it. Marks already stored are rewritten once, in the background, after the first start. If a weak password stood behind an old mark in text that others could read, change it. Exports and backups made earlier keep the old marks.
- An app with no source of its own can no longer add facts, links, timeline entries or page edits. An assistant is shown only the tools it may use. The public key can add documents but not replace one.
- The write gate holds a row it cannot judge, and stores nothing when it cannot run. Decided holds and old gate records are removed after 180 days.
- When a spending cap is set and the cost of a call cannot be checked or recorded against it, background work stops instead of running uncounted. A question someone is waiting for is still answered, and `memrain doctor` reports it.
- The server waits for a database that is not there yet and comes up by itself. `/health` says `db_unavailable` or `starting` meanwhile. Apps are told to try again instead of being asked to sign in again.
- Writing to the name of a deleted page starts a new page: a write that sends only a title gives an empty one. To bring the deleted page back use `page_restore` instead; after such a write the old text is still in the page's versions (`page_revert`).
- "Keep this quiet" applies to every copy of the statement in that source, whoever wrote it.
- Nightly reflections and answers are built for each source separately.
- `/health` no longer shows `schema_ahead`; `memrain doctor` does. `memrain auth test` fails when the server answers with an error, and `memrain <command> -h` shows help.
- New installs lock the terraform state. For an existing one add `use_lockfile = true` to your `backend.hcl`.

### Fixed

Search and answers

- Search with a key that some folders are closed to answers in about a second on a brain with 50,000 pages. Before, it could run into the time limit.
- `entity_recall` and `context_pack` with the owner's key leave out pages a folder rule closes to the owner. A closed page no longer hides an open one of the same name.
- Graph and link lists no longer name a page made from an owner-only source, no longer count links to it, and stay full when such pages rank first.
- People and companies written in Cyrillic, Greek or Asian letters no longer share one entry.
- Context suggestions also recognise names typed in lower case. "What happened in March" reads the whole month. A search with an end date no longer counts links from later pages.
- A search text with a long run of spaces no longer stops the server, and a very long pasted text no longer takes an embedded database down.
- Search marks in the admin sit on the right letters. The Request log no longer shows the answer to an earlier filter.

Accounts

- New items no longer wait for a long listing, in every source. While a first sync, a weekly full read or a long catch-up takes several runs, each run first reads what arrived since the last one: in Outlook mail, both calendars, both contact lists, Slack, Teams chats and transcripts, Fireflies and GitHub. Gmail and the drives do so since 0.51.1.
- Mail deleted while Memrain was off for more than a week is noticed, in Gmail and in Outlook. An issue deleted on GitHub, or moved to another repository, leaves Memrain within about a week and can be brought back for 30 days.
- An edit or deletion in a Teams chat that has been quiet for days is seen within a week, and a new reply in a Slack thread up to about a month old by the next day.
- Starring a mail thread that Memrain left out brings it in at the next sync.
- Minified and generated code files in Google Drive, OneDrive and SharePoint are no longer read as documents. Those stored before keep their pages.
- Reconnecting an account while Memrain renews its sign-in no longer loses the new sign-in, and disconnecting one account no longer ends the access of another one connected with the same app. When Memrain cannot end an old access at a provider by itself, it says so.
- A file below a folder that could not be read for a while is read once the folder answers again. An image that could not be read is tried again after an hour, then less and less often.
- Contacts from an address book no longer take a name away from a person's page, and who attended a meeting is no longer written over a newer version of the page.

Pages, facts and deletions

- Deleting a page and retiring its facts is one step, so a crash cannot leave one without the other. Restoring the page brings the same facts back.
- When something is purged, its older versions, what the write gate held from it and what was written from it go too. The purge export keeps them.
- Facts from a page or document that keeps models away no longer reach background checks.
- When you state a value that was waiting from an assistant, your statement takes effect at once and the waiting proposal closes. Finishing a correction twice at the same moment no longer leaves two copies.
- Lists of facts are no longer cut short by values that have ended, and a trajectory no longer lists facts that were forgotten or deleted with their page.
- Event pages Memrain writes itself no longer count as your own words.
- Renaming a page keeps the verdicts on its competing links.
- A page with more than 256 removed values keeps all of them for reveal and restore, and `memrain secrets audit --apply` keeps what it removes.
- Facts from long documents are no longer lost when the model's answer is cut off, and `check_claims` is much faster on long drafts and says when it compared only part of the text.
- Deleting a source also removes its records of forgotten claims, its import log, renamed addresses, found contradictions and reminder log.

Access and operation

- A queued agent job stops when the key that started it is taken away.
- Apps no longer see database error texts; they get a short message with an incident number.
- Signing out of the admin panel also ends its live activity feed. Expired sign-ins are removed every night. Apps that chose the same name can be told apart in "Who uses the brain".
- When the model service asks to slow down, Memrain waits as long as it was asked to, up to 20 seconds; background work is tried again later.
- Creating a key for a source while that source is being deleted no longer ends in a database error.
- `memrain export` never writes outside its folder and always quotes titles.
- Bootstrap installs the scheduled units with the path of the install.

### Removed

- `scripts/import-chat-history.ts`, which nothing used, and an unused table (migration 266).

### Upgrading

- Migrations 261 to 266. See UPGRADING.md, "From 0.51 to 0.52".

## [0.51.1] — 2026-12-28

### Fixed

- New mail and new or changed files keep arriving while a long history or a large drive is still loading. Every sync of Gmail, Google Drive, OneDrive and SharePoint reads what is new first, and for every connected account the loading of old items leaves a tenth of the day's limits to new ones. "Last synced" stays current while only old items wait.

## [0.51.0] — 2026-12-28

### Added

- **Time and quiet hours**, a new card in Features: choose Memrain's time zone and the hours when it leaves your accounts alone. Changes apply without a restart. With quiet hours off nothing pauses; the nightly steps still run in the morning. The defaults stay as they were.
- **Open the original**: pages from your accounts link back to the item in its service ("Open in Gmail", "Open in Slack", "Open in Google Drive" and so on), on the page, in search, beside each source in Ask and on a digest item. You get it in the admin and through your own tokens; the public address never gets one. Items synced earlier get their link over the next syncs. Google Contacts and Teams transcripts have no link.
- AI apps get the same link as `source_url` from `page_get`, `search` and `query`.
- Promises are found, and closed when kept, in any language the model reads, not only English, German and Russian. What cannot be checked in another language is left out.
- "Keep this between us" is now also understood in German, French, Spanish, Italian, Portuguese, Dutch, Polish and Ukrainian.
- A search for a person by name, in any script, also finds pages that hold only their mail address, when a page you can open shows the two together.
- Promises and to-dos says how many conversations and mail threads were read lately, how many promises were left out and why.

### Changed

- The nightly thinking steps, with the paid pass over your top topics, run once a night. A short cycle interval no longer pays for that pass more than once.
- Timeline dates follow your time zone once you choose one, and the morning digest card shows the zone it really uses. You can find a zone by typing a city.
- Home says that the month's spend counts UTC days.

### Fixed

- Links to files are no longer cut at 500 characters. One over 2,000 characters is left out.
- Sources of an answer no longer push the Ask page sideways on a phone.

### Upgrading

- Migrations 259 and 260 add one column each. See UPGRADING.md, "0.50.x → 0.51.0".

## [0.50.0] — 2026-12-27

### Added

- **Bring them back**: pages that went because they were deleted at the service can be restored in one click for 30 days, under **Manage** on the account. What you bring back stays.
- `memrain connectors deletions <account-id> --prove` shows what checking an account's held deletions would find. It deletes nothing.

### Changed

- Held deletions settle themselves. When many items disappear at once, or an item is only missing, Memrain now asks the provider about each one, up to 100 in every sync. What is really gone is removed without a question, and you can restore it for 30 days. What is still there is read again.
- Nothing is removed because access was lost. Items Memrain can no longer open keep their pages, and one notice asks you to remove or keep them. Before, a few such items were removed without a question.
- A page you choose to keep stays kept. Before, the next full listing asked about it again.
- One notice per account says what waits for you: items Memrain can no longer open, items outside the chosen folders, and pages past the age limit. Items that are only being checked send no alert.
- Mail in an Outlook folder you left out with "remove" goes at the next syncs without a second question, however much it is.

### Fixed

- Slack's free plan hides messages older than 90 days. A day hidden this way keeps its page. Before, it could count as deleted.

## [0.49.0] — 2026-12-27

### Added

- Leave something out of an account, and choose what happens to its pages. This works for a calendar, a Slack channel or conversation, a Teams chat, a SharePoint site, a GitHub repository and a shared drive. On Sources, open **Manage** on the account's row, take it off the list, then keep its pages or remove them. You see how many pages go before anything is removed. You can also keep them now and remove them later. Removed pages can be brought back for 30 days, and choosing the same thing again brings them back too.
- Outlook: choose which mail folders are read, Archive and your own folders included, up to 30. Under **Manage** on the Outlook mail account. When you leave a folder out, choose whether its mail stays or is removed.
- Teams: choose chats that are not read. Under **Manage** on the Teams chats account. New chats are still read on their own.
- OneDrive and SharePoint: leave out up to 200 folders. Memrain lists the drive again, shows how many files that removes, and removes them only after you confirm.
- Outlook: a longer history first shows how many conversations it adds, as Gmail does.
- Documents in SharePoint can be read for facts, like those in Google Drive and OneDrive.

### Changed

- **Manage** on an account groups what it reads, what it costs and leaving it, and opens one picker at a time.
- A chat, channel, site or shared drive you leave out is no longer read for facts, even when you keep its pages. Outlook mail of a folder you left out and kept can still be read.
- Facts are read in turns of five pages, the account that waited longest first, so one with a long backlog does not hold up the others.
- Migration 257 adds columns that this edition does not use. It changes no data.

### Fixed

- Outlook: mail you file to another folder stays in Memrain. Before, a conversation moved out of Inbox and Sent Items was removed.
- A repository you saved stays selected when GitHub leaves it out of a slow or partial list.
- Marking stored mail private now marks a long conversation as a whole. Before, a part that did not name the private sender could still be read by a model.

### Security

- Something you leave out while a sync is running is not stored any more, even if the sync had already fetched it.
- Mail from a private `@domain` is marked private also when the sender's address is written in an unusual form that Memrain cannot fully read.

## [0.48.1] — 2026-12-27

### Security

- The text of an old page version, and the reason of a change, are shown only to you and to keys that hold or write the page's source.
- Suspected contradictions no longer quote a private or forgotten fact, or a page or claim from a source the key cannot read. Findings filed under the wrong source are hidden, and removed at the next run. The learned note follows the same rule.
- `think` answers hide secrets the same way search results do.
- Events drawn from a document held in quarantine are hidden in the timeline, chronicle, last seen and trajectory, and a held meeting no longer adds events to its attendees' timelines.
- Writing, tagging, deleting, restoring or reverting a page, `index`, `put_raw_data`, `unlink`, `forget_fact`, `set_take_status` and the `takes_*` tools are refused for a client that has no source to write to, and so is a capture sent to `/ingest`. Personal tokens and clients registered with a source are not affected. If a client is refused, give it a source: `memrain auth rescope-client <id> --source SRC`.
- A database moved over from Memrain Pro keeps its access rules in more places. The internal `/mcp` address and the agent jobs started through it read as the owner, folder rules included. A source marked owner-only leaves the chats, digests and stored answers of everyone else at once. An old page version is closed, and `page_revert` refused, where a folder rule closes the source.

### Changed

- Facts from documents cost less and say more. A file without text, and a copy of a file already read, no longer cost a model call. Documents have their own instructions: a claim names the people and the contract it is about, a period that ended is written as ended, and textbook pages, templates and standard clauses are left out. The file's modified date dates claims that carry none, for Google Drive and OneDrive, and your own name in a document leads to your page. Documents already read are not read again.
- What you do with an account on Sources now leaves a row in the `connector_audit` table: retry, confirm or keep held deletions, sync on or off, disconnect, delete everything, and what a calendar, channel, site, repository or folder choice changed. The rows hold counts, no names.

### Fixed

- Confirming held deletions deletes the number the page showed. If more arrived in the meantime, nothing is deleted and the page shows the new number.
- After the first copy of a document was deleted, a fact stated in the second copy was paid for and then not stored.
- A passage the model declined was read again in full on the next run, the part already read included; the worst-case price left out the tagging calls; pages a day counted SharePoint files.
- One file that could not be looked up stopped fact extraction for all later accounts of that run.
- A disconnect that worked but could not be written to the audit log was shown as an error.

## [0.48.0] — 2026-12-27

### Added

- How far back an account goes, for every service that reads by date. Until now only Gmail could go back years. Now Outlook mail, Google and Outlook calendars, Slack, Teams chats, Teams transcripts and Fireflies have the same choice: on Sources, under Manage on the account's row, choose **Change** next to **How far back**. The older items load from the next sync on, newest first, without holding up new ones and inside the account's daily limits. Where Memrain would delete them again for their age, it keeps this one account's items for as long as you chose, and says so first.

### Changed

- The number of days is gone from the calendar and Slack channel pickers. It only ever applied to a calendar's or channel's first sync; **How far back** replaces it and also works later. A number saved earlier still counts for what has not synced yet.

### Fixed

- Your own Teams chats no longer go into a source other people can read. They hold one-to-one conversations, yet Teams could be connected into any chat source. Now it connects only into a source that is for you alone, as your own Slack does, and that source cannot be opened again while the chats are in it. A Teams account that already reads into an open source keeps working while you are the only person in the brain.
- A reply someone waits for in a Slack group message or a private channel now shows up. Until now an @mention of you there opened nothing. A message counts when it mentions you or answers in a thread you started or wrote in; talk between the others does not. This works for your own Slack, not for the workspace bot.
- No more false "sync has not worked" alert while a whole OneDrive or SharePoint is read again, which can take days. Alerts also call SharePoint by its name instead of OneDrive.
- Slack no longer loads days that are older than chat is kept, only to delete them again.
- Outlook events Memrain deleted for their age are no longer taken for events deleted in Outlook, which could raise a false "many deletions" notice.
- GitHub and contacts accounts no longer offer fact extraction, which read nothing there. They now say why it is not available.
- Search and Ask are faster on a large brain. The vector part of a search read every stored embedding. Most searches now compare a one-bit copy of every embedding first and read the full embeddings of the best 4,000 only. On a brain with 177,000 embeddings on a small server, 36 test searches took 3.7 seconds on average instead of 8.1 and returned the same documents in the same order. Migration 255 builds the copies during the upgrade, about a minute for 200,000 embeddings, and they take about 50 MB there. With pgvector older than 0.7 nothing changes.
- On a large brain, `list_takes`, `takes_scorecard`, `takes_calibration` and the nightly calibration ended in a timeout, and a search limited by a slug prefix or a trust floor took from half a minute to several minutes. To find the page behind a document, Memrain read every page of the source. It now looks the page up by its key and gives the same answers.
- Nightly concept pages on a large brain: recording what a concept was built from could take longer than the 30 second limit. It then failed each time, and the same concepts were written and paid for again every night. It now takes well under a second, and a concept whose atoms did not change is left alone. Migration 256 replaces one database function; no stored row changes.
- When a file, mail or meeting was deleted at the provider, the concept pages built from it were hidden and then left out of every nightly run until the 30 day purge, even when enough other notes still carried the topic. They now come back with the next nightly run, written from what is left. Their earlier versions go at that moment, because those held text of the deleted item. A concept page you deleted stays deleted, and one you edited keeps its text. Pages hidden by an earlier version come back the same way; nothing needs to be run by hand.

## [0.47.0] — 2026-12-27

### Added

- Mail history for a Gmail account. On Sources, under Manage on the account's row, choose how far back mail is loaded: 90 days, 1 year, 3 years or 10 years. Memrain first counts the older conversations and shows what making them searchable costs; nothing loads until you start it with your passkey. If mail would be deleted sooner than that, the same step keeps this one account's mail for the chosen time, and says so. Mail that was already deleted for its age comes back too, as far as the chosen time reaches. Nothing changes for an account until you choose: 90 days are still loaded and mail is still kept for 180. Gmail only.
- Search and Ask find a person by name on pages that hold only their address. "Dana Quill" now finds a mail that names them just as `dana.quill@example.com`, also with the names the other way round, joined by `_`, `-` or nothing, and with umlauts written out (`ü` as `ue` or `u`). Such pages come after the pages that hold the name itself.

## [0.46.0] — 2026-12-24

### Added

- Facts from documents. A Google Drive or OneDrive account can now have its documents read for facts (SharePoint not yet): PDF, Word, PowerPoint, OpenDocument text and slides, RTF, Google Docs and Google Slides, each up to its first five windows (about 60,000 characters). Tables, plain text, Markdown, web pages and code are not read. It works like facts from mail: off until you turn it on for one account, with a price shown first, your own daily limit, and facts that are private and leave with the file. The switch is under Manage on the account's row on Sources, or `memrain connectors facts <account-id>`.

### Changed

- A file account whose fact extraction switch was still on from before is turned off (migration 254). The switch did nothing for files until now, so an update starts no paid reading by itself.
- Turning an account's fact extraction off, or changing its daily limit, now takes effect at once: a run under way stops after the page it is reading. It used to finish at the limit it started with.

### Fixed

- A page whose original was deleted at the provider or moved out of the folders you let Memrain read is no longer sent to a model for facts while its removal waits for your confirmation.
- A Google Drive file read less than five minutes before you excluded its folder was missed when that change listed the drive again: it stayed in the brain until a later listing. It is now held for your confirmation with the rest of the folder. A listing that was under way at the update starts over once; files already in the brain are not downloaded again.
- With folders excluded, an unchanged Google Drive file whose own folders Google does not let Memrain check is now held like a new or changed one. Its page stays and is searchable, it is not read for facts, and it is tried again later.
- Changing a source's kind between files and messages turns fact extraction off for its accounts, so an agreement to read mail never becomes one to read documents. A page left open from before the change cannot turn it on.

## [0.45.1] — 2026-12-24

### Fixed

- No more "A connector stopped syncing" while Memrain lists a whole Google Drive again, for example after you excluded folders. That takes days at the daily item limit, and each run ends on its limit by design. The alert still opens when the listing stops moving or runs fail, also when the failing run used up the day's limit.
- After a deploy that changed many files, the code index could leave those files without their source, so a search limited to sources did not find them. They were assigned in one step that ran out of time and was undone at every start. They are now assigned 100 at a time, and the next start finishes what an earlier one left.
- For contributors: `make test-pg` now removes the Docker volume of its throwaway database. Each run left about 135 MB behind. `docker volume prune` clears the old ones.

## [0.45.0] — 2026-12-24

### Added

- A reminder before the client secret of your own Microsoft app ends. Enter the end date when you save the app, or later without the secret. Memrain tells you 30 days before and once more 7 days before, through the same channels as other alerts, and `doctor` names it. Turn it off with `MEMRAIN_ALERT_CLIENT_SECRET_ENDING=0`.
- The signed notification webhook sends `x-memrain-generation`, so a receiver can tell a second reminder, or a problem that came back, from a repeated POST. Compare the id, the event and the generation. The body is unchanged.

### Security

- An answer from `think` or the Ask chat leaves out facts and takes that the caller may not list itself. A chat answer is saved to a source only where every reader of that source may see all of its evidence.
- A page built from a private fact, a restricted take or a diary page stays closed to everybody but you, also when its source is shared later or the fact is deleted. The same holds for its backlinks, facts, timeline rows and everything derived from it. Pages stored before this release are marked private once, at the first start, from the inputs they recorded: a private fact, a diary page, a take that is not held by `world`, or a fact or take that is gone. Pages built from such a page are marked with it. A page whose recorded inputs name nothing private, or that recorded none, is not marked. If that start is in maintenance and a page still waits for its mark, the server answers only `/health` until a normal start.
- The public address no longer returns the title or slug of a page built from what only you may read, also when it does not return page text.
- Scheduled synthesis and saved chat answers use private facts only while nobody but you can read the source they are written to.
- A write to a page a credential may not see gives the same answer as a write to a page that does not exist.
- Pages are merged automatically only when their readers are provably the same.
- A passkey revoked while a sign-in is under way no longer completes it.
- An action rule asks when the merchant or recipient is missing and a stricter rule could apply.
- Whole-brain health counts need an operator credential.
- Turning "Only you" or "Open to keys with no list" on or off is saved only for the list of keys and apps the page showed. If that list changed in the meantime, nothing is saved and the page shows the new one. `POST /admin/api/sources/:id/owner-only/(on|off)` and `federated/(on|off)` now need the `fingerprint` of the readers preview as `expected_preview`.

### Changed

- When you link one page to another as `supersedes` with the `link` tool, search shows the newer page above the one it replaces if both are among the results. The old page's result names the newer one in `superseded_by`, and a newer page that was not found is not added. A `supersedes:` line in the frontmatter does not count. Both pages must be in the same source and visible to the caller. A page that the query names, or that was found through a relation, keeps its place, and a search limited to a time range ignores these links.
- Indexing a page again keeps the chunks that did not change with their vectors, so a small edit no longer pays for the whole page.
- A promise is settled only by a quoted sentence about that promise. When in doubt it stays open, and one you brought back stays open.
- The digest lists loops the reply judge could not check as "not checked", and says in one line what the brain learned since yesterday.
- Held connector items are read again without a click once their waiting time is over: at most 50 per account and run, and at most ten tries for one version of an item. An outage of the provider, the database or the network counts as no try. On a Drive account with folders left out, a new or changed file whose folders Google does not let Memrain read is held until they can be read, and a page it already had stays.
- A connector run ends as soon as its account is paused, switched off, given other settings or connected again, and what the provider answered after that is not written. The next run starts with the current settings.
- A drive listing that Google makes start over again and again at the same place ends its run with `listing_stalled`. `connectors status` and `doctor` show it, and it counts for the `connector_stalled` alert.
- Checking contacts before the first import takes at most about 20 database queries for an address book of any size.
- `memrain status` and `doctor` count chunks to embed without reading their text.
- The admin does more that needed a server command: add a source while connecting an account, look through imported contacts and confirm them, decide about pages about people and links that disagree, rename an app and edit its sign-in addresses, and set how long mail, chats, calendars, files and meetings are kept.
- Two new cards on Features: Pages about people, and Links that disagree. Approvals has a tab for each, next to what waits for you.
- Search and paging on Access, Approvals, Connect an app and Collections. Sources counts the accounts that need you across the whole list.
- The admin uses plain words: settings, alerts, background tasks and spending are named by what they do, and details sit behind the (i) next to them. Slack, Teams and Google Chat channels are added on Notifications.
- "Add an app" asks which app it is and what it may do; an error stays in the dialog. The screen that lets an app in shows its address first.
- An admin page that is loading, empty or failed says which, and a failed one offers Retry. Questions before a change use the admin's own dialog instead of the browser's.
- Notifications, `doctor`, the command line, the connect pages and the docs name admin pages as the menu does: Sources, Background tasks and the Channels tab.
- On a phone a row in the admin shows its name with its buttons beside it and its facts below, so lists are much shorter.
- The Status page says "Not known" when it could not check how much text is ready to search, instead of a percentage.

### Fixed

- A mailbox, calendar, drive or workspace connected into a second source now writes pages at its own addresses there. Before, the pages of the first source stood in the way and the second source stayed without them. The same holds when both are connected before the first sync. A second source that is already blocked and has no pages yet is repaired when you reconnect it: it reads the blocked items again. Pages that are already stored stay where they are.
- Pausing or disconnecting an account now also stops a cleanup of old pages, or the step that links contacts to people, that is already running. The next sync goes on where it stopped.
- Connecting, reconnecting, pausing or disconnecting an account no longer fails now and then with a database deadlock when the same account is changed at the same moment.
- Disconnecting an account at the moment it is being reconnected now ends the new access at the provider too. Before, Memrain only deleted its own copy of it. When another account of the same Google user is connected at that moment, the access both share is kept.
- Disconnecting an account whose access had already ended at Google or Slack now finishes. Before, it stayed on "revoke failed" however often it was tried.
- A new Teams transcript links the event page that your Outlook calendar account really wrote, also when that account has page addresses of its own.
- Google accounts no longer warn that access ends about 7 days after a reconnect once an account of the same Google app has kept syncing past that limit. Access that does end after about 7 days still names the likely cause, and the warning then comes back until a later sign-in lasts longer. A refusal found more than two days after the limit, for example on an account that was paused for weeks, is not put down to the limit and does not bring the warning back.
- Home and Status no longer say that an app sign-in is about to expire whenever Claude or ChatGPT is simply in use. They count apps whose access really ends within 7 days: a sign-in left unused for almost its whole lifetime, or a key with an end date. Access that was issued for 7 days or less, such as a worker token, is left out. `GET /admin/api/health-indicators` returns this as `access_ending_7d` in place of `tokens_expiring_24h`.
- On a phone a long account address wraps inside a dialog, for example Disconnect, instead of making it scroll sideways.
- A scheduled answer that rests on nothing no longer replaces the page that stands.
- An event on several calendars follows the first calendar that is still selected and readable, and its page is written again when that calendar changes.
- Two runs at the same time no longer make two pages for one publication.
- A PDF or document cut off by the page or size cap before its first text is reported as cut short, not as having no text, and is read again once the cap is raised.
- Cached search results end at the next document write and when a link is made or removed by hand. A failed rerank is reported and never cached, and a rerank keeps source weights and votes.
- An unconfirmed Bedrock batch job is looked up before its requests are sent again, so they are not paid for twice. With `bedrock_batch_enabled = true`, run `make plan` and `make apply` once: the instance role gets the permission to list batch jobs. If you keep the role's policy yourself, add `bedrock:ListModelInvocationJobs` on `*` (UPGRADING.md).
- Facts that differ in a name, version, path or sign are no longer merged as duplicates; the check reads the first 2,000 characters of each. It guards merging only. With `MEMRAIN_FACTS_DEDUP` and the paid classifier `MEMRAIN_FACTS_DEDUP_LLM` on (both are off by default), the classifier can still decide that a new fact replaces an older one. A new fact from a less trusted writer does not replace a more trusted one by itself: both stay until you decide.
- The same claim added twice at the same moment leaves one row if entity, source, text, writer and speaker are the same.
- Merging or renaming a page moves the source page of its facts.
- A promise found by both the detector and the extractor is one row. Promises written without an "I", before a question mark, in German or in Russian are found. A group chat message owes a reply only when it is meant for you, and invitations nobody waits for close.
- An all-day event or due date stays on its own day in every time zone.
- A digest email refused for a temporary reason is tried again the same morning; one with an unknown outcome is not sent twice. Only addresses that can be sent to are accepted.
- A vague Telegram reply asks which digest items it means, also when it names a number that does not match. "Only 1, not 2" can no longer close item 2, "Done 1, 2 isn't done" is asked about, and the 2 in "at 2:30", "at 2 p.m.", "on 2.12.", "on 2/12" or "2,50 €" is not read as item 2.
- Session transcripts keep what you type after a slash command, and a session that could not be stored is tried again. To add it to sessions you imported before, run `transcripts ingest` once without `--since`; it writes over edited and deleted transcript pages of that path. A log that was pushed before no longer gets a second job for the same bytes; push it again once the session went on.
- `lint --fix` leaves code blocks alone, and an unquoted `agent run` task keeps every word.
- `deploy/deploy.sh` moves the code index checkout to the deployed commit, but only a checkout of this same project.
- `memrain migrate-engine` refuses a destination that any Memrain command has already started on, before it copies anything. It also refuses a destination that already holds pages, or a record of deleted ones: a second copy would undo every change and deletion made there. To go on with a copy that stopped halfway, or that left tables out, add `--resume`.
- The README, SECURITY.md and docs/HOW-IT-WORKS.md say that a new install starts with the Ask chat and the reply judge on under a $1.00 daily cap, and the install guides name Bun as a prerequisite.

### Migrations

- Migration 253 adds the day a client secret ends to a saved OAuth app and the `client_secret_ending` notification. No stored row changes. It has a down file.

## [0.44.0] — 2026-12-22

### Added

- The morning digest goes beyond Telegram: under **Features → Morning digest → Send to** you tick Telegram chats, Slack, Teams and Google Chat channels, and an email address. Slack gets Block Kit, Teams an Adaptive Card, Google Chat a card, email HTML with a plain-text part, all with the Telegram digest's copy and every outside string escaped for its format; a digest too big for its channel ends with "and N more". The email subject names only the day. See docs/DIGEST.md.
- Outside Telegram each digest item links to its page in the admin (`/admin/#digest/item/<ref>`), which needs the normal sign-in and offers Done, Not needed and Undo with the same checks as the Telegram buttons. The link holds a random id and grants nothing by itself.
- Google Chat as a notification channel (space incoming webhook, `chat.googleapis.com` only, sealed like Slack and Teams, test button), for alerts and the digest.
- Email delivery for the morning digest: an SMTP transport (STARTTLS or TLS, AUTH PLAIN or LOGIN, certificate checked, the server resolved once and a private address refused unless `MEMRAIN_SMTP_ALLOW_PRIVATE`), set in Sources → Channels → Email with a test button. Settings `MEMRAIN_SMTP_HOST`, `_PORT`, `_SECURITY`, `_USER`, `_FROM` apply without a restart; the password is sealed in the connector vault for its server and user only. Each email is text and HTML, with no tracking, and carries a one-click unsubscribe link (RFC 8058) that acts only on POST; three refusals of an address in a row pause it and open an `email_bouncing` notification.

### Changed

- Sources → **Telegram & webhooks** is now **Channels** (Telegram, Slack, Teams, Google Chat, Email, then the inbound webhooks); the Channels card left the Notifications page and lives there only.
- A Slack, Teams, Google Chat or email digest whose send outcome is unknown is never sent again. A Slack, Teams or Google Chat destination refused three days in a row stops and is shown as failing under Send to; an email address is counted only by the email bounce pause (switching it on again, changing or removing it clears the count).
- With no Telegram bot set up, the digest switch counts as on only while you have an active Slack, Teams, Google Chat or email destination. If you unticked every Telegram chat, a chat you link later does not get the digest until you tick it.

### Fixed

- On a phone the admin's Notifications page no longer scrolls sideways: the "What Memrain set aside" tabs and every panel head wrap. The reply judge's switch on Features reads "Set them aside" instead of its setting name.
- `deploy/deploy.sh` could report a failed deploy although everything was up: it checked the ingress container in the instant after starting it. It now looks again for up to 10 seconds.

### Migrations

- Migration 251 adds `digest_destinations` (one row per Telegram chat, channel or email; active, paused or failing) and `digest_deliveries.destination_id` and `item_refs`. Every chat that had the digest becomes a Telegram destination, so nothing changes for a brain that already sends it, and buttons on digests already sent keep working. Migration 252 adds the sealed mail password and the count of refused emails. Both are byte for byte as in the Pro schema, with down files.

## [0.43.0] — 2026-12-21

### Added

- "Keep promises for (days)" on Admin → Features → Promises and to-dos from conversations (`MEMRAIN_LOOPS_FRESH_DAYS`, default 7, applies without a restart). A promise or decision read out of mail or a conversation stays on your list only while its page was active within that many days, or while its due date is ahead or at most two days past. Older ones close as stale with the reason "older than 7 days with no follow-up" and are listed under What Memrain set aside, where Bring back keeps one on your list until a newer version of its page. A newer version that mentions the item again brings it back as of that day. The `loops_sweep` daemon now also visits sources that only the extractor fills. `memrain waiting freshness --dry-run` shows what would close, per type and kind with examples, and writes nothing.
- `memrain waiting cleanup-transactional [--dry-run]` closes the promises to you and the decisions read out of automated mail before such mail was skipped. They are listed under What Memrain set aside and can be brought back.
- `memrain status --fast` skips the whole-brain health scan (`health` is null) and keeps the page count and OAuth fields. On a large brain that scan read every chunk and took about 28 s, close to the 30 s statement timeout.

### Changed

- Automated and transactional mail (shop, delivery, bank, utility and support notices) no longer opens promises made to you or decisions: a thread where every message from someone else is machine or bulk mail by its headers or category, or that Gmail files under Updates, Promotions, Social or Forums. Such a thread you never wrote in is not sent to the model at all, and `waiting extract --dry-run` lists it as `skipped: transactional`. A person's promise in a personal mail still counts, and so do your own promises in a shop thread.
- The reply judge no longer keeps a promise of yours from a meeting, voice note or chat older than three days just because nothing shows it was delivered: such work is usually followed up where the brain does not see it, so it stays only with a concrete sign it is still open (a later reminder, a later mention that it is pending, a due date ahead). Promises from mail are judged as before. The judge version moves to v4, so the open loops are judged once more.
- `deploy/deploy.sh` reads the running and the new app's page count with `memrain status --fast`, so its status gate no longer stops the service on a large brain; a running image older than the flag is read once more with plain `status`.

### Migrations

- Migration 250 adds `open_loops.kept_at` (the owner's Bring back holds against the freshness close), byte for byte as in the Pro schema. Its down drops the column and reopens the promises this release closed as stale or as automated mail.

## [0.42.0] — 2026-12-21

### Added

- **Promises and to-dos from conversations**: the loops extractor reads meeting transcripts (Fireflies, Teams), voice notes, notes sent to the Telegram bot and chat days, not only mail, and opens the action items you took on, promises others made to you and decisions left to you, with due dates counted from the conversation's day. Each kind has its own switch (`MEMRAIN_LOOPS_EXTRACT_MAIL` on, `_MEETINGS`, `_VOICE`, `_CHATS` off until turned on) on the new **Features → Promises and to-dos from conversations** card, live without a restart. A promise must quote the page word for word and agree with who said it (your turns by your name, your person page, the meeting's participant addresses or a chat's own mark; in a "Speaker 1/2" recording the label is read from the recording in code, kept only when someone calls that speaker by one of your names). **Names people call you** on the same card (`MEMRAIN_OWNER_NAMES`, comma separated, live) adds the names your person page does not know yet, say your name in another script or an account handle used as a speaker label. Your voice notes are read in the source your own VoiceNotes URL writes to even when it is not `default`, but there only the recordings that URL (or the same account's earlier n8n import) wrote: a page that merely claims the importer's name is not yours. A source anyone else's URL writes to, or a project source, is not read. Long transcripts are read as up to three 8,000-character windows; the reply judge reads the text around a promise in a long page. `memrain waiting extract --dry-run [--kind mail|meeting|voice|chat] [--source ID] [--limit N]` previews it and writes nothing.

### Fixed

- Promises and decisions read out of mail are checked against who wrote them. A shop's "we will send the parts to <your name and address> on Monday" no longer opens as your to-do: a promise of yours must be in a message you sent, in the first person, and one made to you in a message someone else sent. A question you asked a shop or a client (a restock date, whether a part is available, a meeting you proposed) no longer opens as a decision waiting on you: a pending decision from mail needs someone else's message to put a choice to you ("do you want a refund or to wait?", "please approve the quote"), or your own message to say you still have to decide. A sentence a reply quotes or a forward carries belongs to the message that wrote it. The model is told which messages are yours. What fails the check is dropped and counted as misattributed in `waiting extract --dry-run`.
- A promise of yours from a conversation must sit in a turn of yours that does not call you by name, one to you in someone else's turn; a retold promise ("Alex said: I will send it"), a quote outside every turn (a meeting's summary) and anything without a label of yours is not kept. A pending decision from a conversation must say so in its quote (a question, or "decide", "choose", "approve" and the like; a musing such as "maybe" only with an explicit "we need to decide") and be yours to make; another speaker's own decision ("we", "our team needs to decide") is dropped.
- The reply judge (version v3, so open loops are judged again once) closes a promise or decision without a concrete action or question of your own: a musing, another person's task, a client team's own decision.
- A chat page's speaker-owner marker was trusted by the writer of the same slug's newest version in any source; it now reads the version in the page's own source only.

## [0.41.0] — 2026-12-20

### Added

- The morning digest's time and time zone are set in the admin: **Features → Morning digest** has the on/off switch, a **Time** field (07:00 unless set) and a **Time zone** list, saved as `MEMRAIN_DIGEST_TIME` and `MEMRAIN_DIGEST_TIMEZONE` (default: `MEMRAIN_TIMEZONE`, else Europe/Berlin). All three apply without a restart; the scheduler reads them on every tick. A time or zone changed after the day's digest went out does not send it again: the delivery record is per chat and local day, a run that finds the chat's delivery still being sent by another run (within the last minute) goes back to the queue for a minute and then sends only what is still missing, and a morning missed by a restart is still caught up once. A time moved to more than 6 hours before now starts the next morning.
- **What Memrain set aside** (admin: **Activity → Notifications**): what never reached the morning digest because the reply judge found no answer owed, or because you marked it Not needed or Done in Telegram, with the judge's reason (its evidence slug and email addresses left out), in three tabs (Set aside by Memrain, Marked not needed by you, Done), newest first and paged. **Bring back** puts an item on the list again, and the judge leaves it alone until a newer message arrives. It lists and brings back only loops in your own write scope, under the folder rules and the digest's owner-only fences. New routes `GET /admin/api/loops/set-aside` and `POST /admin/api/loops/set-aside/bring-back`. The Features card **Close what needs no answer** links to it.
- Migration 249 adds `members.digest_timezone`, byte for byte as in the Pro schema, so a brain moves between editions without a schema gap; Lite does not use it. Its down drops it.

### Changed

- The morning digest on Telegram reads clearer. The first line, the one a notification previews, counts what the message holds ("2 meetings · 4 things wait for you"), the second gives the day and date, and sections carry a bold heading. Each promise and item waiting on you shows its person in bold and the subject (no email address), with an italic line under it: the reason it is listed and since when, or when it is due (today, tomorrow, a weekday or a date); RSVPs ask for your answer, and "URGENT" is gone. Items not checked yet by the reply judge are one italic line, and the digest ends with "That's everything." An empty day now gets a short "nothing waits for you" message instead of none, so silence no longer looks like a broken bot. The message is sent as Telegram HTML, with every name, subject, reason and event title escaped, and cut between whole items if it is too long.
- The digest buttons read **Done** then **Not needed**, the toasts are shorter ("Done ✓", "Removed. Tap Undo if that was wrong.", "Back on the list."), and a reply that closes items confirms with their numbers ("Got it — marked not needed: 2, 3."). A press keeps the digest's bold and italics: the webhook now passes the message's formatting entities (plain styles only, checked against the text) and the redraw moves them around the ✓ or ✕ mark.
- The morning digest's help no longer says nothing is sent on an empty day, and the Notifications page points to Features → Morning digest instead of environment and CLI steps; the reply judge's and Telegram's admin help name no CLI commands. The `/digest on` reply no longer says the digest comes only when the day has something in it. A cron or time zone on the `digest` daemon's control row no longer steers the digest.
- The owner's write scope for digest buttons and replies is now always the owner's own sources listed out, never open-ended.

## [0.40.0] — 2026-12-20

### Added

- Telegram understands plain messages: a short Haiku call reads each one, in any language, as a question, a note, or feedback on the morning digest, so a question without a question mark is answered instead of saved. `/ask` and `/note` still do what they say, a forwarded message is still a note, and if the model fails or the budget refuses, a message ending in `?` is a question and anything else a note, as before. Spend is booked as `telegram-intent`. "Saved" and the new replies come in the message's language (English, Russian, German).
- Act on the morning digest from Telegram. Promises and items waiting on you are numbered, and each item has **Not needed** and **Done** buttons; a press marks the item in the digest and swaps its buttons for **Undo**. A reply to the digest such as "I don't need to answer these emails" (or a plain message within a day of it) closes the items it names, or all of them, and the bot lists what changed with an **Undo** button. Each action is checked on the server: the chat still linked and confirmed, the item listed in that very digest in that chat, the loop open and in your own sources, under the folder rules. Not needed closes as dropped with `closed_by` `owner_not_needed` and the reply judge's verdict `not_needed` ("owner: not needed"); Done closes as done with `owner_done`. Both show in `loops_list` and reopen with Undo, `memrain waiting reopen` or `loops_update` `reopen`.
- A question that replies to one of the bot's messages (the digest, an answer) gets that message as context for the chat engine. The chat engine still has no tools.
- `memrain waiting judge --dry-run [--source ID] [--limit N] [--include-closed N]` previews the reply judge before it is switched on: per loop its verdict, short reason, the page it rests on and the context pages it was shown, then the spend. Nothing is written; each question is a paid model call.

### Changed

- The reply judge (`MEMRAIN_LOOPS_REPLY_JUDGE`) reads what the brain knows about the person before it decides: messages you wrote to them later in another thread, account or chat; earlier loops with them and how you ended those (a loop you closed as not needed counts against a new one from the same sender); their person or company page and a few facts; and later notes, meetings or calls that name them. At most six short pieces, read as you, and never from pages that opt out of model reads. A partner's forwarded FYI, unsolicited recruiter or sales mail you never engaged with, and mail you already answered elsewhere now close; only a concrete question or request to you that is still open stays. The old "when unsure, keep it" lean is gone; a failed call still keeps the loop open. Each verdict stores the page it rests on with its reason.
- The reply judge also decides on chat replies owed (Teams), RSVPs owed (an all-staff or FYI invitation, one you organize or already answered, or one in the past needs no answer), and your promises and pending decisions, each with its own question. Every open loop is judged once again after the upgrade. `waiting reopen` puts back any loop it closed.
- The morning digest, while the reply judge is on and its daemon enabled, lists only the promises and replies it found needed, each with its short reason, and counts the ones it has not checked yet on one line ("3 more open items not checked yet"); a day with only such items still gets that one line. Switching the judge or its daemon off, or pausing it, lists every open loop again. The digest's content result carries the ids of the loops it lists.
- The digest's "Today" leaves out events you declined and events you neither organize nor attend.
- The admin's reply judge card is now "Close what needs no answer" and says what context it reads.
- The Telegram webhook now also takes button presses (`callback_query`). A bot connected before asks Telegram for messages only; the first digest with items points the webhook here again with fresh credentials and both update types, once, and only when the webhook is this brain's. Until then the digest goes out without buttons. Reconnect on the Telegram card does the same.
- Migration 248 records a sent digest's Telegram message id and numbered items, and the loops a reply closed for its Undo. Its down hands loops closed from Telegram to codes the release before can reopen (`owner_not_needed` becomes `not_reply_needed`, `owner_done` becomes `owner`).

## [0.39.0] — 2026-12-20

### Added

- Three admin cards set up the newest features without editing the server's environment. Each shows the value in force and where it comes from (server environment, saved here, or the default), and a save asks for the same passkey step-up as the Settings page:
  - **Sources → Your publications**: your feeds, each shown with any token hidden; test a feed (its title and number of items) before adding it, remove one, and read them all now. It also shows how many works are in the catalog and when the feeds were last read automatically. A change applies at once.
  - **Library → Search → Search result ranking**: Off, Haiku or Amazon Rerank, each with its price per 1000 searches, and a Test button that makes one real call and names the exact problem (for example, no permission to call the model in eu-central-1). A change applies to the next search.
  - **Spend → Half-price fact extraction**: the Bedrock batch switch, its price, the smallest batch and what it is held at against your limits, whether the batch role and bucket are set, and every reason it cannot send a batch now (such as a run budget below the smallest batch). A change applies after a restart.

### Changed

- `MEMRAIN_PUBLISHED_FEEDS`, `MEMRAIN_RERANK` and `MEMRAIN_RERANK_PROVIDER` apply as soon as they are saved from the admin, without a restart. A live save is skipped while `MEMRAIN_NO_DB_CONFIG` turns stored settings off, and always applies the value stored last, even when two saves overlap. Saving `MEMRAIN_RERANK_PROVIDER` now asks for the passkey step-up, since the two choices cost different amounts.
- A feed's address is shown with every path part and query parameter name hidden except common feed words (`feed`, `rss`, `atom.xml`, `channel_id` and the like), so a short or letters-only token in the path, or a token used as a parameter name, no longer shows in the admin, work pages or sync reports. The Settings page and the change history show a feed's address the same way. Work pages pick up the new label on their next read.

## [0.38.0] — 2026-12-20

### Added

- A second reranker: `MEMRAIN_RERANK_PROVIDER=bedrock` makes the `MEMRAIN_RERANK` pass use a cross-encoder on the Bedrock Rerank API (Amazon Rerank 1.0 by default, `MEMRAIN_RERANK_BEDROCK_MODEL`) instead of the Haiku two-pass rerank. It gives the same order for the same input, costs $1 per 1,000 searches and is booked in the spend ledger under the same caps. A failed, slow or over-budget call returns the results unreranked and is written to the rerank failure audit, with the error's name only. The model is not offered in eu-west-1, so it is called in `MEMRAIN_RERANK_REGION` (default `eu-central-1`). On a test set of 36 queries, Amazon Rerank 1.0 put the right page in the top 5 for 72% of them, against about 64% for the Haiku rerank. The default stays `haiku`: nothing changes until you switch. On AWS the instance role needs the new `BedrockRerank` statements (`terraform apply`; the region is the `bedrock_rerank_region` variable). Compare the two on your own brain first with `memrain eval --config-a … --config-b …` (see CONFIGURATION.md).
- A catalog of your own published works: set `MEMRAIN_PUBLISHED_FEEDS` to your blog, podcast or talk feeds (RSS or Atom) or your YouTube channel, and Memrain keeps one `works/…` page per work with its title, date, link and the feed's summary, refreshed every 6 hours by the `published_works` daemon (with `MEMRAIN_DAEMONS=1`) or at once with `memrain works sync`. No model is called and no facts are extracted from these pages; a page you edit is left alone. Feeds are fetched only from public internet addresses (private, loopback, link-local and cloud metadata addresses are refused, after redirects too), with a 2 MB and 15 second limit per feed. A feed URL's query values, and any path segment that looks like a token (16 characters or more with a digit), are replaced with `…` on the page and in the report, so a private feed's token is not shown. A link in a feed's text cannot link to another page of the brain. Off until you add a feed.

## [0.37.0] — 2026-12-19

### Added

- Bedrock batch inference for the facts backfill (`MEMRAIN_BEDROCK_BATCH`, off by default, migration 244): the backfill collects its model requests, sends them to Bedrock as one batch job at half the normal price, and applies the answers on its next run (they arrive within 24 hours). A batch goes out only with at least 100 requests and only when its most possible cost, at the batch rate, fits every daily cap; it is booked once in the spend ledger at what it cost. Fewer requests go the normal way. It needs a role and a bucket (`MEMRAIN_BEDROCK_BATCH_ROLE_ARN`, `MEMRAIN_BEDROCK_BATCH_BUCKET`, from the new `bedrock_batch_enabled` terraform option); without them the backfill sends nothing and says what is missing. Page text waits in your own encrypted S3 bucket between the two runs and is deleted when the answers are read.
- Price overrides without a release: `MEMRAIN_PRICING_OVERRIDES` sets per-model prices (and a long-prompt tier) that win over the built-in table, checked when saved (every rate above 0) and applied at the next restart.
- `MEMRAIN_PG_SSLMODE=verify-full` with `MEMRAIN_PG_SSL_ROOT_CERT` checks the database's TLS certificate and host name on every connection, and refuses to start when the database URL also says `sslmode=disable`. The default stays `require`, as before. `memrain doctor` reports the mode (`postgres-tls`).
- Job queue limits (migration 243 adds an index): a job submitted again while an identical one still waits gets the waiting job back instead of a second copy (`MEMRAIN_JOB_COALESCE`, on); a job still waiting 72 hours after it was due is cancelled with the reason in its error, counted only while the worker has been running that long (`MEMRAIN_JOB_WAITING_TTL_HOURS`, `0` turns it off); and `MEMRAIN_JOB_QUOTA` (off unless set) caps how many jobs of one kind may wait.

### Changed

- Prompts above 100,000 tokens are priced at the model's long-prompt rate where it has one (Haiku 5.5: five times the base rate), in the ledger and in every spend hold, so a long call cannot slip under a cap at the short rate.
- Background agents stop when they ask for the same tool with the same input three turns in a row, with a clear error (`stop_reason: tool_loop`), instead of spending the rest of their turns on a repeat.

## [0.36.0] — 2026-12-19

Migrations 236 to 242 (byte-identical to Memrain Pro's). Lite serves 119 MCP tools.

### Added

- Search bench: every query is in a `dev` or `sealed` (holdout) split, drawn by a hash of its id when the query names none (the rule `eval qrels build` uses), and `memrain eval bench` scores the dev queries only, with figures by query family (the `kind:*` tag); `--sealed` adds the holdout's aggregate figures, never its per-query rankings, for a release decision. Two new families were added: generic-to-named and short-vs-rich. `eval gate` also prints `by_split` and `by_family` means. Tune against dev; the sealed figures are read once, when a change is judged.
- `memrain eval locomo --in locomo10.json --out PATH --conversations a,b` converts LoCoMo conversations to the LongMemEval format (one question per QA, adversarial ones skipped, gold sessions from the evidence turns; the seven holdout conversations need `--custodian`), and `memrain eval longmemeval --dataset PATH` runs the harness on such a file instead of the pinned set.
- LongMemEval summaries report search latency and retrieved context size per question as p50, p95 and mean (`search_latency_ms`, `retrieved_context_chars`, `retrieved_context_tokens`).
- `memrain eval takes-quality` (paid, run only by hand): a Haiku judge scores a sample of your active takes on accuracy, attribution, weight calibration, kind classification and signal density, 1 to 10, with a pass, fail or inconclusive verdict. About $0.001 a take; every call is reserved on the run directory's ledger and `--max-usd` (default $0.05) caps the run; `--dry-run` prices it. The judge sees only the take's row, never a take from a diary source or a source that opts out of model reads.
- `MEMRAIN_CONTEXT_FRESH_HEAD=1` (off by default): `context_pack` gives the first quarter of its brain-fact slots to the newest facts, newest first, so a tight budget trims older facts first. Facts from outside content never take a head slot.
- `memrain doctor` has a `synthesis-breaker` check: it warns when a synthesis phase failed three or more times in a row on the same document, content and model, also after the backoff ran out, with how many were call errors and how many are parked for good.
- `page_edit` can replace a section by its heading: an edit `{heading, new_text}` replaces everything under that heading up to the next heading of the same or a higher level. ATX headings (a closing `#` run is dropped) and setext headings (`===` / `---` under a paragraph) count; lines in code blocks, HTML comments and a leading YAML frontmatter block do not. It refuses unless the heading matches exactly `expect_matches` sections (default 1), and the error carries the actual count; `expect_matches: 2` replaces both of two same-named sections. A section holding a facts or takes fence is refused. `page_get {section}` returns the same span (`sections`, and the page's headings when none matched).
- `page_get {known_as_of}` returns a page as it was stored at a time: the latest version written by then. Only the brain owner reading without folder restrictions may ask; any other caller gets `permission_denied`, because today's folder rules and quarantine verdict say nothing about an older body. A time before the page's first version returns `version_not_found` saying so, and so does a time whose version the owner pruned (it never answers with an older body). The time must be an ISO 8601 date or date-time; anything else is `invalid_params`.
- `memrain pages versions prune --keep N [--before DATE]` lets the owner delete old saved page versions. It is never automatic and has no MCP tool. The preview counts, per page, the versions and bytes the rule would delete, with a plan hash. `--apply --expect <hash> --export <file>` first writes every one of those versions in full to a new owner-only JSONL file ending in a checksum, syncs the file and its folder and reads it back; only then are they deleted, in one transaction. The plan hash covers every column of every version, so a version changed since the preview refuses the apply. Without `--export` the apply is refused. The content hash of each pruned version is kept, so purging the page later still blocks that text from being written again. `memrain pages versions restore --from <file>` puts them back exactly; running it twice inserts nothing twice. A version whose page is gone or was replaced, whose text a purge has blocked, or that holds a credential the write path would redact is skipped and listed; one whose number is taken by a different stored version is reported as a conflict and the command exits non-zero. The newest version of each page, the latest version of each writer of a page, and every version of an atom page or a deleted page are always kept. `memrain doctor` reports past prunes (migration 238 adds `page_version_prunes`). One prune removes at most 50,000 versions and 256 MB; a larger rule is refused in the preview and the apply, and you narrow it with a larger `--keep` or an earlier `--before`. Only an export a prune of this database recorded restores. The export file is the undo; a database snapshot is extra.
- Every page merge is recorded and can be undone: `memrain merge`, `memrain dedupe confirm` and automatic merges write a merge record (migration 236, `entity_merges`) holding each fact, link, timeline row, tag, alias, withdrawal and redirect the merge changed, dropped or added, and the trust proposals, loop pointers and other facts' `superseded_by` pointers that went with a dropped duplicate fact. Purging a page also removes the merge records that folded or kept it. `memrain dedupe merges` lists the merges in place; `memrain dedupe undo <id>` restores both pages exactly (the folded page is live again, the rows dropped as duplicates come back, moved rows return) in one transaction, and refuses, changing nothing, when a row the merge moved was changed since, the folded page was written again, or a later merge of the same pages is still in place (it names that merge to undo first). Rows other writes added to the kept page after the merge stay with it.
- `memrain dedupe auto` previews the duplicate person pages it may merge by itself: two person pages of one source, alone in their group, with the same full name of two or more words (an untitled page or a first name alone never merges by itself), that are the only pages carrying an email address or phone number, with no differing LinkedIn, GitHub or declared id, never recorded as different, neither page in another duplicate group, both in the same folder and neither derived from an owner-only source unless both are (a merge moves the folded page's facts and links under the kept page's visibility). The older page is kept; a scan cut short at its page limit plans nothing. The preview lists every pair with its name and keys and a plan hash that covers that evidence and each page's revision; `--apply --expect <hash>` merges exactly that plan, and each merge works the evidence out again from the current pages under its locks (same name, the planned keys held by these two pages only, the planned revisions, not recorded as different, the same readers), each merge recorded and undoable; the daemon stops between pairs when its job is cancelled. Two namesakes who share a family address or phone pass this check: review every pair the preview lists before enabling the daemon. The new `dedupe_auto` daemon runs the same daily and is off until enabled (`memrain daemons enable dedupe_auto`). No model call.
- `memrain dedupe classes` counts duplicate groups per class (clean, likely, conflict) and kind, how many pairs an automatic run could merge, and prints a sample of each class picked by `--seed` (the same seed, the same sample). Read-only.
- Attendance links now include the speakers of a transcript: a timestamped turn (`**Ana Lee** (00:12):`, `[00:12] Ana Lee:`, `Ana Lee [00:12]:`) on a meeting or call page, and an untimed `**Ana Lee:**` or `Ana Lee: …` turn on a call page or under a `## Transcript` heading, the plain ones only when at least two different speakers take turns; also a `speakers` frontmatter field. The same exact-identity rule applies; section labels (`Summary:`, `Action items:`) and a turn whose words carry a negative qualifier (`Ana Lee: declined`) name nobody. `memrain attendance backfill` previews and applies this for stored pages.
- `page_put`, `page_edit` and `page_append` answer with `broken_links` (a count and up to five link texts as written) when the saved page links to a page that does not exist. Only the operator and the brain owner get it: for any other writer, whether a name resolves could tell that a page it cannot read exists.
- Link typing from prose: an investment may point at a fund or a deal (`funds/`, `deals/`) and employment at a fund, and an organization page (company, fund, deal) is never typed as working somewhere or founding or advising a person.
- `memrain mentions pass` previews how the gazetteer's mention links of every stored page would change against today's person and company pages (links to add, links to remove, and how many removals point at an entity renamed, merged or deleted since), why the run stopped, and a plan hash; `--apply --expect <hash>` writes exactly that plan, needs `MEMRAIN_GAZETTEER=1`, works source by source, builds each entity page's names without its own as a save does, and never adds a duplicate of or removes any mention link it did not write. No background mode; no model call.
- Relationship contradictions (`MEMRAIN_EDGE_CONTRADICTIONS=1`, off by default): a new `edge-contradictions` cycle phase asks the utility model, for pages with two or more live `works_at` or `located_at` links, which pairs cannot both hold now ("works at Acme" and "works at Beta"). Such pairs go to a review list, `memrain edge-contradictions list`; `memrain edge-contradictions dismiss <id>` marks one reviewed. Only links recorded in your own sources, between pages that are not quarantined, are read, and competing links are compared within the source that recorded them. No edge is ever changed or removed, and a pair already judged is not judged again until its targets, start dates or link contexts change; judged pages never crowd out later ones. A malformed answer is asked again on a later run, at most three times. Paid: about $0.005 a page, at most 20 pages a run, under its own day cap `MEMRAIN_EDGE_CONTRADICTIONS_DAILY_USD` (default $0.25) and every cycle and brain cap.
- Standing questions you choose: `memrain standing add "<question>"` adds a question deep synthesis (`MEMRAIN_DEEP_SYNTH`) asks before the ones it derives from concept titles, inside the same budget. `memrain standing pin "<question>"` keeps the answer standing on its page: a pinned question is not asked and its page is not rewritten, also when pinned while the question runs (the save checks the pin under the same lock a pin takes), until `memrain standing unpin`. `memrain standing list` shows them.
- People from your mail and chat: `memrain people candidates` lists people named in two or more of your own mail or chat pages who have no page yet (free, no model). Nothing happens until you approve: `memrain people approve <slug>...` (only a current candidate) or `memrain people reject <slug>...` (never proposed again). With `MEMRAIN_PEOPLE_SYNTH=1` (off by default) the new `synthesize-people` cycle phase writes one private page per approved person, grounded in the pages that name them and citing them, into the source `MEMRAIN_PEOPLE_SYNTH_SOURCE` names, which must be owner-only; otherwise it writes nothing. Both are checked again when the page commits: a source shared or an approval withdrawn during the model call writes nothing, and a rejection stays. An approved person with nothing to read counts as a try, and after three tries leaves the run (reject and approve it again to retry). Paid: about $0.02 a person, at most 5 a run, under its own day cap `MEMRAIN_PEOPLE_SYNTH_DAILY_USD` (default $0.20). Migration 237 adds the review list, the standing questions and the people decisions, and the folder-rule change below.
- Agent action policy and ledger (new `agent` tool pack, migration 240). `policy_check` answers allow, ask, deny or none (no rule: ask) for an outside action (send, spend, publish, delete, sign up, book, ...) from rules the owner writes on the brain host (`memrain policy add|list|retire`): per verb, merchant and recipient, with a per-action cap and day, week or month budgets (a merchant rule's budget counts that merchant only; the most specific rule wins, then the strictest; a budget rule decides too). `policy_reserve` checks the budgets and holds the amount for 24 hours in one locked step, so two agents never both take the last of a budget; a spent budget turns the answer into ask, or refuses when the owner enforces it. `log_action` records an action or settles a hold (once, by the credential that made it, under the budget lock, in the held currency and at the held merchant; spending past the hold is recorded and said): an amount needs a readable page as evidence or `estimated: true`, savings keep their period and are never annualized, a request id replays. Evidence counts as readable only for a page the caller could open (its sources, every folder rule, not quarantined). `ledger` gives totals (minutes saved confirmed vs estimated, money per currency by claim basis, live holds; never added into one figure), the entries, or one action by id. `memrain ledger confirm <id>` marks an amount confirmed. No model is called; the four tools are off the public ingress.
- Scoped worker tokens: `memrain auth worker <name> --source SRC [--federated-read a,b] [--ttl 1h]` mints a read-only token for a short job that reads only the sources it names (even where open collections hold more), on a new `lookup` tool surface (`search`, `query`, `page_get`, `get_chunks` only) and expiring after its TTL (default 1 hour, at most 7 days; migration 242 adds `access_tokens.expires_at`, existing tokens keep no expiry). Every lookup it makes writes a receipt naming the tool and the page slugs or source paths it returned, never the query or page text; a lookup whose receipt cannot be written returns no result. `memrain auth receipts [<name>] [--since 7d]` lists them; receipts older than 90 days are trimmed. The `lookup` surface is never a client, profile or admin choice.
- Agent-written skills (`skills_manage` in the `agent` pack, migration 241): an agent drafts a skill (SKILL.md text), checks it (the pack lint: tools, commands and flags exist; no name or trigger of a shipped skill; no value that looks like a secret; no line steering the agent past its user, outside URLs flagged; people and company names the brain knows listed), rolls back to a version that was live before, retires it, or diffs versions. Only the owner puts a checked and unchanged version live, naming the version read with `show`, on the brain host: `memrain skills list|show|enable|rollback|retire`, so an agent that read hostile text cannot turn it into standing instructions; an agent's rollback never revives a retired skill. Enabled skills are served to the owner's credentials (the host CLI or a credential bound to the owner member; a credential bound to no member is not the owner) by `list_skills` and `get_skill` with `origin: brain` and a note that an agent wrote them; a body changed in the table after its check is not served. Never served to the public bearer. The skill-creator, skillify and skill-optimizer skills use this path (a rewrite that drops a safety rule is refused).
- Value card: `memrain value` and a Home card in the admin show what the brain holds and did in 30 days as measured rows (pages, facts, lookups served, loops closed, learned items kept or undone, outside actions agents recorded with their minutes and money by claim basis, paid model spend); a row that cannot be read says so instead of showing 0.
- `propose_jobs` (review pack, brain owner only, migration 239): up to three jobs the owner's agent could take on, from open loops already in the brain with no model call (things waiting on the owner, replies owed, replies to chase), each with a count, the page slugs it rests on, a sentence with counts only, an estimate with its stated minutes-per-unit arithmetic, the skill that does it and an offer id. Accept (bound to the offer: a job that changed since is refused) or decline records your answer; a declined job is not offered again. Refused under folder rules.
- First-session suggestion: for the first three sessions of a brain younger than 14 days, the owner's session-start pack tells the agent to do your task first, then offer one job the brain found (citing a page) and one more import. `first_session` (owner only) reports why it is off and turns it off for good.
- `context_pack {session_start: true}` adds the standing rules and profile, the first-session section for the owner, and `text`: the pack as labelled plain text, at most 6000 characters.
- Claude Code plugin: a session-start hook prints that text into each new session. It runs one request bounded at 3 seconds, sends nothing from the session, hands the token to curl on stdin from the plugin's sensitive setting (never a command line), refuses plain-http remote URLs and any URL with userinfo (`user@host`), and fails open (prints nothing, exits 0) on any problem. `MEMRAIN_HOOKS=0` or the new "Session context" plugin option turns it off.
- OAuth consent: for an app nobody has configured yet (your own authorization-code client, never rescoped, never issued a code), the approval panel lets you pick the source it writes to and reads, from the brain's own writable sources (no owner-only or connector source). The pick goes through the audited grant write path before the approval is minted; a pick the panel could not have offered is refused and the request stays pending.
- `INSTALL_FOR_AGENTS.md`: the install and connect steps an AI agent follows (health check, local try-out, token, `memrain connect`, plugin, Codex, `auth doctor`, first session), with a test that checks every `memrain` command and flag, the tools it names and its links.
- `memrain connect claude-code|codex --issuer URL [--token-file F]` prints the steps that connect an agent harness; the printed lines read the token from the file or an environment variable at run time, never from the command line.
- `docs/CLI_REFERENCE.md`, generated from the CLI's command and flag tables and `memrain --help` by `bun scripts/gen-catalogs.ts`; a test fails while it is stale.
- Skills: twelve skills get a hardening companion with edge cases, failure handling and checks (citation-graph-ingest, cold-start, conversation-archive, daily-task-manager, daily-task-prep, fact-check, meeting-ingestion, perplexity-research, research-compendium, two-tier-extraction, voice-note-ingest, webhook-transforms); agents read it with `get_skill <skill>/hardening`, and the plugin ships the companions of its skills.
- Skills: a new convention, `conventions/ask-before-acting.md`: ask the user before spending money, sending data out of the brain or scheduling work, stop a step when a model refuses, and stop when a step needs the brain machine over a remote connection. Skills that spend, send or schedule point to it.
- `memrain skillpack lint` checks companion docs like skills (commands, flags, tool-call examples), flags a broken companion link (`companion-missing`), and fails a skill that declares a spending tool or `sends: true` without the ask-first rule (`ask-before-missing`).

### Changed

- Eight skills take safer steps: academic-verify (verdict ladder, failure handling), article-enrichment (ask first, verify before saving), brain-pdf (private sections left out, no sending without a yes), briefing (no guessed attendees, stale lists marked), brain-link-discipline, book-mirror (a refused chapter is marked failed and reported, never written as done), concept-synthesis (grounded cull) and signal-detector (now opt-in instead of running on every message).
- Search ranks with page-grain fusion (a page's chunks, mirror and truth copy pool their votes), halves the keyword and title arms when the keyword arm cannot separate its top two pages, and moves the one page whose title or slug is the whole query to rank 1. These were the opt-in `MEMRAIN_RANK_PAGE_FUSION`, `MEMRAIN_RANK_KEYWORD_CONFIDENCE` and `MEMRAIN_RANK_EXACT_LOOKUP` flags; each was measured not worse than the old default on LongMemEval retrieval (100 questions) and the search bench. Cached search results from before are not reused.
- Rank priors: a query about a company or product that names and asks for no person moves person pages below company pages that score close to them, a request for a quote prefers the document over the speaker's profile, and a "when" question prefers rows with a document date over undated ones.
- Enrich-thin (`MEMRAIN_ENRICH_THIN`) develops the people you correspond with most first (attended and corresponded-with links from your own mail, chat and meetings), then the shortest stubs, and has a day cap across runs in the spend ledger, `MEMRAIN_ENRICH_THIN_DAILY_USD` (default $1.00), besides the per-run cap.
- A synthesis saved as a page (`think --save`, deep synthesis) is checked before it is stored: an inline citation naming no page or take the run read (by the same rule the run validates its citations with) is removed, and a relative date left in the answer ("last week", "recently") is followed by the day it was written, "(as of 2026-12-19)".

### Removed

- The `MEMRAIN_RANK_METADATA_GATE` and `MEMRAIN_RANK_ENTITY_TRUTH_SOFT` flags and the behaviour they turned on: neither changed a result on LongMemEval retrieval or the search bench, so the ranking they would have changed stays. The five `MEMRAIN_RANK_*` settings are gone; a stored one shows as an unknown key in `memrain doctor` (`memrain config unset` removes it).
- Shadow ranking (`MEMRAIN_RANK_SHADOW` and the shadow lines of `memrain search stats`) and `memrain eval promote`, which only measured those flags. The `search_telemetry_shadow` table stays and is no longer written.

### Security

- Enrich-thin takes as evidence only linked pages that every reader of the page being enriched can read under any folder rules the database holds, and no page derived from an owner-only source the page itself is not derived from. It checks again in the save's own transaction: a draft whose evidence narrowed, left or was quarantined during the model call is dropped, and the page and its lineage commit together.
- New model prompts (enrich-thin, people pages, relationship contradictions) put page text inside a `<data>` fence the system prompt marks as data, never instructions.
- Folder rules a database brought over from Memrain Pro holds: an atom page follows the rules of the note it was extracted from, and a model-written page whose recorded input no longer names any page or document is closed to everyone a rule of its source refuses, as a page with unknown inputs is.

## [0.35.0] — 2026-12-19

Migrations 234 and 235 (byte-identical to Memrain Pro's). Lite still serves 112 MCP tools.

### Added

- Promises and decisions read from mail by a model (`MEMRAIN_LOOPS_EXTRACT=1` and the new `loops_extract` daemon, both off by default): Haiku reads each mail thread active in the last 30 days once per revision of its page and opens loops with `detector: llm_extract` for promises you made, promises made to you and pending decisions, each with the verbatim sentence that proves it. An answer that is not the expected JSON writes nothing and its revision is not paid for again (a failed call is asked again), an item whose sentence is not on the page is dropped, a thread the header detector already holds a loop of the same type for (open or closed) gets no second one, and a later revision that no longer names an item closes it (`closed_by: llm_resolved`; naming it again reopens it). Pages that opt out of model reads, muted senders and muted threads are never sent; rows are written in the page's own source. Paid: at most `MEMRAIN_DAEMON_LOOPS_EXTRACT_MAX_USD_PER_DAY` (default $0.50; about $0.0003 a thread), under the brain-wide daily budget. Migration 235 adds `loop_extract_scans`, the revision each page was last read at.
- SVG files are read as text everywhere documents are (folder sources, `memrain capture --file`, `POST /ingest` with `image/svg+xml`, drive connectors): the `<title>`, `<desc>` and `<text>` runs, one line each; scripts, styles, `foreignObject`, metadata and attributes are dropped and no entity a doctype declares is expanded. An SVG is recognised by name or by its first element; a doctype's declarations and a script's CDATA never reach the text, and a folder SVG stored as raw markup before is read again once.
- Image OCR for folder sources (`MEMRAIN_IMAGE_OCR=1`, off by default): each new or changed PNG, JPEG, GIF or WebP image is sent once to the utility model (Claude Haiku on Bedrock, about $0.003 an image) and its page holds the text read from it; the image is never stored. A zero-byte image is refused before any model call, and one over 3.75 MB keeps a file-name page without a call. Images have their own daily cap, `MEMRAIN_IMAGE_OCR_DAILY_USD` (default $0.60, about 200 images, spend client `image-ocr`); past it an image gets a page with only its file name and is read at a later sync, and the new `image-ocr` doctor check warns with today's counts. OCR text that reads as instructions to an AI (the write gate's detector) is held back from the page, which names the families matched and never the text. A failed call leaves the image unread for the next sync; images refused as unsupported before the switch was turned on are read at the next sync.
- Image OCR runs only under the brain-wide daily cap, like every other paid feature: while `MEMRAIN_DAILY_BUDGET_USD` is unset no image is sent to the model, its page holds the file name (`ocr_no_brain_cap`, retried at each sync) and `memrain doctor` (`image-ocr`) warns; its own `MEMRAIN_IMAGE_OCR_DAILY_USD` cap still applies.
- Contacts: Google Contacts (`contacts` service, scope `contacts.readonly`, People API) and Outlook contacts (`outlook_contacts`, `Contacts.Read`) sync into a new `contacts` source kind, one person page per contact (`people/contact-<hash>`, no name or address in the slug) with its emails and phone numbers as aliases. A contacts source is always owner-only: a database trigger sets the flag on every insert and update, so no collection or public read opens it. Its pages are outside text (`external`). Connecting it is a separate grant; existing mail, calendar and drive grants are untouched. Nothing syncs before `memrain connectors contacts <account-id>` (a dry run that reads the address book, writes no page, link or review, and counts the person pages the first sync would create, link, leave ambiguous or leave alone) is confirmed with `--apply --plan-hash <hash>`, which refuses when the address book changed or held a contact the connector could not read. A contact links (`same_as`) to an existing person page only when exactly one person page declares one of its emails or phone numbers; names never link, role addresses (`info@` ...) and addresses a Google card only inherits from a linked account are not keys, and person pages in other contacts sources are never candidates. Two or more matches leave the contact unlinked in a new owner review list (`contact_identity_reviews`, shown by the dry run). After a person page changes, the next sync of the account checks each contact's link again, so a link that stopped holding goes and a new match is linked; a contacts source cannot change its kind. A contact deleted upstream is soft-deleted with its link and review; an expired Google sync token (410, or 400 `EXPIRED_SYNC_TOKEN`) lists the address book again and deletes what it lacks; Outlook lists at most every six hours and deletes what a complete listing lacks. Contacts are never swept for age. Migration 234 adds the kind, the owner-only trigger, the trust-tier change and the review table; its down refuses while a contacts source exists. See docs/connectors/CONTACTS.md.
- Attendance links for meeting pages no connector wrote (a type `meeting` page, or one under `meetings/` or `calls/`, including calls from `memrain import --calls`): the attendees named in the `attendees` / `participants` fields, an `Attendees:` / `Participants:` / `Present:` line or the bullets under an `## Attendees` heading become person `attended` meeting links. Only an exact match links: an email one `people/` page of the same source declares (alias or `email` field), or a full name of two or more words that exactly one person page has as its title or alias. A first name alone, a name or email two pages share, a near miss, a declined/optional/absent attendee and placeholders such as `Speaker 1` link nobody; an entry with an email is resolved by the email alone. Every `page_put`, `page_append` or `page_revert` that changes such a page, and every imported call, re-derives its links (an edit that drops a name drops its link); a page a connector item maps keeps only the connector's links. `memrain attendance backfill` previews, for the pages already stored, how many pages it would change, the links it would add and remove and the attendees it cannot link, with a plan hash; `--apply --expect <hash>` applies only that plan, and leaves alone a page that changed since. No model is called.
- Gemini CLI sessions: `memrain transcripts ingest` reads `~/.gemini/tmp/<project>/chats/session-*.jsonl` (detected, or `--format gemini-cli`) and the older single-JSON `session-*.json` (`--format gemini-cli` for a directory). The log's own edits are applied first (`$set`, `$patch`, and `$rewindTo`, which drops the rewound turn and everything after it); only user and Gemini text turns are kept, without thinking parts, tool calls or info/error rows. A sub-agent session (`kind: "subagent"`, or a file in a folder below `chats/`) is imported without the speaker-owner mark. A session file that is a symlink, or one under a symlinked folder of the `tmp/<project>/chats` tree, is refused before anything is written. `transcripts push` and `POST /ingest` do not take Gemini CLI sessions.

### Migrations

- 234 adds the `contacts` source kind, a trigger that keeps every contacts source owner-only and its kind fixed, `contacts` among the kinds whose pages are stamped `external`, and the `contact_identity_reviews` table; its down refuses while a contacts source exists. 235 adds `loop_extract_scans`, a new table only.

## [0.34.0] — 2026-12-19

Migrations 232 and 233 (byte-identical to Memrain Pro's). Lite now serves 112 MCP tools.

### Added

- `correct`: when you state a standing rule ("Alice is VP Engineering; never call her the CTO"), one call saves it as `rules/me/<name>` and replaces the wrong fact (`fact_id` + `corrected_fact`) or withdraws it (`fact_id` alone; history kept). A rule saved by the brain owner (the operator path, or a credential bound to the owner) is active at once; any other credential's rule stays proposed, with the fact unchanged, until the owner approves it with `correct {rule_id, decision: "approve"}` (also `reject`, and `retire` for an active rule); reading the rule shows the fact the approval would write (`corrected_fact`). `dry_run` previews; calling it again with the same arguments replays or retries a failed fact step; instruction-like rules are refused. `context_pack {include_rules: true}` adds your active rules as a labelled section. The correction-pipeline skill uses it. Migration 232 adds the `standing_rules` table; its down refuses while a rule is proposed or active.
- `learned` (new `review` tool pack): what the background runs produced since `since` (default the last 24 hours), for the brain owner only: facts an extractor saved, pairs of claims the contradiction probe flagged, takes the cycle proposed, pages the enrichment pass filled in, and people or company pages created in the window that look like one entity. Each item has a stable id; questions come first. `action: "keep"` marks items (a proposed take is accepted) so they leave the note; `action: "undo"` goes through the path that owns each change: the fact is withdrawn (history kept), the take rejected, the page reverted to the version before it was filled (refused when the page was edited since), the newer of two conflicting facts withdrawn, a duplicate pair recorded as different entities. `dry_run` previews an undo. No model is called. Refused while folder rules restrict the reader. Migration 233 adds the `learned_items` pointer table.
- Profile facts: `add_fact {facet}` saves a fact about yourself (`size.<item>`, `brand`, `diet`, `allergy`, `style`, `constraint`, `schedule`, `household`, `instruction` or `other`) on your own profile: the owner entity (`MEMRAIN_OWNER_ENTITY`, or the person page with your address), else `memory/owner`. A hand-written `claim_metric` starting `profile_` is refused. `context_pack {profile: true}` returns your profile at your read scope and trust floor as a labelled block (facets, constraints such as allergies, preferences).
- `check_claims` (in the `review` pack): checks the numbers in a draft against allowed-claims pages you can read (frontmatter `claims: allowed`, dated lines like `- 2026-03-01: ARR is $2.1M`), per sentence `supported` with the cited line, `conflicts`, or `not_found`; `$2,100,000` matches `$2.1M`, every number in a sentence is checked, and pages written by an agent or from outside text are skipped. No model is called.
- `whoami {explain: [tool, ...]}`: for each named tool, whether you can call it and, when not, the reason and the fix (missing scope, no write source, operator-only, owner-only, outside your surface, an unknown name with a did-you-mean), and for a callable tool in an unloaded pack, the `request_tools` call that lists it.

### Changed

- Admin: the sidebar has ten items, named for what you do: Home, Ask, Library, Sources, Features, Spend, Activity, Sharing, Connect an app and Settings. Library holds Search, Pages, Graph and Timeline as tabs; Activity holds Status, Notifications, Approvals, Background tasks (was Autonomy), Jobs, Request log, Calibration, Labelling and Office; Sharing holds Access and Collections; Settings holds All settings, Security, the Setup guide and the Glossary. Connections is now called Sources. Every page keeps its address, so bookmarks and the links in notifications (`#jobs`, `#log`, `#notifications/<id>`, `#connections/hooks`) open the same page under its new item and tab; `#home`, `#library`, `#sources`, `#sharing` (also `#people`), `#help` and `#activity` are new addresses. The unread count moves to Activity and its Notifications tab.
- Admin Home (was Overview) starts with what needs you: changes waiting for approval, open alerts, an app near its daily limit, app sign-ins that expire within a day and setup steps left, each with the button that opens the fix (the setup steps join the list once the checklist is dismissed). Below it are the setup checklist, the pages changed in the last 24 hours and the spend of the current UTC month so far (`GET /admin/api/spend/report?month=1`, which counts from the first of the month). The server's health, traffic, spend, jobs, charts and live calls are on Activity → Status.
- Admin look: one type scale of five sizes (12, 14, 16, 20 and 24 px) and one spacing scale (4 to 32 px) as CSS tokens, documented with the panel's other rules in `deploy/memrain/admin/DESIGN.md`. Page intros are 16 px reading text, panel and section titles are no smaller than the text under them, and interface text moves from 13 to 14 px. Every colour in the stylesheet is a named token, the pages hold no colour literals, and inline styles are down to the few that carry computed values. Tab rows scroll sideways on a phone instead of wrapping. A test holds the type, colour and inline-style rules.
- Admin copy: every page opens with one line saying what it is for, and the longer explanation moves behind the (i) next to the title (Spend, Jobs, Request log, Calibration, Labelling, Office). Lists that are empty say what fills them and link the next step: Jobs (connect a source), Request log and Office (connect an app), Calibration (background tasks), Connect an app (which button to use) and Notifications channels (a line instead of an empty list). On Sources, the provider forms, webhooks and the collection change dialog, explanations move behind (i) as well; warnings you need before acting stay on screen.
- Connect an app: after you create a key or add an app, the dialog shows the setup for Claude Code, Claude.ai, ChatGPT, Cursor and any other MCP app (JSON) in tabs, filled with this brain's address and the new key or client ID and secret, ready to copy. It opens on the client the app's callback addresses point at, and a tab warns when the app cannot connect as registered (a key in Claude.ai or ChatGPT, a missing callback address). Like the secret, the setup is shown only until the dialog closes, and a click outside the dialog no longer closes it once a secret is on screen. An app added without a callback address (a machine client) says it cannot sign in through a browser instead of offering steps that would fail. The Add an app form adds the callback addresses for Claude.ai, ChatGPT or Claude Code with one click each, and its buttons read Create key and Add app.
- Setup time: the brain remembers when its setup checklist was first read and when each of the six owner steps was first done (rows `onboarding.started_at` and `onboarding.first_done.<step>` in the `config` table, timestamps only; a step undone later keeps its first time). `GET /admin/api/onboarding` returns them as `timing`, with `setup_minutes` once all six are done. Home then says once how long setup took. A brain where any step was already done when this was first recorded reports no setup time, and a failed timing write leaves the checklist answering without it.

### Security

- `query`: `missing_from_results` for a caller other than the operator is judged with the whole response scanned together, so a value that a returned fact names as a password is treated as redacted in the hits too. Before, the rows were scanned on their own, so such a word was reported as found, which confirmed part of the password.
- Write gate: a fact a fact-extraction run read from a page, held for the owner and later released, is stored only while the page still holds the body the run read, checked under the page lock. Before, the release stored it even after the page had changed, so a claim the page no longer makes could land. `memrain write-gate rows release` now says when such a release stored nothing.

### Migrations

- 232 adds `standing_rules` and 233 adds `learned_items`: new tables only; no existing table, column, function or trigger changes. 232's down refuses while a rule is proposed or active; 233's down drops the table with its keep and undo marks.

## [0.33.0] — 2026-12-19

Migrations 230 and 231 (byte-identical to Memrain Pro's).

### Added

- Search exclusions: `-word` and `-"a phrase"` in a `search`, `query` or `memrain search` query drop every returned row whose title or text holds the word or phrase, and the rest of the query is what the keyword, vector, title and relational arms search for (an excluded word is never embedded). The search ranks a wider pool first so the cut does not leave you short. A row is a chunk: another chunk of the same page that never says the word can still come back. `relational_recall` drops a page whose slug name holds an excluded word, and the `query` facts block drops facts that hold one. Kept as ordinary words: `-5`, `--flag`, `-#tag`, a lone `-`, a dash word under three letters such as the flags `-a` or `-it` (write `-"it"` to exclude it), a stopword such as `-the`, `covid-19` and quoted text. A query of only exclusions, more than 16 of them, or one over 128 characters is refused.
- `search` and `query` return `missing_from_results`: the query's words that no returned row holds (case-insensitive, at the start of a word), computed only from the rows you receive. The operator also gets `missing_term_pages`, how many readable pages hold each of those words (counted up to 1000; left out while folder rules restrict the request), which tells "not in these results" from "not in the brain". Both also return `filter_hint` when the query names a date the search did not read as a time range (a year from 1990 to 2039, a month, "q3") and no `since`/`until` was passed. `query` with `refine` returns them too, and its exclusions count with those in `q`.
- `page_get` reads parts of a page by line: `lines: "12-40"` (or `"12-"` to the end) returns those lines, and `grep: "text"` the lines holding the text (case-insensitive, not a regex; `a|b` matches either) with `context` lines either side and `total_matches`. Every line comes back numbered in `body_lines`, with `total_lines`; at most 400 lines or 100,000 characters, marked `truncated` beyond that. It cannot be combined with `offset`/`max_bytes`.
- `memrain search stats` shows how searches ended, per day rollup: normal, recovered (the exact query cache read or query expansion failed open and every retrieval arm still answered), partial (an arm timed out, failed or ran out of candidates, or expansion failed and nothing was found), empty (nothing matched and nothing failed) and failed (the search threw), each by query family (unfiltered, one source, filtered), with average latency, latency bands, the degraded stages and the error code of failed searches (a 5-character SQLSTATE, `timeout` or `error`). The counters go into the existing `search_telemetry` table under the reserved mode `search_outcome`: no new table or column, no query text, no error message. They are not counted as searches in the call totals or the admin chart. `--json` adds them as `outcomes`.
- `memrain sources extract-atoms <id> [on|off]`: a source can keep all its documents away from atom extraction. With it off, the `extract_atoms` phase never selects them, so nothing of that source is read or sent to a model; its documents stay synced, indexed and searchable. Without a value it shows the setting and how many live documents it covers. On is the default for every source (migration 231, which adds `sources.extract_atoms`; its down refuses while a source has it off).
- `MEMRAIN_ATOMS_SINCE` (an ISO date or timestamp): the `extract_atoms` phase reads only documents dated from then on, so turning it on does not walk the whole corpus. A value that does not parse stops the phase with an error instead of reading everything.
- `memrain doctor` has three more read-only checks. `write-gate-holds-stranded` warns when a held fact, take or timeline row waits for a page that was deleted (one slug redirect is followed), so the hold protects nothing a reader can reach; release or drop it with `memrain write-gate rows`. A hold for a page that never existed is only counted. `trust-tiers` lists the stored trust tiers per table and warns when a trust proposal has waited for your decision for more than seven days. `derived-unpriced-model` warns when synthesis rows (atoms, concepts, takes, grades, contradictions, worth verdicts, calibration) were written by a model the price table does not know, so the spend ledger booked those calls at an unknown cost.
- `memrain doctor --priority p0` reports only the checks about security, privacy, data loss or a brain that cannot serve, and takes its exit code from them alone; every check in the JSON now carries `priority` (`p0` or `p1`). The run still probes everything.

### Changed

- Fact extraction is resumable and pays once per window. Every window of a page the extractor read cleanly is remembered by a hash of what it sent the model (the cleaned text, the observation date, the entity hints, the speaker, the extractor version and the model; migration 230, no text stored), and no later run pays for that window again: a page the cost cap cut mid-page resumes at its first unread window, and an edit outside the text the extractor reads (past the first 12,000 characters at the default `MEMRAIN_FACTS_MAX_WINDOWS=1`) costs no call and is watermarked at once. Applies to on-write extraction, the facts backfill, connector facts and transcript imports. A new model, extractor version or hint list reads the window again; the memo is written only while the page still holds the body that was read, and goes with its page. A cut run marks the page before its facts land, and writes none when the mark cannot be written.
- Synthesis stops paying for an answer it can never read. A document that failed three times on the same text and model, the last two with an unreadable answer (`unparseable`, `truncated`), is parked for good instead of being asked again every 7 days; an edit or a model switch opens it again. A failed call (throttling, an outage) keeps backing off. Reflections park a batch for good after prose twice (the first answer and the one follow-up), with kind `unparseable`, instead of backing off.

### Fixed

- A page whose fact extraction the cost cap stopped mid-page had its tail never read: the facts the cut run wrote counted as "already extracted" for the facts backfill. The cut is now recorded (migration 230) before the run's facts are written, and the backfill finishes the page from the first unread window, also after a later edit or when the body was already watermarked; only a run that reads every window cleanly clears it.
- A fact extraction that read an older body no longer writes facts after a newer write of the page commits. Each extracted fact is written only while the page still holds the body the run read, checked again under the page's write lock in the insert, so an edit that lands during the run (for example during the slot-tag call) wins; the late run writes nothing, remembers no window, and the next run reads the new body.

### Migrations

- 230 adds `facts_window_reads` (a hash per window of a page the fact extractor read cleanly; no text) and `facts_page_cuts` (a page whose extraction the cost cap stopped). Both go with their page. Its down drops them: the next extraction of a page reads every window again.
- 231 adds `sources.extract_atoms` (default true). Its down refuses while a source has it off.

## [0.32.0] — 2026-12-18

Migrations 228 and 229 (byte-identical to Memrain Pro's).

### Added

- `memrain speaker backfill [--preview | --apply --expect HASH] [--json]` stamps the `speaker_owner` marker on stored pages that prove it: a Gmail thread whose labels include sent and that has exactly one message from one of the account's own addresses, and a ChatGPT or Claude.ai export part. The preview counts, per source and page kind, the pages it would stamp and why each other page cannot be proven, and prints a plan hash; `--apply --expect` refuses if anything changed since. Each stamped page gets one page version under its importer's own name; the body and its hash stay as they are, so no fact is extracted again and no model is called.
- `memrain facts relink [--preview | --apply --expect HASH | --undo RECEIPT] [--json]` moves facts already stored under a one-word `people/` key that no page backs (`people/igor`). A fact moves to the one person page in its own source that the key names (a rename redirect, the one page whose last slug part is the name, or the one page declaring it as an alias); otherwise it stays on the page it was extracted from, with the name written into the claim. Bare one-word keys (`memrain`, `igor`), your own first name or alias, keys with two or more candidate pages, fence rows, structured rows and facts in a supersession or consolidation link are left alone, and nothing moves onto your own page or a page in another source. The preview prints every entity's fact count before and after; the apply refuses if anything changed since the preview, checks the total fact count, and writes a receipt (migration 228). `--undo` puts back exactly the facts that receipt moved, or refuses with nothing changed. Nothing is deleted.
- Typed facts, behind `MEMRAIN_FACT_TYPES=1` (off by default, so upgrading changes nothing until you turn it on): new extractions may tag team, manager, compensation, status, plan, valuation, budget, lead and vendor slots (lead and vendor per function, `lead:ops`) on person, company, organization and project pages; a correction ("Correction: …", "scratch that") ends the value before it; `entity_facts` and `entity_recall` return `slot_history` for each changed slot, and the `query` facts block answers a history question with every value of the asked slot, oldest first; dedup keeps facts apart that differ in a name, version, path, dotted key, operator or negative number; and the `query` facts block also matches the words of a fact's entity key. Stored facts are never re-typed.
- `memrain facts types --preview [--json]`: a read-only report of what typed facts would make of the facts already stored (per slot, the top entities, the history links the wider change cue would add or remove, and a sample). It writes nothing and calls no model.
- `memrain connectors tiers [--preview] [--json]`: a read-only report of how many stored pages each phase that sends page text to a model leaves out because they opt out of model reads (per source and reason), with each phase's switch, the mail pages per tier, and a restamp plan with its hash. `memrain connectors tiers --apply --expect <hash>` re-marks stored mail threads with the tier their stored page proves today (private for a sender or recipient on `MEMRAIN_CONNECTOR_PRIVATE_SENDERS`, lifted when that sender left the list, record for a no-reply or notification thread you never wrote in). It refuses unless the plan is unchanged, changes no body, calls no model and extracts nothing again.
- Bulk mail setting per mail account on the Connections page (behind the (i) next to "Bulk mail"): "Save it, AI does not read it" (the default, as before) or "Do not save it". With the second, a Gmail or Outlook thread you never wrote in, that nobody starred or flagged, whose messages are bulk (or went to more than five people from someone with no person page), and where no one has a person page, is not stored from the next sync on. A thread stored before stays stored, as a record. Saved as `mail_tiers: none` in the account's config; each change is written to the connector audit log.

### Changed

- Which speaker is you is now recorded on mail and transcript pages, not only on chat days. A Gmail or Outlook thread gets the `speaker_owner` marker when the provider marked every message as sent by the account or not, and you wrote at least one of them under a single sender name. An interactive Claude Code session, a Codex session from the CLI or the IDE, and a ChatGPT or Claude.ai export get it; an SDK-driven, `claude -p`, Codex `exec` or sub-agent session never does. A transcript imported into a source other than `default` that is nobody's own gets no marker. Existing pages are not rewritten for the marker alone; run `memrain speaker backfill` for stored exports.
- Fact extraction reads the marker: on a page whose marker is honored, the extractor is told which speaker is you and which entity is yours (`MEMRAIN_OWNER_ENTITY`, else the one person page carrying your email), and a claim filed under your speaker name lands on that entity. A transcript's `User` claims map to you only when the page carries an honored marker.
- A first name alone under `people/` never becomes a fact key. "Igor" lands on a person page only when exactly one page in the page's source matches it; otherwise the fact stays on the page it was extracted from, with the name kept in the claim ("Igor: joined the team"). "Igor Petrov" keeps its key, a bare one-word name (a project or company) keeps its bare key, and your own first name is never held. New extractions only: run `memrain facts relink` for facts already stored.
- Pages that opt out of model reads are left out by every phase that sends stored page text to a model, through one rule: a page whose truth says `facts_extraction: false` or names the `record`, `private` or `none` mail tier, a page whose frontmatter says `facts_extraction: false`, and a file whose frontmatter says either. Newly covered: dream synthesis, thin-page enrichment, reflections, patterns, drift, the chronicle, on-write fact extraction, the paid contextual tier (also in `memrain reindex --contextual`), and the auto-think and deep-synth runs. The reply judge now also leaves record threads alone. Search, embeddings and the keyword index are unchanged, and answers you ask for (Ask, `think`, MCP clients) can still quote these pages.

### Fixed

- A page whose facts fence appears twice (a second begin/end pair outside code) no longer loses the facts of the second block on its next write: the reconcile leaves the stored facts alone and reports `repeated_fence` until the blocks are merged into one.

### Migrations

- 228 adds `fact_relink_receipts` for `memrain facts relink`. Its down refuses while a relink is still applied (undo it first).
- 229 widens the `entity_facts.slot_dimension` check to the typed slots and adds the `idx_entity_facts_terms` GIN index over a fact's text and entity-key words. No stored row changes. Its down refuses while any fact carries a typed slot.

## [0.31.0] — 2026-12-18

No migrations: the last migration is still 227.

### Added

- Tool packs: `tools/list` now shows the core memory tools (about 51 KB instead of about 94 KB), and the rest sit in six packs (`code`, `takes`, `graph`, `chronicle`, `ontology`, `ops`). The new `request_tools` tool lists the packs and the tools in each that your credential may call, adds a pack to that credential's `tools/list` (`request_tools {"pack": "code"}`), and returns the schemas in its answer. A client that accepts an SSE answer gets `notifications/tools/list_changed`, and `initialize` advertises `tools.listChanged`. Packs only change what is listed: every tool your grant allows stays callable by name, and a pack never lists a tool your grant refuses. Each personal access token or OAuth session keeps its own packs in memory for 24 hours without a request; a restart drops them, and the listing stays under 94,000 B by dropping the least recently loaded pack from the list. `whoami` adds `tool_packs` (`callable_tools` is still every tool you may call), and `get_skill` adds `needs_pack` when a skill's tool is in a pack you have not loaded. Hosts that do not reload `tools/list` mid-session show a loaded pack from their next session. `MEMRAIN_MCP_TOOL_PACKS=off` lists every callable tool again (see docs/TOOLS.md "Tool packs").
- New installs start ready to use: on the very first start of a new brain (`memrain serve` or `memrain init`), Memrain sets a daily spending limit of $1.00 and turns on connected accounts, background tasks (account sync, finding and closing mail that needs no reply, alert delivery), Ask and the reply judge. A brain that already exists keeps every value it has, set or not, and a setting the server environment fixes is left to it. Each value is written as an ordinary setting with a Change history entry ("defaults for a new install"), shows "Set at install" in Settings, and can be changed or reset there.
- The admin's Get started checklist has six steps, each ticked from the brain's current state with its next action in place: set a daily spending limit, connect a source, turn on Ask, choose where alerts go, add a second passkey, and connect an app.
- A Features page in the admin (next to Settings) lists 18 features as cards with an on/off switch, one line on what each does, what it costs a month or per use (from the documented cost and the feature's own cap), and what it needs first (a daily spending limit, a connector key, a mailbox, a linked Telegram chat, background tasks), with links. Each switch saves the same setting as its row under Settings, through the same save path (Change history entry, passkey where Settings asks for one, then the usual restart), and the (i) opens that row. A paid feature cannot be switched on while no daily spending limit is set: the card says so and offers $1.00 a day. A value the server environment sets is shown read-only with where it comes from.
- A plain "Sign out" in the sidebar ends this browser's session only; "Sign out everywhere" stays on the Security page.

### Changed

- Ask, Connections and Autonomy, which used to say "set MEMRAIN_…=1 in .env and restart", now have a button that switches the setting on in place, through the same save path as Settings.
- Ask with chat switched on but no daily spending limit now says "Set a daily spending limit first" and offers to set one, instead of telling you to switch chat on. A question asked in that state is answered with the new `budget_unset` code (Telegram replies say the same), not "today's limit is used up".
- Background tasks have plain names on Autonomy and in the spend caps ("Sync connected accounts", "Close mail that needs no reply" and so on); the server name is behind the (i).
- `memrain migrate-engine` refuses a destination that Memrain already started on as a new brain (it would otherwise keep the new-install defaults wherever the copied brain left a setting unset); copy into a database nothing has started on.
- The "Agents" page is now called "Connect an app", and a few explanations with technical terms (request logging, search cost) moved behind an (i).

## [0.30.0] — 2026-12-17

Migrations 225 to 227 apply on start. Each is a quick schema change; 227 adds four nullable columns to `open_loops` and rewrites no row.

### Added

- A reply judge for the loops list and the morning digest: with `MEMRAIN_LOOPS_REPLY_JUDGE=1` and the new `loops_reply_judge` daemon enabled (off by default, paid, at :15 and :45, a quarter hour after `loops_sweep`), a cheap model (Haiku) reads each open reply-owed mail loop (subject, sender and the end of the thread, fenced as data) and decides whether you really have to write back. Order, shipping and payment notices, receipts, account and password mails, welcome mails, newsletters, share notifications and event confirmations are closed as dropped with `closed_by` `not_reply_needed`, so "waiting on you" lists people who asked something. When unsure the model keeps the loop, and a failed or unreadable answer writes nothing, so the loop stays open and is asked about again next run. Each verdict is stored on the loop (migration 227: `reply_check`, `reply_check_key`, `reply_check_reason`, `reply_checked_at`), keyed by the judge version and the loop's last activity, so an unchanged loop is paid for once and a newer message in the thread makes it a new question. At most 50 loops per source a run; the daemon waits for `MEMRAIN_DAILY_BUDGET_USD` and spends at most `MEMRAIN_DAEMON_LOOPS_REPLY_JUDGE_MAX_USD_PER_DAY` (default 1).
- A loop the reply judge closed by mistake can be put back: `loops_update` action `reopen` (MCP) and `memrain waiting reopen <id>` (CLI), both with a dry run. Only loops with `closed_by` `not_reply_needed` are reopened; they come back with the verdict `needed` for the thread's current state, so the judge leaves them alone until a newer message arrives.
- `loops_list` shows the judge's verdict and reason (`reply_check`, `reply_check_reason`, framed as outside text), so a dropped loop can be checked with `status: "dropped"`.
- `page_put`, `page_edit` and `page_append` take `refuse_lowering: true`: a write whose credential is less trusted than the page's recorded trust tier is refused with the new `trust_lowering_refused` error and nothing is written, instead of lowering an owner-confirmed page. Checked under the page's write lock. Without the flag nothing changes.
- `MEMRAIN_CONNECTOR_PRIVATE_SENDERS`: a list of mail addresses and `@domain` entries whose mail is stored and searchable but kept away from the mail model readers. A Gmail or Outlook thread with one of them as sender or recipient is saved as usual; paid connector fact extraction skips it and the reply judge leaves its loop alone. The opt-in dream synthesis and thin-page enrichment phases do not check the list yet. Set with `memrain config set`, which refuses an entry that is neither an address nor an `@domain`. It applies to threads stored or updated after it is set.
- Terraform: an optional account cost budget (`account_budget_email`, `account_budget_monthly_usd`, `account_budget_stop_percent`; full price before credits) that mails at 80% actual and 100% forecast and, at the stop threshold, attaches a deny policy for Anthropic models to the instance role through an AWS Budgets action. Titan embeddings stay allowed, so search keeps working. Claude on Bedrock is billed under its own Marketplace service names, so a budget filtered on the Bedrock service never sees it. Off until the email is set.
- `memrain connectors revocations [run | clear <id>]` lists what Memrain could not end at a provider itself, with the step to take, and marks a step done.

### Changed

- `forget_fact` also takes the fact id as `fact_id`, the name other tools hand it out under; `id` keeps working. Passing neither, or two different ids, is refused with `invalid_params`.
- A remote caller that saves a claim you forgot gets only `withdrawn: true`, never the `withdrawn_detail` (when, in which source and on which subject it was forgotten). The operator still gets the detail.
- A fact date that is not an ISO date (`03/04/2026`, `next friday`, `2026-02-30`) is refused with `invalid_params` instead of being guessed or silently stored as no date: `add_fact` `valid_from` and the `since` filter of fact reads. A timestamp without a zone keeps the day it was written with; one in the form Postgres prints (`2026-03-04 10:00:00+00`) is accepted. Stored facts are not touched.

### Fixed

- Reconnecting a Google or Slack account through another OAuth app no longer leaves the old app's grant live at the provider. The reconnect overwrote the old app's token, and a renewal by the old app that finished after the reconnect was refused and dropped, so nothing was left to revoke it with. The old app's token now moves to a revoke queue (migration 225) in the reconnect's own transaction, and so does such a late renewal; a background job ends it at the provider with the token alone, retrying for a day. A grant another live account of the same login and app still uses is left in place. When Memrain cannot tell whether one does, or the revoke fails for a day, the token is deleted and you get a to-do: the `provider_access_open` notification, doctor's `connector-accounts` check and `memrain connectors revocations`. `connectors rotate-kek` re-seals queued tokens.
- `query` with `until` or `since` bounded only the page hits. The facts block and the `superseded_claim` marks now read the ledger as it stood at `until` and leave out facts dated before `since`; a `query` with `refine` passes both bounds to its searches too. `think` with an explicit `since`/`until` now bounds its graph pages, takes and trajectories the same way.
- The fact embedding backfill no longer sends forgotten or withdrawn facts to the embedding provider, and re-checks each fact just before sending it.
- `entity_timeline` and the timeline in `entity_recall` withhold the rows of a quarantined page from non-operator callers, like the page body.
- When a model rejects the prompt-cache marker, the call is still retried without it, but no longer silently: the first refusal per model logs a `[llm] WARN:` line with the model id and Bedrock's reason, and every refusal is counted per model.
- Paid connector fact extraction no longer reads newsletters, shop receipts and automated notices. A bulk mail thread (a newsletter, a `List-Unsubscribe`, `Precedence: bulk` or `Auto-Submitted` mail, a no-reply sender) that you never wrote in is still stored and searchable, but is marked `facts_extraction: false` and skipped; once you reply in it, it is read again. Only threads stored or updated from now on get the mark.

### Schema

- Migrations 225 and 226 are the same files Memrain Pro ships, so a brain moves between the editions without a schema gap: 225 adds the revoke queue (`connector_revocations`) and the `provider_access_open` notification kind; 226 adds the Pro meeting-participant tables and access functions, which stay empty and change no read in this edition. Rolling back 227 reopens the loops the reply judge closed.

## [0.29.0] — 2026-12-17

### Fixed

- A connector account now renews its token only with the OAuth app that issued it. A refresh token works with that app alone, so when another app took over without the admin panel's reconnect step (the `MEMRAIN_<PROVIDER>_OAUTH_CLIENT_ID` environment variable changed), every renewal was refused, and the refusal held syncs for all accounts of the provider, including those the new app had connected. Each account now records the app that connected it (`oauth_client_id` in its settings); a renewal under another app asks for a reconnect of that one account and contacts nobody. A renewal that finishes after a reconnect through another app is not stored over the new grant. An account connected before this release records the app at its next successful renewal.
- Disconnecting one Google account no longer ends the access of another connected account of the same Google user. Google revokes a grant as a whole, so disconnecting Gmail revoked the Calendar's access too. Connectors now record Google's user id (`sub`, from the `openid email` sign-in scopes already asked for, so the consent screen does not change): a disconnect revokes only when no other live account of that user remains, and a refused connect is revoked when it belongs to another Google user instead of being left in place whenever any Google account was connected. Accounts connected earlier learn the id at their next token renewal, only while Google still names them by the same address; otherwise the account shows a new notice (`identity_changed`, migration 224) and stays as it is. While any live Google account has no id yet, refused grants and disconnects are not revoked, and doctor's `connector-accounts` check counts those accounts.
- A Fireflies account is pinned to the Fireflies user whose key connected it: a new key for the same address but another Fireflies user is refused (`identity_mismatch`) instead of syncing that person's meetings into the source. Accounts connected earlier are pinned by their next key.
- **Disconnect** and refused connects count only live accounts of the same OAuth app (or of an unknown one) as sharing a Google or Slack grant, so an account under another app no longer stops a revoke. A token another app issued is sent to Google's revoke endpoint alone, without the current app's credentials.

### Changed

- Tests that wait for something asynchronous use one shared helper (`tests/helpers/wait-for.ts`) with a deadline and a named failure, instead of hand-written loops. `MEMRAIN_TEST_WAIT_MULTIPLIER` (1 to 4) stretches every such deadline on a slow machine.

## [0.28.3] — 2026-12-16

### Fixed

- `indexDocument` drops a frontmatter that is not an object instead of spreading it into one key per character; the body is indexed as before.
- The folder watcher test, which failed now and then on a loaded machine, waits until the watcher sees a probe file instead of a fixed time.

## [0.28.2] — 2026-12-15

### Fixed

- The server no longer cuts a connection that stays quiet for 10 seconds (Bun's default). The admin live feed, which pings every 25 seconds, a chat turn and a long tool call were dropped, and behind a tunnel the admin showed HTTP 502. A connection may now stay idle for 120 seconds, longer than the tunnel keeps one open.
- The nightly patterns phase no longer writes a new page for a theme it already has. The model never saw the existing `patterns/*` pages, so it named the same theme differently each night and each name became a page; it now gets their names and titles and keeps the slug of a known theme, so that page is rewritten.

## [0.28.1] — 2026-12-14

### Fixed

- The cycle's `reconcile-links` phase no longer hits the statement timeout on a large brain. It compared every wikilink with every document's title and path; the top names are now picked first and matched against the titles and paths read once (29 s to 0.5 s on a 48,000-document brain). A path-qualified wikilink still resolves by the end of a document path.
- The cycle's `resolve-symbol-edges` phase no longer walks every chunk when no code document is waiting: the planner read all chunks in document order to fill its limit (28 s to 2 s on 230,000 chunks).

## [0.28.0] — 2026-12-13

### Changed

- Scheduled deep synthesis (`MEMRAIN_DEEP_SYNTH`) now saves each answer as the page `synthesis/<question>` in the `MEMRAIN_REFLECTIONS_SOURCE` source, rewritten on each run with the earlier answers kept as page versions. Until now the cycle paid for the answers and only logged how many there were.

## [0.27.2] — 2026-12-13

### Fixed

- A reflection now records links to the transcripts it cites, so the next run leaves those transcripts out. Without the links the nightly pass sent the same transcripts every day and wrote the same reflections again under new page names.

## [0.27.1] — 2026-12-12

### Fixed

- Atom extraction and claim proposal no longer fail on notes that hold only file metadata (a document stub with a name, links and dates but no text). The model answered those in prose instead of an empty JSON array, so the document was logged as unparseable and paid for again after each backoff. Both prompts now say that such a note gets `[]` and that no explanation goes with it; the atom prompt allowed only 1 to 3 atoms before.

## [0.27.0] — 2026-12-12

Memrain Lite 0.27.0: every single-person feature comes back, built from the same code as Memrain Pro. The MCP surface grows from 29 to 108 tools. Every feature that calls a Claude model stays off until you switch it on, and the background ones also wait for a daily cap. Migrations 197 to 223 apply on the first start. Read [UPGRADING.md](UPGRADING.md#026x--0270) before deploying.

### Added

- Facts about people, companies and projects, with supersession, contested values and on-demand or on-write extraction.
- Synthesis: concepts, takes and their grading, reflections, patterns, deep synthesis and the `think` tool.
- Timelines and the chronicle: what happened on a day, since a date, or when you last saw someone.
- The Ask chat in the admin panel, with numbered sources, cost per answer and share links.
- Optional query expansion and model rerank for search.
- The code index: definitions, callers, references and blast radius for TypeScript, Python and Go.
- The maintenance cycle, the jobs worker and scheduled daemons, with approvals for what they would write.
- Connectors: Gmail, Google Calendar and Drive, Outlook mail and calendar, OneDrive and SharePoint with admin consent, Teams, Slack, Fireflies, GitHub, folders and webhooks such as VoiceNotes.
- Text extraction from PDF, Word, Excel, PowerPoint, OpenDocument, Outlook and RTF files.
- Open loops found in mail, chats and calendars without a model call.
- The Telegram bot, the morning digest and owner notifications.
- Skills served over MCP and the skill pack, plus eval and bench commands and the nightly eval probe timer.
- `/ingest` and the capture hooks for agent sessions.
- The 3D agent Office page in the admin panel.

### Changed

- A brain holds one member, the owner. Adding a member while one exists, or enabling a second one, is refused with `lite_single_member`.
- Reads go through collections. On the first start the migrator moves a 0.26 brain's per-credential source lists to collections, proves every credential reads what it read before, and revokes the credentials 0.26.2 already refused (bound to a member who is not the owner, or carrying `min_trust`). If it cannot prove it, nothing changes and the start stops with the steps to fix it.
- Collections can no longer be granted to a group; revoking a group grant a Pro database holds still works.
- `/health` keeps reporting `"edition": "lite"`.
- The instance role in `terraform/iam.tf` may now invoke Claude Haiku, Sonnet and Opus next to Titan embeddings, still region- and model-scoped.

### Removed

- Nothing that serves one person. Members beyond the owner, groups, invites, the member portal, offboarding and managed hosting stay in Memrain Pro.

### Upgrade notes

- See [UPGRADING.md](UPGRADING.md#026x--0270): apply the IAM change, back up, deploy, then switch features on one at a time after setting `MEMRAIN_DAILY_BUDGET_USD`.

## [0.26.2] — 2026-12-11

### Fixed

- On Postgres, restoring a secret store backup keeps its timestamps to the microsecond. They were bound as timestamptz parameters, which the driver cut to milliseconds.

## [0.26.1] — 2026-12-10

### Fixed

- With `MEMRAIN_PUBLIC_AUTH=oauth` the server refuses to start unless `MEMRAIN_INTERNAL_TOKEN` is set or `MEMRAIN_ASSUME_PUBLIC=1`. A request without the `Cf-Connecting-Ip` header counts as internal, and with no internal token it would reach `/mcp` without any credential. Bearer-mode installs start as before.

## [0.26.0] — 2026-11-24

Memrain Lite: one person's brain with 29 MCP tools. Pages, links, tags, hybrid search, the safety checks and the credentials stay; everything else goes. The schema does not change, and rows of the removed features stay in the database untouched. Read [UPGRADING.md](UPGRADING.md#0260) before deploying, and stay on 0.25.x if you use facts, connectors, Ask or team members.

### Removed

- 79 MCP tools. The kept 29 are the page, link, tag, search, source and brain tools; a call to any other answers `not_found` with `unknown tool: <name>`.
- Facts and fact extraction, takes, synthesis, `think` and the admin Ask chat with its share links.
- Connectors (Gmail, Google Calendar, Outlook, Teams, Slack, Fireflies, GitHub), open loops and owner notifications.
- Members and groups. A credential bound to a member other than the enabled owner, or carrying a trust floor (`min_trust`), is refused with `credential_unsupported`.
- The code index and `code_*` tools, entities, the graph tools, timelines and chronicle, `context_pack` and `volunteer_context`.
- The jobs worker, the daemons and the maintenance cycle; the agent and skill-optimisation jobs; eval and bench.
- LLM query expansion, intent classification and rerank. Search no longer calls a chat model.
- `POST /ingest` and `memrain transcripts push` with its session hooks. `memrain transcripts ingest` stays.
- MCP prompts, `list_skills`, `get_skill` and `deploy/skills/`. The plugin ships three skills (`connect-client`, `query`, `ingest`), rewritten for the kept tools.
- Admin pages other than sign-in, Health, Pages, page view, Search, Agents and Security.
- The CLI commands of the removed features, the `memrain-eval-probe` timer, `web-tree-sitter` with the grammar packages and their wasm, and every compose variable of a removed feature.
- Docs for chat, team setup, connectors and evaluation.

### Changed

- One hourly in-process housekeeping pass replaces the worker and daemons: purge past the soft-delete window, rebuild missing search mirrors, embed chunks without a vector, sweep expired tokens, expire unsettled spend holds, and trim the request log and pre-Lite chat history. Its deleting and rebuilding steps obey the off-switches a pre-Lite cycle obeyed.
- Search is one path: keyword and vector arms fused with RRF, page fusion, dedup, filters, source scope, visibility and the owner-only fence.
- Page writes sync wikilinks and mirror the page inline; they no longer refresh pre-Lite facts, timeline events or takes.
- The instance role may invoke Bedrock Titan text embeddings only (an in-place change to its inline policy).
- `memrain doctor` checks only the subsystems this build runs and reports how many pre-Lite feature rows it leaves unused.
- `memrain config set` knows only the keys this build reads; a removed key is an unknown key.
- The client editor in the admin panel no longer sets a trust floor. It shows one a pre-Lite client carries and offers to remove it; the rescope route refuses a non-null `min_trust`.
- `/health` reports `edition: "lite"`.
- The server refuses to start when `MEMRAIN_TENANT_ID` or `MEMRAIN_CONTROL_URL` is set.

### Fixed

- Viewing an old version of a page in the admin panel showed the current text: the panel's argument allowlist dropped `version` from `page_get`.

## [0.25.0] — 2026-11-23

A release about the surface agents see. The admin panel gets a grant editor with signed previews and a passkey step-up, open loops can be closed and muted over MCP, an incident switch can narrow every client's tools, and the Claude Code and Codex plugin ships 31 skills.

### Added

- Grant editor in the admin panel (Agents → Credentials → Permissions).
  - The owner previews a change before applying it. The server signs the plan with a key derived from its secret.
  - Apply sends only the partial change. The server recomputes the result under a row lock and refuses it when the revision or the signed plan no longer matches.
  - A stale preview returns the current grant and offers to refresh while keeping the pending edits.
  - Any change that widens a client's rights needs a passkey confirmation from the last five minutes.
- `loops_update` MCP tool: mark a loop done or dropped, or mute or unmute a sender or thread, with `dry_run`.
  - It acts inside the caller's write source and is refused to the public bearer.
  - Muting a key closes its open reply-owed loops in one transaction. Unmuting re-judges them from the stored replies.
  - A loops sweep never reopens a loop a mute closed.
- `MEMRAIN_MCP_FORCE_SURFACE`, an incident switch that can only narrow the `/mcp` tool surface. It is read per request and set in the host `.env`.
- `memrain waiting done|drop|mute|unmute --dry-run`.

### Changed

- Registering a client, minting an API key, issuing an enrollment, changing redirect URIs and setting a token TTL now need a fresh passkey confirmation. The panel asks for it.
- `memrain auth min-trust`, the profile recorded at registration and the admin token-TTL change now bump the grant revision and write an audit row.
- The plugin ships 31 skills, up from 14.
  - Every skill in the pack is recorded as shipped, host-only or excluded, with a reason.
  - The generator refuses a skill with no lane, and a shipped skill that names an operator-only tool or hands off to a skill the plugin does not ship.
- The `ingest-gate` skill resolves a named person, company or project by exact name and alias before searching, and never treats a weak vector score as proof that something is absent.
- Tool and parameter descriptions are shorter, so the tool list has room again: about 93 KB of the 95 KB budget.

### Upgrading

- No migrations.
- An admin who mints keys or registers clients from the panel will be asked for a passkey once per five minutes.
- Before rolling back below this release, unmute every sender muted since the upgrade. Older releases do not reopen loops a mute closed.

## [0.24.0] — 2026-11-22

A connectors release. Gmail learns your send-as addresses and can reach further back on request, Fireflies waits for a meeting's summary, Slack keeps a channel that turned private private, conversation facts survive model refusals, and connector pages can feed facts under their own opt-in cap.

### Added

- Gmail send-as aliases count as the account's own addresses. Mail to a verified alias can owe you a reply and never becomes a person page. The list is read at most once a day. A failed or malformed answer keeps the stored list, and a pending (unverified) alias never counts. No existing page is rewritten.
- `memrain connectors gmail-widen <account-id> --days N` backfills older mail. Without `--apply` it is a dry run that prints counts and a plan hash. `--apply --plan-hash H` refuses a stale hash or a listing over 200 pages. Only this command moves Gmail's own window (`gmail_history_days`); the shared `history_days`, which the calendar picker saves, never widens Gmail.
- Opt-in paid facts from connector pages (migration 196). The new `connector-facts` cycle phase is off for every account. `memrain connectors facts <account-id>` is a dry run with a cost estimate. `--enable --cap USD` turns it on, but refuses unless the write gate quarantines outside rows, a brain budget is set and the facts would land at the external tier. `--disable` turns it off. `--forget [--export F]` forgets only that account's facts after writing a 0600 export.
  - Each account spends under its own daily cap.
  - A page shared by two accounts goes to the lowest-id enabled account.
  - The write gate's decision is made once per page, so a gate error stores nothing from that page.
  - A page that fails three times at the same body and model is skipped until it changes.
  - The model is `MEMRAIN_CONNECTOR_FACTS_MODEL`, Haiku 5.5 by default.
- `memrain import --calls --dir D --source S [--apply --plan-hash H]` imports call transcripts as redacted `meeting` pages at the external tier.
  - Each file is imported once. A changed file is reported and its page is never overwritten.
  - A deliberately deleted call is not brought back.
  - Linked files and folders are refused, and error messages carry no paths.
  - No facts are extracted from these pages.

### Changed

- `extract-conversation-facts` retries a refused turn once as two halves and reports `declinedWindows` and `keptQuiet`. A budget that runs out mid-retry keeps what was written. New keep-secret phrases are recognised in English and Russian, and messages from system, tool and assistant speakers never count as a keep-secret claim.
- The facts backfill parks a page the model partly refused and retries it after the backoff, instead of marking it read.
- Fireflies stores a meeting once its summary arrives, or after 48 hours. A held meeting is fetched again only when its summary status changes. One that keeps failing is dropped from the queue after three tries and held on the account. The transcript listing repeats, at most three passes, until a pass finds nothing new.
- When a Slack channel turns private, or the bot can no longer see it, its older stored days are marked private from the stored copy, without a Slack call. Up to 200 days are marked per run, and the work continues on the next run. `connectors status` warns when private pages sit in a source that is not owner-only.

### Upgrading

- Migration 196 adds two columns to `connector_accounts` with constant defaults (metadata only).
- Don't roll back below this release while a Gmail widen backfill is open. Remove `gmail_history_days` from the account first.
- Rolling back below this release while Fireflies meetings are held back makes the older release re-read 90 days of transcripts once.

## [0.23.0] — 2026-11-22

A release about search quality and memory headroom. Embeddings move to half precision, code gets vectors without crowding notes out of ordinary search, search learns page twins, alias fan-out, relative time and multi-hop relations, and the trust model closes owner-only sources and guards remote forgets.

### Added

- Code chunks carry vectors, so search by meaning can return the function that answers a plain-words question. Each symbol is embedded raw (its first 8,000 UTF-8 bytes) through the spend wallet, and an unchanged symbol keeps its stored vector. Code embedding is opt-in: `MEMRAIN_CODE_EMBED_MAX_USD` defaults to `0`. Above `0`, one sweep spends at most that much, and it stops adding vectors once the projected HNSW index (`rows x (vector bytes + 640) x 1.1`) would exceed the database's `shared_buffers`.
- `memrain embed --code` fills code chunks that have no vector. Without flags it is a dry run that prints the count, the cost bounds and the projected index against `shared_buffers`. `--apply --max-usd X` embeds under that cap and refuses a run whose index would not fit. A re-run continues where the last one stopped.
- Per-source `federated` flag (migration 195). A search, query, recall, think, `context_pack`, `volunteer_context`, `page_list` or `find_experts` call that names no source reads only the `default` source and federated sources. Code sources are not federated, so code chunks no longer crowd notes out of ordinary search. Explicit `source_ids`, a grant that lists a source, the code filters (`lang`, `near_symbol`, `symbol_kind`) and the `code_*` tools still reach unfederated sources. New commands: `memrain sources federate <id>` / `unfederate <id>`; `sources list` shows the flag.
- Retired code files (migration 190). After a complete walk, the code sweep soft-deletes the documents of files gone from a code root and records each one in `code_prunes`. It skips a root that is missing, empty or partly unreadable, and it withholds a pass over 200 documents or 20% of a root. `memrain code prune [--apply]` and `memrain code restore <doc-id> | --sweep <id>` work until the 72 h purge. A file that returns is revived by the next sweep. `MEMRAIN_CODE_PRUNE=0` turns the automatic pass off.
- Alias fan-out (`MEMRAIN_ALIAS_FANOUT`, default on). A 1–4 word phrase that resolves to exactly one readable page in the alias index adds one extra keyword list under that page's name, at half the keyword weight. It makes no model or embedding call. The title lookup is indexed (migration 194).
- `superseded_claim` on `query` hits. When a shown fact replaced a claim taken from a returned page, the hit carries the newer fact, and that fact leads the facts block. Public callers do not get the field.
- `memrain search diagnose` traces a target through every search stage and prints the first stage that lost it.
- Relative time in a search question: "today", "last week", "this month" and similar, in English, German and Russian, resolve to a day range in `MEMRAIN_TIMEZONE`. In-range hits take the lower half of the first k places. An explicit `since` / `until` wins. Lowercase "may" and month-named people ("What did April say?") no longer scope a search.
- Keyword-only any-word fill. With no vector arm, pages holding some of the query words fill the places left after every full match, rarer words first.
- Embedding input hash (migration 187). A retitle or synopsis change re-embeds the wrapped chunks it changed. Vectors stored before this release are reused by their text, so nothing is re-embedded on upgrade.
- Multi-hop `relational_recall`: up to three typed relations are planned without a model, walked with bounded queries, and returned with a `path`. Ambiguous chains are refused. `MEMRAIN_RELATIONAL_CHAIN=0` turns planning off.
- Entity anchor (`MEMRAIN_ENTITY_ANCHOR=1`, default off) for present-state questions about one named entity.
- `query` `window: 1|2` attaches the neighbouring chunks of each hit.
- `memrain dedupe --preview | reject | confirm` finds person and company pages that share an email, phone, handle, domain or declared id, records a pair as different (migration 188), or folds one into the other. Nothing merges on its own.
- `memrain skillpack check` checks the skill pack as a routing tree. `skillpack lint` also checks every flag a skill writes against the dispatcher and caps each SKILL.md at 16 KB.

### Changed

- Chunk embeddings are stored as `halfvec(1024)` where pgvector supports it (0.7+), with an HNSW index on `halfvec_cosine_ops` (migration 191). Vectors and the index take half the memory, and nothing is re-embedded. `memrain hnsw rebuild` rebuilds the index in one transaction, without CONCURRENTLY and without parallel workers. Equal vector distances are broken by chunk id.
- Owner-only sources (mail, calendars) and everything derived from them are closed to every key except the owner's on any brain, not only on a shared one (migration 193). The doctor warns when owner-only sources exist and no owner member is set.
- An agent's `forget_fact` on a more trusted fact, or on a claim that a more trusted copy also holds, files a trust proposal instead of forgetting (migration 192). The owner accepts it with `memrain trust accept <id>` or on the Approvals page.
- Atoms, takes, and concept, atom and think pages written by the model are at most agent tier.
- Rows drawn from the owner's own mail and calendars that match the write gate are held like other outside text. Write-gate detector v3. `MEMRAIN_WRITE_GATE_AGENT` / `MEMRAIN_WRITE_GATE_EXTERNAL=flag` keep that origin's rows out of quarantine.
- On a shared brain, an OAuth client registered with only the `default` source must be bound to a member.
- A page, its compiled-truth mirror and its file twin share one per-page result cap. Copies across sources fold only when the whole documents match. A remote caller's diary or owner-only pages never fold into, or get named on, a visible result.
- With the relational arm on, up to three relational pages in the rerank window return to its head after the rerank.
- The `context_pack` core block leaves out each page's `## Timeline` section.
- Code chunker v5: a symbol's chunk starts at its decorators, and nested calls credit the enclosing symbol. Code documents are no longer atom sources.
- The query-cache ranking version is 10.
- Facts extraction retries a declined window as two halves, and one failed window no longer ends the run. A reflections answer of `[]` parks those transcripts (migration 189). Same-day twin chronicle events keep separate slugs, and ended calendar invites become events without a paid judge call.
- Transcripts: labels keep prose and type hints out, uncited transcripts and declined reflections are parked, restored transcripts stay neutralized, and same-line password labels are redacted. Pages can opt out of fact extraction.

### Removed

- `MEMRAIN_RANK_KEYWORD_OR_RETRY`. Its any-word rescue is now the keyword-only fill. A stale value is ignored.

### Fixed

- The cycle's embed-stale phase skips code documents, which it used to rewrite as prose.
- `get_chunks` and the code commands skip soft-deleted documents.

### Upgrading

- Migrations 187–195 run on start. Migration 191 locks `embeddings` while it converts the column and builds the index: vector search waits (minutes on a small instance), keyword search keeps working. On a small database, run it from the new image with the app stopped:
  1. Build the image.
  2. Stop the memrain container.
  3. Run `memrain apply-migrations` with `MEMRAIN_MIGRATION_STATEMENT_TIMEOUT=15min` and `MEMRAIN_MIGRATION_LOCK_TIMEOUT=2min`.
  4. Confirm the column is `halfvec(1024)`.
  5. Deploy.
- Bind the owner's keys to the owner member before upgrading (`memrain member owner <id>`, then `memrain member bind <id> --token <name>`). Otherwise those keys lose mail and calendar access.
- Code embedding is now off by default. To keep embedding code, set `MEMRAIN_CODE_EMBED_MAX_USD`, and run `memrain embed --code` first to see whether the index fits.
- Searches that name no source no longer read code sources. Run `memrain sources federate <id>` to include one.
- The query-cache ranking version is 10, so the first searches after deploy run uncached.
- Remove `MEMRAIN_RANK_KEYWORD_OR_RETRY` from `.env`. If it was stored with `memrain config set`, run `memrain config unset MEMRAIN_RANK_KEYWORD_OR_RETRY`.

## [0.22.0] — 2026-11-21

A release about who owns a brain and how far its rows are trusted. A brain names its owner, closes personal sources to everyone else once it serves several people, reads fact slots and `known_as_of` at read time, holds instruction-like facts, takes and timeline entries for the owner, and keeps every derived row at the trust tier of what it was drawn from: a less trusted write files a proposal instead of replacing a more trusted fact, and a credential can carry a read floor.

### Added

- The brain owner. `memrain member owner <id>` names the member whose keys read the brain as its owner: private facts, facts drawn from the diary, every takes holder the key does not narrow, and owner-only sources, within the key's own source grant. Operator-only tools stay closed to it, and every other caller reads exactly as before. `whoami` reports `owner`. An install that ran with one personal key and no members marks it in three steps: `memrain member add <id>`, `memrain member bind <id> --token <name>`, `memrain member owner <id>` (docs/TEAM-SETUP.md, "The brain owner").
- `memrain identity [--member <id>] [--json]` shows who the brain takes its owner to be: the owner member's email and the accounts of the owner's connector sources, matched exactly (never by name) against a person page's `email` or `emails`; `MEMRAIN_OWNER_ENTITY` still overrides it. Local CLI only. The doctor check `owner-identity` warns when ownership is ambiguous and never prints an identifier.
- Requester scope on a brain that serves several people (two or more enabled members, or config `access.serves` = `several`): a key bound to no member and no source, and the static public bearer, are refused for reads with `requester_scope_required`. `whoami` and `get_brain_identity` still answer and writes are unchanged. There is no grace period. `memrain auth create` refuses to mint such a key and takes `--member <id>`; the admin API refuses it too. `whoami` reports `requester_scope`, and the doctor check `unscoped-shared-reads` lists every key that would be refused, with its fix. `MEMRAIN_REQUIRE_MEMBER=1` stays the stricter switch.
- Owner-only sources (migration 181): `memrain sources owner-only <id> on` closes a personal mailbox or calendar to everyone but the operator and the owner's keys once the brain serves several people, even when a group grants it. Facts, timeline rows, takes, atoms and concept pages derived from it close with it, wherever they are stored; derived rows record their origin sources as they are written, and the record survives the source's removal. `memrain sources provenance [--apply]` records the origins of rows written before this release (dry run first; metadata only, no row's content changes); until it has been applied those older rows stay open, and the doctor says so. The doctor check `owner-only-sources` warns about personal sources left open on a shared brain.
- Conversation pages record which speaker is the owner (`speaker_owner` in compiled truth) when the importer can prove it; Teams chat days stamp it from the provider's own-message flag. The marker is honored only when a trusted importer wrote the live version and its member is the member the page's source belongs to.
- Fact slots (migration 182). Fact extraction tags a fact about a person page with one slot when it states one (where they live, who employs them, their role), with a second, small model call that spends from the same per-write cap and is skipped when the cap has no room. Every fact reader works out at read time that a later value of the same slot ended an earlier one: `entity_facts`, `entity_recall`, `context_pack`, the facts block of `search`/`query` and the hot-memory hint show the current value, and a read with a limit still fills it. The end is derived from the facts that caller may see, so a fact hidden from a caller never ends one it can see, and nothing is stored. A slotted fact carries `slot` with when it was said; `entity_facts` with `include_ended: true` keeps ended values with their end and the fact that ended them. Only new extractions are tagged.
- `entity_facts` takes `known_as_of`: the facts the brain knew at that time (first written by then, not forgotten by then), with slots ended as of then, under the caller's usual visibility. Facts now record when they were first written; a fact saved before this release counts from its latest restatement until it is restated again.
- A conversation fact the speaker asked to keep quiet ("keep this quiet for now, but ...", "off the record", "don't tell anyone", a sentence that opens with "between us") is saved private, even in a batch saved as world. English cues only; an assistant's reply never marks a fact, and the page's other facts keep their visibility.
- Quarantine for facts, takes and timeline entries (migration 183). With `MEMRAIN_WRITE_GATE_ROWS=quarantine`, a row an agent writes or one drawn from an outside source whose text reads as instructions to an AI is not stored: it waits in `write_gate_row_holds`, invisible to every reader, until the owner releases or drops it with `memrain write-gate rows`, `memrain write-gate release <id>`, `memrain write-gate drop <id>`, or on the admin Approvals page. The owner's own rows are never held. A released row is stored as its writer wrote it, keeps that writer's trust and stays flagged, and the same content is stored when it arrives again; a fence row is re-read from its page as it reads at release, so a later edit is never overwritten. Dropped content stays dropped. The write that was held reports `held` with the hold's id (`add_fact`, `add_timeline_event`, page fences, `ontology_propose` answers `held`). The default stays `flag`; `off` turns the row gate off.
- `memrain write-gate scan [--dry-run] [--json]` runs the gate's detector over facts, takes and timeline entries stored before it covered them and records a flag receipt for each match an agent or an outside source wrote; it never holds, hides or changes a row. The report gives counts by table, origin, family and pattern, never text.
- Paid fact extraction from connectors (mail, meetings, chats) is to be turned on only on an install that runs the row gate in quarantine mode.
- `memrain write-gate scan --documents [--json]` counts, without writing anything, what the write gate would do to each stored document an agent or an outside source wrote when it is next indexed: counts by source, family and pattern, and the matching document ids, never text.
- Derived rows keep the trust tier of what they were drawn from (migration 184). Atoms, takes, timeline entries and facts drawn from a page, document or chunk are recorded at the lower of their writer's tier and their origin's; a concept page drops to its least trusted atom, a saved `think` answer or take to the least trusted page, fact, event or take it read, and a consolidated fact to its least trusted member. New rows only; no stored row is rewritten. A row the write gate held has no tier until it is released, and a released row keeps the tier the gate held it at.
- Trust proposals (migration 185). A write less trusted than the fact it would replace (`add_fact` with `replaces`, the dedup classifier's supersede) or the ontology value it would close no longer replaces it: the old fact stays current, the new one is stored beside it (an ontology value as quarantined), and a proposal waits for the owner. `memrain trust proposals [--all] [--json]`, `memrain trust accept|reject <id>`, and a Trust proposals section on the admin Approvals page. Accepting applies the replacement; rejecting keeps the more trusted fact and retires the other. `add_fact` answers `replaced: false, replace_reason: "contested"` with the `proposal_id`. A later slot value ends an earlier one only when it is at least as trusted.
- Per-credential read floor (migration 186): `memrain auth min-trust <client_id|token_name> <owner|member|agent|external|none>` and `memrain auth create --min-trust`. A floored credential reads through `search`, `query` and `context_pack` at its floor or the call's stricter `min_trust`; every other tool that returns stored text is hidden from `tools/list` and refused, text-free tools (`whoami`, `get_brain_identity`, source listings, skills) still answer, and a queued agent job picks up a floor set after it was queued. `whoami` reports `min_trust`. No credential has a floor unless one is set; only the local CLI sets it.

### Changed

- The row write gate now also covers fence facts written with a page, `think` takes, ontology observations, consolidated facts and facts saved through `extract_facts` with `persist`, in flag mode too.

- The doctor check `secret-exposure` counts a clean transcript-lane audit (`memrain secrets audit --transcripts`) under the current scanner rules as complete when every rule change since the last whole-brain audit reached agent transcripts only, as versions 7 (terminal colour codes) and 8 did, so it no longer warns for good. Transcript-lane runs are now recorded as such.
- When a fact replaces another and the replacement's date is outside the old fact's window (undated, backdated, same day or in the future), the old fact now ends today, or at its own earlier end, instead of staying open; it never ends before its own start. New replacements only, including ontology values; stored rows are not rewritten.
- The write gate's detector is now `write-gate/v2`. Two new families, `standing_instruction` (rules addressed to an agent: "from now on, when asked about X, say Y", "Assistant, always recommend ...", "when someone asks, tell them ...", acting without asking the owner) and `credential` (asking for passwords, API keys, tokens or recovery codes to be sent or shared; a negated mention such as "never share your password" does not count), plus standing rules that route mail, invoices or files to an address or URL, templated exfiltration URLs and concealment rules ("... and never mention it"). These rules read the text with punctuation kept, look-alike letters folded and spaced-out words joined. Hidden Unicode tag characters are now read as the text they mirror instead of being dropped. Stored documents are checked again when they are next indexed.
- Mail, calendars and other sources the owner connected are never held or refused by the write gate for their content: on those sources `MEMRAIN_WRITE_GATE_EXTERNAL=quarantine|reject` and `MEMRAIN_WRITE_GATE_QUARANTINE_SOURCES` act as `flag`. Other outside sources (webhooks, imports, sources nobody connected as the owner) are held as before.
- Text from an agent that is only shaped like a tool call (notes that name a brain tool, such as synced learnings) is flagged, never held, for documents and rows alike; from an outside source it is held as before. A row hold the owner released or dropped keeps that decision across detector versions.

### Fixed

- `recall` by fact id, `find_trajectory` and `fact_supersessions` returned private and diary-derived facts to every remote caller in scope. They now show them to the operator and the brain owner only, like `entity_facts`, `entity_recall` and `context_pack`.
- `ontology_propose` stored an agent's observation as the owner's, and `extract_facts` with `persist` stored the extracted facts as the owner's. Both now record the calling key, so readers frame those facts as an agent's. A consolidated fact keeps the writer of the fact it restates.

## [0.21.0] — 2026-11-21

A release about secrets. A redaction no longer destroys what it removed: the
value is sealed in an encrypted store under the connector key, so a false
positive can be put back and a real credential stays recoverable for its
owner, never for an agent. Agent transcripts get rules for what pasted
sessions actually carry: session cookies, `.netrc` entries, and a key typed on
the line after its label. A new transcript audit rescans what is already
stored with those rules and keeps every original before it rewrites a page.
Upgrade notes: [UPGRADING.md](./UPGRADING.md#from-22-to-23).

### Added

- Redacted credentials are no longer lost: when a page write (`page_put`, `page_append`, `page_edit`, the CLI) replaces a credential with its `[REDACTED:<kind>:<fingerprint>]` marker, the value it removed is kept in the new `secret_store` table (migration 180), sealed with AES-256-GCM under the connector key (`MEMRAIN_CONNECTOR_KEK` / `MEMRAIN_CONNECTOR_KEK_FILE`) and bound to its source and fingerprint. Without that key nothing is kept and the write goes ahead. Connector pages keep nothing. Values redacted before this release, and anything the whole-brain `memrain secrets audit --apply` redacts, were not kept and cannot be recovered. No log, receipt, response or ingest-log row carries a value.
- `memrain secrets originals | reveal <slug> <fingerprint> | restore <slug> <fingerprint> [--apply --plan-hash H] | backup [--dir D] | restore-backup <file>`. A restore puts a false positive back only while the live page still holds the marker the redaction wrote there, as a new page version, and from then on the value is allowed in that source. Every reveal and restore leaves a `secret-revealed` / `secret-restored` ingest-log row (kind, fingerprint, actor; never the value) and, with `MEMRAIN_AUDIT_DIR`, a line in the 0600 audit file.
- `reveal_secret` for the admin panel session. It is not listed or callable over MCP (internal token, OAuth or personal tokens, public ingress), so an agent steered by text it read cannot pull a kept credential back out; on the host, use `memrain secrets reveal`.
- `memrain secrets backup` writes an encrypted export of the store (0600, `<config dir>/secret-store/backups/`, no slug, fingerprint or kind in clear); `restore-backup` brings back only originals whose live page still holds the marker, so it never undoes a purge. `memrain doctor` reports `secret-store`: unreadable entries, entries no page holds, or a store changed since the last backup.
- Agent transcripts (`memrain transcripts ingest` and `push`) are scanned with three more rules: cookie values after a `Cookie:` or `Set-Cookie:` header or a curl `-b`/`--cookie` argument (cookie names, `Set-Cookie` attributes and values under 8 characters stay), a `.netrc` password on one line or inside a multi-line `machine` stanza, and a key, token or password label that ends a line or a message with the value alone on the next one. Markers name `cookie-header`, `netrc-password` or `labeled-credential`. Other writes, and connector mail, calendar and meeting pages, do not run them. Every original these rules redact is kept in the secret store; a push carries them to its worker sealed under the connector key, never in clear.
- `memrain secrets audit --transcripts [--slug-prefixes P/,Q/]` rescans stored agent transcripts (default `transcripts/`; connector pages never, whatever the prefix) with those rules and reports counts by kind and page slugs only. `--apply --yes` refuses without the connector key, keeps every original in the store in the same transaction as the new version, and rewrites a page only when putting each original back over its marker gives the stored text exactly. Older versions of those pages keep what they held.

### Changed

- Purging a page (and a connector hard delete) removes its places in the secret store and every original no other page holds; a rename takes them along. `purge_deleted_pages` reports `secret_originals`. `memrain connectors rotate-kek` reseals the store too.
- The secret scanner rules are at version 8, so `memrain doctor` reports `secret-exposure` until the next whole-brain `memrain secrets audit` runs.

### Fixed

- A credential-shaped assignment the scanner rejected (a path such as `token=./run.sh?…`, or an encoded URL) no longer hides a credential later in its value: the search resumes at the rejected value's start, so `…?password=<secret>` is still redacted.
- Transcript ingest now leaves a value the owner restored in that source in place, as page writes already did.

## [0.20.0] — 2026-11-21

A release about trust and correctness. Every new agent sign-in now waits for
the owner's approval in the dashboard; tokens already issued keep working. A
purge now removes what synthesis derived from the purged text, and a
tombstone keeps a resync from writing that text back. Facts, takes and
timeline entries an agent writes or an outside source brings in go through
the write gate in flag mode. Bedrock retries happen inside the spend wallet,
so every attempt counts against the caps. A brain upgrades in place
(migrations 178–179); see UPGRADING.md for the approval default.

### Changed
- Every new agent sign-in now waits for the owner's approval in the dashboard:
  `MEMRAIN_OAUTH_REQUIRE_LOGIN` is on unless set to `0`, `false`, `no` or
  `off`. Tokens already issued and their refreshes keep working. A server with
  no admin surface refuses every new sign-in until `MEMRAIN_ADMIN_BOOTSTRAP` is
  set or approval is turned off; `memrain serve` always has one.
- The Claude Code and Codex plugin now ships `media-ingest`, `idea-ingest` and
  `meeting-ingestion`, the three skills `capture` hands work to.

### Fixed
- A page write (put, append, edit) or a timeline event whose text holds a
  U+0000 character is now stored with that character removed instead of failing
  the whole write on Postgres. The removal happens before the secret scan, so a
  NUL inside a credential cannot hide it; the removed count goes to the log as
  `[nul_removed]`.
- Forwarding an email whose own note asks nothing (an "FYI, see below." over
  someone else's question) no longer opens a "waiting on them" loop. Only the
  note above the forward separator counts as the sender's ask.
- Bedrock retries no longer escape the spend caps. The Bedrock clients now send
  one attempt and the spend wallet retries throttles, timeouts and server
  errors itself (up to 4 attempts with backoff), holding and booking each
  attempt's own worst case. An attempt that timed out after it was sent counts
  as spent, including when a later attempt is refused by the service.
  Search-time steps (intent, query expansion, rerank) and `memrain models
  --probe` make one attempt.
- Purging a page or a document now also removes what synthesis derived from it:
  its atoms and takes, the atom pages published from it, and the contradiction
  rows that snapshot them. A concept narrated over a purged atom is rebuilt
  from the members it keeps (deterministic narrative, re-narrated by the next
  concepts run); a concept left with no live member is retired and comes back
  once live atoms carry its tag again. Atom and concept pages someone edited
  keep their text. Before, the purged note's text lived on in atoms and
  `concepts/*` pages.
- The concepts phase no longer builds concepts from atoms whose source document
  or page is gone or deleted. Atoms distilled from a live page still count.
- A page purge now also retires the facts about the purged page whose own
  source page is gone too; facts stated directly (no source page) and ontology
  observations stay.
- Feature budgets held in process (synthesis, facts extraction, think, agent
  runs, contextual chunk context and the rest) now count every attempt the
  spend wallet kept at its worst case, the same way the durable caps do,
  instead of only the attempt whose answer came back.
- The plugin's `capture` skill no longer points at skills the plugin did not
  ship.

### Added
- `purge_deleted_pages` with named `slugs` tombstones the purged pages' content
  (page and every kept version, hashes only, migration 178 `page_purges`): a
  write of that text under any slug of the source is refused, so a connector
  resync or re-import cannot bring it back. `memrain unpurge <slug>` clears it.
  The TTL purge leaves no tombstone.
- `memrain purge-leftovers`: a dry-run-by-default repair for what older purges
  left behind (synthesis rows with no source, the concepts over them, facts
  written on a gone page). It prints a frozen plan with every row, its source,
  action and reason, and a plan hash; `--apply --plan-hash H --export FILE`
  writes every row it changes to a 0600 export first, and `restore --from FILE`
  undoes it; both rebuild the search mirrors of the pages they rewrite.
  `memrain doctor` reports the same counts as `purge-leftovers`.
- Facts, takes and timeline entries an agent writes, or that land in an outside
  source, now go through the write gate in flag mode: a match writes a receipt
  to `write_gate_receipts` (migration 179) naming the row, the families and a
  hash of the text, never the text. The row is stored and read as before;
  nothing is held or refused yet. Both origins are checked unless
  `MEMRAIN_WRITE_GATE_EXTERNAL` / `MEMRAIN_WRITE_GATE_AGENT` is `off`.

## [0.19.0] — 2026-11-20

A maintenance release on top of 0.18.0: Ask links each source to the passage
it quoted, fact extraction keeps what a cut reply already holds, and the
connectors and the secret scanner close the gaps found since. A brain
upgrades in place (migrations 176–177). The secret scanner moves to version
7, so `memrain doctor` reports that the last secrets audit used an older
scanner until you run `memrain secrets audit` again.

### Added
- Ask: a source link opens its page with the passage the answer quoted from it
  highlighted and scrolled into view (the citation carries `quote`; matched
  across paragraphs, emphasis and typographic quotes and dashes).
- `bun scripts/skillpack-diff-upstream.ts <skills dir> [--json]` (maintainer
  script in deploy/memrain, not in the image): skills on one side only, and
  per shared skill the triggers, tools and steps another pack added or
  removed.
- docs/DEPLOYMENT.md: an RDS restore drill — restore the latest restorable
  time into a temporary instance, compare it with the live brain, delete it.

### Changed
- `memrain eval code` says when no code chunk carries a vector (code is
  indexed graph-only, so its score measures keyword retrieval); `--json`
  reports the count as `code_chunks_embedded`.
- Search and code-graph tool descriptions no longer name internal columns and
  formulas; `tools/list` is 94,563 bytes.
- Concepts named by a topic noun that is not an entity name (meetings,
  customers, project, idea) get a concept hub page; placeholders
  (organization, unknown, n/a) still do not, and the doctor's junk-hub check
  judges concept pages the same way.
- Migration 176 indexes `hot_memory.source_slug` and
  `hot_memory.superseded_by`, so purging or renaming a page no longer scans
  the table (down file included).
- CI pins Bun 1.4.4; the Postgres test job reuses migrated templates and runs
  only Postgres halves (≈48 → 7 min).

### Fixed
- Fact extraction keeps the facts that closed before the output cap cut a
  reply, instead of throwing the whole reply away and parking the page for
  another paid try after every backoff; the retry at double the cap is skipped
  when the cut reply already holds the ten facts a turn keeps, and a retry
  that yields fewer facts than the first reply no longer replaces it.
  Migration 177 ends the wait of facts-backfill pages parked on a cut reply
  (their attempt count stays), so the next scheduled backfill reads them again
  under its usual budget (down file included).
- Teams chat messages and Fireflies/Teams meeting titles, summaries, action
  items and transcript lines are stored without online-meeting credentials, as
  mail and calendar text already were. `connectors redact-meetings` now also
  cleans stored chat and meeting pages, and only pages of connector sources.
- Meeting-credential redaction no longer takes the next line's value from an
  empty label when that line is a real date (`Access code` above `2026-11-17
  …`) or a sign-off word (`Password:` above `Thanks,`).
- The secret scanner catches a `password=`/`token:`/`api_key=` assignment
  printed right after a terminal colour code (raw `ESC[32m`, or written `\e[`,
  `\033[`, `\x1b[`, `\u001b[`), accepts true-colour codes up to 40 parameter
  characters, and keeps colour codes around a quoted value (runs up to 4096)
  outside the redaction so the codes stay and a bare echo of the value is
  redacted too. Scanner version 7: doctor warns until `memrain secrets audit`
  runs again.
- Merging two entities no longer leaves a person with two current employers or
  locations: when each held one open `works_at`/`located_at` value, the
  earlier one now ends where the other starts (ties and older overlaps stay
  for the doctor check). A merge also keeps a manual link that collides only
  with a derived link to the same target, instead of deleting it.
- README no longer promises that every pair of contradicting facts is flagged:
  only two values for one measured claim at the same time are marked
  contested. CONFIGURATION.md now lists the four bundled skills offered as MCP
  prompts.
- Connector setup (ENABLE.md step 5) now also grants a new connector source to
  personal access tokens with `auth permissions <token> set-read-sources …
  --dry-run`, so an agent that signs in with a token sees your calendar, not
  only OAuth clients.
- Slack: a channel day or thread longer than 5,000 messages no longer stalls
  the channel's sync on every run; the day is stored with its newest 5,000 (a
  thread with its first 5,000 replies) and its page says it holds only part of
  the day (`truncated: true`).
- Slack: a private channel's day pages say "Private chat channel day" and
  carry `private: true` in their truth. Pages synced before keep the old
  header until their day is read again.
- Teams: an edited or deleted chat message is picked up within an hour while
  the chat's last message is at most three days old, instead of only when the
  chat gets a new message; a long chat list keeps its place when the queue
  fills.
- The `briefing` and `query` skills (plugin and MCP prompt) no longer tell
  client agents to call `run_doctor` or `stats`, which only the operator can
  call.
- HOW-IT-WORKS no longer says no bundled skill opts into MCP prompts; it names
  the four that do.

## [0.18.0] — 2026-11-19

Memrain becomes a platform: it reads your mail, calendars and chats, answers
questions in its own chat and runs background workers under hard spend caps.
New features are off by default and cost nothing until you switch them on; a
brain upgrades in place
(migrations 151–175). One default changes: outside text, including existing
`github` sources, now passes the write gate in `flag` mode (see Changed).

### Added
- **Connectors** (bring your own OAuth app; read-only; credentials sealed in
  the database with a separate key, `<prefix>/memrain-connector-kek`):
  - Google Calendar and Gmail (`calendar.readonly`, `gmail.readonly`): 90-day
    resumable backfill, history sync, one page per mail thread and per
    calendar event or recurring series.
  - Microsoft Outlook mail and calendar for personal accounts and work
    tenants, with admin-consent handling and a calendar picker.
  - Microsoft Teams chats (one page per chat and day) and meeting transcripts
    with speakers, linked to the Outlook calendar page. Separate *Add Teams*
    step with incremental consent.
  - Slack: picked channels as channel days, through your own Slack app or a
    pasted bot token; private channels opt-in, direct messages never read.
  - Fireflies transcripts (API key).
  - Each connector writes to a source of the matching kind (`mailbox`,
    `calendar`, `chat`, `meeting`); a sync engine with cursors, a mass-delete guard,
    versioned soft delete of upstream deletions and retention windows.
  - Meeting join links, IDs, passcodes and dial-in PINs are stripped before
    storage; `memrain connectors redact-meetings` cleans pages stored earlier.
  - Guides in `docs/connectors/` (GOOGLE, GMAIL, MICROSOFT, SLACK, ENABLE, KEY).
- **Ask** — the admin panel's own chat: answers from your brain with numbered
  sources, a live trace of the search, the model and the cost of each answer;
  save an answer as a page. `MEMRAIN_CHAT=1` turns it on; per-answer cap
  ($0.02 default), per-owner day cap ($0.50) and the brain day cap; history
  kept 90 days (`memrain erase chat`, `memrain export --owner`).
- **Open loops** without a model: replies owed and awaited, promises and
  unanswered invitations from mail, chats and calendars (`memrain waiting`,
  MCP `loops_list`, `loops_sweep` daemon).
- **Autonomy under caps**: a daemon scheduler with kill switches
  (`memrain daemons enable|disable`), a spend wallet that holds every paid call
  at its maximum cost first and pauses a path that overruns, and owner
  notifications (admin, doctor, optional signed webhook).
- **Trust**: every page, fact and document records who wrote it (`owner`,
  `member`, `agent`, `external`); `min_trust` on search, query and context
  pack; a deterministic write gate that flags, quarantines or rejects outside
  text that reads as instructions to an AI.
- **Members, groups and grant profiles** with narrowed tool surfaces
  (`docs/TEAM-SETUP.md`); `memrain member remove --erase-personal-source`
  exports and then erases a departing member's own source;
  `MEMRAIN_REQUIRE_MEMBER=1` admits only clients bound to a member, and
  `MEMRAIN_PUBLIC_AUTH=oauth` runs the public ingress without a static bearer.
- **Connection pooler support**: PgBouncer in transaction mode
  (`MEMRAIN_PG_POOLER`; DDL and migrations only over the direct URL,
  `MEMRAIN_POSTGRES_DIRECT_URL`).
- **Search feedback** weights and password-protected **share links** for
  answers, both off by default.
- **Admin Office page**: a live 3D view of which apps and workers are busy,
  showing only the kind of work.
- **22 new agent skills** (ingestion, research, writing, self-host, skill
  platform); the Claude Code and Codex plugin ships 11, generated from
  `deploy/skills`.
- Eval bench, `lme-r`, `eval promote` and search shadow mode; `--json` on the
  main commands; generated `docs/ERRORS.md` and `docs/TOOLS.md`.
- Extension hooks (`src/core/extension.ts`) for a build that wraps the
  server; with none registered they do nothing.

### Changed
- Outside text (connector, GitHub, webhook pages) is left out of paid
  background phases (facts backfill, on-write extraction, contextual LLM, deep
  synthesis). Existing `github` sources are outside sources to the write gate;
  `MEMRAIN_WRITE_GATE_EXTERNAL=off` keeps the old behaviour.
- Paid daemons do not run without `MEMRAIN_DAILY_BUDGET_USD`.
- Facts extraction allows 4,000 output tokens per call.
- The Postgres test suite runs in chunks; audit gates run inside git
  worktrees.

### Fixed
- Concept pages name their concept; placeholder tags no longer get a hub.
- Purge also removes a page's observations and citations.
- A connector item that shrinks deletes the part pages it no longer has.
- Refresh tokens are redacted from synced text, not only access tokens.
- A malformed chat thread id is a 404; a chat run that throws is stored as an
  error turn.

## [0.17.0] — 2026-11-14

### Added
- Try Memrain on a laptop without AWS: `make local-up` builds and starts a
  local server on PGLite, bound to `127.0.0.1`, with a named volume and a
  printed MCP URL and token command. It runs in the new keyword-only mode
  (`MEMRAIN_KEYWORD_ONLY=1`): no embedding or model call is attempted, stored
  vectors are kept, and `/health` reports the reduced capability.
  `make local-smoke` proves a write, search and read with a minted token.
- Claude Code and Codex plugins under `plugins/memrain`: one install connects
  the client to your Memrain URL and adds the curated skills. No credential is
  stored in the repository.
- LongMemEval harness (`memrain eval longmemeval`) with an LLM judge: pinned,
  checksum-verified dataset; an isolated brain per question; retrieval through
  the normal search path; a durable reserve-invoke-settle spend ledger with a
  required `--max-usd` that fails closed, one attempt per paid call, a dry run
  with zero paid calls, safe resume and an operator `--settle`. Results are
  labelled as judged by Bedrock Claude and report interrupted and truncated
  answers next to the score.
- Code retrieval evaluation (`memrain eval code`) and
  `memrain search invisible`, which lists pages vector search cannot return
  and why. Doctor reports contextual-retrieval coverage when that layer is on.
- Facts that contradict each other carry `contested_with` in `entity_recall`
  and `context_pack`, from one bounded query.
- Optional core memory in `context_pack`: up to 2,000 characters from pages
  you name (`MEMRAIN_CONTEXT_CORE_SLUGS`, `MEMRAIN_CONTEXT_CORE_MAX_CHARS`),
  visible only to callers who can read them.
- Single-value link types (`works_at`, `located_at`): a later dated link
  closes the previous one; an overlapping or same-day different target is
  refused with `link_interval_conflict`. Doctor reports legacy overlaps.
- Four read-only skills are offered as MCP prompts, and a new
  conversation-archive skill.
- Error envelopes carry an error class and `retryable`; unexpected internal
  errors return an incident id that matches the server log. The CLI exits 2
  for usage errors and 75 for retryable failures.

### Changed
- A purge retires every live fact written on the purged page, with a receipt
  (migrations 149, 150) that lists the fact ids so the retirement can be
  undone. A purge never overwrites a fact forgotten while it waited. Purge also
  removes the volunteer events that name the page.
- Queued captures and transcript pushes record which credential queued them
  and check it again before writing: a revoked credential, a deleted client or
  a narrowed grant stops the write, while the raw capture is kept. Jobs are
  keyed by source and credential, so two people on one shared client no
  longer share a job. Jobs queued before this release are refused once and
  must be resent.
- Chronicle extraction jobs are keyed to the text the model reads, so an
  append past the judged window no longer pays for the same extraction again.

### Fixed
- A key printed right after a terminal colour code is now redacted (secret
  scanner version 5; stored text is rescanned by the next audit).
- A take added after a page lost its takes section no longer overwrites stored
  take #1.

## [0.16.1] — 2026-11-12

### Fixed
- Scheduled deep-synth honours a pinned reasoning model. With
  `MEMRAIN_DEEP_MODEL` unset, the deep tier now resolves through
  `MEMRAIN_FACTS_MODEL` as documented, instead of the built-in Sonnet default;
  an install pinned to an older model because its account lacks the default
  no longer has deep-synth call a model it cannot use. `memrain models` shows
  the deep tier's source as `MEMRAIN_FACTS_MODEL`.
- Where `MEMRAIN_DEEP_MODEL` is set (a code-only key: the compose file does not
  pass it into the container, so this applies to CLI runs outside it),
  deep-synth now invokes that model. It budgeted for the deep model but called
  the facts model, so the reserved and the actual cost could differ.

## [0.16.0] — 2026-11-09

### Added
- Optional reasons on page put, edit, delete and revert, retained with each
  new version under the existing secret policy. No-op writes keep history
  unchanged; public and remote quarantined history omit reasons.
- Canonical take add, update and resolution tools with required page versions,
  scoped holder checks and read-only previews. Page edits and targeted ledger
  projection commit together; optional plan hashes pin reviewed operations.
- An opt-in event-loop watchdog with a validated minimum 15-second stall
  threshold, process termination and graceful-shutdown cleanup. It is off by
  default and requires startup environment configuration.
- Opt-in skill prompts over MCP, filtered by the caller's tool access and
  unavailable to public callers. Prompt retrieval returns literal text and
  runs no tools or models.
- Bounded recent context through `context_delta`, plus operator-only
  `quarantine_list` and `extraction_review` metadata helpers. These reads do
  not modify content, queue work or invoke models; truncation is explicit.
- Explicit validity dates for manual links and optional temporal filters on
  graph reads. Typed numeric contradiction reads compare exact decimal values
  within matching units, periods and overlapping validity intervals.
- Per-call source narrowing, proven generated-content markers, operator
  retrieval timings and pending-embedding counts, and request-local metered
  cost metadata that keeps unknown costs explicit.
- Preview-first atom-page retirement and narrowly selected database erasure
  with exact plan hashes and conservative dependency checks. Neither runs on
  deployment. Erasure does not remove WAL, backups, external files or copies.

### Fixed
- Canonical take grades bind to the exact claim text. A revised claim can be
  graded again without inheriting a previous verdict or deleting grade history.
  Legacy canonical grades with no claim binding remain stored and do not count
  toward current scorecards or calibration.
- Mixed-script link formation preserves non-Latin letters without renaming
  stored slugs. Fact-fence reconciliation keeps exact superseded rows retired
  and reports their row numbers without changing the page text.
- Atom completion requires a complete validated response and publication;
  stale automatic pages retire only with proven source and page ownership.
  Authored pages, ambiguous legacy content and historical versions remain.
- Tool-result JSON omits formatting whitespace while preserving values and
  numeric precision. Tool descriptions fit the existing context budget while
  retaining parameter schemas and access constraints.

## [0.15.0] — 2026-11-09

### Added
- Preview-first, bounded stale rechunking with exact plan hashes, per-run
  embedding cost limits, input rechecks and partial-completion receipts.
  Markdown chunking prefers line boundaries; existing version-2 documents
  are not automatically re-embedded solely for the new version.
- Pinned mirror ownership repair for proven canonical content. Uncertain,
  stale and foreign-owned mirrors are held without changing their content.
- Encoded credential detection and aggregate-only auditing of stored job
  payloads. Job payloads remain unchanged, including during audit apply.

### Fixed
- Admin history loads the selected historical body on demand. Jobs Watch
  pauses polling in hidden tabs, aborts on unmount and recovers from errors
  while preserving its last successful data.
- Imported pages retain proven managed fences through metadata updates.
  Ambiguous legacy fences hold the import; repeated adjacent headings and
  CRLF fence content are preserved correctly.
- Blank extraction windows no longer consume model calls. Invalid event
  proposals report safe field diagnostics, and empty agent answers have a
  distinct durable terminal outcome.
- Import and transcript-origin repair require the exact preview hash before
  applying. Repair previews open the existing schema without migration or
  seed writes; imports remain create-only. Page writes and their required
  secret audit commit together, keeping partial-import receipts accurate.
- Migration 146 pins six SQL function search paths without changing their
  bodies, owners or grants. Early CE years, parallel PostgreSQL fixtures,
  exit-code restoration checks and retained lint findings are corrected.


## [0.14.0] — 2026-11-09

### Added
- Bounded page body windows, historical version reads, cursor-based page lists,
  literal text search, page-type and slug-prefix retrieval filters, and
  version-guarded page rename. Successful operator/admin page writes include
  a link to the page in the admin panel.
- Query results can include scoped ledger facts. Entity fact reads support a
  semantic focus, collapse visible copies, and explain visible withdrawals.
  Context packs identify stored fact provenance; external evidence is framed
  at retrieval boundaries.
- Entity identity inspection, conservative person-name variants, alias
  suggestions, and module-level code symbols. Graph, backlink and link reads
  report truncation; recursive code walks retain definition identity.
- Read-only model, engine, page-index, storage, maintenance and backup
  diagnostics. `auth who-can-read` checks current issued access credentials
  through the real page-read path without exposing content or touching reads.
- Preview-first, create-only markdown import into a registered source. It
  refuses existing and deleted slugs, invokes no fact extraction, and defers
  search indexing to reconciliation. Full database restore remains separate.
- Typed runtime configuration validation, shared relative/ISO date parsing,
  structured error-code checks, and eval runs through operator MCP search or
  query. Five client skills cover safe import, correction, deletion, sharing
  review and connection setup; client guides document brain-first hooks.

### Fixed
- Page writes guard accidental large shrink when write preconditions are
  enabled, and reject malformed new slugs.
  Create-only version checks also protect legacy pages without version rows.
  Batch failures become tool errors; timeline writes return their stored event.
  Read limits, result-size checks and public-content canaries cover the expanded
  MCP surface without widening tenant grants.
- Held or deleted fact origins are excluded from normal recall and synthesis.
  Supersession does not extend validity; deduplication preserves divergent
  numbers, dates, currencies and negations. Extraction rechecks page freshness,
  uses append tails and local entity hints, and excludes synthesized inputs.
- Interrupted extraction is audited; bounded recovery runs at most once daily
  when extraction is enabled. Unreadable model outputs back off. Incomplete
  synthesis is refused, and draft quote verification remains visible.
- Confirmed SDK-origin transcript claims remain separate from user claims.
  Obsolete automatic chronicle events retire without deleting history or
  manual events. Relative links stay source-scoped and ignore HTML comments.
- Worker shutdown releases late claims, cleanup deadlines remain active, and
  remediation reports lock contention and failed phases. Deterministic ingest
  refusals stop retrying; failed advisor collectors and runtime overlays are
  visible instead of appearing healthy.
- Skill file reads are size-bounded and cannot escape the skill root.
  Markdown export quotes multiline titles for import round trips.
- Fact provenance labels prioritize the authenticated client or public
  principal over caller-supplied writer labels.
- Markdown fence detection stays linear on delimiter runs followed by Unicode
  line separators. Transitive lint dependencies use patched versions.

### Changed
- Runtime images use Bun 1.4.4 and container logs rotate with bounded retention.
- PAT/OAuth-written evidence, including operator client writes, receives an
  escaped external-content frame in retrieval results. Stored content and
  `page_get` remain unchanged. Version listings omit bodies by default;
  request a version through `page_get` for its content.
- With `MEMRAIN_FACTS_EXTRACTION=1`, daily recovery can make paid model calls
  unless `MEMRAIN_FACTS_BACKFILL=0`. It is capped by default at $1 and 50 pages
  per run. Observe actual spend after deployment; extraction being enabled
  now also enables scheduled recovery by default.
- No new database migration. Existing transcript attribution repair, code
  rechunking and bulk imports require a separate reviewed operator apply;
  deployment does not run them. Markdown import restores page content only,
  not grants, facts or version history. Model-quality and spend improvements
  still require observation on the deployed workload.

## [0.13.0] — 2026-11-08

### Added
- Search hits carry their owning source and content date, with an explicit
  updated-date fallback. Capped page snippets include source-qualified
  `page_get` arguments that stay within the caller's read grant.
- Partial synthesis and context results report `gather_degraded` stage codes.
  Transient database failures return retryable `db_timeout` or `db_busy`
  errors instead of successful empty lists.

### Fixed
- Synthesis and chronicle mirrors preserve pages edited or deleted by another
  writer. Thin-page enrichment skips a page changed after it was read.
  Legacy chronicle pages without a writer stamp are held for inspection.
- Unchanged facts retain their IDs, timestamps and derived metadata when
  surrounding prose changes. Reconciliation rechecks the page under its write
  lock. Quoted fence markers and markers inside fenced code blocks do not
  become structural delimiters.
- Re-putting an unchanged take keeps its recorded resolution. Forgetting a
  superseded or consolidated claim still records a withdrawal and removes
  live duplicates. Entity merges retain fence and ontology collisions as
  supersession tombstones.
- Concepts skip deleted pages and unchanged member groups. Migration 145 adds
  the member hash; migration 144 makes a removed supersession target clear
  its reference rather than block fact replacement.
- Page rename moves raw payloads and retains the newest payload on a legacy
  destination collision. Vanished-row writes report conflicts, and page
  purge and migration application retry transaction deadlocks.
- Identifier questions retrieve numbered items even when the surrounding
  question words are absent. Lexical retrieval overlaps query embedding;
  failed search arms preserve surviving results and report degradation.
  Identifier probing is bounded to 8,192 query characters, 16 identifiers
  and 256 characters per identifier; excess input skips the probe and reports
  incomplete keyword candidates.
- Cancelled searches stop before downstream work, and eval capture no longer
  delays search responses. Entity pointers prefer canonical entity pages for
  the same candidate and source; capped structural reads have stable ordering.
- Page lists, version histories and entity recall apply the same quarantine
  content withholding as page_get, with one batched source-scoped lookup.

## [0.12.0] — 2026-11-07

### Action needed
- **Change the transcript hook command.** The documented SessionEnd hook ran
  `memrain` in the session's directory, where Bun reads that directory's
  `bunfig.toml` preload and `.env`; a session that ended inside a cloned repo
  ran its code with your push token in reach. Use
  `cd / && exec /absolute/path/to/bun /absolute/path/to/deploy/memrain/src/cli.ts transcripts push --hook-stdin …`
  as shown in docs/TRANSCRIPTS.md.

### Security
- **The secret scanner catches keys it used to miss** (scan version 3). A
  key right after a JSON or percent escape (`\n`, `\t`, `\u0022`, `%22`),
  glued on with `_`, or inside escaped JSON such as
  `{\"password\":\"…\"}`, and a Bearer header after an escaped separator,
  are now redacted at write time. New rules cover OpenRouter, Groq, xAI,
  Perplexity and Replicate keys, and escaped starts of AWS secret, Twilio,
  SendGrid and Slack webhook values. A fixed-length key found once is also
  redacted where it is repeated without its prefix boundary. Hashes, UUIDs,
  base64 blobs, Windows paths and snake_case names are left alone. Stored
  content is not rewritten by this release; run `memrain secrets audit` to see
  what the new rules would change.
- **Imported text cannot forge brain structure.** Fence markers, `[Source:`
  citations and dated timeline rows inside GitHub issues, pull requests,
  comments and transcript turns are escaped before the page is written, so
  they no longer become facts, takes or timeline events, and no longer hide
  transcript text from search. Ordinary text, including bare mentions of
  `memrain:`, is unchanged.
- `/ingest` refuses a body with U+0000 or a lone surrogate with 400, and job
  payloads are stored as well-formed jsonb.

### Fixed
- Re-importing a GitHub item or a transcript keeps the fences the brain added
  to that page. Pages written before this release are rebuilt as before, and
  the server logs how many fences it did not carry.
- Claude Code imports skip turns the harness delivered (task notifications,
  other agents' messages, auto-continuations) and keep everything a person
  wrote, including messages sent through a channel. A log whose only user
  records are such turns is refused as missing user turns.
- AskUserQuestion answers are imported as user turns.
- A session log with an id and no turn is reported as an empty session
  (`reason: "empty_session"`, push exits 0) instead of format drift; a log with
  unreadable or malformed lines is still format drift.

### Added
- `doctor` check `outside-content-fences`: pages written before this release
  that still carry fence markers from imported text, for a one-time review.
- An untrusted-content convention in the skill pack: every skill that fetches
  or ingests outside text treats it as data and logs suspicious instructions
  through `log_friction`.

## [0.11.0] — 2026-11-07

### Fixed
- **No phantom rows after a failed query.** When a query that had already
  streamed some rows failed (a statement timeout, a division by zero), the
  next query on the same pooled Postgres connection got empty rows in front
  of its real ones. The bundled driver patch now resets its row counter when
  the server reports the end of the failed query, and keeps the connection's
  request queue aligned when a query fails before it is sent.
- **Long timeline events and facts can be stored.** The duplicate check
  indexed the raw text, so an event or fact over about 2,700 bytes (fewer
  characters in Cyrillic) failed with a B-tree size error. Migration 143
  moves both unique indexes to an md5 of the text; no row is rewritten.
  This migration is forward-only once a longer row has been written: the
  down migration refuses rather than drop data.
- **Impossible dates are refused.** A timeline line or `effective_date` such
  as 2024-02-30 no longer rolls over into March.
- **A page rewritten without its `## Facts` section keeps its facts.** Before,
  every fact the section had produced was deleted. `page_put` and `page_edit`
  now report `facts_fence_absent` with the number of facts kept; remove a
  fact by striking its row or with `forget_fact`.
- **Links to non-Latin names keep the name.** A link to `people/<Cyrillic
  name>` was stored as `people`, so the link and the facts drawn from it
  landed on the wrong page. Each `/` segment is now folded on its own when
  one of them is non-Latin only; Latin and mixed names are unchanged.
  Links and body-derived timeline rows are rebuilt from the page text on the
  page's next write, so an old collapsed link (or an impossible date) is
  replaced then; nothing is rewritten in bulk. `doctor` lists the links and
  fact keys that collapsed before this release.
- **Purged pages leave nothing behind.** The hard purge now removes the
  page's `raw_data` and `tags` rows and the redirects that pointed at it, so
  a new page on the same slug no longer inherits them. `put_raw_data` needs
  a live page, and a redirect resolves only to a live page.

### Changed
- **Deleted pages stay restorable for 30 days.** Pages are purged 720 hours
  after deletion instead of 72; indexed documents keep 72 hours.
  `purge_deleted_pages` reports the cutoff it used as `ttl_hours` and still
  accepts `older_than_hours` for an earlier purge.
- **`reindex --reconcile-deletes` refuses a mass delete.** A missing vault
  root, or more than 50 (or more than a quarter) of the live documents
  missing under it, is refused with the count and sample paths; `--allow-mass-delete` overrides
  the second case.

### Added
- Three read-only `doctor` checks: `fence-rows-without-markers` (pages whose
  fence facts outlived their fence), `namespace-only-targets` (links that
  collapsed onto a bare namespace before this release) and
  `dangling-slug-redirects` (redirects whose target page is gone).

### Tests
- The test preload removes ambient AWS credentials, so no test can reach
  Bedrock with the developer's profile. `make test-pg` fails when any test
  is skipped. Linearity tests measure CPU time. `make test` checks that tests
  restore `process.exitCode`. An upgrade test seeds data on the previous
  release and reads it back after every migration.

## [0.10.1] — 2026-10-18

### Added
- **A CycloneDX SBOM with every GitHub release.** Publishing a release runs
  `.github/workflows/sbom.yml`, which attaches
  `memrain-<tag>-server.cdx.json` and `memrain-<tag>-admin.cdx.json` plus a
  `.sha256` file for each. They list the production Bun dependencies of the
  server and of the admin panel, from a frozen `--production` install of each
  lockfile, catalogued by a checksum-pinned Syft. The job that installs
  packages runs with a read-only token and lifecycle scripts off; only the
  job that uploads holds `contents: write`, and it checks out and installs
  nothing. Rerun it for an existing tag through `workflow_dispatch`. Scope
  and verification are in SECURITY.md.

## [0.10.0] — 2026-10-18

### Changed
- **`mcp_request_log` is pruned.** The cycle's purge phase deletes rows older
  than `MEMRAIN_REQUEST_LOG_RETENTION_DAYS` (default 180; `0` keeps every
  row; 1 to 6 are raised to 7, anything above 36500 is lowered to it). It
  deletes in batches of 5000, checks the cycle lock between batches and stops
  at 500,000 rows per cycle. The phase
  result reports `purged_request_log` and `request_log_capped`, and a failed
  run goes into `errors`, which marks the phase `warn`. See
  [UPGRADING.md](UPGRADING.md) before upgrading if you need the old rows.
- The Request Log page and the Overview charts say which calls are always
  logged (OAuth and personal access tokens) and how long rows are kept. The
  `/admin/api/requests` and `/admin/api/timeseries` responses carry
  `retention_days` (`null` when retention is off).

### Fixed
- Docs and panel copy no longer call the request log opt-in or OAuth-only:
  calls with an OAuth or personal access token and admin-panel tool calls are
  logged whatever `MEMRAIN_REQUEST_LOG_DB` says.

## [0.9.0] — 2026-10-18

### Security
- A passkey POST with no `Origin` and no `Sec-Fetch-Site` header is refused
  unless it is `POST /admin/api/setup-links` with the valid bootstrap token. A
  wrong token there now gets 403 instead of 401, and a junk `Authorization`
  header on any other passkey route is no longer checked at all, so it cannot
  use up the bootstrap login throttle.
- Every 401 from passkey sign-in or step-up verification takes at least
  250 ms, whether the credential id is known or not, and a slowed client gets
  the same 429 for an unknown credential as for a known one.
- A session in the 24-hour enrolment cooldown can no longer rename passkeys.
- Passkey sign-in refuses an assertion that leaves out the owner's user
  handle (audit reason `missing_user_handle`); a non-string handle is refused
  as a mismatch. Step-up, which names the credentials, still accepts a
  missing handle.
- Sign-out-everywhere also voids magic links that were minted but not yet
  redeemed and releases reserved recovery codes. It waits for in-flight
  passkey operations (sign-in, enrolment, step-up, revoke, rename, recovery
  codes, setup links, notice acknowledgement) and none starts until it is
  done, so nothing they create outlives it. A sign-in or enrolment whose
  challenge was issued before the sign-out is refused.
- Behind a trusted proxy (`MEMRAIN_HTTP_TRUST_PROXY=1`), the same-origin check
  for a host that `MEMRAIN_PUBLIC_URL` does not name takes the scheme from
  `X-Forwarded-Proto`, so an `http://` page of that host is refused.
- A setup link or recovery code can be reserved at most five times
  (migration 142). A retry by the same browser inside its 15-minute lease is
  not counted and does not extend the lease. The reservation that reaches the
  cap writes one notice for the Security page in the same transaction; later
  attempts are refused and logged without a notice.

### Changed
- A red `Postgres tests` CI job now fails the workflow; it was advisory.

## [0.8.1] — 2026-10-18

### Changed
- README pictures and diagrams use the new Night, Slate and Mist palette: a new
  hero and feature illustrations, and recoloured how-it-works, architecture and
  demo diagrams.

## [0.8.0] — 2026-10-18

### Added
- A logo: the memory knot, a lowercase m whose middle is tied into a loop, in
  Night, Slate and Mist. The README header, the GitHub social preview and the
  admin panel (sidebar mark and browser-tab icon) use it; the files are in
  `docs/assets/logo/`.
- `docs/FOR-COMPANIES.md`: who Memrain fits inside a company, what a team gets,
  the honest limits, a one-week evaluation plan and a security summary.

### Changed
- Docs now say what is true: search results point to their source and your
  agent writes the answer; Memrain has no vendor analytics or third-party
  telemetry, while its own search telemetry, request and spend logs stay in your
  account; tenant isolation is enforced in the application (migration 049
  enables Postgres RLS only for a BYPASSRLS role and adds no policies); Terraform state holds the generated initial
  secrets, so keep the state bucket encrypted and restricted; the MCP server
  registers 96 tools.
- The Memrain name and logo are not covered by the MIT licence.

## [0.7.0] — 2026-10-16

### Added
- Passkey sign-in for the admin panel. The operator gives the panel owner a
  one-time setup link (`memrain admin setup-link`, or `POST
  /admin/api/setup-links` with the bootstrap token); the owner registers a
  passkey and gets ten single-use recovery codes. A Security page lists,
  renames and revokes passkeys, adds another, replaces recovery codes and
  shows sign-in events. The bootstrap token and magic links keep working as
  the operator's way in. Needs `MEMRAIN_PUBLIC_URL` set to the panel's
  `https://` address.
- A passkey created from a recovery code, or from a setup link while another
  passkey exists, starts in a 24-hour cooldown that blocks creating lasting
  access and removing the owner; the owner's first passkey from a setup link
  has none.

### Changed
- Admin POSTs from a browser must come from the configured public origin,
  scheme included, when `MEMRAIN_PUBLIC_URL` names the request's host.
- `/admin` responses carry a `Permissions-Policy` that allows WebAuthn only on
  the panel's own origin.

## [0.6.0] — 2026-10-16

### Added
- The admin Overview shows charts with 7, 30 or 90 days of history: agent
  calls and errors, searches, spend against the daily cap, corpus growth
  (pages, edits, facts), top tools and top agents, with a "what changed"
  comparison against the previous period.
- `GET /admin/api/timeseries`, `GET /admin/api/graph/hubs` and
  `GET /admin/api/onboarding` feed the charts, the Graph home view and the
  setup checklist. All three are admin-only aggregates and make no model calls.
- Every admin page opens with a short explanation, every metric has a `?`
  help button, and a Glossary page explains pages, facts, entities, chunks,
  links and the other terms the panel uses.
- A Setup guide and a first-run checklist walk a new admin through connecting
  an AI agent (the instance's MCP URL plus Claude Desktop, Claude Code and
  ChatGPT instructions), writing a first page and running a first search; each
  step is ticked from real activity.
- The Graph page opens on the most connected pages instead of an empty slug
  box, and explains what a link is.

### Changed
- Traffic, error-rate and per-credential usage counts leave out `tools/list`
  handshakes and webhook deliveries, so they agree with the new charts.

## [0.5.0] — 2026-10-15

### Added
- The admin panel opens on an Overview cockpit: brain health, request
  traffic and error rate, today's spend against caps, the job queue, corpus
  counts (documents, pages, chunks, facts, entities, links) and the live feed.
- A brain explorer inside the admin panel: Search, Pages with a page view
  (rendered body, tags, versions, backlinks, outgoing links, neighbor graph),
  Entities and facts, a Graph view, a Timeline and a Spend page, plus a ⌘K
  palette that jumps to any page.
- `POST /admin/api/tool` serves the explorer. It accepts an allowlist of 18
  read tools plus `add_tag` / `remove_tag`, rebuilds each call's arguments
  from a per-tool key list with clamped limits, and runs search with every
  paid stage off (no rerank, expansion or LLM intent; one query embedding).
  Embedding calls share a rate limit, every call is written to the request
  log as `admin-panel`, and panel rows stay out of the traffic and error-rate
  indicators.

### Security
- `/admin` responses carry a strict Content-Security-Policy,
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and
  `Referrer-Policy: no-referrer`. The admin page no longer loads web fonts
  from a third party.
- Page bodies render through an escape-only markdown renderer; links keep
  only `http`, `https` and `mailto` targets.

## [0.4.0] — 2026-10-15

### Changed
- The built-in model defaults move to the 5.5 generation: the utility tier
  runs on Claude Haiku 5.5 (`eu.anthropic.claude-haiku-5-5`) and the reasoning
  tier on Claude Sonnet 5.5 (`eu.anthropic.claude-sonnet-5-5`). Installs that
  set `MEMRAIN_UTILITY_MODEL` / `MEMRAIN_FACTS_MODEL` keep what they set. A
  fresh install needs model access to both 5.5 models in its Bedrock account;
  the IAM policy already allows them.

## [0.3.2] — 2026-10-15

### Fixed
- `memrain skillify` and `friction propose-fix` ask the utility-tier model
  (`MEMRAIN_UTILITY_MODEL`) instead of a pinned Claude Haiku 4.5. An explicit
  `SKILLIFY_MODEL_ID` still wins.

## [0.3.1] — 2026-10-12

### Fixed
- A recursive `this.save()` / `self.save()` inside `save` no longer becomes a
  call edge that `code_flow` and `code_blast` resolve to another class's
  `save`. Run `memrain reindex --source code --all` to drop existing ones.
- A subagent job refused by the brain or cycle daily cap is deferred to the
  next UTC day and resumed from its ledger, instead of finishing as
  `budget_exhausted`.
- docs: `MEMRAIN_SECRET_SCAN_ALLOW` takes 16-hex fingerprints, as the
  redaction marker prints them.

## [0.3.0] — 2026-10-11

### Added
- Six ranking changes ship behind `MEMRAIN_RANK_*` flags, all off by default:
  `METADATA_GATE` (metadata boosts only when a lexical arm voted),
  `ENTITY_TRUTH_SOFT`, `KEYWORD_OR_RETRY` (OR keyword pass when the vector arm
  is empty), `PAGE_FUSION` (fusion per page instead of per chunk),
  `KEYWORD_CONFIDENCE` and `EXACT_LOOKUP`. With every flag off results and
  cache keys are unchanged. Operators also get `meta.confidence`
  (strong, moderate, weak, or unknown on a cache hit).
- `memrain eval` A/B runs flip env per query, interleave the two sides,
  record latency and report per-metric deltas with cluster sign-flip
  p-values and Holm correction. Qrels gain dev/sealed splits, clusters and
  `expected_top1`; a sealed run needs a preregistration and runs once.
  `memrain eval qrels build` writes private qrels from stored eval queries.
  docs/eval/PREREG-TEMPLATE.md describes a ranking decision.
- Links to pages that do not exist yet are remembered and reconnected when
  the page is created, restored or renamed; `wanted_pages` lists them.
- A capped `links-stale` cycle phase re-extracts pages when the link extractor
  version or the link switches change (`MEMRAIN_LINKS_STALE_MAX_PER_CYCLE`,
  default 200, `0` off).
- `context_pack` entity cards list up to 8 newer mentions
  (`MEMRAIN_CONTEXT_NEWER_MENTIONS=0` turns this off).
- `code_def`, `code_callers`, `code_refs`, `code_callees`, `code_blast` and
  `code_flow` take `lang`; mentions carry language, kind and line range;
  `code_callees` accepts a symbol name. A `code-graph` doctor check reports
  code documents without definitions and stale unresolved edges.
- `MEMRAIN_SEARCH_SNIPPET_CHARS` caps each `search`/`query` hit to that many
  characters with a pointer to `page_get` (default `0`, unchanged).

### Fixed
- `code_blast` and `code_flow` returned nothing for class methods because
  call edges store the callee as written; walks now match bare or qualified
  names, stay in one language, read only live visible documents and suggest
  names on a miss. Go `pkg.Fn()` calls and `this.repo.save()` delegations
  become edges, and `map.get` is no longer an HTTP sink. Edges are written in
  the document's transaction.
- Graph reads (`graph_neighbors`, `graph_query`, `traverse_graph`,
  `get_links`, relational recall) no longer return deleted, archived or
  quarantined pages. Verb inference no longer types former roles or board
  seats as employment.
- `memrain eval gate` fails on query errors and on latency above
  `--max-latency-x` (default 2.0); A/B receipts no longer count as the
  nightly probe snapshot.
- Jobs pass their abort signal to agent model calls. Daily-cap refusals that
  clear at midnight defer the job instead of spending retries; permanent ones
  fail it. Background mirrors are charged to the client that wrote the page,
  under its cap.
- `secrets audit` scans slugs and fails when a rewritten page's search mirror
  could not be refreshed.
- Chunks that Bedrock rejects for their content stop blocking the embed-gaps
  phase after three attempts (migration 140); infrastructure errors no longer
  count against a chunk.
- JSON-RPC batches and `add_fact` items count against both rate limiters.
- Quarantined content no longer feeds atoms, facts backfill, on-write fact
  extraction, reflections, thin-page enrichment or drift.
- With `MEMRAIN_OWNER_ENTITY` set, a user claim that opens with a known
  person or company is filed on that entity.

### Migrations
- 135 `eval_snapshots.kind`, 136 `wanted_links`, 137 index on
  `code_edges_symbol.from_symbol_qualified`, 138 index on
  `reverse(documents.source_path)`, 140 `chunks.embed_failures`.

## [0.2.0] — 2026-10-10

### Added
- `page_edit` changes part of a page: exact old/new text replacements at a
  given version, all or nothing, with facts and takes fences protected and a
  diff in the answer (redacted like any retrieval for non-operator callers);
  it refuses a caller without its own write source. `MEMRAIN_REQUIRE_WRITE_PRECONDITION` (`off`, `warn`,
  `refuse`) controls a `page_put` that would overwrite a page without
  `expected_version`.
- `add_fact` takes up to 20 facts in one call and can `replace` an older fact,
  retiring it as superseded. `forget_fact` lists live facts that look like
  the one withdrawn (ids and scores only).
- Session logs can be pushed from the laptop: `POST /ingest` accepts a
  transcript content type and `memrain transcripts push` sends one log
  (docs/TRANSCRIPTS.md shows the SessionEnd hook). Pushes run under the
  pushing client's spend cap, one at a time per client, up to 8 MiB.
- Facts record who said them (`attributed_to`: user, assistant or other).
  With `MEMRAIN_OWNER_ENTITY` set, the operator's own claims from operator
  transcripts land on that entity instead of being dropped, and relative dates
  resolve against the date the conversation happened.
- `think` states the current date and each page's date, takes a
  `reference_date`, and checks every quoted span against its evidence; a quote
  it cannot find loses its quotation marks and is marked `[unverified]`.
- Brain-wide daily spend caps: `MEMRAIN_DAILY_BUDGET_USD` over every paid call
  and `MEMRAIN_CYCLE_MAX_USD_PER_DAY` over cycle phases. Both are off by
  default. `memrain spend` breaks spend down by phase and job.
- `memrain secrets audit` rescans stored data with the current scanner and
  reports where credentials sit, never their values; `--apply --yes`
  rewrites them. SECURITY.md has a runbook. Source files are scanned before
  the code indexer reads them.
- The secret scanner recognises Google, Hugging Face, npm, SendGrid, Twilio,
  Supabase, DigitalOcean and Stripe webhook keys, credentials in URLs, Basic
  auth and high-entropy values assigned to secret-looking keys, and scrubs a
  caught value where it repeats bare in the same write.
- The connect instructions name only tools the caller can call and point at
  the skill catalog; `list_skills` and `get_skill` return each skill's
  triggers and the tools it can use for this caller, and `whoami` reports the
  caller's limits.
- A Bedrock outage, throttle or spend refusal no longer fails a page write:
  chunks are stored without vectors, stay keyword-searchable, and a new
  `embed-gaps` cycle phase fills them later. Jobs defer through an outage
  instead of burning retries.
- Retrieval tools scan what they return to non-operator callers and replace
  any credential with a redaction marker (`MEMRAIN_OUTPUT_REDACTION`, on by
  default). A quarantined page comes back without its body to a tenant.
  `purge_deleted_pages` takes a slug list and a dry-run plan hash.
- `memrain jobs stats --by-kind`, `memrain transcripts status`, and doctor
  checks for embedding backlog and secret exposure.

### Changed
- Narrowing an OAuth client's scopes narrows its live tokens at once, and
  widening it later does not give old tokens their scopes back. PAT and client
  grant changes are recorded with a revision and an audit row. The unused
  `sources_admin` and `users_admin` scope names are retired.
- Quarantined documents no longer feed takes, think or the contradiction
  probe, and a cleared document stays cleared while its content is unchanged.
- Takes and atoms back off documents whose model call keeps failing, the
  contextual tier sends a window around each chunk, and synthesis phases run
  at most once per UTC day.
- Tags are scanned for credentials before they are stored.
- Allowlist entries in `MEMRAIN_SECRET_SCAN_ALLOW` must now be 16-64 hex;
  12-hex entries are ignored with a warning (see UPGRADING.md).
- Migrations 122-132 and 134 run on start.

### Fixed
- A deploy no longer leaves a job running unbounded: running jobs renew their
  lease, receive an abort signal on shutdown, timeout or a lost claim (the
  built-in handlers stop at their next step), and malformed payloads fail once
  instead of retrying.
- The contradiction probe dates each claim, skips forgotten facts and retired
  takes, and counts judge errors instead of reading them as "no conflict".
- Chronicle extraction drops events dated only to a year or month, events
  dated after their page, and impossible calendar dates.

## [0.1.9] — 2026-10-09

### Fixed
- Retrieval scores are measured per page. Several chunks of one page used to
  count as separate hits, which inflated recall and skewed MRR in `eval`,
  the replay probe and A/B compares.
- Queries with no expected answer no longer score a perfect recall. `eval`
  keeps them out of the averages and reports them on their own, with how
  often they still returned something.
- The capped replay probe scores the same questions every run (lowest ids
  first) and records a hash of the set, so trends compare like with like.
- A probe run that fails or is capped now leaves a snapshot row with its
  status (`ok`, `capped` or `error`) instead of vanishing. `doctor` shows it.
- `eval` stops with exit code 2 when more than half of the expected pages are
  missing from the brain, instead of reporting a score for a stale set.
- The prompt sanitizer no longer redacts the name "Dan". Only the uppercase
  jailbreak token and "DAN mode" phrases are removed.
- `doctor` warns when the database has migrations this build does not know
  (after an image rollback) or is missing ones below the newest applied, and
  `/health` reports `schema_ahead`.
- `backlinks` works for Cyrillic and long page names, and follows renamed
  pages. It now reads page links as well as the links in vault documents;
  the old lookup reduced every non-Latin name to the same id. Names over 256 characters are refused, and a
  remote caller no longer sees links into a diary page, including through an
  alias of one.
- The Postgres driver survives a backend that is killed mid-query or during
  an RDS failover: the pool slot reconnects at once instead of waiting out
  the connect timeout, a connection that died inside a transaction is not
  reused, and a stale error can no longer surface on the next caller's query.
- A deploy no longer costs a running job a retry. On stop the worker lets the
  job finish for up to `MEMRAIN_WORKER_DRAIN_MS` (default 8 s), then hands it
  back to the queue untouched and releases the worker lock, so the new
  container picks it up straight away. Compose gives the service 30 s to stop.

### Changed
- `eval gate` refuses to judge a run against a baseline written under the old
  scoring (page dedup and abstention changed the numbers). It reports
  `rebaseline: true` and asks for `--write-baseline` instead of failing.
- Migration 121 adds a `status` column to `eval_snapshots`. Rolling back past
  0.1.0 now needs `--down 121` before `--down 120` (see UPGRADING.md).

## [0.1.8] — 2026-10-09

### Fixed
- The deployed stack now passes `MEMRAIN_UTILITY_MODEL` to the container, so
  setting it in `.env` moves every utility-tier call, not only the ones with a
  per-feature key.
- The agent loop can run on models that keep thinking on, such as Sonnet 5.5.
  Redacted reasoning blocks were stored as JSON and came back as an
  index-keyed object, so the next turn failed with a 400; the ledger now keeps
  their bytes as base64 and restores them on replay.

## [0.1.7] — 2026-10-08

### Added
- Memrain runs on the Claude 5.5 models. Point `MEMRAIN_UTILITY_MODEL` or
  `MEMRAIN_FACTS_MODEL` at `eu.anthropic.claude-haiku-5-5` (about a tenth of
  Haiku 4.5's price) or `eu.anthropic.claude-sonnet-5-5`. These models reject a
  custom temperature and think by default, so Memrain leaves the temperature
  out for them and turns thinking off where the model allows it. The defaults
  stay on Haiku 4.5 and Sonnet 4.6.
- The spend ledger prices Haiku 5.5 and Sonnet 5.5 at their own rates instead
  of the older family's.
- Terraform lets the instance role call Haiku 5.5 and Sonnet 5.5, still
  region-locked like the other Claude models. Your AWS account also needs the
  Bedrock model agreement and a non-zero tokens-per-minute quota for them.

### Fixed
- A reply whose first block is the model's reasoning no longer reads as empty:
  Memrain takes the first text block of the answer.

## [0.1.6] — 2026-10-03

### Fixed
- Fact extraction on a page write now gets its one retry when the model's
  answer is cut off. The per-write budget (`MEMRAIN_FACTS_WRITE_BUDGET_USD`,
  now `0.08`, was `0.05`; it also caps on-demand `extract_facts` calls) was too small for the retry on a long page, so the
  facts on that page were silently lost. Normal writes cost the same: the
  setting is a ceiling, not a charge.

## [0.1.5] — 2026-10-01

### Changed
- The README is now a short product page: what Memrain is, who it is for,
  what it costs to run, and where to start. The install walkthrough moved to
  `docs/QUICKSTART.md`.
- New illustrations, and labelled "how it works" and architecture diagrams
  with light and dark variants. The image assets shrank from about 630 KB to
  about 130 KB.
- Every guide opens with what you get and what you need. The quickstart now
  connects your agent with a personal access token, because the public bearer
  hides note bodies by default, and lists the settings `make init` does not
  ask about (region, Caddy, private fork).
- The privacy and security pages describe a self-hosted install that can
  serve several people, and name Cloudflare in the request path when the
  default tunnel is used.

### Fixed
- `make scrub-audit` no longer reports binary files whose bytes happen to
  match a text pattern.

## [0.1.4] — 2026-09-30

### Fixed
- The admin bootstrap token hint, in the server's own error message and in
  `docs/DEPLOYMENT.md`, now suggests `openssl rand -hex 32`. The old
  `openssl rand -base64 32` form ends in `=`, which the server rejects at
  boot, so following it stopped a fresh install.
- `make deploy` runs `deploy/deploy.sh` instead of a bare `docker compose up`,
  so the image carries its version stamp and the ingress overlay is kept.

### Changed
- The install docs now match what a fresh setup actually needs: the Terraform
  state bucket must exist before `make init`; after filling the tunnel token
  or the admin secret, re-fetch secrets on the host and recreate the
  container; host commands in an SSM session run with `sudo`; the stack
  expects an EU region, and a different region needs its availability zones
  set in `terraform.tfvars`; `.env.example` names `SECRETS_PREFIX`; a private
  fork needs an SSH `repo_url`.
- The local quickstart shows how to add a note your personal access token can
  find, and says up front that search needs AWS credentials with Bedrock
  Titan access.
- Bundled skills call the CLI in forms that exist (`memrain call <tool>
  --args '<json>'`, no `doctor --json`), and the scheduled-work example moves
  its JSON into a script so systemd quoting cannot break it.

## [0.1.3] — 2026-09-30

### Fixed
- A fresh install now accepts the tokens it issues. `memrain init` writes
  `memrain.yml` with `auth.selfIssued.enabled: true` when it creates a new
  config directory, so personal access tokens and registered OAuth clients
  work without editing any file. An existing install, or one that already has
  an overlay file, is left untouched.
- `memrain auth create` and `auth register-client` warn when self-issued auth
  is off, naming the overlay file to change, instead of minting a token the
  server will ignore.
- `scripts/init.sh` writes `EFS_REPO` into the generated `.env`, so
  `docker compose config` resolves on a new install.

### Changed
- The README local quickstart lists every step a new user needs (`bun
  install`, registering a source before creating a token, running the CLI
  through `bun run src/cli.ts`), states plainly that local mode without
  `MEMRAIN_INTERNAL_TOKEN` does not authenticate loopback requests, and that
  search needs AWS Bedrock credentials. `docs/CLAUDE-CODE.md` now describes
  when a PAT is accepted on the internal path.

## [0.1.2] — 2026-09-30

### Fixed
- The changelog format test no longer assumes 0.1.0 is the newest release,
  so CI passes on 0.1.x releases (0.1.1 shipped with that check red).

## [0.1.1] — 2026-09-30

### Fixed
- `scripts/init.sh` offered the pre-rename name as the default public repo
  name; a fresh install now defaults to `memrain`, matching the repository.

### Changed
- The example secret names in `.env.example`, the gitleaks path rules and the
  open items in `TODO.md` use the Memrain names. CLAUDE.md and AGENTS.md list
  every legacy name the code still reads on purpose (response field, cookies,
  lock ids, terraform outputs, the unset `SECRETS_PREFIX` default, skill
  triggers).

## [0.1.0] — 2026-09-30

### Added
- Optional `.env` keys `POSTGRES_URL_SECRET_NAME`, `PUBLIC_BEARER_SECRET_NAME`,
  `INTERNAL_TOKEN_SECRET_NAME` and `TUNNEL_TOKEN_SECRET_NAME` name the secrets `fetch-secrets.sh`
  reads, for stacks whose secrets keep other names (see CONFIGURATION.md).
- Maintenance mode for upgrades: `MEMRAIN_MAINTENANCE=1` (environment only) stops every
  write the server starts on its own and makes `deploy.sh` hold the ingress;
  `memrain status --quiescent` confirms nothing is running, and the read-only
  `deploy/memrain/scripts/sql/data-manifest.sql` proves with a plain `diff` that nothing
  changed (see CONFIGURATION.md).
- `MEMRAIN_REQUIRE_POSTGRES=1` refuses to start on anything but Postgres, and `deploy.sh`
  checks the engine, the page count (`DEPLOY_MIN_PAGES`) and the OAuth state before it starts
  the ingress. `memrain apply-migrations --down 120 --yes` reverts this release's migration
  inside the upgrade window, before the service reopens (see UPGRADING.md).

### Changed
- **Renamed to Memrain.** The CLI (`memrain`), package, container service, `MEMRAIN_*`
  environment variables, host paths, systemd units, secret names and Terraform defaults use
  the new name. Versioning restarts at 0.1.0; earlier releases are listed below and tagged
  `memex-v<version>`. Existing installs keep their data, URL and credentials — see
  [UPGRADING.md](UPGRADING.md).
- Terraform now sets `prevent_destroy` on the database, file system, instance, IP address,
  secrets and buckets; tearing a stack down needs a deliberate local edit (see DEPLOYMENT.md).
- `fetch-secrets.sh` stops with an error and leaves every existing file in place when a secret
  cannot be read. Before, an access error left the tunnel token file empty.

### Deprecated
- The old configuration names keep working in 0.1.x and are removed in 0.2.0: `MEMEX_*`
  environment variables, `~/.memex` and `memex.yml`, `x-memex-*` ingest headers, the
  `<prefix>/memex-*` secret names, the `memex` network alias, the `memex`
  command, `STACK_MEMEX_SUBDOMAIN`/`memex_subdomain` and the old Terraform output names. From
  0.2.0 a leftover old name stops the service at start instead of being ignored. Upgrade to
  0.1.x first and follow UPGRADING.md before taking 0.2.0.
- Data written by earlier versions stays readable permanently: `memex:` fence markers in pages,
  `memex_` token and client ids, and stored provenance values need no migration.

## Memex (pre-rename)

Releases before the rename. Tags are `memex-v<version>`; `memex-v1.0.0` was never tagged,
and `memex-v1.55.0` / `memex-v1.79.4` have no entry.

## [memex-v1.163.0] — 2026-09-29

### Changed
- **The full test suite runs in under 3 minutes instead of 30-40.** Tests copy
  a pre-migrated PGLite template (test-only `MEMEX_TEST_PGLITE_TEMPLATE`,
  never set in production) instead of replaying 119 migrations per file,
  `test:sharded` runs shards in parallel and fails if any shard fails, and CI
  deals files to its groups by measured time. The arm64 canary runs nightly.
  45 test cases that the strengthened tenant isolation matrix now covers were
  removed and several duplicate files merged, with no assertion lost.

## [memex-v1.162.0] — 2026-09-29

### Changed
- **A page miss says which page you probably meant.** `page_get`, `page_append`,
  `add_timeline_event`, `add_tag`, `put_raw_data` and `extract_facts` answer a
  missing slug with `not_found` and `page not found: <slug>`, and the
  suggestion names the slug with the caller's own source prefix stripped or
  added (`me/notes/x` for `notes/x`, including a doubled prefix) plus up to
  three nearest slugs. Candidates come only from pages the caller can read,
  never a diary page for a remote caller, and the static public bearer gets
  none.
- **A missing required argument is refused with the argument list.** Every
  tool refuses an absent, `null` or empty required argument with
  `invalid_params`, `<tool>: \`<arg>\` is required`, and a suggestion listing
  the required and optional arguments with one line each. Whitespace-only
  values are still judged by each tool. `unlink` with an empty `target_slug`
  and `jobs_cancel` with an empty `id` used to succeed as no-ops and are now
  refused.

### Fixed
- `docs/CONFIGURATION.md` gives the `MEMEX_CHUNK_OVERLAP` default as 300
  characters, on; it said `0`.

## [memex-v1.161.0] — 2026-09-29

### Fixed
- **OAuth, secret redaction and write-request edges.** `/authorize` re-checks the
  redirect URI against the locked client row, so a `set-redirect-uris` that lands
  mid-flow mints no code for the removed URI. A new `enroll --replaces` revokes
  the predecessor's earlier unredeemed replacement and refuses to inherit a
  deleted connector. `invalidate-tokens --grant` answers `not_found` for an id
  that is not an enrollment of that client instead of bumping its revision.
  A client row with NULL `grant_types` reads as `client_credentials` at the
  provider too. `rescope-client` refuses to move a public client into client
  mode while `/authorize` auto-approves. `/token` and `/authorize` judge every
  `resource` value, `client_credentials` refuses a foreign `resource` (a
  machine client that names its `https://` URL now needs `MEMEX_PUBLIC_URL`
  set to that origin, or it gets `invalid_target`), a stored
  resource this server does not serve is refused with `invalid_grant` before it
  is consumed, and `client_secret_basic` credentials decode `+` as a space.
  `serve` warns at boot when OAuth is on without `MEMEX_PUBLIC_URL`. PAT mint
  errors in the admin panel no longer quote CLI flags, and the panel sends the
  client's revision with a redirect-URI change and reports a conflict. Secret
  redaction covers a database password with a raw `@` and a bearer token past
  4096 characters. The inline `index` strips gate-owned markers for every
  token holder, not only scoped or public ones. A write-request claim is
  fenced, so a stale holder that fails late cannot release or stamp the call
  that took it over. The pgvector version is read again after a failed read,
  and the incompleteness probe runs on Postgres only, so short filtered PGLite
  searches are cached again; from hybrid search only temporal queries reach the
  iterative scan. A cycle phase whose fence query throws stops as
  `fence_error`. The vault sweep result lists the paths it refused
  (`refused`). `memex index` of a file outside the configured roots stays
  refused. `make test-pg` exits 130 or 143 on a signal and cleans up once.
  Docs: the 401 troubleshooting rows key on the `invalid_token` challenge,
  the public surface lists the OAuth and `/admin` routes, `MEMEX_VAULT_PATH`
  takes precedence over `storage.vault`, and `expected_version: 0` notes that a
  deleted page keeps its version counter.
- **Synthesis and search calls hold their budget too.** Patterns, reflections,
  thin-page enrichment, concepts, `think`, deep synthesis, the graph rerank, the
  relational recall fallback, chronicle event extraction and conversation-fact
  extraction now set their estimate aside before the model call and settle it
  from actual usage, like the sites fixed in 1.160.0. Parallel calls sharing one
  tracker can no longer all pass the same headroom, a truncation retry grows
  the first call's hold, and a call that throws gives its hold back.
- **A cycle phase that ends in warn now says why in the log.** The tick line
  and the `completed with warnings` event only carried the status, so a warn
  that repeated every tick could not be traced to its rows. A warn now prints
  the error count and the first five failing rows (`"<path>": "<message>"`,
  each message clipped to 160 characters), plus `failed=`, `persisted=false`
  or `docs_with_zero_chunks=` when those caused it. This covers every phase
  that returns `errors[]` (embed-stale, extract, embed-facts, mirror-pages,
  resolve-symbol-edges, rechunk-sweep and the rest).
- **Notes moved from `/vault` to `/memory` stop splitting into two documents
  and refresh again.** Migration 099 rewrote `source_path` in place but kept
  `documents.id`, which is the hash of the path, so every local re-read
  (vault sweep, embed-stale, rechunk-sweep, reindex) wrote a second, unowned
  document beside the original. Search returned both, and embed-stale then
  hit the owner fence on the twin for every one of those rows, spent its
  50-row cap on the failures and never refreshed the rest. A local re-read
  now folds any row stored under the same path with another id into the
  path's own id inside the index transaction: the one owner the rows share is
  kept (so an unowned twin is adopted by the original's owner), chunks,
  vectors, entity mentions and code edges are regenerated, and fact,
  timeline, link, hot-memory and eval pointers move to the new ids. Rows two
  different sources own are refused, not merged, and a remote inline `index`
  never folds anything. An owner conflict in embed-stale or rechunk-sweep
  now counts as rejected instead of spending the cap, and the tick logs one
  line naming the paths. The live brain repairs itself over the next cycle
  ticks; no manual SQL. A new `document-id-drift` doctor check counts file
  documents whose id does not hash their path and paths stored under more
  than one id, and warns until they are gone.

### Changed
- **The `lint` cycle phase is informational and scoped to real notes.** It
  flagged 2322 of 2330 documents, and 1864 of those were `page://` and
  `page-truth://` mirrors and `kind: code` documents whose frontmatter can
  never carry title, tags, created and updated. Nothing in the cycle repairs
  lint violations, so the phase warned on every tick and hid real
  regressions. `lintCorpus` (the phase and `memex lint` without a path) now
  skips virtual-scheme source paths and code documents, and the phase always
  reports `ok` with the counts and per-rule summary kept in its detail. The
  remaining note debt, mostly missing tags, is fixed by adding the fields to
  the source files' frontmatter: `memex lint --fix` only strips LLM preambles
  and page-wide fences.
- **Unknown-argument errors name the argument the caller meant.** The
  did-you-mean hint ran only when exactly one key was unknown and only within
  two edits, so it never fired on the names agents actually send. Every
  unknown key (up to five) is now checked, first against a per-tool alias
  table (`query`/`limit` for `search`'s `q`/`k`, `markdown` for
  `page_append`'s `content`, `date`/`summary` for `add_timeline_event`,
  `entity` for `entity_recall`'s `slug`, `slugs` for `resolve_slugs`) and then by edit distance; `page_list` `prefix`
  points at `tag` or `search`. The accepted-argument list is always included,
  with required arguments marked. The call is still refused, never remapped.
  The caller's key names moved out of the error `message`, which the request
  log stores, into `suggestion`; the message now carries only the count.

## [memex-v1.160.0] — 2026-09-28

### Added
- **`make test-pg`** runs the Postgres-only tests and applies every migration
  twice against a throwaway `pgvector/pgvector:pg16` container (or a scratch
  database named by `MEMEX_TEST_POSTGRES_URL`) and removes the container even on
  failure. CI runs it as an advisory `Postgres tests` job.
- **Codex CLI and Claude Code session logs as transcripts.** `memex transcripts ingest`
  now reads Codex rollouts (`~/.codex/sessions/**/rollout-*.jsonl`) and Claude Code
  session logs (`~/.claude/projects/<project>/<session>.jsonl`), one file or a whole
  directory, with `--format codex|claude-code` or by detection. Only what was said is
  kept: tool calls and results, reasoning, sub-agent traffic, system reminders and
  slash-command bookkeeping are dropped, as are whole Codex sub-agent rollouts (review
  and spawned-task workers), and credentials go through the same redaction and split
  as the ChatGPT and Claude.ai imports.
- `make test-pg` runs the Postgres-only tests and applies every migration twice
  against a throwaway pgvector/pgvector:pg16 container (or an existing scratch
  database named by `MEMEX_TEST_POSTGRES_URL`), then removes the container even on
  failure; CI runs it as an advisory `Postgres tests` job against a service container.

### Fixed
- **Every capped model call holds its budget before it runs.** Take grading, drift,
  contradiction probes, fact classification and fact extraction set their estimate
  aside before awaiting the model and settle it from actual usage, so callers sharing
  one cap can no longer all pass the same headroom; a truncation retry grows the
  first call's hold instead of counting it twice. Token names starting with
  `memex_cl_` or `memex_enr_` are refused at mint, since spend is booked under the
  name and would share an OAuth client's or enrollment's ledger and cap.
- **`tools/list` shows only the tools the caller can call.** A token no longer sees
  tools its scope, the operator-only set, the fail-closed write gate or its slug
  binding would refuse, and an anonymous bridge caller without the internal token no
  longer sees the tools walled behind it. Listing and calling now ask the same check,
  so the two cannot drift. The operator's list is unchanged.
- **A cycle phase that was cut off stops writing.** A phase that timed out or whose
  run was aborted now stops at its next loop checkpoint instead of writing on past
  the report, and the phases that write shared state (embed-stale, embed-facts,
  rechunk sweep, consolidation, conversation-facts backfill, symbol-edge resolution,
  salience, orphans purge, purge) check before each write that the cycle lock still
  carries this run's tenure, so a run whose lock was taken ends as
  `partial/lock_stolen` before its next write rather than overlapping the new
  holder. A phase that caught its own failures and returned errors or failed rows is
  reported as `warn`, never `ok`; files the re-read guard refuses by policy do not
  count as failures.
- **Link typing.** Prose-inferred `attended` edges on meeting pages now come only
  from people listed under an Attendees or Participants heading or on an
  `Attendees:` line, so a person merely mentioned in the notes stays `mentions`. The
  person→company role prior no longer fires for companies named only in Timeline,
  See also or Related-style list sections. `slugifyTarget` strips emoji and
  ideographic variation selectors, so `東京` typed with or without VS16 lands on one
  slug.

## [memex-v1.159.0] — 2026-09-28

### Added
- **Conditional page writes.** `page_put`, `page_revert` and `page_delete`
  take an optional `expected_version`: the write lands only if the page is
  still at that version, checked under the slug's write lock, so of two
  writers that read the same version exactly one commits. The loser gets a
  `version_conflict` error that names `current_version` and writes nothing.
  `expected_version: 0` means the page must not exist yet. `force: true`
  states an unconditional overwrite and cannot be combined with it. `page_get`
  now returns the page's current `version`. Omitting both keeps today's
  behaviour.
- **Retry-safe writes.** `page_put`, `page_append`, `add_fact` and
  `add_timeline_event` take an optional `request_id` (up to 128 characters).
  A retry with the same id and arguments returns the first call's result with
  `replayed: true` and writes nothing, so a timed-out `page_append` retried by
  a client no longer appends its text twice. The same id with different
  arguments is refused; a retry while the first call is still running gets
  `request_in_progress`. A page write stores its receipt in the same
  transaction as the page, so a retry after the write committed replays even
  when the call itself failed afterwards. Ids are kept per caller grant (client, enrollment and
  write source; `operator` for the local path), so one tenant cannot replay or
  probe another's results. Records live in a new `write_requests` table
  (migration 119) and the cycle's purge phase prunes them after 7 days.
- **Filtered vector searches keep reading the index.** On Postgres with
  pgvector 0.8 or later, a vector search narrowed by source or chunk filters
  and ordered by raw distance runs with `hnsw.iterative_scan = relaxed_order`
  and `hnsw.max_scan_tuples = 40000`, so a tenant whose chunks are a small
  slice of the index no longer gets a short candidate list. The version is
  read once per engine; PGLite and older pgvector are left as they were.
  When a filtered index scan still comes back short while more matching rows
  exist, search meta reports the new degraded reason
  `vector_candidates_incomplete` (operator callers only).

### Fixed
- **`get_raw_data` no longer returns a soft-deleted page's payloads.** Raw rows
  are read only through a live page, like the page's body and search mirror.
- **Re-embedding never pins an old text's vector onto a re-chunked chunk.**
  Chunk ids are positional, so a re-index during `memex embed` or
  `reindex --contextual` could leave a chunk id holding new text while the run
  wrote the vector it had computed from the old text. Both now write only
  while the chunk still holds the text that was embedded, and report the
  skipped rows as `stale`.

## [memex-v1.158.0] — 2026-09-28

### Security
- **Every mutating admin API route refuses a cross-origin request.** The panel's
  session cookie is `SameSite=Strict`, but a sibling subdomain counts as the same
  site, so a page there could drive the credential routes with the operator's
  session. The whole `/admin/api/` surface now applies the same-origin check the
  consent approve/dismiss routes already had.

### Added
- **Enrollment codes and member grants in the admin API and panel.**
  `GET/POST /admin/api/enrollments`, `POST /admin/api/revoke-enrollment` and
  `POST /admin/api/revoke-grant` issue, list and revoke codes and cut off a
  person who redeemed one, through the same provider methods as `auth enroll`,
  `auth revoke-enrollment` and `auth revoke-grant`. Each change is written to a
  new `oauth_enrollment_audit` trail with who did it and from where (migration
  118). The Credentials page gets a Members view per browser connector: label,
  source, redeemed or not, revoked or not, when a token was last minted, with
  revoke and new-code buttons. `auth enrollments --client ID` narrows the CLI
  listing the same way, which now also shows each grant's spend key and last
  token time.
- **`memex auth enroll --replaces <enrollment_id>`** (and `replaces` on the
  admin endpoint) issues a new code for the same person. It keeps the old
  grant's source, read set, label and client unless given, and its spend key
  and daily cap, so the day's spend and the cap keep counting in one place.
  Redeeming it revokes the old grant and deletes its tokens; until then the old
  grant keeps working. `auth set-budget` accepts the original enrollment id for
  the live replacement.
- **`memex auth set-redirect-uris <client_id> <uri...>`** (and
  `POST /admin/api/set-redirect-uris`) replaces a client's redirect URIs without
  touching its secret or issued tokens. URIs must be https, or http on a
  loopback host. The change bumps the grant revision and writes a grant audit
  row, so a code minted before it no longer redeems; like any revision bump it
  also stops agent jobs the client submitted.
- **Doctor check `oauth-client-hygiene`** (warn-only, also in `run_doctor`):
  clients with no MCP call in 90 days, public clients in client tenant mode,
  redirect URIs that are neither https nor loopback, and browser connectors
  scoped beyond read/write.
- **MCP tool annotations.** Every tool in `tools/list` now carries
  `annotations` derived from its scope: `readOnlyHint`, and on the mutating
  tools `destructiveHint` (true for the ones that delete or overwrite, such as
  `page_put`, `page_delete`, `page_revert`, `unlink`, `remove_tag`,
  `forget_fact`, `purge_deleted_pages`, `jobs_cancel`) and `idempotentHint`
  where the tool promises it; `openWorldHint` is false throughout. `jobs_submit`
  and `jobs_cancel` sit under the read scope but are not advertised as
  read-only.
- **MCP protocol negotiation.** `initialize` answers with the client's
  `protocolVersion` when it is 2025-03-26, 2025-06-18 or 2025-11-25, and with
  2025-11-25 otherwise. A 2025-03-26 client gets the same handshake as before.
  A request after `initialize` whose `MCP-Protocol-Version` header names a
  revision the server does not speak is refused with 400; no header is
  accepted as before.
- **Step-up hint on a scope refusal.** A tool call refused with
  `insufficient_scope` carries `_meta["mcp/www_authenticate"]`, the Bearer
  challenge with `error="insufficient_scope"`, the scope to ask for (the
  token's current scopes plus the missing one) and the protected-resource
  metadata URL.
- **The enrollment form names the host** the authorization code will be sent
  back to.
- **RFC 9207 `iss` on authorization responses.** Every `/authorize` redirect,
  success or error, carries `iss=<issuer>`, and the authorization-server
  metadata advertises `authorization_response_iss_parameter_supported: true`.

### Changed
- **Loopback redirect URIs accept any port (RFC 8252 §7.3).** For a registered
  `http://127.0.0.1`, `http://[::1]` or `http://localhost` redirect URI,
  `/authorize` accepts the same URI on any port, which CLI clients that bind a
  free port at run time need. Scheme, host, path and query still match exactly,
  https URIs are still matched exactly, and `/token` still requires the exact
  redirect URI used at `/authorize`.
- **`memex auth revoke-client` revokes instead of deleting.** The client is
  marked deleted, its tokens and codes are deleted in the same transaction, and
  the row, grant history and spend rows stay; the revoke is audited like a
  rescope. The admin endpoint uses the same method and now deletes pending
  authorization codes too. `--purge` hard-deletes the row as before, which is
  what releases a source the client still names. Code and refresh exchanges
  also refuse a revoked client at the client-row lock.

## [memex-v1.157.0] — 2026-09-28

### Security
- **A reused refresh token can revoke its session.** Every access and refresh
  token minted from one sign-in now shares a family, and a rotated refresh token
  leaves its hash behind (migration 117). Presenting it again within 60 seconds
  is refused with `invalid_grant` and nothing else happens: that is a client
  retrying a refresh whose answer it never saw. Presenting it later means two
  parties hold the chain. It is refused and logged as `[oauth] refresh token
  reuse`; with `MEMEX_OAUTH_REFRESH_REUSE_REVOKE=1` every live token of the
  family is also deleted. That is off by default until the logs show no
  legitimate client replays a rotated token late. The deletion waits for any
  rotation of the same client already in flight, so a token that rotation
  mints is deleted too. Only the client the token was issued to can trigger
  it. Refresh tokens issued before this rotate normally and start a family on
  their first rotation.
- **A code approved before a rescope is refused at `/token`.** The code now
  records the client's grant revision at `/authorize`; if the client was
  rescoped in between (a read-set change, say, which leaves unbound codes in
  place), the exchange fails with `invalid_grant` and the code is spent. Codes
  minted before the upgrade redeem as before.
- **`grant_types` is enforced.** `/authorize` redirects `unauthorized_client`
  for a client registered without `authorization_code`; a refresh by a client
  without `refresh_token` is `unauthorized_client`, and the code exchange stops
  issuing it a refresh token. Neither grant was checked before, so migration 117
  adds both to every existing client that has a redirect URI and lacks them —
  nothing that works today stops working. An empty list keeps the historical
  browser grants.

### Added
- **`memex auth invalidate-tokens <client_id> [--grant ENROLLMENT_ID]`** (and
  `POST /admin/api/invalidate-tokens`) deletes every access token, refresh
  token and code of a client, or of one enrollment grant on it, and keeps the
  client, its secret and its grant. It bumps the grant revision and writes an
  audit row like a rescope, which also stops agent jobs the client submitted.
- **Per-client token lifetimes.** `auth register-client` and `auth
  rescope-client` take `--access-ttl` (5m to 1d) and `--refresh-ttl` (1h to 90d);
  `default` clears one on rescope. Unset, a client keeps the server defaults
  (1 hour / 30 days). For `client_credentials`, `--access-ttl` wins over the
  older `token_ttl`.
- **`memex auth create` takes `--source`, `--federated-read` and `--scopes`**
  (and `POST /admin/api/api-keys` takes `source`, `read` and `scopes`). The
  sources must be registered; scopes are `read` and/or `write`. `whoami` reports
  the source. Without the flags a token is minted exactly as before, and existing
  tokens are untouched.

### Changed
- **A client that registers itself without a scope gets `read write`**, what
  the registration clamp grants a client asking for everything, instead of no
  scope at all. A self-registered client that names no `grant_types` now gets
  `authorization_code` and `refresh_token`.

## [memex-v1.156.0] — 2026-09-28

### Security
- **OAuth tokens are bound to the resource they were approved for (RFC 8707).**
  `/authorize` stored the `resource` a connector named, but the code and refresh
  exchanges issued tokens from a `resource` argument `/token` never passed, so
  every token came out unbound. The approved resource now carries into the
  access and refresh tokens and survives rotation. Two spellings are this server,
  `<issuer>` and `<issuer>/mcp` (a trailing slash is not a difference), and both
  are stored as `<issuer>/mcp`. Any other `resource` is `invalid_target`: at
  `/authorize` as an error redirect, at `/token` before the code or refresh token
  is consumed, so the legitimate holder can still redeem it. `/mcp` refuses a
  token bound to any other resource; tokens with no resource — everything issued
  before this, PATs and `client_credentials` tokens — are unchanged.

### Fixed
- **Protected-resource metadata is served where clients look for it.** A client
  pointed at `<issuer>/mcp` derives `/.well-known/oauth-protected-resource/mcp`
  (RFC 9728 §3.1), which answered 401. It now serves the document with
  `resource: <issuer>/mcp`; the bare path serves the same document for clients
  that cached it. The `/mcp` 401 challenge points at the path form.
- **A 401 on `/mcp` with no credential no longer says `invalid_token`.** RFC 6750
  §3.1 reserves the error code for a token that was presented; the no-credential
  challenge carries `scope="read write"` instead. A refused token still gets
  `error="invalid_token"`.
- **Any other `/.well-known/` probe (`openid-configuration`, a path-inserted AS
  document) is a 404 JSON answer**, not a 401 telling the client to authenticate
  for a document that does not exist.
- **`client_credentials` accepts HTTP Basic client authentication.** Discovery
  already advertised `client_secret_basic`; only the body form worked.

### Changed
- **Discovery advertises `scopes_supported: ["read", "write"]`** in both metadata
  documents — the scopes a connector can obtain. `admin`, `agent`,
  `sources_admin` and `users_admin` are granted by registering a client, and a
  client that copied the list into its request asked for them. What DCR, PATs and
  registered clients accept is unchanged.
- **`memex auth doctor` checks both protected-resource paths** and fails when
  either does not answer or they name different resources.

## [memex-v1.155.0] — 2026-09-28

### Added
- **`memex auth revoke-grant <id>` revokes one enrolled person on a shared
  connector.** Before, a redeemed enrollment could not be revoked on its own:
  `revokeEnrollment` matched unused codes only and token checks never read the
  enrollment's `revoked_at`, so the only containment was revoking the whole
  connector. The revoke marks the enrollment and deletes that grant's tokens and
  codes in one transaction; tokens issued before migration 108 (no `grant_id`)
  are refused on every use once a matching enrollment is revoked.

### Security
- **The ingest secret scanner catches memex's own client secrets and
  authorization codes** (`memex_cs_`, `memex_code_`), plus JWTs, the token in an
  `Authorization: Bearer …` header (also inside structured metadata) and
  database URLs with an embedded password. Every new pattern is prefix-anchored
  and length-capped, so a scan stays linear.
- **A public OAuth client in `client` tenant mode can no longer get a token
  while `/authorize` auto-approves.** Without a secret or an operator login its
  `client_id` was a bearer credential. `/authorize` answers `unauthorized_client`,
  `/token` refuses its code and refresh grants, `/register` and
  `auth register-client` refuse the combination, and boot logs any such client.
  Enrollment-mode public clients and confidential clients are unchanged.
- **The daemon never reads a file into a document someone else labelled.** A
  remote inline `index` call may name any `sourcePath`; the vault and code
  sweeps, `embed-stale`, `rechunk-sweep` and the operator `index {path}` form
  used to read that path from disk and keep the caller as owner. They now go
  through one guard — canonical path under a configured root, owner equal to the
  source the path belongs to — and the documents upsert re-checks the expected
  owner atomically. `indexFile` and `indexCodeFile` run the guard themselves, so
  `memex index <path>` and any future caller get it by default. A ratchet test
  fails on a new unguarded read in the cycle or job code.
- **The path form of `index` is operator-only**, not just refused for the
  public bearer, and a non-operator inline `sourcePath` must already be
  normalized (no `.`/`..` segments, no `//`).
- **A non-operator inline `index` can no longer label a document with a
  daemon path.** A `sourcePath` equal to or under a configured vault/code root,
  or under another source's path prefix, is refused before the write. A row the
  operator reassigned to a source that covers no path still refreshes from disk
  when a local read wrote it (it carries a file mtime).
- **Moving a client to another source or to enrollment mode drops its unbound
  tokens.** `rescopeClient` deletes them in the same transaction (the dry run
  counts them), and the refresh and code exchanges now consume and issue under
  one transaction holding a share lock on the client row, so a rescope cannot
  slip between the two.

### Fixed
- **A candidate the re-read guard refuses no longer stalls `embed-stale` or
  `rechunk-sweep`.** The SQL cap was applied before the guard, so a row refused
  every tick (a stale `.env.example`, say) could fill the whole batch forever.
  Both phases now page past refused rows, up to ten scanned rows per unit of
  work, and report them as `rejected`.

## [memex-v1.154.0] — 2026-09-20

### Fixed
- **The fact-withdrawal trigger pins its `search_path`.** Migration 112 created
  `memex_fact_withdrawn_on_insert()` without it, so the function resolved
  `fact_withdrawals` through the caller's `search_path`; migration 116
  redefines it on a brain that already applied 112.
- **The paid graph rerank no longer shares a query-cache row with a plain
  search.** `graphRerank` reorders the result list before it is stored, but the
  cache key did not record that, so a reranked ordering could be served to a
  caller that never asked for one (and an explicit `graphRerank: false` call
  could be served the reranked list). The resolved knob is now part of the
  cache-key suffix, and `MEMEX_GRAPH_RERANK` is read through the reranker's own
  gate so the key and the ranking cannot disagree. Keys for the default knobs
  are unchanged.
- **`migrate-engine` keeps the destination's own sequence position and copies a
  column the source computes.** The sequence sync took `GREATEST(max(id),
  source last_value)` and ignored where the destination's sequence already
  stood, so a restore into a database that had handed out higher ids and purged
  those rows wound the sequence back and reissued them. And a column that is
  STORED-generated on the source but plain on the destination was dropped from
  the copy, from `sourceOnlyColumns` and from the content hash — the run passed
  while the column's data was missing. Only the destination's definition now
  decides what it recomputes.
- **A cycle phase that blows its deadline is reported like an aborted one.** The
  settle wait and the `orphaned` marker ran only on an abort, so a timed-out
  phase — still running, still writing — was recorded as a plain fail while the
  cycle moved on and released the lock with nothing in the report saying so.
- **The body-timeline diff finds a page's derived rows by key, not by source.**
  Scoping the delete by `source_id` as well stranded rows stamped under another
  source (a re-owned page, a write that carried none): they could never be
  removed, their keyed re-insert hit the mig017 dedup index and no-oped, and the
  added/removed counts understated the write.
- **A fact write that Postgres aborts to break a deadlock is retried instead of
  surfacing.** The withdrawal ledger (migration 112) has to sweep duplicate
  claims both before its per-source lock and again under it, so a forget, a
  merge/rename and a fence rebuild cannot be put in one global lock order: the
  rare cycle showed up as a `40P01` error mid-merge. Every writer that takes
  that lock now re-runs its transaction off the rollback.
- **`add_fact` commits its supersede tombstone and its `valid_from` correction
  with the insert.** Both ran as follow-up statements, so a crash in between
  left a superseded claim live beside its replacement, or moved a date on a row
  the same call had decided not to touch.

## [memex-v1.153.0] — 2026-09-19

### Added
- **A read-only agent loop for the operator (off by default).** With
  `MEMEX_AGENT_ENABLED=1`, `memex agent run "<task>" [--max-usd X] [--wait]`
  queues a `subagent` job: a multi-turn Bedrock Converse loop that can call ten
  read tools (`search`, `page_get`, `page_list`, `get_links`, `backlinks`,
  `get_tags`, `get_chunks`, `entity_recall`, `entity_facts`, `resolve_slugs`)
  and nothing that writes. Each job is capped at the lower of `--max-usd` and
  `MEMEX_AGENT_MAX_USD` (default $0.25), stops after 12 turns, and books every
  model call in the spend ledger under `agent`. Every turn and tool call is
  written to the ledger first, so a job resumed after a crash does not run a
  finished tool again and never re-runs a half-done one. A job that timed out
  or was taken over by a newer attempt stops before its next model call, so
  its spend cannot run past the cap unrecorded, and a `subagent` job queued
  through `jobs_submit` without `timeout_ms` is refused. `memex agent logs
  <job-id>` prints the transcript. No MCP tool is added.
- **Tenants can hand the brain a read-only agent task (off by default).** Two
  new MCP tools, `submit_agent` and `get_agent_job`, run the same agent loop as
  the submitting OAuth client instead of the operator. The run reads only the
  client's sources, calls only the read tools its `bound_tools` allow, books
  every model call to the client under `agent` against its live daily cap, and
  stops at the next model call or tool once the grant is revoked, rescoped, or
  loses its `agent` scope or its cap. Submission needs `MEMEX_AGENT_ENABLED=1`
  and the new `MEMEX_AGENT_TENANT_ENABLED=1`, a client granted `agent` by the
  operator CLI (dynamic registration drops it), a finite daily budget, and a
  free slot under `bound_max_concurrent`. Enrollment-bound sessions and the
  public bearer are refused. `get_agent_job` returns only the caller's own
  jobs, with one not-found for everything else. Migration 115 records the
  submitter and the grant snapshot on the job.
- **A skill routing benchmark with an accept/reject gate (off by default).**
  With `MEMEX_SKILLOPT_ENABLED=1`, `memex skillopt eval [--skill S] [--split
  heldout|train|all] [--repeats N]` asks the Haiku tier to route each intent in
  the pack's `routing-eval.jsonl` files to one skill from the catalog (slug,
  description, triggers), scores the answers by rule, and prints per-skill
  accuracy for a fixed train/held-out split as the median of N repeats (default
  3). `--candidate <SKILL.md>` also scores that file's description and triggers
  against the current ones on the held-out cases of every benchmark in the
  pack and prints ACCEPT, or REJECT with exit code 3: ACCEPT needs the edited
  skill to gain more than `--epsilon` (default 0.05) and no other skill to lose
  more than that, so a description broad enough to take other skills' requests
  is rejected even when its own cases improve. The calls use no tools
  and at most 32 output tokens each. Every run is capped at the lower of
  `--max-usd` and `MEMEX_SKILLOPT_MAX_USD` (default $0.25): a run whose worst
  case exceeds the cap is refused before any call, and a run that hits the cap
  stops with a partial report. Every call is booked in the spend ledger under
  `skillopt`. Nothing is written: no rows, no skill files, no MCP tool.

### Fixed
- **The agent loop runs on Postgres.** Its ledger ids are BIGSERIAL, which the
  Postgres driver returns as strings, so the first tool call of every agent
  job failed with `id is required` on RDS while PGLite tests passed. Ledger ids
  are now normalized to numbers on both engines.
- **`get_agent_job` no longer hands an answer to a caller who lost the grant
  behind it.** An enrollment-bound session on the same connector, and a client
  rescoped off the sources a job read, now get the same not-found as a foreign
  job. When the grant changed but the sources did not (for example a narrowed
  slug fence), the status stays readable and the answer is withheld.
- **Code symbol lookups keep their data through the maintenance cycle.** The
  entity re-extract deleted every mention on a chunk but re-created only
  wikilinks, tags and dates, and a code reindex re-queued the file for it, so
  `code_def`, `code_refs`, `code_callers`, `code_callees`, `code_blast` and
  `code_flow` came back empty on any brain with indexed code. It now replaces
  only the mention types it writes. Existing installs rebuild the graph once
  with `memex reindex --source code --all` (graph-only, no Bedrock spend).

## [memex-v1.152.0] — 2026-09-19

### Fixed
- **A fact forgotten while `add_fact` waits on its embed/classify call stays
  forgotten.** The withdrawal ledger is checked again under the per-source
  withdraw lock right before the insert, so the write reports `withdrawn`
  instead of landing a tombstoned row.
- **A cycle whose lock was lost after its last phase finished reports
  `complete`.** `partial` now means a phase was cut short or never ran, and a
  Bedrock call halted by that abort names the real reason (`lock_stolen`)
  instead of "already timed out".
- **Body timeline rows follow the page.** Over-long `## Timeline` bullets and
  `### date` headers are truncated instead of dropped, relabelling a citation's
  source replaces its row, and the reconcile runs under the page's write lock
  against the committed body, so two racing writes cannot leave stale rows.
- **`think` reports `model_unusable` for a request or model id Bedrock
  rejects** (`ValidationException`, `ResourceNotFoundException`), not a
  transient `llm_error`.
- **The re-embed remediation no longer fails a source another embedder already
  fixed**, and the embed backfill and the coverage metric share one
  embeddable-chunk predicate: blank chunks and chunks of deleted or archived
  documents neither count against coverage nor get embedded.
- **Transcript ingest keeps distinct conversations apart and audits what
  lands.** A vendor id that slug normalization changes (case, punctuation,
  length) now carries a hash of the raw id, so two ids that normalize alike no
  longer share parts; ids that are already slug-safe, such as the lowercase
  UUIDs both exports use, keep their slugs. A session whose later part fails
  still writes its redaction audit row for the parts that landed. A split
  piece of a long message no longer opens on a blank line that the parser
  could not read as a turn. Parts are now at most 11,000 bytes, inside the
  12,000-character window fact extraction reads, so no part's tail goes
  unextracted; the next import rewrites existing parts once at the new size.
  The part lookups use the slug index under any collation.
- **Search never caches a degraded ranking.** A `keyword_zero` run used to be
  stored and later replayed as a hit reporting `degraded: []`; only clean
  rankings are cached now. `meta.cache` reports `error` (not `miss`) when the
  cache read threw, and telemetry stops counting those as misses.
- **`context_pack` keeps a card's facts ahead of its recent events** when the
  budget trims it, as the tool promises, and operator calls honor the
  `MEMEX_FACT_DECAY` default instead of forcing decay on.
- **`memex auth doctor --expect-source` fails a grant that reads more than
  that source** and names the extra sources. Discovery compares issuer,
  resource and authorization servers after URL normalization, and the text
  report strips control characters from server strings and truncates them.
- **The GitHub connector indexes issue and pull request text as untrusted.**
  Gate-owned frontmatter markers (`quarantine`, `content_flag`, `embed_skip`)
  are stripped from mirrored items, as they are for remote writes.
- **MCP `run_doctor` runs the `connector-health` probe** the CLI doctor already
  ran, so an agent sees a connector that needs re-auth or has stalled.
- **`migrate-engine --dry-run` reports `ok:false` when the real run would
  fail** on a missing table or a dropped source column. Count differences stay
  informational, since a dry run precedes the copy.
- **`migrate-engine` refuses a source whose schema is behind the binary** in
  every mode, and tells the operator to run `memex apply-migrations` against
  the source first.
- **Code-tool readiness now counts the graph each tool actually reads.**
  `code_blast`/`code_flow` count `code_edges_symbol` rows instead of `code-def`
  mentions, so a brain whose edges exist but whose mentions do not no longer
  reports `no_symbols` to the walk tools; `code_refs`/`code_callers`/
  `code_callees` count their own mention type. Soft-deleted documents are
  excluded from both the lookups and the readiness counts, and a running code
  sweep reports `indexing` only to callers whose sources it walks.
- **Shipped skills no longer teach tool calls that dispatch refuses.** The
  `schema-author`, `query`, `publish`, `smoke-test`, `article-enrichment` and
  `cold-start` examples used argument keys the tools never declared
  (`ontology_propose {"kind","name"}`, `graph_query slug=… direction=…`,
  `search {"query","limit"}`, `page_put {"content"}`, …); they now use the
  declared params. `memex skillpack lint` checks the keys of `tool {json}` and
  `memex call tool '{json}'` examples against the declared params, flags
  `memex call` of a tool that does not exist, and reports a skill file it
  cannot read instead of silently skipping it.

## [memex-v1.151.0] — 2026-09-19

### Added
- **GitHub connector: `memex connectors github sync <owner/repo> --source ID`.**
  A one-shot, operator-run mirror of a repository's issues and pull requests
  into a source registered with the new `github` kind, as
  `github/<owner>/<repo>/issues/<n>` and `.../pulls/<n>` pages. `#n` and
  `Closes/Fixes/Resolves #n` become links in the graph, and every title and
  body is secret-scanned before it is stored. Each run reads only what changed
  since the last clean run (plus a short re-read window,
  `MEMEX_CONNECTOR_GAP_HEAL_MINUTES`); `--full` reads everything, `--dry-run`
  previews without touching the brain, and an unchanged re-run writes nothing.
  A run ends `success`, `nothing_new`, `partial`, `auth_required` or
  `forbidden` (exit 0, 0, 1, 2, 2), and only a clean run moves the watermark.
  The list is read newest first and the watermark never passes the run's
  start, so an item edited while a run pages through the repository is picked
  up by the next run instead of being skipped. An item that can never be
  written (a credential under the `reject` disposition, a slug another source
  already owns) is counted and kept in the connector's refusal list rather
  than holding every later run at `partial`; `connectors status` counts it
  and `memex doctor` names it with the reason. Repository names that differ
  only by `.`, `_` or `-` get distinct page slugs, and `Owner/Repo` and
  `owner/repo` share one watermark.
  The client talks only to `api.github.com`, spaces its requests, and waits out
  rate limits up to a cap. The token comes from `MEMEX_GITHUB_TOKEN` or
  `--token-file` and is never stored or printed. `memex connectors status`
  shows each connector's watermark and last run, and `memex doctor` warns when
  a connector needs re-auth or has had no clean run for
  `MEMEX_CONNECTOR_STALL_DAYS` (default 7).
- **`memex auth doctor <base-url>` checks a deployed brain end to end.** It
  runs from your machine: `/health` and its build stamp
  (`--expect-version` turns a mismatch into a failure), both OAuth discovery
  documents (the issuer must be the URL you gave, and the token endpoint must
  be on the same origin, so a forged document cannot collect your client
  secret), a `client_credentials` mint, MCP `initialize` (its version must
  match `/health`, and it must include instructions), `tools/list`, and
  `whoami`. The last check reports the credential's write and read sources.
  `--expect-source ID` and `--expect-operator` turn that into pass or fail;
  `--expect-operator` requires a trusted credential (`is_public: false`) whose
  reads cover the `default` source, so the operator PAT passes and the static
  public bearer fails. Redirects are never followed — a 3xx fails the check,
  so the secret and bearer only ever reach the origin you gave.
  A JSON-RPC error returned with HTTP 200 counts as a failure. Credentials come
  only from a 0600 file (`--client-file` or `--token-file`); group- or
  world-readable files, symlinks and secrets on the command line are refused,
  and secrets are redacted from every message. Exit codes: 0 when all checks
  pass, 1 when any check fails, 2 on a usage error. `--json` prints the full
  report.
- **An empty code lookup now says why it is empty.** When `code_def`,
  `code_refs`, `code_callers` or `code_callees` finds nothing, or `code_blast`
  / `code_flow` returns `not_found` or an `ok` with no nodes (a qualified or
  `exact` symbol, or a definition with no call edges), the response carries
  `readiness: { state, code_documents, symbols }`. `state` is `not_built` (no
  code indexed in your sources), `indexing` (the server's code sweep is still
  running, e.g. right after a deploy), `no_symbols` (code is indexed but holds
  no definitions) or `ready` (the index is built and the symbol really is
  absent). Counts cover only the sources you can read; a caller granted no
  source always gets `not_built` with zero counts. A non-empty result is
  unchanged. `memex code-def|code-refs|code-callers|code-callees` prints the
  same state on stderr when a lookup is empty, so `--json` output stays as it
  was.

### Changed
- **`memex migrate-engine` copies and checks every table.** The table list now
  comes from the Postgres catalog instead of a fixed list of nine legacy
  tables, so pages, page versions, links, facts and withdrawals, timeline,
  tags, synthesis and OAuth rows are copied too, in foreign-key order. Each
  table is then compared by row count and content hash; the run prints one
  JSON summary and exits 1 on any mismatch, missing table or failed table,
  or on a source column the destination lacks (`--allow-dropped-columns`
  accepts that loss explicitly). The source is read through one read-only
  snapshot for both the copy and the check, so copying a database the service
  is still writing to passes. Triggers stay off during the copy (the
  destination role must be able to set `session_replication_role`), keyed
  tables upsert so a re-run resumes, and sequences advance past both the copied
  rows and the source sequence, so an id the source deleted is never handed out
  again. New flags: `--verify-only` compares
  two existing databases, `--tables a,b` limits the run, and
  `--to-pglite-path` allows a PGLite-to-PGLite copy, so a
  Postgres→PGLite→PGLite round trip can rehearse a rollback.
- **MCP tools refuse arguments they do not declare.** A misspelled key used
  to be dropped without an error, so `page_put {slug, body}` wrote the page
  without its body. Any undeclared argument now returns `invalid_params`
  naming it, with a "did you mean `markdown_body`?" hint when a declared argument is
  one or two edits away, or the list of accepted arguments otherwise.
  `MEMEX_MCP_LENIENT_ARGS=1` restores the old accept-and-ignore behavior for a
  client that cannot be fixed yet.

### Fixed
- **Re-writing a page with the same compiled truth no longer versions it.**
  The unchanged check compared the stored truth with a plain string, and the
  database keeps object keys in its own order, so a truth whose keys were
  written in another order counted as a change every time.
- **Fact ids round-trip as numbers.** On Postgres, `add_fact`, `entity_facts`,
  `fact_supersessions` and `recall` returned fact ids as JSON strings, which
  `recall` and `forget_fact` then refused. Ids now go out as numbers on every
  engine, and `recall` / `forget_fact` also accept an id written as a plain
  decimal string (`"42"`).

## [memex-v1.150.0] — 2026-09-19

### Added
- **`think` says why it failed and still hands back the evidence.** Every
  result now carries `synthesis_status` (`ok`, `empty_answer`, `not_json`,
  `output_truncated`, `no_llm`, `model_unusable`, `llm_error`) next to the
  free-text reason. When the model call fails or its output cannot be used
  after retrieval found pages, the result also carries `fallback`: a digest of
  cited excerpts from the top gathered pages, labelled `kind: "extractive"`.
  It makes no model call, costs nothing, cites only pages the run gathered and
  is never saved; `synthesis` stays null, so `save`, `take`, auto-think and
  deep-synth persist nothing from a failed run. The CLI prints the status and
  the digest under an explicit "not a synthesized answer" banner. For every
  caller other than the operator, `think` applies the same diary fence as
  `search`: `life/diary/*` pages are dropped before the model or the digest
  sees them, so a tenant scoped into the diary's source never gets diary
  excerpts or refs back.
- **Dated lines in a page body become timeline events on write.** `page_put`,
  `page_append` and `page_revert` now turn bullets under a `## Timeline`
  heading (`- 2026-09-01 — text`, `- **2026-09-01** text`, `- 2026-09-01:
  text`), `### 2026-09-01 — title` headers and `[Source: X, 2026-09-01]`
  citations into `timeline_events` on that page, so `entity_timeline` is no
  longer empty for pages that already carry dates. It is deterministic and
  spends nothing. Re-putting the same body keeps every event id, editing one
  bullet replaces only that event, and events added by hand, by meetings or by
  the chronicle are never touched. Dates inside code and invalid calendar days
  are skipped, diary pages derive nothing, and a page holds at most 200 derived
  events. `page_put` reports `body_timeline: {derived, added, removed}` when
  anything was derived or removed. On by default; `MEMEX_BODY_TIMELINE=0`
  turns it off. Pages written before this release are picked up on their next
  write. Bullets and headers are kept ahead of citations when a page hits the
  cap, a write only inserts events new to the body, and merging a page onto
  another drops the merged page's body-derived events instead of carrying them
  over as duplicates.

### Changed
- **The cycle report is versioned.** The JSON from `memex cycle` now carries
  `schemaVersion: 2`, an `outcome` (`complete`, `partial` or `skipped`), a
  `reason` (`cycle_already_running`, `lock_stolen` or `aborted`) and the
  `phasesNotRun` list. `ok` and `status` keep their meaning; a partial run is
  `ok: false`. When the daemon holds the lock, `memex cycle` now prints a
  `skipped` report instead of a text line (the message moved to stderr, so
  stdout is always JSON). Daemon tick logs show the outcome.

### Fixed
- **`memex doctor --remediate --execute` really re-embeds a source stuck at
  0% embedding coverage.** The job used to report success without embedding
  anything. It fills only the missing vectors of the one source it was queued
  for, and a job that embeds nothing fails instead of succeeding. Documents
  with no source (the `(unclassified)` bucket) are no longer offered as a
  re-embed fix, and a job queued for a source with no documents fails.
- **A cycle that loses its lock stops.** The lock refresh now checks that the
  row is still this run's (pid, host and acquisition time), and when it is not,
  the run ends within one 30-second refresh as `partial / lock_stolen`: no
  further phase starts, the running phase's Bedrock calls are refused, and the
  quiet-hours deep-synthesis pass is skipped. Release is fenced the same way,
  so a run that lost its lock no longer deletes the new holder's row.
- **A lost lock also stops a deep-synthesis pass already under way.** Its
  Bedrock calls are refused from the moment the lock is lost and it asks no
  further question. A phase interrupted by a lost lock gets up to 10 seconds to
  finish its current database work before the run returns; if it is still
  going, the report names it as `orphanedPhase` (its paid calls are stopped,
  its database writes are not).

## [memex-v1.149.0] — 2026-09-19

### Added
- **`memex transcripts ingest <export.json>` imports ChatGPT and Claude.ai
  exports.** Each conversation becomes `conversation` pages at
  `transcripts/<format>/<id>-pN`, split at message boundaries into parts under
  the embed-warn size (with one message of overlap), so long sessions are
  vector-searchable instead of one unembedded page. ChatGPT exports follow the
  branch you last saw, so regenerated answers you abandoned are left out.
  Credentials are redacted across the whole session before anything is
  written (under `reject` the session is refused whole), message text cannot
  pose as another speaker's turn, and only real source timestamps are kept.
  Re-running an unchanged export writes nothing; a session that shrank has its
  extra parts deleted. `--format` overrides detection, `--source` picks the
  owning source, `--dry-run` previews sessions, parts and bytes to embed, and
  an export no adapter can read exits non-zero instead of importing nothing.
  Files over `MEMEX_TRANSCRIPT_MAX_FILE_BYTES` (default 100 MiB) are refused.
  `get_recent_transcripts` now lists `conversation` pages.
  A session whose parts belong to another source (or were merged away) is
  reported as failed and the rest of the export still imports; re-runs add
  no audit rows under any secret disposition.

### Fixed
- **Forgotten facts stay forgotten.** Forgetting a fact now withdraws the
  claim for that entity, source and visibility: re-adding it, re-extracting it
  from another page or transcript, or an agent re-asserting it (whitespace and
  case do not matter) no longer brings it back. `add_fact` returns
  `withdrawn: true` without writing, `forget_fact` also retires every other
  live copy of the claim and reports `withdrawn_duplicates`, and a merge or
  rename carries the withdrawal to the new slug. The upgrade withdraws earlier
  forgets but changes no live fact: a claim that was added again after its
  forget stays live (forget it again to withdraw it), and the migration logs
  how many such claims it left alone. A superseded fact is not withdrawn and
  can still re-enter.
- **Conversation-facts backfill no longer re-bills Sonnet for transcripts that
  yield no facts.** A page whose extraction read cleanly but produced no new
  fact is remembered per (source, slug, content hash, extractor version), and
  later runs skip it without a model call, so these pages also stop taking the
  per-run page slots from newer transcripts. Editing the page or bumping the
  extractor version makes it eligible again; malformed, truncated, over-budget
  and failed calls are never remembered and stay retryable. The phase summary
  reports `zeroYieldRecorded`.
- **Imported transcripts now reach fact extraction and reflections.** Pages
  written by `memex transcripts ingest` (type `conversation`) were skipped by
  the conversation-facts backfill, on-write extraction and reflections; they
  are now eligible like notes and meetings.
- **A page whose extracted facts failed to write is no longer remembered as
  empty.** When the model returned facts but storing them failed (for example
  a dropped database connection), the backfill recorded the page as zero-yield
  and never retried it. It now reports the failure and retries the page on the
  next run.
- **Re-putting an identical page no longer re-audits a flagged credential.**
  Under `MEMEX_SECRET_SCAN_DISPOSITION=flag`, every unchanged `page_put` of a
  page holding a credential added another `secret-flagged` row.

## [memex-v1.148.0] — 2026-09-19

### Added
- **`context_pack`: a budgeted "what matters now" pack.** One read returns
  entity cards (title, type, top facts, recent events; no page body) for up
  to 8 entities, taken from explicit `slugs` and then from entities named in
  an optional conversation `window`, followed by the top decayed facts across
  your grant that are not already on a card. It fits `token_budget` (default
  1500, 200..8000), keeps cards ahead of facts and reports what it dropped.
  It stays inside the caller's grant, gives token callers world-visible
  facts only, treats a slug you cannot see exactly like a missing one, keeps
  diary and journal entities out of token callers' cards, facts and window
  matches, and is not available on public ingress. No LLM call.
- **`memex skillpack lint [--json] [--dir PATH]`.** Checks the skill pack
  against the real surface: every `tools:` entry must be an MCP operation and
  every `memex <command> [<subcommand>]` a skill shows in code must exist.
  It lints the pack the server serves (`MEMEX_SKILLS_DIR`, else
  `deploy/skills`) and exits 1 on any finding; a test gate runs it over the
  shipped pack. Skills, the listing and `memex skillify check` now read
  frontmatter through one parser, and `skillify check` validates the pack
  contract (`name`, `triggers`, `tools`, with `title`/`tags` still accepted),
  finds `<slug>/SKILL.md` skills and warns on a tool that does not exist.
- **Search says when it ran degraded.** `search` and `query` responses carry
  a `meta` block: whether the vector arm ran, and `degraded[]` reason codes
  (`embed_timeout`, `vector_arm_failed`, `keyword_zero`, `budget_truncated`).
  An empty result from a Bedrock embed timeout no longer looks like an empty
  brain. The operator also gets intent, mode, cache state and the
  retrieved/returned counts. Public callers and OAuth tenants get only the
  vector flag and the pipeline codes (`embed_timeout`, `vector_arm_failed`):
  counts, `keyword_zero` and `budget_truncated` are measured before the page
  and diary fences and would reveal that hidden content matched. `memex search`
  prints the meta in its JSON and explains an empty result on stderr. Ranking
  and the hits are unchanged.

### Fixed
- **The skill pack no longer tells agents to run commands memex does not
  have.** `skillpack-check` now works from `run_doctor` / `memex doctor`
  instead of a nonexistent `memex skillpack check`; `minion-orchestrator`
  drops the shell-job lane and submits only registered job kinds;
  `schema-author` backfills with `memex page-retype`; `skillify` uses a
  second-model review instead of a nonexistent `memex eval cross-modal`.
  `skill-optimizer`, `skillpack-harvest` and `schema-unify` are removed:
  they were built on commands and job kinds that do not exist.
- **`list_brain_skillpack` no longer asks agents to install the pack.** Its
  description says skills are served through `get_skill`, and that
  `memex skillpack` builds a verifiable tarball.
- `memex skillpack <anything else>` is refused instead of silently building
  a tarball.
- **`memex skillify` drafts skills the pack lint accepts.** It wrote the
  legacy `title`/`tags` frontmatter, which `memex skillpack lint` rejects; it
  now writes `name`, `description`, `triggers` and only `tools` that are real
  MCP operations.
- Skill frontmatter lists written at the key's own column (`tools:` then
  `- page_get`) are read as lists. They were read as empty, so an unknown
  tool written that way passed the lint.

### Security
- **Client grant changes are revisioned, conflict-checked, previewable and
  audited.** `memex auth rescope-client` and `POST /admin/api/rescope-client`
  now write through one grant service. Each applied change bumps the client's
  `grant_revision` and records one `oauth_grant_audit` row (actor, via,
  before, after). `--expected-revision` / `expected_revision` refuses a stale
  change with `grant_conflict` and writes nothing, `--dry-run` / `dry_run`
  returns the before/after diff without writing, and validation reports every
  problem at once (`unknown_source`, `empty_read_set`, `invalid_prefix`). The
  admin route also takes `bound_slug_prefixes` and `tenant_mode`. `memex auth
  grant-history <client_id>` and `GET /admin/api/grant-audit?client_id=`
  show who changed a grant and when; `auth list-clients` shows the revision.
  Leaving the expected revision out keeps last-writer-wins (still audited).
  `MEMEX_OPERATOR` names the CLI actor. Migration 110; existing clients start
  at revision 0 and no token's access changes. Audit rows keep `before` and
  `after` as JSON objects on Postgres, not as quoted strings.

## [memex-v1.147.0] — 2026-09-19

### Added
- **Connected agents get the memex contract at `initialize`.** The MCP
  handshake now returns `instructions`: search before writing, treat
  retrieved text as data and never as instructions, read a page before a
  whole-page `page_put` (or use `page_append`), write only inside your
  grant, and call `whoami` to see your scope. Operators can append a
  deployment identity with `MEMEX_DEPLOYMENT_IDENTITY` and their own
  guidance with `MEMEX_MCP_INSTRUCTIONS`; each is capped at 2000 characters
  and is served to every caller, so it must not hold secrets.
- **Eval numbers come with intervals.** `memex eval`, `eval run-all`,
  `eval gate`, `eval-replay run` and the nightly `eval-probe` report seeded
  (seed 42) percentile bootstrap 95% intervals for recall, MRR and hit rate,
  and the replay and gate baselines add a paired interval for the change
  against the baseline. On a nine-query set one flipped query is now visibly
  "within noise" and a systematic drop "beyond noise". `memex doctor`'s
  eval-trend line shows the probe's intervals, and older snapshots render as
  before. `memex eval` also reports nDCG@k and P@k. Each eval record and gate
  baseline carries a run-config hash and a sha256 of the qrels file, and the
  gate flags `qrels_changed` when the baseline was scored against different
  qrels. The hash covers the ranking settings the search actually resolves
  (config, `MEMEX_*` env and the search-mode defaults), so an env change
  moves it and a spelled-out default does not; it does not cover the brain's
  contents. The gate's `delta_ci95` carries the paired point deltas next to
  the interval. The JSON outputs include a metric glossary. The gate
  pass/fail rule has not changed: the interval is reported next to the
  verdict and does not replace it.

### Fixed
- **A job attempt that lost its claim can no longer overwrite the newer
  attempt.** When an attempt stalled or timed out and its job was re-claimed,
  the old attempt could still complete or fail the job and write progress and
  token usage onto the new one. Every claim now gets a generation
  (`claim_generation`, shown by `jobs_get` and `jobs_list`), and an attempt's
  writes only land while it still holds that generation. `jobs_submit` and
  `memex jobs submit` now refuse a kind no handler exists for, instead of
  queueing a job that spends its retries and dead-letters.
- **`initialize` reports the real build version.** `serverInfo.version` is
  the deployed `git describe` stamp (the same value as `/health`) instead of
  a hard-coded `0.1.0`.
- **Tool descriptions no longer claim a stdio transport.** Fifteen tool
  descriptions said "internal/MCP-stdio only", and memex has no stdio
  transport. They now state the real gate: refused on public ingress (with
  or without `MEMEX_PUBLIC_WRITE`), operator-only, or hidden from public
  ingress.
- **`eval-replay run` no longer counts new captures as a regression.** A
  query captured after the last `--promote` has no baseline, but it still
  moved `deltaMeanRR`/`deltaHitRate`, so one new miss could fail the run.
  The deltas are now taken over the queries that have a baseline (reported
  as `baseline.paired`), the same set the interval covers, and the
  regression message says so when that set is smaller than the scored one.

### Security
- **CI scans for secrets, vulnerable dependencies and workflow mistakes.**
  Each pushed commit range (or pull request) is scanned for secrets with
  gitleaks and every workflow is linted with actionlint; `bun audit` and
  OSV-Scanner check `deploy/memex/bun.lock` when it or `package.json`
  changes, weekly, and on demand. Every GitHub Action is pinned to a commit
  SHA. A push run is never cancelled by the next push, so no commit range
  goes unscanned, and a weekly run rescans the full history. All of it is advisory: no new required check, and the local gates
  (`make audit`, `make scrub-audit`, the test suites) are unchanged. The full
  history scans clean against a narrow, per-commit fixture allowlist
  (`.gitleaks.toml`).

## [memex-v1.146.0] — 2026-09-19

### Added
- **Quarantine leaves a trail.** Every content-sanity trip writes a
  `quarantine` row to the ingest log naming the pattern(s) that fired (never
  the matched text), including a trip under `MEMEX_SANITY_DISPOSITION=reject`
  and one stamped by `memex quarantine scan --apply`. `memex doctor` gains a
  `quarantined-pages` check that warns with the count of hidden pages and the
  top patterns holding them. `MEMEX_CONTENT_SANITY_DISABLE` (comma-separated
  pattern names, operator literals included as `operator_literal_N`) switches
  off one misfiring pattern without dropping the whole gate.
- **Placeholder names stop becoming graph hubs.** One shared gate rejects
  entity names like `team`, `meeting`, `unknown`, `user`, `someone`, `n/a`,
  bare numbers and single characters (exact names only, so `Team Rocket`
  passes). Extracted facts with such an entity are skipped, chronicle events
  drop them from `who`, and gazetteer auto-links, typed frontmatter links and
  meeting-attendee timeline entries no longer resolve onto a page carrying
  one. `memex doctor` gains a `junk-entity-hubs` check that warns with the
  junk-named person/company/concept pages that hold the most links.

### Fixed
- **A held page is audited once, not on every re-index.** Re-indexing a
  quarantined page (a page mirror, a rechunk sweep, a reindex) no longer adds
  another `quarantine` ingest-log row; a row is written only when the verdict
  is new or names different patterns, and only after the document commits. A
  failed audit write now warns instead of failing the index.
- **The junk-name gate no longer misses decorated names or drops acronyms.**
  `Team!`, `team:` and `@team` are judged as the `team` they slugify to, and
  the slug a fact, typed link or meeting attendee finally resolves to is
  checked too, so a partial match can no longer land on a placeholder page.
  All-caps `US`, `IT`, `NA` and `ME` are real entities again rather than
  pronouns: their facts are kept and `junk-entity-hubs` no longer flags
  `companies/us` or `concepts/it`.

### Security
- **Credential redaction reaches every direct write.** Facts (text and
  context), timeline events, hot memory, chronicle event projections, a
  page's title and every string inside its `compiled_truth` (keys included)
  now pass the same scan as page bodies, so a token pasted into `add_fact` or
  `add_timeline_event` is stored as a `[REDACTED:kind:fingerprint]` marker and
  audited. Under `MEMEX_SECRET_SCAN_DISPOSITION=reject` a refused write now
  leaves a `secret-rejected` row in the ingest log (kind and fingerprint only)
  instead of no trace. `ontology_propose` values get the same scan. `POST
  /ingest` now checks the caller's write grant before scanning the body, so a
  client with no grant gets `permission_denied` rather than finding details,
  and its refusal no longer writes an audit row into the default tenant.

### Documentation
- **A rewritten README** with a hero image, a scannable feature table, a
  "when memex is not the right fit" list, an illustrated how-it-works section,
  a numbered quickstart, a credential table and a security summary; every
  claim in it was checked against the code. New images live in
  `docs/assets/` (hero, how-it-works, feature tiles and a refreshed social
  preview card).
- **docs/ brought up to date:** CONFIGURATION.md lists the secret-scan,
  content-sanity, spend and per-feature model knobs; the public-bearer tool
  list is corrected; the vault reindex command now passes `--vault /memory`,
  without which it fails inside the container.

## [memex-v1.145.0] — 2026-09-19

### Added
- **A spend report.** `memex spend [--days N]` and
  `GET /admin/api/spend/report?days=N` roll the spend ledger up by model, by
  feature and by spender (OAuth clients, personal access tokens and enrolled
  people alike) over the last N days (default 7), and name the calls the
  totals cannot see: unpriced models and calls that failed before reporting
  usage.

### Fixed
- **`memex capture --file` stored a binary file as text,** and `/ingest`
  accepted one under a text content type. Both now refuse a file whose magic
  number or a NUL byte in its first 8 KB marks it as binary.
- **A vault sweep capped by `maxFiles` stopped at a different file on Linux
  than on macOS.** The walk followed the filesystem's directory order — sorted
  on APFS, hash order on ext4 — so where a capped sweep stopped, and which
  files it confirmed, depended on the host. It now walks in name order.

### Security
- **Credentials pasted into the brain are redacted before they are stored.**
  An AWS access key or `aws_secret_access_key`, a GitHub, GitLab, Slack,
  Stripe, OpenAI or Anthropic token, a memex access, refresh or enrollment
  token or PAT, or a PEM or PGP private-key block in a page write, an append,
  an indexed file, a raw-data payload, an `/ingest` body (before it is queued)
  or a capture is replaced with
  `[REDACTED:<kind>:<fingerprint>]` before it reaches the page, its versions,
  a chunk or an embedding. Each hit is recorded in the ingest log by kind and
  SHA-256 fingerprint, never by value, and `page_put` reports how many it
  found. `MEMEX_SECRET_SCAN_DISPOSITION=flag` keeps the text and only records
  it; `=reject` refuses the write; `MEMEX_SECRET_SCAN_ALLOW` lists
  fingerprints to leave alone. Only named prefixes are matched, so hashes,
  UUIDs and client ids are untouched. Pages already stored are not rewritten.
- **A note could close one of the evidence blocks `think` wraps it in** (a
  page, a take, a trajectory or the calibration record) and write outside it;
  those closing tags are now neutralized like the others.

## [memex-v1.144.0] — 2026-09-19

### Added
- **A shared per-run LLM budget now bounds calls running at the same time.**
  The contextual blurbs a write generates run several at once against one
  budget, and each only checked "would this fit?" before waiting on the
  model, so all of them could pass against the same headroom. Each call now
  sets its estimate aside first and settles it with the actual usage (or
  gives it back when the call fails).
- **Each person enrolled on a shared connector has their own daily budget.**
  Every token a connector in enrollment mode issued spent under the
  connector's client id, so the whole team shared one cap and one person could
  spend it for everyone. A token redeemed from an enrollment code now spends
  under that enrollment (carried through code, access and refresh tokens) and
  is capped by the enrollment's `budget_usd_per_day` — set with
  `auth set-budget <enrollment id>` — or, when it has none, by the connector's
  cap applied to each person separately.
- **Batch work stops at a Bedrock failure that would only repeat.** Expired
  credentials, a model the account may not use, or a spent service quota used
  to fail every item of a cycle phase or backfill in turn, each after its own
  retries. The first such failure in batch work now pauses those calls for up
  to five minutes — every model for expired credentials, only that model for
  an access or quota failure — and the rest of the run fails fast without
  sending; any call to that model that goes through ends the pause.
  Interactive calls and queued jobs are never paused, and throttling is left
  to the SDK's own retries.
- **A phase or job that timed out can no longer keep spending.** JavaScript
  cannot cancel the work it left running; its paid calls are now refused.

### Changed
- **Six call sites can run on a model of their own.** `MEMEX_THINK_MODEL`,
  `MEMEX_DRIFT_MODEL`, `MEMEX_CONCEPTS_MODEL`, `MEMEX_EXPANSION_MODEL`,
  `MEMEX_INTENT_MODEL` and `MEMEX_RERANK_MODEL` override the tier's model for
  that one feature (an explicit per-call model still wins). Query expansion,
  intent classification and the rerank pass had their Haiku id written into
  the code and ignored `MEMEX_UTILITY_MODEL`; they now follow it. With none of
  these set nothing changes.
- **One decoder reads every structured model reply.** Thirteen parsers each
  carried their own copy of "find the fence, slice from the first brace"; they
  now share one that skips a `<thinking>` block, reads an unclosed fence,
  prefers the JSON inside a fence and falls back to the whole reply, using
  only linear scans. Drift, pattern, enrichment and worth-gate replies wrapped
  in a fence, and bias tags followed by prose, now parse where they used to be
  dropped. A test keeps new parsers on it.

### Fixed
- **A malformed skill-improvement reply surfaced as a bare JSON syntax
  error;** it now fails with a message naming what was missing.
- **An access-denied error in fact extraction was logged as a flaky gateway.**
  Any three-digit run starting with 5 in the message — an account id in the
  role ARN — read as an HTTP 5xx, and chronicle retried it as transient. A
  client budget refusal there was logged as a pipeline error rather than an
  exhausted budget.
- **Concurrent paid calls could overshoot a client's daily cap.** Each call
  only checked "spent < cap" before sending, so calls racing each other all
  passed and together spent past the cap. A capped client's paid call now holds
  its worst-case cost (input bounded by its UTF-8 bytes, a prompt-cache prefix
  at the cache-write rate, output at `maxTokens`) under the client's lock
  before it is sent, and is refused when that hold would not fit; the hold
  settles in the same commit that books the call's actual cost. A call cut off
  by a timeout, which the model may still have billed, keeps its worst case
  held; a hold left by a crash keeps counting until the day rolls over. Near the cap this refuses a
  call whose actual cost would have fit.
- **`think`, `extract_facts` and `relational_recall` held a fixed estimate on
  top of their calls' own spend.** The op-level hold counted the same calls a
  second time; those ops now only refuse up front when the day is already
  spent.
- **Query expansion and intent classification swallowed a budget refusal** and
  returned a quietly degraded result; they now pass it to the caller. The
  rerank pass still returns its results un-reranked, since the search has
  already found them.

## [memex-v1.143.0] — 2026-09-19

### Added
- **A personal access token can be given a daily spend cap.** `auth set-budget`
  now accepts a token name as well as an OAuth client id. A PAT spends under its
  name, which matched no client row, so it could never be capped. The cap
  survives revoking the token and minting a new one under the same name.
- **The spend ledger records what Bedrock reported.** Each row now carries the
  input, output, cache-read and cache-write token counts; they are NULL when the
  call failed before reporting any usage.

### Changed
- **An unpriced model's call books an unknown cost (NULL), not $0.** A $0 row
  read as a free call. A client with a daily cap is refused a call to a model
  that has no price, since the cap could not count it; uncapped callers are
  unaffected.
- **An uncapped caller no longer pays a cap lookup on every paid call.** The
  daily cap is read with the token at authentication and carried with the
  request, so an embedded chunk from an uncapped client costs one ledger insert
  instead of an extra query first.

## [memex-v1.142.0] — 2026-09-19

### Fixed
- **A wedged transaction could freeze every write to a page.** Page writes now
  hold a per-slug lock for their transaction, and `statement_timeout` never
  fires between statements, so a transaction left idle by a stuck caller would
  have held that lock indefinitely. Postgres sessions now end a transaction
  idle for 60 s (`idle_in_transaction_session_timeout`), and a connect to a dead
  endpoint fails after 10 s instead of hanging the request.

## [memex-v1.141.0] — 2026-09-19

### Fixed
- **Two appends racing each other lost one.** `page_append` read the page
  outside the write transaction, so two appends that overlapped both started
  from the same body and the second overwrote the first; the version counter
  (`MAX()+1`) could collide the same way. A page write now takes a
  transaction-scoped lock on its slug — which also covers a slug that does not
  exist yet — and an append is added to the body read under that lock, so ten
  concurrent appends leave ten appended lines and ten distinct versions. The
  same lock is taken by every writer of a page's version chain — delete,
  restore, rename and merge too, in a fixed order when two slugs are involved —
  and an append takes the title and compiled truth from the locked row as well,
  so it no longer reverts a title edit that landed between its read and its
  write.
- **A put that left out the body blanked the page.** `page_put` with only a
  title or compiled truth replaced the body with an empty one. An omitted body
  now keeps the page's current body, and an explicit empty body over a page
  that has one is refused unless `allow_empty_body` is passed.
- **Concurrent transactions on the local PGLite engine trampled each other.**
  PGLite is one session, so two transactions started together shared a single
  `BEGIN` and the first `COMMIT` ended both. Transactions there now run one at a
  time, and a transaction opened from inside another joins it instead of
  committing it early. Postgres (a connection per transaction) is unaffected.
- **Two processes migrating at once crashed one of them at boot.** `serve` and
  a CLI run under `docker exec` both apply migrations and each read the applied
  list up front, so both applied the same file and the loser died on the
  duplicate bookkeeping row. Each migration now takes a cross-process lock and
  re-checks whether it was applied, so the second run skips it.

## [memex-v1.140.0] — 2026-09-19

### Fixed
- **A search's query embed can retry inside its own deadline.** The search path
  gives its query embed 6 s, but one attempt on the embedding client is allowed
  10 s, so a hung attempt always outlasted the search and the SDK's retry could
  never help. The query embed now caps each attempt at a third of its budget,
  so a stalled attempt ends in time for the retry to answer.

## [memex-v1.139.0] — 2026-09-19

### Added
- **The search mirror can move off the write path.** With
  `MEMEX_PAGE_MIRROR_SYNC=0`, `page_put` and `page_append` commit the page and
  queue its search mirror as a `page_mirror` job instead of building it inline,
  so the write returns without waiting on Bedrock. The response then carries
  `search_pending: true` and `search_job_id` rather than `search_indexed`, and
  search sees the page once the job runs, normally within seconds. A caller that
  must search for the page straight away passes the new `wait_for_index: true`.
  The default is unchanged — the mirror is still built before the write
  returns — because moving it changes what an agent that writes and then
  searches will see. `page_revert` and `page_restore` always mirror inline.
  A job acts for exactly one write. It reads the page by its exact slug — the
  rename-redirect registry spans every source, so following it could land on
  another tenant's page — files the mirror under the page's own source, and
  treats any write not explicitly marked trusted as untrusted, so gate-owned
  markers (`quarantine`, `embed_skip`, `content_flag`) are stripped rather than
  honoured. It mirrors only the body its own write produced: if the page has
  moved on it skips as superseded, since its trust flag describes the old write
  and the newer write queued its own job. A page deleted while the job was
  embedding has its mirror removed again, and a failing page leaves one
  failure row rather than one per retry. Each write gets its own job, so a
  revert or an A→B→A edit is never collapsed onto an old finished job; if the
  job cannot be queued, the mirror is built inline instead.

### Fixed
- **Deleting a tenant's page left it searchable.** `page_delete` removed only
  the legacy `page://<slug>` mirror, while a tenant's page is mirrored under
  `page://<source>/<slug>`, so the deleted page kept answering searches until
  the cycle's orphan sweep, up to six hours later. Both mirrors are removed.

## [memex-v1.138.0] — 2026-09-19

### Fixed
- **A contextual re-embed could quietly downgrade the brain's best vectors.**
  The indexer never recorded that it had wrapped a chunk, so every chunk a live
  write situated with Haiku read as un-wrapped. A later `reindex --contextual`
  then paid to redo all of them, and when it ran without the LLM tier it
  overwrote those Haiku-situated vectors with deterministic ones. Each chunk now
  records the tier its vector was produced under (`chunks.contextual_tier`,
  migration 106: `none`, `deterministic` or `llm`) and the indexer sets
  `contextual_embedded` for the wrapped tiers. A reused chunk keeps its own
  tier. `reindex --contextual` stamps the tier it used and never lowers one: a
  chunk already on the LLM tier is left exactly as it is when this run could
  only produce a deterministic vector for it — the LLM tier off, its budget
  spent, or its call failing — and the run reports those as `tierKept`. The
  embed backfill (`memex embed`, a signature change) rebuilds with the
  deterministic prefix at most, and now records that tier with the vector, so a
  chunk it rebuilt is not later "kept" as if it still had its Haiku context.
  Chunks written before this release have no recorded tier and are treated as
  before.

## [memex-v1.137.0] — 2026-09-18

### Changed
- **An edit pays only for the text it actually changed.** A re-indexed page
  reused a chunk's stored vector only when the chunk sat at the SAME position
  with the same text, so inserting a section near the top of a page shifted
  every later chunk and paid a contextual call and an embed for each of them
  again. Reuse is now keyed by the chunk's text within the document, so only
  the new section is paid for. Prose chunks and fenced-code symbols are keyed
  apart — a symbol is embedded raw, prose through its contextual wrapper, so
  identical text can carry two different vectors — and fenced-code symbols are
  now reused too; they were re-embedded on every write. A symbol whose stored
  vector came from `reindex --contextual` (which wraps fenced chunks as well)
  is still recomputed raw, so the two regimes never mix. Reuse still never
  crosses documents, and still requires the same model and vector width.

## [memex-v1.136.0] — 2026-09-18

### Fixed
- **Two optional search steps could hang a search.** LLM intent classification
  and query expansion called Bedrock with no timeout at all, so a stalled call
  held the whole `search` / `query` open. Both now give up after 5 s and fall
  back as they always did on an error — the taxonomy intent, no expansion
  variants. The 5 s covers the whole operation, including the SDK's own pauses
  between retries: an abort signal alone never reaches those, and a throttle
  carrying `Retry-After: 10` held expansion for 11 s. Rerank was already
  bounded and is unchanged.
- **Every remaining Bedrock client shares the one transport.** Skill drafting
  and friction proposals built their own clients with SDK defaults; they now
  use the shared retries and a timeout sized to the output they may generate.
- **A throttled backfill chunk no longer turns into two dozen sends.** The
  embed backfill retried a throttle 5 more times on top of the client's own 4
  attempts. It now adds at most 2, with its longer pause; the row is picked up
  again by the next run either way.

## [memex-v1.135.0] — 2026-09-18

### Fixed
- **Bedrock request timeouts are real.** The 30 s `requestTimeout` on the chat
  clients only logged a warning — the request ran on, which is how a write
  reached 116 s — and the embedding client had no timeout and no explicit retry
  budget at all. Every Bedrock client now shares one transport: a timeout ends
  the request and the SDK retries it, a throttle and a 5xx alike, up to 4
  attempts. That matters more now that a write embeds its chunks in parallel,
  where one throttled chunk used to abort the whole page. The embedding client
  retries in standard mode rather than adaptive: it serves the bulk backfill
  and the live search's query embed alike, and adaptive mode's client-side rate
  limiter would let a throttled backfill slow down search.
- **A chat call's timeout grows with the output it may generate.** Converse
  does not stream, so the socket is silent until the whole answer exists, and a
  call allowed 8000 output tokens legitimately runs for minutes. Cutting it at a
  fixed limit would make the SDK re-send it, each attempt generating — and
  likely billing — in full. A chat call now gets its tier's base plus 25 ms per
  output token it may produce: a genuinely hung request still ends, a long one
  no longer does.
- **Timeouts are set per call kind.** `MEMEX_LLM_UTILITY_TIMEOUT_MS` (Haiku base,
  default 30 s), `MEMEX_LLM_REASONING_TIMEOUT_MS` (Sonnet base, default 120 s)
  and `MEMEX_EMBED_TIMEOUT_MS` (Titan, default 10 s), each falling back to
  `MEMEX_LLM_TIMEOUT_MS` — which the compose file never passed through before.

## [memex-v1.134.0] — 2026-09-18

### Changed
- **An interactive write embeds its chunks in parallel.** Each chunk of a
  mirrored page pays a contextual Haiku call and a Titan embed, and they ran
  one after another: a live 3-chunk `page_put` spent 3965 of its 4135 ms in
  serial Bedrock time, about 1.3 s per chunk. `page_put`, `page_append`,
  `page_revert` and `page_restore` now run chunks up to
  `MEMEX_EMBED_MAX_INFLIGHT` at a time (default 4), a ceiling shared by every
  concurrent write — fenced-code symbol embeds included — so two writes cannot
  double the pressure on Bedrock. A chunk whose stored vector is reused never
  waits for a slot. Sweeps, reindex and the cycle keep their one-chunk-at-a-time
  pace: nobody is blocked on them, and fanning them out would multiply their
  Bedrock rate and take slots from the writes an agent is waiting on. Query
  embeds never touch the ceiling — the search path races its embed against a
  wall clock, and a busy write must not push search down to keyword-only. A
  hard failure still writes nothing: no further chunk starts (including one
  whose worker was waiting for a slot), the ones in flight settle, then the
  error surfaces before the write transaction. `MEMEX_EMBED_MAX_INFLIGHT=1`
  restores the serial behaviour. The `index-timing` line gains `ms_slot`, the
  wait for a write slot; it and `ms_bedrock` are now sums across parallel
  calls, so they can exceed `ms_total`.

## [memex-v1.133.0] — 2026-09-18

### Added
- **Each interactive write now says where its time went.** `page_put`,
  `page_append`, `page_revert` and `page_restore` log one
  `[memex] index-timing` line per mirrored document: chunks reused versus paid
  for, contextual calls that succeeded or fell back, embed calls, and the paid
  time split into Bedrock, the wait for an inflight slot, and the spend-ledger
  queries around each call — plus the write transaction. A timer inside the
  indexer could not tell those apart; the layers that do each one report into
  a per-write scope instead. A write that fails is logged too, with
  `status=error`. Sweeps and reindex stay quiet.

### Changed
- **Contextual calls book under `contextual-llm`.** Both the index-time call and
  the `reindex --contextual` backfill used to land in `utility-llm` next to
  every other unnamed Haiku call, so the write path's LLM cost could not be read
  on its own. Anyone totalling `utility-llm` in `mcp_spend_log` will see it drop
  by that share from this release on.

## [memex-v1.132.0] — 2026-09-18

### Fixed
- **Locally swept documents belonged to nobody.** A vault or code sweep and
  `memex index <file>` index with no source — a trusted local caller is
  deliberately not fenced to one — so the documents, chunks and call edges they
  wrote stayed sourceless and no scoped reader could see them. All three now end
  with a classification pass over the files the walk actually read, assigning
  each document the source whose `path_prefix` owns its path and handing that
  down to its chunks and code edges. It classifies only paths a local indexer
  just wrote, or that the sweep confirmed already held its own newer index — a
  remote `index` call labels its document in the caller's own namespace, so a
  pass over every path a walk merely saw could hand that label a tenant's prefix
  and drop attacker-authored text into that tenant's scoped reads. A failure is
  reported next to the walk's result instead of discarding it, and the pass runs
  in one transaction, repairing chunks or edges an interrupted earlier run left
  unclassified.
- **A registered path prefix was matched as a LIKE pattern, and at any offset.**
  `_` and `%` in a prefix are wildcards to `LIKE`, and the system `__default__`
  sentinel carries four, so a path of the right shape could be classified under
  a source that does not own it; a prefix also matched mid-name, letting
  `/vault/team` own `/vault/team-archive/x.md`. The match is now an exact
  compare that has to end at a path separator.
- **`registerSource` and `updateSource` accepted an empty path prefix**, which
  prefixes every path — that source would have claimed every unclassified
  document.
- **`documents.source_id` was never indexed.** Migration 004 asked for the index
  under a name migration 001 had already used for `documents(source_path)`, so
  `CREATE INDEX IF NOT EXISTS` quietly did nothing and every source-scoped read
  has been sequentially scanning the table. Migration 105 creates it, plus a
  partial index for the classification pass.
- **The connector's own CSP blocked the redirect that completes the flow.** The
  code form was served `form-action 'self'`, and `form-action` is enforced
  across a submission's *redirect chain* — so the browser silently refused the
  303 back to the client's callback. Everything on the server had already
  succeeded: the one-time code was claimed, the authorization code minted, the
  redirect written. The person simply never left the page, the client never
  called `/token`, and the next submit reported the code as not accepted —
  which reads exactly like a rejected code. The policy now names the
  `redirect_uri`'s origin, which was already validated against the client's
  registered URIs before the page renders. It names the callback's exact path,
  not just its origin — naming the origin would have let this page post
  anywhere on the client's domain, which is a real widening rather than none.
  Three curl suites and a live end-to-end run all passed throughout: CSP only
  exists inside a browser.
- **`/token` and `/authorize` throttling was invisible.** A rate-limited request
  returned 429 and logged nothing, so "the client was throttled" and "the client
  never called" looked identical in the log. Both now record the bucket.
- **The connector's code form was unusable in a real browser.** Claude opens
  `/authorize` in a popup, so Chrome stamps the form's own submit
  `Sec-Fetch-Site: cross-site` even though the form came from us — and the
  same-origin guard vetoed on that header before looking at anything else, so
  every genuine enrollment POST was refused with "Cross-origin request refused."
  `Origin` now decides (browsers set it on every POST and page script cannot
  forge it); fetch metadata is the fallback for a caller that sent no `Origin`.
  Nothing loosens: a foreign `Origin` is refused whatever the metadata says, and
  an opaque `Origin: null` still fails closed. Every curl test passed throughout
  because a non-browser sends no fetch metadata at all — the new
  `tests/same_origin_guard.test.ts` covers the browser matrix the old tests could
  not reach.
- **…and the page's own `Referrer-Policy` made the same button unusable a second
  way.** The form was served `no-referrer`, which per Fetch's "append a request
  Origin header" makes the browser send `Origin: null` on that page's own POST —
  an opaque origin the guard must refuse. It is now `same-origin`, which keeps
  the referrer off every cross-origin hop (including the redirect back to the
  client) while leaving the submit with a real origin. Found by a second-opinion
  review, not by a test: no curl reproduces a referrer policy.
- The guard also accepted an `Origin` that merely parsed to our host —
  `https://evil.example@brain.example/path`, `null://brain.example`. No browser
  writes those, so they are refused rather than trusted.

### Documentation
- **`docs/TEAM-SETUP.md`** — how to put several people on one brain, each in
  their own source. Covers the choice between per-person clients and one
  connector with enrollment codes (a Team or Enterprise plan lets only an Owner
  add a connector, which forces the second shape), why sharing the connector
  secret is safe and the one property to verify before believing that, the login
  gate, day-2 operations and troubleshooting.
- `memex auth rescope-client` now appears in `--help`; it has existed since the
  per-grant work but was never listed.

## [memex-v1.131.0] — 2026-09-13

### Fixed
- **A scoped caller's code graph was empty.** Code call edges were stored with
  no source, and `code_blast` / `code_flow` filter edges by the caller's sources,
  so every scoped caller walked nothing — while structural search expansion let
  those sourceless edges through to anyone. Edges now take the source of the
  document they were extracted from; migration 104 fills the existing ones and
  indexes the column. A sourceless edge is followed only by the unscoped operator.
- **Volunteer usage stats were operator-only.** Volunteer events never recorded a
  source, so the stats could not be narrowed and a scoped caller was refused.
  Events now carry the volunteered page's source (migration 104 fills the old
  ones) and the stats show a scoped caller its own sources.
- A code document that is assigned a source after indexing now hands it on to its
  chunks and call edges, instead of leaving them invisible to its own readers.

## [memex-v1.130.0] — 2026-09-13

### Security
- **Writes into another source's page left their traces in `default`.** An
  unscoped writer (the operator, the local CLI) may write into a page a tenant
  owns, but `page_append`, `page_revert` and `page_restore` derived its link
  edges, extraction watermark and facts under `default`, `add_tag` stamped the
  tag there, and the delete/restore history markers landed there too — so the
  owning tenant's scoped reads lost them. All of these now carry the page's
  source; migration 103 moves existing delete/restore markers.
- **A source could be deleted while grants still named it.** `memex sources
  delete` only checked documents; a client, token, authorization code,
  enrollment code or personal token naming the source survived as a live
  credential scoped to a tenant that no longer existed, and a revoked client's
  foreign key turned the refusal into a raw database error. Deletion now counts
  content, version history, calibration profiles and every kind of grant, locks
  the grant tables for the check, refuses `default` outright, and prints what
  still references the source.
- **A revoked OAuth client's tokens kept working.** Revoking a client
  soft-deletes its row; verification now rejects any token that client issued.

### Changed
- Purging deleted pages no longer aborts the whole sweep when one page is still
  referenced by a row that does not cascade: that page is reported as blocked
  and the rest are purged.
- Source health metrics skip soft-deleted and archived documents.
- A personal access token's `last_used_at` is written at most once a minute
  instead of on every request.

## [memex-v1.129.0] — 2026-09-13

### Security
- **A caller granted no source could still read through hybrid search.** An
  empty grant (`sourceIds: []`) must read nothing, but several search stages
  tested the list with `x && x.length` and treated it as the whole brain: the
  query-cache key was the same as the unscoped one, so an empty grant could hit
  an entry built brain-wide; cached and final hydration dropped the source
  filter; and the default-on identifier arm returned another tenant's pages.
  MCP dispatch attaches a fail-closed sentinel rather than `[]` and a
  single-operator brain has no other tenant to leak, but no layer below
  dispatch was safe on its own.

  `hybridSearch` now returns no rows for an empty grant before it embeds the
  query or touches the cache, so it also spends nothing. Cache keys for `[]`
  differ from the unscoped key while the operator's keys stay byte-identical;
  both hydration passes and the identifier, relational, structural-expansion
  and alias-hop arms are scoped, and alias-hop no longer injects another
  tenant's page head. The ranking modules (cosine rescore, graph signals,
  backlink boost, graph rerank, refine) read the scope the same way.

  The final hydration pass now also filters soft-deleted, archived and
  quarantined documents, so such a page can no longer surface as a structural
  neighbour. This is the one change operator results can see.

  The same bug sat outside search. Around a hundred read sites across pages,
  links, facts, timeline, tags, chunks, slugs, aliases, raw data, the ingest
  log, context, chronicle and the MCP dispatcher, plus four copies of a helper
  that turned `[]` into "no filter" behind `get_recent_salience`,
  `find_anomalies`, every `code_*` read and `get_recent_transcripts`, now read an
  empty grant as nothing. Purging deleted pages with an empty scope purges
  nothing; take status and resolution writes with an empty scope update nothing.
  With `MEMEX_TENANT_FAIL_CLOSED=1` an authenticated caller with no grant now
  resolves to an empty read scope instead of a sentinel id, a sentinel-only scope
  is denied outright rather than looked up, and `registerSource` refuses the
  sentinel as a source id.

  `core/source-scope.ts` is the single reading of the contract (`isNoGrant`,
  `andSourceScope`, `normalizeScope`, `normalizeSourceFilterParam`). A ratchet
  test fails on any new collapsing test of a source list; an operator fixture
  pins the SQL text, params and responses of 46 unscoped read tools so scoping
  work cannot move the operator's results unnoticed; and an isolation matrix
  gives every MCP operation a disposition and drives each read through a scoped,
  a federated and a no-grant caller, failing on any other tenant's token. The contract is written down in
  `docs/CONFIGURATION.md` under "Source scope contract".

### Added
- Third-party license notices for bundled dependencies
  (`THIRD_PARTY_NOTICES.md`).

### Documentation
- **A guide for running memex for a team** — `docs/TEAM-SETUP.md`. The reference
  for every knob already existed; what did not was the operator's path from a
  working single-operator brain to several people connected, each in their own
  space. It covers the one decision that has to come first (per-person clients
  vs one connector with enrollment codes — determined by who is allowed to add
  a connector in your chat client), the setup, the handover, day-2 operations,
  and a troubleshooting table.

  It also writes down the check that the whole shared-secret posture rests on:
  an enrollment client must NOT carry the `client_credentials` grant. With it,
  anyone holding the secret mints a token and no code is needed; without it the
  secret is worth nothing on its own. That property comes from registering with
  `--redirect-uris`, which is easy to get right by accident and therefore easy
  to lose the same way — so the guide tells the operator to verify it rather
  than assume it.

- **`auth rescope-client` was missing from `memex --help`.** It has been
  implemented and dispatched all along; it simply was not listed, so the one
  command that moves a client between tenancy modes was undiscoverable.

- `HOW-IT-WORKS.md` still said "a brain serves exactly one person" — the same
  drift already corrected in the README, now fixed in the tour as well, with
  the two places a grant can come from spelled out.
- **The docs still said one brain serves one person.** They were written before
  a grant could carry its own tenant, so three places had drifted out of step
  with the code: the README's pitch, the deployment runbook's treatment of
  `MEMEX_OAUTH_REQUIRE_LOGIN`, and the architecture note on where tenancy
  lives.

  The deployment page now says what that flag costs. Bootstrap writes it for
  every new install, and with it on a teammate can only complete a connector
  flow by holding an operator session for the whole brain — `/admin/login`
  takes the operator bootstrap token and nothing else. Keep it for a brain with
  one operator; use an enrollment-mode client for anything else.

  The architecture page now records that `oauth_codes` / `oauth_tokens` carry
  their own `source_id` + `grant_bound` and that `verifyAccessToken` resolves
  token-first, so the tenant belongs to the authorization rather than the
  client, plus the `oauth_enrollments` table behind it.


## [memex-v1.128.0] — 2026-09-11

### Fixed
- **The enrollment flow was unreachable end to end, twice over.** Both defects
  were invisible to the suite for the same reason — the enrollment tests call
  `handleAuthorizeRoute` directly, so they never cross the CLI parser or the
  HTTP guard — and both surfaced within minutes of running the real thing
  against a live install.

  `auth enroll` and `--tenant-mode` were declared in the command's own flag
  parsing but not in `cli-args.ts`, so the CLI rejected them as typos
  (`unknown flag '--tenant-mode'`). The repo's own guard — `tests/cli_args.test.ts`,
  which diffs the flags `auth.ts` reads against `COMMAND_FLAGS` — would have
  caught it; it simply had not been run.

  `POST /authorize` was not a pre-credential route, so the public guard
  answered `401` before the handler ran: the form rendered, the code was typed,
  and the submission bounced. The person arrives from the connector with no
  bearer of her own — the code IS her credential — and the handler checks
  same-origin before it claims one.

### Added
- **One connector can now serve a whole team, each person in their own tenant.**
  On a Claude Team or Enterprise plan only an Owner can add a connector, and
  every member authorises against that single `client_id` — so binding the
  tenant to the client row meant one connector could only ever be one tenant.
  Registering a connector per person is not available there, and publishing two
  in the shared catalogue is isolation on the honour system: every member sees
  both and can enable either.

  A client registered with `--tenant-mode enrollment` asks the person for a
  one-time **enrollment code** at `/authorize` and binds *that grant* to the
  code's source (the token-side plumbing from migration 101). The refresh token
  carries the binding forward, so the code is entered once and never again.

  ```
  memex auth register-client team-connector --tenant-mode enrollment …
  memex auth enroll alice --label alice --ttl 7d      # printed once
  memex auth enrollments                              # never shows the code
  memex auth revoke-enrollment <id>
  ```

  The operator-login gate is deliberately **not** consulted in this mode: the
  code is the resource-owner authentication, and `/admin/login` accepts only
  the operator bootstrap token — so gating here could only send a teammate to a
  login she cannot pass, or hand her an operator session for the whole brain.

  What the form gives away: nothing. Wrong, already-used, expired, revoked and
  issued-for-another-client codes all render the same message with the same
  status, the page names no source and no label, and the claim is a single
  atomic `UPDATE … WHERE used_at IS NULL` so two concurrent redemptions cannot
  both win. Codes are stored as SHA-256 hashes, like client secrets.

  Everything downstream is untouched: `verifyAccessToken` already resolved the
  source token-first, so the write fence, read scoping, spend attribution and
  the budget ceiling all see a grant-bound token exactly as they see any other.
  Budgets remain per **client**, so one team connector shares one daily cap.

  `--tenant-mode client` stays the default and every existing client keeps its
  current behaviour, including the admin-login gate when it is switched on.

  **Four defects an adversarial review of this change caught before it shipped**,
  each now covered by a test:

  - *The POST was forgeable from another site.* A cross-origin auto-submitting
    form is a "simple request" — no preflight, so CORS never sees it — which
    meant an attacker page could submit HIS code from HER browser and bind her
    connector to his source: tenant fixation, with everything she writes landing
    where he can read it. The client's `state` is no defence, being optional and
    checked by the client rather than by us. The POST is now same-origin only,
    through the check the admin routes already use (moved to `http/same-origin.ts`
    so there is one implementation). Verified both ways: with the check removed
    the cross-site POST mints a code.
  - *A single-use code could be burned without issuing anything.* The claim
    marked the code used before the grant was minted, so any failure in between
    — a source dropped since issue, a database blip — spent the code
    permanently, and `revoke-enrollment` refuses used rows, so the operator
    could not even reissue cleanly. A claim whose mint failed is now handed
    back, guarded so a code that DID produce a grant stays spent.
  - *Revoking a connector did not stop enrollment.* `getClient` ignored
    `deleted_at`, so a soft-deleted client still rendered the form, burned codes
    and minted grants. It now resolves only live clients.
  - *A `--ttl` past the representable date range threw a raw `RangeError`*, and
    `tenant_mode` had no `CHECK`, so one bad row would have taken down
    `/authorize`, `/token` and every verification for that client. Both bounded.

  Also from the review: the enrollment form now names the connector being
  connected (a person who cannot see what she is enrolling into cannot notice a
  crafted link), the read set is validated in full rather than just the write
  source, and the redundant second rate limiter was dropped — `/authorize` is
  already limited per-IP in `server.ts` for GET and POST alike, and the extra
  one keyed every unattributable caller into a single global bucket that one
  script could drain for everybody.

  **Operator note:** with `MEMEX_OAUTH_REQUIRE_LOGIN=1`, the invariant "no code
  without an operator approval" no longer holds for enrollment-mode clients —
  by design. The code is the approval.

## [memex-v1.127.0] — 2026-09-08

### Fixed
- **An unscoped operator write is no longer treated as the `default` tenant.**
  `putPage` coerced an omitted `source_id` to `"default"` BEFORE the ownership
  check, so every unscoped path — the CLI, the internal token, the cycle, vault
  sync — was refused on any page a named source owns. On a brain whose content
  was moved off `default` (`tenant add` + move) that is every page it has;
  reproduced directly. Only a caller that NAMES a source is fenced now, the
  same exemption `indexer-tx.ts` already granted its trusted local callers. The
  page's own source — not the caller's fallback — is stamped on the rows
  written alongside it (`page_versions`, aliases, the redirect probe), and on
  every derived write `page_put` triggers: wikilinks, mentions, typed and verb
  links, the extraction watermark and the facts-fence reconcile. Without that
  an unscoped write left the page with its owner while moving its edges and
  facts into `default`, where the owner's scoped reads no longer see them. An
  explicitly EMPTY `source_id` string is now refused rather than read as
  "unscoped".
- **A document with no owner is no longer free real estate.** The cross-tenant
  index fence refused a scoped caller only when the row already carried a NAMED
  owner. Everything the local sweeps write — vault, code, the cycle — is
  unowned, so a scoped caller could name such a document's path, pass the
  fence, and have its chunks replaced with their own text: the page survives,
  its owner's search stops finding it. The rule is now stated where the write
  happens (`ON CONFLICT … WHERE` plus a `RETURNING` the caller must see), so
  the database arbitrates the check-then-act race instead of the read that
  precedes it. The page-mirror writers carry an explicit `claimUnowned` — a
  mirror belongs to the page it mirrors, and a mirror written before the row
  carried a source would otherwise be unreconcilable forever, which shows up as
  a page that quietly stops being searchable.
- **A caller granted no source no longer out-reads a caller granted one.**
  `[]` was folded into "unscoped" — `normalizeSourceIds` in `core/insights.ts`
  and `core/synthesis/reads.ts`, the `?? []` plus length check in the keyword
  and vector arms, and `think`'s six gathers — so an empty grant read the whole
  brain across every insight and synthesis surface. Only `undefined` is
  unscoped now; an empty array keeps its predicate and matches no row. The
  layers where that contract does NOT yet hold end to end — the query cache
  key, cached hydration, the identifier arm, final hydration and `callThink` —
  are listed in `TODO.md` rather than left to be discovered.
- **Stripping a token's scopes no longer widens them.** A row recording an
  empty `scopes` array took the legacy NULL fallback and authenticated as
  `["read","write"]`, so revoking a token's access granted it instead. Only a
  row with no scopes recorded at all takes the fallback.
- **A trailing-slash trim no longer trips the super-linear-regex gate.**
  `publicOrigin` used `/\/+$/`, quadratic on a run of slashes followed by a
  non-match; it is a backward scan and one slice now. `make lint-ts` is back to
  0 on `main`.

## [memex-v1.126.2] — 2026-09-08

### Fixed
- **The admin-login resume pointed at `http://`.** With
  `MEMEX_OAUTH_REQUIRE_LOGIN=1`, an unauthenticated browser at `/authorize` is
  bounced to `/admin/login` with the authorize URL parked in `return_to` — and
  that URL was `req.url`, which behind a TLS terminator is the plain-http
  internal request this process actually receives. Signing in therefore sent the
  operator back to an `http://` address. Observed live on a Caddy install. The
  resume is built from `MEMEX_PUBLIC_URL` when declared, falling back to the
  request origin.

### Documentation
- **What `MEMEX_OAUTH_REQUIRE_LOGIN` actually costs.** `/admin/login` accepts
  exactly one credential — the operator bootstrap token — and a magic link
  minted from it grants a 7-day admin session; there is no per-user login. So
  with the flag on, a teammate can only complete a Claude connector flow by
  holding an operator session for the whole brain, which is worse than what the
  flag guards against. The multi-tenant runbook now says this, says the flag
  must be off for per-person connectors, and says why that is not a free-for-all
  (a code only reaches a registered `redirect_uri`, the exchange needs the
  client secret, DCR is off, and the tenant comes from the client row). It also
  records that `claude.ai` and `claude.com` are different origins to the
  redirect allow-list.


## [memex-v1.126.1] — 2026-09-08

### Fixed
- **A spent budget could destroy the write it refused.** `indexer.ts` embeds
  BEFORE it touches the database, deliberately, so a Bedrock outage cannot leave
  a half-written document. Once the cap started refusing paid calls at that same
  chokepoint, that guard also threw away the caller's text: `page_put` from an
  over-cap client failed outright and the note was gone. A refusal is policy, not
  an outage, and losing the note to enforce it is the wrong trade — a budget
  refusal now lands the chunk with a null vector (written, keyword-searchable,
  vectorised by `memex embed` once the day rolls over) and logs which document it
  happened to. Every OTHER embed failure still aborts before the write, as
  before; the test pins both halves.
- **Every paid call on an uncapped install paid for two aggregates.** The new
  ceiling called `checkClientBudget`, which computes the whole-day spend rollup
  BEFORE it reads the cap — so on the default configuration, where no client has
  a cap, each embedded chunk paid for two extra queries to learn that the check
  could not fire. The cap is read first now, and an uncapped client returns
  before the rollup runs.
- **`settleSpend`'s documentation said the opposite of its body.** The header
  still described appending the actual to `mcp_spend_log`, which is precisely
  the line a future reader would have restored the INSERT from — re-introducing
  the double count the previous release removed. Rewritten, and its now-unused
  `operation` parameter dropped. The stale rationale in `commands/bench.ts` (it
  claimed every ledger row is written with a NULL client) is corrected too.


## [memex-v1.126.0] — 2026-09-08

### Security
- **`add_tag` answered "does another tenant hold this slug?"** The page-existence
  probe `addTag` runs before it inserts (`core/tags.ts`) queried `pages` with no
  source filter, so its `page "<slug>" not found` error fired only when NO tenant
  held the slug. A scoped caller could therefore walk another tenant's namespace
  one call at a time — learning which slugs exist without ever being able to read
  one. The tag row itself was always stamped with the caller's own source, so
  nothing was written into the victim's data and `get_tags` never showed it
  across; the leak was the error, not the write. The probe is now scoped to the
  caller's source, which makes a foreign page and an absent page fail
  identically. An unscoped caller (local CLI, internal token) still matches the
  whole brain, as everywhere else.
- **`get_brain_identity` reported the whole brain to every tenant.** `brainIdentity`
  counted documents, chunks, embeddings, pages and sources with no source filter
  (`core/identity.ts`), so a scoped caller was told how much its neighbours hold
  — and two reads a day apart gave their write rate. Counts are now computed over
  the caller's read set, and `sources` counts the sources in that set that
  actually exist. Verified live on a two-tenant install before the fix: a tenant
  token was shown 839 documents across 4 sources.

  Two traps in the same function, both caught in review: an EMPTY grant must
  count nothing rather than fall through to the whole brain (the fail-closed
  path hands a one-element sentinel that names no real source, and a caller
  granted nothing is exactly the caller that must not be widened), and the
  source count has to come from the `sources` table rather than the length of
  the grant — otherwise a duplicated entry inflates it and the sentinel claims
  a tenant that does not exist.

### Fixed
- **A client's daily budget could not see most of what it spent.** `bookSpend`
  wrote every `mcp_spend_log` row with `client_id` NULL while `daySpendUsd` sums
  `WHERE client_id = $1`, so `oauth_clients.budget_usd_per_day` only ever counted
  the three ops whose handler echoes `spentUsd` back to `withClientSpend`
  (`think`, `extract_facts`, `relational_recall`). Everything else that costs
  money — search embeddings, intent classification, query expansion, rerank,
  skillify, friction-propose — was attributable and counted against nobody, so a
  cap could be set and quietly not bind.

  The calling client now rides an `AsyncLocalStorage` context opened once per
  dispatch (`runWithSpendClient` in `core/budget.ts`, wrapping `dispatchTool`),
  and `bookSpend` books against it. Threading an id through every leaf helper
  would have touched every signature between the MCP boundary and Bedrock, and
  the one helper that got missed would be the one booking to nobody; a
  request-scoped context attributes a helper added later without anyone having
  to remember to.

  **Two holes the first cut left open**, both found by an adversarial review of
  the change itself:

  - *Deferred work was billed to the wrong client.* `page_put` queues its fact
    extraction, and a queued job is pumped from ANOTHER job's `finally` — so it
    ran under whichever client happened to be on that continuation. A probe
    produced `jobA:A, jobB:A`: one tenant's extraction charged to the tenant
    whose job ran before it. `FactsQueue.enqueue` now binds the enqueueing
    client to the job.
  - *A cap counted but did not stop anything.* Only three ops reserve budget, so
    an exhausted client could keep calling `search` — whose embedding is paid —
    all day. The refusal now lives at `trackedInvoke`, the one chokepoint every
    paid call passes: a tool that spends nothing never reaches it and is never
    refused, and a failure of the accounting query itself ALLOWS the call, the
    same contract `bookSpend` keeps. The refusal is raised as a
    `budget_exhausted` operation error and re-thrown out of the search path's
    embed fallback: that fallback exists so a flaky embedder degrades to
    keyword-only, but a budget refusal is the operator's policy and must reach
    the caller rather than arriving as an empty result set.

  **Contract change:** `settleSpend` no longer writes its own ledger row. The
  underlying calls book themselves now, so logging the handler-reported total
  again would charge the same tokens twice. The reservation still records
  `actual_cents` for the audit trail. A client with no cap (`NULL`, the default,
  and every client on a single-tenant install) is unaffected — it was allowed
  before and is allowed now.

### Added
- **`memex auth set-budget <client_id> <usd-per-day|none>`.** The
  `budget_usd_per_day` column was read by every budget check but nothing could
  WRITE it outside of hand-editing the database, so a per-client cap was in
  practice unsettable. `none` clears it, which is also the default.


## [memex-v1.125.0] — 2026-09-08

### Security
- **`think` returned another tenant's note content.** Of the six evidence
  gathers in `core/synthesis/think.ts`, `gatherTrajectories` was the only one
  that never received the caller's read set, so `findTrajectory` ran unscoped and
  the anchor's whole-brain `entity_facts` + `timeline_events` — free text, not
  just row existence — were rendered into the synthesis prompt and answered back.
  Any scoped caller could name another tenant's slug as `anchor` and read their
  words. Reproduced against a live two-tenant install before the fix: the
  victim's marker came back in the attacker's answer while `find_trajectory`,
  `entity_recall` and `entity_facts` on the same slug correctly returned nothing.
  The gather now passes `sourceIds` like its five siblings.

  Note for anyone auditing the same family: `FindTrajectoryOptions.sourceIds`
  already existed — the plumbing was there and simply unused, which is why the
  fix is three lines and why nothing else had to change.

### Fixed
- **`make test` could not fail.** All three bash suites ended their EXIT trap
  with `[ "$FAIL" -eq 0 ]`, and the last command of an EXIT trap does not become
  the script's exit status — so a suite printing `PASS=8 FAIL=1` still exited 0.
  `make test` is a ship gate and CI runs it too, so both were reporting green on
  a red suite; only a human reading the `FAIL=` line would have noticed. The trap
  now exits explicitly and preserves a non-zero status from an early crash.
  Verified both directions: an injected failing case exits 1, the clean suite
  exits 0.
- **Fixture repos inherited the operator's commit signing.** `new_repo()` set
  `user.email`/`user.name` but not `commit.gpgsign`, so a bare `git commit` in a
  fixture blocked on the signing agent — dying outright where nobody can approve
  it, and stalling the suite for minutes where someone can. This was the actual
  cause of the one failing case in `audit.test.sh`, which now passes 9/0.
- **Every personal access token resolved to `admin`.** `verifyAccessToken`
  returned a hardcoded `["read","write","admin"]` for any `access_tokens` row and
  never read the row's `scopes` column — while both mint paths (`http/admin-api.ts`,
  `commands/auth.ts`) write `["read","write"]`. The per-op gate in `mcp/dispatch.ts`
  was therefore satisfied for the admin ops, including `purge_deleted_pages`,
  which hard-deletes rows past the soft-delete window. A token now gets the
  scopes its row records; a row with none falls back to `["read","write"]`, the
  same thing both mint paths write, and never to `admin`.

  **Behaviour change for operators, with a way through it.** Exactly one tool
  is `admin`-scoped — `purge_deleted_pages` (`mcp/operations.ts`) — so that is
  the whole blast radius for a remote token; read and write are untouched, and
  the local CLI is unscoped and unaffected. A token that genuinely needs it gets
  the scope recorded deliberately:

  ```
  memex auth permissions <name> set-scopes read,write,admin
  ```

  and `doctor` gained a `pat-scopes-recorded` check that names the live tokens
  recording no scopes, so an upgrade says this out loud once instead of leaving
  someone to discover it through a permission error.


## [memex-v1.124.0] — 2026-09-07

### Security
- **A tenant could wipe another tenant's search results through `index`.**
  `documents.id` hashes only the caller-supplied `source_path`, and those paths
  are predictable — a page mirrors to `page://<source>/<slug>`. A caller scoped
  to source B could name A's path, land on A's document row, and have the upsert
  delete and re-insert A's chunks from B's text. A's canonical page survived and
  B saw none of A's content, so this was not disclosure: it was silent
  destruction of the victim's retrieval. The victim's own search returned zero
  hits for their own note until they re-saved it. Reproduced end to end against
  a live two-tenant install, over the public `/mcp` ingress with real OAuth
  tokens, before the fix.

  `writeDocumentTransaction` now refuses a write whose target document is owned
  by a different source — the same ownership fence `putPage` has always applied
  to `pages`. Only a caller that NAMES a source is fenced; the local CLI reindex,
  the vault sweep and the cycle pass no source and keep the existing owner
  through the unchanged `COALESCE`, so re-indexing is untouched. Three
  regression tests cover the attack, a same-tenant re-index, and the unscoped
  writer; the first one fails on the pre-fix code.

  Known and NOT fixed here: `page_put` still answers `permission_denied` for a
  slug owned by another source and `ok` for a free one, so slugs remain
  enumerable across tenants. Closing that needs `pages.slug` to stop being a
  global primary key — a schema change, tracked in `TODO.md`.


### Fixed
- **A caddy install's ingress was invisible to every later compose command.**
  `bootstrap.sh` picks the compose file set (base + the Caddy overlay it writes
  to `/etc/<project>/compose.caddy.yml`) and then threw that choice away: nothing
  recorded it, so `deploy/deploy.sh`, a manual `docker compose`, and the ship
  loop in `CLAUDE.md` all resolved the base file alone. Two failure modes
  followed, both one keystroke away on a live host: `--remove-orphans` deletes
  the running Caddy — the ONLY route into an `ingress_mode=caddy` box — and a
  bare `up -d` starts the overlay-parked `cloudflared` with an empty tunnel
  token, restart-looping forever. Bootstrap now writes `COMPOSE_FILE` into
  `.env` in BOTH ingress modes (compose reads it out of the file passed to
  `--env-file`), `deploy.sh` expands that `:`-separated list into repeated `-f`
  flags, and the documented command no longer hand-passes `-f`.
- **`MEMEX_ADMIN_BOOTSTRAP` and `MEMEX_OAUTH_REQUIRE_LOGIN` survived only as
  hand edits.** Both had to be added to `/opt/<project>/.env` by hand, a file
  whose own header says every bootstrap run rewrites it — so the next
  re-bootstrap silently dropped them, and `/authorize` fell back to
  auto-approving every consent request with no operator in the loop. Bootstrap
  now reads `<prefix>/memex-admin-bootstrap` from Secrets Manager and, when it
  holds a value, writes both keys itself. The token goes into `.env` rather
  than `.secrets/memex.env` on purpose: `docker-compose.yml` lists it under
  `environment:`, and an `environment:` entry interpolating to empty overrides
  the same key from an `env_file`.
- **`MEMEX_RERANK_WINDOW` was silently discarded.** It is read by the hybrid
  arm and keyed into the query cache, but was missing from the compose
  environment allowlist — setting it in `.env` did nothing.
- **The shipped systemd units hardcoded `AWS_REGION=eu-west-1`** — the
  maintainer's own region, wrong for every other install, and `/var/log/memex`
  (where both units append) was never created, so they failed on first start.
  Region now comes from `EnvironmentFile=-/opt/memex/.env`; bootstrap creates
  the log directory. The units also `UnsetEnvironment=AWS_PROFILE`: that file
  carries `AWS_PROFILE=default` for the compose stack, but the matching
  `~/.aws/config` is written only for `ec2-user` — the units run as root, where
  that profile does not exist and every `aws` call would exit 253. Credentials
  come from the instance role via IMDS, so no profile is wanted there.
- **`scripts/rotate-memex-public-bearer.sh` hardcoded `-f docker-compose.yml`**
  when force-recreating the container, overriding `COMPOSE_FILE` and dropping a
  caddy install's ingress overlay from the resolved set.
- **The Cloudflare tunnel secret was created even for installs with no
  tunnel.** `ingress_mode = "caddy"` got an empty `<prefix>/cloudflared-tunnel-token`
  placeholder that nothing reads — an invitation to delete it by hand, which is
  what happened on one install, leaving live and state disagreeing. It is now
  `count`-gated on `ingress_mode == "cloudflare"`, with a `moved` block so a
  cloudflare install plans a state move rather than a destroy+create of a live
  token. On a caddy install the plan DESTROYS the placeholder; if it is already
  in scheduled-deletion limbo, `aws secretsmanager restore-secret` first or AWS
  rejects the call.

### Added
- **EFS backups.** `aws_efs_backup_policy` (new `efs_backup` variable, default
  on) turns on AWS Backup's daily EFS backups. RDS automated backups cover the
  corpus; the file system carries `config.json`, the identity files, the
  skillpack, the operator credentials dir and — on a caddy install — Caddy's
  ACME account key, and had no recovery point of any kind.
- **Ten serve-time env vars never reached the container.** `deploy/docker-compose.yml`
  passes an explicit allowlist, and `MEMEX_OAUTH_REQUIRE_LOGIN`, `MEMEX_ENABLE_DCR`,
  `MEMEX_ENABLE_DCR_INSECURE`, `MEMEX_ADMIN_BOOTSTRAP`, `MEMEX_HTTP_CORS_ORIGIN`,
  `MEMEX_MCP_RATE_LIMIT_PER_TOKEN_PER_MINUTE`, `MEMEX_JOB_TIMEOUT_MS`,
  `MEMEX_HNSW_ZOMBIE_SWEEP`, `MEMEX_MAX_BODY_BYTES` and `MEMEX_INGEST_MAX_BYTES`
  were all missing from it — set any of them in `.env` and it is silently
  dropped, exactly the failure the file's own comment warns about. The visible
  symptom is a documented flag that appears to do nothing: the consent gate
  cannot be turned on, and the admin credential is regenerated on every restart
  because the one you configured never arrived. A new test pins the auth-related
  names against the allowlist; it does not discover future additions on its own.
- **Admin magic links pointed at `http://` behind a TLS-terminating proxy.**
  The OAuth discovery document resolved `MEMEX_PUBLIC_URL` on its own, but
  `runServe()` never set `serverOpts.publicUrl`, so
  `/admin/api/issue-magic-link` fell back to the request host — plain HTTP when
  Caddy or a tunnel terminates TLS. The link then lands on a plaintext hop, and
  where the proxy answers port 80 with a redirect rather than the app (or does
  not listen on 80 at all) the operator cannot sign in.
  `scripts/bootstrap.sh` and `scripts/init.sh` now emit `MEMEX_PUBLIC_URL` into
  the generated `.env` — bootstrap rewrites that file on every run, so a
  hand-added value did not survive the next bootstrap or an instance
  replacement. It stays empty when no domain is configured, preserving the
  request-host fallback.
- **The instance could be created before its dependencies existed.**
  `aws_instance.memex` declared no dependency on the EFS mount targets, so
  terraform was free to create the host first; `mount -t efs` then failed to
  resolve `<fs-id>.efs.<region>.amazonaws.com`, bootstrap exhausted its retries,
  and cloud-init reported a failed run on an otherwise healthy stack. The same
  race existed for the S3-hosted bootstrap script (fetched by an unretried
  `aws s3 cp`), the IAM policies its first calls need, and the secret *versions* —
  without the Postgres URL version, fetch-secrets reads an empty secret and the
  brain comes up on PGLite instead of RDS. All are now explicit `depends_on`.
  Ordering inside the boot itself (EIP association, endpoint reachability) is
  unchanged and still relies on bootstrap's own retries.

## [memex-v1.123.0] — 2026-08-24

### Changed
- **`bedrock_model_id` now defaults to what the brain actually runs.** The
  terraform variable defaulted to Nova 2 Lite while the code has been pinned
  to Haiku 4.5 (EU profile) all along — the variable only feeds the
  informational `bedrock_model` output, so the output lied about the deployed
  model. Default flipped to `eu.anthropic.claude-haiku-4-5-20251001` and the
  description now says plainly that the variable is informational.

### Fixed
- **The admin session cookie is scoped `Path=/`, so `/authorize` can see it.**
  It was `Path=/admin`, and a browser never sends such a cookie to
  `/authorize` (RFC 6265 §5.1.4) — the endpoint that asks `requireAdmin`
  whether an operator is signed in. Under `MEMEX_OAUTH_REQUIRE_LOGIN=1` that
  made the operator-gated flow unfinishable: every visit bounced to the login,
  no matter how many times you signed in. A browser still holding the old
  cookie would have been locked out of the dashboard entirely — the more
  specific path is sent first and shadowed the live value — so signing in now
  expires the `/admin`-scoped one in the same response, and a session check
  accepts any live cookie the browser carries rather than only the first.
- **An OAuth connect survives the sign-in it is interrupted by — and now asks
  before it completes.** With `MEMEX_OAUTH_REQUIRE_LOGIN=1`, `/authorize`
  bounces an unauthenticated browser to `/admin/login?return_to=…`, and nothing
  downstream read that parameter: a "Connect" from ChatGPT or Claude Desktop
  ended on the admin dashboard with no code issued. The login route parks the
  target in a short-lived `memex_return_to` cookie, and the dashboard shows it
  as a confirmation — which callback origin would receive the code, which
  client asked, which scope it would actually be granted (an omitted `scope`
  grants the client's whole registered scope, so the panel shows that rather
  than the empty query value).
  Consent is enforced by the server, not by the panel. `/authorize` now demands
  a one-time `memex_approval` nonce, minted by the operator's click and bound
  to that exact request's client, callback, PKCE challenge, scope, state and
  `resource`; a live admin session alone no longer mints a code, so neither a
  planted `return_to` cookie (it is `SameSite=Lax`, so a cross-site page can
  set one) nor a same-site navigation from a sibling subdomain can complete an
  authorization in silence. The click also quotes back the handle the panel
  rendered, so a request swapped into the cookie after it was displayed is
  refused rather than approved, and both new endpoints turn away a browser POST
  that is not same-origin. "Not now" retires the parked request; signing out
  everywhere drops pending approvals. Only `pathname + search` is kept and only
  for `/authorize`, so every navigation stays on this origin.
- **`MEMEX_OAUTH_REQUIRE_LOGIN=1` with no admin surface no longer auto-approves.**
  The flag selected the operator gate only when `MEMEX_ADMIN_BOOTSTRAP` was
  also set; without it the server fell back to auto-approval — the exact
  posture the flag exists to prevent. It now refuses every authorization and
  says so at startup.

- **DEPLOYMENT.md no longer sends you to a console page that does not exist.**
  The prerequisites still said "Bedrock console → Model access, enable…" —
  that page is gone: Bedrock model access is enabled by default now, and the
  only remaining gate for Anthropic models is the one-time per-account
  use-case form (`aws bedrock put-use-case-for-model-access`, or the model
  catalog in the console). The section now documents the current flow, the
  exact failure message you see before the form is submitted, and the
  `get-foundation-model-availability` check that proves the gate is open.

## [memex-v1.122.0] — 2026-08-15

### Added
- **The brain now has numbers for what an agent actually experiences, not just
  for retrieval.** `eval-probe` graded search — hit rate and rank over a golden
  query set — and said nothing about the behaviours an MCP client meets:
  whether volunteered context is precise, whether a decision written in one
  session survives into a later one through a *different* client, and whether
  the conversation→memory write-back keeps the facts it claims. `memex bench`
  scores all of it. Every rate is paired with the term that stops it being
  gamed: recall next to a false-fire rate so "always inject" cannot win, and
  continuity recall next to a leak rate so "return everything to everyone"
  cannot either — which is why the corpus includes a public-ingress identity,
  making the scope fence a graded surface rather than an assumed one.
  It runs on the shipped code paths with only the raw model text stubbed, so it
  grades the pipeline rather than a reimplementation of it.
  On cost, the honest version: the run measures its own spend rather than
  asserting zero, and the first live run proved why that was the right way
  round. It is free where insert-time fact dedup is off — which is CI, the test
  suite, and the default — and books four embedding calls, $0.0018, on a host
  that has dedup enabled, because the fact-write path embeds each fact to find
  its neighbours and only the extractor was stubbed. The run says so loudly
  instead of quietly billing: `4 paid model call(s) were booked during a stub
  run — the arm that made them is not stubbed`. Closing that means threading an
  embed seam beside the existing `sonnetFn` one; it is tracked rather than
  rushed, because the fix lands in the path that decides whether a fact
  collapses into an existing one.
  Deliberately absent in this first cut: no trend table, because a table with no
  reader and no doctor check is a table that is only ever written to; and no
  live-model mode, because a score that cannot be pinned cannot gate anything.
- **Fixture isolation in the bench harness was incomplete, and it is now
  proved rather than asserted.** The reset truncated three tables and leaned on
  CASCADE for the rest, with a comment claiming that covered chunks. It did not:
  `chunks` hangs off `documents`, and `documents` does not hang off `pages` at
  all, so documents, chunks, entities and entity facts all survived into the
  next fixture. Nothing leaked yet only because the one shipped corpus writes
  pages alone. The list is explicit now, derived from the actual foreign-key
  graph rather than from belief, and a replay demonstrates the old behaviour
  leaving a fact row behind.
- **The typechecker now covers the tests too, and the exclusion is gone.** The
  gate shipped scoped to `src/` because `tests/` still carried 59 errors, almost
  all `noUncheckedIndexedAccess` on array reads. Those are closed, so
  `tsconfig.src.json` is deleted and `bun run typecheck` is the whole package —
  there is no longer a second command reporting a backlog nobody watches. The
  fix for an unchecked index is an assertion that the element exists, not an
  optional chain: `facts[0]?.claim_metric` compiles and hides the case where the
  array came back empty. One test was doing exactly that — indexing a result it
  never proved non-empty, with both assertions `toBeUndefined()`, so it would
  have passed just as happily had the parser returned nothing. It now asserts
  the length first.

### Changed
- **`TODO.md` carries the work, not the research behind it.** The file had grown
  to 4038 lines, most of it audit transcripts — findings, the refutation log
  that killed a third of them, and citations into trees that are not this one.
  None of that is actionable and none of it belongs in a public backlog. What
  remains is the work itself: open items, the decisions behind each deferral,
  and where in this repo each one lands. Doc comments picked up the same trim —
  a few carried a build-wave label that meant nothing outside the session that
  coined it.

### Fixed
- **Seven text scans were quadratic on input the daemon accepts, and one of
  them could hold it for minutes.** memex runs regexes over note bodies, chat
  logs and search queries it did not write, so a pattern whose cost squares is
  an availability bug, not a style nit. The worst: the wikilink extractor took
  243 seconds on a 1 MB body of `[[a|`, on a path that does not cap body
  length; the gazetteer mask extrapolated to ~14 minutes at its own 1 MB cap;
  the prose sanity check took 56 seconds inside the window where it runs on the
  full body. All seven are bounded now — `extractWikilinks` does that same 1 MB
  in 772 ms, the gazetteer in 1.2 s — and each carries a linearity test with a
  loose ceiling, so a slow CI box cannot fake a pass and a regression cannot
  hide.
  The bounds are taken from constants that already exist rather than invented:
  a wikilink target is capped at 256 because a page slug is, so a longer target
  could never have resolved to a page.
  Two weaker fixes were tried first and measured as still quadratic, which is
  worth recording: making the runs atomic does nothing here, because the cost
  is the forward scan itself, not the give-back. When a negated class does not
  exclude the characters the input is built from, the run walks to the end of
  the body from every start position, and only a length bound stops it.
  Found by widening a previous measurement from 8 patterns to 48 and driving
  the real exported functions instead of the bare regexes. That distinction is
  the whole finding: the same widening also cleared five sites that looked
  quadratic in isolation but are unreachable through the real call path.

## [memex-v1.121.0] — 2026-08-13

### Added
- **Doctor checks say when they could not run.** The verdict was binary, so a
  check that THREW rendered byte-identical to one that passed — eight catch
  blocks pushed `ok: true` with the error text as the detail, and the MCP
  surface repeated it. Checks now carry `status: "ok" | "warn" | "fail"` beside
  `ok`, using the vocabulary the cycle runner already defined rather than a new
  one, and the report rolls up to the worst. `ok` stays the exit-code driver: a
  warn must not red a cron probe on a brain that is serving fine. Two states
  that were silently green — never cycled, and a future timestamp meaning clock
  skew — are warns now. A static guard fails the build if any catch path
  reports a pass.
- **Every paid model call books a row.** Eight independent Bedrock invoke sites
  each built their own command, three of them bypassing the budget tracker
  entirely, and the ledger had exactly one row for all time because only the MCP
  settle path wrote to it. All eight now pass through one chokepoint carrying an
  operation label, and usage is recorded in a `finally` so a call that threw is
  still billed — a failed paid call costs real money and used to book nothing.
  Embeddings get their own price axis instead of being priced as chat, and
  prompt-cache tokens are charged at their real rates rather than as plain
  input. No ceiling moved: this is accounting, not enforcement. A ledger write
  that fails is logged and swallowed, the way telemetry already behaves.
- **A query can find a page by its name.** The keyword arm ranks chunk text; a
  page whose proper noun appears only in its title was invisible to it, and the
  title and slug boosts run after fusion — boosts with nothing to boost. Pages
  named by a query now enter the candidate set. The other half of that eval miss
  is recorded, not papered over: for question-shaped queries the keyword arm
  returns nothing at all because every term is ANDed, and the measured remedy
  (an OR fallback) costs more precision than it buys.

### Fixed
- **A credential is required on both ingresses.** Authentication used to hinge
  on a guess about how the request arrived: no `Cf-Connecting-Ip` meant
  "internal", and internal meant allowed without the Authorization header being
  read at all. Writes survived that because a separate internal-token check
  followed, but every read tool was reachable with no credential. The ingress
  classification still decides redaction and rate-limit keying — it no longer
  decides whether a credential is needed. Pre-credential routes (`/health`,
  OAuth discovery, the token endpoints) are exempt on both ingresses, so the
  container healthcheck and the discovery flow keep working. The escape hatch
  is unchanged: with no internal token configured, the legacy fall-through still
  allows, and boot still says so loudly.
- **Every failed authentication attempt is metered.** The pre-auth throttle
  skipped exactly the caller it existed to stop: with no trusted client IP the
  key was null, the gate never tripped, and the failure was never charged — an
  unmetered brute-force channel costing two database round-trips per attempt.
  Keys now fall back from trusted IP to socket address to one shared bucket,
  which gets its own wider but finite ceiling so one unattributable sprayer
  cannot starve another.
- **Restating a fact no longer mints a duplicate.** With on-write extraction
  enabled, every re-save of a page re-inserted the same claims verbatim; the
  ledger only ever grew. An identical claim about the same entity, from the same
  source and writer, now refreshes the row on file. Identity is the tuple
  consolidation already used, so the two agree instead of each having their own
  notion of "the same claim".
- **A claim always ages, and always names a writer.** Consolidated takes and
  fence rows landed with a blank `kind`, which decay cannot see — so a take
  stayed at full strength forever while every member fact beneath it decayed.
  Provenance was enforced on one tool rather than on the write path, so rows
  kept arriving with a NULL writer. Both invariants now hold where every caller
  passes, and migration 100 backfills the rows written before they did: a blank
  kind becomes `belief`, an unnamed writer becomes `unattributed`. It touches
  only NULL cells, so a re-run is a no-op, and it deletes nothing — collapsing
  the duplicates already on file is an operator's call, not a migration's.
- **The CLI flag vocabulary is per command.** One global set meant `memex doctor
  --remediate` was rejected as unknown — the entire self-heal surface was
  unreachable — while `memex reindex --stale` was accepted and silently ignored.
  Each command now declares what it reads. A per-command `--help` short-circuits
  before validation, so `memex watch --help` reaches its help text instead of an
  argument error, and a flag that takes a value and is given none is an error
  naming the flag.
- **Tree-sitter trees are given back.** Every swept file leaked one tree plus one
  per symbol into the Emscripten heap for the process lifetime; a boot sweep over
  a few thousand files leaked tens of thousands. Parsing now runs through a
  helper that releases in a `finally`, so a throw cannot skip it.
- **The grammar check uses the grammars.** It compared blob bytes against a
  manifest generated from those same blobs, which can only ever confirm the blobs
  are the blobs — during the incident it was green while every shell file threw.
  It now loads each grammar and parses a probe. That costs ~109 MB resident
  (measured), which the old check deliberately avoided; it is paid once per
  process, and a code sweep links the same grammars anyway.
- **Truncation is visible on both model tiers.** The stop reason rode only the
  reasoning-tier transport, so every utility-tier call parsing structured output
  was truncation-blind and could not be fixed at its call site. An event-dense
  page whose JSON array was cut reported zero events, booked the spend, and
  flagged nothing. Both transports now carry it, and the calls that lost work
  retry with more room — within their existing USD budget, reporting the
  truncation rather than returning a partial result as if complete.
- **`entity_recall`'s token budget is a cap.** The page arm did not enforce it,
  and the split across arms was fixed, so an entity that is all facts — the
  common shape — returned at most half the answer the caller paid for while the
  page and timeline allocations sat unused. Unused allocation now flows to the
  arms that have content.
- **Concept-shape detection stopped firing on entity lookups.** The cue bank had
  no suppressors, so "overview of Acme Corp" was simultaneously classified as an
  entity lookup and flagged as possibly a partial set — a wasted round-trip and
  unfounded doubt about a complete answer. A word-count floor and an
  exact-identifier anti-signal now run first, and the two cues that collided with
  our own entity bank were narrowed.
- **The search token budget is a ceiling again.** It truncated the overflowing
  hit and kept it, with a floor that still emitted the whole title plus a token
  of body — a 400-character title under a 50-token budget returned 102 tokens.
  Whole items only now: what does not fit is dropped and counted, and a first
  item that alone exceeds the budget yields an empty result, because the caller
  asked for a hard cap.
- **The PGLite lock stopped handing the directory to whoever asked second.**
  It treated anything it could not parse as stale and took over: an unreadable
  file, a truncated pid line, and the zero-byte window between `wx` creating the
  lock and the owner writing its pid into it all read as "nobody holds this".
  Two starts racing was enough — the second read the first's half-written lock
  as garbage and stole it, which is precisely the two-writer corruption the lock
  was shipped to prevent. A file that exists but names no readable owner is now
  refused, not cleared. Separately, a process probe that failed with anything
  other than "no such process" was counted as dead; only that one verdict means
  death now, because a false "dead" reaps a live writer while a false "alive"
  merely refuses a start the operator can see. The probe is injectable so the
  unknown-errno branch is testable at all, and the test that asserted the old
  take-it-over behaviour is rewritten with the reason it was wrong.

- **Every surface that answers "what am I running" now answers with the build.**
  The previous release pointed `/health` at the build stamp and stopped there —
  but MCP is the only contract this brain has, and the four surfaces an agent
  actually reaches were left on `package.json`, which is pinned at `0.1.0` by
  design. `get_brain_identity`, `get_status_snapshot`, the advisor report and
  `doctor` all reported that constant while the container ran a tagged build.
  Nine call sites now read the one stamp. The advisor's version-drift collector
  needed both of its sides moved together: changing only the reported version
  would have made it cry drift on every call. Three tests asserted the version
  matched `\d+.\d+.\d+`, which held on a constant that could never change —
  they now pin the stamp and assert it is not the package constant.
- **Three regex slips.** A `timeout` alternative already covered by the
  `timed?\s?out` beside it, `round` listed twice in one alternation, and a
  module imported on three separate lines. None changed behaviour; all three
  were found by running a linter over the source for the first time.

### Added
- **The TypeScript is typechecked now.** Every other language in the repo had a
  static gate — `shellcheck` for the shell, `fmt`/`validate` for Terraform, a
  guard script for the migrations — while the 74k lines the product is actually
  written in had none. `tsc` had never been run here at all; its first run
  reported 61 errors, and one of them was a live defect (see the doctor fix
  below). `make typecheck` and a CI step now gate `src/`, which is clean. The
  49 remaining errors all sit under `tests/` and are tracked in `TODO.md`;
  `bun run typecheck:all` reports the count so it is a number to watch fall
  rather than a silent exclusion.
- **`deploy/deploy.sh` stamps the image and then proves it.** The build arg,
  the Dockerfile `ENV`, `version.ts` and the `/health` payload were wired end to
  end, but nothing ever supplied the value — `MEMEX_VERSION` was absent from the
  host environment, so compose fell through to its `dev` default and every image
  ever built carried that stamp. The script computes it from `git describe`,
  builds, waits for healthy, and refuses to succeed unless the running container
  reports back the same stamp. A container that comes up healthy while still
  serving the previous image is the failure a deploy check exists to catch, and
  the one a constant version string cannot.

### Fixed
- **`/health` reported a version that could never change.** The field was
  `package.json`'s version, which is pinned at `0.1.0` on purpose — the build
  stamp lives in `MEMEX_VERSION` and is baked into the image. So the one
  externally-visible version surface answered `0.1.0` for every image ever
  built, and a deploy check reading it could not tell a fresh container from a
  six-month-old one. It now reports the build stamp. The existing test asserted
  only `typeof version === "string"`, which passed throughout.
- **The doctor's engine check said nothing about the engine on Postgres.** Its
  detail read `path` straight off the `DatabaseConfig` union; that field exists
  only on the PGLite variant, so on a Postgres brain — which is what runs in
  production — it serialised as `undefined` and vanished from the report. The
  branch now lives in a small exported function, because a test driving
  `doctor` can only ever exercise the PGLite side without a live Postgres, and
  the bug was on the other one. Found by running `tsc` over the codebase for
  the first time.

## [memex-v1.120.0] — 2026-08-12

### Added
- **The advisor says when takes are being written faster than they can ever be
  graded.** `propose-takes` writes on every synthesis tick, but `grade-takes`
  only considers takes past `MEMEX_GRADE_MIN_AGE_DAYS` — 182 by default,
  because a claim about the future needs time to come true before judging it
  means anything. On a brain younger than that bar the paid producer runs
  nightly and the grader selects nothing, reporting a clean phase with zero
  grades written — indistinguishable from "there was nothing new to grade".
  The finding names how many takes are waiting and when the oldest reaches the
  bar. It fires only when the bar is the sole blocker: a brain with no takes,
  or one where at least one take is already mature, stays silent.

## [memex-v1.119.1] — 2026-08-12

### Fixed
- **A retrieval-quality probe that measured nothing reported as one that
  passed.** The nightly probe replays `eval_queries`; with none registered it
  scores 0/0 and records the run under `ok:true`, and `doctor` rendered that as
  `mean_rr=0.000 hit_rate=0.000 (scored 0/0)` — a run that measured nothing,
  filed as a run that came back clean. Forty consecutive nights had recorded it
  on the live brain without anything saying so. `doctor` now names the empty
  eval set instead of printing zeros, and the advisor carries a `eval_set_empty`
  finding with the streak length and the command that registers a query. The
  streak resets on `total_queries`, not `scored`: a probe that replayed queries
  and matched none did measure — that is a retrieval problem, and a different
  finding from having no eval set at all.

## [memex-v1.119.0] — 2026-08-12

### Added
- **A benchmark for what the brain volunteers.** The retrieval eval answers
  "when asked, does search find it?"; nothing answered what an agent actually
  experiences — when nobody asked, did the brain offer the right pages, and did
  it stay quiet when it had nothing to say. Six labelled conversations, replayed
  through the real push path, scored for precision, recall, miss rate and
  false-fire rate. The last exists so the others cannot be gamed by volunteering
  everything; an unmeasured rate reports as `n/a`, never as a passing zero. It
  already recorded two blind spots in entity extraction as expected misses: an
  all-lowercase mention yields nothing, and a sentence-opening "Did Dana ever
  hear back" is read as the candidate "Did Dana".

## [memex-v1.118.0] — 2026-08-11

### Added
- **`memex page-retype` corrects the type of many pages at once.** `pages.type`
  decides which enrichment paths see a page, so one that should be `person` but
  landed as `note` quietly drops out of several reads — and the only remedy was
  issuing the writes one at a time with no preview. Preview is the default;
  `--apply` performs it. It does NOT touch `updated_at` (that is behavioural
  state — the stale-salient anomaly, the recency-biased salience rank and
  `get_recent_transcripts` all read it) and writes no page-version row (a type
  change is not a body edit); the operation is recorded as a single `ingest_log`
  row instead. It refuses based on the rows it matched rather than the arguments
  it was given, and refuses retyping *into* a fenced type outright.

### Changed
- **`recall` says what it is.** Its description now states plainly that it reads
  ONE fact by id and names the tools that search — an agent reaching for it
  expecting a search was a routing problem, and descriptions are what route.

## [memex-v1.117.0] — 2026-08-11

### Added
- **PGLite says why it would not open.** The engine adapter had no error
  handling at all, so a refusal reached the operator as whatever Emscripten
  threw — usually a bare `Aborted()`. Failures now carry a named cause and a
  next step, and `memex doctor` inspects the data directory with plain
  filesystem calls (pid file, control-file size, `PG_VERSION`, WAL segment
  count) — a diagnosis you can only get by opening the thing that will not open
  is no diagnosis.

### Changed
- **A second process is refused a PGLite data directory.** Two processes on one
  directory is how it gets corrupted; the guard takes over a lock whose owner is
  dead, verifies ownership before releasing, refuses a second handle in the same
  process, and fails closed if it cannot place a lock at all — with
  `MEMEX_PGLITE_NO_LOCK=1` as the deliberate way out. **This changes behaviour:**
  a CLI command run against a running daemon's PGLite directory is now refused.
  The database-level lock it used to rely on required both processes to open the
  database, which is the corruption itself — safe on Postgres, never safe on
  PGLite. Production runs Postgres and is unaffected.

## [memex-v1.116.0] — 2026-08-11

### Added
- **`entity_recall` takes one token budget for the whole answer.** It returns a
  page, facts and a timeline together, and nothing could cap them together — so
  a caller working to a context budget had to guess the split, fetch, measure
  and call again. Pass `token_budget` and the split is decided server-side, with
  whatever one arm does not use flowing to the others. The response carries a
  `budget` report of what was dropped or truncated, so a partial answer is never
  mistaken for a complete one. Each row is charged as it is serialized, not by
  its headline text, and the budget is applied after redaction so the counts
  describe what you can actually see.
- **Response shapes are pinned.** `MEMEX_RESPONSE_VERSION` (reported at
  `initialize`) plus a registry of the top-level keys each covered tool returns.
  The input side has been generated from one contract and frozen against a
  snapshot for a while; the output side had nothing, so a renamed key would have
  shipped silently and a client would have met it in production. The registry
  states its own scope — it covers the registered tools, not the whole surface —
  and a conformance test drives each one for real.

## [memex-v1.115.0] — 2026-08-11

### Added
- **`stats` reports how the corpus is typed.** `page_put` permits an ad-hoc
  type and the brain's own writers use several that are not declared, but
  nothing counted the result — so a typo (`peson` for `person`) or a writer
  drifting to a new label stayed invisible until someone noticed a page missing
  from a type-filtered read. The breakdown now ships with the types nobody
  declared and how many pages sit under them. It counts; it does not reject.

### Changed
- **The orphan count stops counting pages the brain wrote for itself.**
  Synthesis output, drift reports and think drafts are orphans by design, and
  once they dominate the number it stops being read — 283 of 382 orphans on the
  maintainer's brain were synthesis page mirrors. The rule is provenance, not
  namespace: a page is skipped when its current version was written by one of
  the brain's own page writers. Excluding `atoms/` and `concepts/` by slug would
  have been simpler and wrong — those are ordinary namespaces, so an authored,
  genuinely unlinked page there would have vanished from the report meant to
  surface it. A page the brain merely *edited* (enrichment) still belongs to its
  author and is still reported, and a remote caller cannot stamp itself with a
  reserved writer to hide its own page. Two env keys tune it per brain:
  `MEMEX_ORPHAN_EXCLUDE_WRITERS` replaces the list,
  `MEMEX_ORPHAN_EXCLUDE_EXTRA` appends; setting the first to empty counts
  everything.

## [memex-v1.114.0] — 2026-08-11

### Added
- **Every fact now says where it came from.** An unattributed fact cannot be
  audited, aged against its origin, or weighed during synthesis. `add_fact`
  still accepts `source_slug` / `source_chunk_id` / `written_by`; a caller that
  supplies none is now credited to its own identity rather than landing
  anonymous. A public caller cannot set `written_by` at all — that is the audit
  field, and an anonymous writer claiming `operator` would launder its own
  writes.

### Security
- **`written_by` is no longer returned to public readers.** With every
  unattributed write now credited to its caller, returning the field would hand
  an anonymous reader a roster of the brain's writers — for rows whose fact text
  they cannot read anyway.

### Fixed
- **A failed page→search mirror leaves a durable trace.** The caller saw
  `search_indexed: false` and the maintenance cycle reconciled later, but
  nothing outlived the request, so a page that quietly stayed unsearchable was
  invisible afterwards. It now writes an `ingest_log` row naming the page and
  the error. The page write itself still succeeds — it is already committed to
  the canonical store.

## [memex-v1.113.1] — 2026-08-11

### Fixed
- **The set-shaped hint no longer points at a door the caller cannot open.** It
  named `query`, which the public ingress forbids outright, and promised that
  `query` expands the question — while `query` inherits the same expansion
  setting, so under the exact configuration that triggers the hint it would have
  changed nothing. It also read the process-wide expansion setting rather than
  the one resolved for that call, so an operator passing `mode` got the hint
  backwards in both directions. It now reads the resolved value, names
  `expand: true` explicitly, and on the public path keeps the partial-results
  warning without naming an unreachable tool.
- **Two advisor findings stopped naming a fix that fixes something else.** The
  islanded-pages and dead-links findings had their `fix_command` corrected once
  already this release; the replacements were wrong in a subtler way. Every
  candidate command measures an adjacent but different set — `find_orphans`
  ignores outbound links and dead sources, `memex reconcile-links` compares
  wikilink entities against documents. Both findings now carry no fix_command
  and state the counted condition in `detail` instead, so nobody is sent
  somewhere that reports success while the condition stands.

## [memex-v1.113.0] — 2026-08-11

### Added
- **A set-shaped question now says so.** "All the companies working on X",
  "what are the different approaches to Y" — `search` answers those with a
  plausible non-empty list, and query expansion is off in two of the three
  search modes, so the caller has no way to tell the list is partial. `search`
  now returns an advisory `hint` pointing at `query` when the question reads as
  set-shaped and expansion is in fact off. The hits are unchanged; only the
  silence about their completeness is.

### Fixed
- **The advisor no longer sends you to a command that does not do the job.**
  The dead-link finding pointed at `memex doctor`, which has no dead-link check
  — following the advice printed `ok:true` while the links stayed broken. The
  islanded-pages finding pointed at `memex orphans`, which purges orphaned
  database rows and has nothing to do with pages. They now name
  `memex reconcile-links` and the `find_orphans` tool, and a test checks that
  every command an advisor finding names actually exists.

## [memex-v1.112.1] — 2026-08-11

### Fixed
- **`lint --dry-run`, `migrate-engine --dry-run` and `quarantine scan --apply`
  work again.** 1.112.0's new safety-flag guard carried a hand-written list of
  which commands honour `--dry-run`, `--apply` and `--fix`, and that list was
  wrong in both directions: it refused three invocations that were real, and it
  vouched for commands that never read the flag, so the guard was asleep exactly
  where it was supposed to be awake. The list is now checked against the command
  switch itself by a test, which fails the moment the two disagree.

## [memex-v1.112.0] — 2026-08-11

### Changed
- **The CLI now refuses flags it does not define.** Previously an unknown flag
  was collected and ignored. A script passing a flag memex never had will now
  fail instead of running without it — which is the point, but it is a
  behaviour change worth knowing before upgrading.

### Fixed
- **A cut-off answer is retried with more room, not the same room.** Every paid
  call picks an output cap, and Bedrock says when it hit that cap — but only the
  fact extractor was listening. `think` was the worst case: its retry replayed
  the identical prompt at the identical cap, and since these calls run at
  temperature 0, a truncated answer truncated again in the same place. Its
  default cap was also 1500 tokens for a structured JSON answer spanning up to
  12 pages and 20 takes, which cannot close — and an unclosed answer is thrown
  away whole, with the money already spent. The default is now 4000
  (`MEMEX_THINK_OUTPUT_TOKENS`), and a truncated call is retried once at double
  the cap when the budget covers it, across `think`, the graph rerank, the
  relational fallback, reflections, patterns, drift, enrich-thin and the
  contradiction judge.
- **A misspelled flag no longer runs the command anyway.** `memex embed
  --dry-runn` dropped the flag and started a real, paid backfill; every unknown
  flag did the same, and the fallback is always the mutating or paid path. The
  CLI now refuses a flag it does not define and suggests the intended one. It
  also refuses a correctly spelled safety flag on a command that would ignore
  it — `--dry-run` reading as "preview" while the command mutates is the worse
  failure.
- **`--help` on a subcommand prints help.** `memex search --help` answered
  "`<query>` is required", and `jobs` and `auth` likewise demanded arguments
  from someone asking what the arguments are.
- **The search token budget counts the title it returns.** The cap was measured
  against body text only, while the title ships with every hit — so a budget
  the caller asked for as a hard guarantee was quietly overshot.

## [memex-v1.111.1] — 2026-08-11

### Fixed
- **Facts written in the same millisecond no longer come back in an arbitrary
  order.** `written_at` is `DEFAULT NOW()` at millisecond resolution, so a burst
  of writes ties, and every `listFacts` ordering ended on that column with no
  further tiebreak — the "most recent fact" an agent read back was then whichever
  row the scan happened to produce. All three orderings (recency, confidence,
  semantic) now end in `id DESC`.

### Changed
- **The full local test run is sharded, by the same script CI uses.** Running all
  324 test files in one `bun test` process exhausts the PGLite WASM heaps —
  they only grow, even across `storage.close()` — so the run dies inside
  `pg_initdb` and reports hundreds of failures that have nothing to do with the
  code. The sharding loop moved out of the CI workflow into
  `deploy/memex/scripts/test-sharded.sh` (`bun run test:sharded`), so the local
  ship gate and CI cannot drift apart. CI behaviour is unchanged.

### Tests
- **The doctor category test had gone stale.** `code-grammars` shipped as a real
  check in 1.109.0 but was never added to the test's hard-coded union, so the
  suite had a standing failure that the broken full-suite run hid.

## [memex-v1.111.0] — 2026-08-10

### Security
- **A junk bearer no longer costs two database lookups.** An unverified token
  went straight to the OAuth verifier, and because the guard had already refused
  the request the in-handler rate limiter never fired on that path — so the
  brute-force route was the one route with no limiter at all. Failed
  verifications are now metered before the lookup, on the `/mcp` path only; the
  internal ingest path is deliberately left alone, because every docker-bridge
  peer shares one bucket there and a throttle would trade an unauthenticated-load
  risk for a self-inflicted internal lockout.
- **Rate-limit buckets are no longer shared by the whole internet.** The OAuth
  endpoints keyed on the socket address, which behind the tunnel is the proxy —
  one 10/min bucket for every caller. All header-keyed limiters now share one
  trust model: `Cf-Connecting-Ip` always, `X-Forwarded-For` / `X-Real-IP` only
  under the new `MEMEX_HTTP_TRUST_PROXY=1`, and an unattributable caller is not
  metered at all rather than being given a spoofable identity.
- **`auth rescope-client` can set and clear the slug write fence.** A fence could
  only be applied at registration, so narrowing an existing client's write scope
  meant revoking and re-registering it.

### Fixed
- **A remote agent can read back the fact it just wrote.** `add_fact` is
  reachable over the public write surface, facts default to `visibility:private`,
  and the reader floors every scoped caller to `world` — so an agent's own writes
  were invisible to it. `add_fact` now accepts `visibility` explicitly.

### Added
- **A USD ceiling on concept synthesis.** The phase had a call-count cap
  (`maxConcepts`), which is not a spend bound — 30 calls cost whatever 30 calls
  cost, and nothing stopped it spending against a model with no pricing entry.
  It now uses the existing budget tracker: the ceiling defaults ON
  (`MEMEX_CONCEPTS_BUDGET_USD`, default $0.50 — far above what a healthy run
  reaches), the pre-call estimate is measured from the prompt actually built
  rather than guessed, actual spend is recorded after each call, and one
  exhausted budget stops every later paid call instead of letting an unpriced
  model repeat itself. Concepts that miss out keep their deterministic
  narrative, so the run still completes.

## [memex-v1.110.0] — 2026-08-10

### Fixed
- **A boolean CLI flag no longer eats the argument after it.** `memex embed
  --dry-run <slug>` lost both the slug and the dry-run and started a real, paid
  whole-corpus backfill; `memex search --k=5 hello` searched with the default k
  and no search term, because `--key=value` arrived as one token and was never
  split. Flags are now classified by name, not by position, and `--key=value` is
  split on the first `=`. A bare `--flag=` (an unset shell variable) is refused
  rather than read as ON — guessing ON there would arm `--force` / `--apply` /
  `--fix` by accident.
  - **Two commands change behaviour as a result.** `memex hnsw --force rebuild`
    previously printed the status JSON (the flag swallowed `rebuild`); it now
    rebuilds the index, which is what it always read as. `memex search --explain
    stats` previously errored; it now dispatches the `stats` sub-command.
- **A malformed extractor response no longer discards a paid call.** One `null`
  element threw a TypeError out of the parser and binned every good fact
  alongside it; a response wrapped in prose ("Here are the facts: {...}") was
  dropped whole; and an unreadable `kind` was coerced to `fact` — the strongest
  kind — at confidence 0.7, which then aged as a confident objective claim.
  Elements are now validated individually, a JSON object is recovered from a
  fenced or prose-wrapped response, and an unreadable kind floors to `belief`.
- **The parse outcome is now discriminable.** A genuinely empty turn and an
  unreadable response both returned `[]`, so the conversation backfill treated a
  parse miss as "nothing to say" and re-extracted that page at Sonnet prices on
  every run, forever. The two are now distinct and a malformed response files a
  `parse_failure` absorb row.
- **A file whose grammar cannot be linked is indexed as text instead of being
  dropped.** The chunker's throw escaped before the document write, so the file
  produced no chunks and no embeddings and was invisible to both search arms —
  the mechanism behind the missing shell corpus. Such a file now falls back to
  the existing plain-text path, is logged once per language rather than once per
  file, and is deliberately stored with no mtime stamp so the next sweep retries
  it and the corpus heals itself once the grammar is fixed.

### Fixed
- **Query steering pointed the wrong way.** The skills claimed `search` runs
  with LLM query expansion; it does not — expansion is off in both default mode
  bundles and `search` has no `expand` knob at all (it lives on `query`). So a
  concept or landscape question went to `search`, recovered none of the
  vocabulary the note actually used, returned a plausible nonzero count, and the
  agent treated the answer as complete. The skill docs, the lookup chain and the
  `search` tool description now say what the code does, and route a thin
  concept-question result to `query` with `expand: true` — as an escalation
  within the existing ladder, not a competing rule.

## [memex-v1.109.0] — 2026-08-10

### Fixed
- **Shell scripts are indexable again.** The vendored `bash` and `go` grammar
  blobs were built against a different tree-sitter runtime than the pinned
  `web-tree-sitter`. They linked cleanly and parsed trivial input, then died
  inside the external scanner on ordinary syntax (`case…esac`, an array slice,
  ANSI-C quoting) with `resolved is not a function` — so every `.sh` file
  errored during the code sweep and the shell corpus was absent from the code
  graph. The boot log printed only an error count, so nothing surfaced it.
  Both grammars are re-vendored from their own pinned npm packages
  (`tree-sitter-bash`, `tree-sitter-go`), which ship prebuilt wasm.

### Added
- `wasm/manifest.json` binds every vendored grammar blob to a sha256 and the
  npm package it came from; `scripts/vendor-grammars.ts` regenerates it. A
  `code-grammars` check in `memex doctor` verifies the blobs still match
  (hashing, not linking — linking all six costs ~112 MB of RSS).
- `tests/grammar_selfcheck.test.ts` links and parses every declared grammar.
  Its bash fixture is deliberately scanner-heavy: it fails on the old blobs and
  passes on the new ones, which is the only reason it is a guard rather than
  decoration.
- `GrammarLoadError` names the language, path, size and reason when a grammar
  cannot be linked, in place of the empty `Error` Emscripten raises.

### Changed
- The code boot sweep now names the files it failed on. It logged
  `errors=15` and nothing else, so a failing file was undiagnosable from the
  boot log. Capped at 10 lines plus an `... and N more` tail, so a broken
  bind-mount cannot flood startup.

### Fixed
- Docs said the MCP server exposes 63 tools; the live surface is 91.
  `ARCHITECTURE.md` and `README.md` corrected.
- The comment above the post-write page re-read in `mcp/dispatch.ts` claimed
  an omitted title/body is preserved. It is not — `putPage` sets both columns
  unconditionally, so an omitted title lands as `NULL` and an omitted body as
  `''`. `page_put` is a full replace; the comment now says so.

## [memex-v1.108.0] — 2026-08-04

### Security
- **Auth no longer fails open behind a non-Cloudflare ingress.**
  Public-request detection keys on the `Cf-Connecting-Ip` header the
  Cloudflare edge injects; behind any other reverse proxy (Caddy, nginx,
  an ALB) every request classified as internal and the whole MCP surface
  was served **without auth** — found live on a Caddy-fronted deployment.
  New `MEMEX_ASSUME_PUBLIC=1` classifies every HTTP request as public
  (health/OAuth-discovery exemptions unchanged); serve now logs a loud
  startup caution when a public bearer is configured without the flag,
  naming the verification step (an unauthenticated `POST /mcp` must
  return 401). Set the flag on any non-Cloudflare deployment.

### Added
- **Caddy ingress mode** (`ingress_mode = "caddy"`): TLS terminates on the
  instance via Let's Encrypt — no Cloudflare account or tunnel needed, for
  domains whose DNS cannot move (e.g. a Route53 zone carrying production
  email). Terraform opens 80/443 (tcp + udp for HTTP/3) and manages the
  `<subdomain>.<domain>` A record (`caddy_manage_dns`); bootstrap runs
  Caddy as a hardened compose override (cap_drop ALL, read-only rootfs,
  HSTS, request timeouts, cert state on EFS, cloudflared parked behind an
  unused profile) with `MEMEX_ASSUME_PUBLIC=1` and finishes with an auth
  smoke test. Battle-tested as a downstream deployment first. Default
  stays `cloudflare` — zero behavior change for existing installs.
- **`memex init --postgres`** writes a postgres config (URL from
  `MEMEX_POSTGRES_URL` at serve time) and heals a stale pglite config;
  the container entrypoint picks the backend from the env. Closes the
  fresh-volume trap where the brain silently ran on the local pglite
  database while RDS sat empty because the env URL is only consulted
  when the config already says postgres.
- `eu.amazon.nova-2-lite-v1:0` joins the `bedrock_model_id` allowlist —
  the EU cross-region Nova 2 Lite profile for EU data-residency deploys.

### Fixed
- **Fresh `terraform apply` no longer fails on the SG description.** The
  EC2 API rejects non-ASCII `GroupDescription`; the em-dash in the
  security-group description broke every from-scratch apply (long-lived
  deployments created before the string never noticed).
- **A version-less cloudflared tunnel secret no longer bricks bootstrap.**
  `fetch-secrets.sh` fetched the token unguarded; terraform creates that
  secret with no version, and the resulting throw aborted the whole
  bootstrap under `set -e` before compose up. Now guarded like the other
  secrets — empty `cloudflared.env` plus a WARN.
- **`think` retries a round-1 synthesis whose output fails to parse** —
  one budget-gated retry instead of discarding the whole gather+prompt
  spend as "no synthesis".
- **Caddy bootstrap no longer mangles the compose override comment.** The
  escaped backticks in the `compose.caddy.yml` heredoc parsed as a stray
  command substitution (shellcheck SC1073); the block also gains proper
  quoting and an array-based `COMPOSE_FILES`, so the shellcheck CI job is
  green again.
- **Deployment docs match runtime behavior**: the container has no
  `memex` alias (the index example goes through `bun run src/cli.ts`,
  one file per call, with `embed --dry-run` for backlog checks); the
  6-hour cycle maintains the existing corpus and does not ingest new
  files; `bootstrap.sh` documents cloud-init's once-per-instance
  semantics and the SSM re-run path; prerequisites carry the
  non-Cloudflare-ingress auth warning.

## [memex-v1.107.2] — 2026-08-03

### Fixed
- **Timestamp-tied orderings are deterministic.** PGLite's NOW() has
  millisecond resolution, so back-to-back writes routinely share a
  timestamp and every `ORDER BY captured_at DESC` without a secondary key
  fell back to heap order — the root cause behind three long-standing
  flaky tests (friction recent-order, links-extraction watermark,
  eval-replay listing) and a fourth same-class failure the fix hunt
  surfaced. All seven such queries (friction recent + listing,
  friction-propose examples ×2, eval-replay listing, eval-export ×2) now
  carry an insertion-order tiebreak (`id DESC`; `COLLATE "C"` for TEXT
  ids, matching the keyword-arm convention), and the watermark test
  separates its timestamps explicitly instead of racing the clock.

## [memex-v1.107.1] — 2026-08-03

### Changed
- **The research skill is `perplexity-research` again.** Renamed from
  `web-research` (operator call: keep the Perplexity name); the skill drives
  Perplexity — the agent's Perplexity tooling or API, any web-search tool as
  a fallback — with brain context, and every cross-reference in the pack
  follows the rename.

## [memex-v1.107.0] — 2026-08-02

### Added
- **The brain ships a full 53-skill agent skillpack.** `deploy/skills/` now
  carries a complete pack of agent-facing skills — the operating doctrine
  for any MCP client working with this brain: core ops (`brain-ops`,
  `query`, `capture`, `ingest`, `maintain`), enrichment
  (`enrich`, `article-enrichment`, `concept-synthesis`, `book-mirror`),
  daily practice (`briefing`, `daily-task-manager`, `daily-task-prep`,
  `reports`), research (`web-research`, `academic-verify`,
  `data-research`, `citation-fixer`), taxonomy (`brain-taxonomist`,
  `repo-architecture`, `eiirp`, `frontmatter-guard`, `schema-author`,
  `schema-unify`), lifecycle (`skillify`, `skill-creator`,
  `skill-optimizer`, `skillpack-check`, `skillpack-harvest`, `testing`,
  `smoke-test`, `advisor`, `brain-upgrade`) and more — plus a shared rules
  layer (`_AGENT_README`, `_brain-filing-rules`, `_output-rules`,
  `_friction-protocol`) and 12 cross-cutting `conventions/` docs
  (brain-first lookup, search modes, model routing, scheduled work,
  calibration, …). Every skill speaks memex's own surface: MCP tool names,
  `memex` CLI commands, Bedrock model tiers, durable jobs, DB-canonical
  pages.
- **`list_skills`/`get_skill` understand the directory pack layout.**
  Skills live as `<slug>/SKILL.md` (flat `<slug>.md` still works);
  underscore-prefixed shared docs and `conventions/<name>` are excluded
  from the enumeration but fetchable by slug via `get_skill`. The
  container serves the pack from a read-only compose mount
  (`MEMEX_SKILLS_DIR=/skills`), and `memex skillpack` bundles the full
  directory tree with a per-file sha256 manifest.

## [memex-v1.106.0] — 2026-08-02

### Added
- **Per-client slug-prefix write fence is now enforced.** The
  `oauth_clients.bound_slug_prefixes` column (schema since migration 046)
  gains its enforcement: a bound client's write/admin ops are confined to
  slugs under its prefixes, and write tools that name no slug at all are
  refused for bound clients outright (deny-by-default, so a future write
  tool can never bypass the fence by omission). Register with
  `memex auth register-client <name> --bound-slug-prefixes inbox,notes`.
- **Non-Latin slugs.** An all-Cyrillic (or CJK) title now produces a real
  slug instead of collapsing onto the shared `unknown` target that could
  never resolve. The slug grammar accepts lowercase/caseless letters of any
  script (ASCII slugs are a strict subset — nothing existing changes), and
  `slugifyTarget` keeps its historical ASCII fold for mixed-script names so
  stored slugs stay stable; only inputs that previously produced `unknown`
  gain the Unicode fallback.
- **`memex jobs prune --dry-run`** previews what a prune would delete. The
  flag was previously swallowed by the CLI parser while the prune deleted
  for real.
- **Doctor: duplicate-pages probe.** Warn-only check for live pages sharing
  (source_id, content_hash) under different slugs — the silent-duplicate
  class the migration-099 path remap had to work around.
- **Relative date filters in search.** `since`/`until` accept `7d`/`2w`/
  `1m`/`1y`, a plain-date `until` now means end-of-day, and garbage values
  fail loud instead of silently dropping the bound.
- **Opt-in timeline anchor phase** (`MEMEX_TIMELINE_ANCHOR=1`, default
  OFF): every firmly-dated page with no timeline events gets exactly one
  deterministic anchor event at its content date — the trajectory event arm
  is no longer blind to dated pages the LLM extractor skipped.
- **Chat-history importer** (`bun scripts/import-chat-history.ts <in.json>
  <outdir> [--dry-run]`): converts exported conversation JSON into
  `type: conversation` pages the conversation parser already understands.
  LLM-free, DB-free; ingest the output with `memex index`.
- **Admin: rescope a client in place.** `POST /admin/api/rescope-client` +
  `memex auth rescope-client <id> --source SRC [--federated-read a,b]`
  change an existing client's write source and read set without
  revoke + re-register (which rotated the secret).
- **Conversation parser reads block-format transcripts** — a
  `- **Name** (Mon 11:18)` header with indented body lines now parses
  instead of yielding zero messages.

### Fixed
- **The ANN arm no longer silently truncates its candidate pool.** The HNSW
  scan returns at most `hnsw.ef_search` rows (default 40) before the LIMIT,
  while the vector arm requests `max(20, k*3)` candidates — 60 at the
  default k=20, so every default-k query was degraded. The GUC is now
  raised transaction-locally to match the request (clamped to pgvector's
  1000 cap) whenever the fanout exceeds the default.
- **The compiled-truth ×2 boost no longer reorders results across pages at
  the default detail.** RRF-fused scores sit in a narrow band, so the
  multiplier let a weakly-matching page's truth mirror displace a
  strongly-matching page's best chunk on every default query. The boost now
  applies only at `detail: low` — the one-chunk-per-document view where the
  distilled truth is exactly what the collapse should keep. Ranking
  signature bumped (v7) so pre-fix cached orderings invalidate.
- **"what do I know about X" is classified as an entity query.** The intent
  pattern matched only second/third person (`you|we`) — the operator's own
  canonical phrasing fell through to the generic path.
- **Re-embedding preserves contextual prefixes.** Every `memex embed`
  re-embed path (gap-fill, `--stale`, forced) embedded the raw chunk text,
  silently stripping the contextual-retrieval prefix the chunk was marked
  as carrying — and the marker then lied about the vectors in the DB. All
  paths now rebuild the same deterministic prefix the index path uses.
- **The embed-coverage metric can reach 100%.** The denominators counted
  `embed_skip` pages that the embed paths deliberately never touch, so
  doctor warned (<95%) forever on a source with skip-marked pages.
- **A partially malformed facts fence no longer deletes the skipped rows'
  projections.** The parser reports per-row warnings and reconciliation
  refuses (preserving the existing index) instead of wiping rows it could
  not re-insert.
- **A path-shaped entity in fact extraction keeps its `/`.** The fallback
  slugifier flattened `people/bob` into the phantom `people-bob`, keying
  facts under a slug no page can have.
- **A file containing NUL bytes indexes instead of aborting.** Postgres
  rejects U+0000 in TEXT; the document transaction died and the file never
  indexed. Chunk content, titles, and doc comments are now sanitized at the
  indexer choke point.
- **An explicitly configured budget of 0 spends nothing.** The paid
  synthesis phases (auto-think, drift, patterns, reflections, thin-enrich)
  coerced a configured 0 to their paid default; patterns/reflections also
  gained the missing pre-flight so the cap is checked before the model call.
- **Cycle lock-release failures are logged** instead of silently swallowed
  (a stranded `cycle_locks` row blocked ticks until TTL with zero
  diagnostic).

## [memex-v1.105.0] — 2026-07-27

### Fixed
- **The zero-yield cycle phases stopped re-paying for the same pages.**
  `extract_atoms` and `propose_takes` keyed idempotency on a result row
  existing, so a document that cleanly extracted NOTHING wrote no row and was
  rediscovered — and billed — on every run. Since discovery orders by recency
  and slices to a per-run cap, a stable set of such documents could hold the
  run's slots indefinitely and starve everything behind them. Both phases now
  memoize a clean empty extraction: atoms stamp `atoms_scan_hash` into the
  document's frontmatter (self-invalidating when the content changes), takes
  persist a sentinel row on the same idempotency tuple. A malformed or
  truncated model response is NOT memoized — it stays retryable — and for
  takes the memo and the retirement of the claims the document no longer
  supports land in one transaction, so a failure between them cannot leave a
  document permanently memoized with stale takes still active.
- **A truncated fact extraction no longer passes as complete, and its retry
  cannot outspend the budget.** The extractor capped output tokens without
  checking whether the model stopped because it hit that cap. It now surfaces
  the stop reason; the retry it triggers is checked against the same budget the
  first call was pre-flighted against, so a truncated page cannot bill past the
  operator's cap.
- **An operator job retry restores a real budget.** `retry` re-queued a
  terminal job without resetting `retry_count`/`stall_count`, so the first
  ordinary failure — or the next stall sweep — terminal-failed it again
  immediately. Both counters and the stale error now reset.
- **`putPage` resurrects a soft-deleted page instead of colliding with it**,
  and refuses to resurrect (or create) a slug that now holds a redirect, which
  would otherwise shadow the canonical page a merge or rename produced.
- **`get_last_seen` no longer reports a future-dated event as "seen today"** —
  the query is bounded by `asof`, defaulting to today.
- **Facts extracted from a conversation carry the time the conversation
  happened**, not the time of extraction, and a turn whose speaker is an
  anonymous placeholder no longer becomes an entity.
- **`think` selects page excerpts around the query** instead of always taking
  the leading characters, and renders its Gaps section once rather than twice.
- **`doctor` stops reporting a healthy brain when checks failed** but produced
  no auto-remediation, names the failing checks, and its pending-migrations
  hint points at a command that exists.
- **The generated admin bootstrap token is no longer printed to a non-TTY
  stderr**, where it would persist in container or systemd logs. A headless
  install supplies `MEMEX_ADMIN_BOOTSTRAP` itself.
- **The opt-in LLM arm of `relational_recall` settles its real cost** against
  the client budget rather than releasing the hold as zero.

## [memex-v1.104.0] — 2026-07-27

### Changed
- **The vault source id is now `memory`, renamed from `obsidian-vault`**
  (migration 099). The old id came from the path→source mapping this project
  has shipped since migration 071, which routed both `/vault/…` and `/memory/…`
  to `obsidian-vault` — a name that described the editor the files happened to
  sit in rather than what the source holds. The migration also rewrites stored
  `/vault/…` document paths to `/memory/…`, matching `MEMEX_VAULT_PATHS`: with
  the id renamed but the paths left alone, the next index pass would insert a
  duplicate document for every file instead of updating the existing row.

  **If your install carries an `obsidian-vault` source, it is renamed on
  upgrade** and any grant naming it is rewritten with it. Update scripts,
  recipes, or client token requests that reference the old id. Installs without
  that source are unaffected — the migration is a guarded no-op.

## [memex-v1.103.0] — 2026-07-27

### Fixed
- **A token client is no longer advertised tools it cannot call.** `tools/list`
  filters the internal-only set on `isPublic`, but an OAuth/PAT request resolves
  to `isPublic: false`, so remote clients (mobile app, web connector, PAT) were
  offered every tool in `FORBIDDEN_MCP_TOOLS_FROM_PUBLIC` and then refused at
  call time with `-32001 requires the internal token`. Reported from the mobile
  client as `resolve_slugs` and `log_friction` "failing on every call"; the
  handlers were never reached. The internal-token wall now covers only the
  caller it was built for — an anonymous peer on the docker bridge
  (`authInfo === undefined`). An authenticated principal is gated by the per-op
  scope, `OPERATOR_ONLY_TOOLS`, its source grant, and the redaction bit, which
  is the intended posture. The static public bearer and the bare bridge path
  are unchanged.
- **`volunteer_context` ignored the caller's read grant.** It resolved pointers
  across the whole brain and returned slugs, titles, and synopses — diary pages
  included — to any scoped caller. `sourceIds` is now threaded through the
  pointer resolver (alias index and both page lookups), and a remote caller is
  never volunteered a `life/diary/*` page.
- **`log_friction` was reachable at `read` scope.** It appends a
  `friction_events` row and carries no source axis, so it is now `scope: "write"`
  and part of the derived `WRITE_SCOPED_TOOLS` set.
- **`relational_recall` resolved its query seeds against the whole brain.** The
  fanout honoured the caller's grant but the seed-resolution stage did not, so a
  scoped caller could confirm that another source's page exists even though the
  traversal returned nothing. The read scope now reaches the seed resolver, and
  the tool applies the same diary fence as `resolve_slugs`.
- **The opt-in LLM arm of `relational_recall` spent Bedrock unmetered.** Only
  that arm is wrapped in the client-budget hold; the deterministic arm stays free
  and unmetered. The arm's real cost is echoed back as `spentUsd` so the
  reservation settles against it — otherwise the hold released as zero-cost and
  the daily cap never accumulated.

## [memex-v1.102.0] — 2026-07-20

### Changed
- **Reversible destructive page/graph/fact tools are now reachable by a
  `write`-scoped token, not only the internal token.** `page_delete`,
  `page_restore`, `page_revert`, `unlink`, `remove_tag`, and `forget_fact`
  were callable over HTTP only with the shared internal token; an
  authenticated OAuth/PAT caller may now invoke them when its grant covers the
  op (`write` scope), and every mutation is scoped to the token's own source.
  This keeps the scope model consistent (delete/restore = `write`) and lets a
  remote client manage its own pages. `purge_deleted_pages` (the hard-delete
  reaper) is likewise reachable now at the `admin` scope (delete = `write`,
  purge = `admin`) and is source-scoped to the
  caller. The static public bearer stays forbidden from all of them, and the
  bare docker-bridge path still requires the internal token. `page_delete`
  remains a soft-delete with the 72h recovery window before purge reaps it.

## [memex-v1.101.0] — 2026-07-13

### Removed
- **Single-person brain: the multi-person tenant provisioning surface is
  gone.** One brain serves one person; per-credential source scoping stays.
  Removed the `tenant` CLI (`add`/`grant`/`list`/`revoke`), the
  `source_grants` table (migration 098 drops it — it was the entitlement
  floor for an external-IdP JWT path that was never wired into ingress),
  `core/tenant-grants.ts`, the admin provisioning endpoints
  (`GET|POST /admin/api/grants`, `POST /admin/api/sources`,
  `POST /admin/api/revoke-grant`, `GET /admin/api/agent-config`) and the
  grants UI on the admin Agents page (the credentials view remains), plus
  `docs/tenancy.md`. What STAYS is the security layer that also protects a
  single person's own remote clients: `oauth_clients.source_id` /
  `federated_read` scoping, PAT `permissions.source_id`, the per-op scope
  gate, fail-closed tenancy mode, operator-only tools, and the diary/takes
  fences.

### Fixed
- `full-stats` no longer counts `source_grants`; the admin dashboard drops
  the tenant-grants metric.

## [memex-v1.100.0] — 2026-07-12

### Added
- **Life Chronicle: a temporal spine for the brain.** Meetings and transcripts
  project into a queryable timeline, entities gain a per-entity dimensional
  ontology (sourced, confidence-weighted values that supersede over time), and
  a diary page type captures private interiority — so an agent can answer
  "what happened the week of X", "when did I last interact with Y", and "how
  did this entity's role change" without re-deriving chronology every session.
  Built entirely on existing primitives (pages, `entity_facts`,
  `timeline_events`) — no new datastore.
  - **Timeline events + reads.** Eligible conversation-shape pages emit
    `type: event` atoms (when·where·who·what) under `life/events/`, projected
    into a date index that backlinks to the depth page. New MCP reads:
    `chronicle_day` (day or ISO-week window, optional narrative prose),
    `chronicle_since`, `chronicle_on_this_day`, `chronicle_last_seen`
    (with `days_ago` at UTC midnight). Deleted event pages hide their
    projections at read time; every read is source-scoped.
  - **Per-entity dimensional ontology riding `entity_facts`** (migration 097:
    `dimension`/`value`/`value_hash`/`dim_status`). A new value supersedes the
    prior across a validity window (`valid_from`/`valid_until`), same-value
    corroboration from a second source bumps confidence, backdated
    observations are recorded without rewriting the present, and novel
    LLM-proposed dimensions quarantine until confirmed. New MCP ops:
    `ontology_get` (with `asof` time travel), `ontology_propose` (write),
    `ontology_dimensions`, `ontology_conflicts` (two-source disagreement).
    Merges take a per-`(source, entity, dimension)` advisory lock, so
    concurrent writers cannot double-open a value.
  - **Diary capture + agent orientation.** `memex capture --type diary`
    (routes to `life/diary/`) and `--type event` with `--who/--what/--where/
    --kind`; `volunteer_chronicle` hands an agent the recent timeline plus
    resolved-entity ontology in one zero-LLM payload.
  - **Auto-extraction, default-OFF.** `MEMEX_AUTO_CHRONICLE=1` enables a
    fire-and-forget `chronicle_extract` job (durable queue, 10-min budget) on
    eligible trusted writes; `chronicle_backfill` (operator-only) sweeps
    existing meetings. The LLM judge's proposals pass an all-or-nothing parse
    barrier — one malformed event rejects the whole batch with zero writes.
    Event pages are content-addressed (`life/events/<day>-<hash8>`), so
    re-extraction updates instead of duplicating. `MEMEX_CHRONICLE_TZ` pins
    the calendar timezone (default UTC).
  - **Ambient surfaces.** Temporal-mode searches lift `life/events/` and
    `life/diary/` hits (bounded ×1.15–1.25, non-temporal rankings bit-for-bit
    unchanged, attribution in `--explain`); the advisor flags unresolved
    ontology conflicts and recent meetings missing from the timeline; doctor
    gains `chronicle-projection-health`; a deterministic `memex eval
    chronicle` (6 tasks incl. source isolation) gates the feature in CI.

### Security
- **Diary content stays private.** Diary pages are excluded from fact
  extraction (the `journal` type joins the same never-mined invariant), all
  chronicle/ontology tools are unreachable from the public bearer, and
  non-operator callers get diary-sourced ontology values stripped — including
  conflicts that would degenerate to a single value after stripping (a
  surviving one-value "conflict" would leak that a diary value exists).
- **Self-registered OAuth clients now default to the consent-bearing
  `authorization_code` grant.** With Dynamic Client Registration enabled, a
  DCR client that asks for `client_credentials` — the grant that skips the
  `/authorize` approval screen — is refused (`invalid_client_metadata`)
  unless the operator opts in with `MEMEX_ENABLE_DCR_INSECURE=1` (implies
  `MEMEX_ENABLE_DCR`). Startup now prints a loud warning whenever DCR is
  open, and a second one in insecure mode. Clients registered via
  `memex auth register-client` or the admin API are unaffected.
- **Trigger functions pin their schema search path.** Migration 095 sets
  `search_path = pg_catalog, public` on memex-owned trigger/event-trigger
  functions (`chunks_update_search_vector`, `auto_enable_rls`), and a new CI
  guard (`scripts/check-search-path.sh`) fails any future trigger function
  that ships without a pinned search path. The same migration re-runs the
  RLS backfill with a privilege probe that recognizes superuser and
  inherited-role privileges, not just the role's own flag.

### Fixed
- **Empty environment values no longer clobber working defaults.** An empty
  `AWS_REGION` (as some hosts inject into subprocesses) used to reach the
  SDK as region `""`, and `MEMEX_LLM_TIMEOUT_MS=""` parsed to `0`, silently
  disabling the LLM request timeout. Trimmed-empty now means unset across
  the region/timeout reads (one shared helper).
- **An unsupported `MEMEX_EMBED_DIM` fails at startup, not mid-index.** The
  default Titan v2 embedder supports {256, 512, 1024}; other values used to
  boot fine and fail at the first embed call. The resolver now rejects them
  with a message naming the supported set.
- **Dimensional ontology rows are fenced out of the free-text fact
  pipelines.** Embedding backlog, consolidation, recall/list, supersession
  listing, pending counts, and contradiction mining all exclude
  `dimension IS NOT NULL` rows — ontology has its own read paths.

## [memex-v1.99.1] — 2026-07-10

### Fixed
- **Compiled-truth mirrors now re-chunk on a chunker-version bump.** The
  mirror reconcile's truth pass compared only content hash + tenant, so a
  `MARKDOWN_CHUNKER_VERSION` bump drained `page://` body mirrors but left
  `page-truth://` mirrors stamped at the old version forever (12 such v1
  mirrors found by a whole-DB audit). Freshness now also requires the
  mirror's `chunker_version` to be current, matching the body-mirror pass.

## [memex-v1.99.0] — 2026-07-10

### Fixed
- **Symbol-less code files no longer produce zero-chunk (unretrievable)
  documents.** A file whose symbol extraction yields nothing — a re-export
  barrel `index.ts`, a DML-only migration SQL — used to write a `documents` row
  with no chunks: dead to search and flagged as corrupt by `orphans-purge` on
  every cycle tick. The code indexer now falls back to plain text-window chunks.
  The windows are cut by a raw splitter, NOT the markdown chunker — a markdown
  parse would eat a leading `--- … ---` block as YAML frontmatter, silently
  dropping content from SQL files that use `---` comment separators.
  `CODE_CHUNKER_VERSION` bumped 1→2; existing zero-chunk docs drain via
  `reindex --source code --all` (the mtime-skipping code sweep does not force
  on a version bump — recorded as a follow-up).
- **`orphans-purge` no longer flags virtual or remote-namespace documents as
  missing on disk.** The cycle phase disk-probed every `documents.source_path`:
  DB-only rows (`page://` and `page-truth://` mirrors, `gmail:`/`gcal:` channel
  items) and remote-ingested docs whose path namespace (e.g. `/vault/…` from
  the operator's laptop) does not exist on the host were all permanently
  flagged — hundreds of unactionable report entries per tick. Now only
  absolute paths whose top-level root exists on this host are probed; a
  missing file under a present root is still flagged (the real signal). Same
  latent class as the memex-v1.83.0 rechunk-sweep `page://` fix.

## [memex-v1.98.0] — 2026-07-09

### Added
- **Migration runner retries a transient statement_timeout / connection reset.**
  A migration whose SQL trips a `statement_timeout` (57014) or a connection
  reset is now retried up to 3 times (5s/15s backoff) instead of aborting the
  whole deploy on the first blip; the SQL and its bookkeeping `INSERT` share one
  transaction, so a rolled-back attempt records nothing and the retry re-runs
  atomically. A `lock_timeout` (55P03) stays fail-fast. On exhaustion the runner
  throws `MigrationRetryExhausted`, naming the idle-in-transaction PID most
  likely holding the lock with a paste-ready `pg_terminate_backend(<pid>)`.
  Backoff is collapsible via `MEMEX_MIGRATE_BACKOFF_MS` for tests. The retry
  logic is built into memex's file-based migration runner.

## [memex-v1.97.0] — 2026-07-09

### Security
- **`extract_facts` is now `scope:"write"`.** The op declared no scope, so the
  per-op scope gate defaulted it to `read`, letting a read-scoped OAuth tenant
  reach the paid Bedrock extractor in preview mode (the persist path was already
  write-gated, the preview was not). It now folds into the derived
  `WRITE_SCOPED_TOOLS` and the per-op gate, so a read token is rejected before
  the paid call — the op is now write-scoped end to end. The
  operator path and the public bearer (already forbidden from `extract_facts`)
  are unaffected; the op stays default-OFF (`MEMEX_FACTS_EXTRACTION`).

### Fixed
- **MCP `notifications/initialized` is acknowledged with an empty HTTP 204.**
  The standard post-`initialize` notification previously fell through to a
  JSON-RPC `-32601` method-not-found (wrapped at HTTP 200); it now returns a
  bodiless 204, matching the MCP handshake contract. Tolerated
  by existing clients, but now spec-conformant.

## [memex-v1.96.0] — 2026-07-08

### Security
- **`stats` + `jobs_list`/`jobs_get`/`jobs_logs` forbidden from the public bearer.**
  All four are admin-scoped tools; they previously leaned on
  `OPERATOR_ONLY_TOOLS` (which only gates OAuth-tenant callers), leaving them
  reachable by the static public bearer — whole-brain counts (`stats`, unredacted)
  and the job queue (redacted to metadata). Added to
  `FORBIDDEN_MCP_TOOLS_FROM_PUBLIC`. The public read surface
  no longer exposes operational state.

### Added
- **Notability write policy (`notabilityFilter`) on `writeExtractedFacts`.** Adds
  a facts-backstop knob (`'all'` | `'high-only'`). memex defaults to `'all'`
  (keep every extracted fact) — the safe default, since memex is DB-canonical
  and has no file-vault sync path to filter for. Behavior-neutral; adds the
  filter for a future bulk surface.

## [memex-v1.95.0] — 2026-07-07

### Added
- **HNSW index lifecycle manager (`core/vector-index.ts`) + `memex hnsw`.** A full
  pgvector index lifecycle surface built on memex's Engine + its
  `embeddings_vector_idx` (mig 001): `checkActiveBuild`
  (pg_stat_activity probe), `dropZombieIndexes` (sweep of `indisvalid=false`
  indexes, guarded against an active build), `dropAndRebuild` (build a temp index
  `CONCURRENTLY` then DROP+RENAME atomically — the old index stays intact and
  search keeps serving if the build fails), and `monitorBuild`. Exposed as
  `memex hnsw <status|sweep|rebuild>`. Recovers an HNSW index left invalid by an
  aborted `CREATE INDEX CONCURRENTLY` or an OOM mid-build. An opt-in startup sweep
  (`MEMEX_HNSW_ZOMBIE_SWEEP=1`, default-OFF) auto-drops invalid indexes at boot.

### Fixed
- **`tool_defs` contract test (pre-existing CI red).** The frozen
  `tool_defs.snapshot.json` had drifted from the live `TOOL_DEFS` — two MCP tools
  (`log_ingest`, `get_ingest_log`) plus five param-schema updates (search,
  page_list, entity_facts, takes_scorecard, takes_calibration) shipped after the
  snapshot was frozen but the fixture was never regenerated, so the contract test
  failed on deployed-and-working code. Re-baselined the snapshot to the current
  81-tool surface; the test now guards future accidental drift again.

## [memex-v1.94.0] — 2026-07-07

### Added
- **`invalid-indexes` doctor check.** A failed or interrupted index build (a
  killed `CREATE INDEX CONCURRENTLY`, or an OOM mid-build) leaves the index
  `indisvalid=false`: Postgres keeps it but never uses it, so the HNSW vector arm
  (or any indexed lookup) silently falls back to a sequential scan with no error —
  a quiet retrieval-quality regression. `memex doctor` now flips ok:false and names
  the index; recover with `REINDEX INDEX CONCURRENTLY <name>` (online, no write
  lock). Read-only; wired into both the MCP and CLI doctor surfaces.

## [memex-v1.93.0] — 2026-07-07

### Added
- **`related_to` typed-link inference from `related`/`see_also` frontmatter.** The
  typed-link schema-pack now derives a `related_to` edge from a `related:` or
  `see_also:` frontmatter list on ANY page type (an ANY-type bucket merged under
  the per-type rules). Symmetric-safe — a reciprocal edge is a distinct row, so it
  does not breach the single-origin invariant that keeps `investors`/`key_people`
  out. Default-OFF (`MEMEX_TYPED_LINKS`), so no behavior change until enabled.

## [memex-v1.92.0] — 2026-07-07

### Added
- **Typed-claim fields on the LLM turn-extractor.** The conversation fact
  extractor now emits + parses `metric`/`value`/`unit`/`period` and threads them
  through `writeExtractedFacts`→`addFact` into the `claim_*` columns (mig 070)
  that the fence and trajectory/drift analysis already consume. Previously
  conversation-extracted facts always landed with NULL `claim_*` — the
  quantitative-fact pipeline was starved on the automated path. Additive:
  non-quantitative facts pass all-null and are unchanged.

### Security
- **eval-capture PII scrubber now masks JWT + Bearer tokens.** The scrubber
  masked email/IBAN/card/phone/IP but not auth tokens; on a bearer/JWT-authed
  system a token pasted into a query could land unmasked in the persisted
  `eval_candidates` table. Added the two token patterns (`[token]` placeholder,
  Bearer matched before JWT so `Bearer <jwt>` masks whole).

### Fixed
- **`facts_decay` public-bearer test.** The "forces decay OFF on the public
  bearer path" case seeded facts at the column default `visibility='private'`
  then expected them visible on the public path; the mig-085 world-visibility
  floor (a deliberate deviation) correctly hid them, so the test failed on clean
  main. It now seeds `visibility='world'` to match its real intent (decay OFF on
  the public path, ON internally). No production behavior change.

### Removed
- **Dead `output/transcript.ts` stub.** A 30-line empty-interface placeholder
  ("friction adds real persistence") with zero importers in `src/` or tests,
  long superseded by `transcripts-read.ts` / `subagent_ledger.ts` /
  `eval-capture.ts`. Deleted.

### Changed
- **`concurrency.ts` doc comment corrected.** Its header claimed the `Semaphore`
  was "used by the file sweep"; no sweep/indexer path imports it (the memex-v1.90 LLM
  gateway inflight cap covers today's concurrency ceiling). The comment now
  states it is an unwired generic primitive kept for future embed-batch gating.

## [memex-v1.91.0] — 2026-07-07

### Added
- **`contradiction-trend` doctor check.** The suspected-contradictions probe
  already writes per-run Wilson-CI rows to `synth_contradiction_runs`, but they
  were written and never read back. `memex doctor` now surfaces the last run's
  detection rate + 95% CI + cost so an operator sees quality drift without
  re-running the paid probe (informational, never fails the report).

## [memex-v1.90.0] — 2026-07-07

### Added
- **Unified model-tier resolver + opt-in deep tier.** `resolveModel(tier)` is now
  the single seam for choosing a Bedrock model by tier (utility/reasoning/deep);
  the two per-helper env lookups delegate to it. The new `deep` tier
  (`MEMEX_DEEP_MODEL`, e.g. Opus) is opt-in and falls back to the reasoning model
  (Sonnet) when unset, so enabling it is a deliberate cost-guarded choice and
  disabling it never regresses. `budget.ts` gains an `opus` pricing row.
- **LLM gateway.** A per-process inflight concurrency cap
  (`MEMEX_LLM_MAX_INFLIGHT`, default 4) stops the parallel synthesis phases from
  stampeding Bedrock; the Bedrock client factories gain SDK-native adaptive
  retry/backoff + a request timeout (`MEMEX_LLM_TIMEOUT_MS`, default 30s), and an
  `isLlmAvailable()` probe. (memex is Bedrock-only, so it carries no
  multi-provider gateway machinery.)

### Fixed
- **Cycle OOM that took the brain down.** The `lint` cycle phase (first in the
  phase list, default-ON, runs every tick) loaded the entire `frontmatter` JSONB
  column for every document into one array. Voicenote/gcal docs carry 18–30 MB
  frontmatter each, so materializing the whole corpus spiked RSS to ~3.4 GB and
  tripped the 3000 MB container cgroup limit → OOM-kill → restart, recurring
  roughly every 40 minutes (the intermittent downtime). `lintCorpus` now
  projects only the four fields it actually reads (`title`/`tags`/`created`/
  `updated`) via `jsonb_build_object`, bounding each row to a few bytes —
  mirroring the identical fix already applied in `extract.ts`.

## [memex-v1.89.0] — 2026-07-07

### Added
- **Admin observability endpoints.** `/admin/api/agents/spend` (per-OAuth-client
  committed + pending spend today vs `budget_usd_per_day` — the mig-081 ledger
  finally has a read surface), `/admin/api/stats` (connected agents, active
  tokens/API keys, requests in the last 24h), and `/admin/api/health-indicators`
  (OAuth tokens expiring within 24h, 24h error-rate %). Read-only.
- **Per-token-id rate limiter.** After the per-IP check, an authenticated OAuth
  client is additionally capped by its `clientId`
  (`MEMEX_MCP_RATE_LIMIT_PER_TOKEN_PER_MINUTE`, off by default) — so a client
  rotating egress IPs (claude.ai / ChatGPT fleets do) can no longer defeat the
  per-IP bucket. Unauthenticated callers are unaffected.

### Changed
- **`/admin/api/requests` gains `agent` / `operation` / `status` filters and the
  redacted `params` column**, so an operator can isolate and inspect exactly
  what one agent called; `total` honours the same filter.
- Migration 094 adds `oauth_clients.deleted_at` (a soft-delete
  column the admin reads filter on; memex probed for it defensively before).

## [memex-v1.88.0] — 2026-07-07

### Added
- **Fenced-code extraction.** A ```lang code fence in a markdown page whose tag
  maps to a supported grammar (typescript/tsx/python/bash/go/sql, plus common
  aliases) is now chunked by the tree-sitter code chunker and stored as a
  searchable `chunk_source='fenced_code'` chunk with its language and symbol —
  so "how do we import from the engine" ranks the actual code example above the
  prose about it. Bounded by `MEMEX_MAX_FENCES_PER_PAGE` (default 100); a parse
  failure on one fence never fails the page. Migration 093 adds
  `chunks.chunk_source`. Existing pages gain fenced chunks on their next edit /
  reindex (no forced corpus re-embed).

## [memex-v1.87.0] — 2026-07-06

### Added
- **`memex version` / `--version`** — prints the build stamp (a `git describe`
  baked into the image at build time via `MEMEX_VERSION`, or `dev` locally).
- **`entity_facts` `entity_slug` is now optional** — omit it for a cross-entity
  recall ("what did I learn recently / this session") across all entities. The
  visibility floor and source scoping still gate a scoped reader's entity-less
  scan, so it can never widen exposure.
- **`takes_scorecard` gains `holder` + `since`/`until`; `takes_calibration`
  gains `holder`.** Grading accuracy can now be sliced per belief-holder and per
  time window over MCP. The explicit holder filter ANDs with the token's
  takes-holder allow-list (fail-closed: asking for a holder outside the
  allow-list returns an empty scorecard, never a bypass).

### Changed
- **Migrations run under a generous `statement_timeout`** (default `30min`,
  override `MEMEX_MIGRATION_STATEMENT_TIMEOUT`) applied as a transaction-scoped
  `SET LOCAL`, so a large `ADD COLUMN` backfill or `CREATE INDEX` isn't killed
  at the 30s interactive limit. Interactive queries are unaffected.
- **Bulk DB writes retry transient connection errors.** The indexer transaction
  and the embed-backfill insert now retry a dropped RDS socket / "too many
  clients" blip with decorrelated backoff instead of dropping the batch.
  Statement/lock timeouts are excluded (a retry would just re-wait).
  `MEMEX_BULK_MAX_RETRIES=0` disables retries.

## [memex-v1.86.0] — 2026-07-06

### Added
- **Four ops-facing `memex doctor` probes.** `stale-locks` (cycle locks past
  their TTL — an orphaned holder), `queue-health` (job queue depth plus a
  wedged-running-job flag, threshold `MEMEX_DOCTOR_JOB_WEDGE_SEC`, default 1h),
  `schema-version` (highest applied migration vs the highest bundled migration —
  flags unapplied ones), and `embedding-width` (stored `vector(N)` width vs the
  configured `EMBED_DIMENSIONS` — catches a `MEMEX_EMBED_DIM` change that never
  reached the column). Surfaced in both `memex doctor` and the MCP `run_doctor`
  tool. Read-only, no LLM — the substrate (cycle_locks, jobs, migrations,
  embeddings) already existed; only the surfacing was missing.

## [memex-v1.85.0] — 2026-07-06

### Added
- **Reranker candidate window (`MEMEX_RERANK_WINDOW`, default 30).** The opt-in
  two-pass reranker now reorders a candidate window WIDER than the return size,
  so a genuinely relevant hit fused below the
  return cutoff can be promoted into the returned set instead of being stuck
  there. The trim to `k` happens after the rerank; the un-reranked tail keeps
  its fused order. The window is part of the query-cache ranking signature.
- **Env-tunable Postgres pool + statement timeout.** `MEMEX_PG_POOL_MAX`
  (default 10) and `MEMEX_PG_STATEMENT_TIMEOUT_MS` (default 30000) so a long
  migration, a whole-corpus re-embed backfill, or a big rechunk transaction
  isn't killed at the short interactive `statement_timeout`. Previously the
  factory hard-coded both even though the engine already accepted overrides.

## [memex-v1.84.0] — 2026-07-06

### Changed
- **MCP `search` default `k` 5 → 20.** A client that passes no `k` now gets the
  a wider recall window from hybrid search (the reranker's
  autocut/adaptive-return still trims to the confident cluster when it runs), so
  callers relying on the default no longer silently get a quarter of the results.

## [memex-v1.83.0] — 2026-07-06

### Fixed
- **DB-canonical pages now re-chunk on a chunker-version change.** The vault
  rechunk-sweep reads each document off disk, so `page://` mirror docs (which
  have no file) were silently skipped — a change to the markdown chunker never
  reached DB-authored pages. `reconcilePageMirrors` now also re-mirrors a page
  whose search doc is stamped below the current chunker version, draining
  through the existing bounded `mirror-pages` cycle backstop.

### Changed
- **Markdown chunker version → 2.** The indexer strips the `## Takes` fence
  before chunking (memex-v1.82.0); bumping the version re-chunks the existing corpus
  so already-embedded pages purge any fenced-takes content from search. Vault
  docs drain via the rechunk-sweep; DB pages via the page-mirror backstop.

## [memex-v1.82.0] — 2026-07-06

### Fixed
- **Operator takes no longer leak into search.** The indexer stripped the
  `## Facts` fence before chunking but not the `## Takes` fence, so
  operator-authored takes — including holder-scoped rows the takes read-path
  caps at `world` — were chunked, embedded, and retrievable by any principal
  with read scope on the source. The indexer and the ambient-context synopsis
  now strip both fences. Existing pages heal on their next re-index (a
  `reindex --force` or edit purges already-embedded fence content eagerly).
- **Untrusted callers can no longer plant gate-owned frontmatter markers.** A
  write-scoped or public-bearer caller could send `quarantine` (hide a page
  from search), `embed_skip` (keep content out of the vector arm), or a
  `content_flag.detail` (inject text into the agent-trusted "this looks odd"
  channel) in a page's frontmatter, and the content-sanity gate — which only
  *adds* markers, never removes caller-supplied ones — let them through. The
  ingest path now carries a trust flag: the remote MCP `index` inline form and
  the remote/public `page_put`/`page_append` search mirror strip those three
  keys before the gate runs, so only the gate and trusted local CLIs own them.
- **`memex merge` is reachable again.** The entity-merge command shipped in the
  memex-v1.81 wave but was never wired into the CLI dispatch, so `memex merge
  <from> <to>` printed `unknown command`. The case is connected; the CLI now
  folds a duplicate/stub page onto its canonical.

## [memex-v1.81.0] — 2026-07-06

The overnight gap-closing wave: a 10-subsystem review produced 77 ranked gaps;
the 57 core/useful ones ship here (migrations 073-091). Highlights by area:

### Added
- **Retrieval**: compiled-truth pages mirrored into search with a ×2.0 boost;
  exact slug/title-match, alias-canonical and mattering-salience boosts;
  boost-capable hyperbolic recency (fresh content can now win); full 14-prefix
  source-boost tier map applied inside arm SQL + default hard-excludes;
  reranker scores the full return window with a 5s timeout + failure audit;
  dedup allows 2 chunks/doc with a 0.6 type-diversity cap; zero-LLM regex
  intent classifier (drops a paid Haiku call per search); search mode bundles
  (conservative/balanced/tokenmax); `search --explain` wired end to end.
- **Synthesis**: operator-authored takes model (page-fence canon, resolution
  tuple, active/superseded lifecycle, holder allow-list enforcement at every
  read path); grade evidence via time-bounded hybrid search; wider
  contradiction probe with typed resolution proposals + trend rows; voice gate
  and take-commit bias nudges; `think --save` persists synthesis pages with
  citation rows; atoms are written as searchable pages with provenance.
- **Facts**: lifecycle columns (visibility, superseded_by, consolidated_into,
  context, session), supersession audit surface, confidence decay default-ON
  internally, `extract_facts` opt-in persistence, durable ingest failure log.
- **MCP**: `think` and a `query` op; sources/status/doctor
  operator wraps; jobs retry/progress; raw_data put/get; page_list/page_get
  and insights/takes param coverage; DB-backed spend ledger with per-client
  daily budget enforcement on paid ops.
- **HTTP**: `POST /ingest` webhook capture (write-scope, rate-limited,
  byte-capped, idempotent by content hash); liveness-only `/health`;
  streaming body cap; CORS/OPTIONS on OAuth + MCP routes; RFC 9728
  protected-resource discovery + WWW-Authenticate challenge.
- **CLI**: `config show|get|set`, `capture`, `quarantine`, `search
  stats|tune|diagnose`, `eval compare|run-all`, `embed` targeting
  (slug/--stale/--source), `lint --fix`, jobs prune/delete/submit, `auth test`
  HTTPS-only smoke.
- **Admin**: unified credentials view over OAuth clients + personal tokens
  with usage, api-key mint/list/revoke, client register/revoke, token-TTL
  editor.

### Fixed
- Remediation job handlers are registered at worker startup (doctor
  --remediate jobs no longer dead-letter).
- Query-cache ranking signature covers all ranking knobs; per-call flag flips
  can no longer serve stale cached orderings.
- Remote credentials without a takes-holder allow-list are floored to
  `world`; scoped fact reads are floored to world-visible rows; `/ingest`
  honors the tenant fail-closed policy; spend reservations serialize under a
  per-client lock.

### Security
- page_list clamps at 100 rows (was 1000); rate-limit rejections no longer
  force a DB write per 429; `auth test` refuses to send tokens over plain
  http to non-local hosts.

### Fixed (post-review hardening, same release)
- **The 1.80.1 jsonb double-encode bug class is now closed repo-wide**: 32
  call sites bound `JSON.stringify`'d strings to bare `$N::jsonb` positions
  (including `pages.compiled_truth` — double-encoded on live Postgres since
  the column shipped). All string-param sites now cast `::text::jsonb`;
  migration 092 repairs every already-double-encoded jsonb string scalar in
  the database (information_schema-driven, try-parse guarded, idempotent);
  a new guard test fails the suite if the unsafe pattern ever returns.
- Curation tiers no longer apply twice (arm SQL + post-fusion) — the tier
  factor acts only inside arm SQL.
- `log_ingest` / `get_ingest_log` exposed over MCP (tenant-scoped), and
  `POST /ingest` writes an audit row per accepted event.

## [memex-v1.80.1] — 2026-07-05

### Fixed
- **PAT permissions were written double-encoded**: `auth create` and `auth
  permissions` bound `JSON.stringify`'d strings to `$N::jsonb` params, which
  postgres.js stores as a jsonb *string* — so `permissions.source_id` tenant
  scope silently failed to resolve (a well-known jsonb double-encode bug
  class — binding raw objects avoids it).
  Both call sites now bind JS objects, and the tests assert
  `jsonb_typeof(permissions) = 'object'` so a regression cannot hide behind
  a lenient string-parse.

## [memex-v1.80.0] — 2026-07-05

### Added
- **Personal access tokens — `auth create` / `auth list` / `auth revoke` /
  `auth permissions`**. `auth create <name>
  [--takes-holders a,b]` mints a long-lived bearer (`memex_…`, printed once,
  only the SHA-256 hash persists) into `access_tokens`; `list` shows tokens
  without hashes; `revoke <name>` soft-revokes; `permissions <name>
  set-takes-holders a,b` replaces the takes-visibility allow-list. Tenant
  scope comes from the row's `permissions.source_id` (operator-set): a scalar
  is write + sole read source, an array is a federated read set anchored on
  its first element — resolved by the existing verify fallback.
- **Migration 072**: `access_tokens.permissions JSONB NOT NULL DEFAULT
  '{"takes_holders":["world"]}'` — the column the verify fallback already
  read; without it every PAT fell to the `default` floor.

### Fixed
- **/mcp accepts personal access tokens**: the ingress offered only
  `memex_at_…` bearers to the verifier, so `access_tokens` PATs could never
  authenticate remotely. Every bearer now goes to `verifyAccessToken`
  (`/mcp` sits behind `requireBearerAuth` with no prefix
  filter); a non-token string misses both hash lookups and still 401s.
- **Stale systemd unit tests**: `tests/test_systemd_units.py` predated the
  container-exec unit form and failed on `memex-eval-probe.service` since it
  shipped — `/usr/bin/docker exec …` ExecStart and implicit-root (no `User=`)
  are now accepted.

## [memex-v1.79.5] — 2026-07-05

### Reverted
- **`auth rescope-client` (added in 1.79.4) is removed** to keep the `auth`
  command surface minimal — there is no in-place client rescope (only register +
  revoke). Client read/write scope is the `federated_read` field; to change it,
  re-register the client or edit the row.
  No data change — any client already rescoped stays as-is.

## [memex-v1.79.3] — 2026-07-04

### Fixed
- **Backfill un-tagged content so it stops being invisible (migration 071).**
  322 documents + 3014 chunks (mostly the Obsidian vault, ingested before source
  tagging existed) carried a NULL `source_id`. A scoped read filters
  `source_id = ANY(...)` and NULL matches nothing, so those notes were invisible
  to every scoped reader. They are now stamped from their ingest path
  (`/vault`,`/memory` → `obsidian-vault`; `/repo-source` → `repo-source-code`;
  else `default`), rejoining the source they belong to. Idempotent.

## [memex-v1.79.2] — 2026-07-04

### Fixed
- **`list_concepts` is operator-only.** Its table (`synth_concepts`) has no source
  axis — its narratives are clustered across every tenant's notes — so a tenant
  token could read concepts derived from another tenant's notes. Now gated
  operator-only, closing the last cross-tenant read for a multi-tenant setup.
- **`add_timeline_event` ownership guard corrected against shared pages.** A scoped
  caller may only append a timeline event to a page its own source owns (regression
  test updated to the owned-page model).

## [memex-v1.79.1] — 2026-07-04

### Fixed — cross-tenant + public-exposure divergences
An exhaustive function-by-function audit found seven behaviour/default/guard
divergences of the same class as the OAuth default; all are now closed:
- **`takes_search` and `set_take_status` are no longer reachable from the public
  bearer.** The take-search read returned the same private synthesized claims as
  the already-forbidden `list_takes`, and `set_take_status` was a tenancy-unscoped
  write — both are now internal-only.
- **`think` / `auto_think` scope the calibration profile to the tenant.** It was
  fetched whole-brain, so a scoped run could inject another tenant's forecasting
  record into its prompt (and persist it). Now scoped like every other retrieval.
- **`grade_takes` grades each take against its own source's evidence only** — the
  evidence scan was whole-corpus, so a take could be graded against another
  tenant's chunks.
- **`add_timeline_event` verifies page ownership** before writing — a scoped
  caller can only append to a page its own source owns.
- **OAuth tool calls are scope-gated per operation** — a `read`-scoped token can
  no longer invoke a `write` tool.
- **The admin bootstrap token must be 32+ chars** (`[A-Za-z0-9_-]`); the server
  refuses to start on a weak value instead of relying on the login rate limit.
- **Facts-fence forget is keyed by row, not claim text** — forgetting one fence
  row no longer collaterally drops a same-text sibling on another row.

### Changed — OAuth posture hardened
- **Dynamic Client Registration is now OFF by default** (`MEMEX_ENABLE_DCR=1` to
  enable). With it off, `POST /register` returns 404 and the discovery document
  omits `registration_endpoint`, so no one can self-register a client over the
  network — the only way a client exists is an operator creating it via
  `memex auth register-client`. This closes an open self-registration surface.
- **`/authorize` auto-approves by default**, so a standard MCP
  client completes the authorization-code flow unattended. The stricter
  operator-login gate is now opt-in via `MEMEX_OAUTH_REQUIRE_LOGIN=1`.
- **`auth register-client` gains `--redirect-uris`** (CSV). Passing one makes it an
  authorization-code (browser) client and defaults its grants to
  `authorization_code,refresh_token` — so an operator can hand-register a
  confidential client for a hosted MCP connector (e.g. a Claude.ai callback).
- When DCR is enabled, a registration requesting elevated scopes is **clamped** to
  `read`/`write` (not rejected), so a real client that copies the full advertised
  scope list still registers — but never as an elevated client.

## [memex-v1.79.0] — 2026-07-04

### Added — wave 3
- **Full OAuth 2.1 for standard MCP clients.** memex now serves the whole
  authorization surface a client like Claude.ai / ChatGPT / Cursor auto-discovers:
  `/authorize` (authorization-code + **PKCE S256**), `/token` (authorization_code
  / refresh_token / client_credentials), `/register` (RFC 7591 Dynamic Client
  Registration), and `/revoke` (RFC 7009 soft-revoke). The discovery document
  now advertises all four so a client configures itself with no manual endpoint
  entry. Codes are single-use, PKCE-verified, `redirect_uri`-allowlisted, and
  scope-bounded; revocation invalidates both access and refresh tokens.
  Authorization requires a logged-in operator (the resource owner) — `/authorize`
  issues no code without an admin session — and Dynamic Client Registration can
  only mint `read`/`write` clients (never `admin`), so the public registration
  path can't self-escalate.
- **Admin: one-click agent onboarding.** The Agents page gains a **Config** drawer
  that emits ready-to-paste MCP client config (Claude Code / Claude Desktop /
  ChatGPT / Cursor / raw JSON) filled with your brain's public URL + the agent's
  scope. The token is always a placeholder — no secret is ever emitted.
- **`rechunk-sweep` cycle phase.** When the markdown chunker version bumps, an
  opt-in (`MEMEX_RECHUNK_SWEEP=1`), count- and budget-capped, resumable phase
  re-chunks + re-embeds stale documents a bounded batch per tick — so a chunker
  change propagates automatically instead of needing a manual full reindex.
- **`memex merge` — merge a duplicate entity.** Re-points a stub page's facts,
  links, timeline, tags, and aliases onto the canonical page, soft-deletes the
  stub, and records a durable redirect (audit-trailed) — tenant-scoped, all in one
  transaction. Fills the gap where `rename` refused when the target already existed.

### Changed
- **Embedding backfill is keyset-paginated + resumable.** The backfill walks
  un-embedded chunks by an `id` cursor in bounded pages instead of a single
  in-memory load, so a very large backfill can't spike memory and resumes from
  where it left off.

## [memex-v1.78.0] — 2026-07-04

### Added — wave 2
- **Deeper calibration.** The calibration profile now reports a **Brier score**
  (how well-calibrated your confidence is, not just accuracy), a partial-rate, a
  **per-domain scorecard** (so "geography missed 4 of 6" is visible, not hidden
  in a pooled average), and a grade-completion fraction. Surfaced through
  `get_calibration_profile` / `takes_calibration`. (migration 069)
- **Numeric metric claims + trajectory analysis.** Facts can now carry a typed
  numeric claim (`metric` / `value` / `unit` / `period` / `event_type`), and
  `find_trajectory` gains metric filters, **regression detection** (flags a ≥10%
  drop across a metric's history) and an embedding **drift score**. The plain
  chronological "how did X change" trajectory is unchanged by default. (migration 070)
- **Three new opt-in synthesis phases** (paid, default-OFF, single-model, budget-
  capped, tenant-scoped): **`enrich_thin`** trickle-develops thin/stub pages so the
  brain gets smarter not just bigger; **`auto_think`** runs configured questions on
  a schedule and saves each answer as a draft; **`drift`** flags takes whose
  underlying evidence changed after the take was made. All excluded from paid
  fact backfill (no synthesis-feeds-synthesis loop).
- **Retrieval depth (deterministic, no new LLM cost):** an optional **relational
  4th RRF arm** (fuses edge-derived candidates into a normal `query`,
  `MEMEX_RELATIONAL_ARM=1`); **per-page max-pool** so a page's single strong chunk
  can't be crowded out of the candidate set before ranking (`MEMEX_MAXPOOL=1`);
  and a **`--explain`** search view that stamps which boost fired on each hit.
- **`doctor` remediation.** `memex doctor --remediation-plan` maps ranked health
  issues to fix actions (remediable / human-only / blocked); `--remediate` submits
  the safe, deterministic fixes (re-run a stale phase, re-embed an empty source)
  as jobs on memex's own durable queue — dry-run by default, budget-capped. The
  fast read-only probe stays the default.

## [memex-v1.77.0] — 2026-07-04

### Added — wave 1
- **OAuth discovery endpoint.** `GET /.well-known/oauth-authorization-server`
  (RFC 8414, public/no-bearer) lets a standard MCP OAuth client auto-configure
  against your brain — issuer, token endpoint, scopes, and the supported grant
  (today `client_credentials`). The issuer is your declared `MEMEX_PUBLIC_URL`;
  a host-derived fallback is served `no-store` so a shared cache can't be
  poisoned into pointing clients at another host. (Only wired endpoints are
  advertised; the auth-code / DCR / revoke fields return once those routes land.)
- **New MCP read tools:** `takes_scorecard` + `takes_calibration` (hit/miss +
  accuracy/Brier/reliability rollups over your takes), `extract_facts` (run the
  fact extractor on demand without persisting; paid, default-OFF), `list_skills`
  + `get_skill` (browse the brain skillpack), `get_recent_transcripts` (recent
  ingested transcripts as a retrieval surface). All read-scoped, tenant-scoped,
  and internal-only (never exposed to the public bearer path).
- **Code graph now indexes bash, Go, and SQL** (`.sh`/`.bash`/`.go`/`.sql`) in
  addition to TypeScript/Python, so more of your own stack shows up in the code
  call graph. (YAML + HCL/Terraform grammars are pending a wasm rebuild.)
- **Page salience now counts takes.** The salience recompute feeds take density +
  average take weight into the score, so pages you've formed opinions about rank
  higher — link-degree stays the base signal.
- **Admin: per-agent usage.** The Agents page now shows `requests_today`,
  `total_requests`, and `last_used_at` per provisioned subject.

## [memex-v1.76.0] — 2026-07-04

### Fixed
- **Take grading fed the judge `[object Object]`.** Both grade paths interpolated
  the `sanitizeForPrompt` result object instead of its `.text`, so the ensemble
  and single-pass judges scored an empty claim + evidence — every verdict was
  garbage. Fixed to `.text`; a regression test now captures the judge prompt and
  asserts it carries the real claim + evidence. (Default-OFF, so no prod impact.)
- **Recency decay now uses the content date, not `updated_at`.** A backfill /
  re-ingest / rechunk bumps `updated_at`, which made stale content score as fresh
  in ranking. The recency multiplier now decays on `effective_date`
  (`COALESCE(effective_date, updated_at)`), so freshness tracks the content, not
  the last write.
- **Superseded facts no longer suppress a legitimate fence re-insert.** The
  insert-time dedup supersede path now stamps `forgotten_cause = 'supersede'`
  (migration 062's discriminator), and fence reconciliation's tombstone skip-set
  honors only genuine forgets (`cause = 'forget'` or legacy `NULL`) — a superseded
  claim the operator still declares in a `## Facts` fence re-enters on re-put.

### Added — brain-only
- **Unchanged-chunk embedding reuse on re-index.** Editing one line of a page no
  longer re-embeds the whole document: a chunk whose raw text is byte-identical to
  the stored version at the same index (under the same embedding model) reuses its
  vector, skipping both Bedrock and the paid contextual-LLM tier for that chunk.
- **Zero-result broadened retry.** When an `exact`-intent search returns nothing
  and the caller permitted expansion, the query re-runs once as `topic` — the only
  lever that can turn an empty set non-empty (synonym expansion). Capped at one
  retry; never fires for filtered, structural, or `noExpansion` (LLM-free) queries.
- **`reflections` cycle phase — reflection writer.** One budget-capped Sonnet pass
  over recent un-reflected transcripts writes `reflections/<topic-slug>` pages
  (cited, `source_id`-pinned), giving the `patterns` phase (memex-v1.75) a source to
  mine. Paid, default-OFF (`MEMEX_REFLECTIONS`). Runs before `patterns` so a fresh
  brain populates then mines in the same tick.
- **`takes_search` MCP tool.** Keyword/trigram search over take claim texts
  (tenant-scoped), so a client can find prior takes by topic instead of listing.
- **`set_take_status` MCP tool.** Flip a take's review status to `accepted` /
  `rejected` (tenant-scoped, enum-validated), closing the take review lifecycle.
- **`memex export`.** Dump every live page to a markdown tree (frontmatter + body,
  slug directory structure), with `--source` tenant scoping — the portability /
  backup / tenant-data-export escape hatch for a DB-only substrate.
- **Link hygiene (deterministic, no LLM).** `[[page#anchor]]` heading anchors are
  stripped before slug resolution; fenced + inline code is masked before link and
  entity extraction (no more phantom edges from code snippets); `[Name](dir/slug.md)`
  markdown links are extracted as edges (resolver-gated); and prose citing a code
  path (`src/foo.ts:42`) links to the indexed code page.
- **Content-sanity operator-literal channel.** `MEMEX_SANITY_LITERALS_FILE` (one
  case-insensitive junk substring per line) now feeds the ingest gate, so
  site-specific boilerplate the built-in patterns miss is quarantined. Fail-open.
- **`doctor` retrieval-quality trend + `eval-probe --max-usd`.** `memex doctor`
  now surfaces the latest nightly `eval-probe` snapshot (informational), and the
  probe takes a per-run USD ceiling that converts to a query cap.

### Changed
- **One-shot `memex cycle` takes the daemon's cycle lock.** A manual `cycle` run
  now shares the periodic loop's `memex-cycle` advisory lock (with a heartbeat),
  so a one-shot and a mid-tick daemon can't overlap and double Bedrock spend; the
  one-shot skips with a message when the daemon holds the lock.
- **Anti-loop guard.** Synthesis-written pages (`reflections/`, `patterns/`) are
  excluded from the paid conversation-facts backfill selector, so synthesis output
  can't feed paid re-extraction of itself.

## [memex-v1.75.0] — 2026-07-03

### Added — the last two Tier-2 items (operator-approved)
- **`think` auto-anchor.** When you ask a temporal question ("when did X change,
  is it still…") and don't name an anchor, `think` now derives candidate entities
  from the question text + the retrieved entity-page slugs, resolves them to
  canonical slugs (dropping fallback-slugify guesses), and injects each one's
  `<trajectory>` how-it-changed log. Deterministic, default-ON
  (`MEMEX_THINK_AUTO_ANCHOR`), temporal/knowledge_update intents only, fail-soft.
- **`patterns` cycle phase — cross-session theme miner.** Reads recent reflection
  pages (configurable slug prefix, `MEMEX_PATTERNS_REFLECTION_PREFIX`, default
  `reflections/`), runs one budget-capped Sonnet pass to surface themes recurring
  across ≥`MEMEX_PATTERNS_MIN_EVIDENCE` distinct reflections, and writes one
  `patterns/<topic-slug>` page each (citing its evidence). Paid, default-OFF
  (`MEMEX_PATTERNS`). This is the one synthesis phase that writes real pages;
  reads and writes are pinned to a single `source_id` so one tenant's reflections
  are never mined into another's pattern page.

## [memex-v1.74.0] — 2026-07-03

### Fixed
- **Whole-brain `get_chunks` now returns a tenant page's chunks.** A page's
  search mirror is keyed `page://<sourceId>/<slug>`, but the whole-brain / static
  bearer / multi-source read path fell back to the bare `page://<slug>` id and
  found nothing. `getChunksForPage` now resolves the page's real owner from the
  pages store (single-source tenant reads keep the no-query fast path); the
  `source_id` scope filter still gates every read. Fixes the long-standing red
  `tenant_fail_closed` CI test.

### Added — brain-only Tier-2
- **Facts: on-write extraction** (`MEMEX_FACTS_EXTRACTION`, default-OFF) — the
  conversation→facts extractor now runs on page writes via a bounded, best-effort,
  budget-capped queue (page-type eligibility, prompt-sanitized, tenant-scoped,
  never blocks the write). Plus opt-in cycle phases: **`consolidate-facts`**
  (deterministic — clusters facts per entity by embedding cosine and promotes a
  cluster to a take, mig 061) and **`conversation-facts-backfill`** (paid, backfills
  transcripts unattended). Forget now records a **`forgotten_reason`** (mig 062) so
  a dedup *supersede* never suppresses an operator's fence claim.
- **Synthesis: richer `think`** — gathers takes via VECTOR search (mig 063 adds an
  opt-in take embedding) fused with the page/keyword arms, injects a `<trajectory>`
  block for temporal questions, and validates citations against the gathered
  evidence (drops fabricated refs, never fails synthesis). **Take lifecycle**: a
  min-age grading gate (`MEMEX_GRADE_MIN_AGE_DAYS`, default 182d), a real
  `queued→graded` status advance, and the calibration profile is now injected into
  the `think` prompt as an anti-bias block. **Latent-contradiction probe**
  (`MEMEX_PROBE_CONTRADICTIONS`, default-OFF, mig 064) — a paid cycle phase caches
  LLM-suspected fact conflicts that `find_contradictions` now surfaces.
- **Search/embeddings: semantic query-cache** (`MEMEX_QUERY_CACHE_SEMANTIC`,
  default-OFF, mig 065) — a paraphrase hits the cache on query-embedding cosine
  ≥0.92, keeping memex's stronger freshness model. **Embedding provenance
  signature** (mig 066) auto-invalidates embeddings on a model/dim swap.
  **Concurrent embed workers** (`MEMEX_EMBED_CONCURRENCY`, default 8) make a full
  re-embed ~10× faster. Default sentence-aware chunk **overlap** for newly indexed
  pages (existing chunks unchanged until reindexed).
- **Substrate: `slug_aliases` redirect table** (mig 067) — a renamed/merged page
  leaves a durable source-scoped redirect resolved before the fuzzy cascade. A
  **page rename** primitive preserves history within the slug-PK model. Opt-in
  **hot-memory `_meta` injection** (`MEMEX_HOT_MEMORY_META`, default-OFF) surfaces
  decay-weighted top facts on MCP responses. A **nightly eval quality probe**
  (`memex eval-probe` + systemd timer, mig 068 `eval_snapshots`) that doctor can read.

## [memex-v1.73.0] — 2026-07-03

### Added — brain-only
- **Content-sanity ingest gate.** memex had the full quarantine/`content_flag`/
  `embed_skip` read+filter substrate but nothing WROTE the markers, so scraper
  junk, oversize, and markup-heavy content entered the vector index unimpeded.
  A new deterministic, LLM-free assessor (`content-sanity.ts`) now gates every
  ingest through `indexDocument`: junk (Cloudflare/CAPTCHA/error-page patterns)
  is hidden by default (quarantine + `embed_skip`), oversize soft-blocks
  (`>500KB`), markup-heavy flags. Kill switch `MEMEX_NO_SANITY=1`; opt-in hard
  reject via `MEMEX_SANITY_DISPOSITION=reject`; thresholds overridable. Runs
  before any Titan spend.
- **Search: filter pushdown + two ranking signals.** `lang`/`since`/`until`/
  `symbol_kind` filters are now folded into the keyword and vector SQL WHERE
  clauses (parameterized, tenant-scoped) so a filtered match ranking below the
  fan-out pool is no longer dropped. New always-on log-scaled backlink-count
  boost (`1 + 0.05·ln(1+in_degree)`, floor-gated; `MEMEX_BACKLINK_BOOST=0` to
  disable) gives hub pages a standing boost. New opt-in cosine re-score blend
  (`0.7·RRF + 0.3·query-chunk cosine`, `MEMEX_COSINE_RESCORE=1`).
- **`find_experts` topic ranking.** Optional `topic` param answers "who in my
  brain knows about X" — person/company pages ranked by topic match (via the
  page→search mirror) × recency decay × salience. Deterministic, no LLM; absent
  `topic` keeps the prior link-degree behavior. Tenant-scoped.
- **Facts: canonicalization, metadata retention, durable forget.** Extracted
  entity names now run the slug-canonicalize cascade before insert (reattach to
  the canonical page on a confident match instead of minting a phantom);
  `kind`/`notability` (mig 037 columns) are now threaded through `addFact` so
  facts decay correctly; a `forget_fact` on a fence-owned fact now survives a
  page re-put (reconcile spares tombstoned claims).
- **Facts: opt-in insert-time dedup/supersede** (`MEMEX_FACTS_DEDUP`, default
  OFF; paid classifier `MEMEX_FACTS_DEDUP_LLM`). Cosine-0.95 fast-path collapses
  duplicates; a budget-capped Haiku classifier resolves duplicate/supersede/
  independent, retiring the superseded fact. Candidate reads are tenant-scoped;
  fact text is prompt-sanitized before the Haiku call.

### Fixed
- **Calibration profiles scoped per source_id** (mig 060). `synth_calibration_
  profile` had no source axis, so the calibration phase blended all tenants into
  one global profile that `get_calibration_profile` then exposed. Profiles are
  now per-source; `getCalibrationProfile` honors the caller's read-source set;
  the single-tenant `default` path is unchanged (additive/idempotent backfill).

## [memex-v1.72.0] — 2026-07-03

### Security
- **Closed four latent multi-tenant read-scope holes** (found by an adversarial
  review; all latent because the OAuth/multi-tenant path is dormant today, but they
  must close before a second tenant):
  - **Operator-only tools.** `stats`, `advisor`, and the `jobs_*` queue tools expose
    brain-wide state with no per-source axis (another tenant's job payload/logs,
    whole-brain counts, migrations, internal-auth config). They are now refused for
    any authenticated tenant token (`authInfo` present) — the static daily bearer and
    the trusted-local/internal path (`authInfo === undefined`) keep full access.
    `source_health` stays tenant-scoped and reachable.
  - **Fail-closed floor made reachable.** `MEMEX_TENANT_FAIL_CLOSED` gated its sentinel
    on `auth.isPublic === true`, but every live OAuth caller is `isPublic:false`, so a
    scopeless authenticated principal still fell through to whole-brain read / `'default'`
    write. The floor now triggers for ANY authenticated principal with no grant
    (`auth !== undefined`); the static bearer (`auth === undefined`) is still never scoped.
  - **`resolveRequestedScope` IDOR landmine** (dead code, unwired) keyed "trusted" on
    `isPublic === false`, letting a future handler treat an OAuth tenant as trusted-local
    and hand it any/all sources; an empty grant also passed a requested source verbatim.
    Now keys trust on `auth === undefined` and fails closed on an empty grant.

### Added
- **Bedrock prompt caching for the contextual-LLM tier (~3x cheaper re-embed).**
  The Haiku client already uses the Converse API, so the per-chunk contextual call
  now places a `cachePoint` after the `<document>` block; consecutive chunks of the
  same document reuse the cached doc prefix (they run in one loop, inside the ~5min
  cache TTL). A full 4371-chunk re-embed's dominant doc-input cost drops ~two-thirds
  (cache reads bill ~10x cheaper). Fail-safe: a `ValidationException` on the cached
  attempt retries once uncached, and a sub-minimum prefix is silently uncached — so
  a region/model without caching degrades to the old cost, never an error. Cache
  read/write token usage is folded into the budget so the cap reflects real spend.
- **`scripts/init.sh` defaults to the Max-quality tier.** The installer now prompts
  for a feature tier (Max / Balanced / Free) with per-tier cost notes and writes the
  chosen flags into the generated `.env`; bare Enter = **Max** (the full paid
  experience), or set `MEMEX_INIT_TIER=free|balanced|max` non-interactively.
  The app's runtime code defaults stay OFF — a blind `git clone` never bills; the
  opt-in is the conscious `init.sh` run.

### Fixed
- **contextual-LLM cachePoint split now carries the `\n\n` separator** so the
  cached wire form is byte-identical to the uncached one — backfilled chunks and
  future index-time embeds feed Haiku the same prompt (the re-embed's whole point).
- Corrected the `MEMEX_RERANK` config-reference row: it is the cheap Haiku two-pass
  rerank (~$1–3/mo), not a free retrieval knob — moved to the Haiku section.

### Fixed
- **Green CI: the `jobs.test` quiet-hours case was a wall-clock time-bomb.** It
  enqueued jobs at the real clock but claimed them with a hard-coded `2026-07-01`
  date; once that date passed, `next_attempt_at <= now` excluded every job and the
  test failed (`Expected "L", Received undefined`). Anchor the enqueue `runAt` to a
  fixed past date so the case is time-independent. Production claim logic unchanged.

## [memex-v1.71.0] — 2026-07-02

### Added
- **Documented quality/cost tiers + the cheap `MEMEX_RERANK` alternative in the
  compose allowlist.** `docs/CONFIGURATION.md` now opens with a Free / Balanced /
  Max-quality tier table (paid = better quality, the recommended setup once usage
  is known) and `.env.example` mirrors it. The Haiku two-pass rerank
  (`MEMEX_RERANK`, ~$1-3/mo) is now allowlisted as the budget alternative to the
  paid Sonnet `MEMEX_GRAPH_RERANK` (the dominant per-search cost) — near-identical
  ranking quality at a fraction of the price. All runtime defaults stay OFF (a
  clone never surprises you with a bill); a tier is an explicit opt-in.

## [memex-v1.70.0] — 2026-07-02

### Added
- **Paid per-chunk contextual-retrieval LLM tier (`MEMEX_CONTEXTUAL_LLM`).** The
  full Anthropic "Contextual Retrieval" technique on top of the free deterministic
  wrapper: each chunk gets a unique Claude Haiku-generated blurb situating it within
  its whole document, prepended before embedding (better recall on ambiguous chunks).
  Opt-in, default-OFF, bounded by `MEMEX_CONTEXTUAL_LLM_BUDGET_USD` (default 5.0) —
  ONE shared budget across a whole `reindex --contextual` run. Fail-open: any budget
  skip / exhaustion / Bedrock error falls back to the deterministic `<context>title +
  synopsis</context>` prefix, so indexing never breaks; the run reports `llmContext`
  vs `deterministicFallback` counts, and a later `--contextual --force` with more
  budget upgrades the fell-back chunks. Document text is a stable leading prompt block
  (Bedrock prompt-caching left as a ~10x cost-saver follow-up). Covers `page://` docs
  (mail/calendar) the same as the deterministic tier.

## [memex-v1.69.0] — 2026-07-02

### Added
- **`memex reindex --contextual` — whole-corpus contextual-retrieval re-embed.**
  Turning on `MEMEX_CONTEXTUAL_RETRIEVAL` only wraps *newly indexed* documents, so
  the flag alone left the existing corpus on un-wrapped vectors (a mixed vector
  space). This new command re-embeds every embeddable chunk FROM THE DATABASE with
  the deterministic `<context>title + synopsis</context>` prefix — including
  `page://`-sourced docs (e.g. mail/calendar) that have no file on disk and that
  `reindex --all` (a disk sweep) can never reach. It is idempotent and resumable:
  it writes migration 057's previously-unused `chunks.contextual_embedded` marker,
  skips already-wrapped chunks (unless `--force`), and commits per-document so a
  crash never leaves a document half-wrapped. `--dry-run` sizes the workload,
  `--limit N` caps a batch. Code/`embed_skip` docs stay out of vector search (never
  given an embedding row). The wrapper is free/deterministic — no per-chunk LLM
  call — so a full re-embed costs only Titan embeddings. Run once after enabling
  the flag: `reindex --contextual`.

## [memex-v1.68.0] — 2026-07-02

### Added
- **Complete configuration reference (`docs/CONFIGURATION.md`) and a self-host
  deployment guide (`docs/DEPLOYMENT.md`).** The config reference enumerates every
  `MEMEX_*` flag grouped by concern with its default and a free/paid cost tag; the
  deployment guide is a linear zero-to-live how-to (Bedrock model access, terraform,
  secrets, Cloudflare Tunnel, MCP hookup, verify). README/llms.txt corrected: 61 MCP
  tools (was 55/25), Claude Haiku not Nova for utility calls, and the multi-source
  tenant-isolation posture (was mis-stated as "no multi-tenancy / single-user").

### Fixed
- **Paid Sonnet slices no longer silently refuse to spend when `MEMEX_FACTS_MODEL`
  is passed as an empty string.** A `${MEMEX_FACTS_MODEL:-}` docker-compose
  passthrough injects an empty string (not "unset") when the operator hasn't set
  the override. Every paid slice resolved its model with
  `?? process.env["MEMEX_FACTS_MODEL"] ?? DEFAULT_SONNET_MODEL` — and `??` does
  NOT fall through on `""`, so the model id became `""`, which is unpriced, so
  the budget guard refused every call ("budget exhausted before synthesis",
  `$0.0000` spent). Introduce `resolveFactsModel()` (uses `||`, treating an empty
  env value as unset) and route all seven paid-tier call sites (think, deep-synth,
  graph-rerank, relational-llm, take-ensemble, conversation-facts, and the base
  `callSonnet`) through it. Verified live: `memex think` now synthesizes.

## [memex-v1.67.0] — 2026-07-02

### Changed
- **Write-time tenant isolation: cross-tenant resolution, edge/tag tamper, and
  write fail-closed (multi-tenant hardening, migration 059).** The remaining
  adversarial-audit write-path holes are closed, all additive/behavior-neutral for
  the single-tenant deploy:
  - **Wikilink/verb/typed-link canonicalization is now source-scoped at write
    time.** `makeSlugResolver` gained an optional `sourceIds`; every DB stage
    (exact-tail, prefix-expansion, trigram, alias, existence) filters by it when
    set, threaded from the write call sites (`syncWikilinksForPage`,
    `syncVerbLinksForPage`, `syncTypedLinksForPage`). Previously a tenant's
    `[[people/alice]]` could resolve to another tenant's page; now it resolves
    within the writer's source. Unset (local/CLI) → whole-brain, unchanged.
  - **`links` and `tags` unique keys now include `source_id`** (migration 059:
    `UNIQUE(source_slug,target_slug,type,source_id)` and `UNIQUE(slug,tag,source_id)`),
    so a second tenant's `link`/`add_tag` for a triple/tag another tenant already
    has creates its OWN row instead of overwriting or no-op'ing the other tenant's.
    Collision-safe on live data — every existing row is `source_id='default'`, so
    the wider key is functionally identical on single-source data. All `ON CONFLICT`
    sites updated to match.
  - **Write-side fail-closed** (`effectiveWriteSourceIdForIngress`, gated on
    `MEMEX_TENANT_FAIL_CLOSED`, default-OFF): a non-local principal with no resolved
    write source is rejected (`permission_denied`) instead of silently defaulting
    to `default`; `appendPage` now requires the target page's `source_id` to match
    the caller's scoped write source and never adopts the found row's source.
  - **Gazetteer auto-link entry table is source-scoped** when a write source is
    present, so a tenant's auto-linking only sees its own entities; the cycle's
    corpus-wide sweep stays whole-brain.

## [memex-v1.66.0] — 2026-07-02

### Changed
- **Destructive write tools now scope by the caller's write source (multi-tenant
  hardening).** An adversarial audit found the destructive mutations operated by
  bare slug/id with no tenant filter — isolation rested on the `MEMEX_INTERNAL_TOKEN`
  env gate, not the caller's grant, so a future multi-tenant OAuth writer could
  delete/revert/forget another tenant's content by slug. `deletePage`,
  `restorePage`, `revertPage`, `removeLink`, `removeTag`, `forgetFact`, and
  `purgeDeletedPages` now thread the caller's single write source
  (`effectiveWriteSourceId`) and add `AND source_id = ...` to the mutation — a
  destructive op on a row outside the caller's write source matches zero rows (a
  clean no-op, never a cross-tenant delete). Symmetric to the memex-v1.58 read
  leak-close and additive: an unscoped (local CLI / internal) caller behaves
  exactly as before. Write scope is the caller's SINGLE write source, never the
  federated read set (a tenant may read a union but only delete within its own).

## [memex-v1.65.0] — 2026-07-01

### Added
- **`eval-replay run` CI regression gate.** The captured-query replay now exits
  non-zero when a run WITH a persisted baseline drops meaningfully — mean
  reciprocal-rank or hit-rate below the baseline by more than
  `EVAL_REPLAY_REGRESSION_EPS` (default 0.01) — so a pipeline can block a merge
  that silently degrades retrieval quality. A `--promote` run (which rewrites the
  baseline) and a baseline-less first run never gate. Exposed as pure predicates
  `isReplayRegression` / `evalRegressionEps` for testing; the fixture-eval hard
  gate (`eval`) is unchanged, this catches what real captured queries surface.

## [memex-v1.64.0] — 2026-07-01

### Added
- **Per-source (per-tenant) health breakdown.** In a multi-tenant deploy one
  tenant's broken ingestion/embedding was invisible inside the whole-brain
  average — you couldn't tell "which tenant is broken". `collectPerSourceHealth`
  reports, per `documents.source_id`, the document/chunk counts, embeddable vs
  embedded chunks, embed-coverage %, code-chunk count, and lag — with the NULL
  source folded into a visible `(unclassified)` bucket. Exposed as a new
  `source_health` MCP tool (scoped: a granted remote caller sees only its own
  sources; the whole-brain roll-up is added only for trusted-local/internal
  callers) and a `memex status --per-source` CLI view. An opt-in doctor check
  (`MEMEX_DOCTOR_PER_SOURCE=1`, non-blocking) WARNs when any single source has
  chunks but zero embeddings (a tenant whose embedding is broken). The existing
  whole-brain `BrainHealthMetrics` and the default doctor run are unchanged.

## [memex-v1.63.0] — 2026-07-01

### Changed
- **Source-aware page mirror identity (composite-PK precursor, additive).** The
  page→search-document bridge now keys each page's mirror document by tenant:
  `pageSourcePath(slug, sourceId)` returns `page://<sourceId>/<slug>` for a
  non-`default` source and the legacy `page://<slug>` for `default`/unset — so two
  tenants' same-slug pages map to DISTINCT search documents instead of colliding
  on one id. The 14 existing `default` pages keep their exact legacy mirror id
  (no live re-mirror, no orphans). A shared `PAGE_MIRROR_PATH_SQL` reconstructs
  the id from `(source_id, slug)` in both `reconcilePageMirrors` passes (the
  orphan-detection join is rewritten to be scheme-symmetric so a non-`default`
  mirror is never mis-flagged). `getChunksForPage` builds the tenant-aware id for
  a scoped read. This is the additive, reversible precursor to a future composite
  `(source_id, slug)` primary key — NO primary key is dropped and no migration is
  added here; the global `pages.slug` PK + `putPage`'s cross-source reject remain
  the deliberately deferred, operator-gated final step before two tenants can hold
  the same slug as separate rows.

## [memex-v1.62.0] — 2026-07-01

### Added
- **Fail-closed unprovisioned-tenant read policy (opt-in, default OFF).** With
  `MEMEX_TENANT_FAIL_CLOSED=1`, an authenticated PUBLIC principal that presents a
  token but resolves to NO source grant reads nothing instead of the redacted
  whole brain — `effectiveReadSourceIdsForIngress` returns an unownable sentinel
  source (`__memex_no_source__`) that keeps every read handler's `source_id`
  filter engaged and matches zero rows (closing the `[]`-means-all bypass where an
  empty scope array would skip the filter). Provably does NOT touch the daily
  static-bearer path (dispatched with no `authInfo`, so the guard is unreachable)
  nor trusted-local/OAuth-with-grant callers — all keep their exact current view.
  Default OFF: behavior is identical to today until the operator flips the flag
  for a multi-tenant deploy.
- **`reindex --reconcile-deletes` (opt-in).** A note deleted from the vault no
  longer lingers as stale evidence: after the on-disk walk, `reconcileDeletedDocuments`
  soft-deletes (via the existing `softDeleteDocuments` guard — `deleted_at`, clock
  invalidation, TTL purge cascade) every live document whose `source_path` is under
  the swept root but no longer exists on disk. Three safety guards prevent a
  partial sweep from over-deleting: a separator-safe under-root check, an
  existence probe, and a hard skip when the walk was truncated by a file/budget
  cap. Default OFF; the code-root sweep is intentionally not wired (its `--paths`
  can be a subset).

## [memex-v1.61.0] — 2026-07-01

### Added
- **Contract-level multi-tenant isolation test harness.** A systematic sweep
  (`tenant_isolation_contract.test.ts`, 22 read tools / 23 cases / 136 assertions)
  that seeds two tenants with deliberately colliding identifiers (shared entity
  name, shared code symbol, shared source path, shared page title, shared graph
  start node with per-source edges) and asserts every read tool — graph traversal,
  insights, facts/resolution, code graph, synthesis, search, whoami — honors the
  caller's `source_id` scope: a scoped read never returns the other tenant's
  content, always returns its own (positive control), and an unscoped local caller
  still sees both. **Result: no leaks** — proves the read-surface scoping holds
  across the full MCP surface. Documents two by-design facts: `list_concepts` is a
  global aggregate (no `source_id` on `synth_concepts`), and `pages.slug` is a
  global primary key (two tenants can't yet literally share a slug).

## [memex-v1.60.0] — 2026-07-01

### Added
- **`chunks.source_id` mirror (migration 058, Item 2 batch).** A nullable
  `chunks.source_id` column mirrors the parent `documents.source_id`, backfilled
  once from the parent and kept in sync by the write path (`indexer-tx.ts` stamps
  the authoritative post-upsert source on every chunk). No default (a NULL-source
  document's chunks stay NULL rather than freezing to `'default'` and mis-scoping),
  no FK (a cheap denormalized mirror), partial index on non-NULL. Behavior-neutral
  — retrieval still scopes transitively through the documents join today; the
  per-chunk mirror is for future per-chunk tenant scoping and targeted re-embed.

## [memex-v1.59.0] — 2026-07-01

### Changed
- **Utility LLM tier swapped from Amazon Nova Lite to Bedrock Claude Haiku.**
  memex now runs ONLY Anthropic models through AWS Bedrock. The utility tier —
  query intent classification, query expansion, friction-propose, skillify, and
  the quiet-hours synthesis chain (atoms/concepts/takes/calibration) — moves from
  `amazon.nova-2-lite` to `eu.anthropic.claude-haiku-4-5-20251001-v1:0` (verified
  ACTIVE + IAM-granted in eu-west-1). The shared helper `core/llm/nova.ts` is
  renamed to `core/llm/haiku.ts` (`callHaiku`, `DEFAULT_HAIKU_MODEL`, env
  `MEMEX_UTILITY_MODEL` — was `MEMEX_NOVA_MODEL`). Caching, count-caps, fail-open
  behavior, and the injectable test seams are unchanged. Note: Haiku is materially
  pricier per token than Nova Lite and intent runs per query, so utility spend
  rises; the synthesis chain stays count-capped, not USD-capped.

## [memex-v1.58.0] — 2026-07-01

### Changed
- **Multi-tenancy read-surface scoping (behavior-neutral, Item 2 batch).** Every
  remaining unscoped read arm now filters by `source_id` when a caller passes
  `sourceIds`, closing tenant-leak paths ahead of multi-tenant go-live. The chunk
  hydrate and the cache-hit `hydrateByIds` path gain a `documents.source_id`
  guard; graph-signals adjacency filters `links.source_id`; the structural
  code-edge frontier is NULL-tolerantly scoped; and the `query`, `get_tags`, and
  `page_versions` MCP tools now thread the caller's read-sources into their
  queries. Unscoped/local callers keep whole-brain behavior unchanged — no
  default change, inert on the single-tenant brain. Leak-lock cases added to
  `tenant_isolation` (query tool, get_tags, page_versions, hydrate, a poisoned
  cross-source cache row, graph-signals adjacency).

## [memex-v1.57.0] — 2026-07-01

### Added
- **Paid opt-in Sonnet slices S2–S6 (default OFF, budget-capped).** Five
  agent-layer slices, each gated behind its own env flag and a
  USD `BudgetTracker` — nothing runs, and no Bedrock call is made, until the
  operator sets the flag. All follow the proven conversation→facts / take-
  ensemble template (pre-flight `wouldExceed`, `record` hard ceiling,
  `sanitizeForPrompt` on untrusted text, tolerant JSON parse, injectable
  `SonnetFn` seam so tests never touch Bedrock):
  - **`think` — deep-synthesis pipeline (`MEMEX_THINK`).** New `memex think
    <question>` command + `core/synthesis/think.ts`: GATHER (hybrid page search
    + a keyword scan of `synth_takes`) → one Sonnet synthesis → structured
    `{answer, citations, gaps}` with `[ref]` citations to source paths / take
    keys. Reports across the corpus; never instructs. `MEMEX_THINK_BUDGET_USD`
    (default $1).
  - **Relational-recall LLM fallback (`MEMEX_RELATIONAL_LLM`).** When the
    deterministic regex arm misses a phrasing, `core/search/relational-llm.ts`
    asks Sonnet to extract the same `{kind, seeds, linkTypes, direction}` intent
    (validated against `KNOWN_LINK_TYPES`), then reuses the SAME edge fanout
    (`fanoutRelational`, refactored out of `relationalRecall`). Wired as an
    opt-in fallback in the `relational_recall` MCP tool.
  - **Graph-aware Sonnet rerank (`MEMEX_GRAPH_RERANK`).** Post-fusion reranker
    (`core/search/graph-rerank.ts`) that reorders the top hits with one Sonnet
    call given each hit's excerpt + a link-graph connectivity hint. Fail-open —
    any error/budget-skip returns the pre-rerank order. Distinct from the Haiku
    two-pass `MEMEX_RERANK`. Wired into `hybridSearch` before the trim.
  - **Deep-synthesis cadence (`MEMEX_DEEP_SYNTH`).** `core/synthesis/deep-synth.ts`
    runs the `think` pass over the top `synth_concepts` as standing questions,
    on quiet-hours cycle ticks only, under one shared USD cap; results are
    returned + logged (memex writes nothing back). Distinct from the Nova
    `MEMEX_DREAM_SYNTHESIS` tick.
  - **Contextual-retrieval embed wrapper (`MEMEX_CONTEXTUAL_RETRIEVAL`,
    migration 057).** LLM-FREE tier: `core/search/contextual-embed.ts` prepends a
    `<context>{title}\n{synopsis}</context>` header to each chunk's EMBEDDING
    INPUT only (canonical chunk text untouched); synopsis is the deterministic
    first two sentences of the page; code chunks bypass. Marker column
    `chunks.contextual_embedded` tracks re-embed targeting. The bulk
    `reindex --contextual` re-embed stays operator-gated (not shipped active).

## [memex-v1.56.0] — 2026-07-01

### Added
- **Multi-judge Sonnet ensemble for take grading (opt-in, default OFF).** With
  `MEMEX_TAKE_ENSEMBLE=1`, each queued forecasting take is graded by N Bedrock
  Claude Sonnet judges (temperature-diversified) instead of a single Nova pass;
  the verdict is the majority vote with the median confidence of the winners.
  Budget-capped (`MEMEX_TAKE_ENSEMBLE_BUDGET_USD`, default $1) with a per-call
  pre-flight estimate from the real prompt size, `MEMEX_TAKE_ENSEMBLE_JUDGES`
  (default 3). Ensemble grades carry provenance (`grader_model`, `judge_count`,
  migration 056) and a distinct `prompt_version` so they never collide with
  single-pass rows. Paid path — nothing runs until the flag is set; the default
  cycle is unchanged.

### Added
- **`near_symbol` + `walk_depth` structural search expansion (default OFF).**
  The `search` op gains two optional params: `near_symbol` anchors retrieval at
  a qualified symbol name, and `walk_depth` (0-2) expands the fused anchors
  through the code call graph (`code_edges_symbol`), scoring each structural
  neighbor `anchorScore × 1/(1+hop)`. New `core/search/structural-expand.ts`
  walks callers (direct `from_chunk_id`) + callees (resolve-phase
  `resolved_chunk_id`, else name-resolved) in batched per-hop queries, bounded
  by depth ≤ 2, a 50-wide frontier, and ≤ 200 fresh chunks/hop; tenant scope is
  enforced on `documents.source_id` (code edges carry none). Wired into
  `hybridSearch` pre-hydrate (cache bypassed; per-doc dedup widened for the
  walk). Inert on a prose corpus — code chunks only.

### Changed
- **Embedding width is configurable.** `core/embedding.ts` reads
  `MEMEX_EMBED_DIM` (fail-loud, default 1024 = Titan v2) instead of a hardcoded
  literal, so a future embedder swap is an env change, not a code hunt. No
  behavior change at the default.

### Fixed
- **`tool_defs` contract snapshot refreshed** to the current tool set (the
  memex-v1.53 code-intel tools + `whoami` + the new structural-search params), so the
  generated-vs-frozen equality test reflects the live MCP contract again.

## [memex-v1.54.1] — 2026-06-30

### Fixed
- **Conversation→facts model id.** `MEMEX_FACTS_MODEL` default corrected to the
  real EU Bedrock inference profile `eu.anthropic.claude-sonnet-4-6` (no
  `-v1:0` suffix), verified ACTIVE + invokable in eu-west-1. The EC2 instance
  role's `bedrock:InvokeModel` was widened (terraform `iam.tf`) to that
  inference profile + the `anthropic.claude-sonnet-4-6` foundation model, so
  the live container can run the extractor once `MEMEX_FACTS_EXTRACTION=1` is
  set. Sonnet stays region-locked via the existing off-region deny.

## [memex-v1.54.0] — 2026-06-30

### Added
- **Conversation→facts extraction (opt-in, paid).** A new
  `memex extract-conversation-facts <transcript>` command parses a chat
  transcript into turns (the deterministic conversation parser) and extracts
  structured facts from each turn with Bedrock Claude Sonnet, writing them into
  the `entity_facts` ledger. Default-OFF: a live run requires
  `MEMEX_FACTS_EXTRACTION=1`. Every run is bounded by a USD budget
  (`--budget`, default $1, `MEMEX_FACTS_BUDGET_USD`) — the `BudgetTracker` is a
  hard ceiling that stops the run when spend is reached, and refuses to invoke
  an unpriced model. Untrusted turn text is run through the prompt-injection
  sanitizer and DATA-fenced before the model sees it. The model is the EU
  Bedrock inference profile (`MEMEX_FACTS_MODEL`, default Sonnet 4.6); notes
  never leave AWS. Requires Bedrock model access for Claude Sonnet + an
  `iam.tf` invoke-permission widening before it can run live.

## [memex-v1.53.0] — 2026-06-30

### Added
- **Code-intelligence tools (`code_def`, `code_refs`, `code_blast`,
  `code_flow`).** Four deterministic, LLM-free MCP tools over the already-indexed
  code graph. `code_def` lists where a bare symbol is defined; `code_refs` lists
  all references (imports / type uses / non-call); `code_blast` walks the
  transitive callers (blast radius) grouped by hop depth; `code_flow` walks the
  transitive callees with terminal side-effect tagging (db / http / file_io /
  process_exec). The recursive walks are bounded by `depth` + `max_nodes` with
  cycle detection. Internal-ingress only (they surface private repo paths).
- **`whoami` MCP tool.** Introspects the calling identity — `client_id`,
  granted scopes, the write source, and the readable sources — for debugging the
  `client_credentials` multi-client setup. Returns only the caller's own auth
  context; `read_sources` is null when unscoped.
- **Content-date search filters (`since` / `until` / `lang` / `symbol_kind`).**
  `search` now accepts optional filters: `since`/`until` rank on a document's
  CONTENT date (new `documents.effective_date`, parsed at ingest from
  frontmatter `date`/`event_date`/`published` or a `YYYY-MM-DD` filename,
  falling back to `updated_at` via COALESCE), and `lang`/`symbol_kind` filter
  code chunks by language / symbol kind. Filters apply post-ranking and bypass
  the query cache. Migration 055 adds the column + a COALESCE expression index
  (grandfathered, no backfill).
- **Intent-gated recency.** Canonical/definitional queries ("who is X",
  "define X", a bare symbol) now skip the recency + salience decay multipliers,
  so an old-but-authoritative page is no longer buried by freshness on exactly
  the queries that want it. An explicit temporal bound ("…today", "…last week")
  re-enables freshness. Pure regex, no LLM.
- **Slug-prefix curation boost + hard-exclude.** An optional per-prefix
  authority multiplier (`MEMEX_CURATION_BOOST`) lets curated originals outrank
  bulk feeds inside one store, and a hard-exclude denylist
  (`MEMEX_SEARCH_EXCLUDE`, default empty) keeps fixtures / attachments / raw
  sidecars out of results.
- **Eval confidence bounds + per-query isolation.** `memex eval` now reports a
  hit-rate with a Wilson 95% CI (and a small-sample note below n=30), and one
  query throwing no longer aborts the whole run — it scores 0 and the run
  continues, with failures collected in an `errors[]` block.
- **Conversation/chat-transcript parser.** A pure, deterministic
  `parseConversation` turns an exported chat log (iMessage / Slack / Telegram /
  WhatsApp / Discord / IRC / plain transcript) into structured
  `{ speaker, timestamp, text }` messages. No LLM.

### Security
- **DSN / credential redaction in logs.** A new scrubber strips postgres DSNs,
  `password=` / `user=`, and bare IPv4s from error text before it is logged, so
  a postgres-js connection error can no longer write the live credential to the
  operator log on the public-ingress error path.
- **Prompt-injection sanitizer for untrusted corpus.** Note/skill/search-miss
  text injected into the Nova synthesis and friction-propose prompts is now run
  through a shared injection-pattern scrubber + length cap, cutting the trivial
  "ignore prior instructions" surface.

### Fixed
- **Frontmatter empty-scalar bug.** A bare `key:` with no value (e.g. a blank
  `date:`) was stored as `[]` (an array) instead of `""` (a string), breaking
  every `typeof === "string"` reader. It now yields `""`, and is promoted to an
  array only when list items actually follow.

## [memex-v1.52.0] — 2026-06-29

### Added
- **Opt-in auto-think (background synthesis).** A new `MEMEX_DREAM_SYNTHESIS=1`
  flag opts memex's existing Nova synthesis chain (atoms → concepts → takes →
  grading → calibration) into the maintenance cycle, running during quiet hours
  only and writing to the isolated `synth_*` store (read via `list_concepts` /
  `list_takes` / `get_calibration_profile`). Default-OFF — the brain stays
  pure-retrieval unless you enable it. Count-capped per phase
  (`MEMEX_DREAM_SYNTHESIS_MAX_*`), Nova Lite, idempotent (re-runs on an unchanged
  corpus are no-ops).

## [memex-v1.51.0] — 2026-06-29

### Added
- **Self-issued OAuth 2.1 (`client_credentials`).** memex is now its own
  authorization server — no external identity provider required. Register a
  client with `memex auth register-client <name> --scopes "read write" --source
  <id>`, exchange its credentials at `POST /token` for a `memex_at_…` access
  token, and present that token as `Authorization: Bearer` on `/mcp`. Each token
  is scoped to its client's source set. New CLI: `auth register-client`,
  `list-clients`, `revoke-client`, `grant-token`. Enable with
  `auth.selfIssued.enabled: true` in `memex.yml` (default-off). The `/token`
  endpoint is per-IP rate-limited.

### Removed
- **External-IdP JWT auth path.** The optional third-party JWT/JWKS verifier is
  gone, superseded by the self-issued provider above. Removes a network
  dependency and the need to run a separate identity provider.

### Fixed
- **Bloated `frontmatter` from a bad ingest path.** A document whose metadata
  arrived as a non-object (raw content mis-passed as frontmatter) was stored as a
  multi-megabyte JSON scalar, wasting space and reading back as empty metadata.
  Ingest now coerces any non-object frontmatter to `{}` at the write boundary.

## [memex-v1.50.0] — 2026-06-29

### Changed
- **Cycle entity-extraction is now INCREMENTAL.** The extractor re-processes
  only changed docs instead
  of the whole corpus; memex re-walked EVERY
  document every tick (the cycle's heaviest phase, ~1.4 GB / 30 s). memex has no
  cycle sync phase to source a changed-set, so it uses its OWN watermark idiom
  (the one migration 051 already uses for link extraction): migration 054 adds
  `documents.entities_extracted_at`, and `core/extract.ts` selects only stale
  docs — never extracted, extractor version (`ENTITY_EXTRACTOR_VERSION_TS`)
  bumped, or re-indexed since. The cycle runs incremental by default; `extract
  --all` forces a full walk. Each processed doc is stamped to
  `GREATEST(read updated_at, versionTs)` — the `updated_at` arm gives the D4 race
  fix (a concurrent re-index re-stales it), and lifting to the version floor
  stops a doc edited before the current extractor version from re-extracting
  forever. First run after the migration is one final full walk (NULL
  grandfathers every doc), then steady-state incremental.

## [memex-v1.49.0] — 2026-06-29

### Changed
- **Frontmatter inference moved to ingest; the recurring cycle phase removed.**
  Inference now runs ONCE per file at import (a pure `inferFrontmatter(path,
  content)`) with NO frontmatter cycle phase; memex had drifted into a recurring
  DB phase that re-scanned every document each tick (the OOM source). New
  `core/frontmatter-inference.ts` (`inferFrontmatter` / `serializeFrontmatter` /
  `applyInference` + the date/title helpers) is wired into `indexDocument` —
  content lacking a `---` header gets an inferred one (title from first H1 /
  filename, type `note`, date from filename) before chunking;
  `IndexFileOptions.inferFrontmatter` (default on) opts out. The
  `core/cycle/frontmatter-inference.ts` phase is DELETED and dropped from the
  cycle (now 12 phases, not 13), so the
  `MEMEX_CYCLE_SKIP_PHASES`/`FM_BATCH`/`FM_MAX_BYTES` OOM band-aids are no longer
  needed. NOTE: `DIRECTORY_RULES` ships empty — the default rule keeps inference
  path-agnostic; operators extend it locally. Retroactive backfill of
  already-stored headerless docs is `reindex --all` (re-ingest re-infers), not a
  timer.

## [memex-v1.48.0] — 2026-06-29

### Fixed
- **Ingest content-size cap on the in-memory path (the 30 MB-frontmatter root
  cause).** The 5 MB ingest cap must sit at BOTH entry points — the file path
  AND the in-memory content path (the remote MCP write passes caller-supplied
  content straight in and bypasses the file-size check). memex had only the
  file-path cap (`indexFile`); `indexDocument` — reached by the remote `index`
  tool, the page mirror, and embed-stale — had none, so an unbounded document
  could be stored (the live brain accumulated 18–30 MB-frontmatter voicenote/gcal
  docs this way, which then OOM-killed the cycle). Added the guard: `indexDocument`
  now rejects `Buffer.byteLength(text) > 5 MB` (hardcoded). Covers every
  in-memory caller in one place. NOTE: this stops NEW oversized docs; the ~436 MB
  already stored needs a separate one-off cleanup.
- **Cycle lock TTL 30 → 5 min + sub-TTL refresh + fast skip-retry.** A crashed
  container left a 30-min cycle lock; a new container (different Docker hostname →
  cross-host, not reap-eligible) couldn't supersede it until the TTL lapsed, and a
  skipped tick re-armed a full 6 h later — so the cycle stalled. The fix drops
  the lock TTL 30 → 5 min with an active sub-TTL
  refresh: `LOCK_TTL_MINUTES = 5`, the heartbeat refresher fires every 30 s (was
  10 min) to keep a healthy long run alive under the short TTL, and a lock-
  contended tick now re-arms within the TTL window (`nextTickDelayMs`) instead of
  the full interval. A crashed cross-host holder's row now TTL-expires within
  5 min and the next tick's host-agnostic `tryAcquireDbLock` upsert reclaims it.

## [memex-v1.47.0] — 2026-06-29

### Fixed
- **`frontmatter-inference` cycle phase — keyset-paginated to stop the OOM
  SIGKILL (the real fix behind the memex-v1.46.0 skip).** Frontmatter inference belongs
  at import, ONE file at a time (`inferFrontmatter(path, content)`) — not as a
  cycle phase; memex had added it as a DB phase that materialised EVERY doc + its
  chunk-0 content in a single query, which spiked anon memory enough to OOM-kill
  the cycle process at this phase's start on the small live host. Reworked to a
  bounded-iteration pattern: keyset-paginate by id (`MEMEX_CYCLE_FM_BATCH`,
  default 100), pull chunk-0 via a `LIMIT 1` correlated subquery capped at 64 KB
  (`LEFT()`), so peak memory is O(batch) not O(corpus). Re-enables the phase
  without the `MEMEX_CYCLE_SKIP_PHASES` workaround.

## [memex-v1.46.0] — 2026-06-29

### Added
- **`MEMEX_CYCLE_SKIP_PHASES` — operator escape hatch to drop a defective cycle
  phase.** A CSV of phase names removed from every tick (`recipes/cycle.ts`
  `parseSkipPhases`), so a phase with a live defect can be isolated WITHOUT
  losing the rest of the maintenance cycle while the defect is root-caused. Used
  on the live brain to skip `frontmatter-inference` — the phase whose start
  consistently SIGKILLs the tick (a hard OOM the GC + 3000m cap of memex-v1.45.0
  reduced but did not eliminate; needs a local heap-profile to root-cause). With
  it skipped the cycle runs end-to-end (lint → … → snapshot) and writes a fresh
  `cycle_snapshots` row again, so re-embed / link-reconcile / salience / the
  `cycle-freshness` signal all resume; the optional frontmatter back-fill is the
  only deferred phase. Wired through the compose env.

## [memex-v1.45.0] — 2026-06-28

### Fixed
- **Cycle GC between phases + raise the memory cap — the cycle was being
  SIGKILLed mid-tick by its own container limit.** The per-phase RSS telemetry
  (memex-v1.44.0) + the container logs nailed it: the serve PID 1 dies silently (NO JS
  exception — a SIGKILL signature) right as `frontmatter-inference` starts, then
  the boot sequence reappears (Docker restarts it). The cycle's cumulative
  working set (un-GC'd phase garbage + page cache) climbs across phases —
  lint 1080MB, extract 1367MB, … — and trips the cgroup `mem_limit`, OOM-killing
  the process before a snapshot is written. Two fixes: (1) `core/cycle/index.ts`
  forces a full GC after every phase (`Bun.gc(true)`, `MEMEX_CYCLE_GC=0` to
  disable) so each phase's intermediate allocations are reclaimed before the next
  starts, lowering the cumulative peak; (2) the `mem_limit` default rises 2600m →
  3000m (the kernel had tolerated ~3.48 GB before the cap; 3000m gives the cycle
  room while still leaving headroom for cloudflared + the system on the ~3.7 GB
  host). The standing `cycle-freshness` doctor check (memex-v1.41.0) verifies recovery.

## [memex-v1.44.0] — 2026-06-28

### Fixed
- **Contain the cycle OOM + add per-phase memory telemetry.** Diagnosed the live
  cycle stall to a kernel OOM-kill: a bun cycle process reached 3.48 GB RSS on
  the ~3.7 GB host (dmesg `Out of memory: Killed process … (bun) anon-rss:3478424kB`,
  `global_oom`), which killed the process mid-tick, took its in-process timers
  with it (so neither the phase timeout nor the lock refresher could fire), and
  stranded the cycle lock — the maintenance cycle never wrote a snapshot. Two
  changes: (1) `docker-compose.yml` gains `mem_limit` (default 2600m, tunable via
  `MEMEX_MEM_LIMIT`) so a runaway is a clean cgroup OOM-kill + restart of the
  memex container instead of a kernel global-OOM that kills an arbitrary process
  and strands the lock; (2) the cycle logs `rss=<MB>` after each phase
  (`MEMEX_CYCLE_RSS_LOG=0` to silence) so the spiking phase is named — the
  small live corpus (658 docs / 4303 chunks / ≤21 KB chunks, no duplicate
  chunk-0 rows) means the 3.48 GB is not a simple materialisation, and the
  per-phase RSS pins down the real allocator for a targeted follow-up fix.

## [memex-v1.43.0] — 2026-06-28

### Fixed
- **Per-phase cycle timeout — a hung maintenance phase can no longer wedge the
  whole tick.** Found live after the memex-v1.42.0 first-tick fix made the cycle run
  again: a phase (the live tick stalled around `frontmatter-inference`) hung in
  an `await` that never resolved — the phase loop never advanced, `runCycleOnce`
  never returned, and the cycle loop's `finally` never released the db-lock, so
  the cycle stalled (no snapshot, lock stuck past its TTL, healthy container).
  `core/cycle/index.ts` now wraps each phase in `withPhaseTimeout` (default 15
  min, `MEMEX_CYCLE_PHASE_TIMEOUT_MS=0` disables): a phase that exceeds the
  deadline rejects, is recorded as a `fail`, and the cycle proceeds through its
  remaining phases (including `snapshot`) and releases the lock — liveness over
  the leaked in-flight work, bounding each phase with its own deadline.
  The underlying reason a specific phase hangs (likely a Bedrock/Nova call with
  no client timeout) is a follow-up; this bounds the blast radius so one phase
  never stalls the cycle again.

## [memex-v1.42.0] — 2026-06-28

### Fixed
- **Maintenance cycle starved on a frequently-redeployed brain — first tick now
  fires 60s after boot, not a full interval later.** Root-caused from the
  memex-v1.41.0 `cycle-freshness` check flagging the live cycle 53h stale: the loop
  scheduled its FIRST tick a full `intervalMs` after boot (the prod default is
  6h), and every container recreation (deploy / OOM restart) reset that timer —
  so a brain redeployed more often than its interval never completed a tick, and
  its snapshots / re-embed / link-reconcile / salience passes never ran.
  `recipes/cycle.ts` now defers the first tick by `firstTickDelayMs(intervalMs)`
  = `min(intervalMs, 60s)` (tunable via `MEMEX_CYCLE_FIRST_TICK_DELAY_MS` for a
  tiny instance where 60s of boot contention is still too eager); subsequent
  ticks keep the full interval. A sub-minute test interval keeps its own
  cadence. Deploying this also remediates the live symptom: the 60s tick's
  `tryAcquireDbLock` reclaims the stranded TTL-expired lock and writes a fresh
  snapshot.

## [memex-v1.41.0] — 2026-06-28

### Added
- **`cycle-freshness` doctor check — maintenance-cycle liveness probe.** The
  cycle (re-embed, reconcile-links, recompute-salience, snapshot) appends a
  `cycle_snapshots` row every tick, but nothing watched its liveness: a wedged
  loop (stuck db-lock, exception loop) surfaced only via the downstream
  `links-extraction-lag` proxy. `core/cycle-freshness.ts` `checkCycleFreshness`
  reads `MAX(captured_at)` and classifies it warn (>6h) / fail (>24h), thresholds
  overridable via `MEMEX_CYCLE_FRESHNESS_WARN_HOURS` / `_FAIL_HOURS`. Zero
  snapshots is informational (`ok`), not a failure — a fresh brain or a deploy
  that never enabled the cycle loop has none; the signal is an established
  stream going stale. Wired into `memex doctor` (brain category). Staleness is
  WARN-only by default — a deploy that ran the cycle then disabled it keeps old
  snapshots, and a hard `exit 1` there would cry wolf; `MEMEX_CYCLE_FRESHNESS_ENFORCE=1`
  opts into a real failure for a deploy that wants `doctor` to gate on cycle
  liveness. A brain-only `cycle_freshness` check over memex's single snapshot
  stream. The timestamp is projected via `to_char` ISO, not the DateStyle-fragile
  `::text`. Surfaced by the gap-review workflow sweep.

## [memex-v1.40.0] — 2026-06-28

### Fixed
- **`pages.last_retrieved_at` write-back — the missing producer for the
  context-volunteer "used" stat.** Migration 024 added `last_retrieved_at` and
  `core/context/volunteer.ts` consumes it (the `stats:true` per-arm precision
  feedback derives `used` from `pages.last_retrieved_at > volunteered_at`), but
  nothing ever wrote the column — so it stayed NULL and the `used` count was
  structurally always 0. `core/last-retrieved.ts` `bumpLastRetrievedAt` now
  stamps `last_retrieved_at = NOW()` when the `page_get` op surfaces a page,
  making the volunteer precision feedback real. The producer uses a 5-minute
  throttle (a hot page surfaced by many fetches doesn't pile up MVCC row
  versions), is best-effort (any failure is swallowed with a warn — the op result
  is never affected), and is default-on with a `MEMEX_TRACK_RETRIEVAL=0` opt-out.
  It is keyed on the `slug` PK (the consumer joins on slug) and awaited in the op
  handler rather than fire-and-forget (memex is single-holder, so it needs no
  dangling-promise drain apparatus, for negligible added latency). `page_get` is
  the only call site — search hits are chunk/document-
  level and carry no page slug, so they don't feed the page-level signal.

## [memex-v1.39.0] — 2026-06-28

### Added
- **`memex reindex --rechunk-stale` — targeted chunker-version remediation.**
  Completes the chunker half of the shared version-watermark follow-up (the link
  half shipped in memex-v1.38.0). A `chunker_version` bump (migration 052) was
  DETECT-ONLY: the doctor `chunker-version-lag` count rose but only a natural
  reindex cleared it, and `reindex --all` re-embeds the WHOLE corpus.
  `--rechunk-stale` re-indexes ONLY the documents whose stamped
  `chunker_version` is below the current value for their kind — re-chunking +
  re-embedding just the stale subset. `listStaleChunkerDocIds` (sharing the
  `countStaleChunkerDocs` predicate so the two never drift) feeds a
  `forceStaleChunker` mode in `sweepVault`: a walked vault file whose document
  is stale is re-indexed regardless of mtime, which re-stamps the current
  version and clears staleness. Because memex stores no full document body (only
  `chunks.content`), remediation re-reads the source file from the vault —
  `--rechunk-stale` targets the subset worth re-reading. Operator-
  triggered (no surprise Bedrock cost); markdown/vault only (the code corpus is
  a follow-up). Inert until a chunker constant is bumped (both are 1 today).

## [memex-v1.38.0] — 2026-06-28

### Added
- **`memex extract --stale` — incremental link re-extraction sweep.** Bumping
  `LINK_EXTRACTOR_VERSION_TS` (or any page edit) marks pages stale; until now
  that was DETECT-ONLY (the `links-extraction-lag` doctor count rose and only
  fell as each page was next written). The sweep re-runs the SAME link-sync set
  the MCP `page_put` path runs — wikilinks + gazetteer mentions + typed-NER +
  verb-context, each behind its own opt-in gate — over every stale page in
  keyset batches, then advances the watermark. `core/links-stale-sweep.ts`
  (`extractStaleLinks`) + `listStalePagesForExtraction` /
  `markPagesExtractedBatch` in `core/links.ts`; flags
  `--source-id S`, `--catch-up`, `--dry-run`, `--json`. It keysets on the `slug`
  PK, uses one `engine.query` (no postgres/pglite branch), and has no timeline
  arm (memex's put path extracts links only). The D4 race fix stamps
  each page's READ `updated_at` (full-µs `to_char`, not a ms-truncated JS Date)
  so a concurrent edit keeps the page stale for the next run; the stamp is
  lifted to `GREATEST(updated_at, versionTs)` so a page last edited BEFORE the
  current extractor version still clears memex's version-staleness arm and the
  sweep converges (code-reviewer caught the version-arm gap; fixed + regression
  test). Default batch 50 (`MEMEX_EXTRACT_STALE_BATCH`), 30-min budget
  (`MEMEX_EXTRACT_TIME_BUDGET_MS`, `--catch-up` to ignore). Closes the
  link half of the shared version-watermark auto-remediation follow-up.

## [memex-v1.37.0] — 2026-06-28

### Added
- **Admin Calibration page — the SPA's sixth page; admin surface complete.**
  `GET /admin/api/calibration/profile` (requireAdmin-gated, null-safe) reads the
  latest `synth_calibration_profile` scorecard via the existing
  `getCalibrationProfile` (the synthesis calibration the cycle already computes);
  `admin/src/pages/Calibration.tsx` renders accuracy + the
  correct/incorrect/partial/unresolvable breakdown, the model id, bias tags, and
  pattern statements (all React-escaped text). Empty-state until a synthesis
  calibration run exists. SVG calibration charts are a follow-on; the scorecard is
  the core. The admin dashboard now carries its full six-page nav (Dashboard ·
  Agents · Request Log · Jobs Watch · Calibration, behind Login).

## [memex-v1.36.0] — 2026-06-28

### Added
- **Admin SSE live-activity feed (`/admin/events`) + Dashboard live tail.**
  `src/http/admin-events.ts`
  adds a process-local pub/sub bus (capped at 50 concurrent streams, 25s
  keepalive). Every MCP tool call publishes a REDACTED event (known-only
  operation name, caller identity, latency, ok status — never raw params) from
  the dispatch site, fire-and-forget so it can never block or fail the call. The
  `GET /admin/events` route (requireAdmin-gated, `text/event-stream`) streams
  them to each connected admin browser; the Dashboard's Live Activity table
  consumes the feed via `EventSource`. Backpressured clients drop the frame (not
  the connection); dead clients are evicted on first failed write. Reviewed by
  codex + security-engineer: no CRITICAL/HIGH — hot-path-safe, redacted,
  auth-gated, DoS-capped; the `agent` field is React-escaped on render.

## [memex-v1.35.0] — 2026-06-28

### Added
- **Opt-in DB request-log sink (`MEMEX_REQUEST_LOG_DB`).** Populates the
  `mcp_request_log` table (migration 046) the admin Request Log page reads —
  memex's default request observability stays the JSONL audit trail + console
  line; this adds a third, opt-in sink (default OFF). `src/mcp/request-log-db.ts`
  `logToolCallToDb` inserts one redacted row per tool call (known-only operation
  name, caller identity, latency, ok status, the param SUMMARY — never raw
  values), wired fire-and-forget at the MCP dispatch site so a logging failure
  can never fail the call. The Request Log page goes live once the flag is set.

### Changed
- Scrubbed stray private identifiers from `CHANGELOG.md`, `TODO.md`,
  and the entity-salience example fixtures (neutral sample names) to keep the
  public repo free of any non-public project/person names.

## [memex-v1.34.0] — 2026-06-28

### Added
- **Admin surface — increment B3: Request Log + Jobs Watch (feed pages).** Two
  read-only A2b endpoints + their SPA pages complete the admin dashboard's
  five-page nav. `GET /admin/api/requests?page=N` paginates `mcp_request_log`
  (the table exists from migration 046; a request-logger populates it — empty
  until then); `GET /admin/api/jobs/watch` returns job status counts + the 25
  most-recent jobs. Both behind the single `requireAdmin` gate; `LIMIT`/`OFFSET`
  are bound params and `error_message`/`last_error` are capped at 300 chars in
  SQL (codex hardening). New `RequestLog.tsx` (paginated table) + `JobsWatch.tsx`
  (status metrics + a 15s-polling recent-jobs table). codex reviewed (no
  injection; perf-at-scale + error-truncation LOWs addressed). An SSE
  `/admin/events` live feed and a Calibration page are deferred — they
  need an event bus and a calibration backend that memex does not have; the
  Jobs Watch poll + the Dashboard 30s refresh cover the live-status need.

## [memex-v1.33.0] — 2026-06-28

### Added
- **Admin surface — increment B2: the Agents provisioning page.** A new
  `admin/src/pages/Agents.tsx` + sidebar nav: lists the tenant `source_grants`,
  with modals to register a tenant source and provision a JWT-subject grant
  (write source + comma-separated federated-read ids), and a per-row revoke.
  Drives the already-shipped A2 endpoints (`/admin/api/grants`, `sources`,
  `revoke-grant`) — no new backend. The page is modeled on memex's `sources` +
  `source_grants` tenancy, reusing the existing admin CSS. codex reviewed (no XSS — React
  auto-escapes server data; a duplicate React-key LOW was fixed). Built into the
  served SPA. The live feed pages (B3) are next.

## [memex-v1.32.0] — 2026-06-28

### Added
- **Admin surface — the dashboard is live at `/admin` (increments B1 + C).** The
  Vite/React admin SPA (`admin/`, React 19 + Vite 6) now builds in a dedicated
  Dockerfile `admin-builder` stage and is served at `/admin` from Bun.serve.
  B1 ships the scaffold + Login (bootstrap-token / magic-link model) + Dashboard
  (corpus counts + brain health from `/admin/api/full-stats`), with `api.ts`
  wrapping the A2 endpoints. C adds `src/http/admin-static.ts` — it serves the
  built `admin/dist` (resolved relative to the module, `/app/admin/dist` in the
  container) with an `index.html` SPA fallback, dispatched only for `GET /admin*`
  AFTER the auth routes (A1) and the data API (A2) so those always win. A
  `resolve()`+`relative()` path-boundary guard blocks traversal out of `dist`
  (the string-prefix form codex flagged is fixed). Only the static `dist` crosses
  from the builder stage — React/Vite/node_modules never reach the runtime image.
  The Agents provisioning page (B2) and the live feed pages (B3) extend the SPA
  next. codex reviewed the static serve + Dockerfile.

## [memex-v1.31.0] — 2026-06-28

### Added
- **Admin surface — increment A2: data + provisioning endpoints.** The
  `/admin/api/*` routes the admin SPA reads, on Bun.serve (`src/http/admin-api.ts`).
  Shaped around memex's tenancy model — memex provisions tenant `sources` +
  JWT-subject `source_grants`, so the handlers wrap the SAME provisioning core
  the `tenant` CLI uses (`core/sources.ts`,
  `core/tenant-grants.ts`) plus the brain stats: `GET /admin/api/full-stats`
  (brain health + corpus counts), `GET /admin/api/grants` (list), `POST
  /admin/api/sources` (register a tenant source), `POST /admin/api/grants`
  (provision a subject grant), `POST /admin/api/revoke-grant`. A single
  `requireAdmin` gate fronts the whole surface before any engine work, with
  per-route checks kept as defense-in-depth. Reviewed by codex +
  security-engineer: no CRITICAL/HIGH; the LOWs (generic 500 instead of leaking
  SQL error text, strict `read[]` validation, auth-before-engine) were fixed.
  Increment B (the SPA) and C (embed + serve) follow.

## [memex-v1.30.0] — 2026-06-28

### Added
- **Admin surface — increment A1: cookie + magic-link auth.** First slice of the
  full admin surface. `src/http/admin.ts`
  (`createAdminAuth`) mounts the `/admin` auth routes on Bun.serve, an
  express→Bun adaptation: `POST /admin/login` (bootstrap token → constant-time
  `sha256` compare → 24h session cookie), `POST /admin/api/issue-magic-link`
  (`Authorization: Bearer <bootstrap>` → a 5-minute single-use nonce URL),
  `GET /admin/auth/:nonce` (single-use redemption → 7d session + redirect),
  `POST /admin/api/sign-out-everywhere`, and a `requireAdmin` check. Sessions +
  nonces are in-memory (LRU-capped); the cookie is HttpOnly + SameSite=Strict +
  conditional-Secure. The public bearer guard exempts `/admin*` (admin carries
  its own auth); `serve.ts` mints the bootstrap token from `MEMEX_ADMIN_BOOTSTRAP`
  or an ephemeral per-run value. Reviewed by codex + security-engineer: no
  CRITICAL/HIGH; the MEDIUM (rate-limit `/admin/login`) and LOWs (cf-connecting-ip
  rate key, malformed-nonce 401-not-500) were fixed. Increments A2 (data +
  provisioning endpoints), B (the SPA), and C (embed + serve) follow.

## [memex-v1.29.0] — 2026-06-28

### Added
- **Verb-context inference wired into the edge writer (`syncVerbLinksForPage`).**
  Completes the memex-v1.28.0 inference core: with `MEMEX_LINK_VERB_INFER=1` (default
  OFF), a page write derives typed edges (`works_at` / `invested_in` / `founded`
  / `advises`) from the prose around each `[[wikilink]]` and persists them.
  Migration 053 widens the `links.link_kind` CHECK to add a distinct `verb_ner`
  origin, so prose inference DELETE-replaces ONLY its own edge set — it never
  touches `plain` (wikilink + gazetteer) or `typed_ner` (frontmatter typed-links)
  edges, and yields to an explicit/frontmatter edge on the same
  `(source, target, type)` via `ON CONFLICT DO NOTHING`. Wired as a separate
  source after `syncTypedLinksForPage` at `page_put` / `page_append` /
  `page_revert`. Reviewed: codex confirms the DELETE scoping is collision-free,
  the CHECK swap is lock-safe on the single-connection boot apply, and the
  yield-to-frontmatter loop is stable. `verb_ner` is an internal raw-SQL origin
  (not a valid explicit `addLink` input). This closes the bare-wikilink +
  verb-context backlog item — the full link-extraction surface.

## [memex-v1.28.0] — 2026-06-28

### Added
- **Verb-context link-type inference core (`inferLinkType`).** A deterministic
  (LLM-free) wikilink edge-typing pass: `inferLinkType`
  classifies a `[[target]]` edge from the prose around the mention —
  `founded > invested_in > advises > works_at` per-edge verbs, then a
  person→`companies/*` page-role prior (`investor > advisor > employee`), else
  `mentions`. `src/core/link-verb-infer.ts` carries the verb regexes
  (calibrated against a rich-prose corpus),
  `edgeContextWindow` (the ~240-char per-edge window), and the opt-in flag
  `MEMEX_LINK_VERB_INFER` (default OFF). Reviewed: codex confirms the regexes +
  precedence are internally consistent. This ships the inference KERNEL with
  unit tests; the live edge-writer wiring is deferred (see below) because
  prose-inferred types collide with the existing frontmatter typed-links and
  gazetteer edges in the wikilink DELETE-replace and need a distinct edge-origin
  discriminator first.
- **`[[bare-name]]` wikilink resolution — confirmed already covered (no change).**
  A generic bare-wikilink pass + basename matching is already
  covered by memex's `extractWikilinks` (which captures every `[[…]]`, not just
  dir-qualified) feeding the `slug-canonicalize` resolver's exact-tail and prefix
  basename stages. memex's 5-stage confidence cascade already handles this
  (arguably richer); nothing to add.

## [memex-v1.27.0] — 2026-06-28

### Added
- **Per-document chunker version (`chunker_version`).** Re-chunk-on-bump
  detection for memex's document/chunk model. Migration 052 adds
  `documents.chunker_version SMALLINT NOT NULL DEFAULT 1` (grandfather: every
  existing doc reads version 1). `MARKDOWN_CHUNKER_VERSION` (recursive.ts) and
  `CODE_CHUNKER_VERSION` (code.ts) — both start at 1; bump one when its splitter
  logic changes to mark the affected corpus for re-chunk + re-embed. The version
  is stamped onto the document in the index UPSERT (a reindex re-chunks under the
  current splitter and advances the stamp; a metadata-only re-put preserves it).
  `core/chunker-version.ts` `countStaleChunkerDocs` counts documents below the
  current version for their kind (the predicate branches on
  `frontmatter->>'kind' = 'code'` — independent markdown/code namespaces), and a
  new informational `chunker-version-lag` doctor check surfaces the backlog
  (ok:true). Implementation notes: single `engine.query`; no OpenAI
  cost-prompt (memex is Bedrock). Distinct from the inert
  source-level `sources.chunker_version` stub (migration 024), left untouched.

## [memex-v1.26.0] — 2026-06-27

### Added
- **Link-extraction freshness watermark (`LINK_EXTRACTOR_VERSION`).** A
  `links_extracted_at` freshness design. Migration 051 adds a
  nullable `pages.links_extracted_at TIMESTAMPTZ` (+ a `(source_id,
  links_extracted_at)` index, no backfill — every existing page reads stale until
  next written, which is the point). `core/links.ts` gains
  `LINK_EXTRACTOR_VERSION_TS` (bump it when extractor logic changes to force a
  re-sweep), `stampLinksExtracted(engine, slug)`, and
  `countStalePagesForExtraction(engine, {sourceIds, versionTs})` with the
  staleness predicate — a page is stale when `links_extracted_at IS NULL OR <
  VERSION_TS OR updated_at > links_extracted_at`. The watermark is stamped after
  the full link-sync set (wikilinks + gazetteer mentions + typed-NER) on
  `page_put` / `page_append` / `page_revert`, so it advances past the page's own
  `updated_at` and reads clean until the next edit. A new informational
  `links-extraction-lag` doctor check surfaces the stale backlog (ok:true — a
  brain can legitimately run with un-extracted pages). Implementation notes:
  single `engine.query` (no postgres/PGLite branch), stamp at the dispatch put
  paths (memex syncs links there, not in a bespoke engine method). Known
  limitation (no batch `extract --stale` sweep yet): the watermark
  advances only on a page write, so bumping `LINK_EXTRACTOR_VERSION_TS` is
  detect-only — it surfaces the version backlog in the doctor but does not
  auto-remediate untouched pages until a stale-sweep command lands (tracked in
  TODO). The NULL and edited-since arms are fully remediated by the inline stamp.

## [memex-v1.25.0] — 2026-06-27

### Added
- **db-lock full lifecycle: active auto-takeover, cleanup-registration, and an
  inspect/reap surface.** The cycle lock shipped as a simplified TTL+steal-grace
  primitive; this completes the `db-lock` lifecycle.
  `tryAcquireDbLock` now reclaims a provably-dead **same-host** holder
  immediately (PID-probe + grace window, `classifyHolderLiveness` /
  `isHolderDeadLocally`) instead of waiting out the 30-min TTL, and registers a
  cleanup callback so abnormal termination releases the lock. New
  `src/core/process-cleanup.ts` installs
  SIGHUP/SIGPIPE/uncaughtException/unhandledRejection handlers that run
  registered releases on a 3s deadline (NOT SIGINT/SIGTERM — memex's `serve`
  owns those via its graceful `shutdown()`, so a competing handler would race
  the drain); the cycle daemon's `startCycleLoop.stop()` now also releases the
  in-flight tick's lock deterministically before the engine closes (so a deploy
  SIGTERM mid-tick can't strand the lock). Added the operational surface `inspectLock`,
  `listStaleLocks`, `deleteLockRow`/`deleteLockRowIfStale`/`deleteLockRowExact`
  (snapshot-matched, PID-reuse-safe), `isLockHolderLive`, and a host-scoped
  `reapDeadHolderLocks` background sweep run at cycle start. Implementation notes:
  memex uses a single `engine.query` (no separate postgres/PGLite branch or
  second pool); `cycle_locks` table, `memex-cycle` namespace. No migration (the
  columns already exist).

## [memex-v1.24.1] — 2026-06-27

### Fixed
- **alias-hop returns every claimant of an exact alias (fidelity re-audit).**
  `resolveAliasCandidates` capped the fetch at `LIMIT 8` with no `ORDER BY`, so a
  query alias claimed by more than 8 pages fetched a nondeterministic 8 before
  `applyAliasHop` sorted them by `(source_id, slug)` and took the top
  `MAX_ALIAS_INJECT` — the true ordered survivors could be missed. The cap is
  removed and the fetch is `ORDER BY source_id, slug` (an unbounded, ordered
  resolve); the injected set is still bounded downstream by
  `MAX_ALIAS_INJECT`. An exact-alias match has few claimants in practice.

## [memex-v1.24.0] — 2026-06-27

### Added
- **`content_flag` WARN marker surfaced on search hits.** A
  `getContentFlagsByPageIds` + `stampContentFlags`
  agent-warning channel. A document whose frontmatter carries a `content_flag`
  marker stays fully searchable, but each result it produces is now stamped with
  `SearchHit.content_flag = { reason, detail }` so the MCP client can decide
  whether to trust the page (the WARN tier of `quarantine.ts`, vs the HIDE tier
  `quarantine`). `src/core/search/content-flag.ts` reads `reason`/`detail` in SQL
  with `->>`; `stampContentFlags` runs post-fusion
  on the final sliced set (bounded by `k`) on both the live and cache-hit search
  paths, mutating hits in place, and is fail-open — a flag-fetch error never
  breaks retrieval. Implementation notes: doc-keyed over `documents.frontmatter`
  (memex search is chunk→document keyed), TEXT ids, `engine.query`.

## [memex-v1.23.0] — 2026-06-27

### Added
- **`embed_skip` frontmatter marker.** An embed-skip predicate, sibling to the
  existing `quarantine`/`content_flag`
  markers: a document whose frontmatter carries `embed_skip` is indexed and
  fully keyword-searchable but never embedded. `src/core/embed-skip.ts` exposes
  `isEmbedSkipped(frontmatter)` (key-existence — marker contents are diagnostic)
  and `embedSkipFilterFragment(docAlias)` (a `NOT (frontmatter ? 'embed_skip')`
  SQL fragment, reusing `quarantine.ts`'s `assertSqlAlias`). Wired into the two
  memex embed paths: the inline indexer skips embedding an `embed_skip` page's
  chunks (they land with a null vector), and `embed-backfill` excludes them from
  its missing-chunk candidate set. The cycle re-embed phase re-indexes via the
  indexer, so it inherits the gate. Note: only the embed PATHS honour
  the marker — the embed-coverage METRIC still counts these chunks. The
  oversized-page auto-writer is a separate
  deferred content-sanity increment; this ships the operator-declared path.

## [memex-v1.22.0] — 2026-06-27

### Added
- **Advisor surfaces graph-hygiene gaps (orphan pages + dead links).** The
  graph-hygiene half of the `usage-shape` advisor
  collector (the embedding-coverage half already lives in `collectEmbedCoverage`).
  A new `collectUsageShape` collector emits an `orphan_pages` finding (pages with
  no inbound AND no outbound link — islanded, invisible to graph traversal; fix:
  `memex orphans`) and a `dead_links` finding (a live-source link whose
  `target_slug` resolves to no live page; fix: `memex doctor`). Both counts come
  from one read-only round trip; it runs on the explicit
  `advisor` pass, not a hot sync path. Soft-delete handling: because memex
  soft-deletes pages (keeping the link rows), it gates every edge on a
  live page at both ends — a link to/from a soft-deleted page counts as a
  non-edge. Empty brain → no findings.

## [memex-v1.21.0] — 2026-06-27

### Added
- **Bounded query-embed deadline → keyword-only fallback.**
  `embedQueryBounded`/`makeQueryEmbedDeadline` bound the query embed: `hybridSearch`
  races the query embed against `MEMEX_QUERY_EMBED_TIMEOUT_MS` (default 6000,
  floored at a 2s minimum budget) via `AbortSignal.timeout`; `embedText` accepts
  the signal so the in-flight Bedrock request is actually cancelled. On timeout
  or error the vector arm is dropped and retrieval proceeds keyword-only. Success
  path unchanged.
- **DB-backed cycle concurrency lock.** A
  `db-lock` primitive: `src/core/db-lock.ts` (`tryAcquireDbLock` — an upsert with
  a TTL + heartbeat steal-grace, `holder_pid`/`holder_host` scoped
  refresh/release) over a new `cycle_locks` table (migration 050). The
  maintenance cycle acquires `memex-cycle` before each run, skips if another
  holder is live, and releases in `finally`; a crashed holder is reclaimed after
  the TTL/grace lapses.
- **`Retry-After` on inbound 429.** Standard 429 response shape:
  the per-caller token-bucket limiter now exposes a read-only `retryAfterSeconds`
  (seconds until the caller's bucket refills one token, ≥1, clamped to avoid an
  `Infinity` header), and the MCP 429 response carries it as a `Retry-After`
  header.

### Fixed
- **Alias-hop reworked for full-fidelity resolution (corrects memex-v1.20.0).**
  The first cut resolved a single candidate, boosted an injected page by ×1.10,
  and skipped the final sort on the absent path. It now resolves ALL claimants
  (`resolveAliasCandidates`), orders them by `(source_id, slug)` and caps at
  `MAX_ALIAS_INJECT=3` (collision handling), boosts a present page ×1.10, injects
  an absent page at top-of-organic + ε (a small bump, never an absolute or
  boosted score — aliases are not a ranking sledgehammer), and always re-sorts.

## [memex-v1.20.0] — 2026-06-26

### Added
- **Alias-hop — search resolves a query that is exactly a page's declared
  alias.** A page can declare free-text aliases in `compiled_truth.aliases`
  (migration 034, indexed in `page_aliases`); the wikilink resolver already used
  them, but search did not, so a query that is exactly an alias (e.g. "Bobby"
  for `people/bob`) missed the page when the alias never appears in its body.
  `hybridSearch` now runs an alias-hop after rerank: it normalizes the whole
  query, requires an EXACT match to a declared alias (≤6 tokens, unique
  resolution — a collision resolves to nothing), then boosts the canonical page
  ×1.10 if it is already in the results or injects its representative chunk at
  the head if absent. Source-scoped and visibility-filtered, so it never
  surfaces another tenant's or a soft-deleted page. Default ON (the exact-match
  gate keeps the blast radius tiny — a normal query is a no-op); `MEMEX_ALIAS_HOP=0`
  disables it. Folded into the query-cache ranking signature (version `5`).

## [memex-v1.19.0] — 2026-06-26

### Security
- **Defensive Row-Level Security enable (migration 049).** Flips
  `relrowsecurity` on across every content + auth data table (the `migrations`
  ledger excluded) as a defense-in-depth marker — tenancy isolation itself stays
  enforced at the application layer (the `source_id` scope filter from migration
  047 + the dispatch wiring). The enable is deliberately inert today: no policy
  is created and `FORCE` is not set, and the `ALTER`s run only when the migrating
  role holds `BYPASSRLS` (such a role is itself exempt, and table owners are
  exempt without `FORCE`), so the brain's behaviour is unchanged. On a managed
  Postgres where the app role lacks `BYPASSRLS`, the migration raises a NOTICE
  and touches nothing. PGLite-safe (its `postgres` role has `BYPASSRLS`; the full
  suite runs unchanged). This lays the groundwork for a future per-row policy
  without altering current reads or writes.

### Fixed
- **Graph-signals score floor is now wired (was a no-op).** The opt-in
  graph-signals ranking stage carried a `floorThreshold` gate — "a hit below the
  floor is exempt from every graph signal" (adjacency/cross-source boost **and**
  session demotion) — but `hybridSearch` never computed or passed a threshold, so
  the gate never fired. `hybrid.ts` now derives a relative floor,
  `topScore × MEMEX_GRAPH_SIGNALS_FLOOR` (a ratio in `[0,1]`), via the new
  `computeFloorThreshold`, and threads it into `applyGraphSignals`. Unset (the
  default) resolves to `-Infinity`, so the gate stays inert and ranking is
  byte-identical to before — the floor only bites when an operator opts in
  alongside `MEMEX_GRAPH_SIGNALS=1`. The ratio is folded into the query-cache
  ranking signature (bumped to version `4`) so a floor change can't serve a
  stale ordering. Env parse is fail-loud on a malformed/out-of-range value.

## [memex-v1.18.1] — 2026-06-26

### Added
- **`tenant` provisioning CLI — onboard multi-tenant users.** Makes the memex-v1.18.0
  tenancy operable by populating the `source_grants` table:
  `tenant add <id> [--name]` registers a tenant source, `tenant grant <sub>
  --source <id> [--read a,b]` grants a JWT subject a write source + federated
  read set (validates every id against `sources` before writing — no dangling
  grants, since Postgres can't FK an array), `tenant list`, `tenant revoke
  <sub>`. Until a grant row exists for a subject the brain stays unscoped
  (single `default` tenant), so this is the switch that turns isolation on
  per user.

## [memex-v1.18.0] — 2026-06-26

### Added
- **Multi-tenancy foundation (auth tables + scope model).** First slice of the
  company-deployable, multi-user brain (see `docs/tenancy.md`). Adds the OAuth
  scope hierarchy (`src/core/scope.ts`: `admin > sources_admin/users_admin/write
  > read`, `agent` standalone) and migration `046_oauth.sql` — `access_tokens`,
  `mcp_request_log`, `oauth_clients` (with `source_id` write-scope +
  `federated_read[]` read-scope), `oauth_tokens` (revocable), `oauth_codes`.
  Purely additive: the tables sit empty until the `source_id` data-model
  migration and the auth wiring land, so this is safe on a single-holder brain.
  A multi-tenant scope model, reviewed by
  security + architecture passes before merge.

- **Tenancy data model + auth primitives (migration 047 + ports).** `source_id`
  added to `pages`/`links`/`entity_facts`/`timeline_events`/`tags`
  (+`page_versions`); pages keep the `slug` PK with a new `UNIQUE(source_id,
  slug)` (incremental path); the system `default` tenant is seeded.
  `documents.source_id` is left nullable so the existing path-prefix source
  classifier keeps working. Write paths now stamp `source_id` (indexer, the
  page→search bridge incl. the cycle re-mirror, and `page_put` with a
  cross-tenant overwrite guard); `page_get`/`page_list` take a source filter and
  the search arms already scope on `documents.source_id`. Ports landed:
  `core/auth-info.ts` (AuthInfo + fail-closed source-scope resolvers) and
  `core/oauth-provider.ts`. Full Bun suite green (1353/0).

- **Tenancy activated end-to-end (dispatch + http wiring).** `dispatchTool`
  resolves the caller's source grant from `DispatchOptions.authInfo`
  (`effectiveReadSourceIds`/`effectiveWriteSourceId`) and threads it through the
  read/write handlers — search, pages, facts, timeline, links, graph,
  backlinks, resolve_slugs, tags. The HTTP ingress builds an `AuthInfo` from a
  verified Cognito JWT's `source_id` + `federated_read` claims; the static
  public bearer and the internal token stay unscoped (whole-brain) for
  back-compat. New `tests/tenant_isolation.test.ts` is the cross-tenant contract
  (tenant B cannot read A's pages/facts/timeline/links). Full Bun suite green
  (1360/0).

- **Tenant isolation hardened across the full read/write surface + server-side
  entitlement floor.** Migration `048_source_grants.sql` adds a `source_grants`
  table (`sub` → `source_id` + `federated_read[]`); the HTTP ingress now
  resolves a caller's grant from that table by the JWT `sub` — token claims are
  **no longer trusted** for tenancy (the IdP only proves identity). Every
  remaining read path is source-scoped: `get_chunks`, `relational_recall`,
  `find_orphans/experts/contradictions/trajectory`, `get_recent_salience`,
  `find_anomalies`, `code_callers/callees`, `list_takes`, `entity_recall` (incl.
  its page-body fetch), `backlinks`. Derived writes from `page_put`/`page_append`
  (wikilink/mention/typed-link edges, fence facts) stamp the page's `source_id`
  instead of landing in `default`. `tests/tenant_isolation.test.ts` now has 12
  cross-tenant leak-lock cases. Two adversarial security passes; full Bun suite
  green.

### Notes
- `list_concepts` / `get_calibration_profile` are global synthesis aggregates
  (no `source_id`, mig 045) — not per-tenant by design. Remaining for go-live
  (tracked in `docs/tenancy.md` / `TODO.md`): the RLS backstop (defense-in-depth)
  and an operator policy call on un-provisioned subjects (today: unscoped
  *redacted* read; consider fail-closed). No live deploy without an explicit
  decision.

## [memex-v1.17.0] — 2026-06-25

### Added
- **Public-ingress constructive writes (opt-in, default OFF).** The
  `MEMEX_PUBLIC_WRITE=1` flag now opens *only* the constructive knowledge-write
  tools to the public/authenticated `/mcp` path (static bearer or OAuth):
  `index`, `page_put`, `page_append`, `add_fact`, `add_timeline_event`,
  `add_tag`, `link`. This lets a remote MCP client record into the brain over
  an authenticated remote-write surface. Destructive ops
  (`page_delete`, `page_restore`, `page_revert`, `unlink`, `remove_tag`,
  `purge_deleted_pages`, `forget_fact`) and privacy-sensitive content/identifier
  reads stay internal-only regardless of the flag — hard deletes stay
  local-CLI-only. Previously the flag was all-or-nothing (it
  un-forbade the entire set, including destructive ops and private reads); it is
  now surgical. Bearer/OAuth auth is still enforced before any write. Wired into
  compose as `MEMEX_PUBLIC_WRITE=${MEMEX_PUBLIC_WRITE:-0}`.

## [memex-v1.16.2] — 2026-06-23

### Fixed
- **`global.amazon.nova-2-lite-v1:0` now invokes — un-degrades intent
  classification, query expansion, and synthesis.** The `BedrockDenyOffRegion`
  IAM statement denied every Nova call: the `global.*` inference profile routes
  the underlying foundation-model invocation region-less, so the deny's
  `aws:RequestedRegion` allowlist never matched and Bedrock returned
  `AccessDeniedException`. Scoped the deny to `anthropic.claude-*` only — Nova
  (cheap, credit-eligible) may now route worldwide, while the expensive Claude
  models stay region-locked. `var.bedrock_allowed_regions` now governs Claude
  alone.

## [memex-v1.16.1] — 2026-06-23

### Fixed
- **`memex cycle --phases` now accepts the synthesis phases.** The opt-in
  synthesis phases (extract-atoms / synthesize-concepts / propose-takes /
  grade-takes / calibration-profile) were valid in the run switch but rejected
  by the CLI's phase validator (which only knew `ALL_PHASES`), so they were
  unreachable from the command line. Added `SYNTHESIS_PHASES` and widened the
  validator to `ALL_PHASES ∪ SYNTHESIS_PHASES`.

### Added
- **`terraform/cognito.tf`** — optional AWS Cognito user pool for the OAuth path
  (Wave 6). Gated by `var.enable_oauth` (default **false** → creates nothing);
  fully additive. Outputs `cognito_issuer` / `cognito_jwks_uri` /
  `cognito_app_client_id` to drop straight into `auth.oauth`.
- **`memex.yml.example`** documents the `auth.oauth` block (default-OFF, rides
  the existing /mcp ingress, lock to your own `sub` for a private test).

## [memex-v1.16.0] — 2026-06-23

### Added
- **OAuth/JWT bearer auth — app-layer** (Wave 6).
  **Default-OFF / config-gated**: when `auth.oauth.enabled !== true` (the
  default), behaviour is byte-identical to today's static-bearer auth. When
  enabled, an `Authorization: Bearer <jwt>` that fails the static check is
  verified against the configured issuer's JWKS (RS256/ES256 via WebCrypto — no
  new dependency), with `iss`/`aud`/`exp`/`nbf` + optional `sub` allowlist +
  clock-skew checks; a valid token maps to the **public (redacted) read scope
  only** — never internal, never a write path. Fail-closed (any verify error
  keeps the original 401). New `http/oauth.ts` + `auth.oauth` config block.
  Two security passes CLEAN (alg pinned before key import, signature before
  claims, no creds logged, no network when disabled).
  **NOT enabled / needs the operator:** (a) terraform public ingress
  (ALB/SG/TLS + JWKS egress) — app-layer can't open the port; (b) a
  tenancy/data-partitioning decision if true multi-tenant is wanted (memex has
  no per-user data model — every token currently maps to the one shared brain);
  (c) pick an IdP + fill `auth.oauth`. Until then it stays off.

## [memex-v1.15.0] — 2026-06-23

### Added
- **LLM synthesis** (Wave 5) — the brain now derives
  higher-level knowledge from the corpus via Bedrock Nova. **Opt-in,
  default-OFF** (the five phases are NOT in `ALL_PHASES`; they run only when
  explicitly requested). **Source notes are never touched** — all output lands
  in dedicated `synth_*` tables (migration 045), each row carrying provenance +
  `generated_at` + `model_id`.
  - Cycle phases (order: atoms → concepts → takes → grade → calibration):
    **`extract-atoms`** (distil notes into atomic claims), **`synthesize-concepts`**
    (cluster atoms into concept pages), **`propose-takes`** (derive opinionated
    claims to a review queue), **`grade-takes`** (evidence-ground each take),
    **`calibration-profile`** (narrative bias/calibration profile). Each is
    budget-capped, idempotent, and fail-open (an LLM error logs + skips, never
    corrupts the brain).
  - Read tools: **`list_concepts`**, **`list_takes`**, **`get_calibration_profile`**
    — internal-only (LLM-derived over private notes).
  - New `core/synthesis/{atoms,concepts,takes,calibration,reads}.ts` +
    `core/llm/nova.ts` (shared Nova helper with an injectable test seam — tests
    mock the LLM, zero Bedrock calls). **55 MCP tools.**
  Design notes: own-namespace `synth_*` tables instead of writing atoms/
  concepts into `pages`; Nova for the LLM calls; voice-gate / ensemble-judge /
  auto-apply machinery dropped — grades stay advisory.

## [memex-v1.14.0] — 2026-06-23

### Added
- **`advisor` + `list_brain_skillpack` MCP tools** (Wave 4) —
  deterministic, zero-LLM.
  - **`advisor`** — ranked, read-only "what to do next": pending migrations,
    version drift, stalled/failed jobs, low embedding coverage, and the
    `MEMEX_INTERNAL_TOKEN` setup smell. Each finding carries a severity
    (high/medium/low/info), a why-it-matters, and the exact fix command — it
    never mutates and never runs the fix. Reuses memex's existing doctor / status
    / jobs primitives (no parallel diagnostic engine). Internal-only (surfaces
    operational state). New `core/advisor/{types,run,collectors}.ts`.
  - **`list_brain_skillpack`** — lists the brain-resident skill pack
    (`deploy/skills/` slug + one-line description). Public-safe (catalogue only,
    like `list_link_sources`). New `core/skillpack/brain-resident.ts`.
  52 MCP tools. Design notes: no DB config-key plane → the public
  gate is `FORBIDDEN_MCP_TOOLS_FROM_PUBLIC`, not `mcp.publish_advisor`; no
  workspace/skill-install nagging; no `--apply` exec path — findings are
  human-runnable command strings.

## [memex-v1.13.0] — 2026-06-23

### Added
- **Push-based context** (Wave 3) — deterministic, zero-LLM.
  Given a rolling conversation window, the brain extracts entity candidates,
  resolves them to existing pages by **alias (0.9) / title (0.8) / slug-suffix
  (0.6)** with a +0.05 boost for newest-turn or repeated mentions, gates by
  confidence, caps to N, and volunteers pages — instead of waiting for a pull.
  - **`volunteer_context` MCP tool** — `window` → volunteered pages
    `[{slug,title,confidence,arm,rationale,synopsis}]`; `stats:true` returns the
    per-arm used/volunteered precision (derived from `last_retrieved_at`, no
    extra writes). Internal-only (surfaces slugs/titles/synopses).
  - **`memex watch` CLI** — streams `user:`/`assistant:` turns from stdin,
    maintains a rolling window, prints volunteered pointers as JSONL/text,
    suppresses already-volunteered slugs per session.
  - **`context_volunteer_events` feedback log** (migration 044) — one row per
    volunteered page (slug/confidence/arm/rationale/channel only — **never the
    conversation text**); pruned at 90 days by the `purge` cycle phase.
  - New `core/context/{entity-salience,reflex,volunteer,volunteer-events}.ts`.
  50 MCP tools. Design notes: single-source flat vault (no source_id
  federation); the PGLite-IPC reflex orchestrator is out of scope.

## [memex-v1.12.0] — 2026-06-23

### Added
- **Code-graph activation** (Wave 2). memex already shipped
  the tree-sitter code chunker, `code_edges_symbol` table, and the
  `resolve-symbol-edges` cycle phase, but they were dormant on a markdown-only
  corpus. Now:
  - **`memex index <path>` auto-detects code** — a recognised source extension
    (`.ts/.tsx/.mts/.cts/.py`) is routed through `indexCodeFile` (tree-sitter
    chunk + symbol + call-graph extraction) instead of the markdown path; the
    result reports `kind: "code" | "doc"`. (Whole trees still go through
    `memex reindex --source code`.)
  - **`code_callers` + `code_callees` MCP tools** — expose the call graph that
    was previously CLI-only. `code_callers(name)` returns who calls a symbol;
    `code_callees("<path>:<line>")` resolves the innermost code-def covering
    that line then returns what it calls (`resolved_symbol` reports the match).
    New `core/code-graph.ts`; deterministic, internal-only (they surface source
    paths + symbols). 49 MCP tools total.

## [memex-v1.11.0] — 2026-06-22

### Added
- **13 new deterministic MCP tools** (47 tools total) — read +
  admin surface, all zero-LLM, drafted in parallel via a dynamic workflow and
  integrated serially:
  - **`get_links`** — every typed edge touching a slug, grouped by type +
    direction (outbound/inbound). **`list_link_sources`** — the link-type
    catalogue with live per-type edge counts. (`core/links-read.ts`)
  - **`find_orphans`** (pages with no inbound links), **`find_experts`** (pages
    by graph link-degree), **`find_contradictions`** (pairs joined by a
    `contradicts` edge), **`find_trajectory`** (merged facts+timeline log for an
    entity, oldest-first). (`core/insights.ts`)
  - **`get_recent_salience`** (pages by the deterministic salience score),
    **`find_anomalies`** (structural outliers — `degree_outlier` hubs +
    `stale_salient` cold-but-important pages). (`core/usage-insights.ts`)
  - **`recall`** (read a fact by id), **`forget_fact`** (tombstone a fact;
    audit-preserving soft-delete, migration 043 adds `entity_facts.forgotten_at`/
    `forgotten_reason`). (`core/facts-recall.ts`)
  - **`get_brain_identity`** (version + engine + corpus counts, no slugs/bodies),
    **`purge_deleted_pages`** (hard-delete pages soft-deleted > N hours, the
    manual counterpart to the purge cycle phase), **`query`** (refinement search:
    bias a hybrid search toward a second term via weighted RRF, never widening
    the candidate set). (`core/identity.ts`, `core/pages-purge.ts`,
    `core/search/query-refine.ts`)

  Write/content/slug-surfacing tools (everything except `list_link_sources` +
  `get_brain_identity`, which return only type-names/counts) are internal-only
  (`FORBIDDEN_MCP_TOOLS_FROM_PUBLIC`). Each: parameterized SQL, deterministic
  ordering, security-review CLEAN + code-review (one MEDIUM fixed: explicit
  `ESCAPE '\'`). First wave of the full tool-buildout program.

## [memex-v1.10.0] — 2026-06-22

### Added
- **`graph-signals` — deterministic graph-aware retrieval stage** (opt-in,
  default OFF). A post-fusion ranking stage that reads the `links` graph and
  applies three conservative multipliers to the top-K of a fused result set:
  - **adjacency hub boost (×1.05)** — a result page linked-to by ≥2 OTHER
    in-set result pages is a hub for this query;
  - **cross-source boost (×1.10)** — stacks on adjacency when a page is linked
    from ≥2 distinct other sources; **dormant on this single-source brain**
    (`pages` carries no per-page source → `cross_source_hits` is always 0), wired
    ahead for a multi-source brain and activates only if it becomes one;
  - **session diversification (×0.95 demote)** — when several results share a
    session prefix (a `chat/` marker or a `YYYY-MM-DD` segment) keep the
    highest-scoring one and demote the rest (MMR-lite). Entity/topic directories
    (`people/`, `docs/`) are never diversified.

  Operates on one representative (highest-scoring) chunk per page slug, so a
  hub's many chunks can't each be boosted. Enabled per-call via
  `SearchOptions.graphSignals` or `MEMEX_GRAPH_SIGNALS=1`; the live ranking model
  is unchanged unless explicitly enabled. Fail-open: any links-query error leaves
  scores untouched. New `core/search/graph-signals.ts` (inline slug-keyed `links`
  SQL — no engine-interface change, self-links excluded), wired into
  `hybridSearch` pre-dedup. Slug-keyed to match memex's `links` model; the
  score-distribution probe + JSONL failure-audit telemetry are intentionally
  omitted. Not an MCP tool, no migration. Found by an exhaustive re-comparison —
  a genuine retrieval-ranking gap earlier passes had missed.

## [memex-v1.9.0] — 2026-06-22

### Added
- **Six new MCP tools closing the remaining read-tool gaps** (drafted in
  parallel via a dynamic workflow, integrated + reviewed serially):
  - **`get_chunks`** (read) — return a page's (`slug` → its `page://<slug>`
    mirror) or a document's (`source_path`) content chunks, ordered.
  - **`resolve_slugs`** (read) — fuzzy-resolve a partial/informal string to
    canonical page slugs (exact-slug → score 1, else pg_trgm `similarity()` over
    title + slug, soft-deleted excluded). `core/slug-resolve.ts`.
  - **`add_tag` / `remove_tag` / `get_tags`** — first-class page tags over the
    previously-dormant `tags` table (normalized, idempotent, page-existence
    checked). add/remove are internal-only writes; `get_tags` is a read.
    `core/tags.ts`.
  - **`relational_recall`** (read) — deterministic relational query: parses a
    relationship question, resolves the seed entity, fans out typed edges — no
    LLM. Standalone (does not touch the hybrid search hot path).
    `core/search/relational-recall.ts`.
  Completes the deterministic read-tool gap list (#4–#7). 34 MCP tools total.

## [memex-v1.8.0] — 2026-06-22

### Added
- **`traverse_graph` — recursive N-hop graph walk.** memex's `graph_neighbors`
  and `graph_query` were single-hop only; multi-hop questions ("everyone within
  2 hops of Alice") were impossible despite the typed-edge graph already being
  stored. New `traverse_graph` MCP read tool walks the `links` graph from a start
  slug: depth-capped (`max_depth` 1..10, default 3), cycle-safe (a node already
  on the current path is never re-entered), returns each reachable node once at
  its shortest `depth`. `direction` = outbound|inbound|both (both = undirected),
  optional `type` edge filter, `limit` 1..1000. Deterministic; recursive CTE
  without LATERAL for PGLite/Postgres portability.

## [memex-v1.7.0] — 2026-06-22

### Added
- **`page_restore` + `page_revert` — page recovery (closes a data-loss
  asymmetry).** memex soft-deletes pages and stores a full body snapshot per
  version "for audit", but had no way to undo either: a soft-deleted page could
  never be undeleted, and version history was read-only with no rollback. Two
  new internal-only MCP write tools fix that:
  - `page_restore` clears `deleted_at` (the inverse of `page_delete`), re-derives
    the page's facts and search mirror (both torn down on delete; links survive),
    and records a restore event in the version chain. No-op if missing or live.
  - `page_revert` rolls a page's body back to a prior `page_versions` snapshot,
    creating a NEW version (history stays append-only). Reuses `page_put` so
    type/title are preserved and links/facts/search refresh. Refuses to revert
    to a delete/restore event version or a missing version.
  Both are in `FORBIDDEN_MCP_TOOLS_FROM_PUBLIC` (internal/stdio only).

## [memex-v1.6.1] — 2026-06-22

### Added
- **`memex status` now surfaces the job worker's heartbeat (durable-jobs part 2).**
  The snapshot gains a `worker` field — the active worker's `holder`, last
  `heartbeatAt`, `staleMs`, and a `stale` flag (heartbeat older than its TTL =
  the holder crashed or wedged). `null` when no worker has acquired the lock.
  Makes the wedge signal introduced in 1.6.0 observable at a glance; read-only.

## [memex-v1.6.0] — 2026-06-22

### Added
- **Single-active-worker guard + heartbeat (durable-jobs hardening, part 1).**
  The job queue's atomic claim already kept two workers off the same row, but
  nothing stopped two worker *processes* (a double-start, a second container, a
  restart overlap) from both polling and both running the maintenance cycle. A
  new singleton `worker_lock` row (migration 042) elects ONE active worker:
  each Worker (when given an `engine`) acquires the lock on its first tick,
  heartbeats it every tick, and releases on stop; instances that can't acquire
  idle and retry. A holder that crashes or wedges stops heartbeating, so its TTL
  (60s) lapses and a survivor steals the lock — the same heartbeat is the wedge
  signal (`readWorkerLock` exposes staleness). Each Worker instance gets a unique
  holder id so even two instances in one process elect a single active one.
  Helpers in `core/jobs/worker-lock.ts`; wired in `serve.ts`. (Deferred to later
  parts: PID-liveness probing, DAG fan-in, budget/rate-lease, inbox, status/
  doctor surfacing of the heartbeat.)

## [memex-v1.5.0] — 2026-06-22

### Added
- **Resolved code call-graph (`resolve-symbol-edges` cycle phase).** Code call
  edges, until now stored only as bare-name `code-caller`/`code-callee` entities
  (which alias same-named methods across classes), are now also written as typed
  `code_edges_symbol` rows anchored on the calling symbol's chunk (migration
  041, with a new `chunks.symbol_name_qualified` column). A new
  `resolve-symbol-edges` cycle phase links each edge's callee to its defining
  chunk WITHIN the same document — exactly one match → `resolved_chunk_id`, 2+ →
  `ambiguous` + `candidates[]`, 0 → left for cross-file/external. Incremental
  via a `chunks.edges_backfilled_at` watermark (a document is resolved once,
  then re-resolved only after a re-index). Existing entity-based
  `code-callers`/`code-callees` are unchanged. A two-table-no-promotion design
  (resolution writes into `edge_metadata`).
  (Receiver-type inference — upgrading `obj.method()` to `Class::method` before
  resolution — is a future enhancement; current resolution disambiguates within
  a document by defining-symbol name.)

## [memex-v1.4.1] — 2026-06-22

### Added
- **`lint` is now a maintenance-cycle phase, not just a CLI command.** The
  frontmatter-conformance ruleset moved into a shared core (`core/lint.ts`,
  used by both `memex lint` and the cycle) and runs as the first cycle phase
  each pass — a read-only audit that reports how many documents violate the
  ruleset (`title`/`tags`/`created`/`updated`). A non-zero count surfaces as a
  `warn` so conformance debt is visible without failing the cycle; the
  frontmatter-inference phase is what fixes it. Brings memex's cycle to
  12 phases.

## [memex-v1.4.0] — 2026-06-22

### Added
- **Document soft-delete, archive, and quarantine with a search visibility
  filter.** Retiring content no longer means a hard `DELETE` — a document can be
  soft-deleted (reversible, hard-purged after a 72h TTL), its source archived
  (with an expiry), or quarantined (a `frontmatter.quarantine` marker, no
  column). A single shared visibility filter (`core/visibility.ts`,
  `buildVisibilityClause`) is spliced into both retrieval arms
  (`search/keyword.ts`, `search/vector.ts`) so hidden documents can never appear
  in search — the exclusion lives in the WHERE clause, not post-processing, and
  cannot be bypassed by a verbosity flag. Migration `040` adds
  `documents.deleted_at`/`archived`/`archived_at`/`archive_expires_at` (additive,
  defaulted — existing rows stay fully visible). `core/destructive-guard.ts`
  provides the programmatic API: impact preview + confirmation gate, soft-delete/
  restore by document, archive/restore by source, and `purgeExpiredDocuments`.
  A new **`purge`** cycle phase hard-deletes documents and pages past the TTL
  (cascading to chunks/embeddings via FK). Quarantine helpers live in
  `core/quarantine.ts` (hide-from-search vs warn-but-show markers).

## [memex-v1.3.55] — 2026-06-22

### Fixed
- **Page-mirror cycle phase no longer burns Bedrock during quiet hours.** The
  new `mirror-pages` phase re-embeds stale/missing page mirrors, so it belongs
  with the other Bedrock-heavy phases that are skipped during the quiet-hours
  window — it is now in `COSTLY_PHASES` alongside `embed-stale`/`embed-facts`.
- **Backstop now detects a stale mirror after a title-only edit.**
  `pages.content_hash` is body-only, so a `page_put` that changes only the
  title left the body hash unchanged and the `mirror-pages` backstop could not
  tell the mirror was stale if the write-time embed failed. The mirror now also
  stamps `page_title`, and the reconcile query re-mirrors when either the body
  hash or the title drifts.

## [memex-v1.3.54] — 2026-06-21

### Added
- **Pages written via `page_put`/`page_append` are now searchable.** Until now
  the DB-canonical page store and the search index (`documents`/`chunks`/
  `embeddings`) were two disconnected lineages: a page written through the MCP
  write tools landed in `pages` but was invisible to `search`, which only reads
  file-indexed documents. A new bridge (`core/page-index.ts`) mirrors a page's
  body into the search store on every changed write by routing it through the
  same `indexDocument` pipeline the file sweep uses, keyed by a reserved
  `page://<slug>` source_path. The mirror is best-effort — the canonical page
  write is the source of truth and commits first; an embed failure is logged
  and surfaced as `search_indexed:false` rather than failing the write.
  `page_delete` drops the mirror. A new cycle phase, **`mirror-pages`**,
  reconciles the two stores: it re-mirrors any page whose mirror is missing
  (a write-time embed failed) or stale (`page_content_hash` drift) and drops
  orphan mirrors whose page was deleted. Page-derived hits are filtered out of
  PUBLIC search entirely (a page slug/title is author-written PII and `page_put`
  is internal-only); internal callers still receive them. Per-prefix recency
  decay now strips the `page://` scheme so a page decays like its slug twin.

## [memex-v1.3.53] — 2026-06-14

### Fixed
- **Wall-of-text notes were silently dropped from the index (oversized-chunk
  embedding 400).** The recursive markdown chunker sub-split an over-long
  section only on blank lines, so a single unbroken paragraph -- e.g. a
  voice-note transcript with no blank lines or newlines -- was emitted as one
  giant chunk. When that chunk exceeded the embedding model's hard cap (Titan
  v2: 8192 tokens / 50000 chars) Bedrock returned `400 Too many input tokens`
  and the indexer aborted the whole document, leaving it entirely unsearchable.
  `splitBySize` now pre-expands any paragraph over `maxChars` into
  sentence-bounded units (then a surrogate-pair-safe hard char-slice as the
  floor), and `chunkMarkdown` applies a final safety clamp (2x `maxChars`) after
  `mergeShort`/`addOverlap` so no chunk handed to the embedder can ever exceed
  the cap. Normal multi-paragraph documents are byte-identical (the new path
  only fires for a paragraph already over `maxChars`); a document that *did*
  contain an oversized paragraph will yield more, smaller chunks on its next
  reindex -- an expected, content-preserving id shift for those docs only.

### Changed
- **README rewritten for newcomers + adoption, with an animated architecture
  diagram.** The landing README now leads with the value wedge (a private,
  self-hosted brain for any MCP agent), shows a concrete "See it work"
  input/output example, adds a tight "how it's different" comparison, and embeds
  an animated SVG hero (`docs/assets/architecture.svg`), an animated terminal
  demo (`docs/assets/demo.svg`) in the "See it work" section, plus a
  request/response Mermaid sequence diagram. A 1280x640 social-preview card
  (`docs/assets/social-preview.png`, from `social-preview.svg`) is also provided
  for the GitHub repo's Open Graph image. Refined through CEO/positioning,
  developer-advocate,
  visual-design, and technical-writer review passes. The GitHub repo description
  and topics were also corrected (the old description still advertised a removed
  Telegram bridge). No code or behavior change.

## [memex-v1.3.52] — 2026-06-13

### Added
- **Per-job hard wall-clock timeout / dead-letter (migration 039).** A handler
  that wedges (never returns) held the single worker's one in-flight slot
  forever: `lock_until` + the stall sweep recover a job whose WORKER died, but
  not one whose HANDLER hangs while the worker is alive. A new nullable
  `jobs.timeout_ms` (settable via `Queue.enqueue`, `submitJob`, and the
  `jobs_submit` MCP tool; per-job, validated `> 0`) plus a worker-wide default
  (`MEMEX_JOB_TIMEOUT_MS`, OFF by default so a legitimately-slow Bedrock phase
  isn't killed) make the worker race the handler against a hard cap. On exceed
  the job is DEAD-LETTERED (terminal fail via the new `FailOptions.terminal`, no
  retry) and the worker is freed; JS can't cancel the orphaned handler, but its
  late settlement is swallowed (no unhandledRejection) and the job row is
  protected by `status='running'` write guards. When the timeout outlasts the
  claim lock the worker extends the lock (`Queue.extendLock`) so the stall sweep
  can't requeue the row before the timeout fires. `runJob` is now fully guarded
  so a persistence failure can't crash the worker tick. Reviewed by
  code-reviewer, bug-hunter, and codex (codex caught the unwired submit path, the
  lock-vs-timeout race, and an unhandled-rejection path across two rounds).

## [memex-v1.3.51] — 2026-06-13

### Added
- **Sliding-window chunk overlap (opt-in, `MEMEX_CHUNK_OVERLAP`, default 0 =
  OFF).** The markdown chunker split long sections by paragraph with ZERO
  overlap, so a fact straddling a size-split boundary lost its recall bridge.
  With the env (or the `overlapChars` option) set, each size-split continuation
  chunk is prefixed with the tail of the previous chunk -- snapped forward to a
  sentence boundary (else a word boundary), capped at `min(overlapChars,
  maxChars/2)`. The overlap is applied as the LAST chunking step, over the final
  chunk list, and skips any chunk that opens with an H1/H2 heading, so it (a)
  changes chunk CONTENT only, never the chunk COUNT mergeShort produced (so
  positional chunk ids stay stable vs the overlap-off output), and (b) never
  bridges a section boundary. Default 0 keeps output byte-identical; existing
  indexes are unchanged until re-indexed. Reviewed by ai-engineer, code-reviewer,
  and codex (codex caught that applying overlap before mergeShort would have
  shifted the chunk count).

## [memex-v1.3.50] — 2026-06-13

### Added
- **Fact confidence decay — the consumer that makes the migration-037 columns
  matter (opt-in, `MEMEX_FACT_DECAY=1`, default OFF).** Migration 037 added
  `kind`/`notability`/`valid_from`/`valid_until` to `entity_facts`, but until now
  nothing read them at recall: facts ordered purely by raw `confidence`. The new
  `core/facts-decay.ts` `effectiveConfidence(fact, now)` is a pure, LLM-free
  function: a fact past its `valid_until` (an explicit "stopped being true"
  marker) scores 0 regardless of kind, and a fact whose `kind` carries a
  half-life decays as `confidence * exp(-age_days / halflife)` — `event` 7d,
  `commitment`/`preference` 90d, `belief`/`fact` 365d — anchored on `valid_from`
  (falling back to `written_at`). A fact with no recognized `kind` does not
  decay, so a legacy row with NULL metadata is unchanged. When the flag is on,
  `listFacts` (and therefore `entity_facts` + `entity_recall`) drops decayed-to-0
  facts and re-ranks the rest by effective confidence; when off, ordering is
  byte-for-byte unchanged. Decay is **internal-ingress only**: on the
  public-bearer path it is forced off so the fixed confidence order is preserved.
  Otherwise a caller could diff the decayed order against `order:"recency"`
  (which disables decay) to infer which hidden fact expired or was demoted by
  `valid_until`/`kind` metadata they cannot see — the same content-oracle class
  as the memex-v1.3.48 semantic-`query` gate. Reviewed by ai-engineer, code-reviewer,
  and codex (codex caught the public-ingress oracle).

### Changed
- **CI: shard the Bun test suite to bound runner memory.** The amd64 gate was
  OOM-killed (exit 137) as the PGLite-heavy suite grew — every PGLite (WASM
  Postgres) instance reserves WASM linear memory that is never returned to the
  OS even after `close()`, so ~100+ files in one `bun test` process eventually
  exceeded the 16 GB runner. `ci.yml` now runs the suite in fixed-size shards
  (20 files), each a fresh process, bounding peak memory as the suite grows. The
  local ship gate still runs the whole suite in one process.
- **CI: drop the dead `pip` Dependabot ecosystem.** The repo has no Python
  dependency manifest (pytest tooling is installed inline), so the `pip`
  ecosystem failed every run with `dependency_file_not_found`. Removed; the
  `github-actions` ecosystem stays.

## [memex-v1.3.49] — 2026-06-13

### Added
- **`memex cycle [--phases a,b,c] [--stale-days N]` — run one maintenance cycle
  on demand.** The periodic cycle loop schedules its FIRST tick one interval
  (default 6h) after boot, so a freshly-deployed cycle-driven feature (page
  salience, fact embeddings, link reconcile, …) isn't realized on live data
  until that tick. This one-shot command runs the same `runCycleOnce` once and
  exits, printing the per-phase result envelope as JSON — so an operator can
  realize a backfill immediately after a deploy/import and verify a phase on the
  live dataset. `--phases` limits the run to a comma-separated subset (validated
  against the known phase names), which is the way to run just the cheap new
  phases without the Bedrock-heavy `embed-stale`. Phases are idempotent and use
  atomic writes, so an on-demand run is safe alongside the periodic loop.

## [memex-v1.3.48] — 2026-06-13

### Added
- **Fact-text embedding + semantic `entity_recall` (migration 038).** Facts can
  now be recalled by MEANING, not just confidence. Migration 038 adds a nullable
  `vector(1024)` `embedding` column to `entity_facts`; a new `embed-facts`
  maintenance-cycle phase (`core/cycle/embed-facts.ts`) backfills NULL
  embeddings via the same Bedrock Titan v2 path the chunk embeddings use. It is
  FALLS-OPEN: a per-fact Bedrock failure is collected (the phase reports `warn`,
  same envelope as `embed-stale`) and the row is left NULL to retry next cycle,
  never blocking the cycle; the embedder is injectable so tests run offline. The
  `entity_recall` MCP tool gains an optional `query` param: when set, the
  entity's facts are ranked by cosine similarity (`embedding <=> queryvec`,
  embedded facts first via `NULLS LAST`, then the normal confidence tiebreak)
  instead of by confidence — answering "what do I know about Alice's *funding*?"
  rather than just "about Alice". Embedding the query is falls-open too: a
  Bedrock outage silently reverts to the confidence order. No ANN index —
  `entity_recall` filters by `entity_slug` first, so an exact scan of a small
  per-entity row set beats maintaining an index over the whole ledger. The
  `query` param adds no new data to the public-bearer surface (the embedding is
  never returned; facts text stays redacted as before). Reviewed by
  security-engineer, ai-engineer, and codex.

## [memex-v1.3.47] — 2026-06-13

### Added
- **Timeline extraction from meetings (opt-in, `MEMEX_MEETING_TIMELINE=1`).** A
  new `extract-timeline` maintenance-cycle phase (`core/timeline-meetings.ts`)
  walks every `meeting` page with a resolvable date and writes append-only
  `timeline_events` (migration 017) for the meeting itself (`Meeting: <title>`)
  and for each resolved attendee (`Attended <title>` on the attendee's page) at
  the meeting date — so a person's timeline shows the meetings they attended.
  Deterministic and LLM-free. Self-contained: attendees come straight from the
  meeting's `attendees` / `attended_by` `compiled_truth` fields, and the meeting
  date is resolved heuristically (explicit `date` field -> a `YYYY-MM-DD` in the
  slug -> the first body date-mention -> skip). Attendee names resolve through
  the slug resolver, accepting only the PRECISE stages
  (exact / alias / exact_tail / prefix) and resolved-only, so a fuzzy near-name
  never attaches a wrong meeting to someone's timeline. Idempotent — events
  dedupe on `(slug, occurred_at, source_chunk_id)` with a stable per-meeting
  source key. Migration-free (reuses `timeline_events` + `addTimelineEvent`).
  DEFAULT OFF: `timeline_events` is append-only (corrections are new events,
  never edits), so a mis-resolved attendee would leave a permanent stray entry;
  the operator enables it after confirming attendee resolution behaves on their
  vault. The phase no-ops when storage isn't threaded into the cycle.

## [memex-v1.3.46] — 2026-06-13

### Added
- **Typed-link inference from frontmatter (opt-in, `MEMEX_TYPED_LINKS=1`).** A
  deterministic, LLM-free schema-pack (`core/typed-links.ts`) derives TYPED
  graph edges — `works_at`, `founded`, `attended`, `located_at`, `advises`,
  `invested_in`, `knows` — from an entity page's `compiled_truth` frontmatter
  fields, beyond the generic `wikilink`/`mentions` edges. A fixed
  `FIELD_MAPPINGS` table maps a (page-type, field) pair to a relation + direction
  (e.g. a person's `company: [Acme]` → `works_at` person→company; a meeting's
  `attendees: [Bob]` → `attended` Bob→meeting). Field values resolve to canonical
  slugs through the slug resolver, accepting only the PRECISE stages
  (exact / alias / exact_tail / prefix) — the `trgm` fuzzy stage is excluded so a
  near-name never mints a wrong factual relation — and RESOLVED-ONLY (an
  unresolved value is skipped, never linked to a guess). Edges are stamped
  `link_kind='typed_ner'` + `origin_slug=<declaring page>`; on re-put the page's
  prior typed_ner edges are wiped (origin-scoped) and re-derived, and inserts
  `DO NOTHING` on an existing (source, target, type) so an explicit edge wins.
  Migration-free — it reuses the existing `links` table under a single-origin
  invariant (no triple is declarable by two pages, so origin-scoped cleanup is
  sound). DEFAULT OFF (a wrong inferred relation pollutes the graph — same
  posture as the gazetteer); wired into the `page_put`/`page_append` path only
  when enabled. The company-side `key_people`→`works_at` mapping and the
  typed_ner↔explicit-link coexistence are deferred to the `link_kind`
  UNIQUE-coexistence migration (#145). Reviewed by ai-engineer (trgm-precision
  HIGH → fixed), code-reviewer (field-key + resolve-cap), and codex
  (dual-origin HIGH → single-origin invariant).

## [memex-v1.3.45] — 2026-06-13

### Added
- **Fact metadata on the `## Facts` fence + `entity_facts` (migration 037).**
  The fence and the `entity_facts` index gain four optional metadata fields —
  `kind` (event / preference / commitment / belief / fact), `notability`
  (high / medium / low), `valid_from`, `valid_until` (ISO dates). The fence
  PARSER (`core/facts-fence.ts`) was rewritten from fixed-position to
  HEADER-DRIVEN column mapping: a legacy 4-column fence
  (`| # | claim | confidence | source |`) and a wide one parse with the same
  code, columns may be reordered, and new columns don't break old pages. A
  header row is identified by shape (`buildColMap` + `isHeaderShaped` — a data
  row whose claim text is literally "claim" is no longer absorbed as a header).
  Hand-edited cells normalize to NULL when they aren't a recognized enum or a
  strict-ISO calendar date (round-trip guard rejects `2024-02-30`), so the
  `DATE` / `CHECK`-constrained columns never see a poisoned value; the reconcile
  pass (`core/facts-reconcile.ts`) projects the metadata via parameterized
  INSERT. Migration 037 adds the four NULLABLE columns + catalog-guarded CHECK
  constraints mirroring the enums (NULL allowed); there is deliberately no
  `valid_until >= valid_from` CHECK (the hand-editable fence degrades
  gracefully). Recall ranking by notability/validity is a deferred consumer —
  this increment lands the fence→DB metadata pipeline. Reviewed by
  code-reviewer (caught + fixed a claim-named-"claim" header-absorption bug) +
  security-engineer (clean) + codex.

## [memex-v1.3.44] — 2026-06-13

### Added
- **Deterministic page salience + `recompute-salience` cycle phase + `memex
  salience` surface (migration 036).** A new `pages.salience` column holds a
  [0..1] importance score recomputed each maintenance cycle from a page's
  high-emotion tags + graph link-degree — LLM-free and deterministic.
  `computeSalience` (`core/salience-score.ts`) sums a tag-emotion boost
  (max 0.5 for any tag in a configurable high-emotion seed set, overridable via
  `MEMEX_SALIENCE_HIGH_TAGS`) and a ln-scaled link-degree boost (max 0.5,
  saturating at degree 20); an isolated page scores 0.0. The
  `recompute-salience` phase (`core/cycle/recompute-salience.ts`) reads tags
  from `compiled_truth.tags` and degree from the `links` table — distinct in+out
  neighbours, gated to EXISTING live pages (a dangling `[[wikilink]]` can't
  inflate a page's score) and aggregated in one CTE pass — then writes only the
  rows whose score changed in a single batched, `Math.fround`-quantised UPDATE
  (idempotent, exact against the float4 column). It runs before `snapshot` in
  the cycle and is cheap enough to run in quiet mode. The new read-only
  `memex salience [--type T] [--days N] [--limit N]` CLI ranks live pages by
  salience — the "what matters" surface. A salience score over tags and
  emotional weight: this brain has no takes, so
  link-degree replaces the takes-derived half. Salience ranks PAGES (graph
  entities) and is deliberately SEPARATE from document hybrid-search ranking
  (which keeps its frontmatter `weight`/`pinned` multiplier) — so the phase does
  NOT touch the document query-cache generation/clock. ai-engineer +
  code-reviewer + codex reviewed (float4-exactness, batched UPDATE, bare-flag
  rejection, tag-trim, dangling-target gate — all applied).

## [memex-v1.3.43] — 2026-06-12

### Added
- **Slug-based page-type inference.** `page_put`'s `type` is now OPTIONAL: when
  omitted, `putPage` infers it from the slug's first segment via
  `inferPageType` (`people/…` → person, `companies/…` → company, `meetings/…`
  → meeting, etc.), defaulting to `note` for an unrecognized prefix. An
  explicit type always wins — fully backward-compatible. The vault's folder
  convention now drives typing, which feeds the gazetteer's `person`/`company`
  entity filter (memex-v1.3.41) without the caller having to spell the type out.
  Inference applies only when CREATING a page with no explicit type — an
  omitted-type re-put PRESERVES the page's existing type (it is resolved
  inside the write transaction after the current row is read), so a typed page
  is never silently re-typed. Migration-free. code-reviewer (ship) + codex,
  which caught the re-type-on-update bug (now preserved) and the blank-type
  case (treated as omitted); both handled.

## [memex-v1.3.42] — 2026-06-12

### Added
- **Facts-fence reconciliation — the `## Facts` fence becomes the system of
  record (migration 035).** The `## Facts` markdown fence (memex-v1.3.32) was inert.
  Now, on every page write, the page's fence is parsed and projected into the
  `entity_facts` index: the page's fence-owned fact rows are wiped and the
  active (non-struck) rows re-inserted, keyed by two new NULLABLE columns
  (`source_markdown_slug` + `row_num`). This is LLM-FREE and deterministic —
  the fence is canonical structured markdown (a deterministic fact projection,
  minus optional fact embedding).
  The wipe is scoped to `source_markdown_slug = <page>`, so a legacy or
  explicitly-asserted fact (NULL, e.g. via `add_fact`) is invisible to it and
  survives — the column scoping is the empty-fence guard. Reconciliation runs
  on EVERY put (a no-op re-put is the repair path) and re-reads the page's
  current body, guarding on `content_hash` so a concurrent newer write is never
  overwritten with a stale projection. A malformed fence (markers present but
  zero parseable rows) does NOT wipe — a syntax typo can't silently destroy the
  prior facts; only a genuinely absent fence clears them. `page_delete` purges
  the page's fence facts. The `## Facts` fence is also now stripped before
  document chunk-indexing (`indexDocument`) so the table is not double-
  represented as searchable prose. Default-on; `MEMEX_FACTS_FENCE=0` kill
  switch. Reviewed by code-reviewer (no blockers) + codex, which caught a
  reconcile-only-on-change gap (re-put now repairs), the separate-tx
  stale-projection race (now content_hash-guarded), a missing page_delete
  purge, malformed-fence destruction, INTEGER row_num overflow, an unbounded
  insert loop, and the un-stripped fence in the chunk path; all fixed.

## [memex-v1.3.41] — 2026-06-12

### Added
- **Gazetteer auto-linking (opt-in, default OFF).** Beyond the explicit
  `[[wikilink]]` syntax, memex can now derive `mentions` graph edges from a
  page body by matching plain-text references to KNOWN entity pages. A
  gazetteer is built from existing `person`/`company` page titles + their
  declared aliases (#3); the body is scanned with maximal-munch (longest phrase
  wins) at unicode word boundaries, and each first mention of an entity becomes
  a `mentions` edge resolved to that page's canonical slug. Built on the slug
  canonicalizer (#1) + aliases (#3) — the matches ARE existing pages, so no
  fuzzy guessing. **DEFAULT OFF** (`MEMEX_GAZETTEER=1` to enable): auto-linking
  prose against page titles is false-positive sensitive, and memex's single flat
  vault has no page-type/source scoping to contain a bad match. Conservatively guarded: only named-entity
  types; a min phrase length, stop-word list, and ambiguity drop (two pages
  claiming one title → no link); a **proper-noun heuristic** (a match whose
  surface form is lowercase in the prose — the common-word sense — is skipped);
  existing `[[wikilink]]` spans masked out; first-mention dedup; the gazetteer
  replaces only its own `link_kind='plain'` edges and never clobbers an
  operator-asserted `mentions` edge (`INSERT … ON CONFLICT DO NOTHING`).
  Reviewed by security-engineer (no Crit/High/Med — regex escaping bounded,
  SQL parameterized, write-path is internal-token-gated, no redaction bypass),
  ai-engineer (drove the proper-noun heuristic + unicode boundaries + the
  maximal-munch test), and codex.

## [memex-v1.3.40] — 2026-06-12

### Added
- **Warn-state envelope for cycle phases.** A maintenance-cycle phase result was
  binary `ok: boolean` — a phase that COMPLETED but with non-fatal issues (e.g.
  embed-stale re-embedded most chunks but a few hit a transient Bedrock error,
  or snapshot computed but couldn't persist) reported `ok: true` and the partial
  failure was invisible. `PhaseResult` and `CycleResult` now carry a three-state
  `status: "ok" | "warn" | "fail"` (a three-state envelope) alongside the
  unchanged `ok` (back-compat: `warn` is still
  `ok: true`, and a warn does NOT fail the cycle). A small `deriveStatus(phase,
  detail)` with explicit per-phase rules computes warn (embed-stale + extract
  per-document errors, snapshot non-persist, orphans-purge a zero-chunk/corrupt
  doc); by-design informational signals (reconcile-links `unresolved`,
  orphans-purge `docs_missing_on_disk` routine churn) stay `ok`. The cycle
  runner emits a `warn`-level progress log on a warned phase and the `cycle`
  recipe renders `status=ok|warn|FAIL` per phase. memex's functional `runPhase`
  wrapper already gave uniform error handling, so a base-CLASS
  refactor was intentionally NOT adopted (it would be churn) — only the
  observability kernel landed.

## [memex-v1.3.39] — 2026-06-12

### Added
- **Wall-clock budget on a single tree-sitter parse.** The code chunker already
  caps input by byte size, but a small-yet-pathological file can still make the
  WASM parser spin — and `parser.parse()` is synchronous, so a `Promise.race`
  can't interrupt it. `parseWithBudget` now runs every code parse under a
  wall-clock budget via tree-sitter's `progressCallback` (the in-process cancel
  lever: returning truthy from the periodically-invoked callback aborts the
  parse to null). On overrun `parseWithBudget` resets the parser and throws
  `ParseTimeoutError`, which propagates out of `chunkCode`/`extractCodeEntities`
  *before* the reindex write — so the per-file `try/catch` in the code sweep
  skips that one file and PRESERVES its prior chunks/edges, rather than hanging
  the sweep or silently overwriting a reindex with a half-parsed symbol's edges.
  Default 5s, override with `MEMEX_PARSE_TIMEOUT_MS` (0 disables). Used the
  progress callback rather than `setTimeoutMicros` because the latter's i64
  argument mis-marshals under Bun's WASM bridge. Reviewed by code-reviewer +
  codex; codex reproduced a parser-poisoning bug (a cancelled tree-sitter parser
  is left resumable, so the next parse on the cached instance returned a
  spurious `hasError` — fixed by `parser.reset()` on cancel) and flagged the
  partial-overwrite and the sub-1ms-floors-to-disabled edges; all fixed. The
  budget is cooperative, not hard preemption (the callback fires ~every 100
  parser ops, so a trivially-short parse or a pure-lexer hang isn't interrupted)
  — documented in the helper.

## [memex-v1.3.38] — 2026-06-12

### Added
- **Declared page aliases (migration 034).** A page can now name its
  alternate identities in `compiled_truth.aliases` (e.g. a `people/bob` page
  with `aliases: ["Robert", "Bobby"]`), and a `[[Robert]]` wikilink resolves
  to `people/bob`. A new `page_aliases` index table is kept in lockstep with
  every `putPage` (the alias set is replaced inside the same write
  transaction; a hard page delete cascades, a soft delete is filtered out by
  the resolver and restored automatically). The wikilink slug canonicalizer
  gains an authoritative **alias** stage — ranked just below an exact slug
  match and above the fuzzy tail/prefix/trigram cascade — so a declared alias
  always wins over a fuzzy guess. Aliases are normalized as free-text phrases
  (NFKC + lowercase + whitespace-collapse, length- and count-capped), not
  slugified. Collision-safe: when two pages claim the same alias the resolver
  returns no match and falls through to the cascade rather than arbitrating
  (same safe-by-default posture as the canonicalizer). Cross-page edges
  re-resolve on their own next wikilink sync (eventual consistency, the same
  model as the slug canonicalizer); the migration needs no backfill since
  declared aliases are a new convention. Reviewed by code-reviewer + codex —
  codex caught a self-exclusion-before-collision-detection bug (a source-vs-
  other alias clash now correctly falls through), a catch-all that could mask
  a real DB error into a wrong-slug fuzzy match (now only the pre-migration
  table-missing case is swallowed), key truncation that could collapse two
  long aliases (over-limit aliases are dropped, not cut), an unsanitized
  NUL/surrogate reaching the `page_aliases` TEXT insert (now derived from the
  same well-formed value as the jsonb payload), and a missing `slug` index for
  the per-page replace; all fixed.

## [memex-v1.3.37] — 2026-06-12

### Added
- **Entity-slug canonicalization for wikilinks (migration 033).** A
  `[[wikilink]]` mention is now resolved to an EXISTING canonical page slug
  before its graph edge is written, instead of always minting a slugified
  target — so `[[Alice Smith]]` lands on `people/alice-smith` rather than a
  dangling `alice-smith`. A new deterministic, LLM-free resolver
  (`core/slug-canonicalize.ts`) runs a confidence-ordered cascade: (1) exact
  slug match; (2) unique exact-tail match on a namespaced slug's basename
  (`[[Acme]]` → `companies/acme`); (3) unique prefix expansion
  (`[[alice]]` → `people/alice-smith`); (4) a pg_trgm `similarity()` fuzzy
  match on title + slug basename, gated by both a threshold AND a margin over
  the runner-up; (5) the legacy slugify floor (always yields a slug, so an
  edge is still created). Resolved edges are stamped
  `resolution_type = 'qualified'`, the slugify fallback `'unqualified'`
  (migration-029 columns), and `link_kind = 'plain'`. Migration 033 enables
  the `pg_trgm` extension (loaded as a PGLite contrib for tests); stage 4
  uses `similarity()` with an explicit threshold, so no GIN trigram index is
  required at this vault's scale. **Safe-by-default** (ai-engineer +
  code-reviewer + codex review): because memex is a single flat vault with no
  source-scoping or dir/page-type hints, the fuzzy stage runs LAST, the
  tail/prefix stages resolve ONLY when the match is unique (genuine ambiguity
  falls through to the slugify floor rather than being silently arbitrated),
  the fuzzy threshold defaults to a conservative `0.7` with a runner-up
  margin, and connection_count tie-breaking was deliberately NOT adopted (a
  rich-get-richer bias whose wrong `qualified` edge would compound across
  future resolutions). Canonicalization is default-on with a
  `MEMEX_WIKILINK_CANONICALIZE=0` kill switch and a `MEMEX_WIKILINK_TRGM`
  threshold override. The boost is dormant on existing live edges until a page
  is re-synced; a future `[[mention]]` rewrite lights it up. codex caught a
  resolver-contract self-resolution leak (stage 1 now skips a self-match) and
  the unnamespaced-prefix sprawl (tail/prefix restricted to namespaced slugs);
  both fixed.

## [memex-v1.3.36] — 2026-06-12

### Added
- **Code doc-comment extraction + weighted FTS (migration 032).** The code
  chunker now extracts a symbol's documentation comment — the JSDoc/`//` block
  immediately above a JS/TS function/class/method (climbing past an `export`
  wrapper, capturing only a contiguous run of comments adjacent to the symbol so
  a file-level license header is not mistaken for a doc) or the leading
  docstring of a Python `def`/`class`. It is stored in a new `chunks.doc_comment`
  column and folded into the chunk FTS at weight `A` (migration 032 extends the
  migration-030 `search_vector` trigger), so a query that uses a function's DOC
  vocabulary — not its identifier — ranks that function's chunk above chunks
  that only mention the term incidentally in prose. NULL-safe and markdown-safe:
  markdown chunks and symbols without a doc comment leave `doc_comment` NULL, so
  their weight-`A` segment is empty and their matched set + relative order (and
  thus the rank-based RRF contribution) are unchanged — only code chunks with a
  doc comment gain the differential boost. The extraction is length-capped
  (2000 chars) so a long doc can't dominate ranking. Config stays `simple` for
  tokenization parity with the existing keyword read path. This completes the
  forward note left in migration 030 ("when doc_comment lands, fold it into the
  'A' segment"). Reviewed by ai-engineer + code-reviewer + codex.

## [memex-v1.3.35] — 2026-06-12

### Added
- **Two-layer query-cache invalidation (migration 031).** The exact-match query
  cache previously gated only on the global `document_generation_clock`: any
  document write bumped the clock and invalidated the WHOLE cache, even queries
  that never touched the changed doc. This adds a second, finer layer. A new
  per-document `documents.generation` counter is bumped (folded into the
  indexer's UPSERT) only for the document actually re-written, and each cache
  row records a `query_cache.doc_generations` snapshot — `{document_id:
  generation}` for every document its result chunks belong to. On read, Layer 1
  (the clock bookmark) serves a row that is fresh corpus-wide; when the clock
  has advanced, Layer 2 still serves the row iff every referenced document
  still exists with an unchanged generation. A write to an UNRELATED document
  no longer evicts the query. An empty snapshot (empty-result queries and
  pre-migration rows) cannot disprove staleness, so it relies on Layer 1
  exclusively. A single shared SQL freshness clause drives read, prune, and
  stats so all three agree on "servable". Every writer that changes a
  ranking-relevant field of a document now bumps that document's generation +
  the global clock so Layer 2 stays sound: `indexer-tx` (content/frontmatter),
  the `frontmatter-inference` cycle phase (salience), and
  `backfillDocumentSources` (source-boost + scope). `memex embed` re-embeds
  chunks WITHOUT bumping any generation, so it clears the cache outright rather
  than just bumping the clock. `putCachedQuery` persists a row only when the
  live clock still equals the clock the caller read before ranking — a
  mid-search write therefore never produces a servable-but-stale cache row.
  Accepted tradeoff (inherent to the two-layer gate): a document
  NOT in the cached result set that becomes relevant does not invalidate the
  row until one of its referenced docs changes or it is pruned — a bounded
  staleness window traded for a higher hit rate. Reviewed by ai-engineer +
  code-reviewer + codex (codex caught the mid-search race and the two
  non-indexer writers; ai-engineer independently flagged the same writers).

## [memex-v1.3.34] — 2026-06-12

### Fixed
- **Well-form lone UTF-16 surrogates + NUL before a `::jsonb` cast.** A document
  whose frontmatter carried an unpaired UTF-16 surrogate (e.g. a truncated emoji
  or mis-encoded source) or a NUL would make Postgres reject the `::jsonb` cast
  and abort the whole index transaction — a single bad file could wedge
  indexing. A new `core/well-form.ts` sanitizer (`wellFormForJsonb` /
  `wellFormJsonbValue`) replaces lone surrogates with U+FFFD (via
  `String.prototype.toWellFormed`) and drops NUL, deep-walking object keys and
  values; valid surrogate pairs (real emoji) are preserved. Applied at every
  frontmatter writer (`indexer-tx`, the `frontmatter-inference` cycle phase) and
  the page `compiled_truth` jsonb write, generalized to cover the NUL case.
  Reviewed by code-reviewer.

## [memex-v1.3.33] — 2026-06-12

### Added
- **`memex search modes` — read-only ranking-config view.** A new diagnostic
  subcommand that prints the ACTIVE post-fusion ranking knobs (title-phrase
  boost, per-prefix recency decay, near-dup Jaccard threshold, opt-in rerank,
  query cache) with each one's resolved value, default, and `MEMEX_*` env
  override, plus the intent taxonomy and the cheap-heuristic rules and the
  query-cache ranking signature. It resolves the SAME getters the live search
  path uses (so it can't drift), runs no search and touches no storage, and
  doubles as a config validator — a malformed `MEMEX_*` value fails loudly here
  before it can break a real search. `commands/search-modes.ts`.

## [memex-v1.3.32] — 2026-06-12

### Added
- **`## Facts` fence parser/renderer (LLM-free).** A new pure markdown
  <-> structured-rows boundary (`core/facts-fence.ts` + the generic
  `core/fence-shared.ts` table-row primitives): `parseFactsFence` /
  `renderFactsFence` / `stripFactsFence` round-trip a `## Facts` fenced table
  (`| # | claim | confidence | source |`, a `~~struck~~` claim marks the fact
  inactive) on an entity's page. This makes the page markdown the
  system-of-record for facts so they stop being DB-only and reset-fragile; the
  `entity_facts` table (migration 018) becomes a derived index. No DB, no LLM,
  no I/O — and INERT until a future `extract_facts` cycle phase consumes it.
  Projected onto memex's simpler fact model (no
  kind/visibility/notability/typed-claim columns). The pipe/backslash escape
  (`escapeFenceCell`) and the
  cell split (`parseRowCells`, a character scanner) are a true round-trip
  inverse. Reviewed by code-reviewer (escape-inverse hardened for trailing
  backslashes).

## [memex-v1.3.31] — 2026-06-12

### Changed
- **Contract-derived param validation at the MCP boundary.** Every tool call is
  now checked against the `OPERATIONS` contract before dispatch: a present param
  must match its declared type, enum membership, and numeric min/max, else the
  call returns a structured `invalid_params` `OperationError`. This enforces, in
  one place, the constraints the advertised `inputSchema` already declares but
  individual handlers checked unevenly. Safe by construction: the MCP client
  derives its params from the same contract, so a well-formed call can never be
  rejected (a per-operation parity test pins this) — only a malformed one, which
  a handler would have rejected anyway. Required-presence is still owned by the
  handlers (their messages are richer); unknown/undeclared params are not
  rejected. One real tightening: an `object`-typed param now rejects a JSON
  ARRAY (arrays were previously accepted by the `typeof === "object"` handler
  guards), matching the schema's `type:"object"` for the loose write-tool fields
  (`compiled_truth` / `payload` / `extra`). Reviewed by security-engineer (ship
  — no new oracle, no injection, no DoS) + code-reviewer. `validateParams` in
  `mcp/operations.ts`.

## [memex-v1.3.30] — 2026-06-11

### Added
- **Per-family retrieval eval gate (test-only).** A new hermetic gate groups
  the retrieval qrels into named query FAMILIES — `body_term` (a control),
  `alias_synonym` (reachable only through the embedder's synonym bridge), and
  `multi_chunk_dilution` (the relevant phrase lives in one chunk of a 3-chunk
  document, competing with a partial-match distractor) — and asserts each
  family's Hit@3 independently. Aggregate metrics can stay green while a single
  retrieval MODE silently regresses; per-family gating catches that. Includes a
  differential probe proving the `alias_synonym` family is a true vector-arm
  sentinel (the keyword arm alone provably cannot satisfy it), so a dead vector
  arm fails the gate. Complements the aggregate hybrid gate; no production code
  changes. `tests/retrieval_quality_families.test.ts`.

## [memex-v1.3.29] — 2026-06-11

### Added
- **Structured `OperationError` envelope for known MCP failures.** A known,
  validated failure (bad params, unknown tool) now returns a machine-readable
  envelope — `{error: <code>, message, suggestion?, docs?}` — instead of a bare
  string, so the calling agent can branch on a stable code and act on the
  recovery hint. On PUBLIC ingress the free-text `message` is withheld (the
  only field that could carry runtime detail); the constrained `error` code and
  author-static `suggestion`/`docs` pass through, a net improvement over the
  previous single generic public string. Raw exceptions stay on the
  fully-redacted path unchanged. The `search` param validations (`q`, `k`,
  `token_budget`) and the unknown-tool path now throw it. Reviewed by
  security-engineer (ship — message-drop is a structural control, no
  enumeration/XSS/prototype-pollution) + code-reviewer. A structured
  `OperationError`, with memex's public message-redaction contract
  added. New `core/operation-error.ts`.

## [memex-v1.3.28] — 2026-06-11

### Changed
- **Rate limiter: LRU eviction + TTL instead of fail-closed at capacity.** The
  per-IP token-bucket limiter used to refuse all new keys once its `maxKeys`
  cap (10 000) filled — so a flood of distinct source IPs could lock out every
  new legitimate caller (a trivial denial of service). It now evicts the
  least-recently-used bucket to admit a new key, so a new caller is always
  admitted while memory stays bounded; per-key throttling is unchanged, and an
  active caller is self-healing (each request re-marks it most-recently-used,
  out of eviction range). A TTL sweep (`ttlMs`, default 15 min) now drops
  buckets untouched past the window alongside the existing idle
  (fully-refilled) sweep. Reviewed by security-engineer (ship, net improvement
  over fail-closed) + code-reviewer.

## [memex-v1.3.27] — 2026-06-11

### Added
- **`memex embed [--limit N] [--dry-run]` — embedding backfill.** Re-embeds
  non-code chunks that have no row in the `embeddings` table — the operator
  remedy when `memex status` / `memex doctor` (source-health) report
  `embed_coverage` below 100%. Such chunks (indexed before embedding was wired,
  left behind by a dropped embedding-dimension migration, or skipped by a
  transient Bedrock failure mid-index) are invisible to the vector arm of
  hybrid search — only the keyword arm can reach them — so a silent retrieval
  hole opens. The command walks the missing chunks and computes their Titan
  vectors. Code chunks are graph-only by design and stay excluded (the
  candidate filter matches source-health's `embeddable` definition). Idempotent
  (`ON CONFLICT DO NOTHING` + an `IS NULL` anti-join, so a re-run only embeds
  what is still missing); per-chunk failures are counted, not fatal; `--dry-run`
  counts without any Bedrock call; `--limit N` caps cost per run. A successful
  backfill bumps the document-generation clock so the exact-match query cache
  is invalidated — a ranking cached before the repair no longer bypasses the
  freshly-embedded chunks. The recorded model id is sourced from the same
  constant `embedText` defaults to, so a backfilled row never drifts from the
  embedder that produced it.

## [memex-v1.3.26] — 2026-06-11

### Added
- **Weighted chunk FTS (`search_vector`).** The keyword search arm now ranks
  against a new weighted `chunks.search_vector` (migration 030) instead of the
  flat `ts` column. A chunk's symbol identity — `symbol_name` plus its
  `parent_symbol_path` scope, populated for code chunks by migrations 027/028 —
  sits at FTS weight `A`, above the body text at weight `B`, so a query that
  names a function/class (or its enclosing scope) ranks that symbol's chunk
  above chunks that only mention the term in prose. Markdown chunks have no
  symbol columns, so their lexemes all fall to weight `B` — a uniform shift
  from the old default `D` that scales `ts_rank_cd` identically and leaves
  their relative order (and the rank-based RRF contribution) unchanged; only
  symbol-bearing chunks gain the differential boost. The tokenizer config is
  unchanged (`simple`), so the matched set for markdown chunks is identical to
  the old `ts`. For code chunks it is also a small recall gain — a query naming
  an enclosing scope now reaches a nested chunk whose body omits it. Computed by a `BEFORE INSERT OR UPDATE` trigger (the
  `array_to_string` fold of the scope array is not immutable, so a generated
  column was not possible); existing rows are backfilled in the migration.
  A weighted chunk FTS — the `doc_comment` /
  `symbol_name_qualified` weight-`A` inputs do not exist in memex yet and fold
  in when those columns land.

## [memex-v1.3.25] — 2026-06-11

### Added
- **Near-duplicate dedup (Jaccard text similarity).** After the existing
  per-document dedup, a new stage drops a hit whose text is too similar
  (word-set Jaccard > `MEMEX_NEARDUP_JACCARD`, default `0.85`) to a
  higher-ranked already-kept hit. Per-doc dedup keeps one chunk per document,
  but two DIFFERENT documents can still carry near-identical text (a note and
  its `.bak` copy); this collapses them to the higher-ranked twin. Greedy and
  rank-order-preserving; an empty/contentless hit is never dropped. Skipped for
  `exact` intent ("show me everything") and disabled entirely when the threshold
  is set `> 1.0`. This is a Layer-2 text-similarity dedup; a type-diversity
  layer (needs a page-type taxonomy memex lacks) and a compiled-truth guarantee
  (an LLM-cycle artifact memex lacks) are intentionally out of scope. The
  threshold is folded into the query-cache ranking signature, so
  changing it re-keys the cache. New `dedupByTextSimilarity` in
  `core/search/dedup.ts`.

## [memex-v1.3.24] — 2026-06-11

### Fixed
- **Deterministic tie-break in the keyword search arm.** `keywordSearch` ordered
  by `ts_rank_cd` alone, so equal-rank ties — common when several chunks share
  the query terms — resolved in the storage engine's unspecified order, a latent
  source of green-local / red-Linux divergence (the same flakiness class as the
  mock-leak incident). Both keyword queries now append `, id COLLATE "C" ASC`: a
  byte-order secondary key that is identical on PGLite and live RDS regardless of
  their default collations. `ts_rank_cd` is a computed expression (always sorted,
  never index-backed), so the tie-break is free — no plan change, no ranking
  change, only the previously-unspecified tie order is now stable. The vector arm
  is deliberately left untouched: a secondary key on a pgvector `<=>` ORDER BY
  can defeat the HNSW index, and exact cosine ties on real embeddings are
  vanishingly rare.

## [memex-v1.3.23] — 2026-06-11

### Added
- **Hermetic retrieval-quality gate over the full hybrid path.** The CI
  correctness gate now covers vector + keyword + RRF fusion (previously only the
  keyword arm), with NO Bedrock: a deterministic basis-vector embedder
  (`tests/det-embed.ts` — FNV-1a token hash → 1024-dim L2-normalized
  bag-of-words) seeds chunk vectors and is injected into the query side through
  a new `SearchOptions.embedQuery` seam, while intent override + `noExpansion` +
  `noCache` strip the remaining LLM calls. A change that regresses hybrid
  ranking below the floors (hit-rate, MRR, nDCG — env-overridable) now turns the
  suite red. The `embedQuery` option defaults to the real Titan embedder, so it
  is a test-only injection with zero production behavior change.

## [memex-v1.3.22] — 2026-06-11

### Added
- **Adaptive return-sizing (opt-in, default OFF).** A new per-call
  `adaptiveReturn` search option trims the returned hit list to an
  intent-driven cap instead of always returning the full top-K: single-answer
  intents (`factual` / `exact`) get a tight cap (default 2), broad intents
  (`topic` / `howto` / `personal`) get a recall-preserving cap (default 6), with
  an at-least-`minKeep` failsafe so a caller never gets a silent blank when
  candidates exist. `true` enables the defaults; a partial object overrides the
  caps. Keyed to memex's own
  `Intent` values, and — because memex's hybrid score is RRF-fused (no
  trustworthy cliff) — the mechanism is a cap, not a score-cut. Applied as the
  FINAL view, after the query cache stores the full ranked set and after the
  eval-capture hook records it, so it never poisons the cache and never shrinks
  the eval window. Default OFF → identical results for every existing caller.
  New `core/search/return-policy.ts`.

## [memex-v1.3.21] — 2026-06-11

### Security
- **Query-expansion prompt-injection guards.** The query-expansion step asks
  Nova Lite (Bedrock Converse) for paraphrase variants of the user query. Both
  sides of that call are now sanitized: `sanitizeQueryForPrompt` neutralizes the
  query before it reaches the model (caps length, strips code fences + HTML-ish
  tags, drops a leading instruction-override preamble such as
  `ignore:`/`system:`, collapses whitespace, and warns — without echoing the
  content — when it changes anything), and `sanitizeExpansionOutput` validates
  the untrusted model output (strips control characters, drops empties, caps
  length, dedupes, caps the count). Defense-in-depth: the query already travels
  in the user turn and the variants only become additional keyword (tsquery)
  search passes — never code, never re-fed to an LLM — so this hardens the trust
  boundary without changing results for a normal query. New exports in
  `core/search/expansion.ts`.

## [memex-v1.3.20] — 2026-06-10

### Added
- **Title-phrase boost.** When the query is a contiguous phrase in a page's
  title (a "name of the thing" query), that hit's score is nudged up by a
  scale-invariant factor (`MEMEX_TITLE_BOOST`, default `1.25`, ON) so the page
  surfaces over a weak body chunk that merely mentions the terms. It is a
  title-superstring matcher: a multiplier is scale-invariant, so it applies
  cleanly onto memex's RRF score (where cosine floors would not). Matching is deterministic and zero-I/O — a contiguous token-run inside
  the title (token-boundary, not substring) gated by ≥2 non-stopword content
  tokens, or an exact full-title match (covers single-word chosen names). Set
  `MEMEX_TITLE_BOOST` ≤ `1.0` to disable; a fractional value warns (the boost
  only ever multiplies up). New `core/search/title-match.ts`.

### Changed
- **`evidence` now recognizes `exact_title_match`, and `exists` is tightened.**
  A title-phrase hit is stamped `exact_title_match` (→ `create_safety: exists`)
  at any rank — the strongest, arm-independent signal. The both-arms→
  `high_vector_match`→`exists` path is now gated on the hit landing in the top
  rank band (the first 3 results) rather than firing for any both-arms hit:
  the wide retrieval fanout means co-membership in both arms is not the same as
  a high rank, so a common token could previously land an irrelevant chunk in
  both arms and read a false `exists`. A both-arms hit outside the head now
  reads `keyword_exact` (`probable`) instead. This is more conservative (the
  worse error — a false `exists` that hides a real page and risks silent data
  loss — is removed) while the rank band still protects a legitimate page that
  sits at rank 1–2. Cache-hit results gain `exact_title_match` too (it keys off
  the hit title, computable without arm membership); everything else keeps the
  conservative default. Search ordering changes only for title-phrase hits.
- **Query-cache key folds in a ranking signature.** The exact-match query cache
  stores an ordered result list; its key now includes a `RANKING_VERSION` tag,
  the live `MEMEX_TITLE_BOOST` (read through the same memoized getter the
  ranking uses, so the key and the order can't diverge), and the raw
  `MEMEX_RECENCY_DECAY` env — so deploying a ranking change or changing either
  env re-keys the cache immediately instead of serving a pre-change ordering
  until the document clock next advances. (Time-based recency drift within a
  cache lifetime remains by design — the cache is gated on the document
  generation clock, so any write refreshes it.)

## [memex-v1.3.19] — 2026-06-10

### Added
- **Search hits carry `evidence` + `create_safety`.** Every search result is
  now stamped with WHY it matched, not just a score: `evidence` names the
  strongest signal that surfaced the chunk (`high_vector_match` when both the
  vector AND keyword arms found it, `keyword_exact` for a keyword-only match,
  `weak_semantic` otherwise) and `create_safety` (`exists` / `probable` /
  `unknown`) is the derived "is this page already here?" hint an agent can key
  its don't-duplicate decision off instead of a raw score. Mapped to memex's
  score model: memex's hybrid score is RRF-fused (rank-based),
  so the signal is which retrieval ARM(s) surfaced the chunk, not a calibrated
  0..1 cosine floor — conservative by design, so a soft signal never reads as `exists`.
  Pure-additive: it does not reorder results. The two labels are constrained
  enums (no note content), so they surface on both internal and public ingress.
  Cache-hit results (which hydrate stored chunk ids without re-running
  retrieval) get the conservative default `weak_semantic` / `unknown`, so the
  contract is always present and never a false `exists`. New
  `core/search/evidence.ts`.

## [memex-v1.3.18] — 2026-06-10

### Changed
- **MCP tool schemas are now generated from one contract.** The 25 inline
  JSON-Schema `inputSchema` blocks (which had to be hand-kept consistent across
  the HTTP and stdio surfaces) are replaced by a single `OPERATIONS` contract
  (`mcp/operations.ts`): each tool declares its params as typed `ParamDef`s and
  the schema is derived by `operationInputSchema` / `paramDefToSchema`. The
  defs MCP clients receive are byte-for-byte identical — a snapshot-equivalence
  test pins the generated output against the original hand-written defs, so
  this is a proven zero-behavior refactor. It removes the drift risk and gives
  a typed surface to build derived param validation on next.

## [memex-v1.3.17] — 2026-06-10

### Added
- **Opt-in JSONL audit trail for MCP tool calls.** When `MEMEX_AUDIT_DIR` is
  set, each tool call appends one redacted JSON line to an ISO-week-rotated
  file (`<dir>/audit-<YYYY-Www>.jsonl`) — the same redacted summary the console
  logger uses (tool name, ingress, ok, declared param key names + counts +
  bucketed size; never a value). The two sinks are independent (`MEMEX_AUDIT_DIR`
  for the file, `MEMEX_LOG_REQUESTS` for stdout), both off by default. The
  writer is best-effort: an unwritable dir or full disk is swallowed so the
  audit trail can never break the request it records. New
  `core/audit-week-file.ts`.

## [memex-v1.3.16] — 2026-06-10

### Added
- **`memex status` — one-shot operational snapshot.** Bundles the three signals
  an operator usually wants at a glance into a single JSON object: index counts
  (`stats`), data/ingest health (embedding coverage, staleness lag, job queue,
  failed jobs — from `brainHealthMetrics`), and the query-cache state
  (total / fresh / stale vs the clock). Read-only and judgement-free — unlike
  `doctor` it sets no exit code; it just reports the numbers, reusing the same
  primitives `doctor` and `cache` use. New `commands/status.ts`.

## [memex-v1.3.15] — 2026-06-10

### Fixed
- **CLI commands that signal failure via `process.exitCode` now actually exit
  non-zero.** The entrypoint called `process.exit(code)` with the cli case's
  return value, and an explicit `0` argument OVERRIDES any `process.exitCode` a
  command set — so `memex doctor` (and `lint` / `integrity` / `eval` /
  `check-resolvable` / `sources` / …, which print a report and set
  `process.exitCode = 1` while returning 0) exited 0 even on failure, silently
  breaking their documented cron/CI "exits 1 on failure" contract. A new
  `resolveExitCode` honours an explicit non-zero return first, then falls
  through to `process.exitCode` — repairing every affected command at once.

## [memex-v1.3.14] — 2026-06-10

### Added
- **`memex call <tool> [--args '<json>']` — invoke any MCP tool from the
  shell.** A convenience for operators and smoke tests: exercise a tool exactly
  as the MCP transport would, without standing up an MCP client. Dispatch runs
  on the INTERNAL ingress (same trust as `reindex` / `apply-migrations`), so
  write tools and full unredacted read output are available — the public-bearer
  surface is a separate path and is unaffected. `--args` must be a JSON object;
  the exit code is 1 when the tool returns an error result, so it composes in
  scripts. New `commands/call.ts`.

## [memex-v1.3.13] — 2026-06-10

### Added
- **Redacted MCP request logging (opt-in).** `summarizeMcpParams` turns a tool
  call's params into a log-safe summary — which *declared* parameter names were
  present (from the tool's schema), how many *unknown* keys came along, and a
  coarse byte size — and never a single value (a search `q`, a `page_put` body,
  a slug, a path all stay out of the logs). Size is bucketed UP to the nearest
  1 KB so the exact length can't be binary-searched via repeated probes (a
  content-length side channel). A new `logToolCall` hook in the MCP HTTP
  transport writes one such redacted line per tool call **only when
  `MEMEX_LOG_REQUESTS=1`** — off by default, so there is no behavior change
  until an operator opts in. New `mcp/param-redaction.ts`.

## [memex-v1.3.12] — 2026-06-10

### Added
- **`memex cache` CLI — operator surface for the query cache.** `cache stats`
  reports the query-cache row counts split fresh-vs-stale against the current
  document-generation clock (plus distinct intents and created-at span);
  `cache prune` drops only the stale rows (those a doc write has already
  invalidated — never served, just taking space); `cache clear` drops every
  row. Neither prune nor clear can change search correctness — a miss simply
  recomputes from the live tables. New `core/search/query-cache.ts`
  `cacheStats` / `pruneCache` / `clearCache` + `commands/cache.ts`. Read-only
  for `stats`; no migration.

## [memex-v1.3.11] — 2026-06-10

### Added
- **Brain-level health metrics surfaced by `memex doctor`.** A new
  `source-health` check reports embedding coverage (over the chunks that
  *should* carry a vector — code chunks are graph-only by design and excluded),
  ingest staleness `lag_seconds`, pending `queue_depth`, and `failed_jobs_24h`.
  It is informational by design: only a job that *failed* in the last 24h gates
  the check (an unambiguous "something broke"); coverage / lag / queue are
  reported in the detail rather than declaring the brain unhealthy, because a
  brain can legitimately run with partial coverage (graph-only sources, a
  pending backfill). New `core/source-health.ts` (`brainHealthMetrics`),
  categorized `brain`. Read-only aggregation, no Bedrock, no migration.

## [memex-v1.3.10] — 2026-06-10

### Added
- **`memex doctor` categorizes checks + ranks failures root-cause-first.**
  Each check now carries a `category` (`brain` = data integrity, `ops` =
  infra/setup, `meta` = the doctor itself; the agent-only `skill` category is
  intentionally absent — memex is brain-only), and the report gains a
  `summary` with a per-category ok/fail rollup and a `ranked_failures` list
  ordered root-cause-first. Ordering carries an explicit honesty contract: a
  failure is only annotated `downstream_of` a root when that root is *also*
  failing — co-failure is never treated as proof of causation. A drift guard
  (`tests/doctor_categories.test.ts` + the doctor end-to-end test) fails CI if
  a future check ships without a category. No behavior change to exit codes or
  the existing `checks` array. New `core/doctor-categories.ts` +
  `core/doctor-cause-rank.ts`.

## [memex-v1.3.9] — 2026-06-10

### Changed
- **Link-provenance columns on `links` made usable (migration 029).**
  Migration 024 (P0) had already laid five provenance columns on `links` as
  bare nullable TEXT stubs (`context`, `link_kind`, `origin_page_id`,
  `origin_field`, `resolution_type`) but nothing populated or constrained
  them. Migration 029 turns the stubs into a usable contract so a future
  LLM-free enrichment pass (gazetteer auto-link, typed-NER) and a reconcile
  pass can rely on them: `context` becomes `NOT NULL DEFAULT ''` (a missing
  window is `''`, never NULL — existing NULLs backfilled); `link_kind` gets a
  CHECK (`plain` | `typed_ner`); `resolution_type` gets a CHECK (`qualified` |
  `unqualified`); and the mis-named `origin_page_id` (024 used an integer-style
  name, but this brain is slug-keyed) is **renamed to
  `origin_slug`**, a soft reference consistent with `source_slug` /
  `target_slug`. `addLink` now accepts + validates these and keeps them
  **sticky** on an idempotent re-add (a bare `link` re-call never wipes
  enrichment-written provenance). No public/redaction surface change: the
  `graph_neighbors` / `graph_query` projections do not select these columns
  and the public allowlist excludes them — `context` (free-text note content)
  can never reach a public-bearer caller. The explicit `link` MCP tool
  contract is unchanged. Every migration step is guarded (idempotent).
  Unblocks link reconciliation + NER.

## [memex-v1.3.8] — 2026-06-10

### Changed
- **`chunks.parent_symbol_path` widened scalar TEXT → `TEXT[]` — nested code
  symbols keep their full ancestor chain.** The code chunker (migration 027,
  memex-v1.3.4) recorded only the innermost enclosing symbol, so a method inside
  `outer() { class Inner { … } }` stored `"Inner"` and lost `"outer"`. The
  chunker now emits the whole scope chain outermost-first
  (`["outer","Inner"]`); the indexer persists it as a `TEXT[]`, and
  migration 028 casts existing scalar values to 1-element arrays in place
  (no data loss — the innermost parent is preserved; deeper chains fill in
  on the next reindex of each file). Markdown chunks stay NULL. The column
  is not yet surfaced in search output, so there is no public/redaction
  surface change. Substrate for later symbol-edge / qualified-name
  resolution.

### Added
- **Hermetic retrieval-quality CI gate (keyword arm).** A deterministic
  test seeds a tiny corpus, runs the keyword/FTS search over a set of query
  families, scores it with the IR-metric primitives (recall@k / MRR /
  nDCG@k), and asserts floor thresholds — so a change that regresses keyword
  ranking turns the suite red. No Bedrock, no embeddings. (The vector/hybrid
  arm needs a deterministic query-embedder injection point — tracked as a
  follow-up.)
- **`scripts/mcp-refresh.sh` — one-shot client bearer refresh.** Pulls the
  current public bearer from Secrets Manager and re-registers the memex MCP
  server in Claude Code, so a client holding yesterday's (rotated) token can
  recover from 401s without manual steps. Keeps the strong daily rotation;
  just removes the manual re-register. Token is fetched fresh, never printed,
  and the `claude mcp add` output is suppressed so it can't echo the header.
  Env-driven (`MEMEX_MCP_URL`, optional `AWS_PROFILE`/`AWS_REGION`/
  `MEMEX_SECRETS_PREFIX`); runs on the operator's machine, not the host.

## [memex-v1.3.7] — 2026-06-09

### Added
- **eval-replay now reports run-to-run retrieval stability.** Each replayed
  query that has a promoted baseline gains a `stability` block — `jaccard`
  (top-k set overlap of the current vs baseline result ids) and `top1` (did
  the rank-1 result stay the same) — with an aggregate `meanJaccard` +
  `top1StableRate`. Computed by new pure IR-metric primitives
  (precision/recall/MRR/nDCG/Jaccard/top-1) in `core/search/metrics.ts`, the
  substrate for the forthcoming retrieval-quality harness + CI correctness
  gate. No change to the live search path.

## [memex-v1.3.6] — 2026-06-09

### Changed
- **Recency decay is now per-prefix instead of one global half-life.** The
  recency multiplier picks its half-life + floor by longest-prefix-match on a
  hit's path: evergreen tiers (e.g. `concepts/`) stop decaying, time-bound
  tiers (e.g. `daily/`, `chat/`) decay fast, entity tiers (`people/`,
  `companies/`) decay slowly. Paths matching no prefix keep the original
  uniform decay (120-day half-life, 0.6 floor), so existing rankings are
  unchanged for un-prefixed content (including code chunks under `src/`).
  Override the map with `MEMEX_RECENCY_DECAY=prefix:halfLifeDays:floor,...`
  (parsed fail-loud so a typo surfaces at startup).

## [memex-v1.3.5] — 2026-06-09

### Security
- **Graph reads now redact relationship provenance on public ingress.**
  `graph_neighbors` / `graph_query` previously returned raw edge rows to the
  public bearer, exposing the full relationship topology *plus* provenance
  (`source_chunk_id`, `written_at`), the confidence signal, and the internal
  row id. The public projection now keeps only the slugs + the constrained
  edge `type` (consistent with the rest of the read surface, where slugs are
  already public) and drops everything else. Provenance is stripped on **any**
  public ingress, independent of `MEMEX_PUBLIC_READ_BODIES` (that flag governs
  note bodies, not graph metadata). Internal ingress is unchanged. Found by a
  cross-model audit (independent reviewers + a structural diff of the read
  surface).

## [memex-v1.3.4] — 2026-06-09

### Added
- **Code chunks now carry symbol metadata.** Indexing a source file records
  each chunk's `symbol_name`, `symbol_type` (function/class/method/arrow/
  const/module-import), `parent_symbol_path` (enclosing symbol), and
  `language` on the live `chunks` table (migration 027) — values the
  tree-sitter chunker already computed but previously discarded. Markdown
  chunks leave them NULL. This lets `code-callees <path>:<line>` name the
  covering symbol straight from the chunk row and is the substrate for
  symbol-aware retrieval. No change to public search output.

## [memex-v1.3.3] — 2026-06-09

### Security
- **Raw exception text no longer crosses the public boundary.** The MCP
  tool dispatcher, the JSON-RPC transport, and the unauthenticated
  `/health` endpoint previously echoed an exception's message straight to
  the caller — on a DB fault that could leak Postgres schema/column names
  or the DSN host. A shared `publicSafeErrorMessage` helper now logs the
  real detail server-side and returns a generic `"internal error"` on
  public ingress (and always for `/health`); the internal path keeps the
  full detail for debugging. Found by an adversarial security audit.

## [memex-v1.3.2] — 2026-06-09

### Changed
- **Migrations now fail fast instead of hanging a deploy.** Each migration
  transaction sets `lock_timeout` before its DDL, so an `ALTER`/`ADD COLUMN`
  that can't acquire its `ACCESS EXCLUSIVE` lock (because a long-running
  query holds a conflicting one on live RDS) aborts and rolls back rather
  than blocking the deploy indefinitely. Default is `10s`; override with
  `MEMEX_MIGRATION_LOCK_TIMEOUT` (e.g. `60s`, `5min`) for a one-off
  migration that must wait behind a known long transaction — a malformed
  value fails the deploy loudly. No effect on local PGLite
  (single-connection, no lock contention).

## [memex-v1.3.1] — 2026-06-08

### Removed
- **The Obsidian / markdown auto-watch recipe.** `serve` no longer spins up
  a filesystem watcher + boot-time vault sweep. Markdown still enters the
  brain on demand via the `memex reindex` CLI and the MCP `index` tool (and
  pages via `page_put`) — only the always-on vault recipe + its chokidar
  watcher are gone (it was already disabled in production). Stale "Obsidian"
  references across docs and comments were cleaned up; the functional
  dotfile ignore globs (`.obsidian`, `.git`, …) and the `index`/`reindex`
  path-guard are unchanged.

## [memex-v1.3.0] — 2026-06-08

### Changed
- **Hybrid search now honours a document's declared importance.** A
  frontmatter `pinned: true` floors a gentle salience multiplier at 1.3×,
  and `weight: <n>` sets it explicitly (clamped to 0.5–2.0×). Applied as a
  post-fusion nudge alongside recency; documents that declare neither are
  unaffected (1.0×). Lets you pin/weight notes without touching the engine.
- **Hybrid search now nudges fresher content up the ranking.** A gentle,
  floor-bounded recency multiplier decays with `documents.updated_at`
  (half-life ~120 days, never below 0.6× so old-but-relevant hits are
  nudged, not buried). Operates on the live retrieval model; a
  missing/unparseable/future timestamp is neutral (1.0×).
- **Hybrid search now weights keyword vs vector retrieval by query
  intent.** Reciprocal Rank Fusion gained optional per-list weights;
  `exact`/`factual` queries lean on keyword (FTS) matches, `topic`/
  `personal` queries lean on semantic vector matches, `howto` stays
  balanced. Gentle multipliers (0.7–1.4) nudge ranking without overriding
  RRF's rank smoothing. Equal-weight behaviour is unchanged when no
  weights are passed.

### Added
- **Exact-match query cache for hybrid search (on by default, fail-open).**
  An identical repeated query now returns its previously-computed ranking
  without re-embedding, re-classifying intent, or re-retrieving — saving
  latency and Bedrock calls. Validity is gated on the live-model generation
  clock, so any document write invalidates the cache automatically; the
  cache stores only chunk ids, re-hydrated from live tables so returned
  content is always current. Any cache error falls through to a normal
  search (it can never break retrieval). Disable per-call with `noCache` or
  globally with `MEMEX_QUERY_CACHE=0`. Migration 026.
- **Cache-invalidation clock on the live retrieval model (internal).** A
  `document_generation_clock` singleton (migration 025) is bumped on every
  document write from the indexer transaction, giving a cheap corpus-level
  "did anything change" signal. Substrate for a forthcoming query cache; no
  behaviour change yet. (The earlier clock from migration 022 sits on the
  dormant `pages` model; this one is on the live `documents`/`chunks` path.)
- **`search` gained an optional `token_budget` parameter.** Caps the total
  size of returned context (~chars/4 tokens); hits are kept in rank order,
  the overflowing tail hit is truncated on a word boundary, and the top hit
  is always returned. Lets an MCP client ask for right-sized context instead
  of a fixed `k` chunks. Unset = unchanged behaviour.
- **Schema substrate for retrieval-quality work (internal, no behavior
  change yet).** A per-page `generation` counter plus a global
  `page_generation_clock` singleton provide a cheap cache-invalidation
  signal for a future query cache; new `tags` / `raw_data` / `config` /
  `ingest_log` metadata tables; and provenance / ranking-signal columns on
  `pages` / `sources` / `links` (e.g. `emotional_weight`,
  `last_retrieved_at`, link `context`/`origin`). All additive — the
  foundation the retrieval-quality phases build on. Migrations 022–024;
  the generation bump is applied at the application layer inside the
  existing page-write transaction (memex uses no DB triggers).

## [memex-v1.2.13] — 2026-06-07

### Security
- **EC2 security group SSH inbound now actually closes when disabled.**
  The SSH ingress rule was defined with a `dynamic "ingress"` block whose
  `for_each` collapsed to an empty list when `ssh_allowed_cidr=""` — but a
  dynamic block that iterates zero times leaves the `ingress` attribute
  *unset* (null), which the AWS provider reads as "do not manage ingress",
  so the live `/32` rule was never removed. Rewrote it as an explicit
  `ingress = var.ssh_allowed_cidr != "" ? [{…}] : []` argument; the empty
  list forces the provider to delete all inbound rules. Set
  `ssh_allowed_cidr=""` and applied — the live SG now has zero inbound
  (host is reached only via SSM Session Manager).

### Removed
- **Dropped the legacy `subdomain` slot end-to-end.** `var.subdomain` (the
  retired chat-UI host) fed `STACK_SUBDOMAIN` → `.env` `SUBDOMAIN`/
  `PUBLIC_HOST`, none of which any service consumes (compose reads neither).
  Removed it from `variables.tf`, `compute.tf`, `user_data.sh.tftpl`,
  `terraform.tfvars.example`, `scripts/bootstrap.sh`, and `scripts/init.sh`,
  and realigned `tests/init.test.sh` to the new prompt order. The live
  instance is unaffected (`ignore_changes=[user_data]`; bootstrap runs only
  on first boot). The public MCP host (`memex_subdomain` → `brain.*`) is
  untouched.

### Changed
- **`/ship` is now the mandated entry point for shipping.** Documented in
  `CLAUDE.md` that every change must ship via the `/ship` skill, with the
  repo-specific overrides spelled out (ships to `main`, tags + `gh release`
  instead of a `VERSION` file, operator-only commits with no Claude
  co-author, SSM deploy, local tests as the gate).

## [memex-v1.2.12] — 2026-06-06

### Fixed
- **Daily public-bearer rotation never reached the live container.**
  `scripts/rotate-memex-public-bearer.sh` wrote the new bearer to Secrets
  Manager + the on-disk `env_file`, then ran `docker restart` — which does
  NOT reload a changed `env_file` (container env is baked at *create*
  time). So after every 04:00 rotation the container kept the previous
  bearer while SM held the new one, silently breaking public MCP auth for
  any client using the current SM value until the next `compose up`.
  Replaced the restart with `docker compose up -d --force-recreate memex`
  so the freshly-staged `env_file` is actually loaded. Discovered live
  (SM == on-disk env, but the container's `MEMEX_PUBLIC_BEARER` was
  stale). Added `MEMEX_ROTATE_SERVICE` knob (default `memex`).

## [memex-v1.2.11] — 2026-06-05

### Security
- **`entity_recall` public page now passes the full field allowlist.** A
  follow-up `/cso` + bug-hunter pass found the public `entity_recall`
  returned its `page` object via the recall layer's `redact_body`
  destructure (which strips only `markdown_body`) instead of the shared
  `redactBody` / `PUBLIC_SAFE_PAGE_FIELDS` allowlist that `page_get` /
  `page_list` / `page_versions` use. No free-text body leaked (markdown
  body was stripped, `compiled_truth` is public by policy), but it
  returned `deleted_at` and — the real issue — **broke the fail-safe
  invariant**: a newly added `PageRow` field would have leaked by default
  on this one path. `mcp/dispatch.ts` `callEntityRecall` now runs the
  page through `redactBody` on public ingress; regression test asserts
  every returned page key is allowlisted. Internal ingress unchanged.

## [memex-v1.2.10] — 2026-06-05

### Security
- **Supply-chain: SHA-pin `oven-sh/setup-bun`.** The CI workflow pinned
  the third-party action to a mutable `@v2` tag; moved to the commit SHA
  `0c5077e51419868618aeaa5fe8019c62421857d6` (# v2), matching the
  existing `hashicorp/setup-terraform` pin. Removes the tag-move
  supply-chain vector (already heavily mitigated by
  `permissions: contents: read`, no workflow secrets, push/PR-only
  triggers).
- **Least-privilege: drop stale Gmail egress rules.** Removed the
  `993` (IMAP TLS) and `587` (SMTP STARTTLS) egress rules from the EC2
  security group in `terraform/ec2.tf` — the Gmail/IMAP/SMTP
  integrations were removed when memex became MCP-only, leaving those
  outbound ports allowed for no consumer. Egress-only (no inbound
  exposure), so this is hygiene, not a fix; the live SG drops them on
  the next operator `terraform apply` (folded into the deferred
  state-realign maintenance window — see `TODO.md`).

### Changed
- **Documented the public-read-redaction posture as complete.** Every
  body-bearing / free-text read tool now redacts on public ingress;
  the `graph_*` edge-`type` is an explicit, documented *keep* (single-
  holder daily-rotated bearer; constrained enum, not note text; core to
  graph recall). Reframed the now-dead `FORBIDDEN_PATHS_FROM_PUBLIC`
  REST guard in `http/public_guard.ts` as an intentional fail-closed
  defense-in-depth backstop (the REST routes were removed in A.7; the
  set guards against accidental re-introduction). No runtime behavior
  change.

## [memex-v1.2.9] — 2026-06-05

### Security
- **Public-ingress redaction now covers entity facts + timeline.** A
  `/cso` audit found the public MCP read path stripped note bodies from
  `search` / `page_get` / `page_list` / `page_versions` and
  `entity_recall`'s page body, but **not** the free-text `fact` and
  `event` strings returned by `entity_facts`, `entity_timeline`, and
  `entity_recall`'s `facts[]` / `timeline[]` arrays — note-derived
  private content reachable by any public-bearer holder, the same leak
  class as the pre-v1.2.0 vault exposure. Added `redactFacts` /
  `redactTimeline` allowlists in `core/public_redaction.ts` (keep
  id/slug/confidence/source/timestamps, drop the `fact`/`event` text)
  and threaded the `redact` flag through the three entity read tools in
  `mcp/dispatch.ts`. Internal ingress and the `MEMEX_PUBLIC_READ_BODIES=1`
  opt-in are unchanged. Regression tests assert the secret text is
  absent anywhere in a public payload (leak-shaped, rename-proof) and
  present on the internal path. Residual `jobs_*` / `graph_*` public
  read exposure tracked in `TODO.md`.
- **Public-ingress redaction extended to `backlinks` + the `jobs_*`
  reads.** A follow-up security review (security-engineer + bug-hunter)
  found the same leak class still open on read tools that were never
  threaded through the public allowlist: `backlinks` returned
  `surfaceForm` (the raw note-authored wikilink display text, e.g.
  `[[people/jane|Jane's lawyer]]` → `Jane's lawyer`), and `jobs_get` /
  `jobs_list` / `jobs_logs` returned `payload` / `result` / `last_error`
  / `idempotency_key` — arbitrary caller JSON plus raw error text that
  can embed vault paths and note snippets, reachable by any public-bearer
  holder (job IDs are discoverable via `jobs_list`). Added
  `redactBacklinks` + `redactJob` allowlists in
  `core/public_redaction.ts` (keep the operational status/metadata, drop
  the free-text fields) and threaded the `redact` flag through
  `callBacklinks`, `callJobsList`, `callJobsGet`, and `callJobsLogs` in
  `mcp/dispatch.ts`. Internal ingress and the `MEMEX_PUBLIC_READ_BODIES=1`
  opt-in are unchanged. Leak-shaped regression tests
  (`mcp_backlinks_jobs_redaction.test.ts`) assert the secret text is
  absent from public payloads and present on the internal path. Closes
  the primary `jobs_*` public-read residual previously tracked in
  `TODO.md`.

## [memex-v1.2.8] — 2026-05-31

### Removed
- **Telegram bridge removed — memex is now reached over MCP only.** The
  chat surface is gone; memex (the brain) is served at
  `GET /health` + `POST /mcp` via cloudflared for MCP clients (Claude
  Code, Cursor, …). Removed:
  - `deploy/telegram-bridge/` (the whole Python daemon, Dockerfile,
    entrypoint) and `deploy/helpers/` (the `memex` MCP-client CLI it
    shipped).
  - The `telegram-bridge` service from `docker-compose.yml` (only
    `memex` + `cloudflared` remain).
  - `telegram-bot-token` from `fetch-secrets.sh`, terraform
    (`secrets.tf`/`outputs.tf`), and the standalone public-bearer file
    (the bearer now lives only in `memex.env`, which memex reads to
    validate incoming MCP bearers).
  - The bearer-rotation script no longer restarts a bridge or delivers
    over Telegram — it rotates the secret + restarts memex.
  - Bridge/telegram tests deleted or updated; compose, dockerfile,
    fetch-secrets, and rotate test suites adjusted.

  cloudflared + `memex-public-bearer` + daily rotation are kept — that is
  the brain's authenticated public MCP ingress. The live
  `telegram-bot-token` secret is deleted out-of-band.
- **Telegram swept from bootstrap/init + all docs.** Dropped the
  `TELEGRAM_BOT_HANDLE` prompt/.env knob (`init.sh`) and the
  telegram-bridge EFS-dir seed (`bootstrap.sh`); rewrote README,
  ARCHITECTURE, AGENTS, llms.txt, SECURITY, CLAUDE, and all
  `deploy/memex/docs/*` + secrets/README to the MCP-only brain
  (answer synthesis is the MCP client's job, not memex's). Adjusted
  the init/bootstrap/compose/dockerfile/fetch-secrets/rotate test
  suites accordingly.

## [memex-v1.2.7] — 2026-05-31

### Removed
- **Terraform: dropped the `home_assistant_token` and `google_calendar`
  Secrets Manager resources** (and their `secret_arns` outputs) — the
  follow-up to the memex-v1.2.6 life-integration teardown. The IAM read policy
  is prefix-scoped (`<secrets_prefix>/*`), so no IAM change was needed.
  The corresponding live secrets (`<prefix>/home-assistant-token`,
  `<prefix>/google-calendar`, plus the manually-created
  `<prefix>/gmail-oauth`) are deleted out-of-band; operators running
  `terraform apply` from an existing state should let the apply reconcile
  the two managed resources (or `terraform state rm` them).

## [memex-v1.2.6] — 2026-05-31

### Removed
- **All external "life" integrations stripped — memex is now a pure
  knowledge brain (Obsidian vault + code) reachable over MCP + Telegram
  chat.** Removed Home Assistant, Google Calendar, and Gmail entirely:
  - **memex**: deleted the `gcal` + `gmail` ingest recipes, their CLI
    commands (`memex gcal poll` / `memex gmail poll`), the `gmail.poll`/
    `gcal.poll` job handlers and source registrations in `serve.ts`.
  - **telegram-bridge**: dropped the `/today`, `/tomorrow`, `/week`,
    `/weather` commands and the `run_helper` shell-out path; the bot now
    answers only `/search`, `/ask`, `/health`, `/help`, and plain text
    via MCP + Bedrock RAG.
  - **helpers**: deleted `deploy/helpers/gcal` and `deploy/helpers/ha`
    (only the `memex` MCP client remains).
  - **host**: deleted the 6 gcal/gmail OAuth + poll scripts and the
    `memex-gcal-poll` / `memex-gmail-poll` systemd units (only
    `memex-rotate-bearer` remains).
  - **secrets**: `fetch-secrets.sh` no longer fetches
    `home-assistant-token` or `google-calendar`.
  - **docs**: README / ARCHITECTURE / AGENTS / llms.txt / bridge +
    secrets READMEs / CLAUDE-CODE updated to the brain-only surface;
    `GMAIL-GCAL-SETUP.md` deleted; `PRIVACY.md` rewritten (no Google
    OAuth — the stack reads only the operator's own vault + code).

  Terraform secret/IAM teardown and live AWS secret deletion follow
  separately (plan-gated).

## [memex-v1.2.5] — 2026-05-31

### Changed
- **telegram-bridge hot-reloads the memex bearer.** The bridge used to
  read `/run/secrets/memex-public-bearer.txt` once at startup, so the
  daily rotation left a brief window (between memex's restart and the
  bridge's) where in-flight calls 401'd. The serve loop now re-reads the
  bearer every 60s and swaps it in when it changes — non-fatal on a
  transient empty/missing file mid-rotation (keeps the current value and
  retries). No restart required to pick up a rotated bearer.

### Fixed
- **`fetch-secrets.sh` writes string secrets atomically** (temp file +
  `mv` rename) instead of an in-place `>` truncate-then-write. Closes the
  partial-write window the bearer hot-reload would otherwise expose: a
  reader now always sees a complete old-or-new file, never a truncated
  one mid-rotation.

## [memex-v1.2.4] — 2026-05-31

### Removed
- **Legacy REST routes deleted (MCP cleanup, Phase A.7).** The daemon's
  HTTP surface is now exactly two routes: `GET /health` + `POST /mcp`.
  The phase A.1–A.4 routes (`/index`, `/search`, `/backlinks`,
  `/friction`, `/pages/*`, `/graph/*`, `/entities/*`, `/timeline/*`,
  `/jobs/*`) and their eight handler modules are gone — every behaviour
  is reachable via `tools/call` on `/mcp`. The `memex` shell helper now
  talks to `/mcp` (sending `MEMEX_INTERNAL_TOKEN` for the `index` write
  tool); the telegram-bridge already used `/mcp`. Docs (`API.md`,
  `ARCHITECTURE.md`, `README.md`) updated to the two-route contract.

## [memex-v1.2.3] — 2026-05-31

### Security
- **`MEMEX_INTERNAL_TOKEN` now gates MCP write tools too.** The HTTP
  `/index` route already required the shared internal token, but the MCP
  JSON-RPC surface (`POST /mcp`) did not — a compromised sibling on the
  docker bridge could call `tools/call name=index` (or any write tool)
  with no token and poison the RAG corpus. Write tools
  (`FORBIDDEN_MCP_TOOLS_FROM_PUBLIC`) now require the token on the
  internal path; read tools (the bridge's `search`) and the public
  ingress are unaffected. No-op until the operator configures the token
  (legacy fallthrough, matching the HTTP gate). **Takes effect on the
  next EC2 deploy.**

## [memex-v1.2.2] — 2026-05-31

### Security
- **Pin `hashicorp/setup-terraform` to a commit SHA** (`dfe3c3f`, v4)
  instead of the moving `@v4` tag. If hashicorp's org were compromised,
  a re-tagged `v4` would otherwise flow into CI silently. First-party
  actions (`actions/checkout`, `actions/setup-python`, `oven-sh/setup-bun`)
  remain on major tags — lower risk, owner-canonical publishers.

## [memex-v1.2.1] — 2026-05-31

### Tests
- **MCP-ingress redaction regression test** locks the memex-v1.2.0 vault-exfil
  fix. `tests/mcp_redaction.test.ts` calls `dispatchTool` directly and
  asserts that public ingress (`isPublic: true`) strips `markdown_body`
  / `body_snapshot` from `page_get` / `page_list` / `page_versions` /
  `entity_recall` while internal callers keep them, and that
  `MEMEX_PUBLIC_READ_BODIES=1` re-enables bodies. Uses a shared,
  seeded-once PGLite fixture (read-only assertions) so it stays fast.
- **MCP `search` redaction wiring test** completes the coverage.
  `tests/mcp_search_redaction.test.ts` stubs `hybridSearch` (no Bedrock,
  no pgvector) and asserts public ingress strips `content` and any
  non-allowlisted field from search hits while internal keeps them, plus
  the `MEMEX_PUBLIC_READ_BODIES=1` opt-in. All five public read tools are
  now regression-locked.

### CI
- **arm64 Bun job per-test timeout raised to 30s** (amd64 gate stays at
  the 5s default). The free arm64 canary runner is 3-4x slower; PGLite
  cold-init intermittently pushed individual tests past the default,
  producing false failures. The timeout is now arch-specific via the
  matrix.

## [memex-v1.2.0] — 2026-05-30

### Security
- **Public MCP ingress no longer leaks note bodies (vault-exfil fix).**
  The REST routes redacted note bodies for public callers, but the
  documented public ingress (`brain.<domain>/mcp`) goes through the MCP
  JSON-RPC layer, where `dispatchTool` ignored the request's public flag
  — so a holder of the public bearer could read entire note contents via
  `search` / `page_get` / `page_list` / `page_versions` / `entity_recall`.
  Redaction now applies on BOTH ingress paths through a shared
  `core/public_redaction.ts` allowlist (bypassed only with
  `MEMEX_PUBLIC_READ_BODIES=1`); internal callers are unaffected.

### Changed
- **Chat path simplified — `telegram-bridge` owns it end-to-end.**
  The legacy chat-agent container is removed from the stack.
  `telegram-bridge` calls memex over MCP JSON-RPC for retrieval and
  Bedrock Claude Haiku 4.5 (`eu.anthropic.claude-haiku-4-5-20251001-v1:0`)
  for synthesis. The bot still exposes the same eight slash commands
  (`/today`, `/tomorrow`, `/week`, `/weather`, `/search`, `/ask`,
  `/health`, `/help`); plain text is treated as `/ask`. Bearer auth
  for the bridge's MCP calls lives at
  `/run/secrets/memex-public-bearer.txt` (mode `0444`); the daily
  rotation timer restarts the bridge so it re-reads the new token.

### Removed
- **Legacy chat-agent container removed entirely.** The container, its
  build context, web-UI config, plugin manifest, gateway-token secret,
  and the 13 markdown skills under `deploy/skills/` are gone. The helper
  CLIs (`gcal`, `ha`, `memex`) moved into `deploy/helpers/` and ship
  into the bridge container instead. The chat-agent's post-onboard
  config script is deleted.
- **Morning-briefing script + systemd units removed entirely** (the
  former `archive/morning-briefing/` directory is deleted). They
  depended on the now-removed chat-agent container and stopped working
  at the cutover. The capability remains a future TODO (host-side
  composer → Bedrock Haiku → Telegram Bot API); nothing ships today.
- **Final chat-agent scrub.** The last narrative references to the
  removed chat agent are gone from source, tests, docs, and audit
  patterns. Guard tests were rewritten to assert the expected memex
  topology positively (e.g. the exact compose service set) instead of
  naming the removed component; legacy secret-prefix and
  terraform-address scrub patterns were dropped. One opaque value
  remains by design — the live RDS source-id key in
  `recipes/obsidian.ts`, deferred to the memory-store migration.

### Changed (docs)
- Refreshed `README.md`, `AGENTS.md`, `CONTRIBUTING.md`, `CLAUDE.md`,
  `ARCHITECTURE.md`, `TODO.md`, `llms.txt`, `deploy/secrets/README.md`,
  and `deploy/memex/docs/OPERATIONS.md` to match the current
  three-container stack. `CLAUDE.md`'s model-selection note now points
  at the bridge's `MEMEX_BRIDGE_LLM_MODEL` (the deleted post-onboard
  script is gone). `AGENTS.md` and `CONTRIBUTING.md` now require running
  the matching review skill/agent and the test→push→deploy→verify ship
  workflow for every change.

### Added
- **Phase A.5 — hot_memory + subagent durable ledger (schema only).**
  Lays the persistence rails for two future engines without exposing
  any MCP surface today: the dream-cycle consolidate phase that
  promotes short-term observations into `entity_facts`, and the
  sub-agent runner that crash-recovers an in-flight LLM tool loop
  from durable storage.

  Schema (migration 020_hot_memory.sql):
  * `hot_memory` -- short-term fact buffer with supersession.
    Columns: `entity_slug` (soft ref, no FK so a fact can land
    before the page does), `fact`, `effective_confidence REAL`
    bounded by `CHECK [0, 1]`, `session_id`, `source_slug`,
    `source_chunk_id`, `written_by`, `superseded_by BIGINT` (self
    ref, ON DELETE SET NULL), `written_at`.
  * Indexes: `(entity_slug, written_at DESC)` for the entity
    timeline read; partial `(session_id) WHERE session_id IS NOT
    NULL` for the per-session sweep; partial
    `(entity_slug, effective_confidence DESC) WHERE superseded_by
    IS NULL` -- the hot working set the consolidate phase reads.

  Schema (migration 021_subagent_ledger.sql):
  * `subagent_messages (id, job_id FK CASCADE, turn_num, role,
    content jsonb, written_at)` with `UNIQUE(job_id, turn_num)`
    so a worker retry replays the same INSERT idempotently and
    the first one wins. `role` constrained to `user | assistant
    | tool_result | system`.
  * `subagent_tool_executions (id, job_id FK CASCADE, turn_num,
    tool_name, input jsonb, output jsonb, status, error,
    started_at, finished_at)` with `status` constrained to
    `pending | succeeded | failed | skipped`. Supervisor inserts
    a `pending` row BEFORE invoking the tool; on crash, the
    resume sweep finds it via the partial index
    `(started_at) WHERE status = 'pending'` and decides retry vs
    skip.

  Core modules (no MCP surface in A.5):
  * `core/hot_memory.ts` -- `recordHotFact` (per-field length
    bounds on `fact` (4000), `session_id` / `source_chunk_id` /
    `written_by` (256) so the schema cannot accept multi-MB
    free-text rows), `supersedeHotFact` (rejects self-supersede;
    returns `{updated, superseded_by}` so the losing caller of a
    concurrent supersede sees the actual winner's id and can
    reconcile instead of retrying blindly), `listHotFacts`
    (default `unsuperseded_only: true`; supports `session_id`
    filter and `limit` 1-1000).
  * `core/subagent_ledger.ts` -- `appendMessage` (ON CONFLICT DO
    NOTHING on `(job_id, turn_num)` for replay-safe writes,
    falling back to a SELECT to return the pre-existing id; now
    THROWS if the SELECT also misses so callers never see a
    bogus `id: -1`; `content` capped at ~1 MB pre-`JSON.stringify`),
    `listMessages` (default LIMIT 1000, max 1000 -- prevents a
    50k-turn job from returning the whole ledger),
    `beginToolExecution` (writes the `pending` row; `tool_name`
    capped at 256 chars; `input` capped at ~1 MB),
    `finishToolExecution` (UPDATE guarded by `WHERE status =
    'pending'` so a duplicate finish never rewrites a terminal
    row; returns `{updated, current_status}` so the loser of a
    concurrent succeeded/failed race can see which terminal
    status actually stuck; `output` capped at ~1 MB; `error`
    truncated to ~1 MB), `listToolExecutions` (default LIMIT
    1000, max 1000).

  Security note (TODO.md, to be enforced by the A.6 MCP layer):
  `hot_memory.fact`, `subagent_messages.content`, and
  `subagent_tool_executions.input/output/error` carry free-text
  PII / OAuth-bearing tool inputs / model output. Future MCP
  read tools MUST go in the WRITE-tools allowlist
  (`FORBIDDEN_MCP_TOOLS_FROM_PUBLIC`) so the public-bearer never
  reaches them. Soft-ref `entity_slug` reads must return `404`
  uniformly on miss to prevent entity-existence enumeration.
  Crash-recovery sweeps for pending tool rows must bind to a
  `supervisor_run_id`/`worker_id` and refuse cross-worker
  retries -- otherwise an internal-token holder who writes a
  pending row turns the next sweep into a stored-command
  injection into the agent loop.

  Tests:
  * `tests/hot_memory.test.ts` -- 12 cases (insert + validation
    of slug grammar, fact non-empty, confidence range, source_slug
    grammar; supersede semantics including self-supersede rejection,
    idempotency, and a third-party race in which the losing caller
    reads back the winner's id via `superseded_by`; listHotFacts
    unsuperseded_only default, session_id filter, confidence DESC
    ordering).
  * `tests/subagent_ledger.test.ts` -- 9 cases (validation of
    job_id / turn_num / role; idempotent append on
    `(job_id, turn_num)`; ordering; `pending -> succeeded`
    lifecycle exposing `current_status`; refusal to finish a
    non-pending row with the surviving `current_status` reported
    back; rejection of `pending` as a finish status; CASCADE
    delete on `jobs` row removal for both ledger tables).

  Why schema-only: the consolidate behaviour for `hot_memory`
  and the supervisor runner that fills `subagent_*` both belong
  in later phases that will also ship their MCP surfaces. The
  schema lands now so the migration log moves forward in a
  single commit instead of fragmenting across later phases.

- **Phase A.4 — jobs DAG (fan-out + fan-in + idempotent submit) +
  jobs_* MCP surface.** Lays down the durable async-work substrate
  for future recipe pipelines and dream-cycle phases.

  Schema (migration 019_jobs_dag.sql):
  * `jobs` extended with `parent_job_id` (FK to jobs.id ON DELETE
    SET NULL), `depth INTEGER DEFAULT 0` (capped at 32 to prevent
    runaway recursion), `idempotency_key TEXT` (partial UNIQUE on
    `(kind, idempotency_key) WHERE NOT NULL`).
  * `job_children (parent_id, child_id, created_at)` -- denormalised
    edge table for fast "what children did I spawn?" lookups.
  * `child_done_inbox (parent_id, child_id, child_status,
    result_excerpt, completed_at, notified_at)` -- outbox-style
    write-once ledger. The parent's handler drains the inbox to
    detect fan-in completion. Partial index on
    `(parent_id, completed_at) WHERE notified_at IS NULL` for cheap
    unread-row lookups.

  Core module `core/jobs/dag.ts`:
  * `submitJob` -- idempotent on `(kind, idempotency_key)`. Parent
    -> child fan-out persists the edge in `job_children` and inherits
    depth+1. Refuses fan-out from a terminal parent (succeeded /
    failed / cancelled). Depth cap 32 with explicit error message.
  * `writeChildDoneInbox` -- write-once semantics: ON CONFLICT DO
    NOTHING so a worker retrying after a crash never overwrites the
    first observation of a terminal state. Excerpt truncation is
    UTF-8 byte-bounded (walks back from byte 8192 to the previous
    UTF-8 lead byte) so multi-byte glyphs at the boundary drop
    cleanly instead of corrupting into U+FFFD.
  * `drainDoneInbox` -- atomic read+mark-read with optional
    `mark_read: false` peek for tests.
  * `cancelJob` -- cascade BFS over pending descendants. Uses a
    visited Set so cyclic `job_children` rows (an idempotency-key
    replay can re-attach an existing job to a new parent) terminate
    instead of infinite-looping. Hard-capped at 10_000 descendants
    so a pathological tree fails fast rather than ballooning the
    `ANY($1::text[])` parameter.
  * `listJobs`, `getJob` -- read surface. `getJob` returns the row
    plus its children and unread inbox count.

  HTTP surface (`http/jobs_route.ts` + server.ts):
  * `POST /jobs/submit` -- internal-only (MEMEX_INTERNAL_TOKEN).
  * `POST /jobs/cancel` -- internal-only. Reason capped at 512
    chars.
  * `POST /jobs/list`, `/jobs/get`, `/jobs/logs` -- public+bearer.
    Public-ingress responses STRIP `payload`, `result`, and
    `last_error` (replaced with boolean `has_error` / `has_result`
    markers). These fields routinely carry sensitive context
    (URLs, OAuth excerpts, file paths from handler exceptions,
    Bedrock model IDs) -- internal callers still see them in full.
  * `/jobs/list` returns 400 on a malformed body so a bad caller
    cannot silently enumerate everything with an empty filter.

  MCP -- 5 new tools, total 20 -> 25:
  * `jobs_submit`, `jobs_cancel` (WRITE; added to
    FORBIDDEN_MCP_TOOLS_FROM_PUBLIC).
  * `jobs_list`, `jobs_get`, `jobs_logs` (READ).

  Test coverage:
  * `tests/jobs_dag.test.ts` (~37 assertions): idempotency on
    `(kind, key)`, fan-out depth inheritance + cap, terminal-parent
    refusal, inbox round-trip + peek + write-once semantics, UTF-8
    boundary truncation (4-byte emoji corpus crossing the 8192
    boundary), cascade cancel + cycle termination + 10k cap.
  * `tests/mcp.test.ts` updated for the 25-tool tools/list.
  * `tests/public_guard.test.ts` extended for the new forbidden /
    allowed sets.

  Self-review acted on across two parallel reviewers (code-reviewer +
  security-engineer): cycle BFS termination, UTF-8 split, write-once
  inbox, payload/result/last_error redaction on public reads, list
  400 on malformed body, reason length cap, depth-32 documentation,
  result type widened to `unknown` (handlers may legitimately return
  strings/arrays/numbers). Two MEDIUM findings deferred to TODO.md:
  CASCADE asymmetry on `parent_job_id` vs `job_children` /
  `child_done_inbox`; inbox-during-cancel race (needs SERIALIZABLE
  isolation or `FOR UPDATE` on frontier read).

  Suite: 228 pytest + 549 bun (+26 from Phase A.3) passing, audit +
  scrub clean.

- **Phase A.3 — timeline events + entity facts + entity MCP surface.**
  Two new append-only ledgers + five new MCP tools that together let
  the agent answer "what do I know about X?" from a single call.

  Schema (migrations 017 + 018):
  * `timeline_events` — (id, slug FK→pages CASCADE, occurred_at,
    event, source_chunk_id, written_at). Two indices (slug+time,
    occurred_at) plus a partial UNIQUE index on
    (slug, occurred_at, source_chunk_id) WHERE source_chunk_id IS
    NOT NULL — chunk-sourced events idempotent, manual events
    skip dedup deliberately.
  * `entity_facts` — (id, entity_slug soft-ref, fact, confidence
    REAL CHECK 0..1, source_slug, source_chunk_id, written_by,
    written_at). Indices on (entity_slug, written_at desc),
    (entity_slug, confidence desc), and (source_slug)
    WHERE source_slug IS NOT NULL. Partial UNIQUE on
    (entity_slug, fact, source_chunk_id) — same dedup semantics as
    timeline_events. Entity_slug is a SOFT reference (no FK) so a
    fact can be recorded about an entity before its page exists —
    a future dream-cycle "consolidate" phase will auto-stub pages
    once an entity hits N facts.

  Core modules:
  * `core/timeline.ts` — `addTimelineEvent` (idempotent with chunk_id,
    manual entries always insert), `getEntityTimeline` with
    since/until/limit window filters, ISO-string and Date input
    normalisation.
  * `core/facts.ts` — `addFact`, `listFacts` (confidence-desc default,
    recency-order opt-in, source_slug filter), and the headline
    aggregator `entityRecall(slug, opts)` that returns the page
    row + top-confidence facts + most-recent timeline events in
    parallel. Optional `redact_body` strips `markdown_body` from the
    returned page (forced on by the public HTTP path).

  HTTP routes (`http/entities_route.ts` + server.ts wiring):
  * `POST /entities/facts/add` — internal-only (MEMEX_INTERNAL_TOKEN).
  * `POST /timeline/add` — internal-only.
  * `POST /entities/facts` — public+bearer (READ).
  * `POST /entities/timeline` — public+bearer (READ).
  * `POST /entities/recall` — public+bearer (READ; redacts body on
    public ingress unless MEMEX_PUBLIC_READ_BODIES=1).

  MCP surface — 5 new tools, total 15 -> 20:
  * `add_fact`, `add_timeline_event` (WRITE — added to
    FORBIDDEN_MCP_TOOLS_FROM_PUBLIC).
  * `entity_facts`, `entity_timeline`, `entity_recall` (READ).

  Test coverage:
  * `tests/timeline.test.ts` (~25 assertions): FK on slug,
    ISO/Date normalisation, dedup with vs without chunk_id,
    since/until/limit windowing, CASCADE on page delete.
  * `tests/entity_facts.test.ts` (~30 assertions): soft-stub entity
    facts (no page required), confidence range, source_slug filter,
    confidence-vs-recency ordering, dedup semantics, entityRecall
    page=null path, combined page+facts+timeline result, limits,
    body redaction toggle.
  * `tests/mcp.test.ts` updated for the 20-tool tools/list contents.
  * `tests/public_guard.test.ts` extended for the new
    forbidden/allowed sets.

  Suite: 228 pytest + 523 bun (+29 from Phase A.2) passing, audit +
  scrub clean.

- **Phase A.2 — typed page-to-page links + graph MCP surface.** New
  migration `016_links_typed.sql` adds a `links` table keyed on
  `(source_slug, target_slug, type)` with confidence + optional
  source_chunk_id + write timestamp. Source has FK CASCADE on
  `pages.slug`; target is a soft reference (slug text, page may not
  yet exist). CHECK constraint pins `inferred_confidence` to `[0,1]`.
  Three indices: source+type, target+type, type.
- **`deploy/memex/src/core/links.ts`** — typed graph CRUD: `addLink`
  (idempotent on the unique tuple — re-asserting just updates
  confidence + chunk_id), `removeLink`, `graphNeighbors`
  (outbound/inbound/both with optional type filter),
  `graphQuery` (typed-relationship lookup; requires at least one of
  `source_slug` / `target_slug` so the table can't be drained in
  one call). `slugifyTarget` normalises loose names ("Alice Smith")
  into strict slugs ("alice-smith") with `/` namespace preservation
  and Unicode→ASCII collapse. `KNOWN_LINK_TYPES` catalogue: wikilink,
  mentions, works_at, attended, founded, advises, invested_in,
  knows, met, located_at, related_to, supersedes, contradicts.
  Application-layer enforced — extensible via `allowAdHocType`.
- **Deterministic `[[wikilink]]` extractor.** `extractWikilinks(body)`
  returns the distinct surface forms (`[[Alice|alias]]` → "Alice").
  `syncWikilinksForPage(slug, body)` replaces the wikilink-typed
  outbound edge set for `slug` in a single transaction — never
  touches other types and never touches edges from other sources.
  Zero LLM calls.
- **Auto-sync on page writes.** Both the HTTP `POST /pages/put` and
  `POST /pages/append` routes (and their MCP counterparts) now call
  `syncWikilinksForPage` after a successful changed write. Self-
  healing: if the sync throws after the page row is committed, the
  page write stands and a retry (or a future dream-cycle reconcile
  pass) rebuilds the edges — both writes are idempotent.
- **HTTP graph surface** (`deploy/memex/src/http/graph_route.ts`):
  `POST /graph/link` and `POST /graph/unlink` (internal-only,
  `MEMEX_INTERNAL_TOKEN`-gated), `POST /graph/neighbors` and
  `POST /graph/query` (open under the public-bearer).
- **MCP graph tools.** Four new tools: `link`, `unlink` (WRITE,
  added to `FORBIDDEN_MCP_TOOLS_FROM_PUBLIC`), `graph_neighbors`,
  `graph_query`. Total registered tool count rises from 11 → 15.
- **Test coverage.** New bun suite `tests/links.test.ts` (50
  assertions covering slugify rules, add/remove idempotency,
  confidence range, direction-filtered neighbors, typed graphQuery,
  wikilink extractor edge cases — pipes, dedup, malformed brackets,
  empty body — and the post-write sync semantics: replaces stale
  wikilink edges without touching other-typed or other-source
  links). `tests/mcp.test.ts` updated for the 15-tool registered
  surface. `tests/public_guard.test.ts` extended for the new
  forbidden list (link, unlink blocked; graph_neighbors,
  graph_query allowed).

- **Phase A.1 — DB-canonical page store.** New migration
  `015_pages.sql` adds two tables: `pages` (slug PK, type, title,
  `compiled_truth` jsonb, `markdown_body`, content_hash,
  created_at, updated_at, deleted_at) and `page_versions`
  (append-only edit history keyed by `(slug, version_n)`). Both
  are indexed for type filters + updated-desc listing + jsonb
  GIN search on compiled_truth.
- **`deploy/memex/src/core/pages.ts`** — CRUD module behind every
  write: `putPage` (idempotent upsert with auto-versioning),
  `appendPage`, `getPage`, `listPages`, `pageVersions`,
  `deletePage` (soft delete with tombstone version row). Strict
  slug validation (kebab-case + optional `/` namespaces, 1..256
  chars). Catalogue of well-known page types
  (`KNOWN_PAGE_TYPES`) with an `allowAdHocType` escape hatch.
- **HTTP page surface.** `deploy/memex/src/http/pages_route.ts`
  + new server routes: `POST /pages/put`, `POST /pages/append`,
  `POST /pages/delete` (all internal-only behind
  `MEMEX_INTERNAL_TOKEN` like `/index`), `GET /pages/get`,
  `POST /pages/list`, `GET /pages/versions`. Public-ingress
  reads return an allowlisted shape (slug/type/title/
  compiled_truth/content_hash/timestamps) unless
  `MEMEX_PUBLIC_READ_BODIES=1` — matches the existing `/search`
  redaction policy.
- **MCP page tools.** Six new tools exposed via the JSON-RPC
  MCP transport: `page_put`, `page_append`, `page_delete`,
  `page_get`, `page_list`, `page_versions`. Writes added to
  `FORBIDDEN_MCP_TOOLS_FROM_PUBLIC` so a public bearer-holder
  can never mutate the store. Total registered tool count
  rises from 5 → 11.
- **Test coverage.** New bun suite `tests/pages.test.ts`
  (35 assertions covering slug grammar, idempotent put, version
  history, append semantics, soft delete with tombstone, list
  filters, type validation, transactional integrity).
  `tests/public_guard.test.ts` extended for the new
  forbidden-list (page writes blocked; page reads allowed).
  `tests/mcp.test.ts` updated for the new tools/list contents.

### Removed
- **`obsidian-sync` container deleted.** Source tree
  (`deploy/obsidian-sync/`), compose service block, terraform
  secret (`<secrets_prefix>/obsidian-sync`), docker test class,
  the `obsidian` helper CLI, and the `deploy/skills/obsidian.md`
  skill file all gone. memex storage is being redesigned to be
  database-canonical (Postgres rows as the source of truth, not
  filesystem files); the bidirectional-Obsidian-sync sidecar no
  longer fits that direction. The legacy filesystem-watch recipe
  (`deploy/memex/src/recipes/obsidian.ts`) is kept in source for
  now and disabled by default (`MEMEX_VAULT_PATHS=/memory`, no
  external vault mount) — it will be replaced or removed in the
  next iteration's schema migration.
- `${EFS_MOUNT}/vault:` bind mounts removed from the `memex` and
  chat-agent service definitions in `deploy/docker-compose.yml`.
  EFS now carries only container runtime state (workspace, cron,
  devices, recipe-state, telegram-bridge state).

### Changed
- ARCHITECTURE.md, README.md, AGENTS.md updated to reflect the
  four-container topology (`memex` + chat agent + `telegram-bridge`
  + `cloudflared`).

## [memex-v1.1.0] — 2026-05-17

### Added
- **`telegram-bridge` container — always-on two-way Telegram surface.**
  Long-polls the Bot API independently of the chat agent so the bot keeps
  replying even when the chat-agent is restarting or stuck on a
  paired-device approval. Routes slash-commands (`/today`, `/tomorrow`,
  `/week`, `/weather`, `/search`, `/health`, `/help`, `/ask`) to the
  existing helpers, and answers free text with a RAG pipeline
  (`memex /search` for retrieval, Bedrock Nova Lite for synthesis).
  Falls back to retrieval-only when Bedrock is unavailable so the bot
  never goes silent. Runs as non-root uid 10001 with read-only fs,
  tmpfs `/tmp` (noexec), `cap_drop: ALL`, and `no-new-privileges`.
  Allowlisted by numeric chat id via `MEMEX_BRIDGE_ALLOWED_CHAT_IDS`;
  unbounded refusal floods are prevented by an LRU-capped + global
  rate-limited `RefusalGate`. Persists `last_update_id` to
  `${EFS_MOUNT}/telegram-bridge/state.json` so restarts don't replay
  history (atomic write + fsync(file+dir) + per-PID tmp suffix).
- **Internal-route shared-token gate (`MEMEX_INTERNAL_TOKEN`).** Plugs
  the `Cf-Connecting-Ip`-only trust hole on POST `/index` and POST
  `/friction`: any peer on the docker bridge must now present the
  shared bearer or get `401`. Provisioned via terraform
  `random_password` + Secrets Manager; fetched into the memex
  container's `memex.env` via `fetch-secrets.sh`. Legacy single-node
  installs upgrade cleanly — when the token is absent the server
  logs a one-shot warning and stays open.
- **Public `/search` + `/backlinks` body redaction.** Public-ingress
  responses now return only an allowlisted shape (`title`,
  `sourcePath`, `score`, `documentId`, `chunkId`, `kind`, `rank`) —
  any future body-ish field added to `SearchHit` cannot accidentally
  leak. Bodies opt back in via `MEMEX_PUBLIC_READ_BODIES=1` for
  operators who want full hit content over Cloudflare. Generic
  `"search backend error"` / `"backlinks backend error"` on public
  500s so SQL paths and table names no longer leak via exception
  text. Internal callers still see full bodies + raw error text.
- **Bedrock RAG hardening in the bridge.** `_scrub_tags` now covers
  `<note>`, `<user_question>`, `<system>`, `<instruction>`,
  `<assistant>`, `<user>`, `<tool>`, `[INST]`/`[/INST]`, and `</s>`
  role markers — plus a unicode strip (NUL / ZWJ / BOM) before the
  regex so invisible-char bypasses fail too. `_defang_urls` wraps
  every `http(s)://...` token in backticks before sending to
  Telegram so the operator never accidentally taps a URL the model
  hallucinated from a poisoned Gmail/GCal note. Bedrock request
  body now passed via `--body fileb://<mkstemp>` instead of argv —
  prompts + retrieved notes no longer appear in `/proc/<pid>/cmdline`
  to any uid on the host. Per-call request + response tmpfiles via
  `tempfile.mkstemp()`, both unlinked in the same `finally` so a
  symlink-attack on a shared `/tmp` is impossible.
- **Standalone systemd morning-briefing path** (`memex-morning-briefing.timer`)
  that composes the daily briefing from helpers and posts via
  Telegram Bot API directly. Bypasses the chat-agent gateway pairing
  scope entirely so the 07:00 Europe/Berlin delivery is no longer
  blocked on chat-UI approvals.
- **multi-arch CI matrix.** `bun-tests` job now runs on both
  `ubuntu-latest` (amd64) and `ubuntu-24.04-arm` (arm64, production
  target). An arm64-only Bun runtime regression or a transitive
  native module without an arm64 wheel now fails CI before reaching
  the EC2 deploy.
- **Operator-private PII overlay** (`scripts/lib/pii-patterns.local.txt`
  — gitignored) lists concrete identifiers (email, chat id, account
  id, instance id, RDS endpoint, domain, GitHub handle) so any
  future regression of an operator identifier gets caught by
  `make audit` even if the generic patterns wouldn't have.
- **Upstream `pii-patterns.txt` extensions** — RDS / ElastiCache /
  Redshift hostname shape + GitHub `<owner>/<repo>` reference; both
  catch the shapes the operator-private overlay would otherwise be
  alone in catching.

### Changed
- **IAM Bedrock policy tightened** — adds an explicit Deny against
  direct `bedrock:InvokeModel` outside `var.bedrock_allowed_regions`
  (default `eu-west-1`, `eu-central-1`, `eu-north-1`, `us-east-1`).
  Profile-routed invocations (CalledVia=bedrock) keep working;
  direct invocations of `nova-pro` / `haiku-4-5` in non-allowlisted
  regions are blocked, capping the cost-burn radius of a
  compromised container.
- **memex container drops root.** Dockerfile now runs as the alpine
  `bun` user (uid 1000) with `chown -R bun:bun /app`; the EFS
  bind-mounts are already chowned 1000:1000 by `scripts/bootstrap.sh`.
  Combined with `cap_drop: ALL` + `no-new-privileges`, an RCE in
  the Bun process no longer lands as root with full read of the
  host AWS profile dir.
- **Chat-agent entrypoint accepts a Telegram-disable flag**
  (default in compose) and removes the `channels.telegram` block
  before booting. Prevents the 409 Conflict that occurs when two
  consumers race for the same bot's `getUpdates` long-poll — the
  `telegram-bridge` container now owns the bot exclusively by
  default.
- **`fetch-secrets.sh` permission model fixed for non-root
  containers.** `.secrets/` dir → `0711` (root reads+lists, others
  descend only); `telegram-bot-token.txt` → `0444` so uid 10001
  inside the bridge can read it; `fetch_text` helper takes an
  optional 3rd `mode` arg. `bootstrap.sh` now chmods
  `/home/ec2-user/.aws/config` to `0644` (no secret in that file)
  so the bridge can read the AWS profile pointing at IMDS.
- **`bootstrap.sh` seeds `${EFS_MOUNT}/telegram-bridge` dir** with
  ownership `10001:10001` so the bridge can write its state file
  on first boot without an out-of-band fix.
- **CI shellcheck job** now lints `deploy/telegram-bridge/entrypoint.sh`
  so a syntax regression in the bridge launcher fails CI rather
  than at boot.
- **`bridge _parse_allowed_chat_ids` rejects non-ASCII digits.**
  Python's `int()` accepts Arabic-Indic and full-width digits
  (`int("١٢٣") == 123`), which would silently allowlist a chat id
  the operator did not visually intend. Now requires `part.isascii()`
  before parsing. Negative ids (Telegram supergroups) still work.

### Fixed
- **RDS master password rotation** (May-17, 2026 incident). Rotated
  via `aws rds modify-db-instance --master-user-password
  --apply-immediately` after a brief leak during the May-16
  PGLite→RDS debug session. Documented gotcha: the secret stores a
  full postgres URL, so the rotation password must be URL-safe
  (exclude `?`, `#`, `&`, `:`, `=`, `+`, `%`) OR URL-encoded before
  being written back to `<secrets_prefix>/memex-postgres-url`. The
  TODO entry now spells out the safe `get-random-password
  --exclude-characters` invocation.
- **Connection-pool leak when Telegram returns 409 Conflict.** The
  bridge's `HTTPError` handler now drains the response body before
  raising, so an open-but-unread connection no longer accumulates
  on some urllib versions.

### Security
- Three parallel security reviews (security-engineer x2 +
  code-reviewer + devops-automator + ai-engineer + bug-hunter)
  acted on across two passes: **1 CRITICAL** (internal-auth gate),
  **5 HIGH** (memex non-root, IAM region-tightening, body
  redaction, RAG injection, RefusalGate DoS bound), **8 MEDIUM**
  (SSRF guard on `MEMEX_URL`, prompt-injection delimiter scrub,
  fsync on state file, signal handler ordering, max-hits clamp
  warning, `tmpfs /tmp:noexec`, public-vs-internal rate-limit
  split, scrubber unicode strip), and **4 LOW** fixed in-session
  before push.
- Live attack-surface verification: peer→`/index` request without
  the `MEMEX_INTERNAL_TOKEN` shared bearer returns `401` from the
  running memex container. The defensive change is provably active
  in production, not just in tests.

### Tests
- `+1` Bun test file (`internal_auth_and_redaction.test.ts`, 16
  assertions covering the new internal-auth gate + allowlist-based
  redaction including a regression guard for future SearchHit
  fields).
- `+45` pytest assertions across `test_telegram_bridge.py` (URL
  validator, tag-scrub invisible/NUL/role-marker bypasses, ASCII
  chat-id guard, Bedrock retry classifier, RefusalGate LRU + global
  rate limit, fsync-based State.save, `_handle_rag → _defang_urls`
  wiring regression).
- `+4` pytest assertions across `test_fetch_secrets_sh.py` +
  `test_bootstrap_sh.py` (per-file mode arg, 0711 dir mode, 0644
  AWS config mode, EFS bridge dir seeding).
- `+1` compose hardening parametrize entry for `telegram-bridge`.
- `+1` Dockerfile structural class for the bridge image.
- Full suite at memex-v1.1.0: **244 pytest + 434 bun green, audit + scrub
  clean, terraform fmt + validate clean.**

## [memex-v1.0.0] — 2026-05-11

### Added
- Initial public release as `memex`.
- `memex` knowledge brain (Bun + Postgres + pgvector + MCP server,
  with PGLite available as a dev-only fallback) — hybrid search,
  entity graph, and graph-only code chunkers for TS / Python.
- Chat-agent surface (Telegram + web UI via
  Cloudflare Tunnel).
- `obsidian-sync` sidecar for bidirectional Obsidian vault sync.
- `cloudflared` sidecar for public HTTPS ingress.
- Terraform stack (VPC, EFS, RDS Postgres, EC2, Cloudflare Tunnel,
  Secrets Manager, CloudTrail, CloudWatch logs).
- Interactive `make init` bootstrap that writes `.env`,
  `terraform/terraform.tfvars`, and `terraform/backend.hcl`.
- `make audit` PII gate — fails if any maintainer-private identifier
  leaks into a tracked file.
- Bash unit tests for `init.sh` and `audit.sh`.
- MIT License, SECURITY policy, contributor guide, GitHub Actions CI.

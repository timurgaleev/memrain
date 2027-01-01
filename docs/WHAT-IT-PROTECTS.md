# What Memrain protects, and what it does not

Memrain keeps what you and your agents save, finds it again and says where it came from. It works like
a database: it guards the door and the stored data, and does not judge what you store. This page says
what you can rely on, what you cannot, and what counts as a security problem. The details and the way
to report one are in [SECURITY.md](../SECURITY.md).

## Who is trusted with what

| Who | What they can do |
|---|---|
| **The owner of the machine** | Everything. So can anyone who can use the server's shell, its files, the database password or your AWS account. |
| **You in the admin panel** | Everything the panel offers, after a sign-in with your passkey. |
| **An agent with a key** | What its key allows: its sources, its write source and its tools. You can revoke one key without touching the others. |
| **The shared public bearer** | Reads shortened, redacted text, unless you turn on full bodies. It writes nothing until you set `MEMRAIN_PUBLIC_WRITE=1`. |
| **Someone with no key** | No memory. They can open a shared answer only with its link and its password, for 7 days at most. |
| **Text other people wrote** (mail, chats, files, web pages) | It is information, never an order. Memrain stores it as outside text and hands it to an agent with that label. |

## What counts as a security problem

- A page, a fact, or something made from it reaches someone who may not read it.
- Someone gets in without a key, or raises their own access.
- A key keeps working after you revoked it, or reads or writes outside its sources.
- A key, a connector token or a kept original can be read in clear in the database, a log or an answer.
- Saved text is lost or changed without a version you can go back to.
- A paid model call runs while its feature is off or past a spending limit, or the same finished work
  is paid for twice.
- Text is sent to a provider you did not set up.

## What is not one

- **What you store.** Memrain does not refuse your own notes, whatever is in them.
- **A page being open to every key that may read its source.** Put private material in a source of its
  own and leave that source out of the keys that should not see it.
- **The cost of features you turned on,** as long as it stays inside the limits you set.
- **An agent acting on text it read.** The label says that the text came from outside. The agent's own
  program decides what the agent may do.

## What Memrain does not promise

- **It does not find every password.** It recognises known shapes of keys and passwords and replaces
  them before they are stored. No set of patterns is complete: change a password that leaked.
- **Deleting is not erasing at once.** A deleted page can be restored for 30 days and is then removed
  with its versions (a document read from a file: 72 hours). `purge_deleted_pages` does it sooner. Backups, exports and the place the text came
  from keep their own copies.
- **Forgetting a fact leaves the text it came from.** The fact stops being recalled; the sentence stays
  in the page and its versions.
- **What was read cannot be called back.** Revoking a key stops the next read.
- **What an agent retrieves leaves your account.** It goes to that agent's model provider. Text to be
  embedded, and text for the Claude features you turn on, goes to Amazon Bedrock. With the default
  Cloudflare Tunnel, requests pass through Cloudflare.
- **Lite serves one person.** Keys can be limited to some sources, but there are no members and no
  separation between people.
- **Whoever holds the whole database holds its text.** Connector tokens and kept originals are sealed
  under a key that is not in the database. Pages are not: they rely on the encrypted storage of AWS and
  on who may open the database.
- **An export is not a full backup.** `memrain export` writes pages as files, without facts, versions or
  embeddings. Use database snapshots, and test a restore yourself.
- **There is no outside audit, certificate or guaranteed uptime.** The default install is one server.

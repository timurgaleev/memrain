# Convention: ask before you spend, send or schedule

Skills ship with every install and agents follow them word for word. Three
kinds of step need the user's yes first, every time, even when a skill lists
them as the next step.

## Ask first

- **Spending money.** Paid model calls (`think`, `extract_facts`, a model run
  you start yourself), research agents (`submit_agent`), queued jobs whose
  handler calls a model (`jobs_submit`, `chronicle_backfill`), and paid web or
  research APIs. Say what will run, on how much, and the expected cost when you
  can estimate it. A bigger run than the one agreed is a new ask.
- **Sending data outside the brain.** Mail, chat messages, posts, webhooks,
  sharing a file or a page, or putting brain content into a third-party
  service (a search or research API included). Say what leaves, to whom, and
  keep it to what the task needs: no private notes or details about a private
  person unless the user agrees to that specifically.
- **Scheduling recurring work.** A cron entry, a recurring job, a reminder
  that runs later without the user. Say when it runs, what it does, and what
  it may spend each time.

If the user declines, skip that step, finish what you can without it, and say
what was left out.

## A refusal ends the step

When a model or provider refuses a request:

1. Tell the user, naming the model or service, and quote its reason if it
   gave one.
2. Stop that step. Do not retry it silently, send it to another model, or
   reword the request to get around the refusal.
3. Keep anything already finished, and mark the refused part as not done
   rather than writing it up as complete.

## Remote connections

Over a remote connection to the brain, only the brain's MCP tools and the
client's own tools exist. When a step needs the brain machine itself (a shell
on the server, its files, its scheduler), stop and tell the user which step
needs it, instead of guessing at a workaround.

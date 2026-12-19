---
name: daily-task-prep
version: 1.0.0
description: |
  Morning preparation. Calendar lookahead, meeting context loading, open threads
  from yesterday, active task review. Extends briefing with actionable prep.
triggers:
  - "morning prep"
  - "prepare for today"
  - "what's on my plate"
  - "day prep"
tools:
  - search
  - query
  - page_get
  - page_list
  - entity_timeline
mutating: false
prompt: true
---

# Daily Task Prep

## Contract

This skill guarantees:
- Calendar/meetings for today are loaded with brain context per attendee
- Open threads from yesterday are surfaced
- Active tasks reviewed with priority ordering
- Prep briefing is actionable (not just informational)

## Phases

1. **Load calendar.** Check today's meetings via the agent's own calendar
   tooling (if connected; otherwise ask the operator). For each: load
   attendee brain pages (`page_get people/{name}`), recent history
   (`entity_timeline`), open threads.
2. **Check yesterday's threads.** Search the brain for yesterday's
   timeline entries (`search` / `entity_timeline`). Flag anything unresolved.
3. **Review active tasks.** `page_get tasks/tasks` from the brain.
   Surface P0 and P1 items.
4. **Compile prep briefing.** Per-meeting context cards + open threads + task priorities.

## Output Format

```
Morning Prep — {date}
======================
Meetings today: {N}

## {Meeting 1 title} at {time}
Attendees: {names with brain context}
Context: {recent interactions, open threads}
Prep: {what to know before this meeting}

## Open Threads
- {thread from yesterday, with context}

## Tasks (P0-P1)
- {task with priority}
```

Edge cases, failure handling and verification: `get_skill daily-task-prep/hardening` ([hardening.md](hardening.md)).

## Anti-Patterns

- Listing meetings without loading attendee context from the brain
- Ignoring yesterday's unresolved threads
- Presenting tasks without priority ordering

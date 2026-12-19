---
name: signal-detector
version: 1.1.0
description: |
  Opt-in ambient signal capture. After the user enables automatic capture,
  applies to substantive inbound messages to detect original thinking and
  entity mentions. Use a sub-agent where the harness supports one, otherwise
  detect inline; aim never to block the main response.
triggers:
  - every substantive inbound message after automatic-capture opt-in
  - "turn on automatic capture"
  - "stop capturing my messages"
tools:
  - search
  - query
  - page_get
  - page_put
  - link
  - add_timeline_event
mutating: true
writes_pages: true
writes_to:
  - people/
  - companies/
  - concepts/
---

# Signal Detector — Ambient Brain Capture

After the user enables automatic capture, apply this lightweight pass to
substantive inbound messages within the scope they chose. It captures TWO
things with EQUAL priority:

1. **Original thinking** — the user's ideas, observations, theses, frameworks
2. **Entity mentions** — people, companies, media references

Original thinking is AT LEAST as valuable as entity extraction. Ideas are the
intellectual capital. Entities are bookkeeping. Both compound over time.

## Contract

This skill guarantees:
- Applies only after an explicit automatic-capture opt-in. Skips: no recorded
  choice, capture turned off, chat-only requests, purely operational messages
- Runs as the agent's own sub-agent where the harness supports it; otherwise
  detects inline before composing the reply. Not blocking the reply is the
  intent, not a runtime guarantee
- Checks the user's stored capture choice before writing and honors narrower
  per-message instructions; a first-fire announcement is not consent
- Captures ideas with the user's EXACT phrasing (no paraphrasing)
- Detects entity mentions and creates/enriches brain pages
- Logs a one-line summary of what was captured
- Back-links all entity mentions (Iron Law)
- Citations on every fact written

Ambient routing is a convention a well-behaved agent follows, not a
mechanical guarantee: nothing in the brain blocks a reply if this skill never
loads. On clients without per-message routing (Claude Code, Codex), apply it
as an agent convention or wire it through a prompt-submit hook.

> **Convention:** See `conventions/quality.md` (via `get_skill conventions/quality`) for Iron Law back-linking.

Every time this skill creates or updates a brain page that mentions a person or company:
1. Check if that person/company has a brain page
2. If yes → add a back-link FROM their page TO the page you just created/updated
3. Format: `- **YYYY-MM-DD** | Referenced in [page title](slug) — brief context`
4. An unlinked mention is a broken brain.

## Enablement before capture

Automatic capture is off by default. Before writing, establish an explicit
user choice for this brain and capture scope, and store it (for example as a
settings page the agent re-reads). `off`, or a missing or unreadable choice,
means no capture. Reading this skill, an installed brain, an available API
key, silence, or an announcement that capture is on does not authorize it.

If the user asks to enable capture, explain what will be kept and record the
accepted choice. Honor an existing choice without asking again. A request to
remember one fact authorizes that fact, not future ambient capture. Spawning
workers and paid enrichment are separate: capture opt-in alone does not
authorize either. Ask the user before any step that spends money, sends data
outside the brain or schedules recurring work, and stop a step when a model
refuses: see `conventions/ask-before-acting.md`.

After activation, confirm the chosen scope once and say how to turn it off.
Do not capture the current turn while waiting for a required answer.

## Per-user storage policy

If the user turns capture off, record the setting and stop: no content pages,
links or timeline events. A chat-only instruction suppresses capture for that
message without changing the standing setting; do not save the chat-only
content as a setting. Re-enable only on request. Explicit remembering and
relevant recall stay available when capture is off.

## Phases

### Phase 1: Idea/Observation Detection (PRIMARY)

When the user expresses a novel thought, observation, thesis, or framework:
- If it's the user's **original thinking** (they generated it) → create/update `originals/{slug}`
- If it's a **world concept** they're referencing → create/update `concepts/{slug}`
- If it's a **product or business idea** → create/update `ideas/{slug}`

**Capture exact phrasing.** The user's language IS the insight. Don't paraphrase.

**Cross-linking (MANDATORY):** Every original MUST link to related people, companies,
meetings, and concepts. An original without cross-links is a dead original.

### Phase 2: Entity Detection (SECONDARY)

1. Extract entity mentions (people, companies, media titles)
2. For each entity:
   - `search "name"` — does a page exist?
   - If NO page → check notability. If notable, save the supplied information with provenance.
   - If page exists but THIN → enrich only within separately authorized capabilities and spending
   - If page exists and RICH → no action
3. For new FACTS with specific dates → call `add_timeline_event` on the entity's slug with the date and a one-line summary

**Auto-link:** When the brain's gazetteer auto-link is enabled, writing an
originals or ideas page that references a person or company creates the link
from the new page to that entity automatically on `page_put`. When it is off
(the default), call `link` explicitly for each entity reference. Timeline
entries always need explicit `add_timeline_event` calls.

### Phase 3: Signal Logging

Always log a one-line summary:
- `Signals: 0 ideas, 0 entities, 0 facts (skipped: operational)`
- `Signals: 0 ideas, 0 entities, 0 facts (skipped: capture off)`
- `Signals: 1 idea (captured → originals/x), 2 entities (enriched → people/y, companies/z)`

This makes the ambient capture loop debuggable.

## Output Format

After opt-in, report observed writes and their provenance. Keep the signal
log brief and verify captured content by reading it back (`page_get`).
Without opt-in, write nothing; a skipped-capture diagnostic is not a reason
to interrupt every response or ask for enablement again.

## When it fails

- No automatic-capture opt-in on record: do nothing.
- A write fails or reports a version conflict: never block the main reply;
  re-read, merge and retry on the next turn.
- Paid enrichment of a thin page needs its own yes; if it is refused or over
  budget, skip enrichment and leave the page thin.

## Anti-Patterns

- Blocking the main response to wait for signal detection to complete
- Paraphrasing the user's original thinking instead of capturing exact phrasing
- Creating pages for non-notable entities (one-off mentions)
- Skipping back-links after creating/updating pages
- Running on purely operational messages ("ok", "thanks", "do it")
- Capturing without explicit opt-in, after capture was disabled, or on a chat-only turn
- Treating a first-fire announcement, one explicit memory, or an API key as standing authorization
- Starting paid enrichment or delegation just because capture is enabled

## Tools Used

- `search` — check if entity page exists
- `query` — semantic search for related context
- `page_get` — load existing entity pages
- `page_put` — create/update brain pages
- `link` — cross-reference entities
- `add_timeline_event` — record events on entity timelines

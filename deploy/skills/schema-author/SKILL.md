---
name: schema-author
description: Add, rename or remove the kinds a page can have, and give existing pages the right one. Use when the user wants a kind of their own (researcher, contract, deposition), when pages carry a word that is no kind, or when a folder of notes has grown into something of its own.
tools:
  - page_kinds
  - page_kind_explain
  - page_kinds_change
  - request_tools
  - page_list
  - page_get
  - find_experts
  - search
triggers:
  - "add a page type"
  - "add a type to my taxonomy"
  - "my brain has untyped pages"
  - "types aren't matching my notes"
  - "propose new types from my corpus"
  - "backfill page types"
  - "evolve my taxonomy"
  - "extend the type conventions"
  - "create a custom type for"
  - "researcher type"
  - "make X an expert type"
  - "add a kind of page"
  - "taxonomy author"
brain_first: exempt
writes_pages: []
---

# schema-author: the kinds of pages

Every page has one kind, its `type`: person, meeting, note and so on. Some
kinds come with Memrain. The brain owner adds the others, and the brain keeps
the list. This skill changes that list. The owner can do the same in the admin
panel under Features, Kinds of pages.

The tools are in the `ontology` pack. If they are not offered, call
`request_tools` with `{"pack": "ontology"}`.

> **Convention:** see `conventions/brain-first.md` (via `get_skill conventions/brain-first`) for the lookup chain.

> **Convention:** see `conventions/schema-evolution.md` (via `get_skill conventions/schema-evolution`) for when a kind is worth adding, and when another word or a folder is enough.

## Not this skill

- Where one page goes: `skills/brain-taxonomist`.
- Who knows about a topic: `find_experts`.
- What is true of one person or company: `ontology_get`. It holds traits, not kinds.

## Workflow

### 1. Read the list

```
page_kinds
```

It returns the kinds with their page counts, `not_a_kind` (words on pages that
are no kind, often misspelled) and, for the owner, `could_be_kinds` (folders of
five or more plain notes). Before adding anything, check that no kind already
means the same: `page_kind_explain {"kind": "contract"}` takes any of its words.

### 2. Choose the smallest change

- The word is another name for a kind that exists: add it to `aliases`.
- The pages lie in a folder of their own: add a kind with that folder.
- Fewer than 20 pages and no more expected: leave them as notes.

`nature` decides what follows. `person` and `company` can answer "who knows
about this", and pages that mention them are linked to them. `thing` is linked
too (a project, a product). `page` is for texts, and is the default.

### 3. Show what would change

```
page_kinds_change {"changes": [{"op": "add", "one": "Contract", "many": "Contracts", "folders": ["contracts"], "move_pages": true}]}
```

`move_pages` gives the kind to the plain notes that are in its folders now.
`move_words` gives it to the pages saved with one of its `aliases`. Each has its
own count in the answer.

Without `plan_hash` nothing is written. The answer names each change, how many
pages would move and some of them. Show it to the user and wait for their yes.

### 4. Do it

Send the same `changes` with the `plan_hash` from the answer. All of it is done
or nothing. If pages changed in between, it is refused: go back to step 3.

One call moves at most 2000 pages. If the preview says more, repeat steps 3
and 4 until none is left.

### 5. Check

Call `page_kinds` again and compare the counts. Then read one page that moved
with `page_get`.

## Contract

- Only the brain owner changes kinds. Anyone else gets `permission_denied`: tell
  them to ask the owner.
- The text, the date and the history of a page stay as they are. Nothing is paid
  for, and no page is prepared for search again.
- Only plain notes in the kind's folders and pages with one of its other words
  move. A person's page in `contracts/` stays a person.
- Kinds that come with Memrain can only get another name. `diary` and `journal`
  cannot be changed, and no kind can take their words or folders.
- Removing a kind deletes no page: its pages keep the word.
- After a note becomes an added kind, AI no longer looks for new facts in it.
  Facts already saved stay. Say so before the user agrees.

## Anti-Patterns

- **Don't record a kind with `ontology_propose`.** It stores a trait of a person
  or company; no page list, search or folder rule reads kinds from there.
- **Don't send `plan_hash` without the user's yes.** The preview is for them.
- **Don't add a kind for a folder imported once for triage.**
- **Don't use `allowAdHocType` for a word you will use again.** Add the kind.

## Output Format

One line per change: the kind, its folders, and how many pages moved. Then what
is left: words that are still no kind, with their page counts.

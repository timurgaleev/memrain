---
name: skill-creator
version: 1.0.0
description: |
  Create or improve a skill: draft, check (lint, secrets, steering, shadowing,
  private names), enable; improve with a new version, diff and rollback. Kept
  in the brain with skills_manage, or as a file in the repository's pack.
triggers:
  - "create a skill"
  - "new skill"
  - "improve this skill"
tools:
  - search
  - page_list
  - list_skills
  - get_skill
  - skills_manage
mutating: true
---

# Skill Creator

## Contract

This skill guarantees:
- New skill follows conformance standard (frontmatter + required sections)
- MECE check: no overlap with existing skills' triggers
- Frontmatter `triggers:` route the intended phrases
- New skill shows up in `list_skills`
- Skill passes the conformance checks (`memrain skillify check <name>` and `memrain skillpack lint`)
- A skill kept in the brain goes live only when the owner runs
  `memrain skills enable` on the brain host after check passed on that exact
  version; an improvement is a new version, never an edit in place, so rollback
  always has the old one

## Phases

1. **Identify the gap.** What capability is missing? What user intent has no skill?
2. **MECE check.** Enumerate the installed skills with `list_skills` and read their frontmatter `triggers:` via `get_skill`. Does any existing skill already cover this? If so, extend it instead of creating a new one.
3. **Create SKILL.md.** Use this template:

```yaml
---
name: {skill-name}
version: 1.0.0
description: |
  {One paragraph describing what the skill does and when to use it.}
triggers:
  - "{trigger phrase 1}"
  - "{trigger phrase 2}"
tools:
  - {tool1}
  - {tool2}
mutating: {true|false}
---

# {Skill Title}

## Contract
{What this skill guarantees — 3-5 bullet points}

## Phases
{Numbered workflow steps}

## Output Format
{What good output looks like}

## Anti-Patterns
{What NOT to do — 3-5 items}

## Tools Used
{MCP tools used, with descriptions}
```

4. **Write the routing.** The frontmatter `triggers:` array IS the routing —
   phrase each entry the way a user would actually say it. There is no
   separate routing file to update.
5. **Keep it in the brain (no repository at hand).** Draft it:
   `skills_manage {"action": "draft", "name": "{skill-name}", "body": "<SKILL.md>"}`,
   then `skills_manage {"action": "check", "name": "{skill-name}"}`. Fix every
   error the report lists (an unknown tool, a name or trigger a shipped skill
   already owns, a value that looks like a secret, a line that tells the agent
   to ignore its user) and draft again. Show the user the report, including
   any private names it found. Only the owner puts it live, on the brain host:
   `memrain skills enable {skill-name} --skill-version <n>`, the version they read with `memrain skills show` (an agent cannot).
6. **Confirm discovery.** `list_skills` should return the new slug, and
   `get_skill {name}` should return the text you wrote (a brain skill is
   labelled `origin: brain`).
7. **Improve a skill.** Draft a new version, check it, show the user
   `skills_manage {"action": "diff", "name": "{skill-name}"}`, and the owner enables it. If
   it got worse, `skills_manage {"action": "rollback", "name": "{skill-name}"}`
   puts the previous checked version back; `retire` stops serving it only
   when the user agrees.
8. **Verify (repository pack).** Run `memrain skillify check <name>` and `memrain skillpack lint` to confirm the new skill passes conformance.

## Output Format

New `skills/{name}/SKILL.md` file, discoverable via `list_skills` with
triggers that route.

## Anti-Patterns

- Creating a skill that overlaps with an existing one (violates MECE)
- Skipping the MECE check against existing skills
- Creating a skill without triggers in frontmatter
- Shipping a skill that never shows up in `list_skills`
- Creating a skill without an Anti-Patterns section
- Enabling a brain skill over a failed check, or without showing the user the report
- Editing a live skill in place instead of drafting a new version
- Sharing a skill that names people or companies from the brain

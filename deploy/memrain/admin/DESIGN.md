# Admin panel design

The admin panel is where the owner of a Memrain brain turns things on, sees what
it costs and answers what needs them. Most owners are not engineers. Every
screen is built for one question: what do I do here, and is anything waiting
for me?

The values below live as CSS custom properties at the top of
`src/index.css`. Use the token, never the raw value.

## Principles

- **Plain English.** Name things the way the owner would: "Sources", not
  "connectors"; "Background tasks", not "daemons". Setting keys and server
  names appear only behind an (i).
- **One line of orientation, the rest behind (i).** A page gets a title and at
  most one sentence under it (`PageIntro`). Longer explanations go into an
  `InfoTip`, never into a paragraph under every control.
- **What needs the owner comes first.** Home starts with "Needs you"; a list
  puts rows that need action at the top.
- **Every empty list says what to do next.** "No accounts yet. Connect your mail
  on the Add account tab" beats "Nothing here".
- **Loading, empty and failed look different.** Loading is a skeleton, empty is a
  sentence, failed says why in plain words and has a Retry button. A failed
  read is never shown as an empty list or as "off".
- **Never "run this on the server"** when a safe route exists. What stays on the
  server (a guard that is off) says so.
- **Sized for long lists.** Lists page, search and stay one line per row; never
  design a view that only works for two rows.
- **Dark only, calm.** One accent for action and selection; colour carries state,
  not decoration.

## Navigation

Twelve sidebar items (`src/lib/nav.ts`) under two headings. **Mine**: Home, Promises,
Ask, Library, To review, My settings. **This server**: Connected accounts, Apps, Who can
read what, Features, Spend, System. Glossary and Sign out sit at the foot. An item with
several pages shows them as tab links above the page title; each tab is its own
hash route, so old links keep working. System has many, so its tabs stand in three
named rows: Is it working, Set up, For experts. A phone shows the tabs as one
Section list.

- Page-level tabs are **links** (`nav.subnav`, `aria-current="page"`).
- In-page tabs that switch a panel without changing the page use the `Tabs`
  component (ARIA tablist), below the title and its intro. Tabs that split a whole page (`page`) stand above
  the title like the links, and on a phone are the same "Section" picker.
- The frame is `AppShell`: a sidebar on a desktop, a menu button on a phone.

## Type

Five sizes, one family (the system sans; mono only for data, ids and code).

| Token | Size | Use |
|---|---|---|
| `--fs-xs` | 12px | meta, table captions, badges, timestamps |
| `--fs-sm` | 14px | interface text: tables, forms, buttons, body default |
| `--fs-md` | 16px | reading text (page intro, explanations) and panel titles |
| `--fs-lg` | 20px | section headings, big figures, modal titles |
| `--fs-xl` | 24px | the page title |

A panel title is never smaller than the text in its panel. No uppercase
labels above headings.

## Spacing

`--space-1` to `--space-6`: 4, 8, 12, 16, 24, 32 px. Tight inside a group
(4 to 8), 16 between rows of a panel, 24 between panels and sections. The
layout helpers `.mt-*`, `.mb-*`, `.row`, `.row-end`, `.row-between`, `.w-full`
cover the common cases.

## Colour

- Surfaces: `--bg-primary` (page), `--bg-secondary` (sidebar, panels),
  `--bg-tertiary` (selected, raised). Borders `--border`, `--border-strong`.
- Text: `--text-primary`, `--text-secondary`, `--text-muted` (still WCAG AA on
  every surface).
- Accent `--accent` for the current item and focus. A filled button uses
  `--accent-fill`, which white text can be read on; `--accent` is too light for
  that. Links use `--link`.
- State: `--success`, `--warning`, `--error`, each with `-weak` (resting
  surface), `-soft` (flagged surface) and `-line` (its border) tints, and
  `--warning-text`, `--error-text` for text on dark.
- Charts use `--graph-1` to `--graph-8` in order.

## Components

- **Panel** (`.panel`): a titled box with `.panel-title`; `.panel-head` puts a
  link or control on the right.
- **Tile** (`Tile`): a figure with its window and five states: loading
  skeleton, empty, error with Retry, stale (dimmed, with its age) and ok.
- **Buttons**: `.btn-primary` for the one main action, `.btn-secondary` for the
  rest, `.btn-danger` for a destructive one,
  `.btn-link` for an inline action. Aim for 44px touch targets on a phone.
- **Badges and chips** carry a state word, never colour alone.
- **InfoTip**: the (i) button. Glossary terms and long explanations live here.
- **Confirm** (`useConfirm`): the page's own "are you sure?", never the browser's.
  The title names the thing, the body says what stops and whether it can be
  undone, the button repeats the action. Cancel has the focus.
- **List filter** (`useListFilter`): search and "show more" for any list that can
  pass a screen; the server pages lists that can pass a few hundred.
- **Lines** (`.line-list`): name, one muted line under it, one action on the right.
- **Tables that become cards** (`.stack-table`): below 1100px, where a table beside
  the menu would push its last columns off the screen, each row becomes a card. The first
  cell is `th scope="row"`; every other cell carries `data-label`.
- **Waiting items** (`DecisionQueue`): a yes or no per item, or for several ticked
  ones after one confirm. The careful answer is the first button. A failure is
  named with its reason.
- **Settings as sentences** (`InlineSetting`): a setting that belongs to a page sits
  there as "Delete mail pages after 90 days". Settings keeps the full list.
- **Where a value comes from** has one label, "Fixed by the server; cannot be changed here", with the
  variable name behind its (i).
- **Work names** (`workName`): a job, a cost row or a request is shown by its plain
  name; the raw name sits behind the title or an (i).
- **Toasts** confirm a save; errors stay inline next to what failed.
- **Turn on** (`TurnOnSetting`): one button that flips a setting in place, with
  the passkey step-up when the setting needs one.

## Inline styles

`style={{ ... }}` is for values computed at runtime only (a bar's width, a
tooltip's position). Everything else is a class. TSX holds no hex colour; the one
named colour pair is the logo mask's `white` and `black`, which a mask needs.

## Checks

- At most six distinct font sizes in `index.css`; every `font-size` is a token
  (or `em` / `inherit` inside code).
- No hex colour in any `.tsx` file.
- Fewer than 20 inline `style={...}` in `src/`, all computed.
  `tests/admin_design_tokens.test.ts` holds these three.
- The UI checks (`bun run test:ui`) load every page; the tour of the menu asserts
  at 1280, 820 and 375px that nothing scrolls sideways, is hidden past an edge or
  stands off the line of its row. `UI_SHOTS=<dir>` keeps a desktop
  and a phone screenshot of each tour page.

## Not here

- No gradients for decoration, no glass, no card mosaics, no emoji as icons.
- No modal where an inline step works.
- No hidden state: a setting the server locks says so and why.

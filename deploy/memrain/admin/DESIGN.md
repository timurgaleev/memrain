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
- **Sized for long lists.** Lists page, search and stay one line per row; never
  design a view that only works for two rows.
- **Dark only, calm.** One accent for action and selection; colour carries state,
  not decoration.

## Navigation

Ten sidebar items (`src/lib/nav.ts`): Home, Ask, Library, Sources, Features,
Spend, Activity, Sharing, Connect an app, Settings. An item with several pages
shows them as a row of tab links under the sidebar item; each tab is its own
hash route, so old links keep working.

- Page-level tabs are **links** (`nav.subnav`, `aria-current="page"`).
- In-page tabs that switch a panel without changing the page use the `Tabs`
  component (ARIA tablist).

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
- Accent `--accent` for primary buttons, the current item and focus. Links use
  `--link`.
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
- The UI checks (`bun run test:ui`) load every page; the main ones also assert
  that a 375px phone needs no sideways scroll. `UI_SHOTS=<dir>` keeps a desktop
  and a phone screenshot of each tour page.

## Not here

- No gradients for decoration, no glass, no card mosaics, no emoji as icons.
- No modal where an inline step works.
- No hidden state: a setting the server locks says so and why.

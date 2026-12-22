/**
 * The morning digest outside Telegram: Slack Block Kit, a Teams Adaptive Card
 * (what a Workflows webhook posts), a Google Chat cardsV2 message, and an
 * email (HTML with a plain-text part). All of them render digestView
 * (content.ts), so every channel says the same as the Telegram digest:
 * the summary first, numbered items with a bold name and an italic line,
 * "That's everything", and a calm line on an empty day.
 *
 * Every string from outside (names, subjects, reasons, event titles) is
 * escaped for its format: Slack mrkdwn (`&`, `<`, `>`: no mention, link or
 * channel can be smuggled in), Teams plain TextRuns (never parsed as
 * markdown), Google Chat and email HTML. Item links are built here from the
 * caller's `links.item(n)`, which names a page that needs the admin session
 * (http/digest-routes.ts); nothing in a link acts by itself.
 *
 * Size: Slack takes at most 50 blocks, Teams about 28 KB of card, Google Chat
 * 32 KB of message. A digest over its channel's limit drops items from the
 * end and says "and N more" with a link to the full list.
 */
import { closingLine, escapeHtml, QUIET_LINE, type DigestItemView, type DigestView } from "./content.ts";

export interface RenderLinks {
  /** The item page of numbered item `n`, or null for none. */
  item: (n: number) => string | null;
  /** Where the whole list lives (the admin), for "and N more". */
  list: string | null;
}

export const SLACK_MAX_BLOCKS = 50;
export const TEAMS_MAX_BYTES = 28_000;
export const GOOGLE_CHAT_MAX_BYTES = 32_000;

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");

/** The view keeping its first `keep` numbered items; the rest are added to "and N more" of their section. */
export function keepItems(v: DigestView, keep: number): DigestView {
  const cut = (s: DigestView["promises"], before: number): DigestView["promises"] => {
    if (s === null) return null;
    const room = Math.max(0, keep - before);
    if (s.items.length <= room) return s;
    return { items: s.items.slice(0, room), more: s.more + s.items.length - room };
  };
  const promises = cut(v.promises, 0);
  const waiting = cut(v.waiting, v.promises?.items.length ?? 0);
  return {
    ...v,
    promises: promises && (promises.items.length > 0 || promises.more > 0) ? promises : null,
    waiting: waiting && (waiting.items.length > 0 || waiting.more > 0) ? waiting : null,
  };
}

const itemCount = (v: DigestView) => (v.promises?.items.length ?? 0) + (v.waiting?.items.length ?? 0);

/** The render with as many items as fit `fits`, dropping from the end. */
function fitted<T>(v: DigestView, render: (v: DigestView) => T, fits: (out: T) => boolean): T {
  for (let keep = itemCount(v); keep > 0; keep--) {
    const out = render(keepItems(v, keep));
    if (fits(out)) return out;
  }
  return render(keepItems(v, 0));
}

// ---- Slack ----

/** Text for Slack mrkdwn: `&`, `<` and `>` escaped, so outside text can never open a link, mention or channel. */
export function escapeSlack(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A link only when it is a plain https URL Slack's `<url|text>` cannot be broken out of. */
const safeUrl = (url: string | null): string | null =>
  url !== null && /^https:\/\/[^\s<>|"'`]+$/.test(url) ? url : null;

const slackSection = (text: string) => ({ type: "section", text: { type: "mrkdwn", text } });

function slackItem(i: DigestItemView, links: RenderLinks): Record<string, unknown> {
  const title = i.name === null ? escapeSlack(i.text) : `*${escapeSlack(i.name)}*${i.text === "" ? "" : ` — ${escapeSlack(i.text)}`}`;
  const url = safeUrl(links.item(i.n));
  return slackSection(`${i.n}. ${title}\n_${escapeSlack(i.meta)}_${url ? `  <${url}|Open>` : ""}`);
}

function slackBlocks(v: DigestView, links: RenderLinks): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = [slackSection(`☀️ *Good morning.* ${escapeSlack(v.headline)}\n${escapeSlack(v.dateLine)}`)];
  if (v.empty) return [...blocks, slackSection(QUIET_LINE)];
  const list = safeUrl(links.list);
  const more = (n: number) => (n > 0 ? [slackSection(`and ${n} more${list ? `  <${list}|See all>` : ""}`)] : []);
  if (v.events) {
    const lines = v.events.lines.map(e => `${escapeSlack(e.time)}  ${escapeSlack(e.title)}${e.organizer ? ` · ${escapeSlack(e.organizer)}` : ""}`);
    blocks.push(slackSection(["*📅 Today*", ...lines, ...(v.events.more > 0 ? [`and ${v.events.more} more`] : [])].join("\n")));
  }
  for (const [title, s] of [["*🤝 Your promises*", v.promises], ["*✉️ Waiting on you*", v.waiting]] as const) {
    if (s === null) continue;
    blocks.push(slackSection(title), ...s.items.map(i => slackItem(i, links)), ...more(s.more));
  }
  if (v.unchecked !== null) blocks.push(slackSection(`_${escapeSlack(v.unchecked)}_`));
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: escapeSlack(closingLine(v)) }] });
  return blocks;
}

/** A Slack incoming-webhook body: Block Kit, at most 50 blocks, with a plain notification text. */
export function slackDigest(v: DigestView, links: RenderLinks): Record<string, unknown> {
  const blocks = fitted(v, (x) => slackBlocks(x, links), (b) => b.length <= SLACK_MAX_BLOCKS);
  return { text: `Good morning. ${v.headline}`, blocks: blocks.slice(0, SLACK_MAX_BLOCKS) };
}

// ---- Teams ----

/** A RichTextBlock of plain TextRuns: Teams never reads their text as markdown. */
const runs = (...parts: Array<{ text: string; bold?: boolean; italic?: boolean; subtle?: boolean }>) => ({
  type: "RichTextBlock",
  inlines: parts.filter(p => p.text !== "").map(p => ({
    type: "TextRun", text: p.text,
    ...(p.bold ? { weight: "Bolder" } : {}), ...(p.italic ? { italic: true } : {}), ...(p.subtle ? { isSubtle: true } : {}),
  })),
});

const openUrl = (title: string, url: string) => ({ type: "ActionSet", actions: [{ type: "Action.OpenUrl", title, url }] });

function teamsCard(v: DigestView, links: RenderLinks): Record<string, unknown> {
  const body: Array<Record<string, unknown>> = [
    runs({ text: "☀️ Good morning. ", bold: true }, { text: v.headline }),
    runs({ text: v.dateLine, subtle: true }),
  ];
  if (v.empty) body.push(runs({ text: QUIET_LINE }));
  else {
    const list = safeUrl(links.list);
    const more = (n: number) => (n > 0 ? [runs({ text: `and ${n} more` }), ...(list ? [openUrl("See all", list)] : [])] : []);
    if (v.events) {
      body.push(runs({ text: "📅 Today", bold: true }));
      for (const e of v.events.lines) body.push(runs({ text: `${e.time}  ${e.title}${e.organizer ? ` · ${e.organizer}` : ""}` }));
      if (v.events.more > 0) body.push(runs({ text: `and ${v.events.more} more` }));
    }
    for (const [title, s] of [["🤝 Your promises", v.promises], ["✉️ Waiting on you", v.waiting]] as const) {
      if (s === null) continue;
      body.push(runs({ text: title, bold: true }));
      for (const i of s.items) {
        body.push(i.name === null ? runs({ text: `${i.n}. ${i.text}` }) : runs({ text: `${i.n}. ` }, { text: i.name, bold: true }, { text: i.text === "" ? "" : ` — ${i.text}` }));
        body.push(runs({ text: i.meta, italic: true, subtle: true }));
        const url = safeUrl(links.item(i.n));
        if (url) body.push(openUrl(`Open ${i.n}`, url));
      }
      body.push(...more(s.more));
    }
    if (v.unchecked !== null) body.push(runs({ text: v.unchecked, italic: true }));
    body.push(runs({ text: closingLine(v) }));
  }
  return {
    type: "message",
    attachments: [{
      contentType: "application/vnd.microsoft.card.adaptive",
      contentUrl: null,
      content: { $schema: "http://adaptivecards.io/schemas/adaptive-card.json", type: "AdaptiveCard", version: "1.4", body },
    }],
  };
}

/** A Teams Workflows (or Incoming Webhook) body: one Adaptive Card within about 28 KB. */
export function teamsDigest(v: DigestView, links: RenderLinks): Record<string, unknown> {
  return fitted(v, (x) => teamsCard(x, links), (c) => bytes(c) <= TEAMS_MAX_BYTES);
}

// ---- Google Chat ----

const paragraph = (html: string) => ({ textParagraph: { text: html } });

function chatCard(v: DigestView, links: RenderLinks): Record<string, unknown> {
  const sections: Array<Record<string, unknown>> = [];
  const list = safeUrl(links.list);
  const more = (n: number) => (n > 0 ? [{
    decoratedText: { text: `and ${n} more`, ...(list ? { button: { text: "See all", onClick: { openLink: { url: list } } } } : {}) },
  }] : []);
  if (v.empty) sections.push({ widgets: [paragraph(QUIET_LINE)] });
  else {
    if (v.events) {
      const lines = v.events.lines.map(e => `${escapeHtml(e.time)}  ${escapeHtml(e.title)}${e.organizer ? ` · ${escapeHtml(e.organizer)}` : ""}`);
      if (v.events.more > 0) lines.push(`and ${v.events.more} more`);
      sections.push({ header: "📅 Today", widgets: [paragraph(lines.join("<br>"))] });
    }
    for (const [header, s] of [["🤝 Your promises", v.promises], ["✉️ Waiting on you", v.waiting]] as const) {
      if (s === null) continue;
      const widgets = s.items.map(i => {
        const url = safeUrl(links.item(i.n));
        const title = i.name === null ? escapeHtml(i.text) : `<b>${escapeHtml(i.name)}</b>${i.text === "" ? "" : ` — ${escapeHtml(i.text)}`}`;
        return {
          decoratedText: {
            text: `${i.n}. ${title}`, bottomLabel: escapeHtml(i.meta), wrapText: true,
            ...(url ? { button: { text: "Open", onClick: { openLink: { url } } } } : {}),
          },
        };
      });
      sections.push({ header, widgets: [...widgets, ...more(s.more)] });
    }
    const tail = [...(v.unchecked !== null ? [`<i>${escapeHtml(v.unchecked)}</i>`] : []), escapeHtml(closingLine(v))];
    sections.push({ widgets: [paragraph(tail.join("<br>"))] });
  }
  return {
    text: `Good morning. ${v.headline}`,
    cardsV2: [{ cardId: "morning-digest", card: { header: { title: "☀️ Good morning.", subtitle: `${v.headline} · ${v.dateLine}` }, sections } }],
  };
}

/** A Google Chat incoming-webhook body: text for the notification and one cardsV2 card within 32 KB. */
export function googleChatDigest(v: DigestView, links: RenderLinks): Record<string, unknown> {
  return fitted(v, (x) => chatCard(x, links), (c) => bytes(c) <= GOOGLE_CHAT_MAX_BYTES);
}

// ---- Email ----

/** The subject names the day only: never an item's text, which a lock screen or a mail preview would show. */
export function emailSubject(v: Pick<DigestView, "dateLine">): string {
  return `Your morning digest - ${v.dateLine}`;
}

const attr = (url: string) => escapeHtml(url);
const link = (url: string | null, text: string) =>
  (url ? ` <a href="${attr(url)}" rel="noopener noreferrer" style="color:#2563eb">${text}</a>` : "");

/** The digest as an email: HTML (inline styles, no images, no tracking) and the same as plain text. */
export function emailDigest(v: DigestView, links: RenderLinks): { subject: string; html: string; text: string } {
  const list = safeUrl(links.list);
  const html: string[] = [`<p style="margin:0 0 4px"><b>☀️ Good morning.</b> ${escapeHtml(v.headline)}</p>`, `<p style="margin:0 0 16px;color:#6b7280">${escapeHtml(v.dateLine)}</p>`];
  const text: string[] = [`Good morning. ${v.headline}`, v.dateLine];
  if (v.empty) {
    html.push(`<p>${QUIET_LINE}</p>`);
    text.push("", QUIET_LINE);
  } else {
    if (v.events) {
      html.push(`<p style="margin:16px 0 4px"><b>📅 Today</b></p>`);
      text.push("", "Today");
      for (const e of v.events.lines) {
        const line = `${e.time}  ${e.title}${e.organizer ? ` · ${e.organizer}` : ""}`;
        html.push(`<div>${escapeHtml(line)}</div>`);
        text.push(line);
      }
      if (v.events.more > 0) {
        html.push(`<div>and ${v.events.more} more</div>`);
        text.push(`and ${v.events.more} more`);
      }
    }
    for (const [title, s] of [["🤝 Your promises", v.promises], ["✉️ Waiting on you", v.waiting]] as const) {
      if (s === null) continue;
      html.push(`<p style="margin:16px 0 4px"><b>${title}</b></p>`);
      text.push("", title.replace(/^\S+ /, ""));
      for (const i of s.items) {
        const url = safeUrl(links.item(i.n));
        const title = i.name === null ? escapeHtml(i.text) : `<b>${escapeHtml(i.name)}</b>${i.text === "" ? "" : ` — ${escapeHtml(i.text)}`}`;
        html.push(`<div style="margin:0 0 8px">${i.n}. ${title}<br><i style="color:#6b7280">${escapeHtml(i.meta)}</i>${link(url, "Open")}</div>`);
        text.push(`${i.n}. ${i.name === null ? i.text : `${i.name}${i.text === "" ? "" : ` — ${i.text}`}`}`, `   ${i.meta}`, ...(url ? [`   ${url}`] : []));
      }
      if (s.more > 0) {
        html.push(`<div>and ${s.more} more${link(list, "See all")}</div>`);
        text.push(`and ${s.more} more${list ? `: ${list}` : ""}`);
      }
    }
    if (v.unchecked !== null) {
      html.push(`<p><i>${escapeHtml(v.unchecked)}</i></p>`);
      text.push("", v.unchecked);
    }
    html.push(`<p style="margin-top:16px">${escapeHtml(closingLine(v))}</p>`);
    text.push("", closingLine(v));
  }
  const page = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>`
    + `<body style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.45;color:#111827">${html.join("\n")}</body></html>`;
  return { subject: emailSubject(v), html: page, text: `${text.join("\n")}\n` };
}

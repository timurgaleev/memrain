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
 * Size: Slack takes at most 50 blocks of 3,000 characters, Teams about 28 KB of card, Google Chat
 * 32 KB of message. A digest over its channel's limit drops items from the
 * end and says "and N more" with a link to the full list.
 */
import { closingLine, escapeHtml, fitted, promisesUrl, QUIET_LINE, type DigestItemView, type DigestList, type DigestView } from "./content.ts";
import type { PromiseSection } from "../loops/store.ts";

export interface RenderLinks {
  /** The item page of numbered item `n`, or null for none. */
  item: (n: number) => string | null;
  /** The admin, which holds the page of promises: for "and N more". */
  list: string | null;
}

export const SLACK_MAX_BLOCKS = 50;
export const SLACK_MAX_TEXT = 3000;
export const TEAMS_MAX_BYTES = 28_000;
export const GOOGLE_CHAT_MAX_BYTES = 32_000;

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v), "utf8");

/** The view a channel has room for: what the message shows, and so what the delivery may record as shown. */
export function fitDigest(type: "slack" | "teams" | "google_chat", v: DigestView, links: RenderLinks): DigestView {
  return fitted(v, (x) => {
    if (type === "teams") return bytes(teamsCard(x, links)) <= TEAMS_MAX_BYTES;
    if (type === "google_chat") return bytes(chatCard(x, links)) <= GOOGLE_CHAT_MAX_BYTES;
    const blocks = slackBlocks(x, links);
    return blocks.length <= SLACK_MAX_BLOCKS && blocks.every((b) => ((b.text as { text: string } | undefined)?.text.length ?? 0) <= SLACK_MAX_TEXT);
  });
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
  const seeAll = (text: string, section?: PromiseSection) => {
    const list = safeUrl(promisesUrl(links.list, section));
    return slackSection(`${text}${list ? `  <${list}|See all>` : ""}`);
  };
  const more = (l: DigestList) => (l.more > 0 ? [seeAll(`and ${l.more} more`, l.section)] : []);
  for (const l of v.lists) {
    blocks.push(slackSection(`*${l.icon} ${l.title}*`), ...l.items.map(i => slackItem(i, links)), ...more(l));
    if (l.foot) blocks.push(slackSection(`_${escapeSlack(l.foot)}_`));
  }
  if (v.unlisted !== null) blocks.push(seeAll(`_${escapeSlack(v.unlisted)}_`, "owe"));
  if (v.events) {
    const lines = v.events.lines.map(e => `${escapeSlack(e.time)}  ${escapeSlack(e.title)}${e.organizer ? ` · ${escapeSlack(e.organizer)}` : ""}${e.prep ? `\n_→ ${escapeSlack(e.prep)}_` : ""}`);
    // As few sections as hold them, broken between meetings only.
    let text = "*📅 Today*";
    for (const line of [...lines, ...(v.events.more > 0 ? [`and ${v.events.more} more`] : [])]) {
      if (text.length + 1 + line.length <= SLACK_MAX_TEXT) text += `\n${line}`;
      else {
        blocks.push(slackSection(text));
        text = line;
      }
    }
    blocks.push(slackSection(text));
  }
  for (const n of v.notes) blocks.push(slackSection(`_${escapeSlack(n)}_`));
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: escapeSlack(closingLine(v)) }] });
  return blocks;
}

/** A Slack incoming-webhook body: Block Kit, at most 50 blocks, with a plain notification text. */
export function slackDigest(v: DigestView, links: RenderLinks): Record<string, unknown> {
  return { text: `Good morning. ${v.headline}`, blocks: slackBlocks(fitDigest("slack", v, links), links).slice(0, SLACK_MAX_BLOCKS) };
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
    const seeAll = (text: string, section?: PromiseSection, italic = false) => {
      const list = safeUrl(promisesUrl(links.list, section));
      return [runs({ text, italic }), ...(list ? [openUrl("See all", list)] : [])];
    };
    const more = (l: DigestList) => (l.more > 0 ? seeAll(`and ${l.more} more`, l.section) : []);
    for (const l of v.lists) {
      body.push(runs({ text: `${l.icon} ${l.title}`, bold: true }));
      for (const i of l.items) {
        body.push(i.name === null ? runs({ text: `${i.n}. ${i.text}` }) : runs({ text: `${i.n}. ` }, { text: i.name, bold: true }, { text: i.text === "" ? "" : ` — ${i.text}` }));
        body.push(runs({ text: i.meta, italic: true, subtle: true }));
        const url = safeUrl(links.item(i.n));
        if (url) body.push(openUrl(`Open ${i.n}`, url));
      }
      body.push(...more(l));
      if (l.foot) body.push(runs({ text: l.foot, italic: true }));
    }
    if (v.unlisted !== null) body.push(...seeAll(v.unlisted, "owe", true));
    if (v.events) {
      body.push(runs({ text: "📅 Today", bold: true }));
      for (const e of v.events.lines) {
        body.push(runs({ text: `${e.time}  ${e.title}${e.organizer ? ` · ${e.organizer}` : ""}` }));
        if (e.prep) body.push(runs({ text: `→ ${e.prep}`, italic: true, subtle: true }));
      }
      if (v.events.more > 0) body.push(runs({ text: `and ${v.events.more} more` }));
    }
    for (const n of v.notes) body.push(runs({ text: n, italic: true }));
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
  return teamsCard(fitDigest("teams", v, links), links);
}

// ---- Google Chat ----

const paragraph = (html: string) => ({ textParagraph: { text: html } });

function chatCard(v: DigestView, links: RenderLinks): Record<string, unknown> {
  const sections: Array<Record<string, unknown>> = [];
  const seeAll = (html: string, section?: PromiseSection) => {
    const list = safeUrl(promisesUrl(links.list, section));
    return { decoratedText: { text: html, wrapText: true, ...(list ? { button: { text: "See all", onClick: { openLink: { url: list } } } } : {}) } };
  };
  const more = (l: DigestList) => (l.more > 0 ? [seeAll(`and ${l.more} more`, l.section)] : []);
  if (v.empty) sections.push({ widgets: [paragraph(QUIET_LINE)] });
  else {
    for (const l of v.lists) {
      const widgets = l.items.map(i => {
        const url = safeUrl(links.item(i.n));
        const title = i.name === null ? escapeHtml(i.text) : `<b>${escapeHtml(i.name)}</b>${i.text === "" ? "" : ` — ${escapeHtml(i.text)}`}`;
        return {
          decoratedText: {
            text: `${i.n}. ${title}`, bottomLabel: escapeHtml(i.meta), wrapText: true,
            ...(url ? { button: { text: "Open", onClick: { openLink: { url } } } } : {}),
          },
        };
      });
      sections.push({ header: `${l.icon} ${l.title}`, widgets: [...widgets, ...more(l), ...(l.foot ? [paragraph(`<i>${escapeHtml(l.foot)}</i>`)] : [])] });
    }
    if (v.unlisted !== null) sections.push({ widgets: [seeAll(`<i>${escapeHtml(v.unlisted)}</i>`, "owe")] });
    if (v.events) {
      const lines = v.events.lines.map(e => `${escapeHtml(e.time)}  ${escapeHtml(e.title)}${e.organizer ? ` · ${escapeHtml(e.organizer)}` : ""}${e.prep ? `<br><i>→ ${escapeHtml(e.prep)}</i>` : ""}`);
      if (v.events.more > 0) lines.push(`and ${v.events.more} more`);
      sections.push({ header: "📅 Today", widgets: [paragraph(lines.join("<br>"))] });
    }
    const tail = [...v.notes.map(n => `<i>${escapeHtml(n)}</i>`), escapeHtml(closingLine(v))];
    sections.push({ widgets: [paragraph(tail.join("<br>"))] });
  }
  return {
    text: `Good morning. ${v.headline}`,
    cardsV2: [{ cardId: "morning-digest", card: { header: { title: "☀️ Good morning.", subtitle: `${v.headline} · ${v.dateLine}` }, sections } }],
  };
}

/** A Google Chat incoming-webhook body: text for the notification and one cardsV2 card within 32 KB. */
export function googleChatDigest(v: DigestView, links: RenderLinks): Record<string, unknown> {
  return chatCard(fitDigest("google_chat", v, links), links);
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
  const html: string[] = [`<p style="margin:0 0 4px"><b>☀️ Good morning.</b> ${escapeHtml(v.headline)}</p>`, `<p style="margin:0 0 16px;color:#6b7280">${escapeHtml(v.dateLine)}</p>`];
  const text: string[] = [`Good morning. ${v.headline}`, v.dateLine];
  if (v.empty) {
    html.push(`<p>${QUIET_LINE}</p>`);
    text.push("", QUIET_LINE);
  } else {
    for (const l of v.lists) {
      html.push(`<p style="margin:16px 0 4px"><b>${l.icon} ${l.title}</b></p>`);
      text.push("", l.title);
      for (const i of l.items) {
        const url = safeUrl(links.item(i.n));
        const title = i.name === null ? escapeHtml(i.text) : `<b>${escapeHtml(i.name)}</b>${i.text === "" ? "" : ` — ${escapeHtml(i.text)}`}`;
        html.push(`<div style="margin:0 0 8px">${i.n}. ${title}<br><i style="color:#6b7280">${escapeHtml(i.meta)}</i>${link(url, "Open")}</div>`);
        text.push(`${i.n}. ${i.name === null ? i.text : `${i.name}${i.text === "" ? "" : ` — ${i.text}`}`}`, `   ${i.meta}`, ...(url ? [`   ${url}`] : []));
      }
      if (l.more > 0) {
        const list = safeUrl(promisesUrl(links.list, l.section));
        html.push(`<div>and ${l.more} more${link(list, "See all")}</div>`);
        text.push(`and ${l.more} more${list ? `: ${list}` : ""}`);
      }
      if (l.foot) {
        html.push(`<div><i>${escapeHtml(l.foot)}</i></div>`);
        text.push(l.foot);
      }
    }
    if (v.unlisted !== null) {
      const list = safeUrl(promisesUrl(links.list, "owe"));
      html.push(`<p><i>${escapeHtml(v.unlisted)}</i>${link(list, "See all")}</p>`);
      text.push("", `${v.unlisted}${list ? ` See all: ${list}` : ""}`);
    }
    if (v.events) {
      html.push(`<p style="margin:16px 0 4px"><b>📅 Today</b></p>`);
      text.push("", "Today");
      for (const e of v.events.lines) {
        const line = `${e.time}  ${e.title}${e.organizer ? ` · ${e.organizer}` : ""}`;
        html.push(`<div>${escapeHtml(line)}${e.prep ? `<br><i style="color:#6b7280">→ ${escapeHtml(e.prep)}</i>` : ""}</div>`);
        text.push(line, ...(e.prep ? [`   ${e.prep}`] : []));
      }
      if (v.events.more > 0) {
        html.push(`<div>and ${v.events.more} more</div>`);
        text.push(`and ${v.events.more} more`);
      }
    }
    for (const n of v.notes) {
      html.push(`<p><i>${escapeHtml(n)}</i></p>`);
      text.push("", n);
    }
    html.push(`<p style="margin-top:16px">${escapeHtml(closingLine(v))}</p>`);
    text.push("", closingLine(v));
  }
  const page = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>`
    + `<body style="font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.45;color:#111827">${html.join("\n")}</body></html>`;
  return { subject: emailSubject(v), html: page, text: `${text.join("\n")}\n` };
}

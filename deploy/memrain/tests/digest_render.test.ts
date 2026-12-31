/**
 * The morning digest outside Telegram (core/digest/render.ts): Slack Block
 * Kit, a Teams Adaptive Card, a Google Chat card and an email, each from the
 * same view as the Telegram text; and the Google Chat channel URL check.
 * Value: protects=the same copy in every channel, outside text that can never become a Slack link or mention, an
 * Adaptive Card markdown link, a Chat or email tag, an email subject with no item text, each payload within its
 * channel's limit, and Google Chat URLs only on chat.googleapis.com spaces; fails_when=a name like `<!channel>` or
 * `<https://evil|x>` reaches Slack unescaped, a subject names an item, a big digest is refused by Slack/Teams/Chat,
 * or a URL on another host, with another path, a port, credentials or extra parameters is accepted;
 * why_new=new renderers and a new channel type; seam=none
 */
import { describe, expect, it } from "bun:test";
import { digestView, formatDigest, keepItems, shownLoops, type DigestData, type DigestLoop } from "../src/core/digest/content.ts";
import {
  emailDigest, escapeSlack, GOOGLE_CHAT_MAX_BYTES, googleChatDigest, SLACK_MAX_BLOCKS, slackDigest, TEAMS_MAX_BYTES, teamsDigest, type RenderLinks,
} from "../src/core/digest/render.ts";
import { checkChannelUrl } from "../src/core/notifications/channels.ts";

const BERLIN = "Europe/Berlin";
const DAY = "2026-12-11";
const HOST = "https://brain.example.test";
const loop = (id: number, summary: string, extra: Partial<DigestLoop> = {}): DigestLoop =>
  ({ id, summary, loopType: "unanswered_inbound", openedAt: "2026-12-09T09:00:00.000Z", dueAt: null, remind: false, ...extra });
const empty: DigestData = { events: [], eventsTotal: 0, promises: [], promisesTotal: 0, waiting: [], waitingTotal: 0, unchecked: 0 };
const links: RenderLinks = { item: (n) => `${HOST}/admin/#digest/item/ref${String(n).padStart(13, "0")}`, list: `${HOST}/admin/` };
const EVIL = `<!channel> <https://evil.example|click> *x* & <b>y</b> [z](https://evil.example)`;
const data: DigestData = {
  ...empty,
  events: [{ at: "2026-12-11T09:30:00.000Z", allDay: false, title: "Standup", organizer: "Anna" }], eventsTotal: 1,
  waiting: [loop(7, `Reply owed: Mira <mira@example.test>: "${EVIL}"`, { counterparty: "Mira <mira@example.test>", reason: "she asked a question" })],
  waitingTotal: 1,
};
const big: DigestData = {
  ...empty,
  promises: Array.from({ length: 60 }, (_, i) => loop(100 + i, `Promised ${"x".repeat(150)} ${i}`, { remind: true, loopType: "commitment_owed_by_me" })),
  promisesTotal: 60,
};

describe("digest renderers", () => {
  const v = digestView(data, DAY, BERLIN);

  // Value: protects=the Telegram text staying exactly what the shared view gives it; fails_when=the view changes the copy.
  it("shares one view with the Telegram text", () => {
    expect(formatDigest(data, DAY, BERLIN)).toContain(`1. <b>Mira</b> — ${EVIL.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")}`);
    expect(v.headline).toBe("1 thing waits for you · 1 meeting");
    expect(v.dateLine).toBe("Friday, 11 December");
  });

  it("Slack: escaped mrkdwn, a link per item, within 50 blocks", () => {
    const body = slackDigest(v, links);
    const text = JSON.stringify(body);
    expect(text).not.toContain("<!channel>");
    expect(text).not.toContain("<https://evil.example");
    expect(text).toContain(escapeSlack("<!channel>"));
    expect(text).toContain(`<${HOST}/admin/#digest/item/ref0000000000001|Open>`);
    expect(text).toContain("*Mira*");
    expect(text).toContain("That's everything. Have a good Friday.");
    expect(body.text).toBe("Good morning. 1 thing waits for you · 1 meeting");
    const many = slackDigest(digestView(big, DAY, BERLIN), links);
    expect((many.blocks as unknown[]).length).toBeLessThanOrEqual(SLACK_MAX_BLOCKS);
    expect(JSON.stringify(many)).toMatch(/and \d+ more  <https:\/\/brain\.example\.test\/admin\/#promises\/owe\|See all>/);
  });

  // A link we did not build (a host with a `|` or `>`) is never put inside `<url|text>`.
  it("Slack: no link from an unsafe URL", () => {
    const body = JSON.stringify(slackDigest(v, { item: () => "https://x.test/a|b>c", list: null }));
    expect(body).not.toContain("x.test");
  });

  it("Teams: plain TextRuns, Action.OpenUrl per item, within the card limit", () => {
    const card = teamsDigest(v, links);
    const text = JSON.stringify(card);
    expect(text).toContain('"type":"TextRun"');
    expect(text).not.toContain('"type":"TextBlock"');
    expect(text).toContain('"type":"Action.OpenUrl"');
    expect(text).toContain(`${HOST}/admin/#digest/item/ref0000000000001`);
    const many = teamsDigest(digestView(big, DAY, BERLIN), links);
    expect(Buffer.byteLength(JSON.stringify(many))).toBeLessThanOrEqual(TEAMS_MAX_BYTES);
    expect(JSON.stringify(many)).toMatch(/and \d+ more/);
    expect(JSON.stringify(many)).toContain('"title":"See all"');
  });

  it("Google Chat: escaped HTML, openLink buttons, within 32 KB", () => {
    const msg = googleChatDigest(v, links);
    const text = JSON.stringify(msg);
    expect(text).not.toContain("<b>y</b>");
    expect(text).toContain("&lt;b&gt;y&lt;/b&gt;");
    expect(text).toContain('"openLink":{"url":"https://brain.example.test/admin/#digest/item/ref0000000000001"}');
    expect(Buffer.byteLength(JSON.stringify(googleChatDigest(digestView(big, DAY, BERLIN), links)))).toBeLessThanOrEqual(GOOGLE_CHAT_MAX_BYTES);
  });

  it("email: escaped HTML, a plain-text part, links with noreferrer, and a subject without item text", () => {
    const mail = emailDigest(v, links);
    expect(mail.subject).toBe("Your morning digest - Friday, 11 December");
    expect(mail.subject).not.toContain("Mira");
    expect(mail.html).not.toContain("<b>y</b>");
    expect(mail.html).not.toContain("<!channel>");
    expect(mail.html).toContain('rel="noopener noreferrer"');
    expect(mail.text).toContain(`1. Mira — ${EVIL}`);
    expect(mail.text).toContain(`   ${HOST}/admin/#digest/item/ref0000000000001`);
    expect(mail.text.endsWith("That's everything. Have a good Friday.\n")).toBe(true);
  });

  // Value: protects=every item the digest leaves out being one click away; fails_when="See all" opens Home or another part
  // of the page of promises than the list it stands under; seam=none
  it("sends each \"See all\" to its own part of the page of promises", () => {
    const more = { ...data, promises: [loop(1, "Send the deck", { loopType: "commitment_owed_by_me" })], promisesTotal: 4, waitingTotal: 9, first: [loop(2, "Call Mira", { advice: { do: "Call Mira", why: "she waits", minutes: null } })] };
    const x = digestView(more, DAY, BERLIN);
    const urls = (out: unknown) => [...new Set(JSON.stringify(out).match(/#promises[a-z/]*/g))];
    for (const out of [slackDigest(x, links), teamsDigest(x, links), googleChatDigest(x, links), emailDigest(x, links).html, emailDigest(x, links).text]) {
      expect(urls(out)).toEqual(["#promises/owe", "#promises/waiting"]);
    }
    // Cut to fit, "Today's priorities" are drawn from several parts.
    const cut = keepItems(x, 0);
    expect(cut.lists.map((l) => l.section)).toEqual([undefined, "owe", "waiting"]);
    expect(urls(slackDigest(cut, links))).toEqual(["#promises", "#promises/owe", "#promises/waiting"]);
  });

  // Value: protects=the question about an old promise and what may be missing, in every channel; fails_when=a renderer
  // leaves out the list, its foot line or a note, or a day with nothing but a sync gap reads as calm; why_new=new list and
  // notes; seam=none
  it("asks about an old promise and says what may be missing, everywhere", () => {
    const asked = { ...empty, ask: [{ id: 5, summary: "Send Mira the deck", loopType: "commitment_owed_by_me", openedAt: "2026-12-10T08:00:00.000Z", saidAt: "2026-12-02T08:00:00.000Z", dueAt: null, remind: false }],
      unread: 2, behind: [{ provider: "google", since: "2026-12-09T08:00:00.000Z" }] };
    const x = digestView(asked, DAY, BERLIN);
    const told = [formatDigest(asked, DAY, BERLIN), ...[slackDigest(x, links), teamsDigest(x, links), googleChatDigest(x, links)].map((o) => JSON.stringify(o)),
      emailDigest(x, links).text, emailDigest(x, links).html];
    for (const line of [
      "Nothing waits for you · 1 to confirm", "Still open?", "Send Mira the deck", "you said it on 2 Dec", "No answer: this leaves the list in 3 days.",
      "Google has not synced since 9 Dec, so something may be missing.", "I could not read 2 conversations, so a promise may be missing.",
    ]) for (const out of told) expect(out).toContain(line);
    expect(digestView({ ...empty, unread: 1 }, DAY, BERLIN)).toMatchObject({ empty: false, notes: ["I could not read 1 conversation, so a promise may be missing."] });
    expect(digestView({ ...empty, ask: [], unread: 0, behind: [] }, DAY, BERLIN)).toMatchObject({ empty: true, notes: [] });
  });

  it("says how many promises it leaves out and where they are, everywhere", () => {
    const only = { ...empty, unnamed: 3 };
    const x = digestView(only, DAY, BERLIN);
    expect(x).toMatchObject({ empty: false, headline: "3 promises without a name or date" });
    const line = "3 open promises without a name or date are not listed here.";
    const [slack, teams, chat] = [slackDigest(x, links), teamsDigest(x, links), googleChatDigest(x, links)].map((o) => JSON.stringify(o));
    const mail = emailDigest(x, links);
    for (const out of [formatDigest(only, DAY, BERLIN, links.list), slack!, teams!, chat!, mail.text, mail.html]) {
      expect(out).toContain(line);
      expect(out).toContain(links.list!);
      expect(out).not.toContain("Nothing waits");
    }
    expect(formatDigest(only, DAY, BERLIN)).toContain(`<i>${line}</i>\n`);
    expect(digestView({ ...data, unnamed: 1 }, DAY, BERLIN)).toMatchObject({ headline: "1 thing waits for you · 1 meeting", unlisted: "1 open promise without a name or date is not listed here." });
  });

  // Value: protects=a person who gets a shortened digest knows what it leaves out and where that is; fails_when=the count of
  // unlisted promises or a link is cut off the end of a Telegram message, or Slack refuses a section over 3,000 characters.
  it("a day of long, escaped text keeps every count and link, and only whole items and meetings", () => {
    const wide = (id: number) => loop(id, "&".repeat(160), { loopType: "commitment_owed_by_me", remind: true });
    const day: DigestData = { ...empty, promises: Array.from({ length: 7 }, (_, i) => wide(i + 1)), promisesTotal: 9, unnamed: 3,
      events: Array.from({ length: 5 }, () => ({ at: `${DAY}T12:00:00.000Z`, allDay: false, title: "&".repeat(150), organizer: "&".repeat(150), prep: "&".repeat(150) })), eventsTotal: 6 };
    const text = formatDigest(day, DAY, BERLIN, links.list);
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain(`<i>3 open promises without a name or date are not listed here.</i> <a href="${links.list}#promises/owe">See all</a>`);
    const items = text.split("\n").filter((l) => /^\d+\. &amp;/.test(l)).length;
    expect(items).toBeGreaterThan(0);
    expect(items).toBeLessThan(7);
    expect(text).toContain(`\nand ${9 - items} more <a href="${links.list}#promises/owe">See all</a>\n`);
    expect(text).toMatch(/<b>📅 Today<\/b>\n(.*\n)*and \d more\n/);
    expect(text.endsWith("\n…")).toBe(true);

    const slack = slackDigest(digestView(day, DAY, BERLIN), links);
    const sections = (slack.blocks as Array<{ text?: { text: string } }>).map((b) => b.text?.text ?? "");
    expect(Math.max(...sections.map((s) => s.length))).toBeLessThanOrEqual(3000);
    expect(sections.join("\n").match(/14:00|13:00/g)).toHaveLength(5);
    expect(sections.join("\n")).toContain("and 1 more");
  });

  // Value: protects=a digest short enough to read, with the most urgent first; fails_when=more than seven numbered items show,
  // a long list of promises pushes out what waits, a due or remindable promise is behind an older one, or a question waits
  // for ever behind a full list; why_new=new limit; seam=none
  it("numbers at most seven items, due first, and keeps one place for a question", () => {
    const l = (id: number, extra: Record<string, unknown> = {}) => ({ id, summary: `s${id}`, loopType: "commitment_owed_by_me", openedAt: "2026-12-01T08:00:00.000Z", dueAt: null, remind: false, ...extra });
    const of = (promises: number, waiting: number, ask: number) => {
      const s = shownLoops({ ...empty, promises: Array.from({ length: promises }, (_, i) => l(i)), waiting: Array.from({ length: waiting }, (_, i) => l(100 + i)), ask: Array.from({ length: ask }, (_, i) => l(200 + i)) });
      return [s.promises.length, s.waiting.length, s.ask.length];
    };
    expect(of(20, 20, 3)).toEqual([3, 3, 1]);
    expect(of(20, 1, 3)).toEqual([5, 1, 1]);
    expect(of(20, 20, 0)).toEqual([4, 3, 0]);
    expect(of(2, 20, 3)).toEqual([2, 4, 1]);
    expect(of(2, 3, 9)).toEqual([2, 3, 2]);
    expect(of(0, 0, 9)).toEqual([0, 0, 3]);
    const order = shownLoops({ ...empty, promises: [l(1), l(2, { remind: true }), l(3, { dueNow: true }), l(4)] }).promises.map((p) => p.id);
    expect(order).toEqual([3, 2, 1, 4]);
  });

  it("an empty day is calm everywhere", () => {
    const quiet = digestView(empty, DAY, BERLIN);
    expect(quiet.empty).toBe(true);
    for (const out of [slackDigest(quiet, links), teamsDigest(quiet, links), googleChatDigest(quiet, links)]) {
      expect(JSON.stringify(out)).toContain("Nothing waits for you today.");
      expect(JSON.stringify(out)).toContain("Enjoy the quiet.");
    }
    expect(emailDigest(quiet, links).text).toBe("Good morning. Nothing waits for you today.\nFriday, 11 December\n\nEnjoy the quiet.\n");
  });
});

describe("Google Chat channel URL", () => {
  const ok = "https://chat.googleapis.com/v1/spaces/AAAAbcd123/messages?key=AIzaKey&token=tok-en_1";
  it("accepts a space's incoming webhook", () => {
    expect("url" in checkChannelUrl("google_chat", ok)).toBe(true);
  });
  it.each([
    ["http://chat.googleapis.com/v1/spaces/AAAAbcd123/messages?key=k&token=t"],
    ["https://chat.googleapis.com.evil.test/v1/spaces/AAAAbcd123/messages?key=k&token=t"],
    ["https://evil.test/v1/spaces/AAAAbcd123/messages?key=k&token=t"],
    ["https://chat.googleapis.com:8443/v1/spaces/AAAAbcd123/messages?key=k&token=t"],
    ["https://u:p@chat.googleapis.com/v1/spaces/AAAAbcd123/messages?key=k&token=t"],
    ["https://chat.googleapis.com/v1/spaces/AAAAbcd123/members?key=k&token=t"],
    ["https://chat.googleapis.com/v1/spaces/../messages?key=k&token=t"],
    ["https://chat.googleapis.com/v1/spaces/AAAAbcd123/messages?key=k"],
    ["https://chat.googleapis.com/v1/spaces/AAAAbcd123/messages?key=k&token=t&x=1"],
    ["https://chat.googleapis.com/v1/spaces/AAAAbcd123/messages?key=k&token="],
    ["https://chat.googleapis.com/v1/spaces/AAAAbcd123/messages?key=k&token=t#f"],
  ])("refuses %s", (url) => {
    expect("reason" in checkChannelUrl("google_chat", url)).toBe(true);
  });
  // A Google Chat URL is not a Slack or Teams one, and the other way round.
  it("keeps the types apart", () => {
    expect("reason" in checkChannelUrl("slack", ok)).toBe(true);
    expect("reason" in checkChannelUrl("google_chat", "https://hooks.slack.com/services/T000/B000/XXXXXXXX")).toBe(true);
  });
});

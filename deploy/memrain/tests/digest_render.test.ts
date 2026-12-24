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
import { digestView, formatDigest, type DigestData, type DigestLoop } from "../src/core/digest/content.ts";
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
    expect(v.headline).toBe("1 meeting · 1 thing waits for you");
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
    expect(body.text).toBe("Good morning. 1 meeting · 1 thing waits for you");
    const many = slackDigest(digestView(big, DAY, BERLIN), links);
    expect((many.blocks as unknown[]).length).toBeLessThanOrEqual(SLACK_MAX_BLOCKS);
    expect(JSON.stringify(many)).toMatch(/and \d+ more  <https:\/\/brain\.example\.test\/admin\/\|See all>/);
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

  // Value: protects=one line on what the brain learned in every channel, and none when it learned nothing; fails_when=a
  // renderer leaves the note out, or a zero shows; why_new=new line; seam=none
  it("says what was learned in one line, everywhere, and nothing at zero", () => {
    const line = "Learned since yesterday: 12 facts, 1 page filled in, 3 to review.";
    const learned = digestView({ ...empty, learned: { fact_added: 12, page_filled: 1, take_proposed: 2, conflict_found: 1 } }, DAY, BERLIN);
    const told = [formatDigest({ ...empty, learned: { fact_added: 12, page_filled: 1, take_proposed: 2, conflict_found: 1 } }, DAY, BERLIN),
      ...[slackDigest(learned, links), teamsDigest(learned, links), googleChatDigest(learned, links)].map((x) => JSON.stringify(x)),
      emailDigest(learned, links).text, emailDigest(learned, links).html];
    for (const out of told) expect(out.split(line)).toHaveLength(2);
    expect(digestView({ ...empty, learned: { fact_added: 0 } }, DAY, BERLIN)).toMatchObject({ empty: true, notes: [] });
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

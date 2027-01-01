/**
 * Forwarded chat messages: the words, author and time of the original reach
 * the day page under the sender's own text, never as the sender's words, and
 * a day without a forward keeps the fingerprint it was stored with.
 */
import { describe, expect, it } from "bun:test";
import type { SlackApiMessage, SlackChannelInfo, SlackUser } from "../src/core/connectors/slack/api.ts";
import { addressedTo, dayFingerprint, toChatDay, userIds } from "../src/core/connectors/slack/text.ts";
import { renderChatDay } from "../src/core/connectors/render.ts";
import { teamsMessageText } from "../src/core/connectors/microsoft/teams-chat.ts";

const DAY = "2026-11-16";
const at = (hour: number, minute = 0) => `${Date.parse(`${DAY}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00Z`) / 1000}.000100`;
const channel: SlackChannelInfo = { id: "D0ONE", name: "Ben", isPrivate: true, isMember: true, isArchived: false, isDirect: true };
const user = (name: string): SlackUser => ({ name, deleted: false, bot: false } as SlackUser);
const users = new Map([["U0SELF", user("Ann Owner")], ["U0BEN", user("Ben Carter")], ["U0CARA", user("Cara Diaz")]]);
const forward = (over: Record<string, unknown> = {}) => ({
  is_share: true, author_id: "U0CARA", author_name: "cara", text: "I will send the contract to <@U0BEN> tomorrow. Can you check it?",
  fallback: "[November 14th, 2026 9:30 AM] cara: I will send the contract", ts: `${Date.parse("2026-11-14T09:30:00Z") / 1000}.000200`, ...over,
});
const render = (messages: SlackApiMessage[], replies = new Map<string, SlackApiMessage[]>()) => renderChatDay(
  { service: "slack", accountLabel: "Acme (@ann)", member: null },
  { ...toChatDay("Acme", channel, DAY, messages, replies, users, "U0SELF") },
);

describe("slack forwards", () => {
  it("shows the original's words, author and time under the sender's own text", () => {
    const { body } = render([{ ts: at(9), user: "U0BEN", text: "See below", attachments: [forward()] }]);
    expect(body).toContain("09:00 Ben Carter\nSee below\n");
    expect(body).toContain("Forwarded message");
    expect(body).toContain("From: Cara Diaz\nDate: 2026-11-14 09:30\nI will send the contract to @Ben Carter tomorrow.");
  });

  it("reads a forward without a comment, one in a thread reply, and one Slack gives only a fallback for", () => {
    const parent: SlackApiMessage = { ts: at(9), user: "U0BEN", text: "", attachments: [forward({ text: "" })], reply_count: 1 };
    const { body } = render([parent], new Map([[parent.ts, [{ ts: at(10), thread_ts: parent.ts, user: "U0BEN", text: "and this", attachments: [forward({ text: "Budget is approved." })] }]]]));
    expect(body).not.toContain("_No text._");
    expect(body).toContain("Date: 2026-11-14 09:30\nI will send the contract\n");
    expect(body).toContain("Budget is approved.");
  });

  it("does not make the forwarded words the owner's promise or a question to anyone", () => {
    const loop = render([{ ts: at(9), user: "U0SELF", text: "fyi", attachments: [forward()] }, { ts: at(10), user: "U0BEN", text: "", attachments: [forward()] }]).loop;
    expect(loop?.kind === "chat" && loop.messages.map(m => [m.mine, m.promise, m.question])).toEqual([[true, false, false], [false, false, false]]);
    const group: SlackApiMessage[] = [{ ts: at(9), user: "U0BEN", text: "fyi", attachments: [forward({ text: "ask <@U0SELF>" })] }];
    expect(addressedTo("U0SELF", group, new Map()).size).toBe(0);
  });

  it("leaves link previews and deleted messages alone", () => {
    expect(render([{ ts: at(9), user: "U0BEN", text: "a link", attachments: [{ text: "Preview of a web page" }] }]).body).not.toContain("Preview");
    expect(render([{ ts: at(9), user: "U0BEN", text: "", subtype: "tombstone", attachments: [forward()] }]).body).not.toContain("contract");
  });

  it("carries the day as an older release rendered it, so that a stored one can stay", () => {
    const messages = [{ ts: at(9), user: "U0BEN", text: "See below", attachments: [forward()] }, { ts: at(10), user: "U0SELF", text: "Hi" }];
    const plain = render(messages.map(({ attachments: _, ...m }) => m));
    expect(render(messages).earlier).toEqual(plain);
    expect(plain.earlier).toBeUndefined();
  });

  it("asks for the names a forward holds", () => {
    expect(userIds([{ ts: at(9), user: "U0SELF", text: "fyi", attachments: [forward()] }]).sort()).toEqual(["U0BEN", "U0CARA", "U0SELF"]);
  });

  // Value: protects=an update that stores every Slack day of the lookback again (embedding cost); fails_when=the fingerprint of a day without a forward changes.
  it("keeps the stored fingerprint of every day without a forward", () => {
    const plain: SlackApiMessage[] = [
      { ts: at(9), user: "U0BEN", text: "Hello", reply_count: 2, latest_reply: at(11), files: [{ name: "plan.pdf" }] },
      { ts: at(10), user: "U0SELF", text: "Hi", edited: { ts: at(10, 5) } },
    ];
    expect(dayFingerprint(channel, plain)).toBe("03d4f7e917ea10bec0e972c1041f3b83");
    expect(dayFingerprint(channel, [{ ...plain[0]!, attachments: [{ text: "Preview of a web page" }] }, plain[1]!])).toBe("03d4f7e917ea10bec0e972c1041f3b83");
    const withForward = dayFingerprint(channel, [{ ...plain[0]!, attachments: [forward()] }, plain[1]!]);
    expect(withForward).not.toBe("03d4f7e917ea10bec0e972c1041f3b83");
    expect(dayFingerprint(channel, [{ ...plain[0]!, attachments: [forward({ text: "Other words" })] }, plain[1]!])).not.toBe(withForward);
  });
});

describe("teams forwards", () => {
  // The shape Microsoft documents for a chat message with a forwarded message (Graph, chatMessage-get).
  const message = (over: Record<string, unknown> = {}, original: unknown = {
    originalMessageId: "1727881360458", originalMessageContent: "<p>I will send the <b>contract</b> tomorrow.</p>", originalConversationId: "19:old@thread.v2",
    originalSentDateTime: "2026-11-14T09:30:00.458+00:00",
    originalMessageSender: { application: null, device: null, user: { userIdentityType: "aadUser", tenantId: "t", id: "u-cara", displayName: "Cara Diaz" } },
  }) => ({
    id: "1", messageType: "message", createdDateTime: "2026-11-16T09:00:00Z", deletedDateTime: null, from: { user: { id: "u-ben", displayName: "Ben Carter" } },
    body: { contentType: "html", content: "<attachment id=\"1727881360458\"></attachment>" },
    attachments: [{ id: "1727881360458", contentType: "forwardedMessageReference", contentUrl: null, content: typeof original === "string" ? original : JSON.stringify(original), name: null }],
    ...over,
  });
  const text = (m: ReturnType<typeof message>) => teamsMessageText(m.body, m.attachments);

  it("shows the original's words, author and time", () => {
    expect(text(message())).toBe("---------- Forwarded message ---------\nFrom: Cara Diaz\nDate: 2026-11-14 09:30\nI will send the contract tomorrow.");
    const commented = text(message({ body: { contentType: "html", content: "<p>See below</p><attachment id=\"1727881360458\"></attachment><attachment id=\"file-1\"></attachment>" } }));
    expect(commented).toStartWith("See below");
    expect(commented.split("[attachment]")).toHaveLength(2);
    expect(commented).toEndWith("I will send the contract tomorrow.");
  });

  it("keeps the marker when the original cannot be read", () => {
    for (const broken of ["not json", "null", JSON.stringify({ originalMessageContent: "" })]) expect(text(message({}, broken))).toBe("[attachment]");
  });
});

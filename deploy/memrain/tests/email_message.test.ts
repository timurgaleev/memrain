/**
 * The email message builder: every header value is one line of text, a
 * non-ASCII subject or name is an RFC 2047 encoded-word, the body is two
 * base64 parts of a multipart/alternative, and the List-Unsubscribe pair
 * follows RFC 8058. A CR, LF or other control character in the recipient,
 * the From name or the subject is refused, never sent.
 * Value: protects=no header injection through To, From or Subject; fails_when=a CR/LF value reaches the
 * message or an encoded subject does not decode back; why_new=a new transport; seam=none
 */
import { describe, expect, it } from "bun:test";
import { buildMessage, encodeWords, EmailInputError, parseMailbox } from "../src/core/email/message.ts";

const base = {
  from: { name: "Morning digest", address: "digest@example.com" },
  to: "ann@example.org",
  subject: "Your morning digest - 21 Dec",
  text: "Hello\nline two",
  html: "<p>Hello</p>",
  unsubscribeUrl: "https://brain.example.com/email/unsubscribe/v1.7.abc.def",
  now: new Date("2026-12-21T07:00:00Z"),
};

const headerBlock = (data: string) => data.slice(0, data.indexOf("\r\n\r\n"));
const decodeWords = (v: string) => v.split(/\r\n /).map((w) => Buffer.from(/^=\?UTF-8\?B\?(.*)\?=$/.exec(w)![1]!, "base64").toString("utf8")).join("");

describe("email message", () => {
  it("refuses CR, LF and control characters in the recipient, the From name and the subject", () => {
    const attempts = [
      { ...base, to: "ann@example.org\r\nBcc: eve@example.net" },
      { ...base, to: "ann@example.org, eve@example.net" },
      { ...base, subject: "Hi\r\nBcc: eve@example.net" },
      { ...base, subject: "Hi\nX-Injected: 1" },
      { ...base, subject: "Hi\u0000there" },
      { ...base, from: { name: "Digest\r\nBcc: eve@example.net", address: "digest@example.com" } },
      { ...base, from: { name: "Digest", address: "digest@example.com>\r\nBcc: <eve@example.net" } },
    ];
    for (const input of attempts) {
      expect(() => buildMessage(input)).toThrow(EmailInputError);
    }
    expect(() => parseMailbox("Digest\r\nBcc: x <digest@example.com>")).toThrow(EmailInputError);
  });

  it("builds one header per line with Date, Message-ID, the unsubscribe pair and two base64 parts", () => {
    const m = buildMessage(base);
    const headers = headerBlock(m.data);
    expect(headers).toContain("From: \"Morning digest\" <digest@example.com>");
    expect(headers).toContain("To: ann@example.org");
    expect(headers).toContain("Subject: Your morning digest - 21 Dec");
    expect(headers).toContain("Date: Mon, 21 Dec 2026 07:00:00 +0000");
    expect(headers).toMatch(/Message-ID: <[\w-]+@example\.com>/);
    expect(headers).toContain("List-Unsubscribe: <https://brain.example.com/email/unsubscribe/v1.7.abc.def>");
    expect(headers).toContain("List-Unsubscribe-Post: List-Unsubscribe=One-Click");
    expect(headers).toMatch(/Content-Type: multipart\/alternative; boundary="=_memrain_[0-9a-f]+"/);
    const boundary = /boundary="([^"]+)"/.exec(headers)![1]!;
    const parts = m.data.split(`--${boundary}`);
    expect(parts).toHaveLength(4);
    expect(parts[1]).toContain("Content-Type: text/plain; charset=utf-8");
    expect(parts[2]).toContain("Content-Type: text/html; charset=utf-8");
    const body = (p: string) => Buffer.from(p.split("\r\n\r\n")[1]!.replace(/\r\n/g, ""), "base64").toString("utf8");
    expect(body(parts[1]!)).toBe("Hello\r\nline two");
    expect(body(parts[2]!)).toBe("<p>Hello</p>");
    expect(parts[3]).toBe("--\r\n");
    expect(m.data.includes("<img")).toBe(false);
    expect(m.to).toBe("ann@example.org");
  });

  it("encodes a non-ASCII subject and name as RFC 2047 words that decode back", () => {
    const subject = "Утренний дайджест — 21 декабря, всё что ждёт вас сегодня и завтра 🌅";
    const m = buildMessage({ ...base, subject, from: { name: "Jürgen Dießner", address: "digest@example.com" } });
    const headers = headerBlock(m.data);
    const subj = /^Subject: (.*(?:\r\n .*)*)$/m.exec(headers)![1]!;
    for (const w of subj.split("\r\n ")) expect(w.length).toBeLessThanOrEqual(75);
    expect(decodeWords(subj)).toBe(subject);
    const from = /^From: (.*) <digest@example\.com>$/m.exec(headers)![1]!;
    expect(from.split(" ").map((w) => Buffer.from(/^=\?UTF-8\?B\?(.*)\?=$/.exec(w)![1]!, "base64").toString("utf8")).join("")).toBe("Jürgen Dießner");
    // Every encoded word holds whole characters.
    for (const w of encodeWords("🌅🌅🌅🌅🌅🌅🌅🌅🌅🌅🌅🌅🌅")) expect(Buffer.from(/\?B\?(.*)\?=/.exec(w)![1]!, "base64").toString("utf8")).not.toContain("\uFFFD");
  });

  it("refuses an unsubscribe link that is not one https URL, and parses the From setting", () => {
    expect(() => buildMessage({ ...base, unsubscribeUrl: "http://brain.example.com/x" })).toThrow(EmailInputError);
    expect(() => buildMessage({ ...base, unsubscribeUrl: "https://brain.example.com/x>\r\nBcc: a@b.co" })).toThrow(EmailInputError);
    expect(parseMailbox("\"Memrain, digest\" <Digest@Example.COM>")).toEqual({ name: "Memrain, digest", address: "Digest@example.com" });
    expect(parseMailbox("digest@example.com")).toEqual({ name: "", address: "digest@example.com" });
    expect(() => parseMailbox("not an address")).toThrow(EmailInputError);
  });
});

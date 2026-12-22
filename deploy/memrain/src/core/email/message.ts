/**
 * One email as RFC 5322 text: From, To, Subject, Date, Message-ID, the
 * List-Unsubscribe pair (RFC 8058) and a multipart/alternative body with a
 * plain-text and an HTML part, each base64 so no line of content can become
 * a header or end the SMTP DATA phase. No tracking pixel, no remote image,
 * no read receipt.
 *
 * Every value that lands in a header is checked first: an address is one
 * plain ASCII mailbox, a display name and the subject carry no CR, LF or
 * other control character, and the unsubscribe link is one https URL. A
 * value that fails is refused with EmailInputError, never cleaned up and
 * sent. Non-ASCII names and subjects are RFC 2047 encoded-words.
 */
import { randomBytes } from "node:crypto";

export class EmailInputError extends Error {
  constructor(readonly code: "bad_address" | "bad_header" | "bad_body" | "bad_unsubscribe_url", message: string) {
    super(message);
    this.name = "EmailInputError";
  }
}

export interface Mailbox {
  /** Display name, possibly empty. */
  name: string;
  /** The bare address, ASCII, lower-cased domain. */
  address: string;
}

export interface MessageInput {
  from: Mailbox;
  to: string;
  subject: string;
  text: string;
  html: string;
  /** https URL for List-Unsubscribe; omitted for a test message. */
  unsubscribeUrl?: string;
  now?: Date;
}

const MAX_ADDRESS = 254;
const MAX_NAME = 128;
const MAX_SUBJECT = 250;
const MAX_URL = 900;
/** A body above this is refused: a digest is a few KiB. */
export const MAX_PART_BYTES = 512 * 1024;

// One mailbox, dot-atom local part and a dotted hostname; no quoting, comments, routes or IP literals.
const LOCAL_RE = /^[\w!#$%&'*+/=?^`{|}~-]+(?:\.[\w!#$%&'*+/=?^`{|}~-]+)*$/;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?\.)+[A-Z]{2,63}$/i;

/** The address if it is one plain mailbox; EmailInputError otherwise. Never echoes the value. */
export function checkAddress(raw: string, what = "address"): string {
  const at = raw.lastIndexOf("@");
  const local = raw.slice(0, at);
  const domain = raw.slice(at + 1);
  if (raw.length > MAX_ADDRESS || at <= 0 || local.length > 64 || !LOCAL_RE.test(local) || !DOMAIN_RE.test(domain)) {
    throw new EmailInputError("bad_address", `the ${what} is not one plain email address`);
  }
  return `${local}@${domain.toLowerCase()}`;
}

/** Text that goes into a header: refused when it holds a control character (CR and LF included). */
function checkHeaderText(raw: string, max: number, what: string): string {
  // C0 controls (CR, LF and NUL among them), DEL, C1 controls and the Unicode line and paragraph separators.
  // eslint-disable-next-line no-control-regex
  if (typeof raw !== "string" || [...raw].length > max || /[\u0000-\u001F\u007F-\u009F\u2028\u2029]/.test(raw)) {
    throw new EmailInputError("bad_header", `the ${what} must be one line of at most ${max} characters`);
  }
  return raw;
}

/** `Name <addr@example.com>` or a bare address; the From setting's shape. */
export function parseMailbox(raw: string): Mailbox {
  const text = raw.trim();
  const open = text.lastIndexOf("<");
  if (open < 0 || !text.endsWith(">")) return { name: "", address: checkAddress(text, "From address") };
  const angle = [text, text.slice(0, open), text.slice(open + 1, -1)] as const;
  let name = angle[1].trim();
  if (name.length >= 2 && name.startsWith("\"") && name.endsWith("\"")) name = name.slice(1, -1).replace(/\\(.)/g, "$1");
  return { name: checkHeaderText(name, MAX_NAME, "From name"), address: checkAddress(angle[2].trim(), "From address") };
}

 
const ASCII_PRINTABLE = /^[\x20-\x7E]*$/;

/**
 * RFC 2047 B encoded-words for a header value, each at most 75 characters,
 * split only between whole characters (never inside a UTF-8 sequence).
 */
export function encodeWords(value: string): string[] {
  const words: string[] = [];
  let chunk = "";
  // 45 bytes of UTF-8 make 60 base64 characters; with "=?UTF-8?B?" and "?=" that is 72.
  for (const ch of value) {
    if (Buffer.byteLength(chunk + ch) > 45) {
      words.push(`=?UTF-8?B?${Buffer.from(chunk).toString("base64")}?=`);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk !== "") words.push(`=?UTF-8?B?${Buffer.from(chunk).toString("base64")}?=`);
  return words;
}

/** A display name as a header phrase: a quoted string when it is ASCII, encoded-words otherwise. */
function phrase(name: string): string {
  if (ASCII_PRINTABLE.test(name)) return `"${name.replace(/(["\\])/g, "\\$1")}"`;
  return encodeWords(name).join(" ");
}

function mailboxHeader(m: Mailbox): string {
  return m.name === "" ? m.address : `${phrase(m.name)} <${m.address}>`;
}

/** An unstructured header value folded at whitespace; encoded-words when it is not plain ASCII. */
function unstructured(value: string): string {
  if (ASCII_PRINTABLE.test(value) && value.length <= 900) return value;
  return encodeWords(value).join("\r\n ");
}

/** RFC 5322 date-time in UTC: `Mon, 21 Dec 2026 07:00:00 +0000`. */
export function rfc5322Date(d: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const p = (n: number) => String(n).padStart(2, "0");
  return `${days[d.getUTCDay()]}, ${p(d.getUTCDate())} ${months[d.getUTCMonth()]} ${d.getUTCFullYear()} `
    + `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`;
}

function checkUnsubscribeUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EmailInputError("bad_unsubscribe_url", "the unsubscribe link is not a URL");
  }
  // RFC 8058 needs https; the URL goes into a header between angle brackets, so it must be one plain token.
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || raw.length > MAX_URL || !/^[\x21-\x7E]+$/.test(raw) || /[<>"]/.test(raw)) {
    throw new EmailInputError("bad_unsubscribe_url", "the unsubscribe link must be one https URL");
  }
  return raw;
}

/** base64 of a body part, in 76-character lines. */
function base64Lines(text: string): string {
  const b64 = Buffer.from(text, "utf8").toString("base64");
  return (b64.match(/.{1,76}/g) ?? []).join("\r\n");
}

function checkPart(text: string, what: string): string {
  if (typeof text !== "string" || Buffer.byteLength(text) > MAX_PART_BYTES) throw new EmailInputError("bad_body", `the ${what} part is missing or too large`);
  return text.replace(/\r\n?/g, "\n").replace(/\n/g, "\r\n");
}

export interface BuiltMessage {
  /** The whole message, CRLF line ends, ready for DATA (before dot-stuffing). */
  data: string;
  messageId: string;
  /** The envelope recipient. */
  to: string;
}

/** Build the message; EmailInputError when a header value or part is refused. */
export function buildMessage(input: MessageInput): BuiltMessage {
  const to = checkAddress(input.to, "recipient");
  const subject = checkHeaderText(input.subject, MAX_SUBJECT, "subject");
  const from: Mailbox = { name: checkHeaderText(input.from.name, MAX_NAME, "From name"), address: checkAddress(input.from.address, "From address") };
  const text = checkPart(input.text, "text");
  const html = checkPart(input.html, "HTML");
  const unsubscribe = input.unsubscribeUrl === undefined ? null : checkUnsubscribeUrl(input.unsubscribeUrl);
  const domain = from.address.slice(from.address.lastIndexOf("@") + 1);
  const messageId = `<${randomBytes(18).toString("base64url")}@${domain}>`;
  const boundary = `=_memrain_${randomBytes(18).toString("hex")}`;
  const headers = [
    `From: ${mailboxHeader(from)}`,
    `To: ${to}`,
    `Subject: ${unstructured(subject)}`,
    `Date: ${rfc5322Date(input.now ?? new Date())}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    // A digest is sent by a machine: out-of-office and other auto-replies should not answer it (RFC 3834).
    "Auto-Submitted: auto-generated",
    ...(unsubscribe ? [`List-Unsubscribe: <${unsubscribe}>`, "List-Unsubscribe-Post: List-Unsubscribe=One-Click"] : []),
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
  ];
  const part = (type: string, body: string) => [
    `--${boundary}`,
    `Content-Type: ${type}; charset=utf-8`,
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(body),
  ].join("\r\n");
  const data = `${headers.join("\r\n")}\r\n\r\n${part("text/plain", text)}\r\n${part("text/html", html)}\r\n--${boundary}--\r\n`;
  return { data, messageId, to };
}

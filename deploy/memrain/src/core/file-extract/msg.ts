/**
 * Text out of an Outlook message (.msg, MS-OXMSG): a compound file whose
 * properties are streams named `__substg1.0_<tag>` (strings, binaries) and
 * one `__properties_version1.0` table (fixed-size values such as dates).
 * The text is a header block (subject, sender, recipients, date, attachment
 * names) and the body: the plain-text body, or the HTML body read as HTML
 * when there is no plain one. Attachments are listed by name only and never
 * opened; neither are embedded messages.
 */
import type { TextBudget } from "./budget.ts";
import type { CompoundFile } from "./cfb.ts";

const PT_STRING8 = 0x001E;
const PT_UNICODE = 0x001F;
const PT_BINARY = 0x0102;
const PT_SYSTIME = 0x0040;
const PT_LONG = 0x0003;

const PR_SUBJECT = 0x0037;
const PR_CLIENT_SUBMIT_TIME = 0x0039;
const PR_SENT_REPRESENTING_NAME = 0x0042;
const PR_SENT_REPRESENTING_EMAIL = 0x0065;
const PR_SENDER_NAME = 0x0C1A;
const PR_SENDER_EMAIL = 0x0C1F;
const PR_SENDER_SMTP = 0x5D01;
const PR_DISPLAY_TO = 0x0E04;
const PR_DISPLAY_CC = 0x0E03;
const PR_MESSAGE_DELIVERY_TIME = 0x0E06;
const PR_BODY = 0x1000;
const PR_BODY_HTML = 0x1013;
const PR_INTERNET_CPID = 0x3FDE;
const PR_MESSAGE_CODEPAGE = 0x3FFD;
const PR_ATTACH_FILENAME = 0x3704;
const PR_ATTACH_LONG_FILENAME = 0x3707;
const PR_DISPLAY_NAME = 0x3001;

const PROPERTIES = "__properties_version1.0";
/** The top-level message's property table starts past a 32-byte header; an attachment's past 8 bytes. */
const MESSAGE_PROPERTIES_HEADER = 32;
const ATTACHMENT_PROPERTIES_HEADER = 8;
const ATTACHMENT_PREFIX = "__attach_version1.0_#";
/** Attachments named at most. */
const MAX_ATTACHMENTS = 500;
/** Longest header field kept (subject, recipients, a name). */
const MAX_FIELD_CHARS = 4096;
/** Bytes of a header string or attachment name read at most. */
const MAX_FIELD_BYTES = MAX_FIELD_CHARS * 2;

/** Is this compound file an Outlook message? */
export function isMsg(cfb: CompoundFile): boolean {
  return cfb.has(PROPERTIES) || cfb.children().some((n) => n.toLowerCase().startsWith("__substg1.0_"));
}

function hex(n: number, digits: number): string {
  return n.toString(16).toUpperCase().padStart(digits, "0");
}

function streamName(storage: string, id: number, type: number): string {
  return `${storage ? `${storage}/` : ""}__substg1.0_${hex(id, 4)}${hex(type, 4)}`;
}

/** A label TextDecoder knows for a Windows code page, or Windows-1252 for one it does not. */
function decoderFor(codepage: number | null): TextDecoder {
  const labels: Readonly<Record<number, string>> = { 65001: "utf-8", 1252: "windows-1252", 28591: "latin1", 20127: "latin1" };
  const label = codepage !== null ? labels[codepage] ?? `windows-${codepage}` : "windows-1252";
  try {
    return new TextDecoder(label as ConstructorParameters<typeof TextDecoder>[0]);
  } catch {
    return new TextDecoder("windows-1252");
  }
}

/** A string property without the terminating NULs some writers store. */
function trimNulls(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 0) end--;
  return s.slice(0, end);
}

class Message {
  private readonly decoder: TextDecoder;

  constructor(private readonly cfb: CompoundFile) {
    this.decoder = decoderFor(this.long("", PR_INTERNET_CPID) ?? this.long("", PR_MESSAGE_CODEPAGE));
  }

  /** A string property, Unicode or 8-bit, or null when the message lacks it. */
  string(storage: string, id: number, maxBytes = MAX_FIELD_BYTES): string | null {
    const unicode = this.cfb.read(streamName(storage, id, PT_UNICODE), maxBytes);
    if (unicode) return trimNulls(new TextDecoder("utf-16le").decode(unicode));
    const ansi = this.cfb.read(streamName(storage, id, PT_STRING8), maxBytes);
    if (ansi) return trimNulls(this.decoder.decode(ansi));
    return null;
  }

  binary(id: number): Uint8Array | undefined {
    return this.cfb.read(streamName("", id, PT_BINARY));
  }

  decode(bytes: Uint8Array): string {
    return this.decoder.decode(bytes);
  }

  /** A fixed-size property from a property table: its 8 value bytes, or null. */
  private fixed(storage: string, id: number, type: number): DataView | null {
    const table = this.cfb.read(storage ? `${storage}/${PROPERTIES}` : PROPERTIES);
    if (!table) return null;
    const headerBytes = storage ? ATTACHMENT_PROPERTIES_HEADER : MESSAGE_PROPERTIES_HEADER;
    const view = new DataView(table.buffer, table.byteOffset, table.byteLength);
    const tag = ((id << 16) | type) >>> 0;
    for (let at = headerBytes; at + 16 <= table.length; at += 16) {
      if (view.getUint32(at, true) === tag) return new DataView(table.buffer, table.byteOffset + at + 8, 8);
    }
    return null;
  }

  long(storage: string, id: number): number | null {
    return this.fixed(storage, id, PT_LONG)?.getUint32(0, true) ?? null;
  }

  /** A PT_SYSTIME property as an ISO date, or null. */
  date(id: number): string | null {
    const v = this.fixed("", id, PT_SYSTIME);
    if (!v) return null;
    // FILETIME: 100-ns ticks since 1601-01-01.
    const ticks = v.getBigUint64(0, true);
    const ms = Number(ticks / 10_000n) - 11_644_473_600_000;
    const d = new Date(ms);
    return ticks === 0n || Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim().slice(0, MAX_FIELD_CHARS);
}

function person(name: string | null, address: string | null): string {
  const n = name ? oneLine(name) : "";
  const a = address ? oneLine(address) : "";
  if (n && a && n !== a && a.includes("@")) return `${n} <${a}>`;
  return n || a;
}

/**
 * Writes the message's header block and body. `html` turns an HTML body
 * into text the way the extractor reads HTML files.
 */
export function extractMsg(cfb: CompoundFile, budget: TextBudget, html: (text: string) => void): number {
  const msg = new Message(cfb);
  const lines: string[] = [];
  const add = (label: string, value: string | null) => {
    if (value && oneLine(value) !== "") lines.push(`${label}: ${oneLine(value)}`);
  };
  add("Subject", msg.string("", PR_SUBJECT));
  add("From", person(
    msg.string("", PR_SENT_REPRESENTING_NAME) ?? msg.string("", PR_SENDER_NAME),
    msg.string("", PR_SENDER_SMTP) ?? msg.string("", PR_SENT_REPRESENTING_EMAIL) ?? msg.string("", PR_SENDER_EMAIL),
  ));
  add("To", msg.string("", PR_DISPLAY_TO));
  add("Cc", msg.string("", PR_DISPLAY_CC));
  add("Date", msg.date(PR_CLIENT_SUBMIT_TIME) ?? msg.date(PR_MESSAGE_DELIVERY_TIME));
  add("Attachments", attachmentNames(cfb, msg).join(", "));
  if (lines.length > 0) budget.push(`${lines.join("\n")}\n\n`);

  // Two bytes a character covers a Unicode body; the text past the cap would be cut anyway.
  const body = msg.string("", PR_BODY, budget.remaining * 2 + 2);
  if (body !== null && body.trim() !== "") {
    budget.push(body);
    return 1;
  }
  // Markup is not text, so an HTML body is read whole; the file's own size bounds it.
  const htmlBody = msg.binary(PR_BODY_HTML);
  const htmlText = htmlBody ? msg.decode(htmlBody) : msg.string("", PR_BODY_HTML, Number.MAX_SAFE_INTEGER);
  if (htmlText) html(htmlText);
  return 1;
}

function attachmentNames(cfb: CompoundFile, msg: Message): string[] {
  const storages = cfb.children().filter((n) => n.toLowerCase().startsWith(ATTACHMENT_PREFIX.toLowerCase())).sort();
  const names: string[] = [];
  for (const storage of storages.slice(0, MAX_ATTACHMENTS)) {
    const name = msg.string(storage, PR_ATTACH_LONG_FILENAME) ?? msg.string(storage, PR_ATTACH_FILENAME) ?? msg.string(storage, PR_DISPLAY_NAME);
    if (name && oneLine(name) !== "") names.push(oneLine(name));
  }
  if (storages.length > MAX_ATTACHMENTS) names.push(`and ${storages.length - MAX_ATTACHMENTS} more`);
  return names;
}


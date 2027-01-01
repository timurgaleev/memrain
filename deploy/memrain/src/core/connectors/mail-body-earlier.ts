/**
 * A mail's text as releases before 2027 stored it: everything under the first
 * reply header dropped, text its reader never saw kept. Nothing is stored this
 * way any more. It tells a thread that did not change from one that did, so
 * that a mailbox is not written and embedded again for money (sync-engine.ts).
 */
import { htmlToText } from "./html-text.ts";
import type { MailMessage } from "./model.ts";

const MAX_HTML_CHARS = 320_000;
const FORWARD_MARKER = /^(?:-{2,}\s*Forwarded message\s*-{2,}|Begin forwarded message:)$/i;
const REPLY_MARKER = /^(?:On .{4,200} wrote:|-{2,}\s*Original Message\s*-{2,})$/i;
const CLIENT_FOOTER = /^(?:Sent from my [\w .'-]{1,40}|Sent from (?:Mail|Outlook|Yahoo Mail|Gmail)(?: for [\w .-]{1,30})?|Get Outlook for (?:iOS|Android|Mac|Windows))$/i;

export function earlierMailText(m: MailMessage): string {
  const text = m.bodyText ?? (m.bodyHtml === null ? "" : htmlToText(m.bodyHtml.slice(0, MAX_HTML_CHARS)));
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (const line of lines) {
    const l = line.trim();
    if (FORWARD_MARKER.test(l)) return lines.join("\n").trim();
    if (REPLY_MARKER.test(l)) break;
  }
  const kept: string[] = [];
  for (const line of lines) {
    if (line === "-- " || line === "--") break;
    if (REPLY_MARKER.test(line.trim())) break;
    if (line.trimStart().startsWith(">")) {
      const prev = kept.at(-1);
      if (prev !== undefined && /wrote:\s*$/i.test(prev)) kept.pop();
      continue;
    }
    kept.push(line);
  }
  while (kept.length > 0 && (kept.at(-1)!.trim() === "" || CLIENT_FOOTER.test(kept.at(-1)!.trim()))) kept.pop();
  return kept.join("\n").trim();
}

/**
 * VoiceNotes webhook payload → page. Pure: no I/O, no clock unless passed.
 *
 * The payload is untrusted (the URL is its only credential): only
 * `recording.created` and `recording.updated` are kept, a recording needs an
 * id and a transcript, sizes are clamped, nothing is evaluated.
 *
 * The page is the one the earlier n8n workflow wrote, so a note it filed
 * keeps its page:
 *
 *   slug   voicenotes/<YYYY-MM-DD of the payload timestamp, UTC>-<id key>
 *   title  the recording title, newlines folded, ≤200 chars, or "Untitled meeting"
 *   body   ---\ndate: <date>\nvoicenotes_id: "<id>"\n---\n# <title>\n\n<transcript>
 *
 * The slug is keyed on the recording id alone: VoiceNotes fires `created`
 * untitled and `updated` with the real title, and both must land on one page.
 *
 * Differences from that workflow, each for text it would have stored broken:
 * the title and transcript pass through neutralizeOutsideText (memrain's fence
 * markers, citations and timeline lines in them are defused, NUL and lone
 * surrogates dropped); the transcript clamp never splits a surrogate pair; and
 * an id key cut at 64 characters loses a trailing hyphen, which a new slug may
 * not carry.
 */
import { neutralizeOutsideText } from "../neutralize-outside-text.ts";
import { wellFormForText } from "../well-form.ts";

export const VOICENOTES_EVENTS: ReadonlySet<string> = new Set(["recording.created", "recording.updated"]);
export const VOICENOTES_SLUG_PREFIX = "voicenotes/";
export const VOICENOTES_TAGS: readonly string[] = ["voicenotes"];

/**
 * SQL: page `p` is a VoiceNotes recording: by its address, or, once it was
 * renamed, by the pin that moved with it or the recording id in its header
 * (a page renamed before pins moved).
 */
export const voicenotesPageSql = (p: string): string =>
  `(${p}.slug LIKE '${VOICENOTES_SLUG_PREFIX}%' OR COALESCE(${p}.compiled_truth ? 'voicenotes_id', false)
    OR (${p}.source_id, ${p}.slug) IN (SELECT wr.source_id, wr.slug FROM webhook_recordings wr WHERE wr.integration = 'voicenotes'))`;

/** SQL: `text` when it is a date or a time, else null. A page's header is what its writer put there, so a bad date must not fail a list. */
export const dateTextSql = (text: string): string =>
  `CASE WHEN ${text} ~ '^(19|20)[0-9]{2}-[0-9]{2}-[0-9]{2}([T ][0-9:.]+(Z|[+-][0-9:]+)?)?$' AND pg_input_is_valid(${text}, 'timestamptz') THEN ${text} END`;

/**
 * SQL text: when recording `p` was made, as a time, or as a day when only the
 * day is known. VoiceNotes sends no start time and an edit moves its event
 * time, so it is the first event seen: written on the page since
 * `voicenotes_first_at` exists, else the earliest of its event, its page and
 * the day in its address.
 */
export const voicenotesFirstSql = (p: string): string => {
  const day = dateTextSql(`CASE WHEN ${p}.slug LIKE '${VOICENOTES_SLUG_PREFIX}%' THEN substring(${p}.slug FROM '/([0-9]{4}-[0-9]{2}-[0-9]{2})-') END`);
  const seen = `LEAST((${dateTextSql(`${p}.compiled_truth->>'voicenotes_event_at'`)})::timestamptz, ${p}.created_at)`;
  return `COALESCE(${dateTextSql(`${p}.compiled_truth->>'voicenotes_first_at'`)},
     CASE WHEN ${day} < to_char(${seen} AT TIME ZONE 'UTC', 'YYYY-MM-DD') THEN ${day} ELSE (${seen})::text END)`;
};

/** SQL: the header page `p` takes along when it is renamed: a recording's address said which one it is and its first day, so both are written down. */
export const renamedRecordingTruthSql = (p: string): string =>
  `CASE WHEN ${voicenotesPageSql(p)} THEN jsonb_strip_nulls(jsonb_build_object(
     'voicenotes_id', COALESCE((SELECT wr.external_id FROM webhook_recordings wr WHERE wr.integration = 'voicenotes' AND wr.source_id = ${p}.source_id AND wr.slug = ${p}.slug),
                               substring(${p}.markdown_body FROM '^---\ndate: [^\n]*\nvoicenotes_id: "([^"\n]+)"')),
     'voicenotes_first_at', ${voicenotesFirstSql(p)})) || ${p}.compiled_truth ELSE ${p}.compiled_truth END`;

/** Transcript characters kept (UTF-16 units, as the workflow counted them). */
export const VOICENOTES_TRANSCRIPT_MAX = 200_000;
const TRUNCATED = "\n…(truncated)";

export interface VoicenotesPage {
  event: "recording.created" | "recording.updated";
  /** The recording id as sent (trimmed, ≤128 chars). */
  recordingId: string;
  /** The slug-safe form of the id: the last slug segment after the date. */
  idKey: string;
  /** YYYY-MM-DD (UTC) of the payload timestamp, or of `now` without one. */
  date: string;
  slug: string;
  title: string;
  markdown: string;
  /** When the event happened (ISO), the order key; the arrival time without a payload timestamp. */
  eventAt: string;
  /** 0 created, 1 updated: orders two events stamped the same instant. */
  eventRank: 0 | 1;
}

export type VoicenotesMapResult =
  | { kind: "page"; page: VoicenotesPage }
  | { kind: "drop"; reason: "event_ignored" | "missing_id_or_transcript" | "not_an_object"; event: string };

function str(v: unknown): string {
  return v === undefined || v === null ? "" : String(v);
}

/** Cut to `max` UTF-16 units without leaving half a surrogate pair. */
function clampUnits(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = /[\uD800-\uDBFF]/.test(s[max - 1] ?? "") ? max - 1 : max;
  return s.slice(0, cut);
}

/** The id as a slug segment: lowercase, runs of anything else become one hyphen. */
export function voicenotesIdKey(id: string): string {
  const key = id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64).replace(/-$/, "");
  return key || "x";
}

/** The id as the frontmatter quotes it: stripped of what could close the quote, end the line or break the scalar. */
export function voicenotesSafeId(id: string): string {
  // eslint-disable-next-line no-control-regex
  return id.replace(/[\u0000-\u001F\u007F\u0085\u2028\u2029"\\]+/g, " ").trim();
}

/** The `voicenotes_id` a page's frontmatter names, or null when it names none. */
export function frontmatterVoicenotesId(body: string): string | null {
  if (!body.startsWith("---\n")) return null;
  const end = body.indexOf("\n---\n", 3);
  if (end < 0) return null;
  for (const line of body.slice(4, end).split("\n")) {
    if (line.startsWith("voicenotes_id: \"") && line.endsWith("\"") && line.length >= 17) return line.slice(16, -1);
  }
  return null;
}

export function mapVoicenotesEvent(body: unknown, now: Date): VoicenotesMapResult {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return { kind: "drop", reason: "not_an_object", event: "" };
  }
  const b = body as Record<string, unknown>;
  const event = str(b.event);
  if (!VOICENOTES_EVENTS.has(event)) return { kind: "drop", reason: "event_ignored", event: event.slice(0, 64) };
  const data = (b.data !== null && typeof b.data === "object" ? b.data : {}) as Record<string, unknown>;
  const id = clampUnits(wellFormForText(str(data.id)), 128).trim();
  const transcript = neutralizeOutsideText(str(data.transcript));
  if (!id || !transcript.trim()) return { kind: "drop", reason: "missing_id_or_transcript", event };

  // Capped and folded to one line before anything else reads it: a newline
  // must not escape the `#` heading, and a huge title bounds no regex work.
  const title = neutralizeOutsideText(str(data.title).slice(0, 4096)).replace(/[\r\n]+/g, " ").trim().slice(0, 200) || "Untitled meeting";

  // A timestamp more than five minutes ahead would hold the recording's order
  // claim against every real update after it, so it counts as now.
  const parsed = Date.parse(str(b.timestamp));
  const at = Number.isNaN(parsed) || parsed > now.getTime() + 5 * 60_000 ? now : new Date(parsed);
  const date = at.toISOString().slice(0, 10);
  const idKey = voicenotesIdKey(id);
  // Quoted in the YAML, so an id cannot add frontmatter keys.
  const safeId = voicenotesSafeId(id);
  const clamped = transcript.length > VOICENOTES_TRANSCRIPT_MAX
    ? clampUnits(transcript, VOICENOTES_TRANSCRIPT_MAX) + TRUNCATED
    : transcript;
  const markdown = `---\ndate: ${date}\nvoicenotes_id: "${safeId}"\n---\n# ${title}\n\n${clamped}`;
  return {
    kind: "page",
    page: {
      event: event as VoicenotesPage["event"],
      recordingId: id,
      idKey,
      date,
      slug: `${VOICENOTES_SLUG_PREFIX}${date}-${idKey}`,
      title,
      markdown,
      eventAt: at.toISOString(),
      eventRank: event === "recording.updated" ? 1 : 0,
    },
  };
}

/**
 * What a meeting is: a recording VoiceNotes sent, a transcript a connector
 * wrote (Teams, Fireflies), or a page written by hand with type `meeting`.
 *
 * Worked out from the page, never stored: no page changes its type, address or
 * history for it. A question of display and filtering only. Who may read a
 * page, how long it is kept and what a model may read of it are decided
 * elsewhere, by where the page came from, and must not ask this file.
 */
import { VOICENOTES_SLUG_PREFIX } from "./webhooks/voicenotes-map.ts";

/** `meeting`: meetings only; `other`: every page that is not one. */
export const PAGE_KINDS = ["meeting", "other"] as const;
export type PageKind = (typeof PAGE_KINDS)[number];
export const isPageKind = (v: unknown): v is PageKind => (PAGE_KINDS as readonly unknown[]).includes(v);

/** What records a meeting: each service by the name its pages carry, and `hand` for a page a person wrote. */
export const MEETING_RECORDERS = ["voicenotes", "teams_transcripts", "fireflies", "hand"] as const;
export type MeetingRecorder = (typeof MEETING_RECORDERS)[number];
export const isMeetingRecorder = (v: unknown): v is MeetingRecorder => (MEETING_RECORDERS as readonly unknown[]).includes(v);

/** SQL: page `p` is a meeting. A long transcript is one meeting, its first page; the `/part-NNN` pages belong to it. */
export const meetingPageSql = (p: string): string =>
  `(COALESCE(${p}.type, '') = 'meeting' OR ${p}.slug LIKE '${VOICENOTES_SLUG_PREFIX}%'
    OR (COALESCE(${p}.type, '') = 'connector-meeting' AND ${p}.slug !~ '/part-[0-9]{3,}$'))`;

export const pageKindFilterSql = (p: string, kind: PageKind): string => `${kind === "other" ? "NOT " : ""}${meetingPageSql(p)}`;

/** SQL: `text` as a time when it is a date, else null. A page's header is what its writer put there, so a bad date must not fail the list. */
const timeSql = (text: string): string =>
  `CASE WHEN ${text} ~ '^(19|20)[0-9]{2}-[0-9]{2}-[0-9]{2}([T ][0-9:.]+(Z|[+-][0-9:]+)?)?$' AND pg_input_is_valid(${text}, 'timestamptz') THEN (${text})::timestamptz END`;

/**
 * SQL: when meeting `p` took place. VoiceNotes sends no start time, and an edit
 * days later moves its event time, so a recording's is the earlier of that and
 * the page's own.
 */
export const meetingAtSql = (p: string): string =>
  `COALESCE(${timeSql(`${p}.compiled_truth->>'occurred_at'`)},
     CASE WHEN ${p}.slug LIKE '${VOICENOTES_SLUG_PREFIX}%' THEN LEAST(${timeSql(`${p}.compiled_truth->>'voicenotes_event_at'`)}, ${p}.created_at) END,
     ${timeSql(`${p}.compiled_truth->>'date'`)}, ${timeSql(`substring(${p}.slug FROM '[0-9]{4}-[0-9]{2}-[0-9]{2}')`)}, ${p}.created_at)`;

/** SQL: the service that recorded meeting `p`; null for one written by hand. */
export const recordedBySql = (p: string): string =>
  `CASE WHEN ${p}.slug LIKE '${VOICENOTES_SLUG_PREFIX}%' THEN 'voicenotes' WHEN ${p}.type = 'connector-meeting' THEN left(${p}.compiled_truth->>'connector', 64) END`;

/** SQL: page `p` is a meeting that `by` recorded. */
export const recorderFilterSql = (p: string, by: MeetingRecorder): string =>
  `${meetingPageSql(p)} AND ${recordedBySql(p)} ${by === "hand" ? "IS NULL" : `= '${by}'`}`;

/**
 * What a meeting is: a recording VoiceNotes sent, a transcript a connector
 * wrote (Teams, Fireflies), or a page written by hand with type `meeting`.
 *
 * Worked out from the page, never stored: no page changes its type, address or
 * history for it. A question of display and filtering only. Who may read a
 * page, how long it is kept and what a model may read of it are decided
 * elsewhere, by where the page came from, and must not ask this file.
 */
import { andFolderPage } from "./folder-access.ts";
import { dateTextSql, voicenotesFirstSql, voicenotesPageSql } from "./webhooks/voicenotes-map.ts";

/** `meeting`: meetings only; `other`: every page that is not one. */
export const PAGE_KINDS = ["meeting", "other"] as const;
export type PageKind = (typeof PAGE_KINDS)[number];
export const isPageKind = (v: unknown): v is PageKind => (PAGE_KINDS as readonly unknown[]).includes(v);

/** The groups Home counts pages in beside the meetings, and the types each holds; `notes` is every page in no other group. The panel counts by the same list (admin/src/lib/page-types.ts). */
const GROUP_TYPES = { files: ["connector-file"], emails: ["connector-mail", "email"], calendar: ["connector-calendar", "event"], chats: ["connector-chat", "conversation"] } as const;
export const PAGE_GROUPS = ["files", "emails", "calendar", "chats", "notes"] as const;
export type PageGroup = (typeof PAGE_GROUPS)[number];
export const isPageGroup = (v: unknown): v is PageGroup => (PAGE_GROUPS as readonly unknown[]).includes(v);

/** What records a meeting: each service by the name its pages carry, and `hand` for a page a person wrote. */
export const MEETING_RECORDERS = ["voicenotes", "teams_transcripts", "fireflies", "hand"] as const;
export type MeetingRecorder = (typeof MEETING_RECORDERS)[number];
export const isMeetingRecorder = (v: unknown): v is MeetingRecorder => (MEETING_RECORDERS as readonly unknown[]).includes(v);

/** SQL: page `p` is a meeting. A long transcript is one meeting, its first page; the `/part-NNN` pages belong to it. */
export const meetingPageSql = (p: string): string =>
  `(COALESCE(${p}.type, '') = 'meeting' OR ${voicenotesPageSql(p)}
    OR (COALESCE(${p}.type, '') = 'connector-meeting' AND ${p}.slug !~ '/part-[0-9]{3,}$'))`;

/** SQL: page `p` is in `group`; a page without a type is among the notes, and a meeting in none. */
export const pageGroupFilterSql = (p: string, group: PageGroup): string => {
  const types = group === "notes" ? Object.values(GROUP_TYPES).flat() : GROUP_TYPES[group];
  return `(NOT ${meetingPageSql(p)} AND COALESCE(${p}.type, '') ${group === "notes" ? "NOT " : ""}IN (${types.map((t) => `'${t}'`).join(", ")}))`;
};

export const pageKindFilterSql = (p: string, kind: PageKind): string => `${kind === "other" ? "NOT " : ""}${meetingPageSql(p)}`;

/**
 * SQL: page `p` answers a search for `kind`. The later pages of a split transcript hold a meeting's words, so a search
 * reads them as one while its first page is there: a sync that stopped halfway leaves parts of no meeting.
 */
export const searchKindSql = (p: string, kind: PageKind): string =>
  // scope: upstream `p` is a page the caller may read; a first page closed to them counts as not there
  `${kind === "other" ? "NOT " : ""}(${meetingPageSql(p)} OR (COALESCE(${p}.type, '') = 'connector-meeting' AND EXISTS (
     SELECT 1 FROM pages mp WHERE mp.slug = ${p}.compiled_truth->>'part_of' AND mp.source_id = ${p}.source_id AND mp.type = 'connector-meeting' AND mp.deleted_at IS NULL${andFolderPage("mp.slug")})))`;

/** SQL: fact `f` answers a search for `kind`, by the pages it was taken from. One taken from no page is not from a meeting. */
export const factKindSql = (f: string, kind: PageKind): string =>
  // scope: upstream `f` is a fact the caller may read; only the kind of its pages is asked, nothing of them is returned
  `${kind === "other" ? "NOT " : ""}EXISTS (SELECT 1 FROM pages kp WHERE kp.slug IN (SELECT memrain_fact_pages(${f}.id)) AND ${searchKindSql("kp", "meeting")})`;

/** SQL: `text` as a time; null for a day without one. */
const timeSql = (text: string): string => `(CASE WHEN length(${text}) > 10 THEN ${dateTextSql(text)} END)::timestamptz`;

/** SQL text: when meeting `p` took place, as its page says it: a time, or a day that is that day in every time zone. */
const heldSql = (p: string): string =>
  `COALESCE(${dateTextSql(`${p}.compiled_truth->>'occurred_at'`)}, CASE WHEN ${voicenotesPageSql(p)} THEN ${voicenotesFirstSql(p)} END,
     ${dateTextSql(`${p}.compiled_truth->>'date'`)}, ${dateTextSql(`substring(${p}.slug FROM '[0-9]{4}-[0-9]{2}-[0-9]{2}')`)}, ${p}.created_at::text)`;

/** SQL: when meeting `p` took place, to sort by. */
export const meetingAtSql = (p: string): string => `(${heldSql(p)})::timestamptz`;

/** SQL: the same to compare with another meeting; null when only the day is known, which is no time of that day. */
export const meetingStartSql = (p: string): string => `(CASE WHEN length(${heldSql(p)}) > 10 THEN ${heldSql(p)} END)::timestamptz`;

/** SQL text: the same to show, a day without a time as `YYYY-MM-DD`. */
export const heldAtSql = (p: string): string =>
  `CASE WHEN length(${heldSql(p)}) = 10 THEN ${heldSql(p)} ELSE ${meetingAtSql(p)}::text END`;

/** SQL: when meeting `p` ended; null when its recorder did not say. A transcript without an end carries its start as the last activity, and VoiceNotes sends no end at all. */
export const meetingEndSql = (p: string): string =>
  `CASE WHEN ${timeSql(`${p}.compiled_truth->>'last_activity_at'`)} > ${timeSql(`${p}.compiled_truth->>'occurred_at'`)} THEN ${timeSql(`${p}.compiled_truth->>'last_activity_at'`)} END`;

/** SQL: the service that recorded meeting `p`; null for one written by hand. */
export const recordedBySql = (p: string): string =>
  `CASE WHEN ${voicenotesPageSql(p)} THEN 'voicenotes' WHEN ${p}.type = 'connector-meeting' THEN left(${p}.compiled_truth->>'connector', 64) END`;

/** SQL: page `p` is a meeting that `by` recorded. */
export const recorderFilterSql = (p: string, by: MeetingRecorder): string =>
  `${meetingPageSql(p)} AND ${recordedBySql(p)} ${by === "hand" ? "IS NULL" : `= '${by}'`}`;

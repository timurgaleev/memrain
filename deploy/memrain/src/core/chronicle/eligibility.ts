/**
 * Chronicle-extract eligibility. A page is chronicle-eligible (auto-emits
 * timeline events) only when it is conversation-shape, NOT dream/synth
 * generated, and NOT a diary or event page. Diary interiority is NEVER mined
 * into events (a privacy invariant — it is kept verbatim, never re-derived);
 * event pages are already the output, so re-mining them would loop.
 */

import { isSynthesizedPageSlug } from "../page-index.ts";
import { CONNECTOR_PAGE_TYPES } from "../connectors/render.ts";

const CONNECTOR_CALENDAR_TYPE = CONNECTOR_PAGE_TYPES.calendar;

export type ChronicleEligibility = { ok: true } | { ok: false; reason: string };

export const ELIGIBLE_TYPES = ["meeting", "conversation", "calendar-event"];
// Directory rescue: a meetings/… page that frontmatter-typed itself 'note' is
// still conversation-shape. life/diary is excluded explicitly below.
export const RESCUE_SLUG_PREFIXES = [
  "meetings/",
  "conversations/",
  "cal/",
  "calendar/",
  // The owner's VoiceNotes recordings (webhooks/voicenotes-job.ts). A member's
  // live under voicenotes/m-<id>/ and are refused below.
  "voicenotes/",
];
const MEMBER_RECORDING_PREFIX = "voicenotes/m-";
const MIN_BODY_CHARS = 80;

export function isChronicleEligible(input: {
  type: string;
  slug: string;
  body?: string;
  dreamGenerated?: boolean;
}): ChronicleEligibility {
  const { type, slug } = input;
  if (isSynthesizedPageSlug(slug)) return { ok: false, reason: "synthesized_page" };
  if (input.dreamGenerated === true) return { ok: false, reason: "dream_generated" };
  // Diary: never extract events from private interiority. Event: anti-loop.
  if (type === "diary" || type === "journal" || slug.startsWith("life/diary/")) {
    return { ok: false, reason: "diary_excluded" };
  }
  if (type === "event" || slug.startsWith("life/events/")) {
    return { ok: false, reason: "event_self" };
  }
  if (slug.startsWith("wiki/agents/")) return { ok: false, reason: "subagent_scratch" };
  // A member's recordings are hers: never mined into the owner's chronicle, not even by the backfill sweep.
  if (slug.startsWith(MEMBER_RECORDING_PREFIX)) return { ok: false, reason: "member_recording" };
  // A connector calendar page already gets its chronicle row from the sync,
  // without a model (connectors/enrich-deterministic.ts).
  if (type === CONNECTOR_CALENDAR_TYPE) return { ok: false, reason: "connector_page" };
  const bodyOk = (input.body?.length ?? MIN_BODY_CHARS) >= MIN_BODY_CHARS;
  if (!bodyOk) return { ok: false, reason: "too_short" };
  const typeOk = ELIGIBLE_TYPES.includes(type);
  const slugOk = RESCUE_SLUG_PREFIXES.some((p) => slug.startsWith(p));
  if (!typeOk && !slugOk) return { ok: false, reason: `kind:${type}` };
  return { ok: true };
}

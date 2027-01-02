// What waits for your yes or no, and what an answer did, for To review. No DOM or React, so the root test runner can load it.

export interface WriteGateHold {
  id: number;
  source_id: string;
  document_id: string;
  target_ref: string;
  origin: "external" | "agent";
  families: string[];
  detector_version: string;
  excerpt: string;
  /** Set when the text belongs to somebody else and was left out. */
  withheld?: string;
  created_at: string;
  decision: "approved" | "rejected" | "superseded" | null;
  decided_at: string | null;
  decided_by: string | null;
  current: boolean;
}

export type HoldDecisionStatus = "approved" | "rejected" | "stale" | "already_decided" | "not_found";

/** What a write-gate decision did, in one sentence. */
export function decisionMessage(status: HoldDecisionStatus): string {
  switch (status) {
    case "approved": return "Saved: the document is released into search, still marked as outside text.";
    case "rejected": return "Kept out: the document stays hidden from search.";
    case "stale": return "The document changed since it was held, so nothing was released. The new text is assessed on its own.";
    case "already_decided": return "Someone already decided this one.";
    case "not_found": return "This item no longer exists.";
  }
}

/** A fact, take or timeline entry the write gate held instead of storing. */
export interface WriteGateRowHold {
  id: number;
  kind: "fact" | "take" | "timeline";
  source_id: string;
  slug: string;
  origin: "external" | "agent";
  families: string[];
  payload: Record<string, unknown>;
  /** Set when the text belongs to somebody else and was left out. */
  withheld?: string;
  status: "held" | "released" | "dropped";
  seen_count: number;
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
  /** The row a yes stored; null when it stored nothing. */
  released_target_id?: string | null;
}

export type RowHoldDecisionStatus = "released" | "dropped" | "already_decided" | "not_found";

/** Why a yes to a held row stored nothing. */
export const NOTHING_STORED = "Nothing was stored: its page changed since, or the same entry is already there.";

/** What a held-row decision did, in one sentence; `target`: the row it stored. */
export function rowDecisionMessage(status: RowHoldDecisionStatus, target?: string | null): string {
  switch (status) {
    case "released": return target === null ? NOTHING_STORED : "Saved as written, still marked as text to be careful with.";
    case "dropped": return "Kept out: it never reaches your memory.";
    case "already_decided": return "Someone already decided this entry.";
    case "not_found": return "This item no longer exists.";
  }
}

/** A person named in your mail or chats who has no page yet (GET /admin/api/review/people). */
export interface PersonCandidate { slug: string; name: string; mentions: number }
export interface PeopleReview {
  enabled: boolean;
  /** Why no page can be written now, even for someone approved; null when nothing stands in the way. */
  blocked: "no_source" | "daily_limit" | null;
  people: PersonCandidate[];
  next_cursor: string | null;
  /** The list was counted anew since the page before: load it from the start. */
  expired?: true;
}

export type PersonDecisionStatus = "approved" | "rejected" | "already_decided" | "has_page" | "not_found";

/** What an answer about a person did, in one or two sentences. */
export function personDecisionMessage(status: PersonDecisionStatus, blocked: PeopleReview["blocked"] = null): string {
  switch (status) {
    case "approved":
      return blocked === "no_source" ? "Approved, but no page can be written yet: choose the source to save them in first."
        : blocked === "daily_limit" ? "Approved. Today's money for these pages is used up, so the page waits for another day."
        : "Approved for upkeep.";
    case "rejected": return "No page: Memrain will not ask about this person again.";
    case "already_decided": return "This person was already decided, so nothing was changed. The list is up to date now.";
    case "has_page": return "This person has a page by now, so nothing was changed. The list is up to date now.";
    case "not_found": return "This person is no longer on the list, so nothing was changed. The list is up to date now.";
  }
}

/** Two links of one page that can hardly both hold (GET /admin/api/review/links). */
export interface LinkConflict { id: number; subject_slug: string; link_type: string; a_slug: string; b_slug: string; confidence: number; created_at: string }
/** Two statements that disagree (GET /admin/api/review/conflicts). */
export interface StatementSide { kind: "fact" | "take" | "page"; ref: string; text: string; about: string | null; page: string | null; from: string | null }
export interface StatementConflict { id: number; source_id: string; axis: string; created_at: string; a: StatementSide; b: StatementSide }
export interface StatementsReview { conflicts: StatementConflict[]; total: number }
/** What the background runs wrote in the last week (GET …/review/night). */
export interface NightItem {
  id: number;
  kind: "fact_added" | "conflict_settled" | "take_proposed" | "page_filled" | "night_page" | "promise_found";
  source_id: string;
  happened_at: string;
  subject: string | null;
  summary: string;
  opens: number;
  /** `version`: the one shown, sent back with Undo. */
  target: { part?: string; version?: number; older?: string; newer?: string; from?: string };
}
export interface NightList { items: NightItem[]; total: number }
export interface NightAnswer { outcome: string; detail?: string }
export type AnswerNight = (id: number, action: "keep" | "undo", version?: number) => Promise<{ results: NightAnswer[] }>;
export interface SavedQuestion { slug: string; question: string; pinned: boolean; answered: boolean; removed: boolean; answered_at: string | null; quiet: boolean }
export interface SavedQuestionList { on: boolean; can_add: boolean; per_night: number; max: number; questions: SavedQuestion[]; waiting?: string[] }
export type QuestionAction = "add" | "remove" | "refresh" | "keep" | "release";
export interface LinksReview { enabled: boolean; links: LinkConflict[] }

/** A lower-tier write that would have replaced or forgotten a more trusted fact or value. */
export interface TrustProposal {
  id: number;
  /** `forget`: a less trusted credential asked to forget the fact; there is no new fact. */
  action: "supersede_fact" | "forget";
  guard: "conflict" | "replaces" | "ontology" | "remote_forget" | "page_row";
  source_id: string;
  entity_slug: string | null;
  dimension: string | null;
  /** Null when the proposal names a row of a page's table. */
  target_id: number | null;
  related_id: number | null;
  /** The table that row is in; null for a fact on its own. */
  fence: "facts" | "takes" | null;
  old_tier: string;
  new_tier: string;
  old_fact: string | null;
  new_fact: string | null;
  /** Accepting ends the fact or opinion, whatever the text says. */
  removes: boolean;
  /** What else accepting changes: the row's other fields. */
  changes: Array<{ field: string; from: string | null; to: string | null }>;
  /** A pending forget: the other copies that go with the fact. Null when it goes alone, or when the text is left out. */
  copies: number | null;
  /** False for a fact replaced since: accepting a forget then only keeps it from coming back. */
  in_use: boolean;
  /** Set when the text belongs to somebody else and is left out. */
  withheld?: string;
  status: "pending" | "accepted" | "rejected" | "stale";
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

const FIELD_LABEL: Record<string, string> = {
  active: "In use", kind: "Kind", confidence: "How sure", weight: "How sure", notability: "Importance", visibility: "Who may see it", holder: "Whose opinion",
  source: "Source", validFrom: "True since", sinceDate: "Held since", validUntil: "Ends on", untilDate: "Ends on",
  claimMetric: "Measure", claimValue: "Value", claimUnit: "Unit", claimPeriod: "Period", eventType: "Kind of event",
  resolvedAt: "Settled on", resolvedQuality: "How it turned out", resolvedOutcome: "Came true", resolvedEvidence: "Evidence", resolvedValue: "Final value", resolvedUnit: "Unit of the final value", resolvedBy: "Settled by",
};

/** A changed field as a person reads it: "Ends on: not set, then 2026-01-31". */
export function changeText({ field, from, to }: TrustProposal["changes"][number]): { label: string; from: string; to: string } {
  const say = (v: string | null) => v === null || v === "" ? "not set" : v === "true" ? "yes" : v === "false" ? "no" : v;
  return { label: FIELD_LABEL[field] ?? field, from: say(from), to: say(to) };
}

/** What each answer to a waiting proposal does, in the reader's words. */
export function trustMeans(p: TrustProposal): { accept: string; keep: string } {
  const thing = p.fence === "takes" ? "opinion" : "fact";
  const nothing = "If you keep the current one, nothing changes.";
  if (p.action === "forget") {
    if (p.dimension !== null) return { accept: "If you accept, Memrain forgets this fact.", keep: nothing };
    const all = "all matching copies, including any added before you accept, and does not take it in again in this folder.";
    const now = p.withheld || !p.copies ? "" : p.copies === 1 ? " There is 1 other copy now." : ` There are ${p.copies} other copies now.`;
    return {
      accept: (p.in_use
        ? `If you accept, Memrain forgets this fact and ${all}`
        : `This fact is already out of use. If you accept, Memrain forgets ${all}`) + now,
      keep: nothing,
    };
  }
  if (p.guard === "page_row") {
    return {
      accept: p.removes
        ? `If you accept, the ${thing} is crossed out on its page and no longer used. The page keeps it, struck through, as your own entry.`
        : `If you accept, the page gets the change as your own entry.`,
      keep: nothing,
    };
  }
  if (p.guard === "ontology") {
    return {
      accept: "If you accept, the proposed fact becomes the current one. The one you have now stays in the history, with an end date.",
      keep: "If you keep the current one, the proposed fact goes out of use.",
    };
  }
  return {
    accept: "If you accept, the proposed fact replaces the current one, which goes out of use.",
    keep: "If you keep the current one, the proposed fact goes out of use. Until you choose, both are found.",
  };
}

export type TrustDecisionStatus = "accepted" | "rejected" | "stale" | "already_decided" | "not_found";

/** What a trust-proposal decision did, in one sentence. */
export function trustDecisionMessage(status: TrustDecisionStatus): string {
  switch (status) {
    case "accepted": return "Accepted: the change it asked for is applied.";
    case "rejected": return "Kept: the current one stays.";
    case "stale": return "What it names changed since, so nothing was applied.";
    case "already_decided": return "Someone already decided this one.";
    case "not_found": return "This item no longer exists.";
  }
}

/** The held entry's main text and its detail, whatever its kind. */
export function rowHoldText(h: WriteGateRowHold): { text: string; detail: string } {
  const s = (k: string) => (typeof h.payload[k] === "string" ? h.payload[k] as string : "");
  return { text: s("fact") || s("claim_text") || s("event"), detail: s("detail") || s("context") };
}

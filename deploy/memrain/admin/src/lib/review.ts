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
}

export type RowHoldDecisionStatus = "released" | "dropped" | "already_decided" | "not_found";

/** What a held-row decision did, in one sentence. */
export function rowDecisionMessage(status: RowHoldDecisionStatus): string {
  switch (status) {
    case "released": return "Saved as written, still marked as text to be careful with.";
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
  old_tier: string;
  new_tier: string;
  old_fact: string | null;
  new_fact: string | null;
  /** Set when the text belongs to somebody else and is left out. */
  withheld?: string;
  status: "pending" | "accepted" | "rejected" | "stale";
  created_at: string;
  decided_at: string | null;
  decided_by: string | null;
}

export type TrustDecisionStatus = "accepted" | "rejected" | "stale" | "already_decided" | "not_found";

/** What a trust-proposal decision did, in one sentence. */
export function trustDecisionMessage(status: TrustDecisionStatus): string {
  switch (status) {
    case "accepted": return "Accepted: the change it asked for is applied.";
    case "rejected": return "Kept: the more trusted fact stays.";
    case "stale": return "A fact it names changed since, so nothing was applied.";
    case "already_decided": return "Someone already decided this one.";
    case "not_found": return "This item no longer exists.";
  }
}

/** The held entry's main text and its detail, whatever its kind. */
export function rowHoldText(h: WriteGateRowHold): { text: string; detail: string } {
  const s = (k: string) => (typeof h.payload[k] === "string" ? h.payload[k] as string : "");
  return { text: s("fact") || s("claim_text") || s("event"), detail: s("detail") || s("context") };
}

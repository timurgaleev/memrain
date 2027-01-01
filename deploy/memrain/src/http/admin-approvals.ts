/**
 * Admin routes for the write gate's hold queues (the Approvals page): list the
 * documents the gate held and approve or reject one; list the facts, takes and
 * timeline entries it held and release or drop one; list the trust proposals
 * (a lower-tier write that would replace a more trusted fact) and accept or
 * reject one; list the people found in the owner's mail and chats and say yes
 * or no to a page about each; list statements and links that cannot both hold
 * and mark a pair as reviewed; what the night wrote, and the saved questions.
 *
 * Dispatched from handleAdminApi after its gates (admin session, same-origin
 * on writes, post-enroll cooldown). A hold's excerpt is outside text: it goes
 * back as data for the page to show as plain text, never as markup.
 */
import { chatOwnerAccess } from "../core/chat/chat-access.ts";
import { OPERATOR_CHAT_OWNER } from "../core/chat/store.ts";
import { conflictsToReview, countConflicts, markBothRight, type ConflictReader } from "../core/conflict-review.ts";
import type { Engine } from "../core/engine/interface.ts";
import type { Storage } from "../core/storage.ts";
import { decideWriteGateHold, listWriteGateHolds, type WriteGateDecisionStatus } from "../core/write-gate-holds.ts";
import { countRowHolds, dropRowHold, listRowHolds, releaseRowHold, type RowHoldDecisionStatus } from "../core/write-gate-row-holds.ts";
import { learnedNoteSources } from "../core/cycle/learned-note.ts";
import { dismissEdgeContradiction, edgeContradictionsEnabled, listEdgeContradictions } from "../core/synthesis/edge-contradictions.ts";
import { decidePeopleCandidate, peopleCandidatesPage, peopleSynthBlocked, peopleSynthEnabled, type PersonDecisionStatus } from "../core/synthesis/people.ts";
import { readMemberSources, runWithIsolation } from "../core/member-isolation.ts";
import { ownerMemberId } from "../core/brain-owner.ts";
import { ownersPrivateSources, peopleSourceProblem } from "../core/owner-only.ts";
import { savedQuestions } from "./saved-questions.ts";
import { writtenOvernight } from "./written-overnight.ts";
import { decideTrustProposal, trustProposalsPage, type TrustDecisionStatus } from "../core/trust-proposals.ts";

/** The hold family of a member's request to share one of its private facts (made in Pro; a Pro database may still hold some). */
const MEMBER_SHARE_FAMILY = "member_share";

const DECIDED_BY = "admin";
/** As many as the other lists on this page send at once. */
const REVIEW_LIMIT = 200;
const STATUS_HTTP: Record<WriteGateDecisionStatus, number> = {
  approved: 200,
  rejected: 200,
  stale: 200,
  already_decided: 409,
  not_found: 404,
};

const ROW_STATUS_HTTP: Record<RowHoldDecisionStatus, number> = {
  released: 200,
  dropped: 200,
  already_decided: 409,
  not_found: 404,
};

const TRUST_STATUS_HTTP: Record<TrustDecisionStatus, number> = {
  accepted: 200,
  rejected: 200,
  stale: 200,
  already_decided: 409,
  not_found: 404,
};

const PERSON_STATUS_HTTP: Record<PersonDecisionStatus, number> = {
  approved: 200,
  rejected: 200,
  already_decided: 409,
  has_page: 409,
  not_found: 404,
};

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/**
 * The members' personal sources the admin panel does not read on a team brain
 * (core/member-isolation.ts): a held write there is listed and decidable, but
 * its text is withheld. Empty elsewhere, and with access.owner_reads_members on.
 */
async function panelClosedSources(engine: Engine): Promise<Set<string>> {
  const access = await chatOwnerAccess(engine, OPERATOR_CHAT_OWNER);
  return new Set(access.isolation?.closed ?? []);
}

/** The pairs of statements the owner answers, as the panel reads them. A source somebody else holds (a Pro database) is left out. */
async function asOwnersConflicts<T>(engine: Engine, fn: (reader: ConflictReader) => Promise<T>): Promise<T> {
  const access = await chatOwnerAccess(engine, OPERATOR_CHAT_OWNER);
  const owner = await ownerMemberId(engine);
  const others = [...(await readMemberSources(engine, true)).holders].filter(([, holder]) => holder !== owner).map(([source]) => source);
  return runWithIsolation(access.isolation, access.folder, () => fn({ held: { except: others }, owner: true }));
}

export async function handleAdminApprovals(req: Request, url: URL, storage: Storage): Promise<Response | null> {
  const engine = storage.engine();
  const p = url.pathname;
  if (p === "/admin/api/write-gate/holds" && req.method === "GET") {
    const status = url.searchParams.get("status") ?? "open";
    if (status !== "open" && status !== "all") return json({ error: "status must be open or all" }, 400);
    const closed = await panelClosedSources(engine);
    return json({ holds: (await listWriteGateHolds(engine, { status })).map((h) =>
      closed.has(h.source_id) ? { ...h, excerpt: "", withheld: "member_personal_source" } : h) });
  }

  if (p === "/admin/api/write-gate/rows" && req.method === "GET") {
    const status = url.searchParams.get("status") ?? "held";
    if (status !== "held" && status !== "all") return json({ error: "status must be held or all" }, 400);
    const query = url.searchParams.get("q")?.trim().slice(0, 200) ?? "";
    const limit = Number(url.searchParams.get("limit") ?? REVIEW_LIMIT);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return json({ error: "limit must be a whole number from 1 to 500" }, 400);
    const cursor = url.searchParams.get("cursor");
    if (cursor !== null && !/^\d{1,15}$/.test(cursor)) return json({ error: "invalid cursor" }, 400);
    const closed = await panelClosedSources(engine);
    // A search could guess at the text withheld below, so it leaves those rows out.
    const only = { status, ...(query === "" ? {} : { query, exceptSources: [...closed] }) } as const;
    const rows = await listRowHolds(engine, { ...only, limit: limit + 1, ...(cursor === null ? {} : { before: Number(cursor) }) });
    const holds = rows.slice(0, limit);
    // A member's own share request is shown whole: the member asked the owner to read it.
    return json({
      holds: holds.map((h) =>
        closed.has(h.source_id) && !h.families.includes(MEMBER_SHARE_FAMILY) ? { ...h, payload: {}, withheld: "member_personal_source" } : h),
      total: await countRowHolds(engine, only),
      next_cursor: rows.length > limit ? String(holds.at(-1)!.id) : null,
    });
  }
  if (p === "/admin/api/trust/proposals" && req.method === "GET") {
    const status = url.searchParams.get("status") ?? "pending";
    if (status !== "pending" && status !== "all") return json({ error: "status must be pending or all" }, 400);
    const limit = Number(url.searchParams.get("limit") ?? REVIEW_LIMIT);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return json({ error: "limit must be a whole number from 1 to 500" }, 400);
    const cursor = url.searchParams.get("cursor");
    if (cursor !== null && !/^\d{1,15}$/.test(cursor)) return json({ error: "invalid cursor" }, 400);
    const closed = await panelClosedSources(engine);
    const { proposals, next } = await trustProposalsPage(engine, {
      status, limit, after: Number(cursor ?? 0), query: url.searchParams.get("q")?.slice(0, 200) ?? "", withheldSources: [...closed],
    });
    return json({
      // `removes` stays: like `action`, it says what is asked, not what the text says.
      proposals: proposals.map((t) =>
        closed.has(t.source_id) ? { ...t, old_fact: null, new_fact: null, changes: [], copies: null, withheld: "member_personal_source" } : t),
      next_cursor: next === null ? null : String(next),
    });
  }
  const proposal = /^\/admin\/api\/trust\/proposals\/([^/]+)\/decide$/.exec(p);
  if (proposal && req.method === "POST") {
    const id = Number(proposal[1]);
    if (!/^\d{1,15}$/.test(proposal[1]!) || !Number.isSafeInteger(id)) return json({ error: "invalid proposal id" }, 400);
    let decision: unknown;
    try {
      decision = ((await req.json()) as { decision?: unknown } | null)?.decision;
    } catch {
      return json({ error: "invalid JSON body" }, 400);
    }
    if (decision !== "accept" && decision !== "reject") return json({ error: "decision must be accept or reject" }, 400);
    const r = await decideTrustProposal(engine, id, decision, DECIDED_BY);
    return json(r, TRUST_STATUS_HTTP[r.status]);
  }

  const row = /^\/admin\/api\/write-gate\/rows\/([^/]+)\/decide$/.exec(p);
  if (row && req.method === "POST") {
    const id = Number(row[1]);
    if (!/^\d{1,15}$/.test(row[1]!) || !Number.isSafeInteger(id)) return json({ error: "invalid hold id" }, 400);
    let decision: unknown;
    try {
      decision = ((await req.json()) as { decision?: unknown } | null)?.decision;
    } catch {
      return json({ error: "invalid JSON body" }, 400);
    }
    if (decision !== "release" && decision !== "drop") return json({ error: "decision must be release or drop" }, 400);
    const r = decision === "release" ? await releaseRowHold(storage, id, DECIDED_BY) : await dropRowHold(engine, id, DECIDED_BY);
    return json(r, ROW_STATUS_HTTP[r.status]);
  }

  // Both lists read only the owner's own sources (ownerSourceSql in core/synthesis).
  if (p === "/admin/api/review/people" && req.method === "GET") {
    if (!peopleSynthEnabled()) return json({ enabled: false, blocked: null, people: [], next_cursor: null });
    const limit = Number(url.searchParams.get("limit") ?? 50);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return json({ error: "limit must be a whole number from 1 to 500" }, 400);
    const page = await peopleCandidatesPage(engine, {
      limit, cursor: url.searchParams.get("cursor"), query: url.searchParams.get("q")?.slice(0, 200),
    });
    return json({ enabled: true, blocked: await peopleSynthBlocked(engine), ...page });
  }
  // What "Save them in" offers, also while the feature is off: the place is chosen before it goes on.
  // `now` is the one stored: what is wrong with it, if anything.
  if (p === "/admin/api/review/people/sources" && req.method === "GET") {
    return json({ sources: await ownersPrivateSources(engine), problem: await peopleSourceProblem(engine, url.searchParams.get("now") ?? "") });
  }
  if (p === "/admin/api/review/people/decide" && req.method === "POST") {
    const body = await req.json().catch(() => null) as { slug?: unknown; decision?: unknown } | null;
    const slug = body?.slug;
    if (typeof slug !== "string" || !/^people\/./.test(slug) || slug.length > 200) return json({ error: "slug must name a person" }, 400);
    if (body?.decision !== "approve" && body?.decision !== "reject") return json({ error: "decision must be approve or reject" }, 400);
    const status = await decidePeopleCandidate(engine, slug, body.decision === "approve" ? "approved" : "rejected");
    return json({ status, ...(status === "approved" ? { blocked: await peopleSynthBlocked(engine) } : {}) }, PERSON_STATUS_HTTP[status]);
  }
  if (p === "/admin/api/review/conflicts" && req.method === "GET") {
    return json(await asOwnersConflicts(engine, async (reader) => ({
      conflicts: await conflictsToReview(engine, reader, { limit: REVIEW_LIMIT }), total: await countConflicts(engine, reader),
    })));
  }
  const conflict = /^\/admin\/api\/review\/conflicts\/(\d{1,15})\/dismiss$/.exec(p);
  if (conflict && req.method === "POST") {
    return await asOwnersConflicts(engine, (reader) => markBothRight(engine, reader, Number(conflict[1]))) ? json({ status: "dismissed" }) : json({ status: "not_found" }, 404);
  }
  if (p === "/admin/api/review/night" && (req.method === "GET" || req.method === "POST")) {
    const { isolation, folder } = await chatOwnerAccess(engine, OPERATOR_CHAT_OWNER);
    return writtenOvernight(req, storage, { isolation, folder, sources: await learnedNoteSources(engine), principal: "admin-panel" });
  }
  if (p === "/admin/api/review/questions" && (req.method === "GET" || req.method === "POST")) return savedQuestions(req, engine);
  if (p === "/admin/api/review/links" && req.method === "GET") {
    return json({ enabled: edgeContradictionsEnabled(), links: await listEdgeContradictions(engine, REVIEW_LIMIT) });
  }
  const link = /^\/admin\/api\/review\/links\/([^/]+)\/dismiss$/.exec(p);
  if (link && req.method === "POST") {
    const id = Number(link[1]);
    if (!/^\d{1,15}$/.test(link[1]!)) return json({ error: "invalid link id" }, 400);
    return await dismissEdgeContradiction(engine, id) ? json({ status: "dismissed" }) : json({ status: "not_found" }, 404);
  }

  const m = /^\/admin\/api\/write-gate\/holds\/([^/]+)\/decide$/.exec(p);
  if (!m || req.method !== "POST") return null;
  const holdId = Number(m[1]);
  if (!/^\d{1,15}$/.test(m[1]!) || !Number.isSafeInteger(holdId)) return json({ error: "invalid hold id" }, 400);
  let decision: unknown;
  try {
    decision = ((await req.json()) as { decision?: unknown } | null)?.decision;
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }
  if (decision !== "approve" && decision !== "reject") return json({ error: "decision must be approve or reject" }, 400);
  const r = await decideWriteGateHold(engine, { holdId, decision, decidedBy: DECIDED_BY });
  return json(r, STATUS_HTTP[r.status]);
}

import type { ReactNode } from "react";
import { nameOf } from "../lib/collections.ts";
import { fmtAgo, fmtDate } from "../lib/format.ts";
import type { ForgettableFact } from "./ForgetFact.tsx";
import { buildHash } from "../lib/route.ts";
import { changeText, NOTHING_STORED, rowHoldText, trustMeans, type LinkConflict, type StatementConflict, type StatementSide, type TrustProposal, type WriteGateHold, type WriteGateRowHold } from "../lib/review.ts";

// What a waiting item shows above its answers, in To review.
// Held text is outside text: it is rendered as text nodes, never as markup.

/** The last part of a page's path as words: "mail/2026/weekly-update" is "Weekly update". */
export function plainName(slug: string): string {
  const s = (slug.split("/").pop() ?? slug).replaceAll(/[-_]+/g, " ").trim() || slug;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** A page's name from its address; a person's with every name capitalised. */
export const slugTitle = (slug: string) => slug.startsWith("people/") ? plainName(slug).replace(/ \p{Ll}/gu, (c) => c.toUpperCase()) : plainName(slug);

export function ItemHead({ name, path = "", sourceId, at, now, children }: { name: string; path?: string; sourceId?: string; at: string; now: number; children?: ReactNode }) {
  return (
    <div>
      <div className="hold-head">
        <strong className="hold-target">{name}</strong>
        {children}
        <span className="muted small">{fmtAgo(at, now)}</span>
      </div>
      <div className="muted small wrap-anywhere">{sourceId && <>In <span title={sourceId}>{nameOf(new Map(), "source", sourceId)}</span></>}{sourceId && path && " · "}{path && <span className="mono">{path}</span>}</div>
    </div>
  );
}

export const KIND_LABEL: Record<WriteGateRowHold["kind"], string> = { fact: "fact", take: "opinion", timeline: "timeline entry" };
export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Who wrote a held text, in one plain sentence: the reason it waits for the person. */
function heldBecause(origin: string, open: boolean): string {
  const why = origin === "external" ? "This outside text reads like orders to the AI" : "An agent wrote text that reads like orders to the AI";
  return open ? `${why}, so it is kept out of search until you decide.` : `${why}.`;
}

/** A trust tier as the person or kind of writer behind it. */
const TIER_WHO: Record<string, string> = { owner: "you", member: "a person who signs in", agent: "an AI agent", external: "an outside source" };

/** The server leaves out text that belongs to somebody else. */
const WITHHELD = "This text belongs to somebody else, so it is not shown here.";

export function DocumentText({ hold }: { hold: WriteGateHold }) {
  return (
    <>
      <p className="hold-why">{heldBecause(hold.origin, hold.decision === null)}</p>
      <blockquote className="hold-excerpt">{hold.excerpt || (hold.withheld ? WITHHELD : "")}</blockquote>
    </>
  );
}

export const rowName = (h: WriteGateRowHold) => (h.slug ? plainName(h.slug) : cap(KIND_LABEL[h.kind]));

export function RowText({ hold }: { hold: WriteGateRowHold }) {
  const { text, detail } = rowHoldText(hold);
  return (
    <>
      <p className="hold-why">{heldBecause(hold.origin, hold.status === "held")}</p>
      <blockquote className="hold-excerpt">{text || (hold.withheld ? WITHHELD : "")}</blockquote>
      {detail && <blockquote className="hold-excerpt">{detail}</blockquote>}
    </>
  );
}

const DECIDED: Record<NonNullable<WriteGateHold["decision"]>, string> = { approved: "Saved", rejected: "Kept out", superseded: "Replaced by a newer version" };
const TRUST_DECIDED: Record<TrustProposal["status"], string> = { pending: "", accepted: "The change was accepted", rejected: "The current one was kept", stale: "Out of date: it changed since" };

/** What was decided about an item, in a few words. */
export const documentDecided = (h: WriteGateHold) => (h.decision ? DECIDED[h.decision] : "The document changed since it was held");
export const rowDecided = (h: WriteGateRowHold) => (h.status !== "released" ? "Kept out" : h.released_target_id === null ? `${NOTHING_STORED} Decided` : "Saved");
export const trustDecided = (p: TrustProposal) => TRUST_DECIDED[p.status];

export const proposalName = (p: TrustProposal) => `${p.entity_slug ? plainName(p.entity_slug) : `Fact ${p.target_id}`}${p.dimension ? `: ${p.dimension}` : ""}`;

export function TrustText({ proposal: p }: { proposal: TrustProposal }) {
  const tierWho = (tier: string) => TIER_WHO[tier] ?? tier;
  const thing = p.fence === "takes" ? "opinion" : "fact";
  const a = thing === "opinion" ? "an opinion" : "a fact";
  // The words of a decided row on a page are not kept, so nothing is claimed about them.
  const kept = p.withheld !== undefined || p.old_fact !== null || p.new_fact !== null;
  const sameWords = p.old_fact !== null && p.old_fact === p.new_fact;
  const means = p.status === "pending" ? trustMeans(p) : null;
  const verb = p.removes ? "remove" : sameWords || !kept ? "change" : "replace";
  return (
    <>
      <p className="hold-why">{cap(tierWho(p.new_tier))} {p.status === "pending" ? "wants" : "wanted"} to {verb} {a} {tierWho(p.old_tier)} wrote.</p>
      {kept ? (
        <>
          <div className="muted small">Now (written by {tierWho(p.old_tier)})</div>
          <blockquote className="hold-excerpt">{p.old_fact ?? (p.withheld ? WITHHELD : "")}</blockquote>
        </>
      ) : <div className="muted small">The text is not kept after the decision.</div>}
      {kept && !sameWords && (p.new_fact !== null || !p.removes) && (
        <>
          <div className="muted small">Proposed (by {tierWho(p.new_tier)})</div>
          <blockquote className="hold-excerpt">{p.new_fact ?? (p.withheld ? WITHHELD : "")}</blockquote>
        </>
      )}
      {sameWords && !p.removes && <div className="muted small">The text stays the same.{p.changes.length > 0 && " This changes:"}</div>}
      {p.changes.length > 0 && (
        <ul className="hold-changes">
          {p.changes.map((c) => {
            const { label, from, to } = changeText(c);
            return <li key={c.field}><span className="muted">{label}:</span> <del>{from}</del> <span aria-hidden="true">→</span> <ins>{to}</ins></li>;
          })}
        </ul>
      )}
      {p.withheld && p.action !== "forget" && <div className="muted small">Whether its words or details change too is not shown either.</div>}
      {means && <div className="muted small trust-means"><div>{means.accept}</div><div>{means.keep}</div></div>}
    </>
  );
}

export function LinksText({ conflict: l }: { conflict: Pick<LinkConflict, "link_type" | "a_slug" | "b_slug" | "subject_slug"> }) {
  return (
    <p className="hold-why">
      “{l.link_type.replaceAll("_", " ")}” points to both <a href={buildHash({ name: "page", param: l.a_slug })}>{plainName(l.a_slug)}</a> and{" "}
      <a href={buildHash({ name: "page", param: l.b_slug })}>{plainName(l.b_slug)}</a>.{" "}
      <a href={buildHash({ name: "page", param: l.subject_slug })}>Read the page</a>
    </p>
  );
}

/** What two statements that disagree are about. */
export const conflictName = (c: StatementConflict) => { const about = c.a.about ?? c.b.about; return about ? slugTitle(about) : "Two statements"; };

/** Both sides, the older first. A fact can be forgotten on the spot; an opinion or a page is corrected where it was written. */
export function StatementsText({ conflict: c, forget }: { conflict: StatementConflict; forget: (f: ForgettableFact) => ReactNode }) {
  const side = (s: StatementSide) => (
    <div key={`${s.kind}:${s.ref}`} className="conflict-side">
      <blockquote className="hold-excerpt">{s.text}</blockquote>
      <div className="conflict-side-foot muted small">
        <span>
          {s.kind === "take" ? "Opinion" : s.kind === "page" ? "Page" : "Fact"}{s.from && ` from ${fmtDate(s.from)}`}
          {s.page && <>{" · "}<a href={buildHash({ name: "page", param: s.page })}>{plainName(s.page)}</a></>}
        </span>
        {s.kind === "fact" && forget({ id: s.ref, fact: s.text, about: s.about ?? "", page: s.page })}
      </div>
    </div>
  );
  return <>{side(c.a)}{side(c.b)}</>;
}

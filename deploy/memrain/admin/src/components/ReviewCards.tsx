import type { ReactNode } from "react";
import { fmtAgo } from "../lib/format.ts";
import { buildHash } from "../lib/route.ts";
import { rowHoldText, type LinkConflict, type TrustProposal, type WriteGateHold, type WriteGateRowHold } from "../lib/review.ts";

// What a waiting item shows above its answers, in To review.
// Held text is outside text: it is rendered as text nodes, never as markup.

/** The last part of a page's path as words: "mail/2026/weekly-update" is "Weekly update". */
export function plainName(slug: string): string {
  const s = (slug.split("/").pop() ?? slug).replaceAll(/[-_]+/g, " ").trim() || slug;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function ItemHead({ name, path = "", sourceId, at, now, children }: { name: string; path?: string; sourceId?: string; at: string; now: number; children?: ReactNode }) {
  return (
    <div>
      <div className="hold-head">
        <strong className="hold-target">{name}</strong>
        {children}
        <span className="muted small">{fmtAgo(at, now)}</span>
      </div>
      <div className="muted small wrap-anywhere">{sourceId && <>In <span className="mono">{sourceId}</span></>}{sourceId && path && " · "}{path && <span className="mono">{path}</span>}</div>
    </div>
  );
}

export const KIND_LABEL: Record<WriteGateRowHold["kind"], string> = { fact: "fact", take: "opinion", timeline: "timeline entry" };
export const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Who wrote a held text, in one plain sentence: the reason it waits. */
function heldBecause(origin: string): string {
  return origin === "external"
    ? "This outside text reads like orders to the AI, so it is kept out of search until you decide."
    : "An agent wrote text that reads like orders to the AI, so it is kept out of search until you decide.";
}

/** A trust tier as the person or kind of writer behind it. */
const TIER_WHO: Record<string, string> = { owner: "you", member: "a person who signs in", agent: "an AI agent", external: "an outside source" };

/** The server leaves out text that belongs to somebody else. */
const WITHHELD = "This text belongs to somebody else, so it is not shown here.";

export function DocumentText({ hold }: { hold: WriteGateHold }) {
  return (
    <>
      <p className="hold-why">{heldBecause(hold.origin)}</p>
      <blockquote className="hold-excerpt">{hold.excerpt || (hold.withheld ? WITHHELD : "")}</blockquote>
    </>
  );
}

export const rowName = (h: WriteGateRowHold) => (h.slug ? plainName(h.slug) : cap(KIND_LABEL[h.kind]));

export function RowText({ hold }: { hold: WriteGateRowHold }) {
  const { text, detail } = rowHoldText(hold);
  return (
    <>
      <p className="hold-why">{heldBecause(hold.origin)}</p>
      <blockquote className="hold-excerpt">{text || (hold.withheld ? WITHHELD : "")}</blockquote>
      {detail && <blockquote className="hold-excerpt">{detail}</blockquote>}
    </>
  );
}

export const proposalName = (p: TrustProposal) => `${p.entity_slug ? plainName(p.entity_slug) : `Fact ${p.target_id}`}${p.dimension ? `: ${p.dimension}` : ""}`;

export function TrustText({ proposal: p }: { proposal: TrustProposal }) {
  const tierWho = (tier: string) => TIER_WHO[tier] ?? tier;
  return (
    <>
      <p className="hold-why">
        {p.action === "forget"
          ? `${cap(tierWho(p.new_tier))} wants to forget a fact ${tierWho(p.old_tier)} wrote.`
          : `${cap(tierWho(p.new_tier))} wants to replace a fact ${tierWho(p.old_tier)} wrote.`}
      </p>
      <div className="muted small">Now (written by {tierWho(p.old_tier)})</div>
      <blockquote className="hold-excerpt">{p.old_fact ?? (p.withheld ? WITHHELD : "")}</blockquote>
      {p.action === "forget" ? (
        <div className="muted small">Accepting removes this fact.</div>
      ) : (
        <>
          <div className="muted small">Proposed (by {tierWho(p.new_tier)})</div>
          <blockquote className="hold-excerpt">{p.new_fact ?? (p.withheld ? WITHHELD : "")}</blockquote>
        </>
      )}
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

import { useEffect, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { useAsync, useNow } from "../hooks.ts";
import { DecisionQueue } from "../components/DecisionQueue.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { Tabs } from "../components/Tabs.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { fmtAgo } from "../lib/format.ts";
import { parseHash } from "../lib/route.ts";
import {
  decisionMessage, memberShareOf, rowDecisionMessage, rowHoldText, trustDecisionMessage,
  type TrustProposal, type WriteGateHold, type WriteGateRowHold,
} from "../lib/automation.ts";
import { FEATURE_TEXT } from "../lib/feature-text.ts";
import { ItemHead, LinksQueue, PeopleQueue, plainName } from "./ApprovalsReview.tsx";

const VIEWS = ["open", "all"] as const;

const TABS = ["Waiting for you", FEATURE_TEXT["people-pages"].name, FEATURE_TEXT.contradictions.name] as const;
// Features links to the tab that holds what it found: #approvals/people, #approvals/links.
const TAB_PARAMS = [null, "people", "links"];
const tabFromHash = () => Math.max(0, TAB_PARAMS.indexOf(parseHash(window.location.hash).param));

const DECIDED: Record<NonNullable<WriteGateHold["decision"]>, string> = {
  approved: "Approved",
  rejected: "Rejected",
  superseded: "Replaced by a newer version",
};

const KIND_LABEL: Record<WriteGateRowHold["kind"], string> = { fact: "fact", take: "opinion", timeline: "timeline entry" };

/** Who wrote a held text, in one plain sentence: the reason it waits for the owner. */
function heldBecause(origin: string): string {
  return origin === "external"
    ? "This outside text reads like orders to the AI, so it is kept out of search until you decide."
    : "An agent wrote text that reads like orders to the AI, so it is kept out of search until you decide.";
}

/** A trust tier as the person or kind of writer behind it. */
const TIER_WHO: Record<string, string> = { owner: "you", member: "a person who signs in", agent: "an AI agent", external: "an outside source" };
const tierWho = (tier: string) => TIER_WHO[tier] ?? tier;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The server leaves out text that belongs to another person alone. */
const WITHHELD = "This text belongs to someone else, so it is not shown here.";

const TRUST_DECIDED: Record<Exclude<TrustProposal["status"], "pending">, string> = {
  accepted: "Accepted",
  rejected: "Rejected",
  stale: "Out of date: a fact changed since",
};

/** Who decided and when, for a line under a decided item. */
const by = (d: { decided_by: string | null; decided_at: string | null }, now: number) =>
  `${d.decided_by ? ` by ${d.decided_by}` : ""}${d.decided_at ? `, ${fmtAgo(d.decided_at, now)}` : ""}`;

export function ApprovalsPage() {
  const [view, setView] = useState<(typeof VIEWS)[number]>("open");
  const [tab, setTab] = useState(tabFromHash);
  // The page stays mounted when a link changes only the parameter.
  useEffect(() => {
    const onHash = () => { if (parseHash(window.location.hash).name === "approvals") setTab(tabFromHash()); };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return (
    <Tabs page label="Approvals" titles={TABS} selected={tab} onSelect={setTab}>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            Approvals{" "}
            <InfoTip label="Approvals">
              Memrain holds text that reads like instructions to an AI (in an email, a web page, a document), so it can't steer
              your agents. Held text is stored but kept out of search. Save it to let search find it, still marked as text to be
              careful with.
            </InfoTip>
          </h1>
          <PageIntro>Things waiting for your yes or no.</PageIntro>
        </div>
        {tab === 0 && <div className="segmented holds-filter" role="group" aria-label="Which items">
          {VIEWS.map((v) => (
            <button key={v} className={v === view ? "active" : ""} aria-pressed={v === view} onClick={() => setView(v)}>
              {v === "open" ? "Waiting" : "All"}
            </button>
          ))}
        </div>}
      </div>
      {tab === 0 && <WaitingQueues view={view} />}
      {tab === 1 && <PeopleQueue />}
      {tab === 2 && <LinksQueue />}
    </Tabs>
  );
}

/** What was held or proposed and waits for a yes or no. */
function WaitingQueues({ view }: { view: (typeof VIEWS)[number] }) {
  const now = useNow(30_000);
  const holds = useAsync<{ holds: WriteGateHold[] }>(() => automationApi.holds(view), [view], { intervalMs: 60_000 });
  const rows = useAsync<{ holds: WriteGateRowHold[] }>(
    () => automationApi.rowHolds(view === "open" ? "held" : "all"), [view], { intervalMs: 60_000 });
  const proposals = useAsync<{ proposals: TrustProposal[] }>(
    () => automationApi.trustProposals(view === "open" ? "pending" : "all"), [view], { intervalMs: 60_000 });

  const heldRows = rows.data?.holds ?? [];
  const shares = heldRows.filter((h) => memberShareOf(h) !== null);
  const entries = heldRows.filter((h) => memberShareOf(h) === null);
  const rowName = (h: WriteGateRowHold) => (h.slug ? plainName(h.slug) : cap(KIND_LABEL[h.kind]));
  const rowSearch = (h: WriteGateRowHold) => { const t = rowHoldText(h); return `${h.slug} ${h.source_id} ${KIND_LABEL[h.kind]} ${t.text} ${t.detail} ${memberShareOf(h) ?? ""}`; };
  const decideRow = (decision: "release" | "drop") => async (h: WriteGateRowHold) => {
    const status = await automationApi.decideRowHold(h.id, decision);
    return { ok: status === "released" || status === "dropped", message: rowDecisionMessage(status, memberShareOf(h) !== null) };
  };
  const decideHold = (decision: "approve" | "reject") => async (h: WriteGateHold) => {
    const status = await automationApi.decideHold(h.id, decision);
    return { ok: status === "approved" || status === "rejected", message: decisionMessage(status) };
  };
  const decideProposal = (decision: "accept" | "reject") => async (p: TrustProposal) => {
    const status = await automationApi.decideTrustProposal(p.id, decision);
    return { ok: status === "accepted" || status === "rejected", message: trustDecisionMessage(status) };
  };
  const proposalName = (p: TrustProposal) => `${p.entity_slug ? plainName(p.entity_slug) : `Fact ${p.target_id}`}${p.dimension ? `: ${p.dimension}` : ""}`;

  return (
    <>
      {shares.length > 0 && (
        <DecisionQueue
          key={`shares-${view}`}
          title="Requests to share a fact"
          noun="requests"
          state={rows}
          items={shares}
          empty=""
          name={rowName}
          searchText={rowSearch}
          waiting={(h) => h.status === "held"}
          safe={{ label: "Keep it private", aria: (h) => `Keep private held ${KIND_LABEL[h.kind]} ${h.id}`, send: decideRow("drop") }}
          other={{ label: "Share it", aria: (h) => `Share held ${KIND_LABEL[h.kind]} ${h.id}`, send: decideRow("release") }}
          decided={(h) => `${h.status === "released" ? "Shared" : "Kept private"}${by(h, now)}`}
        >
          {(h) => (
            <>
              <ItemHead name={rowName(h)} path={h.slug} sourceId={h.source_id} at={h.created_at} now={now} />
              <p className="hold-why">
                {memberShareOf(h)} asks to share this private fact with everyone who reads <span className="mono">{h.source_id}</span>.
                {" "}Sharing stores a copy there; their own fact stays private.
              </p>
              {/* Untrusted text: rendered as text nodes, never as markup. */}
              <blockquote className="hold-excerpt">{rowHoldText(h).text}</blockquote>
            </>
          )}
        </DecisionQueue>
      )}

      <DecisionQueue
        key={`holds-${view}`}
        title="Held documents"
        noun="documents"
        state={holds}
        items={holds.data?.holds ?? []}
        empty={view === "open" ? "Nothing is waiting. A document appears here when its text looks like instructions to an AI." : "No document has been held yet."}
        name={(h) => plainName(h.target_ref)}
        searchText={(h) => `${h.target_ref} ${h.source_id} ${h.excerpt}`}
        waiting={(h) => h.decision === null && h.current}
        safe={{ label: "Keep it out", aria: (h) => `Keep out ${h.target_ref}`, send: decideHold("reject") }}
        other={{ label: "Save anyway", aria: (h) => `Save anyway ${h.target_ref}`, send: decideHold("approve") }}
        decided={(h) => `${h.decision ? DECIDED[h.decision] : "The document changed since it was held"}${by(h, now)}`}
      >
        {(h) => (
          <>
            <ItemHead name={plainName(h.target_ref)} path={h.target_ref} sourceId={h.source_id} at={h.created_at} now={now} />
            <p className="hold-why">{heldBecause(h.origin)}</p>
            {/* Outside text: rendered as a text node, never as markup. */}
            <blockquote className="hold-excerpt">{h.excerpt || (h.withheld ? WITHHELD : "")}</blockquote>
          </>
        )}
      </DecisionQueue>

      <DecisionQueue
        key={`rows-${view}`}
        title="Held facts and notes"
        noun="facts and notes"
        state={rows}
        items={entries}
        empty={view === "open" ? "Nothing is waiting. A fact, opinion or timeline entry appears here when its text looks like instructions to an AI." : "No fact or note has been held yet."}
        name={rowName}
        searchText={rowSearch}
        waiting={(h) => h.status === "held"}
        safe={{ label: "Delete it", danger: true, aria: (h) => `Delete held ${KIND_LABEL[h.kind]} ${h.id}`, send: decideRow("drop") }}
        other={{ label: "Save anyway", aria: (h) => `Save anyway held ${KIND_LABEL[h.kind]} ${h.id}`, send: decideRow("release") }}
        decided={(h) => `${h.status === "released" ? "Saved" : "Deleted"}${by(h, now)}`}
      >
        {(h) => {
          const { text, detail } = rowHoldText(h);
          return (
            <>
              <ItemHead name={rowName(h)} path={h.slug} sourceId={h.source_id} at={h.created_at} now={now}>
                <span className="chip">{KIND_LABEL[h.kind]}</span>
              </ItemHead>
              <p className="hold-why">{heldBecause(h.origin)}</p>
              {/* Untrusted text: rendered as text nodes, never as markup. */}
              <blockquote className="hold-excerpt">{text || (h.withheld ? WITHHELD : "")}</blockquote>
              {detail && <blockquote className="hold-excerpt">{detail}</blockquote>}
            </>
          );
        }}
      </DecisionQueue>

      <DecisionQueue
        key={`proposals-${view}`}
        title={<>
          Changes to facts you trust{" "}
          <InfoTip label="Changes to facts you trust">A less trusted writer (an agent or an outside source) tried to replace a fact you or a more trusted writer recorded. The current fact stays until you choose.</InfoTip>
        </>}
        noun="changes"
        first="oldest"
        state={proposals}
        items={proposals.data?.proposals ?? []}
        empty={view === "open"
          ? "Nothing is waiting. When an agent or an outside source wants to replace a fact you recorded, the old fact stays and the change waits here."
          : "Nothing has tried to replace a more trusted fact yet."}
        name={proposalName}
        searchText={(p) => `${p.entity_slug ?? ""} ${p.dimension ?? ""} ${p.source_id} ${p.old_fact ?? ""} ${p.new_fact ?? ""}`}
        waiting={(p) => p.status === "pending"}
        safe={{ label: "Keep the current fact", aria: (p) => `Keep the current fact, trust proposal ${p.id}`, send: decideProposal("reject") }}
        other={{ label: "Accept the change", aria: (p) => `Accept the change, trust proposal ${p.id}`, send: decideProposal("accept") }}
        decided={(p) => `${p.status === "pending" ? "" : TRUST_DECIDED[p.status]}${by(p, now)}`}
      >
        {(p) => (
          <>
            <ItemHead name={proposalName(p)} path={p.entity_slug ?? ""} sourceId={p.source_id} at={p.created_at} now={now} />
            <p className="hold-why">
              {p.action === "forget"
                ? `${cap(tierWho(p.new_tier))} wants to forget a fact ${tierWho(p.old_tier)} wrote.`
                : `${cap(tierWho(p.new_tier))} wants to replace a fact ${tierWho(p.old_tier)} wrote.`}
            </p>
            {/* Fact text may be outside text: rendered as text nodes, never as markup. */}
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
        )}
      </DecisionQueue>
    </>
  );
}

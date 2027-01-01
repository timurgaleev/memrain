import { useEffect, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { useAsync, useDebounced, useNow, usePagedList } from "../hooks.ts";
import { DecisionQueue } from "../components/DecisionQueue.tsx";
import { WrittenOvernight } from "../components/WrittenOvernight.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { Tabs } from "../components/Tabs.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { fmtAgo } from "../lib/format.ts";
import { parseHash } from "../lib/route.ts";
import {
  decisionMessage, rowDecisionMessage, rowHoldText, trustDecisionMessage,
  type TrustProposal, type WriteGateHold, type WriteGateRowHold,
} from "../lib/automation.ts";
import { FEATURE_TEXT } from "../lib/feature-text.ts";
import { documentDecided, DocumentText, ItemHead, KIND_LABEL, plainName, proposalName, rowDecided, rowName, RowText, trustDecided, TrustText } from "../components/ReviewCards.tsx";
import { LinksQueue, PeopleQueue, StatementsQueue } from "./ApprovalsReview.tsx";

const VIEWS = ["open", "all"] as const;

const TABS = ["Waiting for you", FEATURE_TEXT["people-pages"].name, FEATURE_TEXT.contradictions.name, "Written overnight"] as const;
// Features links to the tab that holds what it found: #approvals/people, #approvals/links, #approvals/night.
const TAB_PARAMS = [null, "people", "links", "night"];
const tabFromHash = () => Math.max(0, TAB_PARAMS.indexOf(parseHash(window.location.hash).param));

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
    <Tabs page label="To review" titles={TABS} selected={tab} onSelect={setTab}>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            To review{" "}
            <InfoTip label="To review">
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
      {tab === 2 && <><StatementsQueue /><LinksQueue /></>}
      {tab === 3 && <WrittenOvernight load={automationApi.nightList} answer={automationApi.answerNight} />}
    </Tabs>
  );
}

/** What was held or proposed and waits for a yes or no. */
function WaitingQueues({ view }: { view: (typeof VIEWS)[number] }) {
  const now = useNow(30_000);
  const holds = useAsync<{ holds: WriteGateHold[] }>(() => automationApi.holds(view), [view], { intervalMs: 60_000 });
  const [search, setSearch] = useState("");
  const q = useDebounced(search.trim(), 300);
  const rows = usePagedList<WriteGateRowHold, number>(async (cursor, limit) => {
    const r = await automationApi.rowHolds(view === "open" ? "held" : "all", { q, limit, cursor });
    return { items: r.holds, next: r.next_cursor, meta: r.total };
  }, [view, q], { intervalMs: 60_000 });
  const [proposalSearch, setProposalSearch] = useState("");
  const pq = useDebounced(proposalSearch.trim(), 300);
  const proposals = usePagedList<TrustProposal>(async (cursor, limit) => {
    const r = await automationApi.trustProposals(view === "open" ? "pending" : "all", { q: pq, limit, cursor });
    return { items: r.proposals, next: r.next_cursor };
  }, [view, pq], { intervalMs: 60_000 });

  const rowSearch = (h: WriteGateRowHold) => { const t = rowHoldText(h); return `${h.slug} ${h.source_id} ${KIND_LABEL[h.kind]} ${t.text} ${t.detail}`; };
  const decideRow = (decision: "release" | "drop") => async (h: WriteGateRowHold) => {
    const { status, target_id } = await automationApi.decideRowHold(h.id, decision);
    return { ok: (status === "released" && target_id !== null) || status === "dropped", message: rowDecisionMessage(status, target_id) };
  };
  const decideHold = (decision: "approve" | "reject") => async (h: WriteGateHold) => {
    const status = await automationApi.decideHold(h.id, decision);
    return { ok: status === "approved" || status === "rejected", message: decisionMessage(status) };
  };
  const decideProposal = (decision: "accept" | "reject") => async (p: TrustProposal) => {
    const status = await automationApi.decideTrustProposal(p.id, decision);
    return { ok: status === "accepted" || status === "rejected", message: trustDecisionMessage(status) };
  };

  return (
    <>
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
        decided={(h) => `${documentDecided(h)}${by(h, now)}`}
      >
        {(h) => (
          <>
            <ItemHead name={plainName(h.target_ref)} path={h.target_ref} sourceId={h.source_id} at={h.created_at} now={now} />
            <DocumentText hold={h} />
          </>
        )}
      </DecisionQueue>

      <DecisionQueue
        key={`rows-${view}`}
        title="Held facts and notes"
        noun="facts and notes"
        state={rows}
        items={rows.data?.items ?? []}
        paged={{ list: rows, search, onSearch: setSearch, order: "Newest first.", tall: true }}
        empty={view === "open" ? "Nothing is waiting. A fact, opinion or timeline entry appears here when its text looks like instructions to an AI." : "No fact or note has been held yet."}
        name={rowName}
        searchText={rowSearch}
        waiting={(h) => h.status === "held"}
        safe={{ label: "Keep it out", aria: (h) => `Keep out held ${KIND_LABEL[h.kind]} ${h.id}`, send: decideRow("drop") }}
        other={{ label: "Save anyway", aria: (h) => `Save anyway held ${KIND_LABEL[h.kind]} ${h.id}`, send: decideRow("release") }}
        decided={(h) => `${rowDecided(h)}${by(h, now)}`}
      >
        {(h) => (
          <>
            <ItemHead name={rowName(h)} path={h.slug} sourceId={h.source_id} at={h.created_at} now={now}>
              <span className="chip">{KIND_LABEL[h.kind]}</span>
            </ItemHead>
            <RowText hold={h} />
          </>
        )}
      </DecisionQueue>

      <DecisionQueue
        key={`proposals-${view}`}
        title={<>
          Changes to facts you trust{" "}
          <InfoTip label="Changes to facts you trust">A less trusted writer (an agent or an outside source) tried to replace, change or remove a fact or opinion you or a more trusted writer recorded. The current one stays until you choose.</InfoTip>
        </>}
        noun="changes"
        state={proposals}
        items={proposals.data?.items ?? []}
        paged={{ list: proposals, search: proposalSearch, onSearch: setProposalSearch, order: "Oldest first.", tall: true }}
        empty={view === "open"
          ? "Nothing is waiting. When an agent or an outside source wants to replace, change or remove a fact you recorded, the old fact stays and the change waits here."
          : "Nothing has tried to change a more trusted fact yet."}
        name={proposalName}
        searchText={(p) => `${p.entity_slug ?? ""} ${p.dimension ?? ""} ${p.source_id} ${p.old_fact ?? ""} ${p.new_fact ?? ""}`}
        waiting={(p) => p.status === "pending"}
        safe={{ label: "Keep the current one", aria: (p) => `Keep the current one, trust proposal ${p.id}`, send: decideProposal("reject") }}
        other={{ label: "Accept the change", aria: (p) => `Accept the change, trust proposal ${p.id}`, send: decideProposal("accept") }}
        decided={(p) => `${trustDecided(p)}${by(p, now)}`}
      >
        {(p) => (
          <>
            <ItemHead name={proposalName(p)} path={p.entity_slug ?? ""} sourceId={p.source_id} at={p.created_at} now={now} />
            <TrustText proposal={p} />
          </>
        )}
      </DecisionQueue>
    </>
  );
}

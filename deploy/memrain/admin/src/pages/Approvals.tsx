import { useState } from "react";
import { automationApi } from "../api-automation.ts";
import { describeError, useAsync, useNow } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { fmtAgo } from "../lib/format.ts";
import {
  decisionMessage, memberShareOf, rowDecisionMessage, rowHoldText, trustDecisionMessage,
  type TrustProposal, type WriteGateHold, type WriteGateRowHold,
} from "../lib/automation.ts";

type Flash = { ok: boolean; message: string };
const VIEWS = ["open", "all"] as const;

const DECIDED: Record<NonNullable<WriteGateHold["decision"]>, string> = {
  approved: "Approved",
  rejected: "Rejected",
  superseded: "Replaced by a newer version",
};

const KIND_LABEL: Record<WriteGateRowHold["kind"], string> = { fact: "fact", take: "take", timeline: "timeline entry" };

/** Who wrote a held text, in one plain sentence: the reason it waits for the owner. */
function heldBecause(origin: string): string {
  return origin === "external"
    ? "This outside text reads like orders to the AI, so it is kept out of search until you decide."
    : "An agent wrote text that reads like orders to the AI, so it is kept out of search until you decide.";
}

/** A trust tier as the person or kind of writer behind it. */
const TIER_WHO: Record<string, string> = { owner: "you", member: "a member", agent: "an AI agent", external: "an outside source" };
const tierWho = (tier: string) => TIER_WHO[tier] ?? tier;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const TRUST_DECIDED: Record<Exclude<TrustProposal["status"], "pending">, string> = {
  accepted: "Accepted",
  rejected: "Rejected",
  stale: "Out of date: a fact changed since",
};

export function ApprovalsPage() {
  const [view, setView] = useState<(typeof VIEWS)[number]>("open");
  const holds = useAsync<{ holds: WriteGateHold[] }>(() => automationApi.holds(view), [view], { intervalMs: 60_000 });
  const now = useNow(30_000);
  const [flash, setFlash] = useState<Flash | null>(null);
  const [busy, setBusy] = useState<number | null>(null);
  const rows = useAsync<{ holds: WriteGateRowHold[] }>(
    () => automationApi.rowHolds(view === "open" ? "held" : "all"), [view], { intervalMs: 60_000 });
  const [rowBusy, setRowBusy] = useState<number | null>(null);

  const decideRow = async (hold: WriteGateRowHold, decision: "release" | "drop") => {
    setRowBusy(hold.id);
    try {
      const status = await automationApi.decideRowHold(hold.id, decision);
      setFlash({ ok: status === "released" || status === "dropped", message: rowDecisionMessage(status) });
    } catch (e) {
      setFlash({ ok: false, message: describeError(e) });
    } finally {
      setRowBusy(null);
      rows.reload();
    }
  };

  const proposals = useAsync<{ proposals: TrustProposal[] }>(
    () => automationApi.trustProposals(view === "open" ? "pending" : "all"), [view], { intervalMs: 60_000 });
  const [proposalBusy, setProposalBusy] = useState<number | null>(null);

  const decideProposal = async (p: TrustProposal, decision: "accept" | "reject") => {
    setProposalBusy(p.id);
    try {
      const status = await automationApi.decideTrustProposal(p.id, decision);
      setFlash({ ok: status === "accepted" || status === "rejected", message: trustDecisionMessage(status) });
    } catch (e) {
      setFlash({ ok: false, message: describeError(e) });
    } finally {
      setProposalBusy(null);
      proposals.reload();
    }
  };

  const decide = async (hold: WriteGateHold, decision: "approve" | "reject") => {
    setBusy(hold.id);
    try {
      const status = await automationApi.decideHold(hold.id, decision);
      setFlash({ ok: status === "approved" || status === "rejected", message: decisionMessage(status) });
    } catch (e) {
      setFlash({ ok: false, message: describeError(e) });
    } finally {
      setBusy(null);
      holds.reload();
    }
  };

  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            Approvals{" "}
            <InfoTip label="Approvals">
              Memrain holds outside text (an email, a web page, a document) that reads like
              instructions to an AI, so it can't steer your agents: it is stored but kept out of search. Approve to release it,
              still marked as outside text; reject to keep it hidden. Members' requests to share a private fact with the team wait here too.
            </InfoTip>
          </h1>
          <PageIntro>Things waiting for your decision.</PageIntro>
        </div>
        <div className="segmented holds-filter" role="group" aria-label="Which holds">
          {VIEWS.map((v) => (
            <button key={v} className={v === view ? "active" : ""} aria-pressed={v === view} onClick={() => setView(v)}>
              {v === "open" ? "Waiting" : "All"}
            </button>
          ))}
        </div>
      </div>

      {flash && (
        <div className={flash.ok ? "notice" : "warning-bar"} role={flash.ok ? "status" : "alert"}>
          {flash.message}
          <button className="btn-link flash-dismiss" onClick={() => setFlash(null)}>Dismiss</button>
        </div>
      )}

      <section className="panel">
        <h2 className="panel-title">Held documents</h2>
        <Section
          state={holds}
          isEmpty={(d) => d.holds.length === 0}
          emptyText={view === "open"
            ? "Nothing is waiting. Held documents appear here when outside text looks like instructions."
            : "The write gate has not held anything yet."}
        >
          {(d) => (
            <ul className="hold-list">
              {d.holds.map((h) => (
                <li key={h.id} className="hold-row">
                  <div className="hold-head">
                    <span className="mono hold-target">{h.target_ref}</span>
                    <span className="muted small">{fmtAgo(h.created_at, now)} · source <span className="mono">{h.source_id}</span></span>
                  </div>
                  <p className="hold-why">{heldBecause(h.origin)}</p>
                  {/* Outside text: rendered as a text node, never as markup. */}
                  <blockquote className="hold-excerpt">{h.excerpt}</blockquote>
                  {h.decision === null && h.current ? (
                    <div className="hold-actions">
                      <button
                        className="btn btn-primary btn-sm"
                        disabled={busy !== null}
                        aria-label={`Keep out ${h.target_ref}`}
                        onClick={() => decide(h, "reject")}
                      >
                        Keep it out
                      </button>
                      <button
                        className="btn btn-secondary btn-sm"
                        disabled={busy !== null}
                        aria-label={`Save anyway ${h.target_ref}`}
                        onClick={() => decide(h, "approve")}
                      >
                        Save anyway
                      </button>
                    </div>
                  ) : (
                    <div className="muted small">
                      {h.decision ? DECIDED[h.decision] : "The document changed since it was held"}
                      {h.decided_by ? ` by ${h.decided_by}` : ""}
                      {h.decided_at ? `, ${fmtAgo(h.decided_at, now)}` : ""}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>
      </section>

      <section className="panel">
        <h2 className="panel-title">Held facts, takes and timeline entries</h2>
        <Section
          state={rows}
          isEmpty={(d) => d.holds.length === 0}
          emptyText={view === "open"
            ? "No fact, take or timeline entry is waiting. With the row gate in quarantine mode, entries an agent or an outside source wrote that look like instructions appear here."
            : "The write gate has not held any fact, take or timeline entry yet."}
        >
          {(d) => (
            <ul className="hold-list">
              {d.holds.map((h) => {
                const { text, detail } = rowHoldText(h);
                const sharer = memberShareOf(h);
                return (
                  <li key={h.id} className="hold-row">
                    <div className="hold-head">
                      <span className="mono hold-target">{h.slug || KIND_LABEL[h.kind]}</span>
                      <span className="chip">{KIND_LABEL[h.kind]}</span>
                      {sharer !== null && <span className="badge badge-read">share request from <span className="mono">{sharer}</span></span>}
                      <span className="muted small">{fmtAgo(h.created_at, now)} · source <span className="mono">{h.source_id}</span></span>
                    </div>
                    {sharer === null && <p className="hold-why">{heldBecause(h.origin)}</p>}
                    {/* Untrusted text: rendered as text nodes, never as markup. */}
                    <blockquote className="hold-excerpt">{text}</blockquote>
                    {detail && <blockquote className="hold-excerpt">{detail}</blockquote>}
                    {sharer !== null && h.status === "held" && (
                      <div className="muted small">
                        {sharer} asks to share this private fact with everyone who reads <span className="mono">{h.source_id}</span>.
                        Share it stores a copy there; their own fact stays private. Keep it private shares nothing.
                      </div>
                    )}
                    {h.status === "held" ? (
                      <div className="hold-actions">
                        {/* The safe choice always comes first and is the primary button: delete held orders, keep a member's fact private. */}
                        <button
                          className="btn btn-sm btn-primary"
                          disabled={rowBusy !== null}
                          aria-label={`${sharer === null ? "Delete" : "Keep private"} held ${KIND_LABEL[h.kind]} ${h.id}`}
                          onClick={() => decideRow(h, "drop")}
                        >
                          {sharer === null ? "Delete it" : "Keep it private"}
                        </button>
                        <button
                          className="btn btn-sm btn-secondary"
                          disabled={rowBusy !== null}
                          aria-label={`${sharer === null ? "Save anyway" : "Share"} held ${KIND_LABEL[h.kind]} ${h.id}`}
                          onClick={() => decideRow(h, "release")}
                        >
                          {sharer === null ? "Save anyway" : "Share it"}
                        </button>
                      </div>
                    ) : (
                      <div className="muted small">
                        {h.status === "released" ? (sharer === null ? "Saved" : "Shared") : (sharer === null ? "Deleted" : "Kept private")}
                        {h.decided_by ? ` by ${h.decided_by}` : ""}
                        {h.decided_at ? `, ${fmtAgo(h.decided_at, now)}` : ""}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </Section>
      </section>

      <section className="panel">
        <h2 className="panel-title">
          Trust proposals{" "}
          <InfoTip label="Trust proposals">A less trusted writer (an agent or an outside source) tried to replace a fact you or a more trusted writer recorded. The current fact stays until you choose.</InfoTip>
        </h2>
        <Section
          state={proposals}
          isEmpty={(d) => d.proposals.length === 0}
          emptyText={view === "open"
            ? "No trust proposal is waiting. When an agent or an outside source would replace a fact you or a more trusted writer recorded, the old fact stays and the change waits here."
            : "No write has tried to replace a more trusted fact yet."}
        >
          {(d) => (
            <ul className="hold-list">
              {d.proposals.map((p) => (
                <li key={p.id} className="hold-row">
                  <div className="hold-head">
                    <span className="mono hold-target">{p.entity_slug ?? `fact ${p.target_id}`}{p.dimension ? ` · ${p.dimension}` : ""}</span>
                    <span className="muted small">{fmtAgo(p.created_at, now)} · source <span className="mono">{p.source_id}</span></span>
                  </div>
                  <p className="hold-why">
                    {p.action === "forget"
                      ? `${cap(tierWho(p.new_tier))} wants to forget a fact ${tierWho(p.old_tier)} wrote.`
                      : `${cap(tierWho(p.new_tier))} wants to replace a fact ${tierWho(p.old_tier)} wrote.`}
                  </p>
                  {/* Fact text may be outside text: rendered as text nodes, never as markup. */}
                  <div className="muted small">Now (written by {tierWho(p.old_tier)})</div>
                  <blockquote className="hold-excerpt">{p.old_fact ?? ""}</blockquote>
                  {p.action === "forget" ? (
                    <div className="muted small">Forget it removes this fact; Keep it changes nothing.</div>
                  ) : (
                    <>
                      <div className="muted small">Proposed (by {tierWho(p.new_tier)})</div>
                      <blockquote className="hold-excerpt">{p.new_fact ?? ""}</blockquote>
                    </>
                  )}
                  {p.status === "pending" ? (
                    <div className="hold-actions">
                      <button
                        className="btn btn-primary btn-sm"
                        disabled={proposalBusy !== null}
                        aria-label={`Keep the current fact, trust proposal ${p.id}`}
                        onClick={() => decideProposal(p, "reject")}
                      >
                        {p.action === "forget" ? "Keep it" : "Keep the current fact"}
                      </button>
                      <button
                        className="btn btn-secondary btn-sm"
                        disabled={proposalBusy !== null}
                        aria-label={`${p.action === "forget" ? "Forget it" : "Use the new one"}, trust proposal ${p.id}`}
                        onClick={() => decideProposal(p, "accept")}
                      >
                        {p.action === "forget" ? "Forget it" : "Use the new one"}
                      </button>
                    </div>
                  ) : (
                    <div className="muted small">
                      {TRUST_DECIDED[p.status]}
                      {p.decided_by ? ` by ${p.decided_by}` : ""}
                      {p.decided_at ? `, ${fmtAgo(p.decided_at, now)}` : ""}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Section>
      </section>
    </>
  );
}

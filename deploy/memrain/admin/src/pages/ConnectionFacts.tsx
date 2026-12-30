import { useEffect, useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";
import { ApiError } from "../lib/passkey-fetch.ts";
import { fmtUsd } from "../lib/format.ts";
import { factsLine, factsPreviewLines, factsUnavailable, parseFactsCap, type ConnectorAccountView, type ConnectorFactsView } from "../lib/automation.ts";
import { InfoTip } from "../components/InfoTip.tsx";
import { actionError } from "./connection-actions.ts";

/** On or off at a glance: a filled badge when it spends, a quiet one when it does not. */
export function OnOffBadge({ on, text }: { on: boolean; text: string }) {
  return <span className={`badge ${on ? "badge-success" : "badge-off"}`}>{text}</span>;
}

/** The account card's fact extraction line: whether it reads this account's pages for facts, and at what daily cap. */
export function FactsSummary({ account: a }: { account: ConnectorAccountView }) {
  const line = factsLine(a);
  const why = factsUnavailable(a);
  return <><OnOffBadge on={line.on} text={line.text} />{why && <>{" "}<InfoTip label={`facts from ${a.account_label}`}>{why}</InfoTip></>}</>;
}

function failure(e: unknown): string {
  if (e instanceof ApiError && e.code === "refused" && typeof e.body?.refusal === "string") return `Not turned on: ${e.body.refusal}.`;
  return actionError(e);
}

/**
 * Turn paid fact extraction on with a required daily cap, change the cap, or
 * turn it off. Shows what reading the account's pages costs before anything
 * is saved, and the server's reason when it cannot be turned on yet.
 */
export function FactsPanel({ account: a, onClose, onSaved }: {
  account: ConnectorAccountView;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [view, setView] = useState<ConnectorFactsView | null>(null);
  const [loadError, setLoadError] = useState("");
  const [cap, setCap] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const id = useId();

  useEffect(() => {
    let live = true;
    automationApi.facts(a.id).then((v) => {
      if (!live) return;
      setView(v);
      if (v.facts_extraction) setCap(String(v.facts_cap_usd_daily));
    }, (e: unknown) => { if (live) setLoadError(actionError(e)); });
    return () => { live = false; };
  }, [a.id]);

  if (loadError) return <p className="error-text" role="alert">{loadError}</p>;
  if (!view) return <p className="muted small" aria-live="polite">Pricing this account's pages…</p>;

  const parsed = parseFactsCap(cap);
  const capValue = typeof parsed === "number" ? parsed : null;
  const unchanged = view.facts_extraction && capValue === view.facts_cap_usd_daily;
  const never = factsUnavailable(a);
  const canTurnOn = !view.member_owned && view.refusal === null && never === null;

  const save = async (body: { enable: true; cap_usd: number; documents: boolean } | { enable: false }) => {
    setBusy(true);
    setError("");
    try {
      const r = await withReauth(() => automationApi.setFacts(a.id, body));
      onSaved(r.facts_extraction
        ? `Fact extraction is on for ${a.account_label}, at most ${fmtUsd(r.facts_cap_usd_daily)} a day.`
        : `Fact extraction is off for ${a.account_label}. Facts already found stay.`);
    } catch (e) {
      setError(failure(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="facts-panel" aria-busy={busy}>
      {never !== null ? (
        <div className="notice" role="status">
          {never}{view.facts_extraction ? " The switch is still on from before: it reads nothing and costs nothing, and you can turn it off." : ""}
        </div>
      ) : (
        <>
          <p className="dialog-text">
            {view.documents ? (
              <>Claude reads this account's documents and notes the important facts in them, for a fee per document.{" "}
                <InfoTip label="which files are read for facts">
                  PDF, Word, PowerPoint, Google Docs and Slides, up to about 25 pages of each. Tables, plain text, Markdown,
                  web pages and code, and anything on SharePoint, are not read for facts; you can still search them.
                </InfoTip>
              </>
            ) : <>Claude reads this account's mail, chat and meeting pages and notes who said what, for a fee per page.</>}{" "}
            It stops for the day when it reaches the limit below.
          </p>
          <ul className="facts-preview">
            {factsPreviewLines(view.estimate, capValue, view.documents ? "document" : "page").map((line) => <li key={line}>{line}</li>)}
          </ul>
        </>
      )}
      {never === null && !view.extraction_on && (
        <div className="notice" role="status">
          Fact extraction is switched off for the whole of Memrain, so nothing is read yet even when this account is on.
        </div>
      )}
      {view.member_owned && (
        <div className="notice" role="status">
          Somebody else connected this account. Whether its pages are read for facts is their choice, so it is not
          turned on from here{view.facts_extraction ? "; you can turn it off" : ""}.
        </div>
      )}
      {never === null && !view.member_owned && view.refusal !== null && (
        <div className="warning-bar" role="status">Cannot be turned on yet: {view.refusal}.</div>
      )}

      <form className="connect-form" onSubmit={(e) => { e.preventDefault(); if (capValue !== null) void save({ enable: true, cap_usd: capValue, documents: view.documents }); }}>
        {canTurnOn && (
          <div className="field">
            <label htmlFor={`${id}-cap`}>Daily limit in USD (required)</label>
            <input
              id={`${id}-cap`}
              inputMode="decimal"
              placeholder="0.50"
              value={cap}
              onChange={(e) => setCap(e.target.value)}
              aria-invalid={cap.trim() !== "" && capValue === null}
              aria-describedby={`${id}-cap-hint`}
            />
          </div>
        )}
        {canTurnOn && (
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy || capValue === null || unchanged}>
            {view.facts_extraction ? "Save limit" : capValue === null ? "Turn on" : `Turn on at ${fmtUsd(capValue)} a day`}
          </button>
        )}
        {view.facts_extraction && (
          <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void save({ enable: false })}>Turn off</button>
        )}
        <button type="button" className="btn btn-secondary btn-sm" onClick={onClose}>Close</button>
        {canTurnOn && (
          <p id={`${id}-cap-hint`} className="muted small basis-full">
            Above $0 and at most ${view.max_cap_usd} a day. Turning it on or raising the limit asks for your passkey. A change
            applies at once; only the page being read at that moment is finished.
          </p>
        )}
      </form>
      {error && <p className="error-text" role="alert">{error}</p>}
    </div>
  );
}

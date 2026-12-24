import { mayDo, originOf, type PendingApproval } from "../lib/consent.ts";
import { InfoTip } from "./InfoTip.tsx";

/** An app waiting to be let in: who gets the access, what it may do, and yes or no. Nothing here is folded away. */
export function PendingConsent({ pending, source, onSource, error, onAllow, onDismiss }: {
  pending: PendingApproval;
  source: string;
  onSource: (id: string) => void;
  error: string;
  onAllow: () => void;
  onDismiss: () => void;
}) {
  const name = (pending.client_name || pending.client_id || "an app with no name").slice(0, 60);
  const choice = pending.source_choice;
  return (
    <section className="consent-panel" aria-labelledby="consent-title">
      <h2 className="consent-title" id="consent-title">Let “{name}” use your brain?</h2>
      {/* The address leads, because that is who actually receives the access; the name is client-supplied and can be anything. */}
      <p>
        Access goes to <strong className="mono-inherit break-all">{originOf(pending.redirect_uri) ?? "an address nobody registered"}</strong>.
        Continue only if you know this address and you started this yourself.
      </p>
      <dl className="consent-facts">
        <dt>It will be able to</dt>
        <dd><ul>{mayDo(pending.scope).map((line) => <li key={line}>{line}</li>)}</ul></dd>
        {choice && (
          <>
            <dt>
              {choice.options.length > 0 ? <label htmlFor="consent-source">It saves new notes into</label> : "It saves new notes into"}{" "}
              <InfoTip label="Where it saves">The app writes to this source and reads it. You can change it later under Connect an app.</InfoTip>
            </dt>
            <dd>
              {choice.options.length > 0 ? (
                <select id="consent-source" value={source} onChange={(e) => onSource(e.target.value)}>
                  {choice.options.map((id) => <option key={id} value={id}>{id}</option>)}
                </select>
              ) : <span className="mono-inherit">{choice.current ?? "not set"}</span>}
            </dd>
          </>
        )}
        <dt>
          App name{" "}
          <InfoTip label="App name">The app gives this name itself, so it proves nothing. Trust the address.</InfoTip>
        </dt>
        <dd className="mono-inherit break-all">{name}</dd>
        <dt>Full address</dt>
        <dd className="mono-inherit break-all">{pending.redirect_uri ?? "none"}</dd>
        {pending.resource && (
          <>
            <dt>It connects to</dt>
            <dd className="mono-inherit break-all">{pending.resource}</dd>
          </>
        )}
      </dl>
      {error && <p className="error-text" role="alert">{error}</p>}
      <div className="row mt-3">
        <button className="btn btn-primary" onClick={onAllow}>Allow</button>
        <button className="btn btn-secondary" onClick={onDismiss}>Not now</button>
      </div>
    </section>
  );
}

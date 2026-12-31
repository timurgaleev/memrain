import { useId, useState } from "react";
import { automationApi } from "../api-automation.ts";
import { useAsync, useNow } from "../hooks.ts";
import { CopyField } from "../components/CopyField.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { fmtAgo, fmtTime } from "../lib/format.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";
import {
  linkCopyText,
  otherPlaceText,
  replaceLinkText,
  voicenotesEventLine,
  voicenotesOutcome,
  webhookSourceChoices,
  type SourceView,
  type VoicenotesEventView,
  type VoicenotesOutcome,
  type WebhookStatusView,
  type WebhooksReport,
} from "../lib/automation.ts";

const LABELS: Record<string, string> = { voicenotes: "VoiceNotes" };

/** One card per service that sends recordings to an address of ours: make, replace or stop it. */
export function WebhooksSection({ onDone, onError }: { onDone: (message: string) => void; onError: (e: unknown) => void }) {
  const report = useAsync<WebhooksReport>(() => automationApi.webhooks(), []);
  if (report.error) return <section className="panel"><p className="error-text" role="alert">The VoiceNotes link could not be loaded. Reload the page to try again.</p></section>;
  if (!report.data) return <section className="panel"><div className="empty-note">Loading…</div></section>;
  const r = report.data;
  return (
    <>
      {r.webhooks.map((w) => (
        <WebhookCard
          key={w.integration}
          status={w}
          sources={r.sources}
          preferred={r.preferred_source_id}
          overlapMinutes={Math.round(r.rotate_overlap_seconds / 60)}
          onChanged={report.reload}
          onDone={onDone}
          onError={onError}
        />
      ))}
    </>
  );
}

function WebhookCard({ status: w, sources, preferred, overlapMinutes, onChanged, onDone, onError }: {
  status: WebhookStatusView;
  sources: SourceView[];
  preferred: string | null;
  overlapMinutes: number;
  onChanged: () => void;
  onDone: (message: string) => void;
  onError: (e: unknown) => void;
}) {
  const name = LABELS[w.integration] ?? w.integration;
  const now = useNow(60_000);
  const fieldId = useId();
  const [sourceId, setSourceId] = useState("");
  const { ids, chosen } = webhookSourceChoices(sources, preferred, sourceId);
  const [shown, setShown] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<"replace" | "stop" | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      onError(e);
    }
    setBusy(false);
    setConfirm(null);
    onChanged();
  };
  const show = (r: { url: string | null; path: string }) => setShown(r.url ?? `${window.location.origin}${r.path}`);

  const generate = () => run(async () => {
    show(await withReauth(() => automationApi.generateWebhook(w.integration, chosen)));
    onDone(`${name} link made.`);
  });
  const showLink = () => run(async () => show(await withReauth(() => automationApi.webhookLink(w.integration))));
  const rotate = () => run(async () => {
    show(await withReauth(() => automationApi.rotateWebhook(w.integration)));
    onDone(`${name} link replaced. Paste the new one into ${name}: the old one stops in ${overlapMinutes} minutes.`);
  });
  const revoke = () => run(async () => {
    await automationApi.revokeWebhook(w.integration);
    setShown(null);
    onDone(`${name} link stopped. Meetings sent to it are refused from now on.`);
  });

  return (
    <section className="panel provider-panel" aria-labelledby={`${fieldId}-title`}>
      <div className="panel-head">
        <span className="label-row">
          <h3 className="panel-title" id={`${fieldId}-title`}>{name}</h3>
          <InfoTip label={`the ${name} link`}>
            {name} posts each meeting it records to this address, and Memrain saves it as a page.
          </InfoTip>
        </span>
        {w.state === "active" && <span className="badge badge-read">Link on</span>}
        {w.state === "revoked" && <span className="badge">Stopped</span>}
      </div>
      <p className="hint">Whoever has the link can add recordings, so treat it like a password.</p>
      {w.state === "active" ? (
        <p className="hint">
          Saves into {w.source_id}. Created {fmtAgo(w.created_at, now)}
          {w.rotated_at ? `, replaced ${fmtAgo(w.rotated_at, now)}` : ""}; last recording {w.last_used_at ? fmtAgo(w.last_used_at, now) : "never"}.
          {w.previous_valid_until ? ` The old link works until ${fmtTime(w.previous_valid_until)}.` : ""}
        </p>
      ) : null}
      {w.integration === "voicenotes" && w.state !== "none" && <VoicenotesEvents now={now} />}
      {w.state !== "active" && (
        <form className="connect-form" onSubmit={(e) => { e.preventDefault(); void generate(); }}>
          <div className="field connect-source">
            <span className="label-row">
              <label htmlFor={fieldId}>Save into</label>
              <InfoTip label="where meetings go" textId={`${fieldId}-hint`}>The source the meetings are saved in decides who can read them.</InfoTip>
            </span>
            <select id={fieldId} value={chosen} disabled={ids.length === 0} aria-describedby={`${fieldId}-hint`} onChange={(e) => setSourceId(e.target.value)}>
              {ids.length === 0 && <option value="">No source of your own</option>}
              {ids.map((s) => <option key={s} value={s}>{s}</option>)}
            </select>
            {w.source_id !== null && chosen !== "" && w.source_id !== chosen && <p className="hint">{otherPlaceText(w.source_id)}</p>}
          </div>
          <button className="btn btn-primary" type="submit" disabled={busy || chosen === ""}>
            {busy ? "Making it…" : "Make a link"}
          </button>
        </form>
      )}
      {shown && (
        <div className="notice" role="status">
          <p>In {name}: Settings → Integrations → Webhooks, add this link and turn on Creating notes and Updating notes.</p>
          <CopyField value={shown} label={`${name} link`} />
          {w.link === "never" && <p>Copy it now; it is not shown again.</p>}
        </div>
      )}
      {!shown && w.state === "active" && linkCopyText(w.link) && <p className="hint">{linkCopyText(w.link)}</p>}
      {confirm === "replace" && <p className="notice" role="status">{replaceLinkText(overlapMinutes)}</p>}
      {w.state === "active" && (
        <div className="row-actions">
          {confirm !== null ? (
            <>
              <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void (confirm === "replace" ? rotate() : revoke())}>{confirm === "replace" ? "Replace it now" : "Stop it now"}</button>
              <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => setConfirm(null)}>Cancel</button>
            </>
          ) : (
            <>
              {w.link === "kept" && <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => (shown ? setShown(null) : void showLink())}>{shown ? "Hide the link" : "Show the link"}</button>}
              <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => setConfirm("replace")}>Replace the link</button>
              <button className="btn btn-danger" type="button" disabled={busy} onClick={() => setConfirm("stop")}>Stop the link</button>
            </>
          )}
        </div>
      )}
    </section>
  );
}

/** The latest events' outcomes: a request the URL took is not a filed note until its job says so. */
function VoicenotesEvents({ now }: { now: number }) {
  const events = useAsync<{ events: VoicenotesEventView[] } & VoicenotesOutcome>(() => automationApi.voicenotesEvents(), [], { intervalMs: 30_000 });
  if (events.error) return <p className="hint">The latest recordings could not be loaded.</p>;
  const list = events.data?.events ?? [];
  if (list.length === 0) return <p className="hint">No recording yet. Make one and it shows here once it is filed.</p>;
  return (
    <>
    {voicenotesOutcome(events.data!).map((note) => <p key={note} className="notice" role="status">{note}</p>)}
    <ul className="account-list" aria-label="Latest VoiceNotes recordings">
      {list.slice(0, 5).map((e) => {
        const line = voicenotesEventLine(e);
        return (
          <li key={e.job_id} className={line.tone === "error" ? "error-text" : undefined}>
            {line.href ? <a href={line.href}>{line.text}</a> : line.text}
            <span className="muted small"> · {fmtAgo(line.at, now)}</span>
          </li>
        );
      })}
    </ul>
    </>
  );
}

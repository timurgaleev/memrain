import { useEffect, useRef, useState } from "react";
import { settingsApi } from "../api-settings.ts";
import { Dialog } from "./Dialog.tsx";
import { ApiError } from "../lib/passkey-fetch.ts";
import { CeremonyError, failureCode, withReauth } from "../lib/passkey-ceremony.ts";
import { passkeyErrorCopy } from "../lib/passkey.ts";
import {
  isNewProcess,
  observeHealth,
  restartBlock,
  restartErrorText,
  RESTART_POLL_MS,
  startRestartWatch,
  type RestartPhase,
  type RestartWatch,
} from "../lib/restart.ts";
import { plainLabel, type SettingsReport } from "../lib/settings.ts";
import { fmtTime } from "../lib/format.ts";

/**
 * The "Restart Memrain" button with its confirm dialog and the screen shown
 * while Memrain restarts. Off, with the reason beside it, where nothing would
 * bring Memrain back. One restart route, step-up and rate limit for every caller.
 */
export function RestartButton({ report, variant = "primary" }: { report: SettingsReport; variant?: "primary" | "secondary" }) {
  const pending = report.settings.filter((s) => s.pendingRestart);
  const block = restartBlock(report.process);
  const [confirming, setConfirming] = useState(false);
  const [restarting, setRestarting] = useState(false);

  if (restarting) return <RestartScreen startedAt={report.process.started_at} />;
  return (
    <div className="restart-banner-action">
      <button type="button" className={`btn btn-${variant}`} disabled={block !== null} onClick={() => setConfirming(true)}>
        Restart Memrain
      </button>
      {block && <p className="restart-block">{block}</p>}
      {confirming && (
        <RestartDialog
          pending={pending.map((s) => plainLabel(s.label))}
          onClose={() => setConfirming(false)}
          onStarted={() => { setConfirming(false); setRestarting(true); }}
        />
      )}
    </div>
  );
}

// The pending-restart banner with its Restart button. Safe boot gets its own banner.
export function RestartBanner({ report }: { report: SettingsReport }) {
  const pending = report.settings.filter((s) => s.pendingRestart);
  const safe = report.safe_boot?.safe_mode === true;

  return (
    <>
      {safe && (
        <div className="warning-bar restart-safe" role="alert">
          <strong>Safe boot.</strong> Memrain failed to start twice after the last settings change, so it is running on the
          last settings that worked
          {report.safe_boot?.known_good_at ? ` (from ${fmtTime(report.safe_boot.known_good_at)})` : " (none had worked yet, so the defaults)"}.
          Settings that protect your data, saved secrets and spending limits keep their stricter value. Change or reset the setting that broke
          the start (any change does), and the next restart tries the stored settings again.
        </div>
      )}
      {pending.length > 0 && (
        <div className="notice settings-pending restart-banner" role="status">
          <p className="restart-banner-text">
            <strong>
              {pending.length === 1 ? "1 saved change needs" : `${pending.length} saved changes need`} a restart:
            </strong>{" "}
            {pending.slice(0, 5).map((s) => plainLabel(s.label)).join(", ")}
            {pending.length > 5 ? ` and ${pending.length - 5} more` : ""}. Memrain keeps running on the old values until it
            restarts. Requests in progress finish first.
          </p>
          <RestartButton report={report} />
        </div>
      )}
    </>
  );
}

function RestartDialog({ pending, onClose, onStarted }: { pending: string[]; onClose: () => void; onStarted: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const restart = async () => {
    setBusy(true);
    setError(null);
    try {
      await withReauth(() => settingsApi.restart());
      onStarted();
    } catch (e) {
      if (e instanceof CeremonyError || (e instanceof ApiError && (e.code === "reauth_required" || e.code === "cooldown"))) {
        setError(passkeyErrorCopy(failureCode(e)));
      } else if (e instanceof ApiError) {
        const retry = Number(e.body.retry_after_s);
        setError(restartErrorText(e.code, Number.isFinite(retry) ? retry : undefined));
      } else {
        setError(restartErrorText(failureCode(e)));
      }
      setBusy(false);
    }
  };

  return (
    <Dialog title="Restart Memrain?" onClose={busy ? () => {} : onClose}>
      {pending.length > 0 && (
        <>
          <p className="restart-dialog-lead">These saved changes take effect:</p>
          <ul className="restart-dialog-list">
            {pending.slice(0, 8).map((label) => <li key={label}>{label}</li>)}
            {pending.length > 8 && <li className="muted">and {pending.length - 8} more</li>}
          </ul>
        </>
      )}
      <ul className="restart-dialog-effects">
        <li>Requests in progress, including calls from connected AI apps, finish first. New ones are turned away until Memrain is back.</li>
        <li><strong>You stay signed in.</strong> Before a sensitive change Memrain asks for your passkey again.</li>
        <li>Memrain is unavailable while it starts. Background work picks up where it stopped.</li>
      </ul>
      {error && <p className="error-text restart-dialog-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="btn btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="btn btn-primary" onClick={() => void restart()} disabled={busy} aria-busy={busy || undefined}>
          {busy ? "Restarting…" : "Restart Memrain"}
        </button>
      </div>
    </Dialog>
  );
}

const STEPS: { phase: RestartPhase; label: string }[] = [
  { phase: "stopping", label: "Finishing requests in progress" },
  { phase: "starting", label: "Starting up" },
  { phase: "settling", label: "Checking it stays up" },
];

async function healthOk(): Promise<boolean> {
  try {
    const r = await fetch("/health", { cache: "no-store", credentials: "omit" });
    if (!r.ok) return false;
    const body = await r.json() as { ok?: unknown };
    return body.ok === true;
  } catch {
    return false;
  }
}

async function newProcessAnswers(startedAt: string): Promise<boolean> {
  try {
    const r = await fetch("/admin/api/system", { cache: "no-store", credentials: "same-origin" });
    return isNewProcess(r.status, r.ok ? await r.json() : null, startedAt);
  } catch {
    return false;
  }
}


// Full screen while Memrain restarts: polls /health until it has gone down,
// come back and stayed up for 5 s, then loads the page again.
function RestartScreen({ startedAt }: { startedAt: string }) {
  const [watch, setWatch] = useState<RestartWatch>(() => startRestartWatch(Date.now()));
  const watchRef = useRef(watch);
  watchRef.current = watch;
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => { heading.current?.focus(); }, []);

  useEffect(() => {
    if (watch.phase === "back") {
      const t = setTimeout(() => window.location.reload(), 600);
      return () => clearTimeout(t);
    }
    if (watch.phase === "stuck") return;
    let live = true;
    const t = setTimeout(async () => {
      const ok = await healthOk();
      const newProcess = ok && !watchRef.current.downSeen ? await newProcessAnswers(startedAt) : false;
      if (live) setWatch(observeHealth(watchRef.current, ok, Date.now(), { newProcess }));
    }, RESTART_POLL_MS);
    return () => { live = false; clearTimeout(t); };
  }, [watch, startedAt]);

  const at = STEPS.findIndex((s) => s.phase === watch.phase);
  const stuck = watch.phase === "stuck";

  return (
    <div className="restart-screen">
      <div className="restart-card">
        <h1 className="restart-title" tabIndex={-1} ref={heading}>
          {watch.phase === "back" ? "Memrain is back" : stuck ? "Memrain has not come back yet" : "Restarting Memrain"}
        </h1>
        {stuck ? (
          <div role="alert">
            <p className="restart-copy">
              It has been two minutes. Ask the person who runs the server to look: <code>docker compose ps</code> shows whether the container is
              running, and <code>docker compose logs memrain</code> why not.
            </p>
            <div className="dialog-actions restart-actions">
              <button type="button" className="btn btn-secondary" onClick={() => window.location.reload()}>Load the page again</button>
              <button type="button" className="btn btn-primary" onClick={() => setWatch(startRestartWatch(Date.now(), watch))}>
                Keep waiting
              </button>
            </div>
          </div>
        ) : (
          <>
            <ol className="restart-steps" aria-live="polite">
              {STEPS.map((s, i) => {
                const state = watch.phase === "back" || i < at ? "done" : i === at ? "current" : "next";
                return (
                  <li key={s.phase} className={`restart-step is-${state}`} aria-current={state === "current" ? "step" : undefined}>
                    <span className="restart-step-mark" aria-hidden="true" />
                    <span>{s.label}</span>
                    <span className="sr-only">{state === "done" ? " (done)" : state === "current" ? " (in progress)" : ""}</span>
                  </li>
                );
              })}
            </ol>
            <p className="restart-copy muted">
              {watch.phase === "back" ? "Loading the page again." : "This page loads again when it is back."}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

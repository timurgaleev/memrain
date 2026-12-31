import { useState } from "react";
import { automationApi } from "../api-automation.ts";
import { describeError, useAsync, useNow } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { fmtAgo, fmtUsd, fmtWindow } from "../lib/format.ts";
import { runOutcome, workName } from "../lib/work-names.ts";
import { daemonView, digestLine, type DaemonRow, type DaemonsReport, type PausedSpendPath } from "../lib/automation.ts";
import { SettingsSection } from "../components/SettingsSection.tsx";
import { capSettings } from "../lib/settings.ts";
import { TurnOnSetting } from "../components/TurnOnSetting.tsx";
import { FEATURE_TEXT } from "../lib/feature-text.ts";
import { JobsWatchPage } from "./JobsWatch.tsx";

type Flash = { ok: boolean; message: string };
type Control = "pause" | "resume" | "enable" | "disable";

/** What a task does, in one sentence; one this page does not know shows its name alone. */
const PURPOSE: Readonly<Record<string, string>> = {
  cycle: FEATURE_TEXT.cycle.purpose,
  connector_sync: "Reads what is new in the connected accounts.",
  notifications: "Checks for problems and tells the channels chosen on Problems.",
  loops_sweep: "Looks through new mail for messages that wait for a reply.",
  loops_reply_judge: FEATURE_TEXT.replies.purpose,
  loops_extract: FEATURE_TEXT.promises.purpose,
  digest: FEATURE_TEXT.digest.purpose,
  digest_advice: FEATURE_TEXT.priorities.purpose,
  dedupe_auto: "Joins two pages when both are surely about the same person.",
  folder_sync: "Saves new and changed files from the folders this server watches.",
  published_works: "Saves new articles, episodes and videos from the feeds you publish in.",
};

/** `jobs`: the page was opened by a #jobs link, for the runs that failed or wait, narrowed to one kind when it names one. */
export function AutonomyPage({ jobs = null }: { jobs?: { kind: string | null } | null }) {
  const report = useAsync<DaemonsReport>(() => automationApi.daemons(), [], { intervalMs: 30_000 });
  const paused = useAsync<{ paths: PausedSpendPath[] }>(() => automationApi.pausedSpend(), [], { intervalMs: 60_000 });
  const now = useNow(15_000);
  const [flash, setFlash] = useState<Flash | null>(null);
  const [busy, setBusy] = useState(false);

  const act = async (work: () => Promise<string>, reload: () => void) => {
    setBusy(true);
    try {
      setFlash({ ok: true, message: await work() });
    } catch (e) {
      setFlash({ ok: false, message: describeError(e) });
    } finally {
      setBusy(false);
      reload();
    }
  };

  const control = (action: Control, daemon: string) => act(async () => {
    await automationApi.controlDaemon(action, daemon);
    const who = daemon === "all" ? "Every background task" : workName(daemon);
    return {
      pause: `${who} is paused. A run already going stops at its next checkpoint.`,
      resume: `${who} is resumed.`,
      enable: `${who} is switched on.`,
      disable: `${who} is switched off.`,
    }[action];
  }, report.reload);

  const resumeSpend = (path: string) => act(async () => {
    const r = await automationApi.resumeSpend(path);
    return r.resumed ? `${workName(path)} may spend again.` : `${workName(path)} was not paused.`;
  }, paused.reload);

  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            Tasks{" "}
            <InfoTip label="Tasks">
              The tasks Memrain runs on its own, such as syncing accounts or writing briefings, and
              what they may spend on AI. Pause one or all of them here; a paused task skips its scheduled runs until you resume
              it. A task that spent more than its limit stays paused until you resume it.
            </InfoTip>
          </h1>
          <PageIntro>What Memrain does on its own, when it runs, what failed, and how much it may spend.</PageIntro>
        </div>
        {report.data && (
          <div className="page-actions">
            {report.data.paused_all ? (
              <button className="btn btn-primary" disabled={busy} onClick={() => control("resume", "all")}>Resume all background tasks</button>
            ) : schedulerState(report.data) !== "off" && (
              <button className="btn btn-danger" disabled={busy} onClick={() => control("pause", "all")}>Pause all background tasks</button>
            )}
          </div>
        )}
      </div>

      {flash && (
        <div className={flash.ok ? "notice" : "warning-bar"} role={flash.ok ? "status" : "alert"}>
          {flash.message}
          <button className="btn-link flash-dismiss" onClick={() => setFlash(null)}>Dismiss</button>
        </div>
      )}

      <Section state={report}>
        {(r) => (
          <>
            <div className="status-line" role="status">
              <span className="status-cell">
                <span className={`dot dot-${r.scheduler.leader?.live ? "ok" : r.scheduler.enabled_here ? "warn" : "idle"}`} aria-hidden="true" />
                <span title={r.scheduler.enabled_here && r.scheduler.leader ? `Scheduler ${r.scheduler.leader.holder}` : undefined}>
                  {!r.scheduler.enabled_here
                    ? schedulerState(r) === "live" ? "Background tasks are off on this server; another one runs them." : "Background tasks are off on this server; nothing runs on a schedule here."
                    : r.scheduler.leader
                      ? `${r.scheduler.leader.live ? r.paused_all ? "The scheduler is answering" : "Background work is running" : "Background work isn't answering"}${r.scheduler.leader.tick_age_s === null ? "" : ` (last check ${r.scheduler.leader.tick_age_s} s ago)`}`
                      : "Background work hasn't started yet."}
                </span>
              </span>
              {r.paused_all && <span className="warn-text"> · All background tasks paused{r.paused_all.by ? ` by ${r.paused_all.by}` : ""}{r.paused_all.reason ? `: ${r.paused_all.reason}` : ""}</span>}
            </div>
            {!r.scheduler.enabled_here && <TurnOnSetting settingKey="MEMRAIN_DAEMONS" label="Turn on background tasks" />}

            <h2 className="section-title">
              All tasks{" "}
              <InfoTip label="All tasks">Pause skips a task's runs until you resume it. Turn off stops it until you turn it on.</InfoTip>
            </h2>
            <section className="panel">
              {r.daemons.length === 0 ? (
                <div className="empty-note">No background tasks are registered on this server.</div>
              ) : (
                <div className="table-wrap">
                  <table className="stack-table">
                    <thead>
                      <tr><th>Task</th><th>Status</th><th>Runs</th><th>Last run</th><th>Next run</th><th><span className="sr-only">Actions</span></th></tr>
                    </thead>
                    <tbody>
                      {r.daemons.map((d) => <DaemonLine key={d.name} d={d} report={r} now={now} busy={busy} onControl={control} />)}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </Section>

      <h2 className="section-title">
        Paused spending{" "}
        <InfoTip label="Paused spending">Features that call a paid AI model and were stopped because one call cost more than the amount set aside for it. Resume one to let it spend again.</InfoTip>
      </h2>
      <section className="panel">
        <Section state={paused} isEmpty={(d) => d.paths.length === 0} emptyText="Nothing is paused.">
          {(d) => (
            <div className="table-wrap">
              <table className="stack-table">
                <thead>
                  <tr><th>Feature</th><th>Why</th><th className="num">Set aside</th><th className="num">Cost</th><th>Paused</th><th><span className="sr-only">Actions</span></th></tr>
                </thead>
                <tbody>
                  {d.paths.map((p) => (
                    <tr key={p.path}>
                      <th scope="row">{workName(p.path)}</th>
                      <td data-label="Why">{p.reason}{p.model ? <span className="muted"> · {p.model}</span> : null}</td>
                      <td data-label="Set aside" className="num">{fmtUsd(p.heldUsd)}</td>
                      <td data-label="Cost" className="num">{fmtUsd(p.actualUsd)}</td>
                      <td data-label="Paused">{fmtAgo(p.pausedAt, now)}</td>
                      <td className="row-actions">
                        <button className="btn btn-secondary btn-sm" disabled={busy} aria-label={`Resume ${workName(p.path)}`} onClick={() => resumeSpend(p.path)}>
                          Resume
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>
      </section>

      <JobsWatchPage kind={jobs?.kind ?? null} shown={jobs !== null} ready={report.status !== "loading" && paused.status !== "loading"} />

      <SettingsSection
        title="Spending limits"
        intro="Paid work runs only once the first limit below is set, and nothing can spend past it."
        pick={capSettings}
        empty="No paid background task or feature on this server."
      />
    </>
  );
}

/** Whether some server runs the tasks now, is meant to and does not answer, or none is. */
const schedulerState = (r: DaemonsReport) => (r.scheduler.leader?.live ? "live" : r.scheduler.enabled_here ? "waiting" : "off");

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const two = (n: string) => n.padStart(2, "0");

/**
 * A schedule in words for the common cron shapes, with its time zone
 * ("0 7 * * * @ Europe/Berlin" → "Every day at 07:00 (Europe/Berlin)");
 * anything else, ranges and lists included, stays as written.
 */
export function cronText(schedule: string): string {
  if (schedule === "external") return "When something starts it";
  const at = schedule.indexOf(" @ ");
  const cron = at === -1 ? schedule : schedule.slice(0, at);
  const zone = at === -1 ? "" : ` (${schedule.slice(at + 3)})`;
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) return schedule;
  const [min, hour, dom, mon, dow] = f as [string, string, string, string, string];
  const inRange = (x: string, max: number) => /^\d{1,2}$/.test(x) && Number(x) <= max;
  const step = (x: string, max: number) => {
    const m = /^\*\/(\d{1,2})$/.exec(x);
    return m && Number(m[1]) >= 1 && Number(m[1]) <= max ? Number(m[1]) : null;
  };
  if (dom !== "*" || mon !== "*") return schedule;
  const words = (() => {
    if (dow === "*") {
      if (min === "*" && hour === "*") return "Every minute";
      if (step(min, 59) && hour === "*") return `Every ${step(min, 59)} minutes`;
      if (inRange(min, 59) && hour === "*") return `Every hour at :${two(min)}`;
      if (inRange(min, 59) && step(hour, 23)) return `Every ${step(hour, 23)} hours${min === "0" ? "" : ` at :${two(min)}`}`;
      if (inRange(min, 59) && inRange(hour, 23)) return `Every day at ${two(hour)}:${two(min)}`;
      return null;
    }
    if (inRange(min, 59) && inRange(hour, 23) && inRange(dow, 7)) return `Every ${DAYS[Number(dow) % 7]} at ${two(hour)}:${two(min)}`;
    return null;
  })();
  return words === null ? schedule : `${words}${zone}`;
}

function DaemonLine({ d, report, now, busy, onControl }: {
  d: DaemonRow;
  report: DaemonsReport;
  now: number;
  busy: boolean;
  onControl: (action: Control, daemon: string) => void;
}) {
  const scheduler = schedulerState(report);
  const view = daemonView(d, report.paused_all, scheduler);
  // The digest's own switch wins over the task's: your digest's state says what the task's row cannot.
  const digest = d.name === "digest" ? report.digest : undefined;
  const lastRun = digest?.last_sent_at ?? d.last_run_at;
  const runs = digest === undefined || (view.tone === "ok" && digest.blocker !== "feature_off" && digest.blocker !== "scheduler_off");
  return (
    <tr>
      <th scope="row">
        <span>{workName(d.name)}</span>{" "}
        <InfoTip label={workName(d.name)}>Its name on the server: <code>{d.name}</code>.</InfoTip>
        {d.paid && <span className="badge badge-write daemon-paid">paid</span>}
        {Object.hasOwn(PURPOSE, d.name) && <div className="muted small">{PURPOSE[d.name]}</div>}
      </th>
      <td data-label="Status">
        <span className="status-cell"><span className={`dot dot-${view.tone}`} aria-hidden="true" />{view.label}</span>
        {d.paused?.reason && <div className="muted small">{d.paused.reason}</div>}
        {digest && <div className="muted small">{digestLine(digest, now)}</div>}
      </td>
      <td data-label="Runs" title={d.schedule}>{cronText(d.schedule)}</td>
      <td data-label="Last run">
        {lastRun ? fmtAgo(lastRun, now) : "never"}
        {d.last_outcome && <div className="muted small">{runOutcome(d.last_outcome)}</div>}
      </td>
      <td data-label="Next run">{runs && scheduler === "live" && d.next_window ? fmtWindow(d.next_window) : "—"}</td>
      <td className="row-actions">
        {d.paused ? (
          <button className="btn btn-secondary btn-sm" disabled={busy} aria-label={`Resume ${workName(d.name)}`} onClick={() => onControl("resume", d.name)}>Resume</button>
        ) : (
          <button className="btn btn-secondary btn-sm" disabled={busy || !d.enabled} aria-label={`Pause ${workName(d.name)}`} onClick={() => onControl("pause", d.name)}>Pause</button>
        )}
        <button
          className="btn btn-secondary btn-sm"
          disabled={busy || d.env_disabled}
          title={d.env_disabled ? "Switched off by the server; it cannot be turned on here." : undefined}
          aria-label={`${d.enabled ? "Turn off" : "Turn on"} ${workName(d.name)}`}
          onClick={() => onControl(d.enabled ? "disable" : "enable", d.name)}
        >
          {d.enabled ? "Turn off" : "Turn on"}
        </button>
      </td>
    </tr>
  );
}

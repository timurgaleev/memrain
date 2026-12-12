import { useNow } from "../hooks.ts";
import { uptimeText, versionParts, type SettingsReport } from "../lib/settings.ts";
import { RestartButton } from "./RestartBanner.tsx";

const utc = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

function Fact({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="system-fact">
      <dt>{label}</dt>
      <dd>
        <span className="system-value">{value}</span>
        <span className="system-note">{note}</span>
      </dd>
    </div>
  );
}

// What is running and how it restarts, at the top of Settings whatever the
// filter or tab. The Restart button is always here; the banner below only
// adds it when saved changes wait.
export function SystemBlock({ report }: { report: SettingsReport }) {
  const now = useNow(60_000);
  const v = versionParts(report.process.version ?? "dev");
  const safe = report.safe_boot ?? null;
  const pending = report.settings.filter((s) => s.pendingRestart).length;

  const versionNote = v.version === "dev"
    ? "A local build without a release stamp."
    : v.ahead > 0
      ? `${v.ahead} ${v.ahead === 1 ? "change" : "changes"} after this release${v.dirty ? ", plus local edits" : ""}.`
      : v.dirty ? "This release, plus local edits." : "The release as published.";

  return (
    <section className="panel system-block" aria-labelledby="system-title">
      <div className="system-head">
        <div>
          <h2 className="panel-title" id="system-title">System</h2>
          <p className="system-lead">
            {pending > 0
              ? `${pending === 1 ? "1 saved change waits" : `${pending} saved changes wait`} for a restart.`
              : "Nothing waits for a restart."}
          </p>
        </div>
        <RestartButton report={report} variant={pending > 0 ? "primary" : "secondary"} />
      </div>
      <dl className="system-facts">
        <Fact label="Version" value={v.version} note={versionNote} />
        <Fact
          label="Running since"
          value={utc(report.process.started_at)}
          note={`Up ${uptimeText(report.process.started_at, now)}.`}
        />
        <Fact
          label="Comes back after a restart"
          value={report.process.supervised ? "Yes" : "No"}
          note={report.process.supervised ? "A supervisor starts it again." : "Nothing would start it again."}
        />
        {/* Safe boot on (older settings in use) or unknown (database unreadable) stays in view. */}
        {safe?.safe_mode && <Fact label="Safe boot" value="On" note="Running the last settings that worked." />}
        {safe === null && <Fact label="Safe boot" value="Unknown" note="The database could not be read." />}
      </dl>
      <details className="how system-more">
        <summary>More about this build</summary>
        <dl className="system-facts">
          <Fact label="Commit" value={v.commit ?? "—"} note={v.commit ? "The exact code running." : "Shown when the build names one."} />
          {safe !== null && !safe.safe_mode && <Fact label="Safe boot" value="Off" note="Running the saved settings." />}
          <Fact
            label="Last settings that worked"
            value={safe?.known_good_at ? utc(safe.known_good_at) : "None yet"}
            note={safe?.known_good_at ? "Confirmed a minute after a clean start." : "Recorded a minute after a clean start."}
          />
        </dl>
      </details>
    </section>
  );
}

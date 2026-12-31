import { advancedHref, isOn } from "../lib/features.ts";
import { editMode } from "../lib/settings.ts";
import { InfoTip } from "./InfoTip.tsx";
import { InlineSettingsPanel, LevelField, LockedSetting, useInlineSettings, type Level } from "./InlineSetting.tsx";

interface Alert { key: string; name: string; help?: string; levels?: readonly Level[] }

const ALERTS: readonly Alert[] = [
  {
    key: "MEMRAIN_ALERT_CONNECTOR_STALLED", name: "An account stops syncing",
    help: "Only for accounts whose sync is on. Quiet hours do not count.",
    levels: [
      { key: "MEMRAIN_ALERT_CONNECTOR_STALL_HOURS_MAIL", before: "Mail and calendars: after", after: "hours", min: 1 },
      { key: "MEMRAIN_ALERT_CONNECTOR_STALL_HOURS", before: "Everything else: after", after: "hours", min: 1 },
    ],
  },
  { key: "MEMRAIN_ALERT_CLIENT_SECRET_ENDING", name: "An app's secret is about to end", help: "For the apps you registered yourself with Google, Microsoft and others. 30 days before the end date you saved, and again 7 days before." },
  { key: "MEMRAIN_ALERT_JOBS_FAILING", name: "Tasks keep failing", levels: [{ key: "MEMRAIN_ALERT_JOBS_FAILING_COUNT", before: "More than", after: "failed runs in an hour", min: 1 }] },
  {
    key: "MEMRAIN_ALERT_DISK_LOW", name: "The server's disk is almost full",
    levels: [
      { key: "MEMRAIN_ALERT_DISK_LOW_PERCENT", before: "Less than", after: "% free", min: 1, max: 99 },
      { key: "MEMRAIN_ALERT_DISK_LOW_GB", before: "Or less than", after: "GB free", min: 1 },
    ],
  },
  { key: "MEMRAIN_ALERT_FOLDER_STOPPED", name: "A folder on the server stops being read", help: "Its drive or share has been away for 6 hours, or many of its files are gone at once. Saved pages stay either way." },
  { key: "MEMRAIN_ALERT_SOURCE_UNREAD", name: "Nobody can read some of the saved content", help: "Pages were saved from an account or an app, but no app may read them. What you marked private is left out." },
  { key: "MEMRAIN_ALERT_TELEGRAM_WEBHOOK", name: "The Telegram bot stops hearing messages", help: "This one is never sent to Telegram itself, so add another channel above to hear about it." },
  { key: "MEMRAIN_ALERT_WEBHOOK_FAILING", name: "VoiceNotes meetings are not saved", levels: [{ key: "MEMRAIN_ALERT_WEBHOOK_FAILING_COUNT", before: "After", after: "failures in a row", min: 1 }] },
];
const KEEP: Level = { key: "MEMRAIN_NOTIFICATIONS_RETENTION_DAYS", before: "Keep closed notifications for", after: "days", min: 1 };

/** "Tell me when": each alert as one line with its switch and the numbers that decide when it opens. */
export function AlertSettings() {
  const settings = useInlineSettings();
  return (
    <InlineSettingsPanel
      id="alert-settings"
      title="Tell me when"
      help={<>
        Each alert shows on this page and goes to the channels you added above. It closes by itself once the problem is
        gone. <a className="info-link" href={advancedHref("MEMRAIN_ALERT_")}>More alert settings</a>
      </>}
      settings={settings}
      keys={ALERTS.map((a) => a.key)}
      empty="This server has no alerts to choose from."
    >
      {() => (
        <ul className="alert-list">
          {ALERTS.map((a) => {
            const s = settings.row(a.key);
            if (!s) return null;
            const on = isOn(s);
            const locked = editMode(s) === "none";
            return (
              <li key={a.key}>
                <span className="alert-name">{a.name}{a.help && <> <InfoTip label={a.name}>{a.help}</InfoTip></>}</span>
                <span className="feature-control">
                  {locked && <LockedSetting s={s} />}
                  <button
                    type="button"
                    className={`switch-btn${on ? " on" : ""}`}
                    aria-pressed={on}
                    aria-label={a.name}
                    disabled={settings.busy || locked}
                    onClick={() => void settings.save(s, on ? "0" : "1", `“${a.name}” is ${on ? "off" : "on"}.`)}
                  >
                    {on ? "On" : "Off"}
                  </button>
                </span>
                {on && a.levels && <span className="alert-levels">{a.levels.map((l) => <LevelField key={l.key} level={l} settings={settings} />)}</span>}
              </li>
            );
          })}
          <li><LevelField level={KEEP} settings={settings} /></li>
        </ul>
      )}
    </InlineSettingsPanel>
  );
}

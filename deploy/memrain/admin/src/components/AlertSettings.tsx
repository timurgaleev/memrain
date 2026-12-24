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
      { key: "MEMRAIN_ALERT_CONNECTOR_STALL_HOURS_MAIL", before: "Mail and calendars: after", after: "hours" },
      { key: "MEMRAIN_ALERT_CONNECTOR_STALL_HOURS", before: "Everything else: after", after: "hours" },
    ],
  },
  { key: "MEMRAIN_ALERT_CLIENT_SECRET_ENDING", name: "An app's secret is about to end", help: "30 days before the end date you saved with your own OAuth app, and again 7 days before." },
  { key: "MEMRAIN_ALERT_JOBS_FAILING", name: "Background jobs keep failing", levels: [{ key: "MEMRAIN_ALERT_JOBS_FAILING_COUNT", before: "More than", after: "failed jobs in an hour" }] },
  {
    key: "MEMRAIN_ALERT_DISK_LOW", name: "The server's disk is almost full",
    levels: [
      { key: "MEMRAIN_ALERT_DISK_LOW_PERCENT", before: "Less than", after: "% free" },
      { key: "MEMRAIN_ALERT_DISK_LOW_GB", before: "Or less than", after: "GB free" },
    ],
  },
  { key: "MEMRAIN_ALERT_SOURCE_UNREAD", name: "Nobody can read a source", help: "A source holds pages, but no app and no key may read them. Sources you marked private are left out." },
  { key: "MEMRAIN_ALERT_TELEGRAM_WEBHOOK", name: "Your Telegram bot stops hearing you", help: "This one is never sent to Telegram itself, so add another channel above to hear about it." },
  { key: "MEMRAIN_ALERT_WEBHOOK_FAILING", name: "VoiceNotes recordings are not saved", levels: [{ key: "MEMRAIN_ALERT_WEBHOOK_FAILING_COUNT", before: "After", after: "failures in a row" }] },
];
const KEEP: Level = { key: "MEMRAIN_NOTIFICATIONS_RETENTION_DAYS", before: "Keep closed notifications for", after: "days" };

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

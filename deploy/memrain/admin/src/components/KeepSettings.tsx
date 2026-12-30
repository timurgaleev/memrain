import { advancedHref, nextValue } from "../lib/features.ts";
import { keepDays, keepLabel } from "../lib/keep.ts";
import { defaultText, editMode } from "../lib/settings.ts";
import { useConfirm } from "./Confirm.tsx";
import { InlineSettingsPanel, LockedSetting, useInlineSettings } from "./InlineSetting.tsx";

interface Keep { key: string; name: string; what: string; forever: string }

const KEEPS: readonly Keep[] = [
  { key: "MEMRAIN_CONNECTOR_RETENTION_DAYS_MAIL", name: "Mail", what: "mail", forever: "Forever" },
  { key: "MEMRAIN_CONNECTOR_RETENTION_DAYS_CHAT", name: "Chats from connected apps", what: "chats", forever: "Forever" },
  { key: "MEMRAIN_CONNECTOR_RETENTION_DAYS_CALENDAR", name: "Calendar events", what: "calendar events", forever: "Forever" },
  { key: "MEMRAIN_CONNECTOR_RETENTION_DAYS_MEETING", name: "Meetings from connected accounts", what: "meetings", forever: "Forever" },
  { key: "MEMRAIN_CONNECTOR_RETENTION_DAYS_FILE", name: "Files", what: "files", forever: "As long as the file exists" },
  { key: "MEMRAIN_CHAT_RETENTION_DAYS", name: "Questions asked in Ask", what: "questions and answers", forever: "Forever" },
];
// 0 keeps everything. Under 30 days a sync refuses to run, so nothing shorter is offered.
const CHOICES = [30, 90, 180, 365, 730, 1825, 0];

/** "How long we keep things": one choice per kind; a shorter time asks first, since it deletes. */
export function KeepSettings() {
  const settings = useInlineSettings();
  const [dialog, ask] = useConfirm();
  return (
    <>
    {dialog}
    <InlineSettingsPanel
      id="keep-settings"
      title="How long we keep things"
      help={<>
        Counted from the last time a mail thread, event or file changed. After that Memrain deletes its own copy; the original in the
        account stays. A page you edited yourself is never deleted this way, and neither is a meeting VoiceNotes recorded. An account may have its own time, which wins over
        this one. <a className="info-link" href={advancedHref("RETENTION_DAYS")}>All settings for this</a>
      </>}
      settings={settings}
      keys={KEEPS.map((k) => k.key)}
      empty="This server has no such settings."
    >
      {() => (
        <ul className="alert-list">
          {KEEPS.map((k) => {
            const s = settings.row(k.key);
            if (!s) return null;
            const now = keepDays(defaultText(nextValue(s)));
            const locked = editMode(s) === "none";
            const change = async (days: number) => {
              const shorter = days !== 0 && (now === 0 || days < now);
              if (shorter && !(await ask({
                title: `Delete ${k.what} older than ${keepLabel(days, k.forever)}?`,
                body: k.key === "MEMRAIN_CHAT_RETENTION_DAYS"
                  ? "Memrain deletes the messages in Ask older than that, and conversations left empty. Notes you saved from them stay. Deleted messages cannot be brought back."
                  : `Memrain deletes its copies of ${k.what} older than that, and what it learned from them. They cannot be brought back.`,
                action: "Delete older ones",
                danger: true,
              }))) return;
              await settings.save(s, String(days), `${k.name}: ${days === 0 ? "nothing is deleted by age" : `kept for ${keepLabel(days, k.forever)}`}.`);
            };
            return (
              <li key={k.key}>
                <label htmlFor={`keep-${k.key}`}>{k.name}</label>
                <span className="feature-control">
                  {locked && <LockedSetting s={s} />}
                  <select id={`keep-${k.key}`} value={now} disabled={settings.busy || locked} onChange={(e) => void change(Number(e.target.value))}>
                    {[...new Set([...CHOICES, now])].sort((a, b) => (a || Infinity) - (b || Infinity)).map((d) => (
                      <option key={d} value={d}>{keepLabel(d, k.forever)}</option>
                    ))}
                  </select>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </InlineSettingsPanel>
    </>
  );
}

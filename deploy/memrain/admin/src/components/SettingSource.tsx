import { settingsApi } from "../api-settings.ts";
import { useAsync } from "../hooks.ts";
import { lockText, originLabel, plainLabel, stateText, type SettingsReport, type SettingView } from "../lib/settings.ts";
import { InfoTip } from "./InfoTip.tsx";
import { RestartButton } from "./RestartBanner.tsx";

// A setting's value as a card shows it: the value (or ON/OFF), where it comes
// from (server environment, saved here, or the default), a waiting restart,
// and why it is locked, behind an (i). The same facts the Settings page shows.
export function SettingSource({ s, value }: { s: SettingView | null | undefined; value?: string }) {
  if (!s) return null;
  const state = stateText(s);
  const lock = lockText(s);
  const words = originLabel(s);
  return (
    <span className="setting-meta setting-source">
      <span className={`setting-state state-${value === "Not set" ? "muted" : state.tone}`}>{value ?? state.text}</span>
      <span className={`setting-origin origin-${s.locked ? "locked" : s.origin === "db" ? "db" : "default"}`}>{words}</span>
      {s.pendingRestart && <span className="setting-tag tag-pending">Waiting for a restart</span>}
      <InfoTip label={plainLabel(s.label)}>
        {lock ?? (s.apply === "live" ? "A change saved here applies at once." : "A change saved here applies after Memrain restarts.")}
        {" "}Setting name: <code>{s.key}</code>.
      </InfoTip>
    </span>
  );
}

/** The restart a saved change waits for, offered in place; nothing when no change waits. `version` reloads it after a save. */
export function PendingRestart({ version }: { version: number }) {
  const report = useAsync<SettingsReport>((signal) => settingsApi.list(signal), [version]);
  if (!report.data || !report.data.settings.some((s) => s.pendingRestart)) return null;
  return (
    <div className="turn-on">
      <span>Saved. It starts working after Memrain restarts.</span>
      <RestartButton report={report.data} variant="secondary" />
    </div>
  );
}

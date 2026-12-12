import { useCallback, useMemo, useState, type ReactNode } from "react";
import { settingsApi } from "../api-settings.ts";
import { useAsync } from "../hooks.ts";
import { buildHash } from "../lib/route.ts";
import type { SettingsReport, SettingView } from "../lib/settings.ts";
import { Section } from "./Tile.tsx";
import { SettingRow, type SettingRowActions } from "./SettingRow.tsx";
import { Toast, type ToastSpec } from "./Toast.tsx";

let toastSeq = 0;

// A slice of Settings shown on the page it belongs to (alerts on
// Notifications, caps on Autonomy). Same rows and same write path as Settings.
export function SettingsSection({ title, intro, pick, empty }: {
  title: string;
  intro: ReactNode;
  pick: (list: readonly SettingView[]) => SettingView[];
  empty: string;
}) {
  const report = useAsync<SettingsReport>((signal) => settingsApi.list(signal), []);
  const [toast, setToast] = useState<ToastSpec | null>(null);
  const closeToast = useCallback(() => setToast(null), []);
  const { reload } = report;
  const actions = useMemo<SettingRowActions>(() => ({
    onSaved: (message) => { setToast({ id: ++toastSeq, message }); reload(); },
    onReload: reload,
    onHistory: (key) => { window.location.hash = buildHash({ name: "settings", param: key }); },
  }), [reload]);

  return (
    <>
      <h2 className="section-title">{title}</h2>
      <p className="settings-section-intro">{intro}</p>
      <Section state={report} isEmpty={(r) => pick(r.settings).length === 0} emptyText={empty}>
        {(r) => (
          <>
            {r.database === "disabled" && (
              <div className="warning-bar" role="status">
                The server environment turns stored settings off (MEMRAIN_NO_DB_CONFIG=1), so a change saved here is not applied.
              </div>
            )}
            <section className="settings-group settings-embed" aria-label={title}>
              <ul className="setting-list">
                {pick(r.settings).map((s) => (
                  <SettingRow key={s.key} s={r.database === "unavailable" ? { ...s, locked: true } : s} actions={actions} />
                ))}
              </ul>
            </section>
          </>
        )}
      </Section>
      <Toast toast={toast} onClose={closeToast} />
    </>
  );
}

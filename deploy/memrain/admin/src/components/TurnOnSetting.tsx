import { useState } from "react";
import { settingsApi } from "../api-settings.ts";
import { useAsync } from "../hooks.ts";
import { ApiError } from "../lib/passkey-fetch.ts";
import { CeremonyError, failureCode, withReauth } from "../lib/passkey-ceremony.ts";
import { passkeyErrorCopy } from "../lib/passkey.ts";
import { lockText, stateText, writeErrorText, type SettingView, type SettingsReport } from "../lib/settings.ts";
import { InfoTip } from "./InfoTip.tsx";
import { RestartButton } from "./RestartBanner.tsx";

/** Whether the setting already holds what this control would store: a switch that is on, or any value at all. */
function hasValue(s: SettingView): boolean {
  return s.type === "flag" ? stateText(s).tone === "on" : (s.value ?? "") !== "";
}

/**
 * Store one setting through the Settings page's save path: the same server
 * checks, Change history row and passkey step-up. Never throws.
 */
export async function saveSetting(s: SettingView, value: string | null): Promise<{ ok: true; applied: "live" | "restart"; warning?: string } | { ok: false; text: string }> {
  return saveSettings([{ s, value }]);
}

/** Several settings in one all-or-nothing batch through the same path; `applied` is "restart" when any of them waits for one. */
export async function saveSettings(changes: ReadonlyArray<{ s: SettingView; value: string | null }>): Promise<{ ok: true; applied: "live" | "restart"; warning?: string } | { ok: false; text: string }> {
  try {
    const out = await withReauth(() => settingsApi.save(changes.map(({ s, value }) => ({ key: s.key, value, expected_revision: s.dbRevision ?? null }))));
    const refused = out.results.find((r) => !r.ok);
    if (!out.ok || refused) return { ok: false, text: writeErrorText(refused && !refused.ok ? refused : { error: "unknown", message: "" }) };
    return { ok: true, applied: out.results.some((r) => r.ok && r.applied === "restart") ? "restart" : "live", ...(out.warning ? { warning: out.warning } : {}) };
  } catch (e) {
    return {
      ok: false,
      text: e instanceof CeremonyError || (e instanceof ApiError && (e.code === "reauth_required" || e.code === "cooldown"))
        ? passkeyErrorCopy(failureCode(e))
        : "The change could not be saved. Try again in a moment.",
    };
  }
}

/**
 * One button that stores a setting through the Settings page's own save path
 * (the same checks, Change history row and passkey step-up), in place of a
 * note that says to edit the server's .env. It shows nothing once the setting
 * holds a value, says so when the server environment decides it, and offers
 * the restart a saved change waits for.
 */
export function TurnOnSetting({ settingKey, value = "1", label }: { settingKey: string; value?: string; label: string }) {
  const report = useAsync<SettingsReport>((signal) => settingsApi.list(signal), []);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const s = report.data?.settings.find((x) => x.key === settingKey);
  // The settings could not be read: point at the page that changes them instead of showing nothing.
  if (report.status === "error" && !report.data) return <div className="turn-on"><a href="#settings">Open Settings</a></div>;
  if (!report.data || !s) return null;
  if (s.pendingRestart) {
    return (
      <div className="turn-on">
        <span>Saved. It starts working after Memrain restarts.</span>
        <RestartButton report={report.data} variant="secondary" />
      </div>
    );
  }
  if (hasValue(s)) return null;
  if (s.locked) {
    return (
      <div className="turn-on">
        <span className="muted">The server's own configuration decides this, so it cannot be changed here.</span>
        <InfoTip label={s.label}>{lockText(s)}</InfoTip>
      </div>
    );
  }

  const save = async () => {
    setBusy(true);
    setFailure(null);
    const out = await saveSetting(s, value);
    setBusy(false);
    if (out.ok) report.reload();
    else setFailure(out.text);
  };

  return (
    <div className="turn-on">
      <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void save()}>
        {busy ? "Saving…" : label}
      </button>
      {s.risk !== "low" && <span className="muted small">Asks for your passkey.</span>}
      {failure && <span className="setting-error" role="alert">{failure}</span>}
    </div>
  );
}

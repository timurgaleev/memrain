import { useId, useState, type ReactNode } from "react";
import { settingsApi } from "../api-settings.ts";
import { useAsync, type AsyncState } from "../hooks.ts";
import { nextValue } from "../lib/features.ts";
import { SETTINGS_OFF, defaultText, afterRestart, editMode, lockText, originLabel, unchanged, type SettingsReport, type SettingView } from "../lib/settings.ts";
import { InfoTip } from "./InfoTip.tsx";
import { PendingRestart } from "./SettingSource.tsx";
import { Section } from "./Tile.tsx";
import { saveSetting } from "./TurnOnSetting.tsx";

// Settings as plain sentences on the page they belong to: "Delete mail pages
// after 90 days". Same keys and save path as their rows under Settings.

export interface InlineSettings {
  report: AsyncState<SettingsReport>;
  busy: boolean;
  message: { ok: boolean; text: string } | null;
  saves: number;
  /** The setting by its key, locked while the database cannot be read. */
  row: (key: string) => SettingView | undefined;
  save: (s: SettingView, value: string | null, said: string) => Promise<void>;
  /** Takes the last result away: what was typed since is about something else. */
  quiet: () => void;
}

export function useInlineSettings(): InlineSettings {
  const report = useAsync<SettingsReport>((signal) => settingsApi.list(signal), []);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<InlineSettings["message"]>(null);
  const [saves, setSaves] = useState(0);
  const { reload } = report;
  return {
    report, busy, message, saves,
    quiet: () => setMessage(null),
    row: (key) => {
      const s = report.data?.settings.find((x) => x.key === key);
      return s && report.data?.database === "unavailable" ? { ...s, locked: true } : s;
    },
    save: async (s, value, said) => {
      setBusy(true);
      setMessage(null);
      const out = await saveSetting(s, value);
      setBusy(false);
      setMessage(!out.ok ? { ok: false, text: out.text } : out.warning ? { ok: false, text: out.warning } : { ok: true, text: said });
      if (out.ok) setSaves((n) => n + 1);
      // After a refusal too: a conflict is fixed by the fresh revision.
      reload();
    },
  };
}

/** A panel of inline settings: loading, failed and empty states, the note when saves have no effect, the last result, a waiting restart. */
export function InlineSettingsPanel({ id, title, help, settings, keys, empty, children }: {
  id: string;
  title: string;
  help: ReactNode;
  settings: InlineSettings;
  keys: readonly string[];
  empty: string;
  children: () => ReactNode;
}) {
  const { report, message, saves } = settings;
  return (
    <section className="panel mt-4" aria-labelledby={id}>
      <header className="panel-head">
        <h2 className="panel-title" id={id}>{title} <InfoTip label={title}>{help}</InfoTip></h2>
      </header>
      <Section state={report} isEmpty={(r) => !r.settings.some((s) => keys.includes(s.key))} emptyText={empty}>
        {(r) => (
          <>
            {r.database === "disabled" && <div className="warning-bar" role="status">{SETTINGS_OFF}</div>}
            {children()}
            {message && <p className={message.ok ? "setting-ok" : "setting-error"} role={message.ok ? "status" : "alert"}>{message.text}</p>}
            <PendingRestart version={saves} />
          </>
        )}
      </Section>
    </section>
  );
}

export function LockedSetting({ s }: { s: SettingView }) {
  return (
    <span className="feature-locked">
      <span className="setting-origin origin-locked">{s.lockReason ? originLabel(s) : "Cannot be changed now"}</span>
      <InfoTip label="Why it cannot be changed here">{lockText(s) ?? "It cannot be changed right now."}</InfoTip>
    </span>
  );
}

export interface Level {
  key: string;
  before: string;
  after: string;
  /** A dollar amount: cents allowed. */
  money?: boolean;
  /** The numbers the server uses as they are; it puts its own in place of any other. */
  min?: number;
  max?: number;
  /** Said once an emptied field put the server's own number back; without it an empty field changes nothing. */
  cleared?: string;
}

/** A number inside its sentence, saved when the field is left or Enter is pressed, only when it changed. What is no number is said beside it. */
export function LevelField({ level, settings, onCommit }: {
  level: Level;
  settings: InlineSettings;
  /** Asked before the save, for a change that needs a confirmation; false leaves the old number. */
  onCommit?: (value: number, now: string) => Promise<boolean>;
}) {
  const s = settings.row(level.key);
  if (!s) return null;
  const saved = defaultText(nextValue(s));
  // A number from before these limits, or from the server's own configuration: what counts is shown.
  const text = Number(saved) < (level.min ?? 0) ? defaultText(s.default) : Number(saved) > (level.max ?? Infinity) ? String(level.max) : saved;
  const now = /^[\d.]+$/.test(text) ? text : "";
  return <LevelInput key={`${now}:${settings.saves}`} level={level} s={s} now={now} settings={settings} onCommit={onCommit} />;
}

function LevelInput({ level, s, now, settings, onCommit }: {
  level: Level; s: SettingView; now: string; settings: InlineSettings; onCommit: ((value: number, now: string) => Promise<boolean>) | undefined;
}) {
  const errorId = useId();
  const [draft, setDraft] = useState(now);
  const [problem, setProblem] = useState("");
  const text = draft.trim();
  const good = level.money ? /^\d{1,6}(?:\.\d{1,2})?$/.test(text) : /^\d{1,6}$/.test(text) && Number(text) >= (level.min ?? 0) && Number(text) <= (level.max ?? Infinity);
  const wanted = level.money ? "Enter an amount in dollars, such as 2.50"
    : level.max !== undefined ? `Enter a whole number from ${level.min ?? 0} to ${level.max}` : level.min ? `Enter a whole number of ${level.min} or more` : "Enter a whole number, such as 10";
  const locked = editMode(s) === "none";
  const waits = afterRestart(s, now, (v) => (level.money ? `$${v}` : level.after.startsWith("%") ? `${v}%` : v));
  const commit = async (unreadable: boolean) => {
    // A field holding something that is no number reads as empty too: that is a typo, not a wish.
    if (text === "" && !unreadable && level.cleared && !settings.busy && !locked) {
      if (s.dbValue !== null) await settings.save(s, null, level.cleared);
      // Refused, or nothing was set here: the field shows what counts again.
      setDraft(now);
      return;
    }
    if (settings.busy || locked || (text === "" && !unreadable && now === "")) return;
    if (!good) {
      settings.quiet();
      setProblem(`${wanted}. ${unchanged(level.money && now !== "" ? `$${now}` : now, waits)}`);
      return;
    }
    if (Number(text) === Number(now || NaN)) return;
    const value = String(Number(text));
    if (onCommit && !(await onCommit(Number(value), now))) { setDraft(now); return; }
    await settings.save(s, value, `Saved: ${level.before.charAt(0).toLowerCase()}${level.before.slice(1)} ${value} ${level.after}.`);
  };
  return (
    <span className="level-row">
      <label className="alert-level">
        <span>{level.before}</span>
        <input
          type="number" inputMode={level.money ? "decimal" : "numeric"} min={level.min ?? 0} max={level.max} step={level.money ? 0.01 : 1} value={draft}
          disabled={settings.busy || locked} aria-invalid={(text !== "" && !good) || problem !== "" || undefined}
          aria-describedby={problem ? errorId : undefined}
          onChange={(e) => { setDraft(e.target.value); setProblem(""); }}
          onBlur={(e) => void commit(e.currentTarget.validity.badInput)}
          onKeyDown={(e) => { if (e.key === "Enter") e.currentTarget.blur(); }}
        />
        <span>{level.after}</span>
      </label>
      {locked && <LockedSetting s={s} />}
      {problem ? <span id={errorId} className="setting-error" role="alert">{problem}</span> : waits && <span className="muted small">{waits}</span>}
    </span>
  );
}

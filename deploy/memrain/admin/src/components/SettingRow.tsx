import { useId, useState, type FormEvent } from "react";
import { settingsApi } from "../api-settings.ts";
import { ApiError } from "../lib/passkey-fetch.ts";
import { CeremonyError, failureCode, withReauth } from "../lib/passkey-ceremony.ts";
import { passkeyErrorCopy } from "../lib/passkey.ts";
import {
  choiceLabel,
  plainLabel,
  draftProblem,
  editMode,
  lockText,
  originLabel,
  stateText,
  writeErrorText,
  type SettingView,
  type SettingWriteError,
} from "../lib/settings.ts";

const ORIGIN_TONE: Record<string, string> = {
  Default: "default",
  Database: "db",
  Secret: "secret",
  "Set by your host": "locked",
  "Environment only": "locked",
  "Locked by environment": "locked",
  "Locked by environment (empty)": "locked",
};

/** Where a value comes from, as the owner says it; the default needs no word at all. */
const ORIGIN_WORDS: Record<string, string> = { Database: "Changed here" };

const OVERRIDE_NOTE: Record<NonNullable<SettingView["overriddenBy"]>, string> = {
  search_mode: "Brain-wide default: a search mode or a per-call option can override it.",
  per_call: "Brain-wide default: a per-call option can override it.",
};

export interface SettingRowActions {
  /** A change was stored: say so and reload the list. */
  onSaved: (message: string) => void;
  /** Throw away local state and load the list again (after a conflict). */
  onReload: () => void;
  /** Open the change history filtered to this setting. */
  onHistory: (key: string) => void;
}

interface Failure {
  text: string;
  conflict: boolean;
}

function failureOf(e: unknown): Failure {
  if (e instanceof CeremonyError || (e instanceof ApiError && (e.code === "reauth_required" || e.code === "cooldown"))) {
    return { text: passkeyErrorCopy(failureCode(e)), conflict: false };
  }
  return { text: "The change could not be saved. Try again in a moment.", conflict: false };
}

// One setting: its state as words (never colour alone), where the value comes
// from, whether it needs a restart, why it is locked, and the edit it allows.
export function SettingRow({ s, actions }: { s: SettingView; actions: SettingRowActions }) {
  const state = stateText(s);
  const origin = originLabel(s);
  const lock = lockText(s);
  const mode = editMode(s);
  const cliValue = s.type === "flag" ? "1|0" : "<value>";
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const stepUp = s.risk !== "low";

  const save = async (value: string | null): Promise<boolean> => {
    setBusy(true);
    setFailure(null);
    try {
      const out = await withReauth(() => settingsApi.save([{ key: s.key, value, expected_revision: s.dbRevision ?? null }]));
      const mine = out.results.find((r) => r.key === s.key);
      if (!out.ok || !mine?.ok) {
        const err: SettingWriteError = mine && !mine.ok ? mine : { error: "unknown", message: "" };
        setFailure({ text: writeErrorText(err), conflict: err.error === "conflict" });
        return false;
      }
      const when = mine.applied === "live" ? "It applies now." : "It applies after Memrain restarts.";
      actions.onSaved(value === null ? `${s.label} is back to its default. ${when}` : `Saved ${s.label}. ${when}`);
      return true;
    } catch (e) {
      setFailure(failureOf(e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  // A saved change waiting for a restart is what the switch flips from, not the running value.
  const flagOn = s.dbValue === "1" || s.dbValue === "0" ? s.dbValue === "1" : state.tone === "on";
  const canReset = mode !== "none" && mode !== "host" && s.dbValue !== null;
  const tighter = s.guardAllowed?.slice(1) ?? [];

  return (
    <li className={`setting-row${editing ? " is-editing" : ""}`} aria-busy={busy || undefined}>
      <div className="setting-main">
        <div className="setting-name">
          <span className="setting-label">{plainLabel(s.label)}</span>
          {s.risk === "guard" && <span className="setting-tag tag-guard">Security guard</span>}
          {s.paid && <span className="setting-tag">Costs money</span>}
        </div>
        {lock && <p className="setting-note">{lock}</p>}
        {mode === "host" && (
          <p className="setting-note">A security guard with no single safe direction, so it is changed on the host only.</p>
        )}
        {mode === "choice" && tighter.length === 0 && (
          <p className="setting-note">At its strictest. Loosening a security guard is done on the host.</p>
        )}
        {s.invalid && (
          <p className="setting-note setting-invalid">
            The stored value{s.dbValue !== null ? ` (${s.dbValue})` : ""} fails its check: {s.invalid}. Memrain applies it as
            stored, and the setting may refuse it at start-up.
          </p>
        )}
        <details className="setting-help">
          <summary>What it does</summary>
          <p>{s.doc}</p>
          {s.overriddenBy && <p>{OVERRIDE_NOTE[s.overriddenBy]}</p>}
          <dl>
            <div><dt>Setting name</dt><dd><code className="setting-key">{s.key}</code></dd></div>
            <div><dt>Default</dt><dd>{s.default ?? "built-in, see the configuration reference"}</dd></div>
            {s.dbUpdatedAt && <div><dt>Stored</dt><dd>{s.dbUpdatedAt.slice(0, 19)}</dd></div>}
            {!s.locked && (
              <div><dt>On the server</dt><dd><code>memrain config set {s.key} {cliValue}</code></dd></div>
            )}
          </dl>
          {s.class === "behaviour" && (
            <button type="button" className="btn-link setting-history-link" onClick={() => actions.onHistory(s.key)}>
              Change history
            </button>
          )}
        </details>
      </div>
      <div className="setting-side">
        <div className="setting-meta">
          <span className={`setting-state state-${state.tone}`}>{state.text}</span>
          {origin !== "Default" && <span className={`setting-origin origin-${ORIGIN_TONE[origin] ?? "default"}`}>{s.setAtInstall ? "Set at install" : ORIGIN_WORDS[origin] ?? origin}</span>}
          {s.pendingRestart && <span className="setting-tag tag-pending">Waiting for a restart</span>}
        </div>
        {!s.pendingRestart && !s.locked && s.apply === "restart" && <span className="muted small">applies after a restart</span>}
        {!editing && (mode === "toggle" || mode === "input" || (mode === "choice" && tighter.length > 0) || canReset) && (
          <div className="setting-actions">
            {mode === "toggle" && (
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void save(flagOn ? "0" : "1")}>
                {busy ? "Saving…" : flagOn ? "Turn off" : "Turn on"}
              </button>
            )}
            {(mode === "input" || (mode === "choice" && tighter.length > 0)) && (
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => { setFailure(null); setEditing(true); }}>
                {mode === "choice" ? "Tighten…" : "Change…"}
              </button>
            )}
            {canReset && (
              <button type="button" className="btn-link setting-reset" disabled={busy} onClick={() => void save(null)}>
                Reset to default
              </button>
            )}
          </div>
        )}
      </div>
      {editing && (
        <SettingEditor
          s={s}
          mode={mode === "choice" ? "choice" : "input"}
          choices={tighter}
          busy={busy}
          stepUp={stepUp}
          onCancel={() => { setEditing(false); setFailure(null); }}
          onSave={async (v) => { if (await save(v)) setEditing(false); }}
        />
      )}
      {failure && (
        <div className="setting-error" role="alert">
          <span>{failure.text}</span>
          {failure.conflict && (
            <button type="button" className="btn-link" onClick={() => { setFailure(null); setEditing(false); actions.onReload(); }}>
              Use theirs
            </button>
          )}
        </div>
      )}
    </li>
  );
}

function SettingEditor({ s, mode, choices, busy, stepUp, onCancel, onSave }: {
  s: SettingView;
  mode: "input" | "choice";
  choices: string[];
  busy: boolean;
  stepUp: boolean;
  onCancel: () => void;
  onSave: (value: string) => Promise<void>;
}) {
  const id = useId();
  const stored = s.dbValue ?? s.value ?? "";
  const [draft, setDraft] = useState(mode === "choice" ? choices[0] ?? "" : stored === "***" || s.masked ? "" : stored);
  const [touched, setTouched] = useState(false);
  const problem = mode === "input" ? draftProblem(s, draft) : null;
  const showProblem = touched && problem !== null;

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (problem === null) void onSave(draft);
  };

  return (
    <form className="setting-edit" onSubmit={submit} onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }}>
      <label htmlFor={id}>{mode === "choice" ? `Tighten ${s.label} to` : `New value for ${s.label}`}</label>
      <div className="setting-edit-controls">
        {mode === "choice" ? (
          <select id={id} value={draft} onChange={(e) => setDraft(e.target.value)} disabled={busy}>
            {choices.map((c) => <option key={c} value={c}>{choiceLabel(s, c)}</option>)}
          </select>
        ) : (
          <input
            id={id}
            value={draft}
            inputMode={s.type === "int" ? "numeric" : undefined}
            autoComplete="off"
            spellCheck={false}
            autoFocus
            disabled={busy}
            aria-invalid={showProblem || undefined}
            aria-describedby={showProblem ? `${id}-problem` : `${id}-hint`}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => setTouched(true)}
          />
        )}
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy || (touched && problem !== null)}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
      {showProblem
        ? <p id={`${id}-problem`} className="setting-edit-problem">{problem}</p>
        : (
          <p id={`${id}-hint`} className="setting-edit-hint">
            {s.default !== null ? `Default: ${s.default}. ` : ""}
            {stepUp ? "Saving asks for your passkey. " : ""}
            {s.apply === "restart" ? "Applies after Memrain restarts." : "Applies now."}
          </p>
        )}
    </form>
  );
}

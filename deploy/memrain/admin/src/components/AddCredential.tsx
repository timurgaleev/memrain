import { useId, useState, type ReactNode } from "react";
import { api } from "../api.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";
import { errorSentence } from "../lib/error-text.ts";
import { CLAUDE_CODE_CALLBACK } from "../lib/app-setup.ts";
import { CHATGPT_CALLBACK, CLAUDE_AI_CALLBACKS } from "../lib/onboarding.ts";
import { AppSetup } from "./AppSetup.tsx";
import { CopyField } from "./CopyField.tsx";
import { Dialog } from "./Dialog.tsx";
import { InfoTip } from "./InfoTip.tsx";

// "Add an app" and "Create a key": the two ways to let something new into
// Memrain. Both ask in plain words, keep their errors inside the dialog, and show
// the new secret once, with the setup for the app it was made for.

export interface SourceChoice { id: string; name: string }

const APPS = [
  { id: "claude", name: "Claude", about: "The website, desktop and phone app", uris: CLAUDE_AI_CALLBACKS },
  { id: "chatgpt", name: "ChatGPT", about: "The website, desktop and phone app", uris: [CHATGPT_CALLBACK] },
  { id: "claude-code", name: "Claude Code", about: "The command-line tool", uris: [CLAUDE_CODE_CALLBACK] },
  { id: "other", name: "Other", about: "Any app that gives you an address for signing in", uris: null },
] as const;

/** One address per line or separated by commas. */
export const addressList = (typed: string) => typed.split(/[\s,]+/).filter(Boolean);

function Choices<T extends string>({ legend, value, options, onChange }: {
  legend: ReactNode;
  value: T;
  options: readonly { id: T; name: string; about: string }[];
  onChange: (id: T) => void;
}) {
  const group = useId();
  return (
    <fieldset className="pick-list">
      <legend className="field-label">{legend}</legend>
      {options.map((o) => (
        <label key={o.id} className="pick-card">
          <input type="radio" name={group} value={o.id} checked={value === o.id} onChange={() => onChange(o.id)} />
          <span><strong>{o.name}</strong><span className="pick-about">{o.about}</span></span>
        </label>
      ))}
    </fieldset>
  );
}

type Access = "save" | "read";
const ACCESS = [
  { id: "save", name: "Read and save (recommended)", about: "Answers from your notes and can add to them" },
  { id: "read", name: "Only read", about: "Answers from your notes and never changes them" },
] as const;

const HOUR = 3600;
const SIGN_IN_LENGTHS = [[HOUR, "1 hour"], [8 * HOUR, "8 hours"], [24 * HOUR, "1 day"]] as const;

export function lengthWords(seconds: number | null): string {
  if (seconds === null) return "the usual time (1 hour)";
  const known = SIGN_IN_LENGTHS.find(([s]) => s === seconds);
  if (known) return known[1];
  return seconds < HOUR ? `${Math.round(seconds / 60)} minutes` : `${Math.round(seconds / HOUR * 10) / 10} hours`;
}

/** How long one sign-in lasts before the app renews it by itself. */
export function SignInLength({ value, onChange }: { value: number | null; onChange: (seconds: number | null) => void }) {
  const id = useId();
  const odd = value !== null && !SIGN_IN_LENGTHS.some(([s]) => s === value);
  return (
    <div className="field field-wide">
      <span className="label-row"><label className="field-label" htmlFor={id}>Sign-in length</label>
        <InfoTip label="Sign-in length">
          How long the app stays signed in before it renews the sign-in by itself. You do not have to sign in again. A shorter time limits
          what a stolen sign-in is worth.
        </InfoTip>
      </span>
      <select id={id} value={value ?? ""} onChange={(e) => onChange(e.target.value === "" ? null : Number(e.target.value))}>
        <option value="">Usual (1 hour)</option>
        {odd && <option value={value}>{lengthWords(value)}</option>}
        {SIGN_IN_LENGTHS.map(([s, words]) => <option key={s} value={s}>{words}</option>)}
      </select>
    </div>
  );
}

export function AddAppDialog({ sources, onClose, onDone }: { sources: readonly SourceChoice[]; onClose: () => void; onDone: () => void }) {
  const id = useId();
  const [app, setApp] = useState<(typeof APPS)[number]["id"]>("claude");
  const [typedName, setTypedName] = useState<string | null>(null);
  const [access, setAccess] = useState<Access>("save");
  const [address, setAddress] = useState("");
  const [ttl, setTtl] = useState<number | null>(null);
  const [saveTo, setSaveTo] = useState("default");
  const [alsoReads, setAlsoReads] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<{ client_id: string; client_secret: string | null; redirect_uris: string[] } | null>(null);

  const picked = APPS.find((a) => a.id === app)!;
  const name = typedName ?? (app === "other" ? "" : picked.name);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      const uris = picked.uris === null ? addressList(address) : [...picked.uris];
      const payload: Record<string, unknown> = { name: name.trim(), scopes: access === "save" ? "read write" : "read" };
      if (uris.length > 0) payload.redirect_uris = uris;
      if (ttl !== null) payload.token_ttl = ttl;
      const extra = alsoReads.filter((s) => s !== saveTo);
      if (saveTo !== "default" || extra.length > 0) payload.source = saveTo;
      if (extra.length > 0) payload.read = [saveTo, ...extra];
      const r = (await withReauth(() => api.registerClient(payload))) as { client_id: string; client_secret: string | null };
      setResult({ ...r, redirect_uris: uris });
      onDone();
    } catch (e) {
      setError(errorSentence(e));
    } finally {
      setBusy(false);
    }
  };

  if (result) {
    return (
      <Dialog title={`${name.trim()} is added`} onClose={onClose} wide keepOpen>
        <p className="dialog-text">
          {result.client_secret
            ? "One step is left: enter these details in the app. The client secret is shown only now, so do this before you click Done."
            : "One step is left: enter these details in the app."}
        </p>
        <AppSetup cred={{ kind: "oauth", clientId: result.client_id, clientSecret: result.client_secret, redirectUris: result.redirect_uris }} />
        <div className="dialog-actions"><button type="button" className="btn btn-primary" onClick={onClose}>Done</button></div>
      </Dialog>
    );
  }
  return (
    <Dialog title="Add an app" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <Choices legend="Which app?" value={app} options={APPS} onChange={setApp} />
        {app === "other" && (
          <div className="field field-wide mb-3">
            <span className="label-row"><label className="field-label" htmlFor={`${id}-uris`}>Sign-in address of the app</label>
              <InfoTip label="Sign-in address">
                The app shows it in its own settings, often as “callback” or “redirect URL”. It starts with https. Put several on separate
                lines. Leave it empty only for a program that runs without a person signing in.
              </InfoTip>
            </span>
            <textarea id={`${id}-uris`} rows={2} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="https://example.com/callback" />
          </div>
        )}
        <div className="field field-wide mb-3">
          <label className="field-label" htmlFor={`${id}-name`}>Name</label>
          <input id={`${id}-name`} value={name} autoComplete="off" onChange={(e) => setTypedName(e.target.value)} placeholder="How you will recognize it here" />
        </div>
        <Choices legend="What may it do?" value={access} options={ACCESS} onChange={setAccess} />
        <details className="advanced">
          <summary>Advanced</summary>
          <div className="advanced-fields">
            <SignInLength value={ttl} onChange={setTtl} />
            {sources.length > 1 && (
              <>
                <div className="field field-wide">
                  <label className="field-label" htmlFor={`${id}-save`}>Saves new notes into</label>
                  <select id={`${id}-save`} value={saveTo} onChange={(e) => setSaveTo(e.target.value)}>
                    {sources.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                </div>
                <fieldset className="plain-fieldset m-0">
                  <legend className="field-label">Also reads</legend>
                  <div className="source-checks">
                    {sources.filter((s) => s.id !== saveTo).map((s) => (
                      <label key={s.id} className="checkbox-label">
                        <input type="checkbox" checked={alsoReads.includes(s.id)}
                          onChange={(e) => setAlsoReads(e.target.checked ? [...alsoReads, s.id] : alsoReads.filter((x) => x !== s.id))} />
                        {s.name}
                      </label>
                    ))}
                  </div>
                </fieldset>
              </>
            )}
          </div>
        </details>
        {error && <p className="error-text dialog-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || name.trim() === ""}>{busy ? "Adding…" : "Add app"}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function CreateKeyDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const id = useId();
  const [name, setName] = useState("");
  const [access, setAccess] = useState<Access>("save");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [minted, setMinted] = useState<{ label: string; token: string } | null>(null);

  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      setMinted((await withReauth(() => api.mintApiKey(name.trim(), access === "save" ? ["read", "write"] : ["read"]))) as { label: string; token: string });
      onDone();
    } catch (e) {
      setError(errorSentence(e));
    } finally {
      setBusy(false);
    }
  };

  if (minted) {
    return (
      <Dialog title={`The key ${minted.label} is ready`} onClose={onClose} wide keepOpen>
        <p className="dialog-text">Copy it before you click Done. It is shown only now.</p>
        <div className="field-label">Key</div>
        <CopyField label="Key" value={minted.token} />
        <AppSetup cred={{ kind: "token", name: minted.label, token: minted.token }} />
        <div className="dialog-actions"><button type="button" className="btn btn-primary" onClick={onClose}>Done</button></div>
      </Dialog>
    );
  }
  return (
    <Dialog title="Create a key" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <p className="dialog-text">For a tool that takes a key instead of a sign-in, such as Cursor or a script.</p>
        <div className="field field-wide mb-3">
          <label className="field-label" htmlFor={id}>Name</label>
          <input id={id} value={name} maxLength={100} autoComplete="off" onChange={(e) => setName(e.target.value)} placeholder="For example: laptop" />
        </div>
        <Choices legend="What may it do?" value={access} options={ACCESS} onChange={setAccess} />
        {error && <p className="error-text dialog-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn btn-primary" disabled={busy || name.trim() === ""}>{busy ? "Creating…" : "Create key"}</button>
        </div>
      </form>
    </Dialog>
  );
}

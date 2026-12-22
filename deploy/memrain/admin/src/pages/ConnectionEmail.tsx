import { useEffect, useId, useState, type InputHTMLAttributes, type ReactNode } from "react";
import { InfoTip } from "../components/InfoTip.tsx";
import { saveSettings } from "../components/TurnOnSetting.tsx";
import { automationApi } from "../api-automation.ts";
import { settingsApi } from "../api-settings.ts";
import { useAsync } from "../hooks.ts";
import { ApiError } from "../lib/passkey-fetch.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";
import type { EmailReport } from "../lib/automation.ts";
import type { SettingsReport, SettingView } from "../lib/settings.ts";

const FIELDS = ["MEMRAIN_SMTP_HOST", "MEMRAIN_SMTP_PORT", "MEMRAIN_SMTP_SECURITY", "MEMRAIN_SMTP_USER", "MEMRAIN_SMTP_FROM"] as const;
type Field = (typeof FIELDS)[number];
type Values = Record<Field, string>;

const empty: Values = { MEMRAIN_SMTP_HOST: "", MEMRAIN_SMTP_PORT: "", MEMRAIN_SMTP_SECURITY: "", MEMRAIN_SMTP_USER: "", MEMRAIN_SMTP_FROM: "" };

/** The server's own sentence for a refused call, else a short fallback. */
function errorText(e: unknown, fallback: string): string {
  const message = e instanceof ApiError ? e.body["message"] : undefined;
  return typeof message === "string" && message !== "" ? message : fallback;
}

/**
 * Channels → Email: the SMTP server the morning digest is emailed through.
 * Server, port, security, user and From are settings saved in one batch
 * (with the settings' own passkey step-up); the password is sealed on the
 * server, never shown again, and is kept only for the server and user it
 * was saved with. Send test email goes to the owner's address.
 */
export function EmailCard({ onDone, onError }: { onDone: (message: string) => void; onError: (e: unknown) => void }) {
  const report = useAsync<EmailReport>(() => automationApi.email(), []);
  const settings = useAsync<SettingsReport>((signal) => settingsApi.list(signal), []);
  const id = useId();
  const [values, setValues] = useState<Values>(empty);
  const [password, setPassword] = useState("");
  const [testTo, setTestTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);

  const defs = new Map((settings.data?.settings ?? []).filter((s) => (FIELDS as readonly string[]).includes(s.key)).map((s) => [s.key as Field, s]));
  // Fill the form from each load of the settings, not on every keystroke.
  useEffect(() => {
    const list = settings.data?.settings;
    if (!list) return;
    setValues(Object.fromEntries(FIELDS.map((k) => [k, list.find((s) => s.key === k)?.value ?? ""])) as Values);
  }, [settings.data]);

  if ((report.error && !report.data) || (settings.error && !settings.data)) {
    return <section className="panel"><p className="error-text" role="alert">Email settings could not be loaded.</p></section>;
  }
  if (!report.data || !settings.data) return <section className="panel"><div className="empty-note">Loading…</div></section>;
  const r = report.data;

  const reload = () => {
    report.reload();
    settings.reload();
  };
  const changed = FIELDS.filter((k) => {
    const s = defs.get(k);
    return s !== undefined && !s.locked && (s.value ?? "") !== values[k].trim();
  });

  const save = async () => {
    setBusy(true);
    setStatus(null);
    try {
      if (changed.length > 0) {
        const out = await saveSettings(changed.map((k) => ({ s: defs.get(k) as SettingView, value: values[k].trim() === "" ? null : values[k].trim() })));
        if (!out.ok) {
          setStatus({ ok: false, text: out.text });
          setBusy(false);
          return;
        }
      }
      if (password !== "") {
        await withReauth(() => automationApi.saveEmailPassword(password));
        setPassword("");
      }
      onDone("Email settings saved.");
    } catch (e) {
      setStatus({ ok: false, text: errorText(e, "The settings could not be saved.") });
    }
    setBusy(false);
    reload();
  };
  const removePassword = async () => {
    setBusy(true);
    try {
      await automationApi.removeEmailPassword();
      onDone("Password deleted.");
    } catch (e) {
      onError(e);
    }
    setBusy(false);
    reload();
  };
  const test = async () => {
    setBusy(true);
    setStatus(null);
    try {
      const res = await automationApi.testEmail(r.owner_email ? undefined : testTo.trim());
      setStatus({ ok: true, text: `Test email sent to ${res.to}. Check that it arrived, and look in the spam folder too.` });
    } catch (e) {
      setStatus({ ok: false, text: errorText(e, "The test email could not be sent.") });
    }
    setBusy(false);
  };

  const field = (k: Field, label: string, input: ReactNode) => {
    const s = defs.get(k);
    return (
      <div className="field">
        <label htmlFor={`${id}-${k}`}>{label}</label>
        {input}
        {s?.locked && <p className="hint">Set on the server; it cannot be changed here.</p>}
      </div>
    );
  };
  const text = (k: Field, props: InputHTMLAttributes<HTMLInputElement> = {}) => (
    <input
      id={`${id}-${k}`}
      value={values[k]}
      disabled={busy || defs.get(k)?.locked}
      spellCheck={false}
      autoComplete="off"
      onChange={(e) => setValues((v) => ({ ...v, [k]: e.target.value }))}
      {...props}
    />
  );
  const pw = r.password;

  return (
    <section className="panel provider-panel" aria-labelledby={`${id}-title`}>
      <div className="panel-head">
        <h3 className="panel-title" id={`${id}-title`}>Email</h3>
        {r.ready ? <span className="badge badge-read">Ready</span> : <span className="badge">Not set up</span>}
      </div>
      <p className="hint">
        Send the morning digest by email through your own mail server or relay. Each email has an unsubscribe link, and no
        tracking.{" "}
        <InfoTip label="Which mail server to use">
          Use an address on your own domain as the From address, and set up SPF and DKIM for that domain at your mail
          provider, or digests land in spam. Microsoft 365 and Google Workspace restrict plain SMTP sign-in: create an app
          password for the account (Google: Security, App passwords; Microsoft: Security info, App password, where your
          admin allows it) and use it as the password here. A sending relay is more reliable for automated mail: Amazon SES
          (SMTP credentials from the SES console), Postmark or Mailgun all give you a server name, a user and a password for
          this form. Port 587 with STARTTLS or port 465 with TLS; the connection is always encrypted and the server's
          certificate is checked.
        </InfoTip>
      </p>
      {!r.vault.ready && <p className="error-text" role="alert">The connector key is not set, so a password cannot be stored. {r.vault.reason}</p>}
      {!r.unsubscribe_links && <p className="hint">The brain needs its https address set before digest emails can carry an unsubscribe link.</p>}
      {r.problems.length > 0 && <p className="hint">Still missing: {r.problems.join("; ")}.</p>}
      {pw.stale && <p className="error-text" role="alert">The server or user name changed since the password was saved. Enter the password again.</p>}

      <form className="connect-form" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        {field("MEMRAIN_SMTP_HOST", "SMTP server", text("MEMRAIN_SMTP_HOST", { placeholder: "smtp.example.com" }))}
        {field("MEMRAIN_SMTP_PORT", "Port", text("MEMRAIN_SMTP_PORT", { placeholder: "587", inputMode: "numeric" }))}
        {field("MEMRAIN_SMTP_SECURITY", "Connection security", (
          <select
            id={`${id}-MEMRAIN_SMTP_SECURITY`}
            value={values.MEMRAIN_SMTP_SECURITY}
            disabled={busy || defs.get("MEMRAIN_SMTP_SECURITY")?.locked}
            onChange={(e) => setValues((v) => ({ ...v, MEMRAIN_SMTP_SECURITY: e.target.value }))}
          >
            <option value="">Automatic (TLS on port 465, else STARTTLS)</option>
            <option value="starttls">STARTTLS</option>
            <option value="tls">TLS</option>
          </select>
        ))}
        {field("MEMRAIN_SMTP_USER", "User name", text("MEMRAIN_SMTP_USER", { placeholder: "digest@example.com" }))}
        <div className="field">
          <label htmlFor={`${id}-password`}>{pw.set && !pw.stale ? "Replace password" : "Password"}</label>
          <input
            id={`${id}-password`}
            type="password"
            value={password}
            disabled={busy || !r.vault.ready}
            autoComplete="new-password"
            placeholder={pw.set && !pw.stale ? "Saved; leave empty to keep it" : ""}
            onChange={(e) => setPassword(e.target.value)}
          />
        </div>
        {field("MEMRAIN_SMTP_FROM", "From", text("MEMRAIN_SMTP_FROM", { placeholder: "Memrain <digest@example.com>" }))}
        <div className="attention-actions">
          <button className="btn btn-primary" type="submit" disabled={busy || (changed.length === 0 && password === "")}>{busy ? "Saving…" : "Save"}</button>
          {pw.set && <button className="btn btn-danger" type="button" disabled={busy} onClick={() => void removePassword()}>Delete password</button>}
        </div>
      </form>

      <div className="attention-actions">
        {r.owner_email === null && (
          <input aria-label="Send the test to" type="email" placeholder="you@example.com" value={testTo} disabled={busy} onChange={(e) => setTestTo(e.target.value)} />
        )}
        <button
          className="btn"
          type="button"
          disabled={busy || !r.ready || changed.length > 0 || (r.owner_email === null && testTo.trim() === "")}
          onClick={() => void test()}
        >
          Send test email
        </button>
        {r.owner_email !== null && <span className="muted small">to {r.owner_email}</span>}
      </div>
      {status && <p className={status.ok ? "hint" : "error-text"} role={status.ok ? "status" : "alert"}>{status.text}</p>}
    </section>
  );
}

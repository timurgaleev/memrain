import React, { useEffect, useState } from "react";
import { api, passkeyApi } from "../api";
import { errorCodeOf, normalizeRecoveryInput, passkeyErrorCopy, setEnrollSource } from "../lib/passkey.ts";
import { PublicAddressTip } from "../components/PublicAddressTip.tsx";
import { passkeySignIn, passkeysUsableHere, signInErrorCopy } from "../lib/passkey-ceremony.ts";

/** `unknown`: the server did not answer the question, which says nothing about whether passkeys work. */
type PasskeyState = "checking" | "ready" | "unconfigured" | "unsupported" | "unknown";

// Trust model: the bootstrap token is NEVER stored in browser JS state (no
// localStorage/sessionStorage, no React state past the submit). After a
// successful POST /admin/login it lives only in the HttpOnly cookie the server
// sets. Magic-link URLs use single-use server nonces, not the token itself.
export function LoginPage({ onLogin }: { onLogin: () => void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const [passkey, setPasskey] = useState<PasskeyState>("checking");
  const [asked, setAsked] = useState(0);
  const [passkeyError, setPasskeyError] = useState("");
  const [signingIn, setSigningIn] = useState(false);

  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState("");
  const [codeBusy, setCodeBusy] = useState(false);

  useEffect(() => {
    let live = true;
    setPasskey("checking");
    passkeyApi.status()
      .then((r) => {
        if (!live) return;
        if (!r.ok) setPasskey("unknown");
        else if (r.body.available === true) setPasskey(passkeysUsableHere() ? "ready" : "unsupported");
        else setPasskey("unconfigured");
      })
      .catch(() => { if (live) setPasskey("unknown"); });
    return () => { live = false; };
  }, [asked]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setLoading(true);
    try {
      await api.login(token);
      setToken(""); // don't persist — the cookie is the session now
      onLogin();
    } catch {
      setError("That token is not right.");
    } finally {
      setLoading(false);
    }
  };

  const signInWithPasskey = async () => {
    setPasskeyError("");
    setSigningIn(true);
    try {
      await passkeySignIn();
      onLogin();
    } catch (e) {
      setPasskeyError(signInErrorCopy(e));
    } finally {
      setSigningIn(false);
    }
  };

  const useRecoveryCode = async (e: React.FormEvent) => {
    e.preventDefault();
    setCodeError("");
    const normalized = normalizeRecoveryInput(code);
    if (normalized === "") return;
    setCodeBusy(true);
    try {
      const r = await passkeyApi.recovery(normalized);
      if (!r.ok) {
        setCodeError(passkeyErrorCopy(errorCodeOf(r.status, r.body)));
        return;
      }
      setCode("");
      setEnrollSource("recovery");
      window.location.hash = "#enroll";
    } catch {
      setCodeError(passkeyErrorCopy("network"));
    } finally {
      setCodeBusy(false);
    }
  };

  const ready = passkey === "ready" && (
    <div className="mb-5">
      <button className="btn btn-primary w-full" onClick={signInWithPasskey} disabled={signingIn}>
        {signingIn ? "Waiting for your passkey…" : "Sign in with a passkey"}
      </button>
      {passkeyError && <div className="login-error" role="alert">{passkeyError}</div>}
      <div className="login-hint">Uses your device's fingerprint, face or screen lock. Nothing to type.</div>
      <div className="login-hint mt-1">First time here? Open the setup link you were sent.</div>
    </div>
  );
  const noPasskeys = (passkey === "unconfigured" || passkey === "unsupported" || passkey === "unknown") && (
    <div className="notice mb-5" role={passkey === "unknown" ? "alert" : undefined}>
      {passkey === "unknown"
        ? <>We could not check whether passkeys work here. <button type="button" className="btn-link" onClick={() => setAsked((n) => n + 1)}>Try again</button>, or use another way below.</>
        : passkey === "unconfigured"
        ? <>Passkeys do not work here yet: this Memrain has no web address set. Use the option below. <PublicAddressTip /></>
        : "This browser cannot use passkeys here. Open this page in Safari or Chrome over https, or use the options below."}
    </div>
  );
  const recovery = passkey !== "unconfigured" && (
    <details className="mb-4">
      <summary className="summary-muted">
        Use a recovery code
      </summary>
      <form onSubmit={useRecoveryCode} className="mt-3">
        <div className="mb-3">
          <input
            className="mono"
            aria-label="Recovery code"
            placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={40}
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </div>
        <button className="btn btn-secondary w-full" disabled={codeBusy || code.trim() === ""}>
          {codeBusy ? "Checking…" : "Continue"}
        </button>
        {codeError && <div className="login-error" role="alert">{codeError}</div>}
        <div className="login-hint">You will create a new passkey next. The code is used up once the passkey is created.</div>
      </form>
    </details>
  );
  const linkAndToken = (
    <>
      <div className="consent-panel text-sm text-secondary">
        Ask an AI app that is already connected to Memrain:
        <div className="operator-ask">
          "Give me the memrain admin login link"
        </div>
        <div className="mt-2 text-xs text-muted">
          It answers with a link that signs you in once.
        </div>
      </div>

      <details className="mb-4">
        <summary className="summary-muted">
          Use the server's admin token
        </summary>
        <form onSubmit={handleSubmit} className="mt-3">
          <div className="mb-3">
            <label htmlFor="login-token">Admin token</label>
            <input
              id="login-token"
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
            />
          </div>
          <button className="btn btn-primary w-full" disabled={loading || token.trim() === ""}>
            {loading ? "Signing in…" : "Sign in"}
          </button>
          {error && <div className="login-error" role="alert">{error}</div>}
        </form>
      </details>
    </>
  );

  return (
    <div className="login-page">
      <div className="login-box">
        <div className="login-logo">memrain</div>
        <h1 className="login-title">Sign in</h1>
        {ready}
        {noPasskeys}
        {recovery}
        <details className="mb-4" open={passkey === "unconfigured" || passkey === "unknown" || undefined}>
          <summary className="summary-muted">
            Other ways to sign in
          </summary>
          <div className="mt-3">{linkAndToken}</div>
        </details>
      </div>
    </div>
  );
}

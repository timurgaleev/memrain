import React, { useEffect, useState } from "react";
import { api, passkeyApi } from "../api";
import { errorCodeOf, normalizeRecoveryInput, passkeyErrorCopy, setEnrollSource } from "../lib/passkey.ts";
import { PublicAddressTip } from "../components/PublicAddressTip.tsx";
import { authenticate, failureCode, passkeysUsableHere } from "../lib/passkey-ceremony.ts";

type PasskeyState = "checking" | "ready" | "unconfigured" | "unsupported";

// Trust model: the bootstrap token is NEVER stored in browser JS state (no
// localStorage/sessionStorage, no React state past the submit). After a
// successful POST /admin/login it lives only in the HttpOnly cookie the server
// sets. Magic-link URLs use single-use server nonces, not the token itself.
export function LoginPage({ onLogin }: { onLogin: () => void }) {
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const [passkey, setPasskey] = useState<PasskeyState>("checking");
  const [passkeyError, setPasskeyError] = useState("");
  const [signingIn, setSigningIn] = useState(false);

  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState("");
  const [codeBusy, setCodeBusy] = useState(false);

  useEffect(() => {
    let live = true;
    passkeyApi.status()
      .then((r) => {
        if (!live) return;
        if (r.ok && r.body.available === true) setPasskey(passkeysUsableHere() ? "ready" : "unsupported");
        else setPasskey("unconfigured");
      })
      .catch(() => { if (live) setPasskey("unconfigured"); });
    return () => { live = false; };
  }, []);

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
      const opts = await passkeyApi.loginOptions();
      if (!opts.ok) throw new Error(errorCodeOf(opts.status, opts.body));
      const response = await authenticate(opts.body.optionsJSON);
      const verified = await passkeyApi.loginVerify(response);
      if (!verified.ok) throw new Error(errorCodeOf(verified.status, verified.body));
      onLogin();
    } catch (e) {
      const c = failureCode(e);
      const code = c === "unknown" && e instanceof Error ? e.message : c;
      setPasskeyError(passkeyErrorCopy(code === "cancelled" ? "login_cancelled" : code));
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

  return (
    <div className="login-page">
      <div className="login-box">
        <div className="login-logo">memrain</div>
        <h1 className="login-title">Sign in</h1>

        {passkey === "ready" && (
          <div className="mb-5">
            <button className="btn btn-primary w-full" onClick={signInWithPasskey} disabled={signingIn}>
              {signingIn ? "Waiting for your passkey…" : "Sign in with a passkey"}
            </button>
            {passkeyError && <div className="login-error" role="alert">{passkeyError}</div>}
            <div className="login-hint">Uses your device's fingerprint, face or screen lock. Nothing to type.</div>
            <div className="login-hint mt-1">First time here? Open the setup link you were sent.</div>
          </div>
        )}
        {passkey === "unconfigured" && (
          <div className="notice mb-5">
            Passkeys do not work here yet: this brain has no web address set. Use the option below. <PublicAddressTip />
          </div>
        )}
        {passkey === "unsupported" && (
          <div className="notice mb-5">
            This browser cannot use passkeys here. Open this page in Safari or Chrome over https, or use the options below.
          </div>
        )}

        {passkey !== "unconfigured" && (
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
        )}

        <details className="mb-4" open={passkey === "unconfigured" || undefined}>
          <summary className="summary-muted">
            Other ways to sign in
          </summary>
          <div className="mt-3">
            <div className="consent-panel text-sm text-secondary">
              Ask an AI app that is already connected to this brain:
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
          </div>
        </details>
      </div>
    </div>
  );
}

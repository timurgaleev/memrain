import { useCallback, useEffect, useId, useState } from "react";
import { ApiError, api, passkeyApi } from "../api";
import type { AuthEvent, PasskeyList, PasskeyRow } from "../api";
import { CopyField } from "../components/CopyField.tsx";
import { useConfirm } from "../components/Confirm.tsx";
import { Dialog } from "../components/Dialog.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { InlineSettingsPanel, LevelField, useInlineSettings } from "../components/InlineSetting.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { RecoveryCodes } from "../components/RecoveryCodes.tsx";
import { fmtTime } from "../lib/format.ts";
import { eventLabel, errorCodeOf, listOf, passkeyErrorCopy } from "../lib/passkey.ts";
import { failureCode, register, withReauth } from "../lib/passkey-ceremony.ts";

function fmtWhen(iso: string | null | undefined): string {
  if (!iso) return "never";
  return fmtTime(iso);
}

// The cooldown refusal carries its end time; the copy names it.
function describeFailure(e: unknown): string {
  const code = failureCode(e);
  if (code === "cancelled") return "Cancelled. Nothing was changed.";
  const base = passkeyErrorCopy(code);
  if (code === "cooldown" && e instanceof ApiError && typeof e.body.until === "string") {
    return `${base} Available again ${fmtWhen(e.body.until)}.`;
  }
  return base;
}

const STAY = { key: "MEMRAIN_STAY_SIGNED_IN_DAYS", before: "Stay signed in for", after: "days", cleared: "Saved: 12 hours after a passkey sign-in." };

function StaySignedIn() {
  const settings = useInlineSettings();
  // The save count at the refusal, so the next save takes the message away.
  const [outside, setOutside] = useState(-1);
  return (
    <InlineSettingsPanel
      id="stay-signed-in-title"
      title="Stay signed in"
      help="How long this browser stays signed in. After a passkey sign-in it is 12 hours until you choose 1 to 30 days here. Lowering it signs older sessions out at once. Dangerous actions ask for your passkey either way."
      settings={settings}
      keys={[STAY.key]}
      empty="This setting could not be found on this server."
    >
      {() => (
        <>
          <LevelField level={STAY} settings={settings} onCommit={async (v) => {
            const good = v >= 1 && v <= 30;
            setOutside(good ? -1 : settings.saves);
            return good;
          }} />
          <p className="hint">Empty the field to go back to 12 hours after a passkey sign-in.</p>
          {outside === settings.saves && <p className="setting-error" role="alert">Choose 1 to 30 days. Nothing was changed.</p>}
        </>
      )}
    </InlineSettingsPanel>
  );
}

export function SecurityPage() {
  const [data, setData] = useState<PasskeyList | null>(null);
  const [events, setEvents] = useState<AuthEvent[] | null>(null);
  const [error, setError] = useState("");
  // What the page itself could not load, apart from an action that failed, so it can offer Retry.
  const [loadError, setLoadError] = useState("");
  const [confirmUi, confirm] = useConfirm();
  const [naming, setNaming] = useState<string | null>(null);
  const nameField = useId();
  const [busy, setBusy] = useState("");
  const [codes, setCodes] = useState<string[] | null>(null);
  const [link, setLink] = useState<{ url: string; expires_at: string } | null>(null);
  const [editing, setEditing] = useState<{ id: string; label: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const [list, ev] = await Promise.all([passkeyApi.passkeys(), passkeyApi.events(20)]);
      setData(list);
      setEvents(listOf<AuthEvent>(ev, "events"));
      setLoadError("");
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "unauthorized")) setLoadError(describeFailure(e));
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const run = async (name: string, fn: () => Promise<void>) => {
    setError("");
    setBusy(name);
    try {
      await fn();
    } catch (e) {
      setError(describeFailure(e));
    } finally {
      setBusy("");
      await load();
    }
  };

  const revoke = (row: PasskeyRow) => run(`revoke:${row.id}`, async () => {
    if (!(await confirm({ title: `Remove the passkey “${row.label}”?`, body: "It can no longer sign in, and every session signed in with it ends now.", action: "Remove passkey", danger: true }))) return;
    try {
      await withReauth(() => passkeyApi.revoke(row.id));
    } catch (e) {
      if (!(e instanceof ApiError && e.code === "last_passkey")) throw e;
      if (!(await confirm({ title: `Remove your only passkey “${row.label}”?`, body: passkeyErrorCopy("last_passkey"), action: "Remove it anyway", danger: true }))) return;
      await withReauth(() => passkeyApi.revoke(row.id, true));
    }
  });

  const saveRename = () => {
    if (!editing) return;
    const label = editing.label.trim();
    if (label === "") return;
    void run(`rename:${editing.id}`, async () => {
      await passkeyApi.rename(editing.id, label);
      setEditing(null);
    });
  };

  const addPasskey = (label: string) => run("add", async () => {
    const { optionsJSON } = await withReauth(() => passkeyApi.sessionRegisterOptions());
    const response = await register(optionsJSON);
    const r = await passkeyApi.registerVerify(response, label);
    if (!r.ok) throw new ApiError(errorCodeOf(r.status, r.body), r.status, r.body);
    if (Array.isArray(r.body.recovery_codes) && r.body.recovery_codes.length > 0) setCodes(r.body.recovery_codes);
  });

  const regenerate = () => run("codes", async () => {
    if (!(await confirm({ title: "Replace your recovery codes?", body: "You get 10 new codes, shown once. The old codes stop working at once.", action: "Replace codes", danger: true }))) return;
    const r = await withReauth(() => passkeyApi.regenerateCodes());
    setCodes(r.recovery_codes);
  });

  const mintLink = () => run("link", async () => {
    setLink(await withReauth(() => passkeyApi.mintSetupLink()));
  });

  const signOutEverywhere = async () => {
    if (!(await confirm({ title: "Sign out everywhere?", body: "Every session ends, including this one. Unused setup links stop working. Passkeys keep working: you sign in again with yours.", action: "Sign out everywhere", danger: true }))) return;
    try {
      await api.signOutEverywhere();
    } catch (e) {
      if (e instanceof Error && e.message === "cooldown") {
        setError(passkeyErrorCopy("cooldown"));
        return;
      }
      if (e instanceof Error && e.message === "setup_links_left") {
        setError("Every other session has ended, but unused setup links still work. Press Sign out everywhere again.");
        return;
      }
      // A 401 has gone to sign-in already: this session was over.
      if (!(e instanceof Error && e.message === "Unauthorized")) setError("We could not confirm that everything is signed out. Press Sign out everywhere again.");
      return;
    }
    window.location.hash = "#login";
  };

  if (codes !== null) {
    return (
      <>
        <h1 className="page-title">Security</h1>
        <div className="security-card measure-md">
          <RecoveryCodes codes={codes} onContinue={() => setCodes(null)} continueLabel="Done" />
        </div>
      </>
    );
  }

  const passkeys = data?.passkeys ?? [];
  const inCooldown = data?.session_in_cooldown === true;
  // The server refuses all of these to a new passkey, so none is offered.
  const waits = inCooldown ? "Not available until this session's passkey is a day old" : undefined;

  return (
    <>
      <h1 className="page-title">Security</h1>
      <PageIntro>Who can open this panel: its passkeys, the recovery codes for when they are lost, and who signed in lately.</PageIntro>

      {confirmUi}
      {naming !== null && (
        <Dialog title="Add another passkey" onClose={() => setNaming(null)}>
          <form onSubmit={(e) => { e.preventDefault(); const label = naming.trim() || "Another device"; setNaming(null); void addPasskey(label); }}>
            <div className="field field-wide">
              <label htmlFor={nameField}>Name it after the device</label>
              <input id={nameField} maxLength={64} value={naming} placeholder="Work laptop" autoComplete="off" onChange={(e) => setNaming(e.target.value)} />
            </div>
            <div className="dialog-actions">
              <button type="button" className="btn btn-secondary" onClick={() => setNaming(null)}>Cancel</button>
              <button type="submit" className="btn btn-primary">Continue</button>
            </div>
          </form>
        </Dialog>
      )}
      {error && <div className="warning-bar" role="alert">{error}</div>}
      {loadError && (
        <div className="tile-error" role="alert">
          <span>This page did not load fully. {loadError}</span>
          <button type="button" className="btn-link" onClick={() => void load()}>Retry</button>
        </div>
      )}
      {data?.session_in_cooldown && (
        <div className="notice">
          <span>
            This session's passkey is new. Until {fmtWhen(data.cooldown_until)} it cannot change who gets in.{" "}
            <InfoTip label="a new passkey">
              For its first 24 hours a passkey cannot add or remove passkeys, replace recovery codes, create setup links, sign out
              everywhere, dismiss security notices, or change keys and apps. Sign in with an older passkey to do it now.
            </InfoTip>
          </span>
        </div>
      )}
      {data?.single_device_only_warning && (
        <div className="warning-bar">
          Your only passkey lives on one device and is not backed up. If you lose that device you will need a recovery
          code. Add a passkey on a second device.
        </div>
      )}

      <div className="section-title">Passkeys</div>
      {data === null ? (
        loadError === "" ? <div className="skeleton" aria-busy="true" aria-label="Loading"><span /><span /></div> : <div className="empty-note">Not loaded.</div>
      ) : passkeys.length === 0 ? (
        <div className="empty-note">No passkeys yet. Add one, and you sign in with your fingerprint, face or screen lock.</div>
      ) : (
        <div className="table-wrap">
          <table className="stack-table">
            <thead>
              <tr><th>Name</th><th>Kind</th><th>Added</th><th>Last used</th><th></th></tr>
            </thead>
            <tbody>
              {passkeys.map((p) => (
                <tr key={p.id}>
                  <th scope="row">
                    {editing?.id === p.id ? (
                      <form className="security-rename" onSubmit={(e) => { e.preventDefault(); saveRename(); }}>
                        <input
                          aria-label="Passkey name"
                          maxLength={64}
                          autoFocus
                          value={editing.label}
                          onChange={(e) => setEditing({ id: p.id, label: e.target.value })}
                          onKeyDown={(e) => { if (e.key === "Escape") setEditing(null); }}
                        />
                        <button className="btn btn-secondary btn-sm" disabled={busy !== ""}>Save</button>
                      </form>
                    ) : (
                      p.label
                    )}
                    {p.in_cooldown && <span className="badge badge-write ml-2">new</span>}
                  </th>
                  <td data-label="Kind">{p.device_type === "multiDevice" ? "synced between your devices" : "only on this device"}</td>
                  <td data-label="Added" title={p.created_via}>{fmtWhen(p.created_at)}</td>
                  <td data-label="Last used">{fmtWhen(p.last_used_at)}</td>
                  <td className="row-actions">
                    {editing?.id !== p.id && (
                      <button className="btn btn-secondary btn-sm" aria-label={`Rename ${p.label}`} disabled={busy !== ""}
                        onClick={() => setEditing({ id: p.id, label: p.label })}>Rename</button>
                    )}
                    <button className="btn btn-danger btn-sm" aria-label={`Remove ${p.label}`} title={waits} onClick={() => void revoke(p)} disabled={busy !== "" || inCooldown}>Remove</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="filter-bar mt-3">
        <button className="btn btn-primary" title={waits} onClick={() => setNaming("")} disabled={busy !== "" || inCooldown}>
          {busy === "add" ? "Waiting for your device…" : "Add another passkey"}
        </button>
      </div>

      <div className="section-title">Recovery codes</div>
      <div className="filter-bar">
        <span className="small">{data ? `${data.recovery_codes_left} of 10 left` : "—"}</span>
        <button className="btn btn-secondary btn-sm" title={waits} onClick={() => void regenerate()} disabled={busy !== "" || inCooldown}>Replace codes</button>
      </div>
      <p className="hint">A code is used up once the new passkey it unlocks is created.</p>

      <div className="section-title">Setup link for another device</div>
      <p className="hint">
        A one-time link that lets a device without a passkey create one. It works for 24 hours, and creating a new link
        cancels the previous unused one.
      </p>
      {link ? (
        <div className="measure-lg">
          <CopyField value={link.url} label="setup link" />
          <div className="hint">Expires {fmtWhen(link.expires_at)}. Send it over a private channel.</div>
        </div>
      ) : (
        <button className="btn btn-secondary" title={waits} onClick={() => void mintLink()} disabled={busy !== "" || inCooldown}>Create setup link</button>
      )}

      <div className="section-title">Sessions</div>
      <button className="btn btn-secondary" title={waits} onClick={() => void signOutEverywhere()} disabled={inCooldown}>Sign out everywhere</button>
      <p className="hint">Ends every session, including this one. Unused setup links stop working.</p>
      <StaySignedIn />

      <div className="section-title">Recent sign-in activity</div>
      {events === null ? (
        loadError === "" ? <div className="skeleton" aria-busy="true" aria-label="Loading"><span /><span /></div> : <div className="empty-note">Not loaded.</div>
      ) : events.length === 0 ? (
        <div className="empty-note">No activity recorded yet.</div>
      ) : (
        <div className="table-wrap">
          <table className="stack-table">
            <thead>
              <tr><th>When</th><th>What</th><th>Result</th><th>From</th></tr>
            </thead>
            <tbody>
              {events.map((ev) => (
                <tr key={String(ev.id)}>
                  <th scope="row">{fmtWhen(ev.at)}</th>
                  <td data-label="What">
                    {eventLabel(ev.event)}
                    {ev.via ? <span className="muted"> · {ev.via.replaceAll("_", " ")}</span> : null}
                  </td>
                  <td data-label="Result">
                    <span className={ev.outcome === "ok" ? "badge badge-success" : "badge badge-error"}>
                      {ev.outcome === "ok" ? "ok" : (ev.reason ?? "failed").replaceAll("_", " ")}
                    </span>
                  </td>
                  <td data-label="From" className="ellipsis small" title={ev.user_agent ?? undefined}>{ev.client_key?.replace(/^ip:/, "") ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

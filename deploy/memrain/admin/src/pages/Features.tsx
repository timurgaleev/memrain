import { useCallback, useId, useRef, useState } from "react";
import { cardsApi } from "../api-cards.ts";
import { settingsApi } from "../api-settings.ts";
import { automationApi } from "../api-automation.ts";
import { useAsync, useNow } from "../hooks.ts";
import { DIGEST_BLOCKED, digestLine, factsLine, factsUnavailable, type DigestState } from "../lib/automation.ts";
import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { DigestSendTo } from "../components/DigestSendTo.tsx";
import { OwnAdvice } from "../components/OwnAdvice.tsx";
import { PromiseCounts } from "../components/PromiseCounts.tsx";
import { RestartBanner } from "../components/RestartBanner.tsx";
import { Toast, type ToastSpec } from "../components/Toast.tsx";
import { saveSetting } from "../components/TurnOnSetting.tsx";
import { SETTINGS_OFF, lockText, originLabel, plainLabel, type SettingsReport, type SettingView } from "../lib/settings.ts";
import {
  FEATURE_GROUPS,
  LIMIT_KEY,
  DEFAULT_QUIET,
  SUGGESTED_LIMIT,
  ZONE_KEY,
  advancedHref,
  browserZone,
  capReader,
  chosen,
  dailyLimit,
  findZone,
  isOn,
  missingNeeds,
  ownAccounts,
  quietHours,
  quietLine,
  rerankCost,
  switchBlock,
  textValue,
  daysValue,
  validDays,
  validHours,
  timeValue,
  usd,
  validTime,
  zoneChoices,
  zoneValue,
  type Feature,
  type FeatureItem,
  type Missing,
  type NeedsContext,
  type QuietHours,
} from "../lib/features.ts";

let toastSeq = 0;

type Save = (s: SettingView, value: string | null, what: string) => Promise<void>;

interface CardState {
  ctx: NeedsContext;
  limit: number | null;
  /** The search ranking model in use with its price; null until read. */
  rerank: string | null;
  /** A save is running or its reload has not landed yet: controls ignore clicks until then. */
  busy: string | null;
  failures: Record<string, string>;
  save: Save;
  /** Store the suggested daily limit through the same save. */
  setLimit: () => void;
  /** Switch the digest's background task on. */
  turnOnDigest: () => void;
}

/** Every feature as a plain on/off card: the same keys and save path as Settings, with what each costs and needs first. */
export function FeaturesPage() {
  const report = useAsync<SettingsReport>((signal) => settingsApi.list(signal), []);
  const connectors = useAsync(() => automationApi.connectors({ limit: 50 }), []);
  const telegram = useAsync(() => automationApi.telegram(), []);
  const daemons = useAsync(() => automationApi.daemons(), [], { intervalMs: 30_000 });
  const rerank = useAsync((signal) => cardsApi.rerank(signal), []);
  const [busy, setBusy] = useState<string | null>(null);
  // The report a save left behind: until a newer one loads, rows still carry the old revision.
  const [settleFrom, setSettleFrom] = useState<SettingsReport | null>(null);
  const loaded = useRef(report.data);
  loaded.current = report.data;
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<ToastSpec | null>(null);
  const closeToast = useCallback(() => setToast(null), []);
  const { reload } = report;
  const reloadTasks = daemons.reload;

  const save = useCallback<Save>(async (s, value, what) => {
    setBusy(s.key);
    setFailures(({ [s.key]: _, ...rest }) => rest);
    const out = await saveSetting(s, value);
    setSettleFrom(loaded.current);
    setBusy(null);
    // Reload after a refusal too: a conflict is fixed by the fresh revision.
    reload();
    // "Send it" also switches the digest's task on.
    reloadTasks();
    if (!out.ok) {
      setFailures((f) => ({ ...f, [s.key]: out.text }));
      return;
    }
    setToast({ id: ++toastSeq, message: `${what}. ${out.applied === "live" ? "It applies now." : "It applies after Memrain restarts."}` });
  }, [reload, reloadTasks]);
  const turnOnDigest = async () => {
    setBusy("digest");
    setFailures(({ digest: _, ...rest }) => rest);
    try {
      await automationApi.controlDaemon("enable", "digest");
      setToast({ id: ++toastSeq, message: "The morning digest is on. It applies now." });
    } catch {
      setFailures((f) => ({ ...f, digest: "The change could not be saved. Try again in a moment." }));
    }
    setBusy(null);
    reloadTasks();
  };
  const settling = settleFrom !== null && report.data === settleFrom && report.status !== "error";

  return (
    <>
      <div className="page-head">
        <div className="page-head-text">
          <h1 className="page-title">
            Features{" "}
            <InfoTip label="Features">
              Each switch is also a row under Settings, where its change history is.
              Paid features spend only inside the daily spending limit.
            </InfoTip>
          </h1>
          <PageIntro>Switch what Memrain does on or off, and see what each one costs.</PageIntro>
        </div>
      </div>
      <Section state={report}>
        {(r) => {
          // Unreadable database: nothing can change. Stored settings off: stored values are not what runs.
          const settings = r.database === "unavailable" ? r.settings.map((s) => ({ ...s, locked: true }))
            : r.database === "disabled" ? r.settings.map((s) => ({ ...s, dbValue: null, pendingRestart: false }))
            : r.settings;
          const limitRow = settings.find((s) => s.key === LIMIT_KEY);
          const state: CardState = {
            ctx: { settings, connectors: connectors.data, telegram: telegram.data, daemons: daemons.data },
            limit: dailyLimit(settings),
            rerank: rerank.data ? rerankCost(rerank.data) : null,
            busy: busy ?? (settling ? "settling" : null),
            failures,
            save,
            turnOnDigest: () => void turnOnDigest(),
            setLimit: () => { if (limitRow) void save(limitRow, SUGGESTED_LIMIT, `Daily spending limit set to ${usd(SUGGESTED_LIMIT)} a day`); },
          };
          return (
            <>
              {r.database === "unavailable" && (
                <div className="warning-bar" role="alert">
                  The database could not be read, so nothing can be switched here right now.
                </div>
              )}
              {r.database === "disabled" && (
                <div className="warning-bar" role="status">
                  {SETTINGS_OFF}
                </div>
              )}
              <RestartBanner report={r} />
              {FEATURE_GROUPS.map((g) => (
                <section key={g.id} className="feature-group" aria-labelledby={`features-${g.id}`}>
                  <h2 id={`features-${g.id}`} className="section-title">{g.title}</h2>
                  <ul className="feature-grid">
                    {g.features.map((f) => <FeatureCard key={f.id} f={f} st={state} />)}
                  </ul>
                </section>
              ))}
            </>
          );
        }}
      </Section>
      <Toast toast={toast} onClose={closeToast} />
    </>
  );
}

interface Row { item: FeatureItem; s: SettingView }

function FeatureCard({ f, st }: { f: Feature; st: CardState }) {
  const { settings } = st.ctx;
  const rows: Row[] = f.items.flatMap((item) => {
    const s = settings.find((x) => x.key === item.key);
    return s ? [{ item, s }] : [];
  });
  // A server that predates every key of this card.
  if (f.items.length > 0 && rows.length === 0) return null;
  const caps = capReader(settings);
  const single = rows.length === 1 && !f.link ? rows[0]! : null;
  const missing: Missing[] = missingNeeds(f, st.ctx);
  // A paid switch that is off cannot be turned on; a gated one that is on refuses every call.
  const needsLimit = st.limit === null && (
    rows.some(({ item, s }) => !item.kind && s.paid && (!isOn(s) || item.gated))
    || (single?.item.kind === "choice" && single.s.paid)
    || Boolean(f.needs?.some((n) => n.kind === "limit")));
  const cost = single?.item.kind === "amount"
    ? st.limit === null ? "Not set: Ask and paid background tasks stay off"
      : st.limit === 0 ? "Every paid call is refused"
      : `About ${usd(String(st.limit * 30))} a month at most`
    : single
    ? single.s.paid ? (f.id === "rerank" ? st.rerank : null) ?? single.item.cost?.(caps) ?? "Costs money" : "Free"
    : f.cost?.(caps) ?? (rows.some((r) => r.s.paid) ? "Costs money" : "Free");
  const paid = rows.some((r) => r.s.paid) || Boolean(f.cost);
  const facts = f.id === "account-facts" && st.ctx.connectors ? ownAccounts(st.ctx.connectors).filter((a) => factsUnavailable(a) === null) : undefined;

  return (
    <li className="panel feature-card" aria-labelledby={`feature-${f.id}`}>
      <div className="feature-head">
        <div className="feature-title">
          <h3 id={`feature-${f.id}`} className="feature-name">{f.name}</h3>
          <InfoTip label={f.name}>
            {f.help}
            {rows.map(({ item, s }) => (
              <a key={s.key} className="info-link" href={advancedHref(s.key)}>
                {rows.length === 1 ? "Advanced setting" : `Advanced: ${item.name ?? plainLabel(s.label)}`}
              </a>
            ))}
          </InfoTip>
        </div>
        {single && (f.always
          ? <span className="setting-state state-value">{isOn(single.s) ? "Always on" : "Off on this server"}</span>
          : <Control row={single} name={f.name} st={st} />)}
      </div>
      <p className="feature-purpose">{f.purpose}</p>
      {!single && rows.length > 0 && (
        <ul className="feature-items">
          {rows.map((row) => (
            <li key={row.s.key} className="feature-item">
              <span className="feature-item-name">
                {row.item.name ?? plainLabel(row.s.label)}
                {row.item.help && <InfoTip label={row.item.name ?? plainLabel(row.s.label)}>{row.item.help}</InfoTip>}
                {row.s.paid && row.item.cost && <span className="feature-item-cost">{row.item.cost(caps)}</span>}
              </span>
              <Control row={row} name={row.item.name ?? f.name} st={st} />
            </li>
          ))}
        </ul>
      )}
      {f.id === "digest" && st.ctx.daemons?.digest && <DigestStatus digest={st.ctx.daemons.digest} st={st} />}
      {f.id === "digest" && <DigestSendTo />}
      {f.id === "advice" && single && isOn(single.s) && <OwnAdvice />}
      {f.id === "local-time" && <LocalTimeLine settings={settings} />}
      {f.id === "conversation-loops" && <PromiseCounts path="/admin/api/promise-counts" />}
      <div className="feature-meta">
        <span className={`feature-cost${paid ? " is-paid" : ""}`}>{cost}</span>
        {facts && (
          <span>
            {facts.length === 0 ? "No account to read yet" : `${facts.filter((a) => factsLine(a).on).length} of ${facts.length} ${facts.length === 1 ? "account" : "accounts"} on`}
          </span>
        )}
        {(needsLimit || missing.length > 0) && (
          <div className="feature-needs">
            <span className="feature-needs-label">Needs first:</span>{" "}
            {needsLimit && <LimitNeed st={st} />}
            {missing.map((m, i) => (
              <span key={m.text}>
                {(needsLimit || i > 0) && ", "}
                {m.href ? <a href={m.href}>{m.text}</a> : m.text}
              </span>
            ))}
          </div>
        )}
        {f.id === "rerank" && <a href="#search" className="feature-link">Choose the model</a>}
        {f.link && <a href={f.link.href} className="feature-link">{f.link.label}</a>}
      </div>
      {rows.map(({ s }) => st.failures[s.key] && (
        <p key={s.key} className="setting-error" role="alert">{st.failures[s.key]}</p>
      ))}
    </li>
  );
}

// Whether the owner's own digest goes out, or the one thing that stops it with its fix beside it.
function DigestStatus({ digest, st }: { digest: DigestState; st: CardState }) {
  const now = useNow(60_000);
  const fix = digest.blocker === null ? undefined : DIGEST_BLOCKED[digest.blocker].href;
  return (
    <>
      <p className="status-line" role="status">
        <span className="status-cell">
          <span className={`dot dot-${digest.on ? "ok" : digest.blocker === "feature_off" ? "idle" : "warn"}`} aria-hidden="true" />
          <span>{digestLine(digest, now)}</span>
        </span>
        {digest.blocker === "task_off"
          ? (
            <button type="button" className="btn btn-primary btn-sm" aria-label="Turn on the morning digest" aria-disabled={st.busy !== null || undefined}
              onClick={() => { if (st.busy === null) st.turnOnDigest(); }}>
              {st.busy === "digest" ? "Saving…" : "Turn on"}
            </button>
          )
          : fix === "#autonomy" && <a href={fix}>Open Background tasks</a>}
      </p>
      {st.failures["digest"] && <p className="setting-error" role="alert">{st.failures["digest"]}</p>}
    </>
  );
}

// The limit a paid card waits for, with the one-click amount the docs suggest.
function LimitNeed({ st }: { st: CardState }) {
  const s = st.ctx.settings.find((x) => x.key === LIMIT_KEY);
  return (
    <span className="feature-limit-need">
      a daily spending limit{" "}
      {s && !s.locked && (
        <button type="button" className="btn-link" aria-disabled={st.busy !== null || undefined}
          onClick={() => { if (st.busy === null) st.setLimit(); }}>
          Set {usd(SUGGESTED_LIMIT)} a day
        </button>
      )}
    </span>
  );
}

function Locked({ s }: { s: SettingView }) {
  return (
    <span className="feature-locked">
      <span className="setting-origin origin-locked">{s.lockReason ? originLabel(s) : "Cannot be changed now"}</span>
      <InfoTip label={`Why ${plainLabel(s.label)} is locked`}>{lockText(s) ?? "It cannot be changed here."}</InfoTip>
    </span>
  );
}

function Control({ row, name, st }: { row: Row; name: string; st: CardState }) {
  const { item, s } = row;
  const busy = st.busy === s.key;
  const pending = s.pendingRestart ? <span className="setting-tag tag-pending">Waiting for a restart</span> : null;

  if (item.kind === "amount") {
    return (
      <div className="feature-control">
        {pending}
        {st.limit === null
          ? <span className="setting-state state-off">Not set</span>
          : <span className="setting-state state-value">{usd(String(st.limit))} a day</span>}
        {s.locked
          ? <Locked s={s} />
          : st.limit === null
            ? (
              <button type="button" className="btn btn-primary btn-sm" aria-disabled={st.busy !== null || undefined}
                onClick={() => { if (st.busy === null) st.setLimit(); }}>
                {busy ? "Saving…" : `Set ${usd(SUGGESTED_LIMIT)} a day`}
              </button>
            )
            : <a href="#autonomy" className="feature-change">Change</a>}
      </div>
    );
  }

  if (item.kind === "choice") {
    const now = chosen(s);
    return (
      <div className="feature-control">
        {pending}
        {s.locked ? <><span className="setting-state state-value">{item.choices?.find((c) => c.value === now)?.label ?? now}</span><Locked s={s} /></> : (
          <div className="feature-choice" role="group" aria-label={name}>
            {item.choices?.map((c) => {
              const block = c.value === now ? null : switchBlock(s, c.value, st.limit);
              return (
                <button key={c.value} type="button" className={`switch-btn${c.value === now ? " on" : ""}`} aria-pressed={c.value === now}
                  disabled={block !== null} aria-disabled={st.busy !== null || undefined}
                  title={block === "limit" ? "Needs a daily spending limit first" : undefined}
                  onClick={() => { if (c.value !== now && st.busy === null) void st.save(s, c.value, `${name} set to ${c.label}`); }}>
                  {c.label}
                </button>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  if (item.kind === "time" || item.kind === "timezone") {
    // Memrain's own zone may be unset, and then says so; the digest's falls back to it.
    const now = item.kind === "time" ? timeValue(s) : s.key === ZONE_KEY ? textValue(s).trim() : zoneValue(s, st.ctx.settings);
    return (
      <div className="feature-control">
        {pending}
        {s.locked ? <><span className="setting-state state-value">{now || "Not chosen"}</span><Locked s={s} /></>
          : item.kind === "time"
            ? <TimeControl key={now} now={now} name={name} busy={busy} disabled={st.busy !== null}
                onSave={(v) => void st.save(s, v, `${name} set to ${v}`)} />
            : (
              <ZoneControl key={now} now={now} name={name} busy={busy} disabled={st.busy !== null} offerBrowser={s.key === ZONE_KEY}
                onSave={(v) => void st.save(s, v, v === null ? `${name} cleared` : `${name} set to ${v}`)} />
            )}
      </div>
    );
  }

  if (item.kind === "hours") {
    const now = quietHours(s);
    return (
      <div className="feature-control">
        {pending}
        {s.locked ? <><span className="setting-state state-value">{now.off ? "Off" : `${now.from} to ${now.to}`}</span><Locked s={s} /></>
          : <HoursControl key={JSON.stringify(now)} now={now} name={name} busy={busy} disabled={st.busy !== null}
              onSave={(v) => void st.save(s, v, v === "off" ? `${name} turned off` : `${name} set to ${v.replace("-", " to ")}`)} />}
      </div>
    );
  }

  if (item.kind === "days") {
    const now = daysValue(s, item.maxDays);
    return (
      <div className="feature-control">
        {pending}
        {s.locked ? <><span className="setting-state state-value">{now}</span><Locked s={s} /></>
          : <DaysControl key={now} now={now} max={item.maxDays} name={name} busy={busy} disabled={st.busy !== null}
              onSave={(v) => void st.save(s, v, `${name} set to ${v}`)} />}
      </div>
    );
  }

  if (item.kind === "text") {
    const now = textValue(s);
    return (
      <div className="feature-control">
        {pending}
        {s.locked ? <><span className="setting-state state-value">{now || "None"}</span><Locked s={s} /></>
          : <TextControl key={now} now={now} name={name} placeholder={item.placeholder} busy={busy} disabled={st.busy !== null}
              onSave={(v) => void st.save(s, v === "" ? null : v, v === "" ? `${name} cleared` : `${name} saved`)} />}
      </div>
    );
  }

  const on = isOn(s);
  const to = on ? "0" : "1";
  const block = switchBlock(s, to, st.limit);
  return (
    <div className="feature-control">
      {pending}
      {block === "locked" && <Locked s={s} />}
      <button type="button" className={`switch-btn${on ? " on" : ""}`} aria-pressed={on} aria-label={name}
        disabled={block !== null} aria-disabled={st.busy !== null || undefined}
        onClick={() => { if (st.busy === null) void st.save(s, to, `${name} turned ${on ? "off" : "on"}`); }}>
        {busy ? "Saving…" : on ? "On" : "Off"}
      </button>
      {block === "guard" && on && <InfoTip label={`Turning ${name} off`}>It protects your data, so it can be turned on here but turned off only on the server.</InfoTip>}
    </div>
  );
}

// Free text, saved when the field is left or Enter is pressed, only when it changed.
function TextControl({ now, name, placeholder, busy, disabled, onSave }: {
  now: string; name: string; placeholder?: string | undefined; busy: boolean; disabled: boolean; onSave: (v: string) => void;
}) {
  const [draft, setDraft] = useState(now);
  const commit = () => { const v = draft.trim(); if (!disabled && v !== now.trim()) onSave(v); };
  return (
    <>
      <input type="text" aria-label={name} value={draft} disabled={disabled} placeholder={placeholder} maxLength={1700}
        onChange={(e) => setDraft(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
      {busy && <span className="muted small">Saving…</span>}
    </>
  );
}

// A number of days, saved when the field is left or Enter is pressed, only when it changed and is 1 to 365.
function DaysControl({ now, max = 365, name, busy, disabled, onSave }: { now: string; max?: number; name: string; busy: boolean; disabled: boolean; onSave: (v: string) => void }) {
  const [draft, setDraft] = useState(now);
  const commit = () => { const v = draft.trim(); if (!disabled && v !== now && validDays(v, max)) onSave(String(Number(v))); };
  return (
    <>
      <input type="number" aria-label={name} value={draft} disabled={disabled} min={1} max={max} step={1} inputMode="numeric"
        aria-invalid={!validDays(draft, max) || undefined}
        onChange={(e) => setDraft(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
      {busy && <span className="muted small">Saving…</span>}
    </>
  );
}

// A time of day, saved when the field is left or Enter is pressed, only when it changed and is a whole HH:MM.
function TimeControl({ now, name, busy, disabled, onSave }: { now: string; name: string; busy: boolean; disabled: boolean; onSave: (v: string) => void }) {
  const [draft, setDraft] = useState(now);
  const commit = () => { if (!disabled && draft !== now && validTime(draft)) onSave(draft); };
  return (
    <>
      <input type="time" aria-label={name} value={draft} disabled={disabled} step={60}
        onChange={(e) => setDraft(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
      {busy && <span className="muted small">Saving…</span>}
    </>
  );
}

function LocalTimeLine({ settings }: { settings: readonly SettingView[] }) {
  const now = useNow(15_000);
  return <p className="muted small">{quietLine(settings, now)}</p>;
}

// A time zone to search by typing. Saved when one is picked, or when the field is left or Enter is pressed; emptied, the setting is cleared.
function ZoneControl({ now, name, busy, disabled, offerBrowser, onSave }: {
  now: string; name: string; busy: boolean; disabled: boolean; offerBrowser: boolean; onSave: (v: string | null) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState(now);
  const [unknown, setUnknown] = useState(false);
  const zones = zoneChoices(now);
  const here = browserZone();
  const commit = (text: string) => {
    if (disabled || text.trim() === now) return;
    const zone = findZone(text, zones);
    if (zone === null && text.trim() !== "") setUnknown(true);
    else if (zone !== now) onSave(zone);
  };
  return (
    <>
      <input type="text" list={`${id}-zones`} aria-label={name} value={draft} disabled={disabled} placeholder="Type a city to search"
        aria-invalid={unknown || undefined} aria-describedby={unknown ? `${id}-error` : undefined} autoComplete="off" spellCheck={false}
        onChange={(e) => { setDraft(e.target.value); setUnknown(false); if (zones.includes(e.target.value)) commit(e.target.value); }}
        onBlur={() => commit(draft)}
        onKeyDown={(e) => { if (e.key === "Enter") commit(draft); }} />
      <datalist id={`${id}-zones`}>
        {zones.map((z) => <option key={z} value={z}>{z.replaceAll("_", " ")}</option>)}
      </datalist>
      {busy && <span className="muted small">Saving…</span>}
      {offerBrowser && here !== now && (
        <button type="button" className="btn-link" disabled={disabled} onClick={() => onSave(here)}>Use this browser's zone</button>
      )}
      {unknown && <span id={`${id}-error`} className="setting-error" role="alert">No such time zone. Pick one from the list.</span>}
    </>
  );
}

// Quiet hours: a switch, and from and to while on. The pair is saved together, when both fields are left or Enter is pressed.
function HoursControl({ now, name, busy, disabled, onSave }: { now: QuietHours; name: string; busy: boolean; disabled: boolean; onSave: (v: string) => void }) {
  const [from, setFrom] = useState(now.from);
  const [to, setTo] = useState(now.to);
  const draft = `${from}-${to}`;
  const bad = !validHours(draft);
  const commit = () => { if (!disabled && !bad && draft !== `${now.from}-${now.to}`) onSave(draft); };
  const field = (label: string, value: string, set: (v: string) => void) => (
    <input type="time" aria-label={`${name} ${label}`} value={value} disabled={disabled} step={60} aria-invalid={bad || undefined}
      onChange={(e) => set(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
  );
  return (
    <>
      {!now.off && (
        <span className="feature-choice" role="group" aria-label={name}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) commit(); }}>
          {field("from", from, setFrom)}
          <span className="muted">to</span>
          {field("to", to, setTo)}
        </span>
      )}
      <button type="button" className={`switch-btn${now.off ? "" : " on"}`} aria-pressed={!now.off} aria-label={name} aria-disabled={disabled || undefined}
        onClick={() => { if (!disabled) onSave(now.off ? DEFAULT_QUIET : "off"); }}>
        {busy ? "Saving…" : now.off ? "Off" : "On"}
      </button>
      {bad && <span className="setting-error" role="alert">Quiet hours must be at least one hour long.</span>}
    </>
  );
}

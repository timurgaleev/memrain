import { useCallback, useId, useRef, useState, type ReactNode } from "react";
import { cardsApi } from "../api-cards.ts";
import { settingsApi } from "../api-settings.ts";
import { automationApi } from "../api-automation.ts";
import { useAsync, useNow, type AsyncState } from "../hooks.ts";
import { factsLine, factsUnavailable } from "../lib/automation.ts";
import { sourceName } from "../lib/collections.ts";
import { tellApart } from "../lib/labels.ts";
import { InfoTip } from "./InfoTip.tsx";
import { errorSentence } from "../lib/error-text.ts";
import { useConfirm, type Ask } from "./Confirm.tsx";
import { Toast, type ToastSpec } from "./Toast.tsx";
import { saveSetting } from "./TurnOnSetting.tsx";
import { afterRestart, lockText, originLabel, plainLabel, unchanged, type SettingsReport, type SettingView } from "../lib/settings.ts";
import {
  DEFAULT_QUIET,
  LIMIT_KEY,
  SUGGESTED_LIMIT,
  ZONE_KEY,
  browserZone,
  capReader,
  dailyLimit,
  daysValue,
  findZone,
  isHeld,
  isOn,
  missingNeeds,
  ownAccounts,
  quietHours,
  quietLine,
  rerankCost,
  stopsWith,
  partsOf,
  switchedOn,
  switchBlock,
  textValue,
  timeValue,
  usd,
  validDays,
  validHours,
  validTime,
  zoneChoices,
  zoneValue,
  type Feature,
  type FeatureItem,
  type Fix,
  type NeedsContext,
  type QuietHours,
} from "../lib/features.ts";
import { hintsOn, levelName, rankingOn } from "../lib/search-quality.ts";

// The features: their reports, the one save path, what a card
// and a feature's page both say, and every control. Cards on Features show the
// main switch, the feature's page the rest.

let toastSeq = 0;

/** Whether it was saved. */
type Save = (s: SettingView, value: string | null, what: string) => Promise<boolean>;

export interface FeatureState {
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
  /** Put a missing need right: a switch through the same save, or a background task. */
  fix: (f: Fix) => void;
  /** Read the settings and the model in use again, after a card saved them on its own. */
  refresh: () => void;
  ask: (a: Ask) => Promise<boolean>;
  say: (message: string) => void;
}

export interface Row { item: FeatureItem; s: SettingView }

/** The reports behind Features and its one save path; `state` is null until the settings are read. `ui` holds the toast and the question. */
export function useFeatures(): { report: AsyncState<SettingsReport>; state: (r: SettingsReport) => FeatureState; ui: ReactNode } {
  const report = useAsync<SettingsReport>((signal) => settingsApi.list(signal), []);
  const connectors = useAsync(() => automationApi.connectors({ limit: 50 }), []);
  const daemons = useAsync(() => automationApi.daemons(), [], { intervalMs: 30_000 });
  const rerank = useAsync((signal) => cardsApi.rerank(signal), []);
  const [confirmUi, ask] = useConfirm();
  const [busy, setBusy] = useState<string | null>(null);
  // The report a save left behind: until a newer one loads, rows still carry the old revision.
  const [settleFrom, setSettleFrom] = useState<SettingsReport | null>(null);
  const loaded = useRef(report.data);
  loaded.current = report.data;
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<ToastSpec | null>(null);
  const closeToast = useCallback(() => setToast(null), []);
  const say = useCallback((message: string) => setToast({ id: ++toastSeq, message }), []);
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
    // The digest's switch also switches its task on.
    reloadTasks();
    if (!out.ok) {
      setFailures((f) => ({ ...f, [s.key]: out.text }));
      return false;
    }
    say(`${what}. ${out.applied === "live" ? "It applies now." : "It applies after Memrain restarts."}`);
    return true;
  }, [reload, reloadTasks, say]);
  const runTask = useCallback(async (f: Extract<Fix, { kind: "task" }>) => {
    setBusy(`task:${f.daemon}`);
    try {
      await automationApi.controlDaemon(f.action, f.daemon);
      say(f.daemon === "all" ? "Background tasks are resumed." : `The task is ${f.action === "enable" ? "on" : "resumed"}. It runs at its next time.`);
    } catch (e) {
      say(`That did not work. ${errorSentence(e)}`);
    }
    setBusy(null);
    reloadTasks();
  }, [reloadTasks, say]);
  const settling = settleFrom !== null && report.data === settleFrom && report.status !== "error";

  return {
    report,
    state: (r) => {
      // Unreadable database: nothing can change. Stored settings off: stored values are not what runs.
      const settings = r.database === "unavailable" ? r.settings.map((s) => ({ ...s, locked: true }))
        : r.database === "disabled" ? r.settings.map((s) => ({ ...s, dbValue: null, pendingRestart: false }))
        : r.settings;
      const limitRow = settings.find((s) => s.key === LIMIT_KEY);
      return {
        ctx: { settings, connectors: connectors.data, daemons: daemons.data },
        limit: dailyLimit(settings),
        rerank: rerank.data ? rerankCost(rerank.data) : null,
        busy: busy ?? (settling ? "settling" : null),
        failures, save, ask, say,
        fix: (f) => {
          if (f.kind === "task") { void runTask(f); return; }
          const s = settings.find((x) => x.key === f.key);
          if (s) void save(s, "1", f.label.replace(/^Turn on (.)(.*)$/, (_, a: string, b: string) => `${a.toUpperCase()}${b} turned on`));
        },
        refresh: () => { reload(); rerank.reload(); },
        setLimit: () => { if (limitRow) void save(limitRow, SUGGESTED_LIMIT, `Daily spending limit set to ${usd(SUGGESTED_LIMIT)} a day`); },
      };
    },
    ui: <>{confirmUi}<Toast toast={toast} onClose={closeToast} /></>,
  };
}

/** Cards of equal switches, or of the clock's fields: none of them is the feature's own on and off. */
const NO_MAIN: readonly Feature["id"][] = ["alerts", "local-time"];

/** What the level in use costs; null while the price is not read. */
function levelPrice(st: FeatureState, caps: ReturnType<typeof capReader>): string | null {
  const { settings } = st.ctx;
  const search = rankingOn(settings) ? st.rerank : "Next to nothing for each search";
  return search && hintsOn(settings) ? `${search}, and up to ${caps("MEMRAIN_CONTEXTUAL_LLM_BUDGET_USD", "5.0")} for each page saved` : search;
}

/** What a card and the feature's page both say; null on a server that predates every key of the feature. */
export function featureFacts(f: Feature, st: FeatureState) {
  const { settings } = st.ctx;
  const rows: Row[] = f.items.flatMap((item) => {
    const s = settings.find((x) => x.key === item.key);
    return s ? [{ item, s }] : [];
  });
  if (f.items.length > 0 && rows.length === 0) return null;
  const caps = capReader(settings);
  const main = NO_MAIN.includes(f.id) ? null : rows[0] ?? null;
  // A paid switch that is off cannot be turned on; a gated one that is on refuses every call.
  const needsLimit = st.limit === null && (
    rows.some(({ item, s }) => !item.kind && s.paid && (!isOn(s) || item.gated))
    || (main?.item.kind === "level" && main.s.paid)
    || Boolean(f.needs?.some((n) => n.kind === "limit")));
  const price = main?.item.kind === "amount"
    ? st.limit === null ? "Not set: Ask and paid background tasks stay off"
      : st.limit === 0 ? "Every paid call is refused"
      : `About ${usd(String(st.limit * 30))} a month at most`
    : f.price?.(caps)
      ?? (main && main.s.paid ? (main.item.kind === "level" ? levelPrice(st, caps) : null) ?? main.item.price?.(caps) ?? "Costs money" : "Free");
  const facts = f.id === "account-facts" && st.ctx.connectors ? ownAccounts(st.ctx.connectors).filter((a) => factsUnavailable(a) === null) : null;
  const missing = missingNeeds(f, st.ctx);
  const accountsOn = facts?.filter((a) => factsLine(a).on).length ?? 0;
  return {
    rows, main,
    rest: rows.filter((r) => r !== main),
    missing,
    /** The main switch over the parts is off: what is chosen waits for it. */
    stopped: f.starts !== undefined && partsOf(f, settings).stopped,
    /** Switched on, but doing nothing until what is missing is there. */
    waiting: ((main !== null && switchedOn(f, main.item, main.s)) || accountsOn > 0) && isHeld(f, st.ctx),
    needsLimit, price, caps,
    paid: rows.some((r) => r.s.paid) || Boolean(f.price),
    accounts: facts && (facts.length === 0 ? "No account to read yet"
      : `${accountsOn} of ${facts.length} ${facts.length === 1 ? "account" : "accounts"} on`),
  };
}
export type FeatureFacts = NonNullable<ReturnType<typeof featureFacts>>;

/** The feature's own switch or choice; switching it off first says what stops with it. `waiting`: on, but it cannot work yet. */
export function MainControl({ f, row, st, waiting }: { f: Feature; row: Row; st: FeatureState; waiting: boolean }) {
  if (f.always) return <span className="setting-state state-value">{isOn(row.s) ? "Always on" : "Off on this server"}</span>;
  if (f.starts) return <PartsControl f={f} row={row} st={st} />;
  const stops = stopsWith(f, st.ctx.settings);
  // What its own text names already is not said twice.
  const others = stops.filter((name) => !f.off.includes(name));
  return (
    <Control row={row} name={f.name} st={st} waiting={waiting} beforeOff={stops.length === 0 ? undefined : () => st.ask({
      title: `Turn ${f.name} off?`,
      body: <><p>{f.off}</p>{others.length > 0 && <p className="mt-2">This also stops {new Intl.ListFormat("en-GB").format(others)}.</p>}</>,
      action: "Turn off",
      danger: true,
    })} />
  );
}

// The main switch over a feature's parts. On means a part runs. Before it goes on it says what starts and what that can cost.
function PartsControl({ f, row, st }: { f: Feature; row: Row; st: FeatureState }) {
  const { settings } = st.ctx;
  const { on, stopped, start } = partsOf(f, settings);
  const first = settings.find((s) => s.key === f.starts);
  const flip = async () => {
    if (st.busy !== null) return;
    if (on) { await st.save(row.s, "0", `${f.name} turned off`); return; }
    const caps = capReader(settings);
    const yes = await st.ask({
      title: `Turn ${f.name} on?`,
      body: (
        <>
          <p>{start.length === 1 ? "This part runs every night:" : "These parts run every night:"}</p>
          <ul>{start.map((i) => <li key={i.key}>{i.name}: {i.about ? `${i.about} on a usual night. ` : ""}{i.price?.(caps)}.</li>)}</ul>
          {st.limit !== null && <p className="mt-2">All paid work together stops at {usd(String(st.limit))} a day.</p>}
        </>
      ),
      action: "Turn on",
    });
    if (!yes) return;
    // The part first: a refusal in between leaves everything off.
    if (first && start[0]?.key === f.starts && !isOn(first) && !await st.save(first, "1", `${start[0]!.name} turned on`)) return;
    if (stopped) await st.save(row.s, "1", `${f.name} turned on`);
  };
  return <Switch name={f.name} s={row.s} on={on} st={st} flip={() => void flip()} />;
}

/** What must be in place before the feature does anything, each with the button or the page that puts it right. */
export function Needs({ facts, st }: { facts: FeatureFacts; st: FeatureState }) {
  const { needsLimit, missing, waiting } = facts;
  if (!needsLimit && missing.length === 0) return null;
  return (
    <div className="feature-needs">
      <span className="feature-needs-label">{waiting ? "Waiting:" : "Needs first:"}</span>{" "}
      {needsLimit && <LimitNeed st={st} waiting={waiting} />}
      {missing.map((m, i) => (
        <span key={m.text}>
          {(needsLimit || i > 0) && ", "}
          {waiting ? m.state : m.text}{" "}
          {m.fix ? (
            <button type="button" className="btn-link" aria-disabled={st.busy !== null || undefined}
              onClick={() => { if (st.busy === null) st.fix(m.fix!); }}>
              {m.fix.label}
            </button>
          ) : m.href && <a href={m.href} aria-label={`Open the page for: ${m.text}`}>Open</a>}
        </span>
      ))}
    </div>
  );
}

// The limit a paid card waits for, with the one-click amount the docs suggest.
function LimitNeed({ st, waiting }: { st: FeatureState; waiting: boolean }) {
  const s = st.ctx.settings.find((x) => x.key === LIMIT_KEY);
  return (
    <span className="feature-limit-need">
      {waiting ? "no daily spending limit is set" : "a daily spending limit"}{" "}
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

const PendingTag = () => <span className="setting-tag tag-pending">Waiting for a restart</span>;

/** One setting's control. `beforeOff` is asked before a switch goes off; a no leaves it on. */
export function Control({ row, name, st, waiting = false, beforeOff }: { row: Row; name: string; st: FeatureState; waiting?: boolean; beforeOff?: (() => Promise<boolean>) | undefined }) {
  const { item, s } = row;
  const busy = st.busy === s.key;
  const pending = s.pendingRestart ? <PendingTag /> : null;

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
            : <a href="#spend" className="feature-change">Change</a>}
      </div>
    );
  }

  // Its card on the feature's page chooses it; a list shows only which one it is.
  if (item.kind === "level") return <span className="setting-state state-value">{levelName(st.ctx.settings)}</span>;

  if (item.kind === "time" || item.kind === "timezone") {
    // Memrain's own zone may be unset, and then says so; the digest's falls back to it.
    const now = item.kind === "time" ? timeValue(s) : s.key === ZONE_KEY ? textValue(s).trim() : zoneValue(s, st.ctx.settings);
    return (
      <div className="feature-control">
        {pending}
        {s.locked ? <><span className="setting-state state-value">{now || "Not chosen"}</span><Locked s={s} /></>
          : item.kind === "time"
            ? <TimeControl key={now} now={now} waits={afterRestart(s, now)} name={name} busy={busy} disabled={st.busy !== null}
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
          : <DaysControl key={now} now={now} waits={afterRestart(s, now)} max={item.maxDays} name={name} busy={busy} disabled={st.busy !== null}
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

  if (item.kind === "owner_source") {
    const now = textValue(s).trim();
    return (
      <div className="feature-control">
        {pending}
        <OwnerSourceControl now={now} name={name} busy={busy} disabled={s.locked || st.busy !== null}
          onSave={(v) => void st.save(s, v === "" ? null : v, v === "" ? "No place is chosen for these pages" : `These pages go into ${sourceName(v)}`)} />
        {s.locked && <Locked s={s} />}
      </div>
    );
  }

  const on = isOn(s);
  const flip = async () => {
    if (st.busy !== null || (on && beforeOff && !(await beforeOff()))) return;
    await st.save(s, on ? "0" : "1", `${name} turned ${on ? "off" : "on"}`);
  };
  return <Switch name={name} s={s} on={on} waiting={waiting} st={st} flip={() => void flip()} />;
}

function Switch({ name, s, on, waiting = false, st, flip }: { name: string; s: SettingView; on: boolean; waiting?: boolean; st: FeatureState; flip: () => void }) {
  const block = switchBlock(s, on ? "0" : "1", st.limit);
  return (
    <div className="feature-control">
      {s.pendingRestart && <PendingTag />}
      {block === "locked" && <Locked s={s} />}
      <button type="button" className={`switch-btn${on && !waiting ? " on" : ""}`} aria-pressed={on} aria-label={name}
        disabled={block !== null} aria-disabled={st.busy !== null || undefined}
        onClick={flip}>
        {st.busy === s.key ? "Saving…" : on ? waiting ? "Waiting" : "On" : "Off"}
      </button>
      {block === "guard" && on && <InfoTip label={`Turning ${name} off`}>It protects your data, so it can be turned on here but turned off only on the server.</InfoTip>}
    </div>
  );
}

// Free text, saved when the field is left or Enter is pressed, only when it changed.
export function TextControl({ id, now, name, placeholder, busy, disabled, onSave }: {
  id?: string; now: string; name: string; placeholder?: string | undefined; busy: boolean; disabled: boolean; onSave: (v: string) => void;
}) {
  const [draft, setDraft] = useState(now);
  const commit = () => { const v = draft.trim(); if (!disabled && v !== now.trim()) onSave(v); };
  return (
    <>
      <input id={id} type="text" aria-label={name} value={draft} disabled={disabled} placeholder={placeholder} maxLength={1700}
        onChange={(e) => setDraft(e.target.value)} onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
      {busy && <span className="muted small">Saving…</span>}
    </>
  );
}

// One of the sources only the owner reads: the server's list, so a name that would not work cannot be picked.
function OwnerSourceControl({ now, name, busy, disabled, onSave }: { now: string; name: string; busy: boolean; disabled: boolean; onSave: (v: string) => void }) {
  const list = useAsync(() => automationApi.peopleSources(now), [now]);
  const ids = list.data?.sources;
  const nameOf = tellApart((ids ?? []).map((id) => ({ id })), (s) => sourceName(s.id), (s) => s.id);
  if (!ids) {
    return list.status === "error"
      ? <span className="small">Memrain could not read the sources. <button type="button" className="btn-link" onClick={list.reload}>Try again</button></span>
      : <span className="muted small">{now === "" ? "Loading…" : sourceName(now)}</span>;
  }
  const wrong = now !== "" && !ids.includes(now);
  return (
    <>
      {(ids.length > 0 || now !== "") && (
        <select aria-label={name} value={now} disabled={disabled} aria-invalid={wrong || undefined} onChange={(e) => onSave(e.target.value)}>
          <option value="">Not chosen</option>
          {wrong && <option value={now}>{now} (does not work)</option>}
          {ids.map((id) => <option key={id} value={id}>{nameOf({ id })}</option>)}
        </select>
      )}
      {busy && <span className="muted small">Saving…</span>}
      {wrong && <span className="setting-error" role="status">No page is written: {list.data?.problem ?? `"${now}" is not a source only you read`}.</span>}
      {ids.length === 0 && <span className="small">First mark a source “Only you” under <a href="#access">Rules</a>.</span>}
    </>
  );
}

// A number of days, saved when the field is left or Enter is pressed, only when it changed and is in range.
function DaysControl({ now, waits, max = 365, name, busy, disabled, onSave }: { now: string; waits: string | null; max?: number; name: string; busy: boolean; disabled: boolean; onSave: (v: string) => void }) {
  const id = useId();
  const [draft, setDraft] = useState(now);
  const [problem, setProblem] = useState("");
  const commit = () => {
    const v = draft.trim();
    if (disabled || v === now) return;
    if (validDays(v, max)) onSave(String(Number(v)));
    else setProblem(`Choose 1 to ${max} days. ${unchanged(now, waits)}`);
  };
  return (
    <>
      <input type="number" aria-label={name} value={draft} disabled={disabled} min={1} max={max} step={1} inputMode="numeric"
        aria-invalid={!validDays(draft, max) || undefined} aria-describedby={problem ? id : undefined}
        onChange={(e) => { setDraft(e.target.value); setProblem(""); }} onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
      {busy && <span className="muted small">Saving…</span>}
      {problem && <span id={id} className="setting-error" role="alert">{problem}</span>}
    </>
  );
}

// A time of day, saved when the field is left or Enter is pressed, only when it changed and is a whole HH:MM.
function TimeControl({ now, waits, name, busy, disabled, onSave }: { now: string; waits: string | null; name: string; busy: boolean; disabled: boolean; onSave: (v: string) => void }) {
  const id = useId();
  const [draft, setDraft] = useState(now);
  const [problem, setProblem] = useState("");
  const commit = () => {
    if (disabled || draft === now) return;
    if (validTime(draft)) onSave(draft);
    else setProblem(`Choose a time, such as 07:00. ${unchanged(now, waits)}`);
  };
  return (
    <>
      <input type="time" aria-label={name} value={draft} disabled={disabled} step={60}
        aria-invalid={problem !== "" || undefined} aria-describedby={problem ? id : undefined}
        onChange={(e) => { setDraft(e.target.value); setProblem(""); }} onBlur={commit}
        onKeyDown={(e) => { if (e.key === "Enter") commit(); }} />
      {busy && <span className="muted small">Saving…</span>}
      {problem && <span id={id} className="setting-error" role="alert">{problem}</span>}
    </>
  );
}

export function LocalTimeLine({ settings }: { settings: readonly SettingView[] }) {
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

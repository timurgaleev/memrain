import { useEffect, useId, useState, type ReactNode } from "react";
import { useAsync, usePagedList } from "../hooks.ts";
import { actionFacts, confirmable, findingText, skillBadge, VERSION_STATE, type AgentAction, type AgentWorkCalls, type SkillChange, type SkillRow, type SkillText } from "../lib/agent-rules.ts";
import { errorSentence } from "../lib/error-text.ts";
import { fmtTime } from "../lib/format.ts";
import { InfoTip } from "./InfoTip.tsx";
import { LoadMore } from "./LoadMore.tsx";
import { useConfirm } from "./Confirm.tsx";
import { Section } from "./Tile.tsx";

// What apps reported and the skills they wrote. An app's own words are shown as plain text, never as a page's text.

/** A search the server answers: asked a moment after the last key. */
function useSearch(label: string): { q: string; clear: () => void; field: ReactNode } {
  const id = useId();
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setQ(typed.trim()), 300);
    return () => clearTimeout(t);
  }, [typed]);
  return {
    q,
    clear: () => { setTyped(""); setQ(""); },
    field: (
      <div className="field list-search">
        <label htmlFor={id}>{label}</label>
        <input id={id} type="search" value={typed} autoComplete="off" spellCheck={false} onChange={(e) => setTyped(e.target.value)} />
      </div>
    ),
  };
}

/** One change at a time, and one line about how it went. */
export function useChange(after: () => void) {
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async <T,>(change: () => Promise<T>, done: (r: T) => string): Promise<boolean> => {
    setBusy(true);
    setSaid(null);
    try {
      const r = await change();
      setSaid({ ok: true, text: done(r) });
      return true;
    } catch (e) {
      setSaid({ ok: false, text: errorSentence(e) });
      return false;
    } finally {
      setBusy(false);
      after();
    }
  };
  return { busy, run, said: said && <p className={said.ok ? "notice" : "setting-error"} role={said.ok ? "status" : "alert"}>{said.text}</p> };
}

/** Actions newest first. */
export function ActionsList({ calls, onConfirm }: {
  calls: AgentWorkCalls;
  onConfirm: (a: AgentAction, what: { undone: true } | { minutes?: number }) => Promise<unknown>;
}) {
  const { q, clear, field } = useSearch("Find an action");
  const list = usePagedList<AgentAction, boolean>(async (cursor, limit) => {
    const page = await calls.actions({ q, cursor, limit });
    return { items: page.actions, next: page.next_cursor, meta: page.any };
  }, [q]);
  const { busy, run, said } = useChange(list.reload);
  const none = list.data?.meta === false;
  return (
    <>
      {(!none || q !== "") && field}
      {said}
      <Section state={list} isEmpty={(d) => d.items.length === 0}
        emptyText={none ? "No app has reported an action yet. An app reports here what it did for you outside Memrain, if it was asked to or knows how."
          : <>No action matches “{q}”. <button type="button" className="btn-link" onClick={clear}>Show every action</button></>}>
        {({ items }) => (
          <ul className="line-list">
            {items.map((a) => {
              const can = confirmable(a);
              const label = can === null ? "" : "undone" in can ? "Yes, it was undone" : "This is right";
              return (
                <li key={a.action_id}>
                  <span>
                    {a.summary}
                    <span className="muted small line-sub">
                      {actionFacts(a).join(" · ")} · <time dateTime={a.happened_at}>{fmtTime(a.happened_at)}</time>
                    </span>
                  </span>
                  {can !== null && (
                    <button type="button" className="btn btn-secondary btn-sm" disabled={busy} aria-label={`${label}: ${a.summary}`}
                      onClick={() => void run(() => onConfirm(a, can), () => ("undone" in can ? "Confirmed as undone. Its amount counts against no limit any more." : "Confirmed."))}>
                      {label}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Section>
      <LoadMore list={list} />
    </>
  );
}

/** Skills, those that wait for a decision first. */
export function SkillsList({ calls }: { calls: AgentWorkCalls }) {
  const { q, clear, field } = useSearch("Find a skill");
  const list = usePagedList<SkillRow, boolean>(async (cursor, limit) => {
    const page = await calls.skills({ q, cursor, limit });
    return { items: page.skills, next: page.next_cursor, meta: page.any };
  }, [q]);
  const [open, setOpen] = useState<string | null>(null);
  const none = list.data?.meta === false;
  return (
    <>
      {(!none || q !== "") && field}
      <Section state={list} isEmpty={(d) => d.items.length === 0}
        emptyText={none ? "No app has written a skill yet. Ask an app to save how you do a recurring task as a skill, and it is listed here for you to read."
          : <>No skill matches “{q}”. <button type="button" className="btn-link" onClick={clear}>Show every skill</button></>}>
        {({ items }) => (
          <ul className="line-list">
            {items.map((s) => {
              const badge = skillBadge(s);
              const isOpen = open === s.name;
              return (
                <li key={s.name}>
                  <span>
                    {s.name} <span className={`badge ${badge.on ? "badge-success" : "badge-off"}`}>{badge.text}</span>
                    <span className="muted small line-sub">
                      {s.description || "No description"}
                    </span>
                  </span>
                  <button type="button" className="btn btn-secondary btn-sm" aria-expanded={isOpen} aria-label={`${isOpen ? "Close" : "Read"} ${s.name}`} onClick={() => setOpen(isOpen ? null : s.name)}>
                    {isOpen ? "Close" : "Read"}
                  </button>
                  {isOpen && <OneSkill key={s.name} calls={calls} row={s} onChanged={list.reload} />}
                </li>
              );
            })}
          </ul>
        )}
      </Section>
      <LoadMore list={list} />
    </>
  );
}

/** The text of one skill, what the check said and what can be done with the version shown. */
function OneSkill({ calls, row, onChanged }: { calls: AgentWorkCalls; row: SkillRow; onChanged: () => void }) {
  const id = useId();
  const [version, setVersion] = useState<number | null>(null);
  const text = useAsync(() => calls.skill(row.name, version), [row.name, version]);
  const { busy, run, said } = useChange(() => { void text.reload(); onChanged(); });
  const [confirmUi, ask] = useConfirm();
  const change = (action: SkillChange, done: string, at?: number) => void run(() => calls.changeSkill(row.name, action, at), () => done);
  const turnOn = async (t: SkillText) => {
    if (await ask({
      title: `Turn on “${row.name}”?`,
      body: "Your apps find it in Memrain and can work the way this text says. Turn it on only after you read it. You can turn it off again at any time.",
      action: "Turn on",
    })) change("enable", `“${row.name}” is on.`, t.version);
  };
  const turnOff = async () => {
    if (await ask({ title: `Turn off “${row.name}”?`, body: "Apps stop finding it. Every version of its text stays here.", action: "Turn off", danger: true })) change("retire", `“${row.name}” is off.`);
  };
  return (
    <div className="skill-open">
      {confirmUi}
      {said}
      <Section state={text}>
        {(t) => (
          <>
            {t.versions.length > 1 && (
              <div className="field list-search">
                <label htmlFor={id}>Version</label>
                <select id={id} value={t.version} onChange={(e) => setVersion(Number(e.target.value))}>
                  {t.versions.map((v) => <option key={v.version} value={v.version}>{v.version}, {VERSION_STATE[v.state]}, {fmtTime(v.at)}</option>)}
                </select>
              </div>
            )}
            <pre className="raw skill-text" tabIndex={0} aria-label={`Text of ${row.name}`}>{t.body}</pre>
            <Checked t={t} />
            <div className="page-actions">
              {(t.state === "draft" || t.state === "failed") && (
                <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => change("check", "Checked. The result is under the text.", t.version)}>Check</button>
              )}
              {(t.state === "checked" || t.state === "retired") && t.report?.ok === true && (
                <button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => void turnOn(t)}>Turn on</button>
              )}
              {row.can_undo && (
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => change("rollback", "The version before is on again.")}>Back to the version before</button>
              )}
              {row.live !== null && <button type="button" className="btn btn-danger btn-sm" disabled={busy} onClick={() => void turnOff()}>Turn off</button>}
            </div>
          </>
        )}
      </Section>
    </div>
  );
}

function Checked({ t }: { t: SkillText }) {
  if (t.report === null) return <p className="muted small">Not checked yet.</p>;
  const { errors, warnings, private_names: names, ok } = t.report;
  return (
    <div className="small">
      <p>
        {ok ? "The check found nothing that keeps it off." : "The check found something, so it stays off:"}{" "}
        <InfoTip label="the check">
          It looks for tools that do not exist, for passwords, for text that tells an app to go around you, and for names from your memory. It
          cannot judge whether the work itself is right, so read the text before you turn it on.
        </InfoTip>
      </p>
      {errors.length + warnings.length > 0 && (
        <ul className="blocker-list">
          {errors.map((f, i) => <li key={`e${i}`} className="error-text">{findingText(f)}</li>)}
          {warnings.map((f, i) => <li key={`w${i}`}>{findingText(f)}{f.rule === "private-name" && names.length > 0 && ` Names: ${names.join(", ")}.`}</li>)}
        </ul>
      )}
    </div>
  );
}

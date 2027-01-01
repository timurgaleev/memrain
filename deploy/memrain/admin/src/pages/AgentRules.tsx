import { useId, useState } from "react";
import { agentAdminApi } from "../api-cards.ts";
import { ActionsList, SkillsList, useChange } from "../components/AgentWork.tsx";
import { AgentRuleList } from "../components/AgentRuleList.tsx";
import { useConfirm } from "../components/Confirm.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { Tabs } from "../components/Tabs.tsx";
import { Section } from "../components/Tile.tsx";
import { useAsync } from "../hooks.ts";
import { AGENT_PARTS, asksEachTime, HAS_AMOUNT, RECIPIENTS, ruleText, SETS, VERB_CHOICES, type AgentRule, type Decision, type Period, type Recipient, type RuleAsked } from "../lib/agent-rules.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";

/** The passkey is asked for only where the server wants it. */
const calls = { ...agentAdminApi, changeSkill: (...a: Parameters<typeof agentAdminApi.changeSkill>) => withReauth(() => agentAdminApi.changeSkill(...a)) };

/** `#agent-rules`: the owner's rules for apps, what apps reported, and the skills they wrote. */
export function AgentRulesPage({ param }: { param: string | null }) {
  const part = Math.max(0, AGENT_PARTS.findIndex(([id]) => id === param));
  return (
    <>
      <h1 className="page-title">
        What apps may do{" "}
        <InfoTip label="what apps may do">
          Before an app sends, buys, books or deletes something for you, it can ask Memrain and gets your rule as the answer. Without a rule the
          app's own questions to you decide. Changing a rule asks for your passkey, and no app can change one. What an app saves in Memrain itself is set
          under Permissions, on the Apps page.
        </InfoTip>
      </h1>
      <PageIntro>Your rules for what apps do in your name. Memrain tells them to an app that asks; it cannot hold back one that does not.</PageIntro>
      <Tabs label="What apps may do" titles={AGENT_PARTS.map(([, title]) => title)} selected={part} onSelect={(i) => { window.location.hash = `agent-rules/${AGENT_PARTS[i]![0]}`; }}>
        {part === 0 && <Rules />}
        {part === 1 && <ActionsList calls={calls} onConfirm={(a, what) => withReauth(() => agentAdminApi.confirm(a.action_id, what))} />}
        {part === 2 && <SkillsList calls={calls} />}
      </Tabs>
    </>
  );
}

function Rules() {
  const report = useAsync(() => agentAdminApi.rules(), []);
  const { busy, run, said } = useChange(report.reload);
  const [confirmUi, ask] = useConfirm();
  const [adding, setAdding] = useState(false);
  const put = async (s: typeof SETS[number], inUse: string | null) => {
    if (await ask({
      title: `Use “${s.name}”?`,
      body: `${s.about} ${inUse === null ? "Your own rules stay." : "It takes the place of the choice in use now. Your own rules stay."} Where a rule of yours is about the same thing, the more exact one answers, and of two equal ones the stricter.`,
      action: "Use it",
    })) await run(() => withReauth(() => agentAdminApi.useSet(s.id)), () => `“${s.name}” is in use.`);
  };
  const remove = async (r: AgentRule, text: string) => {
    if (await ask({ title: "Remove this rule?", body: text, action: "Remove", danger: true })) await run(() => withReauth(() => agentAdminApi.removeRule(r.id)), () => "The rule is removed.");
  };
  const add = (rule: RuleAsked) => run(() => withReauth(() => agentAdminApi.addRule(rule)), (r) => [
    `Added: ${ruleText(r.rule)}`,
    ...(r.replaced.length > 0 ? [`It took the place of: ${r.replaced.map(ruleText).join(" ")}`] : []),
    ...(r.silenced_by !== null ? [`It has no effect yet, because this one always comes first: ${ruleText(r.silenced_by)}`] : []),
  ].join(" ")).then((ok) => { if (ok) setAdding(false); });
  return (
    <>
      {confirmUi}
      {said}
      <Section state={report}>
        {(d) => (
          <>
            <section className="panel mb-4">
              <h2 className="panel-title">Ready-made choices</h2>
              <ul className="line-list">
                {SETS.map((s) => (
                  <li key={s.id}>
                    <span>{s.name}<span className="muted small line-sub">{s.about}</span></span>
                    {d.set?.name === s.id && <span className="badge badge-success">{d.set.complete ? "In use" : "In use, changed by you"}</span>}
                    {(d.set?.name !== s.id || !d.set.complete) && (
                      <button type="button" className="btn btn-secondary btn-sm" disabled={busy} aria-label={`Use ${s.name}`} onClick={() => void put(s, d.set?.name ?? null)}>{d.set?.name === s.id ? "Use all of it" : "Use"}</button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
            <section className="panel mb-4">
              <div className="panel-head">
                <h2 className="panel-title">Your rules</h2>
                {!adding && <button type="button" className="btn btn-primary btn-sm" onClick={() => setAdding(true)}>Add a rule</button>}
              </div>
              {adding && <AddRule busy={busy} onAdd={add} onClose={() => setAdding(false)} />}
              {d.rules.length === 0 ? !adding && <div className="empty-note">No rules yet, so each app asks you in its own way. Use a ready-made choice or add a rule.</div> : (
                <AgentRuleList rules={d.rules} action={(r, text) => (
                  <button type="button" className="btn btn-danger btn-sm" disabled={busy} aria-label={`Remove: ${text}`} onClick={() => void remove(r, text)}>Remove</button>
                )} />
              )}
            </section>
          </>
        )}
      </Section>
    </>
  );
}

const DECISIONS: ReadonlyArray<readonly [Decision, string]> = [["ask", "ask me first"], ["allow", "may do it"], ["deny", "never do it"]];
const PERIODS: readonly Period[] = ["day", "week", "month"];

/** One rule, read back as the sentence it will be while it is put together. */
function AddRule({ busy, onAdd, onClose }: {
  busy: boolean; onAdd: (r: RuleAsked) => Promise<void>; onClose: () => void;
}) {
  const id = useId();
  const [verb, setVerb] = useState("send");
  const [decision, setDecision] = useState<Decision>("ask");
  const [recipient, setRecipient] = useState<Recipient | "">("");
  const [merchant, setMerchant] = useState("");
  const [max, setMax] = useState("");
  const [total, setTotal] = useState("");
  const [period, setPeriod] = useState<Period>("month");
  const [currency, setCurrency] = useState("EUR");
  const [enforce, setEnforce] = useState(false);
  const [free, setFree] = useState(false);
  const amounts = decision === "allow" && HAS_AMOUNT.has(verb);
  const number = (s: string) => (amounts && s.trim() !== "" ? Number(s) : null);
  const limit = number(max);
  const budget = number(total);
  const mayAsk = decision === "allow" && asksEachTime(verb, limit !== null || budget !== null);
  const rule: RuleAsked = {
    verb, decision, merchant: merchant.trim() || null, recipient: recipient || null,
    currency: limit === null && budget === null ? null : currency.trim().toUpperCase(), max_amount: limit, budget_amount: budget, budget_window: budget === null ? null : period,
    enforce: budget !== null && enforce, approval: mayAsk && free ? "none" : "default",
  };
  return (
    <form className="connect-form rule-form" onSubmit={(e) => { e.preventDefault(); void onAdd(rule); }}>
      <div className="field">
        <label htmlFor={`${id}-verb`}>When apps want to</label>
        <select id={`${id}-verb`} value={verb} onChange={(e) => setVerb(e.target.value)}>{VERB_CHOICES.map(([v, text]) => <option key={v} value={v}>{text}</option>)}</select>
      </div>
      <div className="field">
        <label htmlFor={`${id}-decision`}>They</label>
        <select id={`${id}-decision`} value={decision} onChange={(e) => setDecision(e.target.value as Decision)}>{DECISIONS.map(([d, text]) => <option key={d} value={d}>{text}</option>)}</select>
      </div>
      <div className="field">
        <label htmlFor={`${id}-to`}>For whom</label>
        <select id={`${id}-to`} value={recipient} onChange={(e) => setRecipient(e.target.value as Recipient | "")}>
          <option value="">anybody</option>
          {RECIPIENTS.map(([r, text]) => <option key={r} value={r}>{text}</option>)}
        </select>
      </div>
      <div className="field">
        <span className="label-row">
          <label htmlFor={`${id}-at`}>At one shop or service</label>
          <InfoTip label="the name of a shop">
            The name must match exactly, apart from capital letters. A rule for “Amazon” says nothing about “Amazon.de”, and the app chooses the name it gives. Add a rule for each name.
          </InfoTip>
        </span>
        <input id={`${id}-at`} value={merchant} maxLength={200} placeholder="any" autoComplete="off" onChange={(e) => setMerchant(e.target.value)} />
      </div>
      {amounts && (
        <>
          <div className="field">
            <label htmlFor={`${id}-max`}>Up to, each time</label>
            <input id={`${id}-max`} type="number" inputMode="decimal" min="0" step="any" value={max} placeholder="no limit" onChange={(e) => setMax(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor={`${id}-total`}>Up to, in total</label>
            <input id={`${id}-total`} type="number" inputMode="decimal" min="0" step="any" value={total} placeholder="no limit" onChange={(e) => setTotal(e.target.value)} />
          </div>
          {budget !== null && (
            <div className="field">
              <label htmlFor={`${id}-period`}>In total for a</label>
              <select id={`${id}-period`} value={period} onChange={(e) => setPeriod(e.target.value as Period)}>{PERIODS.map((p) => <option key={p} value={p}>{p}</option>)}</select>
            </div>
          )}
          {(limit !== null || budget !== null) && (
            <div className="field">
              <label htmlFor={`${id}-currency`}>Currency</label>
              <input id={`${id}-currency`} value={currency} required pattern="[A-Za-z]{3}" title="Three letters, such as EUR" maxLength={3} autoCapitalize="characters" autoComplete="off" onChange={(e) => setCurrency(e.target.value)} />
            </div>
          )}
          {budget !== null && (
            <label className="checkbox-label"><input type="checkbox" checked={enforce} onChange={(e) => setEnforce(e.target.checked)} /> Refuse what goes over the total</label>
          )}
        </>
      )}
      {mayAsk && <label className="checkbox-label"><input type="checkbox" checked={free} onChange={(e) => setFree(e.target.checked)} /> Without asking me each time</label>}
      <output className="rule-preview" htmlFor={`${id}-verb ${id}-decision`}>{ruleText(rule)}</output>
      <div className="page-actions">
        <button type="submit" className="btn btn-primary btn-sm" disabled={busy}>{busy ? "Adding…" : "Add this rule"}</button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={onClose}>Cancel</button>
      </div>
    </form>
  );
}

import { useId } from "react";
import { automationApi } from "../api-automation.ts";
import { Control, LocalTimeLine, MainControl, Needs, featureFacts, type FeatureFacts, type FeatureState } from "../components/FeatureControls.tsx";
import { SavedQuestions } from "../components/SavedQuestions.tsx";
import { PageKinds } from "../components/PageKinds.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { PromiseCounts } from "../components/PromiseCounts.tsx";
import { advancedHref, countOn, type Feature } from "../lib/features.ts";
import { plainLabel } from "../lib/settings.ts";
import { SearchQualityCard } from "./SearchQuality.tsx";

/** One feature on its own page: its switch, what it does and costs, and every setting it has. */
export function FeatureDetail({ f, st }: { f: Feature; st: FeatureState }) {
  const facts = featureFacts(f, st);
  const text = (title: string, body: string) => <><h2 className="section-title">{title}</h2><p>{body}</p></>;
  return (
    <>
      <div className="crumbs"><a href="#features">← All features</a></div>
      <h1 className="page-title">{f.name}</h1>
      <PageIntro>{f.purpose}</PageIntro>
      {facts === null ? <div className="notice">This server does not have this feature yet.</div> : (
        <div className="feature-page">
          <div className="feature-switch"><SwitchPanel f={f} facts={facts} st={st} /></div>
          <div className="feature-text">
            <h2 className="section-title">What it does</h2>
            {f.what.map((p) => <p key={p}>{p}</p>)}
            {f.example && text("Example", f.example)}
            {text("What it reads", f.reads)}
            {text("Who sees the result", f.sees)}
            <h2 className="section-title">What it costs</h2>
            {/* The live amount first; a free feature's text says so itself. */}
            {(facts.paid || facts.main?.item.kind === "amount") && <p className="feature-price">{facts.price}.</p>}
            <p>{f.cost}</p>
            {text("If you turn it off", f.off)}
          </div>
          <div className="feature-side">
            {f.id === "search-mode" && <SearchQualityCard st={st} />}
            {f.id === "overnight" && <SavedQuestions load={automationApi.savedQuestions} send={automationApi.changeQuestion} />}
            {f.id === "page-kinds" && <PageKinds say={st.say} />}
            {facts.rest.length > 0 && <SettingsPanel f={f} facts={facts} st={st} />}
          </div>
        </div>
      )}
    </>
  );
}

function SwitchPanel({ f, facts, st }: { f: Feature; facts: FeatureFacts; st: FeatureState }) {
  const { main, accounts } = facts;
  const failed = main && st.failures[main.s.key];
  const needs = facts.needsLimit || facts.missing.length > 0;
  if (!main && !accounts && !f.link && !needs) return null;
  return (
    <section className="panel feature-panel" aria-label={`Switch and links of ${f.name}`}>
      {main && (
        <div className="feature-head">
          <span className="feature-name">{f.name}</span>
          <MainControl f={f} row={main} st={st} waiting={facts.waiting} />
        </div>
      )}
      {accounts && <p className="feature-purpose">{accounts}</p>}
      {failed && <p className="setting-error" role="alert">{failed}</p>}
      <Needs facts={facts} st={st} />
      {f.id === "promises" && <PromiseCounts path="/admin/api/promise-counts" />}
      <div className="feature-links">
        {f.link && <a href={f.link.href}>{f.link.label}</a>}
        {main && <a href={advancedHref(main.s.key)}>Advanced setting</a>}
      </div>
    </section>
  );
}

function SettingsPanel({ f, facts, st }: { f: Feature; facts: FeatureFacts; st: FeatureState }) {
  const id = useId();
  const switches = facts.rest.filter((r) => !r.item.kind).map((r) => r.s);
  return (
    <section className="panel feature-panel" aria-labelledby={id}>
      <div className="panel-head">
        <h2 className="panel-title" id={id}>Settings</h2>
        {switches.length > 0 && <span className="muted small">{countOn(switches)} {facts.stopped ? "chosen" : "on"}</span>}
      </div>
      {f.id === "local-time" && <LocalTimeLine settings={st.ctx.settings} />}
      <ul className="feature-items">
        {facts.rest.map((row) => {
          const name = row.item.name ?? plainLabel(row.s.label);
          return (
            <li key={row.s.key}>
              <div className="feature-item">
                <span className="feature-item-name">{name}</span>
                <Control row={row} name={name} st={st} waiting={facts.stopped} />
              </div>
              {row.item.help && <p className="setting-note">{row.item.help}</p>}
              {st.failures[row.s.key] && <p className="setting-error" role="alert">{st.failures[row.s.key]}</p>}
              <p className="feature-item-foot">
                {row.s.paid && row.item.price && <><span className="feature-cost">{row.item.price(facts.caps)}</span> · </>}
                <a href={advancedHref(row.s.key)} aria-label={`Advanced setting: ${name}`}>Advanced</a>
              </p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

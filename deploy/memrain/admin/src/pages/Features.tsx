import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { RestartBanner } from "../components/RestartBanner.tsx";
import { LocalTimeLine, MainControl, Needs, featureFacts, useFeatures, type FeatureState } from "../components/FeatureControls.tsx";
import { FEATURE_GROUPS, countOn, featureById, featureHref, type Feature } from "../lib/features.ts";
import { SETTINGS_OFF } from "../lib/settings.ts";
import { FeatureDetail } from "./FeatureDetail.tsx";

/** What Memrain does: every feature as a short card, and `#features/<id>` as the feature's own page. */
export function FeaturesPage({ param }: { param: string | null }) {
  const { report, state, ui } = useFeatures();
  const feature = featureById(param);
  return (
    <>
      {feature === null && (
        <div className="page-head">
          <div className="page-head-text">
            <h1 className="page-title">
              Features{" "}
              <InfoTip label="Features">
                Each switch is also a row under All settings, where its change history is.
                Paid features spend only inside the daily spending limit.
              </InfoTip>
            </h1>
            <PageIntro>What Memrain does for you. Open a feature to see how it works, what it reads and what it costs.</PageIntro>
          </div>
        </div>
      )}
      <Section state={report}>
        {(r) => {
          const st = state(r);
          return (
            <>
              {r.database === "unavailable" && (
                <div className="warning-bar" role="alert">
                  The database could not be read, so nothing can be switched here right now.
                </div>
              )}
              {r.database === "disabled" && <div className="warning-bar" role="status">{SETTINGS_OFF}</div>}
              <RestartBanner report={r} />
              {feature !== null ? <FeatureDetail key={feature.id} f={feature} st={st} /> : FEATURE_GROUPS.map((g) => (
                <section key={g.id} className="feature-group" aria-labelledby={`features-${g.id}`}>
                  <h2 id={`features-${g.id}`} className="section-title">{g.title}</h2>
                  <p className="feature-intro">
                    {g.intro}
                    {g.id === "day" && <> Your own choices are on <a href="#me">My settings</a>.</>}
                  </p>
                  <ul className="feature-grid">
                    {g.features.map((f) => <FeatureCard key={f.id} f={f} st={st} />)}
                  </ul>
                </section>
              ))}
            </>
          );
        }}
      </Section>
      {ui}
    </>
  );
}

function FeatureCard({ f, st }: { f: Feature; st: FeatureState }) {
  const facts = featureFacts(f, st);
  if (facts === null) return null;
  const { main, rest, price, paid, accounts, waiting, stopped } = facts;
  const failed = main && (st.failures[main.s.key] ?? (f.starts && st.failures[f.starts]));
  const switches = rest.filter((r) => !r.item.kind).map((r) => r.s);
  return (
    // The name's link is the way in by keyboard; a click anywhere else on the card, except on a control, does the same.
    <li className="panel feature-card" aria-labelledby={`feature-${f.id}`} onClick={(e) => {
      if (!(e.target as Element).closest("a, button, input, select, label") && window.getSelection()?.isCollapsed !== false) window.location.hash = featureHref(f.id);
    }}>
      <div className="feature-head">
        <h3 id={`feature-${f.id}`} className="feature-name"><a href={featureHref(f.id)}>{f.name}</a></h3>
        {main && <MainControl f={f} row={main} st={st} waiting={waiting} />}
      </div>
      <p className="feature-purpose">{f.purpose}</p>
      <div className="feature-meta">
        {f.id === "local-time" && <LocalTimeLine settings={st.ctx.settings} />}
        {accounts && <span>{accounts}</span>}
        <span className={`feature-cost${paid ? " is-paid" : ""}`}>{price}</span>
        {rest.length > 0 && (
          <span>
            {switches.length > 0 && `${countOn(switches)} ${f.id === "promises" ? "kinds of content" : stopped ? "chosen" : "on"} · `}
            <a href={featureHref(f.id)} aria-label={`Settings of ${f.name}`}>Settings</a>
          </span>
        )}
        <Needs facts={facts} st={st} />
      </div>
      {failed && <p className="setting-error" role="alert">{failed}</p>}
    </li>
  );
}

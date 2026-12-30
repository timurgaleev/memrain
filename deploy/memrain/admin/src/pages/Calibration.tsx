import { api } from "../api";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { PageIntro } from "../components/PageIntro.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { fmtTime } from "../lib/format.ts";
import { modelName } from "../lib/model-name.ts";

interface Profile {
  generated_at: string;
  total_graded: number;
  correct: number;
  incorrect: number;
  partial: number;
  unresolvable: number;
  accuracy: number | null;
  pattern_statements: string[];
  bias_tags: string[];
  model_id: string;
}

export function CalibrationPage() {
  const state = useAsync<{ profile: Profile | null }>(() => api.calibrationProfile(), []);
  return (
    <>
      <h1 className="page-title">
        Calibration{" "}
        <InfoTip label="Calibration">
          When Memrain says it is 70% sure, it should be right about 70 times in 100. This page checks that, using
          predictions whose outcome is known. The regular upkeep does the counting.
        </InfoTip>
      </h1>
      <PageIntro>For whoever checks the quality of Memrain's conclusions: how often its predictions came true.</PageIntro>
      <Section
        state={state}
        isEmpty={(d) => d.profile === null}
        emptyText={<>Nothing to show yet. It appears once some predictions have a known outcome. <a href="#autonomy">Open Tasks</a></>}
      >
        {(d) => d.profile && <CalibrationResult profile={d.profile} />}
      </Section>
    </>
  );
}

function CalibrationResult({ profile }: { profile: Profile }) {
  return (
    <>
      <div className="metrics">
        <div className="metric"><div className="metric-value">{profile.accuracy === null ? "—" : `${Math.round(profile.accuracy * 100)}%`}</div><div className="metric-label">Right</div></div>
        <div className="metric"><div className="metric-value">{profile.total_graded}</div><div className="metric-label">Checked</div></div>
        <div className="metric"><div className="metric-value">{profile.correct}</div><div className="metric-label">Came true</div></div>
        <div className="metric"><div className="metric-value">{profile.incorrect}</div><div className="metric-label">Did not</div></div>
      </div>

      {profile.pattern_statements.length > 0 && (
        <>
          <h2 className="section-title">What we noticed</h2>
          <ul className="list-plain text-secondary text-sm">
            {profile.pattern_statements.map((s, i) => <li key={i} className="mb-2">{s}</li>)}
          </ul>
        </>
      )}

      {profile.bias_tags.length > 0 && (
        <>
          <h2 className="section-title">Common mistakes</h2>
          <div>{profile.bias_tags.map((t, i) => <span key={`${t}:${i}`} className="badge badge-admin mr-2">{t}</span>)}</div>
        </>
      )}

      <h2 className="section-title">Details</h2>
      <div className="health-panel measure-sm">
        <div className="health-row"><span>Partly true</span><span className="mono">{profile.partial}</span></div>
        <div className="health-row"><span>Could not be decided</span><span className="mono">{profile.unresolvable}</span></div>
        <div className="health-row"><span>Model</span><span title={profile.model_id}>{modelName(profile.model_id)}</span></div>
        <div className="health-row"><span>Counted</span><span className="mono">{fmtTime(profile.generated_at)}</span></div>
      </div>
    </>
  );
}

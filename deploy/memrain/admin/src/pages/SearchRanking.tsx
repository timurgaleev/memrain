import { useId, useState } from "react";
import { cardsApi, type RerankChoice, type RerankReport, type RerankTest } from "../api-cards.ts";
import { useAsync } from "../hooks.ts";
import { Section } from "../components/Tile.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { saveSettings } from "../components/TurnOnSetting.tsx";
import { FEATURE_TEXT } from "../lib/feature-text.ts";
import { RERANK_NAMES, featureHref, rerankPrice } from "../lib/features.ts";
import { lockText, stateText, type SettingView } from "../lib/settings.ts";

type Choice = "off" | RerankChoice;

const OPTIONS: ReadonlyArray<{ id: Choice; label: string; why: string }> = [
  { id: "off", label: "Off", why: "Results keep the order the search itself gives them: by meaning and keywords. Free." },
  { id: "haiku", label: RERANK_NAMES.haiku, why: "A small AI model reads the top results and puts the best first. Its order can vary a little between identical searches." },
  { id: "bedrock", label: `${RERANK_NAMES.bedrock} (recommended)`, why: "A model built for this one job scores each result against the question: the same order every time, at a fixed price per search." },
];

/** What the saved settings choose: off unless reranking is on, then the provider. */
export function storedChoice(rerank: SettingView | null, provider: SettingView | null): Choice {
  const on = rerank ? (rerank.dbValue === "1" || rerank.dbValue === "0" ? rerank.dbValue === "1" : stateText(rerank).tone === "on") : false;
  if (!on) return "off";
  const p = (provider?.dbValue ?? provider?.value ?? "").trim().toLowerCase();
  return p === "bedrock" ? "bedrock" : "haiku";
}

// Search result ranking (Best match first on Features, and Search): a second pass that puts the best of an app's search results first.
// One choice of three, each with its price. `version`: what the page around it
// holds; when that changes, the choice is read again.
export function SearchRankingCard({ version, onSaved }: { version?: string; onSaved?: () => void } = {}) {
  const report = useAsync<RerankReport>((signal) => cardsApi.rerank(signal), [version]);
  const [picked, setPicked] = useState<Choice | null>(null);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [tested, setTested] = useState<RerankTest | null>(null);
  const name = useId();

  return (
    <section className="panel" aria-labelledby="ranking-title">
      <div className="panel-head">
        <h2 className="panel-title" id="ranking-title">
          Search result ranking{" "}
          <InfoTip label="Search result ranking">
            When an app searches Memrain, a second look can put the most useful results first. Searches in the Library skip it.
            {version === undefined && <>It is the same switch as <a className="info-link" href={featureHref("rerank")}>{FEATURE_TEXT.rerank.name} on Features</a>.</>}
          </InfoTip>
        </h2>
      </div>
      <Section state={report}>
        {(d) => {
          const { rerank, provider } = d.settings;
          const saved = storedChoice(rerank, provider);
          const choice = picked ?? saved;
          const locked = !rerank || !provider || rerank.locked || provider.locked || d.database !== "ok";
          const save = async () => {
            if (!rerank || !provider) return;
            setBusy("save");
            setMessage(null);
            const changes = choice === "off"
              ? [{ s: rerank, value: "0" }]
              : [{ s: rerank, value: "1" }, { s: provider, value: choice }];
            const out = await saveSettings(changes);
            setBusy(null);
            if (out.ok) {
              setMessage({ ok: true, text: `Saved. ${out.applied === "live" ? "It applies to the next search." : "It applies after Memrain restarts."}` });
              setPicked(null);
              report.reload();
              onSaved?.();
            } else setMessage({ ok: false, text: out.text });
          };
          const test = async () => {
            if (choice === "off") return;
            setBusy("test");
            setTested(null);
            try {
              setTested(await cardsApi.testRerank(choice));
            } catch {
              setTested({ ok: false, model: "", region: "", problem: "The test could not run. Wait a few seconds and try again." });
            } finally {
              setBusy(null);
            }
          };
          const lock = [rerank, provider].map((s) => s && lockText(s)).find(Boolean);
          return (
            <>
              {lock && <p className="muted small">{lock}</p>}
              {d.running !== saved && <p className="muted small">Running now: {OPTIONS.find((o) => o.id === d.running)?.label}.</p>}
              <fieldset className="choice-list" disabled={locked || busy !== null}>
                <legend className="sr-only">How search results are ranked</legend>
                {OPTIONS.map((o) => (
                  <label key={o.id} className="choice-row">
                    <input type="radio" name={name} value={o.id} checked={choice === o.id}
                      onChange={() => { setPicked(o.id); setTested(null); setMessage(null); }} />
                    <span className="choice-label">{o.label}</span>
                    <span className="muted small">{o.id === "off" ? "Free" : rerankPrice(d.cost_per_1000[o.id])}</span>
                    <InfoTip label={o.label}>
                      {o.why}
                      {o.id !== "off" && ` Runs as ${d[o.id].model} in ${d[o.id].region}.`}
                    </InfoTip>
                  </label>
                ))}
              </fieldset>
              <div className="row mt-2">
                <button type="button" className="btn btn-primary btn-sm" disabled={locked || busy !== null || choice === saved} onClick={() => void save()}>
                  {busy === "save" ? "Saving…" : "Save"}
                </button>
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy !== null || choice === "off"} onClick={() => void test()}>
                  {busy === "test" ? "Testing…" : "Test"}
                </button>
                {!locked && (rerank?.risk !== "low" || provider?.risk !== "low") && choice !== saved && <span className="muted small">Asks for your passkey.</span>}
              </div>
              {tested && (
                <p className={tested.ok ? "setting-ok" : "setting-error"} role="status">
                  {tested.ok ? `Works: ${tested.model} in ${tested.region} answered in ${tested.ms} ms.` : tested.problem}
                </p>
              )}
              {message && <p className={message.ok ? "setting-ok" : "setting-error"} role={message.ok ? "status" : "alert"}>{message.text}</p>}
            </>
          );
        }}
      </Section>
    </section>
  );
}

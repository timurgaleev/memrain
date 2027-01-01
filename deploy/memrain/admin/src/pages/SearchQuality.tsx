import { useId, useState } from "react";
import { cardsApi, type RerankChoice, type RerankReport, type RerankTest } from "../api-cards.ts";
import { useAsync } from "../hooks.ts";
import type { FeatureState } from "../components/FeatureControls.tsx";
import { Section } from "../components/Tile.tsx";
import { InfoTip } from "../components/InfoTip.tsx";
import { saveSettings } from "../components/TurnOnSetting.tsx";
import { RERANK_NAMES, rerankPrice } from "../lib/features.ts";
import { LEVEL_NAMES, MODEL_KEY, levelChanges, nearestLevel, rankingModel, rankingOn, searchLevel, type SearchLevel } from "../lib/search-quality.ts";
import { lockText, plainLabel } from "../lib/settings.ts";

const LEVELS: ReadonlyArray<{ id: SearchLevel; why: string }> = [
  { id: "conservative", why: "Finds pages by words and meaning, in the order the search itself gives them." },
  { id: "balanced", why: "Puts the best match first and follows links between people, companies and projects. Long answers are cut at about 12,000 tokens." },
  { id: "tokenmax", why: "Sorts 50 results instead of 30, cuts nothing, and gives each part of a page saved from now on a short hidden description." },
];

const MODELS: ReadonlyArray<{ id: RerankChoice; label: string; why: string }> = [
  { id: "bedrock", label: `${RERANK_NAMES.bedrock} (recommended)`, why: "A model built for this one job scores each result against the question: the same order every time, at a fixed price per search." },
  { id: "haiku", label: RERANK_NAMES.haiku, why: "A small AI model reads the top results and puts the best first. Its order can vary a little between identical searches." },
];

// Search quality: one level that saves every setting it stands for together,
// and under it the model that sorts. A mix no level stands for shows as Custom
// and is left alone until a level is picked.
export function SearchQualityCard({ st }: { st: FeatureState }) {
  const report = useAsync<RerankReport>((signal) => cardsApi.rerank(signal), []);
  const [picked, setPicked] = useState<SearchLevel | null>(null);
  const [pickedModel, setPickedModel] = useState<RerankChoice | null>(null);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [tested, setTested] = useState<RerankTest | null>(null);
  const levelGroup = useId();
  const modelGroup = useId();

  const { settings } = st.ctx;
  const saved = searchLevel(settings);
  const level = picked ?? saved;
  const sorts = picked ? picked !== "conservative" : rankingOn(settings);
  const model = pickedModel ?? rankingModel(settings);
  const provider = settings.find((s) => s.key === MODEL_KEY);
  const changes = [
    ...(picked ? levelChanges(picked, settings) : []),
    ...(sorts && provider && (pickedModel ?? picked) && model !== (provider.dbValue ?? provider.value) ? [{ s: provider, value: model }] : []),
  ];
  const lock = changes.find((c) => c.s.locked)?.s;
  const near = nearestLevel(settings);
  const clear = () => { setMessage(null); setTested(null); };

  const save = async () => {
    setBusy("save");
    clear();
    const out = await saveSettings(changes);
    setBusy(null);
    if (!out.ok) {
      setMessage({ ok: false, text: out.text });
      return;
    }
    setMessage({ ok: true, text: `Saved. ${out.applied === "live" ? "It applies to the next search." : "It applies after Memrain restarts."}` });
    setPicked(null);
    setPickedModel(null);
    st.refresh();
  };
  const test = async () => {
    setBusy("test");
    clear();
    try {
      setTested(await cardsApi.testRerank(model));
    } catch {
      setTested({ ok: false, model: "", region: "", problem: "The test could not run. Wait a few seconds and try again." });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="panel" aria-labelledby="quality-title">
      <div className="panel-head">
        <h2 className="panel-title" id="quality-title">Level</h2>
        <InfoTip label="Level">When an app searches Memrain, this decides how the results are found and sorted. Searches in the Library are never sorted by a model.</InfoTip>
      </div>
      <Section state={report}>
        {(d) => {
          const off = d.database !== "ok" || busy !== null || st.busy !== null;
          const price: Record<SearchLevel, string> = {
            conservative: "Almost free",
            balanced: rerankPrice(d.cost_per_1000[model]),
            tokenmax: `${rerankPrice(d.cost_per_1000[model])}, and extra for each page saved`,
          };
          return (
            <>
              <fieldset className="choice-list" disabled={off}>
                <legend className="sr-only">Search quality</legend>
                {LEVELS.map((o) => (
                  <label key={o.id} className="choice-row">
                    <input type="radio" name={levelGroup} value={o.id} checked={level === o.id}
                      disabled={o.id !== "conservative" && o.id !== saved && st.limit === null}
                      onChange={() => { setPicked(o.id === saved ? null : o.id); clear(); }} />
                    <span className="choice-label">{LEVEL_NAMES[o.id]}{o.id === "balanced" && " (recommended)"}</span>
                    <span className="muted small">{price[o.id]}</span>
                    <InfoTip label={LEVEL_NAMES[o.id]}>{o.why}</InfoTip>
                  </label>
                ))}
                {saved === null && (
                  <label className="choice-row">
                    <input type="radio" name={levelGroup} value="custom" checked={level === null} onChange={() => { setPicked(null); clear(); }} />
                    <span className="choice-label">Custom</span>
                    <span className="muted small">As set before</span>
                    <InfoTip label="Custom">
                      {`Your settings are close to ${LEVEL_NAMES[near]}, but differ in: ${levelChanges(near, settings).map((c) => plainLabel(c.s.label)).join(", ")}. They stay as they are until you choose a level.`}
                    </InfoTip>
                  </label>
                )}
              </fieldset>
              {sorts && provider && (
                <fieldset className="choice-list mt-3" disabled={off || provider.locked}>
                  <legend className="small">Model that puts the best match first</legend>
                  {MODELS.map((o) => (
                    <label key={o.id} className="choice-row">
                      <input type="radio" name={modelGroup} value={o.id} checked={model === o.id}
                        onChange={() => { setPickedModel(o.id); clear(); }} />
                      <span className="choice-label">{o.label}</span>
                      <span className="muted small">{rerankPrice(d.cost_per_1000[o.id])}</span>
                      <InfoTip label={o.label}>{`${o.why} Runs as ${d[o.id].model} in ${d[o.id].region}.`}</InfoTip>
                    </label>
                  ))}
                </fieldset>
              )}
              {lock && <p className="muted small">{`${plainLabel(lock.label)}: ${lockText(lock) ?? "It cannot be changed here."}`}</p>}
              <div className="row mt-2">
                <button type="button" className="btn btn-primary btn-sm" disabled={off || lock !== undefined || changes.length === 0} onClick={() => void save()}>
                  {busy === "save" ? "Saving…" : "Save"}
                </button>
                {sorts && (
                  <button type="button" className="btn btn-secondary btn-sm" disabled={off} onClick={() => void test()}>
                    {busy === "test" ? "Testing…" : "Test"}
                  </button>
                )}
                {changes.some((c) => c.s.risk !== "low") && !lock && <span className="muted small">Asks for your passkey.</span>}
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

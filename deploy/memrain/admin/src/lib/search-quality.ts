// Search quality: one choice that stands for several stored settings. A level
// counts as chosen only while the server runs all of it; anything else stored
// is "Custom" and stays as it is until a person picks a level. What each level
// runs is core/search/mode.ts; tests/search_quality_level.test.ts holds the two
// together. No DOM, so the root test runner can load it.
import { nextValue } from "./features.ts";
import type { SettingView } from "./settings.ts";

export type SearchLevel = "conservative" | "balanced" | "tokenmax";

export const LEVEL_NAMES: Readonly<Record<SearchLevel, string>> = { conservative: "Basic", balanced: "Balanced", tokenmax: "Thorough" };

export const MODE_KEY = "MEMRAIN_SEARCH_MODE";
export const MODEL_KEY = "MEMRAIN_RERANK_PROVIDER";
const RANKING_KEY = "MEMRAIN_RERANK";
/** How many results Thorough sorts again; the other levels keep the server's own number. */
const DEEP = "50";
const SERVER_DEPTH = 30;

/** One part of a level: whether what is stored already gives it, and what to store when not (null: the server's own default). */
interface Part { key: string; fits: (stored: string | null, level: SearchLevel) => boolean; value: (level: SearchLevel) => string | null }

const sorts = (level: SearchLevel) => level !== "conservative";
const isHintsOn = (stored: string | null) => stored === "1" || stored === "true";
/** A switch that follows the level until somebody stores 1 or 0, as mode.ts resolveKnob reads it. */
const follows = (on: (level: SearchLevel) => boolean): Part["fits"] => (stored, level) =>
  stored === "1" ? on(level) : stored === "0" ? !on(level) : true;

const PARTS: readonly Part[] = [
  { key: MODE_KEY, fits: (stored, level) => levelOf(stored) === level, value: (level) => level },
  { key: RANKING_KEY, fits: follows(sorts), value: (level) => sorts(level) ? "1" : "0" },
  {
    key: "MEMRAIN_RERANK_WINDOW",
    fits: (stored, level) => !sorts(level) || (Number.parseInt(stored ?? "", 10) || SERVER_DEPTH) === (level === "tokenmax" ? Number(DEEP) : SERVER_DEPTH),
    value: (level) => level === "tokenmax" ? DEEP : null,
  },
  { key: "MEMRAIN_CONTEXTUAL_LLM", fits: (stored, level) => isHintsOn(stored) === (level === "tokenmax"), value: (level) => level === "tokenmax" ? "1" : "0" },
  ...["MEMRAIN_GRAPH_SIGNALS", "MEMRAIN_COSINE_RESCORE", "MEMRAIN_RELATIONAL_ARM"].map((key) => ({ key, fits: follows(sorts), value: () => null })),
  { key: "MEMRAIN_QUERY_EXPANSION", fits: follows(() => false), value: () => null },
];

/** Every setting a level decides. */
export const LEVEL_KEYS = PARTS.map((p) => p.key);

const rowOf = (settings: readonly SettingView[], key: string) => settings.find((s) => s.key === key);
/** What is stored for a key, or null while nothing is: a default here is the level's to give. */
const stored = (s: SettingView | undefined) => s ? nextValue({ ...s, default: null })?.trim().toLowerCase() ?? null : null;
const levelOf = (v: string | null): SearchLevel => v === "balanced" || v === "tokenmax" ? v : "conservative";

/** The level the stored settings are nearest to: the one chosen last, whatever else was switched beside it. */
export const nearestLevel = (settings: readonly SettingView[]): SearchLevel => levelOf(stored(rowOf(settings, MODE_KEY)));

/** What must be saved so that the server runs this level and nothing else; empty when it does. */
export function levelChanges(level: SearchLevel, settings: readonly SettingView[]): Array<{ s: SettingView; value: string | null }> {
  return PARTS.flatMap((p) => {
    const s = rowOf(settings, p.key);
    return s && !p.fits(stored(s), level) ? [{ s, value: p.value(level) }] : [];
  });
}

/** The level in use, or null for a mix no level stands for ("Custom"). */
export function searchLevel(settings: readonly SettingView[]): SearchLevel | null {
  const level = nearestLevel(settings);
  return levelChanges(level, settings).length === 0 ? level : null;
}

export const levelName = (settings: readonly SettingView[]): string => {
  const level = searchLevel(settings);
  return level ? LEVEL_NAMES[level] : "Custom";
};

/** Whether a model sorts the results of a search again. */
export function rankingOn(settings: readonly SettingView[]): boolean {
  const v = stored(rowOf(settings, RANKING_KEY));
  return v === "1" || (v !== "0" && sorts(nearestLevel(settings)));
}

/** Whether new pages get a hidden description for each part. */
export const hintsOn = (settings: readonly SettingView[]): boolean => isHintsOn(stored(rowOf(settings, "MEMRAIN_CONTEXTUAL_LLM")));

/** The model that sorts. Nothing chosen and nothing sorted yet: the recommended one, which a level then stores. */
export function rankingModel(settings: readonly SettingView[]): "haiku" | "bedrock" {
  const v = stored(rowOf(settings, MODEL_KEY));
  return v === "bedrock" || (v === null && !rankingOn(settings)) ? "bedrock" : "haiku";
}

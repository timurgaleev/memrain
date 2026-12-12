/**
 * `memrain search modes` — read-only view of the ACTIVE retrieval ranking
 * configuration: the resolved post-fusion ranking knobs (with their env
 * overrides + defaults) plus the intent taxonomy and the cheap-heuristic rules.
 *
 * Runs no search. It opens storage without migrating, only so the
 * runtime_config overlay applies stored settings the way it does for the
 * server, then resolves the same getters the live search path uses. Each
 * knob carries its origin (env, env_empty, db or default) from the settings
 * resolver, so an operator can confirm which knobs took effect on the
 * deployed brain and where each value came from. Output is JSON for piping
 * into jq.
 *
 * The server applies stored settings at boot, so the view is what a process
 * starting now runs: a row saved since the server's last restart shows here
 * before the server uses it (the admin Settings page flags those as pending).
 *
 * It also doubles as a CONFIG VALIDATOR: the knob resolvers fail LOUD on a
 * malformed `MEMRAIN_*` value, and `search modes` deliberately does NOT catch —
 * a bad value that would break the next real search surfaces here as a
 * non-zero exit, so an operator can validate the env before relying on it.
 */
import {
  getTitleBoost,
  DEFAULT_TITLE_BOOST,
} from "../core/search/title-match.ts";
import {
  resolveRecencyDecayMap,
  DEFAULT_RECENCY_FALLBACK,
} from "../core/search/recency.ts";
import { getNearDupThreshold } from "../core/search/dedup.ts";
import { rankingSignature } from "../core/search/query-cache.ts";
import { VALID_INTENTS } from "../core/search/intent.ts";
import {
  activeModeBundle,
  DEFAULT_SEARCH_MODE,
  resolveKnob,
  resolveSearchMode,
} from "../core/search/mode.ts";
import { isOverlayProjected, overlayProjectedKnobs } from "../core/runtime-config.ts";
import {
  currentRealEnv,
  resolveEffectiveSettings,
  type SettingOrigin,
} from "../core/settings-effective.ts";
import { Storage } from "../core/storage.ts";
import { loadConfig } from "../core/config.ts";
import { withStorage } from "./with-storage.ts";

export interface SearchModesView {
  ok: true;
  note: string;
  intents: string[];
  intent_heuristics: Record<string, string>;
  search_mode: { value: string; origin: SettingOrigin; env: string; default: string; requested?: string };
  knobs: Record<string, unknown>;
  ranking_signature: string;
}

/** Build the read-only modes view (pure — exported for tests). */
export function buildSearchModes(): SearchModesView {
  // Origins from the resolver the admin Settings page uses. `applied` keeps
  // only overlay values process.env still holds.
  const applied = new Map([...overlayProjectedKnobs()].filter(([k]) => isOverlayProjected(k)));
  const origins = new Map(
    resolveEffectiveSettings(currentRealEnv(), null, applied).map((s) => [s.key, s.origin]),
  );
  const origin = (key: string): SettingOrigin => origins.get(key) ?? "default";
  const rawMode = process.env["MEMRAIN_SEARCH_MODE"];
  const mode = resolveSearchMode(rawMode);
  const rawRerank = process.env["MEMRAIN_RERANK"];
  return {
    ok: true,
    note: "values a process starting now resolves; the server applies stored settings at restart, so a setting saved since its last restart is not live yet",
    intents: [...VALID_INTENTS],
    // The cheap pre-Bedrock heuristics from classifyIntent; anything matching
    // none of these is sent to Claude Haiku, falling back to `topic`.
    intent_heuristics: {
      exact: 'query wrapped in "double quotes"',
      howto: 'matches /\\bhow (do|to|can|should)\\b/i',
      factual: 'matches /\\b(when|what|who|where|which) (is|was|did)\\b/i',
      "(empty)": "topic",
      "(otherwise)": "Claude Haiku classify → one of the intents, else topic",
    },
    search_mode: {
      value: mode,
      origin: origin("MEMRAIN_SEARCH_MODE"),
      env: "MEMRAIN_SEARCH_MODE",
      default: DEFAULT_SEARCH_MODE,
      // A value that names no mode falls back to the default; show what was asked for.
      ...(rawMode !== undefined && rawMode.trim().toLowerCase() !== mode ? { requested: rawMode } : {}),
    },
    knobs: {
      title_boost: {
        value: getTitleBoost(),
        default: DEFAULT_TITLE_BOOST,
        env: "MEMRAIN_TITLE_BOOST",
        origin: origin("MEMRAIN_TITLE_BOOST"),
        note: "post-fusion multiplier when the query is a contiguous title phrase; < 1.0 disables",
      },
      recency_decay: {
        map: resolveRecencyDecayMap(),
        fallback: DEFAULT_RECENCY_FALLBACK,
        env: "MEMRAIN_RECENCY_DECAY",
        origin: origin("MEMRAIN_RECENCY_DECAY"),
        note: "per-prefix half-life/floor (longest-prefix-match); paths matching no prefix use the fallback",
      },
      neardup_jaccard: {
        value: getNearDupThreshold(),
        env: "MEMRAIN_NEARDUP_JACCARD",
        origin: origin("MEMRAIN_NEARDUP_JACCARD"),
        note: "word-set Jaccard above which a lower-ranked near-duplicate hit is dropped; > 1.0 disables",
      },
      rerank: {
        // Same chain as hybridSearch: explicit "1"/"0", else the mode bundle.
        enabled: resolveKnob(undefined, rawRerank, activeModeBundle().rerank),
        env: "MEMRAIN_RERANK",
        origin: origin("MEMRAIN_RERANK"),
        decided_by: rawRerank === "1" || rawRerank === "0" ? "MEMRAIN_RERANK" : "search_mode",
        default: false,
        note: "two-pass Haiku rerank; off in conservative, on in balanced and tokenmax unless MEMRAIN_RERANK is 1 or 0",
      },
      query_cache: {
        enabled: process.env["MEMRAIN_QUERY_CACHE"] !== "0",
        env: "MEMRAIN_QUERY_CACHE",
        origin: origin("MEMRAIN_QUERY_CACHE"),
        default: true,
        note: "exact-match cache, invalidated by the document-generation clock",
      },
    },
    // The composite key the query cache folds in — a change re-keys the cache.
    ranking_signature: rankingSignature(),
  };
}

/** The modes view after the runtime_config overlay has applied stored settings. */
export async function resolveSearchModes(storage: Storage): Promise<SearchModesView> {
  return withStorage(storage, async () => buildSearchModes(), { migrate: false });
}

export async function runSearchModes(opts: { configPath?: string } = {}): Promise<void> {
  const view = await resolveSearchModes(new Storage(loadConfig(opts.configPath)));
  console.log(JSON.stringify(view, null, 2));
}

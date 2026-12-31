/**
 * Moving behaviour settings out of the environment and into runtime_config,
 * without changing what the brain does.
 *
 * importEnv copies each non-empty behaviour value the environment sets into a
 * stored row, verbatim, through writeSettings (audited as via=import-env).
 * Secrets, infra, env-only, dead and unknown keys are never copied, and
 * neither is an empty value: an empty pin reads as the default today, which
 * is what the setting falls back to once the pin goes. A row that already
 * holds the same value is skipped, so a second run writes nothing; a row that
 * holds another value refuses the whole import unless `overwrite`.
 *
 * projectCutover is the preflight for dropping the pins: for each key losing
 * its pin, what it runs with now against what it would run with afterwards
 * (its stored row, else the value the import stores, else the default). Every
 * reader of these keys treats "" as unset, so an empty pin compares as the
 * default. A key that is not a behaviour setting is refused, never reported
 * as unchanged.
 */
import type { Engine } from "./engine/interface.ts";
import { canonicalKey, isEnvOnlyKey, isNeverStoredKey, isRuntimeConfigKey, legacyKey, redactConfigValue } from "./runtime-config.ts";
import { dbConfigDisabled, loadRuntimeRows } from "./settings-effective.ts";
import { sourceSettingProblem } from "./owner-only.ts";
import { settingDef } from "./settings-registry.ts";
import { valueProblem, writeSettings, type SettingChange } from "./settings-write.ts";

type Env = Readonly<Record<string, string | undefined>>;
type SkipReason = "secret" | "infra" | "dead" | "unknown" | "empty";

export interface ImportReport {
  /** Whether the import went through (or, for a dry run, would). */
  ok: boolean;
  applied: boolean;
  /** Written, or to be written by --apply; values redacted for credential-looking keys. */
  imported: { key: string; value: string }[];
  skippedEqual: string[];
  /** A stored row holds another value: refused without `overwrite`. */
  conflicts: string[];
  /** The value fails its setting's rule. */
  invalid: string[];
  /** By key: why it is in `invalid`, or what is wrong with a stored value the import leaves as it is. */
  problems: Record<string, string>;
  skipped: Record<SkipReason, string[]>;
}

interface Candidate {
  key: string;
  value: string;
}

/** The environment's knobs, by canonical key: the `MEMRAIN_` name wins over the legacy one, as in the overlay. */
function envKnobs(env: Env): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of Object.keys(env).sort()) {
    const v = env[name];
    if (v === undefined || !isRuntimeConfigKey(name)) continue;
    const canon = canonicalKey(name);
    out.set(canon, env[canon] ?? v);
  }
  return out;
}

function classify(env: Env): { candidates: Candidate[]; skipped: Record<SkipReason, string[]> } {
  const skipped: Record<SkipReason, string[]> = { secret: [], infra: [], dead: [], unknown: [], empty: [] };
  const candidates: Candidate[] = [];
  for (const [key, value] of envKnobs(env)) {
    const def = settingDef(key);
    if (!def) skipped.unknown.push(key);
    else if (def.class === "secret" || isNeverStoredKey(key)) skipped.secret.push(key);
    else if (def.class === "infra" || isEnvOnlyKey(key)) skipped.infra.push(key);
    else if (def.class === "dead") skipped.dead.push(key);
    else if (value === "") skipped.empty.push(key);
    else candidates.push({ key, value });
  }
  return { candidates, skipped };
}

/** Copy the environment's behaviour values into runtime_config; a dry run (`apply: false`) writes nothing. */
export async function importEnv(
  engine: Engine,
  env: Env,
  opts: { apply: boolean; overwrite?: boolean; who: string },
): Promise<ImportReport> {
  const { candidates, skipped } = classify(env);
  const stored = new Map((await loadRuntimeRows(engine)).map((r) => [r.key, r]));
  const report: ImportReport = { ok: true, applied: false, imported: [], skippedEqual: [], conflicts: [], invalid: [], problems: {}, skipped };
  const changes: SettingChange[] = [];
  for (const c of candidates) {
    const row = stored.get(c.key) ?? stored.get(legacyKey(c.key));
    // Checked first: the overlay skips an invalid row even when it holds the same text.
    // The write path's own checks, so a dry run never promises an import --apply refuses.
    const malformed = valueProblem(c.key, c.value);
    const problem = malformed ?? await sourceSettingProblem(engine, c.key, c.value);
    if (problem !== null) report.problems[c.key] = problem;
    // A source that stopped working since it was stored changes nothing here, so it does not stop the other settings.
    if (row && row.value === c.value && malformed === null) {
      report.skippedEqual.push(c.key);
      continue;
    }
    if (problem !== null) {
      report.invalid.push(c.key);
      continue;
    }
    if (row && !opts.overwrite) {
      report.conflicts.push(c.key);
      continue;
    }
    // Conditional on the row as read, so a writer that lands in between turns this into a conflict.
    changes.push({ key: c.key, value: c.value, expectedRevision: row?.revision ?? null });
    report.imported.push({ key: c.key, value: redactConfigValue(c.key, c.value) });
  }
  report.ok = report.conflicts.length === 0 && report.invalid.length === 0;
  if (!report.ok || !opts.apply || changes.length === 0) return report;

  const out = await writeSettings(engine, changes, { via: "import-env", who: opts.who }, { env });
  if (!out.ok) {
    report.ok = false;
    report.imported = [];
    for (const r of out.results) {
      if (r.ok) continue;
      (r.error === "conflict" ? report.conflicts : report.invalid).push(canonicalKey(r.key));
      if (r.error !== "conflict") report.problems[canonicalKey(r.key)] = r.message;
    }
    return report;
  }
  report.applied = true;
  return report;
}

export interface CutoverChange {
  key: string;
  /** The value the reader sees now; null for the default (an empty pin included). */
  now: string | null;
  nowFrom: "env" | "db" | "default";
  after: string | null;
  afterFrom: "db" | "import" | "default";
}

/**
 * The keys in `unpinned` whose value would change once the environment stops
 * setting them, given the stored rows and an import run first (with
 * `overwrite`, one that replaces unequal rows; with `importRuns: false`, none,
 * as when a conflict refused it). Empty means the cutover changes nothing the
 * brain does.
 */
export function projectCutover(
  env: Env,
  rows: readonly { key: string; value: string }[],
  unpinned: readonly string[],
  opts: { overwrite?: boolean; importRuns?: boolean } = {},
): CutoverChange[] {
  const knobs = envKnobs(env);
  const rowsApply = !dbConfigDisabled(env);
  const all = new Map(rows.map((r) => [r.key, r.value]));
  const keys = [...new Set(unpinned.map(canonicalKey))].sort();
  // Only behaviour settings move to the database; anything else would read as "no change".
  const foreign = keys.filter((k) => settingDef(k)?.class !== "behaviour");
  if (foreign.length) throw new Error(`not behaviour settings, so never imported: ${foreign.join(", ")}`);
  const changes: CutoverChange[] = [];
  for (const key of keys) {
    const def = settingDef(key)!;
    // The overlay applies the first row that passes its rule, the MEMRAIN_ row before the legacy one.
    const applied = rowsApply
      ? [all.get(key), all.get(legacyKey(key))].find((v) => v !== undefined && def.validate(v) === null) ?? null
      : null;
    const pinned = knobs.get(key);
    const now = pinned !== undefined
      ? { v: pinned === "" ? null : pinned, from: pinned === "" ? "default" as const : "env" as const }
      : { v: applied, from: applied === null ? "default" as const : "db" as const };
    const hasRow = all.has(key) || all.has(legacyKey(key));
    const imports = rowsApply && opts.importRuns !== false && (!hasRow || opts.overwrite === true) && pinned !== undefined && pinned !== "" &&
      def.validate(pinned) === null;
    const after = imports
      ? { v: pinned!, from: "import" as const }
      : applied !== null ? { v: applied, from: "db" as const } : { v: null, from: "default" as const };
    if (now.v === after.v) continue;
    const shown = (v: string | null) => (v === null ? null : redactConfigValue(key, v));
    changes.push({ key, now: shown(now.v), nowFrom: now.from, after: shown(after.v), afterFrom: after.from });
  }
  return changes;
}

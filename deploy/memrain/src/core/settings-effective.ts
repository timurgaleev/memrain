/**
 * The effective value of every setting and where it comes from, for the admin
 * Settings page. Precedence is the overlay's (core/runtime-config.ts): real
 * env, then a stored row (`MEMRAIN_` before `MEMEX_`), then the code default.
 *
 * An env value of "" still wins: a compose line `- MEMRAIN_X=${MEMRAIN_X:-}`
 * pins the knob empty and silently shadows its stored row. That case is
 * reported as `env_empty` with the shadowed row beside it, never hidden.
 *
 * A secret is reported only as set or unset, with the name it is fetched
 * under; its value, length or prefix never leaves this module.
 */
import { randomUUID } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import { EXTRACT_KIND_FOLLOWS, LOOPS_EXTRACT_KIND_KEYS, type ExtractKind } from "./loops/conversations.ts";
import {
  isEnvOnlyKey,
  isNeverStoredKey,
  isOverlayProjected,
  isRuntimeConfigKey,
  canonicalKey,
  legacyKey,
  overlayProjectedKnobs,
  redactConfigValue,
  type RuntimeConfigRow,
} from "./runtime-config.ts";
import { guardRank, settingDef, settingsRegistry, type SettingDef } from "./settings-registry.ts";

export type SettingOrigin = "env" | "env_empty" | "db" | "default";
export type SettingLockReason = "environment" | "env_only" | "secret";

export interface EffectiveSetting extends Omit<SettingDef, "validate" | "sensitive" | "mask"> {
  /** The value and stored value are shown with parts hidden (a feed URL's token): an editor starts empty. */
  masked?: boolean;
  /** What this process runs: null for a secret, and for a key left at its default (see `default`). */
  value: string | null;
  origin: SettingOrigin;
  /** Secrets only: a non-empty value is present. */
  set?: boolean;
  /** Secrets only: the name the host fetches it under by default (fetch-secrets.sh also reads overrides and legacy names). */
  source?: string;
  locked: boolean;
  lockReason?: SettingLockReason;
  /** The stored row, shown even when the environment shadows it; null for a secret. */
  dbValue: string | null;
  dbUpdatedAt: string | null;
  /** The stored row's revision, which a write names to stay conditional on it; null when there is no row. */
  dbRevision: number | null;
  /** A restart would apply a stored value other than the one this process runs. */
  pendingRestart: boolean;
  /** Guards only: the values the admin may set it to now (none above where it stands is looser). Empty: host only. */
  guardAllowed?: string[];
  /** Why the stored row fails its rule. The overlay skips such a row, so the setting stays at its default. */
  invalid?: string;
}

type Env = Readonly<Record<string, string | undefined>>;

/** A stored row with the revision its last write stamped (migration 216). */
export interface StoredSettingRow extends RuntimeConfigRow {
  revision?: number;
}

// Secret → the name fetch-secrets.sh reads it from (`<prefix>/memrain-<name>`).
const SECRET_SOURCES: Readonly<Record<string, string>> = {
  MEMRAIN_POSTGRES_URL: "postgres-url",
  MEMRAIN_PUBLIC_BEARER: "public-bearer",
  MEMRAIN_INTERNAL_TOKEN: "internal-token",
  MEMRAIN_CONNECTOR_KEK: "connector-kek",
  MEMRAIN_NOTIFY_WEBHOOK_SECRET: "notify-webhook",
};

function winningRows(rows: readonly StoredSettingRow[]): Map<string, StoredSettingRow> {
  const winners = new Map<string, StoredSettingRow>();
  for (const brand of ["MEMRAIN_", "MEMEX_"]) {
    for (const row of rows) {
      if (!row.key.startsWith(brand) || !isRuntimeConfigKey(row.key)) continue;
      const canon = canonicalKey(row.key);
      if (!winners.has(canon)) winners.set(canon, row);
    }
  }
  return winners;
}

/** The overlay's kill switch (runtime-config.ts): stored rows are never applied. */
export function dbConfigDisabled(env: Env): boolean {
  return env.MEMRAIN_NO_DB_CONFIG === "1" || env.MEMEX_NO_DB_CONFIG === "1";
}

// Value and origin describe the running process: env, else what the overlay
// applied at boot. The stored row is reported beside it, with pendingRestart
// when a restart would apply something else.
function resolveOne(def: SettingDef, env: Env, winners: Map<string, StoredSettingRow> | null, applied: ReadonlyMap<string, string>): EffectiveSetting {
  const { validate, sensitive: _sensitive, mask: hide, ...shown } = def;
  const envVal = env[def.key] ?? env[legacyKey(def.key)];
  const row = winners?.get(def.key) ?? null;
  const envOnly = isEnvOnlyKey(def.key);
  const secret = def.class === "secret";
  const running = applied.get(def.key);

  let origin: SettingOrigin = "default";
  let raw: string | null = null;
  if (envVal !== undefined) {
    origin = envVal === "" ? "env_empty" : "env";
    raw = envVal;
  } else if (running !== undefined) {
    origin = "db";
    raw = running;
  }
  const fromEnv = origin === "env" || origin === "env_empty";
  const invalid = row ? validate(row.value) : null;
  const lockReason: SettingLockReason | null = secret
    ? "secret"
    : envOnly
      ? "env_only"
      : fromEnv ? "environment" : null;
  // A guard's modes are a closed set, shown even when its name reads as sensitive (SECRET_SCAN_*).
  const mask = (v: string) => (v === "" || def.guardOrder?.includes(v) ? v : hide ? hide(v) : redactConfigValue(def.key, v));
  const prefix = env.SECRETS_PREFIX || "memex";

  return {
    ...shown,
    value: secret || raw === null ? null : mask(raw),
    origin,
    ...(secret ? { set: raw !== null && raw !== "" } : {}),
    ...(secret && SECRET_SOURCES[def.key] ? { source: `${prefix}/memrain-${SECRET_SOURCES[def.key]}` } : {}),
    locked: lockReason !== null || isNeverStoredKey(def.key),
    ...(lockReason ? { lockReason } : {}),
    dbValue: secret || !row ? null : mask(row.value),
    dbUpdatedAt: row?.updated_at ?? null,
    dbRevision: row ? row.revision ?? 0 : null,
    // A restart applies the winning row unless it fails its rule (the overlay skips those).
    // A live key is applied as it is saved here; one changed elsewhere (the CLI) still waits for a restart.
    pendingRestart: winners !== null && !dbConfigDisabled(env) && !fromEnv && !envOnly &&
      (running ?? null) !== (invalid === null ? row?.value ?? null : null),
    ...(hide && ((raw !== null && hide(raw) !== raw) || (row !== null && hide(row.value) !== row.value)) ? { masked: true } : {}),
    ...(def.risk === "guard" ? { guardAllowed: def.guardOrder?.slice(guardRank(def.key, row?.value ?? null) ?? 0) ?? [] } : {}),
    ...(invalid !== null ? { invalid } : {}),
  };
}

/**
 * Resolve every setting from the real environment, the stored rows (null when
 * they could not be read) and the values the overlay applied at boot.
 * `extraKeys` names cap family instances to list even when nothing sets them.
 */
export function resolveEffectiveSettings(
  realEnv: Env,
  rows: readonly StoredSettingRow[] | null,
  bootApplied: ReadonlyMap<string, string>,
  extraKeys: readonly string[] = [],
): EffectiveSetting[] {
  const winners = rows === null ? null : winningRows(rows);
  const defs = [...settingsRegistry()];
  // Cap family instances exist only where the environment, a row or the caller names one.
  const known = new Set(defs.map((d) => d.key));
  const named = new Set([...Object.keys(realEnv), ...(winners?.keys() ?? []), ...extraKeys]
    .filter(isRuntimeConfigKey).map(canonicalKey).filter((k) => !known.has(k)));
  for (const k of [...named].sort()) {
    const def = settingDef(k);
    if (def) defs.push(def);
  }
  const out = defs.map((d) => resolveOne(d, realEnv, winners, bootApplied));
  // A switch that follows another one until it is set (loops/conversations.ts): show what is read.
  for (const [kind, first] of Object.entries(EXTRACT_KIND_FOLLOWS) as Array<[ExtractKind, ExtractKind]>) {
    const [own, followed] = [kind, first].map((k) => out.find((s) => s.key === LOOPS_EXTRACT_KIND_KEYS[k]));
    if (followed && own?.origin === "default") own.value = followed.value;
  }
  return out;
}

/** Every stored knob row under either brand prefix, with its revision; throws when they cannot be read. */
export async function loadRuntimeRows(engine: Engine): Promise<StoredSettingRow[]> {
  const r = await engine.query<{ key: string; value: string; updated_at: string; revision: string }>(
    `SELECT key, value, updated_at::text AS updated_at, revision::text AS revision
       FROM runtime_config WHERE key LIKE 'MEMRAIN\\_%' ESCAPE '\\' OR key LIKE 'MEMEX\\_%' ESCAPE '\\' ORDER BY key`,
  );
  return r.rows.map((row) => ({ ...row, revision: Number(row.revision) }));
}

/** {@link resolveEffectiveSettings} over the stored rows; throws when they cannot be read. */
export async function effectiveSettings(
  engine: Engine,
  realEnv: Env,
  bootApplied: ReadonlyMap<string, string>,
): Promise<EffectiveSetting[]> {
  return resolveEffectiveSettings(realEnv, await loadRuntimeRows(engine), bootApplied);
}

/** The brand-prefixed knobs (and the secret prefix) as the environment set them, without the overlay's values. */
export function currentRealEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if ((isRuntimeConfigKey(k) || k === "SECRETS_PREFIX") && !isOverlayProjected(k)) out[k] = v;
  }
  return out;
}

export interface BootState {
  startedAt: string;
  bootId: string;
  realEnv: Readonly<Record<string, string | undefined>>;
  applied: ReadonlyMap<string, string>;
  supervised: boolean;
}

const MODULE_STARTED_AT = new Date().toISOString();
const MODULE_BOOT_ID = randomUUID();
let recorded: BootState | null = null;

function stateFrom(realEnv: Readonly<Record<string, string | undefined>>, applied: ReadonlyMap<string, string>, startedAt: string): BootState {
  const supervised = /^(?:1|true|on|yes)$/i.test((realEnv.MEMRAIN_SUPERVISED ?? "").trim());
  return { startedAt, bootId: MODULE_BOOT_ID, realEnv, applied, supervised };
}

/** Called by `serve` once the overlay has run: freezes what the environment set and what the overlay applied. */
export function recordBootState(): void {
  recorded = stateFrom(Object.freeze(currentRealEnv()), overlayProjectedKnobs(), new Date().toISOString());
}

/** This process's boot. Outside `serve` (CLI, tests) it is read live from the environment and the overlay. */
export function bootState(): BootState {
  return recorded ?? stateFrom(currentRealEnv(), overlayProjectedKnobs(), MODULE_STARTED_AT);
}

/**
 * What this process runs from stored rows now: the boot's values, with every
 * live key (settings-registry.ts LIVE_KEYS) as it was last projected since.
 */
export function runningStored(boot: BootState = bootState()): Map<string, string> {
  const out = new Map(boot.applied);
  const now = overlayProjectedKnobs();
  for (const def of settingsRegistry()) {
    if (def.apply !== "live") continue;
    const v = now.get(def.key);
    if (v === undefined) out.delete(def.key);
    else out.set(def.key, v);
  }
  return out;
}

export type StoredState = "ok" | "unavailable" | "disabled";

/**
 * The named settings as the Settings page shows them (value, origin, lock,
 * revision), for a card that edits a few of them in place. `database` says
 * whether stored rows could be read and are applied.
 */
export async function settingViews(engine: Engine, keys: readonly string[]): Promise<{ views: Map<string, EffectiveSetting>; database: StoredState }> {
  const boot = bootState();
  let rows: StoredSettingRow[] | null = null;
  try {
    rows = await loadRuntimeRows(engine);
  } catch {
    // Answered from the environment and boot state, as the Settings page does.
  }
  const want = new Set(keys);
  const views = new Map(resolveEffectiveSettings(boot.realEnv, rows, runningStored(boot)).filter((s) => want.has(s.key)).map((s) => [s.key, s]));
  return { views, database: rows === null ? "unavailable" : dbConfigDisabled(boot.realEnv) ? "disabled" : "ok" };
}

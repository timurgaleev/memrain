/**
 * The one write path for stored settings: the admin Settings page,
 * `memrain config set|unset` and `memrain search tune --apply` all come
 * through writeSettings, so every change is checked the same way and leaves
 * the same audit row (migration 216).
 *
 * A batch is all-or-nothing, in one transaction:
 *   1. it bumps runtime_config_revision first; that row lock queues every
 *      other writer behind this one, and the new number is stamped on each
 *      row the batch writes;
 *   2. each change is checked: the value against its setting's own rule, no
 *      key the environment sets (empty included), no env-only key, no secret
 *      (never from the admin; never-stored ones from nowhere), a guard only
 *      tightened when the admin writes, and the revision the writer saw
 *      still current (the CLI names none: last writer wins, audited);
 *   3. the rows are written conditionally on the revision read in 2, and one
 *      settings_audit row per change records who, how, and the old and new
 *      value with credential-looking values redacted.
 * Saving the digest's "Send it" as on from the admin also switches its
 * background task on, in the same transaction: one switch.
 *
 * The place pages about people are saved in must be a source only the owner
 * reads, asked in that transaction too.
 *
 * Any refusal rolls the whole batch back and reports each change's verdict.
 */
import type { Engine } from "./engine/interface.ts";
import { setDaemonEnabledForAll } from "./daemons/controls.ts";
import { validateConfigValue } from "./runtime-config-schema.ts";
import {
  canonicalKey,
  isEnvOnlyKey,
  isNeverStoredKey,
  isRuntimeConfigKey,
  isSensitiveConfigKey,
  legacyKey,
  projectLiveSetting,
  redactConfigValue,
} from "./runtime-config.ts";
import { sourceSettingProblem } from "./owner-only.ts";
import { forgetCallers } from "./request-log-retention.ts";
import { CALLERS_KEY } from "../http/request-caller.ts";
import { bootState, dbConfigDisabled } from "./settings-effective.ts";
import { guardFallback, guardMode, guardRank, settingDef, type SettingApply, type SettingDef } from "./settings-registry.ts";

/** `boot`: the defaults a new install writes on its first start (core/fresh-install.ts). */
export type SettingsVia = "admin" | "cli" | "import-env" | "boot";

export interface SettingsActor {
  via: SettingsVia;
  /** Who, as recorded: "admin" for the admin session, the operator's name for the CLI. Data only. */
  who: string;
}

export interface SettingChange {
  key: string;
  /** null unsets the setting under both spellings, back to its default. */
  value: string | null;
  /** The revision the writer saw: the winning row's, or null for no row. Omitted: no check (the CLI). */
  expectedRevision?: number | null;
  /** `config unset --pattern` only: remove exactly this stored row, not its other spelling. */
  exact?: boolean;
}

export type WriteError = "invalid" | "locked" | "guard_loosen_refused" | "conflict" | "secret" | "unknown";

export type WriteResult =
  | { key: string; ok: true; stored: string | null; removed: string[]; applied: SettingApply }
  | { key: string; ok: false; error: WriteError; message: string; current?: { value: string | null; revision: number | null } };

export interface WriteOutcome {
  ok: boolean;
  /** The revision this batch stamped; null when nothing was written. */
  revision: number | null;
  results: WriteResult[];
  /** Saved, but something that goes with it did not happen: a sentence for whoever saved. */
  warning?: string;
}

export interface WriteOptions {
  /** The real environment locks are judged against (default: what the environment set at boot). */
  env?: Readonly<Record<string, string | undefined>>;
  /** CLI `--force`: accept a key the registry does not know. */
  force?: boolean;
}

const MAX_VALUE_BYTES = 4096;
// A stored value becomes an environment variable: no control characters, no NUL.
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001F\u007F]/;
const HOST_HINT = "change it on the host (`memrain config set` inside the container, or the host .env)";

interface Planned {
  change: SettingChange;
  /** The key a row is stored under. */
  canon: string;
  /** Rows the change reads and, for an unset, removes. */
  names: string[];
  def: SettingDef | null;
  /** The value to store, normalized; null for an unset. */
  value: string | null;
}

/** Why `v` cannot be stored under `canon` (size, control characters, the setting's own rule), or null. */
export function valueProblem(canon: string, v: string): string | null {
  if (Buffer.byteLength(v, "utf8") > MAX_VALUE_BYTES) return `${canon} takes at most ${MAX_VALUE_BYTES} bytes`;
  if (CONTROL_RE.test(v)) return `${canon} cannot hold a line break or other control character`;
  const def = settingDef(canon);
  if (!def) return null;
  const typed = validateConfigValue(canon, v, true);
  return typed.ok ? def.validate(v) : typed.error;
}

type Refusal = Extract<WriteResult, { ok: false }>;

const refuse = (key: string, error: WriteError, message: string): Refusal => ({ key, ok: false, error, message });

function plan(c: SettingChange, actor: SettingsActor, opts: WriteOptions): Planned | Refusal {
  const key = c.key;
  const knob = isRuntimeConfigKey(key);
  const canon = knob ? canonicalKey(key) : key;
  const def = knob ? settingDef(canon) : null;
  const admin = actor.via === "admin";
  // The import copies the pinned value itself, so the pin is its source, not a lock.
  const importing = actor.via === "import-env";
  if (importing && def?.class !== "behaviour") return refuse(key, def?.class === "secret" ? "secret" : "unknown", `${key} is not a behaviour setting; only those are imported`);
  if (admin && (!def || def.class === "dead")) return refuse(key, "unknown", `${key} is not a setting Memrain reads`);
  if (admin && def?.class === "secret") {
    return refuse(key, "secret", `${canon} is a secret: it is never shown or changed here; rotate it on the host`);
  }
  if (admin && def?.class === "infra") {
    return refuse(key, "locked", `${canon} is a server setting, set in the host .env or compose only`);
  }
  const names = c.exact || !knob ? [key] : [canon, legacyKey(canon)];
  const env = opts.env ?? bootState().realEnv;
  const pinned = knob ? [canon, legacyKey(canon)].find((n) => env[n] !== undefined) : undefined;
  const pinnedRefusal = () => refuse(key, "locked",
    `the server environment sets ${pinned}${env[pinned!] === "" ? " (to an empty value)" : ""}, which overrides the database; remove it from the host .env or compose to manage ${canon} here`);
  // From the admin a reset is refused too: it would hide a change that applies once the pin goes.
  // The CLI may still clear a shadowed row on the host.
  if (c.value === null) return admin && pinned ? pinnedRefusal() : { change: c, canon, names, def, value: null };

  if (!knob && !opts.force) return refuse(key, "unknown", `key '${key}' is outside the knob alphabet`);
  if (!def && !opts.force) return refuse(key, "unknown", `unknown key '${key}'`);
  if (isNeverStoredKey(canon)) {
    return refuse(key, "secret", `${canon} is a secret kept out of this database; set it in the environment only`);
  }
  if (knob && isEnvOnlyKey(canon)) {
    return refuse(key, "locked", `${canon} is read from the server environment only; change it in the host .env or compose`);
  }
  if (pinned && !importing) return pinnedRefusal();
  const v = c.value;
  const problem = valueProblem(canon, v);
  if (problem) return refuse(key, "invalid", problem);
  const typed = validateConfigValue(canon, v, true);
  // Imported verbatim: a reader that wants exactly "1" must keep seeing the "true" it saw in env.
  const value = importing ? v : (def?.risk === "guard" && guardMode(canon, v)) || (typed.ok ? typed.value : v);
  return { change: c, canon, names, def, value };
}

interface Row {
  key: string;
  value: string;
  revision: number;
}

/** The row in effect for the change: its MEMRAIN_ spelling, else the MEMEX_ one (or the exact row named). */
function winnerOf(p: Planned, rows: Map<string, Row>): Row | null {
  return p.names.map((n) => rows.get(n)).find((r) => r !== undefined) ?? null;
}

function shown(p: Planned, v: string | null): string | null {
  if (v === null) return null;
  if (p.def?.class === "secret" || isNeverStoredKey(p.canon)) return "***";
  // A guard's modes are a closed set, never a credential, even when its name reads as one (SECRET_SCAN_*).
  if (p.def?.guardOrder && p.def.guardOrder.includes(v)) return v;
  if (p.def?.mask) return p.def.mask(v);
  // redactConfigValue keeps the rest of a connection URL; under a credential-looking key nothing is kept.
  return isSensitiveConfigKey(p.canon) ? "***" : redactConfigValue(p.canon, v);
}

function judge(p: Planned, rows: Map<string, Row>, actor: SettingsActor): WriteResult {
  const key = p.change.key;
  const winner = winnerOf(p, rows);
  const expected = p.change.expectedRevision;
  if (expected !== undefined && (winner?.revision ?? null) !== expected) {
    return {
      ...refuse(key, "conflict", `${p.canon} was changed since you loaded it`),
      current: { value: shown(p, winner?.value ?? null), revision: winner?.revision ?? null },
    };
  }
  if (actor.via === "admin" && p.def?.risk === "guard") {
    const now = guardRank(p.canon, winner?.value ?? null);
    const next = p.value === null ? guardRank(p.canon, guardFallback(p.canon)) : guardRank(p.canon, p.value);
    if (now === null || next === null || next < now) {
      return refuse(key, "guard_loosen_refused",
        `${p.def.label} is a security guard: the admin can only tighten it. Loosening it is done on the host: ${HOST_HINT}`);
    }
  }
  const removed = p.value === null ? p.names.filter((n) => rows.has(n)).sort() : [];
  return { key, ok: true, stored: p.value === null ? null : p.canon, removed, applied: p.def?.apply ?? "restart" };
}

class Rollback extends Error {}

// Projections run one at a time, each reading what is stored when its turn
// comes: a save whose commit was overtaken by a later one then applies the
// later value, never its own stale one.
let projecting: Promise<void> = Promise.resolve();

/**
 * Project the stored winner (the current spelling's row, else the legacy one's, else none) of each
 * live key into this process. Nothing while stored settings are turned off
 * (MEMRAIN_NO_DB_CONFIG), as at boot.
 */
function projectStoredWinners(engine: Engine, keys: readonly string[]): Promise<void> {
  const run = projecting.then(async () => {
    if (dbConfigDisabled(process.env)) return;
    try {
      const names = keys.flatMap((k) => [k, legacyKey(k)]);
      const r = await engine.query<{ key: string; value: string }>(`SELECT key, value FROM runtime_config WHERE key = ANY($1::text[])`, [names]);
      const rows = new Map(r.rows.map((row) => [row.key, row.value]));
      for (const k of keys) {
        const value = rows.get(k) ?? rows.get(legacyKey(k)) ?? null;
        // A row that fails its rule is skipped at boot too: the setting runs its default.
        projectLiveSetting(k, value !== null && valueProblem(k, value) === null ? value : null);
      }
    } catch {
      // The change is stored; the Settings page shows it waiting for a restart.
      console.error(`[memrain] saved settings not applied live (${keys.join(", ")}); they apply after a restart`);
    }
  });
  projecting = run;
  return run;
}

let afterCommit: (() => Promise<void>) | null = null;
/** Test seam: run between a batch's commit and its live projection, where another save can land. */
export function __setAfterCommitForTests(fn: (() => Promise<void>) | null): void {
  afterCommit = fn;
}

/**
 * Check and apply a batch of setting changes. Nothing is written unless every
 * change passes; `results` holds each change's verdict either way.
 */
export async function writeSettings(
  engine: Engine,
  changes: readonly SettingChange[],
  actor: SettingsActor,
  opts: WriteOptions = {},
): Promise<WriteOutcome> {
  const planned = changes.map((c) => plan(c, actor, opts));
  const results: WriteResult[] = planned.map((p) => ("ok" in p ? p : { key: p.change.key, ok: true, stored: null, removed: [], applied: "restart" }));
  if (planned.every((p) => "ok" in p)) return { ok: false, revision: null, results };
  // What an earlier turning off could not delete must not come back with turning it on: that fails first.
  if (planned.some((p) => !("ok" in p) && p.canon === CALLERS_KEY && p.value === "1")) await forgetCallers(engine);
  let revision: number | null = null;
  try {
    await engine.transaction(async (tx) => {
      const bumped = await tx.query<{ revision: string }>(
        `UPDATE runtime_config_revision SET revision = revision + 1 WHERE id = 1 RETURNING revision::text AS revision`,
      );
      if (!bumped.rows[0]) throw new Error("runtime_config_revision has no row; run the migrations");
      const rev = Number(bumped.rows[0].revision);
      const ok = planned.filter((p): p is Planned => !("ok" in p));
      const names = [...new Set(ok.flatMap((p) => p.names))];
      const read = await tx.query<{ key: string; value: string; revision: string }>(
        `SELECT key, value, revision::text AS revision FROM runtime_config WHERE key = ANY($1::text[])`,
        [names],
      );
      const rows = new Map(read.rows.map((r) => [r.key, { key: r.key, value: r.value, revision: Number(r.revision) }]));
      planned.forEach((p, i) => {
        if (!("ok" in p)) results[i] = judge(p, rows, actor);
      });
      for (const [i, p] of planned.entries()) {
        if ("ok" in p || p.value === null || !results[i]!.ok) continue;
        // Locked, so a source this batch names stays what it is until the commit.
        const problem = await sourceSettingProblem(tx, p.canon, p.value, true);
        if (problem) results[i] = refuse(p.change.key, "invalid", problem);
      }
      if (results.some((r) => !r.ok)) throw new Rollback();

      for (const [i, p] of planned.entries()) {
        if ("ok" in p) continue;
        const before = winnerOf(p, rows);
        const result = results[i] as Extract<WriteResult, { ok: true }>;
        if (p.value === null && result.removed.length === 0) continue;
        if (!(await applyOne(tx, p, rows, rev))) {
          results[i] = { ...refuse(p.change.key, "conflict", `${p.canon} was changed since you loaded it`) };
          throw new Rollback();
        }
        await tx.query(
          `INSERT INTO settings_audit (actor, via, action, key, old_redacted, new_redacted, apply, revision)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [actor.who.slice(0, 200), actor.via, p.value === null ? "unset" : "set", p.change.exact ? p.change.key : p.canon,
            shown(p, before?.value ?? null), shown(p, p.value), result.applied, rev],
        );
      }
      if (actor.via === "admin" && ok.some((p) => p.canon === "MEMRAIN_DIGEST" && p.value === "1")) {
        await setDaemonEnabledForAll(tx, { daemon: "digest", by: "admin", enabled: true });
      }
      revision = rev;
    });
  } catch (e) {
    if (!(e instanceof Rollback)) throw e;
    return { ok: false, revision: null, results };
  }
  await afterCommit?.();
  // Committed: a live key runs the stored winner in this process from now on.
  const live = planned.filter((p, i): p is Planned => !("ok" in p) && results[i]!.ok && (results[i] as { applied?: string }).applied === "live");
  if (live.length > 0) await projectStoredWinners(engine, live.map((p) => p.canon));
  // Turned off also takes away what was kept so far.
  if (live.some((p) => p.canon === CALLERS_KEY)) {
    try {
      await forgetCallers(engine);
    } catch {
      return { ok: true, revision, results, warning: "The setting is off and no new addresses are kept, but those kept so far could not be deleted yet. Memrain tries again in the next nightly cleanup." };
    }
  }
  return { ok: true, revision, results };
}

/** One conditional write; false when the row moved under it. */
async function applyOne(tx: Engine, p: Planned, rows: Map<string, Row>, rev: number): Promise<boolean> {
  if (p.value === null) {
    for (const name of p.names) {
      const row = rows.get(name);
      if (!row) continue;
      const r = await tx.query(`DELETE FROM runtime_config WHERE key = $1 AND revision = $2 RETURNING key`, [name, row.revision]);
      if (r.rows.length !== 1) return false;
    }
    return true;
  }
  const row = rows.get(p.canon);
  const r = row
    ? await tx.query(
      `UPDATE runtime_config SET value = $2, updated_at = NOW(), revision = $3 WHERE key = $1 AND revision = $4 RETURNING key`,
      [p.canon, p.value, rev, row.revision],
    )
    : await tx.query(
      `INSERT INTO runtime_config (key, value, updated_at, revision) VALUES ($1, $2, NOW(), $3)
       ON CONFLICT (key) DO NOTHING RETURNING key`,
      [p.canon, p.value, rev],
    );
  return r.rows.length === 1;
}

/** Whether a batch touching these keys needs a fresh passkey step-up: any key that is not low risk, or unknown. */
export function settingsStepUp(keys: readonly string[]): boolean {
  return keys.some((k) => settingDef(k)?.risk !== "low");
}

export interface SettingsAuditEntry {
  id: string;
  at: string;
  actor: string;
  via: string;
  action: string;
  key: string | null;
  old_value: string | null;
  new_value: string | null;
  apply: string | null;
}

/** Newest first, `limit` per page (at most 200), paged by an id cursor, optionally for one key under either spelling. */
export async function listSettingsAudit(
  engine: Engine,
  opts: { cursor?: string; key?: string; limit?: number },
): Promise<{ entries: SettingsAuditEntry[]; next_cursor: string | null }> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 200);
  const cursor = opts.cursor && /^\d{1,18}$/.test(opts.cursor) ? opts.cursor : null;
  const keys = opts.key ? (isRuntimeConfigKey(opts.key) ? [canonicalKey(opts.key), legacyKey(opts.key)] : [opts.key]) : null;
  const r = await engine.query<SettingsAuditEntry>(
    `SELECT id::text AS id, to_char(at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at, actor, via, action, key,
            old_redacted AS old_value, new_redacted AS new_value, apply
       FROM settings_audit
      WHERE ($1::bigint IS NULL OR id < $1::bigint) AND ($2::text[] IS NULL OR key = ANY($2::text[]))
      ORDER BY id DESC
      LIMIT $3`,
    [cursor, keys, limit + 1],
  );
  const entries = r.rows.slice(0, limit);
  return { entries, next_cursor: r.rows.length > limit ? entries.at(-1)!.id : null };
}

export const SETTINGS_AUDIT_KEEP_DAYS = 180;
export const SETTINGS_AUDIT_KEEP_ROWS = 200;

/** Delete audit rows older than 180 days that are not among the newest 200. Returns how many went. */
export async function purgeSettingsAudit(engine: Engine, now: Date = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - SETTINGS_AUDIT_KEEP_DAYS * 86_400_000).toISOString();
  const r = await engine.query(
    `DELETE FROM settings_audit
      WHERE at < $1::timestamptz
        AND id < (SELECT id FROM settings_audit ORDER BY id DESC OFFSET $2 LIMIT 1)
      RETURNING id`,
    [cutoff, SETTINGS_AUDIT_KEEP_ROWS - 1],
  );
  return r.rows.length;
}

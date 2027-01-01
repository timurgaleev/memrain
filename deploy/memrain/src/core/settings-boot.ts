/**
 * Restart Memrain from the admin, and boot safely after a bad setting.
 *
 * Restart. The admin asks (requestRestart): only where a supervisor brings
 * the process back (MEMRAIN_SUPERVISED=1, set by the compose files), at most
 * once per 2 minutes and 6 times per hour, counted from settings_audit so a
 * restart cannot reset the limit. The request is audited, then the process
 * signals itself (requestSelfRestart): serve's graceful shutdown drains
 * requests, stops the background work, closes the database and exits with
 * RESTART_EXIT_CODE, and Docker starts it again. No shell, no Docker socket.
 * The next boot records restart_completed with the measured time.
 *
 * Safe boot (migration 217). Before the stored settings are applied, serve
 * counts the boot (bootBookkeeping). The boot is good once the process is up,
 * every background loop has ticked once and /health has stayed ok for 60 s
 * (startGoodBootWatch → markGoodBoot), which saves the rows it booted with as
 * the known-good snapshot. Two failed boots at one settings revision (a crash
 * at boot or any time before the good mark; a clean SIGTERM stop is not one)
 * make the third apply the snapshot instead of the stored rows, keeping the
 * stored value where it is safer (safeRows); that holds until a setting changes.
 *
 * serve waits for its database before it counts a boot, so a down database is
 * no failed boot; this only guards against bad settings.
 * MEMRAIN_NO_DB_CONFIG=1 on the host skips stored settings and this
 * bookkeeping entirely: the manual way out.
 */
import { randomUUID } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import { canonicalKey, isRuntimeConfigKey, isSensitiveConfigKey, listRuntimeConfig } from "./runtime-config.ts";
import { NIGHT_SWITCHES } from "./night-at-update.ts";
import { GUARD_KEYS, guardRank, settingDef } from "./settings-registry.ts";
import { dbConfigDisabled } from "./settings-effective.ts";

/** How long /health must stay ok before a boot counts as good. */
export const GOOD_BOOT_STABLE_MS = 60_000;
/** Boots at one settings revision, this one included, after which the known-good snapshot applies. */
export const SAFE_BOOT_AFTER_ATTEMPTS = 3;
/** How long after its 202 the restart route signals the process, so the response leaves first. */
export const RESTART_EXIT_DELAY_MS = 500;
const RESTART_MIN_GAP_S = 120;
const RESTART_WINDOW_S = 3600;
const RESTART_MAX_PER_WINDOW = 6;

export interface StoredRow {
  key: string;
  value: string;
}

export interface BootRecord {
  /** This boot applies the known-good snapshot instead of the stored rows. */
  safeMode: boolean;
  /** Boots since the last good one at this revision, this one included (0 when skipped). */
  attempts: number;
  /** The rows the overlay applies; null: bookkeeping failed, let the overlay read them itself. */
  rows: StoredRow[] | null;
  /** The settings revision this boot read. */
  revision: number | null;
  /** MEMRAIN_NO_DB_CONFIG=1: no stored settings, no bookkeeping. */
  skipped?: boolean;
  /** This boot's id (last_boot_id), so a later write only lands while this boot is still the current one. */
  bootId?: string;
}

const sqlstate = (e: unknown) => {
  const raw = e && typeof e === "object" && "code" in e ? String(e.code) : "";
  return /^[0-9A-Z]{5}$/.test(raw) ? raw : "unknown";
};

async function storedRows(engine: Engine): Promise<StoredRow[]> {
  const rows = [...(await listRuntimeConfig(engine, "MEMRAIN_")), ...(await listRuntimeConfig(engine, "MEMEX_"))];
  return rows.map((r) => ({ key: r.key, value: r.value }));
}

function parseSnapshot(raw: string | null): StoredRow[] | null {
  if (raw === null) return null;
  const v: unknown = JSON.parse(raw);
  return Array.isArray(v)
    ? v.filter((r): r is StoredRow => !!r && typeof r.key === "string" && typeof r.value === "string")
    : null;
}

function winner(rows: readonly StoredRow[], canon: string): StoredRow | null {
  return rows.find((r) => r.key === canon) ?? rows.find((r) => isRuntimeConfigKey(r.key) && canonicalKey(r.key) === canon) ?? null;
}

const USD_RE = /_USD(?:_|$)/;
const GUARDS = new Set(GUARD_KEYS);

/** A dollar cap as its reader sees it: a non-negative amount, or no cap (Infinity). */
function usdCap(row: StoredRow | null): number {
  const n = row ? Number(row.value.trim()) : Number.NaN;
  return row && row.value.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : Infinity;
}

/** Whether safe boot keeps the stored row for `canon` instead of the snapshot's. */
function keepStored(canon: string, now: StoredRow | null, then: StoredRow | null): boolean {
  // A stored value the overlay would skip is no value at all: take the known-good one.
  if (now && settingDef(canon)?.validate(now.value)) return false;
  if (GUARDS.has(canon)) {
    const a = guardRank(canon, now?.value ?? null);
    const b = guardRank(canon, then?.value ?? null);
    return a === null || b === null || a >= b;
  }
  // A safe start runs no overnight step that was switched off.
  if (NIGHT_SWITCHES.has(canon)) return now !== null && ["0", "false"].includes(now.value);
  // A rotated or removed credential is never brought back, and a spend cap never rises.
  if (isSensitiveConfigKey(canon)) return true;
  if (USD_RE.test(canon)) return usdCap(now) <= usdCap(then);
  return false;
}

/**
 * The known-good snapshot, except where the stored row is safer: a security
 * guard at least as tight (or with no order to compare), a credential, and a
 * spend cap at least as low. Safe boot never loosens what was tightened after
 * the good boot.
 */
function safeRows(snapshot: readonly StoredRow[], stored: readonly StoredRow[]): StoredRow[] {
  const canonOf = (r: StoredRow) => (isRuntimeConfigKey(r.key) ? canonicalKey(r.key) : r.key);
  const keys = new Set([...snapshot, ...stored].map(canonOf));
  const keep = new Set([...keys].filter((k) => keepStored(k, winner(stored, k), winner(snapshot, k))));
  return [...snapshot.filter((r) => !keep.has(canonOf(r))), ...stored.filter((r) => keep.has(canonOf(r)))];
}

/**
 * Count this boot and decide what the overlay applies. Runs once per serve,
 * after the migrations and before the overlay. Fail-open: when the
 * bookkeeping cannot run, the boot goes on with the stored rows as before.
 */
export async function bootBookkeeping(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<BootRecord> {
  if (dbConfigDisabled(env)) return { safeMode: false, attempts: 0, rows: [], revision: null, skipped: true };
  try {
    return await engine.transaction(async (tx) => {
      const state = await tx.query<{ attempts: number; last_boot_revision: string | null; snapshot: string | null; hold: string | null }>(
        `SELECT attempts, last_boot_revision::text AS last_boot_revision, known_good_snapshot::text AS snapshot,
                safe_hold_revision::text AS hold
           FROM settings_boot WHERE id = 1 FOR UPDATE`,
      );
      // FOR SHARE: a settings write bumps this row first, so none commits between this read and the rows read below.
      const rev = await tx.query<{ revision: string }>(`SELECT revision::text AS revision FROM runtime_config_revision WHERE id = 1 FOR SHARE`);
      const row = state.rows[0];
      if (!row || !rev.rows[0]) throw new Error("settings_boot or runtime_config_revision has no row; run the migrations");
      const revision = Number(rev.rows[0].revision);
      // A changed revision is a different set of settings: it gets a fresh try.
      const attempts = row.last_boot_revision !== null && Number(row.last_boot_revision) === revision ? row.attempts + 1 : 1;
      const held = row.hold !== null && Number(row.hold) === revision;
      const safeMode = attempts >= SAFE_BOOT_AFTER_ATTEMPTS || held;
      // An id, not the timestamp: postgres-js sends a timestamptz parameter through a JS Date, which drops microseconds.
      const bootId = randomUUID();
      await tx.query(
        `UPDATE settings_boot SET attempts = $1, last_boot_at = NOW(), last_boot_id = $4, last_boot_revision = $2,
                safe_hold_revision = CASE WHEN $3 THEN $2 ELSE safe_hold_revision END
          WHERE id = 1`,
        [attempts, revision, safeMode, bootId],
      );
      if (safeMode && !held) {
        await tx.query(
          `INSERT INTO settings_audit (actor, via, action, revision, new_redacted) VALUES ('boot', 'boot', 'boot_safe_mode', $1, $2)`,
          [revision, `${attempts - 1} failed boots`],
        );
      }
      if (safeMode) {
        console.error(`[memrain] SAFE BOOT: ${attempts - 1} boots at settings revision ${revision} did not come up; applying the last known-good settings instead of the stored ones`);
      }
      const stored = await storedRows(tx);
      return {
        safeMode, attempts, revision, bootId,
        rows: safeMode ? safeRows(parseSnapshot(row.snapshot) ?? [], stored) : stored,
      };
    });
  } catch (e) {
    console.error(`[memrain] boot bookkeeping unavailable (SQLSTATE ${sqlstate(e)}); applying stored settings without safe boot`);
    return { safeMode: false, attempts: 0, rows: null, revision: null };
  }
}

/**
 * The boot reached the good mark: save what it booted with as known good
 * (credentials left out: safe boot always takes those from the stored rows)
 * and reset the count. Only while this boot is still the current one, so an
 * old process finishing late cannot reset a newer boot's count.
 */
export async function markGoodBoot(engine: Engine, boot: BootRecord): Promise<void> {
  if (boot.skipped || boot.rows === null || boot.revision === null || !boot.bootId) return;
  if (boot.safeMode) {
    // The snapshot did come up; the stored rows still have not. Keep the hold.
    await engine.query(`UPDATE settings_boot SET attempts = 0 WHERE id = 1 AND last_boot_id = $1`, [boot.bootId]);
    return;
  }
  const snapshot = boot.rows.filter((r) => !isSensitiveConfigKey(r.key));
  await engine.query(
    `UPDATE settings_boot SET attempts = 0, known_good_at = NOW(), known_good_revision = $1,
            known_good_snapshot = $2::text::jsonb, safe_hold_revision = NULL
      WHERE id = 1 AND last_boot_id = $3`,
    [boot.revision, JSON.stringify(snapshot), boot.bootId],
  );
}

/**
 * A clean stop (SIGTERM: a deploy, a restart) before the good mark is not a
 * failed boot: take this boot back out of the count. Only while it is still
 * the current boot.
 */
export async function forgiveCleanStop(engine: Engine, boot: BootRecord): Promise<void> {
  if (boot.skipped || boot.revision === null || !boot.bootId) return;
  await engine.query(
    `UPDATE settings_boot SET attempts = GREATEST(attempts - 1, 0) WHERE id = 1 AND last_boot_id = $1 AND attempts > 0`,
    [boot.bootId],
  );
}

export interface SafeBootState {
  /** The running process booted on the known-good snapshot. */
  safeMode: boolean;
  knownGoodAt: string | null;
  /** The settings revision the last good boot ran. */
  knownGoodRevision: number | null;
}

/** For the admin: whether the stored settings are held back, and since which good boot. */
export async function safeBootState(engine: Engine): Promise<SafeBootState> {
  const r = await engine.query<{ held: boolean; known_good_at: string | null; known_good_revision: string | null }>(
    `SELECT b.safe_hold_revision IS NOT NULL AND b.safe_hold_revision = b.last_boot_revision AS held,
            to_char(b.known_good_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS known_good_at,
            b.known_good_revision::text AS known_good_revision
       FROM settings_boot b WHERE id = 1`,
  );
  const rev = r.rows[0]?.known_good_revision ?? null;
  return { safeMode: r.rows[0]?.held === true, knownGoodAt: r.rows[0]?.known_good_at ?? null, knownGoodRevision: rev === null ? null : Number(rev) };
}

/**
 * Close every restart request this boot answers: a restart_requested from the
 * last hour with no restart_completed gets one, with the milliseconds from the
 * request to now (the downtime the operator saw). Returns their ids.
 */
export async function completePendingRestarts(engine: Engine): Promise<string[]> {
  const r = await engine.query<{ request_id: string }>(
    `INSERT INTO settings_audit (actor, via, action, request_id, new_redacted)
     SELECT 'boot', 'boot', 'restart_completed', q.request_id,
            (EXTRACT(EPOCH FROM (NOW() - q.at)) * 1000)::bigint::text
       FROM settings_audit q
      WHERE q.action = 'restart_requested' AND q.at > NOW() - INTERVAL '1 hour' AND q.request_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM settings_audit c WHERE c.action = 'restart_completed' AND c.request_id = q.request_id)
     RETURNING request_id`,
  );
  return r.rows.map((x) => x.request_id);
}

/**
 * Judges the good mark from periodic observations: true once every loop has
 * ticked and health has been ok without a break for GOOD_BOOT_STABLE_MS.
 */
export function goodBootTracker(stableMs: number = GOOD_BOOT_STABLE_MS): {
  observe: (nowMs: number, s: { healthy: boolean; ticked: boolean }) => boolean;
} {
  let okSince: number | null = null;
  return {
    observe(nowMs, s) {
      if (!s.healthy) {
        okSince = null;
        return false;
      }
      okSince ??= nowMs;
      return s.ticked && nowMs - okSince >= stableMs;
    },
  };
}

/**
 * Watch this boot until it is good, then mark it once. `probe` reports /health
 * and whether every background loop has ticked. Never throws; stop() ends it.
 */
export function startGoodBootWatch(
  engine: Engine,
  boot: BootRecord,
  probe: () => Promise<{ healthy: boolean; ticked: boolean }>,
  everyMs = 5_000,
): { stop: () => void; marked: () => boolean } {
  if (boot.skipped || boot.rows === null) return { stop: () => {}, marked: () => false };
  const tracker = goodBootTracker();
  let busy = false;
  let done = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (busy || done || stopped) return;
    busy = true;
    void probe()
      .then(async (s) => {
        if (!tracker.observe(Date.now(), s) || stopped) return;
        await markGoodBoot(engine, boot);
        done = true;
        clearInterval(timer);
        console.log(`[memrain] boot marked good (settings revision ${boot.revision}${boot.safeMode ? ", safe boot" : ""})`);
      })
      .catch((e: unknown) => console.error(`[memrain] good-boot mark failed (SQLSTATE ${sqlstate(e)}); will retry`))
      .finally(() => { busy = false; });
  }, everyMs);
  (timer as { unref?: () => void }).unref?.();
  return { stop: () => { stopped = true; clearInterval(timer); }, marked: () => done };
}

export type RestartRefusal = "not_supervised" | "rate_limited" | "in_flight";
export type RestartResult = { ok: true; requestId: string } | { ok: false; error: RestartRefusal; retryAfterS?: number };

/**
 * Accept or refuse one restart request and audit an accepted one, naming the
 * settings pending at that moment (names only). The settings_boot row lock
 * serializes concurrent requests, so two clicks cannot both pass the limit.
 */
export async function requestRestart(
  engine: Engine,
  opts: { supervised: boolean; pending?: readonly string[]; who?: string },
): Promise<RestartResult> {
  if (!opts.supervised) return { ok: false, error: "not_supervised" };
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT 1 FROM settings_boot WHERE id = 1 FOR UPDATE`);
    const recent = await tx.query<{ age_s: string; done: boolean }>(
      `SELECT EXTRACT(EPOCH FROM (NOW() - q.at))::float8::text AS age_s,
              EXISTS (SELECT 1 FROM settings_audit c WHERE c.action = 'restart_completed' AND c.request_id = q.request_id) AS done
         FROM settings_audit q
        WHERE q.action = 'restart_requested' AND q.at > NOW() - make_interval(secs => $1)
        ORDER BY q.at DESC`,
      [RESTART_WINDOW_S],
    );
    const ages = recent.rows.map((r) => ({ age: Number(r.age_s), done: r.done }));
    const newest = ages[0];
    if (newest && newest.age < RESTART_MIN_GAP_S) {
      const retryAfterS = Math.max(1, Math.ceil(RESTART_MIN_GAP_S - newest.age));
      return { ok: false, error: newest.done ? "rate_limited" : "in_flight", retryAfterS };
    }
    if (ages.length >= RESTART_MAX_PER_WINDOW) {
      const oldest = ages[RESTART_MAX_PER_WINDOW - 1]!.age;
      return { ok: false, error: "rate_limited", retryAfterS: Math.max(1, Math.ceil(RESTART_WINDOW_S - oldest)) };
    }
    const requestId = randomUUID();
    await tx.query(
      `INSERT INTO settings_audit (actor, via, action, request_id, new_redacted) VALUES ($1, 'admin', 'restart_requested', $2, $3)`,
      [(opts.who ?? "admin").slice(0, 200), requestId, (opts.pending ?? []).join(",").slice(0, 2000) || null],
    );
    return { ok: true, requestId };
  });
}

let restartRequested = false;

/** Whether this process is shutting down for a restart the admin asked for. */
export function selfRestartRequested(): boolean {
  return restartRequested;
}

/** Ask this process to restart: serve's SIGTERM handler shuts down gracefully and exits with RESTART_EXIT_CODE. */
export function requestSelfRestart(): void {
  restartRequested = true;
  process.kill(process.pid, "SIGTERM");
}

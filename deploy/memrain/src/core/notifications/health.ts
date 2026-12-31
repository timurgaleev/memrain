/**
 * Health checks that open owner notifications when something stops working.
 * Like the other kinds, none of them notifies on its own: each reads state the
 * brain already keeps and reports the problems open right now, and
 * syncNotifications reconciles them.
 *
 *   webhook_failing        the last MEMRAIN_ALERT_WEBHOOK_FAILING_COUNT (3) VoiceNotes ingest
 *                          jobs of a source all failed. Silence alone never counts: no recording
 *                          looks the same as an outage. Clears once the newest job succeeds.
 *   connector_stalled      an enabled, active account whose sync would run has had no clean run
 *                          (one that found nothing new counts) for over MEMRAIN_ALERT_CONNECTOR_STALL_HOURS
 *                          (6) hours, or MEMRAIN_ALERT_CONNECTOR_STALL_HOURS_MAIL (3) for a mailbox or
 *                          calendar, plus two 15-minute sync slots. Quiet hours do not count toward it.
 *                          A never-synced account ages from when it was created or last changed. An
 *                          account with a stream still in its first backfill (backfill.ts markers:
 *                          started, not done) is left alone while it is verifiably progressing: its
 *                          last run inside that window took items, or deferred the backfill under
 *                          backpressure, and did not report a stalled listing. Past the first
 *                          backfill only a clean run counts, except while a whole Google Drive,
 *                          OneDrive or SharePoint library is listed again: a run that its item cap
 *                          ended, with the listing moved in the last 36 hours, opens nothing
 *                          (relistingDrive).
 *   telegram_webhook_lost  the connected bot's webhook, as Telegram last reported it, is missing,
 *                          set elsewhere, or failing (a delivery error in the last 30 minutes with
 *                          updates waiting). Checked by the notifications daemon at most every 15
 *                          minutes (checkTelegramHook); this only reads the stored verdict.
 *   jobs_failing           more than MEMRAIN_ALERT_JOBS_FAILING_COUNT (10) jobs ended failed in the
 *                          last hour (by finished_at), not counting notification runs or VoiceNotes
 *                          ingest, which has its own kind. Stays open until the count drops to
 *                          MEMRAIN_ALERT_JOBS_FAILING_CLEAR (3) or below.
 *   disk_low               the filesystem holding MEMRAIN_ALERT_DISK_PATH (/) has under
 *                          MEMRAIN_ALERT_DISK_LOW_PERCENT (15) percent or MEMRAIN_ALERT_DISK_LOW_GB (2)
 *                          GB free. The container's root shares the host disk, so a full docker
 *                          build cache shows here. Stays open until more than
 *                          MEMRAIN_ALERT_DISK_CLEAR_PERCENT (20) percent and the GB floor are free.
 *   source_unread          a source holds live pages that no live credential reads
 *                          (core/unread-sources.ts), one per source. Clears once a credential is
 *                          opened to it or the owner marks it private. Its first run on a brain is
 *                          baseline of its own (store.ts KIND_BASELINE_KEYS), so an upgrade does not
 *                          page for sources that were already unread.
 *   client_secret_ending   the client secret of a saved OAuth app ends within 30 days, or has ended,
 *                          by the date the owner gave (connector_oauth_clients.secret_ends_on). Told
 *                          once more 7 days before. Clears when a later date or a new secret is saved.
 *   folder_stopped         a folder source that the folder_sync daemon reads: its scans found the folder
 *                          offline for 6 hours (`offline:<source>`; quiet hours do not count), or many of its
 *                          files gone at once, whose pages were kept (`held:<source>`). Clears with the first
 *                          scan that reads the folder, or that no longer holds deletions.
 *
 * Every one of these stays open at least MEMRAIN_ALERT_MIN_OPEN_MINUTES (30)
 * once opened, so a flapping check does not page twice in a few minutes;
 * client_secret_ending follows the owner's own entry and closes at once.
 * Each kind has its own switch (MEMRAIN_ALERT_<KIND>=0 turns it off).
 */
import { statfs as fsStatfs } from "node:fs/promises";
import type { Engine } from "../engine/interface.ts";
import type { FetchFn } from "../connectors/client.ts";
import { connectorsSwitchOn } from "../connectors/vault.ts";
import { readAccountRuns } from "../connectors/account-status.ts";
import { BACKFILL_DONE_KEY, BACKFILL_STARTED_KEY, backfillStreams } from "../connectors/backfill.ts";
import { GOOGLE_DRIVE_SERVICE, parseDriveCursor } from "../connectors/google/drive.ts";
import { ONEDRIVE_SERVICE, parseGraphDriveCursor, SHAREPOINT_SERVICE } from "../connectors/microsoft/drive.ts";
import { endingSecrets, SECRET_REMIND_DAYS } from "../connectors/oauth-clients.ts";
import { CONNECTOR_SYNC_DAEMON } from "../connectors/sync-daemon.ts";
import { envSwitches, readControls, resolveControl } from "../daemons/controls.ts";
import { inQuietHours, quietWindow } from "../jobs/quiet-hours.ts";
import { FOLDER_SYNC_DAEMON } from "../folder-daemon.ts";
import { listFolderSources } from "../folder-source.ts";
import { VOICENOTES_WEBHOOK_JOB_KIND } from "../jobs/kinds.ts";
import { loadBotToken, TelegramStateError } from "../telegram/store.ts";
import { webhookHealth } from "../telegram/webhook-health.ts";
import { HOOKS_PREFIX } from "../../http/hooks.ts";
import { NOTIFICATIONS_JOB_KIND } from "./daemon.ts";
import { HEALTH_KINDS, type HealthKind } from "./health-kinds.ts";
import { unreadSources } from "../unread-sources.ts";

export interface HealthProblem {
  kind: HealthKind;
  ref: string;
  source_id: string;
  /** ISO time from which a problem still open is told once more. */
  remind_at?: string;
}

export interface AlertConfig {
  switches: Record<HealthKind, boolean>;
  webhookFailingCount: number;
  stallHours: number;
  stallHoursMail: number;
  jobsFailingCount: number;
  jobsFailingClear: number;
  diskPath: string;
  diskLowPercent: number;
  diskLowBytes: number;
  diskClearPercent: number;
  minOpenMinutes: number;
}

/** What statfs says about a filesystem: block size, total and available-to-us blocks. */
export interface DiskStats {
  bsize: number;
  blocks: number;
  bavail: number;
}
export type StatfsFn = (path: string) => Promise<DiskStats>;
const systemStatfs: StatfsFn = async (path) => {
  const s = await fsStatfs(path);
  return { bsize: Number(s.bsize), blocks: Number(s.blocks), bavail: Number(s.bavail) };
};

const SWITCH_ENV: Record<HealthKind, string> = {
  webhook_failing: "MEMRAIN_ALERT_WEBHOOK_FAILING",
  connector_stalled: "MEMRAIN_ALERT_CONNECTOR_STALLED",
  telegram_webhook_lost: "MEMRAIN_ALERT_TELEGRAM_WEBHOOK",
  jobs_failing: "MEMRAIN_ALERT_JOBS_FAILING",
  disk_low: "MEMRAIN_ALERT_DISK_LOW",
  source_unread: "MEMRAIN_ALERT_SOURCE_UNREAD",
  client_secret_ending: "MEMRAIN_ALERT_CLIENT_SECRET_ENDING",
  folder_stopped: "MEMRAIN_ALERT_FOLDER_STOPPED",
};
const GB = 1024 ** 3;

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
/** Two sync slots: a run can start late in its slot and take most of the next. */
const STALL_GRACE_MS = 30 * MINUTE_MS;
const STEP_MS = 15 * MINUTE_MS;
const FOLDER_OFFLINE_MS = 6 * HOUR_MS;
const VOICENOTES_WINDOW_MS = 7 * 24 * HOUR_MS;
/** Telegram's own delivery error this recent, with updates waiting, means the hook is failing. */
const HOOK_ERROR_WINDOW_MS = 30 * MINUTE_MS;
export const HOOK_CHECK_EVERY_MS = 15 * MINUTE_MS;
/** Source kinds whose connector is expected to be fresher. */
const MAIL_KINDS = new Set(["mailbox", "calendar"]);

const off = (v: string | undefined) => ["0", "false", "off", "no"].includes((v ?? "").trim().toLowerCase());

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = (env[name] ?? "").trim();
  if (!/^\d{1,6}$/.test(raw)) return fallback;
  const n = Number(raw);
  return n > 0 ? n : fallback;
}

export function alertConfig(env: NodeJS.ProcessEnv = process.env): AlertConfig {
  const switches = Object.fromEntries(HEALTH_KINDS.map(k => [k, !off(env[SWITCH_ENV[k]])])) as Record<HealthKind, boolean>;
  const jobsFailingCount = positiveInt(env, "MEMRAIN_ALERT_JOBS_FAILING_COUNT", 10);
  const clear = (env.MEMRAIN_ALERT_JOBS_FAILING_CLEAR ?? "").trim();
  return {
    switches,
    webhookFailingCount: positiveInt(env, "MEMRAIN_ALERT_WEBHOOK_FAILING_COUNT", 3),
    stallHours: positiveInt(env, "MEMRAIN_ALERT_CONNECTOR_STALL_HOURS", 6),
    stallHoursMail: positiveInt(env, "MEMRAIN_ALERT_CONNECTOR_STALL_HOURS_MAIL", 3),
    jobsFailingCount,
    // Zero is a valid clear level; it can never reach the open level.
    jobsFailingClear: Math.min(/^\d{1,6}$/.test(clear) ? Number(clear) : 3, jobsFailingCount - 1),
    diskPath: /^\/[\w./-]{0,200}$/.test((env.MEMRAIN_ALERT_DISK_PATH ?? "").trim()) ? env.MEMRAIN_ALERT_DISK_PATH!.trim() : "/",
    diskLowPercent: Math.min(positiveInt(env, "MEMRAIN_ALERT_DISK_LOW_PERCENT", 15), 99),
    diskLowBytes: positiveInt(env, "MEMRAIN_ALERT_DISK_LOW_GB", 2) * GB,
    // The clear level sits above the open level, or the alert would flap.
    diskClearPercent: Math.max(
      Math.min(positiveInt(env, "MEMRAIN_ALERT_DISK_CLEAR_PERCENT", 20), 99),
      Math.min(positiveInt(env, "MEMRAIN_ALERT_DISK_LOW_PERCENT", 15), 99) + 1,
    ),
    minOpenMinutes: /^\d{1,6}$/.test((env.MEMRAIN_ALERT_MIN_OPEN_MINUTES ?? "").trim())
      ? Number(env.MEMRAIN_ALERT_MIN_OPEN_MINUTES!.trim())
      : 30,
  };
}

/** The health kinds switched off; their notifications close without a recovery message. */
export function healthKindsOff(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const c = alertConfig(env);
  return new Set(HEALTH_KINDS.filter(k => !c.switches[k]));
}

interface OpenHealth {
  kind: HealthKind;
  ref: string;
  source_id: string;
  since: string;
}

const key = (kind: string, ref: string) => `${kind}\u0000${ref}`;

/** Milliseconds between `from` and `to` that fell outside quiet hours, counted in 15-minute steps up to `cap`. */
export function activeMsBetween(from: number, to: number, cap: number, env: NodeJS.ProcessEnv = process.env): number {
  const quiet = quietWindow(env);
  let active = 0;
  for (let t = from; t < to && active <= cap; t += STEP_MS) {
    if (!inQuietHours(new Date(t), quiet)) active += Math.min(STEP_MS, to - t);
  }
  return active;
}

async function webhookFailing(engine: Engine, c: AlertConfig, now: Date, open: Set<string>): Promise<HealthProblem[]> {
  // scope: operator-only health checks read every source's VoiceNotes ingest outcomes; no payload text is read
  const r = await engine.query<{ source_id: string; n: number | string; failed: number | string; newest: string }>(
    `SELECT j.src AS source_id, count(*)::int AS n, count(*) FILTER (WHERE j.status = 'failed')::int AS failed,
            (array_agg(j.status ORDER BY j.finished_at DESC, j.id DESC))[1] AS newest
       FROM (SELECT payload->>'source_id' AS src, status, finished_at, id,
                    row_number() OVER (PARTITION BY payload->>'source_id' ORDER BY finished_at DESC, id DESC) AS rn
               FROM jobs
              WHERE kind = $1 AND status IN ('succeeded', 'failed') AND finished_at > $2) j
       JOIN webhook_tokens t ON t.integration = 'voicenotes' AND t.source_id = j.src AND t.revoked_at IS NULL
      WHERE j.rn <= $3
      GROUP BY j.src`,
    [VOICENOTES_WEBHOOK_JOB_KIND, new Date(now.getTime() - VOICENOTES_WINDOW_MS).toISOString(), c.webhookFailingCount],
  );
  const out: HealthProblem[] = [];
  for (const row of r.rows) {
    const ref = `voicenotes:${row.source_id}`;
    const allFailed = Number(row.n) >= c.webhookFailingCount && Number(row.failed) === Number(row.n);
    // Open after K failures in a row; once open, only a success closes it.
    if (allFailed || (open.has(key("webhook_failing", ref)) && row.newest === "failed")) {
      out.push({ kind: "webhook_failing", ref, source_id: row.source_id });
    }
  }
  // An open incident whose jobs all aged out of the window has had no success since: it stays open until a newer
  // job succeeds or the integration is revoked, never closed by the passing of time alone.
  const seen = new Set(r.rows.map(row => row.source_id));
  const live = await engine.query<{ source_id: string }>(
    // scope: operator-only health checks read every source's VoiceNotes integration, ids only
    `SELECT source_id FROM webhook_tokens WHERE integration = 'voicenotes' AND revoked_at IS NULL`,
  );
  for (const { source_id } of live.rows) {
    const ref = `voicenotes:${source_id}`;
    if (seen.has(source_id) || !open.has(key("webhook_failing", ref))) continue;
    // scope: operator-only the newest VoiceNotes outcome of the one source with an open incident
    const newest = await engine.query<{ status: string }>(
      `SELECT status FROM jobs
        WHERE kind = $1 AND status IN ('succeeded', 'failed') AND finished_at IS NOT NULL AND payload->>'source_id' = $2
        ORDER BY finished_at DESC, id DESC LIMIT 1`,
      [VOICENOTES_WEBHOOK_JOB_KIND, source_id],
    );
    if (newest.rows[0]?.status !== "succeeded") out.push({ kind: "webhook_failing", ref, source_id });
  }
  return out;
}

export interface StalledAccount {
  id: string;
  source_id: string;
  provider: string;
  services: string[];
  source_kind: string;
  last_success_at: string | null;
  /** When the clock started: the last clean run, or the account's creation or last change if later. */
  since: string;
  config: Record<string, unknown> | null;
}

/** A stream the account started backfilling and has not finished. */
export function inFirstBackfill(config: Readonly<Record<string, unknown>> | null): boolean {
  const started = backfillStreams(config ?? undefined, BACKFILL_STARTED_KEY);
  const done = backfillStreams(config ?? undefined, BACKFILL_DONE_KEY);
  return Object.keys(started).some(stream => !(stream in done));
}

/** Accounts a scheduled sync would run, with what the stall check needs. Labels only, never an address. */
export async function syncingAccounts(engine: Engine): Promise<StalledAccount[]> {
  // scope: operator-only health checks read every source's connector accounts
  const r = await engine.query<StalledAccount>(
    `SELECT a.id::text AS id, a.source_id, a.provider, a.services, s.kind AS source_kind,
            a.last_success_at::text AS last_success_at,
            GREATEST(a.last_success_at, a.updated_at, a.created_at)::text AS since, a.config
       FROM connector_accounts a JOIN sources s ON s.id = a.source_id
      WHERE a.enabled AND a.status = 'active'
      ORDER BY a.created_at, a.id`,
  );
  return r.rows;
}

export function stallHoursFor(c: AlertConfig, sourceKind: string): number {
  return MAIL_KINDS.has(sourceKind) ? c.stallHoursMail : c.stallHours;
}

/** When any stream of the account last moved its cursor (ms); 0 when none has one. */
async function cursorMovedAt(engine: Engine, accountId: string): Promise<number> {
  const r = await engine.query<{ at: string | Date | null }>(
    // scope: operator-only one account's cursors, by its id
    `SELECT MAX(updated_at) AS at FROM connector_cursors WHERE account_id = $1`,
    [accountId],
  );
  const at = r.rows[0]?.at;
  return at == null ? 0 : new Date(at).getTime();
}

/** Per provider, the services that read only files, and whether a cursor of theirs is listing a whole drive. */
const DRIVES: Record<string, { services: readonly string[]; full: (cursor: string | null) => boolean }> = {
  google: { services: [GOOGLE_DRIVE_SERVICE], full: (c) => parseDriveCursor(c)?.mode === "full" },
  microsoft: { services: [ONEDRIVE_SERVICE, SHAREPOINT_SERVICE], full: (c) => parseGraphDriveCursor(c)?.full === true },
};

/**
 * An account that syncs only files, now listing a whole drive again (excluded folders, more file types) with
 * that listing moved in the last 36 hours. At the daily item cap that takes days without one clean run.
 */
async function relistingDrive(engine: Engine, a: StalledAccount, now: Date): Promise<boolean> {
  const drives = DRIVES[a.provider];
  if (drives === undefined || a.services.length === 0 || !a.services.every((s) => drives.services.includes(s))) return false;
  const r = await engine.query<{ cursor: string | null; at: string | Date }>(
    // scope: operator-only one account's cursors, by its id
    `SELECT cursor, updated_at AS at FROM connector_cursors WHERE account_id = $1`,
    [a.id],
  );
  return r.rows.some((row) => drives.full(row.cursor) && now.getTime() - new Date(row.at).getTime() <= 36 * HOUR_MS);
}

async function connectorStalled(engine: Engine, c: AlertConfig, now: Date, env: NodeJS.ProcessEnv): Promise<HealthProblem[]> {
  // Nothing syncs with connectors or the scheduler off: a stall there is the owner's setting, not an outage.
  const daemons = envSwitches(env);
  if (!connectorsSwitchOn(env) || !daemons.on || daemons.disabled.has(CONNECTOR_SYNC_DAEMON.name)) return [];
  const accounts = await syncingAccounts(engine);
  if (accounts.length === 0) return [];
  const controls = await readControls(engine);
  const stalled: Array<{ a: StalledAccount; limit: number; backfill: boolean }> = [];
  for (const a of accounts) {
    const control = resolveControl(controls, CONNECTOR_SYNC_DAEMON.name, a.source_id);
    // A paused sync is its own notification (daemon_auto_paused) or the owner's choice.
    if (control.pausedBy !== null || (control.enabled ?? CONNECTOR_SYNC_DAEMON.defaultEnabled) !== true) continue;
    const limit = stallHoursFor(c, a.source_kind) * HOUR_MS + STALL_GRACE_MS;
    const since = Date.parse(a.since);
    if (!Number.isFinite(since) || activeMsBetween(since, now.getTime(), limit, env) <= limit) continue;
    stalled.push({ a, limit, backfill: inFirstBackfill(typeof a.config === "string" ? JSON.parse(a.config) as Record<string, unknown> : a.config) });
  }
  const runs = await readAccountRuns(engine, stalled.map((s) => s.a.id));
  const out: HealthProblem[] = [];
  for (const { a, limit, backfill } of stalled) {
    const run = runs.get(a.id) ?? null;
    const runAt = run === null ? Number.NaN : Date.parse(run.at);
    // A listing that starts over at the same place takes the same items again: no progress.
    const progressing = run !== null && run.stop_reason !== "listing_stalled" && Number.isFinite(runAt) && now.getTime() - runAt <= limit
      && (backfill
        ? run.items > 0 || run.stop_reason === "backfill_deferred"
          // The day's cap is spent, by design; a listing that moved no cursor since the day before is stuck all the same.
          || (run.stop_reason === "item_cap_reached" && now.getTime() - await cursorMovedAt(engine, a.id) <= 36 * HOUR_MS)
        // With the day's cap already spent a run never asks Google: the last run that did decides.
        : run.stop_reason === "item_cap_reached" && (run.items > 0 || run.capped_after === "item_cap_reached" || run.capped_after === null)
          && await relistingDrive(engine, a, now));
    if (progressing) continue;
    out.push({ kind: "connector_stalled", ref: a.id, source_id: a.source_id });
  }
  return out;
}

async function telegramWebhookLost(engine: Engine): Promise<HealthProblem[]> {
  const r = await engine.query<{ bot_id: string }>(
    `SELECT bot_id::text AS bot_id FROM telegram_bot
      WHERE id = 1 AND connected_at IS NOT NULL AND hook_state IN ('missing', 'elsewhere', 'failing')`,
  );
  return r.rows.map(row => ({ kind: "telegram_webhook_lost" as const, ref: row.bot_id, source_id: "default" }));
}

/** Jobs that ended failed since `since`, not counting notification runs or VoiceNotes ingest. */
export async function failedJobCount(engine: Engine, since: Date): Promise<number> {
  // scope: operator-only health checks count every source's failed jobs; no payload is read
  const r = await engine.query<{ n: number | string }>(
    `SELECT count(*)::int AS n FROM jobs
      WHERE status = 'failed' AND finished_at > $1 AND kind <> ALL($2::text[])`,
    [since.toISOString(), [NOTIFICATIONS_JOB_KIND, VOICENOTES_WEBHOOK_JOB_KIND]],
  );
  return Number(r.rows[0]?.n ?? 0);
}

async function jobsFailing(engine: Engine, c: AlertConfig, now: Date, open: Set<string>): Promise<HealthProblem[]> {
  const n = await failedJobCount(engine, new Date(now.getTime() - HOUR_MS));
  const isOpen = open.has(key("jobs_failing", "jobs"));
  return n > c.jobsFailingCount || (isOpen && n > c.jobsFailingClear)
    ? [{ kind: "jobs_failing", ref: "jobs", source_id: "default" }]
    : [];
}

export interface DiskFree {
  free_bytes: number;
  free_percent: number;
}

/** Free space of the filesystem holding `path`, as an unprivileged writer sees it. */
export async function diskFree(path: string, statfs: StatfsFn = systemStatfs): Promise<DiskFree | null> {
  try {
    const s = await statfs(path);
    if (!(s.blocks > 0) || !(s.bsize > 0) || !(s.bavail >= 0)) return null;
    return { free_bytes: s.bavail * s.bsize, free_percent: (s.bavail / s.blocks) * 100 };
  } catch {
    // A path that cannot be read says nothing about the disk; doctor covers a missing data dir.
    return null;
  }
}

async function diskLow(c: AlertConfig, open: Set<string>, statfs: StatfsFn): Promise<HealthProblem[]> {
  const free = await diskFree(c.diskPath, statfs);
  if (free === null) return [];
  const low = free.free_percent < c.diskLowPercent || free.free_bytes < c.diskLowBytes;
  const stillLow = free.free_percent <= c.diskClearPercent || free.free_bytes < c.diskLowBytes;
  return low || (open.has(key("disk_low", c.diskPath)) && stillLow)
    ? [{ kind: "disk_low", ref: c.diskPath, source_id: "default" }]
    : [];
}

async function sourceUnread(engine: Engine): Promise<HealthProblem[]> {
  // An unknown answer (a schema the readership cannot be read from) raises nothing.
  return ((await unreadSources(engine)) ?? []).map(s => ({ kind: "source_unread" as const, ref: s.id, source_id: s.id }));
}

async function clientSecretEnding(engine: Engine, now: Date): Promise<HealthProblem[]> {
  return (await endingSecrets(engine, now)).map(s => ({
    kind: "client_secret_ending" as const, ref: s.provider, source_id: "default",
    remind_at: new Date(Date.parse(s.ends_on) - SECRET_REMIND_DAYS * 24 * HOUR_MS).toISOString(),
  }));
}

async function folderStopped(engine: Engine, open: Set<string>, env: NodeJS.ProcessEnv): Promise<HealthProblem[]> {
  const folders = await listFolderSources(engine);
  if (folders.length === 0) return [];
  const daemons = envSwitches(env);
  const controls = await readControls(engine);
  const out: HealthProblem[] = [];
  for (const f of folders) {
    const control = resolveControl(controls, FOLDER_SYNC_DAEMON.name, f.source_id);
    // A folder nobody reads on a schedule opens nothing; what is open stays until a scan says otherwise.
    const read = daemons.on && !daemons.disabled.has(FOLDER_SYNC_DAEMON.name) && control.pausedBy === null
      && (control.enabled ?? FOLDER_SYNC_DAEMON.defaultEnabled) === true;
    const offline = f.status === "offline";
    // Up to the last scan: after it nobody knows whether the folder is back.
    const long = offline && activeMsBetween(Date.parse(String(f.last_result?.["offline_since"])), new Date(f.last_scan_at ?? "").getTime(), FOLDER_OFFLINE_MS, env) >= FOLDER_OFFLINE_MS;
    const held = Number(f.last_result?.["deletions_held"] ?? 0) > 0;
    for (const [what, opens, stays] of [["offline", long, offline], ["held", held, held || offline]] as const) {
      const ref = `${what}:${f.source_id}`;
      if (open.has(key("folder_stopped", ref)) ? stays : read && opens) out.push({ kind: "folder_stopped", ref, source_id: f.source_id });
    }
  }
  return out;
}

export interface HealthOptions {
  now?: Date;
  env?: NodeJS.ProcessEnv;
  /** Reads the disk; a test passes a fake. */
  statfs?: StatfsFn;
}

/** Every health problem open right now, with hysteresis and the minimum open time applied. Read-only. */
export async function healthProblems(engine: Engine, opts: HealthOptions = {}): Promise<HealthProblem[]> {
  const now = opts.now ?? new Date();
  const env = opts.env ?? process.env;
  const c = alertConfig(env);
  // scope: operator-only the reconciler reads its own open health notifications across sources
  const openRows = (await engine.query<OpenHealth>(
    `SELECT kind, ref, source_id, COALESCE(reopened_at, created_at)::text AS since
       FROM notifications WHERE resolved_at IS NULL AND kind = ANY($1::text[])`,
    [[...HEALTH_KINDS]],
  )).rows;
  const open = new Set(openRows.map(r => key(r.kind, r.ref)));
  const found: HealthProblem[] = [
    ...(c.switches.webhook_failing ? await webhookFailing(engine, c, now, open) : []),
    ...(c.switches.connector_stalled ? await connectorStalled(engine, c, now, env) : []),
    ...(c.switches.telegram_webhook_lost ? await telegramWebhookLost(engine) : []),
    ...(c.switches.jobs_failing ? await jobsFailing(engine, c, now, open) : []),
    ...(c.switches.disk_low ? await diskLow(c, open, opts.statfs ?? systemStatfs) : []),
    ...(c.switches.source_unread ? await sourceUnread(engine) : []),
    ...(c.switches.client_secret_ending ? await clientSecretEnding(engine, now) : []),
    ...(c.switches.folder_stopped ? await folderStopped(engine, open, env) : []),
  ];
  const seen = new Set(found.map(p => key(p.kind, p.ref)));
  const minOpenMs = c.minOpenMinutes * MINUTE_MS;
  for (const row of openRows) {
    if (seen.has(key(row.kind, row.ref)) || !c.switches[row.kind] || row.kind === "client_secret_ending") continue;
    if (now.getTime() - Date.parse(row.since) < minOpenMs) {
      found.push({ kind: row.kind, ref: row.ref, source_id: row.source_id });
    }
  }
  return found;
}

/** The https origin Telegram should be delivering to, or null when the server has none. */
function hookBase(publicUrl: string | undefined): string | null {
  let base = (publicUrl ?? "").trim();
  while (base.endsWith("/")) base = base.slice(0, -1);
  return /^https:\/\/[^/\s]+$/i.test(base) ? base : null;
}

export interface HookCheckOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: FetchFn;
  now?: Date;
}

export type HookCheck = "skipped" | "fresh" | "ok" | "missing" | "elsewhere" | "failing" | "unknown";

/**
 * Ask Telegram about the connected bot's webhook, at most every
 * HOOK_CHECK_EVERY_MS, and store the verdict for telegram_webhook_lost. An
 * unanswered check keeps the last verdict. Never throws for Telegram's sake.
 */
export async function checkTelegramHook(engine: Engine, opts: HookCheckOptions = {}): Promise<HookCheck> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const r = await engine.query<{ checked_at: string | null }>(
    `SELECT hook_checked_at::text AS checked_at FROM telegram_bot WHERE id = 1 AND connected_at IS NOT NULL`,
  );
  const row = r.rows[0];
  const base = hookBase(env.MEMRAIN_PUBLIC_URL);
  if (!row || base === null || !alertConfig(env).switches.telegram_webhook_lost) return "skipped";
  if (row.checked_at !== null && now.getTime() - Date.parse(row.checked_at) < HOOK_CHECK_EVERY_MS) return "fresh";
  let token: string;
  try {
    token = await loadBotToken(engine, env);
  } catch (e) {
    if (e instanceof TelegramStateError) return "skipped";
    throw e;
  }
  const health = await webhookHealth(engine, token, {
    base, hookPrefix: `${HOOKS_PREFIX}telegram/`, now: () => now.getTime(), ...(opts.fetch ? { fetch: opts.fetch } : {}),
  });
  let verdict: Exclude<HookCheck, "skipped" | "fresh" | "unknown"> | null = null;
  if (health.state === "missing" || health.state === "elsewhere") verdict = health.state;
  else if (health.state === "ok") {
    const errorAt = health.last_error_at === null ? Number.NaN : Date.parse(health.last_error_at);
    const recent = Number.isFinite(errorAt) && now.getTime() - errorAt <= HOOK_ERROR_WINDOW_MS;
    verdict = recent && (health.pending_update_count ?? 0) > 0 ? "failing" : "ok";
  }
  await engine.query(
    `UPDATE telegram_bot SET hook_checked_at = $1, hook_state = COALESCE($2, hook_state) WHERE id = 1 AND connected_at IS NOT NULL`,
    [now.toISOString(), verdict],
  );
  return verdict ?? "unknown";
}

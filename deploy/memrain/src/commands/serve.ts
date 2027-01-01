/**
 * `memrain serve --http --host H --port N` — starts the HTTP daemon.
 *
 * Loads config (created by `init`), answers 503 until the database is there
 * and the start is through (waitForDatabase), starts the server,
 * registers SIGINT/SIGTERM for graceful shutdown.
 */
import { assertNotWrapped } from "../core/startup-guard.ts";
import { randomBytes } from "node:crypto";
import { Storage } from "../core/storage.ts";
import { startServer } from "../http/server.ts";
import { folderRulesIngressProblem, folderRulesSwitchedOn } from "../core/folder-rules.ts";
import { adminEventBus, publishJobEvent } from "../http/admin-events.ts";
import { noteCycleRun, noteOfficeRuntime } from "../http/admin-office.ts";
import { isRelyingParty, resolveRelyingParty } from "../core/webauthn-config.ts";
import { loadConfig, selfIssuedMismatch } from "../core/config.ts";
import { startCycleLoop, type CycleHandle } from "../recipes/cycle.ts";
import { markLinkFlagsRecorder } from "../core/link-watermark.ts";
import { Worker } from "../core/jobs/worker.ts";
import { Queue } from "../core/jobs/queue.ts";
import { registerRemediationHandlers } from "../core/jobs/remediation-handlers.ts";
import { registerChronicleHandler } from "../core/jobs/chronicle-handler.ts";
import { registerPageMirrorHandler } from "../core/jobs/page-mirror-handler.ts";
import { registerSubagentHandlerIfEnabled } from "../core/agent/handler.ts";
import { registerIngestCaptureHandler } from "../http/ingest.ts";
import { registerVoicenotesWebhookHandler } from "../core/webhooks/voicenotes-job.ts";
import { registerTelegramHandler } from "../core/telegram/job.ts";
import { registerSource } from "../core/sources.ts";
import { OAuthProvider } from "../core/oauth-provider.ts";
import { configuredCodeRoots, sweepCodeRoots, type SweepCodeResult } from "../core/sweep-code.ts";
import { queueCodeSweep, registerCodeSweepHandler, sweepWithoutWorker } from "../core/code-sweep-job.ts";
import { SUPPORTED_EXTENSIONS } from "../core/chunkers/parsers.ts";
import { keepNightAsBeforeUpdate } from "../core/night-at-update.ts";
import { installSignalHandlers } from "../core/process-cleanup.ts";
import { legacyEnv, legacyEnvBootLine } from "../core/env-compat.ts";
import {
  quiescenceBootLines,
  resolveQuiescence,
  type Quiescence,
} from "../core/quiescence.ts";
import { basename } from "node:path";
import { getFactsQueue } from "../core/facts-queue.ts";
import { eventLoopWatchdogMs, startEventLoopWatchdog } from "../core/event-loop-watchdog.ts";
import { REMEDIATION_JOB_KIND, SUBAGENT_JOB_KIND, TELEGRAM_UPDATE_JOB_KIND, VOICENOTES_WEBHOOK_JOB_KIND, CODE_SWEEP_JOB_KIND } from "../core/jobs/kinds.ts";
import { longDaemonKinds } from "../core/daemons/registry.ts";
import { envSwitches } from "../core/daemons/controls.ts";
import { daemonSchedulerHealth, startDaemonScheduler, stopDaemonScheduler } from "../core/daemons/scheduler.ts";
import { registerConnectorRuntimeIfEnabled } from "../core/connectors/runtime.ts";
import { registerConnectorRevoke } from "../core/connectors/revocations.ts";
import { registerNotificationsDaemon } from "../core/notifications/job.ts";
import { registerLoopsExtractDaemon, registerLoopsReplyJudgeDaemon, registerLoopsSweepDaemon } from "../core/loops/job.ts";
import { registerDigestDaemon } from "../core/digest/job.ts";
import { registerDigestAdviceDaemon } from "../core/digest/advice.ts";
import { pauseEmailDestinationRow } from "../core/digest/destinations.ts";
import { provideEmailDestinationPause } from "../core/email/destinations.ts";
import { registerDedupeAutoDaemon } from "../core/dedupe-job.ts";
import { registerPublishedWorksDaemon } from "../core/published-works.ts";
import { registerFolderSyncDaemon, stopFolderWatchers } from "../core/folder-watch.ts";
import { recordBootState } from "../core/settings-effective.ts";
import {
  bootBookkeeping,
  completePendingRestarts,
  forgiveCleanStop,
  selfRestartRequested,
  startGoodBootWatch,
  type BootRecord,
} from "../core/settings-boot.ts";
import { probeLiveness, startWaitingServer } from "../http/health.ts";
import { restampMarkersInBackground } from "../core/marker-restamp.ts";
import type { Engine } from "../core/engine/interface.ts";
import { withDirectEngine } from "../core/engine/direct.ts";
import { isRetryableConnError } from "../core/retry.ts";

const MAX_JOB_CONCURRENCY = 8;
const DEFAULT_JOB_CONCURRENCY = 4;
const DEFAULT_TELEGRAM_CONCURRENCY = 4;
/** Pool connections kept for requests, claims and lock renewals beside the job slots. */
const POOL_HEADROOM = 2;
const DEFAULT_POOL_MAX = 10;

function slots(raw: string | undefined, fallback: number): number {
  const v = raw?.trim();
  const n = v !== undefined && /^\d+$/.test(v) ? Number(v) : fallback;
  return n >= 1 && n <= MAX_JOB_CONCURRENCY ? n : fallback;
}

/**
 * Worker concurrency and lanes. MEMRAIN_JOB_CONCURRENCY (1-8, default 4) sets
 * the general slots; at 2 or more the long kinds leave one slot for short
 * jobs. Telegram chat turns run on a lane of their own,
 * MEMRAIN_TELEGRAM_CONCURRENCY (1-8, default 4), so a burst of chats never
 * holds back syncs and notifications, and a long sync never holds back a chat.
 * VoiceNotes recordings (each a page write with its embeddings, one per
 * member's sender) count as long: a burst from many people leaves a general
 * slot for notifications and never touches the Telegram lane, and adds no
 * pool slots.
 */
export function workerLaneOptions(env: NodeJS.ProcessEnv = process.env): {
  concurrency: number;
  longKinds: string[];
  dedicatedLane: { kinds: string[]; concurrency: number };
} {
  return {
    concurrency: slots(env.MEMRAIN_JOB_CONCURRENCY, DEFAULT_JOB_CONCURRENCY),
    longKinds: [REMEDIATION_JOB_KIND, SUBAGENT_JOB_KIND, VOICENOTES_WEBHOOK_JOB_KIND, CODE_SWEEP_JOB_KIND, ...longDaemonKinds()],
    dedicatedLane: { kinds: [TELEGRAM_UPDATE_JOB_KIND], concurrency: slots(env.MEMRAIN_TELEGRAM_CONCURRENCY, DEFAULT_TELEGRAM_CONCURRENCY) },
  };
}

/**
 * A boot warning when the Postgres pool (MEMRAIN_PG_POOL_MAX) is smaller than
 * every job slot plus POOL_HEADROOM: the jobs could then take every
 * connection and requests would queue behind them. PGLite has no pool.
 */
export function poolBudgetWarning(env: NodeJS.ProcessEnv, engineKind: string): string | null {
  if (engineKind !== "postgres") return null;
  const lanes = workerLaneOptions(env);
  const need = lanes.concurrency + lanes.dedicatedLane.concurrency + POOL_HEADROOM;
  const raw = env.MEMRAIN_PG_POOL_MAX?.trim() ?? "";
  const pool = /^\d+$/.test(raw) && Number(raw) > 0 ? Number(raw) : DEFAULT_POOL_MAX;
  if (pool >= need) return null;
  return `[memrain] WARNING: MEMRAIN_PG_POOL_MAX=${pool} is below the ${lanes.concurrency} job + ${lanes.dedicatedLane.concurrency} Telegram slots plus ${POOL_HEADROOM} for requests; set it to at least ${need} or lower MEMRAIN_JOB_CONCURRENCY / MEMRAIN_TELEGRAM_CONCURRENCY`;
}

export interface ServeOptions {
  http: boolean;
  host: string;
  port: number;
}

function codeSourceId(path: string): string {
  const base = basename(path).toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return `${base || "root"}-code`;
}

/**
 * Whether the freshly generated admin bootstrap token may be echoed at boot.
 * The raw value is only ever allowed onto an interactive terminal: under
 * docker/systemd stderr is a log sink, so printing there turns a live admin
 * credential into a standing plaintext secret in centralized log storage.
 * An env-sourced token is never echoed — the operator already holds it.
 *
 * There is deliberately no override. A "print it anyway" switch reopens the
 * hole it closes, because the setups that would reach for one are exactly the
 * ones whose stderr is the log collector. The headless path is the operator
 * supplying their own token via MEMRAIN_ADMIN_BOOTSTRAP.
 */
export function shouldPrintAdminToken(opts: {
  fromEnv: boolean;
  isTty: boolean;
}): boolean {
  if (opts.fromEnv) return false;
  return opts.isTty;
}

function envNum(name: string): number | undefined {
  const v = process.env[name];
  if (v === undefined || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Sweep expired access/refresh tokens + auth codes at startup — the tables
 * otherwise grow until a verify happens to hit the expired row. Skipped in
 * maintenance mode: the sweep deletes rows, and a maintenance boot must write
 * nothing. The first boot after maintenance sweeps as usual.
 * Best-effort: a sweep failure must never block serve.
 */
export async function bootTokenSweep(
  provider: Pick<OAuthProvider, "sweepExpiredTokens">,
  quiescence: Quiescence,
): Promise<void> {
  if (quiescence.maintenance) return;
  try {
    const swept = await provider.sweepExpiredTokens();
    if (swept > 0) console.error(`[memrain] swept ${swept} expired OAuth tokens/codes`);
  } catch (e) {
    console.error(
      "[memrain] token sweep failed (non-blocking):",
      e instanceof Error ? e.message : e,
    );
  }
}

/** Pauses between connection tries while the database is away; the last one repeats. */
const DB_WAIT_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

/**
 * Wait until the database answers, and the direct URL too behind a pooler.
 * Only a database that is not there is waited for: a refused login, a missing
 * database or a TLS refusal throws, and so does everything after this.
 */
export async function waitForDatabase(engine: Engine, sleep: (ms: number) => Promise<void> = Bun.sleep): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      await engine.ready();
      await withDirectEngine(engine, (direct) => direct.ready());
      if (tries > 0) console.error("[memrain] the database answers; starting");
      return;
    } catch (e) {
      if (engine.kind !== "postgres" || !isRetryableConnError(e)) throw e;
      // About every five minutes once the pauses are at their longest.
      if (tries % 20 === 0) {
        const code = (e as { code?: unknown } | null)?.code;
        console.error(`[memrain] no database answers (${typeof code === "string" ? code : "connection failed"}); /health says db_unavailable, trying again until it does`);
      }
      await sleep(DB_WAIT_MS[Math.min(tries, DB_WAIT_MS.length - 1)]!);
    }
  }
}

export async function runServe(opts: ServeOptions): Promise<void> {
  assertNotWrapped();
  const watchdogMs = eventLoopWatchdogMs();
  if (!opts.http) {
    throw new Error(
      "memrain serve: --http is required. (stdio MCP not yet supported.)",
    );
  }

  // Abnormal-termination net: release a held cycle lock (and any other
  // registered cleanup) on SIGHUP/SIGPIPE/uncaughtException/unhandledRejection.
  // It deliberately does NOT touch SIGINT/SIGTERM — those are owned by the
  // graceful `shutdown()` below, which releases the lock via `cycle.stop()`
  // before `storage.close()`. (A competing SIGTERM handler here would race that
  // drain and exit early.)
  installSignalHandlers();

  const legacyEnvLine = legacyEnvBootLine(legacyEnv);
  if (legacyEnvLine) console.error(legacyEnvLine);
  const quiescence = resolveQuiescence(process.env);
  for (const line of quiescenceBootLines(quiescence)) console.error(line);

  const config = loadConfig();
  // Pass the full Config so the factory picks the right engine
  // (pglite vs postgres) per database.type. The legacy { dbPath: ... }
  // shape forced PGLite even when config said postgres.
  const storage = new Storage(config);
  const waiting = startWaitingServer(opts.host, opts.port);
  // Until the start is through nothing is in flight that a stop could cut.
  const stopEarly = () => process.exit(0);
  process.on("SIGINT", stopEarly);
  process.on("SIGTERM", stopEarly);
  await waitForDatabase(storage.engine());
  waiting.starting();
  // Count this boot before the stored settings apply; after two failed boots
  // the last known-good settings apply instead (core/settings-boot.ts).
  let boot: BootRecord = { safeMode: false, attempts: 0, rows: null, revision: null };
  await storage.init({
    freshInstallDefaults: true,
    beforeOverlay: async (engine) => {
      await keepNightAsBeforeUpdate(engine);
      boot = await bootBookkeeping(engine);
      return boot.rows ? { rows: boot.rows } : {};
    },
  });
  recordBootState();

  // Folder rules restrict every caller but the operator; an open internal
  // ingress would serve any peer as the operator (core/folder-rules.ts).
  const ingressProblem = folderRulesIngressProblem();
  if (ingressProblem !== null && (await folderRulesSwitchedOn(storage.engine()))) {
    await storage.close();
    throw new Error(`[memrain] folder rules are on, but ${ingressProblem} (fix the ingress; this edition cannot switch folder rules off, Memrain Pro can)`);
  }

  // A Postgres brain with OAuth clients but the provider off almost always
  // means init wrote a fresh config.json (moved or missing data dir). Loud,
  // never fatal: the operator may have turned OAuth off on purpose.
  if (storage.engine().kind === "postgres") {
    try {
      const mismatch = selfIssuedMismatch(config, await storage.liveOauthClientCount());
      if (mismatch) console.error(`[memrain] ERROR: ${mismatch}`);
    } catch (e) {
      console.error(
        "[memrain] OAuth config check failed (non-blocking):",
        e instanceof Error ? e.message : e,
      );
    }
  }

  // Startup zombie-index sweep. memrain gates it default-OFF per its no-surprise-
  // mutation posture — an aborted CONCURRENTLY leaving an invalid index is rare,
  // and `doctor`'s invalid-indexes check already surfaces it. Flip
  // MEMRAIN_HNSW_ZOMBIE_SWEEP=1 to auto-drop invalid indexes at boot (postgres
  // only; best-effort, never fails startup).
  if (process.env.MEMRAIN_HNSW_ZOMBIE_SWEEP === "1") {
    try {
      const { dropZombieIndexes } = await import("../core/vector-index.ts");
      const { withDirectEngine } = await import("../core/engine/direct.ts");
      const { dropped } = await withDirectEngine(storage.engine(), dropZombieIndexes);
      if (dropped.length > 0) {
        console.error(
          `[hnsw] startup sweep dropped ${dropped.length} invalid index(es): ${dropped.join(", ")}`,
        );
      }
    } catch (err) {
      console.error(`[hnsw] startup sweep failed: ${(err as Error).message}`);
    }
  }

  const serverOpts: Parameters<typeof startServer>[0] = {
    host: opts.host,
    port: opts.port,
    storage,
  };
  if (quiescence.maintenance) serverOpts.maintenance = true;
  if (config.mcp?.enabled === false) {
    serverOpts.mcpEnabled = false;
  }
  if (config.mcp?.rate_limit_per_minute !== undefined) {
    serverOpts.mcpRateLimitPerMinute = config.mcp.rate_limit_per_minute;
  }
  // Per-token-id cap (post-auth) — defeats IP rotation by an authed client.
  const perToken = Number.parseInt(
    process.env.MEMRAIN_MCP_RATE_LIMIT_PER_TOKEN_PER_MINUTE ?? "",
    10,
  );
  if (Number.isInteger(perToken) && perToken > 0) {
    serverOpts.mcpRateLimitPerTokenPerMinute = perToken;
  }
  // follow-up: public Cloudflare Tunnel ingress. When the
  // bearer token is present (via MEMRAIN_PUBLIC_BEARER env populated
  // by fetch-secrets.sh) we accept authenticated read requests; the
  // server.ts guard rejects internal-only routes regardless.
  // The external origin this brain answers on. The OAuth discovery document
  // reads MEMRAIN_PUBLIC_URL from the env on its own, but every other absolute
  // URL the server builds (admin magic links above all) derives from
  // `serverOpts.publicUrl` — so leaving it unset behind a TLS-terminating
  // proxy emits `http://…` links that bounce off the HTTPS redirect.
  // Trailing slashes stripped with the same guarded pattern resolveIssuer uses,
  // so the issuer and every other absolute URL agree on the origin's spelling.
  const publicUrl = (process.env.MEMRAIN_PUBLIC_URL ?? "").trim();
  if (publicUrl.length > 0) {
    serverOpts.publicUrl = publicUrl.replace(/(?<!\/)\/+$/, "");
  }

  const publicBearer = process.env.MEMRAIN_PUBLIC_BEARER;
  if (publicBearer && publicBearer.length > 0) {
    serverOpts.publicBearerToken = publicBearer;
    // Public-request detection keys on the Cf-Connecting-Ip header (set by
    // the Cloudflare edge). Behind any other ingress that does not inject
    // it, every request classifies as internal and the bearer is never
    // checked — a silent full auth bypass. Warn once at startup so a
    // non-Cloudflare operator finds the flag before an attacker does.
    const assumePublic = (process.env.MEMRAIN_ASSUME_PUBLIC ?? "")
      .trim()
      .toLowerCase();
    if (assumePublic !== "1" && assumePublic !== "true") {
      console.error(
        "[memrain] caution: public bearer is configured, but public-request " +
          "detection relies on the Cf-Connecting-Ip header. If your ingress " +
          "is NOT a Cloudflare Tunnel, either inject that header at the " +
          "proxy or set MEMRAIN_ASSUME_PUBLIC=1 — otherwise /mcp is served " +
          "without auth. Verify: an unauthenticated POST to /mcp must " +
          "return 401.",
      );
    }
  }
  // Shared bearer authenticating peer containers on the docker bridge
  // to /index and /friction. When unset, the server emits a startup
  // warning and stays open (legacy single-node behaviour) — operators
  // are urged to set <secrets_prefix>/memrain-internal-token.
  const internalToken = process.env.MEMRAIN_INTERNAL_TOKEN;
  if (internalToken && internalToken.length > 0) {
    serverOpts.internalToken = internalToken;
  }
  // memrain's own OAuth 2.1 provider (client_credentials). When enabled, mounts
  // POST /token and verifies self-issued `memrain_at_…` tokens on /mcp. Shares the
  // engine with the brain — the oauth_clients/oauth_tokens tables (migration
  // 046) already exist.
  if (config.auth?.selfIssued?.enabled === true) {
    // MEMRAIN_ENABLE_DCR_INSECURE lets self-registered (DCR) clients request the
    // consent-bypassing client_credentials grant; default off keeps them on the
    // authorization_code grant. The route-level DCR gate lives in server.ts.
    const dcrInsecure =
      (process.env.MEMRAIN_ENABLE_DCR_INSECURE ?? "").trim().toLowerCase() === "1" ||
      (process.env.MEMRAIN_ENABLE_DCR_INSECURE ?? "").trim().toLowerCase() === "true";
    const provider = new OAuthProvider({
      engine: storage.raw(),
      allowClientCredentialsDcr: dcrInsecure,
    });
    serverOpts.oauthProvider = provider;
    if (serverOpts.publicUrl === undefined) {
      console.error(
        "[memrain] caution: OAuth is on but MEMRAIN_PUBLIC_URL is unset, so the " +
          "issuer is taken from each request. Behind a TLS-terminating proxy " +
          "that origin is http://, and a client naming its https:// connector " +
          "URL as `resource` is refused with invalid_target. Set " +
          "MEMRAIN_PUBLIC_URL to the external https:// origin.",
      );
    }
    await bootTokenSweep(provider, quiescence);
  }
  // Admin surface bootstrap token (A1). Stable when MEMRAIN_ADMIN_BOOTSTRAP is
  // set; otherwise an ephemeral per-run token echoed to an interactive stderr
  // (lives only in the operator's terminal — never in a URL, never in a
  // container log). The `/admin` auth routes mount either way.
  const adminBootstrap = process.env.MEMRAIN_ADMIN_BOOTSTRAP?.trim();
  // The admin surface provisions the whole brain (sources, tenant grants), so an
  // operator-set bootstrap token must meet a minimum entropy floor — reject a weak
  // value at boot rather than lean on the login rate limiter alone.
  if (adminBootstrap && adminBootstrap.length > 0 && !/^[\w-]{32,}$/.test(adminBootstrap)) {
    throw new Error(
      "MEMRAIN_ADMIN_BOOTSTRAP is too weak: use 32+ chars from [A-Za-z0-9_-] " +
        "(e.g. `openssl rand -hex 32`), or unset it for an ephemeral per-run token.",
    );
  }
  const adminToken = adminBootstrap && adminBootstrap.length > 0 ? adminBootstrap : randomBytes(24).toString("hex");
  serverOpts.adminBootstrapToken = adminToken;
  const fromEnv = Boolean(adminBootstrap && adminBootstrap.length > 0);
  serverOpts.adminBootstrapGenerated = !fromEnv;
  if (shouldPrintAdminToken({ fromEnv, isTty: process.stderr.isTTY === true })) {
    console.error(`[memrain] admin bootstrap token (ephemeral, this run only): ${adminToken}`);
  } else if (!fromEnv) {
    console.error(
      "[memrain] admin bootstrap token generated but withheld: stderr is not a TTY, so the " +
        "value would persist in the log sink. Bootstrap login is unavailable this run; passkey " +
        "sign-in and setup links minted by `memrain admin setup-link` still work. " +
        "To use it headlessly, generate a token yourself and pass it in: " +
        "MEMRAIN_ADMIN_BOOTSTRAP=$(openssl rand -hex 32) — never have the " +
        "server print a generated one into the logs.",
    );
  }
  const passkeyRp = resolveRelyingParty(serverOpts.publicUrl);
  if (!isRelyingParty(passkeyRp)) {
    console.error(
      `[memrain] caution: passkey sign-in for /admin is unavailable (${passkeyRp.error}). ` +
        "Set MEMRAIN_PUBLIC_URL to the external https:// origin (http://localhost:<port> " +
        "for local use). The bootstrap token and magic links work regardless.",
    );
  }
  waiting.stop();
  const server = startServer(serverOpts);
  const { worker, cycle } = startBackgroundWork(storage, config, quiescence);
  completePendingRestarts(storage.engine())
    .then((ids) => { if (ids.length > 0) console.log(`[memrain] restart completed (${ids.length} request${ids.length === 1 ? "" : "s"})`); })
    .catch((e: unknown) => console.error("[memrain] restart bookkeeping failed:", e instanceof Error ? e.message : e));
  // Redaction markers from before they were keyed; nothing to do once a run finished.
  if (!quiescence.maintenance) void restampMarkersInBackground(storage.engine());
  // Good once up, every background loop that runs here has ticked, and /health held ok for 60 s.
  const goodBoot = startGoodBootWatch(storage.engine(), boot, async () => ({
    healthy: (await probeLiveness(storage)).status === 200,
    ticked: (!quiescence.jobsWorker || worker.hasTicked()) && daemonsTicked(daemonSchedulerHealth()),
  }));

  // Graceful shutdown on SIGINT / SIGTERM, and on a restart the admin asked for.
  const watchdog = startEventLoopWatchdog(watchdogMs);
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    watchdog.stop();
    goodBoot.stop();
    const restart = selfRestartRequested();
    console.log(`[memrain] received ${signal}, shutting down${restart ? " for a restart" : ""}`);
    await runShutdown({
      closeLiveFeeds: () => adminEventBus.closeAll(),
      stopHttp: () => server.stop(),
      stopFactsQueue: () => getFactsQueue().shutdown(),
      stopDaemons: () => stopDaemonScheduler(),
      stopFolderWatchers: () => stopFolderWatchers(),
      stopWorker: () => worker.stop(),
      stopCycle: async () => { if (cycle) await cycle.stop(); },
      // A clean stop before the good mark is not a failed boot.
      beforeClose: async () => { if (!goodBoot.marked()) await forgiveCleanStop(storage.engine(), boot); },
      closeStorage: () => storage.close(),
    }, { restart }, (code) => process.exit(code));
  };
  process.off("SIGINT", stopEarly);
  process.off("SIGTERM", stopEarly);
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  // Keep the process alive — Bun.serve already does this, but make it explicit.
  await new Promise(() => {});
}

/** No scheduler runs here, or it has ticked once. */
function daemonsTicked(health: { tick_age_s: number | null } | null): boolean {
  return health === null || health.tick_age_s !== null;
}

/**
 * The exit code of a restart the admin asked for. `restart: unless-stopped`
 * brings the container back whatever the code; a non-zero one also restarts
 * under `on-failure` and systemd's `Restart=on-failure`. 75 is EX_TEMPFAIL.
 */
export const RESTART_EXIT_CODE = 75;

/** Exit by now whatever is still running: a self-requested restart has no `docker stop` to SIGKILL a hung step. */
export const SHUTDOWN_DEADLINE_MS = 25_000;

export interface ShutdownParts {
  closeLiveFeeds: () => void;
  stopHttp: () => Promise<void>;
  stopFactsQueue: () => Promise<void>;
  stopDaemons: () => Promise<void>;
  stopFolderWatchers: () => Promise<void>;
  stopWorker: () => Promise<void>;
  stopCycle: () => Promise<void>;
  /** The last database write before close (safe-boot bookkeeping of a clean stop). */
  beforeClose?: () => Promise<void>;
  closeStorage: () => Promise<void>;
}

/**
 * The shutdown order: requests first (the live feeds end, new connections
 * are refused, in-flight requests and MCP calls finish within the drain
 * window), then the facts queue they may have fed, the daemons, folder
 * watchers, the jobs worker (drains its running job) and the cycle, the
 * facts queue once more, and the database last. A step that throws is logged
 * and the rest still run, so the database is always closed and the process
 * always exits. Inside the 30 s stop_grace_period: a 10 s HTTP drain, the
 * worker's drain (MEMRAIN_WORKER_DRAIN_MS, 8 s by default) and its hand-back,
 * and a hard deadline that exits once SHUTDOWN_DEADLINE_MS has passed.
 */
export async function runShutdown(
  parts: ShutdownParts,
  opts: { restart: boolean; deadlineMs?: number },
  exit: (code: number) => void,
): Promise<void> {
  const code = opts.restart ? RESTART_EXIT_CODE : 0;
  let exited = false;
  const exitOnce = () => {
    if (exited) return;
    exited = true;
    exit(code);
  };
  const deadline = setTimeout(() => {
    console.error("[memrain] shutdown deadline passed; exiting with work still open");
    exitOnce();
  }, opts.deadlineMs ?? SHUTDOWN_DEADLINE_MS);
  (deadline as { unref?: () => void }).unref?.();
  const step = async (name: string, fn: () => unknown) => {
    try {
      await fn();
    } catch (e) {
      console.error(`[memrain] shutdown: ${name} failed:`, e instanceof Error ? e.message : e);
    }
  };
  await step("live feeds", parts.closeLiveFeeds);
  await step("http", parts.stopHttp);
  await step("facts queue", parts.stopFactsQueue);
  await step("daemons", parts.stopDaemons);
  await step("folder watchers", parts.stopFolderWatchers);
  await step("worker", parts.stopWorker);
  await step("cycle", parts.stopCycle);
  await step("facts queue", parts.stopFactsQueue);
  if (parts.beforeClose) await step("boot bookkeeping", parts.beforeClose);
  await step("storage", parts.closeStorage);
  clearTimeout(deadline);
  exitOnce();
}

/** One boot log of a finished code sweep: what it did, and why a root gave nothing. */
function logCodeSweep(r: SweepCodeResult): void {
  for (const pr of r.perRoot) {
    if (pr.missing) {
      console.warn(`[code] root '${pr.root}' does not exist on disk — bind-mount or git clone missing?`);
    } else if (pr.files === 0) {
      console.warn(
        `[code] root '${pr.root}' contains 0 indexable files (${[...SUPPORTED_EXTENSIONS].join(", ")}) — is the directory mounted and populated?`,
      );
    }
  }
  console.log(
    `[code] boot sweep: scanned=${r.scanned} reindexed=${r.reindexed} skipped=${r.skipped} parseErrors=${r.parseErrors} errors=${r.errors.length}` +
      (r.prune ? ` pruned=${r.prune.pruned}` : ""),
  );
  for (const u of r.unread ?? []) console.warn(`[code] root '${u.root}' was not read to the end: ${u.why}; the code tools answer "unknown" until it is`);
  // The count alone is undiagnosable — print the failing files. Capped so a
  // broken mount (every file failing) can't flood the boot log.
  const SWEEP_ERROR_LOG_CAP = 10;
  for (const err of r.errors.slice(0, SWEEP_ERROR_LOG_CAP)) {
    console.warn(`[code] sweep error: ${err.path}: ${err.message}`);
  }
  if (r.errors.length > SWEEP_ERROR_LOG_CAP) {
    console.warn(`[code] sweep error: ... and ${r.errors.length - SWEEP_ERROR_LOG_CAP} more`);
  }
}

/** What serve's background work calls at boot; tests swap in spies. */
export interface BackgroundDeps {
  registerSource: typeof registerSource;
  sweepCodeRoots: typeof sweepCodeRoots;
  startCycleLoop: typeof startCycleLoop;
  startWorker: (worker: Worker) => void;
  workerIntervalMs: number;
}

const defaultBackgroundDeps: BackgroundDeps = {
  registerSource,
  sweepCodeRoots,
  startCycleLoop,
  startWorker: (worker) => worker.start(),
  workerIntervalMs: 5000,
};

/**
 * Start the boot code sweep, the jobs worker and the cycle loop, each only
 * when its quiescence switch allows it. Job handlers are registered either
 * way, so submits keep enqueueing while the worker is off. The worker is
 * always constructed so shutdown can stop it unconditionally.
 */
export function startBackgroundWork(
  storage: Storage,
  config: ReturnType<typeof loadConfig>,
  quiescence: Quiescence,
  deps: BackgroundDeps = defaultBackgroundDeps,
): { worker: Worker; cycle: CycleHandle | null } {
  // Markdown ingest is on-demand only: there is no boot-time file watcher.
  // Content enters the brain via the MCP `index` tool / the `memrain reindex`
  // CLI (both go through core/sweep.ts → indexer), or via MCP `page_put`.
  // No filesystem vault is watched at startup.

  // code chunkers (tree-sitter symbols, embedded under MEMRAIN_CODE_EMBED_MAX_USD).
  // Register one source row per MEMRAIN_CODE_PATHS entry, then queue a
  // sweep (core/code-sweep-job.ts). Both are best-effort: registration errors
  // are warned, sweep errors are logged but do NOT abort serve startup.
  const codeRoots = configuredCodeRoots();
  const codeDelayMs = envNum("MEMRAIN_CODE_SWEEP_DELAY_MS") ?? 0;
  const sweepOptions = codeDelayMs > 0 ? { perFileDelayMs: codeDelayMs } : {};
  if (!quiescence.bootCodeSweep) {
    // Off by switch or maintenance; the boot line already says so.
  } else if (codeRoots.length === 0) {
    console.log(
      "[memrain] no code roots configured (set MEMRAIN_CODE_PATHS=/path/to/repo[,...] to enable code chunkers)",
    );
  } else {
    for (const root of codeRoots) {
      const sourceId = codeSourceId(root);
      deps.registerSource(storage.engine(), {
        id: sourceId,
        kind: "code",
        pathPrefix: root.endsWith("/") ? root : root + "/",
        syncPolicy: "local-only",
        indexedPolicy: "hashed-only",
        rateLimitPerMinute: 0,
        respectQuietHours: false,
        boostWeight: 1.2,
        description: `Code corpus rooted at ${root} (tree-sitter symbols)`,
      }).catch((e) =>
        console.warn(
          `[code] source registration failed for ${sourceId}:`,
          e instanceof Error ? e.message : e,
        ),
      );
    }
    if (quiescence.jobsWorker) {
      queueCodeSweep(storage.engine()).catch((e) =>
        console.warn("[code] queueing the code sweep failed:", e instanceof Error ? e.message : e),
      );
    } else {
      // No worker would ever claim the job, so the sweep runs here.
      void sweepWithoutWorker(storage, { sweep: deps.sweepCodeRoots, options: sweepOptions, onDone: logCodeSweep });
    }
  }
  registerCodeSweepHandler(storage, {
    sweep: deps.sweepCodeRoots,
    enabled: quiescence.bootCodeSweep,
    options: sweepOptions,
    onDone: logCodeSweep,
  });

  // Start the durable jobs worker (lanes: workerLaneOptions). (The legacy
  // ingest recipes were removed — markdown enters via on-demand reindex /
  // MCP, code via the boot sweep; jobs remain for future handlers.)
  // A default per-job wall-clock cap is OFF unless MEMRAIN_JOB_TIMEOUT_MS is set
  // (a blanket cap could dead-letter a legitimately-slow Bedrock phase); a job
  // can still set its own timeoutMs at enqueue.
  const workerOpts: ConstructorParameters<typeof Worker>[1] = {
    intervalMs: deps.workerIntervalMs,
    // Single-active-worker guard: a double-start / second container / restart
    // overlap elects ONE active worker via the worker_lock row; the rest idle
    // until the holder's heartbeat lapses (migration 042).
    engine: storage.engine(),
    ...workerLaneOptions(),
    onJobEvent: e => publishJobEvent(e),
  };
  const jobTimeoutRaw = process.env.MEMRAIN_JOB_TIMEOUT_MS?.trim();
  // Strict: digits only (reject "100abc" -> 100, "1e9" -> 1, negatives, blanks),
  // matching enqueue's positive-integer validation.
  if (jobTimeoutRaw !== undefined && /^\d+$/.test(jobTimeoutRaw)) {
    const parsed = Number.parseInt(jobTimeoutRaw, 10);
    if (parsed > 0) workerOpts.jobTimeoutMs = parsed;
  }
  // How long shutdown lets a running job finish before handing it back to the
  // queue. Same strict digits-only parse; 0 hands back at once.
  const drainRaw = process.env.MEMRAIN_WORKER_DRAIN_MS?.trim();
  if (drainRaw !== undefined && /^\d+$/.test(drainRaw)) {
    workerOpts.drainMs = Number.parseInt(drainRaw, 10);
  }
  // Register the `remediation` handler so `doctor --remediate` jobs actually
  // run instead of dead-lettering with "no handler registered".
  registerRemediationHandlers(storage);
  // Register the `ingest_capture` handler so POST /ingest submissions land
  // as inbox pages instead of dead-lettering.
  registerIngestCaptureHandler(storage);
  // Register the `webhook_voicenotes` handler so accepted VoiceNotes events
  // are written instead of dead-lettering.
  registerVoicenotesWebhookHandler(storage);
  // Register the `telegram_update` handler so an approved chat's message is answered.
  registerTelegramHandler(storage);
  // Register the `chronicle_extract` handler so timeline extraction runs off
  // the write path instead of dead-lettering with "no handler registered".
  registerChronicleHandler(storage);
  // Register the `page_mirror` handler: with MEMRAIN_PAGE_MIRROR_SYNC=0 the write
  // path queues the search mirror instead of running it inline.
  registerPageMirrorHandler(storage);
  // Connector sync runs only with MEMRAIN_CONNECTORS_ENABLED on and a usable
  // connector key; without the handler the scheduler queues no connector_sync.
  // The notifications daemon is off until enabled; registering it only lets
  // the scheduler queue it once the operator turns it on.
  registerNotificationsDaemon(storage.engine());
  // Ends an old OAuth app's grant at the provider after a reconnect moved the account to another app
  // (core/connectors/revocations.ts).
  registerConnectorRevoke(storage.engine());
  // Same for loops_sweep: free, and off until the operator enables it.
  registerLoopsSweepDaemon(storage.engine());
  // The reply judge: paid (Haiku), judges nothing without MEMRAIN_LOOPS_REPLY_JUDGE=1, and off until the operator enables it.
  registerLoopsReplyJudgeDaemon(storage.engine());
  registerLoopsExtractDaemon(storage.engine());
  // The morning digest: free, sends nothing without MEMRAIN_DIGEST=1, and off until the operator enables it.
  registerDigestDaemon(storage.engine());
  // What the digest tells the owner to do first: paid, off until MEMRAIN_DIGEST_ADVICE=1 and the operator enables it.
  registerDigestAdviceDaemon(storage.engine());
  // Digest emails: the unsubscribe link and repeated bounces pause an email destination through its store.
  provideEmailDestinationPause(pauseEmailDestinationRow);
  // Automatic duplicate-person merges: free, recorded and undoable, and off until the operator enables it.
  registerDedupeAutoDaemon(storage);
  registerPublishedWorksDaemon(storage);
  // Folder sources: off until enabled; runs here also start the folder watches.
  registerFolderSyncDaemon(storage, { watch: true });
  if (registerConnectorRuntimeIfEnabled(storage)) {
    console.log("[memrain] connector sync enabled (connector_sync jobs; the daemon stays off until enabled)");
  }
  // The operator's agent loop runs only when opted in: without the handler a
  // `subagent` submit is refused as an unknown kind.
  if (registerSubagentHandlerIfEnabled(storage)) {
    console.log("[memrain] agent loop enabled (subagent jobs, read-only tools)");
  }
  const worker = new Worker(new Queue(storage.engine()), workerOpts);
  const poolWarning = poolBudgetWarning(process.env, storage.engine().kind);
  if (poolWarning !== null) console.warn(poolWarning);
  if (quiescence.jobsWorker) {
    deps.startWorker(worker);
    console.log(
      `[memrain] jobs worker started (intervalMs=${deps.workerIntervalMs}${
        workerOpts.jobTimeoutMs ? `, jobTimeoutMs=${workerOpts.jobTimeoutMs}` : ""
      }${(workerOpts.concurrency ?? 1) > 1 ? `, concurrency=${workerOpts.concurrency}` : ""}${
        workerOpts.dedicatedLane ? `, telegram=${workerOpts.dedicatedLane.concurrency}` : ""
      })`,
    );
    // The daemon scheduler only queues work for the worker, so it runs where
    // the worker does, and only when opted in.
    if (envSwitches().on) {
      startDaemonScheduler(storage.engine());
      console.log("[memrain] daemon scheduler started (MEMRAIN_DAEMONS=1)");
    }
  }

  // Cycle loop. Off by default; opt in via env or memrain.yml. The
  // `dream.*` config keys drive the cycle's embed-stale phase.
  // Threshold for enabling stays at >=60 s to avoid
  // accidental tight loops.
  const cycleIntervalS = envNum("MEMRAIN_DREAM_INTERVAL_S")
    ?? config.dream?.interval_s
    ?? 0;
  const cycleStaleDays = envNum("MEMRAIN_DREAM_STALE_DAYS")
    ?? config.dream?.stale_days
    ?? 30;
  let cycle: CycleHandle | null = null;
  if (quiescence.cycle && Number.isFinite(cycleIntervalS) && cycleIntervalS >= 60) {
    console.log(
      `[memrain] starting cycle loop: every ${cycleIntervalS}s, embed-stale at >${cycleStaleDays}d`,
    );
    markLinkFlagsRecorder();
    cycle = deps.startCycleLoop(storage, {
      intervalMs: cycleIntervalS * 1000,
      staleDays: cycleStaleDays,
      onRun: e => {
        noteCycleRun(e.phase);
        publishJobEvent({ worker: "cycle", kind: "cycle", ...e });
      },
    });
  }
  noteOfficeRuntime({ jobsWorker: quiescence.jobsWorker, cycleLoop: cycle !== null });
  return { worker, cycle };
}

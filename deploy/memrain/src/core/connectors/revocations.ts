/**
 * Ending the grant an OAuth app held at the provider once a reconnect moves
 * the account to another app (migration 225, reason `app_switched`).
 *
 * A reconnect through another app would otherwise overwrite the old app's
 * token, and a renewal by the old app that finished after it would be refused
 * by the new pin and dropped, leaving the old grant live at the provider with
 * no copy left to revoke. `queueSupersededGrant`, in the reconnect's
 * transaction, moves the old app's sealed credential to the queue instead, and
 * a renewal by the old app that finishes after the reconnect is handed here
 * too (`queueRenewedUnderOldApp`). Unless another live account still uses the
 * old app's grant, which then stays (that account ends it when it is
 * disconnected or reconnected itself), or may use it (the owner's to-do, no
 * token kept). At a provider where Memrain cannot end a token (Microsoft) the
 * old app's grant becomes the owner's to-do.
 *
 * `runRevocations` (the `connector_revoke` job) revokes the pending rows with
 * the disconnect button's own revoke code, under each account's refresh lock.
 * Rows of one provider user under one OAuth app are one grant: revoked once.
 * A token the provider calls already dead counts as done. A row that still
 * fails 24 hours after it was queued, or that the connector key cannot open,
 * is `failed`: its sealed copy is deleted (a token kept forever is the larger
 * risk) and the owner is told once to end it at the provider (notification
 * `provider_access_open`, doctor). Logs carry codes and provider names only.
 * Rows a Memrain Pro brain queued before it was opened here (reason
 * `member_offboarded`) are finished the same way.
 */
import type { Engine } from "../engine/interface.ts";
import { acquireWorkerLock, heartbeatWorkerLock, releaseWorkerLock } from "../jobs/worker-lock.ts";
import { Queue } from "../jobs/queue.ts";
import { registerHandler } from "../jobs/handlers.ts";
import type { FetchFn } from "./client.ts";
import { OAUTH_CLIENT_ID, PROVIDER_USER_ID } from "./model.ts";
import { resolveClient, revokeOutcome } from "./oauth-connect.ts";
import { builtinProviders, type ConnectorProvider, type ProviderRegistry } from "./providers.ts";
import { grantLockKey, refreshLockId } from "./token-provider.ts";
import { credentialAad, loadKek, seal, unseal, type Kek } from "./vault.ts";

export const CONNECTOR_REVOKE_JOB_KIND = "connector_revoke";
/** The one queued run: a second reconnect while it waits changes nothing. */
const JOB_ID = "connector_revoke";
/** How long a revoke is retried before the token is deleted and the owner told. */
export const REVOKE_GIVE_UP_MS = 24 * 3_600_000;
/** Waits between attempts; the last one repeats until REVOKE_GIVE_UP_MS. */
const RETRY_MS = [60_000, 10 * 60_000, 3_600_000, 6 * 3_600_000];
const BATCH = 100;
/** One grant: a provider user (or one account, when the user is unknown) under the OAuth app that issued its token. */
const GRANT_SQL = `COALESCE(provider_user_id, 'account:' || account_id::text) || '|' || COALESCE(oauth_client_id, '')`;
const LOCK_TTL_SEC = 60;

export type ManualReason = "no_revoke_api" | "shared_grant" | "unknown_identity" | "operator_connected";

export function providerName(id: string): string {
  return ({ google: "Google", microsoft: "Microsoft", slack: "Slack", github: "GitHub", fireflies: "Fireflies" } as Record<string, string>)[id] ?? id;
}

function canRevoke(p: ConnectorProvider | null): boolean {
  return p !== null && (p.revoke !== undefined || p.revokeUrl !== undefined);
}

/**
 * Why a token must not be revoked, or null when it may be: a live account
 * outside `except` may hold the same grant. Only a
 * provider that combines grants (one Google user's accounts hold one) or keeps
 * a token per identity (a Slack user token) shares one, and only under the
 * OAuth app that issued it: an account pinned to another app holds another
 * grant, whatever its user; one whose app is not known (on either side) may
 * hold this one. A provider Memrain cannot end a token at is asked too: its
 * owner ends an app's access for every account of the login at once.
 */
async function sharedOutside(tx: Pick<Engine, "query">, p: ConnectorProvider, userId: string | null, clientId: string | null, except: readonly string[]): Promise<ManualReason | null> {
  if (canRevoke(p) && p.combinedGrants !== true && p.tokenPerIdentity !== true) return null;
  // scope: operator-only the revoke queue asks whether another live account may hold the same grant, never what it holds
  const r = await tx.query<{ same: boolean; unknown: boolean; any: boolean }>(
    `SELECT bool_or($3::text IS NOT NULL AND config->>$4 = $3) AS same,
            bool_or(NOT (config ? $4)) AS unknown,
            bool_or(true) AS any
       FROM connector_accounts
      WHERE provider = $1 AND status <> 'revoked' AND NOT (id::text = ANY($2::text[]))
        AND ($5::text IS NULL OR NOT (config ? $6) OR config->>$6 = $5)`,
    [p.id, [...except], userId, PROVIDER_USER_ID, clientId, OAUTH_CLIENT_ID],
  );
  const row = r.rows[0];
  if (row?.any !== true) return null;
  if (userId === null) return "unknown_identity";
  if (row.same === true) return "shared_grant";
  // A live account whose user is not known may be this user, under either kind of sharing.
  return row.unknown === true ? "unknown_identity" : null;
}

/**
 * Queue a revoke run at `at`. Runs a run schedules for later are one per
 * minute (their id names the minute, never the running one's own); a run a
 * reconnect or a boot asks for is always a new one, so work queued while a
 * run is underway is never left without a later run.
 */
async function scheduleRun(engine: Pick<Engine, "query">, at: Date, opts: { fresh?: boolean; after?: number } = {}): Promise<void> {
  const q = new Queue(engine as Engine);
  // A run fails only when it could not queue the next one, so its own retries are what keeps pending work alive.
  const job = { kind: CONNECTOR_REVOKE_JOB_KIND, maxRetries: 5, timeoutMs: 10 * 60_000 };
  if (opts.fresh === true) {
    await q.enqueue({ ...job, runAt: at });
    return;
  }
  const minute = Math.max(Math.ceil(at.getTime() / 60_000), Math.floor((opts.after ?? 0) / 60_000) + 1);
  await q.enqueueOrRevive({ ...job, id: `${JOB_ID}:${minute}`, runAt: new Date(minute * 60_000) });
}

interface SwitchedRow {
  id: string;
  provider: string;
  member_id: string | null;
  user_id: string | null;
  /** The OAuth app that issued the superseded token. */
  client_id: string;
}

/**
 * Queue the end of the grant the old app holds, or leave it to the live
 * account that still uses it: `revoke` (the token is queued, pending) unless
 * another live account may hold the same grant. A grant one certainly holds
 * (`shared_grant`) stays without a row, since that account ends it when it is
 * disconnected or reconnected itself; one that may be held
 * (`unknown_identity`) becomes the owner's to-do with no token kept, as does
 * one Memrain cannot end (`no_revoke_api`). True when the token was queued.
 */
async function queueSwitched(tx: Pick<Engine, "query">, p: ConnectorProvider, row: SwitchedRow, sealed: { kek_id: string; nonce: string; ciphertext: string }): Promise<boolean> {
  const shared = await sharedOutside(tx, p, row.user_id, row.client_id, [row.id]);
  if (shared === "shared_grant") return false;
  const byHand = shared ?? (canRevoke(p) ? null : "no_revoke_api");
  if (byHand !== null) {
    await tx.query(
      `INSERT INTO connector_revocations (account_id, provider, member_id, provider_user_id, oauth_client_id, decision, manual_reason, reason, state)
       VALUES ($1::uuid, $2, $3, $4, $5, 'manual', $6, 'app_switched', 'manual')`,
      [row.id, row.provider, row.member_id, row.user_id, row.client_id, byHand],
    );
    return false;
  }
  await tx.query(
    `INSERT INTO connector_revocations (account_id, provider, member_id, provider_user_id, oauth_client_id, decision, reason, state, kek_id, nonce, ciphertext)
     VALUES ($1::uuid, $2, $3, $4, $5, 'revoke', 'app_switched', 'pending', $6, $7, $8)`,
    [row.id, row.provider, row.member_id, row.user_id, row.client_id, sealed.kek_id, sealed.nonce, sealed.ciphertext],
  );
  await scheduleRun(tx, new Date(), { fresh: true });
  return true;
}

/**
 * A reconnect is about to store a grant of `newClientId` over an account
 * pinned to another OAuth app: in its transaction, with the account row
 * locked, move the old app's sealed credential to the queue (its AAD names
 * the account and provider the row keeps). Nothing for an account the same
 * app renews (one grant per user and app: revoking the old token would end
 * the new one), or for one whose app is not known (connected before the pin;
 * the same may hold).
 */
export async function queueSupersededGrant(
  tx: Pick<Engine, "query">,
  p: ConnectorProvider,
  accountId: string,
  newClientId: string,
): Promise<boolean> {
  const r = await tx.query<SwitchedRow & { kek_id: string; nonce: string; ciphertext: string }>(
    // scope: operator-only a reconnect reads the credential of the account it replaces
    `SELECT a.id::text AS id, a.provider, a.member_id, a.config->>$2 AS user_id, a.config->>$3 AS client_id, c.kek_id, c.nonce, c.ciphertext
       FROM connector_accounts a JOIN connector_credentials c ON c.account_id = a.id
      WHERE a.id = $1::uuid AND a.provider = $5 AND a.config ? $3 AND a.config->>$3 <> $4`,
    [accountId, PROVIDER_USER_ID, OAUTH_CLIENT_ID, newClientId, p.id],
  );
  const row = r.rows[0];
  if (row === undefined) return false;
  return queueSwitched(tx, p, row, row);
}

/**
 * A renewal by `issuedBy` that the account no longer takes, because a
 * reconnect pinned it to another app meanwhile: the renewed tokens belong to
 * the old app's grant, which the reconnect ended, so they join the queue
 * instead of being dropped (a provider that rotates refresh tokens would
 * otherwise leave them live). True when queued.
 */
export async function queueRenewedUnderOldApp(
  engine: Engine,
  kek: Kek,
  accountId: string,
  tokens: Record<string, string>,
  issuedBy: string,
  providers: ProviderRegistry = builtinProviders(),
): Promise<boolean> {
  // scope: operator-only the sync worker hands a renewal its account no longer takes to the queue
  const prov = (await engine.query<{ provider: string }>(`SELECT provider FROM connector_accounts WHERE id = $1::uuid`, [accountId])).rows[0];
  const p = prov === undefined ? null : providers.get(prov.provider);
  if (prov === undefined || !canRevoke(p)) return false;
  return engine.transaction(async (tx) => {
    // As a reconnect (persistGrant): the grant lock, then the account row.
    if (p!.combinedGrants === true || p!.tokenPerIdentity === true) {
      await tx.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [grantLockKey(p!.id)]);
    }
    const r = await tx.query<SwitchedRow>(
      // scope: operator-only the sync worker hands a renewal its account no longer takes to the queue
      `SELECT id::text AS id, provider, member_id, config->>$2 AS user_id, $4::text AS client_id
         FROM connector_accounts
        WHERE id = $1::uuid AND config ? $3 AND config->>$3 <> $4
        FOR UPDATE`,
      [accountId, PROVIDER_USER_ID, OAUTH_CLIENT_ID, issuedBy],
    );
    const row = r.rows[0];
    if (row === undefined) return false;
    return queueSwitched(tx, p!, row, seal(kek, JSON.stringify(tokens), credentialAad(accountId, row.provider, kek.id)));
  });
}

export interface RevokeDeps {
  engine: Engine;
  /** Every key the sealed rows may be under (the current one first). */
  keys: readonly Kek[];
  providers: ProviderRegistry;
  fetch?: FetchFn;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface RevokeRun {
  revoked: number;
  /** Rows of one provider user already ended by another row's revoke, or whose token was already dead. */
  ended: number;
  retrying: number;
  failed: number;
}

interface PendingRow {
  id: string;
  account_id: string;
  provider: string;
  provider_user_id: string | null;
  oauth_client_id: string | null;
  kek_id: string;
  nonce: string;
  ciphertext: string;
  created_at: Date | string;
}

/**
 * Revoke what is due. Rows of one provider user (or of one account when the
 * user is unknown) under one OAuth app are one grant: each account's refresh lock is taken, the
 * group is read again under it (so a renewal that landed meanwhile is in it),
 * and its tokens are tried newest first until the provider confirms one. A
 * busy lock leaves the group for the next run. Queues the next run while rows
 * stay pending.
 */
export async function runRevocations(deps: RevokeDeps): Promise<RevokeRun> {
  const now = deps.now ?? Date.now;
  const run: RevokeRun = { revoked: 0, ended: 0, retrying: 0, failed: 0 };
  // The earliest the next run may start: at once, or after a wait when the queue could not be read.
  let earliest = 0;
  try {
    const due = (await deps.engine.query<{ provider: string; grp: string }>(
      // scope: operator-only the revoke job reads the queue the operator's reconnects wrote
      `SELECT DISTINCT provider, ${GRANT_SQL} AS grp
         FROM connector_revocations WHERE state = 'pending' AND next_at <= $1 ORDER BY 1, 2 LIMIT $2`,
      [new Date(now()).toISOString(), BATCH],
    )).rows;
    for (const g of due) {
      try {
        await revokeGroup(deps, g.provider, g.grp, run, now);
      } catch (e) {
        // One group's error never stops the others; it is tried again after a wait. Codes only, never a token.
        console.warn(`[connectors] revocations: ${g.provider} revoke run failed (${e instanceof Error ? e.name : "error"}); trying again later`);
        await deps.engine.query(
          `UPDATE connector_revocations SET next_at = $3, updated_at = NOW()
            WHERE state = 'pending' AND provider = $1 AND ${GRANT_SQL} = $2`,
          [g.provider, g.grp, new Date(now() + RETRY_MS[1]!).toISOString()],
        ).catch(() => undefined);
      }
    }
  } catch (e) {
    console.warn(`[connectors] revocations: could not read the queue (${e instanceof Error ? e.name : "error"}); trying again later`);
    earliest = now() + RETRY_MS[1]!;
  } finally {
    // Whatever happened above, pending work always has a later run.
    const next = await deps.engine.query<{ at: Date | string | null }>(
      `SELECT min(next_at) AS at FROM connector_revocations WHERE state = 'pending'`,
    ).catch(() => ({ rows: [{ at: new Date(now() + RETRY_MS[1]!) }] }));
    const at = next.rows[0]?.at ?? null;
    if (at !== null) await scheduleRun(deps.engine, new Date(Math.max(Date.parse(String(at instanceof Date ? at.toISOString() : at)), now(), earliest)), { after: now() });
  }
  if (run.revoked + run.ended + run.retrying + run.failed > 0) {
    console.log(`[connectors] revocations: ${run.revoked} revoked, ${run.ended} already ended, ${run.retrying} retrying, ${run.failed} failed`);
  }
  return run;
}

async function groupRows(engine: Pick<Engine, "query">, provider: string, grp: string): Promise<PendingRow[]> {
  return (await engine.query<PendingRow>(
    // scope: operator-only the revoke job reads the queue the operator's reconnects wrote
    `SELECT id::text AS id, account_id::text AS account_id, provider, provider_user_id, oauth_client_id, kek_id, nonce, ciphertext, created_at
       FROM connector_revocations
      WHERE state = 'pending' AND provider = $1 AND ${GRANT_SQL} = $2
      ORDER BY id DESC`,
    [provider, grp],
  )).rows;
}

async function revokeGroup(deps: RevokeDeps, provider: string, grp: string, run: RevokeRun, now: () => number): Promise<void> {
  const accounts = [...new Set((await groupRows(deps.engine, provider, grp)).map((r) => r.account_id))].sort();
  const holder = `revoke:${crypto.randomUUID()}`;
  const held: string[] = [];
  try {
    for (const a of accounts) {
      if (!(await acquireWorkerLock(deps.engine, refreshLockId(a), holder, LOCK_TTL_SEC))) return;
      held.push(a);
    }
    await deps.engine.transaction(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [grantLockKey(provider)]);
      const rows = await groupRows(tx, provider, grp);
      if (rows.length === 0) return;
      const ids = rows.map((r) => r.id);
      const p = deps.providers.get(provider);
      // Checked again now: an account of the same grant connected since it was queued would lose its access too.
      const shared = p === null ? null : await sharedOutside(tx, p, rows[0]!.provider_user_id, rows[0]!.oauth_client_id, []);
      if (shared !== null) {
        await tx.query(
          `UPDATE connector_revocations SET decision = 'manual', manual_reason = $2, state = 'manual', kek_id = NULL, nonce = NULL,
                  ciphertext = NULL, updated_at = NOW()
            WHERE id::text = ANY($1::text[]) AND state = 'pending'`,
          [ids, shared],
        );
        run.ended += rows.length;
        return;
      }
      const outcome = p === null ? "failed" as const : await tryTokens({ ...deps, engine: tx }, p, rows);
      // The locks must still be ours: a refresh may otherwise have rotated a token after it was read.
      for (const a of held) if (!(await heartbeatWorkerLock(tx, refreshLockId(a), holder))) return;
      if (outcome === "revoked" || outcome === "invalid") {
        await tx.query(
          `UPDATE connector_revocations SET state = 'done', kek_id = NULL, nonce = NULL, ciphertext = NULL, last_error = NULL,
                  attempts = attempts + 1, updated_at = NOW()
            WHERE id::text = ANY($1::text[]) AND state = 'pending'`,
          [ids],
        );
        if (outcome === "revoked") { run.revoked++; run.ended += rows.length - 1; } else run.ended += rows.length;
        return;
      }
      const code = outcome === "no_key" ? "key_missing" : outcome === "no_client" ? "no_client" : "provider_refused";
      for (const r of rows) {
        const age = now() - Date.parse(r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at));
        if (age >= REVOKE_GIVE_UP_MS) {
          await tx.query(
            `UPDATE connector_revocations SET state = 'failed', kek_id = NULL, nonce = NULL, ciphertext = NULL, last_error = $2,
                    attempts = attempts + 1, updated_at = NOW()
              WHERE id = $1::bigint AND state = 'pending'`,
            [r.id, code],
          );
          run.failed++;
        } else {
          const attempts = await tx.query<{ attempts: number }>(
            `UPDATE connector_revocations SET attempts = attempts + 1, last_error = $2, updated_at = NOW() WHERE id = $1::bigint RETURNING attempts`,
            [r.id, code],
          );
          const n = Number(attempts.rows[0]?.attempts ?? 1);
          const wait = RETRY_MS[Math.min(n - 1, RETRY_MS.length - 1)]!;
          // The last attempt falls on the give-up time, so a row fails 24 hours after it was queued, not a wait later.
          const at = Math.min(now() + wait, now() - age + REVOKE_GIVE_UP_MS);
          await tx.query(`UPDATE connector_revocations SET next_at = $2 WHERE id = $1::bigint`, [r.id, new Date(at).toISOString()]);
          run.retrying++;
        }
      }
    });
  } finally {
    for (const a of held) await releaseWorkerLock(deps.engine, refreshLockId(a), holder).catch(() => undefined);
  }
}

/**
 * The group's tokens, newest first, until one revoke is confirmed; dead ones
 * are passed over. A token another app than the current one issued (an app
 * switch's) is sent alone: the current app's credentials are not its own.
 */
async function tryTokens(deps: RevokeDeps, p: ConnectorProvider, rows: readonly PendingRow[]): Promise<"revoked" | "invalid" | "failed" | "no_key" | "no_client"> {
  if (deps.keys.length === 0) return "no_key";
  const fetch = deps.fetch ?? (globalThis.fetch as FetchFn);
  let client: { clientId: string; clientSecret: string } | null = null;
  if (p.revoke === undefined) {
    try {
      client = await resolveClient({ engine: deps.engine, kek: deps.keys[0]!, providers: deps.providers, ...(deps.env ? { env: deps.env } : {}) }, deps.keys[0]!, p.id);
    } catch {
      client = null;
    }
  }
  let opened = false;
  let noClient = false;
  for (const r of rows) {
    let tokens: { access_token?: string; refresh_token?: string };
    try {
      tokens = JSON.parse(unseal(deps.keys, r, credentialAad(r.account_id, r.provider, r.kek_id))) as typeof tokens;
    } catch {
      continue;
    }
    opened = true;
    const token = p.revokeWith === "access_token" ? tokens.access_token : tokens.refresh_token ?? tokens.access_token;
    if (typeof token !== "string" || token === "") continue;
    const tokenOnly = p.revoke === undefined && r.oauth_client_id !== null && r.oauth_client_id !== client?.clientId;
    if (p.revoke === undefined && !tokenOnly && client === null) {
      noClient = true;
      continue;
    }
    const outcome = await revokeOutcome(p, fetch, token, tokenOnly ? null : client, { tokenOnly });
    if (outcome === "revoked") return "revoked";
    if (outcome === "failed") return "failed";
  }
  if (!opened) return "no_key";
  return noClient ? "no_client" : "invalid";
}

/**
 * Rows left for the owner: failed revokes and manual to-dos not yet cleared,
 * of a reconnect through another OAuth app (or left by a Memrain Pro brain).
 */
export interface OpenRevocation {
  id: string;
  provider: string;
  member_id: string | null;
  /** The OAuth app that issued the token (not a secret), so the owner knows which app to remove; null when unknown. */
  oauth_client_id: string | null;
  reason: "member_offboarded" | "app_switched";
  state: "failed" | "manual";
  manual_reason: ManualReason | null;
  last_error: string | null;
  step: string;
  created_at: string;
}

export async function openRevocations(engine: Pick<Engine, "query">): Promise<OpenRevocation[]> {
  const r = await engine.query<Omit<OpenRevocation, "step" | "created_at"> & { created_at: Date | string }>(
    // scope: operator-only the owner's to-dos of the revoke queue
    `SELECT id::text AS id, provider, member_id, oauth_client_id, reason, state, manual_reason, last_error, created_at
       FROM connector_revocations
      WHERE state IN ('failed', 'manual') AND cleared_at IS NULL
      ORDER BY id`,
  );
  return r.rows.map((row) => ({
    ...row,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    step: row.reason === "app_switched" ? switchedStep(row.provider, row.state, row.manual_reason)
      : `Memrain could not end this ${providerName(row.provider)} access itself; remove Memrain in the account's ${providerName(row.provider)} security settings.`,
  }));
}

/** What the owner does about the grant an OAuth app held before a reconnect moved the account to another app. */
function switchedStep(provider: string, state: "failed" | "manual", reason: ManualReason | null): string {
  const name = providerName(provider);
  if (reason === "no_revoke_api") {
    return `This ${name} account was reconnected through another OAuth app. Memrain cannot end the old app's access at ${name}; `
      + `remove the old app in the account's ${name} settings, or delete the old app itself once no account uses it.`;
  }
  return state === "failed"
    ? `This ${name} account was reconnected through another OAuth app. Memrain could not end the old app's access and deleted its copy of the token; `
      + `remove the old app in the account's ${name} security settings.`
    : `This ${name} account was reconnected through another OAuth app. Memrain cannot yet tell whether another connected account uses the old app's access, `
      + `so it left it in place; remove the old app in the account's ${name} security settings once no account uses it.`;
}

/** Mark an open to-do or failure done; its notification closes. False when no such open row exists. */
export async function clearRevocation(engine: Pick<Engine, "query">, id: string): Promise<boolean> {
  if (!/^\d{1,18}$/.test(id)) return false;
  const r = await engine.query(
    `UPDATE connector_revocations SET cleared_at = NOW(), updated_at = NOW()
      WHERE id = $1::bigint AND state IN ('failed', 'manual') AND cleared_at IS NULL RETURNING id`,
    [id],
  );
  return r.rows.length > 0;
}

/** Counts for doctor: rows still pending past their due time, failed and manual ones not cleared. */
export async function revocationCounts(engine: Pick<Engine, "query">, now = new Date()): Promise<{ overdue: number; failed: number; manual: number }> {
  const r = await engine.query<{ overdue: number | string; failed: number | string; manual: number | string }>(
    // scope: operator-only doctor counts the queue, never reads a token
    `SELECT count(*) FILTER (WHERE state = 'pending' AND next_at < $1::timestamptz - interval '1 hour') AS overdue,
            count(*) FILTER (WHERE state = 'failed' AND cleared_at IS NULL) AS failed,
            count(*) FILTER (WHERE state = 'manual' AND cleared_at IS NULL) AS manual
       FROM connector_revocations`,
    [now.toISOString()],
  );
  const row = r.rows[0];
  return { overdue: Number(row?.overdue ?? 0), failed: Number(row?.failed ?? 0), manual: Number(row?.manual ?? 0) };
}

/**
 * Accept the `connector_revoke` job in this process, and queue a run at boot
 * when revocations are pending (a run that died, or a process that was down
 * when one was due). Each run queues the next while rows stay pending; it
 * runs whether or not scheduled daemons are on, since it only finishes what
 * a reconnect started.
 */
export function registerConnectorRevoke(engine: Engine, opts: { env?: NodeJS.ProcessEnv; fetch?: FetchFn; providers?: ProviderRegistry } = {}): void {
  const env = opts.env ?? process.env;
  const deps = (): RevokeDeps => {
    const kek = loadKek(env).kek;
    return {
      engine, keys: kek === null ? [] : [kek], providers: opts.providers ?? builtinProviders(), env,
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
    };
  };
  registerHandler(CONNECTOR_REVOKE_JOB_KIND, async () => ({ ...await runRevocations(deps()) }));
  void (async () => {
    // scope: operator-only boot checks whether the queue the operator's reconnects wrote has work left
    const pending = await engine.query(`SELECT 1 FROM connector_revocations WHERE state = 'pending' LIMIT 1`);
    if (pending.rows.length > 0) await scheduleRun(engine, new Date(), { fresh: true });
  })().catch((e: unknown) => console.warn(`[connectors] revocations: could not check the queue at boot (${e instanceof Error ? e.name : "error"})`));
}

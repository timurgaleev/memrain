/**
 * What each connector account is doing, for `connectors status`, doctor
 * connector-health and the Connections page: its state, last clean sync, the
 * outcome of its last run and whether it waits on a reconnect.
 *
 * The last run is kept in `recipe_state` under `connector-account:<id>`
 * (outside the `connector:` prefix the recipe connectors use, so the recipe
 * listing never mistakes it for one). It holds the run's status, stop reason,
 * HTTP status, counts and its printable error, never a token or an address.
 *
 * Grant expiry. While a Google OAuth app is External and in "Testing", Google
 * ends a refresh token 7 days after consent when the grant holds anything
 * beyond openid, email and profile (developers.google.com/identity/protocols/
 * oauth2, "Refresh token expiration"). Nothing in the token response says
 * whether the app is in Testing, so the reading is inferred: the clock starts
 * at the last consent (the credential's created_at, reset by every reconnect),
 * a grant that is still syncing well after the limit proves the app is not in
 * Testing and is left alone, and a refusal first seen within a few days of the
 * limit is named as the likely cause.
 *
 * The limit is fixed when a grant is issued, so that proof covers the app and
 * not only the account: every grant the same OAuth client issued at or after
 * the proven one gets no advance warning either. It is a guess, since a
 * Workspace can trust an app for its own users only and a published app can go
 * back to Testing, so it never hides the cause of a grant that did stop, and
 * such a lapse, seen near the limit, ends it: only a grant issued after the
 * lapsed one proves the app again. Proof and lapse are kept in `recipe_state` under
 * `connector-app:<provider>` and `connector-app:<provider>:lapsed` by client
 * id, so they outlive a reconnect or removal of the account that gave them, and
 * a replaced app starts from nothing.
 */
import type { Engine } from "../engine/interface.ts";
import { getRecipeState, setRecipeState } from "../recipe-state.ts";
import { listAccounts, listAccountsPage, type AccountPage, type ConnectorAccount, type ConnectorAccountStatus } from "./accounts.ts";
import { CONTACTS_CONFIRMED, GOOGLE_CONTACTS_SERVICE } from "./google/contacts.ts";
import { OUTLOOK_CONTACTS_SERVICE } from "./microsoft/contacts.ts";
import { OAUTH_CLIENT_ID } from "./model.ts";
import { HELD_FOR_OWNER, HELD_KINDS, listOpenNotices } from "./sync-store.ts";
import type { SyncRunResult, SyncStopReason } from "./sync-engine.ts";

export const ACCOUNT_RUN_RECIPE_PREFIX = "connector-account:";
const LAST_RUN_KEY = "last_run";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const MAX_ERROR = 300;

/** Days before its end date a pasted key is reported, for the providers that name one; an OAuth credential's date is its access token's hour. */
const KEY_WARN_DAYS: Readonly<Record<string, number>> = { github: 14 };
/**
 * Days a Microsoft refresh token lives unused (learn.microsoft.com/entra/identity-platform/refresh-tokens), and how
 * long before that end it is reported. Every sync renews it, so only an account that does not sync gets near.
 */
const IDLE_GRANT_DAYS = 90;
const IDLE_WARN_DAYS = 15;
/** Run outcomes that prove the run got an access token, so the grant was used (admin/src/lib/automation.ts USED_RUNS). */
const USED_RUNS = ["success", "nothing_new", "partial", "forbidden"];
/** Days a provider's test-mode grant lasts after consent. */
export const TEST_MODE_GRANT_DAYS: Readonly<Record<string, number>> = { google: 7 };
/** From this many days after consent a test-mode grant is about to end: re-consent now. */
export const GRANT_WARN_DAYS = 5;
/** A refusal this many days or more after consent is put down to the test-mode limit. */
export const GRANT_LAPSE_MIN_DAYS = 6;
/** An access token issued just before the limit still works for up to an hour after it. */
const SURVIVAL_MARGIN_MS = 2 * HOUR_MS;
/** A refusal first seen later than this after the limit says nothing about it: the grant may have ended for any reason since. */
const APP_LAPSE_GRACE_DAYS = 2;
/** `recipe_state` recipe of the app proofs: `connector-app:<provider>`, keyed by OAuth client id. The value is a consent time. */
const APP_PROOF_PREFIX = "connector-app:";
/** Appended to it: the newest grant of the app that stopped at the limit. */
const APP_LAPSED_SUFFIX = ":lapsed";
/** Accounts with the app that issued their grant. Reads TEST_MODE_GRANT_DAYS as $1 (providers) and $2 (days). */
const APP_GRANTS = `FROM unnest($1::text[], $2::int[]) AS m(provider, days)
       JOIN connector_accounts a ON a.provider = m.provider AND a.config->>'${OAUTH_CLIENT_ID}' IS NOT NULL
       JOIN connector_credentials c ON c.account_id = a.id`;
/** The grant outlived the test-mode limit. */
const OUTLIVED = `COALESCE(a.last_success_at > c.created_at + m.days * INTERVAL '1 day' + INTERVAL '${SURVIVAL_MARGIN_MS / HOUR_MS} hours', false)`;
/** A grant of the app issued at or after `since` stopped at the limit, so one from `since` proves nothing. */
const lapsedSince = (recipe: string, clientId: string, since: string) => `EXISTS (
       SELECT 1 FROM recipe_state l WHERE l.recipe_id = ${recipe} || '${APP_LAPSED_SUFFIX}' AND l.key = ${clientId}
          AND (l.value #>> '{}')::timestamptz >= ${since})`;
const testModeParams = (): [string[], number[]] => [Object.keys(TEST_MODE_GRANT_DAYS), Object.values(TEST_MODE_GRANT_DAYS)];
/** Past the limit with no proof either way, the reading says nothing rather than guess. */
const UPCOMING_GRACE_MS = DAY_MS;

export interface AccountRunRecord {
  status: SyncRunResult["status"];
  stop_reason: SyncStopReason | null;
  /** ISO time the run was recorded. */
  at: string;
  http_status: number | null;
  /** The run's printable error (status codes and classes, tokens scrubbed). */
  error: string | null;
  items: number;
  pages_written: number;
  items_failed: number;
  /** Absent from a run recorded before these were kept. */
  pages_unchanged?: number;
  items_held?: number;
  items_skipped?: number;
  deletions_applied?: number;
  deletions_held?: number;
  /** On a run that found the item cap already spent and took nothing: how the last run that did take part ended. */
  capped_after?: SyncStopReason | null;
}

/** What a run did, in a few words: "12 items, 3 written, 6 unchanged, 1 failed, 2 held". */
export function runCountsText(run: AccountRunRecord): string {
  const parts = [`${run.items} items`, `${run.pages_written} written`];
  const more: Array<[number | undefined, string]> = [
    [run.pages_unchanged, "unchanged"],
    [run.items_failed, "failed"],
    [run.items_held, "held"],
    [run.items_skipped, "skipped"],
    [run.deletions_applied, "deletion(s) applied"],
    [run.deletions_held, "held back from deletion"],
  ];
  for (const [n, what] of more) if (n !== undefined && n > 0) parts.push(`${n} ${what}`);
  return parts.join(", ");
}

export function accountRunRecipeId(accountId: string): string {
  return `${ACCOUNT_RUN_RECIPE_PREFIX}${accountId}`;
}

export async function recordAccountRun(engine: Engine, accountId: string, result: SyncRunResult, at: Date = new Date()): Promise<void> {
  const record: AccountRunRecord = {
    status: result.status,
    stop_reason: result.stop_reason,
    at: at.toISOString(),
    http_status: result.http_status,
    error: result.error === null ? null : result.error.slice(0, MAX_ERROR),
    items: result.counts.items,
    pages_written: result.counts.pages_written,
    items_failed: result.counts.items_failed,
    pages_unchanged: result.counts.pages_unchanged,
    items_held: result.counts.items_held,
    items_skipped: result.counts.items_skipped,
    deletions_applied: result.counts.deletions_applied,
    deletions_held: result.counts.deletions_held,
  };
  if (record.stop_reason === "item_cap_reached" && record.items === 0) {
    // Such a run never asks the provider, so it must not wipe out that the one before it failed. In one statement:
    // it holds no account lock, so a run that did ask may be recording its own end right now.
    await engine.query(
      `INSERT INTO recipe_state (recipe_id, key, value, updated_at) VALUES ($1, $2, $3::text::jsonb, NOW())
       ON CONFLICT (recipe_id, key) DO UPDATE SET updated_at = NOW(), value = EXCLUDED.value || CASE
         WHEN recipe_state.value->>'stop_reason' = 'item_cap_reached' AND recipe_state.value->>'items' = '0'
           THEN CASE WHEN recipe_state.value->'capped_after' IS NULL THEN '{}'::jsonb
                     ELSE jsonb_build_object('capped_after', recipe_state.value->'capped_after') END
         WHEN recipe_state.value->'stop_reason' IS NULL THEN '{}'::jsonb
         ELSE jsonb_build_object('capped_after', recipe_state.value->'stop_reason') END`,
      [accountRunRecipeId(accountId), LAST_RUN_KEY, JSON.stringify(record)],
    );
  } else {
    await setRecipeState(engine, accountRunRecipeId(accountId), LAST_RUN_KEY, record);
  }
  if (result.stop_reason === "needs_reconnect") {
    await engine.query(
      `INSERT INTO recipe_state (recipe_id, key, value, updated_at)
       SELECT '${APP_PROOF_PREFIX}' || a.provider || '${APP_LAPSED_SUFFIX}', a.config->>'${OAUTH_CLIENT_ID}', to_jsonb(c.created_at), NOW()
         ${APP_GRANTS}
        WHERE a.id = $3 AND NOT ${OUTLIVED} AND $4::timestamptz >= c.created_at + INTERVAL '${GRANT_LAPSE_MIN_DAYS} days'
          AND $4::timestamptz <= c.created_at + (m.days + ${APP_LAPSE_GRACE_DAYS}) * INTERVAL '1 day'
       ON CONFLICT (recipe_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
        WHERE (EXCLUDED.value #>> '{}')::timestamptz > (recipe_state.value #>> '{}')::timestamptz`,
      [...testModeParams(), accountId, at.toISOString()],
    );
  }
  await engine.query(
    `INSERT INTO recipe_state (recipe_id, key, value, updated_at)
     SELECT '${APP_PROOF_PREFIX}' || a.provider, a.config->>'${OAUTH_CLIENT_ID}', to_jsonb(c.created_at), NOW()
       ${APP_GRANTS}
      WHERE a.id = $3 AND ${OUTLIVED} AND NOT ${lapsedSince(`'${APP_PROOF_PREFIX}' || a.provider`, `a.config->>'${OAUTH_CLIENT_ID}'`, "c.created_at")}
     ON CONFLICT (recipe_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
      WHERE (EXCLUDED.value #>> '{}')::timestamptz < (recipe_state.value #>> '{}')::timestamptz
         OR ${lapsedSince("recipe_state.recipe_id", "recipe_state.key", "(recipe_state.value #>> '{}')::timestamptz")}`,
    [...testModeParams(), accountId],
  );
}

const appKey = (provider: string, clientId: string) => `${provider} ${clientId}`;

/** Per app, the consent time of its earliest grant known to have outlived the test-mode limit since its last lapse: kept, or read now. */
async function provenApps(engine: Engine): Promise<Map<string, string>> {
  const r = await engine.query<{ provider: string; client_id: string; since: Date | string }>(
    // scope: operator-only which app outlived the limit, never whose account it was
    `SELECT provider, client_id, min(since) AS since FROM (
       SELECT a.provider, a.config->>'${OAUTH_CLIENT_ID}' AS client_id, c.created_at AS since ${APP_GRANTS} WHERE ${OUTLIVED}
       UNION ALL
       SELECT m.provider, s.key, (s.value #>> '{}')::timestamptz
         FROM unnest($1::text[]) AS m(provider) JOIN recipe_state s ON s.recipe_id = '${APP_PROOF_PREFIX}' || m.provider
     ) proof
      WHERE NOT ${lapsedSince(`'${APP_PROOF_PREFIX}' || proof.provider`, "proof.client_id", "proof.since")}
      GROUP BY provider, client_id`,
    testModeParams(),
  );
  return new Map(r.rows.map((p) => [appKey(p.provider, p.client_id), new Date(p.since).toISOString()]));
}

export async function readAccountRun(engine: Engine, accountId: string): Promise<AccountRunRecord | null> {
  return getRecipeState<AccountRunRecord>(engine, accountRunRecipeId(accountId), LAST_RUN_KEY);
}

/** Why a run stopped that is a failure, not a cap, a pause or work left for later. */
const FAILED_STOPS: ReadonlySet<SyncStopReason> = new Set([
  "credentials_unavailable", "client_rejected", "forbidden", "fetch_failed", "source_outage", "items_failed", "deletions_failed", "listing_stalled", "run_failed",
]);

/**
 * The accounts that wait for the owner, as a condition on `connector_accounts a`
 * with its parameters numbered from `from`: one to reconnect, one in error,
 * held items or deletions (a folder change to confirm among them), contacts that wait for their first look, or a sync
 * whose last run failed with none finished clean for a day (one refused
 * request between good runs is no failing sync). The page's own rule
 * (admin/src/lib/automation.ts accountView).
 */
function needsOwner(from: number, now: number): { sql: string; params: unknown[] } {
  return {
    sql: `(a.status IN ('needs_reconnect', 'error')
      OR EXISTS (SELECT 1 FROM connector_items i WHERE i.account_id = a.id AND (${HELD_FOR_OWNER} OR (${HELD_KINDS.scope})))
      OR (a.status = 'active' AND a.member_id IS NULL AND a.config->>'${CONTACTS_CONFIRMED}' IS DISTINCT FROM 'true'
          AND ((a.provider = 'google' AND '${GOOGLE_CONTACTS_SERVICE}' = ANY(a.services))
            OR (a.provider = 'microsoft' AND '${OUTLOOK_CONTACTS_SERVICE}' = ANY(a.services))))
      OR (a.status = 'active' AND a.enabled AND (a.last_success_at IS NULL OR a.last_success_at < $${from}::timestamptz)
          AND EXISTS (SELECT 1 FROM recipe_state r WHERE r.recipe_id = '${ACCOUNT_RUN_RECIPE_PREFIX}' || a.id::text
                       AND r.key = '${LAST_RUN_KEY}' AND r.value->>'stop_reason' = ANY($${from + 1}::text[]))))`,
    params: [new Date(now - DAY_MS).toISOString(), [...FAILED_STOPS]],
  };
}

/** One page of the accounts that wait for the owner, in the order of the whole list. */
export async function listAccountsNeedingOwner(engine: Engine, opts: { limit: number; cursor?: string | null }, now: number = Date.now()): Promise<AccountPage> {
  return listAccountsPage(engine, { ...opts, only: needsOwner(6, now) });
}

export async function countAccountsNeedingOwner(engine: Engine, now: number = Date.now()): Promise<number> {
  const c = needsOwner(1, now);
  // scope: operator-only how many accounts wait for the owner, for the admin connectors page
  const r = await engine.query<{ n: number | string }>(`SELECT COUNT(*)::int AS n FROM connector_accounts a WHERE ${c.sql}`, c.params);
  return Number(r.rows[0]!.n);
}

export async function forgetAccountRun(engine: Engine, accountId: string): Promise<void> {
  await engine.query(`DELETE FROM recipe_state WHERE recipe_id = $1`, [accountRunRecipeId(accountId)]);
}

export interface GrantExpiry {
  /** The last consent: when the current grant was issued. */
  granted_at: string;
  /** When the provider's test-mode limit would end it. */
  expires_at: string;
  days: number;
  /** `upcoming`: still running; `lapsed`: the account went to needs_reconnect, likely because of the limit. */
  state: "upcoming" | "lapsed";
  /** An upcoming end GRANT_WARN_DAYS or more after consent. */
  due_soon: boolean;
}

export interface GrantExpiryInput {
  provider: string;
  status: ConnectorAccountStatus;
  last_success_at: string | null;
  /** When the account started waiting on a reconnect, if it is. */
  reconnect_since: string | null;
}

/** `provenSince`: the consent of a grant of the same app that outlived the limit, if there is one. It silences the advance warning only. */
export function grantExpiry(a: GrantExpiryInput, grantedAt: string | null, now: number, provenSince: string | null = null): GrantExpiry | null {
  const days = TEST_MODE_GRANT_DAYS[a.provider];
  const granted = grantedAt === null ? Number.NaN : Date.parse(grantedAt);
  if (days === undefined || !Number.isFinite(granted)) return null;
  const expires = granted + days * DAY_MS;
  const lastSuccess = a.last_success_at === null ? Number.NaN : Date.parse(a.last_success_at);
  // A clean sync after the limit means the grant outlived it: not a test-mode app.
  if (Number.isFinite(lastSuccess) && lastSuccess > expires + SURVIVAL_MARGIN_MS) return null;
  const base = { granted_at: new Date(granted).toISOString(), expires_at: new Date(expires).toISOString(), days };
  if (a.status === "active") {
    if (now > expires + UPCOMING_GRACE_MS) return null;
    if (provenSince !== null && granted >= Date.parse(provenSince)) return null;
    return { ...base, state: "upcoming", due_soon: now - granted >= GRANT_WARN_DAYS * DAY_MS };
  }
  if (a.status === "needs_reconnect") {
    const since = a.reconnect_since === null ? Number.NaN : Date.parse(a.reconnect_since);
    if (!Number.isFinite(since) || since - granted < GRANT_LAPSE_MIN_DAYS * DAY_MS || since - expires > APP_LAPSE_GRACE_DAYS * DAY_MS) return null;
    return { ...base, state: "lapsed", due_soon: false };
  }
  return null;
}

export type AccountState = "sync on" | "sync off" | "needs a reconnect" | "paused" | "disconnected" | "revoke failed" | "error";

export interface AccountStatus {
  id: string;
  provider: string;
  source_id: string;
  services: string[];
  account_label: string;
  status: ConnectorAccountStatus;
  status_reason: string | null;
  enabled: boolean;
  state: AccountState;
  last_success_at: string | null;
  last_run: AccountRunRecord | null;
  needs_reconnect: boolean;
  /** When it started waiting on a reconnect: the sync engine's notice, else the status change. */
  reconnect_since: string | null;
  grant_expiry: GrantExpiry | null;
  /** When the pasted key ends, once that is near or past; null otherwise. */
  key_ends_at: string | null;
  /** When the provider ends the sign-in because nothing used it, once that is near or past; null otherwise. */
  idle_ends_at: string | null;
}

export interface EndingAccess {
  id: string;
  source_id: string;
  status: ConnectorAccountStatus;
  /** ISO time it ends, or ended. */
  ends_at: string;
  /** `unused`: a Microsoft sign-in nothing renewed; `key`: a pasted key with an end date of its own (GitHub). */
  why: "unused" | "key";
}

/** The accounts whose access ends soon, or has ended, though nothing at the provider refused it yet, in SQL; `and` narrows them. */
// scope: operator-only the owner's notices and doctor date every account
const endingSql = (and = ""): string => `SELECT id, source_id, status, why, ends_at FROM (
       SELECT a.id::text AS id, a.source_id, a.status, 'unused' AS why,
              GREATEST(c.created_at, a.last_success_at,
                       (SELECT CASE WHEN run->>'at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}' THEN (run->>'at')::timestamptz END FROM (
                         SELECT CASE WHEN r.value #>> '{}' LIKE '{%}' THEN (r.value #>> '{}')::jsonb END AS run FROM recipe_state r
                          WHERE r.recipe_id = '${ACCOUNT_RUN_RECIPE_PREFIX}' || a.id::text AND r.key = '${LAST_RUN_KEY}') last
                         WHERE run->>'status' = ANY($2::text[]))) + INTERVAL '${IDLE_GRANT_DAYS} days' AS ends_at,
              ${IDLE_WARN_DAYS} AS warn_days
         FROM connector_accounts a JOIN connector_credentials c ON c.account_id = a.id WHERE a.provider = 'microsoft'
       UNION ALL
       SELECT a.id::text, a.source_id, a.status, 'key', c.expires_at, k.days
         FROM unnest($3::text[], $4::int[]) AS k(provider, days)
         JOIN connector_accounts a ON a.provider = k.provider JOIN connector_credentials c ON c.account_id = a.id
     ) t
      WHERE status <> 'revoked' AND ends_at <= $1::text::timestamptz + warn_days * INTERVAL '1 day'${and}`;
const endingArgs = (now: number): unknown[] => [new Date(now).toISOString(), USED_RUNS, Object.keys(KEY_WARN_DAYS), Object.values(KEY_WARN_DAYS)];

/** All of them. */
export async function endingAccess(engine: Engine, now: number): Promise<EndingAccess[]> {
  const r = await engine.query<Omit<EndingAccess, "ends_at"> & { ends_at: Date | string }>(`${endingSql()} ORDER BY id`, endingArgs(now));
  return r.rows.map((row) => ({ ...row, ends_at: new Date(row.ends_at).toISOString() }));
}

function stateOf(a: ConnectorAccount, needsReconnect: boolean): AccountState {
  if (needsReconnect) return "needs a reconnect";
  if (a.status === "revoked") return "disconnected";
  if (a.status === "error") return a.status_reason === "revoke_failed" ? "revoke failed" : "error";
  if (a.status === "paused") return "paused";
  return a.enabled ? "sync on" : "sync off";
}

/** The last run of each account, in one read; an account that never ran is left out. */
export async function readAccountRuns(engine: Engine, accountIds: readonly string[]): Promise<Map<string, AccountRunRecord>> {
  if (accountIds.length === 0) return new Map();
  const r = await engine.query<{ recipe_id: string; value: AccountRunRecord | string }>(
    `SELECT recipe_id, value FROM recipe_state WHERE recipe_id = ANY($1::text[]) AND key = $2`,
    [accountIds.map(accountRunRecipeId), LAST_RUN_KEY],
  );
  const out = new Map<string, AccountRunRecord>();
  for (const row of r.rows) {
    const run = runRecord(row.value);
    if (run !== null) out.set(row.recipe_id.slice(ACCOUNT_RUN_RECIPE_PREFIX.length), run);
  }
  return out;
}

function runRecord(value: AccountRunRecord | string | null): AccountRunRecord | null {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as AccountRunRecord;
  } catch {
    return null;
  }
}

/** The last run of each account and, where that is near, when its access ends: both in one read. */
export async function readRunsAndEnds(
  engine: Engine, accountIds: readonly string[], now: number,
): Promise<{ runs: Map<string, AccountRunRecord>; ending: Map<string, Pick<EndingAccess, "why" | "ends_at">> }> {
  const runs = new Map<string, AccountRunRecord>();
  const ending = new Map<string, Pick<EndingAccess, "why" | "ends_at">>();
  if (accountIds.length === 0) return { runs, ending };
  const r = await engine.query<{ id: string; run: AccountRunRecord | string | null; why: EndingAccess["why"] | null; ends_at: Date | string | null }>(
    `SELECT x.id, r.value AS run, e.why, e.ends_at FROM unnest($5::text[]) AS x(id)
       LEFT JOIN recipe_state r ON r.recipe_id = '${ACCOUNT_RUN_RECIPE_PREFIX}' || x.id AND r.key = '${LAST_RUN_KEY}'
       LEFT JOIN (${endingSql(" AND id = ANY($5::text[])")}) e ON e.id = x.id`,
    [...endingArgs(now), [...accountIds]],
  );
  for (const row of r.rows) {
    const run = runRecord(row.run);
    if (run !== null) runs.set(row.id, run);
    if (row.why !== null && row.ends_at !== null) ending.set(row.id, { why: row.why, ends_at: new Date(row.ends_at).toISOString() });
  }
  return { runs, ending };
}

/**
 * Every account's status, or that of `only` (one page of them), in a fixed
 * number of reads either way. Operator surfaces only: it covers every source.
 */
export async function listAccountStatus(engine: Engine, now: number = Date.now(), only?: readonly ConnectorAccount[]): Promise<AccountStatus[]> {
  const accounts = only ?? await listAccounts(engine);
  if (accounts.length === 0) return [];
  const ids = accounts.map((a) => a.id);
  const notices = await listOpenNotices(engine);
  // scope: operator-only the status surfaces date every account's grant
  const grants = await engine.query<{ account_id: string; created_at: Date | string }>(
    `SELECT account_id::text AS account_id, created_at FROM connector_credentials WHERE account_id = ANY($1::uuid[])`,
    [ids],
  );
  const grantedAt = new Map(grants.rows.map((g) => [g.account_id, new Date(g.created_at).toISOString()]));
  const { runs, ending } = await readRunsAndEnds(engine, ids, now);
  const proven = await provenApps(engine);
  const out: AccountStatus[] = [];
  for (const a of accounts) {
    const notice = notices.find((n) => n.account_id === a.id && n.kind === "needs_reconnect");
    const needsReconnect = a.status === "needs_reconnect" || notice !== undefined;
    const clientId = a.config[OAUTH_CLIENT_ID];
    const ends = ending.get(a.id);
    const reconnectSince = !needsReconnect ? null : notice ? new Date(notice.created_at).toISOString() : a.updated_at;
    out.push({
      id: a.id,
      provider: a.provider,
      source_id: a.source_id,
      services: a.services,
      account_label: a.account_label,
      status: a.status,
      status_reason: a.status_reason,
      enabled: a.enabled,
      state: stateOf(a, needsReconnect),
      last_success_at: a.last_success_at,
      last_run: runs.get(a.id) ?? null,
      needs_reconnect: needsReconnect,
      reconnect_since: reconnectSince,
      grant_expiry: grantExpiry(
        { provider: a.provider, status: needsReconnect ? "needs_reconnect" : a.status, last_success_at: a.last_success_at, reconnect_since: reconnectSince },
        grantedAt.get(a.id) ?? null,
        now,
        typeof clientId === "string" ? proven.get(appKey(a.provider, clientId)) ?? null : null,
      ),
      key_ends_at: ends?.why === "key" ? ends.ends_at : null,
      idle_ends_at: ends?.why === "unused" ? ends.ends_at : null,
    });
  }
  return out;
}

/** One sentence on a pasted key that ends soon or has ended, for the CLI and doctor. */
export function keyEndText(endsAt: string, now: number): string {
  return `its token ${Date.parse(endsAt) > now ? "ends" : "ended"} on ${endsAt.slice(0, 10)}: make a new one at the provider and reconnect the account with it`;
}

/** One sentence on a sign-in that ends because nothing uses it, for the CLI and doctor. */
export function idleEndText(endsAt: string, now: number): string {
  return `Microsoft ends a sign-in unused for ${IDLE_GRANT_DAYS} days, so this one ${Date.parse(endsAt) > now ? "ends" : "likely ended"} around ${endsAt.slice(0, 10)}: turn sync on, or reconnect the account`;
}

/** One sentence on a test-mode grant, for the CLI, doctor and notifications. */
export function grantExpiryText(g: GrantExpiry): string {
  const day = g.expires_at.slice(0, 10);
  const limit = `Google ends a Testing-mode grant ${g.days} days after consent`;
  return g.state === "lapsed"
    ? `likely the ${g.days}-day Testing-mode limit (granted ${g.granted_at.slice(0, 10)}): reconnect, or publish the Google app to stop the weekly expiry`
    : `${limit}; if the Google app is in Testing this grant ends around ${day}: reconnect before then, or publish the app`;
}

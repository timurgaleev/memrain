/**
 * Connector accounts and their encrypted credentials. Every read and write of
 * `connector_accounts` and `connector_credentials` goes through here.
 *
 * Account rows carry no secret; a credential is a vault envelope bound to its
 * account id and provider, so it only ever opens for the account it was
 * written for. Decrypted tokens are handed to the caller and, when asked,
 * added to an echo dictionary so the secret scanner redacts them if a provider
 * ever reflects one back into synced text.
 */
import { randomUUID } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import type { EchoDictionary } from "../secret-scan.ts";
import { credentialAad, seal, unseal, type Kek } from "./vault.ts";
import { accountRef, OAUTH_CLIENT_ID, PROVIDER_USER_ID, REF_SCOPE, refScope } from "./model.ts";
import { retryHeldItems } from "./sync-store.ts";

export const CONNECTOR_ACCOUNT_STATUSES = ["active", "paused", "needs_reconnect", "revoked", "error"] as const;
export type ConnectorAccountStatus = (typeof CONNECTOR_ACCOUNT_STATUSES)[number];

const NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_LABEL = 320;
const MAX_PRINCIPAL = 200;
const MAX_REASON = 200;

export interface ConnectorAccount {
  id: string;
  source_id: string;
  provider: string;
  services: string[];
  principal_ref: string;
  /** The member that connected it; null for an account the operator connected. */
  member_id: string | null;
  account_label: string;
  status: ConnectorAccountStatus;
  status_reason: string | null;
  enabled: boolean;
  config: Record<string, unknown>;
  spend_cap_usd_daily: number;
  item_cap_daily: number;
  created_at: string;
  updated_at: string;
  last_success_at: string | null;
}

export interface CreateAccountInput {
  sourceId: string;
  provider: string;
  services: readonly string[];
  /** Who connected it: an admin session, PAT or member reference. */
  principalRef: string;
  /** Provider-side identity: the mailbox address or workspace name. */
  accountLabel: string;
  config?: Record<string, unknown>;
}

/** Thrown for input this module refuses before it reaches the database. */
export class ConnectorAccountError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConnectorAccountError";
  }
}

const ACCOUNT_COLS =
  "id, source_id, provider, services, principal_ref, member_id, account_label, status, status_reason, enabled, config, " +
  "spend_cap_usd_daily, item_cap_daily, created_at, updated_at, last_success_at";

type RawAccount = Omit<ConnectorAccount, "spend_cap_usd_daily" | "item_cap_daily" | "created_at" | "updated_at" | "last_success_at"> & {
  spend_cap_usd_daily: number | string;
  item_cap_daily: number | string;
  created_at: Date | string;
  updated_at: Date | string;
  last_success_at: Date | string | null;
};

function iso(v: Date | string | null): string | null {
  if (v === null || v === undefined) return null;
  return (v instanceof Date ? v : new Date(v)).toISOString();
}

function toAccount(r: RawAccount): ConnectorAccount {
  return {
    ...r,
    services: [...(r.services ?? [])],
    spend_cap_usd_daily: Number(r.spend_cap_usd_daily),
    item_cap_daily: Number(r.item_cap_daily),
    created_at: iso(r.created_at)!,
    updated_at: iso(r.updated_at)!,
    last_success_at: iso(r.last_success_at),
  };
}

export function assertConnectorName(value: string, what: string): void {
  if (!NAME_RE.test(value)) throw new ConnectorAccountError(`invalid ${what}: use lowercase letters, digits and _`);
}

/** Printable text of bounded length, with no control characters. */
export function cleanLabel(value: unknown, what: string, max: number): string {
  if (typeof value !== "string") throw new ConnectorAccountError(`invalid ${what}`);
  const text = value.trim();
  // eslint-disable-next-line no-control-regex
  if (text === "" || text.length > max || /[\u0000-\u001F\u007F]/.test(text)) {
    throw new ConnectorAccountError(`invalid ${what}`);
  }
  return text;
}

/** Store a new account. Run inside a transaction: the ref it takes is locked until that ends (needsOwnRef). */
export async function createAccount(engine: Engine, input: CreateAccountInput): Promise<ConnectorAccount> {
  assertConnectorName(input.provider, "provider");
  for (const s of input.services) assertConnectorName(s, "service");
  const label = cleanLabel(input.accountLabel, "account label", MAX_LABEL);
  const principal = cleanLabel(input.principalRef, "principal", MAX_PRINCIPAL);
  const config = { ...input.config };
  if (await needsOwnRef(engine, input.sourceId, input.provider, label)) config[REF_SCOPE] = input.sourceId;
  const r = await engine.query<RawAccount>(
    `INSERT INTO connector_accounts (id, source_id, provider, services, principal_ref, account_label, config)
     VALUES ($1, $2, $3, $4::text[], $5, $6, $7::text::jsonb)
     RETURNING ${ACCOUNT_COLS}`,
    [randomUUID(), input.sourceId, input.provider, [...new Set(input.services)], principal, label, JSON.stringify(config)],
  );
  return toAccount(r.rows[0]!);
}

/**
 * Whether a new account of `label` in `sourceId` needs a ref of its own
 * (model.ts REF_SCOPE): another source of the same kind holds connector pages
 * under the address's plain ref (an earlier account there, disconnected or
 * not; its pages keep their slugs and never change source), or this source
 * already holds pages under the scoped ref (an account here that had it, now
 * connected again), or another source of the kind has an account that will
 * write under the plain ref and this source has no page there yet. Every
 * other account keeps the plain ref it always had.
 */
async function needsOwnRef(engine: Engine, sourceId: string, provider: string, label: string): Promise<boolean> {
  const plain = accountRef(label, provider);
  // Of two connects of one ref at once, the second waits here until the first one's account is there to see.
  await engine.query(`SELECT pg_advisory_xact_lock(hashtext('conn-ref:' || $1))`, [plain]);
  // Every connector slug names its account ref second (`mail/<ref>/…`, `github/<ref>/…`): matching that segment in
  // the sources of this kind reads slugs through the source index, never a page's truth.
  const r = await engine.query(
    // scope: operator-only connecting asks whether any page holds the account's slugs, never what it holds
    `SELECT 1 FROM pages p
      WHERE (p.source_id IN (SELECT id FROM sources WHERE kind = (SELECT kind FROM sources WHERE id = $1) AND id <> $1)
             AND split_part(p.slug, '/', 2) = $2)
         OR (p.source_id = $1 AND split_part(p.slug, '/', 2) = $3)
      LIMIT 1`,
    [sourceId, plain, accountRef(label, provider, sourceId)],
  );
  if (r.rows.length > 0) return true;
  const others = await engine.query<Pick<ConnectorAccount, "provider" | "account_label" | "config">>(
    // scope: operator-only connecting asks whether another account writes under the ref, never what it holds
    `SELECT a.provider, a.account_label, a.config FROM connector_accounts a JOIN sources s ON s.id = a.source_id
      WHERE a.source_id <> $1 AND s.kind = (SELECT kind FROM sources WHERE id = $1) AND lower(btrim(a.account_label)) = lower(btrim($2))`,
    [sourceId, label],
  );
  return others.rows.some((o) => accountRef(o.account_label, o.provider, refScope(o.config)) === plain)
    && !(await holdsRef(engine, sourceId, plain));
}

/** Whether a page of `sourceId`, a deleted one included, was written under the account ref. A contact's slug does not show it, its truth does. */
async function holdsRef(engine: Engine, sourceId: string, ref: string): Promise<boolean> {
  return (await engine.query(
    `SELECT 1 FROM pages WHERE source_id = $1 AND (split_part(slug, '/', 2) = $2 OR compiled_truth->>'account' = $2) LIMIT 1`,
    [sourceId, ref],
  )).rows.length > 0;
}

/**
 * Give an account that is being reconnected a ref of its own when its plain
 * one is another source's too: every page such an account wrote was refused
 * and held, so the next run reads the held items again. One with a page under
 * its ref keeps it, so no page ever moves. Run inside the reconnect's
 * transaction: the locked row ends a sync that is writing under the old ref
 * (its settings changed), or waits for its write.
 */
export async function freeCollidingRef(tx: Engine, id: string, now: Date = new Date()): Promise<void> {
  const account = await getAccount(tx, id, true);
  if (account === null || refScope(account.config) !== undefined) return;
  const { source_id: sourceId, provider, account_label: label } = account;
  if (!(await needsOwnRef(tx, sourceId, provider, label)) || await holdsRef(tx, sourceId, accountRef(label, provider))) return;
  await setAccountConfig(tx, id, { [REF_SCOPE]: sourceId });
  await retryHeldItems(tx, id, now);
}

/** One account by its id; `lock` keeps its row from changing until the caller's transaction ends. */
export async function getAccount(engine: Engine, id: string, lock = false): Promise<ConnectorAccount | null> {
  // scope: operator-only the sync worker (account id from its own job) and operator routes; a member route lists by source
  const r = await engine.query<RawAccount>(`SELECT ${ACCOUNT_COLS} FROM connector_accounts WHERE id = $1${lock ? " FOR NO KEY UPDATE" : ""}`, [id]);
  return r.rows[0] ? toAccount(r.rows[0]) : null;
}

export async function findAccount(
  engine: Engine,
  sourceId: string,
  provider: string,
  accountLabel: string,
): Promise<ConnectorAccount | null> {
  const r = await engine.query<RawAccount>(
    `SELECT ${ACCOUNT_COLS} FROM connector_accounts WHERE source_id = $1 AND provider = $2 AND account_label = $3`,
    [sourceId, provider, accountLabel],
  );
  return r.rows[0] ? toAccount(r.rows[0]) : null;
}

/** The source's account of this provider pinned to the provider's id for the user or workspace, if any. */
export async function findAccountByUserId(engine: Engine, sourceId: string, provider: string, userId: string): Promise<ConnectorAccount | null> {
  // scope: operator-only connecting is an operator action on a named source
  const r = await engine.query<{ id: string }>(
    `SELECT id FROM connector_accounts WHERE source_id = $1 AND provider = $2 AND config->>$3 = $4 ORDER BY created_at LIMIT 1`,
    [sourceId, provider, PROVIDER_USER_ID, userId],
  );
  return r.rows[0] ? getAccount(engine, r.rows[0].id) : null;
}

export async function listAccounts(engine: Engine, opts: { sourceId?: string } = {}): Promise<ConnectorAccount[]> {
  const r = opts.sourceId === undefined
    // scope: operator-only the admin connectors page and doctor list every account; members pass sourceId
    ? await engine.query<RawAccount>(`SELECT ${ACCOUNT_COLS} FROM connector_accounts ORDER BY created_at, id`)
    : await engine.query<RawAccount>(
      `SELECT ${ACCOUNT_COLS} FROM connector_accounts WHERE source_id = $1 ORDER BY created_at, id`,
      [opts.sourceId],
    );
  return r.rows.map(toAccount);
}

/** A member's own accounts: connected by it, into a connector source it holds. */
export async function listMemberAccounts(engine: Engine, memberId: string): Promise<ConnectorAccount[]> {
  const r = await engine.query<RawAccount>(
    // scope: operator-only the member's own accounts, in the connector sources it holds
    `SELECT ${ACCOUNT_COLS} FROM connector_accounts a
      WHERE a.member_id = $1
        AND a.source_id IN (SELECT ms.source_id FROM member_sources ms WHERE ms.member_id = $1)
      ORDER BY a.created_at, a.id`,
    [memberId],
  );
  return r.rows.map(toAccount);
}

export interface AccountPage {
  accounts: ConnectorAccount[];
  /** Pass back as `cursor` for the next page; null on the last one. */
  next_cursor: string | null;
}

const ACCOUNT_CURSOR_RE = /^([01])\|(\d[0-9 :.+\-T]{9,40})\|([0-9a-f-]{36})$/;

function accountCursor(raw: string | null | undefined): { member: boolean; at: string; id: string } | null {
  if (!raw) return null;
  let text: string;
  try {
    text = Buffer.from(raw, "base64url").toString("utf8");
  } catch {
    return null;
  }
  const m = ACCOUNT_CURSOR_RE.exec(text);
  return m ? { member: m[1] === "1", at: m[2]!, id: m[3]! } : null;
}

/**
 * One page of every account for the admin's Connections page: the
 * operator's own first, then those members connected, each oldest first.
 * `query` keeps the accounts whose address, provider, source or connecting
 * member (id or display name) contains it, case-insensitively; `only` keeps
 * those a condition on `a` holds for, its parameters numbered from $6. A
 * cursor that does not parse starts from the first page.
 */
export async function listAccountsPage(
  engine: Engine,
  opts: { limit: number; cursor?: string | null; query?: string | null; only?: { sql: string; params: unknown[] } },
): Promise<AccountPage> {
  const limit = Math.max(1, Math.min(Math.trunc(opts.limit), 500));
  const after = accountCursor(opts.cursor);
  const q = opts.query?.trim() ?? "";
  const like = q === "" ? null : `%${q.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
  // The cursor's time is sent as text: a driver that reads it as a date would cut it to milliseconds and repeat rows.
  const r = await engine.query<RawAccount & { cursor_at: string }>(
    // scope: operator-only the admin connectors page lists every account, a page at a time
    `SELECT ${ACCOUNT_COLS.split(", ").map((c) => `a.${c.trim()}`).join(", ")}, a.created_at::text AS cursor_at
       FROM connector_accounts a
      WHERE ($1::text IS NULL OR (a.member_id IS NOT NULL, a.created_at, a.id) > ($5::boolean, $1::text::timestamptz, $2::uuid))
        AND ($3::text IS NULL OR lower(a.account_label) LIKE $3 OR a.provider LIKE $3 OR lower(a.source_id) LIKE $3
             OR lower(COALESCE(a.member_id, '')) LIKE $3
             OR EXISTS (SELECT 1 FROM members m WHERE m.id = a.member_id AND lower(COALESCE(m.display_name, '')) LIKE $3))
        ${opts.only ? `AND ${opts.only.sql}` : ""}
      ORDER BY a.member_id IS NOT NULL, a.created_at, a.id LIMIT $4`,
    [after?.at ?? null, after?.id ?? null, like, limit + 1, after?.member ?? false, ...(opts.only?.params ?? [])],
  );
  const rows = r.rows.slice(0, limit);
  const last = rows.at(-1);
  return {
    accounts: rows.map(({ cursor_at: _, ...row }) => toAccount(row)),
    next_cursor: r.rows.length > limit && last ? Buffer.from(`${last.member_id === null ? 0 : 1}|${last.cursor_at}|${last.id}`).toString("base64url") : null,
  };
}

export async function setAccountEnabled(engine: Engine, id: string, enabled: boolean): Promise<boolean> {
  const r = await engine.query(
    `UPDATE connector_accounts SET enabled = $2, updated_at = NOW() WHERE id = $1 RETURNING id`,
    [id, enabled],
  );
  return r.rows.length > 0;
}

/** Merge `patch` into the account's settings; keys it does not name keep their values. */
export async function setAccountConfig(engine: Engine, id: string, patch: Record<string, unknown>): Promise<boolean> {
  const r = await engine.query(
    `UPDATE connector_accounts SET config = config || $2::text::jsonb, updated_at = NOW() WHERE id = $1 RETURNING id`,
    [id, JSON.stringify(patch)],
  );
  return r.rows.length > 0;
}

export async function setAccountStatus(
  engine: Engine,
  id: string,
  status: ConnectorAccountStatus,
  reason: string | null = null,
): Promise<boolean> {
  if (!CONNECTOR_ACCOUNT_STATUSES.includes(status)) throw new ConnectorAccountError("invalid account status");
  const why = reason === null ? null : cleanLabel(reason, "status reason", MAX_REASON);
  const r = await engine.query(
    `UPDATE connector_accounts SET status = $2, status_reason = $3, updated_at = NOW() WHERE id = $1 RETURNING id`,
    [id, status, why],
  );
  return r.rows.length > 0;
}

/**
 * A refused or revoked token parks the account: sync skips it until the owner
 * reconnects. Its pages, cursors and settings stay where they are. Only an
 * active account is parked: a sync that loses a race with a disconnect or a
 * pause must not turn a revoked or paused account back into one waiting for
 * a reconnect. False when nothing changed.
 */
export async function markNeedsReconnect(engine: Engine, id: string, reason: string): Promise<boolean> {
  const why = cleanLabel(reason, "status reason", MAX_REASON);
  const r = await engine.query(
    `UPDATE connector_accounts SET status = 'needs_reconnect', status_reason = $2, updated_at = NOW()
      WHERE id = $1 AND status = 'active' RETURNING id`,
    [id, why],
  );
  return r.rows.length > 0;
}

/** Stamp a clean sync run: the admin page shows it as "Last sync". */
export async function markAccountSynced(engine: Engine, id: string): Promise<void> {
  await engine.query(`UPDATE connector_accounts SET last_success_at = NOW() WHERE id = $1`, [id]);
}

/** Delete an account and, by cascade, its credential, and its last-run record. Pages are never touched. */
export async function deleteAccount(engine: Engine, id: string): Promise<boolean> {
  const r = await engine.query(`DELETE FROM connector_accounts WHERE id = $1 RETURNING id`, [id]);
  await engine.query(`DELETE FROM recipe_state WHERE recipe_id = $1`, [`connector-account:${id}`]);
  return r.rows.length > 0;
}

export interface TokenSet {
  access_token: string;
  refresh_token?: string;
  token_type?: string;
}

export interface StoredCredential {
  tokens: TokenSet;
  scopes: string[];
  expiresAt: string | null;
  /** The consent it came from (`created_at`, to the microsecond): a reconnect restarts it, a refresh keeps it. */
  grant: string;
}

function parseTokens(text: string): TokenSet {
  const v = JSON.parse(text) as Partial<TokenSet>;
  if (typeof v.access_token !== "string" || v.access_token === "") throw new ConnectorAccountError("stored credential has no access token");
  return {
    access_token: v.access_token,
    ...(typeof v.refresh_token === "string" ? { refresh_token: v.refresh_token } : {}),
    ...(typeof v.token_type === "string" ? { token_type: v.token_type } : {}),
  };
}

/**
 * Seal and store (or replace) an account's tokens: a connect or a reconnect.
 * A reconnect is a new consent, so `created_at` restarts with it; it dates the
 * grant a test-mode provider limit counts from. A refresh (renewCredential)
 * keeps it.
 */
export async function storeCredential(
  engine: Engine,
  kek: Kek,
  account: Pick<ConnectorAccount, "id" | "provider">,
  tokens: TokenSet,
  /** `grantedAt`: tokens a disconnect renewed under the grant of that time, which stays the same grant. */
  opts: { scopes: readonly string[]; expiresAt: Date | null; grantedAt?: string },
): Promise<void> {
  if (typeof tokens.access_token !== "string" || tokens.access_token === "") {
    throw new ConnectorAccountError("credential has no access token");
  }
  const body = JSON.stringify({
    access_token: tokens.access_token,
    ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
    ...(tokens.token_type ? { token_type: tokens.token_type } : {}),
  });
  const sealed = seal(kek, body, credentialAad(account.id, account.provider, kek.id));
  await engine.query(
    `INSERT INTO connector_credentials (account_id, kek_id, nonce, ciphertext, scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5::text[], $6)
     ON CONFLICT (account_id) DO UPDATE SET
       kek_id = EXCLUDED.kek_id, nonce = EXCLUDED.nonce, ciphertext = EXCLUDED.ciphertext,
       scopes = EXCLUDED.scopes, expires_at = EXCLUDED.expires_at, created_at = COALESCE($7::text::timestamptz, NOW()), updated_at = NOW()`,
    [account.id, sealed.kek_id, sealed.nonce, sealed.ciphertext, [...opts.scopes], opts.expiresAt?.toISOString() ?? null, opts.grantedAt ?? null],
  );
}

/**
 * Replace the tokens of a credential a refresh just renewed, keeping its
 * scopes. Only an existing credential of an active account is updated, never
 * created: a refresh that finishes after a disconnect deleted the credential
 * (or after a pause) cannot bring it back. False when nothing was stored.
 */
export async function renewCredential(
  engine: Engine,
  kek: Kek,
  account: Pick<ConnectorAccount, "id" | "provider">,
  tokens: TokenSet,
  opts: {
    expiresAt: Date | null;
    /** The OAuth client that renewed the tokens: stored only while the account is still pinned to it (or to none). */
    issuedBy?: string;
    /** The grant that was renewed (StoredCredential.grant): a reconnect since then stored a newer one, which stays. */
    grant?: string;
  },
): Promise<boolean> {
  if (typeof tokens.access_token !== "string" || tokens.access_token === "") {
    throw new ConnectorAccountError("credential has no access token");
  }
  const body = JSON.stringify({
    access_token: tokens.access_token,
    ...(tokens.refresh_token ? { refresh_token: tokens.refresh_token } : {}),
    ...(tokens.token_type ? { token_type: tokens.token_type } : {}),
  });
  const sealed = seal(kek, body, credentialAad(account.id, account.provider, kek.id));
  return engine.transaction(async (tx) => {
    // The account row first, as a reconnect locks it before it writes the credential: a reconnect or disconnect that
    // commits while this waits is seen here (its status or pin), and its credential is never overwritten.
    const live = await tx.query(
      // scope: operator-only the sync worker renews the credential of the account it is running
      `SELECT 1 FROM connector_accounts
        WHERE id = $1 AND provider = $2 AND status = 'active'
          AND ($3::text IS NULL OR NOT (config ? $4) OR config->>$4 = $3)
        FOR UPDATE`,
      [account.id, account.provider, opts.issuedBy ?? null, OAUTH_CLIENT_ID],
    );
    if (live.rows.length === 0) return false;
    const r = await tx.query(
      // scope: operator-only the sync worker renews the credential of the account it is running
      `UPDATE connector_credentials SET kek_id = $2, nonce = $3, ciphertext = $4, expires_at = $5, updated_at = NOW()
        WHERE account_id = $1 AND ($6::text IS NULL OR created_at = $6::text::timestamptz) RETURNING account_id`,
      [account.id, sealed.kek_id, sealed.nonce, sealed.ciphertext, opts.expiresAt?.toISOString() ?? null, opts.grant ?? null],
    );
    return r.rows.length > 0;
  });
}

/**
 * Decrypt an account's tokens. The AAD is rebuilt from the account row, so a
 * credential copied onto another account does not open.
 */
export async function readCredential(
  engine: Engine,
  keys: Kek | readonly Kek[],
  accountId: string,
  opts: { echo?: EchoDictionary } = {},
): Promise<StoredCredential | null> {
  const r = await engine.query<{
    provider: string;
    kek_id: string;
    nonce: string;
    ciphertext: string;
    scopes: string[];
    expires_at: Date | string | null;
    grant_at: string;
  }>(
    // scope: operator-only the sync worker and operator disconnect open a credential; no member request reads one
    `SELECT a.provider, c.kek_id, c.nonce, c.ciphertext, c.scopes, c.expires_at, c.created_at::text AS grant_at
       FROM connector_credentials c JOIN connector_accounts a ON a.id = c.account_id
      WHERE c.account_id = $1`,
    [accountId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const tokens = parseTokens(unseal(keys, row, credentialAad(accountId, row.provider, row.kek_id)));
  if (opts.echo) {
    opts.echo.set(tokens.access_token, "connector-token");
    if (tokens.refresh_token) opts.echo.set(tokens.refresh_token, "connector-token");
  }
  return { tokens, scopes: [...(row.scopes ?? [])], expiresAt: iso(row.expires_at), grant: row.grant_at };
}

export interface CredentialMeta {
  kek_id: string;
  /** The last consent: when the current grant was stored. */
  granted_at: string;
  scopes: string[];
  expires_at: string | null;
  rotated_at: string | null;
  updated_at: string;
}

interface CredentialMetaRow {
  kek_id: string;
  scopes: string[];
  expires_at: Date | string | null;
  rotated_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

/** What a credential looks like without opening it: safe to show and log. */
export async function credentialMeta(engine: Engine, accountId: string): Promise<CredentialMeta | null> {
  const r = await engine.query<CredentialMetaRow>(
    `SELECT kek_id, scopes, expires_at, rotated_at, created_at, updated_at FROM connector_credentials WHERE account_id = $1`,
    [accountId],
  );
  const row = r.rows[0];
  return row ? toCredentialMeta(row) : null;
}

/** credentialMeta of each account, in one read; an account without a credential is left out. */
export async function credentialMetas(engine: Engine, accountIds: readonly string[]): Promise<Map<string, CredentialMeta>> {
  if (accountIds.length === 0) return new Map();
  const r = await engine.query<CredentialMetaRow & { account_id: string }>(
    `SELECT account_id::text AS account_id, kek_id, scopes, expires_at, rotated_at, created_at, updated_at
       FROM connector_credentials WHERE account_id = ANY($1::uuid[])`,
    [accountIds],
  );
  return new Map(r.rows.map((row) => [row.account_id, toCredentialMeta(row)]));
}

function toCredentialMeta(row: CredentialMetaRow): CredentialMeta {
  return {
    kek_id: row.kek_id,
    granted_at: iso(row.created_at)!,
    scopes: [...(row.scopes ?? [])],
    expires_at: iso(row.expires_at),
    rotated_at: iso(row.rotated_at),
    updated_at: iso(row.updated_at)!,
  };
}

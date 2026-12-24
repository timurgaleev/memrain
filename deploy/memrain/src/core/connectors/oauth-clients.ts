/**
 * Bring-your-own OAuth clients: an operator's own client id and secret for a
 * provider (their Google Cloud project, Entra app or Slack app). The secret is
 * sealed in the vault and bound to the provider and client id; the client id
 * itself is public and may be listed.
 *
 * Saving a new client replaces the old one in a single statement, so a
 * rotation never leaves both secrets on disk. A client may name its tenant
 * (who may sign in to a Microsoft Entra app); a replacement that names none
 * goes back to the provider's default. The day its secret ends (migration 253)
 * is what the owner read at the provider: a replacement saved without one has
 * none, and it can be set later without the secret.
 */
import type { Engine } from "../engine/interface.ts";
import { assertConnectorName, ConnectorAccountError } from "./accounts.ts";
import { normalizeTenant } from "./providers.ts";
import { oauthClientAad, seal, unseal, type Kek } from "./vault.ts";

/** OAuth client ids and secrets are printable ASCII with no whitespace. */
const CLIENT_TOKEN_RE = /^[\x21-\x7E]+$/;
const MAX_CLIENT_ID = 512;
const MAX_CLIENT_SECRET = 2048;

function checkToken(value: string, what: string, max: number): void {
  if (typeof value !== "string" || value.length === 0 || value.length > max || !CLIENT_TOKEN_RE.test(value)) {
    throw new ConnectorAccountError(`invalid ${what}`);
  }
}

/** Days before a secret ends that the owner is told, and told once more. */
const SECRET_NOTICE_DAYS = 30;
export const SECRET_REMIND_DAYS = 7;
const DAY_MS = 86_400_000;

const isDay = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().startsWith(v);

/** The end date a form sent: `{day: null}` for none, null unless it is a real day that is not over yet. */
export function readSecretEndsOn(value: unknown, now: Date = new Date()): { day: string | null } | null {
  if (value === undefined || value === null || value === "") return { day: null };
  if (typeof value !== "string" || !isDay(value) || value < now.toISOString().slice(0, 10)) return null;
  return { day: value };
}

export async function setOAuthClient(
  engine: Engine,
  kek: Kek,
  provider: string,
  clientId: string,
  clientSecret: string,
  tenant: string | null = null,
  secretEndsOn: string | null = null,
): Promise<void> {
  assertConnectorName(provider, "provider");
  checkToken(clientId, "client id", MAX_CLIENT_ID);
  checkToken(clientSecret, "client secret", MAX_CLIENT_SECRET);
  const dir = tenant === null ? null : normalizeTenant(tenant);
  if (tenant !== null && dir === null) throw new ConnectorAccountError("invalid tenant");
  if (secretEndsOn !== null && !isDay(secretEndsOn)) throw new ConnectorAccountError("invalid secret end date");
  const sealed = seal(kek, clientSecret, oauthClientAad(provider, clientId, kek.id));
  await engine.query(
    `INSERT INTO connector_oauth_clients (provider, client_id, kek_id, nonce, ciphertext, tenant, secret_ends_on)
     VALUES ($1, $2, $3, $4, $5, $6, $7::date)
     ON CONFLICT (provider) DO UPDATE SET
       client_id = EXCLUDED.client_id, kek_id = EXCLUDED.kek_id, nonce = EXCLUDED.nonce,
       ciphertext = EXCLUDED.ciphertext, tenant = EXCLUDED.tenant, secret_ends_on = EXCLUDED.secret_ends_on, updated_at = NOW()`,
    [provider, clientId, sealed.kek_id, sealed.nonce, sealed.ciphertext, dir, secretEndsOn],
  );
}

/** Set or clear the day a saved app's secret ends, leaving the secret alone. False when no app is saved. */
export async function setSecretEndsOn(engine: Engine, provider: string, day: string | null): Promise<boolean> {
  if (day !== null && !isDay(day)) throw new ConnectorAccountError("invalid secret end date");
  const r = await engine.query(`UPDATE connector_oauth_clients SET secret_ends_on = $2::date WHERE provider = $1 RETURNING provider`, [provider, day]);
  return r.rows.length > 0;
}

/** Saved apps whose secret ends within SECRET_NOTICE_DAYS, or already has, with the day (UTC). */
export async function endingSecrets(engine: Engine, now: Date): Promise<Array<{ provider: string; ends_on: string }>> {
  const r = await engine.query<{ provider: string; ends_on: string }>(
    `SELECT provider, to_char(secret_ends_on, 'YYYY-MM-DD') AS ends_on FROM connector_oauth_clients
      WHERE secret_ends_on <= $1::date ORDER BY provider`,
    [new Date(now.getTime() + SECRET_NOTICE_DAYS * DAY_MS).toISOString().slice(0, 10)],
  );
  return r.rows;
}

export async function getOAuthClient(
  engine: Engine,
  keys: Kek | readonly Kek[],
  provider: string,
): Promise<{ clientId: string; clientSecret: string; tenant: string | null } | null> {
  const r = await engine.query<{ client_id: string; kek_id: string; nonce: string; ciphertext: string; tenant: string | null }>(
    `SELECT client_id, kek_id, nonce, ciphertext, tenant FROM connector_oauth_clients WHERE provider = $1`,
    [provider],
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    clientId: row.client_id,
    clientSecret: unseal(keys, row, oauthClientAad(provider, row.client_id, row.kek_id)),
    tenant: row.tenant ?? null,
  };
}

export interface OAuthClientMeta {
  provider: string;
  client_id: string;
  kek_id: string;
  /** Who may sign in to the app, when the client names it; null is the provider's default. */
  tenant: string | null;
  /** The day the secret ends (YYYY-MM-DD), when the owner gave it. */
  secret_ends_on: string | null;
  updated_at: string;
}

export async function listOAuthClients(engine: Engine): Promise<OAuthClientMeta[]> {
  const r = await engine.query<{ provider: string; client_id: string; kek_id: string; tenant: string | null; secret_ends_on: string | null; updated_at: Date | string }>(
    `SELECT provider, client_id, kek_id, tenant, to_char(secret_ends_on, 'YYYY-MM-DD') AS secret_ends_on, updated_at FROM connector_oauth_clients ORDER BY provider`,
  );
  return r.rows.map((row) => ({
    provider: row.provider,
    client_id: row.client_id,
    kek_id: row.kek_id,
    tenant: row.tenant ?? null,
    secret_ends_on: row.secret_ends_on,
    updated_at: (row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at)).toISOString(),
  }));
}

export async function deleteOAuthClient(engine: Engine, provider: string): Promise<boolean> {
  const r = await engine.query(`DELETE FROM connector_oauth_clients WHERE provider = $1 RETURNING provider`, [provider]);
  return r.rows.length > 0;
}

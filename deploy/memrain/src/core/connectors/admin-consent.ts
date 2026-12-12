/**
 * The owner approves the Microsoft app for the organization once, so its
 * members can connect what only an administrator may consent to (Teams
 * transcripts, SharePoint) from /app.
 *
 * start: the signed-in admin (with a fresh passkey step-up, http/admin-api.ts)
 * is sent to the provider's admin consent endpoint with the scope that asks
 * for every permission the app registration lists. The state is a
 * connector_oauth_states row of purpose `admin_consent` (migration 213):
 * only its hash and the admin session's are kept, it names no source and it
 * cannot be bound to a member's session.
 *
 * complete: Microsoft sends the browser back to the connector callback with
 * `admin_consent=True`, the tenant id and our state, or with `error` and our
 * state. The callback page posts them from our own origin; the state is
 * consumed once, by the admin session that started it, and the tenant is
 * kept in config as `connectors.<provider>.admin_consent` = {tenant, at}.
 * A refusal is `consent_declined` and records nothing; an app registered for
 * one organization records only that organization (`tenant_mismatch`).
 *
 * The record is for display in /admin only. Nothing authorizes on it: what a
 * member may connect is Microsoft's answer to her own connect.
 */
import { randomBytes } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { adminSessionHash, checkRedirect, ConnectError, connectStateHash, isStateShape, OAUTH_STATE_TTL_MS, pruneConnectStates, renewalApp, type ConnectDeps } from "./oauth-connect.ts";
import { normalizeTenant } from "./providers.ts";

const PRINCIPAL = "admin:operator";
/** A directory (tenant) id as Microsoft returns it. */
const TENANT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The audiences an organization's admin consent cannot name: a personal account has no administrator. */
const NO_ORGANIZATION = new Set(["consumers"]);
const ORGANIZATIONS = "organizations";

export interface AdminConsentRecord {
  tenant: string;
  at: string;
}

export function adminConsentKey(provider: string): string {
  return `connectors.${provider}.admin_consent`;
}

/** The consent recorded for a provider, or null when none is (or the row is not one we wrote). */
export async function readAdminConsent(engine: Pick<Engine, "query">, provider: string): Promise<AdminConsentRecord | null> {
  const r = await engine.query<{ value: string | null }>(`SELECT value FROM config WHERE key = $1`, [adminConsentKey(provider)]);
  try {
    const v = JSON.parse(r.rows[0]?.value ?? "null") as unknown;
    if (v === null || typeof v !== "object") return null;
    const { tenant, at } = v as Record<string, unknown>;
    return typeof tenant === "string" && TENANT_ID_RE.test(tenant) && typeof at === "string" && Number.isFinite(Date.parse(at)) ? { tenant, at } : null;
  } catch {
    return null;
  }
}

/** Whether a state is one of ours for an admin consent, read without consuming it; any other value is not. */
export async function isAdminConsentState(engine: Pick<Engine, "query">, state: string): Promise<boolean> {
  if (!isStateShape(state)) return false;
  const r = await engine.query(
    // scope: operator-only the callback page reads only the purpose of the state its holder presents
    `SELECT 1 FROM connector_oauth_states WHERE state_hash = $1 AND purpose = 'admin_consent'`,
    [connectStateHash(state)],
  );
  return r.rows.length > 0;
}

export async function startAdminConsent(
  deps: ConnectDeps,
  input: { provider: string; adminSessionId: string; redirectUri: string },
): Promise<{ consentUrl: string; expiresAt: string }> {
  if (!deps.kek) throw new ConnectError("connectors_disabled");
  const provider = deps.providers.get(input.provider);
  if (!provider?.adminConsent) throw new ConnectError("unknown_provider");
  if (typeof input.adminSessionId !== "string" || input.adminSessionId === "") throw new ConnectError("state_session");
  if (!checkRedirect(input.redirectUri)) throw new ConnectError("redirect_uri");
  const app = await renewalApp(deps, provider.id);
  if (app === null) throw new ConnectError("no_client");
  const configured = app.tenant === null ? null : normalizeTenant(app.tenant);
  if (app.tenant !== null && configured === null) throw new ConnectError("invalid_tenant");
  if (configured !== null && NO_ORGANIZATION.has(configured)) throw new ConnectError("invalid_tenant");
  // An app for any organization names none here; Microsoft then asks the administrator which one.
  const tenant = configured === null || configured === "common" ? ORGANIZATIONS : configured;

  const now = (deps.now ?? Date.now)();
  const state = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now + OAUTH_STATE_TTL_MS).toISOString();
  await pruneConnectStates(deps.engine, now);
  await deps.engine.query(
    // No PKCE verifier: the admin consent endpoint issues no code to exchange.
    `INSERT INTO connector_oauth_states
       (state_hash, provider, source_id, principal_ref, admin_session_hash, kek_id, nonce, pkce_verifier_enc,
        requested_scopes, services, redirect_uri, created_at, expires_at, purpose)
     VALUES ($1, $2, NULL, $3, $4, $5, '', '', $6::text[], '{}', $7, $8, $9, 'admin_consent')`,
    [connectStateHash(state), provider.id, PRINCIPAL, adminSessionHash(input.adminSessionId), deps.kek.id,
      [provider.adminConsent.scope], input.redirectUri, new Date(now).toISOString(), expiresAt],
  );
  const url = new URL(provider.adminConsent.url.replace("{tenant}", tenant));
  url.searchParams.set("client_id", app.clientId);
  url.searchParams.set("scope", provider.adminConsent.scope);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", state);
  return { consentUrl: url.toString(), expiresAt };
}

export interface CompleteAdminConsentInput {
  provider: string;
  state: unknown;
  adminConsent?: unknown;
  tenant?: unknown;
  error?: unknown;
  adminSessionId: string | null;
}

export async function completeAdminConsent(deps: ConnectDeps, input: CompleteAdminConsentInput): Promise<AdminConsentRecord> {
  if (!isStateShape(input.state)) throw new ConnectError("state_invalid");
  const stateHash = connectStateHash(input.state);
  const session = typeof input.adminSessionId === "string" && input.adminSessionId !== "" ? adminSessionHash(input.adminSessionId) : null;
  const now = (deps.now ?? Date.now)();
  const r = await deps.engine.query<{ provider: string; expires_at: Date | string }>(
    `UPDATE connector_oauth_states SET consumed_at = NOW()
      WHERE state_hash = $1 AND consumed_at IS NULL AND purpose = 'admin_consent' AND $2::text IS NOT NULL AND admin_session_hash = $2
      RETURNING provider, expires_at`,
    [stateHash, session],
  );
  const row = r.rows[0];
  if (!row) {
    // scope: operator-only the consent callback; the state hash is the capability and was bound to the session
    const seen = await deps.engine.query<{ consumed: boolean; expires_at: Date | string }>(
      `SELECT consumed_at IS NOT NULL AS consumed, expires_at FROM connector_oauth_states WHERE state_hash = $1 AND purpose = 'admin_consent'`,
      [stateHash],
    );
    const found = seen.rows[0];
    if (!found) throw new ConnectError("state_invalid");
    if (found.consumed) throw new ConnectError("state_used");
    if (new Date(found.expires_at).getTime() <= now) throw new ConnectError("state_expired");
    throw new ConnectError("state_session");
  }
  if (new Date(row.expires_at).getTime() <= now) throw new ConnectError("state_expired");
  if (row.provider !== input.provider) throw new ConnectError("state_provider");
  if (input.error !== undefined && input.error !== null && input.error !== "") throw new ConnectError("consent_declined");
  const tenant = typeof input.tenant === "string" ? input.tenant.trim().toLowerCase() : "";
  if (typeof input.adminConsent !== "string" || input.adminConsent.trim().toLowerCase() !== "true" || !TENANT_ID_RE.test(tenant)) {
    throw new ConnectError("consent_declined");
  }
  // An app registered for one organization can only have been approved by it.
  const app = await renewalApp(deps, row.provider);
  const configured = app?.tenant ? normalizeTenant(app.tenant) : null;
  if (configured !== null && TENANT_ID_RE.test(configured) && configured !== tenant) throw new ConnectError("tenant_mismatch");
  const record = { tenant, at: new Date(now).toISOString() };
  await deps.engine.query(
    `INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [adminConsentKey(row.provider), JSON.stringify(record)],
  );
  return record;
}

/**
 * Connecting a provider that authenticates with an API key the owner pastes
 * (Fireflies, a GitHub fine-grained token). The key is checked against the provider before anything is
 * stored; the provider names the key's owner, and that name is the account
 * label. The key is sealed in the vault like an OAuth token, the account is
 * created disabled, and saving a working key for an existing account (same
 * source, provider and owner) replaces the sealed key and makes it active
 * again, so a paused `needs_reconnect` account resumes from its cursors.
 *
 * An OAuth provider that also takes a pasted token (Slack's internal-app bot
 * token) goes through the same path: the provider checks the token, names
 * the workspace and the scopes it holds, and a token that can do more than
 * the provider's read-only services is refused. Such an account is marked
 * PASTED_TOKEN: it syncs with the token as it is, with no OAuth app.
 *
 * A source a member holds is never the owner's to paste into.
 *
 * The key never leaves this module except toward the provider's own origin
 * and into the vault: errors carry a code, never the key or provider text.
 */
import type { Engine } from "../engine/interface.ts";
import { deadlockSafeTransaction } from "../retry.ts";
import { heldByMember } from "../member-sources.ts";
import { getSource } from "../sources.ts";
import { cleanLabel, createAccount, findAccount, findAccountByUserId, freeCollidingRef, getAccount, readCredential, setAccountConfig, setAccountStatus, storeCredential, type ConnectorAccount } from "./accounts.ts";
import { PASTED_TOKEN, PROVIDER_USER_ID } from "./model.ts";
import { CONNECT_PLACER, lockAccount, type ConnectDeps } from "./oauth-connect.ts";
import { applyConnectPlacement, approveConnectPlacement, type ApprovedPlacement, type ConnectPlacement } from "../collections.ts";
import type { ApiKeyProvider, ConnectorProvider, PastedTokenGrant, ProviderIdentity } from "./providers.ts";
import { resolveNotice } from "./sync-store.ts";
import type { Kek } from "./vault.ts";

export type ApiKeyConnectErrorCode =
  | "connectors_disabled"
  | "unknown_provider"
  | "source_not_found"
  | "source_kind"
  | "key_invalid"
  | "key_kind"
  | "key_rejected"
  | "provider_unavailable"
  | "identity"
  | "scope_mismatch"
  | "identity_mismatch"
  | "member_source"
  | "service_not_allowed"
  | "member_not_ready"
  | "not_team_brain"
  | "account_not_owned"
  | "account_connected_elsewhere"
  | "account_in_other_source";

const MESSAGES: Record<ApiKeyConnectErrorCode, string> = {
  connectors_disabled: "connectors are off or the connector key is missing",
  unknown_provider: "unknown API-key connector provider",
  source_not_found: "source not found",
  source_kind: "this source's kind cannot hold that provider's data",
  key_invalid: "the API key is missing or malformed",
  key_kind: "this kind of key is not taken: for GitHub, paste a fine-grained personal access token (github_pat_…); a classic token (ghp_…) can write, so it was not stored",
  key_rejected: "the provider refused the API key",
  provider_unavailable: "the provider could not be reached to check the API key; try again",
  identity: "the provider did not say which account the API key belongs to",
  scope_mismatch: "the token may do more than read, or lacks a scope reading needs; it was not stored",
  identity_mismatch: "an account of that name in this source belongs to another user or workspace",
  member_source: "this source is a member's own; only that member connects accounts to it",
  service_not_allowed: "that provider cannot be connected from here",
  member_not_ready: "the member is not enabled or has no personal space yet",
  not_team_brain: "members connect their own accounts only on a brain that serves several people",
  account_not_owned: "this account was connected by someone else; nothing was changed",
  account_connected_elsewhere: "This account is already connected in Memrain under another owner.",
  account_in_other_source: "This login is already connected in another source of Memrain; disconnect it there first.",
};

export class ApiKeyConnectError extends Error {
  constructor(readonly code: ApiKeyConnectErrorCode) {
    super(MESSAGES[code]);
    this.name = "ApiKeyConnectError";
  }
}

/** Printable ASCII without spaces: what every provider key looks like, and nothing a header could be split on. */
const KEY_RE = /^[\x21-\x7E]{16,512}$/;

export interface ApiKeyConnectInput {
  provider: string;
  sourceId: string;
  apiKey: unknown;
  principalRef: string;
  /** The owner's choice for a source in no collection (collections mode only; see approveConnectPlacement). */
  placement?: ConnectPlacement;
}

/** The approved placement, written in the transaction that creates the account and only at the approved revision. */
async function placeIn(tx: Engine, sourceId: string, placement: ApprovedPlacement | null): Promise<void> {
  if (placement !== null) await applyConnectPlacement(tx, sourceId, placement, CONNECT_PLACER);
}

/** A source a member holds takes only that member's own connects. */
async function refuseMemberSource(engine: Pick<Engine, "query">, sourceId: string): Promise<void> {
  if (await heldByMember(engine, sourceId)) throw new ApiKeyConnectError("member_source");
}

/** A key that is printable, and of a kind the provider's account may hold; the key itself. */
function checkedKey(provider: ApiKeyProvider, apiKey: unknown): string {
  if (typeof apiKey !== "string" || !KEY_RE.test(apiKey)) throw new ApiKeyConnectError("key_invalid");
  const refused = provider.refuseKey?.(apiKey) ?? null;
  if (refused !== null) throw new ApiKeyConnectError(refused);
  return apiKey;
}

function keyErrorCode(e: unknown, allowed: readonly ApiKeyConnectErrorCode[] = ["key_rejected", "identity", "key_kind"]): ApiKeyConnectErrorCode {
  const code = e !== null && typeof e === "object" ? (e as { code?: unknown }).code : undefined;
  return allowed.includes(code as ApiKeyConnectErrorCode) ? code as ApiKeyConnectErrorCode : "provider_unavailable";
}

export async function connectApiKey(deps: ConnectDeps, input: ApiKeyConnectInput): Promise<{ account: ConnectorAccount; reconnected: boolean }> {
  const kek = deps.kek;
  if (!kek) throw new ApiKeyConnectError("connectors_disabled");
  const provider: ApiKeyProvider | null = deps.providers.getApiKey(input.provider);
  if (!provider) {
    const oauth = deps.providers.get(input.provider);
    if (oauth?.pastedToken) return connectPastedToken(deps, oauth, input);
    throw new ApiKeyConnectError("unknown_provider");
  }
  const source = await getSource(deps.engine, input.sourceId);
  if (!source) throw new ApiKeyConnectError("source_not_found");
  await refuseMemberSource(deps.engine, source.id);
  const services = Object.keys(provider.services);
  if (services.some(s => !provider.services[s]!.sourceKinds.includes(source.kind))) throw new ApiKeyConnectError("source_kind");
  const apiKey = checkedKey(provider, input.apiKey);
  // Where a source in no collection goes is settled before the provider ever sees the key.
  const placement = await approveConnectPlacement(deps.engine, source.id, input.placement, CONNECT_PLACER);
  const principal = cleanLabel(input.principalRef, "principal", 200);

  const { label, userId, endsAt } = await keyOwner(deps, provider, apiKey);

  const tokens = { access_token: apiKey };
  // Asked before the transaction: the provider is never called while rows are locked.
  const storedKeyUser = await legacyKeyUser(deps, provider, await findAccount(deps.engine, source.id, provider.id, label));
  return deadlockSafeTransaction(deps.engine, async (tx) => {
    await placeIn(tx, source.id, placement);
    const found = await findAccount(tx, source.id, provider.id, label);
    // The account before its credential, the order a disconnect locks them in.
    const existing = found === null ? null : await lockAccount(tx, found.id);
    if (existing) {
      await pinKeyOwner(tx, kek, existing.id, userId, storedKeyUser);
      await storeCredential(tx, kek, existing, tokens, { scopes: [], expiresAt: endsAt });
      await freeCollidingRef(tx, existing.id);
      await setAccountStatus(tx, existing.id, "active", null);
      // The new grant answers the sync engine's reconnect notice; with sync off no run would.
      await resolveNotice(tx, existing.id, "needs_reconnect");
      return { account: (await findAccount(tx, source.id, provider.id, label))!, reconnected: true };
    }
    if (provider.oneAccountPerLogin && await loginConnectedInOtherSource(tx, provider.id, label, source.id)) {
      throw new ApiKeyConnectError("account_in_other_source");
    }
    const created = await createAccount(tx, {
      sourceId: source.id, provider: provider.id, services, principalRef: principal, accountLabel: label, config: ownerConfig(userId),
    });
    await storeCredential(tx, kek, created, tokens, { scopes: [], expiresAt: endsAt });
    return { account: created, reconnected: false };
  });
}

/** Who owns a pasted key, as the provider names it: the account label, the provider's user id and the key's end date when it names them. */
async function keyOwner(deps: ConnectDeps, provider: ApiKeyProvider, apiKey: string): Promise<{ label: string; userId: string | null; endsAt: Date | null }> {
  let owner: string | ProviderIdentity;
  try {
    owner = await provider.verifyKey({ fetch: deps.fetch ?? (globalThis.fetch as NonNullable<ConnectDeps["fetch"]>), apiKey });
  } catch (e) {
    throw new ApiKeyConnectError(keyErrorCode(e));
  }
  try {
    const who: ProviderIdentity = typeof owner === "string" ? { label: owner } : owner;
    return {
      label: cleanLabel(who.label, "account label", 320), userId: who.userId === undefined ? null : cleanLabel(who.userId, "user id", 200), endsAt: who.keyEndsAt ?? null,
    };
  } catch {
    throw new ApiKeyConnectError("identity");
  }
}

function ownerConfig(userId: string | null): Record<string, unknown> {
  return userId === null ? {} : { [PROVIDER_USER_ID]: userId };
}

/**
 * An account is pinned to the provider user whose key first named one: a key
 * of another user for the same address (a reused or reassigned address) is
 * refused, so it never syncs that person's data into this source. The row is
 * locked and read again, so two pastes at once compare against the pin the
 * other one wrote. An account stored before keys named a user is checked
 * against the key it holds (`legacy`, asked before the transaction), while it
 * still holds that key, and pinned by its new key.
 */
async function pinKeyOwner(tx: Engine, kek: Kek, accountId: string, userId: string | null, legacy: LegacyKeyUser | null): Promise<void> {
  if (userId === null) return;
  // scope: operator-only the paste locks the one row its key is written to
  const row = await tx.query<{ pinned: string | null }>(
    `SELECT config->>$2 AS pinned FROM connector_accounts WHERE id = $1 FOR UPDATE`, [accountId, PROVIDER_USER_ID]);
  const pinned = row.rows[0]?.pinned ?? null;
  let stored = pinned;
  if (stored === null && legacy !== null && (await readCredential(tx, kek, accountId).catch(() => null))?.tokens.access_token === legacy.key) {
    stored = legacy.userId;
  }
  if (stored !== null && stored !== userId) throw new ApiKeyConnectError("identity_mismatch");
  if (pinned === null) await setAccountConfig(tx, accountId, { [PROVIDER_USER_ID]: userId });
}

interface LegacyKeyUser {
  /** The stored key that was asked. */
  key: string;
  userId: string;
}

/**
 * For an account stored before keys named their user: the user its stored key
 * names, asked before the new key replaces it. Null when the account is
 * pinned already, holds no key, or the key no longer answers (expired or
 * revoked, the usual reason to paste a new one): such an account is pinned by
 * the new key unchecked.
 */
async function legacyKeyUser(deps: ConnectDeps, provider: ApiKeyProvider, account: ConnectorAccount | null): Promise<LegacyKeyUser | null> {
  if (account === null || account.config[PROVIDER_USER_ID] !== undefined || !deps.kek) return null;
  const cred = await readCredential(deps.engine, deps.kek, account.id).catch(() => null);
  if (cred === null) return null;
  try {
    const key = cred.tokens.access_token;
    const who = await provider.verifyKey({ fetch: deps.fetch ?? (globalThis.fetch as NonNullable<ConnectDeps["fetch"]>), apiKey: key });
    return typeof who === "string" || who.userId === undefined ? null : { key, userId: who.userId };
  } catch {
    return null;
  }
}

/** Whether a live account of `provider` for this login sits in another source, whoever connected it. */
async function loginConnectedInOtherSource(tx: Pick<Engine, "query">, provider: string, label: string, sourceId: string): Promise<boolean> {
  // The same lock connectedElsewhere takes: two connects of one login at once see each other.
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext('conn-acct:' || $1 || ':' || lower(btrim($2))))`, [provider, label]);
  const r = await tx.query(
    // scope: operator-only the owner's paste asks whether the login is connected elsewhere, never what it holds
    `SELECT 1 FROM connector_accounts
      WHERE provider = $1 AND lower(btrim(account_label)) = lower(btrim($2)) AND source_id <> $3
        AND status <> 'revoked' AND NOT (status = 'error' AND status_reason = 'revoke_failed') LIMIT 1`,
    [provider, label, sourceId],
  );
  return r.rows.length > 0;
}

/**
 * Store a token the owner pasted for an OAuth provider that takes one. The
 * account's services are the ones the token's scopes cover; a reconnect with
 * a new token for the same workspace replaces the sealed one and resumes.
 */
async function connectPastedToken(deps: ConnectDeps, provider: ConnectorProvider, input: ApiKeyConnectInput): Promise<{ account: ConnectorAccount; reconnected: boolean }> {
  const kek = deps.kek!;
  const source = await getSource(deps.engine, input.sourceId);
  if (!source) throw new ApiKeyConnectError("source_not_found");
  await refuseMemberSource(deps.engine, source.id);
  if (typeof input.apiKey !== "string" || !KEY_RE.test(input.apiKey)) throw new ApiKeyConnectError("key_invalid");
  const token = input.apiKey;
  const principal = cleanLabel(input.principalRef, "principal", 200);
  const placement = await approveConnectPlacement(deps.engine, source.id, input.placement, CONNECT_PLACER);

  let grant: PastedTokenGrant;
  try {
    grant = await provider.pastedToken!.verify({ fetch: deps.fetch ?? (globalThis.fetch as NonNullable<ConnectDeps["fetch"]>), token });
  } catch (e) {
    throw new ApiKeyConnectError(keyErrorCode(e, ["key_invalid", "key_rejected", "identity", "scope_mismatch"]));
  }
  const services = grant.services.filter(s => Object.hasOwn(provider.services, s));
  if (services.length === 0) throw new ApiKeyConnectError("scope_mismatch");
  if (services.some(s => !provider.services[s]!.sourceKinds.includes(source.kind))) throw new ApiKeyConnectError("source_kind");
  let label: string;
  try {
    label = cleanLabel(grant.identity.label, "account label", 320);
  } catch {
    throw new ApiKeyConnectError("identity");
  }
  const userId = grant.identity.userId === undefined ? null : grant.identity.userId;
  const config = { [PASTED_TOKEN]: true, ...(userId === null ? {} : { [PROVIDER_USER_ID]: userId }) };
  const tokens = { access_token: token };
  return deadlockSafeTransaction(deps.engine, async (tx) => {
    await placeIn(tx, source.id, placement);
    // The provider's id pins the account: a renamed workspace keeps its row, its label and its cursors.
    const found = (userId === null ? null : await findAccountByUserId(tx, source.id, provider.id, userId))
      ?? await findAccount(tx, source.id, provider.id, label);
    // The account before its credential, the order a disconnect locks them in.
    const existing = found === null ? null : await lockAccount(tx, found.id);
    if (existing) {
      const stored = existing.config[PROVIDER_USER_ID];
      if (typeof stored === "string" && userId !== null && stored !== userId) throw new ApiKeyConnectError("identity_mismatch");
      await storeCredential(tx, kek, existing, tokens, { scopes: grant.scopes, expiresAt: null });
      await tx.query(`UPDATE connector_accounts SET services = $2::text[], updated_at = NOW() WHERE id = $1`, [existing.id, services]);
      await setAccountConfig(tx, existing.id, config);
      await freeCollidingRef(tx, existing.id);
      await setAccountStatus(tx, existing.id, "active", null);
      await resolveNotice(tx, existing.id, "needs_reconnect");
      return { account: (await getAccount(tx, existing.id))!, reconnected: true };
    }
    const created = await createAccount(tx, { sourceId: source.id, provider: provider.id, services, principalRef: principal, accountLabel: label, config });
    await storeCredential(tx, kek, created, tokens, { scopes: grant.scopes, expiresAt: null });
    return { account: created, reconnected: false };
  });
}

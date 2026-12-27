import { automationApi } from "../api-automation.ts";
import { describeError } from "../hooks.ts";
import type { AccountCalls, PickedAccount } from "../components/account/calls.ts";
import { accountKind } from "../lib/format.ts";
import { ApiError } from "../lib/passkey-fetch.ts";
import { connectorErrorCopy, providerLabel, safeAuthorizeUrl, serviceLabel, type ConnectorAccountView, type ConnectPlacementBody } from "../lib/automation.ts";
import { withReauth } from "../lib/passkey-ceremony.ts";

/** One line for a failed action: the connector routes' codes in words, anything else as it came. */
export function actionError(e: unknown): string {
  return e instanceof ApiError ? connectorErrorCopy(e.code, describeError(e)) : describeError(e);
}

/**
 * The owner's transport for the shared account components. The passkey is
 * asked for only where the server wants it; a refusal the server explained
 * keeps its own sentence.
 */
export const OWNER_CALLS: AccountCalls = {
  get: (id, path) => automationApi.accountGet(id, path),
  send: (id, path, body) => withReauth(() => automationApi.accountSend(id, path, body)),
  errorText: (e) => (e instanceof ApiError && typeof e.body.message === "string" && e.body.message !== "" ? e.body.message : actionError(e)),
  codeOf: (e) => (e instanceof ApiError ? e.code : null),
  bodyOf: (e) => (e instanceof ApiError ? e.body : {}),
};

/** The account as the shared components take it. */
export const picked = (a: ConnectorAccountView): PickedAccount => ({ id: a.id, label: a.account_label, provider: a.provider, services: a.services, enabled: a.enabled });

/** "Google · Gmail": one address may stand on several accounts. */
export const kindOf = (a: ConnectorAccountView) => accountKind(providerLabel(a.provider), a.services.map((s) => serviceLabel(a.provider, s)));

/** Sends the browser to the provider's consent page, or says why it will not. */
export async function goToConsent(
  provider: string,
  sourceId: string,
  services: string[],
  accountId?: string,
  placement?: ConnectPlacementBody,
): Promise<void> {
  // A placement that widens a read asks for a passkey step-up first; the start is then sent once more.
  const { authorize_url } = await withReauth(() => automationApi.startConnect(provider, sourceId, services, accountId, placement));
  const target = safeAuthorizeUrl(authorize_url);
  if (!target) throw new Error("The server returned a consent address that is not https. Nothing was opened.");
  window.location.assign(target);
}

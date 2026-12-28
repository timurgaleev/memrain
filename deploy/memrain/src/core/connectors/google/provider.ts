/**
 * The Google provider: OAuth 2.0 authorization code with PKCE against Google's
 * endpoints, read-only Calendar, Gmail and Drive access, and the account
 * identified by its verified email from the OpenID userinfo endpoint.
 *
 * Scopes are the minimum: `openid email` to learn which account connected,
 * plus `calendar.readonly` for a calendar source, `gmail.readonly` for a
 * mailbox source, `drive.readonly` for a drive source and `contacts.readonly`
 * for a contacts source. Drive and Contacts are asked for
 * only when the owner connects a drive source, never as a companion of a
 * calendar or mailbox connect (`explicitOnly`); a grant Google folds it into
 * anyway is accepted, since it was not requested. The connect flow refuses any grant that differs from what it
 * asked for, so `include_granted_scopes` is never sent. Google still combines
 * every scope a user granted one OAuth client into the grant
 * (developers.google.com/identity/protocols/oauth2/web-server, "Incremental
 * authorization"), and revoking any token of it revokes them all; so a connect
 * also asks for the scopes the brain's other Google accounts hold
 * (`combinedGrants`), which keeps the grant equal to the request.
 * `prompt=consent` makes Google issue a refresh token on a reconnect too; it
 * only issues one on the first consent otherwise.
 *
 * The client is the operator's own (MEMRAIN_GOOGLE_OAUTH_CLIENT_ID and
 * MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET, or a bring-your-own client stored sealed
 * in the vault, which wins), never a shared one.
 *
 * Refresh-token lifetime: while the client's consent screen is in "Testing"
 * with an External user type, Google expires a refresh token after 7 days
 * unless the only scopes are name, email and profile, and calendar.readonly and
 * gmail.readonly are not among those. Such an account goes to `needs_reconnect` weekly until the
 * app is published. Google also keeps at most 100 refresh tokens per account
 * per client and silently invalidates the oldest past that.
 * (developers.google.com/identity/protocols/oauth2, "Refresh token expiration")
 */
import type { FetchFn } from "../client.ts";
import type { ConnectorProvider, ProviderIdentity } from "../providers.ts";
import { LONG_HISTORY, NO_LINK } from "../model.ts";
import { DEFAULT_HISTORY_DAYS, googleCalendarAdapter, GOOGLE_API_ORIGIN } from "./calendar.ts";
import { googleDriveAdapter, GOOGLE_DRIVE_SERVICE } from "./drive.ts";
import { DEFAULT_MAIL_HISTORY_DAYS, googleGmailAdapter, GOOGLE_GMAIL_SERVICE } from "./gmail.ts";
import { googleContactsAdapter, GOOGLE_CONTACTS_READONLY, GOOGLE_CONTACTS_SERVICE, PEOPLE_API_ORIGIN } from "./contacts.ts";

export const GOOGLE_CALENDAR_READONLY = "https://www.googleapis.com/auth/calendar.readonly";
export const GOOGLE_GMAIL_READONLY = "https://www.googleapis.com/auth/gmail.readonly";
export const GOOGLE_DRIVE_READONLY = "https://www.googleapis.com/auth/drive.readonly";
export const GMAIL_API_ORIGIN = "https://gmail.googleapis.com";
/**
 * Gmail meters 6,000 quota units a minute per user, and a full thread read
 * costs 120 (developers.google.com/workspace/gmail/api/reference/quota): one
 * request every 1.25 s stays under it even when every request reads a thread.
 */
export const GMAIL_MIN_SPACING_MS = 1_250;
const GOOGLE_EMAIL_SCOPE_URL = "https://www.googleapis.com/auth/userinfo.email";
const USERINFO_URL = "https://openidconnect.googleapis.com/v1/userinfo";
const IDENTITY_TIMEOUT_MS = 15_000;
const MAX_USERINFO_BYTES = 16 * 1024;
/** Google's `sub`: the account's id, a decimal string that never changes when the address does. */
const GOOGLE_SUB_RE = /^[0-9]{1,200}$/;

async function identify(fetch: FetchFn, accessToken: string): Promise<ProviderIdentity> {
  const res = await fetch(USERINFO_URL, {
    method: "GET",
    redirect: "manual",
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
    signal: AbortSignal.timeout(IDENTITY_TIMEOUT_MS),
  });
  if (res.status !== 200) throw new Error(`userinfo answered HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > MAX_USERINFO_BYTES) throw new Error("userinfo response is too large");
  const body = JSON.parse(text) as { sub?: unknown; email?: unknown; email_verified?: unknown };
  // An unverified address could name a mailbox the owner does not hold.
  if (typeof body.email !== "string" || body.email === "" || body.email_verified !== true) {
    throw new Error("userinfo has no verified email");
  }
  // `sub` tells one Google user from another under a reused or renamed address, and the accounts that share one
  // combined grant apart from those that do not. Google always sends it; an answer without one names nobody.
  if (typeof body.sub !== "string" || !GOOGLE_SUB_RE.test(body.sub)) throw new Error("userinfo has no subject");
  return { label: body.email.trim().toLowerCase(), userId: body.sub };
}

export function googleProvider(): ConnectorProvider {
  return {
    id: "google",
    authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    revokeUrl: "https://oauth2.googleapis.com/revoke",
    baseScopes: ["openid", "email"],
    services: {
      calendar: { scopes: [GOOGLE_CALENDAR_READONLY], sourceKinds: ["calendar"], history: { kind: "calendar", defaultDays: DEFAULT_HISTORY_DAYS, choices: LONG_HISTORY } },
      gmail: { scopes: [GOOGLE_GMAIL_READONLY], sourceKinds: ["mailbox"], history: { kind: "mail", defaultDays: DEFAULT_MAIL_HISTORY_DAYS, choices: LONG_HISTORY }, apiOrigin: GMAIL_API_ORIGIN, minSpacingMs: GMAIL_MIN_SPACING_MS },
      // Drive is read only where the owner connected it: a Gmail or Calendar connect never asks for it.
      [GOOGLE_DRIVE_SERVICE]: { scopes: [GOOGLE_DRIVE_READONLY], sourceKinds: ["drive"], history: "all", explicitOnly: true },
      // Contacts likewise, into an owner-only contacts source (migration 234).
      [GOOGLE_CONTACTS_SERVICE]: { scopes: [GOOGLE_CONTACTS_READONLY], sourceKinds: ["contacts"], history: "all", noLink: NO_LINK.google_contacts, apiOrigin: PEOPLE_API_ORIGIN, explicitOnly: true },
    },
    combinedGrants: true,
    learnsUserIdOnRenewal: true,
    authorizeParams: { access_type: "offline", prompt: "consent" },
    // Google answers the `email` request with the scope's full URL.
    normalizeScope: scope => (scope === GOOGLE_EMAIL_SCOPE_URL ? "email" : scope),
    identify: ({ fetch, accessToken }) => identify(fetch, accessToken),
    sync: {
      apiOrigin: GOOGLE_API_ORIGIN,
      // An account syncs one service: its source holds one kind (mailbox, calendar or drive).
      adapter: (account, ctx) => {
        const services = account.services ?? [];
        if (services.includes(GOOGLE_GMAIL_SERVICE)) return googleGmailAdapter(account, ctx);
        if (services.includes(GOOGLE_DRIVE_SERVICE)) return googleDriveAdapter(account, ctx);
        if (services.includes(GOOGLE_CONTACTS_SERVICE)) return googleContactsAdapter(account, ctx);
        return googleCalendarAdapter(account, ctx);
      },
    },
  };
}

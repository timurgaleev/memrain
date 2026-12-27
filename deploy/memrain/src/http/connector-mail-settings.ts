/**
 * A mail account's bulk mail setting (core/connectors/mail-tiers.ts), for the
 * admin's Connections page (admin-connectors.ts), on an account the caller
 * already checked: `record` (the default)
 * keeps bulk mail no model reads; `none` leaves bulk mail no one known wrote
 * unstored from the next sync on. Saved in the account's config.
 */
import { setAccountConfig, type ConnectorAccount } from "../core/connectors/accounts.ts";
import { MAIL_SERVICES, MAIL_TIERS_CONFIG, MAIL_TIERS_SETTINGS, mailTiersSetting } from "../core/connectors/mail-tiers.ts";
import { ACCOUNT_NOT_FOUND, type AccountActor } from "./connector-account-actions.ts";
import type { PickerDeps } from "./connector-pickers.ts";

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** The refusal for an account that reads no mail. */
export function noMail(account: ConnectorAccount): Response | null {
  if (account.services.some((s) => MAIL_SERVICES.includes(s))) return null;
  return json({ error: "no_mail", message: "Only a Gmail or Outlook mail account has mail tiers." }, 400);
}

export function mailTiers(account: ConnectorAccount): Response {
  return noMail(account) ?? json({ account_id: account.id, mail_tiers: mailTiersSetting(account.config) });
}

/** Save `mail_tiers`, one of MAIL_TIERS_SETTINGS. */
export async function saveMailTiers(account: ConnectorAccount, deps: PickerDeps, body: Record<string, unknown> | null, by: AccountActor): Promise<Response> {
  const refused = noMail(account);
  if (refused) return refused;
  const value = body?.mail_tiers;
  if (typeof value !== "string" || !(MAIL_TIERS_SETTINGS as readonly string[]).includes(value)) {
    return json({ error: "invalid_mail_tiers", message: `mail_tiers is one of: ${MAIL_TIERS_SETTINGS.join(", ")}` }, 400);
  }
  return deps.storage.engine().transaction(async (tx) => {
    const before = await by.lock(tx);
    if (before === null) return json(ACCOUNT_NOT_FOUND, 404);
    await setAccountConfig(tx, account.id, { [MAIL_TIERS_CONFIG]: value });
    await by.audit(tx, { from: mailTiersSetting(before.config), to: value });
    return json({ ok: true, account_id: account.id, mail_tiers: value });
  });
}

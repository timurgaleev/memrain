/**
 * Re-seal every connector secret, every redacted original the secret store
 * keeps under the same key, every Slack or Teams notification channel URL and
 * the Telegram bot token, the SMTP password and the key that signs email
 * unsubscribe links, under a new key-encryption key.
 *
 * Every table is rewritten in one transaction: if any row fails to open
 * under the old key (damaged, or sealed by a key that is not loaded) nothing is
 * changed and every row stays readable with the old key. Rows already under
 * the new key are skipped, so a rotation that is run again is a no-op.
 */
import type { Engine } from "../engine/interface.ts";
import {
  credentialAad, emailUnsubscribeKeyAad, notificationChannelAad, oauthClientAad, oauthStateAad, seal, smtpPasswordAad, telegramBotTokenAad,
  unseal, VaultError, webhookTokenAad, type Kek,
} from "./vault.ts";
import { secretStoreAad } from "../secret-store.ts";

export interface RotationResult {
  credentials: number;
  /** Tokens queued to be revoked at the provider, still pending. */
  revocations: number;
  oauthClients: number;
  oauthStates: number;
  secretOriginals: number;
  notificationChannels: number;
  telegramBot: number;
  /** Kept copies of inbound webhook links. */
  webhookLinks: number;
  /** The SMTP password and the unsubscribe signing key (email_transport). */
  emailSecrets: number;
}

interface SealedRow {
  kek_id: string;
  nonce: string;
  ciphertext: string;
}

export async function rotateKek(engine: Engine, oldKeys: Kek | readonly Kek[], next: Kek): Promise<RotationResult> {
  return engine.transaction(async (tx) => {
    await tx.query(`LOCK TABLE connector_credentials, connector_revocations, connector_oauth_clients, connector_oauth_states, secret_store, notification_channels, telegram_bot, email_transport, webhook_tokens IN SHARE ROW EXCLUSIVE MODE`);

    // scope: operator-only key rotation reseals every credential in the brain
    const creds = await tx.query<SealedRow & { account_id: string; provider: string }>(
      `SELECT c.account_id, a.provider, c.kek_id, c.nonce, c.ciphertext
         FROM connector_credentials c JOIN connector_accounts a ON a.id = c.account_id
        WHERE c.kek_id <> $1 ORDER BY c.account_id`,
      [next.id],
    );
    for (const row of creds.rows) {
      const plain = unseal(oldKeys, row, credentialAad(row.account_id, row.provider, row.kek_id));
      const sealed = seal(next, plain, credentialAad(row.account_id, row.provider, next.id));
      await tx.query(
        `UPDATE connector_credentials SET kek_id = $2, nonce = $3, ciphertext = $4, rotated_at = NOW(), updated_at = NOW()
          WHERE account_id = $1`,
        [row.account_id, sealed.kek_id, sealed.nonce, sealed.ciphertext],
      );
    }

    // Sealed as the account's credential was (its AAD names the account and provider the row keeps); only pending rows hold one.
    const queued = await tx.query<SealedRow & { id: string; account_id: string; provider: string }>(
      `SELECT id::text AS id, account_id::text AS account_id, provider, kek_id, nonce, ciphertext FROM connector_revocations
        WHERE state = 'pending' AND kek_id <> $1 ORDER BY id`,
      [next.id],
    );
    for (const row of queued.rows) {
      const plain = unseal(oldKeys, row, credentialAad(row.account_id, row.provider, row.kek_id));
      const sealed = seal(next, plain, credentialAad(row.account_id, row.provider, next.id));
      await tx.query(
        `UPDATE connector_revocations SET kek_id = $2, nonce = $3, ciphertext = $4, updated_at = NOW() WHERE id = $1::bigint`,
        [row.id, sealed.kek_id, sealed.nonce, sealed.ciphertext],
      );
    }

    const clients = await tx.query<SealedRow & { provider: string; client_id: string }>(
      `SELECT provider, client_id, kek_id, nonce, ciphertext FROM connector_oauth_clients WHERE kek_id <> $1 ORDER BY provider`,
      [next.id],
    );
    for (const row of clients.rows) {
      const plain = unseal(oldKeys, row, oauthClientAad(row.provider, row.client_id, row.kek_id));
      const sealed = seal(next, plain, oauthClientAad(row.provider, row.client_id, next.id));
      await tx.query(
        `UPDATE connector_oauth_clients SET kek_id = $2, nonce = $3, ciphertext = $4, rotated_at = NOW(), updated_at = NOW()
          WHERE provider = $1`,
        [row.provider, sealed.kek_id, sealed.nonce, sealed.ciphertext],
      );
    }

    // scope: operator-only key rotation reseals every pending connect state; an admin consent seals no verifier
    const states = await tx.query<{ state_hash: string; provider: string; kek_id: string; nonce: string; pkce_verifier_enc: string }>(
      `SELECT state_hash, provider, kek_id, nonce, pkce_verifier_enc FROM connector_oauth_states
        WHERE kek_id <> $1 AND purpose = 'connect' ORDER BY state_hash`,
      [next.id],
    );
    for (const row of states.rows) {
      const plain = unseal(oldKeys, { kek_id: row.kek_id, nonce: row.nonce, ciphertext: row.pkce_verifier_enc },
        oauthStateAad(row.state_hash, row.provider, row.kek_id));
      const sealed = seal(next, plain, oauthStateAad(row.state_hash, row.provider, next.id));
      await tx.query(
        `UPDATE connector_oauth_states SET kek_id = $2, nonce = $3, pkce_verifier_enc = $4 WHERE state_hash = $1`,
        [row.state_hash, sealed.kek_id, sealed.nonce, sealed.ciphertext],
      );
    }

    // scope: operator-only key rotation reseals every kept redacted original
    const originals = await tx.query<SealedRow & { id: string; source_id: string; fingerprint: string }>(
      `SELECT id::text AS id, source_id, fingerprint, kek_id, nonce, ciphertext FROM secret_store WHERE kek_id <> $1 ORDER BY id`,
      [next.id],
    );
    for (const row of originals.rows) {
      const plain = unseal(oldKeys, row, secretStoreAad(row.source_id, row.fingerprint, row.kek_id));
      const sealed = seal(next, plain, secretStoreAad(row.source_id, row.fingerprint, next.id));
      await tx.query(
        `UPDATE secret_store SET kek_id = $2, nonce = $3, ciphertext = $4, updated_at = NOW() WHERE id = $1`,
        [row.id, sealed.kek_id, sealed.nonce, sealed.ciphertext],
      );
    }

    const channels = await tx.query<SealedRow & { id: string; type: string }>(
      `SELECT id::text AS id, type, kek_id, nonce, ciphertext FROM notification_channels
        WHERE ciphertext IS NOT NULL AND kek_id <> $1 ORDER BY id`,
      [next.id],
    );
    for (const row of channels.rows) {
      const plain = unseal(oldKeys, row, notificationChannelAad(row.id, row.type, row.kek_id));
      const sealed = seal(next, plain, notificationChannelAad(row.id, row.type, next.id));
      await tx.query(
        `UPDATE notification_channels SET kek_id = $2, nonce = $3, ciphertext = $4, updated_at = NOW() WHERE id = $1`,
        [row.id, sealed.kek_id, sealed.nonce, sealed.ciphertext],
      );
    }

    // scope: operator-only key rotation reseals the one bot token
    const bot = await tx.query<{ token_kek_id: string; token_nonce: string; token_ciphertext: string }>(
      `SELECT token_kek_id, token_nonce, token_ciphertext FROM telegram_bot WHERE id = 1 AND token_kek_id <> $1`,
      [next.id],
    );
    for (const row of bot.rows) {
      const plain = unseal(oldKeys, { kek_id: row.token_kek_id, nonce: row.token_nonce, ciphertext: row.token_ciphertext },
        telegramBotTokenAad(row.token_kek_id));
      const sealed = seal(next, plain, telegramBotTokenAad(next.id));
      await tx.query(
        `UPDATE telegram_bot SET token_kek_id = $1, token_nonce = $2, token_ciphertext = $3, updated_at = now() WHERE id = 1`,
        [sealed.kek_id, sealed.nonce, sealed.ciphertext],
      );
    }

    // scope: operator-only key rotation reseals the kept copy of every person's link
    const links = await tx.query<SealedRow & { integration: string; owner_key: string; token_hash: string }>(
      `SELECT integration, owner_key, token_hash, token_kek_id AS kek_id, token_nonce AS nonce, token_ciphertext AS ciphertext
         FROM webhook_tokens WHERE token_kek_id <> $1 ORDER BY integration, owner_key`,
      [next.id],
    );
    for (const row of links.rows) {
      // Only a convenience copy: one that does not open is dropped and made anew by the next recording, never a reason to stop.
      let sealed: { kek_id: string | null; nonce: string | null; ciphertext: string | null } = { kek_id: null, nonce: null, ciphertext: null };
      try {
        sealed = seal(next, unseal(oldKeys, row, webhookTokenAad(row.integration, row.token_hash, row.kek_id)), webhookTokenAad(row.integration, row.token_hash, next.id));
      } catch (e) {
        if (!(e instanceof VaultError)) throw e;
      }
      await tx.query(
        `UPDATE webhook_tokens SET token_kek_id = $3, token_nonce = $4, token_ciphertext = $5 WHERE integration = $1 AND owner_key = $2`,
        [row.integration, row.owner_key, sealed.kek_id, sealed.nonce, sealed.ciphertext],
      );
    }

    // scope: operator-only key rotation reseals the SMTP password and the unsubscribe key
    const email = (await tx.query<{
      password_host: string | null; password_user: string | null; password_kek_id: string | null; password_nonce: string | null;
      password_ciphertext: string | null; unsubscribe_kek_id: string | null; unsubscribe_nonce: string | null; unsubscribe_ciphertext: string | null;
    }>(`SELECT password_host, password_user, password_kek_id, password_nonce, password_ciphertext,
               unsubscribe_kek_id, unsubscribe_nonce, unsubscribe_ciphertext FROM email_transport WHERE id = 1`)).rows[0];
    let emailSecrets = 0;
    if (email?.password_kek_id && email.password_kek_id !== next.id) {
      const host = email.password_host ?? "";
      const user = email.password_user ?? "";
      const plain = unseal(oldKeys, { kek_id: email.password_kek_id, nonce: email.password_nonce!, ciphertext: email.password_ciphertext! },
        smtpPasswordAad(host, user, email.password_kek_id));
      const sealed = seal(next, plain, smtpPasswordAad(host, user, next.id));
      await tx.query(
        `UPDATE email_transport SET password_kek_id = $1, password_nonce = $2, password_ciphertext = $3, updated_at = now() WHERE id = 1`,
        [sealed.kek_id, sealed.nonce, sealed.ciphertext],
      );
      emailSecrets++;
    }
    if (email?.unsubscribe_kek_id && email.unsubscribe_kek_id !== next.id) {
      const plain = unseal(oldKeys, { kek_id: email.unsubscribe_kek_id, nonce: email.unsubscribe_nonce!, ciphertext: email.unsubscribe_ciphertext! },
        emailUnsubscribeKeyAad(email.unsubscribe_kek_id));
      const sealed = seal(next, plain, emailUnsubscribeKeyAad(next.id));
      await tx.query(
        `UPDATE email_transport SET unsubscribe_kek_id = $1, unsubscribe_nonce = $2, unsubscribe_ciphertext = $3, updated_at = now() WHERE id = 1`,
        [sealed.kek_id, sealed.nonce, sealed.ciphertext],
      );
      emailSecrets++;
    }

    return {
      credentials: creds.rows.length, revocations: queued.rows.length, oauthClients: clients.rows.length, oauthStates: states.rows.length,
      secretOriginals: originals.rows.length, notificationChannels: channels.rows.length, telegramBot: bot.rows.length, webhookLinks: links.rows.length, emailSecrets,
    };
  });
}

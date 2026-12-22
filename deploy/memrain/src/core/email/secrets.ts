/**
 * The two email secrets in the single email_transport row (migration 252),
 * both sealed by the connector vault under the KEK:
 *
 *   the SMTP password  AAD names the server and user it was saved for; it is
 *                      opened only to send through that same server as that
 *                      same user, so a changed host or user (or a stolen admin
 *                      session that changes them) never carries it elsewhere.
 *   the unsubscribe    32 random bytes made on first use; List-Unsubscribe
 *   signing key        links are HMACs under it (unsubscribe.ts). A KEK
 *                      rotation reseals it (vault-rotate.ts), so links in
 *                      mail already sent keep working.
 *
 * Neither is ever returned by a route, logged or stored in the clear.
 */
import { randomBytes } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { emailUnsubscribeKeyAad, loadKek, seal, smtpPasswordAad, unseal, VaultError } from "../connectors/vault.ts";

export class EmailSecretError extends Error {
  constructor(readonly code: "vault_unavailable" | "bad_password" | "no_server", message: string) {
    super(message);
    this.name = "EmailSecretError";
  }
}

const MAX_PASSWORD = 1024;

interface Row {
  password_host: string | null;
  password_user: string | null;
  password_kek_id: string | null;
  password_nonce: string | null;
  password_ciphertext: string | null;
  password_updated_at: string | null;
  unsubscribe_kek_id: string | null;
  unsubscribe_nonce: string | null;
  unsubscribe_ciphertext: string | null;
}

async function readRow(engine: Pick<Engine, "query">): Promise<Row | null> {
  const r = await engine.query<Row>(
    `SELECT password_host, password_user, password_kek_id, password_nonce, password_ciphertext,
            password_updated_at::text AS password_updated_at, unsubscribe_kek_id, unsubscribe_nonce, unsubscribe_ciphertext
       FROM email_transport WHERE id = 1`,
  );
  return r.rows[0] ?? null;
}

/** Seal the password for `host` and `user` (the settings it will be sent with). */
export async function saveSmtpPassword(engine: Engine, password: unknown, host: string, user: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
   
  if (typeof password !== "string" || password === "" || password.length > MAX_PASSWORD || /[\0\r\n]/.test(password)) {
    throw new EmailSecretError("bad_password", `the password is one line of at most ${MAX_PASSWORD} characters`);
  }
  if (host === "") throw new EmailSecretError("no_server", "set the SMTP server before the password");
  const load = loadKek(env);
  if (load.kek === null) throw new EmailSecretError("vault_unavailable", "the connector key is not set, so the password cannot be stored");
  const sealed = seal(load.kek, password, smtpPasswordAad(host, user, load.kek.id));
  await engine.query(
    `INSERT INTO email_transport (id, password_host, password_user, password_kek_id, password_nonce, password_ciphertext, password_updated_at, updated_at)
     VALUES (1, $1, $2, $3, $4, $5, now(), now())
     ON CONFLICT (id) DO UPDATE SET password_host = $1, password_user = $2, password_kek_id = $3, password_nonce = $4,
       password_ciphertext = $5, password_updated_at = now(), updated_at = now()`,
    [host, user, sealed.kek_id, sealed.nonce, sealed.ciphertext],
  );
}

export async function removeSmtpPassword(engine: Engine): Promise<boolean> {
  const r = await engine.query(
    `UPDATE email_transport SET password_host = NULL, password_user = NULL, password_kek_id = NULL, password_nonce = NULL,
            password_ciphertext = NULL, password_updated_at = NULL, updated_at = now()
      WHERE id = 1 AND password_ciphertext IS NOT NULL RETURNING id`,
  );
  return r.rows.length > 0;
}

export interface PasswordState {
  set: boolean;
  /** Saved for a server or user other than the settings name now: it is not sent until entered again. */
  stale: boolean;
  updated_at: string | null;
}

/** Whether a password is saved, and whether it matches the current server and user. Never the password. */
export async function smtpPasswordState(engine: Engine, host: string | null, user: string | null): Promise<PasswordState> {
  const row = await readRow(engine);
  if (!row?.password_ciphertext) return { set: false, stale: false, updated_at: null };
  return { set: true, stale: row.password_host !== host || (row.password_user ?? "") !== (user ?? ""), updated_at: row.password_updated_at };
}

/**
 * The password for `host` and `user`, or null when none is saved. A code
 * when it cannot be opened: saved for another server or user, the key is
 * not loaded, or the record fails authentication.
 */
export async function openSmtpPassword(engine: Engine, host: string, user: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null | { code: string }> {
  const row = await readRow(engine);
  if (!row?.password_ciphertext) return null;
  if (row.password_host !== host || (row.password_user ?? "") !== user) return { code: "password_for_other_server" };
  const load = loadKek(env);
  if (load.kek === null) return { code: "vault_unavailable" };
  try {
    return unseal(load.kek, { kek_id: row.password_kek_id!, nonce: row.password_nonce!, ciphertext: row.password_ciphertext },
      smtpPasswordAad(host, user, row.password_kek_id!));
  } catch (e) {
    if (e instanceof VaultError) return { code: "vault_unreadable" };
    throw e;
  }
}

/** The unsubscribe signing key, made and sealed on first use; null when the vault key is not loaded or the record does not open. */
export async function unsubscribeKey(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<Buffer | null> {
  const load = loadKek(env);
  if (load.kek === null) return null;
  const kek = load.kek;
  const open = (row: Row | null): Buffer | null => {
    if (!row?.unsubscribe_ciphertext) return null;
    try {
      return Buffer.from(unseal(kek, { kek_id: row.unsubscribe_kek_id!, nonce: row.unsubscribe_nonce!, ciphertext: row.unsubscribe_ciphertext },
        emailUnsubscribeKeyAad(row.unsubscribe_kek_id!)), "base64");
    } catch (e) {
      if (e instanceof VaultError) return null;
      throw e;
    }
  };
  const existing = await readRow(engine);
  if (existing?.unsubscribe_ciphertext) return open(existing);
  const sealed = seal(kek, randomBytes(32).toString("base64"), emailUnsubscribeKeyAad(kek.id));
  // Two first uses at once: the row that lands first wins and both read it back.
  await engine.query(
    `INSERT INTO email_transport (id, unsubscribe_kek_id, unsubscribe_nonce, unsubscribe_ciphertext) VALUES (1, $1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET unsubscribe_kek_id = $1, unsubscribe_nonce = $2, unsubscribe_ciphertext = $3, updated_at = now()
      WHERE email_transport.unsubscribe_ciphertext IS NULL`,
    [sealed.kek_id, sealed.nonce, sealed.ciphertext],
  );
  return open(await readRow(engine));
}

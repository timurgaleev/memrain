/**
 * Admin routes for email delivery (core/email/*):
 *
 *   GET  /admin/api/email                    whether email can send, what is missing, the password's state (never the password)
 *   POST /admin/api/email/password           {password} sealed for the current server and user (step-up)
 *   POST /admin/api/email/password/remove    delete the stored password
 *   POST /admin/api/email/test               one test message to the owner's address (or {to} when the owner has none)
 *
 * The server, port, security, user and From are ordinary settings
 * (MEMRAIN_SMTP_*), saved through the settings routes with their own
 * step-up. Dispatched from handleAdminApi after its gates (admin session,
 * same-origin on writes, post-enroll cooldown). Errors carry fixed codes and
 * fixed sentences; a mail server's own reply text is never passed on.
 */
import type { Engine } from "../core/engine/interface.ts";
import { loadKek } from "../core/connectors/vault.ts";
import { ownerMemberId } from "../core/brain-owner.ts";
import { checkSmtpHost, checkSmtpUser, smtpSettings, SMTP_HOST, SMTP_USER } from "../core/email/config.ts";
import { EmailSecretError, removeSmtpPassword, saveSmtpPassword, smtpPasswordState } from "../core/email/secrets.ts";
import { sendTestEmail } from "../core/email/index.ts";
import { checkAddress, EmailInputError } from "../core/email/message.ts";
import { httpsOrigin } from "../core/email/unsubscribe.ts";
import { readBodyWithCap } from "./body_limit.ts";

const MAX_BODY = 4096;
const TEST_COOLDOWN_MS = 60_000;
let lastTest = 0;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** What each failure code means to the owner. */
const MESSAGES: Record<string, string> = {
  not_configured: "Fill in the server and the From address first.",
  password_missing: "Save the password first.",
  password_for_other_server: "The server or user name changed since the password was saved. Enter the password again.",
  vault_unavailable: "The connector key is not loaded, so the password cannot be opened.",
  vault_unreadable: "The stored password could not be opened. Enter it again.",
  auth_rejected: "The server refused the user name or password. Microsoft 365 and Google Workspace accept only an app password or a relay here.",
  auth_unsupported: "The server offers no sign-in method Memrain supports (PLAIN or LOGIN).",
  tls_failed: "The server's certificate could not be verified for this host name.",
  starttls_unavailable: "The server does not offer an encrypted connection (STARTTLS) on this port. Try port 465 with TLS.",
  plaintext_refused: "An unencrypted connection is allowed only to a mail relay on this same machine.",
  private_host: "The server is on a private network address, which Memrain does not send to.",
  dns_failed: "The server's name could not be found.",
  connect_failed: "The server could not be reached on this port.",
  connection_closed: "The server closed the connection.",
  timeout: "The server did not answer in time.",
  network: "The server could not be reached.",
  protocol_error: "The server answered in a way Memrain does not understand.",
  sender_rejected: "The server refused the From address. Use an address this account may send from.",
  recipient_rejected: "The server refused the recipient address.",
  relay_denied: "The server does not let this account send to that address. Check the user name, the From address and the relay settings.",
  message_rejected: "The server refused the message.",
  deferred: "The server asked to try again later.",
  bad_address: "The address is not a valid email address.",
  bad_header: "The From name holds characters an email header cannot carry.",
};

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  const read = await readBodyWithCap(req, MAX_BODY);
  if (!read.ok) return null;
  try {
    const v = JSON.parse(new TextDecoder().decode(read.buf)) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The owner's email from the owner member, or null. */
async function ownerEmail(engine: Engine): Promise<string | null> {
  const id = await ownerMemberId(engine);
  if (id === null) return null;
  const r = await engine.query<{ email: string | null }>(`SELECT email FROM members WHERE id = $1 AND status = 'enabled'`, [id]);
  return r.rows[0]?.email ?? null;
}

/** The host and user the password belongs to: the settings as they are now. */
function currentServer(env: NodeJS.ProcessEnv): { host: string | null; user: string } {
  const host = checkSmtpHost(env[SMTP_HOST] ?? "");
  return { host: (env[SMTP_HOST] ?? "").trim() === "" ? null : host, user: checkSmtpUser(env[SMTP_USER] ?? "") ?? "" };
}

export async function handleAdminEmail(req: Request, url: URL, engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<Response | null> {
  const p = url.pathname;
  if (p === "/admin/api/email" && req.method === "GET") {
    const read = smtpSettings(env);
    const kek = loadKek(env);
    const server = currentServer(env);
    const password = await smtpPasswordState(engine, server.host, server.user);
    return json({
      ready: read.ok && kek.kek !== null && (server.user === "" || (password.set && !password.stale)),
      problems: read.ok ? [] : read.problems,
      vault: kek.kek !== null ? { ready: true } : { ready: false, reason: kek.reason },
      password,
      needs_password: server.user !== "",
      owner_email: await ownerEmail(engine),
      unsubscribe_links: httpsOrigin(env) !== null,
    });
  }
  if (req.method !== "POST") return null;
  if (p === "/admin/api/email/password") {
    const body = await readBody(req);
    if (body === null) return json({ error: "bad_request", message: "Send {\"password\": \"...\"}." }, 400);
    const server = currentServer(env);
    try {
      await saveSmtpPassword(engine, body.password, server.host ?? "", server.user, env);
    } catch (e) {
      if (e instanceof EmailSecretError) return json({ error: e.code, message: e.message }, e.code === "vault_unavailable" ? 409 : 400);
      throw e;
    }
    return json({ ok: true, password: await smtpPasswordState(engine, server.host, server.user) });
  }
  if (p === "/admin/api/email/password/remove") {
    return json({ ok: true, removed: await removeSmtpPassword(engine) });
  }
  if (p === "/admin/api/email/test") {
    const body = await readBody(req);
    if (body === null) return json({ error: "bad_request", message: "Send a JSON object." }, 400);
    const owner = await ownerEmail(engine);
    let to = owner;
    if (to === null) {
      if (typeof body.to !== "string") return json({ error: "no_address", message: "Enter the address to send the test to." }, 400);
      try {
        to = checkAddress(body.to.trim(), "address");
      } catch (e) {
        if (e instanceof EmailInputError) return json({ error: "bad_address", message: MESSAGES.bad_address }, 400);
        throw e;
      }
    }
    if (Date.now() - lastTest < TEST_COOLDOWN_MS) return json({ error: "rate_limited", message: "A test email was just sent; wait a minute." }, 429);
    lastTest = Date.now();
    const r = await sendTestEmail(engine, to, { env });
    if (r.ok) return json({ ok: true, to });
    return json({ error: r.code, message: MESSAGES[r.code] ?? "The email could not be sent.", permanent: r.permanent }, 502);
  }
  return null;
}

/** Tests reset the one-a-minute test cooldown. */
export function __resetEmailTestCooldown(): void {
  lastTest = 0;
}

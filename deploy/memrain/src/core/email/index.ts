/**
 * Email delivery for the morning digest. Callers use two functions:
 *
 *   emailTransportConfigured(env)  the SMTP settings are complete and the vault key is loaded
 *   sendDigestEmail(engine, {to, subject, html, text, unsubscribeUrl})
 *                                  one message; { ok: true } or { ok: false, code, permanent }
 *
 * and, around them, emailUnsubscribeUrl (unsubscribe.ts) to make the link,
 * recordEmailOutcome (destinations.ts) after each send, and
 * provideEmailDestinationPause for the store that can pause a destination.
 *
 * Sending goes through an EmailTransport. SMTP is the one there is
 * (smtp.ts); an API adapter (Amazon SES, Postmark, Resend) is another
 * implementation of the same interface, picked in emailTransport(), and no
 * caller changes.
 */
import type { Engine } from "../engine/interface.ts";
import { loadKek } from "../connectors/vault.ts";
import { buildMessage, EmailInputError, type BuiltMessage, type Mailbox } from "./message.ts";
import { smtpSend, type SmtpOptions } from "./smtp.ts";
import { smtpSettings, type SmtpSettings } from "./config.ts";
import { openSmtpPassword } from "./secrets.ts";
import { httpsOrigin } from "./unsubscribe.ts";

export type EmailSendResult = { ok: true } | { ok: false; code: string; permanent: boolean };

export interface DigestEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  unsubscribeUrl: string;
}

/** One way to hand a built message to a mail service. */
export interface EmailTransport {
  send(message: BuiltMessage, from: Mailbox): Promise<EmailSendResult>;
}

export interface EmailSendOptions {
  env?: NodeJS.ProcessEnv;
  /** Replaces the transport (tests). */
  transport?: EmailTransport;
  /** Extra SMTP options: a test's lookup, CA and timeouts. */
  smtp?: Partial<Pick<SmtpOptions, "lookup" | "ca" | "connectTimeoutMs" | "replyTimeoutMs" | "totalTimeoutMs">>;
  now?: Date;
}

/** True when the SMTP settings are complete and valid and the vault key (for the password and the unsubscribe key) is loaded. */
export function emailTransportConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return smtpSettings(env).ok && loadKek(env).kek !== null;
}

/** Our name in EHLO: the brain's public host, else the From domain. */
function heloName(settings: SmtpSettings, env: NodeJS.ProcessEnv): string {
  const origin = httpsOrigin(env);
  if (origin !== null) {
    const host = new URL(origin).hostname;
    if (/^[a-z0-9.-]+$/i.test(host) && host.includes(".")) return host;
  }
  return settings.from.address.slice(settings.from.address.lastIndexOf("@") + 1);
}

/** The SMTP transport with the current settings; the password is opened per send and never kept. */
function smtpTransport(engine: Engine, settings: SmtpSettings, opts: EmailSendOptions): EmailTransport {
  const env = opts.env ?? process.env;
  return {
    async send(message, from) {
      const user = settings.user ?? "";
      const password = await openSmtpPassword(engine, settings.host, user, env);
      if (password !== null && typeof password === "object") return { ok: false, code: password.code, permanent: false };
      if (user !== "" && password === null) return { ok: false, code: "password_missing", permanent: false };
      return smtpSend({
        host: settings.host, port: settings.port, security: settings.security, user: user === "" ? null : user, password,
        heloName: heloName(settings, env), allowPrivate: settings.allowPrivate, ...opts.smtp,
      }, { from: from.address, to: message.to }, message.data);
    },
  };
}

function emailTransport(engine: Engine, settings: SmtpSettings, opts: EmailSendOptions): EmailTransport {
  return opts.transport ?? smtpTransport(engine, settings, opts);
}

async function send(engine: Engine, mail: Omit<DigestEmail, "unsubscribeUrl"> & { unsubscribeUrl?: string }, opts: EmailSendOptions): Promise<EmailSendResult> {
  const env = opts.env ?? process.env;
  const read = smtpSettings(env);
  if (!read.ok) return { ok: false, code: "not_configured", permanent: false };
  let message: BuiltMessage;
  try {
    message = buildMessage({ from: read.settings.from, ...mail, ...(opts.now ? { now: opts.now } : {}) });
  } catch (e) {
    if (e instanceof EmailInputError) return { ok: false, code: e.code, permanent: true };
    throw e;
  }
  try {
    const r = await emailTransport(engine, read.settings, opts).send(message, read.settings.from);
    return r.ok ? { ok: true } : { ok: false, code: r.code, permanent: r.permanent };
  } catch {
    return { ok: false, code: "network", permanent: false };
  }
}

/** Send one digest email. Never throws for a delivery problem; the codes are fixed words, never server text. */
export async function sendDigestEmail(engine: Engine, mail: DigestEmail, opts: EmailSendOptions = {}): Promise<EmailSendResult> {
  if (typeof mail.unsubscribeUrl !== "string" || mail.unsubscribeUrl === "") return { ok: false, code: "bad_unsubscribe_url", permanent: true };
  return send(engine, mail, opts);
}

/** The admin's test message: no unsubscribe link (it belongs to no destination). */
export async function sendTestEmail(engine: Engine, to: string, opts: EmailSendOptions = {}): Promise<EmailSendResult> {
  const origin = httpsOrigin(opts.env ?? process.env);
  const text = `This is a test message from Memrain. Email delivery works.${origin ? `\n\n${origin}/admin` : ""}\n`;
  const html = `<p>This is a test message from Memrain. Email delivery works.</p>${origin ? `<p><a href="${origin}/admin">${origin}/admin</a></p>` : ""}`;
  return send(engine, { to, subject: "Memrain test email", text, html }, opts);
}

export { emailUnsubscribeUrl, UNSUBSCRIBE_PREFIX } from "./unsubscribe.ts";
export { clearEmailBounces, pauseEmailDestination, provideEmailDestinationPause, recordEmailOutcome, BOUNCE_LIMIT } from "./destinations.ts";
export type { EmailPauseReason, PauseEmailDestinationHook, RecipientCheck } from "./destinations.ts";

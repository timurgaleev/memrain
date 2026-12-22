/**
 * The SMTP settings, read from the environment on every send so a change in
 * the admin applies at once (settings-registry LIVE_KEYS):
 *
 *   MEMRAIN_SMTP_HOST           the server's host name
 *   MEMRAIN_SMTP_PORT           587 (465 when the security is tls)
 *   MEMRAIN_SMTP_SECURITY       starttls | tls | none; starttls unless the port is 465
 *   MEMRAIN_SMTP_USER           the login; empty sends without AUTH
 *   MEMRAIN_SMTP_FROM           `Name <address@your-domain>` or a bare address
 *   MEMRAIN_SMTP_ALLOW_PRIVATE  environment only: a server on a private or loopback
 *                               address (a local relay) may be used; `none` also
 *                               needs a loopback address
 *
 * The password is not a setting: it is sealed in the vault (secrets.ts).
 */
import { isIP } from "node:net";
import { EmailInputError, parseMailbox, type Mailbox } from "./message.ts";
import type { SmtpSecurity } from "./smtp.ts";

export const SMTP_HOST = "MEMRAIN_SMTP_HOST";
export const SMTP_PORT = "MEMRAIN_SMTP_PORT";
export const SMTP_SECURITY = "MEMRAIN_SMTP_SECURITY";
export const SMTP_USER = "MEMRAIN_SMTP_USER";
export const SMTP_FROM = "MEMRAIN_SMTP_FROM";
export const SMTP_ALLOW_PRIVATE = "MEMRAIN_SMTP_ALLOW_PRIVATE";

const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const USER_MAX = 256;

/** The host name or IP literal, lower-cased; null when it is not one (a URL, a port, spaces). */
export function checkSmtpHost(raw: string): string | null {
  const v = raw.trim().toLowerCase();
  if (isIP(v)) return v;
  return HOST_RE.test(v) ? v : null;
}

export function parseSmtpSecurity(raw: string): SmtpSecurity | null {
  const v = raw.trim().toLowerCase();
  return v === "starttls" || v === "tls" || v === "none" ? v : null;
}

/** The login: printable, one line. */
export function checkSmtpUser(raw: string): string | null {
  const v = raw.trim();
  return v.length <= USER_MAX && /^[\x21-\x7E\u00A0-\uFFFF]*$/.test(v) ? v : null;
}

/** The problem with a From value, or null. */
export function smtpFromProblem(raw: string): string | null {
  try {
    parseMailbox(raw);
    return null;
  } catch (e) {
    return e instanceof EmailInputError ? e.message : "not a From address";
  }
}

export interface SmtpSettings {
  host: string;
  port: number;
  security: SmtpSecurity;
  user: string | null;
  from: Mailbox;
  allowPrivate: boolean;
}

const flagOn = (v: string | undefined) => ["1", "true", "on", "yes"].includes((v ?? "").trim().toLowerCase());

/** The settings when they are complete and valid; otherwise what is missing or wrong, in words for the admin. */
export function smtpSettings(env: NodeJS.ProcessEnv = process.env): { ok: true; settings: SmtpSettings } | { ok: false; problems: string[] } {
  const problems: string[] = [];
  const rawHost = env[SMTP_HOST]?.trim() ?? "";
  const host = rawHost === "" ? null : checkSmtpHost(rawHost);
  if (rawHost === "") problems.push("no SMTP server is set");
  else if (host === null) problems.push("the SMTP server is not a host name");
  const rawSecurity = env[SMTP_SECURITY]?.trim() ?? "";
  const rawPort = env[SMTP_PORT]?.trim() ?? "";
  const portNum = rawPort === "" ? null : Number(rawPort);
  if (portNum !== null && !(Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535)) problems.push("the SMTP port is not a port number");
  let security = rawSecurity === "" ? (portNum === 465 ? "tls" : "starttls") : parseSmtpSecurity(rawSecurity);
  if (security === null) {
    problems.push("the connection security is starttls, tls or none");
    security = "starttls";
  }
  const port = portNum ?? (security === "tls" ? 465 : 587);
  const rawUser = env[SMTP_USER] ?? "";
  const user = checkSmtpUser(rawUser);
  if (user === null) problems.push("the SMTP user name is not one line of text");
  const rawFrom = env[SMTP_FROM]?.trim() ?? "";
  let from: Mailbox | null = null;
  if (rawFrom === "") problems.push("no From address is set");
  else {
    try {
      from = parseMailbox(rawFrom);
    } catch {
      problems.push("the From address is not valid");
    }
  }
  if (problems.length > 0 || host === null || from === null) return { ok: false, problems };
  return { ok: true, settings: { host, port, security, user: user === "" ? null : user, from, allowPrivate: flagOn(env[SMTP_ALLOW_PRIVATE]) } };
}

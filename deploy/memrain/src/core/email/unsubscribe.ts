/**
 * List-Unsubscribe links (RFC 8058): https://<brain>/email/unsubscribe/<token>.
 *
 * token = v1.<destination id>.<mac>, mac = HMAC-SHA256 under the sealed
 * unsubscribe key (secrets.ts) over the version, the destination id and the
 * recipient's address, base64url. The address itself is not in the link:
 * the destination store checks it with the `matches` callback, so a link
 * stops working once the destination sends to another address. There is no
 * expiry (an unsubscribe link must work in old mail); a key rotation
 * reseals the key, so links survive it. The version leaves room for a new
 * key or format later.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { unsubscribeKey } from "./secrets.ts";
import type { RecipientCheck } from "./destinations.ts";

export const UNSUBSCRIBE_PREFIX = "/email/unsubscribe/";
export const UNSUBSCRIBE_TOKEN_RE = /^v1\.([1-9]\d{0,14})\.([\w-]{43})$/;

function mac(key: Buffer, destinationId: number, address: string): Buffer {
  return createHmac("sha256", key).update(`memrain:email-unsubscribe:v1|${destinationId}|${address.trim().toLowerCase()}`).digest();
}

export function signUnsubscribeToken(key: Buffer, destinationId: number, recipient: string): string {
  return `v1.${destinationId}.${mac(key, destinationId, recipient).toString("base64url")}`;
}

/** The destination a well-formed token names, and the check its address must pass; null when malformed. */
export function readUnsubscribeToken(key: Buffer, token: string): { destinationId: number; matches: RecipientCheck } | null {
  const m = UNSUBSCRIBE_TOKEN_RE.exec(token);
  if (!m) return null;
  const destinationId = Number(m[1]);
  if (!Number.isSafeInteger(destinationId)) return null;
  const given = Buffer.from(m[2]!, "base64url");
  if (given.length !== 32) return null;
  return { destinationId, matches: (address: string) => timingSafeEqual(mac(key, destinationId, address), given) };
}

/** The brain's https origin, or null. */
export function httpsOrigin(env: NodeJS.ProcessEnv = process.env): string | null {
  let base = (env.MEMRAIN_PUBLIC_URL ?? "").trim();
  while (base.endsWith("/")) base = base.slice(0, -1);
  return /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/i.test(base) ? base : null;
}

/**
 * The List-Unsubscribe URL for one destination and address; null when the
 * brain has no https MEMRAIN_PUBLIC_URL or the vault key is not loaded.
 */
export async function emailUnsubscribeUrl(engine: Engine, destinationId: number, recipient: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  if (!Number.isSafeInteger(destinationId) || destinationId <= 0) return null;
  const origin = httpsOrigin(env);
  if (origin === null) return null;
  const key = await unsubscribeKey(engine, env);
  if (key === null) return null;
  return `${origin}${UNSUBSCRIBE_PREFIX}${signUnsubscribeToken(key, destinationId, recipient)}`;
}

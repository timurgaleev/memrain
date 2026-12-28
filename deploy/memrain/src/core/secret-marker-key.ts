/**
 * The keyed fingerprint a redaction marker shows (migration 262).
 *
 * `[REDACTED:<kind>:<16 hex>]` used to carry the first digits of the secret's
 * plain SHA-256, so whoever read the page could test guesses against it. A
 * marker now reads `[REDACTED:<kind>:k:<16 hex>]`: an HMAC of those digits
 * under a random key each brain keeps in `secret_marker_key`. The same secret
 * still gives the same marker inside one brain, and an old marker can be turned
 * into the new form without the secret.
 *
 * This protects against people who read stored text. Whoever holds the whole
 * database holds the key too.
 *
 * The scanner is synchronous, so the key is read once, when the storage opens,
 * and kept in the process. A credential found while no key is loaded throws:
 * the plain form is never written instead. Nothing here logs or returns the key.
 */
import { createHash, createHmac } from "node:crypto";
import type { Engine } from "./engine/interface.ts";

/** What stands after the kind in a marker, new or old, as a regex source. */
export const MARKER_FINGERPRINT = "(?:k:)?[0-9a-f]{16}";

/*
 * `k:` and not `k<hex>`: a server rolled back to the version before this one
 * reads `…-token:k<hex>` as an assignment and would redact the marker itself.
 */
const KEYED = "k:";
const PLAIN = /^[0-9a-f]{16}$/;
const PLAIN_MARKER = /(\[REDACTED:[a-z0-9-]{1,64}:)([0-9a-f]{16})(?=\])/g;

let markerKey: string | null = null;

/** Read this brain's key into the process. Called once the migrations ran, or by a command that runs none. */
export async function loadSecretMarkerKey(engine: Engine): Promise<void> {
  markerKey = null;
  try {
    markerKey = (await engine.query<{ key: string }>("SELECT key FROM secret_marker_key WHERE id = 1")).rows[0]?.key ?? null;
  } catch (e) {
    // A command that runs no migrations may meet a database without the table; reading there stays possible.
    if ((e as { code?: unknown })?.code !== "42P01") throw e;
  }
  if (markerKey === null) {
    console.error("[memrain] no marker key (secret_marker_key, migration 262): a write that carries a credential is refused until there is one");
  }
}

/** For a scan that stores nothing and opens no brain (a dry run), and for tests. */
export function setSecretMarkerKey(key: string | null): void {
  markerKey = key;
}

/** First 16 hex of the plain SHA-256: the secret store's internal lookup. Never shown. */
export function plainFingerprint(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);
}

/** The fingerprint to show for a plain one. An already keyed one is returned as it is. */
export function keyedFingerprint(fingerprint: string): string {
  if (!PLAIN.test(fingerprint)) return fingerprint;
  if (markerKey === null) {
    throw new Error("the marker key is not loaded, so a credential cannot be redacted (secret_marker_key, migration 262)");
  }
  return KEYED + createHmac("sha256", markerKey).update(fingerprint).digest("hex").slice(0, 16);
}

/** `text` with every marker of the old, plain form turned into the keyed one. */
export function keyMarkers(text: string): string {
  if (!text.includes("[REDACTED:")) return text;
  return text.replace(PLAIN_MARKER, (_m, head: string, fingerprint: string) => head + keyedFingerprint(fingerprint));
}

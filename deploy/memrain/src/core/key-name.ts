/**
 * The name a person gave a key (migration 276). `access_tokens.name` identifies the key in the request log, the
 * spend ledger and the collection grants and never changes; this is what the panels show in its place.
 */
import type { Engine } from "./engine/interface.ts";
import { recordAuthEvent } from "./admin-passkey-store.ts";

const NAME_MAX = 100;

/** What tells a key where the owner decides who reads what. */
export const KEY_SHOWN_SQL = `COALESCE(display_name, name)`;

/** The name given to the key a record names in column `name`: the live one's, else the last made's. A revoked key's name may be used again. */
export const keyLabelSql = (name: string) =>
  `(SELECT k.display_name FROM access_tokens k WHERE k.name = ${name} ORDER BY (k.revoked_at IS NULL) DESC, k.created_at DESC, k.id DESC LIMIT 1)`;

/** One line of 1 to 100 characters without control, direction or invisible marks, or null. */
export function keyLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const label = raw.replace(/\p{Cf}/gu, "").replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  return label === "" || label.length > NAME_MAX ? null : label;
}

/** Gives a live key another name; false when there is none. */
export async function renameKey(engine: Engine, name: string, label: string): Promise<boolean> {
  return engine.transaction(async (tx) => {
    const was = await tx.query<{ id: string; display_name: string | null }>(
      // scope: operator-only one key by its name
      `SELECT id::text AS id, display_name FROM access_tokens WHERE name = $1 AND revoked_at IS NULL FOR UPDATE`,
      [name],
    );
    if (was.rows.length === 0) return false;
    if (was.rows.every((k) => k.display_name === label)) return true;
    await tx.query(`UPDATE access_tokens SET display_name = $2 WHERE id::text = ANY($1::text[])`, [was.rows.map((k) => k.id), label]);
    await recordAuthEvent(tx, { event: "key.renamed", outcome: "ok", via: "panel", credential: name, reason: `-> ${label}` });
    return true;
  });
}

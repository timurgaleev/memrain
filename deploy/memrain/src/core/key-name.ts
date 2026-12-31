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

/** Old rows may share a name: then `id`, the row's own, says which one. */
interface KeyChoice { name: string; id?: string }
type KeyNotChosen = "not_found" | "name_not_unique";

/** The one live key `key` means, held for the change; a name several share is refused, never guessed. */
async function chooseKey(tx: Engine, key: KeyChoice): Promise<{ id: string; display_name: string | null } | KeyNotChosen> {
  const live = await tx.query<{ id: string; display_name: string | null }>(
    // scope: operator-only live keys of one name
    `SELECT id::text AS id, display_name FROM access_tokens
      WHERE name = $1 AND revoked_at IS NULL AND ($2::text IS NULL OR id::text = $2) FOR UPDATE`,
    [key.name, key.id ?? null],
  );
  const [one, another] = live.rows;
  if (one === undefined) return "not_found";
  return another === undefined ? one : "name_not_unique";
}

/** Ends one live key at once and records who did it, and which key, in the same transaction. */
export async function revokeKey(engine: Engine, key: KeyChoice, who: { actor: string; via: "cli" | "panel" }): Promise<{ id: string } | KeyNotChosen> {
  return engine.transaction(async (tx) => {
    const one = await chooseKey(tx, key);
    if (typeof one === "string") return one;
    await tx.query(`UPDATE access_tokens SET revoked_at = now() WHERE id::text = $1`, [one.id]);
    await recordAuthEvent(tx, { event: "key.revoked", outcome: "ok", via: who.via, credential: key.name, reason: `by ${who.actor}, key ${one.id}` });
    return { id: one.id };
  });
}

/** Gives one live key another name. */
export async function renameKey(engine: Engine, key: KeyChoice, label: string): Promise<"renamed" | KeyNotChosen> {
  return engine.transaction(async (tx) => {
    const one = await chooseKey(tx, key);
    if (typeof one === "string") return one;
    if (one.display_name === label) return "renamed";
    await tx.query(`UPDATE access_tokens SET display_name = $2 WHERE id::text = $1`, [one.id, label]);
    await recordAuthEvent(tx, { event: "key.renamed", outcome: "ok", via: "panel", credential: key.name, reason: `key ${one.id} -> ${label}` });
    return "renamed";
  });
}

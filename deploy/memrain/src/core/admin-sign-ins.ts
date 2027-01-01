/**
 * The sign-ins to Admin, kept so that a restart signs nobody out (migration 286).
 *
 * A row holds the SHA-256 of the cookie, never the cookie. The table decides: a sign-in without a row is over, in
 * every process, and a caller that cannot read or write it must treat the browser as signed out. What a person
 * confirmed with a passkey is not kept, so after a restart they confirm again; how long a new passkey still waits is
 * read from the passkey itself.
 */
import type { Engine } from "./engine/interface.ts";
import { sha256Hex } from "./admin-passkey-store.ts";

export interface SignInRow {
  idHash: string;
  kind: "bootstrap" | "magic" | "passkey";
  passkeyId: string | null;
  createdAt: number;
  expiresAt: number;
}

type Db = Pick<Engine, "query">;
const iso = (ms: number): string => new Date(ms).toISOString();

/** What a sign-in is tied to: the hash of the secret the owner set, or one word while the server makes its own at each start. */
export const openedWith = (secretHash: string | null): string => (secretHash === null ? "generated" : sha256Hex(`admin sign-ins ${secretHash}`));

/** Once per start, before the first read: ends what another secret opened, and everything when a release that does not know the table ran in between. */
export async function startSignIns(e: Engine, mark: string): Promise<void> {
  await e.transaction(async (tx) => {
    await tx.query(`DELETE FROM admin_sign_ins WHERE opened_with <> $1 OR boots > 1 OR expires_at <= now()`, [mark]);
    await tx.query(`UPDATE admin_sign_ins SET boots = 0 WHERE boots > 0`);
  });
}

export async function saveSignIn(e: Db, row: SignInRow, mark: string): Promise<void> {
  await e.query(
    `WITH over AS (DELETE FROM admin_sign_ins WHERE expires_at <= $6::timestamptz)
     INSERT INTO admin_sign_ins (id_hash, kind, passkey_id, opened_with, expires_at, created_at) VALUES ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz)`,
    [row.idHash, row.kind, row.passkeyId, mark, iso(row.expiresAt), iso(row.createdAt)],
  );
}

export async function readSignIns(e: Db, idHashes: readonly string[], mark: string, nowMs: number): Promise<SignInRow[]> {
  const r = await e.query<{ id_hash: string; kind: SignInRow["kind"]; passkey_id: string | null; created_at: unknown; expires_at: unknown }>(
    `SELECT id_hash, kind, passkey_id, created_at, expires_at FROM admin_sign_ins
      WHERE id_hash = ANY($1::text[]) AND opened_with = $2 AND expires_at > $3::timestamptz`,
    [[...idHashes], mark, iso(nowMs)],
  );
  const ms = (v: unknown): number => new Date(v as string | Date).getTime();
  return r.rows.map((x) => ({ idHash: x.id_hash, kind: x.kind, passkeyId: x.passkey_id, createdAt: ms(x.created_at), expiresAt: ms(x.expires_at) }));
}

export async function endSignIns(e: Db, idHashes: readonly string[]): Promise<void> {
  await e.query(`DELETE FROM admin_sign_ins WHERE id_hash = ANY($1::text[])`, [[...idHashes]]);
}

/** Every sign-in but these; returns how many were still running. */
export async function endOtherSignIns(e: Db, keep: readonly string[], nowMs: number): Promise<number> {
  const r = await e.query<{ running: boolean }>(
    `DELETE FROM admin_sign_ins WHERE id_hash <> ALL($1::text[]) RETURNING expires_at > $2::timestamptz AS running`, [[...keep], iso(nowMs)]);
  return r.rows.filter((x) => x.running).length;
}

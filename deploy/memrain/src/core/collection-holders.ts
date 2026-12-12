/**
 * The brain-wide access model switch and the one rule every holder change
 * keeps: a source a member holds sits in that member's personal collection or
 * in none (migration 218 checks it at commit).
 *
 * Kept apart from core/collections.ts so the member lifecycle modules
 * (members, member-sources) can call it without importing
 * the writers, which import them.
 */
import type { Engine } from "./engine/interface.ts";

export type AccessModel = "legacy" | "collections";

/** Recorded as data only; it authorizes nothing. */
export interface CollectionActor {
  actor: string;
  via: "cli" | "admin_api" | "app" | "migration";
}

export interface AccessState {
  model: AccessModel;
  revision: number;
}

/** The access model and its revision; `forUpdate` locks the row (every collections writer serializes on it). */
export async function readAccessState(engine: Pick<Engine, "query">, forUpdate = false): Promise<AccessState> {
  const r = await engine.query<{ model: string; revision: string }>(
    `SELECT model, revision::text AS revision FROM access_state WHERE id = 1${forUpdate ? " FOR UPDATE" : ""}`,
  );
  const row = r.rows[0];
  if (!row) throw new Error("access_state has no row; migration 218 did not run");
  return { model: row.model === "collections" ? "collections" : "legacy", revision: Number(row.revision) };
}

export function personalCollectionId(memberId: string): string {
  return `personal-${memberId}`;
}

export async function writeCollectionAudit(
  tx: Pick<Engine, "query">,
  who: CollectionActor,
  entry: { action: string; collection?: string | null; source?: string | null; grantee?: { kind: string; id: string }; before?: unknown; after?: unknown },
): Promise<void> {
  await tx.query(
    `INSERT INTO collection_audit (action, collection_id, subject_source, grantee_kind, grantee_id, before, after, actor, via)
     VALUES ($1, $2, $3, $4, $5, $6::text::jsonb, $7::text::jsonb, $8, $9)`,
    [
      entry.action, entry.collection ?? null, entry.source ?? null, entry.grantee?.kind ?? null, entry.grantee?.id ?? null,
      entry.before === undefined ? null : JSON.stringify(entry.before), entry.after === undefined ? null : JSON.stringify(entry.after),
      who.actor, who.via,
    ],
  );
}

/**
 * The member's personal collection, created (restricted, personal to it) the
 * first time it is needed. Run inside the caller's transaction.
 */
export async function ensurePersonalCollection(tx: Pick<Engine, "query">, memberId: string, who: CollectionActor): Promise<string> {
  const id = personalCollectionId(memberId);
  const created = await tx.query(
    `INSERT INTO collections (id, display_name, visibility, personal_member_id, actor, via)
     VALUES ($1, $2, 'restricted', $3, $4, $5) ON CONFLICT DO NOTHING RETURNING id`,
    [id, `Personal (${memberId})`, memberId, who.actor, who.via],
  );
  const row = (await tx.query<{ personal_member_id: string | null }>(
    `SELECT personal_member_id FROM collections WHERE id = $1`, [id])).rows[0];
  if (row?.personal_member_id !== memberId) {
    throw new Error(`collection "${id}" exists and is not member "${memberId}"'s personal collection`);
  }
  if (created.rows.length > 0) await writeCollectionAudit(tx, who, { action: "create_personal", collection: id, after: { member: memberId } });
  return id;
}

/**
 * After a holder change (a member added with a personal source, a member
 * connector source, a transfer or its undo), in the same transaction: in
 * collections mode the source moves into its one holder's personal
 * collection; otherwise it leaves any collection it may not sit in (unplaced
 * reads as nothing, never more). Before the switch nothing is placed, so this
 * reads two rows and writes nothing.
 */
export async function settleHeldSource(tx: Pick<Engine, "query">, sourceId: string, who: CollectionActor): Promise<void> {
  const state = await readAccessState(tx);
  const r = await tx.query<{ collection_id: string | null; personal: string | null; holders: string[] }>(
    // scope: operator-only where one source sits and who holds it, never its content
    `SELECT s.collection_id, c.personal_member_id AS personal, memrain_source_holders(s.id) AS holders
       FROM sources s LEFT JOIN collections c ON c.id = s.collection_id WHERE s.id = $1`,
    [sourceId],
  );
  const row = r.rows[0];
  if (!row) return;
  const holders = row.holders ?? [];
  const holder = holders.length === 1 ? holders[0]! : null;
  let target: string | null;
  if (holder !== null && state.model === "collections") target = await ensurePersonalCollection(tx, holder, who);
  else if (holder !== null) target = row.personal === holder ? row.collection_id : null;
  // Held by nobody but the owner: it may stay where it is, unless that is someone's personal collection.
  else if (holders.length === 0) target = row.personal === null ? row.collection_id : null;
  else target = null;
  if (target === row.collection_id) return;
  await tx.query(`UPDATE sources SET collection_id = $2 WHERE id = $1`, [sourceId, target]);
  await writeCollectionAudit(tx, who, { action: "settle_held", collection: target, source: sourceId, before: { collection: row.collection_id }, after: { collection: target, holders } });
}

/**
 * After an owner change, in the same transaction: every source whose holder
 * the change moved (the old owner's now a member's, the new owner's no longer
 * anyone's) is settled as `settleHeldSource` settles one, an unplaced held one
 * included, so the old owner's own keys keep reading it. Before the switch
 * nothing is placed, so this reads one row and writes nothing. Migration 218
 * re-checks every placement at commit.
 */
export async function settlePlacedSources(tx: Pick<Engine, "query">, who: CollectionActor): Promise<void> {
  if ((await readAccessState(tx)).model !== "collections") return;
  const r = await tx.query<{ id: string }>(
    // scope: operator-only which sources are held or sit in a personal collection, never their content
    `SELECT s.id FROM sources s LEFT JOIN collections c ON c.id = s.collection_id
      WHERE c.personal_member_id IS NOT NULL OR cardinality(memrain_source_holders(s.id)) > 0
      ORDER BY s.id`,
  );
  for (const row of r.rows) await settleHeldSource(tx, row.id, who);
}

/** What every legacy list writer answers once the brain reads through collections. */
export const LEGACY_LISTS_FROZEN =
  "access_model_collections: use memrain collections grant|place (a credential's own source list no longer decides what it reads)";

/** A legacy per-credential or per-group list change refused because the brain reads through collections. */
export class AccessModelError extends Error {
  readonly code = "access_model_collections";
  constructor() {
    super(LEGACY_LISTS_FROZEN);
    this.name = "AccessModelError";
  }
}

/**
 * Refuses a change to a credential's legacy read list (a token's or client's
 * source list) once the brain reads through collections: collections decide
 * what it reads, so the list stays exactly as the switch found it. Run inside
 * the writer's transaction, before it writes.
 */
export async function assertLegacyListsWritable(engine: Pick<Engine, "query">): Promise<void> {
  if (await legacyListsFrozen(engine)) throw new AccessModelError();
}

/** The transaction lock a switch or rollback holds exclusively and every legacy list writer holds shared. */
const ACCESS_SWITCH_LOCK = "memrain:access-switch";

/**
 * Taken first by a switch or a rollback, before any table lock: it waits for
 * every legacy list writer already past its check, and holds off every later
 * one until it commits. It holds no other lock while it waits, so it cannot
 * close a cycle with a writer.
 */
export async function lockAccessSwitch(tx: Pick<Engine, "query">): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [ACCESS_SWITCH_LOCK]);
}

/**
 * Whether the legacy lists are frozen (the brain reads through collections),
 * under the switch lock held shared until the writer's transaction ends: a
 * writer that arrives mid-switch waits and then reads the committed model, so
 * no list is ever written after a switch proved it. Writers do not block one
 * another, and the revision bumps other writes make are untouched.
 */
export async function legacyListsFrozen(engine: Pick<Engine, "query">): Promise<boolean> {
  await engine.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [ACCESS_SWITCH_LOCK]);
  const r = await engine.query<{ model: string }>(`SELECT model FROM access_state WHERE id = 1`);
  if (!r.rows[0]) throw new Error("access_state has no row; migration 218 did not run");
  return r.rows[0].model === "collections";
}

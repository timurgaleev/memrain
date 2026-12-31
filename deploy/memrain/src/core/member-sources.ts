/**
 * Sources a member holds besides its personal one (migrations 208 and 213). A
 * connector service writes into a source of its own kind, so a member that
 * connects its own mail, calendar, drive, Teams chats, meetings or GitHub
 * gets one source per kind, `m-<member>-<kind>`, created the first time it is
 * needed. Each is private to its member exactly like the personal source:
 * core/member-isolation.ts counts its holder, and no group share or
 * read-shared switch opens it.
 */
import type { Engine } from "./engine/interface.ts";
import { assertMemberId } from "./members.ts";
import { ownerMemberId } from "./brain-owner.ts";
import { settleHeldSource } from "./collection-holders.ts";

export const MEMBER_SOURCE_KINDS = ["mailbox", "calendar", "drive", "chat", "meeting", "github"] as const;
export type MemberSourceKind = (typeof MEMBER_SOURCE_KINDS)[number];

/** The owner's own brain is never a member's (core/member-isolation.ts). */
const OWNER_BRAIN_SOURCE = "default";

// The shape the daemon controls accept for a source id (core/daemons/status.ts),
// so a member's source can be paused like any other.
const MEMBER_SOURCE_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export class MemberSourceError extends Error {
  constructor(readonly code: "kind_invalid" | "source_id_invalid" | "source_taken", message: string) {
    super(message);
    this.name = "MemberSourceError";
  }
}

export function memberSourceId(memberId: string, kind: MemberSourceKind): string {
  return `m-${memberId}-${kind}`;
}

/**
 * The member's source of `kind`, registered on first use. Run it inside a
 * transaction: the advisory lock it takes per member and kind is what keeps
 * two concurrent first connects from racing (UNIQUE (member_id, kind) is the
 * backstop). A source that already has the id but is not this member's is
 * refused, never taken over.
 */
export async function ensureMemberSource(tx: Engine, rawMemberId: unknown, kind: MemberSourceKind): Promise<string> {
  const memberId = assertMemberId(rawMemberId);
  if (!(MEMBER_SOURCE_KINDS as readonly string[]).includes(kind)) {
    throw new MemberSourceError("kind_invalid", `"${String(kind)}" is not a member source kind (${MEMBER_SOURCE_KINDS.join(", ")})`);
  }
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`memrain:member-source:${memberId}:${kind}`]);
  const held = await tx.query<{ source_id: string }>(
    // scope: operator-only the member's own source of one kind, by member id
    `SELECT source_id FROM member_sources WHERE member_id = $1 AND kind = $2`,
    [memberId, kind],
  );
  if (held.rows[0]) return held.rows[0].source_id;
  const id = memberSourceId(memberId, kind);
  if (!MEMBER_SOURCE_ID_RE.test(id)) {
    throw new MemberSourceError("source_id_invalid", `member "${memberId}" has an id too long for its ${kind} source (${id})`);
  }
  // Not registerSource: its upsert would rewrite a source registered with this id meanwhile, outside the lock.
  const created = await tx.query<{ id: string; model: string | null }>(
    `INSERT INTO sources (id, kind, path_prefix, sync_policy, indexed_policy, rate_limit_per_minute, respect_quiet_hours, boost_weight, federated)
     VALUES ($1, $2, $3, 'synced', 'verbatim', 60, FALSE, 1.0, TRUE)
     ON CONFLICT (id) DO NOTHING RETURNING id, (SELECT model FROM access_state WHERE id = 1) AS model`,
    [id, kind, `tenant:${id}`],
  );
  if (created.rows.length === 0) throw new MemberSourceError("source_taken", `source "${id}" exists and is not member "${memberId}"'s ${kind} source`);
  if (created.rows[0]!.model === null) throw new Error("access_state has no row; migration 218 did not run");
  await tx.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ($1, $2, $3)`, [id, memberId, kind]);
  // A new source sits in no collection, which is already where settling leaves it before the switch, so only
  // collections mode pays for the settle (every first connect would otherwise read two rows more).
  if (created.rows[0]!.model === "collections") await settleHeldSource(tx, id, { actor: `member:${memberId}`, via: "app" });
  return id;
}

/**
 * Of `sourceIds`, those a member other than the brain owner holds, in any of
 * the ways heldSources counts: a member connector source, a personal source
 * not handed to someone else, or one a transfer gave a member. The owner never
 * writes into such a source. Two queries, however many sources are asked about.
 */
export async function heldByMembers(engine: Pick<Engine, "query">, sourceIds: readonly string[]): Promise<Set<string>> {
  const owner = await ownerMemberId(engine);
  const r = await engine.query<{ id: string }>(
    // scope: operator-only whether some member holds a source, never what it holds
    `SELECT s.id FROM unnest($1::text[]) AS s(id)
      WHERE EXISTS (SELECT 1 FROM member_sources WHERE source_id = s.id)
         OR EXISTS (SELECT 1 FROM members m WHERE m.personal_source_id = s.id AND m.id IS DISTINCT FROM $2::text)
         OR EXISTS (SELECT 1 FROM member_handovers t WHERE t.personal_source_id = s.id AND t.policy = 'transfer' AND t.state = 'applied'
                      AND t.recipient_member_id IS DISTINCT FROM $2::text)`,
    [[...sourceIds], owner],
  );
  return new Set(r.rows.map((row) => row.id));
}

export async function heldByMember(engine: Pick<Engine, "query">, sourceId: string): Promise<boolean> {
  return (await heldByMembers(engine, [sourceId])).has(sourceId);
}

/** The member's connector sources (member_sources only), by source id. */
export async function memberConnectorSources(
  engine: Pick<Engine, "query">,
  rawMemberId: unknown,
): Promise<Array<{ source_id: string; kind: MemberSourceKind }>> {
  const memberId = assertMemberId(rawMemberId);
  const r = await engine.query<{ source_id: string; kind: MemberSourceKind }>(
    // scope: operator-only which connector sources one member holds, never content
    `SELECT source_id, kind FROM member_sources WHERE member_id = $1 ORDER BY source_id`,
    [memberId],
  );
  return r.rows.map((row) => ({ source_id: row.source_id, kind: row.kind }));
}

/**
 * Every source the member holds, for the lifecycle paths (disable, handover,
 * erase): its personal source unless a handover gave it to someone else, its
 * member sources, then the sources handed over to it. Never used to widen a
 * read; core/members.ts memberAccess does that.
 */
export async function heldSources(engine: Pick<Engine, "query">, rawMemberId: unknown): Promise<string[]> {
  const memberId = assertMemberId(rawMemberId);
  const r = await engine.query<{ source_id: string }>(
    // scope: operator-only which sources one member holds, never content
    `SELECT source_id FROM (
       SELECT 1 AS ord, m.personal_source_id AS source_id FROM members m
        WHERE m.id = $1 AND m.personal_source_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM member_handovers t
                           WHERE t.policy = 'transfer' AND t.state = 'applied'
                             AND t.personal_source_id = m.personal_source_id AND t.recipient_member_id <> $1)
       UNION ALL
       SELECT 2, source_id FROM member_sources WHERE member_id = $1
       UNION ALL
       SELECT 3, personal_source_id FROM member_handovers
        WHERE recipient_member_id = $1 AND policy = 'transfer' AND state = 'applied') held
      ORDER BY ord, source_id`,
    [memberId],
  );
  return [...new Set(r.rows.map((row) => row.source_id))].filter((s) => s !== OWNER_BRAIN_SOURCE);
}

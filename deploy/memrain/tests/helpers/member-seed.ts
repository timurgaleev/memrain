/**
 * Members and groups a Pro database may hold, seeded with plain SQL. Lite adds
 * one member at most (core/members.ts) and writes no groups, but a database
 * upgraded from Pro keeps its team, and the read-isolation tests build that
 * team here: the same rows addMember and the Pro group writers write, with
 * none of their refusals but one: like Pro's add, a member that makes the
 * brain serve several people first records that every derived row's origin is
 * known (or throws when it is not), so lineage keeps reading as it did in Pro.
 */
import type { Engine } from "../../src/core/engine/interface.ts";
import { settleHeldSource } from "../../src/core/collection-holders.ts";
import { getMember, newPersonalSourceId, type MemberActor, type MemberRecord } from "../../src/core/members.ts";
import { assertProvenanceForTeam } from "../../src/core/member-isolation.ts";

const SEED_WHO: MemberActor = { actor: "test-seed", via: "cli" };

export interface SeedMemberOpts {
  displayName?: string;
  email?: string;
  /** An existing source the member holds as its own. */
  personalSource?: string;
  /** Register `person-<id>` and hold it, as addMember's createPersonalSource does. */
  createPersonalSource?: boolean;
  /** Seeded as disabled; enabled by default. */
  status?: "enabled" | "disabled";
}

/** One member row (and its personal source, settled into its collection), as addMember writes it. */
export async function seedMember(engine: Engine, id: string, opts: SeedMemberOpts = {}, who: MemberActor = SEED_WHO): Promise<MemberRecord> {
  const created = opts.createPersonalSource ? newPersonalSourceId(id) : null;
  const personalSource = created ?? opts.personalSource ?? null;
  const team = await engine.query<{ team: boolean }>(
    `SELECT ((SELECT count(*) FROM members WHERE status = 'enabled') + 1 >= 2 OR memrain_brain_serves_several()) AS team`);
  if ((opts.status ?? "enabled") === "enabled" && team.rows[0]?.team === true) await assertProvenanceForTeam(engine);
  await engine.transaction(async (tx) => {
    if (created !== null) {
      await tx.query(
        `INSERT INTO sources (id, kind, path_prefix, sync_policy, indexed_policy, rate_limit_per_minute, respect_quiet_hours, boost_weight, federated)
         VALUES ($1, 'other', $2, 'synced', 'verbatim', 60, FALSE, 1.0, TRUE)`,
        [created, `tenant:${created}`],
      );
    }
    await tx.query(
      `INSERT INTO members (id, display_name, email, personal_source_id, status) VALUES ($1, $2, $3, $4, $5)`,
      [id, opts.displayName ?? null, opts.email?.trim().toLowerCase() ?? null, personalSource, opts.status ?? "enabled"],
    );
    await tx.query(
      `INSERT INTO member_audit (member_id, action, actor, via, detail) VALUES ($1, 'add', $2, $3, '{}'::jsonb)`,
      [id, who.actor, who.via],
    );
    if (personalSource !== null) await settleHeldSource(tx, personalSource, who);
  });
  return (await getMember(engine, id))!;
}

/** Turn a seeded member back on, past the Lite cap, as a Pro enable would. */
export async function seedEnable(engine: Engine, id: string): Promise<void> {
  await engine.query(`UPDATE members SET status = 'enabled', updated_at = now() WHERE id = $1 AND status <> 'removed'`, [id]);
}

/** A group, as the Pro group writer made one. */
export async function seedGroup(engine: Engine, id: string, displayName: string | null = null): Promise<void> {
  await engine.query(`INSERT INTO groups (id, display_name) VALUES ($1, $2)`, [id, displayName]);
}

/** A member in a group, as the Pro group writer added one. */
export async function seedGroupMember(engine: Engine, groupId: string, memberId: string): Promise<void> {
  await engine.query(`INSERT INTO group_members (group_id, member_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [groupId, memberId]);
}

/** A member out of a group, as the Pro group writer removed one. */
export async function seedGroupLeave(engine: Engine, groupId: string, memberId: string): Promise<void> {
  await engine.query(`DELETE FROM group_members WHERE group_id = $1 AND member_id = $2`, [groupId, memberId]);
}

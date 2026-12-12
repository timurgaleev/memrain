/**
 * A member's own source of one kind (core/member-sources.ts), registered on
 * first use, for a connect the member makes itself. Lite starts no member
 * connect of its own: on a brain that serves one person this refuses with
 * not_team_brain, and a Pro database that serves several keeps its checks.
 */
import type { Engine } from "../engine/interface.ts";
import { readServesPolicy } from "../caller-access.ts";
import { ensureMemberSource, MemberSourceError, type MemberSourceKind } from "../member-sources.ts";
import { ConnectError } from "./oauth-connect.ts";

/**
 * The member's own source of `kind`, registered on first use, for a connect
 * the member starts: only while she is enabled with a personal source, and
 * only on a brain that serves several people.
 */
export async function holdMemberSource(engine: Engine, memberId: string, kind: MemberSourceKind): Promise<string> {
  return engine.transaction(async (tx): Promise<string> => {
    // scope: operator-only the connect checks the member its own /app session names
    const r = await tx.query<{ status: string; personal_source_id: string | null }>(
      `SELECT status, personal_source_id FROM members WHERE id = $1 FOR UPDATE`,
      [memberId],
    );
    const member = r.rows[0];
    if (!member || member.status !== "enabled" || member.personal_source_id === null) throw new ConnectError("member_not_ready");
    // A held connector source keeps the brain a team brain (member-isolation.ts), so the first one must not be what
    // makes a one-person brain a team.
    if (!(await readServesPolicy(tx)).several) throw new ConnectError("not_team_brain");
    try {
      return await ensureMemberSource(tx, memberId, kind);
    } catch (e) {
      // Another source already has the id the member's would take: never taken over, so the member cannot connect.
      if (e instanceof MemberSourceError) throw new ConnectError("member_not_ready", { reason: e.code });
      throw e;
    }
  });
}

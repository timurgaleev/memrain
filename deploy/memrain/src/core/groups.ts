/**
 * Groups: named sets of members that a collection can be granted to.
 *
 *   member ──► group_members ──► group ◄── collection_grants ──► collection ──► source
 *
 * A collection granted to a group raises the reach (ceiling) of every member
 * in it (core/collection-access.ts); a member's credential still needs its
 * own scope to read the collection, and its /app session and chat read it
 * directly. A membership change takes effect on the next call with no token
 * rotation. A group grants reads only; a credential still writes where its own
 * grant says. `shareRefusal` is the list of sources no group may read, which
 * the collection writers apply (core/collections.ts).
 *
 * Lite makes no groups: groups and their grants a Pro database already holds
 * are read as they are, and nothing here writes them.
 */
import type { Engine } from "./engine/interface.ts";
import { ownChatsHold } from "./owner-only.ts";
import { MemberError } from "./members.ts";

export const OWNER_SOURCE_ID = "default";

/**
 * Source kinds that are never shared through a group: a
 * call transcript belongs to the people on the call, and nothing reads per
 * participant yet, so these sources stay with the owner, or with the member
 * who holds one for her own meetings (core/member-sources.ts).
 */
export const UNSHARED_SOURCE_KINDS: readonly string[] = ["transcript", "meeting"];

/**
 * Personal mail, calendar, drive, chat and contacts kinds: a key that names
 * no source never reads them, whether federated or not (core/read-shared.ts
 * narrowGroupOnlyScope); a collection or a grant that names them does,
 * except a contacts source, which stays owner-only (migration 234).
 */
export const GROUP_ONLY_SOURCE_KINDS: readonly string[] = ["mailbox", "calendar", "drive", "chat", "contacts"];

export interface GroupRecord {
  id: string;
  display_name: string | null;
  sources: string[];
  members: string[];
  created_at: string | null;
}

function toRecord(row: Record<string, unknown>): GroupRecord {
  const created = row.created_at;
  return {
    id: String(row.id),
    display_name: (row.display_name as string | null) ?? null,
    sources: Array.isArray(row.sources) ? (row.sources as string[]) : [],
    members: Array.isArray(row.members) ? (row.members as string[]) : [],
    created_at: created == null ? null : created instanceof Date ? created.toISOString() : String(created),
  };
}

// scope: operator-only the operator manages groups across every source
const GROUP_SELECT = `SELECT g.id, g.display_name, g.created_at,
  COALESCE((SELECT array_agg(s.id ORDER BY s.id) FROM collection_grants cg
              JOIN collections c ON c.id = cg.collection_id AND c.personal_member_id IS NULL
              JOIN sources s ON s.collection_id = cg.collection_id
             WHERE cg.grantee_kind = 'group' AND cg.grantee_id = g.id), '{}') AS sources,
  COALESCE((SELECT array_agg(gm.member_id ORDER BY gm.member_id) FROM group_members gm WHERE gm.group_id = g.id), '{}') AS members
  FROM groups g`;

export async function getGroup(engine: Engine, id: string): Promise<GroupRecord | null> {
  // scope: operator-only the operator manages groups across every source
  const r = await engine.query<Record<string, unknown>>(`${GROUP_SELECT} WHERE g.id = $1`, [id]);
  return r.rows[0] ? toRecord(r.rows[0]) : null;
}

export async function listGroups(engine: Engine): Promise<GroupRecord[]> {
  // scope: operator-only the operator manages groups across every source
  const r = await engine.query<Record<string, unknown>>(`${GROUP_SELECT} ORDER BY g.id`);
  return r.rows.map(toRecord);
}

/**
 * Refuses a source that is never shared with a group: an unknown one, the
 * owner's own brain without the explicit override, any member's personal
 * source (a transferred one included) or connector source
 * (core/member-sources.ts), an owner-only or archived source, and
 * a call transcript source.
 */
async function sourceFacts(engine: Pick<Engine, "query">, sourceId: string) {
  const r = await engine.query<{ kind: string; owner_only: boolean; archived: boolean; holders: string[] | null }>(
    // scope: operator-only the operator names one source to share or to give a member
    `SELECT s.kind, s.owner_only, s.archived IS TRUE AS archived,
            ARRAY(SELECT m.id FROM members m WHERE m.personal_source_id = s.id
                  UNION
                  SELECT t.recipient_member_id FROM member_handovers t
                   WHERE t.policy = 'transfer' AND t.state = 'applied' AND t.personal_source_id = s.id
                  UNION
                  SELECT ms.member_id FROM member_sources ms WHERE ms.source_id = s.id) AS holders
       FROM sources s WHERE s.id = $1`,
    [sourceId],
  );
  const src = r.rows[0];
  if (!src) throw new MemberError("not_found", `unknown source "${sourceId}" (list them with: memrain sources list)`);
  return src;
}

function refusalOf(src: Awaited<ReturnType<typeof sourceFacts>>): string | null {
  if (Array.isArray(src.holders) && src.holders.length > 0) return `is the personal source of member ${[...src.holders].sort().join(", ")}`;
  if (src.owner_only === true) return "is owner-only (memrain sources owner-only <id> off first, if the owner means to share it)";
  if (src.archived === true) return "is archived";
  if (UNSHARED_SOURCE_KINDS.includes(src.kind)) {
    return `holds call transcripts (kind ${src.kind}), which only the people on the call may read; keep it owner-only`;
  }
  return null;
}

/**
 * Why a source may not be read by a group, as a sentence, or null: every refusal a group
 * share applies (the owner's own brain included, with no override) plus a
 * Slack or Teams account of the owner's own. Collections apply it to a source placed
 * into, or sitting in, a collection a group is granted (core/collections.ts).
 */
export async function shareRefusal(engine: Pick<Engine, "query">, sourceId: string): Promise<string | null> {
  if (sourceId === OWNER_SOURCE_ID) return `source "${sourceId}" is the owner's own brain`;
  const why = refusalOf(await sourceFacts(engine, sourceId));
  return why === null ? ownChatsHold(engine, sourceId) : `source "${sourceId}" ${why}`;
}

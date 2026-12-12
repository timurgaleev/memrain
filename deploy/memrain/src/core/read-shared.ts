/**
 * Read-set helpers shared by the verifier's callers, now that every brain
 * reads through collections (core/collection-access.ts):
 *
 *   liveClientReadSources  an OAuth client's read set as the verifier hands it
 *                          to its client-credentials tokens
 *   narrowGroupOnlyScope   what an unscoped grant of anyone but the owner may
 *                          not read: mailbox, calendar, drive and chat sources
 *                          it does not hold, and every call transcript source
 *   readSourceRows         every source with the flags and holders the admin
 *                          Access page shows
 *
 * The per-credential "read every shared source" switch, group shares and share
 * restrictions were removed with migration 221.
 */
import { effectiveReadSourceIds } from "./auth-info.ts";
import { ACCESS_STATE_COLUMN, collectionReads, parseAccessState, withCollectionReads } from "./collection-access.ts";
import { memberAccess, memberRequired, throughMember } from "./members.ts";
import type { Engine } from "./engine/interface.ts";
import { GROUP_ONLY_SOURCE_KINDS, UNSHARED_SOURCE_KINDS } from "./groups.ts";

export interface SourceRow {
  id: string;
  kind: string;
  federated: boolean;
  archived: boolean;
  owner_only: boolean;
  /** Members holding it: as a personal source (named, or received by transfer) or a connector source. */
  holders: string[];
}

const list = (v: unknown): string[] => (Array.isArray(v) ? (v as unknown[]).map(String) : []);

/** Every source with its read flags and holders, in one statement. Throws when it cannot be read. */
export async function readSourceRows(engine: Pick<Engine, "query">): Promise<SourceRow[]> {
  const r = await engine.query<Record<string, unknown>>(
    // scope: operator-only every source's read flags and holders, never content
    `SELECT s.id, s.kind, s.federated, s.archived IS TRUE AS archived, s.owner_only,
            ARRAY(SELECT h.member_id FROM (
                    SELECT m.id AS member_id FROM members m WHERE m.personal_source_id = s.id
                    UNION
                    SELECT t.recipient_member_id FROM member_handovers t
                     WHERE t.policy = 'transfer' AND t.state = 'applied' AND t.personal_source_id = s.id
                    UNION
                    SELECT ms.member_id FROM member_sources ms WHERE ms.source_id = s.id) h
                  ORDER BY 1) AS holders
       FROM sources s ORDER BY s.id`,
  );
  return r.rows.map((row) => ({
    id: String(row.id),
    kind: String(row.kind),
    federated: row.federated === true,
    archived: row.archived === true,
    owner_only: row.owner_only === true,
    holders: list(row.holders),
  }));
}

/**
 * An OAuth client's read set as the token verifier hands it to its
 * client-credentials tokens (core/oauth-provider.ts withMembers): its
 * collections when the grant names sources. An enrollment's grant passes its
 * member as `grant_member_id`, which comes first, as on the verifier. Code
 * that re-checks a client's grant against a token it verified earlier (agent
 * jobs) compares with this, not with the raw row. Undefined for an unscoped
 * grant; null when the client's member may not use it, it names no member
 * where one is required (MEMRAIN_REQUIRE_MEMBER), or the read set cannot be
 * resolved, so the caller refuses.
 */
export async function liveClientReadSources(
  engine: Pick<Engine, "query">,
  row: { client_id: string; source_id: string | null; federated_read: string[] | null; grant_member_id?: string | null },
): Promise<string[] | undefined | null> {
  const grant = clientGrant(row);
  const r = await engine.query<{ member_id: string | null; access_state: string | null }>(
    // scope: upstream the client being re-checked, by its id
    `SELECT c.member_id, ${ACCESS_STATE_COLUMN} FROM oauth_clients c WHERE c.client_id = $1`,
    [row.client_id],
  );
  const access = await memberAccess(engine, [row.grant_member_id ?? null, r.rows[0]?.member_id ?? null]);
  if ("refused" in throughMember(grant, access, memberRequired())) return null;
  // As the verifier reads a client's tokens: an unreadable access state, or a failure, refuses.
  const state = parseAccessState(r.rows[0]?.access_state);
  if (r.rows[0] !== undefined && state?.model !== "collections") return null;
  if (effectiveReadSourceIds(grant) === undefined) return undefined;
  if (state?.model !== "collections") return null;
  const member = access?.memberId ?? null;
  const reads = await collectionReads(engine, { kind: "client", id: row.client_id, member }, state.revision).catch((err: unknown) => {
    console.error(`[access] client "${row.client_id}": read set not resolved: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  return reads === null ? null : effectiveReadSourceIds(withCollectionReads(grant, reads));
}

/** A client or enrollment grant as the verifier reads it from its row. */
export function clientGrant(row: { source_id: string | null; federated_read: string[] | null }): { sourceId?: string; allowedSources?: string[] } {
  return {
    ...(row.source_id ? { sourceId: row.source_id } : {}),
    ...(Array.isArray(row.federated_read) ? { allowedSources: row.federated_read } : {}),
  };
}

/**
 * An unscoped grant held by anyone but the owner (the static public bearer, a
 * key bound to no one, a member's key that names no source): the sources it
 * may read, without every mail, calendar, drive and chat source
 * (GROUP_ONLY_SOURCE_KINDS) and every call transcript source
 * (UNSHARED_SOURCE_KINDS) the reader does not hold. Being federated never
 * opens a personal inbox, drive or chat, and neither does a collection: a
 * grant that names the source does, and so does holding it (a member's own
 * connector sources, her own meeting source included, stay open to her own key).
 * `granted` is the grant so far (undefined for the whole brain, or narrowed
 * by owner-only sources); `scope` comes back unchanged when nothing is
 * closed, so an unscoped read keeps its unscoped SQL. `closed` names the
 * sources taken out, which the caller also fences as origins (rows derived
 * from them and stored elsewhere). The operator and the owner's credential
 * never reach this: their reads stay as they are.
 */
export async function narrowGroupOnlyScope(
  engine: Pick<Engine, "query">,
  granted: string[] | undefined,
  member: string | null,
): Promise<{ scope: string[] | undefined; closed: string[] }> {
  const r = await engine.query<{ all_sources: string[] | null; closed: string[] | null }>(
    // scope: upstream the verifier resolves which sources an unscoped caller reads, never content
    `SELECT COALESCE(array_agg(s.id ORDER BY s.id), '{}') AS all_sources,
            COALESCE(array_agg(s.id ORDER BY s.id) FILTER (
              WHERE NOT EXISTS (SELECT 1 FROM member_sources ms WHERE ms.source_id = s.id AND ms.member_id = $2)
                AND (s.kind = ANY($3::text[]) OR s.kind = ANY($1::text[]))), '{}') AS closed
       FROM sources s`,
    [[...GROUP_ONLY_SOURCE_KINDS], member, [...UNSHARED_SOURCE_KINDS]],
  );
  const closed = list(r.rows[0]?.closed);
  if (closed.length === 0) return { scope: granted, closed };
  const shut = new Set(closed);
  return { scope: (granted ?? list(r.rows[0]?.all_sources)).filter((id) => !shut.has(id)), closed };
}

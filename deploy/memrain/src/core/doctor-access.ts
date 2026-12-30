/**
 * Doctor checks for who reads the brain: the owner, unbound credentials on a
 * brain that serves several people, personal sources left open there,
 * former members' personal data still waiting for a decision, a member
 * offboarding queued in Pro that Lite will not run, groups or
 * shared sources no member reads, and sources no credential reads.
 * Each turns its own probe failure into a `warn`, and none prints a personal
 * identifier: an email or account never reaches a check's detail.
 */
import { readMemberSources } from "./member-isolation.ts";
import { couldNotCheck } from "./doctor-categories.ts";
import type { Engine } from "./engine/interface.ts";
import type { TenancyCheck } from "./doctor-oauth.ts";
import { ownerView } from "./brain-owner.ts";
import { ownerIdentity } from "./owner-identity.ts";
import { readBrainAccess } from "./caller-access.ts";
import { unscopedConnections } from "./requester-scope.ts";
import { provenanceBackfilled } from "./owner-only.ts";
import { GROUP_ONLY_SOURCE_KINDS, UNSHARED_SOURCE_KINDS } from "./groups.ts";
import { unreadSources } from "./unread-sources.ts";

/** Warns when ownership is ambiguous: an inactive owner setting, a shared brain with no owner, or conflicting identifiers. */
export async function checkOwnerIdentity(engine: Engine, env: string | undefined = process.env["MEMRAIN_OWNER_ENTITY"]): Promise<TenancyCheck> {
  const name = "owner-identity";
  try {
    const view = await ownerView(engine);
    const { serves } = await readBrainAccess(engine);
    const id = await ownerIdentity(engine, { env });
    const problems: string[] = [];
    if (view.inactive) problems.push(`the owner setting names member "${view.inactive.value}", which is not an enabled member, so no credential reads as the owner (memrain member owner <id>)`);
    if (serves.several && view.owner === null && !view.inactive) problems.push("the brain serves several people and names no owner member, so nobody's credential reads private facts (memrain member owner <id>)");
    const shared = id.conflicts.filter((c) => c.kind === "identifier_shared").length;
    const pages = id.conflicts.find((c) => c.kind === "several_pages");
    if (shared > 0) problems.push(`${shared} owner identifier(s) are claimed by more than one member and count for neither`);
    if (pages && pages.kind === "several_pages") problems.push(`${pages.pages.length} person pages carry an owner email, so none is taken as the owner's page`);
    if ((env ?? "").trim() !== "" && id.entity?.basis !== "configured") problems.push("MEMRAIN_OWNER_ENTITY is set but is not a usable entity slug, so first-person claims stay unattributed");
    if (problems.length > 0) {
      return { name, ok: true, status: "warn", detail: `${problems.join("; ")}. Run memrain identity to see every signal.` };
    }
    const owner = view.owner ? `owner member ${view.owner}` : "no owner member (the local operator)";
    const page = id.entity ? `owner page ${id.entity.slug} (${id.entity.basis})` : "no owner page";
    return { name, ok: true, status: "ok", detail: `${owner}; ${page}; ${id.identifiers.length} identifier(s)` };
  } catch (e) {
    return couldNotCheck(name, e);
  }
}

/** Warns per live credential bound to nobody on a brain that serves several people: its reads are refused. */
export async function checkUnscopedSharedReads(engine: Engine): Promise<TenancyCheck> {
  const name = "unscoped-shared-reads";
  try {
    const found = await unscopedConnections(engine);
    if (found === null) return { name, ok: true, status: "ok", detail: "the brain serves one person; unbound credentials read as before" };
    if (found.connections.length === 0) return { name, ok: true, status: "ok", detail: "the brain serves several people and every live credential names a member or a source" };
    const list = found.connections.slice(0, 10).map((c) => `${c.kind} ${c.name} (fix: ${c.fix})`).join("; ");
    const more = found.connections.length > 10 ? `; and ${found.connections.length - 10} more` : "";
    return {
      name, ok: true, status: "warn",
      detail: `the brain serves several people and ${found.connections.length} live credential(s) are bound to nobody, so their reads are refused (requester_scope_required): ${list}${more}`,
    };
  } catch (e) {
    return couldNotCheck(name, e);
  }
}

/**
 * Warns when a mailbox, calendar or call transcript (transcript, meeting)
 * source is not owner-only, or owner-only sources have no owner to read them.
 * A mailbox or calendar in a collection granted to a group is a team mailbox
 * and is meant to be read by that group; a call transcript source is never
 * shared (core/groups.ts).
 */
export async function checkOwnerOnlySources(engine: Engine): Promise<TenancyCheck> {
  const name = "owner-only-sources";
  try {
    const { serves, ownerOnlySources, ownerMember } = await readBrainAccess(engine);
    // On a team brain lineage also keeps members' personal data apart (core/member-isolation.ts).
    const members = await readMemberSources(engine, serves.several);
    const team = members.team;
    const open = await engine.query<{ id: string }>(
      // scope: operator-only doctor lists personal source kinds
      `SELECT s.id FROM sources s
        WHERE NOT s.owner_only AND s.archived IS NOT TRUE
          AND (s.kind = ANY($1::text[])
               OR (s.kind = ANY($2::text[]) AND NOT EXISTS (
                     SELECT 1 FROM collection_grants cg JOIN collections c ON c.id = cg.collection_id AND c.personal_member_id IS NULL
                      WHERE cg.collection_id = s.collection_id AND cg.grantee_kind = 'group')))
        ORDER BY s.id`,
      [[...UNSHARED_SOURCE_KINDS], [...GROUP_ONLY_SOURCE_KINDS]],
    );
    const marked = `${ownerOnlySources.length} owner-only source(s)`;
    const unrecorded = async (what: string, who: string): Promise<TenancyCheck> => ({
      name, ok: true, status: "warn",
      detail: `${what}, but the origins of rows derived before this release were never recorded, so those rows stay readable ${who}. ` +
        "Run memrain sources provenance (dry run), then memrain sources provenance --apply.",
    });
    if (ownerOnlySources.length > 0 && !(await provenanceBackfilled(engine))) {
      return unrecorded(marked, team ? "to remote keys and to members other than the one whose source they came from" : "to remote keys");
    }
    if (ownerOnlySources.length > 0 && ownerMember === null) {
      return {
        name, ok: true, status: "warn",
        detail: `${marked}, and no owner member is set, so no remote key reads them, only the local operator. ` +
          "Name the owner with memrain member owner <id> and bind the owner's keys to that member.",
      };
    }
    if (open.rows.length === 0 && team && !members.provenanceRecorded) {
      return unrecorded("This brain serves several people", "to members other than the one whose source they came from");
    }
    if (open.rows.length === 0) return { name, ok: true, status: "ok", detail: ownerOnlySources.length > 0 ? `${marked}; closed to every remote key but the owner's` : marked };
    const readers = serves.several ? "every member and key they are granted to" : "every remote key they are granted to, the owner's or not";
    return {
      name, ok: true, status: "warn",
      detail: `${open.rows.length} personal source(s) are not owner-only, so ${readers} reads them: ${open.rows.map((r) => r.id).join(", ")}. ` +
        "Mark the owner's own with memrain sources owner-only <id> on, then run memrain sources provenance (dry run) and --apply.",
    };
  } catch (e) {
    return couldNotCheck(name, e);
  }
}

/** Days a former member's personal data may wait for an erase or transfer before the doctor warns. */
export const KEPT_MEMBER_DATA_DAYS = 30;

const DAY_MS = 24 * 3600_000;

/**
 * Warns when a disabled or removed member has named a personal source for more
 * than 30 days since it was switched off: no member reads that data, and only
 * an erase or a transfer settles it (a kept source stays on the list).
 */
export async function checkKeptMemberData(engine: Engine, nowMs: number = Date.now()): Promise<TenancyCheck> {
  const name = "member-data-kept";
  try {
    const r = await engine.query<{ id: string; since: unknown }>(
      `SELECT m.id,
              COALESCE((SELECT max(a.created_at) FROM member_audit a
                         WHERE a.member_id = m.id AND a.action IN ('disable', 'remove')), m.updated_at) AS since
         FROM members m
        WHERE m.status <> 'enabled' AND m.personal_source_id IS NOT NULL
        ORDER BY m.id`,
    );
    const late = r.rows
      .map((row) => ({ id: row.id, days: Math.floor((nowMs - new Date(row.since instanceof Date ? row.since : String(row.since)).getTime()) / DAY_MS) }))
      .filter((m) => m.days > KEPT_MEMBER_DATA_DAYS);
    if (late.length === 0) {
      return { name, ok: true, status: "ok", detail: r.rows.length === 0 ? "no former member's personal data is kept" : `${r.rows.length} former member(s)' personal data kept for ${KEPT_MEMBER_DATA_DAYS} days or less` };
    }
    const list = late.slice(0, 10).map((m) => `${m.id} (${m.days} days)`).join(", ");
    const more = late.length > 10 ? `, and ${late.length - 10} more` : "";
    return {
      name, ok: true, status: "warn",
      detail: `${late.length} former member(s)' personal data has been kept for more than ${KEPT_MEMBER_DATA_DAYS} days and no member reads it: ${list}${more}. ` +
        "Lite has no offboarding: settle it with Memrain Pro's memrain member offboard, or leave it kept.",
    };
  } catch (e) {
    return couldNotCheck(name, e);
  }
}

/**
 * Warns when a Pro database came with a member offboarding still queued:
 * Lite runs no offboarding, so the job never runs (the worker fails it with
 * no handler) and the member's personal source stays as it was.
 */
export async function checkQueuedOffboard(engine: Engine): Promise<TenancyCheck> {
  const name = "member-offboard-queued";
  try {
    const r = await engine.query<{ member_id: string | null }>(
      `SELECT payload->>'member_id' AS member_id FROM jobs
        WHERE kind = 'member_offboard'
          AND (status IN ('pending', 'running') OR (status = 'failed' AND last_error LIKE 'no handler registered%'))
        ORDER BY id`,
    );
    if (r.rows.length === 0) return { name, ok: true, status: "ok", detail: "no member offboarding is waiting" };
    const ids = [...new Set(r.rows.map((row) => row.member_id ?? "?"))].join(", ");
    return {
      name, ok: true, status: "warn",
      detail: `${r.rows.length} member offboarding job(s) from Memrain Pro will not run here (member ${ids}): Lite has no offboarding, ` +
        "so those members' personal sources stay as they are. Finish them with Memrain Pro, or cancel them with memrain jobs.",
    };
  } catch (e) {
    return couldNotCheck(name, e);
  }
}

/**
 * Warns when a group has no enabled member, or a source sits only in
 * collections granted to such groups: no member reads it through a group (the
 * owner's credentials and the local operator still may).
 */
export async function checkSharedSources(engine: Engine): Promise<TenancyCheck> {
  const name = "shared-sources";
  try {
    const r = await engine.query<{ id: string; members: number; sources: string[] | null }>(
      // scope: operator-only doctor lists groups and what they share, never content
      `SELECT g.id,
              (SELECT count(*)::int FROM group_members gm JOIN members m ON m.id = gm.member_id
                WHERE gm.group_id = g.id AND m.status = 'enabled') AS members,
              ARRAY(SELECT s.id FROM collection_grants cg
                      JOIN collections c ON c.id = cg.collection_id AND c.personal_member_id IS NULL
                      JOIN sources s ON s.collection_id = cg.collection_id
                     WHERE cg.grantee_kind = 'group' AND cg.grantee_id = g.id ORDER BY 1) AS sources
         FROM groups g ORDER BY g.id`,
    );
    if (r.rows.length === 0) return { name, ok: true, status: "ok", detail: "no groups, so no source is shared through one" };
    const empty = r.rows.filter((g) => Number(g.members) === 0).map((g) => g.id);
    const read = new Set(r.rows.filter((g) => Number(g.members) > 0).flatMap((g) => g.sources ?? []));
    const unread = [...new Set(r.rows.flatMap((g) => g.sources ?? []))].filter((s) => !read.has(s)).sort();
    const problems: string[] = [];
    if (empty.length > 0) problems.push(`${empty.length} group(s) have no enabled member: ${empty.join(", ")}`);
    if (unread.length > 0) problems.push(`${unread.length} shared source(s) are shared only with those groups, so no member reads them: ${unread.join(", ")}`);
    if (problems.length > 0) {
      return {
        name, ok: true, status: "warn",
        detail: `${problems.join("; ")}. Add members (memrain group add-member <group> <member>), or remove the group (memrain group remove <group>) or the grant (memrain collections revoke <collection> --group <group>).`,
      };
    }
    const shared = new Set(r.rows.flatMap((g) => g.sources ?? [])).size;
    return { name, ok: true, status: "ok", detail: `${r.rows.length} group(s), each with an enabled member; ${shared} shared source(s)` };
  } catch (e) {
    return couldNotCheck(name, e);
  }
}

/**
 * Warns per source that holds live pages no live credential reads
 * (core/unread-sources.ts): every chat answers as if it held nothing.
 */
export async function checkUnreadSources(engine: Engine): Promise<TenancyCheck> {
  const name = "unread-sources";
  try {
    const found = await unreadSources(engine);
    if (found === null) {
      return { name, ok: true, status: "warn", detail: "unknown: this database predates the tables and columns the check reads, so it cannot tell which sources a credential reads. Run the migrations." };
    }
    if (found.length === 0) return { name, ok: true, status: "ok", detail: "every source with pages is read by a live credential, or marked private" };
    const listed = (xs: typeof found) => xs.slice(0, 10).map((s) => `${s.id} (${s.pages} pages)`).join(", ") + (xs.length > 10 ? `, and ${xs.length - 10} more` : "");
    if (found.some((s) => s.collection_id !== undefined)) {
      // Collections mode: a source in no collection waits for the owner to place it or keep it private.
      const unplaced = found.filter((s) => s.collection_id === null);
      const placed = found.filter((s) => typeof s.collection_id === "string");
      const problems: string[] = [];
      if (unplaced.length > 0) problems.push(`${unplaced.length} source(s) sit in no collection, so no chat reads them: ${listed(unplaced)}`);
      if (placed.length > 0) {
        problems.push(`${placed.length} source(s) sit in a collection no live credential holds: ${placed.slice(0, 10).map((s) => `${s.id} (in ${s.collection_id})`).join(", ")}${placed.length > 10 ? `, and ${placed.length - 10} more` : ""}`);
      }
      return {
        name, ok: true, status: "warn",
        detail: `${problems.join("; ")}. Place each on Connected accounts in the admin panel or with memrain collections place <source> <collection>, ` +
          "grant a collection no chat holds with memrain collections grant, or mark a source private there.",
      };
    }
    return {
      name, ok: true, status: "warn",
      detail: `${found.length} source(s) hold pages that no live credential reads, so no chat finds them: ${listed(found)}. ` +
        "Open each to the credentials that should read it on Connected accounts in the admin panel, or with memrain auth permissions <name> set-read-sources " +
        "(a token) or memrain auth rescope-client (an OAuth client); or mark it private there.",
    };
  } catch (e) {
    return couldNotCheck(name, e);
  }
}

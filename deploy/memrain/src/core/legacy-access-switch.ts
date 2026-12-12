/**
 * The switch of a Lite v0.26 brain from per-credential source lists to
 * collections, run by the migrator inside migration 221's own transaction,
 * right before 221's SQL (core/migrate.ts). 221 refuses a non-empty brain that
 * still reads through the lists, and every Lite v0.26 brain does.
 *
 *   oracle    what every live credential read on v0.26.2, by that release's
 *             rules: the source list on its row (or the whole brain when it
 *             names none), nothing for a credential v0.26.2 refused (bound to
 *             a member that is not the enabled owner, or carrying a read
 *             floor, min_trust), and no owner-only source unless it reads as
 *             the owner.
 *   proposal  collections that reproduce it: sources read by the same
 *             credentials share a collection; the one every reading
 *             credential reads is open, and those credentials read every open
 *             collection (credential_scopes all_open); the rest are restricted
 *             and granted. A credential that reads nothing gets no scope row,
 *             so it reads nothing through collections either.
 *   proof     after writing, each live credential row is read again with this
 *             release's code (the member step of the token verifier, the
 *             collections resolver SQL, the owner-only rule) and must read
 *             exactly what the oracle says. Any difference throws, and the
 *             migration transaction rolls back to 220.
 *   revoke    a credential v0.26.2 refused at authentication that this
 *             release would accept (bound to an enabled member that is not the
 *             owner, or carrying min_trust) is revoked: accepted, it would keep
 *             its write source. It was unusable before, so nothing it could do
 *             is lost. The audit row names each one.
 *
 * An empty brain, and one whose list tables hold rows (written by a team
 * release, never by Lite), are left to 221 itself: 221 switches the first and
 * refuses the second with its own steps.
 */
import type { Engine } from "./engine/interface.ts";
import { effectiveReadSourceIds } from "./auth-info.ts";
import { callerIsOwner, readBrainAccess } from "./caller-access.ts";
import { readCredentialCollections } from "./collection-access.ts";
import { writeCollectionAudit } from "./collection-holders.ts";
import type { ScopedCredential } from "./collections.ts";
import { UNSHARED_SOURCE_KINDS } from "./groups.ts";
import { memberAccess, memberRequired, throughMember } from "./members.ts";

const WHO = { actor: "legacy-access-switch", via: "migration" } as const;

/** Every table the oracle and the proposal read, locked against writers of an older process still running. */
const LOCKED = [
  "access_tokens", "oauth_clients", "oauth_enrollments", "oauth_tokens", "members", "member_sources",
  "member_handovers", "sources", "config", "collections", "collection_grants", "credential_scopes",
] as const;

interface Grant {
  sourceId?: string;
  allowedSources?: string[];
}

/** One live credential row, as the verifier of either release resolves it. */
interface CredentialRow {
  /** How collections name it; null for a grant-bound OAuth token that names no enrollment. */
  cred: ScopedCredential | null;
  label: string;
  /** Member ids the row names, most specific first; null entries are unbound. */
  members: Array<string | null>;
  floored: boolean;
  grant: Grant;
  /** Revokes this one row the way this release's own revoke does. */
  revoke: { sql: string; key: string };
}

export class LegacyAccessSwitchError extends Error {
  constructor(readonly differences: string[]) {
    super(
      "migration 221 stopped: this brain's credentials could not be moved to collections with exactly the reads " +
        "they had, so nothing was changed and the database stays at migration 220. Differences:\n" +
        differences.map((d) => `  - ${d}`).join("\n") +
        "\nTo upgrade: start the previous release (v0.26.2) on this database again, revoke each credential listed " +
        "(memrain auth revoke <name>, memrain auth revoke-client <client_id>, memrain auth revoke-enrollment <id>) " +
        "or move what it reads, then start this release again.",
    );
    this.name = "LegacyAccessSwitchError";
  }
}

const sorted = (xs: Iterable<string>): string[] => [...new Set(xs)].sort();

/** v0.26.2 and this release parse a PAT's `permissions.source_id` the same way (oauth-provider parseLegacyTokenScope). */
function patGrant(permissions: unknown): Grant {
  let p = permissions;
  if (typeof p === "string") {
    try {
      p = JSON.parse(p);
    } catch {
      p = undefined;
    }
  }
  const raw = p && typeof p === "object" ? (p as Record<string, unknown>).source_id : undefined;
  if (typeof raw === "string" && raw.length > 0) return { sourceId: raw, allowedSources: [raw] };
  if (Array.isArray(raw)) {
    const list = raw.filter((s): s is string => typeof s === "string" && s.length > 0);
    if (list.length > 0) return { sourceId: list[0]!, allowedSources: list };
  }
  return { sourceId: "default" };
}

function oauthGrant(sourceId: unknown, federated: unknown): Grant {
  return {
    ...(typeof sourceId === "string" ? { sourceId } : {}),
    ...(Array.isArray(federated) ? { allowedSources: federated as string[] } : {}),
  };
}

async function readRows(tx: Engine): Promise<CredentialRow[]> {
  const out: CredentialRow[] = [];
  const pats = await tx.query<{ id: string; name: string; permissions: unknown; member_id: string | null; min_trust: string | null }>(
    // scope: operator-only every live PAT's grant, never its hash
    `SELECT id::text AS id, name, permissions, member_id, min_trust FROM access_tokens WHERE revoked_at IS NULL ORDER BY id`,
  );
  for (const t of pats.rows) {
    out.push({
      cred: { kind: "token", id: t.name }, label: `token ${t.name}`, members: [t.member_id], floored: t.min_trust !== null, grant: patGrant(t.permissions),
      revoke: { sql: `UPDATE access_tokens SET revoked_at = now() WHERE id = $1::bigint`, key: t.id },
    });
  }
  const clients = await tx.query<{ client_id: string; source_id: string | null; federated_read: string[] | null; member_id: string | null; min_trust: string | null }>(
    // scope: operator-only every live client-mode OAuth client's grant
    `SELECT client_id, source_id, federated_read, member_id, min_trust FROM oauth_clients
      WHERE deleted_at IS NULL AND tenant_mode = 'client' ORDER BY client_id`,
  );
  for (const c of clients.rows) {
    out.push({
      cred: { kind: "client", id: c.client_id }, label: `client ${c.client_id}`, members: [c.member_id], floored: c.min_trust !== null,
      grant: oauthGrant(c.source_id, c.federated_read),
      // A deleted client is what `memrain auth revoke-client` leaves; the verifier refuses every token it issued.
      revoke: { sql: `UPDATE oauth_clients SET deleted_at = now() WHERE client_id = $1`, key: c.client_id },
    });
  }
  const enrollments = await tx.query<{ id: string; source_id: string; federated_read: string[]; member_id: string | null; client_member_id: string | null; min_trust: string | null }>(
    // scope: operator-only every redeemed, live enrollment's grant
    `SELECT e.id, e.source_id, e.federated_read, e.member_id, c.member_id AS client_member_id, c.min_trust
       FROM oauth_enrollments e LEFT JOIN oauth_clients c ON c.client_id = e.client_id
      WHERE e.revoked_at IS NULL AND e.used_at IS NOT NULL
        AND EXISTS (SELECT 1 FROM oauth_clients ec WHERE ec.deleted_at IS NULL AND ec.tenant_mode = 'enrollment'
                     AND (e.client_id IS NULL OR ec.client_id = e.client_id))
      ORDER BY e.id`,
  );
  for (const e of enrollments.rows) {
    out.push({
      cred: { kind: "enrollment", id: e.id }, label: `enrollment ${e.id}`, members: [e.member_id, e.client_member_id], floored: e.min_trust !== null,
      grant: oauthGrant(e.source_id, e.federated_read),
      revoke: { sql: `UPDATE oauth_enrollments SET revoked_at = now() WHERE id = $1`, key: e.id },
    });
  }
  // Each live OAuth token reads its own grant: a grant-bound one the copy on its row, any other its client's.
  const tokens = await tx.query<{ token_hash: string; client_id: string; grant_bound: boolean; grant_id: string | null; source_id: string | null; federated_read: string[] | null; grant_member_id: string | null; client_member_id: string | null; min_trust: string | null }>(
    // scope: operator-only every live OAuth token's grant; its hash only to revoke it
    `SELECT t.token_hash, t.client_id, t.grant_bound, t.grant_id,
            CASE WHEN t.grant_bound THEN t.source_id ELSE c.source_id END AS source_id,
            CASE WHEN t.grant_bound THEN t.federated_read ELSE c.federated_read END AS federated_read,
            CASE WHEN t.grant_bound THEN e.member_id END AS grant_member_id,
            c.member_id AS client_member_id, c.min_trust
       FROM oauth_tokens t
       JOIN oauth_clients c ON c.client_id = t.client_id AND c.deleted_at IS NULL
       LEFT JOIN oauth_enrollments e ON t.grant_bound AND e.id = t.grant_id
      WHERE t.revoked_at IS NULL AND t.token_type IN ('access', 'refresh')
        AND t.expires_at >= extract(epoch FROM now())
        AND (NOT t.grant_bound OR t.grant_id IS NULL OR e.revoked_at IS NULL)
      ORDER BY t.client_id, t.created_at, t.token_hash`,
  );
  for (const t of tokens.rows) {
    const cred: ScopedCredential | null = t.grant_bound !== true ? { kind: "client", id: t.client_id }
      : t.grant_id !== null ? { kind: "enrollment", id: t.grant_id } : null;
    out.push({
      cred, label: `an OAuth token of client ${t.client_id}`, members: [t.grant_member_id, t.client_member_id],
      floored: t.min_trust !== null, grant: oauthGrant(t.source_id, t.federated_read),
      revoke: { sql: `UPDATE oauth_tokens SET revoked_at = now() WHERE token_hash = $1`, key: t.token_hash },
    });
  }
  return out;
}

interface Brain {
  sources: Map<string, { kind: string; held: boolean }>;
  ownerOnly: Set<string>;
  /** The owner member while it is enabled (v0.26.2 liveOwnerMember; this release's readBrainAccess). */
  owner: string | null;
}

function closeOwnerOnly(brain: Brain, raw: Iterable<string>, owner: boolean): string[] {
  return sorted([...raw].filter((s) => brain.sources.has(s) && (owner || !brain.ownerOnly.has(s))));
}

/** What `row` read on v0.26.2 (oauth-provider withMembers + readFloor, source-scope, owner-only); null: refused. */
function oracle(brain: Brain, row: CredentialRow): string[] | null {
  if (row.floored) return null;
  const named = row.members.filter((m): m is string => m !== null);
  if (named.length === 0 && memberRequired()) return null;
  if (named.length > 0 && (brain.owner === null || named.some((m) => m !== brain.owner))) return null;
  const list = effectiveReadSourceIds(row.grant);
  return closeOwnerOnly(brain, list ?? brain.sources.keys(), named.length > 0);
}

/** What `row` reads with this release, against the rows in `tx` (oauth-provider withMembers); null: refused. */
async function current(tx: Engine, brain: Brain, row: CredentialRow): Promise<string[] | null> {
  const access = await memberAccess(tx, row.members);
  if ("refused" in throughMember(row.grant, access, memberRequired())) return null;
  const member = access?.memberId ?? null;
  const owner = callerIsOwner({ ...(member !== null ? { memberId: member } : {}), isPublic: false }, { ownerMember: brain.owner });
  const list = effectiveReadSourceIds(row.grant);
  if (list === undefined) return closeOwnerOnly(brain, brain.sources.keys(), owner);
  if (row.cred === null) return [];
  return closeOwnerOnly(brain, (await readCredentialCollections(tx, { ...row.cred, member })).reads, owner);
}

/** The collections, grants and scopes that give each credential `reads[key]`. */
function propose(brain: Brain, reads: Map<string, { cred: ScopedCredential; sources: string[] }>) {
  const readersOf = new Map<string, string[]>();
  for (const [key, r] of reads) for (const s of r.sources) readersOf.set(s, [...(readersOf.get(s) ?? []), key]);
  // Every reader is unbound or the owner's (v0.26.2 refused the rest), so each one's ceiling is every shared collection.
  const readers = [...reads.keys()].sort();
  const groups = new Map<string, { sources: string[]; readers: string[]; unshared: boolean }>();
  for (const [s, info] of [...brain.sources].sort(([a], [b]) => a.localeCompare(b))) {
    const rs = sorted(readersOf.get(s) ?? []);
    // Read by nobody, or held by a member (only that member's personal collection may hold it): no collection.
    if (rs.length === 0 || info.held) continue;
    const unshared = UNSHARED_SOURCE_KINDS.includes(info.kind);
    const sig = `${rs.join("\n")}\u0001${unshared ? "u" : ""}`;
    const g = groups.get(sig) ?? { sources: [], readers: rs, unshared };
    g.sources.push(s);
    groups.set(sig, g);
  }
  const shared = [...groups.values()].map((g) => ({ ...g, open: !g.unshared && g.readers.length === readers.length }));
  shared.sort((a, b) => Number(b.open) - Number(a.open) || b.sources.length - a.sources.length || a.sources[0]!.localeCompare(b.sources[0]!));
  let meetings = 0;
  const collections = shared.map((c, i) => ({
    id: `c-${i + 1}`,
    name: c.open && i === 0 ? "Personal" : c.unshared ? (++meetings === 1 ? "Meetings" : `Meetings ${meetings}`) : `Collection ${i + 1}`,
    visibility: c.open ? "open" as const : "restricted" as const,
    sources: c.sources,
    // An open collection reaches its readers through all_open; a restricted one through a grant each.
    grants: c.open ? [] : c.readers.map((k) => reads.get(k)!.cred),
  }));
  return { collections, scopes: readers.map((k) => reads.get(k)!.cred) };
}

/**
 * Switch a legacy, non-empty Lite brain to collections, or throw
 * LegacyAccessSwitchError without writing. Runs inside the transaction that
 * applies migration 221, under the migrator's lock; the caller has checked
 * that 221 is not applied yet.
 */
export async function switchLegacyAccess(tx: Engine): Promise<void> {
  // No access_state row means 218 has not run on this engine: 221's own guard decides then.
  // scope: operator-only the migrator reads the brain's access model, never page content
  const state = await tx.query<{ model: string }>(`SELECT model FROM access_state WHERE id = 1 FOR UPDATE`);
  if (state.rows[0]?.model !== "legacy") return;
  // 221's own emptiness test, plus the list tables: either way 221 decides on its own.
  // scope: operator-only the migrator asks whether the brain holds anything at all, never reads page content
  const skip = await tx.query<{ skip: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM group_sources) OR EXISTS (SELECT 1 FROM credential_read_shared)
         OR EXISTS (SELECT 1 FROM source_share_restrictions)
         OR NOT (EXISTS (SELECT 1 FROM pages) OR EXISTS (SELECT 1 FROM members)
                 OR EXISTS (SELECT 1 FROM access_tokens WHERE revoked_at IS NULL)
                 OR EXISTS (SELECT 1 FROM oauth_clients WHERE deleted_at IS NULL)
                 OR EXISTS (SELECT 1 FROM oauth_enrollments WHERE revoked_at IS NULL)
                 OR EXISTS (SELECT 1 FROM oauth_tokens WHERE revoked_at IS NULL)) AS skip`,
  );
  if (skip.rows[0]!.skip) return;
  await tx.query(`LOCK TABLE ${LOCKED.join(", ")} IN SHARE ROW EXCLUSIVE MODE`);

  const src = await tx.query<{ id: string; kind: string; owner_only: boolean; held: boolean }>(
    `SELECT id, kind, owner_only, cardinality(memrain_source_holders(id)) > 0 AS held FROM sources ORDER BY id`,
  );
  const access = await readBrainAccess(tx);
  const brain: Brain = {
    sources: new Map(src.rows.map((s) => [s.id, { kind: s.kind, held: s.held === true }])),
    ownerOnly: new Set(access.ownerOnlySources),
    owner: access.ownerMember,
  };
  const existing = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM collections`);
  if (Number(existing.rows[0]!.n) > 0) throw new LegacyAccessSwitchError(["the brain already holds collections, which v0.26.2 never wrote"]);

  const rows = await readRows(tx);
  const before = rows.map((r) => oracle(brain, r));
  // One read set per credential; a row that disagrees with it shows up in the proof.
  const reads = new Map<string, { cred: ScopedCredential; sources: string[] }>();
  rows.forEach((r, i) => {
    if (r.cred === null || effectiveReadSourceIds(r.grant) === undefined || !before[i]?.length) return;
    const key = `${r.cred.kind}:${r.cred.id}`;
    if (!reads.has(key)) reads.set(key, { cred: r.cred, sources: before[i]! });
  });
  const p = propose(brain, reads);

  for (const c of p.collections) {
    await tx.query(
      `INSERT INTO collections (id, display_name, visibility, actor, via) VALUES ($1, $2, $3, $4, $5)`,
      [c.id, c.name, c.visibility, WHO.actor, WHO.via],
    );
    await tx.query(`UPDATE sources SET collection_id = $1 WHERE id = ANY($2::text[])`, [c.id, c.sources]);
    for (const g of c.grants) {
      await tx.query(
        `INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) VALUES ($1, $2, $3, $4, $5)`,
        [c.id, g.kind, g.id, WHO.actor, WHO.via],
      );
    }
  }
  const open = p.collections.some((c) => c.visibility === "open");
  for (const s of p.scopes) {
    await tx.query(
      `INSERT INTO credential_scopes (credential_kind, credential_id, mode, actor, via) VALUES ($1, $2, $3, $4, $5)`,
      [s.kind, s.id, open ? "all_open" : "selected", WHO.actor, WHO.via],
    );
  }

  const differences: string[] = [];
  const revoked: CredentialRow[] = [];
  for (const [i, r] of rows.entries()) {
    const after = await current(tx, brain, r);
    if (before[i] === null) {
      if (after !== null) revoked.push(r);
      continue;
    }
    const was = before[i]!;
    const missing = was.filter((s) => !after?.includes(s));
    const extra = (after ?? []).filter((s) => !was.includes(s));
    if (missing.length > 0 || extra.length > 0) {
      differences.push(`${r.label}: read ${was.join(", ") || "nothing"}; would read ${after?.join(", ") || "nothing"}`);
    }
  }
  if (differences.length > 0) throw new LegacyAccessSwitchError(sorted(differences));
  for (const r of revoked) await tx.query(r.revoke.sql, [r.revoke.key]);

  await tx.query(`UPDATE access_state SET model = 'collections', switched_at = now(), switched_by = $1 WHERE id = 1`, [WHO.actor]);
  await writeCollectionAudit(tx, WHO, {
    action: "switch",
    before: { model: "legacy" },
    after: {
      model: "collections",
      collections: p.collections.map((c) => ({ id: c.id, name: c.name, visibility: c.visibility, sources: c.sources })),
      credentials: rows.length,
      differences: 0,
      // Refused by v0.26.2, accepted by this release: revoked so they stay unusable.
      revoked: revoked.map((r) => r.label).sort(),
    },
  });
}

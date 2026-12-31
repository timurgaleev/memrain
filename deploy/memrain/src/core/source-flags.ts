/**
 * A source's owner-only and federated flags as the admin changes them: which
 * live credentials would gain or lose the source, and the audited change
 * through the same core functions `memrain sources owner-only|federate|
 * unfederate` call (core/owner-only.ts setSourceOwnerOnly, core/sources.ts
 * setSourceFederated).
 *
 * The preview follows the read path (mcp/dispatch.ts): a credential's grant
 * as the verifier resolves it, for the flags before and after
 * (core/unread-sources.ts credentialReadSetsAround); for a grant that names no
 * source, the federated sources, less the mailbox, calendar, drive, chat and
 * transcript sources only a holder opens (core/read-shared.ts
 * narrowGroupOnlyScope); then an owner-only
 * source is closed to every credential but the owner's. The public bearer, when
 * this brain serves one, reads like an unscoped key bound to no one. Folder
 * rules and members' private sources can narrow further; the local CLI and the
 * admin panel read every source either way, so they are never listed.
 */
import { KEY_SHOWN_SQL } from "./key-name.ts";
import { createHash } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import { readBrainAccess } from "./caller-access.ts";
import { tenantFailClosedEnabled } from "./auth-info.ts";
import { credentialReadSetsAround, type CredentialReads } from "./unread-sources.ts";
import { alwaysOwnerOnly, lockSourceRow, ownChatsHold, setSourceOwnerOnly } from "./owner-only.ts";
import { setSourceFederated } from "./sources.ts";
import { GROUP_ONLY_SOURCE_KINDS, UNSHARED_SOURCE_KINDS } from "./groups.ts";
import type { RuleActor } from "./folder-rules.ts";

export type SourceFlag = "owner_only" | "federated";

export interface ReaderRef {
  kind: CredentialReads["kind"] | "bearer";
  id: string;
  name: string;
}

export interface ReaderChange {
  source_id: string;
  flag: SourceFlag;
  on: boolean;
  /** The source is already in that state: nothing would change. */
  unchanged: boolean;
  /** False when the schema is one the readership cannot be read from: the lists are then empty, not "nobody". */
  known: boolean;
  gain: ReaderRef[];
  lose: ReaderRef[];
  /**
   * A hash of what the preview rests on (both flags) and shows (who gains and loses): a save is refused unless it
   * names this and the same preview, taken again in the save's transaction, comes out the same.
   */
  fingerprint: string;
}

interface Flags {
  federated: boolean;
  owner_only: boolean;
}

/** What decides whether an unscoped grant reaches the source: its kind and its holders. */
interface SourceShape extends Flags {
  kind: string;
  /** Members holding it as their own connector source. */
  holders: string[];
}

const FALLBACK_SOURCE = "default";
const PUBLIC_BEARER: ReaderRef = { kind: "bearer", id: "public", name: "public bearer" };

const list = (v: unknown): string[] => (Array.isArray(v) ? (v as unknown[]).map(String) : []);

async function readShape(engine: Pick<Engine, "query">, sourceId: string): Promise<SourceShape | null> {
  const r = await engine.query<{ federated: boolean; owner_only: boolean; kind: string; holders: unknown }>(
    // scope: operator-only one source's read flags, kind and holders, never what it holds
    `SELECT s.federated, s.owner_only, s.kind,
            ARRAY(SELECT ms.member_id FROM member_sources ms WHERE ms.source_id = s.id ORDER BY 1) AS holders
       FROM sources s WHERE s.id = $1`,
    [sourceId],
  );
  const row = r.rows[0];
  return row
    ? { federated: row.federated === true, owner_only: row.owner_only === true, kind: row.kind, holders: list(row.holders) }
    : null;
}

/** Each live credential's display name and the member it acts as (an enrollment acts as its own, else its client's). */
async function credentialMembers(engine: Pick<Engine, "query">): Promise<Map<string, { name: string; member: string | null }>> {
  const r = await engine.query<{ kind: string; id: string; name: string; member: string | null }>(
    // scope: operator-only names and member bindings of live credentials, never their secrets
    `SELECT 'token' AS kind, id::text AS id, ${KEY_SHOWN_SQL} AS name, member_id AS member FROM access_tokens WHERE revoked_at IS NULL
     UNION ALL
     SELECT 'client', client_id, COALESCE(client_name, client_id), member_id FROM oauth_clients WHERE deleted_at IS NULL
     UNION ALL
     SELECT 'enrollment', e.id, COALESCE(c.client_name, e.id), COALESCE(e.member_id, c.member_id)
       FROM oauth_enrollments e LEFT JOIN oauth_clients c ON c.client_id = e.client_id WHERE e.revoked_at IS NULL`,
  );
  return new Map(r.rows.map((row) => [`${row.kind}:${row.id}`, { name: row.name, member: row.member }]));
}

/** Whether one reader reaches the source with these flags. `reads` undefined is a grant that names no source. */
function readsSource(reads: string[] | undefined, sourceId: string, shape: SourceShape, flags: Flags, member: string | null, owner: boolean): boolean {
  if (flags.owner_only && !owner) return false;
  if (reads !== undefined) return reads.includes(sourceId);
  if (!flags.federated && sourceId !== FALLBACK_SOURCE) return false;
  if (owner || (member !== null && shape.holders.includes(member))) return true;
  if (UNSHARED_SOURCE_KINDS.includes(shape.kind)) return false;
  return !GROUP_ONLY_SOURCE_KINDS.includes(shape.kind);
}

/** Who would start or stop reading `sourceId` if `flag` were set to `on`; null when there is no such source. */
export async function sourceFlagReaders(
  engine: Pick<Engine, "query">,
  sourceId: string,
  flag: SourceFlag,
  on: boolean,
  opts: { publicBearer?: boolean } = {},
): Promise<ReaderChange | null> {
  const shape = await readShape(engine, sourceId);
  if (shape === null) return null;
  const base = { source_id: sourceId, flag, on, unchanged: shape[flag] === on };
  const sets = await credentialReadSetsAround(engine, sourceId, { [flag]: on });
  if (sets === null) return withFingerprint(shape, { ...base, known: false, gain: [], lose: [] });
  const next: Flags = { federated: shape.federated, owner_only: shape.owner_only, [flag]: on };
  const ownerMember = (await readBrainAccess(engine)).ownerMember;
  const members = await credentialMembers(engine);
  const after = new Map(sets.after.map((c) => [`${c.kind}:${c.id}`, c.reads]));
  const gain: ReaderRef[] = [];
  const lose: ReaderRef[] = [];
  const weigh = (ref: ReaderRef, readsBefore: string[] | undefined, readsAfter: string[] | undefined, member: string | null, refusedAfter: boolean) => {
    const owner = ownerMember !== null && member === ownerMember;
    const before = readsSource(readsBefore, sourceId, shape, shape, member, owner);
    const now = !refusedAfter && readsSource(readsAfter, sourceId, shape, next, member, owner);
    if (before !== now) (now ? gain : lose).push(ref);
  };
  // A brain that fails closed gives an authenticated credential whose grant names no source nothing to read (auth-info.ts).
  const floor = (reads: string[] | undefined) => (reads === undefined && tenantFailClosedEnabled() ? [] : reads);
  for (const c of sets.before) {
    const key = `${c.kind}:${c.id}`;
    const meta = members.get(key);
    weigh({ kind: c.kind, id: c.id, name: meta?.name ?? c.id }, floor(c.reads), floor(after.get(key)), meta?.member ?? null, !after.has(key));
  }
  if (opts.publicBearer === true) weigh(PUBLIC_BEARER, undefined, undefined, null, false);
  const byName = (a: ReaderRef, b: ReaderRef) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  return withFingerprint(shape, { ...base, known: true, gain: gain.sort(byName), lose: lose.sort(byName) });
}

function withFingerprint(shape: SourceShape, change: Omit<ReaderChange, "fingerprint">): ReaderChange {
  const refs = (xs: ReaderRef[]) => xs.map((x) => `${x.kind}:${x.id}`).sort();
  const shown = {
    flag: change.flag, on: change.on, federated: shape.federated, owner_only: shape.owner_only,
    known: change.known, gain: refs(change.gain), lose: refs(change.lose),
  };
  return { ...change, fingerprint: createHash("sha256").update(JSON.stringify(shown)).digest("hex").slice(0, 32) };
}

export type SetSourceFlagResult =
  | { ok: true; source_id: string; owner_only?: boolean; federated?: boolean }
  | { ok: false; code: "not_found" }
  | { ok: false; code: "owner_slack" | "always_owner_only"; message: string }
  | { ok: false; code: "preview_changed"; message: string };

/**
 * Set one flag through the CLI's core function and record it in
 * access_rule_audit (action `flag`, the setting in its detail), in one
 * transaction under the source row lock: the change and its audit row land
 * together, and the recorded `from` is the value the change replaced. Turning
 * owner-only off while the owner's own Slack or Teams still reads into the source
 * is refused, as it is for an address book, and the refusal is audited too. `preview` is the one the caller
 * confirmed (sourceFlagReaders): a missing fingerprint, or one the same preview
 * no longer gives under the lock, is refused, so no change is applied blind.
 */
export async function setSourceFlag(
  engine: Engine, sourceId: string, flag: SourceFlag, on: boolean, who: RuleActor,
  preview: { fingerprint: string | undefined; publicBearer?: boolean },
): Promise<SetSourceFlagResult> {
  return engine.transaction(async (tx) => {
    await lockSourceRow(tx, sourceId);
    const before = await readShape(tx, sourceId);
    if (before === null) return { ok: false, code: "not_found" } as const;
    const now = await sourceFlagReaders(tx, sourceId, flag, on, { publicBearer: preview.publicBearer });
    if (now?.fingerprint !== preview.fingerprint) {
      return { ok: false, code: "preview_changed", message: "The list changed. Check it again." } as const;
    }
    const audit = (outcome: string, extra: Record<string, unknown> = {}) => tx.query(
      `INSERT INTO access_rule_audit (action, outcome, source_id, detail, actor, via) VALUES ('flag', $1, $2, $3::text::jsonb, $4, $5)`,
      [outcome, sourceId, JSON.stringify({ setting: flag, from: before[flag], to: on, ...extra }), who.actor, who.via],
    );
    if (flag === "owner_only" && !on) {
      const always = await alwaysOwnerOnly(tx, sourceId);
      if (always !== null) {
        await audit("refused", { reason: always });
        return { ok: false, code: "always_owner_only", message: always } as const;
      }
      const held = await ownChatsHold(tx, sourceId);
      if (held !== null) {
        await audit("refused", { reason: held });
        return { ok: false, code: "owner_slack", message: `${held}; it stays owner-only until then` } as const;
      }
    }
    // Engine transactions do not nest: the CLI's setter runs inside this one through a handle that reuses it.
    const set = flag === "owner_only"
      ? await setSourceOwnerOnly({ transaction: <T>(fn: (t: Engine) => Promise<T>) => fn(tx) }, sourceId, on)
      : await setSourceFederated(tx, sourceId, on);
    await audit(before[flag] === on ? "unchanged" : "applied");
    return { ok: true, ...set } as const;
  });
}

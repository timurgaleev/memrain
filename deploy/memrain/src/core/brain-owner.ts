/**
 * The brain owner. On a personal brain the owner's own agents must read the
 * whole brain, private facts included, while every other remote caller keeps
 * the ordinary read policy. The owner is named explicitly, never guessed:
 * config `access.owner_member` holds one member id, and a credential bound to
 * that enabled member reads as the owner (mcp/dispatch.ts). Owner reads widen
 * visibility only: the credential's source grant, its takes-holder list and
 * the operator-only tools stay as they are.
 *
 * A single-person install marks its owner token in three local CLI steps:
 *   memrain member add <id>
 *   memrain member bind <id> --token <name>
 *   memrain member owner <id>
 * Only the trusted local CLI changes the setting; no MCP operation does. The
 * admin panel may name the first owner while none is set (setOwnerIfUnset),
 * never change one.
 */
import type { Engine } from "./engine/interface.ts";
import { existingMember, MemberError, MEMBER_ID_RE, boundCredentials, writeMemberAudit, type CredentialRef, type MemberActor } from "./members.ts";
import { settlePlacedSources } from "./collection-holders.ts";

export const OWNER_MEMBER_KEY = "access.owner_member";

export interface OwnerView {
  owner: string | null;
  /** The configured value when it names no enabled member: no caller reads as the owner. */
  inactive?: { value: string; reason: string };
  bound_credentials: CredentialRef[];
}

async function readConfig(engine: Pick<Engine, "query">, key: string): Promise<string | null> {
  const r = await engine.query<{ value: string }>(`SELECT value FROM config WHERE key = $1`, [key]);
  return r.rows[0]?.value ?? null;
}

/** The configured owner member id, or null when unset or ill-formed (fail closed). */
export async function ownerMemberId(engine: Pick<Engine, "query">): Promise<string | null> {
  try {
    const raw = (await readConfig(engine, OWNER_MEMBER_KEY))?.trim();
    return raw && MEMBER_ID_RE.test(raw) ? raw : null;
  } catch {
    return null;
  }
}

/** The configured owner, whether it is live, and the credentials that read as it. */
export async function ownerView(engine: Engine): Promise<OwnerView> {
  const raw = (await readConfig(engine, OWNER_MEMBER_KEY))?.trim() ?? "";
  if (!raw) return { owner: null, bound_credentials: [] };
  try {
    const member = await existingMember(engine, raw);
    if (member.status !== "enabled") throw new MemberError("member_not_enabled", `member "${member.id}" is ${member.status}`);
    return { owner: member.id, bound_credentials: await boundCredentials(engine, member.id) };
  } catch (e) {
    return { owner: null, inactive: { value: raw, reason: e instanceof Error ? e.message : String(e) }, bound_credentials: [] };
  }
}

const OPERATOR = { actor: "operator", via: "cli" } as const;

/**
 * Names the owner; refuses an ill-formed, unknown or non-enabled member before writing anything.
 * The holders the change moves are settled in the same transaction (collection-holders.ts).
 */
export async function setOwner(engine: Engine, raw: unknown): Promise<OwnerView> {
  const member = await existingMember(engine, raw);
  if (member.status !== "enabled") {
    throw new MemberError("member_not_enabled", `member "${member.id}" is ${member.status}; only an enabled member can be the owner`);
  }
  await engine.transaction(async (tx) => {
    await tx.query(
      `INSERT INTO config (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [OWNER_MEMBER_KEY, member.id],
    );
    await settlePlacedSources(tx, OPERATOR);
  });
  return ownerView(engine);
}

/**
 * Names the owner only while no owner is configured, in one statement, so a
 * stolen admin session can never move the owner's reads to someone else; a
 * set owner, live or not, is changed with the CLI (memrain member owner).
 */
export async function setOwnerIfUnset(engine: Engine, raw: unknown, who: MemberActor): Promise<OwnerView> {
  const member = await existingMember(engine, raw);
  if (member.status !== "enabled") {
    throw new MemberError("member_not_enabled", `member "${member.id}" is ${member.status}; only an enabled member can be the owner`);
  }
  await engine.transaction(async (tx) => {
    const r = await tx.query(
      `INSERT INTO config (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now() WHERE btrim(config.value) = ''
       RETURNING key`,
      [OWNER_MEMBER_KEY, member.id],
    );
    if (r.rows.length === 0) {
      throw new MemberError("owner_set", "an owner is already named; it is changed only on the brain host: memrain member owner <id>");
    }
    await writeMemberAudit(tx, who, { memberId: member.id, action: "owner", detail: { set: true } });
    await settlePlacedSources(tx, who);
  });
  return ownerView(engine);
}

/** Names no owner: every caller reads under the ordinary policy again. */
export async function clearOwner(engine: Engine): Promise<OwnerView> {
  await engine.transaction(async (tx) => {
    await tx.query(`DELETE FROM config WHERE key = $1`, [OWNER_MEMBER_KEY]);
    await settlePlacedSources(tx, OPERATOR);
  });
  return { owner: null, bound_credentials: [] };
}

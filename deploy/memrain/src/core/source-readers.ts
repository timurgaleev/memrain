/**
 * Whether anybody except the brain owner can read a source now. Scheduled
 * synthesis (synthesis/think-persist.ts) and a saved chat answer
 * (chat/save.ts) put text drawn from the owner's private facts into a shared
 * source only while the answer is no.
 *
 * Counted as the read path counts them (mcp/dispatch.ts): every enabled
 * member's chat, every live token, OAuth client and enrollment not bound to
 * the owner. What cannot be established counts as a reader.
 *
 * On a one-person brain a token or client bound to no member is that person's
 * own tool, so it is the owner here. The static public bearer is not: it
 * counts as another reader where it may read page bodies
 * (MEMRAIN_PUBLIC_READ_BODIES), and nowhere else.
 */
import type { Engine } from "./engine/interface.ts";
import type { AuthInfo } from "./auth-info.ts";
import { readBrainAccess } from "./caller-access.ts";
import { chatOwnerAccess } from "./chat/chat-access.ts";
import { isolationFor, narrowMemberScope, readMemberSources } from "./member-isolation.ts";
import { publicReadBodiesAllowed } from "./public_redaction.ts";
import { narrowGroupOnlyScope } from "./read-shared.ts";
import { callerIsScoped } from "./requester-scope.ts";
import { credentialReadSets, type CredentialReads } from "./unread-sources.ts";
import { publicAuthMode } from "../http/public_guard.ts";

export async function readByOthers(engine: Engine, sourceId: string): Promise<boolean> {
  try {
    return await othersRead(engine, sourceId);
  } catch (e) {
    console.error(`[access] who reads "${sourceId}" could not be established, so it counts as shared:`, e instanceof Error ? e.message : e);
    return true;
  }
}

async function othersRead(engine: Engine, sourceId: string): Promise<boolean> {
  const brain = await readBrainAccess(engine);
  if (brain.ownerOnlySources.includes(sourceId)) return false;
  // While the brain serves several people the public bearer is refused (requester-scope.ts). Otherwise only
  // `oauth` proves there is none: this process may not see the server's own setting.
  if (!brain.serves.several && publicReadBodiesAllowed() && publicAuthMode() !== "oauth") return true;
  const held = await readMemberSources(engine, brain.serves.several);
  if (!held.team) return false;

  const members = await engine.query<{ id: string }>(`SELECT id FROM members WHERE status = 'enabled' ORDER BY id`);
  for (const { id } of members.rows) {
    const access = await chatOwnerAccess(engine, `member:${id}`);
    if (access.remote && access.live && access.readSources?.includes(sourceId) !== false) return true;
  }

  const credentials = await credentialReadSets(engine);
  if (credentials === null) return true;
  for (const c of credentials) {
    if (c.member !== null && c.member === brain.ownerMember) continue;
    if (brain.serves.several && !callerIsScoped(asCaller(c))) continue;
    // A grant that names no source may still name any in a call, so all of them count, less what it never opens.
    const granted = c.reads ?? (await narrowGroupOnlyScope(engine, undefined, c.member)).scope;
    const isolation = isolationFor(held, { member: c.member, owner: false }, granted, brain.allSources);
    if (narrowMemberScope(granted, isolation, brain.allSources)?.includes(sourceId) !== false) return true;
  }
  return false;
}

/** The credential as the requester gate sees it. */
function asCaller(c: CredentialReads): AuthInfo {
  return {
    token: "", clientId: c.id, scopes: [], isPublic: false,
    ...(c.reads !== undefined ? { allowedSources: c.reads } : {}),
    ...(c.member !== null ? { memberId: c.member } : {}),
    ...(c.kind === "client" ? { principal: { kind: "oauth_token", id: c.id, client_id: c.id } } : {}),
  };
}

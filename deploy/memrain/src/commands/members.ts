/**
 * `memrain member …` — the people of the brain (core/members.ts). Lite holds
 * one member, the owner; an add or an enable that would make a second one is
 * refused.
 *
 *   member list [--all]
 *   member show <id>
 *   member add <id> [--name N] [--email E]
 *   member disable|enable|remove <id>
 *   member bind <id> --token NAME | --client CLIENT_ID | --enrollment ID
 *   member unbind --token NAME | --client CLIENT_ID | --enrollment ID
 *   member owner [<id> | --clear]     show, name or clear the brain owner
 *
 * Local CLI only; every change is audited with the operator as actor
 * (MEMRAIN_OPERATOR, else $USER). Output is one JSON object.
 */
import { loadConfig } from "../core/config.ts";
import { Storage } from "../core/storage.ts";
import {
  addMember,
  bindCredential,
  boundCredentials,
  disableMember,
  enableMember,
  existingMember,
  listMemberAudit,
  listMembers,
  MemberError,
  removeMember,
  type CredentialRef,
  type MemberActor,
} from "../core/members.ts";
import { clearOwner, ownerView, setOwner } from "../core/brain-owner.ts";
import { cliActor } from "./auth.ts";
import { withStorage } from "./with-storage.ts";
import { OperationError } from "../core/operation-error.ts";

export const MEMBER_SUBCOMMANDS = ["list", "show", "add", "disable", "enable", "remove", "bind", "unbind", "owner"] as const;

export interface MemberCmdOptions {
  sub: string;
  args: string[];
  all?: boolean;
  name?: string;
  email?: string;
  token?: string;
  client?: string;
  enrollment?: string;
  /** `owner --clear`: name no owner. */
  clear?: boolean;
  configPath?: string;
}

const MEMBER_USAGE = "Usage: memrain member <list|show|add|disable|enable|remove|bind|unbind|owner> … (see memrain help)";

class UsageError extends Error {}

function need(value: string | undefined, usage: string): string {
  if (!value) throw new UsageError(usage);
  return value;
}

function credentialFrom(opts: MemberCmdOptions): CredentialRef {
  const given = (
    [["token", opts.token], ["client", opts.client], ["enrollment", opts.enrollment]] as const
  ).filter(([, v]) => v !== undefined && v !== "");
  if (given.length !== 1) throw new UsageError("name exactly one credential: --token NAME, --client CLIENT_ID or --enrollment ID");
  const [kind, id] = given[0]!;
  return { kind, id: id! };
}

async function memberCommand(storage: Storage, opts: MemberCmdOptions, who: MemberActor): Promise<unknown> {
  const engine = storage.engine();
  const [id] = opts.args;
  switch (opts.sub) {
    case "list":
      return { members: await listMembers(engine, { includeRemoved: opts.all === true }) };
    case "show": {
      const member = await existingMember(engine, need(id, "Usage: memrain member show <id>"));
      return {
        member,
        credentials: await boundCredentials(engine, member.id),
        audit: await listMemberAudit(engine, { memberId: member.id, limit: 20 }),
      };
    }
    case "add":
      return {
        member: await addMember(engine, need(id, "Usage: memrain member add <id> [--name N] [--email E]"), {
          ...(opts.name !== undefined ? { displayName: opts.name } : {}),
          ...(opts.email !== undefined ? { email: opts.email } : {}),
        }, who),
      };
    case "disable":
      return {
        member: await disableMember(engine, need(id, "Usage: memrain member disable <id>"), who),
        note: "Every key bound to this member is refused from its next request on.",
      };
    case "enable":
      return { member: await enableMember(engine, need(id, "Usage: memrain member enable <id>"), who) };
    case "remove":
      return {
        ...(await removeMember(engine, need(id, "Usage: memrain member remove <id>"), who)),
        note: "Removal is permanent: the id is never reused and its keys stay refused. Revoke them to tidy up.",
      };
    case "bind":
      return { binding: await bindCredential(engine, need(id, "Usage: memrain member bind <id> --token NAME|--client ID|--enrollment ID"), credentialFrom(opts), who) };
    case "unbind":
      return { binding: await bindCredential(engine, null, credentialFrom(opts), who) };
    case "owner": {
      if (opts.clear === true && id !== undefined) throw new UsageError("Usage: memrain member owner [<id> | --clear]");
      if (opts.clear === true) return { owner: await clearOwner(engine) };
      if (id === undefined) return { owner: await ownerView(engine) };
      return {
        owner: await setOwner(engine, id),
        note: "Credentials bound to this member read the brain as its owner from their next request on.",
      };
    }
    default:
      throw new UsageError(MEMBER_USAGE);
  }
}

export async function runMember(opts: MemberCmdOptions): Promise<number> {
  const storage = new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => {
    const who: MemberActor = { actor: cliActor(), via: "cli" };
    try {
      const out = await memberCommand(storage, opts, who);
      console.log(JSON.stringify(out, null, 2));
      return 0;
    } catch (e) {
      if (e instanceof MemberError || e instanceof UsageError || e instanceof OperationError) {
        console.error(`memrain member: ${e.message}`);
        return 1;
      }
      throw e;
    }
  });
}

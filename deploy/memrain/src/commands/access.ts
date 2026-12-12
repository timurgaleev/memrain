/**
 * `memrain access …` — the per-folder read rules a Pro database may hold
 * (core/folder-rules.ts). Lite writes no rules; these commands read them and
 * remove them.
 *
 *   access rule list [<source>]
 *   access rule rm <source> <id|prefix>
 *   access preview                       the held changes (a removed rule) and their plan hash
 *   access apply --yes --expect <hash>   apply exactly the previewed plan
 *   access who-can-read <slug> [--source SRC]
 *
 * Removing a rule widens access, so it waits for `access apply`. Local CLI
 * only; every change is audited with the operator as actor. Output is one
 * JSON object.
 */
import { loadConfig } from "../core/config.ts";
import { Storage } from "../core/storage.ts";
import {
  applyPlan,
  FolderRuleError,
  listRules,
  previewPlan,
  removeRule,
  whoCanRead,
  type RuleActor,
} from "../core/folder-rules.ts";
import { cliActor } from "./auth.ts";
import { withStorage } from "./with-storage.ts";

export const ACCESS_SUBCOMMANDS = ["rule", "preview", "apply", "who-can-read"] as const;

export interface AccessCmdOptions {
  sub: string;
  args: string[];
  source?: string;
  expect?: string;
  yes?: boolean;
  configPath?: string;
}

const USAGE = "Usage: memrain access <rule|preview|apply|who-can-read> … (see memrain help)";
const RULE_USAGE = "Usage: memrain access rule <list [<source>] | rm <source> <id|prefix>>";

class UsageError extends Error {}

function need(value: string | undefined, usage: string): string {
  if (!value) throw new UsageError(usage);
  return value;
}

async function ruleCommand(storage: Storage, opts: AccessCmdOptions, who: RuleActor): Promise<unknown> {
  const engine = storage.engine();
  const [verb, source, ref] = opts.args;
  switch (verb) {
    case "list":
      return listRules(engine, source);
    case "rm":
      return removeRule(engine, need(source, RULE_USAGE), need(ref, RULE_USAGE), who);
    default:
      throw new UsageError(RULE_USAGE);
  }
}

async function accessCommand(storage: Storage, opts: AccessCmdOptions, who: RuleActor): Promise<unknown> {
  const engine = storage.engine();
  const [arg] = opts.args;
  switch (opts.sub) {
    case "rule":
      return ruleCommand(storage, opts, who);
    case "preview": {
      const plan = await previewPlan(engine);
      return {
        ...plan,
        note: plan.changes.length === 0
          ? "Nothing is held: every change so far narrowed access and is already applied."
          : "Nothing was changed. Apply exactly this plan with: memrain access apply --yes --expect <plan_hash>",
      };
    }
    case "apply": {
      if (opts.yes !== true) throw new UsageError("Usage: memrain access apply --yes --expect <plan_hash> (from memrain access preview)");
      return applyPlan(engine, need(opts.expect, "Usage: memrain access apply --yes --expect <plan_hash> (from memrain access preview)"), who);
    }
    case "who-can-read":
      return whoCanRead(engine, need(arg, "Usage: memrain access who-can-read <slug> [--source SRC]"), opts.source);
    default:
      throw new UsageError(USAGE);
  }
}

export async function runAccess(opts: AccessCmdOptions): Promise<number> {
  const storage = new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => {
    const who: RuleActor = { actor: cliActor(), via: "cli" };
    try {
      console.log(JSON.stringify(await accessCommand(storage, opts, who), null, 2));
      return 0;
    } catch (e) {
      if (e instanceof FolderRuleError || e instanceof UsageError) {
        console.error(`memrain access: ${e.message}`);
        return 1;
      }
      throw e;
    }
  });
}

/**
 * `memrain collections …` — the collections a credential reads through
 * (core/collections.ts).
 *
 *   collections list
 *   collections show <id>
 *   collections create <id> --name N --open|--restricted
 *   collections place <source> <collection|none>               [--dry-run | --expected-revision R]
 *   collections grant <collection> --token NAME | --client ID | --enrollment ID   [--dry-run | --expected-revision R]
 *   collections revoke <collection> --group G | --token NAME | --client ID | --enrollment ID  [--dry-run | --expected-revision R]
 *   collections visibility <collection> open|restricted          [--dry-run | --expected-revision R]
 *   collections mode all-open|selected --token NAME | --client ID | --enrollment ID          [--dry-run | --expected-revision R]
 *
 * Lite grants no group: a grant a Pro database holds to a group is still read,
 * and `revoke --group` removes it (that only narrows).
 *
 * `plan`, `switch` and `rollback` were removed with migration 221 (the
 * per-credential lists are gone): they exit 1 with `legacy_removed`.
 *
 * A change is previewed first (--dry-run: who gains and loses which sources,
 * and the revision), then applied with --expected-revision set to that
 * revision. Local CLI only: the operator needs no step-up; every apply is
 * audited with the operator as actor (MEMRAIN_OPERATOR, else $USER).
 */
import { loadConfig } from "../core/config.ts";
import { Storage } from "../core/storage.ts";
import {
  CollectionError,
  createCollection,
  getCollection,
  grantCollection,
  listCollections,
  placeSource,
  readAccessState,
  revokeCollection,
  setCollectionVisibility,
  setCredentialMode,
  type Grantee,
  type ScopedCredential,
  type WideningOpts,
} from "../core/collections.ts";
import type { Engine } from "../core/engine/interface.ts";
import { cliActor } from "./auth.ts";
import { withStorage } from "./with-storage.ts";

export const COLLECTIONS_SUBCOMMANDS = ["list", "show", "create", "place", "grant", "revoke", "visibility", "mode", "plan", "switch", "rollback"] as const;

export interface CollectionsCmdOptions {
  sub: string;
  args: string[];
  name?: string;
  open?: boolean;
  restricted?: boolean;
  /** `revoke --group`: a group grant a Pro database holds. */
  group?: string;
  token?: string;
  client?: string;
  enrollment?: string;
  dryRun?: boolean;
  expectedRevision?: string;
  /** Repeated `--name c-1=Personal` values (switch). */
  names?: string[];
  apply?: boolean;
  json?: boolean;
  oracleHash?: string;
  acceptDropped?: boolean;
  acceptUnbound?: boolean;
  acceptNoOpen?: boolean;
  configPath?: string;
}

const USAGE = "Usage: memrain collections <list|show|create|place|grant|revoke|visibility|mode|plan|switch|rollback> … (see memrain help)";

class UsageError extends Error {}

function need(value: string | undefined, usage: string): string {
  if (!value) throw new UsageError(usage);
  return value;
}

function grantee(opts: CollectionsCmdOptions, allowGroup: boolean): Grantee {
  if (!allowGroup && opts.group !== undefined) throw new UsageError("--group is only for revoke: Lite grants no group");
  const given = (
    [["group", opts.group], ["token", opts.token], ["client", opts.client], ["enrollment", opts.enrollment]] as const
  ).filter(([, v]) => v !== undefined && v !== "");
  if (given.length !== 1) {
    throw new UsageError(`name exactly one ${allowGroup ? "--group G, " : ""}--token NAME, --client CLIENT_ID or --enrollment ID`);
  }
  const [kind, id] = given[0]!;
  return { kind, id: id! };
}

function widening(opts: CollectionsCmdOptions): WideningOpts {
  const who = { actor: cliActor(), via: "cli" } as const;
  if (opts.dryRun) {
    if (opts.expectedRevision !== undefined) throw new UsageError("--dry-run previews; --expected-revision applies; give one");
    return { dryRun: true, who };
  }
  if (opts.expectedRevision === undefined) return { dryRun: false, who };
  if (!/^\d{1,18}$/.test(opts.expectedRevision)) throw new UsageError("--expected-revision is the number a --dry-run printed");
  return { dryRun: false, who, expectedRevision: Number(opts.expectedRevision) };
}

async function command(engine: Engine, opts: CollectionsCmdOptions): Promise<unknown> {
  const [first, second] = opts.args;
  switch (opts.sub) {
    case "list":
      return { access: await readAccessState(engine), collections: await listCollections(engine) };
    case "show": {
      const id = need(first, "Usage: memrain collections show <id>");
      const c = await getCollection(engine, id);
      if (!c) throw new CollectionError("not_found", `no collection "${id}"`);
      return { collection: c };
    }
    case "create": {
      const usage = "Usage: memrain collections create <id> --name N --open|--restricted";
      if (opts.open === opts.restricted) throw new UsageError(usage);
      return {
        collection: await createCollection(engine, {
          id: need(first, usage),
          displayName: need(opts.name, usage),
          visibility: opts.open ? "open" : "restricted",
        }, { actor: cliActor(), via: "cli" }),
      };
    }
    case "place": {
      const usage = "Usage: memrain collections place <source> <collection|none> [--dry-run | --expected-revision R]";
      const target = need(second, usage);
      return { preview: opts.dryRun === true, diff: await placeSource(engine, need(first, usage), target === "none" ? null : target, widening(opts)) };
    }
    case "grant":
    case "revoke": {
      const id = need(first, `Usage: memrain collections ${opts.sub} <collection> ${opts.sub === "revoke" ? "--group G | " : ""}--token NAME | --client ID | --enrollment ID`);
      const g = grantee(opts, opts.sub === "revoke");
      const diff = opts.sub === "grant" ? await grantCollection(engine, id, g, widening(opts)) : await revokeCollection(engine, id, g, widening(opts));
      return { preview: opts.dryRun === true, diff };
    }
    case "visibility": {
      const usage = "Usage: memrain collections visibility <collection> open|restricted [--dry-run | --expected-revision R]";
      const v = need(second, usage);
      if (v !== "open" && v !== "restricted") throw new UsageError(usage);
      return { preview: opts.dryRun === true, diff: await setCollectionVisibility(engine, need(first, usage), v, widening(opts)) };
    }
    case "mode": {
      const usage = "Usage: memrain collections mode all-open|selected --token NAME | --client ID | --enrollment ID";
      const m = need(first, usage);
      if (m !== "all-open" && m !== "selected") throw new UsageError(usage);
      const cred = grantee(opts, false) as ScopedCredential;
      return { preview: opts.dryRun === true, diff: await setCredentialMode(engine, cred, m === "all-open" ? "all_open" : "selected", widening(opts)) };
    }
    default:
      throw new UsageError(USAGE);
  }
}

/** Printed for the subcommands migration 221 removed. */
export const LEGACY_REMOVED_MESSAGE =
  "legacy_removed: plan, switch and rollback were removed in 0.55.0: migration 221 dropped the per-credential source lists, " +
  "so there is nothing to switch from or back to. To undo 0.55.0 inside its upgrade window, see UPGRADING.md (From 0.54 to 0.55)";

export async function runCollections(opts: CollectionsCmdOptions): Promise<number> {
  // Refused before the database is opened: nothing is read or written.
  if (opts.sub === "plan" || opts.sub === "switch" || opts.sub === "rollback") {
    console.error(`memrain collections: ${LEGACY_REMOVED_MESSAGE}`);
    return 1;
  }
  const storage = new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => {
    try {
      console.log(JSON.stringify(await command(storage.engine(), opts), null, 2));
      return 0;
    } catch (e) {
      if (e instanceof CollectionError) {
        console.error(`memrain collections: ${e.code}: ${e.message}`);
        return 1;
      }
      if (e instanceof UsageError) {
        console.error(`memrain collections: ${e.message}`);
        return 1;
      }
      throw e;
    }
  });
}

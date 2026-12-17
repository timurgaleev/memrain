/**
 * `memrain connectors revocations [--json]`
 * `memrain connectors revocations run [--json]`
 * `memrain connectors revocations clear <id> [--json]`
 *
 * What reconnects through another OAuth app left to end at providers
 * (core/connectors/revocations.ts): the open to-dos (an old app's grant
 * another account may still use) and the revokes that failed for 24 hours,
 * each with the step to take, plus how many revokes are still pending. `run` revokes what is due now instead of waiting for the
 * job. `clear` marks a to-do or failure done, which closes its notification.
 * Never prints a token or an address.
 */
import { Storage } from "../core/storage.ts";
import { loadConfig } from "../core/config.ts";
import { builtinProviders } from "../core/connectors/providers.ts";
import { clearRevocation, openRevocations, revocationCounts, runRevocations } from "../core/connectors/revocations.ts";
import { loadKek } from "../core/connectors/vault.ts";
import type { FetchFn } from "../core/connectors/client.ts";
import { withStorage } from "./with-storage.ts";

export interface RevocationsCmdOptions {
  action?: string;
  target?: string;
  json?: boolean;
  configPath?: string;
  storage?: Storage;
  env?: NodeJS.ProcessEnv;
  fetch?: FetchFn;
}

export async function runRevocationsCmd(opts: RevocationsCmdOptions): Promise<number> {
  if (opts.action !== undefined && opts.action !== "run" && opts.action !== "clear") {
    console.error("memrain connectors revocations: [run | clear <id>]");
    return 2;
  }
  if (opts.action === "clear" && (opts.target === undefined || !/^[0-9]{1,18}$/.test(opts.target))) {
    console.error("memrain connectors revocations clear: give the id the list shows");
    return 2;
  }
  const storage = opts.storage ?? new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => {
    const engine = storage.engine();
    const env = opts.env ?? process.env;
    if (opts.action === "clear") {
      const ok = await clearRevocation(engine, opts.target!);
      if (opts.json) console.log(JSON.stringify({ ok, id: opts.target }));
      else console.log(ok ? `cleared ${opts.target}` : `no open to-do ${opts.target}`);
      return ok ? 0 : 1;
    }
    if (opts.action === "run") {
      const kek = loadKek(env).kek;
      const run = await runRevocations({ engine, keys: kek === null ? [] : [kek], providers: builtinProviders(), env, ...(opts.fetch ? { fetch: opts.fetch } : {}) });
      // No key opens nothing, and a revoke that failed or waits for a retry left a grant live: a failure for a script.
      const ok = kek !== null && run.failed === 0 && run.retrying === 0;
      if (opts.json) console.log(JSON.stringify({ ok, key_loaded: kek !== null, ...run }));
      else {
        console.log(`${run.revoked} revoked, ${run.ended} already ended, ${run.retrying} retrying, ${run.failed} failed`);
        if (kek === null) console.error("no connector key is loaded (MEMRAIN_CONNECTOR_KEK): no queued token can be opened");
      }
      return ok ? 0 : 1;
    }
    const open = await openRevocations(engine);
    const counts = await revocationCounts(engine);
    if (opts.json) {
      console.log(JSON.stringify({ ok: true, open, ...counts }));
      return 0;
    }
    if (open.length === 0) console.log("nothing left to end at a provider");
    for (const r of open) console.log(`${r.id}\t${r.provider}\t${r.oauth_client_id ?? "-"}\t${r.state}\t${r.step}`);
    if (counts.overdue > 0) console.log(`${counts.overdue} revoke(s) pending past their time: is the job worker running? (memrain connectors revocations run)`);
    if (counts.stuck > 0) console.log(`${counts.stuck} revoke(s) still pending a day after they were queued (memrain connectors revocations run shows why)`);
    return 0;
  }, { owned: opts.storage === undefined });
}

/**
 * `memrain config <show|get|set|unset>` — DB-plane runtime config (migration
 * 088). Mutates MEMRAIN_* knobs without a redeploy: rows overlay onto
 * process.env at every Storage.init for vars the container did not set (env
 * always wins). The write substrate behind `memrain search tune --apply`.
 *
 *   show                       list all stored keys (values redacted)
 *   get <key>                  print the effective value (exit 1 when missing);
 *                              stderr names the env var or row it came from
 *   set <key> <value> [--force]
 *                              upsert a known typed key; --force permits custom keys;
 *                              a MEMEX_ key is stored as MEMRAIN_
 *   unset <key>                delete one knob (MEMRAIN_X and MEMEX_X alike)
 *   unset --pattern <prefix>   delete every key with this prefix; a
 *                              MEMRAIN_/MEMEX_ prefix covers both spellings
 *   effective [--json]         every setting with its value and origin, as
 *                              the admin Settings page shows it (secrets as
 *                              set/unset only)
 *   import-env [--dry-run|--apply] [--overwrite] [--unpin K,K]
 *                              copy the environment's non-empty behaviour
 *                              values into the DB (audited via=import-env);
 *                              a dry run (the default) writes nothing. Exit 1
 *                              on a stored row with another value (unless
 *                              --overwrite) or an invalid value. --unpin adds
 *                              the cutover preview: which of those keys would
 *                              change value once the environment stops setting
 *                              them; exit 1 when any would
 *
 * set and unset go through core/settings-write.ts like the admin does: each
 * change is audited (via=cli, the operator from MEMRAIN_OPERATOR or $USER).
 * Exit codes: 2 an invalid value, 3 a key the environment sets or reserves.
 */
import { validateConfigValue, CONFIG_KEY_TYPES } from "../core/runtime-config-schema.ts";
import { Storage } from "../core/storage.ts";
import { withStorage } from "./with-storage.ts";
import { loadConfig } from "../core/config.ts";
import { legacyEnv } from "../core/env-compat.ts";
import {
  canonicalKey,
  getRuntimeConfig,
  isOverlayProjected,
  legacyKey,
  listRuntimeConfig,
  listRuntimeConfigForPattern,
  isRuntimeConfigKey,
  redactConfigValue,
  resolveRuntimeConfig,
} from "../core/runtime-config.ts";
import { currentRealEnv, effectiveSettings, bootState, loadRuntimeRows } from "../core/settings-effective.ts";
import { writeSettings, type SettingChange, type WriteResult } from "../core/settings-write.ts";
import { importEnv, projectCutover } from "../core/settings-import.ts";
import { settingDef } from "../core/settings-registry.ts";
import { cliActor } from "./auth.ts";

export type ConfigSub = "show" | "get" | "set" | "unset" | "effective" | "import-env";

export interface ConfigCmdOptions {
  sub: ConfigSub;
  key?: string;
  value?: string;
  /** `unset --pattern <prefix>` bulk delete. */
  pattern?: string;
  /** Allow an unknown key on `set`; known values remain type-checked. */
  force?: boolean;
  /** `effective --json`: machine-readable output. */
  json?: boolean;
  /** `import-env`: write the rows (default: dry run). */
  apply?: boolean;
  /** `import-env`: replace a stored row that holds another value. */
  overwrite?: boolean;
  /** `import-env`: keys whose environment pin is about to go; adds the cutover preview. */
  unpin?: string[];
  /** Test seam — config file path (same idiom as runCall). */
  configPath?: string;
}

export async function runConfig(opts: ConfigCmdOptions): Promise<number> {
  const validated = opts.sub === "set" && opts.key && opts.value !== undefined
    ? validateConfigValue(opts.key, opts.value, opts.force) : undefined;
  if (validated && !validated.ok) {
    console.error(`memrain config: ${validated.error}`);
    return 2;
  }
  if (opts.sub === "import-env" && opts.unpin) {
    if (opts.unpin.length === 0) {
      console.error("memrain config import-env: --unpin needs at least one key");
      return 2;
    }
    const foreign = opts.unpin.filter((k) => settingDef(k)?.class !== "behaviour");
    if (foreign.length) {
      console.error(`memrain config import-env: --unpin takes behaviour settings only; not one: ${foreign.join(", ")}`);
      return 2;
    }
  }
  const storage = new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => {
    const engine = storage.engine();
    switch (opts.sub) {
      case "show": {
        const rows = await listRuntimeConfig(engine);
        console.log(
          JSON.stringify(
            {
              ok: true,
              count: rows.length,
              entries: rows.map((r) => ({
                key: r.key,
                value: redactConfigValue(r.key, r.value),
                updated_at: r.updated_at,
              })),
              note: "container env always wins over these; serve picks changes up on restart",
            },
            null,
            2,
          ),
        );
        return 0;
      }
      case "get": {
        if (!opts.key) {
          console.error("memrain config get: <key> is required");
          return 1;
        }
        if (!isRuntimeConfigKey(opts.key)) {
          const v = await getRuntimeConfig(engine, opts.key);
          if (v === null) {
            console.error(`memrain config: key not found: ${opts.key}`);
            return 1;
          }
          console.log(v);
          return 0;
        }
        const resolved = await resolveRuntimeConfig(engine, opts.key, realEnv(opts.key));
        if (resolved === null) {
          console.error(`memrain config: key not found: ${opts.key}`);
          return 1;
        }
        console.log(resolved.value);
        console.error(`memrain config: ${canonicalKey(opts.key)} from ${resolved.source} ${resolved.key}`);
        return 0;
      }
      case "set": {
        if (!opts.key || opts.value === undefined) {
          console.error("memrain config set: <key> <value> are required");
          return 1;
        }
        const value = validated?.ok ? validated.value : opts.value;
        const r = (await write(engine, [{ key: opts.key, value }], opts.force))[0]!;
        if (!r.ok) return refused(r);
        const stored = r.stored!;
        if (stored !== opts.key) {
          console.error(`memrain config: ${opts.key} is the pre-rename spelling; stored as ${stored}`);
        }
        if (!Object.hasOwn(CONFIG_KEY_TYPES, stored)) {
          console.error(`memrain config: WARN — custom key '${stored}' stored with --force` +
            (!isRuntimeConfigKey(stored) ? "; outside the knob alphabet, so it is not overlaid" : ""));
        }
        console.error("memrain config: serve reads stored settings on restart; actual environment values still take precedence");
        console.log(`Set ${stored} = ${redactConfigValue(stored, value)}`);
        return 0;
      }
      case "unset": {
        if (opts.pattern !== undefined) {
          if (opts.pattern.length === 0) {
            console.error("memrain config unset: --pattern needs a non-empty prefix");
            return 1;
          }
          const rows = await listRuntimeConfigForPattern(engine, opts.pattern);
          const results = await write(engine, rows.map((row) => ({ key: row.key, value: null, exact: true })));
          const failed = results.find((r) => !r.ok);
          if (failed) return refused(failed);
          const keys = results.flatMap((r) => (r.ok ? r.removed : []));
          console.log(
            JSON.stringify(
              { ok: true, deleted: keys.length, keys: keys.sort() },
              null,
              2,
            ),
          );
          return 0;
        }
        if (!opts.key) {
          console.error("memrain config unset: <key> or --pattern <prefix> is required");
          return 1;
        }
        const r = (await write(engine, [{ key: opts.key, value: null }]))[0]!;
        if (!r.ok) return refused(r);
        const removed = r.removed;
        if (removed.length === 0) {
          console.error(`memrain config: key not found: ${opts.key}`);
          return 1;
        }
        console.log(`Unset ${removed.join(", ")}`);
        return 0;
      }
      case "effective": {
        const boot = bootState();
        const settings = await effectiveSettings(engine, currentRealEnv(), boot.applied);
        if (opts.json) {
          console.log(JSON.stringify({ settings }, null, 2));
          return 0;
        }
        for (const s of settings) {
          if (s.class === "dead") continue;
          const value = s.class === "secret" ? (s.set ? "(set)" : "(unset)") : s.value ?? `(default: ${s.default ?? "built-in"})`;
          console.log(`${s.key}\t${value}\t${s.origin}${s.locked ? " locked" : ""}${s.pendingRestart ? " pending-restart" : ""}`);
        }
        return 0;
      }
      case "import-env": {
        const env = currentRealEnv();
        const report = await importEnv(engine, env, { apply: opts.apply === true, overwrite: opts.overwrite, who: cliActor() });
        // After the import, so an --apply preview reads the rows it left (a dry run wrote none);
        // a refused import writes nothing, so the preview must not count on it either.
        const changes = opts.unpin
          ? projectCutover(env, await loadRuntimeRows(engine), opts.unpin, { overwrite: opts.overwrite, importRuns: report.ok })
          : null;
        console.log(JSON.stringify({
          ...report,
          ...(changes ? { cutover: { unpinned: opts.unpin!.length, changes } } : {}),
        }, null, 2));
        if (report.conflicts.length) console.error(`memrain config: a stored row holds another value for ${report.conflicts.join(", ")}; nothing was written (--overwrite replaces them)`);
        if (report.invalid.length) console.error(`memrain config: invalid value for ${report.invalid.join(", ")}; nothing was written`);
        for (const problem of Object.values(report.problems)) console.error(`  ${problem}`);
        if (changes?.length) console.error(`memrain config: dropping the pins would change ${changes.map((c) => c.key).join(", ")}`);
        return report.ok && !changes?.length ? 0 : 1;
      }
      default: {
        const _exhaustive: never = opts.sub;
        throw new Error(`memrain config: unknown subcommand '${_exhaustive}'`);
      }
    }
  });
}

async function write(engine: Parameters<typeof writeSettings>[0], changes: SettingChange[], force = false): Promise<WriteResult[]> {
  const out = await writeSettings(engine, changes, { via: "cli", who: cliActor() }, { env: currentRealEnv(), force });
  if (out.warning) console.error(`memrain config: ${out.warning}`);
  return out.results;
}

/** Report a refused write; exit 3 for a key the environment sets or reserves, 2 otherwise. */
function refused(r: Extract<WriteResult, { ok: false }>): number {
  console.error(`memrain config: ${r.message}`);
  return r.error === "locked" ? 3 : 2;
}

/**
 * The real environment for one knob: values the overlay projected at
 * Storage.init are not env, and a `MEMRAIN_X` the startup shim copied from
 * `MEMEX_X` is reported under the legacy name that actually set it.
 */
function realEnv(key: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const name of [canonicalKey(key), legacyKey(key)]) {
    if (!isOverlayProjected(name)) env[name] = process.env[name];
  }
  const canon = canonicalKey(key);
  if (legacyEnv.mapped.includes(canon) && env[legacyKey(key)] !== undefined) {
    env[canon] = undefined;
  }
  return env;
}

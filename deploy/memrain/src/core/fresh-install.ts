/**
 * The settings a brand-new brain starts with (operator decision 2026-12-17):
 * a $1.00 daily spending limit, connected accounts on, background tasks on,
 * Ask on, and the reply judge on. An existing brain is never touched.
 *
 * "New" is the one signal no upgrade can produce: the database had no
 * `migrations` table before this boot ran them (MigrationResult.fresh). The
 * values are written through the settings write path as ordinary stored
 * settings, each with a Change history row (via `boot`, actor
 * FRESH_INSTALL_ACTOR), so the admin shows where they came from and the owner
 * can change or reset any of them. A key the server environment sets is left
 * to the environment.
 *
 * The background tasks the switches need are turned on too: connector_sync
 * (without it a connected account never syncs), loops_sweep and
 * loops_reply_judge (the judge only has work once a mailbox is connected,
 * so it costs nothing before that), and notifications (alert delivery).
 */
import type { Engine } from "./engine/interface.ts";
import { legacyKey } from "./runtime-config.ts";
import { writeSettings } from "./settings-write.ts";
import { readControls, setDaemonEnabled } from "./daemons/controls.ts";

export const FRESH_INSTALL_SETTINGS: Readonly<Record<string, string>> = {
  MEMRAIN_DAILY_BUDGET_USD: "1.00",
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_DAEMONS: "1",
  MEMRAIN_CHAT: "1",
  MEMRAIN_LOOPS_REPLY_JUDGE: "1",
};

export const FRESH_INSTALL_DAEMONS: readonly string[] = ["connector_sync", "loops_sweep", "loops_reply_judge", "notifications"];

/** Who the Change history names for these rows. */
export const FRESH_INSTALL_ACTOR = "defaults for a new install";

export interface FreshInstallOutcome {
  settings: string[];
  daemons: string[];
}

/**
 * Write the new-install defaults. Call only when the migrations just reported
 * `fresh`. Never throws: a failure leaves the brain on the built-in defaults,
 * which is what every brain had before.
 */
export async function applyFreshInstallDefaults(
  engine: Engine,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<FreshInstallOutcome> {
  const none: FreshInstallOutcome = { settings: [], daemons: [] };
  try {
    // The task switches go first: alone they do nothing until MEMRAIN_DAEMONS is on, so a start
    // that stops between the two steps leaves the brain as off as it was.
    const controlled = new Set((await readControls(engine)).map((r) => r.daemon));
    const daemons = FRESH_INSTALL_DAEMONS.filter((d) => !controlled.has(d));
    for (const daemon of daemons) await setDaemonEnabled(engine, { daemon, enabled: true, by: "fresh-install" });
    const keys = Object.keys(FRESH_INSTALL_SETTINGS).filter((k) => env[k] === undefined && env[legacyKey(k)] === undefined);
    let settings: string[] = [];
    if (keys.length > 0) {
      const out = await writeSettings(
        engine,
        keys.map((key) => ({ key, value: FRESH_INSTALL_SETTINGS[key]!, expectedRevision: null })),
        { via: "boot", who: FRESH_INSTALL_ACTOR },
        { env },
      );
      if (!out.ok) {
        // A conflict is another process on the same new database writing first: leave it to that one.
        const why = out.results.filter((r) => !r.ok && r.error !== "conflict").map((r) => `${r.key}: ${r.ok ? "" : r.error}`);
        if (why.length > 0) console.error(`[memrain] new-install defaults refused: ${why.join(", ")}`);
        return { settings: [], daemons };
      }
      settings = keys;
    }
    return { settings, daemons };
  } catch (e) {
    console.error(`[memrain] new-install defaults not applied: ${e instanceof Error ? e.message : String(e)}`);
    return none;
  }
}

/** The new-install keys whose last recorded change is still the install's own write: the admin labels them. */
export async function keysAtInstallDefault(engine: Engine): Promise<Set<string>> {
  const r = await engine.query<{ key: string; via: string }>(
    `SELECT DISTINCT ON (key) key, via FROM settings_audit WHERE key = ANY($1::text[]) ORDER BY key, id DESC`,
    [Object.keys(FRESH_INSTALL_SETTINGS)],
  );
  return new Set(r.rows.filter((x) => x.via === "boot").map((x) => x.key));
}

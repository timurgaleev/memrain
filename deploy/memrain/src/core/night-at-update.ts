/**
 * The overnight steps at the update that gave each a switch of its own. Done
 * once, at the first start after it: no paid step starts because of an update.
 *
 * One rule, wherever a setting comes from. Before, every step needed
 * MEMRAIN_DREAM_SYNTHESIS=1 besides its own switch. Where that was off, the
 * main switch and the two steps it does not reach are saved as off now, and a
 * start that reads no saved settings runs none of them. Where it was on, and in
 * a new brain, nothing changes. In the same way the saved questions no step
 * answered before wait until a person wants them answered (QUIET_SQL).
 */
import type { Engine } from "./engine/interface.ts";
import { legacyKey, listRuntimeConfig } from "./runtime-config.ts";
import { dbConfigDisabled } from "./settings-effective.ts";
import { writeSettings } from "./settings-write.ts";

/** In `config` once this brain was looked at: the steps its server environment still holds on, over what is saved. */
const DONE_KEY = "overnight.kept_off_at_update";
const QUESTIONS_KEY = "overnight.questions_kept_quiet";
const CHAIN = "MEMRAIN_DREAM_SYNTHESIS";
const MAIN = "MEMRAIN_OVERNIGHT";
const QUESTIONS = "MEMRAIN_AUTO_THINK";
/** Steps the main switch leaves alone (core/cycle/index.ts). */
const OWN = ["MEMRAIN_EDGE_CONTRADICTIONS", "MEMRAIN_PEOPLE_SYNTH"];

/** Saved as off, they stay off in a safe start too (core/settings-boot.ts). */
export const NIGHT_SWITCHES: ReadonlySet<string> = new Set([MAIN, ...OWN]);

/** A row `q` of standing_questions that waits since the update: not asked until it is added or refreshed, or a person saves its switch. */
export const QUIET_SQL = `(q.asked_at IS NOT DISTINCT FROM 'infinity' AND NOT EXISTS (
  SELECT 1 FROM settings_audit a WHERE a.key = '${QUESTIONS}' AND a.via <> 'boot' AND a.at > q.updated_at))`;

const isOn = (v: string | undefined) => ["1", "true"].includes((v ?? "").trim().toLowerCase());

const remember = (engine: Engine, held: readonly string[]) => engine.query(
  `INSERT INTO config (key, value, updated_at) VALUES ($1, $2, now()) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
  [DONE_KEY, held.join(",")]);

/** Once, in one statement: the questions nobody was ever asked wait, if `quiet`. */
const settleQuestions = (engine: Engine, quiet: boolean) => engine.query(
  `WITH first AS (INSERT INTO config (key, value, updated_at) VALUES ($1, $2::boolean::text, now()) ON CONFLICT (key) DO NOTHING RETURNING key)
   UPDATE standing_questions SET asked_at = 'infinity', updated_at = clock_timestamp()
    WHERE asked_at IS NULL AND $2::boolean AND EXISTS (SELECT 1 FROM first)`, [QUESTIONS_KEY, quiet]);

/** A new brain has nothing from before the update. */
export async function nightNeedsNoUpdate(engine: Engine): Promise<void> {
  await settleQuestions(engine, false);
  await remember(engine, []);
}

/** Runs at every start of the server, before the stored settings are applied to `env`. Returns what it switched off now. */
export async function keepNightAsBeforeUpdate(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const fromEnv = (key: string) => env[key] ?? env[legacyKey(key)];
  const hold = (keys: readonly string[]) => {
    for (const key of keys) env[key] = env[legacyKey(key)] = "0";
  };
  try {
    const rows = new Map((await listRuntimeConfig(engine)).map((r) => [r.key, r.value]));
    const value = (key: string) => fromEnv(key) ?? rows.get(key) ?? rows.get(legacyKey(key));
    const ranBefore = value(CHAIN) === "1";
    // The summaries of the main topics answered the saved questions, without the old switch; the step of the questions only those in its setting.
    await settleQuestions(engine, isOn(value(QUESTIONS)) && value("MEMRAIN_DEEP_SYNTH") !== "1");
    if (dbConfigDisabled(env) && fromEnv(CHAIN) !== "1" && !isOn(fromEnv(MAIN))) {
      hold([MAIN, ...OWN]);
      return [];
    }
    const done = (await engine.query<{ value: string }>(`SELECT value FROM config WHERE key = $1`, [DONE_KEY])).rows[0];
    if (done) {
      const before = done.value.split(",").filter((k) => k !== "");
      const held = before.filter((k) => isOn(fromEnv(k)));
      hold(held);
      if (held.length < before.length) await remember(engine, held);
      return [];
    }
    const off = ranBefore ? [] : [...(value(MAIN) === undefined ? [MAIN] : []), ...OWN.filter((k) => isOn(value(k)))];
    const held = off.filter((k) => fromEnv(k) !== undefined);
    if (off.length > 0) {
      // Saved for the ones the server environment sets too: it holds once they are taken out there.
      const out = await writeSettings(engine, off.map((key) => ({ key, value: "0" })), { via: "boot", who: "kept off at the update" }, { env: {} });
      if (!out.ok) throw new Error(out.results.map((r) => (r.ok ? "" : r.message)).filter(Boolean).join("; "));
      console.log(`[memrain] overnight steps did not run before this update and stay off: ${off.join(", ")} (switch them on under Features)`);
      for (const k of held) console.log(`[memrain] ${k} is set in the server environment; take it out there to switch it on under Features`);
    }
    await remember(engine, held);
    hold(held);
    return off;
  } catch (e) {
    // Not known is off: the next start tries again.
    const all = [MAIN, ...OWN, QUESTIONS];
    hold(all);
    console.error(`[memrain] overnight steps are off in this run, their state before the update could not be read: ${e instanceof Error ? e.message : String(e)}`);
    return all;
  }
}

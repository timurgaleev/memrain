/**
 * New-install defaults (core/fresh-install.ts): a brain whose database had no
 * migrations table gets the daily limit, connectors, background tasks, Ask and
 * the reply judge switched on, each recorded in the Change history; a brain
 * that already existed keeps every value it had, set or unset.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { applyFreshInstallDefaults, FRESH_INSTALL_ACTOR, FRESH_INSTALL_DAEMONS, FRESH_INSTALL_SETTINGS } from "../src/core/fresh-install.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { PGliteEngine } from "../src/core/engine/pglite.ts";
import { runMigrations } from "../src/core/migrate.ts";
import { legacyKey } from "../src/core/runtime-config.ts";
import { assertNotStartedAsNewBrain } from "../src/commands/migrate-engine.ts";

setDefaultTimeout(60_000);

// "New" means the database had no migrations table, so these databases start
// empty, not as a copy of the sharded runner's pre-migrated template.
const pgliteTemplate = process.env.MEMRAIN_TEST_PGLITE_TEMPLATE;
beforeAll(() => {
  delete process.env.MEMRAIN_TEST_PGLITE_TEMPLATE;
});
afterAll(() => {
  if (pgliteTemplate !== undefined) process.env.MEMRAIN_TEST_PGLITE_TEMPLATE = pgliteTemplate;
});

const KEYS = Object.keys(FRESH_INSTALL_SETTINGS);
// The overlay would project stored rows onto process.env and leak them into later files.
const ENV_KEYS = ["MEMRAIN_NO_DB_CONFIG", ...KEYS, ...KEYS.map(legacyKey)];

let tmp: string;
let saved: Record<string, string | undefined>;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-fresh-"));
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  process.env["MEMRAIN_NO_DB_CONFIG"] = "1";
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tmp, { recursive: true, force: true });
});

async function stored(e: Engine): Promise<Record<string, string>> {
  const r = await e.query<{ key: string; value: string }>(`SELECT key, value FROM runtime_config WHERE key = ANY($1::text[])`, [KEYS]);
  return Object.fromEntries(r.rows.map((x) => [x.key, x.value]));
}
async function bootAudit(e: Engine): Promise<{ key: string; actor: string }[]> {
  return (await e.query<{ key: string; actor: string }>(`SELECT key, actor FROM settings_audit WHERE via = 'boot' ORDER BY key`)).rows;
}
async function enabledTasks(e: Engine): Promise<string[]> {
  return (await e.query<{ daemon: string }>(`SELECT daemon FROM daemon_controls WHERE enabled = true AND source_id = '*' ORDER BY daemon`)).rows.map((r) => r.daemon);
}

describe("new-install defaults", () => {
  it("a new brain gets all of them, each with a Change history row", async () => {
    const s = new Storage({ dbPath: join(tmp, "db") });
    try {
      const result = await s.init({ freshInstallDefaults: true });
      expect(result.fresh).toBe(true);
      expect(await stored(s.engine())).toEqual({
        MEMRAIN_DAILY_BUDGET_USD: "1.00",
        MEMRAIN_CONNECTORS_ENABLED: "1",
        MEMRAIN_DAEMONS: "1",
        MEMRAIN_CHAT: "1",
        MEMRAIN_LOOPS_REPLY_JUDGE: "1",
      });
      expect(await bootAudit(s.engine())).toEqual([...KEYS].sort().map((key) => ({ key, actor: FRESH_INSTALL_ACTOR })));
      expect(await enabledTasks(s.engine())).toEqual([...FRESH_INSTALL_DAEMONS].sort());
    } finally {
      await s.close();
    }
  });

  it("an existing brain with these keys unset is not changed by a later start", async () => {
    const path = join(tmp, "db");
    const old = new Storage({ dbPath: path });
    await old.init();
    await putPage(old, { slug: "notes/existing", markdown_body: "Already here.", source_id: "default", title: "Existing" });
    await old.close();

    const s = new Storage({ dbPath: path });
    try {
      const result = await s.init({ freshInstallDefaults: true });
      expect(result.fresh).toBe(false);
      expect(await stored(s.engine())).toEqual({});
      expect(await bootAudit(s.engine())).toEqual([]);
      expect(await enabledTasks(s.engine())).toEqual([]);
    } finally {
      await s.close();
    }
  });

  it("a key the server environment sets is left to it", async () => {
    const s = new Storage({ dbPath: join(tmp, "db") });
    try {
      await s.init();
      const out = await applyFreshInstallDefaults(s.engine(), { MEMRAIN_CHAT: "0", [legacyKey("MEMRAIN_DAILY_BUDGET_USD")]: "" });
      expect(out.settings.sort()).toEqual(["MEMRAIN_CONNECTORS_ENABLED", "MEMRAIN_DAEMONS", "MEMRAIN_LOOPS_REPLY_JUDGE"]);
      const rows = await stored(s.engine());
      expect(rows["MEMRAIN_CHAT"]).toBeUndefined();
      expect(rows["MEMRAIN_DAILY_BUDGET_USD"]).toBeUndefined();
    } finally {
      await s.close();
    }
  });

  it("a brain from before the migrations table had a name column is not new", async () => {
    const e = new PGliteEngine({ dbPath: join(tmp, "old") });
    try {
      await e.ready();
      await e.exec(`CREATE TABLE migrations (id INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
      expect((await runMigrations(e)).fresh).toBe(false);
    } finally {
      await e.close();
    }
  });

  it("migrate-engine refuses a destination that already started as a new brain, but not rows the source holds too", async () => {
    const src = new Storage({ dbPath: join(tmp, "src") });
    const dst = new Storage({ dbPath: join(tmp, "dst") });
    try {
      await src.init();
      await dst.init();
      await assertNotStartedAsNewBrain(src.engine(), dst.engine());
      // Only the background-task switches (every setting pinned by the environment) still count.
      await applyFreshInstallDefaults(dst.engine(), Object.fromEntries(KEYS.map((k) => [k, "0"])));
      await expect(assertNotStartedAsNewBrain(src.engine(), dst.engine())).rejects.toThrow("started as a new brain");
      // A new source brain copied once: the same rows on both sides are the source's own.
      const fresh = new Storage({ dbPath: join(tmp, "fresh-src") });
      try {
        await fresh.init();
        await applyFreshInstallDefaults(fresh.engine(), {});
        const rows = await fresh.engine().query<{ at: string; key: string }>(`SELECT at::text AS at, key FROM settings_audit WHERE via = 'boot'`);
        await dst.engine().query(`DELETE FROM daemon_controls`);
        for (const r of rows.rows) {
          await dst.engine().query(`INSERT INTO settings_audit (at, actor, via, action, key) VALUES ($1::timestamptz, $2, 'boot', 'set', $3)`, [r.at, FRESH_INSTALL_ACTOR, r.key]);
        }
        for (const d of FRESH_INSTALL_DAEMONS) await dst.engine().query(`INSERT INTO daemon_controls (daemon, source_id, enabled) VALUES ($1, '*', true)`, [d]);
        await assertNotStartedAsNewBrain(fresh.engine(), dst.engine());
      } finally {
        await fresh.close();
      }
    } finally {
      await src.close();
      await dst.close();
    }
  });
});

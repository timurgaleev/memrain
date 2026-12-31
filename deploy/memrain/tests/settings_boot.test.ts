/**
 * Safe boot (migration 217, core/settings-boot.ts). A boot counts as an
 * attempt before the overlay applies any stored setting; it becomes known
 * good only once the process is up, every background loop has ticked once
 * and /health has stayed ok for 60 s. After two failed boots at the same
 * settings revision (a crash at boot or any time before the good mark), the
 * third boot applies the last known-good settings instead of the stored
 * rows, says so in the audit and keeps doing so until a setting changes.
 * MEMRAIN_NO_DB_CONFIG=1 on the host skips stored settings and the
 * bookkeeping entirely, which is the manual way out.
 *
 * Also pins that the overlay skips a stored row that fails its setting's
 * rule instead of handing a typo to a reader that aborts the boot.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
// The store first: read on its own, health.ts is asked for its kinds before it has them.
import "../src/core/notifications/store.ts";
import { alertConfig } from "../src/core/notifications/health.ts";
import { applyRuntimeEnvOverlay } from "../src/core/runtime-config.ts";
import { writeSettings } from "../src/core/settings-write.ts";
import {
  bootBookkeeping,
  completePendingRestarts,
  forgiveCleanStop,
  goodBootTracker,
  GOOD_BOOT_STABLE_MS,
  markGoodBoot,
  safeBootState,
} from "../src/core/settings-boot.ts";
import { putRuntimeConfigRow } from "./helpers/runtime-config-row.ts";

let tmp: string;
let storage: Storage;
let engine: Engine;
const KEY = "MEMRAIN_ALERT_CONNECTOR_STALL_HOURS";
const touched = new Set<string>();

function setEnv(k: string, v: string): void {
  touched.add(k);
  process.env[k] = v;
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-settings-boot-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  engine = storage.engine();
});

beforeEach(async () => {
  await engine.query(`DELETE FROM runtime_config`);
  await engine.query(`DELETE FROM settings_audit`);
  await engine.query(`UPDATE settings_boot SET attempts = 0, last_boot_at = NULL, last_boot_id = NULL, last_boot_revision = NULL,
    known_good_at = NULL, known_good_revision = NULL, known_good_snapshot = NULL, safe_hold_revision = NULL`);
});

afterEach(() => {
  for (const k of touched) {
    delete process.env[k];
    delete process.env[k.replace(/^MEMRAIN_/, "MEMEX_")];
  }
  touched.clear();
  delete process.env[KEY];
  delete process.env[KEY.replace(/^MEMRAIN_/, "MEMEX_")];
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const set = (value: string | null) => writeSettings(engine, [{ key: KEY, value }], { via: "cli", who: "op" }, { env: {} });

async function auditActions(): Promise<string[]> {
  const r = await engine.query<{ action: string }>(`SELECT action FROM settings_audit ORDER BY id`);
  return r.rows.map((x) => x.action);
}

describe("the overlay and invalid rows", () => {
  // Value: protects=a typo stored in the DB never aborts the boot; fails_when=the overlay stops validating;
  // why_new=the overlay applied raw rows (CONFIGURATION.md: numeric knobs abort on a typo); seam=none
  it("skips a stored row that fails its rule, logs it, and applies the rest", async () => {
    await putRuntimeConfigRow(engine, KEY, "soon");
    await putRuntimeConfigRow(engine, "MEMRAIN_ALERT_DISK_LOW_PERCENT", "7");
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      const applied = await applyRuntimeEnvOverlay(engine);
      expect(applied).toContain("MEMRAIN_ALERT_DISK_LOW_PERCENT");
      expect(applied).not.toContain(KEY);
      expect(process.env[KEY]).toBeUndefined();
      expect(err.mock.calls.some((c) => String(c[0]).includes(KEY) && String(c[0]).includes("skipped"))).toBe(true);
      expect(err.mock.calls.some((c) => String(c[0]).includes("soon"))).toBe(false);
    } finally {
      err.mockRestore();
      delete process.env.MEMRAIN_ALERT_DISK_LOW_PERCENT;
      delete process.env.MEMEX_ALERT_DISK_LOW_PERCENT;
    }
  });

  // Value: protects=a disk warning saved as 100 before the bound existed going on as 99; fails_when=an update falls back to 15;
  // why_new=the bound came with the panel's 1 to 99, stored rows were never rewritten; seam=none
  it("keeps a percentage saved above the present bound, which the alert reads as 99, and still refuses a new one", async () => {
    const LOW = "MEMRAIN_ALERT_DISK_LOW_PERCENT";
    const saved = process.env[LOW];
    delete process.env[LOW];
    try {
      const applied = await applyRuntimeEnvOverlay(engine, { rows: [{ key: LOW, value: "100" }] });
      expect(applied).toEqual([LOW]);
      expect(alertConfig(process.env).diskLowPercent).toBe(99);
      delete process.env[LOW];
      expect(await applyRuntimeEnvOverlay(engine, { rows: [{ key: LOW, value: "0" }] })).toEqual([]);
      const refused = await writeSettings(engine, [{ key: LOW, value: "100" }], { via: "admin", who: "op" }, { env: {} });
      expect(refused.ok).toBe(false);
    } finally {
      if (saved === undefined) delete process.env[LOW]; else process.env[LOW] = saved;
      delete process.env.MEMEX_ALERT_DISK_LOW_PERCENT;
    }
  });

  it("applies a given row set instead of the stored rows", async () => {
    await putRuntimeConfigRow(engine, KEY, "48");
    const applied = await applyRuntimeEnvOverlay(engine, { rows: [{ key: KEY, value: "12" }] });
    expect(applied).toEqual([KEY]);
    expect(process.env[KEY]).toBe("12");
  });
});

describe("bootBookkeeping", () => {
  it("counts a first boot and applies the stored rows", async () => {
    await set("48");
    const b = await bootBookkeeping(engine);
    expect(b).toMatchObject({ safeMode: false, attempts: 1 });
    expect(b.rows).toEqual([{ key: KEY, value: "48" }]);
  });

  // Value: protects=a bad edit cannot crash-loop the brain; fails_when=the attempt is counted after the overlay,
  // the good mark resets too early, or the snapshot is not applied; why_new=new; seam=none
  it("after two failed boots at one revision, the third applies the known-good snapshot and audits it", async () => {
    await set("48");
    const good = await bootBookkeeping(engine);
    await markGoodBoot(engine, good);
    await set("6");
    expect((await bootBookkeeping(engine)).safeMode).toBe(false); // crashes at boot
    expect((await bootBookkeeping(engine)).safeMode).toBe(false); // crashes again
    const third = await bootBookkeeping(engine);
    expect(third).toMatchObject({ safeMode: true, attempts: 3 });
    expect(third.rows).toEqual([{ key: KEY, value: "48" }]);
    expect(await auditActions()).toContain("boot_safe_mode");
    expect(await safeBootState(engine)).toMatchObject({ safeMode: true, knownGoodAt: expect.any(String) });
  });

  it("counts a failure after startup the same as a crash at boot: no good mark means failed", async () => {
    await set("48");
    await markGoodBoot(engine, await bootBookkeeping(engine));
    await set("6");
    // Each boot comes up, runs for a while, then dies before the 60 s good mark.
    for (let i = 0; i < 2; i++) {
      const b = await bootBookkeeping(engine);
      expect(b.safeMode).toBe(false);
      const t = goodBootTracker();
      expect(t.observe(0, { healthy: true, ticked: true })).toBe(false);
      expect(t.observe(30_000, { healthy: true, ticked: true })).toBe(false);
    }
    expect((await bootBookkeeping(engine)).safeMode).toBe(true);
  });

  it("does not count a boot that reached the good mark", async () => {
    await set("48");
    for (let i = 0; i < 3; i++) {
      const b = await bootBookkeeping(engine);
      expect(b.safeMode).toBe(false);
      await markGoodBoot(engine, b);
    }
  });

  it("gives a changed revision a fresh try, and keeps safe mode while the revision stays", async () => {
    await set("48");
    await markGoodBoot(engine, await bootBookkeeping(engine));
    await set("6");
    await bootBookkeeping(engine);
    await bootBookkeeping(engine);
    const safe = await bootBookkeeping(engine);
    expect(safe.safeMode).toBe(true);
    await markGoodBoot(engine, safe);
    // A good safe boot does not clear the hold: the bad rows are still stored.
    expect((await bootBookkeeping(engine)).safeMode).toBe(true);
    // The operator fixes the value: the stored rows get a fresh try.
    await set("24");
    const fixed = await bootBookkeeping(engine);
    expect(fixed).toMatchObject({ safeMode: false, attempts: 1 });
    expect(fixed.rows).toEqual([{ key: KEY, value: "24" }]);
    await markGoodBoot(engine, fixed);
    expect((await safeBootState(engine)).safeMode).toBe(false);
  });

  // Value: protects=safe boot never loosens a security guard tightened since the good boot; fails_when=the
  // snapshot is applied wholesale; why_new=found in the security review of this change; seam=none
  it("keeps a security guard tightened since the good boot, and never takes a looser one from the snapshot", async () => {
    const guard = (value: string) =>
      writeSettings(engine, [{ key: "MEMRAIN_WRITE_GATE_EXTERNAL", value }], { via: "cli", who: "op" }, { env: {} });
    await set("48");
    await guard("flag");
    await markGoodBoot(engine, await bootBookkeeping(engine));
    await guard("reject");
    await set("6");
    for (let i = 0; i < 2; i++) await bootBookkeeping(engine);
    const safe = await bootBookkeeping(engine);
    expect(safe.safeMode).toBe(true);
    expect(safe.rows).toContainEqual({ key: KEY, value: "48" });
    expect(safe.rows).toContainEqual({ key: "MEMRAIN_WRITE_GATE_EXTERNAL", value: "reject" });
    expect(safe.rows).not.toContainEqual({ key: "MEMRAIN_WRITE_GATE_EXTERNAL", value: "flag" });
  });

  it("takes the known-good guard when the stored one is invalid (the overlay would skip it to the loose default)", async () => {
    await set("48");
    await writeSettings(engine, [{ key: "MEMRAIN_WRITE_GATE_AGENT", value: "quarantine" }], { via: "cli", who: "op" }, { env: {} });
    await markGoodBoot(engine, await bootBookkeeping(engine));
    await putRuntimeConfigRow(engine, "MEMRAIN_WRITE_GATE_AGENT", "bogus");
    await set("6");
    for (let i = 0; i < 2; i++) await bootBookkeeping(engine);
    const safe = await bootBookkeeping(engine);
    expect(safe.rows).toContainEqual({ key: "MEMRAIN_WRITE_GATE_AGENT", value: "quarantine" });
    expect(safe.rows).not.toContainEqual({ key: "MEMRAIN_WRITE_GATE_AGENT", value: "bogus" });
  });

  it("keeps a credential and a lower spend cap from the stored rows, and never snapshots a credential", async () => {
    const put = (key: string, value: string) =>
      writeSettings(engine, [{ key, value }], { via: "cli", who: "op" }, { env: {} });
    await set("48");
    await put("MEMRAIN_GITHUB_TOKEN", "old-token-value");
    await put("MEMRAIN_AGENT_MAX_USD", "5");
    await markGoodBoot(engine, await bootBookkeeping(engine));
    const snap = await engine.query<{ s: string }>(`SELECT known_good_snapshot::text AS s FROM settings_boot`);
    expect(snap.rows[0]!.s).not.toContain("old-token-value");
    await put("MEMRAIN_GITHUB_TOKEN", "rotated-token-value");
    await put("MEMRAIN_AGENT_MAX_USD", "1");
    await set("6");
    for (let i = 0; i < 2; i++) await bootBookkeeping(engine);
    const safe = await bootBookkeeping(engine);
    expect(safe.safeMode).toBe(true);
    expect(safe.rows).toContainEqual({ key: "MEMRAIN_GITHUB_TOKEN", value: "rotated-token-value" });
    expect(safe.rows).toContainEqual({ key: "MEMRAIN_AGENT_MAX_USD", value: "1" });
    expect(safe.rows).toContainEqual({ key: KEY, value: "48" });
  });

  it("takes the snapshot's spend cap when it is the lower one", async () => {
    const cap = (value: string | null) =>
      writeSettings(engine, [{ key: "MEMRAIN_AGENT_MAX_USD", value }], { via: "cli", who: "op" }, { env: {} });
    await cap("1");
    await markGoodBoot(engine, await bootBookkeeping(engine));
    await cap(null);
    for (let i = 0; i < 2; i++) await bootBookkeeping(engine);
    expect((await bootBookkeeping(engine)).rows).toContainEqual({ key: "MEMRAIN_AGENT_MAX_USD", value: "1" });
  });

  // Value: protects=deploys and restarts inside the first minute are not counted as failures; fails_when=a clean
  // stop stops forgiving its boot; why_new=review finding; seam=none
  it("does not count a boot that stopped cleanly before the good mark", async () => {
    await set("48");
    for (let i = 0; i < 4; i++) {
      const b = await bootBookkeeping(engine);
      expect(b.safeMode).toBe(false);
      await forgiveCleanStop(engine, b);
    }
  });

  it("lets only the boot that is current mark itself good or forgive itself", async () => {
    await set("48");
    const old = await bootBookkeeping(engine);
    await bootBookkeeping(engine);
    await markGoodBoot(engine, old);
    await forgiveCleanStop(engine, old);
    const r = await engine.query<{ attempts: number; snap: string | null }>(`SELECT attempts, known_good_snapshot::text AS snap FROM settings_boot`);
    expect(r.rows[0]).toEqual({ attempts: 2, snap: null });
  });

  it("with no known-good boot yet, safe mode applies no stored setting", async () => {
    await set("6");
    await bootBookkeeping(engine);
    await bootBookkeeping(engine);
    const third = await bootBookkeeping(engine);
    expect(third).toMatchObject({ safeMode: true, rows: [] });
  });

  // Value: protects=the documented manual escape; fails_when=the switch stops skipping rows or bookkeeping;
  // why_new=new; seam=none
  it("recovers through MEMRAIN_NO_DB_CONFIG=1: stored settings skipped, then fixed and tried again", async () => {
    await set("48");
    await markGoodBoot(engine, await bootBookkeeping(engine));
    await set("6");
    for (let i = 0; i < 3; i++) await bootBookkeeping(engine);
    const before = await engine.query(`SELECT attempts FROM settings_boot`);

    setEnv("MEMRAIN_NO_DB_CONFIG", "1");
    const escape = await bootBookkeeping(engine);
    expect(escape).toMatchObject({ safeMode: false, skipped: true, rows: [] });
    expect(await applyRuntimeEnvOverlay(engine, { rows: escape.rows ?? [] })).toEqual([]);
    expect(process.env[KEY]).toBeUndefined();
    expect((await engine.query(`SELECT attempts FROM settings_boot`)).rows).toEqual(before.rows);

    // On the host, with stored settings off, the operator fixes the value; then removes the switch.
    await set("24");
    delete process.env.MEMRAIN_NO_DB_CONFIG;
    const next = await bootBookkeeping(engine);
    expect(next).toMatchObject({ safeMode: false, rows: [{ key: KEY, value: "24" }] });
  });

  it("is fail-open: a broken settings_boot table never blocks the boot", async () => {
    const broken = { ...engine, transaction: async () => { throw Object.assign(new Error("gone"), { code: "08006" }); } } as unknown as Engine;
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await bootBookkeeping(broken)).toMatchObject({ safeMode: false, rows: null });
    } finally {
      err.mockRestore();
    }
  });
});

describe("goodBootTracker", () => {
  it("is good only after every loop ticked and health held ok for 60 s without a break", () => {
    const t = goodBootTracker();
    expect(t.observe(0, { healthy: true, ticked: false })).toBe(false);
    expect(t.observe(GOOD_BOOT_STABLE_MS, { healthy: true, ticked: false })).toBe(false);
    expect(t.observe(GOOD_BOOT_STABLE_MS + 5_000, { healthy: false, ticked: true })).toBe(false);
    expect(t.observe(GOOD_BOOT_STABLE_MS + 10_000, { healthy: true, ticked: true })).toBe(false);
    expect(t.observe(2 * GOOD_BOOT_STABLE_MS + 9_000, { healthy: true, ticked: true })).toBe(false);
    expect(t.observe(2 * GOOD_BOOT_STABLE_MS + 10_000, { healthy: true, ticked: true })).toBe(true);
  });
});

describe("completePendingRestarts", () => {
  it("records restart_completed with the measured time for a request this boot answers, once", async () => {
    await engine.query(
      `INSERT INTO settings_audit (actor, via, action, request_id, at) VALUES ('admin', 'admin', 'restart_requested', 'r1', NOW() - INTERVAL '12 seconds')`,
    );
    expect(await completePendingRestarts(engine)).toEqual(["r1"]);
    expect(await completePendingRestarts(engine)).toEqual([]);
    const r = await engine.query<{ request_id: string; new_redacted: string }>(
      `SELECT request_id, new_redacted FROM settings_audit WHERE action = 'restart_completed'`,
    );
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0]!.request_id).toBe("r1");
    expect(Number(r.rows[0]!.new_redacted)).toBeGreaterThanOrEqual(12_000);
  });
});

/**
 * Whether the owner's morning digest goes out, as every page says it
 * (core/digest/state.ts), and the one switch that turns it on.
 * Value: protects=the pages saying what the scheduler does, and "Send it" in the admin really sending;
 * fails_when=a page reads only the task's own row (off while a digest is sent, on while nothing goes out), or saving "Send it" leaves the task off; why_new=the pages read the '*' row only;
 * seam=none
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { registerSource } from "../src/core/sources.ts";
import { addMember, type MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { markConnected, saveBotToken, setBotSwitches } from "../src/core/telegram/store.ts";
import { pauseDaemon, setDaemonEnabled } from "../src/core/daemons/controls.ts";
import { controlDaemon, daemonsStatus } from "../src/core/daemons/status.ts";
import { DAEMON_LOCK_ID, enqueueDueDaemons } from "../src/core/daemons/scheduler.ts";
import { setDigestWanted } from "../src/core/digest/daemon.ts";
import { setDestinationActive, setOwnerEmail, syncTelegramDestinations } from "../src/core/digest/destinations.ts";
import { registerDigestDaemon } from "../src/core/digest/job.ts";
import { digestState } from "../src/core/digest/state.ts";
import { tryAcquireDbLock, type DbLockHandle } from "../src/core/db-lock.ts";
import { writeSettings, type SettingsVia } from "../src/core/settings-write.ts";
import { handleAdminNotifications } from "../src/http/admin-notifications.ts";

setDefaultTimeout(60_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const KEK = randomBytes(32).toString("base64");
const NOW = new Date("2026-12-11T12:00:00Z");
const ON = { MEMRAIN_CONNECTOR_KEK: KEK, MEMRAIN_DIGEST: "1", MEMRAIN_DAEMONS: "1", MEMRAIN_DIGEST_TIMEZONE: "Europe/Berlin" };
// The pages read process.env, as serve does.
const KEYS = [...Object.keys(ON), "MEMRAIN_DAEMONS_DISABLED", "MEMRAIN_DIGEST_TIME", "MEMRAIN_TIMEZONE", "MEMRAIN_SMTP_HOST"];

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`digest state (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  let leader: DbLockHandle;
  const saved = new Map(KEYS.map((k) => [k, process.env[k]]));
  const state = (over: Record<string, string | undefined> = {}) => digestState(e, null, { ...ON, ...over }, NOW);
  const task = (enabled: boolean, sourceId?: string) => setDaemonEnabled(e, { daemon: "digest", by: "test", enabled, ...(sourceId ? { sourceId } : {}) });
  const switches = async () => Object.fromEntries((await e.query<{ source_id: string; enabled: boolean | null }>(
    `SELECT source_id, enabled FROM daemon_controls WHERE daemon = 'digest'`)).rows.map((r) => [r.source_id, r.enabled]));
  const send = (value: string | null, via: SettingsVia) => writeSettings(e, [{ key: "MEMRAIN_DIGEST", value }], { via, who: "test" }, { env: {} });

  beforeAll(async () => {
    db = await open();
    e = db.storage.engine();
    leader = (await tryAcquireDbLock(e, DAEMON_LOCK_ID, 5))!;
    await registerSource(e, { id: "person-ora", kind: "vault", pathPrefix: "/person-ora" });
    await addMember(e, "ora", { personalSource: "person-ora" }, OPS);
    await setOwner(e, "ora");
    await saveBotToken(e, "123456789:AAH-telegram-test-token_abcdefghijklmnop", "brain_bot", ON);
    await markConnected(e, "a".repeat(64), "b".repeat(64));
    await e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id, member_id, approved_at) VALUES (11, 'approved', '@o', 'l11', NULL, now())`);
    registerDigestDaemon(e, { env: ON });
  });
  beforeEach(async () => {
    for (const k of KEYS) delete process.env[k];
    Object.assign(process.env, ON);
    await e.exec(`DELETE FROM daemon_controls; DELETE FROM digest_deliveries; DELETE FROM digest_destinations; DELETE FROM runtime_config`);
    await setBotSwitches(e, { enabled: true });
    await setDigestWanted(e, null, true);
  });
  afterAll(async () => {
    await leader.release();
    for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await db.close();
  });

  it("follows the person's own row before the task's, exactly as the scheduler sends", async () => {
    await task(false);
    await task(true, "operator");
    expect(await state()).toEqual({ on: true, blocker: null, to: ["telegram"], last_sent_at: null, next_at: "2026-12-12T06:00:00.000Z" });
    // 07:00 in Berlin.
    const queued = (await enqueueDueDaemons(e, new Date("2026-12-12T06:00:30Z"), { env: ON, log: () => {} })).filter((r) => r.daemon === "digest" && r.outcome === "queued");
    expect(queued.map((r) => r.sourceId)).toEqual(["operator"]);
    await e.query(`INSERT INTO digest_deliveries (recipient, day, chat_id, state, sent_at) VALUES ('operator', '2026-12-10', 11, 'sent', '2026-12-10T06:00:05Z')`);
    expect((await state()).last_sent_at).toBe("2026-12-10T06:00:05.000Z");
    await task(false, "operator");
    await task(true);
    expect(await state()).toMatchObject({ on: false, blocker: "task_off", next_at: null });
  });

  // Value: protects=a time is promised only while something sends; fails_when=a page says "Next: 07:00" with the scheduler down.
  it("names no next time while no scheduler is alive", async () => {
    await task(true, "operator");
    await e.query(`UPDATE cycle_locks SET ttl_expires_at = now() - interval '1 day', last_refreshed_at = now() - interval '1 day' WHERE id = $1`, [DAEMON_LOCK_ID]);
    expect(await state()).toMatchObject({ on: true, blocker: null, next_at: null });
    await leader.release();
    expect(await state()).toMatchObject({ on: true, next_at: null });
    leader = (await tryAcquireDbLock(e, DAEMON_LOCK_ID, 5))!;
    expect((await state()).next_at).not.toBeNull();
  });

  it("names each thing that keeps a digest from going out", async () => {
    await task(true);
    expect((await state()).blocker).toBeNull();
    expect((await state({ MEMRAIN_DIGEST: "0" })).blocker).toBe("feature_off");
    expect((await state({ MEMRAIN_DAEMONS: undefined })).blocker).toBe("scheduler_off");
    expect((await state({ MEMRAIN_DAEMONS_DISABLED: "digest" })).blocker).toBe("scheduler_off");
    await setDigestWanted(e, null, false);
    expect((await state()).blocker).toBe("not_wanted");
    await setDigestWanted(e, null, true);
    await pauseDaemon(e, { daemon: "digest", by: "test" });
    expect((await state()).blocker).toBe("task_paused");
    await e.exec(`DELETE FROM daemon_controls`);
    // Never switched on: an upgrade does not start sending.
    expect((await state()).blocker).toBe("task_off");
  });

  it("counts only places the digest can really reach", async () => {
    await task(true);
    // A chat linked since the last run has no destination yet; the run adds it.
    expect(await state()).toMatchObject({ on: true, to: ["telegram"] });
    await syncTelegramDestinations(e, null);
    expect(await state()).toMatchObject({ on: true, to: ["telegram"] });
    // Ticked, but the bot is switched off.
    await setBotSwitches(e, { enabled: false });
    expect(await state()).toMatchObject({ on: false, blocker: "no_destination", to: [] });
    await setBotSwitches(e, { enabled: true });
    // Every chat unticked: the scheduler still queues a run, and the run has nowhere to send.
    const chat = (await e.query<{ id: number }>(`SELECT id FROM digest_destinations WHERE type = 'telegram'`)).rows[0]!;
    await setDestinationActive(e, "operator", Number(chat.id), false);
    expect(await state()).toMatchObject({ on: false, blocker: "no_destination", to: [] });
    // Email alone counts only while the brain can send email, with its unsubscribe link, so with an https address too.
    await setOwnerEmail(e, "ora@example.test");
    expect((await state()).blocker).toBe("no_destination");
    const mail = { MEMRAIN_SMTP_HOST: "smtp.example.test", MEMRAIN_SMTP_FROM: "brain@example.test" };
    expect((await state(mail)).blocker).toBe("no_destination");
    expect(await state({ ...mail, MEMRAIN_PUBLIC_URL: "https://brain.example.test" })).toMatchObject({ on: true, to: ["email"] });
  });

  it("says the same on Notifications and Background tasks", async () => {
    await task(false);
    await task(true, "operator");
    const url = new URL("https://x.test/admin/api/notifications");
    const note = await (await handleAdminNotifications(new Request(url.href), url, e))!.json() as { digest: unknown };
    expect(note.digest).toMatchObject({ on: true, blocker: null, to: ["telegram"], last_sent_at: null, next_at: expect.any(String) });
    expect((await daemonsStatus(e)).digest).toMatchObject({ on: true, blocker: null, to: ["telegram"] });
  });

  it("\"Send it\" saved in the admin turns the task on; other writers and other values do not", async () => {
    await task(false);
    await task(false, "operator");
    const before = { "*": false, "operator": false };
    expect((await send("1", "boot")).ok).toBe(true);
    expect((await send("0", "admin")).ok).toBe(true);
    // A refused batch changes nothing.
    expect((await writeSettings(e, [{ key: "MEMRAIN_DIGEST", value: "1" }, { key: "MEMRAIN_DIGEST_TIME", value: "25:00" }], { via: "admin", who: "test" }, { env: {} })).ok).toBe(false);
    expect(await switches()).toEqual(before);
    expect((await send("1", "admin")).ok).toBe(true);
    expect(await switches()).toEqual({ "*": true, "operator": null });
    // Already on in the settings with the task off: saving it again repairs that.
    await task(false);
    expect((await send("1", "admin")).ok).toBe(true);
    expect((await state()).on).toBe(true);
  });

  it("the task's own switch stops the digest and starts it again", async () => {
    await task(true, "operator");
    await controlDaemon(e, { action: "disable", daemon: "digest" }, "admin");
    expect((await state()).blocker).toBe("task_off");
    await controlDaemon(e, { action: "enable", daemon: "digest" }, "admin");
    expect((await state()).on).toBe(true);
  });
});

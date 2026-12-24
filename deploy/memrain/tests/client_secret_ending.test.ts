/**
 * The end date of an OAuth app's client secret (migration 253): stored beside
 * the app, cleared by a new secret saved without one, and turned into one
 * owner notification 30 days before it and once more 7 days before.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { deleteOAuthClient, listOAuthClients, setOAuthClient, setSecretEndsOn } from "../src/core/connectors/oauth-clients.ts";
import { checkConnectorHealth } from "../src/core/connectors/health.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { listNotifications, markNotificationsRead, syncNotifications } from "../src/core/notifications/store.ts";
import { notificationSentence } from "../src/core/notifications/messages.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const KIND = "client_secret_ending" as const;
// The minimum open time is left at its default on purpose: this kind resolves without waiting for it.
const ENV: NodeJS.ProcessEnv = { MEMRAIN_ALERT_DISK_LOW: "0", MEMRAIN_ALERT_SOURCE_UNREAD: "0" };
const at = (iso: string) => new Date(iso);
const save = (e: Engine, endsOn: string | null, provider = "microsoft") => setOAuthClient(e, kek, provider, "app-1", "secret-1", null, endsOn);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`client secret end date (${name})`, () => {
  const withDb = async (fn: (e: Engine) => Promise<void>) => {
    const db = await open();
    try { await fn(db.storage.engine()); } finally { await db.close(); }
  };
  const row = async (e: Engine) => (await listNotifications(e, { includeResolved: true })).find((n) => n.kind === KIND);
  const sync = (e: Engine, iso: string, env = ENV) => syncNotifications(e, { telegram: true, now: at(iso), env });
  /** Mark what is queued as sent, the way the delivery run does. */
  const deliver = (e: Engine) => e.query(`UPDATE notification_deliveries SET state = 'delivered', delivered_at = now(), next_at = NULL WHERE state = 'pending' RETURNING event, generation`)
    .then((r) => r.rows);

  it("migration 253: the column and the kind come and go with up and down, and the saved app stays", () => withDb(async (e) => {
    const column = async () => (await e.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name = 'connector_oauth_clients' AND column_name = 'secret_ends_on'`)).rows.length;
    expect(await column()).toBe(1);
    await save(e, "2028-11-16");
    await sync(e, "2028-11-01T09:00:00Z");
    expect(await row(e)).toBeDefined();
    await revertLaterThan(e, 253);
    await revertMigration(e, 253);
    expect(await column()).toBe(0);
    expect((await e.query(`SELECT 1 FROM notifications WHERE kind = '${KIND}'`)).rows).toHaveLength(0);
    expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(253));
    expect(await listOAuthClients(e)).toMatchObject([{ client_id: "app-1", secret_ends_on: null }]);
  }));

  it("keeps the date beside the app, changes it without the secret, and drops it with a new secret that has none", () => withDb(async (e) => {
    const ends = async () => (await listOAuthClients(e))[0]!.secret_ends_on;
    await save(e, "2028-11-16");
    expect(await ends()).toBe("2028-11-16");
    expect(await setSecretEndsOn(e, "microsoft", "2029-02-28")).toBe(true);
    expect(await ends()).toBe("2029-02-28");
    expect(await setSecretEndsOn(e, "microsoft", null)).toBe(true);
    expect(await ends()).toBeNull();
    await setSecretEndsOn(e, "microsoft", "2029-02-28");
    await save(e, null);
    expect(await ends()).toBeNull();
    expect(await setSecretEndsOn(e, "google", "2029-02-28")).toBe(false);
  }));

  // Value: protects=one alert 30 days before a secret ends and one more at 7 days, read or not; fails_when=the second
  // reminder is lost, repeats on every reconcile, or arrives as a recovery; why_new=no other kind alerts twice while open;
  // seam=none
  it("alerts 30 days before the date, once more 7 days before, and resolves when a new secret is saved", () => withDb(async (e) => {
    await save(e, "2028-11-16");
    await sync(e, "2028-10-16T23:59:00Z");
    expect(await row(e)).toBeUndefined();

    expect((await sync(e, "2028-10-17T09:00:00Z")).opened).toBe(1);
    expect(await row(e)).toMatchObject({ ref: "microsoft", source_id: "default", generation: 1 });
    expect(await deliver(e)).toEqual([{ event: "alert", generation: 1 }]);
    await markNotificationsRead(e, "all", at("2028-10-18T09:00:00Z"));
    await sync(e, "2028-11-08T23:59:00Z");
    expect(await deliver(e)).toEqual([]);

    expect(await sync(e, "2028-11-09T09:00:00Z")).toEqual({ opened: 0, reopened: 1, resolved: 0 });
    expect(await row(e)).toMatchObject({ generation: 2, read_at: null, resolved_at: null });
    expect(await deliver(e)).toEqual([{ event: "alert", generation: 2 }]);
    await sync(e, "2028-11-09T10:00:00Z");
    // Still open once the day has come: nothing works until a new secret is saved.
    await sync(e, "2028-11-20T10:00:00Z");
    expect(await deliver(e)).toEqual([]);
    expect(await row(e)).toMatchObject({ generation: 2, resolved_at: null });

    await save(e, "2030-11-16");
    expect((await sync(e, "2028-11-20T10:01:00Z")).resolved).toBe(1);
    expect(await deliver(e)).toEqual([{ event: "recovery", generation: 2 }]);
  }));

  it("reminds once when the first alert already falls in the last 7 days, and drops an unsent earlier alert", () => withDb(async (e) => {
    // The first health run of a brain is baseline (store.ts); this alert comes later.
    await sync(e, "2028-11-09T09:00:00Z");
    await save(e, "2028-11-16");
    await sync(e, "2028-11-10T09:00:00Z");
    await sync(e, "2028-11-11T09:00:00Z");
    expect(await deliver(e)).toEqual([{ event: "alert", generation: 1 }]);
    // Resolved by another date the moment it is saved, not after the minimum open time.
    await setSecretEndsOn(e, "microsoft", "2029-11-16");
    expect((await sync(e, "2028-11-11T09:01:00Z")).resolved).toBe(1);

    await deliver(e);
    await sync(e, "2029-10-20T09:00:00Z");
    // Nothing went out in between: the second reminder replaces the first instead of sending both.
    await sync(e, "2029-11-10T09:00:00Z");
    const rows = (await e.query<{ generation: number; state: string }>(
      `SELECT d.generation, d.state FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id
        WHERE n.resolved_at IS NULL AND d.event = 'alert' ORDER BY d.generation`)).rows;
    expect(rows).toEqual([{ generation: 1, state: "cancelled" }, { generation: 2, state: "pending" }]);
  }));

  it("is quiet for an app without a date, a removed app and a switched-off alert", () => withDb(async (e) => {
    await save(e, null);
    await sync(e, "2028-11-10T09:00:00Z");
    expect(await row(e)).toBeUndefined();
    await setSecretEndsOn(e, "microsoft", "2028-11-16");
    await sync(e, "2028-11-10T09:00:00Z", { ...ENV, MEMRAIN_ALERT_CLIENT_SECRET_ENDING: "0" });
    expect(await row(e)).toBeUndefined();
    await sync(e, "2028-11-10T09:00:00Z");
    await deleteOAuthClient(e, "microsoft");
    expect((await sync(e, "2028-11-10T09:01:00Z")).resolved).toBe(1);
  }));

  it("names the provider and the day in the message and in doctor, never the app's id", () => withDb(async (e) => {
    await save(e, "2028-11-16");
    const say = (event: "alert" | "recovery", iso: string) => notificationSentence(e, { kind: KIND, ref: "microsoft" }, event, { now: at(iso) });
    expect(await say("alert", "2028-11-01T09:00:00Z")).toBe("The client secret of your Microsoft app ends on 16 Nov 2028; its accounts stop syncing then");
    expect(await say("alert", "2028-11-17T09:00:00Z")).toBe("The client secret of your Microsoft app ended on 16 Nov 2028; its accounts cannot sync until you save a new one");
    expect(await say("recovery", "2028-11-17T09:00:00Z")).toBe("The ending client secret of your Microsoft app was dealt with");

    expect((await checkConnectorHealth(e, Date.parse("2028-10-01T09:00:00Z"))).status).toBe("ok");
    const doctor = await checkConnectorHealth(e, Date.parse("2028-11-01T09:00:00Z"));
    expect(doctor.status).toBe("warn");
    expect(doctor.detail).toContain("microsoft: the OAuth app's client secret ends on 2028-11-16");
    expect(doctor.detail).not.toContain("app-1");
  }));
});

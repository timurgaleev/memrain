/**
 * Health alerts (core/notifications/health.ts): each check opens one
 * notification on its condition, keeps it single, clears it with hysteresis,
 * reopens it on a relapse, and leaves alone what is off, paused, backfilling
 * or simply quiet.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { addFolderSource, recordFolderScan } from "../src/core/folder-source.ts";
import { pauseDaemon } from "../src/core/daemons/controls.ts";
import { accountRunRecipeId, recordAccountRun } from "../src/core/connectors/account-status.ts";
import type { SyncStopReason } from "../src/core/connectors/sync-engine.ts";
import { setRecipeState } from "../src/core/recipe-state.ts";
import { HEALTH_BASELINE_KEY, listNotifications, syncNotifications } from "../src/core/notifications/store.ts";
import { checkTelegramHook, type StatfsFn } from "../src/core/notifications/health.ts";
import { notificationSentence } from "../src/core/notifications/messages.ts";
import { checkNotifications } from "../src/core/notifications/doctor.ts";
import { markConnected, newHookSecrets, saveBotToken } from "../src/core/telegram/store.ts";
import { clearWebhookHealth } from "../src/core/telegram/webhook-health.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60000);

/** Every check but the disk, with no minimum open time unless a test sets one. */
const BASE: NodeJS.ProcessEnv = { MEMRAIN_ALERT_DISK_LOW: "0", MEMRAIN_ALERT_MIN_OPEN_MINUTES: "0" };
const at = (iso: string) => new Date(iso);
const minutes = (d: Date, m: number) => new Date(d.getTime() + m * 60_000);

const openOf = async (e: Engine, kind: string) =>
  (await listNotifications(e)).filter(n => n.kind === kind).map(n => ({ ref: n.ref, generation: n.generation }));

let jobSeq = 0;
async function failedJobs(e: Engine, kind: string, n: number, finishedAt: Date, payload: Record<string, unknown> = {}, status = "failed"): Promise<void> {
  for (let i = 0; i < n; i++) {
    await e.query(
      `INSERT INTO jobs (id, kind, payload, status, finished_at) VALUES ($1, $2, ($3::text)::jsonb, $4, $5)`,
      [`t-${++jobSeq}`, kind, JSON.stringify(payload), status, new Date(finishedAt.getTime() + i * 1000).toISOString()],
    );
  }
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`health alerts (${name})`, () => {
  // Value: protects=jobs_failing opening above the open level, staying single, clearing only at the lower clear
  // level and reopening as a new incident; fails_when=it flaps between the two levels or opens a second row.
  it("jobs_failing opens above the threshold, holds until the clear level and reopens on relapse", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const t0 = at("2026-11-30T12:00:00Z");
      await failedJobs(e, "page_mirror", 11, minutes(t0, -30));
      expect((await syncNotifications(e, { now: t0, env: BASE })).opened).toBe(1);
      expect((await syncNotifications(e, { now: t0, env: BASE })).opened).toBe(0);
      expect(await openOf(e, "jobs_failing")).toEqual([{ ref: "jobs", generation: 1 }]);
      // Five left in the hour: below the open level, above the clear level.
      await e.query(`DELETE FROM jobs WHERE id IN (SELECT id FROM jobs ORDER BY id LIMIT 6)`);
      expect((await syncNotifications(e, { now: t0, env: BASE })).resolved).toBe(0);
      await e.query(`DELETE FROM jobs WHERE id IN (SELECT id FROM jobs ORDER BY id LIMIT 2)`);
      expect((await syncNotifications(e, { now: t0, env: BASE })).resolved).toBe(1);
      await failedJobs(e, "page_mirror", 11, minutes(t0, 5));
      expect((await syncNotifications(e, { now: minutes(t0, 10), env: BASE })).reopened).toBe(1);
      expect(await openOf(e, "jobs_failing")).toEqual([{ ref: "jobs", generation: 2 }]);
      expect(await notificationSentence(e, { kind: "jobs_failing", ref: "jobs" }, "alert", { now: minutes(t0, 10), env: BASE }))
        .toBe("14 background jobs failed in the last hour");
    } finally { await db.close(); }
  });

  // Value: protects=jobs_failing counting neither alert deliveries nor VoiceNotes ingest (its own kind), nor old
  // failures, and its switch; fails_when=a notification outage or VoiceNotes failures page twice.
  it("jobs_failing leaves out notification runs, VoiceNotes ingest, old failures and a switched-off check", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const t0 = at("2026-11-30T12:00:00Z");
      await failedJobs(e, "notifications", 20, minutes(t0, -10));
      await failedJobs(e, "webhook_voicenotes", 20, minutes(t0, -10));
      await failedJobs(e, "page_mirror", 20, minutes(t0, -120));
      await failedJobs(e, "page_mirror", 20, minutes(t0, -10), {}, "succeeded");
      await syncNotifications(e, { now: t0, env: BASE });
      expect(await openOf(e, "jobs_failing")).toEqual([]);
      await failedJobs(e, "page_mirror", 11, minutes(t0, -10));
      await syncNotifications(e, { now: t0, env: { ...BASE, MEMRAIN_ALERT_JOBS_FAILING: "0" } });
      expect(await openOf(e, "jobs_failing")).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=webhook_failing opening on K failed VoiceNotes jobs in a row, never on silence, and clearing on
  // the next success; fails_when=two failures, no recordings or a revoked integration alert.
  it("webhook_failing opens on three failed VoiceNotes jobs in a row and clears on a success", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "voice", kind: "other", pathPrefix: "voice/" });
      await e.query(`INSERT INTO webhook_tokens (integration, source_id, token_hash) VALUES ('voicenotes', 'voice', $1)`, ["a".repeat(64)]);
      const t0 = at("2026-11-30T12:00:00Z");
      const p = { source_id: "voice" };
      // Silence: no recordings looks the same as an outage, and is not one.
      await syncNotifications(e, { now: t0, env: BASE });
      expect(await openOf(e, "webhook_failing")).toEqual([]);
      await failedJobs(e, "webhook_voicenotes", 1, minutes(t0, -60), p, "succeeded");
      await failedJobs(e, "webhook_voicenotes", 2, minutes(t0, -30), p);
      await syncNotifications(e, { now: t0, env: BASE });
      expect(await openOf(e, "webhook_failing")).toEqual([]);
      await failedJobs(e, "webhook_voicenotes", 1, minutes(t0, -5), p);
      await syncNotifications(e, { now: t0, env: BASE });
      await syncNotifications(e, { now: t0, env: BASE });
      expect(await openOf(e, "webhook_failing")).toEqual([{ ref: "voicenotes:voice", generation: 1 }]);
      expect(await notificationSentence(e, { kind: "webhook_failing", ref: "voicenotes:voice" }, "alert", { env: BASE }))
        .toBe("VoiceNotes meetings are not saved: the last 3 recordings failed");
      await failedJobs(e, "webhook_voicenotes", 1, minutes(t0, 1), p, "succeeded");
      expect((await syncNotifications(e, { now: minutes(t0, 2), env: BASE })).resolved).toBe(1);
      // One failure after the success is not three in a row.
      await failedJobs(e, "webhook_voicenotes", 1, minutes(t0, 3), p);
      await syncNotifications(e, { now: minutes(t0, 4), env: BASE });
      expect(await openOf(e, "webhook_failing")).toEqual([]);
      await failedJobs(e, "webhook_voicenotes", 2, minutes(t0, 5), p);
      expect((await syncNotifications(e, { now: minutes(t0, 6), env: BASE })).reopened).toBe(1);
      // Eight quiet days later the failures are out of the 7-day window, and still nothing has saved: still open.
      expect((await syncNotifications(e, { now: minutes(t0, 8 * 24 * 60), env: BASE })).resolved).toBe(0);
      expect(await openOf(e, "webhook_failing")).toEqual([{ ref: "voicenotes:voice", generation: 2 }]);
      // A revoked integration is the owner's choice: its failures do not alert.
      await e.query(`UPDATE webhook_tokens SET revoked_at = now()`);
      expect((await syncNotifications(e, { now: minutes(t0, 8 * 24 * 60 + 1), env: BASE })).resolved).toBe(1);
    } finally { await db.close(); }
  });

  describe("connector_stalled", () => {
    const SYNCING: NodeJS.ProcessEnv = { ...BASE, MEMRAIN_CONNECTORS_ENABLED: "1", MEMRAIN_DAEMONS: "1" };
    const MAIL = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const DRIVE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    const NEVER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
    const now = at("2026-11-30T14:00:00Z");

    async function seed(e: Engine): Promise<void> {
      await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "mail/" });
      await registerSource(e, { id: "drive", kind: "other", pathPrefix: "drive/" });
      await e.query(`INSERT INTO daemon_controls (daemon, source_id, enabled) VALUES ('connector_sync', '*', true)`);
      const add = (id: string, source: string, provider: string, label: string, lastSuccess: string | null, since: string) => e.query(
        `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, enabled, last_success_at, created_at, updated_at)
         VALUES ($1, $2, $3, 'admin:operator', $4, true, $5, $6, $6)`,
        [id, source, provider, label, lastSuccess, since],
      );
      // Four hours since the last clean run: past the 3 h mail threshold, inside the 6 h one.
      await add(MAIL, "mail", "google", "me@example.test", "2026-11-30T10:00:00Z", "2026-11-01T00:00:00Z");
      await add(DRIVE, "drive", "google", "me2@example.test", "2026-11-30T10:00:00Z", "2026-11-01T00:00:00Z");
    }

    // Value: protects=the per-kind threshold (mail 3 h, others 6 h), one notification per account, the human
    // sentence naming the connector and not the address, and clearing on a clean run; fails_when=the drive
    // account alerts at 4 h, the mailbox does not, or the message carries the address.
    it("opens past the threshold for its kind, names the connector, and clears on a clean run", async () => {
      const db = await open();
      const e = db.storage.engine();
      try {
        await seed(e);
        expect((await syncNotifications(e, { now, env: SYNCING })).opened).toBe(1);
        expect(await openOf(e, "connector_stalled")).toEqual([{ ref: MAIL, generation: 1 }]);
        const text = await notificationSentence(e, { kind: "connector_stalled", ref: MAIL }, "alert", { now, env: SYNCING });
        expect(text).toBe("Gmail sync has not worked for 4 hours");
        expect(text).not.toContain("example.test");
        await e.query(`UPDATE connector_accounts SET last_success_at = $1 WHERE id = $2`, [minutes(now, 5).toISOString(), MAIL]);
        expect((await syncNotifications(e, { now: minutes(now, 6), env: SYNCING })).resolved).toBe(1);
        expect(await notificationSentence(e, { kind: "connector_stalled", ref: MAIL }, "recovery")).toBe("Gmail sync works again");
        // Hours later the next gap is a new notification (one sooner would reopen the old one), and the drive
        // account is now past its own 6 h threshold too.
        expect((await syncNotifications(e, { now: minutes(now, 6 + 4 * 60), env: SYNCING })).opened).toBe(2);
        expect((await openOf(e, "connector_stalled")).map(n => n.ref).sort()).toEqual([MAIL, DRIVE]);
      } finally { await db.close(); }
    });

    // Value: protects=no alert where nothing is meant to sync: connectors or the scheduler off, the sync daemon not
    // enabled or paused, the account disabled or paused; fails_when=any of them opens connector_stalled.
    it("stays quiet when the sync is off, paused or disabled", async () => {
      const db = await open();
      const e = db.storage.engine();
      try {
        await seed(e);
        const none = async (env: NodeJS.ProcessEnv) => {
          await syncNotifications(e, { now, env });
          expect(await openOf(e, "connector_stalled")).toEqual([]);
        };
        await none({ ...SYNCING, MEMRAIN_CONNECTORS_ENABLED: "" });
        await none({ ...SYNCING, MEMRAIN_DAEMONS: "" });
        await none({ ...SYNCING, MEMRAIN_DAEMONS_DISABLED: "connector_sync" });
        await none({ ...SYNCING, MEMRAIN_ALERT_CONNECTOR_STALLED: "0" });
        await pauseDaemon(e, { daemon: "connector_sync", sourceId: "mail", by: "cli", reason: "owner pause" });
        await none(SYNCING);
        await e.query(`DELETE FROM daemon_controls WHERE source_id = 'mail'`);
        await e.query(`UPDATE connector_accounts SET status = 'paused' WHERE id = $1`, [MAIL]);
        await none(SYNCING);
        await e.query(`UPDATE connector_accounts SET status = 'active', enabled = false WHERE id = $1`, [MAIL]);
        await none(SYNCING);
        await e.query(`UPDATE connector_accounts SET enabled = true WHERE id = $1`, [MAIL]);
        await e.query(`UPDATE daemon_controls SET enabled = false`);
        await none(SYNCING);
      } finally { await db.close(); }
    });

    // Value: protects=quiet hours not counting toward a stall, a never-synced account ageing from its setup, and a
    // first backfill that is still writing pages or deferring being left alone; fails_when=the morning quiet window
    // pages the owner, a new account never alerts, or a progressing backfill does.
    it("skips quiet hours, ages a never-synced account from setup, and leaves a progressing backfill alone", async () => {
      const db = await open();
      const e = db.storage.engine();
      try {
        await seed(e);
        await e.query(`DELETE FROM connector_accounts WHERE id = $1`, [DRIVE]);
        // 03:00Z to 07:15Z is 4.25 h, but 05:00Z-07:00Z is the quiet window (06-08 Berlin): 2.25 h count.
        await e.query(`UPDATE connector_accounts SET last_success_at = '2026-11-30T03:00:00Z' WHERE id = $1`, [MAIL]);
        await syncNotifications(e, { now: at("2026-11-30T07:15:00Z"), env: SYNCING });
        expect(await openOf(e, "connector_stalled")).toEqual([]);
        await e.query(`DELETE FROM connector_accounts`);

        // A mailbox still in its first listing (backfill.ts markers: started, not done).
        await e.query(
          `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, enabled, created_at, updated_at, config)
           VALUES ($1, 'mail', 'microsoft', 'admin:operator', 'n@example.test', true, $2, $2, $3::text::jsonb)`,
          [NEVER, "2026-11-30T10:00:00Z", JSON.stringify({ backfill_started: { "outlook_mail:inbox": "2026-11-30T10:00:00Z" } })],
        );
        await setRecipeState(e, accountRunRecipeId(NEVER), "last_run", {
          status: "partial", stop_reason: "backfill_deferred", at: "2026-11-30T13:30:00Z", http_status: null, error: null,
          items: 0, pages_written: 0, items_failed: 0,
        });
        await syncNotifications(e, { now, env: SYNCING });
        expect(await openOf(e, "connector_stalled")).toEqual([]);
        // The backfill's last word was long ago: it is not progressing any more.
        await setRecipeState(e, accountRunRecipeId(NEVER), "last_run", {
          status: "failed", stop_reason: "fetch_failed", at: "2026-11-30T10:20:00Z", http_status: 500, error: "http 500",
          items: 0, pages_written: 0, items_failed: 0,
        });
        await syncNotifications(e, { now, env: SYNCING });
        expect(await openOf(e, "connector_stalled")).toEqual([{ ref: NEVER, generation: 1 }]);
        expect(await notificationSentence(e, { kind: "connector_stalled", ref: NEVER }, "alert", { now }))
          .toBe("Outlook mail has not synced once in the 4 hours since it was set up");
      } finally { await db.close(); }
    });

    // Value: protects=the backfill exemption ending with the first backfill and needing real progress: runs that
    // keep writing some pages without ever finishing clean still alert once the first listing is done, and a first
    // backfill whose runs take nothing alerts too, except on a day whose cap is spent while the listing still moves;
    // fails_when=any recent run that wrote pages hides a stall, or a spent daily cap pages the owner.
    it("exempts only a first backfill that is still taking items", async () => {
      const db = await open();
      const e = db.storage.engine();
      try {
        await seed(e);
        await e.query(`DELETE FROM connector_accounts WHERE id = $1`, [DRIVE]);
        const lastRun = (items: number, pagesWritten: number, stop: string) => setRecipeState(e, accountRunRecipeId(MAIL), "last_run", {
          status: "partial", stop_reason: stop, at: "2026-11-30T13:45:00Z", http_status: null, error: null,
          items, pages_written: pagesWritten, items_failed: 3,
        });
        const setMarkers = (markers: Record<string, unknown>) =>
          e.query(`UPDATE connector_accounts SET config = $2::text::jsonb WHERE id = $1`, [MAIL, JSON.stringify(markers)]);
        // Past its first listing: a partial run that wrote pages is not a clean run.
        await setMarkers({ backfill_started: { "gmail:all": "2026-11-01T00:00:00Z" }, backfill_done: { "gmail:all": "2026-11-02T00:00:00Z" } });
        await lastRun(40, 12, "items_failed");
        await syncNotifications(e, { now, env: SYNCING });
        expect(await openOf(e, "connector_stalled")).toEqual([{ ref: MAIL, generation: 1 }]);
        const cursorAt = (hoursAgo: number) => e.query(
          `INSERT INTO connector_cursors (account_id, stream, cursor, updated_at) VALUES ($1, 'gmail:all', 'c', $2)
           ON CONFLICT (account_id, stream) DO UPDATE SET updated_at = EXCLUDED.updated_at`,
          [MAIL, minutes(now, -60 * hoursAgo).toISOString()]);
        // Nor is one its cap ended, whatever its cursor did: a mailbox or calendar has no days-long relist by design.
        await lastRun(500, 188, "item_cap_reached");
        await cursorAt(10);
        await syncNotifications(e, { now, env: SYNCING });
        expect(await openOf(e, "connector_stalled")).toEqual([{ ref: MAIL, generation: 1 }]);
        await e.query("DELETE FROM connector_cursors");
        // Still in its first listing and taking items: progressing, left alone.
        await setMarkers({ backfill_started: { "gmail:all": "2026-11-29T00:00:00Z" } });
        await lastRun(100, 90, "item_cap_reached");
        await syncNotifications(e, { now, env: SYNCING });
        expect(await openOf(e, "connector_stalled")).toEqual([]);
        // The day's cap is spent, so later runs take nothing: by design, as long as the listing moved lately.
        await lastRun(0, 0, "item_cap_reached");
        await cursorAt(10);
        await syncNotifications(e, { now, env: SYNCING });
        expect(await openOf(e, "connector_stalled")).toEqual([]);
        // A cap reached day after day by a listing that never moves is a stall.
        await cursorAt(48);
        await syncNotifications(e, { now, env: SYNCING });
        expect(await openOf(e, "connector_stalled")).toEqual([{ ref: MAIL, generation: 2 }]);
        await cursorAt(10);
        await syncNotifications(e, { now, env: SYNCING });
        expect(await openOf(e, "connector_stalled")).toEqual([]);
        // Taking items, but the same ones each time the listing starts over: stuck, whatever it took.
        await lastRun(100, 90, "listing_stalled");
        await syncNotifications(e, { now, env: SYNCING });
        expect(await openOf(e, "connector_stalled")).toEqual([{ ref: MAIL, generation: 3 }]);
        await lastRun(100, 90, "item_cap_reached");
        await syncNotifications(e, { now, env: SYNCING });
        expect(await openOf(e, "connector_stalled")).toEqual([]);
        // In its first listing but taking nothing: stuck, not progressing.
        await lastRun(0, 0, "fetch_failed");
        await syncNotifications(e, { now: minutes(now, 61), env: SYNCING });
        expect(await openOf(e, "connector_stalled")).toEqual([{ ref: MAIL, generation: 1 }]);
      } finally { await db.close(); }
    });

    // Value: protects=a whole Google Drive listed again at the daily item cap opening no alert while its listing
    // moves, and a real outage staying open through a run that never asked Google; fails_when=excluding folders pages
    // the owner for days, or a spent cap, another cursor or a stopped listing hides an outage.
    it("leaves a Google Drive that is listed again alone, but not an outage", async () => {
      const db = await open();
      const e = db.storage.engine();
      try {
        await seed(e);
        await e.query(`DELETE FROM connector_accounts WHERE id = $1`, [MAIL]);
        const services = (list: string[]) => e.query(`UPDATE connector_accounts SET services = $2 WHERE id = $1`, [DRIVE, list]);
        const lastRun = (items: number, stop: SyncStopReason) => recordAccountRun(e, DRIVE, {
          account_id: DRIVE, source_id: "drive", status: "partial", stop_reason: stop, streams: [], error_class: null, http_status: null, error: null,
          counts: {
            items, pages_written: 0, pages_unchanged: 0, duplicates: 0, items_failed: 0, items_held: 0, items_skipped: 0, items_skipped_held: 0,
            deletions_seen: 0, deletions_applied: 0, deletions_held: 0, retention_deleted: 0, mirror_failures: 0,
          },
        }, at("2026-11-30T13:45:00Z"));
        const cursor = (stream: string, mode: string, hoursAgo: number) => e.query(
          `INSERT INTO connector_cursors (account_id, stream, cursor, updated_at) VALUES ($1, $2, $3, $4)
           ON CONFLICT (account_id, stream) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = EXCLUDED.updated_at`,
          [DRIVE, stream, JSON.stringify({ v: 1, mode, token: "t", pageToken: "p", since: "2026-11-28T00:00:00Z", listedAt: null, incomplete: false }),
            minutes(now, -60 * hoursAgo).toISOString()]);
        const late = minutes(now, 4 * 60);
        const state = async () => {
          await syncNotifications(e, { now: late, env: SYNCING });
          return (await openOf(e, "connector_stalled")).length;
        };
        await services(["drive"]);
        await cursor("gdrive", "full", 2);
        await lastRun(500, "item_cap_reached");
        expect(await state()).toBe(0);
        // The rest of the day: the cap is spent, nothing is asked of Google.
        await lastRun(0, "item_cap_reached");
        expect(await state()).toBe(0);
        // Files fail and spend the cap: the runs after it take nothing, and still say an outage began.
        await lastRun(3, "items_failed");
        await lastRun(0, "item_cap_reached");
        await lastRun(0, "item_cap_reached");
        expect(await state()).toBe(1);
        await lastRun(500, "item_cap_reached");
        expect(await state()).toBe(0);
        // A listing that starts over, one that stopped moving, an ordinary listing of changes: each a stall.
        await lastRun(500, "listing_stalled");
        expect(await state()).toBe(1);
        await lastRun(500, "item_cap_reached");
        expect(await state()).toBe(0);
        await cursor("gdrive", "full", 48);
        expect(await state()).toBe(1);
        await cursor("gdrive", "full", 2);
        expect(await state()).toBe(0);
        await cursor("gdrive", "delta", 2);
        expect(await state()).toBe(1);
        // With another service on the account, the relist says nothing about that one.
        await cursor("gdrive", "full", 2);
        expect(await state()).toBe(0);
        await services(["drive", "calendar"]);
        expect(await state()).toBe(1);
      } finally { await db.close(); }
    });

    // Value: protects=a OneDrive or SharePoint listed whole again opening no alert while a listing moves, and the
    // alert naming the service that stalled; fails_when=a long relist pages the owner, a stopped one or another
    // service on the account is hidden, or SharePoint is called OneDrive; why_new=only Google Drive was exempt.
    it("leaves a OneDrive or SharePoint that is listed again alone, and calls each by its name", async () => {
      const db = await open();
      const e = db.storage.engine();
      try {
        await seed(e);
        await e.query(`DELETE FROM connector_accounts WHERE id = $1`, [MAIL]);
        await e.query(`UPDATE sources SET kind = 'drive' WHERE id = 'drive'`);
        await e.query(`UPDATE connector_accounts SET provider = 'microsoft' WHERE id = $1`, [DRIVE]);
        const services = (list: string[]) => e.query(`UPDATE connector_accounts SET services = $2 WHERE id = $1`, [DRIVE, list]);
        const cursor = (stream: string, full: boolean, hoursAgo: number) => e.query(
          `INSERT INTO connector_cursors (account_id, stream, cursor, updated_at) VALUES ($1, $2, $3, $4)
           ON CONFLICT (account_id, stream) DO UPDATE SET cursor = EXCLUDED.cursor, updated_at = EXCLUDED.updated_at`,
          [DRIVE, stream, JSON.stringify({ v: 1, link: "/v1.0/me/drive/root/delta?token=t", full, since: "2026-11-28T00:00:00Z", listedAt: null, incomplete: false }),
            minutes(now, -60 * hoursAgo).toISOString()]);
        await recordAccountRun(e, DRIVE, {
          account_id: DRIVE, source_id: "drive", status: "partial", stop_reason: "item_cap_reached", streams: [], error_class: null, http_status: null, error: null,
          counts: {
            items: 500, pages_written: 0, pages_unchanged: 0, duplicates: 0, items_failed: 0, items_held: 0, items_skipped: 0, items_skipped_held: 0,
            deletions_seen: 0, deletions_applied: 0, deletions_held: 0, retention_deleted: 0, mirror_failures: 0,
          },
        }, at("2026-11-30T13:45:00Z"));
        const late = minutes(now, 4 * 60);
        const state = async () => {
          await syncNotifications(e, { now: late, env: SYNCING });
          return (await openOf(e, "connector_stalled")).length;
        };
        await services(["onedrive"]);
        await cursor("onedrive", true, 2);
        expect(await state()).toBe(0);
        await cursor("onedrive", false, 2);
        expect(await state()).toBe(1);
        // One library of several is still being listed.
        await services(["onedrive", "sharepoint"]);
        await cursor("sharepoint:b!lib1", true, 2);
        expect(await state()).toBe(0);
        await cursor("sharepoint:b!lib1", true, 48);
        expect(await state()).toBe(1);
        await cursor("sharepoint:b!lib1", true, 2);
        expect(await state()).toBe(0);
        await services(["sharepoint", "outlook_mail"]);
        expect(await state()).toBe(1);

        const said = async (list: string[]) => {
          await services(list);
          return notificationSentence(e, { kind: "connector_stalled", ref: DRIVE }, "recovery");
        };
        expect(await said(["onedrive"])).toBe("OneDrive sync works again");
        expect(await said(["sharepoint"])).toBe("SharePoint sync works again");
        expect(await said(["onedrive", "sharepoint"])).toBe("OneDrive and SharePoint sync works again");
      } finally { await db.close(); }
    });
  });

  // Value: protects=a folder on the server that cannot be read, or lost many files at once, being told once and
  // closing by itself; fails_when=every failed scan starts the six hours again, a held deletion is silent, one alert
  // hides the other, or a folder nobody syncs alerts.
  it("folder_stopped opens after six hours offline or on a held mass deletion, and closes when the folder is back", async () => {
    const db = await open();
    const e = db.storage.engine();
    const root = mkdtempSync(join(tmpdir(), "memrain-alert-folder-"));
    try {
      const env: NodeJS.ProcessEnv = { ...BASE, MEMRAIN_DAEMONS: "1", MEMRAIN_QUIET_HOURS: "off" };
      await addFolderSource(e, { root, id: "team-drive" });
      const scan = (status: "online" | "offline", held = 0) => recordFolderScan(e, "team-drive", status, status === "offline" ? "gone" : null, { status, deletions_held: held });
      const after = (hours: number) => minutes(new Date(), hours * 60);
      const refs = async () => (await openOf(e, "folder_stopped")).map((n) => n.ref);
      const say = (ref: string, event: "alert" | "recovery", now = new Date()) => notificationSentence(e, { kind: "folder_stopped", ref }, event, { now, env });

      await scan("offline");
      const since = (hours: number) => e.query(`UPDATE folder_sources SET last_result = jsonb_set(last_result, '{offline_since}', to_jsonb((now() - $1::int * interval '1 hour')::text))`, [hours]);
      await since(7);
      await syncNotifications(e, { env });
      expect(await refs()).toEqual([]); // nothing reads this folder on a schedule
      await e.query(`INSERT INTO daemon_controls (daemon, source_id, enabled) VALUES ('folder_sync', '*', true)`);
      await since(5);
      await syncNotifications(e, { now: after(2), env });
      expect(await refs()).toEqual([]); // no scan since: nobody knows whether it is still away
      await since(7);
      await scan("offline"); // the next scan does not start the hours again
      await syncNotifications(e, { env: { ...env, MEMRAIN_ALERT_FOLDER_STOPPED: "0" } });
      expect(await refs()).toEqual([]);
      await syncNotifications(e, { env });
      await scan("offline");
      expect((await syncNotifications(e, { now: after(1), env })).opened).toBe(0);
      expect(await refs()).toEqual(["offline:team-drive"]);
      expect(await say("offline:team-drive", "alert")).toBe("Folder team-drive on the server has not been readable for 7 hours");

      // Back, with most of its files gone: the one closes, the other opens at once.
      await scan("online", 60);
      await syncNotifications(e, { now: after(3), env });
      expect(await refs()).toEqual(["held:team-drive"]);
      expect(await say("offline:team-drive", "recovery")).toBe("Folder team-drive can be read again");
      expect(await say("held:team-drive", "alert")).toBe("60 files are gone from folder team-drive; Memrain kept their pages");
      // Offline again, the files are still an open question.
      await scan("offline");
      await syncNotifications(e, { now: after(3), env });
      expect(await refs()).toEqual(["held:team-drive"]);
      await scan("online");
      await syncNotifications(e, { now: after(4), env });
      expect(await refs()).toEqual([]);
      expect(await say("held:team-drive", "recovery")).toBe("The missing files of folder team-drive were dealt with");
      await scan("offline");
      await syncNotifications(e, { now: after(1), env });
      expect(await refs()).toEqual([]); // the hours start again
    } finally {
      await db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  // Value: protects=the minimum open time holding a flapping alert open; fails_when=a check that recovers a minute
  // later resolves (and sends "works again") right after paging.
  it("keeps a health alert open for its minimum time", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const env = { ...BASE, MEMRAIN_ALERT_MIN_OPEN_MINUTES: "30" };
      const t0 = at("2026-11-30T12:00:00Z");
      await failedJobs(e, "page_mirror", 11, minutes(t0, -10));
      await syncNotifications(e, { now: t0, env });
      await e.query(`DELETE FROM jobs`);
      expect((await syncNotifications(e, { now: minutes(t0, 10), env })).resolved).toBe(0);
      expect((await syncNotifications(e, { now: minutes(t0, 31), env })).resolved).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=disk_low opening under the percent or GB floor, holding until the higher clear level, its
  // message, and reading the disk only through statfs; fails_when=it flaps between 15 and 20 percent, misses a
  // small disk with a big percent free, or names no size.
  it("disk_low opens below the floor, clears only above the clear level, and says how much is free", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const env = { ...BASE, MEMRAIN_ALERT_DISK_LOW: "1" };
      let disk = { bsize: 4096, blocks: 5_242_880, bavail: 524_288 }; // 20 GB, 10 % (2 GB) free
      const statfs: StatfsFn = async (path) => {
        expect(path).toBe("/");
        return disk;
      };
      const t0 = at("2026-11-30T12:00:00Z");
      expect((await syncNotifications(e, { now: t0, env, statfs })).opened).toBe(1);
      expect(await openOf(e, "disk_low")).toEqual([{ ref: "/", generation: 1 }]);
      expect(await notificationSentence(e, { kind: "disk_low", ref: "/" }, "alert", { statfs }))
        .toBe("Server disk is almost full: 2.0 GB free");
      disk = { ...disk, bavail: 943_718 }; // 18 %: above the open level, under the clear level
      expect((await syncNotifications(e, { now: minutes(t0, 5), env, statfs })).resolved).toBe(0);
      disk = { ...disk, bavail: 1_310_720 }; // 25 %
      expect((await syncNotifications(e, { now: minutes(t0, 10), env, statfs })).resolved).toBe(1);
      // A small disk can be half empty and still too full.
      disk = { bsize: 4096, blocks: 786_432, bavail: 393_216 }; // 3 GB, 1.5 GB free
      expect((await syncNotifications(e, { now: minutes(t0, 15), env, statfs })).reopened).toBe(1);
      const failing: StatfsFn = async () => { throw new Error("ENOENT"); };
      // An unreadable path says nothing about the disk.
      expect((await syncNotifications(e, { now: minutes(t0, 20), env, statfs: failing })).resolved).toBe(1);
    } finally { await db.close(); }
  });

  describe("telegram_webhook_lost", () => {
    const KEK = randomBytes(32).toString("base64");
    const TOKEN = "123456789:AAH-health-check-token_abcdefghijklmnop";
    const ORIGIN = "https://brain.example.test";
    const ENV: NodeJS.ProcessEnv = { ...BASE, MEMRAIN_CONNECTOR_KEK: KEK, MEMRAIN_PUBLIC_URL: ORIGIN };

    async function connectBot(e: Engine): Promise<void> {
      await saveBotToken(e, TOKEN, "health_bot", ENV);
      const s = newHookSecrets();
      await markConnected(e, s.pathHash, s.secretHash);
      clearWebhookHealth(e);
    }

    // Value: protects=the check asking Telegram at most every 15 minutes, storing only a verdict, keeping it when
    // Telegram cannot be asked, and the notification opening and clearing with it; fails_when=every reconcile calls
    // Telegram, an unanswered call clears the alert, or the stored verdict carries a URL.
    it("asks Telegram at most every 15 minutes and opens on a missing webhook", async () => {
      const db = await open();
      const e = db.storage.engine();
      try {
        await connectBot(e);
        let answer: Record<string, unknown> | null = { url: "" };
        let calls = 0;
        const fetch: FetchFn = async () => {
          calls++;
          if (answer === null) throw new Error("connect ECONNREFUSED https://api.telegram.org/bot123/getWebhookInfo");
          return Response.json({ ok: true, result: answer });
        };
        const t0 = at("2026-11-30T12:00:00Z");
        expect(await checkTelegramHook(e, { env: ENV, fetch, now: t0 })).toBe("missing");
        expect(await checkTelegramHook(e, { env: ENV, fetch, now: minutes(t0, 5) })).toBe("fresh");
        expect(calls).toBe(1);
        expect((await syncNotifications(e, { now: t0, env: ENV })).opened).toBe(1);
        expect(await openOf(e, "telegram_webhook_lost")).toEqual([{ ref: "123456789", generation: 1 }]);
        expect(await notificationSentence(e, { kind: "telegram_webhook_lost", ref: "123456789" }, "alert"))
          .toBe("Telegram is not delivering messages to Memrain: the bot has no webhook");
        // Telegram unreachable: the last verdict stands.
        answer = null;
        clearWebhookHealth(e);
        expect(await checkTelegramHook(e, { env: ENV, fetch, now: minutes(t0, 16) })).toBe("unknown");
        expect((await syncNotifications(e, { now: minutes(t0, 16), env: ENV })).resolved).toBe(0);
        // Set elsewhere, then failing deliveries with updates waiting.
        answer = { url: "https://other.example.test/hook" };
        clearWebhookHealth(e);
        expect(await checkTelegramHook(e, { env: ENV, fetch, now: minutes(t0, 32) })).toBe("elsewhere");
        const stored = await e.query<Record<string, unknown>>(`SELECT hook_state FROM telegram_bot`);
        expect(JSON.stringify(stored.rows)).not.toContain("other.example.test");
        // Reconnecting clears the verdict: the next check judges the new webhook.
        const s = newHookSecrets();
        await markConnected(e, s.pathHash, s.secretHash);
        expect((await syncNotifications(e, { now: minutes(t0, 33), env: ENV })).resolved).toBe(1);
      } finally { await db.close(); }
    });

    // Value: protects=telegram_webhook_lost never being delivered through Telegram, and doctor saying so when no
    // other channel exists; fails_when=the lost channel is asked to report its own outage, or the owner is not told
    // that the alert cannot go anywhere.
    it("never queues the alert for Telegram, and doctor says when no other channel can carry it", async () => {
      const db = await open();
      const e = db.storage.engine();
      try {
        await connectBot(e);
        await e.query(`INSERT INTO config (key, value) VALUES ($1, 'test')`, [HEALTH_BASELINE_KEY]);
        await e.query(`UPDATE telegram_bot SET hook_state = 'missing', notify = true`);
        await e.query(`INSERT INTO telegram_chats (chat_id, state, label, approved_at, link_id) VALUES (42, 'approved', '@me', now(), 'l42')`);
        await syncNotifications(e, { now: at("2026-11-30T12:00:00Z"), env: ENV, telegram: true, webhook: true });
        const [n] = await listNotifications(e);
        expect(n!.kind).toBe("telegram_webhook_lost");
        expect(n!.deliveries.map(d => d.channel_type)).toEqual(["webhook"]);
        const doctor = await checkNotifications(e, { env: ENV, now: at("2026-11-30T12:00:00Z") });
        expect(doctor.detail).toContain("the Telegram webhook is lost and no other channel is set up");
      } finally { await db.close(); }
    });
  });
});

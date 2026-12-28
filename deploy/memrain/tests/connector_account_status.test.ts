/**
 * Connector account status, as `connectors status`, doctor connector-health
 * and the Connections page read it: each account's state, last clean sync,
 * last run outcome and whether it waits on a reconnect, plus the grant-expiry
 * reading for a provider whose test-mode grants run out (Google: 7 days after
 * consent while the OAuth app is in Testing).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { accountStatusLine, runConnectors } from "../src/commands/connectors.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import {
  createAccount,
  credentialMeta,
  deleteAccount,
  listAccounts,
  markAccountSynced,
  markNeedsReconnect,
  setAccountEnabled,
  storeCredential,
} from "../src/core/connectors/accounts.ts";
import {
  grantExpiry,
  listAccountStatus,
  readAccountRun,
  recordAccountRun,
} from "../src/core/connectors/account-status.ts";
import { openNotice, resolveNotice } from "../src/core/connectors/sync-store.ts";
import { checkConnectorHealth } from "../src/core/connectors/health.ts";
import { builtinProviders } from "../src/core/connectors/providers.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { runConnectorSync } from "../src/core/connectors/sync-engine.ts";
import type { SyncRunResult } from "../src/core/connectors/sync-engine.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { listNotifications, syncNotifications } from "../src/core/notifications/store.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { migrationIdsFrom, revertLaterThan } from "./helpers/migrations.ts";

const kek = kekFromBytes(randomBytes(32));
const DAY = 86_400_000;
const HOUR = 3_600_000;
const G = Date.parse("2026-11-09T10:00:00Z");

function result(over: Partial<SyncRunResult> = {}): SyncRunResult {
  return {
    account_id: "x",
    source_id: "cal",
    status: "success",
    stop_reason: null,
    counts: {
      items: 12, pages_written: 3, pages_unchanged: 9, duplicates: 0, items_failed: 0, items_held: 0, items_skipped: 0, items_skipped_held: 0,
      deletions_seen: 0, deletions_applied: 0, deletions_held: 0, retention_deleted: 0, mirror_failures: 0,
    },
    streams: [],
    error_class: null,
    http_status: null,
    error: null,
    ...over,
  };
}

describe("grantExpiry", () => {
  const active = { provider: "google", status: "active" as const, last_success_at: null, reconnect_since: null };

  it("reads nothing for a provider without a test-mode limit or a grant time", () => {
    expect(grantExpiry({ ...active, provider: "fireflies" }, new Date(G).toISOString(), G + DAY)).toBeNull();
    expect(grantExpiry(active, null, G + DAY)).toBeNull();
  });

  it("names the expected end of a fresh Google grant, and warns from day five", () => {
    const fresh = grantExpiry(active, new Date(G).toISOString(), G + DAY)!;
    expect(fresh).toEqual({
      granted_at: "2026-11-09T10:00:00.000Z", expires_at: "2026-11-16T10:00:00.000Z", days: 7, state: "upcoming", due_soon: false,
    });
    expect(grantExpiry(active, new Date(G).toISOString(), G + 5 * DAY)!.due_soon).toBe(true);
  });

  it("stops warning once a sync succeeded well after the limit: the app is not in Testing", () => {
    const survived = { ...active, last_success_at: new Date(G + 8 * DAY).toISOString() };
    expect(grantExpiry(survived, new Date(G).toISOString(), G + 8 * DAY + HOUR)).toBeNull();
    // A day past the limit with no proof either way, it says nothing rather than guess.
    expect(grantExpiry(active, new Date(G).toISOString(), G + 9 * DAY)).toBeNull();
  });

  it("names the test-mode limit as the likely cause of a reconnect six or more days after consent", () => {
    const parked = { ...active, status: "needs_reconnect" as const, reconnect_since: new Date(G + 7 * DAY + HOUR).toISOString() };
    expect(grantExpiry(parked, new Date(G).toISOString(), G + 8 * DAY)).toMatchObject({ state: "lapsed", expires_at: "2026-11-16T10:00:00.000Z" });
    // Refused on day two: something else (a revoke) ended it.
    expect(grantExpiry({ ...parked, reconnect_since: new Date(G + 2 * DAY).toISOString() }, new Date(G).toISOString(), G + 3 * DAY)).toBeNull();
    // A clean sync after the limit proves the grant outlived it, so the limit is not the cause.
    expect(grantExpiry({ ...parked, last_success_at: new Date(G + 10 * DAY).toISOString(), reconnect_since: new Date(G + 30 * DAY).toISOString() },
      new Date(G).toISOString(), G + 31 * DAY)).toBeNull();
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`connector account status (${name})`, () => {
  async function seedAccount(e: Engine, label = "owner@example.test", provider = "google") {
    await registerSource(e, { id: "cal", kind: "calendar", pathPrefix: "calendar/" }).catch(() => undefined);
    const a = await createAccount(e, { sourceId: "cal", provider, services: ["calendar"], principalRef: "admin:operator", accountLabel: label });
    await storeCredential(e, kek, a, { access_token: "at-1", refresh_token: "rt-1" }, { scopes: ["calendar.readonly"], expiresAt: null });
    return a;
  }

  // Value: protects=an account whose sync is off is reported before Microsoft ends its unused sign-in, and a run counts as
  // use; fails_when=doctor and notifications stay green until the owner turns sync on and finds it dead.
  it("tells that an unused Microsoft sign-in ends soon, while sync is off", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await seedAccount(e, "owner@example.test", "microsoft");
      const g = await seedAccount(e, "other@example.test", "google");
      await e.query(`UPDATE connector_credentials SET created_at = $1::text::timestamptz`, [new Date(G).toISOString()]);
      const env = { MEMRAIN_ALERT_DISK_LOW: "0", MEMRAIN_ALERT_SOURCE_UNREAD: "0" };
      const open = async (now: number) => {
        await syncNotifications(e, { now: new Date(now), env });
        return (await listNotifications(e, {})).filter((n) => n.kind === "access_ending").map((n) => n.ref);
      };
      const status = async (now: number) => (await listAccountStatus(e, now)).find((x) => x.id === a.id)!;
      const ends = new Date(G + 90 * DAY).toISOString();
      expect(await open(G + 74 * DAY)).toEqual([]);
      expect((await status(G + 74 * DAY)).idle_ends_at).toBeNull();
      expect(await open(G + 76 * DAY)).toEqual([a.id]);
      expect((await status(G + 76 * DAY)).idle_ends_at).toBe(ends);
      expect(accountStatusLine(await status(G + 76 * DAY)).join("\n")).toContain("Microsoft ends a sign-in unused for 90 days");
      const health = await checkConnectorHealth(e, G + 76 * DAY);
      expect(health.status).not.toBe("ok");
      expect(health.detail).toContain(`around ${ends.slice(0, 10)}: turn sync on, or reconnect`);
      // A refused run did not use the sign-in; one that got through did, so the notice closes.
      await recordAccountRun(e, a.id, result({ status: "auth_required" }), new Date(G + 77 * DAY));
      expect(await open(G + 78 * DAY)).toEqual([a.id]);
      await recordAccountRun(e, a.id, result({ status: "partial", stop_reason: "item_cap_reached" }), new Date(G + 78 * DAY));
      expect(await open(G + 79 * DAY)).toEqual([]);
      expect(await open(G + 160 * DAY)).toEqual([a.id]);
      // A run record nothing can read counts as no run, and does not take the list down.
      for (const broken of ["not json", { status: "success", at: "yesterday" }]) {
        await e.query(`UPDATE recipe_state SET value = $1::text::jsonb WHERE key = 'last_run'`, [JSON.stringify(broken)]);
        expect((await status(G + 76 * DAY)).idle_ends_at).toBe(ends);
      }
      // Migration 263 comes and goes with the kind.
      await revertLaterThan(e, 263);
      await revertMigration(e, 263);
      expect((await e.query(`SELECT 1 FROM notifications WHERE kind = 'access_ending'`)).rows).toHaveLength(0);
      expect((await runMigrations(e)).applied.map((m) => m.id)).toEqual(migrationIdsFrom(263));
      expect(g.provider).toBe("google");
    } finally { await db.close(); }
  });

  it("records the last run of an account without a token or an address, and forgets it with the account", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await seedAccount(e);
      await recordAccountRun(e, a.id, result({ status: "partial", stop_reason: "fetch_failed", error: "calendar list failed: rate_limited", http_status: 429 }), new Date(G));
      expect(await readAccountRun(e, a.id)).toEqual({
        status: "partial", stop_reason: "fetch_failed", at: "2026-11-09T10:00:00.000Z", http_status: 429,
        error: "calendar list failed: rate_limited", items: 12, pages_written: 3, items_failed: 0,
        pages_unchanged: 9, items_held: 0, items_skipped: 0, deletions_applied: 0, deletions_held: 0,
      });
      expect(await deleteAccount(e, a.id)).toBe(true);
      expect(await readAccountRun(e, a.id)).toBeNull();
    } finally { await db.close(); }
  });

  // Value: protects=a run that found the item cap spent keeping how the last real run ended, also when that run
  // records its end at the same moment; fails_when=a failure that used up the cap is forgotten by the next run.
  it("keeps how the last run that asked the provider ended when the cap is already spent", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await seedAccount(e);
      const none = { ...result().counts, items: 0, pages_written: 0, pages_unchanged: 0 };
      const idle = result({ status: "partial", stop_reason: "item_cap_reached", counts: none });
      const after = async () => (await readAccountRun(e, a.id))?.capped_after;
      await recordAccountRun(e, a.id, idle);
      expect(await after()).toBeUndefined();
      await recordAccountRun(e, a.id, idle);
      expect(await after()).toBeUndefined();
      await recordAccountRun(e, a.id, result());
      await recordAccountRun(e, a.id, idle);
      await recordAccountRun(e, a.id, idle);
      expect(await after()).toBeNull();
      // The run that asked fails and is recorded right before the write of the one that did not.
      let raced = false;
      const racing = new Proxy(e, { get: (t, k) => k !== "query" ? Reflect.get(t, k) : async (sql: string, params?: unknown[]) => {
        if (!raced && sql.includes("INSERT INTO recipe_state")) {
          raced = true;
          await recordAccountRun(e, a.id, result({ status: "partial", stop_reason: "items_failed" }));
        }
        return t.query(sql, params);
      } });
      await recordAccountRun(racing, a.id, idle);
      expect(await after()).toBe("items_failed");
      await recordAccountRun(e, a.id, idle);
      expect(await after()).toBe("items_failed");
    } finally { await db.close(); }
  });

  it("dates a grant from its last consent: a reconnect restarts the clock, a token refresh does not", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await seedAccount(e);
      const first = (await credentialMeta(e, a.id))!.granted_at;
      await e.query(`UPDATE connector_credentials SET created_at = NOW() - INTERVAL '3 days' WHERE account_id = $1`, [a.id]);
      const backdated = (await credentialMeta(e, a.id))!.granted_at;
      expect(Date.parse(backdated)).toBeLessThan(Date.parse(first));
      await storeCredential(e, kek, a, { access_token: "at-2", refresh_token: "rt-2" }, { scopes: ["calendar.readonly"], expiresAt: null });
      expect(Date.parse((await credentialMeta(e, a.id))!.granted_at)).toBeGreaterThan(Date.parse(backdated));
    } finally { await db.close(); }
  });

  it("lists every account with its state, last clean sync, last run and whether it waits on a reconnect", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const syncing = await seedAccount(e, "owner@example.test");
      const parked = await seedAccount(e, "other@example.test");
      await setAccountEnabled(e, syncing.id, true);
      await markAccountSynced(e, syncing.id);
      await recordAccountRun(e, syncing.id, result(), new Date());
      await setAccountEnabled(e, parked.id, true);
      await markNeedsReconnect(e, parked.id, "invalid_grant");
      await openNotice(e, parked.id, "needs_reconnect", "google account for source 'cal' needs a reconnect");

      const rows = await listAccountStatus(e);
      expect(rows.map((r) => [r.account_label, r.state, r.enabled, r.needs_reconnect])).toEqual([
        ["owner@example.test", "sync on", true, false],
        ["other@example.test", "needs a reconnect", true, true],
      ]);
      const [ok, waiting] = rows;
      expect(ok!.last_success_at).not.toBeNull();
      expect(ok!.last_run).toMatchObject({ status: "success", items: 12 });
      // A fresh Google grant is inside its test-mode window.
      expect(ok!.grant_expiry).toMatchObject({ state: "upcoming", days: 7 });
      expect(waiting!.status_reason).toBe("invalid_grant");
      expect(waiting!.reconnect_since).not.toBeNull();
      expect(JSON.stringify(rows)).not.toContain("rt-1");
    } finally { await db.close(); }
  });

  it("doctor connector-health covers accounts, not only recipe runs", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      expect((await checkConnectorHealth(e)).detail).toBe("no connector account and no connector has run");
      const a = await seedAccount(e);
      await setAccountEnabled(e, a.id, true);
      await markAccountSynced(e, a.id);
      await recordAccountRun(e, a.id, result(), new Date());
      const ok = await checkConnectorHealth(e);
      expect(ok.status).toBe("ok");
      expect(ok.detail).toContain(`google/${a.id.slice(0, 8)} into cal: sync on`);
      expect(ok.detail).toContain("last run success");
      // Doctor output can reach an MCP client: no mailbox address in it.
      expect(ok.detail).not.toContain("owner@example.test");

      await markNeedsReconnect(e, a.id, "invalid_grant");
      await openNotice(e, a.id, "needs_reconnect", "google account for source 'cal' needs a reconnect");
      const warn = await checkConnectorHealth(e);
      expect(warn.status).toBe("warn");
      expect(warn.detail).toContain(`google/${a.id.slice(0, 8)} into cal: needs a reconnect`);
      // One line for the account, not one more for its notice.
      expect(warn.detail.match(/needs a reconnect/g)).toHaveLength(1);
    } finally { await db.close(); }
  });

  it("shows an account of any provider with its services and what its last run stored, held and deleted", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "mail/" });
      const a = await createAccount(e, { sourceId: "mail", provider: "microsoft", services: ["mail", "calendar"], principalRef: "admin:operator", accountLabel: "owner@example.test" });
      await storeCredential(e, kek, a, { access_token: "at-ms", refresh_token: "rt-ms" }, { scopes: ["Mail.Read"], expiresAt: null });
      await setAccountEnabled(e, a.id, true);
      await markAccountSynced(e, a.id);
      await recordAccountRun(e, a.id, result({
        status: "partial", stop_reason: "items_failed",
        counts: { ...result().counts, items: 12, pages_written: 3, pages_unchanged: 6, items_failed: 1, items_held: 2, deletions_applied: 1, deletions_held: 4 },
      }), new Date());

      const [row] = await listAccountStatus(e);
      expect(row).toMatchObject({ provider: "microsoft", services: ["mail", "calendar"], state: "sync on", grant_expiry: null });
      expect(row!.last_run).toMatchObject({ items: 12, pages_written: 3, pages_unchanged: 6, items_failed: 1, items_held: 2, deletions_applied: 1, deletions_held: 4 });

      const line = accountStatusLine(row!).join("\n");
      expect(line).toContain(`microsoft owner@example.test (${a.id.slice(0, 8)}) into mail: sync on`);
      expect(line).toContain("services mail, calendar");
      expect(line).toContain("12 items, 3 written, 6 unchanged, 1 failed, 2 held, 1 deletion(s) applied, 4 held back from deletion");
      // No other provider's grant rules leak onto it.
      expect(line).not.toContain("Google");

      const doctor = await checkConnectorHealth(e);
      expect(doctor.detail).toContain(`microsoft/${a.id.slice(0, 8)} into mail: sync on`);
      expect(doctor.detail).toContain("12 items, 3 written, 6 unchanged, 1 failed, 2 held");
      expect(doctor.detail).not.toContain("owner@example.test");
      expect(doctor.detail).not.toContain("Google");
    } finally { await db.close(); }
  });

  it("reads a run recorded before the held and deletion counts were kept", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await seedAccount(e);
      await e.query(`INSERT INTO recipe_state (recipe_id, key, value) VALUES ($1, 'last_run', $2::jsonb)`, [
        `connector-account:${a.id}`,
        JSON.stringify({ status: "success", stop_reason: null, at: new Date(G).toISOString(), http_status: null, error: null, items: 5, pages_written: 2, items_failed: 0 }),
      ]);
      const [row] = await listAccountStatus(e);
      expect(accountStatusLine(row!)[0]).toContain("5 items, 2 written");
      expect(accountStatusLine(row!)[0]).not.toContain("undefined");
    } finally { await db.close(); }
  });

  it("doctor still names the healthy accounts while another one warns", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const ok = await seedAccount(e, "owner@example.test");
      const parked = await seedAccount(e, "other@example.test");
      await setAccountEnabled(e, ok.id, true);
      await markAccountSynced(e, ok.id);
      await markNeedsReconnect(e, parked.id, "invalid_grant");
      const r = await checkConnectorHealth(e);
      expect(r.status).toBe("warn");
      expect(r.detail).toContain(`google/${parked.id.slice(0, 8)} into cal: needs a reconnect`);
      expect(r.detail).toContain(`google/${ok.id.slice(0, 8)} into cal: sync on`);
      // The problem comes first.
      expect(r.detail.indexOf(parked.id.slice(0, 8))).toBeLessThan(r.detail.indexOf(ok.id.slice(0, 8)));
    } finally { await db.close(); }
  });

  it("doctor warns from day five of a Google test-mode grant, and names the limit when it lapses", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await seedAccount(e);
      await setAccountEnabled(e, a.id, true);
      await markAccountSynced(e, a.id);
      await e.query(`UPDATE connector_credentials SET created_at = NOW() - INTERVAL '5 days 2 hours' WHERE account_id = $1`, [a.id]);
      await e.query(`UPDATE connector_accounts SET last_success_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [a.id]);
      const soon = await checkConnectorHealth(e);
      expect(soon.status).toBe("warn");
      expect(soon.detail).toContain("Google ends a Testing-mode grant 7 days after consent");

      await e.query(`UPDATE connector_credentials SET created_at = NOW() - INTERVAL '7 days 1 hour' WHERE account_id = $1`, [a.id]);
      await markNeedsReconnect(e, a.id, "invalid_grant");
      const lapsed = await checkConnectorHealth(e);
      expect(lapsed.detail).toContain("needs a reconnect");
      expect(lapsed.detail).toContain("likely the 7-day Testing-mode limit");
    } finally { await db.close(); }
  });

  // Value: protects=a published app's fresh grant is not dated as a Testing one; fails_when=the reading goes back to
  // one account's own grant, or forgets the proof when the proving account goes; why_new=the other cases read one account;
  // seam=none
  describe("a grant of the same app that outlived the limit", () => {
    const APP = "app-1.example.test";
    const at = (iso: string) => Date.parse(iso);

    async function seedGrant(e: Engine, label: string, consent: string, over: { app?: string | null; lastSuccess?: string } = {}) {
      const a = await seedAccount(e, label);
      const app = over.app === undefined ? APP : over.app;
      await e.query(
        `UPDATE connector_accounts SET enabled = true, last_success_at = $2::timestamptz, config = $3::text::jsonb WHERE id = $1`,
        [a.id, over.lastSuccess ?? null, JSON.stringify(app === null ? {} : { oauth_client_id: app })],
      );
      await e.query(`UPDATE connector_credentials SET created_at = $2::timestamptz WHERE account_id = $1`, [a.id, consent]);
      return a;
    }
    /** A sync that found the grant refused, as the engine and the runtime record it. */
    async function refused(e: Engine, id: string, when: string) {
      await markNeedsReconnect(e, id, "invalid_grant");
      await openNotice(e, id, "needs_reconnect", "google account for source 'cal' needs a reconnect", new Date(when));
      await recordAccountRun(e, id, result({ status: "auth_required", stop_reason: "needs_reconnect", http_status: 400 }), new Date(when));
    }
    async function reconnected(e: Engine, id: string, consent: string, lastSuccess: string) {
      await resolveNotice(e, id, "needs_reconnect");
      await e.query(`UPDATE connector_accounts SET status = 'active', status_reason = NULL, last_success_at = $2::timestamptz WHERE id = $1`, [id, lastSuccess]);
      await e.query(`UPDATE connector_credentials SET created_at = $2::timestamptz WHERE account_id = $1`, [id, consent]);
    }
    const reading = async (e: Engine, id: string, now: string) => (await listAccountStatus(e, at(now))).find((r) => r.id === id)!.grant_expiry;

    it("clears later grants of that app and keeps the reading of an earlier one", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        const NOW = "2026-12-23T09:00:00Z";
        // Consented before the app was published, and refused seven days later.
        const drive = await seedGrant(e, "drive@example.test", "2026-12-07T14:30:00Z", { lastSuccess: "2026-12-14T14:00:00Z" });
        await refused(e, drive.id, "2026-12-14T15:00:00Z");
        // Consented after it, and still syncing.
        const mail = await seedGrant(e, "mail@example.test", "2026-12-07T15:44:00Z", { lastSuccess: "2026-12-23T08:00:00Z" });
        await seedGrant(e, "calendar@example.test", "2026-12-07T15:44:00Z", { lastSuccess: "2026-12-23T08:00:00Z" });
        expect(await reading(e, drive.id, NOW)).toMatchObject({ state: "lapsed", expires_at: "2026-12-14T14:30:00.000Z" });
        expect(await reading(e, mail.id, NOW)).toBeNull();

        // Drive is connected again, on the published app.
        await reconnected(e, drive.id, "2026-12-20T10:00:00Z", "2026-12-23T08:00:00Z");
        expect(await reading(e, drive.id, NOW)).toBeNull();
        expect(await reading(e, drive.id, "2026-12-25T12:00:00Z")).toBeNull();
        // One page of the list reads the proof of an account that is not on it.
        const page = (await listAccounts(e)).filter((a) => a.id === drive.id);
        expect((await listAccountStatus(e, at(NOW), page)).map((r) => r.grant_expiry)).toEqual([null]);
      } finally { await db.close(); }
    });

    it("explains a real lapse whatever the app proved, and warns again until a later grant outlives the limit", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        // A person inside the organization that trusts the app: this grant keeps working.
        const inside = await seedGrant(e, "inside@example.test", "2026-12-07T15:44:00Z", { lastSuccess: "2026-12-23T08:00:00Z" });
        await recordAccountRun(e, inside.id, result(), new Date("2026-12-23T08:00:00Z"));
        // One outside it: silent up to the end, then refused at seven days.
        const outside = await seedGrant(e, "outside@example.test", "2026-12-20T10:00:00Z", { lastSuccess: "2026-12-27T09:00:00Z" });
        expect(await reading(e, outside.id, "2026-12-25T12:00:00Z")).toBeNull();
        await refused(e, outside.id, "2026-12-27T11:00:00Z");
        expect(await reading(e, outside.id, "2026-12-27T12:00:00Z")).toMatchObject({ state: "lapsed", expires_at: "2026-12-27T10:00:00.000Z" });

        // The grant that keeps working proves nothing more, however often it syncs.
        await reconnected(e, outside.id, "2026-12-28T10:00:00Z", "2027-01-02T09:00:00Z");
        await e.query(`UPDATE connector_accounts SET last_success_at = '2027-01-02T09:00:00Z' WHERE id = $1`, [inside.id]);
        await recordAccountRun(e, inside.id, result(), new Date("2027-01-02T09:00:00Z"));
        expect(await reading(e, inside.id, "2027-01-02T12:00:00Z")).toBeNull();
        expect(await reading(e, outside.id, "2027-01-02T12:00:00Z")).toMatchObject({ state: "upcoming", due_soon: true });

        // Only a grant issued after the lapse does, and that proof is kept over the older grant's next run.
        await e.query(`UPDATE connector_accounts SET last_success_at = '2027-01-05T09:00:00Z' WHERE id = ANY($1::uuid[])`, [[inside.id, outside.id]]);
        await recordAccountRun(e, outside.id, result(), new Date("2027-01-05T09:00:00Z"));
        await recordAccountRun(e, inside.id, result(), new Date("2027-01-05T09:00:00Z"));
        await deleteAccount(e, outside.id);
        const next = await seedGrant(e, "next@example.test", "2027-01-05T10:00:00Z");
        expect(await reading(e, next.id, "2027-01-10T12:00:00Z")).toBeNull();
      } finally { await db.close(); }
    });

    it("keeps the proof when a grant is refused early, or after it outlived the limit itself", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        await seedGrant(e, "mail@example.test", "2026-12-07T15:44:00Z", { lastSuccess: "2026-12-23T08:00:00Z" });
        const early = await seedGrant(e, "early@example.test", "2026-12-20T10:00:00Z", { lastSuccess: "2026-12-22T09:00:00Z" });
        await refused(e, early.id, "2026-12-22T11:00:00Z");
        const late = await seedGrant(e, "late@example.test", "2026-12-08T10:00:00Z", { lastSuccess: "2026-12-22T09:00:00Z" });
        await refused(e, late.id, "2026-12-22T11:00:00Z");
        // Out of sync for weeks and found refused then: that says nothing about the seven days.
        const idle = await seedGrant(e, "idle@example.test", "2026-12-08T10:00:00Z", { lastSuccess: "2026-12-08T11:00:00Z" });
        await refused(e, idle.id, "2026-12-22T11:00:00Z");
        const fresh = await seedGrant(e, "fresh@example.test", "2026-12-20T10:00:00Z");
        for (const a of [early, late, idle, fresh]) expect(await reading(e, a.id, "2026-12-25T12:00:00Z")).toBeNull();
      } finally { await db.close(); }
    });

    it("says nothing about another app, or an account that never stored its app", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        await seedGrant(e, "mail@example.test", "2026-12-07T15:44:00Z", { lastSuccess: "2026-12-23T08:00:00Z" });
        await seedGrant(e, "old@example.test", "2026-12-01T10:00:00Z", { app: null, lastSuccess: "2026-12-23T08:00:00Z" });
        const other = await seedGrant(e, "other@example.test", "2026-12-20T10:00:00Z", { app: "app-2.example.test" });
        const unknown = await seedGrant(e, "unknown@example.test", "2026-12-20T10:00:00Z", { app: null });
        for (const a of [other, unknown]) {
          expect(await reading(e, a.id, "2026-12-25T12:00:00Z")).toMatchObject({ state: "upcoming", due_soon: true });
        }
      } finally { await db.close(); }
    });

    it("keeps the proof after the account that gave it is reconnected or deleted", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        const mail = await seedGrant(e, "mail@example.test", "2026-12-07T15:44:00Z", { lastSuccess: "2026-12-23T08:00:00Z" });
        await recordAccountRun(e, mail.id, result(), new Date("2026-12-23T08:00:00Z"));
        // Reconnected: its own grant is new, and nothing else has outlived the limit.
        await e.query(`UPDATE connector_credentials SET created_at = '2026-12-23T09:00:00Z' WHERE account_id = $1`, [mail.id]);
        expect(await reading(e, mail.id, "2026-12-28T10:00:00Z")).toBeNull();
        // A later proof does not move the earliest one.
        await e.query(`UPDATE connector_accounts SET last_success_at = '2027-01-10T08:00:00Z' WHERE id = $1`, [mail.id]);
        await recordAccountRun(e, mail.id, result(), new Date("2027-01-10T08:00:00Z"));
        await deleteAccount(e, mail.id);
        const drive = await seedGrant(e, "drive@example.test", "2026-12-20T10:00:00Z");
        expect(await reading(e, drive.id, "2026-12-25T12:00:00Z")).toBeNull();
        const other = await seedGrant(e, "other@example.test", "2026-12-20T10:00:00Z", { app: "app-2.example.test" });
        expect(await reading(e, other.id, "2026-12-25T12:00:00Z")).toMatchObject({ state: "upcoming" });
      } finally { await db.close(); }
    });

    it("keeps doctor and the CLI line quiet too", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
        await seedGrant(e, "mail@example.test", ago(16), { lastSuccess: ago(0) });
        const drive = await seedGrant(e, "drive@example.test", ago(5.5), { lastSuccess: ago(0) });
        const doctor = await checkConnectorHealth(e);
        expect(doctor.status).toBe("ok");
        expect(doctor.detail).not.toContain("Testing");
        const row = (await listAccountStatus(e)).find((r) => r.id === drive.id)!;
        expect(accountStatusLine(row).join("\n")).not.toContain("Testing");
      } finally { await db.close(); }
    });
  });

  it("records a run stopped by the account's cap, so status does not keep showing the last good run", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await seedAccount(e);
      await setAccountEnabled(e, a.id, true);
      await recordAccountRun(e, a.id, result(), new Date(G));
      await e.query(`UPDATE connector_accounts SET spend_cap_usd_daily = 0 WHERE id = $1`, [a.id]);
      const rt = connectorRuntime(db.storage, { kek, providers: builtinProviders(), env: { MEMRAIN_CONNECTORS_ENABLED: "1" } });
      const account = (await rt.loadAccount(a.id))!;
      const r = await runConnectorSync(db.storage, account, rt.depsFor(account));
      expect(r).toMatchObject({ status: "partial", stop_reason: "cap_reached" });
      expect(await readAccountRun(e, a.id)).toMatchObject({ status: "partial", stop_reason: "cap_reached" });
    } finally { await db.close(); }
  });

  it("the production runtime records every account run it reports", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const a = await seedAccount(e);
      const rt = connectorRuntime(db.storage, { kek, providers: builtinProviders(), env: { MEMRAIN_CONNECTORS_ENABLED: "1" } });
      const account = (await rt.loadAccount(a.id))!;
      const gateway = rt.depsFor(account).accounts;
      expect(gateway.recordRun).toBeDefined();
      await gateway.recordRun!(a.id, result({ status: "nothing_new", counts: { ...result().counts, items: 0 } }));
      expect(await readAccountRun(e, a.id)).toMatchObject({ status: "nothing_new", items: 0 });
      await gateway.recordRun!(a.id, result({ status: "auth_required", stop_reason: "needs_reconnect", http_status: 400 }));
      expect(await readAccountRun(e, a.id)).toMatchObject({ status: "auth_required", stop_reason: "needs_reconnect", http_status: 400 });
    } finally { await db.close(); }
  });
});

describe("memrain connectors status", () => {
  const cliTmp = mkdtempSync(join(tmpdir(), "memrain-connectors-status-"));
  const cfgPath = join(cliTmp, "config.json");
  let log: ReturnType<typeof spyOn>;
  let accountId = "";

  beforeAll(async () => {
    writeFileSync(cfgPath, JSON.stringify({
      database: { type: "pglite", path: join(cliTmp, "brain.pglite") },
      embedding: { provider: "bedrock-titan", model: "amazon.titan-embed-text-v2:0", region: "eu-west-1" },
      storage: {},
    }));
    const s = new Storage(JSON.parse(readFileSync(cfgPath, "utf-8")));
    await s.init();
    try {
      const e = s.engine();
      await registerSource(e, { id: "me-calendar", kind: "calendar", pathPrefix: "calendar/" });
      const a = await createAccount(e, { sourceId: "me-calendar", provider: "google", services: ["calendar"], principalRef: "admin:operator", accountLabel: "owner@example.test" });
      await storeCredential(e, kek, a, { access_token: "at-cli", refresh_token: "rt-cli" }, { scopes: ["calendar.readonly"], expiresAt: null });
      await setAccountEnabled(e, a.id, true);
      await markAccountSynced(e, a.id);
      await recordAccountRun(e, a.id, result({ counts: { ...result().counts, items: 49, pages_written: 49 } }), new Date());
      accountId = a.id;
    } finally {
      await s.close();
    }
  });
  beforeEach(() => { log = spyOn(console, "log").mockImplementation(() => {}); });
  afterEach(() => log.mockRestore());
  afterAll(() => rmSync(cliTmp, { recursive: true, force: true }));

  const printed = () => log.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");

  it("lists syncing accounts instead of saying no connector has run", async () => {
    expect(await runConnectors({ sub: "status", configPath: cfgPath })).toBe(0);
    const out = printed();
    expect(out).not.toContain("no connector has run");
    expect(out).toContain(`google owner@example.test (${accountId.slice(0, 8)}) into me-calendar: sync on`);
    expect(out).toContain("last run success");
    expect(out).toContain("49 items, 49 written");
    expect(out).toContain("Testing");
    expect(out).not.toContain("rt-cli");
    // "sync on" is the account's switch; the first line says whether anything can run at all.
    expect(out.split("\n")[0]).toMatch(/^connectors: (on|off \(.+\))$/);
  });

  it("puts the accounts in the JSON next to the recipe connectors", async () => {
    expect(await runConnectors({ sub: "status", json: true, configPath: cfgPath })).toBe(0);
    const body = JSON.parse(String(log.mock.calls.at(-1)![0])) as { ok: boolean; connectors: unknown[]; accounts: Array<Record<string, unknown>> };
    expect(body.ok).toBe(true);
    expect(body.connectors).toEqual([]);
    expect(body.accounts).toHaveLength(1);
    expect(body.accounts[0]).toMatchObject({
      id: accountId, provider: "google", source_id: "me-calendar", state: "sync on", enabled: true, needs_reconnect: false,
      last_run: { status: "success", items: 49 }, grant_expiry: { state: "upcoming", days: 7 },
    });
    expect(body.accounts[0]!.last_success_at).not.toBeNull();
  });
});

/**
 * Notification channels (core/notifications/channels.ts, delivery.ts,
 * migration 207): Slack and Teams URLs checked against their hosts, sealed in
 * the vault and never shown or logged; each channel's deliveries retried on
 * their own; a recovery message only where the incident was delivered; and
 * the webhook and Telegram states carried across the migration.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { runMigrationsSwitched } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { openNotice, resolveNotice } from "../src/core/connectors/sync-store.ts";
import { revertMigration, runMigrations } from "../src/core/migrate.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { rotateKek } from "../src/core/connectors/vault-rotate.ts";
import { HEALTH_BASELINE_KEY, listNotifications, syncNotifications } from "../src/core/notifications/store.ts";
import {
  addChannel,
  ChannelError,
  checkChannelUrl,
  deliverPendingChat,
  listChannels,
  updateChannel,
  type ChatTransport,
  type PinnedRequest,
} from "../src/core/notifications/channels.ts";
import { runNotifications } from "../src/core/notifications/job.ts";
import { handleAdminNotifications } from "../src/http/admin-notifications.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60000);

const KEY = randomBytes(32);
const ENV: NodeJS.ProcessEnv = { MEMRAIN_CONNECTOR_KEK: KEY.toString("base64"), MEMRAIN_ALERT_DISK_LOW: "0", MEMRAIN_PUBLIC_URL: "https://brain.example.test" };
const SLACK = "https://hooks.slack.com/services/T0001AAAA/B0002BBBB/abcdefSECRETslack123";
const TEAMS = "https://prod-27.westeurope.logic.azure.com/workflows/0123456789abcdef0123456789abcdef/triggers/manual/paths/invoke?api-version=2016-06-01&sp=%2Ftriggers%2Fmanual%2Frun&sv=1.0&sig=SECRETteamsSIG";
const ACCOUNT = "77777777-7777-4777-8777-77777777777a";
const PUBLIC = async () => [{ address: "203.0.113.10", family: 4 }];

describe("checkChannelUrl", () => {
  // Value: protects=a channel URL only ever reaching Slack's or Teams' webhook hosts over https, in their shape;
  // fails_when=a look-alike host, http, credentials, a port, a fragment or extra query slips through.
  it("accepts the real webhook shapes and refuses anything else", () => {
    expect("url" in checkChannelUrl("slack", SLACK)).toBe(true);
    expect("url" in checkChannelUrl("teams", TEAMS)).toBe(true);
    expect("url" in checkChannelUrl("teams", "https://contoso.webhook.office.com/webhookb2/abc-123@def/IncomingWebhook/xyz/456")).toBe(true);
    const refused: Array<["slack" | "teams", string]> = [
      ["slack", SLACK.replace("https:", "http:")],
      ["slack", SLACK.replace("hooks.slack.com", "hooks.slack.com.evil.test")],
      ["slack", SLACK.replace("hooks.slack.com", "evilhooks.slack.com")],
      ["slack", SLACK.replace("https://", "https://user:pw@")],
      ["slack", SLACK.replace("hooks.slack.com", "hooks.slack.com:8443")],
      ["slack", `${SLACK}?x=1`],
      ["slack", `${SLACK}#frag`],
      ["slack", "https://hooks.slack.com/api/chat.postMessage"],
      ["slack", TEAMS],
      ["teams", SLACK],
      ["teams", "https://contoso.webhook.office.com.evil.test/webhookb2/abc-123@def/IncomingWebhook/xyz"],
      ["teams", "https://a.b.c.logic.azure.com/workflows/0123456789abcdef/triggers/manual/paths/invoke?sig=x"],
      ["teams", TEAMS.replace("&sig=SECRETteamsSIG", "")],
      ["teams", `${TEAMS}&redirect=https://evil.test`],
      ["teams", "https://10.0.0.1/webhookb2/abcdefghijk"],
      ["teams", "not a url"],
    ];
    for (const [type, url] of refused) {
      const r = checkChannelUrl(type, url);
      expect("reason" in r).toBe(true);
      if ("reason" in r) expect(r.reason).not.toContain("SECRET");
    }
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`notification channels (${name})`, () => {
  let logged: string[] = [];
  const spies: Array<{ mockRestore(): void }> = [];
  beforeEach(() => {
    logged = [];
    for (const level of ["log", "warn", "error", "info"] as const) {
      spies.push(spyOn(console, level).mockImplementation((...a: unknown[]) => { logged.push(a.map(String).join(" ")); }));
    }
  });
  afterEach(() => {
    for (const s of spies.splice(0)) s.mockRestore();
    // Nothing a channel did may have put its URL in a log line.
    expect(logged.join("\n")).not.toContain("SECRET");
  });

  async function seed(e: Engine): Promise<void> {
    // The health checks have run before: what they find from here on is news, not baseline.
    await e.query(`INSERT INTO config (key, value) VALUES ($1, 'test') ON CONFLICT DO NOTHING`, [HEALTH_BASELINE_KEY]);
    await registerSource(e, { id: "acme", kind: "other", pathPrefix: "acme/" });
    await e.query(
      `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, 'acme', 'test', 'admin:operator', 'o@example.test')`,
      [ACCOUNT],
    );
  }

  /** Add a channel and let one reconcile baseline it, as the admin's next read would. */
  async function addLive(e: Engine, input: Parameters<typeof addChannel>[1], env: NodeJS.ProcessEnv = ENV): Promise<number> {
    const id = await addChannel(e, input, env);
    await syncNotifications(e, { chat: true, env });
    return id;
  }

  function recorder(status: (req: PinnedRequest) => number = () => 200): { transport: ChatTransport; sent: PinnedRequest[] } {
    const sent: PinnedRequest[] = [];
    return { sent, transport: async (req) => { sent.push(req); return status(req); } };
  }

  // Value: protects=the URL sealed in the vault, bound to its row, and never returned by a listing or the admin
  // API; fails_when=the URL is stored in the clear, a sealed URL moved to another row still opens, or a listing
  // or an error echoes it.
  it("seals the URL, never returns it, and refuses one moved to another row", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const slack = await addLive(e, { type: "slack", url: SLACK, label: "Ops" }, ENV);
      const teams = await addLive(e, { type: "teams", url: TEAMS }, ENV);
      const raw = await e.query<Record<string, unknown>>(`SELECT * FROM notification_channels`);
      expect(JSON.stringify(raw.rows)).not.toContain("SECRET");
      expect(raw.rows.find(r => Number(r.id) === slack)).toMatchObject({ url_host: "hooks.slack.com", label: "Ops", kinds: "all", recovery: true });
      expect(JSON.stringify(await listChannels(e))).not.toContain("SECRET");

      const req = new Request("https://brain.example.test/admin/api/notifications/channels");
      const res = (await handleAdminNotifications(req, new URL(req.url), e))!;
      expect(res.status).toBe(200);
      expect(await res.text()).not.toContain("SECRET");
      const bad = new Request("https://brain.example.test/admin/api/notifications/channels", {
        method: "POST", body: JSON.stringify({ type: "slack", url: SLACK.replace("hooks.slack.com", "evil.test") }),
      });
      const refused = (await handleAdminNotifications(bad, new URL(bad.url), e))!;
      expect(refused.status).toBe(400);
      expect(await refused.text()).not.toContain("SECRET");

      // The Teams ciphertext copied onto the Slack row fails its AAD: nothing is sent.
      await e.query(
        `UPDATE notification_channels SET nonce = t.nonce, ciphertext = t.ciphertext
           FROM (SELECT nonce, ciphertext FROM notification_channels WHERE id = $2) t WHERE notification_channels.id = $1`,
        [slack, teams],
      );
      await seed(e);
      await openNotice(e, ACCOUNT, "needs_reconnect", "expired");
      await syncNotifications(e, { chat: true, env: ENV });
      const rec = recorder();
      const out = await deliverPendingChat(e, { env: ENV, transport: rec.transport, lookup: PUBLIC });
      expect(out[slack]).toEqual({ delivered: 0, retried: 1, failed: 0 });
      expect(rec.sent.map(r => r.url.hostname)).toEqual(["prod-27.westeurope.logic.azure.com"]);
      const err = await e.query<{ error: string }>(`SELECT error FROM notification_deliveries WHERE channel_id = $1`, [slack]);
      expect(err.rows[0]!.error).toBe("vault_unreadable");
    } finally { await db.close(); }
  });

  // Value: protects=a channel needing the connector key; fails_when=the URL is stored without the vault.
  it("refuses a channel without the connector key", async () => {
    const db = await open();
    try {
      await expect(addChannel(db.storage.engine(), { type: "slack", url: SLACK }, {})).rejects.toBeInstanceOf(ChannelError);
      expect((await listChannels(db.storage.engine())).map(c => c.type)).toEqual(["webhook", "telegram"]);
    } finally { await db.close(); }
  });

  // Value: protects=the payload each service expects, the link and no problem text, sent to the address the host
  // resolved to and was checked as, and a private answer refused before any connection; fails_when=Teams gets a
  // Slack body, the detail leaks, or a rebinding name reaches a private address.
  it("sends Slack text and a Teams card to the checked address only", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seed(e);
      const slack = await addLive(e, { type: "slack", url: SLACK }, ENV);
      const teams = await addLive(e, { type: "teams", url: TEAMS }, ENV);
      await openNotice(e, ACCOUNT, "needs_reconnect", "invalid_grant for o@example.test");
      await syncNotifications(e, { chat: true, env: ENV });
      const rec = recorder();
      const out = await deliverPendingChat(e, { env: ENV, transport: rec.transport, lookup: PUBLIC });
      expect(out).toEqual({ [slack]: { delivered: 1, retried: 0, failed: 0 }, [teams]: { delivered: 1, retried: 0, failed: 0 } });
      const [s, t] = rec.sent;
      const id = (await listNotifications(e))[0]!.id;
      const text = `Memrain: A connector needs to be reconnected.\nhttps://brain.example.test/admin#notifications/${id}`;
      expect(JSON.parse(s!.body)).toEqual({ text });
      expect(s!.address).toBe("203.0.113.10");
      expect(s!.url.toString()).toBe(SLACK);
      const card = JSON.parse(t!.body) as { type: string; attachments: Array<{ contentType: string; content: { type: string; body: Array<{ text: string }> } }> };
      expect(card.type).toBe("message");
      expect(card.attachments[0]!.contentType).toBe("application/vnd.microsoft.card.adaptive");
      expect(card.attachments[0]!.content.type).toBe("AdaptiveCard");
      expect(card.attachments[0]!.content.body[0]!.text).toBe(text);
      expect(rec.sent.map(r => r.body).join("")).not.toContain("invalid_grant");

      await resolveNotice(e, ACCOUNT, "needs_reconnect");
      await syncNotifications(e, { chat: true, env: ENV });
      await openNotice(e, ACCOUNT, "items_held", "1 held");
      await syncNotifications(e, { chat: true, env: ENV });
      const priv = recorder();
      const rebinding = async () => [{ address: "203.0.113.10", family: 4 }, { address: "10.0.0.5", family: 4 }];
      await deliverPendingChat(e, { env: ENV, transport: priv.transport, lookup: rebinding });
      // Only recovery messages from the first notification and nothing for the new one went out.
      expect(priv.sent).toEqual([]);
      const errors = await e.query<{ error: string }>(`SELECT DISTINCT error FROM notification_deliveries WHERE error IS NOT NULL`);
      expect(errors.rows.map(r => r.error)).toEqual(["private_address"]);
    } finally { await db.close(); }
  });

  // Value: protects=each channel leasing, retrying and failing on its own, and a redirect counted as a failure;
  // fails_when=one channel's failure marks another, or a 3xx is treated as delivered.
  it("retries each channel on its own and never follows a redirect", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seed(e);
      const slack = await addLive(e, { type: "slack", url: SLACK }, ENV);
      const teams = await addLive(e, { type: "teams", url: TEAMS }, ENV);
      await openNotice(e, ACCOUNT, "items_held", "1 held");
      const t0 = new Date("2026-11-30T12:00:00Z");
      await syncNotifications(e, { chat: true, env: ENV, now: t0 });
      const flaky = recorder(req => (req.url.hostname === "hooks.slack.com" ? 200 : 302));
      const first = await deliverPendingChat(e, { env: ENV, transport: flaky.transport, lookup: PUBLIC, now: t0 });
      expect(first[slack]).toEqual({ delivered: 1, retried: 0, failed: 0 });
      expect(first[teams]).toEqual({ delivered: 0, retried: 1, failed: 0 });
      const rows = await e.query<{ channel_id: number | string; state: string; attempts: number; error: string | null }>(
        `SELECT channel_id, state, attempts, error FROM notification_deliveries ORDER BY channel_id`,
      );
      expect(rows.rows.map(r => [Number(r.channel_id), r.state, r.attempts, r.error])).toEqual([[slack, "delivered", 1, null], [teams, "pending", 1, "http_302"]]);
      // Not due yet; then due, and Slack is not sent again.
      expect((await deliverPendingChat(e, { env: ENV, transport: flaky.transport, lookup: PUBLIC, now: new Date(t0.getTime() + 60_000) }))[teams])
        .toEqual({ delivered: 0, retried: 0, failed: 0 });
      const ok = recorder();
      const later = await deliverPendingChat(e, { env: ENV, transport: ok.transport, lookup: PUBLIC, now: new Date(t0.getTime() + 5 * 60_000 + 1) });
      expect(later[teams]).toEqual({ delivered: 1, retried: 0, failed: 0 });
      expect(ok.sent.map(r => r.url.hostname)).toEqual(["prod-27.westeurope.logic.azure.com"]);
    } finally { await db.close(); }
  });

  // Value: protects=a recovery message going only to a channel that got the alert and has recovery on, sent once,
  // and a relapse not re-paging a channel that was never told it was fixed; fails_when="works again" reaches a
  // channel that never heard of the problem, or every relapse pages again.
  it("sends a recovery only where the incident was delivered", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seed(e);
      const told = await addLive(e, { type: "slack", url: SLACK, label: "told" }, ENV);
      const silent = await addLive(e, { type: "slack", url: SLACK.replace("abcdef", "ghijkl"), label: "no-recovery", recovery: false }, ENV);
      const never = await addLive(e, { type: "teams", url: TEAMS, label: "down" }, ENV);
      await openNotice(e, ACCOUNT, "needs_reconnect", "expired");
      const t0 = new Date("2026-11-30T12:00:00Z");
      await syncNotifications(e, { chat: true, env: ENV, now: t0 });
      const teamsDown = recorder(req => (req.url.hostname.endsWith("logic.azure.com") ? 500 : 200));
      await deliverPendingChat(e, { env: ENV, transport: teamsDown.transport, lookup: PUBLIC, now: t0 });

      await resolveNotice(e, ACCOUNT, "needs_reconnect");
      const t1 = new Date(t0.getTime() + 10 * 60_000);
      await syncNotifications(e, { chat: true, env: ENV, now: t1 });
      const rec = recorder();
      const out = await deliverPendingChat(e, { env: ENV, transport: rec.transport, lookup: PUBLIC, now: t1 });
      expect(out[told]).toEqual({ delivered: 1, retried: 0, failed: 0 });
      expect(out[silent]).toEqual({ delivered: 0, retried: 0, failed: 0 });
      expect(out[never]).toEqual({ delivered: 0, retried: 0, failed: 0 });
      expect(rec.sent.map(r => (JSON.parse(r.body) as { text: string }).text.split("\n")[0])).toEqual(["Memrain: The connector is connected again."]);
      expect((await deliverPendingChat(e, { env: ENV, transport: rec.transport, lookup: PUBLIC, now: t1 }))[told]).toEqual({ delivered: 0, retried: 0, failed: 0 });

      // Back within the hour: the channel told it was fixed hears again; the one never told it was fixed does not.
      await openNotice(e, ACCOUNT, "needs_reconnect", "expired again");
      const t2 = new Date(t1.getTime() + 10 * 60_000);
      expect((await syncNotifications(e, { chat: true, env: ENV, now: t2 })).reopened).toBe(1);
      const again = recorder();
      const relapse = await deliverPendingChat(e, { env: ENV, transport: again.transport, lookup: PUBLIC, now: t2 });
      expect(relapse[told]).toEqual({ delivered: 1, retried: 0, failed: 0 });
      expect(relapse[silent]).toEqual({ delivered: 0, retried: 0, failed: 0 });
      expect(relapse[never]).toEqual({ delivered: 1, retried: 0, failed: 0 });
    } finally { await db.close(); }
  });

  // Value: protects=a channel narrowed to health alerts dropping what it no longer carries and getting only health
  // kinds afterwards; fails_when=a narrowed channel still sends a reconnect notice.
  it("narrows a channel to health alerts", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seed(e);
      const slack = await addLive(e, { type: "slack", url: SLACK }, ENV);
      await openNotice(e, ACCOUNT, "needs_reconnect", "expired");
      await syncNotifications(e, { chat: true, env: ENV });
      expect(await updateChannel(e, slack, { kinds: "health" })).toBe(true);
      const d = await e.query<{ state: string; error: string }>(`SELECT state, error FROM notification_deliveries`);
      expect(d.rows).toEqual([{ state: "cancelled", error: "filtered" }]);
      for (let i = 0; i < 11; i++) {
        await e.query(`INSERT INTO jobs (id, kind, status, finished_at) VALUES ($1, 'page_mirror', 'failed', now())`, [`f${i}`]);
      }
      await syncNotifications(e, { chat: true, env: ENV });
      const kinds = await e.query<{ kind: string; state: string }>(
        `SELECT n.kind, d.state FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id ORDER BY n.kind`,
      );
      expect(kinds.rows).toEqual([{ kind: "jobs_failing", state: "pending" }, { kind: "needs_reconnect", state: "cancelled" }]);
    } finally { await db.close(); }
  });

  // Value: protects=key rotation resealing channel URLs so they still open; fails_when=a rotation leaves a channel
  // sealed under the retired key and its alerts fail.
  it("reseals channel URLs on key rotation", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seed(e);
      const slack = await addLive(e, { type: "slack", url: SLACK }, ENV);
      const next = randomBytes(32);
      const r = await rotateKek(e, kekFromBytes(KEY), kekFromBytes(next));
      expect(r.notificationChannels).toBe(1);
      const env = { ...ENV, MEMRAIN_CONNECTOR_KEK: next.toString("base64") };
      await openNotice(e, ACCOUNT, "items_held", "1 held");
      await syncNotifications(e, { chat: true, env });
      const rec = recorder();
      expect((await deliverPendingChat(e, { env, transport: rec.transport, lookup: PUBLIC }))[slack]).toEqual({ delivered: 1, retried: 0, failed: 0 });
    } finally { await db.close(); }
  });

  // Value: protects=the daemon run sending to Slack and Teams with the connector key loaded, beside the other
  // channels; fails_when=chat channels are never drained by the daemon.
  it("the notifications run drains Slack and Teams", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seed(e);
      const slack = await addLive(e, { type: "slack", url: SLACK }, ENV);
      await openNotice(e, ACCOUNT, "items_held", "1 held");
      const rec = recorder();
      const run = await runNotifications(e, { env: ENV, transport: rec.transport, lookup: PUBLIC });
      expect(run.chat).toEqual({ [slack]: { delivered: 1, retried: 0, failed: 0 } });
      expect(run.telegram_hook).toBe("skipped");
    } finally { await db.close(); }
  });

  // Value: protects=a newly added channel not paged for every problem already open, while later problems reach it
  // and a baselined one gets no "fixed" message; fails_when=adding a channel bursts out the whole backlog.
  it("baselines what is already open when a channel is added", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seed(e);
      await openNotice(e, ACCOUNT, "needs_reconnect", "expired");
      await syncNotifications(e, { chat: true, env: ENV });
      const slack = await addChannel(e, { type: "slack", url: SLACK }, ENV);
      await syncNotifications(e, { chat: true, env: ENV });
      const rows = async () => (await e.query<{ kind: string; event: string; state: string; error: string | null }>(
        `SELECT n.kind, d.event, d.state, d.error FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id
          WHERE d.channel_id = $1 ORDER BY n.kind, d.event`, [slack])).rows;
      expect(await rows()).toEqual([{ kind: "needs_reconnect", event: "alert", state: "cancelled", error: "baseline" }]);
      await resolveNotice(e, ACCOUNT, "needs_reconnect");
      await openNotice(e, ACCOUNT, "items_held", "1 held");
      await syncNotifications(e, { chat: true, env: ENV });
      expect(await rows()).toEqual([
        { kind: "items_held", event: "alert", state: "pending", error: null },
        { kind: "needs_reconnect", event: "alert", state: "cancelled", error: "baseline" },
      ]);
    } finally { await db.close(); }
  });

  // Value: protects=the health checks' first run on a brain (right after the upgrade) recorded as baseline on every
  // channel, and the next new health problem sent; fails_when=enabling alerts pages every stalled connector and a
  // full disk at once.
  it("baselines the first health run and sends what is found after it", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      const env = { ...ENV, MEMRAIN_ALERT_MIN_OPEN_MINUTES: "0" };
      for (let i = 0; i < 11; i++) await e.query(`INSERT INTO jobs (id, kind, status, finished_at) VALUES ($1, 'page_mirror', 'failed', now())`, [`f${i}`]);
      await syncNotifications(e, { webhook: true, env });
      const states = async () => (await e.query<{ kind: string; state: string; error: string | null }>(
        `SELECT n.kind, d.state, d.error FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id
           JOIN notification_channels c ON c.id = d.channel_id AND c.type = 'webhook' ORDER BY n.kind`)).rows;
      expect(await states()).toEqual([{ kind: "jobs_failing", state: "cancelled", error: "baseline" }]);
      const statfs = async () => ({ bsize: 4096, blocks: 1_000_000, bavail: 10_000 });
      await syncNotifications(e, { webhook: true, env: { ...env, MEMRAIN_ALERT_DISK_LOW: "1" }, statfs });
      expect(await states()).toEqual([
        { kind: "disk_low", state: "pending", error: null },
        { kind: "jobs_failing", state: "cancelled", error: "baseline" },
      ]);
    } finally { await db.close(); }
  });

  // Value: protects=a run sending at most a few per channel and draining channels side by side, so a channel that
  // is slow or failing cannot use up the run; fails_when=channels drain one after another, or one channel sends its
  // whole backlog in one run.
  it("caps each channel per run and drains channels side by side", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seed(e);
      const slow = await addLive(e, { type: "slack", url: SLACK }, ENV);
      const fast = await addLive(e, { type: "slack", url: SLACK.replace("abcdef", "ghijkl") }, ENV);
      for (let i = 0; i < 8; i++) await e.query(`INSERT INTO spend_path_pauses (path, reason) VALUES ($1, 'over')`, [`path-${i}`]);
      const order: string[] = [];
      const transport: ChatTransport = async (req) => {
        const which = req.url.pathname.includes("abcdef") ? "slow" : "fast";
        order.push(which);
        if (which === "slow") {
          await new Promise(r => setTimeout(r, 30));
          return 500;
        }
        return 200;
      };
      const run = await runNotifications(e, { env: ENV, transport, lookup: PUBLIC });
      expect(run.chat![slow]).toEqual({ delivered: 0, retried: 5, failed: 0 });
      expect(run.chat![fast]).toEqual({ delivered: 5, retried: 0, failed: 0 });
      // The fast channel did not wait for the slow one to finish its batch.
      expect(order.indexOf("fast")).toBeLessThan(order.lastIndexOf("slow"));
    } finally { await db.close(); }
  });

  // Value: protects=the run's time budget: no send starts after it, and what is left is released at once for the
  // next run; fails_when=a slow channel keeps sending past the budget or leaves its rows leased.
  it("stops starting sends at the run's deadline and releases the rest", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seed(e);
      const slack = await addLive(e, { type: "slack", url: SLACK }, ENV);
      for (let i = 0; i < 5; i++) await e.query(`INSERT INTO spend_path_pauses (path, reason) VALUES ($1, 'over')`, [`path-${i}`]);
      let sent = 0;
      const transport: ChatTransport = async () => {
        sent++;
        await new Promise(r => setTimeout(r, 60));
        return 200;
      };
      const run = await runNotifications(e, { env: ENV, transport, lookup: PUBLIC, budgetMs: 100 });
      expect(sent).toBeLessThan(5);
      expect(run.chat![slack]!.delivered).toBe(sent);
      const leased = await e.query(`SELECT 1 FROM notification_deliveries WHERE state = 'pending' AND lease_until IS NOT NULL`);
      expect(leased.rows).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=migration 207 moving each notification's webhook and Telegram state into the delivery table,
  // pending ones included and still due, and the down file putting them back; fails_when=an undelivered webhook
  // or Telegram message is lost across the upgrade or the rollback.
  it("migration 207 carries the webhook and Telegram states across up and down", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seed(e);
      await addChannel(e, { type: "slack", url: SLACK }, ENV);
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      await revertMigration(e, 220);
      await revertMigration(e, 219);
      await revertMigration(e, 218);
      await revertMigration(e, 217);
      await revertMigration(e, 216);
      await revertMigration(e, 215);
      await revertMigration(e, 214);
      await revertMigration(e, 213);
      await revertMigration(e, 212);
      await revertMigration(e, 211);
      await revertMigration(e, 210);
      await revertMigration(e, 209);
      await revertMigration(e, 208);
      await revertMigration(e, 207);
      await expect(e.query(`SELECT 1 FROM notification_channels`)).rejects.toThrow();
      await e.query(
        `INSERT INTO notifications (source_id, kind, ref, webhook_state, webhook_next_at, webhook_attempts, telegram_state, telegram_attempts, telegram_delivered_at)
         VALUES ('acme', 'items_held', $1, 'pending', '2026-11-30T12:00:00Z', 2, 'delivered', 1, '2026-11-30T11:00:00Z'),
                ('acme', 'needs_reconnect', $1, 'off', NULL, 0, 'failed', 5, NULL)`,
        [ACCOUNT],
      );
      expect((await runMigrationsSwitched(e)).applied.map(m => m.id)).toEqual([207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      await expect(e.query(`SELECT webhook_state FROM notifications`)).rejects.toThrow();
      const moved = await e.query<{ kind: string; type: string; state: string; attempts: number; next_at: string | null }>(
        `SELECT n.kind, c.type, d.state, d.attempts, d.next_at::text AS next_at
           FROM notification_deliveries d JOIN notifications n ON n.id = d.notification_id JOIN notification_channels c ON c.id = d.channel_id
          ORDER BY n.kind, c.type`,
      );
      expect(moved.rows.map(r => [r.kind, r.type, r.state, r.attempts, r.next_at === null ? null : Date.parse(r.next_at)])).toEqual([
        ["items_held", "telegram", "delivered", 1, null],
        ["items_held", "webhook", "pending", 2, Date.parse("2026-11-30T12:00:00Z")],
        ["needs_reconnect", "telegram", "failed", 5, null],
      ]);
      // A health notification has no place before 207: rolling back drops it, and puts the states back.
      await e.query(`INSERT INTO notifications (source_id, kind, ref) VALUES ('default', 'disk_low', '/')`);
      await revertMigration(e, 227);
      await revertMigration(e, 226);
      await revertMigration(e, 225);
      await revertMigration(e, 224);
      await revertMigration(e, 223);
      await revertMigration(e, 222);
      await revertMigration(e, 221);
      await revertMigration(e, 220);
      await revertMigration(e, 219);
      await revertMigration(e, 218);
      await revertMigration(e, 217);
      await revertMigration(e, 216);
      await revertMigration(e, 215);
      await revertMigration(e, 214);
      await revertMigration(e, 213);
      await revertMigration(e, 212);
      await revertMigration(e, 211);
      await revertMigration(e, 210);
      await revertMigration(e, 209);
      await revertMigration(e, 208);
      await revertMigration(e, 207);
      const back = await e.query<{ kind: string; webhook_state: string; webhook_attempts: number; telegram_state: string }>(
        `SELECT kind, webhook_state, webhook_attempts, telegram_state FROM notifications ORDER BY kind`,
      );
      expect(back.rows).toEqual([
        { kind: "items_held", webhook_state: "pending", webhook_attempts: 2, telegram_state: "delivered" },
        { kind: "needs_reconnect", webhook_state: "off", webhook_attempts: 0, telegram_state: "failed" },
      ]);
      expect((await runMigrationsSwitched(e)).applied.map(m => m.id)).toEqual([207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227]);
      expect((await runMigrations(e)).applied).toEqual([]);
    } finally { await db.close(); }
  });
});

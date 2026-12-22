/**
 * The morning digest beyond Telegram (core/digest/destinations.ts, job.ts,
 * http/digest-routes.ts): Slack, Google Chat and email destinations, one
 * recorded send per destination and local day, failing destinations, and the
 * item page that needs the admin session.
 * Value: protects=a digest reaching each active destination once a day (also with two runs at once), no second send
 * after an uncertain one in the same run, a destination turning failing after repeated permanent errors, and the
 * item page acting only on the owner's own digest; fails_when=a destination gets two digests in a day,
 * a timeout is retried at once, a dead webhook is tried forever, or the item page answers without a session or for
 * another recipient's delivery;
 * why_new=new destinations and a new page that changes loops; seam=fake chat transport and email transport
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { registerSource } from "../src/core/sources.ts";
import { addChannel, type PinnedRequest } from "../src/core/notifications/channels.ts";
import {
  addChannelDestination, FAILURES_TO_FAIL, pauseEmailDestinationRow, setDestinationActive, setOwnerEmail, syncTelegramDestinations,
} from "../src/core/digest/destinations.ts";
import { digestTargets, digestWanted } from "../src/core/digest/daemon.ts";
import { runDigestJob, SendPacer, type DigestJobDeps } from "../src/core/digest/job.ts";
import type { DigestEmail, EmailSendResult } from "../src/core/digest/email-transport.ts";
import { BOUNCE_LIMIT, provideEmailDestinationPause } from "../src/core/email/index.ts";
import { handleEmailUnsubscribe } from "../src/http/email-unsubscribe.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";

setDefaultTimeout(120_000);

const HOST = "https://brain.example.test";
const ENV: NodeJS.ProcessEnv = { MEMRAIN_CONNECTOR_KEK: randomBytes(32).toString("base64"), MEMRAIN_DIGEST: "1", MEMRAIN_PUBLIC_URL: HOST };
const BERLIN = "Europe/Berlin";
const window = (day: string) => `${day}T07:00@${BERLIN}`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`digest destinations (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  let slack = 0, chat = 0, ownerLoop = 0;
  const posts: Array<{ host: string; body: string }> = [];
  const mails: DigestEmail[] = [];
  let status = 200;
  let throwTimeout = false;
  let mailResult: EmailSendResult = { ok: true };
  const deps = (): DigestJobDeps => ({
    env: ENV, pacer: new SendPacer(0, () => 0, async () => {}), sleep: async () => {},
    chat: {
      lookup: async () => [{ address: "203.0.113.7", family: 4 }],
      transport: async (req: PinnedRequest) => {
        posts.push({ host: req.url.hostname, body: req.body });
        if (throwTimeout) {
          const err = new Error("TimeoutError");
          err.name = "TimeoutError";
          throw err;
        }
        return status;
      },
    },
    email: { configured: () => true, send: async (_e, mail) => { mails.push(mail); return mailResult; } },
  });
  const run = (recipient: string, day: string) => runDigestJob(e, { daemon: "digest", sourceId: recipient, window: window(day) }, deps());
  const openLoop = async (source: string, key: string, label: string) => Number((await e.query<{ id: number }>(
    `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, summary, counterparty_label, opened_at, last_activity_at, status)
     VALUES ($1, $2, 'unanswered_inbound', 'deterministic', 'mail', $3, $4, now() - interval '2 days', now() - interval '2 days', 'open') RETURNING id`,
    [source, key, `Reply owed: ${label}: "Subject ${key}"`, label])).rows[0]!.id);
  const admin = async (path: string, body?: unknown, signedIn = true) => {
    const r = new Request(`${HOST}${path}`, { ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), headers: { origin: HOST } });
    return (await handleAdminApi(r, new URL(r.url), { storage: db.storage, requireAdmin: () => signedIn }))!;
  };
  const refIn = (text: string) => new RegExp(`${HOST.replace(/\./g, "\\.")}/admin/#digest/item/([A-Za-z0-9_-]{16})`).exec(text)?.[1] ?? null;
  const rows = async (day: string) => (await e.query<{ type: string; state: string }>(
    `SELECT t.type, d.state FROM digest_deliveries d JOIN digest_destinations t ON t.id = d.destination_id WHERE d.day = $1::date ORDER BY t.type`, [day])).rows;

  beforeAll(async () => {
    db = await open();
    e = db.storage.engine();
    await registerSource(e, { id: "notes", kind: "vault", pathPrefix: "/notes" });
    ownerLoop = await openLoop("notes", "o1", "Mira <mira@example.test>");
    slack = await addChannel(e, { type: "slack", url: "https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXX" }, ENV);
    chat = await addChannel(e, { type: "google_chat", url: "https://chat.googleapis.com/v1/spaces/AAAAbcd123/messages?key=k1&token=t1" }, ENV);
  });
  afterAll(async () => {
    await db.close();
  });

  it("sends the owner's digest to each ticked channel and email once, with item links", async () => {
    await addChannelDestination(e, slack);
    await addChannelDestination(e, chat);
    await setOwnerEmail(e, "owner@example.test");
    expect((await digestTargets(e, ENV)).map(t => t.sourceId)).toContain("operator");
    const r = await run("operator", "2026-12-11");
    expect(Object.values(r.destinations as Record<string, string>)).toEqual(["sent", "sent", "sent"]);
    expect(posts.map(p => p.host).sort()).toEqual(["chat.googleapis.com", "hooks.slack.com"]);
    expect(mails).toHaveLength(1);
    expect(mails[0]!.to).toBe("owner@example.test");
    expect(mails[0]!.subject).toBe("Your morning digest - Friday, 11 December");
    // The email transport's rotation-safe link (core/email/unsubscribe.ts), for this destination.
    expect(mails[0]!.unsubscribeUrl).toMatch(new RegExp(`^${HOST.replace(/\./g, "\\.")}/email/unsubscribe/v1\\.\\d+\\.[\\w-]{43}$`));
    expect(refIn(posts[0]!.body)).not.toBeNull();
    // A second run of the same day sends nothing again.
    const again = await run("operator", "2026-12-11");
    expect(Object.values(again.destinations as Record<string, string>)).toEqual(["already", "already", "already"]);
    expect(posts).toHaveLength(2);
  });

  it("records one send per destination and day when two runs race", async () => {
    posts.length = 0;
    mails.length = 0;
    const both = await Promise.allSettled([run("operator", "2026-12-12"), run("operator", "2026-12-12")]);
    expect(both.some(b => b.status === "fulfilled")).toBe(true);
    expect(posts).toHaveLength(2);
    expect(mails).toHaveLength(1);
    expect(await rows("2026-12-12")).toEqual([{ type: "email", state: "sent" }, { type: "google_chat", state: "sent" }, { type: "slack", state: "sent" }]);
  });

  it("never sends again in the run after an uncertain send, and marks a destination failing after permanent errors", async () => {
    posts.length = 0;
    throwTimeout = true;
    const r = await run("operator", "2026-12-13");
    expect(Object.values(r.destinations as Record<string, string>).sort()).toEqual(["sent", "unsure", "unsure"]);
    expect(posts).toHaveLength(2);
    throwTimeout = false;
    // Not even a later run of the same day: the first send may have arrived, with its own item links.
    await e.query(`UPDATE digest_deliveries SET updated_at = now() - interval '10 minutes' WHERE day = '2026-12-13'`);
    expect(Object.values((await run("operator", "2026-12-13")).destinations as Record<string, string>)).toEqual(["already", "already", "already"]);
    expect(posts).toHaveLength(2);
    status = 404;
    for (const day of ["2026-12-14", "2026-12-15", "2026-12-16"].slice(0, FAILURES_TO_FAIL)) await run("operator", day);
    expect((await e.query(`SELECT type, state, last_error FROM digest_destinations WHERE channel_id IS NOT NULL ORDER BY type`)).rows)
      .toEqual([{ type: "google_chat", state: "failing", last_error: "http_404" }, { type: "slack", state: "failing", last_error: "http_404" }]);
    posts.length = 0;
    await run("operator", "2026-12-17");
    expect(posts).toHaveLength(0);
    status = 200;
    // Switching it on again in the admin starts it afresh.
    const report = await (await admin("/admin/api/digest/destinations/channel", { channel_id: slack, on: true })).json() as { channels: Array<{ id: number; destination: { state: string } | null }> };
    expect(report.channels.find(c => c.id === slack)!.destination!.state).toBe("active");
  });

  it("the item page acts only on the owner's own digest, with a session", async () => {
    posts.length = 0;
    await run("operator", "2026-12-18");
    const ref = refIn(posts[0]!.body)!;
    expect((await admin(`/admin/api/digest/item/${ref}`, undefined, false)).status).toBe(401);
    const view = await (await admin(`/admin/api/digest/item/${ref}`)).json() as { item: { name: string; status: string; can_change: boolean } };
    expect(view.item).toMatchObject({ name: "Mira", status: "open", can_change: true });
    const done = await (await admin(`/admin/api/digest/item/${ref}`, { action: "done" })).json() as { result: string; item: { status: string; can_undo: boolean } };
    expect(done).toMatchObject({ result: "changed", item: { status: "done", can_undo: true } });
    expect((await e.query(`SELECT status, closed_by FROM open_loops WHERE id = $1`, [ownerLoop])).rows).toEqual([{ status: "done", closed_by: "owner_done" }]);
    expect((await (await admin(`/admin/api/digest/item/${ref}`, { action: "reopen" })).json() as { item: { status: string } }).item.status).toBe("open");
    expect((await admin(`/admin/api/digest/item/${ref}`, { action: "delete" })).status).toBe(400);
    // A reference in a delivery to any other recipient reads like an unknown one, and acts on nothing.
    expect((await admin(`/admin/api/digest/item/AAAAAAAAAAAAAAAA`)).status).toBe(404);
    await e.query(
      `INSERT INTO digest_deliveries (recipient, day, chat_id, state, sent_at, loop_ids, item_refs) VALUES ('member:other', '2026-12-18', 99, 'sent', now(), $1::bigint[], $2::text[])`,
      [[ownerLoop], ["BBBBBBBBBBBBBBBB"]]);
    expect((await admin(`/admin/api/digest/item/BBBBBBBBBBBBBBBB`)).status).toBe(404);
    expect((await admin(`/admin/api/digest/item/BBBBBBBBBBBBBBBB`, { action: "done" })).status).toBe(404);
    expect((await e.query(`SELECT status FROM open_loops WHERE id = $1`, [ownerLoop])).rows).toEqual([{ status: "open" }]);
  });

  it("email: the unsubscribe link pauses through this store, refusals are counted by the email transport only", async () => {
    const saved = process.env.MEMRAIN_CONNECTOR_KEK;
    process.env.MEMRAIN_CONNECTOR_KEK = ENV.MEMRAIN_CONNECTOR_KEK;
    provideEmailDestinationPause(pauseEmailDestinationRow);
    const hit = (u: string, method: string) => {
      const r = new Request(u, { method, ...(method === "POST" ? { body: "List-Unsubscribe=One-Click" } : {}) });
      return handleEmailUnsubscribe(r, new URL(r.url), e);
    };
    const email = async () => (await e.query<{ id: number; state: string; failures: number; last_error: string | null }>(
      `SELECT id::int AS id, state, failures, last_error FROM digest_destinations WHERE recipient = 'operator' AND type = 'email'`)).rows[0]!;
    try {
      mails.length = 0;
      mailResult = { ok: true };
      await run("operator", "2026-12-19");
      const url = mails[0]!.unsubscribeUrl;
      const id = Number(/\/v1\.(\d+)\./.exec(url)![1]);
      expect(id).toBe((await email()).id);
      expect((await hit(url, "GET"))?.status).toBe(200);
      expect((await email()).state).toBe("active");
      // A link for another destination with this mac acts on nothing.
      expect((await hit(url.replace(`/v1.${id}.`, `/v1.${id + 1000}.`), "POST"))?.status).toBe(404);
      expect((await hit(url, "POST"))?.status).toBe(200);
      expect(await email()).toMatchObject({ state: "paused", last_error: "unsubscribed" });
      // Already paused counts as done; a paused destination gets nothing.
      expect((await hit(url, "POST"))?.status).toBe(200);
      mails.length = 0;
      await run("operator", "2026-12-20");
      expect(mails).toHaveLength(0);

      // Switched on again; three refusals in a row pause it through the email transport's count, not `failing`.
      expect(await setDestinationActive(e, "operator", id, true)).toBe(true);
      mailResult = { ok: false, code: "recipient_rejected", permanent: true };
      for (const day of ["2026-12-21", "2026-12-22", "2026-12-23"].slice(0, BOUNCE_LIMIT)) await run("operator", day);
      expect(await email()).toMatchObject({ state: "paused", failures: 0, last_error: "bouncing" });
      expect((await e.query(`SELECT consecutive FROM email_bounces WHERE destination_id = $1`, [id])).rows).toEqual([{ consecutive: BOUNCE_LIMIT }]);
      // Switching it on again forgets the refusals (and resolves email_bouncing).
      mailResult = { ok: true };
      expect(await setDestinationActive(e, "operator", id, true)).toBe(true);
      expect((await e.query(`SELECT 1 FROM email_bounces WHERE destination_id = $1`, [id])).rows).toHaveLength(0);
      // A bounce pause that arrives after the switch (its count already cleared) leaves it on.
      expect(await pauseEmailDestinationRow(e, id, "bouncing", null)).toBe(false);
      expect((await email()).state).toBe("active");
      // A link made for the old address does nothing once the address changes.
      const fresh = await setOwnerEmail(e, "owner.new@example.test");
      expect(fresh).not.toBe(id);
      expect((await hit(url, "POST"))?.status).toBe(404);
    } finally {
      provideEmailDestinationPause(null);
      mailResult = { ok: true };
      if (saved === undefined) delete process.env.MEMRAIN_CONNECTOR_KEK; else process.env.MEMRAIN_CONNECTOR_KEK = saved;
    }
  });

  it("once every chat is unticked, a newly linked chat stays off too", async () => {
    const link = (id: number) => e.query(
      `INSERT INTO telegram_chats (chat_id, state, label, approved_at, link_id) VALUES ($1, 'approved', '@owner', now(), $2)`, [id, `l${id}`]);
    const chats = async () => (await e.query<{ id: number; state: string }>(
      `SELECT id::int AS id, state FROM digest_destinations WHERE recipient = 'operator' AND type = 'telegram' ORDER BY chat_id`)).rows;
    await link(7001);
    await syncTelegramDestinations(e, null);
    expect((await chats()).map(c => c.state)).toEqual(["active"]);
    expect(await setDestinationActive(e, "operator", (await chats())[0]!.id, false)).toBe(true);
    await link(7002);
    await syncTelegramDestinations(e, null);
    expect((await chats()).map(c => c.state)).toEqual(["paused", "paused"]);
  });

  it("without a Telegram bot the owner's digest counts as on only with another active destination", async () => {
    expect((await e.query(`SELECT 1 FROM telegram_bot`)).rows).toHaveLength(0);
    await e.query(`UPDATE digest_destinations SET state = 'paused' WHERE recipient = 'operator' AND type <> 'telegram'`);
    expect(await digestWanted(e, null)).toBe(false);
    expect((await digestTargets(e, ENV)).map(t => t.sourceId)).not.toContain("operator");
    await addChannelDestination(e, slack);
    expect(await digestWanted(e, null)).toBe(true);
  });
});

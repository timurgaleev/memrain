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
  addChannelDestination, cleanEmail, FAILURES_TO_FAIL, pauseEmailDestinationRow, setDestinationActive, setOwnerEmail, syncTelegramDestinations,
} from "../src/core/digest/destinations.ts";
import { digestTargets, digestWanted, OWNER_DIGEST_KEY, setDigestWanted } from "../src/core/digest/daemon.ts";
import { forgetBot, saveBotToken } from "../src/core/telegram/store.ts";
import { formatDigest, readDigest } from "../src/core/digest/content.ts";
import { chatOwnerAccess } from "../src/core/chat/chat-access.ts";
import { runDigestJob, SendPacer, type DigestJobDeps } from "../src/core/digest/job.ts";
import { DeferJobError, UnrecoverableJobError } from "../src/core/jobs/types.ts";
import type { DigestEmail, EmailSendResult } from "../src/core/digest/email-transport.ts";
import { BOUNCE_LIMIT, provideEmailDestinationPause } from "../src/core/email/index.ts";
import { handleEmailUnsubscribe } from "../src/http/email-unsubscribe.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { seedMember } from "./helpers/member-seed.ts";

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
  const rows = async (day: string, withError = false) => (await e.query<{ type: string; state: string; error?: string }>(
    `SELECT t.type, d.state${withError ? ", d.error" : ""} FROM digest_deliveries d JOIN digest_destinations t ON t.id = d.destination_id WHERE d.day = $1::date ORDER BY t.type`, [day])).rows;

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

  it("takes only an address the email itself can be sent to", () => {
    // Value: protects=an address the owner saves is one the digest can go to; fails_when=it is saved and every morning's
    // email then fails; why_new=no test of the address check; seam=none
    for (const bad of ["a..b@example.test", "ann.@example.test", "ann@-bad.test", "ann@example.t3st1!", "\u00E4nn@example.test", "ann@example.test\r\nBcc: x@example.test"]) {
      expect(() => cleanEmail(bad)).toThrow("that is not one email address");
    }
    expect(cleanEmail(" Ann.Lee+brain@Example.test ")).toBe("Ann.Lee+brain@Example.test");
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

  // Value: protects=only a promise the message showed counts as shown and asked, and has a link; fails_when=the delivery keeps the
  // ids of the whole day after a channel cut the list, so a promise nobody saw leaves the list; why_new=no real text fills
  // Slack's 50 blocks, so nothing reached the cut in a delivery; seam=fit, the room a channel has
  it("records as shown and asked only what a channel had room for", async () => {
    const waiting = await openLoop("notes", "f1", "Fern <fern@example.test>");
    // A promise nobody followed up: the digest asks once whether it is still open.
    const old = Number((await e.query<{ id: number }>(
      `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, summary, counterparty_label, opened_at, last_activity_at, status)
       VALUES ('notes', 'f2', 'commitment_owed_by_me', 'llm_extract', 'meeting', 'Send Gus the plan', 'Gus', now() - interval '10 days', now() - interval '10 days', 'open') RETURNING id`)).rows[0]!.id);
    const asked = async () => (await e.query<{ yes: boolean }>("SELECT asked_at IS NOT NULL AS yes FROM open_loops WHERE id = $1", [old])).rows[0]!.yes;
    const noMail = { configured: () => false, send: async (): Promise<EmailSendResult> => { throw new Error("no email here"); } };
    try {
      posts.length = 0;
      let kept: number[] = [];
      const fit: DigestJobDeps["fit"] = (_type, view) => {
        kept = view.lists[0]!.items.slice(0, 1).map((i) => i.n);
        return { ...view, lists: [{ ...view.lists[0]!, items: view.lists[0]!.items.slice(0, 1) }] };
      };
      const send = (day: string, room: Partial<DigestJobDeps>) =>
        runDigestJob(e, { daemon: "digest", sourceId: "operator", window: window(day) }, { ...deps(), email: noMail, ...room });
      await send("2026-12-20", { fit });
      expect(kept).toEqual([1]);
      const sent = (await e.query<{ type: string; loop_ids: number[]; item_refs: string[] }>(
        `SELECT t.type, d.loop_ids, d.item_refs FROM digest_deliveries d JOIN digest_destinations t ON t.id = d.destination_id WHERE d.day = '2026-12-20' ORDER BY t.type`)).rows;
      const size = Object.fromEntries(sent.map((r) => [r.type, [r.loop_ids.length, r.item_refs.length]]));
      expect(size).toEqual({ google_chat: [1, 1], slack: [1, 1] });
      expect(await asked()).toBe(false);
      const slackRow = sent.find((r) => r.type === "slack")!;
      const body = posts.find((p) => p.host === "hooks.slack.com")!.body;
      expect(refIn(body)).toBe(slackRow.item_refs[0]!);
      expect(body).not.toContain("Gus");
      // With its real room the next message holds all three, so the question counts as asked.
      await send("2026-12-21", {});
      expect(posts.at(-1)!.body).toContain("Gus");
      expect(await asked()).toBe(true);
    } finally {
      await e.query("DELETE FROM open_loops WHERE id = ANY($1::bigint[])", [[waiting, old]]);
    }
  });

  it("never sends again in the run after an uncertain send, and marks a destination failing after permanent errors", async () => {
    posts.length = 0;
    throwTimeout = true;
    const r = await run("operator", "2026-12-13");
    expect(Object.values(r.destinations as Record<string, string>).sort()).toEqual(["sent", "unsure", "unsure"]);
    expect(posts).toHaveLength(2);
    throwTimeout = false;
    // It ends in sight, not as a send forever under way, and the item links it may have carried work.
    expect(await rows("2026-12-13", true)).toEqual([
      { type: "email", state: "sent", error: null }, { type: "google_chat", state: "failed", error: "uncertain" }, { type: "slack", state: "failed", error: "uncertain" }] as never);
    expect((await admin(`/admin/api/digest/item/${refIn(posts[0]!.body)!}`)).status).toBe(200);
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

  it("puts the job back for a refusal known to be temporary, after trying every destination, and stops after some hours", async () => {
    // Value: protects=a digest a service turned away for a moment still arrives that morning, once; fails_when=the job
    // counts a 503 or a greylisted mail as done, a gateway error (which may have delivered) is sent again, a sent
    // destination gets it twice, or an outage is retried without end; why_new=the uncertain test covers timeouts only; seam=none
    const errors = async () => (await e.query<{ type: string; state: string; failures: number; last_error: string | null }>(
      `SELECT type, state, failures, last_error FROM digest_destinations WHERE recipient = 'operator' AND type IN ('slack', 'email') ORDER BY type`)).rows;
    const failed = (p: Promise<unknown>) => p.then(() => null, (x: unknown) => x);
    try {
      posts.length = mails.length = 0;
      status = 503;
      mailResult = { ok: false, code: "deferred", permanent: false };
      const first = await failed(run("operator", "2026-12-24"));
      expect(first).toBeInstanceOf(DeferJobError);
      expect((first as DeferJobError).until.getTime()).toBeGreaterThan(Date.now() + 4 * 60_000);
      expect([posts.length, mails.length]).toEqual([1, 1]);
      expect(await errors()).toEqual([{ type: "email", state: "active", failures: 0, last_error: "deferred" }, { type: "slack", state: "active", failures: 0, last_error: "http_503" }]);

      mailResult = { ok: true };
      expect(await failed(run("operator", "2026-12-24"))).toBeInstanceOf(DeferJobError);
      status = 200;
      expect(Object.values((await run("operator", "2026-12-24")).destinations as Record<string, string>).sort()).toEqual(["already", "sent"]);
      expect([posts.length, mails.length]).toEqual([3, 2]);
      expect((await errors()).map(x => x.last_error)).toEqual([null, null]);

      // A gateway error may have been delivered behind it.
      status = 502;
      expect(Object.values((await run("operator", "2026-12-25")).destinations as Record<string, string>).sort()).toEqual(["sent", "unsure"]);
      status = 503;
      expect(await failed(run("operator", "2026-12-26"))).toBeInstanceOf(DeferJobError);
      await e.query(`UPDATE digest_deliveries SET created_at = now() - interval '4 hours' WHERE day = '2026-12-26'`);
      const last = await failed(run("operator", "2026-12-26"));
      expect(last).toBeInstanceOf(UnrecoverableJobError);
      expect((last as Error).message).toMatch(/slack:\d+ http_503/);
    } finally {
      status = 200;
      mailResult = { ok: true };
    }
  });

  // Value: protects=a digest whose mail server was only slow to connect, and an end for one a crash cut off;
  // fails_when=a timeout before the message was written counts as maybe delivered, a mail that may have gone is sent
  // again, or a dead run's row stays `sending`; why_new=the cases above have no email timeout and no crash; seam=none
  it("tries an email again after a timeout before the message, never after one behind it, and closes what a crash left", async () => {
    const day = "2026-12-27";
    const only = async (d = day) => (await rows(d, true)).filter((r) => r.type === "email");
    try {
      mails.length = 0;
      mailResult = { ok: false, code: "timeout", permanent: false };
      expect(await run("operator", day).catch((x: unknown) => x)).toBeInstanceOf(DeferJobError);
      expect(await only()).toEqual([{ type: "email", state: "failed", error: "timeout" }]);
      mailResult = { ok: false, code: "uncertain", permanent: false };
      expect(Object.values((await run("operator", day)).destinations as Record<string, string>)).toContain("unsure");
      expect(await only()).toEqual([{ type: "email", state: "failed", error: "uncertain" }]);
      mailResult = { ok: true };
      await run("operator", day);
      expect(mails).toHaveLength(2);

      await e.query(`UPDATE digest_deliveries SET state = 'sending', error = NULL, updated_at = now() - interval '10 minutes' WHERE day = $1::date AND destination_id = (SELECT id FROM digest_destinations WHERE type = 'email' AND recipient = 'operator')`, [day]);
      await run("operator", "2026-12-28");
      expect(await only()).toEqual([{ type: "email", state: "failed", error: "uncertain" }]);
    } finally {
      mailResult = { ok: true };
    }
  });

  it("the item page acts only on the owner's own digest, with a session", async () => {
    posts.length = 0;
    await run("operator", "2026-12-18");
    const ref = refIn(posts[0]!.body)!;
    expect((await admin(`/admin/api/digest/item/${ref}`, undefined, false)).status).toBe(401);
    const view = await (await admin(`/admin/api/digest/item/${ref}`)).json() as { item: { name: string; status: string; can_change: boolean } };
    expect(view.item).toMatchObject({ name: "Mira", status: "open", can_change: true });
    expect(view.item).not.toHaveProperty("source_url");
    // The mail it came from, when it lies in the owner's own mailbox; one another member of a former Pro database connected gives no link.
    await seedMember(e, "vera", { status: "disabled" });
    await e.query(`INSERT INTO pages (slug, type, title, markdown_body, content_hash, compiled_truth, source_id) VALUES ('mail/mira', 'connector-email', 'Mira', 'x', 'h', '{"connector":"gmail"}'::jsonb, 'default')`);
    await e.query(`UPDATE open_loops SET page_slug = 'mail/mira' WHERE id = $1`, [ownerLoop]);
    for (const [member, label, url] of [[null, "owner@example.test", "https://mail.google.com/mail/?authuser=owner%40example.test#all/18c2f0a1"], ["vera", "vera@example.test", undefined]] as const) {
      await e.query(`DELETE FROM connector_accounts`);
      await e.query(
        `WITH a AS (INSERT INTO connector_accounts (id, source_id, provider, principal_ref, member_id, account_label) VALUES (gen_random_uuid(), 'default', 'google', $1, $2, $3) RETURNING id)
         INSERT INTO connector_items (account_id, external_id, page_slug, content_hash) SELECT id, '18c2f0a1', 'mail/mira', 'h' FROM a`, [member === null ? "admin:operator" : `member:${member}`, member, label]);
      expect((await (await admin(`/admin/api/digest/item/${ref}`)).json() as { item: { source_url?: string } }).item.source_url).toBe(url!);
    }
    const done = await (await admin(`/admin/api/digest/item/${ref}`, { action: "done" })).json() as { result: string; item: { status: string; can_undo: boolean } };
    expect(done).toMatchObject({ result: "changed", item: { status: "done", can_undo: true } });
    expect((await e.query(`SELECT status, closed_by FROM open_loops WHERE id = $1`, [ownerLoop])).rows).toEqual([{ status: "done", closed_by: "owner_done" }]);
    // Closed by an app before the reason was stored: the same item, so the same Undo.
    await e.query(`UPDATE open_loops SET closed_by = 'owner' WHERE id = $1`, [ownerLoop]);
    expect((await (await admin(`/admin/api/digest/item/${ref}`)).json() as { item: { can_undo: boolean } }).item.can_undo).toBe(true);
    // An Undo takes back the answer it was offered for, and no other.
    const answerOf = async () => ((await (await admin(`/admin/api/digest/item/${ref}`)).json()) as { item: { answer: string } }).item.answer;
    const undo = async (answer?: string) => await (await admin(`/admin/api/digest/item/${ref}`, { action: "reopen", answer })).json() as { result: string; item: { status: string } };
    const first = await answerOf();
    expect(await undo(first)).toMatchObject({ result: "changed", item: { status: "open" } });
    await admin(`/admin/api/digest/item/${ref}`, { action: "not_needed" });
    for (const old of [first, undefined]) expect(await undo(old)).toMatchObject({ result: "already", item: { status: "dropped", can_undo: true } });
    expect(await undo(await answerOf())).toMatchObject({ result: "changed", item: { status: "open" } });
    expect((await admin(`/admin/api/digest/item/${ref}`, { action: "delete" })).status).toBe(400);
    // Later in a second window keeps the first day and says which it is; after Undo a new day counts.
    const later = async (days: number) => await (await admin(`/admin/api/digest/item/${ref}`, { action: "later", days })).json() as { result: string; item: { postponed_until: string } };
    const month = await later(30);
    expect(await later(7)).toMatchObject({ result: "already", item: { postponed_until: month.item.postponed_until } });
    await undo(await answerOf());
    expect((await later(7)).item.postponed_until < month.item.postponed_until).toBe(true);
    await undo(await answerOf());
    expect((await admin(`/admin/api/digest/item/AAAAAAAAAAAAAAAA`)).status).toBe(404);
    await e.query(
      `INSERT INTO digest_deliveries (recipient, day, chat_id, state, sent_at, loop_ids, item_refs) VALUES ('member:other', '2026-12-18', 99, 'sent', now(), $1::bigint[], $2::text[])`,
      [[ownerLoop], ["BBBBBBBBBBBBBBBB"]]);
    expect((await admin(`/admin/api/digest/item/BBBBBBBBBBBBBBBB`)).status).toBe(404);
    expect((await admin(`/admin/api/digest/item/BBBBBBBBBBBBBBBB`, { action: "done" })).status).toBe(404);
    expect((await e.query(`SELECT status FROM open_loops WHERE id = $1`, [ownerLoop])).rows).toEqual([{ status: "open" }]);
  });

  it("switches what to do first and its language, and says whether the brain writes it", async () => {
    // Value: protects=model-written advice being the reader's own choice; fails_when=one change moves the other, or a
    // malformed body is saved; why_new=the switch is new; seam=none
    const mine = async () => (await admin("/admin/api/digest/advice")).json();
    expect(await mine()).toEqual({ available: false, on: true, language: null });
    for (const bad of [{}, { on: "yes" }, { language: "deutsch" }, { language: "../" }]) {
      expect((await admin("/admin/api/digest/advice", bad)).status).toBe(400);
    }
    expect(await (await admin("/admin/api/digest/advice", { language: "ru" })).json()).toEqual({ available: false, on: true, language: "ru" });
    expect(await (await admin("/admin/api/digest/advice", { on: false })).json()).toEqual({ available: false, on: false, language: "ru" });
    expect(await mine()).toEqual({ available: false, on: false, language: "ru" });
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

  it("an address switched on while it is being replaced waits for the replacement, and neither fails", async () => {
    if (name !== "Postgres") return;
    const id = (await setOwnerEmail(e, "owner.race@example.test"))!;
    await e.query(`INSERT INTO email_bounces (destination_id, consecutive, last_code, last_at) VALUES ($1, 1, 'recipient_rejected', now())`, [id]);
    let holding!: () => void;
    const held = new Promise<void>((resolve) => { holding = resolve; });
    // As a change of address does it: the place first, its refusals with it.
    const replaced = e.transaction(async (tx) => {
      await tx.query(`SELECT 1 FROM digest_destinations WHERE id = $1 FOR UPDATE`, [id]);
      holding();
      await new Promise((r) => setTimeout(r, 300));
      await tx.query(`DELETE FROM digest_destinations WHERE id = $1`, [id]);
    });
    await held;
    expect(await Promise.allSettled([e.transaction((tx) => setDestinationActive(tx, "operator", id, true)), replaced]))
      .toEqual([{ status: "fulfilled", value: false }, { status: "fulfilled", value: undefined }]);
  });

  it("an address switched on while the same one is saved again: the save waits, and neither fails", async () => {
    if (name === "PGLite") return; // one connection: the two never overlap
    const id = (await setOwnerEmail(e, "owner.same@example.test"))!;
    await e.query(`INSERT INTO email_bounces (destination_id, consecutive, last_code, last_at) VALUES ($1, 1, 'recipient_rejected', now())`, [id]);
    let saved: Promise<number | null> | undefined;
    await e.transaction(async (tx) => {
      await tx.query(`SELECT 1 FROM digest_destinations WHERE id = $1 FOR NO KEY UPDATE`, [id]);
      saved = setOwnerEmail(e, "owner.same@example.test");
      await new Promise((r) => setTimeout(r, 300));
      expect(await setDestinationActive(tx, "operator", id, true)).toBe(true);
    });
    expect(await saved).toBe(id);
  });

  it("tells the owner which of their accounts stopped syncing", async () => {
    // Value: protects=an honest digest: a silent mailbox is named instead of an empty list reading as "nothing waits";
    // fails_when=an account that synced today is named, or a silent one is not; why_new=new line in the digest; seam=none
    const id = "aaaaaaaa-0000-4000-8000-aaaaaaaaaaa1";
    await registerSource(e, { id: "ora-mail", kind: "mailbox", pathPrefix: "/ora-mail" });
    await e.query(`INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, enabled, last_success_at)
      VALUES ($1::uuid, 'ora-mail', 'google', 'ora-mail', 'ora-mail', true, '2026-12-17T08:00:00Z')`, [id]);
    const lines = async () => formatDigest(await readDigest(e, await chatOwnerAccess(e, "operator"), "2026-12-20", BERLIN, { reader: null, now: new Date("2026-12-20T06:00:00Z") }), "2026-12-20", BERLIN)
      .split("\n").filter((l) => l.includes("synced"));
    expect(await lines()).toEqual(["<i>Google has not synced since 17 Dec, so something may be missing.</i>"]);
    await e.query(`UPDATE connector_accounts SET last_success_at = '2026-12-20T05:00:00Z'`);
    expect(await lines()).toEqual([]);
    await e.query(`DELETE FROM connector_accounts WHERE id = $1`, [id]);
  });

  it("without a Telegram bot the owner's digest is on until they switch it off, and goes out only with another active destination", async () => {
    expect((await e.query(`SELECT 1 FROM telegram_bot`)).rows).toHaveLength(0);
    await e.query(`UPDATE digest_destinations SET state = 'paused' WHERE recipient = 'operator' AND type <> 'telegram'`);
    const owner = async () => [await digestWanted(e, null), (await digestTargets(e, ENV)).some(t => t.sourceId === "operator")];
    expect(await owner()).toEqual([true, false]);
    await addChannelDestination(e, slack);
    expect(await owner()).toEqual([true, true]);
    // The switch on My settings.
    const mine = async (body?: unknown) => (await admin("/admin/api/digest/wanted", body)).json();
    expect(await mine()).toMatchObject({ on: true });
    expect((await admin("/admin/api/digest/wanted", { on: "no" })).status).toBe(400);
    expect(await mine({ on: false })).toMatchObject({ on: false });
    expect(await owner()).toEqual([false, false]);
    // The bot row takes the choice over, and is the only place that holds it from then on.
    await saveBotToken(e, "123456789:AAH-telegram-test-token_abcdefghijklmnop", null, ENV);
    expect(await owner()).toEqual([false, false]);
    expect((await e.query(`SELECT 1 FROM config WHERE key = $1`, [OWNER_DIGEST_KEY])).rows).toEqual([]);
    await setDigestWanted(e, null, true);
    expect(await owner()).toEqual([true, true]);
    // Forgetting the bot gives the choice back.
    await setDigestWanted(e, null, false);
    await forgetBot(e);
    expect(await owner()).toEqual([false, false]);
  });
});

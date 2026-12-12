/**
 * Telegram on a team brain: 200 members with three confirmed chats each. The
 * webhook takes a burst from every chat at once, limits each chat on its own,
 * keeps strangers on buckets of their own, and the locks taken for one chat
 * never stop another chat.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { registerSource } from "../src/core/sources.ts";
import type { MemberActor } from "../src/core/members.ts";
import { newHookSecrets, takeSendLease, dropSendLease } from "../src/core/telegram/store.ts";
import { confirmChat, issueLinkCode, redeemLinkCode } from "../src/core/telegram/link.ts";
import { REPLIES } from "../src/core/telegram/reply.ts";
import { handleHookRoute } from "../src/http/hooks.ts";
import { hookRouteLimits } from "../src/http/server.ts";
import { handleAdminTelegram } from "../src/http/admin-telegram.ts";
import { purgePhase } from "../src/core/cycle/purge.ts";
import { countQueries } from "./helpers/query-count.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(120_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const ORIGIN = "https://brain.example.test";
const TELEGRAM_IP = "149.154.167.1";
const MEMBERS = 200;
const CHATS_EACH = 3;
const chatOf = (member: number, n: number) => 100_000 + member * 10 + n;

let tmp: string;
let storage: Storage;
let e: Engine;
let path = "";
let secret = "";
let nextUpdate = 1;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-telegram-scale-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  e = storage.engine();
  for (let m = 0; m < MEMBERS; m++) {
    await registerSource(e, { id: `person-m${m}`, kind: "other", pathPrefix: `/person-m${m}` });
    await seedMember(e, `m${m}`, { personalSource: `person-m${m}` }, OPS);
  }
  const h = newHookSecrets();
  path = h.pathToken;
  secret = h.secretToken;
  await e.query(
    `INSERT INTO telegram_bot (id, token_kek_id, token_nonce, token_ciphertext, bot_id, bot_username, enabled, path_hash, secret_hash, connected_at)
     VALUES (1, 'k', 'n', 'c', 1, 'x_bot', true, $1, $2, now())`,
    [h.pathHash, h.secretHash],
  );
  await e.query(
    `INSERT INTO telegram_chats (chat_id, state, label, member_id, approved_at, link_id)
     SELECT 100000 + m * 10 + n, 'approved', '@u' || m || '_' || n, 'm' || m, now(), 'l' || m || '_' || n
       FROM generate_series(0, $1::int - 1) m, generate_series(0, $2::int - 1) n`,
    [MEMBERS, CHATS_EACH],
  );
});
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("Telegram at 200 members", () => {
  const limits = hookRouteLimits();
  const post = async (chatId: number, text: string) => {
    const url = new URL(`${ORIGIN}/hooks/telegram/${path}`);
    const res = await handleHookRoute(new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": secret },
      body: JSON.stringify({ update_id: nextUpdate++, message: { message_id: 1, date: 1_764_700_000, text, chat: { id: chatId, type: "private" }, from: { id: chatId } } }),
    }), url, { storage, ...limits, allowRequest: () => limits.allowRequest(TELEGRAM_IP, url.pathname) });
    return { status: res!.status, body: (await res!.json()) as Record<string, unknown> };
  };

  // Value: protects=every member's chat reaching the bot when the whole team writes at once from Telegram's few
  // addresses; fails_when=one per-client or per-bot bucket 429s the burst and Telegram retries it into a storm.
  it("takes a burst from 200 different chats without a 429", async () => {
    const answers = await Promise.all(Array.from({ length: MEMBERS }, (_, m) => post(chatOf(m, 0), "Note from the field")));
    expect(answers.filter((a) => a.status !== 200)).toEqual([]);
    expect(answers.every((a) => a.body.accepted === true)).toBe(true);
  });

  // Value: protects=one noisy chat limited on its own, answered 200 so Telegram does not retry, and told once;
  // fails_when=a chat over its limit gets a 429 (retry storm), uses up everyone's budget, or is told on every message.
  it("limits one chat on its own and answers Telegram 200", async () => {
    const noisy = chatOf(7, 1);
    const answers: { status: number; body: Record<string, unknown> }[] = [];
    for (let i = 0; i < 25; i++) answers.push(await post(noisy, `note ${i}`));
    expect(answers.every((a) => a.status === 200)).toBe(true);
    expect(answers.filter((a) => a.body.accepted === true)).toHaveLength(20);
    const limited = answers.slice(20);
    expect(limited[0]!.body).toMatchObject({ method: "sendMessage", chat_id: noisy, text: REPLIES.slowDown });
    expect(limited.slice(1).every((a) => a.body.accepted === false && a.body.limited === true)).toBe(true);
    // Another chat of the same member, and anyone else's, are not touched.
    expect((await post(chatOf(7, 2), "still here")).body.accepted).toBe(true);
    expect((await post(chatOf(8, 1), "and here")).body.accepted).toBe(true);
  });

  // Value: protects=strangers (unknown chats, /start, chats waiting for their number) on buckets of their own;
  // fails_when=a flood from unknown chats uses up the budget confirmed chats answer from.
  it("keeps strangers from starving confirmed chats", async () => {
    const answers = await Promise.all(Array.from({ length: 400 }, (_, i) => post(900_000 + i, "hello?")));
    expect(answers.filter((a) => a.status !== 200)).toEqual([]);
    expect((await post(chatOf(9, 0), "Where is the ladder?")).body.accepted).toBe(true);
  });

  // Value: protects=the database pool from unauthenticated traffic: a malformed credential costs no query, the
  // expected hashes are held in memory, and an address sending bad credentials is cut off after 20 a minute;
  // fails_when=every bad request takes a pooled connection, so a stranger exhausts the pool Telegram needs.
  it("checks credentials in memory and cuts off an address that keeps failing", async () => {
    const url = new URL(`${ORIGIN}/hooks/telegram/mtg_${"A".repeat(43)}`);
    const bad = (i: number) => handleHookRoute(new Request(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json", "x-telegram-bot-api-secret-token": i % 2 ? "short" : "B".repeat(43) },
      body: "{}",
    }), url, { storage, ...limits, clientKey: "203.0.113.9", allowRequest: () => limits.allowRequest("203.0.113.9", url.pathname) });
    const counted = await countQueries(e, async () => {
      const statuses: number[] = [];
      for (let i = 0; i < 1000; i++) statuses.push((await bad(i))!.status);
      return statuses;
    });
    expect(counted.count).toBeLessThanOrEqual(1);
    expect(counted.result.slice(0, 20).every((s) => s === 404)).toBe(true);
    expect(counted.result.slice(20).every((s) => s === 429)).toBe(true);
    // Telegram's own address is not touched by that.
    expect((await post(chatOf(11, 0), "still answered")).body.accepted).toBe(true);
  });

  // Value: protects=strangers costing no rows: only an update the bot acts on is recorded for dedupe; fails_when=a
  // flood from unknown chats writes a telegram_updates row each, dropped or not.
  it("records no update for a stranger", async () => {
    const first = nextUpdate;
    for (let i = 0; i < 5000; i++) await post(910_000 + i, "who are you?");
    expect((await e.query(`SELECT count(*)::int AS n FROM telegram_updates WHERE update_id >= $1`, [first])).rows).toEqual([{ n: 0 }]);
  });

  // Value: protects=links, confirmations and replies for different chats never waiting on one brain-wide lock;
  // fails_when=every redemption, confirmation and send in the brain queues behind a single advisory lock.
  it("locks per chat, never brain-wide", async () => {
    const keys: unknown[] = [];
    const query = e.query.bind(e);
    e.query = ((sql: string, params?: unknown[]) => {
      if (sql.includes("pg_advisory_xact_lock")) keys.push(params?.[0]);
      return query(sql, params);
    }) as Engine["query"];
    try {
      const a = await issueLinkCode(e, "m10");
      const b = await issueLinkCode(e, "m11");
      keys.length = 0;
      const [ra, rb] = await Promise.all([redeemLinkCode(e, a.code, "800001", "@a"), redeemLinkCode(e, b.code, "800002", "@b")]);
      expect([ra.outcome, rb.outcome]).toEqual(["unconfirmed", "unconfirmed"]);
      await Promise.all([
        confirmChat(e, "m10", "800001", ra.outcome === "unconfirmed" ? ra.check : null),
        confirmChat(e, "m11", "800002", rb.outcome === "unconfirmed" ? rb.check : null),
      ]);
      const leases = await Promise.all(["800001", "800002"].map((c) => takeSendLease(e, c, async () => true)));
      for (const l of leases) await dropSendLease(e, l!);
    } finally {
      e.query = query;
    }
    const chatKeys = keys.filter((k) => String(k).startsWith("memrain:telegram-chat:"));
    expect(new Set(chatKeys)).toEqual(new Set(["memrain:telegram-chat:800001", "memrain:telegram-chat:800002"]));
    expect(keys.every((k) => /:(800001|800002|[0-9a-f]{64})$/.test(String(k)))).toBe(true);
  });

  // Value: protects=the admin's chat list staying one bounded page with a count and a way on; fails_when=the card
  // loads every chat of every member in one response, or paging skips or repeats a chat.
  it("pages the admin's chat list", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let total = 0;
    for (let page = 0; page < 20; page++) {
      const url = new URL(`${ORIGIN}/admin/api/telegram/chats${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      const res = await handleAdminTelegram(new Request(url.toString()), url, { engine: e, publicUrl: ORIGIN, env: {} });
      const body = (await res!.json()) as { chats: { link_id: string }[]; total: number; next_cursor: string | null };
      expect(body.chats.length).toBeLessThanOrEqual(100);
      seen.push(...body.chats.map((c) => c.link_id));
      total = body.total;
      cursor = body.next_cursor;
      if (cursor === null) break;
    }
    expect(total).toBe(MEMBERS * CHATS_EACH + 2);
    expect(seen).toHaveLength(total);
    expect(new Set(seen).size).toBe(total);
  });

  // Value: protects=expired unconfirmed chats, old link codes and stale send leases leaving in the maintenance
  // cycle, in bounded batches, instead of on every request; fails_when=they pile up once requests stop purging.
  it("purges expired Telegram rows in the cycle", async () => {
    await e.query(`INSERT INTO telegram_chats (chat_id, state, label, member_id, confirm_expires_at, link_id, check_hash)
                   VALUES (700001, 'unconfirmed', '@late', 'm12', now() - interval '1 minute', 'late1', $1)`, ["a".repeat(64)]);
    await e.query(`INSERT INTO telegram_link_codes (code_hash, member_id, expires_at, created_at) VALUES ($1, 'm12', now() - interval '2 days', now() - interval '2 days')`, ["b".repeat(64)]);
    await e.query(`INSERT INTO telegram_send_leases (chat_id, link_id, expires_at) VALUES (700002, 'gone', now() - interval '1 minute')`);
    // Update ids past the 14-day retention go whatever their numbers.
    await e.query(`INSERT INTO telegram_updates (update_id, state, received_at) VALUES (987654321, 'answered', now() - interval '15 days'), (987654357, 'dropped', now() - interval '20 days')`);
    const r = await purgePhase(e);
    expect(r).toMatchObject({ purged_telegram_chats: 1, purged_telegram_codes: 1, purged_telegram_leases: 1, purged_telegram_updates: 2 });
    expect((await e.query(`SELECT 1 FROM telegram_chats WHERE chat_id = 700001`)).rows).toEqual([]);
  });
});

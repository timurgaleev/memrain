/**
 * Acting on the morning digest from Telegram, and reading plain messages with
 * the utility model (core/telegram/intent.ts, actions.ts, job.ts, digest/job.ts).
 * Value: protects=a plain message understood in any language (a question without "?" answered, not saved), a reply
 * to the digest closing exactly that digest's items with an Undo, buttons acting only on the digest they sit under
 * in that chat, and the old rule when the model fails; fails_when=a question is saved as a note, a reply closes a
 * loop the digest did not list, a press or an Undo from another chat changes it, Undo does not reopen, a sent digest
 * has no message id or item list, or a model error drops a message.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout, setSystemTime } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { deterministicEmbedQuery } from "./det-embed.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import type { LlmFn } from "../src/core/llm/haiku.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { setOwnerReadsMembers } from "../src/core/member-isolation.ts";
import { holdUpdate, leaseClock, markConnected, newHookSecrets, saveBotToken, setBotSwitches, takeRedraw } from "../src/core/telegram/store.ts";
import { tryAcquireDbLock } from "../src/core/db-lock.ts";
import { DeferJobError } from "../src/core/jobs/types.ts";
import { runTelegramUpdateJob } from "../src/core/telegram/job.ts";
import { REPLIES } from "../src/core/telegram/reply.ts";
import { itemsMeant, namesTime, parseIntent, withoutWhen } from "../src/core/telegram/intent.ts";
import { publicBase } from "../src/core/digest/destinations.ts";
import { actorFor, asksDay, cleanEntities, digestMarkup, parseCallbackData, spliceEntities, visibleItems, type MessageEntity } from "../src/core/telegram/actions.ts";
import { listLoops } from "../src/core/loops/store.ts";
import { runDigestJob, SendPacer } from "../src/core/digest/job.ts";
import { handleHookRoute } from "../src/http/hooks.ts";

setDefaultTimeout(120_000);

const TOKEN = "123456789:AAH-telegram-test-token_abcdefghijklmnop";
const ORIGIN = "https://brain.example.test";
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTOR_KEK: randomBytes(32).toString("base64"), MEMRAIN_DIGEST: "1", MEMRAIN_PUBLIC_URL: ORIGIN,
  MEMRAIN_CHAT: "1", MEMRAIN_DAILY_BUDGET_USD: "5",
};
const DAY = "2026-12-11";
const WINDOW = `${DAY}T07:00@Europe/Berlin`;
const noSleep = async () => {};
/** Where the owner's notes go. */
const NOTE_SOURCE: string | null = null;

interface Call { method: string; body: Record<string, unknown> }

/** A digest's HTML as Telegram hands it back: plain text, and bold and italic as entities in UTF-16 code units. */
function asTelegram(html: string): { text: string; entities: MessageEntity[] } {
  let text = "";
  const opened: Record<string, number> = {};
  const entities: MessageEntity[] = [];
  for (const m of html.matchAll(/<(\/?)([bi])>|&(amp|lt|gt|quot);|[^<&]+/g)) {
    if (m[2] !== undefined) {
      const type = m[2] === "b" ? "bold" : "italic";
      if (m[1] === "/") entities.push({ type, offset: opened[type]!, length: text.length - opened[type]! });
      else opened[type] = text.length;
    } else if (m[3] !== undefined) text += ({ amp: "&", lt: "<", gt: ">", quot: "\"" } as Record<string, string>)[m[3]]!;
    else text += m[0];
  }
  return { text, entities: entities.sort((a, b) => a.offset - b.offset) };
}
/** The data of the Undo a sent or redrawn message offers. */
const undoOf = (body: Record<string, unknown>): string => (body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> } | undefined)
  ?.inline_keyboard.flat().map((b) => b.callback_data).find((d) => /^[ru]:/.test(d)) ?? "";
/** What each entity covers: the same after a redraw as before it. */
const covered = (t: { text: string; entities: readonly MessageEntity[] }) => t.entities.map((e) => `${e.type}:${t.text.slice(e.offset, e.offset + e.length)}`);
/** A Bot API stand-in: sendMessage answers with a fresh message id; `webhook` is what getWebhookInfo says. */
function fakeTelegram(webhook: Record<string, unknown> = {}) {
  const calls: Call[] = [];
  let nextMessage = 500;
  const fetch: FetchFn = async (url, init) => {
    const m = /^https:\/\/api\.telegram\.org\/bot[^/]+\/(\w+)$/.exec(url);
    if (!m) throw new Error("not the Telegram API");
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ method: m[1]!, body });
    if (m[1] === "getWebhookInfo") return Response.json({ ok: true, result: webhook });
    if (m[1] === "sendMessage") return Response.json({ ok: true, result: { message_id: nextMessage++ } });
    return Response.json({ ok: true, result: true });
  };
  const of = (method: string) => calls.filter((c) => c.method === method);
  return { calls, fetch, sent: () => of("sendMessage"), of };
}

/** The utility model, answering what `answer` returns; records each prompt. */
function intentModel(answer: unknown | (() => never)) {
  const prompts: string[] = [];
  const llm: LlmFn = async (input) => {
    prompts.push(input.user);
    if (typeof answer === "function") (answer as () => never)();
    return { text: JSON.stringify(answer), modelId: "test-haiku" };
  };
  return { llm, prompts };
}

describe("intent and button data", () => {
  // Value: protects=the model's answer read strictly; fails_when=an item number the digest did not list, or an unknown
  // intent, is acted on.
  it("parses the model's answer and refuses what was not listed", () => {
    expect(parseIntent(`{"intent":"question","lang":"ru"}`, [])).toEqual({ kind: "question", lang: "ru" });
    expect(parseIntent(`{"intent":"smalltalk","lang":"xx"}`, [])).toEqual({ kind: "question", lang: "other" });
    expect(parseIntent(`{"intent":"digest_feedback","action":"not_needed","items":[2,1,2],"lang":"de"}`, [1, 2, 3]))
      .toEqual({ kind: "digest_feedback", action: "not_needed", items: [1, 2], lang: "de" });
    expect(parseIntent(`{"intent":"digest_feedback","action":"done","items":[9]}`, [1, 2])).toBeNull();
    expect(parseIntent(`{"intent":"digest_feedback","action":"delete_all","items":"all"}`, [1])).toBeNull();
    expect(parseIntent(`{"intent":"run_tool"}`, [])).toBeNull();
    expect(parseIntent(`{"intent":"digest_feedback","action":"later","items":[1],"until":"2026-12-25","when":" in two weeks ","lang":"en"}`, [1]))
      .toEqual({ kind: "digest_feedback", action: "later", items: [1], lang: "en", until: "2026-12-25", when: "in two weeks" });
    // A day that does not exist is no day.
    expect(parseIntent(`{"intent":"digest_feedback","action":"later","items":[1],"until":"2026-02-30","lang":"en"}`, [1]))
      .toEqual({ kind: "digest_feedback", action: "later", items: [1], lang: "en" });
    expect(parseIntent("not json", [])).toBeNull();
  });

  // Value: protects=the words that say when kept apart from the items; fails_when=an item's number or an exception the
  // model counts among them is lost, and other items are put off; why_new=the model names those words; seam=none
  it("leaves out of a reply only words about time", () => {
    for (const when of ["in 2 weeks", "in two weeks", "until 12 January", "next Monday", "am 3. M\u00E4rz", "in 2 Wochen", "\u0447\u0435\u0440\u0435\u0437 2 \u043D\u0435\u0434\u0435\u043B\u0438", "\u0432 \u043F\u043E\u043D\u0435\u0434\u0435\u043B\u044C\u043D\u0438\u043A", "\u043F\u043E\u0441\u043B\u0435 \u043D\u043E\u0432\u043E\u0433\u043E \u0433\u043E\u0434\u0430"]) {
      expect(withoutWhen(`all ${when}`, when).trim()).toBe("all");
      expect(namesTime(`1 ${when}`, undefined)).toBe(true);
    }
    for (const when of ["2 in two weeks", "1, 3 until Friday", "except 2 in 2 weeks", "from Anna in two weeks", "not 3", "2 tomorrow", "tomorrow 2", "2 am Montag", "2 \u0447\u0435\u0440\u0435\u0437 2 \u043D\u0435\u0434\u0435\u043B\u0438"]) expect(withoutWhen(`all ${when}`, when)).toBe(`all ${when}`);
    for (const when of ["until May 2", "until 2 May", "until 2 May 2027"]) expect(withoutWhen(`later 1 ${when}`, when).trim()).toBe("later 1");
    expect(namesTime("1 later", undefined)).toBe(false);
    expect(namesTime("later 1", "later")).toBe(false);
    // The verb is no month, whatever the model says.
    expect(namesTime("I may put 1 off", "may")).toBe(false);
    for (const when of ["until May", "in May", "2 May"]) expect(namesTime(`put 1 off ${when}`, when)).toBe(true);
    expect(namesTime("1 en dos semanas", "en dos semanas")).toBe(true);
    const question = "Which ones?\n1. Call on 1 January\n\nWrite for example: later 1, 3 until 21 January. Or: later all until 21 January.";
    const year = new Date().getUTCFullYear();
    expect([asksDay(question, `${year}-01-21`), asksDay(question, `${year}-01-01`), asksDay(question.replaceAll("21 January", `21 January ${year + 1}`), `${year}-01-21`)]).toEqual([true, false, false]);
    // Asked in December about January, answered in January.
    setSystemTime(new Date("2027-01-01T08:00:00Z"));
    try {
      expect([asksDay("Which?\n\nWrite: later 1 until 15 January 2027.", "2027-01-15"), asksDay("Which?\n\nWrite: later 1 until 15 January 2028.", "2027-01-15")]).toEqual([true, false]);
    } finally {
      setSystemTime();
    }
    expect(itemsMeant("all", [1, 2, 3].map((n) => ({ n, loop: { loop_type: "unanswered_inbound", summary: `s${n}` } })), withoutWhen("all later, not 2 tomorrow", "2 tomorrow"))).toBeNull();
    const list = [1, 2, 3].map((n) => ({ n, loop: { loop_type: "unanswered_inbound", summary: `s${n}` } }));
    for (const said of ["all except 2 in two weeks", "all, not 2, in two weeks", "all but 2 later"]) expect(itemsMeant("all", list, withoutWhen(said, "in two weeks"))).toBeNull();
    expect(itemsMeant("all", list, withoutWhen("all in 2 weeks", "in 2 weeks"))).toEqual(list);
  });

  // Value: protects=callback_data trusted for one action and one id only; fails_when=extra text, another letter or a
  // huge number is accepted.
  it("reads one action and one id from callback data", () => {
    expect(parseCallbackData("n:42")).toEqual({ kind: "not_needed", loopId: 42 });
    expect(parseCallbackData("u:7:1798700000123")).toEqual({ kind: "undo", updateId: 7, answer: "2026-12-31T06:53:20.123Z" });
    expect(parseCallbackData("r:42:1798700000123")).toEqual({ kind: "reopen", loopId: 42, answer: "2026-12-31T06:53:20.123Z" });
    // A button from before an Undo named its answer: under the digest it redraws the item, under a reply it says where to go.
    expect(parseCallbackData("r:42")).toEqual({ kind: "reopen", loopId: 42, answer: null });
    expect(parseCallbackData("u:7")).toEqual({ kind: "undo", updateId: 7, answer: null });
    for (const bad of ["x:1", "n:1;d:2", "n:", "n:-1", "n:99999999999999999", " n:1", "u:7:99", "n:1:1798700000123", "r:1:99", "r:1:17987000001234"]) expect(parseCallbackData(bad)).toBeNull();
  });

  // Value: protects=buttons offered only for items the owner may change; fails_when=an item in a source someone else
  // holds gets buttons.
  it("offers buttons only for items in the write scope", () => {
    const item = (id: number, sourceId: string) => ({ id, sourceId, summary: "x", loopType: "unanswered_inbound", openedAt: "", dueAt: null, remind: false });
    const markup = digestMarkup([item(1, "held"), item(2, "own")], ["own"]);
    expect(markup!.inline_keyboard).toEqual([[{ text: "2 ✓ Done", callback_data: "d:2" }, { text: "2 ✕ No need", callback_data: "n:2" }, { text: "2 ⏰ Later", callback_data: "l:2" }]]);
    expect(digestMarkup([item(1, "held")], ["own"])).toBeNull();
  });

  // Value: protects=a digest cut to one Telegram message recording only the items its reader could see; fails_when=an
  // item cut off the end gets a button or is closed by "all".
  it("records only the numbered items that survived the cut", () => {
    const cut = "☀️ <b>Good morning.</b> 3 things wait for you\n\n<b>🤝 Your promises</b>\n1. <b>A</b> — x\n<i>since 9 Dec</i>\n2. b\n<i>since 9 Dec</i>\n…";
    expect(visibleItems(["a", "b", "c"], cut)).toEqual(["a", "b"]);
    expect(visibleItems(["a"], "Good morning.\n11. not one")).toEqual([]);
  });

  // Value: protects=the digest's bold and italics surviving a tap; fails_when=a mark inserted after an emoji (two
  // UTF-16 units) shifts the wrong entities, an entity starting at the mark swallows it, or one spanning it is not
  // extended.
  it("moves entities around an inserted or replaced mark", () => {
    const t = asTelegram("☀️ <b>Good morning.</b> 1 thing\n\n<b>✉️ Waiting on you</b>\n2. <b>Cora</b> — Staging\n<i>since 16 Dec</i>\nend");
    expect(t.text.startsWith("☀️ Good morning.")).toBe(true);
    expect(t.entities[0]).toEqual({ type: "bold", offset: 3, length: 13 });
    const at = t.text.indexOf("2. ") + 3;
    const marked = { text: `${t.text.slice(0, at)}✓ ${t.text.slice(at)}`, entities: spliceEntities(t.entities, at, 0, 2) };
    expect(covered(marked)).toEqual(covered(t));
    expect(marked.text).toContain("2. ✓ Cora — Staging");
    // ✓ replaced by ✕: same length, nothing moves.
    const swapped = { text: `${marked.text.slice(0, at)}✕ ${marked.text.slice(at + 2)}`, entities: spliceEntities(marked.entities, at, 2, 2) };
    expect(covered(swapped)).toEqual(covered(t));
    // Removed again: back to the original.
    expect(spliceEntities(marked.entities, at, 2, 0)).toEqual(t.entities);
    // An entity spanning the insertion grows; one ending right at it does not.
    expect(spliceEntities([{ type: "bold", offset: 0, length: 10 }, { type: "italic", offset: 0, length: 4 }], 4, 0, 2))
      .toEqual([{ type: "bold", offset: 0, length: 12 }, { type: "italic", offset: 0, length: 4 }]);
  });

  // Value: protects=entities from a callback being untrusted input; fails_when=a link that leaves this Memrain, a mention, a negative or
  // fractional offset, or one past the text's end is passed on to editMessageText.
  it("keeps only plain, in-range entities", () => {
    const raw = [
      { type: "bold", offset: 0, length: 3 }, { type: "text_link", offset: 0, length: 3, url: "https://evil.test" },
      { type: "italic", offset: -1, length: 2 }, { type: "italic", offset: 1.5, length: 1 }, { type: "italic", offset: 2, length: 9 },
      { type: "italic", offset: 2, length: 0 }, "bold", null, { type: "italic", offset: 4, length: 1, extra: "x" },
    ];
    expect(cleanEntities(raw, "abcde", ORIGIN)).toEqual([{ type: "bold", offset: 0, length: 3 }, { type: "italic", offset: 4, length: 1 }]);
    expect(cleanEntities("nope", "abcde", ORIGIN)).toEqual([]);
    expect(cleanEntities(Array.from({ length: 500 }, () => ({ type: "bold", offset: 0, length: 1 })), "abcde", ORIGIN)).toHaveLength(200);
    const linked = (url: unknown, base: string | null = ORIGIN) => cleanEntities([{ type: "text_link", offset: 0, length: 3, url }], "abcde", base).length;
    expect([`${ORIGIN}/app/#promises/owe`, `${ORIGIN}/admin/#promises`].map((u) => linked(u))).toEqual([1, 1]);
    for (const url of [`${ORIGIN}.evil.test/app/`, `https://me@brain.example.test/app/`, `${ORIGIN}/s/x`, "javascript:alert(1)", "tg://user?id=1", undefined]) expect([url, linked(url)]).toEqual([url, 0]);
    expect(linked(`${ORIGIN}/app/`, null)).toBe(0);
    // A public address no browser can read gives no links, instead of stopping the edit.
    for (const base of ["https://brain.example.test:99999", "https://brain.example.test:"]) expect([base, publicBase({ MEMRAIN_PUBLIC_URL: base })]).toEqual([base, null]);
    expect(linked(`${ORIGIN}/app/`, publicBase({ MEMRAIN_PUBLIC_URL: "https://brain.example.test:99999" }))).toBe(0);
    expect(publicBase({ MEMRAIN_PUBLIC_URL: "https://brain.example.test:8443/" })).toBe("https://brain.example.test:8443");
    // A boundary inside an emoji's surrogate pair would make Telegram refuse the edit.
    expect(cleanEntities([{ type: "bold", offset: 1, length: 1 }, { type: "bold", offset: 0, length: 1 }, { type: "italic", offset: 0, length: 2 }], "😀x", ORIGIN))
      .toEqual([{ type: "italic", offset: 0, length: 2 }]);
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`Telegram digest actions (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  let n = 0;
  let update = 9000;
  const ids: Record<string, number> = {};
  const loop = async (source: string, key: string, type = "unanswered_inbound") => {
    await putPage(db.storage, { slug: `mail/${key.toLowerCase().replace(/_/g, "-")}`, markdown_body: key, title: key, source_id: source, written_by: "connector-mail" });
    const r = await e.query<{ id: number }>(
      `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, opened_at, last_activity_at)
       VALUES ($1, $2, $3, 'deterministic', 'mail', $4, $5, '2026-12-09T09:00:00Z', '2026-12-09T09:00:00Z') RETURNING id`,
      [source, `k${n++}`, type, `mail/${key.toLowerCase().replace(/_/g, "-")}`, `Reply owed: ${key}`],
    );
    ids[key] = Number(r.rows[0]!.id);
  };
  const state = async (key: string) => (await e.query<{ status: string; closed_by: string | null; reply_check: string | null; reply_check_reason: string | null }>(
    `SELECT status, closed_by, reply_check, reply_check_reason FROM open_loops WHERE id = $1`, [ids[key]])).rows[0]!;
  const job = (chat: string, member: string | null, payload: Record<string, unknown>, tg: ReturnType<typeof fakeTelegram>, llm?: LlmFn, chat_?: { sonnetFn: SonnetFn }) =>
    runTelegramUpdateJob(db.storage, { update_id: update++, chat_id: chat, member_id: member, link_id: `l${chat}`, ...payload }, {
      env: ENV, fetch: tg.fetch, sendRetryDelaysMs: [1], ...(llm ? { intentLlm: llm } : {}),
      ...(chat_ ? { chat: { ...chat_, embedFn: null, embedQuery: deterministicEmbedQuery } } : {}),
    });
  /** The hold of a run that died or froze runs out: the next run may take its update. */
  const expireClaims = () => e.query(`UPDATE cycle_locks SET ttl_expires_at = now() - interval '1 second', last_refreshed_at = now() - interval '1 hour' WHERE id LIKE 'telegram:%'`);
  const over = <T extends object>(o: T, patch: Partial<Record<keyof T, unknown>>): T => new Proxy(o, {
    get: (t, k) => { const v = k in patch ? patch[k as keyof T] : t[k as keyof T]; return typeof v === "function" && !(k in patch) ? v.bind(t) : v; },
  });
  const delivery = async (recipient: string, chat: number) => (await e.query<{ message_id: unknown; loop_ids: unknown }>(
    `SELECT message_id, loop_ids FROM digest_deliveries WHERE recipient = $1 AND chat_id = $2 AND day = $3::date`, [recipient, chat, DAY])).rows[0]!;
  const asIds = (v: unknown) => (Array.isArray(v) ? v : String(v).replace(/[{}]/g, "").split(",")).map(Number);
  let digestText = "";
  let digest = { text: "", entities: [] as MessageEntity[] };
  let digestMessage = 0;
  let ownerItems: number[] = [];
  const hook = newHookSecrets();

  beforeAll(async () => {
    db = await open();
    e = db.storage.engine();
    await registerSource(e, { id: "own", kind: "vault", pathPrefix: "/own" });
    await saveBotToken(e, TOKEN, "brain_bot", ENV);
    await markConnected(e, hook.pathHash, hook.secretHash);
    await setBotSwitches(e, { enabled: true });
    // The owner's two confirmed chats: a digest, a press or an Undo belongs to the chat it was sent in.
    for (const chat of [11, 21]) {
      await e.query(`INSERT INTO telegram_chats (chat_id, state, label, link_id, member_id, approved_at) VALUES ($1, 'approved', $2, $3, NULL, now())`,
        [chat, `@c${chat}`, `l${chat}`]);
    }
    await loop("own", "ORA_A");
    await loop("own", "ORA_B");
    await loop("own", "ORA_C");
  });
  afterAll(async () => {
    await db.close();
  });

  // Value: protects=a digest sent with buttons only once Telegram delivers presses here, its message id and numbered
  // loop ids recorded; fails_when=the old message-only webhook is left as it is, buttons go out before presses can
  // arrive, or the delivery row lacks the message id or the item order.
  it("points the webhook for button presses, then records the digest's message and items", async () => {
    const tg = fakeTelegram({ url: `${ORIGIN}/hooks/telegram/${hook.pathToken}`, allowed_updates: ["message"] });
    const r = await runDigestJob(e, { daemon: "digest", sourceId: "operator", window: WINDOW }, { env: ENV, fetch: tg.fetch, sleep: noSleep, pacer: new SendPacer(0, () => 0, noSleep) });
    expect(r).toMatchObject({ chats: { "11": "sent", "21": "sent" } });
    expect(tg.of("setWebhook")[0]!.body.allowed_updates).toEqual(["message", "callback_query"]);
    const sent = tg.sent().find((c) => c.body.chat_id === "11")!;
    expect(sent.body.parse_mode).toBe("HTML");
    expect(String(sent.body.text)).toContain("<b>✉️ Waiting on you</b>\n1. Reply owed: ORA_A\n<i>since 9 Dec</i>");
    // From here on the digest is what Telegram hands back: plain text and entities.
    digest = asTelegram(String(sent.body.text));
    digestText = digest.text;
    const row = await delivery("operator", 11);
    digestMessage = Number(row.message_id);
    expect(digestMessage).toBe(500);
    ownerItems = asIds(row.loop_ids);
    expect(ownerItems).toEqual([ids.ORA_A!, ids.ORA_B!, ids.ORA_C!]);
    const keyboard = (sent.body.reply_markup as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard;
    expect(keyboard.map((row) => row.map((b) => b.callback_data))).toEqual(ownerItems.map((id) => [`d:${id}`, `n:${id}`, `l:${id}`]));
  });

  // Value: protects=a question in Russian without a question mark reaching the chat engine; fails_when=it is saved as
  // a note (the message that started this work was).
  it("answers a Russian question without ? instead of saving it", async () => {
    const tg = fakeTelegram();
    const model = intentModel({ intent: "question", action: null, items: null, lang: "ru" });
    let turns = 0;
    const sonnetFn: SonnetFn = async () => {
      turns++;
      return { text: JSON.stringify({ answer: "Nothing.", citations: [], gaps: [] }), modelId: "eu.anthropic.claude-haiku-5-5", usage: { inputTokens: 1, outputTokens: 1 } };
    };
    const r = await job("11", null, { text: "\u0427\u0442\u043E \u0442\u044B \u0441\u043E\u0445\u0440\u0430\u043D\u0438\u043B", at: "2026-12-11T08:00:00Z" }, tg, model.llm, { sonnetFn });
    expect(r).toMatchObject({ outcome: "answered" });
    expect(turns).toBeGreaterThan(0);
    expect((await e.query(`SELECT slug FROM pages WHERE slug LIKE 'telegram/%'`)).rows).toEqual([]);
    expect(tg.sent()[0]!.body.text).not.toBe("\u0421\u043E\u0445\u0440\u0430\u043D\u0438\u043B \u0432 \u0437\u0430\u043C\u0435\u0442\u043A\u0438.");
  });

  // Value: protects=the old rule when the model fails; fails_when=a model error loses the message or answers nothing.
  it("falls back to the rule when the model fails", async () => {
    const tg = fakeTelegram();
    const broken = intentModel(() => { throw new Error("bedrock down"); });
    const r = await job("11", null, { text: "\u041A\u0443\u043F\u0438\u0442\u044C \u043C\u043E\u043B\u043E\u043A\u043E", at: "2026-12-11T08:00:00Z" }, tg, broken.llm);
    expect(r).toMatchObject({ outcome: "saved" });
    expect(tg.sent()[0]!.body.text).toBe("\u0421\u043E\u0445\u0440\u0430\u043D\u0438\u043B \u0432 \u0437\u0430\u043C\u0435\u0442\u043A\u0438.");
    expect((await e.query(`SELECT count(*)::int AS n FROM pages WHERE slug LIKE 'telegram/%'`)).rows).toEqual([{ n: 1 }]);
  });

  // Value: protects=a reply to the digest closing exactly the items that digest listed, as the owner's verdict, with an
  // Undo; fails_when=a loop opened after the digest is closed, the closes lack their reason, or no Undo is offered.
  it("closes the digest's items on \"\u041C\u043D\u0435 \u043D\u0435 \u043D\u0443\u0436\u043D\u043E \u043E\u0442\u0432\u0435\u0447\u0430\u0442\u044C \u043D\u0430 \u0432\u0441\u0435 \u044D\u0442\u0438 \u0438\u043C\u0435\u0439\u043B\u044B\" and offers Undo", async () => {
    await loop("own", "ORA_LATER");
    const tg = fakeTelegram();
    const model = intentModel({ intent: "digest_feedback", action: "not_needed", items: "all", lang: "ru" });
    const u = update;
    const r = await job("11", null, { text: "\u041C\u043D\u0435 \u043D\u0435 \u043D\u0443\u0436\u043D\u043E \u043E\u0442\u0432\u0435\u0447\u0430\u0442\u044C \u043D\u0430 \u0432\u0441\u0435 \u044D\u0442\u0438 \u0438\u043C\u0435\u0439\u043B\u044B", reply_to: { message_id: digestMessage, text: digestText } }, tg, model.llm);
    expect(r).toMatchObject({ outcome: "digest_feedback" });
    expect(model.prompts[0]).toContain("1. Reply owed: ORA_A");
    expect(model.prompts[0]).not.toContain("ORA_LATER");
    for (const key of ["ORA_A", "ORA_B", "ORA_C"]) {
      expect(await state(key)).toEqual({ status: "dropped", closed_by: "owner_not_needed", reply_check: "not_needed", reply_check_reason: "owner: not needed" });
    }
    expect((await state("ORA_LATER")).status).toBe("open");
    const reply = tg.sent()[0]!.body;
    expect(String(reply.text).split("\n")[0]).toBe("\u041F\u043E\u043D\u044F\u043B — \u043E\u0442\u043C\u0435\u0442\u0438\u043B \u043A\u0430\u043A \u043D\u0435\u043D\u0443\u0436\u043D\u043E\u0435: 1, 2, 3.");
    expect(reply.reply_markup).toEqual({ inline_keyboard: [[{ text: "\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C", callback_data: undoOf(reply) }]] });
    expect(undoOf(reply)).toMatch(new RegExp(`^u:${u}:\\d{13}$`));
    // The waiting list shows why each one closed.
    const dropped = await listLoops(e, undefined, { status: "dropped" });
    expect(dropped.filter((l) => l.closed_by === "owner_not_needed").map((l) => l.id).sort()).toEqual([...ownerItems].sort());

    // An Undo pressed (or forged) in another chat does nothing.
    const elsewhere = fakeTelegram();
    await job("21", null, { callback: { id: "cb0", data: undoOf(reply), message_id: 777, text: "x" } }, elsewhere);
    expect((await state("ORA_A")).status).toBe("dropped");
    expect(elsewhere.of("answerCallbackQuery")[0]!.body.text).toBe("This button no longer works.");

    // An Undo from before buttons said which answer they take back changes nothing, and says where to bring an item back.
    const old = fakeTelegram();
    await job("11", null, { callback: { id: "cb0b", data: `u:${u}`, message_id: 777, text: String(reply.text) } }, old);
    expect((await state("ORA_A")).status).toBe("dropped");
    expect(String(old.of("answerCallbackQuery")[0]!.body.text)).toContain("What Memrain set aside, Bring back");
    expect(old.of("editMessageText")).toEqual([]);

    // Undo puts exactly them back.
    const undo = fakeTelegram();
    const bold = [{ type: "bold", offset: 0, length: 5 }];
    await job("11", null, { callback: { id: "cb1", data: undoOf(reply), message_id: 777, text: String(reply.text), entities: bold } }, undo);
    for (const key of ["ORA_A", "ORA_B", "ORA_C"]) expect((await state(key)).status).toBe("open");
    expect(undo.of("answerCallbackQuery")[0]!.body.text).toBe("Back on the list.");
    const undone = undo.of("editMessageText")[0]!.body;
    expect(undone.reply_markup).toEqual({ inline_keyboard: [] });
    expect(String(undone.text).endsWith("\n\n↩ Back on the list.")).toBe(true);
    expect(undone.entities).toEqual(bold);
    expect(undone.parse_mode).toBeUndefined();
  });

  // Value: protects=a reply that waited out a rate limit going out with its Undo; fails_when=only its text is kept;
  // why_new=the rate limit case in telegram_member sends an answer, which has no button; seam=none
  it("sends a rate-limited reply again with its Undo", async () => {
    const said = { update_id: update, text: "I don't need to answer 1", reply_to: { message_id: digestMessage, text: digestText } };
    const model = intentModel({ intent: "digest_feedback", action: "not_needed", items: [1], lang: "en" });
    const limited = fakeTelegram();
    let refused: Record<string, unknown> = {};
    const fetch: FetchFn = async (url, init) => {
      if (!url.endsWith("/sendMessage")) return limited.fetch(url, init);
      refused = JSON.parse(String(init.body)) as Record<string, unknown>;
      return Response.json({ ok: false, error_code: 429, parameters: { retry_after: 90 } }, { status: 429 });
    };
    await expect(job("11", null, said, { ...limited, fetch }, model.llm)).rejects.toBeInstanceOf(DeferJobError);
    const again = fakeTelegram();
    await job("11", null, said, again, model.llm);
    expect(undoOf(refused)).toStartWith(`u:${said.update_id}:`);
    expect(again.sent()[0]!.body).toMatchObject({ text: refused.text, reply_markup: refused.reply_markup });
    expect(model.prompts).toHaveLength(1);
    await job("11", null, { callback: { id: "cb0c", data: undoOf(again.sent()[0]!.body), message_id: 777, text: "x" } }, fakeTelegram());
    expect((await state("ORA_A")).status).toBe("open");
  });

  // Value: protects=what a person answered after a run that stopped before its reply was sent; fails_when=the next run reads the
  // message again, or builds the reply from the items as they are by then, so that its Undo takes the later answer back;
  // why_new=the rate limit case above keeps its reply only once Telegram refused it
  it("repeats the reply saved with the change after a stop, and its Undo leaves a later answer alone", async () => {
    const said = { update_id: update, text: "I don't need to answer all these emails", reply_to: { message_id: digestMessage, text: digestText } };
    const model = intentModel({ intent: "digest_feedback", action: "not_needed", items: "all", lang: "en" });
    const first = fakeTelegram();
    let kept: string | null = null;
    const fetch: FetchFn = async (url, init) => {
      if (url.endsWith("/sendMessage")) kept = (await e.query<{ pending_reply: string | null }>(`SELECT pending_reply FROM telegram_updates WHERE update_id = $1`, [said.update_id])).rows[0]!.pending_reply;
      return first.fetch(url, init);
    };
    await job("11", null, said, { ...first, fetch }, model.llm);
    const reply = first.sent()[0]!.body;
    const stopped = (pending: string | null) => e.query(`UPDATE telegram_updates SET state = 'answering', pending_reply = $2 WHERE update_id = $1`, [said.update_id, pending]);
    await stopped(kept);
    await e.query(`UPDATE open_loops SET status = 'done', closed_by = 'owner_done', closed_at = now() + interval '1 second' WHERE id = $1`, [ids.ORA_A]);
    const again = fakeTelegram();
    await job("11", null, said, again, model.llm);
    expect(again.sent()[0]!.body).toMatchObject({ text: reply.text, reply_markup: reply.reply_markup });
    expect(model.prompts).toHaveLength(1);

    // A change without its reply, as the release before kept it: neither read again nor offered to be taken back.
    await stopped(null);
    const bare = fakeTelegram();
    await job("11", null, said, bare, model.llm);
    expect(bare.sent()[0]!.body.text).toBe("Your answer about these items is saved.");
    expect(bare.sent()[0]!.body.reply_markup).toBeUndefined();
    expect(model.prompts).toHaveLength(1);

    await job("11", null, { callback: { id: "cb0d", data: undoOf(again.sent()[0]!.body), message_id: 777, text: "x" } }, fakeTelegram());
    expect((await state("ORA_A")).status).toBe("done");
    for (const key of ["ORA_B", "ORA_C"]) expect((await state(key)).status).toBe("open");
    await e.query(`UPDATE open_loops SET status = 'open', closed_by = NULL, closed_at = NULL WHERE id = $1`, [ids.ORA_A]);
  });

  // Value: protects=an answer a person took back, when the worker that lost the job wakes up late; fails_when=the late run applies
  // the message again, sends a second reply, or moves the finished update back to answering, whether its signal says it
  // lost the job or not; why_new=the case above stops a run, it never has two at once; seam=intentLlm, the model stand-in.
  it("a run that lost the job changes nothing once another finished it", async () => {
    for (const told of [true, false]) {
      const said = { update_id: update, text: "I don't need to answer all these emails", reply_to: { message_id: digestMessage, text: digestText } };
      const model = intentModel({ intent: "digest_feedback", action: "not_needed", items: "all", lang: "en" });
      let resume = () => {}, asked = () => {};
      const go = new Promise<void>((r) => { resume = r; });
      const begun = new Promise<void>((r) => { asked = r; });
      const lost = new AbortController();
      const late = fakeTelegram();
      const orphan = runTelegramUpdateJob(db.storage, { chat_id: "11", member_id: null, link_id: "l11", ...said }, {
        env: ENV, fetch: late.fetch, sendRetryDelaysMs: [1], intentLlm: async (input) => { asked(); await go; return model.llm(input); },
      }, lost.signal);
      await begun;
      if (told) lost.abort(new Error("lost the claim"));
      await expireClaims();
      const current = fakeTelegram();
      await job("11", null, said, current, model.llm);
      expect((await state("ORA_A")).status).toBe("dropped");
      await job("11", null, { callback: { id: "cb0f", data: undoOf(current.sent()[0]!.body), message_id: 777, text: "x" } }, fakeTelegram());
      expect((await state("ORA_A")).status).toBe("open");
      resume();
      const end = await orphan.catch((err: Error) => err.message);
      for (const key of ["ORA_A", "ORA_B", "ORA_C"]) expect((await state(key)).status).toBe("open");
      expect(late.sent()).toHaveLength(0);
      expect((await e.query(`SELECT state, pending_reply FROM telegram_updates WHERE update_id = $1`, [said.update_id])).rows).toEqual([{ state: "answered", pending_reply: null }]);
      expect(end).toEqual(told ? "lost the claim" : { update_id: said.update_id, skipped: "answered" });
    }
  });

  // Value: protects=a later press, when an earlier press runs a second time or late; fails_when=a button's change is saved apart
  // from its answer, so the next run of it changes the item again; why_new=no other test runs one press twice.
  it("a button press run twice acts once", async () => {
    await e.query(`UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL WHERE id = $1`, [ids.ORA_A]);
    const press = { update_id: update, callback: { id: "cb0g", data: `d:${ids.ORA_A}`, message_id: digestMessage, text: digestText, entities: digest.entities } };
    // The first run stops at the first call to Telegram: its change is saved by then.
    const stopped: FetchFn = () => new Promise(() => {});
    void runTelegramUpdateJob(db.storage, { chat_id: "11", member_id: null, link_id: "l11", ...press }, { env: ENV, fetch: stopped });
    for (let i = 0; i < 200 && (await state("ORA_A")).status === "open"; i++) await Bun.sleep(20);
    expect((await state("ORA_A")).status).toBe("done");
    // Its person puts the item back meanwhile.
    await e.query(`UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL WHERE id = $1`, [ids.ORA_A]);
    await expireClaims();
    const again = fakeTelegram();
    expect(await job("11", null, press, again)).toMatchObject({ outcome: "button", toast: "Done ✓" });
    expect((await state("ORA_A")).status).toBe("open");
    // The stopped run left the old buttons: this one draws the message as the items stand now, once.
    expect(again.of("editMessageText")).toHaveLength(1);
    expect(again.of("editMessageText")[0]!.body).toMatchObject({ message_id: digestMessage, text: digestText, reply_markup: { inline_keyboard: ownerItems.map((_, i) => expect.arrayContaining([expect.objectContaining({ text: `${i + 1} ✓ Done` })])) } });
    const third = fakeTelegram();
    expect(await job("11", null, press, third)).toMatchObject({ skipped: "answered" });
    expect(third.calls).toHaveLength(0);
  });

  // Value: protects=the marks and the Undo after a press whose server stopped; fails_when=the retry of a press, or of an Undo under
  // a reply, sends no redraw; why_new=the case above puts the item back, so its redraw shows no mark; seam=none
  it("draws the buttons a stopped run left undrawn", async () => {
    const stops = async (press: Record<string, unknown>) => {
      let told = () => {};
      const begun = new Promise<void>((r) => { told = r; });
      void runTelegramUpdateJob(db.storage, { chat_id: "11", member_id: null, link_id: "l11", ...press }, { env: ENV, fetch: () => { told(); return new Promise(() => {}); } });
      await begun;
      await expireClaims();
      const again = fakeTelegram();
      await job("11", null, press, again);
      return again.of("editMessageText").map((c) => c.body);
    };
    const [marked] = await stops({ update_id: ++update, callback: { id: "cb0h", data: `d:${ids.ORA_A}`, message_id: digestMessage, text: digestText, entities: digest.entities } });
    expect((await state("ORA_A")).status).toBe("done");
    expect(String(marked!.text)).toContain("1. ✓ Reply owed: ORA_A");
    expect(undoOf(marked!)).toStartWith(`r:${ids.ORA_A}:`);
    await job("11", null, { callback: { id: "cb0i", data: undoOf(marked!), message_id: digestMessage, text: String(marked!.text) } }, fakeTelegram());

    const said = fakeTelegram();
    await job("11", null, { text: "I don't need to answer 1", reply_to: { message_id: digestMessage, text: digestText } }, said,
      intentModel({ intent: "digest_feedback", action: "not_needed", items: [1], lang: "en" }).llm);
    const [undone] = await stops({ update_id: ++update, callback: { id: "cb0j", data: undoOf(said.sent()[0]!.body), message_id: 777, text: "x" } });
    expect((await state("ORA_A")).status).toBe("open");
    expect(undone).toMatchObject({ message_id: 777, text: "x\n\n↩ Back on the list.", reply_markup: { inline_keyboard: [] } });
  });

  // Value: protects=one reply, one page, one paid answer and the person's later change, wherever a run of a message stops and
  // another run of it starts; fails_when=two runs work on one message at the same time, or a run whose hold ended still writes
  // or sends; why_new=the cases around it stop a run at one place each, and every fix there left the next place open;
  // seam=leaseClock, the clock a send's start is measured by.
  it("one run works on a message at a time, wherever the first one stops", async () => {
    const clock = leaseClock.now;
    const sonnetFn = () => { let turns = 0; const fn: SonnetFn = async () => { turns++; return { text: JSON.stringify({ answer: "In the shed.", citations: [], gaps: [] }), modelId: "eu.anthropic.claude-haiku-5-5", usage: { inputTokens: 1, outputTokens: 1 } }; }; return { fn, turns: () => turns }; };
    const reopen = () => e.query(`UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL WHERE id = $1`, [ids.ORA_A]);
    const digestOn = () => e.query(`UPDATE telegram_bot SET owner_digest = true WHERE id = 1`);
    const at = "2026-12-11T08:00:00Z";
    const slugOf = (id: number) => `telegram/2026-12-11-${id}`;
    /** One message of each kind, what its person does after it was handled, and what must still hold then. */
    const kinds: Record<string, { payload: () => Record<string, unknown>; reset?: () => Promise<unknown>; later: (id: number) => Promise<unknown>; kept: (id: number) => Promise<unknown>; is: unknown }> = {
      note: {
        payload: () => ({ text: "/note Buy a hose", at }),
        later: (id) => putPage(db.storage, { slug: slugOf(id), type: "note", title: "Hose", markdown_body: "Buy a green hose", ...(NOTE_SOURCE ? { source_id: NOTE_SOURCE } : {}) }),
        kept: async (id) => (await e.query(`SELECT p.markdown_body AS body, (SELECT count(*)::int FROM page_versions v WHERE v.slug = p.slug) AS versions FROM pages p WHERE p.slug = $1`, [slugOf(id)])).rows,
        is: [{ body: "Buy a green hose", versions: 2 }],
      },
      question: { payload: () => ({ text: "/ask Where is the hose?", at }), reset: () => e.query(`UPDATE telegram_chats SET thread_id = NULL WHERE chat_id = 11`), later: async () => {}, kept: async () => null, is: null },
      command: { payload: () => ({ text: "/digest off" }), reset: digestOn, later: digestOn, kept: async () => (await e.query(`SELECT owner_digest AS on FROM telegram_bot WHERE id = 1`)).rows, is: [{ on: true }] },
      button: { payload: () => ({ callback: { id: "cb0p", data: `d:${ids.ORA_A}`, message_id: digestMessage, text: digestText, entities: digest.entities } }), reset: reopen, later: reopen, kept: async () => (await state("ORA_A")).status, is: "open" },
      feedback: { payload: () => ({ text: "I don't need to answer 1", reply_to: { message_id: digestMessage, text: digestText } }), reset: reopen, later: reopen, kept: async () => (await state("ORA_A")).status, is: "open" },
    };
    const start = (id: number, payload: Record<string, unknown>, tg: ReturnType<typeof fakeTelegram>, sonnet: ReturnType<typeof sonnetFn>, stop?: { at: number; reached: (where: string) => void; go: Promise<void> }) => {
      let calls = 0;
      const pause = async (where: string) => { if (stop !== undefined && ++calls === stop.at) { stop.reached(where); await stop.go; } };
      const engine = over(e, {
        query: async (sql: string, params?: unknown[]) => { const r = await e.query(sql, params); await pause("a query"); return r; },
        transaction: async (fn: (tx: Engine) => Promise<unknown>) => { const r = await e.transaction(fn); await pause("a transaction"); return r; },
      });
      const model = intentModel({ intent: "digest_feedback", action: "not_needed", items: [1], lang: "en" });
      return runTelegramUpdateJob(over(db.storage, { engine: () => engine }), { update_id: id, chat_id: "11", member_id: null, link_id: "l11", ...payload }, {
        env: ENV, sendRetryDelaysMs: [1],
        fetch: async (url, init) => {
          const method = url.split("/").at(-1)!;
          if (method === "sendChatAction") return tg.fetch(url, init);
          await pause(`before ${method}`);
          const r = await tg.fetch(url, init);
          await pause(`after ${method}`);
          return r;
        },
        intentLlm: async (input) => { const r = await model.llm(input); await pause("the reading"); return r; },
        chat: { sonnetFn: async (c) => { const r = await sonnet.fn(c); await pause("the answer"); return r; }, embedFn: null, embedQuery: deterministicEmbedQuery },
      }).then((r) => ({ ...r }), (err: unknown) => err instanceof DeferJobError ? { deferred: true } : { error: String(err) }) as Promise<Record<string, unknown>>;
    };
    try {
      for (const [kind, k] of Object.entries(kinds)) for (const died of [false, true]) for (let stopAt = 1; ; stopAt++) {
        await k.reset?.();
        const id = ++update;
        const payload = k.payload();
        const tg = fakeTelegram();
        const sonnet = sonnetFn();
        let where = "";
        let go = () => {}, reached = () => {};
        const resumed = new Promise<void>((r) => { go = r; });
        const stopped = new Promise<void>((r) => { reached = r; });
        const first = start(id, payload, tg, sonnet, { at: stopAt, reached: (w) => { where = w; reached(); }, go: resumed });
        await Promise.race([stopped, first]);
        if (where === "") break;
        const begun = tg.sent().length + (where === "before sendMessage" ? 1 : 0);
        const answering = kind === "question" && (await e.query(`SELECT 1 FROM telegram_updates WHERE update_id = $1 AND state = 'answering' AND pending_reply IS NULL`, [id])).rows.length > 0;
        const seen = { kind, died, stopAt, where };
        if (died) {
          await expireClaims();
          leaseClock.now = () => clock() + 61_000;
        }
        const second = await start(id, payload, tg, sonnet);
        if (died) expect({ ...seen, deferred: second.deferred, error: second.error }).toEqual({ ...seen, deferred: undefined, error: undefined });
        else if (second.deferred === true) expect({ ...seen, sent: tg.sent().length }).toEqual({ ...seen, sent: where === "before sendMessage" ? begun - 1 : begun });
        if (second.deferred !== true) await k.later(id);
        go();
        const end = await first;
        expect({ ...seen, error: end.error }).toEqual({ ...seen, error: undefined });
        if (second.deferred === true) {
          expect({ ...seen, first: end.skipped ?? end.deferred }).toEqual({ ...seen, first: undefined });
          await k.later(id);
        }
        // Whatever comes after changes nothing more.
        const third = await start(id, payload, tg, sonnet);
        const replies = tg.sent().length;
        expect({ ...seen, third: third.skipped, kept: await k.kept(id), turns: sonnet.turns() <= 1 }).toEqual({ ...seen, third: "answered", kept: k.is, turns: true });
        // Only a process that died once its send had begun leaves open whether the reply arrived.
        const most = kind === "button" ? 0 : died && begun > 0 ? 2 : 1;
        expect({ ...seen, replies: replies <= most && replies >= Math.min(most, 1) }).toEqual({ ...seen, replies: true });
        if (!(died && answering)) expect({ ...seen, texts: tg.sent().map((c) => c.body.text).filter((t) => t === REPLIES.error) }).toEqual({ ...seen, texts: [] });
        leaseClock.now = clock;
      }
      // A question whose job was stopped before its turn began is answered by the next run, not with "try again".
      const lost = new AbortController();
      const stopped = over(e, { transaction: async (fn: (tx: Engine) => Promise<unknown>) => { const r = await e.transaction(fn); lost.abort(new Error("lost the job")); return r; } });
      const [id, tg, sonnet] = [++update, fakeTelegram(), sonnetFn()];
      const asked = kinds.question!.payload();
      await kinds.question!.reset!();
      await expect(runTelegramUpdateJob(over(db.storage, { engine: () => stopped }), { update_id: id, chat_id: "11", member_id: null, link_id: "l11", ...asked }, { env: ENV, fetch: tg.fetch }, lost.signal)).rejects.toThrow("lost the job");
      expect(await start(id, asked, tg, sonnet)).toMatchObject({ outcome: "answered" });
      expect([sonnet.turns(), tg.sent().map((c) => c.body.text === REPLIES.error)]).toEqual([1, [false]]);
    } finally {
      leaseClock.now = clock;
      await reopen();
      update++;
    }
  });

  // Value: protects=a reply Telegram took being sent once while its worker lives, and a slow database costing no attempt;
  // fails_when=the save after the send fails and the next run sends again, or slow leases use up the attempts without one send;
  // why_new=the case above has a database that always answers; seam=leaseClock.
  it("a reply Telegram took is not sent again when saving that fails at first, and slow leases cost no attempt", async () => {
    const tg = fakeTelegram();
    let failures = 2;
    const broken = over(e, { query: async (sql: string, params?: unknown[]) => {
      if (tg.sent().length > 0 && params?.[1] === "answered" && failures > 0 && failures--) throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
      return e.query(sql, params);
    } });
    const said = { chat_id: "11", member_id: null, link_id: "l11", text: "/help" };
    expect(await runTelegramUpdateJob(over(db.storage, { engine: () => broken }), { update_id: ++update, ...said }, { env: ENV, fetch: tg.fetch, sendRetryDelaysMs: [1] })).toMatchObject({ outcome: "answered" });
    expect([failures, tg.sent().length]).toEqual([0, 1]);

    // A run that wakes up while the next one is sending leaves the reply to it.
    const waits = () => { let open = () => {}; const gate = new Promise<void>((done) => { open = done; }); return { open, gate }; };
    const [woken, sending, sent] = [waits(), waits(), waits()];
    const out = fakeTelegram();
    const id = ++update;
    let begun = false;
    const frozen = over(e, { transaction: async (fn: (tx: Engine) => Promise<unknown>) => { const done = await e.transaction(fn); begun = true; await woken.gate; return done; } });
    const first = runTelegramUpdateJob(over(db.storage, { engine: () => frozen }), { update_id: id, ...said }, { env: ENV, fetch: out.fetch }).catch((err: unknown) => err);
    while (!begun) await Bun.sleep(5);
    await expireClaims();
    const second = runTelegramUpdateJob(db.storage, { update_id: id, ...said }, { env: ENV, fetch: async (url, init) => { sending.open(); await sent.gate; return out.fetch(url, init); } });
    await sending.gate;
    woken.open();
    expect(await first).toBeInstanceOf(DeferJobError);
    sent.open();
    expect(await second).toMatchObject({ outcome: "answered" });
    expect(out.sent()).toHaveLength(1);

    const clock = leaseClock.now;
    let late = 0;
    leaseClock.now = () => clock() + late;
    const slow = (ms: number) => over(e, { transaction: async (fn: (tx: Engine) => Promise<unknown>) => {
      let leased = false;
      const r = await e.transaction((tx) => fn(over(tx, { query: (sql: string, params?: unknown[]) => { leased ||= sql.includes("INSERT INTO telegram_send_leases"); return tx.query(sql, params); } })));
      if (leased) late += ms;
      return r;
    } });
    try {
      for (const [ms, runs] of [[6_000, 1], [31_000, 2]] as const) {
        const replies = fakeTelegram();
        const next = ++update;
        for (let i = 1; i < runs; i++) {
          expect(await runTelegramUpdateJob(over(db.storage, { engine: () => slow(ms) }), { update_id: next, ...said }, { env: ENV, fetch: replies.fetch, sendRetryDelaysMs: [1] }).catch((err: unknown) => err)).toBeInstanceOf(DeferJobError);
          expect(replies.sent()).toHaveLength(0);
        }
        expect(await runTelegramUpdateJob(runs === 1 ? over(db.storage, { engine: () => slow(ms) }) : db.storage, { update_id: next, ...said }, { env: ENV, fetch: replies.fetch, sendRetryDelaysMs: [1] })).toMatchObject({ outcome: "answered" });
        expect(replies.sent()).toHaveLength(1);
      }
    } finally {
      leaseClock.now = clock;
      update++;
    }
  });

  // Value: protects=the one paid answer to a question; fails_when=a job stopped just before the turn uses it up, or one failed
  // write throws the finished answer away, and the person reads "something went wrong"; why_new=the cases above stop
  // between database calls and never inside one, and their database always answers; seam=none
  it("a question keeps its answer when its job stops just before the turn, or saving the answer fails at first", async () => {
    let turns = 0;
    const chat = { sonnetFn: (async () => { turns++; return { text: JSON.stringify({ answer: "In the shed.", citations: [], gaps: [] }), modelId: "eu.anthropic.claude-haiku-5-5", usage: { inputTokens: 1, outputTokens: 1 } }; }) as SonnetFn, embedFn: null, embedQuery: deterministicEmbedQuery };
    const inside = (before: (sql: string) => void) => over(db.storage, { engine: () => over(e, {
      transaction: (fn: (tx: Engine) => Promise<unknown>) => e.transaction((tx) => fn(over(tx, { query: async (sql: string, params?: unknown[]) => { before(sql); return tx.query(sql, params); } }))),
    }) });
    const asked = { chat_id: "11", member_id: null, link_id: "l11", text: "/ask Where is the hose?" };
    const said = (tg: ReturnType<typeof fakeTelegram>) => tg.sent().map((c) => c.body.text === REPLIES.error);
    // A question in a thread is read with it first, a model call of its own.
    const newThread = () => e.query(`UPDATE telegram_chats SET thread_id = NULL WHERE chat_id = 11`);

    await newThread();
    const [tg, lost, id] = [fakeTelegram(), new AbortController(), ++update];
    const stops = inside((sql) => { if (sql.includes("SET state = 'answering'")) lost.abort(new Error("lost the job")); });
    await expect(runTelegramUpdateJob(stops, { update_id: id, ...asked }, { env: ENV, fetch: tg.fetch, chat }, lost.signal)).rejects.toThrow("lost the job");
    expect([turns, said(tg)]).toEqual([0, []]);
    expect(await runTelegramUpdateJob(db.storage, { update_id: id, ...asked }, { env: ENV, fetch: tg.fetch, chat })).toMatchObject({ outcome: "answered" });
    expect([turns, said(tg)]).toEqual([1, [false]]);

    const out = fakeTelegram();
    let failures = 2;
    turns = 0;
    await newThread();
    const fails = inside((sql) => { if (turns > 0 && failures > 0 && sql.includes("UPDATE telegram_updates SET pending_reply")) { failures--; throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" }); } });
    expect(await runTelegramUpdateJob(fails, { update_id: ++update, ...asked }, { env: ENV, fetch: out.fetch, chat, sendRetryDelaysMs: [1] })).toMatchObject({ outcome: "answered" });
    expect([failures, turns, said(out)]).toEqual([0, 1, [false]]);

    // Saved, and then the database fails once while the right to send is taken: the queue runs the job again.
    const later = fakeTelegram();
    failures = 1;
    turns = 0;
    await newThread();
    const unsent = inside((sql) => { if (failures > 0 && sql.includes("INSERT INTO telegram_send_leases")) { failures--; throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" }); } });
    await expect(runTelegramUpdateJob(unsent, { update_id: ++update, ...asked }, { env: ENV, fetch: later.fetch, chat, sendRetryDelaysMs: [1] })).rejects.toThrow("connection reset");
    expect(await runTelegramUpdateJob(db.storage, { update_id: update, ...asked }, { env: ENV, fetch: later.fetch, chat })).toMatchObject({ outcome: "answered" });
    expect([turns, said(later)]).toEqual([1, [false]]);
    update++;
  });

  // Value: protects=a message whose worker is gone being taken over in time; fails_when=the setting for the long background
  // work also holds a message or a redraw, until the queue gives the job up; why_new=no test sets it here; seam=none
  it("a long wait set for other locks does not hold a message or a redraw", async () => {
    const before = process.env.MEMRAIN_LOCK_STEAL_GRACE_SECONDS;
    process.env.MEMRAIN_LOCK_STEAL_GRACE_SECONDS = "1200";
    const ended = new AbortController();
    const id = ++update;
    try {
      const held = [await holdUpdate(e, id, ended.signal), await takeRedraw(e, "11", 4_242), await tryAcquireDbLock(e, "test:other", 1)];
      ended.abort();
      expect(held.every((h) => h !== null)).toBe(true);
      const again = async (seconds: number) => {
        await e.query(`UPDATE cycle_locks SET ttl_expires_at = now() - interval '1 second', last_refreshed_at = now() - $1 * interval '1 second' WHERE id LIKE 'telegram:%' OR id = 'test:other'`, [seconds]);
        return [await holdUpdate(e, id, ended.signal), await takeRedraw(e, "11", 4_242), await tryAcquireDbLock(e, "test:other", 1)].map((h) => h !== null);
      };
      expect(await again(50)).toEqual([false, false, false]);
      expect(await again(61)).toEqual([true, true, false]);
    } finally {
      if (before === undefined) delete process.env.MEMRAIN_LOCK_STEAL_GRACE_SECONDS;
      else process.env.MEMRAIN_LOCK_STEAL_GRACE_SECONDS = before;
      await e.query(`DELETE FROM cycle_locks WHERE id LIKE 'telegram:%' OR id = 'test:other'`);
      update++;
    }
  });

  // Value: protects=the digest showing what was pressed, when two buttons are pressed quickly; fails_when=the redraw of the
  // first press, made before the second changed its item, reaches Telegram last and brings the old buttons back;
  // why_new=every other case presses one button at a time; seam=none
  it("two presses on one digest leave the buttons as the items stand", async () => {
    for (const key of ["ORA_A", "ORA_B"]) await e.query(`UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL WHERE id = $1`, [ids[key]]);
    const tg = fakeTelegram();
    let go = () => {}, reached = () => {};
    const resumed = new Promise<void>((r) => { go = r; });
    const drawing = new Promise<void>((r) => { reached = r; });
    let held = false;
    const slow: FetchFn = async (url, init) => {
      if (url.endsWith("/editMessageText") && !held) { held = true; reached(); await resumed; }
      return tg.fetch(url, init);
    };
    const press = (key: string, id: string) => job("11", null, { update_id: ++update, callback: { id, data: `d:${ids[key]}`, message_id: digestMessage, text: digestText, entities: digest.entities } }, { ...tg, fetch: slow });
    const first = press("ORA_A", "cb0q");
    await drawing;
    const second = press("ORA_B", "cb0r");
    await Promise.race([second, Bun.sleep(400)]);
    go();
    expect(await Promise.all([first, second])).toMatchObject([{ toast: "Done ✓" }, { toast: "Done ✓" }]);
    const last = tg.of("editMessageText").at(-1)!.body;
    expect(String(last.text)).toContain("1. ✓ Reply owed: ORA_A");
    expect(String(last.text)).toContain("2. ✓ Reply owed: ORA_B");
    for (const key of ["ORA_A", "ORA_B"]) await e.query(`UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL WHERE id = $1`, [ids[key]]);
  });

  // Value: protects=a later choice about the digest, when an earlier command runs a second time; fails_when=the choice is saved
  // apart from its reply, so the next run makes it again; why_new=no test runs one command twice.
  it("a digest command run twice does not undo a later one", async () => {
    const wanted = async () => (await e.query<{ on: boolean }>(`SELECT owner_digest AS on FROM telegram_bot WHERE id = 1`)).rows[0]!.on;
    const before = await wanted();
    const off = { update_id: ++update, text: "/digest off" };
    // The first run stops at the first call to Telegram: its choice is saved by then.
    void runTelegramUpdateJob(db.storage, { chat_id: "11", member_id: null, link_id: "l11", ...off }, { env: ENV, fetch: () => new Promise(() => {}) });
    for (let i = 0; i < 200 && (await e.query(`SELECT 1 FROM telegram_send_leases WHERE chat_id = 11`)).rows.length === 0; i++) await Bun.sleep(20);
    expect(await wanted()).toBe(false);
    await job("11", null, { update_id: ++update, text: "/digest on" }, fakeTelegram());
    const again = fakeTelegram();
    // That run still holds the message; once its hold ran out, the next one says it again (it died, so the reply may arrive twice).
    const wait = await job("11", null, off, again).catch((err: unknown) => err);
    expect(wait).toBeInstanceOf(DeferJobError);
    expect(again.sent()).toHaveLength(0);
    await expireClaims();
    await job("11", null, off, again);
    expect(again.sent()).toHaveLength(1);
    expect(await wanted()).toBe(true);
    await e.query(`UPDATE telegram_bot SET owner_digest = $1 WHERE id = 1`, [before]);
  });

  // Value: protects=only the items a reply speaks of closing; fails_when=a reply that names nothing closes everything, a
  // sentence about emails closes a promise or a decision, or the question back cannot be answered; why_new=the case
  // above has mails only and says "all"; seam=none
  it("asks which items a vague reply means, and closes only mails on a sentence about emails", async () => {
    await e.query(`UPDATE open_loops SET loop_type = 'commitment_owed_by_me' WHERE id = $1`, [ids.ORA_C]);
    const open = async () => (await Promise.all(["ORA_A", "ORA_B", "ORA_C"].map(async (k) => (await state(k)).status))).join();
    const say = async (text: string, items: unknown, reply: { message_id: number; text: string } = { message_id: digestMessage, text: digestText }) => {
      const tg = fakeTelegram();
      const model = intentModel({ intent: "digest_feedback", action: "done", items, lang: "en" });
      await job("11", null, { text, reply_to: reply }, tg, model.llm);
      return { undo: undoOf(tg.sent()[0]!.body), text: String(tg.sent()[0]!.body.text), markup: tg.sent()[0]!.body.reply_markup, prompt: model.prompts[0]! };
    };
    try {
      // The model names nothing, or says "all" for a message that does not.
      for (const items of [null, "all", [1, 2, 3]]) {
        const asked = await say("done", items);
        expect(asked.text.split("\n").slice(0, 2)).toEqual(["Which ones do you mean? Nothing is changed yet.", "1. Reply owed: ORA_A"]);
        expect(asked.markup).toBeUndefined();
        expect(asked.prompt).toContain("3. Reply owed: ORA_C [promise]");
        expect(await open()).toBe("open,open,open");
      }
      expect((await say("all done except 2", "all")).text).toStartWith("Which ones");
      const question = await say("done", null);
      // The same question about another day's digest: its numbers are not this digest's.
      await say("done 1", [1], { message_id: 901, text: question.text.replaceAll("ORA_", "OLD_") });
      expect(await open()).toBe("open,open,open");
      const answered = await say("done 1", [1], { message_id: 901, text: question.text });
      expect(answered.text).toStartWith("Got it — marked done: 1.");
      expect(await open()).toBe("done,open,open");
      await job("11", null, { callback: { id: "cb7", data: answered.undo, message_id: 777, text: "x" } }, fakeTelegram());

      expect((await say("I answered all these emails", "all")).text).toStartWith("Got it — marked done: 1, 2.");
      expect(await open()).toBe("done,done,open");
      // Only the promise is left: a sentence about emails does not reach it.
      expect((await say("I answered all these emails", "all")).text).toStartWith("Which ones");
      expect(await open()).toBe("done,done,open");
      expect((await say("done", "all")).text).toStartWith("Got it — marked done: 3.");
    } finally {
      await e.query(`UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL WHERE id = ANY($1::bigint[])`, [ownerItems]);
      await e.query(`UPDATE open_loops SET loop_type = 'unanswered_inbound' WHERE id = $1`, [ids.ORA_C]);
    }
  });

  // Value: protects=putting an item off in plain words, for as long as they say, and by one tap; fails_when=the number in "2
  // weeks" is read as an item, the item stays in the next digest, comes back on the wrong day or never, has no Undo, or a
  // day in the past is accepted; why_new=new action; seam=none
  it("puts an item off by reply and by button, says when it comes back, and takes it back on Undo", async () => {
    // A clock far ahead, so the day an item comes back is ahead of the database's own too.
    const now = () => new Date("2126-12-11T08:00:00Z");
    const later = async (text: string, answer: Record<string, unknown>, reply = { message_id: digestMessage, text: digestText }) => {
      const tg = fakeTelegram();
      const model = intentModel({ intent: "digest_feedback", action: "later", lang: "en", items: null, until: null, when: null, ...answer });
      await runTelegramUpdateJob(db.storage, { update_id: update++, chat_id: "11", member_id: null, link_id: "l11", text, reply_to: reply }, { env: ENV, fetch: tg.fetch, sendRetryDelaysMs: [1], intentLlm: model.llm, now });
      return { undo: undoOf(tg.sent()[0]!.body), text: String(tg.sent()[0]!.body.text), prompt: model.prompts[0]! };
    };
    const until = async (key: string) => {
      const v = (await e.query<{ at: unknown; status: string }>(`SELECT snoozed_until AS at, status FROM open_loops WHERE id = $1`, [ids[key]])).rows[0]!;
      return [v.status, v.at === null ? null : new Date(v.at as string).toISOString()];
    };
    try {
      const two = await later("let's come back to 2 in 2 weeks", { items: [2], until: "2126-12-25", when: "in 2 weeks" });
      expect(two.prompt).toContain("TODAY: Wed 2126-12-11");
      expect(two.text.split("\n")).toEqual(["OK, back on 25 December 2126: 2.", "2. Reply owed: ORA_B"]);
      // The day starts at midnight in the reader's own zone (Berlin), before that morning's digest.
      expect(await until("ORA_B")).toEqual(["open", "2126-12-24T23:00:00.000Z"]);
      expect(await until("ORA_A")).toEqual(["open", null]);
      // Moved to another day since: the first reply's Undo takes nothing back, the second one's does.
      const moved = await later("2 rather on New Year's Day", { items: [2], until: "2127-01-01", when: "on New Year's Day" });
      const first = fakeTelegram();
      await job("11", null, { callback: { id: "l0", data: two.undo, message_id: 777, text: "x" } }, first);
      expect(first.of("answerCallbackQuery")[0]!.body.text).toBe("Nothing to undo.");
      expect(await until("ORA_B")).toEqual(["open", "2126-12-31T23:00:00.000Z"]);
      await job("11", null, { callback: { id: "l1", data: moved.undo, message_id: 777, text: "x" } }, fakeTelegram());
      expect(await until("ORA_B")).toEqual(["open", null]);

      // No day named: a week. No item named: asked, with the day kept in the example.
      expect((await later("1 later", { items: [1] })).text).toStartWith("OK, back on 18 December 2126: 1.");
      const asked = await later("remind me in 2 weeks", { until: "2126-12-25", when: "in 2 weeks" });
      expect(asked.text).toStartWith("Which ones do you mean? Nothing is changed yet.");
      expect(asked.text).toContain("Write for example: later 1, 3 until 25 December 2126.");
      // The day of the bot's own question stands for the answer; one the model made up does not.
      const question = { message_id: 4242, text: asked.text };
      expect((await later("1", { items: [1], until: "2126-12-25" }, question)).text).toStartWith("OK, back on 25 December 2126: 1.");
      expect((await later("1", { items: [1], until: "2126-12-27" }, question)).text).toStartWith("OK, back on 18 December 2126: 1.");
      expect((await later("1 later", { items: [1], until: "2126-12-27", when: "tomorrow" })).text).toStartWith("OK, back on 18 December 2126: 1.");
      const all = await later("отложи всё на 2 недели", { items: "all", until: "2126-12-25", when: "на 2 недели", lang: "ru" });
      expect(all.text.split("\n")[0]).toBe("Хорошо, вернёмся к этому 25 декабря 2126: 1, 2, 3.");
      for (const bad of ["2126-12-11", "2126-12-01", "2128-12-11"]) {
        expect((await later("2 on that Monday", { items: [2], until: bad, when: "on that Monday" })).text).toStartWith("I can put an item off for one day up to one year.");
      }
      // "Still open" keeps it, and ends the postponement.
      expect((await later("1 is still open", { action: "keep", items: [1] })).text).toStartWith("OK, still on your list: 1.");
      expect(await until("ORA_A")).toEqual(["open", null]);

      // One tap: a week, marked in the digest, its buttons replaced by Undo.
      const tap = fakeTelegram();
      await runTelegramUpdateJob(db.storage, { update_id: update++, chat_id: "11", member_id: null, link_id: "l11",
        callback: { id: "l2", data: `l:${ids.ORA_A}`, message_id: digestMessage, text: digestText, entities: digest.entities } }, { env: ENV, fetch: tap.fetch, sendRetryDelaysMs: [1] });
      expect(String(tap.of("answerCallbackQuery")[0]!.body.text)).toMatch(/^Back on \d+ \w+(?: \d{4})?\. For another day, write: later 1, in two weeks\.$/);
      const drawn = tap.of("editMessageText")[0]!.body;
      expect(String(drawn.text)).toContain("1. ⏰ Reply owed: ORA_A");
      expect((drawn.reply_markup as { inline_keyboard: Array<Array<{ text: string }>> }).inline_keyboard[0]!.map((b) => b.text)).toEqual(["1 ↩ Undo"]);
      // The message as it was before, on another device: its button does not move the day.
      const stored = (await e.query<{ at: string }>(`UPDATE open_loops SET snoozed_until = snoozed_until + interval '30 days' WHERE id = $1 RETURNING snoozed_until::text AS at`, [ids.ORA_A])).rows[0]!.at;
      const stale = fakeTelegram();
      await runTelegramUpdateJob(db.storage, { update_id: update++, chat_id: "11", member_id: null, link_id: "l11",
        callback: { id: "l4", data: `l:${ids.ORA_A}`, message_id: digestMessage, text: digestText, entities: digest.entities } }, { env: ENV, fetch: stale.fetch, sendRetryDelaysMs: [1] });
      expect(String(stale.of("answerCallbackQuery")[0]!.body.text)).toMatch(/^This one comes back on \d+ \w+(?: \d{4})? already\. For another day, tap Undo first\.$/);
      expect((await e.query<{ at: string }>(`SELECT snoozed_until::text AS at FROM open_loops WHERE id = $1`, [ids.ORA_A])).rows[0]!.at).toBe(stored);
      // Another chat cannot put it off with this digest's message.
      const other = fakeTelegram();
      await job("21", null, { callback: { id: "l3", data: `l:${ids.ORA_B}`, message_id: digestMessage, text: "x" } }, other);
      expect(other.of("answerCallbackQuery")[0]!.body.text).toBe("This button no longer works.");
    } finally {
      await e.query(`UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL, snoozed_until = NULL, kept_at = NULL, reply_check = NULL, reply_check_key = NULL, reply_check_reason = NULL WHERE id = ANY($1::bigint[])`, [ownerItems]);
    }
  });

  // Value: protects=what counts as naming items, in three languages; fails_when=a plain "done" or "all but 2" is every item,
  // or a bulk phrase in German or Russian is not understood; why_new=the case above runs in English; seam=none
  it("reads which items a message means", () => {
    const list = [["unanswered_inbound", 'Reply owed to Ana: "Contract"'], ["unanswered_inbound", 'Reply owed to Bob: "Invoice"'], ["commitment_owed_by_me", 'You promised Ana: "Send the deck"']]
      .map(([loop_type, summary], i) => ({ n: i + 1, loop: { loop_type: loop_type!, summary: summary! } }));
    const meant = (text: string, items: number[] | "all" | "unclear" = "all") => itemsMeant(items, list, text)?.map((i) => i.n) ?? null;
    for (const mails of ["I don't need to answer these emails", "Auf diese Mails muss ich nicht antworten", "Мне не нужно отвечать на все эти имейлы", "На эти письма отвечать не надо"]) {
      expect([mails, meant(mails)]).toEqual([mails, [1, 2]]);
    }
    for (const all of ["all done", "alles erledigt", "всё сделано", "erledigt: alle 3"]) expect([all, meant(all)]).toEqual([all, [1, 2, 3]]);
    for (const vague of ["done", "erledigt", "сделано", "all but 2", "alle außer 2", "все кроме 2"]) expect([vague, meant(vague)]).toEqual([vague, null]);
    expect(meant("paid the invoice", [2])).toEqual([2]);
    expect(meant("1, 2 and 3 are done", [1, 2, 3])).toEqual([1, 2, 3]);
    expect(meant("I answered all 2 emails", [1, 2, 3])).toEqual([1, 2]);
    expect(meant("done", "unclear")).toBeNull();
  });

  // Value: protects=an item nobody spoke of staying open; fails_when=the model's "all" or its own numbers close items
  // outside the scope the message names, or one only the model can tell; why_new=only mails had a scope, and a
  // chosen subset had none; seam=none
  it("closes several items only for a scope the message itself bears out", () => {
    const list = [["unanswered_inbound", 'Reply owed to Ana: "Contract"'], ["rsvp_owed", 'Invitation from Bob: "Review"'], ["rsvp_owed", 'Invitation from Ana: "Lunch"'], ["commitment_owed_by_me", 'You promised Bob: "Send the deck"'], ["decision_pending", "Pick the vendor"]]
      .map(([loop_type, summary], i) => ({ n: i + 1, loop: { loop_type: loop_type!, summary: summary! } }));
    const meant = (text: string, items: number[] | "all" | "unclear" = "all") => itemsMeant(items, list, text)?.map((i) => i.n) ?? null;
    for (const [text, ns] of [
      ["All invitations are done", [2, 3]], ["alle Einladungen sind erledigt", [2, 3]], ["все приглашения уже приняты", [2, 3]],
      ["I kept all my promises", [4]], ["alle Entscheidungen sind getroffen", [5]], ["все решения приняты", [5]], ["all invitations and promises are done", [2, 3, 4]],
    ] as Array<[string, number[]]>) {
      expect([text, meant(text)]).toEqual([text, ns]);
      // Numbers the model picked outside the scope change nothing about it.
      expect([text, meant(text, [1, 2, 3, 4, 5])]).toEqual([text, ns]);
    }
    for (const text of ["everything from Ana is done", "all the old ones are done", "alles von Ana ist erledigt", "всё от Аны сделано", "not all done", "nicht alle erledigt", "all 3 are done"]) {
      expect([text, meant(text)]).toEqual([text, null]);
    }
    expect(meant("all done")).toEqual([1, 2, 3, 4, 5]);
    // A number stands when the message writes it, or its words point at that item more than at any other.
    expect(meant("2 and 4 are done", [2, 4])).toEqual([2, 4]);
    expect(meant("2-4 done", [2, 3, 4])).toEqual([2, 3, 4]);
    expect(meant("the deck went out", [4])).toEqual([4]);
    expect(meant("the vendor thing is handled", [1])).toBeNull();
    expect(meant("Ana is sorted", [1])).toBeNull();
    expect(meant("answered the email from Ana", [3])).toBeNull();
    expect(meant("handled the urgent ones", [1, 2])).toBeNull();
    expect(meant("all except 2 are done", [1, 3, 4, 5])).toEqual([1, 3, 4, 5]);
    expect(meant("all except 2 are done", [2])).toBeNull();
    // The one item left is not whatever the message is about.
    const last = [list[3]!];
    expect(itemsMeant("all", last, "done")).toEqual(last);
    expect(itemsMeant("all", last, "the invoice for Carl is paid")).toBeNull();
    expect(itemsMeant([4], last, "all invitations are done")).toBeNull();
  });

  // Value: protects=an item the message says is not meant; fails_when=the model picks a number the message writes only to
  // rule it out, or part of the numbers it names; why_new=the cases above name no number they exclude; seam=none
  it("asks when the model's items are not exactly the numbers the message leaves in", () => {
    const list = ["Contract", "Invoice", "Review", "Lunch", "Vendor"].map((summary, i) => ({ n: i + 1, loop: { loop_type: i < 2 ? "unanswered_inbound" : "rsvp_owed", summary } }));
    const meant = (text: string, items: number[] | "all" | "unclear") => itemsMeant(items, list, text)?.map((i) => i.n) ?? null;
    for (const text of ["Only 1, not 2", "nur 1, nicht 2", "только 1, не 2", "1 but not number 2", "ответил на 1, не на 2"]) {
      expect([text, meant(text, [1])]).toEqual([text, [1]]);
      for (const wrong of [[2], [1, 2], [3], "all" as const, "unclear" as const]) expect([text, wrong, meant(text, wrong)]).toEqual([text, wrong, null]);
    }
    for (const text of ["1, not 2 and 3", "1, nicht 2 und 3", "1, не 2 и 3", "1, not 2-3", "neither 2 nor 3, only 1"]) {
      expect([text, meant(text, [1])]).toEqual([text, [1]]);
      expect([text, meant(text, [1, 3])]).toEqual([text, null]);
    }
    // Any other "not" beside several numbers, or beside "all", may be about one of them: which one is asked, not worked out.
    for (const text of ["Done 1, 2 isn't done", "Erledigt 1, 2 noch nicht", "Готово 1, 2 ещё нет", "1 is done, 2 is not", "1 is done, 2 isn\u2019t", "1, 2 not yet", "1 fertig, 2 keine Ahnung", "1 сделал, 2 не готово", "all done, 2 is not"]) {
      for (const items of [[1], [2], [1, 2], [1, 2, 3, 4, 5], "all" as const]) expect([text, items, meant(text, items)]).toEqual([text, items, null]);
    }
    expect(itemsMeant([1, 2], list.slice(0, 2), "all done, 2 is not")).toBeNull();
    // The words of an item the message rules out do not bring it back, and neither does "all".
    expect(meant("not 2, the invoice", [2])).toBeNull();
    expect(meant("all emails are done, not 2", "all")).toBeNull();
    expect(meant("all done, not 2", [1, 3, 4, 5])).toEqual([1, 3, 4, 5]);
    // Part of the numbers is not the message either.
    expect(meant("1 and 3 are done", [1])).toBeNull();
    for (const text of ["1 and 3", "1 und 3 sind erledigt", "1 и 3 сделаны", "not 2 but 1 and 3", "не 2, а 1 и 3", "1-3 except 2", "1 and 3 on 12.11.2025"]) {
      expect([text, meant(text, [1, 3])]).toEqual([text, [1, 3]]);
    }
    for (const text of ["all except 2", "alle außer 2", "все кроме 2"]) expect([text, meant(text, [1, 3, 4, 5])]).toEqual([text, [1, 3, 4, 5]]);
    // A "not" that is about the action, or about the only number there is, rules nothing out.
    for (const text of ["I do not need to answer 2", "2 is not needed", "2 brauche ich nicht", "мне не нужно отвечать на 2", "2 не нужно", "2 is not done yet"]) {
      expect([text, meant(text, [2])]).toEqual([text, [2]]);
    }
  });

  // Value: protects=an item whose number only stands in a time, a date or a sum; fails_when=such a number reads as item 2, or
  // stripping it takes a real item list along; why_new=the cases above write item numbers only; seam=none
  it("reads no item number out of a time, a date, a decimal or an amount", () => {
    const list = ["Contract", "Invoice", "Review", "Lunch", "Vendor"].map((summary, i) => ({ n: i + 1, loop: { loop_type: "unanswered_inbound", summary } }));
    const meant = (text: string, items: number[] | "all") => itemsMeant(items, list, text)?.map((i) => i.n) ?? null;
    for (const text of [
      "Finished at 2:30", "done at 2 pm", "Finished at 2 a.m.", "done at 2 p.m.", "Finished on 2/12", "done 2–3 pm", "um 2 Uhr erledigt", "готово в 2 часа",
      "Am 2.12. erledigt", "done on 2.12.2025", "done 2025-02-03", "done 2/12/2025", "done on 2 December", "done on December 2", "am 2. Dezember erledigt", "готово 2 декабря",
      "Оплачено 2,50 €", "paid 2.5", "paid $2", "paid 2 EUR", "bezahlt 2,5 Euro", "оплачено 2 рубля", "2 % done", "2 Prozent erledigt", "paid 2 500 €",
    ]) {
      expect([text, meant(text, [2])]).toEqual([text, null]);
      expect([`1, ${text}`, meant(`1, ${text}`, [1])]).toEqual([`1, ${text}`, [1]]);
    }
    for (const [text, items] of [
      ["1,2 done", [1, 2]], ["1,2,3 done", [1, 2, 3]], ["1, 2 and 3", [1, 2, 3]], ["2-4", [2, 3, 4]], ["done: 2.", [2]], ["1 and 2.", [1, 2]], ["1. 2. done", [1, 2]], ["1/2 done", [1, 2]], ["done with 1/2", [1, 2]],
      ["mark 2 as done", [2]], ["2 may be closed", [2]],
    ] as Array<[string, number[]]>) expect([text, meant(text, items)]).toEqual([text, items]);
    // A date beside "all" narrows it down to items the code cannot tell.
    for (const text of ["all mails from 2.12. are done", "all emails from 2 December are done"]) expect([text, meant(text, "all")]).toEqual([text, null]);
    // "Not all" says of no item which, whatever number stands beside it.
    for (const text of ["Not all but 2", "not all except 2", "nicht alle außer 2", "не все кроме 2"]) {
      for (const items of [[2], [1, 3, 4, 5], "all" as const]) expect([text, meant(text, items)]).toEqual([text, null]);
    }
  });

  // Value: protects=an item the owner did not count; fails_when=a message that says how many closes more or fewer;
  // why_new=the case above gives a count only for the whole list; seam=none
  it("closes several items only when a count in the message is their number", () => {
    const list = ["unanswered_inbound", "rsvp_owed", "rsvp_owed"].map((loop_type, i) => ({ n: i + 1, loop: { loop_type, summary: `Subject ${i}` } }));
    const meant = (text: string, items: number[] | "all" = "all") => itemsMeant(items, list, text)?.map((i) => i.n) ?? null;
    for (const text of ["all 3 invitations are done", "all three invitations are done", "alle drei Einladungen sind erledigt", "все три приглашения приняты", "both are done", "beide sind erledigt", "оба закрыто", "both emails are done", "all 4 are done"]) {
      expect([text, meant(text)]).toEqual([text, null]);
      expect([text, meant(text, [1, 2, 3])]).toEqual([text, null]);
    }
    for (const text of ["both invitations are done", "all 2 invitations are done", "beide Einladungen sind erledigt", "оба приглашения приняты"]) {
      expect([text, meant(text)]).toEqual([text, [2, 3]]);
    }
    for (const text of ["all 3 are done", "all three are done", "alle drei sind erledigt", "все три закрыто"]) expect([text, meant(text)]).toEqual([text, [1, 2, 3]]);
    expect(meant("3 is done", [3])).toEqual([3]);
  });

  // Value: protects=the digest's "See all" staying a link after a button press; fails_when=the redraw drops links;
  // why_new=the digest of this file has none; seam=none
  it("keeps the See all link when a button redraws the digest", async () => {
    const line = "\n\n3 open promises without a name or date are not listed here. ";
    const text = `${digestText}${line}See all`;
    const link = { type: "text_link", offset: digestText.length + line.length, length: "See all".length, url: `${ORIGIN}/app/#promises/owe` };
    const tg = fakeTelegram();
    await job("11", null, { callback: { id: "sa1", data: `n:${ids.ORA_B}`, message_id: digestMessage, text, entities: [...digest.entities, link] } }, tg);
    const edit = tg.of("editMessageText")[0]!.body;
    // The mark before item 2 moved the text after it by two.
    expect((edit.entities as MessageEntity[]).at(-1)).toEqual({ ...link, type: "text_link", offset: link.offset + 2 });
    await job("11", null, { callback: { id: "sa2", data: undoOf(edit), message_id: digestMessage, text } }, fakeTelegram());
    expect((await state("ORA_B")).status).toBe("open");
  });

  // Value: protects=a button acting on its own digest item, the digest redrawn, and a second press on a closed item
  // answered without an error; fails_when=the press is not applied, the digest keeps stale buttons, or the second
  // press throws or changes the loop again.
  it("Not needed, then Done on the same item, answers gracefully", async () => {
    const tg = fakeTelegram();
    await job("11", null, { callback: { id: "cb2", data: `n:${ids.ORA_B}`, message_id: digestMessage, text: digestText, entities: digest.entities } }, tg);
    expect((await state("ORA_B")).closed_by).toBe("owner_not_needed");
    expect(tg.of("answerCallbackQuery")[0]!.body).toMatchObject({ callback_query_id: "cb2", text: "Removed. Tap Undo if that was wrong." });
    const edit = tg.of("editMessageText")[0]!.body;
    expect(String(edit.text)).toContain("2. ✕ Reply owed: ORA_B\nsince 9 Dec");
    // The formatting survives the tap: every bold and italic still covers the same words, item 2's italic line too.
    expect(edit.parse_mode).toBeUndefined();
    const after = { text: String(edit.text), entities: edit.entities as MessageEntity[] };
    expect(covered(after)).toEqual(covered(digest));
    expect(covered(after)).toContain("italic:since 9 Dec");
    expect((edit.reply_markup as { inline_keyboard: unknown[][] }).inline_keyboard[1]).toEqual([{ text: "2 ↩ Undo", callback_data: expect.stringMatching(new RegExp(`^r:${ids.ORA_B}:\\d{13}$`)) }]);

    const again = fakeTelegram();
    const r = await job("11", null, { callback: { id: "cb3", data: `d:${ids.ORA_B}`, message_id: digestMessage, ...after } }, again);
    expect(r).toMatchObject({ outcome: "button" });
    expect(again.of("answerCallbackQuery")[0]!.body.text).toBe("That item changed already.");
    expect((await state("ORA_B")).status).toBe("dropped");

    // Closed by an app before the reason was stored, it keeps its Undo.
    await e.query(`UPDATE open_loops SET closed_by = 'owner' WHERE id = $1`, [ids.ORA_B]);
    const old = fakeTelegram();
    await job("11", null, { callback: { id: "cb3b", data: `d:${ids.ORA_B}`, message_id: digestMessage, ...after } }, old);
    expect((old.of("editMessageText")[0]!.body.reply_markup as { inline_keyboard: unknown[][] }).inline_keyboard[1]).toEqual([{ text: "2 ↩ Undo", callback_data: expect.stringMatching(new RegExp(`^r:${ids.ORA_B}:\\d{13}$`)) }]);

    // Its Undo button reopens it.
    const undo = fakeTelegram();
    await job("11", null, { callback: { id: "cb4", data: undoOf(old.of("editMessageText")[0]!.body), message_id: digestMessage, ...after } }, undo);
    expect((await state("ORA_B")).status).toBe("open");
    expect(undo.of("answerCallbackQuery")[0]!.body.text).toBe("Back on the list.");
    const reopened = undo.of("editMessageText")[0]!.body;
    expect(String(reopened.text)).toBe(digestText);
    expect(reopened.entities).toEqual(digest.entities);

    // Answered again since, on another device: neither that Undo nor one from before buttons named their answer takes the
    // new one back; the item is redrawn as it stands.
    await job("11", null, { callback: { id: "cb4a", data: `d:${ids.ORA_B}`, message_id: digestMessage, text: digestText, entities: digest.entities } }, fakeTelegram());
    for (const data of [undoOf(old.of("editMessageText")[0]!.body), `r:${ids.ORA_B}`]) {
      const late = fakeTelegram();
      await job("11", null, { callback: { id: "cb4b", data, message_id: digestMessage, ...after } }, late);
      expect(late.of("answerCallbackQuery")[0]!.body.text).toBe("That item changed already.");
      expect(await state("ORA_B")).toMatchObject({ status: "done", closed_by: "owner_done" });
      const drawn = late.of("editMessageText")[0]!.body;
      expect(String(drawn.text)).toContain("2. ✓ Reply owed: ORA_B");
      await job("11", null, { callback: { id: "cb4c", data: undoOf(drawn), message_id: digestMessage, ...after } }, fakeTelegram());
      expect((await state("ORA_B")).status).toBe("open");
      await job("11", null, { callback: { id: "cb4d", data: `d:${ids.ORA_B}`, message_id: digestMessage, text: digestText } }, fakeTelegram());
    }
    await e.query(`UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL WHERE id = $1`, [ids.ORA_B]);
  });

  // Value: protects=a press acting only on the digest it sits under, in that chat; fails_when=the owner's other chat
  // closes a loop with the first chat's digest message id.
  it("refuses a press from another chat", async () => {
    const tg = fakeTelegram();
    await job("21", null, { callback: { id: "cb5", data: `n:${ids.ORA_A}`, message_id: digestMessage, text: digestText } }, tg);
    expect((await state("ORA_A")).status).toBe("open");
    expect(tg.of("answerCallbackQuery")[0]!.body.text).toBe("This button no longer works.");
    expect(tg.of("editMessageText")).toEqual([]);
  });

  // Value: protects=a chat held by anyone but the owner (kept from a database with members) acting on no loop;
  // fails_when=such a chat gets an actor, so its presses or replies could close the owner's loops.
  it("acts only for the owner's chats", async () => {
    expect(await actorFor(e, "someone")).toBeNull();
    expect((await actorFor(e, null))?.recipient).toBe("operator");
  });

  // Value: protects=the webhook passing a press and the bot message a reply quotes to the job, and nothing a person
  // wrote as a quote; fails_when=a callback_query is dropped, or a reply to a person's message is passed as bot text.
  it("queues a button press and a reply's bot message", async () => {
    const post = (body: unknown) => {
      const url = new URL(`${ORIGIN}/hooks/telegram/${hook.pathToken}`);
      return handleHookRoute(new Request(url.toString(), { method: "POST", headers: { "x-telegram-bot-api-secret-token": hook.secretToken }, body: JSON.stringify(body) }),
        url, { storage: db.storage, allowRequest: () => true });
    };
    // The first test re-pointed the webhook with fresh credentials; take them back for this check.
    await markConnected(e, hook.pathHash, hook.secretHash);
    const chat = { id: 11, type: "private" };
    const entities = [{ type: "bold", offset: 0, length: 3 }, { type: "text_link", offset: 0, length: 3, url: "https://evil.test" }, { type: "italic", offset: 4, length: 9 }];
    expect((await post({ update_id: 50_001, callback_query: { id: "q1", data: `n:${ids.ORA_A}`, message: { message_id: 500, chat, text: "digest", entities } } }))!.status).toBe(200);
    expect((await post({ update_id: 50_002, message: { message_id: 9, text: "why?", chat, reply_to_message: { message_id: 500, text: "digest", from: { is_bot: true } } } }))!.status).toBe(200);
    expect((await post({ update_id: 50_003, message: { message_id: 10, text: "hm", chat, reply_to_message: { message_id: 8, text: "mine", from: { is_bot: false } } } }))!.status).toBe(200);
    const jobs = (await e.query<{ payload: Record<string, unknown> }>(`SELECT payload FROM jobs WHERE id IN ('telegram:update:50001', 'telegram:update:50002', 'telegram:update:50003') ORDER BY id`)).rows;
    expect(jobs[0]!.payload).toMatchObject({ chat_id: "11", callback: { id: "q1", data: `n:${ids.ORA_A}`, message_id: 500, text: "digest", entities: [{ type: "bold", offset: 0, length: 3 }] } });
    expect(jobs[0]!.payload.text).toBeUndefined();
    expect(jobs[1]!.payload).toMatchObject({ text: "why?", reply_to: { message_id: 500, text: "digest" } });
    expect(jobs[2]!.payload.reply_to).toBeUndefined();
  });

  // Value: protects=the owner's write scope never reaching a source someone else holds, even when the owner reads it;
  // fails_when=a member row kept from a database with members leaves the owner free to close loops in its source.
  it("keeps a source someone else holds out of the owner's write scope", async () => {
    await registerSource(e, { id: "held", kind: "vault", pathPrefix: "/held" });
    await e.query(`INSERT INTO members (id, personal_source_id) VALUES ('kept', 'held')`);
    await setOwnerReadsMembers(e, true);
    const scope = (await actorFor(e, null))!.writeScope;
    expect(scope).toBeDefined();
    expect(scope).toContain("own");
    expect(scope).not.toContain("held");
  });
});

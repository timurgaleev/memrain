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
import { markConnected, newHookSecrets, saveBotToken, setBotSwitches } from "../src/core/telegram/store.ts";
import { runTelegramUpdateJob } from "../src/core/telegram/job.ts";
import { itemsMeant, namesTime, parseIntent, withoutWhen } from "../src/core/telegram/intent.ts";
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
    expect(parseCallbackData("u:7")).toEqual({ kind: "undo", updateId: 7 });
    for (const bad of ["x:1", "n:1;d:2", "n:", "n:-1", "n:99999999999999999", " n:1"]) expect(parseCallbackData(bad)).toBeNull();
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

  // Value: protects=entities from a callback being untrusted input; fails_when=a link, a mention, a negative or
  // fractional offset, or one past the text's end is passed on to editMessageText.
  it("keeps only plain, in-range entities", () => {
    const raw = [
      { type: "bold", offset: 0, length: 3 }, { type: "text_link", offset: 0, length: 3, url: "https://evil.test" },
      { type: "italic", offset: -1, length: 2 }, { type: "italic", offset: 1.5, length: 1 }, { type: "italic", offset: 2, length: 9 },
      { type: "italic", offset: 2, length: 0 }, "bold", null, { type: "italic", offset: 4, length: 1, extra: "x" },
    ];
    expect(cleanEntities(raw, "abcde")).toEqual([{ type: "bold", offset: 0, length: 3 }, { type: "italic", offset: 4, length: 1 }]);
    expect(cleanEntities("nope", "abcde")).toEqual([]);
    expect(cleanEntities(Array.from({ length: 500 }, () => ({ type: "bold", offset: 0, length: 1 })), "abcde")).toHaveLength(200);
    // A boundary inside an emoji's surrogate pair would make Telegram refuse the edit.
    expect(cleanEntities([{ type: "bold", offset: 1, length: 1 }, { type: "bold", offset: 0, length: 1 }, { type: "italic", offset: 0, length: 2 }], "😀x"))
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
    expect(reply.reply_markup).toEqual({ inline_keyboard: [[{ text: "\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C", callback_data: `u:${u}` }]] });
    // The waiting list shows why each one closed.
    const dropped = await listLoops(e, undefined, { status: "dropped" });
    expect(dropped.filter((l) => l.closed_by === "owner_not_needed").map((l) => l.id).sort()).toEqual([...ownerItems].sort());

    // An Undo pressed (or forged) in another chat does nothing.
    const elsewhere = fakeTelegram();
    await job("21", null, { callback: { id: "cb0", data: `u:${u}`, message_id: 777, text: "x" } }, elsewhere);
    expect((await state("ORA_A")).status).toBe("dropped");
    expect(elsewhere.of("answerCallbackQuery")[0]!.body.text).toBe("This button no longer works.");

    // Undo puts exactly them back.
    const undo = fakeTelegram();
    const bold = [{ type: "bold", offset: 0, length: 5 }];
    await job("11", null, { callback: { id: "cb1", data: `u:${u}`, message_id: 777, text: String(reply.text), entities: bold } }, undo);
    for (const key of ["ORA_A", "ORA_B", "ORA_C"]) expect((await state(key)).status).toBe("open");
    expect(undo.of("answerCallbackQuery")[0]!.body.text).toBe("Back on the list.");
    const undone = undo.of("editMessageText")[0]!.body;
    expect(undone.reply_markup).toEqual({ inline_keyboard: [] });
    expect(String(undone.text).endsWith("\n\n↩ Back on the list.")).toBe(true);
    expect(undone.entities).toEqual(bold);
    expect(undone.parse_mode).toBeUndefined();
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
      const u = update;
      await job("11", null, { text, reply_to: reply }, tg, model.llm);
      return { u, text: String(tg.sent()[0]!.body.text), markup: tg.sent()[0]!.body.reply_markup, prompt: model.prompts[0]! };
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
      await job("11", null, { callback: { id: "cb7", data: `u:${answered.u}`, message_id: 777, text: "x" } }, fakeTelegram());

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
      const u = update;
      await runTelegramUpdateJob(db.storage, { update_id: update++, chat_id: "11", member_id: null, link_id: "l11", text, reply_to: reply }, { env: ENV, fetch: tg.fetch, sendRetryDelaysMs: [1], intentLlm: model.llm, now });
      return { u, text: String(tg.sent()[0]!.body.text), prompt: model.prompts[0]! };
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
      await job("11", null, { callback: { id: "l1", data: `u:${two.u}`, message_id: 777, text: "x" } }, fakeTelegram());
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
    expect((edit.reply_markup as { inline_keyboard: unknown[][] }).inline_keyboard[1]).toEqual([{ text: "2 ↩ Undo", callback_data: `r:${ids.ORA_B}` }]);

    const again = fakeTelegram();
    const r = await job("11", null, { callback: { id: "cb3", data: `d:${ids.ORA_B}`, message_id: digestMessage, ...after } }, again);
    expect(r).toMatchObject({ outcome: "button" });
    expect(again.of("answerCallbackQuery")[0]!.body.text).toBe("That item changed already.");
    expect((await state("ORA_B")).status).toBe("dropped");

    // Its Undo button reopens it.
    const undo = fakeTelegram();
    await job("11", null, { callback: { id: "cb4", data: `r:${ids.ORA_B}`, message_id: digestMessage, ...after } }, undo);
    expect((await state("ORA_B")).status).toBe("open");
    expect(undo.of("answerCallbackQuery")[0]!.body.text).toBe("Back on the list.");
    const reopened = undo.of("editMessageText")[0]!.body;
    expect(String(reopened.text)).toBe(digestText);
    expect(reopened.entities).toEqual(digest.entities);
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

/**
 * Turns already saved stay when a chat is imported again from a file that no
 * longer holds them, and go when the person took them back.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { OWN_TEXT_END } from "../src/core/own-text.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import type { Storage } from "../src/core/storage.ts";
import { PART_WRITERS } from "../src/core/part-pages.ts";
import { fingerprintSecret } from "../src/core/secret-scan.ts";
import { parseChatGptExport } from "../src/core/transcripts/chatgpt.ts";
import { parseGeminiCliSession } from "../src/core/transcripts/gemini-cli.ts";
import { ingestSessions, prepareSession } from "../src/core/transcripts/ingest.ts";
import { sessionBlocks } from "../src/core/transcripts/render.ts";
import { keepSavedTurns, turnKey } from "../src/core/transcripts/saved-turns.ts";
import type { TranscriptMessage, TranscriptSession } from "../src/core/transcripts/types.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

const embedFn = async (t: string) => deterministicEmbed(t);
const T0 = Date.parse("2026-04-02T08:00:00Z");

function turn(i: number, text = `turn ${i} ${"words about the boat trip ".repeat(50)}`): TranscriptMessage {
  const user = i % 2 === 0;
  return { id: `m${i}`, role: user ? "user" : "assistant", speaker: user ? "User" : "Gemini", text, ts: T0 + i * 60_000 };
}
const turns = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => turn(from + i));
function chat(id: string, messages: TranscriptMessage[], extra: Partial<TranscriptSession> = {}): TranscriptSession {
  return { format: "gemini-cli", id, title: `Chat ${id}`, startedAt: T0, messages, ownerBasis: "session_user", ...extra };
}

describe("keepSavedTurns", () => {
  const texts = (saved: TranscriptMessage[], now: TranscriptMessage[], removed: TranscriptMessage[] = []) =>
    keepSavedTurns(sessionBlocks(saved).map((b, i) => ({ ...b, index: -1 - i })), sessionBlocks(now), new Set(sessionBlocks(removed).map(turnKey))).map((b) => b.text.slice(b.text.indexOf(": ") + 2));
  const say = (...all: string[]) => all.map((t, i) => turn(i, t));

  it("puts lost turns back where they were", () => {
    const [a, b, c, d, e] = say("a", "b", "c", "d", "e") as [TranscriptMessage, TranscriptMessage, TranscriptMessage, TranscriptMessage, TranscriptMessage];
    expect(texts([a, b, c, d], [c, d, e])).toEqual(["a", "b", "c", "d", "e"]);
    expect(texts([a, b, c, d], [a, d])).toEqual(["a", "b", "c", "d"]);
    expect(texts([a, b, c], [a])).toEqual(["a", "b", "c"]);
    expect(texts([a, b], [d, e])).toEqual(["a", "b", "d", "e"]);
    expect(texts([a, b, c], [a, e], [b, c])).toEqual(["a", "e"]);
  });

  it("is the file's own turns when none is lost, one grew or one has another text", () => {
    const now = sessionBlocks(say("a", "b", "c"));
    expect(keepSavedTurns(sessionBlocks(say("a", "b")), now)).toBe(now);
    expect(texts(say("a", "the first half of an answer"), say("a", "the first half of an answer and the rest", "c"))).toEqual(["a", "the first half of an answer and the rest", "c"]);
    expect(texts(say("a", "old", "c"), say("a", "new", "c"))).toEqual(["a", "new", "c"]);
  });

  // Value: protects=a saved turn; fails_when=another message of the same speaker in the same minute is taken for a new text of it.
  it("keeps two messages of one speaker in one minute, and replaces one only when its id says so", () => {
    const at = (id: string, text: string): TranscriptMessage => ({ ...turn(0, text), id });
    expect(texts([at("a", "Book the boat.")], [at("b", "Cancel the train.")])).toEqual(["Book the boat.", "Cancel the train."]);
    expect(texts([at("", "Book the boat.")], [at("b", "Cancel the train.")])).toEqual(["Book the boat.", "Cancel the train."]);
    expect(texts([at("a", "yes")], [at("b", "yes")])).toEqual(["yes", "yes"]);
    expect(texts([at("a", "Book the boat.")], [at("a", "Cancel the train.")])).toEqual(["Cancel the train."]);
    expect(texts([at("a", "yes"), at("b", "yes")], [at("b", "yes")], [at("a", "yes")])).toEqual(["yes"]);
    expect(texts([at("a", "Book the boat.")], [at("b", "Cancel the train.")], [at("c", "Call the office.")])).toEqual(["Book the boat.", "Cancel the train."]);
  });

  // Value: protects=the rest of a message a shorter file cuts off; fails_when=the file's piece of it stands for all of them.
  it("replaces a message as a whole, unless the file has only a part of it", () => {
    const at = (text: string): TranscriptMessage => ({ ...turn(0, text), id: "m" });
    expect(texts([at("one"), at("two"), at("three")], [at("two")])).toEqual(["one", "two", "three"]);
    expect(texts([at("one"), at("two")], [at("uno")])).toEqual(["uno"]);
    expect(texts([at("one"), turn(1, "b")], [turn(1, "b"), at("uno")])).toEqual(["b", "uno"]);
  });

  // Value: protects=a turn without an id; fails_when=it is taken for the turn of a message the page names itself.
  it("does not pair a turn without an id with a message that is saved under its own", () => {
    const at = (id: string): TranscriptMessage => ({ ...turn(0, "yes"), id });
    expect(texts([at(""), at("b")], [at("b")])).toEqual(["yes", "yes"]);
    expect(texts([at("b"), at("")], [at("b")])).toEqual(["yes", "yes"]);
    expect(texts([at("")], [at("b")])).toEqual(["yes"]);
  });

  // Value: protects=an import of a very long chat; fails_when=every saved turn is compared with every new one.
  it("stays quick when nothing matches, and keeps every turn", () => {
    const many = (word: string, dated: boolean) => sessionBlocks(Array.from({ length: 30_000 }, (_, i) => ({ ...turn(i, `${word} ${i}`), id: "", ...(dated ? {} : { ts: null }) })));
    for (const dated of [true, false]) {
      const [old, now, back] = [many("old", dated).map((b, i) => ({ ...b, index: -1 - i })), many("new", dated), many("gone", dated)];
      const from = performance.now();
      expect(keepSavedTurns(old, now, new Set(back.map((_, i) => `User\nx${i}`)))).toHaveLength(60_000);
      expect(performance.now() - from).toBeLessThan(3_000);
    }
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`an import from a file that lost turns (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  let storage: Storage;
  beforeAll(async () => { db = await open(); storage = db.storage; });
  afterAll(async () => { await db.close(); });

  const body = async (id: string) => {
    let all = "";
    for (let p = 1; ; p++) {
      const page = await getPage(storage, `transcripts/gemini-cli/${id}-p${p}`);
      if (page === null || page.deleted_at !== null) return all;
      all += `${page.markdown_body}\n`;
    }
  };
  const numbers = async (id: string) => [...new Set(Array.from((await body(id)).matchAll(/turn (\d+) /g), (m) => Number(m[1])))];
  const versions = async () => Number((await storage.engine().query<{ n: number }>("SELECT COUNT(*)::int AS n FROM page_versions")).rows[0]!.n);

  // Value: protects=the older half of a long chat; fails_when=a shorter copy of the file replaces the pages.
  it("removes and writes nothing for a shorter copy", async () => {
    await ingestSessions(storage, [chat("short", turns(0, 30))], { embedFn });
    const before = await versions();
    expect(await ingestSessions(storage, [chat("short", turns(0, 4))], { embedFn })).toMatchObject({ parts_written: 0, parts_deleted: 0 });
    expect(await ingestSessions(storage, [chat("short", turns(20, 30), { title: "Another title", startedAt: T0 + 86_400_000 })], { embedFn })).toMatchObject({ parts_written: 0, parts_deleted: 0 });
    expect(await versions()).toBe(before);
    expect(await numbers("short")).toHaveLength(30);
  });

  // Value: protects=what is saved already after an update; fails_when=the merge renders an unchanged chat another way, and every part is embedded anew.
  it("writes an unchanged chat no second time and a longer one only from where it grew", async () => {
    const long = chat("same", turns(0, 30));
    const parts = prepareSession(long).parts.length;
    await ingestSessions(storage, [long], { embedFn });
    expect(await ingestSessions(storage, [long], { embedFn })).toMatchObject({ parts_written: 0, parts_unchanged: parts });
    const grown = chat("same", turns(0, 31));
    expect((await ingestSessions(storage, [grown], { embedFn })).parts_written).toBeLessThanOrEqual(2);
    for (const part of prepareSession(grown).parts) expect((await getPage(storage, part.slug))?.markdown_body).toBe(part.body);
  });

  it("adds the new turns behind the ones the file lost, under the chat's own title and day", async () => {
    await ingestSessions(storage, [chat("head", turns(0, 20))], { embedFn });
    await ingestSessions(storage, [chat("head", turns(16, 24), { title: "Later", startedAt: T0 + 86_400_000 })], { embedFn });
    expect(await numbers("head")).toEqual(Array.from({ length: 24 }, (_, i) => i));
    const page = (await getPage(storage, "transcripts/gemini-cli/head-p1"))!;
    expect(page.title).toStartWith("Chat head");
    expect(page.compiled_truth).toMatchObject({ date: "2026-04-02" });
    // The same file once more changes nothing.
    expect(await ingestSessions(storage, [chat("head", turns(16, 24), { title: "Later", startedAt: T0 + 86_400_000 })], { embedFn })).toMatchObject({ parts_written: 0, parts_deleted: 0 });
  });

  // Value: protects=a chat whose import stopped halfway; fails_when=a turn that stands in a new part or in the old one after it is lost.
  it("loses no turn after an import of an earlier release that stopped between two parts", async () => {
    const opening = { ...turn(-2), id: "e0", text: `an opening question ${"about the harbour ".repeat(300)}` };
    await ingestSessions(storage, [chat("half", [opening, ...turns(0, 30)])], { embedFn });
    const old = prepareSession(chat("half", [opening, ...turns(0, 30)])).parts;
    await ingestSessions(storage, [chat("half", turns(0, 30), { removed: [opening] })], { embedFn });
    for (const part of old.slice(1)) {
      await putPage(storage, { slug: part.slug, type: "conversation", allowAdHocType: true, title: part.title, markdown_body: part.body, compiled_truth: part.truth, written_by: PART_WRITERS.conversation_id, outsideText: true, keepOwnText: true });
    }
    await ingestSessions(storage, [chat("half", turns(20, 32))], { embedFn });
    const all = Array.from((await body("half")).matchAll(/^\[\d\d:\d\d\] \w+: turn (\d+)/gm), (m) => m[1]!);
    // Some stand there twice: nothing proves which of two equal stretches the older part repeats.
    expect([...new Set(all)]).toEqual(Array.from({ length: 32 }, (_, i) => String(i)));
  });

  const said = async (id: string, format = "gemini-cli") => (await getPage(storage, `transcripts/${format}/${id}-p1`))!.markdown_body.match(/: .*/g)!.map((s) => s.slice(2));

  // Value: protects=a turn in the middle of a saved page, which has no id there; fails_when=another message that begins with the same words takes its place.
  it("keeps a saved turn when another message begins with the same words", async () => {
    const at = (id: string, text: string): TranscriptMessage => ({ ...turn(0, text), id });
    const [a, b, c] = [at("a", "Hello."), at("b", "Please cancel the red booking"), at("c", "Thank you.")];
    await ingestSessions(storage, [chat("prefix", [a, b, c])], { embedFn });
    await ingestSessions(storage, [chat("prefix", [a, at("d", `${b.text} tomorrow`), c])], { embedFn });
    expect(await said("prefix")).toEqual(["Hello.", b.text, `${b.text} tomorrow`, "Thank you."]);
  });

  // Value: protects=a page whose credential an earlier release did not find; fails_when=the turn is kept in clear beside the redacted one, or another value counts as the same.
  it("takes a turn for its redacted form only when the marker is of the value that stood there", async () => {
    const value = "opal-river-9921";
    const [a, c] = [turn(0, "Hello."), turn(2, "Thank you.")];
    for (const [id, text, expected] of [["mark1", value, 3], ["mark2", "opal-river-0000", 4]] as const) {
      await ingestSessions(storage, [chat(id, [a, { ...turn(1, `The door code is ${text}, keep it.`), id: "" }, c])], { embedFn });
      await ingestSessions(storage, [chat(id, [a, { ...turn(1, `The door code is [REDACTED:labeled-credential:${fingerprintSecret(value)}], keep it.`), id: "other" }, c])], { embedFn });
      expect(await said(id)).toHaveLength(expected);
    }
  });

  // Value: protects=what one person said; fails_when=a rewind to another message with the same word takes the saved one with it.
  it("takes back only the message the rewind names", async () => {
    const line = (id: string, type: "user" | "gemini", content: string) => ({ id, type, content, timestamp: "2026-04-02T08:00:00Z" });
    const log = (...records: unknown[]) => parseGeminiCliSession([{ sessionId: "named", startTime: "2026-04-02T08:00:00Z", kind: "main" }, ...records]).sessions;
    await ingestSessions(storage, log(line("a", "user", "yes")), { embedFn });
    await ingestSessions(storage, log(line("b", "user", "yes"), { $rewindTo: "b" }, line("c", "user", "no")), { embedFn });
    expect(await said("named")).toEqual(["yes", "no"]);
  });

  const at = (id: string, text: string): TranscriptMessage => ({ ...turn(0, text), id });
  const save = (id: string, messages: TranscriptMessage[], opts: Partial<Parameters<typeof ingestSessions>[2]> = {}, extra: Partial<TranscriptSession> = {}) =>
    ingestSessions(storage, [chat(id, messages, extra)], { embedFn, ...opts });

  // Value: protects=another message with the same word; fails_when=what was taken back is looked for by its text, or the page does not say whose its middle turns are.
  it("takes back a turn in the middle of a page by its id alone", async () => {
    await save("middle", [at("a", "start"), at("b", "yes"), at("c", "end")]);
    await save("middle", [at("a", "start"), at("d", "no"), at("c", "end")], {}, { removed: [at("x", "yes")] });
    expect(await said("middle")).toEqual(["start", "yes", "no", "end"]);
    await save("middle", [at("a", "start"), at("c", "end")], {}, { removed: [at("b", "yes")] });
    expect(await said("middle")).toEqual(["start", "no", "end"]);
  });

  // Value: protects=pages stored before an update (embedding cost); fails_when=the ids of the middle turns are added to a page that changes in nothing else.
  it("writes the ids of the middle turns only with a page that is written anyway", async () => {
    const all = [at("a", "start"), at("b", "yes"), at("c", "end")];
    await save("noids", all);
    await storage.engine().query(`UPDATE pages SET compiled_truth = compiled_truth - 'inner_message_ids' WHERE slug LIKE 'transcripts/gemini-cli/noids-p%'`);
    const before = await versions();
    expect(await save("noids", all)).toMatchObject({ parts_written: 0 });
    expect(await versions()).toBe(before);
    // Nobody can tell whose turn it is: it stays.
    await save("noids", [at("a", "start"), at("c", "end")], {}, { removed: [at("b", "yes")] });
    expect(await said("noids")).toEqual(["start", "yes", "end"]);
    await save("noids", [...all, at("d", "more")]);
    const truth = (await getPage(storage, "transcripts/gemini-cli/noids-p1"))!.compiled_truth as Record<string, unknown>;
    expect(truth["inner_message_ids"]).toEqual(["b", "c"]);
    const found = await storage.engine().query(`SELECT 1 FROM chunks WHERE content LIKE '%inner_message_ids%'`);
    expect(found.rows).toHaveLength(0);
  });

  // Value: protects=a turn whose id the page does not hold; fails_when=texts are compared without the spaces between their words.
  it("keeps a turn that differs from another one only in where its words end", async () => {
    await save("spaces", [at("a", "Hello."), at("", "now here"), at("c", "Thank you.")]);
    await save("spaces", [at("a", "Hello."), at("d", "nowhere"), at("c", "Thank you.")]);
    expect(await said("spaces")).toEqual(["Hello.", "now here", "nowhere", "Thank you."]);
  });

  // Value: protects=the end of a long message; fails_when=its first piece in a shorter copy of the file replaces the saved pieces.
  it("keeps the longer text of a message a shorter copy cuts off", async () => {
    const long = `${"x".repeat(8000)}\nLAST_PARAGRAPH\n${"y".repeat(5000)}`;
    await save("cut", [at("m", long)]);
    const before = await body("cut");
    expect(await save("cut", [at("m", "x".repeat(8000))])).toMatchObject({ parts_written: 0, parts_deleted: 0 });
    expect(await body("cut")).toBe(before);
    // Named as replaced, it goes.
    await save("cut", [at("m", "x".repeat(8000))], {}, { removed: [at("m", long)] });
    expect(await body("cut")).not.toMatch(/LAST_PARAGRAPH|y{9}/);
  });

  // Value: protects=turns that say the same as the two before them; fails_when=more than the one turn a part repeats is taken for a repetition.
  it("reads two equal turns on both sides of a page's end as four", async () => {
    const big = (id: string, c: string) => at(id, c.repeat(4000));
    await save("pairs", [at("1", "begin"), big("2", "x"), big("3", "y"), big("4", "x"), big("5", "y"), at("6", "end")]);
    const before = await body("pairs");
    await save("pairs", [at("1", "begin")]);
    expect((await body("pairs")).length).toBe(before.length);
  });

  // Value: protects=what was said last; fails_when=an import that began earlier writes its older text over it, or loses what only it has.
  it("adds only what is missing from an import that is older than the saved one", async () => {
    const place = (minute: number) => ({ place: { at: `2026-04-02 08:0${minute}:00+00`, id: "job" } });
    await save("order", [at("a", "Hello."), at("m", "ship Friday, not Monday")], place(2));
    const before = await versions();
    expect(await save("order", [at("a", "Hello."), at("m", "ship Friday")], place(1), { title: "Older" })).toMatchObject({ parts_written: 0, sessions_failed: 0 });
    expect(await versions()).toBe(before);
    await save("order", [at("a", "Hello."), at("m", "ship Friday"), at("z", "and call them")], place(1), { title: "Older", removed: [at("a", "Hello.")] });
    expect(await said("order")).toEqual(["Hello.", "ship Friday, not Monday", "and call them"]);
    expect((await getPage(storage, "transcripts/gemini-cli/order-p1"))!.title).toStartWith("Chat order");
    // The saved one is still the newest: one between the two does not replace its text either.
    await save("order", [at("m", "ship Thursday")], { place: { at: "2026-04-02 08:01:30+00", id: "job" } });
    expect(await said("order")).toEqual(["Hello.", "ship Friday, not Monday", "and call them"]);
    // What a later import took back stays away.
    await save("order", [at("a", "Hello."), at("n", "done")], place(3), { removed: [at("m", ""), at("z", "")] });
    await save("order", [at("a", "Hello."), at("m", "ship Friday"), at("z", "and call them")], place(1));
    expect(await said("order")).toEqual(["Hello.", "done"]);
  });

  // Value: protects=a chat in search after an interrupted import; fails_when=a run that finds its pages unchanged leaves them out, or embeds every part once more.
  it("indexes what a stopped import left out of search, and only that", async () => {
    const long = chat("unindexed", turns(0, 30));
    const parts = prepareSession(long).parts;
    await ingestSessions(storage, [long], { embedFn });
    await storage.engine().query(`DELETE FROM documents WHERE source_path = $1`, [`page://${parts[1]!.slug}`]);
    let embedded = 0;
    const counted = async (t: string) => { embedded++; return embedFn(t); };
    expect(await ingestSessions(storage, [long], { embedFn: counted })).toMatchObject({ parts_written: 0, mirror_failures: 0 });
    const chunks = async (slug: string) => Number((await storage.engine().query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM chunks c JOIN documents d ON d.id = c.document_id WHERE d.source_path = $1`, [`page://${slug}`])).rows[0]!.n);
    expect(await chunks(parts[1]!.slug)).toBeGreaterThan(0);
    expect(embedded).toBe(await chunks(parts[1]!.slug));
    embedded = 0;
    await ingestSessions(storage, [long], { embedFn: counted });
    expect(embedded).toBe(0);
  });

  // Value: protects=everybody who waits for the chat's pages; fails_when=an unchanged long chat costs statements for each part.
  it("asks as much of the database for an unchanged chat of many parts as for one of few", async () => {
    const statements = async (id: string, n: number) => {
      const long = chat(id, turns(0, n));
      await ingestSessions(storage, [long], { embedFn });
      const engine = storage.engine();
      let count = 0;
      const counted = <T extends object>(e: T): T => new Proxy(e, { get: (o, key) => {
        const value = o[key as keyof T] as unknown;
        if (typeof value !== "function") return value;
        if (key === "transaction") return (fn: (tx: object) => unknown, ...rest: unknown[]) => value.call(o, (tx: object) => fn(counted(tx)), ...rest);
        return (...args: unknown[]) => { if (key === "query") count++; return value.apply(o, args); };
      } });
      const watched = counted(engine);
      const slow = new Proxy(storage, { get: (s, key) => key === "engine" ? () => watched : typeof s[key as keyof typeof s] === "function" ? (s[key as keyof typeof s] as unknown as (...args: unknown[]) => unknown).bind(s) : s[key as keyof typeof s] });
      expect(await ingestSessions(slow, [long], { embedFn })).toMatchObject({ parts_written: 0, parts_unchanged: prepareSession(long).parts.length });
      return count;
    };
    expect(await statements("many", 120)).toBe(await statements("few", 30));
  });

  // Value: protects=the spoken half of a message; fails_when=an export with its written half alone counts as the whole message.
  it("keeps what was spoken when the export holds only the written half of the message", async () => {
    const spoken = { content_type: "audio_transcription", direction: "out", text: "The tide turns at noon." };
    const answer = { id: "end", author: { role: "assistant" }, create_time: T0 / 1000 + 60, content: { content_type: "text", parts: ["Anything else?"] }, recipient: "all" };
    const exported = (parts: unknown[]) => parseChatGptExport([{ conversation_id: "halves", title: "Tides", create_time: T0 / 1000, current_node: "n2", mapping: {
      n1: { id: "n1", parent: null, children: ["n2"], message: { id: "m", author: { role: "user" }, create_time: T0 / 1000, content: { content_type: "multimodal_text", parts }, recipient: "all" } },
      n2: { id: "n2", parent: "n1", children: [], message: answer },
    } }]).sessions;
    await ingestSessions(storage, exported(["When does the tide turn?", spoken]), { embedFn });
    expect(await said("halves", "chatgpt")).toHaveLength(3);
    await ingestSessions(storage, exported(["When does the tide turn?"]), { embedFn });
    expect(await said("halves", "chatgpt")).toEqual(["When does the tide turn?", "The tide turns at noon.", "Anything else?"]);
    // The same message alone: its only turn on the page carries the id.
    const alone = (parts: unknown[]) => exported(parts).map((s) => ({ ...s, id: "alone", messages: s.messages.slice(0, -1) }));
    await ingestSessions(storage, alone(["When does the tide turn?", spoken]), { embedFn });
    await ingestSessions(storage, alone(["When does the tide turn?"]), { embedFn });
    expect(await said("alone", "chatgpt")).toEqual(["When does the tide turn?", "The tide turns at noon."]);
  });

  // Value: protects=a correction the person made; fails_when=the longer, replaced text is stored or stays on the page.
  it("stores the shorter text a message was replaced with, and not the one before", async () => {
    const first = { id: "m", type: "user", content: "ship Friday, please", timestamp: "2026-04-02T08:00:00Z" };
    const log = (...records: unknown[]) => parseGeminiCliSession([{ sessionId: "shorter", startTime: "2026-04-02T08:00:00Z", kind: "main" }, first, ...records]).sessions;
    const patch = { $patch: { updates: [{ id: "m", content: "stop" }] } };
    expect(log(patch)[0]!.messages.map((m) => m.text)).toEqual(["stop"]);
    await ingestSessions(storage, log(), { embedFn });
    await ingestSessions(storage, log(patch), { embedFn });
    expect(await said("shorter")).toEqual(["stop"]);
  });

  // Value: protects=turns that move to the next part; fails_when=a later import reads the conversation while only its first part is written.
  it("leaves no conversation half written for an import that comes meanwhile", async () => {
    const big = (i: number, name: string) => turn(i, `${name} ${"x".repeat(4000)}`);
    const [x, a, b, c] = [{ ...big(-2, "xray"), id: "x" }, big(0, "alfa"), big(2, "bravo"), turn(4, "charlie")];
    await ingestSessions(storage, [chat("whole", [a, b])], { embedFn, place: { at: "2026-04-02 08:00:00+00", id: "0" } });
    let other = false;
    await ingestSessions(storage, [chat("whole", [x, a, b])], { place: { at: "2026-04-02 09:00:00+00", id: "1" }, embedFn: async (t) => {
      if (!other) {
        other = true;
        await ingestSessions(storage, [chat("whole", [c])], { embedFn, place: { at: "2026-04-02 10:00:00+00", id: "2" } });
      }
      return embedFn(t);
    } });
    expect(other).toBe(true);
    const all = (await body("whole")).match(/xray|alfa|bravo|charlie/g)!;
    expect(all.filter((n, i) => n !== all[i - 1])).toEqual(["xray", "alfa", "bravo", "charlie"]);
  });

  it("drops what the person took back", async () => {
    await ingestSessions(storage, [chat("back", turns(0, 30))], { embedFn });
    const again = { ...turn(4), text: "another question" };
    await ingestSessions(storage, [chat("back", [...turns(0, 4), again], { removed: turns(4, 30) })], { embedFn });
    expect(await numbers("back")).toEqual([0, 1, 2, 3]);
    expect(await body("back")).toContain("another question");
  });

  // Value: protects=a turn another import just saved; fails_when=the turns read before its write are written over it.
  it("reads the saved turns only once no other import can write them", async () => {
    const [a, b, c] = [turn(0, "first"), turn(1, "second"), turn(2, "third")];
    for (const saved of [[a], []]) {
      const id = `race${saved.length}`;
      if (saved.length > 0) await ingestSessions(storage, [chat(id, saved)], { embedFn, place: { at: "2026-04-02 08:30:00+00", id: "0" } });
      const engine = storage.engine();
      let other = false;
      const transaction = async (fn: Parameters<typeof engine.transaction>[0]) => {
        if (!other) {
          other = true;
          await ingestSessions(storage, [chat(id, [a, b])], { embedFn, place: { at: "2026-04-02 09:00:00+00", id: "1" } });
        }
        return engine.transaction(fn);
      };
      const watched = new Proxy(engine, { get: (e, key) => key === "transaction" ? transaction : typeof e[key as keyof typeof e] === "function" ? (e[key as keyof typeof e] as (...args: unknown[]) => unknown).bind(e) : e[key as keyof typeof e] });
      const slow = new Proxy(storage, { get: (s, key) => key === "engine" ? () => watched : typeof s[key as keyof typeof s] === "function" ? (s[key as keyof typeof s] as unknown as (...args: unknown[]) => unknown).bind(s) : s[key as keyof typeof s] });
      await ingestSessions(slow, [chat(id, [a, c])], { embedFn });
      expect(other).toBe(true);
      const said = await body(id);
      for (const text of ["first", "second", "third"]) expect(said.split(`: ${text}`)).toHaveLength(2);
    }
  });

  // Value: protects=pages stored before an update (embedding cost); fails_when=turns only a newer release reads are written into a chat that did not go on.
  it("leaves a chat as an older release stored it until it goes on", async () => {
    const [q, late, answer] = [turn(0, "the question"), turn(2, "typed meanwhile"), turn(1, "the answer")];
    const reading = { title: "Chat before", startedAt: T0, messages: [q, answer], ownerBasis: "session_user" as const };
    await ingestSessions(storage, [chat("before", reading.messages)], { embedFn });
    const before = await versions();
    const now = (...more: TranscriptMessage[]) => chat("before", [q, late, answer, ...more], { earlier: { ...reading, messages: [q, answer, ...more] } });
    expect(await ingestSessions(storage, [now()], { embedFn })).toMatchObject({ parts_written: 0, parts_unchanged: 1, parts_deleted: 0 });
    // A file cut short says nothing new either.
    expect(await ingestSessions(storage, [chat("before", [late, answer], { earlier: { ...reading, messages: [answer] } })], { embedFn })).toMatchObject({ parts_written: 0 });
    expect(await versions()).toBe(before);
    await ingestSessions(storage, [now(turn(3, "and more"))], { embedFn });
    expect((await body("before")).match(/: .*/g)).toEqual([": the question", ": typed meanwhile", ": the answer", ": and more"]);
    // Now it holds the whole reading, and the file as it is changes nothing.
    expect(await ingestSessions(storage, [now(turn(3, "and more"))], { embedFn })).toMatchObject({ parts_written: 0 });
    // A prompt typed after the last import is new, also as the last turn.
    const typed = { ...turn(4, "one more thing"), ts: Date.now() + 60_000 };
    const all = now(turn(3, "and more"));
    await ingestSessions(storage, [{ ...all, messages: [...all.messages, typed] }], { embedFn });
    expect(await body("before")).toContain("one more thing");
  });

  // Value: protects=who said what; fails_when=a note an older release left plain under a part comes back as a turn of the person.
  it("does not take a note from before the marks for a turn", async () => {
    await ingestSessions(storage, [chat("oldnote", turns(0, 3))], { embedFn });
    const slug = "transcripts/gemini-cli/oldnote-p1";
    const page = (await getPage(storage, slug))!;
    const noted = `${page.markdown_body}\n\nUser: call the bank.\n`;
    await storage.engine().query("UPDATE pages SET markdown_body = $2, content_hash = 'old' WHERE slug = $1", [slug, noted]);
    await storage.engine().query(
      `INSERT INTO page_versions (slug, version_n, hash_prev, hash_new, body_snapshot, compiled_truth_snapshot, written_by, source_id)
       SELECT slug, 1 + (SELECT MAX(version_n) FROM page_versions WHERE slug = $1), 'x', 'old', markdown_body, compiled_truth, 'person', source_id FROM pages WHERE slug = $1`, [slug]);
    const before = await versions();
    expect(await ingestSessions(storage, [chat("oldnote", turns(0, 3))], { embedFn })).toMatchObject({ parts_written: 0 });
    expect(await versions()).toBe(before);
    await ingestSessions(storage, [chat("oldnote", turns(2, 4))], { embedFn });
    const now = (await getPage(storage, slug))!.markdown_body;
    expect(now.match(/call the bank/g)).toHaveLength(1);
    expect(now.indexOf("call the bank")).toBeGreaterThan(now.indexOf("turn 3 "));
    expect(now.trimEnd()).toEndWith(`User: call the bank.\n${OWN_TEXT_END}`);
  });

  // Value: protects=a person's note on a saved chat; fails_when=a line of it that looks like a turn is taken for one and moves with the chat.
  it("does not take a note written on a part for a turn", async () => {
    await ingestSessions(storage, [chat("note", turns(0, 3))], { embedFn });
    const slug = "transcripts/gemini-cli/note-p1";
    const page = (await getPage(storage, slug))!;
    await putPage(storage, { slug, markdown_body: `${page.markdown_body}\n\nUser: turn 99 is my own note.`, compiled_truth: page.compiled_truth, written_by: "person" });
    await ingestSessions(storage, [chat("note", turns(2, 4))], { embedFn });
    expect((await body("note")).match(/turn 99/g)).toHaveLength(1);
    expect((await getPage(storage, slug))!.markdown_body.trimEnd()).toEndWith(`User: turn 99 is my own note.\n${OWN_TEXT_END}`);
    expect(await numbers("note")).toEqual([0, 1, 2, 3, 99]);
  });
});

/**
 * Promises read out of the whole history (core/loops/extract.ts, owner-speaker.ts): how far back, whole
 * conversations, who the owner is on a recording that names nobody, and what is already old when it is read.
 *
 * Value: protects=the digest and waiting list from last year's promises, someone else's promise listed as the
 * owner's, and paying twice for one revision; fails_when=an old promise opens, a label that calls the owner by name is
 * taken as the owner's, the speaker question is asked again on the same revision, strangers' old mail is sent, a page on
 * today's list is read again, or a reread reopens what the owner ended; why_new=the look-back, the question and the
 * reread are new; seam=none.
 * no_claim=both models are stubs at our LLM seams; how well they answer is not exercised.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { renderMailThread } from "../src/core/connectors/render.ts";
import { extractLoops, loopsExtractSources, unreadablePages } from "../src/core/loops/extract.ts";
import { ownerSpeakerLabels } from "../src/core/loops/owner-speaker.ts";
import { loopsExtractDays } from "../src/core/loops/freshness.ts";
import { promiseCounts } from "../src/core/loops/counts.ts";
import { digestLoops, listLoops, ownerCloseLoop, recordLoopThread, sweepLoops } from "../src/core/loops/store.ts";
import { validateConfigValue } from "../src/core/runtime-config-schema.ts";
import { BudgetExhausted } from "../src/core/budget.ts";
import type { PageOwner } from "../src/core/loops/conversations.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import type { LlmFn } from "../src/core/llm/haiku.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const DAY = 86_400_000;
const ENV = { MEMRAIN_OWNER_NAMES: "Mark", MEMRAIN_LOOPS_EXTRACT_DAYS: "400", MEMRAIN_LOOPS_EXTRACT: "1", MEMRAIN_LOOPS_EXTRACT_VOICE: "1" };
const VOICE_WRITER = { written_by: "webhook:voicenotes", written_by_principal: "client:webhook:voicenotes" };
const PROMISE = "I will send the floor plans to the architect.";
/** Three voices, so code alone names no owner; the first calls him by name. */
const TALK = `[00:00:01] Speaker 1: Mark, what about the plans?[00:00:05] Speaker 2: ${PROMISE}[00:00:09] Speaker 3: Good.`;
const asks = (body: string) => ({ direction: "owed_by_me", text: "Send the floor plans", counterparty_name: "The architect", counterparty_email: "", due_iso: null as string | null, quote: body });
const items = (...commitments: unknown[]) => JSON.stringify({ owner_speaker: null, commitments, decisions_pending: [] });

type Answer = string | Error;
function stub(answer: () => Answer): { fn: LlmFn & SonnetFn; calls: Array<{ system: string; user: string; maxTokens?: number }> } {
  const calls: Array<{ system: string; user: string; maxTokens?: number }> = [];
  return {
    calls,
    fn: async (input) => {
      calls.push(input);
      const a = answer();
      if (a instanceof Error) throw a;
      return { text: a, modelId: "stub", usage: { inputTokens: 100, outputTokens: 20 } };
    },
  };
}
const owner = (label: string[] | null, sure = "certain") => stub(() => JSON.stringify({ owner: label, sure, proof: "x" }));

describe("promise history settings and the speaker answer", () => {
  it("takes a look-back of 1 to 3650 days and nothing else", () => {
    expect(loopsExtractDays({})).toBe(30);
    expect(loopsExtractDays({ MEMRAIN_LOOPS_EXTRACT_DAYS: "3650" })).toBe(3650);
    for (const v of ["", "0", "-3", "abc", "1.5", "3651", "99999"]) expect(loopsExtractDays({ MEMRAIN_LOOPS_EXTRACT_DAYS: v })).toBe(30);
    for (const v of ["1", "365", "3650"]) expect(validateConfigValue("MEMRAIN_LOOPS_EXTRACT_DAYS", v)).toEqual({ ok: true, value: v });
    for (const v of ["0", "3651", "x"]) expect(validateConfigValue("MEMRAIN_LOOPS_EXTRACT_DAYS", v).ok).toBe(false);
  });

  it("accepts only sure labels of the page that never call the owner by name", () => {
    const po: PageOwner = {
      names: ["Mark"], emails: [], labels: new Set(), monologue: false,
      turns: [{ label: "Speaker 1", text: "Mark, are you there?" }, { label: "Speaker 2", text: "Yes." }, { label: "Speaker 3", text: "Hello." }],
    };
    const labels = (o: unknown) => ownerSpeakerLabels(typeof o === "string" ? o : JSON.stringify(o), po);
    expect(labels({ owner: ["Speaker 2"], sure: "likely" })).toEqual(["Speaker 2"]);
    expect(labels({ owner: ["Speaker 2", "Speaker 3"], sure: "certain" })).toEqual(["Speaker 2", "Speaker 3"]);
    for (const o of [
      { owner: ["Speaker 1"], sure: "certain" }, { owner: ["Speaker 2", "Speaker 1"], sure: "certain" }, { owner: ["Speaker 9"], sure: "certain" },
      { owner: ["Speaker 2"], sure: "guess" }, { owner: ["Speaker 2"] }, { owner: "Speaker 2", sure: "certain" }, { owner: [], sure: "certain" },
      { owner: null, sure: "certain" }, { owner: [7], sure: "certain" }, "not json", "",
    ]) expect(labels(o)).toEqual([]);
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`promise history (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  beforeEach(async () => {
    db = await open();
    e = db.storage.engine();
  });
  afterEach(async () => { await db.close(); });

  const note = async (id: string, days: number, body = TALK) => {
    const slug = `voicenotes/${id}`;
    await putPage(db.storage, {
      slug, type: "note", title: id, source_id: "default", ...VOICE_WRITER, markdown_body: body,
      compiled_truth: { voicenotes_event_at: new Date(Date.now() - days * DAY).toISOString() },
    });
    return slug;
  };
  const run = (llm: LlmFn, sonnet: SonnetFn, more: Record<string, unknown> = {}) =>
    extractLoops(e, "default", { llmFn: llm, sonnetFn: sonnet, kinds: ["voice"], env: ENV, ...more });
  const rows = async () => (await e.query<{ status: string; closed_by: string | null; reply_check_reason: string | null }>(
    `SELECT status, closed_by, reply_check_reason FROM open_loops WHERE detector = 'llm_extract' ORDER BY id`)).rows;
  const listed = async () => [
    ...await listLoops(e, undefined),
    ...await digestLoops(e, undefined, { cap: 10, remindWindows: [[new Date(Date.now() - 500 * DAY).toISOString(), new Date(Date.now() + DAY).toISOString()]] }),
  ];
  const ASIDE = { status: "stale", closed_by: "staleness", reply_check_reason: "older than 7 days with no follow-up" };

  it("stores a year-old promise set aside, on the label the stronger model named, and lists it nowhere", async () => {
    await note("old", 365);
    const llm = stub(() => items(asks(PROMISE)));
    const who = owner(["Speaker 2"]);
    const dry = await run(llm.fn, who.fn, { dryRun: true });
    expect(dry.pages).toMatchObject([{ owner: ["Speaker 2"], items: [{ history: true }] }]);
    expect((await e.query(`SELECT 1 FROM loop_extract_scans`)).rows).toEqual([]);

    expect(await run(llm.fn, who.fn)).toMatchObject({ read: 1, opened: 0, history: 1, misattributed: 0 });
    expect(await rows()).toEqual([ASIDE]);
    expect(await listed()).toEqual([]);
    await sweepLoops(e, "default");
    expect(await listed()).toEqual([]);
    expect(who.calls[1]!.user).toStartWith("The account owner's name: \"Mark\".\n\n<data>\nSpeaker 1: Mark, what about the plans?\nSpeaker 2: ");
    expect(who.calls[1]!.maxTokens).toBe(300);
    expect(llm.calls[1]!.user).toContain('The owner speaks as: "Speaker 2"');
  });

  it("opens a recent one, and an old one whose due date is ahead", async () => {
    await note("recent", 2);
    await note("due", 200, TALK.replace("floor plans", "tax papers"));
    const due = new Date(Date.now() + 20 * DAY).toISOString().slice(0, 10);
    const llm: LlmFn = async (i) => ({
      text: items(i.user.includes("tax papers") ? { ...asks("I will send the tax papers to the architect."), due_iso: due } : asks(PROMISE)), modelId: "stub",
    });
    expect(await run(llm, owner(["Speaker 2"]).fn)).toMatchObject({ read: 2, opened: 2, history: 0 });
    expect((await rows()).map((r) => r.status)).toEqual(["open", "open"]);
  });

  it("refuses a named label that calls the owner by name", async () => {
    await note("wrong", 2, `[00:00:01] Speaker 1: Mark, ${PROMISE}[00:00:05] Speaker 2: Fine.[00:00:09] Speaker 3: Good.`);
    expect(await run(stub(() => items(asks(PROMISE))).fn, owner(["Speaker 1"]).fn)).toMatchObject({ opened: 0, history: 0, misattributed: 1 });
    expect(await rows()).toEqual([]);
  });

  it("asks who the owner is once per revision, also when the read fails or the answer is no use, and never without a name", async () => {
    const slug = await note("once", 100);
    const down = stub(() => new Error("model down"));
    const who = owner(["Speaker 2"]);
    expect(await run(down.fn, who.fn)).toMatchObject({ read: 0, errors: 1 });
    // The page counts as neither read nor given up.
    expect((await promiseCounts(e)).read).toBe(0);
    expect(await run(stub(() => items(asks(PROMISE))).fn, who.fn)).toMatchObject({ read: 1, history: 1 });
    expect(who.calls).toHaveLength(1);
    expect((await promiseCounts(e)).read).toBe(1);

    await note("once", 100, `${TALK} And more.`);
    const prose = stub(() => "Speaker 2, I think.");
    await run(down.fn, prose.fn);
    expect(await run(stub(() => items(asks(PROMISE))).fn, prose.fn)).toMatchObject({ read: 1, misattributed: 1 });
    expect(prose.calls).toHaveLength(1);
    expect((await e.query(`SELECT owner_labels, reader FROM loop_extract_scans WHERE page_slug = $1`, [slug])).rows).toEqual([{ owner_labels: [], reader: 2 }]);

    await note("nameless", 100, `${TALK} Bye.`);
    await run(stub(() => items()).fn, who.fn, { env: { ...ENV, MEMRAIN_OWNER_NAMES: "" } });
    expect(who.calls).toHaveLength(1);
  });

  it("stops on a refused budget, and lets a page whose question failed wait without holding up the rest", async () => {
    await note("a", 100);
    const llm = stub(() => items(asks(PROMISE)));
    expect(await run(llm.fn, stub(() => new BudgetExhausted("cost", "spent")).fn)).toMatchObject({ read: 0, errors: 0, stopped: "budget" });
    expect((await e.query(`SELECT 1 FROM loop_extract_scans`)).rows).toEqual([]);

    const down = stub(() => new Error("no access"));
    expect(await run(llm.fn, down.fn)).toMatchObject({ read: 0, errors: 1 });
    expect(llm.calls).toHaveLength(0);
    expect(await run(llm.fn, down.fn)).toMatchObject({ candidates: 0 });
    await e.query(`UPDATE loop_extract_scans SET scanned_at = scanned_at - interval '7 hours'`);
    expect(await run(llm.fn, owner(["Speaker 2"]).fn)).toMatchObject({ read: 1, history: 1 });
  });

  it("sends the whole of a conversation up to 120,000 characters", async () => {
    const middle = "The pivotal words sit right here in the middle.";
    const filler = "and so it went on. ".repeat(2900);
    const body = `${TALK} ${filler}${middle} ${filler}`;
    expect(body.length).toBeGreaterThan(110_000);
    await note("long", 3, body);
    const llm = stub(() => items());
    const who = owner(["Speaker 2"]);
    await run(llm.fn, who.fn);
    for (const call of [llm.calls[0]!, who.calls[0]!]) {
      expect(call.user).toContain(middle);
      expect(call.user.trimEnd()).toEndWith("went on.\n</data>");
    }
    expect(llm.calls[0]!.maxTokens).toBe(4_000);
  });

  it("reads what an older reader read once more, only past the fresh window; what the owner ended stays ended, what was set aside stays so", async () => {
    const old = await note("aside", 60);
    const ended = await note("ended", 60, TALK.replace("floor plans", "tax papers"));
    const fresh = await note("fresh", 2, TALK.replace("floor plans", "keys"));
    const llm = (): LlmFn => async (i) => ({
      text: items(asks(["tax papers", "keys"].map((w) => (i.user.includes(w) ? PROMISE.replace("floor plans", w) : "")).find(Boolean) || PROMISE)), modelId: "stub",
    });
    const who = owner(["Speaker 2"]);
    expect(await run(llm(), who.fn)).toMatchObject({ read: 3, opened: 1, history: 2 });
    const id = async (slug: string) => Number((await e.query<{ id: number }>(`SELECT id FROM open_loops WHERE page_slug = $1`, [slug])).rows[0]!.id);
    // As the release before left them: read by reader 1, one of them given up on, one ended by the owner.
    await e.query(`UPDATE open_loops SET status = 'open', closed_at = NULL, closed_by = NULL WHERE id = $1`, [await id(ended)]);
    await ownerCloseLoop(e, undefined, await id(ended), "done");
    await e.query(`UPDATE loop_extract_scans SET reader = 1, owner_labels = NULL, owner_hash = NULL`);
    await e.query(`UPDATE loop_extract_scans SET outcome = 'rejected', dropped = '{}', attempts = 3 WHERE page_slug = $1`, [old]);
    expect(await loopsExtractSources(e, ENV)).toEqual(["default"]);

    const bad = stub(() => "no json");
    expect(await run(bad.fn, who.fn)).toMatchObject({ candidates: 2, errors: 2 });
    // Its first try by this reader: not given up on, and due again.
    expect(await unreadablePages(e, ["default"], new Date(Date.now() - DAY).toISOString())).toBe(0);
    await e.query(`UPDATE loop_extract_scans SET scanned_at = scanned_at - interval '7 hours' WHERE outcome = 'rejected'`);
    expect(await run(llm(), who.fn)).toMatchObject({ candidates: 2, read: 2, opened: 0, history: 0 });
    expect(who.calls).toHaveLength(5);
    const state = async (slug: string) => (await e.query(`SELECT status, closed_by FROM open_loops WHERE page_slug = $1`, [slug])).rows;
    expect(await state(old)).toEqual([{ status: "stale", closed_by: "staleness" }]);
    expect(await state(ended)).toEqual([{ status: "done", closed_by: "owner_done" }]);
    expect(await state(fresh)).toEqual([{ status: "open", closed_by: null }]);
    expect(await run(llm(), who.fn)).toMatchObject({ candidates: 0 });
    expect(await loopsExtractSources(e, ENV)).toEqual([]);
  });

  it("reads an old mail thread only when the owner wrote in it, and none past the look-back; an older reader's mail stays read", async () => {
    const me = "me@example.com";
    await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "/mail" });
    const thread = async (id: string, days: number, mine: boolean) => {
      const [from, to] = mine ? [me, "ana@example.net"] : ["ana@example.net", me];
      const page = renderMailThread({ service: "gmail", accountLabel: me }, { threadId: id, messages: [{
        id, messageIdHeader: null, subject: id, from: { name: null, email: from }, to: [{ name: null, email: to }], cc: [],
        date: new Date(Date.now() - days * DAY).toISOString(), bodyText: `I will send the ${id} papers on Monday.`, bodyHtml: null, attachments: [], listUnsubscribe: false, categories: [],
      }] });
      await putPage(db.storage, { slug: `mail/${page.slug}`, title: page.title, markdown_body: page.body, source_id: "mail", compiled_truth: page.truth });
      await recordLoopThread(e, { sourceId: "mail", slug: `mail/${page.slug}`, signals: page.loop! });
    };
    await thread("theirs-old", 90, false);
    expect(await loopsExtractSources(e, ENV)).toEqual([]);
    await thread("theirs-new", 20, false);
    await thread("mine-old", 90, true);
    await thread("mine-ancient", 500, true);
    const llm = stub(() => items());
    const read = () => extractLoops(e, "mail", { llmFn: llm.fn, kinds: ["mail"], env: ENV });
    expect(await loopsExtractSources(e, ENV)).toEqual(["mail"]);
    expect(await read()).toMatchObject({ candidates: 2, read: 2 });
    expect(llm.calls.map((c) => /Subject: (\S+)/.exec(c.user)![1])).toEqual(["theirs-new", "mine-old"]);
    await e.query(`UPDATE loop_extract_scans SET reader = 1`);
    expect(await read()).toMatchObject({ candidates: 0 });
    expect(await loopsExtractSources(e, ENV)).toEqual([]);
  });
});

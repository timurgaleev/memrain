/**
 * Promises in languages without word rules (core/loops/language.ts): they open
 * on the model's `speech` and close on its `how`, beside the rules on who wrote
 * what; English, German and Russian text keeps its word rules whatever language
 * the model names.
 *
 * Value: protects=an owner who writes French, Polish, Spanish, Ukrainian or Italian gets their own promises on the list,
 * and nobody gets hearsay there; fails_when=a firm promise in another language is dropped, a conditional, retold or
 * unvouched one opens, a mislabelled English, German or Russian sentence slips past its rules, a question or a delay
 * closes an item, or an unchanged page is sent again; why_new=the word lists knew three languages; seam=none.
 * no_claim=the answers in fixtures/loops_languages.json are written by hand, wrong ones among them: how well the real
 * model labels these sentences is not measured here.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { renderMailThread } from "../src/core/connectors/render.ts";
import type { MailMessage } from "../src/core/connectors/model.ts";
import type { LlmFn } from "../src/core/llm/haiku.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { recordLoopThread } from "../src/core/loops/store.ts";
import { decisionHolds, type PageOwner } from "../src/core/loops/conversations.ts";
import { extractLoops, LOOPS_EXTRACT_SYSTEM_PROMPT, type LoopsExtractResult } from "../src/core/loops/extract.ts";
import { asks, howOf, langOf, readsAsWordRules, speechOf, wordRulesApply } from "../src/core/loops/language.ts";
import { settledIn, type SaidTurn } from "../src/core/loops/settlement.ts";

setDefaultTimeout(120_000);

interface Case {
  lang: string; kind: string; by: "me" | "other"; text: string; direction: string; speech: string; want: "open" | "none" | "closed";
  also?: string; later?: { by: "me" | "other"; text: string; how: string };
}
const { cases: CASES } = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/loops_languages.json"), "utf8")) as { cases: Case[] };
const LANGS = [...new Set(CASES.map((c) => c.lang))];

const ME = "me@example.com";
const ANA = "ana@example.net";
const SRC = "mail";
let seq = 0;
function msg(by: "me" | "other", ageHours: number, body: string): MailMessage {
  const [from, to] = by === "me" ? [ME, ANA] : [ANA, ME];
  return {
    id: `l${++seq}`, messageIdHeader: null, subject: "Pilot", from: { name: null, email: from }, to: [{ name: null, email: to }], cc: [],
    date: new Date(Date.now() - ageHours * 3_600_000).toISOString(), bodyText: body, bodyHtml: null, attachments: [], listUnsubscribe: false, categories: [],
  };
}
async function storeThread(storage: Storage, threadId: string, messages: MailMessage[]): Promise<string> {
  const page = renderMailThread({ service: "gmail", accountLabel: ME }, { threadId, messages });
  const slug = `${SRC}/${page.slug}`;
  await putPage(storage, { slug, title: page.title, markdown_body: page.body, source_id: SRC, compiled_truth: page.truth });
  await recordLoopThread(storage.engine(), { sourceId: SRC, slug, signals: page.loop! });
  return slug;
}
function stub(answer: (user: string) => unknown): { fn: LlmFn; calls: string[] } {
  const calls: string[] = [];
  return { calls, fn: async (input) => { calls.push(input.user); return { text: JSON.stringify(answer(input.user)), modelId: "stub", usage: { inputTokens: 500, outputTokens: 80 } }; } };
}
const item = (quote: string, more: Record<string, unknown> = {}) =>
  ({ direction: "owed_by_me", text: `About: ${quote}`, counterparty_name: "Ana", counterparty_email: ANA, due_iso: null, quote, ...more });
const dropped = async (e: Engine, slug: string) => (await e.query<{ dropped: unknown }>(`SELECT dropped FROM loop_extract_scans WHERE page_slug = $1`, [slug])).rows[0]?.dropped;

describe("what the code takes from the model and from the text", () => {
  it("accepts known values only", () => {
    expect(["fr", "pt-BR", "UK", "und", "french", "", 7, null].map(langOf)).toEqual(["fr", "pt", "uk", null, null, null, null, null]);
    expect(["firm", "FIRM", "sure", undefined].map(speechOf)).toEqual(["firm", null, null, null]);
    expect(["done", "cancelled", "finished", null].map(howOf)).toEqual(["done", "cancelled", null, null]);
    // A dated promise nobody asked for was left out. Whether the model now names it takes a run with a real one.
    expect(LOOPS_EXTRACT_SYSTEM_PROMPT).toContain("A promise counts also when nobody asked for it");
    for (const field of ["\"lang\"", "\"speech\"", "\"how\""]) expect(LOOPS_EXTRACT_SYSTEM_PROMPT).toContain(field);
  });

  it("tells English, German and Russian from other text", () => {
    for (const t of ["Alex said he'll send the invoice.", "Paul sagte, er schickt dir die Rechnung.", "Павел сказал, что отправит счёт завтра.", "Привет, я пришлю договор."]) expect(readsAsWordRules(t)).toBe(true);
    expect(CASES.filter((c) => readsAsWordRules(c.text)).map((c) => c.text)).toEqual([]);
    for (const t of ["Ik stuur je morgen de offerte.", "Eu envio o contrato amanhã.", "Jag skickar avtalet imorgon.", "明日契約書を送ります。"]) expect(readsAsWordRules(t)).toBe(false);
    // A Russian mail that names a Ukrainian street stays Russian; a Ukrainian sentence without a letter of its own follows its message.
    expect(readsAsWordRules("Пришлите документы на улицу Хрещатик, офис компании Мрія, или принесите лично.")).toBe(true);
    expect(wordRulesApply("uk", "Завтра забронюю залу.", "Доброго дня, Ірино! Завтра забронюю залу. Решту напишу пізніше.")).toBe(false);
    expect(wordRulesApply("fr", "Alex said he'll send the invoice.", "Bonjour. Alex said he'll send the invoice.")).toBe(true);
  });

  it("does not take a few English words in other text for English", () => {
    const mail = "Bonjour Ana,\nJe vous envoie le contrat Friday. Merci pour votre aide.\n\nThe information in this email is for you and your team, please delete it if it is not yours.";
    for (const t of ["Je vous envoie le contrat Friday.", "Te mando el deck after lunch.", "Domani mando il report before lunch.", "Wyślę ofertę w Friday, to jest pewne.",
      "Ik stuur je de offerte morgen, die is klaar.", "Le envío el contrato after the call, gracias.", "明日 the contract を送ります。"]) expect(readsAsWordRules(t)).toBe(false);
    // An English footer longer than the mail does not reach into a French sentence, only into one that shows no language.
    expect(wordRulesApply("fr", "Je vous envoie le contrat Friday.", mail)).toBe(false);
    expect(wordRulesApply("fr", "Invoice goes out Monday.", mail.replace(/^[\s\S]*Merci/, "Hello"))).toBe(true);
    for (const t of ["I'll send it.", "Alex said the invoice goes out Monday.", "Zoë said André will pay the bill.", "She told me the report goes out tomorrow.",
      "Der Vertrag ist raus.", "Sie meinte, das kommt morgen.", "Alex hat gesagt, er schickt die Rechnung."]) expect(readsAsWordRules(t)).toBe(true);
  });

  it("knows a question in any script", () => {
    for (const t of ["Ready?", "Έτοιμο;", "جاهز؟", "準備できた？", "պատրա՞ստ է"]) expect(asks(t)).toBe(true);
    for (const t of ["The deck; the invoice.", "Έτοιμο.", "Fertig!"]) expect(asks(t)).toBe(false);
  });
});

describe("closing an item in another language", () => {
  const PROMISE = "Je vous enverrai la maquette demain.";
  const ana = `Ana Lee <${ANA}>`;
  const turns = (...later: Array<[from: string, text: string]>): SaidTurn[] =>
    [{ mine: true, from: ME, text: PROMISE }, ...later.map(([from, text]) => ({ mine: from === ME, from, text }))];
  const settles = (by: string, how: string | null, o: { from?: string; onlyOne?: boolean; listed?: boolean; lang?: string | null; more?: Array<[string, string]> } = {}) =>
    settledIn("commitment_owed_by_me", PROMISE, by, turns([o.from ?? ME, by], ...(o.more ?? [])), o.onlyOne ?? false, o.listed ?? false,
      { lang: o.lang === undefined ? "fr" : o.lang, how: howOf(how) }) !== null;

  it("needs done or cancelled, about the item, in one later message of someone who can say it", () => {
    const DONE = "La maquette est partie ce matin.";
    expect(settles(DONE, "done")).toBe(true);
    expect(settles(DONE, "done", { from: ana })).toBe(true);
    expect(settles("La maquette n'est plus nécessaire.", "cancelled", { from: ana })).toBe(true);
    expect(settles("C'est fait.", "done", { onlyOne: true })).toBe(true);

    for (const how of ["postponed", "other", null]) expect(settles(DONE, how)).toBe(false);
    expect(settles("La maquette est partie ?", "done")).toBe(false);
    expect(settles(DONE, "done", { listed: true })).toBe(false);
    expect(settles("Le parking est payé.", "done")).toBe(false);
    // "demain", "vous": words any sentence has are not what the item is about.
    expect(settles("Demain je vous appelle.", "done")).toBe(false);
    expect(settles(DONE, "done", { more: [[ME, DONE]] })).toBe(false);
    expect(settles(DONE, "done", { from: "Ben <ben@example.net>", more: [[ana, "Merci."]] })).toBe(false);
  });

  it("holds an English, German or Russian sentence to its words, whatever the model names it", () => {
    for (const by of ["The maquette is not ready yet.", "Die Maquette ist noch nicht fertig.", "Maquette: это ещё не готово, пришлю когда смогу."]) {
      expect(settles(by, "done", { onlyOne: true })).toBe(false);
    }
  });
});

describe("whose words settle an item", () => {
  const ana = `Ana Lee <${ANA}>`;
  const between = (type: Parameters<typeof settledIn>[0], first: [from: string, text: string], then: [from: string, text: string], lang: string | null, how: string) =>
    settledIn(type, first[1], then[1], [first, then].map(([from, text]) => ({ mine: from === ME, from, text })), false, false, { lang, how: howOf(how) }) !== null;

  it("goes by the later sentence's language, not the promise's", () => {
    const promise: [string, string] = [ME, "I will send you the contrat tomorrow."];
    const say = (text: string, lang: string | null, how: string) => between("commitment_owed_by_me", promise, [ME, text], lang, how);
    for (const lang of ["en", "fr"]) {
      expect(say("Je reporterai le contrat.", lang, "postponed")).toBe(false);
      expect(say("Le contrat est parti ce matin.", lang, "done")).toBe(true);
    }
    expect(say("Je reporterai le contrat.", null, "postponed")).toBe(false);
    // English keeps its words whatever `how` says, a sentence too short to read as English too.
    for (const lang of ["en", "fr"]) expect(say("The contrat is not ready yet.", lang, "done")).toBe(false);
    expect(say("Contrat is on its way.", "en", "other")).toBe(true);
    const french: [string, string] = [ME, "Je vous enverrai le contrat demain."];
    expect(between("commitment_owed_by_me", french, [ME, "The contrat will follow tomorrow."], "en", "done")).toBe(false);
  });

  it("closes a promise to the owner as done only on the word of the one who made it", () => {
    const promise: [string, string] = [ana, "Je vous enverrai le contrat demain."];
    const say = (from: string, text: string, how: string) => between("commitment_owed_to_me", promise, [from, text], "fr", how);
    expect(say(ME, "J'ai envoyé le contrat.", "done")).toBe(false);
    expect(say(ana, "J'ai envoyé le contrat.", "done")).toBe(true);
    for (const from of [ME, ana]) expect(say(from, "Le contrat n'est plus nécessaire.", "cancelled")).toBe(true);
    // The word rules tell the two apart, so there the owner's own "received" still counts.
    const english: [string, string] = [ana, "I will send you the contract tomorrow."];
    expect(between("commitment_owed_to_me", english, [ME, "I have received the contract."], "en", "done")).toBe(true);
    expect(between("commitment_owed_to_me", english, [ME, "I have sent the contract."], "en", "done")).toBe(false);
  });
});

describe("a decision in another language", () => {
  const po = (turns: PageOwner["turns"]): PageOwner => ({ names: ["Mark Weber"], emails: [], labels: new Set(["Mark"]), monologue: false, turns });
  it("still needs the right speaker and someone to put it to", () => {
    const quote = "On prend le notaire de Lyon ou celui de Paris ?";
    const two = po([{ label: "Lena", text: quote }, { label: "Mark", text: "Je regarde." }] as PageOwner["turns"]);
    const three = po([...two.turns, { label: "Ben", text: "D'accord." }] as PageOwner["turns"]);
    expect(decisionHolds(quote, two, new Set(["Mark"]), false)).toBe(true);
    expect(decisionHolds(quote, three, new Set(["Mark"]), false)).toBe(false);
    expect(decisionHolds(quote, two, new Set(), false)).toBe(false);
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`promises in other languages (${name})`, () => {
  const run = async (fn: (storage: Storage, e: Engine) => Promise<void>) => {
    const db = await open();
    try {
      await registerSource(db.storage.engine(), { id: SRC, kind: "mailbox", pathPrefix: "/mail" });
      await fn(db.storage, db.storage.engine());
    } finally {
      await db.close();
    }
  };
  /** One thread with one message of the owner's (or Ana's) and the item the model names on it. */
  const one = async (storage: Storage, text: string, more: Record<string, unknown>, by: "me" | "other" = "me"): Promise<LoopsExtractResult & { counts: unknown }> => {
    const slug = await storeThread(storage, `t${++seq}`, [msg(by === "me" ? "other" : "me", 60, "1."), msg(by, 50, text)]);
    const r = await extractLoops(storage.engine(), SRC, { kinds: ["mail"], llmFn: stub(() => ({ commitments: [item(text, more)], decisions_pending: [], settled: [] })).fn });
    return { ...r, counts: await dropped(storage.engine(), slug) };
  };

  it("keeps the measuring set within its bounds", async () => {
    await run(async (storage, e) => {
      const asked = (c: Case, settling: boolean) => {
        const say = (quote: string) => item(quote, { direction: c.direction, lang: c.lang, speech: c.speech });
        return settling
          ? { commitments: [], decisions_pending: [], settled: [{ quote: c.text, by: c.later!.text, lang: c.lang, how: c.later!.how }] }
          : { commitments: [c.text, ...(c.also ? [c.also] : [])].map(say), decisions_pending: [], settled: [] };
      };
      const read = (settling: boolean) => extractLoops(e, SRC, { kinds: ["mail"], limit: 100, llmFn: stub((user) => asked(CASES[Number(/\nCase (\d+)\n/.exec(user)![1])]!, settling)).fn });
      const threads = CASES.map((c, i) => [msg("other", 60, `Case ${i}\n`), msg(c.by, 50, [c.text, c.also].filter(Boolean).join(" "))]);
      for (const [i, t] of threads.entries()) await storeThread(storage, `c${i}`, t);
      expect(await read(false)).toMatchObject({ read: CASES.length, errors: 0 });
      const opened = new Set((await e.query<{ quote: string }>(`SELECT evidence->0->>'quote' AS quote FROM open_loops WHERE detector = 'llm_extract'`)).rows.map((r) => r.quote));
      for (const [i, c] of CASES.entries()) if (c.later) await storeThread(storage, `c${i}`, [...threads[i]!, msg(c.later.by, 20, c.later.text)]);
      expect(await read(true)).toMatchObject({ read: CASES.filter((c) => c.later).length, errors: 0 });
      const closed = new Set((await e.query<{ quote: string }>(`SELECT evidence->0->>'quote' AS quote FROM open_loops WHERE detector = 'llm_extract' AND status = 'done'`)).rows.map((r) => r.quote));

      const measured = Object.fromEntries(LANGS.map((lang) => {
        const of = CASES.filter((c) => c.lang === lang);
        const wrong = (list: Case[]) => list.map((c) => c.kind);
        return [lang, {
          cases: of.length,
          falseKeeps: wrong(of.filter((c) => c.want === "none" && opened.has(c.text))),
          missed: wrong(of.filter((c) => c.want !== "none" && !opened.has(c.text))),
          falseCloses: wrong(of.filter((c) => c.want !== "closed" && closed.has(c.text))),
          leftOpen: wrong(of.filter((c) => c.want === "closed" && !closed.has(c.text))),
        }];
      }));
      const clean = { cases: 12, falseKeeps: [], missed: [], falseCloses: [], leftOpen: [] };
      // The Polish answer calls a retold promise firm: with no Polish word rules nothing catches it. One a language is the bound.
      expect(measured).toEqual({ fr: clean, pl: { ...clean, falseKeeps: ["reported"] }, es: clean, it: clean, uk: clean });
    });
  });

  it("keeps an English, German or Russian retold promise out though the model calls it firm French", async () => {
    await run(async (storage) => {
      const firm = { lang: "fr", speech: "firm" };
      for (const text of ["Alex said I will send you the invoice.", "Paul sagte, ich schicke dir morgen die Rechnung.", "Павел сказал, что я пришлю договор завтра."]) {
        expect(await one(storage, text, firm)).toMatchObject({ opened: 0, misattributed: 1, counts: { misattributed: 1 } });
        expect(await one(storage, text, { ...firm, direction: "owed_to_me" }, "other")).toMatchObject({ opened: 0, misattributed: 1 });
      }
      for (const text of ["I will send you the offer if the bank agrees.", "Ich schicke dir das Angebot, wenn die Bank zustimmt.", "Я пришлю договор, если банк согласится."]) {
        expect(await one(storage, text, firm)).toMatchObject({ opened: 0, not_firm: 1, counts: { not_firm: 1 } });
      }
      // Under its own name each is judged as before: the word rules, not the model's label.
      expect(await one(storage, "I will send you the draft if the bank agrees.", { lang: "en", speech: "other" })).toMatchObject({ opened: 1, not_firm: 0, counts: {} });
    });
  });

  it("leaves out what the answer does not vouch for, and what the wrong person wrote", async () => {
    await run(async (storage) => {
      const text = "Je vous envoie le contrat vendredi.";
      for (const more of [{}, { lang: "fr" }, { speech: "firm" }, { lang: "fr", speech: "certain" }, { lang: "und", speech: "firm" }]) {
        expect(await one(storage, text, more)).toMatchObject({ opened: 0, language_unchecked: 1, counts: { language_unchecked: 1 } });
      }
      for (const speech of ["conditional", "reported", "other"]) expect(await one(storage, text, { lang: "fr", speech })).toMatchObject({ opened: 0, not_firm: 1 });
      expect(await one(storage, text, { lang: "fr", speech: "firm" }, "other")).toMatchObject({ opened: 0, misattributed: 1 });
      expect(await one(storage, text, { lang: "fr", speech: "firm", direction: "owed_to_me" })).toMatchObject({ opened: 0, misattributed: 1 });
      expect(await one(storage, text, { lang: "fr", speech: "firm" })).toMatchObject({ opened: 1, language_unchecked: 0, counts: {} });
    });
  });

  it("keeps a French promise with an English word or footer, and still not a retold English one beside it", async () => {
    await run(async (storage) => {
      const promise = "Je vous envoie le contrat Friday.";
      const retold = "Alex said I will send you the invoice.";
      const text = `Bonjour, ${promise} ${retold}\n\nThe information in this email is for you and your team, please delete it if it is not yours.`;
      const slug = await storeThread(storage, "mixed", [msg("other", 60, "1."), msg("me", 50, text)]);
      const r = await extractLoops(storage.engine(), SRC, { kinds: ["mail"], llmFn: stub(() => ({
        commitments: [promise, retold].map((q) => item(q, { lang: "fr", speech: "firm" })), decisions_pending: [], settled: [] })).fn });
      expect(r).toMatchObject({ opened: 1, misattributed: 1 });
      expect(await dropped(storage.engine(), slug)).toEqual({ misattributed: 1 });
    });
  });

  it("never reads an unchanged page again, one read before the counts existed included", async () => {
    await run(async (storage, e) => {
      const slug = await storeThread(storage, "same", [msg("me", 50, "Je vous envoie le contrat vendredi.")]);
      const s = stub(() => ({ commitments: [], decisions_pending: [] }));
      // A row of the release before: no `dropped` named, the page's current revision.
      await e.query(`INSERT INTO loop_extract_scans (source_id, page_slug, content_hash, outcome) SELECT source_id, slug, content_hash, 'rejected' FROM pages WHERE slug = $1`, [slug]);
      expect(await extractLoops(e, SRC, { kinds: ["mail"], llmFn: s.fn })).toMatchObject({ candidates: 0 });
      expect(s.calls).toEqual([]);
      expect(await dropped(e, slug)).toEqual({});
      await storeThread(storage, "same", [msg("me", 50, "Je vous envoie le contrat vendredi."), msg("other", 40, "Merci.")]);
      expect(await extractLoops(e, SRC, { kinds: ["mail"], llmFn: s.fn })).toMatchObject({ candidates: 1, read: 1 });
      expect(await extractLoops(e, SRC, { kinds: ["mail"], llmFn: s.fn })).toMatchObject({ candidates: 0 });
      expect(s.calls).toHaveLength(1);
    });
  });
});

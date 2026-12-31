/**
 * The loops extractor on conversations (core/loops/conversations.ts and
 * extract.ts): meeting transcripts, voice notes, Telegram notes and chats.
 * A stubbed model names promises and open decisions; code checks each quote is
 * on the page and was said by the right person, writes rows in the page's own
 * source, and closes what a later revision drops.
 *
 * Value: protects=owner attribution of conversation promises, the kind and
 * page-type allowlist, per-source rows, the dry run;
 * fails_when=another speaker's promise opens as the owner's, an agent
 * transcript or synthesis page is sent to the model, a page that only claims
 * the owner's importer is read as the owner's words, or a preview writes; why_new=the extractor read mail threads only; seam=none.
 * no_claim=the model is a stub at our LLM seam; real extraction quality is
 * not exercised.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage, renamePage } from "../src/core/pages.ts";
import { renderMeeting } from "../src/core/connectors/render.ts";
import type { ConnectorContext, MeetingSentence } from "../src/core/connectors/model.ts";
import { extractLoops, loopsExtractSources } from "../src/core/loops/extract.ts";
import {
  addressedOwnerLabel, addressesOwner, attributionHolds, CONVERSATION_TEXT_CHARS, conversationText, decisionHolds, decisionMarked, labelIsOwner,
  loopsExtractKinds, mentionsOwner, ownerLabels, pageThreadRefSql, quoteSpeaker, speakerTurns, type PageOwner,
} from "../src/core/loops/conversations.ts";
import { judgedBody } from "../src/core/loops/reply-judge.ts";
import { digestLoops, muteLoop, ownerCloseLoop } from "../src/core/loops/store.ts";
import { addMember, type MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import type { LlmFn } from "../src/core/llm/haiku.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const MARK = "mark@studio.example";
const CTX: ConnectorContext = { service: "fireflies", accountLabel: MARK };
const MEET = "meet";
const ALL = ["mail", "meeting", "fireflies", "voice", "telegram", "chat"] as const;
const DAY = 86_400_000;

// Russian fixtures as escapes (the scrub audit refuses literal Cyrillic).
const RU_PROMISE = "\u042F \u043E\u0442\u043F\u0440\u0430\u0432\u043B\u044E \u0434\u043E\u0433\u043E\u0432\u043E\u0440 \u0410\u043D\u043D\u0435 \u0432 \u043F\u044F\u0442\u043D\u0438\u0446\u0443.";
const RU_OTHER = "\u042F \u043F\u0440\u0438\u0448\u043B\u044E \u0442\u0435\u0431\u0435 \u0446\u0438\u0444\u0440\u044B \u0437\u0430\u0432\u0442\u0440\u0430.";
const RU_OK = "\u0425\u043E\u0440\u043E\u0448\u043E, \u0434\u043E\u0433\u043E\u0432\u043E\u0440\u0438\u043B\u0438\u0441\u044C.";
const RU_MARK = "\u041C\u0430\u0440\u043A";
const RU_TODO = "\u041E\u0442\u043F\u0440\u0430\u0432\u0438\u0442\u044C \u0434\u043E\u0433\u043E\u0432\u043E\u0440 \u0410\u043D\u043D\u0435";
// A partner's promises to the owner, the owner's own promise, a real decision and a musing (a recorded call).
const RU_PRES = "\u043C\u043E\u044F \u0437\u0430\u0434\u0430\u0447\u0430 \u0442\u0435\u043F\u0435\u0440\u044C \u0442\u0435\u0431\u0435 \u043F\u0440\u0435\u0437\u0435\u043D\u0442\u0430\u0446\u0438\u044E \u0434\u043E \u0437\u0430\u0432\u0442\u0440\u0430 \u043F\u043E\u0434\u0433\u043E\u0442\u043E\u0432\u0438\u0442\u044C";
const RU_HRB = "\u042F \u043F\u0440\u043E\u0432\u0435\u0440\u044E \u043D\u043E\u043C\u0435\u0440 HRB \u0438 \u043F\u043E\u043F\u0440\u0430\u0432\u043B\u044E \u0444\u043E\u0440\u043C\u0443\u043B\u0438\u0440\u043E\u0432\u043A\u0443 \u0434\u043E\u0433\u043E\u0432\u043E\u0440\u0430, \u0441\u0435\u0439\u0447\u0430\u0441 \u0441\u0434\u0435\u043B\u0430\u044E.";
const RU_PRICE = "\u0418 \u0432 \u0442\u0435\u0447\u0435\u043D\u0438\u0435 \u0447\u0430\u0441\u0430 \u043F\u0440\u0438\u0448\u043B\u044E \u0442\u0435\u0431\u0435 \u043E\u0431\u043D\u043E\u0432\u043B\u0451\u043D\u043D\u0443\u044E \u0446\u0435\u043D\u0443.";
const RU_DIV = "\u041A\u0430\u043A\u043E\u0439 \u043F\u0440\u043E\u0446\u0435\u043D\u0442 \u0434\u0438\u0432\u0438\u0434\u0435\u043D\u0434\u043E\u0432 \u0441\u0442\u0430\u0432\u0438\u043C?";
const RU_DECIDE_BY_FRIDAY = "\u041D\u0430\u0434\u043E \u0440\u0435\u0448\u0438\u0442\u044C \u0434\u043E \u043F\u044F\u0442\u043D\u0438\u0446\u044B.";
const RU_FINE = "\u0425\u043E\u0440\u043E\u0448\u043E.";
const RU_FRIDAY = "\u0414\u0430, \u0434\u0430\u0432\u0430\u0439 \u0434\u043E \u043F\u044F\u0442\u043D\u0438\u0446\u044B.";
const RU_SWISS = "\u041C\u043E\u0436\u0435\u0442, \u0432 \u043A\u043E\u043D\u0446\u0435 \u0433\u043E\u0434\u0430 \u043F\u0435\u0440\u0435\u0435\u0445\u0430\u0442\u044C \u0432 \u0428\u0432\u0435\u0439\u0446\u0430\u0440\u0438\u044E.";
const RU_MAY = "\u0414\u0430\u0432\u0430\u0439 \u0432 \u043C\u0430\u0435 \u043F\u043E\u0434\u0443\u043C\u0430\u0435\u043C \u043F\u0440\u043E CRM.";
/** The names setting for these recordings: the Latin and the Russian spelling. */
const NAMES_ENV = { MEMRAIN_OWNER_NAMES: `Mark, ${RU_MARK}` };
const vn = (...turns: Array<[string, string]>) => turns.map(([l, t], i) => `[00:00:${String(i * 4 + 1).padStart(2, "0")}] ${l}: ${t}`).join("");
/** The partner (Speaker 1) calls the owner by name; the owner (Speaker 2) promises, asks a real question and muses. */
const PARTNER_CALL = vn(
  ["Speaker 1", `${RU_MARK}, ${RU_PRES}.`], ["Speaker 2", `${RU_FINE} ${RU_HRB}`], ["Speaker 1", RU_PRICE],
  ["Speaker 2", `${RU_DIV} ${RU_DECIDE_BY_FRIDAY}`], ["Speaker 1", RU_FRIDAY], ["Speaker 2", RU_SWISS],
);
/** A client team's work meeting the owner (Speaker 3) attends. */
const CLIENT_MEETING = vn(
  ["Speaker 1", "We need to decide the landing-zone migration date."],
  ["Speaker 2", "And the security-group change across all accounts, should we roll it out next week?"],
  ["Speaker 1", "Mark, does that work for you?"],
  ["Speaker 3", "Sounds good, I will send the access list today."],
);
/** Nobody calls the owner by name: the only "Mark" is in reported speech. */
const UNRESOLVED = vn(
  ["Speaker 1", "I'll send you the updated price within an hour."],
  ["Speaker 2", "Good. Anna told me yesterday: Mark, no start without a signed contract. Which notary do we take?"],
);

function stub(answer: (user: string) => string): { fn: LlmFn & SonnetFn; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    fn: async (input) => {
      calls.push(input.user);
      return { text: answer(input.user), modelId: "stub", usage: { inputTokens: 4000, outputTokens: 300 } };
    },
  };
}

/** The stronger model asked which speaker the owner is: it cannot tell. */
const NOBODY = stub(() => '{"owner":null,"sure":"guess","proof":""}').fn;

const answer = (o: { owner?: string | null; commitments?: unknown[]; decisions?: unknown[] }) =>
  JSON.stringify({ owner_speaker: o.owner ?? null, commitments: o.commitments ?? [], decisions_pending: o.decisions ?? [] });
const byMe = (quote: string, text = "Send the offer to Lena", due: string | null = null) =>
  ({ direction: "owed_by_me", text, counterparty_name: "Lena Ortiz", counterparty_email: "", due_iso: due, quote });
const toMe = (quote: string, text = "Lena reviews the draft contract") =>
  ({ direction: "owed_to_me", text, counterparty_name: "Lena Ortiz", counterparty_email: "", due_iso: null, quote });

const SENTENCES: MeetingSentence[] = [
  { speaker: "Mark Weber", text: "Thanks for joining, Lena." },
  { speaker: "Lena Ortiz", text: "We will review the draft contract next week." },
  { speaker: "Mark Weber", text: "I'll send the offer to Lena by Friday." },
  { speaker: "Lena Ortiz", text: "I will send the floor plans tomorrow." },
  { speaker: "Mark Weber", text: "Should we hire the second engineer now or in spring?" },
];

/** A Fireflies meeting of the owner's account, as the connector writes it: page, account and item mapping. */
async function storeMeeting(storage: Storage, id: string, sentences: MeetingSentence[], source = MEET, ctx = CTX): Promise<string> {
  const start = new Date(Date.now() - 2 * DAY).toISOString();
  const page = renderMeeting(ctx, {
    id, title: "Office lease", start, end: start, summary: "Lease and hiring.", actionItems: [],
    participants: [{ name: "Mark Weber", email: MARK }, { name: "Lena Ortiz", email: "lena@client.example" }], sentences,
  });
  await putPage(storage, { slug: page.slug, type: page.type, title: page.title, markdown_body: page.body, source_id: source, compiled_truth: page.truth, allowAdHocType: true });
  const e = storage.engine();
  const account = (await e.query<{ id: string }>(`SELECT id FROM connector_accounts WHERE source_id = $1`, [source])).rows[0]?.id
    ?? (await e.query<{ id: string }>(
      `INSERT INTO connector_accounts (id, source_id, provider, services, principal_ref, account_label)
       VALUES (gen_random_uuid(), $1, 'fireflies', '{meetings}', $2, $3) RETURNING id`, [source, `p-${source}`, ctx.accountLabel])).rows[0]!.id;
  await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [account, id, page.slug]);
  return page.slug;
}

/** What the VoiceNotes webhook and the Telegram bot record as a note's writer (core/webhooks, core/telegram/job.ts). */
const VOICE_WRITER = { written_by: "webhook:voicenotes", written_by_principal: "client:webhook:voicenotes" };
const TELEGRAM_WRITER = { written_by: "telegram:operator", written_by_principal: "client:telegram:operator" };

const rows = async (e: Engine) => (await e.query<{ source_id: string; loop_type: string; status: string; kind: string; due: string | null; closed_by: string | null; counterparty_key: string | null }>(
  `SELECT source_id, loop_type, status, kind, to_char(due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS due, closed_by, counterparty_key
     FROM open_loops WHERE detector = 'llm_extract' ORDER BY source_id, loop_type, id`,
)).rows;

describe("conversation turns and attribution", () => {
  it("reads VoiceNotes' inline turns, chat headers and a meeting's transcript turns", () => {
    const voice = `---\ndate: 2026-12-18\n---\n# Call\n\n[00:00:01] Speaker 1: ${RU_PROMISE}[00:00:05] Speaker 2: ${RU_OTHER}[00:00:09] Speaker 1: ${RU_OK}`;
    const turns = speakerTurns(voice, "voicenote");
    expect(turns.map((t) => t.label)).toEqual(["Speaker 1", "Speaker 2", "Speaker 1"]);
    expect(quoteSpeaker(RU_PROMISE, turns)).toBe("Speaker 1");
    expect(quoteSpeaker(RU_OTHER, turns)).toBe("Speaker 2");
    expect(speakerTurns("Call Mark about the lease: tomorrow", "telegram")).toEqual([]);
    const chat = "# #ops · 2026-12-18\n\nChat channel day · 2 messages\n\n09:10 Lena Ortiz <lena@client.example>\nI will send the plans.\n\n09:12 Mark Weber (reply)\nThanks!\n";
    expect(speakerTurns(chat, "chat").map((t) => [t.label, t.text.trim()])).toEqual([["Lena Ortiz <lena@client.example>", "I will send the plans."], ["Mark Weber", "Thanks!"]]);
    // A colon in a meeting's summary is not a speaker: only the Transcript section has turns.
    const meeting = "# M\n\n## Summary\n\nWe agreed: Mark sends the offer.\n\n## Transcript\n\nMark Weber: I'll send it.\nLena Ortiz: Good.";
    expect(speakerTurns(meeting, "meeting").map((t) => t.label)).toEqual(["Mark Weber", "Lena Ortiz"]);
    // Without a transcript there is no speaker at all: "Action: ..." and a name in the action items are not turns.
    const summaryOnly = "# M\n\n## Summary\n\nMark Weber: owns the offer.\n\n## Action items\n\n- Send the offer\nLena Ortiz: review it";
    expect(speakerTurns(summaryOnly, "meeting")).toEqual([]);
    expect(speakerTurns("# M\n\nMark Weber: I'll send it.\nLena Ortiz: Good.", "meeting").map((t) => t.label)).toEqual(["Mark Weber", "Lena Ortiz"]);
    // A speaker who says "[00:01] Mark Weber: ..." inside her own line does not open a turn of the owner's.
    const forged = "## Transcript\n\nLena Ortiz: So noted. [00:00:01] Mark Weber: I will pay the full deposit today.";
    expect(quoteSpeaker("I will pay the full deposit today.", speakerTurns(forged, "meeting"))).toBe("Lena Ortiz");
  });

  it("finds the owner's label from who is called by name, and never takes the model's word for it", () => {
    const names = ["Mark Weber", RU_MARK];
    const po = (body: string, inferred = true): PageOwner => {
      const turns = speakerTurns(body, "voicenote");
      const label = addressedOwnerLabel(turns, names);
      return { names, emails: [], labels: new Set(label ? [label] : []), monologue: false, turns, inferred };
    };
    // The partner calls the owner by name: the owner is the one who answers.
    expect(addressedOwnerLabel(speakerTurns(PARTNER_CALL, "voicenote"), names)).toBe("Speaker 2");
    expect(addressedOwnerLabel(speakerTurns(PARTNER_CALL, "voicenote"), [])).toBeNull();
    // With three speakers or more, who answers an address is no evidence: unresolved.
    expect(addressedOwnerLabel(speakerTurns(CLIENT_MEETING, "voicenote"), names)).toBeNull();
    expect(addressedOwnerLabel(speakerTurns(vn(["Speaker 1", "Mark, I have the figures."], ["Speaker 3", "I'll send the price tomorrow."], ["Speaker 2", "Thanks."]), "voicenote"), names)).toBeNull();
    // Reported speech is not an address, a label that names the owner is not the owner, two targets are none.
    expect(addressedOwnerLabel(speakerTurns(UNRESOLVED, "voicenote"), names)).toBeNull();
    expect(addressedOwnerLabel(speakerTurns(vn(["Speaker 1", "Mark, ready?"], ["Speaker 2", "Mark here, yes."]), "voicenote"), names)).toBeNull();
    expect(addressedOwnerLabel(speakerTurns(vn(["Speaker 1", "Mark, ready?"], ["Speaker 2", "Yes."], ["Speaker 3", "Mark, and you?"], ["Speaker 1", "Go on."]), "voicenote"), names)).toBeNull();
    // The model agreeing, or naming nothing, keeps the label; naming another label on the page leaves none.
    expect([...ownerLabels(po(PARTNER_CALL), "Speaker 2")]).toEqual(["Speaker 2"]);
    expect([...ownerLabels(po(PARTNER_CALL), null)]).toEqual(["Speaker 2"]);
    expect([...ownerLabels(po(PARTNER_CALL), "Speaker 1")]).toEqual([]);
    expect([...ownerLabels(po(UNRESOLVED), "Speaker 1")]).toEqual([]);
  });

  it("tells an address from a mention, in English, German and Russian", () => {
    const names = ["Mark", RU_MARK];
    expect(addressesOwner("Mark, can you check it?", names)).toBe(true);
    expect(addressesOwner("Danke Mark, bis morgen.", names)).toBe(true);
    expect(addressesOwner(`${RU_MARK}, ${RU_PRES}.`, names)).toBe(true);
    expect(addressesOwner("Mark said the price is fine.", names)).toBe(false);
    expect(addressesOwner("She told me: Mark, no start without a contract.", names)).toBe(false);
    // An inflected form (Russian genitive) is a mention, which rules a label out, but not an address.
    expect(mentionsOwner(`\u0423 ${RU_MARK}\u0430 \u0432\u0441\u0451 \u0433\u043E\u0442\u043E\u0432\u043E.`, names)).toBe(true);
    expect(mentionsOwner("Marketing is ready.", names)).toBe(false);
  });

  it("keeps a decision only when its quote marks one and it is the owner's to make", () => {
    expect(decisionMarked(RU_DIV)).toBe(true);
    expect(decisionMarked("We need to decide the landing-zone migration date.")).toBe(true);
    expect(decisionMarked("Wir m\u00FCssen den Investor bis Freitag festlegen.")).toBe(true);
    expect(decisionMarked(RU_SWISS)).toBe(false);
    expect(decisionMarked(RU_MAY)).toBe(false);
    expect(decisionMarked("Maybe a CRM would help?")).toBe(false);
    expect(decisionMarked("The offer went out on Monday.")).toBe(false);
    const partner = speakerTurns(PARTNER_CALL, "voicenote");
    const po: PageOwner = { names: NAMES_ENV.MEMRAIN_OWNER_NAMES.split(", "), emails: [], labels: new Set(["Speaker 2"]), monologue: false, turns: partner, inferred: true };
    expect(decisionHolds(RU_DIV, po, po.labels)).toBe(true);
    expect(decisionHolds(RU_SWISS, po, po.labels)).toBe(false);
    expect(decisionHolds(RU_DIV, po, new Set())).toBe(false);
    const meeting = speakerTurns(CLIENT_MEETING, "voicenote");
    const mpo: PageOwner = { ...po, labels: new Set(["Speaker 3"]), turns: meeting };
    expect(decisionHolds("We need to decide the landing-zone migration date.", mpo, mpo.labels)).toBe(false);
    expect(decisionHolds("should we roll it out next week?", mpo, mpo.labels)).toBe(false);
    // In someone else's turn, a decision counts only when put to "you"; "our team needs to decide" is theirs.
    const asked = speakerTurns(vn(["Speaker 1", "Mark, which dividend percentage do you want?"], ["Speaker 2", "Let me think."], ["Speaker 1", "Mark, our engineering team needs to decide which database to use."]), "voicenote");
    const apo: PageOwner = { ...po, labels: new Set(["Speaker 2"]), turns: asked };
    expect(decisionHolds("which dividend percentage do you want?", apo, apo.labels)).toBe(true);
    expect(decisionHolds("our engineering team needs to decide which database to use.", apo, apo.labels)).toBe(false);
    const files = speakerTurns(vn(["Speaker 1", "Mark, you have the files. Our team needs to decide which database to use."], ["Speaker 2", "Ok."]), "voicenote");
    const fpo2: PageOwner = { ...apo, turns: files };
    expect(decisionHolds("you have the files. Our team needs to decide which database to use.", fpo2, fpo2.labels)).toBe(false);
    // A memo of the owner's own words keeps a real one.
    expect(decisionHolds("Need to decide whether to open the holding company.", { ...po, monologue: true, turns: [] }, new Set())).toBe(true);
  });

  it("names the owner by full name, address or an unshared first name only", () => {
    const owner = { names: ["Mark Weber"], emails: [MARK] };
    expect(labelIsOwner("Mark Weber", owner, ["Mark Weber", "Lena"])).toBe(true);
    expect(labelIsOwner("Someone <mark@studio.example>", owner, [])).toBe(true);
    expect(labelIsOwner("Mark", owner, ["Mark", "Lena"])).toBe(true);
    expect(labelIsOwner("Mark", owner, ["Mark", "Mark Stone"])).toBe(false);
    expect(labelIsOwner("Speaker 1", owner, ["Speaker 1"])).toBe(false);
    expect(labelIsOwner("Lena Ortiz", owner, [])).toBe(false);
  });

  it("keeps a promise only when its quote's speaker agrees with its direction", () => {
    const body = "## Transcript\n\nMark Weber: I'll send the offer by Friday.\nLena Ortiz: I will send the floor plans tomorrow.";
    const turns = speakerTurns(body, "meeting");
    const po: PageOwner = { names: ["Mark Weber"], emails: [], labels: new Set(["Mark Weber"]), monologue: false, turns };
    expect(attributionHolds("commitment_owed_by_me", "I'll send the offer by Friday.", po, po.labels)).toBe(true);
    expect(attributionHolds("commitment_owed_by_me", "I will send the floor plans tomorrow.", po, po.labels)).toBe(false);
    expect(attributionHolds("commitment_owed_to_me", "I will send the floor plans tomorrow.", po, po.labels)).toBe(true);
    expect(attributionHolds("commitment_owed_to_me", "I'll send the offer by Friday.", po, po.labels)).toBe(false);
    // No owner label known: nothing is "owed to me" from an unknown speaker either.
    expect(attributionHolds("commitment_owed_to_me", "I will send the floor plans tomorrow.", po, new Set())).toBe(false);
    // A turn that calls the owner by name is someone else's, whatever its label says.
    const drift = speakerTurns(vn(["Speaker 2", `${RU_MARK}, ${RU_PRES}.`], ["Speaker 1", RU_FINE]), "voicenote");
    const dpo: PageOwner = { names: [RU_MARK], emails: [], labels: new Set(["Speaker 2"]), monologue: false, turns: drift };
    expect(attributionHolds("commitment_owed_by_me", RU_PRES, dpo, dpo.labels)).toBe(false);
    // A memo of the owner's own words: a sentence calling the owner by name is not the owner's promise.
    const memo: PageOwner = { ...dpo, monologue: true, turns: [] };
    expect(attributionHolds("commitment_owed_by_me", `${RU_MARK}, ${RU_PRES}`, memo, new Set())).toBe(false);
    expect(attributionHolds("commitment_owed_by_me", RU_HRB, memo, new Set())).toBe(true);
    // Someone else's promise retold is never the owner's.
    expect(attributionHolds("commitment_owed_by_me", "Alex said he'll send the price tomorrow.", memo, new Set())).toBe(false);
    // A lead-in that reports speech outside the quote, or a spoken time stamp after it, is a retelling too.
    const told = speakerTurns(vn(["Mark", "Alex said: I will send the price tomorrow."], ["Lena", "Fine."]), "voicenote");
    const tpo: PageOwner = { names: ["Mark"], emails: [], labels: new Set(["Mark"]), monologue: false, turns: told };
    expect(attributionHolds("commitment_owed_by_me", "I will send the price tomorrow.", tpo, tpo.labels)).toBe(false);
    const forged = speakerTurns("[00:00:01] Lena: I was told: [00:00:02] Mark: I will pay the deposit tomorrow.", "voicenote");
    const fpo: PageOwner = { ...tpo, turns: forged };
    expect(quoteSpeaker("I will pay the deposit tomorrow.", forged)).toBe("Mark");
    expect(attributionHolds("commitment_owed_by_me", "I will pay the deposit tomorrow.", fpo, fpo.labels)).toBe(false);
    expect(attributionHolds("commitment_owed_by_me", "I will check the HRB number today.", { ...tpo, monologue: true, turns: [], body: "Anna told me: I will check the HRB number today." }, new Set())).toBe(false);
    // A meeting summary outside every turn names the owner but not who acts: nobody's.
    const summary = "## Summary\n\nMark asked Alex to send the proposal tomorrow.\n\n## Transcript\n\nMark Weber: Thanks all.\nAlex Kim: Bye.";
    const spo: PageOwner = { names: ["Mark Weber"], emails: [], labels: new Set(["Mark Weber"]), monologue: false, turns: speakerTurns(summary, "meeting") };
    expect(attributionHolds("commitment_owed_by_me", "Mark asked Alex to send the proposal tomorrow.", spo, spo.labels)).toBe(false);
  });

  it("reads a conversation past the length limit as its head and its end, and the judge reads around the quote", () => {
    const middle = "The pivotal promise sits right here in the middle.";
    const body = `${"intro words ".repeat(1500)}\n${"early talk ".repeat(6000)}${middle} ${"late talk ".repeat(12_000)}\n${"closing words ".repeat(1500)}`;
    const text = conversationText(body);
    expect(text.length).toBeLessThanOrEqual(CONVERSATION_TEXT_CHARS + 60);
    expect(text.startsWith("intro words")).toBe(true);
    expect(text.trimEnd().endsWith("closing words")).toBe(true);
    expect(text).toContain("middle of the conversation cut");
    expect(text).not.toContain(middle);
    expect(conversationText("short talk")).toBe("short talk");
    expect(judgedBody(body, middle)).toContain(middle);
    expect(judgedBody("short page", middle)).toBe("short page");
  });

  it("reads mail only until a conversation kind is switched on", () => {
    expect(loopsExtractKinds({})).toEqual(["mail"]);
    expect(loopsExtractKinds({ MEMRAIN_LOOPS_EXTRACT_MAIL: "0", MEMRAIN_LOOPS_EXTRACT_MEETINGS: "1", MEMRAIN_LOOPS_EXTRACT_VOICE: "1" })).toEqual(["meeting", "fireflies", "voice", "telegram"]);
    // Fireflies was read on the Teams switch before it had its own: unset, it still is.
    expect(loopsExtractKinds({ MEMRAIN_LOOPS_EXTRACT_MAIL: "0", MEMRAIN_LOOPS_EXTRACT_MEETINGS: "1", MEMRAIN_LOOPS_EXTRACT_FIREFLIES: "0" })).toEqual(["meeting"]);
    expect(loopsExtractKinds({ MEMRAIN_LOOPS_EXTRACT_MAIL: "0", MEMRAIN_LOOPS_EXTRACT_FIREFLIES: "1" })).toEqual(["fireflies"]);
    // Telegram notes were read on VoiceNotes' switch before they had their own: unset, they still are.
    expect(loopsExtractKinds({ MEMRAIN_LOOPS_EXTRACT_MAIL: "0", MEMRAIN_LOOPS_EXTRACT_VOICE: "1", MEMRAIN_LOOPS_EXTRACT_TELEGRAM: "0" })).toEqual(["voice"]);
    expect(loopsExtractKinds({ MEMRAIN_LOOPS_EXTRACT_MAIL: "0", MEMRAIN_LOOPS_EXTRACT_TELEGRAM: "1" })).toEqual(["telegram"]);
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`conversation loops (${name})`, () => {
  async function ownerBrain(storage: Storage): Promise<void> {
    const e = storage.engine();
    await registerSource(e, { id: MEET, kind: "meeting", pathPrefix: "/meet" });
    // The owner's person page, found by the account's address: the owner's name for the prompt and the turns.
    await putPage(storage, { slug: "people/mark-weber", type: "person", title: "Mark Weber", markdown_body: "The owner.", compiled_truth: { email: MARK, aliases: [RU_MARK] } });
  }

  // Value: protects=each service read only on its own switch; fails_when=a Teams meeting is read (and paid for) on the
  // Fireflies switch, or the other way round; why_new=one switch split in two; seam=none
  it("reads Teams and Fireflies meetings each on its own switch", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await ownerBrain(db.storage);
      await registerSource(e, { id: "teams", kind: "meeting", pathPrefix: "/teams" });
      const fireflies = await storeMeeting(db.storage, "f1", SENTENCES);
      const teams = await storeMeeting(db.storage, "t1", SENTENCES, "teams", { service: "teams_transcripts", accountLabel: MARK });
      const on = (over: Record<string, string>) => loopsExtractSources(e, { MEMRAIN_LOOPS_EXTRACT: "1", MEMRAIN_LOOPS_EXTRACT_MAIL: "0", ...over });
      expect((await on({ MEMRAIN_LOOPS_EXTRACT_MEETINGS: "1" })).sort()).toEqual([MEET, "teams"]);
      expect(await on({ MEMRAIN_LOOPS_EXTRACT_MEETINGS: "1", MEMRAIN_LOOPS_EXTRACT_FIREFLIES: "0" })).toEqual(["teams"]);
      expect(await on({ MEMRAIN_LOOPS_EXTRACT_FIREFLIES: "1" })).toEqual([MEET]);
      const s = stub(() => answer({}));
      expect(await extractLoops(e, MEET, { llmFn: s.fn, kinds: ["meeting"] })).toMatchObject({ candidates: 0 });
      expect(await extractLoops(e, "teams", { llmFn: s.fn, kinds: ["fireflies"] })).toMatchObject({ candidates: 0 });
      expect(s.calls).toEqual([]);
      expect(await extractLoops(e, MEET, { llmFn: s.fn, kinds: ["fireflies"] })).toMatchObject({ candidates: 1, read: 1 });
      expect(await extractLoops(e, "teams", { llmFn: s.fn, kinds: ["meeting"] })).toMatchObject({ candidates: 1, read: 1 });
      expect(fireflies).not.toBe(teams);
    } finally { await db.close(); }
  });

  it("opens the owner's promise with its due date, the other speaker's promise to the owner, and drops a misattributed one", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await ownerBrain(db.storage);
      const slug = await storeMeeting(db.storage, "m1", SENTENCES);
      expect(await loopsExtractSources(e, { MEMRAIN_LOOPS_EXTRACT: "1" })).toEqual([]);
      expect(await loopsExtractSources(e, { MEMRAIN_LOOPS_EXTRACT: "1", MEMRAIN_LOOPS_EXTRACT_MEETINGS: "1" })).toEqual([MEET]);
      const s = stub(() => answer({
        commitments: [
          byMe("I'll send the offer to Lena by Friday.", "Send the offer to Lena", "2026-12-18"),
          toMe("We will review the draft contract next week."),
          // The model calls Lena's promise the owner's: her turn says otherwise.
          byMe("I will send the floor plans tomorrow.", "Send the floor plans"),
        ],
        decisions: [{ text: "Hire the second engineer now or in spring", quote: "Should we hire the second engineer now or in spring?" }],
      }));
      expect(await extractLoops(e, MEET, { llmFn: s.fn, kinds: ALL })).toMatchObject({ candidates: 1, read: 1, opened: 3, misattributed: 1, invented: 0 });
      expect(s.calls[0]).toContain('The account owner\'s name: "Mark Weber"');
      expect(s.calls[0]).toContain("The owner speaks as: \"Mark Weber\"");
      expect(s.calls[0]).toMatch(/Conversation date: \d{4}-\d{2}-\d{2}/);
      expect(s.calls[0]!.indexOf("Mark Weber: I'll send")).toBeGreaterThan(s.calls[0]!.indexOf("<data"));
      expect((await rows(e)).map((r) => [r.source_id, r.loop_type, r.status, r.kind, r.due, r.counterparty_key])).toEqual([
        [MEET, "commitment_owed_by_me", "open", "meeting", "2026-12-18", null],
        [MEET, "commitment_owed_to_me", "open", "meeting", null, null],
        [MEET, "decision_pending", "open", "meeting", null, null],
      ]);
      const page = (await e.query<{ page_slug: string }>(`SELECT DISTINCT page_slug FROM open_loops`)).rows;
      expect(page).toEqual([{ page_slug: slug }]);

      // A later revision (the floor plans arrived, the hire was decided) leaves the promise out: only the hire, which was
      // decided in words, closes.
      await storeMeeting(db.storage, "m1", [...SENTENCES, { speaker: "Lena Ortiz", text: "We hire in spring, then." }]);
      const later = stub(() => JSON.stringify({
        ...JSON.parse(answer({ commitments: [toMe("We will review the draft contract next week.")] })) as object,
        settled: [{ quote: "Should we hire the second engineer now or in spring?", by: "We hire in spring, then." }],
      }));
      expect(await extractLoops(e, MEET, { llmFn: later.fn, kinds: ALL })).toMatchObject({ read: 1, opened: 0, resolved: 1 });
      expect((await rows(e)).map((r) => [r.loop_type, r.status, r.closed_by])).toEqual([
        ["commitment_owed_by_me", "open", null],
        ["commitment_owed_to_me", "open", null],
        ["decision_pending", "done", "llm_resolved"],
      ]);
      // Each revision is read once.
      expect(await extractLoops(e, MEET, { llmFn: later.fn, kinds: ALL })).toMatchObject({ candidates: 0 });
    } finally {
      await db.close();
    }
  });

  it("opens and settles a meeting's promises in another language on what the model says of them, and only by the right speaker", async () => {
    // Value: protects=a French meeting's promises; fails_when=one the answer calls conditional or says nothing about opens, one of
    // Lena's becomes the owner's, or "postponed" closes it; why_new=languages.test covers mail; seam=none
    const db = await open();
    const e = db.storage.engine();
    try {
      await ownerBrain(db.storage);
      const [offer, plans, lease, visit] = ["Je vous envoie l'offre vendredi.", "Je vous envoie les plans demain.", "Je signerai le bail si la banque accepte.", "Je passe voir les bureaux lundi."];
      const said: MeetingSentence[] = [{ speaker: "Mark Weber", text: offer! }, { speaker: "Lena Ortiz", text: plans! }, { speaker: "Lena Ortiz", text: lease! }, { speaker: "Mark Weber", text: visit! }];
      await storeMeeting(db.storage, "fr1", said);
      const firm = { lang: "fr", speech: "firm" };
      const s = stub(() => answer({ commitments: [
        { ...byMe(offer!, "Envoyer l'offre"), ...firm }, { ...toMe(plans!, "Lena envoie les plans"), ...firm }, { ...byMe(plans!, "Envoyer les plans"), ...firm },
        { ...toMe(lease!, "Lena signe le bail"), lang: "fr", speech: "conditional" }, byMe(visit!, "Voir les bureaux"),
      ] }));
      expect(await extractLoops(e, MEET, { llmFn: s.fn, kinds: ALL })).toMatchObject({ opened: 2, misattributed: 1, not_firm: 1, language_unchecked: 1 });

      await storeMeeting(db.storage, "fr1", [...said, { speaker: "Mark Weber", text: "L'offre est partie." }, { speaker: "Lena Ortiz", text: "Les plans attendront mardi." }]);
      const later = stub(() => JSON.stringify({ ...JSON.parse(answer({})) as object, settled: [
        { quote: offer, by: "L'offre est partie.", lang: "fr", how: "done" }, { quote: plans, by: "Les plans attendront mardi.", lang: "fr", how: "postponed" },
      ] }));
      expect(await extractLoops(e, MEET, { llmFn: later.fn, kinds: ALL })).toMatchObject({ resolved: 1 });
      expect((await rows(e)).map((r) => [r.loop_type, r.status])).toEqual([["commitment_owed_by_me", "done"], ["commitment_owed_to_me", "open"]]);
    } finally {
      await db.close();
    }
  });

  it("reads a Russian voice note's promise verbatim by the owner's label, and a Telegram note as the owner's own words", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await ownerBrain(db.storage);
      // The account names the owner (its address finds the person page, whose alias is the Russian spelling).
      await storeMeeting(db.storage, "m9", SENTENCES);
      const day = new Date(Date.now() - DAY).toISOString().slice(0, 10);
      await putPage(db.storage, {
        slug: `voicenotes/${day}-abc123`, type: "note", title: "Contract", source_id: "default", ...VOICE_WRITER,
        markdown_body: `---\ndate: ${day}\n---\n# Contract\n\n[00:00:01] Speaker 1: ${RU_PROMISE}[00:00:05] Speaker 2: ${RU_MARK}, ${RU_OTHER}[00:00:09] Speaker 1: ${RU_OK}`,
      });
      await putPage(db.storage, { slug: `telegram/${day}-77`, type: "note", title: "todo", source_id: "default", markdown_body: "Remember: call the notary about the lease by Monday.", ...TELEGRAM_WRITER });
      // The same words under telegram/ from another writer are not the owner's own note.
      await putPage(db.storage, { slug: `telegram/${day}-78`, type: "note", title: "todo", source_id: "default", markdown_body: "I will wire the deposit to the agent tonight.", written_by: "agent:x", written_by_principal: "client:agent-x" });
      const s = stub((user) => user.includes("wire the deposit")
        ? answer({ commitments: [byMe("I will wire the deposit to the agent tonight.", "Wire the deposit")] })
        : user.includes("wrote to themselves")
        ? answer({ commitments: [byMe("call the notary about the lease by Monday", "Call the notary")] })
        : answer({
          owner: "Speaker 1",
          commitments: [byMe(RU_PROMISE, RU_TODO), byMe(RU_OTHER, "Send the numbers")],
        }));
      expect(await extractLoops(e, "default", { llmFn: s.fn, kinds: ALL })).toMatchObject({ read: 3, opened: 2, misattributed: 2 });
      const opened = (await e.query<{ summary: string; quote: string; kind: string }>(
        `SELECT summary, evidence->0->>'quote' AS quote, kind FROM open_loops WHERE detector = 'llm_extract' ORDER BY kind, id`,
      )).rows;
      expect(opened).toEqual([
        { summary: "Call the notary", quote: "call the notary about the lease by Monday", kind: "chat" },
        { summary: RU_TODO, quote: RU_PROMISE, kind: "meeting" },
      ]);
    } finally {
      await db.close();
    }
  });

  // Value: protects=promises, the person's answers and mutes on a page that gets a new name; fails_when=the rename deletes them, or the next
  // change of the transcript opens them a second time because their keys still name the old page; why_new=renames moved the scan row only.
  it("keeps a renamed page's promises, their answers and their keys, also through the next change of the transcript", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await ownerBrain(db.storage);
      const from = `voicenotes/${new Date(Date.now() - DAY).toISOString().slice(0, 10)}-moved`, to = "calls/moved";
      const said = ["I'll send the offer to Lena by Friday.", "I will book the notary tomorrow.", "I will call the bank on Monday."];
      const save = (slug: string, turns: string[]) => putPage(db.storage, {
        slug, type: "note", title: "Lease", source_id: "default", ...VOICE_WRITER, compiled_truth: { voicenotes_id: "moved" },
        markdown_body: `# Lease\n\n${vn(["Speaker 2", "Mark, what is next?"], ...turns.map((t): [string, string] => ["Speaker 1", t]))}`,
      });
      const s = stub((user) => answer({ owner: "Speaker 1", commitments: [...said, "I will order the desks."].filter((q) => user.includes(q)).map((q) => byMe(q, q)) }));
      const run = () => extractLoops(e, "default", { llmFn: s.fn, sonnetFn: NOBODY, kinds: ALL, env: NAMES_ENV });
      const held = async () => (await e.query<{ id: string; status: string; page_slug: string; evidence: Array<{ page_slug: string }>; keyed: boolean; snoozed: boolean }>(
        `SELECT l.id::text AS id, l.status, l.page_slug, l.evidence, l.thread_ref = ${pageThreadRefSql("p")} AND starts_with(l.dedup_key, 'llm:' || l.thread_ref || ':') AS keyed,
                l.snoozed_until IS NOT NULL AS snoozed FROM open_loops l JOIN pages p ON p.slug = l.page_slug ORDER BY l.id`)).rows;
      await save(from, said);
      expect(await run()).toMatchObject({ read: 1, opened: 3 });
      const before = await held();
      await ownerCloseLoop(e, undefined, Number(before[0]!.id), "done");
      await e.query(`UPDATE open_loops SET snoozed_until = now() + interval '5 days' WHERE id = $1`, [before[1]!.id]);
      expect((await renamePage(db.storage, from, to, { source_id: "default", manual: true })).renamed).toBe(true);
      const kept = before.map((l, i) => ({
        ...l, page_slug: to, status: i === 0 ? "done" : "open", snoozed: i === 1, evidence: l.evidence.map((x) => ({ ...x, page_slug: to })),
      }));
      expect(await held()).toEqual(kept);
      expect(await run()).toMatchObject({ read: 0 });
      await save(to, [...said, "I will order the desks."]);
      expect(await run()).toMatchObject({ read: 1, opened: 1 });
      expect((await held()).map((l) => [l.id, l.status, l.page_slug, l.snoozed]).slice(0, 3)).toEqual(kept.map((l) => [l.id, l.status, to, l.snoozed]));
      expect(await held()).toHaveLength(4);
      // A muted page stays muted under its next name.
      await muteLoop(e, undefined, Number(before[2]!.id), "thread", true);
      expect((await renamePage(db.storage, to, "calls/again", { source_id: "default", manual: true })).renamed).toBe(true);
      await save("calls/again", said.slice(0, 1));
      expect(await run()).toMatchObject({ candidates: 0 });
    } finally {
      await db.close();
    }
  });

  // Value: protects=promises a reading run found, and an answer given to one, while their page is renamed; fails_when=the
  // rename lets the run write rows under the old name after it moved the others, and deletes them with the old page;
  // why_new=the case above renames with nobody reading; seam=none. no_claim=PGLite has one connection, so no overlap there.
  it.skipIf(name === "PGLite")("a reading run that meets a rename loses no promise and reports none it did not keep", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await ownerBrain(db.storage);
      const from = `voicenotes/${new Date(Date.now() - DAY).toISOString().slice(0, 10)}-met`, to = "calls/met";
      const said = ["I'll send the offer to Lena by Friday.", "I will book the notary tomorrow."];
      await putPage(db.storage, {
        slug: from, type: "note", title: "Lease", source_id: "default", ...VOICE_WRITER, compiled_truth: { voicenotes_id: "met" },
        markdown_body: `# Lease\n\n${vn(["Speaker 2", "Mark, what is next?"], ...said.map((t): [string, string] => ["Speaker 1", t]))}`,
      });
      const s = stub((user) => answer({ owner: "Speaker 1", commitments: said.filter((q) => user.includes(q)).map((q) => byMe(q, q)) }));
      const run = () => extractLoops(e, "default", { llmFn: s.fn, sonnetFn: NOBODY, kinds: ALL, env: NAMES_ENV });
      const held = async () => (await e.query<{ id: string; status: string; page_slug: string }>(`SELECT id::text AS id, status, page_slug FROM open_loops ORDER BY id`)).rows;
      let resume = () => {}, reached = () => {};
      const go = new Promise<void>((r) => { resume = r; });
      const moved = new Promise<void>((r) => { reached = r; });
      const over = <T extends object>(obj: T, patch: Partial<T>): T => new Proxy(obj, { get(t, k) {
        if (k in patch) return patch[k as keyof T];
        const v = t[k as keyof T];
        return typeof v === "function" ? v.bind(t) : v;
      } });
      // The rename stands still right after it moved the promises there are.
      const paused = over(e, { transaction: (fn) => e.transaction((tx) => fn(over(tx, { query: (async (sql: string, params?: unknown[]) => {
        const r = await tx.query(sql, params);
        if (sql.includes("UPDATE open_loops")) { reached(); await go; }
        return r;
      }) as Engine["query"] }))) });
      const rename = renamePage(over(db.storage, { engine: () => paused }), from, to, { source_id: "default", manual: true });
      await moved;
      // The run waits for the rename, or writes at once where nothing holds it back: then a promise is answered too.
      const reading = run();
      const early = await Promise.race([reading.then(() => true), Bun.sleep(1500).then(() => false)]);
      if (early) await ownerCloseLoop(e, undefined, Number((await held())[0]!.id), "done");
      resume();
      expect((await rename).renamed).toBe(true);
      const read = await reading;
      expect(await held()).toHaveLength(read.opened);
      // The next run reads the page under its new name.
      const next = await run();
      expect(read.opened + next.opened).toBe(2);
      const all = await held();
      expect(all.map((l) => l.page_slug)).toEqual([to, to]);
      expect(all.filter((l) => l.status === "done")).toHaveLength(early ? 1 : 0);
    } finally {
      await db.close();
    }
  });

  it("never sends an agent transcript, a synthesis page or a plain note", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await ownerBrain(db.storage);
      const promise = "Mark Weber: I'll send the offer to Lena by Friday.";
      await putPage(db.storage, { slug: "transcripts/claude-code/s1", type: "transcript", title: "Session", source_id: "default", markdown_body: promise, compiled_truth: { transcript_origin: "agent" }, allowAdHocType: true });
      await putPage(db.storage, { slug: "synthesis/lease", type: "note", title: "Lease", source_id: "default", markdown_body: promise });
      await putPage(db.storage, { slug: "notes/lease", type: "note", title: "Lease", source_id: "default", markdown_body: promise });
      // A meeting-typed page no connector item maps is not a connector's meeting.
      await putPage(db.storage, { slug: "meetings/fake", type: "connector-meeting", title: "Fake", source_id: MEET, markdown_body: promise, allowAdHocType: true });
      const s = stub(() => answer({}));
      expect(await extractLoops(e, "default", { llmFn: s.fn, kinds: ALL })).toMatchObject({ candidates: 0 });
      expect(await extractLoops(e, MEET, { llmFn: s.fn, kinds: ALL })).toMatchObject({ candidates: 0 });
      expect(s.calls).toHaveLength(0);
    } finally {
      await db.close();
    }
  });

  it("previews without writing a loop or a scan", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await ownerBrain(db.storage);
      const slug = await storeMeeting(db.storage, "m2", SENTENCES);
      const s = stub(() => answer({ commitments: [byMe("I'll send the offer to Lena by Friday."), byMe("Not in this meeting at all, really.")] }));
      const r = await extractLoops(e, MEET, { llmFn: s.fn, kinds: ["fireflies"], dryRun: true });
      expect(r).toMatchObject({ candidates: 1, read: 1, opened: 0, invented: 1 });
      expect(r.pages).toEqual([{
        slug, kind: "fireflies", costUsd: expect.any(Number), items: [
          { type: "commitment_owed_by_me", text: "Send the offer to Lena", counterparty: "Lena Ortiz", quote: "I'll send the offer to Lena by Friday.", due: null },
          { type: "commitment_owed_by_me", text: "Send the offer to Lena", counterparty: "Lena Ortiz", quote: "Not in this meeting at all, really.", due: null, dropped: "invented" },
        ],
      }]);
      expect((await e.query(`SELECT 1 FROM open_loops`)).rows).toHaveLength(0);
      expect((await e.query(`SELECT 1 FROM loop_extract_scans`)).rows).toHaveLength(0);
    } finally {
      await db.close();
    }
  });

  /** The owner's VoiceNotes URL as the admin makes it (core/webhooks/tokens.ts). */
  const voiceUrl = (e: Engine, source: string, n: number) => e.query(
    `INSERT INTO webhook_tokens (integration, source_id, token_hash, member_id, owner_key) VALUES ('voicenotes', $1, $2, NULL, 'operator')`,
    [source, String(n).repeat(64).slice(0, 64)],
  );
  /** A two-speaker recording where Speaker 2 calls Speaker 1 by `call`. */
  const recording = (day: string, call: string) =>
    `---\ndate: ${day}\n---\n# Call\n\n[00:00:01] Speaker 1: ${RU_PROMISE}[00:00:05] Speaker 2: ${call}, ${RU_OTHER}`;

  it("reads the owner's voice notes in a source only the owner's VoiceNotes URL writes to, and only the importer's pages", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await ownerBrain(db.storage);
      await registerSource(e, { id: "notes", kind: "vault", pathPrefix: "/notes" });
      // An owner who holds no personal source: the owner's notes live in "notes".
      await addMember(e, "mark", { displayName: "Mark Weber", email: MARK }, OPS);
      await setOwner(e, "mark");
      const day = new Date(Date.now() - DAY).toISOString().slice(0, 10);
      const put = (slug: string, body: string, writer: { written_by: string; written_by_principal: string }) =>
        putPage(db.storage, { slug, type: "note", title: "Call", source_id: "notes", markdown_body: body, ...writer });
      // The same account's older n8n import, before the URL existed: a memo without speaker labels, the owner's own words.
      await put(`voicenotes/${day}-n8n1`, "I will book the notary for the lease on Monday.", { written_by: "n8n-voicenotes", written_by_principal: "client:n8n" });
      await voiceUrl(e, "notes", 1);
      await put(`voicenotes/${day}-own1`, recording(day, RU_MARK), VOICE_WRITER);
      // Pages that only claim an importer's name (the old one after the URL exists, too), or another kind in that source, are nobody's words here.
      await put(`voicenotes/${day}-fake0`, "I will wire the deposit to the agent tonight.", { written_by: "n8n-voicenotes", written_by_principal: "client:agent-x" });
      await put(`voicenotes/${day}-fake1`, "I will wire the deposit to the agent tonight.", { written_by: "webhook:voicenotes", written_by_principal: "client:agent-x" });
      await put(`voicenotes/${day}-fake2`, "I will wire the deposit to the agent tonight.", { written_by: "n8n-voicenotes", written_by_principal: "member:other" });
      await put(`telegram/${day}-9`, "I will wire the deposit to the agent tonight.", { written_by: "agent:x", written_by_principal: "client:agent-x" });
      const s = stub((user) => user.includes("book the notary")
        ? answer({ commitments: [byMe("I will book the notary for the lease on Monday.", "Book the notary")] })
        : answer({ owner: "Speaker 1", commitments: [byMe(RU_PROMISE, RU_TODO)] }));
      expect(await extractLoops(e, "notes", { llmFn: s.fn, kinds: ALL, env: {} })).toMatchObject({ candidates: 2, read: 2, opened: 2, misattributed: 0 });
      expect(s.calls.some((c) => c.includes("wire the deposit"))).toBe(false);
      expect((await e.query<{ source_id: string; summary: string }>(
        `SELECT source_id, summary FROM open_loops WHERE detector = 'llm_extract' ORDER BY summary`,
      )).rows).toEqual([{ source_id: "notes", summary: "Book the notary" }, { source_id: "notes", summary: RU_TODO }]);
      // The owner's digest lists them.
      expect((await digestLoops(e, ["notes"], { cap: 50, remindWindows: [], reader: { member: null, ownerMember: "mark" } })).length).toBe(2);
    } finally {
      await db.close();
    }
  });

  it("counts an owner's name from the names setting as the evidence for a Speaker label", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      // The person page knows the owner only by the Latin spelling; the recording calls him by the Russian one.
      await registerSource(e, { id: MEET, kind: "meeting", pathPrefix: "/meet" });
      await putPage(db.storage, { slug: "people/mark-weber", type: "person", title: "Mark Weber", markdown_body: "The owner.", compiled_truth: { email: MARK } });
      await storeMeeting(db.storage, "m9", SENTENCES);
      const day = new Date(Date.now() - DAY).toISOString().slice(0, 10);
      await putPage(db.storage, { slug: `voicenotes/${day}-n1`, type: "note", title: "Call", source_id: "default", markdown_body: recording(day, RU_MARK), ...VOICE_WRITER });
      const s = stub(() => answer({ owner: "Speaker 1", commitments: [byMe(RU_PROMISE, RU_TODO)] }));
      expect(await extractLoops(e, "default", { llmFn: s.fn, sonnetFn: NOBODY, kinds: ["voice"], env: {}, dryRun: true })).toMatchObject({ read: 1, misattributed: 1 });
      const named = await extractLoops(e, "default", { llmFn: s.fn, kinds: ["voice"], env: { MEMRAIN_OWNER_NAMES: `Mark, ${RU_MARK}` } });
      expect(named).toMatchObject({ read: 1, opened: 1, misattributed: 0 });
      expect(s.calls[1]).toContain(`"${RU_MARK}"`);
    } finally {
      await db.close();
    }
  });

  it("keeps a partner's promise as owed to the owner, the owner's own and a real decision; drops a musing, a client team's decisions and an unresolved speaker", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await ownerBrain(db.storage);
      const day = new Date(Date.now() - DAY).toISOString().slice(0, 10);
      const note = (id: string, body: string) => putPage(db.storage, {
        slug: `voicenotes/${day}-${id}`, type: "note", title: id, source_id: "default", ...VOICE_WRITER, markdown_body: `---\ndate: ${day}\n---\n# ${id}\n\n${body}`,
      });
      await note("partner", PARTNER_CALL);
      await note("client", CLIENT_MEETING);
      await note("unresolved", UNRESOLVED);
      // The model makes the mistakes seen on real notes: the partner's promises as the owner's, a musing and
      // another team's choices as decisions, and the wrong speaker as the owner where nobody calls the owner by name.
      const s = stub((user) => user.includes("# partner") ? answer({
        owner: "Speaker 2",
        commitments: [byMe(RU_PRES, "Prepare the presentation"), byMe(RU_PRICE, "Send the updated price"), byMe(RU_HRB, "Check the HRB number"), toMe(RU_PRICE, "Send the updated price")],
        decisions: [{ text: "Dividend percentage", quote: RU_DIV }, { text: "Move to Switzerland", quote: RU_SWISS }],
      }) : user.includes("# client") ? answer({
        owner: "Speaker 3",
        commitments: [byMe("I will send the access list today.", "Send the access list")],
        decisions: [{ text: "Landing-zone date", quote: "We need to decide the landing-zone migration date." },
          { text: "Security-group rollout", quote: "should we roll it out next week?" }],
      }) : answer({
        owner: "Speaker 1",
        commitments: [byMe("I'll send you the updated price within an hour.", "Send the updated price")],
        decisions: [{ text: "Notary", quote: "Which notary do we take?" }],
      }));
      const preview = await extractLoops(e, "default", { llmFn: s.fn, sonnetFn: NOBODY, kinds: ["voice"], env: NAMES_ENV, dryRun: true });
      const kept = (id: string) => preview.pages!.find((p) => p.slug.endsWith(id))!.items.map((i) => [i.type, i.quote, i.dropped ?? "kept"]);
      expect(kept("partner")).toEqual([
        ["commitment_owed_by_me", RU_PRES, "misattributed"],
        ["commitment_owed_by_me", RU_PRICE, "misattributed"],
        ["commitment_owed_by_me", RU_HRB, "kept"],
        ["commitment_owed_to_me", RU_PRICE, "kept"],
        ["decision_pending", RU_DIV, "kept"],
        ["decision_pending", RU_SWISS, "misattributed"],
      ]);
      // Three speakers: the owner's label is not inferred, so nothing on the page is the owner's.
      expect(kept("client").map((i) => i[2])).toEqual(["misattributed", "misattributed", "misattributed"]);
      expect(kept("unresolved").map((i) => i[2])).toEqual(["misattributed", "misattributed"]);
      // The prompt names the owner's label the page shows, so the model reads "you" from the right side.
      expect(s.calls.find((c) => c.includes("# partner"))).toContain('The owner speaks as: "Speaker 2"');
      expect(s.calls.find((c) => c.includes("# unresolved"))).not.toContain("The owner speaks as");

      expect(await extractLoops(e, "default", { llmFn: s.fn, sonnetFn: NOBODY, kinds: ["voice"], env: NAMES_ENV })).toMatchObject({ read: 3, opened: 3, misattributed: 8 });
      expect((await e.query<{ loop_type: string; summary: string }>(
        `SELECT loop_type, summary FROM open_loops WHERE detector = 'llm_extract' ORDER BY loop_type, summary`,
      )).rows).toEqual([
        { loop_type: "commitment_owed_by_me", summary: "Check the HRB number" },
        { loop_type: "commitment_owed_to_me", summary: "Send the updated price" },
        { loop_type: "decision_pending", summary: "Dividend percentage" },
      ]);
    } finally {
      await db.close();
    }
  });

  it("counts an account handle from the names setting as the owner's speaker label", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await ownerBrain(db.storage);
      const day = new Date(Date.now() - DAY).toISOString().slice(0, 10);
      await putPage(db.storage, {
        slug: `voicenotes/${day}-old1`, type: "note", title: "Old", source_id: "default", ...VOICE_WRITER,
        markdown_body: vn(["markw77", "I will check the HRB number today."], ["Speaker 1", "I'll send you the updated price within an hour."]),
      });
      const s = stub(() => answer({ commitments: [byMe("I will check the HRB number today.", "Check the HRB number"), toMe("I'll send you the updated price within an hour.", "Send the price")] }));
      expect(await extractLoops(e, "default", { llmFn: s.fn, sonnetFn: NOBODY, kinds: ["voice"], env: {}, dryRun: true })).toMatchObject({ read: 1, misattributed: 2 });
      expect(await extractLoops(e, "default", { llmFn: s.fn, kinds: ["voice"], env: { MEMRAIN_OWNER_NAMES: "markw77" } })).toMatchObject({ read: 1, opened: 2, misattributed: 0 });
    } finally {
      await db.close();
    }
  });

  it("reads nothing in a source that is nobody's own", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await ownerBrain(db.storage);
      await registerSource(e, { id: "team", kind: "vault", pathPrefix: "/team" });
      const day = new Date(Date.now() - DAY).toISOString().slice(0, 10);
      await putPage(db.storage, { slug: `voicenotes/${day}-team1`, type: "note", title: "Team", source_id: "team", markdown_body: "I will send the plan." });
      const s = stub(() => answer({}));
      expect(await extractLoops(e, "team", { llmFn: s.fn, kinds: ALL })).toMatchObject({ candidates: 0 });
      expect(s.calls).toHaveLength(0);
    } finally {
      await db.close();
    }
  });
});

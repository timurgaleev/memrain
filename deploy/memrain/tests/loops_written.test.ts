/**
 * Promises and to-dos read out of notes, chats with an AI assistant and documents (core/loops/written.ts).
 *
 * Value: protects=somebody else's to-do put on a person's list, a colleague's note or a stranger's document sent to a
 * model, and a list flooded by every line ever noted; fails_when=a page the person did not write, or a chat nobody
 * marked as theirs, reaches the model; an item without a date ahead opens; one whose line is ticked off or gone stays;
 * a document's line for another party counts; or a document that does not name the person costs a call; why_new=these
 * pages were never read before; seam=none.
 * no_claim=the model is a stub at our LLM seam; how well it answers is not exercised.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { extractLoops, loopsExtractSources } from "../src/core/loops/extract.ts";
import { loopsExtractKinds, type PageOwner } from "../src/core/loops/conversations.ts";
import { goneLines, namePattern, onPage, ownerRole, tickedOff, WRITTEN_REASON, writtenHolds } from "../src/core/loops/written.ts";
import type { LlmFn } from "../src/core/llm/haiku.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const DAY = 86_400_000;
const day = (days: number) => new Date(Date.now() + days * DAY).toISOString().slice(0, 10);
const ENV = { MEMRAIN_OWNER_NAMES: "Mark Weber", MEMRAIN_LOOPS_EXTRACT_DAYS: "400", MEMRAIN_LOOPS_EXTRACT: "1", MEMRAIN_LOOPS_EXTRACT_NOTES: "1", MEMRAIN_LOOPS_EXTRACT_FILES: "1" };
type Item = { quote: string; due?: string | null };
const answer = (items: Item[], decisions: Item[] = []) => JSON.stringify({
  owner_speaker: null, decisions_pending: decisions.map((d) => ({ text: `Decide: ${d.quote}`, due_iso: d.due ?? null, quote: d.quote })),
  commitments: items.map((i) => ({ direction: "owed_by_me", text: `Do: ${i.quote}`.slice(0, 200), counterparty_name: "", due_iso: i.due ?? null, quote: i.quote })),
});

const po = (over: Partial<PageOwner>): PageOwner => ({ names: ["Mark Weber"], emails: ["mark@home.example"], labels: new Set(), monologue: false, turns: [], ...over });

describe("whose a written to-do is", () => {
  it("is off until switched on", () => {
    expect(loopsExtractKinds({})).toEqual(["mail"]);
    expect(loopsExtractKinds({ MEMRAIN_LOOPS_EXTRACT_MAIL: "0", MEMRAIN_LOOPS_EXTRACT_NOTES: "1", MEMRAIN_LOOPS_EXTRACT_FILES: "1" })).toEqual(["note", "file"]);
  });

  it("reads a ticked off, struck out or missing line as over, and only that", () => {
    const body = "- [ ] Call the bank\n- [x] Pay the rent for May\n- ~~Order the desk~~\n1. \u2705 Book the flight\n**Renew** the `passport`\n";
    for (const done of ["Pay the rent for May", "Order the desk", "Book the flight"]) expect(tickedOff(done, body)).toBe(true);
    for (const due of ["Call the bank", "Renew the passport"]) expect(tickedOff(due, body)).toBe(false);
    // Ticked off in one list and open in another: still to do.
    expect(tickedOff("Call the bank", `${body}- [x] Call the bank\n`)).toBe(false);
    expect(onPage("Renew the passport", body)).toBe(true);
    expect(onPage("Renew the licence", body)).toBe(false);
    const line = (quote: string | null) => ({ quote });
    expect(goneLines([line("Call the bank"), line("Pay the rent for May"), line("Sell the car"), line(null)], body)).toEqual([line("Pay the rent for May"), line("Sell the car")]);
  });

  it("takes a document's line only when it is put to the person", () => {
    const far = "x ".repeat(400);
    const contract = `Lease between\nMark Weber, 1 Example Street\n- hereinafter the "Tenant" -\nand\nIda Holm\n- hereinafter the "Landlord" -\n${far}\n`
      + "The Tenant must give notice by 30 June.\nThe Landlord must repair the roof by 30 June.\nPlease return your copy by 30 June.\n";
    const file = po({ written: "file", body: contract });
    const role = ownerRole("Tenant", file);
    expect([...role]).toEqual(["tenant"]);
    const holds = (quote: string, owners: ReadonlySet<string> = new Set()) => writtenHolds("commitment_owed_by_me", quote, file, owners);
    expect(holds("The Tenant must give notice by 30 June.", role)).toBe(true);
    expect(holds("The Tenant must give notice by 30 June.")).toBe(false);
    expect(holds("The Landlord must repair the roof by 30 June.", role)).toBe(false);
    // Addressed to them, and it speaks to its reader.
    expect(holds("Please return your copy by 30 June.")).toBe(true);
    // A role the page never gives them, a word too short to mean one, and their own name are none.
    for (const r of ["Guarantor", "the", "Mark Weber", null]) expect(ownerRole(r, file).size).toBe(0);
    expect(ownerRole("Tenant", po({ written: "file", body: `The Tenant pays.\n${far}\nMark Weber` })).size).toBe(0);
  });

  it("looks for whole names and addresses, never a short one or part of a word", () => {
    const re = (names: string[], emails: string[] = []) => new RegExp(namePattern({ names, emails })!.replace("[^[:alnum:]]", "[^\\p{L}\\p{N}]"), "iu");
    expect(re(["Mark Weber"]).test("Dear mark\nweber,")).toBe(true);
    expect(re(["Mark"]).test("Denmark")).toBe(false);
    expect(re(["Mark (home)"], ["m.w@home.example"]).test("to m.w@home.example")).toBe(true);
    expect(re([], ["m.w@home.example"]).test("to mxw@home.example")).toBe(false);
    expect(namePattern({ names: ["Al"], emails: [] })).toBeNull();
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`written to-dos (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  /** The pages the model was sent, by title. */
  let sent: string[];
  beforeEach(async () => {
    db = await open();
    e = db.storage.engine();
    sent = [];
  });
  afterEach(async () => { await db.close(); });

  const note = async (slug: string, body: string, over: Record<string, unknown> = {}) => {
    await putPage(db.storage, { slug, type: "note", title: slug, source_id: "default", markdown_body: body, ...over });
  };
  let acc = 0;
  const account = async (source: string, member: string | null = null) => (await e.query<{ id: string }>(
    `INSERT INTO connector_accounts (id, source_id, provider, services, principal_ref, account_label, member_id)
     VALUES (gen_random_uuid(), $1, 'google', '{drive}', $2, $2, $3) RETURNING id`, [source, `p${++acc}`, member])).rows[0]!.id;
  const file = async (slug: string, body: string, on: string, format = "pdf", source = "drive") => {
    await putPage(db.storage, {
      slug, type: "connector-file", title: slug, source_id: source, markdown_body: body, written_by: "connector-google", allowAdHocType: true,
      compiled_truth: { origin: "connector", format },
    });
    await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug) VALUES ($1, $2, $2) ON CONFLICT DO NOTHING`, [on, slug]);
  };
  /** Answers by page title; a page without an answer gets an empty one. */
  const run = (answers: Record<string, string>, source = "default", over: Record<string, unknown> = {}) => {
    const llm: LlmFn = async (i) => {
      const title = /Title: (\S+)/.exec(i.user)![1]!;
      sent.push(title);
      return { text: answers[title] ?? answer([]), modelId: "stub" };
    };
    return extractLoops(e, source, { llmFn: llm, kinds: ["note", "file"], env: ENV, ...over });
  };
  const rows = async () => (await e.query<{ slug: string; kind: string; status: string; closed_by: string | null; why: string | null }>(
    `SELECT page_slug AS slug, kind, status, closed_by, reply_check_reason AS why FROM open_loops WHERE detector = 'llm_extract' ORDER BY id`)).rows;
  /** Lets a note be read again now. */
  const nextDay = () => e.query(`UPDATE loop_extract_scans SET scanned_at = now() - interval '21 hours'`);

  it("lists what has a date ahead, sets the rest aside from the day its line was written, and closes a line ticked off or gone", async () => {
    const lines = ["Hand in the tax papers", "Call the insurance about the roof", "Sell the old bike", "Ask Ida for the plans"];
    await note("notes/todo", lines.map((l) => `- [ ] ${l}`).join("\n"));
    await e.query(`UPDATE page_versions SET written_at = now() - interval '200 days' WHERE slug = 'notes/todo'`);
    await note("notes/todo", `${lines.map((l) => `- [ ] ${l}`).join("\n")}\nMore.`);
    expect(await loopsExtractSources(e, ENV)).toEqual(["default"]);
    expect(await run({ "notes/todo": answer([{ quote: lines[0]!, due: day(20) }, { quote: lines[1]! }, { quote: lines[2]!, due: day(-40) }, { quote: lines[3]!, due: day(5) }]) }))
      .toMatchObject({ read: 1, opened: 2, history: 2 });
    const open_ = { slug: "notes/todo", kind: "note", status: "open", closed_by: null, why: null };
    const aside = { slug: "notes/todo", kind: "note", status: "stale", closed_by: "staleness", why: WRITTEN_REASON };
    expect(await rows()).toEqual([open_, aside, aside, open_]);
    expect((await e.query<{ old: boolean }>(`SELECT bool_and(last_activity_at < now() - interval '199 days') AS old FROM open_loops`)).rows[0]!.old).toBe(true);

    // Saved again the same day: not read again until the next.
    await note("notes/todo", `- [x] ${lines[0]}\n- [ ] ${lines[1]}\n- [ ] ${lines[3]}`);
    expect(await run({})).toMatchObject({ read: 0 });
    await nextDay();
    expect(await run({})).toMatchObject({ read: 1, resolved: 2 });
    const done = { ...open_, status: "done", closed_by: "llm_resolved" };
    expect(await rows()).toEqual([done, aside, { ...aside, status: "done", closed_by: "llm_resolved" }, open_]);
  });

  it("lists a decision with a date ahead, and nothing whose date was yesterday", async () => {
    await note("notes/plan", "Choose the insurer\nPay the deposit\nPick a colour");
    expect(await run({ "notes/plan": answer([{ quote: "Pay the deposit", due: day(-1) }], [{ quote: "Choose the insurer", due: day(3) }, { quote: "Pick a colour" }]) }))
      .toMatchObject({ opened: 1, history: 2 });
    expect((await e.query(`SELECT loop_type, to_char(due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS due FROM open_loops WHERE status = 'open'`)).rows)
      .toEqual([{ loop_type: "decision_pending", due: day(3) }]);
  });

  it("sends only notes the owner wrote: not somebody else's, a bot's, a diary, a generated page or one from another brain", async () => {
    await e.query(`INSERT INTO members (id, display_name) VALUES ('ida', 'Ida Holm')`);
    await e.query(`INSERT INTO members (id, display_name) VALUES ('mark', 'Mark Weber')`);
    await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_member', 'mark') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    await e.query(`INSERT INTO access_tokens (name, token_hash, scopes, member_id) VALUES ('my-laptop', 'h1', '{write}', 'mark'), ('ida-laptop', 'h2', '{write}', 'ida'), ('no-ones', 'h3', '{write}', NULL)`);
    await note("notes/mine", "- Call the bank", { written_by_principal: "client:my-laptop" });
    await note("notes/idas", "- Call the bank", { written_by_principal: "client:ida-laptop" });
    await note("notes/ida-app", "- Call the bank", { written_by_principal: "member:ida" });
    await note("notes/unknown", "- Call the bank", { written_by_principal: "client:gone-key" });
    await note("notes/hook", "- Call the bank", { written_by_principal: "client:webhook:generic" });
    await note("notes/both", "- Call the bank", { written_by_principal: "client:ida-laptop" });
    await note("notes/both", "- Call the bank now", { written_by_principal: "operator" });
    await note("notes/unbound", "- Call the bank", { written_by_principal: "client:no-ones" });
    await note("notes/app", "- Call the bank", { written_by_principal: "client:x|enrollment:new" });
    await note("chats/saved", "- Call the bank", { written_by_principal: "operator" });
    await note("life/2026-12-01", "- Call the bank");
    await note("synthesis/week", "- Call the bank");
    await note("other/imported", "- Call the bank", { compiled_truth: { origin: { brain: "other" } } });
    await note("people/ida", "- Call the bank", { type: "person" });
    await run({});
    expect(sent).toEqual(["notes/mine"]);
    // What is left is nobody's to read: no run is queued for it again.
    expect(await loopsExtractSources(e, ENV)).toEqual([]);
  });

  it("counts a key nobody is named on as the owner's only while nobody else is on the brain", async () => {
    await e.query(`INSERT INTO access_tokens (name, token_hash, scopes) VALUES ('no-ones', 'h3', '{write}')`);
    await note("notes/unbound", "- Call the bank", { written_by_principal: "client:no-ones" });
    await note("notes/unknown", "- Call the bank", { written_by_principal: "client:gone-key" });
    expect((await run({}, "default", { dryRun: true })).pages!.map((p) => p.slug)).toEqual(["notes/unbound"]);
    await e.query(`INSERT INTO config (key, value) VALUES ('access.serves', 'several') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    expect((await run({}, "default", { dryRun: true })).pages).toEqual([]);
  });

  it("keeps six items of one page at most", async () => {
    const lines = Array.from({ length: 9 }, (_, i) => `Call the plumber about tap ${i}`);
    await note("notes/long", lines.join("\n"));
    expect(await run({ "notes/long": answer(lines.map((quote) => ({ quote, due: day(3) }))) })).toMatchObject({ opened: 6 });
  });

  it("reads nothing in a source that is somebody else's or nobody's", async () => {
    await e.query(`INSERT INTO members (id, display_name) VALUES ('ida', 'Ida Holm')`);
    await registerSource(e, { id: "ida-home", kind: "vault", pathPrefix: "/ida" });
    await registerSource(e, { id: "project", kind: "vault", pathPrefix: "/project" });
    await e.query(`UPDATE members SET personal_source_id = 'ida-home' WHERE id = 'ida'`);
    await note("ida/notes/a", "- Call the bank", { source_id: "ida-home", written_by_principal: "member:ida" });
    await note("ida/notes/b", "- Call the bank", { source_id: "ida-home", written_by_principal: "operator" });
    await note("project/notes/c", "- Call the bank", { source_id: "project" });
    expect(await loopsExtractSources(e, ENV)).toEqual([]);
    await run({}, "ida-home");
    await run({}, "project");
    expect(sent).toEqual([]);
  });

  it("keeps from an AI chat only what its marked owner typed, and pays nothing for one nobody marked", async () => {
    const chat = (slug: string, marker?: unknown) => putPage(db.storage, {
      slug, type: "conversation", title: slug, source_id: "default", written_by: "transcripts-ingest", allowAdHocType: true,
      markdown_body: "[10:08] User: I have to file the visa form this month.\n[10:09] Assistant: I will prepare the visa letter for you.\n",
      compiled_truth: { transcript_origin: "interactive", ...(marker ? { speaker_owner: marker } : {}) },
    });
    await chat("transcripts/marked", { label: "User", basis: "session_user", turns: 1 });
    await chat("transcripts/unmarked");
    const both = answer([{ quote: "I have to file the visa form this month.", due: day(20) }, { quote: "I will prepare the visa letter for you.", due: day(20) }]);
    expect(await run({ "transcripts/marked": both, "transcripts/unmarked": both })).toMatchObject({ read: 1, opened: 1, misattributed: 1 });
    expect(sent).toEqual(["transcripts/marked"]);
    // Recorded, so it is not looked at again.
    expect(await loopsExtractSources(e, ENV)).toEqual([]);
  });

  it("sends only documents that name the person, records the others, and reads each once", async () => {
    await registerSource(e, { id: "drive", kind: "drive", pathPrefix: "/drive" });
    const google = await account("drive");
    await file("drive/bill", "Dear Mark Weber,\nplease pay by the date below.\nMark Weber owes 40.", google);
    await file("drive/other", "Dear Ida Holm,\nplease pay by the date below.", google);
    await file("drive/code", "const owner = 'Mark Weber';", google, "text");
    await file("drive/gone", "Dear Mark Weber, please pay.", google);
    await e.query(`UPDATE connector_items SET deleted_upstream_at = now() WHERE page_slug = 'drive/gone'`);
    const pay = answer([{ quote: "please pay by the date below.", due: day(10) }]);
    expect(await run({ "drive/bill": pay }, "drive", { dryRun: true })).toMatchObject({ read: 1 });
    expect((await e.query(`SELECT 1 FROM loop_extract_scans`)).rows).toEqual([]);
    expect(await run({ "drive/bill": pay }, "drive")).toMatchObject({ read: 1, opened: 1 });
    expect(await run({ "drive/bill": pay }, "drive")).toMatchObject({ read: 0 });
    expect(sent).toEqual(["drive/bill", "drive/bill"]);
    expect(await rows()).toMatchObject([{ slug: "drive/bill", kind: "file", status: "open" }]);
    expect((await e.query<{ s: string }>(`SELECT page_slug AS s FROM loop_extract_scans WHERE outcome = 'empty'`)).rows).toEqual([{ s: "drive/other" }]);
    // The next version is about somebody else: what the last one asked is over.
    await file("drive/bill", "Dear Ida Holm,\nplease pay by the date below.", google);
    expect(await loopsExtractSources(e, ENV)).toEqual([]);
    await nextDay();
    expect(await loopsExtractSources(e, ENV)).toEqual(["drive"]);
    expect(await run({}, "drive")).toMatchObject({ read: 0 });
    expect(await rows()).toMatchObject([{ slug: "drive/bill", status: "done", closed_by: "llm_resolved" }]);
    expect(await loopsExtractSources(e, ENV)).toEqual([]);
  });
});

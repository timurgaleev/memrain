/**
 * Fact extraction reads speaker_owner: on a page whose marker is honored the
 * extractor is told which speaker is the owner and which entity is theirs, and
 * a claim it files under the owner's label lands on that entity. And a lone
 * first name under `people/` never becomes an entity key: "people/alice" with
 * no page behind it is held on its source page or dropped, "Alice Smith"
 * keeps its key, and a unique existing alias still resolves. A bare one-word
 * name ("Memrain", "Acme", "Igor") keeps its bare key:
 * nothing says it is a person, and most such keys are projects and companies.
 *
 * Value: protects=owner attribution of mail/chat/transcript facts and the
 * write-time entity key rule; fails_when=the marker is ignored again (facts
 * land on an "ora-lee" key instead of the owner, or a forged marker is
 * believed), a `people/` first name mints a key, or a project's or company's
 * one-word name is held on a source page again; why_new=facts_owner_entity covers
 * only the `User` + MEMRAIN_OWNER_ENTITY path on default-source transcripts;
 * seam=none (the sonnetFn test seam the extractor already has).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { listFacts } from "../src/core/facts.ts";
import { putPage } from "../src/core/pages.ts";
import { extractFactsForPage, writeExtractedFacts, type ExtractedFact } from "../src/core/facts-extract.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";

let tmp: string;
let storage: Storage;
const saved = process.env["MEMRAIN_OWNER_ENTITY"];
const MODEL = "eu.anthropic.claude-sonnet-4-6-v1:0";
const LABEL = "Ora Lee <ora@example.org>";
const MARKER = { label: LABEL, basis: "gmail_sent", turns: 1 };
const BODY = `# Plan\n\n## Message 1\n\nFrom: ${LABEL}\nTo: Bob Stone <bob@example.net>\n\nI moved the launch to May, and I will own the budget review.\n`;

beforeEach(async () => {
  process.env["MEMRAIN_OWNER_ENTITY"] = "people/ora-lee";
  tmp = mkdtempSync(join(tmpdir(), "memrain-speaker-facts-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});
afterEach(async () => {
  if (saved === undefined) delete process.env["MEMRAIN_OWNER_ENTITY"];
  else process.env["MEMRAIN_OWNER_ENTITY"] = saved;
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const CLAIM: ExtractedFact = { fact: "Moved the launch to May.", kind: "event", entity: "Ora Lee", confidence: 0.9, notability: "high", attributed_to: "user" };

function capture(facts: unknown[], prompts: string[]): SonnetFn {
  return async (req) => {
    prompts.push(req.user);
    return { text: JSON.stringify({ facts }), modelId: MODEL, usage: { inputTokens: 10, outputTokens: 10 } };
  };
}

async function mailPage(slug: string, writtenBy: string): Promise<void> {
  await putPage(storage, { slug, type: "connector-mail", allowAdHocType: true, markdown_body: BODY,
    compiled_truth: { speaker_owner: MARKER, messages: 1 }, written_by: writtenBy });
}

describe("extraction reads the speaker_owner marker", () => {
  it("tells the extractor who the owner is and files the owner's claim on the owner entity", async () => {
    await mailPage("mail/acct/2026-10/t1", "connector-google");
    const prompts: string[] = [];
    const r = await extractFactsForPage(storage, { slug: "mail/acct/2026-10/t1", type: "connector-mail", body: BODY,
      sonnetFn: capture([CLAIM], prompts), modelId: MODEL, observationDate: null });
    expect(prompts[0]).toContain(`The brain's owner is the speaker labelled ${JSON.stringify(LABEL)}`);
    expect(prompts[0]).toContain(`Set entity to "people/ora-lee"`);
    expect(r.factsWritten).toBe(1);
    expect((await listFacts(storage, "people/ora-lee", { decay: false })).map((f) => f.fact)).toEqual(["Moved the launch to May."]);
    expect(await listFacts(storage, "ora-lee", { decay: false })).toHaveLength(0);
  });

  it("a marker a non-importer wrote is not read", async () => {
    await mailPage("mail/acct/2026-10/t2", "cli");
    const prompts: string[] = [];
    await extractFactsForPage(storage, { slug: "mail/acct/2026-10/t2", type: "connector-mail", body: BODY,
      sonnetFn: capture([CLAIM], prompts), modelId: MODEL, observationDate: null });
    expect(prompts[0]).not.toContain("The brain's owner is");
    expect(await listFacts(storage, "people/ora-lee", { decay: false })).toHaveLength(0);
  });
});

describe("a one-word person key never becomes an entity key", () => {
  const named = (entity: string): ExtractedFact => ({ ...CLAIM, entity, fact: `${entity} joined the team.`, attributed_to: "other" });

  it("without a source page to hold it, skips a people/ first name; keeps a full name's key and a bare name's key", async () => {
    const w = await writeExtractedFacts(storage, [named("Alice"), named("people/alice"), named("Alice Smith")], {});
    expect(w).toMatchObject({ written: 2, skipped: 1 });
    expect(await listFacts(storage, "alice", { decay: false })).toHaveLength(1);
    expect(await listFacts(storage, "people/alice", { decay: false })).toHaveLength(0);
    expect((await listFacts(storage, "alice-smith", { decay: false })).map((f) => f.fact)).toEqual(["Alice Smith joined the team."]);
  });

  const SOURCE = "transcripts/voicenotes/n1-p1";
  const igor: ExtractedFact = { ...CLAIM, entity: "people/Igor", fact: "Igor called about the invoice.", attributed_to: "other" };
  const onPerson = async (slug: string) => (await listFacts(storage, slug, { decay: false })).map((f) => f.fact).sort();
  const sourcePage = () => putPage(storage, { slug: SOURCE, type: "conversation", allowAdHocType: true, markdown_body: "Voice note: Igor called about the invoice." });

  it("keeps a first name no page backs on the source page, never under people/<name>", async () => {
    await sourcePage();
    const w = await writeExtractedFacts(storage, [igor], { sourceSlug: SOURCE });
    expect(w).toMatchObject({ written: 1, skipped: 0 });
    expect(await onPerson(SOURCE)).toEqual(["Igor called about the invoice."]);
    expect(await onPerson("igor")).toEqual([]);
    expect(await onPerson("people/igor")).toEqual([]);
  });

  it("keeps a bare one-word project, company or name on its bare key, never on the source page", async () => {
    await sourcePage();
    const about = (entity: string, fact: string): ExtractedFact => ({ ...CLAIM, entity, fact, attributed_to: "other" });
    const w = await writeExtractedFacts(storage, [
      about("Memrain", "Shipped the fact relink."), about("Northwind", "Signed the heat pump contract."), about("Igor", "Igor called about the invoice."),
    ], { sourceSlug: SOURCE });
    expect(w).toMatchObject({ written: 3, skipped: 0 });
    expect(await onPerson("memrain")).toEqual(["Shipped the fact relink."]);
    expect(await onPerson("northwind")).toEqual(["Signed the heat pump contract."]);
    expect(await onPerson("igor")).toEqual(["Igor called about the invoice."]);
    expect(await onPerson(SOURCE)).toEqual([]);
  });

  it("never holds the owner's own first name: it keeps its key", async () => {
    await sourcePage();
    const w = await writeExtractedFacts(storage, [
      { ...CLAIM, entity: "people/Ora", fact: "Ora booked the venue.", attributed_to: "other" },
      { ...CLAIM, entity: "Ora", fact: "Ora paid the deposit.", attributed_to: "other" },
    ], { sourceSlug: SOURCE });
    expect(w).toMatchObject({ written: 2, skipped: 0 });
    expect(await onPerson("people/ora")).toEqual(["Ora booked the venue."]);
    expect(await onPerson("ora")).toEqual(["Ora paid the deposit."]);
    expect(await onPerson(SOURCE)).toEqual([]);
  });

  it("two people's held claims with the same words stay two claims, each naming its person", async () => {
    await sourcePage();
    const joined = (entity: string): ExtractedFact => ({ ...CLAIM, entity, fact: "Joined the team.", attributed_to: "other" });
    const w = await writeExtractedFacts(storage, [joined("people/Igor"), joined("people/Pavel")], { sourceSlug: SOURCE });
    expect(w.written).toBe(2);
    expect(await onPerson(SOURCE)).toEqual(["Igor: Joined the team.", "Pavel: Joined the team."]);
  });

  it("names the person in a held claim unless the claim already says the name as a word", async () => {
    await sourcePage();
    await writeExtractedFacts(storage, [{ ...CLAIM, entity: "people/Ann", fact: "Annual review completed.", attributed_to: "other" }], { sourceSlug: SOURCE });
    expect(await onPerson(SOURCE)).toEqual(["Ann: Annual review completed."]);
  });

  it("holds nothing on a source slug that is not a live page", async () => {
    const w = await writeExtractedFacts(storage, [igor], { sourceSlug: SOURCE });
    expect(w).toMatchObject({ written: 0, skipped: 1 });
  });

  it("attaches a first name to the one person page it uniquely names", async () => {
    await putPage(storage, { slug: "people/igor-petrov", type: "person", title: "Igor Petrov", markdown_body: "Igor." });
    await writeExtractedFacts(storage, [{ ...igor, entity: "Igor" }], { sourceSlug: SOURCE });
    expect(await onPerson("people/igor-petrov")).toEqual(["Igor called about the invoice."]);
    expect(await onPerson(SOURCE)).toEqual([]);
  });

  it("attaches a first name two person pages share to neither: it stays on the source page", async () => {
    await putPage(storage, { slug: "people/igor-petrov", type: "person", title: "Igor Petrov", markdown_body: "Igor P." });
    await putPage(storage, { slug: "people/igor-smirnov", type: "person", title: "Igor Smirnov", markdown_body: "Igor S." });
    await sourcePage();
    await writeExtractedFacts(storage, [igor], { sourceSlug: SOURCE });
    expect(await onPerson("people/igor-petrov")).toEqual([]);
    expect(await onPerson("people/igor-smirnov")).toEqual([]);
    expect(await onPerson(SOURCE)).toEqual(["Igor called about the invoice."]);
  });

  it("a one-word key under a non-person namespace is kept: its fact has nowhere else to go", async () => {
    const w = await writeExtractedFacts(storage, [named("companies/acme")], {});
    expect(w.written).toBe(1);
    expect(await listFacts(storage, "companies/acme", { decay: false })).toHaveLength(1);
  });

  it("a first name that is a unique existing alias still resolves to its page", async () => {
    await putPage(storage, { slug: "people/alice-cooper", type: "person", title: "Alice Cooper", markdown_body: "Alice.", compiled_truth: { aliases: ["Alice"] } });
    const w = await writeExtractedFacts(storage, [named("Alice")], {});
    expect(w.written).toBe(1);
    expect(await listFacts(storage, "people/alice-cooper", { decay: false })).toHaveLength(1);
  });
});

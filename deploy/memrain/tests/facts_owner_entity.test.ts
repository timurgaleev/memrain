/**
 * MEMRAIN_OWNER_ENTITY: a first-person claim the operator makes as `User` in a
 * first-party transcript lands on the owner's entity instead of being dropped.
 * On the page path a transcript is first-party only when its trusted
 * speaker_owner marker says so. Unset, nothing changes.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { listFacts } from "../src/core/facts.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { inferSubject, isOwnerSpeaker, resolveOwnerEntity } from "../src/core/facts-owner.ts";
import {
  extractFactsForPage,
  writeExtractedFacts,
  type ExtractedFact,
} from "../src/core/facts-extract.ts";
import { runExtractConversationFacts } from "../src/commands/extract-conversation-facts.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";

let tmp: string;
let storage: Storage;
const saved = process.env["MEMRAIN_OWNER_ENTITY"];

beforeEach(async () => {
  delete process.env["MEMRAIN_OWNER_ENTITY"];
  tmp = mkdtempSync(join(tmpdir(), "memrain-owner-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});
afterEach(async () => {
  if (saved === undefined) delete process.env["MEMRAIN_OWNER_ENTITY"];
  else process.env["MEMRAIN_OWNER_ENTITY"] = saved;
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const MODEL = "eu.anthropic.claude-sonnet-4-6-v1:0";

const OWNER_CLAIM: ExtractedFact = {
  fact: "Prefers Postgres over MySQL.",
  kind: "preference",
  entity: null,
  confidence: 0.9,
  notability: "high",
  attributed_to: "user",
};

function stub(facts: unknown[]): SonnetFn {
  return async () => ({
    text: JSON.stringify({ facts }),
    modelId: MODEL,
    usage: { inputTokens: 10, outputTokens: 10 },
  });
}

describe("resolveOwnerEntity", () => {
  it("is null when unset or blank", () => {
    expect(resolveOwnerEntity(undefined)).toBeNull();
    expect(resolveOwnerEntity("  ")).toBeNull();
  });
  it("returns a valid slug, lowercased", () => {
    expect(resolveOwnerEntity("People/Robin")).toBe("people/robin");
  });
  it("refuses a slug the ledger would refuse, and a placeholder page", () => {
    expect(resolveOwnerEntity("not a slug!")).toBeNull();
    expect(resolveOwnerEntity("unknown")).toBeNull();
  });
});

describe("isOwnerSpeaker", () => {
  it("matches only the labels a first-party importer gives the operator", () => {
    expect(isOwnerSpeaker("User")).toBe(true);
    expect(isOwnerSpeaker("me")).toBe(true);
    expect(isOwnerSpeaker("Speaker 2")).toBe(false);
    expect(isOwnerSpeaker("Claude")).toBe(false);
    expect(isOwnerSpeaker("Username")).toBe(false);
  });
});

describe("writeExtractedFacts with an owner entity", () => {
  it("unset: the entity-less claim is skipped exactly as before", async () => {
    const w = await writeExtractedFacts(storage, [OWNER_CLAIM], { firstParty: true });
    expect(w).toMatchObject({ written: 0, skipped: 1 });
  });

  it("set: a first-party user claim with no entity lands on the owner", async () => {
    process.env["MEMRAIN_OWNER_ENTITY"] = "people/robin";
    const w = await writeExtractedFacts(storage, [OWNER_CLAIM], { firstParty: true });
    expect(w.written).toBe(1);
    const rows = await listFacts(storage, "people/robin", { decay: false });
    expect(rows.map((r) => [r.fact, r.attributed_to])).toEqual([
      ["Prefers Postgres over MySQL.", "user"],
    ]);
  });

  it("set: a claim whose subject is a known entity lands on that entity", async () => {
    process.env["MEMRAIN_OWNER_ENTITY"] = "people/robin";
    await putPage(storage, { slug: "people/alice-smith", type: "person", title: "Alice Smith", markdown_body: "Alice." });
    await putPage(storage, { slug: "companies/acme-corp", type: "company", title: "Acme Corp", markdown_body: "Acme." });
    const w = await writeExtractedFacts(
      storage,
      [
        { ...OWNER_CLAIM, fact: "Alice Smith moved to Berlin." },
        { ...OWNER_CLAIM, fact: "I called Alice Smith about the move." },
        { ...OWNER_CLAIM, fact: "Prefers tea in the morning." },
      ],
      { firstParty: true },
    );
    expect(w.written).toBe(3);
    const alice = await listFacts(storage, "people/alice-smith", { decay: false });
    expect(alice.map((r) => r.fact)).toEqual(["Alice Smith moved to Berlin."]);
    const robin = await listFacts(storage, "people/robin", { decay: false });
    expect(robin.map((r) => r.fact).sort()).toEqual(["I called Alice Smith about the move.", "Prefers tea in the morning."]);
  });

  it("unset: a claim naming a known entity is still dropped, as before", async () => {
    await putPage(storage, { slug: "people/alice-smith", type: "person", title: "Alice Smith", markdown_body: "Alice." });
    const w = await writeExtractedFacts(storage, [{ ...OWNER_CLAIM, fact: "Alice Smith moved to Berlin." }], {
      firstParty: true,
    });
    expect(w).toMatchObject({ written: 0, skipped: 1 });
  });

  it("inferSubject maps a claim only to the entity it opens with", () => {
    const entries = [
      { phrase: "alice smith", slug: "people/alice-smith" },
      { phrase: "alice", slug: "people/alice-other" },
      { phrase: "acme corp", slug: "companies/acme-corp" },
    ];
    expect(inferSubject("Alice Smith said so.", entries)).toBe("people/alice-smith");
    expect(inferSubject("  Alice  Smith joined Acme Corp.", entries)).toBe("people/alice-smith");
    expect(inferSubject("Acme Corp hired two people.", entries)).toBe("companies/acme-corp");
    expect(inferSubject("I called Alice Smith.", entries)).toBeNull();
    expect(inferSubject("Met Alice Smith at the conference.", entries)).toBeNull();
    expect(inferSubject("Alice Smith's sister moved here.", entries)).toBeNull();
    expect(inferSubject("Alicestan is a place.", entries)).toBeNull();
    expect(inferSubject("alice smith said so.", entries)).toBeNull();
    expect(inferSubject("Nobody we know.", entries)).toBeNull();
  });

  it("set: never for a batch the caller did not call first-party", async () => {
    process.env["MEMRAIN_OWNER_ENTITY"] = "people/robin";
    const w = await writeExtractedFacts(storage, [OWNER_CLAIM], {});
    expect(w).toMatchObject({ written: 0, skipped: 1 });
  });

  it("set: never for an assistant claim or one with no speaker", async () => {
    process.env["MEMRAIN_OWNER_ENTITY"] = "people/robin";
    const w = await writeExtractedFacts(
      storage,
      [
        { ...OWNER_CLAIM, attributed_to: "assistant" },
        { ...OWNER_CLAIM, fact: "No speaker.", attributed_to: undefined },
      ],
      { firstParty: true },
    );
    expect(w).toMatchObject({ written: 0, skipped: 2 });
  });
});

describe("the callers decide what is first-party", () => {
  it("the conversation command maps `User` turns, not diarised speakers", async () => {
    const report = await runExtractConversationFacts(storage, {
      text:
        "[2026-08-08 10:00] User: I prefer Postgres over MySQL.\n" +
        "[2026-08-08 10:01] Speaker 2: I prefer Postgres over MySQL.\n",
      sonnetFn: stub([{ ...OWNER_CLAIM }]),
      modelId: MODEL,
      ownerEntity: "people/robin",
    });
    expect(report.factsWritten).toBe(1);
    expect(report.factsSkipped).toBe(1);
    const rows = await listFacts(storage, "people/robin", { decay: false });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.valid_from).toBe("2026-08-08");
  });

  it("the page path never maps a transcript a tenant pushed, or one with no page on file", async () => {
    process.env["MEMRAIN_OWNER_ENTITY"] = "people/robin";
    const body = "User: I prefer Postgres over MySQL, and I have for years now. ".repeat(3);
    await registerSource(storage.engine(), { id: "tenant-a", kind: "vault", pathPrefix: "/tenant-a" });
    await putPage(storage, {
      slug: "transcripts/claude-code/t1-p1",
      type: "conversation",
      markdown_body: body,
      source_id: "tenant-a",
      allowAdHocType: true,
    });
    const pushed = await extractFactsForPage(storage, {
      slug: "transcripts/claude-code/t1-p1",
      type: "conversation",
      body,
      sourceId: "tenant-a",
      sonnetFn: stub([{ ...OWNER_CLAIM }]),
      modelId: MODEL,
      observationDate: null,
    });
    expect(pushed.factsWritten).toBe(0);
    const unknown = await extractFactsForPage(storage, {
      slug: "transcripts/claude-code/missing-p1",
      type: "conversation",
      body,
      sonnetFn: stub([{ ...OWNER_CLAIM }]),
      modelId: MODEL,
      observationDate: null,
    });
    expect(unknown.factsWritten).toBe(0);
    expect(await listFacts(storage, "people/robin", { decay: false })).toHaveLength(0);
  });

  it("the page path maps a transcript's user claims only when a trusted marker names the owner", async () => {
    process.env["MEMRAIN_OWNER_ENTITY"] = "people/robin";
    const body = "User: I prefer Postgres over MySQL, and I have for years now. ".repeat(3);
    const extract = (slug: string, fact: string) => extractFactsForPage(storage, {
      slug, type: "conversation", body, sonnetFn: stub([{ ...OWNER_CLAIM, fact }]), modelId: MODEL, observationDate: null,
    });
    // Unmarked, even on the default source: speaker-unknown, nothing lands on the owner.
    await putPage(storage, { slug: "transcripts/claude-code/s1-p1", type: "conversation", markdown_body: body, allowAdHocType: true });
    expect((await extract("transcripts/claude-code/s1-p1", "Prefers Postgres over MySQL.")).factsWritten).toBe(0);
    // The importer's marker: the owner's user turns map.
    await putPage(storage, {
      slug: "transcripts/claude-code/s2-p1", type: "conversation", markdown_body: body, allowAdHocType: true,
      compiled_truth: { speaker_owner: { label: "User", basis: "session_user", turns: 1 } }, written_by: "transcripts-ingest",
    });
    expect((await extract("transcripts/claude-code/s2-p1", "Prefers Postgres for new services.")).factsWritten).toBe(1);
    expect((await listFacts(storage, "people/robin", { decay: false })).map((f) => f.fact)).toEqual(["Prefers Postgres for new services."]);
    await putPage(storage, { slug: "notes/someone-elses-chat", markdown_body: body });
    expect((await extract("notes/someone-elses-chat", "Another claim.")).factsWritten).toBe(0);
  });
});

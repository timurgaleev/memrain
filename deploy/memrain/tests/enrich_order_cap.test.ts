/**
 * Enrichment order and day cap.
 *
 * Value: protects=the few paid enrichments a day go to the people the owner actually corresponds with (counted
 * from the owner's own mail and meetings, never a member's), and no run spends past the day's cap in the spend
 * ledger; fails_when=stubs are taken shortest first, a member's mailbox ranks people, or a run starts after the
 * day's enrichment spend already reached MEMRAIN_ENRICH_THIN_DAILY_USD.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { addMember } from "../src/core/members.ts";
import { logSpend } from "../src/core/budget.ts";
import { ENRICH_THIN_ROLE, enrichDailyCapUsd, enrichThinPhase } from "../src/core/synthesis/enrich-thin.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";

setDefaultTimeout(120000);

let tmp: string;
let storage: Storage;
let prompts: string[] = [];
const fake: SonnetFn = async (input) => {
  prompts.push(input.user);
  return { text: JSON.stringify({ markdown: "" }), modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 100, outputTokens: 50 } };
};

async function link(source: string, target: string, type: string, sourceId = "default"): Promise<void> {
  if (sourceId !== "default") await putPage(storage, { slug: source, type: "note", title: source, markdown_body: "A thread.", source_id: sourceId });
  await storage.engine().query(`INSERT INTO links (source_slug, target_slug, type, source_id) VALUES ($1, $2, $3, $4)`, [source, target, type, sourceId]);
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-enrich-order-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  prompts = [];
  const e = storage.engine();
  await registerSource(e, { id: "owner-mail", kind: "mailbox", pathPrefix: "/owner-mail" });
  await registerSource(e, { id: "kim-mail", kind: "mailbox", pathPrefix: "/kim-mail" });
  await addMember(e, "kim-m", {}, { actor: "test", via: "cli" });
  await e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('kim-mail', 'kim-m', 'mailbox')`);
  // Shortest stub first under the old order; corresponded with only in a member's mailbox.
  await putPage(storage, { slug: "people/ann", type: "person", title: "Ann", markdown_body: "", source_id: "default" });
  await putPage(storage, { slug: "people/bea", type: "person", title: "Bea", markdown_body: "Bea is a longer stub of a person.", source_id: "default" });
  await putPage(storage, { slug: "people/cy", type: "person", title: "Cy", markdown_body: "Cy, a stub.", source_id: "default" });
  for (const p of ["ann", "bea", "cy"]) {
    await putPage(storage, { slug: `notes/${p}`, type: "note", title: p, markdown_body: `${p} works on the logistics project and writes the weekly report.`, source_id: "default" });
    await link(`people/${p}`, `notes/${p}`, "wikilink");
  }
  for (let i = 0; i < 5; i++) await link(`kim-mail/thread-${i}`, "people/ann", "corresponded_with", "kim-mail");
  await link("owner-mail/thread-1", "people/bea", "corresponded_with", "owner-mail");
  await link("owner-mail/thread-2", "people/bea", "corresponded_with", "owner-mail");
  await link("owner-mail/meeting-1", "people/cy", "attended", "owner-mail");
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
  delete process.env.MEMRAIN_ENRICH_THIN_DAILY_USD;
});

describe("enrich-thin order", () => {
  it("takes the people the owner corresponds with most first, ignoring a member's mailbox", async () => {
    await enrichThinPhase(storage, { types: ["person"], maxPages: 3, sonnetFn: fake });
    expect(prompts.map((p) => /Slug: (\S+)/.exec(p)?.[1])).toEqual(["people/bea", "people/cy", "people/ann"]);
  });
});

describe("enrich-thin day cap", () => {
  it("defaults to a dollar a day and reads an override", () => {
    expect(enrichDailyCapUsd({})).toBe(1);
    expect(enrichDailyCapUsd({ MEMRAIN_ENRICH_THIN_DAILY_USD: "0.25" })).toBe(0.25);
    expect(enrichDailyCapUsd({ MEMRAIN_ENRICH_THIN_DAILY_USD: "nope" })).toBe(1);
  });

  it("makes no call once the day's enrichment spend reached the cap", async () => {
    process.env.MEMRAIN_ENRICH_THIN_DAILY_USD = "0.50";
    await logSpend(storage.engine(), { operation: "enrich-thin", costUsd: 0.5, role: ENRICH_THIN_ROLE, outcome: "ok" });
    const r = await enrichThinPhase(storage, { types: ["person"], sonnetFn: fake });
    expect(prompts).toEqual([]);
    expect(r.budgetExhausted).toBe(true);
    expect(r.reason).toContain("daily cap");
  });

  it("other spend today does not count against enrichment's cap", async () => {
    process.env.MEMRAIN_ENRICH_THIN_DAILY_USD = "0.50";
    await logSpend(storage.engine(), { operation: "think", costUsd: 2, role: "deep-synth", outcome: "ok" });
    await enrichThinPhase(storage, { types: ["person"], maxPages: 1, sonnetFn: fake });
    expect(prompts.length).toBe(1);
  });
});

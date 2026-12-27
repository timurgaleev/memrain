/**
 * Facts from documents (Google Drive, OneDrive files): which file pages are
 * sent to the paid extractor, what is sent for one, and whom its facts are
 * filed under.
 *
 * Value: protects=a file without text and a copy of a file already read cost no call, a copy is read once the file read in
 * its place is gone or changed, one account's reads never settle another's file, a document is read with its own prompt
 * and its modified date, a document's owner name lands on that person's page, a file held or deleted never stands for its copy
 * nor hides the copy's facts, and one page's failed lookup or hold leaves only that page open; fails_when=any of those is dropped, or the conversation prompt changes with the document one;
 * why_new=connector_facts_phase.test.ts covers caps, scope and mail; seam=connectorFactsPhase with a fake model;
 * no_claim=what the real model answers to the prompt (evals: src/core/bench/document-prompt.ts).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { listFacts } from "../src/core/facts.ts";
import { QUARANTINE_KEY } from "../src/core/quarantine.ts";
import { registerSource } from "../src/core/sources.ts";
import { OWNER_MEMBER_KEY } from "../src/core/brain-owner.ts";
import { connectorFactsPhase, eligibleConnectorPages } from "../src/core/cycle/connector-facts.ts";
import { DOCUMENT_EXTRACTOR_SYSTEM, documentHasNoText, documentParts } from "../src/core/facts-document.ts";
import { matchesOwnerName } from "../src/core/facts-owner.ts";
import { renderDriveFile } from "../src/core/connectors/render.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

const HAIKU = "eu.anthropic.claude-haiku-5-5";
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const TEXT = "Acme Example lends Beta Example 10,000 euros on 1 March 2026. The loan is due on 1 March 2028 and carries no interest.";
const ENV = { MEMRAIN_WRITE_GATE_ROWS: "quarantine", MEMRAIN_DAILY_BUDGET_USD: "5" } as const;
const ENV_KEYS = [...Object.keys(ENV), "MEMRAIN_OWNER_NAMES", "MEMRAIN_OWNER_ENTITY", "MEMRAIN_FACTS_DEDUP_LLM", "MEMRAIN_CONNECTOR_FACTS_MODEL"];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

let storage: Storage;
let close: () => Promise<void>;

beforeAll(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, ENV);
});
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

/** A stored file page's body, as the renderer writes it. */
function rendered(name: string, text: string, opts: { service?: "google_drive" | "onedrive"; truncated?: boolean; modified?: string } = {}): string {
  return renderDriveFile({ service: opts.service ?? "google_drive", accountLabel: "owner@example.test" }, {
    id: `id-${name}`, name, mimeType: "application/pdf", text, format: "pdf", webViewLink: "https://drive.google.com/file/d/x/view",
    modifiedTime: opts.modified ?? "2026-03-05T10:00:00Z", createdTime: null, driveId: null, truncated: opts.truncated ?? false,
  }).body;
}

async function account(id: string, source: string, member: string | null = null): Promise<void> {
  await storage.engine().query(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, enabled, facts_extraction, facts_cap_usd_daily, services, member_id)
     VALUES ($1, $2, 'google', 'admin:operator', $3, true, true, 1, '{drive,onedrive}', $4)`,
    [id, source, `owner-${id.slice(-1)}@example.test`, member],
  );
}

async function file(acc: string, source: string, slug: string, body: string, opts: { modified?: string; service?: "gdrive" | "onedrive" } = {}): Promise<void> {
  await putPage(storage, {
    slug, type: "connector-file", markdown_body: body, source_id: source, written_by: "connector-google", allowAdHocType: true,
    compiled_truth: { origin: "connector", account: "ref-owner", format: "pdf", modified_time: opts.modified ?? "2026-03-05T10:00:00.000Z" },
  });
  await storage.engine().query(
    `INSERT INTO connector_items (account_id, external_id, page_slug) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [acc, `${opts.service ?? "gdrive"}:${slug}`, slug],
  );
}

type Fact = { fact: string; entity: string };
function model(answer: (user: string) => Fact[] = () => []): { fn: SonnetFn; calls: Array<{ system: string; user: string }> } {
  const calls: Array<{ system: string; user: string }> = [];
  return {
    calls,
    fn: async (input) => {
      calls.push({ system: input.system, user: input.user });
      return {
        text: JSON.stringify({ facts: answer(input.user).map((f) => ({ ...f, kind: "fact", confidence: 0.9, notability: "high" })) }),
        modelId: HAIKU, usage: { inputTokens: 2000, outputTokens: 500 },
      };
    },
  };
}
const run = (fn: SonnetFn) => connectorFactsPhase(storage, { sonnetFn: fn });
const facts = async (): Promise<Array<{ fact: string; entity_slug: string }>> => (await storage.engine().query<{ fact: string; entity_slug: string }>(
  "SELECT fact, entity_slug FROM entity_facts WHERE forgotten_at IS NULL ORDER BY id")).rows;

describe("the parts of a file page", () => {
  it("separates the text from the header the renderer adds", () => {
    for (const service of ["google_drive", "onedrive"] as const) {
      expect(documentParts(rendered("Loan", TEXT, { service }))).toEqual({ title: "Loan", text: TEXT });
      expect(documentParts(rendered("Loan", TEXT, { service, truncated: true })).text).toBe(TEXT);
      expect(documentParts(rendered("Scan", "", { service })).text).toBe("");
    }
    expect(documentParts(TEXT)).toEqual({ title: null, text: TEXT });
  });

  it("finds no text in a scan's empty pages, and text in a short document", () => {
    expect(documentHasNoText("## Page 1\n\n## Page 2\n\n## Slide 3\n\n## Sheet: Prices\n\n4")).toBe(true);
    expect(documentHasNoText(`## Page 1\n\n${TEXT}`)).toBe(false);
  });

  it("takes a long run of spaces in linear time", () => {
    const start = performance.now();
    expect(documentParts(`a${" ".repeat(200_000)}b`).text).toHaveLength(200_002);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe("a name in a document that is the owner's", () => {
  it("matches whole names whatever the case and accents, never a first name alone", () => {
    const names = ["Zoë Example-Stone", "Zoe"];
    for (const e of ["Zoe Example Stone", "EXAMPLE-STONE Zoë", "ZOE EXAMPLE-STONE", "people/zoe-example-stone"]) expect(matchesOwnerName(e, names)).toBe(true);
    for (const e of ["Zoe", "Zoe Example", "Zoe Example Stone GmbH"]) expect(matchesOwnerName(e, names)).toBe(false);
  });

  it("takes the surname first only when a comma or capitals mark it", () => {
    for (const owner of ["Thomas Martin", "Martin, Thomas", "MARTIN Thomas"]) {
      for (const e of ["Thomas Martin", "Martin, Thomas", "MARTIN Thomas", "Thomas MARTIN", "people/thomas-martin"]) expect([owner, e, matchesOwnerName(e, [owner])]).toEqual([owner, e, true]);
      for (const e of ["Martin Thomas", "MARTIN THOMAS", "people/martin-thomas", "Anna Muster / Thomas Martin", "Anna/Thomas Martin", "Muster, Thomas Martin"]) expect([owner, e, matchesOwnerName(e, [owner])]).toEqual([owner, e, false]);
    }
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`facts from documents (${name})`, () => {
  beforeEach(async () => {
    ({ storage, close } = await open());
    await registerSource(storage.engine(), { id: "files", kind: "drive", pathPrefix: "/files" });
    await registerSource(storage.engine(), { id: "files2", kind: "drive", pathPrefix: "/files2" });
    await account(A, "files");
  });
  afterEach(() => close());

  it("records a file without text as finished at no cost, until it gets text", async () => {
    await file(A, "files", "files/scan", rendered("A scan with a long enough name", "## Page 1\n\n## Page 2"));
    const { fn, calls } = model();
    const r = await run(fn);
    expect(calls).toHaveLength(0);
    expect(r.accounts[0]).toMatchObject({ pagesProcessed: 1, zeroYieldRecorded: 1 });
    expect(await eligibleConnectorPages(storage.engine(), { id: A, source_id: "files", source_kind: "drive" }, HAIKU, 10)).toHaveLength(0);
    await file(A, "files", "files/scan", rendered("A scan with a long enough name", `## Page 1\n\n${TEXT}`));
    await run(fn);
    expect(calls).toHaveLength(1);
  });

  it("does not count files that cost nothing against the pages of a run", async () => {
    for (let i = 0; i < 5; i++) await file(A, "files", `files/scan-${i}`, rendered(`A scan with a long enough name ${i}`, ""));
    await storage.engine().query("UPDATE pages SET updated_at = now() + interval '1 hour' WHERE slug LIKE 'files/scan-%'");
    await file(A, "files", "files/loan", rendered("Loan", TEXT));
    const { fn, calls } = model();
    const r = await connectorFactsPhase(storage, { sonnetFn: fn, maxPagesPerAccount: 2 });
    expect(calls).toHaveLength(1);
    expect(r.accounts[0]!.pagesProcessed).toBe(6);
  });

  it("reads one of two copies, and the other once the first is gone or changed", async () => {
    await file(A, "files", "files/a", rendered("Loan", TEXT));
    await file(A, "files", "files/b", rendered("Copy of loan", TEXT, { modified: "2026-04-01T00:00:00Z" }));
    const { fn, calls } = model();
    const first = await run(fn);
    expect(calls).toHaveLength(1);
    expect(first.accounts[0]!.pagesProcessed).toBe(2);
    await run(fn);
    expect(calls).toHaveLength(1);
    const read = (await storage.engine().query<{ slug: string }>("SELECT slug FROM facts_backfill_scans WHERE extractor_version = 'd1'")).rows[0]!.slug;

    // The one that was read changes: it is read again, and its copy on its own.
    await file(A, "files", read, rendered("Loan", TEXT.replace("10,000", "12,000")));
    await run(fn);
    expect(calls).toHaveLength(3);
    // Another copy, and the page read in its place is deleted.
    await file(A, "files", "files/c", rendered("Third copy", TEXT));
    await run(fn);
    expect(calls).toHaveLength(3);
    await storage.engine().query("UPDATE pages SET deleted_at = now() WHERE slug IN ('files/a', 'files/b')");
    await run(fn);
    expect(calls).toHaveLength(4);
    expect(calls[3]!.user).toContain("Third copy");
  });

  const LENT = { fact: "Acme Example lent Beta Example 10,000 euros.", entity: "Acme Example" };
  const visible = async () => (await listFacts(storage, "acme-example", { sourceIds: ["files"] })).map((f) => f.fact);
  /** The page's search mirror, built from the body it holds, with the gate's hold on it or lifted. */
  const setHold = async (slug: string, held: boolean) => {
    await storage.engine().query("DELETE FROM documents WHERE source_path = 'page://files/' || $1", [slug]);
    await storage.engine().query(
      `INSERT INTO documents (id, source_path, source_id, title, frontmatter)
       SELECT 'mirror-' || slug, 'page://files/' || slug, source_id, title,
              jsonb_build_object('page_content_hash', content_hash, 'page_title', COALESCE(title, '')) || $2::text::jsonb
         FROM pages WHERE slug = $1`,
      [slug, JSON.stringify(held ? { [QUARANTINE_KEY]: { patterns: ["test"] } } : {})]);
  };

  it("keeps a fact visible when the copy it was read from is deleted and the other copy is read", async () => {
    await file(A, "files", "files/a", rendered("Loan", TEXT));
    const { fn, calls } = model(() => [LENT]);
    await run(fn);
    await file(A, "files", "files/b", rendered("Copy", TEXT));
    await run(fn);
    expect(calls).toHaveLength(1);
    expect(await visible()).toEqual([LENT.fact]);
    await storage.engine().query("UPDATE pages SET deleted_at = now() WHERE slug = 'files/a'");
    await run(fn);
    expect(calls).toHaveLength(2);
    expect(await visible()).toEqual([LENT.fact]);
  });

  it("reads a copy when the file read in its place is held, whether it was held before or after the copy came", async () => {
    await file(A, "files", "files/a", rendered("Loan", TEXT));
    await file(A, "files", "files/z", rendered("Price list", `${TEXT} Other.`));
    const { fn, calls } = model((user) => [{ ...LENT, fact: user.includes("Other.") ? "Acme Example sells steel." : LENT.fact }]);
    await run(fn);
    await file(A, "files", "files/b", rendered("Copy", TEXT));
    await run(fn);
    expect(calls).toHaveLength(2);
    await setHold("files/a", true);
    await setHold("files/z", true);
    await file(A, "files", "files/y", rendered("Copy of prices", `${TEXT} Other.`));
    expect(await visible()).toEqual([]);
    await run(fn);
    expect(calls).toHaveLength(4);
    expect((await visible()).sort()).toEqual([LENT.fact, "Acme Example sells steel."]);
  });

  it("finds a copy among many longer files with the same ending", async () => {
    for (let i = 0; i < 21; i++) await file(A, "files", `files/a-${String(i).padStart(2, "0")}`, rendered("Loan", `Guarantor ${i} is Gamma Example.\n\n${TEXT}`));
    await file(A, "files", "files/m", rendered("Loan", TEXT));
    const { fn, calls } = model();
    await run(fn);
    expect(calls).toHaveLength(22);
    await file(A, "files", "files/n", rendered("Copy", TEXT));
    await run(fn);
    expect(calls).toHaveLength(22);
  });

  it("records a failed look for a copy as that page's error, reads the others, and asks again next run", async () => {
    const e = storage.engine();
    await file(A, "files", "files/scan", rendered("A scan with a long enough name", ""));
    await file(A, "files", "files/loan", rendered("Loan", TEXT));
    await e.query("UPDATE pages SET updated_at = now() + interval '1 hour' WHERE slug = 'files/scan'");
    await e.query("ALTER TABLE facts_backfill_scans ADD CONSTRAINT test_refuse_scan CHECK (slug <> 'files/scan')");
    const { fn, calls } = model();
    const r = await run(fn);
    expect(calls).toHaveLength(1);
    expect(r.errors.map((x) => x.slug)).toEqual(["files/scan"]);
    expect(r.accounts[0]).toMatchObject({ pagesConsidered: 2, pagesProcessed: 1 });
    await e.query("ALTER TABLE facts_backfill_scans DROP CONSTRAINT test_refuse_scan");
    expect((await run(fn)).accounts[0]).toMatchObject({ pagesProcessed: 1, zeroYieldRecorded: 1 });
    expect(calls).toHaveLength(1);
  });

  it("does not take a file held while it is being read for read, and reads it once it is released", async () => {
    await file(A, "files", "files/a", rendered("Loan", TEXT));
    let holdNow = true;
    const { fn, calls } = model(() => [LENT]);
    const holding: SonnetFn = async (input) => {
      if (holdNow) await setHold("files/a", true);
      return fn(input);
    };
    const r = await run(holding);
    expect(calls).toHaveLength(1);
    expect(r.accounts[0]).toMatchObject({ pagesConsidered: 1, pagesProcessed: 0, zeroYieldRecorded: 0, factsWritten: 0 });
    expect(r.errors).toEqual([]);
    holdNow = false;
    await setHold("files/a", false);
    await run(holding);
    expect(calls).toHaveLength(2);
    expect(await visible()).toEqual([LENT.fact]);
  });

  it("takes a longer file with the same ending for no copy", async () => {
    await file(A, "files", "files/a", rendered("Loan", `Gamma Example guarantees it.\n\n${TEXT}`));
    const { fn, calls } = model();
    await run(fn);
    await file(A, "files", "files/b", rendered("Loan", TEXT));
    await run(fn);
    expect(calls).toHaveLength(2);
  });

  it("never settles one account's file by what another account read", async () => {
    await account(B, "files2");
    await file(A, "files", "files/a", rendered("Loan", TEXT));
    await file(B, "files2", "files2/b", rendered("Loan", TEXT));
    const { fn, calls } = model();
    await run(fn);
    expect(calls).toHaveLength(2);
    // Two accounts into one source: still each its own.
    const C = "00000000-0000-4000-8000-00000000000c";
    await account(C, "files");
    await file(C, "files", "files/c", rendered("Loan", TEXT));
    await run(fn);
    expect(calls).toHaveLength(3);
  });

  it("does not pay again for a document read before documents had their own prompt, nor for its copy", async () => {
    await file(A, "files", "files/a", rendered("Loan", TEXT));
    await storage.engine().query(
      `INSERT INTO facts_backfill_scans (source_id, slug, content_hash, extractor_version, outcome, facts_skipped, model_id)
       SELECT source_id, slug, content_hash, '2', 'extracted', 0, 'm' FROM pages WHERE slug = 'files/a'`);
    await file(A, "files", "files/b", rendered("Copy", TEXT));
    const { fn, calls } = model();
    await run(fn);
    expect(calls).toHaveLength(0);
  });

  it("does not pay again when only the name or the modified date of a file changed", async () => {
    await file(A, "files", "files/a", rendered("Loan", TEXT));
    const { fn, calls } = model(() => [{ fact: "Acme Example lent Beta Example 10,000 euros.", entity: "Acme Example" }]);
    await run(fn);
    await file(A, "files", "files/a", rendered("Loan, renamed", TEXT, { modified: "2026-05-05T00:00:00Z" }), { modified: "2026-05-05T00:00:00.000Z" });
    await run(fn);
    expect(calls).toHaveLength(1);
    expect(await facts()).toHaveLength(1);
  });

  it("sends a document its own prompt, its title and its modified date, for both providers", async () => {
    await file(A, "files", "files/g", rendered("Loan G", `${TEXT} G.`), { modified: "2024-02-03T23:00:00.000Z" });
    await file(A, "files", "files/o", rendered("Loan O", `${TEXT} O.`, { service: "onedrive" }), { modified: "2023-02-03T01:00:00.000Z", service: "onedrive" });
    const { fn, calls } = model();
    await run(fn);
    const sent = [...calls].sort((a, b) => a.user.localeCompare(b.user));
    expect(sent.map((c) => c.system)).toEqual([DOCUMENT_EXTRACTOR_SYSTEM, DOCUMENT_EXTRACTOR_SYSTEM]);
    expect(sent[0]!.user).toStartWith("Observation date: 2023-02-03 ");
    expect(sent[1]!.user).toStartWith("Observation date: 2024-02-03 ");
    expect(sent[1]!.user).toContain("<data>\nTitle: Loan G\n\nAcme Example lends");
    expect(sent[1]!.user).not.toContain("Google Drive");
    expect(sent[1]!.user).not.toContain("https://");
  });

  it("stores a claim two documents state in the same words once, and keeps claims that only look alike", async () => {
    await file(A, "files", "files/a", rendered("Loan", `${TEXT} First.`));
    await file(A, "files", "files/b", rendered("Loan, saved again", `${TEXT} Second.`));
    const same = { fact: "Acme Example lent Beta Example 10,000 euros.", entity: "Acme Example" };
    const { fn, calls } = model((user) => [same, user.includes("First.")
      ? { fact: "Acme Example insures household contents with Gamma Example.", entity: "Acme Example" }
      : { fact: "Acme Example insures its liability with Gamma Example.", entity: "Acme Example" }]);
    await run(fn);
    expect(calls).toHaveLength(2);
    expect((await facts()).map((f) => f.fact).sort()).toEqual([
      "Acme Example insures household contents with Gamma Example.",
      "Acme Example insures its liability with Gamma Example.",
      same.fact,
    ]);
  });

  it("files the owner's name under the owner's page, and changes no name in a source another person holds", async () => {
    const e = storage.engine();
    process.env["MEMRAIN_OWNER_NAMES"] = "Zoe Example-Stone";
    process.env["MEMRAIN_OWNER_ENTITY"] = "people/zoe-e";
    try {
      await e.query(`INSERT INTO members (id, display_name, email, status) VALUES ('zoe', 'Zoe Example-Stone', 'zoe@example.test', 'enabled'), ('max', 'Max Sample', 'max@example.test', 'enabled')`);
      await e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('files2', 'max', 'drive')`);
      await e.query(`INSERT INTO config (key, value) VALUES ($1, 'zoe')`, [OWNER_MEMBER_KEY]);
      await account(B, "files2", "max");
      await file(A, "files", "files/a", rendered("Loan", TEXT));
      await file(B, "files2", "files2/b", rendered("Loan", TEXT));
      const { fn } = model(() => [
        { fact: "Example-Stone Zoe lent Beta Example 10,000 euros.", entity: "EXAMPLE-STONE Zoë" },
        { fact: "Max Sample witnessed the loan.", entity: "Sample, Max" },
      ]);
      expect((await run(fn)).errors).toEqual([]);
      const rows = (await e.query<{ source_id: string; entity_slug: string }>("SELECT source_id, entity_slug FROM entity_facts ORDER BY source_id, id")).rows;
      expect(rows.filter((r) => r.source_id === "files").map((r) => r.entity_slug)).toEqual(["people/zoe-e", "sample-max"]);
      expect(rows.filter((r) => r.source_id === "files2").map((r) => r.entity_slug)).toEqual(["example-stone-zoe", "sample-max"]);
    } finally {
      for (const k of ["MEMRAIN_OWNER_NAMES", "MEMRAIN_OWNER_ENTITY"]) delete process.env[k];
    }
  });
});

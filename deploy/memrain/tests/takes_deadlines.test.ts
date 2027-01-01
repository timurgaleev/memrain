/**
 * Deadlines of predictions: read from the claim's own words, saved when a
 * prediction is found, and used by the list. With it, what else is saved with
 * a proposal: whose claim it is, and that a claim turned down stays so.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { listTakes } from "../src/core/synthesis/reads.ts";
import { parseStatedHorizon } from "../src/core/synthesis/take-horizon.ts";
import { syncTakesFromFence } from "../src/core/synthesis/takes-canon.ts";
import { gradeTakesPhase, proposeTakesPhase } from "../src/core/synthesis/takes.ts";

describe("the deadline a claim states", () => {
  const cases: Array<[string, string | null, string | null]> = [
    ["Acme will reach $5M ARR by the end of 2024", "2023-02-01", "2024-12-31"],
    ["Acme will reach $5M ARR by end of 2024", null, "2024-12-31"],
    ["Dune will ship its API by Q3 2024", "2023-01-15", "2024-09-30"],
    ["Dune will ship its API by the end of Q1 2025", null, "2025-03-31"],
    ["Fernhill will hire 40 people by March 2025", null, "2025-03-31"],
    ["Fernhill will hire 40 people by the end of March 2025", null, "2025-03-31"],
    ["Fernhill will hire 40 people by February 2024", null, "2024-02-29"],
    ["Gale will be acquired before 2025", null, "2024-12-31"],
    ["Gale will be profitable by 2026", null, "2026-12-31"],
    ["Bluefin will open a Berlin office within 18 months", "2023-02-10", "2024-08-10"],
    ["Bluefin will open a Berlin office within 1 month", "2024-01-31", "2024-02-29"],
    ["Bluefin will open a Berlin office within 18 months", null, null],
    ["Cobalt has the strongest team in its market", "2023-03-01", null],
    ["Hollow will raise by Q2 2024 and list before 2026", null, null],
    // An exact day is the deadline itself, and a year that runs on is never read as the end of that year.
    ["Basil will flower by 2027-03-15.", null, "2027-03-15"],
    ["Mint will flower before 2027-03-15.", null, "2027-03-14"],
    ["Sage will flower before 2027-01-01", null, "2026-12-31"],
    ["Dill will flower by 2027-02-30", null, null],
    ["Dill will flower by 2027-02-30 or by 2028", null, null],
    ["Fern will flower by 2027/03/15", null, null],
    ["Fern will flower before 2027.03.15", null, null],
    ["Fern will flower by the end of 2027-03", null, null],
    ["Moss will win before 2027-28", null, null],
    ["Moss will win by 2027 Q1", null, null],
    ["Moss, runner-up of 2024-25, will win by 2027", null, "2027-12-31"],
    // Before the claim was made, half of it unread, or at a time of day that can be another day: none.
    ["Ivy will climb by 2025", "2026-03-01", null],
    ["Ivy will climb by 2026", "2026-03", "2026-12-31"],
    ["Rue will flower by 2028 and by June", null, null],
    ["Rue will flower by June", null, null],
    ["Yew will fall by 2027-01-01T04:30:00+09:00", null, null],
    ["Yew will fall by 2027-01-01 04:30", null, null],
  ];
  for (const [claim, since, want] of cases) it(`${claim} (since ${since ?? "unknown"})`, () => expect(parseStatedHorizon(claim, since)).toBe(want));
});

for (const kind of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`deadlines and proposals ${kind.name}`, () => {
  let db: Awaited<ReturnType<typeof kind.open>>;
  const engine = () => db.storage.engine();
  beforeAll(async () => { db = await kind.open(); });
  afterAll(async () => { await db.close(); });
  beforeEach(async () => {
    await engine().query("DELETE FROM synth_take_grades");
    await engine().query("DELETE FROM synth_takes");
    await engine().query("DELETE FROM chunks");
    await engine().query("DELETE FROM documents");
  });
  const note = async (text: string) => {
    await engine().query(`INSERT INTO documents (id, source_path, source_id, effective_date) VALUES ('d1', '/vault/d1.md', 'default', '2026-03-10') ON CONFLICT (id) DO NOTHING`);
    await engine().query("DELETE FROM chunks");
    await engine().query("INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('c1', 'd1', 0, $1)", [text.repeat(600)]);
  };
  const propose = (claims: object[]) => proposeTakesPhase(engine(), { llmFn: async () => ({ text: JSON.stringify(claims), modelId: "fake" }) });
  const rows = async () => (await engine().query("SELECT claim_text, holder, status, active, since_date, until_date FROM synth_takes ORDER BY claim_text, id")).rows as Array<Record<string, unknown>>;

  it("saves whose claim it is, when it was made and its deadline", async () => {
    await note("a");
    await propose([
      { claim_text: "A Berlin office opens within 6 months", kind: "prediction", weight: 0.7, holder: "people/ada-example" },
      { claim_text: "B will win", kind: "prediction", weight: 0.7, holder: "World" },
      { claim_text: "C will win", kind: "prediction", weight: 0.7, holder: "Ada Example" },
      { claim_text: "D will win", kind: "prediction", weight: 0.7, holder: "someone" },
      { claim_text: "E will win", kind: "prediction", weight: 0.7 },
    ]);
    const all = await rows();
    expect(all.map((r) => r.holder)).toEqual(["people/ada-example", "world", "brain", "brain", "brain"]);
    expect(all[0]).toMatchObject({ since_date: "2026-03-10", until_date: "2026-09-10" });
    expect(all[1]).toMatchObject({ since_date: "2026-03-10", until_date: null });
  });

  it("never proposes again what was turned down, and does not read the same text twice", async () => {
    await note("a");
    await propose([{ claim_text: "Prices will double.", kind: "prediction", weight: 0.7 }]);
    await engine().query("UPDATE synth_takes SET status = 'rejected'");
    await note("b");
    expect((await propose([{ claim_text: "prices  will double", kind: "prediction", weight: 0.7 }])).takesQueued).toBe(0);
    expect((await rows()).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect((await propose([])).documentsScanned).toBe(0);
  });

  it("takes the deadline of a page's row from the table, else from the claim", async () => {
    await engine().query("INSERT INTO pages (slug, type, markdown_body, content_hash, source_id) VALUES ('notes/deadlines', 'note', '', 'h', 'default') ON CONFLICT DO NOTHING");
    await syncTakesFromFence(engine(), "notes/deadlines", [
      "<!--- memrain:takes:begin -->", "| # | claim | kind | who | weight | since | source |", "|---|---|---|---|---|---|---|",
      "| 1 | F wins by 2027 | prediction | brain | 0.7 | 2026-01-01 → 2026-06-30 | |",
      "| 2 | G wins by 2027 | prediction | brain | 0.7 | 2026-01-01 | |", "<!--- memrain:takes:end -->",
    ].join("\n"));
    expect((await rows()).map((r) => r.until_date)).toEqual(["2026-06-30", "2027-12-31"]);
  });

  it("lists predictions by deadline, and judges none before its day", async () => {
    await note("a");
    for (const [key, until, quality] of [["ahead", "2999-01", null], ["passed", "2020-05-01", null], ["none", null, null], ["unclear", "soon", null], ["known", "2020-05-01", "correct"]] as const) {
      await engine().query(
        `INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, kind, model_id, until_date, resolved_quality, resolved_outcome, resolved_at, generated_at)
         VALUES ($1, 'd1', 'h', 'v', $1, 'prediction', 'm', $2, $3::text, $3::text = 'correct', CASE WHEN $3::text IS NOT NULL THEN now() END, now() - interval '400 days')`, [key, until, quality]);
    }
    const keys = async (state?: "open" | "overdue" | "undated" | "resolved") => (await listTakes(engine(), { ...(state ? { state } : {}), sourceIds: ["default"] })).map((t) => t.take_key).sort();
    expect(await keys("open")).toEqual(["ahead"]);
    expect(await keys("overdue")).toEqual(["passed"]);
    expect(await keys("undated")).toEqual(["none", "unclear"]);
    expect(await keys("resolved")).toEqual(["known"]);
    expect(await keys()).toHaveLength(5);
    const asked: string[] = [];
    await gradeTakesPhase(engine(), { evidenceFn: async (claim) => { asked.push(claim); return "e"; }, llmFn: async () => ({ text: '{"verdict":"correct","confidence":0.5,"reasoning":"r"}', modelId: "fake" }) });
    expect(asked.sort()).toEqual(["none", "passed", "unclear"]);
  });
});

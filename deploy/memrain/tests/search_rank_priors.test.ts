/**
 * Rank priors: an organization query moves person pages below company pages,
 * a quote request prefers the document over the speaker's profile, and a
 * "when" question prefers dated rows. A set with nothing to prefer, or a
 * query that names or asks for a person, is left alone.
 *
 * Value: protects=company and dated answers are not buried under profiles and undated notes; fails_when=a prior
 * fires without a competitor of the preferred kind, demotes the person the query names, or fails to fire on an
 * org, quote or temporal query
 */
import { describe, expect, it } from "bun:test";
import { PERSON_PRIOR, UNDATED_PRIOR, rankPriorFactors } from "../src/core/search/rank-priors.ts";
import { runPostFusionStages } from "../src/core/search/stages/pipeline.ts";

const row = (sourcePath: string, extra: Record<string, unknown> = {}) => ({ payload: { sourcePath, title: null, ...extra } });

describe("rankPriorFactors", () => {
  const person = row("people/jane-doe.md", { title: "Jane Doe" });
  const company = row("companies/acme.md", { title: "Acme" });
  const meeting = row("meetings/acme-sync.md");

  it("demotes person pages on an organization query that has a company competitor", () => {
    expect(rankPriorFactors([person, company], "which vendor sells the billing software")).toEqual([PERSON_PRIOR, 1]);
    // No company page: nothing to prefer.
    expect(rankPriorFactors([person, meeting], "which vendor sells the billing software")).toEqual([1, 1]);
    // The query asks for a person, or names the listed one.
    expect(rankPriorFactors([person, company], "who runs the billing software vendor")).toEqual([1, 1]);
    expect(rankPriorFactors([person, company], "Jane billing software company")).toEqual([1, 1]);
  });

  it("reads the kind from a folder below the root and from a source-scoped mirror", () => {
    // Value: protects=an untyped person page under a prefix is still a person page; fails_when=the kind is taken
    // from the first path segment only (memory/, the source id)
    const nested = row("memory/people/jane-doe.md");
    const scopedCompany = row("page://team-a/companies/acme");
    expect(rankPriorFactors([nested, scopedCompany], "which vendor sells the billing software")).toEqual([PERSON_PRIOR, 1]);
  });

  it("prefers the document holding a quote over the speaker's profile", () => {
    expect(rankPriorFactors([person, meeting], "what was said about the renewal")).toEqual([PERSON_PRIOR, 1]);
  });

  it("prefers dated rows on a when-question only when both kinds are present", () => {
    const dated = row("notes/launch.md", { effective_date: "2026-01-02", effective_date_source: "date" });
    const undated = row("notes/misc.md", { effective_date: "2026-01-02", effective_date_source: "fallback" });
    expect(rankPriorFactors([dated, undated], "when did the launch happen")).toEqual([1, UNDATED_PRIOR]);
    expect(rankPriorFactors([undated, undated], "when did the launch happen")).toEqual([1, 1]);
    expect(rankPriorFactors([dated, undated], "launch notes")).toEqual([1, 1]);
  });

  it("runs as a ranking stage before the re-sort", async () => {
    const hits = [
      { chunkId: "p", documentId: "p", score: 1.0, payload: person.payload },
      { chunkId: "c", documentId: "c", score: 0.9, payload: company.payload },
    ];
    const out = await runPostFusionStages(hits as never, {
      engine: { query: async () => ({ rows: [] }) } as never,
      query: "which vendor sells the billing software",
      intent: "general" as never,
      opts: {},
      detailResolved: undefined,
      suggestions: { taxonomy: null } as never,
      k: 10,
      structural: false,
      graphFloorRatio: undefined,
      graphSignalsOn: false,
      backlinkBoostOn: false,
      rerankWanted: false,
      explainAcc: null,
    });
    expect(out.map((h) => h.chunkId)).toEqual(["c", "p"]);
  });
});

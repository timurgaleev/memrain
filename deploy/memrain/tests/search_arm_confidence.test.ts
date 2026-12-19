import { describe, expect, it } from "bun:test";
import { downweightKeywordArm, keywordMargin } from "../src/core/search/arm-confidence.ts";

describe("keywordMargin", () => {
  it("is 0 for an empty arm and 1 for a single page", () => {
    expect(keywordMargin([])).toBe(0);
    expect(keywordMargin([{ documentId: "a", score: 0.3 }, { documentId: "a", score: 0.1 }])).toBe(1);
  });
  it("compares the best score of the top two distinct pages", () => {
    expect(keywordMargin([{ documentId: "a", score: 0.2 }, { documentId: "b", score: 0.2 }])).toBe(0.5);
    expect(
      keywordMargin([
        { documentId: "a", score: 0.3 },
        { documentId: "a", score: 0.29 },
        { documentId: "b", score: 0.1 },
      ]),
    ).toBeCloseTo(0.75, 10);
  });
});

describe("downweightKeywordArm", () => {
  const tied = [{ documentId: "a", score: 0.2 }, { documentId: "b", score: 0.2 }];
  it("fires only for an unsure arm with a vector arm to defer to", () => {
    expect(downweightKeywordArm({ keywordRows: tied, vectorVoted: true, relationalVoted: false })).toBe(true);
    expect(downweightKeywordArm({ keywordRows: tied, vectorVoted: false, relationalVoted: false })).toBe(false);
    expect(downweightKeywordArm({ keywordRows: tied, vectorVoted: true, relationalVoted: true })).toBe(false);
    expect(
      downweightKeywordArm({
        keywordRows: [{ documentId: "a", score: 0.9 }, { documentId: "b", score: 0.1 }],
        vectorVoted: true,
        relationalVoted: false,
      }),
    ).toBe(false);
  });
});

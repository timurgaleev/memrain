import { expect, test } from "bun:test";
import { modelName } from "../admin/src/lib/model-name.ts";

test("a model id reads as a name, without region, vendor, date or revision", () => {
  expect(modelName("eu.anthropic.claude-haiku-5-5")).toBe("Claude Haiku 5.5");
  expect(modelName("anthropic.claude-haiku-5-5-20260101-v1:0")).toBe("Claude Haiku 5.5");
  expect(modelName("amazon.titan-embed-text-v2:0")).toBe("Titan Embed Text v2");
  expect(modelName("amazon.rerank-v1:0")).toBe("Rerank");
  expect(modelName("m-small")).toBe("M Small");
  expect(modelName("")).toBe("");
});

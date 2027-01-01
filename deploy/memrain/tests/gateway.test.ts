/**
 * LLM gateway: per-process inflight concurrency cap + availability probe.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { generationFields, isLlmAvailable, responseText, withInflightCap } from "../src/core/llm/gateway.ts";

afterEach(() => delete process.env.MEMRAIN_LLM_MAX_INFLIGHT);

describe("withInflightCap", () => {
  it("caps peak concurrency at MEMRAIN_LLM_MAX_INFLIGHT", async () => {
    process.env.MEMRAIN_LLM_MAX_INFLIGHT = "4";
    let peak = 0;
    let active = 0;
    const fake = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
    };
    await Promise.all(Array.from({ length: 12 }, () => withInflightCap(fake)));
    expect(peak).toBeLessThanOrEqual(4);
    expect(peak).toBeGreaterThan(0);
  });

  it("runs all queued work to completion", async () => {
    process.env.MEMRAIN_LLM_MAX_INFLIGHT = "2";
    let done = 0;
    await Promise.all(
      Array.from({ length: 6 }, () =>
        withInflightCap(async () => {
          await new Promise((r) => setTimeout(r, 1));
          done++;
        }),
      ),
    );
    expect(done).toBe(6);
  });
});

describe("isLlmAvailable", () => {
  it("is true when a region/profile/key is present", () => {
    const prev = process.env.AWS_REGION;
    process.env.AWS_REGION = "eu-west-1";
    expect(isLlmAvailable()).toBe(true);
    if (prev === undefined) delete process.env.AWS_REGION;
    else process.env.AWS_REGION = prev;
  });
});

describe("generationFields", () => {
  it("keeps the caller's temperature on pre-5 models", () => {
    expect(generationFields("eu.anthropic.claude-haiku-4-5-20251001-v1:0", 64, 0.3)).toEqual({
      inferenceConfig: { maxTokens: 64, temperature: 0.3 },
    });
  });

  it("drops temperature and turns thinking off on Haiku 5.5", () => {
    expect(generationFields("eu.anthropic.claude-haiku-5-5", 64, 0)).toEqual({
      inferenceConfig: { maxTokens: 64 },
      additionalModelRequestFields: { thinking: { type: "disabled" } },
    });
  });

  it("uses between_tools on Sonnet 5.5, which rejects disabled", () => {
    expect(generationFields("eu.anthropic.claude-sonnet-5-5", 64, 0).additionalModelRequestFields).toEqual({
      thinking: { type: "between_tools" },
    });
  });

  it("asks Opus 5.5, which cannot turn thinking off, for low effort", () => {
    // Its thinking counts against maxTokens; at the default (medium) effort it
    // can spend a short structured-output cap before the answer starts.
    expect(generationFields("eu.anthropic.claude-opus-5-5", 64, 0)).toEqual({
      inferenceConfig: { maxTokens: 64 },
      additionalModelRequestFields: { output_config: { effort: "low" } },
    });
  });

  it("leaves thinking at the model default on Fable, which takes neither switch here", () => {
    expect(generationFields("eu.anthropic.claude-fable-5-2", 64, 0)).toEqual({ inferenceConfig: { maxTokens: 64 } });
  });

  it("asks the 5.6 models for low effort only, as they refuse disabled and between_tools", () => {
    for (const model of ["global.anthropic.claude-opus-5-6", "global.anthropic.claude-sonnet-5-6"]) {
      expect(generationFields(model, 64, 0)).toEqual({
        inferenceConfig: { maxTokens: 64 },
        additionalModelRequestFields: { output_config: { effort: "low" } },
      });
    }
  });
});

describe("responseText", () => {
  it("skips a leading reasoning block", () => {
    expect(responseText([{}, { text: "answer" }])).toBe("answer");
  });

  it("is undefined when there is no text block", () => {
    expect(responseText(undefined)).toBeUndefined();
    expect(responseText([{}])).toBeUndefined();
  });
});

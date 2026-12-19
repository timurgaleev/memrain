/**
 * LoCoMo -> LongMemEval conversion: the converted file must parse with the
 * LongMemEval loader, gold sessions come from the evidence dialog ids, the
 * adversarial category is skipped, and the sealed conversations stay out of a
 * development conversion.
 *
 * Value: protects=a LoCoMo run scores the right evidence sessions and never reads the holdout by accident;
 * fails_when=evidence maps to the wrong session, category 5 leaks in, a sealed conversation converts without
 * --custodian, or the output stops parsing as a LongMemEval dataset
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { convertLocomo, locomoDate, type LocomoSample } from "../src/eval/longmemeval/locomo.ts";
import { parseDataset } from "../src/eval/longmemeval/dataset.ts";
import { runEvalLocomo, runEvalLongMemEval } from "../src/commands/eval-longmemeval.ts";

function sample(id: string): LocomoSample {
  return {
    sample_id: id,
    conversation: {
      speaker_a: "Audrey",
      speaker_b: "Ben",
      session_1_date_time: "1:10 pm on 27 March, 2023",
      session_1: [
        { speaker: "Audrey", dia_id: "D1:1", text: "I adopted a beagle named Max." },
        { speaker: "Ben", dia_id: "D1:2", text: "Lovely!", blip_caption: "a photo of a beagle" },
      ],
      session_2_date_time: "9:05 am on 2 April, 2023",
      session_2: [{ speaker: "Audrey", dia_id: "D2:1", text: "Max chewed my shoes." }],
    },
    qa: [
      { question: "What breed is Max?", answer: "beagle", evidence: ["D1:1"], category: 4 },
      { question: "What did Max chew after the adoption?", answer: "shoes", evidence: ["D1:1", "D2:1"], category: 1 },
      { question: "What is Ben's cat called?", evidence: [], category: 5 },
      { question: "Unanswerable", answer: "x", evidence: ["D9:1"], category: 2 },
    ],
  };
}

describe("convertLocomo", () => {
  it("maps evidence dialog ids to sessions and skips adversarial and evidence-less QAs", () => {
    const r = convertLocomo([sample("conv-1")], ["conv-1"]);
    expect(r.questions.map((q) => q.question_id)).toEqual(["conv-1_q0", "conv-1_q1"]);
    expect(r.questions[0]!.answer_session_ids).toEqual(["conv-1_s1"]);
    expect(r.questions[1]!.answer_session_ids).toEqual(["conv-1_s1", "conv-1_s2"]);
    expect(r.questions[1]!.question_type).toBe("multi-hop");
    expect(r.questions[0]!.question_date).toBe("2023/04/02 (Sun) 09:05");
    expect(r.questions[0]!.haystack_sessions[0]![1]!.content).toBe("Lovely! [shares a photo of a beagle]");
    expect(r.skipped["conv-1"]).toEqual({ adversarial: 1, no_evidence: 1 });
    const parsed = parseDataset(JSON.stringify(r.questions));
    expect(parsed[0]!.sessions[0]!.turns[0]!.role).toBe("Audrey");
    expect(parsed[1]!.sessions.map((s) => s.id)).toEqual(["conv-1_s1", "conv-1_s2"]);
  });

  it("refuses a sealed conversation unless the run is a custodian run", () => {
    expect(() => convertLocomo([sample("conv-26")], ["conv-26"])).toThrow(/sealed/);
    expect(convertLocomo([sample("conv-26")], ["conv-26"], { custodian: true }).questions.length).toBe(2);
    expect(() => convertLocomo([sample("conv-1")], [])).toThrow(/explicit/);
    expect(() => convertLocomo([sample("conv-1")], ["conv-2"])).toThrow(/not in the input/);
  });

  it("reads LoCoMo dates into the LongMemEval format", () => {
    expect(locomoDate("1:10 pm on 27 March, 2023")).toBe("2023/03/27 (Mon) 13:10");
    expect(locomoDate("12:00 am on 1 January, 2024")).toBe("2024/01/01 (Mon) 00:00");
    expect(() => locomoDate("yesterday")).toThrow(/unrecognized/);
  });
});

describe("eval locomo (command)", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "memrain-locomo-")); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it("writes a file the LongMemEval loader reads", () => {
    writeFileSync(join(dir, "in.json"), JSON.stringify([sample("conv-1")]));
    const out = join(dir, "out.json");
    expect(runEvalLocomo({ in: join(dir, "in.json"), out, conversations: "conv-1" })).toBe(0);
    expect(parseDataset(readFileSync(out, "utf8")).length).toBe(2);
    expect(runEvalLocomo({ in: join(dir, "in.json"), out })).toBe(2);
  });

  it("eval longmemeval --dataset prices the converted file in a dry run, naming it by file name", async () => {
    writeFileSync(join(dir, "in.json"), JSON.stringify([sample("conv-1")]));
    const out = join(dir, "locomo-dev.json");
    runEvalLocomo({ in: join(dir, "in.json"), out, conversations: "conv-1" });
    const logged: string[] = [];
    const orig = console.log;
    console.log = (line: string) => { logged.push(line); };
    try {
      expect(await runEvalLongMemEval({ datasetPath: out, dryRun: true, retrievalOnly: true })).toBe(0);
    } finally {
      console.log = orig;
    }
    const estimate = JSON.parse(logged.join("\n")) as { dataset: { url: string; sha256: string }; questions: number };
    expect(estimate.dataset.url).toBe("file:locomo-dev.json");
    expect(estimate.dataset.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(estimate.questions).toBe(2);
  });
});

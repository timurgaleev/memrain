/**
 * The Bedrock batch lane (core/llm/batch/lane.ts) against a real ledger and an
 * in-memory S3 and Bedrock: capture, submit under the daily cap at the batch
 * rate, pickup, replay; the refusals when the lane is asked for but cannot run.
 * Value: protects=the money path of batch backfills (held before send, booked once at half price, inside the
 * daily cap) and that a misconfigured lane spends nothing; fails_when=a batch goes out over the cap or unheld, is
 * booked at the full rate or twice, its S3 files stay, an unanswered request is lost, fewer than the minimum are
 * sent, or a missing role/bucket falls back to full-price calls; why_new=new paid path; seam=BatchTransport, SonnetFn
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { runAsPath } from "../src/core/budget.ts";
import { BATCH_MIN_RECORDS, BatchLane, BatchQueued, batchLaneConfig, openBatchLane } from "../src/core/llm/batch/lane.ts";
import type { BatchTransport, CreateJobRequest } from "../src/core/llm/batch/aws.ts";
import type { SonnetCallInput, SonnetFn } from "../src/core/llm/sonnet.ts";
import { conversationFactsBackfillPhase } from "../src/core/cycle/conversation-facts-backfill.ts";

const SONNET = "eu.anthropic.claude-sonnet-5-5";
// A placeholder account id, built so no 12-digit literal sits in the file.
const ACCT = "1".repeat(12);
const ENV = { MEMRAIN_BEDROCK_BATCH_ROLE_ARN: `arn:aws:iam::${ACCT}:role/test-batch`, MEMRAIN_BEDROCK_BATCH_BUCKET: "test-bucket" };
const SET = ["MEMRAIN_DAILY_BUDGET_USD", "MEMRAIN_BEDROCK_BATCH", "MEMRAIN_BEDROCK_BATCH_ROLE_ARN", "MEMRAIN_BEDROCK_BATCH_BUCKET"];

class FakeAws implements BatchTransport {
  objects = new Map<string, string>();
  jobs: CreateJobRequest[] = [];
  status = "InProgress";
  async putObject(bucket: string, key: string, body: string) { this.objects.set(`${bucket}/${key}`, body); }
  async getObject(bucket: string, key: string) { return this.objects.get(`${bucket}/${key}`) ?? null; }
  async deleteObject(bucket: string, key: string) { this.objects.delete(`${bucket}/${key}`); }
  async createJob(req: CreateJobRequest) {
    if (!this.jobs.some((j) => j.clientRequestToken === req.clientRequestToken)) this.jobs.push(req);
    return { jobArn: `arn:aws:bedrock:eu-west-1:${ACCT}:model-invocation-job/abc123def45${this.jobs.length}` };
  }
  stopped: string[] = [];
  async getJob() { return { status: this.status }; }
  async stopJob(jobId: string) { this.stopped.push(jobId); }
  /** Answer every record of the last job but the ones in `skip`. */
  answer(skip: Set<string> = new Set()) {
    const job = this.jobs[this.jobs.length - 1]!;
    const inKey = job.inputS3Uri.replace("s3://", "");
    const lines = this.objects.get(inKey)!.trim().split("\n").map((l) => JSON.parse(l) as { recordId: string; modelInput: { messages: Array<{ content: Array<{ text: string }> }> } });
    const out = lines.filter((l) => !skip.has(l.recordId)).map((l) => JSON.stringify({
      recordId: l.recordId,
      modelInput: l.modelInput,
      modelOutput: {
        output: { message: { role: "assistant", content: [{ text: `answer to ${l.modelInput.messages[0]!.content[0]!.text}` }] } },
        stopReason: "end_turn",
        usage: { inputTokens: 1000, outputTokens: 100 },
      },
    }));
    const id = `abc123def45${this.jobs.length}`;
    this.objects.set(`${job.outputS3Uri.replace("s3://", "")}${id}/input.jsonl.out`, out.join("\n"));
    this.objects.set(`${job.outputS3Uri.replace("s3://", "")}${id}/manifest.json.out`, "{}");
  }
}

let tmp: string | null = null;
let storage: Storage;
async function openStorage(): Promise<Storage> {
  tmp = mkdtempSync(join(tmpdir(), "memrain-batch-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  return storage;
}
afterEach(async () => {
  for (const k of SET) delete process.env[k];
  if (tmp) {
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
    tmp = null;
  }
});

const req = (i: number): SonnetCallInput => ({ system: "extract facts", user: `window ${i}`, maxTokens: 400 });

describe("batch lane config", () => {
  it("refuses with the reason when the role, bucket or prefix is missing or wrong", () => {
    expect(batchLaneConfig({}).ok).toBe(false);
    expect(batchLaneConfig({ MEMRAIN_BEDROCK_BATCH_BUCKET: "b-1" })).toEqual({ ok: false, reason: expect.stringContaining("MEMRAIN_BEDROCK_BATCH_ROLE_ARN is unset") });
    expect(batchLaneConfig({ ...ENV, MEMRAIN_BEDROCK_BATCH_ROLE_ARN: "role/x" })).toEqual({ ok: false, reason: expect.stringContaining("not an IAM role ARN") });
    expect(batchLaneConfig({ MEMRAIN_BEDROCK_BATCH_ROLE_ARN: ENV.MEMRAIN_BEDROCK_BATCH_ROLE_ARN })).toEqual({ ok: false, reason: expect.stringContaining("BUCKET is unset") });
    expect(batchLaneConfig({ ...ENV, MEMRAIN_BEDROCK_BATCH_PREFIX: "../x" }).ok).toBe(false);
    expect(batchLaneConfig({ ...ENV, MEMRAIN_BEDROCK_BATCH_PREFIX: "jobs/batch", AWS_REGION: "eu-west-1" }))
      .toEqual({ ok: true, config: { ...{ roleArn: ENV.MEMRAIN_BEDROCK_BATCH_ROLE_ARN, bucket: "test-bucket" }, prefix: "jobs/batch/", region: "eu-west-1" } });
  });

  it("the backfill asked for the lane without a role sends nothing and says why", async () => {
    await openStorage();
    let calls = 0;
    const r = await conversationFactsBackfillPhase(storage, {
      batch: true, sonnetFn: async () => { calls += 1; throw new Error("no call expected"); },
    });
    expect(r.ran).toBe(false);
    expect(r.reason).toContain("MEMRAIN_BEDROCK_BATCH_ROLE_ARN is unset");
    expect(r.errors[0]!.slug).toBe("bedrock-batch");
    expect(calls).toBe(0);
  });
});

describe("batch lane", () => {
  it("captures, holds under the daily cap, sends one job, books it once at the batch rate and replays", async () => {
    await openStorage();
    const e = storage.engine();
    process.env.MEMRAIN_DAILY_BUDGET_USD = "3";
    const aws = new FakeAws();
    const lane = await openBatchLane(e, { phase: "conversation-facts-backfill", model: SONNET, env: ENV, transport: aws }) as BatchLane;
    expect(lane).toBeInstanceOf(BatchLane);
    let syncCalls = 0;
    const base: SonnetFn = async (i) => { syncCalls += 1; return { text: `sync ${i.user}`, modelId: SONNET, usage: { inputTokens: 1, outputTokens: 1 } }; };
    const fn = lane.wrap(base, (i) => i.system === "tag slots");
    const n = BATCH_MIN_RECORDS + 20;
    await runAsPath("conversation-facts-backfill", async () => {
      for (let i = 0; i < n; i++) await expect(fn(req(i))).rejects.toBeInstanceOf(BatchQueued);
      // A follow-up call the phase needs at once runs on the normal route.
      expect((await fn({ system: "tag slots", user: "x", maxTokens: 10 })).text).toBe("sync x");
      const sub = await lane.submit(10);
      expect(sub).toEqual(expect.objectContaining({ captured: n, submitted: n, toSync: 0, refused: null, error: null }));
      // Per request: (prompt bytes + 64 framing) at $2.2/M + 400 out at $11/M, all at half rate.
      let worst = 0;
      for (let i = 0; i < n; i++) worst += ((Buffer.byteLength(`extract factswindow ${i}`) + 64) * 2.2 + 400 * 11) / 1e6 * 0.5;
      expect(sub.reservedUsd).toBeCloseTo(worst, 5);
    });
    expect(syncCalls).toBe(1);
    expect(aws.jobs).toHaveLength(1);
    expect(aws.jobs[0]).toEqual(expect.objectContaining({ modelId: SONNET, roleArn: ENV.MEMRAIN_BEDROCK_BATCH_ROLE_ARN }));
    const input = [...aws.objects.values()][0]!.trim().split("\n");
    expect(input).toHaveLength(n);
    expect(JSON.parse(input[0]!).modelInput).toEqual(expect.objectContaining({ system: [{ text: "extract facts" }] }));
    const held = (await e.query<{ cents: string; status: string }>(`SELECT estimated_cents::text AS cents, status FROM mcp_spend_reservations`)).rows;
    expect(held).toHaveLength(1);
    expect(held[0]!.status).toBe("pending");

    // In the batch: asked again, it waits and is not captured twice.
    await expect(fn(req(0))).rejects.toBeInstanceOf(BatchQueued);
    expect(lane.capturedCount).toBe(0);

    // Not ended: pickup waits.
    expect((await lane.pickup()).collected).toBe(0);
    // Ended, one record unanswered.
    aws.status = "Completed";
    aws.answer(new Set(["R0000005"]));
    const pick = await runAsPath("conversation-facts-backfill", () => lane.pickup());
    expect(pick).toEqual(expect.objectContaining({ collected: 1, unanswered: 1, errors: [] }));
    const full = (n - 1) * (1000 * 2.2 + 100 * 11) / 1e6;
    expect(pick.settledUsd).toBeCloseTo(full * 0.5, 9);
    const log = (await e.query<{ op: string; cents: string; inp: number }>(
      `SELECT operation AS op, spend_cents::text AS cents, input_tokens AS inp FROM mcp_spend_log WHERE outcome = 'ok'`)).rows;
    expect(log).toHaveLength(1);
    expect(log[0]!.op).toBe("conversation-facts-backfill:batch");
    expect(Number(log[0]!.inp)).toBe((n - 1) * 1000);
    expect((await e.query<{ status: string }>(`SELECT status FROM mcp_spend_reservations`)).rows[0]!.status).toBe("settled");
    expect(aws.objects.size).toBe(0);
    // A second pickup books nothing.
    await lane.pickup();
    expect((await e.query(`SELECT 1 FROM mcp_spend_log WHERE outcome = 'ok'`)).rows).toHaveLength(1);

    // Replay: the stored answer, at the batch rate; the unanswered one is captured again.
    const r0 = await fn(req(0));
    expect(r0.text).toBe("answer to window 0");
    expect(r0.usage).toEqual({ inputTokens: 500, outputTokens: 50 });
    await expect(fn(req(4))).rejects.toBeInstanceOf(BatchQueued);
    expect(lane.capturedCount).toBe(1);
    // Under the minimum: sent the normal way next time.
    expect((await lane.submit(10)).toSync).toBe(1);
    expect((await fn(req(4))).text).toBe("sync window 4");
  });

  it("sends nothing over the daily cap", async () => {
    await openStorage();
    process.env.MEMRAIN_DAILY_BUDGET_USD = "0.01";
    const aws = new FakeAws();
    const lane = await openBatchLane(storage.engine(), { phase: "conversation-facts-backfill", model: SONNET, env: ENV, transport: aws }) as BatchLane;
    const fn = lane.wrap(async () => { throw new Error("no sync call"); });
    for (let i = 0; i < BATCH_MIN_RECORDS; i++) await expect(fn(req(i))).rejects.toBeInstanceOf(BatchQueued);
    const sub = await runAsPath("conversation-facts-backfill", () => lane.submit(10));
    expect(sub.refused).toContain("daily budget exhausted");
    expect(sub.submitted).toBe(0);
    expect(aws.jobs).toHaveLength(0);
    expect(aws.objects.size).toBe(0);
    expect((await storage.engine().query(`SELECT 1 FROM llm_batch_jobs`)).rows).toHaveLength(0);
  });

  /** A lane with one batch of BATCH_MIN_RECORDS requests sent. */
  async function sent(): Promise<{ lane: BatchLane; aws: FakeAws }> {
    const aws = new FakeAws();
    const lane = await openBatchLane(storage.engine(), { phase: "conversation-facts-backfill", model: SONNET, env: ENV, transport: aws }) as BatchLane;
    const fn = lane.wrap(async () => { throw new Error("no sync call"); });
    for (let i = 0; i < BATCH_MIN_RECORDS; i++) await expect(fn(req(i))).rejects.toBeInstanceOf(BatchQueued);
    const sub = await runAsPath("conversation-facts-backfill", () => lane.submit(10));
    expect(sub.submitted).toBe(BATCH_MIN_RECORDS);
    return { lane, aws };
  }
  const okRows = async () => (await storage.engine().query<{ day: string }>(
    `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day FROM mcp_spend_log WHERE outcome = 'ok'`)).rows;

  it("sends nothing when the hold cannot be written under a cap", async () => {
    await openStorage();
    process.env.MEMRAIN_DAILY_BUDGET_USD = "3";
    await storage.engine().query(`ALTER TABLE mcp_spend_reservations RENAME TO mcp_spend_reservations_gone`);
    const aws = new FakeAws();
    const lane = await openBatchLane(storage.engine(), { phase: "conversation-facts-backfill", model: SONNET, env: ENV, transport: aws }) as BatchLane;
    const fn = lane.wrap(async () => { throw new Error("no sync call"); });
    for (let i = 0; i < BATCH_MIN_RECORDS; i++) await expect(fn(req(i))).rejects.toBeInstanceOf(BatchQueued);
    const sub = await runAsPath("conversation-facts-backfill", () => lane.submit(10));
    expect(sub.refused).toContain("hold could not be written");
    expect(aws.jobs).toHaveLength(0);
  });

  it("waits for a finished job's output instead of settling it at $0, and books it on the hold's day", async () => {
    await openStorage();
    process.env.MEMRAIN_DAILY_BUDGET_USD = "3";
    const { lane, aws } = await sent();
    aws.status = "Completed";
    const early = await runAsPath("conversation-facts-backfill", () => lane.pickup());
    expect(early.collected).toBe(0);
    expect(early.errors.join(" ")).toContain("not there yet");
    expect(await okRows()).toHaveLength(0);
    // The hold was taken yesterday: the cost counts there, not on the pickup day.
    await storage.engine().query(`UPDATE mcp_spend_reservations SET created_at = now() - interval '1 day'`);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    aws.answer();
    const pick = await runAsPath("conversation-facts-backfill", () => lane.pickup());
    expect(pick.collected).toBe(1);
    expect(await okRows()).toEqual([{ day: yesterday }]);
  });

  it("asks Bedrock to stop a job not ended 72 hours after it was sent, and keeps waiting for it", async () => {
    await openStorage();
    const { lane, aws } = await sent();
    await storage.engine().query(`UPDATE llm_batch_jobs SET submitted_at = now() - interval '73 hours'`);
    const pick = await lane.pickup();
    expect(aws.stopped).toHaveLength(1);
    expect(pick.released).toBe(0);
    const row = (await storage.engine().query<{ status: string }>(`SELECT status FROM llm_batch_jobs`)).rows[0]!;
    expect(row.status).toBe("submitted");
  });

  it("deletes the input of a send Bedrock never confirmed when it releases it", async () => {
    await openStorage();
    const { lane, aws } = await sent();
    await storage.engine().query(`UPDATE llm_batch_jobs SET status = 'submitting', created_at = now() - interval '26 hours'`);
    const inputs = () => [...aws.objects.keys()].filter((k) => k.endsWith("/input.jsonl"));
    expect(inputs()).toHaveLength(1);
    const pick = await lane.pickup();
    expect(pick.released).toBe(1);
    expect(inputs()).toHaveLength(0);
  });

  it("collects a sent batch from the backfill even after the lane was turned off", async () => {
    await openStorage();
    const { aws } = await sent();
    aws.status = "Completed";
    aws.answer();
    Object.assign(process.env, ENV);
    const r = await conversationFactsBackfillPhase(storage, {
      batch: false, batchTransport: aws, sonnetFn: async () => { throw new Error("no page to read"); },
    });
    expect(r.batch?.pickup.collected).toBe(1);
    expect(r.batch?.submit).toBeNull();
    expect(await okRows()).toHaveLength(1);
  });

  it("refuses an unpriced model", async () => {
    await openStorage();
    const r = await openBatchLane(storage.engine(), { phase: "p", model: "eu.example.unknown-1", env: ENV, transport: new FakeAws() });
    expect(r).toEqual({ unavailable: expect.stringContaining("has no price") });
  });
});

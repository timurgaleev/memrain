/**
 * The Bedrock batch lane (core/llm/batch/lane.ts) against a real ledger and an
 * in-memory S3 and Bedrock: capture, submit under the daily cap at the batch
 * rate, pickup, replay; the refusals when the lane is asked for but cannot run.
 * Value: protects=the money path of batch backfills (held before send, booked once at half price, inside the
 * daily cap) and that a misconfigured lane spends nothing; fails_when=a batch goes out over the cap or unheld, is
 * booked at the full rate or twice, its S3 files stay, an unanswered request is lost, fewer than the minimum are
 * sent, or a missing role/bucket falls back to full-price calls; why_new=new paid path; seam=BatchTransport, SonnetFn
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { brainDaySpend, brainDaySpendUsd, BudgetTracker, runAsPath } from "../src/core/budget.ts";
import { spendReport } from "../src/core/spend-report.ts";
import { applyRuntimeEnvOverlay, setRuntimeConfig } from "../src/core/runtime-config.ts";
import { behindLedger, BATCH_MIN_RECORDS, BatchLane, BatchQueued, batchLaneConfig, giveUpOnOutput, missingOutputs, openBatchLane, waitingBatchRequests } from "../src/core/llm/batch/lane.ts";
import { AwsCallError, awsBatchTransport, type BatchTransport, type CreateJobRequest } from "../src/core/llm/batch/aws.ts";
import type { SonnetCallInput, SonnetFn } from "../src/core/llm/sonnet.ts";
import { conversationFactsBackfillPhase } from "../src/core/cycle/conversation-facts-backfill.ts";
import { runPhase } from "../src/core/cycle/index.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

const SONNET = "eu.anthropic.claude-sonnet-5-5";
// A placeholder account id, built so no 12-digit literal sits in the file.
const ACCT = "1".repeat(12);
const ENV = { MEMRAIN_BEDROCK_BATCH_ROLE_ARN: `arn:aws:iam::${ACCT}:role/test-batch`, MEMRAIN_BEDROCK_BATCH_BUCKET: "test-bucket" };
const SET = ["MEMRAIN_DAILY_BUDGET_USD", "MEMRAIN_PRICING_OVERRIDES", "MEMRAIN_NO_DB_CONFIG", "MEMRAIN_BEDROCK_BATCH", "MEMRAIN_BEDROCK_BATCH_ROLE_ARN", "MEMRAIN_BEDROCK_BATCH_BUCKET"];

class FakeAws implements BatchTransport {
  objects = new Map<string, string>();
  jobs: CreateJobRequest[] = [];
  status = "InProgress";
  async putObject(bucket: string, key: string, body: string) { this.objects.set(`${bucket}/${key}`, body); }
  async getObject(bucket: string, key: string) { return this.objects.get(`${bucket}/${key}`) ?? null; }
  async deleteObject(bucket: string, key: string) { this.objects.delete(`${bucket}/${key}`); }
  /** Thrown by the next calls of that name. */
  failCreate: Error | null = null;
  failList: Error | null = null;
  creates = 0;
  async createJob(req: CreateJobRequest, beforeSend: () => void) {
    beforeSend();
    this.creates += 1;
    if (this.failCreate) throw this.failCreate;
    if (!this.jobs.some((j) => j.clientRequestToken === req.clientRequestToken)) this.jobs.push(req);
    return { jobArn: `arn:aws:bedrock:eu-west-1:${ACCT}:model-invocation-job/abc123def45${this.jobs.length}` };
  }
  async findJob(q: { clientRequestToken: string }) {
    if (this.failList) throw this.failList;
    const at = this.jobs.findIndex((j) => j.clientRequestToken === q.clientRequestToken);
    return at < 0 ? null : `arn:aws:bedrock:eu-west-1:${ACCT}:model-invocation-job/abc123def45${at + 1}`;
  }
  stopped: string[] = [];
  async getJob() { return { status: this.status }; }
  async stopJob(jobId: string) { this.stopped.push(jobId); }
  /** Answer every record of the last job but the ones in `skip`. */
  answer(skip: Set<string> = new Set(), usage: unknown = { inputTokens: 1000, outputTokens: 100 }) {
    const job = this.jobs[this.jobs.length - 1]!;
    const inKey = job.inputS3Uri.replace("s3://", "");
    const lines = this.objects.get(inKey)!.trim().split("\n").map((l) => JSON.parse(l) as { recordId: string; modelInput: { messages: Array<{ content: Array<{ text: string }> }> } });
    const out = lines.filter((l) => !skip.has(l.recordId)).map((l) => JSON.stringify({
      recordId: l.recordId,
      modelInput: l.modelInput,
      modelOutput: {
        output: { message: { role: "assistant", content: [{ text: `answer to ${l.modelInput.messages[0]!.content[0]!.text}` }] } },
        stopReason: "end_turn",
        usage,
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
async function closeStorage(): Promise<void> {
  if (!tmp) return;
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
  tmp = null;
}
afterEach(async () => {
  for (const k of SET) delete process.env[k];
  await closeStorage();
});

const req = (i: number): SonnetCallInput => ({ system: "extract facts", user: `window ${i}`, maxTokens: 400 });
/** The most `req(i)` can cost: (prompt bytes + 64 framing) at $2.2/M + 400 out at $11/M, at half rate, rounded up to $0.000001. */
const maxOf = (i: number) => Math.ceil(((Buffer.byteLength(`extract factswindow ${i}`) + 64) * 2.2 + 400 * 11) * 0.5) / 1e6;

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
  const jobRow = async () => (await storage.engine().query<{ status: string; error: string | null }>(`SELECT status, error FROM llm_batch_jobs`)).rows;
  const states = async () => (await storage.engine().query<{ state: string; n: number }>(
    `SELECT state, count(*)::int AS n FROM llm_batch_items GROUP BY state`)).rows;

  // Value: protects=the day's limit counts a batch whose answers came back without their token counts, and only that much;
  // fails_when=such a record is booked at $0, or one of them keeps the maximum of the whole batch set aside.
  // Spend says that part of the cost is unknown, also once the hold no longer counts.
  it("keeps the maximum of the one record that names no usage, not of the whole batch", async () => {
    await openStorage();
    const e = storage.engine();
    const aws = new FakeAws();
    const lane = await openBatchLane(e, { phase: "conversation-facts-backfill", model: SONNET, env: ENV, transport: aws }) as BatchLane;
    const fn = lane.wrap(async () => { throw new Error("no call expected"); }, () => false);
    await runAsPath("conversation-facts-backfill", async () => {
      for (let i = 0; i < BATCH_MIN_RECORDS; i++) await expect(fn(req(i))).rejects.toBeInstanceOf(BatchQueued);
      const { reservedUsd } = await lane.submit(10);
      aws.status = "Completed";
      aws.answer(new Set(), { inputTokens: 10, outputTokens: 1 });
      const [key, body] = [...aws.objects].find(([k]) => k.endsWith("input.jsonl.out"))!;
      aws.objects.set(key, body.replace('"usage":{"inputTokens":10,"outputTokens":1}', '"usage":{}'));
      const pick = await lane.pickup();
      expect(pick).toMatchObject({ collected: 1, answers: BATCH_MIN_RECORDS });
      expect(pick.settledUsd).toBeLessThan(reservedUsd / 10);
      expect(await brainDaySpendUsd(e)).toBeCloseTo(pick.settledUsd! + maxOf(0), 5);
    });
    await e.query(`UPDATE mcp_spend_reservations SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day'`);
    expect(await spendReport(e, { days: 7 })).toMatchObject({ calls: 1, coverage: { no_usage_calls: 1 } });
    // The answer itself is used, not asked for again.
    expect((await fn(req(0))).text).toBe("answer to window 0");
    await e.query(`UPDATE mcp_spend_reservations SET created_at = now(), expires_at = now() + interval '1 day'`);
    expect((await e.query(`SELECT status FROM mcp_spend_reservations`)).rows).toEqual([{ status: "pending" }]);
  });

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
      let worst = 0;
      for (let i = 0; i < n; i++) worst += maxOf(i);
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
    // What the missing answer cost is unknown: the most it can have cost still counts today, and says why.
    expect(await brainDaySpendUsd(e)).toBeCloseTo(full * 0.5 + maxOf(4), 5);
    expect((await jobRow())[0]!.error).toContain("1 of 120 requests came back without an answer");
    expect(await waitingBatchRequests(e, "conversation-facts-backfill")).toEqual({ requests: 1, usd: expect.closeTo(maxOf(4), 6) });
    expect(aws.objects.size).toBe(0);
    // A second pickup books nothing, and sends the request nowhere while its cost is open.
    await lane.pickup();
    expect((await e.query(`SELECT 1 FROM mcp_spend_log WHERE outcome = 'ok'`)).rows).toHaveLength(1);
    await expect(fn(req(4))).rejects.toBeInstanceOf(BatchQueued);
    expect(lane.capturedCount).toBe(0);

    // The next UTC day: the hold no longer counts and the request is free again.
    await e.query(`UPDATE mcp_spend_reservations SET created_at = created_at - interval '1 day'`);
    expect(await waitingBatchRequests(e, "conversation-facts-backfill")).toEqual({ requests: 0, usd: 0 });
    expect((await lane.pickup()).unanswered).toBe(1);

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

  // Value: protects=a stopped or cut-off job keeps counting what it may have cost; fails_when=a missing output settles
  // the job at $0 and its requests are paid for again the same day.
  it("keeps the whole hold of a job that ended without a readable answer", async () => {
    for (const end of ["Stopped", "empty", "wrong shape"]) {
      await openStorage();
      const e = storage.engine();
      const { lane, aws } = await sent();
      const held = await brainDaySpendUsd(e);
      aws.status = end === "Stopped" ? end : "Completed";
      if (end !== "Stopped") {
        aws.answer();
        const key = [...aws.objects.keys()].find((k) => k.endsWith("input.jsonl.out"))!;
        aws.objects.set(key, end === "empty" ? "" : '{"recordId":"R0000001"}');
      }
      expect(await runAsPath("conversation-facts-backfill", () => lane.pickup())).toMatchObject({ collected: 1, answers: 0, settledUsd: null, unknownCost: BATCH_MIN_RECORDS, unanswered: BATCH_MIN_RECORDS });
      expect(await runAsPath("conversation-facts-backfill", () => lane.pickup())).toMatchObject({ collected: 0, unanswered: 0 });
      expect(await brainDaySpendUsd(e)).toBeCloseTo(held, 6);
      expect(await states()).toEqual([{ state: "in_batch", n: BATCH_MIN_RECORDS }]);
      await closeStorage();
    }
  });

  // Value: protects=a batch is measured and charged at one price; fails_when=its maximum is worked out before the stored
  // price is read, or a price changed while it runs is used to charge it.
  it("is held at the operator's stored price and charged at the price it was held at", async () => {
    const rate = JSON.stringify({ "sonnet-5": { input: 20, output: 110 } });
    await openStorage();
    const e = storage.engine();
    await setRuntimeConfig(e, "MEMRAIN_DAILY_BUDGET_USD", "0.3");
    await setRuntimeConfig(e, "MEMRAIN_PRICING_OVERRIDES", rate);
    // A process that did not take the stored settings over: the ledger reads them itself.
    process.env.MEMRAIN_NO_DB_CONFIG = "1";
    await applyRuntimeEnvOverlay(e);
    delete process.env.MEMRAIN_NO_DB_CONFIG;
    const aws = new FakeAws();
    const lane = await openBatchLane(e, { phase: "conversation-facts-backfill", model: SONNET, env: ENV, transport: aws }) as BatchLane;
    const fn = lane.wrap(async () => { throw new Error("no sync call"); });
    const capture = async () => { for (let i = 0; i < BATCH_MIN_RECORDS; i++) await expect(fn(req(i))).rejects.toBeInstanceOf(BatchQueued); };
    await capture();
    // $0.11 at the shipped price, over $2 at the stored one.
    expect((await runAsPath("conversation-facts-backfill", () => lane.submit(10))).refused).toContain("daily budget exhausted");
    expect(aws.jobs).toHaveLength(0);

    await setRuntimeConfig(e, "MEMRAIN_DAILY_BUDGET_USD", "5");
    await capture();
    expect((await runAsPath("conversation-facts-backfill", () => lane.submit(10))).submitted).toBe(BATCH_MIN_RECORDS);
    await setRuntimeConfig(e, "MEMRAIN_PRICING_OVERRIDES", "");
    aws.status = "Completed";
    aws.answer(new Set(), { inputTokens: 100, outputTokens: 100 });
    const pick = await runAsPath("conversation-facts-backfill", () => lane.pickup());
    const each = (100 * 20 + 100 * 110) / 1e6 * 0.5;
    expect(pick.settledUsd).toBeCloseTo(BATCH_MIN_RECORDS * each, 9);

    // A run that uses the answer counts what it was booked at; one stored before that was kept, today's price.
    const counted = async () => {
      const run = new BudgetTracker(3);
      await run.track(run.reserve(SONNET, { inputTokens: 0, outputTokens: 0 })!, () => fn(req(0)));
      return run.totalSpent();
    };
    expect(await counted()).toBeCloseTo(each, 9);
    await e.query(`UPDATE llm_batch_items SET result = result - 'usd'`);
    expect(await counted()).toBeCloseTo((100 * 2.2 + 100 * 11) / 1e6 * 0.5, 9);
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
    expect(sub.refused).toContain("its cost could not be reserved");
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
    aws.jobs = [];
    await storage.engine().query(`UPDATE llm_batch_jobs SET status = 'submitting', created_at = now() - interval '26 hours'`);
    const inputs = () => [...aws.objects.keys()].filter((k) => k.endsWith("/input.jsonl"));
    expect(inputs()).toHaveLength(1);
    const pick = await lane.pickup();
    expect(pick.released).toBe(1);
    expect(inputs()).toHaveLength(0);
  });


  it("releases an unconfirmed job, its hold and its requests together, or none of them", async () => {
    await openStorage();
    process.env.MEMRAIN_DAILY_BUDGET_USD = "3";
    const { lane, aws } = await sent();
    aws.jobs = [];
    const e = storage.engine();
    await e.query(`UPDATE llm_batch_jobs SET status = 'submitting', created_at = now() - interval '26 hours'`);
    await e.query(`CREATE FUNCTION refuse_item() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'connection lost'; END $$`);
    await e.query(`CREATE TRIGGER refuse_item BEFORE UPDATE ON llm_batch_items FOR EACH ROW EXECUTE FUNCTION refuse_item()`);
    const broken = await lane.pickup();
    expect(broken.released).toBe(0);
    expect(broken.errors.join(" ")).toContain("connection lost");
    expect((await e.query(`SELECT status FROM llm_batch_jobs`)).rows).toEqual([{ status: "submitting" }]);
    expect((await e.query(`SELECT status FROM mcp_spend_reservations`)).rows).toEqual([{ status: "pending" }]);
    await e.query(`DROP TRIGGER refuse_item ON llm_batch_items`);
    expect((await lane.pickup()).released).toBe(1);
    expect(await states()).toEqual([{ state: "retry", n: BATCH_MIN_RECORDS }]);
  });

  /** The send reached Bedrock, its ARN was never stored, and `hours` went by. */
  const loseArn = (hours: number) => storage.engine().query(
    `UPDATE llm_batch_jobs SET status = 'submitting', job_arn = NULL, submitted_at = NULL, created_at = now() - ($1::int * interval '1 hour')`, [hours]);
  const holds = async () => (await storage.engine().query(`SELECT status FROM mcp_spend_reservations`)).rows;

  // Value: protects=an accepted batch is paid once; fails_when=elapsed time is read as a refusal and the requests are sent again.
  it("finds an accepted job whose ARN was lost and books it, however old", async () => {
    await openStorage();
    process.env.MEMRAIN_DAILY_BUDGET_USD = "3";
    const { lane, aws } = await sent();
    aws.status = "Completed";
    aws.answer();
    await loseArn(26);
    const pick = await runAsPath("conversation-facts-backfill", () => lane.pickup());
    expect(pick).toEqual(expect.objectContaining({ released: 0, unresolved: 0, collected: 1, answers: BATCH_MIN_RECORDS, errors: [] }));
    expect(await okRows()).toHaveLength(1);
    expect(aws.creates).toBe(1);
  });

  it("keeps an unconfirmed job, its hold and its requests while Bedrock's list cannot be read", async () => {
    await openStorage();
    process.env.MEMRAIN_DAILY_BUDGET_USD = "3";
    const { lane, aws } = await sent();
    aws.failList = new AwsCallError(403, "AccessDeniedException", "Bedrock ListModelInvocationJobs: AccessDeniedException");
    await loseArn(26);
    const pick = await lane.pickup();
    expect(pick).toEqual(expect.objectContaining({ released: 0, unresolved: 1, collected: 0 }));
    expect(pick.errors.join(" ")).toMatch(/unresolved.*AccessDeniedException/);
    expect(await jobRow()).toEqual([{ status: "submitting", error: expect.stringContaining("unresolved") }]);
    expect(await holds()).toEqual([{ status: "pending" }]);
    expect(await states()).toEqual([{ state: "in_batch", n: BATCH_MIN_RECORDS }]);
    expect(aws.creates).toBe(1);
    // Readable again: the same job is found.
    aws.failList = null;
    expect((await lane.pickup()).unresolved).toBe(0);
    expect(await jobRow()).toEqual([{ status: "submitted", error: null }]);
  });

  // Value: protects=a batch leaves only under the limits of the day it leaves on; fails_when=pickup sends an unconfirmed
  // job again under the check of an earlier day. Pickup used to repeat the send under its token.
  it("never sends an unconfirmed job again itself: given up, its requests go out in a new batch under today's limits", async () => {
    await openStorage();
    process.env.MEMRAIN_DAILY_BUDGET_USD = "3";
    const { lane, aws } = await sent();
    aws.jobs = [];
    await loseArn(20);
    await storage.engine().query(`UPDATE mcp_spend_reservations SET created_at = now() - interval '20 hours'`);
    for (const limit of ["0", "3"]) {
      process.env.MEMRAIN_DAILY_BUDGET_USD = limit;
      expect(await lane.pickup()).toMatchObject({ unresolved: 1, released: 0 });
      expect((await jobRow())[0]!.status).toBe("submitting");
    }
    await loseArn(26);
    expect(await lane.pickup()).toMatchObject({ unresolved: 0, released: 1 });
    expect(aws.creates).toBe(1);
    expect(await states()).toEqual([{ state: "retry", n: BATCH_MIN_RECORDS }]);

    const again = async (limit: string) => {
      process.env.MEMRAIN_DAILY_BUDGET_USD = limit;
      const fn = lane.wrap(async () => { throw new Error("no sync call"); });
      for (let i = 0; i < BATCH_MIN_RECORDS; i++) await expect(fn(req(i))).rejects.toBeInstanceOf(BatchQueued);
      return runAsPath("conversation-facts-backfill", () => lane.submit(10));
    };
    expect((await again("0.01")).refused).toContain("daily budget exhausted");
    expect(aws.creates).toBe(1);
    expect((await again("3")).submitted).toBe(BATCH_MIN_RECORDS);
    expect(aws.creates).toBe(2);
  });

  // Value: protects=a batch is checked and booked where its requests live; fails_when=the hold goes to whichever database
  // the process opened last.
  it("holds and books in its own database while the process has another one open", async () => {
    await openStorage();
    process.env.MEMRAIN_DAILY_BUDGET_USD = "3";
    const dir = mkdtempSync(join(tmpdir(), "memrain-batch-other-"));
    const other = new Storage({ dbPath: join(dir, "db") });
    try {
      await other.init();
      const { lane, aws } = await sent();
      expect(await holds()).toEqual([{ status: "pending" }]);
      aws.status = "Completed";
      aws.answer();
      expect((await runAsPath("conversation-facts-backfill", () => lane.pickup())).collected).toBe(1);
      expect(await okRows()).toHaveLength(1);
      expect((await other.engine().query(`SELECT 1 FROM mcp_spend_reservations UNION ALL SELECT 1 FROM mcp_spend_log`)).rows).toEqual([]);
    } finally {
      await other.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Value: protects=a job that never started costs nothing and is not reported as sent; fails_when=a refused create is
  // counted as submitted or keeps the run's own limit used.
  for (const [status, code] of [[400, "ValidationException"], [429, "ThrottlingException"]] as const) it(`reports nothing sent and gives the run's limit back when Bedrock refuses the job with ${status}`, async () => {
    await openStorage();
    const aws = new FakeAws();
    aws.failCreate = new AwsCallError(status, code, `Bedrock CreateModelInvocationJob: ${code}`);
    const lane = await openBatchLane(storage.engine(), { phase: "conversation-facts-backfill", model: SONNET, env: ENV, transport: aws }) as BatchLane;
    const fn = lane.wrap(async () => { throw new Error("no sync call"); });
    for (let i = 0; i < BATCH_MIN_RECORDS; i++) await expect(fn(req(i))).rejects.toBeInstanceOf(BatchQueued);
    const run = new BudgetTracker(3);
    const hold = run.reserve(SONNET, { inputTokens: 0, outputTokens: 0 })!;
    const sub = await run.track(hold, () => runAsPath("conversation-facts-backfill", () => lane.submit(10)));
    expect(sub).toMatchObject({ submitted: 0, deferred: BATCH_MIN_RECORDS, reservedUsd: 0, error: expect.stringContaining(code) });
    expect(run.totalSpent()).toBe(0);
    expect(await brainDaySpendUsd(storage.engine())).toBe(0);
    expect(aws.objects.size).toBe(0);
    expect(await states()).toEqual([{ state: "retry", n: BATCH_MIN_RECORDS }]);
  });

  // Value: protects=each answer is charged once; fails_when=a line written twice doubles the bill, or one of two different
  // answers is picked by the order of the file.
  it("charges a repeated line once and uses neither of two different answers to one request", async () => {
    await openStorage();
    const { lane, aws } = await sent();
    aws.status = "Completed";
    aws.answer(new Set(), { inputTokens: 1000, outputTokens: 100 });
    const [key, body] = [...aws.objects].find(([k]) => k.endsWith("input.jsonl.out"))!;
    const lines = body.split("\n");
    aws.objects.set(key, [...lines, lines[0]!, lines[1]!.replace('"outputTokens":100', '"outputTokens":300')].join("\n"));
    const pick = await runAsPath("conversation-facts-backfill", () => lane.pickup());
    const each = (1000 * 2.2 + 100 * 11) / 1e6 * 0.5;
    expect(pick).toMatchObject({ answers: BATCH_MIN_RECORDS - 1, unanswered: 1 });
    expect(pick.settledUsd).toBeCloseTo((BATCH_MIN_RECORDS - 1) * each, 9);
    expect(pick.errors.join(" ")).toContain("R0000002 twice, differently");
    expect(await brainDaySpendUsd(storage.engine())).toBeCloseTo((BATCH_MIN_RECORDS - 1) * each + maxOf(1), 5);
    const never: SonnetFn = async () => { throw new Error("no sync call"); };
    expect((await lane.wrap(never)(req(0))).text).toBe("answer to window 0");
    await expect(lane.wrap(never)(req(1))).rejects.toBeInstanceOf(BatchQueued);
  });

  // Value: protects=requests do not wait for ever on a lost output; fails_when=a finished job without its file is never
  // shown, or is given up while its file may still come.
  it("shows a finished job whose output never came after a day, and sends its requests again only when asked", async () => {
    await openStorage();
    const e = storage.engine();
    const phase = "conversation-facts-backfill";
    const { lane, aws } = await sent();
    const id = (await e.query<{ id: string }>(`SELECT id::text AS id FROM llm_batch_jobs`)).rows[0]!.id;
    aws.status = "Completed";
    await lane.pickup();
    expect(await missingOutputs(e, phase)).toEqual([]);
    expect(await giveUpOnOutput(e, phase, id, aws)).toBeNull();
    await e.query(`UPDATE llm_batch_jobs SET ended_at = now() - interval '25 hours', created_at = now() - interval '30 hours'`);
    await e.query(`UPDATE mcp_spend_reservations SET created_at = now() - interval '30 hours'`);
    // Looking again does not start the day over.
    await lane.pickup();
    expect(await missingOutputs(e, phase)).toEqual([{ id, requests: BATCH_MIN_RECORDS, max_usd: expect.any(Number), since: expect.any(String) }]);
    expect(await giveUpOnOutput(e, "another-phase", id, aws)).toBeNull();
    expect(await giveUpOnOutput(e, phase, id, aws)).toBe("closed");
    expect(await giveUpOnOutput(e, phase, id, aws)).toBeNull();
    expect(await missingOutputs(e, phase)).toEqual([]);
    expect(await states()).toEqual([{ state: "retry", n: BATCH_MIN_RECORDS }]);
    expect(aws.creates).toBe(1);
    // The cost nobody knows is on record.
    expect((await e.query(`SELECT outcome, spend_cents::float8 AS cents FROM mcp_spend_log`)).rows).toEqual([{ outcome: "error", cents: 0 }]);
  });

  // Value: protects=answers already paid for are used, not paid for twice; fails_when=the owner's click closes a job whose
  // file came in the meantime, or one whose storage could not be read.
  it("collects the answers when they are there after all, and changes nothing when it cannot look", async () => {
    await openStorage();
    const e = storage.engine();
    const phase = "conversation-facts-backfill";
    const { lane, aws } = await sent();
    aws.status = "Completed";
    await lane.pickup();
    await e.query(`UPDATE llm_batch_jobs SET ended_at = now() - interval '25 hours'`);
    const { id } = (await missingOutputs(e, phase))[0]!;
    aws.answer();
    const read = aws.getObject;
    aws.getObject = async () => { throw new AwsCallError(403, "AccessDenied", "S3 get: AccessDenied"); };
    await expect(giveUpOnOutput(e, phase, id, aws)).rejects.toThrow("AccessDenied");
    expect(await missingOutputs(e, phase)).toHaveLength(1);
    aws.getObject = read;
    expect(await giveUpOnOutput(e, phase, id, aws)).toBe("collected");
    expect(await giveUpOnOutput(e, phase, id, aws)).toBeNull();
    expect(await states()).toEqual([{ state: "succeeded", n: BATCH_MIN_RECORDS }]);
    const booked = BATCH_MIN_RECORDS * (1000 * 2.2 + 100 * 11) / 1e6 * 0.5;
    expect((await e.query(`SELECT role, outcome, spend_cents::float8 AS cents, cost_incomplete AS open FROM mcp_spend_log`)).rows)
      .toEqual([{ role: phase, outcome: "ok", cents: expect.closeTo(booked * 100, 4), open: false }]);
    expect(await brainDaySpendUsd(e)).toBeCloseTo(booked, 6);
    const never: SonnetFn = async () => { throw new Error("no sync call"); };
    expect((await lane.wrap(never)(req(5))).text).toBe("answer to window 5");
    expect(aws.creates).toBe(1);
  });

  it("does not take requests another submitter already sent or answered", async () => {
    await openStorage();
    const aws = new FakeAws();
    const open = async () => await openBatchLane(storage.engine(), { phase: "conversation-facts-backfill", model: SONNET, env: ENV, transport: aws }) as BatchLane;
    const [first, second] = [await open(), await open()];
    const never: SonnetFn = async () => { throw new Error("no sync call"); };
    for (let i = 0; i < BATCH_MIN_RECORDS; i++) await expect(first.wrap(never)(req(i))).rejects.toBeInstanceOf(BatchQueued);
    // Overlaps the first by all but ten; only 100 of its 190 are its own.
    for (let i = 10; i < BATCH_MIN_RECORDS * 2; i++) await expect(second.wrap(never)(req(i))).rejects.toBeInstanceOf(BatchQueued);
    expect((await first.submit(10)).submitted).toBe(BATCH_MIN_RECORDS);
    const run = new BudgetTracker(3);
    const sub = await run.track(run.reserve(SONNET, { inputTokens: 0, outputTokens: 0 })!, () => second.submit(10));
    expect(sub).toEqual(expect.objectContaining({ submitted: BATCH_MIN_RECORDS, deferred: 90 }));
    // Held, reported and counted for the 100 it took, not for the 90 the first one holds.
    const sum = (from: number) => Array.from({ length: BATCH_MIN_RECORDS }, (_, i) => maxOf(from + i)).reduce((s, m) => s + m, 0);
    expect(sub.reservedUsd).toBeCloseTo(sum(BATCH_MIN_RECORDS), 6);
    expect(run.totalSpent()).toBeCloseTo(sum(BATCH_MIN_RECORDS), 6);
    expect(await brainDaySpendUsd(storage.engine())).toBeCloseTo(sum(0) + sum(BATCH_MIN_RECORDS), 5);
    const perJob = (await storage.engine().query<{ records: number; n: number }>(
      `SELECT j.records, count(i.*)::int AS n FROM llm_batch_jobs j JOIN llm_batch_items i ON i.batch_id = j.id GROUP BY j.id ORDER BY j.id`)).rows;
    expect(perJob).toEqual([{ records: BATCH_MIN_RECORDS, n: BATCH_MIN_RECORDS }, { records: BATCH_MIN_RECORDS, n: BATCH_MIN_RECORDS }]);
    // Every answer lands on the request it belongs to.
    aws.status = "Completed";
    aws.answer();
    await runAsPath("conversation-facts-backfill", () => second.pickup());
    expect((await second.wrap(never)(req(150))).text).toBe("answer to window 150");
  });

  it("sends nothing when another submitter took too many of its requests", async () => {
    await openStorage();
    process.env.MEMRAIN_DAILY_BUDGET_USD = "3";
    const aws = new FakeAws();
    const open = async () => await openBatchLane(storage.engine(), { phase: "conversation-facts-backfill", model: SONNET, env: ENV, transport: aws }) as BatchLane;
    const [first, second] = [await open(), await open()];
    const never: SonnetFn = async () => { throw new Error("no sync call"); };
    for (const lane of [first, second]) for (let i = 0; i < BATCH_MIN_RECORDS; i++) await expect(lane.wrap(never)(req(i))).rejects.toBeInstanceOf(BatchQueued);
    await runAsPath("conversation-facts-backfill", () => first.submit(10));
    const sub = await runAsPath("conversation-facts-backfill", () => second.submit(10));
    expect(sub).toEqual(expect.objectContaining({ submitted: 0, deferred: BATCH_MIN_RECORDS }));
    expect(aws.jobs).toHaveLength(1);
    expect((await holds()).filter((h) => (h as { status: string }).status === "pending")).toHaveLength(1);
    expect(await states()).toEqual([{ state: "in_batch", n: BATCH_MIN_RECORDS }]);
  });

  it("sends back stranded requests from the backfill with the lane off and nothing in flight", async () => {
    await openStorage();
    await sent();
    await storage.engine().query(`UPDATE llm_batch_jobs SET status = 'failed', ended_at = now()`);
    const r = await conversationFactsBackfillPhase(storage, { batch: false, sonnetFn: async () => { throw new Error("no page to read"); } });
    expect(r.errors).toEqual([]);
    expect(await states()).toEqual([{ state: "retry", n: BATCH_MIN_RECORDS }]);
  });

  it("sends back requests an earlier version left waiting on a closed job", async () => {
    await openStorage();
    const { lane } = await sent();
    await storage.engine().query(`UPDATE llm_batch_jobs SET status = 'failed', ended_at = now()`);
    expect((await lane.pickup()).unanswered).toBe(BATCH_MIN_RECORDS);
    expect(await states()).toEqual([{ state: "retry", n: BATCH_MIN_RECORDS }]);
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

  // Value: protects=a lane that is off sends nothing; fails_when=pickup sends an unconfirmed job again on its own.
  it("does not send an unconfirmed job again while the lane or the backfill is off", async () => {
    await openStorage();
    process.env.MEMRAIN_DAILY_BUDGET_USD = "3";
    const { aws } = await sent();
    aws.jobs = [];
    await loseArn(1);
    Object.assign(process.env, ENV);
    const sonnetFn: SonnetFn = async () => { throw new Error("no page to read"); };
    for (const off of [{ batch: false, sonnetFn }, { batch: true }]) {
      const r = await conversationFactsBackfillPhase(storage, { ...off, batchTransport: aws });
      expect(aws.creates).toBe(1);
      expect(r.batch?.pickup).toEqual(expect.objectContaining({ unresolved: 1, released: 0 }));
      expect(r.errors.map((x) => x.message).join(" ")).toContain("kept until 25 hours old");
      expect((await jobRow())[0]!.status).toBe("submitting");
      expect(await holds()).toEqual([{ status: "pending" }]);
      expect(await states()).toEqual([{ state: "in_batch", n: BATCH_MIN_RECORDS }]);
    }
    // On again: collecting still sends nothing.
    await conversationFactsBackfillPhase(storage, { batch: true, sonnetFn, batchTransport: aws });
    expect(aws.creates).toBe(1);
    // Off, and absent from a readable list for longer than the release time: given back, still not sent.
    await loseArn(26);
    const old = await conversationFactsBackfillPhase(storage, { batch: false, sonnetFn, batchTransport: aws });
    expect(old.batch?.pickup.released).toBe(1);
    expect(aws.creates).toBe(1);
  });

  // Value: protects=a page is paid once; fails_when=the ledger is asked only while the lane can be opened.
  it("keeps to the ledger with the lane off and its role and bucket gone", async () => {
    await openStorage();
    await putPage(storage, { slug: "notes/sync", type: "note", markdown_body: "Met Alice today. She confirmed she prefers tea and is moving to Gotham next month to lead the rollout." });
    const asked: SonnetCallInput[] = [];
    const sonnetFn: SonnetFn = async (i) => { asked.push(i); throw new Error("no answer"); };
    await conversationFactsBackfillPhase(storage, { batch: false, sonnetFn });
    expect(asked.length).toBeGreaterThan(0);
    // The page's request goes out in a batch with others.
    const aws = new FakeAws();
    const lane = await openBatchLane(storage.engine(), { phase: "conversation-facts-backfill", model: SONNET, env: ENV, transport: aws }) as BatchLane;
    for (const input of [asked[0]!, ...Array.from({ length: BATCH_MIN_RECORDS - 1 }, (_, i) => req(i))]) {
      await expect(lane.wrap(sonnetFn)(input)).rejects.toBeInstanceOf(BatchQueued);
    }
    expect((await runAsPath("conversation-facts-backfill", () => lane.submit(10))).submitted).toBe(BATCH_MIN_RECORDS);
    asked.length = 0;

    const waiting = await conversationFactsBackfillPhase(storage, { batch: false, sonnetFn, batchTransport: aws });
    expect(asked).toHaveLength(0);
    expect(waiting).toEqual(expect.objectContaining({ ran: true, batchQueued: 1, spentUsd: 0, errors: [] }));

    // Collected before the settings went away: the stored answer is used.
    await storage.engine().query(`UPDATE llm_batch_jobs SET status = 'completed', ended_at = now()`);
    await storage.engine().query(`UPDATE llm_batch_items SET state = 'succeeded', result = $1::jsonb`,
      [JSON.stringify({ text: '{"facts":[]}', inputTokens: 1000, outputTokens: 10 })]);
    const applied = await conversationFactsBackfillPhase(storage, { batch: false, sonnetFn });
    expect(asked).toHaveLength(0);
    expect(applied).toEqual(expect.objectContaining({ zeroYieldRecorded: 1, errors: [] }));
  });

  it("refuses an unpriced model", async () => {
    await openStorage();
    const r = await openBatchLane(storage.engine(), { phase: "p", model: "eu.example.unknown-1", env: ENV, transport: new FakeAws() });
    expect(r).toEqual({ unavailable: expect.stringContaining("has no price") });
  });
});

for (const { name, open } of storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"])) describe(`batch lane bookkeeping on ${name}`, () => {
  const phase = "conversation-facts-backfill";
  const OWN = "example.custom-model";
  const OWN_PRICE = JSON.stringify({ "custom-model": { input: 2, output: 10 } });
  const never: SonnetFn = async () => { throw new Error("no sync call"); };
  let db: Awaited<ReturnType<typeof open>>;
  beforeEach(async () => { db = await open(); process.env.MEMRAIN_DAILY_BUDGET_USD = "3"; }, 60_000);
  afterEach(async () => { await db.close(); });

  async function captured(model = SONNET): Promise<{ lane: BatchLane; aws: FakeAws }> {
    const aws = new FakeAws();
    const lane = await openBatchLane(db.storage.engine(), { phase, model, env: ENV, transport: aws }) as BatchLane;
    const fn = lane.wrap(never);
    for (let i = 0; i < BATCH_MIN_RECORDS; i++) await expect(fn(req(i))).rejects.toBeInstanceOf(BatchQueued);
    return { lane, aws };
  }
  async function sentAs(model = SONNET): Promise<{ lane: BatchLane; aws: FakeAws }> {
    const { lane, aws } = await captured(model);
    expect((await runAsPath(phase, () => lane.submit(10))).submitted).toBe(BATCH_MIN_RECORDS);
    return { lane, aws };
  }

  // Value: protects=the day's limit counts a job nobody can price; fails_when=its cost is written down as $0 and what was
  // set aside for it is given back while the provider still bills it.
  it("keeps the answers and the hold of an old job without a price, and says its cost is unknown", async () => {
    const e = db.storage.engine();
    process.env.MEMRAIN_PRICING_OVERRIDES = OWN_PRICE;
    const { aws } = await sentAs(OWN);
    // As a job sent before migration 283 looks afterwards; its price has been taken out of the settings since.
    await e.query(`UPDATE llm_batch_jobs SET price = NULL`);
    await e.query(`UPDATE llm_batch_items SET max_usd = NULL`);
    delete process.env.MEMRAIN_PRICING_OVERRIDES;
    const held = (await brainDaySpend(e)).heldUsd;
    expect(held).toBeGreaterThan(0);
    aws.status = "Completed";
    aws.answer(new Set(), { inputTokens: 10, outputTokens: 100 });
    const r = await conversationFactsBackfillPhase(db.storage, { batch: false, batchTransport: aws, sonnetFn: never });
    expect(r.batch?.pickup).toMatchObject({ collected: 1, answers: BATCH_MIN_RECORDS, unanswered: 0, settledUsd: null, unknownCost: BATCH_MIN_RECORDS });
    expect(await brainDaySpend(e)).toMatchObject({ heldUsd: held });
    expect(r.errors.map((x) => x.message).join(" ")).toContain("cost is unknown");
    expect((await e.query(`SELECT model, spend_cents, input_tokens::int AS inp, output_tokens::int AS out FROM mcp_spend_log WHERE outcome = 'ok'`)).rows)
      .toEqual([{ model: OWN, spend_cents: null, inp: BATCH_MIN_RECORDS * 10, out: BATCH_MIN_RECORDS * 100 }]);
    expect((await e.query(`SELECT status, settled_usd, error FROM llm_batch_jobs`)).rows)
      .toEqual([{ status: "completed", settled_usd: null, error: expect.stringContaining("cost is unknown") }]);
    expect(await spendReport(e, { days: 7 })).toMatchObject({ coverage: { unpriced_calls: 1, no_usage_calls: 0 } });
    // A price set later says nothing about what these answers cost: each still counts as the most it can have been.
    process.env.MEMRAIN_PRICING_OVERRIDES = OWN_PRICE;
    const later = new BudgetTracker(3);
    const again = await later.track(later.reserve(OWN, { inputTokens: 0, outputTokens: 0 })!, () => behindLedger(e, phase, OWN, never)(req(0)));
    expect(again).toMatchObject({ text: "answer to window 0", costUsd: null });
    expect(later.totalSpent()).toBeGreaterThan(0);
    delete process.env.MEMRAIN_PRICING_OVERRIDES;
    const lane = await openBatchLane(e, { phase, model: SONNET, env: ENV, transport: aws }) as BatchLane;
    expect((await lane.pickup()).jobsChecked).toBe(0);
    // Midnight UTC: the hold no longer counts, the unknown amount stays on record.
    await e.query(`UPDATE mcp_spend_reservations SET created_at = created_at - interval '1 day'`);
    expect(await brainDaySpendUsd(e)).toBe(0);
  }, 60_000);

  // Value: protects=a job sent at a price that was kept is charged at it; fails_when=the model chosen today decides whether it is collected.
  for (const batch of [false, true]) it(`collects a sent job after the model was changed to one without a price (lane ${batch ? "on" : "off"})`, async () => {
    const { aws } = await sentAs();
    aws.status = "Completed";
    aws.answer(new Set(), { inputTokens: 10, outputTokens: 100 });
    Object.assign(process.env, ENV);
    const r = await conversationFactsBackfillPhase(db.storage, { batch, modelId: OWN, batchTransport: aws, sonnetFn: never });
    expect(r.batch).toMatchObject({ pickup: { collected: 1, answers: BATCH_MIN_RECORDS }, submit: null });
    expect(r.batch!.pickup.settledUsd).toBeCloseTo(BATCH_MIN_RECORDS * (10 * 2.2 + 100 * 11) / 1e6 / 2, 9);
    // A new batch still needs a price.
    expect(r.errors.map((x) => x.message).join(" ")).toEqual(batch ? expect.stringContaining("has no price") : "");
  }, 60_000);

  // Value: protects=a stopped run spends nothing more; fails_when=the stop comes while the batch file is written and the job starts anyway.
  it("sends no job after its phase was cancelled", async () => {
    const e = db.storage.engine();
    for (const when of ["before the hold", "while the file is written"]) {
      const { lane, aws } = await captured();
      const stop = new AbortController();
      const put = aws.putObject.bind(aws);
      aws.putObject = async (...args) => { await put(...args); stop.abort("cancelled"); };
      let done!: () => void;
      const finished = new Promise<void>((resolve) => { done = resolve; });
      let sub: Awaited<ReturnType<BatchLane["submit"]>> | undefined;
      await runPhase(e, phase, () => runAsPath(phase, async () => {
        if (when === "before the hold") { stop.abort("cancelled"); await Bun.sleep(1); }
        sub = await lane.submit(10);
        done();
        return sub;
      }), () => {}, stop.signal, 30_000);
      await finished;
      expect(aws.creates).toBe(0);
      expect(sub).toMatchObject({ submitted: 0, deferred: BATCH_MIN_RECORDS, reservedUsd: 0 });
      expect(sub!.refused ?? sub!.error).toContain("was stopped");
      expect(await brainDaySpendUsd(e)).toBe(0);
      expect(aws.objects.size).toBe(0);
    }
    // The requests are free for the next run.
    expect((await e.query(`SELECT DISTINCT state FROM llm_batch_items`)).rows).toEqual([{ state: "retry" }]);
  }, 60_000);

  // Value: protects=a paid job leaves only while its run is still wanted and its day still pays for it; fails_when=the stop,
  // midnight or a failed sign-in falls into the transport's own last wait and the job starts, or its hold is kept although
  // nothing left. Once the request has left, the hold stays.
  it("decides about the stop and the day right before the request leaves", async () => {
    const e = db.storage.engine();
    const real = globalThis.fetch;
    const cases = [
      { when: "stopped while signing in", error: "was stopped", left: false },
      { when: "midnight while signing in", error: "the day its cost was checked for ended", left: false },
      { when: "sign-in fails", error: "no credentials", left: false },
      { when: "stopped after it left", error: null, left: true },
      { when: "connection lost after it left", error: "connection reset", left: true },
    ];
    for (const { when, error, left } of cases) {
      const stop = new AbortController();
      const sent: string[] = [];
      let lookups = 0;
      const aws = awsBatchTransport("eu-west-1", async () => {
        // The file is written with the first look-up, the job is created with the second.
        if (++lookups === 2) {
          await Bun.sleep(1);
          if (when === "stopped while signing in") stop.abort("cancelled");
          if (when === "midnight while signing in") setSystemTime(new Date(Date.now() + 24 * 60 * 60 * 1000));
          if (when === "sign-in fails") throw new Error("no credentials");
        }
        return { accessKeyId: "k", secretAccessKey: "s" };
      });
      globalThis.fetch = (async (_url: URL, init?: RequestInit) => {
        sent.push(init!.method!);
        if (init!.method === "POST" && when === "stopped after it left") { stop.abort("cancelled"); await Bun.sleep(1); }
        if (init!.method === "POST" && when === "connection lost after it left") throw new Error("connection reset");
        return Response.json({ jobArn: `arn:aws:bedrock:eu-west-1:${ACCT}:model-invocation-job/abc123def456` });
      }) as unknown as typeof fetch;
      try {
        const lane = await openBatchLane(e, { phase, model: SONNET, env: ENV, transport: aws }) as BatchLane;
        const fn = lane.wrap(never);
        for (let i = 0; i < BATCH_MIN_RECORDS; i++) await expect(fn(req(i))).rejects.toBeInstanceOf(BatchQueued);
        let sub: Awaited<ReturnType<BatchLane["submit"]>> | undefined;
        let done!: () => void;
        const finished = new Promise<void>((resolve) => { done = resolve; });
        await runPhase(e, phase, () => runAsPath(phase, async () => { sub = await lane.submit(10); done(); return sub; }), () => {}, stop.signal, 30_000);
        await finished;
        setSystemTime();
        expect([when, sent]).toEqual([when, left ? ["PUT", "POST"] : ["PUT", "DELETE"]]);
        expect(sub).toMatchObject({ submitted: left ? BATCH_MIN_RECORDS : 0, error: error === null ? null : expect.stringContaining(error) });
        expect((await e.query(`SELECT status FROM mcp_spend_reservations`)).rows).toEqual([{ status: left ? "pending" : "expired" }]);
        expect((await e.query(`SELECT DISTINCT state FROM llm_batch_items`)).rows).toEqual([{ state: left ? "in_batch" : "retry" }]);
        expect(await brainDaySpendUsd(e)).toBeCloseTo(left ? sub!.reservedUsd : 0, 6);
      } finally {
        setSystemTime();
        globalThis.fetch = real;
      }
      await e.query(`DELETE FROM llm_batch_items`);
      await e.query(`DELETE FROM llm_batch_jobs`);
      await e.query(`DELETE FROM mcp_spend_reservations`);
    }
  }, 60_000);

  // Value: protects=the owner sees both what Memrain and what the provider left out; fails_when=a model without a price hides
  // that the answers came without their counts, or the counts are written down as 0. One batch is one call of unknown cost.
  it("says both that a job has no price and that its answers named no usage", async () => {
    const e = db.storage.engine();
    process.env.MEMRAIN_PRICING_OVERRIDES = OWN_PRICE;
    const { aws } = await sentAs(OWN);
    await e.query(`UPDATE llm_batch_jobs SET price = NULL`);
    delete process.env.MEMRAIN_PRICING_OVERRIDES;
    aws.status = "Completed";
    aws.answer(new Set(), {});
    const pick = await runAsPath(phase, () => new BatchLane(e, phase, "", { roleArn: "", bucket: "", prefix: "", region: "" }, aws).pickup());
    expect(pick).toMatchObject({ collected: 1, settledUsd: null, unknownCost: BATCH_MIN_RECORDS });
    expect((await e.query(`SELECT spend_cents, input_tokens, output_tokens, cost_incomplete FROM mcp_spend_log WHERE outcome = 'ok'`)).rows)
      .toEqual([{ spend_cents: null, input_tokens: null, output_tokens: null, cost_incomplete: true }]);
    const note = (await e.query<{ error: string }>(`SELECT error FROM llm_batch_jobs`)).rows[0]!.error;
    expect(note).toContain("has no price");
    expect(note).toContain("without their token counts");
    const report = await spendReport(e, { days: 7 });
    expect(report.coverage).toMatchObject({ unpriced_calls: 1, no_usage_calls: 1, unknown_calls: 1 });
    expect(report.by_model).toEqual([expect.objectContaining({ key: OWN, calls: 1, unknown_calls: 1 })]);
  }, 60_000);

  // Value: protects=an unknown cost is never told or counted as nothing; fails_when=the pickup reports $0, or using such
  // an answer takes nothing from the run's own limit. Booked under the phase that sent it, whoever picks it up.
  it("reports, books and replays answers without counts as unknown, at the most they can have cost", async () => {
    const e = db.storage.engine();
    const { lane, aws } = await captured();
    await runPhase(e, phase, () => runAsPath(phase, () => lane.submit(10)), () => {}, new AbortController().signal, 30_000);
    aws.status = "Completed";
    aws.answer(new Set(), {});
    expect(await runAsPath(phase, () => lane.pickup())).toMatchObject({ collected: 1, answers: BATCH_MIN_RECORDS, settledUsd: null, unknownCost: BATCH_MIN_RECORDS });
    expect((await e.query(`SELECT settled_usd, error FROM llm_batch_jobs`)).rows)
      .toEqual([{ settled_usd: null, error: expect.stringContaining("without their token counts") }]);
    expect((await e.query(`SELECT phase, input_tokens, cost_incomplete AS open FROM mcp_spend_log WHERE outcome = 'ok'`)).rows)
      .toEqual([{ phase, input_tokens: null, open: true }]);
    expect((await spendReport(e, { days: 7 })).coverage).toMatchObject({ unpriced_calls: 0, no_usage_calls: 1, unknown_calls: 1 });
    const replay = async (i: number) => {
      const run = new BudgetTracker(3);
      const r = await run.track(run.reserve(SONNET, { inputTokens: 0, outputTokens: 0 })!, () => lane.wrap(never)(req(i)));
      return { text: r.text, cost: r.costUsd, spent: run.totalSpent() };
    };
    expect(await replay(0)).toEqual({ text: "answer to window 0", cost: null, spent: expect.closeTo(maxOf(0), 6) });
    // As the version before wrote it: counts of 0, and no maximum before migration 283.
    await e.query(`UPDATE llm_batch_items SET max_usd = NULL, result = result || '{"inputTokens":0,"outputTokens":0}'::jsonb`);
    expect(await replay(0)).toEqual({ text: "answer to window 0", cost: null, spent: expect.closeTo(maxOf(0), 6) });
  }, 60_000);

  // Value: protects=a lost output is on record as unknown under the work it was for; fails_when=the owner's click books a
  // plain $0, without the phase, or as if the model had a price.
  for (const priced of [true, false]) it(`books a given-up output as an unknown cost of its phase (${priced ? "with" : "without"} a price)`, async () => {
    const e = db.storage.engine();
    if (!priced) process.env.MEMRAIN_PRICING_OVERRIDES = OWN_PRICE;
    const model = priced ? SONNET : OWN;
    const { lane, aws } = await captured(model);
    await runPhase(e, phase, () => runAsPath(phase, () => lane.submit(10)), () => {}, new AbortController().signal, 30_000);
    if (!priced) {
      await e.query(`UPDATE llm_batch_jobs SET price = NULL`);
      delete process.env.MEMRAIN_PRICING_OVERRIDES;
    }
    aws.status = "Completed";
    await lane.pickup();
    await e.query(`UPDATE llm_batch_jobs SET ended_at = now() - interval '25 hours'`);
    const id = (await missingOutputs(e, phase))[0]!.id;
    expect(await giveUpOnOutput(e, phase, id, aws)).toBe("closed");
    expect((await e.query(`SELECT model, phase, role, outcome, spend_cents::float8 AS cents, input_tokens, cost_incomplete AS open FROM mcp_spend_log`)).rows)
      .toEqual([{ model, phase, role: phase, outcome: "error", cents: priced ? 0 : null, input_tokens: null, open: true }]);
    expect((await e.query(`SELECT settled_usd FROM llm_batch_jobs`)).rows).toEqual([{ settled_usd: null }]);
    expect((await spendReport(e, { days: 7 })).coverage).toMatchObject({ unpriced_calls: priced ? 0 : 1, no_usage_calls: 1, unknown_calls: 1 });
  }, 60_000);

  // Value: protects=the job, its hold and the ledger name one amount; fails_when=one of them is rounded on its own.
  it("writes one amount for a job whose cost falls between two of the ledger's units", async () => {
    const { lane, aws } = await sentAs();
    aws.status = "Completed";
    aws.answer(new Set(), { inputTokens: 10, outputTokens: 100 });
    const [key, body] = [...aws.objects].find(([k]) => k.endsWith("input.jsonl.out"))!;
    aws.objects.set(key, body.replace('"inputTokens":10,', '"inputTokens":11,'));
    const pick = await runAsPath(phase, () => lane.pickup());
    // $0.0561011: up to the next $0.000001, as every charge.
    expect(pick.settledUsd).toBe(0.056102);
    expect((await db.storage.engine().query(
      `SELECT j.settled_usd::float8 AS job, r.actual_cents::float8 / 100 AS hold, l.spend_cents::float8 / 100 AS log
         FROM llm_batch_jobs j JOIN mcp_spend_reservations r ON r.reservation_id = j.reservation_id CROSS JOIN mcp_spend_log l`)).rows)
      .toEqual([{ job: 0.056102, hold: 0.056102, log: 0.056102 }]);
  }, 60_000);
});

describe("findJob", () => {
  // Value: protects=the lookup reads every page and matches the token, not the name; fails_when=a same-named job of another install is taken.
  it("follows the pages of the list and matches the client token", async () => {
    const arn = (id: string) => `arn:aws:bedrock:eu-west-1:${ACCT}:model-invocation-job/${id}`;
    const seen: URL[] = [];
    const real = globalThis.fetch;
    const pages = [
      { invocationJobSummaries: [{ jobArn: arn("aaaaaaaaaaaa"), jobName: "memrain-p-1", clientRequestToken: "other" }], nextToken: "a+b/c=" },
      { invocationJobSummaries: [{ jobArn: arn("bbbbbbbbbbbb"), jobName: "memrain-p-1", clientRequestToken: "tok1" }] },
    ];
    globalThis.fetch = (async (url: URL) => { seen.push(new URL(url)); return Response.json(pages[seen.length - 1]); }) as unknown as typeof fetch;
    try {
      const aws = awsBatchTransport("eu-west-1", async () => ({ accessKeyId: "k", secretAccessKey: "s" }));
      expect(await aws.findJob({ jobName: "memrain-p-1", clientRequestToken: "tok1", inputS3Uri: "s3://b/1" })).toBe(arn("bbbbbbbbbbbb"));
    } finally {
      globalThis.fetch = real;
    }
    expect(seen.map((u) => u.pathname)).toEqual(["/model-invocation-jobs", "/model-invocation-jobs"]);
    expect(seen.map((u) => u.searchParams.get("nameContains"))).toEqual(["memrain-p-1", "memrain-p-1"]);
    expect(seen[1]!.searchParams.get("nextToken")).toBe("a+b/c=");
  });

  it("reads as a refusal only what says that no job started", () => {
    const refused = (status: number) => new AwsCallError(status, "", "").refused;
    expect([400, 403, 429].map(refused)).toEqual([true, true, true]);
    expect([200, 408, 500, 503].map(refused)).toEqual([false, false, false, false]);
  });
});

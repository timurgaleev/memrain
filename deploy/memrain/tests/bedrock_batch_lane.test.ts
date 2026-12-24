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
import { putPage } from "../src/core/pages.ts";
import { runAsPath } from "../src/core/budget.ts";
import { BATCH_MIN_RECORDS, BatchLane, BatchQueued, batchLaneConfig, openBatchLane } from "../src/core/llm/batch/lane.ts";
import { AwsCallError, awsBatchTransport, type BatchTransport, type CreateJobRequest } from "../src/core/llm/batch/aws.ts";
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
  /** Thrown by the next calls of that name. */
  failCreate: Error | null = null;
  failList: Error | null = null;
  creates = 0;
  async createJob(req: CreateJobRequest) {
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
    aws.jobs = [];
    await storage.engine().query(`UPDATE llm_batch_jobs SET status = 'submitting', created_at = now() - interval '26 hours'`);
    const inputs = () => [...aws.objects.keys()].filter((k) => k.endsWith("/input.jsonl"));
    expect(inputs()).toHaveLength(1);
    const pick = await lane.pickup();
    expect(pick.released).toBe(1);
    expect(inputs()).toHaveLength(0);
  });

  const states = async () => (await storage.engine().query<{ state: string; n: number }>(
    `SELECT state, count(*)::int AS n FROM llm_batch_items GROUP BY state`)).rows;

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
  const jobRow = async () => (await storage.engine().query<{ status: string; error: string | null }>(`SELECT status, error FROM llm_batch_jobs`)).rows;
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

  it("reads a refused repeat as a refusal only when the list shows no such job", async () => {
    await openStorage();
    const { lane, aws } = await sent();
    await loseArn(1);
    aws.jobs = [];
    aws.failCreate = new AwsCallError(400, "ConflictException", "Bedrock CreateModelInvocationJob: ConflictException");
    aws.failList = new AwsCallError(500, "InternalServerException", "Bedrock ListModelInvocationJobs: InternalServerException");
    await lane.pickup();
    expect((await jobRow())[0]!.status).toBe("submitting");
    aws.failList = null;
    await lane.pickup();
    expect((await jobRow())[0]!.status).toBe("failed");
    expect(await states()).toEqual([{ state: "retry", n: BATCH_MIN_RECORDS }]);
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
    const sub = await second.submit(10);
    expect(sub).toEqual(expect.objectContaining({ submitted: BATCH_MIN_RECORDS, deferred: 90 }));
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
      expect(r.errors.map((x) => x.message).join(" ")).toContain("not sent again while");
      expect((await jobRow())[0]!.status).toBe("submitting");
      expect(await holds()).toEqual([{ status: "pending" }]);
      expect(await states()).toEqual([{ state: "in_batch", n: BATCH_MIN_RECORDS }]);
    }
    // On again: the same job goes out under its token.
    await conversationFactsBackfillPhase(storage, { batch: true, sonnetFn, batchTransport: aws });
    expect(aws.creates).toBe(2);
    // Off, and absent from a readable list for longer than the release time: given back, still not sent.
    aws.jobs = [];
    await loseArn(26);
    const old = await conversationFactsBackfillPhase(storage, { batch: false, sonnetFn, batchTransport: aws });
    expect(old.batch?.pickup.released).toBe(1);
    expect(aws.creates).toBe(2);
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

    const waiting = await conversationFactsBackfillPhase(storage, { batch: false, sonnetFn });
    expect(asked).toHaveLength(0);
    expect(waiting).toEqual(expect.objectContaining({ ran: true, batchQueued: 1, spentUsd: 0 }));
    expect(waiting.errors[0]!.message).toContain("1 batch job(s) in flight cannot be collected");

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

  it("does not read an accepted send without a usable answer as a refusal", () => {
    expect(new AwsCallError(200, "NoJobArn", "").retryable).toBe(true);
    expect(new AwsCallError(403, "AccessDeniedException", "").retryable).toBe(false);
  });
});

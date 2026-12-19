/**
 * The Bedrock batch lane: an opt-in route (MEMRAIN_BEDROCK_BATCH, off by
 * default) that sends a phase's model requests to Bedrock batch inference at
 * half the on-demand rate, and applies the answers on a later run through the
 * phase's own code.
 *
 *   capture  The phase calls a wrapped SonnetFn. A request with a stored
 *            answer gets it back as if the call had just run; a request in a
 *            batch, or a new one, throws BatchQueued, so the phase leaves that
 *            work open (nothing is spent, nothing is watermarked).
 *   submit   After the phase's loop, the captured requests (at least
 *            BATCH_MIN_RECORDS, Bedrock's minimum per job) are held against
 *            every spend cap at the batch rate, written to S3 as one JSONL
 *            file and sent as one model invocation job.
 *   pickup   At the next phase start, ended jobs are read: each answer is
 *            stored for replay, the job is booked once in the spend ledger at
 *            what it cost, and its S3 objects are deleted.
 *
 * A request that a batch did not answer goes back for one more batch, then to
 * the normal route (`sync`). Fewer than the minimum also go to the normal
 * route. The request text lives only in S3 between submit and pickup, never
 * in the database.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Engine } from "../../engine/interface.ts";
import {
  BATCH_RATE,
  costUsd,
  holdBatchSpend,
  priceFor,
  releaseReservation,
  reportedCostUsd,
  settleBatchSpend,
  type ReportedUsage,
  type TrackedCall,
} from "../../budget.ts";
import { awsRegion, generationFields, responseText } from "../gateway.ts";
import type { SonnetCallInput, SonnetCallResult, SonnetFn } from "../sonnet.ts";
import { AwsCallError, awsBatchTransport, type BatchTransport } from "./aws.ts";

export const BEDROCK_BATCH_ENV = "MEMRAIN_BEDROCK_BATCH";
export const BEDROCK_BATCH_ROLE_ENV = "MEMRAIN_BEDROCK_BATCH_ROLE_ARN";
export const BEDROCK_BATCH_BUCKET_ENV = "MEMRAIN_BEDROCK_BATCH_BUCKET";
export const BEDROCK_BATCH_PREFIX_ENV = "MEMRAIN_BEDROCK_BATCH_PREFIX";
export const DEFAULT_BATCH_PREFIX = "bedrock-batch/";

/** Bedrock's default minimum of records per batch inference job. */
export const BATCH_MIN_RECORDS = 100;
export const BATCH_MAX_RECORDS = 10_000;
/** Batches a request may ride before it returns to the normal route. */
export const MAX_BATCH_ATTEMPTS = 2;
/** A send never confirmed (no job ARN) is released after this long. */
export const UNCONFIRMED_RELEASE_MS = 25 * 60 * 60 * 1000;
/**
 * A job not ended this long after it was sent is asked to stop. It is never
 * released unended: Bedrock bills what it processed, so pickup waits for the
 * end and books it.
 */
export const STOP_AFTER_MS = 72 * 60 * 60 * 1000;
/** Stored answers and route marks older than this are pruned at pickup. */
const ITEM_RETENTION_DAYS = 14;
/** Per-message framing on top of the text, as the wallet counts it. */
const OVERHEAD_TOKENS = 64;

const ROLE_RE = /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const PREFIX_RE = /^[A-Za-z0-9!_.*'()/-]{0,200}$/;
const ENDED = new Set(["Completed", "PartiallyCompleted", "Failed", "Stopped", "Expired"]);

/** The answer of a request that went to a batch is not back yet: leave the work open. */
export class BatchQueued extends Error {
  constructor() {
    super("the request went to a Bedrock batch; its answer is applied on a later run");
    this.name = "BatchQueued";
  }
}

export function batchLaneRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return ["1", "true", "on", "yes"].includes((env[BEDROCK_BATCH_ENV] ?? "").trim().toLowerCase());
}

export interface BatchLaneConfig {
  roleArn: string;
  bucket: string;
  prefix: string;
  region: string;
}

/** The lane's settings, or why it cannot run. Only meaningful while the lane is requested. */
export function batchLaneConfig(env: NodeJS.ProcessEnv = process.env): { ok: true; config: BatchLaneConfig } | { ok: false; reason: string } {
  const roleArn = (env[BEDROCK_BATCH_ROLE_ENV] ?? "").trim();
  const bucket = (env[BEDROCK_BATCH_BUCKET_ENV] ?? "").trim();
  let prefix = (env[BEDROCK_BATCH_PREFIX_ENV] ?? "").trim() || DEFAULT_BATCH_PREFIX;
  const why = (what: string) => ({ ok: false as const, reason: `${BEDROCK_BATCH_ENV} is on, but ${what}; nothing was sent` });
  if (roleArn === "") return why(`${BEDROCK_BATCH_ROLE_ENV} is unset (the service role from terraform output bedrock_batch_role_arn)`);
  if (!ROLE_RE.test(roleArn)) return why(`${BEDROCK_BATCH_ROLE_ENV} is not an IAM role ARN`);
  if (bucket === "") return why(`${BEDROCK_BATCH_BUCKET_ENV} is unset (terraform output bedrock_batch_bucket)`);
  if (!BUCKET_RE.test(bucket)) return why(`${BEDROCK_BATCH_BUCKET_ENV} is not an S3 bucket name`);
  if (!PREFIX_RE.test(prefix) || prefix.startsWith("/") || prefix.includes("..")) return why(`${BEDROCK_BATCH_PREFIX_ENV} is not a plain S3 key prefix`);
  if (!prefix.endsWith("/")) prefix += "/";
  return { ok: true, config: { roleArn, bucket, prefix, region: awsRegion(env.AWS_REGION) } };
}

export interface OpenLaneOptions {
  /** The phase's wallet path name: its ledger key and the job's spend label. */
  phase: string;
  model: string;
  env?: NodeJS.ProcessEnv;
  /** Tests pass an in-memory transport. */
  transport?: BatchTransport;
}

/** Batch jobs of `phase` sent and not yet collected (0 before migration 244). */
export async function openBatchJobs(engine: Engine, phase: string): Promise<number> {
  const ledger = await engine.query<{ t: string | null }>(`SELECT to_regclass('llm_batch_jobs')::text AS t`);
  if (!ledger.rows[0]?.t) return 0;
  const r = await engine.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM llm_batch_jobs WHERE phase = $1 AND status IN ('submitting', 'submitted')`,
    [phase],
  );
  return r.rows[0]?.n ?? 0;
}

/** Open the lane for one phase run, or say why it cannot run. */
export async function openBatchLane(engine: Engine, opts: OpenLaneOptions): Promise<BatchLane | { unavailable: string }> {
  const cfg = batchLaneConfig(opts.env);
  if (!cfg.ok) return { unavailable: cfg.reason };
  if (priceFor(opts.model) === null) return { unavailable: `${BEDROCK_BATCH_ENV} is on, but model '${opts.model}' has no price, so a batch hold cannot be bounded; nothing was sent` };
  const ledger = await engine.query<{ t: string | null }>(`SELECT to_regclass('llm_batch_jobs')::text AS t`);
  if (!ledger.rows[0]?.t) return { unavailable: `${BEDROCK_BATCH_ENV} is on, but migration 244 (the batch ledger) is not applied; nothing was sent` };
  return new BatchLane(engine, opts.phase, opts.model, cfg.config, opts.transport ?? awsBatchTransport(cfg.config.region));
}

interface StoredAnswer {
  text: string;
  stopReason?: string;
  inputTokens: number;
  outputTokens: number;
}

export interface SubmitReport {
  captured: number;
  submitted: number;
  /** Sent to the normal route instead: fewer than the minimum, or no budget for a batch. */
  toSync: number;
  /** Left for a later run: over the record limit or the run's budget. */
  deferred: number;
  reservedUsd: number;
  refused: string | null;
  error: string | null;
}

export interface PickupReport {
  jobsChecked: number;
  collected: number;
  answers: number;
  unanswered: number;
  released: number;
  settledUsd: number;
  errors: string[];
}

interface JobRow {
  id: string;
  model: string;
  client_token: string;
  bucket: string;
  input_key: string;
  output_prefix: string;
  job_arn: string | null;
  status: string;
  reservation_id: string | null;
  reserved_usd: string | number;
  created_at: string | Date;
  submitted_at: string | Date | null;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const ageMs = (t: string | Date | null) => (t ? Date.now() - new Date(t).getTime() : 0);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 900);

export class BatchLane {
  private readonly captured = new Map<string, SonnetCallInput>();

  constructor(
    private readonly engine: Engine,
    readonly phase: string,
    readonly model: string,
    private readonly cfg: BatchLaneConfig,
    private readonly transport: BatchTransport,
  ) {}

  get capturedCount(): number {
    return this.captured.size;
  }

  /** The key of one request: everything that decides its answer. */
  requestHash(input: SonnetCallInput): string {
    return sha256(JSON.stringify([this.model, input.system, input.user, input.maxTokens, input.temperature ?? 0]));
  }

  /**
   * The phase's SonnetFn on the lane. `passThrough` requests (a follow-up
   * call whose answer the phase needs at once) and requests the lane sent
   * back to the normal route go to `base`.
   */
  wrap(base: SonnetFn, passThrough?: (input: SonnetCallInput) => boolean, opts: { capture?: boolean } = {}): SonnetFn {
    const capture = opts.capture ?? true;
    return async (input: SonnetCallInput): Promise<SonnetCallResult> => {
      if (passThrough?.(input)) return base(input);
      const hash = this.requestHash(input);
      const row = (await this.engine.query<{ state: string; result: StoredAnswer | string | null }>(
        `SELECT state, result FROM llm_batch_items WHERE phase = $1 AND request_hash = $2`,
        [this.phase, hash],
      )).rows[0];
      if (row?.state === "succeeded" && row.result) {
        const a = (typeof row.result === "string" ? JSON.parse(row.result) : row.result) as StoredAnswer;
        return {
          text: a.text,
          modelId: this.model,
          // At the batch rate, so the phase's run cap counts what the answer cost.
          usage: { inputTokens: Math.ceil(a.inputTokens * BATCH_RATE), outputTokens: Math.ceil(a.outputTokens * BATCH_RATE) },
          ...(a.stopReason ? { stopReason: a.stopReason } : {}),
        };
      }
      if (row?.state === "in_batch") throw new BatchQueued();
      if (row?.state === "sync" || !capture) return base(input);
      this.captured.set(hash, input);
      throw new BatchQueued();
    };
  }

  /** A request's most possible cost at the batch rate. */
  private worstUsd(input: SonnetCallInput): number {
    const prompt = Buffer.byteLength(input.system, "utf8") + Buffer.byteLength(input.user, "utf8") + OVERHEAD_TOKENS;
    return costUsd(this.model, { inputTokens: prompt, outputTokens: input.maxTokens }, prompt) * BATCH_RATE;
  }

  private spendCall(model: string = this.model): TrackedCall {
    return { operation: `${this.phase}:batch`, model, worstCase: { input: "", maxOutputTokens: 0 } };
  }

  /** Mark requests for the normal route; they are sent there on the next run. */
  private async toSync(hashes: readonly string[]): Promise<void> {
    if (hashes.length === 0) return;
    await this.engine.query(
      `INSERT INTO llm_batch_items (phase, request_hash, state)
       SELECT $1, h, 'sync' FROM unnest($2::text[]) AS h
       ON CONFLICT (phase, request_hash) DO UPDATE SET state = 'sync', batch_id = NULL, record_id = NULL, updated_at = now()`,
      [this.phase, hashes],
    );
  }

  /** Send what this run captured as one batch job, within `maxUsd`. */
  async submit(maxUsd: number): Promise<SubmitReport> {
    const all = [...this.captured.entries()];
    this.captured.clear();
    const report: SubmitReport = { captured: all.length, submitted: 0, toSync: 0, deferred: 0, reservedUsd: 0, refused: null, error: null };
    if (all.length === 0) return report;
    if (all.length < BATCH_MIN_RECORDS) {
      await this.toSync(all.map(([h]) => h));
      report.toSync = all.length;
      return report;
    }
    const picked: Array<[string, SonnetCallInput]> = [];
    let total = 0;
    for (const entry of all) {
      if (picked.length >= BATCH_MAX_RECORDS) break;
      const w = this.worstUsd(entry[1]);
      if (total + w > maxUsd) break;
      picked.push(entry);
      total += w;
    }
    report.deferred = all.length - picked.length;
    if (picked.length < BATCH_MIN_RECORDS) {
      // No budget for a whole batch: the normal route spends call by call under the same caps.
      await this.toSync(all.map(([h]) => h));
      report.toSync = all.length;
      report.deferred = 0;
      return report;
    }
    let reservationId: string | null;
    try {
      reservationId = await holdBatchSpend(this.spendCall(), total);
    } catch (err) {
      report.refused = errText(err);
      report.deferred = all.length;
      return report;
    }
    const token = randomUUID().replace(/-/g, "");
    const job = await this.engine.transaction(async (tx) => {
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO llm_batch_jobs (phase, model, client_token, bucket, input_key, output_prefix, records, reservation_id, reserved_usd)
         VALUES ($1, $2, $3, $4, '', '', $5, $6, $7) RETURNING id::text AS id`,
        [this.phase, this.model, token, this.cfg.bucket, picked.length, reservationId, total.toFixed(6)],
      );
      const id = ins.rows[0]!.id;
      const inputKey = `${this.cfg.prefix}${id}/input.jsonl`;
      const outputPrefix = `${this.cfg.prefix}${id}/out/`;
      await tx.query(`UPDATE llm_batch_jobs SET input_key = $2, output_prefix = $3 WHERE id = $1`, [id, inputKey, outputPrefix]);
      await tx.query(
        `INSERT INTO llm_batch_items (phase, request_hash, state, batch_id, record_id, attempts)
         SELECT $1, h, 'in_batch', $3, 'R' || lpad(n::text, 7, '0'), 1
           FROM unnest($2::text[]) WITH ORDINALITY AS u(h, n)
         ON CONFLICT (phase, request_hash) DO UPDATE
           SET state = 'in_batch', batch_id = $3, record_id = EXCLUDED.record_id,
               attempts = llm_batch_items.attempts + 1, result = NULL, updated_at = now()`,
        [this.phase, picked.map(([h]) => h), id],
      );
      return { id, inputKey, outputPrefix };
    });
    const lines = picked.map(([, input], i) => JSON.stringify({
      recordId: `R${String(i + 1).padStart(7, "0")}`,
      modelInput: {
        system: [{ text: input.system }],
        messages: [{ role: "user", content: [{ text: input.user }] }],
        ...generationFields(this.model, input.maxTokens, input.temperature ?? 0),
      },
    }));
    try {
      await this.transport.putObject(this.cfg.bucket, job.inputKey, `${lines.join("\n")}\n`);
    } catch (err) {
      await this.failJob(job.id, reservationId, `S3 put failed: ${errText(err)}`);
      report.error = `the batch input could not be written: ${errText(err)}`;
      report.deferred = all.length;
      return report;
    }
    await this.create(job.id, token, job.inputKey, job.outputPrefix, reservationId).catch((err) => {
      report.error = errText(err);
    });
    report.submitted = picked.length;
    report.reservedUsd = Number(total.toFixed(6));
    return report;
  }

  /** CreateModelInvocationJob under the job's fixed token. A definitive refusal fails the job; anything else leaves it for pickup. */
  private async create(id: string, token: string, inputKey: string, outputPrefix: string, reservationId: string | null): Promise<void> {
    try {
      const { jobArn } = await this.transport.createJob({
        clientRequestToken: token,
        jobName: `memrain-${this.phase.replace(/[^a-zA-Z0-9-]/g, "-")}-${id}`.slice(0, 63),
        modelId: this.model,
        roleArn: this.cfg.roleArn,
        inputS3Uri: `s3://${this.cfg.bucket}/${inputKey}`,
        outputS3Uri: `s3://${this.cfg.bucket}/${outputPrefix}`,
      });
      await this.engine.query(
        `UPDATE llm_batch_jobs SET job_arn = $2, status = 'submitted', submitted_at = now() WHERE id = $1 AND status = 'submitting'`,
        [id, jobArn],
      );
    } catch (err) {
      if (err instanceof AwsCallError && !err.retryable) {
        await this.failJob(id, reservationId, errText(err));
        await this.transport.deleteObject(this.cfg.bucket, inputKey).catch(() => undefined);
      }
      throw err;
    }
  }

  /** The job never ran: release its hold, send its requests back (another batch or the normal route). */
  private async failJob(id: string, reservationId: string | null, error: string, status: "failed" | "released" = "failed"): Promise<void> {
    if (reservationId) await releaseReservation(this.engine, reservationId).catch(() => undefined);
    await this.engine.query(
      `UPDATE llm_batch_jobs SET status = $3, error = $2, ended_at = now(), settled_usd = 0 WHERE id = $1`,
      [id, error.slice(0, 1000), status],
    );
    await this.returnUnanswered(id);
  }

  /** Requests of job `id` with no answer: one more batch, then the normal route. */
  private async returnUnanswered(id: string): Promise<number> {
    const r = await this.engine.query<{ id: string }>(
      `UPDATE llm_batch_items
          SET state = CASE WHEN attempts >= $2 THEN 'sync' ELSE 'retry' END,
              batch_id = NULL, record_id = NULL, updated_at = now()
        WHERE batch_id = $1 AND state = 'in_batch'
        RETURNING id::text AS id`,
      [id, MAX_BATCH_ATTEMPTS],
    );
    return r.rows.length;
  }

  /** Collect every ended job of this phase; confirm sends left unconfirmed. */
  async pickup(): Promise<PickupReport> {
    const report: PickupReport = { jobsChecked: 0, collected: 0, answers: 0, unanswered: 0, released: 0, settledUsd: 0, errors: [] };
    await this.engine.query(
      `DELETE FROM llm_batch_items
        WHERE phase = $1 AND state <> 'in_batch' AND updated_at < now() - ($2::int * interval '1 day')`,
      [this.phase, ITEM_RETENTION_DAYS],
    );
    const jobs = (await this.engine.query<JobRow>(
      `SELECT id::text AS id, model, client_token, bucket, input_key, output_prefix, job_arn, status,
              reservation_id, reserved_usd, created_at, submitted_at
         FROM llm_batch_jobs WHERE phase = $1 AND status IN ('submitting', 'submitted') ORDER BY id`,
      [this.phase],
    )).rows;
    for (const job of jobs) {
      report.jobsChecked += 1;
      try {
        if (job.status === "submitting") {
          if (ageMs(job.created_at) > UNCONFIRMED_RELEASE_MS) {
            await this.failJob(job.id, job.reservation_id, "never confirmed by Bedrock; released", "released");
            await this.transport.deleteObject(job.bucket, job.input_key).catch((err) => report.errors.push(`batch job ${job.id}: ${errText(err)}`));
            report.released += 1;
          } else {
            await this.create(job.id, job.client_token, job.input_key, job.output_prefix, job.reservation_id);
          }
          continue;
        }
        const jobId = (job.job_arn ?? "").split("/").pop() ?? "";
        const state = await this.transport.getJob(jobId);
        if (!ENDED.has(state.status)) {
          await this.engine.query(`UPDATE llm_batch_jobs SET provider_status = $2 WHERE id = $1`, [job.id, state.status]);
          if (state.status !== "Stopping" && ageMs(job.submitted_at) > STOP_AFTER_MS) {
            await this.transport.stopJob(jobId);
            report.errors.push(`batch job ${job.id}: still ${state.status} 72 hours after it was sent; asked Bedrock to stop it`);
          }
          continue;
        }
        await this.collect(job, jobId, state, report);
      } catch (err) {
        report.errors.push(`batch job ${job.id}: ${errText(err)}`);
      }
    }
    return report;
  }

  /**
   * Read an ended job and book it, all in one transaction: the job, its
   * answers and its ledger row land together or not at all, so a failed read
   * or write leaves the job for the next pickup, and a second pickup finds it
   * collected. A finished job whose output file is missing is not settled at $0:
   * it waits for a later pickup.
   */
  private async collect(job: JobRow, jobId: string, state: { status: string; message?: string }, report: PickupReport): Promise<void> {
    const outKey = `${job.output_prefix}${jobId}/input.jsonl.out`;
    const text = await this.transport.getObject(job.bucket, outKey);
    if (text === null && (state.status === "Completed" || state.status === "PartiallyCompleted")) {
      throw new Error(`Bedrock reports ${state.status}, but its output ${outKey} is not there yet; collected on a later run`);
    }
    const usage: Required<Pick<ReportedUsage, "inputTokens" | "outputTokens" | "cacheReadInputTokens" | "cacheWriteInputTokens">> =
      { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 };
    let actual = 0;
    const ids: string[] = [];
    const answers: string[] = [];
    for (const line of (text ?? "").split("\n")) {
      if (line.trim() === "") continue;
      let rec: { recordId?: unknown; modelOutput?: { output?: { message?: { content?: Array<{ text?: string }> } }; stopReason?: string; usage?: Record<string, unknown> } };
      try {
        rec = JSON.parse(line);
      } catch {
        report.errors.push(`batch job ${job.id}: an output line is not JSON`);
        continue;
      }
      if (typeof rec.recordId !== "string" || !rec.modelOutput) continue;
      const n = (k: string) => { const v = Number(rec.modelOutput?.usage?.[k] ?? 0); return Number.isFinite(v) && v > 0 ? v : 0; };
      const u: ReportedUsage = {
        inputTokens: n("inputTokens"), outputTokens: n("outputTokens"),
        cacheReadInputTokens: n("cacheReadInputTokens"), cacheWriteInputTokens: n("cacheWriteInputTokens"),
      };
      // Every answered record billed, whether or not its answer is usable;
      // priced at the model the job ran, which a later run may have changed.
      actual += reportedCostUsd(job.model, u) * BATCH_RATE;
      usage.inputTokens += u.inputTokens;
      usage.outputTokens += u.outputTokens;
      usage.cacheReadInputTokens += u.cacheReadInputTokens ?? 0;
      usage.cacheWriteInputTokens += u.cacheWriteInputTokens ?? 0;
      const answer: StoredAnswer = {
        text: responseText(rec.modelOutput.output?.message?.content) ?? "",
        ...(rec.modelOutput.stopReason ? { stopReason: rec.modelOutput.stopReason } : {}),
        inputTokens: u.inputTokens + (u.cacheReadInputTokens ?? 0) + (u.cacheWriteInputTokens ?? 0),
        outputTokens: u.outputTokens,
      };
      ids.push(rec.recordId);
      answers.push(JSON.stringify(answer));
    }
    const booked = await this.engine.transaction(async (tx) => {
      const claim = await tx.query<{ id: string }>(
        `UPDATE llm_batch_jobs
            SET status = 'completed', provider_status = $2, ended_at = now(), error = $3, settled_usd = $4
          WHERE id = $1 AND status = 'submitted' RETURNING id::text AS id`,
        [job.id, state.status, state.message ? state.message.slice(0, 1000) : null, actual.toFixed(6)],
      );
      if (claim.rows.length === 0) return null;
      const stored = await tx.query<{ id: string }>(
        `UPDATE llm_batch_items i
            SET state = 'succeeded', result = v.r::jsonb, updated_at = now()
           FROM unnest($2::text[], $3::text[]) AS v(rid, r)
          WHERE i.batch_id = $1 AND i.record_id = v.rid AND i.state = 'in_batch'
          RETURNING i.id::text AS id`,
        [job.id, ids, answers],
      );
      const back = await tx.query<{ id: string }>(
        `UPDATE llm_batch_items
            SET state = CASE WHEN attempts >= $2 THEN 'sync' ELSE 'retry' END,
                batch_id = NULL, record_id = NULL, updated_at = now()
          WHERE batch_id = $1 AND state = 'in_batch'
          RETURNING id::text AS id`,
        [job.id, MAX_BATCH_ATTEMPTS],
      );
      const heldAt = (await tx.query<{ at: string | Date }>(
        `SELECT created_at AS at FROM mcp_spend_reservations WHERE reservation_id = $1`, [job.reservation_id],
      )).rows[0]?.at ?? job.created_at;
      await settleBatchSpend(tx, this.spendCall(job.model), job.reservation_id, Number(job.reserved_usd), new Date(heldAt), usage, actual);
      return { answers: stored.rows.length, unanswered: back.rows.length };
    });
    if (!booked) return;
    for (const key of [job.input_key, outKey, `${job.output_prefix}${jobId}/manifest.json.out`]) {
      await this.transport.deleteObject(job.bucket, key).catch((err) => report.errors.push(`batch job ${job.id}: ${errText(err)}`));
    }
    report.collected += 1;
    report.answers += booked.answers;
    report.unanswered += booked.unanswered;
    report.settledUsd += actual;
  }
}

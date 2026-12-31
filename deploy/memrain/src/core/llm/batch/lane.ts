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
 *            what it cost, and its S3 objects are deleted. It sends nothing.
 *
 * A request that a batch did not answer goes back for one more batch, then to
 * the normal route (`sync`), once the day its cost is set aside on is over: what
 * the missing answer cost is unknown until then. Fewer than the minimum also go to the normal
 * route. The request text lives only in S3 between submit and pickup, never
 * in the database.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Engine } from "../../engine/interface.ts";
import {
  BATCH_RATE,
  countStoredAnswer,
  countedUsage,
  coversToday,
  holdBatchSpend,
  ledgerUsd,
  logSpend,
  maxCostUsd,
  priceFor,
  promptTokensOf,
  releaseReservation,
  reportedCostUsd,
  runAsPath,
  runWithLedger,
  settleBatchSpend,
  utcDayStart,
  type BatchHold,
  type ModelPricing,
  type TrackedCall,
} from "../../budget.ts";
import { assertBedrockOpen } from "../bedrock-errors.ts";
import { awsRegion, generationFields, responseText } from "../gateway.ts";
import type { SonnetCallInput, SonnetCallResult, SonnetFn } from "../sonnet.ts";
import { AwsCallError, awsBatchTransport, NotSentError, type BatchTransport, type CreateJobRequest } from "./aws.ts";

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
/** A send without a job ARN that Bedrock's own job list does not show is released after this long. */
export const UNCONFIRMED_RELEASE_MS = 25 * 60 * 60 * 1000;
/**
 * A job not ended this long after it was sent is asked to stop. It is never
 * released unended: Bedrock bills what it processed, so pickup waits for the
 * end and books it.
 */
export const STOP_AFTER_MS = 72 * 60 * 60 * 1000;
/** How long pickup waits for the output file of a job Bedrock calls finished before the owner is asked (`missingOutputs`). */
export const OUTPUT_WAIT_MS = 24 * 60 * 60 * 1000;
/** Stored answers and route marks older than this are pruned at pickup. */
const ITEM_RETENTION_DAYS = 14;
/** Per-message framing on top of the text, as the wallet counts it. */
const OVERHEAD_TOKENS = 64;

const ROLE_RE = /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@/-]{1,512}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const PREFIX_RE = /^[\w!.*'()/-]{0,200}$/;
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

/** The batch ledger exists (migration 244). */
async function hasLedger(engine: Engine): Promise<boolean> {
  const r = await engine.query<{ t: string | null }>(`SELECT to_regclass('llm_batch_jobs')::text AS t`);
  return Boolean(r.rows[0]?.t);
}

/** Batch jobs of `phase` sent and not yet collected (0 before migration 244). */
export async function openBatchJobs(engine: Engine, phase: string): Promise<number> {
  if (!(await hasLedger(engine))) return 0;
  const r = await engine.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM llm_batch_jobs WHERE phase = $1 AND status IN ('submitting', 'submitted')`,
    [phase],
  );
  return r.rows[0]?.n ?? 0;
}

/**
 * Whether what job `j` left unanswered may still cost something today: the open
 * rest of its hold counts until the UTC day it was taken on is over.
 */
const costOpenSql = (dayStart: string) => `EXISTS (SELECT 1 FROM mcp_spend_reservations r
  WHERE r.reservation_id = j.reservation_id AND r.status = 'pending' AND r.created_at >= ${dayStart}::timestamptz)`;

/**
 * Requests still waiting on a job that is closed or gone go back for one more
 * batch, then the normal route: nothing else will answer them. Those whose cost
 * is still set aside today wait for the next UTC day, so nothing is paid twice
 * on one day's limit. Needs only the database, so it also runs with the lane
 * off (0 before migration 244).
 */
export async function returnStranded(engine: Engine, phase: string): Promise<number> {
  if (!(await hasLedger(engine))) return 0;
  const r = await engine.query<{ id: string }>(
    `UPDATE llm_batch_items i
        SET state = CASE WHEN attempts >= $2 THEN 'sync' ELSE 'retry' END,
            batch_id = NULL, record_id = NULL, updated_at = now()
      WHERE i.phase = $1 AND i.state = 'in_batch'
        AND NOT EXISTS (SELECT 1 FROM llm_batch_jobs j
                         WHERE j.id = i.batch_id
                           AND (j.status IN ('submitting', 'submitted') OR (j.status = 'completed' AND ${costOpenSql("$3")})))
      RETURNING i.id::text AS id`,
    [phase, MAX_BATCH_ATTEMPTS, utcDayStart().toISOString()],
  );
  return r.rows.length;
}

/** Requests of `phase` whose batch ended without their answer and whose cost is still set aside today. */
export async function waitingBatchRequests(engine: Engine, phase: string): Promise<{ requests: number; usd: number }> {
  if (!(await hasLedger(engine))) return { requests: 0, usd: 0 };
  const r = await engine.query<{ n: number; usd: number }>(
    `SELECT COALESCE(sum((SELECT count(*) FROM llm_batch_items i WHERE i.batch_id = j.id AND i.state = 'in_batch')), 0)::int AS n,
            COALESCE(sum((SELECT r.estimated_cents FROM mcp_spend_reservations r WHERE r.reservation_id = j.reservation_id)), 0)::float8 / 100 AS usd
       FROM llm_batch_jobs j
      WHERE j.phase = $1 AND j.status = 'completed' AND ${costOpenSql("$2")}`,
    [phase, utcDayStart().toISOString()],
  );
  return { requests: r.rows[0]?.n ?? 0, usd: r.rows[0]?.usd ?? 0 };
}

/** A job Bedrock calls finished whose output file did not come within OUTPUT_WAIT_MS. */
export interface MissingOutput {
  id: string;
  requests: number;
  /** The most sending its requests again can cost: at the normal rate, which they pay when no batch takes them. */
  max_usd: number;
  /** When Bedrock was first seen to call it finished. */
  since: string;
}

const JOB_COLUMNS = `id::text AS id, model, client_token, bucket, input_key, output_prefix, job_arn, status, provider_status,
              reservation_id, reserved_usd, price, created_at, submitted_at`;

const missingOutputSql = `status = 'submitted' AND provider_status IN ('Completed', 'PartiallyCompleted')
  AND ended_at < now() - (${OUTPUT_WAIT_MS} * interval '1 millisecond')`;

/** Jobs of `phase` only the owner can decide about: their answers may be lost. Pickup still looks for them. */
export async function missingOutputs(engine: Engine, phase: string): Promise<MissingOutput[]> {
  if (!(await hasLedger(engine))) return [];
  return (await engine.query<MissingOutput>(
    `SELECT id::text AS id, ended_at::text AS since, reserved_usd::float8 / ${BATCH_RATE} AS max_usd,
            (SELECT count(*) FROM llm_batch_items i WHERE i.batch_id = j.id AND i.state = 'in_batch')::int AS requests
       FROM llm_batch_jobs j WHERE phase = $1 AND ${missingOutputSql} ORDER BY id`,
    [phase],
  )).rows;
}

/** The price a job is charged at: the one it was held at, or today's for a job sent before that was kept. */
const jobPrice = (job: JobRow): ModelPricing | null => typeof job.price === "string" ? JSON.parse(job.price) as ModelPricing : job.price ?? priceFor(job.model);

/**
 * The owner gives up on such a job. Its file is looked for once more: found, its
 * answers are collected and nothing is sent again ("collected"). Otherwise it is
 * closed and its requests go out again on a later run, under that day's limits
 * ("closed"); what it cost stays unknown, and Spend says so. Null when the job is
 * not one of those (any more). Throws, with nothing changed, when the storage
 * cannot be read.
 */
export async function giveUpOnOutput(
  engine: Engine, phase: string, id: string, transport: BatchTransport = awsBatchTransport(awsRegion(process.env.AWS_REGION)),
): Promise<"collected" | "closed" | null> {
  const lost = (await engine.query<JobRow>(`SELECT ${JOB_COLUMNS} FROM llm_batch_jobs WHERE id = $1 AND phase = $2 AND ${missingOutputSql}`, [id, phase])).rows[0];
  if (!lost) return null;
  try {
    return await runAsPath(phase, () => batchCollector(engine, phase, transport).collectNow(lost)) ? "collected" : null;
  } catch (err) {
    if (!(err instanceof OutputMissing)) throw err;
  }
  const closed = await engine.transaction(async (tx) => {
    const job = (await tx.query<{ at: string | Date }>(
      `UPDATE llm_batch_jobs SET status = 'completed', error = 'the output file never came; the owner had its requests sent again'
        WHERE id = $1 AND phase = $2 AND ${missingOutputSql} RETURNING created_at AS at`,
      [id, phase],
    )).rows[0];
    if (!job) return false;
    const sentIn = (await tx.query<{ phase: string | null }>(`SELECT phase FROM mcp_spend_reservations WHERE reservation_id = $1`, [lost.reservation_id])).rows[0];
    await logSpend(tx, {
      operation: `${phase}:batch`, model: lost.model, provider: "bedrock", role: phase, phase: sentIn?.phase ?? null,
      costUsd: jobPrice(lost) ? 0 : null, costIncomplete: true, outcome: "error", at: new Date(job.at),
    });
    return true;
  });
  if (closed) await returnStranded(engine, phase);
  return closed ? "closed" : null;
}

/**
 * Collects the jobs of `phase` that were already sent. Each is read from its own
 * row, so this works with the lane's settings gone and whatever model is chosen
 * now. It cannot send.
 */
export function batchCollector(
  engine: Engine, phase: string, transport: BatchTransport = awsBatchTransport(awsRegion(process.env.AWS_REGION)),
): Pick<BatchLane, "pickup" | "collectNow"> {
  return new BatchLane(engine, phase, "", { roleArn: "", bucket: "", prefix: "", region: "" }, transport);
}

/** Open the lane for one phase run, or say why it cannot run. */
export async function openBatchLane(engine: Engine, opts: OpenLaneOptions): Promise<BatchLane | { unavailable: string }> {
  const cfg = batchLaneConfig(opts.env);
  if (!cfg.ok) return { unavailable: cfg.reason };
  if (priceFor(opts.model) === null) return { unavailable: `${BEDROCK_BATCH_ENV} is on, but model '${opts.model}' has no price, so a batch hold cannot be bounded; nothing was sent` };
  if (!(await hasLedger(engine))) return { unavailable: `${BEDROCK_BATCH_ENV} is on, but migration 244 (the batch ledger) is not applied; nothing was sent` };
  return new BatchLane(engine, opts.phase, opts.model, cfg.config, opts.transport ?? awsBatchTransport(cfg.config.region));
}

interface StoredAnswer {
  text: string;
  stopReason?: string;
  /** Missing on an answer that named no usage; one stored before that was kept holds 0 for both. */
  inputTokens?: number;
  outputTokens?: number;
  /** What the record was booked at; null when nobody knows. Missing on an answer stored before this was kept. */
  usd?: number | null;
}

export interface SubmitReport {
  captured: number;
  submitted: number;
  /** Sent to the normal route instead: fewer than the minimum, or no budget for a batch. */
  toSync: number;
  /** Left for a later run: over the record limit or the run's budget, or taken by another run meanwhile. */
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
  /** Sends Bedrock neither confirmed nor denied: kept with their hold, never sent again by themselves. */
  unresolved: number;
  /** What the collected answers are known to have cost; null when none of it is known. */
  settledUsd: number | null;
  /** Requests whose cost nobody knows: `settledUsd` leaves them out. */
  unknownCost: number;
  errors: string[];
}

const emptyPickup = (): PickupReport => ({ jobsChecked: 0, collected: 0, answers: 0, unanswered: 0, released: 0, unresolved: 0, settledUsd: 0, unknownCost: 0, errors: [] });

interface JobRow {
  id: string;
  model: string;
  client_token: string;
  bucket: string;
  input_key: string;
  output_prefix: string;
  job_arn: string | null;
  status: string;
  provider_status: string | null;
  reservation_id: string | null;
  reserved_usd: string | number;
  price: ModelPricing | string | null;
  created_at: string | Date;
  submitted_at: string | Date | null;
}
type SentJob = Pick<JobRow, "id" | "model" | "client_token" | "bucket" | "input_key" | "output_prefix" | "reservation_id">;

/** Fewer than a batch's minimum were still free when the requests were claimed. */
class TooFewClaimed extends Error {}
/** Bedrock calls the job finished, but its output file is not there. */
class OutputMissing extends Error {}

/** Whether a failed send certainly started no job. */
const neverStarted = (err: unknown): boolean => err instanceof NotSentError || (err instanceof AwsCallError && err.refused);

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const ageMs = (t: string | Date | null) => (t ? Date.now() - new Date(t).getTime() : 0);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 900);

interface ModelOutput {
  output?: { message?: { content?: Array<{ text?: string }> } };
  stopReason?: string;
  usage?: Record<string, number | undefined>;
}

/**
 * The answers of an output file by record id. A line repeated word for word is
 * one answer; two different ones for the same request are no answer, since
 * nobody can say which was charged.
 */
function readOutput(text: string, problem: (what: string) => void): Map<string, ModelOutput> {
  const lines = new Map<string, string>();
  const answers = new Map<string, ModelOutput>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let rec: { recordId?: unknown; modelOutput?: ModelOutput | null };
    try {
      rec = JSON.parse(line);
    } catch {
      problem("an output line is not JSON");
      continue;
    }
    if (typeof rec.recordId !== "string") continue;
    const same = JSON.stringify(rec);
    const seen = lines.get(rec.recordId);
    if (seen === undefined) {
      lines.set(rec.recordId, same);
      if (rec.modelOutput) answers.set(rec.recordId, rec.modelOutput);
    } else if (seen !== same) {
      answers.delete(rec.recordId);
      problem(`the output answers ${rec.recordId} twice, differently; neither is used`);
    }
  }
  return answers;
}

/** A request's most possible cost at the batch rate, rounded up as the ledger keeps it. */
function worstUsd(model: string, input: SonnetCallInput): number {
  const prompt = Buffer.byteLength(input.system, "utf8") + Buffer.byteLength(input.user, "utf8") + OVERHEAD_TOKENS;
  return Math.ceil(maxCostUsd(model, { inputTokens: prompt, outputTokens: input.maxTokens }) * BATCH_RATE * 1e6 - 1e-6) / 1e6;
}

/** The key of one request: everything that decides its answer. */
const requestHash = (model: string, input: SonnetCallInput) =>
  sha256(JSON.stringify([model, input.system, input.user, input.maxTokens, input.temperature ?? 0]));

/**
 * `base` behind the batch ledger: a request with a stored answer gets it back, one
 * in a batch throws BatchQueued, and any other goes to `capture`, or to `base`
 * without one. `passThrough` requests always go to `base`. Needs only the
 * database, so a request already paid for in a batch is not paid again because
 * the lane was turned off or its settings are gone.
 */
export function behindLedger(
  engine: Engine, phase: string, model: string, base: SonnetFn,
  passThrough?: (input: SonnetCallInput) => boolean, capture?: (hash: string, input: SonnetCallInput) => void,
): SonnetFn {
  let ledger: Promise<boolean> | undefined;
  return async (input: SonnetCallInput): Promise<SonnetCallResult> => {
    if (passThrough?.(input)) return base(input);
    ledger ??= hasLedger(engine);
    if (!(await ledger)) return base(input);
    const hash = requestHash(model, input);
    const row = (await engine.query<{ state: string; result: StoredAnswer | string | null; max: number | null }>(
      `SELECT state, result, max_usd::float8 AS max FROM llm_batch_items WHERE phase = $1 AND request_hash = $2`,
      [phase, hash],
    )).rows[0];
    if (row?.state === "succeeded" && row.result) {
      const a = (typeof row.result === "string" ? JSON.parse(row.result) : row.result) as StoredAnswer;
      const usage = { inputTokens: a.inputTokens ?? 0, outputTokens: a.outputTokens ?? 0 };
      const counted = usage.inputTokens + usage.outputTokens > 0;
      const usd = a.usd !== undefined ? a.usd : counted && priceFor(model) ? reportedCostUsd(model, usage) * BATCH_RATE : null;
      // A cost nobody knows counts as the most it can have been.
      countStoredAnswer(model, counted ? usage : undefined, usd ?? row.max ?? worstUsd(model, input));
      return {
        text: a.text,
        modelId: model,
        // At the batch rate, for a caller that adds the cost up itself.
        usage: { inputTokens: Math.ceil(usage.inputTokens * BATCH_RATE), outputTokens: Math.ceil(usage.outputTokens * BATCH_RATE) },
        costUsd: usd,
        ...(a.stopReason ? { stopReason: a.stopReason } : {}),
      };
    }
    if (row?.state === "in_batch") throw new BatchQueued();
    if (row?.state === "sync" || !capture) return base(input);
    capture(hash, input);
    throw new BatchQueued();
  };
}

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

  /**
   * The phase's SonnetFn on the lane. `passThrough` requests (a follow-up
   * call whose answer the phase needs at once) and requests the lane sent
   * back to the normal route go to `base`.
   */
  wrap(base: SonnetFn, passThrough?: (input: SonnetCallInput) => boolean, opts: { capture?: boolean } = {}): SonnetFn {
    return behindLedger(this.engine, this.phase, this.model, base, passThrough,
      opts.capture ?? true ? (hash, input) => { this.captured.set(hash, input); } : undefined);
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
       ON CONFLICT (phase, request_hash) DO UPDATE SET state = 'sync', batch_id = NULL, record_id = NULL, updated_at = now()
         WHERE llm_batch_items.state NOT IN ('in_batch', 'succeeded')`,
      [this.phase, hashes],
    );
  }

  /** Send what this run captured as one batch job, within `maxUsd`: held, priced and booked in the lane's own database, whichever else the process has open. */
  submit(maxUsd: number): Promise<SubmitReport> {
    return runWithLedger(this.engine, () => this.submitCaptured(maxUsd));
  }

  private async submitCaptured(maxUsd: number): Promise<SubmitReport> {
    const all = [...this.captured.entries()];
    this.captured.clear();
    const report: SubmitReport = { captured: all.length, submitted: 0, toSync: 0, deferred: 0, reservedUsd: 0, refused: null, error: null };
    if (all.length === 0) return report;
    if (all.length < BATCH_MIN_RECORDS) {
      await this.toSync(all.map(([h]) => h));
      report.toSync = all.length;
      return report;
    }
    const picked: Array<[hash: string, input: SonnetCallInput, maxUsd: number]> = [];
    let total = 0;
    let price: ModelPricing | null = null;
    let hold: BatchHold | null;
    try {
      assertBedrockOpen(this.model);
      hold = await holdBatchSpend(this.spendCall(), () => {
        price = priceFor(this.model);
        if (price === null) throw new Error(`model '${this.model}' has no price; nothing was sent`);
        for (const entry of all) {
          if (picked.length >= BATCH_MAX_RECORDS) break;
          const w = worstUsd(this.model, entry[1]);
          if (total + w > maxUsd) break;
          picked.push([...entry, w]);
          total += w;
        }
        return picked.length < BATCH_MIN_RECORDS ? null : total;
      });
    } catch (err) {
      report.refused = errText(err);
      report.deferred = all.length;
      return report;
    }
    if (hold === null) {
      // No budget for a whole batch: the normal route spends call by call under the same caps.
      await this.toSync(all.map(([h]) => h));
      report.toSync = all.length;
      return report;
    }
    let sentUsd = 0;
    try {
      sentUsd = await this.sendHeld(all.length, picked, price, total, hold, report);
    } finally {
      hold.end(sentUsd);
    }
    report.reservedUsd = sentUsd;
    if (sentUsd === 0) report.deferred = all.length;
    return report;
  }

  /** Claim, write and send what `hold` covers. The most the sent requests can cost; 0 when it is certain that no job started: the hold and the requests are free again. */
  private async sendHeld(
    captured: number, picked: ReadonlyArray<[hash: string, input: SonnetCallInput, maxUsd: number]>,
    price: ModelPricing | null, total: number, hold: BatchHold, report: SubmitReport,
  ): Promise<number> {
    const token = randomUUID().replace(/-/g, "");
    const claim = this.engine.transaction(async (tx) => {
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO llm_batch_jobs (phase, model, client_token, bucket, input_key, output_prefix, records, reservation_id, reserved_usd, price)
         VALUES ($1, $2, $3, $4, '', '', $5, $6, $7, $8::text::jsonb) RETURNING id::text AS id`,
        [this.phase, this.model, token, this.cfg.bucket, picked.length, hold.id, total.toFixed(6), JSON.stringify(price)],
      );
      const id = ins.rows[0]!.id;
      const inputKey = `${this.cfg.prefix}${id}/input.jsonl`;
      const outputPrefix = `${this.cfg.prefix}${id}/out/`;
      // Only requests still free: one another run sent or got answered since the capture stays there.
      const got = await tx.query<{ h: string; max: number }>(
        `INSERT INTO llm_batch_items (phase, request_hash, state, batch_id, record_id, attempts, max_usd)
         SELECT $1, h, 'in_batch', $3, 'R' || lpad(n::text, 7, '0'), 1, m::numeric
           FROM unnest($2::text[], $4::text[]) WITH ORDINALITY AS u(h, m, n)
         ON CONFLICT (phase, request_hash) DO UPDATE
           SET state = 'in_batch', batch_id = $3, record_id = EXCLUDED.record_id, max_usd = EXCLUDED.max_usd,
               attempts = llm_batch_items.attempts + 1, result = NULL, updated_at = now()
           WHERE llm_batch_items.state NOT IN ('in_batch', 'succeeded')
         RETURNING request_hash AS h, max_usd::float8 AS max`,
        [this.phase, picked.map(([h]) => h), id, picked.map(([, , m]) => m.toFixed(6))],
      );
      if (got.rows.length < BATCH_MIN_RECORDS) throw new TooFewClaimed();
      const usd = Number(got.rows.reduce((sum, r) => sum + r.max, 0).toFixed(6));
      await tx.query(
        `UPDATE llm_batch_jobs SET input_key = $2, output_prefix = $3, records = $4, reserved_usd = $5 WHERE id = $1`,
        [id, inputKey, outputPrefix, got.rows.length, usd],
      );
      // What another run took is held there.
      await tx.query(
        `UPDATE mcp_spend_reservations SET estimated_cents = LEAST(estimated_cents, $2::numeric * 100) WHERE reservation_id = $1 AND status = 'pending'`,
        [hold.id, usd],
      );
      return { id, inputKey, outputPrefix, usd, claimed: new Set(got.rows.map((r) => r.h)) };
    });
    let job: Awaited<typeof claim>;
    try {
      job = await claim;
    } catch (err) {
      await releaseReservation(this.engine, hold.id);
      if (!(err instanceof TooFewClaimed)) throw err;
      return 0;
    }
    const lines = picked.flatMap(([hash, input], i) => !job.claimed.has(hash) ? [] : JSON.stringify({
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
      await this.failJob(job.id, hold.id, `S3 put failed: ${errText(err)}`);
      report.error = `the batch input could not be written: ${errText(err)}`;
      return 0;
    }
    const sentJob: SentJob = {
      id: job.id, client_token: token, model: this.model, bucket: this.cfg.bucket,
      input_key: job.inputKey, output_prefix: job.outputPrefix, reservation_id: hold.id,
    };
    try {
      await this.create(sentJob, hold.day);
    } catch (err) {
      report.error = errText(err);
      if (neverStarted(err)) return 0;
    }
    report.submitted = job.claimed.size;
    report.deferred = captured - job.claimed.size;
    return job.usd;
  }

  /** The request of one job, the same on every send: the stored model and bucket, whatever this run is set to. */
  private jobRequest(job: SentJob): CreateJobRequest {
    return {
      clientRequestToken: job.client_token,
      jobName: `memrain-${this.phase.replace(/[^a-z0-9-]/gi, "-")}-${job.id}`.slice(0, 63),
      modelId: job.model,
      roleArn: this.cfg.roleArn,
      inputS3Uri: `s3://${job.bucket}/${job.input_key}`,
      outputS3Uri: `s3://${job.bucket}/${job.output_prefix}`,
    };
  }

  /**
   * Settle a send whose job ARN was never stored. Time alone does not say that
   * Bedrock refused it, so its job list decides: a job found there is taken
   * over (returns its ARN); one it does not show is released once old. Pickup
   * never sends it: that needs the limits of the day it would leave on, which
   * only `submit` checks. Until one of these decides, the job keeps its hold and
   * its requests and is reported as unresolved: also when the list cannot be read.
   */
  private async reconcile(job: JobRow, report: PickupReport): Promise<string | null> {
    const keep = async (why: string): Promise<null> => {
      const error = `unresolved: Bedrock never confirmed this send and ${why}`;
      await this.engine.query(`UPDATE llm_batch_jobs SET error = $2 WHERE id = $1 AND status = 'submitting'`, [job.id, error.slice(0, 1000)]);
      report.unresolved += 1;
      report.errors.push(`batch job ${job.id}: ${error}`);
      return null;
    };
    let arn: string | null;
    try {
      arn = await this.transport.findJob(this.jobRequest(job));
    } catch (err) {
      return keep(`its job list could not be read (${errText(err)}); kept, not sent again`);
    }
    if (arn) {
      await this.engine.query(
        `UPDATE llm_batch_jobs SET job_arn = $2, status = 'submitted', submitted_at = created_at, error = NULL WHERE id = $1 AND status = 'submitting'`,
        [job.id, arn],
      );
      return arn;
    }
    if (ageMs(job.created_at) <= UNCONFIRMED_RELEASE_MS) {
      return keep("its job list does not show it; kept until 25 hours old, then its requests go out in a new batch under that day's limits");
    }
    if (await this.failJob(job.id, job.reservation_id, "not in Bedrock's job list; released", "released")) {
      await this.transport.deleteObject(job.bucket, job.input_key).catch((err) => report.errors.push(`batch job ${job.id}: ${errText(err)}`));
      report.released += 1;
    }
    return null;
  }

  /**
   * CreateModelInvocationJob under the job's fixed token. Writing the file and
   * signing in may have taken long, so whether the run was stopped and whether
   * the day of the hold is over is asked as the request leaves. A send that
   * certainly started nothing fails the job; anything else leaves it for pickup.
   */
  private async create(job: SentJob, heldOn: Date): Promise<void> {
    try {
      const { jobArn } = await this.transport.createJob(this.jobRequest(job), () => {
        if (!coversToday(heldOn)) throw new NotSentError("the day its cost was checked for ended before the batch was sent; it goes out on the next run");
        try {
          assertBedrockOpen(job.model);
        } catch (err) {
          throw new NotSentError(errText(err));
        }
      });
      await this.engine.query(
        `UPDATE llm_batch_jobs SET job_arn = $2, status = 'submitted', submitted_at = now(), error = NULL WHERE id = $1 AND status = 'submitting'`,
        [job.id, jobArn],
      );
    } catch (err) {
      if (neverStarted(err)) await this.dropUnsent(job, errText(err));
      throw err;
    }
  }

  /** Close a job that certainly never started and delete its input. */
  private async dropUnsent(job: SentJob, why: string): Promise<void> {
    if (await this.failJob(job.id, job.reservation_id, why)) {
      await this.transport.deleteObject(job.bucket, job.input_key).catch(() => undefined);
    }
  }

  /**
   * The job never ran: close it, release its hold and send its requests back
   * (another batch or the normal route), all or nothing. A closed job is never
   * looked at again, so a request left behind on one would wait for ever.
   * False when the job is no longer unconfirmed: another run settled it.
   */
  private async failJob(id: string, reservationId: string | null, error: string, status: "failed" | "released" = "failed"): Promise<boolean> {
    return this.engine.transaction(async (tx) => {
      const closed = await tx.query<{ id: string }>(
        `UPDATE llm_batch_jobs SET status = $3, error = $2, ended_at = now(), settled_usd = 0
          WHERE id = $1 AND status = 'submitting' RETURNING id::text AS id`,
        [id, error.slice(0, 1000), status],
      );
      if (closed.rows.length === 0) return false;
      if (reservationId) await releaseReservation(tx, reservationId);
      await this.returnUnanswered(tx, id);
      return true;
    });
  }

  /** Requests of job `id` with no answer: one more batch, then the normal route. */
  private async returnUnanswered(tx: Engine, id: string): Promise<number> {
    const r = await tx.query<{ id: string }>(
      `UPDATE llm_batch_items
          SET state = CASE WHEN attempts >= $2 THEN 'sync' ELSE 'retry' END,
              batch_id = NULL, record_id = NULL, updated_at = now()
        WHERE batch_id = $1 AND state = 'in_batch'
        RETURNING id::text AS id`,
      [id, MAX_BATCH_ATTEMPTS],
    );
    return r.rows.length;
  }

  /** Collect every ended job of this phase and look up sends left unconfirmed. Sends nothing. */
  pickup(): Promise<PickupReport> {
    return runWithLedger(this.engine, () => this.collectEnded());
  }

  /** Collect one job that is known to have ended. False when another run settled it meanwhile; throws OutputMissing while its file is not there. */
  async collectNow(job: JobRow): Promise<boolean> {
    const report = emptyPickup();
    await runWithLedger(this.engine, () => this.collect(job, (job.job_arn ?? "").split("/").pop() ?? "", { status: job.provider_status ?? "" }, report));
    return report.collected > 0;
  }

  private async collectEnded(): Promise<PickupReport> {
    const report = emptyPickup();
    await this.engine.query(
      `DELETE FROM llm_batch_items
        WHERE phase = $1 AND state <> 'in_batch' AND updated_at < now() - ($2::int * interval '1 day')`,
      [this.phase, ITEM_RETENTION_DAYS],
    );
    report.unanswered += await returnStranded(this.engine, this.phase);
    const jobs = (await this.engine.query<JobRow>(
      `SELECT ${JOB_COLUMNS}
         FROM llm_batch_jobs WHERE phase = $1 AND status IN ('submitting', 'submitted') ORDER BY id`,
      [this.phase],
    )).rows;
    for (const job of jobs) {
      report.jobsChecked += 1;
      try {
        const arn = job.status === "submitting" ? await this.reconcile(job, report) : job.job_arn ?? "";
        if (arn === null) continue;
        const jobId = arn.split("/").pop() ?? "";
        const state = await this.transport.getJob(jobId);
        if (!ENDED.has(state.status)) {
          await this.engine.query(`UPDATE llm_batch_jobs SET provider_status = $2 WHERE id = $1`, [job.id, state.status]);
          if (state.status !== "Stopping" && ageMs(job.submitted_at ?? job.created_at) > STOP_AFTER_MS) {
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
   * it waits for a later pickup, and after OUTPUT_WAIT_MS for the owner
   * (`missingOutputs`). One that ended without every answer books what was
   * answered and keeps the maximum of each request whose cost is unknown; the
   * requests left over stay where they are until `returnStranded` frees them.
   * A job sent before prices were kept (migration 283) whose model has none now
   * is booked with its tokens, an unknown cost and its whole hold.
   */
  private async collect(job: JobRow, jobId: string, state: { status: string; message?: string }, report: PickupReport): Promise<void> {
    const outKey = `${job.output_prefix}${jobId}/input.jsonl.out`;
    const text = await this.transport.getObject(job.bucket, outKey);
    if (text === null && (state.status === "Completed" || state.status === "PartiallyCompleted")) {
      await this.engine.query(
        `UPDATE llm_batch_jobs SET provider_status = $2, ended_at = COALESCE(ended_at, now()) WHERE id = $1 AND status = 'submitted'`,
        [job.id, state.status],
      );
      throw new OutputMissing(`Bedrock reports ${state.status}, but its output ${outKey} is not there yet; collected on a later run`);
    }
    const price = jobPrice(job);
    const records = readOutput(text ?? "", (what) => report.errors.push(`batch job ${job.id}: ${what}`));
    const booked = await this.engine.transaction(async (tx) => {
      const claim = await tx.query<{ id: string }>(
        `UPDATE llm_batch_jobs SET status = 'completed', provider_status = $2, ended_at = now(), error = $3
          WHERE id = $1 AND status = 'submitted' RETURNING id::text AS id`,
        [job.id, state.status, state.message ? state.message.slice(0, 1000) : null],
      );
      if (claim.rows.length === 0) return null;
      const expected = (await tx.query<{ id: string; max: number | null }>(
        `SELECT record_id AS id, max_usd::float8 AS max FROM llm_batch_items WHERE batch_id = $1 AND state = 'in_batch'`, [job.id],
      )).rows;
      const usage = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 };
      let counted = 0;
      let sum = 0;
      const answers: Array<[id: string, answer: string]> = [];
      /** The maximum of each request whose cost the output does not name. */
      const open: Array<number | null> = [];
      for (const { id, max } of expected) {
        const out = records.get(id);
        records.delete(id);
        const u = countedUsage(out?.usage);
        // Every answered record billed, whether or not its answer is usable;
        // priced as the job was held, at the model it ran, which a later run may have changed.
        const usd = u && price ? reportedCostUsd(job.model, u, price) * BATCH_RATE : undefined;
        if (usd === undefined) open.push(max);
        else sum += usd;
        if (u) {
          counted += 1;
          usage.inputTokens += u.inputTokens;
          usage.outputTokens += u.outputTokens;
          usage.cacheReadInputTokens += u.cacheReadInputTokens ?? 0;
          usage.cacheWriteInputTokens += u.cacheWriteInputTokens ?? 0;
        }
        if (!out) continue;
        const answer: StoredAnswer = {
          text: responseText(out.output?.message?.content) ?? "",
          ...(out.stopReason ? { stopReason: out.stopReason } : {}),
          ...(u ? { inputTokens: promptTokensOf(u), outputTokens: u.outputTokens } : {}),
          usd: usd ?? null,
        };
        answers.push([id, JSON.stringify(answer)]);
      }
      if (records.size > 0) report.errors.push(`batch job ${job.id}: ${records.size} output line(s) name no request of this batch; ignored`);
      await tx.query(
        `UPDATE llm_batch_items i
            SET state = 'succeeded', result = v.r::jsonb, updated_at = now()
           FROM unnest($2::text[], $3::text[]) AS v(rid, r)
          WHERE i.batch_id = $1 AND i.record_id = v.rid AND i.state = 'in_batch'`,
        [job.id, answers.map(([id]) => id), answers.map(([, a]) => a)],
      );
      const unanswered = expected.length - answers.length;
      const uncounted = answers.length - counted;
      const known = ledgerUsd(sum);
      const allUnknown = open.length > 0 && open.length === expected.length;
      const notes = [
        ...(price ? [] : [`Its cost is unknown: '${job.model}' has no price and the one it was sent at was not kept. What was set aside for it counts until midnight UTC.`]),
        ...(uncounted === 0 ? [] : [`${uncounted} of ${expected.length} requests were answered without their token counts. What they cost is unknown, so the most they can cost ` +
          "stays set aside until the UTC day it was taken on is over."]),
        ...(unanswered === 0 ? [] : [`${unanswered} of ${expected.length} requests came back without an answer. What they cost is unknown, so the most they can cost ` +
          `stays set aside until the UTC day it was taken on is over; then they are sent again.${state.message ? ` Bedrock: ${state.message}` : ""}`]),
      ];
      if (!price) report.errors.push(`batch job ${job.id}: ${notes[0]}`);
      await tx.query(`UPDATE llm_batch_jobs SET settled_usd = $2, error = COALESCE($3, error) WHERE id = $1`,
        [job.id, allUnknown ? null : known.toFixed(6), notes.length === 0 ? null : notes.join(" ").slice(0, 1000)]);
      const hold = (await tx.query<{ at: string | Date; usd: number; phase: string | null }>(
        `SELECT created_at AS at, estimated_cents::float8 / 100 AS usd, phase FROM mcp_spend_reservations WHERE reservation_id = $1`, [job.reservation_id],
      )).rows[0];
      const heldUsd = hold?.usd ?? Number(job.reserved_usd);
      // A job sent before maxima were kept (migration 283) keeps the rest of its hold.
      const openUsd = !price ? heldUsd : open.length === 0 ? null
        : open.includes(null) ? Math.max(0, heldUsd - known) : open.reduce<number>((sum, m) => sum + m!, 0);
      await settleBatchSpend(tx, this.spendCall(job.model), job.reservation_id, heldUsd, new Date(hold?.at ?? job.created_at), counted > 0 ? usage : undefined, price ? known : null,
        { usd: openUsd, uncounted: counted < expected.length, phase: hold?.phase ?? null });
      return { answers: answers.length, unanswered, unknown: open.length, usd: allUnknown ? null : known };
    });
    if (!booked) return;
    for (const key of [job.input_key, outKey, `${job.output_prefix}${jobId}/manifest.json.out`]) {
      await this.transport.deleteObject(job.bucket, key).catch((err) => report.errors.push(`batch job ${job.id}: ${errText(err)}`));
    }
    report.collected += 1;
    report.answers += booked.answers;
    report.unanswered += booked.unanswered;
    report.unknownCost += booked.unknown;
    if (booked.usd !== null) report.settledUsd = (report.settledUsd ?? 0) + booked.usd;
    else report.settledUsd ||= null;
  }
}

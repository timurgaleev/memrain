/**
 * The AWS calls the Bedrock batch lane makes, over plain `fetch` signed with
 * Signature Version 4: put, get and delete one S3 object, and create, find,
 * read and stop one Bedrock model invocation job. Seven requests do not justify two more SDK
 * clients in the image; credentials come from the same provider chain the
 * Bedrock runtime client uses.
 */
import { createHash, createHmac } from "node:crypto";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { bedrockClientConfig } from "../gateway.ts";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) => createHmac("sha256", key).update(data).digest();

/** RFC 3986 encoding, as SigV4 wants it: only A-Z a-z 0-9 - _ . ~ stay as they are. */
function rfc3986(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

export interface SignInput {
  method: string;
  url: URL;
  region: string;
  service: string;
  headers: Record<string, string>;
  body: string;
  credentials: AwsCredentials;
  now: Date;
}

/**
 * Sign a request (SigV4, single chunk). Returns the headers to send:
 * the caller's, plus host, x-amz-date, x-amz-content-sha256, the session
 * token when there is one, and authorization. `url.pathname` is used as the
 * canonical URI as given, so the caller encodes each segment once.
 */
export function signV4(input: SignInput): Record<string, string> {
  const amzDate = input.now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(input.body);
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(input.headers).map(([k, v]) => [k.toLowerCase(), v.trim()])),
    host: input.url.host,
    "x-amz-date": amzDate,
    ...(input.service === "s3" ? { "x-amz-content-sha256": payloadHash } : {}),
    ...(input.credentials.sessionToken ? { "x-amz-security-token": input.credentials.sessionToken } : {}),
  };
  const names = Object.keys(headers).sort();
  const query = [...input.url.searchParams.entries()]
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonical = [
    input.method,
    input.url.pathname || "/",
    query,
    names.map((n) => `${n}:${headers[n]}\n`).join(""),
    names.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonical)].join("\n");
  const kDate = hmac(`AWS4${input.credentials.secretAccessKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, input.region), input.service), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
  headers.authorization =
    `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  return headers;
}

/** What the lane needs from AWS; tests pass an in-memory fake. */
export interface BatchTransport {
  putObject(bucket: string, key: string, body: string): Promise<void>;
  /** The object's text, or null when it does not exist. */
  getObject(bucket: string, key: string): Promise<string | null>;
  deleteObject(bucket: string, key: string): Promise<void>;
  /**
   * CreateModelInvocationJob; the same clientRequestToken never makes a second
   * job. `beforeSend` is called right before the request leaves, with nothing
   * awaited in between: when it throws, nothing was sent.
   */
  createJob(req: CreateJobRequest, beforeSend: () => void): Promise<{ jobArn: string }>;
  /**
   * ListModelInvocationJobs: the ARN of the job this account already has for
   * that request, or null when the whole list shows none. Matched by the
   * client token, or by the input object (one per job) when the list names no token.
   */
  findJob(req: Pick<CreateJobRequest, "jobName" | "clientRequestToken" | "inputS3Uri">): Promise<string | null>;
  /** GetModelInvocationJob by job id (the last segment of its ARN). */
  getJob(jobId: string): Promise<{ status: string; message?: string }>;
  /** StopModelInvocationJob: Bedrock ends the job and bills only what it processed. */
  stopJob(jobId: string): Promise<void>;
}

export interface CreateJobRequest {
  clientRequestToken: string;
  jobName: string;
  modelId: string;
  roleArn: string;
  inputS3Uri: string;
  outputS3Uri: string;
}

/**
 * An AWS call without a usable answer. `refused`: AWS said no, throttling
 * included, so nothing started. Not so for a 5xx, a request timeout or a success
 * we could not read: the job may exist.
 */
export class AwsCallError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "AwsCallError";
  }
  get refused(): boolean {
    return this.status >= 400 && this.status < 500 && this.status !== 408;
  }
}

/** The request never left this machine, so nothing started. */
export class NotSentError extends Error {}

const TIMEOUT_MS = 60_000;

/** The production transport: signed fetches in `region`. */
export function awsBatchTransport(region: string, credentials?: () => Promise<AwsCredentials>): BatchTransport {
  let creds = credentials;
  const resolveCreds = async (): Promise<AwsCredentials> => {
    if (!creds) {
      const client = new BedrockRuntimeClient({ region, ...bedrockClientConfig(TIMEOUT_MS) });
      const provider = client.config.credentials;
      creds = async () => provider();
    }
    return creds();
  };
  const send = async (service: string, method: string, url: URL, body = "", extra: Record<string, string> = {}, beforeSend?: () => void): Promise<Response> => {
    const credentials = await resolveCreds().catch((err) => { throw new NotSentError(err instanceof Error ? err.message : String(err)); });
    const headers = signV4({ method, url, region, service, headers: extra, body, credentials, now: new Date() });
    delete headers.host;
    beforeSend?.();
    return fetch(url, { method, headers, ...(body ? { body } : {}), signal: AbortSignal.timeout(TIMEOUT_MS) });
  };
  const fail = async (r: Response, what: string): Promise<never> => {
    const text = (await r.text().catch(() => "")).slice(0, 2000);
    const code = /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? r.headers.get("x-amzn-errortype")?.split(":")[0] ?? `${r.status}`;
    // The body may quote a resource name, never a credential: keep the code and a short message.
    const msg = /<Message>([^<]+)<\/Message>/.exec(text)?.[1] ?? (/"message"\s*:\s*"([^"]{0,300})"/i.exec(text)?.[1] ?? "");
    throw new AwsCallError(r.status, code, `${what}: ${code}${msg ? ` (${msg})` : ""}`);
  };
  const s3Url = (bucket: string, key: string) =>
    new URL(`https://${bucket}.s3.${region}.amazonaws.com/${key.split("/").map(rfc3986).join("/")}`);
  const bedrock = `https://bedrock.${region}.amazonaws.com`;
  return {
    async putObject(bucket, key, body) {
      const r = await send("s3", "PUT", s3Url(bucket, key), body, { "content-type": "application/jsonl" });
      if (!r.ok) await fail(r, "S3 put");
    },
    async getObject(bucket, key) {
      const r = await send("s3", "GET", s3Url(bucket, key));
      if (r.status === 404) return null;
      if (!r.ok) await fail(r, "S3 get");
      return r.text();
    },
    async deleteObject(bucket, key) {
      const r = await send("s3", "DELETE", s3Url(bucket, key));
      if (!r.ok && r.status !== 404) await fail(r, "S3 delete");
    },
    async createJob(req, beforeSend) {
      const body = JSON.stringify({
        clientRequestToken: req.clientRequestToken,
        jobName: req.jobName,
        modelId: req.modelId,
        modelInvocationType: "Converse",
        roleArn: req.roleArn,
        inputDataConfig: { s3InputDataConfig: { s3Uri: req.inputS3Uri, s3InputFormat: "JSONL" } },
        outputDataConfig: { s3OutputDataConfig: { s3Uri: req.outputS3Uri } },
        timeoutDurationInHours: 24,
      });
      const r = await send("bedrock", "POST", new URL(`${bedrock}/model-invocation-job`), body, { "content-type": "application/json" }, beforeSend);
      if (!r.ok) await fail(r, "Bedrock CreateModelInvocationJob");
      const out = await r.json() as { jobArn?: unknown };
      if (typeof out.jobArn !== "string") throw new AwsCallError(r.status, "NoJobArn", "Bedrock CreateModelInvocationJob: no jobArn in the answer");
      return { jobArn: out.jobArn };
    },
    async findJob(req) {
      for (let next: string | null = null; ;) {
        const url = new URL(`${bedrock}/model-invocation-jobs`);
        // Set in name order and encoded as signed: a "+" in the token must not go out as a space.
        url.search = [["maxResults", "100"], ["nameContains", req.jobName], ...(next ? [["nextToken", next]] : [])]
          .map(([k, v]) => `${k}=${rfc3986(v!)}`).join("&");
        const r = await send("bedrock", "GET", url);
        if (!r.ok) await fail(r, "Bedrock ListModelInvocationJobs");
        const out = await r.json() as {
          invocationJobSummaries?: Array<{ jobArn?: string; clientRequestToken?: string; inputDataConfig?: { s3InputDataConfig?: { s3Uri?: string } } }>;
          nextToken?: string;
        };
        if (!Array.isArray(out.invocationJobSummaries)) throw new Error("Bedrock ListModelInvocationJobs: no job list in the answer");
        const hit = out.invocationJobSummaries.find((j) => j.clientRequestToken
          ? j.clientRequestToken === req.clientRequestToken
          : j.inputDataConfig?.s3InputDataConfig?.s3Uri === req.inputS3Uri);
        if (hit) {
          if (!hit.jobArn) throw new Error("Bedrock ListModelInvocationJobs: the job has no jobArn");
          return hit.jobArn;
        }
        if (!out.nextToken) return null;
        next = out.nextToken;
      }
    },
    async stopJob(jobId) {
      const r = await send("bedrock", "POST", new URL(`${bedrock}/model-invocation-job/${rfc3986(jobId)}/stop`));
      if (!r.ok) await fail(r, "Bedrock StopModelInvocationJob");
    },
    async getJob(jobId) {
      const r = await send("bedrock", "GET", new URL(`${bedrock}/model-invocation-job/${rfc3986(jobId)}`));
      if (!r.ok) await fail(r, "Bedrock GetModelInvocationJob");
      const out = await r.json() as { status?: unknown; message?: unknown };
      return {
        status: typeof out.status === "string" ? out.status : "Unknown",
        ...(typeof out.message === "string" ? { message: out.message.slice(0, 500) } : {}),
      };
    },
  };
}

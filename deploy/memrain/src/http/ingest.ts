/**
 * POST /ingest — webhook capture endpoint, the non-MCP front door for
 * Apple Shortcuts / Zapier / IFTTT-style capture.
 *
 * Surface:
 *   - auth: an OAuth bearer with the `write` scope (the server ingress
 *     resolves the token to an AuthInfo; static-bearer and anonymous
 *     callers are refused — the OAuth gate IS the trust boundary)
 *   - rate limit: 100 events / 10 s per client key
 *   - byte cap: `MEMRAIN_INGEST_MAX_BYTES` (default 1 MiB), stream-counted
 *   - content types: text-shaped (markdown / plain / html / json; unknown
 *     `text/*` degrades to text/plain), or a document type (PDF, Office,
 *     OpenDocument, `application/rtf`) that is converted to markdown text
 *     before anything is queued; any other binary is 415
 *   - idempotency: same content from the same credential into the same
 *     source is the SAME durable job (job id embeds the SHA-256 content hash,
 *     and the named page or, without one, the UTC day the page is named after)
 *   - response: 202 + job_id — capture is queued, not synchronous. For a
 *     text sent before: the same job_id, `queued: false` and that job's status
 *
 * The heavy lifting happens in the `ingest_capture` job: the worker lands
 * the payload as a page (default slug `inbox/YYYY-MM-DD-<hash6>`) through
 * the SAME page_put dispatch path MCP writes use, so wikilink sync, the
 * search mirror, and tenancy stamping (the caller's write source) all
 * apply. Events always carry `untrusted_payload: true` — the input came
 * over the network from an authenticated but otherwise untrusted source.
 */
import { auditRejection, auditSecrets, guardSecrets, SecretRejectedError, type SecretFinding } from "../core/secret-scan.ts";
import { looksBinary } from "../core/binary-guard.ts";
import { extractText, type ExtractFailureCode } from "../core/file-extract.ts";
import { wellFormJsonbValue } from "../core/well-form.ts";
import { createHash } from "node:crypto";
import type { Engine } from "../core/engine/interface.ts";
import type { Storage } from "../core/storage.ts";
import type { AuthInfo } from "../core/auth-info.ts";
import {
  effectiveWriteSourceIdForIngress,
  isNoSourceSentinel,
  parsePrincipalRef,
} from "../core/auth-info.ts";
import { ownerOnlyWriteClosed, resolveCallerAccess } from "../core/caller-access.ts";
import { InvalidTokenError, OAuthProvider, type PrincipalGrant } from "../core/oauth-provider.ts";
import { LEGACY_HEADER_PREFIX } from "../core/brand.ts";
import { hasScope } from "../core/scope.ts";
import { getPageExact, seedFirstVersion, validateSlug } from "../core/pages.ts";
import { assertCaptureInOrder, captureAddress, capturePlace, defaultSlugForEvent, markCapture, pastEarlierCaptures } from "../core/capture-order.ts";
import { assertImportFits, assertImportUnedited, importAnswer, PageKeptError, saidCut, withCutNote } from "../core/cut-text.ts";
import { OperationError } from "../core/operation-error.ts";
import { purgedRootSql } from "../core/purged-root.ts";
import { holdClaim, Queue } from "../core/jobs/queue.ts";
import { registerHandler } from "../core/jobs/handlers.ts";
import { dispatchTool, slugUnderPrefixes } from "../mcp/dispatch.ts";
import { readBodyWithCap } from "./body_limit.ts";
import { writeRequestLog } from "../mcp/request-log-db.ts";
import { logIngest } from "../core/ingest-log.ts";
import { runWithSpendClient } from "../core/budget.ts";

import { DeferJobError, UnrecoverableJobError, type JobRow } from "../core/jobs/types.ts";
import { INGEST_CAPTURE_JOB_KIND, TRANSCRIPTS_INGEST_JOB_KIND } from "../core/jobs/kinds.ts";
import { parseTranscriptJsonl } from "../core/transcripts/detect.ts";
import { ingestSessions, openQueuedOriginals, prepareSession, sealQueuedOriginals, type PreparedSession } from "../core/transcripts/ingest.ts";
import { allowedSecretFingerprints } from "../core/secret-store.ts";
import { sessionBaseSlug } from "../core/transcripts/render.ts";
import {
  sessionsFromPayload,
  TRANSCRIPT_PUSH_CONTENT_TYPE,
  transcriptPushMaxBytes,
} from "../core/transcripts/push.ts";
import { PUSH_TRANSCRIPT_FORMATS } from "../core/transcripts/types.ts";

export { defaultSlugForEvent, INGEST_CAPTURE_JOB_KIND, TRANSCRIPTS_INGEST_JOB_KIND };

const OWNER_ONLY_WRITE = "this credential's write source is only for the brain owner; bind the credential to the owner, or give it another source";

const DEFAULT_INGEST_MAX_BYTES = 1_048_576; // 1 MiB

/** Max payload bytes for POST /ingest (env-overridable). */
export function ingestMaxBytes(): number {
  const raw = process.env.MEMRAIN_INGEST_MAX_BYTES;
  if (!raw) return DEFAULT_INGEST_MAX_BYTES;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_INGEST_MAX_BYTES;
}

export type IngestContentType =
  | "text/markdown"
  | "text/plain"
  | "text/html"
  | "application/json";

const INGEST_ALLOWED_CONTENT_TYPES: ReadonlySet<IngestContentType> = new Set([
  "text/markdown",
  "text/plain",
  "text/html",
  "application/json",
]);

/** The event shape queued for the `ingest_capture` job. */
export interface IngestionEvent {
  /** Owning source (tenant) — ALWAYS the caller's write source. */
  source_id: string;
  source_kind: "webhook";
  source_uri: string;
  received_at: string;
  content_type: IngestContentType;
  content: string;
  /** SHA-256 hex of `content` — the idempotency key material. */
  content_hash: string;
  /** Always true: network input from an authenticated but untrusted client. */
  untrusted_payload: boolean;
  metadata: Record<string, unknown>;
}

/**
 * Structural boundary validator (run again by the job handler — the queue
 * payload crosses a serialization boundary). Returns a reason string or null.
 */
export function validateIngestionEvent(event: unknown): string | null {
  if (event === null || typeof event !== "object") return "event must be an object";
  const e = event as Record<string, unknown>;
  for (const field of [
    "source_id",
    "source_kind",
    "source_uri",
    "received_at",
    "content",
    "content_hash",
  ] as const) {
    if (typeof e[field] !== "string" || (e[field] as string).length === 0) {
      return `${field} must be a non-empty string`;
    }
  }
  if (
    typeof e.content_type !== "string" ||
    !INGEST_ALLOWED_CONTENT_TYPES.has(e.content_type as IngestContentType)
  ) {
    return `content_type must be one of ${[...INGEST_ALLOWED_CONTENT_TYPES].join(", ")}`;
  }
  if (!Number.isFinite(Date.parse(e.received_at as string))) {
    return "received_at must be an ISO 8601 timestamp";
  }
  if (!/^[0-9a-f]{64}$/.test(e.content_hash as string)) {
    return "content_hash must be 64 lowercase hex characters (SHA-256)";
  }
  if (
    e.metadata !== undefined &&
    (e.metadata === null || typeof e.metadata !== "object" || Array.isArray(e.metadata))
  ) {
    return "metadata must be a plain object when present";
  }
  return null;
}

/** Document types converted to text on arrival, by the extension the extractor expects. */
const INGEST_DOCUMENT_TYPES: ReadonlyMap<string, string> = new Map([
  ["application/pdf", "pdf"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
  ["application/vnd.oasis.opendocument.text", "odt"],
  ["application/vnd.oasis.opendocument.spreadsheet", "ods"],
  ["application/vnd.oasis.opendocument.presentation", "odp"],
  ["application/msword", "doc"],
  ["application/vnd.ms-excel", "xls"],
  ["application/vnd.ms-powerpoint", "ppt"],
  ["application/vnd.ms-outlook", "msg"],
  ["application/rtf", "rtf"],
  ["image/svg+xml", "svg"],
]);

/**
 * What a client is told when its document cannot be converted. The
 * extractor's own reason can carry text from the file (an archive part's
 * name) or from a parser's error, so it goes to the server log instead.
 */
const EXTRACT_REFUSALS: Readonly<Record<ExtractFailureCode, string>> = {
  unsupported: "the body is not a readable document of the declared type",
  oversize: "the document is too large to convert",
  encrypted: "the document is password-protected",
  corrupt: "the document is damaged or could not be read",
  timeout: "converting the document took too long",
  empty: "the document holds no text (scanned pages are not read)",
  cut_short: "the part of the document that is read holds no text",
};

const DEFAULT_EXTRACT_MAX_INFLIGHT = 2;

/** MEMRAIN_INGEST_EXTRACT_MAX_INFLIGHT, a positive integer (default 2). */
export function ingestExtractMaxInFlight(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.MEMRAIN_INGEST_EXTRACT_MAX_INFLIGHT ?? "").trim();
  const n = Number(raw);
  return raw !== "" && Number.isInteger(n) && n > 0 ? n : DEFAULT_EXTRACT_MAX_INFLIGHT;
}

/**
 * Document conversions running now, and the clients running one. Each
 * conversion is a child process with up to MEMRAIN_FILE_EXTRACT_MAX_MEMORY_MB
 * of memory, so the server runs a few at a time and one per client; a request
 * over either limit is told to retry rather than queued.
 */
let extractionsInFlight = 0;
const extractionClients = new Set<string>();

/** The extractor's extension for a declared document type, or null for any other type. */
export function ingestDocumentExtension(declared: string): string | null {
  const base = declared.toLowerCase().split(";")[0]!.trim();
  return INGEST_DOCUMENT_TYPES.get(base) ?? null;
}

/** Map a declared content type onto the closed taxonomy (null = reject 415). */
export function resolveIngestContentType(
  declared: string,
): IngestContentType | null {
  const d = declared.toLowerCase();
  if (d.startsWith("text/markdown")) return "text/markdown";
  if (d.startsWith("text/html")) return "text/html";
  if (d.startsWith("text/plain")) return "text/plain";
  if (d.startsWith("application/json")) return "application/json";
  // Unknown text/* sub-types pass through as text/plain.
  if (d.startsWith("text/")) return "text/plain";
  return null;
}

export interface IngestRouteDeps {
  storage: Storage;
  /** Resolved OAuth identity — undefined means unauthenticated (401). */
  authInfo?: AuthInfo;
  /** Per-client-key limiter (100 events / 10 s in server wiring). */
  allowRequest: () => boolean;
}

function err(status: number, error: string, message: string): Response {
  return Response.json({ error, message }, { status });
}

const INGEST_HEADERS = ["content-type", "source-uri", "slug"] as const;
type IngestHeader = (typeof INGEST_HEADERS)[number];

/**
 * The `x-memrain-<name>` headers, each falling back to its legacy
 * `x-memex-<name>` spelling. A header sent under both names with different
 * values is refused rather than resolved: picking one could land a capture at
 * a slug the sender did not mean.
 */
function readIngestHeaders(req: Request): Record<IngestHeader, string | null> | { ambiguous: string } {
  const out = {} as Record<IngestHeader, string | null>;
  for (const name of INGEST_HEADERS) {
    const current = req.headers.get(`x-memrain-${name}`);
    const legacy = req.headers.get(`${LEGACY_HEADER_PREFIX}${name}`);
    if (current !== null && legacy !== null && current !== legacy) return { ambiguous: `x-memrain-${name}` };
    out[name] = current ?? legacy;
  }
  return out;
}

/**
 * Clients with a transcript push in flight. A push buffers up to the
 * transcript cap, so one at a time per client keeps a single write token from
 * holding many of those buffers at once under the general rate limit.
 */
const transcriptPushesInFlight = new Set<string>();

export async function handleIngestRoute(
  req: Request,
  deps: IngestRouteDeps,
): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }
  if (!deps.allowRequest()) {
    return Response.json(
      {
        error: "rate_limit_exceeded",
        message: "too many /ingest events; backoff and retry",
      },
      { status: 429, headers: { "Retry-After": "10" } },
    );
  }
  const auth = deps.authInfo;
  if (!auth) {
    return err(
      401,
      "unauthorized",
      "POST /ingest requires an OAuth bearer token (write scope)",
    );
  }
  if (!hasScope(auth.scopes ?? [], "write")) {
    return err(
      403,
      "insufficient_scope",
      "POST /ingest requires the 'write' scope",
    );
  }
  if (ownerOnlyWriteClosed(await resolveCallerAccess(() => deps.storage.engine(), auth, auth.isPublic), auth.sourceId)) {
    return err(403, "permission_denied", OWNER_ONLY_WRITE);
  }

  const headers = readIngestHeaders(req);
  // A session log is far larger than a capture, so it gets its own cap; the
  // type is read from the headers before a byte of the body is.
  const pushingTranscript =
    !("ambiguous" in headers) &&
    (headers["content-type"] || req.headers.get("content-type") || "").toLowerCase().startsWith(TRANSCRIPT_PUSH_CONTENT_TYPE);
  // The larger cap is buffered only for a client that may write somewhere.
  if (pushingTranscript && isNoSourceSentinel(effectiveWriteSourceIdForIngress(auth, { failClosed: true }))) {
    return err(403, "permission_denied", "no write source is granted to this client for POST /ingest");
  }
  if (pushingTranscript) {
    if (transcriptPushesInFlight.has(auth.clientId)) {
      return Response.json(
        { error: "push_in_flight", message: "a transcript push from this client is still being read; retry when it finishes" },
        { status: 429, headers: { "Retry-After": "5" } },
      );
    }
    transcriptPushesInFlight.add(auth.clientId);
    try {
      const read = await readBodyWithCap(req, transcriptPushMaxBytes());
      if (!read.ok) return read.response;
      if (read.buf.byteLength === 0) return err(400, "empty_body", "POST /ingest requires a non-empty body");
      return await handleTranscriptPush(deps, auth, read.buf);
    } finally {
      transcriptPushesInFlight.delete(auth.clientId);
    }
  }
  // Folder push asks about a page before it sends a file for it once more: answered below, nothing is stored.
  const asking = req.headers.get("x-memrain-check");
  const read = await readBodyWithCap(req, ingestMaxBytes());
  if (!read.ok) return read.response;
  if (read.buf.byteLength === 0 && asking === null) {
    return err(400, "empty_body", "POST /ingest requires a non-empty body");
  }

  if ("ambiguous" in headers) {
    return err(
      400,
      "ambiguous_header",
      `${headers.ambiguous} and its legacy x-memex- spelling carry different values; send one`,
    );
  }

  // Callers whose transport pins Content-Type (e.g. a JSON-only webhook hop)
  // can declare the intended type via X-Memrain-Content-Type (or the legacy
  // X-Memex-Content-Type).
  const declared = (
    headers["content-type"] ||
    req.headers.get("content-type") ||
    ""
  ).toLowerCase();
  // A document is converted to markdown text below, after the tenancy gates.
  const documentExtension = ingestDocumentExtension(declared);
  const contentType: IngestContentType | null = documentExtension ? "text/markdown" : resolveIngestContentType(declared);
  if (contentType === null) {
    return err(
      415,
      "unsupported_content_type",
      `content_type '${declared}' not supported. Use one of: ` +
        `${[...INGEST_ALLOWED_CONTENT_TYPES, ...INGEST_DOCUMENT_TYPES.keys()].join(", ")}. ` +
        "Image, audio and video content is not supported via POST /ingest.",
    );
  }

  let text = "";
  if (!documentExtension) {
    // The declared type is the caller's word; the bytes are the evidence.
    if (looksBinary(read.buf)) {
      return err(415, "binary_content", "POST /ingest takes text; the body is a binary file");
    }
    // The binary probe reads only the head; a NUL further on would fail the
    // job insert (jsonb refuses U+0000) as a 500.
    text = new TextDecoder().decode(read.buf);
    if (text.includes("\u0000")) {
      return err(400, "invalid_content", "the body carries U+0000; send text");
    }
  }
  const sourceUri = (
    headers["source-uri"] ||
    `mcp-webhook:${auth.clientId}:${Date.now()}`
  ).slice(0, 1024);
  const callerSlug = headers.slug ?? undefined;
  if (callerSlug !== undefined) {
    try {
      validateSlug(callerSlug);
    } catch (e) {
      return err(400, "invalid_slug", e instanceof Error ? e.message : "invalid slug");
    }
  }

  // Tenancy: the event is stamped with the CALLER's write source — a webhook
  // client can never direct a capture into another tenant's source. Fails closed
  // as page_put does: a client with no write source is refused here, not later
  // in the job.
  const writeSourceRaw = effectiveWriteSourceIdForIngress(auth, {
    failClosed: true,
  });
  if (isNoSourceSentinel(writeSourceRaw)) {
    return err(
      403,
      "permission_denied",
      "no write source is granted to this client for POST /ingest",
    );
  }
  // Slug-prefix write fence (oauth_clients.bound_slug_prefixes): the same
  // fence the MCP write gate enforces. A bound client must name a slug and
  // it must fall under its prefixes — otherwise the capture worker would
  // land a page at a fence-evading slug. The prefixes also ride the event
  // metadata so the worker's re-dispatch stays fenced (defense in depth).
  const boundPrefixes = auth.boundSlugPrefixes;
  if (boundPrefixes && boundPrefixes.length > 0) {
    if (!callerSlug || !slugUnderPrefixes(callerSlug, boundPrefixes)) {
      return err(
        403,
        "permission_denied",
        `slug ${JSON.stringify(callerSlug ?? null)} is outside this client's bound prefixes`,
      );
    }
  }

  if (asking !== null) {
    if (callerSlug === undefined) return err(400, "invalid_slug", "x-memrain-check asks about the page named in x-memrain-slug");
    const open = await openToWrites(deps.storage, auth, callerSlug);
    if (!open) return Response.json({ stored_in_part: false, edited: false, text_hash: null });
    const job = await new Queue(deps.storage.engine()).get(captureJobId(auth, writeSourceRaw ?? "default", asking, callerSlug));
    return Response.json({ ...await importAnswer(deps.storage.engine(), callerSlug, writeSourceRaw ?? "default"), ...(job ? sentAnswer(job) : {}) });
  }

  // Converted only after the tenancy gates, so a client with no grant cannot
  // spend the server's time parsing documents. The text then takes the same
  // secret scan as any capture.
  let documentFormat: string | undefined;
  // A client that reads the files itself (folder push) says when it sends only the first part of one.
  const said = req.headers.get("x-memrain-truncated");
  let truncated = said === null ? undefined : said === "1";
  if (documentExtension) {
    if (extractionClients.has(auth.clientId)) {
      return Response.json(
        { error: "extraction_in_flight", message: "a document from this client is still being converted; retry when it finishes" },
        { status: 429, headers: { "Retry-After": "5" } },
      );
    }
    if (extractionsInFlight >= ingestExtractMaxInFlight()) {
      return Response.json(
        { error: "extraction_busy", message: "the server is converting other documents; retry shortly" },
        { status: 429, headers: { "Retry-After": "5" } },
      );
    }
    extractionClients.add(auth.clientId);
    extractionsInFlight++;
    let extracted: Awaited<ReturnType<typeof extractText>>;
    try {
      extracted = await extractText(read.buf, `upload.${documentExtension}`);
    } finally {
      extractionsInFlight--;
      extractionClients.delete(auth.clientId);
    }
    if (!extracted.ok) {
      console.warn(`[memrain] POST /ingest: ${documentExtension} document from ${auth.clientId} refused (${extracted.code}): ${JSON.stringify(extracted.reason)}`);
      return extracted.code === "unsupported"
        ? err(415, "unsupported_document", `the body is not a readable ${documentExtension} document`)
        : Response.json(
          { error: "unextractable_document", reason: extracted.code, message: EXTRACT_REFUSALS[extracted.code] },
          { status: 422 },
        );
    }
    truncated = extracted.truncated;
    text = truncated ? withCutNote(extracted.text) : extracted.text;
    documentFormat = extracted.format;
  }

  // Scanned here, not only when the capture job stores it: the job payload
  // itself sits in the jobs table. Scanned only after the tenancy gates, so a
  // client with no grant learns nothing about the body and leaves no audit row
  // in someone else's ingest_log.
  let content: string;
  let secretFindings: SecretFinding[];
  try {
    const scanned = guardSecrets(text, "POST /ingest body");
    content = scanned.text;
    secretFindings = scanned.findings;
  } catch (e) {
    if (e instanceof SecretRejectedError) {
      void auditRejection(
        deps.storage.engine(),
        e,
        `mcp-webhook:${auth.clientId}`,
        writeSourceRaw ?? "default",
      ).catch(() => {});
    }
    return err(400, "secret_in_content", e instanceof Error ? e.message : "credential in content");
  }
  // Said now, while the sender can still act on it; the job checks again.
  const cut = saidCut(truncated, sourceUri, documentFormat);
  const again = req.headers.get("x-memrain-again");
  if (callerSlug) {
    try {
      await assertImportFits(deps.storage.engine(), callerSlug, { text: content, cut, ...(again === null ? {} : { again: again === "1" }) }, writeSourceRaw ?? "default");
    } catch (e) {
      if (!(e instanceof OperationError)) throw e;
      if (await openToWrites(deps.storage, auth, callerSlug)) {
        return Response.json({ error: e.code, message: e.message, ...(e instanceof PageKeptError && e.nothingNew ? { nothing_new: true } : {}) }, { status: 409 });
      }
    }
  }
  const contentHash = createHash("sha256").update(content, "utf8").digest("hex");
  const event: IngestionEvent = {
    source_id: writeSourceRaw ?? "default",
    source_kind: "webhook",
    source_uri: sourceUri,
    received_at: new Date().toISOString(),
    content_type: contentType,
    content,
    content_hash: contentHash,
    untrusted_payload: true, // ALWAYS true for network input
    metadata: {
      client_id: auth.clientId,
      ...(callerSlug ? { slug: callerSlug } : {}),
      ...(boundPrefixes && boundPrefixes.length > 0
        ? { bound_slug_prefixes: boundPrefixes }
        : {}),
      ...(documentFormat ? { document_format: documentFormat } : {}),
      ...(truncated === undefined ? {} : { truncated }),
    },
  };
  const invalid = validateIngestionEvent(event);
  if (invalid) return err(400, "invalid_event", invalid);

  try {
    const queue = new Queue(deps.storage.engine());
    const address = callerSlug ?? defaultSlugForEvent(event);
    // Idempotency: same content from the same credential into the same source
    // (and the same requested slug) is a single durable job — retries and
    // double-submits collapse, while the same bytes sent to a second slug are
    // a second capture. Without a slug the page is named after the day, so the
    // same words on another day ("call back") are another note.
    const capture = {
      kind: INGEST_CAPTURE_JOB_KIND,
      id: callerSlug ? captureJobId(auth, event.source_id, contentHash, callerSlug)
        : `${captureJobId(auth, event.source_id, contentHash)}:${event.received_at.slice(0, 10)}`,
      payload: {
        event,
        ...(callerSlug ? { slug: callerSlug } : {}),
        // Always here: a job without it was accepted before captures had an order (core/capture-order.ts).
        address,
        // A version made between now and the first run by anybody but an earlier capture refuses the write.
        replaces: await standingAt(deps.storage, address, event.source_id),
        // Which credential queued this, so the worker can re-check it live.
        ...(auth.principal ? { principal: auth.principal } : {}),
      },
    };
    // A file is sent again once what refused it is gone: its page is no longer edited.
    const { job, queued } = cut === undefined
      ? await queue.enqueueIfAbsent(capture).then((r) => ({ job: r.job, queued: r.created }))
      : await queue.enqueueOrRevive(capture).then((r) => ({ job: r.job, queued: r.outcome !== "existing" }));

    // Ingestion audit trail (mig 087): one ingest_log row per ACCEPTED event,
    // so webhook capture runs are inspectable via get_ingest_log alongside
    // importer/absorb runs. Fire-and-forget — never blocks the 202.
    void logIngest(deps.storage.engine(), {
      source_type: "webhook:capture",
      source_ref: sourceUri,
      pages_updated: [],
      summary: `accepted ${read.buf.byteLength}B ${contentType} -> job ${job.id}`,
      source_id: event.source_id,
    }).catch(() => {});
    void auditSecrets(deps.storage.engine(), secretFindings, sourceUri, event.source_id ?? null).catch(() => {});

    // Fail-visible request log (fixed-shape safe params: no caller-controlled
    // keys, no content). Fire-and-forget — never blocks the 202.
    writeRequestLog(deps.storage.engine(), {
      tokenName: auth.clientId,
      agentName: auth.clientId,
      operation: "webhook_ingest",
      latencyMs: 0,
      ok: true,
      params: {
        content_type: contentType,
        content_hash: contentHash,
        bytes: read.buf.byteLength,
        job_id: job.id,
      },
    });

    return Response.json(
      {
        job_id: job.id,
        content_hash: contentHash,
        source_id: event.source_id,
        // 202 also for a text sent before: folder push of earlier releases takes only that for an answer.
        queued,
        status: job.status,
        ...(truncated ? { truncated: true } : {}),
        message: !queued ? sentBefore(job.status) : truncated
          ? "Accepted. The file is longer than the limit: only its first part was read and queued."
          : "Accepted. Event queued for ingestion.",
      },
      { status: 202 },
    );
  } catch (e) {
    console.error(
      "[memrain] POST /ingest queue submission error:",
      e instanceof Error ? e.message : e,
    );
    return err(500, "queue_submission_failed", "could not queue the event");
  }
}

/** What the sender of a text that already has a job is told. */
function sentBefore(status: JobRow["status"]): string {
  if (status === "succeeded") return "This text was sent and stored before. Nothing new was written: a text saved on the page since then stays.";
  if (status === "pending" || status === "running") return "This text was sent before and still waits. Nothing new was queued.";
  return "This text was sent before and was not stored. Nothing new was queued. Whoever runs the server can retry the job.";
}

/** The version of the page a text is accepted for, 0 when there is none, and which page of that address it is. */
async function standingAt(storage: Storage, slug: string, sourceId: string): Promise<{ version: number; page?: string }> {
  const stored = await getPageExact(storage, slug, [sourceId], { withVersion: true, includeDeleted: true });
  return stored === null ? { version: 0 }
    : { version: Number(stored.version) || await seedFirstVersion(storage, slug, sourceId), page: stored.created_at };
}

/**
 * The submitter half of a queued ingest job id: the write source and the
 * credential reference the job runs under. One OAuth client can front several
 * people, so the client id alone would fold a second tenant's identical bytes
 * into the first tenant's job. Hashed so the id carries no token hash and no
 * caller-chosen separator.
 */
function ingestSubmitterKey(sourceId: string, auth: AuthInfo): string {
  const p = auth.principal;
  const identity = JSON.stringify([sourceId, p?.kind ?? null, p?.id ?? null, p && p.kind !== "pat" ? p.client_id : null]);
  return createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 32);
}

/** The id a capture is queued under, which also finds what became of it. */
function captureJobId(auth: AuthInfo, sourceId: string, contentHash: string, slug?: string): string {
  const slugKey = slug ? `:${createHash("sha256").update(slug).digest("hex").slice(0, 16)}` : "";
  return `ingest:webhook:${auth.clientId}:${ingestSubmitterKey(sourceId, auth)}:${contentHash}${slugKey}`;
}

/** True when every part of a session at `base` (`<base>-p<n>`) falls under
 *  one of the prefixes: the prefix must be a directory above the base. */
function sessionUnderPrefixes(base: string, prefixes: readonly string[]): boolean {
  return prefixes.some((p) => base.startsWith(p.endsWith("/") ? p : `${p}/`));
}

/** The conversations with no page any more, not even a deleted one, that nobody keeps out: deleted for good, then let in again. */
async function conversationsGone(engine: Engine, sourceId: string, bases: readonly string[]): Promise<Set<string>> {
  // scope: upstream the addresses of the caller's own log; only which of them are empty is used. No folder fence: a page a
  // folder rule hides is there.
  const r = await engine.query<{ base: string }>(
    `SELECT b.base FROM unnest($1::text[]) AS b(base)
      WHERE NOT EXISTS (SELECT 1 FROM pages WHERE slug = b.base || '-p1') AND ${purgedRootSql("ARRAY[b.base]", "$2")} IS NULL`,
    [bases, sourceId],
  );
  return new Set(r.rows.map((row) => row.base));
}

/**
 * A Codex or Claude Code session log pushed by `memrain transcripts push`.
 * Same gates as a capture (the caller's write source, the slug-prefix fence,
 * a credential scan before anything is queued), then the log is parsed here
 * so an unreadable one is refused now rather than failing in the worker.
 * Errors name counts and reasons, never the log's text.
 */
async function handleTranscriptPush(deps: IngestRouteDeps, auth: AuthInfo, buf: Uint8Array): Promise<Response> {
  if (looksBinary(buf)) {
    return err(415, "binary_content", "a transcript push takes a JSONL session log; the body is a binary file");
  }
  const writeSourceRaw = effectiveWriteSourceIdForIngress(auth, { failClosed: true });
  if (isNoSourceSentinel(writeSourceRaw)) {
    return err(403, "permission_denied", "no write source is granted to this client for POST /ingest");
  }
  const sourceId = writeSourceRaw ?? "default";

  const { sessions, diagnostics } = parseTranscriptJsonl(new TextDecoder().decode(buf), buf.byteLength);
  if (diagnostics.format !== null && !PUSH_TRANSCRIPT_FORMATS.has(diagnostics.format)) {
    return err(415, "unsupported_transcript", "a transcript push takes a Codex or Claude Code session log");
  }
  if (diagnostics.user_turns_missing > 0) {
    return err(
      400,
      "user_turns_missing",
      `read as ${diagnostics.format ?? "unknown"}: assistant turns but no user turn; the session log format may have changed, nothing was queued`,
    );
  }
  if (sessions.length === 0 && diagnostics.empty_sessions > 0 && !diagnostics.format_drift) {
    return Response.json({ ok: true, queued: false, reason: "empty_session", format: diagnostics.format }, { status: 200 });
  }
  if (sessions.length === 0) {
    const reasons = [...new Set(diagnostics.skipped.map((s) => s.reason))].join("; ");
    return err(
      400,
      "transcript_unreadable",
      `no session in ${diagnostics.items} records (format ${diagnostics.format ?? "not recognised"}, ` +
        `${diagnostics.malformed_lines ?? 0} malformed lines${reasons ? `, ${reasons}` : ""}); nothing was queued`,
    );
  }
  if (sessions.some((s) => !PUSH_TRANSCRIPT_FORMATS.has(s.format))) {
    return err(415, "unsupported_transcript", "a transcript push takes a Codex or Claude Code session log");
  }

  const boundPrefixes = auth.boundSlugPrefixes;
  if (boundPrefixes && boundPrefixes.length > 0) {
    const outside = sessions.map(sessionBaseSlug).filter((base) => !sessionUnderPrefixes(base, boundPrefixes));
    if (outside.length > 0) {
      return err(403, "permission_denied", `${outside.length} session(s) fall outside this client's bound prefixes`);
    }
  }

  // Scanned after the tenancy gates, as a capture is: the queued sessions sit
  // in the jobs table, so they hold redacted text only.
  const prepared: PreparedSession[] = [];
  const allow = await allowedSecretFingerprints(deps.storage.engine(), sourceId);
  try {
    for (const s of sessions) prepared.push(prepareSession(s, { allow }));
  } catch (e) {
    if (e instanceof SecretRejectedError) {
      void auditRejection(deps.storage.engine(), e, `transcript-push:${auth.clientId}`, sourceId).catch(() => {});
    }
    return err(400, "secret_in_content", e instanceof Error ? e.message : "credential in content");
  }
  // A `\ud800` or `\u0000` escape in a JSON line becomes a lone surrogate or
  // a NUL only once parsed, so the raw body cannot show it; jsonb refuses both.
  if (prepared.some((p) => JSON.stringify(p.session) !== JSON.stringify(wellFormJsonbValue(p.session)))) {
    return err(400, "invalid_content", "a session carries U+0000 or an unpaired surrogate; nothing was queued");
  }

  const contentHash = createHash("sha256").update(buf).digest("hex");
  const ref = `push:${auth.clientId}:${contentHash.slice(0, 12)}`;
  const sealedOriginals = sealQueuedOriginals(prepared, sourceId, auth.clientId);
  try {
    const queue = new Queue(deps.storage.engine());
    const jobOf = (sent: readonly PreparedSession[]) => ({
      kind: TRANSCRIPTS_INGEST_JOB_KIND,
      id: `ingest:transcript:${auth.clientId}:${ingestSubmitterKey(sourceId, auth)}:${contentHash}`,
      payload: {
        source_id: sourceId,
        client_id: auth.clientId,
        ref,
        sessions: sent.map((p) => p.session),
        ...(sealedOriginals ? { sealed_originals: sealedOriginals } : {}),
        ...(boundPrefixes && boundPrefixes.length > 0 ? { bound_slug_prefixes: boundPrefixes } : {}),
        ...(auth.principal ? { principal: auth.principal } : {}),
      },
    });
    // A log whose job failed is sent again by the next push, as the sender expects.
    let { job, outcome } = await queue.enqueueOrRevive(jobOf(prepared), { freshPayload: true });
    if (outcome === "existing" && job.status === "succeeded") {
      const done = job.result !== null && typeof job.result === "object" ? job.result : {};
      // Earlier releases counted a job as done that had left sessions out.
      const leftOut = ["sessions_older", "sessions_failed", "sessions_rejected"].some((key) => Number(done[key]) > 0);
      const gone = leftOut ? null : await conversationsGone(deps.storage.engine(), sourceId, prepared.map((p) => p.base));
      if (gone === null || gone.size > 0) ({ job, outcome } = await queue.enqueueOrRevive(jobOf(prepared.filter((p) => gone === null || gone.has(p.base))), { freshPayload: true, succeeded: true }));
    }
    const parts = prepared.reduce((n, p) => n + p.parts.length, 0);
    void logIngest(deps.storage.engine(), {
      source_type: "transcripts:push",
      source_ref: ref,
      pages_updated: [],
      summary: `accepted ${buf.byteLength}B ${diagnostics.format} log, ${sessions.length} sessions, ${parts} parts -> job ${job.id}`,
      source_id: sourceId,
    }).catch(() => {});
    for (const p of prepared) {
      void auditSecrets(deps.storage.engine(), p.findings, p.base, sourceId).catch(() => {});
    }
    writeRequestLog(deps.storage.engine(), {
      tokenName: auth.clientId,
      agentName: auth.clientId,
      operation: "webhook_ingest",
      latencyMs: 0,
      ok: true,
      params: { content_type: TRANSCRIPT_PUSH_CONTENT_TYPE, content_hash: contentHash, bytes: buf.byteLength, sessions: sessions.length, parts, job_id: job.id },
    });
    return Response.json(
      {
        job_id: job.id,
        content_hash: contentHash,
        source_id: sourceId,
        format: diagnostics.format,
        sessions: sessions.length,
        parts,
        user_turns: diagnostics.user_turns,
        queued: outcome !== "existing",
        status: job.status,
        message: outcome === "existing" ? sentBefore(job.status) : "Accepted. Transcript queued for ingestion.",
      },
      { status: 202 },
    );
  } catch (e) {
    console.error("[memrain] POST /ingest transcript queue error:", e instanceof Error ? e.message : e);
    return err(500, "queue_submission_failed", "could not queue the transcript");
  }
}

/**
 * Whether this slug is open to the caller's writes, asked of the write path
 * itself with a version no page has, so nothing is written. About a page closed
 * to the caller the route says nothing; the queued job is refused.
 */
async function openToWrites(storage: Storage, authInfo: AuthInfo, slug: string): Promise<boolean> {
  const probe = await dispatchTool(
    storage,
    { name: "page_put", arguments: { slug, markdown_body: "", expected_version: Number.MAX_SAFE_INTEGER } },
    { isPublic: false, authInfo },
  );
  return probe.isError === true && (JSON.parse(probe.content[0]!.text) as { error?: unknown }).error === "version_conflict";
}

const CAPTURE_REFUSED = "refused: ingest_capture: ";
/** What became of the text a client sent last, in the words of a refusal at the door. */
function sentAnswer(job: JobRow): { sent: "waiting" | "stored" } | { sent: "refused"; error: string; message: string } {
  if (job.status === "succeeded") return { sent: "stored" };
  if (job.status === "pending" || job.status === "running") return { sent: "waiting" };
  const said = job.lastError?.startsWith(CAPTURE_REFUSED) ? job.lastError.slice(CAPTURE_REFUSED.length) : "";
  const put = /^page_put (\w+)(?:: |$)/.exec(said);
  return {
    sent: "refused",
    error: put?.[1] ?? "not_stored",
    message: said.slice(put?.[0].length ?? 0) || "The text was accepted but could not be stored on its page. Save the file again to send it once more.",
  };
}

const errorCodeOf = (result: { content?: Array<{ text?: string }> }): unknown => {
  try { return (JSON.parse(result.content?.[0]?.text ?? "{}") as { error?: unknown })?.error; } catch { return undefined; /* Unknown failures remain retryable. */ }
};

const NEWER_TEXT_KEPT = "refused: ingest_capture: page_put version_conflict: the page changed after this capture was accepted, or a capture sent later is already on it, so its text was not written over the newer one";
const SENT_BEFORE_UPDATE = "refused: ingest_capture: This text was sent before the update and its page exists. It was not written; it may already be on the page. Look at the page, then retry the job to write it anyway.";

const INGEST_TERMINAL_CODES: ReadonlySet<string> = new Set([
  "permission_denied", "insufficient_scope", "invalid_params", "secret_detected", "secret_rejected",
  "quarantined", "page_quarantined", "page_shrink_refused", "page_too_large",
]);

/**
 * The write authority a queued job runs under, read from the credential that
 * queued it as it stands now. The payload says WHICH credential (a non-bearer
 * reference), never what it may do: a token revoked, a client deleted, or a
 * grant narrowed away from the write scope or the job's source while the job
 * waited refuses the job for good. A job with no reference predates this and
 * cannot be tied to one credential, so it is refused too; the raw capture
 * stays on the job row.
 */
async function liveWriteAuth(storage: Storage, rawPrincipal: unknown, sourceId: string, job: string): Promise<AuthInfo> {
  const ref = parsePrincipalRef(rawPrincipal);
  if (!ref) throw new UnrecoverableJobError(`refused: ${job}: the job names no principal to re-check`);
  let grant: PrincipalGrant;
  try {
    grant = await new OAuthProvider({ engine: storage.engine() }).resolvePrincipal(ref);
  } catch (e) {
    if (e instanceof InvalidTokenError) throw new UnrecoverableJobError(`refused: ${job}: ${e.message.toLowerCase()}`);
    throw e;
  }
  const { clientName: _clientName, ...live } = grant;
  const auth: AuthInfo = { token: "", ...live, principal: ref, isPublic: false };
  if (!hasScope(auth.scopes, "write")) {
    throw new UnrecoverableJobError(`refused: ${job}: the credential no longer holds the write scope`);
  }
  const writeSource = effectiveWriteSourceIdForIngress(auth, { failClosed: true });
  if (isNoSourceSentinel(writeSource) || (writeSource ?? "default") !== sourceId) {
    throw new UnrecoverableJobError(`refused: ${job}: the credential no longer writes to the job's source`);
  }
  if (ownerOnlyWriteClosed(await resolveCallerAccess(() => storage.engine(), auth, false), sourceId)) {
    throw new UnrecoverableJobError(`refused: ${job}: ${OWNER_ONLY_WRITE}`);
  }
  const source = await storage.engine().query(`SELECT 1 FROM sources WHERE id = $1`, [sourceId]);
  if (source.rows.length === 0) throw new UnrecoverableJobError(`refused: ${job}: the job's source no longer exists`);
  return auth;
}

/**
 * Register the `ingest_capture` worker handler. The capture lands through the
 * SAME `page_put` dispatch path MCP writes use — link sync, search mirror,
 * and on-write extraction all apply — with a synthetic AuthInfo carrying the
 * event's source so tenancy stamping matches the submitting client.
 */
export function registerIngestCaptureHandler(storage: Storage): void {
  registerHandler(INGEST_CAPTURE_JOB_KIND, async (payload, ctx) => {
    const event = payload.event as IngestionEvent | undefined;
    if (!event) throw new UnrecoverableJobError("refused: ingest_capture: payload.event is required");
    const invalid = validateIngestionEvent(event);
    if (invalid) throw new UnrecoverableJobError(`refused: ingest_capture: invalid event: ${invalid}`);

    const slug = captureAddress(payload);

    // The live grant, not the prefixes or client recorded at admission, fences
    // the write: dispatch confines it to the credential's current prefixes.
    const auth = await liveWriteAuth(storage, payload.principal, event.source_id, "ingest_capture");
    if (auth.boundSlugPrefixes && auth.boundSlugPrefixes.length > 0 && !slugUnderPrefixes(slug, auth.boundSlugPrefixes)) {
      throw new UnrecoverableJobError("refused: ingest_capture: the slug is outside the credential's bound prefixes");
    }
    // An abandoned attempt must not write: the one that re-claimed the row will.
    ctx.signal?.throwIfAborted();
    const place = await capturePlace(storage.engine(), ctx.job.id ?? "");
    const writtenBy = `webhook:${auth.clientId}`;
    const saved = (put: Record<string, unknown>) => ({
      slug,
      ...put,
      untrusted_payload: event.untrusted_payload === true,
      source_kind: event.source_kind,
      source_uri: event.source_uri,
    });
    // A capture under a slug already used is that page's next text. The version it replaces is the one it was accepted
    // for, kept with the job, also after a conflict: a later run must not take a newer text for that one. Only an
    // operator's retry reads it anew (Queue.retry).
    let progress = ctx.job.progress ?? {};
    const beforeOrder = payload.address === undefined && progress["accepted_at"] === undefined;
    const pin = async (version: number, page?: string): Promise<number> => {
      progress = { ...progress, replaces_version: version, ...(page === undefined ? {} : { replaces_page: page }) };
      if (ctx.updateProgress && !(await ctx.updateProgress(progress))) throw new Error("ingest_capture: this run lost its claim on the job");
      return version;
    };
    let replaces = beforeOrder ? 0 : progress["replaces_version"] as number;
    if (typeof replaces !== "number") {
      const accepted = progress["accepted_at"] === undefined ? payload.replaces as { version: number; page?: string } | undefined : undefined;
      const { version, page } = accepted ?? await standingAt(storage, slug, event.source_id);
      replaces = await pin(version, page);
    }
    const cut = saidCut(event.metadata?.truncated, event.source_uri, event.metadata?.document_format);
    const write = () => dispatchTool(
      storage,
      {
        name: "page_put",
        arguments: {
          slug,
          markdown_body: event.content,
          written_by: writtenBy,
          ...(typeof cut === "boolean" ? { compiled_truth: { truncated: cut } } : {}),
          // The version is judged under the page's lock (assertCaptureInOrder). Here it would change the arguments the
          // receipt is found by.
          force: true,
          // The same id on every run: a write that was saved is answered from its receipt. The same text sent again
          // after its job was removed is a job of the same id, and a new write.
          ...(ctx.job.id ? { request_id: `ingest:${createHash("sha256").update(`${ctx.job.id} ${place.queued}`).digest("hex")}` } : {}),
        },
      },
      { isPublic: false, authInfo: auth, wholeText: true, ...(cut === undefined ? {} : { keepOwnText: true as const }), beforeWrite: async (tx) => {
        const page = progress["replaces_page"];
        await assertCaptureInOrder(tx, place, { slug, sourceId: event.source_id, version: replaces, page: !beforeOrder && typeof page === "string" ? page : null })
          .catch(async (e: unknown) => {
            // A file held for an edit is sent again once the edit is gone; its sender knows it by this answer.
            if (cut !== undefined && e instanceof OperationError && e.code === "version_conflict") await assertImportUnedited(tx, slug, event.source_id);
            throw e;
          });
        await holdClaim(tx, ctx.job);
        // Under the page's lock, and only for a write that has no receipt yet: an earlier capture this one steps over
        // may hold the complete text.
        await assertImportFits(tx, slug, { text: event.content, cut }, event.source_id);
      }, withinWrite: (tx, written) => markCapture(tx, place, written) },
    );
    let result = await write();
    while (result.isError && errorCodeOf(result) === "version_conflict") {
      const past = beforeOrder ? replaces : await pastEarlierCaptures(storage.engine(), slug, place, replaces);
      if (past === replaces) break;
      replaces = await pin(past);
      result = await write();
    }
    const text = result.content?.[0]?.text ?? "{}";
    if (result.isError) {
      const code = errorCodeOf(result);
      if (code === "version_conflict") {
        const there = await getPageExact(storage, slug, [event.source_id], { withVersion: true });
        if (there?.markdown_body === event.content) return saved({ version_n: Number(there.version), replayed: true });
        throw new UnrecoverableJobError(beforeOrder ? SENT_BEFORE_UPDATE : NEWER_TEXT_KEPT);
      }
      if (typeof code === "string" && INGEST_TERMINAL_CODES.has(code)) {
        // A cut text names the limit it was cut at, so the sender knows what to raise.
        const why = code === "page_shrink_refused" ? `: ${(JSON.parse(text) as { message?: string }).message ?? ""}` : "";
        throw new UnrecoverableJobError(`refused: ingest_capture: page_put ${code}${why}`);
      }
      // The stopped run's claim on the write; it lapses after 15 minutes.
      if (code === "request_in_progress") throw new DeferJobError(new Date(Date.now() + 5 * 60_000), "ingest_capture: an earlier run of this capture may still be writing");
      throw new Error(`ingest_capture: page_put failed: ${text.slice(0, 300)}`);
    }
    let put: Record<string, unknown> = {};
    try {
      put = JSON.parse(text) as Record<string, unknown>;
    } catch {
      /* non-JSON tool output — keep the audit fields below */
    }
    return saved(put);
  });

  // A pushed session log: the ingress already parsed, fenced and scanned it;
  // the shape and the fence are checked again because the payload has been
  // through the queue.
  registerHandler(TRANSCRIPTS_INGEST_JOB_KIND, async (payload, ctx) => {
    const sourceId = payload.source_id;
    if (typeof sourceId !== "string" || sourceId === "") throw new UnrecoverableJobError("refused: transcripts_ingest: payload.source_id is required");
    const sessions = sessionsFromPayload(payload.sessions);
    if (typeof sessions === "string") throw new UnrecoverableJobError(`refused: transcripts_ingest: ${sessions}`);
    const boundRaw = payload.bound_slug_prefixes;
    if (boundRaw !== undefined) {
      if (!Array.isArray(boundRaw) || !boundRaw.every((p) => typeof p === "string")) {
        throw new UnrecoverableJobError("refused: transcripts_ingest: bound_slug_prefixes must be strings");
      }
      if (boundRaw.length > 0 && sessions.some((s) => !sessionUnderPrefixes(sessionBaseSlug(s), boundRaw as string[]))) {
        throw new UnrecoverableJobError("refused: transcripts_ingest: a session falls outside the client's bound prefixes");
      }
    }
    const auth = await liveWriteAuth(storage, payload.principal, sourceId, "transcripts_ingest");
    const live = auth.boundSlugPrefixes;
    if (live && live.length > 0 && sessions.some((s) => !sessionUnderPrefixes(sessionBaseSlug(s), live))) {
      throw new UnrecoverableJobError("refused: transcripts_ingest: a session falls outside the credential's bound prefixes");
    }
    const ref = typeof payload.ref === "string" ? payload.ref : "push";
    const place = await capturePlace(storage.engine(), ctx.job.id ?? "");
    const secretOriginals = openQueuedOriginals(payload.sealed_originals, sourceId, typeof payload.client_id === "string" ? payload.client_id : "");
    const run = () =>
      ingestSessions(storage, sessions, {
        sourceId, ref, remote: true, secretOriginals, place, beforeWrite: (tx) => holdClaim(tx, ctx.job), pushedBy: auth.memberId ? { memberId: auth.memberId } : {},
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    // Paid calls book under who the credential spends as now; the cap is looked
    // up when each call books, so a cap lowered after the push binds the job.
    const result = await runWithSpendClient({ clientId: auth.spendId ?? auth.clientId }, run);
    const unsaved = [...result.rejected.map((r) => ({ code: "secret_rejected", reason: r.reason })), ...result.failed];
    if (unsaved.length > 0) {
      // Failed, so that the same log sent again is run again; what was saved is found unchanged then.
      const why = `transcripts_ingest: ${unsaved.length} of ${result.sessions} session(s) not saved: ${unsaved[0]!.code}: ${unsaved[0]!.reason}`;
      throw unsaved.every((u) => INGEST_TERMINAL_CODES.has(u.code)) ? new UnrecoverableJobError(`refused: ${why}`) : new Error(why);
    }
    return { ...result };
  });
}

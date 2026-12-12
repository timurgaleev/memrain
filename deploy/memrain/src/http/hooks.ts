/**
 * POST /hooks/<integration>/<token> — inbound webhooks from apps that sign
 * nothing (VoiceNotes): the token in the URL is the credential
 * (core/webhooks/tokens.ts). Telegram updates take their own path after the
 * per-client limit (http/telegram-hook.ts).
 *
 * In order, before a byte of the body is read: the per-client limit, the
 * path shape, the token (hash lookup; unknown, revoked or expired, or a
 * member's while she is not enabled, is the same 404 as an unknown
 * integration, so the answer says nothing about which), and the URL's own
 * admission limit, which every matched request is charged. Then the body,
 * capped at 1 MiB and counted as it streams. The event is mapped
 * (core/webhooks/voicenotes-map.ts) and secret-scanned, since the queued
 * payload sits in the jobs table. An event already queued, running or filed
 * (the sender re-delivering it) is answered with that job and costs nothing;
 * anything else is charged to the URL's own volume limit, one per person, so
 * one person's sender cannot spend another's. It is then queued as a durable
 * `webhook_voicenotes` job, carrying the member whose URL took it; the answer
 * is 202 with the job id. A dropped event (another kind, no transcript) is 200
 * with the reason. A job that later fails is visible as a failed job and in
 * the ingest log.
 *
 * The token appears in no log line, error, job or response; every answer is
 * `Cache-Control: no-store`.
 */
import { createHash } from "node:crypto";
import type { Storage } from "../core/storage.ts";
import { auditRejection, auditSecrets, guardSecrets, SecretRejectedError, type SecretFinding } from "../core/secret-scan.ts";
import { Queue } from "../core/jobs/queue.ts";
import { logIngest } from "../core/ingest-log.ts";
import { isWebhookIntegration, resolveWebhookToken, webhookOwnerKey } from "../core/webhooks/tokens.ts";
import { mapVoicenotesEvent } from "../core/webhooks/voicenotes-map.ts";
import { VOICENOTES_WEBHOOK_JOB_KIND, voicenotesClientId, voicenotesJobPayload } from "../core/webhooks/voicenotes-job.ts";
import { readBodyWithCap } from "./body_limit.ts";
import { handleTelegramHook } from "./telegram-hook.ts";
import type { TelegramInbound } from "../core/telegram/inbound.ts";

export const HOOKS_PREFIX = "/hooks/";
export const HOOK_BODY_MAX_BYTES = 1_048_576;
const HOOK_PATH_RE = /^\/hooks\/([a-z][a-z0-9-]{0,31})\/([^/]{1,256})$/;

export interface HookRouteDeps {
  storage: Storage;
  /** The per-client limit, checked before the token lookup; false refuses with 429. */
  allowRequest: () => boolean;
  /**
   * The per-URL limit, keyed `<integration>:<owner key>` and charged only once a
   * token matched and the event is not a re-delivery: a leaked URL gets a volume
   * ceiling, strangers sending bad tokens cannot use it up, and one person's
   * sender cannot use up another's.
   */
  allowAccepted?: (key: string) => boolean;
  /**
   * The per-URL admission limit, keyed like `allowAccepted` and charged for
   * every request whose token matched, before its body is read: re-deliveries
   * included, so a leaked URL sent to from many addresses reads a bounded
   * number of bodies.
   */
  admitUrl?: (key: string) => boolean;
  /** Telegram's own limits, per chat (core/telegram/inbound.ts); `allowAccepted` is not charged for it. */
  telegram?: TelegramInbound;
  /** The sender's rate-limit key, which Telegram's limits charge a failed credential check to. */
  clientKey?: string;
  /** Test seam for the event date fallback. */
  now?: () => Date;
}

const NO_STORE = { "cache-control": "no-store" } as const;
const reply = (body: unknown, status: number, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
const notFound = () => reply({ error: "not_found" }, 404);

/** Whether a path belongs to this route (the guard lets these POSTs through unauthenticated). */
export function isHookPath(pathname: string): boolean {
  return pathname.startsWith(HOOKS_PREFIX);
}

export async function handleHookRoute(req: Request, url: URL, deps: HookRouteDeps): Promise<Response | null> {
  if (!isHookPath(url.pathname)) return null;
  if (req.method !== "POST") return reply({ error: "method_not_allowed" }, 405, { allow: "POST" });
  if (!deps.allowRequest()) return reply({ error: "rate_limit_exceeded" }, 429, { "retry-after": "10" });
  const m = HOOK_PATH_RE.exec(url.pathname);
  // Telegram signs its updates with a secret header next to the path token (http/telegram-hook.ts).
  if (m && m[1] === "telegram") {
    const token = decodeURIComponentSafe(m[2]!);
    if (token === null) return notFound();
    return handleTelegramHook(req, token, {
      storage: deps.storage,
      ...(deps.telegram ? { limits: deps.telegram } : {}),
      ...(deps.clientKey !== undefined ? { clientKey: deps.clientKey } : {}),
    });
  }
  if (!m || !isWebhookIntegration(m[1])) return notFound();
  const integration = m[1];
  const engine = deps.storage.engine();

  try {
    const token = decodeURIComponentSafe(m[2]!);
    const resolved = token === null ? null : await resolveWebhookToken(engine, integration, token);
    if (!resolved) return notFound();
    const { sourceId, memberId } = resolved;
    const clientId = voicenotesClientId(memberId);
    const urlKey = `${integration}:${webhookOwnerKey(memberId)}`;
    const charge = () => !deps.allowAccepted || deps.allowAccepted(urlKey);
    const limited = () => reply({ error: "rate_limit_exceeded" }, 429, { "retry-after": "60" });
    if (deps.admitUrl && !deps.admitUrl(urlKey)) return limited();

    const read = await readBodyWithCap(req, HOOK_BODY_MAX_BYTES);
    if (!read.ok) return new Response(read.response.body, { status: read.response.status, headers: { ...NO_STORE, "content-type": "application/json" } });
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(read.buf));
    } catch {
      return charge() ? reply({ error: "invalid_json" }, 400) : limited();
    }

    const mapped = mapVoicenotesEvent(body, deps.now?.() ?? new Date());
    if (mapped.kind === "drop") return charge() ? reply({ ok: true, accepted: false, reason: mapped.reason }, 200) : limited();
    const page = mapped.page;

    let markdown: string;
    let title: string;
    const findings: SecretFinding[] = [];
    try {
      const scannedBody = guardSecrets(page.markdown, "VoiceNotes webhook transcript");
      const scannedTitle = guardSecrets(page.title, "VoiceNotes webhook title");
      markdown = scannedBody.text;
      title = scannedTitle.text;
      findings.push(...scannedBody.findings, ...scannedTitle.findings);
    } catch (e) {
      if (e instanceof SecretRejectedError) {
        if (!charge()) return limited();
        void auditRejection(engine, e, `webhook:voicenotes:${page.idKey}`, sourceId).catch(() => {});
        return reply({ error: "secret_in_content" }, 422);
      }
      throw e;
    }

    const payload = voicenotesJobPayload(sourceId, { ...page, markdown, title }, memberId);
    const digest = createHash("sha256").update(JSON.stringify(payload), "utf8").digest("hex");
    // One job per distinct event: a re-delivery of one still queued, running or filed is answered with it, uncharged.
    const jobId = `webhook:voicenotes:${digest}`;
    const seen = await engine.query<{ id: string }>(
      `SELECT id FROM jobs WHERE id = $1 AND kind = $2 AND status IN ('pending', 'running', 'succeeded')`,
      [jobId, VOICENOTES_WEBHOOK_JOB_KIND],
    );
    if (seen.rows[0]) return reply({ ok: true, accepted: true, job_id: seen.rows[0].id }, 202);
    if (!charge()) return limited();
    const { job } = await new Queue(engine).enqueueOrRevive({
      kind: VOICENOTES_WEBHOOK_JOB_KIND,
      id: jobId,
      payload: payload as unknown as Record<string, unknown>,
      maxRetries: 5,
    });
    const ref = `voicenotes:${page.idKey}`;
    void logIngest(engine, {
      source_type: "webhook:voicenotes",
      source_ref: ref,
      pages_updated: [],
      summary: `accepted ${page.event} ${read.buf.byteLength}B -> job ${job.id}`,
      source_id: sourceId,
    }).catch(() => {});
    void auditSecrets(engine, findings, ref, sourceId).catch(() => {});
    void engine
      .query(
        `INSERT INTO mcp_request_log (token_name, agent_name, operation, latency_ms, status, params)
         VALUES ($1, $2, $3, $4, $5, $6::text::jsonb)`,
        [clientId, clientId, "webhook_voicenotes", 0, "success",
          JSON.stringify({ event: page.event, bytes: read.buf.byteLength, job_id: job.id })],
      )
      .catch(() => {});
    return reply({ ok: true, accepted: true, job_id: job.id }, 202);
  } catch (e) {
    // A fixed line: the error could quote the request, and the request's URL is the credential.
    console.error(`[memrain] webhook ${integration}: ${e instanceof Error ? e.name : "error"}`);
    return reply({ error: "internal_error" }, 500);
  }
}

function decodeURIComponentSafe(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

/**
 * Admin routes for inbound webhook URLs (core/webhooks/tokens.ts):
 *
 *   GET  /admin/api/webhooks                       each integration's state + the sources
 *   POST /admin/api/webhooks/<integration>/generate {source_id} -> {url}
 *   POST /admin/api/webhooks/<integration>/link     -> {url} of the active link; 404 link_not_kept without a copy of it
 *   POST /admin/api/webhooks/<integration>/rotate   -> {url}; the old URL works for an hour
 *   POST /admin/api/webhooks/<integration>/revoke   ends the URL (and the old one) now
 *   GET  /admin/api/webhooks/voicenotes/events      the latest events of the owner's own URL: queued, filed or failed
 *   GET  /admin/api/webhooks/<integration>/members  ?cursor=&q= a page of members' URLs, by holder and state
 *   POST /admin/api/webhooks/<integration>/members/revoke {member_id} ends a member's URL now
 *
 * Dispatched from handleAdminApi after its gates (admin session, same-origin
 * on writes, post-enroll cooldown); generate, rotate and link give out a credential, and
 * the member switch decides who may, so they also need a fresh passkey
 * step-up (STEP_UP_PATTERNS). Revokes stay open so a leaked URL can be cut off
 * at once. The admin never makes or rotates a member's URL, and the owner's URL
 * never writes into a member's source (webhookTargetRefusal). Unless the owner
 * reads members' data (access.owner_reads_members), a member's URL is listed
 * by holder and state only.
 */
import type { Engine } from "../core/engine/interface.ts";
import {
  currentWebhookToken,
  generateWebhookToken,
  isWebhookIntegration,
  listMemberWebhooks,
  memberVoicenotesOn,
  revokeWebhookToken,
  webhookTargetSources,
  rotateWebhookToken,
  ROTATE_OVERLAP_MS,
  WEBHOOK_INTEGRATIONS,
  WebhookTokenError,
  webhookStatus,
} from "../core/webhooks/tokens.ts";
import { HOOKS_PREFIX } from "./hooks.ts";
import { PAGE_MIRROR_PATH_SQL } from "../core/page-index.ts";
import { VOICENOTES_WEBHOOK_JOB_KIND, voicenotesErrorCode } from "../core/webhooks/voicenotes-job.ts";
import { readBodyWithCap } from "./body_limit.ts";
import { ownerReadsMembersOn } from "../core/member-isolation.ts";
import { MEMBER_ID_RE } from "../core/members.ts";

const MAX_BODY = 4 * 1024;
const ROUTE = /^\/admin\/api\/webhooks\/([a-z][a-z0-9-]{0,31})\/(generate|rotate|revoke|link)$/;
const MEMBERS_ROUTE = /^\/admin\/api\/webhooks\/([a-z][a-z0-9-]{0,31})\/members(\/revoke)?$/;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

const ERRORS: Record<WebhookTokenError["code"], { status: number; message: string }> = {
  already_active: { status: 409, message: "a URL is already active; rotate it to replace it" },
  not_active: { status: 409, message: "no URL is active" },
  unknown_source: { status: 400, message: "unknown source_id" },
  source_not_writable: { status: 400, message: "the webhook cannot write into this source" },
  member_not_ready: { status: 409, message: "the member has no personal source, or is not enabled" },
};

/** The URL path for a token; the page prefixes its own origin when the server has no public URL. */
function hookUrl(publicUrl: string | undefined, integration: string, token: string): { url: string | null; path: string } {
  const path = `${HOOKS_PREFIX}${integration}/${token}`;
  let base = publicUrl ?? "";
  while (base.endsWith("/")) base = base.slice(0, -1);
  return { url: base ? `${base}${path}` : null, path };
}

async function readJson(req: Request): Promise<Record<string, unknown> | null> {
  const read = await readBodyWithCap(req, MAX_BODY);
  if (!read.ok) return null;
  const text = new TextDecoder().decode(read.buf);
  if (text.trim() === "") return {};
  try {
    const v = JSON.parse(text) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface VoicenotesEventView {
  job_id: string;
  /** queued (pending or running), filed (written or unchanged), held (waiting on the owner's review), skipped (a newer event holds the page), failed. */
  state: "queued" | "filed" | "held" | "skipped" | "failed";
  event: string | null;
  slug: string | null;
  /** A filed note that indexing quarantined: in the brain, held out of search until reviewed. */
  search_quarantined: boolean;
  /** Why page_put held a write (e.g. authored_edit); null when it did not. */
  held_reason: string | null;
  /** An open Approvals item (a write-gate hold) exists for the page, so the owner can act there. */
  has_approval: boolean;
  /** A fixed code for a failed job (voicenotesErrorCode); never the transcript. */
  error_code: string | null;
  created_at: string;
  finished_at: string | null;
}

/**
 * The latest webhook_voicenotes jobs of the owner's own URL, newest first: job
 * fields and codes only, never the transcript or title. A member's recordings
 * (a `member_id` in the payload) are hers and never listed here.
 */
export async function voicenotesEvents(engine: Engine, limit: number): Promise<VoicenotesEventView[]> {
  const r = await engine.query<{
    id: string; status: string; event: string | null; slug: string | null; skipped: string | null; outcome: string | null; quarantined: string | null;
    held_reason: string | null; has_approval: boolean;
    last_error: string | null; created_at: string; finished_at: string | null;
  }>(
    `SELECT id, status, payload->>'event' AS event, COALESCE(result->>'slug', payload->>'slug') AS slug,
            result->>'skipped' AS skipped, result->>'outcome' AS outcome, result->>'search_quarantined' AS quarantined,
            CASE WHEN result->>'held_reason' = 'page_deleted' AND NOT EXISTS (
                   SELECT 1 FROM pages p WHERE p.source_id = payload->>'source_id' AND p.deleted_at IS NOT NULL
                      AND p.slug IN (result->>'slug', (SELECT wr.slug FROM webhook_recordings wr
                                                        WHERE wr.integration = 'voicenotes' AND wr.source_id = payload->>'source_id' AND wr.external_id = payload->>'recording_id')))
                 THEN 'page_restored' ELSE result->>'held_reason' END AS held_reason,
            EXISTS (SELECT 1 FROM pages p
                      JOIN documents d ON d.source_id = p.source_id AND d.source_path = ${PAGE_MIRROR_PATH_SQL}
                      JOIN write_gate_holds h ON h.document_id = d.id AND h.source_id = p.source_id AND h.decision IS NULL
                     WHERE p.slug = COALESCE(result->>'slug', payload->>'slug') AND p.source_id = payload->>'source_id') AS has_approval, left(last_error, 300) AS last_error,
            created_at::text AS created_at, finished_at::text AS finished_at
       FROM jobs WHERE kind = $1 AND payload->>'member_id' IS NULL ORDER BY created_at DESC, id LIMIT $2`,
    [VOICENOTES_WEBHOOK_JOB_KIND, limit],
  );
  return r.rows.map((j) => ({
    job_id: j.id,
    state: j.status === "succeeded" ? (j.skipped ? "skipped" : j.outcome === "held" ? "held" : "filed") : j.status === "failed" || j.status === "cancelled" ? "failed" : "queued",
    event: j.event === "recording.created" || j.event === "recording.updated" ? j.event : null,
    slug: j.slug,
    search_quarantined: j.quarantined === "true",
    held_reason: j.held_reason !== null && /^[a-z_]{1,32}$/.test(j.held_reason) ? j.held_reason : null,
    has_approval: j.has_approval === true,
    error_code: j.status === "failed" || j.status === "cancelled" ? voicenotesErrorCode(j.last_error) ?? "error" : null,
    created_at: j.created_at,
    finished_at: j.finished_at,
  }));
}

/**
 * What happened to the last recording sent to the owner's URL, how many earlier ones are still
 * not saved, and how many have a change that was held back. Each counts until
 * that recording is written in that source, a held one by the same event or a
 * newer one, told apart as the importer does: by time, then rank. No address or title, so the card names no meeting.
 */
export async function voicenotesOutcome(engine: Engine) {
  const last = (await voicenotesEvents(engine, 1))[0];
  if (last === undefined) return { last: null, earlier_failed: 0, earlier_held: 0 };
  // scope: operator-only the admin route's own jobs; counts leave it, never a title or an address
  const r = await engine.query<{ failed: number; held: number }>(
    `WITH j AS (
       SELECT id, status, created_at, payload->>'source_id' AS source, payload->>'recording_id' AS recording, result->>'outcome' = 'held' AS held,
              status = 'succeeded' AND result->>'skipped' IS NULL AND result->>'outcome' IS DISTINCT FROM 'held' AS written,
              COALESCE((payload->>'event_at')::timestamptz, created_at) AS event_at, COALESCE((payload->>'event_rank')::int, 0) AS event_rank, finished_at
         FROM jobs WHERE kind = $1 AND payload->>'member_id' IS NULL),
     r AS (
       SELECT (array_agg(id ORDER BY created_at DESC, id))[1] AS id, (array_agg(status ORDER BY created_at DESC, id))[1] IN ('failed', 'cancelled') AS failed,
              COALESCE((array_agg(held ORDER BY event_at DESC, event_rank DESC, finished_at DESC NULLS LAST, created_at DESC) FILTER (WHERE held OR written))[1], false) AS held
         FROM j GROUP BY source, recording)
     SELECT count(*) FILTER (WHERE failed AND id <> $2)::int AS failed,
            count(*) FILTER (WHERE held AND NOT failed AND (id <> $2 OR NOT $3::boolean))::int AS held FROM r`,
    [VOICENOTES_WEBHOOK_JOB_KIND, last.job_id, last.state === "held"],
  );
  const { state, error_code, held_reason, search_quarantined } = last;
  return { last: { state, error_code, held_reason, search_quarantined }, earlier_failed: r.rows[0]?.failed ?? 0, earlier_held: r.rows[0]?.held ?? 0 };
}

export async function handleAdminWebhooks(
  req: Request,
  url: URL,
  engine: Engine,
  publicUrl: string | undefined,
): Promise<Response | null> {
  const p = url.pathname;
  try {
    if (p === "/admin/api/webhooks" && req.method === "GET") {
      const targets = await webhookTargetSources(engine);
      return json({
        webhooks: await Promise.all(WEBHOOK_INTEGRATIONS.map((i) => webhookStatus(engine, i))),
        // Only the sources a webhook may write into (webhookTargetRefusal).
        sources: targets.sources,
        preferred_source_id: targets.preferred,
        rotate_overlap_seconds: ROTATE_OVERLAP_MS / 1000,
        member_voicenotes: await memberVoicenotesOn(engine),
      });
    }
    if (p === "/admin/api/webhooks/voicenotes/events" && req.method === "GET") {
      return json({ events: await voicenotesEvents(engine, 10), ...(await voicenotesOutcome(engine)) });
    }
    const members = MEMBERS_ROUTE.exec(p);
    if (members) {
      const integration = members[1];
      if (!isWebhookIntegration(integration)) return json({ error: "unknown integration" }, 404);
      if (members[2] === undefined && req.method === "GET") {
        const limit = Number(url.searchParams.get("limit") ?? "") || undefined;
        const page = await listMemberWebhooks(engine, integration, {
          ...(limit !== undefined ? { limit } : {}),
          cursor: url.searchParams.get("cursor"),
          query: url.searchParams.get("q"),
        });
        if (await ownerReadsMembersOn(engine)) return json(page);
        return json({ ...page, members: page.members.map((m) => ({ member_id: m.member_id, member_name: m.member_name, state: m.state })) });
      }
      if (members[2] === "/revoke" && req.method === "POST") {
        const body = await readJson(req);
        const memberId = body?.member_id;
        if (typeof memberId !== "string" || !MEMBER_ID_RE.test(memberId)) return json({ error: "member_id is required" }, 400);
        try {
          await revokeWebhookToken(engine, integration, memberId);
        } catch (e) {
          if (e instanceof WebhookTokenError) return json({ error: "not_active", message: "that member has no active URL" }, 404);
          throw e;
        }
        return json({ ok: true });
      }
      return null;
    }
    const m = ROUTE.exec(p);
    if (!m || req.method !== "POST") return null;
    const integration = m[1];
    if (!isWebhookIntegration(integration)) return json({ error: "unknown integration" }, 404);
    const action = m[2];
    const body = await readJson(req);
    if (body === null) return json({ error: "invalid JSON body" }, 400);
    try {
      if (action === "generate") {
        const sourceId = body.source_id;
        if (typeof sourceId !== "string" || sourceId.length === 0 || sourceId.length > 128) return json({ error: "source_id is required" }, 400);
        const r = await generateWebhookToken(engine, integration, sourceId);
        return json({ ok: true, ...hookUrl(publicUrl, integration, r.token), status: r.status });
      }
      if (action === "link") {
        const token = await currentWebhookToken(engine, integration);
        return token === null ? json({ error: "link_not_kept", message: "Memrain has no copy of this link to show" }, 404) : json({ ok: true, ...hookUrl(publicUrl, integration, token) });
      }
      if (action === "rotate") {
        const r = await rotateWebhookToken(engine, integration);
        return json({ ok: true, ...hookUrl(publicUrl, integration, r.token), status: r.status });
      }
      return json({ ok: true, status: await revokeWebhookToken(engine, integration) });
    } catch (e) {
      if (e instanceof WebhookTokenError) return json({ error: e.code, message: e.reason ?? ERRORS[e.code].message }, ERRORS[e.code].status);
      throw e;
    }
  } catch (e) {
    console.error(`[admin-api] webhooks: ${e instanceof Error ? e.message : String(e)}`);
    return json({ error: "Internal error" }, 500);
  }
}

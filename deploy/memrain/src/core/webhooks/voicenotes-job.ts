/**
 * The `webhook_voicenotes` job: one accepted VoiceNotes event written as its
 * recording's page through the same page_put dispatch MCP writes use (secret
 * scan, quarantine, write gate, versions, the per-slug lock), under the
 * webhook's own principal, never the owner's.
 *
 * Who wrote it: `written_by` webhook:voicenotes and principal
 * client:webhook:voicenotes; the write carries the `external` trust ceiling,
 * because a transcript is text from outside the brain whatever source it
 * lands in. A member's URL (the payload's `member_id`) writes as her: it is
 * re-checked here that she is enabled and the target is still her personal
 * source, the write runs under runAsMember (so a disable mid-write refuses
 * it), its principal is member:<id> and its spend books to
 * webhook:voicenotes:member:<id>.
 *
 * Which page: the slug webhook_recordings pins the recording to, else a live
 * `voicenotes/<date>-<id key>` page in the source that belongs to this
 * recording (a note the n8n workflow filed, whatever day; see ownsPage), else the
 * slug the mapping computed. The id key is lossy (`A_B` and `a-b` share
 * one), so a computed slug already holding another recording's page or pin
 * gets a short hash of the raw id appended. A slug is pinned to one recording
 * at most (unique in webhook_recordings), so two recordings never share a page.
 *
 * In what order: the page itself records the newest event applied to it
 * (`voicenotes_event_at` and `voicenotes_event_rank` in its compiled_truth),
 * written in the same transaction as the body. An event reads that marker and
 * the page version in one statement, is skipped when the marker is newer, and
 * otherwise writes with that version as `expected_version`, so a write lands
 * only on the page it judged; a conflict re-reads. A write that fails leaves
 * the marker alone, so a failed newer event never blocks an older one, and
 * when it is retried it still wins by its time. Re-delivering the same event
 * re-puts identical content, which page_put leaves unchanged.
 *
 * Errors carry codes only: never the transcript, the title or the URL.
 */
import type { Storage } from "../storage.ts";
import type { AuthInfo } from "../auth-info.ts";
import { logIngest } from "../ingest-log.ts";
import { registerHandler } from "../jobs/handlers.ts";
import { classifyJobError } from "../jobs/error-classify.ts";
import { VOICENOTES_WEBHOOK_JOB_KIND } from "../jobs/kinds.ts";
import { UnrecoverableJobError } from "../jobs/types.ts";
import { dispatchTool } from "../../mcp/dispatch.ts";
import { runAsMember } from "../member-write-guard.ts";
import { webhookTargetRefusal } from "./tokens.ts";
import { createHash } from "node:crypto";
import {
  frontmatterVoicenotesId,
  VOICENOTES_SLUG_PREFIX,
  VOICENOTES_TAGS,
  voicenotesSafeId,
  type VoicenotesPage,
} from "./voicenotes-map.ts";

export { VOICENOTES_WEBHOOK_JOB_KIND };

export const VOICENOTES_CLIENT_ID = "webhook:voicenotes";

/** The spend client and principal of a person's VoiceNotes writes: the owner's, or a member's own. */
export function voicenotesClientId(memberId: string | null): string {
  return memberId === null ? VOICENOTES_CLIENT_ID : `${VOICENOTES_CLIENT_ID}:member:${memberId}`;
}
export const VOICENOTES_WRITTEN_BY = "webhook:voicenotes";
const INTEGRATION = "voicenotes";
const WRITE_ATTEMPTS = 5;

/** What the job carries: the mapped page and where it goes, nothing else. */
export interface VoicenotesJobPayload {
  source_id: string;
  event: VoicenotesPage["event"];
  recording_id: string;
  id_key: string;
  slug: string;
  title: string;
  markdown: string;
  event_at: string;
  event_rank: 0 | 1;
  /** The member whose URL took the event; absent for the owner's, so his payloads stay as they were. */
  member_id?: string;
}

/**
 * A member's recordings live under `voicenotes/m-<id>/`: page slugs are unique
 * across sources, so two people's recordings with the same id and day must not
 * share one. The owner's keep the `voicenotes/<date>-<id key>` slugs they always had.
 */
function personSlug(slug: string, memberId: string | null): string {
  return memberId === null ? slug : `${VOICENOTES_SLUG_PREFIX}m-${memberId}/${slug.slice(VOICENOTES_SLUG_PREFIX.length)}`;
}

export function voicenotesJobPayload(sourceId: string, page: VoicenotesPage, memberId: string | null = null): VoicenotesJobPayload {
  return {
    ...(memberId !== null ? { member_id: memberId } : {}),
    source_id: sourceId,
    event: page.event,
    recording_id: page.recordingId,
    id_key: page.idKey,
    slug: personSlug(page.slug, memberId),
    title: page.title,
    markdown: page.markdown,
    event_at: page.eventAt,
    event_rank: page.eventRank,
  };
}

/**
 * The webhook's principal: writes to its one source, only under voicenotes/,
 * and holds no admin or operator authority; a member's is bound to her.
 */
export function voicenotesWebhookAuth(sourceId: string, memberId: string | null = null): AuthInfo {
  return {
    token: "",
    clientId: voicenotesClientId(memberId),
    scopes: ["read", "write"],
    sourceId,
    allowedSources: [sourceId],
    boundSlugPrefixes: [VOICENOTES_SLUG_PREFIX],
    budgetUsdPerDay: null,
    isPublic: false,
    ...(memberId !== null ? { memberId } : {}),
  };
}

const ID_KEY_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MEMBER_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
const SLUG_RE = /^voicenotes\/(?:m-([a-z0-9][a-z0-9-]{1,62})\/)?\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/;

function parsePayload(raw: Record<string, unknown>): VoicenotesJobPayload {
  const p = raw as Partial<VoicenotesJobPayload>;
  const strings = ["source_id", "recording_id", "id_key", "slug", "title", "markdown", "event_at"] as const;
  for (const k of strings) {
    if (typeof p[k] !== "string" || p[k].length === 0) throw new UnrecoverableJobError(`refused: webhook_voicenotes: invalid_payload (${k} is required)`);
  }
  if (p.event !== "recording.created" && p.event !== "recording.updated") throw new UnrecoverableJobError("refused: webhook_voicenotes: invalid_payload (event is not a recording event)");
  if (p.member_id !== undefined && (typeof p.member_id !== "string" || !MEMBER_ID_RE.test(p.member_id))) {
    throw new UnrecoverableJobError("refused: webhook_voicenotes: invalid_payload (member_id is not a member id)");
  }
  if (p.event_rank !== 0 && p.event_rank !== 1) throw new UnrecoverableJobError("refused: webhook_voicenotes: invalid_payload (event_rank must be 0 or 1)");
  // A member's slug carries her own id and nobody else's; the owner's carries none.
  const slugMember = SLUG_RE.exec(p.slug!)?.[1];
  if (!ID_KEY_RE.test(p.id_key!) || !SLUG_RE.test(p.slug!) || !p.slug!.endsWith(`-${p.id_key}`) || slugMember !== p.member_id) {
    throw new UnrecoverableJobError("refused: webhook_voicenotes: invalid_payload (the slug is not a voicenotes recording slug)");
  }
  if (Number.isNaN(Date.parse(p.event_at!))) throw new UnrecoverableJobError("refused: webhook_voicenotes: invalid_payload (event_at is not a timestamp)");
  return p as VoicenotesJobPayload;
}

/** The page this recording lives on, by the order in the module docblock. */
async function pinnedSlug(storage: Storage, p: VoicenotesJobPayload): Promise<string | null> {
  const r = await storage.engine().query<{ slug: string }>(
    `SELECT slug FROM webhook_recordings WHERE integration = $1 AND source_id = $2 AND external_id = $3`,
    [INTEGRATION, p.source_id, p.recording_id],
  );
  return r.rows[0]?.slug ?? null;
}

/**
 * Whether a page belongs to the recording. Pages written here carry the raw
 * id in compiled_truth (`voicenotes_id`), compared exactly. A page the n8n
 * workflow filed has only the sanitized frontmatter id, which folds quotes and
 * backslashes together, so it is claimed only by an id sanitizing leaves
 * unchanged (every real VoiceNotes id) and equal to it.
 */
function ownsPage(row: { markdown_body: string; stored_id: string | null }, rawId: string): boolean {
  if (row.stored_id !== null) return row.stored_id === rawId;
  return voicenotesSafeId(rawId) === rawId && frontmatterVoicenotesId(row.markdown_body) === rawId;
}

/** Whether `slug` is free for this recording: no other recording's pin, no page of another recording. */
async function slugFreeFor(storage: Storage, p: VoicenotesJobPayload, slug: string): Promise<boolean> {
  const engine = storage.engine();
  const pinned = await engine.query(
    `SELECT 1 FROM webhook_recordings WHERE integration = $1 AND source_id = $2 AND slug = $3 AND external_id <> $4`,
    [INTEGRATION, p.source_id, slug, p.recording_id],
  );
  if (pinned.rows.length > 0) return false;
  const page = await engine.query<{ markdown_body: string; stored_id: string | null }>(
    `SELECT markdown_body, compiled_truth->>'voicenotes_id' AS stored_id FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL`,
    [slug, p.source_id],
  );
  const row = page.rows[0];
  return row === undefined || ownsPage(row, p.recording_id);
}

/** The computed slug with a short hash of the raw id: distinct for ids the key folds together. */
function collisionSlug(p: VoicenotesJobPayload): string {
  return `${p.slug}-${createHash("sha256").update(p.recording_id, "utf8").digest("hex").slice(0, 8)}`;
}

/** The page this recording lives on, by the order in the module docblock, pinned to it. */
async function resolveSlug(storage: Storage, p: VoicenotesJobPayload): Promise<string> {
  const pinned = await pinnedSlug(storage, p);
  if (pinned !== null) return pinned;
  const filed = await storage.engine().query<{ slug: string; markdown_body: string; stored_id: string | null }>(
    `SELECT slug, markdown_body, compiled_truth->>'voicenotes_id' AS stored_id FROM pages
      WHERE source_id = $1 AND deleted_at IS NULL AND slug LIKE 'voicenotes/%'
        AND slug ~ ('^voicenotes/[0-9]{4}-[0-9]{2}-[0-9]{2}-' || $2 || '(-[0-9a-f]{8})?$')
      ORDER BY created_at ASC, slug ASC`,
    [p.source_id, p.id_key],
  );
  const candidates = [
    ...filed.rows.filter((r) => ownsPage(r, p.recording_id)).map((r) => r.slug),
    p.slug,
    collisionSlug(p),
  ];
  for (const slug of candidates) {
    if (!(await slugFreeFor(storage, p, slug))) continue;
    // First come first served: the unique slug refuses a pin another recording took meanwhile.
    await storage.engine().query(
      `INSERT INTO webhook_recordings (integration, source_id, external_id, slug)
       VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
      [INTEGRATION, p.source_id, p.recording_id, slug],
    );
    const now = await pinnedSlug(storage, p);
    if (now !== null) return now;
  }
  throw new Error("webhook_voicenotes: no_free_slug");
}

/** The page version and the newest event it holds, read in one statement so they agree. */
async function pageState(storage: Storage, slug: string, sourceId: string): Promise<{ version: number; at: number | null; rank: number }> {
  const r = await storage.engine().query<{ version: number; at: string | null; rank: string | null }>(
    `SELECT (SELECT COALESCE(MAX(version_n), 0)::int FROM page_versions WHERE slug = $1) AS version,
            p.compiled_truth->>'voicenotes_event_at' AS at, p.compiled_truth->>'voicenotes_event_rank' AS rank
       FROM (SELECT 1) one LEFT JOIN pages p ON p.slug = $1 AND p.source_id = $2 AND p.deleted_at IS NULL`,
    [slug, sourceId],
  );
  const row = r.rows[0];
  const at = row?.at ? Date.parse(row.at) : Number.NaN;
  return { version: Number(row?.version ?? 0), at: Number.isNaN(at) ? null : at, rank: row?.rank === "1" ? 1 : 0 };
}

/** page_put refusals no retry changes. */
const TERMINAL_CODES: ReadonlySet<string> = new Set([
  "permission_denied", "insufficient_scope", "invalid_params", "secret_detected", "secret_rejected",
  "quarantined", "page_quarantined", "page_shrink_refused", "page_too_large", "tenant_limit_reached",
]);

function errorCode(text: string): string | null {
  try {
    const code = (JSON.parse(text) as { error?: unknown })?.error;
    return typeof code === "string" && /^[a-z_]{1,64}$/.test(code) ? code : null;
  } catch {
    return null;
  }
}

async function logOutcome(storage: Storage, p: VoicenotesJobPayload, slug: string | null, summary: string): Promise<void> {
  await logIngest(storage.engine(), {
    source_type: "webhook:voicenotes",
    source_ref: `voicenotes:${p.id_key}`,
    pages_updated: slug ? [slug] : [],
    summary,
    source_id: p.source_id,
  }).catch(() => {});
}

export async function runVoicenotesJob(
  storage: Storage,
  raw: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const p = parsePayload(raw);
  const engine = storage.engine();
  const memberId = p.member_id ?? null;
  // The same rule the routes apply when the URL is made, checked again now: a member may have been disabled since.
  if ((await webhookTargetRefusal(engine, p.source_id, memberId)) !== null) {
    throw new UnrecoverableJobError(`refused: webhook_voicenotes: ${memberId === null ? "source_not_writable" : "member_not_live"}`);
  }
  const auth = voicenotesWebhookAuth(p.source_id, memberId);
  // Every write below (the slug pin, the page, the ingest log) runs as the member, so a disable committing after the
  // check above refuses it.
  return runAsMember(memberId, () => writeRecording(storage, p, auth, signal));
}

async function writeRecording(storage: Storage, p: VoicenotesJobPayload, auth: AuthInfo, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const engine = storage.engine();
  const memberId = p.member_id ?? null;

  for (let attempt = 1; attempt <= WRITE_ATTEMPTS; attempt++) {
    const slug = await resolveSlug(storage, p);
    const state = await pageState(storage, slug, p.source_id);
    const mine = Date.parse(p.event_at);
    if (state.at !== null && (state.at > mine || (state.at === mine && state.rank > p.event_rank))) {
      await logOutcome(storage, p, slug, `${p.event} skipped: ${slug} already holds a newer event`);
      return { slug, skipped: "stale_event", event: p.event };
    }
    signal?.throwIfAborted();
    const result = await dispatchTool(
      storage,
      {
        name: "page_put",
        arguments: {
          slug,
          type: "note",
          title: p.title,
          compiled_truth: {
            tags: [...VOICENOTES_TAGS],
            voicenotes_id: p.recording_id,
            voicenotes_event_at: new Date(mine).toISOString(),
            voicenotes_event_rank: p.event_rank,
          },
          markdown_body: p.markdown,
          written_by: VOICENOTES_WRITTEN_BY,
          expected_version: state.version,
        },
      },
      {
        isPublic: false,
        authInfo: auth,
        trustCeiling: "external",
        // The owner's own recordings feed his chronicle; a member's never do.
        ...(memberId !== null ? { memberPrincipal: `member:${memberId}` as const } : { ownerWebhook: true }),
      },
    );
    const text = result.content?.[0]?.text ?? "{}";
    if (result.isError) {
      const code = errorCode(text);
      if (code === "version_conflict") continue;
      if (code !== null && TERMINAL_CODES.has(code)) {
        throw new UnrecoverableJobError(`refused: webhook_voicenotes: page_put ${code}`);
      }
      throw new Error(`webhook_voicenotes: page_put failed (${code ?? "unknown"})`);
    }
    let put: { version_n?: unknown; changed?: unknown; created?: unknown; held?: unknown; quarantined?: unknown } = {};
    try { put = JSON.parse(text) as typeof put; } catch { /* the audit fields below still stand */ }
    const tier = await engine.query<{ trust_tier: string | null }>(`SELECT trust_tier FROM pages WHERE slug = $1 AND source_id = $2`, [slug, p.source_id]);
    // A busy source is retried; any other hold, or a write the gate quarantined,
    // is waiting on the owner: it is not a filed note.
    if (put.held === "source_busy") throw new Error("webhook_voicenotes: page_put failed (source_busy)");
    // Held is the page write's own answer: nothing was filed. A quarantine
    // comes from indexing after the page committed, so the note is filed and
    // only held out of search until the owner reviews it.
    const outcome = put.held !== undefined ? "held" : put.changed === false ? "unchanged" : put.created === true ? "created" : "updated";
    const searchQuarantined = put.quarantined !== undefined && put.quarantined !== null;
    await logOutcome(storage, p, slug, `${p.event} -> ${slug} (${outcome})`);
    return {
      slug,
      event: p.event,
      outcome,
      ...(searchQuarantined ? { search_quarantined: true } : {}),
      ...(typeof put.held === "string" && /^[a-z_]{1,32}$/.test(put.held) ? { held_reason: put.held } : {}),
      ...(typeof put.version_n === "number" ? { version_n: put.version_n } : {}),
      trust_tier: tier.rows[0]?.trust_tier ?? null,
    };
  }
  throw new Error("webhook_voicenotes: page_put failed (version_conflict)");
}

/**
 * The fixed code of a webhook_voicenotes failure, from the job's stored error
 * (the worker prefixes a refusal with `unrecoverable: `). Every message this
 * module throws carries one; anything else gets the queue's own bucket
 * (`timeout`, `stall`, `unknown`, …). Codes are never the transcript or title.
 */
export function voicenotesErrorCode(message: string | null | undefined): string | null {
  if (!message) return null;
  const m = /^(?:unrecoverable: )?(?:refused: )?webhook_voicenotes: (?:page_put failed \(([a-z_]{1,64})\)|page_put ([a-z_]{1,64})|([a-z_]{1,64}))/.exec(message);
  return m ? (m[1] ?? m[2] ?? m[3])! : classifyJobError(message);
}

export function registerVoicenotesWebhookHandler(storage: Storage): void {
  registerHandler(VOICENOTES_WEBHOOK_JOB_KIND, (payload, ctx) => runVoicenotesJob(storage, payload, ctx.signal));
}

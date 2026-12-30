/**
 * Inbound webhook URLs: `/hooks/<integration>/<token>`, for apps that sign
 * nothing and send no auth header, so the URL is the credential.
 *
 * The token is 32 random bytes (base64url, `mwh_` prefix). A request is
 * checked against its SHA-256 (webhook_tokens, migration 204). So that its
 * person can see the link in use instead of replacing it, a copy sealed with
 * the connector key is kept beside the hash (migration 280); without that key
 * there is no copy and the link is shown once. A link made before copies were
 * kept gets one when the next recording arrives through it. A
 * rotation keeps the previous hash valid for ROTATE_OVERLAP_MS so the app can
 * be pointed at the new URL without losing events; a revocation ends both at
 * once. One row per person and integration (migration 212): the owner's
 * (owner_key `operator`) and each member's (`member:<id>`), which writes only
 * into her personal source and only while she is enabled. Generating again
 * after a revocation reuses the row.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { loadKek, seal, unseal, VaultError, webhookTokenAad } from "../connectors/vault.ts";

export const WEBHOOK_INTEGRATIONS = ["voicenotes"] as const;
export type WebhookIntegration = (typeof WEBHOOK_INTEGRATIONS)[number];

export const ROTATE_OVERLAP_MS = 60 * 60 * 1000;
const TOKEN_PREFIX = "mwh_";
/** The shape a URL token must have before anything is looked up. */
export const WEBHOOK_TOKEN_RE = /^mwh_[\w-]{43}$/;

export function isWebhookIntegration(v: unknown): v is WebhookIntegration {
  return typeof v === "string" && (WEBHOOK_INTEGRATIONS as readonly string[]).includes(v);
}

export function hashWebhookToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function newToken(): { token: string; hash: string } {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  return { token, hash: hashWebhookToken(token) };
}

/** The columns of a token's kept copy; all null without a connector key. */
function sealedCopy(integration: WebhookIntegration, token: string, hash: string): [string | null, string | null, string | null] {
  const { kek } = loadKek();
  if (kek === null) return [null, null, null];
  const s = seal(kek, token, webhookTokenAad(integration, hash, kek.id));
  return [s.kek_id, s.nonce, s.ciphertext];
}

/** The person a URL belongs to: `operator` for the owner, `member:<id>` for a member (webhook_tokens.owner_key). */
export function webhookOwnerKey(memberId: string | null): string {
  return memberId === null ? "operator" : `member:${memberId}`;
}

/** Whether members may make their own URLs; the admin switches it in /admin. */
export const MEMBER_VOICENOTES_KEY = "webhooks.member_voicenotes";

/** Is it on? Unset or '1' is on; any other stored value, or an unreadable row, is off. */
export async function memberVoicenotesOn(engine: Pick<Engine, "query">): Promise<boolean> {
  try {
    const r = await engine.query<{ value: string | null }>(`SELECT value FROM config WHERE key = $1`, [MEMBER_VOICENOTES_KEY]);
    const row = r.rows[0];
    return row === undefined || row.value?.trim() === "1";
  } catch {
    return false;
  }
}

export class WebhookTokenError extends Error {
  constructor(readonly code: "already_active" | "not_active" | "unknown_source" | "source_not_writable" | "member_not_ready", readonly reason?: string) {
    super(code);
    this.name = "WebhookTokenError";
  }
}

/**
 * Source kinds a webhook may write into: the person's own notes. Every other
 * kind belongs to something that writes it itself (a connector account, the
 * folder mirror, the code index, transcript ingest), which owns or retires
 * its pages and whose slugs the webhook's own pages would collide with. A
 * source another member holds (its personal source, enabled or not, or one of
 * its connector sources) is that member's, not the owner's, so it is never a
 * target either. The admin routes and the write job both ask this, so they
 * cannot drift.
 */
export const WEBHOOK_TARGET_KINDS: readonly string[] = ["vault", "memory", "other"];

export interface WebhookTargetSource {
  id: string;
  kind: string;
}

/** SQL true when source `s` is held by a member other than the brain's owner member. */
const HELD_BY_OTHER_MEMBER = `(EXISTS (SELECT 1 FROM members m WHERE m.personal_source_id = s.id
                AND m.id IS DISTINCT FROM (SELECT btrim(c.value) FROM config c WHERE c.key = 'access.owner_member'))
         OR EXISTS (SELECT 1 FROM member_sources ms WHERE ms.source_id = s.id
                AND ms.member_id IS DISTINCT FROM (SELECT btrim(c.value) FROM config c WHERE c.key = 'access.owner_member')))`;

/**
 * Why a webhook cannot write into `sourceId`, or null when it can. A member's
 * URL writes only into her own personal source, and only while she is
 * enabled; the owner's into one of his own sources of a target kind.
 */
export async function webhookTargetRefusal(engine: Pick<Engine, "query">, sourceId: string, memberId: string | null = null): Promise<string | null> {
  if (memberId !== null) {
    // scope: operator-only the webhook job and the member routes check one member's own source
    const m = await engine.query<{ ok: boolean }>(
      `SELECT (status = 'enabled' AND personal_source_id = $2) AS ok FROM members WHERE id = $1`,
      [memberId, sourceId],
    );
    return m.rows[0]?.ok === true ? null : `member '${memberId}' is not enabled or '${sourceId}' is not her personal source`;
  }
  // scope: operator-only the admin console and the webhook job check one target source's kind and holder
  const r = await engine.query<{ kind: string; member_held: boolean }>(
    `SELECT s.kind, ${HELD_BY_OTHER_MEMBER} AS member_held FROM sources s WHERE s.id = $1`,
    [sourceId],
  );
  const row = r.rows[0];
  if (row === undefined) return `source '${sourceId}' does not exist`;
  if (!WEBHOOK_TARGET_KINDS.includes(row.kind)) {
    return `source '${sourceId}' is a ${row.kind} source, which its own connector or sync writes; pick one of your own sources (kind ${WEBHOOK_TARGET_KINDS.join(", ")})`;
  }
  if (row.member_held) return `source '${sourceId}' belongs to a member; pick one of your own sources`;
  return null;
}

/**
 * The sources a webhook may write into, and the one to offer first: the
 * owner's personal source when it qualifies, else the one holding the most
 * live pages (on a personal brain, the person's own notes).
 */
export async function webhookTargetSources(engine: Engine): Promise<{ sources: WebhookTargetSource[]; preferred: string | null }> {
  // scope: operator-only the admin console picks a target among all sources
  const r = await engine.query<{ id: string; kind: string; pages: number; personal: boolean }>(
    `SELECT s.id, s.kind,
            (SELECT count(*)::int FROM pages p WHERE p.source_id = s.id AND p.deleted_at IS NULL) AS pages,
            EXISTS (SELECT 1 FROM config c JOIN members m ON m.id = c.value
                     WHERE c.key = 'access.owner_member' AND m.personal_source_id = s.id) AS personal
       FROM sources s
      WHERE s.kind = ANY($1::text[]) AND NOT ${HELD_BY_OTHER_MEMBER}
      ORDER BY s.id`,
    [[...WEBHOOK_TARGET_KINDS]],
  );
  const best = r.rows.find((s) => s.personal) ?? [...r.rows].sort((a, b) => b.pages - a.pages)[0];
  return { sources: r.rows.map((s) => ({ id: s.id, kind: s.kind })), preferred: best?.id ?? null };
}

export interface WebhookStatus {
  integration: WebhookIntegration;
  state: "none" | "active" | "revoked";
  source_id: string | null;
  created_at: string | null;
  rotated_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  /** Until when the URL replaced by the last rotation still works; null when none does. */
  previous_valid_until: string | null;
  /** Whether the link can be shown again: `kept` now, `next` after the next recording, `never` without a connector key. Null with no active link. */
  link: "kept" | "next" | "never" | null;
}

interface Row {
  integration: string;
  source_id: string;
  created_at: string | null;
  rotated_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  previous_expires_at: string | null;
  previous_live: boolean;
  token_kek_id: string | null;
}

function linkState(kekId: string | null): NonNullable<WebhookStatus["link"]> {
  const { kek } = loadKek();
  return kek === null ? "never" : kekId === kek.id ? "kept" : "next";
}

function toStatus(integration: WebhookIntegration, r: Row | undefined): WebhookStatus {
  if (!r) {
    return { integration, state: "none", source_id: null, created_at: null, rotated_at: null, last_used_at: null, revoked_at: null, previous_valid_until: null, link: null };
  }
  return {
    integration,
    state: r.revoked_at === null ? "active" : "revoked",
    source_id: r.source_id,
    created_at: r.created_at,
    rotated_at: r.rotated_at,
    last_used_at: r.last_used_at,
    revoked_at: r.revoked_at,
    previous_valid_until: r.revoked_at === null && r.previous_live ? r.previous_expires_at : null,
    link: r.revoked_at === null ? linkState(r.token_kek_id) : null,
  };
}

const STATUS_COLUMNS = `integration, source_id, created_at::text AS created_at, rotated_at::text AS rotated_at,
  last_used_at::text AS last_used_at, revoked_at::text AS revoked_at,
  previous_expires_at::text AS previous_expires_at, COALESCE(previous_expires_at > now(), false) AS previous_live, token_kek_id`;

/** The URL of one person: the owner's with no `memberId`. */
export async function webhookStatus(engine: Engine, integration: WebhookIntegration, memberId: string | null = null): Promise<WebhookStatus> {
  // scope: operator-only the admin console or the member's own session reads that person's own row
  const r = await engine.query<Row>(`SELECT ${STATUS_COLUMNS} FROM webhook_tokens WHERE integration = $1 AND owner_key = $2`, [integration, webhookOwnerKey(memberId)]);
  return toStatus(integration, r.rows[0]);
}

/** The token of a person's active link, from its kept copy; null when there is none that opens and matches the link in use. */
export async function currentWebhookToken(engine: Pick<Engine, "query">, integration: WebhookIntegration, memberId: string | null = null): Promise<string | null> {
  // scope: operator-only the admin console or the member's own session reads that person's own row
  const row = (await engine.query<{ token_hash: string; kek_id: string; nonce: string; ciphertext: string }>(
    `SELECT token_hash, token_kek_id AS kek_id, token_nonce AS nonce, token_ciphertext AS ciphertext FROM webhook_tokens
      WHERE integration = $1 AND owner_key = $2 AND revoked_at IS NULL AND token_ciphertext IS NOT NULL`, [integration, webhookOwnerKey(memberId)])).rows[0];
  const { kek } = loadKek();
  if (row === undefined || kek === null) return null;
  try {
    const token = unseal(kek, row, webhookTokenAad(integration, row.token_hash, row.kek_id));
    return hashWebhookToken(token) === row.token_hash ? token : null;
  } catch (e) {
    if (e instanceof VaultError) return null;
    throw e;
  }
}

/**
 * A new URL token for a person with none active: the owner's into `sourceId`,
 * or a member's (`memberId`) into her personal source, which is all `sourceId`
 * may then name. Refused while one is active: replacing it is a rotation,
 * which keeps the old one briefly.
 */
export async function generateWebhookToken(
  engine: Engine,
  integration: WebhookIntegration,
  sourceId: string,
  memberId: string | null = null,
): Promise<{ token: string; status: WebhookStatus }> {
  const source = await engine.query(`SELECT 1 FROM sources WHERE id = $1`, [sourceId]);
  if (source.rows.length === 0) throw new WebhookTokenError("unknown_source");
  const refusal = await webhookTargetRefusal(engine, sourceId, memberId);
  if (refusal !== null) throw new WebhookTokenError(memberId === null ? "source_not_writable" : "member_not_ready", refusal);
  const { token, hash } = newToken();
  const r = await engine.query<Row>(
    `INSERT INTO webhook_tokens (integration, source_id, token_hash, member_id, owner_key, token_kek_id, token_nonce, token_ciphertext)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (integration, owner_key) DO UPDATE
       SET source_id = EXCLUDED.source_id, token_hash = EXCLUDED.token_hash,
           token_kek_id = EXCLUDED.token_kek_id, token_nonce = EXCLUDED.token_nonce, token_ciphertext = EXCLUDED.token_ciphertext,
           previous_hash = NULL, previous_expires_at = NULL,
           created_at = now(), rotated_at = NULL, last_used_at = NULL, revoked_at = NULL
       WHERE webhook_tokens.revoked_at IS NOT NULL
     RETURNING ${STATUS_COLUMNS}`,
    [integration, sourceId, hash, memberId, webhookOwnerKey(memberId), ...sealedCopy(integration, token, hash)],
  );
  if (r.rows.length === 0) throw new WebhookTokenError("already_active");
  forgetWebhookHashes(engine);
  return { token, status: toStatus(integration, r.rows[0]) };
}

/** A new token for the active one; the old URL keeps working for ROTATE_OVERLAP_MS. */
export async function rotateWebhookToken(
  engine: Engine,
  integration: WebhookIntegration,
  memberId: string | null = null,
): Promise<{ token: string; status: WebhookStatus }> {
  const current = await webhookStatus(engine, integration, memberId);
  if (current.state !== "active" || current.source_id === null) throw new WebhookTokenError("not_active");
  const refusal = await webhookTargetRefusal(engine, current.source_id, memberId);
  if (refusal !== null) throw new WebhookTokenError("source_not_writable", `${refusal}; revoke this URL and generate a new one`);
  const { token, hash } = newToken();
  const r = await engine.query<Row>(
    `UPDATE webhook_tokens
        SET previous_hash = token_hash,
            previous_expires_at = now() + ($3::bigint * interval '1 millisecond'),
            token_hash = $2, rotated_at = now(), token_kek_id = $5, token_nonce = $6, token_ciphertext = $7
      WHERE integration = $1 AND owner_key = $4 AND revoked_at IS NULL
      RETURNING ${STATUS_COLUMNS}`,
    [integration, hash, ROTATE_OVERLAP_MS, webhookOwnerKey(memberId), ...sealedCopy(integration, token, hash)],
  );
  if (r.rows.length === 0) throw new WebhookTokenError("not_active");
  forgetWebhookHashes(engine);
  return { token, status: toStatus(integration, r.rows[0]) };
}

/** Ends the current URL and any still in its rotation overlap, at once. */
export async function revokeWebhookToken(engine: Engine, integration: WebhookIntegration, memberId: string | null = null): Promise<WebhookStatus> {
  const r = await engine.query<Row>(
    `UPDATE webhook_tokens
        SET revoked_at = now(), previous_hash = NULL, previous_expires_at = NULL,
            token_kek_id = NULL, token_nonce = NULL, token_ciphertext = NULL
      WHERE integration = $1 AND owner_key = $2 AND revoked_at IS NULL
      RETURNING ${STATUS_COLUMNS}`,
    [integration, webhookOwnerKey(memberId)],
  );
  if (r.rows.length === 0) throw new WebhookTokenError("not_active");
  forgetWebhookHashes(engine);
  return toStatus(integration, r.rows[0]);
}

/** How long resolveWebhookToken trusts its copy of the live hashes; this process drops it on every change. */
const LIVE_HASHES_TTL_MS = 10_000;
const liveHashes = new WeakMap<Engine, { at: number; hashes: Promise<Set<string>> }>();
const hashesKey = (engine: Engine): Engine => engine.root ?? engine;

/**
 * Drop the in-memory copy of the live token hashes. Generating, rotating and
 * revoking a URL call it, and so do enabling and disabling a member; another
 * process sees a change within LIVE_HASHES_TTL_MS.
 */
export function forgetWebhookHashes(engine: Engine): void {
  liveHashes.delete(hashesKey(engine));
}

/**
 * The hashes a request may match: every unrevoked URL's current and previous
 * hash, members' only while they are enabled. Read once per TTL, so a flood of
 * unknown tokens costs no query each; a hash in the set is still checked in
 * the database before it is accepted.
 */
function liveHashSet(engine: Engine): Promise<Set<string>> {
  const key = hashesKey(engine);
  const cached = liveHashes.get(key);
  if (cached && Date.now() - cached.at < LIVE_HASHES_TTL_MS) return cached.hashes;
  const hashes = engine.query<{ token_hash: string; previous_hash: string | null }>(
    // scope: operator-only the hook's filter of live URL hashes, before any one is looked up
    `SELECT t.token_hash, t.previous_hash FROM webhook_tokens t
      WHERE t.revoked_at IS NULL
        AND (t.member_id IS NULL OR EXISTS (SELECT 1 FROM members m WHERE m.id = t.member_id AND m.status = 'enabled'))`,
  ).then((r) => new Set(r.rows.flatMap((row) => (row.previous_hash === null ? [row.token_hash] : [row.token_hash, row.previous_hash]))));
  liveHashes.set(key, { at: Date.now(), hashes });
  hashes.catch(() => liveHashes.delete(key));
  return hashes;
}

/**
 * The source a presented token writes to and whose URL it is (`memberId` null
 * for the owner's), or null for an unknown, revoked or expired one, and for a
 * member's while she is not enabled or her personal source is no longer the
 * one it writes to. A hash not among the live ones held in memory
 * (liveHashSet) is refused without a query; one that is, is looked up by
 * hash (token_hash and previous_hash are unique, so each is an index probe),
 * so the database never compares the token itself, and the matched hash is
 * compared again in constant time.
 */
export async function resolveWebhookToken(
  engine: Engine,
  integration: WebhookIntegration,
  token: string,
): Promise<{ sourceId: string; memberId: string | null } | null> {
  if (!WEBHOOK_TOKEN_RE.test(token)) return null;
  const hash = hashWebhookToken(token);
  if (!(await liveHashSet(engine)).has(hash)) return null;
  // scope: operator-only the token itself selects the row and names the source it writes to
  const r = await engine.query<{ source_id: string; member_id: string | null; owner_key: string; token_hash: string; previous_hash: string | null }>(
    `SELECT t.source_id, t.member_id, t.owner_key, t.token_hash, t.previous_hash FROM webhook_tokens t
      WHERE t.integration = $1 AND t.revoked_at IS NULL
        AND (t.token_hash = $2 OR (t.previous_hash = $2 AND t.previous_expires_at > now()))
        AND (t.member_id IS NULL OR EXISTS (SELECT 1 FROM members m
              WHERE m.id = t.member_id AND m.status = 'enabled' AND m.personal_source_id = t.source_id))`,
    [integration, hash],
  );
  const row = r.rows[0];
  if (!row) return null;
  const given = Buffer.from(hash, "hex");
  const matches = (stored: string | null) => stored !== null && stored.length === 64 && timingSafeEqual(Buffer.from(stored, "hex"), given);
  if (!matches(row.token_hash) && !matches(row.previous_hash)) return null;
  // The copy is written with the time of use: a link made before copies were kept, or sealed under a key since lost, gets one here.
  await engine.query(
    `UPDATE webhook_tokens SET last_used_at = now(),
            token_kek_id = CASE WHEN token_hash = $3 AND $4::text IS NOT NULL THEN $4 ELSE token_kek_id END,
            token_nonce = CASE WHEN token_hash = $3 AND $4::text IS NOT NULL THEN $5 ELSE token_nonce END,
            token_ciphertext = CASE WHEN token_hash = $3 AND $4::text IS NOT NULL THEN $6 ELSE token_ciphertext END
      WHERE integration = $1 AND owner_key = $2 AND revoked_at IS NULL
        AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute' OR (token_hash = $3 AND token_kek_id IS DISTINCT FROM COALESCE($4, token_kek_id)))`,
    [integration, row.owner_key, hash, ...sealedCopy(integration, token, hash)],
  ).catch(() => {});
  return { sourceId: row.source_id, memberId: row.member_id };
}

/** One member's URL on the admin list: who and its state, the rest only while the owner reads members' data. */
export interface MemberWebhookRow {
  member_id: string;
  member_name: string | null;
  /** paused: kept, but answering 404 while the member is not enabled. */
  state: "active" | "paused" | "revoked";
  source_id?: string;
  created_at?: string;
  rotated_at?: string | null;
  last_used_at?: string | null;
  revoked_at?: string | null;
}

export const MEMBER_WEBHOOKS_PAGE = 50;
const MEMBER_WEBHOOKS_PAGE_MAX = 200;
const MEMBER_ID_CURSOR_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

/**
 * One page of members' URLs for an integration, by member id. `query` keeps
 * the members whose id or name contains it, case-insensitively; `cursor` is
 * the previous page's `next_cursor`. Two statements whatever the team's size.
 */
export async function listMemberWebhooks(
  engine: Engine,
  integration: WebhookIntegration,
  opts: { limit?: number; cursor?: string | null; query?: string | null } = {},
): Promise<{ members: MemberWebhookRow[]; total: number; next_cursor: string | null }> {
  const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? MEMBER_WEBHOOKS_PAGE)), MEMBER_WEBHOOKS_PAGE_MAX);
  const cursor = opts.cursor && MEMBER_ID_CURSOR_RE.test(opts.cursor) ? opts.cursor : null;
  const q = opts.query?.trim() ?? "";
  const like = q === "" ? null : `%${q.toLowerCase().replace(/[\\%_]/g, "\\$&")}%`;
  const r = await engine.query<{
    member_id: string; member_name: string | null; status: string; source_id: string;
    created_at: string; rotated_at: string | null; last_used_at: string | null; revoked_at: string | null;
  }>(
    // scope: operator-only the admin console lists every member's URL by holder and state
    `SELECT t.member_id, m.display_name AS member_name, m.status, t.source_id, t.created_at::text AS created_at,
            t.rotated_at::text AS rotated_at, t.last_used_at::text AS last_used_at, t.revoked_at::text AS revoked_at
       FROM webhook_tokens t JOIN members m ON m.id = t.member_id
      WHERE t.integration = $1 AND t.member_id IS NOT NULL AND ($2::text IS NULL OR t.member_id > $2)
        AND ($3::text IS NULL OR t.member_id LIKE $3 OR lower(COALESCE(m.display_name, '')) LIKE $3)
      ORDER BY t.member_id LIMIT $4`,
    [integration, cursor, like, limit + 1],
  );
  const total = await engine.query<{ n: number }>(
    // scope: operator-only the admin console counts members' URLs
    `SELECT count(*)::int AS n FROM webhook_tokens WHERE integration = $1 AND member_id IS NOT NULL`, [integration]);
  const rows = r.rows.slice(0, limit);
  return {
    members: rows.map((t) => ({
      member_id: t.member_id,
      member_name: t.member_name,
      state: t.revoked_at !== null ? "revoked" : t.status === "enabled" ? "active" : "paused",
      source_id: t.source_id,
      created_at: t.created_at,
      rotated_at: t.rotated_at,
      last_used_at: t.last_used_at,
      revoked_at: t.revoked_at,
    })),
    total: Number(total.rows[0]?.n ?? 0),
    next_cursor: r.rows.length > limit ? rows.at(-1)!.member_id : null,
  };
}

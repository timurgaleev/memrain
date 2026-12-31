/**
 * Password links to one chat answer (migration 175, MEMRAIN_CHAT_SHARE).
 *
 * Only the answer's owner can make one, and only for an answer that finished
 * `ok`. The link token and the password are stored as hashes. Opening a link
 * shows the answer text and the titles of its sources; the question, the
 * pages behind the sources and everything else in the thread stay private.
 * A link lives SHARE_TTL_MS; five wrong passwords in a row lock it for
 * SHARE_LOCK_MINUTES, during which even the right password is refused.
 */
import { createHash, randomBytes } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { ownedAnswer, type ChatCitation, type ChatOwner } from "./store.ts";
import { answerReadable, citationsNotTeamReadable, closedToLinkReaders } from "./chat-access.ts";

export const SHARE_TTL_MS = 7 * 86_400_000;
export const SHARE_MAX_FAILURES = 5;
export const SHARE_LOCK_MINUTES = 15;
export const SHARE_PASSWORD_MIN = 8;
export const SHARE_PASSWORD_MAX = 200;
/** 32 random bytes, base64url. */
export const SHARE_TOKEN_RE = /^[\w-]{43}$/;

export function chatShareEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env["MEMRAIN_CHAT_SHARE"]?.trim().toLowerCase();
  return v === "1" || v === "true" || v === "on" || v === "yes";
}

export function shareTokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Names a link to its owner without opening it. */
const SHARE_ID_CHARS = 16;

export type CreateShareResult =
  | { ok: true; token: string; id: string; expiresAt: Date }
  | { ok: false; error: "not_found" | "not_shareable" | "invalid_password" }
  | { ok: false; error: "not_team_readable"; slugs: string[] };

export async function createShare(engine: Engine, owner: ChatOwner, messageId: number, password: string): Promise<CreateShareResult> {
  if (password.length < SHARE_PASSWORD_MIN || password.length > SHARE_PASSWORD_MAX) return { ok: false, error: "invalid_password" };
  const owned = await ownedAnswer(engine, owner, messageId);
  if (!owned) return { ok: false, error: "not_found" };
  if (owned.message.status !== "ok") return { ok: false, error: "not_shareable" };
  // On a team brain a link is shown to whoever holds it, so the answer may cite
  // only rows every enabled member can read (core/chat/chat-access.ts).
  const closed = await citationsNotTeamReadable(engine, owned.message.citations, owned.message.id);
  if (closed.length > 0) return { ok: false, error: "not_team_readable", slugs: closed };
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SHARE_TTL_MS);
  const passwordHash = await Bun.password.hash(password, { algorithm: "argon2id" });
  await engine.query(
    `INSERT INTO chat_shares (token_hash, message_id, owner_key, password_hash, expires_at) VALUES ($1, $2, $3, $4, $5::timestamptz)`,
    [shareTokenHash(token), messageId, owner.key, passwordHash, expiresAt.toISOString()],
  );
  return { ok: true, token, id: shareTokenHash(token).slice(0, SHARE_ID_CHARS), expiresAt };
}

/** End every live link to the owner's answer; null when the answer is not the owner's. */
export async function revokeShares(engine: Engine, owner: ChatOwner, messageId: number): Promise<number | null> {
  if (!(await ownedAnswer(engine, owner, messageId))) return null;
  const r = await engine.query<{ token_hash: string }>(
    `UPDATE chat_shares SET revoked_at = NOW()
      WHERE message_id = $1 AND owner_key = $2 AND revoked_at IS NULL
      RETURNING token_hash`,
    [messageId, owner.key],
  );
  return r.rows.length;
}

/** The live links to these answers of the owner's: how many each has, which, and when the last and the first of them end. */
export async function liveShares(engine: Engine, owner: ChatOwner, messageIds: readonly number[]): Promise<Map<number, { count: number; until: string; next: string; ids: string[] }>> {
  const r = await engine.query<{ message_id: unknown; n: number; until: string | Date; next: string | Date; ids: string[] }>(
    // scope: upstream a link is keyed by the owner who made it; its answer lives in that owner's thread
    `SELECT message_id, count(*)::int AS n, max(expires_at) AS until, min(expires_at) AS next,
            array_agg(left(token_hash, ${SHARE_ID_CHARS}) ORDER BY created_at, token_hash) AS ids FROM chat_shares
      WHERE owner_key = $1 AND message_id = ANY($2::bigint[]) AND revoked_at IS NULL AND expires_at > NOW()
      GROUP BY message_id`,
    [owner.key, [...messageIds]],
  );
  return new Map(r.rows.map((x) => [Number(x.message_id), { count: x.n, until: new Date(x.until).toISOString(), next: new Date(x.next).toISOString(), ids: x.ids }]));
}

export interface SharedAnswer {
  content: string;
  sources: Array<{ n: number; title: string }>;
}

export type ShareState = "open" | "not_found" | "gone" | "locked";
export type OpenShareResult = { ok: true; answer: SharedAnswer } | { ok: false; error: Exclude<ShareState, "open"> | "wrong_password" };

interface ShareRow {
  owner_key: string;
  message_id: number;
  password_hash: string;
  gone: boolean;
  locked: boolean;
  content: string;
  citations: unknown;
}

async function findShare(engine: Engine, token: string): Promise<ShareRow | null> {
  if (!SHARE_TOKEN_RE.test(token)) return null;
  // A member's link lives only while that member is enabled: the answer may
  // quote a group source the member no longer reaches.
  // scope: upstream a link is found by its token hash and shows only the one answer its owner shared
  const r = await engine.query<ShareRow>(
    `SELECT s.owner_key, m.id::int AS message_id, s.password_hash, m.content, m.citations,
            (s.revoked_at IS NOT NULL OR s.expires_at <= NOW() OR m.status IS DISTINCT FROM 'ok'
             OR (left(s.owner_key, 7) = 'member:' AND mb.status IS DISTINCT FROM 'enabled')) AS gone,
            (s.locked_until IS NOT NULL AND s.locked_until > NOW()) AS locked
       FROM chat_shares s
       JOIN chat_messages m ON m.id = s.message_id AND m.role = 'assistant'
       JOIN chat_threads t ON t.id = m.thread_id AND t.owner_key = s.owner_key
       LEFT JOIN members mb ON s.owner_key = 'member:' || mb.id
      WHERE s.token_hash = $1`,
    [shareTokenHash(token)],
  );
  return r.rows[0] ?? null;
}

/** What a visitor without the password may learn: whether the link is still open. */
export async function shareState(engine: Engine, token: string): Promise<ShareState> {
  const row = await findShare(engine, token);
  if (!row) return "not_found";
  if (row.gone) return "gone";
  return row.locked ? "locked" : "open";
}

function sourcesOf(citations: unknown): SharedAnswer["sources"] {
  let list: unknown = citations;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  const out: SharedAnswer["sources"] = [];
  for (const c of list) {
    const n = (c as { n?: unknown }).n;
    const title = (c as { title?: unknown }).title;
    if (typeof n === "number" && typeof title === "string") out.push({ n, title });
  }
  return out;
}

function citationsOf(raw: unknown): ChatCitation[] {
  let list: unknown = raw;
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list.filter((c): c is ChatCitation =>
    typeof (c as ChatCitation)?.slug === "string" && ((c as ChatCitation).kind === "page" || (c as ChatCitation).kind === "take"));
}

export async function openShare(engine: Engine, token: string, password: string): Promise<OpenShareResult> {
  const row = await findShare(engine, token);
  if (!row) return { ok: false, error: "not_found" };
  if (row.gone) return { ok: false, error: "gone" };
  if (row.locked) return { ok: false, error: "locked" };
  const hash = shareTokenHash(token);
  // The attempt is counted before the password is checked, by one statement
  // that refuses a locked link: parallel guesses cannot all pass the lock
  // check while the slow hash runs. At most SHARE_MAX_FAILURES checks per lock.
  const claim = await engine.query<{ locked: boolean }>(
    `UPDATE chat_shares SET
       failed_attempts = CASE WHEN failed_attempts + 1 >= $2 THEN 0 ELSE failed_attempts + 1 END,
       locked_until = CASE WHEN failed_attempts + 1 >= $2 THEN NOW() + make_interval(mins => $3::int) ELSE locked_until END
     WHERE token_hash = $1 AND (locked_until IS NULL OR locked_until <= NOW())
     RETURNING (locked_until IS NOT NULL AND locked_until > NOW()) AS locked`,
    [hash, SHARE_MAX_FAILURES, SHARE_LOCK_MINUTES],
  );
  const attempt = claim.rows[0];
  if (!attempt) return { ok: false, error: "locked" };
  const right = password.length > 0 && password.length <= SHARE_PASSWORD_MAX && await Bun.password.verify(password, row.password_hash);
  if (!right) return { ok: false, error: attempt.locked === true ? "locked" : "wrong_password" };
  // The right password does not count as a failure; a lock this very attempt
  // set is lifted, one another attempt set stays.
  await engine.query(
    `UPDATE chat_shares SET failed_attempts = 0,
       locked_until = CASE WHEN $2::boolean THEN NULL ELSE locked_until END
     WHERE token_hash = $1`,
    [hash, attempt.locked === true],
  );
  // Revoked, expired or closed while the hash ran: nothing is shown.
  const now = await findShare(engine, token);
  if (!now) return { ok: false, error: "not_found" };
  if (now.gone) return { ok: false, error: "gone" };
  // On a team brain the answer is shown only while its owner can still read
  // every row it cites (core/chat/chat-access.ts).
  if (!(await answerReadable(engine, now.owner_key, now.message_id, citationsOf(now.citations)))) return { ok: false, error: "gone" };
  // Nor once a folder rule covers anything it quotes: whoever holds the link is named by no rule.
  if ((await closedToLinkReaders(engine, citationsOf(now.citations), now.message_id)).length > 0) return { ok: false, error: "gone" };
  return { ok: true, answer: { content: now.content, sources: sourcesOf(now.citations) } };
}

/**
 * A member's request cannot write after the member was disabled or removed.
 *
 * The verifier checks the member once, when the request starts. A request that
 * passed that check and is still running when the operator disables the member
 * would otherwise go on writing. So every request made with a member-bound
 * credential (MCP, /ingest, the /app session) runs inside `runAsMember`, and
 * the engines then check that member again in every write they run for it:
 *
 *   - every transaction first reads the member row `FOR SHARE` and refuses
 *     unless it is enabled. A disable, a removal or an offboarding locks the
 *     same row `FOR UPDATE` first (core/members.ts lockMemberRow), so it waits
 *     for a write already past that check, and every later write sees the new
 *     status;
 *   - a single INSERT, UPDATE, DELETE or MERGE outside a transaction is run in
 *     one, so it gets the same check. The request and spend logs are written
 *     as before: they record what happened, they change no member data.
 *
 * Reads are checked once more, without a lock, right before an MCP result is
 * returned. What remains open: a read whose result is already on its way when
 * the disable commits (a sub-second window), a write issued through `exec` or
 * through a function called by a SELECT, and a paid call in flight, whose
 * settle is refused and whose hold then counts its worst case until it
 * expires. Requests without a member (the operator, unbound credentials) are
 * not affected at all.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { OperationError } from "./operation-error.ts";

interface Queryable {
  query<T = unknown>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}

const caller = new AsyncLocalStorage<string>();

/** Run `fn` as a request of `memberId`; without a member it runs unchanged. */
export function runAsMember<T>(memberId: string | null | undefined, fn: () => Promise<T>): Promise<T> {
  return typeof memberId === "string" && memberId.length > 0 ? caller.run(memberId, fn) : fn();
}

/** The member the current request was made for, if any. */
export function callerMemberId(): string | undefined {
  return caller.getStore();
}

/** The refusal for a request whose member is no longer enabled. */
export function memberRevokedError(memberId: string): OperationError {
  return new OperationError(
    "permission_denied",
    `member "${memberId}" was disabled or removed while this request ran; nothing more was written`,
    "Ask the brain's operator to enable the member again.",
  );
}

/**
 * Throws unless the current request's member is still enabled; does nothing
 * outside a member request. `lock` takes the row `FOR SHARE` (inside a write
 * transaction), so a disable waits for the transaction to end.
 */
export async function assertCallerMemberEnabled(q: Queryable, opts: { lock: boolean }): Promise<void> {
  const memberId = caller.getStore();
  if (memberId === undefined) return;
  const r = await q.query<{ status: string }>(
    `SELECT status FROM members WHERE id = $1${opts.lock ? " FOR SHARE" : ""}`,
    [memberId],
  );
  if (r.rows[0]?.status !== "enabled") throw memberRevokedError(memberId);
}

const LEADING_COMMENTS = /^(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;
const WRITE_START = /^(?:INSERT|UPDATE|DELETE|MERGE)\b/i;
const WRITE_IN_WITH = /\b(?:INSERT\s+INTO|UPDATE\s+[\w."]+\s+SET|DELETE\s+FROM|MERGE\s+INTO)\b/i;
/** Logs of what a request did; they record, and change no member data. */
const LOG_WRITE = /^INSERT\s+INTO\s+(?:mcp_request_log|mcp_spend_log)\b/i;

/** True for a statement that changes rows: INSERT, UPDATE, DELETE, MERGE, or a WITH that does. */
export function isWriteStatement(sql: string): boolean {
  const s = sql.replace(LEADING_COMMENTS, "");
  if (LOG_WRITE.test(s)) return false;
  if (WRITE_START.test(s)) return true;
  return /^WITH\b/i.test(s) && WRITE_IN_WITH.test(s);
}

/** Whether a single statement run outside a transaction must go through one for the member check. */
export function needsMemberCheck(sql: string): boolean {
  return caller.getStore() !== undefined && isWriteStatement(sql);
}

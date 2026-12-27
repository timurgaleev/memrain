/**
 * What the admin does to one connected account besides choosing what it reads
 * (admin-connectors.ts), on an account the caller already checked.
 *
 *   retryHeld           makes the held items due now
 *   heldDeletions       the held deletions by kind, each with the digest an answer sends back, and what can still be restored
 *   confirmDeletions    {kind, count, digest} lets the next run remove the pages of that kind, as they were shown
 *   keepDeletions       {kind, count, digest} refuses that: the pages stay
 *   bringBack           {count, digest} restores the pages that went because they were deleted at the service, up to RESTORE_FOR_MS;
 *                       `remaining` and `digest` are the next request's
 *   previewAccountData  counts what the account brought in, with a `plan_hash`
 *   deleteAccountData   {confirm_label, plan_hash} deletes exactly that, once the account is disconnected
 *
 * Each one that writes first locks the account and checks it again through
 * `by`, in the transaction that changes its sync state and leaves the audit row
 * `by` writes; only the pages of a delete, or of a restore, go one transaction each.
 * Each refusal is a code in `error`, with a `message` for the page.
 */
import { listAccounts, type ConnectorAccount } from "../core/connectors/accounts.ts";
import { bringBackRemoved, removedUpstream } from "../core/connectors/bring-back.ts";
import { PLAN_HASH_RE } from "../core/connectors/contacts-preview.ts";
import { accountRef, refScope } from "../core/connectors/model.ts";
import { deleteAllConnectorData, previewConnectorData } from "../core/connectors/retention.ts";
import { confirmHeld, forgetSyncState, heldByKind, keepHeld, retryHeldItems, type HeldCounts, type HeldSet } from "../core/connectors/sync-store.ts";
import type { Engine } from "../core/engine/interface.ts";
import { OperationError } from "../core/operation-error.ts";
import type { PickerDeps } from "./connector-pickers.ts";

/** Who acts on an account, as the route that checked it knows them. */
export interface AccountActor {
  /** Whether the caller may let the account spend or read more now (a fresh passkey). */
  fresh: boolean;
  /** The account's row, locked, or null when it is gone or not the caller's to change. */
  lock(tx: Engine): Promise<ConnectorAccount | null>;
  /** Records the change in the connector audit; counts and settings, never a name or an address. */
  audit(tx: Engine, detail: Record<string, unknown>): Promise<void>;
}

type Body = Record<string, unknown> | null;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export const ACCOUNT_NOT_FOUND = { error: "account_not_found" };
export const STALE_PREVIEW = { error: "stale_preview", message: "The held items changed since this was shown; check the count again." };
export const SHARED_OWNER = {
  error: "shared_owner",
  message: "Another account in this source writes pages under the same name, so they cannot be told apart. Remove that account first.",
};

/** The typed confirmation must name the account exactly (surrounding spaces aside). */
export function confirmsAccount(body: Body, account: ConnectorAccount): boolean {
  return typeof body?.confirm_label === "string" && body.confirm_label.trim() === account.account_label;
}

/** Deleting everything is for an account that can no longer sync it back. */
export function isDisconnected(account: ConnectorAccount): boolean {
  return account.status === "revoked" || (account.status === "error" && account.status_reason === "revoke_failed");
}

/** A core refusal as the response a page shows. */
export function operationRefused(e: OperationError): Response {
  return json({ error: e.code, message: e.message, suggestion: e.suggestion }, e.code === "conflict" ? 409 : 400);
}

export async function retryHeld(account: ConnectorAccount, deps: PickerDeps, by: AccountActor): Promise<Response> {
  return deps.storage.engine().transaction(async (tx) => {
    if (await by.lock(tx) === null) return json(ACCOUNT_NOT_FOUND, 404);
    const retried = await retryHeldItems(tx, account.id);
    await by.audit(tx, { retried });
    return json({ ok: true, retried });
  });
}

/** How many held deletions of an account wait for a person: what a list shows beside it. Those being checked wait for nobody. */
export const waitingDeletes = (held: HeldCounts | undefined): number => (held === undefined ? 0 : held.lost + held.scope + held.aged);

export async function heldDeletions(account: ConnectorAccount, deps: PickerDeps): Promise<Response> {
  const engine = deps.storage.engine();
  const removed = await removedUpstream(engine, account);
  return json({ ...await heldByKind(engine, account.id), removed: removed && { count: removed.count, digest: removed.digest, until: removed.until } });
}

/** The kinds answered here; a folder change has its own preview and confirm (connector-drive-pickers.ts). */
const ANSWERED = ["checking", "lost", "aged"] as const;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const RELOAD = { error: "invalid_body", message: "Reload the page, then choose again." };

/** The items a page showed, as it sends them back. */
function shownSet(body: Body): HeldSet | null {
  const { count, digest } = body ?? {};
  return typeof count === "number" && Number.isSafeInteger(count) && typeof digest === "string" && DIGEST_RE.test(digest) ? { count, digest } : null;
}

/** Settle the held deletions of one kind, only while they are the very items the page showed: a sync can hold others between the page and the click. */
async function settleDeletions(
  account: ConnectorAccount, deps: PickerDeps, body: Body, by: AccountActor, settle: typeof confirmHeld, as: "confirmed" | "kept",
): Promise<Response> {
  const kind = ANSWERED.find((k) => k === body?.kind);
  const shown = shownSet(body);
  if (kind === undefined || shown === null) return json(RELOAD, 400);
  return deps.storage.engine().transaction(async (tx) => {
    if (await by.lock(tx) === null) return json(ACCOUNT_NOT_FOUND, 404);
    const settled = await settle(tx, account.id, kind, shown);
    if (settled === null) return json({ ...STALE_PREVIEW, count: (await heldByKind(tx, account.id))[kind].count }, 409);
    await by.audit(tx, { kind, [as]: settled });
    return json({ ok: true, [as]: settled });
  });
}

export function confirmDeletions(account: ConnectorAccount, deps: PickerDeps, body: Body, by: AccountActor): Promise<Response> {
  return settleDeletions(account, deps, body, by, confirmHeld, "confirmed");
}

export function keepDeletions(account: ConnectorAccount, deps: PickerDeps, body: Body, by: AccountActor): Promise<Response> {
  return settleDeletions(account, deps, body, by, keepHeld, "kept");
}

/** How long one request restores pages before it leaves the rest to the next one. */
const RESTORE_FOR_MS = 20_000;

/** Bring back the pages that went because their items were deleted at the service. It reads nothing at the provider, so it needs neither a live connection nor a fresh passkey. */
export async function bringBack(account: ConnectorAccount, deps: PickerDeps, body: Body, by: AccountActor): Promise<Response> {
  const shown = shownSet(body);
  if (shown === null) return json(RELOAD, 400);
  const engine = deps.storage.engine();
  if (await engine.transaction((tx) => by.lock(tx)) === null) return json(ACCOUNT_NOT_FOUND, 404);
  let done: Awaited<ReturnType<typeof bringBackRemoved>>;
  try {
    done = await bringBackRemoved(deps.storage, account, shown, { deadline: Date.now() + RESTORE_FOR_MS, mine: async (tx) => await by.lock(tx) !== null });
  } catch (e) {
    if (e instanceof OperationError) return operationRefused(e);
    throw e;
  }
  if (done === null) return json({ ...STALE_PREVIEW, count: (await removedUpstream(engine, account))?.count ?? 0 }, 409);
  const { restored, left } = done;
  // The pages are back: a row that cannot be written must not read as a restore that failed.
  await engine.transaction((tx) => by.audit(tx, { restored, remaining: left.count }))
    .catch((e: unknown) => console.error("[connector-account-actions] restore audit failed:", e instanceof Error ? e.name : "error"));
  return json({ ok: true, restored, remaining: left.count, digest: left.digest });
}

/** The pages an account's connector wrote: those of its source under its ref. */
function dataScope(account: ConnectorAccount) {
  return { sourceId: account.source_id, accountRef: accountRef(account.account_label, account.provider, refScope(account.config)) };
}

/**
 * Connector pages name their owner by accountRef: a hash of the lowercased
 * label, with the provider only for providers keyed that way (model.ts).
 * Another account in the same source under the same ref (the address in other
 * case, or the same mailbox through another label-only provider) owns pages
 * the scope cannot tell apart, so deleting by it would take that account's
 * pages too.
 */
export async function sharesOwner(engine: Engine, account: ConnectorAccount, ref = dataScope(account).accountRef): Promise<boolean> {
  return (await listAccounts(engine, { sourceId: account.source_id }))
    .some((other) => other.id !== account.id && accountRef(other.account_label, other.provider, refScope(other.config)) === ref);
}

export async function previewAccountData(account: ConnectorAccount, deps: PickerDeps): Promise<Response> {
  const scope = dataScope(account);
  if (await sharesOwner(deps.storage.engine(), account, scope.accountRef)) return json(SHARED_OWNER, 409);
  try {
    return json(await previewConnectorData(deps.storage, scope));
  } catch (e) {
    if (e instanceof OperationError) return operationRefused(e);
    throw e;
  }
}

/**
 * Delete every page the account's connector wrote, as previewed. It leaves two
 * audit rows, one before the first page goes and one with the result, so a run
 * that stopped part-way shows as a start without an end.
 */
export async function deleteAccountData(account: ConnectorAccount, deps: PickerDeps, body: Body, by: AccountActor): Promise<Response> {
  const engine = deps.storage.engine();
  const scope = dataScope(account);
  const stillConnected = () => json({ error: "still_connected", message: "Disconnect the account first, so a sync cannot bring the pages back." }, 409);
  if (!confirmsAccount(body, account)) return json({ error: "confirm_mismatch" }, 400);
  if (typeof body?.plan_hash !== "string" || !PLAN_HASH_RE.test(body.plan_hash)) return json({ error: "plan_hash is required" }, 400);
  const planHash = body.plan_hash;
  if (!isDisconnected(account)) return stillConnected();
  if (await sharesOwner(engine, account, scope.accountRef)) return json(SHARED_OWNER, 409);
  try {
    // The pages go one transaction each, so a run can stop part-way. The
    // sync state is cleared first, in one transaction, while the pages it
    // describes still exist: a failure at any point leaves either every
    // page and its state, or state already gone with the remaining pages
    // still listed by a new preview, so deleting again finishes the job.
    // A disconnected account syncs nothing, so nothing reads the state.
    const plan = await previewConnectorData(deps.storage, scope);
    if (plan.plan_hash !== planHash) {
      return json({ error: "conflict", message: "The account's data changed since the preview." }, 409);
    }
    let result: { deleted: number; changed: number };
    try {
      const refused = await engine.transaction(async (tx) => {
        const now = await by.lock(tx);
        if (now === null) return json(ACCOUNT_NOT_FOUND, 404);
        if (!isDisconnected(now)) return stillConnected();
        if (await sharesOwner(tx, now, scope.accountRef)) return json(SHARED_OWNER, 409);
        await forgetSyncState(tx, account.id);
        await by.audit(tx, { step: "started", pages: plan.pages });
        return null;
      });
      if (refused) return refused;
      const r = await deleteAllConnectorData(deps.storage, scope, { expectedPlanHash: planHash });
      result = { deleted: r.deleted.length, changed: r.changed.length };
    } catch (e) {
      if (e instanceof OperationError) throw e;
      console.error("[connector-account-actions] delete-data stopped part-way:", e instanceof Error ? e.name : "error");
      return json({ error: "delete_incomplete", message: "Deleting stopped part-way. Preview again and delete what is left." }, 500);
    }
    // The pages are gone: a row that cannot be written must not read as a delete that stopped.
    await engine.transaction((tx) => by.audit(tx, { step: "finished", ...result }))
      .catch((e: unknown) => console.error("[connector-account-actions] delete-data audit failed:", e instanceof Error ? e.name : "error"));
    return json({ ok: true, ...result });
  } catch (e) {
    if (e instanceof OperationError) return operationRefused(e);
    throw e;
  }
}

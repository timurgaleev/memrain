/**
 * What the admin does to one connected account besides choosing what it reads
 * (admin-connectors.ts), on an account the caller already checked.
 *
 *   retryHeld           makes the held items due now
 *   confirmDeletions    {count} lets the next run apply the deletions waiting for a yes
 *   keepDeletions       {count?} refuses them: the pages stay
 *   previewAccountData  counts what the account brought in, with a `plan_hash`
 *   deleteAccountData   {confirm_label, plan_hash} deletes exactly that, once the account is disconnected
 *
 * Each one that writes first locks the account and checks it again through
 * `by`, in the transaction that changes its sync state and leaves the audit row
 * `by` writes; only the pages of a delete go afterwards, one transaction each.
 * Each refusal is a code in `error`, with a `message` for the page.
 */
import { listAccounts, type ConnectorAccount } from "../core/connectors/accounts.ts";
import { PLAN_HASH_RE } from "../core/connectors/contacts-preview.ts";
import { accountRef, refScope } from "../core/connectors/model.ts";
import { deleteAllConnectorData, previewConnectorData } from "../core/connectors/retention.ts";
import { confirmHeldDeletes, forgetSyncState, rejectHeldDeletes, retryHeldItems } from "../core/connectors/sync-store.ts";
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

/** Thrown out of the settling transaction, so that nothing of it commits. */
class StaleCount extends Error {}

/**
 * Settle the deletions waiting for a yes or a no. With `count`, the number the
 * page showed, only when exactly that many were settled: a sync can hold more
 * between the page and the click. Without it, which only keeping them allows,
 * whatever waits now.
 */
async function settleDeletions(
  account: ConnectorAccount, deps: PickerDeps, body: Body, by: AccountActor,
  settle: (tx: Engine, accountId: string) => Promise<number>, as: "confirmed" | "kept",
): Promise<Response> {
  if (!body) return json({ error: "invalid body" }, 400);
  if (as === "confirmed" && typeof body.count !== "number") return json({ error: "count is required" }, 400);
  try {
    return await deps.storage.engine().transaction(async (tx) => {
      if (await by.lock(tx) === null) return json(ACCOUNT_NOT_FOUND, 404);
      const settled = await settle(tx, account.id);
      if (body.count !== undefined && body.count !== settled) throw new StaleCount();
      await by.audit(tx, { [as]: settled });
      return json({ ok: true, [as]: settled });
    });
  } catch (e) {
    if (e instanceof StaleCount) return json(STALE_PREVIEW, 409);
    throw e;
  }
}

export function confirmDeletions(account: ConnectorAccount, deps: PickerDeps, body: Body, by: AccountActor): Promise<Response> {
  return settleDeletions(account, deps, body, by, confirmHeldDeletes, "confirmed");
}

export function keepDeletions(account: ConnectorAccount, deps: PickerDeps, body: Body, by: AccountActor): Promise<Response> {
  return settleDeletions(account, deps, body, by, rejectHeldDeletes, "kept");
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

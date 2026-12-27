/**
 * Settling the deletions that wait: an item missing at its provider, or one of
 * more deletions than the mass-delete guard lets through, is asked about by
 * its id before its page goes. Only what the provider shows to be gone is
 * deleted; nothing is, because access to it was lost.
 *
 * The rows are `mass_delete` ones nobody has decided about (sync-store.ts
 * HELD_KINDS.checking). A run asks about PROVE_PER_RUN of them, the longest
 * waiting first, with the requests its streams left. Each answer is written in
 * its own short transaction under the run's fence, and only on the row as it
 * was read: a person's Keep, or the item seen again meanwhile, wins. All state
 * is on the rows, so a run that dies goes on in the next one.
 *
 *   gone       `delete_confirmed`; the same run deletes the page (softly).
 *   alive      The item is live again and read again by its id.
 *   no_access  The provider does not say whether it is gone: `access_lost`,
 *              its page stays until a person removes it or keeps it.
 *   postponed  No answer: asked again after 1, 3 and 7 days, then `access_lost`.
 *   stop       The whole account is refused: the pass ends, nothing is written.
 */
import type { Engine } from "../engine/interface.ts";
import type { ConnectorClient, ConnectorResponse } from "./client.ts";
import type { SyncAccount, SyncAdapter } from "./sync-engine.ts";
import { ACCESS_LOST, DELETE_CONFIRMED, HELD_KINDS, LEFT_OUT_REMOVED, READ_AGAIN, READ_UNSETTLED } from "./sync-store.ts";

/** The most items one run asks about, and so the most it deletes this way. */
export const PROVE_PER_RUN = 100;
const RETRY_DAYS = [1, 3, 7];
const DAY_MS = 86_400_000;
/** So many failures of the provider itself in a row end the pass. */
const OUTAGE_AFTER = 3;

export interface ProofContext {
  client: ConnectorClient;
  account: SyncAccount;
  externalId: string;
  /** `explicit`: the provider once said it is deleted. `absent`: it was only missing. Null: marked before this was recorded. */
  evidence: "explicit" | "absent" | null;
  /** The item's stored page. `truth` is its compiled_truth, as the renderer wrote it (`last_activity_at`, `drive_id`, `organizer`). */
  page: { slug: string; truth: Record<string, unknown> };
}

/** No answer: asked again later. `why` is a short code for the counts, never provider text. `outage`: the provider itself failed. */
export interface ProofPostponed { verdict: "postponed"; why: string; outage?: true }
/** The whole account is refused (401, 429, its request allowance spent). */
export interface ProofStop { verdict: "stop"; response: ConnectorResponse }

export type ContainerVerdict = { verdict: "open" } | ProofPostponed | ProofStop;
/** `leftOut`: gone by the person's own choice of folders, not at the provider. */
export type ProofVerdict = { verdict: "gone"; leftOut?: boolean } | { verdict: "alive" } | { verdict: "no_access" } | ProofPostponed | ProofStop;

/**
 * What a response to a proof's request says before the adapter reads it: null
 * for an answer of the provider about the item (a readable 200, its own 404 or
 * 410), otherwise the verdict to return. `res.class` never says that something
 * is gone: a 404 and a refusal have the same one.
 */
export function proofRefusal(res: ConnectorResponse): ProofPostponed | ProofStop | null {
  if (res.class === "ok") return null;
  if (res.class === "auth_required" || res.class === "rate_limited") return { verdict: "stop", response: res };
  if (res.status === 0) return { verdict: "postponed", why: "no_answer", outage: true };
  if (res.status >= 500) return { verdict: "postponed", why: `http_${res.status}`, outage: true };
  if (res.status === 404 || res.status === 410) return res.errorBody === undefined ? { verdict: "postponed", why: "unreadable" } : null;
  return { verdict: "postponed", why: res.class === "challenge" ? "unreadable" : `http_${res.status}` };
}

/** The verdict on a container from reading it: open only when it answered. */
export function containerOpen(res: ConnectorResponse): ContainerVerdict {
  return res.class === "ok" ? { verdict: "open" } : proofRefusal(res) ?? { verdict: "postponed", why: `http_${res.status}` };
}

/** A row as the pass read it: an answer is written only while it is still this. */
export interface HeldRow {
  externalId: string;
  version: string | null;
  evidence: ProofContext["evidence"];
  /** As text, and sent back as text: a Date, the driver's own included, loses the microseconds the write compares. */
  deletedAt: string;
  tries: number;
  page: ProofContext["page"];
}

async function dueRows(engine: Engine, accountId: string, now: Date, limit: number): Promise<HeldRow[]> {
  const r = await engine.query<{
    external_id: string; external_version: string | null; evidence: HeldRow["evidence"]; deleted_at: string; tries: number | string; slug: string; truth: Record<string, unknown> | null;
  }>(
    // scope: operator-only the sync worker and the operator's command read the pages of the one account they name
    `SELECT external_id, external_version, deletion_evidence AS evidence, deleted_upstream_at::text AS deleted_at, proof_tries AS tries, p.slug, p.compiled_truth AS truth
       FROM connector_items JOIN pages p ON p.slug = page_slug AND p.deleted_at IS NULL
      WHERE account_id = $1 AND ${HELD_KINDS.checking} AND (held_until IS NULL OR held_until <= $2)
      ORDER BY COALESCE(held_until, deleted_upstream_at), external_id LIMIT $3`,
    [accountId, now.toISOString(), limit],
  );
  return r.rows.map((x) => ({
    externalId: x.external_id, version: x.external_version, evidence: x.evidence, deletedAt: x.deleted_at, tries: Number(x.tries), page: { slug: x.slug, truth: x.truth ?? {} },
  }));
}

/** Write one answer on the row it was given for. `rereads`: the adapter can read an item again by its id. */
export async function recordProof(tx: Engine, accountId: string, row: HeldRow, verdict: Exclude<ProofVerdict, ProofStop>, now: Date, rereads: boolean): Promise<void> {
  const days = verdict.verdict === "postponed" ? RETRY_DAYS[row.tries] : undefined;
  const set = verdict.verdict === "gone"
    ? `held_reason = '${DELETE_CONFIRMED}', held_until = NULL${verdict.leftOut === true ? `, last_error = '${LEFT_OUT_REMOVED}'` : ""}`
    // READ_UNSETTLED: the next read of it writes it again, whatever changed while it counted as gone.
    : verdict.verdict === "alive"
      ? `held_reason = ${rereads ? `'${READ_AGAIN}'` : "NULL"}, held_until = ${rereads ? "$6::timestamptz" : "NULL"}, deleted_upstream_at = NULL,
         last_seen_at = $6, ${READ_UNSETTLED}, last_error = NULL, deletion_evidence = NULL, proof_tries = 0`
      : days !== undefined
        ? `proof_tries = proof_tries + 1, held_until = $6::timestamptz`
        : `proof_state = '${ACCESS_LOST}', held_until = NULL`;
  const at = new Date(now.getTime() + (days ?? 0) * DAY_MS).toISOString();
  await tx.query(
    `UPDATE connector_items SET ${set}
      WHERE account_id = $1 AND external_id = $2 AND ${HELD_KINDS.checking}
        AND external_version IS NOT DISTINCT FROM $3 AND deletion_evidence IS NOT DISTINCT FROM $4 AND deleted_upstream_at = $5::text::timestamptz`,
    [accountId, row.externalId, row.version, row.evidence, row.deletedAt, ...(set.includes("$6") ? [at] : [])],
  );
}

/** An adapter that cannot ask: everything not decided yet is the person's to decide. */
export async function leaveToPerson(tx: Engine, accountId: string): Promise<void> {
  await tx.query(`UPDATE connector_items SET proof_state = '${ACCESS_LOST}', held_until = NULL WHERE account_id = $1 AND ${HELD_KINDS.checking}`, [accountId]);
}

/** What a pass found: items asked about, by verdict, and why the rest were postponed. */
export interface ProofRun {
  /** Items whose verdict is counted below, those of a container that did not answer included. */
  asked: number;
  gone: number;
  alive: number;
  no_access: number;
  postponed: number;
  reasons: Record<string, number>;
  /** The refusal that ended the pass; null when none did. */
  stopped: ConnectorResponse | null;
}

/**
 * Ask about the account's waiting items that are due. `record` writes each
 * answer and says whether the run may go on; without it nothing is written.
 */
export async function proveHeld(engine: Engine, opts: {
  adapter: SyncAdapter;
  account: SyncAccount;
  client: ConnectorClient;
  now: Date;
  limit?: number;
  record?: (row: HeldRow, verdict: Exclude<ProofVerdict, ProofStop>) => Promise<boolean>;
}): Promise<ProofRun> {
  const { adapter, account, client } = opts;
  const run: ProofRun = { asked: 0, gone: 0, alive: 0, no_access: 0, postponed: 0, reasons: {}, stopped: null };
  if (adapter.proveGone === undefined) return run;
  const containers = new Map<string, ContainerVerdict>();
  let outages = 0;
  for (const row of await dueRows(engine, account.id, opts.now, opts.limit ?? PROVE_PER_RUN)) {
    if (client.allowanceSpent()) break;
    const ctx: ProofContext = { client, account, externalId: row.externalId, evidence: row.evidence, page: row.page };
    const key = adapter.containerKey?.(ctx) ?? "";
    let verdict: ProofVerdict | { verdict: "open" } | undefined = containers.get(key);
    if (verdict === undefined) {
      const container = await adapter.proveContainer?.(ctx) ?? { verdict: "open" as const };
      containers.set(key, container);
      verdict = container;
    }
    if (verdict.verdict === "open") verdict = await adapter.proveGone(ctx);
    if (verdict.verdict === "stop") {
      run.stopped = verdict.response;
      break;
    }
    run.asked++;
    run[verdict.verdict]++;
    if (verdict.verdict === "postponed") run.reasons[verdict.why] = (run.reasons[verdict.why] ?? 0) + 1;
    if (opts.record !== undefined && !(await opts.record(row, verdict))) break;
    outages = verdict.verdict === "postponed" && verdict.outage === true ? outages + 1 : 0;
    if (outages >= OUTAGE_AFTER) break;
  }
  return run;
}

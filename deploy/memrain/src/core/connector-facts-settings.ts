/**
 * The per-account switch for paid fact extraction from connector pages
 * (cycle/connector-facts.ts), shared by `memrain connectors facts` and the
 * admin's Connections page: the price of a full pass, why turning it on must
 * be refused, and the audited write.
 *
 * Turning it on always sets a daily cap in (0, CONNECTOR_FACTS_MAX_CAP_USD];
 * the phase reads nothing for an account whose cap is 0, and each call it makes
 * is booked against what is left of that cap and the brain's daily budget.
 */
import { costUsd, priceFor } from "./budget.ts";
import type { Storage } from "./storage.ts";
import type { Engine } from "./engine/interface.ts";
import { writeMemberAudit, type MemberActor } from "./members.ts";
import { slotTagWorstCase } from "./fact-slot-tagging.ts";
import { DEFAULT_EXTRACTION_MAX_TOKENS, EXTRACT_WINDOW_CHARS } from "./facts-extract.ts";
import {
  CONNECTOR_FACTS_MAX_CAP_USD,
  connectorFactsModel,
  connectorFactsSeenSince,
  connectorFactsSetupRefusal,
  connectorFactsTier,
  connectorFactsTypes,
  connectorFactsVersions,
  connectorFactsWindows,
  eligibleConnectorPagesSql,
  factsReadableFileSql,
  inScopeSql,
  isFileSource,
} from "./cycle/connector-facts.ts";

/** Typical answer size per call, in output tokens. */
const TYPICAL_OUTPUT_TOKENS = 500;
/** Characters per token for the estimate. */
const CHARS_PER_TOKEN = 4;
/** The extractor's system prompt (3.3K characters for conversations, 3.9K for documents) and framing, in tokens, sent with every call. */
const PROMPT_TOKENS = 1000;

export interface ConnectorFactsEstimate {
  account_id: string;
  enabled: boolean;
  cap_usd: number;
  eligible_pages: number;
  total_chars: number;
  est_input_tokens: number;
  est_usd_typical: number;
  est_usd_worst: number;
  model: string;
  pages_per_day_last7: number;
  days_to_drain_at_cap: number | null;
}

const round = (n: number, places = 4): number => Number(n.toFixed(places));

/** A cap the column takes and the phase spends against: above 0, at most the maximum, to four decimals. */
export function validFactsCap(cap: unknown): cap is number {
  return typeof cap === "number" && Number.isFinite(cap) && cap > 0 && cap <= CONNECTOR_FACTS_MAX_CAP_USD
    && Number(cap.toFixed(4)) === cap;
}

/** What a full pass over the account's eligible pages would cost; no call, no write. */
export async function estimateConnectorFacts(
  storage: Storage,
  account: { id: string; source_id: string; source_kind: string | null; facts_extraction: boolean; cap_usd: number },
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): Promise<ConnectorFactsEstimate> {
  const model = connectorFactsModel(env);
  const maxWindows = connectorFactsWindows(account.source_kind, env);
  const types = connectorFactsTypes(account.source_kind);
  const seenSince = await connectorFactsSeenSince(storage.engine(), account.id);
  const readable = EXTRACT_WINDOW_CHARS * maxWindows;
  const engine = storage.engine();
  // A shared page counts for this account only when the phase would give it
  // to this account; an account that is off counts as if it were on. Each
  // window of a long page is its own call, with its own prompt; windows end
  // at paragraph breaks, so a long page may take every window it is allowed.
  const totals = await engine.query<{ pages: string | number; chars: string | number | null; windows: string | number | null; worst_windows: string | number | null }>(
    `SELECT count(*) AS pages, sum(least(length(e.markdown_body), ${readable})) AS chars,
            sum(least(${maxWindows}, greatest(1, ceil(length(e.markdown_body)::numeric / ${EXTRACT_WINDOW_CHARS})))) AS windows,
            sum(CASE WHEN length(e.markdown_body) <= ${EXTRACT_WINDOW_CHARS} THEN 1 ELSE ${maxWindows} END) AS worst_windows
       FROM (${eligibleConnectorPagesSql()}) e`,
    [account.id, account.source_id, types, connectorFactsVersions(account.source_kind), model, 1_000_000, seenSince],
  );
  const recent = await engine.query<{ n: string | number }>(
    `SELECT count(*) AS n FROM pages p
      WHERE p.source_id = $2 AND p.deleted_at IS NULL AND p.type = ANY($3::text[]) AND ${factsReadableFileSql("p")}
        AND p.updated_at >= $4::timestamptz - interval '7 days'
        AND ${inScopeSql("$5")}`,
    [account.id, account.source_id, types, now.toISOString(), seenSince],
  );
  const pages = Number(totals.rows[0]?.pages ?? 0);
  const chars = Number(totals.rows[0]?.chars ?? 0);
  const windows = Number(totals.rows[0]?.windows ?? 0);
  const worstWindows = Number(totals.rows[0]?.worst_windows ?? 0);
  const textTokens = Math.ceil(chars / CHARS_PER_TOKEN);
  const inputTokens = textTokens + windows * PROMPT_TOKENS;
  const priced = priceFor(model) !== null;
  const typical = priced ? costUsd(model, { inputTokens, outputTokens: windows * TYPICAL_OUTPUT_TOKENS }) : Number.NaN;
  // Worst, per window: the model declines it at the output cap, then reads
  // both halves and each answer is cut at the cap and retried once at twice
  // the cap. That is the text three times over with five prompts, and seven
  // caps out. The two halves' twenty facts at most are then tagged with slots
  // in two more calls.
  const slot = slotTagWorstCase();
  const worst = priced
    ? costUsd(model, {
        inputTokens: textTokens * 3 + worstWindows * (PROMPT_TOKENS * 5 + slot.inputTokens * 2),
        outputTokens: worstWindows * (DEFAULT_EXTRACTION_MAX_TOKENS * 7 + slot.outputTokens * 2),
      })
    : Number.NaN;
  return {
    account_id: account.id,
    enabled: account.facts_extraction,
    cap_usd: account.cap_usd,
    eligible_pages: pages,
    total_chars: chars,
    est_input_tokens: inputTokens,
    est_usd_typical: round(typical),
    est_usd_worst: round(worst),
    model,
    pages_per_day_last7: round(Number(recent.rows[0]?.n ?? 0) / 7, 2),
    days_to_drain_at_cap: account.cap_usd > 0 && priced ? round(typical / account.cap_usd, 2) : null,
  };
}

/** Why an account never yields facts, on or off, by its source's kind and its services, or null when it can. */
export function factsUnavailable(sourceKind: string | null, services: readonly string[]): string | null {
  if (sourceKind === "calendar") return "calendar accounts carry no narrated claims; facts are read from mail, chats, meetings and documents only";
  if (sourceKind === "github") return "issues and pull requests are not read for facts; they stay searchable";
  if (sourceKind === "contacts") return "contacts are not read for facts; they stay searchable";
  if (isFileSource(sourceKind) && services.length > 0 && services.every((s) => s === "sharepoint")) {
    return "SharePoint documents are not read for facts yet; they stay searchable";
  }
  return null;
}

/** Why turning extraction on must refuse, or null when every precondition holds. */
export async function enableRefusal(
  storage: Storage,
  account: { source_id: string; source_kind: string | null; services: readonly string[] },
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const refusal = factsUnavailable(account.source_kind, account.services) ?? connectorFactsSetupRefusal(env);
  if (refusal !== null) return refusal;
  const model = connectorFactsModel(env);
  if (priceFor(model) === null) return `model '${model}' has no price, so its spend cannot be capped`;
  const tier = await connectorFactsTier(storage.engine(), account.source_id, null);
  if (tier !== "external") {
    return `facts from source '${account.source_id}' would be written at the ${tier ?? "unknown"} tier, not external; `
      + "connector facts are outside text and the write gate must check them as such (give the account a mailbox, chat, meeting or drive source)";
  }
  return null;
}

export interface ConnectorFactsState {
  facts_extraction: boolean;
  facts_cap_usd_daily: number;
}

/** `documents`: the reader was shown a file account's documents, not messages; absent, messages. */
export type ConnectorFactsChange = { enable: true; capUsd: number; documents?: boolean } | { enable: false };

export type SetConnectorFactsResult =
  | { ok: true; before: ConnectorFactsState; after: ConnectorFactsState }
  | { ok: false; code: "refused"; refusal: string }
  | { ok: false; code: "reauth_required" | "member_source" | "source_changed" };

/** What the admin's call may not do on its own, judged against the locked row. The CLI passes none. */
export interface ConnectorFactsGuard {
  /** False: the session holds no fresh passkey, so turning on or raising the cap is refused. */
  fresh?: boolean;
  /** Refuse turning on an account a member connected, or one in a source a member holds. */
  refuseMemberOwned?: boolean;
}

async function lockedState(tx: Engine, id: string): Promise<(ConnectorFactsState & { provider: string; member_owned: boolean; member_id: string | null; documents: boolean }) | null> {
  const r = await tx.query<{ facts_extraction: boolean; cap: string | number; provider: string; member_id: string | null; held: boolean }>(
    // scope: operator-only the one named account's facts switch and whether a member holds its source, never what it read
    `SELECT a.facts_extraction, a.facts_cap_usd_daily AS cap, a.provider, a.member_id,
            EXISTS (SELECT 1 FROM member_sources ms WHERE ms.source_id = a.source_id) AS held
       FROM connector_accounts a WHERE a.id = $1::uuid FOR UPDATE OF a`,
    [id],
  );
  const row = r.rows[0];
  if (!row) return null;
  // The source after the account, the order a reconnect takes them in: its kind cannot change until this commits.
  const src = await tx.query<{ kind: string }>(
    // scope: operator-only the kind of the one named account's own source
    `SELECT kind FROM sources WHERE id = (SELECT source_id FROM connector_accounts WHERE id = $1::uuid) FOR SHARE`, [id]);
  return {
    facts_extraction: row.facts_extraction, facts_cap_usd_daily: Number(row.cap), provider: row.provider,
    member_id: row.member_id, member_owned: row.member_id !== null || row.held, documents: isFileSource(src.rows[0]?.kind ?? null),
  };
}

/**
 * Turn extraction on (with its cap) or off for one account, recorded in
 * connector_audit and, for a member's account, in its member's audit. Turning
 * it on re-checks enableRefusal first, and `guard`, and whether the account
 * still holds what the reader was shown (`documents`), are judged under the row
 * lock, so a change that landed meanwhile cannot be widened past. Null when
 * there is no such account.
 */
export async function setConnectorFacts(
  storage: Storage,
  accountId: string,
  change: ConnectorFactsChange,
  who: MemberActor,
  env: NodeJS.ProcessEnv = process.env,
  guard: ConnectorFactsGuard = {},
): Promise<SetConnectorFactsResult | null> {
  if (change.enable && !validFactsCap(change.capUsd)) throw new RangeError(`cap must be above 0 and at most ${CONNECTOR_FACTS_MAX_CAP_USD}`);
  const engine = storage.engine();
  if (change.enable) {
    const src = await engine.query<{ source_id: string; services: string[]; source_kind: string | null }>(
      `SELECT a.source_id, a.services, s.kind AS source_kind FROM connector_accounts a LEFT JOIN sources s ON s.id = a.source_id WHERE a.id = $1::uuid`,
      [accountId],
    );
    if (!src.rows[0]) return null;
    const refusal = await enableRefusal(storage, src.rows[0], env);
    if (refusal !== null) return { ok: false, code: "refused", refusal };
  }
  return engine.transaction(async (tx): Promise<SetConnectorFactsResult | null> => {
    const before = await lockedState(tx, accountId);
    if (!before) return null;
    if (change.enable) {
      if (before.documents !== (change.documents === true)) return { ok: false, code: "source_changed" };
      if (guard.refuseMemberOwned === true && before.member_owned) return { ok: false, code: "member_source" };
      const widens = !before.facts_extraction || change.capUsd > before.facts_cap_usd_daily;
      if (guard.fresh === false && widens) return { ok: false, code: "reauth_required" };
    }
    const after: ConnectorFactsState = change.enable
      ? { facts_extraction: true, facts_cap_usd_daily: change.capUsd }
      : { facts_extraction: false, facts_cap_usd_daily: before.facts_cap_usd_daily };
    await tx.query(
      `UPDATE connector_accounts SET facts_extraction = $2, facts_cap_usd_daily = $3, updated_at = now() WHERE id = $1::uuid`,
      [accountId, after.facts_extraction, after.facts_cap_usd_daily],
    );
    const detail = {
      provider: before.provider,
      facts_extraction: { from: before.facts_extraction, to: after.facts_extraction },
      facts_cap_usd_daily: { from: before.facts_cap_usd_daily, to: after.facts_cap_usd_daily },
    };
    await tx.query(
      `INSERT INTO connector_audit (actor, account_id, action, detail) VALUES ($1, $2, 'account_facts', $3::text::jsonb)`,
      [who.actor, accountId, JSON.stringify(detail)],
    );
    if (before.member_id !== null) {
      await writeMemberAudit(tx, who, { memberId: before.member_id, action: "connector_facts", detail: { account_id: accountId, ...detail } });
    }
    return { ok: true as const, before: { facts_extraction: before.facts_extraction, facts_cap_usd_daily: before.facts_cap_usd_daily }, after };
  });
}

/**
 * connector-facts — opt-in, paid cycle phase that extracts facts from the mail,
 * chat and meeting pages, and the documents, of the connector accounts that
 * enabled it.
 *
 * Every other paid fact phase leaves connector pages alone. An account opts in
 * per account (`connector_accounts.facts_extraction`, migration 196) with its
 * own daily dollar cap (`facts_cap_usd_daily`, at most $20): `memrain
 * connectors facts <account> --enable --cap <usd> --apply`. Calendar pages are
 * never read. Of a file account (Google Drive, OneDrive) only
 * documents people write are read (CONNECTOR_FACTS_FILE_FORMATS), each up to
 * CONNECTOR_FACTS_FILE_WINDOWS windows from its start.
 *
 * Spend: each account's calls are booked to their own spend client
 * (`connector-facts:<account>`) at the account's cap, inside the
 * `connector-facts` wallet path, so a spent facts cap never stops the
 * account's sync (`connector:<account>`), and the brain-wide daily cap still
 * binds. Every call holds its worst case before it is sent, so two runs at
 * once stay inside the cap. Haiku by default (MEMRAIN_CONNECTOR_FACTS_MODEL).
 *
 * Per account and run: at most CONNECTOR_FACTS_PAGE_LIMIT pages, newest first,
 * mapped to the account through connector_items. A page two accounts map is
 * read once, by the lowest-id account that has the phase enabled. A page is
 * skipped when its search mirror is quarantined, when it was read at this
 * body and extractor version (`facts_backfill_scans`), while it is parked
 * after a failure (`synth_failures`, phase connector-facts), and when its
 * page opts out of model reads (model-read-opt-out.ts: `facts_extraction: false`
 * in its truth or frontmatter, or a record / private / none mail tier).
 *
 * Writes: facts carry `written_by = connector-facts:<account>` and the page as
 * `source_slug`, private by default, HIGH notability only. The write gate
 * fails closed here: a row tier that reads as anything but external, or a gate
 * that cannot assess a fact, parks the page with no fact of its batch stored.
 *
 * FALLS-OPEN per page: a failure is collected in `errors[]` and the phase
 * never throws (the cycle marks it `warn`).
 */
import type { Engine } from "../engine/interface.ts";
import type { Storage } from "../storage.ts";
import { brainDailyCapUsd, daySpendUsd, paidPathWallet, runInWallet, runWithSpendClient } from "../budget.ts";
import { FACTS_EXTRACT_VERSION, factsExtractionEnabled, factsMaxWindows } from "../facts-extract.ts";
import { copyScanVersion, DOCUMENT_PAGE_TYPE, DOCUMENT_READ_VERSIONS, documentHasNoText, documentParts, FACTS_DOCUMENT_VERSION, readCopyOf, recordEarlierTexts, scanCountsSql } from "../facts-document.ts";
import { modelReadablePageSql } from "../model-read-opt-out.ts";
import { DRIVE_STREAM, driveSeenSince } from "../connectors/google/drive.ts";
import { readCursor } from "../connectors/sync-store.ts";
import { DEFAULT_HAIKU_MODEL } from "../llm/haiku.ts";
import type { SonnetFn } from "../llm/sonnet.ts";
import { PAGE_MIRROR_PATH_SQL, notSynthesizedPageSql, pageSourcePath } from "../page-index.ts";
import { quarantineFilterFragment } from "../quarantine.ts";
import { recordSynthFailure, recordSynthSkip } from "../synthesis/synth-failures.ts";
import { effectiveRowTier, resolveRowGateMode, RowGateError } from "../write-gate-rows.ts";
import { acquireWorkerLock, heartbeatWorkerLock, releaseWorkerLock } from "../jobs/worker-lock.ts";
import { extractAndRecordPage, type FactsPageRow } from "./conversation-facts-backfill.ts";
import { phaseFenceCheck } from "./phase-context.ts";

/** Pages one account may have read per run; the rest wait for the next run. */
export const CONNECTOR_FACTS_PAGE_LIMIT = 50;

/** The page kinds the phase reads. Calendar entries carry no narrated claims. */
export const CONNECTOR_FACTS_TYPES: readonly string[] = ["connector-mail", "connector-chat", "connector-meeting"];

/**
 * The file formats read for facts, as the page's `format` names them: PDF, Word,
 * PowerPoint and their twins, and `export` (a Google Doc or Slides). Plain text
 * and Markdown are out: in a real drive most of them are source code, logs and
 * package READMEs. Tables carry no narrated claims.
 */
export const CONNECTOR_FACTS_FILE_FORMATS: readonly string[] = ["pdf", "docx", "doc", "odt", "rtf", "pptx", "ppt", "odp", "export"];

/** Windows read of one document (about 60,000 characters); the rest of a longer one is not read for facts. */
export const CONNECTOR_FACTS_FILE_WINDOWS = 5;

/** Whether an account on a source of this kind holds files (Google Drive, OneDrive, SharePoint). */
export function isFileSource(sourceKind: string | null): boolean {
  return sourceKind === "drive";
}

/** The page types read of an account on a source of this kind. A mailbox or chat account's files are not read. */
export function connectorFactsTypes(sourceKind: string | null): string[] {
  return isFileSource(sourceKind) ? ["connector-file"] : [...CONNECTOR_FACTS_TYPES];
}

/** The versions a page of such an account counts as read at (`$4` of eligibleConnectorPagesSql). */
export function connectorFactsVersions(sourceKind: string | null): string[] {
  return isFileSource(sourceKind) ? [...DOCUMENT_READ_VERSIONS] : [FACTS_EXTRACT_VERSION];
}

/** Extractor calls one page of such an account may take. */
export function connectorFactsWindows(sourceKind: string | null, env: NodeJS.ProcessEnv = process.env): number {
  const windows = factsMaxWindows(env["MEMRAIN_FACTS_MAX_WINDOWS"]);
  return isFileSource(sourceKind) ? Math.max(windows, CONNECTOR_FACTS_FILE_WINDOWS) : windows;
}

/**
 * SQL: account `$1` still has page `p` in scope: its provider did not mark it
 * gone, the item was seen since `seen` (driveSeenSince), and a file lies in no
 * shared drive the owner left out, is neither failing nor held (one whose
 * folders cannot be read may lie in an excluded folder), and comes from Google
 * Drive or OneDrive while the account still reads it. A SharePoint file is
 * never in: its item names a library, not the site the owner ticks.
 */
export function inScopeSql(seen: string): string {
  // `::text` first: a bare timestamptz parameter goes through postgres-js's `new Date(x)`, which throws on `infinity`.
  // scope: operator-only the one account of `$1` and its items, joined to a page the caller scopes by source
  return `EXISTS (
               SELECT 1 FROM connector_items ci JOIN connector_accounts ca ON ca.id = ci.account_id
                WHERE ci.account_id = $1::uuid AND ci.page_slug = p.slug
                  AND ci.deleted_upstream_at IS NULL AND ci.last_seen_at >= ${seen}::text::timestamptz
                  AND (p.type <> 'connector-file' OR (ci.fail_count = 0 AND ci.held_reason IS NULL
                    AND CASE split_part(ci.external_id, ':', 1) WHEN 'gdrive' THEN 'drive' WHEN 'onedrive' THEN 'onedrive' END = ANY(ca.services)))
                  AND (p.compiled_truth->>'drive_id' IS NULL
                    OR jsonb_typeof(ca.config->'shared_drives') IS DISTINCT FROM 'array'
                    OR ca.config->'shared_drives' @> to_jsonb(p.compiled_truth->>'drive_id'))
             )`;
}

/** Since when `accountId`'s items must have been seen to be read (driveSeenSince). */
export async function connectorFactsSeenSince(engine: Engine, accountId: string): Promise<string> {
  // scope: operator-only the one named account's own settings and listing state
  const r = await engine.query<{ config: Record<string, unknown> }>(`SELECT config FROM connector_accounts WHERE id = $1::uuid`, [accountId]);
  return driveSeenSince({ config: r.rows[0]?.config ?? {} }, await readCursor(engine, accountId, DRIVE_STREAM));
}

/** SQL: page `alias` is not a file, or is a file in a format read for facts. */
export function factsReadableFileSql(alias: string): string {
  return `(${alias}.type <> 'connector-file' OR ${alias}.compiled_truth->>'format' IN (${CONNECTOR_FACTS_FILE_FORMATS.map((f) => `'${f}'`).join(", ")}))`;
}

/** Backoff phase, wallet path and lock prefix. */
export const CONNECTOR_FACTS_PHASE = "connector-facts";

/** Highest daily cap an account may set (the migration 196 CHECK). */
export const CONNECTOR_FACTS_MAX_CAP_USD = 20;

const LOCK_TTL_SEC = 900;

/** Failed reads of one page at one body and model before it is given up on until it changes. */
export const MAX_PAGE_ATTEMPTS = 3;

/** The writer stamped on an account's facts; `--forget` selects by it. */
export function connectorFactsWriter(accountId: string): string {
  return `connector-facts:${accountId}`;
}

/** The spend client an account's extraction calls are booked to. */
export function connectorFactsSpendClient(accountId: string): string {
  return `connector-facts:${accountId}`;
}

/** MEMRAIN_CONNECTOR_FACTS_MODEL, else Haiku. */
export function connectorFactsModel(env: NodeJS.ProcessEnv = process.env): string {
  return env["MEMRAIN_CONNECTOR_FACTS_MODEL"]?.trim() || DEFAULT_HAIKU_MODEL;
}

export interface ConnectorFactsAccount {
  id: string;
  source_id: string;
  source_kind: string | null;
  cap_usd: number;
}

/** Accounts with the phase enabled and a cap above zero, by id. */
export async function enabledConnectorFactsAccounts(engine: Engine): Promise<ConnectorFactsAccount[]> {
  // scope: operator-only the cycle lists every opted-in account; each is then read in its own source
  const r = await engine.query<{ id: string; source_id: string; source_kind: string | null; cap_usd: string | number }>(
    `SELECT a.id::text AS id, a.source_id, s.kind AS source_kind, a.facts_cap_usd_daily AS cap_usd
       FROM connector_accounts a LEFT JOIN sources s ON s.id = a.source_id
      WHERE a.facts_extraction AND a.facts_cap_usd_daily > 0
      ORDER BY a.id`,
  );
  return r.rows.map((row) => ({ ...row, cap_usd: Number(row.cap_usd) }));
}

/**
 * Why the phase must not spend now, or null: the row write gate must
 * quarantine outside rows (MEMRAIN_WRITE_GATE_ROWS=quarantine, not lowered by
 * MEMRAIN_WRITE_GATE_EXTERNAL) and the brain must have a daily budget.
 */
export function connectorFactsSetupRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env["MEMRAIN_WRITE_GATE_ROWS"]?.trim().toLowerCase() !== "quarantine"
    || resolveRowGateMode("external", "", env) !== "quarantine") {
    return "the row write gate does not quarantine outside rows: set MEMRAIN_WRITE_GATE_ROWS=quarantine (and leave MEMRAIN_WRITE_GATE_EXTERNAL unset or quarantine) first";
  }
  if (brainDailyCapUsd(env) === null) return "the brain has no daily budget: set MEMRAIN_DAILY_BUDGET_USD first";
  return null;
}

/**
 * Whether the daemon schedules the phase: extraction is on and at least one
 * account enabled it. An unreadable table (a schema before 196) schedules
 * nothing.
 */
export async function connectorFactsScheduled(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (!factsExtractionEnabled(env["MEMRAIN_FACTS_EXTRACTION"])) return false;
  try {
    return (await enabledConnectorFactsAccounts(engine)).length > 0;
  } catch {
    return false;
  }
}

/**
 * The live pages `accountId` may have read, newest first: its own mapped
 * pages of the types `$3` in its source (a file only in a format read for
 * facts) that the provider still has in scope, long enough to carry a claim,
 * that does not opt out of model reads (model-read-opt-out.ts), not quarantined, not read at this body (scanCountsSql), not parked, and not owned by a
 * lower-id account that has the phase enabled. `$1` account id, `$2` source,
 * `$3` types, `$4` extractor versions (connectorFactsVersions), `$5` model, `$6` limit, `$7` seen since.
 */
export function eligibleConnectorPagesSql(): string {
  return `SELECT p.slug, p.type, p.markdown_body, p.source_id, p.content_hash
            FROM pages p
           WHERE p.source_id = $2
             AND p.deleted_at IS NULL
             AND p.type = ANY($3::text[])
             AND ${factsReadableFileSql("p")}
             AND length(btrim(p.markdown_body)) >= 80
             AND ${modelReadablePageSql("p")}
             AND ${notSynthesizedPageSql("p")}
             AND ${inScopeSql("$7")}
             AND NOT EXISTS (
               SELECT 1 FROM connector_items lo
                 JOIN connector_accounts la ON la.id = lo.account_id
                WHERE lo.page_slug = p.slug AND lo.deleted_upstream_at IS NULL AND la.source_id = p.source_id
                  AND la.facts_extraction AND la.facts_cap_usd_daily > 0
                  AND la.id < $1::uuid
             )
             AND NOT EXISTS (
               SELECT 1 FROM documents qd
                WHERE qd.source_path = ${PAGE_MIRROR_PATH_SQL}
                  AND NOT (${quarantineFilterFragment("qd")})
             )
             AND NOT EXISTS (
               SELECT 1 FROM facts_backfill_scans s
                WHERE s.source_id = p.source_id AND s.slug = p.slug
                  AND s.content_hash = p.content_hash AND ${scanCountsSql("s", "p", "$4")}
             )
             AND NOT EXISTS (
               SELECT 1 FROM synth_failures f
                WHERE f.doc_id = ${PAGE_MIRROR_PATH_SQL} AND f.phase = '${CONNECTOR_FACTS_PHASE}'
                  AND f.content_hash = p.content_hash AND f.model = $5
                  AND f.next_eligible_at > now()
             )
           ORDER BY p.updated_at DESC, p.slug
           LIMIT $6`;
}

/**
 * The account's cap as it stands now, and whether its provider still has the
 * page in scope; null when the switch is off, or the source has become
 * a file source, or stopped being one, since the run began: an approval given
 * after that is not for the pages this run holds. Asked before each page, so turning extraction off, lowering the cap or excluding a folder
 * stops a run that is under way.
 */
async function currentAllowance(engine: Engine, account: { id: string; source_kind: string | null }, page: { slug: string; source_id: string }): Promise<{ capUsd: number; inScope: boolean } | null> {
  const r = await engine.query<{ cap: string | number; source_kind: string | null; in_scope: boolean }>(
    // scope: operator-only the one running account's own switch and its own item
    `SELECT a.facts_cap_usd_daily AS cap, (SELECT s.kind FROM sources s WHERE s.id = a.source_id) AS source_kind,
            EXISTS (SELECT 1 FROM pages p WHERE p.slug = $2 AND p.source_id = $3 AND p.deleted_at IS NULL AND ${inScopeSql("$4")}) AS in_scope
       FROM connector_accounts a WHERE a.id = $1::uuid AND a.facts_extraction`,
    [account.id, page.slug, page.source_id, await connectorFactsSeenSince(engine, account.id)],
  );
  const row = r.rows[0];
  return row && isFileSource(row.source_kind) === isFileSource(account.source_kind) ? { capUsd: Number(row.cap), inScope: row.in_scope } : null;
}

/** The pages the next run of `account` would read, at most `limit`. */
export async function eligibleConnectorPages(
  engine: Engine,
  account: { id: string; source_id: string; source_kind: string | null },
  model: string,
  limit: number,
): Promise<FactsPageRow[]> {
  const r = await engine.query<FactsPageRow>(eligibleConnectorPagesSql(), [
    account.id, account.source_id, connectorFactsTypes(account.source_kind), connectorFactsVersions(account.source_kind), model, limit, await connectorFactsSeenSince(engine, account.id),
  ]);
  return r.rows;
}

/**
 * The trust tier a connector fact on `sourceId` (drawn from `sourceSlug`, when
 * given) is written at. The phase writes only at `external`: an owner-tier
 * fact would pass the write gate unread.
 */
export async function connectorFactsTier(engine: Engine, sourceId: string, sourceSlug: string | null): Promise<string | null> {
  const at = await effectiveRowTier(engine, { newFact: { principal: null, sourceId, sourceSlug } });
  return at?.tier ?? null;
}

export interface ConnectorFactsOptions {
  /** Test seam — inject a fake model; bypasses the MEMRAIN_FACTS_EXTRACTION gate. */
  sonnetFn?: SonnetFn;
  modelId?: string;
  /** Paid pages per account per run. Default CONNECTOR_FACTS_PAGE_LIMIT. */
  maxPagesPerAccount?: number;
  now?: () => Date;
}

export interface ConnectorFactsAccountResult {
  accountId: string;
  pagesConsidered: number;
  pagesProcessed: number;
  factsWritten: number;
  zeroYieldRecorded: number;
  spentUsd: number;
  /** The account's facts cap for the UTC day was reached; its other pages wait. */
  capReached: boolean;
  /** Another run holds this account. */
  locked: boolean;
}

export interface ConnectorFactsResult {
  ran: boolean;
  reason?: string;
  accounts: ConnectorFactsAccountResult[];
  pagesProcessed: number;
  factsWritten: number;
  spentUsd: number;
  errors: { slug: string; message: string }[];
}

export async function connectorFactsPhase(storage: Storage, opts: ConnectorFactsOptions = {}): Promise<ConnectorFactsResult> {
  const result: ConnectorFactsResult = { ran: false, accounts: [], pagesProcessed: 0, factsWritten: 0, spentUsd: 0, errors: [] };
  if (!opts.sonnetFn && !factsExtractionEnabled()) {
    return { ...result, reason: "extraction disabled: set MEMRAIN_FACTS_EXTRACTION=1" };
  }
  const engine = storage.engine();
  const accounts = await enabledConnectorFactsAccounts(engine);
  if (accounts.length === 0) return { ...result, reason: "no connector account has facts extraction enabled" };
  // Checked on every run, not only at enable: a gate lowered since then
  // stops the phase rather than letting outside text through unheld.
  const refusal = connectorFactsSetupRefusal();
  if (refusal !== null) return { ...result, reason: refusal, errors: [{ slug: CONNECTOR_FACTS_PHASE, message: refusal }] };
  result.ran = true;
  const model = opts.modelId ?? connectorFactsModel();
  for (const account of accounts) {
    const r = await runAccount(storage, account, model, opts, result.errors);
    result.accounts.push(r);
    result.pagesProcessed += r.pagesProcessed;
    result.factsWritten += r.factsWritten;
    result.spentUsd += r.spentUsd;
  }
  result.spentUsd = Number(result.spentUsd.toFixed(6));
  return result;
}

/**
 * Files one run looks at per paid page it may read: a file without text or a
 * copy costs no call and does not count against the limit.
 */
const FREE_PAGES_FACTOR = 10;

/** The version to record a file page at without reading it: it has no text, or is a copy of a file read before; null when it must be read. */
async function readWithoutCall(engine: Engine, accountId: string, page: FactsPageRow): Promise<string | null> {
  if (page.type !== DOCUMENT_PAGE_TYPE) return null;
  if (documentHasNoText(documentParts(page.markdown_body).text)) return FACTS_DOCUMENT_VERSION;
  const copied = await readCopyOf(engine, accountId, page);
  return copied ? copyScanVersion(copied) : null;
}

async function runAccount(
  storage: Storage,
  account: ConnectorFactsAccount,
  model: string,
  opts: ConnectorFactsOptions,
  errors: ConnectorFactsResult["errors"],
): Promise<ConnectorFactsAccountResult> {
  const engine = storage.engine();
  const now = opts.now ?? (() => new Date());
  const out: ConnectorFactsAccountResult = {
    accountId: account.id, pagesConsidered: 0, pagesProcessed: 0, factsWritten: 0, zeroYieldRecorded: 0,
    spentUsd: 0, capReached: false, locked: false,
  };
  const client = connectorFactsSpendClient(account.id);
  const lockId = `${CONNECTOR_FACTS_PHASE}:${account.id}`;
  const holder = `pid-${process.pid}:${crypto.randomUUID()}`;
  if (!(await acquireWorkerLock(engine, lockId, holder, LOCK_TTL_SEC))) {
    out.locked = true;
    return out;
  }
  const runStartedAt = now();
  // A failed read parks the page once, and after MAX_PAGE_ATTEMPTS failures at
  // the same body and model it is given up on until the page changes.
  const giveUpIfSpent = async (docId: string, page: FactsPageRow): Promise<void> => {
    const r = await engine.query<{ attempts: number | string }>(
      `SELECT attempts FROM synth_failures
        WHERE doc_id = $1 AND phase = $2 AND content_hash = $3 AND model = $4 AND kind <> 'skipped'`,
      [docId, CONNECTOR_FACTS_PHASE, page.content_hash, model],
    );
    if (Number(r.rows[0]?.attempts ?? 0) >= MAX_PAGE_ATTEMPTS) {
      await recordSynthSkip(engine, { docId, phase: CONNECTOR_FACTS_PHASE, contentHash: page.content_hash, model });
    }
  };
  const park = async (docId: string, page: FactsPageRow): Promise<void> => {
    await recordSynthFailure(engine, { docId, phase: CONNECTOR_FACTS_PHASE, contentHash: page.content_hash, model, kind: "llm_error" });
    await giveUpIfSpent(docId, page);
  };
  // The lock is refreshed while a page is being read too, so a slow page
  // cannot let it lapse; a refresh that finds it taken stops the run.
  let lockLost = false;
  const beat = setInterval(() => {
    heartbeatWorkerLock(engine, lockId, holder).then((held) => {
      if (!held) lockLost = true;
    }, () => {});
  }, (LOCK_TTL_SEC * 1000) / 3);
  beat.unref?.();
  try {
    const limit = opts.maxPagesPerAccount ?? CONNECTOR_FACTS_PAGE_LIMIT;
    const seen = new Set<string>();
    let paid = 0;
    let batch: FactsPageRow[] = [];
    let more = true;
    const nextPage = async (): Promise<FactsPageRow | undefined> => {
      if (paid >= limit || seen.size >= limit * FREE_PAGES_FACTOR) return undefined;
      if (batch.length === 0 && more) {
        const found = await eligibleConnectorPages(engine, account, model, limit);
        more = found.length === limit;
        batch = found.filter((p) => !seen.has(p.slug));
      }
      return batch.shift();
    };
    if (isFileSource(account.source_kind)) {
      // Without it a copy of a file read long ago is paid for: worth an error line, not the run.
      await recordEarlierTexts(engine, account.source_id).catch((e: unknown) =>
        errors.push({ slug: CONNECTOR_FACTS_PHASE, message: `texts read before could not be recorded: ${e instanceof Error ? e.message : String(e)}` }));
    }
    for (let page = await nextPage(); page !== undefined; page = await nextPage()) {
      seen.add(page.slug);
      await phaseFenceCheck();
      // Another run took the account over: stop before paying for another page.
      if (lockLost || !(await heartbeatWorkerLock(engine, lockId, holder))) {
        out.locked = true;
        break;
      }
      const allowed = await currentAllowance(engine, account, page);
      if (allowed === null) break;
      if (!allowed.inScope) continue;
      try {
        const free = await readWithoutCall(engine, account.id, page);
        if (free !== null) {
          await engine.query(
            `INSERT INTO facts_backfill_scans (source_id, slug, content_hash, extractor_version, outcome, facts_skipped, model_id)
             VALUES ($1, $2, $3, $4, 'zero_yield', 0, $5) ON CONFLICT DO NOTHING`,
            [page.source_id, page.slug, page.content_hash, free, model],
          );
          out.pagesConsidered += 1;
          out.pagesProcessed += 1;
          out.zeroYieldRecorded += 1;
          continue;
        }
      } catch (e) {
        // Nothing was paid, so nothing is parked: the next run asks again.
        out.pagesConsidered += 1;
        errors.push({ slug: page.slug, message: e instanceof Error ? e.message : String(e) });
        continue;
      }
      const capUsd = allowed.capUsd;
      const spent = await daySpendUsd(engine, client, now());
      if (spent >= capUsd) {
        out.capReached = true;
        break;
      }
      out.pagesConsidered += 1;
      paid += 1;
      const docId = pageSourcePath(page.slug, page.source_id);
      try {
        // Fails closed: facts drawn from outside text are written at the
        // external tier, never at one the gate trusts more (the owner's it
        // does not check at all).
        const tier = await connectorFactsTier(engine, page.source_id, page.slug);
        if (tier !== "external") {
          throw new RowGateError(`facts from ${page.slug} would be written at the ${tier ?? "unknown"} tier, not external`);
        }
        const r = await runWithSpendClient({ clientId: client, capUsd }, () =>
          runInWallet(paidPathWallet(CONNECTOR_FACTS_PHASE), () => extractAndRecordPage(storage, page, {
            phase: CONNECTOR_FACTS_PHASE,
            model,
            modelId: model,
            ...(opts.sonnetFn ? { sonnetFn: opts.sonnetFn } : {}),
            maxBudgetUsd: Math.max(capUsd - spent, 0.000001),
            writtenBy: connectorFactsWriter(account.id),
            gateOnError: "throw",
            notabilityFilter: "high-only",
            maxWindows: connectorFactsWindows(account.source_kind),
          })));
        out.factsWritten += r.result.factsWritten;
        if (!r.result.held) out.pagesProcessed += 1;
        if (r.recorded === "zero_yield") out.zeroYieldRecorded += 1;
        for (const message of r.errors) errors.push({ slug: page.slug, message });
        // The cap refused the call: the page waits for the next UTC day.
        if (r.result.absorbed === "budget_exhausted") {
          out.capReached = true;
          break;
        }
        // The phase runs every tick: a page left open by a failed call or a
        // failed write is parked, so it is not paid for again until the backoff
        // ends. One the routine parked already is not parked twice.
        const absorbed = r.result.absorbed;
        const failedCall = absorbed !== null && absorbed !== "parse_failure" && absorbed !== "output_truncated";
        if (failedCall) errors.push({ slug: page.slug, message: `extraction absorbed: ${absorbed}` });
        if (r.parked) await giveUpIfSpent(docId, page);
        else if (r.result.factsFailed > 0 || failedCall) await park(docId, page);
      } catch (e) {
        // A gate that cannot assess the batch stores none of it: the page is
        // parked and asked again after the backoff.
        await park(docId, page);
        errors.push({ slug: page.slug, message: e instanceof RowGateError ? `write gate: ${e.message}` : e instanceof Error ? e.message : String(e) });
      }
    }
  } finally {
    clearInterval(beat);
    await releaseWorkerLock(engine, lockId, holder);
  }
  // What the ledger booked to the account since the run started, a page whose
  // writes failed included (by time, not by UTC day, so midnight loses nothing).
  const booked = await engine.query<{ cents: string | number | null }>(
    `SELECT COALESCE(SUM(spend_cents - COALESCE(overrun_cents, 0)), 0) AS cents
       FROM mcp_spend_log WHERE client_id = $1 AND created_at >= $2::timestamptz`,
    [client, runStartedAt.toISOString()],
  );
  out.spentUsd = Number((Number(booked.rows[0]?.cents ?? 0) / 100).toFixed(6));
  return out;
}

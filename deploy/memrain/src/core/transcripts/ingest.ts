/**
 * Write transcript sessions into the brain as `conversation` pages.
 *
 * Per session: every message and the title are scanned for credentials
 * before anything is rendered, so under the `reject` disposition a session
 * is refused whole rather than landing with some parts written. Parts go
 * through `putPage`, whose content-hash no-op makes a re-run of an unchanged
 * export write nothing; only parts that changed are mirrored into search.
 * A turn a saved page has and the file lost stays (saved-turns.ts). Parts past the session's new end are
 * then soft-deleted and dropped from search, within the same source only; one
 * that somebody else also wrote is left as it is and counted. What a newer
 * reader makes of a file that says nothing new is not written over pages that
 * hold the earlier reading (`TranscriptSession.earlier`).
 *
 * Imports of one conversation have an order: the time a pushed log was accepted, or an import on this machine began. The
 * saved turns are read, and every part written or deleted, in one transaction under the lock of the first part, which carries
 * the place of the import saved last (core/capture-order.ts). An import that finds a later place there only adds the turns
 * that are missing. Search is brought up to date after the commit, also for a part an earlier run wrote and left out of it.
 *
 * A session whose parts cannot be written (a part slug owned by another
 * source, or merged away) is reported as failed and the run moves on: one
 * moved or merged session must not strand every session after it.
 */
import { storageWithin, type Storage } from "../storage.ts";
import type { Engine } from "../engine/interface.ts";
import type { EmbedFn } from "../indexer.ts";
import { importWithOwnText, ownTextOn, sameImport, splitOwnText } from "../own-text.ts";
import { deletePage, lockPageSlugs, PurgedContentError, putPage, type PutResult } from "../pages.ts";
import { purgedRootSql } from "../purged-root.ts";
import { mirrorPage, PAGE_MIRROR_PATH_SQL, removePageFromSearch } from "../page-index.ts";
import { logIngest } from "../ingest-log.ts";
import { OperationError } from "../operation-error.ts";
import { currentSpendContext } from "../budget.ts";
import { PAGE_MIRROR_JOB_KIND } from "../jobs/kinds.ts";
import { Queue } from "../jobs/queue.ts";
import { spendPayload } from "../jobs/types.ts";
import { deadlockSafeTransaction } from "../retry.ts";
import { capturePlace, laterTextOn, markCapture, type CapturePlace } from "../capture-order.ts";
import { assertPartsFree, PART_WRITERS, partPages, type PartOwner } from "../part-pages.ts";
import {
  auditRejection,
  auditSecrets,
  describeFindings,
  guardEchoes,
  guardSecrets,
  SecretRejectedError,
  type EchoDictionary,
  secretDisposition,
  type SecretFinding,
  fingerprintSecret,
  type SecretOriginal,
  trailingDanglingLabel,
  withSecretOriginals,
} from "../secret-scan.ts";
import { allowedSecretFingerprints } from "../secret-store.ts";
import { keyedFingerprint } from "../secret-marker-key.ts";
import { loadKek, seal, unseal, type Sealed } from "../connectors/vault.ts";
import { INNER_IDS_KEY, renderSession, sessionBaseSlug, sessionBlocks, type RenderedPart, type TurnBlock } from "./render.ts";
import { keepSavedTurns, readSavedTurns, type SavedPart, type SavedTurns, turnKey, withMissing } from "./saved-turns.ts";
import type { TranscriptSession } from "./types.ts";
import type { TrustTier } from "../trust-tier.ts";
import { SPEAKER_OWNER_KEY, transcriptImportOwner } from "../speaker-owner.ts";
import { ownerMemberId } from "../brain-owner.ts";
import { carryForwardFences, FenceCarryHeldError, OUTSIDE_NEUTRALIZED } from "../fence-carry.ts";
import { wellFormForJsonb } from "../well-form.ts";

export const TRANSCRIPT_PAGE_TYPE = "conversation";
const WRITTEN_BY = PART_WRITERS.conversation_id;
/** Slugs listed on the summary ingest_log row; the counts carry the rest. */
const LOG_SLUG_CAP = 500;

export interface PreparedSession {
  session: TranscriptSession;
  base: string;
  parts: RenderedPart[];
  /** As given in PrepareSessionOptions. */
  owner: { member: string | null } | null;
  findings: SecretFinding[];
  /** The values this preparation redacted, by fingerprint, for the part writes to seal. Memory only. */
  originals: Map<string, SecretOriginal>;
  /** The same for the session as an earlier release read it. */
  earlier?: PreparedSession;
}

export interface PrepareSessionOptions {
  /** Fingerprints the owner allowed in the session's source (restored false positives): left in place. */
  allow?: ReadonlySet<string>;
  /** Whose import this is (transcriptImportOwner); omitted, no part carries speaker_owner. */
  owner?: { member: string | null } | null;
}

/**
 * Redact (or, under `reject`, refuse) credentials across the whole session,
 * with the transcript lane's rules, then render it. Pure: throws
 * SecretRejectedError before any part exists.
 */
export function prepareSession(session: TranscriptSession, opts: PrepareSessionOptions = {}): PreparedSession {
  const base = sessionBaseSlug(session);
  const where = `transcript '${base}'`;
  const findings: SecretFinding[] = [];
  const originals = new Map<string, SecretOriginal>();
  // One dictionary for the whole session: a token claimed in message 9 is
  // also swept from the title and messages 1-8 that echoed it bare.
  const echo: EchoDictionary = new Map();
  const allow = opts.allow ?? new Set<string>();
  const owner = opts.owner ?? null;
  // What was taken back is found by its id; its text goes nowhere.
  const removed = session.removed?.flatMap((m) => m.id === "" ? [] : [{ ...m, text: "" }]);
  const earlier = session.earlier === undefined ? undefined : prepareSession({ ...session.earlier, format: session.format, id: session.id }, opts);
  return withSecretOriginals({ originals, allow }, () => {
    const guard = (text: string, leadingDangling: ReturnType<typeof trailingDanglingLabel> = null): string => {
      const r = guardSecrets(text, where, { echo, transcriptRules: true, leadingDangling });
      findings.push(...r.findings);
      return r.text;
    };
    const sweep = (text: string): string => guardEchoes(text, echo, findings);
    const title = session.title === null ? null : guard(session.title);
    // A label that ends one message (`here is my API key:`) reads the first line of the next.
    const texts = session.messages.map((m, i) => guard(m.text, i > 0 ? trailingDanglingLabel(session.messages[i - 1]!.text) : null));
    const clean: TranscriptSession = {
      ...session,
      title: title === null ? null : sweep(title),
      messages: session.messages.map((m, i) => ({ ...m, text: sweep(texts[i]!) })),
      ...(removed ? { removed } : {}),
      ...(earlier ? { earlier: earlier.session } : {}),
    };
    return { session: clean, base, parts: renderSession(clean, undefined, owner ?? undefined), owner, findings, originals, ...(earlier ? { earlier } : {}) };
  });
}

const sameTurns = (a: readonly TurnBlock[], b: readonly TurnBlock[]): boolean => a.length === b.length && a.every((t, i) => t.text === b[i]!.text);

/** Of `ids`, the messages that stood in the conversation at some time. */
async function everSaved(engine: Engine, base: string, sourceId: string, ids: readonly string[]): Promise<Set<string>> {
  const prefix = `${base}-p`;
  // scope: upstream ids the import itself names, asked of its own parts' versions
  const r = await engine.query<{ id: string }>(
    `SELECT DISTINCT t.id FROM page_versions v
      CROSS JOIN LATERAL jsonb_array_elements_text(jsonb_build_array(v.compiled_truth_snapshot->'first_message_id', v.compiled_truth_snapshot->'last_message_id')
        || COALESCE(v.compiled_truth_snapshot->'${INNER_IDS_KEY}', '[]'::jsonb)) AS t(id)
      WHERE v.slug >= $1 AND v.slug < $2 AND v.slug LIKE $3 AND v.source_id = $4 AND t.id = ANY($5::text[])`,
    [prefix, `${base}-q`, `${prefix}%`, sourceId, ids],
  );
  return new Set(r.rows.map((row) => row.id));
}

/**
 * The parts to write: the session's own, or, when saved pages hold turns the file lost, both together. `older`: a later
 * import is saved, so the pages stay and only turns that were never on them come in; null when there is none.
 */
async function partsToWrite(engine: Engine, prepared: PreparedSession, sourceId: string, saved: SavedTurns | null, older: boolean): Promise<RenderedPart[] | null> {
  if (saved === null) return prepared.parts;
  const parts = ({ session, parts: own }: PreparedSession, now: readonly TurnBlock[], blocks: readonly TurnBlock[]): RenderedPart[] => {
    if (blocks === now) return own;
    // A conversation that lost its beginning keeps the title and day that came from it.
    const head = older || blocks[0]!.index < 0;
    return renderSession({
      ...session,
      ...(head && saved.title !== "" ? { title: saved.title } : {}),
      ...(head && saved.date !== null ? { startedAt: Date.parse(`${saved.date}T00:00:00Z`) } : {}),
    }, undefined, prepared.owner ?? undefined, blocks);
  };
  const { session, earlier } = prepared;
  const now = sessionBlocks(session.messages);
  const gone = older ? await everSaved(engine, prepared.base, sourceId, session.messages.map((m) => m.id).filter((id) => id !== "")) : new Set<string>();
  const onPage = new Set(saved.blocks.map(turnKey));
  const merged = (file: readonly TurnBlock[], removed: ReadonlySet<string>) =>
    older ? withMissing(saved.blocks, file.filter((b) => !gone.has(b.messageId) || onPage.has(turnKey(b)))) : keepSavedTurns(saved.blocks, file, removed);
  const removed = new Set(sessionBlocks(session.removed ?? []).map(turnKey));
  const blocks = merged(now, removed);
  if (older && blocks === saved.blocks) return null;
  if (earlier !== undefined && !sameTurns(blocks, saved.blocks)) {
    const was = sessionBlocks(earlier.session.messages);
    const read = new Set(was.map((b) => b.text));
    // An earlier release stored the copies and summaries that only stand in for turns; they are in no newer reading.
    const nowNamed = new Set(now.map(turnKey));
    const standIns = new Set(was.map(turnKey).filter((key) => !nowNamed.has(key)));
    const before = merged(was, new Set([...removed].filter((key) => !standIns.has(key))));
    const saidSince = now.some((b) => !read.has(b.text) && (session.messages[b.index]!.ts ?? 0) > saved.at);
    if (!saidSince && sameTurns(before, saved.blocks)) return older ? null : parts(earlier, was, before);
  }
  return parts(prepared, now, blocks);
}

/** A push's originals ride the queue sealed, never in clear; past this many the rest are not kept. */
const MAX_QUEUED_ORIGINALS = 4096;

function queuedOriginalsAad(sourceId: string, clientId: string): string {
  return `memrain:transcript-originals:v1|${sourceId}|${clientId}`;
}

/**
 * The originals a push's preparation redacted, sealed under the connector key
 * for the queued job, so the worker that writes the pages can keep them. Null
 * when there are none or no key is configured (nothing is kept, as on any write).
 */
export function sealQueuedOriginals(prepared: readonly PreparedSession[], sourceId: string, clientId: string): Sealed | null {
  const all = new Map<string, SecretOriginal>();
  let dropped = 0;
  for (const p of prepared) {
    for (const [fp, o] of p.originals) {
      if (all.has(fp)) continue;
      if (all.size < MAX_QUEUED_ORIGINALS) all.set(fp, o);
      else dropped++;
    }
  }
  if (dropped > 0) console.warn(`[transcripts_ingest] ${dropped} redacted original(s) past ${MAX_QUEUED_ORIGINALS} in one push are not kept`);
  if (all.size === 0) return null;
  const kek = loadKek().kek;
  if (kek === null) return null;
  return seal(kek, JSON.stringify([...all.values()]), queuedOriginalsAad(sourceId, clientId));
}

/** The worker's half of sealQueuedOriginals. A payload it cannot open keeps nothing; the pages are written regardless. */
export function openQueuedOriginals(raw: unknown, sourceId: string, clientId: string): Map<string, SecretOriginal> {
  const out = new Map<string, SecretOriginal>();
  if (raw === undefined || raw === null) return out;
  const kek = loadKek().kek;
  try {
    if (kek === null) throw new Error("no connector key");
    const list = JSON.parse(unseal(kek, raw as Sealed, queuedOriginalsAad(sourceId, clientId))) as unknown;
    if (!Array.isArray(list)) throw new Error("not a list");
    for (const o of list.slice(0, MAX_QUEUED_ORIGINALS) as SecretOriginal[]) {
      // An entry must be the value its fingerprint names; nothing else is kept. One queued before markers were keyed names it plainly.
      if (typeof o?.kind !== "string" || typeof o.value !== "string") continue;
      const fingerprint = fingerprintSecret(o.value);
      if (keyedFingerprint(o.fingerprint) === fingerprint) out.set(fingerprint, { ...o, fingerprint });
    }
  } catch {
    console.warn("[transcripts_ingest] the queued redacted originals could not be opened; they are not kept");
  }
  return out;
}

export interface IngestTranscriptsOptions {
  /** Owning source for every part. Defaults to `default`. */
  sourceId?: string;
  /** Where the sessions came from, for the summary ingest_log row. */
  ref?: string;
  /** Test seam: deterministic embedder for the search mirror. */
  embedFn?: EmbedFn;
  /**
   * Write the parts but leave them out of search for now. The cycle's
   * mirror-pages phase indexes and embeds them later, a bounded batch per run,
   * so a bulk backfill does not pay for every embedding up front.
   */
  deferMirror?: boolean;
  /** Mirror as a remote write (a pushed transcript), not an operator one. */
  remote?: boolean;
  /** Ceiling on the parts' trust tier; unset, they are written as before. */
  trustTier?: TrustTier;
  /** Called for every part written or rewritten (not unchanged, not deleted). */
  onPartWritten?: (part: { slug: string; body: string; sourceId: string }) => void;
  /**
   * Checked before each session, part write and search update: once aborted (a job that
   * lost its lease or timed out), the run throws the signal's reason instead of
   * writing on alongside the attempt that took over.
   */
  signal?: AbortSignal;
  /** Originals redacted before the sessions got here (a push), for the part writes to seal. */
  secretOriginals?: ReadonlyMap<string, SecretOriginal>;
  /**
   * Set for a pushed log: the member the pushing credential is bound to, if
   * any. A pushed log is the pusher's word, so its parts carry speaker_owner
   * only when the pusher is the person the source belongs to. Omitted (a local
   * import) the source alone decides.
   */
  pushedBy?: { memberId?: string };
  /** When this import was accepted; now, unless a queued job names its own. */
  place?: CapturePlace;
  /** Runs in the transaction that writes a session, as its last step; throwing leaves every page of it as it was. */
  beforeWrite?: (tx: Engine) => Promise<void>;
}

export interface IngestTranscriptsResult {
  sessions: number;
  sessions_rejected: number;
  parts_written: number;
  parts_unchanged: number;
  parts_deleted: number;
  /** Parts past the end of a session that shrank, left because somebody else wrote on them too. */
  parts_left: number;
  /** Credentials found (redacted, or left in place under `flag`). */
  redactions: number;
  /** Parts whose search mirror failed; each also has a page-mirror-failed row. */
  mirror_failures: number;
  /** Parts written with the search mirror left to the cycle (`deferMirror`). */
  mirror_deferred: number;
  rejected: Array<{ id: string; reason: string }>;
  /** Sessions that could not be written. */
  sessions_failed: number;
  failed: Array<{ id: string; code: string; reason: string }>;
}

/** Part slugs this session would write that another source already owns, and whether a person purged the conversation or a part of it. */
async function foreignParts(storage: Storage, prepared: PreparedSession, sourceId: string): Promise<{ foreign: string[]; purged: boolean }> {
  const r = await storage.engine().query<{ foreign_slugs: string[]; purged: boolean }>(
    `SELECT ARRAY(SELECT slug FROM pages WHERE slug = ANY($1::text[]) AND source_id <> $2) AS foreign_slugs,
            ${purgedRootSql("ARRAY[$3::text]", "$2")} IS NOT NULL AS purged`,
    [prepared.parts.map((p) => p.slug), sourceId, prepared.base],
  );
  return { foreign: r.rows[0]!.foreign_slugs.sort(), purged: r.rows[0]!.purged };
}

/**
 * Audit a refusal once per identical finding set. A re-run of the same export
 * refuses the same session again, and a row per run would bury the first one.
 */
async function auditRejectionOnce(
  storage: Storage,
  e: SecretRejectedError,
  ref: string,
  sourceId: string,
): Promise<void> {
  const seen = await storage.engine().query(
    `SELECT 1 FROM ingest_log
      WHERE source_type = 'secret-rejected' AND source_ref = $1 AND source_id = $2 AND summary = $3
      LIMIT 1`,
    [ref, sourceId, describeFindings(e.findings)],
  );
  if (seen.rows.length === 0) await auditRejection(storage.engine(), e, ref, sourceId);
}

/** The addresses of the conversation's parts, in order. */
async function partAddresses(engine: Engine, base: string, sourceId: string): Promise<string[]> {
  const prefix = `${base}-p`;
  // A parameterized LIKE cannot use the slug index under a non-C collation;
  // the range bounds the index scan (a slug-safe prefix ends in `-p`, so `-q`
  // is its successor) and the LIKE keeps the match exact.
  const r = await engine.query<{ slug: string }>(
    `SELECT slug FROM pages
      WHERE slug >= $1 AND slug < $2 AND slug LIKE $3 AND source_id = $4 AND deleted_at IS NULL`,
    [prefix, `${base}-q`, `${prefix}%`, sourceId],
  );
  return r.rows.map((row) => row.slug).filter((slug) => /^\d{1,6}$/.test(slug.slice(prefix.length))).sort();
}

/** transcriptImportOwner, held to the pusher for a pushed log (IngestTranscriptsOptions.pushedBy). */
async function importOwner(engine: ReturnType<Storage["engine"]>, sourceId: string, pushedBy: IngestTranscriptsOptions["pushedBy"]): Promise<{ member: string | null } | null> {
  const owner = await transcriptImportOwner(engine, sourceId);
  if (owner === null || pushedBy === undefined) return owner;
  const pusher = pushedBy.memberId ?? null;
  if (owner.member !== null) return pusher === owner.member ? owner : null;
  // The default source: an operator credential (no member) or the owner member's own.
  return pusher === null || pusher === await ownerMemberId(engine) ? owner : null;
}

/** Sorted-key JSON, so two truths compare by content. */
function truthKey(truth: unknown): string {
  return JSON.stringify(truth, (_k, v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : v);
}

/** What a part stored by an earlier release lacks. It comes with a write the part needs anyway: added alone, it would rewrite every part of a session imported again. */
const LATER_KEYS = [SPEAKER_OWNER_KEY, INNER_IDS_KEY];

/** Whether the saved page holds all of `part`: its text, as putPage would store it, and its title and truth. */
function holds(page: SavedPart, part: RenderedPart): boolean {
  // A page somebody wrote on lost the mark that its outside text was made safe.
  const may = page.imported === null ? LATER_KEYS : [...LATER_KEYS, OUTSIDE_NEUTRALIZED];
  const truth = Object.fromEntries(Object.entries(part.truth).filter(([key]) => !may.includes(key) || (page.truth !== null && key in page.truth)));
  if (page.title !== part.title || page.type !== TRANSCRIPT_PAGE_TYPE || truthKey(page.truth) !== truthKey(truth)) return false;
  if (page.imported !== null) return sameImport(page.imported, part.body);
  // Managed fences and somebody's notes on the stored page are carried into the new text.
  try {
    return page.body === importWithOwnText(page.body, carryForwardFences({ slug: part.slug, markdown_body: splitOwnText(page.body).rest, compiled_truth: page.truth ?? {} }, part.body),
      ownTextOn(page.body, null, part.body));
  } catch (e) {
    if (e instanceof FenceCarryHeldError) return false;
    throw e;
  }
}

/** Of the live pages `slugs`, those search does not have as they are. What only an older chunker cut is the cycle's to renew. */
async function notInSearch(engine: Engine, sourceId: string, slugs: readonly string[]): Promise<Array<{ slug: string; title: string | null; markdown_body: string; content_hash: string }>> {
  // scope: upstream the pages this import just compared or wrote, for their own search documents
  const r = await engine.query<{ slug: string; title: string | null; markdown_body: string; content_hash: string }>(
    `SELECT p.slug, p.title, p.markdown_body, p.content_hash
       FROM pages p LEFT JOIN documents d ON d.source_path = ${PAGE_MIRROR_PATH_SQL}
      WHERE p.slug = ANY($1::text[]) AND p.source_id = $2 AND p.deleted_at IS NULL
        AND (d.id IS NULL OR (d.source_id = p.source_id AND (d.frontmatter->>'page_content_hash' IS DISTINCT FROM p.content_hash
             OR COALESCE(d.frontmatter->>'page_title', '') <> COALESCE(p.title, ''))))
      ORDER BY length(p.slug), p.slug`,
    [slugs, sourceId],
  );
  return r.rows;
}

async function writeSession(
  storage: Storage,
  prepared: PreparedSession,
  sourceId: string,
  place: CapturePlace,
  opts: IngestTranscriptsOptions,
  result: IngestTranscriptsResult,
  touched: string[],
): Promise<void> {
  const owner: PartOwner = { key: "conversation_id", value: wellFormForJsonb(prepared.session.id) };
  const first = `${prepared.base}-p1`;
  const { kept, written, deleted, left } = await deadlockSafeTransaction(storage.engine(), async (tx) => {
    await lockPageSlugs(tx, first);
    const there = await partAddresses(tx, prepared.base, sourceId);
    await lockPageSlugs(tx, ...there);
    const saved = await readSavedTurns(tx, sourceId, owner, prepared.base);
    const older = saved !== null && await laterTextOn(tx, first, place);
    const parts = await partsToWrite(tx, prepared, sourceId, saved, older);
    if (parts === null) return { kept: [...saved!.parts.keys()], written: [], deleted: [], left: 0 };
    const addresses = new Set(parts.map((p) => p.slug));
    const stale = there.filter((slug) => !addresses.has(slug));
    // Whose page each one is, its writing or deletion and its place in search go together under its lock: a page saved here
    // meanwhile is either seen as another one or comes after.
    await assertPartsFree(tx, sourceId, owner, [...addresses]);
    const within = storageWithin(tx);
    const kept: string[] = [];
    const written: Array<{ part: RenderedPart; put: PutResult }> = [];
    for (const part of parts) {
      opts.signal?.throwIfAborted();
      const page = saved?.parts.get(part.slug);
      const same = page !== undefined && holds(page, part);
      const marks = !older && part.slug === first;
      if (same && !marks) {
        kept.push(part.slug);
        continue;
      }
      const put = await putPage(within, {
        slug: part.slug,
        type: TRANSCRIPT_PAGE_TYPE,
        allowAdHocType: true,
        title: part.title,
        markdown_body: part.body,
        compiled_truth: same ? page.truth! : part.truth,
        written_by: WRITTEN_BY,
        source_id: sourceId,
        outsideText: true,
        keepOwnText: true,
        secretOriginals: prepared.originals,
        ...(opts.trustTier ? { trust_tier: opts.trustTier } : {}),
        ...(marks ? { withinWrite: (t, w) => markCapture(t, place, w) } : {}),
      });
      if (put.held) throw new OperationError("conflict", `Import held: ${put.held}`);
      if (put.changed || put.created) written.push({ part, put });
      else kept.push(part.slug);
    }
    const deleted: string[] = [];
    let left = 0;
    for (const page of await partPages(tx, sourceId, owner, stale)) {
      opts.signal?.throwIfAborted();
      if (!page.untouched) {
        if (page.part) left++;
        continue;
      }
      if ((await deletePage(within, page.slug, WRITTEN_BY, sourceId)).already_deleted) continue;
      await removePageFromSearch(within, page.slug, sourceId);
      deleted.push(page.slug);
    }
    await opts.beforeWrite?.(tx);
    return { kept, written, deleted, left };
  });
  result.parts_unchanged += kept.length;
  result.parts_written += written.length;
  result.parts_deleted += deleted.length;
  result.parts_left += left;
  touched.push(...written.map(({ part }) => part.slug), ...deleted);
  // Audited only when the session was written, so an unchanged re-run leaves no new rows. Under `flag` the credential is
  // still in each part's text and putPage audits every part it writes; a session row would repeat that.
  if (written.length + deleted.length > 0 && secretDisposition() !== "flag") {
    await auditSecrets(storage.engine(), prepared.findings, prepared.base, sourceId);
  }
  for (const { part, put } of written) opts.onPartWritten?.({ slug: part.slug, body: put.outside_body!, sourceId });
  if (opts.deferMirror) {
    result.mirror_deferred += written.length;
    return;
  }
  for (const page of await notInSearch(storage.engine(), sourceId, [...kept, ...written.map(({ part }) => part.slug)])) {
    opts.signal?.throwIfAborted();
    const ok = await mirrorPage(storage, { ...page, source_id: sourceId },
      { remote: opts.remote === true, timingLabel: "transcripts_ingest", ...(opts.embedFn ? { embedFn: opts.embedFn } : {}) });
    if (ok) continue;
    result.mirror_failures++;
    // Nobody waits for a pushed log: the job queue tries again, also where no cycle runs.
    if (opts.remote) {
      await new Queue(storage.engine()).enqueueOrRevive({
        kind: PAGE_MIRROR_JOB_KIND, id: `page_mirror:${sourceId}:${page.slug}:${page.content_hash}`, timeoutMs: 300_000,
        payload: { slug: page.slug, remote: true, op: "transcripts_ingest", contentHash: page.content_hash, ...spendPayload(currentSpendContext()) },
      }, { succeeded: true });
    }
  }
}

export async function ingestSessions(
  storage: Storage,
  sessions: readonly TranscriptSession[],
  opts: IngestTranscriptsOptions = {},
): Promise<IngestTranscriptsResult> {
  const sourceId = opts.sourceId ?? "default";
  const engine = storage.engine();
  // Checked up front: otherwise an unregistered source fails on the first
  // page insert, after the whole export was parsed and scanned.
  const known = await engine.query(`SELECT 1 FROM sources WHERE id = $1`, [sourceId]);
  if (known.rows.length === 0) {
    throw new OperationError(
      "invalid_params",
      `unknown source '${sourceId}'`,
      "Register it with `memrain sources register`, or omit --source.",
    );
  }
  const result: IngestTranscriptsResult = {
    sessions: sessions.length,
    sessions_rejected: 0,
    parts_written: 0,
    parts_unchanged: 0,
    parts_deleted: 0,
    parts_left: 0,
    redactions: 0,
    mirror_failures: 0,
    mirror_deferred: 0,
    rejected: [],
    sessions_failed: 0,
    failed: [],
  };
  const touched: string[] = [];
  const allow = await allowedSecretFingerprints(engine, sourceId);
  const owner = await importOwner(engine, sourceId, opts.pushedBy);
  const place = opts.place ?? await capturePlace(engine, "");

  for (const session of sessions) {
    opts.signal?.throwIfAborted();
    let prepared: PreparedSession;
    try {
      prepared = prepareSession(session, { allow, owner });
      for (const [fingerprint, original] of opts.secretOriginals ?? []) {
        if (!prepared.originals.has(fingerprint)) prepared.originals.set(fingerprint, original);
      }
    } catch (e) {
      if (!(e instanceof SecretRejectedError)) throw e;
      await auditRejectionOnce(storage, e, sessionBaseSlug(session), sourceId);
      result.sessions_rejected++;
      result.rejected.push({ id: session.id, reason: e.message });
      continue;
    }
    result.redactions += prepared.findings.length;

    const { foreign, purged } = await foreignParts(storage, prepared, sourceId);
    if (foreign.length > 0) {
      result.sessions_failed++;
      result.failed.push({
        id: session.id,
        code: "permission_denied",
        // The slugs are another tenant's; a count is all this caller may learn.
        reason: `${foreign.length} part(s) owned by another source; re-run with that --source`,
      });
      continue;
    }
    try {
      if (purged) throw new PurgedContentError(prepared.base);
      await writeSession(storage, prepared, sourceId, place, opts, result, touched);
    } catch (e) {
      if (!(e instanceof OperationError)) throw e;
      result.sessions_failed++;
      result.failed.push({ id: session.id, code: e.code, reason: e.message });
    }
  }

  if (touched.length > 0) {
    await logIngest(engine, {
      source_type: "transcripts",
      source_ref: opts.ref ?? null,
      pages_updated: touched.slice(0, LOG_SLUG_CAP),
      summary:
        `sessions ${result.sessions}, parts written ${result.parts_written}, ` +
        `unchanged ${result.parts_unchanged}, deleted ${result.parts_deleted}, left ${result.parts_left}, ` +
        `rejected ${result.sessions_rejected}, failed ${result.sessions_failed}, ` +
        `redactions ${result.redactions}`,
      source_id: sourceId,
    });
  }
  return result;
}

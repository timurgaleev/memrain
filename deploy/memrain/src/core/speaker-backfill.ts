/**
 * `memrain speaker backfill`: stamp speaker_owner on pages stored before the
 * importers stamped it (core/speaker-owner.ts), from what the stored page
 * itself proves. Operator-only, database-only, no model call.
 *
 * Preview reads every live mail thread and transcript page without a marker
 * and proves each one or names why it cannot:
 *   - a Gmail thread: the page's own connector account (connector_items) in
 *     its source, `labels` holding `sent`, every `## Message n` heading in
 *     order with its `From:` line, as many as `messages` says, and exactly one
 *     message from one of the account's own addresses. The sent label is
 *     thread-level, so only one own-address message proves which one the
 *     owner sent; two could hide a forged sender. Gmail only sends from the
 *     address or a registered send-as alias, which the account keeps in its
 *     config (ownAddresses), so the one sent message is one of these; an alias
 *     removed since the thread is the case it cannot see. Outlook threads store no
 *     sent evidence and are skipped. The marker names the account's member.
 *   - a ChatGPT or Claude.ai export part: every turn header parses, the user
 *     turns are labelled `User`, the source is someone's own
 *     (transcriptImportOwner). Claude Code and Codex parts are skipped: whether
 *     a person typed the session is not in the stored page.
 * Either way the page's latest version must come from the trusted importer
 * with no credential, and the marker must be one readSpeakerOwner honors, so a
 * backfilled page reads exactly as a freshly imported one.
 *
 * The preview hash covers the eligible pages (slug, version, body hash, truth
 * digest, writer, marker). `--apply --expect <hash>` builds the preview again
 * and refuses unless the hash matches, then writes in batches: under each
 * page's write lock the row must still be as previewed, the marker is merged
 * into compiled_truth and one page version records it under the same writer.
 * The body, content_hash and updated_at stay as they are, so no extraction
 * watermark (facts_backfill_scans, synth_failures, the backfill's
 * written_at >= updated_at check) moves and no fact is extracted again. The
 * compiled-truth search mirror is refreshed by the next reconcile like any
 * truth edit.
 */
import { withoutOwnText } from "./own-text.ts";
import { createHash } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import { lockPageSlugs } from "./pages.ts";
import { bumpPageGeneration } from "./generation.ts";
import { previewHash } from "./preview-hash.ts";
import { accountRef, ownAddresses, refScope } from "./connectors/model.ts";
import { CONNECTOR_PAGE_TYPES } from "./connectors/render.ts";
import {
  SPEAKER_OWNER_KEY, sourceHolder, speakerOwnerFromTurns, speakerOwnerMemberHonored, speakerOwnerWriterTrusted,
  transcriptImportOwner, type SpeakerOwnerMarker,
} from "./speaker-owner.ts";

const PAGE_BATCH = 500;
const APPLY_BATCH = 100;
const CHANGE_REASON = "speaker_owner backfill";

export type BackfillKind = "mail" | "transcript";

export interface BackfillItem {
  slug: string;
  source_id: string;
  kind: BackfillKind;
  version_n: number;
  content_hash: string;
  truth_digest: string;
  written_by: string;
  marker: SpeakerOwnerMarker;
}

export interface BackfillGroup { source_id: string; kind: BackfillKind; eligible: number; skipped: Record<string, number> }

export interface BackfillPreview {
  plan_hash: string;
  eligible: number;
  skipped: number;
  groups: BackfillGroup[];
  sample: string[];
  items: BackfillItem[];
}

export class SpeakerBackfillError extends Error {
  constructor(readonly code: "expect_required" | "preview_changed", message: string) {
    super(message);
  }
}

interface StoredPage {
  slug: string;
  source_id: string;
  type: string;
  markdown_body: string;
  compiled_truth: Record<string, unknown> | null;
  content_hash: string;
  version_n: number | string | null;
  written_by: string | null;
  principal: string | null;
}

/** JSON with every object's keys sorted, so a truth digest does not depend on jsonb key order. */
function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : v);
}

function truthDigest(truth: unknown): string {
  return createHash("sha256").update(sortedJson(truth ?? {}), "utf8").digest("hex");
}

const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

/** The address a rendered `From:` value carries (`Name <a@b>` or a bare address), lowercased; "" when none. */
function fromAddress(raw: string): string {
  const v = raw.trim();
  return (/^[^<>]*<([^<>\s@]+@[^<>\s@]+)>$/.exec(v)?.[1] ?? (/^[^<>\s@]+@[^<>\s@]+$/.test(v) ? v : "")).toLowerCase();
}

/**
 * The turns of a rendered mail thread, one per `## Message n` heading in
 * order, each with its `From:` value; null when the headings are not exactly
 * 1..n or a heading has no `From:` line right after it.
 */
export function mailTurns(body: string): string[] | null {
  const lines = body.split(/\r?\n/);
  const senders: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const heading = /^## Message (\d+)$/.exec(lines[i]!);
    if (!heading) continue;
    if (Number(heading[1]) !== senders.length + 1) return null;
    let j = i + 1;
    while (j < lines.length && lines[j]!.trim() === "") j++;
    const from = /^From: (.+)$/.exec(lines[j] ?? "");
    if (!from) return null;
    senders.push(from[1]!);
  }
  return senders;
}

const TRANSCRIPT_ASSISTANT: Readonly<Record<string, string>> = { "chatgpt": "ChatGPT", "claude-ai": "Claude" };
const OWNER_LABEL = "User";

/**
 * The speaker of every turn of a rendered export part (`[HH:MM] Speaker: text`
 * or `Speaker: text`; further lines of a turn are indented). Null when a line
 * that is not indented is not a turn of `User` or the format's assistant.
 */
export function transcriptTurns(body: string, format: string): string[] | null {
  const assistant = TRANSCRIPT_ASSISTANT[format];
  if (assistant === undefined) return null;
  const speakers: string[] = [];
  for (const line of body.split("\n")) {
    if (line === "" || line.startsWith("  ")) continue;
    const m = /^(?:\[\d{2}:\d{2}\] )?([^:]+):(?: |$)/.exec(line);
    if (!m || (m[1] !== OWNER_LABEL && m[1] !== assistant)) return null;
    speakers.push(m[1]!);
  }
  return speakers;
}

type Proof = { kind: BackfillKind; marker: SpeakerOwnerMarker } | { kind: BackfillKind; reason: string };

interface MailAccount { account_label: string; provider: string; services: string[]; config: Record<string, unknown>; member_id: string | null }

async function proveMail(engine: Engine, page: StoredPage, truth: Record<string, unknown>): Promise<Proof> {
  const kind = "mail" as const;
  if (truth["connector"] !== "gmail") return { kind, reason: truth["connector"] === "outlook_mail" ? "outlook_no_sent_evidence" : "unsupported_connector" };
  const accounts = await engine.query<MailAccount>(
    // scope: operator-only the backfill reads the page's own connector account in the page's source
    `SELECT DISTINCT a.account_label, a.provider, a.services, a.config, a.member_id
       FROM connector_items ci JOIN connector_accounts a ON a.id = ci.account_id
      WHERE ci.page_slug = $1 AND a.source_id = $2`,
    [page.slug, page.source_id],
  );
  if (accounts.rows.length !== 1) return { kind, reason: accounts.rows.length === 0 ? "no_account" : "several_accounts" };
  const account = accounts.rows[0]!;
  if (account.provider !== "google" || accountRef(account.account_label, "google", refScope(account.config)) !== truth["account"]) {
    return { kind, reason: "account_mismatch" };
  }
  const labels = truth["labels"];
  if (!Array.isArray(labels) || !labels.includes("sent")) return { kind, reason: "no_sent_label" };
  const senders = mailTurns(withoutOwnText(page.markdown_body));
  if (senders === null || !positive(truth["messages"]) || senders.length !== truth["messages"]) return { kind, reason: "heading_count_mismatch" };
  const own = new Set(ownAddresses(account.account_label, account.config));
  const turns = senders.map((label) => ({ label, owner: own.has(fromAddress(label)) }));
  const owned = turns.filter((t) => t.owner).length;
  if (owned === 0) return { kind, reason: "no_owner_turns" };
  // The sent label is the thread's: with one own-address message it is that one; with two, one could be forged.
  if (owned !== 1) return { kind, reason: "sent_unproven" };
  const marker = speakerOwnerFromTurns(turns, "gmail_sent", account.member_id);
  if (!marker) return { kind, reason: "label_collision" };
  if (!await speakerOwnerMemberHonored(engine, await sourceHolder(engine, page.source_id), marker.member ?? null)) {
    return { kind, reason: "member_mismatch" };
  }
  return { kind, marker };
}

async function proveTranscript(engine: Engine, page: StoredPage, truth: Record<string, unknown>): Promise<Proof> {
  const kind = "transcript" as const;
  const format = typeof truth["format"] === "string" ? truth["format"] : "";
  if (format === "claude-code" || format === "codex" || format === "gemini-cli") return { kind, reason: "session_unproven" };
  if (TRANSCRIPT_ASSISTANT[format] === undefined || !page.slug.startsWith(`transcripts/${format}/`)) return { kind, reason: "unsupported_page" };
  if (truth["transcript_origin"] === "agent") return { kind, reason: "agent_session" };
  const owner = await transcriptImportOwner(engine, page.source_id);
  if (owner === null) return { kind, reason: "shared_source_unowned" };
  const speakers = transcriptTurns(withoutOwnText(page.markdown_body), format);
  if (speakers === null) return { kind, reason: "turns_unparsed" };
  if (!speakers.includes(OWNER_LABEL)) return { kind, reason: "no_owner_turns" };
  const marker = speakerOwnerFromTurns(speakers.map((label) => ({ label, owner: label === OWNER_LABEL })), "export_user", owner.member);
  return marker ? { kind, marker } : { kind, reason: "label_collision" };
}

async function prove(engine: Engine, page: StoredPage): Promise<Proof> {
  const kind: BackfillKind = page.type === CONNECTOR_PAGE_TYPES.mail ? "mail" : "transcript";
  const truth = page.compiled_truth;
  if (truth === null || typeof truth !== "object" || Array.isArray(truth)) return { kind, reason: "no_truth" };
  if (!speakerOwnerWriterTrusted(page.written_by, page.principal)) return { kind, reason: "untrusted_writer" };
  return kind === "mail" ? proveMail(engine, page, truth) : proveTranscript(engine, page, truth);
}

// scope: operator-only the backfill's page read; each use adds its own filter (every source, or one page in its source)
const STORED_PAGES = `
  SELECT p.slug, p.source_id, p.type, p.markdown_body, p.compiled_truth, p.content_hash,
         v.version_n, v.written_by, v.written_by_principal AS principal
    FROM pages p
    LEFT JOIN LATERAL (SELECT pv.version_n, pv.written_by, pv.written_by_principal FROM page_versions pv
                        WHERE pv.slug = p.slug ORDER BY pv.version_n DESC LIMIT 1) v ON true`;

/** What the backfill would stamp; changes nothing. */
export async function previewSpeakerBackfill(engine: Engine): Promise<BackfillPreview> {
  const items: BackfillItem[] = [];
  const groups = new Map<string, BackfillGroup>();
  const group = (source_id: string, kind: BackfillKind): BackfillGroup => {
    const key = `${source_id}\u0000${kind}`;
    let g = groups.get(key);
    if (!g) groups.set(key, g = { source_id, kind, eligible: 0, skipped: {} });
    return g;
  };
  let cursor = "";
  for (;;) {
    const r = await engine.query<StoredPage>(
      // scope: operator-only the backfill sweeps every source's stored mail and transcript pages
      `${STORED_PAGES}
        WHERE p.deleted_at IS NULL AND NOT (p.compiled_truth ? '${SPEAKER_OWNER_KEY}')
          AND (p.type = $1 OR p.slug LIKE 'transcripts/%') AND p.slug COLLATE "C" > $2
        ORDER BY p.slug COLLATE "C" LIMIT $3`,
      [CONNECTOR_PAGE_TYPES.mail, cursor, PAGE_BATCH],
    );
    for (const page of r.rows) {
      cursor = page.slug;
      const proof = await prove(engine, page);
      const g = group(page.source_id, proof.kind);
      if ("reason" in proof) {
        g.skipped[proof.reason] = (g.skipped[proof.reason] ?? 0) + 1;
        continue;
      }
      g.eligible++;
      items.push({
        slug: page.slug, source_id: page.source_id, kind: proof.kind, version_n: Number(page.version_n),
        content_hash: page.content_hash, truth_digest: truthDigest(page.compiled_truth), written_by: page.written_by!, marker: proof.marker,
      });
    }
    if (r.rows.length < PAGE_BATCH) break;
  }
  const sortedGroups = [...groups.values()].sort((a, b) => a.source_id.localeCompare(b.source_id) || a.kind.localeCompare(b.kind));
  return {
    plan_hash: previewHash({ v: "speaker-backfill-v1", items }),
    eligible: items.length,
    skipped: sortedGroups.reduce((n, g) => n + Object.values(g.skipped).reduce((a, b) => a + b, 0), 0),
    groups: sortedGroups,
    sample: items.slice(0, 10).map((i) => i.slug),
    items,
  };
}

/**
 * Stamp the pages the preview `expect` named. Refused, with nothing written,
 * unless a fresh preview hashes the same; a page that changes while the
 * batches run stops the run at that batch (the batches before it stay
 * applied, and a new preview no longer lists them).
 */
export async function applySpeakerBackfill(engine: Engine, expect: string): Promise<BackfillPreview & { applied: number }> {
  if (!/^[0-9a-f]{64}$/.test(expect)) throw new SpeakerBackfillError("expect_required", "give the plan_hash the preview printed (--expect <hash>)");
  const plan = await previewSpeakerBackfill(engine);
  if (plan.plan_hash !== expect) throw new SpeakerBackfillError("preview_changed", "the stored pages changed since the preview; preview again");
  let applied = 0;
  for (let i = 0; i < plan.items.length; i += APPLY_BATCH) {
    const batch = plan.items.slice(i, i + APPLY_BATCH);
    try {
      await engine.transaction(async (tx) => {
        await lockPageSlugs(tx, ...batch.map((b) => b.slug));
        for (const item of batch) await stampOne(tx, item);
      });
    } catch (e) {
      if (applied === 0 || !(e instanceof Error)) throw e;
      const note = ` (${applied} page(s) were stamped before it; they stay stamped)`;
      if (e instanceof SpeakerBackfillError) throw new SpeakerBackfillError(e.code, e.message + note);
      e.message += note;
      throw e;
    }
    applied += batch.length;
  }
  return { ...plan, applied };
}

async function stampOne(tx: Engine, item: BackfillItem): Promise<void> {
  const r = await tx.query<StoredPage>(
    // scope: upstream the page the approved preview named, in its own source
    `${STORED_PAGES} WHERE p.slug = $1 AND p.source_id = $2 AND p.deleted_at IS NULL FOR UPDATE OF p`,
    [item.slug, item.source_id],
  );
  const page = r.rows[0];
  if (!page || page.content_hash !== item.content_hash || Number(page.version_n) !== item.version_n || page.written_by !== item.written_by
      || page.principal !== null || truthDigest(page.compiled_truth) !== item.truth_digest
      || (page.compiled_truth !== null && SPEAKER_OWNER_KEY in page.compiled_truth)) {
    throw new SpeakerBackfillError("preview_changed", `page ${item.slug} changed since the preview; preview again`);
  }
  // The proof again, under the lock: the account, its member and the source's holder must still give this marker.
  const proof = await prove(tx, page);
  if (!("marker" in proof) || sortedJson(proof.marker) !== sortedJson(item.marker)) {
    throw new SpeakerBackfillError("preview_changed", `page ${item.slug} no longer proves the previewed marker; preview again`);
  }
  const truth = { ...(page.compiled_truth ?? {}), [SPEAKER_OWNER_KEY]: item.marker };
  const truthJson = JSON.stringify(truth);
  // Truth only: the body, its hash and updated_at stay, so no extraction watermark moves.
  await tx.query(`UPDATE pages SET compiled_truth = $3::text::jsonb WHERE slug = $1 AND source_id = $2`, [item.slug, item.source_id, truthJson]);
  await tx.query(
    `INSERT INTO page_versions
       (slug, version_n, hash_prev, hash_new, body_snapshot, compiled_truth_snapshot, written_by, source_id, written_by_principal, change_reason)
     VALUES ($1, $2, $3, $3, $4, $5::text::jsonb, $6, $7, NULL, $8)`,
    [item.slug, item.version_n + 1, item.content_hash, page.markdown_body, truthJson, item.written_by, item.source_id, CHANGE_REASON],
  );
  await bumpPageGeneration(tx, item.slug);
}

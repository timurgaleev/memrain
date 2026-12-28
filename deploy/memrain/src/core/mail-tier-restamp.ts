/**
 * `memrain connectors tiers [--apply --expect <hash>]`: re-mark stored mail threads with the
 * tier their stored page proves today (connectors/mail-tiers.ts), after the
 * private-senders list changed or for threads stored before tiers existed.
 * Operator-only, database-only, no provider fetch and no model call ($0).
 *
 * Per live mail page with exactly one connector account in its source, from
 * the page itself and that account's own addresses:
 *   - a participant (a `From:`, `To:` or `Cc:` address in the header lines
 *     right under a `## Message n` heading; quoted text below is not read) on
 *     MEMRAIN_CONNECTOR_PRIVATE_SENDERS → private;
 *   - else a page marked private → record when it reads as bulk (below),
 *     else full (the list no longer names anyone in it); with the list
 *     unset the page is skipped, never lifted, and so is one with an address
 *     that does not parse: whose it is cannot be told;
 *   - else a record page stays record (the header signals behind it are not
 *     stored, so the page cannot disprove it);
 *   - else (full) → record when it reads as bulk, else unchanged.
 * "Reads as bulk": a `From:` address is a no-reply or notification sender
 * and the owner wrote nothing in it (no `From:` of the account's own, no
 * `sent` label, no speaker_owner marker). That is only part of what the
 * renderer sees (List-Unsubscribe, Precedence and the like are not stored), so
 * the next sync of a thread may tier it further; a thread restamped to full is
 * read by models until then.
 * A page whose truth says `facts_extraction: false` without a tier was marked
 * by someone else and is left alone. A thread stored in parts (page-size.ts) is
 * judged by the text of all of them, and its contents page and each part are
 * re-marked alike. The none tier never deletes: an account
 * set to none keeps the pages it stored before.
 *
 * The preview hash covers every change (slug, version, body hash, truth
 * digest, from and to tier). `--apply --expect <hash>` builds the preview
 * again and refuses unless the hash matches, then writes in batches: under
 * each page's write lock the row must still be as previewed; the tier keys are
 * set or removed in compiled_truth and one page version records it under the
 * page's last writer. The body, content_hash and updated_at stay, so no
 * extraction watermark moves and nothing is extracted again. The truth search
 * mirror is refreshed by the next reconcile like any truth edit.
 */
import { createHash } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import { lockPageSlugs } from "./pages.ts";
import { bumpPageGeneration } from "./generation.ts";
import { previewHash } from "./preview-hash.ts";
import { ownAddresses } from "./connectors/model.ts";
import { CONNECTOR_PAGE_TYPES, isNoiseSender } from "./connectors/render.ts";
import { namesPrivate, privateSendersFromEnv, readAddresses, type PrivateSenders } from "./connectors/mail-tiers.ts";
import { SPEAKER_OWNER_KEY } from "./speaker-owner.ts";

const PAGE_BATCH = 500;
const APPLY_BATCH = 100;
const CHANGE_REASON = "mail tier restamp";

export type StampTier = "full" | "record" | "private";

export interface RestampItem {
  slug: string;
  source_id: string;
  version_n: number;
  content_hash: string;
  truth_digest: string;
  from: StampTier;
  to: StampTier;
}

export interface RestampGroup { source_id: string; changes: Record<string, number>; skipped: Record<string, number> }

export interface RestampPreview {
  plan_hash: string;
  /** Whether MEMRAIN_CONNECTOR_PRIVATE_SENDERS holds a usable entry, and how many it holds. */
  private_senders_set: boolean;
  private_senders_entries: number;
  changes: number;
  skipped: number;
  groups: RestampGroup[];
  sample: string[];
  items: RestampItem[];
}

export class TierRestampError extends Error {
  constructor(readonly code: "expect_required" | "preview_changed", message: string) {
    super(message);
  }
}

interface StoredPage {
  slug: string;
  source_id: string;
  markdown_body: string;
  compiled_truth: Record<string, unknown> | null;
  content_hash: string;
  version_n: number | string | null;
  written_by: string | null;
  principal: string | null;
}

// scope: operator-only the restamp's page read; each use adds its own filter (every source, or one page in its source)
const STORED_PAGES = `
  SELECT p.slug, p.source_id, p.markdown_body, p.compiled_truth, p.content_hash,
         v.version_n, v.written_by, v.written_by_principal AS principal
    FROM pages p
    LEFT JOIN LATERAL (SELECT pv.version_n, pv.written_by, pv.written_by_principal FROM page_versions pv
                        WHERE pv.slug = p.slug ORDER BY pv.version_n DESC LIMIT 1) v ON true`;

function sortedJson(value: unknown): string {
  return JSON.stringify(value, (_k, v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : v);
}

function truthDigest(truth: unknown): string {
  return createHash("sha256").update(sortedJson(truth ?? {}), "utf8").digest("hex");
}

function listDigest(list: PrivateSenders | null): string | null {
  if (list === null) return null;
  const entries = [...list.addresses, ...[...list.domains].map(d => `@${d}`)].sort();
  return createHash("sha256").update(entries.join("\n"), "utf8").digest("hex");
}

/**
 * The addresses on the `From:`, `To:` and `Cc:` header lines of a rendered
 * thread (render.ts renderMailThread), lowercased, with the senders apart, and
 * the domains of the ones that do not parse (mail-tiers.ts readAddresses).
 * Only the header block right under each `## Message n` heading is read: a
 * quoted or forwarded `From:` in a message's text is not a participant.
 */
export function mailAddresses(body: string): { senders: string[]; all: string[]; unread: string[] } {
  const senders: string[] = [];
  const all: string[] = [];
  const unread: string[] = [];
  let inHeader = false;
  let headerLines = 0;
  for (const line of body.split(/\r?\n/)) {
    if (/^## Message \d+$/.test(line)) {
      inHeader = true;
      headerLines = 0;
      continue;
    }
    if (!inHeader) continue;
    if (line.trim() === "") {
      // The blank line between the heading and its first header is not the end of the block.
      if (headerLines > 0) inHeader = false;
      continue;
    }
    const m = /^(From|To|Cc|Date|Attachments): (.+)$/.exec(line);
    if (!m) {
      inHeader = false;
      continue;
    }
    headerLines++;
    if (m[1] === "Date" || m[1] === "Attachments") continue;
    const found = readAddresses(m[2]!);
    all.push(...found.addresses);
    unread.push(...found.unread);
    if (m[1] === "From") senders.push(...found.addresses);
  }
  return { senders, all, unread };
}

function currentTier(truth: Record<string, unknown>): StampTier | "other" {
  const tier = truth["ingest_tier"];
  if (tier === "record" || tier === "private") return tier;
  if (tier !== undefined || truth["facts_extraction"] !== undefined) return "other";
  return "full";
}

interface MailAccount { id: string; account_label: string; config: Record<string, unknown> }

type Verdict = { to: StampTier } | { reason: string };

/** The connector accounts in each page's own source that map onto it, for a batch of pages. */
async function accountsOf(engine: Engine, pages: readonly PageRef[]): Promise<Map<string, MailAccount[]>> {
  const out = new Map<string, MailAccount[]>();
  if (pages.length === 0) return out;
  const r = await engine.query<MailAccount & { page_slug: string; source_id: string }>(
    // scope: operator-only the restamp reads each page's own connector accounts in the page's source
    `SELECT DISTINCT ci.page_slug, a.source_id, a.id::text AS id, a.account_label, a.config
       FROM connector_items ci JOIN connector_accounts a ON a.id = ci.account_id
      WHERE ci.page_slug = ANY($1::text[])`,
    [pages.map(p => p.slug)],
  );
  const sourceOf = new Map(pages.map(p => [p.slug, p.source_id]));
  for (const row of r.rows) {
    if (sourceOf.get(row.page_slug) !== row.source_id) continue;
    out.set(row.page_slug, [...(out.get(row.page_slug) ?? []), row]);
  }
  return out;
}

type PageRef = Pick<StoredPage, "slug" | "source_id">;

/** What a page's thread was read from: its item's accounts, the parts it was split into and their text (null when it is one page). */
interface StoredThread { accounts: MailAccount[]; parts: StoredPage[]; text: string | null }

/** The page a stored page's connector item names: itself, or the contents page it is a part of. */
function rootOf(page: StoredPage): string {
  const of = page.compiled_truth?.["part_of"];
  return typeof of === "string" && page.slug.startsWith(`${of}/part-`) ? of : page.slug;
}

const refKey = (p: PageRef): string => `${p.source_id}\n${p.slug}`;

/** The threads whose items name the pages at `roots`, by refKey. */
async function threadsOf(engine: Engine, roots: readonly PageRef[]): Promise<Map<string, StoredThread>> {
  if (roots.length === 0) return new Map();
  // Few threads are split and part_of has no index: the first part's slug says which, so only those are searched for.
  const first = await engine.query<StoredPage>(
    // scope: upstream whether pages the restamp already read were split
    `${STORED_PAGES} WHERE p.slug = ANY($1::text[])`,
    [roots.map(p => `${p.slug}/part-001`)],
  );
  const split = new Set(first.rows.map(x => x.slug.slice(0, -"/part-001".length)));
  const found = split.size === 0 ? [] : (await engine.query<StoredPage>(
    // scope: upstream the parts of pages the restamp already read, in the same sources
    `${STORED_PAGES} WHERE p.type = $1 AND p.source_id = ANY($2::text[]) AND p.compiled_truth->>'part_of' = ANY($3::text[]) AND p.deleted_at IS NULL`,
    [CONNECTOR_PAGE_TYPES.mail, [...new Set(roots.filter(p => split.has(p.slug)).map(p => p.source_id))], [...split]],
  )).rows;
  const parts = new Map<string, StoredPage[]>();
  for (const part of found) {
    const key = refKey({ source_id: part.source_id, slug: rootOf(part) });
    parts.set(key, [...(parts.get(key) ?? []), part]);
  }
  const accounts = await accountsOf(engine, roots);
  return new Map(roots.map((root) => {
    const own = (parts.get(refKey(root)) ?? []).sort((a, b) => Number(a.compiled_truth!["part"]) - Number(b.compiled_truth!["part"]));
    return [refKey(root), { accounts: accounts.get(root.slug) ?? [], parts: own, text: own.length === 0 ? null : own.map(x => x.markdown_body).join("") }];
  }));
}

function judge(page: StoredPage, thread: StoredThread, list: PrivateSenders | null): { from: StampTier | "other"; verdict: Verdict } {
  const { accounts } = thread;
  const body = thread.text ?? page.markdown_body;
  const truth = page.compiled_truth;
  if (truth === null || typeof truth !== "object" || Array.isArray(truth)) return { from: "other", verdict: { reason: "no_truth" } };
  const from = currentTier(truth);
  if (from === "other") return { from, verdict: { reason: "marked_otherwise" } };
  if (accounts.length !== 1) return { from, verdict: { reason: accounts.length === 0 ? "no_account" : "several_accounts" } };
  // The headings must be exactly 1..n for the n messages the truth records, so a heading quoted inside a message is
  // never read as another message's header.
  const headings = [...body.matchAll(/^## Message (\d+)$/gm)].map(h => Number(h[1]));
  if (typeof truth["messages"] !== "number" || headings.length !== truth["messages"] || headings.some((n, i) => n !== i + 1)) {
    return { from, verdict: { reason: "headings_unproven" } };
  }
  const account = accounts[0]!;
  const { senders, all, unread } = mailAddresses(body);
  if (list && namesPrivate({ addresses: all, unread }, list)) return { from, verdict: { to: "private" } };
  const own = new Set(ownAddresses(account.account_label, account.config));
  const labels = Array.isArray(truth["labels"]) ? truth["labels"] : [];
  const wrote = senders.some(a => own.has(a)) || labels.includes("sent") || SPEAKER_OWNER_KEY in truth;
  const bulk = !wrote && senders.some(a => isNoiseSender(a));
  if (from === "private") {
    // An unset list is not an emptied one: a run that cannot read it never lifts a private mark.
    if (list === null) return { from, verdict: { reason: "private_senders_unset" } };
    if (unread.length > 0) return { from, verdict: { reason: "address_unread" } };
    return { from, verdict: { to: bulk ? "record" : "full" } };
  }
  if (from === "record") return { from, verdict: { to: "record" } };
  return { from, verdict: { to: bulk ? "record" : "full" } };
}

/** What the restamp would change; changes nothing. */
export async function previewTierRestamp(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<RestampPreview> {
  const list = privateSendersFromEnv(env);
  const items: RestampItem[] = [];
  const groups = new Map<string, RestampGroup>();
  const group = (source_id: string): RestampGroup => {
    let g = groups.get(source_id);
    if (!g) groups.set(source_id, g = { source_id, changes: {}, skipped: {} });
    return g;
  };
  let cursor = "";
  for (;;) {
    const r = await engine.query<StoredPage>(
      // scope: operator-only the restamp sweeps every source's stored mail pages
      `${STORED_PAGES}
        WHERE p.deleted_at IS NULL AND p.type = $1 AND p.slug > $2
        ORDER BY p.slug LIMIT $3`,
      [CONNECTOR_PAGE_TYPES.mail, cursor, PAGE_BATCH],
    );
    const rootRef = (page: StoredPage): PageRef => ({ source_id: page.source_id, slug: rootOf(page) });
    const threads = await threadsOf(engine, [...new Map(r.rows.map(rootRef).map(ref => [refKey(ref), ref])).values()]);
    for (const page of r.rows) {
      cursor = page.slug;
      const { from, verdict } = judge(page, threads.get(refKey(rootRef(page)))!, list);
      const g = group(page.source_id);
      if ("reason" in verdict) {
        g.skipped[verdict.reason] = (g.skipped[verdict.reason] ?? 0) + 1;
        continue;
      }
      if (from === "other" || verdict.to === from) continue;
      const key = `${from}->${verdict.to}`;
      g.changes[key] = (g.changes[key] ?? 0) + 1;
      items.push({
        slug: page.slug, source_id: page.source_id, version_n: Number(page.version_n ?? 0), content_hash: page.content_hash,
        truth_digest: truthDigest(page.compiled_truth), from, to: verdict.to,
      });
    }
    if (r.rows.length < PAGE_BATCH) break;
  }
  const sortedGroups = [...groups.values()].sort((a, b) => a.source_id.localeCompare(b.source_id));
  return {
    // The list is part of the plan: a plan made under one list never applies under another.
    plan_hash: previewHash({ v: "mail-tier-restamp-v2", list: listDigest(list), items }),
    private_senders_set: list !== null,
    private_senders_entries: list === null ? 0 : list.addresses.size + list.domains.size,
    changes: items.length,
    skipped: sortedGroups.reduce((n, g) => n + Object.values(g.skipped).reduce((a, b) => a + b, 0), 0),
    groups: sortedGroups,
    sample: items.slice(0, 10).map(i => `${i.slug} ${i.from}->${i.to}`),
    items,
  };
}

/**
 * Re-mark the pages the preview `expect` named. Refused, with nothing
 * written, unless a fresh preview hashes the same; a page that changes while
 * the batches run stops the run at that batch (the batches before it stay
 * applied, and a new preview no longer lists them).
 */
export async function applyTierRestamp(engine: Engine, expect: string, env: NodeJS.ProcessEnv = process.env): Promise<RestampPreview & { applied: number }> {
  if (!/^[0-9a-f]{64}$/.test(expect)) throw new TierRestampError("expect_required", "give the plan_hash the preview printed (--expect <hash>)");
  const plan = await previewTierRestamp(engine, env);
  if (plan.plan_hash !== expect) throw new TierRestampError("preview_changed", "the stored pages or the private-senders list changed since the preview; preview again");
  const list = privateSendersFromEnv(env);
  let applied = 0;
  for (let i = 0; i < plan.items.length; i += APPLY_BATCH) {
    const batch = plan.items.slice(i, i + APPLY_BATCH);
    try {
      await engine.transaction(async (tx) => {
        await lockPageSlugs(tx, ...batch.map(b => b.slug));
        for (const item of batch) await restampOne(tx, item, list);
      });
    } catch (e) {
      if (applied === 0 || !(e instanceof Error)) throw e;
      const note = ` (${applied} page(s) were re-marked before it; they stay re-marked)`;
      if (e instanceof TierRestampError) throw new TierRestampError(e.code, e.message + note);
      e.message += note;
      throw e;
    }
    applied += batch.length;
  }
  return { ...plan, applied };
}

async function restampOne(tx: Engine, item: RestampItem, list: PrivateSenders | null): Promise<void> {
  const r = await tx.query<StoredPage>(
    // scope: upstream the page the approved preview named, in its own source
    `${STORED_PAGES} WHERE p.slug = $1 AND p.source_id = $2 AND p.deleted_at IS NULL FOR UPDATE OF p`,
    [item.slug, item.source_id],
  );
  const page = r.rows[0];
  if (!page || page.content_hash !== item.content_hash || Number(page.version_n ?? 0) !== item.version_n
      || truthDigest(page.compiled_truth) !== item.truth_digest) {
    throw new TierRestampError("preview_changed", `page ${item.slug} changed since the preview; preview again`);
  }
  const [thread] = (await threadsOf(tx, [{ source_id: page.source_id, slug: rootOf(page) }])).values();
  const again = judge(page, thread!, list);
  if (!("to" in again.verdict) || again.verdict.to !== item.to) {
    throw new TierRestampError("preview_changed", `page ${item.slug} no longer proves the previewed tier; preview again`);
  }
  await writeTier(tx, page, item.to);
}

/** Set or remove the tier keys of a page the caller holds locked, as one new version. */
async function writeTier(tx: Engine, page: StoredPage, to: StampTier): Promise<void> {
  const truth: Record<string, unknown> = { ...(page.compiled_truth ?? {}) };
  if (to === "full") {
    delete truth["ingest_tier"];
    delete truth["facts_extraction"];
  } else {
    truth["ingest_tier"] = to;
    truth["facts_extraction"] = false;
  }
  const truthJson = JSON.stringify(truth);
  // Truth only: the body, its hash and updated_at stay, so no extraction watermark moves.
  await tx.query(`UPDATE pages SET compiled_truth = $3::text::jsonb WHERE slug = $1 AND source_id = $2`, [page.slug, page.source_id, truthJson]);
  await tx.query(
    `INSERT INTO page_versions
       (slug, version_n, hash_prev, hash_new, body_snapshot, compiled_truth_snapshot, written_by, source_id, written_by_principal, change_reason)
     VALUES ($1, $2, $3, $3, $4, $5::text::jsonb, $6, $7, $8, $9)`,
    [page.slug, Number(page.version_n ?? 0) + 1, page.content_hash, page.markdown_body, truthJson, page.written_by, page.source_id, page.principal, CHANGE_REASON],
  );
  await bumpPageGeneration(tx, page.slug);
}

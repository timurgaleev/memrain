/**
 * Attendance links for meeting pages no connector wrote: a hand-written
 * meeting note, an imported call (`memrain import --calls`), a page an agent
 * saved. Connector pages get theirs from enrich-deterministic.ts.
 *
 * Who attended is read from the page itself, with no model:
 *   - the `attendees` / `participants` / `speakers` frontmatter fields;
 *   - an `Attendees:` / `Participants:` / `Present:` line (also bold);
 *   - the bullet list under an `## Attendees` / `## Participants` heading;
 *   - the speakers of a transcript: a timestamped turn anywhere
 *     (`**Ana Lee** (00:12):`, `[00:12] Ana Lee:`, `Ana Lee [00:12]:`), and,
 *     under a `## Transcript` heading or on a call page, a bold turn
 *     (`**Ana Lee:** words`) or a plain one (`Ana Lee: words`), the plain
 *     ones only when at least two different speakers take turns.
 * Code spans and comments are skipped, and an entry with a negative
 * qualifier ("(declined)", "absent", "optional"), a placeholder ("Speaker
 * 1", "team") or a section label ("Summary", "Action items") names nobody;
 * so does a turn line whose words carry a negative qualifier
 * ("Ana Lee: declined").
 *
 * Identity is exact only. An email links the one `people/` page of the same
 * source that declares it (an alias, or its `email` field); a name of two or
 * more words links the one person page whose title or declared alias is
 * exactly that name. A first name alone, a name two pages share, and a near
 * miss link nothing: a wrong `attended` edge is worse than a missing one. An
 * entry that carries an email is resolved by the email alone.
 *
 * The links run person `attended` meeting, owned by the meeting page
 * (`origin_slug`, `link_source = 'attendance'`) and replaced on every change
 * to it, so an edit that drops a name drops its link. Every change to a
 * qualifying page re-derives them (a write that changes nothing does not);
 * `memrain attendance backfill` previews and then applies the same
 * derivation to the pages already stored.
 */
import { withoutOwnText } from "./own-text.ts";
import { createHash } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import { isJunkEntityName } from "./entity-junk.ts";
import { stripCodeBlocks } from "./links.ts";
import { connectorPageSql, isConnectorPageType } from "./connectors/page-kind.ts";
import { normalizeAlias } from "./page-aliases.ts";

export const ATTENDANCE_LINK_SOURCE = "attendance";
const ATTENDANCE_TYPES: ReadonlySet<string> = new Set(["meeting", "call"]);
const ATTENDANCE_SLUG_PREFIXES = ["meetings/", "calls/"];
const FRONTMATTER_FIELDS = ["attendees", "participants", "speakers"];
const MAX_ENTRIES = 200;
const MAX_LINE_CHARS = 8192;

const NEGATIVE_RE = /\b(?:absent|declined|invited|optional|tentative|maybe|regrets|no-?show|excused|unavailable|unable\s+to\s+attend|not\s+attending|did\s+not\s+attend|didn't\s+attend|cancell?ed|skipped|missed)\b/i;
const GENERIC_RE = /^(?:speaker(?:\s*\d+|\s+[a-z])?|unknown(?:\s+(?:speaker|participant|user))?|unidentified(?:\s+speaker)?|user|assistant|system|host|organi[sz]er|moderator|narrator|interviewer|interviewee|me|you|all|everyone|team|guests?|attendees?|participants?|tbd|none|n\/a|anonymous)$/i;
const EMAIL_WHOLE_RE = /^[^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+$/;
const EMAIL_ANGLED_RE = /<\s*(?:mailto:)?([^\s@<>]+@[^\s@<>.]+(?:\.[^\s@<>.]+)+)\s*>/i;
const WIKILINK_RE = /^\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]$/;
const INLINE_LABEL_RE = /^[ \t]*(?:[-*+][ \t]+)?(?:\*\*|__)?(?:attendees|participants|present|speakers)(?:\*\*|__)?[ \t]*:(?:\*\*|__)?(.*)$/i;
const SECTION_HEADING_RE = /^(#{1,6})[ \t]+(?:attendees|participants|present|speakers)(?:[ \t]*:)?[ \t]*$/i;
const BULLET_RE = /^[ \t]*[-*+][ \t](.*)$/;
const TRANSCRIPT_HEADING_RE = /^(#{1,6})[ \t]+(?:call[ \t]+|meeting[ \t]+)?transcript[ \t]*(?::[ \t]*)?$/i;
// Speaker turns. Each name class excludes the character that ends it, so every match is one pass.
const TS = String.raw`\d{1,2}:\d{2}(?::\d{2})?`;
const TS_BOLD_RE = new RegExp(String.raw`^\*\*([^*\n]{2,80})\*\*[ \t]*[([][ \t]*(?:\d{4}-\d{2}-\d{2}[ \t]+)?${TS}[ \t]*[)\]][ \t]*:`);
const TS_PREFIX_RE = new RegExp(String.raw`^[[(]?(?:\d{4}-\d{2}-\d{2}[ \t]+)?${TS}[)\]]?[ \t]*(?:[-\u2013\u2014][ \t]*)?(?:\*\*)?([^:*[\]()\n]{2,80})(?:\*\*)?:`);
const TS_SUFFIX_RE = new RegExp(String.raw`^([^:*[\]()\n]{2,80})[([]${TS}[)\]][ \t]*:`);
const BOLD_TURN_RE = /^\*\*([^*:\n]{2,70})(?::\*\*|\*\*:)[ \t]+\S/;
const PLAIN_TURN_RE = /^(\p{Lu}[\p{L}\p{M}'\u2019.-]{0,40}(?:[ \t]+[\p{L}\p{M}'\u2019.-]{1,40}){0,4}):[ \t]+\S/u;
/** Line labels that look like a speaker turn and name nobody. */
const SECTION_LABELS: ReadonlySet<string> = new Set([
  "date", "time", "when", "where", "title", "subject", "topic", "topics", "duration", "location", "agenda", "summary", "notes",
  "action items", "actions", "next steps", "decisions", "decision", "key points", "takeaways", "outcome", "outcomes", "status",
  "owner", "tags", "links", "type", "context", "background", "overview", "transcript", "recording", "source", "platform",
  "question", "questions", "answer", "highlights", "follow-ups", "follow ups", "from", "to", "cc", "project", "company",
]);

export interface AttendeeEntry {
  email?: string;
  name?: string;
  /** The name as written, trailing parentheses kept ("Alex Kim (Jr.)"), when it differs from `name`. */
  fullName?: string;
}

/** A page that may carry attendance links: a meeting or call no connector wrote. */
export function isAttendanceOrigin(page: { slug: string; type: string | null | undefined }): boolean {
  const type = (page.type ?? "").trim().toLowerCase();
  if (isConnectorPageType(type)) return false;
  return ATTENDANCE_TYPES.has(type) || ATTENDANCE_SLUG_PREFIXES.some((p) => page.slug.startsWith(p));
}

/** Split on commas and semicolons outside parentheses, brackets and angle brackets. */
export function splitAttendeeList(text: string): string[] {
  const items: string[] = [];
  let start = 0;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "(" || ch === "[" || ch === "<") depth++;
    else if ((ch === ")" || ch === "]" || ch === ">") && depth > 0) depth--;
    else if ((ch === "," || ch === ";") && depth === 0) {
      const piece = text.slice(start, i).trim();
      if (piece) items.push(piece);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

const QUOTES = new Set(["\"", "'", "`"]);

/** The value without quote marks around it; a loop, not a regex, so a long run of quotes costs one pass. */
function stripQuotes(v: string): string {
  let a = 0;
  let b = v.length;
  while (a < b && QUOTES.has(v[a]!)) a++;
  while (b > a && QUOTES.has(v[b - 1]!)) b--;
  return v.slice(a, b);
}

/** One attendee string → its email and/or name, or null when it names nobody. */
export function parseAttendee(raw: string): AttendeeEntry | null {
  let value = raw.trim().replace(/^[-*+][ \t]+/, "").replace(/^\*\*|\*\*$/g, "").trim();
  if (!value || value.length > 200) return null;
  const wiki = WIKILINK_RE.exec(value);
  if (wiki) value = wiki[1]!.trim();
  let email: string | undefined;
  const angled = EMAIL_ANGLED_RE.exec(value);
  if (angled) {
    email = angled[1]!.toLowerCase();
    value = (value.slice(0, angled.index) + value.slice(angled.index + angled[0].length)).trim();
  } else {
    // "ana@example.net", or a name followed by its address: "Ana Lee ana@example.net".
    const words = value.split(/\s+/);
    const last = (words.at(-1) ?? "").replace(/^mailto:/i, "");
    if (EMAIL_WHOLE_RE.test(last)) {
      email = last.toLowerCase();
      value = words.slice(0, -1).join(" ");
    }
  }
  // Trailing "(Acme)" / "(CEO, Acme)" is role or company; "(declined)" voids the entry.
  const written = value.replace(/\s+/g, " ").trim();
  while (value.endsWith(")")) {
    const open = value.lastIndexOf("(");
    if (open < 0) break;
    if (NEGATIVE_RE.test(value.slice(open))) return null;
    value = value.slice(0, open).trim();
  }
  if (NEGATIVE_RE.test(value)) return null;
  const name = stripQuotes(value).replace(/\s+/g, " ").trim();
  if (email) return { email, ...(name ? { name } : {}) };
  if (!name || GENERIC_RE.test(name) || isJunkEntityName(name) || name.includes("/") || name.includes("[")) return null;
  return written !== name && !written.includes("[") ? { name, fullName: written } : { name };
}

function frontmatterValues(raw: unknown): string[] {
  if (typeof raw === "string") return splitAttendeeList(raw);
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string");
  return [];
}

/** The speaker a turn line names, or null. */
function speakerOf(line: string, inTranscript: boolean): { name: string; plain: boolean } | null {
  if (/^(?: {4}|\t)/.test(line)) return null;
  const t = line.trim();
  const m = TS_BOLD_RE.exec(t) ?? TS_PREFIX_RE.exec(t) ?? TS_SUFFIX_RE.exec(t);
  let name: string | undefined = m?.[1];
  // What the line says after the name: the timed patterns end at the colon, the untimed ones one character into the words.
  let said = m ? t.slice(m[0].length) : "";
  let plain = false;
  if (name === undefined && inTranscript) {
    const turn = BOLD_TURN_RE.exec(t) ?? PLAIN_TURN_RE.exec(t);
    name = turn?.[1];
    plain = turn !== null && !t.startsWith("**");
    said = turn ? t.slice(turn[0].length - 1) : "";
  }
  const cleaned = name?.replace(/\s+/g, " ").trim();
  if (!cleaned || SECTION_LABELS.has(cleaned.toLowerCase()) || cleaned.split(" ").length > 6) return null;
  // "Ana Lee: declined" is a note about her, not a turn she spoke.
  if (NEGATIVE_RE.test(said)) return null;
  return { name: cleaned, plain };
}

/**
 * Every attendee the page names, deduplicated, at most {@link MAX_ENTRIES}.
 * `transcriptLike` (a call page) reads untimed speaker turns outside a
 * `## Transcript` heading too.
 */
export function extractAttendees(body: string, compiledTruth: Record<string, unknown> | null | undefined, opts: { transcriptLike?: boolean } = {}): AttendeeEntry[] {
  const raws: string[] = [];
  const plainSpeakers: string[] = [];
  let transcript: number | null = null;
  const truth = compiledTruth ?? {};
  for (const [k, v] of Object.entries(truth)) {
    if (FRONTMATTER_FIELDS.includes(k.toLowerCase())) raws.push(...frontmatterValues(v));
  }
  let section: number | null = null;
  for (const line of stripCodeBlocks(body).split(/\r?\n/)) {
    if (line.length > MAX_LINE_CHARS) continue;
    const heading = /^(#{1,6})[ \t]/.exec(line);
    if (heading) {
      if (transcript !== null && heading[1]!.length <= transcript) transcript = null;
      const tr = TRANSCRIPT_HEADING_RE.exec(line);
      if (tr) transcript = tr[1]!.length;
      // Any other heading ends the list, a deeper one too ("### Action items").
      const sec = SECTION_HEADING_RE.exec(line);
      section = sec ? sec[1]!.length : null;
      continue;
    }
    if (section !== null) {
      const bullet = BULLET_RE.exec(line);
      if (bullet) raws.push(...splitAttendeeList(bullet[1]!));
      else if (line.trim()) section = null;
      continue;
    }
    const inline = INLINE_LABEL_RE.exec(line);
    if (inline) {
      raws.push(...splitAttendeeList(inline[1]!));
      continue;
    }
    const speaker = speakerOf(line, transcript !== null || opts.transcriptLike === true);
    if (speaker?.plain) {
      if (!plainSpeakers.includes(speaker.name) && plainSpeakers.length < MAX_ENTRIES) plainSpeakers.push(speaker.name);
    } else if (speaker) raws.push(speaker.name);
  }
  // One "Name: words" line is a label as often as a turn; two different speakers make a conversation.
  if (plainSpeakers.length >= 2) raws.push(...plainSpeakers);
  const out: AttendeeEntry[] = [];
  const seen = new Set<string>();
  for (const raw of raws) {
    const e = parseAttendee(raw);
    if (!e) continue;
    const key = e.email ?? `name:${normalizeAlias(e.name)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
    if (out.length >= MAX_ENTRIES) break;
  }
  return out;
}

export type AttendeeResolution =
  | { status: "matched"; slug: string }
  | { status: "ambiguous"; candidates: string[] }
  | { status: "unmatched" }
  | { status: "skipped"; reason: "single_word" };

/** The one live `people/` page of `sourceId` that each entry names exactly, in one read of its person pages for all of them. */
async function resolveAttendees(engine: Engine, entries: readonly AttendeeEntry[], sourceId: string): Promise<AttendeeResolution[]> {
  const emails = entries.flatMap((e) => e.email ?? []);
  // A person named with the parentheses ("Alex Kim (Jr.)") is that page, not the bare name's.
  const names = entries.flatMap((e) => (e.email ? [] : [e.fullName, e.name])).flatMap((n) => (n ? [normalizeAlias(n)] : [])).filter((n) => n.includes(" "));
  const claims = new Map<string, Set<string>>();
  if (emails.length + names.length > 0) {
    const r = await engine.query<{ slug: string; field: "email" | "title" | "alias"; key: string }>(
      `WITH people AS MATERIALIZED (
         SELECT p.slug, lower(btrim(p.compiled_truth->>'email')) AS email,
                lower(regexp_replace(btrim(coalesce(p.title, '')), '\\s+', ' ', 'g')) AS title
           FROM pages p WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.slug LIKE 'people/%'
       )
       SELECT slug, 'email' AS field, email AS key FROM people WHERE email = ANY($2::text[])
       UNION ALL
       SELECT slug, 'title', title FROM people WHERE title = ANY($3::text[])
       UNION ALL
       SELECT pa.slug, 'alias', pa.alias_norm FROM page_aliases pa JOIN people USING (slug)
        WHERE pa.source_id = $1 AND pa.alias_norm = ANY($2::text[] || $3::text[])
       ORDER BY 1`,
      [sourceId, emails, names],
    );
    for (const { slug, field, key } of r.rows) claims.set(`${field} ${key}`, (claims.get(`${field} ${key}`) ?? new Set()).add(slug));
  }
  const resolve = (field: "email" | "title", key: string): AttendeeResolution => {
    const slugs = [...new Set([...(claims.get(`${field} ${key}`) ?? []), ...(claims.get(`alias ${key}`) ?? [])])].sort();
    if (slugs.length === 1) return { status: "matched", slug: slugs[0]! };
    return slugs.length > 1 ? { status: "ambiguous", candidates: slugs.slice(0, 3) } : { status: "unmatched" };
  };
  const byName = (written: string): AttendeeResolution => {
    const name = normalizeAlias(written);
    return name.includes(" ") ? resolve("title", name) : { status: "skipped", reason: "single_word" };
  };
  return entries.map((e) => {
    if (e.email) return resolve("email", e.email);
    const full = e.fullName ? byName(e.fullName) : null;
    return full?.status === "matched" || full?.status === "ambiguous" ? full : byName(e.name!);
  });
}

export interface AttendancePlan {
  /** Person slugs the page should link, sorted. */
  targets: string[];
  ambiguous: number;
  unmatched: number;
  skipped: number;
}

/** A call page: its untimed speaker turns are read anywhere, not only under a Transcript heading. */
function isTranscriptLike(page: { slug: string; type?: string | null | undefined }): boolean {
  return (page.type ?? "").trim().toLowerCase() === "call" || page.slug.startsWith("calls/");
}

export async function planAttendance(
  engine: Engine,
  page: { slug: string; type?: string | null | undefined; body: string; compiledTruth: Record<string, unknown> | null | undefined; sourceId: string },
): Promise<AttendancePlan> {
  const plan: AttendancePlan = { targets: [], ambiguous: 0, unmatched: 0, skipped: 0 };
  const targets = new Set<string>();
  const entries = extractAttendees(withoutOwnText(page.body), page.compiledTruth, { transcriptLike: isTranscriptLike(page) });
  for (const r of await resolveAttendees(engine, entries, page.sourceId)) {
    if (r.status === "matched" && r.slug !== page.slug) targets.add(r.slug);
    else if (r.status === "ambiguous") plan.ambiguous++;
    else if (r.status === "unmatched") plan.unmatched++;
    else if (r.status === "skipped") plan.skipped++;
  }
  plan.targets = [...targets].sort();
  return plan;
}

/** A connector item maps this page: its links are enrich-deterministic.ts's, whatever its type. */
async function connectorMapped(engine: Engine, slug: string, sourceId: string): Promise<boolean> {
  const r = await engine.query(
    `SELECT 1 FROM connector_items ci JOIN connector_accounts ca ON ca.id = ci.account_id
      WHERE ci.page_slug = $1 AND ca.source_id = $2 LIMIT 1`,
    [slug, sourceId],
  );
  return r.rows.length > 0;
}

async function currentTargets(engine: Engine, slug: string, sourceId: string): Promise<string[]> {
  const r = await engine.query<{ source_slug: string }>(
    `SELECT source_slug FROM links
      WHERE origin_slug = $1 AND source_id = $2 AND target_slug = $1 AND type = 'attended' AND link_source = '${ATTENDANCE_LINK_SOURCE}'
      ORDER BY source_slug`,
    [slug, sourceId],
  );
  return r.rows.map((x) => x.source_slug);
}

/**
 * Replace the page's attendance links with `targets` (one transaction). The
 * page row is locked first and nothing is written (null) unless its content is
 * still the one the targets were planned from (`expectHash`).
 */
async function writeAttendance(engine: Engine, slug: string, sourceId: string, targets: readonly string[], expectHash: string): Promise<{ added: number; removed: number } | null> {
  return engine.transaction(async (tx) => {
    const row = await tx.query<{ content_hash: string }>(
      `SELECT content_hash FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL FOR UPDATE`,
      [slug, sourceId],
    );
    if (row.rows[0]?.content_hash !== expectHash) return null;
    const del = await tx.query<{ source_slug: string }>(
      `DELETE FROM links
        WHERE origin_slug = $1 AND source_id = $2 AND target_slug = $1 AND type = 'attended' AND link_source = '${ATTENDANCE_LINK_SOURCE}'
          AND NOT (source_slug = ANY($3::text[]))
        RETURNING source_slug`,
      [slug, sourceId, [...targets]],
    );
    let added = 0;
    for (const person of targets) {
      const ins = await tx.query<{ inserted: boolean }>(
        `INSERT INTO links (source_slug, target_slug, type, inferred_confidence, link_kind, origin_slug,
                            origin_field, resolution_type, link_source, source_id)
         VALUES ($1, $2, 'attended', 1.0, 'plain', $2, 'attendees', 'qualified', '${ATTENDANCE_LINK_SOURCE}', $3)
         ON CONFLICT (source_slug, target_slug, type, source_id, link_source) DO NOTHING
         RETURNING (xmax = 0) AS inserted`,
        [person, slug, sourceId],
      );
      if (ins.rows[0]?.inserted) added++;
    }
    return { added, removed: del.rows.length };
  });
}

/**
 * Re-derive one page's attendance links after a write. A page that is not an
 * attendance origin (or stopped being one) keeps none. `contentHash` is that of
 * the body given: a page written again meanwhile is left to that write.
 */
export async function syncAttendanceForPage(
  engine: Engine,
  page: { slug: string; type: string | null | undefined; body: string; compiledTruth: Record<string, unknown> | null | undefined; sourceId: string; contentHash: string },
): Promise<{ added: number; removed: number }> {
  const targets = isAttendanceOrigin(page) && !(await connectorMapped(engine, page.slug, page.sourceId))
    ? (await planAttendance(engine, page)).targets
    : [];
  if (targets.length === 0 && (await currentTargets(engine, page.slug, page.sourceId)).length === 0) return { added: 0, removed: 0 };
  return (await writeAttendance(engine, page.slug, page.sourceId, targets, page.contentHash)) ?? { added: 0, removed: 0 };
}

export interface AttendanceBackfillItem {
  slug: string;
  source_id: string;
  add: string[];
  remove: string[];
}

export interface AttendanceBackfillPreview {
  pages_scanned: number;
  pages_with_attendees: number;
  pages_changed: number;
  links_to_add: number;
  links_to_remove: number;
  ambiguous: number;
  unmatched: number;
  single_word_skipped: number;
  sample: string[];
  plan_hash: string;
  items: AttendanceBackfillItem[];
}

export class AttendanceBackfillError extends Error {
  constructor(readonly code: "plan_changed", message: string) {
    super(message);
  }
}

const BACKFILL_BATCH = 200;

/** Every stored meeting/call page no connector wrote, what its links would become. */
export async function previewAttendanceBackfill(engine: Engine): Promise<AttendanceBackfillPreview> {
  const out: AttendanceBackfillPreview = {
    pages_scanned: 0, pages_with_attendees: 0, pages_changed: 0, links_to_add: 0, links_to_remove: 0,
    ambiguous: 0, unmatched: 0, single_word_skipped: 0, sample: [], plan_hash: "", items: [],
  };
  const hash = createHash("sha256");
  let after = "";
  for (;;) {
    const batch = await engine.query<{ slug: string; source_id: string; type: string; markdown_body: string | null; compiled_truth: Record<string, unknown> | null }>(
      // scope: operator-only the trusted local backfill reads every source's meeting pages
      `SELECT p.slug, p.source_id, p.type, p.markdown_body, p.compiled_truth FROM pages p
        WHERE p.deleted_at IS NULL AND p.slug > $1
          AND (p.type IN ('meeting', 'call') OR p.slug LIKE 'meetings/%' OR p.slug LIKE 'calls/%')
          AND NOT ${connectorPageSql("p")}
        ORDER BY p.slug LIMIT ${BACKFILL_BATCH}`,
      [after],
    );
    if (batch.rows.length === 0) break;
    for (const row of batch.rows) {
      after = row.slug;
      if (!isAttendanceOrigin(row)) continue;
      out.pages_scanned++;
      const plan = await planAttendance(engine, { slug: row.slug, type: row.type, body: row.markdown_body ?? "", compiledTruth: row.compiled_truth, sourceId: row.source_id });
      if (plan.targets.length + plan.ambiguous + plan.unmatched + plan.skipped > 0) out.pages_with_attendees++;
      out.ambiguous += plan.ambiguous;
      out.unmatched += plan.unmatched;
      out.single_word_skipped += plan.skipped;
      const now = await currentTargets(engine, row.slug, row.source_id);
      const add = plan.targets.filter((t) => !now.includes(t));
      const remove = now.filter((t) => !plan.targets.includes(t));
      if (add.length + remove.length === 0) continue;
      out.pages_changed++;
      out.links_to_add += add.length;
      out.links_to_remove += remove.length;
      out.items.push({ slug: row.slug, source_id: row.source_id, add, remove });
      if (out.sample.length < 5) out.sample.push(`${row.slug}: +${add.length} -${remove.length}`);
      hash.update(JSON.stringify([row.source_id, row.slug, add, remove]));
      hash.update("\n");
    }
  }
  out.plan_hash = hash.digest("hex").slice(0, 16);
  return out;
}

/** Re-plan one stored page; null when it is gone or no longer an attendance origin. */
async function planItem(engine: Engine, slug: string, sourceId: string): Promise<{ targets: string[]; add: string[]; remove: string[]; hash: string } | null> {
  const r = await engine.query<{ type: string; markdown_body: string | null; compiled_truth: Record<string, unknown> | null; content_hash: string }>(
    `SELECT type, markdown_body, compiled_truth, content_hash FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL`,
    [slug, sourceId],
  );
  const row = r.rows[0];
  if (!row || !isAttendanceOrigin({ slug, type: row.type }) || await connectorMapped(engine, slug, sourceId)) return null;
  const { targets } = await planAttendance(engine, { slug, type: row.type, body: row.markdown_body ?? "", compiledTruth: row.compiled_truth, sourceId });
  const now = await currentTargets(engine, slug, sourceId);
  return { targets, add: targets.filter((t) => !now.includes(t)), remove: now.filter((t) => !targets.includes(t)), hash: row.content_hash };
}

/** Apply the preview's plan, refused unless it still hashes to `expect`. */
export async function applyAttendanceBackfill(engine: Engine, expect: string): Promise<AttendanceBackfillPreview & { applied: number; changed_since: number }> {
  const p = await previewAttendanceBackfill(engine);
  if (p.plan_hash !== expect) {
    throw new AttendanceBackfillError("plan_changed", `the plan changed since the preview (now ${p.plan_hash}); run the preview again`);
  }
  let applied = 0;
  let changed_since = 0;
  for (const item of p.items) {
    // A page written since the hash check is applied only if it still plans
    // the same change; otherwise it is left to its own write's derivation.
    const fresh = await planItem(engine, item.slug, item.source_id);
    if (fresh === null || JSON.stringify([fresh.add, fresh.remove]) !== JSON.stringify([item.add, item.remove])) {
      changed_since++;
      continue;
    }
    if (await writeAttendance(engine, item.slug, item.source_id, fresh.targets, fresh.hash) === null) {
      changed_since++;
      continue;
    }
    applied++;
  }
  return { ...p, applied, changed_since };
}

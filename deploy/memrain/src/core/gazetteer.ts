/**
 * Gazetteer auto-linking — derive `mentions` edges from a page body by
 * matching plain-text references to KNOWN entity pages, beyond the explicit
 * `[[wikilink]]` syntax.
 *
 * Today a page only links to another via an explicit `[[Alice Smith]]`. The
 * gazetteer additionally scans the body prose: if it names an existing
 * person/company page (by title or declared alias), a `mentions` edge is
 * created. Built on the slug canonicalizer (#1) + page aliases (#3): the
 * gazetteer entries ARE existing pages, so each match resolves to a real
 * canonical slug with no fuzzy guessing.
 *
 * FALSE-POSITIVE SENSITIVE — DEFAULT OFF. Matching prose against page titles
 * risks wrong edges (a person named "Will", a company "Apple"). So this is
 * opt-in (`MEMRAIN_GAZETTEER=1`) and conservatively guarded:
 *   - only `person` / `company` pages (named entities, not generic notes);
 *   - a phrase must be within a length band and not numeric / a stop-word;
 *   - a PROPER-NOUN heuristic: a match whose surface form is lowercase in the
 *     prose (the common-word sense) is skipped;
 *   - maximal-munch (longest phrase wins) at UNICODE word boundaries,
 *     case-insensitive, whitespace-flexible;
 *   - existing `[[wikilink]]` spans are masked out before the scan;
 *   - a page never mentions itself; first mention per target only;
 *   - the gazetteer replaces ONLY its own `link_kind='plain'` mention edges
 *     and never clobbers an explicit `mentions` edge (INSERT … DO NOTHING).
 *
 * memrain defaults auto-linking OFF because its single
 * flat vault has no page-type/source scoping to contain a bad match.
 */
import type { Storage } from "./storage.ts";
import type { Engine } from "./engine/interface.ts";
import { normalizeAlias } from "./page-aliases.ts";
import { andSourceScope } from "./source-scope.ts";
import { stripCodeBlocks, validateSlug } from "./links.ts";
import { isJunkEntityName } from "./entity-junk.ts";

/** Entity page types eligible for gazetteer matching (named entities only). */
const GAZETTEER_TYPES = ["person", "company"] as const;
/** Minimum phrase length in CODE POINTS — shorter names collide with prose. */
const MIN_PHRASE_LEN = 4;
/** Maximum phrase length — an unbounded TEXT title would bloat the scan regex. */
const MAX_PHRASE_LEN = 200;
/** Upper bound on gazetteer entries (defence vs an unbounded scan regex). */
export const MAX_GAZETTEER_ENTRIES = 5000;
const MAX_ENTRIES = MAX_GAZETTEER_ENTRIES;
/** Upper bound on the body scanned (chars) — matches the indexer's file cap intent. */
const MAX_BODY_LEN = 1_000_000;
/**
 * Common English words that are also frequent names/brands — a real entity may
 * carry one as its title, but it routinely appears in prose, so it is never
 * auto-linked. Placeholder titles ("team", "meeting", "unknown") are rejected
 * earlier by the shared junk-entity gate. Best-effort (a stop-list is
 * inherently incomplete); the structural defenses are the proper-noun
 * (capitalized-in-source) heuristic, the named-entity type filter, the
 * ambiguity drop, and DEFAULT-OFF.
 */
const STOP_PHRASES = new Set([
  "mark", "will", "summer", "april", "june", "apple", "next", "square",
  "amber", "hope", "grace", "rose", "ray", "art", "max", "sky", "dawn",
  "story", "field", "river", "stone", "frank", "drew", "major", "case",
]);

/**
 * Gazetteer auto-linking is OPT-IN: `MEMRAIN_GAZETTEER=1` enables it. Default
 * OFF — a wrong auto-link silently pollutes the graph, so the operator turns
 * it on only after confirming it behaves on their vault.
 */
export function gazetteerEnabled(
  env: string | undefined = process.env.MEMRAIN_GAZETTEER,
): boolean {
  return env === "1";
}

export interface GazetteerEntry {
  /** Normalized lowercase phrase (a page title or alias). */
  phrase: string;
  /** Canonical slug the phrase resolves to. */
  slug: string;
}

/** Count code points up to a cap (avoids walking a pathological long string). */
function codePointLen(s: string, cap: number): number {
  let n = 0;
  for (const _ of s) {
    if (++n > cap) break;
  }
  return n;
}

/** A normalized phrase is usable iff in the length band, not a junk entity
 *  name (placeholders, pure numbers), not a stop-word. Length is counted in
 *  CODE POINTS. */
export function isUsablePhrase(phrase: string): boolean {
  if (STOP_PHRASES.has(phrase)) return false;
  if (isJunkEntityName(phrase)) return false;
  const n = codePointLen(phrase, MAX_PHRASE_LEN + 1);
  return n >= MIN_PHRASE_LEN && n <= MAX_PHRASE_LEN;
}

/**
 * Build the gazetteer for one sync: every person/company page's title +
 * declared aliases, normalized, filtered, EXCLUDING the source page (a page
 * never auto-mentions itself). Sorted longest-phrase-first so the scan does
 * maximal munch. Capped at MAX_ENTRIES.
 */
export async function buildGazetteer(
  storage: Storage,
  sourceSlug: string,
  sourceIds?: string[],
  cap: number = MAX_ENTRIES,
): Promise<GazetteerEntry[]> {
  return gazetteerFromClaims((await loadGazetteerClaims(storage, sourceSlug, sourceIds, cap)).claims, undefined, cap);
}

/** Each usable phrase with every page that claims it, in the order first claimed. */
export type GazetteerClaims = ReadonlyMap<string, ReadonlySet<string>>;

/**
 * The phrase claims {@link buildGazetteer} reads (the page `sourceSlug`
 * excluded; "" excludes none), before ambiguous phrases are dropped, so a
 * batch can derive any one page's gazetteer without reading again. `capped`:
 * a title or alias read hit `cap` rows, so leaving a page out in memory may
 * not give what a read without it would (the next row stays unread).
 */
export async function loadGazetteerClaims(
  storage: Storage,
  sourceSlug: string,
  sourceIds?: string[],
  cap: number = MAX_ENTRIES,
): Promise<{ claims: GazetteerClaims; capped: boolean }> {
  const typeList = GAZETTEER_TYPES.map((t) => `'${t}'`).join(", ");
  // Tenant scope (mig047): when a write source is present, the entry table is
  // built ONLY from that source's entity pages, so a per-tenant auto-link never
  // matches (and edges to) another tenant's person/company. Unscoped (the
  // corpus-wide sweep / local caller) stays whole-brain. GAZETTEER_TYPES is a
  // hardcoded const (no injection); slug is bound via $1, sources via $2.
  const pageParams: unknown[] = [sourceSlug];
  const pageScope = andSourceScope("source_id", sourceIds, pageParams);
  // LIMIT bounds the load on a large vault, preferring longer (more specific)
  // titles/aliases; the slug breaks a tie, so every read at the cap agrees.
  const r = await storage.engine().query<{ slug: string; title: string | null }>(
    `SELECT slug, title FROM pages
      WHERE deleted_at IS NULL AND slug <> $1 AND type IN (${typeList})${pageScope}
      ORDER BY length(title) DESC NULLS LAST, slug COLLATE "C"
      LIMIT ${Math.floor(cap)}`,
    pageParams,
  );
  const aliasParams: unknown[] = [sourceSlug];
  const aliasScope = andSourceScope("p.source_id", sourceIds, aliasParams);
  const aliasRows = await storage.engine().query<{ slug: string; alias_norm: string }>(
    `SELECT pa.slug, pa.alias_norm
       FROM page_aliases pa
       JOIN pages p ON p.slug = pa.slug AND p.deleted_at IS NULL
      WHERE p.slug <> $1 AND p.type IN (${typeList})${aliasScope}
      ORDER BY length(pa.alias_norm) DESC, pa.alias_norm COLLATE "C", pa.slug COLLATE "C"
      LIMIT ${Math.floor(cap)}`,
    aliasParams,
  );

  const claims = new Map<string, Set<string>>();
  const add = (raw: string | null, slug: string) => {
    const phrase = normalizeAlias(raw);
    if (!isUsablePhrase(phrase)) return;
    claims.set(phrase, (claims.get(phrase) ?? new Set<string>()).add(slug));
  };
  for (const row of r.rows) add(row.title, row.slug);
  for (const row of aliasRows.rows) add(row.alias_norm, row.slug);
  return { claims, capped: r.rows.length >= cap || aliasRows.rows.length >= cap };
}

/**
 * The gazetteer of these claims, the page `exclude` left out: a phrase two
 * different pages claim is ambiguous and dropped (same safe posture as the
 * canonicalizer). Sorted longest-phrase-first, capped at MAX_ENTRIES.
 */
export function gazetteerFromClaims(claims: GazetteerClaims, exclude?: string, cap: number = MAX_ENTRIES): GazetteerEntry[] {
  const entries: GazetteerEntry[] = [];
  for (const [phrase, slugs] of claims) {
    const others = [...slugs].filter((s) => s !== exclude);
    if (others.length !== 1) continue; // ambiguous, or only the excluded page's
    entries.push({ phrase, slug: others[0]! });
    if (entries.length >= cap) break;
  }
  // Longest first → maximal munch (a regex alternation tries branches left to right).
  entries.sort(
    (a, b) => b.phrase.length - a.phrase.length || a.phrase.localeCompare(b.phrase),
  );
  return entries;
}

/** Escape a literal phrase for safe inclusion in a RegExp (no injection / ReDoS). */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Build the alternation branch for one phrase: each whitespace-separated token
 *  escaped, joined by `\s+` so multiple spaces / newlines in the body still match
 *  (the phrase was whitespace-collapsed by normalizeAlias, the body is raw). */
function phraseToPattern(phrase: string): string {
  return phrase.split(" ").map(escapeRegExp).join("\\s+");
}

// The `(?<!\[)` guard is load-bearing for cost, not for meaning: without it a
// long run of `[` makes the engine restart a full scan at every bracket in the
// run (quadratic). Every start position inside such a run reaches the same
// first `]`/newline, so only the run's first `[[` can ever win the leftmost
// match — pinning the start there masks exactly the same spans, in linear time.
//
// The guard alone is NOT enough, because it only pins CONSECUTIVE brackets. Put
// any non-`[` char between the pairs — `[[a` repeated — and every third offset
// is a fresh legal start again. `[^\]\n]` accepts both `[` and `a`, so with an
// unbounded `*` each of those n/3 starts walks to the END OF THE BODY before
// failing to find `]]`. Measured through scanMentions on `[[a` repeated: 24 K
// chars = 457 ms, 48 K = 1.8 s, 96 K = 6.6 s, 192 K = 31 s — squaring cleanly,
// and the 1 MB cap below extrapolates to ~14 minutes.
//
// The length bound is what removes the forward walk. It is chosen so no real
// wikilink stops being masked: this mask exists to blank the spans that
// extractWikilinks (core/links.ts) turns into edges, and the widest span that
// regex can accept is a 256-char target (MAX_SLUG_LEN) + `|` + a 512-char
// alias = 769. A `[[…]]` with more than 769 chars inside is not a link to the
// extractor, so masking it never suppressed a double-link.
const WIKILINK_SPAN_RE = /(?<!\[)\[\[[^\]\n]{0,769}\]\]/g;

/**
 * Scan `body` for first-mention matches of the gazetteer, returning the
 * distinct target slugs (in first-appearance order). The body is NFKC-folded
 * (to match the normalized phrases) and its `[[wikilink]]` spans are masked
 * (replaced with same-length spaces) so the gazetteer never double-links what
 * the wikilink sync already owns. Matching is case-insensitive, whitespace-
 * flexible, and anchored on UNICODE word boundaries; longest phrase wins; a
 * lowercase-in-prose match (common-word sense) is skipped.
 */
export function scanMentions(
  body: string,
  entries: GazetteerEntry[],
): string[] {
  if (entries.length === 0) return [];
  return scanCompiled(body, compileGazetteer(entries));
}

/** A gazetteer turned into its scan: one regex and the phrase lookup, built once and reused across pages. */
export interface CompiledGazetteer {
  re: RegExp;
  phraseToSlug: ReadonlyMap<string, string>;
}

export function compileGazetteer(entries: GazetteerEntry[]): CompiledGazetteer {
  // One alternation, longest-first (entries pre-sorted) so the engine prefers
  // the longest phrase at each start offset. Unicode-aware boundaries via
  // lookaround on letters/numbers/underscore — `\b` is ASCII-only and would
  // mis-anchor an accented name (José, Müller); the `u` flag + `\p{L}` fix that.
  const alternation = entries.map((e) => phraseToPattern(e.phrase)).join("|");
  return {
    re: new RegExp(`(?<![\\p{L}\\p{N}_])(?:${alternation})(?![\\p{L}\\p{N}_])`, "giu"),
    phraseToSlug: new Map(entries.map((e) => [e.phrase, e.slug])),
  };
}

/** {@link scanMentions} over a compiled gazetteer. */
export function scanCompiled(body: string, g: CompiledGazetteer): string[] {
  if (typeof body !== "string" || body.length === 0 || g.phraseToSlug.size === 0) {
    return [];
  }
  // NFKC so the body matches the NFKC-normalized phrases; blank code spans
  // (a name inside a fence is a sample, not a mention) then mask wikilink spans
  // — both replacements are offset-preserving so the positional scan stays valid.
  const text = stripCodeBlocks(body.slice(0, MAX_BODY_LEN).normalize("NFKC"));
  const masked = text.replace(WIKILINK_SPAN_RE, (m) => " ".repeat(m.length));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of masked.matchAll(g.re)) {
    const surface = match[0]!;
    // Proper-noun heuristic: a real entity mention in prose is capitalized
    // (`Alice`, `Acme`). A match whose first letter is LOWERCASE is almost
    // always the common-word sense (`mark the date`, `apple pie`) — skip it.
    if (/^\p{Ll}/u.test(surface)) continue;
    // normalizeAlias collapses the matched whitespace back to the phrase key.
    const slug = g.phraseToSlug.get(normalizeAlias(surface));
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    out.push(slug);
  }
  return out;
}

/**
 * Replace the gazetteer-derived (`link_kind='plain'`) `mentions` edge set for
 * `sourceSlug` with the entities named in `body`. No-op unless
 * `MEMRAIN_GAZETTEER=1`. Runs in one transaction. NEVER clobbers an explicit
 * `mentions` edge: the delete is scoped to `link_kind='plain'` and the insert
 * is `ON CONFLICT DO NOTHING`, so an operator-asserted mention always wins.
 */
export async function syncMentionsForPage(
  storage: Storage,
  sourceSlug: string,
  body: string,
  sourceId?: string,
): Promise<{ added: number; removed: number }> {
  if (!gazetteerEnabled()) return { added: 0, removed: 0 };
  validateSlug(sourceSlug);
  // Tenant scope (mig047): stamp source_id on derived edges only when given,
  // else let the column DEFAULT 'default' apply (never pass NULL).
  const scope =
    typeof sourceId === "string" && sourceId.length > 0 ? sourceId : null;

  const entries = await buildGazetteer(
    storage,
    sourceSlug,
    scope !== null ? [scope] : undefined,
  );
  const targets = scanMentions(body, entries).filter((s) => s !== sourceSlug);

  const engine: Engine = storage.engine();
  // When scoped, the delete + insert confine to this source so a per-tenant
  // re-put never clears another tenant's mention edges. Unscoped (NULL) keeps
  // the original whole-source behavior.
  const delScope = scope !== null ? ` AND source_id = $2` : "";
  const insCol = scope !== null ? ", source_id" : "";
  const insVal = scope !== null ? ", $3" : "";
  return engine.transaction(async (tx) => {
    // Scope the delete to the gazetteer's OWN edges: type='mentions' with
    // link_kind='plain'. An explicit `link` mention carries link_kind NULL (or
    // typed_ner), so it is never deleted here. NOTE: an enrichment caller that
    // ever writes a 'mentions' edge with link_kind='plain' would make that edge
    // gazetteer-owned (re-swept each put) — keep 'plain' for the gazetteer only.
    const delParams: unknown[] = [sourceSlug];
    if (scope !== null) delParams.push(scope);
    const del = await tx.query<{ c: number }>(
      `WITH d AS (
         DELETE FROM links
          WHERE source_slug = $1 AND type = 'mentions' AND link_kind = 'plain'${delScope}
          RETURNING 1
       )
       SELECT COUNT(*)::int AS c FROM d`,
      delParams,
    );
    let added = 0;
    for (const target of targets) {
      // DO NOTHING preserves an existing explicit mention (link_kind NULL) —
      // the gazetteer never overwrites an operator-asserted edge.
      const insParams: unknown[] = [sourceSlug, target];
      if (scope !== null) insParams.push(scope);
      const ins = await tx.query<{ inserted: boolean }>(
        `INSERT INTO links
           (source_slug, target_slug, type, inferred_confidence,
            link_kind, resolution_type, link_source${insCol})
         VALUES ($1, $2, 'mentions', 1.0, 'plain', 'qualified', 'mentions'${insVal})
         ON CONFLICT (source_slug, target_slug, type, source_id, link_source) DO NOTHING
         RETURNING (xmax = 0) AS inserted`,
        insParams,
      );
      if (ins.rows[0]?.inserted) added += 1;
    }
    return { removed: del.rows[0]?.c ?? 0, added };
  });
}

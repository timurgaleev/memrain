/**
 * Keyword retrieval — tsvector plainto_tsquery + ts_rank_cd.
 *
 * Ranks against the weighted `search_vector` (migration 030): a chunk's
 * symbol identity (symbol_name + parent_symbol_path, code chunks only) sits
 * at weight 'A' above its body text at weight 'B', so a query that names a
 * symbol ranks that chunk above prose-only mentions. Markdown chunks have an
 * empty 'A' segment, so their lexemes all land at 'B' — a uniform shift that
 * leaves their relative order unchanged. Config stays 'simple', so the
 * matched set is identical to the old un-weighted `ts` for markdown chunks.
 *
 * NOTE: that order-preservation for markdown holds ONLY because `ts_rank_cd`
 * is called with no normalization flag — a uniform per-lexeme weight shift
 * then scales every markdown doc's rank by the same constant. If a
 * length-normalization flag (e.g. `| 2`) is ever added here, the factor stops
 * cancelling and markdown ordering can shift; re-validate the retrieval gates
 * before doing so.
 *
 * Both engines treat the `to_tsvector('simple', ...)` GENERATED column the
 * same way. `plainto_tsquery` lowercases / strips operators so callers
 * can pass user input verbatim; memrain_keyword_query (migration 265) is that
 * query, with a word typed with an accent matching as typed or without it.
 */
import { addressesBesideNames, addressLocalParts, typedNames } from "./address-probe.ts";
import { scanIdentifierProbe } from "./identifier-probe.ts";
import type { Engine } from "../engine/interface.ts";
import { openPageWhere } from "../links-privacy.ts";
import { rankedThenReadable, visibilityClause, visibleBeforeFolderRules } from "../visibility.ts";
import { chunkFilterClauses, type ChunkFilters } from "./filters.ts";
import {
  buildCurationBoostCaseSql,
  buildHardExcludeClauseSql,
} from "./curation.ts";

export interface KeywordSearchOptions {
  sourceIds?: readonly string[];
  /**
   * Pushed-down lang / symbol_kind / since / until predicates. Folded into the
   * WHERE clause so the LIMIT budget is spent on rows that already match — a
   * filtered match ranking below the fanout is no longer dropped. See filters.ts.
   */
  filters?: ChunkFilters;
  /**
   * Per-page max-pool (opt-in, default OFF): collapse the candidate set to ONE
   * row per (source, document) — the page's highest-ranking chunk — BEFORE the
   * LIMIT cut, so the budget covers N distinct pages (each by its best chunk)
   * instead of N chunks that may all belong to a few noisy pages. Deterministic
   * DISTINCT ON; the surviving chunk is fully pinned by the `score DESC, id`
   * tiebreak. See hybrid.ts (`maxPool`).
   */
  maxPool?: boolean;
  /**
   * Curation prefix boost inside the arm SQL: multiply the
   * FTS rank by the per-prefix authority factor BEFORE the LIMIT cut, so a
   * curated page's chunk survives the fanout over bulk-feed noise. The caller
   * (hybrid.ts) disables it for temporal queries — freshness queries must not
   * be steered toward evergreen tiers. Default OFF preserves prior ordering.
   */
  sourceBoost?: boolean;
  /** A non-operator caller: no address is read off a diary or owner-only page for it (storedAddresses). */
  remote?: boolean;
  /** The public ingress, which returns no `page://` hit: no address is read off such a page for it either. */
  redact?: boolean;
}

export async function keywordSearch(
  engine: Engine,
  query: string,
  limit: number,
  opts: KeywordSearchOptions = {},
): Promise<string[]> {
  const rows = await keywordSearchScored(engine, query, limit, opts);
  return rows.map((row) => row.id);
}

/** One keyword-arm row: the chunk, its page, and the arm's own rank score. */
export interface KeywordRow {
  id: string;
  documentId: string;
  score: number;
}

/** What is read of a pasted text; a chunk that holds this many words of it in full is the text itself. */
const MAX_AND_CHARS = 8000;

/** {@link keywordSearch} with each row's document and FTS score kept. */
export async function keywordSearchScored(
  engine: Engine,
  query: string,
  limit: number,
  opts: KeywordSearchOptions = {},
): Promise<KeywordRow[]> {
  // Postgres walks a word query by recursion: some 7,000 words overrun the stack and kill the embedded database.
  const words = query.length <= MAX_AND_CHARS ? query : query.slice(0, MAX_AND_CHARS).replace(/(?<!\S)\S+$/, "");
  return runKeywordQuery(engine, [words], "memrain_keyword_query($1)", limit, opts);
}

/** The same keyword query, restricted to identifiers when prose makes the full AND too narrow. */
export async function keywordIdentifierSearch(
  engine: Engine,
  query: string,
  limit: number,
  opts: KeywordSearchOptions = {},
): Promise<KeywordRow[]> {
  const { tokens, hasProse, incomplete } = scanIdentifierProbe(query);
  if (incomplete) throw new Error("identifier probe limit exceeded");
  if (tokens.length === 0 || !hasProse) return [];
  const tsquery = `(${tokens.map((_, i) => `memrain_keyword_query($${i + 1})`).join(" && ")})`;
  return runKeywordQuery(engine, tokens, tsquery, limit, opts);
}

/**
 * Chunks that contain `name` as a phrase, ranked by the phrase OR each of
 * `terms` (the query's other content words), for the alias fan-out: a record
 * filed under one of an entity's names need not hold every other query word,
 * only the name. Every value is its own bound parameter, so neither the name
 * nor a term is ever spliced into a tsquery string.
 */
export async function keywordSearchAliasRequired(
  engine: Engine,
  name: string,
  terms: readonly string[],
  limit: number,
  opts: KeywordSearchOptions = {},
): Promise<string[]> {
  if (!/[\p{L}\p{N}]/u.test(name)) return [];
  const phrase = "memrain_keyword_query($1, true)";
  const rank = `(${[phrase, ...terms.map((_, i) => `memrain_keyword_query($${i + 2})`)].join(" || ")})`;
  const rows = await runKeywordQuery(engine, [name, ...terms], rank, limit, opts, undefined, `c.search_vector @@ ${phrase}`);
  return rows.map((row) => row.id);
}

/** Lexemes past this many are dropped from the OR form: a long query already found its AND rows or it is prose. */
const MAX_RELAXED_LEXEMES = 16;

/** Shorter lexemes match too many chunks to be a useful OR term. */
const MIN_RELAXED_LEXEME_LENGTH = 3;

/**
 * Function words the 'simple' config keeps. In an OR any one of them matches
 * most chunks and fills the LIMIT before the content words rank, so they never
 * enter the retry. English and German, the brain's two languages; words under
 * {@link MIN_RELAXED_LEXEME_LENGTH} are dropped anyway and are not listed.
 */
export const RELAXED_STOPWORDS: ReadonlySet<string> = new Set([
  "the", "and", "for", "are", "but", "not", "was", "were", "with", "from",
  "this", "that", "these", "those", "there", "their", "they", "them", "then",
  "than", "what", "when", "where", "which", "who", "whom", "why", "how",
  "about", "into", "onto", "over", "also", "been", "being", "have", "has",
  "had", "does", "did", "its", "can", "will", "would", "should", "could",
  "you", "your", "our", "his", "her", "all", "any", "some",
  "der", "die", "das", "und", "den", "dem", "des", "ein", "eine", "einer",
  "eines", "einem", "einen", "mit", "von", "für", "auf", "ist", "sind",
  "nicht", "auch", "als", "wie", "wer", "aus", "bei", "nach", "über",
  "oder", "aber", "sich", "wir", "ihr", "sie", "zum", "zur", "dass", "noch",
  "nur", "war", "wird", "werden", "kann", "hat", "haben",
]);

/**
 * The other words a question is built from, beside RELAXED_STOPWORDS: English,
 * German and Russian. An English text index drops such words by itself; the
 * 'simple' one keeps them, so "what is the notice period for the office" asks
 * for a chunk that holds "what", "is", "the" and "for" as well.
 */
const QUESTION_WORDS: ReadonlySet<string> = new Set([
  "a", "an", "of", "to", "in", "on", "at", "by", "is", "it", "or", "as", "be", "do", "if", "me", "my", "no", "so", "up",
  "we", "he", "i", "am", "him", "she", "hers", "ours", "yours", "theirs", "whose", "doing", "having", "because", "until",
  "while", "again", "further", "once", "here", "both", "each", "few", "more", "most", "other", "such", "nor", "only", "own",
  "same", "too", "very", "just", "now", "tell", "show", "please", "there",
  "im", "um", "zu", "es", "er", "du", "ob", "da", "wo", "ich", "mir", "mich", "dir", "dich", "uns", "euch", "ihm", "ihn", "ihnen",
  "wann", "warum", "wieso", "weshalb", "was", "wem", "wen", "wessen", "welche", "welcher", "welches", "welchen", "welchem",
  "gibt", "hier", "dort", "doch", "wenn", "weil", "vom", "beim", "ins", "durch", "gegen", "ohne", "unter", "vor", "zwischen",
  "mein", "meine", "meinen", "meiner", "dein", "deine", "sein", "seine", "ihre", "ihren", "ihrer", "unser", "unsere", "unseren",
  "unserer", "bin", "bist", "seid", "waren", "wurde", "wurden", "hatte", "hatten", "habe", "kein", "keine", "bitte", "zeig",
  "\u0447\u0442\u043E", "\u043A\u0430\u043A", "\u043A\u043E\u0433\u0434\u0430", "\u0433\u0434\u0435", "\u043A\u0442\u043E",
  "\u044D\u0442\u043E", "\u0434\u043B\u044F", "\u0438\u043B\u0438", "\u0435\u0441\u0442\u044C", "\u043F\u0440\u043E",
  "\u043F\u0440\u0438", "\u0447\u0435\u043C", "\u0435\u0433\u043E", "\u043E\u043D\u0430", "\u043E\u043D\u0438",
  "\u043D\u0430\u043C", "\u043D\u0430\u0441", "\u043F\u043E", "\u043D\u0430", "\u0438\u0437", "\u043E\u0442", "\u0434\u043E",
  "\u0438", "\u0432", "\u0441", "\u0443", "\u043D\u0435", "\u043A\u0430\u043A\u043E\u0439", "\u043A\u0430\u043A\u0430\u044F",
  "\u043A\u0430\u043A\u0438\u0435", "\u043F\u043E\u0447\u0435\u043C\u0443", "\u0441\u043A\u043E\u043B\u044C\u043A\u043E",
]);

const isFunctionWord = (word: string): boolean => RELAXED_STOPWORDS.has(word) || QUESTION_WORDS.has(word);

/**
 * The query without the words a question is built from, or null when it holds
 * none of them or nothing else. Searched when the query as typed matched no
 * chunk, so a page is found by the words that say what the question is about.
 */
export function questionContent(query: string): string | null {
  const words = query.split(/\s+/).filter(Boolean);
  const kept = words.filter((w) => {
    const bare = /[\p{L}\p{N}](?:.*[\p{L}\p{N}])?/su.exec(w)?.[0].normalize("NFC").toLowerCase();
    return bare !== undefined && !isFunctionWord(bare.replace(/['\u2019](?:[sdm]|re|ve|ll)$/u, ""));
  });
  return kept.length > 0 && kept.length < words.length ? kept.join(" ") : null;
}

/** A lexeme matching at most this many chunks is rare; its count stops one past it. */
export const RARE_LEXEME_CHUNK_CAP = 400;

/** The query's distinct words as the keyword index reads them, in query order. */
async function queryLexemes(engine: Engine, query: string): Promise<string[]> {
  const r = await engine.query<{ lex: string }>(
    `SELECT lexeme AS lex FROM unnest(to_tsvector('simple', $1)) ORDER BY positions[1], lexeme`,
    [query],
  );
  return r.rows.map((row) => row.lex).filter(Boolean);
}

/**
 * The OR form of {@link keywordSearch}: a chunk matching ANY of the query's
 * content lexemes. Hybrid search uses it to fill a keyword-only result the
 * strict AND pass left short. The lexemes come from the same 'simple' parser
 * the AND form uses, in query order (the cap keeps the words the caller typed
 * first), and each goes back in as its own bound parameter, so no user text is
 * ever spliced into a tsquery string. A query with fewer than two lexemes has
 * no OR form, and one left with no content lexeme has nothing to match: both
 * return [].
 *
 * ts_rank knows no term rarity: a chunk naming a common word three times
 * outranks the one page holding the rare word. So the chunks holding a rare
 * lexeme (one matching at most RARE_LEXEME_CHUNK_CAP chunks, counted with a
 * bounded read) come first, ordered by the summed 1/count of the rare lexemes
 * they hold, then by ts_rank over the whole OR; chunks holding only common
 * lexemes follow in ts_rank order.
 */
export async function keywordSearchRelaxed(
  engine: Engine,
  query: string,
  limit: number,
  opts: KeywordSearchOptions = {},
): Promise<KeywordRow[]> {
  // One word has no OR form; skip the round trip that would only say so.
  if ((query.match(/[\p{L}\p{N}]+/gu) ?? []).length < 2) return [];
  const all = await queryLexemes(engine, query);
  if (all.length < 2) return [];
  const lexemes = all
    .filter((l) => l.length >= MIN_RELAXED_LEXEME_LENGTH && !RELAXED_STOPWORDS.has(l))
    .slice(0, MAX_RELAXED_LEXEMES);
  if (lexemes.length === 0) return [];
  const tsquery = `(${lexemes.map((_, i) => `memrain_keyword_query($${i + 1})`).join(" || ")})`;
  // The rarity read only orders the rows: when it fails, the plain OR still answers.
  const counts = await lexemeChunkCounts(engine, lexemes, opts.sourceIds, opts.filters).catch(() => null);
  if (counts === null) return runKeywordQuery(engine, lexemes, tsquery, limit, opts);
  const rare = lexemes
    .map((l, i) => ({ index: i, count: counts.get(l)?.chunks ?? 0 }))
    .filter((t) => t.count > 0 && t.count <= RARE_LEXEME_CHUNK_CAP)
    .map((t) => ({ index: t.index, weight: 1 / t.count }));
  if (rare.length === 0) return runKeywordQuery(engine, lexemes, tsquery, limit, opts);
  const first = await runKeywordQuery(engine, lexemes, tsquery, limit, opts, rare);
  if (first.length >= limit) return first;
  const seen = new Set(first.map((r) => r.id));
  const rest = await runKeywordQuery(engine, lexemes, tsquery, limit, opts);
  return [...first, ...rest.filter((r) => !seen.has(r.id))].slice(0, limit);
}

/** Past this many chunks the size of the brain no longer changes what a word is worth. */
const COUNTED_CHUNKS = 10_000;

/** A keyword row and what its vote is worth beside the vector arm, above 0.5 and up to 1. */
export interface WordVoteRow extends KeywordRow {
  vote: number;
}

/**
 * For a query no chunk matches in full: the pages that hold most of what it
 * asks. Each content word weighs more the fewer chunks hold it, and a row votes
 * with the share of the query's weight it holds in its text and title. A rare
 * word counts wherever on the page it stands. Half of the weight or less is no
 * vote, and neither is weight that two words would reach by chance, so a page
 * that merely shares common words with the question stays out.
 *
 * Only chunks holding a rare word are read, at most RARE_LEXEME_CHUNK_CAP per
 * word through the word index: common words alone never carry a vote.
 */
export async function keywordWordVotes(
  engine: Engine,
  query: string,
  limit: number,
  opts: KeywordSearchOptions = {},
): Promise<WordVoteRow[]> {
  if (query.length > MAX_AND_CHARS || (query.match(/[\p{L}\p{N}]+/gu) ?? []).length < 2) return [];
  const lexemes = (await queryLexemes(engine, query))
    .filter((l) => l.length >= 2 && !isFunctionWord(l)).slice(0, MAX_RELAXED_LEXEMES);
  if (lexemes.length < 2) return [];
  const counts = await lexemeChunkCounts(engine, lexemes, opts.sourceIds, opts.filters);
  const rare = lexemes.flatMap((l, index) => {
    const n = counts.get(l)?.chunks ?? 0;
    return n > 0 && n <= RARE_LEXEME_CHUNK_CAP ? [{ index, weight: 1 / n }] : [];
  });
  if (rare.length === 0) return [];
  const tsquery = `(${lexemes.map((_, i) => `memrain_keyword_query($${i + 1})`).join(" || ")})`;
  const rows = await runKeywordQuery(engine, lexemes, tsquery, limit, opts, rare);
  if (rows.length === 0) return [];
  const [size, held] = await Promise.all([
    // The table's own row estimate; counted only where the database keeps none yet.
    // scope: operator-only the size of the whole index, a number that is never shown
    engine.query<{ n: number | string }>(
      `SELECT LEAST(COALESCE((SELECT NULLIF(GREATEST(reltuples, 0), 0) FROM pg_class WHERE oid = 'chunks'::regclass),
                (SELECT count(*) FROM (SELECT 1 FROM chunks LIMIT ${COUNTED_CHUNKS}) x)), ${COUNTED_CHUNKS})::int AS n`),
    engine.query<{ id: string; in_text: string[]; in_title: string[] }>(
      `WITH w AS MATERIALIZED (SELECT lex, memrain_keyword_query(lex) AS q FROM unnest($2::text[]) AS u(lex))
       SELECT c.id, ARRAY(SELECT w.lex FROM w WHERE c.search_vector @@ w.q) AS in_text,
              ARRAY(SELECT w.lex FROM w WHERE t.v @@ w.q) AS in_title
         FROM chunks c JOIN documents d ON d.id = c.document_id
              CROSS JOIN LATERAL (SELECT to_tsvector('simple', memrain_fold_accents(COALESCE(d.title, ''))) AS v OFFSET 0) t
        WHERE c.id = ANY($1::text[]) AND ($3::text[] IS NULL OR d.source_id = ANY($3::text[]))
          AND ${visibilityClause("d")}`,
      [rows.map((r) => r.id), lexemes, opts.sourceIds ?? null]),
  ]);
  const total = Math.max(Number(size.rows[0]?.n ?? 0), 3);
  const weights = new Map(lexemes.map((l) => [l, Math.log(1 + total / Math.max(counts.get(l)?.chunks ?? 0, 1))] as const));
  const whole = [...weights.values()].reduce((sum, w) => sum + w, 0);
  const chance = 2 * Math.log(total);
  const words = new Map(held.rows.map((r) => [r.id, r] as const));
  return rows
    .map((row, i) => {
      const own = words.get(row.id);
      const onPage = rare.map((t) => lexemes[t.index]!).filter((l) => counts.get(l)!.documents.has(row.documentId));
      const weigh = (held: readonly string[]) => [...new Set(held)].reduce((sum, l) => sum + (weights.get(l) ?? 0), 0);
      const text = weigh([...(own?.in_text ?? []), ...onPage]);
      const all = weigh([...(own?.in_text ?? []), ...onPage, ...(own?.in_title ?? [])]);
      return { row, i, text, vote: all > chance && all / whole > 0.5 ? all / whole : 0 };
    })
    .filter((r) => r.vote > 0)
    .sort((a, b) => b.text - a.text || a.i - b.i)
    .map(({ row, vote }) => ({ ...row, vote }));
}

/** Chunks read per typed name for the address beside it, the first by id of up to NAME_POOL found. */
const NAME_CHUNKS = 50;
const NAME_POOL = 200;

/**
 * The addresses shown beside a name the query types, on pages the caller may
 * read: the same sources, visibility, folder rules and trust floor as the
 * search itself, and the diary, owner-only and member fences its hits meet
 * later, so a probe never rests on a page the caller cannot open. All are
 * asked before the pool is cut: closed pages take no place in it.
 *
 * A common name matches a large part of the table: the pool is cut before the
 * sort, and the name index is read on its own (OFFSET 0) so that the cut does
 * not tempt the planner into walking the table instead.
 */
async function storedAddresses(engine: Engine, query: string, opts: KeywordSearchOptions): Promise<string[]> {
  const names = typedNames(query, RELAXED_STOPWORDS);
  if (names.length === 0) return [];
  const params: unknown[] = [names];
  let sourceFilter = "";
  if (opts.sourceIds !== undefined) {
    params.push(opts.sourceIds);
    sourceFilter = " AND d.source_id = ANY($2::text[])";
  }
  sourceFilter += chunkFilterClauses(params, { minTrust: opts.filters?.minTrust });
  // isPageSourcePath, in the query so hidden pages take no place in the pool.
  if (opts.redact) sourceFilter += " AND d.source_path NOT LIKE 'page://%' AND d.source_path NOT LIKE 'page-truth://%'";
  if (opts.remote) sourceFilter += " AND d.source_path NOT LIKE '%/life/diary/%'";
  // fenceOwnerOnlyHits in the query: a mirror path names `<slug>` or `<source>/<slug>`, so both readings are asked.
  const openPage = openPageWhere("pg.slug", opts.remote);
  if (openPage !== null) {
    sourceFilter += ` AND NOT EXISTS (SELECT 1 FROM unnest(ARRAY[regexp_replace(d.source_path, '^page(-truth)?://', ''),
                     regexp_replace(d.source_path, '^page(-truth)?://[^/]+/', '')]) AS pg(slug)
                   WHERE d.source_path ~ '^page(-truth)?://' AND (${openPage}) IS NOT TRUE)`;
  }
  const r = await engine.query<{ content: string }>(
    `SELECT h.content FROM unnest($1::text[]) AS u(name)
       CROSS JOIN LATERAL (
         SELECT x.* FROM (
           SELECT c.id, c.content
             FROM (SELECT n.id, n.document_id, n.content FROM chunks n
                    WHERE n.search_vector @@ memrain_keyword_query(u.name, true) AND n.content LIKE '%@%' OFFSET 0) c
             JOIN documents d ON d.id = c.document_id
            WHERE ${visibilityClause("d")}${sourceFilter}${buildHardExcludeClauseSql("d.source_path")}
            LIMIT ${NAME_POOL}) x
          ORDER BY x.id COLLATE "C" LIMIT ${NAME_CHUNKS}) h`,
    params,
  );
  return addressesBesideNames(query, RELAXED_STOPWORDS, r.rows.map((row) => row.content));
}

/**
 * Chunks holding a mail address that spells a name in the query
 * (`first.last@…`; address-probe.ts), or the one stored beside that name on a
 * page the caller may read, which the words themselves never match.
 * The ids come first, one index probe per address: a single OR over that many
 * prefixes, or a join the planner may reorder, reads the whole table instead.
 */
export async function keywordAddressSearch(
  engine: Engine,
  query: string,
  limit: number,
  opts: KeywordSearchOptions = {},
): Promise<KeywordRow[]> {
  // `'…'` quotes a tsquery lexeme verbatim, and a local part holds only [a-z0-9._-].
  const probes = [
    ...addressLocalParts(query, RELAXED_STOPWORDS).map((p) => `'${p}@':*`),
    ...(await storedAddresses(engine, query, opts)).map((a) => `'${a}'`),
  ];
  if (probes.length === 0) return [];
  const found = await engine.query<{ id: string }>(
    // scope: upstream ids only, never returned; the ranked query below applies the caller's scope, filters and visibility
    `SELECT DISTINCT h.id FROM unnest($1::text[]) AS u(q)
       CROSS JOIN LATERAL (SELECT c.id FROM chunks c WHERE c.search_vector @@ u.q::tsquery OFFSET 0) h`,
    [probes],
  );
  if (found.rows.length === 0) return [];
  return runKeywordQuery(engine, [probes, found.rows.map((r) => r.id)], "array_to_string($1::text[], ' | ')::tsquery",
    limit, opts, undefined, "c.id = ANY($2::text[])");
}

/** Chunks matching each lexeme, counted up to one past RARE_LEXEME_CHUNK_CAP, and their documents, in the caller's scope and filters. */
async function lexemeChunkCounts(
  engine: Engine,
  lexemes: readonly string[],
  sourceIds: readonly string[] | undefined,
  filters: ChunkFilters | undefined,
): Promise<Map<string, { chunks: number; documents: Set<string> }>> {
  const params: unknown[] = [lexemes, RARE_LEXEME_CHUNK_CAP + 1];
  let sourceFilter = "";
  if (sourceIds !== undefined) {
    params.push(sourceIds);
    sourceFilter = ` AND d.source_id = ANY($3::text[])`;
  }
  sourceFilter += chunkFilterClauses(params, filters);
  const r = await engine.query<{ lex: string; n: number | string; docs: string[] | null }>(
    `SELECT u.lex, held.n, held.docs
       FROM unnest($1::text[]) AS u(lex)
       CROSS JOIN LATERAL (
         SELECT count(*)::int AS n, array_agg(DISTINCT x.document_id) AS docs FROM (
           SELECT c.document_id FROM chunks c
             JOIN documents d ON d.id = c.document_id
            WHERE c.search_vector @@ memrain_keyword_query(u.lex)
              AND ${visibilityClause("d")}${sourceFilter}${buildHardExcludeClauseSql("d.source_path")}
            LIMIT $2::int) x) held`,
    params,
  );
  return new Map(r.rows.map((row) => [row.lex, { chunks: Number(row.n), documents: new Set(row.docs ?? []) }]));
}

/** A per-term page count stops one past this; the caller reports it as "1000+". */
export const TERM_PAGE_COUNT_CAP = 1000;

/**
 * How many readable pages (documents) hold each term, by the same 'simple'
 * keyword index the keyword arm reads, counted up to TERM_PAGE_COUNT_CAP + 1.
 * Scoped to `sourceIds` and the visibility filter only, NOT to folder rules or
 * the diary and owner-only fences, so only an operator caller may see it.
 */
export async function termPageCounts(
  engine: Engine,
  terms: readonly string[],
  sourceIds: readonly string[] | undefined,
): Promise<Map<string, number>> {
  if (terms.length === 0) return new Map();
  const params: unknown[] = [terms, TERM_PAGE_COUNT_CAP + 1];
  let sourceFilter = "";
  if (sourceIds !== undefined) {
    params.push(sourceIds);
    sourceFilter = ` AND d.source_id = ANY($3::text[])`;
  }
  const r = await engine.query<{ term: string; n: number | string }>(
    `SELECT u.term,
            (SELECT count(*)::int FROM (
               SELECT DISTINCT c.document_id FROM chunks c
                 JOIN documents d ON d.id = c.document_id
                WHERE c.search_vector @@ memrain_keyword_query(u.term)
                  AND ${visibilityClause("d")}${sourceFilter}${buildHardExcludeClauseSql("d.source_path")}
                LIMIT $2::int) x) AS n
       FROM unnest($1::text[]) AS u(term)`,
    params,
  );
  return new Map(r.rows.map((row) => [row.term, Number(row.n)]));
}

/**
 * The keyword arm's SQL, parameterised on the tsquery expression. The query
 * text params are `$1..$n` (`queryParams`); every other param is appended after
 * them. With `rare` (indexes into `queryParams` and their weights), only chunks
 * holding one of those lexemes match, ordered by the summed weight of the ones
 * they hold before the rank score. With `matchSql`, that predicate picks the
 * rows while `tsquery` only ranks them.
 */
async function runKeywordQuery(
  engine: Engine,
  queryParams: readonly (string | readonly string[])[],
  tsquery: string,
  limit: number,
  opts: KeywordSearchOptions,
  rare?: ReadonlyArray<{ index: number; weight: number }>,
  matchSql?: string,
): Promise<KeywordRow[]> {
  // `undefined` is unscoped (operator, CLI, every pre-tenancy caller). An
  // EMPTY array is a caller granted nothing: the predicate still goes on and
  // `= ANY('{}')` matches no row. Collapsing the two — `opts.sourceIds ?? []`
  // plus a length check — handed the caller with no grant the whole brain.
  const sourceIds = opts.sourceIds;
  const vis = visibleBeforeFolderRules("d");
  // Join documents so the visibility filter (deleted/archived/quarantine)
  // applies — soft-deleted/quarantined docs must never be candidates.
  const params: unknown[] = [...queryParams];
  let sourceFilter = "";
  if (sourceIds !== undefined) {
    params.push(sourceIds);
    sourceFilter = ` AND d.source_id = ANY($${params.length}::text[])`;
  }
  const filterClauses = chunkFilterClauses(params, opts.filters);
  // Default hard-excludes (test fixtures / attachments / raw sidecars) are
  // pushed into the WHERE so noise never consumes LIMIT budget.
  const excludeClause = buildHardExcludeClauseSql("d.source_path");
  // Per-prefix authority factor folded into the ranking expression (LIMIT
  // shaping); '1.0' when disabled so the SQL shape stays uniform.
  const boostCase = opts.sourceBoost ? buildCurationBoostCaseSql("d.source_path") : "1.0";
  // The plain arm's SQL is unchanged when there is no rarity to rank by.
  let match = matchSql ?? `c.search_vector @@ ${tsquery}`;
  let rarityCol = "";
  let byRarity = "";
  let byPooledRarity = "";
  if (rare && rare.length > 0) {
    match = `c.search_vector @@ (${rare.map((t) => `memrain_keyword_query($${t.index + 1})`).join(" || ")})`;
    const rarity = rare.map((t) => {
      params.push(t.weight);
      return `CASE WHEN c.search_vector @@ memrain_keyword_query($${t.index + 1}) THEN $${params.length}::float8 ELSE 0 END`;
    }).join(" + ");
    rarityCol = `, (${rarity}) AS rarity`;
    byRarity = "rarity DESC, ";
    byPooledRarity = "bpp.rarity DESC, ";
  }
  params.push(limit);
  const limitParam = `$${params.length}`;
  // Per-page max-pool (opt-in): pool the full match set to the best chunk per
  // (source, document) BEFORE the LIMIT, so a page's top chunk can't be
  // truncated out by weaker chunks of OTHER pages filling the early slots. The
  // inner DISTINCT ON leads its ORDER BY with the collapse key (required), then
  // the tiebreak `score DESC, id` pins the surviving chunk deterministically;
  // the outer query re-ranks the pooled rows by score. Same matched set + WHERE
  // as the flat path — only the per-page collapse differs.
  const sql = rankedThenReadable((place) => opts.maxPool
    ? `SELECT bpp.id, bpp.document_id, bpp.score${place && `${rarityCol && ", bpp.rarity"}, bpp.source_id, bpp.source_path`} FROM (
         SELECT DISTINCT ON (COALESCE(d.source_id, 'default'), c.document_id)
                c.id AS id,
                c.document_id AS document_id,
                ts_rank_cd(c.search_vector, ${tsquery}) * ${boostCase} AS score${rarityCol}${place}
           FROM chunks c
           JOIN documents d ON d.id = c.document_id
          WHERE ${match}
            AND ${vis}${sourceFilter}${filterClauses}${excludeClause}
          ORDER BY COALESCE(d.source_id, 'default'), c.document_id,
                   ${byRarity}score DESC, c.id COLLATE "C" ASC
       ) bpp
       ORDER BY ${byPooledRarity}bpp.score DESC, bpp.id COLLATE "C" ASC`
    : `SELECT c.id, c.document_id,
              ts_rank_cd(c.search_vector, ${tsquery}) * ${boostCase} AS score${rarityCol}${place}
         FROM chunks c
       JOIN documents d ON d.id = c.document_id
       WHERE ${match}
         AND ${vis}${sourceFilter}${filterClauses}${excludeClause}
       ORDER BY ${byRarity}score DESC, c.id COLLATE "C" ASC`,
  "r.id, r.document_id, r.score", `${byRarity && "r.rarity DESC, "}r.score DESC, r.id COLLATE "C" ASC`, limitParam);
  const r = await engine.query<{ id: string; document_id: string; score: number | string }>(sql, params);
  return r.rows.map((row) => ({ id: row.id, documentId: row.document_id, score: Number(row.score) }));
}

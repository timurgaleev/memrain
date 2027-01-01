/**
 * Fact slots. A fact about a person may carry one slot, a (dimension, value)
 * pair from a closed vocabulary of single-valued dimensions: where they live,
 * who employs them, their role. Nothing closes a slot value in storage: every
 * reader derives each value's end at read time from the slot's chronology,
 * over the facts that reader may see, so a fact hidden from a reader never
 * ends one it can see, and re-extracting pages in any order yields the same
 * windows.
 */
import { memberLineageWhere } from "./member-isolation.ts";
import type { Engine } from "./engine/interface.ts";
import { normalizeDimension, valueHash } from "./chronicle/ontology.ts";
import { assertSqlAlias, factSourceEligibleSql } from "./quarantine.ts";
import { factRemoteEligibleSql } from "./fact-visibility.ts";
import { ownerOnlyLineageSql } from "./owner-only.ts";
import { factRankSql } from "./trust-tier.ts";
import { statesChange } from "./fact-change-words.ts";

/** The dimensions a fact may carry as a slot. Each holds one value at a time. */
export const SLOT_DIMENSIONS: ReadonlySet<string> = new Set(["location", "employer", "role"]);
export const MAX_SLOT_VALUE_CHARS = 80;

/**
 * Typed facts (MEMRAIN_FACT_TYPES=1, off by default): the wider vocabulary of
 * single-valued slots, for people and for companies, organizations and
 * projects. `lead` and `vendor` also take a `:scope` (`lead:ops`,
 * `vendor:cloud`) so different functions never end each other. Multi-valued
 * attributes (pricing, address, advisor, board, project, owner) stay out.
 */
export const FACT_TYPE_DIMENSIONS: ReadonlySet<string> = new Set([
  "location", "employer", "role",
  "team", "manager", "compensation", "status", "plan", "valuation", "budget",
  "lead", "vendor",
]);

/** Base dimensions that also accept an optional `:scope` suffix. */
export const SCOPED_SLOT_BASES: ReadonlySet<string> = new Set(["lead", "vendor"]);

/** A canonical scope after `base:` (lowercase ASCII identifier, 1..32 chars). */
export const SLOT_SCOPE_RE = /^[a-z0-9][a-z0-9_]{0,31}$/;

/** Dimension names mapped onto FACT_TYPE_DIMENSIONS. */
export const SLOT_DIMENSION_ALIASES: Readonly<Record<string, string>> = {
  hq: "location", headquarters: "location", head_office: "location",
  department: "team", division: "team", squad: "team", org_unit: "team",
  boss: "manager", supervisor: "manager", reports_to: "manager",
  salary: "compensation", pay: "compensation", comp: "compensation", wage: "compensation", stipend: "compensation",
  stage: "status", phase: "status", state: "status",
  tier: "plan", subscription: "plan", package: "plan",
  market_cap: "valuation",
  spending_limit: "budget", spend_cap: "budget", spending_cap: "budget",
  leader: "lead",
  supplier: "vendor", provider: "vendor", contractor: "vendor", service_provider: "vendor",
  primary_vendor: "vendor", main_vendor: "vendor",
};

/** Function and category aliases, so variant phrasings (operations, ops) share one slot. */
export const SLOT_SCOPE_ALIASES: Readonly<Record<string, string>> = {
  operations: "ops", operational: "ops",
  eng: "engineering", dev: "engineering", development: "engineering",
  prod: "product",
  sec: "security", infosec: "security",
  fin: "finance", accounting: "finance",
  mktg: "marketing",
  infrastructure: "infra",
  cloud_hosting: "cloud", hosting: "cloud",
  customer_support: "support", cs: "support",
  communications: "comms",
  people_ops: "hr", human_resources: "hr",
  shipping: "logistics", freight: "logistics",
  ux: "design",
};

/** Qualifiers that mean the entity's one overall lead or vendor, not a sub-function. */
const GENERIC_SLOT_SCOPES: ReadonlySet<string> = new Set([
  "primary", "main", "default", "overall", "general", "none", "null", "n_a",
  "lead", "leader", "vendor", "supplier", "provider", "contractor",
]);

/** Typed facts are on: the wider vocabulary at write time, the wider change cue at read time, the dedup veto, history. */
export function factTypesEnabled(env: string | undefined = process.env.MEMRAIN_FACT_TYPES): boolean {
  return env === "1";
}

/** The slot dimensions writes accept now. */
export function activeSlotDimensions(): ReadonlySet<string> {
  return factTypesEnabled() ? FACT_TYPE_DIMENSIONS : SLOT_DIMENSIONS;
}

/** The base of a flat or scoped dimension (`lead:ops` gives `lead`). */
export function slotBaseDimension(dimension: string): string {
  const colon = dimension.indexOf(":");
  return colon >= 0 ? dimension.slice(0, colon) : dimension;
}

/** Whether `dimension` is a typed slot dimension: a member of FACT_TYPE_DIMENSIONS or `base:scope` for a scoped base. */
export function isSlotDimension(dimension: string | null | undefined): boolean {
  if (!dimension) return false;
  if (FACT_TYPE_DIMENSIONS.has(dimension)) return true;
  const colon = dimension.indexOf(":");
  if (colon <= 0) return false;
  return SCOPED_SLOT_BASES.has(dimension.slice(0, colon)) && SLOT_SCOPE_RE.test(dimension.slice(colon + 1));
}

/**
 * A raw scope for `lead` or `vendor`: "" when absent or generic (the entity's
 * one overall slot), a canonical identifier, or null when malformed (callers
 * keep no slot rather than collapse two functions into one).
 */
export function normalizeSlotScope(rawScope: unknown, base: string): string | null {
  if (rawScope == null) return "";
  if (typeof rawScope !== "string") return null;
  // eslint-disable-next-line regexp/no-super-linear-move -- at most 64 characters
  let cleaned = rawScope.slice(0, 64).trim().toLowerCase().replace(/[\s-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleaned) return "";
  if (base === "lead") cleaned = cleaned.replace(/^head_of_/, "").replace(/_(?:lead|leader|head|owner)$/, "");
  else if (base === "vendor") cleaned = cleaned.replace(/_(?:vendor|supplier|provider|contractor)$/, "");
  // eslint-disable-next-line regexp/no-super-linear-move -- at most 64 characters
  cleaned = cleaned.replace(/^_+|_+$/g, "");
  if (!cleaned || GENERIC_SLOT_SCOPES.has(cleaned)) return "";
  const aliased = SLOT_SCOPE_ALIASES[cleaned] ?? cleaned;
  return SLOT_SCOPE_RE.test(aliased) ? aliased : null;
}

function matchCompoundScopedDimension(normalized: string): { base: string; scope: string } | null {
  const headOf = /^head_of_([a-z0-9_]+)$/.exec(normalized);
  if (headOf) return { base: "lead", scope: headOf[1]! };
  const leadSuffix = /^([a-z0-9_]+)_(?:lead|leader)$/.exec(normalized);
  if (leadSuffix) return { base: "lead", scope: leadSuffix[1]! };
  const vendorSuffix = /^([a-z0-9_]+)_(?:vendor|supplier|provider|contractor)$/.exec(normalized);
  if (vendorSuffix) return { base: "vendor", scope: vendorSuffix[1]! };
  return null;
}

/**
 * The slot a fact keeps, or null: a dimension outside the vocabulary, an empty
 * or over-long value, or no entity. With typed facts on it also takes aliases
 * (`hq` gives `location`), inline scopes (`lead:operations` gives `lead:ops`),
 * compound names (`ops_lead`, `cloud_vendor`) or a separate `scope`, and
 * refuses a malformed scope. Idempotent on its own output.
 */
export function normalizeSlot(dimension: unknown, value: unknown, entity: string | null | undefined, scope?: unknown): { dimension: string; value: string } | null {
  if (!entity || typeof dimension !== "string" || typeof value !== "string") return null;
  const v = value.trim();
  if (!factTypesEnabled()) {
    const d = normalizeDimension(dimension);
    return SLOT_DIMENSIONS.has(d) && v && v.length <= MAX_SLOT_VALUE_CHARS ? { dimension: d, value: v } : null;
  }
  return normalizeTypedSlot(dimension, v, scope);
}

/** normalizeSlot under the typed vocabulary, whatever the setting (the preview classifies with it). */
export function normalizeTypedSlot(dimension: string, v: string, scope?: unknown): { dimension: string; value: string } | null {
  if (!v || v.length > MAX_SLOT_VALUE_CHARS) return null;
  const trimmedDim = dimension.trim();
  const colon = trimmedDim.indexOf(":");
  if (colon >= 0 && (trimmedDim.includes(":", colon + 1) || !trimmedDim.slice(colon + 1).trim())) return null;
  const rawBase = colon >= 0 ? trimmedDim.slice(0, colon) : trimmedDim;
  let rawScope: unknown = colon >= 0 ? trimmedDim.slice(colon + 1) : scope;
  const normBase = normalizeDimension(rawBase);
  let base = SLOT_DIMENSION_ALIASES[normBase] ?? normBase;
  if (colon < 0 && !FACT_TYPE_DIMENSIONS.has(base)) {
    const compound = matchCompoundScopedDimension(normBase);
    if (compound) {
      base = compound.base;
      if (rawScope == null || (typeof rawScope === "string" && !rawScope.trim())) rawScope = compound.scope;
    }
  }
  if (!FACT_TYPE_DIMENSIONS.has(base)) return null;
  if (!SCOPED_SLOT_BASES.has(base)) return colon >= 0 ? null : { dimension: base, value: v };
  const normScope = normalizeSlotScope(rawScope, base);
  if (normScope === null) return null;
  return { dimension: normScope ? `${base}:${normScope}` : base, value: v };
}

export function slotValueHash(value: string): string {
  return valueHash(value);
}

/**
 * The change cue in German and Russian. `\b` is ASCII-only, so words are
 * bounded by letters of any script. Left out because they also open plain
 * statements: "wurde" alone (born, founded), "kündigte ... an" (announced),
 * "früher" / "ранее" alone (earlier), "перешли" (also "forward this"), "стали" (also "of steel").
 */
const CHANGE_CUE_DE_RU = String.raw`(?<![\p{L}\p{N}])(?:`
  + String.raw`umgezogen|nach\s+(?:[\p{L}-]+\s+){1,3}gezogen|(?:zog|zieht)\s+(?:\S+\s+){0,6}?(?:nach|um)|gewechselt|wechselte|wechselt\s+(?:zu|zur|zum|nach|in)|verlie(?:ß|ss)|hat\s+(?:\S+\s+){1,5}?verlassen`
  + String.raw`|gekündigt|kündigte\s+bei|befördert|ernannt|berufen|zurückgetreten|trat\s+(?:\S+\s+){0,4}?zurück|in\s+(?:den\s+)?(?:Ruhestand|Rente)|pensioniert|übernahm|wurde\s+(?:zum|zur)`
  + String.raw`|(?:arbeitet|wohnt|lebt|sitzt|leitet|führt|ist)\s+(?:jetzt|nun|inzwischen|mittlerweile)|(?:jetzt|nun|inzwischen|mittlerweile)\s+(?:in|bei|als)|nicht\s+mehr|ehemals|(?:arbeitete|wohnte|lebte|war)\s+früher|früher\s+(?:in|bei|als)`
  + String.raw`|переехал[аи]?|перебрал(?:ся|ась|ись)|переш(?:[её]л|ла)|уш(?:[её]л|ла)|покинул[аи]?|уволил(?:ся|ась)|уволен[аы]?|устроил(?:ся|ась)|присоединил(?:ся|ась)|сменил[аи]?|повы(?:шен[аы]?|сили)|назнач(?:ен[аы]?|или)`
  + String.raw`|стала?|возглавил[аи]?|начал[аи]?\s+работать|выш(?:ел|ла)\s+на\s+пенсию|теперь|больше\s+не|(?:раньше|ранее|прежде)\s+(?:жил|работал|был)[аи]?`
  + String.raw`)(?![\p{L}\p{N}])`;

/** Across source pages, a newer value ends the one before it only when its fact states the change in plain English, German or Russian. */
export const CHANGE_CUE = new RegExp(String.raw`\b(?:moved|relocated|left|quit|joined|switched|transferred|promoted|resigned|retired|now (?:works|lives|is based|based)|started (?:at|as|working)|took over|stepped down|became|no longer|used to|formerly)\b|${CHANGE_CUE_DE_RU}`, "iu");

/**
 * The change cue under typed facts: also self-corrections ("correction: …",
 * "scratch that", "is not in X, but in Y") and the verbs of the wider slots
 * (reports to, upgraded, raised, appointed, migrated, …).
 */
const TYPED_CHANGE_CUE_PARTS: readonly string[] = [
  CHANGE_CUE_DE_RU,
  String.raw`(?:^|[.!?\n]\s*)correction\s*[:—–-]`,
  String.raw`\bcorrected\s*[:—–-]`,
  String.raw`(?:^|[.!?;:—–,]\s+|\s[-–—]\s+|\bactually\s*[,;—–-]?\s+)scratch\s+(?:that|the\s+(?:earlier|previous|prior|old|last))\b`,
  String.raw`(?:^|[.!?;:—–,]\s+|\s[-–—]\s+|\bactually\s*[,;—–-]?\s+)scratch\s+(?:[^.!?\n;]|\.(?=[\d,\p{L}])|(?<=\b(?-i:\p{Lu}\p{Ll}{0,3}))\.(?=\s+(?-i:\p{Lu}))){1,100}(?:,\s*|[—–;\-]\s*)(?:that\s+was\s+)?(?:my\s+(?:mistake|bad|error)|i\s+(?:misspoke|(?:got|had)\s+(?:that|it)\s+wrong|mixed\s+(?:that|it)\s+up)|that\s+was\s+(?:wrong|incorrect|an?\s+error))\b`,
  String.raw`\bactually\s*[,;—–-]\s*(?-i:scratch)\s+(?:[$€£¥]\s*\d[\d,./\p{L}]*|(?-i:\p{Lu}[\p{L}\p{N}'’.-]+)(?:\s+(?:of|the|and|&|for|in|at|on|(?-i:\p{Lu}[\p{L}\p{N}'’.-]+))){0,4})\s*;`,
  String.raw`(?<!\b(?:which|that)\s+)\b(?:is|are|was|were)\s+not(?!\s+(?:only|just|merely|simply|sure|yet)\b)\s+[^.!?\n,]{0,30}\b(in|at|on|from|with|as)\s+[^.!?\n,]{1,25},\s*but\s+\1\s+[\p{L}\p{N}$]`,
  String.raw`(?<!\b(?:which|that)\s+)\b(?:is|are|was|were)\s+not(?!\s+(?:only|just|merely|simply|sure|yet)\b)\s+the\s+[^.!?\n,]{1,30},\s*but\s+(?!also\b)the\s+[\p{L}\p{N}$'’.-]+(?:\s+[\p{L}\p{N}$'’.-]+){0,3}\s*(?:[.!?;—–-]|$)`,
  String.raw`\b(?:moved|relocated|left|quit|joined|switched|swapped|transferred|transitioned|promoted|resigned|retired|succeeded|(?:is|are|was|were)\s+now\s+(?:based|headquartered|located|living|working|leading|managing|running|heading|overseeing|using|at|in|the|a|an|chief|vp|head|director|ceo|cto|coo|cfo|president|principal|staff|senior|lead)|now (?:works|lives|is based|based|is headquartered|headquartered|leads|manages|runs|heads|owns|oversees|operates|earns|charges|costs|uses|relies on|contracts with|has|is)|started (?:at|as|working|leading|managing|using|running|heading|overseeing|(?:a|an|the|his|her|their|its)\s+(?:(?:new|acting|interim)\s+)?(?:[\p{L}\p{N}&/'-]+\s+){0,2}(?:job(?!\s+(?:search|hunt|hunting|board|fair|posting|listing|description|market|interview|offer|application)\b)|role|position|career|stint|tenure))|took over|(?:took on|stepped into)\s+(?:the|a|an|her|his|their|its)\s+(?:(?!\b(?:in|at|for|with|on)\b)[\p{L}\p{N}&/'-]+\s+){0,5}(?:role|position|title|job|post|lead(?:ership)?|seat)|stepped down|handed (?:off|over)|(?:was|were|been) named|became|no longer|used to|formerly|changed|updated|revised|adjusted|shifted|increased|raised|decreased|reduced|lowered|upgraded|downgraded|extended|shortened|replaced|appointed|reassigned|migrated|graduated|not(?!\s+(?:only|just|merely|simply)\b)\s+[^.!?\n]{1,60}(?:[.!?;—–-]\s*|\s*,\s*)(?:in\s+fact|actually|rather|instead|but\s+(?:actually|rather|instead|in\s+fact))|(?:(?:going\s+forward|from\s+now\s+on)[^.!?\n]{0,60}|(?:adopted|chose|chosen|selected|picked|opted\s+for|settled\s+on|pivoted\s+to)\s+[^.!?\n]{1,50})(?:instead\s+of|rather\s+than)|(?:was|were|been|is|are)\s+corrected|corrected\s+(?:to|from))\b`,
];
/** Characters of a fact the change cue reads: the typed cue is quadratic in the worst case, so its input stays bounded. */
export const CUE_TEXT_CHARS = 1000;
// eslint-disable-next-line regexp/no-super-linear-backtracking, regexp/no-super-linear-move, regexp/no-useless-non-capturing-group, regexp/no-dupe-disjunctions, regexp/no-useless-assertions -- input capped at CUE_TEXT_CHARS (tests/fact_types.test.ts times the worst case)
export const TYPED_CHANGE_CUE = new RegExp(`(?:${TYPED_CHANGE_CUE_PARTS.join("|")})`, "iu");

/** The change cue readers use now. */
export function activeChangeCue(): RegExp {
  return factTypesEnabled() ? TYPED_CHANGE_CUE : CHANGE_CUE;
}

export interface SlotRow {
  id: number; source_id: string; entity_slug: string; dimension: string; value_hash: string;
  valid_from: Date | string; source_markdown_slug: string | null; fact: string;
  /** The slot value as stored, when the reader asked for it (slot history). */
  value?: string | null;
  /** Effective trust rank (core/trust-tier.ts); absent means unknown and is not compared. */
  trust_rank?: number;
}

export interface SlotEnd { at: Date; by: number }

/**
 * Derived ends by fact id. Rows of one (source, entity, dimension) are walked
 * in valid_from order; consecutive rows of one value are one stint (a
 * restatement continues it). A stint ends where the next distinct value starts
 * when that value's first row is on a page one of the stint's rows came from,
 * or its fact states the change (CHANGE_CUE, read in context by statesChange),
 * and only when it starts later than the stint.
 * A value less trusted than a row of the stint never ends it: replacing a more
 * trusted value is the owner's decision (core/trust-proposals.ts); such a stint
 * is compared with each later value until one ends it or no longer can.
 * Callers pass only rows the reader may see. `cue` is the change cue (activeChangeCue by default).
 */
export function deriveSlotEnds(rows: readonly SlotRow[], cue: RegExp = activeChangeCue()): Map<number, SlotEnd> {
  const ends = new Map<number, SlotEnd>();
  const groups = new Map<string, SlotRow[]>();
  for (const r of rows) {
    const key = [r.source_id, r.entity_slug, r.dimension].join("\u0000");
    const group = groups.get(key);
    if (group) group.push(r);
    else groups.set(key, [r]);
  }
  const time = (r: SlotRow) => new Date(r.valid_from).getTime();
  for (const group of groups.values()) {
    group.sort((a, b) => time(a) - time(b) || a.value_hash.localeCompare(b.value_hash) || Number(a.id) - Number(b.id));
    const stints: SlotRow[][] = [];
    for (const r of group) {
      const last = stints.at(-1);
      if (last && last[0]!.value_hash === r.value_hash) last.push(r);
      else stints.push([r]);
    }
    // A stint kept open only because a less trusted value followed it stays a
    // target for every later value: that value was never accepted, so a later
    // value the stint does not outrank still ends it.
    let carried: SlotRow[][] = [];
    for (let i = 0; i + 1 < stints.length; i++) {
      const next = stints[i + 1]![0]!;
      const targets = [...carried, stints[i]!];
      carried = [];
      for (const stint of targets) {
        // Its own value restated: still open, and still ended by the next change.
        if (stint[0]!.value_hash === next.value_hash) { carried.push(stint); continue; }
        const verdict = slotEndVerdict(stint, next, time, cue);
        if (verdict === "end") for (const r of stint) ends.set(Number(r.id), { at: new Date(next.valid_from), by: Number(next.id) });
        else if (verdict === "less-trusted") carried.push(stint);
      }
    }
  }
  return ends;
}

function slotEndVerdict(stint: readonly SlotRow[], next: SlotRow, time: (r: SlotRow) => number, cue: RegExp): "end" | "keep" | "less-trusted" {
  if (time(next) <= time(stint[0]!)) return "keep";
  const samePage = next.source_markdown_slug != null && stint.some((r) => r.source_markdown_slug === next.source_markdown_slug);
  if (!samePage && !statesChange(cue === CHANGE_CUE ? next.fact : next.fact.slice(0, CUE_TEXT_CHARS), cue, next)) return "keep";
  if (next.trust_rank !== undefined && stint.some((r) => r.trust_rank !== undefined && r.trust_rank > next.trust_rank!)) return "less-trusted";
  return "end";
}

/** The read policy of the reader asking: the same predicates its own fact read applies. */
export interface SlotReadScope {
  sourceIds?: readonly string[];
  /** Visibilities the reader may see; omitted or empty → all. */
  visibility?: readonly string[];
  /** A remote read: no diary-derived fact, none from an owner-only source. */
  excludeDiary?: boolean;
  /** A remote read that already fences diaries elsewhere: no fact from an owner-only source. */
  excludeOwnerOnly?: boolean;
  /** Read the slots as the brain knew them at this instant (ISO). */
  knownAsOf?: string;
}

/**
 * Live at the known-as-of instant in parameter `n` (over an unaliased
 * entity_facts): not retired then, or retired later by a replacement. Erased
 * stays erased: a row forgotten or purged is never read back, and neither is
 * a replaced copy of a claim that was later withdrawn or of a purged page.
 * `::text` first: the Postgres driver reads a bare timestamptz parameter with
 * `new Date(x)`, which throws on `-infinity`.
 */
export function knownAsOfLiveSql(n: number, alias = "entity_facts"): string {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("invalid parameter index");
  assertSqlAlias(alias);
  const a = alias;
  return `(${a}.forgotten_at IS NULL OR (${a}.forgotten_at > $${n}::text::timestamptz AND ${a}.forgotten_cause = 'supersede'
      AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w
                       WHERE w.source_id = ${a}.source_id AND w.visibility = ${a}.visibility
                         AND w.entity_slug = ${a}.entity_slug AND w.claim_key = memrain_fact_claim_key(${a}.fact))
      AND NOT EXISTS (SELECT 1 FROM fact_purge_receipts pr
                       WHERE pr.source_id = ${a}.source_id
                         AND pr.page_slug = COALESCE(${a}.source_markdown_slug, ${a}.source_slug))))`;
}

/** A slot row's effective trust rank, over the unaliased entity_facts. */
const SLOT_RANK_SQL = factRankSql("entity_facts", "tt_p.slug IN (entity_facts.source_slug, entity_facts.source_markdown_slug)");

/** The date a slot value starts: its valid_from, else the day it was first written. */
const SLOT_START_SQL = "COALESCE(valid_from, first_written_at::date, written_at::date)";

/** Every slot row of the given entities the reader may see. */
export async function readSlotRows(engine: Engine, scope: SlotReadScope, keys: ReadonlyArray<{ source_id: string; entity_slug: string }>): Promise<SlotRow[]> {
  const params: unknown[] = [keys.map((k) => k.source_id), keys.map((k) => k.entity_slug)];
  const where = [
    "slot_dimension IS NOT NULL", "slot_value_hash IS NOT NULL", "dimension IS NULL", factSourceEligibleSql(),
    "(source_id, entity_slug) IN (SELECT * FROM unnest($1::text[], $2::text[]))",
  ];
  if (scope.knownAsOf !== undefined) {
    params.push(scope.knownAsOf);
    where.push(`COALESCE(first_written_at, written_at) <= $${params.length}::timestamptz`, knownAsOfLiveSql(params.length));
  } else {
    where.push("forgotten_at IS NULL");
  }
  if (scope.sourceIds !== undefined) {
    params.push([...scope.sourceIds]);
    where.push(`source_id = ANY($${params.length}::text[])`);
  }
  if (scope.visibility && scope.visibility.length > 0) {
    params.push([...scope.visibility]);
    where.push(`visibility = ANY($${params.length}::text[])`);
  }
  if (scope.excludeDiary) where.push(factRemoteEligibleSql());
  else if (scope.excludeOwnerOnly) where.push(ownerOnlyLineageSql("fact", "entity_facts.id"));
  const lineage = memberLineageWhere("fact", "entity_facts.id");
  if (lineage !== null) where.push(lineage);
  // scope: upstream keyed by the reader's own (source_id, entity_slug) pairs, plus its source grant when it has one.
  const r = await engine.query<SlotRow>(
    `SELECT id, source_id, entity_slug, slot_dimension AS dimension, slot_value_hash AS value_hash,
            ${SLOT_START_SQL}::text AS valid_from, COALESCE(source_markdown_slug, source_slug) AS source_markdown_slug, fact, slot_value AS value,
            (${SLOT_RANK_SQL})::int AS trust_rank
       FROM entity_facts WHERE ${where.join(" AND ")}
      ORDER BY ${SLOT_START_SQL}, id`,
    params,
  );
  return r.rows.map((row) => ({ ...row, id: Number(row.id), trust_rank: Number(row.trust_rank) }));
}

/**
 * Read-time slot ends for one reader's rows. One read of the slot rows of the
 * rows' entities under the reader's own scope. A row with a stored
 * valid_until keeps it. A row a derived end has passed (as of now, or as of
 * `knownAsOf`) is dropped when `activeOnly`, otherwise returned with
 * `valid_until` set to its end (a future end is kept and shown). Rows without a slot cost no read.
 */
export async function applySlotEnds<T extends { id: number; source_id: string; entity_slug: string; valid_until?: string | null; slot_dimension?: string | null }>(
  engine: Engine, scope: SlotReadScope, rows: T[], opts: { activeOnly: boolean },
): Promise<{ rows: Array<T & { slot_end?: SlotEnd }>; dropped: number }> {
  const keys = new Map(rows.filter((r) => r.slot_dimension).map((r) => [`${r.source_id}\u0000${r.entity_slug}`, { source_id: r.source_id, entity_slug: r.entity_slug }]));
  if (keys.size === 0) return { rows, dropped: 0 };
  const ends = deriveSlotEnds(await readSlotRows(engine, scope, [...keys.values()]));
  if (ends.size === 0) return { rows, dropped: 0 };
  const now = scope.knownAsOf !== undefined ? new Date(scope.knownAsOf).getTime() : Date.now();
  let dropped = 0;
  const out = rows.flatMap((r) => {
    const end = r.valid_until ? undefined : ends.get(Number(r.id));
    if (!end) return [r];
    if (opts.activeOnly && end.at.getTime() <= now) { dropped++; return []; }
    return [{ ...r, valid_until: end.at.toISOString().slice(0, 10), slot_end: end }];
  });
  return { rows: out, dropped };
}

// shortcut: a read stops at this many times its first limit, and not before this many rows, so a slot with thousands of ended values may answer short; page the ranking when that is seen.
const SLOT_READ_FACTOR = 64;
const SLOT_READ_FLOOR = 2_000;

/**
 * At least `need` rows of a ranked read after applySlotEnds, or all there are.
 * `read(limit)` returns the first `limit` rows of the ranking; it is asked for
 * twice as many until enough are current, so ended values do not shorten an answer.
 */
export async function readWithSlotEnds<T extends { id: number; source_id: string; entity_slug: string; valid_until?: string | null; slot_dimension?: string | null }>(
  engine: Engine, scope: SlotReadScope, read: (limit: number) => Promise<T[]>, opts: { need: number; first: number; activeOnly: boolean },
): Promise<Array<T & { slot_end?: SlotEnd }>> {
  for (let limit = opts.first; ; limit *= 2) {
    const rows = await read(limit);
    const current = (await applySlotEnds(engine, scope, rows, { activeOnly: opts.activeOnly })).rows;
    if (current.length >= opts.need || rows.length < limit || limit >= Math.max(opts.first * SLOT_READ_FACTOR, SLOT_READ_FLOOR)) return current;
  }
}

/** One value an entity held in a slot, from when to when (null: still held). */
export interface SlotStint { value: string; from: string; until: string | null; ended_by: number | null; fact_ids: number[] }

/** Every value one entity held in one slot, oldest first: "who led X before". */
export interface SlotHistory { source_id: string; entity_slug: string; dimension: string; stints: SlotStint[] }

/**
 * The slot histories in `rows` (already the reader's own rows), oldest stint
 * first, with each stint's end as deriveSlotEnds sets it. Consecutive rows of
 * one value are one stint. Only slots that changed at least once are kept: a
 * single value has no "before".
 */
export function buildSlotHistory(rows: readonly SlotRow[], ends: ReadonlyMap<number, SlotEnd>): SlotHistory[] {
  const groups = new Map<string, SlotRow[]>();
  for (const r of rows) {
    const key = [r.source_id, r.entity_slug, r.dimension].join("\u0000");
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const time = (r: SlotRow) => new Date(r.valid_from).getTime();
  const day = (d: Date | string) => new Date(d).toISOString().slice(0, 10);
  const out: SlotHistory[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) => time(a) - time(b) || a.value_hash.localeCompare(b.value_hash) || Number(a.id) - Number(b.id));
    const stints: SlotStint[] = [];
    let lastHash: string | null = null;
    for (const r of group) {
      const end = ends.get(Number(r.id));
      const last = stints.at(-1);
      if (last && lastHash === r.value_hash) {
        last.fact_ids.push(Number(r.id));
        if (end && last.until === null) { last.until = day(end.at); last.ended_by = end.by; }
        continue;
      }
      stints.push({ value: r.value ?? "", from: day(r.valid_from), until: end ? day(end.at) : null, ended_by: end?.by ?? null, fact_ids: [Number(r.id)] });
      lastHash = r.value_hash;
    }
    if (stints.length > 1) out.push({ source_id: group[0]!.source_id, entity_slug: group[0]!.entity_slug, dimension: group[0]!.dimension, stints });
  }
  return out.sort((a, b) => a.source_id.localeCompare(b.source_id) || a.entity_slug.localeCompare(b.entity_slug) || a.dimension.localeCompare(b.dimension));
}

/** The slot histories of the given entities, read under the reader's own scope. */
export async function readSlotHistory(engine: Engine, scope: SlotReadScope, keys: ReadonlyArray<{ source_id: string; entity_slug: string }>): Promise<SlotHistory[]> {
  if (keys.length === 0) return [];
  const rows = await readSlotRows(engine, scope, keys);
  return buildSlotHistory(rows, deriveSlotEnds(rows));
}

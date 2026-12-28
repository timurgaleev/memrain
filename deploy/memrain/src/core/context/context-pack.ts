/**
 * Context pack — a budgeted "what matters now" bundle for the start of a turn.
 *
 *   explicit slugs ─┐
 *                   ├─> standing entities (dedupe, cap 8) ─> entity cards
 *   window text ────┘   (volunteer resolver, default gate)   (facts + recent)
 *
 *   top decayed facts across the grant, minus facts already on a card;
 *   with MEMRAIN_CONTEXT_FRESH_HEAD=1 the first quarter of those slots goes to
 *   the newest facts (outside content excluded), kept first so a tight budget
 *   trims older facts before what just happened
 *
 *   each card also lists up to 8 newer pages that link to the entity
 *   (newer-mentions.ts); they are the first thing a tight budget trims
 *
 *   token budget: cards first, then facts; the pack says what it dropped
 *
 * Stateless, read-only, zero-LLM. Every read underneath is already
 * tenant-scoped (entityRecall, listFacts, resolveEntitiesToPointers take the
 * caller's sourceIds and the visibility floor), so this module only composes
 * and trims. A slug that is malformed, missing, out of grant, a soft-stub or
 * fenced produces no card and no other trace — all five look the same, so the
 * pack cannot be used to probe whether a slug exists.
 */

import { contextFactText, factProvenance } from "./fact-provenance.ts";
import { gatherDiagnostics, type GatherFailure, type OnGatherFailure } from "../gather-degraded.ts";
import type { Storage } from "../storage.ts";
import { entityRecall, listFacts, type FactRow } from "../facts.ts";
import { getPage, getPageExact, validateSlug, type PageRow } from "../pages.ts";
import { readQuarantineVerdicts } from "../quarantine.ts";
import { estTokens } from "../search/token-budget.ts";
import { closedPageSlugs } from "../owner-only.ts";
import { writerRestricted } from "../member-isolation.ts";
import { resolveEntitiesToPointers, windowCandidates } from "./reflex.ts";
import { parseWindow, VOLUNTEER_DEFAULT_MIN_CONFIDENCE } from "./volunteer.ts";
import { newerMentionsEnabled, readNewerMentions } from "./newer-mentions.ts";
import { frameExternal, readExternalTrust, readTrustTiers, type ExternalTrust } from "../trust-frame.ts";
import { meetsMinTrust, type TrustTier } from "../trust-tier.ts";
import { contestedWith } from "../typed-conflicts.ts";
import { bodyWithoutTimeline } from "../timeline-body.ts";

export const CONTEXT_PACK_DEFAULT_ENTITIES = 5;
export const CONTEXT_PACK_MAX_ENTITIES = 8;
export const CONTEXT_PACK_DEFAULT_FACTS = 10;
export const CONTEXT_PACK_MAX_FACTS = 25;
export const CONTEXT_PACK_DEFAULT_BUDGET = 1500;
export const CONTEXT_PACK_MIN_BUDGET = 200;
export const CONTEXT_PACK_MAX_BUDGET = 8000;
export const CONTEXT_PACK_CARD_FACTS = 5;
export const CONTEXT_PACK_CARD_EVENTS = 3;
/** listFacts' own row cap; the fenced over-fetch never asks for more. */
const FACT_FETCH_CAP = 1000;
/** Share of the fact slots the fresh head protects (rounded up). */
export const FRESH_HEAD_RATIO = 0.25;

/** MEMRAIN_CONTEXT_FRESH_HEAD: off by default, `=1` on. */
export function freshHeadEnabled(env: string | undefined = process.env.MEMRAIN_CONTEXT_FRESH_HEAD): boolean {
  return env?.trim() === "1";
}

export interface PackCardFact extends ExternalTrust {
  id: number;
  fact?: string;
  confidence: number;
  contested_with?: number[];
}

export interface PackCardEvent extends ExternalTrust {
  date: string;
  event?: string;
}

/** A page dated after the entity's own that links to it. Redacted: date only. */
export interface PackCardNewer extends ExternalTrust {
  date: string;
  slug?: string;
  title?: string | null;
}

export interface PackCard extends ExternalTrust {
  slug: string;
  title: string | null;
  type: string | null;
  facts: PackCardFact[];
  recent: PackCardEvent[];
  /** Present only when something newer links to the entity. */
  newer?: PackCardNewer[];
}

export interface PackFact extends ExternalTrust {
  id: number;
  entity_slug: string;
  fact?: string;
  confidence: number;
  contested_with?: number[];
}

export interface ContextPackBudget {
  token_budget: number;
  used_tokens: number;
  cards_dropped: number;
  facts_dropped: number;
  card_facts_dropped: number;
  card_events_dropped: number;
  card_newer_dropped: number;
}

/** An operator-pinned page whose text rides at the top of every pack. */
export interface PackCorePage extends ExternalTrust {
  slug: string;
  title: string | null;
  text: string;
}

export interface PackCore {
  pages: PackCorePage[];
  /** Some page text was cut, by the character cap or the token budget. */
  truncated: boolean;
}

export interface ContextPack {
  gather_degraded?: GatherFailure[];
  /** Present only when core pages are configured and the caller may see one. */
  core?: PackCore;
  cards: PackCard[];
  facts: PackFact[];
  budget: ContextPackBudget;
}

export interface ContextPackOpts {
  onDegraded?: OnGatherFailure;
  slugs?: readonly unknown[];
  window?: string;
  maxEntities?: number;
  factsLimit?: number;
  tokenBudget?: number;
  /** Tenant read scope. Omitted -> operator (whole brain); `[]` -> nothing. */
  sourceIds?: string[];
  /** Visibility floor (a remote caller passes ['world']). */
  visibility?: string[];
  /** Confidence decay for the fact reads (off on public ingress). */
  decay?: boolean;
  /** Strip free-text fact/event bodies (public-ingress shape). */
  redact?: boolean;
  /** Untrusted caller: diary entities (slug prefix at least) are left out of the pack. */
  remote?: boolean;
  /** True when the caller must not see this entity (the diary fence). */
  fenced?: (slug: string) => Promise<boolean>;
  /** Leave out pages, facts and events below this trust tier. Unset keeps every tier. */
  minTrust?: TrustTier;
}

type TierMap<K> = ReadonlyMap<K, TrustTier> | undefined;

/** Under min_trust a row the tier lookup cannot see is left out, never kept. */
function keptAt<K>(minTrust: TrustTier | undefined, tiers: TierMap<K>, key: K): boolean {
  if (minTrust === undefined) return true;
  const tier = tiers?.get(key);
  return tier !== undefined && meetsMinTrust(tier, minTrust);
}

const belowOwner = <K>(tiers: TierMap<K>, key: K): boolean => {
  const tier = tiers?.get(key);
  return tier !== undefined && tier !== "owner";
};

function clampInt(v: unknown, def: number, min: number, max: number): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return def;
  return Math.min(max, Math.max(min, Math.floor(v)));
}

/** What one unit costs inside the serialized pack, its separator included. */
const unitCost = (unit: unknown): number => estTokens(`${JSON.stringify(unit)},`);
const PACK_OVERHEAD = estTokens(JSON.stringify({ cards: [], facts: [] }));

function isDiarySlug(slug: string): boolean {
  return slug.startsWith("life/diary/");
}

/**
 * One fence predicate for every section of the pack, memoised per slug. Without
 * an explicit `fenced`, a remote caller gets the slug-prefix check and every
 * caller the page test page_get applies: the owner's key is not remote, yet
 * folder rules and other members' private sources close pages to it too.
 */
function fenceOf(
  storage: Storage,
  opts: Pick<ContextPackOpts, "remote" | "fenced" | "sourceIds">,
): ((slug: string) => Promise<boolean>) | null {
  const remote = opts.remote === true;
  if (!opts.fenced && !remote && !writerRestricted()) return null;
  const fenced = opts.fenced ?? (async (slug: string) => {
    if (remote && isDiarySlug(slug)) return true;
    const page = await getPage(storage, slug, opts.sourceIds);
    return page !== null && (await closedPageSlugs(storage.engine(), [page.slug], remote)).has(page.slug);
  });
  const seen = new Map<string, Promise<boolean>>();
  return (slug) => {
    let v = seen.get(slug);
    if (!v) {
      v = fenced(slug);
      seen.set(slug, v);
    }
    return v;
  };
}

function toDate(v: unknown): string {
  const d = v instanceof Date ? v : new Date(String(v));
  return Number.isNaN(d.getTime()) ? String(v).slice(0, 10) : d.toISOString().slice(0, 10);
}

function validSlug(s: unknown): s is string {
  if (typeof s !== "string") return false;
  try {
    validateSlug(s);
    return true;
  } catch {
    return false;
  }
}

async function windowEntities(
  storage: Storage,
  window: string | undefined,
  room: number,
  sourceIds: string[] | undefined,
  onDegraded?: OnGatherFailure,
  remote?: boolean,
): Promise<string[]> {
  if (room <= 0 || typeof window !== "string" || !window.trim()) return [];
  const candidates = await windowCandidates(storage, parseWindow(window), { sourceIds, onDegraded, remote });
  if (!candidates.length) return [];
  const pointers = await resolveEntitiesToPointers(storage, candidates, {
    maxPointers: CONTEXT_PACK_MAX_ENTITIES * 2,
    onDegraded,
    remote,
    ...(sourceIds !== undefined ? { sourceIds } : {}),
  });
  return pointers
    .filter((p) => p.confidence >= VOLUNTEER_DEFAULT_MIN_CONFIDENCE)
    .map((p) => p.slug);
}

/** Explicit slugs first, then window-resolved ones, deduped and capped. */
export async function selectPackEntities(
  storage: Storage,
  opts: Pick<ContextPackOpts, "slugs" | "window" | "maxEntities" | "sourceIds" | "onDegraded" | "minTrust" | "remote">,
  isFenced: ((slug: string) => Promise<boolean>) | null = null,
): Promise<string[]> {
  const max = clampInt(opts.maxEntities, CONTEXT_PACK_DEFAULT_ENTITIES, 1, CONTEXT_PACK_MAX_ENTITIES);
  const out: string[] = [];
  const seen = new Set<string>();
  const take = (s: string) => {
    if (out.length < max && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  };
  for (const s of opts.slugs ?? []) if (validSlug(s)) take(s);
  // A missing explicit slug takes a slot too, so fencing it later reveals
  // nothing. A window name that matches nothing never resolves, though, so a
  // fenced window match must not take a slot either.
  const fromWindow = await windowEntities(storage, opts.window, max - out.length, opts.sourceIds, opts.onDegraded, opts.remote);
  // Like a fenced match, a window match below min_trust never gets a card, so
  // it must not take a slot either. An explicit slug keeps its slot (above).
  const windowTiers = opts.minTrust === undefined || fromWindow.length === 0 ? undefined
    : (await readTrustTiers(storage.engine(), { pages: fromWindow }, opts.sourceIds)).pages;
  for (const s of fromWindow) {
    if (out.length >= max) break;
    if (isFenced && (await isFenced(s))) continue;
    if (!keptAt(opts.minTrust, windowTiers, s)) continue;
    take(s);
  }
  return out;
}

/** The operator's own claims first; assistant claims after, order otherwise kept. */
function speakerOrdered(rows: readonly FactRow[]): FactRow[] {
  return [
    ...rows.filter((f) => f.attributed_to !== "assistant"),
    ...rows.filter((f) => f.attributed_to === "assistant"),
  ];
}

async function buildCard(
  storage: Storage,
  slug: string,
  opts: ContextPackOpts,
  isFenced: ((slug: string) => Promise<boolean>) | null,
): Promise<PackCard | null> {
  if (isFenced && (await isFenced(slug))) return null;
  const r = await entityRecall(storage, slug, {
    redact_body: true,
    fact_limit: CONTEXT_PACK_CARD_FACTS,
    timeline_limit: CONTEXT_PACK_CARD_EVENTS,
    ...(opts.decay !== undefined ? { decay: opts.decay } : {}),
    ...(opts.sourceIds !== undefined ? { sourceIds: opts.sourceIds } : {}),
    ...(opts.visibility?.length ? { visibility: opts.visibility } : {}),
    ...(opts.remote ? { remote: true } : {}),
  });
  // A soft-stub (facts without a page) and an out-of-grant page both read as
  // null here; neither gets a card.
  if (!r.page) return null;
  const newerAll = newerMentionsEnabled()
    ? await readNewerMentions(storage, slug, {
        ...(opts.sourceIds !== undefined ? { sourceIds: opts.sourceIds } : {}),
        isFenced,
        includeDocuments: !opts.remote,
      })
    : [];
  const tiers = opts.redact && opts.minTrust === undefined ? null : await readTrustTiers(storage.engine(), {
    pages: [r.page.slug, ...newerAll.map(m => m.slug)], facts: r.facts.map(f => f.id), events: r.timeline.map(e => e.id),
  }, opts.sourceIds);
  const kept = <K>(m: TierMap<K>, key: K) => keptAt(opts.minTrust, m, key);
  const framed = <K>(m: TierMap<K>, key: K) => !opts.redact && belowOwner(m, key);
  if (!kept(tiers?.pages, r.page.slug)) return null;
  const facts = r.facts.filter(f => kept(tiers?.facts, f.id));
  const timeline = r.timeline.filter(e => kept(tiers?.events, Number(e.id)));
  const newer = newerAll.filter(m => kept(tiers?.pages, m.slug));
  const origins = opts.redact ? new Map() : await factProvenance(storage.engine(), facts.map(f => f.id), opts.sourceIds);
  const pageExternal = framed(tiers?.pages, r.page.slug);
  return {
    slug,
    title: pageExternal && r.page.title ? frameExternal(r.page.title) : r.page.title ?? null,
    type: r.page.type ?? null,
    ...(pageExternal ? { trust: "external" as const } : {}),
    facts: speakerOrdered(facts).map((f) =>
      opts.redact
        ? { id: f.id, confidence: f.confidence }
        : { id: f.id, fact: contextFactText(f, origins), confidence: f.confidence, ...(framed(tiers?.facts, f.id)
          ? { fact: frameExternal(contextFactText(f, origins)), trust: "external" as const } : {}),
        ...(f.contested_with ? { contested_with: f.contested_with } : {}) },
    ),
    recent: timeline.map((e) =>
      opts.redact ? { date: toDate(e.occurred_at) } : { date: toDate(e.occurred_at), ...(framed(tiers?.events, Number(e.id))
        ? { event: frameExternal(e.event), trust: "external" as const } : { event: e.event }) },
    ),
    ...(newer.length > 0
      ? { newer: newer.map((m) => (opts.redact ? { date: m.date } : { date: m.date, slug: m.slug, title: m.title,
        ...(framed(tiers?.pages, m.slug) ? { title: m.title ? frameExternal(m.title) : m.title, trust: "external" as const } : {}) })) }
      : {}),
  };
}

/** Hard ceiling on core page text, whatever MEMRAIN_CONTEXT_CORE_MAX_CHARS says. */
export const CONTEXT_CORE_MAX_CHARS = 2000;

/**
 * Core memory is off until MEMRAIN_CONTEXT_CORE_SLUGS names pages
 * (comma-separated, in order). MEMRAIN_CONTEXT_CORE_MAX_CHARS lowers the
 * text cap below the 2,000-character ceiling.
 */
export function coreMemoryConfig(env: NodeJS.ProcessEnv = process.env): { slugs: string[]; maxChars: number } {
  const slugs = [...new Set((env.MEMRAIN_CONTEXT_CORE_SLUGS ?? "").split(",").map((s) => s.trim()).filter(validSlug))];
  const raw = env.MEMRAIN_CONTEXT_CORE_MAX_CHARS?.trim();
  const n = raw ? Number(raw) : Number.NaN;
  const maxChars = Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), CONTEXT_CORE_MAX_CHARS) : CONTEXT_CORE_MAX_CHARS;
  return { slugs, maxChars };
}

interface CoreDraft {
  slug: string;
  title: string | null;
  text: string;
  external: boolean;
}

/**
 * Live core pages the caller may read, cut to the character cap, each without
 * its timeline section (the title rides in its own field). A page that
 * is deleted, outside the grant, fenced or quarantined is skipped without a
 * trace, and so is the whole block on the redacted (text-free) shape.
 */
async function readCore(
  storage: Storage,
  opts: ContextPackOpts,
  isFenced: ((slug: string) => Promise<boolean>) | null,
): Promise<{ drafts: CoreDraft[]; truncated: boolean } | null> {
  if (opts.redact) return null;
  const { slugs, maxChars } = coreMemoryConfig();
  if (slugs.length === 0) return null;
  const rows: PageRow[] = [];
  for (const slug of slugs) {
    if (isFenced && (await isFenced(slug))) continue;
    const page = await getPageExact(storage, slug, opts.sourceIds);
    if (page) rows.push(page);
  }
  const verdicts = await readQuarantineVerdicts(storage.engine(), rows);
  const live = rows.filter((_, i) => !verdicts[i]);
  if (live.length === 0) return null;
  const tiers = (await readTrustTiers(storage.engine(), { pages: live.map((p) => p.slug) }, opts.sourceIds)).pages;
  let left = maxChars;
  let truncated = false;
  const drafts: CoreDraft[] = [];
  for (const p of live) {
    if (!keptAt(opts.minTrust, tiers, p.slug)) continue;
    // The compiled truth only: the dated log under `## Timeline` is history the
    // timeline reads already serve, and it would eat the character cap first.
    const body = bodyWithoutTimeline(p.markdown_body ?? "").trim();
    const text = body.slice(0, left);
    if (text.length < body.length) truncated = true;
    if (body.length > 0 && text.length === 0) continue;
    left -= text.length;
    drafts.push({ slug: p.slug, title: p.title ?? null, text, external: belowOwner(tiers, p.slug) });
  }
  return { drafts, truncated };
}

function renderCore(drafts: readonly CoreDraft[], truncated: boolean): PackCore {
  return {
    pages: drafts.map((d) => d.external
      ? { slug: d.slug, title: d.title ? frameExternal(d.title) : d.title, text: frameExternal(d.text), trust: "external" as const }
      : { slug: d.slug, title: d.title, text: d.text }),
    truncated,
  };
}

const coreCost = (core: PackCore): number => estTokens(`"core":${JSON.stringify(core)},`);

/** Fit the core block into `room` tokens, cutting the last page that fits only in part. */
function fitCore(drafts: readonly CoreDraft[], truncated: boolean, room: number): { core: PackCore; cost: number } | null {
  const full = renderCore(drafts, truncated);
  if (coreCost(full) <= room) return { core: full, cost: coreCost(full) };
  if (coreCost(renderCore([], true)) > room) return null;
  const kept: CoreDraft[] = [];
  for (const d of drafts) {
    if (coreCost(renderCore([...kept, d], true)) <= room) {
      kept.push(d);
      continue;
    }
    let lo = 0;
    let hi = d.text.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (coreCost(renderCore([...kept, { ...d, text: d.text.slice(0, mid) }], true)) <= room) lo = mid;
      else hi = mid - 1;
    }
    if (lo > 0) kept.push({ ...d, text: d.text.slice(0, lo) });
    break;
  }
  const core = renderCore(kept, true);
  return { core, cost: coreCost(core) };
}

interface FittedCard {
  card: PackCard;
  cost: number;
  factsDropped: number;
  eventsDropped: number;
  newerDropped: number;
}

/**
 * Fit one card into `room` tokens. Newer mentions are trimmed first, oldest
 * first: they point elsewhere, while facts and events are the entity's own.
 * Then facts go first, then recent events; null when the header alone does
 * not fit.
 */
function fitCard(card: PackCard, room: number): FittedCard | null {
  const full = unitCost(card);
  if (full <= room) return { card, cost: full, factsDropped: 0, eventsDropped: 0, newerDropped: 0 };
  const newer = card.newer ?? [];
  for (let keep = newer.length - 1; keep >= 1; keep--) {
    const shorter: PackCard = { ...card, newer: newer.slice(0, keep) };
    const cost = unitCost(shorter);
    if (cost <= room) return { card: shorter, cost, factsDropped: 0, eventsDropped: 0, newerDropped: newer.length - keep };
  }
  const { newer: _newer, ...bare } = card;
  if (newer.length > 0) {
    const cost = unitCost(bare);
    if (cost <= room) return { card: bare, cost, factsDropped: 0, eventsDropped: 0, newerDropped: newer.length };
  }
  const fitted = fitFactsAndEvents(bare, room);
  return fitted && { ...fitted, newerDropped: newer.length };
}

function fitFactsAndEvents(card: PackCard, room: number): Omit<FittedCard, "newerDropped"> | null {
  const trimmed: PackCard = { ...card, facts: [], recent: [] };
  if (unitCost(trimmed) > room) return null;
  for (const f of card.facts) {
    const next = { ...trimmed, facts: [...trimmed.facts, f] };
    if (unitCost(next) > room) break;
    trimmed.facts = next.facts;
  }
  // Events only once every fact is in, so a later event never outlasts a fact.
  if (trimmed.facts.length === card.facts.length) {
    for (const e of card.recent) {
      const next = { ...trimmed, recent: [...trimmed.recent, e] };
      if (unitCost(next) > room) break;
      trimmed.recent = next.recent;
    }
  }
  return {
    card: trimmed,
    cost: unitCost(trimmed),
    factsDropped: card.facts.length - trimmed.facts.length,
    eventsDropped: card.recent.length - trimmed.recent.length,
  };
}

export async function buildContextPack(
  storage: Storage,
  opts: ContextPackOpts = {},
): Promise<ContextPack> {
  const tokenBudget = clampInt(
    opts.tokenBudget,
    CONTEXT_PACK_DEFAULT_BUDGET,
    CONTEXT_PACK_MIN_BUDGET,
    CONTEXT_PACK_MAX_BUDGET,
  );
  const factsLimit = clampInt(opts.factsLimit, CONTEXT_PACK_DEFAULT_FACTS, 1, CONTEXT_PACK_MAX_FACTS);

  const isFenced = fenceOf(storage, opts);
  const diagnostics = gatherDiagnostics();
  const slugs = await selectPackEntities(storage, { ...opts, onDegraded: (reason) => {
    diagnostics.note(reason);
    opts.onDegraded?.(reason);
  } }, isFenced);
  const built: PackCard[] = [];
  for (const slug of slugs) {
    const card = await buildCard(storage, slug, opts, isFenced);
    if (card) built.push(card);
  }

  const onCards = new Set<number>();
  for (const c of built) for (const f of c.facts) onCards.add(f.id);
  // Fetch enough rows that excluding the skipped facts still leaves `want`;
  // fenced entities can eat more, so widen the read until it fills or runs dry.
  const fill = async (order: "confidence" | "recency", want: number, skip: ReadonlySet<number>, externalOut = false): Promise<FactRow[]> => {
    const out: FactRow[] = [];
    if (want <= 0) return out;
    for (let limit = want + skip.size; ; limit = Math.min(FACT_FETCH_CAP, limit * 4)) {
      const rows: FactRow[] = await listFacts(storage, null, {
        limit,
        order,
        ...(opts.decay !== undefined ? { decay: opts.decay } : {}),
        ...(opts.sourceIds !== undefined ? { sourceIds: opts.sourceIds } : {}),
        ...(opts.visibility?.length ? { visibility: opts.visibility } : {}),
        ...(opts.remote ? { excludeOwnerOnly: true } : {}),
      });
      out.length = 0;
      const rowTiers = opts.minTrust === undefined ? undefined
        : (await readTrustTiers(storage.engine(), { facts: rows.map(f => f.id) }, opts.sourceIds)).facts;
      const external = externalOut
        ? (await readExternalTrust(storage.engine(), { facts: rows.map(f => f.id) }, opts.sourceIds)).facts
        : null;
      for (const f of rows) {
        if (out.length >= want) break;
        if (skip.has(f.id) || external?.has(f.id)) continue;
        if (!keptAt(opts.minTrust, rowTiers, f.id)) continue;
        if (isFenced && (await isFenced(f.entity_slug))) continue;
        out.push(f);
      }
      if (out.length >= want || rows.length < limit || limit >= FACT_FETCH_CAP) break;
    }
    return out;
  };
  // The fresh head: the newest facts hold the first slots, so what just
  // happened survives a tight budget; outside content never takes one.
  const head = freshHeadEnabled() ? await fill("recency", Math.ceil(factsLimit * FRESH_HEAD_RATIO), onCards, true) : [];
  const tail = await fill("confidence", factsLimit - head.length, new Set([...onCards, ...head.map(f => f.id)]));
  const kept: FactRow[] = [...head, ...tail];
  const external = opts.redact ? null : await readExternalTrust(storage.engine(), { facts: kept.map(f => f.id) }, opts.sourceIds);
  const origins = opts.redact ? new Map() : await factProvenance(storage.engine(), kept.map(f => f.id), opts.sourceIds);
  const peers = opts.redact ? new Map<number, number[]>() : await contestedWith(storage.engine(), kept.map(f => f.id), {
    ...(opts.sourceIds !== undefined ? { sourceIds: opts.sourceIds } : {}),
    remote: opts.remote === true,
  });
  const brainFacts: PackFact[] = [...head, ...speakerOrdered(tail)].map((f) =>
    opts.redact
      ? { id: f.id, entity_slug: f.entity_slug, confidence: f.confidence }
      : { id: f.id, entity_slug: f.entity_slug, fact: contextFactText(f, origins), confidence: f.confidence, ...(external?.facts.has(f.id)
        ? { fact: frameExternal(contextFactText(f, origins)), trust: "external" as const } : {}),
      ...(peers.has(f.id) ? { contested_with: peers.get(f.id)! } : {}) },
  );

  // Charged on what the caller is allowed to see, so the dropped counts say
  // nothing about rows behind the grant or the visibility floor.
  let used = PACK_OVERHEAD;
  // Pinned core pages are charged first: the operator chose them for every turn.
  const coreRead = await readCore(storage, opts, isFenced);
  const core = coreRead && fitCore(coreRead.drafts, coreRead.truncated, tokenBudget - used);
  if (core) used += core.cost;
  const cards: PackCard[] = [];
  let cardFactsDropped = 0;
  let cardEventsDropped = 0;
  let cardNewerDropped = 0;
  for (const card of built) {
    const fit = fitCard(card, tokenBudget - used);
    if (!fit) break;
    cards.push(fit.card);
    used += fit.cost;
    cardFactsDropped += fit.factsDropped;
    cardEventsDropped += fit.eventsDropped;
    cardNewerDropped += fit.newerDropped;
  }
  const facts: PackFact[] = [];
  // A dropped card outranks every brain fact, so none may take its place.
  const factPool = cards.length === built.length ? brainFacts : [];
  for (const f of factPool) {
    const cost = unitCost(f);
    if (used + cost > tokenBudget) break;
    facts.push(f);
    used += cost;
  }

  return {
    ...diagnostics.fields(),
    ...(core ? { core: core.core } : {}),
    cards,
    facts,
    budget: {
      token_budget: tokenBudget,
      used_tokens: used,
      cards_dropped: built.length - cards.length,
      facts_dropped: brainFacts.length - facts.length,
      card_facts_dropped: cardFactsDropped,
      card_events_dropped: cardEventsDropped,
      card_newer_dropped: cardNewerDropped,
    },
  };
}

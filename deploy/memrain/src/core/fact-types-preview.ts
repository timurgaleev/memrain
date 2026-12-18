/**
 * `memrain facts types --preview`: what typed facts (MEMRAIN_FACT_TYPES=1)
 * would make of the facts already stored. Read-only: no write, no model call.
 *
 * Turning the setting on types only new extractions; no stored fact is
 * re-tagged. So the preview answers "how would the new rules have typed what
 * is here" with the deterministic cue each typed slot has
 * (fact-slot-history.ts classifyFactType):
 *
 *   - a fact that already carries a slot keeps it (`stored`);
 *   - an untyped fact of kind fact or event, about a live page the typed
 *     tagger reads (person, company, organization, project), counts under
 *     the first slot its text cues (`cue`). On person pages only the new
 *     slots count: the tagger already saw them for location/employer/role.
 *
 * It also reports what the wider change cue does at read time to the slots
 * already stored: how many slot facts a later value would newly end (a
 * history link: "who led X before"), and how many it would no longer end.
 */
import type { Engine } from "./engine/interface.ts";
import { CHANGE_CUE, FACT_TYPE_DIMENSIONS, SLOT_DIMENSIONS, TYPED_CHANGE_CUE, buildSlotHistory, deriveSlotEnds, factTypesEnabled, readSlotRows, slotBaseDimension } from "./fact-slots.ts";
import { classifyFactType } from "./fact-slot-history.ts";
import { SLOT_KINDS } from "./fact-slot-tagging.ts";
import { factSourceEligibleSql } from "./quarantine.ts";
import { ENTITY_TYPES } from "./search/entity-anchor.ts";

export const PREVIEW_TOP_ENTITIES = 30;
export const PREVIEW_SAMPLE = 20;
const SAMPLE_FACT_CHARS = 160;

type Counts = Record<string, { stored: number; cue: number }>;

export interface FactTypesPreview {
  /** Whether typed facts are on in this process (the preview runs either way). */
  enabled: boolean;
  facts_scanned: number;
  /** Untyped facts the typed tagger would read (kind fact/event on a person, company, organization or project page). */
  eligible: number;
  /** Per typed slot: facts already carrying it, and untyped facts its cue points at. */
  types: Counts;
  /** Untyped facts whose text cues more than one slot (counted under the first). */
  ambiguous: number;
  entities: Array<{ source_id: string; entity_slug: string; page_type: string | null; total: number; types: Record<string, number> }>;
  history: {
    slot_facts: number;
    /** Slot facts a later value ends now, and under the typed change cue. */
    ended_now: number;
    ended_typed: number;
    /** Slot facts the typed cue newly ends (gain a history link), and ones it no longer ends. */
    newly_linked: number;
    unlinked: number;
    /** (entity, slot) pairs where a later value ended an earlier one: now, and under the typed cue. */
    histories_now: number;
    histories_typed: number;
  };
  sample: Array<{ id: number; source_id: string; entity_slug: string; type: string; method: "stored" | "cue"; fact: string }>;
}

interface Row {
  id: number | string; source_id: string; entity_slug: string; kind: string | null; fact: string;
  slot_dimension: string | null; page_type: string | null;
}

export async function previewFactTypes(engine: Engine): Promise<FactTypesPreview> {
  // scope: the operator's whole brain (trusted local CLI); readers' own policies apply at read time.
  const rows = (await engine.query<Row>(
    `SELECT f.id, COALESCE(f.source_id, 'default') AS source_id, f.entity_slug, f.kind, f.fact, f.slot_dimension, p.type AS page_type
       FROM entity_facts f
       LEFT JOIN pages p ON p.source_id = COALESCE(f.source_id, 'default') AND p.slug = f.entity_slug AND p.deleted_at IS NULL
      WHERE f.forgotten_at IS NULL AND f.dimension IS NULL AND ${factSourceEligibleSql("f")}
      ORDER BY f.id DESC`,
  )).rows.map(r => ({ ...r, id: Number(r.id) }));

  const types: Counts = Object.fromEntries([...FACT_TYPE_DIMENSIONS].map(d => [d, { stored: 0, cue: 0 }]));
  const byEntity = new Map<string, FactTypesPreview["entities"][number]>();
  const picked: Array<FactTypesPreview["sample"][number]> = [];
  let eligible = 0;
  let ambiguous = 0;
  for (const r of rows) {
    let type: string | null = null;
    let method: "stored" | "cue" = "stored";
    if (r.slot_dimension) {
      type = slotBaseDimension(r.slot_dimension);
    } else if (r.page_type !== null && ENTITY_TYPES.includes(r.page_type) && r.kind !== null && SLOT_KINDS.has(r.kind)) {
      eligible++;
      const cued = classifyFactType(r.fact).filter(d => r.page_type !== "person" || !SLOT_DIMENSIONS.has(d));
      if (cued.length > 1) ambiguous++;
      type = cued[0] ?? null;
      method = "cue";
    }
    if (type === null || !types[type]) continue;
    types[type]![method]++;
    const key = `${r.source_id}\u0000${r.entity_slug}`;
    const e = byEntity.get(key) ?? { source_id: r.source_id, entity_slug: r.entity_slug, page_type: r.page_type, total: 0, types: {} };
    e.total++;
    e.types[type] = (e.types[type] ?? 0) + 1;
    byEntity.set(key, e);
    picked.push({ id: r.id, source_id: r.source_id, entity_slug: r.entity_slug, type, method, fact: r.fact.replace(/\s+/g, " ").slice(0, SAMPLE_FACT_CHARS) });
  }

  // The sample takes the newest fact of each type in turn, so every type shows.
  const queues = new Map<string, typeof picked>();
  for (const p of picked) queues.set(p.type, [...(queues.get(p.type) ?? []), p]);
  const sample: typeof picked = [];
  while (sample.length < PREVIEW_SAMPLE && [...queues.values()].some(q => q.length > 0)) {
    for (const q of [...queues.keys()].sort().map(k => queues.get(k)!)) {
      const next = q.shift();
      if (next && sample.length < PREVIEW_SAMPLE) sample.push(next);
    }
  }

  const keys = [...new Map(rows.filter(r => r.slot_dimension).map(r => [`${r.source_id}\u0000${r.entity_slug}`, { source_id: r.source_id, entity_slug: r.entity_slug }])).values()];
  const slotRows = keys.length > 0 ? await readSlotRows(engine, {}, keys) : [];
  const now = deriveSlotEnds(slotRows, CHANGE_CUE);
  const typed = deriveSlotEnds(slotRows, TYPED_CHANGE_CUE);
  const nowTime = Date.now();
  const ended = (ends: ReadonlyMap<number, { at: Date }>, id: number) => (ends.get(id)?.at.getTime() ?? Infinity) <= nowTime;
  const linked = (ends: ReadonlyMap<number, { at: Date; by: number }>) => buildSlotHistory(slotRows, ends).filter(h => h.stints.some(st => st.until !== null)).length;
  const history = {
    slot_facts: slotRows.length,
    ended_now: slotRows.filter(r => ended(now, r.id)).length,
    ended_typed: slotRows.filter(r => ended(typed, r.id)).length,
    newly_linked: slotRows.filter(r => !ended(now, r.id) && ended(typed, r.id)).length,
    unlinked: slotRows.filter(r => ended(now, r.id) && !ended(typed, r.id)).length,
    histories_now: linked(now),
    histories_typed: linked(typed),
  };

  return {
    enabled: factTypesEnabled(),
    facts_scanned: rows.length,
    eligible,
    types,
    ambiguous,
    entities: [...byEntity.values()].sort((a, b) => b.total - a.total || a.entity_slug.localeCompare(b.entity_slug)).slice(0, PREVIEW_TOP_ENTITIES),
    history,
    sample,
  };
}

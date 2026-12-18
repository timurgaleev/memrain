/**
 * Fact slots, tagged after extraction. The main extraction call never asks for
 * a slot (asking costs wishes and preferences); this second, small call reads
 * only the facts whose entity is a live person page, of a kind that can state
 * a slot, and tags each with at most one slot (fact-slots.ts). A failed call
 * leaves the facts without slots.
 */
import type { SonnetFn, SonnetUsage } from "./llm/sonnet.ts";
import { STOP_REASON_MAX_TOKENS } from "./llm/sonnet.ts";
import { FACT_TYPE_DIMENSIONS, factTypesEnabled, normalizeSlot, SLOT_DIMENSIONS } from "./fact-slots.ts";
import { parseModelJson } from "./llm/json-output.ts";

/** Kinds that can state where a person lives, who employs them or their role. */
export const SLOT_KINDS: ReadonlySet<string> = new Set(["fact", "event"]);
/** Characters of one fact the tagging call sees. */
export const SLOT_TAG_FACT_CHARS = 400;
export const SLOT_TAG_MAX_FACTS = 10;
export const SLOT_TAG_MAX_TOKENS = 400;

export const SLOT_TAG_SYSTEM = [
  "You tag facts about people with a slot when the fact states one: where the person lives (location), which",
  "organization employs them (employer), or their role or job title (role).",
  'Each input line is "<n>. [<person>] <fact>". Reply with JSON only:',
  `{"slots":[{"i":<n>,"dimension":"${[...SLOT_DIMENSIONS].join("|")}","value":"<the place, organization or title alone>"}]}`,
  "with one entry for each fact that states a slot for the bracketed person, and nothing for every other fact.",
  "- The value must belong to the bracketed person and be stated by the fact.",
  "- A fact saying the value changed (moved, joined, was promoted) carries the new value. A fact that only ends a value",
  '  ("left the company") or states a past one ("used to live in ...") has no slot.',
  "- No slot for plans, wishes, trips, visits or guesses.",
  "- At most one slot per fact.",
].join("\n");

/** The tagging prompt under typed facts (MEMRAIN_FACT_TYPES=1): every typed slot, any entity page. */
export const FACT_TYPE_SLOT_TAG_SYSTEM = [
  "You tag facts about entities (people, companies, organizations, projects) with one single-valued slot when the",
  "fact states one:",
  "- location: where a person lives/is based, or a company/organization headquarters (HQ). Not trips, visits, or branch offices.",
  "- employer: which organization employs a person.",
  "- role: a person's job title or role.",
  "- team: a person's team, department, division, or squad.",
  "- manager: who a person reports to (manager or supervisor).",
  "- compensation: a person's salary, pay, wage, or stipend.",
  "- status: an entity, project, or deal stage, phase, or lifecycle status (e.g. Seed, Series B, Beta, Active, Paused).",
  "- plan: a subscription plan, tier, or package (e.g. Starter, Pro, Enterprise).",
  "- valuation: a company's valuation or market cap.",
  "- budget: an entity, project, or team budget or spending cap.",
  '- lead: who leads, heads, or runs a project/team/organization or a specific function (set "scope" to the function, e.g. "ops", "engineering",',
  '  "security", "design"; omit "scope" only for the entity\'s single overall lead).',
  '- vendor: an entity\'s primary vendor, supplier, or provider (set "scope" to the category/function when stated,',
  '  e.g. "cloud", "payroll", "logistics", "billing"; omit "scope" only for a single entity-level primary vendor).',
  'Each input line is "<n>. [<entity> (<type>)] <fact>" (or "<n>. [<entity>] <fact>"). Reply with JSON only:',
  `{"slots":[{"i":<n>,"dimension":"${[...FACT_TYPE_DIMENSIONS].join("|")}","value":"<the value alone>","scope":"<optional function/category for lead or vendor>"}]}`,
  "with one entry for each fact that states a slot for the bracketed entity, and nothing for every other fact.",
  "- The value must belong to the bracketed entity and be stated by the fact.",
  "- A fact saying the value changed (moved, relocated, joined, promoted, switched, took over, replaced, upgraded)",
  '  carries the new value. A fact that only ends a value ("left the company") or states a past one ("used to ...") has no slot.',
  '- Reported state updates ("heard that X moved to Y", "colleague reported X joined Y", "office news: X took over")',
  "  still carry their slot. No slot for unconfirmed speculation, guesses, plans, wishes, trips, visits, branch offices,",
  "  street addresses, policies, advisors, board seats, concurrent projects, or multi-valued lists.",
  "- For lead or vendor, tag ONLY when the bracketed entity is the project, team, or organization being led or supplied",
  '  (not the person leading it or the vendor supplying it), and ALWAYS set "scope" when the fact names a specific function',
  '  or category (e.g. operations lead -> dimension "lead", scope "ops"; cloud hosting vendor -> dimension "vendor", scope "cloud")',
  "  so distinct functions stay separate.",
  "- At most one slot per fact.",
].join("\n");

/** The longest input one tagging call sends, for the budget's worst case. */
export const SLOT_TAG_INPUT_CHARS = SLOT_TAG_SYSTEM.length + SLOT_TAG_MAX_FACTS * (SLOT_TAG_FACT_CHARS + 120);
const FACT_TYPE_SLOT_TAG_INPUT_CHARS = FACT_TYPE_SLOT_TAG_SYSTEM.length + SLOT_TAG_MAX_FACTS * (SLOT_TAG_FACT_CHARS + 120);
/** Worst-case usage of one tagging call, counting three characters a token to stay on the safe side. */
export const SLOT_TAG_WORST_CASE: SonnetUsage = { inputTokens: Math.ceil(SLOT_TAG_INPUT_CHARS / 3), outputTokens: SLOT_TAG_MAX_TOKENS };

/** The worst case of the tagging call the current setting sends (typed facts use the longer prompt). */
export function slotTagWorstCase(): SonnetUsage {
  return factTypesEnabled() ? { inputTokens: Math.ceil(FACT_TYPE_SLOT_TAG_INPUT_CHARS / 3), outputTokens: SLOT_TAG_MAX_TOKENS } : SLOT_TAG_WORST_CASE;
}

/** `person` is the bracketed entity's name; `type` its page type, shown under typed facts. */
export interface SlotCandidate { fact: string; person: string; entity_slug: string; type?: string }

export interface SlotTagResult {
  /** One entry per candidate: its slot, or null. */
  slots: Array<{ dimension: string; value: string } | null>;
  failed: boolean;
  usage: SonnetUsage;
  modelId: string;
}

/**
 * One tagging call over at most SLOT_TAG_MAX_FACTS candidates. Throws only
 * what the model call throws; an unreadable or cut answer is `failed` with no
 * slots.
 */
export async function tagSlots(fn: SonnetFn, candidates: readonly SlotCandidate[]): Promise<SlotTagResult> {
  const batch = candidates.slice(0, SLOT_TAG_MAX_FACTS);
  const none = batch.map(() => null);
  const typed = factTypesEnabled();
  const label = (c: SlotCandidate) => {
    const name = c.person.replace(/[[\]\n]/g, " ").slice(0, 100);
    return typed && c.type ? `${name} (${c.type.replace(/[[\]()\n]/g, " ").slice(0, 30)})` : name;
  };
  const lines = batch.map((c, n) => `${n + 1}. [${label(c)}] ${c.fact.replace(/\s+/g, " ").slice(0, SLOT_TAG_FACT_CHARS)}`);
  const resp = await fn({ system: typed ? FACT_TYPE_SLOT_TAG_SYSTEM : SLOT_TAG_SYSTEM, user: lines.join("\n"), maxTokens: SLOT_TAG_MAX_TOKENS });
  const base = { usage: resp.usage, modelId: resp.modelId };
  if (resp.stopReason === STOP_REASON_MAX_TOKENS) return { slots: none, failed: true, ...base };
  const parsed = (parseModelJson(resp.text, "{") as { slots?: unknown } | undefined)?.slots;
  if (!Array.isArray(parsed)) return { slots: none, failed: true, ...base };
  const slots: SlotTagResult["slots"] = [...none];
  for (const s of parsed as Array<{ i?: unknown; dimension?: unknown; value?: unknown; scope?: unknown }>) {
    const i = typeof s?.i === "number" && Number.isInteger(s.i) ? s.i - 1 : -1;
    if (i < 0 || i >= batch.length || slots[i]) continue;
    slots[i] = normalizeSlot(s.dimension, s.value, batch[i]!.entity_slug, s.scope);
  }
  return { slots, failed: false, ...base };
}

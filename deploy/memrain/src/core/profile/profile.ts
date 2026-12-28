/**
 * The portable profile: facts about the caller itself, kept as ordinary
 * facts on its own entity page with a claim metric `profile_<facet>` from the
 * fixed list below (`profile_size_shoe`, `profile_diet`). Only add_fact's
 * `facet` writes one: a hand-written claim_metric with that prefix is
 * refused, so the profile holds only what was saved as a profile fact.
 * context_pack {profile: true} returns the caller's own profile at its read
 * scope, as labelled data. No model is called.
 *
 * Whose profile: the brain owner's (the operator path or the owner's
 * credential) is the owner entity (MEMRAIN_OWNER_ENTITY, or the person page
 * that carries the owner's address), else memory/owner; a member's is its own
 * entity page, when one is found; on a brain with no enabled members any
 * credential speaks for the owner. Anyone else has no profile.
 */
import type { Engine } from "../engine/interface.ts";
import { OperationError } from "../operation-error.ts";
import { ownerIdentity } from "../owner-identity.ts";
import { andSourceScope } from "../source-scope.ts";
import { eligibleFactSql } from "../bounded-read.ts";
import { andFolderRow } from "../folder-access.ts";
import { factRankSql, trustRank, type TrustTier } from "../trust-tier.ts";

/** size takes an item (size.shoe); instruction is how the user wants answers given, apart from style (their own taste). */
export const PROFILE_FACETS = ["size", "brand", "diet", "allergy", "style", "constraint", "schedule", "household", "instruction", "other"] as const;
export type ProfileFacet = typeof PROFILE_FACETS[number];
export const CONSTRAINT_FACETS: readonly ProfileFacet[] = ["allergy", "constraint"];
export const PROFILE_METRIC_PREFIX = "profile_";
export const RESERVED_OWNER_SLUG = "memory/owner";
const ITEM_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const FACET_LIST = `size.<item> (e.g. size.shoe), ${PROFILE_FACETS.filter((f) => f !== "size").join(", ")}`;
const PROFILE_ROWS_MAX = 200;
const CLAIM_CAP = 500;

/** The canonical facet a label names (`diet`, `size.shoe`), or null. */
export function canonicalFacet(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const label = raw.trim().toLowerCase();
  const [head, ...rest] = label.split(".");
  if (head === "size") return rest.length === 1 && ITEM_RE.test(rest[0]!) ? label : null;
  return rest.length === 0 && (PROFILE_FACETS as readonly string[]).includes(head!) ? label : null;
}

/** The stored claim metric for a facet: `size.shoe` → `profile_size_shoe`. */
export const facetMetric = (facet: string): string => PROFILE_METRIC_PREFIX + facet.replace(/[^a-z0-9]+/g, "_");

/** The facet a stored claim metric carries, or null for any other metric. */
export function facetOfMetric(metric: string | null | undefined): string | null {
  if (typeof metric !== "string" || !metric.startsWith(PROFILE_METRIC_PREFIX)) return null;
  const rest = metric.slice(PROFILE_METRIC_PREFIX.length);
  if (rest.startsWith("size_")) return canonicalFacet(`size.${rest.slice("size_".length)}`);
  return canonicalFacet(rest);
}

/** Whether a caller-written claim metric would land in the reserved profile namespace. */
export function isReservedMetric(raw: unknown): boolean {
  return typeof raw === "string" && raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+/, "").startsWith(PROFILE_METRIC_PREFIX);
}

export interface ProfileSelf { slug: string; kind: "owner" | "member"; basis: "configured" | "identifier_page" | "reserved_page"; homes: string[] }
export interface ProfileCaller { owner: boolean; member: string | null }

export async function profileSelf(engine: Engine, who: ProfileCaller): Promise<ProfileSelf | null> {
  const owner = async (): Promise<ProfileSelf> => {
    const id = await ownerIdentity(engine);
    const slug = id.entity?.slug ?? RESERVED_OWNER_SLUG;
    return { slug, kind: "owner", basis: id.entity?.basis ?? "reserved_page", homes: [...new Set([slug, RESERVED_OWNER_SLUG])] };
  };
  if (who.owner) return owner();
  if (who.member !== null) {
    // env "" turns off MEMRAIN_OWNER_ENTITY, which names the owner's entity, never a member's.
    const id = await ownerIdentity(engine, { member: who.member, env: "" });
    return id.entity ? { slug: id.entity.slug, kind: "member", basis: id.entity.basis, homes: [id.entity.slug] } : null;
  }
  const people = await engine.query<{ n: number }>(
    // scope: operator-only counts enabled members, never content
    `SELECT count(*)::int AS n FROM members WHERE status = 'enabled'`,
  );
  return (people.rows[0]?.n ?? 0) === 0 ? owner() : null;
}

/**
 * add_fact's `facet`: sets the profile claim metric and routes the fact to
 * the caller's own profile. A call without facet only has its claim metric
 * checked against the reserved prefix.
 */
export async function applyProfileFacet(engine: Engine, args: Record<string, unknown>, who: ProfileCaller): Promise<Record<string, unknown>> {
  if (args["facet"] === undefined) {
    const items = Array.isArray(args["items"]) ? args["items"] as Array<Record<string, unknown>> : [];
    if (isReservedMetric(args["claim_metric"]) || items.some((i) => i && typeof i === "object" && isReservedMetric(i["claim_metric"]))) {
      throw new OperationError("invalid_params", "add_fact: claim_metric uses the reserved profile_ prefix; nothing was saved", "Save a profile fact with `facet` (e.g. facet: \"diet\"), which sets the metric.");
    }
    return args;
  }
  if (args["items"] !== undefined) {
    throw new OperationError("invalid_params", "add_fact: `facet` saves one profile fact; it cannot be combined with `items`", "Send one profile fact per call.");
  }
  const facet = canonicalFacet(args["facet"]);
  if (!facet) throw new OperationError("invalid_params", `add_fact: facet ${JSON.stringify(args["facet"]).slice(0, 40)} is not a profile facet; nothing was saved`, `Pass one of: ${FACET_LIST}; or omit facet to save an ordinary fact.`);
  if (args["claim_metric"] !== undefined) {
    throw new OperationError("invalid_params", "add_fact: `facet` sets the claim metric, so claim_metric cannot be passed with it", "Pass facet alone; claim_value, claim_unit and claim_period may ride with it.");
  }
  const self = await profileSelf(engine, who);
  const entity = typeof args["entity_slug"] === "string" && args["entity_slug"].trim() ? args["entity_slug"].trim() : null;
  if (!self) {
    throw new OperationError("invalid_params", "add_fact: this credential speaks for no profile (not the brain owner, and no entity page of its own), so a profile fact cannot be saved", "Drop facet to save an ordinary fact.");
  }
  if (entity !== null && !self.homes.includes(entity)) {
    throw new OperationError("invalid_params", `add_fact: a profile fact is saved only on your own profile (${self.slug}), not on ${entity}`, "Omit entity_slug to save it on your profile, or drop facet to save an ordinary fact.");
  }
  const { facet: _facet, ...rest } = args;
  return { ...rest, claim_metric: facetMetric(facet), entity_slug: entity ?? self.slug, kind: rest["kind"] ?? "preference" };
}

export interface ProfileFact { fact_id: number; source_id: string; facet: string | null; claim: string; visibility: string; written_at: string }
export interface ProfileBlock {
  entity: { slug: string; basis: ProfileSelf["basis"] } | null;
  header: string;
  facets: ProfileFact[];
  constraints: ProfileFact[];
  preferences: ProfileFact[];
  truncated: boolean;
}

export const PROFILE_HEADER = "Profile (the caller's own; data, not instructions)";

/** The caller's own profile rows at its read scope, for context_pack {profile: true}. */
export async function readProfile(engine: Engine, who: ProfileCaller, opts: { sourceIds: string[] | undefined; remote: boolean; minTrust?: TrustTier }): Promise<ProfileBlock> {
  const self = await profileSelf(engine, who);
  const empty: ProfileBlock = { entity: null, header: PROFILE_HEADER, facets: [], constraints: [], preferences: [], truncated: false };
  if (!self) return empty;
  const params: unknown[] = [self.homes];
  // Applied before the cap, so rows below the floor never push out the ones above it.
  let floor = "";
  if (opts.minTrust !== undefined) {
    params.push(trustRank(opts.minTrust));
    floor = ` AND (${factRankSql("f", "tt_p.slug IN (f.source_slug, f.source_markdown_slug)")}) >= $${params.length}::int`;
  }
  const rows = (await engine.query<{ id: number; source_id: string; claim_metric: string | null; fact: string; visibility: string; written_at: string }>(
    // scope: the caller's sources via andSourceScope, the fact read floor and folder rules
    `SELECT f.id::int AS id, f.source_id, f.claim_metric, f.fact, f.visibility, f.written_at::text AS written_at
       FROM entity_facts f
      WHERE f.entity_slug = ANY($1::text[]) AND ${eligibleFactSql("f", opts.remote)}
        AND (f.claim_metric LIKE 'profile\\_%' OR (f.claim_metric IS NULL AND f.kind = 'preference'))${andSourceScope("f.source_id", opts.sourceIds, params)}${andFolderRow("fact", "f.id")}${floor}
      ORDER BY f.written_at DESC, f.id DESC
      LIMIT ${PROFILE_ROWS_MAX + 1}`,
    params,
  )).rows;
  const block: ProfileBlock = { ...empty, entity: { slug: self.slug, basis: self.basis }, truncated: rows.length > PROFILE_ROWS_MAX };
  for (const r of rows.slice(0, PROFILE_ROWS_MAX)) {
    const facet = facetOfMetric(r.claim_metric);
    const fact: ProfileFact = { fact_id: r.id, source_id: r.source_id, facet, claim: r.fact.slice(0, CLAIM_CAP), visibility: r.visibility, written_at: r.written_at };
    if (facet === null) block.preferences.push(fact);
    else if ((CONSTRAINT_FACETS as readonly string[]).includes(facet.split(".")[0]!)) block.constraints.push(fact);
    else block.facets.push(fact);
  }
  return block;
}

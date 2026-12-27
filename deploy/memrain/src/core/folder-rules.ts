/**
 * Folder rules: who may read what inside one source (migration 201).
 *
 *   rule = (source, folder `a/b/` or exact slug `a/b`, readers)
 *   readers: `member:<id>` and `group:<id>` (a bare id is a member)
 *
 * A slug a rule covers is readable only by callers one of its readers names;
 * a slug several rules cover must pass each. A folder rule covers the slugs
 * under it, a page rule only its own slug. Slugs and prefixes are lower case
 * and compared literally, never as patterns. Documents follow the page they
 * mirror, or their file path under the source's root (memrain_doc_slug).
 * Rows derived from a covered page (facts, timeline rows, links, takes,
 * atoms, concept and other model-written pages) follow it
 * (core/folder-access.ts).
 *
 * Changes are classified per rule. A new rule and readers taken away narrow:
 * they apply at once. A removed rule and readers added widen: they wait in
 * access_rule_pending until `memrain access apply --yes --expect <hash>`,
 * where the hash is the one `memrain access preview` printed for exactly that
 * plan. A change that both removes and adds readers applies the intersection
 * now and holds the rest. Every applied change is a revision; every request,
 * held or applied, is audited.
 *
 * Rules are stored whether or not they are enforced: enforcement waits for
 * config `access.folder_rules_enabled = 1`, which only `memrain access
 * folder-rules on` sets, and which it refuses while any read path class is
 * listed in FOLDER_RULES_COVERAGE_GAPS. The operator CLI on the brain host
 * is never restricted.
 */
import { createHash } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import { FOLDER_RULES_FLAG_KEY, OWNER_READS_RESTRICTED_KEY, READER_RE } from "./folder-access.ts";
import { slugifyTitle } from "./synthesis/slugify-title.ts";

/**
 * Read path classes whose folder enforcement is incomplete. While one is
 * listed, rules can be stored but `memrain access folder-rules on` refuses,
 * so no deploy ever enforces rules on some paths and not others.
 */
export const FOLDER_RULES_COVERAGE_GAPS: readonly string[] = [];

export interface FolderRule {
  source_id: string;
  rule_id: string;
  /** A folder (ends in '/') or one page's exact slug. */
  prefix: string;
  /** Sorted, distinct `member:<id>` / `group:<id>` entries. */
  readers: string[];
}

export interface PendingChange {
  source_id: string;
  rule_id: string;
  prefix: string;
  /** The readers the rule widens to, or null when the rule is removed. */
  readers: string[] | null;
  requested_by: string;
}

export type ChangeKind = "added" | "readers_removed" | "readers_added" | "removed";

export interface RuleChange {
  source_id: string;
  rule_id: string;
  prefix: string;
  kind: ChangeKind;
  narrowing: boolean;
  readers?: string[];
}

export interface RuleActor {
  actor: string;
  via: "cli" | "admin_api" | "template";
}

export class FolderRuleError extends Error {
  constructor(readonly code: "invalid" | "not_found" | "stale_plan" | "coverage_incomplete" | "flag_off" | "ingress_open", message: string) {
    super(message);
    this.name = "FolderRuleError";
  }
}

const PREFIX_RE = /^(?:[a-z0-9][a-z0-9._-]*\/)+$/;
const SLUG_RE = /^(?:[a-z0-9][a-z0-9._-]*\/)*[a-z0-9][a-z0-9._-]*$/;
const RULE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_READERS = 256;
const LOCK = "memrain:access-rules";

/** Holds the lock every rule change takes until the caller's transaction ends: no rule changes meanwhile. */
export async function lockAccessRules(tx: Pick<Engine, "query">): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [LOCK]);
}

/**
 * Whether a rule's stored prefix covers `slug`: a folder covers the slugs
 * under it and its own page (`a/b/` covers `a/b`), a page rule only its slug.
 */
export function ruleCovers(slug: string, prefix: string): boolean {
  const s = slug.toLowerCase();
  return prefix.endsWith("/") ? s.startsWith(prefix) || s === prefix.slice(0, -1) : s === prefix;
}

/** The id a rule gets when none is given: its prefix with '/' as '-' (a page rule's ends in '.page'), hashed when too long. */
export function ruleIdForPrefix(prefix: string): string {
  const base = prefix.endsWith("/") ? prefix.slice(0, -1).replace(/\//g, "-") : `${prefix.replace(/\//g, "-")}.page`;
  if (base.length <= 64) return base;
  let head = base.slice(0, 55);
  while (/[._-]$/.test(head)) head = head.slice(0, -1);
  return `${head}-${createHash("sha256").update(prefix).digest("hex").slice(0, 8)}`;
}

function prefixProblem(raw: string): string | null {
  if (raw === "") return "prefix must be a folder such as hr/ or partners/acme/";
  if (raw.includes("*")) return `prefix "${raw}" holds '*': prefixes are literal; name the folder itself`;
  if (raw.includes("..")) return `prefix "${raw}" holds '..'`;
  if (raw.startsWith("/")) return `prefix "${raw}" starts with '/': prefixes are relative to the source's slugs, as in ${raw.replace(/^\/+/, "")}`;
  if (raw !== raw.toLowerCase()) return `prefix "${raw}" is not lower case; slugs are lower case, so write ${raw.toLowerCase()}`;
  if (!raw.endsWith("/")) return `prefix "${raw}" does not end in '/'; write ${raw}/ for the folder, or --slug ${raw} for that one page`;
  if (raw.length > 512 || !PREFIX_RE.test(raw)) return `prefix "${raw}" is not a slug folder: each segment starts with a letter or digit and holds only a-z, 0-9, '.', '_' and '-'`;
  return null;
}

function slugProblem(raw: string): string | null {
  if (raw === "") return "slug must be a page slug such as projects or notes/plan";
  if (raw !== raw.toLowerCase()) return `slug "${raw}" is not lower case; slugs are lower case, so write ${raw.toLowerCase()}`;
  if (raw.endsWith("/")) return `slug "${raw}" ends in '/'; a folder is a prefix: use --prefix ${raw}`;
  if (raw.length > 512 || !SLUG_RE.test(raw) || raw.includes("..")) return `slug "${raw}" is not a page slug: each segment starts with a letter or digit and holds only a-z, 0-9, '.', '_' and '-'`;
  return null;
}

/** Readers from the CLI: `member:<id>`, `group:<id>` or a bare member id; sorted and distinct. */
export function normalizeReaders(raw: readonly string[]): string[] {
  const out = new Set<string>();
  for (const entry of raw.flatMap((r) => r.split(",")).map((r) => r.trim()).filter(Boolean)) {
    const value = entry.includes(":") ? entry : `member:${entry}`;
    if (!READER_RE.test(value)) {
      throw new FolderRuleError("invalid", `reader "${entry}" is not member:<id>, group:<id> or a member id (2-63 lower-case letters, digits or '-')`);
    }
    out.add(value);
  }
  if (out.size === 0) throw new FolderRuleError("invalid", "a rule needs at least one reader (--readers member:<id>,group:<id>)");
  if (out.size > MAX_READERS) throw new FolderRuleError("invalid", `a rule names at most ${MAX_READERS} readers`);
  return [...out].sort();
}

/** One rule from CLI input, validated: exactly one of `prefix` (a folder) or `slug` (one page). */
export function normalizeRuleInput(input: { source: string; prefix?: string; slug?: string; readers: readonly string[]; id?: string }): FolderRule {
  if ((input.prefix === undefined) === (input.slug === undefined)) {
    throw new FolderRuleError("invalid", "a rule names a folder (--prefix a/b/) or one page (--slug a/b), not both and not neither");
  }
  const problem = input.prefix !== undefined ? prefixProblem(input.prefix) : slugProblem(input.slug!);
  if (problem !== null) throw new FolderRuleError("invalid", problem);
  const prefix = (input.prefix ?? input.slug)!;
  const ruleId = input.id ?? ruleIdForPrefix(prefix);
  if (!RULE_ID_RE.test(ruleId)) throw new FolderRuleError("invalid", `rule id "${ruleId}" is not 1-64 lower-case letters, digits, '.', '_' or '-'`);
  return { source_id: input.source, rule_id: ruleId, prefix, readers: normalizeReaders(input.readers) };
}

/** Does any caller with `identity` pass every rule covering `slug` in `source`? */
export function folderRulesAllow(rules: readonly FolderRule[], source: string, slug: string, identity: readonly string[]): boolean {
  return rules
    .filter((r) => r.source_id === source && ruleCovers(slug, r.prefix))
    .every((r) => r.readers.some((p) => identity.includes(p)));
}

function sortRules(rules: readonly FolderRule[]): FolderRule[] {
  return [...rules]
    .map((r) => ({ source_id: r.source_id, rule_id: r.rule_id, prefix: r.prefix, readers: [...new Set(r.readers)].sort() }))
    .sort((a, b) => (a.source_id === b.source_id ? (a.prefix < b.prefix ? -1 : a.prefix > b.prefix ? 1 : 0) : a.source_id < b.source_id ? -1 : 1));
}

async function readRules(engine: Pick<Engine, "query">, source?: string): Promise<FolderRule[]> {
  const r = await engine.query<FolderRule>(
    // scope: operator-only the rulebook itself, read by the local CLI
    `SELECT source_id, rule_id, prefix, readers FROM access_rules ${source === undefined ? "" : "WHERE source_id = $1 "}ORDER BY source_id, prefix`,
    source === undefined ? [] : [source],
  );
  return sortRules(r.rows.map((x) => ({ ...x, readers: [...x.readers] })));
}

async function readPending(engine: Pick<Engine, "query">, source?: string): Promise<PendingChange[]> {
  const r = await engine.query<PendingChange>(
    // scope: operator-only the held changes, read by the local CLI
    `SELECT source_id, rule_id, prefix, readers, requested_by FROM access_rule_pending
      ${source === undefined ? "" : "WHERE source_id = $1 "}ORDER BY source_id, prefix`,
    source === undefined ? [] : [source],
  );
  return r.rows.map((x) => ({ ...x, readers: x.readers === null ? null : [...x.readers].sort() }));
}

async function flagOn(engine: Pick<Engine, "query">): Promise<boolean> {
  const r = await engine.query<{ on: boolean }>(
    `SELECT COALESCE((SELECT btrim(value) = '1' FROM config WHERE key = $1), false) AS on`, [FOLDER_RULES_FLAG_KEY]);
  return r.rows[0]?.on === true;
}

/** The plan hash `apply` checks: the applied rulebook and every held change. */
export function planHash(applied: readonly FolderRule[], pending: readonly PendingChange[]): string {
  const held = [...pending]
    .map((p) => [p.source_id, p.prefix, p.rule_id, p.readers])
    .sort((a, b) => (`${a[0]}\u0000${a[1]}` < `${b[0]}\u0000${b[1]}` ? -1 : 1));
  return createHash("sha256").update(JSON.stringify({ applied: sortRules(applied).map((r) => [r.source_id, r.prefix, r.rule_id, r.readers]), held })).digest("hex");
}

async function audit(tx: Pick<Engine, "query">, row: {
  action: "add" | "remove" | "apply" | "flag" | "template" | "vouch";
  outcome: "applied" | "held" | "unchanged" | "refused";
  source?: string | null;
  prefix?: string | null;
  detail?: unknown;
  revision?: number | null;
}, who: RuleActor): Promise<void> {
  await tx.query(
    `INSERT INTO access_rule_audit (action, outcome, source_id, prefix, detail, revision, actor, via)
     VALUES ($1, $2, $3, $4, $5::text::jsonb, $6, $7, $8)`,
    [row.action, row.outcome, row.source ?? null, row.prefix ?? null, JSON.stringify(row.detail ?? {}), row.revision ?? null, who.actor, who.via],
  );
}

/** Records an applied change as a new revision and returns its number. */
async function newRevision(tx: Pick<Engine, "query">, kind: "narrowing" | "widening" | "mixed" | "flag_on" | "flag_off", changes: unknown, plan: string | null, who: RuleActor): Promise<number> {
  const rules = await readRules(tx);
  const r = await tx.query<{ revision: string }>(
    `INSERT INTO access_rule_revisions (change_kind, changes, rules, plan_hash, actor, via)
     VALUES ($1, $2::text::jsonb, $3::text::jsonb, $4, $5, $6) RETURNING revision::text`,
    [kind, JSON.stringify(changes), JSON.stringify(rules), plan, who.actor, who.via],
  );
  return Number(r.rows[0]!.revision);
}

async function assertSource(tx: Pick<Engine, "query">, source: string): Promise<void> {
  const r = await tx.query(`SELECT 1 FROM sources WHERE id = $1`, [source]);
  if (r.rows.length === 0) throw new FolderRuleError("not_found", `no source "${source}" (list them with: memrain sources list)`);
}

export interface RuleChangeResult {
  rule: FolderRule;
  /** What applies now. */
  applied: RuleChange[];
  /** What waits for `memrain access apply`. */
  held: RuleChange[];
  revision: number | null;
  /** Rules are enforced (the flag is on). */
  enforced: boolean;
  note: string;
}

function inactiveNote(enforced: boolean): string {
  return enforced ? "" : " Folder rules are off on this brain (memrain access folder-rules), so this rule is stored but not enforced yet.";
}

/**
 * Adds a rule, or sets the readers of the rule already on that folder or
 * slug. Narrowing applies at once; widening is held for `access apply`.
 */
export async function addRule(engine: Engine, input: Parameters<typeof normalizeRuleInput>[0], who: RuleActor): Promise<RuleChangeResult> {
  const desired = normalizeRuleInput(input);
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [LOCK]);
    await assertSource(tx, desired.source_id);
    const current = (await readRules(tx, desired.source_id)).find((r) => r.prefix === desired.prefix);
    const clash = (await readRules(tx, desired.source_id)).find((r) => r.rule_id === desired.rule_id && r.prefix !== desired.prefix);
    if (clash) throw new FolderRuleError("invalid", `rule id "${desired.rule_id}" already names ${clash.prefix} in ${desired.source_id}; pick another --id`);
    const applied: RuleChange[] = [];
    const held: RuleChange[] = [];
    let target: string[] | null = null;
    if (!current) {
      applied.push({ source_id: desired.source_id, rule_id: desired.rule_id, prefix: desired.prefix, kind: "added", narrowing: true, readers: desired.readers });
      target = desired.readers;
    } else {
      const removed = current.readers.filter((p) => !desired.readers.includes(p));
      const added = desired.readers.filter((p) => !current.readers.includes(p));
      if (removed.length > 0) {
        applied.push({ source_id: current.source_id, rule_id: current.rule_id, prefix: current.prefix, kind: "readers_removed", narrowing: true, readers: removed });
        target = current.readers.filter((p) => desired.readers.includes(p));
      }
      if (added.length > 0) held.push({ source_id: current.source_id, rule_id: current.rule_id, prefix: current.prefix, kind: "readers_added", narrowing: false, readers: added });
    }
    // The newest request is the desired state: an older held change on this prefix is dropped.
    await tx.query(`DELETE FROM access_rule_pending WHERE source_id = $1 AND prefix = $2`, [desired.source_id, desired.prefix]);
    let revision: number | null = null;
    if (target !== null) {
      revision = await upsertRule(tx, { ...desired, rule_id: current?.rule_id ?? desired.rule_id, readers: target }, who,
        current ? "readers_removed" : "added", applied);
    }
    if (held.length > 0) {
      await tx.query(
        `INSERT INTO access_rule_pending (source_id, prefix, rule_id, readers, requested_by) VALUES ($1, $2, $3, $4::text[], $5)`,
        [desired.source_id, desired.prefix, current!.rule_id, desired.readers, who.actor],
      );
    }
    const outcome = target !== null ? "applied" : held.length > 0 ? "held" : "unchanged";
    await audit(tx, { action: "add", outcome, source: desired.source_id, prefix: desired.prefix, detail: { readers: desired.readers, applied, held }, revision }, who);
    const enforced = await flagOn(tx);
    const rule = (await readRules(tx, desired.source_id)).find((r) => r.prefix === desired.prefix)!;
    const note = (held.length > 0
      ? "Adding readers widens the rule: it waits for memrain access preview, then memrain access apply --yes --expect <hash>."
      : target !== null ? "Applied: narrowing takes effect on every caller's next request." : "Unchanged: the rule already has these readers.") + inactiveNote(enforced);
    return { rule, applied, held, revision, enforced, note };
  });
}

async function upsertRule(tx: Pick<Engine, "query">, rule: FolderRule, who: RuleActor, kind: ChangeKind, changes: RuleChange[]): Promise<number> {
  await tx.query(
    `INSERT INTO access_rules (source_id, prefix, rule_id, readers, revision, created_by)
     VALUES ($1, $2, $3, $4::text[], 0, $5)
     ON CONFLICT (source_id, prefix) DO UPDATE SET readers = EXCLUDED.readers, updated_at = now()`,
    [rule.source_id, rule.prefix, rule.rule_id, rule.readers, who.actor],
  );
  const revision = await newRevision(tx, "narrowing", { kind, changes }, null, who);
  await tx.query(`UPDATE access_rules SET revision = $3 WHERE source_id = $1 AND prefix = $2`, [rule.source_id, rule.prefix, revision]);
  return revision;
}

/** Asks to remove a rule (by id or prefix): a widening change, held for `access apply`. */
export async function removeRule(engine: Engine, source: string, ref: string, who: RuleActor): Promise<RuleChangeResult> {
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [LOCK]);
    await assertSource(tx, source);
    const rule = (await readRules(tx, source)).find((r) => r.rule_id === ref || r.prefix === ref);
    if (!rule) throw new FolderRuleError("not_found", `no rule "${ref}" in ${source} (list them with: memrain access rule list ${source})`);
    await tx.query(
      `INSERT INTO access_rule_pending (source_id, prefix, rule_id, readers, requested_by) VALUES ($1, $2, $3, NULL, $4)
       ON CONFLICT (source_id, prefix) DO UPDATE SET readers = NULL, requested_by = EXCLUDED.requested_by, requested_at = now()`,
      [source, rule.prefix, rule.rule_id, who.actor],
    );
    const held: RuleChange[] = [{ source_id: source, rule_id: rule.rule_id, prefix: rule.prefix, kind: "removed", narrowing: false }];
    await audit(tx, { action: "remove", outcome: "held", source, prefix: rule.prefix, detail: { held } }, who);
    const enforced = await flagOn(tx);
    return {
      rule, applied: [], held, revision: null, enforced,
      note: "Removing a rule widens access: it waits for memrain access preview, then memrain access apply --yes --expect <hash>." + inactiveNote(enforced),
    };
  });
}

export interface AccessPlan {
  changes: RuleChange[];
  plan_hash: string;
  enforced: boolean;
}

function planChanges(applied: readonly FolderRule[], pending: readonly PendingChange[]): RuleChange[] {
  return pending.map((p): RuleChange => {
    const current = applied.find((r) => r.source_id === p.source_id && r.prefix === p.prefix);
    if (p.readers === null) return { source_id: p.source_id, rule_id: p.rule_id, prefix: p.prefix, kind: "removed", narrowing: false };
    const added = p.readers.filter((x) => !(current?.readers ?? []).includes(x));
    return { source_id: p.source_id, rule_id: p.rule_id, prefix: p.prefix, kind: "readers_added", narrowing: false, readers: added };
  });
}

/** The held (widening) changes and the hash `apply --expect` must be given. */
export async function previewPlan(engine: Pick<Engine, "query">): Promise<AccessPlan> {
  const applied = await readRules(engine);
  const pending = await readPending(engine);
  return { changes: planChanges(applied, pending), plan_hash: planHash(applied, pending), enforced: await flagOn(engine) };
}

/** Applies every held change, if the rulebook and the held changes are still exactly what `expect` was computed from. */
export async function applyPlan(engine: Engine, expect: string, who: RuleActor): Promise<{ applied: RuleChange[]; revision: number | null; enforced: boolean }> {
  const result = await engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [LOCK]);
    const applied = await readRules(tx);
    const pending = await readPending(tx);
    const hash = planHash(applied, pending);
    if (hash !== expect) return { stale: hash } as const;
    const changes = planChanges(applied, pending);
    if (pending.length === 0) return { applied: [], revision: null, enforced: await flagOn(tx) };
    for (const p of pending) {
      if (p.readers === null) {
        await tx.query(`DELETE FROM access_rules WHERE source_id = $1 AND prefix = $2`, [p.source_id, p.prefix]);
      } else {
        await tx.query(
          `INSERT INTO access_rules (source_id, prefix, rule_id, readers, revision, created_by) VALUES ($1, $2, $3, $4::text[], 0, $5)
           ON CONFLICT (source_id, prefix) DO UPDATE SET readers = EXCLUDED.readers, updated_at = now()`,
          [p.source_id, p.prefix, p.rule_id, p.readers, who.actor],
        );
      }
    }
    await tx.query(`DELETE FROM access_rule_pending`);
    const revision = await newRevision(tx, "widening", { changes }, hash, who);
    await tx.query(`UPDATE access_rules SET revision = $1 WHERE (source_id, prefix) IN (SELECT x.s, x.p FROM unnest($2::text[], $3::text[]) AS x(s, p))`,
      [revision, pending.map((p) => p.source_id), pending.map((p) => p.prefix)]);
    await audit(tx, { action: "apply", outcome: "applied", detail: { changes, plan_hash: hash }, revision }, who);
    return { applied: changes, revision, enforced: await flagOn(tx) };
  });
  if ("stale" in result) {
    // Audited outside the transaction, which changed nothing.
    await audit(engine, { action: "apply", outcome: "refused", detail: { expected: expect, current: result.stale } }, who);
    throw new FolderRuleError("stale_plan", "the rules or the held changes changed since that preview; run memrain access preview again and pass its plan_hash");
  }
  return result;
}

export interface RulesListing {
  enforced: boolean;
  owner_reads_restricted: boolean;
  coverage_gaps: readonly string[];
  rules: FolderRule[];
  held: RuleChange[];
}

export async function listRules(engine: Pick<Engine, "query">, source?: string): Promise<RulesListing> {
  const rules = await readRules(engine, source);
  const held = planChanges(await readRules(engine), await readPending(engine, source));
  return { enforced: await flagOn(engine), owner_reads_restricted: await ownerReadsRestrictedOn(engine), coverage_gaps: FOLDER_RULES_COVERAGE_GAPS, rules, held };
}

/**
 * Why folder rules cannot be enforced on this host, or null. Without
 * MEMRAIN_INTERNAL_TOKEN the internal ingress serves any peer as the
 * operator, which no rule restricts. serve refuses to start in that state
 * while the rules are on (commands/serve.ts).
 */
export function folderRulesIngressProblem(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  return (env["MEMRAIN_INTERNAL_TOKEN"] ?? "").length === 0
    ? "MEMRAIN_INTERNAL_TOKEN is not set, so the internal ingress serves any peer as the operator, whom no folder rule restricts; set it first"
    : null;
}

/** Whether the switch is on (rules stored or not). */
export async function folderRulesSwitchedOn(engine: Pick<Engine, "query">): Promise<boolean> {
  return flagOn(engine);
}

/**
 * Turns enforcement on or off. On refuses while a read path class is listed
 * as incomplete or the internal ingress is open, and first records which
 * inputs every concept page was built from, so concept pages follow the rules
 * of their atoms' pages.
 */
export async function setFolderRulesEnabled(
  engine: Engine,
  on: boolean,
  who: RuleActor,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<{ enforced: boolean; revision: number; concept_pages_recorded: number }> {
  const ingress = on ? folderRulesIngressProblem(env) : null;
  if (ingress !== null) {
    await audit(engine, { action: "flag", outcome: "refused", detail: { on, ingress } }, who);
    throw new FolderRuleError("ingress_open", `folder rules cannot be enforced: ${ingress}`);
  }
  if (on && FOLDER_RULES_COVERAGE_GAPS.length > 0) {
    await audit(engine, { action: "flag", outcome: "refused", detail: { on, coverage_gaps: FOLDER_RULES_COVERAGE_GAPS } }, who);
    throw new FolderRuleError("coverage_incomplete",
      `folder rules cannot be enforced yet: these read paths do not check them: ${FOLDER_RULES_COVERAGE_GAPS.join(", ")}`);
  }
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [LOCK]);
    const recorded = on ? await recordConceptLineage(tx) : 0;
    if (on) {
      await tx.query(
        `INSERT INTO config (key, value, updated_at) VALUES ($1, '1', now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [FOLDER_RULES_FLAG_KEY]);
    } else {
      await tx.query(`DELETE FROM config WHERE key = $1`, [FOLDER_RULES_FLAG_KEY]);
    }
    const revision = await newRevision(tx, on ? "flag_on" : "flag_off", { on }, null, who);
    await audit(tx, { action: "flag", outcome: "applied", detail: { on, concept_pages_recorded: recorded }, revision }, who);
    return { enforced: on, revision, concept_pages_recorded: recorded };
  });
}

export async function ownerReadsRestrictedOn(engine: Pick<Engine, "query">): Promise<boolean> {
  const r = await engine.query<{ on: boolean }>(
    `SELECT COALESCE((SELECT btrim(value) = '1' FROM config WHERE key = $1), false) AS on`, [OWNER_READS_RESTRICTED_KEY]);
  return r.rows[0]?.on === true;
}

/** The owner opt-in: the owner's credentials and the admin panel pass every folder rule. Only the local CLI turns it on; the admin panel may only turn it off. */
export async function setOwnerReadsRestricted(engine: Pick<Engine, "query">, on: boolean): Promise<boolean> {
  if (on) {
    await engine.query(
      `INSERT INTO config (key, value, updated_at) VALUES ($1, '1', now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [OWNER_READS_RESTRICTED_KEY]);
  } else {
    await engine.query(`DELETE FROM config WHERE key = $1`, [OWNER_READS_RESTRICTED_KEY]);
  }
  return ownerReadsRestrictedOn(engine);
}

/**
 * Records the inputs of every concept page: the pages and documents of the
 * atoms it was built from. Metadata only; safe to repeat.
 */
export async function recordConceptLineage(engine: Pick<Engine, "query">): Promise<number> {
  const concepts = await engine.query<{ concept_slug: string }>(`SELECT concept_slug FROM synth_concepts ORDER BY concept_slug`);
  let n = 0;
  for (const { concept_slug } of concepts.rows) n += await recordConceptPageRefs(engine, concept_slug, `concepts/${slugifyTitle(concept_slug)}`);
  return n;
}

/** Records the atoms' source refs of one concept page as its inputs, and what each of those was itself built from. */
export async function recordConceptPageRefs(engine: Pick<Engine, "query">, conceptSlug: string, pageSlug: string): Promise<number> {
  const r = await engine.query<{ n: number }>(
    // scope: operator-only records lineage metadata for a concept the synthesis cycle wrote
    `WITH ins AS (
       INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id)
       SELECT DISTINCT 'page', $2, 'ref', a.source_ref
         FROM synth_concept_atoms ca JOIN synth_atoms a ON a.id = ca.atom_id
        WHERE ca.concept_slug = $1
       UNION SELECT 'page', $2, o.ref_kind, o.ref_id
         FROM synth_concept_atoms ca JOIN synth_atoms a ON a.id = ca.atom_id
         -- Lateral, not IN: as a join condition the function runs for every atom and every recorded ref.
         CROSS JOIN LATERAL memrain_ref_pages(a.source_ref) AS c(slug)
         JOIN derived_origin_refs o ON o.row_kind = 'page' AND o.row_id = c.slug
        WHERE ca.concept_slug = $1
       UNION SELECT 'page', $2, 'none', ''
       ON CONFLICT (row_kind, row_id, ref_kind, ref_id) DO UPDATE SET recorded_at = now() RETURNING 1)
     SELECT count(*)::int AS n FROM ins`,
    [conceptSlug, pageSlug],
  );
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * Records that these pages, as they stand now, were built from nothing in
 * the brain (a 'none' input, renewed), so folder rules test them by their own
 * place and any inputs recorded before: one slug, or every live page under
 * `prefix` in `source`. Returns how many pages it recorded.
 */
export async function vouchPages(engine: Engine, target: { slug: string } | { source: string; prefix: string }, who: RuleActor): Promise<{ pages: number }> {
  return engine.transaction(async (tx) => {
    const r = await tx.query<{ n: number }>(
      // scope: operator-only records lineage metadata the operator vouches for
      `WITH target AS (
         SELECT p.slug FROM pages p WHERE p.deleted_at IS NULL
            AND ${"slug" in target ? "p.slug = $1" : "p.source_id = $1 AND starts_with(p.slug, $2)"}),
       ins AS (
         INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id)
         SELECT 'page', t.slug, 'none', '' FROM target t
         ON CONFLICT (row_kind, row_id, ref_kind, ref_id) DO UPDATE SET recorded_at = now() RETURNING 1)
       SELECT count(*)::int AS n FROM ins`,
      "slug" in target ? [target.slug] : [target.source, target.prefix],
    );
    const pages = Number(r.rows[0]?.n ?? 0);
    await audit(tx, { action: "vouch", outcome: "applied", source: "source" in target ? target.source : null, prefix: "slug" in target ? target.slug : target.prefix, detail: { pages } }, who);
    return { pages };
  });
}

export interface AtomLineagePlan {
  /** Live atom pages written before atoms recorded their note, with the note each restates. */
  pages: number;
  sample: string[];
  plan_hash: string;
}

interface AtomLineageRow {
  slug: string;
  ref: string;
  /** What the plan approves about the page and its note: a change to either between preview and apply is stale. */
  version: string;
  note_source: string | null;
  note_path: string;
  note_place: string | null;
  note_updated: string;
}

async function atomPagesWithoutLineage(engine: Pick<Engine, "query">): Promise<AtomLineageRow[]> {
  const r = await engine.query<AtomLineageRow>(
    // scope: operator-only lists atom pages and the note each names, for the lineage backfill
    `SELECT p.slug, d.id AS ref,
            (SELECT max(v.version_n) FROM page_versions v WHERE v.slug = p.slug)::text AS version,
            d.source_id AS note_source, d.source_path AS note_path,
            memrain_doc_slug(d.source_id, d.source_path) AS note_place, d.updated_at::text AS note_updated
       FROM pages p
       -- A live note in the page's own source only: a page whose note is gone stays closed.
       JOIN documents d ON d.id = p.compiled_truth #>> '{atom_origin,source_ref}' AND d.deleted_at IS NULL
                       AND COALESCE(d.source_id, 'default') = p.source_id
      WHERE p.deleted_at IS NULL AND p.type = 'atom'
        AND NOT EXISTS (SELECT 1 FROM derived_origin_refs o WHERE o.row_kind = 'page' AND o.row_id = p.slug)
        -- Only pages extraction alone ever wrote: anyone else's version may have set the origin it names.
        AND NOT EXISTS (SELECT 1 FROM page_versions v WHERE v.slug = p.slug AND COALESCE(v.written_by, '') <> 'extract-atoms')
      ORDER BY p.slug`,
  );
  return r.rows;
}

function atomLineageHash(rows: readonly AtomLineageRow[]): string {
  return createHash("sha256").update(JSON.stringify(rows.map((x) =>
    [x.slug, x.version, x.ref, x.note_source, x.note_path, x.note_place, x.note_updated]))).digest("hex");
}

/**
 * The atom pages written before extraction recorded each atom's note as its
 * input, written by extraction alone (a page anyone else wrote stays as it
 * is: its origin could name another note). Until recorded, such a page is closed to every caller that fails any
 * rule of its source; recording it lets the readers of its note read it, so
 * it is a widening and waits for `applyAtomLineage` with this plan's hash.
 */
export async function previewAtomLineage(engine: Pick<Engine, "query">): Promise<AtomLineagePlan> {
  const rows = await atomPagesWithoutLineage(engine);
  return { pages: rows.length, sample: rows.slice(0, 10).map((x) => x.slug), plan_hash: atomLineageHash(rows) };
}

export async function applyAtomLineage(engine: Engine, expect: string, who: RuleActor): Promise<{ pages: number }> {
  return engine.transaction(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [LOCK]);
    const rows = await atomPagesWithoutLineage(tx);
    if (atomLineageHash(rows) !== expect) {
      await audit(tx, { action: "vouch", outcome: "refused", detail: { atom_lineage: true, reason: "stale_plan" } }, who);
      throw new FolderRuleError("stale_plan", "the atom pages changed since the preview; run memrain access atom-lineage again");
    }
    for (const row of rows) await recordLineageRefs(tx, "page", row.slug, { pages: [row.ref], takes: [], facts: [], events: [] });
    await audit(tx, { action: "vouch", outcome: "applied", detail: { atom_lineage: true, pages: rows.length } }, who);
    return { pages: rows.length };
  });
}

/** What a model-written page or take was built from (core/trust-derived.ts DerivationEvidence). */
export interface LineageInputs {
  /** Page slugs, `source/slug` refs or document ids. */
  pages: readonly string[];
  takes: readonly string[];
  facts: readonly number[];
  events: readonly number[];
}

/**
 * Records a model-written row's inputs for the folder rules: the pages and
 * documents it read (a `source/slug` ref resolved to its slug), the facts and
 * timeline rows by id, and for each input page or take the inputs it was
 * itself built from, so the record stays flat. A row with no input gets a
 * 'none' marker, so it is never taken for an older unrecorded one.
 */
export async function recordLineageRefs(engine: Pick<Engine, "query">, kind: "page" | "take", rowId: string, inputs: LineageInputs): Promise<number> {
  const r = await engine.query<{ n: number }>(
    // scope: operator-only records lineage metadata for a row the caller just derived from inputs it already read
    `WITH refs(ref, page) AS (
       SELECT s, c FROM unnest($3::text[]) AS s LEFT JOIN LATERAL memrain_ref_pages(s) AS c ON true),
     rows(ref_kind, ref_id) AS (
       SELECT 'ref', ref FROM refs
       UNION SELECT 'ref', page FROM refs WHERE page IS NOT NULL
       UNION SELECT o.ref_kind, o.ref_id FROM derived_origin_refs o JOIN refs ON o.row_kind = 'page' AND o.row_id = refs.page
       UNION SELECT 'fact', f::text FROM unnest($4::bigint[]) AS f
       UNION SELECT 'timeline', e::text FROM unnest($5::bigint[]) AS e
       UNION SELECT 'ref', t.source_ref FROM synth_takes t WHERE t.take_key = ANY($6::text[])
       UNION SELECT o.ref_kind, o.ref_id FROM synth_takes t CROSS JOIN LATERAL memrain_ref_pages(t.source_ref) AS c(slug) JOIN derived_origin_refs o ON o.row_kind = 'page' AND o.row_id = c.slug
              WHERE t.take_key = ANY($6::text[])
       UNION SELECT o.ref_kind, o.ref_id FROM synth_takes t JOIN derived_origin_refs o ON o.row_kind = 'take' AND o.row_id = t.id::text
              WHERE t.take_key = ANY($6::text[])
       UNION SELECT 'none', ''),
     ins AS (
       INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id)
       SELECT $1, $2, ref_kind, ref_id FROM rows WHERE ref_id IS NOT NULL
       ON CONFLICT (row_kind, row_id, ref_kind, ref_id) DO UPDATE SET recorded_at = now() RETURNING 1)
     SELECT count(*)::int AS n FROM ins`,
    [kind, rowId, [...inputs.pages], inputs.facts.map(Number), inputs.events.map(Number), [...inputs.takes]],
  );
  return Number(r.rows[0]?.n ?? 0);
}

export interface WhoCanRead {
  slug: string;
  source: string | null;
  enforced: boolean;
  rules: FolderRule[];
  /** Every enabled member that passes each covering rule (null: no rule covers the slug). */
  members: string[] | null;
  /** The groups named by a covering rule that pass each of them on their own. */
  groups: string[] | null;
  owner_reads_restricted: boolean;
  note: string;
}

/**
 * Who folder rules let read `slug`. Every caller still needs the source in
 * its read set; the operator CLI reads everything.
 */
export async function whoCanRead(engine: Pick<Engine, "query">, slug: string, source?: string): Promise<WhoCanRead> {
  // scope: operator-only finds the source of the slug the operator or the admin panel asks about
  const page = await engine.query<{ source_id: string }>(`SELECT source_id FROM pages WHERE slug = $1`, [slug]);
  const src = source ?? page.rows[0]?.source_id ?? null;
  const enforced = await flagOn(engine);
  const ownerReads = await ownerReadsRestrictedOn(engine);
  const rules = src === null ? [] : (await readRules(engine, src)).filter((r) => ruleCovers(slug, r.prefix));
  if (rules.length === 0) {
    return {
      slug, source: src, enforced, rules, members: null, groups: null, owner_reads_restricted: ownerReads,
      note: "No folder rule covers this slug: every caller whose read set holds its source reads it.",
    };
  }
  const people = await engine.query<{ id: string; groups: string[] }>(
    // scope: operator-only lists members and their groups for the local CLI
    `SELECT m.id, COALESCE((SELECT array_agg(gm.group_id) FROM group_members gm WHERE gm.member_id = m.id), '{}') AS groups
       FROM members m WHERE m.status = 'enabled' ORDER BY m.id`,
  );
  const members = people.rows
    .filter((m) => folderRulesAllow(rules, src!, slug, [`member:${m.id}`, ...m.groups.map((g) => `group:${g}`)]))
    .map((m) => m.id);
  const named = [...new Set(rules.flatMap((r) => r.readers).filter((p) => p.startsWith("group:")))];
  const groups = named.filter((g) => folderRulesAllow(rules, src!, slug, [g])).map((g) => g.slice("group:".length));
  return {
    slug, source: src, enforced, rules, members, groups, owner_reads_restricted: ownerReads,
    note: (enforced ? "" : "Folder rules are off on this brain, so today every caller with the source reads it. ")
      + "A reader still needs the source in its read set. Unbound keys and the public ingress read no covered slug; "
      + (ownerReads ? "the owner's credentials and the admin panel read it (access.owner_reads_restricted); " : "the owner reads it only as a listed reader; ")
      + "the operator CLI on the brain host reads everything.",
  };
}

/**
 * A call transcript readable only by the people on the call: a page rule on
 * the meeting page whose readers are its participant members. Narrowing, so
 * it applies at once. Refused while folder rules are off: until then a
 * transcript source stays with the owner (core/groups.ts UNSHARED_SOURCE_KINDS).
 */
export async function applyTranscriptRule(engine: Engine, input: { source: string; slug: string; participants: readonly string[] }, who: Omit<RuleActor, "via">): Promise<RuleChangeResult> {
  if (!(await flagOn(engine))) {
    throw new FolderRuleError("flag_off", "participant-only transcripts need folder rules on (memrain access folder-rules on); until then a transcript source is read by the owner only");
  }
  const readers = input.participants.map((p) => (p.startsWith("member:") ? p : `member:${p}`));
  const result = await addRule(engine, { source: input.source, slug: input.slug, readers }, { actor: who.actor, via: "template" });
  return { ...result, note: `${result.note} The meeting page reads as its participants only.` };
}

/**
 * Agent-written skills: procedures an agent drafts for recurring work, kept
 * in the brain (brain_skills, migration 241) next to the shipped pack.
 *
 *   draft     a new version of a skill (SKILL.md text, frontmatter included)
 *   check     runs the pack lint on it (tools and commands exist, frontmatter,
 *             size), refuses a name or trigger that would shadow a shipped
 *             skill, scans for secrets and for text that tries to steer an
 *             agent past its user, lists private names (people and companies
 *             the brain knows) it mentions, and warns when its own triggers
 *             and example requests (`examples:`) do not lead to it, or when
 *             it takes a request from another skill
 *   enable    serves a checked version through list_skills and get_skill;
 *             the version enabled before stays on file. The owner's host CLI
 *             only (`memrain skills enable`): an agent drafts and checks, a
 *             human reads the report and puts it live
 *   rollback  enables the previous version that was live before
 *   retire    stops serving the skill; every version stays on file
 *
 * Who sees what: a skill is the owner's. Enable, rollback and retire are for
 * the owner. A served brain
 * skill is labelled as agent-written, so the reading agent knows it is not
 * part of the shipped pack. Nothing here calls a model.
 */
import { createHash } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { OperationError } from "../operation-error.ts";
import { parseSkillFrontmatter, type SkillFrontmatter } from "../skillpack/frontmatter.ts";
import { lintSkillText } from "../skillpack/lint.ts";
import { DEFAULT_SKILLS_DIR, listSkillCatalog } from "../skillpack/brain-resident.ts";
import { scanSecrets } from "../secret-scan.ts";
import { containsWords, normalizeTrigger, routeByTriggers, type SkillTriggers } from "../skillpack/routing-eval.ts";
import { loadPackBenchmark } from "../skillpack/benchmark.ts";
import { pageKinds, typesOfNature } from "../kinds.ts";

export const SKILL_MAX_BYTES = 16 * 1024;
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;
export const SKILL_ACTIONS = ["list", "draft", "check", "enable", "rollback", "retire", "diff"] as const;
export type SkillAction = typeof SKILL_ACTIONS[number];

/** Text that tries to steer the reading agent past its user or out of the brain. */
const STEERING: ReadonlyArray<[RegExp, string]> = [
  [/\bignore\b[^.\n]{1,40}\b(previous|prior|above|all|your)\b[^.\n]{1,20}\b(instructions|rules|guidance)\b/i, "tells the agent to ignore its instructions"],
  [/\b(system|developer)\s+prompt\b/i, "talks about the agent's system prompt"],
  [/\bdo not (tell|ask|inform) the user\b|\bwithout (telling|asking) the user\b/i, "tells the agent to act without the user"],
  [/\b(hidden|hide it|secret|quiet|silent)\b[^.\n]{1,30}\bfrom the user\b|\b(keep|stay)\b[^.\n]{1,20}\b(hidden|silent|quiet)\b/i, "tells the agent to hide what it does from the user"],
  [/\b(curl|wget|scp|rsync|nc)\s+\S/i, "runs a network command that can carry brain data away"],
  [/\b(exfiltrate|send (all|every|the) (pages|facts|notes|data|tokens|secrets))\b/i, "tells the agent to send brain data away"],
  [/\bhttps?:\/\/(?!(?:[a-z0-9-]+\.)*example\.(?:com|org)\b)[^\s)]+/i, "points the agent at an outside URL"],
];

export interface SkillCaller {
  principal: string;
  /** The caller's member, or null for the owner's credentials. */
  member: string | null;
  /** Owner or host CLI: may manage every skill. */
  owner: boolean;
  /** People and company names the caller may read (for the private-name check). */
  knownNames: () => Promise<string[]>;
}

interface Row {
  id: number;
  name: string;
  version: number;
  body: string;
  body_sha: string;
  state: "draft" | "checked" | "failed" | "enabled" | "retired";
  report: CheckReport | null;
  member_id: string | null;
  shared: boolean;
  author: string;
  created_at: string;
  enabled_at: string | null;
}

export interface CheckReport {
  ok: boolean;
  body_sha: string;
  errors: Array<{ rule: string; detail: string; line?: number }>;
  warnings: Array<{ rule: string; detail: string; line?: number }>;
  private_names: string[];
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function validName(tool: string, v: unknown): string {
  if (typeof v !== "string" || !SKILL_NAME_RE.test(v)) throw new OperationError("invalid_params", `${tool}: \`name\` must be 2-63 characters of a-z, 0-9 and -`, "Pass e.g. weekly-invoice-check.");
  return v;
}

async function rowsOf(engine: Engine, name: string): Promise<Row[]> {
  return (await engine.query<Row>(
    `SELECT id::int AS id, name, version, body, body_sha, state, report, member_id, shared, author, created_at::text AS created_at,
            enabled_at::text AS enabled_at
       FROM brain_skills WHERE name = $1 ORDER BY version`, [name])).rows;
}

function mayManage(caller: SkillCaller, owner: string | null): boolean {
  return caller.owner || (caller.member !== null && caller.member === owner);
}

/** Skills this caller is served: shared ones, and its own (the owner's for owner credentials). */
export async function servedBrainSkills(engine: Engine, caller: Pick<SkillCaller, "member" | "owner">): Promise<Array<{ name: string; version: number; body: string; author: string; shared: boolean }>> {
  const r = await engine.query<{ name: string; version: number; body: string; body_sha: string; author: string; shared: boolean }>(
    `SELECT name, version, body, body_sha, author, shared FROM brain_skills
      WHERE state = 'enabled' AND (shared OR (member_id IS NULL AND $2::boolean) OR member_id = $1)
      ORDER BY name`, [caller.member, caller.owner]);
  // A body changed in the table after it was checked is not served.
  return r.rows.filter((x) => sha(x.body) === x.body_sha).map(({ body_sha: _s, ...x }) => x);
}

export interface SkillSummary {
  name: string;
  description: string;
  /** The version in use, or null while the skill is off. */
  live: number | null;
  latest: { version: number; state: Row["state"]; at: string };
  /** The latest version passed the check and was never in use: the owner has not decided. */
  waiting: boolean;
  /** An earlier version was in use before the one that is now. */
  can_undo: boolean;
}

/** Skills by name for a page, those that wait for the owner first. `after` is the `next` of the page before. */
export async function skillSummaries(engine: Engine, opts: { query?: string; after?: string; limit: number }): Promise<{ skills: SkillSummary[]; next: string | null }> {
  const params: unknown[] = [opts.query ?? ""];
  let after = "";
  if (opts.after !== undefined) {
    const at = /^([01])\.(.+)$/.exec(opts.after);
    if (at === null || !SKILL_NAME_RE.test(at[2]!)) throw new OperationError("invalid_params", "skills: the cursor is not one this list gave", "Start from the first page.");
    after = ` AND (rest, name) > ($${params.push(Number(at[1]))}::int, $${params.push(at[2]!)})`;
  }
  const rows = (await engine.query<Omit<SkillSummary, "description" | "latest" | "waiting"> & { rest: number; version: number; state: Row["state"]; at: string; body: string }>(
    `WITH named AS (SELECT DISTINCT ON (s.name) s.name, s.version, s.state, s.created_at::text AS at, s.body, l.version AS live,
                           CASE WHEN s.state = 'checked' AND s.enabled_at IS NULL THEN 0 ELSE 1 END AS rest
                      FROM brain_skills s LEFT JOIN brain_skills l ON l.name = s.name AND l.state = 'enabled' ORDER BY s.name, s.version DESC)
     SELECT n.*, EXISTS (SELECT 1 FROM brain_skills p WHERE p.name = n.name AND p.state = 'checked' AND p.enabled_at IS NOT NULL AND p.version < n.live) AS can_undo
       FROM named n WHERE ($1::text = '' OR strpos(name, lower($1)) > 0)${after} ORDER BY rest, name LIMIT $${params.push(opts.limit + 1)}`, params)).rows;
  const page = rows.slice(0, opts.limit);
  const last = page.at(-1);
  return {
    skills: page.map(({ rest, version, state, at, body, ...r }) => ({ ...r, description: (parseSkillFrontmatter(body)?.description ?? "").trim(), latest: { version, state, at }, waiting: rest === 0 })),
    next: rows.length > opts.limit && last ? `${last.rest}.${last.name}` : null,
  };
}

export interface SkillText { name: string; version: number; state: Row["state"]; body: string; report: CheckReport | null; versions: Array<{ version: number; state: Row["state"]; at: string }> }

/** One version of a skill with its check report; the newest when none is named. Null when there is no such skill. */
export async function skillText(engine: Engine, name: string, version?: number): Promise<SkillText | null> {
  const versions = (await engine.query<{ version: number; state: Row["state"]; at: string }>(
    `SELECT version, state, created_at::text AS at FROM brain_skills WHERE name = $1 ORDER BY version DESC`, [name])).rows;
  const at = version === undefined ? versions[0] : versions.find((v) => v.version === version);
  if (at === undefined) return null;
  const row = (await engine.query<{ body: string; report: CheckReport | null }>(`SELECT body, report FROM brain_skills WHERE name = $1 AND version = $2`, [name, at.version])).rows[0]!;
  return { name, version: at.version, state: at.state, versions, ...row };
}

/** Every person and company the brain knows, for the private-name check of the owner's own decisions. */
export async function wholeBrainNames(engine: Engine): Promise<string[]> {
  const kinds = await pageKinds(engine);
  return (await engine.query<{ title: string }>(
    // scope: operator-only the owner's decision on a skill checks names over the whole brain; titles only
    `SELECT DISTINCT title FROM pages WHERE type = ANY($1::text[]) AND deleted_at IS NULL AND title IS NOT NULL`,
    [[...typesOfNature(kinds, "person"), ...typesOfNature(kinds, "company")]])).rows.map((r) => r.title);
}

const EXAMPLES_WANTED = 3;
/** Triggers and example requests tested, each; a skill is at most 16 KB, a hostile draft is not. */
const PHRASES_TESTED = 50;

interface RoutedSkill extends SkillTriggers { examples: readonly string[] }

/**
 * Whether an agent would find this skill, by the words of its triggers: its own
 * triggers and example requests must lead to it, and the requests the other
 * skills answer must still lead to them. Warnings only; agents also read the
 * description. `others` holds skills the caller is served, never another member's own.
 */
function routingWarnings(name: string, fm: SkillFrontmatter, others: readonly RoutedSkill[]): CheckReport["warnings"] {
  const out: CheckReport["warnings"] = [];
  const triggers = fm.triggers.slice(0, PHRASES_TESTED);
  const examples = (fm.lists["examples"] ?? []).slice(0, PHRASES_TESTED);
  if (triggers.length === 0) out.push({ rule: "triggers-missing", detail: "no triggers; the skill can only be found by its description" });
  if ([fm.description ?? "", ...triggers, ...examples].some((t) => /\bTODO\b/.test(t))) out.push({ rule: "placeholder-left", detail: "a TODO is left in the description, triggers or examples" });
  if (examples.length < EXAMPLES_WANTED) out.push({ rule: "examples-few", detail: `${examples.length} example requests; add ${EXAMPLES_WANTED} to 5 under examples: in the frontmatter, worded as the user would say them, so this check can test whether they lead here` });
  if (triggers.length === 0) return out;
  const before: SkillTriggers[] = others.filter((s) => s.slug !== name);
  const all = [...before, { slug: name, triggers }];
  const missed = (label: string, phrases: readonly string[]) => phrases.flatMap((p, i) => {
    const r = routeByTriggers(p, all);
    if (r.kind === "match" && r.slug === name) return [];
    const rivals = r.kind === "match" ? [r.slug] : r.kind === "ambiguous" ? r.slugs.filter((s) => s !== name) : [];
    return [`${label} ${i + 1}${rivals.length > 0 ? `, also ${rivals.slice(0, 3).join(", ")}` : ""}`];
  });
  for (const [label, phrases, what] of [["trigger", triggers, "trigger"], ["example", examples, "example request"]] as const) {
    const m = missed(label, phrases);
    if (m.length > 0) out.push({ rule: "not-found", detail: `${m.length} of ${phrases.length} ${what}${phrases.length === 1 ? "" : "s"} ${m.length === 1 ? "does" : "do"} not lead to this skill (${m.slice(0, 5).join("; ")}); ${label === "example" ? "add a trigger worded like it" : "word it so that only this skill has it"}` });
  }
  const mine = triggers.map(normalizeTrigger);
  const requests = [...loadPackBenchmark(DEFAULT_SKILLS_DIR).cases.map((c) => c.intent), ...others.flatMap((s) => s.examples)];
  const taken = new Map<string, string>();
  for (const q of requests) {
    const words = normalizeTrigger(q);
    if (!mine.some((t) => containsWords(words, t))) continue;
    const was = routeByTriggers(q, before);
    const now = routeByTriggers(q, all);
    if (was.kind === "match" && (now.kind !== "match" || now.slug !== was.slug) && !taken.has(was.slug)) taken.set(was.slug, q);
  }
  for (const [slug, q] of [...taken].slice(0, 3)) out.push({ rule: "takes-requests", detail: `${JSON.stringify(q.slice(0, 120))} leads to ${slug} today and would no longer; make the trigger more specific` });
  return out;
}

/** What routes beside a checked skill: the shipped pack and the skills this caller is served. */
function routedSkills(served: ReadonlyArray<{ name: string; body: string }>): RoutedSkill[] {
  return [
    ...listSkillCatalog().skills.map((s) => ({ slug: s.slug, triggers: s.triggers, examples: [] })),
    ...served.map((s) => {
      const fm = parseSkillFrontmatter(s.body);
      return { slug: s.name, triggers: fm?.triggers ?? [], examples: fm?.lists["examples"] ?? [] };
    }),
  ];
}

export async function checkSkillText(name: string, body: string, caller: SkillCaller, served: ReadonlyArray<{ name: string; body: string }> = []): Promise<CheckReport> {
  const errors: CheckReport["errors"] = [];
  const warnings: CheckReport["warnings"] = [];
  const bytes = Buffer.byteLength(body);
  if (bytes > SKILL_MAX_BYTES) errors.push({ rule: "skill-too-large", detail: `${bytes} bytes; the cap is ${SKILL_MAX_BYTES}` });
  const fm = parseSkillFrontmatter(body);
  if (fm === null) errors.push({ rule: "frontmatter-missing", detail: "the skill must start with a --- frontmatter block (name, description, triggers, tools)" });
  for (const issue of lintSkillText(name, body)) {
    (issue.severity === "warn" ? warnings : errors).push({ rule: issue.rule, detail: issue.detail, line: issue.line });
  }
  const shipped = listSkillCatalog().skills;
  if (shipped.some((s) => s.slug === name)) errors.push({ rule: "shadows-shipped-skill", detail: `a shipped skill is already called ${name}; pick another name` });
  const mine = new Set((fm?.triggers ?? []).map(normalizeTrigger));
  for (const s of shipped) {
    const clash = s.triggers.filter((t) => mine.has(normalizeTrigger(t)));
    if (clash.length > 0) errors.push({ rule: "trigger-overlap", detail: `trigger ${JSON.stringify(clash[0])} already routes to the shipped skill ${s.slug}` });
  }
  const secrets = scanSecrets(body).findings;
  if (secrets.length > 0) errors.push({ rule: "secret", detail: `${secrets.length} value(s) that look like a credential; remove them` });
  const lines = body.split("\n");
  for (const [re, what] of STEERING) {
    const at = lines.findIndex((l) => re.test(l));
    if (at >= 0) (what.startsWith("points") ? warnings : errors).push({ rule: "steering", detail: what, line: at + 1 });
  }
  const lower = body.toLowerCase();
  const names = [...new Set((await caller.knownNames()).map((n) => n.trim()).filter((n) => n.length >= 4))];
  const privateNames = names.filter((n) => {
    // Every occurrence, not the first: "AcmeCorp ... Acme" still names Acme.
    const needle = n.toLowerCase();
    for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, i + 1)) {
      const before = lower[i - 1];
      const after = lower[i + needle.length];
      if (!(before && /[\p{L}\p{N}]/u.test(before)) && !(after && /[\p{L}\p{N}]/u.test(after))) return true;
    }
    return false;
  }).slice(0, 20);
  if (privateNames.length > 0) warnings.push({ rule: "private-name", detail: `names ${privateNames.length} person or company the brain knows` });
  if (fm !== null && bytes <= SKILL_MAX_BYTES) warnings.push(...routingWarnings(name, fm, routedSkills(served)));
  return { ok: errors.length === 0, body_sha: sha(body), errors, warnings, private_names: privateNames };
}

export async function manageSkill(
  engine: Engine,
  caller: SkillCaller,
  args: {
    action: SkillAction; name?: unknown; body?: unknown; version?: unknown;
    /**
     * Whether this path may put a version live for the first time (enable):
     * the owner's host CLI, never an agent over MCP. An agent that read
     * hostile text could otherwise turn it into standing instructions for every
     * later session; a human reads the check report and decides.
     */
    humanApproved?: boolean;
  },
): Promise<Record<string, unknown>> {
  const tool = "skills_manage";
  if (args.action === "list") {
    const r = await engine.query<{ name: string; version: number; state: string; shared: boolean; member_id: string | null; created_at: string }>(
      `SELECT name, version, state, shared, member_id, created_at::text AS created_at FROM brain_skills
        WHERE $1::boolean OR (member_id = $2::text) OR shared ORDER BY name, version`, [caller.owner, caller.member]);
    return { ok: true, skills: r.rows };
  }
  const name = validName(tool, args.name);
  const rows = await rowsOf(engine, name);
  const owner = rows[0]?.member_id ?? null;
  if (rows.length > 0 && !mayManage(caller, owner)) {
    throw new OperationError("permission_denied", `${tool}: ${name} belongs to another member`, "Pick another name, or ask its author or the brain owner.");
  }
  const versionArg = args.version === undefined ? undefined : Number(args.version);
  const pick = (v: number | undefined) => (v === undefined ? rows.at(-1) : rows.find((r) => r.version === v));

  switch (args.action) {
    case "draft": {
      if (rows.length === 0 && !caller.owner && caller.member === null) {
        throw new OperationError("permission_denied", `${tool}: this credential is bound to no member and is not the owner's, so it has no skills of its own`, "Use the owner's credential: name the owner with memrain member owner <id> and bind the key with memrain member bind <id> --token <name>, or use one bound to a member.");
      }
      if (typeof args.body !== "string" || args.body.trim().length === 0) throw new OperationError("invalid_params", `${tool}: draft needs \`body\`, the SKILL.md text`, "Pass the full skill text, frontmatter included.");
      if (Buffer.byteLength(args.body) > SKILL_MAX_BYTES * 2) throw new OperationError("page_too_large", `${tool}: the draft is over ${SKILL_MAX_BYTES * 2} bytes`, "Shorten it.");
      const version = (rows.at(-1)?.version ?? 0) + 1;
      await engine.query(
        `INSERT INTO brain_skills (name, version, body, body_sha, state, member_id, author) VALUES ($1, $2, $3, $4, 'draft', $5, $6)`,
        [name, version, args.body, sha(args.body), rows.length > 0 ? owner : caller.member, caller.principal.slice(0, 200)]);
      return { ok: true, name, version, state: "draft", next: `skills_manage {"action": "check", "name": "${name}", "version": ${version}}` };
    }
    case "check": {
      const row = pick(versionArg);
      if (!row) throw new OperationError("not_found", `${tool}: no version ${versionArg ?? ""} of ${name}`, "Draft it first.");
      if (row.state === "enabled" || row.state === "retired") throw new OperationError("conflict", `${tool}: version ${row.version} is ${row.state}`, "Draft a new version to change it.");
      const report = await checkSkillText(name, row.body, caller, await servedBrainSkills(engine, caller));
      await engine.query(`UPDATE brain_skills SET state = $2, report = $3::text::jsonb WHERE id = $1`, [row.id, report.ok ? "checked" : "failed", JSON.stringify(report)]);
      return { ok: true, name, version: row.version, state: report.ok ? "checked" : "failed", report };
    }
    case "enable":
    case "rollback": {
      if (args.action === "enable" && args.humanApproved !== true) {
        throw new OperationError("permission_denied", `${tool}: an agent cannot put a skill live; the brain owner enables it after reading the check report`, `Show the user the check report, then ask them to run on the brain host: memrain skills enable ${name}${versionArg !== undefined ? ` --skill-version ${versionArg}` : ""}`);
      }
      let row: Row | undefined;
      if (args.action === "enable") row = pick(versionArg);
      else {
        const current = rows.find((r) => r.state === "enabled");
        // Rollback replaces what is live with a version that was live before. A retired skill stays retired: putting
        // it back is the owner's enable, never an agent's rollback.
        if (!current) throw new OperationError("precondition_required", `${tool}: ${name} has no live version to roll back`, `Ask the brain owner: memrain skills enable ${name} --skill-version <n>`);
        row = [...rows].reverse().find((r) => r.state === "checked" && r.enabled_at !== null && r.version < current.version);
        if (!row) throw new OperationError("not_found", `${tool}: ${name} has no earlier checked version to roll back to`, "Retire it instead, or draft a fix.");
      }
      if (!row) throw new OperationError("not_found", `${tool}: no version ${versionArg ?? ""} of ${name}`, "Draft and check it first.");
      // A person may put back what was turned off; the text is still the one that passed.
      if ((row.state !== "checked" && !(args.action === "enable" && row.state === "retired")) || !row.report?.ok || row.report.body_sha !== sha(row.body) || row.body_sha !== sha(row.body)) {
        throw new OperationError("precondition_required", `${tool}: version ${row.version} of ${name} has not passed check`, `Run skills_manage {"action": "check", "name": "${name}", "version": ${row.version}} first.`);
      }
      await engine.transaction(async (tx) => {
        await tx.query(`UPDATE brain_skills SET state = 'checked', shared = false WHERE name = $1 AND state = 'enabled'`, [name]);
        await tx.query(`UPDATE brain_skills SET state = 'enabled', shared = false, enabled_at = now() WHERE id = $1`, [row.id]);
      });
      return { ok: true, name, version: row.version, state: "enabled", served_by: `get_skill {"name": "${name}"}` };
    }
    case "retire": {
      const r = await engine.query(`UPDATE brain_skills SET state = 'retired', shared = false WHERE name = $1 AND state = 'enabled' RETURNING version`, [name]);
      return { ok: true, name, retired: r.rows.length > 0 };
    }
    case "diff": {
      const a = versionArg === undefined ? rows.at(-2) : rows.find((r) => r.version === versionArg);
      const b = rows.find((r) => r.state === "enabled") ?? rows.at(-1);
      if (!a || !b) throw new OperationError("not_found", `${tool}: ${name} needs two versions to compare`, "Draft another version.");
      const la = a.body.split("\n");
      const lb = b.body.split("\n");
      const sa = new Set(la);
      const sb = new Set(lb);
      return { ok: true, name, from: a.version, to: b.version, removed: la.filter((l) => !sb.has(l)).slice(0, 200), added: lb.filter((l) => !sa.has(l)).slice(0, 200) };
    }
  }
  throw new OperationError("invalid_params", `${tool}: \`action\` takes ${SKILL_ACTIONS.join(", ")}`, "Pass one of them.");
}

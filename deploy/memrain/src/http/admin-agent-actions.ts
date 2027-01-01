/**
 * "What apps may do" in Admin: the owner's rules for agents, the actions apps
 * reported, and the skills apps wrote.
 *
 *   GET  /admin/api/agent-actions/rules                  the live rules, the ready sets and which one is in place
 *   POST …/rules, …/rules/set, …/rules/:id/remove        change them
 *   GET  …/actions?q=&cursor=&limit=                     reported actions, newest first
 *   POST …/actions/:id/confirm {minutes?}                the owner says a report is right; minutes by repeating the number shown
 *   GET  …/skills?q=&cursor=&limit=, …/skills/:name?version=
 *   POST …/skills/:name/check|enable {version}, …/rollback, …/retire
 *
 * Dispatched from handleAdminApi after its gates. What lets an app do more asks
 * for the passkey (AGENT_ACTIONS_STEP_UP; a confirmed refund or lower amount
 * gives a budget its money back, so it asks too). Nothing here calls a model.
 *
 * An app's own words (a summary, a skill's text) go back as data for the page
 * to show as plain text.
 */
import { confirmAction, ledgerEntries, type LedgerCaller } from "../core/actions/ledger.ts";
import {
  addRule, BUDGET_WINDOWS, isAgentVerb, isRecipientClass, POLICY_DECISIONS, readRules, retireRule, silencedBy, type BudgetWindow, type NewRule, type PolicyDecision,
} from "../core/actions/policy.ts";
import { applyPreset, POLICY_PRESETS, presetInPlace } from "../core/actions/presets.ts";
import type { Engine } from "../core/engine/interface.ts";
import { OperationError } from "../core/operation-error.ts";
import { manageSkill, skillSummaries, skillText, wholeBrainNames, type SkillAction } from "../core/skills-store/store.ts";

const BASE = "/admin/api/agent-actions";
const BY = "admin";

export const isAgentActionsPath = (p: string): boolean => p.startsWith(`${BASE}/`);
/** Every change of a rule, and what puts a skill's text in front of apps. Turning a skill off stays open. */
export const AGENT_ACTIONS_STEP_UP: readonly RegExp[] = [/^\/admin\/api\/agent-actions\/rules(?:\/|$)/, /^\/admin\/api\/agent-actions\/skills\/[^/]+\/(?:enable|rollback)$/];

const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const bad = (message: string): Response => json({ error: "invalid", message }, 400);

/** A page's size and cursor from the address, or what is wrong with them. */
function pageOf(url: URL): { limit: number; cursor: string | undefined; query: string | undefined } | Response {
  const limit = Number(url.searchParams.get("limit") ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) return bad("limit must be a whole number from 1 to 500");
  return { limit, cursor: url.searchParams.get("cursor") ?? undefined, query: url.searchParams.get("q")?.trim().slice(0, 200) || undefined };
}

async function rulesPage(engine: Engine): Promise<Record<string, unknown>> {
  const [rules, set] = [await readRules(engine, null, true), await presetInPlace(engine)];
  return {
    rules: rules.map((r) => ({ ...r, from_set: set?.rule_ids.includes(r.id) ?? false, silenced_by: silencedBy(r, rules)?.id ?? null })),
    set: set === null ? null : { name: set.name, complete: set.complete },
  };
}

const OWNER: LedgerCaller = { principal: BY, member: null, owner: true, readSources: undefined, writeSource: "default" };

/** One page of reported actions. `any` is false only when there is none at all. */
async function actionsPage(engine: Engine, url: URL): Promise<Response> {
  const page = pageOf(url);
  if (page instanceof Response) return page;
  const since = new Date(0);
  try {
    const rows = await ledgerEntries(engine, OWNER, { since, limit: page.limit + 1, ...(page.query ? { query: page.query } : {}), ...(page.cursor ? { before: page.cursor } : {}) });
    const shown = rows.slice(0, page.limit);
    return json({
      actions: shown,
      next_cursor: rows.length > page.limit ? shown.at(-1)!["action_id"] : null,
      any: rows.length > 0 || (await ledgerEntries(engine, OWNER, { since, limit: 1 })).length > 0,
    });
  } catch (e) {
    if (e instanceof OperationError) return bad("This page is not one of the list any more. Load the list again.");
    throw e;
  }
}

async function skillsPage(engine: Engine, url: URL): Promise<Response> {
  const page = pageOf(url);
  if (page instanceof Response) return page;
  try {
    const { skills, next } = await skillSummaries(engine, { limit: page.limit, ...(page.query ? { query: page.query } : {}), ...(page.cursor ? { after: page.cursor } : {}) });
    return json({ skills, next_cursor: next, any: skills.length > 0 || (await skillSummaries(engine, { limit: 1 })).skills.length > 0 });
  } catch (e) {
    if (e instanceof OperationError) return bad("This page is not one of the list any more. Load the list again.");
    throw e;
  }
}

async function skillTextPage(engine: Engine, url: URL, name: string): Promise<Response> {
  const asked = url.searchParams.get("version");
  if (asked !== null && !/^\d{1,9}$/.test(asked)) return bad("version must be a whole number");
  const text = await skillText(engine, name, asked === null ? undefined : Number(asked));
  return text === null ? json({ error: "not_found" }, 404) : json(text);
}

/** What the store refuses, in words for a person: its own are written for an agent. */
const REFUSED: Readonly<Record<string, string>> = {
  "enable:precondition_required": "This version has not passed the check, so it stays off.",
  "check:conflict": "This version was used already. An app has to write a new one to change it.",
  "rollback:precondition_required": "This skill is off, so there is nothing to undo.",
  "rollback:not_found": "No earlier version was in use. Turn the skill off instead.",
};
const STATUS: Readonly<Record<string, number>> = { not_found: 404, permission_denied: 403, invalid_params: 400 };

async function changeSkill(engine: Engine, action: SkillAction, name: string, version: number | undefined): Promise<Response> {
  try {
    const r = await manageSkill(engine, { principal: BY, member: null, owner: true, knownNames: () => wholeBrainNames(engine) }, { action, name, ...(version === undefined ? {} : { version }), humanApproved: true });
    if (action === "retire" && r["retired"] === false) return json({ error: "not_found" }, 404);
    return json(r);
  } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    const message = REFUSED[`${action}:${e.code}`];
    return json({ error: e.code, ...(message === undefined ? {} : { message }) }, STATUS[e.code] ?? 409);
  }
}

const text = (v: unknown, max: number): string | null | undefined => {
  if (v === undefined || v === null || (typeof v === "string" && v.trim() === "")) return null;
  return typeof v === "string" && v.trim().length <= max ? v.trim() : undefined;
};
const money = (v: unknown): number | null | undefined => {
  if (v === undefined || v === null) return null;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e12 ? Math.round(v * 100) / 100 : undefined;
};

/** A new rule from the page, or the sentence that says what is wrong. */
function parseRule(b: Record<string, unknown>): NewRule | string {
  const verb = b["verb"];
  if (verb !== "any" && !isAgentVerb(verb)) return "Choose what the rule is about.";
  const decision = b["decision"];
  if (typeof decision !== "string" || !(POLICY_DECISIONS as readonly string[]).includes(decision)) return "Choose what apps may do.";
  const recipient = b["recipient"] ?? null;
  if (recipient !== null && !isRecipientClass(recipient)) return "Choose whom it is for from the list.";
  const merchant = text(b["merchant"], 200);
  const note = text(b["note"], 300);
  if (merchant === undefined) return "The name of the shop or service is too long.";
  if (note === undefined) return "The note is too long. Use at most 300 characters.";
  const max = money(b["max_amount"]);
  const budget = money(b["budget_amount"]);
  if (max === undefined || budget === undefined) return "An amount must be a number of 0 or more.";
  const window = b["budget_window"] ?? null;
  if ((window === null) !== (budget === null) || (window !== null && !(BUDGET_WINDOWS as readonly unknown[]).includes(window))) return "A limit over time needs an amount and a day, a week or a month.";
  const currency = typeof b["currency"] === "string" ? b["currency"].trim().toUpperCase() : "";
  const amounts = max !== null || budget !== null;
  if (amounts && !/^[A-Z]{3}$/.test(currency)) return "An amount needs a currency of three letters, such as EUR.";
  const free = b["without_asking"] === true;
  if (free && decision !== "allow") return "Only what apps may do can go without asking.";
  return {
    verb, decision: decision as PolicyDecision, merchant, recipient, currency: amounts ? currency : null, max_amount: max, budget_window: window as BudgetWindow | null, budget_amount: budget,
    enforce: budget !== null && b["enforce"] === true, member_id: null, note, approval: free ? "none" : "default",
  };
}

export async function handleAdminAgentActions(req: Request, url: URL, engine: Engine, fresh: () => Promise<boolean>): Promise<Response | null> {
  const p = url.pathname.slice(BASE.length);
  const get = req.method === "GET";
  if (!get && req.method !== "POST") return null;
  if (get && p === "/rules") return json({ ...await rulesPage(engine), sets: POLICY_PRESETS.map(({ name, summary }) => ({ name, summary })) });
  if (get && p === "/actions") return actionsPage(engine, url);
  if (get && p === "/skills") return skillsPage(engine, url);
  const skill = /^\/skills\/([a-z0-9-]{1,63})(?:\/(check|enable|rollback|retire))?$/.exec(p);
  if (get) return skill && skill[2] === undefined ? skillTextPage(engine, url, skill[1]!) : null;

  const body = await req.json().catch(() => null) as Record<string, unknown> | null;
  if (body === null || typeof body !== "object") return bad("The request could not be read.");

  if (p === "/rules") {
    const rule = parseRule(body);
    if (typeof rule === "string") return bad(rule);
    const r = await addRule(engine, rule, BY);
    return json({ rule: r.rule, replaced: r.replaced, silenced_by: r.silenced_by, silences: r.silences });
  }
  if (p === "/rules/set") {
    const set = typeof body["name"] === "string" ? await applyPreset(engine, body["name"]) : null;
    return set === null ? json({ error: "not_found" }, 404) : json({ rules: set.rules, retired: set.retired });
  }
  const removed = /^\/rules\/(\d{1,15})\/remove$/.exec(p);
  if (removed) return await retireRule(engine, Number(removed[1])) ? json({ removed: Number(removed[1]) }) : json({ error: "not_found" }, 404);

  const action = /^\/actions\/(act_[0-9a-f]{24})\/confirm$/.exec(p);
  if (action) {
    const minutes = body["minutes"];
    if (minutes !== undefined && (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 0)) return bad("minutes must be a whole number");
    // The owner confirms what the page showed: an undo only as an undo, and then with the passkey.
    const undone = body["undone"] === true;
    const may = await fresh();
    if (undone && !may) return json({ error: "reauth_required" }, 403);
    try {
      const done = await confirmAction(engine, action[1]!, minutes as number | undefined, undone ? "reversed" : "done", may);
      return done === null ? json({ error: "not_found" }, 404) : json({ status: done.status, amount: done.amount, minutes: done.minutes });
    } catch (e) {
      if (!(e instanceof OperationError)) throw e;
      if (e.code === "precondition_required") return json({ error: "reauth_required" }, 403);
      return json({ error: "conflict", message: "The app reports something else now than this page shows. Load the list again." }, 409);
    }
  }
  if (!skill || skill[2] === undefined) return null;
  const version = body["version"];
  const what = skill[2] as SkillAction;
  if ((what === "enable" || what === "check") && !(typeof version === "number" && Number.isInteger(version) && version >= 1)) return bad("version must be the one you read");
  return changeSkill(engine, what, skill[1]!, version as number | undefined);
}

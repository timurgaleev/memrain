// "What apps may do": the owner's rules, the actions apps reported and the
// skills they wrote, as the page words them, and the calls that read them. Kept
// free of DOM and React so the root test runner can load it.
import { fmtInt } from "./format.ts";

export type Decision = "allow" | "ask" | "deny";
export type Recipient = "self" | "household" | "known" | "new";
export type Period = "day" | "week" | "month";

export interface RuleAsked {
  verb: string;
  decision: Decision;
  merchant: string | null;
  recipient: Recipient | null;
  currency: string | null;
  max_amount: number | null;
  budget_window: Period | null;
  budget_amount: number | null;
  enforce: boolean;
  approval: "default" | "none";
}
export interface AgentRule extends RuleAsked {
  id: number;
  note: string | null;
  /** Part of the ready set in use, not one the owner wrote. */
  from_set: boolean;
  /** The rule that always answers before this one. */
  silenced_by: number | null;
}
export interface RulesReport { rules: AgentRule[]; set: { name: string; complete: boolean } | null }

export interface AgentAction {
  action_id: string;
  verb: string;
  status: string;
  summary: string;
  counterparty: string | null;
  harness: string | null;
  currency: string | null;
  spent: number | null;
  saved: number | null;
  saved_period: string | null;
  claim_basis: string;
  minutes_saved: number | null;
  minutes_confirmed: boolean;
  superseded_by: string | null;
  /** The amount it replaces, which still counts against a limit until the owner confirms this one. */
  corrects?: { spent: number; currency: string } | null;
  hold_amount: number | null;
  happened_at: string;
}

export type SkillState = "draft" | "checked" | "failed" | "enabled" | "retired";
export interface SkillRow {
  name: string;
  description: string;
  live: number | null;
  latest: { version: number; state: SkillState; at: string };
  waiting: boolean;
  can_undo: boolean;
}
export interface SkillFinding { rule: string; detail: string; line?: number }
export interface SkillReport { ok: boolean; errors: SkillFinding[]; warnings: SkillFinding[]; private_names: string[] }
export interface SkillText { name: string; version: number; state: SkillState; body: string; report: SkillReport | null; versions: Array<{ version: number; state: SkillState; at: string }> }

export interface CursorPage { q: string; cursor: string | null; limit: number }
/** `any` is false when there is nothing at all, with or without a search. */
interface Listed { next_cursor: string | null; any: boolean }

type Call = <T>(path: string, init?: RequestInit) => Promise<T>;
const paged = ({ q, cursor, limit }: CursorPage) => `?${new URLSearchParams({ ...(q ? { q } : {}), ...(cursor ? { cursor } : {}), limit: String(limit) })}`;

/** The reads, and the changes to a skill. `base` is where the routes are. */
export const agentWorkCalls = (call: Call, base: string) => ({
  rules: () => call<RulesReport>(`${base}/rules`),
  actions: (p: CursorPage) => call<Listed & { actions: AgentAction[] }>(`${base}/actions${paged(p)}`),
  skills: (p: CursorPage) => call<Listed & { skills: SkillRow[] }>(`${base}/skills${paged(p)}`),
  skill: (name: string, version: number | null) => call<SkillText>(`${base}/skills/${encodeURIComponent(name)}${version === null ? "" : `?version=${version}`}`),
  changeSkill: (name: string, action: SkillChange, version?: number) =>
    call<Record<string, unknown>>(`${base}/skills/${encodeURIComponent(name)}/${action}`, { method: "POST", body: JSON.stringify(version === undefined ? {} : { version }) }),
});
export type SkillChange = "check" | "enable" | "rollback" | "retire";
export type AgentWorkCalls = ReturnType<typeof agentWorkCalls>;

/** The parts of the page, each with an address of its own. */
export const AGENT_PARTS: ReadonlyArray<readonly [id: string, title: string]> = [["rules", "Rules"], ["actions", "What apps did"], ["skills", "Skills apps wrote"]];

/** What a rule can be about, as it stands after "apps may …" and after "apps never …", and as a name. */
const VERBS: ReadonlyMap<string, readonly [does: string, name: string]> = new Map([
  ["any", ["do anything outside Memrain", "Action"]],
  ["send", ["send messages", "Message"]],
  ["publish", ["publish posts or pages", "Publication"]],
  ["spend", ["spend money", "Payment"]],
  ["delete", ["delete things", "Deletion"]],
  ["sign_up", ["sign up for accounts", "New account"]],
  ["call", ["make phone calls", "Phone call"]],
  ["book", ["make bookings", "Booking"]],
  ["cancel", ["cancel bookings or contracts", "Cancellation"]],
  ["dispute", ["dispute charges", "Dispute"]],
  ["submit", ["submit forms", "Form"]],
  ["return", ["return purchases", "Return"]],
  ["use", ["use services or vouchers", "Use of a service"]],
  ["renew", ["renew contracts", "Renewal"]],
  ["remind", ["remind people", "Reminder"]],
  ["other", ["do things of no kind named here", "Other action"]],
]);
const does = (verb: string) => VERBS.get(verb)?.[0] ?? verb;
export const verbName = (verb: string) => VERBS.get(verb)?.[1] ?? verb;
export const VERB_CHOICES: ReadonlyArray<readonly [verb: string, text: string]> = [...VERBS].map(([v, [text]]) => [v, text]);

export const RECIPIENTS: ReadonlyArray<readonly [Recipient, string]> = [
  ["self", "only you"], ["household", "your household"], ["known", "people you know"], ["new", "new people"],
];
const whom = (r: Recipient) => RECIPIENTS.find(([id]) => id === r)![1];
/** Kinds that reach somebody; the rest are done for somebody. */
const REACHES = new Set(["send", "call", "publish", "remind"]);

/** Kinds that touch money or an account: allowed, an app still asks each time unless the rule says otherwise (core/actions/policy.ts). */
export const ASKS_EACH_TIME: ReadonlySet<string> = new Set(["spend", "cancel", "sign_up", "dispute", "renew", "book"]);
/** Of these a limit in the rule is enough: up to it an app does not ask. */
const LIMIT_IS_ENOUGH: ReadonlySet<string> = new Set(["renew", "book"]);
/** Whether a rule that allows `verb` still asks each time, when it does not say otherwise. */
export const asksEachTime = (verb: string, limited: boolean): boolean => verb === "any" || (ASKS_EACH_TIME.has(verb) && !(limited && LIMIT_IS_ENOUGH.has(verb)));
/** Kinds the form offers amounts for. */
export const HAS_AMOUNT: ReadonlySet<string> = new Set(["any", "spend", "sign_up", "book", "renew"]);

const money = (amount: number, currency: string | null) => `${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${currency ?? ""}`.trim();

/** One rule as a person would say it. */
export function ruleText(r: RuleAsked): string {
  const to = r.recipient === null ? "" : r.verb === "any" ? ` that reaches ${whom(r.recipient)}` : `${REACHES.has(r.verb) ? " to" : " for"} ${whom(r.recipient)}`;
  const what = `${does(r.verb)}${to}${r.merchant === null ? "" : ` at ${r.merchant}`}`;
  const total = r.budget_window === null || r.budget_amount === null ? null : `${money(r.budget_amount, r.currency)} a ${r.budget_window}`;
  if (r.decision !== "allow") {
    const first = r.decision === "deny" ? `Apps never ${what}.` : `Apps ask you before they ${what}.`;
    return r.decision === "deny" || total === null ? first : `${first} ${r.enforce ? `More than ${total} is refused.` : `The limit is ${total}.`}`;
  }
  const free = r.approval === "none";
  const limits = [r.max_amount === null ? "" : `up to ${money(r.max_amount, r.currency)} each time`, total === null ? "" : `up to ${total}`].filter(Boolean).join(" and ");
  const said = [`Apps may ${what}${limits && `, ${limits}`}${free ? `${limits && ","} without asking you` : ""}.`];
  const asks = !free && asksEachTime(r.verb, limits !== "");
  if (asks) said.push(r.verb === "any" ? "For money and accounts they still ask you each time." : "They still ask you each time.");
  else if (!free && !limits) said.push("If it costs money, they ask you.");
  else if (r.max_amount !== null && r.enforce) said.push(`Above ${money(r.max_amount, r.currency)} they ask you.`);
  else if (limits && !r.enforce) said.push("Above that they ask you.");
  if (total !== null && r.enforce) said.push(`More than ${total} is refused.`);
  return said.join(" ");
}

/** The ready sets, in the page's words; the server knows their rules (core/actions/presets.ts). */
export const SETS: ReadonlyArray<{ id: string; name: string; about: string }> = [
  { id: "ask-first", name: "Ask me first", about: "Apps ask you before everything they do outside Memrain." },
  { id: "draft-only", name: "Only prepare", about: "Apps never send, publish, pay or call. They ask you before anything else." },
  { id: "only-me", name: "Free for what reaches only me", about: "Apps may do what reaches only you, such as a mail to yourself. They ask you before everything else." },
];

const STATUS: Readonly<Record<string, string>> = {
  proposed: "Suggested, not done", reserved: "Started, no result reported yet", done: "Done", failed: "Did not work", cancelled: "Cancelled", reversed: "Undone",
};
const PERIOD: Readonly<Record<string, string>> = { monthly: " a month", yearly: " a year" };

/** What an app said about one action, with who confirmed it: an app's figure is never shown as a fact. */
export function actionFacts(a: AgentAction): string[] {
  const open = a.status === "reserved" || a.status === "proposed";
  const figures = [
    a.spent === null ? "" : `spent ${money(a.spent, a.currency)}`,
    a.saved === null ? "" : `saved ${money(a.saved, a.currency)}${PERIOD[a.saved_period ?? ""] ?? ""}`,
  ].filter(Boolean);
  const sure = (yes: boolean, text: string) => `${text} (${yes ? "confirmed" : "the app's own figure"})`;
  return [
    a.superseded_by === null ? STATUS[a.status] ?? a.status : "Corrected by a later report",
    ...(a.counterparty === null ? [] : [a.counterparty]),
    ...(a.harness === null ? [] : [`by ${a.harness}`]),
    ...(a.hold_amount !== null && open ? [`${money(a.hold_amount, a.currency)} set aside`] : []),
    ...(a.corrects ? [`corrects ${money(a.corrects.spent, a.corrects.currency)} to ${money(a.spent ?? 0, a.currency ?? a.corrects.currency)} and frees the limit once it is confirmed`] : []),
    ...(figures.length === 0 ? [] : [sure(a.claim_basis === "confirmed", figures.join(", "))]),
    ...(a.minutes_saved === null ? [] : [sure(a.minutes_confirmed, `saved ${fmtInt(a.minutes_saved)} ${a.minutes_saved === 1 ? "minute" : "minutes"}`)]),
  ];
}

/** What the owner can still confirm about an action, or null: that it is right, with the minutes shown, or that it was undone. */
export function confirmable(a: AgentAction): { undone: true } | { minutes?: number } | null {
  if (a.superseded_by !== null || a.claim_basis === "none") return null;
  const amount = (a.spent !== null || a.saved !== null) && a.claim_basis !== "confirmed";
  if (a.status === "reversed") return amount ? { undone: true } : null;
  if (a.status !== "done") return null;
  const minutes = a.minutes_saved !== null && !a.minutes_confirmed;
  return minutes ? { minutes: a.minutes_saved! } : amount ? {} : null;
}

export const VERSION_STATE: Readonly<Record<SkillState, string>> = {
  draft: "written, not checked", checked: "passed the check", failed: "did not pass the check", enabled: "on", retired: "turned off",
};

/** The state of a skill in one badge. */
export function skillBadge(s: SkillRow): { text: string; on: boolean } {
  if (s.waiting) return { text: "Waits for you", on: false };
  return s.live === null ? { text: "Off", on: false } : { text: "On", on: true };
}

const FOUND: Readonly<Record<string, string>> = {
  "skill-too-large": "The text is too long.",
  "frontmatter-missing": "The block at the top with the name and the description is missing.",
  "shadows-shipped-skill": "Memrain already has a skill with this name.",
  "trigger-overlap": "It would answer requests that a skill of Memrain already answers.",
  secret: "It holds something that looks like a password or a key.",
  "private-name": "It names people or companies from your memory.",
};

/** One line of the check, in words. What has no words of its own stays as the check wrote it. */
export function findingText(f: SkillFinding): string {
  const text = FOUND[f.rule] ?? `${f.rule === "steering" ? "It " : ""}${f.detail}`.replace(/^[a-z]/, (c) => c.toUpperCase()).replace(/([^.!?])$/, "$1.");
  return f.line === undefined ? text : `Line ${f.line}: ${text}`;
}

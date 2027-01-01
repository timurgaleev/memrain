/**
 * The value card: what this brain holds and has done in the last 30 days, as
 * rows that are each measured, switched off with the setting that turns it on,
 * or unavailable with the reason (never a 0 standing in for a number that
 * could not be read). Counts only, no estimate
 * of its own: the agent-reported minutes and money come from the ledger
 * (ledger.ts) with their claim basis kept apart, never summed into one figure.
 *
 * Read by `memrain value` on the brain host and the admin Home card, both
 * whole-brain views for the owner. Nothing here calls a model.
 */
import type { Engine } from "../engine/interface.ts";
import { loopsExtractEnabled } from "../loops/extract.ts";
import { MADE } from "../spend-report.ts";
import { ledgerTotals, type LedgerTotals } from "./ledger.ts";

export const VALUE_WINDOW_DAYS = 30;

export type ValueRowId = "conversations" | "pages" | "links" | "facts" | "lookups_served" | "brought_up" | "loops_closed" | "learned_items" | "agent_actions" | "model_spend";

export interface ValueRow {
  id: ValueRowId;
  label: string;
  status: "measured" | "off" | "unavailable";
  value?: Record<string, unknown>;
  cause?: string;
  /** The setting that switches a row that is off on. */
  turn_on?: string;
}

export interface ValueCard {
  generated_at: string;
  window_days: number;
  state: "complete" | "degraded";
  rows: ValueRow[];
}

const LABELS: Record<ValueRowId, string> = {
  conversations: "Conversations saved",
  pages: "Pages",
  links: "Links between pages",
  facts: "Facts kept",
  lookups_served: "Lookups served",
  brought_up: "Pages brought up on their own",
  loops_closed: "Open loops closed",
  learned_items: "Things the background runs learned",
  agent_actions: "Outside actions agents recorded",
  model_spend: "Paid model spend",
};

export async function buildValueCard(engine: Engine, now = new Date()): Promise<ValueCard> {
  const since = new Date(now.getTime() - VALUE_WINDOW_DAYS * 86_400_000);
  const sinceIso = since.toISOString();
  const one = async <T>(sql: string, params: unknown[] = []) => (await engine.query<T>(sql, params)).rows[0]!;
  // A string is the setting that turns a row on.
  const measures: Array<[ValueRowId, () => Promise<Record<string, unknown> | string>]> = [
    ["conversations", async () => {
      // scope: operator-only whole-brain counts for the owner's value card (host CLI, admin)
      const r = await one<{ total: number; new: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE created_at >= $1::timestamptz)::int AS new FROM pages WHERE type = 'conversation' AND deleted_at IS NULL`, [sinceIso]);
      return { total: r.total, new_in_window: r.new };
    }],
    ["pages", async () => {
      // scope: operator-only whole-brain counts for the owner's value card (host CLI, admin)
      const r = await one<{ total: number; new: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE created_at >= $1::timestamptz)::int AS new FROM pages WHERE deleted_at IS NULL`, [sinceIso]);
      return { total: r.total, new_in_window: r.new };
    }],
    ["links", async () => {
      // scope: operator-only whole-brain counts for the owner's value card (host CLI, admin)
      const r = await one<{ total: number; new: number }>(
        `SELECT count(*)::int AS total, count(*) FILTER (WHERE l.written_at >= $1::timestamptz)::int AS new
           FROM links l JOIN pages f ON f.slug = l.source_slug JOIN pages t ON t.slug = l.target_slug WHERE f.deleted_at IS NULL AND t.deleted_at IS NULL`, [sinceIso]);
      return { total: r.total, new_in_window: r.new };
    }],
    ["facts", async () => {
      // scope: operator-only whole-brain counts for the owner's value card (host CLI, admin)
      const r = await one<{ active: number; new: number }>(
        `SELECT count(*) FILTER (WHERE forgotten_at IS NULL AND (valid_until IS NULL OR valid_until >= current_date))::int AS active,
                count(*) FILTER (WHERE written_at >= $1::timestamptz)::int AS new FROM entity_facts`, [sinceIso]);
      return { active: r.active, new_in_window: r.new };
    }],
    ["lookups_served", async () => {
      // scope: operator-only whole-brain counts for the owner's value card (host CLI, admin)
      const r = await one<{ n: number }>(`SELECT COALESCE(sum(count), 0)::int AS n FROM search_telemetry WHERE date >= $1`, [sinceIso.slice(0, 10)]);
      return { searches: r.n };
    }],
    ["brought_up", async () => {
      // scope: operator-only whole-brain counts for the owner's value card (host CLI, admin)
      const r = await one<{ pages: number; opened: number }>(
        `SELECT count(*)::int AS pages, count(*) FILTER (WHERE p.last_retrieved_at > v.first_at)::int AS opened
           FROM (SELECT slug, min(volunteered_at) AS first_at FROM context_volunteer_events WHERE volunteered_at >= $1::timestamptz GROUP BY slug) v
           LEFT JOIN pages p ON p.slug = v.slug AND p.deleted_at IS NULL`, [sinceIso]);
      // Without the stamp of a page's last read nobody knows whether it was opened.
      return { pages: r.pages, opened: process.env.MEMRAIN_TRACK_RETRIEVAL === "0" ? null : r.opened };
    }],
    ["loops_closed", async () => {
      // scope: operator-only whole-brain counts for the owner's value card (host CLI, admin)
      const r = await one<{ n: number; open: number }>(
        `SELECT count(*) FILTER (WHERE closed_at >= $1::timestamptz AND closed_by IS DISTINCT FROM 'staleness')::int AS n, count(*) FILTER (WHERE status = 'open')::int AS open FROM open_loops`, [sinceIso]);
      if (r.n === 0 && r.open === 0 && !loopsExtractEnabled()) return "MEMRAIN_LOOPS_EXTRACT";
      return { closed_in_window: r.n, open_now: r.open };
    }],
    ["learned_items", async () => {
      // scope: operator-only whole-brain counts for the owner's value card (host CLI, admin)
      const r = await one<{ kept: number; undone: number; pending: number }>(
        `SELECT count(*) FILTER (WHERE state = 'kept')::int AS kept, count(*) FILTER (WHERE state = 'undone')::int AS undone,
                count(*) FILTER (WHERE state = 'pending')::int AS pending FROM learned_items WHERE happened_at >= $1::timestamptz`, [sinceIso]);
      return { kept: r.kept, undone: r.undone, pending: r.pending };
    }],
    ["agent_actions", async () => {
      const t: LedgerTotals = await ledgerTotals(engine, { principal: "host", member: null, owner: true, readSources: undefined, writeSource: "default" }, since, { now });
      return { done: t.actions, by_verb: t.by_verb, minutes_saved: t.minutes_saved, money: t.money, holds: t.holds, note: "agent-reported amounts, by claim basis; never added together" };
    }],
    ["model_spend", async () => {
      // scope: operator-only whole-brain counts for the owner's value card (host CLI, admin)
      const r = await one<{ cents: string; calls: number; unknown: number }>(
        `SELECT COALESCE(sum(spend_cents), 0)::text AS cents, count(*)::int AS calls,
                count(*) FILTER (WHERE spend_cents IS NULL OR cost_incomplete OR (spend_cents = 0 AND input_tokens IS NULL))::int AS unknown
           FROM mcp_spend_log WHERE created_at >= $1::timestamptz AND ${MADE}`, [sinceIso]);
      return { usd: Math.round(Number(r.cents)) / 100, calls: r.calls, unknown_calls: r.unknown };
    }],
  ];
  const rows: ValueRow[] = [];
  for (const [id, measure] of measures) {
    try {
      const value = await measure();
      rows.push({ id, label: LABELS[id], ...(typeof value === "string" ? { status: "off", turn_on: value } : { status: "measured", value }) });
    } catch (e) {
      rows.push({ id, label: LABELS[id], status: "unavailable", cause: (e instanceof Error ? e.message : String(e)).slice(0, 200) });
    }
  }
  return { generated_at: now.toISOString(), window_days: VALUE_WINDOW_DAYS, state: rows.every((r) => r.status !== "unavailable") ? "complete" : "degraded", rows };
}

export function renderValueCard(card: ValueCard): string {
  const out = [`What this brain holds and did in the last ${card.window_days} days (measured; ${card.state})`, ""];
  for (const r of card.rows) {
    if (r.status === "off") { out.push(`${r.label}: off (memrain config set ${r.turn_on} 1)`); continue; }
    if (r.status !== "measured") { out.push(`${r.label}: unavailable (${r.cause})`); continue; }
    const v = r.value!;
    switch (r.id) {
      case "conversations":
      case "links":
      case "pages": out.push(`${r.label}: ${v.total} (${v.new_in_window} new)`); break;
      case "facts": out.push(`${r.label}: ${v.active} active (${v.new_in_window} new)`); break;
      case "lookups_served": out.push(`${r.label}: ${v.searches}`); break;
      case "brought_up": out.push(`${r.label}: ${v.pages}${v.opened === null ? "" : ` (${v.opened} opened afterwards)`}`); break;
      case "loops_closed": out.push(`${r.label}: ${v.closed_in_window} (${v.open_now} open now)`); break;
      case "learned_items": out.push(`${r.label}: ${v.kept} kept, ${v.undone} undone, ${v.pending} waiting`); break;
      case "agent_actions": {
        const m = v.minutes_saved as { confirmed: number; estimated: number };
        out.push(`${r.label}: ${v.done} (minutes saved: ${m.confirmed} confirmed, ${m.estimated} estimated)`);
        for (const c of v.money as LedgerTotals["money"]) out.push(`  ${c.currency}: spent ${JSON.stringify(c.spent)}, saved ${JSON.stringify(c.saved)}`);
        break;
      }
      case "model_spend": out.push(`${r.label}: $${(v.usd as number).toFixed(2)} over ${v.calls} calls${(v.unknown_calls as number) > 0 ? `, ${v.unknown_calls} with no known cost` : ""}`); break;
    }
  }
  return out.join("\n");
}

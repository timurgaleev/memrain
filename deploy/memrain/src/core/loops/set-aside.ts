/**
 * "What Memrain set aside": the loops closed without the owner's answer (the
 * reply judge's `not_reply_needed`; for a promise or decision read out of a
 * page, `staleness` when it was no longer current, `transactional` when it
 * came from automated mail and `llm_resolved` when a later message settled
 * it) or by a tap or reply in Telegram
 * (`owner_not_needed`, `owner_done`), and the open ones they postponed
 * (`later`), listed for the owner and brought back.
 *
 * The owner sees and changes only loops in their write scope (telegram/actions.ts
 * actorFor: the owner's read set without any source someone else holds), under
 * the folder rules, without what the digest would hide (owner-only and lineage
 * closed pages). Bringing one back is reopenJudgedLoop, so the judge leaves it
 * until a newer message arrives.
 */
import type { Engine } from "../engine/interface.ts";
import { runWithIsolation } from "../member-isolation.ts";
import { closedPageSlugs } from "../owner-only.ts";
import { localDateTime } from "../daemons/cron.ts";
import { actorFor, applyLoopAction, isPostponed, type Actor } from "../telegram/actions.ts";
import { itemParts } from "../digest/content.ts";
import { digestTimeZone } from "../digest/daemon.ts";
import { shownReason } from "./reply-judge.ts";
import { closedLoops, loopsById, postponedLoops, type OpenLoopRow } from "./store.ts";

export type SetAsideKind = "judge" | "not_needed" | "done" | "later";
export const SET_ASIDE_KINDS: readonly SetAsideKind[] = ["judge", "not_needed", "done", "later"];
type ClosedKind = Exclude<SetAsideKind, "later">;
const CLOSED_BY: Record<ClosedKind, readonly string[]> = {
  judge: ["not_reply_needed", "staleness", "transactional", "llm_resolved"], not_needed: ["owner_not_needed"], done: ["owner_done"],
};
export const SET_ASIDE_PAGE = 25;
/** Such a loop may still carry the judge's reason for keeping it, so its own is given here. */
const SETTLED_REASON = "looks settled by a later message";

export interface SetAsideItem {
  id: number;
  kind: SetAsideKind;
  /** Who it is from or for, without an address; null when the loop names nobody. */
  name: string | null;
  /** The subject, or the loop's summary without addresses when it has no subject. */
  subject: string;
  /** Null for one postponed: it is still open. */
  closed_at: string | null;
  /** The day a postponed one comes back; null for a closed one. */
  back_on: string | null;
  /** The judge's reason without its evidence slug, for the owner only; null for a close from Telegram. */
  reason: string | null;
  /** Who closed or postponed it: Memrain's judge, or the person. */
  closed_by: "memrain" | "you";
}

export interface SetAsidePage {
  items: SetAsideItem[];
  next_cursor: string | null;
}

export function isSetAsideKind(v: unknown): v is SetAsideKind {
  return typeof v === "string" && (SET_ASIDE_KINDS as readonly string[]).includes(v);
}

const ADDRESS = /(?<!\s)\s*<[^<>\s@]+@[^<>\s]+>|\b[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+/g;
/** A stored summary as a person reads it. */
export const withoutAddresses = (text: string): string => text.replace(ADDRESS, "").replace(/\s+/g, " ").trim();

function toItem(l: OpenLoopRow, operator: boolean): SetAsideItem {
  const kind: SetAsideKind = l.status === "open" ? "later" : (Object.keys(CLOSED_BY) as ClosedKind[]).find((k) => CLOSED_BY[k].includes(l.closed_by ?? "")) ?? "judge";
  const parts = itemParts(l);
  return {
    id: l.id,
    kind,
    name: parts?.name ?? null,
    subject: parts?.subject ?? withoutAddresses(l.summary),
    closed_at: l.closed_at,
    back_on: kind === "later" ? l.snoozed_until : null,
    reason: l.closed_by === "llm_resolved" ? SETTLED_REASON : kind === "judge" && (operator || l.closed_by !== "not_reply_needed") ? shownReason(l.reply_check_reason) : null,
    closed_by: kind === "judge" ? "memrain" : "you",
  };
}

/**
 * The brain owner acting from the admin; null when the owner has no live
 * access. The scope never reaches a source someone else holds, also where the
 * owner reads such a source.
 */
export async function setAsideActor(engine: Engine): Promise<Actor | null> {
  return actorFor(engine, null);
}

/** Rows the actor may see: the digest's diary, owner-only and lineage fences after the SQL scope. */
async function visible<T extends OpenLoopRow>(engine: Engine, actor: Actor, rows: T[]): Promise<T[]> {
  const closed = await closedPageSlugs(engine, rows.flatMap((l) => (l.page_slug === null ? [] : [l.page_slug])), actor.access.remote);
  return rows.filter((l) => l.page_slug === null || !closed.has(l.page_slug));
}

/** Batches one page reads at most: a long run of hidden rows ends in a cursor, not in a long wait. */
const MAX_BATCHES = 10;

/**
 * At most `limit` rows the actor may see, from `read` batch by batch. The
 * cursor follows the last row read or shown, so hidden rows neither stop the
 * paging nor leave a page empty while there is more to show.
 */
export async function visiblePage<T extends OpenLoopRow & { cursor: string }>(
  engine: Engine, actor: Actor, limit: number, from: string | null, read: (cursor: string | null, limit: number) => Promise<T[]>,
): Promise<{ rows: T[]; next: string | null }> {
  const out: T[] = [];
  let cursor = from;
  for (let i = 0; i < MAX_BATCHES && out.length < limit; i++) {
    const rows = await read(cursor, limit + 1);
    const batch = rows.slice(0, limit);
    for (const row of await visible(engine, actor, batch)) {
      if (out.length === limit) return { rows: out, next: out[limit - 1]!.cursor };
      out.push(row);
    }
    if (rows.length <= limit) return { rows: out, next: null };
    cursor = batch[limit - 1]!.cursor;
  }
  return { rows: out, next: cursor };
}

/** One page of the actor's loops closed as `kind`, most recently closed first; the postponed ones, the next back first. */
export async function listSetAside(
  engine: Engine, actor: Actor, kind: SetAsideKind, opts: { cursor?: string | null; limit?: number } = {},
): Promise<SetAsidePage> {
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? SET_ASIDE_PAGE), 1), 100);
  const excludeDiary = actor.access.remote;
  return runWithIsolation(actor.access.isolation, actor.access.folder, async () => {
    const page = await visiblePage(engine, actor, limit, opts.cursor ?? null, (cursor, n) => (kind === "later"
      ? postponedLoops(engine, actor.writeScope, { limit: n, cursor, excludeDiary })
      : closedLoops(engine, actor.writeScope, { closedBy: CLOSED_BY[kind], limit: n, cursor, excludeDiary })));
    const items = page.rows.map((l) => toItem(l, actor.recipient === "operator"));
    if (kind !== "later") return { items, next_cursor: page.next };
    // Days in the reader's own zone: the browser may be in another.
    const tz = digestTimeZone();
    return { items: items.map((i) => ({ ...i, back_on: i.back_on === null ? null : localDateTime(new Date(i.back_on), tz).date })), next_cursor: page.next };
  });
}

/** Where a loop stands for the actor: on their list, postponed, or closed some way a reopen undoes; null for any other, and for one they may not see. */
export async function loopState(engine: Engine, actor: Actor, id: number): Promise<"open" | "postponed" | "closed" | null> {
  return runWithIsolation(actor.access.isolation, actor.access.folder, async () => {
    const rows = await closedLoops(engine, actor.writeScope, {
      closedBy: Object.values(CLOSED_BY).flat(), limit: 1, ids: [id], excludeDiary: actor.access.remote,
    });
    if ((await visible(engine, actor, rows)).length > 0) return "closed" as const;
    // Under the Later list's own rules, so what it does not show cannot be brought back by its number.
    const later = await postponedLoops(engine, actor.writeScope, { limit: 1, ids: [id], excludeDiary: actor.access.remote });
    if ((await visible(engine, actor, later)).length > 0) return "postponed" as const;
    const [now] = await loopsById(engine, actor.writeScope, [id]);
    return now?.status === "open" && !isPostponed(now) && (await visible(engine, actor, [now])).length > 0 ? "open" as const : null;
  });
}

/**
 * Put one loop back on the actor's list. `not_found` for a loop they may not
 * see or that was closed some other way, `already_open` when it is open.
 */
export async function bringBack(engine: Engine, actor: Actor, id: number): Promise<"reopened" | "already_open" | "not_found"> {
  const seen = await loopState(engine, actor, id);
  if (seen === null) return "not_found";
  if (seen === "open") return "already_open";
  const r = await applyLoopAction(engine, actor, "reopen", [id]);
  return r.changed.length > 0 ? "reopened" : r.already.length > 0 ? "already_open" : "not_found";
}

/**
 * One page with every open promise of a person: what they owe, what others owe
 * them, what waits for their answer, and what nobody followed up ("Still
 * open?"), as the morning digest divides them (store.ts openPromises). Closed
 * and postponed ones are in set-aside.ts.
 *
 * A person sees here only what they may also change: loops in their write scope
 * (telegram/actions.ts actorFor) that are their own, under their isolation and
 * folder rules, without pages closed to them. No total is given: it would need
 * the whole list read through the last of these tests, or count hidden ones.
 */
import type { Engine } from "../engine/interface.ts";
import { ownerMemberId } from "../brain-owner.ts";
import { linkReaderOf, sourceLinks } from "../connectors/source-link.ts";
import { addDays, localDateTime, localDayStart } from "../daemons/cron.ts";
import { displayName, itemParts } from "../digest/content.ts";
import { digestTimeZone } from "../digest/daemon.ts";
import { runWithIsolation } from "../member-isolation.ts";
import type { Actor } from "../telegram/actions.ts";
import { visiblePage, withoutAddresses } from "./set-aside.ts";
import { openPromises, parsePromiseCursor, type PromiseSection, type TimeBounds } from "./store.ts";

export const PROMISE_PAGE = 50;
/** What a promise was read out of (open_loops.kind). */
export const PROMISE_KINDS = ["mail", "chat", "meeting", "calendar", "note", "file"] as const;
export type PromiseKind = (typeof PROMISE_KINDS)[number];
/** The first five go by the due day (`week`: today and the next 7 days), the others by the day it was said or came in. */
export const PROMISE_WHENS = ["late", "today", "week", "undated", "last_7", "last_30", "older"] as const;
export type PromiseWhen = (typeof PROMISE_WHENS)[number];
/** Words of a search that count; more only make it slower. */
const MAX_WORDS = 8;

export interface PromiseItem {
  id: number;
  /** Who it is from or for, without an address; null when the promise names nobody. */
  name: string | null;
  what: string;
  /** Days in the reader's own zone: the browser may be in another. */
  since: string;
  due: string | null;
  late: boolean;
  kind: string;
  page: string | null;
  /** The original mail, chat, event or document, when it lies in the person's own account. */
  source_url: string | null;
}

export interface PromiseList { items: PromiseItem[]; next_cursor: string | null }

const span = (from: string | undefined, to: string | undefined, at: (day: string) => string): TimeBounds =>
  ({ ...(from === undefined ? {} : { from: at(from) }), ...(to === undefined ? {} : { to: at(to) }) });

/** The bounds `when` stands for on the day `today` in `tz`. */
function boundsOf(when: PromiseWhen, today: string, tz: string): Pick<Parameters<typeof openPromises>[2], "since" | "due"> {
  const day = (n: number) => addDays(today, n);
  const start = (d: string) => localDayStart(d, tz).toISOString();
  const due = (from?: string, to?: string) => ({ due: { days: span(from, to, (d) => `${d}T00:00:00.000Z`), times: span(from, to, start) } });
  switch (when) {
    case "late": return due(undefined, today);
    case "today": return due(today, day(1));
    case "week": return due(today, day(8));
    case "undated": return { due: "none" };
    case "last_7": return { since: span(day(-7), undefined, start) };
    case "last_30": return { since: span(day(-30), undefined, start) };
    case "older": return { since: span(undefined, day(-30), start) };
  }
}

/** One page of the actor's open promises in `section`, narrowed by what it was read out of, by date and by words. */
export async function listPromises(
  engine: Engine, actor: Actor, section: PromiseSection,
  opts: { kind?: PromiseKind | null; when?: PromiseWhen | null; q?: string; cursor?: string | null; limit?: number; now?: Date } = {},
): Promise<PromiseList> {
  // Every page goes by the moment of the first: a day that begins in between moves no promise past the reader.
  const now = (opts.cursor ? parsePromiseCursor(opts.cursor)?.asOf : undefined) ?? opts.now ?? new Date();
  const tz = digestTimeZone();
  const today = localDateTime(now, tz).date;
  // Late is said of today, on every page.
  const lateBefore = localDateTime(opts.now ?? new Date(), tz).date;
  const reader = { member: null, ownerMember: await ownerMemberId(engine) };
  const filters = {
    ...(opts.kind ? { kinds: [opts.kind] } : {}),
    ...(opts.when ? boundsOf(opts.when, today, tz) : {}),
    words: (opts.q ?? "").split(/\s+/).filter(Boolean).slice(0, MAX_WORDS),
  };
  return runWithIsolation(actor.access.isolation, actor.access.folder, async () => {
    const page = await visiblePage(engine, actor, opts.limit ?? PROMISE_PAGE, opts.cursor ?? null, (cursor, limit) =>
      openPromises(engine, actor.writeScope, { ...filters, section, reader, now, cursor, limit, excludeDiary: actor.access.remote }));
    const links = await sourceLinks(engine, await linkReaderOf(engine, null), page.rows.flatMap((l) => l.page_slug ?? [])).catch((e: unknown) => {
      // The promises matter more than their links.
      console.error("[promises] links to the originals left out:", e instanceof Error ? e.message : e);
      return new Map<string, { url: string }>();
    });
    const items = page.rows.map((l): PromiseItem => {
      const parts = itemParts(l);
      const due = l.due_at === null ? null : l.dueIsDate ? l.due_at.slice(0, 10) : localDateTime(new Date(l.due_at), tz).date;
      return {
        id: l.id,
        name: parts?.name ?? (l.counterparty ? displayName(l.counterparty) || null : null),
        what: parts?.subject ?? withoutAddresses(l.summary),
        since: localDateTime(new Date(l.since), tz).date,
        due,
        late: due !== null && due < lateBefore,
        kind: l.kind,
        page: l.page_slug,
        source_url: l.page_slug === null ? null : links.get(l.page_slug)?.url ?? null,
      };
    });
    return { items, next_cursor: page.next };
  });
}

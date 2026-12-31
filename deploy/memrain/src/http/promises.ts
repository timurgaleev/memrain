/**
 * The page of open promises (core/loops/promises.ts), for the admin:
 *
 *   GET  <prefix>?section=owe|owed|waiting|ask&kind=&when=&q=&cursor=   one page, the one due first leads
 *   POST <prefix>/act   {id, action: done | not_needed | later | reopen, days?: how long later puts it off, answer?: the one reopen takes back}
 *
 * Mounted at /admin/api/loops/promises, behind the gates of set-aside.ts. The buttons are those of a digest item (digest-routes.ts
 * askedAction, takeAction) without a digest: the promise is looked up again on
 * each click, and one the owner may not see or change is `not_found`.
 */
import type { Engine } from "../core/engine/interface.ts";
import { runWithIsolation } from "../core/member-isolation.ts";
import { listPromises, PROMISE_KINDS, PROMISE_WHENS, type PromiseKind, type PromiseWhen } from "../core/loops/promises.ts";
import { loopState } from "../core/loops/set-aside.ts";
import { loopsById, parsePromiseCursor, PROMISE_SECTIONS, type OpenLoopRow, type PromiseSection } from "../core/loops/store.ts";
import { actorFor, isPostponed, localDay } from "../core/telegram/actions.ts";
import { askedAction, readBody, takeAction } from "./digest-routes.ts";

const MAX_QUERY = 200;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const oneOf = <T extends string>(all: readonly T[], v: string | null): v is T => v !== null && (all as readonly string[]).includes(v);

/** What the page shows in place of the buttons; `closed`: some other way, which it cannot undo. */
const stateOf = (l: OpenLoopRow): "open" | "later" | "done" | "not_needed" | "closed" =>
  isPostponed(l) ? "later" : l.status === "open" ? "open" : l.closed_by === "owner_done" ? "done" : l.closed_by === "owner_not_needed" ? "not_needed" : "closed";

/** Null when `url` is not under `prefix`. */
export async function handlePromises(req: Request, url: URL, prefix: string, engine: Engine): Promise<Response | null> {
  const p = url.pathname;
  if (p !== prefix && p !== `${prefix}/act`) return null;
  if (req.method !== (p === prefix ? "GET" : "POST")) return json({ error: "not_found" }, 404);
  const actor = await actorFor(engine, null);
  if (p === prefix) {
    const [section, kind, when, cursor] = ["section", "kind", "when", "cursor"].map((k) => url.searchParams.get(k) || null) as [string | null, string | null, string | null, string | null];
    const q = url.searchParams.get("q") ?? "";
    if (!oneOf<PromiseSection>(PROMISE_SECTIONS, section)) return json({ error: "invalid_section" }, 400);
    if (kind !== null && !oneOf<PromiseKind>(PROMISE_KINDS, kind)) return json({ error: "invalid_kind" }, 400);
    if (when !== null && !oneOf<PromiseWhen>(PROMISE_WHENS, when)) return json({ error: "invalid_when" }, 400);
    if (q.length > MAX_QUERY) return json({ error: "invalid_query" }, 400);
    if (cursor !== null && (parsePromiseCursor(cursor)?.asOf.getTime() ?? Infinity) > Date.now()) return json({ error: "invalid_cursor" }, 400);
    if (actor === null) return json({ items: [], next_cursor: null });
    return json(await listPromises(engine, actor, section, { kind, when, q, cursor }));
  }
  const body = await readBody(req);
  const id = body?.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return json({ error: "invalid_body" }, 400);
  if (actor === null) return json({ error: "not_found" }, 404);
  const asked = askedAction(body);
  if ("error" in asked) return json({ error: asked.error }, 400);
  if ((await loopState(engine, actor, id)) === null) return json({ error: "not_found" }, 404);
  const result = await takeAction(engine, actor, asked, id);
  const [now] = await runWithIsolation(actor.access.isolation, actor.access.folder, () => loopsById(engine, actor.writeScope, [id]));
  if (result === "refused" || now === undefined) return json({ error: "not_found" }, 404);
  const state = stateOf(now);
  return json({ result, state, back_on: state === "later" ? localDay(new Date(now.snoozed_until!)) : null, answer: now.answered_at });
}

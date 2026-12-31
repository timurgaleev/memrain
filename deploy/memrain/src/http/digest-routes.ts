/**
 * The morning digest's destinations and its item page (under /admin/api,
 * behind the admin session, same-origin and cooldown gates of handleAdminApi):
 *
 *   GET  /admin/api/digest/destinations                 the destinations, channels to tick and email
 *   POST /admin/api/digest/destinations                 {id, on} switch one destination on or off
 *   POST /admin/api/digest/destinations/channel         {channel_id, on} the digest to a Slack, Teams or Google Chat channel
 *   GET/POST /admin/api/digest/wanted                   {on}: whether the owner wants their digest; works without a Telegram bot
 *   GET/POST /admin/api/digest/advice                   {on?, language?}: "Today's priorities" in the digest
 *   POST /admin/api/digest/destinations/email           {address | null} the digest by email (null: none)
 *   GET  /admin/api/digest/item/<ref>                   one digest item
 *   POST /admin/api/digest/item/<ref>                   {action: done | not_needed | later | reopen, days?: how long later puts it off, answer?: the one reopen takes back}
 *
 * The item page is how a digest outside Telegram acts: its links carry a
 * random reference (core/digest/destinations.ts) and nothing else. The page
 * acts only for the owner's own digest: a reference from any other delivery
 * is `not_found`, exactly like one that never existed, and the loop must
 * still be readable (read set, isolation, folder rules) and, to change it,
 * lie in the owner's write scope (core/telegram/actions.ts actorFor and
 * applyLoopAction, the checks a Telegram button gets). There is no
 * login-free link.
 */
import type { Engine } from "../core/engine/interface.ts";
import { actorFor, applyLoopAction, backOn, digestItems, isPostponed, localDay, type Actor, type BackOn, type LoopAction } from "../core/telegram/actions.ts";
import { addDays } from "../core/daemons/cron.ts";
import { isInstant, loopsById, SNOOZE_MAX_DAYS, type OpenLoopRow } from "../core/loops/store.ts";
import { runWithIsolation } from "../core/member-isolation.ts";
import { itemParts } from "../core/digest/content.ts";
import { linkReaderOf, sourceLinks } from "../core/connectors/source-link.ts";
import {
  addChannelDestination, DestinationError, findItemRef, listDestinations, setDestinationActive, setOwnerEmail,
} from "../core/digest/destinations.ts";
import { emailTransportConfigured } from "../core/digest/email-transport.ts";
import { advicePrefs, isAdviceLanguage, setAdvicePrefs } from "../core/digest/advice-store.ts";
import { adviceRuns } from "../core/digest/state.ts";
import { digestFeatureOn, digestWanted, OPERATOR_RECIPIENT, setDigestWanted } from "../core/digest/daemon.ts";
import { CHAT_TYPES, listChannels } from "../core/notifications/channels.ts";
import { readBodyWithCap } from "./body_limit.ts";

const MAX_BODY = 4 * 1024;
const ITEM_RE = /^\/digest\/item\/([\w-]{16})$/;
const ACTIONS: ReadonlySet<string> = new Set(["done", "not_needed", "later", "reopen"]);
/** Closes an Undo on the item page reopens: the ones its buttons (and Telegram's) make. */
const UNDOABLE = new Set(["owner_done", "owner_not_needed"]);

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const notFound = () => json({ error: "not_found" }, 404);

export async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  const read = await readBodyWithCap(req, MAX_BODY);
  if (!read.ok) return null;
  try {
    const v = JSON.parse(new TextDecoder().decode(read.buf)) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface Asked { action: LoopAction; back: BackOn | null; /** An Undo's (applyLoopAction). */ answer?: string | null }

/** What a button asks for: `{action, days?, answer?}` as the item page and the page of promises send it, or the error to answer. */
export function askedAction(body: Record<string, unknown> | null): Asked | { error: string } {
  if (body === null || typeof body.action !== "string" || !ACTIONS.has(body.action)) return { error: "send {\"action\": \"done\" | \"not_needed\" | \"later\" | \"reopen\"}" };
  const action = body.action as LoopAction;
  // Without the answer it was offered for, an Undo takes nothing back and hears how the item stands.
  if (action === "reopen") return { action, back: null, answer: typeof body.answer === "string" && isInstant(body.answer) ? body.answer : null };
  if (action !== "later") return { action, back: null };
  const now = new Date();
  const back = Number.isSafeInteger(body.days) && Math.abs(body.days as number) <= SNOOZE_MAX_DAYS
    ? backOn(addDays(localDay(now), body.days as number), now) : null;
  return back === null ? { error: `later needs "days", 1 to ${SNOOZE_MAX_DAYS}` } : { action, back };
}

/** Do it, in the person's write scope as it is now. */
export async function takeAction(engine: Engine, actor: Actor, asked: Asked, id: number): Promise<"changed" | "already" | "refused"> {
  const r = await applyLoopAction(engine, actor, asked.action, [id], asked.back?.at ?? null, { answer: asked.answer });
  return r.changed.length > 0 ? "changed" : r.already.length > 0 ? "already" : "refused";
}

/** One item as the page shows it: what it is and whether this person may change it now. */
function itemJson(n: number, loop: OpenLoopRow, canChange: boolean, backOnDay: string | null, sourceUrl: string | undefined) {
  const parts = itemParts(loop);
  return {
    n,
    name: parts?.name ?? null,
    title: parts?.subject ?? loop.summary,
    loop_type: loop.loop_type,
    opened_at: loop.opened_at,
    due_at: loop.due_at,
    status: loop.status,
    can_change: canChange,
    postponed_until: backOnDay,
    answer: loop.answered_at,
    can_undo: canChange && (isPostponed(loop) || (loop.status !== "open" && UNDOABLE.has(loop.closed_by ?? ""))),
    ...(sourceUrl !== undefined ? { source_url: sourceUrl } : {}),
  };
}

/** GET or POST one item of the owner's digest. Null when `sub` (the path after /admin/api) is not an item route. */
async function handleDigestItem(req: Request, sub: string, engine: Engine): Promise<Response | null> {
  const m = ITEM_RE.exec(sub);
  if (!m) return null;
  if (req.method !== "GET" && req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const found = await findItemRef(engine, m[1]!);
  // A reference from another delivery reads exactly like an unknown one.
  if (found === null || found.recipient !== OPERATOR_RECIPIENT) return notFound();
  const actor = await actorFor(engine, null);
  if (actor === null) return json({ error: "not_allowed" }, 403);
  const asked = req.method === "POST" ? askedAction(await readBody(req)) : null;
  if (asked !== null && "error" in asked) return json({ error: asked.error }, 400);
  const readable = async () => (await digestItems(engine, actor, [found.loopId]))[0]?.loop ?? null;
  const writable = async () => (await runWithIsolation(actor.access.isolation, actor.access.folder, () => loopsById(engine, actor.writeScope, [found.loopId]))).length > 0;
  if ((await readable()) === null) return notFound();
  const result = asked === null ? null : await takeAction(engine, actor, asked, found.loopId);
  const loop = await readable();
  if (loop === null) return notFound();
  // The mail, chat or meeting it came from, when it lies in the owner's own account.
  const slug = loop.page_slug;
  const link = slug === null ? undefined : await runWithIsolation(actor.access.isolation, actor.access.folder, async () =>
    (await sourceLinks(engine, await linkReaderOf(engine, null), [slug])).get(slug)?.url).catch((e: unknown) => {
    // The item and what was just done to it matter more than its link.
    console.error("[digest] link to the original left out:", e instanceof Error ? e.message : e);
    return undefined;
  });
  // The day in the digest's zone: the browser may be in another.
  const day = isPostponed(loop) ? localDay(new Date(loop.snoozed_until!)) : null;
  return json({ item: itemJson(found.n, loop, await writable(), day, link), ...(result !== null ? { result } : {}) }, result === "refused" ? 403 : 200);
}

/** GET/POST /admin/api/digest/*: the owner's destinations and items. Null for any other path. */
export async function handleAdminDigest(req: Request, p: string, engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<Response | null> {
  if (!p.startsWith("/admin/api/digest/")) return null;
  const sub = p.slice("/admin/api".length);
  const item = await handleDigestItem(req, sub, engine);
  if (item !== null) return item;
  if (sub === "/digest/wanted") {
    if (req.method !== "GET" && req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    if (req.method === "POST") {
      const body = await readBody(req);
      if (typeof body?.on !== "boolean") return json({ error: "send {\"on\": true | false}" }, 400);
      await setDigestWanted(engine, null, body.on);
    }
    return json({ available: digestFeatureOn(env), on: await digestWanted(engine, null) });
  }
  if (sub === "/digest/advice") {
    if (req.method !== "GET" && req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    if (req.method === "POST") {
      const change = adviceChange(await readBody(req));
      if (change === null) return json({ error: "send {\"on\": true | false, \"language\": \"de\" | null}" }, 400);
      await saveAdviceChange(engine, OPERATOR_RECIPIENT, change);
    }
    return json(await adviceReport(engine, OPERATOR_RECIPIENT, env));
  }
  if (sub === "/digest/destinations" && req.method === "GET") return json(await ownerReport(engine, env));
  if (req.method !== "POST" || !sub.startsWith("/digest/destinations")) return null;
  const body = await readBody(req);
  if (body === null) return json({ error: "invalid JSON body" }, 400);
  try {
    if (sub === "/digest/destinations") {
      if (!Number.isSafeInteger(body.id) || typeof body.on !== "boolean") return json({ error: "send {\"id\": <destination id>, \"on\": true | false}" }, 400);
      const { id, on } = body as { id: number; on: boolean };
      if (!(await engine.transaction((tx) => setDestinationActive(tx, OPERATOR_RECIPIENT, id, on)))) return notFound();
    } else if (sub === "/digest/destinations/channel") {
      if (!Number.isSafeInteger(body.channel_id) || typeof body.on !== "boolean") return json({ error: "send {\"channel_id\": <channel id>, \"on\": true | false}" }, 400);
      if (body.on) await addChannelDestination(engine, body.channel_id as number);
      else {
        const r = await engine.query<{ id: number | string }>(
          `SELECT id FROM digest_destinations WHERE recipient = $1 AND channel_id = $2`, [OPERATOR_RECIPIENT, body.channel_id]);
        if (r.rows[0]) await setDestinationActive(engine, OPERATOR_RECIPIENT, Number(r.rows[0].id), false);
      }
    } else if (sub === "/digest/destinations/email") {
      if (body.address !== null && typeof body.address !== "string") return json({ error: "send {\"address\": \"you@example.com\" | null}" }, 400);
      await setOwnerEmail(engine, body.address === null || body.address.trim() === "" ? null : body.address);
    } else {
      return null;
    }
  } catch (e) {
    if (e instanceof DestinationError) return json({ error: e.code, message: e.message }, e.code === "not_found" ? 404 : 400);
    throw e;
  }
  return json({ ok: true, ...(await ownerReport(engine, env)) });
}

/** One person's "Today's priorities": whether the brain writes it, whether they want it, and its language (null: the one they speak). */
export async function adviceReport(engine: Engine, recipient: string, env: NodeJS.ProcessEnv = process.env) {
  const { wanted, language } = await advicePrefs(engine, recipient);
  return { available: await adviceRuns(engine, recipient, env), on: wanted, language };
}

/** `{on?: boolean, language?: string | null}` with at least one of them; null for anything else. */
export function adviceChange(body: Record<string, unknown> | null): { on?: boolean; language?: string | null } | null {
  if (body === null || (body.on === undefined && body.language === undefined)) return null;
  if (body.on !== undefined && typeof body.on !== "boolean") return null;
  if (body.language !== undefined && body.language !== null && !isAdviceLanguage(body.language)) return null;
  return { ...(body.on !== undefined ? { on: body.on } : {}), ...(body.language !== undefined ? { language: body.language as string | null } : {}) };
}

export async function saveAdviceChange(engine: Engine, recipient: string, change: { on?: boolean; language?: string | null }): Promise<void> {
  const now = await advicePrefs(engine, recipient);
  await setAdvicePrefs(engine, recipient, { wanted: change.on ?? now.wanted, language: change.language === undefined ? now.language : change.language });
}

/** The owner's Send to list: every destination, the channels not ticked yet, and email. */
async function ownerReport(engine: Engine, env: NodeJS.ProcessEnv) {
  const destinations = await listDestinations(engine, null);
  const ticked = await engine.query<{ channel_id: number | string; id: number | string; state: string; last_error: string | null }>(
    `SELECT channel_id, id, state, last_error FROM digest_destinations WHERE recipient = $1 AND channel_id IS NOT NULL`, [OPERATOR_RECIPIENT]);
  const byChannel = new Map(ticked.rows.map(r => [Number(r.channel_id), { id: Number(r.id), state: r.state, last_error: r.last_error }]));
  const channels = (await listChannels(engine))
    .filter(c => (CHAT_TYPES as readonly string[]).includes(c.type))
    .map(c => ({ id: c.id, type: c.type, label: c.label, destination: byChannel.get(c.id) ?? null }));
  const email = destinations.find(d => d.type === "email") ?? null;
  return {
    destinations: destinations.filter(d => d.type === "telegram"),
    channels,
    email: email === null ? null : { id: email.id, address: email.label, state: email.state, last_error: email.last_error },
    email_configured: emailTransportConfigured(env),
  };
}

/**
 * Acting on the morning digest from Telegram: its buttons (Done, No need,
 * Later, Undo) and replies such as "I don't need to answer these emails" or
 * "let's come back to 2 in two weeks".
 *
 * Trust: a button's callback_data carries one id and nothing else is taken
 * from it. Every action is checked on the server, each time:
 *   - the chat is still approved on the same linking, its holder live, the bot
 *     the same (job.ts stillAllowed, before anything here runs);
 *   - a loop is acted on only if the digest this chat got, in that very
 *     message (digest_deliveries by chat, message id and the chat's holder),
 *     listed it; an Undo of a reply only reopens the loops that reply closed;
 *   - the loop lies in the owner's write scope: the owner's read set without
 *     any source someone else holds (a database with members), and the folder
 *     rules, as loops_update applies them. A chat held by anyone but the owner
 *     gets no buttons and changes nothing;
 *   - a close, a keep or a postpone needs the loop still open, a reopen needs
 *     it postponed or closed by one of the closes reopen undoes (core/loops/store.ts).
 * A loop failing any of these is reported as not changed, never touched.
 *
 * Every one-tap or one-reply close has its Undo, shows its reason in
 * loops_list (closed_by owner_not_needed / owner_done) and reopens with
 * `memrain waiting reopen` or loops_update reopen.
 */
import type { Engine } from "../engine/interface.ts";
import type { SourceScope } from "../source-scope.ts";
import { readBrainAccess } from "../caller-access.ts";
import { chatOwnerAccess, type ChatOwnerAccess } from "../chat/chat-access.ts";
import { runWithIsolation } from "../member-isolation.ts";
import { heldByMembers } from "../member-sources.ts";
import { loopsById, ownerCloseLoop, reopenJudgedLoop, SNOOZE_MAX_DAYS, snoozeLoop, type OpenLoopRow } from "../loops/store.ts";
import type { DigestLoop } from "../digest/content.ts";
import { digestTimeZone } from "../digest/daemon.ts";
import { addDays, localDateTime, localDayStart } from "../daemons/cron.ts";
import { LATER_DAYS, type DigestAction, type IntentLang } from "./intent.ts";
import { cutText } from "./reply.ts";

/** Item rows with buttons under one digest; Telegram allows 100 buttons. */
export const DIGEST_BUTTON_ROWS = 10;
/** A digest's reply context and the prompt list name at most this many items. */
const MAX_ITEMS = 50;
/** A digest may be answered by a plain message (not a quote-reply) this long after it was sent. */
const RECENT_DIGEST = "24 hours";

export type LoopAction = DigestAction | "reopen";
export type CallbackAction =
  | { kind: "done" | "not_needed" | "later"; loopId: number }
  /** `answer`: when the answer it takes back was given; null on a button from before buttons said so, which takes nothing back. */
  | { kind: "reopen"; loopId: number; answer: string | null }
  | { kind: "undo"; updateId: number; answer: string | null };

const CALLBACK_RE = /^([ndlru]):(\d{1,15})(?::(\d{13}))?$/;

/** A button's callback_data: one letter, one id and, for an Undo, the time of its answer (milliseconds); anything else is no action. */
export function parseCallbackData(data: string): CallbackAction | null {
  const m = CALLBACK_RE.exec(data);
  if (!m) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id)) return null;
  const answer = m[3] === undefined ? null : new Date(Number(m[3])).toISOString();
  if (m[1] === "r") return { kind: "reopen", loopId: id, answer };
  if (m[1] === "u") return { kind: "undo", updateId: id, answer };
  return answer !== null ? null : { kind: m[1] === "n" ? "not_needed" : m[1] === "d" ? "done" : "later", loopId: id };
}

export interface Actor {
  access: ChatOwnerAccess;
  /** Where the owner may change loops: the owner's sources, never one a member holds. */
  writeScope: SourceScope;
  /** The digest recipient key (`operator`). */
  recipient: string;
}

/**
 * The owner holding a chat, with the owner's read access and loop write scope
 * now. Null for a chat any other person holds (kept from a database with
 * members): such a chat acts on no loop.
 */
export async function actorFor(engine: Engine, memberId: string | null): Promise<Actor | null> {
  if (memberId !== null) return null;
  const recipient = "operator";
  const access = await chatOwnerAccess(engine, recipient);
  if (!access.live) return null;
  // The owner's read set may include sources others hold (the owner's opt-in to read members): never their write scope.
  const reads = access.readSources ?? (await readBrainAccess(engine)).allSources;
  const held = await heldByMembers(engine, reads);
  return { access, recipient, writeScope: reads.filter((s) => !held.has(s)) };
}

const inScope = (scope: SourceScope, source: string | undefined): boolean =>
  source !== undefined && (scope === undefined || scope.includes(source));

type Button = { text: string; callback_data: string };
export type InlineKeyboard = { inline_keyboard: Button[][] };

type RowState = Pick<OpenLoopRow, "status" | "closed_by" | "snoozed_until" | "answered_at">;
/** Out of the digest until a day still ahead. */
export const isPostponed = (l: RowState): boolean => l.status === "open" && l.snoozed_until !== null && Date.parse(l.snoozed_until) > Date.now();

/** One item's row: Done, No need and Later while open, Undo after a close or a Later, nothing otherwise. */
function itemRow(n: number, id: number, loop: RowState | null): Button[] | null {
  if (loop === null || (loop.status === "open" && !isPostponed(loop))) {
    return [{ text: `${n} ✓ Done`, callback_data: `d:${id}` }, { text: `${n} ✕ No need`, callback_data: `n:${id}` }, { text: `${n} ⏰ Later`, callback_data: `l:${id}` }];
  }
  if (loop.status === "open" || loop.closed_by === "owner_not_needed" || loop.closed_by === "owner_done") return [{ text: `${n} ↩ Undo`, callback_data: `r:${id}:${Date.parse(loop.answered_at ?? "")}` }];
  return null;
}

/** The numbered items whose line survived the cut to one message: nothing the reader never saw can be acted on. */
export function visibleItems<T>(items: readonly T[], text: string): T[] {
  return items.filter((_, i) => text.startsWith(`${i + 1}. `) || text.includes(`\n${i + 1}. `));
}

/** The keyboard under a new digest: a row for each numbered item its reader may change, at most DIGEST_BUTTON_ROWS. */
export function digestMarkup(items: readonly DigestLoop[], writeScope: SourceScope): InlineKeyboard | null {
  const rows: Button[][] = [];
  items.forEach((l, i) => {
    if (rows.length < DIGEST_BUTTON_ROWS && l.id !== undefined && inScope(writeScope, l.sourceId)) rows.push(itemRow(i + 1, l.id, null)!);
  });
  return rows.length > 0 ? { inline_keyboard: rows } : null;
}

/** The loop ids a digest message in this chat listed for this person; null when it is no digest of theirs. */
export async function digestLoopIds(engine: Engine, chatId: string, messageId: number, recipient: string): Promise<number[] | null> {
  const r = await engine.query<{ loop_ids: unknown }>(
    // scope: operator-only the delivery record of this chat's own digest, matched to the chat's holder
    `SELECT loop_ids FROM digest_deliveries WHERE chat_id = $1::bigint AND message_id = $2 AND recipient = $3 AND state = 'sent'
      ORDER BY day DESC LIMIT 1`,
    [chatId, messageId, recipient],
  );
  return r.rows[0] ? toIds(r.rows[0].loop_ids) : null;
}

/** This person's latest digest in this chat from the last day: its message and loop ids. */
export async function recentDigest(engine: Engine, chatId: string, recipient: string): Promise<{ messageId: number; loopIds: number[] } | null> {
  const r = await engine.query<{ message_id: unknown; loop_ids: unknown }>(
    // scope: operator-only the delivery record of this chat's own digest, matched to the chat's holder
    `SELECT message_id, loop_ids FROM digest_deliveries
      WHERE chat_id = $1::bigint AND recipient = $2 AND state = 'sent' AND message_id IS NOT NULL AND sent_at > now() - interval '${RECENT_DIGEST}'
      ORDER BY sent_at DESC LIMIT 1`,
    [chatId, recipient],
  );
  const row = r.rows[0];
  return row ? { messageId: Number(row.message_id), loopIds: toIds(row.loop_ids) } : null;
}

function toIds(raw: unknown): number[] {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.replace(/[{}]/g, "").split(",").filter(Boolean) : [];
  return list.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0).slice(0, MAX_ITEMS);
}

/** The digest items as the person may read them now, in the digest's order; an item they can no longer read is left out. */
export async function digestItems(engine: Engine, actor: Actor, loopIds: readonly number[]): Promise<Array<{ n: number; loop: OpenLoopRow }>> {
  const rows = await runWithIsolation(actor.access.isolation, actor.access.folder, () => loopsById(engine, actor.access.readSources, loopIds));
  const byId = new Map(rows.map((l) => [l.id, l]));
  return loopIds.flatMap((id, i) => (byId.has(id) ? [{ n: i + 1, loop: byId.get(id)! }] : []));
}

export interface ApplyResult {
  changed: OpenLoopRow[];
  /** Already in the asked state (closed, postponed for a Later, or open for a reopen). */
  already: number[];
  /** Not in this person's write scope or folder rules: not touched. */
  refused: number[];
}

/** The day a postponed item comes back, and the instant that day starts for its reader. */
export interface BackOn { day: string; at: Date }

/** The day of `at` for the owner, as the digest counts days. */
export const localDay = (at: Date): string => localDateTime(at, digestTimeZone()).date;

/** `day` (LATER_DAYS from today when absent) in the digest's zone; null for today, a day gone, or one too far off. */
export function backOn(day?: string, now: Date = new Date()): BackOn | null {
  const today = localDay(now);
  const back = day ?? addDays(today, LATER_DAYS);
  return back > today && back <= addDays(today, SNOOZE_MAX_DAYS) ? { day: back, at: localDayStart(back, digestTimeZone()) } : null;
}

/**
 * Close, keep, postpone (to `until`) or reopen loops as the person holding the chat, each checked in their write scope.
 * A Later button of an old view leaves a loop postponed already at its day (`already`); `anew`, for a sentence a person
 * just wrote, takes the new one. `answer`: an Undo's (reopenJudgedLoop); one answered again since is `already`.
 */
export async function applyLoopAction(
  engine: Engine, actor: Actor, action: LoopAction, ids: readonly number[], until: Date | null = null, { anew = false, answer }: { anew?: boolean; answer?: string | null } = {},
): Promise<ApplyResult> {
  if (action === "later" && until === null) throw new Error("applyLoopAction: later needs a day");
  return runWithIsolation(actor.access.isolation, actor.access.folder, async () => {
    const out: ApplyResult = { changed: [], already: [], refused: [] };
    for (const id of ids) {
      const row = action === "reopen"
        ? await reopenJudgedLoop(engine, actor.writeScope, id, { answer })
        : action === "later" || action === "keep" ? await snoozeLoop(engine, actor.writeScope, id, action === "later" ? until : null, { unlessPostponed: action === "later" && !anew })
        : await ownerCloseLoop(engine, actor.writeScope, id, action);
      if (row !== null) {
        out.changed.push(row);
        continue;
      }
      const [now] = await loopsById(engine, actor.writeScope, [id]);
      const already = now !== undefined && (action === "reopen" ? now.status === "open" || answer !== undefined : now.status !== "open" || (action === "later" && isPostponed(now)));
      (already ? out.already : out.refused).push(id);
    }
    return out;
  });
}

/** The loops' states in the person's write scope, for redrawing the digest's buttons. */
async function statesFor(engine: Engine, actor: Actor, ids: readonly number[]): Promise<Map<number, OpenLoopRow>> {
  const rows = await runWithIsolation(actor.access.isolation, actor.access.folder, () => loopsById(engine, actor.writeScope, ids));
  return new Map(rows.map((l) => [l.id, l]));
}

const NUMBERED_LINE = /^(\d+)\. (?:[✕✓⏰] )?/u;

/** A formatting entity of a bot message as Telegram returns it; only what the bot itself sends is kept: plain styles and links into this Memrain. */
export interface MessageEntity { type: "bold" | "italic" | "underline" | "strikethrough" | "text_link"; offset: number; length: number; url?: string }
const ENTITY_TYPES: ReadonlySet<string> = new Set(["bold", "italic", "underline", "strikethrough", "text_link"]);
const MAX_LINK_CHARS = 2048;

/** A link of the digest's own, into the person's panel at `base` (digest/destinations.ts listUrl). */
function ownLink(url: unknown, base: string | null): url is string {
  if (base === null || typeof url !== "string" || url.length > MAX_LINK_CHARS || !URL.canParse(url)) return false;
  const u = new URL(url);
  return u.origin === new URL(base).origin && u.username === "" && (u.pathname === "/app/" || u.pathname === "/admin/");
}
/** Entities kept from one message at most. */
const MAX_ENTITIES = 200;
const isCount = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** Index `i` of `text` falls between the two halves of one surrogate pair. */
const splitsPair = (text: string, i: number): boolean =>
  i > 0 && i < text.length && /[\uD800-\uDBFF]/.test(text[i - 1]!) && /[\uDC00-\uDFFF]/.test(text[i]!);

/**
 * A message's entities from Telegram, checked as untrusted input: only plain
 * styles and links into the panel at `base`, whole numbers, inside `text` counted in UTF-16 code units (as
 * Telegram counts) and never splitting a character, at most MAX_ENTITIES;
 * anything else is dropped.
 */
export function cleanEntities(raw: unknown, text: string, base: string | null): MessageEntity[] {
  if (!Array.isArray(raw)) return [];
  const out: MessageEntity[] = [];
  for (const e of raw.slice(0, MAX_ENTITIES)) {
    if (typeof e !== "object" || e === null) continue;
    const { type, offset, length, url } = e as Record<string, unknown>;
    if (typeof type !== "string" || !ENTITY_TYPES.has(type) || !isCount(offset) || !isCount(length) || length === 0 || offset + length > text.length) continue;
    if (splitsPair(text, offset) || splitsPair(text, offset + length)) continue;
    if (type === "text_link" && !ownLink(url, base)) continue;
    out.push({ type: type as MessageEntity["type"], offset, length, ...(type === "text_link" ? { url: url as string } : {}) });
  }
  return out;
}

/**
 * Entities after `removed` code units at `at` were replaced by `inserted`
 * ones: those after the change move, one spanning it grows or shrinks, one
 * that began inside the removed text starts after the insertion, and one left
 * empty is dropped. An insertion exactly at an entity's start stays outside it.
 */
export function spliceEntities(entities: readonly MessageEntity[], at: number, removed: number, inserted: number): MessageEntity[] {
  const delta = inserted - removed;
  const start = (o: number) => (o < at ? o : o >= at + removed ? o + delta : at + inserted);
  const end = (x: number) => (x <= at ? x : x >= at + removed ? x + delta : at);
  return entities.flatMap((e) => {
    const s = start(e.offset);
    const length = end(e.offset + e.length) - s;
    return length > 0 ? [{ ...e, offset: s, length }] : [];
  });
}

/** Entities cut to a text now `length` code units long. */
export function clipEntities(entities: readonly MessageEntity[], length: number): MessageEntity[] {
  return entities.flatMap((e) => (e.offset >= length ? [] : [{ ...e, length: Math.min(e.length, length - e.offset) }]));
}

/**
 * The digest message redrawn after an action: each numbered item the person
 * may change marked ✕ (dropped) or ✓ (done) when closed, ⏰ when postponed,
 * and its buttons (itemRow). The text
 * is the message as Telegram sent it back with its entities (bold, italic);
 * only the marks change, and the entities move with them, so the formatting
 * survives the edit.
 */
export async function redrawDigest(
  engine: Engine, actor: Actor, text: string | null, entities: readonly MessageEntity[], loopIds: readonly number[],
): Promise<{ text: string | null; entities: MessageEntity[]; markup: InlineKeyboard }> {
  const states = await statesFor(engine, actor, loopIds);
  const rows: Button[][] = [];
  loopIds.forEach((id, i) => {
    const loop = states.get(id);
    if (loop === undefined || rows.length >= DIGEST_BUTTON_ROWS) return;
    const row = itemRow(i + 1, id, loop);
    if (row) rows.push(row);
  });
  const markup = { inline_keyboard: rows };
  if (text === null) return { text: null, entities: [], markup };
  const edits: Array<{ at: number; removed: number; inserted: string }> = [];
  let lineStart = 0;
  for (const line of text.split("\n")) {
    const m = NUMBERED_LINE.exec(line);
    const loop = m ? states.get(loopIds[Number(m[1]) - 1] ?? -1) : undefined;
    if (m && loop !== undefined) {
      const mark = isPostponed(loop) ? "⏰ " : loop.status === "open" ? "" : loop.status === "done" ? "✓ " : "✕ ";
      const at = lineStart + m[1]!.length + 2;
      const removed = m[0].length - m[1]!.length - 2;
      if (text.slice(at, at + removed) !== mark) edits.push({ at, removed, inserted: mark });
    }
    lineStart += line.length + 1;
  }
  let out = text;
  let ents = [...entities];
  // From the end, so each edit's place is still where it was found.
  for (const e of edits.reverse()) {
    out = `${out.slice(0, e.at)}${e.inserted}${out.slice(e.at + e.removed)}`;
    ents = spliceEntities(ents, e.at, e.removed, e.inserted.length);
  }
  return { text: out, entities: ents, markup };
}

/** Remember which loops a reply in `chatId` closed or postponed, so its Undo, in that chat only, reopens exactly them. */
export async function recordUndo(engine: Engine, updateId: number, chatId: string, loopIds: readonly number[]): Promise<void> {
  await engine.query(`UPDATE telegram_updates SET undo_loops = $2::bigint[], undo_chat = $3::bigint WHERE update_id = $1`, [updateId, [...loopIds], chatId]);
}

/** The loops a reply in `chatId` closed; null when that update closed none, or came from another chat. */
export async function undoLoops(engine: Engine, updateId: number, chatId: string): Promise<number[] | null> {
  const r = await engine.query<{ undo_loops: unknown }>(
    `SELECT undo_loops FROM telegram_updates WHERE update_id = $1 AND undo_chat = $2::bigint`, [updateId, chatId]);
  const raw = r.rows[0]?.undo_loops;
  return raw === null || raw === undefined ? null : toIds(raw);
}

// ---- fixed texts, in the language of the message where it is cheap ----

type Lang = "en" | "ru" | "de";
const langOf = (l: IntentLang): Lang => (l === "ru" || l === "de" ? l : "en");

const T: Record<Lang, {
  saved: string; notNeeded: (ns: string) => string; done: (ns: string) => string; kept: (ns: string) => string; later: (ns: string, day: string) => string;
  nothing: string; answerKept: string; noDigest: string; badDay: string; undo: string;
  which: string; example: Record<DigestAction, (day: string) => string>;
  skipped: (n: number) => string;
}> = {
  en: {
    saved: "Saved to your notes.",
    notNeeded: (ns) => `Got it — marked not needed: ${ns}.`,
    done: (ns) => `Got it — marked done: ${ns}.`,
    answerKept: "Your answer about these items is saved.",
    nothing: "Nothing changed: those items are closed already, or not yours to change here.",
    noDigest: "I can change digest items only from today's digest. Reply to the digest message, or use its buttons.",
    kept: (ns) => `OK, still on your list: ${ns}.`,
    later: (ns, day) => `OK, back on ${day}: ${ns}.`,
    badDay: "I can put an item off for one day up to one year. Which day should it come back?",
    undo: "Undo",
    which: "Which ones do you mean? Nothing is changed yet.",
    example: {
      not_needed: () => "Write for example: not needed 1, 3. Or: all not needed.", done: () => "Write for example: done 1, 3. Or: all done.",
      keep: () => "Write for example: still open 1, 3. Or: all still open.", later: (day) => `Write for example: later 1, 3 until ${day}. Or: all later until ${day}.`,
    },
    skipped: (n) => `${n} more could not be changed here.`,
  },
  // Russian, as escapes: the scrub audit keeps Cyrillic out of tracked source.
  ru: {
    saved: "\u0421\u043E\u0445\u0440\u0430\u043D\u0438\u043B \u0432 \u0437\u0430\u043C\u0435\u0442\u043A\u0438.",
    // "Got it, marked as not needed: 2, 3." / "... as done: 2, 3."
    notNeeded: (ns) => `\u041F\u043E\u043D\u044F\u043B \u2014 \u043E\u0442\u043C\u0435\u0442\u0438\u043B \u043A\u0430\u043A \u043D\u0435\u043D\u0443\u0436\u043D\u043E\u0435: ${ns}.`,
    done: (ns) => `\u041F\u043E\u043D\u044F\u043B \u2014 \u043E\u0442\u043C\u0435\u0442\u0438\u043B \u043A\u0430\u043A \u0441\u0434\u0435\u043B\u0430\u043D\u043D\u043E\u0435: ${ns}.`,
    // "Your answer about these items is saved."
    answerKept: "\u0422\u0432\u043E\u0439 \u043E\u0442\u0432\u0435\u0442 \u043F\u043E \u044D\u0442\u0438\u043C \u043F\u0443\u043D\u043A\u0442\u0430\u043C \u0441\u043E\u0445\u0440\u0430\u043D\u0451\u043D.",
    nothing: "\u041D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u0438\u0437\u043C\u0435\u043D\u0438\u043B\u043E\u0441\u044C: \u044D\u0442\u0438 \u043F\u0443\u043D\u043A\u0442\u044B \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u044B \u0438\u043B\u0438 \u0438\u0445 \u043D\u0435\u043B\u044C\u0437\u044F \u043C\u0435\u043D\u044F\u0442\u044C \u043E\u0442\u0441\u044E\u0434\u0430.",
    noDigest: "\u041F\u0443\u043D\u043A\u0442\u044B \u0434\u0430\u0439\u0434\u0436\u0435\u0441\u0442\u0430 \u044F \u043C\u0435\u043D\u044F\u044E \u0442\u043E\u043B\u044C\u043A\u043E \u043F\u043E \u0441\u0435\u0433\u043E\u0434\u043D\u044F\u0448\u043D\u0435\u043C\u0443 \u0434\u0430\u0439\u0434\u0436\u0435\u0441\u0442\u0443. \u041E\u0442\u0432\u0435\u0442\u044C\u0442\u0435 \u043D\u0430 \u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u0435 \u0434\u0430\u0439\u0434\u0436\u0435\u0441\u0442\u0430 \u0438\u043B\u0438 \u043D\u0430\u0436\u043C\u0438\u0442\u0435 \u0435\u0433\u043E \u043A\u043D\u043E\u043F\u043A\u0438.",
    // "OK, these stay on the list: 2." / "OK, I will remind you on 12 January: 2." / "I can put an item off for one day up to one year. ..."
    kept: (ns) => `\u0425\u043E\u0440\u043E\u0448\u043E, \u043E\u0441\u0442\u0430\u044E\u0442\u0441\u044F \u0432 \u0441\u043F\u0438\u0441\u043A\u0435: ${ns}.`,
    later: (ns, day) => `\u0425\u043E\u0440\u043E\u0448\u043E, \u0432\u0435\u0440\u043D\u0451\u043C\u0441\u044F \u043A \u044D\u0442\u043E\u043C\u0443 ${day}: ${ns}.`,
    badDay: "\u041E\u0442\u043B\u043E\u0436\u0438\u0442\u044C \u043C\u043E\u0436\u043D\u043E \u043D\u0430 \u0441\u0440\u043E\u043A \u043E\u0442 \u043E\u0434\u043D\u043E\u0433\u043E \u0434\u043D\u044F \u0434\u043E \u0433\u043E\u0434\u0430. \u041D\u0430 \u043A\u0430\u043A\u043E\u0439 \u0434\u0435\u043D\u044C?",
    undo: "\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C",
    // "Which ones? I have changed nothing yet." / "Write for example: not needed 1, 3. Or: all not needed." / "... done ..."
    which: "\u041A\u0430\u043A\u0438\u0435 \u0438\u043C\u0435\u043D\u043D\u043E? \u041F\u043E\u043A\u0430 \u043D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u0438\u0437\u043C\u0435\u043D\u0438\u043B.",
    example: {
      not_needed: () => "\u041D\u0430\u043F\u0438\u0448\u0438, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440: \u043D\u0435 \u043D\u0443\u0436\u043D\u043E 1, 3. \u0418\u043B\u0438: \u0432\u0441\u0435 \u043D\u0435 \u043D\u0443\u0436\u043D\u044B.",
      done: () => "\u041D\u0430\u043F\u0438\u0448\u0438, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440: \u0441\u0434\u0435\u043B\u0430\u043D\u043E 1, 3. \u0418\u043B\u0438: \u0432\u0441\u0435 \u0441\u0434\u0435\u043B\u0430\u043D\u044B.",
      // "Write for example: still open 1, 3. Or: all still open." / "... postpone 1, 3 until <day>. Or: postpone all until <day>."
      keep: () => "\u041D\u0430\u043F\u0438\u0448\u0438, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440: \u0435\u0449\u0451 \u0430\u043A\u0442\u0443\u0430\u043B\u044C\u043D\u043E 1, 3. \u0418\u043B\u0438: \u0432\u0441\u0435 \u0435\u0449\u0451 \u0430\u043A\u0442\u0443\u0430\u043B\u044C\u043D\u044B.",
      later: (day) => `\u041D\u0430\u043F\u0438\u0448\u0438, \u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440: \u043E\u0442\u043B\u043E\u0436\u0438 1, 3 \u0434\u043E ${day}. \u0418\u043B\u0438: \u043E\u0442\u043B\u043E\u0436\u0438 \u0432\u0441\u0435 \u0434\u043E ${day}.`,
    },
    skipped: (n) => `\u0415\u0449\u0451 ${n} \u043E\u0442\u0441\u044E\u0434\u0430 \u0438\u0437\u043C\u0435\u043D\u0438\u0442\u044C \u043D\u0435\u043B\u044C\u0437\u044F.`,
  },
  de: {
    saved: "In deinen Notizen gespeichert.",
    notNeeded: (ns) => `Alles klar — als nicht nötig markiert: ${ns}.`,
    done: (ns) => `Alles klar — als erledigt markiert: ${ns}.`,
    answerKept: "Deine Antwort zu diesen Punkten ist gespeichert.",
    nothing: "Nichts geändert: diese Punkte sind schon geschlossen oder hier nicht änderbar.",
    noDigest: "Digest-Punkte ändere ich nur über den heutigen Digest. Antworte auf die Digest-Nachricht oder nutze ihre Knöpfe.",
    kept: (ns) => `Gut, bleibt auf deiner Liste: ${ns}.`,
    later: (ns, day) => `Gut, wieder da am ${day}: ${ns}.`,
    badDay: "Verschieben geht um einen Tag bis zu einem Jahr. Auf welchen Tag?",
    undo: "Rückgängig",
    which: "Welche meinst du? Noch ist nichts geändert.",
    example: {
      not_needed: () => "Schreib zum Beispiel: nicht nötig 1, 3. Oder: alle nicht nötig.", done: () => "Schreib zum Beispiel: erledigt 1, 3. Oder: alle erledigt.",
      keep: () => "Schreib zum Beispiel: noch offen 1, 3. Oder: alle noch offen.", later: (day) => `Schreib zum Beispiel: 1, 3 verschieben bis ${day}. Oder: alle verschieben bis ${day}.`,
    },
    skipped: (n) => `${n} weitere lassen sich hier nicht ändern.`,
  },
};

/** The Undo of a reply that answered `loops`, all at one time (one transaction): none answered later is its to take back. */
export const undoMarkup = (updateId: number, lang: IntentLang, loops: readonly OpenLoopRow[]): InlineKeyboard =>
  ({ inline_keyboard: [[{ text: T[langOf(lang)].undo, callback_data: `u:${updateId}:${Math.max(...loops.map((l) => Date.parse(l.answered_at ?? "")))}` }]] });

export const savedText = (lang: IntentLang): string => T[langOf(lang)].saved;
export const answerKeptText = (lang: IntentLang): string => T[langOf(lang)].answerKept;
export const noDigestText = (lang: IntentLang): string => T[langOf(lang)].noDigest;
export const badDayText = (lang: IntentLang): string => T[langOf(lang)].badDay;
/** "12 January", in the reader's language; with the year when it is not this one. */
const dayText = (day: string, lang: IntentLang, withYear = !day.startsWith(new Date().toISOString().slice(0, 4))): string =>
  new Intl.DateTimeFormat(lang === "ru" ? "ru-RU" : lang === "de" ? "de-DE" : "en-GB", {
    day: "numeric", month: "long", timeZone: "UTC", ...(withYear ? { year: "numeric" } : {}),
  }).format(new Date(`${day}T00:00:00Z`)).replace(/ \u0433\.$/, "");

const itemLine = (c: { n: number; summary: string }): string => `${c.n}. ${cutText(c.summary.replace(/\s+/g, " ").trim(), 120)}`;
/** The question back when a reply does not say which of several items it is about: the open ones and how to name them. */
export function whichText(lang: IntentLang, action: DigestAction, items: ReadonlyArray<{ n: number; summary: string }>, day = ""): string {
  const t = T[langOf(lang)];
  return cutText([t.which, ...items.map(itemLine), "", t.example[action](day === "" ? "" : dayText(day, lang))].join("\n"), 4096);
}
/** A bot message that asked this, in any language. */
export const isWhichText = (text: string): boolean => Object.values(T).some((t) => text.startsWith(t.which));
/** Whether that question named this day, in its example (its last line; the items above can hold other dates). */
export const asksDay = (text: string, day: string): boolean => (["en", "ru", "de"] as const).some((lang) =>
  // With its year too: a question of December about January may be answered in January.
  [dayText(day, lang), dayText(day, lang, true)].some((written) => {
    const around = text.trimEnd().split("\n").at(-1)!.split(written);
    return around.slice(1).some((after, i) => !/\d$/.test(around[i]!) && !/^ \d/.test(after));
  }));
/** Whether that question listed this item under this number: it may have been about another day's digest. */
export const askedAbout = (text: string, item: { n: number; summary: string }): boolean => text.split("\n").includes(itemLine(item));

/** What a reply changed: the items by number and summary, or that nothing changed. */
export function actionReply(
  lang: IntentLang, action: DigestAction, changed: ReadonlyArray<{ n: number; summary: string }>, notChanged: number, day = "",
): string {
  const t = T[langOf(lang)];
  if (changed.length === 0) return t.nothing;
  const lines = changed.map((c) => `${c.n}. ${cutText(c.summary.replace(/\s+/g, " ").trim(), 120)}`);
  const ns = changed.map((c) => c.n).join(", ");
  return [action === "later" ? t.later(ns, dayText(day, lang)) : { done: t.done, not_needed: t.notNeeded, keep: t.kept }[action](ns), ...lines, ...(notChanged > 0 ? ["", t.skipped(notChanged)] : [])].join("\n");
}

/** Toasts a button press answers with (Telegram shows them for a moment). */
export const TOASTS = {
  notNeeded: "Removed. Tap Undo if that was wrong.",
  done: "Done ✓",
  /** The button's own day is a week away; a reply can name another. */
  later: (n: number, day: string) => `Back on ${dayText(day, "en")}. For another day, write: later ${n}, in two weeks.`,
  reopened: "Back on the list.",
  already: "That item changed already.",
  postponed: (day: string) => `This one comes back on ${dayText(day, "en")} already. For another day, tap Undo first.`,
  refused: "This item cannot be changed from here.",
  gone: "This button no longer works.",
  oldUndo: "This button is from before an update. To put the item back, open Memrain: Problems, What Memrain set aside, Bring back.",
  undone: (n: number) => (n === 0 ? "Nothing to undo." : "Back on the list."),
} as const;

/**
 * Acting on the morning digest from Telegram: its buttons (Not needed, Done,
 * Undo) and replies such as "I don't need to answer these emails".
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
 *   - a close needs the loop still open, a reopen needs it closed by one of
 *     the closes reopen undoes (core/loops/store.ts).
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
import { heldByMember } from "../member-sources.ts";
import { loopsById, ownerCloseLoop, reopenJudgedLoop, type OpenLoopRow } from "../loops/store.ts";
import type { DigestLoop } from "../digest/content.ts";
import type { IntentLang } from "./intent.ts";
import { cutText } from "./reply.ts";

/** Item rows with buttons under one digest; Telegram allows 100 buttons. */
export const DIGEST_BUTTON_ROWS = 10;
/** A digest's reply context and the prompt list name at most this many items. */
const MAX_ITEMS = 50;
/** A digest may be answered by a plain message (not a quote-reply) this long after it was sent. */
const RECENT_DIGEST = "24 hours";

export type LoopAction = "not_needed" | "done" | "reopen";
export type CallbackAction = { kind: LoopAction; loopId: number } | { kind: "undo"; updateId: number };

const CALLBACK_RE = /^([ndru]):(\d{1,15})$/;

/** A button's callback_data: one letter and one id; anything else is no action. */
export function parseCallbackData(data: string): CallbackAction | null {
  const m = CALLBACK_RE.exec(data);
  if (!m) return null;
  const id = Number(m[2]);
  if (!Number.isSafeInteger(id)) return null;
  if (m[1] === "u") return { kind: "undo", updateId: id };
  return { kind: m[1] === "n" ? "not_needed" : m[1] === "d" ? "done" : "reopen", loopId: id };
}

export interface Actor {
  access: ChatOwnerAccess;
  /** Where the owner may change loops; undefined: anywhere (no source held by anyone else). */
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
  const own: string[] = [];
  for (const s of reads) if (!(await heldByMember(engine, s))) own.push(s);
  return { access, recipient, writeScope: access.readSources === undefined && own.length === reads.length ? undefined : own };
}

const inScope = (scope: SourceScope, source: string | undefined): boolean =>
  source !== undefined && (scope === undefined || scope.includes(source));

type Button = { text: string; callback_data: string };
export type InlineKeyboard = { inline_keyboard: Button[][] };

/** One item's row: Not needed and Done while open, Undo after a close from Telegram, nothing otherwise. */
function itemRow(n: number, id: number, loop: Pick<OpenLoopRow, "status" | "closed_by"> | null): Button[] | null {
  if (loop === null || loop.status === "open") return [{ text: `${n} ✕ Not needed`, callback_data: `n:${id}` }, { text: `${n} ✓ Done`, callback_data: `d:${id}` }];
  if (loop.closed_by === "owner_not_needed" || loop.closed_by === "owner_done") return [{ text: `${n} ↩ Undo`, callback_data: `r:${id}` }];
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
  /** Already in the asked state (closed, or open for a reopen). */
  already: number[];
  /** Not in this person's write scope or folder rules: not touched. */
  refused: number[];
}

/** Close or reopen loops as the person holding the chat, each checked in their write scope. */
export async function applyLoopAction(engine: Engine, actor: Actor, action: LoopAction, ids: readonly number[]): Promise<ApplyResult> {
  return runWithIsolation(actor.access.isolation, actor.access.folder, async () => {
    const out: ApplyResult = { changed: [], already: [], refused: [] };
    for (const id of ids) {
      const row = action === "reopen"
        ? await reopenJudgedLoop(engine, actor.writeScope, id)
        : await ownerCloseLoop(engine, actor.writeScope, id, action);
      if (row !== null) {
        out.changed.push(row);
        continue;
      }
      const [now] = await loopsById(engine, actor.writeScope, [id]);
      const already = now !== undefined && (action === "reopen" ? now.status === "open" : now.status !== "open");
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

const NUMBERED_LINE = /^(\d+)\. (?:[✕✓] )?/u;

/**
 * The digest message redrawn after an action: each numbered item the person
 * may change marked ✕ (dropped) or ✓ (done) when closed, and its buttons
 * (Not needed and Done while open, Undo after a close from Telegram). The text
 * is the message as Telegram sent it back; only the markers change.
 */
export async function redrawDigest(engine: Engine, actor: Actor, text: string | null, loopIds: readonly number[]): Promise<{ text: string | null; markup: InlineKeyboard }> {
  const states = await statesFor(engine, actor, loopIds);
  const rows: Button[][] = [];
  loopIds.forEach((id, i) => {
    const loop = states.get(id);
    if (loop === undefined || rows.length >= DIGEST_BUTTON_ROWS) return;
    const row = itemRow(i + 1, id, loop);
    if (row) rows.push(row);
  });
  const marked = text === null ? null : text.split("\n").map((line) => {
    const m = NUMBERED_LINE.exec(line);
    if (!m) return line;
    const loop = states.get(loopIds[Number(m[1]) - 1] ?? -1);
    if (loop === undefined) return line;
    const mark = loop.status === "open" ? "" : loop.status === "done" ? "✓ " : "✕ ";
    return `${m[1]}. ${mark}${line.slice(m[0].length)}`;
  }).join("\n");
  return { text: marked, markup: { inline_keyboard: rows } };
}

/** Remember which loops a reply in `chatId` closed, so its Undo, in that chat only, reopens exactly them. */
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
  saved: string; notNeeded: string; done: string; nothing: string; noDigest: string; kept: string; undo: string;
  skipped: (n: number) => string;
}> = {
  en: {
    saved: "Saved to your notes.",
    notNeeded: "Marked as not needed:",
    done: "Marked as done:",
    nothing: "Nothing changed: those items are closed already, or not yours to change here.",
    noDigest: "I can change digest items only from today's digest. Reply to the digest message, or use its buttons.",
    kept: "OK, they stay on your list.",
    undo: "Undo",
    skipped: (n) => `${n} more could not be changed here.`,
  },
  // Russian, as escapes: the scrub audit keeps Cyrillic out of tracked source.
  ru: {
    saved: "\u0421\u043E\u0445\u0440\u0430\u043D\u0438\u043B \u0432 \u0437\u0430\u043C\u0435\u0442\u043A\u0438.",
    notNeeded: "\u041E\u0442\u043C\u0435\u0442\u0438\u043B \u043A\u0430\u043A \u043D\u0435\u043D\u0443\u0436\u043D\u043E\u0435:",
    done: "\u041E\u0442\u043C\u0435\u0442\u0438\u043B \u043A\u0430\u043A \u0441\u0434\u0435\u043B\u0430\u043D\u043D\u043E\u0435:",
    nothing: "\u041D\u0438\u0447\u0435\u0433\u043E \u043D\u0435 \u0438\u0437\u043C\u0435\u043D\u0438\u043B\u043E\u0441\u044C: \u044D\u0442\u0438 \u043F\u0443\u043D\u043A\u0442\u044B \u0443\u0436\u0435 \u0437\u0430\u043A\u0440\u044B\u0442\u044B \u0438\u043B\u0438 \u0438\u0445 \u043D\u0435\u043B\u044C\u0437\u044F \u043C\u0435\u043D\u044F\u0442\u044C \u043E\u0442\u0441\u044E\u0434\u0430.",
    noDigest: "\u041F\u0443\u043D\u043A\u0442\u044B \u0434\u0430\u0439\u0434\u0436\u0435\u0441\u0442\u0430 \u044F \u043C\u0435\u043D\u044F\u044E \u0442\u043E\u043B\u044C\u043A\u043E \u043F\u043E \u0441\u0435\u0433\u043E\u0434\u043D\u044F\u0448\u043D\u0435\u043C\u0443 \u0434\u0430\u0439\u0434\u0436\u0435\u0441\u0442\u0443. \u041E\u0442\u0432\u0435\u0442\u044C\u0442\u0435 \u043D\u0430 \u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u0435 \u0434\u0430\u0439\u0434\u0436\u0435\u0441\u0442\u0430 \u0438\u043B\u0438 \u043D\u0430\u0436\u043C\u0438\u0442\u0435 \u0435\u0433\u043E \u043A\u043D\u043E\u043F\u043A\u0438.",
    kept: "\u0425\u043E\u0440\u043E\u0448\u043E, \u043E\u043D\u0438 \u043E\u0441\u0442\u0430\u044E\u0442\u0441\u044F \u0432 \u0441\u043F\u0438\u0441\u043A\u0435.",
    undo: "\u041E\u0442\u043C\u0435\u043D\u0438\u0442\u044C",
    skipped: (n) => `\u0415\u0449\u0451 ${n} \u043E\u0442\u0441\u044E\u0434\u0430 \u0438\u0437\u043C\u0435\u043D\u0438\u0442\u044C \u043D\u0435\u043B\u044C\u0437\u044F.`,
  },
  de: {
    saved: "In deinen Notizen gespeichert.",
    notNeeded: "Als nicht nötig markiert:",
    done: "Als erledigt markiert:",
    nothing: "Nichts geändert: diese Punkte sind schon geschlossen oder hier nicht änderbar.",
    noDigest: "Digest-Punkte ändere ich nur über den heutigen Digest. Antworte auf die Digest-Nachricht oder nutze ihre Knöpfe.",
    kept: "Gut, sie bleiben auf deiner Liste.",
    undo: "Rückgängig",
    skipped: (n) => `${n} weitere lassen sich hier nicht ändern.`,
  },
};

export const undoMarkup = (updateId: number, lang: IntentLang): InlineKeyboard =>
  ({ inline_keyboard: [[{ text: T[langOf(lang)].undo, callback_data: `u:${updateId}` }]] });

export const savedText = (lang: IntentLang): string => T[langOf(lang)].saved;
export const noDigestText = (lang: IntentLang): string => T[langOf(lang)].noDigest;
export const keptText = (lang: IntentLang): string => T[langOf(lang)].kept;

/** What a reply changed: the items by number and summary, or that nothing changed. */
export function actionReply(
  lang: IntentLang, action: "not_needed" | "done", changed: ReadonlyArray<{ n: number; summary: string }>, notChanged: number,
): string {
  const t = T[langOf(lang)];
  if (changed.length === 0) return t.nothing;
  const lines = changed.map((c) => `${c.n}. ${cutText(c.summary.replace(/\s+/g, " ").trim(), 120)}`);
  return [action === "done" ? t.done : t.notNeeded, ...lines, ...(notChanged > 0 ? ["", t.skipped(notChanged)] : [])].join("\n");
}

/** Toasts a button press answers with (Telegram shows them for a moment). */
export const TOASTS = {
  notNeeded: "Marked as not needed.",
  done: "Marked as done.",
  reopened: "Back on your list.",
  already: "That item changed already.",
  refused: "This item cannot be changed from here.",
  gone: "This button no longer works.",
  undone: (n: number) => (n === 0 ? "Nothing to undo." : `Reopened ${n} item${n === 1 ? "" : "s"}.`),
} as const;

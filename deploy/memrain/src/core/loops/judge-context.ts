/**
 * What the reply judge (reply-judge.ts) knows besides the thread itself: a few
 * short pieces of the brain about the loop's counterparty, read as the person
 * whose source the loop is in.
 *
 *   owner_wrote  the owner wrote to that person after the loop's last activity,
 *                in another thread, account or chat (loop_threads: a message of
 *                the account's own whose first other recipient is the same
 *                address hash as the loop's counterparty).
 *   history      other loops with the same counterparty and how they ended: the
 *                owner closed one as not needed, reopened one, replied, muted.
 *   person       the counterparty's person or company page, with a few facts.
 *   mention      what was said after the loop's last activity and names the
 *                counterparty: meetings, transcripts, voice and Telegram notes,
 *                other mail.
 *
 * "After" is when a message was sent, a meeting held or a note made, never
 * when its page was stored: a re-import of last month's thread is not news. Of
 * a mail thread or chat day only the messages sent since then are shown, and
 * a connector page that does not say when it happened is left out.
 *
 * At most CONTEXT_MAX_ITEMS items of CONTEXT_ITEM_CHARS each and
 * CONTEXT_MAX_CHARS in all, each led by the slug of the page it came from, so
 * the verdict can cite one.
 *
 * Access: every read runs as the brain owner, under the owner's isolation and
 * folder rules, with owner-only lineage checked after the read, and only pages
 * a model may read (model-read-opt-out.ts). A source some other person holds
 * (kept from a database with members) is never read for context, and a loop in
 * such a source gets none: it is judged on its own thread, as before.
 *
 * Bounded SQL in the same shape as the digest's reads; no model, no network.
 */
import { withoutOwnText } from "../own-text.ts";
import type { Engine } from "../engine/interface.ts";
import { readBrainAccess } from "../caller-access.ts";
import { chatOwnerAccess } from "../chat/chat-access.ts";
import { runWithIsolation, type MemberIsolation } from "../member-isolation.ts";
import { heldByMember } from "../member-sources.ts";
import type { FolderAccess } from "../folder-access.ts";
import { andFolderPage, andFolderSlug, folderClosedRows } from "../folder-access.ts";
import { andSourceScope } from "../source-scope.ts";
import { closedPageSlugs } from "../owner-only.ts";
import { factSourceOptOutSql, modelReadablePageSql } from "../model-read-opt-out.ts";
import { listFacts } from "../facts.ts";
import { Storage } from "../storage.ts";
import { notDiaryPageSql } from "./store.ts";
import { CHAT_HEAD_RE, truthTs } from "./conversations.ts";
import { mailTurns } from "./mail-attribution.ts";
import { resolveEffectiveDate } from "../effective-date.ts";

/** Context items one prompt carries at most. */
export const CONTEXT_MAX_ITEMS = 6;
/** Characters of one item's text. */
export const CONTEXT_ITEM_CHARS = 400;
/** Characters of all items together. */
export const CONTEXT_MAX_CHARS = 3000;

export type ContextKind = "owner_wrote" | "history" | "person" | "mention";

export interface ContextItem {
  kind: ContextKind;
  /** The page the item came from: what a verdict's evidence names. */
  slug: string;
  /** ISO time of the page's activity, when known. */
  at: string | null;
  text: string;
}

/** How the judge reads for one source: the owner's read set, isolation and folder rules. */
export interface JudgeReader {
  /** undefined: the whole brain (a brain with no sources held by anyone else). */
  readSources: string[] | undefined;
  /** Reads as someone other than the brain owner: diary pages and owner-only lineage stay out. Always false here. */
  remote: boolean;
  isolation: MemberIsolation | null;
  folder: FolderAccess | null;
}

/** The loop fields the context is gathered from. */
export interface JudgeLoop {
  id: number;
  source_id: string;
  thread_ref: string | null;
  page_slug: string;
  counterparty_label: string | null;
  counterparty_key: string | null;
  last_activity_at: string;
}

/**
 * The reader for loops in `sourceId`: the brain owner. Null (no context) when
 * the source is held by someone other than the owner (a database with
 * members), so nothing of the owner's is read into another person's loop. Every
 * source another person holds is closed, so their text never reaches the
 * owner's loop either.
 */
export async function judgeReaderFor(engine: Engine, sourceId: string): Promise<JudgeReader | null> {
  // heldByMember asks the tables directly, so a kept member counts even where the brain no longer serves several people.
  if (await heldByMember(engine, sourceId)) return null;
  const brain = await readBrainAccess(engine);
  const access = await chatOwnerAccess(engine, "operator");
  if (!access.live) return null;
  const foreign = new Set<string>();
  for (const s of brain.allSources) if (await heldByMember(engine, s)) foreign.add(s);
  if (foreign.size === 0 && access.isolation === null) {
    return { readSources: access.readSources, remote: access.remote, isolation: null, folder: access.folder };
  }
  // The loop's own source is the owner's to read, whatever a grant says.
  const readSources = [...new Set([...(access.readSources ?? brain.allSources), sourceId])].filter(s => !foreign.has(s)).sort();
  const isolation: MemberIsolation | null = access.isolation === null ? null : {
    ...access.isolation,
    closed: [...new Set([...access.isolation.closed, ...foreign])].filter(s => s !== sourceId).sort(),
    readSet: readSources,
  };
  return { readSources, remote: access.remote, isolation, folder: access.folder };
}

/** Free-mail domains name no company: never matched as one. */
const FREEMAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com", "icloud.com", "me.com",
  "aol.com", "gmx.de", "gmx.net", "web.de", "t-online.de", "proton.me", "protonmail.com", "mail.ru", "yandex.ru", "example.com",
]);

/** Name, address and company domain from a counterparty label (`Name <address>`, an address, or a name). */
export function counterpartyTerms(label: string | null): { name: string; email: string; domain: string } {
  const raw = (label ?? "").replace(/\s+/g, " ").trim();
  const lt = raw.lastIndexOf("<");
  const bracketed = lt >= 0 && raw.endsWith(">") ? raw.slice(lt + 1, -1) : "";
  const isAddress = (a: string) => /^[^\s@<>]+@[^\s@<>]+$/.test(a);
  const email = (isAddress(bracketed) ? bracketed : isAddress(raw) ? raw : "").toLowerCase();
  const rawName = (isAddress(bracketed) ? raw.slice(0, lt) : email ? "" : raw).trim().replace(/^["']|["']$/g, "").trim();
  // A name too short or without letters would match half the brain.
  const name = rawName.length >= 4 && /\p{L}{2}/u.test(rawName) ? rawName.toLowerCase() : "";
  const host = email.slice(email.indexOf("@") + 1);
  return { name, email, domain: email && !FREEMAIL.has(host) ? host : "" };
}

const toIso = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

const flat = (s: string) => s.replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim();

/** `max` characters of `body` around the first of `terms` it holds, else its end (the newest message). */
export function snippetAround(body: string, terms: readonly string[], max: number = CONTEXT_ITEM_CHARS): string {
  const text = flat(body);
  if (text.length <= max) return text;
  const lower = text.toLowerCase();
  const at = terms.map(t => (t ? lower.indexOf(t) : -1)).filter(i => i >= 0).sort((a, b) => a - b)[0];
  if (at === undefined) return `…${text.slice(text.length - max + 1)}`;
  const start = Math.max(0, Math.min(at - Math.floor(max / 3), text.length - max));
  return `${start > 0 ? "…" : ""}${text.slice(start, start + max - 1)}${start + max - 1 < text.length ? "…" : ""}`;
}

/** When what a page tells happened, as far as its importer says; a page typed or noted here is as old as its creation. */
export const EVENT_AT_SQL = `COALESCE(${truthTs("p", "last_activity_at")}, ${truthTs("p", "voicenotes_event_at")},
  CASE WHEN p.compiled_truth->>'origin' = 'connector' THEN NULL ELSE p.created_at END)`;

interface MentionRow {
  slug: string; title: string | null; markdown_body: string; type: string; compiled_truth: Record<string, unknown> | null; signals: unknown; event_at: unknown;
}

/** The part of a page said after `since` that names one of `needles`, and when; null when there is none. */
export function saidSince(row: MentionRow, since: string, needles: readonly string[]): { at: string; text: string } | null {
  const names = (s: string) => needles.some(n => s.toLowerCase().includes(n));
  const latest = (parts: Array<{ at: string; text: string }>) => {
    const later = parts.filter(p => p.at > since);
    return later.length > 0 && (names(row.title ?? "") || later.some(p => names(p.text)))
      ? { at: later.at(-1)!.at, text: later.map(p => p.text).join("\n") } : null;
  };
  const said = withoutOwnText(row.markdown_body);
  const eventAt = toIso(row.event_at);
  if (eventAt === null || eventAt <= since) return null;
  if (row.type === "connector-mail") {
    const turns = mailTurns(said, row.signals);
    return turns === null ? null : latest(turns.flatMap(t => {
      const at = toIso(t.at);
      return at === null ? [] : [{ at, text: `${t.from}${t.header}: ${t.text}` }];
    }));
  }
  if (row.type === "connector-chat") {
    const day = toIso(row.compiled_truth?.["occurred_at"])?.slice(0, 10);
    if (day === undefined) return null;
    const parts: Array<{ at: string; text: string }> = [];
    for (const line of said.split("\n")) {
      const stamp = CHAT_HEAD_RE.test(line) ? /^(?:(\d{4}-\d{2}-\d{2}) )?(\d{2}:\d{2}) /.exec(line) : null;
      // The page tells the minute only: a message in the very minute of the loop's last activity is not later.
      if (stamp) parts.push({ at: `${stamp[1] ?? day}T${stamp[2]}:00.000Z`, text: line });
      else if (parts.length > 0) parts.at(-1)!.text += `\n${line}`;
    }
    return latest(parts);
  }
  // A page that dates itself earlier than it was stored (an imported note) is as old as it says.
  const declared = row.compiled_truth?.["origin"] === "connector" ? null : resolveEffectiveDate(row.compiled_truth, row.slug);
  if (declared !== null && declared.slice(0, 10) < eventAt.slice(0, 10)) return declared > since ? { at: declared, text: said } : null;
  return { at: eventAt, text: said };
}

/** Plain words for how another loop with the same person ended. */
function historyLine(r: { loop_type: string; status: string; closed_by: string | null; reply_check: string | null; reply_check_reason: string | null; summary: string; last_activity_at: unknown }): string {
  const what = r.loop_type === "unanswered_inbound" ? "reply owed" : r.loop_type.replace(/_/g, " ");
  const how = r.status === "open"
    ? r.reply_check_reason === "reopened by the owner" ? "the owner reopened it: a reply was needed" : "still open"
    : ({
        owner_not_needed: r.reply_check === "not_needed" ? "the owner said no reply was needed" : "the owner closed it",
        owner_done: "the owner closed it",
        not_reply_needed: "a model judged it not needed, not the owner",
        reply: "the owner replied",
        owner: "the owner closed it",
        muted: "the owner muted this sender or thread",
      } as Record<string, string>)[r.closed_by ?? ""] ?? `closed (${r.closed_by ?? r.status})`;
  return `earlier loop, ${what}, ${(toIso(r.last_activity_at) ?? "").slice(0, 10)}: ${how}. ${flat(r.summary).slice(0, 160)}`;
}

/**
 * The context of one loop, read as `reader`. Never throws for a missing
 * counterparty: a loop with neither a name, an address nor a key gets none.
 */
export async function gatherJudgeContext(engine: Engine, loop: JudgeLoop, reader: JudgeReader): Promise<ContextItem[]> {
  const terms = counterpartyTerms(loop.counterparty_label);
  if (!terms.name && !terms.email && !loop.counterparty_key) return [];
  return runWithIsolation(reader.isolation, reader.folder, async () => {
    const since = toIso(loop.last_activity_at) ?? new Date(0).toISOString();
    const pageFence = (params: unknown[]) =>
      `${andSourceScope("p.source_id", reader.readSources, params)}${andFolderSlug("p.source_id", "p.slug")}${andFolderPage("p.slug")}`
      + ` AND ${modelReadablePageSql("p")}${reader.remote ? ` AND ${notDiaryPageSql("p")}` : ""}`;
    const items: ContextItem[] = [];

    // The owner wrote to this person after the loop's last activity, elsewhere.
    if (loop.counterparty_key) {
      const params: unknown[] = [since, loop.counterparty_key, loop.page_slug, loop.thread_ref ?? ""];
      const r = await engine.query<{ slug: string; title: string | null; markdown_body: string; signals: unknown; at: unknown }>(
        `SELECT p.slug, p.title, p.markdown_body, t.signals, t.last_activity_at AS at
           FROM loop_threads t JOIN pages p ON p.slug = t.page_slug AND p.source_id = t.source_id AND p.deleted_at IS NULL
          WHERE t.kind IN ('mail', 'chat') AND t.last_activity_at > $1::timestamptz AND t.page_slug <> $3 AND t.thread_ref <> $4
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.signals->'messages') = 'array' THEN t.signals->'messages' ELSE '[]'::jsonb END) AS m(v)
                         WHERE m.v->>'mine' = 'true' AND m.v->>'toKey' = $2 AND (m.v->>'at') COLLATE "C" > to_char($1::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS'))
            ${pageFence(params)}
          ORDER BY t.last_activity_at DESC, p.slug
          LIMIT 4`,
        params,
      );
      for (const row of r.rows) {
        // The owner's own message to them, not the thread's end: someone else may have written last.
        const keys = ((row.signals as { messages?: Array<{ toKey?: unknown }> } | null)?.messages ?? []).map(m => m.toKey);
        const said = withoutOwnText(row.markdown_body);
        const own = mailTurns(said, row.signals)?.filter((t, i) => t.mine && keys[i] === loop.counterparty_key && (toIso(t.at) ?? "") > since).at(-1);
        items.push({ kind: "owner_wrote", slug: row.slug, at: toIso(own?.at ?? row.at), text: `the owner wrote to them later: ${flat(row.title ?? "")} — ${snippetAround(own?.text || said, [], CONTEXT_ITEM_CHARS - 80)}` });
      }
    }

    // Other loops with the same person, and how they ended.
    if (loop.counterparty_key) {
      const params: unknown[] = [loop.counterparty_key, loop.id];
      const r = await engine.query<{ page_slug: string | null; loop_type: string; status: string; closed_by: string | null; reply_check: string | null; reply_check_reason: string | null; summary: string; last_activity_at: unknown }>(
        `SELECT l.page_slug, l.loop_type, l.status, l.closed_by, l.reply_check, l.reply_check_reason, l.summary, l.last_activity_at
           FROM open_loops l JOIN pages p ON p.slug = l.page_slug AND p.source_id = l.source_id AND p.deleted_at IS NULL
          WHERE l.counterparty_key = $1 AND l.id <> $2${andSourceScope("l.source_id", reader.readSources, params)}${andFolderSlug("l.source_id", "l.page_slug")}${andFolderPage("l.page_slug")}
            AND ${modelReadablePageSql("p")}${reader.remote ? ` AND ${notDiaryPageSql("p")}` : ""}
          ORDER BY ((l.closed_by = 'owner_not_needed' AND l.reply_check = 'not_needed') OR l.reply_check_reason = 'reopened by the owner') DESC, l.last_activity_at DESC, l.id DESC
          LIMIT 3`,
        params,
      );
      for (const row of r.rows) {
        if (row.page_slug) items.push({ kind: "history", slug: row.page_slug, at: toIso(row.last_activity_at), text: historyLine(row) });
      }
    }

    // The person's (or company's) own page, with a few facts.
    if (terms.name || terms.email || terms.domain) {
      const params: unknown[] = [terms.email, terms.name, terms.domain];
      const r = await engine.query<{ slug: string; title: string | null; markdown_body: string; type: string }>(
        `SELECT p.slug, p.title, p.markdown_body, p.type FROM pages p
          WHERE p.deleted_at IS NULL
            AND (p.slug LIKE 'people/%' OR p.slug LIKE 'companies/%' OR lower(btrim(p.type)) IN ('person', 'company', 'organization'))
            AND (($1 <> '' AND (lower(btrim(p.compiled_truth->>'email')) = $1
                    OR (jsonb_typeof(p.compiled_truth->'emails') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(p.compiled_truth->'emails') v WHERE lower(btrim(v)) = $1))
                    OR EXISTS (SELECT 1 FROM page_aliases pa WHERE pa.slug = p.slug AND pa.source_id = p.source_id AND pa.alias_norm = $1)))
              OR ($2 <> '' AND lower(btrim(COALESCE(p.title, ''))) = $2)
              OR ($3 <> '' AND lower(btrim(p.compiled_truth->>'domain')) = $3))
            ${pageFence(params)}
          ORDER BY (lower(btrim(p.type)) = 'person') DESC, p.updated_at DESC, p.slug
          LIMIT 2`,
        params,
      );
      for (const row of r.rows) {
        let text = `${row.type} page ${flat(row.title ?? "")}: ${snippetAround(row.markdown_body.replace(/^---[\s\S]*?\n---\n?/, ""), [], 240)}`;
        const facts = await personFacts(engine, row.slug, reader);
        if (facts.length > 0) text = `${text} Facts: ${facts.join("; ")}`;
        items.push({ kind: "person", slug: row.slug, at: null, text: text.slice(0, CONTEXT_ITEM_CHARS) });
      }
    }

    // What was said since and names the person: meetings, notes, other mail.
    const needles = [terms.email, terms.name].filter(Boolean);
    if (needles.length > 0) {
      const params: unknown[] = [since, loop.page_slug, needles, loop.thread_ref ?? ""];
      const r = await engine.query<MentionRow>(
        `SELECT p.slug, p.title, p.markdown_body, p.type, p.compiled_truth, ${EVENT_AT_SQL} AS event_at,
                (SELECT t.signals FROM loop_threads t WHERE t.source_id = p.source_id AND t.page_slug = p.slug LIMIT 1) AS signals
           FROM pages p
          WHERE p.deleted_at IS NULL AND ${EVENT_AT_SQL} > $1::timestamptz AND ${EVENT_AT_SQL} <= now() AND p.slug <> $2
            AND NOT (p.slug LIKE 'people/%' OR p.slug LIKE 'companies/%')
            AND NOT EXISTS (SELECT 1 FROM loop_threads t WHERE t.source_id = p.source_id AND t.page_slug = p.slug AND t.thread_ref = $4)
            AND EXISTS (SELECT 1 FROM unnest($3::text[]) AS n(term)
                         WHERE strpos(lower(COALESCE(p.title, '')), n.term) > 0 OR strpos(lower(p.markdown_body), n.term) > 0)
            ${pageFence(params)}
          ORDER BY ${EVENT_AT_SQL} DESC, p.slug
          LIMIT 12`,
        params,
      );
      const said = r.rows.flatMap(row => {
        const part = saidSince(row, since, needles);
        return part === null ? [] : [{ row, part }];
      }).sort((a, b) => b.part.at.localeCompare(a.part.at));
      for (const { row, part } of said) {
        items.push({ kind: "mention", slug: row.slug, at: part.at, text: `${row.type} ${flat(row.title ?? "")}: ${snippetAround(part.text, needles, CONTEXT_ITEM_CHARS - 60)}` });
      }
    }

    // What this reader may not see by lineage (owner-only, another member's) is dropped after the read.
    const closed = await closedPageSlugs(engine, items.map(i => i.slug), reader.remote);
    const seen = new Set<string>();
    const out: ContextItem[] = [];
    let chars = 0;
    for (const item of items) {
      // One line per page: the first kind found (the list is in priority order) speaks for it.
      const key = item.slug;
      if (closed.has(item.slug) || seen.has(key)) continue;
      const text = item.text.slice(0, CONTEXT_ITEM_CHARS);
      if (out.length >= CONTEXT_MAX_ITEMS || chars + text.length > CONTEXT_MAX_CHARS) break;
      seen.add(key);
      out.push({ ...item, text });
      chars += text.length;
    }
    return out;
  });
}

/** Up to three current facts about `slug` this reader may see. */
async function personFacts(engine: Engine, slug: string, reader: JudgeReader): Promise<string[]> {
  try {
    const facts = await listFacts(new Storage(engine), slug, {
      limit: 3, order: "recency",
      ...(reader.readSources !== undefined ? { sourceIds: reader.readSources } : {}),
      ...(reader.remote ? { visibility: ["world"], excludeDiary: true } : {}),
    });
    const closed = new Set(await folderClosedRows(engine, "fact", facts.map(f => String(f.id))));
    const optedOut = await engine.query<{ id: string }>(
      // scope: upstream the facts the reader's own scoped read returned; this only drops some
      `SELECT f.id::text AS id FROM entity_facts f WHERE f.id = ANY($1::bigint[]) AND ${factSourceOptOutSql("f")}`, [facts.map(f => f.id)]);
    for (const row of optedOut.rows) closed.add(row.id);
    return facts.filter(f => !closed.has(String(f.id))).map(f => flat(f.fact).slice(0, 120));
  } catch {
    // A slug listFacts refuses (an unusual page name) has no facts to add.
    return [];
  }
}

/** The context as the prompt shows it: one line per item, led by its kind and slug. */
export function renderContext(items: readonly ContextItem[]): string {
  return items.map(i => `[${i.kind}] ${i.slug}${i.at ? ` (${i.at.slice(0, 10)})` : ""}: ${i.text}`).join("\n");
}

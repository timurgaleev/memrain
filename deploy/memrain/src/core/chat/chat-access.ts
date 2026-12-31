/**
 * What a chat owner may read now, on a team brain (core/member-isolation.ts).
 *
 * The operator's chat (admin panel) reads as the brain owner; a member's
 * chat reads its personal source and its groups' sources (in collections mode:
 * every source placed in its ceiling). Either loses the
 * other members' personal sources, and a member that is not the owner loses
 * the owner-only sources, also off a team brain. A stored answer and a share link quote
 * rows read at answer time, so both are checked again against the owner's
 * current access before they are shown: an answer that cites a row the owner
 * can no longer read is withheld.
 *
 * On a brain that is not a team brain and holds no owner-only source nothing
 * here narrows or withholds.
 */
import type { Engine } from "../engine/interface.ts";
import { readBrainAccess } from "../caller-access.ts";
import { memberAccess } from "../members.ts";
import { ACCESS_STATE_COLUMN, memberAppSources, parseAccessState } from "../collection-access.ts";
import { andMemberLineage, isolationFor, narrowMemberScope, readMemberSources, runWithIsolation, worldOrOwnSql, type MemberIsolation } from "../member-isolation.ts";
import { closedPageSlugs, fenceOwnerOnlyHits, narrowOwnerOnlyScope, ownerOnlyLineageSql } from "../owner-only.ts";
import { andFolderDoc, andFolderSlug, folderClosedPlaces, resolveFolderAccess, type FolderAccess } from "../folder-access.ts";
import { takeOwnerFilterSql } from "../synthesis/takes-owner.ts";
import type { ChatCitation, ChatOwner } from "./store.ts";

export interface ChatOwnerAccess {
  isolation: MemberIsolation | null;
  /** The owner's folder access (core/folder-access.ts); null when no folder rule restricts it. */
  folder: FolderAccess | null;
  /** The owner's read set after isolation; undefined reads the whole brain (operator, not a team brain). */
  readSources: string[] | undefined;
  /** The owner reads as a member (remote), not as the brain owner. */
  remote: boolean;
  /** An owner-only source is closed to this owner, so its stored answers are checked off a team brain too. */
  ownerOnlyClosed?: boolean;
  /** False when the owner is a member that may no longer read at all (disabled, removed, missing). */
  live: boolean;
}

const MEMBER_PREFIX = "member:";

/** The current access of the chat owner `key` (`operator` or `member:<id>`). */
export async function chatOwnerAccess(engine: Engine, key: string): Promise<ChatOwnerAccess> {
  const brain = await readBrainAccess(engine);
  const ms = await readMemberSources(engine, brain.serves.several);
  if (!key.startsWith(MEMBER_PREFIX)) {
    const isolation = isolationFor(ms, { member: brain.ownerMember, owner: true }, undefined, brain.allSources);
    const folder = brain.folderRulesActive ? await resolveFolderAccess(engine, { member: brain.ownerMember, owner: true }) : null;
    return { isolation, folder, readSources: narrowMemberScope(undefined, isolation, brain.allSources), remote: false, live: true };
  }
  const id = key.slice(MEMBER_PREFIX.length);
  const access = await memberAccess(engine, [id]);
  if (access === null || access.refused !== null) return { isolation: null, folder: null, readSources: [], remote: true, live: false };
  const row = await engine.query<{ access_state: unknown }>(
    // scope: operator-only the brain's access model, read before the chat owner's reads
    `SELECT ${ACCESS_STATE_COLUMN}`,
  );
  // Collections are the only access model; an unreadable or other state reads nothing (fail closed).
  const state = parseAccessState(row.rows[0]?.access_state);
  if (state?.model !== "collections") return { isolation: null, folder: null, readSources: [], remote: true, live: false };
  const owner = id === brain.ownerMember;
  // A source marked owner-only after it was shared leaves the member's set here, as in MCP dispatch.
  const granted = narrowOwnerOnlyScope(await memberAppSources(engine, id), brain, !owner);
  const isolation = isolationFor(ms, { member: id, owner }, granted, brain.allSources);
  const folder = brain.folderRulesActive ? await resolveFolderAccess(engine, { member: id, owner }) : null;
  return { isolation, folder, readSources: narrowMemberScope(granted, isolation, brain.allSources), remote: !owner, ownerOnlyClosed: !owner && brain.ownerOnlySources.length > 0, live: true };
}

/**
 * The chat owner of member `memberId` asking from outside /app (Telegram): its
 * own key, personal source, current read set and the spend id its /app chat
 * books under, so both share one per-person cap. Null while the member may not
 * read or has no personal source.
 */
export async function memberChatOwnerFor(engine: Engine, memberId: string): Promise<{ owner: ChatOwner; access: ChatOwnerAccess } | null> {
  const access = await chatOwnerAccess(engine, `${MEMBER_PREFIX}${memberId}`);
  if (!access.live) return null;
  const row = await engine.query<{ personal_source_id: string | null }>(
    // scope: operator-only the one chat owner's own member row
    `SELECT personal_source_id FROM members WHERE id = $1`,
    [memberId],
  );
  const personal = row.rows[0]?.personal_source_id ?? null;
  if (personal === null) return null;
  return {
    owner: { key: `${MEMBER_PREFIX}${memberId}`, sourceId: personal, readSources: access.readSources ?? [personal], spendId: `memrain_chat_m_${memberId}`, fenceDiary: true },
    access,
  };
}

/** A chat owner narrowed to its current access on a team brain; unchanged elsewhere. */
export function isolatedChatOwner(owner: ChatOwner, access: ChatOwnerAccess): ChatOwner {
  if (access.isolation === null) return owner;
  return access.readSources === undefined ? owner : { ...owner, readSources: access.readSources };
}

/** Nothing narrows this owner, so its stored answers show as they always have. */
const unrestricted = (a: ChatOwnerAccess): boolean => a.isolation === null && a.folder === null && a.ownerOnlyClosed !== true;

/** Whether every row an answer cites is still readable by its owner. Always true for an unrestricted owner. */
export async function citationsReadable(
  engine: Engine,
  key: string,
  citations: readonly ChatCitation[],
  known?: ChatOwnerAccess,
): Promise<boolean> {
  const access = known ?? await chatOwnerAccess(engine, key);
  if (!access.live) return false;
  if (unrestricted(access)) return true;
  return runWithIsolation(access.isolation, access.folder, async () => {
    const pages = [...new Set(citations.filter((c) => c.kind === "page").map((c) => c.slug))];
    const takes = [...new Set(citations.filter((c) => c.kind === "take").map((c) => c.slug))];
    if (pages.length > 0) {
      const params: unknown[] = [pages];
      const scope = access.readSources === undefined ? "" : ` AND source_id = ANY($${params.push(access.readSources)}::text[])`;
      const found = await engine.query<{ slug: string; type: string | null }>(
        // scope: upstream the slugs an answer cited, within the owner's current read set
        `SELECT slug, type FROM pages WHERE slug = ANY($1::text[]) AND deleted_at IS NULL${scope}${andFolderSlug("source_id", "slug")}`,
        params,
      );
      if (found.rows.length !== pages.length) return false;
      if (access.remote && found.rows.some((p) => p.slug.startsWith("life/diary/") || ["diary", "journal"].includes((p.type ?? "").trim().toLowerCase()))) {
        return false;
      }
      if ((await closedPageSlugs(engine, pages, access.remote)).size > 0) return false;
    }
    if (takes.length > 0) {
      const params: unknown[] = [takes];
      const filter = takeOwnerFilterSql("t", params, {
        ...(access.readSources !== undefined ? { sourceIds: access.readSources } : {}),
        excludeDiary: access.remote,
      });
      const found = await engine.query<{ take_key: string }>(
        // scope: upstream the take keys an answer cited, within the owner's current read set
        `SELECT DISTINCT t.take_key FROM synth_takes t WHERE t.take_key = ANY($1::text[])${filter}`,
        params,
      );
      if (found.rows.length !== takes.length) return false;
    }
    return true;
  });
}

/**
 * The cited rows that not every enabled member can read, by slug; empty off a
 * team brain. A share link on a team brain is refused while this is not empty.
 */
export async function citationsNotTeamReadable(engine: Engine, citations: readonly ChatCitation[], messageId?: number): Promise<string[]> {
  const brain = await readBrainAccess(engine);
  const team = (await readMemberSources(engine, brain.serves.several)).team;
  // A share link is read by whoever holds it: under folder rules it may quote nothing a rule covers.
  const publicClosed = brain.folderRulesActive ? await notPublicReadable(engine, citations, messageId) : [];
  if (!team) return publicClosed;
  const members = (await engine.query<{ id: string }>(`SELECT id FROM members WHERE status = 'enabled' ORDER BY id`)).rows.map((m) => m.id);
  const ev = messageId === undefined ? undefined : (await engine.query<{ pages: string[]; takes: string[]; facts: Array<number | string>; events: Array<number | string> }>(
    `SELECT pages, takes, facts, events FROM chat_answer_evidence WHERE message_id = $1`, [messageId])).rows[0];
  if (messageId !== undefined && !ev) return ["(this answer has no evidence record)"];
  const closed = new Set<string>(publicClosed);
  for (const id of members) {
    const access = await chatOwnerAccess(engine, `member:${id}`);
    for (const c of citations) {
      if (!closed.has(c.slug) && !(await citationsReadable(engine, `member:${id}`, [c], access))) closed.add(c.slug);
    }
    if (ev && (access.isolation !== null || access.folder !== null)) {
      const iso = access.isolation;
      const one = (e: Partial<AnswerEvidence>) => runWithIsolation(iso, access.folder, () => evidenceReadable(engine, access, { pages: [], takes: [], facts: [], events: [], ...e }));
      for (const ref of ev.pages) if (!closed.has(ref) && !(await one({ pages: [ref] }))) closed.add(ref);
      for (const key of ev.takes) if (!closed.has(`take:${key}`) && !(await one({ takes: [key] }))) closed.add(`take:${key}`);
      for (const f of ev.facts.map(Number)) if (!closed.has(`fact:${f}`) && !(await one({ facts: [f] }))) closed.add(`fact:${f}`);
      for (const t of ev.events.map(Number)) if (!closed.has(`timeline:${t}`) && !(await one({ events: [t] }))) closed.add(`timeline:${t}`);
    }
  }
  return [...closed].sort();
}

/**
 * What a share link may no longer quote because a folder rule now covers it:
 * a link's reader is named by no rule. Empty while folder rules are off.
 */
export async function closedToLinkReaders(engine: Engine, citations: readonly ChatCitation[], messageId: number): Promise<string[]> {
  return (await readBrainAccess(engine)).folderRulesActive ? notPublicReadable(engine, citations, messageId) : [];
}

/** The cited rows and evidence a caller no rule names (a share link's reader) may not read; empty when nothing is covered. */
async function notPublicReadable(engine: Engine, citations: readonly ChatCitation[], messageId?: number): Promise<string[]> {
  const folder = await resolveFolderAccess(engine, { member: null, owner: false });
  if (folder === null) return [];
  // Only the folder test applies here: what else a share may quote is decided where it is created.
  const access: ChatOwnerAccess = { isolation: null, folder, readSources: undefined, remote: false, live: true };
  const closed = new Set<string>();
  for (const c of citations) {
    if (!(await citationsReadable(engine, "public", [c], access))) closed.add(c.slug);
  }
  const ev = messageId === undefined ? undefined : (await engine.query<{ pages: string[]; takes: string[]; facts: Array<number | string>; events: Array<number | string> }>(
    `SELECT pages, takes, facts, events FROM chat_answer_evidence WHERE message_id = $1`, [messageId])).rows[0];
  if (ev) {
    const one = (e: Partial<AnswerEvidence>) => runWithIsolation(null, folder, () => evidenceReadable(engine, access, { pages: [], takes: [], facts: [], events: [], ...e }));
    for (const ref of ev.pages) if (!(await one({ pages: [ref] }))) closed.add(ref);
    for (const key of ev.takes) if (!(await one({ takes: [key] }))) closed.add(`take:${key}`);
    for (const f of ev.facts.map(Number)) if (!(await one({ facts: [f] }))) closed.add(`fact:${f}`);
    for (const t of ev.events.map(Number)) if (!(await one({ events: [t] }))) closed.add(`timeline:${t}`);
  }
  return [...closed].sort();
}

/** What an answer's model read: page and document refs, take keys, fact and timeline ids. */
export interface AnswerEvidence {
  pages: readonly string[];
  takes: readonly string[];
  facts: readonly number[];
  events: readonly number[];
}

export async function recordAnswerEvidence(engine: Pick<Engine, "query">, messageId: number, e: AnswerEvidence): Promise<void> {
  await engine.query(
    `INSERT INTO chat_answer_evidence (message_id, pages, takes, facts, events) VALUES ($1, $2::text[], $3::text[], $4::bigint[], $5::bigint[])
     ON CONFLICT (message_id) DO NOTHING`,
    [messageId, [...e.pages], [...e.takes], e.facts.map(Number), e.events.map(Number)],
  );
}

/**
 * Whether an owner can still read everything a stored answer was built from:
 * its citations and its whole recorded evidence. Always true for an
 * unrestricted owner. For any other an answer with no evidence record (stored before it was
 * kept) is withheld.
 */
export async function answerReadable(
  engine: Engine,
  key: string,
  messageId: number,
  citations: readonly ChatCitation[],
  known?: ChatOwnerAccess,
): Promise<boolean> {
  const access = known ?? await chatOwnerAccess(engine, key);
  if (!access.live) return false;
  if (unrestricted(access)) return true;
  const ev = (await engine.query<{ pages: string[]; takes: string[]; facts: Array<number | string>; events: Array<number | string> }>(
    `SELECT pages, takes, facts, events FROM chat_answer_evidence WHERE message_id = $1`, [messageId],
  )).rows[0];
  if (!ev) return false;
  if (!(await citationsReadable(engine, key, citations, access))) return false;
  return runWithIsolation(access.isolation, access.folder, async () => evidenceReadable(engine, access, {
    pages: ev.pages, takes: ev.takes, facts: ev.facts.map(Number), events: ev.events.map(Number),
  }));
}

/** What the answer's model read, or null for an answer stored before that was kept. */
export async function storedEvidence(engine: Pick<Engine, "query">, messageId: number): Promise<AnswerEvidence | null> {
  const ev = (await engine.query<{ pages: string[]; takes: string[]; facts: Array<number | string>; events: Array<number | string> }>(
    `SELECT pages, takes, facts, events FROM chat_answer_evidence WHERE message_id = $1`, [messageId])).rows[0];
  return ev ? { pages: ev.pages, takes: ev.takes, facts: ev.facts.map(Number), events: ev.events.map(Number) } : null;
}

/** Whether the owner `key` may still see the page an answer was saved as. */
export function savedPageReadable(engine: Engine, key: string, slug: string, known?: ChatOwnerAccess): Promise<boolean> {
  return citationsReadable(engine, key, [{ n: 1, kind: "page", slug, title: slug }], known);
}

/** Whether a folder rule keeps the owner `key` from writing at `slug` in `sourceId`, whatever is there. */
export async function folderClosedTo(engine: Engine, key: string, sourceId: string, slug: string): Promise<boolean> {
  const access = await chatOwnerAccess(engine, key);
  return runWithIsolation(access.isolation, access.folder, async () => (await folderClosedPlaces(engine, [slug], sourceId)).size > 0);
}

/**
 * Whether everyone who reads `sourceId` may see everything an answer was
 * built from: a reader bound to no member (world facts and takes, no diary,
 * nothing owner-only) and each member who reads that source. False for an
 * answer with no evidence record.
 */
export async function openToReadersOf(engine: Engine, sourceId: string, messageId: number, citations: readonly ChatCitation[]): Promise<boolean> {
  const ev = await storedEvidence(engine, messageId);
  if (ev === null) return false;
  const r = await engine.query<{ closed: boolean }>(
    // scope: operator-only whether the owner's own answer drew on a diary or on another holder's take, never what they hold
    `SELECT EXISTS (SELECT 1 FROM unnest($1::text[]) AS x(key)
                     WHERE NOT EXISTS (SELECT 1 FROM synth_takes t WHERE t.take_key = x.key AND t.holder = 'world'))
         OR EXISTS (SELECT 1 FROM unnest($2::text[]) AS x(ref) CROSS JOIN LATERAL memrain_ref_pages(x.ref) AS c(slug) JOIN pages p ON p.slug = c.slug
                     WHERE p.slug LIKE 'life/diary/%' OR lower(btrim(p.type)) IN ('diary', 'journal')) AS closed`,
    [[...ev.takes], [...ev.pages]],
  );
  if (r.rows[0]?.closed !== false) return false;
  const unbound: ChatOwnerAccess = { isolation: null, folder: null, readSources: undefined, remote: true, live: true };
  if (!(await runWithIsolation(null, null, () => evidenceReadable(engine, unbound, ev)))) return false;
  const members = (await engine.query<{ id: string }>(`SELECT id FROM members WHERE status = 'enabled' ORDER BY id`)).rows;
  for (const { id } of members) {
    const key = `${MEMBER_PREFIX}${id}`;
    const access = await chatOwnerAccess(engine, key);
    // The owner reads what the owner asked.
    if (!access.remote || !access.live || access.readSources?.includes(sourceId) === false) continue;
    if (!(await answerReadable(engine, key, messageId, citations, access))) return false;
  }
  return true;
}

/**
 * The owner's own recent answers that `text` repeats: a messenger hands back
 * the message replied to as text, cut and with its sources line added. Told
 * apart by letters and digits alone, by their first 200.
 */
export async function answersRepeatedIn(engine: Engine, key: string, text: string): Promise<Array<{ id: number; citations: ChatCitation[] }>> {
  const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const said = plain(text);
  if (said === "") return [];
  const r = await engine.query<{ id: number | string; content: string; citations: ChatCitation[] | string | null }>(
    // scope: upstream the chat owner's own answers, by the owner key of their threads
    `SELECT m.id, m.content, m.citations FROM chat_messages m JOIN chat_threads t ON t.id = m.thread_id
      WHERE t.owner_key = $1 AND m.role = 'assistant' AND m.status = 'ok' AND m.content <> ''
      ORDER BY m.id DESC LIMIT 200`,
    [key],
  );
  return r.rows
    .filter((m) => { const answer = plain(m.content); return answer !== "" && (said.includes(answer.slice(0, 200)) || answer.includes(said.slice(0, 200))); })
    .map((m) => ({ id: Number(m.id), citations: typeof m.citations === "string" ? JSON.parse(m.citations) as ChatCitation[] : m.citations ?? [] }));
}

async function evidenceReadable(engine: Engine, access: ChatOwnerAccess, ev: AnswerEvidence): Promise<boolean> {
  const scope = (col: string, params: unknown[]) =>
    access.readSources === undefined ? "" : ` AND ${col} = ANY($${params.push(access.readSources)}::text[])`;
  const refs = [...new Set(ev.pages)];
  if (refs.length > 0) {
    const params: unknown[] = [refs];
    const docScope = scope("d.source_id", params);
    const pageScope = access.readSources === undefined ? "" : ` AND p.source_id = ANY($2::text[])`;
    const found = await engine.query<{ ref: string }>(
      // scope: upstream the refs the owner's own answer read, within the owner's current read set
      `SELECT r.ref FROM unnest($1::text[]) AS r(ref)
        WHERE EXISTS (SELECT 1 FROM documents d WHERE (d.source_path = r.ref OR d.id = r.ref) AND d.deleted_at IS NULL${docScope}${andFolderDoc("d")})
           OR EXISTS (SELECT 1 FROM pages p WHERE p.slug = r.ref AND p.deleted_at IS NULL${pageScope}${andFolderSlug("p.source_id", "p.slug")})`,
      params,
    );
    if (found.rows.length !== refs.length) return false;
    if ((await fenceOwnerOnlyHits(engine, refs.map((sourcePath) => ({ sourcePath })), access.remote)).length !== refs.length) return false;
    if ((await closedPageSlugs(engine, refs, access.remote)).size > 0) return false;
  }
  const takes = [...new Set(ev.takes)];
  if (takes.length > 0) {
    const params: unknown[] = [takes];
    const filter = takeOwnerFilterSql("t", params, {
      ...(access.readSources !== undefined ? { sourceIds: access.readSources } : {}),
      excludeDiary: access.remote,
    });
    const found = await engine.query<{ take_key: string }>(
      // scope: upstream the take keys the owner's own answer read, within the owner's current read set
      `SELECT DISTINCT t.take_key FROM synth_takes t WHERE t.take_key = ANY($1::text[])${filter}`, params);
    if (found.rows.length !== takes.length) return false;
  }
  const facts = [...new Set(ev.facts)];
  if (facts.length > 0) {
    const params: unknown[] = [facts];
    const found = await engine.query<{ id: number }>(
      // scope: upstream the fact ids the owner's own answer read, within the owner's current read set
      `SELECT f.id FROM entity_facts f WHERE f.id = ANY($1::bigint[]) AND f.forgotten_at IS NULL${scope("f.source_id", params)}
          ${access.remote ? `AND ${worldOrOwnSql("f")} AND ${ownerOnlyLineageSql("fact", "f.id")}` : ""}${andMemberLineage("fact", "f.id")}`,
      params,
    );
    if (found.rows.length !== facts.length) return false;
  }
  const events = [...new Set(ev.events)];
  if (events.length > 0) {
    const params: unknown[] = [events];
    const found = await engine.query<{ id: number }>(
      // scope: upstream the timeline ids the owner's own answer read, within the owner's current read set
      `SELECT e.id FROM timeline_events e WHERE e.id = ANY($1::bigint[])${scope("e.source_id", params)}
          ${access.remote ? `AND ${ownerOnlyLineageSql("timeline", "e.id")}` : ""}${andMemberLineage("timeline", "e.id")}`,
      params,
    );
    if (found.rows.length !== events.length) return false;
  }
  return true;
}

export const WITHHELD_ANSWER =
  "This answer is not shown any more: it used something that was forgotten or that you can no longer read.";

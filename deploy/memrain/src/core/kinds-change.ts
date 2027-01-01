/**
 * Adding, renaming and removing kinds of pages, and the folders nobody made a
 * kind of yet. The owner sees a plan first: what changes, how many pages move
 * and which. Applying takes that plan's hash and does all of it or nothing.
 *
 * Only plain notes in the kind's folders, or pages that carry one of its other
 * words, move: each is asked for apart, and only into a kind somebody added. No paid reader takes such a kind, so a
 * move never starts one, and the text of the page does not change, so nothing
 * is embedded again (page-retype.ts writes the type and nothing else).
 */
import { createHash } from "node:crypto";
import { eligiblePageSql } from "./bounded-read.ts";
import type { Engine } from "./engine/interface.ts";
import { andFolderPage } from "./folder-access.ts";
import { logIngest } from "./ingest-log.ts";
import { inferPageType, KIND_NATURES, KIND_WORDS_MAX, forgetKinds, kindsFrom, MAX_FOLDER_PARTS, pageKinds, readKinds, type KindNature, type Kinds, type PageKind } from "./kinds.ts";
import { slugifyTarget, validateSlug } from "./links.ts";
import { OperationError } from "./operation-error.ts";
import { isSynthesizedPageSlug } from "./page-index.ts";
import { applyRetype, FENCED_TYPES, RETYPE_MAX_PAGES } from "./page-retype.ts";
import { deadlockSafeTransaction } from "./retry.ts";

/** Words Memrain writes into pages.type itself, some of them read by a paid step: none is free for a kind. */
const OWN_WORDS = new Set(["conversation", "calendar-event", "atom", "synthesis", "work", "drift-report"]);
const OWN_WORD_RE = /^(?:connector|github)-/;
export const isOwnWord = (word: string): boolean => OWN_WORDS.has(word) || OWN_WORD_RE.test(word);
const OWN_FOLDERS = ["wiki/agents", "voicenotes"];
const KINDS_MAX = 200;
const CHANGES_MAX = 20;
const EXAMPLES = 5;
/** Pages in one folder before it is worth a kind. */
export const SUGGEST_MIN_PAGES = 5;
const SUGGEST_MAX = 10;

/** Company kinds the card offers with one press. None is on by itself. */
const READY: readonly Omit<PageKind, "aliases" | "built_in">[] = [
  { name: "customer", one: "Customer", many: "Customers", nature: "company", expert: true, folders: ["customers"] },
  { name: "supplier", one: "Supplier", many: "Suppliers", nature: "company", expert: true, folders: ["suppliers"] },
  { name: "competitor", one: "Competitor", many: "Competitors", nature: "company", expert: true, folders: ["competitors"] },
  { name: "contract", one: "Contract", many: "Contracts", nature: "page", expert: false, folders: ["contracts"] },
];

export interface KindChange {
  op: "add" | "change" | "remove";
  /** Left out with "add": made from `one`. */
  name?: string;
  one?: string;
  many?: string;
  nature?: KindNature;
  expert?: boolean;
  folders?: readonly string[];
  aliases?: readonly string[];
  /** Give the plain notes in its folders this kind. */
  move_pages?: boolean;
  /** Give the pages with one of its other words this kind, wherever they are. */
  move_words?: boolean;
}

/** Whose pages are counted and moved: the sources the person may change, read under their own folder rules. */
export interface KindActor { sources: readonly string[]; remote: boolean; who: string }

export interface KindPlan {
  changes: Array<{ op: KindChange["op"]; kind: PageKind; /** With "remove": pages that keep the word. */ pages_left?: number }>;
  moves: Array<{ name: string; from: "folders" | "words"; /** All of them; one go moves the first `now`. */ pages: number; now: number; examples: Array<{ slug: string; title: string | null }> }>;
  plan_hash: string;
}

const invalid = (message: string, suggestion?: string) => new OperationError("invalid_params", message, suggestion);
const text = (v: unknown, what: string): string => {
  const s = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (s === "" || s.length > 60) throw invalid(`${what} needs 1 to 60 characters.`);
  return s;
};
const words = (v: unknown, what: string): string[] => {
  if (!Array.isArray(v) || v.length > KIND_WORDS_MAX || v.some((x) => typeof x !== "string")) throw invalid(`${what} takes at most ${KIND_WORDS_MAX} entries.`);
  return [...new Set((v as string[]).map((x) => x.trim().toLowerCase()).filter(Boolean))];
};

function checkWord(word: string): void {
  if (!/^[a-z][a-z0-9_-]{0,63}$/.test(word)) {
    throw invalid(`"${word}" cannot be the short name of a kind.`, "Use Latin letters, digits and hyphens, starting with a letter, e.g. contract.");
  }
  if (FENCED_TYPES.includes(word)) throw invalid(`"${word}" keeps pages private and cannot be used for another kind.`);
  if (isOwnWord(word)) throw invalid(`"${word}" is used by Memrain itself. Choose another word.`);
}

const manyOf = (one: string): string => (/[^aeiou]y$/i.test(one) ? `${one.slice(0, -1)}ies` : /(?:s|x|ch|sh)$/i.test(one) ? `${one}es` : `${one}s`).slice(0, 60);

function folder(raw: string): string {
  const parts = raw.split("/");
  while (parts[0] === "") parts.shift();
  while (parts.at(-1) === "") parts.pop();
  const f = parts.join("/");
  try { validateSlug(f); } catch { throw invalid(`"${raw}" is not a folder name.`, "Write it as in page addresses, e.g. contracts or work/contracts."); }
  if (parts.length > MAX_FOLDER_PARTS) throw invalid(`"${f}" is too deep. A folder has at most ${MAX_FOLDER_PARTS} parts.`);
  if ([...FENCED_TYPES, "diaries", "journals"].includes(parts[0]!) || inferPageType(f) === "diary") throw invalid(`The pages in "${f}" are private. No kind can take that folder.`);
  if (isSynthesizedPageSlug(`${f}/x`) || OWN_FOLDERS.some((o) => f === o || f.startsWith(`${o}/`))) throw invalid(`Memrain keeps its own pages in "${f}". Choose another folder.`);
  return f;
}

/** The kind a change leaves behind, checked on its own; what it shares with others is checked over the whole list. */
function changed(kinds: Kinds, c: KindChange): PageKind {
  const name = (c.name ?? (c.op === "add" ? slugifyTarget(text(c.one, "The name")).replaceAll("/", "-") : "")).trim().toLowerCase();
  checkWord(name);
  const was = kinds.list.find((k) => k.name === name);
  if (c.op === "add") {
    if (kinds.byWord.has(name)) throw invalid(`There is already a kind called "${name}".`);
  } else if (!was) throw invalid(`There is no kind called "${name}".`);
  if (was?.built_in && (c.op === "remove" || c.nature !== undefined || c.expert !== undefined || c.folders !== undefined || c.aliases !== undefined || c.move_pages || c.move_words)) {
    throw invalid(`"${was.one}" comes with Memrain. Only what it is called can change.`);
  }
  if (c.op === "remove") return was!;
  if (c.nature !== undefined && !KIND_NATURES.includes(c.nature)) throw invalid(`nature takes ${KIND_NATURES.join(", ")}.`);
  const one = c.one === undefined && was ? was.one : text(c.one, "The name");
  const nature = c.nature ?? was?.nature ?? "page";
  const same = nature === was?.nature; // another nature brings its own answer to "who knows about this"
  const aliases = c.aliases === undefined ? was?.aliases ?? [] : words(c.aliases, "aliases").filter((a) => a !== name);
  if (!was?.built_in) aliases.forEach(checkWord);
  return {
    name, one, nature, aliases,
    many: c.many !== undefined ? text(c.many, "The name for several") : c.one === undefined && was ? was.many : manyOf(one),
    expert: c.expert ?? (same ? was!.expert : nature === "person" || nature === "company"),
    folders: c.folders === undefined ? was?.folders ?? [] : [...new Set(words(c.folders, "folders").map(folder))],
    built_in: was?.built_in ?? false,
  };
}

function noneShared(list: readonly PageKind[]): void {
  const word = new Map<string, PageKind>();
  const place = new Map<string, PageKind>();
  for (const k of list) {
    for (const w of [k.name, ...k.aliases]) {
      if (word.has(w)) throw invalid(`"${w}" already belongs to the kind "${word.get(w)!.one}".`);
      word.set(w, k);
    }
    for (const f of k.folders) {
      if (place.has(f)) throw invalid(`The folder "${f}" already belongs to the kind "${place.get(f)!.one}".`);
      place.set(f, k);
    }
  }
}

const like = (f: string) => `${f.replace(/([\\%_])/g, "\\$1")}/%`;
/** The pages the person may change, as `p`. */
const mine = (actor: KindActor, sources: number): string => `p.source_id = ANY($${sources}::text[]) AND ${eligiblePageSql("p", actor.remote)}
        AND lower(btrim(p.type)) <> ALL(ARRAY['diary', 'journal']) AND p.slug NOT LIKE 'life/diary/%'${andFolderPage("p.slug")}`;

interface Mover { slug: string; type: string; title: string | null; generation: string }
type Move = { name: string; from: "folders" | "words"; total: number; /** Those that move now. */ pages: Mover[]; examples: Mover[] };

/**
 * The pages each move takes: notes in the folders of a kind, a folder inside them that is another kind's left out, or pages
 * with one of its other words. All moves of a request share one {@link RETYPE_MAX_PAGES}, in their order.
 */
async function movers(engine: Engine, kinds: Kinds, asked: ReadonlyArray<Pick<Move, "name" | "from">>, actor: KindActor): Promise<Move[]> {
  if (asked.length === 0) return [];
  const which = asked.map(({ name, from }, n) => {
    const kind = kinds.byWord.get(name)!;
    const own = from === "folders" ? kind.folders : [];
    const inner = [...kinds.byFolder].filter(([f, k]) => k.name !== name && own.some((o) => f.startsWith(`${o}/`))).map(([f]) => like(f));
    return { n, folders: own.map(like), inner, words: from === "words" ? kind.aliases : [] };
  });
  const rows = (await engine.query<Mover & { n: number; total: number; now: boolean }>(
    // scope: upstream `mine` keeps to the sources and folders of the person who changes the kinds
    `SELECT * FROM (
       SELECT a.n, p.slug, p.type, p.title, p.generation::text AS generation, (count(*) OVER (PARTITION BY a.n))::int AS total,
              row_number() OVER (ORDER BY a.n, p.slug COLLATE "C") <= ${RETYPE_MAX_PAGES} AS now,
              row_number() OVER (PARTITION BY a.n ORDER BY p.slug COLLATE "C") AS nth
         FROM jsonb_to_recordset($1::text::jsonb) AS a(n int, folders text[], inner_folders text[], words text[])
         JOIN pages p ON (p.type = 'note' AND lower(p.slug) LIKE ANY(a.folders) AND NOT lower(p.slug) LIKE ANY(a.inner_folders)) OR p.type = ANY(a.words)
        WHERE ${mine(actor, 2)}) m
      WHERE now OR nth <= ${EXAMPLES} ORDER BY n, nth`,
    [JSON.stringify(which.map(({ inner, ...w }) => ({ ...w, inner_folders: inner }))), actor.sources],
  )).rows;
  return asked.map(({ name, from }, n) => {
    const mineOf = rows.filter((r) => r.n === n);
    return { name, from, total: mineOf[0]?.total ?? 0, pages: mineOf.filter((r) => r.now), examples: mineOf.slice(0, EXAMPLES) };
  });
}

async function plan(engine: Engine, changes: readonly KindChange[], actor: KindActor): Promise<KindPlan & { moved: Move[] }> {
  if (!Array.isArray(changes) || changes.length === 0 || changes.length > CHANGES_MAX) throw invalid(`Send 1 to ${CHANGES_MAX} changes at once.`);
  let kinds = await readKinds(engine);
  const before = kinds.list;
  const out: KindPlan["changes"] = [];
  const moving = new Map<string, Pick<Move, "name" | "from">>();
  for (const c of changes) {
    if (c === null || typeof c !== "object" || !["add", "change", "remove"].includes(c.op)) throw invalid("Each change has an op: add, change or remove.");
    const kind = changed(kinds, c);
    const rest = kinds.list.filter((k) => k.name !== kind.name);
    if (c.op === "remove") kinds = kindsFrom(rest);
    else {
      kinds = kindsFrom(kinds.list.some((k) => k.name === kind.name) ? kinds.list.map((k) => (k.name === kind.name ? kind : k)) : [...kinds.list, kind]);
      for (const from of [...(c.move_pages ? ["folders" as const] : []), ...(c.move_words ? ["words" as const] : [])]) moving.set(`${kind.name} ${from}`, { name: kind.name, from });
    }
    out.push({ op: c.op, kind });
  }
  noneShared(kinds.list);
  if (kinds.list.length > KINDS_MAX) throw invalid(`A brain has at most ${KINDS_MAX} kinds of pages.`);
  const gone = out.filter((c) => c.op === "remove");
  if (gone.length > 0) {
    const left = (await engine.query<{ type: string; n: number }>(
      // scope: upstream `mine` keeps to the sources and folders of the person who changes the kinds
      `SELECT p.type, count(*)::int AS n FROM pages p WHERE p.type = ANY($1::text[]) AND ${mine(actor, 2)} GROUP BY 1`,
      [gone.flatMap((c) => [c.kind.name, ...c.kind.aliases]), actor.sources])).rows;
    for (const c of gone) c.pages_left = left.filter((r) => r.type === c.kind.name || c.kind.aliases.includes(r.type)).reduce((n, r) => n + r.n, 0);
  }
  const moved = await movers(engine, kinds, [...moving.values()].filter((m) => kinds.list.some((k) => k.name === m.name)), actor);
  const moves = moved.map(({ name, from, total, pages, examples }) => ({
    name, from, pages: total, now: pages.length, examples: examples.map(({ slug, title }) => ({ slug, title })),
  }));
  const plan_hash = createHash("sha256").update(JSON.stringify([before, out,
    moved.map((m) => [m.name, m.from, m.total, [...m.pages, ...m.examples].map((p) => [p.slug, p.type, p.title, p.generation])])])).digest("hex").slice(0, 32);
  return { changes: out, moves, plan_hash, moved };
}

/** What the changes would do. Writes nothing. */
export async function planKindChanges(engine: Engine, changes: readonly KindChange[], actor: KindActor): Promise<KindPlan> {
  const { moved: _, ...shown } = await plan(engine, changes, actor);
  return shown;
}

/** Do exactly what the plan with this hash showed, all of it or nothing. */
export async function applyKindChanges(engine: Engine, changes: readonly KindChange[], actor: KindActor, planHash: string): Promise<KindPlan> {
  const done = await deadlockSafeTransaction(engine, async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext('memrain:page-kinds'))`);
    const { moved, ...now } = await plan(tx, changes, actor);
    if (now.plan_hash !== planHash) {
      throw new OperationError("version_conflict", "The pages or kinds changed since the preview.", "Look at the preview again, then apply it.");
    }
    for (const { op, kind: k } of now.changes) {
      if (op === "remove") await tx.query(`DELETE FROM page_kinds WHERE name = $1`, [k.name]);
      else {
        await tx.query(
          `INSERT INTO page_kinds (name, label_one, label_many, nature, expert, folders, aliases, updated_by) VALUES ($1, $2, $3, $4, $5, $6::text[], $7::text[], $8)
           ON CONFLICT (name) DO UPDATE SET label_one = EXCLUDED.label_one, label_many = EXCLUDED.label_many, nature = EXCLUDED.nature, expert = EXCLUDED.expert,
             folders = EXCLUDED.folders, aliases = EXCLUDED.aliases, updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [k.name, k.one, k.many, k.nature, k.expert, k.built_in ? [] : k.folders, k.aliases, actor.who]);
      }
    }
    for (const { name, pages } of moved) await applyRetype(tx, { to: name, matches: pages, byType: [], refusal: null }, actor.who);
    await logIngest(tx, { source_type: "page-kinds", summary: `${now.changes.map((c) => `${c.op} ${c.kind.name}`).join(", ")} by ${actor.who}` });
    return now;
  });
  forgetKinds(engine);
  return done;
}

export interface KindSuggestion { /** Why it is offered: a folder full of notes, or a kind companies often have. */ from: "folder" | "ready"; kind: Omit<PageKind, "aliases" | "built_in">; pages: number }

const label = (part: string): string => { const s = part.replace(/[-_]+/g, " ").trim(); return s.charAt(0).toUpperCase() + s.slice(1); };
const oneOf = (many: string): string => (/ies$/i.test(many) ? `${many.slice(0, -3)}y` : /(?:ss|us|is)$/i.test(many) ? many : many.replace(/s$/i, ""));

/**
 * Folders with {@link SUGGEST_MIN_PAGES} or more plain notes that no kind
 * covers, the fullest first, then the ready company kinds not taken yet. For
 * the owner only, over the pages they may change: no member's own source and no
 * folder closed to them is looked at.
 * shortcut: only the first folder of an address is offered (of a synced folder, the first inside it: folders/<source>/contracts); a deeper one is typed in by hand.
 */
export async function suggestKinds(engine: Engine, actor: KindActor): Promise<KindSuggestion[]> {
  const kinds = await pageKinds(engine);
  const rows = (await engine.query<{ folder: string; n: number }>(
    // scope: upstream `mine` keeps to the sources and folders of the person who changes the kinds
    `SELECT array_to_string((string_to_array(lower(p.slug), '/'))[1:CASE WHEN p.slug LIKE 'folders/%' THEN 3 ELSE 1 END], '/') AS folder, count(*)::int AS n
       FROM pages p
      WHERE p.type = 'note' AND p.slug LIKE CASE WHEN p.slug LIKE 'folders/%' THEN '%/%/%/%' ELSE '%/%' END AND ${mine(actor, 1)}
      GROUP BY 1 HAVING count(*) >= ${SUGGEST_MIN_PAGES} ORDER BY 2 DESC, 1`,
    [actor.sources])).rows;
  const found: KindSuggestion[] = [];
  const taken = new Set<string>();
  for (const r of rows) {
    if (found.length >= SUGGEST_MAX) break;
    const many = label(r.folder.split("/").at(-1)!);
    const ready = READY.find((k) => k.folders[0] === r.folder.split("/").at(-1));
    const one = ready?.one ?? oneOf(many);
    const name = ready?.name ?? slugifyTarget(one);
    if (inferPageType(`${r.folder}/x`, kinds) !== null || kinds.byWord.has(name) || taken.has(name)) continue;
    try { folder(r.folder); checkWord(name); } catch { continue; }
    taken.add(name);
    found.push({ from: "folder", kind: { ...(ready ?? { nature: "page", expert: false }), name, one, many: ready?.many ?? many, folders: [r.folder] }, pages: r.n });
  }
  return [...found, ...READY.filter((k) => !kinds.byWord.has(k.name) && !taken.has(k.name) && k.folders.every((f) => inferPageType(`${f}/x`, kinds) === null))
    .map((kind) => ({ from: "ready" as const, kind, pages: 0 }))];
}

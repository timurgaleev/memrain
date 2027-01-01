/**
 * The kinds of pages: what `pages.type` may hold, which folder gives a new page
 * its kind, and which kinds are people, companies or things with a name.
 *
 * The built-in kinds live here; table page_kinds (migration 288) holds the ones
 * the owner added and their own names for built-in ones. A built-in kind takes
 * nothing but names: its folders and its part in paid reading stay as shipped,
 * so no row can start a model call (the paid readers keep their own fixed lists).
 *
 * diary and journal decide who may read a page. They are locked: no kind takes
 * their names, words or folders.
 */
import type { Engine } from "./engine/interface.ts";
import { FENCED_TYPES } from "./page-retype.ts";

export type KindNature = "person" | "company" | "thing" | "page";
export const KIND_NATURES: readonly KindNature[] = ["person", "company", "thing", "page"];

export interface PageKind {
  name: string;
  one: string;
  many: string;
  nature: KindNature;
  /** Its pages answer "who knows about X". */
  expert: boolean;
  folders: readonly string[];
  aliases: readonly string[];
  built_in: boolean;
}

const page = (name: string, one: string, many: string, folders: string[], nature: KindNature = "page"): PageKind =>
  ({ name, one, many, nature, expert: nature !== "page", folders, aliases: [], built_in: true });

export const BUILT_IN_KINDS = [
  page("concept", "Topic", "Topics", ["concepts", "concept"]),
  page("person", "Person", "People", ["people", "person", "persons"], "person"),
  page("company", "Company", "Companies", ["companies", "company", "orgs", "org"], "company"),
  page("meeting", "Meeting", "Meetings", ["meetings", "meeting"]),
  page("idea", "Idea", "Ideas", ["ideas", "idea"]),
  page("journal", "Journal page", "Journal pages", ["journal", "journals"]),
  page("note", "Note", "Notes", ["notes", "note"]),
  page("email", "Saved email", "Saved emails", ["emails", "email"]),
  page("event", "Event", "Events", ["events", "event", "life/events"]),
  page("diary", "Diary page", "Diary pages", ["life/diary"]),
  page("decision", "Decision", "Decisions", ["decisions", "decision"]),
  page("task", "Task", "Tasks", ["tasks", "task"]),
  page("source", "Source", "Sources", ["sources", "source"]),
] as const satisfies readonly PageKind[];

/** The built-in kinds by name: the types a page may have on a brain that added none. */
export const KNOWN_PAGE_TYPES: readonly string[] = BUILT_IN_KINDS.map((k) => k.name);

export interface Kinds {
  list: readonly PageKind[];
  /** A kind by its name or one of its other words. */
  byWord: ReadonlyMap<string, PageKind>;
  byFolder: ReadonlyMap<string, PageKind>;
}

/** How many other words, and how many folders, one kind can have. */
export const KIND_WORDS_MAX = 20;
/** The longest folder a kind can have, in parts. */
export const MAX_FOLDER_PARTS = 4;

export function kindsFrom(list: readonly PageKind[]): Kinds {
  return {
    list,
    byWord: new Map(list.flatMap((k) => [k.name, ...k.aliases].map((w) => [w, k] as const))),
    byFolder: new Map(list.flatMap((k) => k.folders.map((f) => [f, k] as const))),
  };
}

export const DEFAULT_KINDS: Kinds = kindsFrom(BUILT_IN_KINDS);

/** The kind a page at `slug` has by its folder, the deepest one that names a kind; null when none does. */
export function inferPageType(slug: string, kinds: Kinds = DEFAULT_KINDS): string | null {
  if (typeof slug !== "string") return null;
  const parts = slug.toLowerCase().split("/", MAX_FOLDER_PARTS);
  for (let n = parts.length; n > 0; n--) {
    const kind = kinds.byFolder.get(parts.slice(0, n).join("/"));
    if (kind) return kind.name;
  }
  return null;
}

/** The same, when the kind is one somebody added; null for a built-in one. */
export function addedKindOf(slug: string, kinds: Kinds): string | null {
  const name = inferPageType(slug, kinds);
  return name === null || KNOWN_PAGE_TYPES.includes(name) ? null : name;
}

const wordsOf = (kinds: Kinds, want: (k: PageKind) => boolean): string[] =>
  kinds.list.filter(want).flatMap((k) => [k.name, ...k.aliases]);

/** The types whose pages are named in text: people, companies and things with a name. */
export const namedTypes = (kinds: Kinds): string[] => wordsOf(kinds, (k) => k.nature !== "page");
/** The types that answer "who knows about X". */
export const expertTypes = (kinds: Kinds): string[] => wordsOf(kinds, (k) => k.expert);
export const typesOfNature = (kinds: Kinds, nature: KindNature): string[] => wordsOf(kinds, (k) => k.nature === nature);

/** `types` with every word of the kinds they name, so a filter for a kind finds all its pages. */
export function withAllWords(kinds: Kinds, types: readonly string[]): string[] {
  return [...new Set(types.flatMap((t) => {
    const kind = kinds.byWord.get(t);
    return kind ? [t, kind.name, ...kind.aliases] : [t];
  }))];
}

interface KindRow { name: string; label_one: string; label_many: string; nature: KindNature; expert: boolean; folders: string[]; aliases: string[] }

/** The list as the database has it now, for a change; every other reader takes {@link pageKinds}. */
export async function readKinds(engine: Pick<Engine, "query">): Promise<Kinds> {
  const rows = (await engine.query<KindRow>(
    `SELECT name, label_one, label_many, nature, expert, folders, aliases FROM page_kinds ORDER BY name COLLATE "C"`)).rows;
  if (rows.length === 0) return DEFAULT_KINDS;
  const named = new Map(rows.map((r) => [r.name, r]));
  return kindsFrom([
    ...BUILT_IN_KINDS.map((k): PageKind => {
      const own = FENCED_TYPES.includes(k.name) ? undefined : named.get(k.name);
      return own ? { ...k, one: own.label_one, many: own.label_many } : k;
    }),
    ...rows.filter((r) => !KNOWN_PAGE_TYPES.includes(r.name)).map((r): PageKind => ({
      name: r.name, one: r.label_one, many: r.label_many, nature: r.nature, expert: r.expert, folders: r.folders, aliases: r.aliases, built_in: false,
    })),
  ]);
}

/** Another process (a job, the command line) sees a change after this long; the one that made it, at once. */
const CACHE_MS = 30_000;
const cache = new WeakMap<object, { at: number; kinds: Kinds }>();
const key = (engine: Engine): object => engine.root ?? engine;

export async function pageKinds(engine: Engine): Promise<Kinds> {
  const held = cache.get(key(engine));
  if (held && Date.now() - held.at < CACHE_MS) return held.kinds;
  const kinds = await readKinds(engine);
  cache.set(key(engine), { at: Date.now(), kinds });
  return kinds;
}

export function forgetKinds(engine: Engine): void {
  cache.delete(key(engine));
}

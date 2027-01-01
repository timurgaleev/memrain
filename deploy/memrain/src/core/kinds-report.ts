/**
 * What the kinds of pages hold, for one reader: how many pages each has, which
 * words on pages are no kind, and one kind with its newest pages. Every count
 * and title is the reader's own page list (pages.ts), so a source, folder or
 * diary closed to them shows in none of it. The folders of a kind may be closed
 * to a reader too, so only the owner is given their names.
 */
import { BUILT_IN_KINDS, KNOWN_PAGE_TYPES, pageKinds, type PageKind } from "./kinds.ts";
import { isOwnWord } from "./kinds-change.ts";
import { OperationError } from "./operation-error.ts";
import { countPagesByType, listPages } from "./pages.ts";
import type { Storage } from "./storage.ts";

export interface KindReader { sourceIds: readonly string[] | undefined; remote: boolean; owner: boolean }

export type KindShown = Omit<PageKind, "folders"> & { pages: number; folders?: readonly string[] };
export interface KindsReport {
  kinds: KindShown[];
  /** Words on pages that are no kind, e.g. a misspelled one; null is a page with none. */
  not_a_kind: Array<{ type: string | null; pages: number }>;
}

const listed = (r: KindReader) => ({ excludeDiary: r.remote, ...(r.sourceIds === undefined ? {} : { sourceIds: r.sourceIds }) });

export async function kindsReport(storage: Storage, reader: KindReader): Promise<KindsReport> {
  const kinds = await pageKinds(storage.engine());
  const counts = await countPagesByType(storage, listed(reader));
  const pages = (k: PageKind) => counts.reduce((n, c) => (c.type !== null && kinds.byWord.get(c.type) === k ? n + c.pages : n), 0);
  return {
    kinds: kinds.list.map(({ folders, ...k }) => ({ ...k, pages: pages(kinds.byWord.get(k.name)!), ...(reader.owner ? { folders } : {}) })),
    not_a_kind: counts.filter((c) => c.type === null || (!kinds.byWord.has(c.type) && !isOwnWord(c.type))),
  };
}

/** One kind, by its name or another of its words, with what follows from it and its newest pages. */
export async function explainKind(storage: Storage, word: string, reader: KindReader): Promise<KindShown & { means: string[]; newest: Array<{ slug: string; title: string | null }> }> {
  const kinds = await pageKinds(storage.engine());
  const kind = kinds.byWord.get(word.trim().toLowerCase());
  if (!kind) throw new OperationError("not_found", `no kind of page is called "${word.slice(0, 64)}"`, `The kinds are: ${kinds.list.map((k) => k.name).join(", ")}.`);
  const shown = (await kindsReport(storage, reader)).kinds.find((k) => k.name === kind.name)!;
  const newest = await listPages(storage, { ...listed(reader), type: kind.name, limit: 5, includeBody: false });
  return {
    ...shown,
    means: [
      ...(kind.folders.length > 0 ? ["A new page saved in one of its folders without a type gets this kind."] : []),
      ...(kind.nature !== "page" ? ["Its pages are found when a text or a question names them."] : []),
      ...(kind.expert ? ["Its pages can answer who knows about a topic."] : []),
      ...(KNOWN_PAGE_TYPES.includes(kind.name) ? [] : ["No paid reading takes it: facts and events are not read from its pages."]),
    ],
    newest: newest.map(({ slug, title }) => ({ slug, title })),
  };
}

/** What the owner calls these types, where it is not the usual name: a panel that lists them shows it. */
export async function ownNames(storage: Storage, types: ReadonlyArray<{ type: string | null }>): Promise<Record<string, [one: string, many: string]>> {
  const kinds = await pageKinds(storage.engine());
  return Object.fromEntries(types.flatMap(({ type }) => {
    const kind = type === null ? undefined : kinds.byWord.get(type);
    const shipped = BUILT_IN_KINDS.find((k) => k.name === kind?.name);
    return !kind || (kind.one === shipped?.one && kind.many === shipped.many) ? [] : [[type, [kind.one, kind.many]] as const];
  }));
}

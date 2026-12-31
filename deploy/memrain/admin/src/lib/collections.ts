// Who can read what, in words: the one sentence for a source, and the names
// every place shows instead of ids. No DOM, so the root test runner can load it.
import type { AccessDiff, CollectionsOverview, CollectionView, CredentialReadsView, FreeReader, ReaderChangeRef } from "../api-collections.ts";
import { asRead, tellApart } from "./labels.ts";

/** `member:id`, `source:id` and `token|client|enrollment:id`, each with the name shown for it; the panel's own user is "You". */
export type Names = ReadonlyMap<string, string>;

const YOU = "You";

const asWords = (id: string) => {
  const words = id.replace(/[-_]+/g, " ").trim();
  return words === "" ? id : words[0]!.toUpperCase() + words.slice(1);
};

/** Somebody's own source: the space itself (`person-<id>`), or one a connect of theirs fills (`m-<id>-<kind>`). */
function personalSourceName(id: string, holder: string, whose: string): string {
  if (id.startsWith(`m-${holder}-`)) return `${whose} ${asWords(id.slice(holder.length + 3)).toLowerCase()}`;
  return id === `person-${holder}` ? `${whose} private space` : `${whose} ${asWords(id)}`;
}

/** A source nobody named yet reads as words made from its id. */
export const sourceName = (id: string) => id === "default" ? "Main notes" : asWords(id);

export function accessNames(view: CollectionsOverview | null): Names {
  const names = new Map<string, string>();
  if (view === null || !view.known) return names;
  for (const m of view.members) names.set(`member:${m.id}`, m.display_name || m.id);
  if (view.owner !== null) names.set(`member:${view.owner}`, YOU);
  // A key of two people is listed once for each, and each can carry a name of its own.
  for (const c of view.credentials) names.set(`${c.kind}:${c.id}`, c.name).set(appKey(c), c.name);
  for (const s of view.sources) names.set(`source:${s.id}`, sourceName(s.id));
  for (const c of view.collections) {
    if (c.personal_member_id === null) continue;
    for (const s of c.sources) names.set(`source:${s.id}`, personalSourceName(s.id, c.personal_member_id, whoseOf(names, c.personal_member_id)));
  }
  return names;
}

export const nameOf = (names: Names, kind: "member" | "source", id: string): string => names.get(`${kind}:${id}`) ?? (kind === "source" ? sourceName(id) : id);

/** "Your", or "Anna's" on a server that still holds somebody else's sources or keys. */
const whoseOf = (names: Names, member: string) => { const n = nameOf(names, "member", member); return n === YOU ? "Your" : `${n}'s`; };
/** Whether a key is the panel user's own; one bound to nobody reads as them. */
const isYours = (names: Names, member: string | null) => member === null || nameOf(names, "member", member) === YOU;

/** What a collection is called on screen: a private one by whose it is, whatever its stored name. */
export function collectionName(c: Pick<CollectionView, "display_name" | "personal_member_id">, names: Names): string {
  return c.personal_member_id === null ? c.display_name : `${whoseOf(names, c.personal_member_id)} private space`;
}

/** Who a change is about: an app, or the Ask page reading as somebody. */
export function readerName(r: ReaderChangeRef, names: Names): string {
  if (r.kind === "member") return isYours(names, r.id) ? "Ask" : `${nameOf(names, "member", r.id)}, in Memrain itself,`;
  const app = names.get(appKey(r)) ?? names.get(`${r.kind}:${r.id}`) ?? r.id;
  return isYours(names, r.member) ? app : `${app} (${whoseOf(names, r.member!)} app)`;
}

type AppRef = Pick<FreeReader, "kind" | "id" | "name" | "member">;
/** Two keys can share a name: the holder is part of which one it is. */
const appKey = (a: Omit<AppRef, "name" | "kind"> & { kind: string }) => `${a.kind}:${a.id}:${a.member ?? ""}`;

const SHARED_KEY = "the shared access key";

/** Each app once, with whose it is where the name alone would not tell it from another of `among`. */
export function appNames(apps: readonly AppRef[], names: Names, among: readonly AppRef[] = apps): string[] {
  const once = [...new Map(apps.map((a) => [appKey(a), a])).values()];
  return once.map((a) => a.kind === "bearer" ? SHARED_KEY
    : !isYours(names, a.member) && among.some((b) => asRead(b.name) === asRead(a.name) && appKey(b) !== appKey(a)) ? `${a.name} (${whoseOf(names, a.member!)} app)` : a.name);
}

/** One app by name, with whose it is where another person's app has the same name. */
export const appName = (app: AppRef, view: CollectionsOverview, names: Names): string => appNames([app], names, view.credentials)[0]!;

/**
 * Two apps of one person can share a name, and then every list, question and answer would name either of them: each
 * such app also carries the end of its id (labels.ts tellApart), the same part the Apps page shows.
 */
export function tellAppsApart(view: CollectionsOverview): CollectionsOverview {
  if (!view.known) return view;
  const names = accessNames(view);
  const row = (app: AppRef) => ({ id: appKey(app), app });
  const apps = [...view.credentials, ...view.collections.flatMap((c) => c.readers), ...view.sources.flatMap((s) => s.also)].map(row);
  // A key is known by its whole name in the log; where two people's keys share that too, only the holder's own id is left to tell.
  const part = ({ app }: { app: AppRef }, length: number) => (app.kind !== "token" ? app.id.slice(-length) : length > 6 && app.member !== null ? `${app.id}, ${app.member}` : app.id);
  // As readerName writes it: whose app it is is part of what a person reads, and two people can have one name.
  const inFull = (r: { app: AppRef }, label: string) => (r.app.kind === "bearer" || isYours(names, r.app.member) ? label : `${label} (${whoseOf(names, r.app.member!)} app)`);
  const label = tellApart(apps, (r) => (r.app.kind === "bearer" ? SHARED_KEY : r.app.name), part, inFull);
  // The shared key is told apart by its name in the log, which is its id here.
  const named = <T extends AppRef>(a: T): T => (a.kind === "bearer" ? a : { ...a, name: label(row(a)) });
  return {
    ...view,
    credentials: view.credentials.map(named),
    collections: view.collections.map((c) => ({ ...c, readers: c.readers.map(named) })),
    sources: view.sources.map((s) => ({ ...s, also: s.also.map(named) })),
  };
}

/** What a saved change did, and where the missing part is done when it opened nothing. */
export interface Said { text: string; link?: { href: string; label: string } }

const NAMED = 3;
/** "A, B and C"; a long list names three and counts the rest. */
export function listed(items: readonly string[], more = "more"): string {
  const shown = items.length > NAMED + 1 ? [...items.slice(0, NAMED), `${items.length - NAMED} ${more}`] : [...items];
  return shown.length < 2 ? shown.join("") : `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}`;
}

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/**
 * What ticking an app did, by the server's own answer: a saved tick opens nothing for an app that is not set up, or
 * for a collection with nothing in it.
 */
export function grantSaid(c: CollectionView, app: CredentialReadsView, name: string, diff: AccessDiff): Said {
  if (diff.gain.some((r) => r.kind === app.kind && r.id === app.id && r.sources.length > 0)) return { text: `${name} can read ${c.display_name} now.` };
  if (app.mode === null) {
    return { text: `Saved. ${name} still reads nothing: it is not set up yet. Choose what it can see under Permissions.`, link: { href: "#agents", label: "Open Apps" } };
  }
  if (c.sources.length === 0) {
    return { text: `Saved. ${c.display_name} is empty, so ${name} has nothing to read there yet. Put a source in it.`, link: { href: "#collections", label: "Choose a source" } };
  }
  return { text: `Saved. ${name} did not start reading anything new. See what it can see under Permissions.`, link: { href: "#agents", label: "Open Apps" } };
}

export interface SourceReaders {
  /** `none`: in no collection. `private`: somebody's own space. `owner`: marked “Only you”. */
  state: "none" | "private" | "owner" | "shared";
  /** Whose private space it is; null when it is yours, or none. */
  holder: string | null;
  apps: string[];
  /** In a private space: apps with limits that are not its holder's, such as the owner's. */
  guests: string[];
  /** Apps without limits that may read it as well, as the server counted them; in a private space, somebody else's. */
  unlimited: string[];
  /** You read somebody else's private space too. */
  ownerToo: boolean;
}

/** `ownerOnly`: the sources marked “Only you”, which wins over every collection. */
export function sourceReaders(view: CollectionsOverview, sourceId: string, ownerOnly: ReadonlySet<string>, names: Names): SourceReaders {
  const source = view.sources.find((s) => s.id === sourceId);
  const at = source?.collection_id ?? null;
  const c = at === null ? undefined : view.collections.find((x) => x.id === at);
  const held = c?.personal_member_id ?? null;
  const also = source?.also ?? [];
  const free = new Set(also.map(appKey));
  const own = also.filter((x) => held !== null && x.member === held);
  const all = [...(c?.readers ?? []), ...also];
  const unlimited = appNames(also.filter((x) => !own.includes(x)), names, all);
  const base = {
    holder: isYours(names, held) ? null : nameOf(names, "member", held!), apps: [] as string[], guests: [] as string[], unlimited,
    ownerToo: !isYours(names, held) && view.owner_reads_members,
  };
  const listedApps = (c?.readers ?? []).filter((r) => !free.has(appKey(r)));
  if (ownerOnly.has(sourceId)) {
    // The owner's own apps keep what they were given; everybody else's lose it.
    const owners = (x: AppRef) => view.owner !== null && x.member === view.owner;
    return { ...base, apps: appNames([...listedApps.filter(owners), ...also.filter(owners)], names, all), unlimited: appNames(also.filter((x) => !owners(x)), names, all), state: "owner" };
  }
  if (c === undefined) return { ...base, state: "none" };
  if (held !== null) {
    const theirs = (r: AppRef) => r.member === held || (isYours(names, held) && isYours(names, r.member));
    return { ...base, state: "private", apps: appNames([...listedApps.filter(theirs), ...own], names, all), guests: appNames(listedApps.filter((r) => !theirs(r)), names, all) };
  }
  return { ...base, state: "shared", apps: appNames(listedApps, names, all) };
}

const ofTheirOwn = (apps: readonly string[], whose: string) => apps.length === 0 ? "" : `, with ${count(apps.length, "app")} of ${whose} own (${listed(apps)})`;

/** Who reads one source, in one sentence, with a second one for what a list of readers cannot show. */
export function sourceSentence(name: string, r: SourceReaders): string {
  const may = r.unlimited.length === 0 ? "" : ` ${r.unlimited.length === 1 ? "An app without limits" : "Apps without limits"} may read it too: ${listed(r.unlimited)}.`;
  const guests = r.guests.length === 0 ? "" : r.ownerToo ? ` So can ${listed(r.guests)}.` : ` ${listed(r.guests)} can read it too.`;
  switch (r.state) {
    case "owner": return `${may === "" ? "Only you" : YOU} can read ${name}${ofTheirOwn(r.apps, "your")}.${may}`;
    case "private": {
      const who = r.holder ?? "you";
      const reader = r.ownerToo || r.guests.length > 0 || may !== "" ? (r.holder ?? YOU) : `Only ${who}`;
      return `${reader} can read ${name}${ofTheirOwn(r.apps, r.holder === null ? "your" : "their")}.${r.ownerToo ? " You can read it too." : ""}${guests}${may}`;
    }
    case "none": return r.unlimited.length === 0 ? `${name} is not shared with any app.` : `Only apps without limits can read ${name}: ${listed(r.unlimited)}.`;
    case "shared": return r.apps.length === 0 ? `${may === "" ? "Only you" : YOU} can read ${name}.${may}` : `${name} can be read by ${count(r.apps.length, "app")}.${may}`;
  }
}

/** The same readers as a short line of a list. */
export function readersLine(r: SourceReaders): string {
  switch (r.state) {
    case "owner": return r.unlimited.length === 0 ? "Only you" : `${YOU} and apps without limits`;
    case "private": {
      const more = [...(r.ownerToo ? ["you"] : []), ...(r.guests.length > 0 ? [count(r.guests.length, "app")] : []), ...(r.unlimited.length > 0 ? ["apps without limits"] : [])];
      return more.length === 0 ? `Only ${r.holder ?? "you"}` : listed([r.holder ?? YOU, ...more]);
    }
    case "none": return r.unlimited.length === 0 ? "Not shared with any app" : "Only apps without limits can read it";
    case "shared": {
      const apps = r.apps.length > 0 ? count(r.apps.length, "app") : null;
      if (r.unlimited.length > 0) return `${apps ?? YOU} and apps without limits`;
      return apps ?? "Only you";
    }
  }
}

/** One app's row in the list of readers. `locked`: this list cannot change it, and `note` says why. */
export function appRow(c: CollectionView, app: CredentialReadsView, names: Names): { on: boolean; note: string; locked: boolean } {
  const whose = isYours(names, app.member) ? "" : `${whoseOf(names, app.member!)} app`;
  const note = (text: string) => [whose, text].filter((x) => x !== "").join(", ");
  if (!app.ceiling.includes(c.id)) return { on: false, locked: true, note: note("cannot read it") };
  // Reading it automatically comes first: taking such an app's tick away would not stop it.
  if (app.mode === "all_open" && c.visibility === "open") return { on: true, locked: true, note: note("reads it automatically") };
  if (app.grants.includes(c.id)) return { on: true, locked: false, note: note(app.mode === null ? "reads nothing until it is set up" : "") };
  return { on: false, locked: false, note: whose };
}

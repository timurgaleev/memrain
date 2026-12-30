// Plain names for the types a page can have, and the few groups Home counts them in. No DOM.

/** [one, many] */
const NAMES: Readonly<Record<string, readonly [string, string]>> = {
  "connector-file": ["File", "Files"],
  "connector-mail": ["Email", "Emails"],
  "connector-calendar": ["Calendar entry", "Calendar entries"],
  "connector-meeting": ["Part of a long meeting", "Parts of long meetings"],
  "connector-chat": ["Chat", "Chats"],
  "connector-github": ["GitHub item", "GitHub items"],
  atom: ["Idea from a note", "Ideas from notes"],
  concept: ["Topic", "Topics"],
  synthesis: ["Summary", "Summaries"],
  person: ["Person", "People"],
  company: ["Company", "Companies"],
  journal: ["Journal page", "Journal pages"],
  diary: ["Diary page", "Diary pages"],
  email: ["Saved email", "Saved emails"],
};

const words = (type: string): string => {
  const s = type.replace(/^connector-/, "").replace(/[-_]+/g, " ").trim();
  return s === "" ? type : s[0]!.toUpperCase() + s.slice(1);
};

export const typeName = (type: string | null): string => (type === null ? "Page" : NAMES[type]?.[0] ?? words(type));
export const typeNames = (type: string | null): string => {
  if (type === null) return "Without a type";
  const w = NAMES[type]?.[1] ?? words(type);
  return NAMES[type] || w.endsWith("s") ? w : `${w}s`;
};

/** The same rule as the server's (core/meetings.ts): a page is a meeting whatever recorded it. A long transcript's further parts are not meetings of their own. */
export const isMeeting = (type: string | null, slug: string): boolean =>
  type === "meeting" || slug.startsWith("voicenotes/") || (type === "connector-meeting" && !/\/part-\d{3,}$/.test(slug));
/** What a page is called, by its type and where it came from. */
export const pageName = (p: { type: string | null; slug: string }): string => (isMeeting(p.type, p.slug) ? "Meeting" : typeName(p.type));

/** The service that recorded a meeting, by its own name. */
export function recorderName(service: string | null): string {
  if (service === null) return "Written by hand";
  return service === "voicenotes" ? "VoiceNotes" : service.startsWith("teams") ? "Teams" : words(service);
}
/** Where meetings come from, and what asks the page list for one of them. */
export const MEETING_SOURCES: ReadonlyArray<{ name: string; args: Record<string, string> }> = [
  { name: "VoiceNotes", args: { slug_prefix: "voicenotes/" } },
  { name: "Teams or Fireflies", args: { type: "connector-meeting" } },
  { name: "Written by hand", args: { type: "meeting" } },
];
/** The page list's filter for a type in the menu: "meeting" is every meeting, and no other type lists one. */
export const typeFilter = (type: string): Record<string, string> =>
  type === "" ? {} : type === "meeting" ? { kind: "meeting" } : { type, kind: "other" };

export interface Numbers { types: Array<{ type: string | null; pages: number }>; total: number; facts: number }
export interface NumberGroup { title: string; pages: number; /** The one type the group holds, to open its list. */ only: string | null }

const GROUPS: ReadonlyArray<readonly [title: string, types: readonly string[]]> = [
  ["Files", ["connector-file"]],
  ["Emails", ["connector-mail", "email"]],
  ["Meetings", ["meeting"]],
  ["Calendar", ["connector-calendar", "event"]],
  ["Chats", ["connector-chat", "conversation"]],
];

/** The pages in the groups people know, and "Notes and the rest" for what is in none; the groups add up to the total. */
export function groupNumbers(n: Pick<Numbers, "types">): NumberGroup[] {
  const known = new Set(GROUPS.flatMap(([, types]) => types));
  const groups = [...GROUPS.map(([title, types]) => ({ title, of: n.types.filter((t) => t.type !== null && types.includes(t.type)) })),
    { title: "Notes and the rest", of: n.types.filter((t) => t.type === null || !known.has(t.type)) }];
  return groups.map(({ title, of }) => ({ title, pages: of.reduce((sum, t) => sum + t.pages, 0), only: of.length === 1 ? of[0]!.type : null }));
}

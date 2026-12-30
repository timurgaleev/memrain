// Plain names for the types a page can have, and the few groups Home counts them in. No DOM.

/** [one, many] */
const NAMES: Readonly<Record<string, readonly [string, string]>> = {
  "connector-file": ["File", "Files"],
  "connector-mail": ["Email", "Emails"],
  "connector-calendar": ["Calendar entry", "Calendar entries"],
  "connector-meeting": ["Meeting recording", "Meeting recordings"],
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

export interface Numbers { types: Array<{ type: string | null; pages: number }>; total: number; facts: number }
export interface NumberGroup { title: string; pages: number; /** The one type the group holds, to open its list. */ only: string | null }

const GROUPS: ReadonlyArray<readonly [title: string, types: readonly string[]]> = [
  ["Files", ["connector-file"]],
  ["Emails", ["connector-mail", "email"]],
  ["Calendar and meetings", ["connector-calendar", "connector-meeting", "meeting", "event"]],
  ["Chats", ["connector-chat", "conversation"]],
];

/** The pages in the groups people know, and "Notes and the rest" for what is in none; the groups add up to the total. */
export function groupNumbers(n: Pick<Numbers, "types">): NumberGroup[] {
  const known = new Set(GROUPS.flatMap(([, types]) => types));
  const groups = [...GROUPS.map(([title, types]) => ({ title, of: n.types.filter((t) => t.type !== null && types.includes(t.type)) })),
    { title: "Notes and the rest", of: n.types.filter((t) => t.type === null || !known.has(t.type)) }];
  return groups.map(({ title, of }) => ({ title, pages: of.reduce((sum, t) => sum + t.pages, 0), only: of.length === 1 ? of[0]!.type : null }));
}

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

/** What the owner calls a kind (Features, Kinds of pages), learnt from the numbers of the page list. */
let ownNames: Readonly<Record<string, readonly [string, string]>> = {};
export const learnNames = (names: typeof ownNames | undefined): void => { ownNames = names ?? {}; };

export const typeName = (type: string | null): string => (type === null ? "Page" : ownNames[type]?.[0] ?? NAMES[type]?.[0] ?? words(type));
export const typeNames = (type: string | null): string => {
  if (type === null) return "Without a type";
  const own = ownNames[type]?.[1];
  if (own !== undefined) return own;
  const w = NAMES[type]?.[1] ?? words(type);
  return NAMES[type] || w.endsWith("s") ? w : `${w}s`;
};

/** The same rule as the server's (core/meetings.ts): a page is a meeting whatever recorded it. A long transcript's further parts are not meetings of their own. */
export const isMeeting = (p: { type: string | null; slug: string; connector?: string | null }): boolean =>
  p.type === "meeting" || p.connector === "voicenotes" || p.slug.startsWith("voicenotes/") || (p.type === "connector-meeting" && !/\/part-\d{3,}$/.test(p.slug));
/** What a page is called, by its type and where it came from. */
export const pageName = (p: { type: string | null; slug: string; connector?: string | null }): string => typeName(isMeeting(p) ? "meeting" : p.type);

/** The service that recorded a meeting, by its own name. */
export function recorderName(service: string | null): string {
  if (service === null || service === "hand") return "Added as a page";
  return service === "voicenotes" ? "VoiceNotes" : service.startsWith("teams") ? "Teams" : words(service);
}
/** What records meetings, by the page list's `recorded_by`. */
export const MEETING_RECORDERS = ["voicenotes", "teams_transcripts", "fireflies", "hand"] as const;
/** The page list's filter for a choice in the menu: "meeting" is every meeting, and no other type lists one; `group:emails` is a whole group. */
export const typeFilter = (choice: string): Record<string, string> =>
  choice === "" ? {} : choice === "meeting" ? { kind: "meeting" } : groupTitle(choice) !== null ? { group: choice.slice(GROUP.length) } : { type: typeOf(choice), kind: "other" };

export interface Numbers { types: Array<{ type: string | null; pages: number }>; /** What the owner calls a type, where it is not the usual name; absent from an older server. */ names?: Record<string, [one: string, many: string]>; total: number; facts: number }
export interface NumberGroup { title: string; pages: number; /** What the page list's menu calls these pages: the one type they have, or the whole group. */ choice: string }

const GROUPS: ReadonlyArray<readonly [title: string, types: readonly string[]]> = [
  ["Files", ["connector-file"]],
  ["Emails", ["connector-mail", "email"]],
  ["Meetings", ["meeting"]],
  ["Calendar", ["connector-calendar", "event"]],
  ["Chats", ["connector-chat", "conversation"]],
];

const REST = "Notes and the rest";
/** The page list's `group` for each group; the server holds the same types (core/meetings.ts, PAGE_GROUPS). Meetings are a kind of their own. */
export const GROUP_IDS: Readonly<Record<string, string>> = { Files: "files", Emails: "emails", Calendar: "calendar", Chats: "chats", [REST]: "notes" };
const GROUP = "group:";
const LITERAL = "type:";
/** One type as a choice in the menu or a link: an imported type may itself read like a group. */
export const typeChoice = (type: string): string => (type.startsWith(GROUP) || type.startsWith(LITERAL) ? LITERAL + type : type);
/** The type behind such a choice. */
export const typeOf = (choice: string): string => (choice.startsWith(LITERAL) ? choice.slice(LITERAL.length) : choice);
/** The title behind `group:emails`; null for a plain type. */
export const groupTitle = (choice: string): string | null =>
  Object.keys(GROUP_IDS).find((title) => choice === `${GROUP}${GROUP_IDS[title]}`) ?? null;

/** The pages in the groups people know, and "Notes and the rest" for what is in none; the groups add up to the total. */
export function groupNumbers(n: Pick<Numbers, "types">): NumberGroup[] {
  const known = new Set(GROUPS.flatMap(([, types]) => types));
  const groups = [...GROUPS.map(([title, types]) => ({ title, of: n.types.filter((t) => t.type !== null && types.includes(t.type)) })),
    { title: REST, of: n.types.filter((t) => t.type === null || !known.has(t.type)) }];
  return groups.map(({ title, of }) => ({ title, pages: of.reduce((sum, t) => sum + t.pages, 0), choice: title === "Meetings" ? "meeting" : (of.length === 1 ? typeChoice(of[0]!.type ?? "") : null) || `${GROUP}${GROUP_IDS[title]}` }));
}

/** What forgetting a fact came to. */
export interface ForgetAnswer { status: "forgotten" | "gone"; copies?: number }

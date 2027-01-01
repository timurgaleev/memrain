// The kinds of pages as the owner sets them (http/admin-kinds.ts), and the sentences about a change. No DOM.
import { fmtInt } from "./format.ts";

export type Nature = "person" | "company" | "thing" | "page";
export interface PageKind { name: string; one: string; many: string; nature: Nature; expert: boolean; folders: string[]; aliases: string[]; built_in: boolean; pages: number }
export interface KindOffer { from: "folder" | "ready"; kind: Pick<PageKind, "name" | "one" | "many" | "nature" | "expert" | "folders">; pages: number }
export interface KindsReport { kinds: PageKind[]; not_a_kind: Array<{ type: string | null; pages: number }>; could_be_kinds: KindOffer[] }
export interface KindChange {
  op: "add" | "change" | "remove";
  name?: string; one?: string; many?: string; nature?: Nature; expert?: boolean; folders?: string[]; aliases?: string[]; move_pages?: boolean; move_words?: boolean;
}
export interface KindPlan {
  changes: Array<{ op: KindChange["op"]; kind: Omit<PageKind, "pages">; pages_left?: number }>;
  moves: Array<{ name: string; from: "folders" | "words"; pages: number; now: number; examples: Array<{ slug: string; title: string | null }> }>;
  plan_hash: string;
}

export const NATURES: ReadonlyArray<readonly [Nature, string]> = [
  ["page", "Texts, such as contracts or reports"],
  ["person", "People"],
  ["company", "Companies"],
  ["thing", "Things with a name, such as projects or products"],
];

/** What the field calls them: folders as in page addresses, separated by commas. */
export const foldersOf = (text: string): string[] => text.split(",").map((f) => f.trim()).filter(Boolean);

/** A found folder as a question: what it is, and what would happen. */
export const offerText = (o: KindOffer): string =>
  `We found ${fmtInt(o.pages)} notes in ${o.kind.folders[0]!.split("/").at(-1)!.replace(/[-_]+/g, " ")}. Make them a kind of their own?`;

/** A word on pages that is no kind, as a name to start from. */
export const fromWord = (type: string): string => { const s = type.replace(/[-_]+/g, " ").trim(); return s.charAt(0).toUpperCase() + s.slice(1); };

const both = new Intl.ListFormat("en-GB");
/** One move: where the pages are, how many, and some of them. */
function moveText(m: KindPlan["moves"][number]): string[] {
  const words = m.from === "words";
  if (m.pages === 0) return [words ? "No page has one of its other words." : "No page there changes."];
  const what = words ? (m.pages === 1 ? "page with one of its other words changes its" : "pages with one of its other words change their") : m.pages === 1 ? "page changes its" : "pages change their";
  return [
    `${fmtInt(m.pages)} ${what} kind. The text stays as it is.`,
    ...(m.pages > m.now ? [m.now === 0 ? "They do not fit in this step. Do the same again for them." : `The first ${fmtInt(m.now)} change now. Do the same again for the rest.`] : []),
    `For example ${both.format(m.examples.map((e) => `“${e.title ?? e.slug}”`))}.`,
  ];
}

/** What one change does, in sentences. */
export function planText(plan: KindPlan): string[] {
  return plan.changes.flatMap(({ op, kind, pages_left: left }) => {
    if (op === "remove") return [left ? `${fmtInt(left)} ${left === 1 ? "page keeps" : "pages keep"} the word “${kind.name}” and stay where they are.` : "No page has this kind."];
    const moves = plan.moves.filter((m) => m.name === kind.name);
    return [
      `One is called “${kind.one}”, several “${kind.many}”.`,
      ...(kind.folders.length > 0 && !kind.built_in ? [`New pages in ${kind.folders.join(", ")} get this kind.`] : []),
      ...moves.flatMap(moveText),
      ...(moves.some((m) => m.pages > 0) ? ["AI no longer looks for new facts in them. Facts already saved stay."] : []),
    ];
  });
}

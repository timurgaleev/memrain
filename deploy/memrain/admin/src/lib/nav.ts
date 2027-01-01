// The sidebar: one person's own things first (Mine), then what runs the
// server they are on (This server). An item with more than one page shows them
// as tabs; its link opens the first. Every page keeps its own hash route, so
// old links and bookmarks (#jobs, #log, #notifications/<id>,
// #connections/hooks) land on the right tab unchanged. Kept free of DOM and
// React so the root test runner can load it.

import type { RouteName } from "./route.ts";

export interface NavTab {
  name: RouteName;
  label: string;
  /** Routes that open under this tab too: a single page under Pages. */
  also?: readonly RouteName[];
  /** The heading this tab stands under, in an item with many pages. */
  group?: string;
}

export interface NavItem {
  label: string;
  tabs: readonly NavTab[];
  /** The heading this item stands under in the sidebar. */
  group: "Mine" | "This server";
}

const MINE = "Mine";
const SERVER = "This server";
const one = (group: NavItem["group"], name: RouteName, label: string, also: readonly RouteName[] = []): NavItem => ({ group, label, tabs: [{ name, label, also }] });

const WORKING = "Is it working";
const SET_UP = "Set up";
const EXPERTS = "For experts";

export const NAV: readonly NavItem[] = [
  one(MINE, "overview", "Home", ["setup"]),
  one(MINE, "promises", "Promises"),
  one(MINE, "predictions", "Predictions"),
  one(MINE, "ask", "Ask"),
  {
    group: MINE,
    label: "Library",
    tabs: [
      { name: "search", label: "Search" },
      { name: "meetings", label: "Meetings" },
      { name: "pages", label: "Pages", also: ["page", "entity"] },
      { name: "graph", label: "Graph" },
      { name: "timeline", label: "Timeline" },
    ],
  },
  one(MINE, "approvals", "To review", ["digest"]),
  one(MINE, "me", "My settings"),
  one(SERVER, "connections", "Connected accounts"),
  { group: SERVER, label: "Apps", tabs: [{ name: "agents", label: "Apps" }, { name: "agent-rules", label: "What apps may do" }] },
  {
    group: SERVER,
    label: "Who can read what",
    tabs: [
      { name: "collections", label: "Who can read what" },
      { name: "access", label: "Rules" },
    ],
  },
  one(SERVER, "features", "Features"),
  one(SERVER, "spend", "Spend"),
  {
    group: SERVER,
    label: "System",
    tabs: [
      { name: "activity", label: "Status", group: WORKING },
      { name: "notifications", label: "Problems", group: WORKING },
      { name: "autonomy", label: "Tasks", also: ["jobs"], group: WORKING },
      { name: "services", label: "Services", group: SET_UP },
      { name: "settings", label: "All settings", group: SET_UP },
      { name: "security", label: "Security", group: SET_UP },
      { name: "log", label: "Calls by apps", group: EXPERTS },
      { name: "labelling", label: "Labelling", group: EXPERTS },
      { name: "office", label: "Office", group: EXPERTS },
    ],
  },
];

const covers = (tab: NavTab, route: RouteName) => tab.name === route || (tab.also?.includes(route) ?? false);

/** The sidebar item and tab a route opens under, or null for the pages outside the menu. */
export function navPlace(route: RouteName): { item: NavItem; tab: NavTab } | null {
  for (const item of NAV) {
    const tab = item.tabs.find((t) => covers(t, route));
    if (tab) return { item, tab };
  }
  return null;
}

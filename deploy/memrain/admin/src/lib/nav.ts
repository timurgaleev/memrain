// The sidebar: eleven items, one per job a person names in their own words. An
// item with more than one page shows them as tabs; its link opens the first.
// Every page keeps its own hash route, so old links and bookmarks (#jobs,
// #log, #notifications/<id>, #connections/hooks) land on the right tab
// unchanged; pages for developers wait behind More. Kept free of DOM and React so the root test runner can load it.

import type { RouteName } from "./route.ts";

export interface NavTab {
  name: RouteName;
  label: string;
  /** Routes that open under this tab too: a single page under Pages. */
  also?: readonly RouteName[];
  /** A page few people open: it waits behind More, so the tab row stays short. */
  more?: true;
}

export interface NavItem {
  label: string;
  tabs: readonly NavTab[];
}

const one = (name: RouteName, label: string): NavItem => ({ label, tabs: [{ name, label }] });


export const NAV: readonly NavItem[] = [
  one("overview", "Home"),
  one("me", "My settings"),
  one("ask", "Ask"),
  {
    label: "Library",
    tabs: [
      { name: "search", label: "Search" },
      { name: "pages", label: "Pages", also: ["page", "entity"] },
      { name: "graph", label: "Graph" },
      { name: "timeline", label: "Timeline" },
    ],
  },
  one("connections", "Sources"),
  one("features", "Features"),
  one("spend", "Spend"),
  {
    label: "Activity",
    tabs: [
      { name: "activity", label: "Status" },
      { name: "notifications", label: "Notifications", also: ["digest"] },
      { name: "approvals", label: "Approvals" },
      { name: "autonomy", label: "Background tasks" },
      { name: "jobs", label: "Jobs", more: true },
      { name: "log", label: "Request log", more: true },
      { name: "calibration", label: "Calibration", more: true },
      { name: "labelling", label: "Labelling", more: true },
      { name: "office", label: "Office", more: true },
    ],
  },
  {
    label: "Sharing",
    tabs: [
      { name: "access", label: "Access" },
      { name: "collections", label: "Collections" },
    ],
  },
  one("agents", "Connect an app"),
  {
    label: "Settings",
    tabs: [
      { name: "settings", label: "All settings" },
      { name: "security", label: "Security" },
      { name: "setup", label: "Setup guide" },
      { name: "glossary", label: "Glossary" },
    ],
  },
];

const covers = (tab: NavTab, route: RouteName) => tab.name === route || (tab.also?.includes(route) ?? false);

/** The sidebar item and tab a route opens under, or null for the sign-in pages. */
export function navPlace(route: RouteName): { item: NavItem; tab: NavTab } | null {
  for (const item of NAV) {
    const tab = item.tabs.find((t) => covers(t, route));
    if (tab) return { item, tab };
  }
  return null;
}

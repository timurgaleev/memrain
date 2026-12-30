export type AccountTab = "all" | "add" | "providers" | "retention" | "publications";

/** The tabs of Connected accounts. */
export const ACCOUNT_TABS: ReadonlyArray<{ id: AccountTab; title: string }> = [
  { id: "all", title: "All accounts" },
  { id: "add", title: "Add account" },
  { id: "providers", title: "Providers" },
  { id: "retention", title: "Private mail and retention" },
  { id: "publications", title: "Your publications" },
];

/** `#connections/<tab>`: a notification links to the tab that holds its fix. Null for anything else, which leaves the open tab alone. */
export const tabFromParam = (param: string | null): AccountTab | null => ACCOUNT_TABS.find((t) => t.id === param)?.id ?? null;

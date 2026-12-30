// The menu (admin/src/lib/nav.ts): one person's own pages under "Mine", the server's under "This server", and
// every page route under exactly one item, so no old link lands on a page with no current item.
import { describe, expect, test } from "bun:test";
import { NAV, navPlace } from "../admin/src/lib/nav.ts";
import { parseHash, ROUTE_NAMES } from "../admin/src/lib/route.ts";

const PAGES = [...ROUTE_NAMES].filter((n) => n !== "login" && n !== "enroll" && n !== "glossary");

describe("the menu", () => {
  test("has two headings with their items", () => {
    const under = (group: string) => NAV.filter((i) => i.group === group).map((i) => i.label);
    expect(under("Mine")).toEqual(["Home", "Ask", "Library", "To review", "My settings"]);
    expect(under("This server")).toEqual(["Connected accounts", "Apps", "Who can read what", "Features", "Spend", "System"]);
  });

  test("every page route opens under exactly one item", () => {
    for (const name of PAGES) {
      const homes = NAV.filter((i) => i.tabs.some((t) => t.name === name || t.also?.includes(name)));
      expect({ name, homes: homes.length }).toEqual({ name, homes: 1 });
      expect(navPlace(name)?.item).toBe(homes[0]);
    }
    for (const name of ["login", "enroll", "glossary"] as const) expect({ name, place: navPlace(name) }).toEqual({ name, place: null });
  });

  test("item names are addresses too, and every old one opens its page of today", () => {
    for (const [hash, name, param] of [
      ["#home", "overview", null], ["#dashboard", "overview", null], ["#library", "search", null], ["#sources", "connections", null],
      ["#people", "access", null], ["#sharing", "access", null], ["#members", "overview", null], ["#help", "setup", null],
      ["#status", "activity", null], ["#activity", "activity", null], ["#jobs/embed", "jobs", "embed"],
      ["#notifications/12", "notifications", "12"], ["#connections/hooks", "services", null],
      ["#connections/constructor", "connections", "constructor"], ["#system", "activity", null], ["#tasks", "autonomy", null],
      ["#problems", "notifications", null], ["#nonsense", "overview", null], ["#constructor", "overview", null],
    ] as const) expect({ hash, ...parseHash(hash) }).toEqual({ hash, name, param });
    expect(navPlace("setup")?.item.label).toBe("Home");
    expect(navPlace("digest")?.item.label).toBe("To review");
  });
});

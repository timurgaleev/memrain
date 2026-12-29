// The admin sidebar (admin/src/lib/nav.ts): eleven items, and every page route
// opens under exactly one of them, so no old link lands on a page with no
// current item.
import { describe, expect, test } from "bun:test";
import { NAV, navPlace } from "../admin/src/lib/nav.ts";
import { parseHash, ROUTE_NAMES } from "../admin/src/lib/route.ts";

const PAGES = [...ROUTE_NAMES].filter((n) => n !== "login" && n !== "enroll");

describe("admin sidebar", () => {
  test("has eleven items", () => {
    expect(NAV.map((i) => i.label)).toEqual([
      "Home", "My settings", "Ask", "Library", "Sources", "Features", "Spend", "Activity", "Sharing", "Connect an app", "Settings",
    ]);
  });

  test("every page route opens under exactly one item; the sign-in pages under none", () => {
    for (const name of PAGES) {
      const homes = NAV.filter((i) => i.tabs.some((t) => t.name === name || t.also?.includes(name)));
      expect(homes.length).toBe(1);
      expect(navPlace(name)?.item).toBe(homes[0]);
    }
    expect(navPlace("login")).toBeNull();
    expect(navPlace("enroll")).toBeNull();
  });

  test("the developer pages and Office sit under Activity", () => {
    for (const name of ["jobs", "log", "calibration", "labelling", "office", "autonomy", "approvals", "notifications"] as const) {
      expect(navPlace(name)?.item.label).toBe("Activity");
    }
    expect(navPlace("page")?.tab.label).toBe("Pages");
  });

  test("item names are addresses too, and old ones still parse", () => {
    expect(parseHash("#home").name).toBe("overview");
    expect(parseHash("#dashboard").name).toBe("overview");
    expect(parseHash("#library").name).toBe("search");
    expect(parseHash("#sources").name).toBe("connections");
    expect(parseHash("#people").name).toBe("access");
    expect(parseHash("#sharing").name).toBe("access");
    expect(parseHash("#members").name).toBe("overview");
    expect(parseHash("#help").name).toBe("setup");
    expect(parseHash("#status").name).toBe("activity");
    expect(parseHash("#activity")).toEqual({ name: "activity", param: null });
    expect(parseHash("#jobs/embed")).toEqual({ name: "jobs", param: "embed" });
    expect(parseHash("#notifications/12")).toEqual({ name: "notifications", param: "12" });
    expect(parseHash("#nonsense").name).toBe("overview");
  });
});

/** What the "Let this app use your brain?" panel says, and the lengths of time the keep settings offer. */
import { describe, expect, it } from "bun:test";
import { mayDo, originOf } from "../admin/src/lib/consent.ts";
import { keepDays, keepLabel } from "../admin/src/lib/keep.ts";

describe("consent panel", () => {
  it("names the address that receives the access, and an app's own scheme whole", () => {
    expect(originOf("https://claude.ai/api/callback?x=1")).toBe("https://claude.ai");
    expect(originOf("cursor://anysphere.cursor/oauth")).toBe("cursor://anysphere.cursor/oauth");
    expect(originOf("not a url")).toBe("not a url");
    expect(originOf(null)).toBeNull();
  });

  it("lists everything a scope includes and never hides a word it does not know", () => {
    expect(mayDo("read")).toEqual(["Read your notes"]);
    expect(mayDo("write")).toHaveLength(2);
    expect(mayDo("admin")).toHaveLength(3);
    expect(mayDo("read constructor")).toEqual(["Read your notes", "Other access it asked for: constructor"]);
    expect(mayDo("")).toEqual(["The app did not say what it needs"]);
  });
});

describe("how long things are kept", () => {
  it("reads zero, nothing and nonsense as forever", () => {
    for (const v of ["0", "", "off", "-5", "1.5"]) expect(keepDays(v)).toBe(0);
    expect(keepDays("90")).toBe(90);
  });

  it("says years where they are whole", () => {
    expect([30, 365, 730, 400, 0].map((d) => keepLabel(d, "Forever"))).toEqual(["30 days", "1 year", "2 years", "400 days", "Forever"]);
  });
});

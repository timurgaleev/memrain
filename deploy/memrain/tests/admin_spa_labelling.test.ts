/** The labelling page's DOM-free pieces: its route and the tag input. */
import { describe, expect, it } from "bun:test";
import { buildHash, parseHash } from "../admin/src/lib/route.ts";
import type { CollectionsOverview } from "../admin/src/api-collections.ts";
import { accessNames, appName, appNames, readerName, tellAppsApart } from "../admin/src/lib/collections.ts";
import { latestOnly, parseTagInput, tellApart } from "../admin/src/lib/labels.ts";

describe("labelling route", () => {
  it("round-trips #labelling instead of falling back to the overview", () => {
    expect(parseHash("#labelling")).toEqual({ name: "labelling", param: null });
    expect(buildHash({ name: "labelling", param: null })).toBe("#labelling");
  });
});

describe("parseTagInput", () => {
  it("splits on commas and spaces, lowercases and drops duplicates", () => {
    expect(parseTagInput("intent:topic, Kind:Alias kind:alias")).toEqual({ tags: ["intent:topic", "kind:alias"], error: null });
    expect(parseTagInput("")).toEqual({ tags: [], error: null });
  });

  it("names a tag the server would refuse", () => {
    expect(parseTagInput("kind:alias a:b:c").error).toContain("a:b:c");
    expect(parseTagInput(Array.from({ length: 17 }, (_, i) => `t${i}`).join(" ")).error).toContain("16");
  });
});

describe("latestOnly", () => {
  it("lets only the newest preview request through, so a slow one cannot land on another query", () => {
    // Review A, then Review B before A's preview returns: A's results must not
    // be shown under B, or its documents would be saved as B's labels.
    const latest = latestOnly();
    const a = latest.start();
    const b = latest.start();
    expect(a()).toBe(false);
    expect(b()).toBe(true);
    latest.start(); // Close, save or dismiss: nothing in flight is current any more.
    expect(b()).toBe(false);
  });

  it("tells a save that finished late that another query was opened meanwhile", () => {
    // Save on A captures A's check; Review on B while the save runs; the save
    // must then leave B open instead of closing it.
    const latest = latestOnly();
    const savedOn = latest.start();
    expect(savedOn()).toBe(true);
    latest.start();
    expect(savedOn()).toBe(false);
  });
});

describe("apps that share a name", () => {
  const labels = (rows: Array<[id: string, name: string]>) => {
    const all = rows.map(([id, name]) => ({ id, name }));
    return all.map(tellApart(all, (r) => r.name));
  };

  it("shows as much of the ids as it takes to tell every row from every other", () => {
    expect(labels([["client-111111", "Laptop"], ["client-222222", "Laptop"], ["client-333333", "Phone"]])).toEqual(["Laptop (id 111111)", "Laptop (id 222222)", "Phone"]);
    expect(labels([["client-abcdeffedcba", "Laptop"], ["client-987654fedcba", "Laptop"]])).toEqual(["Laptop (id ffedcba)", "Laptop (id 4fedcba)"]);
    // One id is the end of the other: the short one is whole, the long one says more.
    expect(labels([["fedcba", "Laptop"], ["1fedcba", "Laptop"]])).toEqual(["Laptop (id fedcba)", "Laptop (id 1fedcba)"]);
  });

  it("keeps the name as it was given, signs nobody sees included", () => {
    expect(labels([["client-111111", "Laptop \u{1F4BB}"], ["client-222222", "Laptop \u{1F4BB}\uFE0F"], ["client-333333", "Phone \u2764\uFE0F"]]))
      .toEqual(["Laptop \u{1F4BB} (id 111111)", "Laptop \u{1F4BB}\uFE0F (id 222222)", "Phone \u2764\uFE0F"]);
  });

  it("never lets a label read like an app named that way", () => {
    expect(new Set(labels([["client-abcdeffedcba", "Laptop"], ["client-98765a111111", "Laptop"], ["client-00000a222222", "Laptop (id fedcba)"]])).size).toBe(3);
    // The label shows the whole id already, so the app with the borrowed name says its own.
    expect(labels([["fedcba", "Laptop"], ["111111", "Laptop"], ["222222", "Laptop (id fedcba)"]])).toEqual(["Laptop (id fedcba)", "Laptop (id 111111)", "Laptop (id fedcba) (id 222222)"]);
  });

  it("names them the same in the list of apps and among a source's readers", () => {
    const app = (id: string) => ({ kind: "client", id, name: "Laptop", member: "erin" });
    const twins = ["client-abcdeffedcba", "client-987654fedcba"].map(app);
    const view = tellAppsApart({ known: true, owner: null, members: [], groups: [], credentials: twins, collections: [{ readers: twins, sources: [], personal_member_id: null }], sources: [{ id: "notes", also: [] }] } as unknown as CollectionsOverview);
    expect(view.credentials.map((c) => c.name)).toEqual(["Laptop (id ffedcba)", "Laptop (id 4fedcba)"]);
    expect(view.collections[0]!.readers.map((r) => r.name)).toEqual(["Laptop (id ffedcba)", "Laptop (id 4fedcba)"]);
  });

  // Value: protects=the person who gives an app access knowing which app it is; fails_when=two apps are written the same
  // in a question, a row or a preview although their ids or their holders' ids differ; why_new=the tests above compare
  // plain names of one holder; seam=none
  describe("compares what a person reads", () => {
    type App = { kind: string; id: string; name: string; member: string | null };
    const app = (id: string, name: string, member: string | null, kind = "client"): App => ({ kind, id, name, member });
    /** Every way the pages write each app: in a question, in a preview, and in a list. */
    const written = (apps: App[], members: Array<[id: string, name: string]>) => {
      const view = tellAppsApart({
        known: true, owner: "boss", members: [["boss", "Olga"], ...members].map(([id, display_name]) => ({ id, display_name })),
        groups: [], credentials: apps, collections: [], sources: [],
      } as unknown as CollectionsOverview);
      const names = accessNames(view);
      const drawn = (s: string) => s.replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFKC").replace(/\s+/g, " ").trim();
      return {
        asked: view.credentials.map((c) => drawn(appName(c, view, names))),
        previewed: view.credentials.map((c) => drawn(readerName({ kind: c.kind, id: c.id, member: c.member, sources: [] }, names))),
        listed: appNames(view.credentials, names).map(drawn),
      };
    };
    const cases: Array<[why: string, apps: App[], members: Array<[string, string]>]> = [
      ["two people with one name", [app("client-111111", "Laptop", "lee-1"), app("client-222222", "Laptop", "lee-2")], [["lee-1", "Lee"], ["lee-2", "Lee"]]],
      ["two people with one name and one key name", [app("laptop", "Laptop", "lee-1", "token"), app("laptop", "Laptop", "lee-2", "token")], [["lee-1", "Lee"], ["lee-2", "Lee"]]],
      ["one space or two", [app("client-111111", "Desk App", null), app("client-222222", "Desk  App", null)], []],
      ["an accent written in one sign or two", [app("client-111111", "Caf\u00E9", "ann"), app("client-222222", "Cafe\u0301", "bob")], [["ann", "Ann"], ["bob", "Bob"]]],
      ["a sign nobody sees", [app("client-111111", "Laptop", null), app("client-222222", "Lap\u200Btop", null)], []],
      ["a sign that only asks for a colour emoji", [app("client-111111", "Laptop \u{1F4BB}", null), app("client-222222", "Laptop \u{1F4BB}\uFE0F", null)], []],
      ["a joiner nobody sees", [app("client-111111", "Desk App", null), app("client-222222", "Desk App\u034F", null)], []],
      ["a joiner inside an accent", [app("client-111111", "Caf\u00E9", null), app("client-222222", "Cafe\u034F\u0301", null)], []],
      ["an app named like another with its holder", [app("client-111111", "Laptop", "ann"), app("client-222222", "Laptop (Ann's app)", null), app("client-333333", "Laptop", "bob")], [["ann", "Ann"], ["bob", "Bob"]]],
      ["an app named like the end of another with its holder", [app("client-111111", "Laptop", "ann"), app("client-222222", "Laptop", "ann"), app("client-333333", "Laptop (id 111111)", "ann")], [["ann", "Ann"]]],
    ];
    for (const [why, apps, members] of cases) {
      it(why, () => {
        for (const [place, labels] of Object.entries(written(apps, members))) expect(`${place}: ${new Set(labels).size}`).toBe(`${place}: ${apps.length}`);
      });
    }

    it("leaves two people's apps with their holders' names alone", () => {
      expect(written([app("client-111111", "Laptop", "ann"), app("client-222222", "Laptop", "bob")], [["ann", "Ann"], ["bob", "Bob"]]).asked).toEqual(["Laptop (Ann's app)", "Laptop (Bob's app)"]);
    });
  });
});

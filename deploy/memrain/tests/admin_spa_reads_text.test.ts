// The words the "Who can read what" page shows for who reads what, and the short ids nobody is asked for.
import { describe, expect, it } from "bun:test";
import type { CollectionsOverview } from "../admin/src/api-collections.ts";
import { withFreeId } from "../admin/src/lib/access.ts";
import { accessNames, appRow, readersLine, sourceReaders, sourceSentence } from "../admin/src/lib/collections.ts";
import { ApiError } from "../admin/src/lib/passkey-fetch.ts";

type Over = Partial<CollectionsOverview>;
const app = (id: string, over = {}) => ({
  kind: "token" as const, id, name: id, member: "olga", unscoped: false, mode: "selected" as const, grants: [], ceiling: ["work"], reads: [], ...over,
});
const view = (over: Over = {}) => ({
  model: "collections", revision: 1, known: true, owner: "olga", owner_reads_members: false,
  collections: [
    { id: "work", display_name: "Work", visibility: "restricted", personal_member_id: null, sources: [{ id: "work-slack", kind: "chat" }], groups: [],
      readers: [{ kind: "token", id: "desk", name: "Desk", member: "olga", via: "grant" }, { kind: "token", id: "phone", name: "Phone", member: null, via: "grant" }] },
    { id: "personal-olga", display_name: "personal-olga", visibility: "restricted", personal_member_id: "olga",
      sources: [{ id: "person-olga", kind: "other" }, { id: "m-olga-mail", kind: "mailbox" }], groups: [], readers: [] },
  ],
  sources: [
    { id: "work-slack", kind: "chat", collection_id: "work", also: [] }, { id: "inbox", kind: "mailbox", collection_id: null, also: [] },
    { id: "person-olga", kind: "other", collection_id: "personal-olga", also: [] }, { id: "m-olga-mail", kind: "mailbox", collection_id: "personal-olga", also: [] },
  ],
  groups: [], members: [{ id: "olga", display_name: "Olga" }],
  credentials: [app("desk", { grants: ["work"] }), app("phone", { grants: ["work"] })], last_change: null, ...over,
}) as unknown as CollectionsOverview;

const readers = (v: CollectionsOverview, source: string, ownerOnly: string[] = []) => sourceReaders(v, source, new Set(ownerOnly), accessNames(v));
const say = (v: CollectionsOverview, source: string, ownerOnly: string[] = []) => sourceSentence(accessNames(v).get(`source:${source}`)!, readers(v, source, ownerOnly));
const line = (v: CollectionsOverview, source: string, ownerOnly: string[] = []) => readersLine(readers(v, source, ownerOnly));

describe("who can read a source, in one sentence", () => {
  it("counts the apps, and says it plainly when there are none", () => {
    expect([say(view(), "work-slack"), line(view(), "work-slack")]).toEqual(["Work slack can be read by 2 apps.", "2 apps"]);
    expect([say(view(), "inbox"), line(view(), "inbox")]).toEqual(["Inbox is not shared with any app.", "Not shared with any app"]);
    expect([say(view(), "work-slack", ["work-slack"]), line(view(), "work-slack", ["work-slack"])]).toEqual(["Only you can read Work slack, with 1 app of your own (Desk).", "Only you"]);
    expect([say(view(), "m-olga-mail"), line(view(), "m-olga-mail")]).toEqual(["Only you can read Your mail.", "Only you"]);
  });
  it("names an app without limits, since no collection holds it back", () => {
    const also = (source: string, ...who: object[]) => view({ sources: view().sources.map((s) => s.id === source ? { ...s, also: who as never } : s) });
    const old = { kind: "token", id: "old", name: "Old script", member: "olga" };
    expect(say(also("work-slack", old), "work-slack")).toBe("Work slack can be read by 2 apps. An app without limits may read it too: Old script.");
    expect(say(also("inbox", old), "inbox")).toBe("Only apps without limits can read Inbox: Old script.");
    expect(say(also("work-slack", old), "work-slack", ["work-slack"])).toBe("Only you can read Work slack, with 2 apps of your own (Desk and Old script).");
    expect(say(also("m-olga-mail", old), "m-olga-mail")).toBe("Only you can read Your mail, with 1 app of your own (Old script).");
    const bare = also("work-slack", { kind: "bearer", id: "public", name: "public bearer", member: null });
    bare.collections[0] = { ...bare.collections[0]!, readers: [] };
    expect(say(bare, "work-slack")).toBe("You can read Work slack. An app without limits may read it too: the shared access key.");
    expect(line(bare, "work-slack")).toBe("You and apps without limits");
  });
});

describe("a server that could not read its collections", () => {
  it("gives no names, and breaks nothing", () => {
    expect(accessNames({ model: "collections", revision: 1, known: false, reason: "x" } as never).size).toBe(0);
  });
});

describe("an app's tick", () => {
  const c = view().collections[0]!;
  const row = (over: object) => appRow(c, app("x", over) as never, accessNames(view()));
  it("is locked when the app may not read the collection, or reads it automatically", () => {
    expect(row({ grants: ["work"] })).toMatchObject({ on: true, locked: false });
    expect(row({})).toMatchObject({ on: false, locked: false });
    expect(row({ ceiling: [] })).toMatchObject({ on: false, locked: true });
    // Ticked as well: taking the tick away would not stop it, so there is none to take away.
    for (const grants of [[], ["work"]]) {
      expect(appRow({ ...c, visibility: "open" }, app("x", { mode: "all_open", grants }) as never, new Map())).toMatchObject({ on: true, locked: true });
    }
  });
});

describe("short ids nobody is asked for", () => {
  it("try the next one when the server knows a taken id the list did not show, and pass every other refusal on", async () => {
    const tried: string[] = [];
    const id = await withFreeId("Sales", "group", [], async (x) => {
      tried.push(x);
      if (x === "sales") throw new ApiError("exists", 409, { error: "exists" });
      return x;
    });
    expect([id, tried]).toEqual(["sales-2", ["sales", "sales-2"]]);
    await expect(withFreeId("Sales", "group", [], async () => { throw new ApiError("cooldown", 429, {}); })).rejects.toThrow();
  });
});

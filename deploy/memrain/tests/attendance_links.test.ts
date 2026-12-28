/**
 * Attendance links for meeting pages no connector wrote: the attendee lines
 * a note or an imported call carries, resolved by exact email or exact full
 * name only, written person `attended` meeting on every page write, and a
 * backfill whose preview counts what it would change before an apply pinned
 * to that preview.
 *
 * Value: protects=the attendance graph of hand-written meetings and imported
 * calls; fails_when=a first name, a shared name or a near miss links someone,
 * a declined attendee links, a connector page is touched, the apply runs
 * against a changed plan, or an edit that drops a name keeps its link;
 * why_new=enrich-deterministic.ts covers connector pages only; seam=none.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyAttendanceBackfill,
  extractAttendees,
  isAttendanceOrigin,
  parseAttendee,
  previewAttendanceBackfill,
  planAttendance,
  syncAttendanceForPage,
} from "../src/core/attendance.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import { Storage } from "../src/core/storage.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";

setDefaultTimeout(60_000);

const NOTE = [
  "# Weekly sync",
  "",
  "**Attendees:** Ana <ana@example.net>, Bob Stone (Acme), Chris Park, Dana, Eve Moss (declined)",
  "",
  "## Participants",
  "- Fay Wong",
  "- Speaker 1",
  "",
  "```",
  "Attendees: Gus Hale",
  "```",
  "",
  "We agreed to move the launch.",
].join("\n");

describe("attendee parsing", () => {
  it("reads inline lines, attendee sections and frontmatter, and drops negatives, placeholders and code", () => {
    expect(extractAttendees(NOTE, { participants: ["Hal Diaz", "team"] })).toEqual([
      { name: "Hal Diaz" },
      { email: "ana@example.net", name: "Ana" },
      { name: "Bob Stone", fullName: "Bob Stone (Acme)" },
      { name: "Chris Park" },
      { name: "Dana" },
      { name: "Fay Wong" },
    ]);
    expect(parseAttendee("[[Ivy Lane]]")).toEqual({ name: "Ivy Lane" });
    expect(parseAttendee("mailto:Jo@Example.net")).toEqual({ email: "jo@example.net" });
    expect(parseAttendee("Kim Ito (optional)")).toBeNull();
    expect(parseAttendee("Ana Lee ana@example.net")).toEqual({ email: "ana@example.net", name: "Ana Lee" });
    expect(parseAttendee("Alex Kim (Jr.)")).toEqual({ name: "Alex Kim", fullName: "Alex Kim (Jr.)" });
  });

  it("reads transcript speakers: timed turns anywhere, untimed ones under a Transcript heading or on a call page", () => {
    const transcript = [
      "**Ana Lee** (00:01): hello",
      "[00:02] Bob Stone: hi",
      "Chris Park [00:03]: morning",
      "Summary: we met",
      "Speaker 1 (00:04): noise",
    ].join("\n");
    expect(extractAttendees(transcript, {})).toEqual([{ name: "Ana Lee" }, { name: "Bob Stone" }, { name: "Chris Park" }]);
    const untimed = "Fay Wong: hi there\n**Hal Diaz:** hello\nGus Hale: and me";
    // Outside a transcript section on a meeting note: a "Name: words" line is a label, not a turn.
    expect(extractAttendees(untimed, {})).toEqual([]);
    expect(extractAttendees(`## Transcript\n${untimed}\n## Notes\nIvy Lane: later`, {})).toEqual([{ name: "Hal Diaz" }, { name: "Fay Wong" }, { name: "Gus Hale" }]);
    expect(extractAttendees(untimed, {}, { transcriptLike: true })).toEqual([{ name: "Hal Diaz" }, { name: "Fay Wong" }, { name: "Gus Hale" }]);
    // One plain speaker alone is not a conversation.
    expect(extractAttendees("Fay Wong: hi there", {}, { transcriptLike: true })).toEqual([]);
    expect(extractAttendees("", { speakers: ["Jo Ray"] })).toEqual([{ name: "Jo Ray" }]);
    // Call notes about people are not turns: a negative qualifier names nobody, and one plain turn left is no conversation.
    expect(extractAttendees("Alice Smith: declined\nBob Jones: joined late", {}, { transcriptLike: true })).toEqual([]);
    expect(extractAttendees("Alice Smith: declined\nBob Jones: hello\nCy Park: hi", {}, { transcriptLike: true })).toEqual([{ name: "Bob Jones" }, { name: "Cy Park" }]);
    expect(extractAttendees("**Alice Smith** (00:01): sorry, I missed the start", {})).toEqual([]);
  });

  // Value: protects=notes saved with Windows line endings name the same people as the same notes with Unix ones, and a
  // Speakers list counts as an attendee list; fails_when=a line keeps its carriage return, so no pattern matches its end.
  it("reads notes with Windows line endings and a Speakers list", () => {
    expect(extractAttendees(NOTE.replace(/\n/g, "\r\n"), {})).toEqual(extractAttendees(NOTE, {}));
    expect(extractAttendees("# Sync\r\n\r\nAttendees: Ana Lee, Bob Ray\r\n\r\nWe met.\r\n", {})).toEqual([{ name: "Ana Lee" }, { name: "Bob Ray" }]);
    expect(extractAttendees("Speakers: Ana Lee, Bob Ray", {})).toEqual([{ name: "Ana Lee" }, { name: "Bob Ray" }]);
    expect(extractAttendees("## Speakers\n- Ana Lee\n- Bob Ray", {})).toEqual([{ name: "Ana Lee" }, { name: "Bob Ray" }]);
  });

  it("ends an attendee list at any heading, a deeper one too", () => {
    expect(extractAttendees("## Attendees\n- Ana Lee\n### Action items\n- Bob Stone", {})).toEqual([{ name: "Ana Lee" }]);
  });

  it("applies to meeting and call pages only, never to a connector page", () => {
    expect(isAttendanceOrigin({ slug: "calls/2026-12-01-intro", type: "meeting" })).toBe(true);
    expect(isAttendanceOrigin({ slug: "notes/sync", type: "meeting" })).toBe(true);
    expect(isAttendanceOrigin({ slug: "meetings/x", type: "note" })).toBe(true);
    expect(isAttendanceOrigin({ slug: "notes/sync", type: "note" })).toBe(false);
    expect(isAttendanceOrigin({ slug: "connectors/cal/x", type: "connector-calendar" })).toBe(false);
  });
});

describe("attendance links (PGLite)", () => {
  let tmp: string;
  let storage: Storage;
  let prevSync: string | undefined;

  beforeEach(async () => {
    prevSync = process.env.MEMRAIN_PAGE_MIRROR_SYNC;
    process.env.MEMRAIN_PAGE_MIRROR_SYNC = "0";
    tmp = mkdtempSync(join(tmpdir(), "memrain-attendance-"));
    storage = new Storage({ dbPath: join(tmp, "db") });
    await storage.init();
    const people: Array<[string, string, string[]]> = [
      ["people/ana-lee", "Ana Lee", ["ana@example.net"]],
      ["people/bob-stone", "Bob Stone", []],
      ["people/chris-park", "Chris Park", []],
      ["people/chris-park-2", "Chris Park", []],
      ["people/dana", "Dana", []],
      ["people/fay-wong", "Fay", ["Fay Wong"]],
      ["people/alex-kim", "Alex Kim", []],
      ["people/alex-kim-jr", "Alex Kim (Jr.)", []],
    ];
    for (const [slug, title, aliases] of people) {
      await putPage(storage, { slug, type: "person", title, markdown_body: `${title}.`, compiled_truth: aliases.length ? { aliases } : {} });
    }
  });
  afterEach(async () => {
    if (prevSync === undefined) delete process.env.MEMRAIN_PAGE_MIRROR_SYNC;
    else process.env.MEMRAIN_PAGE_MIRROR_SYNC = prevSync;
    await storage.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  const attended = async (slug: string) => (await storage.engine().query<{ source_slug: string }>(
    `SELECT source_slug FROM links WHERE target_slug = $1 AND type = 'attended' AND link_source = 'attendance' ORDER BY source_slug`, [slug],
  )).rows.map((r) => r.source_slug);

  it("previews counts, refuses a changed plan, applies, and leaves connector pages alone", async () => {
    await putPage(storage, { slug: "meetings/2026-12-01-sync", type: "meeting", markdown_body: NOTE });
    await putPage(storage, { slug: "connectors/cal/evt-1", type: "connector-calendar", allowAdHocType: true, markdown_body: NOTE });
    const e = storage.engine();
    const p = await previewAttendanceBackfill(e);
    expect(p).toMatchObject({
      pages_scanned: 1, pages_with_attendees: 1, pages_changed: 1, links_to_add: 3, links_to_remove: 0,
      ambiguous: 1, unmatched: 0, single_word_skipped: 1,
    });
    expect(p.plan_hash).toMatch(/^[0-9a-f]{16}$/);
    expect(await attended("meetings/2026-12-01-sync")).toEqual([]);

    await expect(applyAttendanceBackfill(e, "0000000000000000")).rejects.toMatchObject({ code: "plan_changed" });
    expect(await attended("meetings/2026-12-01-sync")).toEqual([]);

    const r = await applyAttendanceBackfill(e, p.plan_hash);
    expect(r.applied).toBe(1);
    expect(await attended("meetings/2026-12-01-sync")).toEqual(["people/ana-lee", "people/bob-stone", "people/fay-wong"]);
    expect(await attended("connectors/cal/evt-1")).toEqual([]);
    expect((await previewAttendanceBackfill(e)).pages_changed).toBe(0);
  });

  it("links the exact speakers of an imported call transcript through the backfill", async () => {
    const call = ["Ana Lee: thanks for joining", "Chris Park: glad to", "Dana: hi", "Bob Stone (00:10): one question"].join("\n");
    await putPage(storage, { slug: "calls/2026-12-02-intro", type: "call", allowAdHocType: true, markdown_body: call });
    const e = storage.engine();
    const p = await previewAttendanceBackfill(e);
    // Chris Park is two pages (ambiguous) and Dana a first name only: neither links.
    expect(p).toMatchObject({ pages_changed: 1, links_to_add: 2, ambiguous: 1, single_word_skipped: 1 });
    await applyAttendanceBackfill(e, p.plan_hash);
    expect(await attended("calls/2026-12-02-intro")).toEqual(["people/ana-lee", "people/bob-stone"]);
  });

  it("refuses an apply after a page changed, and leaves a meeting page a connector item maps alone", async () => {
    await putPage(storage, { slug: "meetings/a", type: "meeting", markdown_body: "Attendees: Bob Stone" });
    const e = storage.engine();
    const p = await previewAttendanceBackfill(e);
    // The change keeps the plan hash of the other pages but not this page's plan.
    await putPage(storage, { slug: "meetings/a", type: "meeting", markdown_body: "Attendees: Ana Lee" });
    const r = await applyAttendanceBackfill(e, p.plan_hash).catch((err: unknown) => err);
    expect(r).toMatchObject({ code: "plan_changed" });

    await e.query(`INSERT INTO connector_accounts (id, source_id, provider, services, principal_ref, account_label)
                   VALUES ('aaaaaaaa-0000-4000-8000-00000000c001', 'default', 'google', '{calendar}', 'p1', 'x@example.net')`);
    await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug) VALUES ('aaaaaaaa-0000-4000-8000-00000000c001', 'evt', 'meetings/a')`);
    await syncAttendanceForPage(e, { slug: "meetings/a", type: "meeting", body: "Attendees: Ana Lee", compiledTruth: {}, sourceId: "default", contentHash: (await getPage(storage, "meetings/a"))!.content_hash });
    expect(await attended("meetings/a")).toEqual([]);
    expect((await previewAttendanceBackfill(e)).pages_scanned).toBe(0);
  });

  // Value: protects=the links are those of the newest text; fails_when=a slower earlier write puts its own names back
  // over a later one's.
  it("leaves a page written again meanwhile to that write", async () => {
    const e = storage.engine();
    const write = async (name: string) => {
      const body = `Attendees: ${name}`;
      const { content_hash: contentHash } = await putPage(storage, { slug: "meetings/a", type: "meeting", markdown_body: body });
      return () => syncAttendanceForPage(e, { slug: "meetings/a", type: "meeting", body, compiledTruth: {}, sourceId: "default", contentHash });
    };
    const first = await write("Bob Stone");
    const second = await write("Ana Lee");
    await second();
    expect(await first()).toEqual({ added: 0, removed: 0 });
    expect(await attended("meetings/a")).toEqual(["people/ana-lee"]);
  });

  // Value: protects=a page write on a brain with many people; fails_when=each name on the page scans the person pages again.
  it("looks all attendees of a page up in one read", async () => {
    const reads: string[] = [];
    const e = storage.engine();
    const counted = new Proxy(e, { get: (t, k) => k !== "query" ? Reflect.get(t, k) : async (sql: string, params?: unknown[]) => { reads.push(sql); return t.query(sql, params); } });
    const plan = await planAttendance(counted, {
      slug: "meetings/a", type: "meeting", compiledTruth: {}, sourceId: "default",
      body: "Attendees: Ana Lee, ana@example.net, Bob Stone, Chris Park, Dana, Fay Wong, Alex Kim (Jr.), Nobody Here, none@example.net",
    });
    expect(plan).toEqual({ targets: ["people/alex-kim-jr", "people/ana-lee", "people/bob-stone", "people/fay-wong"], ambiguous: 1, unmatched: 2, skipped: 1 });
    expect(reads).toHaveLength(1);
  });

  it("re-derives on every write through page_put, dropping a removed name", async () => {
    const put = async (body: string) => {
      const res = await dispatchTool(storage, { name: "page_put", arguments: { slug: "calls/2026-12-02-intro", type: "meeting", markdown_body: body } });
      expect(res.isError ?? false).toBe(false);
    };
    await put("Attendees: Alex Kim (Jr.)");
    expect(await attended("calls/2026-12-02-intro")).toEqual(["people/alex-kim-jr"]);
    await put("Attendees: Bob Stone, ana@example.net");
    expect(await attended("calls/2026-12-02-intro")).toEqual(["people/ana-lee", "people/bob-stone"]);
    await put("Attendees: Bob Stone");
    expect(await attended("calls/2026-12-02-intro")).toEqual(["people/bob-stone"]);
    const appended = await dispatchTool(storage, { name: "page_append", arguments: { slug: "calls/2026-12-02-intro", content: "Participants: Ana Lee" } });
    expect(appended.isError ?? false).toBe(false);
    expect(await attended("calls/2026-12-02-intro")).toEqual(["people/ana-lee", "people/bob-stone"]);

    // A page retyped away from a meeting (outside meetings/ and calls/) keeps no attendance links.
    const { content_hash: contentHash } = await putPage(storage, { slug: "notes/standup", type: "meeting", markdown_body: "Attendees: Bob Stone" });
    const sync = (type: string) => syncAttendanceForPage(storage.engine(), { slug: "notes/standup", type, body: "Attendees: Bob Stone", compiledTruth: {}, sourceId: "default", contentHash });
    await sync("meeting");
    expect(await attended("notes/standup")).toEqual(["people/bob-stone"]);
    await sync("note");
    expect(await attended("notes/standup")).toEqual([]);
  });
});

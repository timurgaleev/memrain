/**
 * What a meeting is (core/meetings.ts): one notion over what VoiceNotes, the
 * connectors and people write, in the page list, the counts and search, that
 * never decides access or how long a page is kept; and a promise two
 * recordings of one meeting hold is shown once (core/loops/repeats.ts).
 *
 * Value: protects=every recorded conversation listed as a meeting by when it
 * took place, nothing opened or deleted for being one, no promise lost;
 * fails_when=a VoiceNotes recording is left out or aged out with the
 * connector's meetings, a page past a bad date or a tie is skipped, a reader
 * sees another's meeting, or a promise only one recording holds disappears;
 * why_new=new notion; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { seedMember } from "./helpers/member-seed.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { registerSource } from "../src/core/sources.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { groupNumbers, learnNames, pageName, typeName, typeNames } from "../admin/src/lib/page-types.ts";
import { countPagesByType, deletePage, listPages, listPagesPage, putPage, restorePage, type PageRow } from "../src/core/pages.ts";
import { hybridSearch } from "../src/core/search/hybrid.ts";
import { mirrorPage } from "../src/core/page-index.ts";
import { sweepRetention } from "../src/core/connectors/retention.ts";
import { accountRef } from "../src/core/connectors/model.ts";
import { renderMeeting } from "../src/core/connectors/render.ts";
import { digestLoops, listLoops } from "../src/core/loops/store.ts";
import { conversationDateSql } from "../src/core/loops/conversations.ts";
import { addFact } from "../src/core/facts.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { addRule, setFolderRulesEnabled } from "../src/core/folder-rules.ts";
import { resolveFolderAccess } from "../src/core/folder-access.ts";
import { runWithIsolation } from "../src/core/member-isolation.ts";
import { deterministicEmbed, deterministicEmbedQuery } from "./det-embed.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);

const embedFn = async (t: string) => deterministicEmbed(t);
const ME = "me@example.org";

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`meetings (${name})`, () => {
  const withBrain = async (run: (s: Storage) => Promise<void>) => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "vault", kind: "vault", pathPrefix: "/vault" });
      await registerSource(e, { id: "calls", kind: "meeting", pathPrefix: "/calls" });
      await run(db.storage);
    } finally { await db.close(); }
  };
  const page = (s: Storage, slug: string, type: string, truth: Record<string, unknown> = {}, source_id = "vault", body = `# ${slug}\n\nbody`) =>
    putPage(s, { slug, type, allowAdHocType: true, title: slug, markdown_body: body, compiled_truth: truth, source_id, ...(type === "connector-meeting" ? { written_by: "connector-teams" } : {}) });
  /** A page of each kind; the VoiceNotes ones were written long after they were recorded or edited later. */
  const fill = async (s: Storage) => {
    await page(s, "voicenotes/2026-11-20-a", "note", { voicenotes_event_at: "2026-11-20T09:00:00Z" });
    await page(s, "voicenotes/2026-11-21-b", "note", { voicenotes_event_at: "2026-12-05T09:00:00Z" });
    await page(s, "meeting/teams/x", "connector-meeting", { connector: "teams_transcripts", occurred_at: "2026-11-20T12:00:00Z" }, "calls");
    await page(s, "meeting/teams/x/part-001", "connector-meeting", { connector: "teams_transcripts", occurred_at: "2026-11-20T12:00:00Z" }, "calls");
    await page(s, "meetings/2026-10-01-plan", "meeting", { date: "2026-13-45", occurred_at: "9999-12-31T23:59:59-14:00" });
    await page(s, "notes/n", "note");
    await page(s, "meetings/no-type", "note");
    // The second recording was filed the day it was made and edited two weeks later.
    await s.engine().query(`UPDATE pages SET created_at = '2026-11-21T10:00:00Z' WHERE slug = 'voicenotes/2026-11-21-b'`);
  };
  const MEETINGS = ["voicenotes/2026-11-21-b", "meeting/teams/x", "voicenotes/2026-11-20-a", "meetings/2026-10-01-plan"];

  it("lists every meeting by when it took place, whatever recorded it, and the rest as other", async () => withBrain(async (s) => {
    await fill(s);
    const found: PageRow[] = [];
    let cursor: string | undefined;
    do {
      const r = await listPagesPage(s, { kind: "meeting", limit: 1, ...(cursor ? { cursor } : {}) });
      found.push(...r.pages as PageRow[]);
      cursor = r.next_cursor ?? undefined;
    } while (cursor);
    expect(found.map((p) => p.slug)).toEqual(MEETINGS);
    expect(found.map((p) => p.recorded_by)).toEqual(["voicenotes", "teams_transcripts", "voicenotes", null]);
    expect(found.map((p) => new Date(p.held_at!).toISOString().slice(0, 10))).toEqual(["2026-11-21", "2026-11-20", "2026-11-20", "2026-10-01"]);
    expect((await listPages(s, { kind: "other", sort: "slug" })).map((p) => p.slug)).toEqual(["meeting/teams/x/part-001", "meetings/no-type", "notes/n"]);
    // The stored types answer as before.
    expect((await listPages(s, { type: "note", sort: "slug" })).map((p) => p.slug)).toEqual(["meetings/no-type", "notes/n", "voicenotes/2026-11-20-a", "voicenotes/2026-11-21-b"]);
    expect(await countPagesByType(s, {})).toEqual([{ type: "meeting", pages: 4 }, { type: "note", pages: 2 }, { type: "connector-meeting", pages: 1 }]);
  }));

  // Value: protects=the list behind a number on Home holds exactly the pages the number counted; fails_when=the panel's groups and the server's differ, a page without a type is lost, or a meeting shows among the notes; why_new=only single types were listed; seam=none
  it("lists each group of pages Home counts, page after page", async () => withBrain(async (s) => {
    await fill(s);
    for (const [slug, type] of [["mail/a", "connector-mail"], ["mail/b", "email"], ["mail/c", "email"], ["cal/a", "event"], ["chat/a", "conversation"], ["file/a", "connector-file"], ["x/a", "brand-new"], ["x/b", "note"]] as const) await page(s, slug, type);
    await s.engine().query(`UPDATE pages SET type = '' WHERE slug = 'x/b'`);
    const counted = groupNumbers({ types: await countPagesByType(s, {}) });
    expect(counted.map((g) => [g.title, g.pages])).toEqual([["Files", 1], ["Emails", 3], ["Meetings", 4], ["Calendar", 1], ["Chats", 1], ["Notes and the rest", 5]]);
  }));

  it("keeps a day without a time that day, and pages through such days", async () => withBrain(async (s) => {
    await page(s, "meetings/a", "meeting", { date: "2026-10-10" });
    await page(s, "meetings/b", "meeting", { date: "2026-10-10" });
    await page(s, "meetings/2026-10-09-c", "meeting");
    await page(s, "meetings/d", "meeting", { date: "2026-10-08T23:30:00Z" });
    const found: [string, string][] = [];
    let cursor: string | undefined;
    do {
      const r = await listPagesPage(s, { kind: "meeting", limit: 1, ...(cursor ? { cursor } : {}) });
      found.push(...r.pages.map((p) => [p.slug, p.held_at!] as [string, string]));
      cursor = r.next_cursor ?? undefined;
    } while (cursor);
    expect(found.slice(0, 3)).toEqual([["meetings/a", "2026-10-10"], ["meetings/b", "2026-10-10"], ["meetings/2026-10-09-c", "2026-10-09"]]);
    expect(new Date(found[3]![1]).toISOString()).toBe("2026-10-08T23:30:00.000Z");
  }));

  it("gives a recording one day, in the list and for its promises, whenever it was edited", async () => withBrain(async (s) => {
    const e = s.engine();
    // Recorded on the 10th, brought in on the 15th, edited in VoiceNotes in November.
    await page(s, "voicenotes/2026-10-10-old", "note", { voicenotes_event_at: "2026-11-05T09:00:00Z" });
    await e.query(`UPDATE pages SET created_at = '2026-10-15T10:00:00Z' WHERE slug = 'voicenotes/2026-10-10-old'`);
    const [listed] = await listPages(s, { kind: "meeting" });
    const { rows } = await e.query<{ day: string }>(`SELECT left((${conversationDateSql("p")})::text, 10) AS day FROM pages p`);
    expect([listed!.held_at!.slice(0, 10), rows[0]!.day]).toEqual(["2026-10-10", "2026-10-10"]);
  }));

  it("lists what one service recorded, through the pages of a long list too", async () => withBrain(async (s) => {
    await fill(s);
    await page(s, "meeting/fireflies/z", "connector-meeting", { connector: "fireflies", occurred_at: "2026-11-19T12:00:00Z" }, "calls");
    const by = async (recorded_by: string, limit = 50) => {
      const slugs: string[] = [];
      let cursor: string | undefined;
      do {
        const r = await dispatchTool(s, { name: "page_list", arguments: { recorded_by, limit, include_body: false, ...(cursor ? { cursor } : {}) } });
        expect(r.isError).toBeFalsy();
        const data = JSON.parse(r.content[0]!.text) as { pages: PageRow[]; next_cursor?: string | null };
        slugs.push(...data.pages.map((p) => p.slug));
        cursor = data.next_cursor ?? undefined;
      } while (cursor);
      return slugs;
    };
    expect(await by("voicenotes", 1)).toEqual(["voicenotes/2026-11-21-b", "voicenotes/2026-11-20-a"]);
    expect(await by("teams_transcripts")).toEqual(["meeting/teams/x"]);
    expect(await by("fireflies")).toEqual(["meeting/fireflies/z"]);
    expect(await by("hand")).toEqual(["meetings/2026-10-01-plan"]);
    expect((await dispatchTool(s, { name: "page_list", arguments: { recorded_by: "zoom" } })).isError).toBe(true);
  }));

  it("finds meetings only, and everything else only, in search", async () => withBrain(async (s) => {
    for (const [slug, type] of [["voicenotes/2026-11-20-a", "note"], ["meetings/m", "meeting"], ["notes/n", "note"]] as const) {
      await page(s, slug, type, {}, "vault", `# ${slug}\n\nThe zephyrine budget was agreed.`);
      await mirrorPage(s, { slug, title: slug, markdown_body: "The zephyrine budget was agreed.", source_id: "vault" }, { embedFn, remote: false });
    }
    const hits = async (kind?: "meeting" | "other") => [...new Set((await hybridSearch(s, "zephyrine budget", { k: 10, embedQuery: deterministicEmbedQuery, noExpansion: true, rerank: false, ...(kind ? { kind } : {}) }))
      .map((h) => ["voicenotes/2026-11-20-a", "meetings/m", "notes/n"].find((slug) => h.sourcePath.includes(slug))))].sort();
    expect(await hits()).toEqual(["meetings/m", "notes/n", "voicenotes/2026-11-20-a"]);
    expect(await hits("meeting")).toEqual(["meetings/m", "voicenotes/2026-11-20-a"]);
    expect(await hits("other")).toEqual(["notes/n"]);
  }));

  it("finds the later parts of a long transcript among the meetings, and counts the call once", async () => withBrain(async (s) => {
    const slug = "meeting/teams/long";
    for (const [at, text] of [[slug, "Opening words."], [`${slug}/part-002`, "The zephyrine budget was agreed."]] as const) {
      await page(s, at, "connector-meeting", { connector: "teams_transcripts", occurred_at: "2026-12-20T10:00:00Z", ...(at === slug ? {} : { part_of: slug, part: 2 }) }, "calls", text);
      await mirrorPage(s, { slug: at, title: "Call", markdown_body: text, source_id: "calls" }, { embedFn, remote: false });
    }
    const hits = async (kind: "meeting" | "other") => (await hybridSearch(s, "zephyrine budget", { k: 10, embedQuery: deterministicEmbedQuery, noExpansion: true, rerank: false, kind })).map((h) => h.sourcePath);
    expect((await hits("meeting")).some((p) => p.endsWith("/part-002"))).toBe(true);
    expect(await hits("other")).toEqual([]);
    expect((await listPages(s, { kind: "meeting" })).map((p) => p.slug)).toEqual([slug]);
    expect((await countPagesByType(s, {})).find((c) => c.type === "meeting")?.pages).toBe(1);
  }));

  it("shows only facts taken from meetings when asked for meetings", async () => withBrain(async (s) => {
    const e = s.engine();
    await page(s, "meetings/m", "meeting");
    await page(s, "meeting/teams/x", "connector-meeting", { connector: "teams_transcripts" }, "calls");
    await page(s, "meeting/teams/x/part-002", "connector-meeting", { connector: "teams_transcripts", part_of: "meeting/teams/x" }, "calls");
    const fact = async (text: string, source_slug: string | undefined, source_id = "vault") => {
      await addFact(s, { entity_slug: "topics/zephyrine", fact: `zephyrine budget ${text}`, source_id, source_slug });
    };
    await fact("from a call", "meeting/teams/x/part-002", "calls");
    await fact("from a meeting", "meetings/m");
    // Newer, and more than the block shows: they would fill it if they were left out only afterwards.
    for (let i = 0; i < 15; i++) {
      await page(s, `notes/n${i}`, "note");
      await fact(`from note ${i}`, `notes/n${i}`);
    }
    await fact("told by hand", undefined);
    const facts = async (args: Record<string, unknown>) => {
      const r = await dispatchTool(s, { name: "query", arguments: { q: "zephyrine budget", ...args } }, { embedQuery: deterministicEmbedQuery });
      expect(r.isError).toBeFalsy();
      return (JSON.parse(r.content[0]!.text).facts as { fact: string }[]).map((f) => f.fact.replace(/^.*zephyrine budget /s, "").split("\n")[0]).sort();
    };
    expect(await facts({ kind: "meeting" })).toEqual(["from a call", "from a meeting"]);
    expect(await facts({ kind: "meeting", refine: "zephyrine" })).toEqual(["from a call", "from a meeting"]);
    expect(await facts({ kind: "other" })).toContain("told by hand");
    expect((await facts({ kind: "other" })).filter((f) => f === "from a call" || f === "from a meeting")).toEqual([]);
    expect((await e.query(`SELECT 1 FROM entity_facts`)).rows).toHaveLength(18);
  }));

  it("opens no meeting to a reader who could not read its page", async () => withBrain(async (s) => {
    const e = s.engine();
    await fill(s);
    const auth: AuthInfo = { token: "t", clientId: "c", scopes: ["read"], sourceId: "calls", allowedSources: ["calls"], isPublic: false };
    const r = await dispatchTool(s, { name: "page_list", arguments: { kind: "meeting", include_body: false } }, { authInfo: auth });
    expect(JSON.parse(r.content[0]!.text).pages.map((p: PageRow) => [p.slug, p.recorded_by])).toEqual([["meeting/teams/x", "teams_transcripts"]]);
    const bad = await dispatchTool(s, { name: "page_list", arguments: { kind: "memo" } }, { authInfo: auth });
    expect(bad.isError).toBe(true);
  }));

  it("never ages out a VoiceNotes recording with a connector's meetings", async () => withBrain(async (s) => {
    const old = renderMeeting({ service: "fireflies", accountLabel: ME }, {
      id: "old-1", title: "Old call", start: "2025-01-01T10:00:00.000Z", end: null, participants: [], summary: null, actionItems: [],
      sentences: [{ speaker: "Me", text: "Hello." }],
    } as never);
    await putPage(s, { slug: old.slug, type: old.type, allowAdHocType: true, title: old.title, markdown_body: old.body, compiled_truth: old.truth, source_id: "calls", written_by: "connector-fireflies" });
    await page(s, "voicenotes/2025-01-01-old", "note", { voicenotes_event_at: "2025-01-01T09:00:00Z", last_activity_at: "2025-01-01T09:00:00Z" }, "calls");
    await s.engine().query(`UPDATE pages SET created_at = '2025-01-01', updated_at = '2025-01-01' WHERE slug LIKE 'voicenotes/%'`);
    const swept = await sweepRetention(s, { sourceId: "calls", accountRef: accountRef(ME, "fireflies") },
      { accountId: "0a0b0c0d-1e2f-4a3b-8c4d-5e6f7a8b9c0d", kinds: ["meeting"], env: {}, now: () => Date.parse("2026-12-30T00:00:00Z") });
    expect(swept.deleted).toEqual([old.slug]);
    expect((await listPages(s, { kind: "meeting" })).map((p) => p.slug)).toEqual(["voicenotes/2025-01-01-old"]);
  }));

  type Over = { due?: string; who?: string | null; type?: string };
  /** An open promise read out of meeting `slug`, `key` its summary. */
  const addLoop = async (e: Engine, key: string, slug: string, quote: string, over: Over = {}): Promise<number> => (await e.query<{ id: number }>(
    `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, thread_ref, page_slug, counterparty_label, summary, evidence, due_at, opened_at, last_activity_at)
     VALUES ($1, $2, $3, 'llm_extract', 'meeting', left(md5($4), 16), $4, $5, $2, $6::text::jsonb, $7::timestamptz, now(), now()) RETURNING id`,
    [slug.startsWith("voicenotes/") ? "vault" : "calls", key, over.type ?? "commitment_owed_by_me", slug, over.who === undefined ? "Anna" : over.who, JSON.stringify([{ page_slug: slug, quote }]), over.due ?? null])).rows[0]!.id;

  it("shows a promise two recordings of one meeting hold once, and loses none", async () => withBrain(async (s) => {
    const e = s.engine();
    await page(s, "voicenotes/2026-12-20-a", "note", { voicenotes_event_at: "2026-12-20T11:05:00Z" });
    await page(s, "meeting/teams/x", "connector-meeting", { connector: "teams_transcripts", occurred_at: "2026-12-20T10:00:00Z", last_activity_at: "2026-12-20T10:50:00Z" }, "calls");
    await page(s, "meeting/teams/later", "connector-meeting", { connector: "teams_transcripts", occurred_at: "2026-12-22T10:00:00Z" }, "calls");
    const loop = (key: string, slug: string, quote: string, over?: Over) => addLoop(e, key, slug, quote, over);
    const VN = "voicenotes/2026-12-20-a", TEAMS = "meeting/teams/x";
    const kept = await loop("kept", VN, "I'll send the offer for 40 seats to Anna on Friday.");
    await loop("same recording", VN, "I will send the offer for 40 seats to Anna on Friday");
    await loop("repeat", TEAMS, "I will send the offer for 40 seats to Anna on Friday");
    await loop("other number", TEAMS, "I will send the offer for 50 seats to Anna on Friday");
    await loop("other thing", TEAMS, "I will send the contract for 40 seats to Anna on Friday");
    await loop("other name", TEAMS, "I will send the offer for 40 seats to Anna on Friday.", { who: "Bernd" });
    await loop("other date", TEAMS, "I will send the offer for 40 seats to Anna on Friday!", { due: "2026-12-26" });
    await loop("other kind", TEAMS, "I will send the offer for 40 seats to Anna on Friday?", { type: "decision_pending" });
    await loop("other meeting", "meeting/teams/later", "I will send the offer for 40 seats to Anna on Friday");
    await loop("less said", TEAMS, "I will send the offer to Anna");
    await loop("more said", TEAMS, "I will send the offer for 40 seats and the invoice to Anna on Friday");
    await loop("no name", TEAMS, "I will send the offer for 40 seats to Anna on Friday", { who: null });
    await loop("dollars", VN, "I will give Anna $100 of the budget");
    await loop("percent", TEAMS, "I will give Anna 100% of the budget");
    const all = ["dollars", "kept", "less said", "more said", "no name", "other date", "other kind", "other meeting", "other name", "other number", "other thing", "percent", "repeat", "same recording"];
    const without = (...keys: string[]) => all.filter((k) => !keys.includes(k));
    const listed = async (scope?: string[], remote = false) => (await listLoops(e, scope, { limit: 100, remote })).map((l) => l.summary).sort();
    const digest = async () => (await digestLoops(e, undefined, { cap: 50, remindWindows: [] })).map((l) => l.summary).sort();
    expect(await listed()).toEqual(without("repeat"));
    // The digest carries no promise of the person's own that has neither a name nor a date.
    expect(await digest()).toEqual(without("no name", "repeat"));
    // A reader without the first recording sees the promise of the other.
    expect(await listed(["calls"])).toEqual(without("dollars", "kept", "same recording"));
    // Done in one, it does not come back from the other; closed by age, or its page deleted, it does.
    await e.query(`UPDATE open_loops SET status = 'done', closed_by = 'owner_done', closed_at = now() WHERE id = $1`, [kept]);
    await e.query(`UPDATE open_loops SET status = 'stale', closed_by = 'staleness', closed_at = now() WHERE dedup_key = 'same recording'`);
    expect(await listed()).toEqual(without("kept", "same recording", "repeat"));
    await e.query(`UPDATE open_loops SET status = 'stale', closed_by = 'staleness', closed_at = now() WHERE id = $1`, [kept]);
    expect(await listed()).toEqual(without("kept", "same recording"));
    await e.query(`UPDATE open_loops SET status = 'open', closed_by = NULL, closed_at = NULL WHERE id = $1`, [kept]);
    expect(await listed()).toEqual(without("same recording", "repeat"));
    await e.query(`UPDATE pages SET deleted_at = now() WHERE slug = $1`, [VN]);
    expect(await listed()).toEqual(without("dollars", "kept", "same recording"));
    // What the person kept is always there.
    await e.query(`UPDATE pages SET deleted_at = NULL WHERE slug = $1`, [VN]);
    // A recording drawn from a source closed to everybody but the owner hides nothing from the others.
    await registerSource(e, { id: "closed", kind: "vault", pathPrefix: "/closed" });
    await setSourceOwnerOnly(e, "closed", true);
    await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', $1, 'closed')`, [VN]);
    expect(await listed()).not.toContain("repeat");
    expect(await listed(undefined, true)).toContain("repeat");
    await e.query(`UPDATE open_loops SET kept_at = now() WHERE dedup_key = 'repeat'`);
    expect(await listed()).toEqual(without("same recording"));
  }));

  it("takes two promises for one only when every short word says the same", async () => withBrain(async (s) => {
    const e = s.engine();
    await page(s, "meeting/teams/x", "connector-meeting", { connector: "teams_transcripts", occurred_at: "2026-12-20T10:00:00Z", last_activity_at: "2026-12-20T11:00:00Z" }, "calls");
    await page(s, "meeting/fireflies/x", "connector-meeting", { connector: "fireflies", occurred_at: "2026-12-20T10:01:00Z", last_activity_at: "2026-12-20T11:00:00Z" }, "calls");
    const pairs: [string, string, string, boolean][] = [
      ["contraction", "I'll send the first draft to Anna", "I will send the first draft to Anna.", true],
      ["curly, start of a sentence", "We’ll book the big room", "we will book the big room", true],
      ["initials", "I will send the UK report to Anna on Friday", "I will send the US report to Anna on Friday", false],
      ["no", "There is no contract to send this week", "There is a contract to send this week", false],
      ["amount", "I will pay 5 k for the stand", "I will pay 5 m for the stand", false],
      ["name", "I will ask Will for the slides", "I'll ask for the slides", false],
      ["too little said", "I'll do it", "I will do it", false],
      ["minus", "I will update the forecast to -5%", "I will update the forecast to 5%", false],
      ["minus and a currency", "I will book the line as –$500", "I will book the line as $500", false],
      ["decimal", "I will order 1.5 tons of sand", "I will order 1 5 tons of sand", false],
      ["thousands", "I will transfer 1,500 to Anna", "I will transfer 1.500 to Anna", false],
      ["commas between words", "I will call Anna, Bert and Cora, tomorrow", "I will call Anna Bert and Cora tomorrow.", true],
      ["a comma before a number", "I will buy 3 pens, 2 books and 5 files", "I will buy 3 pens 2 books and 5 files", true],
      ["a colon before a number", "I will order the chairs: 12 blue", "I will order the chairs 12 blue", true],
      ["a full stop before a number", "I will order the desks. 12 of them", "I will order the desks 12 of them", true],
      ["point", "I will order 2.5 tons of gravel", "I will order 25 tons of gravel", false],
      ["point without a nought", "I will order .5 tons of salt", "I will order 5 tons of salt", false],
      ["time of day", "I will call Bert at 10:30", "I will call Bert at 1030", false],
      ["two letters, not a contraction", "I will send the LL report to Anna", "I will send the will report to Anna", false],
    ];
    for (const [key, a, b] of pairs) {
      await addLoop(e, `${key} 1`, "meeting/teams/x", a);
      await addLoop(e, `${key} 2`, "meeting/fireflies/x", b);
    }
    const want = pairs.flatMap(([key, , , once]) => (once ? [`${key} 1`] : [`${key} 1`, `${key} 2`])).sort();
    expect((await listLoops(e, undefined, { limit: 100 })).map((l) => l.summary).sort()).toEqual(want);
    // Done for one, the other is still asked for.
    await e.query(`UPDATE open_loops SET status = 'done', closed_by = 'owner_done', closed_at = now() WHERE summary = 'initials 1'`);
    expect((await listLoops(e, undefined, { limit: 100 })).map((l) => l.summary)).toContain("initials 2");
  }));

  it("takes two recordings for one call only when their known times overlap", async () => withBrain(async (s) => {
    const e = s.engine();
    const call = async (slug: string, connector: string, from: string, to?: string) => {
      await page(s, slug, "connector-meeting", { connector, occurred_at: `2026-12-20T${from}Z`, last_activity_at: `2026-12-20T${to ?? from}Z` }, "calls");
      return slug;
    };
    const note = async (slug: string, at: string) => {
      await page(s, `voicenotes/${slug}`, "note", { voicenotes_event_at: `2026-12-20T${at}Z` });
      return `voicenotes/${slug}`;
    };
    // Brought in days later: the day in its address is all that is known of when it was made.
    const day = async (slug: string) => {
      await page(s, `voicenotes/${slug}`, "note", { voicenotes_event_at: "2026-12-23T11:00:00Z" });
      return `voicenotes/${slug}`;
    };
    const cases: [string, string, string, boolean][] = [
      ["same call", await call("meeting/teams/a", "teams_transcripts", "09:00:00", "09:30:00"), await call("meeting/fireflies/a", "fireflies", "09:02:00", "09:31:00"), true],
      ["half of the short one", await call("meeting/teams/b", "teams_transcripts", "09:00:00", "10:00:00"), await call("meeting/fireflies/b", "fireflies", "09:55:00", "10:05:00"), true],
      ["less than half", await call("meeting/teams/c", "teams_transcripts", "09:00:00", "10:00:00"), await call("meeting/fireflies/c", "fireflies", "09:56:00", "10:06:00"), false],
      ["back to back", await call("meeting/teams/d", "teams_transcripts", "09:00:00", "09:30:00"), await call("meeting/fireflies/d", "fireflies", "09:30:00", "10:00:00"), false],
      ["later that morning", await call("meeting/teams/e", "teams_transcripts", "09:00:00", "09:15:00"), await call("meeting/fireflies/e", "fireflies", "11:00:00", "11:15:00"), false],
      ["no end", await call("meeting/teams/f", "teams_transcripts", "09:00:00"), await call("meeting/fireflies/f", "fireflies", "09:00:00", "09:30:00"), false],
      ["a recording during the call", await call("meeting/teams/g", "teams_transcripts", "09:00:00", "09:30:00"), await note("g", "09:00:00"), true],
      ["a recording sent after it", await note("h", "10:00:00"), await call("meeting/teams/h", "teams_transcripts", "09:00:00", "09:30:00"), true],
      ["a recording sent too late", await note("i", "10:00:01"), await call("meeting/teams/i", "teams_transcripts", "09:00:00", "09:30:00"), false],
      ["a recording before it", await call("meeting/teams/j", "teams_transcripts", "09:00:00", "09:30:00"), await note("j", "08:59:59"), false],
      ["a recording of which only the day is known", await call("meeting/teams/l", "teams_transcripts", "00:00:00", "00:30:00"), await day("2026-12-20-l"), false],
      ["a recording and no end", await call("meeting/teams/k", "teams_transcripts", "09:00:00"), await note("k", "09:00:00"), false],
    ];
    for (const [key, a, b] of cases) {
      // One promise per case, so that only the two calls of a case are compared.
      await addLoop(e, `${key} 1`, a, `I will send the draft about ${key}`);
      await addLoop(e, `${key} 2`, b, `I will send the draft about ${key}`);
    }
    const want = cases.flatMap(([key, , , once]) => (once ? [`${key} 1`] : [`${key} 1`, `${key} 2`])).sort();
    expect((await listLoops(e, undefined, { limit: 100 })).map((l) => l.summary).sort()).toEqual(want);
    expect((await digestLoops(e, undefined, { cap: 50, remindWindows: [] })).map((l) => l.summary).sort()).toEqual(want);
  }));

  it("shows a promise of two separate calls for both, whichever recording came in first", async () => withBrain(async (s) => {
    const e = s.engine();
    // The second call overlaps the first and the third, which have no minute in common: it may be either of them.
    const calls = { a: ["teams_transcripts", "10:00", "11:00"], b: ["fireflies", "10:30", "11:30"], c: ["teams_transcripts", "11:00", "12:00"] } as const;
    const orders = ["abc", "acb", "bac", "bca", "cab", "cba"];
    for (const order of orders) for (const key of order) {
      const slug = `meeting/${order}/${key}`, [connector, from, to] = calls[key as keyof typeof calls];
      await page(s, slug, "connector-meeting", { connector, occurred_at: `2026-12-20T${from}:00Z`, last_activity_at: `2026-12-20T${to}:00Z` }, "calls");
      await addLoop(e, `${order} ${key}`, slug, `I will send the draft ${order} to Anna`);
    }
    // Two recordings of the first call and two of its lines: one call, whatever came first.
    for (const [key, connector] of [["1", "fireflies"], ["2", "teams_transcripts"]] as const) {
      await page(s, `meeting/one/${key}`, "connector-meeting", { connector, occurred_at: "2026-12-20T10:00:00Z", last_activity_at: "2026-12-20T11:00:00Z" }, "calls");
      await addLoop(e, `one ${key}`, `meeting/one/${key}`, "I will send the minutes to Anna");
    }
    await addLoop(e, "one 2 again", "meeting/one/2", "I will send the minutes to Anna.");
    const listed = async (order: string) => (await listLoops(e, undefined, { limit: 100 })).map((l) => l.summary).filter((k) => k.startsWith(`${order} `)).map((k) => k.slice(order.length + 1)).sort();
    expect(await listed("one")).toEqual(["1"]);
    for (const order of orders) expect([order, (await listed(order)).filter((k) => k !== "b")]).toEqual([order, ["a", "c"]]);
    // Done in the middle one, it is still asked for in both calls it could have been.
    await e.query(`UPDATE open_loops SET status = 'done', closed_by = 'owner_done', closed_at = now() WHERE summary LIKE '% b'`);
    for (const order of orders) expect([order, await listed(order)]).toEqual([order, ["a", "c"]]);
  }));

  it("knows when a recording was made after somebody saved its page", async () => withBrain(async (s) => {
    const e = s.engine();
    await page(s, "meeting/teams/x", "connector-meeting", { connector: "teams_transcripts", occurred_at: "2026-11-01T08:20:00Z", last_activity_at: "2026-11-01T09:00:00Z" }, "calls");
    await page(s, "voicenotes/2026-11-01-a", "note", { voicenotes_first_at: "2026-11-01T09:00:00.000Z", voicenotes_event_at: "2026-11-01T09:00:00.000Z" });
    await addLoop(e, "teams", "meeting/teams/x", "I will send the draft to Anna");
    await addLoop(e, "voicenotes", "voicenotes/2026-11-01-a", "I will send the draft to Anna");
    const listed = async () => (await listLoops(e, undefined, { limit: 100 })).map((l) => l.summary);
    expect(await listed()).toEqual(["teams"]);
    await putPage(s, { slug: "voicenotes/2026-11-01-a", markdown_body: "# a\n\nbody\n\nmy line", source_id: "vault" });
    expect(await listed()).toEqual(["teams"]);
    expect((await listPages(s, { kind: "meeting" })).find((m) => m.slug === "voicenotes/2026-11-01-a")).toMatchObject({ held_at: expect.stringContaining("09:00:00") });
  }));

  it("takes a later part of a transcript for a meeting only while its first page is there", async () => withBrain(async (s) => {
    const parent = "meeting/teams/long";
    const text = "The zephyrine budget was agreed.";
    await page(s, `${parent}/part-002`, "connector-meeting", { connector: "teams_transcripts", part_of: parent, part: 2 }, "calls", text);
    await mirrorPage(s, { slug: `${parent}/part-002`, title: "Call", markdown_body: text, source_id: "calls" }, { embedFn, remote: false });
    await addFact(s, { entity_slug: "topics/zephyrine", fact: "zephyrine budget agreed", source_id: "calls", source_slug: `${parent}/part-002` });
    const found = async () => {
      const words = await hybridSearch(s, "zephyrine budget", { k: 10, embedQuery: deterministicEmbedQuery, noExpansion: true, rerank: false, kind: "meeting" });
      const r = await dispatchTool(s, { name: "query", arguments: { q: "zephyrine budget", kind: "meeting" } }, { embedQuery: deterministicEmbedQuery });
      return [words.length > 0, JSON.parse(r.content[0]!.text).facts.length > 0];
    };
    expect(await found()).toEqual([false, false]);
    // One of that address in another source is another meeting.
    await registerSource(s.engine(), { id: "other", kind: "meeting", pathPrefix: "/other" });
    await page(s, parent, "connector-meeting", { connector: "teams_transcripts" }, "calls");
    expect(await found()).toEqual([true, true]);
    await s.engine().query(`UPDATE pages SET source_id = 'other' WHERE slug = $1`, [parent]);
    expect(await found()).toEqual([false, false]);
    await s.engine().query(`UPDATE pages SET source_id = 'calls' WHERE slug = $1`, [parent]);
    await deletePage(s, parent, "ops", "calls");
    expect(await found()).toEqual([false, false]);
    await restorePage(s, parent, "ops", "calls");
    expect(await found()).toEqual([true, true]);
  }));

  it("says nothing of a first page the reader may not open", async () => withBrain(async (s) => {
    const BY = { actor: "ops", via: "cli" } as const;
    const e = s.engine();
    const text = "The zephyrine budget was agreed.";
    await page(s, "closed/long", "connector-meeting", { connector: "teams_transcripts" }, "calls");
    await page(s, "open/long/part-002", "connector-meeting", { connector: "teams_transcripts", part_of: "closed/long", part: 2 }, "calls", text);
    await mirrorPage(s, { slug: "open/long/part-002", title: "Call", markdown_body: text, source_id: "calls" }, { embedFn, remote: false });
    for (const id of ["alice", "bob"]) await seedMember(e, id);
    await addRule(e, { source: "calls", prefix: "closed/", readers: ["alice"] }, BY);
    await setFolderRulesEnabled(e, true, BY, { MEMRAIN_INTERNAL_TOKEN: "internal" });
    const found = async (member: string, kind?: "meeting" | "other") => runWithIsolation(null, await resolveFolderAccess(e, { member, owner: false }), async () =>
      (await hybridSearch(s, "zephyrine budget", { k: 10, embedQuery: deterministicEmbedQuery, noExpansion: true, rerank: false, sourceIds: ["calls"], ...(kind ? { kind } : {}) })).length > 0);
    // Both read the part itself; that it belongs to a meeting only the reader of its first page is told.
    expect([await found("alice"), await found("bob")]).toEqual([true, true]);
    expect([await found("alice", "meeting"), await found("alice", "other")]).toEqual([true, false]);
    expect([await found("bob", "meeting"), await found("bob", "other")]).toEqual([false, true]);
  }));
});

describe("what the owner calls a kind of page", () => {
  it("takes the place of the usual name everywhere a page is named, until the next numbers", () => {
    learnNames({ contract: ["Deal", "Deals"], meeting: ["Visit", "Visits"] });
    expect([typeName("contract"), typeNames("contract"), typeName("person"), pageName({ type: "note", slug: "voicenotes/x" })]).toEqual(["Deal", "Deals", "Person", "Visit"]);
    learnNames(undefined);
    expect([typeNames("contract"), pageName({ type: "meeting", slug: "x" })]).toEqual(["Contracts", "Meeting"]);
  });
});

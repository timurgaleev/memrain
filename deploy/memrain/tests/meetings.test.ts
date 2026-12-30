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
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { countPagesByType, listPages, listPagesPage, putPage, type PageRow } from "../src/core/pages.ts";
import { hybridSearch } from "../src/core/search/hybrid.ts";
import { mirrorPage } from "../src/core/page-index.ts";
import { sweepRetention } from "../src/core/connectors/retention.ts";
import { accountRef } from "../src/core/connectors/model.ts";
import { renderMeeting } from "../src/core/connectors/render.ts";
import { digestLoops, listLoops } from "../src/core/loops/store.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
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

  it("shows a promise two recordings of one meeting hold once, and loses none", async () => withBrain(async (s) => {
    const e = s.engine();
    await page(s, "voicenotes/2026-12-20-a", "note", { voicenotes_event_at: "2026-12-20T11:05:00Z" });
    await page(s, "meeting/teams/x", "connector-meeting", { connector: "teams_transcripts", occurred_at: "2026-12-20T10:00:00Z" }, "calls");
    await page(s, "meeting/teams/later", "connector-meeting", { connector: "teams_transcripts", occurred_at: "2026-12-22T10:00:00Z" }, "calls");
    const loop = async (key: string, slug: string, quote: string, over: { due?: string; who?: string | null; type?: string } = {}) => (await e.query<{ id: number }>(
      `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, thread_ref, page_slug, counterparty_label, summary, evidence, due_at, opened_at, last_activity_at)
       VALUES ($1, $2, $3, 'llm_extract', 'meeting', left(md5($4), 16), $4, $5, $2, $6::text::jsonb, $7::timestamptz, now(), now()) RETURNING id`,
      [slug.startsWith("voicenotes/") ? "vault" : "calls", key, over.type ?? "commitment_owed_by_me", slug, over.who === undefined ? "Anna" : over.who, JSON.stringify([{ page_slug: slug, quote }]), over.due ?? null])).rows[0]!.id;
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
});

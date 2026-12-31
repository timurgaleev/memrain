/**
 * The page of open promises in the admin (core/loops/promises.ts, http/promises.ts).
 * Value: protects=every open promise being reachable and answered from the list;
 * fails_when=a promise is in no section or in two, one on a deleted page is listed or
 * changed, paging skips or repeats one, a filter goes by another zone's day, or a click is lost or done twice.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { listPromises } from "../src/core/loops/promises.ts";
import { closeLoop } from "../src/core/loops/store.ts";
import { actorFor, applyLoopAction } from "../src/core/telegram/actions.ts";
import { addDays, localDateTime, localDayStart } from "../src/core/daemons/cron.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";

setDefaultTimeout(120_000);

const HOST = "https://brain.example.test";
/** Far from UTC, so a day counted in another zone is another day for most of it. */
const ZONE = "Pacific/Kiritimati";
type Item = { id: number; name: string | null; what: string; since: string; due: string | null; late: boolean; kind: string; page: string | null; source_url: string | null };
type List = { items: Item[]; next_cursor: string | null };
type Loop = { type?: string; detector?: string; kind?: string; summary?: string; label?: string | null; due?: string | null; openedAt?: string; activeAt?: string; slug?: string; set?: string };

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`open promises (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  let n = 0;
  const savedZone = process.env["MEMRAIN_DIGEST_TIMEZONE"];
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const today = () => localDateTime(new Date(), ZONE).date;

  const loop = async (source: string, o: Loop = {}): Promise<number> => {
    const slug = o.slug ?? `mail/p${++n}`;
    await putPage(db.storage, { slug, markdown_body: "x", title: "x", source_id: source, written_by: "connector-mail" });
    const r = await e.query<{ id: number }>(
      `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, counterparty_label, due_at, opened_at, last_activity_at)
       VALUES ($1, $2, $3, $4, $5, $2, $6, $7, $8::text::timestamptz, $9::text::timestamptz, $10::text::timestamptz) RETURNING id`,
      [source, slug, o.type ?? "commitment_owed_by_me", o.detector ?? "llm_extract", o.kind ?? "mail", o.summary ?? `Promise ${slug}`, o.label ?? null, o.due ?? null, o.openedAt ?? ago(1), o.activeAt ?? ago(1)]);
    const id = Number(r.rows[0]!.id);
    if (o.set) await e.query(`UPDATE open_loops SET ${o.set} WHERE id = $1`, [id]);
    return id;
  };
  const send = (body?: unknown) => (body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
  const admin = async (path: string, body?: unknown) => {
    const r = new Request(`${HOST}/admin/api/loops/promises${path}`, { ...send(body), headers: { origin: HOST } });
    return (await handleAdminApi(r, new URL(r.url), { storage: db.storage, requireAdmin: () => true }))!;
  };
  const list = async (query: string): Promise<Item[]> => {
    const out: Item[] = [];
    let cursor: string | null = null;
    do {
      const path: string = `?${query}${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`;
      const res = await admin(path);
      expect(res.status).toBe(200);
      const page = await res.json() as List;
      if (cursor !== null) expect(page.items.length).toBeGreaterThan(0);
      out.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor !== null && out.length < 2000);
    return out;
  };
  const ids = async (query: string) => (await list(query)).map((i) => i.id);
  const answers = new Map<number, unknown>();
  const act = async (body: unknown) => {
    const res = await admin("/act", body);
    const answer = { status: res.status, body: await res.json() as Record<string, unknown> };
    if (res.status === 200) answers.set((body as { id: number }).id, answer.body.answer);
    return answer;
  };
  /** The Undo a page offers beside the answer it last heard of. */
  const undo = (id: number) => act({ id, action: "reopen", answer: answers.get(id) });
  const row = async (id: number) => (await e.query<{ status: string; closed_by: string | null; back: string | null }>(
    `SELECT status, closed_by, to_char(snoozed_until AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS back FROM open_loops WHERE id = $1`, [id])).rows[0]!;
  const clear = () => e.query(`DELETE FROM open_loops`);

  beforeAll(async () => {
    process.env["MEMRAIN_DIGEST_TIMEZONE"] = ZONE;
    db = await open();
    e = db.storage.engine();
    await registerSource(e, { id: "work", kind: "vault", pathPrefix: "/work" });
  });
  afterAll(async () => {
    await db.close();
    if (savedZone === undefined) delete process.env["MEMRAIN_DIGEST_TIMEZONE"];
    else process.env["MEMRAIN_DIGEST_TIMEZONE"] = savedZone;
  });

  // The digest leaves some of these out for want of room or of a name; this page is where they are found.
  it("shows every open promise in one section, to its own person alone", async () => {
    const owe = await loop("work", { label: "Mira Voss <mira@example.test>", summary: "Send mira@example.test the offer", due: `${addDays(today(), 3)}T00:00:00Z` });
    const nameless = await loop("work");
    const owed = await loop("work", { type: "commitment_owed_to_me", label: "Mira Voss", activeAt: ago(3), openedAt: ago(1), kind: "meeting" });
    const waiting = [
      await loop("work", { type: "unanswered_inbound", detector: "deterministic", label: "Cora Lind <cora@example.test>", summary: `Reply owed: Cora Lind <cora@example.test>: "Venue"`, openedAt: ago(5) }),
      await loop("work", { type: "decision_pending", openedAt: ago(4) }), await loop("work", { type: "rsvp_owed", detector: "deterministic", openedAt: ago(3) }),
    ];
    const ask = [await loop("work", { activeAt: ago(12), label: "Mira Voss" }), await loop("work", { activeAt: ago(10), set: "asked_at = now()" })];
    // Not a promise, closed, and put off.
    await loop("work", { type: "unanswered_outbound", detector: "deterministic" });
    await loop("work", { set: "status = 'done', closed_at = now(), closed_by = 'owner_done'" });
    await loop("work", { set: "kept_at = now(), snoozed_until = now() + interval '3 days'" });
    expect(await ids("section=owe")).toEqual([owe, nameless]);
    expect(await ids("section=owed")).toEqual([owed]);
    expect(await ids("section=waiting")).toEqual(waiting);
    expect(await ids("section=ask")).toEqual(ask);
    const [first] = await list("section=owe");
    expect(first).toMatchObject({ name: "Mira Voss", what: "Send the offer", late: false, due: addDays(today(), 3), kind: "mail", page: expect.stringMatching(/^mail\//), source_url: null });
    expect((await list("section=waiting"))[0]).toMatchObject({ name: "Cora Lind", what: "Venue", due: null });
    expect((await list("section=owed"))[0]!.since).toBe(localDateTime(new Date(ago(3)), ZONE).date);
    for (const bad of ["", "?section=all", "?section=owe&kind=fax", "?section=owe&when=ever", "?section=owe&cursor=1;DROP", `?section=owe&q=${"x".repeat(201)}`]) expect([bad, (await admin(bad)).status]).toEqual([bad, 400]);
    await clear();
  });

  it("pages hundreds of them, equal times and no due date included", async () => {
    const shown: number[] = [];
    // One statement each, so one moment: only the id tells them apart.
    for (const [part, count, due] of [["dated", 105, "now() + interval '2 days 0.000123 seconds'"], ["undated", 130, "NULL"]] as const) {
      const r = await e.query<{ id: number }>(
        `WITH p AS (INSERT INTO pages (slug, type, title, markdown_body, content_hash, compiled_truth, source_id)
                    SELECT 'mail/${part}-' || i, 'note', 'x', 'x', 'h', '{}'::jsonb, 'work' FROM generate_series(1, ${count}) i RETURNING slug)
         INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, due_at, opened_at, last_activity_at)
         SELECT 'work', slug, 'commitment_owed_by_me', 'llm_extract', 'mail', slug, slug, ${due}, now() - interval '1 day 0.000321 seconds', now() FROM p RETURNING id`);
      shown.push(...r.rows.map((x) => Number(x.id)).sort((a, b) => a - b));
    }
    expect(await ids("section=owe")).toEqual(shown);
    expect(((await (await admin("?section=owe")).json()) as List).items).toHaveLength(50);
    await clear();
  });

  it("filters by source, by the reader's own days and by words", async () => {
    const day = (d: number) => `${addDays(today(), d)}T00:00:00Z`;
    // A due date without a time is that day everywhere; one with a time falls on the reader's day.
    const late = await loop("work", { due: day(-1), summary: "Pay 100% of the_rent", kind: "note", activeAt: ago(0.1) });
    const timed = await loop("work", { due: localDayStart(today(), ZONE).toISOString(), detector: "manual", summary: "Call at midnight" });
    const now = await loop("work", { due: day(0), summary: "Book Rosa a table", label: "Rosa Meer" });
    const soon = await loop("work", { due: day(7), kind: "meeting", summary: "Bring the plan" });
    const far = await loop("work", { due: day(8), summary: "Renew the permit" });
    const old = await loop("work", { detector: "manual", openedAt: ago(45), activeAt: ago(45), summary: "Return the ladder" });
    const mid = await loop("work", { detector: "manual", openedAt: ago(20), activeAt: ago(20), summary: "Return the drill" });
    const of = (q: string) => ids(`section=owe&${q}`);
    expect(await of("when=late")).toEqual([late]);
    expect((await of("when=today")).sort((a, b) => a - b)).toEqual([timed, now]);
    expect((await of("when=week")).sort((a, b) => a - b)).toEqual([timed, now, soon]);
    expect(await of("when=undated")).toEqual([old, mid]);
    expect(await of("when=older")).toEqual([old]);
    expect(await of("when=last_30")).not.toContain(old);
    expect(await of("when=last_7")).not.toContain(mid);
    expect(await of("kind=note")).toEqual([late]);
    expect(await of("kind=meeting&when=week")).toEqual([soon]);
    expect(await of("q=return")).toEqual([old, mid]);
    expect(await of("q=ROSA%20book")).toEqual([now]);
    expect(await of("q=100%25")).toEqual([late]);
    expect(await of("q=the_")).toEqual([late]);
    expect(await of("q=permit%20rosa")).toEqual([]);
    expect((await list("section=owe&when=late"))[0]!.late).toBe(true);
    expect((await list("section=owe&when=today")).every((i) => i.due === today() && !i.late)).toBe(true);
    expect(await of("q=renew")).toEqual([far]);
    await clear();
  });

  it("answers one from the list and takes it back, without any digest", async () => {
    const id = await loop("work", { label: "Mira Voss" });
    const done = (await act({ id, action: "done" })).body;
    expect(done).toEqual({ result: "changed", state: "done", back_on: null, answer: expect.any(String) });
    expect([await row(id), await ids("section=owe")]).toEqual([{ status: "done", closed_by: "owner_done", back: null }, []]);
    // The same click again, and another button on a page left open elsewhere: nothing changes twice.
    for (const action of ["done", "not_needed"]) expect((await act({ id, action })).body).toEqual({ ...done, result: "already" });
    expect((await undo(id)).body).toMatchObject({ result: "changed", state: "open", back_on: null });
    expect((await undo(id)).body).toMatchObject({ result: "already", state: "open" });
    expect((await act({ id, action: "not_needed" })).body).toMatchObject({ result: "changed", state: "not_needed" });
    expect((await row(id)).closed_by).toBe("owner_not_needed");
    await undo(id);
    const later = await act({ id, action: "later", days: 14 });
    expect(later.body).toMatchObject({ result: "changed", state: "later" });
    const back = addDays(today(), 14);
    expect([later.body.back_on, (await row(id)).back]).toEqual([back, localDayStart(back, ZONE).toISOString().replace(".000", "")]);
    expect(await ids("section=owe")).toEqual([]);
    expect((await undo(id)).body).toMatchObject({ result: "changed", state: "open" });
    expect(await ids("section=owe")).toEqual([id]);
    for (const bad of [{ id, action: "keep" }, { id, action: "later" }, { id, action: "later", days: 0 }, { id, action: "later", days: 366 }, { action: "done" }, { id: "1", action: "done" }]) expect((await act(bad)).status).toBe(400);
    expect((await row(id)).status).toBe("open");
    expect(Number((await e.query<{ n: number }>(`SELECT count(*) AS n FROM digest_deliveries`)).rows[0]!.n)).toBe(0);
    await clear();
  });

  it("refuses one settled meanwhile, one on a removed page and one that is not there", async () => {
    const settled = await loop("work", { set: "status = 'done', closed_at = now(), closed_by = 'reply'" });
    const mine = await loop("work");
    for (const id of [settled, 99_999_999]) for (const action of ["done", "reopen"]) expect((await act({ id, action })).status).toBe(404);
    const page = (deleted: string) => e.query(`UPDATE pages SET deleted_at = ${deleted} WHERE slug = (SELECT page_slug FROM open_loops WHERE id = $1)`, [mine]);
    await page("now()");
    expect(await ids("section=owe")).toEqual([]);
    // A list loaded before that still has the buttons.
    for (const asked of [{ action: "done" }, { action: "not_needed" }, { action: "later", days: 7 }, { action: "reopen" }]) expect((await act({ id: mine, ...asked })).status).toBe(404);
    expect(await row(mine)).toEqual({ status: "open", closed_by: null, back: null });
    await page("NULL");
    expect((await act({ id: mine, action: "done" })).body).toMatchObject({ result: "changed" });
    await page("now()");
    expect((await act({ id: mine, action: "reopen" })).status).toBe(404);
    expect((await row(mine)).status).toBe("done");
    // One that came from no page has no page that could be deleted.
    const told = await loop("work", { set: "page_slug = NULL" });
    expect((await act({ id: told, action: "done" })).body).toMatchObject({ result: "changed" });
    await clear();
  });

  // Value: the page may go between the look-up and the write; only the write itself can tell.
  it("changes nothing when the page is deleted while the click is on its way", async () => {
    const actor = (await actorFor(e, null))!;
    const id = await loop("work");
    await e.query(`UPDATE pages SET deleted_at = now() WHERE slug = (SELECT page_slug FROM open_loops WHERE id = $1)`, [id]);
    for (const [action, until] of [["done", null], ["not_needed", null], ["keep", null], ["later", new Date(Date.now() + 86_400_000)]] as const) {
      expect(await applyLoopAction(e, actor, action, [id], until)).toEqual({ changed: [], already: [], refused: [id] });
    }
    expect(await closeLoop(e, ["work"], id, "done")).toBeNull();
    expect((await row(id)).status).toBe("open");
    await clear();
  });

  it("keeps the day a promise was put off to when an old list says Later again", async () => {
    const id = await loop("work");
    const first = await act({ id, action: "later", days: 30 });
    const stored = await row(id);
    expect((await act({ id, action: "later", days: 7 })).body).toEqual({ ...first.body, result: "already" });
    expect(await row(id)).toEqual(stored);
    // Another day is a new choice, after Undo.
    await undo(id);
    const second = await act({ id, action: "later", days: 7 });
    expect(second.body).toMatchObject({ result: "changed", state: "later" });
    expect(String(second.body.back_on) < String(first.body.back_on)).toBe(true);
    // Back on the list by itself: Later works again.
    await e.query(`UPDATE open_loops SET snoozed_until = now() - interval '1 minute' WHERE id = $1`, [id]);
    expect((await act({ id, action: "later", days: 14 })).body).toMatchObject({ result: "changed", state: "later" });
    await clear();
  });

  // Value: protects=a newer answer from an older Undo; fails_when=an Undo left on another page, from before a deploy or made
  // up reopens a promise answered since; why_new=the case above has one page only; seam=none
  it("takes back only the answer an Undo belongs to, and else says how the promise stands", async () => {
    const id = await loop("work");
    const late = async (answer: unknown) => {
      const before = await row(id);
      const { body } = await act({ id, action: "reopen", ...(answer === undefined ? {} : { answer }) });
      expect(await row(id)).toEqual(before);
      return body;
    };
    const put = (await act({ id, action: "later", days: 30 })).body;
    const done = (await act({ id, action: "done" })).body;
    expect(await late(put.answer)).toEqual({ ...done, result: "already" });
    for (const none of [undefined, null, 7, "", "now", "2026-02-31T00:00:00.000Z", "infinity"]) expect(await late(none)).toEqual({ ...done, result: "already" });
    expect((await act({ id, action: "reopen", answer: done.answer })).body).toMatchObject({ result: "changed", state: "open" });
    // Taken back on the other page already.
    expect(await late(done.answer)).toMatchObject({ result: "already", state: "open" });
    // Put off to another day meanwhile: a sentence in Telegram may do that without an Undo.
    const month = (await act({ id, action: "later", days: 30 })).body;
    const actor = (await actorFor(e, null))!;
    expect((await applyLoopAction(e, actor, "later", [id], new Date(Date.now() + 14 * 86_400_000), { anew: true })).changed.length).toBe(1);
    const now = await late(month.answer);
    expect(now).toMatchObject({ result: "already", state: "later" });
    expect(String(now.back_on) < String(month.back_on)).toBe(true);
    // The page shows that day now, and its Undo is that day's.
    expect((await undo(id)).body).toMatchObject({ result: "changed", state: "open" });
    await clear();
  });

  // Value: protects=every promise being reached by "Show more"; fails_when=a day begins between two pages, a mail
  // promise counts from another time in the second, and it is skipped.
  it("reaches every promise when a day begins between two pages", async () => {
    const actor = (await actorFor(e, null))!;
    const at = (openedAt: string, activeAt: string, kind: string) => loop("work", { type: "commitment_owed_to_me", openedAt, activeAt, kind });
    const cases = [
      { kind: "mail", when: null, before: "2025-12-08T23:59:59Z", after: "2025-12-09T00:00:01Z" }, // the day the list calls them old
      { kind: "chat", when: "last_7", before: "2025-12-09T09:59:59Z", after: "2025-12-09T10:00:01Z" }, // midnight in ZONE
    ] as const;
    for (const { kind, when, before, after } of cases) {
      const all = [await at("2025-12-01T15:00:00Z", "2025-12-01T15:00:00Z", kind), await at("2025-12-02T02:00:00Z", kind === "mail" ? "2025-12-01T09:00:00Z" : "2025-12-02T02:00:00Z", kind)];
      const read = (cursor: string | null, now: string) => listPromises(e, actor, "owed", { kind, when, limit: 1, cursor, now: new Date(now) });
      const one = await read(null, before);
      const two = await read(one.next_cursor, after);
      expect([kind, ...one.items, ...two.items].map((i) => (typeof i === "string" ? i : i.id))).toEqual([kind, ...all]);
      expect(two.next_cursor).toBeNull();
    }
    // Only the order goes by the first page's moment: what is late by now says so on every page.
    const first = await loop("work", { due: "2025-12-08T00:00:00Z" });
    const second = await loop("work", { due: "2025-12-09T00:00:00Z" });
    const owe = (cursor: string | null, now: string) => listPromises(e, actor, "owe", { limit: 1, cursor, now: new Date(now) });
    const day1 = await owe(null, "2025-12-08T12:00:00Z");
    const day2 = await owe(day1.next_cursor, "2025-12-09T12:00:00Z");
    expect([...day1.items, ...day2.items].map((i) => [i.id, i.late])).toEqual([[first, true], [second, true]]);
    // What it holds is checked like everything else a browser sends.
    const { next_cursor } = await listPromises(e, actor, "owed", { limit: 1 });
    const [due, since, id, from] = next_cursor!.split("_") as [string, string, string, string];
    expect((await admin(`?section=owed&cursor=${encodeURIComponent(next_cursor!)}`)).status).toBe(200);
    for (const bad of [[due, since, id], [due, since, id, "2026-13-45T00:00:00.000Z"], [due, "2026-02-31T25:00:00.000000Z", id, from], ["2026-99-01T00:00:00.000000Z", since, id, from], [due, since, id, "now()"], [due, since, id, "2999-01-01T00:00:00.000Z"],
      // Days no calendar has: Date reads on into March, Postgres refuses them.
      [due, since, id, "2025-02-31T12:00:00.000Z"], [due, "2025-02-31T12:00:00.000000Z", id, from], ["2025-02-31T12:00:00.000000Z", since, id, from]]) {
      expect([bad, (await admin(`?section=owed&cursor=${encodeURIComponent(bad.join("_"))}`)).status]).toEqual([bad, 400]);
    }
    await clear();
  });
});

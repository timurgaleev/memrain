/**
 * "What Memrain set aside" in the admin (core/loops/set-aside.ts,
 * http/set-aside.ts): the loops the reply judge closed and the ones closed from
 * Telegram, listed for the owner and brought back.
 * Value: protects=the owner seeing and reopening what the judge or a Telegram tap closed, only in the owner's own
 * sources; fails_when=the evidence slug or an address shows, paging skips or repeats a row, Bring back leaves the
 * judge free to close it again, or a loop in a source someone else holds (kept from a database with members) is
 * listed or reopened.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { addMember, type MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { replyCheckKeySql } from "../src/core/loops/daemon.ts";
import { setOwnerReadsMembers } from "../src/core/member-isolation.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { actorFor } from "../src/core/telegram/actions.ts";
import { sweepLoops } from "../src/core/loops/store.ts";

setDefaultTimeout(120_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const HOST = "https://brain.example.test";
type Page = { items: Array<{ id: number; kind: string; name: string | null; subject: string; reason: string | null; closed_by: string }>; next_cursor: string | null };

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`set-aside list (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  let n = 0;
  /** A closed loop on its own page, closed `minutesAgo` minutes ago. */
  const closed = async (source: string, closedBy: string, minutesAgo: number, opts: { slug?: string; reason?: string; label?: string; status?: string } = {}) => {
    const slug = opts.slug ?? `mail/m${n}`;
    await putPage(db.storage, { slug, markdown_body: "x", title: "x", source_id: source, written_by: "connector-mail" });
    const label = opts.label ?? `Cora Lind <cora${n}@example.test>`;
    const r = await e.query<{ id: number }>(
      `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, counterparty_label, opened_at, last_activity_at,
                               status, closed_at, closed_by, reply_check, reply_check_reason)
       VALUES ($1, $2, 'unanswered_inbound', 'deterministic', 'mail', $3, $4, $5, now() - interval '3 days', now() - interval '3 days',
               $6, now() - make_interval(mins => $7), $8, $9, $10) RETURNING id`,
      [source, `k${n}`, slug, `Reply owed: ${label}: "Subject ${n}"`, label, opts.status ?? (closedBy === "owner_done" ? "done" : "dropped"), minutesAgo, closedBy,
        closedBy === "not_reply_needed" ? "not_needed" : null, opts.reason ?? null],
    );
    n++;
    return Number(r.rows[0]!.id);
  };
  const admin = async (path: string, body?: unknown) => {
    const r = new Request(`${HOST}${path}`, { ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), headers: { origin: HOST } });
    return (await handleAdminApi(r, new URL(r.url), { storage: db.storage, requireAdmin: () => true }))!;
  };
  const ids = (p: Page) => p.items.map((i) => i.id);
  const row = async (id: number) => (await e.query<{ status: string; closed_by: string | null; reply_check: string | null; fresh: boolean }>(
    `SELECT status, closed_by, reply_check, reply_check_key = ${replyCheckKeySql("")} AS fresh FROM open_loops WHERE id = $1`, [id])).rows[0]!;

  let oraJudged = 0, oraNotNeeded = 0, oraDone = 0, heldJudged = 0;
  beforeAll(async () => {
    db = await open();
    e = db.storage.engine();
    for (const id of ["person-ora", "held"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
    await addMember(e, "ora", { personalSource: "person-ora" }, OPS);
    await setOwner(e, "ora");
    // A member row kept from a database with members, holding its own source.
    await e.query(`INSERT INTO members (id, personal_source_id) VALUES ('kept', 'held')`);
    oraJudged = await closed("person-ora", "not_reply_needed", 1, { reason: "a newsletter, no question to you [evidence: people/cora-lind]" });
    oraNotNeeded = await closed("person-ora", "owner_not_needed", 2, { reason: "owner: not needed" });
    oraDone = await closed("person-ora", "owner_done", 3);
    await closed("person-ora", "reply", 4); // closed by a reply: never listed
    heldJudged = await closed("held", "not_reply_needed", 5, { reason: "an automatic notice" });
  });
  afterAll(async () => {
    await db.close();
  });

  // Value: protects=the owner's three tabs in plain words; fails_when=the evidence slug or an address shows, a loop
  // closed by a reply is listed, or a loop in a source someone else holds shows.
  it("lists the owner's closes by kind, with the reason and without addresses", async () => {
    const judged = await (await admin("/admin/api/loops/set-aside?kind=judge")).json() as Page;
    expect(ids(judged)).toEqual([oraJudged]);
    expect(judged.items[0]).toMatchObject({ kind: "judge", name: "Cora Lind", reason: "a newsletter, no question to you", closed_by: "memrain" });
    expect(judged.items[0]!.subject).toMatch(/^Subject \d+$/);
    expect(JSON.stringify(judged)).not.toContain("@example.test");
    expect(JSON.stringify(judged)).not.toContain("evidence");
    const notNeeded = await (await admin("/admin/api/loops/set-aside?kind=not_needed")).json() as Page;
    expect(notNeeded.items).toMatchObject([{ id: oraNotNeeded, kind: "not_needed", reason: null, closed_by: "you" }]);
    expect(ids(await (await admin("/admin/api/loops/set-aside?kind=done")).json() as Page)).toEqual([oraDone]);
    expect((await admin("/admin/api/loops/set-aside?kind=everything")).status).toBe(400);
    expect((await admin("/admin/api/loops/set-aside?cursor=1;DROP")).status).toBe(400);
    // A day no calendar has: Postgres would refuse it.
    expect((await admin("/admin/api/loops/set-aside?cursor=2026-02-31T12:00:00.000000Z_1")).status).toBe(400);
  });

  // Value: protects=keyset paging over many rows; fails_when=a page repeats or skips a row, or the last page offers more.
  it("pages most recently closed first without repeats", async () => {
    const many: number[] = [];
    for (let i = 0; i < 30; i++) many.push(await closed("person-ora", "owner_done", 100 + i));
    const seen: number[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const r: Response = await admin(`/admin/api/loops/set-aside?kind=done${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`);
      const page = await r.json() as Page;
      seen.push(...ids(page));
      cursor = page.next_cursor;
      pages++;
    } while (cursor !== null && pages < 5);
    expect(pages).toBe(2);
    expect(seen).toEqual([oraDone, ...many]);
  });

  // Value: protects=Bring back as the owner's word on the current state; fails_when=the loop stays closed, the judge
  // may close it again before a newer message, or a second press changes anything.
  it("brings a loop back with the judge kept off it", async () => {
    expect((await admin("/admin/api/loops/set-aside/bring-back", { id: oraJudged })).status).toBe(200);
    expect(await row(oraJudged)).toEqual({ status: "open", closed_by: null, reply_check: "needed", fresh: true });
    expect(ids(await (await admin("/admin/api/loops/set-aside?kind=judge")).json() as Page)).toEqual([]);
    const again = await admin("/admin/api/loops/set-aside/bring-back", { id: oraJudged });
    expect(again.status).toBe(409);
    expect((await admin("/admin/api/loops/set-aside/bring-back", { id: "1" })).status).toBe(400);
    expect((await admin("/admin/api/loops/set-aside/bring-back", { id: 99999999 })).status).toBe(404);
  });

  // Value: protects=every item put off being reachable; fails_when=the list ends at 200, items put off to the same
  // moment repeat or are lost between pages.
  it("pages what was put off, equal times included", async () => {
    // One statement, so one moment: only the id tells them apart.
    const r = await e.query<{ id: number }>(
      `WITH p AS (INSERT INTO pages (slug, type, title, markdown_body, content_hash, compiled_truth, source_id)
                  SELECT 'mail/later-' || i, 'note', 'x', 'x', 'h', '{}'::jsonb, 'person-ora' FROM generate_series(1, 205) i RETURNING slug)
       INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, opened_at, last_activity_at, kept_at, snoozed_until)
       SELECT 'person-ora', slug, 'commitment_owed_by_me', 'llm_extract', 'mail', slug, slug, now() - interval '9 days', now() - interval '9 days', now(),
              date_trunc('second', now()) + interval '6 days 0.000123 seconds' FROM p RETURNING id`);
    const visible = r.rows.map((x) => Number(x.id));
    const all = async () => {
      const seen: number[] = [];
      let cursor: string | null = null;
      do {
        const page = await (await admin(`/admin/api/loops/set-aside?kind=later${cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`}`)).json() as Page;
        expect(page.items.length).toBeGreaterThan(0);
        seen.push(...ids(page));
        cursor = page.next_cursor;
      } while (cursor !== null && seen.length < 1000);
      return seen;
    };
    expect(await all()).toEqual(visible.sort((a, b) => a - b));
    // The last one, past the old end of the list, is brought back like any other.
    const last = visible.at(-1)!;
    expect((await admin("/admin/api/loops/set-aside/bring-back", { id: last })).status).toBe(200);
    expect(await all()).toEqual(visible.slice(0, -1));
    await e.query(`DELETE FROM open_loops WHERE page_slug LIKE 'mail/later-%'`);
  });

  // Value: protects=what an app closed before the reason was stored; fails_when=it is in no tab, in the wrong one, or
  // Bring back refuses it.
  it("lists a close stored as `owner` by its status and brings it back", async () => {
    const done = await closed("person-ora", "owner", 1, { status: "done" });
    const dropped = await closed("person-ora", "owner", 1, { status: "dropped" });
    for (const [kind, id] of [["done", done], ["not_needed", dropped]] as const) {
      const list = async () => (await (await admin(`/admin/api/loops/set-aside?kind=${kind}`)).json() as Page).items;
      expect((await list()).find((x) => x.id === id)).toMatchObject({ kind, closed_by: "you", reason: null });
      expect((await row(id)).closed_by).toBe("owner");
      expect((await admin("/admin/api/loops/set-aside/bring-back", { id })).status).toBe(200);
      expect([(await row(id)).status, (await list()).some((x) => x.id === id)]).toEqual(["open", false]);
    }
  });

  // Value: protects=the owner's scope; fails_when=the admin lists or reopens a loop in a source someone else holds,
  // also while the owner reads that source.
  it("keeps the admin off a source someone else holds, also while the owner reads it", async () => {
    for (const on of [false, true]) {
      await setOwnerReadsMembers(e, on);
      const judged = await (await admin("/admin/api/loops/set-aside?kind=judge")).json() as Page;
      expect(ids(judged)).not.toContain(heldJudged);
      expect((await admin("/admin/api/loops/set-aside/bring-back", { id: heldJudged })).status).toBe(404);
      expect((await row(heldJudged)).status).toBe("dropped");
      // The same for one put off: neither listed nor brought back by its number.
      await e.query(`UPDATE open_loops SET status = 'open', closed_by = NULL, closed_at = NULL, kept_at = now(), snoozed_until = now() + interval '5 days' WHERE id = $1`, [heldJudged]);
      expect(ids(await (await admin("/admin/api/loops/set-aside?kind=later")).json() as Page)).toEqual([]);
      expect((await admin("/admin/api/loops/set-aside/bring-back", { id: heldJudged })).status).toBe(404);
      await e.query(`UPDATE open_loops SET status = 'dropped', closed_by = 'not_reply_needed', closed_at = now() - interval '5 minutes', kept_at = NULL, snoozed_until = NULL WHERE id = $1`, [heldJudged]);
    }
    await setOwnerReadsMembers(e, false);
  });

  // Value: protects=the owner's Telegram digest buttons; fails_when=while the owner reads a held source, a button press
  // may close or reopen a loop in it (the write scope came back unlimited).
  it("gives the owner's Telegram actor no held source, also while the owner reads it", async () => {
    for (const on of [false, true]) {
      await setOwnerReadsMembers(e, on);
      const scope = (await actorFor(e, null))!.writeScope;
      expect(scope).toBeDefined();
      expect(scope).toContain("person-ora");
      expect(scope).not.toContain("held");
    }
    await setOwnerReadsMembers(e, false);
  });

  // Value: protects=the promises Memrain set aside as too old or as automated mail being visible and reversible;
  // fails_when=they are missing from Set aside by Memrain, show no reason, Bring back fails, the next sweep closes the
  // brought-back promise again, or an old header-detected loop gone stale is listed.
  it("lists read-out promises set aside as stale, transactional or settled under Set aside by Memrain, and brings them back for good", async () => {
    const insert = async (closedBy: string, status: string, reason: string, detector = "llm_extract") => {
      const slug = `voicenotes/sa${n}`;
      await putPage(db.storage, { slug, markdown_body: "x", title: "x", source_id: "person-ora" });
      const r = await e.query<{ id: number }>(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, opened_at, last_activity_at,
                                 status, closed_at, closed_by, reply_check_reason)
         VALUES ('person-ora', $1, 'commitment_owed_by_me', $5, 'meeting', $2, 'Answer Erik about the agent', now() - interval '20 days',
                 now() - interval '20 days', $3, now(), $4, $6) RETURNING id`,
        [`llm:sa${n}`, slug, status, closedBy, detector, reason]);
      n++;
      return Number(r.rows[0]!.id);
    };
    const stale = await insert("staleness", "stale", "older than 7 days with no follow-up");
    const auto = await insert("transactional", "dropped", "automated or transactional mail");
    const settled = await insert("llm_resolved", "done", "Bob asked for it on Monday");
    const oldHeader = await insert("staleness", "stale", "x", "deterministic");
    const judged = await (await admin("/admin/api/loops/set-aside?kind=judge")).json() as Page;
    expect(judged.items.filter((i) => [stale, auto, settled, oldHeader].includes(i.id)).map((i) => [i.id, i.reason, i.closed_by])).toEqual([
      [settled, "looks settled by a later message", "memrain"], [auto, "automated or transactional mail", "memrain"], [stale, "older than 7 days with no follow-up", "memrain"],
    ]);
    expect((await admin("/admin/api/loops/set-aside/bring-back", { id: stale })).status).toBe(200);
    expect((await admin("/admin/api/loops/set-aside/bring-back", { id: settled })).status).toBe(200);
    expect((await admin("/admin/api/loops/set-aside/bring-back", { id: oldHeader })).status).toBe(404);
    await sweepLoops(e, "person-ora");
    expect((await row(stale)).status).toBe("open");
  });
});

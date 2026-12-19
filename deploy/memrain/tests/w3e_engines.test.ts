/**
 * The SQL of package W3-e on both engines (PGLite here, Postgres too when
 * MEMRAIN_TEST_POSTGRES_URL is set): the synthesis give-up, the publication
 * guard and the window memo.
 *
 * Value: protects=the give-up, the stale-publication refusal and the memo behave the same on Postgres as on PGLite;
 * fails_when=a parameter type or upsert reads differently on Postgres (prod) than on PGLite; why_new=the phase tests
 * run on PGLite only; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { GIVE_UP_AFTER, recordSynthFailure } from "../src/core/synthesis/synth-failures.ts";
import { addFact } from "../src/core/facts.ts";
import { putPage } from "../src/core/pages.ts";
import { loadWindowReads, markPageCut, recordWindowReads } from "../src/core/facts-window-reads.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

const forever = async (e: Engine) => (await e.query<{ f: boolean; n: number }>(
  `SELECT next_eligible_at = 'infinity'::timestamptz AS f, attempts::int AS n FROM synth_failures WHERE doc_id = 'd1'`,
)).rows[0]!;
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`W3-e SQL (${name})`, () => {
  it("gives up on the third unreadable answer, keeps backing off a failed call, parks at once when asked", async () => {
    const db = await open();
    const e = db.storage.engine();
    const f = { docId: "d1", phase: "propose_takes" as const, contentHash: "h1", model: "m" };
    try {
      for (let i = 1; i <= GIVE_UP_AFTER; i++) {
        await recordSynthFailure(e, { ...f, kind: "unparseable" });
        expect(await forever(e)).toEqual({ f: i === GIVE_UP_AFTER, n: i });
      }
      await recordSynthFailure(e, { ...f, contentHash: "h2", kind: "unparseable" });
      expect(await forever(e)).toEqual({ f: false, n: 1 });
      for (let i = 0; i < GIVE_UP_AFTER + 1; i++) await recordSynthFailure(e, { ...f, contentHash: "h3", kind: "llm_error" });
      expect((await forever(e)).f).toBe(false);
      await recordSynthFailure(e, { ...f, contentHash: "h4", kind: "unparseable", forever: true });
      expect(await forever(e)).toEqual({ f: true, n: 1 });
      await e.query(`DELETE FROM synth_failures`);
      await recordSynthFailure(e, { ...f, kind: "unparseable", forever: true });
      expect(await forever(e)).toEqual({ f: true, n: 1 });
    } finally {
      await db.close();
    }
  });

  it("refuses a stale publication, writes a current one, and keeps a window memo per page", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await putPage(db.storage, { slug: "notes/alice", type: "note", markdown_body: "new body" });
      const base = { entity_slug: "people/alice-example", source_slug: "notes/alice", written_by: "facts-extract" };
      expect((await addFact(db.storage, { ...base, fact: "old claim", publish_if: { slug: "notes/alice", source_id: "default", content_hash: sha("old body") } })).stale).toBe(true);
      expect((await addFact(db.storage, { ...base, fact: "new claim", publish_if: { slug: "notes/alice", source_id: "default", content_hash: sha("new body") } })).inserted).toBe(true);

      const k1 = "a".repeat(64), k2 = "b".repeat(64);
      const at = { slug: "notes/alice", sourceId: "default", contentHash: sha("new body") };
      const cuts = async () => (await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM facts_page_cuts`)).rows[0]!.n;
      expect(await markPageCut(db.storage, at)).toBe(true);
      await recordWindowReads(db.storage, at, [{ key: k1, facts: 1 }], { finished: false });
      await recordWindowReads(db.storage, at, [{ key: k2, facts: 0 }], { finished: false });
      expect([...await loadWindowReads(db.storage, "notes/alice", "default")].sort()).toEqual([k1, k2]);
      expect(await cuts()).toBe(1);
      // A late run over an older body records nothing and marks nothing.
      const old = { ...at, contentHash: sha("old body") };
      expect(await markPageCut(db.storage, old)).toBe(false);
      await recordWindowReads(db.storage, old, [], { finished: true, keep: [] });
      expect(await cuts()).toBe(1);
      expect((await loadWindowReads(db.storage, "notes/alice", "default")).size).toBe(2);
      await recordWindowReads(db.storage, at, [], { finished: true, keep: [k2] });
      expect([...await loadWindowReads(db.storage, "notes/alice", "default")]).toEqual([k2]);
      expect(await cuts()).toBe(0);
      // A page that is gone takes no memo, and the write does not throw.
      await recordWindowReads(db.storage, { slug: "notes/gone", sourceId: "default", contentHash: "x" }, [{ key: k1, facts: 0 }], { finished: true });
      expect((await loadWindowReads(db.storage, "notes/gone", "default")).size).toBe(0);
    } finally {
      await db.close();
    }
  });
});

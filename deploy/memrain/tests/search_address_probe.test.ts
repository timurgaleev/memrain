/**
 * A person is found by name when a page holds only their mail address: the
 * 'simple' parser keeps `first.last@host` as one lexeme, so the words of the
 * name never match it.
 */
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { writeDocumentTransaction } from "../src/core/indexer-tx.ts";
import { addressLocalParts as localParts } from "../src/core/search/address-probe.ts";
import * as arm from "../src/core/search/arm-confidence.ts";
import { hybridSearch } from "../src/core/search/hybrid.ts";
import { keywordAddressSearch, keywordSearchScored, RELAXED_STOPWORDS } from "../src/core/search/keyword.ts";
import type { SearchMeta } from "../src/core/search/search-meta.ts";
import { deterministicEmbed } from "./det-embed.ts";

const addressLocalParts = (query: string) => localParts(query, RELAXED_STOPWORDS);

describe("addressLocalParts", () => {
  it("joins neighbouring words both ways, and nothing for one word or a full address", () => {
    expect(addressLocalParts("Dana Quill").sort()).toEqual(
      ["dana.quill", "dana_quill", "dana-quill", "danaquill", "quill.dana", "quill_dana", "quill-dana", "quilldana"].sort());
    expect(addressLocalParts("Dana")).toEqual([]);
    expect(addressLocalParts("dana.quill@example.net other@example.net")).toEqual([]);
  });

  it("spells umlauts, hyphenated and middle names the way addresses do, and skips other scripts", () => {
    expect(addressLocalParts("Jürgen Groß")).toEqual(expect.arrayContaining(["juergen.gross", "jurgen.gross"]));
    expect(addressLocalParts("Hans-Peter O'Neil")).toContain("hans-peter.oneil");
    expect(addressLocalParts("Dana Marie Quill")).toContain("dana.quill");
    expect(addressLocalParts("Анна Петрова")).toEqual([]);
  });

  it("stays bounded on a long question and keeps the capitalised name", () => {
    expect(addressLocalParts("some long question about things ".repeat(20)).length).toBeLessThanOrEqual(8 * 16);
    expect(addressLocalParts("please tell me again everything important regarding project status meetings that Dana Quill joined last week")).toContain("dana.quill");
  });

  it("puts only [a-z0-9._-] into a probe", () => {
    for (const p of addressLocalParts("Dana' | !Quill:* & (Bob\\ 'x')")) expect(p).toMatch(/^[a-z0-9._-]+$/);
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) {
  describe(`people named only by an address (${name})`, () => {
    let db: Awaited<ReturnType<typeof open>>;
    beforeAll(async () => {
      db = await open();
      const docs: Record<string, string> = {
        dot: "From: <dana.quill@example.net>. The invoice is attached.",
        underscore: "Forwarded by dana_quill@example.net on Monday.",
        umlaut: "Kontakt: juergen.gross@example.net",
        longer: "From: dana.quillford@example.net about parking.",
        unrelated: "Weekly parking notes and an invoice reminder.",
      };
      for (const [id, content] of Object.entries(docs)) {
        await writeDocumentTransaction(db.storage, {
          documentId: id, sourcePath: `notes/${id}`, title: "Note", frontmatter: {}, embeddingModel: "deterministic-test",
        }, [{ text: content, entities: [], embedding: deterministicEmbed(content) }]);
      }
    });
    afterAll(async () => { await db.close(); });
    const search = (query: string, extra = {}) => hybridSearch(db.storage, query, {
      k: 5, intent: "topic", noCache: true, noExpansion: true, rerank: false,
      embedQuery: async () => { throw new Error("offline"); }, ...extra,
    });
    const docsOf = async (query: string, opts = {}) =>
      (await keywordAddressSearch(db.storage.engine(), query, 20, opts)).map((r) => r.documentId).sort();

    it("finds the pages holding only the address, for the bare name and inside a question", async () => {
      expect(await keywordSearchScored(db.storage.engine(), "Dana Quill", 20)).toEqual([]);
      for (const q of ["Dana Quill", "dana quill", "who is Dana Quill?"]) {
        expect((await search(q)).map((h) => h.documentId).sort()).toEqual(["dot", "underscore"]);
      }
      expect((await search("Jürgen Groß")).map((h) => h.documentId)).toEqual(["umlaut"]);
    });

    it("keeps the page rule of max-pool and honors source, date and visibility filters", async () => {
      expect(await docsOf("Dana Quill", { maxPool: true, sourceBoost: true })).toEqual(["dot", "underscore"]);
      expect(await docsOf("Dana Quill", { sourceIds: [] })).toEqual([]);
      expect(await docsOf("Dana Quill", { filters: { since: "2099-01-01" } })).toEqual([]);
      const e = db.storage.engine();
      await e.query("UPDATE documents SET deleted_at=now() WHERE id='dot'");
      try { expect(await docsOf("Dana Quill")).toEqual(["underscore"]); }
      finally { await e.query("UPDATE documents SET deleted_at=NULL WHERE id='dot'"); }
    });

    it("does not weaken the word matches when both arms vote", async () => {
      const weigh = spyOn(arm, "downweightKeywordArm");
      try {
        await search("Dana Quill", { embedQuery: async (t: string) => deterministicEmbed(t) });
        expect(weigh.mock.calls[0]![0]).toMatchObject({ keywordRows: [], vectorVoted: true });
        expect(weigh.mock.results[0]!.value).toBe(false);
      } finally { weigh.mockRestore(); }
    });

    it("runs nothing for a query that names nobody", async () => {
      const query = spyOn(db.storage.engine(), "query");
      try {
        expect(await keywordAddressSearch(db.storage.engine(), "parking", 20)).toEqual([]);
        expect(query).not.toHaveBeenCalled();
      } finally { query.mockRestore(); }
    });

    it("a failed probe is reported and leaves the other results", async () => {
      const e = db.storage.engine();
      const original = e.query.bind(e);
      const query = spyOn(e, "query").mockImplementation(async (sql, params) => {
        if (sql.includes("::tsquery")) throw new Error("probe failed");
        return original(sql, params);
      });
      let meta: SearchMeta | undefined;
      try {
        const hits = await search("parking notes", { onMeta: (m: SearchMeta) => { meta = m; } });
        expect(hits.map((h) => h.documentId)).toContain("unrelated");
        expect(meta?.degraded).toContain("keyword_candidates_incomplete");
        // No page holds every word: the pages holding some of them still come.
        expect((await search("parking zeppelin")).map((h) => h.documentId)).toContain("unrelated");
      } finally { query.mockRestore(); }
    });
  });
}

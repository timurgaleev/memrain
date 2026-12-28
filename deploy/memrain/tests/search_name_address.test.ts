/**
 * A typed name finds the address stored beside it (search/address-probe.ts
 * typedNames, addressesBesideNames; keyword.ts storedAddresses), and through
 * it the pages that hold nothing but that address.
 * Value: protects=finding a person by a name in any script when a page has only their address; fails_when=the name is
 * not looked up, another person's address on the same page is used, or a page the reader may not open lends its address;
 * why_new=only addresses spelled like the Latin name were found; seam=none
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { writeDocumentTransaction } from "../src/core/indexer-tx.ts";
import { resolveFolderAccess } from "../src/core/folder-access.ts";
import { addRule, setFolderRulesEnabled } from "../src/core/folder-rules.ts";
import { seedMember } from "./helpers/member-seed.ts";
import { runWithIsolation } from "../src/core/member-isolation.ts";
import { registerSource } from "../src/core/sources.ts";
import { addressesBesideNames, addressLocalParts, typedNames } from "../src/core/search/address-probe.ts";
import { keywordAddressSearch, RELAXED_STOPWORDS } from "../src/core/search/keyword.ts";
import { hybridSearch, type SearchOptions } from "../src/core/search/hybrid.ts";
import { runThink } from "../src/core/synthesis/think.ts";
import { putPage } from "../src/core/pages.ts";
import { indexPageIntoSearch } from "../src/core/page-index.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { deterministicEmbed } from "./det-embed.ts";

const beside = (query: string, ...pages: string[]) => addressesBesideNames(query, RELAXED_STOPWORDS, pages);

describe("the address beside a typed name", () => {
  it("folds the Latin letters that are no accented letter", () => {
    const parts = (q: string) => addressLocalParts(q, RELAXED_STOPWORDS);
    expect(parts("Đorđe Łukasz")).toContain("dorde.lukasz");
    expect(parts("Søren Æbel")).toContain("soren.aebel");
    expect(parts("Þóra Guðrún")).toContain("thora.gudrun");
    expect(parts("Işıl Ħaż")).toContain("isil.haz");
    expect(parts("Ŧor Cœur")).toContain("tor.coeur");
  });

  it("looks up named pairs both ways, a one-word Asian name, and no ordinary question", () => {
    expect(typedNames("what did Dana Quill send about the project", RELAXED_STOPWORDS)).toEqual(["Dana Quill", "Quill Dana"]);
    expect(typedNames("анна петрова", RELAXED_STOPWORDS)).toEqual(["анна петрова", "петрова анна"]);
    expect(typedNames("山田太郎", RELAXED_STOPWORDS)).toEqual(["山田太郎"]);
    expect(typedNames("parking", RELAXED_STOPWORDS)).toEqual([]);
    expect(typedNames("status meeting notes about parking garage permits", RELAXED_STOPWORDS)).toEqual([]);
  });

  it("reads the address of exactly that name: headers, last name first, contact pages", () => {
    const header = "From: Анна Петрова <ap7@example.net>\nTo: Bo Lind <bo@example.net>, Quill, Dana <dq@example.net>, Dana <dana@example.net>";
    expect(beside("Анна Петрова", header)).toEqual(["ap7@example.net"]);
    expect(beside("Dana Quill", header)).toEqual(["dq@example.net"]);
    expect(beside("山田太郎", "Cc: 山田太郎 <yt@example.jp>")).toEqual(["yt@example.jp"]);
    expect(beside("Анна Петрова", "# Анна Петрова\n\nContact from the owner's address book.\n\n- Email: anna.p@example.net")).toEqual(["anna.p@example.net"]);
    // One typed word, or a name with a word nobody typed, is not that person.
    expect(beside("Dana Moss", header)).toEqual([]);
    expect(beside("Анна Петрова", "From: Анна Петрова Иванова <other@example.net>")).toEqual([]);
    expect(beside("Dana Quill", "From: Dana Quill <x' | y@example.net>")).toEqual([]);
  });

  it("stays linear on a long page", () => {
    const start = performance.now();
    for (const run of ["Dana Quill <", "<a@", "- Email: a", ": ", "Dana Quill, ", "<a@b>", "# "]) beside("Dana Quill", run.repeat(Math.ceil(1_000_000 / run.length)));
    expect(performance.now() - start).toBeLessThan(15_000);
  }, 60_000);
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) {
  describe(`finding pages by the stored address (${name})`, () => {
    let db: Awaited<ReturnType<typeof open>>;
    beforeAll(async () => {
      db = await open();
      const e = db.storage.engine();
      for (const id of ["mine", "theirs"]) await registerSource(e, { id, kind: "mailbox", pathPrefix: `/${id}` });
      const docs: Array<[id: string, source: string, path: string, text: string]> = [
        ["thread", "mine", "mine/mail/a", "From: Анна Петрова <ap7@example.net>\nTo: Bo Lind <bo@example.net>\n\nСмета готова."],
        ["bare", "mine", "mine/mail/b", "Forwarded by ap7@example.net on Monday."],
        ["other", "mine", "mine/mail/c", "Forwarded by bo@example.net on Monday."],
        // Only the other source shows whose address this is.
        ["secret", "theirs", "theirs/mail/a", "From: Ольга Мороз <om3@example.net>\n\nПривет."],
        ["leak", "mine", "mine/mail/d", "Forwarded by om3@example.net on Monday."],
        ["deleted", "mine", "mine/mail/f", "From: Пётр Зима <pz5@example.net>\n\nПривет."],
        ["card", "mine", "page://closed/card", "From: Яна Весна <yv9@example.net>"],
        ["note", "mine", "page://open/note", "Forwarded by yv9@example.net on Monday."],
        ["outside", "mine", "mine/mail/e", "Forwarded by pz5@example.net on Monday."],
      ];
      for (const [id, source, path, content] of docs) {
        await writeDocumentTransaction(db.storage, {
          documentId: id, sourcePath: path, title: "Note", frontmatter: {}, embeddingModel: "deterministic-test", sourceId: source,
        }, [{ text: content, entities: [], embedding: deterministicEmbed(content) }]);
      }
    });
    afterAll(async () => { await db.close(); });
    const docsOf = async (query: string, sourceIds?: string[]) =>
      (await keywordAddressSearch(db.storage.engine(), query, 20, sourceIds ? { sourceIds } : {})).map((r) => r.documentId).sort();

    it("finds the page that holds only the address, for the name in either order", async () => {
      expect(await docsOf("Анна Петрова")).toEqual(["bare", "thread"]);
      expect(await docsOf("петрова анна", ["mine"])).toEqual(["bare", "thread"]);
      expect(await docsOf("что писала Анна Петрова про смету", ["mine"])).toEqual(["bare", "thread"]);
    });

    it("uses no page outside the reader's sources", async () => {
      expect(await docsOf("Ольга Мороз", ["theirs", "mine"])).toEqual(["leak", "secret"]);
      expect(await docsOf("Ольга Мороз", ["mine"])).toEqual([]);
      expect(await docsOf("Анна Петрова", [])).toEqual([]);
    });

    it("uses no page in a folder the reader may not open", async () => {
      const e = db.storage.engine();
      const who = { actor: "ops", via: "cli" } as const;
      for (const m of ["ana-x", "ben-x"]) await seedMember(e, m);
      await addRule(e, { source: "mine", prefix: "closed/", readers: ["ana-x"] }, who);
      await setFolderRulesEnabled(e, true, who, { MEMRAIN_INTERNAL_TOKEN: "internal" });
      const found = async (member: string) => {
        const access = await resolveFolderAccess(e, { member, owner: false });
        return runWithIsolation(null, access, () => docsOf("Яна Весна", ["mine"]));
      };
      expect(await found("ana-x")).toEqual(["card", "note"]);
      expect(await found("ben-x")).toEqual([]);
    });

    it("uses no deleted page", async () => {
      const e = db.storage.engine();
      expect(await docsOf("Пётр Зима", ["mine"])).toEqual(["deleted", "outside"]);
      await e.query("UPDATE documents SET deleted_at = now() WHERE id = 'deleted'");
      try { expect(await docsOf("Пётр Зима", ["mine"])).toEqual([]); }
      finally { await e.query("UPDATE documents SET deleted_at = NULL WHERE id = 'deleted'"); }
    });
  });

  // Each address is shown beside its name on one page the caller may not read, and stands alone on an open one.
  describe(`a page hidden from the caller lends no address (${name})`, () => {
    let db: Awaited<ReturnType<typeof open>>;
    const embed = async (t: string) => deterministicEmbed(t);
    const page = async (slug: string, body: string, principal = "operator") => {
      await putPage(db.storage, { slug, title: slug, markdown_body: body, source_id: "default", written_by_principal: principal });
      await indexPageIntoSearch(db.storage, { slug, title: slug, markdown_body: body, source_id: "default" }, { embedFn: embed });
    };
    beforeAll(async () => {
      db = await open();
      const e = db.storage.engine();
      for (const id of ["closed", "bens"]) await registerSource(e, { id, kind: "mailbox", pathPrefix: `/${id}` });
      await setSourceOwnerOnly(e, "closed", true);
      await page("life/diary/2026-01-02", "From: Vera Storm <vs1@example.net>");
      await page("concepts/closed", "From: Olaf Reed <or2@example.net>");
      await page("concepts/bens", "From: Kim Vale <kv3@example.net>");
      await page("notes/agent", "From: Lena Hart <lh4@example.net>", "client:bot");
      for (const [i, a] of ["vs1", "or2", "kv3", "lh4"].entries()) await page(`notes/m${i + 1}`, `Forwarded by ${a}@example.net on Monday.`);
      await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', 'concepts/closed', 'closed'), ('page', 'concepts/bens', 'bens')`);
    });
    afterAll(async () => { await db.close(); });
    const finds = async (query: string, mention: string, opts: SearchOptions = {}) =>
      (await hybridSearch(db.storage, query, { k: 10, intent: "topic", noCache: true, noExpansion: true, rerank: false, embedQuery: async () => { throw new Error("offline"); }, ...opts }))
        .some((h) => h.sourcePath === `page://notes/${mention}`);

    it("a diary page, for a remote caller", async () => {
      expect(await finds("Vera Storm", "m1")).toBe(true);
      expect(await finds("Vera Storm", "m1", { remote: true })).toBe(false);
    });

    it("a page derived from an owner-only source, for a remote caller, through think too", async () => {
      expect(await finds("Olaf Reed", "m2")).toBe(true);
      expect(await finds("Olaf Reed", "m2", { remote: true })).toBe(false);
      const evidence = async (fenceOwnerOnly: boolean) => {
        let prompt = "";
        await runThink(db.storage, { question: "Olaf Reed", fenceOwnerOnly, embedQuery: async () => { throw new Error("offline"); },
          sonnetFn: async (req) => { prompt = req.user; return { text: "{}", modelId: "stub", usage: { inputTokens: 1, outputTokens: 1 } } as never; } });
        return prompt.includes("page://notes/m2");
      };
      expect(await evidence(false)).toBe(true);
      expect(await evidence(true)).toBe(false);
    });

    it("a page derived from another member's source", async () => {
      const as = (readSet: string[]) => runWithIsolation({ closed: [], ownSources: [], readSet }, null, () => finds("Kim Vale", "m3", { remote: true }));
      expect(await as(["default", "bens"])).toBe(true);
      expect(await as(["default"])).toBe(false);
    });

    // Value: protects=an open page's address is found however many closed pages name the same person; fails_when=the
    // pages read per name are cut before the closed ones are dropped.
    it("and takes no place from an open page that shows one", async () => {
      const e = db.storage.engine();
      // 210 pages naming her that the caller may not read, stored and sorted before the open one.
      await e.query(`INSERT INTO documents (id, source_path, title, source_id)
        SELECT 'page://concepts/a' || i, 'page://concepts/a' || i, 'a', 'default' FROM generate_series(1, 210) i`);
      await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content)
        SELECT 'a' || lpad(i::text, 3, '0'), 'page://concepts/a' || i, 0, 'From: Rosa Lund <old' || i || '@example.net>' FROM generate_series(1, 210) i`);
      await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id)
        SELECT 'page', 'concepts/a' || i, CASE WHEN i % 2 = 0 THEN 'closed' ELSE 'bens' END FROM generate_series(1, 210) i`);
      await e.query(`INSERT INTO documents (id, source_path, title, source_id) VALUES ('rosa', 'notes/zz-rosa.md', 'r', 'default'), ('fwd', 'notes/fwd.md', 'f', 'default')`);
      await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('zz1', 'rosa', 0, 'From: Rosa Lund <rl9@example.net>'), ('zz2', 'fwd', 0, 'Forwarded by rl9@example.net on Monday.')`);
      const found = () => keywordAddressSearch(e, "Rosa Lund", 20, { remote: true }).then((rows) => rows.map((r) => r.documentId).sort());
      expect(await runWithIsolation({ closed: [], ownSources: [], readSet: ["default"] }, null, found)).toEqual(["fwd", "rosa"]);
    });

    // Value: protects=who is behind an address stays with the readers of the page that says so; fails_when=the public
    // ingress, which drops page hits, still finds a plain document through one.
    it("any page, for the public ingress", async () => {
      await writeDocumentTransaction(db.storage, { documentId: "pub", sourceId: "default", sourcePath: "docs/pub.md", title: "pub", frontmatter: {}, embeddingModel: "test" },
        [{ text: "Forwarded by np9@example.net on Monday.", entities: [], embedding: deterministicEmbed("pub") }]);
      await page("people/nora", "From: Nora Pike <np9@example.net>");
      const paths = async (isPublic: boolean): Promise<string[]> => {
        const r = await dispatchTool(db.storage, { name: "search", arguments: { q: "Nora Pike" } }, { isPublic, embedQuery: async () => { throw new Error("offline"); } });
        return (JSON.parse(r.content[0]!.text).hits as Array<{ sourcePath: string }>).map((h) => h.sourcePath);
      };
      expect(await paths(false)).toContain("docs/pub.md");
      expect(await paths(true)).toEqual([]);
    });

    it("a page below the asked trust floor", async () => {
      expect(await finds("Lena Hart", "m4")).toBe(true);
      expect(await finds("Lena Hart", "m4", { minTrust: "owner" })).toBe(false);
    });
  });
}

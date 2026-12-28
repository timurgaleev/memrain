/**
 * Enrichment reads only evidence every reader of the target page can read,
 * and asks again right before it publishes.
 *
 * Value: protects=an enriched page restates its evidence, so evidence from a neighbour some reader of the target
 * cannot read never reaches the model (the target would otherwise leak it, or silently close to that reader), and
 * evidence narrowed while the model runs is never published; fails_when=the evidence query takes every linked page
 * of the source, or publication trusts the gather-time check.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { Storage } from "../src/core/storage.ts";
import { waitForLockWaiter } from "./helpers/pg-test-engine.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import { enrichThinPhase } from "../src/core/synthesis/enrich-thin.ts";
import { addRule } from "../src/core/folder-rules.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import { QUARANTINE_KEY } from "../src/core/quarantine.ts";

setDefaultTimeout(120000);

const who = { actor: "test", via: "cli" } as const;
let storage: Storage;
let prompts: string[] = [];

const answer = (markdown: string): SonnetFn => async (input) => {
  prompts.push(input.user);
  return { text: JSON.stringify({ markdown }), modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 200, outputTokens: 120 } };
};

async function link(source: string, target: string): Promise<void> {
  await storage.engine().query(`INSERT INTO links (source_slug, target_slug, type) VALUES ($1, $2, 'wikilink')`, [source, target]);
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(name, () => {
  let db: Awaited<ReturnType<typeof open>>;

  beforeEach(async () => {
    db = await open();
    storage = db.storage;
    prompts = [];
    const e = storage.engine();
    // Lite adds one member; a database moved over from a team brain can hold several.
  await e.query(`INSERT INTO members (id) SELECT unnest($1::text[])`, [["alice-e", "bob-e"]]);
    // The target is read by alice and bob; one neighbour by both, one by alice alone, one by everyone.
    await putPage(storage, { slug: "team/gina", type: "person", title: "Gina", markdown_body: "stub", source_id: "default", written_by: "import" });
    await putPage(storage, { slug: "team/gina-notes", type: "note", title: "Shared", markdown_body: "Gina runs the SHAREDTOKEN onboarding programme for new hires.", source_id: "default", written_by: "import" });
    await putPage(storage, { slug: "secret/gina-review", type: "note", title: "Review", markdown_body: "Gina SECRETTOKEN performance review held for the partners only.", source_id: "default", written_by: "import" });
    await putPage(storage, { slug: "open/gina-talk", type: "note", title: "Talk", markdown_body: "Gina gave an OPENTOKEN public talk on onboarding at the meetup.", source_id: "default", written_by: "import" });
    for (const n of ["team/gina-notes", "secret/gina-review", "open/gina-talk"]) await link("team/gina", n);
    await addRule(e, { source: "default", prefix: "team/", readers: ["member:alice-e", "member:bob-e"] }, who);
    await addRule(e, { source: "default", prefix: "secret/", readers: ["member:alice-e"] }, who);
  });

  afterEach(async () => {
    await db.close();
  });

  describe("enrich evidence under the target's readers", () => {
    it("never sends a neighbour some reader of the target cannot read", async () => {
      const r = await enrichThinPhase(storage, { types: ["person"], sonnetFn: answer("Gina runs onboarding [[team/gina-notes]] and spoke at a meetup [[open/gina-talk]].") });
      expect(prompts.length).toBe(1);
      expect(prompts[0]).toContain("SHAREDTOKEN");
      expect(prompts[0]).toContain("OPENTOKEN");
      expect(prompts[0]).not.toContain("SECRETTOKEN");
      expect(r.pagesEnriched).toBe(1);
    });

    it("drops the draft when evidence narrows while the model runs", async () => {
      const narrow: SonnetFn = async (input) => {
        // bob loses the shared notes mid-call: the draft restates them and must not reach bob through the target.
        await addRule(storage.engine(), { source: "default", slug: "team/gina-notes", readers: ["member:alice-e"] }, who);
        return answer("Gina runs onboarding [[team/gina-notes]] and spoke at a meetup [[open/gina-talk]].")(input);
      };
      const r = await enrichThinPhase(storage, { types: ["person"], sonnetFn: narrow });
      expect(r.pagesEnriched).toBe(0);
      expect(r.pagesSkippedEvidenceNarrowed).toBe(1);
      expect((await getPage(storage, "team/gina"))?.markdown_body).toBe("stub");
    });

    it("drops the draft when evidence is quarantined during the model call, recording nothing", async () => {
      const quarantine: SonnetFn = async (input) => {
        await storage.engine().query(
          `INSERT INTO documents (id, source_path, title, frontmatter) VALUES ('held-notes', 'page://team/gina-notes', 't', $1::text::jsonb)`,
          [JSON.stringify({ [QUARANTINE_KEY]: { patterns: ["test"] } })]);
        return answer("Gina runs onboarding [[team/gina-notes]] and spoke at a meetup [[open/gina-talk]].")(input);
      };
      const r = await enrichThinPhase(storage, { types: ["person"], sonnetFn: quarantine });
      expect(r.pagesSkippedEvidenceNarrowed).toBe(1);
      expect((await getPage(storage, "team/gina"))?.markdown_body).toBe("stub");
      expect((await storage.engine().query(`SELECT 1 FROM derived_origin_refs WHERE row_id = 'team/gina'`)).rows).toEqual([]);
    });

    // Postgres only: two connections. A quarantine whose transaction is open while the enriched page is about to
    // be written must either be seen or make the write wait; the write must not commit past it on stale reads.
    if (name === "Postgres") it("a quarantine still open at write time makes the write wait and then drop the draft", async () => {
      const e = storage.engine();
      await e.query(`INSERT INTO documents (id, source_path, title, source_id) VALUES ('mirror-notes', 'page://team/gina-notes', 't', 'default')`);
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let quarantining: Promise<unknown> | null = null;
      let waited: Promise<void> | null = null;
      const database = (await e.query<{ d: string }>(`SELECT current_database() AS d`)).rows[0]!.d;
      const racing: SonnetFn = async (input) => {
        let updated!: () => void;
        const ready = new Promise<void>((r) => { updated = r; });
        quarantining = e.transaction(async (tx) => {
          await tx.query(`UPDATE documents SET frontmatter = $1::text::jsonb WHERE id = 'mirror-notes'`, [JSON.stringify({ [QUARANTINE_KEY]: { patterns: ["test"] } })]);
          updated();
          await held;
        });
        await ready;
        waited = waitForLockWaiter(database, "the enriched write waits for the quarantine").finally(release);
        return answer("Gina runs onboarding [[team/gina-notes]] and spoke at a meetup [[open/gina-talk]].")(input);
      };
      const r = await enrichThinPhase(storage, { types: ["person"], sonnetFn: racing });
      await Promise.all([quarantining, waited]);
      expect(r.pagesSkippedEvidenceNarrowed).toBe(1);
      expect((await getPage(storage, "team/gina"))?.markdown_body).toBe("stub");
    });

    it("fences page text as data and keeps the instructions in the system prompt", async () => {
      let seen = { system: "", user: "" };
      const capture: SonnetFn = async (input) => { seen = { system: input.system ?? "", user: input.user }; return answer("")(input); };
      await enrichThinPhase(storage, { types: ["person"], sonnetFn: capture });
      expect(seen.system).toContain("<data>");
      expect(seen.system).toContain("Return ONLY a JSON object");
      expect(seen.user).toContain("<data>");
      expect(seen.user).not.toContain("Return ONLY");
    });

    it("a stub nothing says what it was built from stays closed by every rule of its source after enrichment", async () => {
      // Written by the operator CLI with no record of inputs: closed to anyone failing any rule of the source.
      await putPage(storage, { slug: "team/ivan", type: "person", title: "Ivan", markdown_body: "stub", source_id: "default" });
      await link("team/ivan", "open/gina-talk");
      const denied = async (who: string) => (await storage.engine().query<{ d: boolean }>(
        `SELECT memrain_folder_row_denied('page', 'team/ivan', $1::text[]) AS d`, [[who]])).rows[0]!.d;
      expect(await denied("member:bob-e")).toBe(true);
      const r = await enrichThinPhase(storage, { types: ["person"], sonnetFn: answer("Ivan went to the meetup [[open/gina-talk]] with others.") });
      expect(prompts.some((p) => p.includes("Slug: team/ivan"))).toBe(true);
      expect(r.pagesEnriched).toBeGreaterThanOrEqual(1);
      expect((await getPage(storage, "team/ivan"))?.markdown_body).toContain("meetup");
      // bob passes team/ but fails secret/: the rewrite must not open the earlier text to him.
      expect(await denied("member:bob-e")).toBe(true);
      expect(await denied("member:alice-e")).toBe(false);
    });

  it("a target nobody's rule covers takes only evidence everyone can read", async () => {
      await putPage(storage, { slug: "people/hank", type: "person", title: "Hank", markdown_body: "stub", source_id: "default", written_by: "import" });
      await link("people/hank", "team/gina-notes");
      await link("people/hank", "open/gina-talk");
      const r = await enrichThinPhase(storage, { types: ["person"], sonnetFn: answer("Hank attended the meetup [[open/gina-talk]] and more.") });
      const hank = prompts.find((p) => p.includes("Slug: people/hank"));
      expect(hank).toBeDefined();
      expect(hank).toContain("OPENTOKEN");
      expect(hank).not.toContain("SHAREDTOKEN");
      expect(r.errors).toEqual([]);
    });
  });
});

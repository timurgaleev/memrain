/**
 * Take grading skips takes whose page is soft-deleted or held in quarantine:
 * the judge is never paid to grade a claim no reader can see.
 *
 * Value: protects=grade_takes never sends a hidden page's take to the judge; fails_when=the
 * grading select stops checking the owning page's liveness; why_new=grade tests only used live pages; seam=none
 */
import { describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { deletePage, putPage } from "../src/core/pages.ts";
import { runTakeMutation } from "../src/core/synthesis/takes-write-page.ts";
import { gradeTakesPhase } from "../src/core/synthesis/takes.ts";

for (const spec of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`grade_takes page liveness (${spec.name})`, () => {
  it("does not grade takes on a soft-deleted or quarantined page", async () => {
    const db = await spec.open();
    try {
      const e = db.storage.engine();
      const actor = { principal: "operator" };
      for (const slug of ["notes/live-take", "notes/gone-take", "notes/held-take"]) {
        await putPage(db.storage, { slug, markdown_body: "Synthetic take fixture." });
        await runTakeMutation(db.storage, { slug, expectedVersion: 1, actor,
          mutation: { op: "add", claim: `Claim on ${slug}`, kind: "prediction", holder: "world" } });
      }
      await deletePage(db.storage, "notes/gone-take");
      // A page is held through its search mirror's frontmatter marker.
      await e.query(
        `INSERT INTO documents (id, source_path, source_id, frontmatter)
         VALUES ('doc-held-take', 'page://notes/held-take', 'default', '{"quarantine": "junk"}'::jsonb)`,
      );
      const judged: string[] = [];
      const res = await gradeTakesPhase(e, { minAgeDays: 0, promptVersion: "liveness-v1", autoResolve: false,
        evidenceFn: async () => "evidence",
        llmFn: async (req: { user: string }) => {
          judged.push(req.user);
          return { text: JSON.stringify({ verdict: "correct", confidence: 0.9, reasoning: "fixture" }), modelId: "fixture" };
        } });
      expect(res.takesScanned).toBe(1);
      expect(judged).toHaveLength(1);
      expect(judged[0]).toContain("notes/live-take");
    } finally { await db.close(); }
  });
});

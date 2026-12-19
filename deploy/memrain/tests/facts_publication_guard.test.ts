/**
 * Publication guard (addFact publish_if): facts a run extracted from a page
 * land only while the page still holds the body the run read. A newer write
 * that commits while the model call is in flight wins; the late run writes
 * nothing and remembers no window, so the next run reads the new body.
 *
 * Value: protects=a late extraction over an older body never writes facts from text the page no longer holds;
 * fails_when=the guard is dropped from the write path or checked only before the paid call; why_new=held() checks
 * the hash before the write but not under the page lock, and nothing tested an edit racing the call; seam=none
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { addFact } from "../src/core/facts.ts";
import { extractFactsForPage } from "../src/core/facts-extract.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import { SLOT_TAG_SYSTEM } from "../src/core/fact-slot-tagging.ts";

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-pubguard-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});
afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const OLD = "Met Alice today. She said she is moving to Gotham next month to lead the Acme rollout.";
const NEW = "Met Alice today. We talked about the weather and nothing else of note.";
const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

async function facts(): Promise<string[]> {
  const r = await storage.engine().query<{ fact: string }>(
    "SELECT fact FROM entity_facts WHERE source_slug = 'notes/alice' ORDER BY fact",
  );
  return r.rows.map((row) => row.fact);
}

describe("publication guard", () => {
  it("a write that lands after the last hash check, during the slot-tag call, still wins", async () => {
    await putPage(storage, { slug: "people/alice-example", type: "person", title: "Alice Example" });
    await putPage(storage, { slug: "notes/alice", type: "note", markdown_body: OLD });
    let raced = false;
    const racing: SonnetFn = async (input) => {
      if (input.system === SLOT_TAG_SYSTEM) {
        // The run already checked the page; the owner's edit commits now.
        if (!raced) await putPage(storage, { slug: "notes/alice", type: "note", markdown_body: NEW });
        raced = true;
        return { text: "[null]", modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 50, outputTokens: 5 } };
      }
      return {
        text: JSON.stringify({ facts: [{ fact: raced ? "talked about the weather" : "is moving to Gotham", kind: "event", entity: "people/alice-example" }] }),
        modelId: "eu.anthropic.claude-sonnet-4-6",
        usage: { inputTokens: 100, outputTokens: 20 },
      };
    };
    const late = await extractFactsForPage(storage, { slug: "notes/alice", type: "note", body: OLD, sonnetFn: racing });
    expect(raced).toBe(true);
    expect(late.factsWritten).toBe(0);
    expect(await facts()).toEqual([]);
    const memo = await storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM facts_window_reads");
    expect(memo.rows[0]!.n).toBe(0);

    const fresh = await extractFactsForPage(storage, { slug: "notes/alice", type: "note", body: NEW, sonnetFn: racing });
    expect(fresh.factsWritten).toBe(1);
    expect(await facts()).toEqual(["talked about the weather"]);
  });

  it("addFact refuses a stale publication and writes a current one", async () => {
    await putPage(storage, { slug: "notes/alice", type: "note", markdown_body: NEW });
    const stale = await addFact(storage, {
      entity_slug: "people/alice-example", fact: "is moving to Gotham", source_slug: "notes/alice", written_by: "facts-extract",
      publish_if: { slug: "notes/alice", source_id: "default", content_hash: sha(OLD) },
    });
    expect(stale).toMatchObject({ id: null, inserted: false, stale: true });
    const current = await addFact(storage, {
      entity_slug: "people/alice-example", fact: "talked about the weather", source_slug: "notes/alice", written_by: "facts-extract",
      publish_if: { slug: "notes/alice", source_id: "default", content_hash: sha(NEW) },
    });
    expect(current.inserted).toBe(true);
    expect(await facts()).toEqual(["talked about the weather"]);
  });
});

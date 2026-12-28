/**
 * A rejection and an automatic merge of the same pair are serialized: `memrain
 * dedupe reject` takes the page locks a merge takes, so a reject that starts
 * while a merge holds them waits for it (and a merge that starts after a
 * committed reject sees it in its recheck). The recheck reads only the pair
 * and the pages sharing a key with it, not the whole source.
 * Value: protects=an operator's "different" is never overridden by a racing automatic merge, and rechecks stay cheap;
 * fails_when=a reject commits while a merge of the pair is in flight, or the recheck scan reads unrelated pages;
 * why_new=the reject took no lock; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { waitForLockWaiter } from "./helpers/pg-test-engine.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { putPage } from "../src/core/pages.ts";
import { mergePage } from "../src/core/entity-merge.ts";
import { rejectDuplicatePair } from "../src/commands/dedupe.ts";
import { scanEntityNeighborhood } from "../src/core/entity-duplicates.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);

const person = (s: Storage, slug: string, title: string, truth: Record<string, unknown>) =>
  putPage(s, { slug, type: "person", title, compiled_truth: truth, markdown_body: `${title}.` });

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`dedupe reject lock (${name})`, () => {
  it("the recheck scan reads the pair and the pages sharing a key with it, nothing else", async () => {
    const db = await open();
    try {
      const s = db.storage;
      await person(s, "people/ana-a", "Ana Lee", { email: "ana@example.net", phone: "+1 (555) 010-0200" });
      await person(s, "people/ana-b", "Ana Lee", { email: "ANA@example.net" });
      await person(s, "people/ana-c", "Ana Lee Jr", { phones: ["+1 555 010 0200"] });
      await person(s, "people/other", "Bo Kim", { email: "bo@example.net" });
      const scan = await scanEntityNeighborhood(s.engine(), "default", ["people/ana-a", "people/ana-b"]);
      expect(scan.pages.map((p) => p.slug).sort()).toEqual(["people/ana-a", "people/ana-b", "people/ana-c"]);
    } finally {
      await db.close();
    }
  });

  // Two connections are needed to race: Postgres only.
  if (name !== "Postgres") return;
  it("a reject that starts while a merge of the pair holds its locks waits for the merge", async () => {
    const db = await open();
    try {
      const s = db.storage;
      await person(s, "people/lu-a", "Lu Park", { email: "lu@example.net" });
      await person(s, "people/lu-b", "Lu Park", { email: "lu@example.net" });
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      let entered!: () => void;
      const holding = new Promise<void>((r) => { entered = r; });
      const database = (await s.engine().query<{ d: string }>(`SELECT current_database() AS d`)).rows[0]!.d;
      const order: string[] = [];
      const merging = mergePage(s, "people/lu-b", "people/lu-a", { source_id: "default", recheck: async () => { entered(); await gate; return null; } })
        .then((r) => { order.push("merge"); return r; });
      await holding;
      const rejecting = rejectDuplicatePair(s, "default", "people/lu-a", "people/lu-b").then((r) => { order.push("reject"); return r; });
      try {
        await waitForLockWaiter(database, "the reject waits for the merge");
      } finally {
        release();
      }
      const [merged] = await Promise.all([merging, rejecting]);
      expect(merged.merged).toBe(true);
      expect(order).toEqual(["merge", "reject"]);
    } finally {
      await db.close();
    }
  });
});

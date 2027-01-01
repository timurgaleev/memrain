import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { walkFiles } from "../src/core/walk.ts";

// A write whose table is a template expression (`DELETE FROM ${table}`, quoted or not) may reach pages or
// facts too, so it is counted as `dynamic` and audited like a named one.
function writes(text: string): Record<string, number> {
  return [...text.matchAll(/\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:(pages|page_versions|entity_facts)\b|("?\$\{))/gi)]
    .reduce<Record<string, number>>((counts, match) => {
      const table = match[1] ? match[1].toLowerCase() : "dynamic";
      return { ...counts, [table]: (counts[table] ?? 0) + 1 };
    }, {});
}

const audited = {
  "core/admin-passkey-store.ts": { dynamic: 1, reason: "Reserves an admin sign-in challenge or code in its own table, one of a fixed pair; never pages or facts" },
  "core/capture-order.ts": { page_versions: 1, reason: "Marks the version a capture left on its page with the capture's place, inside that write's own transaction and lock; text, truth and version number unchanged" },
  "core/connectors/retention.ts": { pages: 2, page_versions: 1, entity_facts: 2, reason: "Hard delete of one account's connector page under slug locks, with its facts and a text-free receipt; retention detaches a hand-edited page instead, as a new version under the same locks; an upstream deletion soft-deletes through softDeleteLockedPage and marks the page's fence facts, as page_delete does" },
  "core/cut-text.ts": { pages: 1, reason: "Puts the mark of a safe text back on a page whose own last import had it, under the page's slug lock and in the transaction of the import that then replaces the page" },
  "core/cycle/consolidate-facts.ts": { entity_facts: 2, reason: "Consolidation state and retirement" },
  "core/cycle/embed-facts.ts": { entity_facts: 1, reason: "Deferred embedding only" },
  "core/cycle/recompute-salience.ts": { pages: 1, reason: "Derived salience only" },
  "core/entity-merge.ts": { entity_facts: 2, pages: 1, page_versions: 1, reason: "Locked merge, collision tombstones and audit history" },
  "core/entity-merge-record.ts": { pages: 1, dynamic: 4, reason: "Undo of a recorded merge under the merge's slug locks: puts back exactly the rows the merge record lists (facts, links, timeline rows, tags, aliases, withdrawals, redirects) table by table from a fixed list, only while each still holds what the merge wrote, and brings the folded page back" },
  "core/fact-withdrawals.ts": { entity_facts: 1, reason: "Claim withdrawal sweep" },
  "core/facts-rekey.ts": { entity_facts: 4, reason: "Moves the facts of a renamed or merged page to its new slug, inside that change's own transaction and locks" },
  "core/facts-recall.ts": { entity_facts: 2, reason: "Forget and duplicate withdrawal" },
  "core/facts-reconcile.ts": { entity_facts: 2, reason: "Scoped projection preserving unchanged rows" },
  "core/facts-relink.ts": { entity_facts: 1, reason: "Operator-run relink of a fact's entity_slug within its own source, under the target page lock, applied only with the preview's plan hash and recorded in fact_relink_receipts so --undo restores it; the fact text and the total count are unchanged" },
  "core/facts-replace.ts": { entity_facts: 1, reason: "Retire replaced facts" },
  "core/facts.ts": { entity_facts: 6, reason: "Validated append, dedup and attribution; a keep-quiet claim sets every copy of it in its source to private" },
  "core/generation.ts": { pages: 1, reason: "Derived generation counter only" },
  "core/last-retrieved.ts": { pages: 1, reason: "Retrieval metadata only" },
  "core/links.ts": { pages: 2, reason: "Inbound link count only" },
  "core/ontology-facts.ts": { entity_facts: 9, reason: "Validated dimensional writes and supersession; a newer value ends every older open one it is trusted to end, a value that is over is stored with its end, an older-dated one waits quarantined; a less trusted value is stored quarantined beside the current one, and a more trusted writer's same value replaces that waiting row" },
  "core/page-facts.ts": { entity_facts: 3, reason: "Marks a deleted page's fence facts, lifts the marks on restore and deletes the marked rows at the purge, each inside the page change's own transaction and locks" },
  "core/page-retype.ts": { pages: 1, reason: "Explicit type change" },
  "core/page-version-prune.ts": { page_versions: 2, reason: "Owner-run prune of the versions an approved preview named, after a verified export; restore re-inserts them exactly from that export" },
  "core/pages-purge.ts": { pages: 2, entity_facts: 1, dynamic: 1, reason: "Leftover rows of purged slugs, table by table from LEFTOVER_TABLES, never pages or facts. Expired soft-delete purge with transaction retry; retires the purged page's facts with a receipt" },
  "core/pages.ts": { pages: 6, page_versions: 7, dynamic: 1, reason: "Canonical page mutations under slug locks; a rename moves the rows of a fixed list of side tables, never pages or facts; seedFirstVersion records the page as it is as version 1 when it has no version yet" },
  "core/purge-leftovers.ts": { pages: 1, page_versions: 1, entity_facts: 1, dynamic: 1, reason: "The restore inserts each exported leftover table back by name. Restore from an operator's purge-leftovers export: earlier page text as a new version under slug locks, and un-retires exactly the exported purge facts" },
  "core/mail-tier-restamp.ts": { pages: 1, page_versions: 1, reason: "Operator-run mail tier restamp: truth only (ingest_tier and facts_extraction), under slug locks, applied only with the preview's plan hash, one new version per page by the page's last writer; body, content_hash and updated_at unchanged, so nothing re-extracts" },
  "core/speaker-backfill.ts": { pages: 1, page_versions: 1, reason: "Operator-run speaker marker backfill: truth only, under slug locks, applied only with the preview's plan hash, one new version per page by the importer's writer; body, content_hash and updated_at unchanged, so nothing re-extracts" },
  "core/synthesis/concepts.ts": { page_versions: 1, reason: "Under the page's slug lock, right after a concept page deleted with its sources comes back from other atoms: drops its earlier versions, which quote what was deleted" },
  "core/synthesis/derived-cleanup.ts": { pages: 1, page_versions: 2, entity_facts: 1, reason: "Purge cleanup of synthesis output under slug locks: a concept page rebuilt from its surviving atoms as a new version, its older versions dropped because they quote the purged text, and leftover facts retired with a receipt" },
  "core/transcripts/origin-repair.ts": { entity_facts: 1, reason: "Operator-gated attribution repair by exact source/session evidence; collisions roll back" },
  "core/trust-derived.ts": { pages: 3, reason: "Trust tier only: lowers a derived page to its least trusted input, never raises it" },
  "core/trust-proposals.ts": { entity_facts: 5, reason: "Owner decision on a trust proposal: accept applies the replacement, reject retires the less trusted fact; a waiting value a more trusted writer states is retired" },
  "core/demo-brain.ts": { dynamic: 1, reason: "Clears a member's own demo source from every source_id table, pages and facts included, when the member removes the demo" },
  "core/engine-copy.ts": { dynamic: 1, reason: "Engine move: copies every table, pages and facts included, into the target; a keyed table is written with ON CONFLICT DO UPDATE (or DO NOTHING when every column is the key), so rows already in the target are overwritten, and an unkeyed one is skipped when the target already holds rows" },
  "core/forgotten-erasure.ts": { dynamic: 1, reason: "Erases a forgotten subject: deletes exactly the selected closure rows, pages and facts included, child first, and refuses if the closure changed" },
  "core/indexer-tx.ts": { dynamic: 1, reason: "Repoints chunk ids in links, hot_memory, timeline_events and entity_facts when a document is re-keyed; the row content is unchanged" },
  "core/members.ts": { dynamic: 1, reason: "Binds a credential to a member in its own table (tokens, OAuth clients or enrollments); never pages or facts" },
  "core/marker-restamp.ts": { pages: 2, page_versions: 3, dynamic: 2, reason: "One-time restamp of redaction markers to their keyed form, pages under slug locks: only the markers' digits and the hashes made from the text change, so no version is added and updated_at stays; the by-name writes move a page's hash copies, an atom page's origin hash and single rows of every other table, facts included" },
  "core/secret-audit.ts": { dynamic: 1, reason: "Redacts a found secret in place in the row it was found in, pages and page versions included, guarded on the row being unchanged" },
  "core/write-gate-row-holds.ts": { dynamic: 1, reason: "Releases a held fact, take or timeline row into its own table (entity_facts, synth_takes or timeline_events)" },
  "eval/chronicle-harness.ts": { entity_facts: 1, reason: "Eval fixture seeding" },
};

describe("direct page and fact writers", () => {
  it("detects SQL variants without matching similarly named tables or reads", () => {
    expect(writes("insert\ninto pages(x); UPDATE page_versions; delete from entity_facts; UPDATE pages_archive; SELECT * FROM pages"))
      .toEqual({ pages: 1, page_versions: 1, entity_facts: 1 });
    expect(writes("UPDATE pages; DELETE FROM pages")).toEqual({ pages: 2 });
  });

  it("counts a write to a table named by a template expression", () => {
    const open = "$" + "{";
    expect(writes(`DELETE FROM ${open}table} WHERE id = 1; UPDATE ${open}t} SET x = 1; INSERT INTO\n${open}name} VALUES (1)`))
      .toEqual({ dynamic: 3 });
    expect(writes(`DELETE FROM "${open}table}" WHERE id = 1; INSERT INTO "${open}name}" VALUES (1)`)).toEqual({ dynamic: 2 });
    expect(writes(`SELECT * FROM ${open}table}; DELETE FROM pages_${open}suffix}`)).toEqual({});
  });

  it("requires an audit for every new writer and every changed write count", () => {
    const root = new URL("../src/", import.meta.url).pathname;
    const actual = Object.fromEntries([...walkFiles(root, { extensions: [".ts"], ignore: new Set() })]
      .map(file => [relative(root, file.path), writes(readFileSync(file.path, "utf8"))] as const)
      .filter(([, counts]) => Object.keys(counts).length > 0));
    const expected = Object.fromEntries(Object.entries(audited).map(([file, { reason, ...counts }]) => {
      expect(reason.length).toBeGreaterThan(0);
      return [file, counts];
    }));
    expect(actual).toEqual(expected);
  });
});

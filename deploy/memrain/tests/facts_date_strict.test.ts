/**
 * A fact date that is not an unambiguous ISO date is refused instead of being
 * guessed by the JavaScript date parser ("03/04/2026" is March 4 or April 3,
 * "2026-02-30" is no day at all, "next friday" used to be dropped silently).
 *
 * Value: protects=add_fact valid_from and the fact `since` filter accept only ISO dates/instants;
 * fails_when=either goes back to new Date() guessing; why_new=no test passed an ambiguous date; seam=none
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { addFact, listFacts } from "../src/core/facts.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";

let tmp: string;
let storage: Storage;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-fact-dates-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const add = (valid_from: string) => addFact(storage, { entity_slug: "people/dates", fact: `claim from ${valid_from}`, valid_from });

describe("fact dates", () => {
  it("refuses an ambiguous or impossible valid_from", async () => {
    for (const bad of ["03/04/2026", "2026-02-30", "next friday", "March 4", "2026"]) {
      await expect(add(bad)).rejects.toMatchObject({ code: "invalid_params" });
    }
  });

  it("keeps ISO dates and instants", async () => {
    const day = await add("2026-03-04");
    const instant = await add("2026-03-04T23:30:00-02:00");
    const rows = await listFacts(storage, "people/dates", { decay: false, order: "recency" });
    const byId = new Map(rows.map(r => [r.id, r.valid_from]));
    expect(String(byId.get(day.id!))).toContain("2026-03-04");
    expect(String(byId.get(instant.id!))).toContain("2026-03-05");
  });

  it("refuses an ambiguous since on fact reads", async () => {
    await expect(listFacts(storage, "people/dates", { since: "03/04/2026" })).rejects.toThrow();
    expect(await listFacts(storage, "people/dates", { since: "2026-01-01" })).toBeArray();
    // A timestamp as Postgres renders it (`written_at::text`) round-trips.
    expect(await listFacts(storage, "people/dates", { since: "2026-01-01 10:00:00.123456+00" })).toBeArray();
  });

  // Value: protects=entity_facts answers a bad since with the invalid_params envelope;
  // fails_when=the fact read throws a plain Error (an internal error to the caller); why_new=only the core read was tested; seam=none
  it("entity_facts refuses an ambiguous since with invalid_params", async () => {
    const r = await dispatchTool(storage, { name: "entity_facts", arguments: { entity_slug: "people/dates", since: "03/04/2026" } }, {});
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.content[0]!.text).error).toBe("invalid_params");
  });

  it("anchors a Postgres-style whole-hour offset in UTC", async () => {
    const r = await add("2026-03-04 23:30:00-02");
    const rows = await listFacts(storage, "people/dates", { decay: false, order: "recency" });
    expect(String(rows.find(f => f.id === r.id)?.valid_from)).toContain("2026-03-05");
  });
});

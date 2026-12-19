/**
 * Source atom policy (migration 231, synthesis/source-atom-policy.ts): a source
 * with extract_atoms off and documents older than MEMRAIN_ATOMS_SINCE never
 * reach the atom extractor's model; a cutoff that does not parse stops the
 * phase instead of opening the backlog.
 *
 * Value: protects=a source the operator turned off is never read or paid for by extract_atoms, and the cutoff
 * bounds a first run; fails_when=discovery ignores the flag or the cutoff, or a bad cutoff reads everything;
 * why_new=only kind=code was excluded; seam=none
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { extractAtomsPhase } from "../src/core/synthesis/atoms.ts";
import { atomsSince, setSourceExtractAtoms } from "../src/core/synthesis/source-atom-policy.ts";
import type { LlmFn } from "../src/core/llm/haiku.ts";

let tmp: string;
let storage: Storage;
let engine: Engine;
const saved = process.env["MEMRAIN_ATOMS_SINCE"];

beforeEach(async () => {
  delete process.env["MEMRAIN_ATOMS_SINCE"];
  tmp = mkdtempSync(join(tmpdir(), "memrain-atom-policy-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  engine = storage.engine();
  for (const id of ["notes-a", "notes-b"]) {
    await engine.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ($1, 'vault', $2)`, [id, `/${id}/`]);
  }
});
afterEach(async () => {
  if (saved === undefined) delete process.env["MEMRAIN_ATOMS_SINCE"];
  else process.env["MEMRAIN_ATOMS_SINCE"] = saved;
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function seedDoc(id: string, sourceId: string, effective: string): Promise<void> {
  await engine.query(
    `INSERT INTO documents (id, source_path, title, source_id, effective_date) VALUES ($1, $2, $1, $3, $4::date)`,
    [id, `/${sourceId}/${id}.md`, sourceId, effective],
  );
  await engine.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ($1, $2, 0, $3)`,
    [`${id}c0`, id, `${id} `.repeat(200)]);
}

function counting() {
  const calls: string[] = [];
  const fn: LlmFn = async (input) => {
    calls.push(/^Source: (\S+)/.exec(input.user)?.[1] ?? "?");
    return { text: "[]", modelId: "fake-nova" };
  };
  return { fn, calls };
}

describe("source atom policy", () => {
  it("leaves out every document of a source that turned atoms off", async () => {
    await seedDoc("a1", "notes-a", "2026-12-01");
    await seedDoc("b1", "notes-b", "2026-12-01");
    expect((await setSourceExtractAtoms(engine, "notes-b", false)).extract_atoms).toBe(false);
    const llm = counting();
    const r = await extractAtomsPhase(engine, { llmFn: llm.fn });
    expect(llm.calls).toEqual(["a1"]);
    expect(r.documentsScanned).toBe(1);

    await setSourceExtractAtoms(engine, "notes-b", true);
    await extractAtomsPhase(engine, { llmFn: llm.fn });
    expect(llm.calls).toEqual(["a1", "b1"]);
  });

  it("reads only documents dated from MEMRAIN_ATOMS_SINCE on", async () => {
    await seedDoc("old", "notes-a", "2025-01-10");
    await seedDoc("new", "notes-a", "2026-12-10");
    process.env["MEMRAIN_ATOMS_SINCE"] = "2026-06-01";
    const llm = counting();
    await extractAtomsPhase(engine, { llmFn: llm.fn });
    expect(llm.calls).toEqual(["new"]);
  });

  it("a cutoff that does not parse stops the phase before any call", async () => {
    await seedDoc("new", "notes-a", "2026-12-10");
    process.env["MEMRAIN_ATOMS_SINCE"] = "last tuesday'; DROP TABLE documents; --";
    const llm = counting();
    const r = await extractAtomsPhase(engine, { llmFn: llm.fn });
    expect(llm.calls).toEqual([]);
    expect(r.errors.join(" ")).toContain("MEMRAIN_ATOMS_SINCE");
  });

  it("parses dates and timestamps, and refuses anything else", () => {
    expect(atomsSince(undefined)).toEqual({ since: null });
    expect(atomsSince("2026-06-01")).toEqual({ since: "2026-06-01T00:00:00.000Z" });
    expect(atomsSince("2026-06-01T12:30:00Z")).toEqual({ since: "2026-06-01T12:30:00.000Z" });
    expect("error" in atomsSince("2026-13-45")).toBe(true);
    expect("error" in atomsSince("yesterday")).toBe(true);
    expect("error" in atomsSince("2026-02-31")).toBe(true);
  });
});

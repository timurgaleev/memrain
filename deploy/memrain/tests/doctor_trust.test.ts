/**
 * Doctor additions: held writes whose page is gone, trust tiers and waiting
 * proposals, derived rows from an unpriced model, and `--priority p0`.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { checkTrustTiers, checkUnpricedDerivedModels, checkWriteGateHoldsStranded } from "../src/core/doctor-trust.ts";
import { checkPriority, KNOWN_CHECK_NAMES, P0_CHECK_NAMES } from "../src/core/doctor-categories.ts";
import { runDoctor } from "../src/commands/doctor.ts";
import { restoreExitCode } from "./helpers/exit-code.ts";

const tmp = mkdtempSync(join(tmpdir(), "memrain-doctor-trust-"));
const dbPath = join(tmp, "brain.pglite");
let storage: Storage;

beforeAll(async () => {
  storage = new Storage({ dbPath });
  await storage.init();
});
afterAll(async () => {
  await storage.close().catch(() => {});
  rmSync(tmp, { recursive: true, force: true });
});

const hold = (slug: string) => storage.engine().query(
  `INSERT INTO write_gate_row_holds (kind, source_id, slug, fingerprint, detector_version, origin, tier, reason_families, payload)
   VALUES ('fact', 'default', $1, md5($1), 'v1', 'agent', 'agent', ARRAY['instruction'], '{}')`, [slug]);

describe("write-gate-holds-stranded", () => {
  it("warns only for a hold whose page was soft-deleted", async () => {
    const e = storage.engine();
    await putPage(storage, { slug: "people/live", markdown_body: "here" });
    await putPage(storage, { slug: "people/gone", markdown_body: "soon gone" });
    await hold("people/live");
    await hold("people/never");
    expect((await checkWriteGateHoldsStranded(e)).status).toBe("ok");
    expect((await checkWriteGateHoldsStranded(e)).detail).toContain("1 wait for a page that does not exist");
    await hold("people/gone");
    await e.query(`UPDATE pages SET deleted_at = now() WHERE slug = 'people/gone'`);
    const r = await checkWriteGateHoldsStranded(e);
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("1 of 3 held row(s) wait for a soft-deleted page");
    expect(r.detail).toContain("default:people/gone");
  });

  it("finds the page in another source, since a page slug is global", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('other', 'other', 'other/') ON CONFLICT DO NOTHING`);
    await e.query(
      `INSERT INTO write_gate_row_holds (kind, source_id, slug, fingerprint, detector_version, origin, tier, reason_families, payload)
       VALUES ('fact', 'other', 'people/gone', 'fp-other', 'v1', 'agent', 'agent', ARRAY['instruction'], '{}')`);
    const r = await checkWriteGateHoldsStranded(e);
    expect(r.detail).toContain("2 of 4 held row(s) wait for a soft-deleted page");
    await e.query(`DELETE FROM write_gate_row_holds WHERE source_id = 'other'`);
  });

  it("follows a slug redirect to the live page", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'people/gone', 'people/live')`);
    expect((await checkWriteGateHoldsStranded(e)).status).toBe("ok");
  });
});

describe("trust-tiers", () => {
  it("counts tiers and warns on a proposal waiting over a week", async () => {
    const e = storage.engine();
    const ok = await checkTrustTiers(e);
    expect(ok.status).toBe("ok");
    expect(ok.detail).toContain("pages:");
    const a = (await e.query<{ id: number }>(`INSERT INTO entity_facts (entity_slug, fact) VALUES ('p/x', 'a') RETURNING id`)).rows[0]!.id;
    const b = (await e.query<{ id: number }>(`INSERT INTO entity_facts (entity_slug, fact) VALUES ('p/x', 'b') RETURNING id`)).rows[0]!.id;
    await e.query(`INSERT INTO trust_proposals (action, guard, source_id, target_id, related_id, before_state) VALUES ('supersede_fact', 'replaces', 'default', $1, $2, '{}')`, [a, b]);
    expect((await checkTrustTiers(e)).status).toBe("ok");
    await e.query(`UPDATE trust_proposals SET created_at = now() - interval '8 days'`);
    const r = await checkTrustTiers(e);
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("1 for over 7 days");
  });
});

describe("derived-unpriced-model", () => {
  it("names a model with no price and ignores markers that are not models", async () => {
    const e = storage.engine();
    const atom = (key: string, model: string) => e.query(
      `INSERT INTO synth_atoms (atom_key, source_ref, source_hash, title, body, model_id) VALUES ($1, 'doc', 'h', 't', 'b', $2)`, [key, model]);
    await atom("k1", "deterministic");
    await atom("k2", "eu.anthropic.claude-haiku-4-5-20251001-v1:0");
    expect((await checkUnpricedDerivedModels(e)).status).toBe("ok");
    await atom("k3", "acme.mystery-model-v9");
    const r = await checkUnpricedDerivedModels(e);
    expect(r.status).toBe("warn");
    expect(r.detail).toContain("acme.mystery-model-v9 (1 row(s) in synth_atoms)");
  });
});

describe("doctor --priority p0", () => {
  it("tags only categorized checks as p0", () => {
    for (const name of P0_CHECK_NAMES) expect(KNOWN_CHECK_NAMES.has(name), name).toBe(true);
    expect(checkPriority("secret-exposure")).toBe("p0");
    expect(checkPriority("trust-tiers")).toBe("p1");
    expect(checkPriority("oauth-client-hygiene")).toBe("p0");
  });

  it("prints only p0 checks, and refuses another value", async () => {
    const cfgDir = join(tmp, "cfg");
    mkdirSync(cfgDir, { recursive: true });
    const cfgPath = join(cfgDir, "config.json");
    writeFileSync(cfgPath, JSON.stringify({
      database: { type: "pglite", path: join(tmp, "doctor.pglite") },
      embedding: { provider: "bedrock-titan", model: "amazon.titan-embed-text-v2:0", region: "eu-west-1" },
      storage: {},
    }));
    const captured: string[] = [];
    const origLog = console.log;
    const prevExit = process.exitCode;
    console.log = (...args: unknown[]) => { captured.push(args.map(String).join(" ")); };
    try {
      await runDoctor({ configPath: cfgPath, argv: ["--priority", "p0"] });
    } finally {
      console.log = origLog;
      restoreExitCode(prevExit);
    }
    const parsed = JSON.parse(captured.join("\n")) as { checks: Array<{ name: string; priority: string }> };
    expect(parsed.checks.length).toBeGreaterThan(0);
    expect(parsed.checks.every((c) => c.priority === "p0")).toBe(true);
    expect(parsed.checks.some((c) => c.name === "pglite")).toBe(true);
    await expect(runDoctor({ configPath: cfgPath, argv: ["--priority", "p2"] })).rejects.toThrow("--priority takes p0");
    await expect(runDoctor({ configPath: cfgPath, argv: ["--priority", "p0", "--priority=p2"] })).rejects.toThrow("--priority takes p0");
  });
});

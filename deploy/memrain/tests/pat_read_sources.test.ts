/**
 * `auth permissions <name> set-read-sources a,b,c` changed a personal access
 * token's read list. Every brain reads through collections since migration
 * 221, so the list no longer decides what a token reads: the command refuses,
 * dry run or not, and changes nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { OAuthProvider, type GrantActor } from "../src/core/oauth-provider.ts";
import { registerSource } from "../src/core/sources.ts";

const OPS: GrantActor = { actor: "ops", via: "cli" };
let tmp: string;
let storage: Storage;
let provider: OAuthProvider;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-pat-read-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  for (const id of ["team", "calendar", "mail"]) {
    await registerSource(storage.engine(), { id, kind: "other", pathPrefix: `tenant:${id}` });
  }
  provider = new OAuthProvider({ engine: storage.raw() });
}, 30_000);

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
}, 30_000);

async function mint(name: string, permissions: Record<string, unknown>) {
  const token = "memrain_" + randomBytes(24).toString("hex");
  const r = await storage.raw().query<{ id: number }>(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb) RETURNING id`,
    [name, createHash("sha256").update(token).digest("hex"), permissions],
  );
  return { token, id: Number(r.rows[0]!.id) };
}

describe("set-read-sources", () => {
  // Value: protects=the old per-token read list cannot be edited into meaning anything again: a change and its dry run
  // are both refused with access_model_collections and leave the row and its revision as they were; fails_when=the
  // list is written (and read by a stale path) or the refusal changes a row.
  it("refuses, dry run or not, and changes nothing", async () => {
    await mint("laptop", { takes_holders: ["world"], source_id: ["team"] });
    const row = async () => (await storage.raw().query(`SELECT permissions, grant_revision FROM access_tokens WHERE name = 'laptop'`)).rows;
    const before = await row();
    await expect(provider.setPatReadSources("laptop", ["team", "calendar"], OPS)).rejects.toThrow("access_model_collections");
    await expect(provider.setPatReadSources("laptop", ["team", "calendar"], OPS, { dryRun: true })).rejects.toThrow("access_model_collections");
    expect(await row()).toEqual(before);
  });
});

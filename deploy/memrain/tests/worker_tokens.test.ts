/**
 * Scoped worker tokens and their receipts: a token on the lookup surface calls
 * only search, query, page_get and get_chunks, stops at its expiry, and every
 * lookup it makes leaves a receipt with the page slugs it got.
 * Value: protects=a worker token handed to a short job cannot write, spend or outlive its TTL, and the owner can
 * see what it read; fails_when=an expired token verifies, a write or paid tool is callable, a lookup leaves no
 * receipt, or a receipt carries the query text; why_new=new surface, column and table; seam=OAuthProvider +
 * dispatchTool over PGLite.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { InvalidTokenError, OAuthProvider } from "../src/core/oauth-provider.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { putPage } from "../src/core/pages.ts";
import { readReceipts, slugsInResult } from "../src/core/worker-receipts.ts";
import { toolOnSurface } from "../src/mcp/surface.ts";
import { applyCreationScope } from "../src/core/collections.ts";
import { collect } from "./helpers/collections.ts";
import { registerSource } from "../src/core/sources.ts";

let tmp: string;
let storage: Storage;
let provider: OAuthProvider;

async function mint(name: string, expiresAt: Date | null): Promise<string> {
  const token = `memrain_${name}_${"0".repeat(40)}`;
  await storage.raw().query(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions, tool_surface, expires_at) VALUES ($1, $2, '{read}', $3::jsonb, 'lookup', $4)`,
    [name, createHash("sha256").update(token, "utf8").digest("hex"), { source_id: "default", takes_holders: ["world"] }, expiresAt?.toISOString() ?? null],
  );
  // What `memrain auth worker` does after the insert: reads through the owner's open collections.
  await storage.engine().transaction((tx) => applyCreationScope(tx, { kind: "token", id: name }, undefined, { actor: "test", via: "cli" }));
  return token;
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-worker-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  provider = new OAuthProvider({ engine: storage.raw() });
  await putPage(storage, { slug: "notes/apollo-plan", type: "note", markdown_body: "The apollo plan ships in March.", written_by: "test" });
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("worker tokens", () => {
  it("the lookup surface holds exactly the four lookup tools", () => {
    for (const t of ["search", "query", "page_get", "get_chunks"]) expect(toolOnSurface(t, "lookup")).toBe(true);
    for (const t of ["page_put", "think", "whoami", "add_fact", "extract_facts", "submit_agent", "request_tools"]) expect(toolOnSurface(t, "lookup")).toBe(false);
  });

  it("verifies until its expiry, then refuses", async () => {
    const live = await mint("w-live", new Date(Date.now() + 3600_000));
    const info = await provider.verifyAccessToken(live);
    expect(info.toolSurface).toBe("lookup");
    expect(info.scopes).toEqual(["read"]);
    expect(info.expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3600);
    const dead = await mint("w-dead", new Date(Date.now() - 1000));
    await expect(provider.verifyAccessToken(dead)).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it("reads only the sources it was minted for, even where open collections hold more", async () => {
    await registerSource(storage.engine(), { id: "notes-x", kind: "other", pathPrefix: "tenant:notes-x" });
    await collect(storage.engine(), "open-all", ["default", "notes-x"], { visibility: "open" });
    const info = await provider.verifyAccessToken(await mint("w-narrow", new Date(Date.now() + 3600_000)));
    expect(info.allowedSources).toEqual(["default"]);
  });

  it("refuses tools off the surface and leaves a receipt per lookup, slugs only", async () => {
    // The grant a verified worker token carries (collections resolve its read set; here it reads `default`).
    const verified = await provider.verifyAccessToken(await mint("w-job", new Date(Date.now() + 3600_000)));
    const info = { ...verified, allowedSources: ["default"], isPublic: false };
    const put = await dispatchTool(storage, { name: "page_put", arguments: { slug: "notes/x", markdown_body: "x" } }, { authInfo: info });
    expect(put.isError).toBe(true);
    const got = await dispatchTool(storage, { name: "page_get", arguments: { slug: "notes/apollo-plan" } }, { authInfo: info });
    expect(got.isError).toBeFalsy();
    await dispatchTool(storage, { name: "search_exact", arguments: { query: "apollo" } }, { authInfo: info });
    const receipts = await readReceipts(storage.raw(), { since: new Date(Date.now() - 60_000), limit: 10 });
    expect(receipts.map((r) => [r.tool, r.slugs, r.token_name])).toEqual([["page_get", ["notes/apollo-plan"], "w-job"]]);
    expect(JSON.stringify(receipts)).not.toContain("apollo plan ships");
    // `memrain auth receipts <name>` reads them by the principal a token's calls carry.
    expect((await readReceipts(storage.raw(), { principal: "client:w-job", since: new Date(Date.now() - 60_000), limit: 10 })).length).toBe(1);
  });

  it("collects slugs from nested results, capped", () => {
    expect(slugsInResult({ results: [{ slug: "a" }, { page: { slug: "b" } }, { slug: "a" }] })).toEqual(["a", "b"]);
    // search hits name their page by sourcePath, chunks by source_path.
    expect(slugsInResult({ results: [{ chunkId: "c1", sourcePath: "page://default/notes/a" }], chunks: [{ source_path: "page://default/notes/b" }] }))
      .toEqual(["page://default/notes/a", "page://default/notes/b"]);
    expect(slugsInResult({ results: Array.from({ length: 80 }, (_, i) => ({ slug: `s${i}` })) }).length).toBe(50);
  });
});

/**
 * What migration 221 turned off answers with a clear refusal and changes
 * nothing: `memrain collections plan|switch|rollback` (nothing to switch from
 * or back to), the admin switch and rollback routes and the old source
 * share/unshare/unrestrict routes.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { registerSource } from "../src/core/sources.ts";
import { runCollections } from "../src/commands/collections.ts";
import { handleAdminAccess } from "../src/http/admin-access.ts";

setDefaultTimeout(60_000);

let tmp: string;
let storage: Storage;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-legacy-entry-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const e = storage.engine();
  for (const m of ["alice", "bob"]) await registerSource(e, { id: `person-${m}`, kind: "other", pathPrefix: `/person-${m}` });
});
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("the switch and its rollback are gone", () => {
  // Value: protects=an operator who types the old commands learns they are gone, before anything opens the database;
  // fails_when=a removed subcommand runs, migrates, or exits 0.
  it("collections plan, switch and rollback exit 1 with legacy_removed", async () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const sub of ["plan", "switch", "rollback"]) {
        err.mockClear();
        expect(await runCollections({ sub, args: [], apply: true, configPath: join(tmp, "no-such-config.json") })).toBe(1);
        expect(String(err.mock.calls[0]?.[0])).toContain("legacy_removed");
      }
    } finally { err.mockRestore(); }
  });

  // Value: protects=the admin switch, rollback and preview routes cannot run the removed code, and the old per-source
  // share routes are not served; fails_when=a route answers 200 or reaches a dropped table.
  it("admin switch, rollback and share routes are refused", async () => {
    for (const [method, path] of [["POST", "/admin/api/access/switch"], ["POST", "/admin/api/access/rollback"], ["GET", "/admin/api/access/switch-preview"]] as const) {
      const url = new URL(`https://brain.example.test${path}`);
      const res = await handleAdminAccess(new Request(url.href, method === "POST" ? { method, body: JSON.stringify({ dry_run: true }) } : { method }), url, storage);
      expect({ path, status: res?.status, body: await res?.json() }).toEqual({ path, status: 410, body: expect.objectContaining({ error: "legacy_removed" }) });
    }
    for (const verb of ["share", "unshare", "unrestrict"]) {
      const url = new URL(`https://brain.example.test/admin/api/sources/person-bob/${verb}`);
      expect(await handleAdminAccess(new Request(url.href, { method: "POST", body: JSON.stringify({ team: true }) }), url, storage)).toBeNull();
    }
  });
});

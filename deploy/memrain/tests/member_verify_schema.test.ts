/**
 * The verifier on a schema stopped between migrations 162 and 164.
 *
 * Member bindings exist (162) but the tool_surface column does not (164), and
 * there is no access state (218) yet. Since 221 the verifier reads only
 * through collections, so on such a schema it refuses every key (fail
 * closed); above all, a disabled member's key never verifies.
 */
import { afterAll, beforeAll, expect, it } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { discoverMigrations, revertMigration } from "../src/core/migrate.ts";
import { InvalidTokenError, OAuthProvider } from "../src/core/oauth-provider.ts";

let tmp: string;
let storage: Storage;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-member-schema-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  for (const id of discoverMigrations().map((m) => m.id).filter((m) => m >= 164).sort((a, b) => b - a)) {
    await revertMigration(storage.engine(), id);
  }
}, 30_000);

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
}, 30_000);

it("refuses every key, a disabled member's included, on a schema from before collections", async () => {
  const e = storage.engine();
  const token = "memrain_" + randomBytes(24).toString("hex");
  await e.query(`INSERT INTO access_tokens (name, token_hash, scopes) VALUES ('k', $1, ARRAY['read'])`, [
    createHash("sha256").update(token).digest("hex"),
  ]);
  // The member commands read tables added after 164, so the rows are written directly.
  await e.query(`INSERT INTO members (id) VALUES ('alice')`);
  await e.query(`UPDATE access_tokens SET member_id = 'alice' WHERE name = 'k'`);
  const provider = new OAuthProvider({ engine: e });
  await expect(provider.verifyAccessToken(token)).rejects.toThrow("access_unresolved");
  await e.query(`UPDATE members SET status = 'disabled', updated_at = now() WHERE id = 'alice'`);
  await expect(provider.verifyAccessToken(token)).rejects.toBeInstanceOf(InvalidTokenError);
});

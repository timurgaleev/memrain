/**
 * D3: the flows that mint a credential ask for its scope and record it in
 * collections mode (core/collections.ts applyCreationScope): the admin API key
 * mint takes `reads` (default by binding). Before the switch it records
 * nothing and answers as it always did.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { createAdminAuth } from "../src/http/admin.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";

const BOOT = "boot-secret";
let tmp: string;
let storage: Storage;
let auth: ReturnType<typeof createAdminAuth>;
let cookie: string;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-creation-scope-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  auth = createAdminAuth({ bootstrapToken: BOOT });
  const login = await auth.handleAuthRoute(
    new Request("http://localhost:8080/admin/login", { method: "POST", body: JSON.stringify({ token: BOOT }) }),
    new URL("http://localhost:8080/admin/login"),
  );
  cookie = (login!.headers.get("Set-Cookie") ?? "").split(";")[0]!;
});
afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function mint(body: Record<string, unknown>): Promise<Response> {
  const path = "/admin/api/api-keys";
  const res = await handleAdminApi(
    new Request(`http://localhost:8080${path}`, { method: "POST", body: JSON.stringify(body), headers: { cookie } }),
    new URL(`http://localhost:8080${path}`),
    { storage, requireAdmin: auth.requireAdmin, sessionFresh: auth.sessionFresh, signGrantPlan: auth.signGrantPlan },
  );
  return res!;
}

async function scope(id: string) {
  const e = storage.engine();
  return {
    mode: (await e.query<{ mode: string }>(`SELECT mode FROM credential_scopes WHERE credential_kind = 'token' AND credential_id = $1`, [id])).rows[0]?.mode ?? null,
    grants: (await e.query<{ c: string }>(`SELECT collection_id AS c FROM collection_grants WHERE grantee_kind = 'token' AND grantee_id = $1 ORDER BY 1`, [id])).rows.map((r) => r.c),
  };
}

describe("a new credential's scope", () => {
  // Value: protects=the admin key mint records the chosen scope (default all-open for the owner, `none` only when
  // asked) and refuses a bad `reads`; fails_when=the mint skips the scope (a new chat silently reads nothing).
  it("records the admin key mint's choice", async () => {
    expect((await mint({ name: "bad", source: "default", reads: "everything" })).status).toBe(400);
    const owner = await mint({ name: "chat", source: "default" });
    expect(((await owner.json()) as { reads?: unknown }).reads).toEqual({ mode: "all_open", grants: [] });
    expect(await scope("chat")).toEqual({ mode: "all_open", grants: [] });
    await mint({ name: "quiet", source: "default", reads: "none" });
    expect(await scope("quiet")).toEqual({ mode: "selected", grants: [] });
    // An unscoped key (no source) is outside collections: no scope, and `reads` is refused rather than ignored.
    expect((await mint({ name: "everything", reads: "all-open" })).status).toBe(400);
  });
});

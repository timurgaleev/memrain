/**
 * An app reads from its first call. Since every brain reads through
 * collections, a credential without a scope signs in and finds nothing, so
 * every way to let an app in must give it one:
 *
 *   POST /admin/api/register-client   the owner's app is the owner's at once
 *   bindCredential                    an app of nobody gets its scope with its person
 *   enrollment replaced               the new code reads what the old one read
 */
import { afterEach, beforeEach, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collect, readsExactly } from "./helpers/collections.ts";
import { Storage } from "../src/core/storage.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { registerSource } from "../src/core/sources.ts";
import { addMember, bindCredential, type MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { createAdminAuth } from "../src/http/admin.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);
const ORIGIN = "https://acme.example.test";
const OPS: MemberActor = { actor: "ops", via: "cli" };
const NOTHING = ["__memrain_no_source__"];
const KEYS = ["MEMRAIN_OAUTH_REQUIRE_LOGIN"] as const;
const saved = KEYS.map((k) => [k, process.env[k]] as const);

let tmp: string;
let storage: Storage;
let e: Engine;
let provider: OAuthProvider;

beforeEach(async () => {
  for (const k of KEYS) delete process.env[k];
  tmp = mkdtempSync(join(tmpdir(), "memrain-new-app-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  e = storage.engine();
  provider = new OAuthProvider({ engine: e });
  for (const id of ["wiki", "private"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
  await collect(e, "wiki", ["wiki"], { visibility: "open" });
  await collect(e, "private", ["private"], { visibility: "restricted" });
});
afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
  for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

async function person(id: string): Promise<void> {
  await registerSource(e, { id: `person-${id}`, kind: "vault", pathPrefix: `/person-${id}` });
  await addMember(e, id, { personalSource: `person-${id}` }, OPS);
}

/** What /admin does on "Add an app"; a machine app, so the test can sign it in by itself. */
async function addApp(name = "Claude"): Promise<{ client_id: string; client_secret: string }> {
  const auth = createAdminAuth({ bootstrapToken: "boot" });
  const login = await auth.handleAuthRoute(new Request(`${ORIGIN}/admin/login`, { method: "POST", body: JSON.stringify({ token: "boot" }) }), new URL(`${ORIGIN}/admin/login`));
  const url = new URL(`${ORIGIN}/admin/api/register-client`);
  const res = await handleAdminApi(new Request(url.href, {
    method: "POST", headers: { cookie: (login!.headers.get("Set-Cookie") ?? "").split(";")[0]! }, body: JSON.stringify({ name, scopes: "read write" }),
  }), url, { storage, requireAdmin: auth.requireAdmin, sessionFresh: auth.sessionFresh, signGrantPlan: auth.signGrantPlan });
  expect(res!.status).toBe(200);
  return await res!.json() as { client_id: string; client_secret: string };
}

async function reads(app: { client_id: string; client_secret: string }) {
  const { access_token } = await provider.exchangeClientCredentials(app.client_id, app.client_secret, "read");
  const info = await provider.verifyAccessToken(access_token);
  return { member: info.memberId ?? null, sources: [...(info.allowedSources ?? [])].sort() };
}

/** What a redeemed enrollment reads, asked as the verifier does. */
async function codeReads(id: string): Promise<string[]> {
  const { readCredentialCollections } = await import("../src/core/collection-access.ts");
  const member = (await e.query<{ m: string | null }>(`SELECT member_id AS m FROM oauth_enrollments WHERE id = $1`, [id])).rows[0]!.m;
  return [...(await readCredentialCollections(e, { kind: "enrollment", id, member })).reads].sort();
}

// Value: protects=an app that signs in and answers; fails_when=a client is registered without a scope.
it("an app added in Admin reads what new apps read, for a named owner and for nobody named", async () => {
  expect(await reads(await addApp())).toEqual({ member: null, sources: ["wiki"] });
  await person("erin");
  await setOwner(e, "erin");
  expect(await reads(await addApp())).toEqual({ member: "erin", sources: ["wiki"] });
});

it("an app of nobody without a scope gets one with its person, and one somebody narrowed stays narrow", async () => {
  await person("erin");
  await setOwner(e, "erin");
  const bare = await provider.registerClientManual("Old", ["client_credentials"], "read", [], "default");
  const old = { client_id: bare.clientId, client_secret: bare.clientSecret! };
  expect((await reads(old)).sources).toEqual(NOTHING);
  await bindCredential(e, "erin", { kind: "client", id: old.client_id }, OPS);
  expect(await reads(old)).toEqual({ member: "erin", sources: ["wiki"] });
  const made = await provider.registerClientManual("Narrow", ["client_credentials"], "read", [], "default");
  await readsExactly(e, { kind: "client", id: made.clientId }, []);
  await bindCredential(e, "erin", { kind: "client", id: made.clientId }, OPS);
  expect((await reads({ client_id: made.clientId, client_secret: made.clientSecret! })).sources).toEqual(NOTHING);
});

it("a new code reads what the old one read, only for the same person, and dies when the operator cuts the old one off", async () => {
  await person("erin");
  await setOwner(e, "erin");
  const clientId = (await provider.registerClientManual("Shared", ["authorization_code"], "read", ["https://example.test/cb"], "default", undefined, "none", undefined, "enrollment")).clientId;
  const old = await provider.issueEnrollment({ sourceId: "wiki", clientId });
  await provider.claimEnrollment(old.code, clientId);
  const early = await provider.issueEnrollment({ replaces: old.id });
  await bindCredential(e, "erin", { kind: "enrollment", id: old.id }, OPS);
  const late = await provider.issueEnrollment({ replaces: old.id });
  await provider.claimEnrollment(early.code, clientId);
  expect(await codeReads(early.id)).toEqual([]);
  await provider.claimEnrollment(late.code, clientId);
  expect(await codeReads(late.id)).toEqual(["wiki"]);
  const next = await provider.issueEnrollment({ replaces: late.id });
  await provider.revokeGrant(late.id);
  expect(await provider.claimEnrollment(next.code, clientId)).toBeUndefined();
  await expect(provider.issueEnrollment({ replaces: late.id, federatedRead: ["wiki"] })).rejects.toThrow("under Permissions");
});

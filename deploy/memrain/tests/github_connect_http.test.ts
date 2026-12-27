/**
 * The GitHub connect routes (member-parity plan T6.3): the owner pastes a
 * fine-grained token into a github source from /admin and picks which
 * repositories the account syncs through a repository picker that reads the
 * account's own token. The owner never lists repositories with a member's
 * token. The token is never echoed. No request leaves the process.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { collect } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { fineToken, githubFetch, issues, type GithubWorld } from "./helpers/github-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { disableMember, type MemberActor } from "../src/core/members.ts";
import { ensureMemberSource } from "../src/core/member-sources.ts";
import { sharedRepoListCache } from "../src/core/connectors/repo-list-cache.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, getAccount, readCredential, setAccountConfig } from "../src/core/connectors/accounts.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { githubProvider } from "../src/core/connectors/github-account.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import { handleAdminConnectors, RepoListCache, type AdminConnectorDeps } from "../src/http/admin-connectors.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60_000);

const ORIGIN = "https://team.example.test";
const OPS: MemberActor = { actor: "ops", via: "cli" };
const kek = kekFromBytes(randomBytes(32));
const OWNER_TOKEN = fineToken("owner");

function registry(): ProviderRegistry {
  const r = new ProviderRegistry();
  r.registerApiKey(githubProvider());
  return r;
}

function world(): GithubWorld {
  return {
    calls: [],
    tokens: {
      [OWNER_TOKEN]: { login: "owner-gh", repos: { "acme/widgets": issues(2), "acme/ops": issues(1) } },
    },
  };
}

function adminDeps(storage: Storage, w: GithubWorld, extra: Partial<AdminConnectorDeps> = {}): AdminConnectorDeps {
  return {
    storage, publicUrl: ORIGIN, adminSessionId: () => "sess-1", status: () => ({ enabled: true, kekId: kek.id, reason: null }),
    kek: () => kek, providers: registry(), fetch: githubFetch(w), env: {}, ...extra,
  };
}

async function admin(method: string, path: string, body: unknown, d: AdminConnectorDeps): Promise<Response> {
  const req = new Request(`${ORIGIN}${path}`, {
    method, headers: { origin: ORIGIN, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const res = await handleAdminConnectors(req, new URL(req.url), d);
  if (!res) throw new Error(`not handled: ${path}`);
  return res;
}

async function team(e: Engine): Promise<void> {
  await registerSource(e, { id: "gh-owner", kind: "github", pathPrefix: "github/" });
  await collect(e, "personal", ["gh-owner"]);
  for (const id of ["owner", "alice", "bob"]) {
    await registerSource(e, { id: `person-${id}`, kind: "other", pathPrefix: `/person-${id}` });
    await seedMember(e, id, { personalSource: `person-${id}` }, OPS);
  }
}

/** A GitHub account a member connected in her own m-<id>-github source, as a Pro brain holds one. */
async function memberAccount(e: Engine, memberId: string, label: string): Promise<string> {
  const sourceId = await e.transaction((tx) => ensureMemberSource(tx, memberId, "github"));
  const acct = await createAccount(e, { sourceId, provider: "github", services: ["github"], principalRef: "p", accountLabel: label });
  await e.query(`UPDATE connector_accounts SET member_id = $2, status = 'active', enabled = TRUE WHERE id = $1`, [acct.id, memberId]);
  return acct.id;
}

beforeEach(() => {
  _resetLimitersForTesting();
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`GitHub connect routes (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  let e: Engine;
  beforeEach(async () => {
    db = await open();
    e = db.storage.engine();
    await team(e);
  });
  afterEach(async () => { await db.close(); });

  // Value: protects=T6.3 /admin: the owner's paste lands in his github source, his picker lists with his own token and
  // saves config.repos; a member's account is not his to list or pick for (409, no request with her token), and he
  // cannot paste into her github source; fails_when=the admin picker lists a member's repositories with her token.
  it("lets the owner connect and pick for his own account only", async () => {
    const w = world();
    const d = adminDeps(db.storage, w);
    const res = await admin("POST", "/admin/api/connectors/github/key", { source_id: "gh-owner", api_key: OWNER_TOKEN }, d);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(OWNER_TOKEN);
    const owner = (JSON.parse(text) as { account: { id: string } }).account;
    const listed = await (await admin("GET", `/admin/api/connectors/accounts/${owner.id}/repos`, undefined, d)).json() as { repos: Array<{ full_name: string }> };
    expect(listed.repos.map((r) => r.full_name)).toEqual(["acme/ops", "acme/widgets"]);
    const saved = await admin("POST", `/admin/api/connectors/accounts/${owner.id}/repos`, { repos: ["acme/ops"] }, d);
    expect(await saved.json()).toEqual({ ok: true, repos: ["acme/ops"] });
    expect((await getAccount(e, owner.id))!.config["repos"]).toEqual(["acme/ops"]);
    // A saved repository GitHub did not name this time (a slow, partial list) stays until it is unticked.
    await setAccountConfig(e, owner.id, { repos: ["Acme/Later", "acme/ops"] });
    const again = await (await admin("GET", `/admin/api/connectors/accounts/${owner.id}/repos`, undefined, d)).json() as { repos: unknown[] };
    expect(again.repos).toContainEqual({ full_name: "Acme/Later", selected: true, listed: false });
    await admin("POST", `/admin/api/connectors/accounts/${owner.id}/repos`, { repos: ["acme/widgets"] }, d);
    expect((await getAccount(e, owner.id))!.config["repos"]).toEqual(["acme/widgets", "Acme/Later"]);
    await admin("POST", `/admin/api/connectors/accounts/${owner.id}/repos`, { repos: ["acme/ops"], untick: ["acme/later"] }, d);
    expect((await getAccount(e, owner.id))!.config["repos"]).toEqual(["acme/ops"]);

    const alice = { id: await memberAccount(e, "alice", "alice-gh") };
    const before = w.calls.length;
    const theirs = await admin("GET", `/admin/api/connectors/accounts/${alice.id}/repos`, undefined, d);
    expect(theirs.status).toBe(409);
    expect(((await theirs.json()) as { error: string }).error).toBe("member_source");
    const paste = await admin("POST", "/admin/api/connectors/github/key", { source_id: "m-alice-github", api_key: OWNER_TOKEN }, d);
    expect(paste.status).toBe(409);
    expect(w.calls.length).toBe(before);
  });

  // Value: protects=the repository picker at team scale: thirty picker loads of one account at once (two tabs, a
  // reload storm, a sync's) ask GitHub for one listing, and a load within two minutes reuses it, until a new token is
  // saved; fails_when=each load pages /user/repos itself, so the loads pile up behind the token's pacing and spend its hour.
  it("shares one repository listing among concurrent picker loads and keeps it briefly", async () => {
    const w = world();
    const d = adminDeps(db.storage, w, { repoCache: new RepoListCache() });
    const owner = (await (await admin("POST", "/admin/api/connectors/github/key", { source_id: "gh-owner", api_key: OWNER_TOKEN }, d)).json() as { account: { id: string } }).account;
    const lists = () => w.calls.filter((c) => c.path.startsWith("/user/repos")).length;
    const all = await Promise.all(Array.from({ length: 30 }, () => admin("GET", `/admin/api/connectors/accounts/${owner.id}/repos`, undefined, d)));
    expect(all.every((r) => r.status === 200)).toBe(true);
    expect(lists()).toBe(1);
    expect((await admin("POST", `/admin/api/connectors/accounts/${owner.id}/repos`, { repos: ["acme/ops"] }, d)).status).toBe(200);
    expect(lists()).toBe(1);
    // A new token for the account may read other repositories: its listing is asked for again.
    expect((await admin("POST", "/admin/api/connectors/github/key", { source_id: "gh-owner", api_key: OWNER_TOKEN }, d)).status).toBe(200);
    await admin("GET", `/admin/api/connectors/accounts/${owner.id}/repos`, undefined, d);
    expect(lists()).toBe(2);
  });

  // Value: protects=one picker load has an overall deadline: when GitHub is slow it answers with the repositories read
  // so far, marked partial, instead of holding the request open for ten pages of waits; fails_when=the listing waits on
  // every page however long it takes.
  it("answers with what was read, marked partial, when GitHub is too slow", async () => {
    const w = world();
    w.tokens[OWNER_TOKEN]!.listed = Array.from({ length: 140 }, (_, i) => `acme/repo-${String(i).padStart(3, "0")}`);
    const answering = githubFetch(w);
    const slow: FetchFn = (url, init) => (url.includes("/user/repos") && url.includes("page=2")
      ? new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
      : answering(url, init));
    const { account } = await (await admin("POST", "/admin/api/connectors/github/key", { source_id: "gh-owner", api_key: OWNER_TOKEN }, adminDeps(db.storage, w))).json() as { account: { id: string } };
    const res = await admin("GET", `/admin/api/connectors/accounts/${account.id}/repos`, undefined,
      adminDeps(db.storage, w, { fetch: slow, repoCache: new RepoListCache({ deadlineMs: 100 }) }));
    expect(res.status).toBe(200);
    const body = await res.json() as { repos: unknown[]; complete: boolean; partial?: boolean };
    expect(body).toMatchObject({ complete: false, partial: true });
    expect(body.repos).toHaveLength(100);
  }, 20_000);

  // Value: protects=one GitHub login is connected once in the brain: the owner pasting his token into a second github
  // source is refused, so two accounts never sync one repository onto the same slugs; saving it again into its own
  // source still renews it; fails_when=the second source gets an account whose pages collide with the first's.
  it("refuses the owner's login in a second github source and renews it in its own", async () => {
    const w = world();
    const d = adminDeps(db.storage, w);
    await registerSource(e, { id: "gh-two", kind: "github", pathPrefix: "github-two/" });
    await collect(e, "personal", ["gh-two"]);
    expect((await admin("POST", "/admin/api/connectors/github/key", { source_id: "gh-owner", api_key: OWNER_TOKEN }, d)).status).toBe(200);
    const second = await admin("POST", "/admin/api/connectors/github/key", { source_id: "gh-two", api_key: OWNER_TOKEN }, d);
    expect(second.status).toBe(409);
    expect(((await second.json()) as { error: string }).error).toBe("account_in_other_source");
    const again = await admin("POST", "/admin/api/connectors/github/key", { source_id: "gh-owner", api_key: OWNER_TOKEN }, d);
    expect(((await again.json()) as { reconnected: boolean }).reconnected).toBe(true);
  });

  // Value: protects=a member's repository listing is forgotten when she is disabled, so nothing listed with her token
  // outlives her access; fails_when=the shared cache keeps serving her account's listing for the rest of its two
  // minutes after her disable.
  it("forgets a member's repository listing when she is disabled", async () => {
    const account = await memberAccount(e, "alice", "alice-gh");
    let runs = 0;
    const run = async () => { runs++; return { ok: true as const, repos: [], complete: true }; };
    await sharedRepoListCache.list(account, run);
    await sharedRepoListCache.list(account, run);
    expect(runs).toBe(1);
    await disableMember(e, "alice", OPS);
    await sharedRepoListCache.list(account, run);
    expect(runs).toBe(2);
  });

  // Value: protects=a disconnect drops Memrain's copy of the token and says where to delete the token itself, since a
  // personal access token cannot be revoked through the API; fails_when=the credential survives, or the owner is told
  // the token is revoked.
  it("drops the token on disconnect and points at GitHub's token page", async () => {
    const w = world();
    const d = adminDeps(db.storage, w);
    const { account } = await (await admin("POST", "/admin/api/connectors/github/key", { source_id: "gh-owner", api_key: OWNER_TOKEN }, d)).json() as { account: { id: string } };
    const res = await admin("POST", `/admin/api/connectors/accounts/${account.id}/disconnect`, { confirm_label: "owner-gh" }, d);
    expect(await res.json()).toEqual({ ok: true, revoked: false, credential_kept: false, consent_urls: [["https://github.com", "settings", "personal-access-tokens"].join("/")] });
    expect(await readCredential(e, kek, account.id)).toBeNull();
    expect(w.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });
});

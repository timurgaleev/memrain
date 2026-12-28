/**
 * GitHub as a connected account (member-parity plan P6, T6.1 and T6.2): a
 * fine-grained personal access token pasted by the owner into a github source
 * or by a member into her own `m-<id>-github`, checked with GET /user, its
 * repositories listed for the picker, and synced per picked repository under
 * account-scoped slugs, so the owner and a member reading one repository each
 * get their own pages. Only reads are ever sent. No request leaves the process.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { collect } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { CLASSIC_TOKEN, fineToken, githubFetch, issues, type GithubWorld } from "./helpers/github-fake.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { registerSource } from "../src/core/sources.ts";
import type { MemberActor } from "../src/core/members.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { getAccount, listAccounts, readCredential, setAccountConfig, setAccountEnabled } from "../src/core/connectors/accounts.ts";
import { ApiKeyConnectError, connectApiKey } from "../src/core/connectors/api-key-connect.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { FULL_LIST_PAGES, githubAccountRepos, githubAdapter, githubProvider, listGithubRepos } from "../src/core/connectors/github-account.ts";
import { connectorRuntime, toSyncAccount } from "../src/core/connectors/runtime.ts";
import { runConnectorSync, type SyncRunResult } from "../src/core/connectors/sync-engine.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import { accountRef } from "../src/core/connectors/model.ts";
import { readCursor, writeCursor } from "../src/core/connectors/sync-store.ts";
import { listAccountStatus } from "../src/core/connectors/account-status.ts";
import { checkConnectorHealth } from "../src/core/connectors/health.ts";
import { ConnectorClient, type FetchFn } from "../src/core/connectors/client.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const OPS: MemberActor = { actor: "ops", via: "cli" };
const ENV: NodeJS.ProcessEnv = { MEMRAIN_CONNECTORS_ENABLED: "1", MEMRAIN_DAILY_BUDGET_USD: "5" };
const OWNER_TOKEN = fineToken("owner");
const ALICE_TOKEN = fineToken("alice");

function registry(opts: { requestsPerRun?: number } = {}): ProviderRegistry {
  const r = new ProviderRegistry();
  r.registerApiKey(githubProvider(opts));
  return r;
}

function world(): GithubWorld {
  return {
    calls: [],
    tokens: {
      [OWNER_TOKEN]: { login: "Owner-GH", repos: { "acme/widgets": issues(3), "acme/gadgets": issues(2) } },
      [ALICE_TOKEN]: { login: "alice-gh", repos: { "acme/widgets": issues(3) } },
    },
  };
}

const deps = (e: Engine, fetch: FetchFn, providers = registry()) => ({ engine: e, kek, providers, fetch, env: ENV });

const code = async (p: Promise<unknown>) => {
  const err = await p.then(() => null, (x: unknown) => x);
  expect(err).toBeInstanceOf(ApiKeyConnectError);
  return (err as ApiKeyConnectError).code;
};

async function team(e: Engine): Promise<void> {
  await registerSource(e, { id: "gh-owner", kind: "github", pathPrefix: "github/" });
  await collect(e, "personal", ["gh-owner"]);
  for (const id of ["owner", "alice"]) {
    await registerSource(e, { id: `person-${id}`, kind: "other", pathPrefix: `/person-${id}` });
    await seedMember(e, id, { personalSource: `person-${id}` }, OPS);
  }
}

async function sync(storage: Storage, accountId: string, fetch: FetchFn, providers = registry(), env: NodeJS.ProcessEnv = ENV, now?: number): Promise<SyncRunResult> {
  const runtime = connectorRuntime(storage, { kek, providers, fetch, env, ...(now === undefined ? {} : { now: () => now }), sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t) });
  const account = (await runtime.loadAccount(accountId))!;
  return runConnectorSync(storage, account, runtime.depsFor(account));
}

const slugsIn = async (e: Engine, source: string) =>
  (await e.query<{ slug: string }>(`SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug`, [source])).rows.map((r) => r.slug);

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

describe("the GitHub token check", () => {
  // Value: protects=risk 6, a classic token (which can write to every repository its user can) or any other GitHub
  // credential is never stored, and GitHub is not even asked about it; fails_when=the prefix rule is missing, so a
  // classic or OAuth token is accepted as long as GET /user answers.
  it("refuses a classic token, or any token that is not fine-grained, before asking GitHub", async () => {
    const w = world();
    const provider = githubProvider();
    for (const token of [CLASSIC_TOKEN, CLASSIC_TOKEN.replace("ghp_", "gho_"), CLASSIC_TOKEN.replace("ghp_", "ghs_"), "x".repeat(40)]) {
      expect({ token: token.slice(0, 4), code: provider.refuseKey?.(token) ?? null }).toEqual({ token: token.slice(0, 4), code: "key_kind" });
      const err = await provider.verifyKey({ fetch: githubFetch(w), apiKey: token }).then(() => null, (x: unknown) => x);
      expect((err as { code?: string } | null)?.code).toBe("key_kind");
    }
    expect(provider.refuseKey?.(OWNER_TOKEN) ?? null).toBeNull();
    expect(w.calls).toEqual([]);
  });

  // Value: protects=T6.1 identity: the account is named by the token's GitHub login, read with one GET /user carrying
  // the token in the Authorization header only; fails_when=the label is taken from the request, the login keeps its case
  // (two rows for one login), or anything but a read is sent.
  it("names the account by its login with one GET /user", async () => {
    const w = world();
    const login = await githubProvider().verifyKey({ fetch: githubFetch(w), apiKey: OWNER_TOKEN });
    expect(login).toBe("owner-gh");
    expect(w.calls).toEqual([{ method: "GET", path: "/user", token: OWNER_TOKEN, ifNoneMatch: null }]);
  });

  // Value: protects=a token GitHub refuses is reported as refused, not as GitHub being down, and a 5xx as the
  // reverse; fails_when=every failure maps to one code, so the owner pastes a revoked token again and again.
  it("tells a refused token from an unreachable GitHub", async () => {
    const w = world();
    const refused = await githubProvider().verifyKey({ fetch: githubFetch(w), apiKey: fineToken("stranger") }).then(() => null, (x: unknown) => x);
    expect((refused as { code?: string }).code).toBe("key_rejected");
    w.inject = [new Response("bad gateway", { status: 502 })];
    const down = await githubProvider().verifyKey({ fetch: githubFetch(w), apiKey: OWNER_TOKEN }).then(() => null, (x: unknown) => x);
    expect((down as { code?: string }).code).toBe("provider_unavailable");
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`GitHub connect (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  let e: Engine;
  beforeEach(async () => {
    db = await open();
    e = db.storage.engine();
    await team(e);
  });
  afterEach(async () => { await db.close(); });

  // Value: protects=T6.1 through the owner's paste route core: a classic token is refused with its own code and nothing
  // is stored or asked; a refused token is key_rejected; fails_when=connectApiKey maps the provider's refusal of a
  // classic token to provider_unavailable, or stores the account before the check.
  it("refuses a classic token and a refused token without storing anything", async () => {
    const w = world();
    expect(await code(connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: CLASSIC_TOKEN, principalRef: "admin:operator" })))
      .toBe("key_kind");
    expect(w.calls).toEqual([]);
    expect(await code(connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: fineToken("stranger"), principalRef: "admin:operator" })))
      .toBe("key_rejected");
    expect(await listAccounts(e)).toEqual([]);
  });

  // Value: protects=T6.1 storage: the owner's token lands sealed on a github-kind account named by the login;
  // fails_when=the account lands elsewhere, unsealed, or the check writes to GitHub.
  it("stores the owner's token in his github source", async () => {
    const w = world();
    const owner = await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" });
    expect(owner.account).toMatchObject({ source_id: "gh-owner", provider: "github", services: ["github"], account_label: "owner-gh", member_id: null, enabled: false });
    expect((await readCredential(e, kek, owner.account.id))?.tokens.access_token).toBe(OWNER_TOKEN);
    expect(w.calls.every((c) => c.method === "GET")).toBe(true);
  });

  // Value: protects=the picker's list: every repository the token reads, page by page with GitHub's next links, read
  // with the account's own token; fails_when=only the first page is read, or the list is read with another token.
  it("lists every repository the token reads, page after page", async () => {
    const w = world();
    w.tokens[OWNER_TOKEN]!.listed = Array.from({ length: 140 }, (_, i) => `acme/repo-${String(i).padStart(3, "0")}`);
    const { account } = await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" });
    const runtime = connectorRuntime(db.storage, { kek, providers: registry(), fetch: githubFetch(w), env: ENV, sleep: async () => {} });
    const sa = toSyncAccount(account);
    const d = runtime.depsFor(sa);
    const listed = await listGithubRepos(d.client(sa, await d.tokenSource(sa, () => {})));
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.repos).toHaveLength(142);
    expect(listed.complete).toBe(true);
    expect(listed.repos.find((r) => r.full_name === "acme/widgets")).toEqual({ full_name: "acme/widgets", private: false, archived: false });
    expect(w.calls.filter((c) => c.path.startsWith("/user/repos")).map((c) => c.token)).toEqual([OWNER_TOKEN, OWNER_TOKEN]);
  });

  // Value: protects=T6.2's collision rule: two accounts in two sources that both pick acme/widgets each get a whole
  // page set in their own source under their own account's slugs, and the CLI's github/<owner>/<repo>/… slugs stay free;
  // fails_when=the adapter writes the CLI's slugs (the second account's run is refused: the slug is the other source's)
  // or one account's run overwrites the other's pages.
  it("syncs one repository picked by two accounts into two page sets", async () => {
    const w = world();
    await registerSource(e, { id: "gh-second", kind: "github", pathPrefix: "github-second/" });
    await collect(e, "personal", ["gh-second"]);
    const owner = (await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" })).account;
    const alice = (await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-second", apiKey: ALICE_TOKEN, principalRef: "admin:operator" })).account;
    for (const a of [owner, alice]) {
      await setAccountConfig(e, a.id, { repos: ["acme/widgets"] });
      await setAccountEnabled(e, a.id, true);
    }
    const ran = [await sync(db.storage, owner.id, githubFetch(w)), await sync(db.storage, alice.id, githubFetch(w))];
    expect(ran.map((r) => [r.status, r.counts.pages_written])).toEqual([["success", 3], ["success", 3]]);
    const ownerRef = accountRef("owner-gh", "github");
    const aliceRef = accountRef("alice-gh", "github");
    expect(ownerRef).not.toBe(aliceRef);
    expect(await slugsIn(e, "gh-owner")).toEqual([1, 2, 3].map((n) => `github/${ownerRef}/acme/widgets/issues/${n}`));
    expect(await slugsIn(e, "gh-second")).toEqual([1, 2, 3].map((n) => `github/${aliceRef}/acme/widgets/issues/${n}`));
    expect((await e.query(`SELECT 1 FROM pages WHERE slug LIKE 'github/acme/%'`)).rows).toEqual([]);
    // Each run read with its own token, and nothing but reads went out.
    expect(new Set(w.calls.filter((c) => c.path.startsWith("/repos/")).map((c) => c.token))).toEqual(new Set([OWNER_TOKEN, ALICE_TOKEN]));
    expect(w.calls.filter((c) => c.method !== "GET")).toEqual([]);
  });

  // Value: protects=conditional requests: a repository with nothing new answers 304 to the stored ETag, which GitHub does
  // not count against the token's hour, and the run writes nothing; fails_when=the ETag is never stored or never sent,
  // so 50 picked repositories cost 50 counted requests every 15 minutes for nothing.
  it("asks again with the stored ETag and writes nothing on a 304", async () => {
    const w = world();
    const { account } = await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" });
    await setAccountConfig(e, account.id, { repos: ["acme/widgets"] });
    await setAccountEnabled(e, account.id, true);
    await sync(db.storage, account.id, githubFetch(w));
    await sync(db.storage, account.id, githubFetch(w));
    const before = w.calls.length;
    const third = await sync(db.storage, account.id, githubFetch(w));
    const asked = w.calls.slice(before);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.ifNoneMatch).not.toBeNull();
    expect(asked[0]!.path).toContain("since=");
    expect(third.counts.pages_written).toBe(0);
    // A change upstream is read on the next run, from the cursor.
    w.tokens[OWNER_TOKEN]!.repos["acme/widgets"]!.push({ number: 4, title: "New", updated_at: "2026-11-20T00:00:00Z" });
    const fourth = await sync(db.storage, account.id, githubFetch(w));
    expect(fourth.counts.pages_written).toBe(1);
  });

  // Value: protects=resumable progress under the per-run request allowance: a run that spends its share of the token's
  // hour stops cleanly, keeps its cursor at the last whole page, and the next run goes on from there, so a large backfill
  // finishes over several runs without reading a page twice; fails_when=the run ends failed, or restarts from the first
  // page each time and never gets past it.
  it("stops at its request allowance and resumes from the cursor next run", async () => {
    const w = world();
    w.tokens[OWNER_TOKEN]!.repos["acme/big"] = issues(250);
    const providers = registry({ requestsPerRun: 2 });
    const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "1000" };
    const { account } = await connectApiKey(deps(e, githubFetch(w), providers), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" });
    await setAccountConfig(e, account.id, { repos: ["acme/big"] });
    await setAccountEnabled(e, account.id, true);
    const first = await sync(db.storage, account.id, githubFetch(w), providers, env);
    expect(first.stop_reason).toBeNull();
    expect(first.error_class).toBeNull();
    const firstPages = w.calls.filter((c) => c.path.startsWith("/repos/")).length;
    expect(firstPages).toBe(2);
    const afterFirst = (await slugsIn(e, "gh-owner")).length;
    expect(afterFirst).toBeGreaterThanOrEqual(150);
    expect(afterFirst).toBeLessThan(250);
    await sync(db.storage, account.id, githubFetch(w), providers, env);
    expect((await slugsIn(e, "gh-owner")).length).toBe(250);
  });

  // Value: protects=an issue opened while a repository's first listing takes several runs is stored by the next run, for the
  // one account and a second one alike, with a cursor from before too, and the listing goes on from its own place; fails_when=it
  // waits for the listing's end, or the look moves the listing's cursor past issues not read; why_new=the test above
  // opens no issue between its runs.
  it("reads new issues first in every run of a first listing that takes several", async () => {
    const w = world();
    const t0 = Date.parse("2026-12-01T00:00:00Z");
    const iso = (at: number) => new Date(at).toISOString().replace(".000Z", "Z");
    const old = (n: number) => Array.from({ length: n }, (_, i) => ({ number: i + 1, title: `Old ${i + 1}`, updated_at: iso(t0 - (30 - i) * 86_400_000) }));
    w.tokens[OWNER_TOKEN]!.repos["acme/big"] = old(20);
    w.tokens[ALICE_TOKEN]!.repos["acme/big"] = old(20);
    const owner = (await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" })).account;
    await registerSource(e, { id: "gh-second", kind: "github", pathPrefix: "github-second/" });
    await collect(e, "personal", ["gh-second"]);
    const second = (await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-second", apiKey: ALICE_TOKEN, principalRef: "admin:operator" })).account;
    const env = { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "4", MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "4" };
    const stream = "repo:acme/big";
    for (const [id, token, source] of [[owner.id, OWNER_TOKEN, "gh-owner"], [second.id, ALICE_TOKEN, "gh-second"]] as const) {
      await setAccountConfig(e, id, { repos: ["acme/big"] });
      await setAccountEnabled(e, id, true);
      const repo = w.tokens[token]!.repos["acme/big"]!;
      const run = (at: number) => sync(db.storage, id, githubFetch(w), registry(), env, at);
      const numbers = async () => (await slugsIn(e, source)).filter((s) => s.includes("/acme/big/")).map((s) => Number(s.split("/").at(-1))).sort((a, b) => a - b);
      const cursor = async () => JSON.parse((await readCursor(e, id, stream))!) as { since: string; live?: unknown };

      for (let i = 0; i < 3 && (await numbers()).length < 4; i++) await run(t0 + i * 60_000);
      const first = await numbers();
      const before = await cursor();
      expect(first.length).toBeLessThan(10);
      expect(before.live).toEqual({ since: expect.any(String), page: 1 });
      repo.push({ number: 21, title: "Opened meanwhile", updated_at: iso(t0 + 1_800_000) });
      await run(t0 + 3_600_000);
      expect(await numbers()).toContain(21);
      expect(Date.parse((await cursor()).since)).toBeLessThan(t0 - 86_400_000);

      // A cursor from before the newest changes were read apart: this run already looks at them.
      await writeCursor(e, id, stream, JSON.stringify({ ...(await cursor()), live: undefined }));
      repo.push({ number: 22, title: "And one more", updated_at: iso(t0 + 5_400_000) });
      await run(t0 + 7_200_000);
      expect(await numbers()).toContain(22);

      for (let i = 3; i < 20; i++) await run(t0 + i * 3_600_000);
      expect(await numbers()).toEqual(Array.from({ length: 22 }, (_, i) => i + 1));
      expect((await cursor()).live).toBeUndefined();
    }
    expect((await e.query<{ n: number }>(`SELECT max(n)::int AS n FROM (SELECT count(*) AS n FROM page_versions GROUP BY slug) v`)).rows[0]!.n).toBe(1);
  });

  // Value: protects=a change to an issue that shares its update time with a full page of others is read although an
  // earlier listing ended past the first page; fails_when=the finished listing's page number is kept, so the next run
  // starts behind issues that moved to an earlier page and then moves its cursor past them.
  it("starts at the first page again after a listing that ended on a later one", async () => {
    const w = world();
    const same = "2026-11-01T00:00:00Z";
    const repo = [1, 2, 3].map((number) => ({ number, title: `Issue ${number}`, updated_at: same }));
    w.tokens[OWNER_TOKEN]!.repos["acme/bulk"] = repo;
    const { account } = await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" });
    await setAccountConfig(e, account.id, { repos: ["acme/bulk"] });
    await setAccountEnabled(e, account.id, true);
    const env = { ...ENV, MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN: "2" };
    for (let i = 0; i < 3; i++) await sync(db.storage, account.id, githubFetch(w), registry(), env);
    expect((await slugsIn(e, "gh-owner")).length).toBe(3);
    repo[0] = { number: 1, title: "Issue 1, reopened", updated_at: "2026-11-02T00:00:00Z" };
    repo[1] = { number: 2, title: "Issue 2, closed", updated_at: "2026-11-03T00:00:00Z" };
    for (let i = 0; i < 3; i++) await sync(db.storage, account.id, githubFetch(w), registry(), env);
    const titles = (await e.query<{ title: string }>(`SELECT title FROM pages WHERE source_id = 'gh-owner' AND deleted_at IS NULL`)).rows.map((r) => r.title).join("|");
    expect(titles).toContain("Issue 1, reopened");
    expect(titles).toContain("Issue 2, closed");
  });

  // Value: protects=a GitHub page that never answers ends the run within the configured request timeout, as a fetch
  // failure that moves no cursor and spends only the attempts sent, so the next run reads every item and nothing is
  // skipped; fails_when=the runtime ignores MEMRAIN_CONNECTOR_REQUEST_TIMEOUT_MS (the run hangs on the worker), or a
  // timed-out page advances the cursor past items never read.
  it("ends a run whose page never answers, keeps its cursor, and reads everything next run", async () => {
    const w = world();
    const { account } = await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" });
    await setAccountConfig(e, account.id, { repos: ["acme/widgets"] });
    await setAccountEnabled(e, account.id, true);
    const answering = githubFetch(w);
    let hung = 0;
    const hanging: FetchFn = (url, init) => {
      if (!url.includes("/issues")) return answering(url, init);
      hung++;
      return new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    const env = { ...ENV, MEMRAIN_CONNECTOR_REQUEST_TIMEOUT_MS: "50" };
    const stuck = await sync(db.storage, account.id, hanging, registry(), env);
    expect(stuck.stop_reason).toBe("fetch_failed");
    expect(stuck.streams[0]!.cursor_after).toBeNull();
    expect(hung).toBe(4);
    expect(await slugsIn(e, "gh-owner")).toEqual([]);
    const next = await sync(db.storage, account.id, githubFetch(w), registry(), env);
    expect(next.counts.pages_written).toBe(3);
  });

  // Value: protects=one repository the token can no longer read (access removed, renamed, deleted) does not stop the
  // others or park the whole account; fails_when=its 404 ends the run as forbidden, so every other picked repository
  // stops syncing until the owner notices.
  it("skips a repository the token cannot read and syncs the rest", async () => {
    const w = world();
    const { account } = await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" });
    await setAccountConfig(e, account.id, { repos: ["acme/gone", "acme/gadgets"] });
    await setAccountEnabled(e, account.id, true);
    const run = await sync(db.storage, account.id, githubFetch(w));
    expect(run.stop_reason).toBeNull();
    expect(run.counts.items_skipped).toBe(1);
    expect((await slugsIn(e, "gh-owner")).filter((s) => s.includes("/acme/gadgets/"))).toHaveLength(2);
    expect((await getAccount(e, account.id))!.status).toBe("active");
  });

  // Value: protects=a token GitHub stops accepting parks the account for a reconnect (paste a new token) with its cursors
  // kept; fails_when=a 401 is read as a missing repository and skipped forever.
  it("parks the account for a new token when GitHub refuses the stored one", async () => {
    const w = world();
    const { account } = await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" });
    await setAccountConfig(e, account.id, { repos: ["acme/widgets"] });
    await setAccountEnabled(e, account.id, true);
    delete w.tokens[OWNER_TOKEN];
    const run = await sync(db.storage, account.id, githubFetch(w));
    expect(run.stop_reason).toBe("needs_reconnect");
    expect((await getAccount(e, account.id))!.status).toBe("needs_reconnect");
  });

  // Value: protects=an issue deleted or transferred on GitHub leaves the brain, and one that only looks gone (a 404, a
  // renamed repository) stays, for each of two accounts; fails_when=no repository is ever listed whole again, so
  // a deleted issue keeps its page forever, or a 404 or a rename's redirect is taken for a deletion.
  it("removes an issue GitHub deleted or moved, a week later at most, and keeps what it merely does not show", async () => {
    const w = world();
    w.tokens[OWNER_TOKEN]!.repos["acme/widgets"] = issues(4);
    w.tokens[ALICE_TOKEN]!.repos["acme/widgets"] = issues(4);
    const owner = (await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" })).account;
    await registerSource(e, { id: "gh-second", kind: "github", pathPrefix: "github-second/" });
    await collect(e, "personal", ["gh-second"]);
    const second = (await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-second", apiKey: ALICE_TOKEN, principalRef: "admin:operator" })).account;
    const accounts = [{ ...owner, source: "gh-owner" }, { ...second, source: "gh-second" }];
    const t0 = Date.parse("2026-12-01T00:00:00Z");
    for (const a of accounts) {
      await setAccountConfig(e, a.id, { repos: a.id === owner.id ? ["acme/widgets", "acme/gadgets"] : ["acme/widgets"] });
      await setAccountEnabled(e, a.id, true);
      await sync(db.storage, a.id, githubFetch(w), registry(), ENV, t0);
    }
    w.tokens[OWNER_TOKEN]!.repos["acme/widgets"] = issues(1);
    w.tokens[ALICE_TOKEN]!.repos["acme/widgets"] = issues(1);
    w.left = { "acme/widgets#2": 410, "acme/widgets#3": 301 };
    const numbers = async (source: string) => (await slugsIn(e, source)).filter((s) => s.includes("/acme/widgets/")).map((s) => s.split("/").at(-1));
    for (const a of accounts) {
      await sync(db.storage, a.id, githubFetch(w), registry(), ENV, t0 + 86_400_000);
      expect(await numbers(a.source)).toEqual(["1", "2", "3", "4"]);
      const run = await sync(db.storage, a.id, githubFetch(w), registry(), ENV, t0 + 8 * 86_400_000);
      expect(run.stop_reason).toBeNull();
      expect(await numbers(a.source)).toEqual(["1", "4"]);
    }
    // The whole listing is not repeated before its week is over, and it went on from the cursor of what changed.
    const before = w.calls.length;
    await sync(db.storage, owner.id, githubFetch(w), registry(), ENV, t0 + 9 * 86_400_000);
    expect(w.calls.slice(before).filter((c) => c.path.includes("/issues?") && !c.path.includes("since="))).toEqual([]);

    // Renamed while its listing still answers: every number redirects, and nothing is proven.
    w.tokens[OWNER_TOKEN]!.repos["acme/gadgets"] = [];
    w.renamed = ["acme/gadgets"];
    await sync(db.storage, owner.id, githubFetch(w), registry(), ENV, t0 + 16 * 86_400_000);
    expect((await slugsIn(e, "gh-owner")).filter((s) => s.includes("/acme/gadgets/"))).toHaveLength(2);
  });

  // Value: protects=a large repository's whole listing goes on over several runs within its share of requests and takes
  // nothing for missing before its end; fails_when=the listing starts over each run and never ends, or reconciles early.
  it("lists a large repository whole over several runs", async () => {
    const w = world();
    const all = issues((FULL_LIST_PAGES + 2) * 100);
    w.tokens[OWNER_TOKEN]!.repos["acme/widgets"] = all;
    const { account } = await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" });
    const adapter = () => githubAdapter({ ...toSyncAccount(account), config: { repos: ["acme/widgets"] } }, { env: ENV, now: () => Date.parse("2026-12-20T00:00:00Z") });
    const client = new ConnectorClient({ origin: "https://api.github.com", token: OWNER_TOKEN, fetch: githubFetch(w), sleep: async () => {} });
    // A cursor from before whole listings were kept: due at once.
    let cursor = JSON.stringify({ v: 1, since: all.at(-1)!.updated_at, page: 1 });
    const seen = new Set<string>();
    const runs: Array<{ pages: number; reconcile: unknown }> = [];
    for (let run = 0; run < 2; run++) {
      const a = adapter();
      for (let pages = 1; ; pages++) {
        const res = await a.page({ client, account: toSyncAccount(account), stream: "repo:acme/widgets", cursor, page: pages - 1 });
        if (!res.ok) throw new Error("listing failed");
        for (const id of res.seen ?? []) seen.add(id);
        cursor = res.checkpoint ?? cursor;
        if (!res.done) continue;
        runs.push({ pages, reconcile: res.reconcile ?? null });
        break;
      }
    }
    expect(runs[0]).toEqual({ pages: FULL_LIST_PAGES + 1, reconcile: null });
    expect(runs[1]!.reconcile).toEqual({ prefix: "acme/widgets#", unseenSince: "2026-12-20T00:00:00.000Z" });
    expect(seen.size).toBe(all.length);
  });

  // Value: protects=the owner hears that a token ends before syncing stops, for each token he connected: the date GitHub
  // sends is stored at connect and kept current by a sync, and doctor names it from two weeks before; fails_when=the date
  // is dropped, so the first news is a stopped account.
  it("stores when the token ends, at connect and at sync, and says so before it does", async () => {
    const w = world();
    w.tokens[OWNER_TOKEN]!.ends = "2026-12-31 09:00:00 UTC";
    const owner = (await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-owner", apiKey: OWNER_TOKEN, principalRef: "admin:operator" })).account;
    await registerSource(e, { id: "gh-second", kind: "github", pathPrefix: "github-second/" });
    await collect(e, "personal", ["gh-second"]);
    const second = (await connectApiKey(deps(e, githubFetch(w)), { provider: "github", sourceId: "gh-second", apiKey: ALICE_TOKEN, principalRef: "admin:operator" })).account;
    const ends = async (id: string) => (await readCredential(e, kek, id))!.expiresAt;
    expect([await ends(owner.id), await ends(second.id)]).toEqual(["2026-12-31T09:00:00.000Z", null]);
    // An account connected before the date was stored learns it from its next sync.
    w.tokens[ALICE_TOKEN]!.ends = "2027-03-01 10:30:00 +0200";
    await setAccountConfig(e, second.id, { repos: ["acme/widgets"] });
    await setAccountEnabled(e, second.id, true);
    await sync(db.storage, second.id, githubFetch(w));
    expect(await ends(second.id)).toBe("2027-03-01T08:30:00.000Z");
    const at = async (id: string, day: string) => (await listAccountStatus(e, Date.parse(day))).find((a) => a.id === id)!.key_ends_at;
    expect(await at(owner.id, "2026-12-10T00:00:00Z")).toBeNull();
    expect(await at(owner.id, "2026-12-20T00:00:00Z")).toBe("2026-12-31T09:00:00.000Z");
    await setAccountEnabled(e, owner.id, true);
    const health = await checkConnectorHealth(e, Date.parse("2026-12-20T00:00:00Z"));
    expect(health.status).not.toBe("ok");
    expect(health.detail).toContain("its token ends on 2026-12-31");
  });
});

describe("the repositories an account syncs", () => {
  // Value: protects=the per-account repository cap (default 50, MEMRAIN_GITHUB_MAX_REPOS): an account with more picked
  // than the cap syncs only the cap, deduplicated without regard to case, and a malformed entry is dropped; fails_when=a
  // config edit past the picker makes one account sync hundreds of repositories against one token's hour.
  it("caps and cleans the picked repositories", () => {
    const repos = [...Array.from({ length: 60 }, (_, i) => `acme/r${i}`), "ACME/r0", "not a repo", "a/b/c"];
    expect(githubAccountRepos({ config: { repos } }, {})).toHaveLength(50);
    expect(githubAccountRepos({ config: { repos } }, { MEMRAIN_GITHUB_MAX_REPOS: "2" }).map((r) => `${r.owner}/${r.repo}`)).toEqual(["acme/r0", "acme/r1"]);
    expect(githubAccountRepos({ config: {} }, {})).toEqual([]);
  });
});

/**
 * API keys on a team brain kept from Memrain Pro: the owner never pastes a key
 * into a source a member holds. Lite has no member paste of its own.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { collect } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { FIREFLIES_KEY, ff, firefliesFetch } from "./helpers/fireflies-recorded.ts";
import { SLACK_BOT_TOKEN, slackFetch, type SlackWorld } from "./helpers/slack-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import type { MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { ensureMemberSource } from "../src/core/member-sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, listAccounts, storeCredential } from "../src/core/connectors/accounts.ts";
import { connectorRuntime, toSyncAccount } from "../src/core/connectors/runtime.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import { ApiKeyConnectError, connectApiKey } from "../src/core/connectors/api-key-connect.ts";
import type { ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { firefliesProvider } from "../src/core/connectors/fireflies.ts";
import { slackProvider } from "../src/core/connectors/slack/provider.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60_000);

const OPS: MemberActor = { actor: "ops", via: "cli" };
const kek = kekFromBytes(randomBytes(32));

function registry(): ProviderRegistry {
  const r = new ProviderRegistry();
  r.registerApiKey(firefliesProvider());
  r.register(slackProvider());
  return r;
}

/** Fireflies naming `email` as the key's owner. */
function firefliesAs(email: string) {
  const user = ff("user");
  (user.body as { data: { user: { email: string } } }).data.user.email = email;
  return firefliesFetch({ user: () => user });
}

const deps = (e: Engine, fetch: FetchFn): ConnectDeps => ({ engine: e, kek, providers: registry(), fetch });

async function team(e: Engine): Promise<void> {
  for (const id of ["owner", "alice", "bob"]) {
    await registerSource(e, { id: `person-${id}`, kind: "other", pathPrefix: `/person-${id}` });
    await seedMember(e, id, { personalSource: `person-${id}` }, OPS);
  }
  await seedMember(e, "carol", {}, OPS);
}

const code = async (p: Promise<unknown>) => {
  const err = await p.then(() => null, (x: unknown) => x);
  expect(err).toBeInstanceOf(ApiKeyConnectError);
  return (err as ApiKeyConnectError).code;
};

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`member API keys (${name})`, () => {
  // Value: protects=I14, the owner never stores a key or a pasted token in a source a member holds, whatever route calls
  // the core; fails_when=connectApiKey trusts its HTTP caller to have checked the source, so a CLI or another route
  // writes the owner's credential into the member's private meeting or chat source.
  it("refuses an admin key or pasted token for a member-held source before asking the provider", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      await e.transaction(async (tx) => {
        await ensureMemberSource(tx, "alice", "meeting");
        await ensureMemberSource(tx, "alice", "chat");
      });
      const fireflies = firefliesAs("owner@example.com");
      expect(await code(connectApiKey(deps(e, fireflies.fetch), { provider: "fireflies", sourceId: "m-alice-meeting", apiKey: FIREFLIES_KEY, principalRef: "admin:operator" })))
        .toBe("member_source");
      expect(fireflies.requests).toEqual([]);
      const world: SlackWorld = { channels: {}, messages: {}, calls: [] };
      expect(await code(connectApiKey(deps(e, slackFetch(world)), { provider: "slack", sourceId: "m-alice-chat", apiKey: SLACK_BOT_TOKEN, principalRef: "admin:operator" })))
        .toBe("member_source");
      expect(world.calls).toEqual([]);
      expect(await listAccounts(e)).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=I14 for every source a member holds, not only her connector sources: her personal source and one
  // handed to her by a transfer refuse the owner's paste and connect too; the owner's own personal source does not;
  // fails_when=the guard reads member_sources alone, so the owner writes into a member's personal or transferred source.
  it("refuses the owner's paste and connect into a member's personal or transferred source", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      await setOwner(e, "owner");
      await registerSource(e, { id: "left-by-dave", kind: "meeting", pathPrefix: "/left-by-dave" });
      await e.query(`UPDATE sources SET kind = 'meeting' WHERE id IN ('person-alice', 'person-owner')`);
      await seedMember(e, "dave", {}, OPS);
      await e.query(
        `INSERT INTO member_handovers (id, member_id, policy, recipient_member_id, personal_source_id, group_id, plan_hash, applied_digest, actor, via)
         VALUES ('mh_00000000000000aa', 'dave', 'transfer', 'bob', 'left-by-dave', 'g-dave', $1, 'd', 'ops', 'cli')`, ["a".repeat(64)]);
      const fireflies = firefliesAs("owner@example.com");
      for (const source of ["person-alice", "left-by-dave"]) {
        expect({ source, code: await code(connectApiKey(deps(e, fireflies.fetch), { provider: "fireflies", sourceId: source, apiKey: FIREFLIES_KEY, principalRef: "admin:operator" })) })
          .toEqual({ source, code: "member_source" });
      }
      expect(fireflies.requests).toEqual([]);
      // The owner placed its own meeting source before connecting into it (a source in no collection asks first).
      await collect(e, "calls", ["person-owner"], { visibility: "restricted" });
      const own = await connectApiKey(deps(e, fireflies.fetch), { provider: "fireflies", sourceId: "person-owner", apiKey: FIREFLIES_KEY, principalRef: "admin:operator" });
      expect(own.account.source_id).toBe("person-owner");
    } finally { await db.close(); }
  });

  // Value: protects=Fireflies' per-key limits: two accounts with the same key queue on one budget, and two keys of one
  // Fireflies login keep their own; fails_when=the budget is keyed per account (one key pasted twice runs at double
  // rate) or per login (a new key waits on the old one's spent quota).
  it("paces Fireflies per key, whatever account or login holds it", async () => {
    const db = await open();
    const e = db.storage.engine();
    _resetLimitersForTesting();
    try {
      for (const id of ["meet-a", "meet-b", "meet-c"]) await registerSource(e, { id, kind: "meeting", pathPrefix: `/${id}` });
      const account = async (source: string, key: string) => {
        const a = await createAccount(e, { sourceId: source, provider: "fireflies", services: ["fireflies"], principalRef: "admin:operator", accountLabel: "owner@example.com" });
        await storeCredential(e, kek, a, { access_token: key }, { scopes: [], expiresAt: null });
        return toSyncAccount(a);
      };
      const waits: number[] = [];
      const T = Date.parse("2026-12-03T09:00:00Z");
      const rt = connectorRuntime(db.storage, { kek, providers: registry(), fetch: firefliesAs("owner@example.com").fetch, now: () => T, sleep: async (ms) => void waits.push(ms), env: {} });
      const first = async (a: Awaited<ReturnType<typeof account>>) => {
        const d = rt.depsFor(a);
        await d.client(a, await d.tokenSource(a, () => {})).post("/graphql", { query: "query FirefliesUser { user { email } }" });
      };
      await first(await account("meet-a", FIREFLIES_KEY));
      await first(await account("meet-b", FIREFLIES_KEY));
      expect(waits).toEqual([2000]);
      await first(await account("meet-c", `${FIREFLIES_KEY}-rotated`));
      expect(waits).toEqual([2000]);
    } finally {
      _resetLimitersForTesting();
      await db.close();
    }
  });
});

/**
 * Slack with each person's own user token (member-parity plan T5.3 to T5.6,
 * I13): a member's own Slack, and everything she is in (public and private
 * channels, group DMs and DMs), lands in her own chat source; the owner may do
 * the same from /admin into his own chat source.
 * Two people in one workspace each get their own copy of a shared channel, a
 * DM exists only in its holder's source, and one Slack user is never held by
 * two people.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { SLACK_TEAM, SLACK_USER_SCOPE, slackCalls, slackFetch, slackRefreshToken, slackTs, slackUserCode, slackUserToken, type SlackWorld } from "./helpers/slack-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import type { MemberActor } from "../src/core/members.ts";
import { collect, groupReads } from "./helpers/collections.ts";
import { lockSourceRow, setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { isolationFor, readMemberSources } from "../src/core/member-isolation.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { createAccount, getAccount, readCredential, setAccountConfig, setAccountEnabled, storeCredential, type ConnectorAccount } from "../src/core/connectors/accounts.ts";
import { ApiKeyConnectError, connectApiKey } from "../src/core/connectors/api-key-connect.ts";
import { completeConnect, ConnectError, connectorCallbackUri, disconnectAccount, startConnect, type ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { holdMemberSource } from "../src/core/connectors/member-connect.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { runConnectorSync } from "../src/core/connectors/sync-engine.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import { SLACK_USER_SCOPES, slackProvider } from "../src/core/connectors/slack/provider.ts";
import { _resetSlackUserCacheForTesting } from "../src/core/connectors/slack/adapter.ts";
import { sharedWindowsOf } from "../src/core/connectors/slack/shared-windows.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { seedGroup, seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60_000);

const kek = kekFromBytes(randomBytes(32));
const OPS: MemberActor = { actor: "ops", via: "cli" };
const ADMIN = { kind: "admin" as const, id: `admin-session-id-${"s".repeat(24)}` };
const T0 = Date.parse("2026-11-16T12:00:00.000Z");
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1", MEMRAIN_DAILY_BUDGET_USD: "5",
  MEMRAIN_SLACK_OAUTH_CLIENT_ID: "111.222", MEMRAIN_SLACK_OAUTH_CLIENT_SECRET: "slack-client-secret-value",
};
const REDIRECT = connectorCallbackUri("https://team.example.test", "slack");

const ALICE = "U0ALICE001";
const BOB = "U0BOBBY001";
const BEN = "U0BEN00001";
const GENERAL = "C0GENERAL1";
const SECRET = "G0SECRET01";
const DM = "D0ALICEBEN";
const GROUP = "G0MPIMABC1";

function providers(): ProviderRegistry {
  const r = new ProviderRegistry();
  r.register(slackProvider());
  return r;
}

/** alice and bob share #general; alice is also in #secret, a DM with Ben and a group DM. */
function world(): SlackWorld {
  return {
    channels: {
      [GENERAL]: { name: "general" },
      [SECRET]: { name: "secret", is_private: true },
      [DM]: { name: DM, is_im: true, user: BEN },
      [GROUP]: { name: "mpdm-alice--ben--bob-1", is_mpim: true },
    },
    messages: {
      [GENERAL]: [{ ts: slackTs("2026-11-15T09:00:00Z", 1), user: BOB, text: "standup at ten" }],
      [SECRET]: [{ ts: slackTs("2026-11-15T10:00:00Z", 2), user: ALICE, text: "the acquisition list" }],
      [DM]: [
        { ts: slackTs("2026-11-15T11:00:00Z", 3), user: BEN, text: "lunch tomorrow?" },
        { ts: slackTs("2026-11-15T11:01:00Z", 4), user: ALICE, text: "yes, noon" },
      ],
      [GROUP]: [{ ts: slackTs("2026-11-15T12:00:00Z", 5), user: BEN, text: "group plan" }],
    },
    users: { [ALICE]: { name: "alice", real_name: "Alice Ng" }, [BOB]: { name: "bob", real_name: "Bob Ray" }, [BEN]: { name: "ben", real_name: "Ben Okafor" } },
    people: {
      [ALICE]: { username: "alice", conversations: [GENERAL, SECRET, DM, GROUP] },
      [BOB]: { username: "bob", conversations: [GENERAL] },
    },
    calls: [],
  };
}

const deps = (e: Engine, w: SlackWorld, env: NodeJS.ProcessEnv = ENV): ConnectDeps => ({ engine: e, kek, providers: providers(), fetch: slackFetch(w), env, now: () => T0 });

async function team(e: Engine): Promise<void> {
  for (const id of ["owner", "alice", "bob", "carol"]) {
    await registerSource(e, { id: `person-${id}`, kind: "other", pathPrefix: `/person-${id}` });
    await seedMember(e, id, { personalSource: `person-${id}` }, OPS);
  }
  await registerSource(e, { id: "owner-chat", kind: "chat", pathPrefix: "/owner-chat" });
  await setSourceOwnerOnly(e, "owner-chat", true);
  // The owner keeps his DMs in a restricted collection of their own, granted to nobody.
  await collect(e, "owner-private", ["owner-chat"], { visibility: "restricted" });
  await registerSource(e, { id: "team-chat", kind: "chat", pathPrefix: "/team-chat" });
}

/**
 * A member's own Slack account in her own chat source, seeded as a Pro brain
 * holds it after her connect from its member app (Lite starts no member
 * connect): the account pinned to "<team>:<user>", her id and her sealed user
 * token.
 */
async function memberConnect(e: Engine, _w: SlackWorld, memberId: string, slackUser: string): Promise<ConnectorAccount> {
  const sourceId = await holdMemberSource(e, memberId, "chat");
  const created = await createAccount(e, {
    sourceId, provider: "slack", services: ["slack_user"], principalRef: `member:${memberId}`,
    accountLabel: `${SLACK_TEAM.name} (@${memberId})`, config: { provider_user_id: `${SLACK_TEAM.id}:${slackUser}` },
  });
  await e.query(`UPDATE connector_accounts SET member_id = $2 WHERE id = $1`, [created.id, memberId]);
  const account = (await getAccount(e, created.id))!;
  await storeCredential(e, kek, account, { access_token: slackUserToken(slackUser), token_type: "user" }, { scopes: SLACK_USER_SCOPES, expiresAt: null });
  return account;
}

const failure = async (p: Promise<unknown>) => {
  const err = await p.then(() => null, (x: unknown) => x);
  expect(err).toBeInstanceOf(ConnectError);
  return (err as ConnectError).code;
};

async function sync(storage: Storage, w: SlackWorld, accountId: string, env: NodeJS.ProcessEnv = ENV, at = T0) {
  await setAccountEnabled(storage.engine(), accountId, true);
  const rt = connectorRuntime(storage, {
    kek, providers: providers(), fetch: slackFetch(w), env, now: () => at, sleep: async () => {}, embedFn: async (t: string) => deterministicEmbed(t),
  });
  const account = (await rt.loadAccount(accountId))!;
  return runConnectorSync(storage, account, rt.depsFor(account));
}

const pages = async (e: Engine, source: string) => (await e.query<{ slug: string; title: string; body: string; truth: Record<string, unknown> }>(
  `SELECT slug, title, markdown_body AS body, compiled_truth AS truth FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug`, [source],
)).rows.map((r) => ({ ...r, truth: typeof r.truth === "string" ? JSON.parse(r.truth) as Record<string, unknown> : r.truth }));

beforeEach(() => {
  _resetLimitersForTesting();
  _resetSlackUserCacheForTesting();
});
afterEach(() => {
  _resetLimitersForTesting();
});

describe("slack user token", () => {
  it("declares the user scopes a person's own Slack needs, read-only", () => {
    expect([...SLACK_USER_SCOPES].join(",")).toBe(SLACK_USER_SCOPE);
    const p = slackProvider();
    expect(p.services["slack_user"]).toMatchObject({ scopes: [...SLACK_USER_SCOPES], sourceKinds: ["chat"], userToken: true });
    for (const s of SLACK_USER_SCOPES) expect(s).toMatch(/:(history|read)$/);
  });
});

describe("shared public windows", () => {
  const msgs = (n: number, tag: string) => Array.from({ length: n }, (_, i) => ({ ts: `1794830${String(i).padStart(3, "0")}.000001`, user: ALICE, text: `${tag} ${"x".repeat(200)}` }));
  // Value: protects=the in-memory windows stay inside their byte budget, the least recently used going first; fails_when
  // the store is bounded by count only (500 large windows) or evicts a window that was just read.
  it("keeps its windows under the byte budget, least recently used out first", () => {
    const one = JSON.stringify(msgs(20, "a")).length * 3;
    const store = sharedWindowsOf({} as Engine, { MEMRAIN_SLACK_SHARED_WINDOW_BYTES: String(2 * one + 10) });
    const T = 1_794_831_000_000;
    store.put("T:C1", "w", msgs(20, "a"), T);
    store.put("T:C2", "w", msgs(20, "b"), T);
    expect(store.get("T:C1", "w", T, T)).not.toBeNull();
    store.put("T:C3", "w", msgs(20, "c"), T);
    expect(store.get("T:C2", "w", T, T)).toBeNull();
    expect(store.get("T:C1", "w", T, T)).not.toBeNull();
    expect(store.size().bytes).toBeLessThanOrEqual(2 * one + 10);
    expect(sharedWindowsOf({} as Engine, { MEMRAIN_SLACK_SHARED_WINDOW_BYTES: "0" }).size()).toEqual({ windows: 0, bytes: 0 });
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`slack user token (${name})`, () => {
  // Value: protects=T5.3's authorize request: a person's own Slack asks for user scopes only, in user_scope, with an
  // empty bot scope, and a user grant never rides with the bot services;
  // fails_when=the user scopes go out as bot scopes (Slack would issue a bot token), or one grant mixes both kinds.
  it("asks for user scopes in user_scope with an empty scope, alone", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      const owner = await startConnect(deps(e, w), { provider: "slack", sourceId: "owner-chat", services: ["slack_user"], principalRef: "admin:operator", session: ADMIN, redirectUri: REDIRECT });
      const url = new URL(owner.authorizeUrl);
      expect(url.origin + url.pathname).toBe("https://slack.com/oauth/v2/authorize");
      expect(url.searchParams.get("scope")).toBe("");
      expect(url.searchParams.get("user_scope")).toBe(SLACK_USER_SCOPE);
      expect(url.searchParams.has("code_challenge")).toBe(false);
      expect(await failure(startConnect(deps(e, w), { provider: "slack", sourceId: "owner-chat", services: ["slack", "slack_user"], principalRef: "admin:operator", session: ADMIN, redirectUri: REDIRECT })))
        .toBe("service_combination");
    } finally { await db.close(); }
  });

  // Value: protects=I13 identity binding: the owner's connect of a Slack user a member already holds (kept from a Pro
  // database) is refused without revoking the token she syncs with; fails_when=the owner's connect takes over or
  // revokes her token.
  it("refuses the owner a Slack user a member holds", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      const alice = await memberConnect(e, w, "alice", ALICE);
      expect(alice).toMatchObject({ source_id: "m-alice-chat", member_id: "alice" });
      const owner = await startConnect(deps(e, w), { provider: "slack", sourceId: "owner-chat", services: ["slack_user"], principalRef: "admin:operator", session: ADMIN, redirectUri: REDIRECT });
      expect(await failure(completeConnect(deps(e, w), { provider: "slack", state: new URL(owner.authorizeUrl).searchParams.get("state"), code: slackUserCode(ALICE), session: ADMIN })))
        .toBe("account_not_owned");
      expect(slackCalls(w, "auth.revoke")).toEqual([]);
      expect((await e.query(`SELECT 1 FROM connector_accounts WHERE source_id = 'owner-chat'`)).rows).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=a user token is taken only for slack_user, never a write scope, and pasting stays bot-only;
  // fails_when=a bot answer is stored for a person's own Slack, a grant with chat:write is kept, or an xoxp token is
  // accepted on the paste path (which has no person to bind it to).
  it("takes a user token only for slack_user, refuses a write scope and a pasted user token", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      const d = deps(e, w);
      const ownerStart = async (sw: SlackWorld) => new URL((await startConnect(deps(e, sw), {
        provider: "slack", sourceId: "owner-chat", services: ["slack_user"], principalRef: "admin:operator", session: ADMIN, redirectUri: REDIRECT,
      })).authorizeUrl).searchParams.get("state");
      expect(await failure(completeConnect(d, { provider: "slack", state: await ownerStart(w), code: "fake-slack-code", session: ADMIN })))
        .toBe("identity");

      const writing: SlackWorld = { ...world(), userScope: `${SLACK_USER_SCOPE},chat:write` };
      expect(await failure(completeConnect(deps(e, writing), { provider: "slack", state: await ownerStart(writing), code: slackUserCode(ALICE), session: ADMIN })))
        .toBe("scope_mismatch");
      expect(slackCalls(writing, "auth.revoke").length).toBe(1);
      expect(writing.calls.find((c) => c.method === "auth.revoke")?.authorization).toBe(`Bearer ${slackUserToken(ALICE)}`);

      const pasted = await connectApiKey(d, { provider: "slack", sourceId: "owner-chat", apiKey: slackUserToken(ALICE), principalRef: "admin:operator" }).catch((x: unknown) => x);
      expect(pasted).toBeInstanceOf(ApiKeyConnectError);
      expect((pasted as ApiKeyConnectError).code).toBe("key_invalid");
      expect((await e.query(`SELECT 1 FROM connector_accounts`)).rows).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=I13 storage and privacy: each holder syncs every conversation she is in (rediscovered by
  // membership) into her own chat source; a shared channel becomes two copies under different slugs, a DM, group DM
  // or private channel is marked private and exists only in its holder's source, a DM is titled with the other
  // person, and the holder's own turns name her as the speaker owner; fails_when=one member's DM or private channel
  // reaches another's source or read set, the copies collide on one slug, or the holder's turns are left unmarked.
  it("syncs each holder's conversations into her own source; a DM exists only there", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      const alice = await memberConnect(e, w, "alice", ALICE);
      const bob = await memberConnect(e, w, "bob", BOB);
      expect((await sync(db.storage, w, alice.id)).status).toBe("success");
      expect((await sync(db.storage, w, bob.id)).status).toBe("success");
      expect(slackCalls(w, "users.conversations").map((p) => p.get("types"))).toEqual(["public_channel,private_channel,mpim,im", "public_channel,private_channel,mpim,im"]);
      expect(slackCalls(w, "conversations.info")).toEqual([]);

      const mine = await pages(e, "m-alice-chat");
      const theirs = await pages(e, "m-bob-chat");
      expect(mine.map((p) => p.title).sort()).toEqual(["#Ben Okafor · 2026-11-15", "#ben, bob · 2026-11-15", "#general · 2026-11-15", "#secret · 2026-11-15"]);
      expect(theirs.map((p) => p.title)).toEqual(["#general · 2026-11-15"]);
      expect(new Set([...mine, ...theirs].map((p) => p.slug)).size).toBe(5);
      for (const p of mine) expect({ title: p.title, private: p.truth["private"] === true }).toEqual({ title: p.title, private: p.title !== "#general · 2026-11-15" });
      const dm = mine.find((p) => p.title.startsWith("#Ben Okafor"))!;
      expect(dm.body).toContain("lunch tomorrow?");
      expect(dm.truth["speaker_owner"]).toMatchObject({ label: "Alice Ng", member: "alice", basis: "is_from_me", turns: 1 });
      expect(theirs.some((p) => p.body.includes("lunch tomorrow?") || p.body.includes("acquisition"))).toBe(false);
      // bob's token never read alice's DM or private channel.
      const bobToken = `Bearer ${slackUserToken(BOB)}`;
      expect(w.calls.filter((c) => c.authorization === bobToken && [DM, SECRET, GROUP].includes(c.params.get("channel") ?? ""))).toEqual([]);

      const ms = await readMemberSources(e, true);
      const all = (await e.query<{ id: string }>(`SELECT id FROM sources`)).rows.map((r) => r.id);
      expect(isolationFor(ms, { member: "bob", owner: false }, all, all)?.readSet ?? []).not.toContain("m-alice-chat");
      expect(isolationFor(ms, { member: "alice", owner: false }, all, all)?.readSet ?? []).not.toContain("m-bob-chat");
    } finally { await db.close(); }
  });

  // Value: protects=no Slack day is read that the chat keep time deletes again; fails_when=a first sync, or one after a
  // long pause, starts before the keep time's edge, the brain's or the account's own; why_new=the start knew
  // history_days only; seam=none
  it("never reads a day older than chat is kept", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      w.people![ALICE]!.conversations = [GENERAL];
      const { id } = await memberConnect(e, w, "alice", ALICE);
      const oldestRead = async (env: NodeJS.ProcessEnv, at = T0) => {
        w.calls.length = 0;
        expect(["success", "nothing_new"]).toContain((await sync(db.storage, w, id, env, at)).status);
        return new Date(Math.min(...slackCalls(w, "conversations.history").map((p) => Number(p.get("oldest")))) * 1000).toISOString().slice(0, 10);
      };
      const again = () => e.query(`DELETE FROM connector_cursors WHERE account_id = $1`, [id]);
      await setAccountConfig(e, id, { history_days: 60 });
      const keep = { ...ENV, MEMRAIN_CONNECTOR_RETENTION_DAYS_CHAT: "30" };
      expect(await oldestRead(keep)).toBe("2026-10-18");
      // Off for two months: it goes on at the edge, not where it stopped.
      expect(await oldestRead(keep, T0 + 60 * 86_400_000)).toBe("2026-12-17");
      await again();
      await setAccountConfig(e, id, { retention_days: 3 });
      expect(await oldestRead(keep)).toBe("2026-11-14");
      await again();
      // Kept for good: as far as the chosen 60 days.
      await setAccountConfig(e, id, { retention_days: 0 });
      // A day later: the first run's window is still in the shared ones.
      expect(await oldestRead(keep, T0 + 86_400_000)).toBe("2026-09-19");
    } finally { await db.close(); }
  });

  // Value: protects=a message that names the person, or answers in a thread they are in, opens "reply owed" in a group
  // DM and a private channel; fails_when=a mention is dropped as group talk, talk between the others counts, or a
  // public channel is judged; why_new=only one-to-one DMs were covered; seam=none
  it("counts a group message as to the person only when it mentions them or answers in their thread", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      const at = (minute: number) => slackTs(`2026-11-15T13:${String(minute).padStart(2, "0")}:00Z`, minute);
      const talk = [
        { ts: at(1), user: BEN, text: `<@${BOB}> are you in today?` },
        { ts: at(2), user: BOB, text: `<@${ALICE}|alice> can you check the draft?` },
        { ts: at(3), user: ALICE, text: "Which room do we take?", reply_count: 2, latest_reply: at(9) },
        { ts: at(4), user: BEN, text: "Budget?", reply_count: 3, latest_reply: at(8) },
        { ts: at(10), user: BEN, text: "<!here> lunch?" },
      ];
      for (const id of [GROUP, SECRET, GENERAL]) {
        w.messages[id] = talk;
        w.replies = {
          ...w.replies,
          [`${id}:${at(3)}`]: [{ ts: at(5), user: BEN, text: "The small one?", thread_ts: at(3) }, { ts: at(9), user: BOB, text: "Or the big one?", thread_ts: at(3) }],
          [`${id}:${at(4)}`]: [
            { ts: at(6), user: BOB, text: "Whose budget?", thread_ts: at(4) },
            { ts: at(7), user: ALICE, text: "Mine.", thread_ts: at(4) },
            { ts: at(8), user: BEN, text: "How much?", thread_ts: at(4) },
          ],
        };
      }
      const alice = await memberConnect(e, w, "alice", ALICE);
      expect((await sync(db.storage, w, alice.id)).status).toBe("success");
      const toMe = Object.fromEntries((await e.query<{ title: string; signals: unknown }>(
        `SELECT p.title, t.signals FROM pages p JOIN loop_threads t ON t.page_slug = p.slug WHERE p.source_id = 'm-alice-chat' AND p.title ~ '(secret|bob|general)'`,
      )).rows.map((r) => {
        const signals = (typeof r.signals === "string" ? JSON.parse(r.signals) : r.signals) as { messages: Array<{ mine: boolean; toMe: boolean }> };
        return [r.title, signals.messages.map((m) => (m.mine ? "me" : m.toMe))];
      }));
      // Minutes 1 to 10: Ben to Bob, Bob names her, her own, Ben to all, two answers in and outside her threads.
      const want: Array<boolean | "me"> = [false, true, "me", false, true, false, "me", true, true, false];
      expect(toMe).toEqual({ "#ben, bob · 2026-11-15": want, "#secret · 2026-11-15": want });
    } finally { await db.close(); }
  });

  // Value: protects=a public channel window read for one person is reused for another only when it was read after
  // that person listed her own conversations (so her membership was checked first), never for a DM or private channel;
  // fails_when=a window read before her list (when she may not have been in the channel) is handed to her.
  it("reuses a public channel window only when it was read after the reader's own list", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      const alice = await memberConnect(e, w, "alice", ALICE);
      const bob = await memberConnect(e, w, "bob", BOB);
      const bobReads = () => w.calls.filter((c) => c.method === "conversations.history" && c.authorization === `Bearer ${slackUserToken(BOB)}`).length;
      await sync(db.storage, w, alice.id, ENV, T0);
      await sync(db.storage, w, bob.id, ENV, T0 + 60_000);
      expect(bobReads()).toBe(1);
      await sync(db.storage, w, alice.id, ENV, T0 + 120_000);
      await sync(db.storage, w, bob.id, ENV, T0 + 120_000);
      expect(bobReads()).toBe(1);
      expect((await pages(e, "m-bob-chat")).map((p) => p.title)).toEqual(["#general · 2026-11-15"]);
    } finally { await db.close(); }
  });

  /** One person's run, step by step: her conversation list at `listAt`, then her pages at `readAt`. */
  async function stepwise(storage: Storage, w: SlackWorld, accountId: string, listAt: number) {
    await setAccountEnabled(storage.engine(), accountId, true);
    let clock = listAt;
    const rt = connectorRuntime(storage, { kek, providers: providers(), fetch: slackFetch(w), env: ENV, now: () => clock, sleep: async () => {} });
    const account = (await rt.loadAccount(accountId))!;
    const d = rt.depsFor(account);
    const client = d.client(account, await d.tokenSource(account, () => {}));
    const found = await d.adapter.discoverStreams!({ client, account });
    if (!found.ok) throw new Error("discovery failed");
    return {
      read: async (readAt: number, stream: string) => {
        clock = readAt;
        return d.adapter.page({ client, account, stream, cursor: null, page: 0, budget: { remaining: 100, perRun: 100 } });
      },
    };
  }

  const bodies = (res: Awaited<ReturnType<Awaited<ReturnType<typeof stepwise>>["read"]>>) =>
    res.ok ? res.items.map((i) => ("body" in i ? String(i.body) : "")).join("\n") : `failed: ${res.response.error}`;

  // Value: protects=a shared public window copied to a reader holds only messages up to her own conversation list, so a
  // message posted after she left the channel never reaches her copy; fails_when=the whole window read later with
  // another person's token is copied to her.
  it("copies a shared window only up to the reader's own list time", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      w.messages[GENERAL]!.push({ ts: slackTs(new Date(T0 + 5_000).toISOString(), 9), user: ALICE, text: "posted after bob listed" });
      const alice = await memberConnect(e, w, "alice", ALICE);
      const bob = await memberConnect(e, w, "bob", BOB);
      const bobRun = await stepwise(db.storage, w, bob.id, T0);
      // bob leaves #general; alice's run reads it at T0+10s, the new message included.
      w.people![BOB]!.conversations = [];
      await sync(db.storage, w, alice.id, ENV, T0 + 10_000);
      const before = w.calls.length;
      const page = await bobRun.read(T0 + 20_000, `slack:${GENERAL}`);
      expect(w.calls.slice(before).filter((c) => c.method === "conversations.history")).toEqual([]);
      expect(bodies(page)).toContain("standup at ten");
      expect(bodies(page)).not.toContain("posted after bob listed");
    } finally { await db.close(); }
  });

  // Value: protects=what a shared window carries beyond message text: a window with a message edited after the reader's
  // list is not used, so Slack answers her own token for it and the message is never missing from her day, and a
  // thread's replies are read with her own token too; fails_when=the edit is copied from another person's read, or the
  // message is left out and lost once its day is past the lookback.
  it("reads a window with a message edited after the reader's list, and threads, with her own token", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      const parent = slackTs("2026-11-15T13:00:00Z", 7);
      w.messages[GENERAL]!.push(
        { ts: slackTs("2026-11-15T12:30:00Z", 6), user: ALICE, text: "plan v2 after bob listed", edited: { ts: `${Math.floor((T0 + 5_000) / 1000)}.000000` } },
        { ts: parent, user: ALICE, text: "thread start", reply_count: 1, latest_reply: slackTs("2026-11-15T13:05:00Z", 8) },
      );
      w.replies = { [`${GENERAL}:${parent}`]: [{ ts: slackTs("2026-11-15T13:05:00Z", 8), user: BOB, text: "reply in thread", thread_ts: parent }] };
      const alice = await memberConnect(e, w, "alice", ALICE);
      const bob = await memberConnect(e, w, "bob", BOB);
      const bobRun = await stepwise(db.storage, w, bob.id, T0);
      await sync(db.storage, w, alice.id, ENV, T0 + 10_000);
      const before = w.calls.length;
      const page = await bobRun.read(T0 + 20_000, `slack:${GENERAL}`);
      const mine = w.calls.slice(before);
      expect(mine.filter((c) => c.method === "conversations.history").map((c) => c.authorization)).toEqual([`Bearer ${slackUserToken(BOB)}`]);
      expect(mine.filter((c) => c.method === "conversations.replies").map((c) => c.authorization)).toEqual([`Bearer ${slackUserToken(BOB)}`]);
      expect(bodies(page)).toContain("reply in thread");
      expect(bodies(page)).toContain("plan v2 after bob listed");
    } finally { await db.close(); }
  });

  // Value: protects=a channel closed by another reader's list while this reader's page was being read (after its
  // shared window was taken) is read again with her own token before anything is returned; fails_when=the window
  // taken before the close is still used for her page.
  it("reads a page again with her own token when the channel is closed while it is read", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      const parent = slackTs("2026-11-15T13:00:00Z", 7);
      w.messages[GENERAL]!.push({ ts: parent, user: ALICE, text: "thread start", reply_count: 1, latest_reply: slackTs("2026-11-15T13:05:00Z", 8) });
      w.replies = { [`${GENERAL}:${parent}`]: [{ ts: slackTs("2026-11-15T13:05:00Z", 8), user: BOB, text: "reply in thread", thread_ts: parent }] };
      const alice = await memberConnect(e, w, "alice", ALICE);
      const bob = await memberConnect(e, w, "bob", BOB);
      const bobRun = await stepwise(db.storage, w, bob.id, T0);
      await sync(db.storage, w, alice.id, ENV, T0 + 10_000);
      // While bob's page reads the thread, another reader's list shows the channel private.
      let closed = false;
      w.fetchHook = (method, authorization) => {
        if (!closed && method === "conversations.replies" && authorization === `Bearer ${slackUserToken(BOB)}`) {
          closed = true;
          sharedWindowsOf(e, ENV).close(`${SLACK_TEAM.id}:${GENERAL}`, T0 + 15_000);
        }
      };
      const before = w.calls.length;
      await bobRun.read(T0 + 20_000, `slack:${GENERAL}`);
      expect(closed).toBe(true);
      expect(w.calls.slice(before).filter((c) => c.method === "conversations.history").map((c) => c.authorization)).toEqual([`Bearer ${slackUserToken(BOB)}`]);
    } finally { await db.close(); }
  });

  // Value: protects=a channel any reader's list shows private (or archived) this run is never served from a shared
  // window again, to anyone; fails_when=a reader who listed it as public before it was converted gets the window read
  // while it was public, instead of asking Slack with her own token.
  it("drops a shared window once any reader's list shows the channel private", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      const alice = await memberConnect(e, w, "alice", ALICE);
      const bob = await memberConnect(e, w, "bob", BOB);
      const bobRun = await stepwise(db.storage, w, bob.id, T0);
      await sync(db.storage, w, alice.id, ENV, T0 + 1_000);
      w.channels[GENERAL] = { name: "general", is_private: true };
      await stepwise(db.storage, w, alice.id, T0 + 2_000);
      const before = w.calls.length;
      await bobRun.read(T0 + 3_000, `slack:${GENERAL}`);
      expect(w.calls.slice(before).filter((c) => c.method === "conversations.history").map((c) => c.authorization)).toEqual([`Bearer ${slackUserToken(BOB)}`]);
    } finally { await db.close(); }
  });

  // Value: protects=the exclude list and the per-run request allowance: an excluded conversation is not read, and a
  // run that spends its allowance ends with each conversation's cursor where it got to, so later runs finish the rest;
  // fails_when=an excluded channel is still fetched, or a spent allowance fails the run and starts it over.
  it("skips excluded conversations and resumes a run that spent its allowance", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      const alice = await memberConnect(e, w, "alice", ALICE);
      await setAccountConfig(e, alice.id, { exclude_channels: [SECRET] });
      const tight = { ...ENV, MEMRAIN_SLACK_REQUESTS_PER_RUN: "4" };
      let runs = 0;
      for (; runs < 10; runs++) {
        const before = w.calls.length;
        const r = await sync(db.storage, w, alice.id, tight);
        expect(w.calls.length - before).toBeLessThanOrEqual(4);
        if ((await pages(e, "m-alice-chat")).length === 3 && r.status === "success") break;
      }
      expect(runs).toBeGreaterThan(0);
      expect((await pages(e, "m-alice-chat")).map((p) => p.title).sort()).toEqual(["#Ben Okafor · 2026-11-15", "#ben, bob · 2026-11-15", "#general · 2026-11-15"]);
      expect(slackCalls(w, "conversations.history").filter((p) => p.get("channel") === SECRET)).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=a run cut inside the lookback leaves the cursor on the day it had reached, and a conversation that
  // reads again closes the failure held for it; fails_when=the cursor steps back to the last day the cut run finished,
  // or the hold of a person's conversation stays open for good.
  it("never moves a cursor back when a run is cut in the lookback, and closes a conversation's hold once it reads", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      w.people![ALICE]!.conversations = [GENERAL];
      const early = slackTs("2026-11-13T09:00:00Z", 1);
      const parent = slackTs("2026-11-14T09:00:00Z", 2);
      w.messages[GENERAL] = [
        { ts: early, user: BOB, text: "monday" },
        { ts: parent, user: BOB, text: "thread start", reply_count: 1, latest_reply: slackTs("2026-11-14T09:05:00Z", 3) },
      ];
      w.replies = { [`${GENERAL}:${parent}`]: [{ ts: slackTs("2026-11-14T09:05:00Z", 3), user: BOB, text: "reply", thread_ts: parent }] };
      const alice = await memberConnect(e, w, "alice", ALICE);
      expect((await sync(db.storage, w, alice.id)).status).toBe("success");
      const through = async () => (JSON.parse((await e.query<{ cursor: string }>(`SELECT cursor FROM connector_cursors WHERE account_id = $1 AND stream NOT LIKE 'older:%'`, [alice.id])).rows[0]!.cursor) as { through: string }).through;
      expect(await through()).toBe("2026-11-16");

      // A new reply rebuilds the 14th; the allowance (the list, one history window) is spent before its thread is read.
      w.messages[GENERAL]![1] = { ...w.messages[GENERAL]![1]!, reply_count: 2, latest_reply: slackTs("2026-11-14T09:06:00Z", 4) };
      await sync(db.storage, w, alice.id, { ...ENV, MEMRAIN_SLACK_REQUESTS_PER_RUN: "2" }, T0 + 3_600_000);
      expect(await through()).toBe("2026-11-16");

      await e.query(
        `INSERT INTO connector_items (account_id, external_id, external_version, fail_count, held_reason, held_until, last_error)
         VALUES ($1, $2, 'not_in_channel', 1, 'slack_not_in_channel', $3, 'slack_not_in_channel: x')`,
        [alice.id, `${GENERAL}:access`, new Date(T0 + 30 * 86_400_000).toISOString()]);
      expect((await sync(db.storage, w, alice.id, ENV, T0 + 7_200_000)).status).toBe("success");
      expect((await e.query(`SELECT 1 FROM connector_items WHERE account_id = $1 AND external_id = $2`, [alice.id, `${GENERAL}:access`])).rows).toEqual([]);
      expect((await pages(e, "m-alice-chat")).map((p) => p.title)).toEqual(["#general · 2026-11-13", "#general · 2026-11-14"]);
    } finally { await db.close(); }
  });

  // Value: protects=a message sent while a first sync still walks a conversation's days is stored by the next run;
  // fails_when=only the bot's day by day read looks at the newest days first; why_new=a person's page reads one window.
  it("reads the newest days first while a person's first sync takes several runs", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      w.people![ALICE]!.conversations = [GENERAL];
      const at = (daysAgo: number, seq: number) => slackTs(new Date(T0 - daysAgo * 86_400_000).toISOString(), seq);
      w.messages[GENERAL] = [10, 9, 8, 7, 6, 5].map((d) => ({ ts: at(d, d), user: BOB, text: `minus ${d}` }));
      const alice = await memberConnect(e, w, "alice", ALICE);
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2" };
      const days = async () => (await pages(e, "m-alice-chat")).map((p) => p.title.slice(-10));
      const dayOf = (daysAgo: number) => new Date(T0 - daysAgo * 86_400_000).toISOString().slice(0, 10);
      await sync(db.storage, w, alice.id, env);
      expect(await days()).toEqual([dayOf(10), dayOf(9)]);
      w.messages[GENERAL]!.push({ ts: at(0, 20), user: BOB, text: "sent meanwhile" });
      await sync(db.storage, w, alice.id, env, T0 + 3_600_000);
      expect(await days()).toEqual([10, 9, 8, 7, 0].map(dayOf));
      for (let i = 2; i < 5; i++) await sync(db.storage, w, alice.id, env, T0 + i * 3_600_000);
      expect(await days()).toEqual([10, 9, 8, 7, 6, 5, 0].map(dayOf));
    } finally { await db.close(); }
  });

  // Value: protects=an older load follows the same rules as the live read: private pages for DMs, the member's own words
  // marked, nothing of an excluded conversation, nothing left for or taken from other people's windows; fails_when=older
  // days take another code path; why_new=older items (older.ts); seam=none
  it("loads older days of a person's conversations under the rules of the live read", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      w.messages[DM]!.push({ ts: slackTs("2026-08-03T11:00:00Z", 21), user: BEN, text: "summer lunch?" }, { ts: slackTs("2026-08-03T11:01:00Z", 22), user: ALICE, text: "gladly" });
      w.messages[SECRET]!.push({ ts: slackTs("2026-08-04T10:00:00Z", 23), user: ALICE, text: "the summer list" });
      w.messages[GENERAL]!.push({ ts: slackTs("2026-08-05T10:00:00Z", 24), user: BOB, text: "summer standup" });
      const alice = await memberConnect(e, w, "alice", ALICE);
      await setAccountConfig(e, alice.id, { exclude_channels: [SECRET], retention_days: 0 });
      await sync(db.storage, w, alice.id);
      await setAccountConfig(e, alice.id, { history_from: "2026-07-01T00:00:00.000Z" });
      const before = sharedWindowsOf(e, ENV).size().windows;
      expect(await sync(db.storage, w, alice.id, ENV, T0 + 3_600_000)).toMatchObject({ status: "success", counts: { deletions_seen: 0 } });
      const august = (await pages(e, "m-alice-chat")).filter((p) => p.title.includes("2026-08"));
      expect(august.map((p) => p.title).sort()).toEqual(["#Ben Okafor · 2026-08-03", "#general · 2026-08-05"]);
      const dm = august.find((p) => p.title.startsWith("#Ben"))!;
      expect(dm.truth["private"]).toBe(true);
      expect(august.find((p) => p.title.startsWith("#general"))!.truth["private"]).toBeUndefined();
      expect(dm.truth["speaker_owner"]).toMatchObject({ label: "Alice Ng", member: "alice" });
      expect(slackCalls(w, "conversations.history").filter((p) => p.get("channel") === SECRET)).toEqual([]);
      // The live read of the public channel keeps its one window; the older one leaves none.
      expect(sharedWindowsOf(e, ENV).size().windows).toBeLessThanOrEqual(before + 1);
    } finally { await db.close(); }
  });

  // Value: protects=the owner's own Slack (his DMs, and members' private messages to him) lands only in an owner-only
  // source, read by no grantee whatever the source's grants say; fails_when=it can be connected into a chat source other
  // people read, or a member holding a key for that source reads the owner's DM page.
  it("puts the owner's own Slack only into an owner-only source no grantee reads", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      await setOwner(e, "owner");
      const w: SlackWorld = { ...world(), people: { ...world().people, [ALICE]: { username: "alice", conversations: [DM] } } };
      const start = (sourceId: string) => startConnect(deps(e, w), { provider: "slack", sourceId, services: ["slack_user"], principalRef: "admin:operator", session: ADMIN, redirectUri: REDIRECT });
      expect(await failure(start("team-chat"))).toBe("source_not_owner_only");
      // A member's personal source is hers, whatever its kind.
      expect(await failure(start("person-alice"))).toBe("member_source");
      const started = await start("owner-chat");
      // Switched off between the consent and its callback: still refused.
      await setSourceOwnerOnly(e, "owner-chat", false);
      expect(await failure(completeConnect(deps(e, w), { provider: "slack", state: new URL(started.authorizeUrl).searchParams.get("state"), code: slackUserCode(ALICE), session: ADMIN })))
        .toBe("source_not_owner_only");
      await setSourceOwnerOnly(e, "owner-chat", true);
      const again = await start("owner-chat");
      const { account } = await completeConnect(deps(e, w), { provider: "slack", state: new URL(again.authorizeUrl).searchParams.get("state"), code: slackUserCode(ALICE), session: ADMIN });
      expect((await sync(db.storage, w, account.id)).status).toBe("success");
      const [dm] = await pages(e, "owner-chat");
      expect(dm!.truth["private"]).toBe(true);
      const grantee = { token: "t-bob", clientId: "bob-laptop", scopes: ["read"], isPublic: false, memberId: "bob", sourceId: "owner-chat", allowedSources: ["owner-chat", "person-bob"] };
      const read = await dispatchTool(db.storage, { name: "page_get", arguments: { slug: dm!.slug } }, { authInfo: grantee });
      expect(read.isError).toBe(true);
      expect(JSON.stringify(read)).not.toContain("lunch tomorrow?");

      // While it holds his Slack or what it read, the source stays owner-only and sits in no group's collection.
      await seedGroup(e, "sales");
      await groupReads(e, "sales", []);
      await expect(setSourceOwnerOnly(e, "owner-chat", false)).rejects.toThrow(/disconnect/);
      await expect(collect(e, "group-sales", ["owner-chat"])).rejects.toThrow(/owner-only/);
      // Open from before the rule: the chats alone keep it out.
      await e.query(`UPDATE sources SET owner_only = FALSE WHERE id = 'owner-chat'`);
      await expect(collect(e, "group-sales", ["owner-chat"])).rejects.toThrow(/own Slack/);
      await e.query(`UPDATE sources SET owner_only = TRUE WHERE id = 'owner-chat'`);
      expect((await e.query(`SELECT collection_id FROM sources WHERE id = 'owner-chat'`)).rows).toEqual([{ collection_id: "owner-private" }]);
      await disconnectAccount(deps(e, w), account.id);
      await expect(setSourceOwnerOnly(e, "owner-chat", false)).rejects.toThrow(/erase/);
      await e.query(`UPDATE pages SET deleted_at = now() WHERE source_id = 'owner-chat'`);
      expect(await setSourceOwnerOnly(e, "owner-chat", false)).toEqual({ source_id: "owner-chat", owner_only: false });
    } finally { await db.close(); }
  });

  // Value: protects=turning owner-only off, or sharing the source with a group, cannot slip between the hold check and
  // an owner's Slack connect landing on the same source: both lock the source row; fails_when=the check reads before
  // the connect commits and the update lands after it, leaving his DMs in a source others may read.
  it.skipIf(name !== "Postgres")("refuses owner-only off and a group share racing a Slack connect on the source", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      await seedGroup(e, "sales");
      await groupReads(e, "sales", []);
      let release = () => {};
      const gate = new Promise<void>((r) => { release = r; });
      const landing = e.transaction(async (tx) => {
        await lockSourceRow(tx, "owner-chat");
        await createAccount(tx, { sourceId: "owner-chat", provider: "slack", services: ["slack_user"], principalRef: "admin:operator", accountLabel: "Example Team (@alice)" });
        await gate;
      });
      await Bun.sleep(100);
      const off = setSourceOwnerOnly(e, "owner-chat", false).then(() => "turned off", (x: unknown) => String(x));
      await Bun.sleep(300);
      release();
      await landing;
      expect(await off).toMatch(/disconnect/);
      expect((await e.query<{ owner_only: boolean }>(`SELECT owner_only FROM sources WHERE id = 'owner-chat'`)).rows[0]!.owner_only).toBe(true);

      // A placement into the group's collection started while another transaction makes the source owner-only waits for
      // that transaction (both lock the source row), then is refused: the source never lands in the group's collection.
      let releaseShare = () => {};
      const shareGate = new Promise<void>((r) => { releaseShare = r; });
      const closing = e.transaction(async (tx) => {
        await lockSourceRow(tx, "team-chat");
        await tx.query(`UPDATE sources SET owner_only = TRUE WHERE id = 'team-chat'`);
        await shareGate;
      });
      await Bun.sleep(100);
      const share = collect(e, "group-sales", ["team-chat"]).then(() => "shared", (x: unknown) => x);
      await Bun.sleep(300);
      releaseShare();
      await closing;
      expect(await share).toBeInstanceOf(Error);
      expect((await e.query(`SELECT collection_id FROM sources WHERE id = 'team-chat'`)).rows).toEqual([{ collection_id: null }]);
    } finally { await db.close(); }
  });

  // Value: protects=with Slack token rotation on, a disconnect and a refused grant revoke the person's access token
  // (auth.revoke takes no refresh token), renewing an expired one first, so no DM-reading token stays live at Slack;
  // fails_when=the revoke sends the refresh token, fails, and a forced disconnect drops a token Slack still honours.
  it("revokes with the access token under token rotation, renewing an expired one first", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w: SlackWorld = { ...world(), rotation: true };
      const writing: SlackWorld = { ...world(), rotation: true, userScope: `${SLACK_USER_SCOPE},chat:write` };
      const ownerConnect = async (sw: SlackWorld) => {
        const started = await startConnect(deps(e, sw), { provider: "slack", sourceId: "owner-chat", services: ["slack_user"], principalRef: "admin:operator", session: ADMIN, redirectUri: REDIRECT });
        const state = new URL(started.authorizeUrl).searchParams.get("state");
        return (await completeConnect(deps(e, sw), { provider: "slack", state, code: slackUserCode(ALICE), session: ADMIN })).account;
      };
      expect(await failure(ownerConnect(writing))).toBe("scope_mismatch");
      expect(writing.calls.filter((c) => c.method === "auth.revoke").map((c) => c.authorization)).toEqual([`Bearer ${slackUserToken(ALICE)}`]);

      const alice = await ownerConnect(w);
      expect((await readCredential(e, kek, alice.id))?.tokens.refresh_token).toBe(slackRefreshToken(ALICE));
      await e.query(`UPDATE connector_credentials SET expires_at = $2 WHERE account_id = $1`, [alice.id, new Date(T0 - 3_600_000).toISOString()]);
      expect(await disconnectAccount(deps(e, w), alice.id)).toEqual({ revoked: true, credentialKept: false });
      const refresh = w.calls.findIndex((c) => c.method === "oauth.v2.access" && c.params.get("grant_type") === "refresh_token");
      const revoke = w.calls.findIndex((c) => c.method === "auth.revoke");
      expect(refresh).toBeGreaterThanOrEqual(0);
      expect(revoke).toBeGreaterThan(refresh);
      expect(w.calls[revoke]!.authorization).toBe(`Bearer ${slackUserToken(ALICE)}`);
    } finally { await db.close(); }
  });

  // Value: protects=disconnecting one person's Slack revokes her own user token at Slack, never another member's;
  // fails_when=the per-workspace token sharing of the bot (tokenPerIdentity) keeps the user token alive because
  // another member of the same workspace is connected, or the revoke uses another token.
  it("revokes only the holder's own user token on disconnect", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await team(e);
      const w = world();
      const alice = await memberConnect(e, w, "alice", ALICE);
      const bob = await memberConnect(e, w, "bob", BOB);
      expect(await disconnectAccount(deps(e, w), alice.id)).toEqual({ revoked: true, credentialKept: false });
      expect(w.calls.filter((c) => c.method === "auth.revoke").map((c) => c.authorization)).toEqual([`Bearer ${slackUserToken(ALICE)}`]);
      expect((await getAccount(e, bob.id))?.status).toBe("active");
    } finally { await db.close(); }
  });
});

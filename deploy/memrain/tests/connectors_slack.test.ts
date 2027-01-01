/**
 * The Slack connector against a fake workspace (tests/helpers/slack-fake.ts),
 * on both engines: connecting with the OAuth v2 flow or a pasted internal-app
 * bot token, and syncing an explicit channel allowlist as one page per channel
 * per UTC day. An unchanged day costs one history read and no reply reads; an
 * edit inside the lookback rebuilds its day; a channel taken off the
 * allowlist is no longer read and keeps its pages; a rate limit past the
 * client's wait ends the run partial with the cursor where it was; a channel
 * the bot was not invited to is held without stopping the others.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { collect } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { plainRefTwin } from "./helpers/ref-twin.ts";
import { SLACK_BOT_TOKEN, SLACK_PUBLIC_SCOPE, SLACK_TEAM, slackCalls, slackFetch, slackTs, type SlackWorld } from "./helpers/slack-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { getAccount, readCredential, setAccountConfig, setAccountEnabled, type ConnectorAccount } from "../src/core/connectors/accounts.ts";
import { ApiKeyConnectError, connectApiKey } from "../src/core/connectors/api-key-connect.ts";
import { setOAuthClient } from "../src/core/connectors/oauth-clients.ts";
import { completeConnect, ConnectError, connectorCallbackUri, disconnectAccount, startConnect, type ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { builtinProviders, ProviderRegistry } from "../src/core/connectors/providers.ts";
import { connectorRuntime } from "../src/core/connectors/runtime.ts";
import { runConnectorSync } from "../src/core/connectors/sync-engine.ts";
import { olderStream, parseOlderCursor } from "../src/core/connectors/older.ts";
import { heldItemCount, readCursor, recordItemSettled, writeCursor } from "../src/core/connectors/sync-store.ts";
import { listAccountStatus } from "../src/core/connectors/account-status.ts";
import { privateChatPagesInSharedSources } from "../src/core/connectors/slack/restamp.ts";
import { markChatDayPrivate } from "../src/core/connectors/render.ts";
import { accountStatusLine } from "../src/commands/connectors.ts";
import { putPage } from "../src/core/pages.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { _resetLimitersForTesting } from "../src/core/connectors/limiter.ts";
import { accountRef, shortHash, PASTED_TOKEN } from "../src/core/connectors/model.ts";
import { SLACK_PRIVATE_SCOPES, SLACK_PUBLIC_SCOPES, slackProvider } from "../src/core/connectors/slack/provider.ts";
import { slackStream } from "../src/core/connectors/slack/adapter.ts";
import { BACKFILL_DONE_KEY } from "../src/core/connectors/backfill.ts";
import { slackText } from "../src/core/connectors/slack/text.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";

setDefaultTimeout(30_000);

const kek = kekFromBytes(randomBytes(32));
const SESSION = `admin-session-id-${"s".repeat(24)}`;
const SOURCE = "team-chat";
const T0 = Date.parse("2026-11-16T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ENV: NodeJS.ProcessEnv = { MEMRAIN_CONNECTORS_ENABLED: "1", MEMRAIN_DAILY_BUDGET_USD: "5" };
const GENERAL = "C0GENERAL1";
const RANDOM = "C0RANDOM01";
const SECRET = "G0SECRET01";

function providers(): ProviderRegistry {
  const r = new ProviderRegistry();
  r.register(slackProvider());
  return r;
}

/** A small workspace: a thread on the 14th, a message on the 15th, lunch talk in #random. */
function world(): SlackWorld {
  const thread = slackTs("2026-11-14T10:00:00Z", 1);
  return {
    channels: { [GENERAL]: { name: "general" }, [RANDOM]: { name: "random" } },
    messages: {
      [GENERAL]: [
        { ts: thread, user: "U0ANA00001", text: "Ship it, <@U0BEN00001>?", reply_count: 1, latest_reply: slackTs("2026-11-14T10:05:00Z", 2) },
        { ts: slackTs("2026-11-14T10:01:00Z", 3), user: "U0BEN00001", subtype: "channel_join", text: "<@U0BEN00001> has joined the channel" },
        { ts: slackTs("2026-11-15T09:00:00Z", 4), user: "U0BEN00001", text: "Deploy done &amp; verified" },
      ],
      [RANDOM]: [{ ts: slackTs("2026-11-15T11:00:00Z", 5), user: "U0ANA00001", text: "lunch?" }],
    },
    replies: { [`${GENERAL}:${thread}`]: [{ ts: slackTs("2026-11-14T10:05:00Z", 2), user: "U0BEN00001", text: "yes", thread_ts: thread }] },
    users: { U0ANA00001: { name: "ana", real_name: "Ana Lee" }, U0BEN00001: { name: "ben", real_name: "Ben Okafor" } },
    calls: [],
  };
}

describe("slack provider", () => {
  it("ships in the built-in registry with read-only bot scopes and Slack's OAuth v2 endpoints", () => {
    const slack = builtinProviders().get("slack");
    expect(slack).not.toBeNull();
    expect(slack!.authorizeUrl).toBe("https://slack.com/oauth/v2/authorize");
    expect(slack!.tokenUrl).toBe("https://slack.com/api/oauth.v2.access");
    expect(slack!.scopeSeparator).toBe(",");
    expect(slack!.baseScopes).toEqual([]);
    expect(slack!.services.slack!.scopes).toEqual([...SLACK_PUBLIC_SCOPES]);
    expect(slack!.services.slack!.sourceKinds).toEqual(["chat"]);
    expect(slack!.services.slack_private!.scopes).toEqual([...SLACK_PRIVATE_SCOPES]);
    expect(slack!.sync?.apiOrigin).toBe("https://slack.com");
    for (const s of Object.values(slack!.services).flatMap(v => v.scopes)) expect(s).toMatch(/:(history|read)$/);
  });

  it("turns Slack mrkdwn into plain text: mentions by name, channels, links and escapes", () => {
    const names: Record<string, string> = { U0ANA00001: "Ana Lee" };
    const name = (id: string) => names[id] ?? id;
    expect(slackText("Hi <@U0ANA00001>, see <#C0GENERAL1|general>", name)).toBe("Hi @Ana Lee, see #general");
    expect(slackText("<https://example.com/doc|the doc> and <https://example.com/x>", name)).toBe("the doc (https://example.com/doc) and https://example.com/x");
    expect(slackText("<!here> 1 &lt; 2 &amp;&amp; 3 &gt; 2", name)).toBe("@here 1 < 2 && 3 > 2");
    expect(slackText("<mailto:ana@example.com|ana@example.com>", name)).toBe("ana@example.com");
    expect(slackText("<@U0NOBODY1>", name)).toBe("@U0NOBODY1");
  });

  // Value: protects=the re-stamp changes only the header under the title; fails_when=a message reading
  // "Chat channel day · ..." is rewritten; why_new=new helper; seam=pure function.
  it("re-marks only a chat day's header private", () => {
    const body = "# #general · 2026-11-14\n\nChat channel day · 1 message\n\n10:00 Ana\nChat channel day · not a header\n";
    expect(markChatDayPrivate(body)).toBe("# #general · 2026-11-14\n\nPrivate chat channel day · 1 message\n\n10:00 Ana\nChat channel day · not a header\n");
    expect(markChatDayPrivate(markChatDayPrivate(body))).toBe(markChatDayPrivate(body));
  });

  it("names a stream after the channel id", () => {
    expect(slackStream(GENERAL)).toBe(`slack:${GENERAL}`);
  });
});

beforeEach(() => _resetLimitersForTesting());
afterEach(() => _resetLimitersForTesting());

const count = async (e: Engine, sql: string, params: unknown[] = []) =>
  Number((await e.query<{ n: number }>(sql, params)).rows[0]!.n);

const daySlug = (channel: string, day: string) => `chat/${accountRef(SLACK_TEAM.name, "slack")}/${shortHash(`channel:${channel}`)}/${day}`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`slack connector (${name})`, () => {
  async function pasteToken(storage: Storage, w: SlackWorld, channels: string[] = [GENERAL, RANDOM]): Promise<ConnectorAccount> {
    const e = storage.engine();
    await registerSource(e, { id: SOURCE, kind: "chat", pathPrefix: "chat/" });
    await collect(e, "personal", [SOURCE]);
    const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: slackFetch(w), env: ENV, now: () => T0 };
    const { account } = await connectApiKey(deps, { provider: "slack", sourceId: SOURCE, apiKey: SLACK_BOT_TOKEN, principalRef: "admin:operator" });
    await setAccountConfig(e, account.id, { channels, history_days: 5 });
    await setAccountEnabled(e, account.id, true);
    return (await getAccount(e, account.id))!;
  }

  async function run(storage: Storage, w: SlackWorld, accountId: string, at: number = T0, env: NodeJS.ProcessEnv = ENV) {
    const rt = connectorRuntime(storage, {
      kek, providers: providers(), fetch: slackFetch(w), env, now: () => at, sleep: async () => {},
      embedFn: async (t: string) => deterministicEmbed(t),
    });
    const account = (await rt.loadAccount(accountId))!;
    return runConnectorSync(storage, account, rt.depsFor(account));
  }

  const body = async (e: Engine, slug: string) =>
    (await e.query<{ markdown_body: string }>(`SELECT markdown_body FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [slug])).rows[0]?.markdown_body ?? null;

  it("connects over OAuth v2 with comma-separated read-only scopes and leaves the account off", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "chat", pathPrefix: "chat/" });
      await collect(e, "personal", [SOURCE]);
      await setOAuthClient(e, kek, "slack", "111.222", "byo-slack-client-secret");
      const w = world();
      const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: slackFetch(w), env: {}, now: () => T0 };
      const started = await startConnect(deps, {
        provider: "slack", sourceId: SOURCE, services: ["slack"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION },
        redirectUri: connectorCallbackUri("https://brain.example.test", "slack"),
      });
      const url = new URL(started.authorizeUrl);
      expect(url.origin + url.pathname).toBe("https://slack.com/oauth/v2/authorize");
      expect(url.searchParams.get("scope")).toBe(SLACK_PUBLIC_SCOPE);
      expect(url.searchParams.get("redirect_uri")).toBe("https://brain.example.test/admin/connectors/callback/slack");
      // Slack refuses PKCE from an app that did not opt into it, and the app holds a client secret.
      expect(url.searchParams.has("code_challenge")).toBe(false);
      expect(url.searchParams.has("code_challenge_method")).toBe(false);
      const { account } = await completeConnect(deps, { provider: "slack", state: url.searchParams.get("state"), code: "fake-slack-code", session: { kind: "admin", id: SESSION } });
      expect(account.account_label).toBe(SLACK_TEAM.name);
      expect(account.services).toEqual(["slack"]);
      expect(account.enabled).toBe(false);
      expect(account.config["provider_user_id"]).toBe(SLACK_TEAM.id);
      expect(account.config[PASTED_TOKEN]).toBeUndefined();
      const exchange = slackCalls(w, "oauth.v2.access")[0]!;
      expect(exchange.get("client_id")).toBe("111.222");
      expect(exchange.get("client_secret")).toBe("byo-slack-client-secret");
      expect(exchange.has("code_verifier")).toBe(false);
    } finally { await db.close(); }
  });

  it("refuses and revokes a grant that can write to Slack", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "chat", pathPrefix: "chat/" });
      await collect(e, "personal", [SOURCE]);
      await setOAuthClient(e, kek, "slack", "111.222", "byo-slack-client-secret");
      const w = { ...world(), scope: `${SLACK_PUBLIC_SCOPE},chat:write` };
      const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: slackFetch(w), env: {}, now: () => T0 };
      const started = await startConnect(deps, {
        provider: "slack", sourceId: SOURCE, services: ["slack"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION },
        redirectUri: connectorCallbackUri("https://brain.example.test", "slack"),
      });
      const state = new URL(started.authorizeUrl).searchParams.get("state");
      const err = await completeConnect(deps, { provider: "slack", state, code: "fake-slack-code", session: { kind: "admin", id: SESSION } }).catch(x => x);
      expect(err).toBeInstanceOf(ConnectError);
      expect((err as ConnectError).code).toBe("scope_mismatch");
      expect(slackCalls(w, "auth.revoke")).toHaveLength(1);
      expect(await count(e, "SELECT count(*)::int AS n FROM connector_accounts")).toBe(0);
    } finally { await db.close(); }
  });

  /** An OAuth connect into `sourceId` through Slack's fake: started, then called back with a code. */
  async function oauthConnect(deps: ConnectDeps, sourceId: string = SOURCE) {
    await setOAuthClient(deps.engine, kek, "slack", "111.222", "byo-slack-client-secret");
    const started = await startConnect(deps, {
      provider: "slack", sourceId, services: ["slack"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION },
      redirectUri: connectorCallbackUri("https://brain.example.test", "slack"),
    });
    const state = new URL(started.authorizeUrl).searchParams.get("state");
    return completeConnect(deps, { provider: "slack", state, code: "fake-slack-code", session: { kind: "admin", id: SESSION } });
  }

  it("refuses a widened grant for a workspace a live account syncs without revoking the token they share", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      await pasteToken(db.storage, w);
      // Slack adds scopes on a reinstall and hands back the workspace's one bot token: revoking it would cut off the live account.
      const wide = { ...w, scope: `${SLACK_PUBLIC_SCOPE},chat:write` };
      const err = await oauthConnect({ engine: e, kek, providers: providers(), fetch: slackFetch(wide), env: {}, now: () => T0 }).catch(x => x);
      expect(err).toBeInstanceOf(ConnectError);
      expect((err as ConnectError).code).toBe("scope_mismatch_not_revoked");
      expect(slackCalls(wide, "auth.revoke")).toHaveLength(0);
    } finally { await db.close(); }
  });

  it("takes a pasted bot token: checks it with Slack, refuses user tokens and write scopes", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "chat", pathPrefix: "chat/" });
      await collect(e, "personal", [SOURCE]);
      const deps = (w: SlackWorld): ConnectDeps => ({ engine: e, kek, providers: providers(), fetch: slackFetch(w), env: ENV, now: () => T0 });
      const userToken = ["xoxp", "fake", "user", "token", "value"].join("-");
      const bad = await connectApiKey(deps(world()), { provider: "slack", sourceId: SOURCE, apiKey: userToken, principalRef: "admin:operator" }).catch(x => x);
      expect(bad).toBeInstanceOf(ApiKeyConnectError);
      expect((bad as ApiKeyConnectError).code).toBe("key_invalid");

      const writer = { ...world(), scope: `${SLACK_PUBLIC_SCOPE},chat:write` };
      const wide = await connectApiKey(deps(writer), { provider: "slack", sourceId: SOURCE, apiKey: SLACK_BOT_TOKEN, principalRef: "admin:operator" }).catch(x => x);
      expect(wide).toBeInstanceOf(ApiKeyConnectError);
      expect((wide as ApiKeyConnectError).code).toBe("scope_mismatch");
      expect(await count(e, "SELECT count(*)::int AS n FROM connector_accounts")).toBe(0);

      const priv = { ...world(), scope: `${SLACK_PUBLIC_SCOPE},groups:history,groups:read` };
      const { account } = await connectApiKey(deps(priv), { provider: "slack", sourceId: SOURCE, apiKey: SLACK_BOT_TOKEN, principalRef: "admin:operator" });
      expect(account.account_label).toBe(SLACK_TEAM.name);
      expect([...account.services].sort()).toEqual(["slack", "slack_private"]);
      expect(account.enabled).toBe(false);
      expect(account.config[PASTED_TOKEN]).toBe(true);
      expect((await readCredential(e, kek, account.id))!.tokens.access_token).toBe(SLACK_BOT_TOKEN);
    } finally { await db.close(); }
  });

  it("writes one page per channel day, then an unchanged day costs one history read and no reply reads", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w);
      w.calls.length = 0;

      const first = await run(db.storage, w, account.id);
      expect(first.status).toBe("success");
      expect(first.counts.pages_written).toBe(3);
      const thread = (await body(e, daySlug(GENERAL, "2026-11-14")))!;
      expect(thread).toContain("Ship it, @Ben Okafor?");
      expect(thread).toContain("yes");
      expect(thread).not.toContain("has joined the channel");
      expect(await body(e, daySlug(GENERAL, "2026-11-15"))).toContain("Deploy done & verified");
      expect(await body(e, daySlug(RANDOM, "2026-11-15"))).toContain("lunch?");
      // Five days per channel on the first sync, one history read each.
      expect(slackCalls(w, "conversations.history")).toHaveLength(10);
      expect(slackCalls(w, "conversations.replies")).toHaveLength(1);
      expect(JSON.parse((await readCursor(e, account.id, slackStream(GENERAL)))!)).toEqual({ v: 1, through: "2026-11-16", threads: "2026-11-16" });
      const truth = (await e.query<{ compiled_truth: Record<string, unknown>; type: string }>(
        `SELECT compiled_truth, type FROM pages WHERE slug = $1`, [daySlug(GENERAL, "2026-11-14")])).rows[0]!;
      expect(truth.type).toBe("connector-chat");
      expect(truth.compiled_truth).toMatchObject({ origin: "connector", trust: "untrusted", connector: "slack" });
      // Each day keeps the link to its first message; the workspace's address is asked for once a run, and not at all by a run that writes nothing.
      const links = (await e.query<{ url: string }>(`SELECT source_url AS url FROM connector_items ORDER BY external_id`)).rows.map(r => r.url);
      expect(links).toHaveLength(3);
      for (const url of links) expect(url).toMatch(/^https:\/\/example-team\.slack\.com\/archives\/C[A-Z0-9]+\/p\d{16}$/);
      expect(slackCalls(w, "auth.test")).toHaveLength(1);

      w.calls.length = 0;
      const second = await run(db.storage, w, account.id, T0 + HOUR);
      expect(slackCalls(w, "auth.test")).toHaveLength(0);
      expect(second.status).toBe("nothing_new");
      expect(second.counts.pages_written).toBe(0);
      // The lookback re-reads the last three days and today, once each, and no thread.
      const days = slackCalls(w, "conversations.history").filter(q => q.get("channel") === GENERAL).map(q => q.get("oldest"));
      expect(days).toHaveLength(4);
      expect(new Set(days).size).toBe(4);
      expect(slackCalls(w, "conversations.replies")).toHaveLength(0);
      expect(slackCalls(w, "users.info")).toHaveLength(0);
    } finally { await db.close(); }
  });

  it("stores a day longer than the listing cap with its newest messages and moves the cursor past it", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      // One message a page: 30 on the 14th is more pages than one listing walks.
      w.historyPageSize = 1;
      w.messages[RANDOM] = Array.from({ length: 30 }, (_, i) => ({
        ts: slackTs(`2026-11-14T08:${String(i).padStart(2, "0")}:00Z`, 100 + i), user: "U0ANA00001", text: `msg-${String(i + 1).padStart(2, "0")}`,
      }));
      const account = await pasteToken(db.storage, w, [RANDOM]);

      const result = await run(db.storage, w, account.id);
      expect(result.status).toBe("success");
      const day = (await body(e, daySlug(RANDOM, "2026-11-14")))!;
      expect(day).toContain("msg-30");
      expect(day).toContain("msg-06");
      expect(day).not.toContain("msg-05");
      expect(day).toContain("Only part of this day is stored: a listing held more than 5,000 messages.");
      const truth = (await e.query<{ compiled_truth: Record<string, unknown> }>(`SELECT compiled_truth FROM pages WHERE slug = $1`, [daySlug(RANDOM, "2026-11-14")])).rows[0]!;
      expect(truth.compiled_truth.truncated).toBe(true);

      // The five oldest go upstream: the day now fits one listing, with the same messages kept.
      w.messages[RANDOM] = w.messages[RANDOM]!.slice(5);
      await run(db.storage, w, account.id, T0 + HOUR);
      expect(await body(e, daySlug(RANDOM, "2026-11-14"))).not.toContain("Only part of this day");
      expect(JSON.parse((await readCursor(e, account.id, slackStream(RANDOM)))!)).toEqual({ v: 1, through: "2026-11-16", threads: "2026-11-16" });
    } finally { await db.close(); }
  });

  it("rebuilds a day whose message was edited inside the lookback, reading only that day's threads", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w);
      await run(db.storage, w, account.id);
      const parent = w.messages[GENERAL]![0]!;
      w.messages[GENERAL]![0] = { ...parent, text: "Ship it today, <@U0BEN00001>?", edited: { ts: slackTs("2026-11-16T08:00:00Z") } };
      w.calls.length = 0;

      const result = await run(db.storage, w, account.id, T0 + HOUR);
      expect(result.status).toBe("success");
      expect(result.counts.pages_written).toBe(1);
      expect(await body(e, daySlug(GENERAL, "2026-11-14"))).toContain("Ship it today, @Ben Okafor?");
      expect(slackCalls(w, "conversations.replies").map(q => q.get("ts"))).toEqual([parent.ts]);
    } finally { await db.close(); }
  });

  // Value: protects=days stored before an update (embedding cost); fails_when=a forward an older release left out is written into an unchanged day.
  it("leaves a day stored without its forward as it is until somebody writes or edits on it", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w, [GENERAL]);
      await run(db.storage, w, account.id);
      const slug = daySlug(GENERAL, "2026-11-14");
      const before = await body(e, slug);
      // What an older release did not read.
      const parent = { ...w.messages[GENERAL]![0]!, attachments: [{ is_share: true, author_name: "cara", text: "The budget is approved.", ts: slackTs("2026-11-13T08:00:00Z") }] };
      w.messages[GENERAL]![0] = parent;

      for (const at of [T0 + HOUR, T0 + 24 * HOUR, T0 + 25 * HOUR]) expect((await run(db.storage, w, account.id, at)).counts.pages_written).toBe(0);
      expect(await body(e, slug)).toBe(before);
      expect(await count(e, "SELECT COUNT(*)::int AS n FROM page_versions WHERE slug = $1", [slug])).toBe(1);

      w.messages[GENERAL]![0] = { ...parent, text: "Ship it today?", edited: { ts: slackTs("2026-11-17T13:30:00Z") } };
      expect((await run(db.storage, w, account.id, T0 + 26 * HOUR)).counts.pages_written).toBe(1);
      expect(await body(e, slug)).toContain("The budget is approved.");
    } finally { await db.close(); }
  });

  it("picks up an edited thread reply inside the lookback by the next UTC day, without reading threads every run", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w, [GENERAL]);
      await run(db.storage, w, account.id);
      const parent = w.messages[GENERAL]![0]!;
      const reply = w.replies![`${GENERAL}:${parent.ts}`]![0]!;
      w.replies![`${GENERAL}:${parent.ts}`]![0] = { ...reply, text: "yes, after the fix", edited: { ts: slackTs("2026-11-16T13:00:00Z") } };

      w.calls.length = 0;
      await run(db.storage, w, account.id, T0 + HOUR);
      expect(slackCalls(w, "conversations.replies")).toHaveLength(0);

      w.calls.length = 0;
      const nextDay = await run(db.storage, w, account.id, T0 + 24 * HOUR);
      expect(nextDay.counts.pages_written).toBe(1);
      expect(slackCalls(w, "conversations.replies").map(q => q.get("ts"))).toEqual([parent.ts]);
      expect(await body(e, daySlug(GENERAL, "2026-11-14"))).toContain("yes, after the fix");
    } finally { await db.close(); }
  });

  it("reconnects a renamed workspace's pasted token onto its own account by team id", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w, [GENERAL]);
      const renamed = slackFetch(w);
      const deps: ConnectDeps = {
        engine: e, kek, providers: providers(), env: ENV, now: () => T0,
        fetch: async (url, init) => {
          const res = await renamed(url, init);
          if (new URL(url).pathname !== "/api/auth.test") return res;
          const json = await res.json() as Record<string, unknown>;
          return Response.json({ ...json, team: "Example Team Renamed" }, { headers: res.headers });
        },
      };
      const again = await connectApiKey(deps, { provider: "slack", sourceId: SOURCE, apiKey: SLACK_BOT_TOKEN, principalRef: "admin:operator" });
      expect(again.reconnected).toBe(true);
      expect(again.account.id).toBe(account.id);
      expect(again.account.account_label).toBe(SLACK_TEAM.name);
      expect(await count(e, "SELECT count(*)::int AS n FROM connector_accounts")).toBe(1);
      // It has no page yet and another source holds its ref: the next token gives it one of its own.
      expect(again.account.config.ref_scope).toBeUndefined();
      await plainRefTwin(e, again.account);
      expect((await connectApiKey(deps, { provider: "slack", sourceId: SOURCE, apiKey: SLACK_BOT_TOKEN, principalRef: "admin:operator" })).account.config.ref_scope).toBe(SOURCE);
    } finally { await db.close(); }
  });

  it("reconnects a renamed workspace over OAuth onto its own account by team id", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "chat", pathPrefix: "chat/" });
      await collect(e, "personal", [SOURCE]);
      const w = world();
      const plain = slackFetch(w);
      let rename = false;
      const deps: ConnectDeps = {
        engine: e, kek, providers: providers(), env: {}, now: () => T0,
        fetch: async (url, init) => {
          const res = await plain(url, init);
          if (!rename || new URL(url).pathname !== "/api/auth.test") return res;
          const json = await res.json() as Record<string, unknown>;
          return Response.json({ ...json, team: "Example Team Renamed" }, { headers: res.headers });
        },
      };
      const { account } = await oauthConnect(deps);
      rename = true;
      const again = await oauthConnect(deps);
      expect(again.reconnected).toBe(true);
      expect(again.account.id).toBe(account.id);
      expect(again.account.account_label).toBe(SLACK_TEAM.name);
      expect(await count(e, "SELECT count(*)::int AS n FROM connector_accounts")).toBe(1);
    } finally { await db.close(); }
  });

  it("refuses an OAuth connect for private channels alone", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "chat", pathPrefix: "chat/" });
      await collect(e, "personal", [SOURCE]);
      await setOAuthClient(e, kek, "slack", "111.222", "byo-slack-client-secret");
      const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: slackFetch(world()), env: {}, now: () => T0 };
      const err = await startConnect(deps, {
        provider: "slack", sourceId: SOURCE, services: ["slack_private"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION },
        redirectUri: connectorCallbackUri("https://brain.example.test", "slack"),
      }).catch(x => x);
      expect(err).toBeInstanceOf(ConnectError);
      expect((err as ConnectError).code).toBe("unknown_service");
    } finally { await db.close(); }
  });

  // Value: protects=a reply in a thread that began before the lookback reaches its page within a day; fails_when=only the last days are ever read again.
  it("picks up a reply in a thread older than the lookback the next day, once, and leaves unchanged days alone", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w, [GENERAL]);
      await run(db.storage, w, account.id);
      await run(db.storage, w, account.id, T0 + 10 * DAY);
      const parent = w.messages[GENERAL]![0]!;
      const late = slackTs("2026-11-26T18:00:00Z", 9);
      w.messages[GENERAL]![0] = { ...parent, reply_count: 2, latest_reply: late };
      w.replies![`${GENERAL}:${parent.ts}`]!.push({ ts: late, user: "U0ANA00001", text: "rolled back", thread_ts: parent.ts });

      w.calls.length = 0;
      const next = await run(db.storage, w, account.id, T0 + 11 * DAY);
      expect(next.status).toBe("success");
      expect(next.counts.pages_written).toBe(1);
      expect(slackCalls(w, "conversations.replies").map(q => q.get("ts"))).toEqual([parent.ts]);
      expect(await body(e, daySlug(GENERAL, "2026-11-14"))).toContain("rolled back");

      // Once a day: the next run of the day reads its lookback only.
      w.calls.length = 0;
      await run(db.storage, w, account.id, T0 + 11 * DAY + HOUR);
      expect(slackCalls(w, "conversations.history")).toHaveLength(4);

      // A rate limit puts the check off to tomorrow and does not fail the run.
      const later = slackTs("2026-11-27T18:00:00Z", 10);
      w.messages[GENERAL]![0] = { ...parent, reply_count: 3, latest_reply: later };
      w.replies![`${GENERAL}:${parent.ts}`]!.push({ ts: later, user: "U0ANA00001", text: "closed", thread_ts: parent.ts });
      w.rateLimit = { method: "conversations.replies", retryAfter: "120" };
      expect((await run(db.storage, w, account.id, T0 + 12 * DAY)).status).toBe("nothing_new");
      delete w.rateLimit;
      await run(db.storage, w, account.id, T0 + 12 * DAY + HOUR);
      expect(await body(e, daySlug(GENERAL, "2026-11-14"))).not.toContain("closed");
      await run(db.storage, w, account.id, T0 + 13 * DAY);
      expect(await body(e, daySlug(GENERAL, "2026-11-14"))).toContain("closed");
    } finally { await db.close(); }
  });

  it("keeps a reply posted on a later day with its thread, dated", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const parent = w.messages[GENERAL]![0]!;
      const late = slackTs("2026-11-15T16:30:00Z", 8);
      w.messages[GENERAL]![0] = { ...parent, reply_count: 2, latest_reply: late };
      w.replies![`${GENERAL}:${parent.ts}`]!.push({ ts: late, user: "U0ANA00001", text: "merged", thread_ts: parent.ts });
      const account = await pasteToken(db.storage, w, [GENERAL]);
      await run(db.storage, w, account.id);
      const page = (await body(e, daySlug(GENERAL, "2026-11-14")))!;
      expect(page).toContain("merged");
      expect(page).toContain("2026-11-15 16:30 Ana Lee (reply)");
      expect(page).toMatch(/\n10:05 Ben Okafor \(reply\)/);
      expect(await body(e, daySlug(GENERAL, "2026-11-15"))).not.toContain("merged");
    } finally { await db.close(); }
  });

  it("deletes a day whose messages are all gone upstream, inside the lookback", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w);
      await run(db.storage, w, account.id);
      w.messages[RANDOM] = [];
      const result = await run(db.storage, w, account.id, T0 + HOUR);
      expect(result.counts.deletions_applied).toBe(1);
      expect(await body(e, daySlug(RANDOM, "2026-11-15"))).toBeNull();
      expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE slug = $1 AND deleted_at IS NOT NULL`, [daySlug(RANDOM, "2026-11-15")])).toBe(1);
    } finally { await db.close(); }
  });

  it("keeps a stored day that Slack answers empty once, deleting only when a second read agrees", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w);
      await run(db.storage, w, account.id);
      w.blankHistory = { channel: RANDOM, day: "2026-11-15", times: 1 };
      const result = await run(db.storage, w, account.id, T0 + HOUR);
      expect(result.counts.deletions_applied ?? 0).toBe(0);
      expect(await body(e, daySlug(RANDOM, "2026-11-15"))).toContain("lunch?");
    } finally { await db.close(); }
  });

  // Value: protects=pages of messages Slack's free plan hides after 90 days stay; fails_when=a day read as empty because it
  // is hidden is deleted by the listing or by the read of a held day; why_new=the empty day above is a deleted one;
  // seam=the fake workspace hides old messages and says is_limited, as Slack's method page describes it.
  it("keeps the days a free workspace hides, and still deletes one inside what it shows", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w);
      await setAccountConfig(e, account.id, { retention_days: 0 });
      await run(db.storage, w, account.id);
      const pages = () => count(e, `SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL`, [SOURCE]);
      const before = await pages();
      expect(before).toBe(3);
      // Paused for 100 days; one day was held when it stopped.
      const later = T0 + 100 * DAY;
      w.visibleFrom = new Date(later - 90 * DAY).toISOString();
      await e.query(`UPDATE connector_items SET held_reason = 'render_failed', held_until = now() - interval '1 year' WHERE external_id = $1`, [`${GENERAL}:2026-11-14`]);
      for (let i = 0; i < 6; i++) expect((await run(db.storage, w, account.id, later + i * HOUR)).counts).toMatchObject({ deletions_seen: 0, deletions_applied: 0 });
      expect(await pages()).toBe(before);
      expect(JSON.parse((await readCursor(e, account.id, slackStream(GENERAL)))!).through).toBe(new Date(later).toISOString().slice(0, 10));
      expect(await count(e, `SELECT count(*)::int AS n FROM connector_items WHERE held_reason IS NOT NULL`)).toBe(0);

      const day = new Date(later).toISOString().slice(0, 10);
      const shown = (at: number, seq: number) => ({ ts: slackTs(new Date(at).toISOString(), seq), user: "U0ANA00001", text: "still here" });
      w.messages[GENERAL]!.push(shown(later - DAY, 21));
      w.messages[RANDOM] = [shown(later, 22)];
      await run(db.storage, w, account.id, later + 7 * HOUR);
      expect(await body(e, daySlug(RANDOM, day))).toContain("still here");
      w.messages[RANDOM] = [];
      expect((await run(db.storage, w, account.id, later + 8 * HOUR)).counts.deletions_applied).toBe(1);
      expect(await body(e, daySlug(RANDOM, day))).toBeNull();
    } finally { await db.close(); }
  });

  // Value: protects=a message sent while a channel's first sync still walks its days is stored by the next run, with a
  // cursor from before too; fails_when=it waits until the walk reaches today, or the walk ends with a day left out or
  // written twice; why_new=no test adds messages between the runs of a first sync cut by the caps.
  it("reads the newest days first in every run of a first sync that takes several", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10);
      const say = (at: number, text: string) => w.messages[RANDOM]!.push({ ts: slackTs(new Date(at).toISOString(), w.messages[RANDOM]!.length + 50), user: "U0ANA00001", text });
      w.messages[RANDOM] = [];
      for (let i = 12; i > 0; i--) say(T0 - i * DAY, `day minus ${i}`);
      const account = await pasteToken(db.storage, w, [RANDOM]);
      await setAccountConfig(e, account.id, { history_days: 14 });
      const env = { ...ENV, MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "2" };
      const cursor = async () => JSON.parse((await readCursor(e, account.id, slackStream(RANDOM)))!) as Record<string, unknown>;

      await run(db.storage, w, account.id, T0, env);
      expect(await cursor()).toMatchObject({ through: dayOf(T0 - 11 * DAY), live: dayOf(T0) });
      expect(await body(e, daySlug(RANDOM, dayOf(T0 - DAY)))).toBeNull();
      say(T0 + HOUR / 2, "sent meanwhile");
      await run(db.storage, w, account.id, T0 + HOUR, env);
      expect(await body(e, daySlug(RANDOM, dayOf(T0)))).toContain("sent meanwhile");
      expect((await cursor()).through).toBe(dayOf(T0 - 9 * DAY));

      // A cursor from before the newest days were read apart.
      const { live: _, ...old } = await cursor();
      await writeCursor(e, account.id, slackStream(RANDOM), JSON.stringify(old));
      say(T0 + 1.5 * HOUR, "and one more");
      await run(db.storage, w, account.id, T0 + 2 * HOUR, env);
      expect(await body(e, daySlug(RANDOM, dayOf(T0)))).toContain("and one more");
      expect((await cursor()).through).toBe(dayOf(T0 - 7 * DAY));

      for (let i = 3; i < 8; i++) await run(db.storage, w, account.id, T0 + i * HOUR, env);
      expect(await cursor()).toEqual({ v: 1, through: dayOf(T0), threads: dayOf(T0) });
      for (let i = 12; i > 0; i--) expect(await body(e, daySlug(RANDOM, dayOf(T0 - i * DAY)))).toContain(`day minus ${i}`);
      expect(await count(e, `SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL`, [SOURCE])).toBe(13);
      // Only the day that got a second message has a second version.
      expect(await count(e, `SELECT count(*)::int AS n FROM (SELECT slug FROM page_versions GROUP BY slug HAVING count(*) > 1) v`)).toBeLessThanOrEqual(1);
    } finally { await db.close(); }
  });

  it("stops reading a channel taken off the allowlist and keeps the pages it wrote", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w);
      await run(db.storage, w, account.id);
      await setAccountConfig(e, account.id, { channels: [GENERAL] });
      w.messages[RANDOM]!.push({ ts: slackTs("2026-11-16T09:00:00Z", 9), user: "U0BEN00001", text: "pizza" });
      w.calls.length = 0;

      const result = await run(db.storage, w, account.id, T0 + HOUR);
      expect(result.status).toBe("nothing_new");
      expect(w.calls.filter(c => c.params.get("channel") === RANDOM)).toHaveLength(0);
      expect(await body(e, daySlug(RANDOM, "2026-11-15"))).toContain("lunch?");
      expect(await body(e, daySlug(RANDOM, "2026-11-16"))).toBeNull();
    } finally { await db.close(); }
  });

  it("stops a run already under way from reading a channel taken off the allowlist meanwhile", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w);
      const rt = connectorRuntime(db.storage, {
        kek, providers: providers(), fetch: slackFetch(w), env: ENV, now: () => T0, sleep: async () => {},
        embedFn: async (t: string) => deterministicEmbed(t),
      });
      const started = (await rt.loadAccount(account.id))!;
      await setAccountConfig(e, account.id, { channels: [GENERAL] });
      // The run started on the old allowlist ends; the next one reads the channels of the new one.
      expect((await runConnectorSync(db.storage, started, rt.depsFor(started))).stop_reason).toBe("settings_changed");
      expect(slackCalls(w, "conversations.history")).toHaveLength(0);
      await run(db.storage, w, account.id);
      expect(slackCalls(w, "conversations.history").filter(p => p.get("channel") === RANDOM)).toHaveLength(0);
      expect(await body(e, daySlug(RANDOM, "2026-11-15"))).toBeNull();
      expect(await body(e, daySlug(GENERAL, "2026-11-15"))).toContain("Deploy done");
    } finally { await db.close(); }
  });

  it("waits out a short rate limit, and ends partial with the cursor kept when Slack asks for longer", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w, [GENERAL]);
      w.rateLimit = { method: "conversations.history", retryAfter: "2", times: 1 };
      const waited = await run(db.storage, w, account.id);
      expect(waited.status).toBe("success");

      w.rateLimit = { method: "conversations.history", retryAfter: "120" };
      const before = await readCursor(e, account.id, slackStream(GENERAL));
      const limited = await run(db.storage, w, account.id, T0 + HOUR);
      expect(limited.status).toBe("partial");
      expect(limited.stop_reason).toBe("fetch_failed");
      expect(limited.error_class).toBe("rate_limited");
      expect(await readCursor(e, account.id, slackStream(GENERAL))).toBe(before);
    } finally { await db.close(); }
  });

  it("holds a channel the bot was not invited to and syncs the others; the hold clears once it is", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      w.channels[SECRET] = { name: "plans", is_member: false };
      w.messages[SECRET] = [{ ts: slackTs("2026-11-15T08:00:00Z", 7), user: "U0ANA00001", text: "roadmap" }];
      const account = await pasteToken(db.storage, w, [GENERAL, SECRET]);
      const first = await run(db.storage, w, account.id);
      expect(first.counts.items_held).toBe(1);
      expect(await heldItemCount(e, account.id)).toBe(1);
      expect(await body(e, daySlug(GENERAL, "2026-11-15"))).toContain("Deploy done");
      expect(slackCalls(w, "conversations.history").some(q => q.get("channel") === SECRET)).toBe(false);

      w.channels[SECRET]!.is_member = true;
      const second = await run(db.storage, w, account.id, T0 + HOUR);
      expect(second.counts.pages_written).toBe(1);
      expect(await heldItemCount(e, account.id)).toBe(0);
      expect(await body(e, daySlug(SECRET, "2026-11-15"))).toContain("roadmap");
    } finally { await db.close(); }
  });

  it("skips a private channel unless the account was granted private channels", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      w.channels[SECRET] = { name: "plans", is_private: true };
      w.messages[SECRET] = [{ ts: slackTs("2026-11-15T08:00:00Z", 7), user: "U0ANA00001", text: "roadmap" }];
      const account = await pasteToken(db.storage, w, [SECRET]);
      const result = await run(db.storage, w, account.id);
      expect(result.counts.items_held).toBe(1);
      expect(await body(e, daySlug(SECRET, "2026-11-15"))).toBeNull();
      expect(slackCalls(w, "conversations.history")).toHaveLength(0);
    } finally { await db.close(); }
  });

  it("marks a granted private channel's day pages private, and a public channel's not", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      w.scope = `${SLACK_PUBLIC_SCOPE},${SLACK_PRIVATE_SCOPES.join(",")}`;
      w.channels[SECRET] = { name: "plans", is_private: true };
      w.messages[SECRET] = [{ ts: slackTs("2026-11-15T08:00:00Z", 7), user: "U0ANA00001", text: "roadmap" }];
      const account = await pasteToken(db.storage, w, [SECRET, RANDOM]);
      expect(account.services).toContain("slack_private");
      await run(db.storage, w, account.id);

      const page = async (slug: string) => (await e.query<{ compiled_truth: Record<string, unknown>; markdown_body: string }>(
        `SELECT compiled_truth, markdown_body FROM pages WHERE slug = $1`, [slug])).rows[0]!;
      const secret = await page(daySlug(SECRET, "2026-11-15"));
      expect(secret.markdown_body).toContain("Private chat channel day");
      expect(secret.compiled_truth.private).toBe(true);
      const open_ = await page(daySlug(RANDOM, "2026-11-15"));
      expect(open_.markdown_body).not.toContain("Private");
      expect(open_.compiled_truth.private).toBeUndefined();
    } finally { await db.close(); }
  });

  const truthOf = async (e: Engine, slug: string) => (await e.query<{ compiled_truth: Record<string, unknown> }>(
    `SELECT compiled_truth FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [slug])).rows[0]?.compiled_truth ?? null;

  // Value: protects=a channel that turned private has its older stored days marked private, from the stored copy;
  // fails_when=only the lookback days are re-rendered, or a day Slack no longer returns is deleted or left public;
  // why_new=no re-stamp existed; seam=the real engine against the fake workspace, channel not granted for private reads.
  it("re-stamps a channel's older days private once it turns private, even days Slack no longer returns", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w, [GENERAL]);
      await run(db.storage, w, account.id);
      await run(db.storage, w, account.id, T0 + 10 * DAY);
      const old = [daySlug(GENERAL, "2026-11-14"), daySlug(GENERAL, "2026-11-15")];
      for (const slug of old) expect((await truthOf(e, slug))!.private).toBeUndefined();

      w.channels[GENERAL] = { name: "general", is_private: true };
      w.messages[GENERAL] = [];
      w.calls.length = 0;
      const result = await run(db.storage, w, account.id, T0 + 11 * DAY);
      expect(result.counts.deletions_seen).toBe(0);
      expect(result.counts.deletions_applied).toBe(0);
      expect(result.counts.pages_written).toBe(2);
      // Nothing was asked of Slack beyond the channel's info: the stored copy is the source.
      expect(slackCalls(w, "conversations.history")).toHaveLength(0);
      for (const slug of old) {
        expect((await truthOf(e, slug))!.private).toBe(true);
        expect(await body(e, slug)).toContain("Private chat channel day");
      }
      const thread = (await body(e, old[0]!))!;
      expect(thread).toContain("Ship it, @Ben Okafor?");
      expect(thread).toContain("yes");

      // Value: idempotent: nothing left to re-stamp writes nothing.
      const again = await run(db.storage, w, account.id, T0 + 11 * DAY + HOUR);
      expect(again.counts.pages_written).toBe(0);
    } finally { await db.close(); }
  });

  // Value: protects=a channel turned private with the bot removed (Slack answers channel_not_found) still has its
  // stored days marked private, and a held day does not stall the others; fails_when=re-stamping waits on
  // conversations.info succeeding, or a held day is picked again; why_new=review finding; seam=the fake workspace.
  it("re-stamps a channel Slack no longer shows the bot, skipping a held day", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w, [GENERAL]);
      await run(db.storage, w, account.id);
      await run(db.storage, w, account.id, T0 + 10 * DAY);
      await e.query(`UPDATE connector_items SET held_reason = 'render_failed', held_until = now() + interval '1 day' WHERE account_id = $1 AND external_id = $2`,
        [account.id, `${GENERAL}:2026-11-15`]);
      delete w.channels[GENERAL];
      w.calls.length = 0;
      const result = await run(db.storage, w, account.id, T0 + 11 * DAY);
      expect(result.counts.deletions_seen).toBe(0);
      expect(slackCalls(w, "conversations.history")).toHaveLength(0);
      expect((await truthOf(e, daySlug(GENERAL, "2026-11-14")))!.private).toBe(true);
      expect(await body(e, daySlug(GENERAL, "2026-11-14"))).toContain("Private chat channel day");
      expect((await truthOf(e, daySlug(GENERAL, "2026-11-15")))!.private).toBeUndefined();
    } finally { await db.close(); }
  });

  // Value: protects=the same for a granted private channel read as usual; fails_when=a second run rewrites
  // the re-stamped days; why_new=as above; seam=a token granted private channels.
  it("re-stamps a granted channel once and leaves it alone on the next run", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      w.scope = `${SLACK_PUBLIC_SCOPE},${SLACK_PRIVATE_SCOPES.join(",")}`;
      const account = await pasteToken(db.storage, w, [GENERAL]);
      await run(db.storage, w, account.id);
      // The cursor moves past the stored days, so the lookback no longer reads them.
      await run(db.storage, w, account.id, T0 + 10 * DAY);
      w.channels[GENERAL] = { name: "general", is_private: true };
      const flip = await run(db.storage, w, account.id, T0 + 11 * DAY);
      expect(flip.counts.deletions_seen).toBe(0);
      expect((await truthOf(e, daySlug(GENERAL, "2026-11-14")))!.private).toBe(true);
      expect((await truthOf(e, daySlug(GENERAL, "2026-11-15")))!.private).toBe(true);
      const again = await run(db.storage, w, account.id, T0 + 11 * DAY + HOUR);
      expect(again.counts.pages_written).toBe(0);
    } finally { await db.close(); }
  });

  // Value: protects=re-stamping continues across runs until no public day is left, whatever its size;
  // fails_when=the private transition is caught in one run only, or one run writes more than RESTAMP_PER_RUN;
  // why_new=review amendment (durable continuation, more than 200 days); seam=stored days seeded as the engine settles them.
  it("re-stamps more days than one run may over several runs, at most 200 a run", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      w.messages[GENERAL] = [];
      const account = await pasteToken(db.storage, w, [GENERAL]);
      // A channel synced before: past its first listing, so the run takes its normal item budget.
      await setAccountConfig(e, account.id, { [BACKFILL_DONE_KEY]: { [slackStream(GENERAL)]: new Date(T0).toISOString() } });
      const ref = accountRef(SLACK_TEAM.name, "slack");
      const days = Array.from({ length: 450 }, (_, i) => new Date(Date.parse("2025-06-01T00:00:00Z") + i * DAY).toISOString().slice(0, 10));
      for (const [i, day] of days.entries()) {
        const slug = daySlug(GENERAL, day);
        const put = await putPage(db.storage, {
          slug, type: "connector-chat", allowAdHocType: true, title: `#general · ${day}`, source_id: SOURCE, written_by: "connector-slack",
          markdown_body: `# #general · ${day}\n\nChat channel day · 1 message\n\n10:00 Ana Lee\nNote ${i}.\n`,
          compiled_truth: { origin: "connector", connector: "slack", kind: "chat", trust: "untrusted", account: ref, external_id: `${GENERAL}:${day}` },
        });
        await recordItemSettled(e, { accountId: account.id, externalId: `${GENERAL}:${day}`, version: "v1", pageSlug: slug, contentHash: put.content_hash, dedupeKey: null, now: new Date(T0) });
      }
      w.channels[GENERAL] = { name: "general", is_private: true };
      const stamped = async () => count(e, `SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND compiled_truth->>'private' = 'true'`, [SOURCE]);
      const written: number[] = [];
      for (const n of [1, 2, 3, 4]) written.push((await run(db.storage, w, account.id, T0 + n * HOUR)).counts.pages_written);
      expect(written).toEqual([200, 200, 50, 0]);
      expect(await stamped()).toBe(450);
      expect(await body(e, daySlug(GENERAL, days[0]!))).toContain("Private chat channel day · 1 message");
      expect(await body(e, daySlug(GENERAL, days[0]!))).toContain("Note 0.");
    } finally { await db.close(); }
  }, 180_000);

  // Value: protects=the operator is told that a private label in a shared source hides nothing;
  // fails_when=the warning is missing, or shown for an owner-only source; why_new=new warning; seam=the status query and line.
  it("warns in status about private pages in a source that is not owner-only, and not once it is", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      w.scope = `${SLACK_PUBLIC_SCOPE},${SLACK_PRIVATE_SCOPES.join(",")}`;
      w.channels[SECRET] = { name: "plans", is_private: true };
      w.messages[SECRET] = [{ ts: slackTs("2026-11-15T08:00:00Z", 7), user: "U0ANA00001", text: "roadmap" }];
      const account = await pasteToken(db.storage, w, [SECRET]);
      await run(db.storage, w, account.id);
      const status = (await listAccountStatus(e)).find(a => a.id === account.id)!;

      const shared = await privateChatPagesInSharedSources(e);
      expect(shared.get(account.id)).toBe(1);
      expect(accountStatusLine(status, shared.get(account.id)).join("\n")).toContain("page privacy is a label; restrict the source");

      await setSourceOwnerOnly(e, SOURCE, true);
      const after = await privateChatPagesInSharedSources(e);
      expect(after.get(account.id)).toBeUndefined();
      expect(accountStatusLine(status, after.get(account.id) ?? 0).join("\n")).not.toContain("page privacy is a label");
    } finally { await db.close(); }
  });

  // Value: protects=a longer history for Slack channels; fails_when=older days are not loaded, the live cursor moves for
  // them, a day is stored in part or written twice, or a channel out of reach counts as loaded; why_new=older items
  // (older.ts); seam=the runtime over the fake workspace.
  describe("older days", () => {
    const say = (day: string, text: string, seq: number, time = "09:00:00") => ({ ts: slackTs(`${day}T${time}Z`, seq), user: "U0ANA00001", text });
    const syncWith = async (storage: Storage, w: SlackWorld, id: string, at: number, opts: { env?: NodeJS.ProcessEnv; fetch?: ReturnType<typeof slackFetch> } = {}) => {
      const rt = connectorRuntime(storage, {
        kek, providers: providers(), fetch: opts.fetch ?? slackFetch(w), env: { ...ENV, ...opts.env }, now: () => at, sleep: async () => {},
        embedFn: async (t: string) => deterministicEmbed(t),
      });
      const account = (await rt.loadAccount(id))!;
      return runConnectorSync(storage, account, rt.depsFor(account));
    };
    const daysOf = async (e: Engine, channel: string) => (await e.query<{ slug: string }>(
      `SELECT slug FROM pages WHERE slug LIKE $1 AND deleted_at IS NULL ORDER BY slug`, [daySlug(channel, "%")])).rows.map(r => r.slug.slice(-10));
    const olderOf = async (e: Engine, id: string, channel: string) => parseOlderCursor(await readCursor(e, id, olderStream(slackStream(channel))));
    const historyCalls = (w: SlackWorld, channel: string) => slackCalls(w, "conversations.history").filter(q => q.get("channel") === channel);

    it("loads them whole once a longer history is chosen, in few requests, and never writes one twice", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        const w = world();
        const thread = slackTs("2026-09-10T09:00:00Z", 11);
        w.messages[GENERAL]!.push(
          { ts: thread, user: "U0ANA00001", text: "autumn plan", reply_count: 1, latest_reply: slackTs("2026-10-02T08:00:00Z", 12) },
          say("2026-09-10", "same day, later", 13, "15:00:00"), say("2026-03-05", "spring plan", 14));
        w.replies![`${GENERAL}:${thread}`] = [{ ts: slackTs("2026-10-02T08:00:00Z", 12), user: "U0BEN00001", text: "agreed weeks later", thread_ts: thread }];
        const account = await pasteToken(db.storage, w);
        await setAccountConfig(e, account.id, { retention_days: 0 });
        await syncWith(db.storage, w, account.id, T0);
        expect(await daysOf(e, GENERAL)).toEqual(["2026-11-14", "2026-11-15"]);
        const live = await readCursor(e, account.id, slackStream(GENERAL));

        // Chosen in the middle of a day: that day is read whole.
        await setAccountConfig(e, account.id, { history_from: "2026-09-10T12:00:00.000Z" });
        w.calls.length = 0;
        const r = await syncWith(db.storage, w, account.id, T0 + HOUR);
        expect(r).toMatchObject({ status: "success", counts: { deletions_seen: 0, pages_written: 1 } });
        const autumn = (await body(e, daySlug(GENERAL, "2026-09-10")))!;
        for (const text of ["autumn plan", "agreed weeks later", "same day, later"]) expect(autumn).toContain(text);
        expect(await readCursor(e, account.id, slackStream(GENERAL))).toBe(live);
        // Four days live and two windows for two months; #random, with nothing that old, no more than that.
        expect(historyCalls(w, GENERAL)).toHaveLength(6);
        expect(historyCalls(w, RANDOM)).toHaveLength(6);

        // The next day the loaded day is not read again, and a wider choice reads only what lies before it.
        w.calls.length = 0;
        expect((await syncWith(db.storage, w, account.id, T0 + DAY)).counts.pages_written).toBe(0);
        expect(Math.min(...historyCalls(w, GENERAL).map(q => Number(q.get("oldest"))))).toBeGreaterThanOrEqual(Date.parse("2026-11-13T00:00:00Z") / 1000);
        await setAccountConfig(e, account.id, { history_from: "2026-01-01T00:00:00.000Z" });
        w.calls.length = 0;
        await syncWith(db.storage, w, account.id, T0 + DAY + HOUR);
        expect(await daysOf(e, GENERAL)).toEqual(["2026-03-05", "2026-09-10", "2026-11-14", "2026-11-15"]);
        expect(await body(e, daySlug(GENERAL, "2026-09-10"))).toBe(autumn);
        const old = historyCalls(w, GENERAL).filter(q => Number(q.get("oldest")) < Date.parse("2026-11-01T00:00:00Z") / 1000);
        expect(Math.max(...old.map(q => Number(q.get("latest"))))).toBe(Date.parse("2026-09-10T00:00:00Z") / 1000);
      } finally { await db.close(); }
    });

    it("starts the first sync at a shorter history, and loads a longer one behind the usual days in the same run", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        const w = world();
        w.messages[GENERAL]!.push(say("2026-09-10", "autumn plan", 11));
        const account = await pasteToken(db.storage, w, [GENERAL]);
        await setAccountConfig(e, account.id, { retention_days: 0, history_from: "2026-11-15T00:00:00.000Z" });
        await syncWith(db.storage, w, account.id, T0);
        expect(await daysOf(e, GENERAL)).toEqual(["2026-11-15"]);
        await e.query(`DELETE FROM connector_cursors WHERE account_id = $1`, [account.id]);
        await setAccountConfig(e, account.id, { history_from: "2026-09-01T00:00:00.000Z" });
        await syncWith(db.storage, w, account.id, T0 + HOUR);
        expect(await daysOf(e, GENERAL)).toEqual(["2026-09-10", "2026-11-14", "2026-11-15"]);
      } finally { await db.close(); }
    });

    it("goes on where a run stopped, newest days first, and starts the range over from a place it cannot read", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        const w = world();
        const old = Array.from({ length: 12 }, (_, i) => `2026-10-${String(i + 10).padStart(2, "0")}`);
        w.messages[GENERAL]!.push(...old.map((d, i) => say(d, `note of ${d}`, 20 + i)));
        const account = await pasteToken(db.storage, w, [GENERAL]);
        await setAccountConfig(e, account.id, { retention_days: 0 });
        await syncWith(db.storage, w, account.id, T0);
        await setAccountConfig(e, account.id, { history_from: "2026-10-01T00:00:00.000Z" });
        const env = { MEMRAIN_CONNECTOR_BACKFILL_ITEMS_PER_RUN: "5" };
        expect((await syncWith(db.storage, w, account.id, T0 + HOUR, { env })).stop_reason).toBe("backfill_deferred");
        expect((await daysOf(e, GENERAL)).slice(0, -2)).toEqual(old.slice(-5));
        expect((await olderOf(e, account.id, GENERAL))!.range!.pos).toBe("2026-10-17:7");
        await e.query(`UPDATE connector_cursors SET cursor = replace(cursor, '2026-10-17:7', '2026-13-99:x') WHERE account_id = $1`, [account.id]);
        let written = 0;
        // A day later: the version of a day already stored would differ, and it is still left alone. Two runs of five are
        // enough for the seven days left.
        for (let i = 0; i < 2; i++) written += (await syncWith(db.storage, w, account.id, T0 + DAY + i * HOUR, { env })).counts.pages_written;
        expect((await daysOf(e, GENERAL)).slice(0, -2)).toEqual(old);
        expect(written).toBe(7);
        expect((await olderOf(e, account.id, GENERAL))!.range).toBeNull();
      } finally { await db.close(); }
    });

    // Value: protects=every older thread gets its turn when Slack's limit cuts the look short each day; fails_when=each day starts again at the oldest day.
    it("goes on with the older threads where Slack's limit stopped it the day before", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        const w = world();
        const parents = ["2026-11-14", "2026-11-15"].map((day, i) => ({
          ts: slackTs(`${day}T09:00:00Z`, 40 + i), user: "U0ANA00001", text: `question ${i}`, thread_ts: slackTs(`${day}T09:00:00Z`, 40 + i),
          reply_count: 1, latest_reply: slackTs(`${day}T18:00:00Z`, 50 + i),
        }));
        w.messages[GENERAL] = parents;
        for (const m of parents) w.replies![`${GENERAL}:${m.ts}`] = [m, { ts: m.latest_reply, user: "U0ANA00001", text: "first answer", thread_ts: m.ts }];
        const account = await pasteToken(db.storage, w, [GENERAL]);
        await syncWith(db.storage, w, account.id, T0);
        await syncWith(db.storage, w, account.id, T0 + 10 * DAY);
        // Both threads get a reply every day, and Slack answers one thread a day.
        const inner = slackFetch(w);
        for (const n of [11, 12]) {
          for (const [i, m] of parents.entries()) {
            const ts = slackTs(new Date(T0 + n * DAY - HOUR).toISOString(), 60 + i);
            w.messages[GENERAL]![i] = { ...m, reply_count: n, latest_reply: ts };
            w.replies![`${GENERAL}:${m.ts}`]!.push({ ts, user: "U0ANA00001", text: `answer of day ${n}`, thread_ts: m.ts });
          }
          let asked = 0;
          const fetch: typeof inner = async (raw, init) =>
            raw.includes("conversations.replies") && ++asked > 1 ? new Response("{}", { status: 429, headers: { "retry-after": "3600" } }) : inner(raw, init);
          await syncWith(db.storage, w, account.id, T0 + n * DAY, { fetch });
        }
        expect(await body(e, daySlug(GENERAL, "2026-11-14"))).toContain("answer of day 11");
        expect(await body(e, daySlug(GENERAL, "2026-11-15"))).toContain("answer of day 12");
      } finally { await db.close(); }
    });

    it("loads again what age deleted once chat is kept longer", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        const w = world();
        w.messages[GENERAL]!.push(say("2026-09-10", "autumn plan", 11));
        const account = await pasteToken(db.storage, w, [GENERAL]);
        await setAccountConfig(e, account.id, { retention_days: 0, history_from: "2026-09-01T00:00:00.000Z" });
        await syncWith(db.storage, w, account.id, T0);
        expect(await daysOf(e, GENERAL)).toContain("2026-09-10");
        await setAccountConfig(e, account.id, { retention_days: 30 });
        await syncWith(db.storage, w, account.id, T0 + HOUR);
        expect(await daysOf(e, GENERAL)).toEqual(["2026-11-14", "2026-11-15"]);
        await setAccountConfig(e, account.id, { retention_days: 0 });
        expect((await syncWith(db.storage, w, account.id, T0 + 2 * HOUR)).counts.deletions_seen).toBe(0);
        expect(await daysOf(e, GENERAL)).toEqual(["2026-09-10", "2026-11-14", "2026-11-15"]);
      } finally { await db.close(); }
    });

    it("asks for fewer days at once when Slack allows less or a window holds too much, without failing the run", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        const w = world();
        w.messages[GENERAL]!.push(say("2026-11-05", "early november", 11));
        const account = await pasteToken(db.storage, w, [GENERAL]);
        await setAccountConfig(e, account.id, { retention_days: 0 });
        await syncWith(db.storage, w, account.id, T0);
        await setAccountConfig(e, account.id, { history_from: "2026-10-01T00:00:00.000Z" });
        // Nothing longer than ten days is answered; the wait asked for is past what a run waits.
        const inner = slackFetch(w);
        const fetch: typeof inner = async (raw, init) => {
          const q = new URL(raw).searchParams;
          if (raw.includes("conversations.history") && Number(q.get("latest")) - Number(q.get("oldest")) > 10 * 86_400) {
            return new Response("{}", { status: 429, headers: { "retry-after": "3600" } });
          }
          return inner(raw, init);
        };
        for (let i = 1; i <= 2; i++) {
          const r = await syncWith(db.storage, w, account.id, T0 + i * HOUR, { fetch });
          expect(r.error).toBeNull();
        }
        expect((await olderOf(e, account.id, GENERAL))!.range!.pos).toBe("2026-11-14:7");
        // An empty week doubles the span, which is refused again: the run after goes on from there.
        for (let i = 3; i <= 4; i++) await syncWith(db.storage, w, account.id, T0 + i * HOUR, { fetch });
        expect(await daysOf(e, GENERAL)).toContain("2026-11-05");

        // A window past the 25 listing pages: seven days at a time, each day whole.
        w.messages[GENERAL]!.push(...Array.from({ length: 30 }, (_, i) => say("2026-08-20", `line ${i}.`, 100 + i)), ...Array.from({ length: 3 }, (_, i) => say("2026-08-02", `other ${i}.`, 200 + i)));
        w.historyPageSize = 2;
        const twoPerPage = slackFetch(w);
        await setAccountConfig(e, account.id, { history_from: "2026-08-01T00:00:00.000Z" });
        w.messages[GENERAL]!.push(...Array.from({ length: 30 }, (_, i) => say("2026-08-10", `more ${i}.`, 300 + i)));
        w.calls.length = 0;
        for (let i = 5; i < 8; i++) await syncWith(db.storage, w, account.id, T0 + i * HOUR, { fetch: twoPerPage });
        const oldSpans = historyCalls(w, GENERAL).filter(q => Number(q.get("latest")) < Date.parse("2026-10-02T00:00:00Z") / 1000)
          .map(q => Math.round((Number(q.get("latest")) - Number(q.get("oldest"))) / 86_400));
        expect(oldSpans).toContain(7);
        expect(oldSpans).not.toContain(1);
        const august = (await body(e, daySlug(GENERAL, "2026-08-20")))!;
        for (const i of [0, 29]) expect(august).toContain(`line ${i}.`);
        expect(await daysOf(e, GENERAL)).toEqual(expect.arrayContaining(["2026-08-02", "2026-08-10", "2026-08-20"]));
      } finally { await db.close(); }
    });

    it("keeps its place in a channel the bot was removed from or that was unticked, and loads it once the bot is back", async () => {
      const db = await open();
      try {
        const e = db.storage.engine();
        const w = world();
        w.messages[RANDOM]!.push(say("2026-09-10", "autumn lunch", 11));
        const account = await pasteToken(db.storage, w, [RANDOM]);
        await setAccountConfig(e, account.id, { retention_days: 0 });
        await syncWith(db.storage, w, account.id, T0);
        w.channels[RANDOM]!.is_member = false;
        await setAccountConfig(e, account.id, { history_from: "2026-09-01T00:00:00.000Z" });
        const r = await syncWith(db.storage, w, account.id, T0 + HOUR);
        expect(r.error).toBeNull();
        expect((await olderOf(e, account.id, RANDOM))!.range).not.toBeNull();
        w.channels[RANDOM]!.is_member = true;
        await syncWith(db.storage, w, account.id, T0 + 2 * HOUR);
        expect(await daysOf(e, RANDOM)).toEqual(["2026-09-10", "2026-11-15"]);

        // One channel out of reach does not hold up the next one.
        w.messages[GENERAL]!.push(say("2026-08-10", "summer plan", 12));
        w.channels[RANDOM]!.is_member = false;
        await setAccountConfig(e, account.id, { channels: [RANDOM, GENERAL], history_from: "2026-08-01T00:00:00.000Z" });
        for (let i = 0; i < 2; i++) await syncWith(db.storage, w, account.id, T0 + 2 * HOUR + (i + 1) * 60_000);
        expect(await daysOf(e, GENERAL)).toContain("2026-08-10");
        w.channels[RANDOM]!.is_member = true;
        await setAccountConfig(e, account.id, { channels: [RANDOM] });

        // Unticked while its older days load: the next window is not asked for.
        await setAccountConfig(e, account.id, { history_from: "2026-01-01T00:00:00.000Z" });
        const inner = slackFetch(w);
        const old = () => historyCalls(w, RANDOM).filter(q => Number(q.get("latest")) <= Date.parse("2026-09-10T00:00:00Z") / 1000).length;
        w.calls.length = 0;
        await syncWith(db.storage, w, account.id, T0 + 3 * HOUR, { fetch: async (raw, init) => {
          const res = await inner(raw, init);
          if (old() === 1) await setAccountConfig(e, account.id, { channels: [GENERAL] });
          return res;
        } });
        expect(old()).toBe(1);
      } finally { await db.close(); }
    });
  });

  it("a refused token parks the account for a reconnect and keeps its cursors", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w, [GENERAL]);
      await run(db.storage, w, account.id);
      const cursor = await readCursor(e, account.id, slackStream(GENERAL));
      const revoked = slackFetch(w);
      const rt = connectorRuntime(db.storage, {
        kek, providers: providers(), env: ENV, now: () => T0 + HOUR, sleep: async () => {},
        fetch: async (url, init) => (new URL(url).pathname === "/api/conversations.info" ? Response.json({ ok: false, error: "token_revoked" }) : revoked(url, init)),
      });
      const loaded = (await rt.loadAccount(account.id))!;
      const result = await runConnectorSync(db.storage, loaded, rt.depsFor(loaded));
      expect(result.status).toBe("auth_required");
      expect((await getAccount(e, account.id))!.status).toBe("needs_reconnect");
      expect(await readCursor(e, account.id, slackStream(GENERAL))).toBe(cursor);
      expect(JSON.stringify(result)).not.toContain(SLACK_BOT_TOKEN);
    } finally { await db.close(); }
  });

  it("disconnecting one of two accounts on the same workspace token drops only its own credential", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const first = await pasteToken(db.storage, w);
      await registerSource(e, { id: "team-chat-2", kind: "chat", pathPrefix: "chat2/" });
      await collect(e, "personal", ["team-chat-2"]);
      const deps: ConnectDeps = { engine: e, kek, providers: providers(), fetch: slackFetch(w), env: ENV, now: () => T0 };
      const { account: second } = await connectApiKey(deps, { provider: "slack", sourceId: "team-chat-2", apiKey: SLACK_BOT_TOKEN, principalRef: "admin:operator" });
      expect(second.id).not.toBe(first.id);

      expect(await disconnectAccount(deps, first.id)).toEqual({ revoked: false, credentialKept: false });
      expect(slackCalls(w, "auth.revoke")).toHaveLength(0);
      expect(await readCredential(e, kek, first.id)).toBeNull();
      expect((await getAccount(e, first.id))!.status).toBe("revoked");
      expect((await readCredential(e, kek, second.id))!.tokens.access_token).toBe(SLACK_BOT_TOKEN);

      // The last account of the workspace revokes the token at Slack.
      expect(await disconnectAccount(deps, second.id)).toEqual({ revoked: true, credentialKept: false });
      expect(slackCalls(w, "auth.revoke")).toHaveLength(1);
    } finally { await db.close(); }
  });

  it("disconnecting a pasted token revokes it at Slack and drops the credential", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const w = world();
      const account = await pasteToken(db.storage, w);
      const out = await disconnectAccount({ engine: e, kek, providers: providers(), fetch: slackFetch(w), env: ENV }, account.id);
      expect(out).toEqual({ revoked: true, credentialKept: false });
      expect(slackCalls(w, "auth.revoke")).toHaveLength(1);
      expect(await readCredential(e, kek, account.id)).toBeNull();
    } finally { await db.close(); }
  });
});

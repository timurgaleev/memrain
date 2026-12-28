/**
 * Connects, reconnects and disconnects of one connector account at once, on a
 * real Postgres where the transactions do run at once (PGLite serializes
 * them). Each of them locks the account before the account's credential. A
 * third session holds the account row first, so both are under way before
 * either can finish: in the other order they would hold what the other waits
 * for, and Postgres would end one of them as a deadlock.
 * Skipped unless MEMRAIN_TEST_POSTGRES_URL points at a scratch database.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import type { PostgresEngine } from "../src/core/engine/postgres.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { pgTestEngine } from "./helpers/pg-test-engine.ts";
import { waitFor } from "./helpers/wait-for.ts";
import { googleFetch, GOOGLE_FIXTURES } from "./helpers/google-calendar-fake.ts";
import { deleteSource, getSource, registerSource, updateSource } from "../src/core/sources.ts";
import { holdGrantSources } from "../src/core/oauth-provider.ts";
import { setConnectorFacts } from "../src/core/connector-facts-settings.ts";
import type { MemberActor } from "../src/core/members.ts";
import { Storage } from "../src/core/storage.ts";
import { createAccount, getAccount, readCredential, storeCredential } from "../src/core/connectors/accounts.ts";
import { connectApiKey } from "../src/core/connectors/api-key-connect.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { firefliesProvider } from "../src/core/connectors/fireflies.ts";
import { googleProvider } from "../src/core/connectors/google/provider.ts";
import { slackProvider } from "../src/core/connectors/slack/provider.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { completeConnect, connectorCallbackUri, disconnectAccount, startConnect, type ConnectDeps, type ConnectSession } from "../src/core/connectors/oauth-connect.ts";

setDefaultTimeout(120_000);

const URL_ = process.env.MEMRAIN_TEST_POSTGRES_URL;
const kek = kekFromBytes(randomBytes(32));
const APP = "env-client.apps.googleusercontent.com";
const ENV: NodeJS.ProcessEnv = { MEMRAIN_CONNECTORS_ENABLED: "1", MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: APP, MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-client-secret-value" };
const REDIRECT = connectorCallbackUri("https://brain.example.test", "google");
const ADMIN: ConnectSession = { kind: "admin", id: `admin-session-id-${"l".repeat(24)}` };
const OPS: MemberActor = { actor: "ops", via: "cli" };
const userinfo = GOOGLE_FIXTURES.userinfo as { sub: string; email: string };

/** `a` and `b` run the two sides; `c` holds the contested row and watches them wait. */
interface Db { a: PostgresEngine; b: PostgresEngine; c: PostgresEngine; close: () => Promise<void> }

async function fresh(): Promise<Db> {
  const name = `lock_order_${process.pid}_${Math.floor(Math.random() * 1e9)}`;
  const admin = pgTestEngine({ url: URL_!, max: 1 });
  await admin.exec(`CREATE DATABASE ${name}`);
  await admin.close();
  const u = new URL(URL_!);
  u.pathname = `/${name}`;
  const [a, b, c] = [0, 1, 2].map(() => pgTestEngine({ url: u.toString(), max: 2 })) as [PostgresEngine, PostgresEngine, PostgresEngine];
  await new Storage(a).init();
  return {
    a, b, c,
    close: async () => {
      for (const e of [a, b, c]) await e.close();
      const x = pgTestEngine({ url: URL_!, max: 1 });
      try {
        await x.exec(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await x.close();
      }
    },
  };
}

/** Google as recorded; Fireflies and Slack answer that the pasted key or token is the account's. */
function deps(engine: Engine): ConnectDeps {
  const providers = new ProviderRegistry();
  providers.register(googleProvider());
  providers.registerApiKey({ ...firefliesProvider(), verifyKey: async () => userinfo.email });
  const slack = slackProvider();
  const { revoke: _revoke, revokeUrl: _revokeUrl, ...rest } = slack;
  providers.register({
    ...rest,
    pastedToken: { ...slack.pastedToken!, verify: async () => ({ identity: { label: "Example team", userId: "T1" }, scopes: [], services: ["slack"] }) },
  });
  return { engine, kek, providers, fetch: googleFetch({ calls: [], events: () => "eventsDelta" }), env: ENV };
}

async function seedAccount(e: Engine, a: { sourceId: string; provider: string; service: string; label: string; userId?: string }): Promise<string> {
  const acct = await createAccount(e, {
    sourceId: a.sourceId, provider: a.provider, services: [a.service], principalRef: "admin:operator", accountLabel: a.label,
    config: a.userId === undefined ? {} : { provider_user_id: a.userId, ...(a.provider === "google" ? { oauth_client_id: APP } : {}) },
  });
  await storeCredential(e, kek, acct, { access_token: "at-old" }, { scopes: [], expiresAt: null });
  return acct.id;
}

type Outcome = { ok: true } | { ok: false; error: string };
const settled = (p: Promise<unknown>): Promise<Outcome> => p.then(() => ({ ok: true }), (e: unknown) => ({ ok: false, error: `${(e as { code?: string }).code ?? ""} ${String(e)}` }));

/** Run `first`, then `second`, each until it waits for a lock, while `c` holds the account's row; then let them go. */
async function contend(db: Db, id: string, first: () => Promise<unknown>, second: () => Promise<unknown>): Promise<[Outcome, Outcome]> {
  const waiting = async () => (await db.c.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows[0]!.n;
  return db.c.transaction(async (tx) => {
    await tx.query(`SELECT 1 FROM connector_accounts WHERE id = $1 FOR UPDATE`, [id]);
    const one = settled(first());
    await waitFor(async () => await waiting() === 1, { label: "the first side waits", timeoutMs: 20_000 });
    let early: Outcome | null = null;
    const two = settled(second()).then((r) => (early = r));
    await waitFor(async () => {
      if (early !== null) throw new Error(`the second side ended before it met the lock: ${JSON.stringify(early)}`);
      return await waiting() === 2;
    }, { label: "the second side waits", timeoutMs: 20_000 });
    return { one, two };
  }).then(({ one, two }) => Promise.all([one, two]));
}

describe.skipIf(!URL_)("account, credential: one lock order on Postgres", () => {
  // Value: protects=a change of what a source holds and an edit of an account connected a moment earlier both finish;
  // fails_when=the change holds the source and waits for the account, while the edit waits for the source.
  it("a source changing its kind while an account just connected to it is edited", async () => {
    const db = await fresh();
    try {
      await registerSource(db.a, { id: "files", kind: "drive", pathPrefix: "/files" });
      let account = "";
      let edit: Promise<Outcome> | null = null;
      const waiting = async () => (await db.c.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows[0]!.n;
      const hooked = (e: Engine): Engine => new Proxy(e, { get: (t, k) => {
        if (k === "transaction") return (fn: (tx: Engine) => Promise<unknown>) => t.transaction((tx) => fn(hooked(tx)));
        if (k !== "query") { const v = Reflect.get(t, k) as unknown; return typeof v === "function" ? v.bind(t) : v; }
        return async (sql: string, params?: unknown[]) => {
          const r = await t.query(sql, params);
          if (account === "" && /FROM connector_accounts .*FOR UPDATE/.test(sql)) {
            account = await seedAccount(db.c, { sourceId: "files", provider: "google", service: "drive", label: "a@example.test" });
            await db.c.query(`UPDATE connector_accounts SET facts_extraction = TRUE, facts_cap_usd_daily = 0.1 WHERE id = $1`, [account]);
          } else if (account !== "" && edit === null && /^UPDATE sources|FROM sources .*FOR UPDATE/.test(sql)) {
            edit = settled(setConnectorFacts(new Storage(db.b), account, { enable: false }, OPS));
            await waitFor(async () => await waiting() > 0, { label: "the edit waits for the source", timeoutMs: 20_000 });
          }
          return r;
        };
      } });
      const change = await settled(updateSource(hooked(db.a), { id: "files", kind: "mailbox" }));
      expect(change).toEqual({ ok: true });
      expect(await edit!).toEqual({ ok: true });
      expect((await getSource(db.a, "files"))!.kind).toBe("mailbox");
      expect((await db.a.query(`SELECT 1 FROM connector_accounts WHERE facts_extraction`)).rows).toHaveLength(0);
    } finally {
      await db.close();
    }
  });

  // Value: protects=a disconnect and a reconnect of one account both finish; fails_when=the disconnect deletes the
  // credential before it locks the account; why_new=the race tests cover renewals only, never two of these writers
  it("a disconnect while the account is reconnected", async () => {
    const db = await fresh();
    try {
      await registerSource(db.a, { id: "owner-cal", kind: "calendar", pathPrefix: "/owner-cal" });
      const id = await seedAccount(db.a, { sourceId: "owner-cal", provider: "google", service: "calendar", label: userinfo.email, userId: userinfo.sub });
      const started = await startConnect(deps(db.a), {
        provider: "google", sourceId: "owner-cal", services: ["calendar"], principalRef: "admin:operator", session: ADMIN, redirectUri: REDIRECT, accountId: id,
      });
      const state = new URL(started.authorizeUrl).searchParams.get("state")!;
      expect(await contend(db, id,
        () => completeConnect(deps(db.a), { provider: "google", state, code: "4/0test-auth-code", session: ADMIN }),
        () => disconnectAccount(deps(db.b), id))).toEqual([{ ok: true }, { ok: true }]);
      expect(await getAccount(db.a, id)).toMatchObject({ status: "revoked", enabled: false });
      expect(await readCredential(db.a, kek, id)).toBeNull();
    } finally {
      await db.close();
    }
  });

  // Value: protects=a sibling account of one Google user, connected while the first is disconnected; fails_when=it is stored
  // between the last look at who shares the grant and the revoke, which then ends its access; why_new=two accounts, not one
  it("a sibling connect while the disconnect is at the provider", async () => {
    const db = await fresh();
    try {
      await registerSource(db.a, { id: "owner-cal", kind: "calendar", pathPrefix: "/owner-cal" });
      await registerSource(db.a, { id: "owner-cal-2", kind: "calendar", pathPrefix: "/owner-cal-2" });
      const id = await seedAccount(db.a, { sourceId: "owner-cal", provider: "google", service: "calendar", label: userinfo.email, userId: userinfo.sub });
      const started = await startConnect(deps(db.b), {
        provider: "google", sourceId: "owner-cal-2", services: ["calendar"], principalRef: "admin:operator", session: ADMIN, redirectUri: REDIRECT, placement: { collection: null },
      });
      const state = new URL(started.authorizeUrl).searchParams.get("state")!;
      let sibling: Promise<Outcome> | null = null;
      let landed = false;
      const d = deps(db.a);
      const fetch: ConnectDeps["fetch"] = async (url, init) => {
        if (String(url) === "https://oauth2.googleapis.com/revoke") {
          sibling = settled(completeConnect(deps(db.b), { provider: "google", state, code: "4/0test-auth-code", session: ADMIN })).then((r) => { landed = true; return r; });
          // Google answers only once the other side is stored, or waits for this one.
          await waitFor(async () => landed || (await db.c.query<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows[0]!.n === 1,
          { label: "the sibling connect waits", timeoutMs: 20_000 });
          expect(landed).toBe(false);
        }
        return d.fetch!(url, init);
      };
      expect(await disconnectAccount({ ...d, fetch }, id)).toEqual({ revoked: true, credentialKept: false });
      expect(await sibling!).toEqual({ ok: true });
    } finally {
      await db.close();
    }
  });

  // Value: protects=a pasted key or token and a disconnect of one account both finish; fails_when=the paste stores the
  // credential before it locks the account; why_new=as above
  for (const paste of [
    { provider: "fireflies", service: "fireflies", kind: "meeting", label: userinfo.email },
    { provider: "slack", service: "slack", kind: "chat", label: "Example team", userId: "T1" },
  ] as const) it(`a ${paste.provider} paste while the account is disconnected`, async () => {
    const db = await fresh();
    try {
      await registerSource(db.a, { id: "owner-src", kind: paste.kind, pathPrefix: "/owner-src" });
      const id = await seedAccount(db.a, { sourceId: "owner-src", ...paste });
      const pasted = "pasted-test-key-0123456789";
      expect(await contend(db, id,
        () => disconnectAccount(deps(db.a), id),
        () => connectApiKey(deps(db.b), { provider: paste.provider, sourceId: "owner-src", apiKey: pasted, principalRef: "admin:operator", placement: { collection: null } }))).toEqual([{ ok: true }, { ok: true }]);
      expect((await getAccount(db.a, id))!.status).toBe("active");
      expect((await readCredential(db.a, kek, id))!.tokens.access_token).toBe(pasted);
    } finally {
      await db.close();
    }
  });

  // Value: protects=a new key for a source and the removal of that source both finish; fails_when=the removal locks the
  // grant tables before the source; why_new=the removal was only tested alone
  it("a new key while its source is deleted", async () => {
    const db = await fresh();
    try {
      await registerSource(db.a, { id: "old-src", kind: "other", pathPrefix: "/old-src" });
      let removal: Promise<Outcome> | null = null;
      const key = await settled(db.b.transaction(async (tx) => {
        await holdGrantSources(tx, "old-src");
        removal = settled(deleteSource(db.a, "old-src").then((gone) => { expect(gone).toBe(false); }));
        await waitFor(async () => (await db.c.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows[0]!.n === 1,
        { label: "the removal waits", timeoutMs: 20_000 });
        await tx.query(`INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ('k', $1, '{read}', '{"source_id":"old-src"}')`, ["b".repeat(64)]);
      }));
      expect([key, await removal!]).toEqual([{ ok: true }, { ok: true }]);
      expect(await getSource(db.a, "old-src")).not.toBeNull();
    } finally {
      await db.close();
    }
  });
});

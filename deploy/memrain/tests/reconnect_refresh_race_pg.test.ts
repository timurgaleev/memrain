/**
 * A reconnect through another OAuth app racing a token renewal by the old app
 * on the same account, on a real Postgres where the two transactions do run
 * at once (PGLite serializes them). The old app's grant is ended at Google
 * either way: a renewal stored before the reconnect locks the account is the
 * credential the reconnect moves to the revocation queue
 * (core/connectors/revocations.ts queueSupersededGrant); one that finishes
 * after it is refused by the new pin and handed to the queue
 * (queueRenewedUnderOldApp). The revoke job then sends the old app's newest
 * token first, and the new app's grant is never touched.
 * Skipped unless MEMRAIN_TEST_POSTGRES_URL points at a scratch database.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import type { PostgresEngine } from "../src/core/engine/postgres.ts";
import { pgTestEngine } from "./helpers/pg-test-engine.ts";
import { waitFor } from "./helpers/wait-for.ts";
import { googleFetch, GOOGLE_FIXTURES } from "./helpers/google-calendar-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { Storage } from "../src/core/storage.ts";
import { createAccount, readCredential, storeCredential } from "../src/core/connectors/accounts.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { builtinProviders } from "../src/core/connectors/providers.ts";
import { setOAuthClient } from "../src/core/connectors/oauth-clients.ts";
import { completeConnect, connectorCallbackUri, startConnect, type ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { vaultCredentialStore } from "../src/core/connectors/runtime.ts";
import { createTokenProvider, type RefreshResult } from "../src/core/connectors/token-provider.ts";
import { runRevocations } from "../src/core/connectors/revocations.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";

setDefaultTimeout(120_000);

const URL_ = process.env.MEMRAIN_TEST_POSTGRES_URL;
const keyBytes = randomBytes(32);
const kek = kekFromBytes(keyBytes);
const OLD_APP = "env-client.apps.googleusercontent.com";
const NEW_APP = "new-app.apps.googleusercontent.com";
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_CONNECTOR_KEK: keyBytes.toString("base64"),
  MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: OLD_APP,
  MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-client-secret-value",
};
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const SESSION = `admin-session-id-${"g".repeat(24)}`;
const userinfo = GOOGLE_FIXTURES.userinfo as { sub: string; email: string };
const NEW_REFRESH = String(GOOGLE_FIXTURES.token!.refresh_token);

interface Db { a: PostgresEngine; b: PostgresEngine; close: () => Promise<void> }

async function fresh(): Promise<Db> {
  const name = `reconnect_refresh_${process.pid}_${Math.floor(Math.random() * 1e9)}`;
  const admin = pgTestEngine({ url: URL_!, max: 1 });
  await admin.exec(`CREATE DATABASE ${name}`);
  await admin.close();
  const u = new URL(URL_!);
  u.pathname = `/${name}`;
  const a = pgTestEngine({ url: u.toString(), max: 2 });
  const b = pgTestEngine({ url: u.toString(), max: 2 });
  await new Storage(a).init();
  return {
    a, b,
    close: async () => {
      await a.close();
      await b.close();
      const x = pgTestEngine({ url: URL_!, max: 1 });
      try {
        await x.exec(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await x.close();
      }
    },
  };
}

/** The owner's Google account pinned to the old app, its access token expired; then the operator switches apps. */
async function seed(db: Db): Promise<string> {
  await registerSource(db.a, { id: "owner-cal", kind: "calendar", pathPrefix: "/owner-cal" });
  const acct = await createAccount(db.a, {
    sourceId: "owner-cal", provider: "google", services: ["calendar"], principalRef: "admin:operator",
    accountLabel: userinfo.email, config: { provider_user_id: userinfo.sub, oauth_client_id: OLD_APP },
  });
  await storeCredential(db.a, kek, acct, { access_token: "at-old", refresh_token: "rt-old" }, { scopes: [], expiresAt: new Date(Date.now() - 3_600_000) });
  await setOAuthClient(db.a, kek, "google", NEW_APP, "new-app-secret-value");
  return acct.id;
}

/** A renewal by the old app on engine `b` that stops at Google until released, then returns a rotated pair. */
function inFlightRefresh(db: Db, accountId: string) {
  let started = false;
  let release!: (r: RefreshResult) => void;
  const answer = new Promise<RefreshResult>((r) => { release = r; });
  const provider = createTokenProvider({
    engine: db.b, accountId, store: vaultCredentialStore(db.b, kek, OLD_APP),
    refresh: async () => {
      started = true;
      return answer;
    },
  });
  const done = provider.token().then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error: String(error) }));
  return {
    started: () => waitFor(() => started, { label: "the renewal reached Google" }),
    release: () => release({ accessToken: "at-renewed", refreshToken: "rt-renewed", expiresInSec: 3600 }),
    done,
  };
}

/** Reconnect the account on engine `a` through the current (new) app. */
async function reconnect(db: Db, accountId: string): Promise<void> {
  const deps: ConnectDeps = { engine: db.a, kek, providers: builtinProviders(), fetch: googleFetch({ calls: [], events: () => "eventsDelta" }), env: ENV };
  const started = await startConnect(deps, {
    provider: "google", sourceId: "owner-cal", services: ["calendar"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION },
    redirectUri: connectorCallbackUri("https://brain.example.test", "google"), accountId,
  });
  const state = new URL(started.authorizeUrl).searchParams.get("state")!;
  await completeConnect(deps, { provider: "google", state, code: "4/0test-auth-code", session: { kind: "admin", id: SESSION } });
}

/** Run the revoke job against a Google fake that accepts every revoke; returns the tokens it was sent, in order. */
async function revokeAll(db: Db): Promise<string[]> {
  const sent: string[] = [];
  const fetch: FetchFn = async (url, init) => {
    if (String(url) !== REVOKE_URL) return new Response("", { status: 404 });
    sent.push(new URLSearchParams(String(init?.body ?? "")).get("token") ?? "");
    return Response.json({}, { status: 200 });
  };
  const at = Date.now() + 1_000;
  await runRevocations({ engine: db.a, keys: [kek], providers: builtinProviders(), fetch, env: ENV, now: () => at });
  return sent;
}

/** The account holds the new app's grant, and nothing of the old app's is kept: every queued row ended. */
async function onlyNewGrantKept(db: Db, accountId: string): Promise<void> {
  expect((await readCredential(db.a, kek, accountId))?.tokens.refresh_token).toBe(NEW_REFRESH);
  const rows = (await db.a.query<{ reason: string; oauth_client_id: string; state: string; sealed: boolean }>(
    `SELECT reason, oauth_client_id, state, ciphertext IS NOT NULL AS sealed FROM connector_revocations WHERE account_id = $1 ORDER BY id`, [accountId])).rows;
  expect(rows.length).toBeGreaterThan(0);
  for (const r of rows) expect(r).toEqual({ reason: "app_switched", oauth_client_id: OLD_APP, state: "done", sealed: false });
}

const noDeadlock = (r: { ok: boolean; error?: string }) => expect(r.ok ? "" : r.error).not.toContain("deadlock");

describe.skipIf(!URL_)("a reconnect through another OAuth app racing a renewal by the old app on Postgres", () => {
  // Value: protects=a renewal by the old app that finishes after the reconnect is ended at Google, not dropped;
  // fails_when=the pin refuses the renewal and the old app's rotated token stays live with no copy left;
  // why_new=review 2026-12-17 open gap (app-switching reconnect)
  it("a renewal in flight across the reconnect: its token is queued and revoked first", async () => {
    const db = await fresh();
    try {
      const id = await seed(db);
      const refresh = inFlightRefresh(db, id);
      await refresh.started();
      await reconnect(db, id);
      refresh.release();
      const r = await refresh.done;
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("queued to be revoked");
      expect((await revokeAll(db))[0]).toBe("rt-renewed");
      await onlyNewGrantKept(db, id);
    } finally {
      await db.close();
    }
  });

  // Value: protects=the renewal's store and the reconnect serialize on the account row in either order, never
  // deadlock, and the old app's newest token is always the one revoked; fails_when=the renewal lands between the
  // reconnect's read and its write (lost) or over the new grant, or the two deadlock; why_new=review 2026-12-17
  it("a renewal landing at the same instant as the reconnect: the old app's newest token is revoked, every time", async () => {
    for (let round = 0; round < 4; round++) {
      const db = await fresh();
      try {
        const id = await seed(db);
        const refresh = inFlightRefresh(db, id);
        await refresh.started();
        const [o] = await Promise.all([
          reconnect(db, id).then(() => ({ ok: true as const }), (error: unknown) => ({ ok: false as const, error: String(error) })),
          Promise.resolve().then(() => refresh.release()),
        ]);
        noDeadlock(o);
        expect(o.ok).toBe(true);
        const r = await refresh.done;
        if (!r.ok) noDeadlock(r);
        const sent = await revokeAll(db);
        expect(sent[0]).toBe("rt-renewed");
        expect(sent).not.toContain(NEW_REFRESH);
        await onlyNewGrantKept(db, id);
      } finally {
        await db.close();
      }
    }
  });
});

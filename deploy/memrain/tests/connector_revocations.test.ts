/**
 * Ending the grant an old OAuth app held at the provider when a reconnect
 * moves the account to another app (core/connectors/revocations.ts, migration
 * 225, reason `app_switched`): the reconnect queues the old app's sealed token
 * in its own transaction, a renewal the old app finishes afterwards is queued
 * too, and the `connector_revoke` job ends them at Google with the token
 * alone, retrying for a day before it deletes the token and tells the owner.
 */
import { describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { googleFetch, GOOGLE_FIXTURES, type GoogleWorld } from "./helpers/google-calendar-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { createAccount, getAccount, readCredential, storeCredential } from "../src/core/connectors/accounts.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { builtinProviders } from "../src/core/connectors/providers.ts";
import { clearRevocation, openRevocations, queueSupersededGrant, REVOKE_GIVE_UP_MS, runRevocations } from "../src/core/connectors/revocations.ts";
import { vaultCredentialStore } from "../src/core/connectors/runtime.ts";
import { setOAuthClient } from "../src/core/connectors/oauth-clients.ts";
import { completeConnect, connectorCallbackUri, startConnect, type ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { refreshLockId } from "../src/core/connectors/token-provider.ts";
import { acquireWorkerLock } from "../src/core/jobs/worker-lock.ts";
import { currentProblems } from "../src/core/notifications/store.ts";
import { checkConnectorAccounts } from "../src/core/connectors/doctor.ts";
import { runRevocationsCmd } from "../src/commands/connectors-revocations.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(30_000);

const keyBytes = randomBytes(32);
const kek = kekFromBytes(keyBytes);
const ENV: NodeJS.ProcessEnv = {
  MEMRAIN_CONNECTORS_ENABLED: "1",
  MEMRAIN_CONNECTOR_KEK: keyBytes.toString("base64"),
  MEMRAIN_GOOGLE_OAUTH_CLIENT_ID: "env-client.apps.googleusercontent.com",
  MEMRAIN_GOOGLE_OAUTH_CLIENT_SECRET: "env-client-secret-value",
};
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
const SESSION = `admin-session-id-${"g".repeat(24)}`;
const OLD_APP = String(ENV.MEMRAIN_GOOGLE_OAUTH_CLIENT_ID);
const NEW_APP = "new-app.apps.googleusercontent.com";
const SUB = String((GOOGLE_FIXTURES.userinfo as { sub: string }).sub);
const OWNER = String((GOOGLE_FIXTURES.userinfo as { email: string }).email);

async function account(e: Engine, source: string, label: string, opts: { sub?: string; refresh?: string; provider?: string } = {}): Promise<string> {
  const a = await createAccount(e, {
    sourceId: source, provider: opts.provider ?? "google", services: ["calendar"], principalRef: "admin:operator", accountLabel: label,
    ...(opts.sub ? { config: { provider_user_id: opts.sub } } : {}),
  });
  await storeCredential(e, kek, a, { access_token: `at-${label}`, refresh_token: opts.refresh ?? `rt-${label}` }, { scopes: [], expiresAt: null });
  return a.id;
}

const pinTo = (e: Engine, id: string, app: string) =>
  e.query(`UPDATE connector_accounts SET config = config || jsonb_build_object('oauth_client_id', $2::text) WHERE id = $1`, [id, app]);

const queue = async (e: Engine) => (await e.query<{ account_id: string; reason: string; decision: string; state: string; oauth_client_id: string | null; provider_user_id: string | null; sealed: boolean; last_error: string | null }>(
  `SELECT account_id::text AS account_id, reason, decision, state, oauth_client_id, provider_user_id, ciphertext IS NOT NULL AS sealed, last_error
     FROM connector_revocations ORDER BY id`,
)).rows;

/** The queue's times are the database clock: a run is placed this far from now. */
function run(e: Engine, fetch: FetchFn, afterMs = 1_000) {
  const at = Date.now() + afterMs;
  return runRevocations({ engine: e, keys: [kek], providers: builtinProviders(), fetch, env: ENV, now: () => at });
}

/** A fetch whose revoke endpoint answers `status` (with `error`), everything else as the Google fake. */
function revokeAnswers(world: GoogleWorld, status: number, error?: string): FetchFn {
  const google = googleFetch(world);
  return async (url, init) => {
    if (String(url) !== REVOKE_URL) return google(url, init);
    world.calls.push({ url: new URL(String(url)), method: "POST", body: new URLSearchParams(String(init?.body ?? "")), authorization: null });
    return Response.json(error ? { error } : {}, { status });
  };
}

const revokeCalls = (world: GoogleWorld) => world.calls.filter((c) => c.url.toString() === REVOKE_URL);
const world = (): GoogleWorld => ({ calls: [], events: () => "eventsDelta" });

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`connector revocations (${name})`, () => {
  async function setup() {
    const db = await open();
    const e = db.storage.engine();
    for (const id of ["owner-cal", "owner-mail"]) {
      await registerSource(e, { id, kind: id.endsWith("mail") ? "mailbox" : "calendar", pathPrefix: `/${id}` });
    }
    return { db, e };
  }

  /** The owner's Google account on owner-cal, pinned to `app`, holding refresh token `refresh`. */
  async function ownerAccount(e: Engine, app: string, refresh: string): Promise<string> {
    const id = await account(e, "owner-cal", OWNER, { sub: SUB, refresh });
    await pinTo(e, id, app);
    return id;
  }

  /** Reconnect an account through the Connections page with whichever app is current now. */
  async function reconnect(e: Engine, accountId: string): Promise<void> {
    const deps: ConnectDeps = { engine: e, kek, providers: builtinProviders(), fetch: googleFetch(world()), env: ENV };
    const started = await startConnect(deps, {
      provider: "google", sourceId: "owner-cal", services: ["calendar"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION },
      redirectUri: connectorCallbackUri("https://brain.example.test", "google"), accountId,
    });
    const state = new URL(started.authorizeUrl).searchParams.get("state")!;
    await completeConnect(deps, { provider: "google", state, code: "4/0test-auth-code", session: { kind: "admin", id: SESSION } });
  }

  /** An account moved from the old app to the new one by a reconnect: the old app's token is queued. */
  async function switched(e: Engine): Promise<string> {
    const id = await ownerAccount(e, OLD_APP, "rt-old-app");
    await setOAuthClient(e, kek, "google", NEW_APP, "new-app-secret-value");
    await reconnect(e, id);
    return id;
  }

  // Value: protects=the grant the old OAuth app holds ends at Google when a reconnect moves the account to a new app;
  // fails_when=the reconnect overwrites the old app's token, so that grant stays live at Google with no copy left to
  // revoke; why_new=app-switching reconnect
  it("queues the old app's token when a reconnect moves the account to another OAuth app, and revokes it with the token alone", async () => {
    const { db, e } = await setup();
    try {
      const id = await switched(e);
      expect((await readCredential(e, kek, id))?.tokens.refresh_token).toBe(GOOGLE_FIXTURES.token!.refresh_token as string);
      expect(await queue(e)).toEqual([
        { account_id: id, reason: "app_switched", decision: "revoke", state: "pending", oauth_client_id: OLD_APP, provider_user_id: SUB, sealed: true, last_error: null },
      ]);
      // Queued in the reconnect's own transaction: the revoke runs after the commit.
      expect((await e.query(`SELECT kind FROM jobs WHERE kind = 'connector_revoke' AND status = 'pending'`)).rows).toEqual([{ kind: "connector_revoke" }]);
      const w = world();
      expect(await run(e, googleFetch(w))).toMatchObject({ revoked: 1, failed: 0 });
      const sent = revokeCalls(w);
      expect(sent.map((c) => c.body?.get("token"))).toEqual(["rt-old-app"]);
      // The new app did not issue that token: its credentials are not sent with it.
      expect(sent[0]!.body?.get("client_id")).toBeNull();
      expect(sent[0]!.body?.get("client_secret")).toBeNull();
      expect((await queue(e))[0]).toMatchObject({ state: "done", sealed: false });
      expect(await openRevocations(e)).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=a reconnect through the same app never revokes the grant it just renewed; fails_when=the old
  // token of the same app is queued, and its revoke ends the new grant too (one grant per user and app)
  it("queues nothing when a reconnect stays with the same OAuth app", async () => {
    const { db, e } = await setup();
    try {
      const id = await ownerAccount(e, OLD_APP, "rt-same-app");
      await reconnect(e, id);
      expect(await queue(e)).toEqual([]);
      expect(((await getAccount(e, id))!.config as Record<string, unknown>).oauth_client_id).toBe(OLD_APP);
    } finally { await db.close(); }
  });

  // Value: protects=another live account still on the old app keeps its access; fails_when=the switch revokes the old
  // app's grant that another account of the same login and app still syncs with
  it("leaves the old app's grant alone while another live account of the same login still uses it", async () => {
    const { db, e } = await setup();
    try {
      const id = await ownerAccount(e, OLD_APP, "rt-old-app");
      const sibling = await account(e, "owner-mail", OWNER, { sub: SUB, refresh: "rt-sibling" });
      await pinTo(e, sibling, OLD_APP);
      await setOAuthClient(e, kek, "google", NEW_APP, "new-app-secret-value");
      await reconnect(e, id);
      expect(await queue(e)).toEqual([]);
      expect((await readCredential(e, kek, sibling))?.tokens.refresh_token).toBe("rt-sibling");
    } finally { await db.close(); }
  });

  // Value: protects=when Memrain cannot tell whether another account still uses the old app's grant, the owner gets
  // one to-do in plain words and no token is kept or revoked; fails_when=the old grant is revoked under a live account
  // of unknown login, or the to-do never reaches the owner or cannot be marked done
  it("makes the old app's grant the owner's to-do while a live account of unknown login may use it", async () => {
    const { db, e } = await setup();
    try {
      const id = await ownerAccount(e, OLD_APP, "rt-old-app");
      await account(e, "owner-mail", "someone@example.test");
      await setOAuthClient(e, kek, "google", NEW_APP, "new-app-secret-value");
      await reconnect(e, id);
      expect(await queue(e)).toEqual([
        { account_id: id, reason: "app_switched", decision: "manual", state: "manual", oauth_client_id: OLD_APP, provider_user_id: SUB, sealed: false, last_error: null },
      ]);
      const [todo] = await openRevocations(e);
      expect(todo).toMatchObject({ reason: "app_switched" });
      expect(todo!.step).toContain("reconnected through another OAuth app");
      expect(JSON.stringify(todo)).not.toContain("@");
      expect((await currentProblems(e)).filter((p) => p.kind === "provider_access_open").map((p) => p.ref)).toEqual(["app:-:google"]);
      expect((await checkConnectorAccounts(e, ENV)).detail).toContain("to end by hand at the provider");
      const w = world();
      await run(e, googleFetch(w));
      expect(revokeCalls(w)).toEqual([]);
      expect(await clearRevocation(e, todo!.id)).toBe(true);
      expect(await clearRevocation(e, todo!.id)).toBe(false);
      expect((await currentProblems(e)).filter((p) => p.kind === "provider_access_open")).toEqual([]);
    } finally { await db.close(); }
  });

  // Value: protects=the owner hears that the old Microsoft app still has access after an app switch, once, when the last
  // account of that login left it; fails_when=no to-do is written, since Memrain cannot end it there; why_new=above, Google
  // can be told
  it("makes the old app's access the owner's to-do at a provider Memrain cannot end it at", async () => {
    const { db, e } = await setup();
    try {
      const microsoft = builtinProviders().get("microsoft")!;
      const ids = [];
      for (const source of ["owner-cal", "owner-mail"]) {
        const id = await account(e, source, OWNER, { sub: SUB, provider: "microsoft" });
        await pinTo(e, id, OLD_APP);
        ids.push(id);
      }
      const move = (id: string) => e.transaction(async (tx) => {
        await queueSupersededGrant(tx, microsoft, id, NEW_APP);
        await tx.query(`UPDATE connector_accounts SET config = config || jsonb_build_object('oauth_client_id', $2::text) WHERE id = $1`, [id, NEW_APP]);
      });
      await move(ids[0]!);
      expect(await queue(e)).toEqual([]);
      await move(ids[1]!);
      await move(ids[1]!);
      expect(await queue(e)).toEqual([
        { account_id: ids[1]!, reason: "app_switched", decision: "manual", state: "manual", oauth_client_id: OLD_APP, provider_user_id: SUB, sealed: false, last_error: null },
      ]);
      expect((await openRevocations(e))[0]).toMatchObject({ reason: "app_switched", step: expect.stringContaining("remove the old app in the account's Microsoft settings") });
      expect((await currentProblems(e)).filter((p) => p.kind === "provider_access_open").map((p) => p.ref)).toEqual(["app:-:microsoft"]);
    } finally { await db.close(); }
  });

  // Value: protects=a renewal by the old app that finishes after the reconnect pinned the new one is ended at Google;
  // fails_when=the renewal is refused by the pin and dropped, so the old app's freshly rotated token stays live with no
  // copy
  it("queues a renewal the old app finished after the reconnect, and revokes it", async () => {
    const { db, e } = await setup();
    try {
      const id = await ownerAccount(e, NEW_APP, "rt-new-app");
      const write = vaultCredentialStore(e, kek, OLD_APP).write(id, { accessToken: "renewed-at", refreshToken: "renewed-rt", expiresAt: null });
      await expect(write).rejects.toThrow(/queued to be revoked/);
      expect((await readCredential(e, kek, id))?.tokens.refresh_token).toBe("rt-new-app");
      expect(await queue(e)).toEqual([
        { account_id: id, reason: "app_switched", decision: "revoke", state: "pending", oauth_client_id: OLD_APP, provider_user_id: SUB, sealed: true, last_error: null },
      ]);
      const w = world();
      await run(e, googleFetch(w));
      expect(revokeCalls(w).map((c) => c.body?.get("token"))).toEqual(["renewed-rt"]);
    } finally { await db.close(); }
  });

  // Value: protects=a provider outage never strands the queue, and after a day the token is deleted and the owner told
  // once; fails_when=retries stop early, the sealed token is kept forever, or nobody hears
  it("retries while the provider is down, then after a day deletes the token, tells the owner once, and doctor counts it", async () => {
    const { db, e } = await setup();
    try {
      await switched(e);
      const w = world();
      expect(await run(e, revokeAnswers(w, 503))).toMatchObject({ retrying: 1, failed: 0 });
      expect((await queue(e))[0]).toMatchObject({ state: "pending", sealed: true, last_error: "provider_refused" });
      // Not due again before its wait.
      expect(await run(e, revokeAnswers(w, 503), 30_000)).toMatchObject({ retrying: 0 });
      expect(await run(e, revokeAnswers(w, 503), REVOKE_GIVE_UP_MS + 60_000)).toMatchObject({ failed: 1 });
      expect((await queue(e))[0]).toMatchObject({ state: "failed", sealed: false });
      expect((await currentProblems(e)).filter((p) => p.kind === "provider_access_open").map((p) => p.ref)).toEqual(["app:-:google"]);
      expect((await checkConnectorAccounts(e, ENV)).detail).toContain("could not be revoked at the provider");
      const [todo] = await openRevocations(e);
      expect(todo!.step).toMatch(/could not end the old app's access/);
    } finally { await db.close(); }
  });

  // Value: protects=a revoke the connector key cannot open waits a day for the key, named by doctor when another key
  // sealed it, then becomes the owner's to-do; fails_when=it stays queued for good and the owner is never told to end
  // the access at the provider; why_new=the outage above has a key
  it("gives a revoke it cannot open a day for the key, then tells the owner to end it at the provider", async () => {
    const { db, e } = await setup();
    try {
      await switched(e);
      const w = world();
      const noKey = (afterMs: number) => {
        const at = Date.now() + afterMs;
        return runRevocations({ engine: e, keys: [], providers: builtinProviders(), fetch: googleFetch(w), env: ENV, now: () => at });
      };
      expect(await noKey(1_000)).toMatchObject({ retrying: 1, failed: 0 });
      expect((await queue(e))[0]).toMatchObject({ state: "pending", sealed: true, last_error: "key_missing" });
      await e.query(`UPDATE connector_revocations SET kek_id = 'other-key'`);
      expect((await checkConnectorAccounts(e, ENV)).detail).toMatch(/1 queued revoke\(s\) sealed by another key/);
      expect(await noKey(REVOKE_GIVE_UP_MS + 60_000)).toMatchObject({ failed: 1 });
      expect((await queue(e))[0]).toMatchObject({ state: "failed", sealed: false, last_error: "key_missing" });
      expect(revokeCalls(w)).toEqual([]);
      expect((await openRevocations(e))[0]!.step).toMatch(/could not end the old app's access/);
      expect((await currentProblems(e)).filter((p) => p.kind === "provider_access_open")).toHaveLength(1);
    } finally { await db.close(); }
  });

  // Value: protects=a token the provider calls dead needs no more tries; fails_when=an already revoked token is retried
  // for a day and reported as a failure
  it("counts a token Google calls invalid as done", async () => {
    const { db, e } = await setup();
    try {
      await switched(e);
      expect(await run(e, revokeAnswers(world(), 400, "invalid_token"))).toMatchObject({ ended: 1, failed: 0 });
      expect((await queue(e))[0]).toMatchObject({ state: "done", sealed: false });
    } finally { await db.close(); }
  });

  // Value: protects=an error in one revoke never strands the queue; fails_when=a thrown error ends the run before the
  // next one is queued and tokens stay pending until a restart
  it("queues a later run when a revoke throws", async () => {
    const { db, e } = await setup();
    try {
      await switched(e);
      await e.query(`DELETE FROM jobs WHERE kind = 'connector_revoke'`);
      const broken = { get: () => { throw new Error("boom"); } } as unknown as ReturnType<typeof builtinProviders>;
      await runRevocations({ engine: e, keys: [kek], providers: broken, env: ENV, now: () => Date.now() + 1_000 });
      expect((await queue(e))[0]).toMatchObject({ state: "pending", sealed: true });
      expect((await e.query(`SELECT 1 FROM jobs WHERE kind = 'connector_revoke' AND status = 'pending'`)).rows.length).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=one failed read of the queue costs one wait, not every pending revoke; fails_when=the read is outside
  // the part that queues the next run, or the next run is due at once and spins; why_new=the test above fails later on.
  it("queues a later run when the queue cannot be read, and that job may retry", async () => {
    const { db, e } = await setup();
    try {
      await switched(e);
      await e.query(`DELETE FROM jobs WHERE kind = 'connector_revoke'`);
      const query = e.query.bind(e);
      const spy = spyOn(e, "query").mockImplementation(((sql: string, params?: unknown[]) =>
        sql.includes("SELECT DISTINCT provider") ? Promise.reject(new Error("statement timeout")) : query(sql, params)) as typeof e.query);
      const at = Date.now() + 1_000;
      await runRevocations({ engine: e, keys: [kek], providers: builtinProviders(), env: ENV, now: () => at });
      spy.mockRestore();
      const jobs = (await e.query<{ next_attempt_at: Date | string; max_retries: number }>(
        `SELECT next_attempt_at, max_retries FROM jobs WHERE kind = 'connector_revoke' AND status = 'pending'`)).rows;
      expect(jobs).toHaveLength(1);
      expect(new Date(jobs[0]!.next_attempt_at).getTime()).toBeGreaterThan(at + 60_000);
      expect(jobs[0]!.max_retries).toBeGreaterThan(0);
      expect((await queue(e))[0]).toMatchObject({ state: "pending", sealed: true });
    } finally { await db.close(); }
  });

  // Value: protects=the job never revokes while a refresh holds the account's lock; fails_when=it revokes a token a
  // refresh is about to rotate away
  it("waits for a refresh that holds the account's lock", async () => {
    const { db, e } = await setup();
    try {
      const id = await switched(e);
      expect(await acquireWorkerLock(e, refreshLockId(id), "refresh-in-flight", 60)).toBe(true);
      const w = world();
      expect(await run(e, googleFetch(w))).toMatchObject({ revoked: 0 });
      expect(revokeCalls(w)).toEqual([]);
      expect((await queue(e))[0]).toMatchObject({ state: "pending", sealed: true });
    } finally { await db.close(); }
  });

  // Value: protects=the owner's CLI names the old OAuth app to remove, marks a step done, and a run that cannot open the
  // queue exits non-zero; fails_when=the list hides which app, clear stops closing the to-do, or `run` exits 0 with no key
  it("lists a to-do with its OAuth app, clears it, and fails a run without a connector key", async () => {
    const { db, e } = await setup();
    const log = spyOn(console, "log").mockImplementation(() => {});
    const err = spyOn(console, "error").mockImplementation(() => {});
    try {
      const id = await ownerAccount(e, OLD_APP, "rt-old-app");
      await account(e, "owner-mail", "someone@example.test");
      await setOAuthClient(e, kek, "google", NEW_APP, "new-app-secret-value");
      await reconnect(e, id);
      expect(await runRevocationsCmd({ storage: db.storage, env: ENV })).toBe(0);
      const line = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes("\tgoogle\t"))!;
      expect(line).toContain(`\t${OLD_APP}\tmanual\t`);
      const [todo] = await openRevocations(e);
      expect(await runRevocationsCmd({ storage: db.storage, env: ENV, action: "clear", target: todo!.id })).toBe(0);
      expect(await runRevocationsCmd({ storage: db.storage, env: ENV, action: "clear", target: todo!.id })).toBe(1);
      expect(await runRevocationsCmd({ storage: db.storage, env: ENV, action: "clear" })).toBe(2);
      expect(await runRevocationsCmd({ storage: db.storage, env: {}, action: "run", json: true })).toBe(1);
    } finally {
      log.mockRestore();
      err.mockRestore();
      await db.close();
    }
  });
});

/**
 * The shipped Microsoft provider through the real connect flow (startConnect,
 * completeConnect, disconnectAccount) and the runtime's renewing token source,
 * against recorded identity-platform and Graph responses:
 *
 * - v2.0 endpoints with the tenant segment from the bring-your-own client
 *   (default `common`), PKCE S256, `prompt=select_account`, read-only
 *   delegated scopes per service;
 * - the exact-scope check tolerating Graph's URL spelling, the OpenID Connect
 *   scopes Microsoft leaves out or adds, and the read-only scopes the user
 *   already consented to for another service (consent outlives a disconnect);
 * - identity from Graph `/me`, labelled by the user principal name;
 * - admin-consent refusals as their own connect error;
 * - refresh-token rotation, and expired or interactive refreshes as a reconnect;
 * - a disconnect that calls no Microsoft endpoint and drops the credential.
 */
import { describe, expect, it } from "bun:test";
import { collect, groupReads } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import {
  MS_ACCESS_TOKEN,
  MS_REFRESH_TOKEN,
  MS_ROTATED_ACCESS_TOKEN,
  MS_ROTATED_REFRESH_TOKEN,
  microsoftFetch,
  tokenTenant,
  type MicrosoftWorld,
} from "./helpers/microsoft-fake.ts";
import { registerSource } from "../src/core/sources.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { accountRef, refScope } from "../src/core/connectors/model.ts";
import { putPage } from "../src/core/pages.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { credentialMeta, getAccount, readCredential } from "../src/core/connectors/accounts.ts";
import { listClientHolds } from "../src/core/connectors/client-holds.ts";
import { getOAuthClient, setOAuthClient } from "../src/core/connectors/oauth-clients.ts";
import { builtinProviders } from "../src/core/connectors/providers.ts";
import { completeConnect, ConnectError, connectorCallbackUri, disconnectAccount, startConnect, type ConnectDeps } from "../src/core/connectors/oauth-connect.ts";
import { oauthTokenSource } from "../src/core/connectors/runtime.ts";
import { ReauthRequiredError } from "../src/core/connectors/types.ts";
import type { Engine } from "../src/core/engine/interface.ts";

const kek = kekFromBytes(randomBytes(32));
const SESSION = "admin-session-id-microsoft-aaaaaaaaaaaaaa";
const ENV = { MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "00000000-0000-0000-0000-00000000c1d1", MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-ms-client-secret-value" };
const REDIRECT = connectorCallbackUri("https://brain.example.test", "microsoft");
const TENANT_ID = "72f988bf-86f1-41af-91ab-2d7cd011db47";

function deps(e: Engine, world: MicrosoftWorld, extra: Partial<ConnectDeps> = {}): ConnectDeps {
  return { engine: e, kek, providers: builtinProviders(), fetch: microsoftFetch(world), env: ENV, ...extra };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "resolved";
  } catch (e) {
    return e instanceof ConnectError ? e.code : `other: ${String(e)}`;
  }
}

async function begin(d: ConnectDeps, sourceId: string, services: string[]) {
  const started = await startConnect(d, {
    provider: "microsoft", sourceId, services, principalRef: "admin:operator", session: { kind: "admin", id: SESSION }, redirectUri: REDIRECT,
  });
  const url = new URL(started.authorizeUrl);
  return { url, state: url.searchParams.get("state")! };
}

async function connect(d: ConnectDeps, sourceId: string, services: string[]) {
  const { state } = await begin(d, sourceId, services);
  return completeConnect(d, { provider: "microsoft", state, code: "M.C5-auth-code", session: { kind: "admin", id: SESSION } });
}

async function sources(e: Engine): Promise<void> {
  await registerSource(e, { id: "work-mail", kind: "mailbox", pathPrefix: "mail/" });
  await collect(e, "personal", ["work-mail"]);
  await registerSource(e, { id: "work-calendar", kind: "calendar", pathPrefix: "calendar/" });
  await collect(e, "personal", ["work-calendar"]);
}

const rowCount = async (e: Engine, table: string) =>
  Number((await e.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`microsoft provider (${name})`, () => {
  it("starts on the common v2.0 endpoint with PKCE, select_account and only read scopes", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      const world: MicrosoftWorld = { calls: [] };
      const mail = (await begin(deps(e, world), "work-mail", ["outlook_mail"])).url;
      expect(`${mail.origin}${mail.pathname}`).toBe("https://login.microsoftonline.com/common/oauth2/v2.0/authorize");
      expect(mail.searchParams.get("scope")).toBe("openid email offline_access User.Read Mail.Read");
      expect(mail.searchParams.get("prompt")).toBe("select_account");
      expect(mail.searchParams.get("response_type")).toBe("code");
      expect(mail.searchParams.get("code_challenge_method")).toBe("S256");
      expect(mail.searchParams.get("client_id")).toBe(ENV.MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID);
      expect(mail.searchParams.get("redirect_uri")).toBe("https://brain.example.test/admin/connectors/callback/microsoft");
      expect(mail.searchParams.has("access_type")).toBe(false);

      const cal = (await begin(deps(e, world), "work-calendar", ["outlook_calendar"])).url;
      expect(cal.searchParams.get("scope")).toBe("openid email offline_access User.Read Calendars.Read");
      // A mail service cannot go into a calendar source.
      expect(await code(begin(deps(e, world), "work-calendar", ["outlook_mail"]))).toBe("source_kind");
      expect(world.calls).toEqual([]);
    } finally { await db.close(); }
  });

  it("uses the tenant saved with the bring-your-own client on every endpoint", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      await setOAuthClient(e, kek, "microsoft", "11111111-2222-3333-4444-a55555555555", "byo-ms-secret-value", TENANT_ID);
      expect(await getOAuthClient(e, kek, "microsoft")).toEqual({
        clientId: "11111111-2222-3333-4444-a55555555555", clientSecret: "byo-ms-secret-value", tenant: TENANT_ID,
      });
      const world: MicrosoftWorld = { calls: [] };
      const d = deps(e, world);
      const { url, state } = await begin(d, "work-mail", ["outlook_mail"]);
      expect(`${url.origin}${url.pathname}`).toBe(`https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/authorize`);
      await completeConnect(d, { provider: "microsoft", state, code: "M.C5-auth-code", session: { kind: "admin", id: SESSION } });
      const exchange = world.calls.find((c) => c.body?.get("grant_type") === "authorization_code")!;
      expect(tokenTenant(exchange)).toBe(TENANT_ID);
      expect(exchange.body!.get("client_id")).toBe("11111111-2222-3333-4444-a55555555555");
      expect(exchange.body!.get("client_secret")).toBe("byo-ms-secret-value");
      expect(exchange.body!.get("code_verifier")).toMatch(/^[\w-]{43}$/);

      // The environment's tenant applies to the environment's client.
      await e.query(`DELETE FROM connector_oauth_clients`);
      const orgs = (await begin(deps(e, world, { env: { ...ENV, MEMRAIN_MICROSOFT_OAUTH_TENANT: "organizations" } }), "work-mail", ["outlook_mail"])).url;
      expect(orgs.pathname).toBe("/organizations/oauth2/v2.0/authorize");
      expect(await code(begin(deps(e, world, { env: { ...ENV, MEMRAIN_MICROSOFT_OAUTH_TENANT: "evil.example/../x" } }), "work-mail", ["outlook_mail"]))).toBe("invalid_tenant");
    } finally { await db.close(); }
  });

  it("refuses a tenant that is not a tenant id, domain or the three keywords", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      for (const bad of ["", "a/b", "common?x=1", "../common", "evil.example#", "x".repeat(300)]) {
        await expect(setOAuthClient(e, kek, "microsoft", "client-id-1", "secret-value", bad)).rejects.toThrow("invalid tenant");
      }
      for (const good of ["common", "organizations", "consumers", TENANT_ID, "contoso.onmicrosoft.com"]) {
        await setOAuthClient(e, kek, "microsoft", "client-id-1", "secret-value", good);
        expect((await getOAuthClient(e, kek, "microsoft"))?.tenant).toBe(good);
      }
      // A client saved without a tenant reads back without one.
      await setOAuthClient(e, kek, "microsoft", "client-id-1", "secret-value");
      expect(await getOAuthClient(e, kek, "microsoft")).toEqual({ clientId: "client-id-1", clientSecret: "secret-value", tenant: null });
    } finally { await db.close(); }
  });

  it("accepts Graph's URL spelling and the OpenID scopes Microsoft drops or adds, labelled by the UPN", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      const world: MicrosoftWorld = { calls: [] };
      const done = await connect(deps(e, world), "work-mail", ["outlook_mail"]);
      expect(done.account).toMatchObject({ provider: "microsoft", source_id: "work-mail", services: ["outlook_mail"], account_label: "owner@example.test", enabled: false, status: "active" });
      const me = world.calls.find((c) => c.url.pathname === "/v1.0/me")!;
      expect(me.url.searchParams.get("$select")).toBe("id,mail,userPrincipalName");
      expect(me.authorization).toBe(`Bearer ${MS_ACCESS_TOKEN}`);
      const cred = await readCredential(e, kek, done.account.id);
      expect(cred?.tokens).toMatchObject({ access_token: MS_ACCESS_TOKEN, refresh_token: MS_REFRESH_TOKEN });
      expect((await credentialMeta(e, done.account.id))?.scopes).toEqual(["Mail.Read", "User.Read", "email", "openid", "profile"]);

      // Lowercase, short names and no `scope` at all are the same grant.
      for (const grantedScope of ["mail.read user.read", null, "https://graph.microsoft.com/mail.read https://graph.microsoft.com/user.read offline_access"]) {
        expect(await code(connect(deps(e, { calls: [], grantedScope }), "work-mail", ["outlook_mail"]))).toBe("resolved");
      }
    } finally { await db.close(); }
  });

  it("refuses a grant with a write scope or without the requested read, and stores nothing", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      for (const grantedScope of [
        "https://graph.microsoft.com/Mail.ReadWrite https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/User.Read openid",
        "https://graph.microsoft.com/Mail.Send https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/User.Read",
        "https://graph.microsoft.com/User.Read openid email",
        "https://graph.microsoft.com/Mail.Read openid email",
      ]) {
        const world: MicrosoftWorld = { calls: [], grantedScope };
        const err = await connect(deps(e, world), "work-mail", ["outlook_mail"]).then(() => null, (x: unknown) => x);
        expect(err).toBeInstanceOf(ConnectError);
        expect((err as ConnectError).code).toBe("scope_mismatch");
        // Microsoft has no revocation endpoint for a delegated grant; nothing is called.
        expect((err as ConnectError).detail?.revoked).toBe(false);
        expect(world.calls.filter((c) => c.url.pathname === "/v1.0/me")).toEqual([]);
      }
      expect(await rowCount(e, "connector_accounts")).toBe(0);
      expect(await rowCount(e, "connector_credentials")).toBe(0);
    } finally { await db.close(); }
  });

  it("connects mail and calendar of one Microsoft account, before and after a disconnect", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      const mail = await connect(deps(e, { calls: [] }), "work-mail", ["outlook_mail"]);
      // The calendar connect asks only for the calendar; a different user is never asked for mail.
      const world: MicrosoftWorld = { calls: [] };
      expect((await begin(deps(e, world), "work-calendar", ["outlook_calendar"])).url.searchParams.get("scope"))
        .toBe("openid email offline_access User.Read Calendars.Read");
      // Microsoft answers with everything this user consented to for Graph.
      const both = "https://graph.microsoft.com/Calendars.Read https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/User.Read openid profile email";
      const cal = await connect(deps(e, { calls: [], grantedScope: both }), "work-calendar", ["outlook_calendar"]);
      expect(cal.account).toMatchObject({ services: ["outlook_calendar"], account_label: "owner@example.test" });
      expect(cal.account.id).not.toBe(mail.account.id);

      // Disconnecting mail cannot withdraw the consent at Microsoft, so the
      // next calendar reconnect still carries Mail.Read; it is accepted.
      await disconnectAccount(deps(e, { calls: [] }), mail.account.id);
      const again = await connect(deps(e, { calls: [], grantedScope: both }), "work-calendar", ["outlook_calendar"]);
      expect(again.reconnected).toBe(true);
      // A scope of no service of this provider is still refused.
      expect(await code(connect(deps(e, { calls: [], grantedScope: `${both} https://graph.microsoft.com/Files.Read` }), "work-calendar", ["outlook_calendar"]))).toBe("scope_mismatch");
      // Nor does a prior consent let a write scope through.
      for (const write of ["Mail.ReadWrite", "Calendars.ReadWrite", "Mail.Send"]) {
        expect(await code(connect(deps(e, { calls: [], grantedScope: `${both} https://graph.microsoft.com/${write}` }), "work-calendar", ["outlook_calendar"]))).toBe("scope_mismatch");
      }
    } finally { await db.close(); }
  });

  it("refuses a grant without the refresh token offline_access asked for", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      const world: MicrosoftWorld = { calls: [], omitRefreshToken: true };
      expect(await code(connect(deps(e, world), "work-mail", ["outlook_mail"]))).toBe("token_exchange");
      // Without a refresh token the account would stop an hour later; nothing is stored.
      expect(await rowCount(e, "connector_accounts")).toBe(0);
    } finally { await db.close(); }
  });

  it("names an admin-consent refusal at the code exchange, and keeps other refusals generic", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      for (const codeError of ["adminConsentRequired", "adminConsentWorkflow"]) {
        expect(await code(connect(deps(e, { calls: [], codeError }), "work-mail", ["outlook_mail"]))).toBe("admin_consent_required");
      }
      expect(await code(connect(deps(e, { calls: [], codeError: "codeRedeemed" }), "work-mail", ["outlook_mail"]))).toBe("token_exchange");
      expect(await rowCount(e, "connector_accounts")).toBe(0);
    } finally { await db.close(); }
  });

  it("keeps the mailbox address apart from the UPN label, and updates it on a reconnect", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      // Graph's mail is the address mail arrives at; the UPN is only the sign-in name.
      const work = await connect(deps(e, { calls: [] }), "work-mail", ["outlook_mail"]);
      expect(work.account.account_label).toBe("owner@example.test");
      expect(work.account.config).toMatchObject({ mailbox_address: "owner.alias@example.test" });
      const personal = await connect(deps(e, { calls: [], me: "meConsumer" }), "work-mail", ["outlook_mail"]);
      expect(personal.account.config).toMatchObject({ mailbox_address: "someone@outlook.example.test" });
      const guest = await connect(deps(e, { calls: [], me: "meGuest" }), "work-mail", ["outlook_mail"]);
      expect(guest.account.config).toMatchObject({ mailbox_address: "guest@partner.example.test" });

      await e.query(`UPDATE connector_accounts SET config = config || '{"mailbox_address":"stale@example.test","calendars":["x"]}'::jsonb WHERE id = $1`, [work.account.id]);
      const again = await connect(deps(e, { calls: [] }), "work-mail", ["outlook_mail"]);
      expect(again.reconnected).toBe(true);
      expect(again.account.config).toEqual({ mailbox_address: "owner.alias@example.test", calendars: ["x"], provider_user_id: "87d349ed-44d7-43e1-9a83-5f2406dee5bd", oauth_client_id: ENV.MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID });
    } finally { await db.close(); }
  });

  it("labels a personal account by its sign-in address and a guest by its mail", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      const personal = await connect(deps(e, { calls: [], me: "meConsumer" }), "work-mail", ["outlook_mail"]);
      expect(personal.account.account_label).toBe("someone@outlook.example.test");
      expect(personal.noAddress).toBe(false);
      const guest = await connect(deps(e, { calls: [], me: "meGuest" }), "work-mail", ["outlook_mail"]);
      expect(guest.account.account_label).toBe("guest@partner.example.test");
      // Without a Graph id there is no account to tell apart: refused, nothing stored.
      expect(await code(connect(deps(e, { calls: [], me: "meNoId" }), "work-mail", ["outlook_mail"]))).toBe("identity");
    } finally { await db.close(); }
  });

  it("connects an account Graph names by no address under its sign-in name, else its id, and says so", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      // A personal account that signs in with a phone number has no mail and no address as its UPN.
      const phone = await connect(deps(e, { calls: [], me: "mePhone" }), "work-mail", ["outlook_mail"]);
      expect(phone.account.account_label).toBe("+4915100000000");
      expect(phone.noAddress).toBe(true);
      expect(phone.account.config).toEqual({ provider_user_id: "00a1b2c3d4e5f607", oauth_client_id: ENV.MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID });
      const bare = await connect(deps(e, { calls: [], me: "meNoAddress" }), "work-mail", ["outlook_mail"]);
      expect(bare.account.account_label).toBe("22222222-3333-4444-5555-a66666666666");
      expect(bare.noAddress).toBe(true);
    } finally { await db.close(); }
  });

  it("keeps the Graph user id, and refuses a reconnect by another account that shares the row's address", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      const first = await connect(deps(e, { calls: [] }), "work-mail", ["outlook_mail"]);
      expect(first.account.config).toMatchObject({ provider_user_id: "87d349ed-44d7-43e1-9a83-5f2406dee5bd" });
      const before = await readCredential(e, kek, first.account.id);

      // A personal account under the work address: the same label, another user.
      expect(await code(connect(deps(e, { calls: [], me: "meSameAddressOtherUser" }), "work-mail", ["outlook_mail"]))).toBe("identity_mismatch");
      expect(await readCredential(e, kek, first.account.id)).toEqual(before);
      expect(await getAccount(e, first.account.id)).toMatchObject({ status: "active", config: { provider_user_id: "87d349ed-44d7-43e1-9a83-5f2406dee5bd" } });
      expect(await rowCount(e, "connector_accounts")).toBe(1);

      // An account connected before the id was kept takes it on its next reconnect.
      await e.query(`UPDATE connector_accounts SET config = config - 'provider_user_id' WHERE id = $1`, [first.account.id]);
      const again = await connect(deps(e, { calls: [] }), "work-mail", ["outlook_mail"]);
      expect(again.reconnected).toBe(true);
      expect(again.account.config).toMatchObject({ provider_user_id: "87d349ed-44d7-43e1-9a83-5f2406dee5bd" });
    } finally { await db.close(); }
  });

  it("renews a Reconnect's own row when the same Microsoft user signs in under a new address, and refuses any other user", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      const first = await connect(deps(e, { calls: [] }), "work-mail", ["outlook_mail"]);
      const reconnect = async (me: string) => {
        const d = deps(e, { calls: [], me });
        const started = await startConnect(d, {
          provider: "microsoft", sourceId: "work-mail", services: ["outlook_mail"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION }, redirectUri: REDIRECT,
          accountId: first.account.id,
        });
        const state = new URL(started.authorizeUrl).searchParams.get("state")!;
        return completeConnect(d, { provider: "microsoft", state, code: "M.C5-auth-code", session: { kind: "admin", id: SESSION } });
      };
      // Another user, by address or by id, changes nothing.
      expect(await code(reconnect("meSameAddressOtherUser"))).toBe("identity_mismatch");
      expect(await code(reconnect("meGuest"))).toBe("identity_mismatch");
      // The same Graph user under a new address renews the row; its label, and so its pages' names, stay.
      const renamed = await reconnect("meRenamed");
      expect(renamed.reconnected).toBe(true);
      expect(renamed.account).toMatchObject({ id: first.account.id, account_label: first.account.account_label });
      expect(renamed.account.config).toMatchObject({ provider_user_id: "87d349ed-44d7-43e1-9a83-5f2406dee5bd", mailbox_address: "owner.new@example.test" });
      expect(await rowCount(e, "connector_accounts")).toBe(1);
    } finally { await db.close(); }
  });

  // Value: protects=the owner's own Teams chats, one-to-one ones included, land only in a source nobody else reads, and
  // it stays that way while they are there, as with their own Slack; fails_when=the connect, its callback, owner-only
  // off or a group's collection lets them in or opens them; why_new=only Slack was held to it; seam=none
  it("puts the owner's own Teams chats only into an owner-only source, and keeps it owner-only", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "work-chat", kind: "chat", pathPrefix: "chat/" });
      await collect(e, "personal", ["work-chat"]);
      const d = deps(e, { calls: [], grantedScope: "Chat.Read User.Read openid email profile" });
      const finish = (state: string) => completeConnect(d, { provider: "microsoft", state, code: "M.C5-auth-code", session: { kind: "admin", id: SESSION } });
      expect(await code(begin(d, "work-chat", ["teams_chat"]))).toBe("source_not_owner_only");
      await setSourceOwnerOnly(e, "work-chat", true);
      const { state } = await begin(d, "work-chat", ["teams_chat"]);
      // Switched off between the consent and its callback: still refused.
      await setSourceOwnerOnly(e, "work-chat", false);
      expect(await code(finish(state))).toBe("source_not_owner_only");
      await setSourceOwnerOnly(e, "work-chat", true);
      const { account } = await finish((await begin(d, "work-chat", ["teams_chat"])).state);

      await expect(setSourceOwnerOnly(e, "work-chat", false)).rejects.toThrow(/own Teams.*disconnect/);
      // No sync state beside the page: a delete that stopped part-way leaves it so.
      const truth = { account: accountRef(account.account_label, "microsoft", refScope(account.config)), origin: "connector_detached" };
      await putPage(db.storage, { slug: "chat/day", title: "Day", markdown_body: "Lunch?", source_id: "work-chat", compiled_truth: truth });
      await disconnectAccount(d, account.id);
      await expect(setSourceOwnerOnly(e, "work-chat", false)).rejects.toThrow(/own Teams.*erase/);
      // From before the rule, open to others: no group reads it either.
      await e.query(`UPDATE sources SET owner_only = FALSE WHERE id = 'work-chat'`);
      await e.query(`INSERT INTO groups (id) VALUES ('sales')`);
      await groupReads(e, "sales", []);
      await expect(collect(e, "group-sales", ["work-chat"])).rejects.toThrow(/own Teams/);
      await e.query(`UPDATE pages SET deleted_at = now() WHERE source_id = 'work-chat'`);
      expect(await setSourceOwnerOnly(e, "work-chat", false)).toEqual({ source_id: "work-chat", owner_only: false });
    } finally { await db.close(); }
  });

  // Value: protects=an account connected before the rule can still be renewed where nobody else reads the brain;
  // fails_when=a one-person brain's Teams stops at its next Reconnect, or a team's goes on; why_new=the rule is new for
  // Teams; seam=none
  it("renews a Teams account in an open source only on a brain that serves one person", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: "work-chat", kind: "chat", pathPrefix: "chat/" });
      await collect(e, "personal", ["work-chat"]);
      await setSourceOwnerOnly(e, "work-chat", true);
      const d = deps(e, { calls: [], grantedScope: "Chat.Read User.Read openid email profile" });
      const { account } = await connect(d, "work-chat", ["teams_chat"]);
      await e.query(`UPDATE sources SET owner_only = FALSE WHERE id = 'work-chat'`);
      const renew = () => startConnect(d, {
        provider: "microsoft", sourceId: "work-chat", services: ["teams_chat"], principalRef: "admin:operator", session: { kind: "admin", id: SESSION }, redirectUri: REDIRECT, accountId: account.id,
      });
      const finish = (started: { authorizeUrl: string }) => completeConnect(d, {
        provider: "microsoft", state: new URL(started.authorizeUrl).searchParams.get("state")!, code: "M.C5-auth-code", session: { kind: "admin", id: SESSION },
      });
      expect((await finish(await renew())).reconnected).toBe(true);
      const pending = await renew();
      // Members a team edition's database already holds.
      await e.query(`INSERT INTO members (id) VALUES ('ann'), ('ben')`);
      expect(await code(finish(pending))).toBe("source_not_owner_only");
      expect(await code(renew())).toBe("source_not_owner_only");
    } finally { await db.close(); }
  });

  it("disconnects without calling Microsoft and drops the credential", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      const done = await connect(deps(e, { calls: [] }), "work-mail", ["outlook_mail"]);
      const world: MicrosoftWorld = { calls: [] };
      expect(await disconnectAccount(deps(e, world), done.account.id)).toEqual({ revoked: false, credentialKept: false });
      expect(world.calls).toEqual([]);
      expect(await readCredential(e, kek, done.account.id)).toBeNull();
      expect(await getAccount(e, done.account.id)).toMatchObject({ status: "revoked", enabled: false });
      expect(builtinProviders().get("microsoft")!.consentUrls).toEqual(["https://myapplications.microsoft.com", "https://account.microsoft.com/privacy/app-access"]);
    } finally { await db.close(); }
  });

  it("renews through the tenant's token endpoint and stores the rotated refresh token", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      await setOAuthClient(e, kek, "microsoft", "client-id-1", "secret-value", "organizations");
      const done = await connect(deps(e, { calls: [] }), "work-mail", ["outlook_mail"]);
      const world: MicrosoftWorld = { calls: [] };
      const source = await oauthTokenSource({
        engine: e, kek, providers: builtinProviders(), provider: "microsoft", accountId: done.account.id, fetch: microsoftFetch(world), env: ENV, secret: () => {},
      });
      expect(await source.refresh(MS_ACCESS_TOKEN)).toBe(MS_ROTATED_ACCESS_TOKEN);
      const call = world.calls.find((c) => c.body?.get("grant_type") === "refresh_token")!;
      expect(tokenTenant(call)).toBe("organizations");
      expect(call.body!.get("refresh_token")).toBe(MS_REFRESH_TOKEN);
      expect((await readCredential(e, kek, done.account.id))?.tokens).toMatchObject({
        access_token: MS_ROTATED_ACCESS_TOKEN, refresh_token: MS_ROTATED_REFRESH_TOKEN,
      });
    } finally { await db.close(); }
  });

  // Value: protects=a refresh token is sent only to the app that issued it; fails_when=an app swapped outside the
  // admin panel (an environment change) renews every account with the wrong app and holds the provider's syncs;
  // why_new=pin of the issuing OAuth client per account; seam=oauthTokenSource
  it("renews only with the app that issued the grant, and pins an account connected before the pin", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      const done = await connect(deps(e, { calls: [] }), "work-mail", ["outlook_mail"]);
      expect(done.account.config).toMatchObject({ oauth_client_id: ENV.MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID });
      // Another app takes over without the panel's reconnect step (the environment changed, or the row was written by hand).
      await setOAuthClient(e, kek, "microsoft", "client-id-2", "secret-value", null);
      const world: MicrosoftWorld = { calls: [] };
      const source = await oauthTokenSource({
        engine: e, kek, providers: builtinProviders(), provider: "microsoft", accountId: done.account.id, fetch: microsoftFetch(world), env: ENV, secret: () => {},
      });
      const err = await source.refresh(MS_ACCESS_TOKEN).then(() => null, (x: unknown) => x);
      expect(err).toBeInstanceOf(ReauthRequiredError);
      expect((err as Error).message).toMatch(/another OAuth app/);
      expect(world.calls.filter((c) => c.body?.get("grant_type") === "refresh_token")).toEqual([]);
      expect(await listClientHolds(e)).toEqual([]);

      // An account stored before the pin renews with the current app, and is pinned to it from then on.
      await e.query(`UPDATE connector_accounts SET config = config - 'oauth_client_id' WHERE id = $1`, [done.account.id]);
      const legacy = await oauthTokenSource({
        engine: e, kek, providers: builtinProviders(), provider: "microsoft", accountId: done.account.id, fetch: microsoftFetch(world), env: ENV, secret: () => {},
      });
      expect(await legacy.refresh(MS_ACCESS_TOKEN)).toBe(MS_ROTATED_ACCESS_TOKEN);
      expect((await getAccount(e, done.account.id))!.config).toMatchObject({ oauth_client_id: "client-id-2" });
    } finally { await db.close(); }
  });

  // Value: protects=a renewal by the old app never lands over a reconnect through the new one; fails_when=the
  // renewal write ignores the pin and the next renewal sends the old app's token to the new app; why_new=pin race
  it("does not store a renewal when a reconnect pinned the account to another app meanwhile", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      const done = await connect(deps(e, { calls: [] }), "work-mail", ["outlook_mail"]);
      const before = await readCredential(e, kek, done.account.id);
      const inner = microsoftFetch({ calls: [] });
      const racing: typeof inner = async (url, init) => {
        const answer = await inner(url, init);
        if (String(init?.body ?? "").includes("grant_type=refresh_token")) {
          await e.query(`UPDATE connector_accounts SET config = config || '{"oauth_client_id":"client-id-2"}'::jsonb WHERE id = $1`, [done.account.id]);
        }
        return answer;
      };
      const source = await oauthTokenSource({
        engine: e, kek, providers: builtinProviders(), provider: "microsoft", accountId: done.account.id, fetch: racing, env: ENV, secret: () => {},
      });
      const err = await source.refresh(MS_ACCESS_TOKEN).then(() => null, (x: unknown) => x);
      expect((err as Error).message).toMatch(/not stored/);
      expect(await readCredential(e, kek, done.account.id)).toEqual(before);
    } finally { await db.close(); }
  });

  it("turns an expired or interactive refresh into a reconnect that names the code", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await sources(e);
      const done = await connect(deps(e, { calls: [] }), "work-mail", ["outlook_mail"]);
      for (const [refreshError, expected] of [["refreshExpiredInactive", /invalid_grant.*700082/], ["refreshInteractionRequired", /interaction_required.*50076/], ["adminConsentRequired", /invalid_grant.*65001/]] as const) {
        const source = await oauthTokenSource({
          engine: e, kek, providers: builtinProviders(), provider: "microsoft", accountId: done.account.id,
          fetch: microsoftFetch({ calls: [], refreshError }), env: ENV, secret: () => {},
        });
        const err = await source.refresh(MS_ACCESS_TOKEN).then(() => null, (x: unknown) => x);
        expect(err).toBeInstanceOf(ReauthRequiredError);
        expect((err as Error).message).toMatch(expected);
        expect((err as Error).message).not.toContain("AADSTS");
      }
    } finally { await db.close(); }
  });
});

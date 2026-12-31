/**
 * The admin routes behind the Connections page: switching an account's sync,
 * disconnecting it only after its name is typed, previewing and deleting
 * everything it wrote only once it is disconnected, the deletions and items a
 * sync run held for the owner, and removing a bring-your-own OAuth client.
 * The list never carries a token or a client secret. Both engines; the
 * provider is played by a recorded fetch.
 */
import { describe, expect, it } from "bun:test";
import { collect } from "./helpers/collections.ts";
import { randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { fakeProvider, TEST_ACCESS_TOKEN, TEST_REFRESH_TOKEN, testProvider } from "./helpers/connector-test-provider.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { builtinProviders, ProviderRegistry } from "../src/core/connectors/providers.ts";
import { createAccount, getAccount, setAccountStatus, storeCredential, type ConnectorAccount } from "../src/core/connectors/accounts.ts";
import { getOAuthClient, setOAuthClient } from "../src/core/connectors/oauth-clients.ts";
import { accountRef, type CalendarEvent } from "../src/core/connectors/model.ts";
import { renderCalendarEvent } from "../src/core/connectors/render.ts";
import { MASS_DELETE, openNotice } from "../src/core/connectors/sync-store.ts";
import { recordAccountRun } from "../src/core/connectors/account-status.ts";
import { recordClientRejection } from "../src/core/connectors/client-holds.ts";
import { OAuthClientRejectedError } from "../src/core/connectors/types.ts";
import { handleAdminConnectors, type AdminConnectorDeps } from "../src/http/admin-connectors.ts";
import type { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";

const ORIGIN = "https://brain.example.test";
const OWNER = "owner@example.test";
const kek = kekFromBytes(randomBytes(32));
const ENV = { MEMRAIN_TEST_OAUTH_CLIENT_ID: "env-client", MEMRAIN_TEST_OAUTH_CLIENT_SECRET: "env-secret" };

function registry(): ProviderRegistry {
  const r = new ProviderRegistry();
  r.register(testProvider("test"));
  return r;
}

function deps(storage: Storage, extra: Partial<AdminConnectorDeps> = {}): AdminConnectorDeps {
  return {
    storage,
    publicUrl: ORIGIN,
    adminSessionId: () => "sess-1",
    status: () => ({ enabled: true, kekId: kek.id, reason: null }),
    kek: () => kek,
    providers: registry(),
    fetch: fakeProvider().fetch,
    env: ENV,
    ...extra,
  };
}

const post = (path: string, body: unknown = {}) =>
  new Request(`${ORIGIN}${path}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) });
const get = (path: string) => new Request(`${ORIGIN}${path}`);

/** What the page sends back about one kind of held deletions: the count and digest it was shown. */
async function shown(d: AdminConnectorDeps, id: string, kind: string): Promise<Record<string, unknown>> {
  const held = await (await call(get(`/admin/api/connectors/accounts/${id}/deletions`), d)).json() as Record<string, object>;
  return { kind, ...held[kind] };
}

async function call(req: Request, d: AdminConnectorDeps): Promise<Response> {
  const res = await handleAdminConnectors(req, new URL(req.url), d);
  if (!res) throw new Error(`route not handled: ${req.method} ${req.url}`);
  return res;
}

async function connected(engine: Engine): Promise<ConnectorAccount> {
  await registerSource(engine, { id: "inbox", kind: "mailbox", pathPrefix: "mail/" });
  await collect(engine, "personal", ["inbox"]);
  const account = await createAccount(engine, {
    sourceId: "inbox", provider: "test", services: ["mail"], principalRef: "admin:operator", accountLabel: OWNER,
  });
  await storeCredential(engine, kek, account, { access_token: TEST_ACCESS_TOKEN, refresh_token: TEST_REFRESH_TOKEN }, { scopes: ["mail.read"], expiresAt: null });
  return account;
}

/** A page the account's connector wrote, as the sync engine would. */
async function connectorPage(storage: Storage, slug: string): Promise<void> {
  await putPage(storage, {
    slug, type: "email", allowAdHocType: true, title: slug, markdown_body: `Body of ${slug}.`,
    compiled_truth: { origin: "connector", account: accountRef(OWNER, "test"), kind: "mail" },
    written_by: "connector-test", source_id: "inbox", outsideText: true,
  });
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`admin connection routes (${name})`, () => {
  // Value: protects=an existing source from the connect form's "add"; fails_when=a taken id is rewritten, a member's id
  // or an unknown kind is accepted, or the private choice is lost; why_new=sources were added only on the server; seam=none
  it("adds an empty source for an account to save into, and never touches one that exists", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "inbox", kind: "mailbox", pathPrefix: "mail/" });
      const add = async (body: unknown) => {
        const res = await call(post("/admin/api/connectors/sources", body), deps(db.storage));
        return { status: res.status, body: await res.json() };
      };
      const stored = async (id: string) => (await e.query(`SELECT kind, path_prefix, owner_only, collection_id FROM sources WHERE id = $1`, [id])).rows;

      expect(await add({ id: "work-mail", kind: "mailbox" })).toEqual({ status: 200, body: { ok: true, id: "work-mail", kind: "mailbox" } });
      expect(await stored("work-mail")).toEqual([{ kind: "mailbox", path_prefix: "connector:work-mail", owner_only: false, collection_id: null }]);
      expect((await add({ id: "my-days", kind: "calendar", owner_only: true })).status).toBe(200);
      expect((await stored("my-days"))[0]).toMatchObject({ owner_only: true });

      expect(await add({ id: "inbox", kind: "calendar" })).toMatchObject({ status: 409, body: { error: "source_exists" } });
      expect((await stored("inbox"))[0]).toMatchObject({ kind: "mailbox", path_prefix: "mail/" });
      for (const id of ["m-anna-mailbox", "Work Mail", "-x", "", "__memrain_no_source__", 5]) expect(await add({ id, kind: "mailbox" })).toMatchObject({ status: 400, body: { error: "invalid_source_id" } });
      expect(await add({ id: "code", kind: "code" })).toMatchObject({ status: 400, body: { error: "invalid_kind" } });
      expect((await e.query(`SELECT detail->>'source_id' AS id FROM connector_audit WHERE action = 'source_added' ORDER BY id`)).rows).toEqual([{ id: "my-days" }, { id: "work-mail" }]);
    } finally {
      await db.close();
    }
  });

  it("list each account's held items, held deletions, open notices and credential scopes, with no secret", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await connected(e);
      await setOAuthClient(e, kek, "test", "byo-id", "byo-secret-value");
      await e.query(
        `INSERT INTO connector_items (account_id, external_id, page_slug, fail_count, held_reason, proof_state) VALUES
           ($1, 'a', 'mail/a', 3, 'item_error', NULL), ($1, 'b', 'mail/b', 0, $2, 'access_lost'), ($1, 'c', 'mail/c', 0, 'retention_held', NULL),
           ($1, 'd', 'mail/d', 0, $2, NULL)`,
        [account.id, MASS_DELETE],
      );
      await openNotice(e, account.id, "mass_delete_held", "run deletes 2 of 3 items");

      const res = await call(get("/admin/api/connectors"), deps(db.storage));
      expect(res.status).toBe(200);
      const text = await res.text();
      for (const secret of [TEST_ACCESS_TOKEN, TEST_REFRESH_TOKEN, "byo-secret-value", "env-secret"]) expect(text).not.toContain(secret);
      const body = JSON.parse(text) as {
        providers: Array<{
          id: string; services: string[]; service_kinds: Record<string, string[]>; auth: string; callback_uri: string | null;
          tenant_default: string | null; can_revoke: boolean; consent_urls: string[]; client_rejected: unknown;
        }>;
        sources: Array<{ id: string; kind: string; owner_only: boolean; collection_id: string | null }>;
        accounts: Array<ConnectorAccount & { held_items: number; held_deletes: number; notices: Array<{ kind: string; detail: string }>; credential: { scopes: string[] } | null }>;
      };
      expect(body.providers).toEqual([{
        id: "test", services: ["mail", "calendar"], service_kinds: { mail: ["mailbox"], calendar: ["calendar"] }, auth: "oauth",
        callback_uri: `${ORIGIN}/admin/connectors/callback/test`, tenant_default: null, can_revoke: true, consent_urls: [], client_rejected: null,
      }]);
      expect(body.sources).toContainEqual({ id: "inbox", kind: "mailbox", owner_only: false, collection_id: "personal" });
      expect(body.accounts).toHaveLength(1);
      expect(body.accounts[0]).toMatchObject({
        id: account.id, account_label: OWNER, held_items: 1, held_deletes: 2,
        notices: [{ kind: "mass_delete_held", detail: "run deletes 2 of 3 items" }],
        credential: { scopes: ["mail.read"] }, held_ask: null,
      });
      // The reason of a held item is not shown, only what a person has to do about one.
      const ask = "Another page is saved at “docs/plan/part-002”, where a part of this document belongs. Copy what you need from that page to another one and delete it, then try this document again.";
      await e.query(`UPDATE connector_items SET last_error = 'upstream said 503' WHERE external_id = 'a'`);
      await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug, fail_count, held_reason, last_error) VALUES ($1, 'z', 'mail/z', 3, 'item_error', $2)`, [account.id, ask]);
      const again = await (await call(get("/admin/api/connectors"), deps(db.storage))).json() as { accounts: Array<{ held_items: number; held_ask: string | null }> };
      expect(again.accounts[0]).toMatchObject({ held_items: 2, held_ask: ask });
      expect(JSON.stringify(again)).not.toContain("upstream said");
    } finally { await db.close(); }
  });

  it("counts the accounts that wait for the owner across every page, and lists only them on request", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "inbox", kind: "mailbox", pathPrefix: "mail/" });
      const add = (n: number) => createAccount(e, { sourceId: "inbox", provider: "test", services: ["mail"], principalRef: "admin:operator", accountLabel: `user${n}@example.test` });
      const accounts: ConnectorAccount[] = [];
      for (let i = 0; i < 6; i++) accounts.push(await add(i));
      await setAccountStatus(e, accounts[3]!.id, "needs_reconnect", "refused");
      await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug, fail_count, held_reason) VALUES ($1, 'a', 'mail/a', 3, 'item_error')`, [accounts[4]!.id]);
      // A folder change waits for a yes; an item the next syncs ask the provider about waits for nobody.
      await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug, held_reason, scope_revision) VALUES ($1, 'b', 'mail/b', $3, 1), ($2, 'c', 'mail/c', $3, NULL)`,
        [accounts[0]!.id, accounts[1]!.id, MASS_DELETE]);
      // Its sync is on and has failed, with no clean run ever.
      await e.query(`UPDATE connector_accounts SET enabled = TRUE WHERE id = $1`, [accounts[5]!.id]);
      await recordAccountRun(e, accounts[5]!.id, {
        account_id: accounts[5]!.id, source_id: "inbox", status: "partial", stop_reason: "fetch_failed", streams: [], error_class: "server_error",
        http_status: 500, error: "list failed",
        counts: { items: 0, pages_written: 0, pages_unchanged: 0, duplicates: 0, items_failed: 0, items_held: 0, items_skipped: 0, items_skipped_held: 0,
          deletions_seen: 0, deletions_applied: 0, deletions_held: 0, retention_deleted: 0, mirror_failures: 0 },
      });
      type List = { accounts: Array<{ id: string }>; next_cursor: string | null; attention_total: number };
      const first = await (await call(get("/admin/api/connectors?limit=2"), deps(db.storage))).json() as List;
      expect(first.accounts).toHaveLength(2);
      expect(first.next_cursor).toBeString();
      expect(first.attention_total).toBe(4);
      const view = await (await call(get("/admin/api/connectors?limit=2&attention=1"), deps(db.storage))).json() as List;
      expect(view.accounts).toHaveLength(2);
      const rest = await (await call(get(`/admin/api/connectors?limit=2&attention=1&cursor=${view.next_cursor}`), deps(db.storage))).json() as List;
      // Accounts made in one millisecond come in id order, so the two pages are compared as a set.
      expect([...view.accounts, ...rest.accounts].map((a) => a.id).sort()).toEqual([accounts[0]!.id, accounts[3]!.id, accounts[4]!.id, accounts[5]!.id].sort());
      expect(rest.next_cursor).toBeNull();
    } finally { await db.close(); }
  });

  it("reaches the 230th account that waits, and counts them once a visit, not for each page or keystroke", async () => {
    // Value: protects=every waiting account can be reached and the list stays cheap with hundreds of accounts; fails_when=the
    // view is cut at a fixed length, the count is missing on the first read, or a page or a search counts again;
    // why_new=the test above has three waiting accounts; seam=none
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "inbox", kind: "mailbox", pathPrefix: "mail/" });
      await e.query(`INSERT INTO connector_accounts (id, source_id, provider, services, principal_ref, account_label, status, created_at)
        SELECT gen_random_uuid(), 'inbox', 'test', '{mail}', 'admin:operator', 'user' || i || '@example.test',
               CASE WHEN i <= 230 THEN 'needs_reconnect' ELSE 'active' END, now() + i * interval '1 second'
          FROM generate_series(1, 260) i`);
      type List = { accounts: Array<{ account_label: string }>; next_cursor: string | null; attention_total?: number };
      const read = async (query: string) => await (await call(get(`/admin/api/connectors?${query}`), deps(db.storage))).json() as List;
      const seen: string[] = [];
      let next: string | null = "";
      for (let n = 0; next !== null && n < 10; n++) {
        const page: List = await read(`limit=100&attention=1${next === "" ? "" : `&cursor=${next}`}`);
        expect(page.attention_total).toBe(next === "" ? 230 : undefined);
        seen.push(...page.accounts.map((a) => a.account_label));
        next = page.next_cursor;
      }
      expect(seen).toEqual(Array.from({ length: 230 }, (_, i) => `user${i + 1}@example.test`));
      expect((await read("limit=100")).attention_total).toBe(230);
      expect((await read("limit=100&q=user25")).attention_total).toBeUndefined();
    } finally { await db.close(); }
  });

  it("list each account's last run, whether it waits on a reconnect, and when a Google Testing-mode grant ends", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "cal", kind: "calendar", pathPrefix: "calendar/" });
      await collect(e, "personal", ["cal"]);
      const google = await createAccount(e, { sourceId: "cal", provider: "google", services: ["calendar"], principalRef: "admin:operator", accountLabel: OWNER });
      await storeCredential(e, kek, google, { access_token: TEST_ACCESS_TOKEN, refresh_token: TEST_REFRESH_TOKEN }, { scopes: ["calendar.readonly"], expiresAt: null });
      await recordAccountRun(e, google.id, {
        account_id: google.id, source_id: "cal", status: "partial", stop_reason: "fetch_failed", streams: [], error_class: "rate_limited",
        http_status: 429, error: "calendar list failed: rate_limited",
        counts: { items: 4, pages_written: 1, pages_unchanged: 3, duplicates: 0, items_failed: 0, items_held: 0, items_skipped: 0, items_skipped_held: 0,
          deletions_seen: 0, deletions_applied: 0, deletions_held: 0, retention_deleted: 0, mirror_failures: 0 },
      });

      const body = await (await call(get("/admin/api/connectors"), deps(db.storage))).json() as {
        accounts: Array<Record<string, unknown> & { credential: { granted_at: string } | null; grant_expiry: { expires_at: string } | null }>;
      };
      const row = body.accounts[0]!;
      expect(row).toMatchObject({
        id: google.id, needs_reconnect: false,
        last_run: { status: "partial", stop_reason: "fetch_failed", http_status: 429, items: 4 },
        grant_expiry: { state: "upcoming", days: 7 },
      });
      expect(Date.parse(row.grant_expiry!.expires_at) - Date.parse(row.credential!.granted_at)).toBe(7 * 86_400_000);
    } finally { await db.close(); }
  });

  it("name the callback address to register in a bring-your-own app, and none without a usable public URL", async () => {
    const db = await open();
    try {
      type Listed = { providers: Array<{ id: string; callback_uri: string | null }> };
      const listed = async (d: AdminConnectorDeps) => ((await (await call(get("/admin/api/connectors"), d)).json()) as Listed).providers[0]!.callback_uri;
      expect(await listed(deps(db.storage))).toBe(`${ORIGIN}/admin/connectors/callback/test`);
      expect(await listed(deps(db.storage, { publicUrl: undefined }))).toBeNull();
      expect(await listed(deps(db.storage, { publicUrl: "http://brain.example.test" }))).toBeNull();
    } finally { await db.close(); }
  });

  it("switch an account's sync on and off, and say when the account is unknown", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await connected(e);
      const on = await call(post(`/admin/api/connectors/accounts/${account.id}/enable`), deps(db.storage));
      expect(await on.json()).toEqual({ ok: true, enabled: true });
      expect((await getAccount(e, account.id))!.enabled).toBe(true);
      const off = await call(post(`/admin/api/connectors/accounts/${account.id}/disable`), deps(db.storage));
      expect(await off.json()).toEqual({ ok: true, enabled: false });
      expect((await getAccount(e, account.id))!.enabled).toBe(false);

      const missing = await call(post("/admin/api/connectors/accounts/00000000-0000-4000-8000-00000000000a/enable"), deps(db.storage));
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: "account_not_found" });
      const malformed = await call(post("/admin/api/connectors/accounts/not-a-uuid/enable"), deps(db.storage));
      expect(malformed.status).toBe(400);
    } finally { await db.close(); }
  });

  it("refuse a disconnect whose typed name does not match, and change nothing", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await connected(e);
      const fake = fakeProvider();
      for (const confirm of [undefined, "", "someone@example.test", ` ${OWNER.toUpperCase()} `]) {
        const res = await call(post(`/admin/api/connectors/accounts/${account.id}/disconnect`, { confirm_label: confirm }), deps(db.storage, { fetch: fake.fetch }));
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "confirm_mismatch" });
      }
      expect(fake.calls).toEqual([]);
      expect((await getAccount(e, account.id))!.status).toBe("active");
    } finally { await db.close(); }
  });

  it("disconnect keeps the pages, revokes the token upstream and drops the credential", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await connected(e);
      await connectorPage(db.storage, "mail/2026-11/kept");
      const fake = fakeProvider();
      const res = await call(post(`/admin/api/connectors/accounts/${account.id}/disconnect`, { confirm_label: ` ${OWNER} ` }), deps(db.storage, { fetch: fake.fetch }));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true, revoked: true, credential_kept: false });
      expect(fake.calls.map((c) => c.url)).toEqual(["https://auth.provider.test/revoke"]);
      expect(await getAccount(e, account.id)).toMatchObject({ status: "revoked", enabled: false });
      expect((await e.query("SELECT 1 FROM connector_credentials WHERE account_id = $1", [account.id])).rows).toHaveLength(0);
      expect((await e.query("SELECT 1 FROM pages WHERE slug = 'mail/2026-11/kept'")).rows).toHaveLength(1);
    } finally { await db.close(); }
  });

  it("needs the connector key to disconnect, since the revoke opens the credential", async () => {
    const db = await open();
    try {
      const account = await connected(db.storage.engine());
      const off = deps(db.storage, { status: () => ({ enabled: false, kekId: null, reason: "no connector key" }), kek: () => null });
      const res = await call(post(`/admin/api/connectors/accounts/${account.id}/disconnect`, { confirm_label: OWNER }), off);
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "connectors_disabled", reason: "no connector key" });
      expect((await getAccount(db.storage.engine(), account.id))!.status).toBe("active");
    } finally { await db.close(); }
  });

  it("delete everything only after a disconnect, a preview and the typed name, and exactly what was previewed", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await connected(e);
      await connectorPage(db.storage, "mail/2026-11/one");
      await connectorPage(db.storage, "mail/2026-11/two");
      await putPage(db.storage, { slug: "mail/notes/mine", markdown_body: "The owner's own note.", source_id: "inbox" });
      const d = deps(db.storage);

      const preview = await call(get(`/admin/api/connectors/accounts/${account.id}/preview`), d);
      const counts = await preview.json() as { pages: number; plan_hash: string };
      expect(counts.pages).toBe(2);
      expect(counts.plan_hash).toMatch(/^[0-9a-f]{16}$/);

      const live = await call(post(`/admin/api/connectors/accounts/${account.id}/delete-data`, { confirm_label: OWNER, plan_hash: counts.plan_hash }), d);
      expect(live.status).toBe(409);
      expect(await live.json()).toMatchObject({ error: "still_connected" });

      await call(post(`/admin/api/connectors/accounts/${account.id}/disconnect`, { confirm_label: OWNER }), d);
      const wrongName = await call(post(`/admin/api/connectors/accounts/${account.id}/delete-data`, { confirm_label: "nope", plan_hash: counts.plan_hash }), d);
      expect(wrongName.status).toBe(400);

      await connectorPage(db.storage, "mail/2026-11/three");
      const stale = await call(post(`/admin/api/connectors/accounts/${account.id}/delete-data`, { confirm_label: OWNER, plan_hash: counts.plan_hash }), d);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: "conflict" });
      expect((await e.query("SELECT count(*)::int AS n FROM pages WHERE source_id = 'inbox'")).rows[0]).toEqual({ n: 4 });

      const again = await (await call(get(`/admin/api/connectors/accounts/${account.id}/preview`), d)).json() as { pages: number; plan_hash: string };
      expect(again.pages).toBe(3);
      const done = await call(post(`/admin/api/connectors/accounts/${account.id}/delete-data`, { confirm_label: OWNER, plan_hash: again.plan_hash }), d);
      expect(await done.json()).toEqual({ ok: true, deleted: 3, changed: 0 });
      const left = (await e.query<{ slug: string }>("SELECT slug FROM pages WHERE source_id = 'inbox'")).rows.map((r) => r.slug);
      expect(left).toEqual(["mail/notes/mine"]);
    } finally { await db.close(); }
  });

  it("refuse to preview or delete while another account in the source owns pages under the same name", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await connected(e);
      // Same mailbox through another provider, and the same address in other case: page ownership cannot tell them apart.
      for (const [provider, label] of [["test_other", OWNER], ["test", OWNER.toUpperCase()]] as const) {
        const twin = await createAccount(e, { sourceId: "inbox", provider, services: ["mail"], principalRef: "admin:operator", accountLabel: label });
        await connectorPage(db.storage, "mail/2026-11/shared");
        const d = deps(db.storage);
        await call(post(`/admin/api/connectors/accounts/${account.id}/disconnect`, { confirm_label: OWNER }), d);

        const preview = await call(get(`/admin/api/connectors/accounts/${account.id}/preview`), d);
        expect(preview.status).toBe(409);
        expect(await preview.json()).toMatchObject({ error: "shared_owner" });
        const del = await call(post(`/admin/api/connectors/accounts/${account.id}/delete-data`, { confirm_label: OWNER, plan_hash: "0123456789abcdef" }), d);
        expect(del.status).toBe(409);
        expect(await del.json()).toMatchObject({ error: "shared_owner" });
        expect((await e.query("SELECT 1 FROM pages WHERE slug = 'mail/2026-11/shared'")).rows).toHaveLength(1);
        await e.query("DELETE FROM connector_accounts WHERE id = $1", [twin.id]);
      }
    } finally { await db.close(); }
  });

  it("keep a Google and an Outlook copy of one event on separate pages, and delete one account's without touching the other's", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "cal", kind: "calendar", pathPrefix: "calendar/" });
      await collect(e, "personal", ["cal"]);
      const event: CalendarEvent = {
        id: "evt-1", iCalUID: "uid-77@example.net", title: "Design review", description: null, location: null,
        start: "2026-11-12T10:00:00.000Z", end: "2026-11-12T11:00:00.000Z", allDay: false, status: "confirmed",
        organizer: { name: null, email: "bob@example.net" }, attendees: [], recurrence: null,
      };
      const accounts: ConnectorAccount[] = [];
      const slugs: string[] = [];
      // One address, both providers, one source: the shape an owner gets by reusing the Google source for Outlook.
      for (const [provider, service] of [["google", "google_calendar"], ["microsoft", "outlook_calendar"]] as const) {
        const account = await createAccount(e, { sourceId: "cal", provider, services: [service], principalRef: "admin:operator", accountLabel: OWNER });
        await setAccountStatus(e, account.id, "revoked");
        const page = renderCalendarEvent({ service, accountLabel: OWNER }, event);
        await putPage(db.storage, {
          slug: page.slug, type: page.type, allowAdHocType: true, title: page.title, markdown_body: page.body,
          compiled_truth: page.truth, written_by: `connector-${provider}`, source_id: "cal", outsideText: true,
        });
        accounts.push(account);
        slugs.push(page.slug);
      }
      expect(slugs[1]).not.toBe(slugs[0]);
      expect((await e.query("SELECT count(*)::int AS n FROM pages WHERE source_id = 'cal'")).rows[0]).toEqual({ n: 2 });

      const [google, outlook] = accounts as [ConnectorAccount, ConnectorAccount];
      const d = deps(db.storage);
      const googlePreview = await call(get(`/admin/api/connectors/accounts/${google.id}/preview`), d);
      expect(googlePreview.status).toBe(200);
      expect(await googlePreview.json()).toMatchObject({ pages: 1 });
      const preview = await call(get(`/admin/api/connectors/accounts/${outlook.id}/preview`), d);
      expect(preview.status).toBe(200);
      const plan = await preview.json() as { pages: number; plan_hash: string };
      expect(plan.pages).toBe(1);
      const done = await call(post(`/admin/api/connectors/accounts/${outlook.id}/delete-data`, { confirm_label: OWNER, plan_hash: plan.plan_hash }), d);
      expect(await done.json()).toEqual({ ok: true, deleted: 1, changed: 0 });
      const left = (await e.query<{ slug: string }>("SELECT slug FROM pages WHERE source_id = 'cal' AND deleted_at IS NULL")).rows.map((r) => r.slug);
      expect(left).toEqual([slugs[0]!]);
    } finally { await db.close(); }
  });

  it("forget the account's sync state with its data, so a reconnect starts over instead of skipping what was deleted", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await connected(e);
      await connectorPage(db.storage, "mail/2026-11/one");
      await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug, external_version) VALUES ($1, 'one', 'mail/2026-11/one', 'v1')`, [account.id]);
      await e.query(`INSERT INTO connector_cursors (account_id, stream, cursor) VALUES ($1, 'mail', 'history-42')`, [account.id]);
      const d = deps(db.storage);
      await call(post(`/admin/api/connectors/accounts/${account.id}/disconnect`, { confirm_label: OWNER }), d);
      const { plan_hash } = await (await call(get(`/admin/api/connectors/accounts/${account.id}/preview`), d)).json() as { plan_hash: string };
      const done = await call(post(`/admin/api/connectors/accounts/${account.id}/delete-data`, { confirm_label: OWNER, plan_hash }), d);
      expect(done.status).toBe(200);
      expect((await e.query("SELECT 1 FROM connector_items WHERE account_id = $1", [account.id])).rows).toHaveLength(0);
      expect((await e.query("SELECT 1 FROM connector_cursors WHERE account_id = $1", [account.id])).rows).toHaveLength(0);
      expect(await getAccount(e, account.id)).toMatchObject({ status: "revoked" });
    } finally { await db.close(); }
  });

  it("leave a failed delete-all retryable: sync state never outlives the pages it would block a retry for", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await connected(e);
      await connectorPage(db.storage, "mail/2026-11/one");
      await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug, external_version) VALUES ($1, 'one', 'mail/2026-11/one', 'v1')`, [account.id]);
      await e.query(`INSERT INTO connector_cursors (account_id, stream, cursor) VALUES ($1, 'mail', 'history-42')`, [account.id]);
      await openNotice(e, account.id, "mass_delete_held", "held");
      const d = deps(db.storage);
      await call(post(`/admin/api/connectors/accounts/${account.id}/disconnect`, { confirm_label: OWNER }), d);
      const preview = async (dd: AdminConnectorDeps) =>
        await (await call(get(`/admin/api/connectors/accounts/${account.id}/preview`), dd)).json() as { pages: number; plan_hash: string };
      const syncState = async () => Number((await e.query<{ n: number }>(
        `SELECT (SELECT count(*) FROM connector_items WHERE account_id = $1) + (SELECT count(*) FROM connector_cursors WHERE account_id = $1)
              + (SELECT count(*) FROM connector_notices WHERE account_id = $1) AS n`, [account.id])).rows[0]!.n);

      // Clearing the sync state fails once.
      let failOnce = true;
      const failing = new Proxy(e, {
        get(target, prop, receiver) {
          if (prop === "transaction") {
            return async <T>(fn: (tx: Engine) => Promise<T>) => target.transaction(async (tx) => fn(new Proxy(tx, {
              get(t, p2, r2) {
                if (p2 !== "query") return Reflect.get(t, p2, r2);
                return async (sql: string, params?: unknown[]) => {
                  if (failOnce && sql.includes("DELETE FROM connector_cursors")) {
                    failOnce = false;
                    throw new Error("connection reset");
                  }
                  return t.query(sql, params);
                };
              },
            })));
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const flaky = { ...d, storage: new Proxy(db.storage, { get: (t, p2, r2) => (p2 === "engine" ? () => failing : Reflect.get(t, p2, r2)) }) };
      const first = await call(post(`/admin/api/connectors/accounts/${account.id}/delete-data`, { confirm_label: OWNER, plan_hash: (await preview(d)).plan_hash }), flaky);
      expect(first.status).toBe(500);
      expect(await first.json()).toMatchObject({ error: "delete_incomplete" });
      // What is left can still be previewed and deleted: either pages remain, or nothing does at all.
      const left = await preview(d);
      if (left.pages === 0) expect(await syncState()).toBe(0);

      const retry = await call(post(`/admin/api/connectors/accounts/${account.id}/delete-data`, { confirm_label: OWNER, plan_hash: left.plan_hash }), d);
      expect(retry.status).toBe(200);
      expect((await preview(d)).pages).toBe(0);
      expect(await syncState()).toBe(0);
    } finally { await db.close(); }
  });

  it("refuse to switch sync on for a disconnected account, while switching it off still works", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await connected(e);
      const d = deps(db.storage);
      await call(post(`/admin/api/connectors/accounts/${account.id}/disconnect`, { confirm_label: OWNER }), d);
      const on = await call(post(`/admin/api/connectors/accounts/${account.id}/enable`), d);
      expect(on.status).toBe(409);
      expect(await on.json()).toMatchObject({ error: "not_connected" });
      expect((await getAccount(e, account.id))!.enabled).toBe(false);
      const off = await call(post(`/admin/api/connectors/accounts/${account.id}/disable`), d);
      expect(off.status).toBe(200);
    } finally { await db.close(); }
  });

  it("confirm or keep the deletions a sync run held, and retry held items", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await connected(e);
      await e.query(
        `INSERT INTO connector_items (account_id, external_id, page_slug, fail_count, held_reason, deleted_upstream_at) VALUES
           ($1, 'a', 'mail/a', 0, $2, NOW()), ($1, 'b', 'mail/b', 0, $2, NOW()), ($1, 'c', 'mail/c', 4, 'item_error', NULL)`,
        [account.id, MASS_DELETE],
      );
      await openNotice(e, account.id, "mass_delete_held", "held");
      const d = deps(db.storage);

      const confirmed = await call(post(`/admin/api/connectors/accounts/${account.id}/deletions/confirm`, await shown(d, account.id, "checking")), d);
      expect(await confirmed.json()).toEqual({ ok: true, confirmed: 2 });
      const states = (await e.query<{ held_reason: string | null }>(
        "SELECT held_reason FROM connector_items WHERE account_id = $1 ORDER BY external_id", [account.id])).rows.map((r) => r.held_reason);
      expect(states).toEqual(["delete_confirmed", "delete_confirmed", "item_error"]);
      expect((await e.query("SELECT 1 FROM connector_notices WHERE account_id = $1 AND resolved_at IS NULL", [account.id])).rows).toHaveLength(0);

      await e.query(`UPDATE connector_items SET held_reason = $2 WHERE account_id = $1 AND external_id = 'a'`, [account.id, MASS_DELETE]);
      const kept = await call(post(`/admin/api/connectors/accounts/${account.id}/deletions/reject`, await shown(d, account.id, "checking")), d);
      expect(await kept.json()).toEqual({ ok: true, kept: 1 });

      const retried = await call(post(`/admin/api/connectors/accounts/${account.id}/retry-held`), d);
      expect(await retried.json()).toEqual({ ok: true, retried: 1 });
    } finally { await db.close(); }
  });

  it("list only the held deletions that wait for a person, and confirm or keep those past the age limit on their own", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const account = await connected(e);
      await e.query(
        `INSERT INTO connector_items (account_id, external_id, page_slug, held_reason, deleted_upstream_at) VALUES
           ($1, 'a', 'mail/a', $2, NOW()), ($1, 'b', 'mail/b', 'retention_held', NULL), ($1, 'c', 'mail/c', 'retention_held', NULL)`,
        [account.id, MASS_DELETE],
      );
      await openNotice(e, account.id, "mass_delete_held", "held");
      const d = deps(db.storage);
      const listed = await (await call(get("/admin/api/connectors"), d)).json() as { accounts: Array<{ held_deletes: number }> };
      // The item gone at the provider is being checked: nobody has to answer for it.
      expect(listed.accounts[0]!.held_deletes).toBe(2);

      expect(await (await call(post(`/admin/api/connectors/accounts/${account.id}/deletions/confirm`, await shown(d, account.id, "aged")), d)).json()).toEqual({ ok: true, confirmed: 2 });
      const states = async () => (await e.query<{ held_reason: string | null }>(
        "SELECT held_reason FROM connector_items WHERE account_id = $1 ORDER BY external_id", [account.id])).rows.map((r) => r.held_reason);
      expect(await states()).toEqual([MASS_DELETE, "retention_confirmed", "retention_confirmed"]);

      await e.query(`UPDATE connector_items SET held_reason = 'retention_held' WHERE account_id = $1 AND external_id = 'b'`, [account.id]);
      expect(await (await call(post(`/admin/api/connectors/accounts/${account.id}/deletions/reject`, await shown(d, account.id, "aged")), d)).json()).toEqual({ ok: true, kept: 1 });
      // A kept retention deletion stays on record, so the next sweep does not ask again.
      expect(await states()).toEqual([MASS_DELETE, "retention_kept", "retention_confirmed"]);
    } finally { await db.close(); }
  });

  it("rotate an app's secret silently, but replace an app its connected accounts renew with only on confirmation", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "inbox", kind: "mailbox", pathPrefix: "mail/" });
      await collect(e, "personal", ["inbox"]);
      const d = deps(db.storage, { providers: builtinProviders() });
      const save = (provider: string, body: Record<string, unknown>) => call(post(`/admin/api/connectors/${provider}/client`, body), d);
      // Google and Microsoft share this code path; both strand their accounts the same way.
      for (const [provider, service] of [["google", "gmail"], ["microsoft", "outlook_mail"]] as const) {
        // No account yet: any app may replace any other.
        expect((await save(provider, { client_id: "app-a", client_secret: "secret-1" })).status).toBe(200);
        expect((await save(provider, { client_id: "app-b", client_secret: "secret-1" })).status).toBe(200);
        expect((await save(provider, { client_id: "app-a", client_secret: "secret-1" })).status).toBe(200);

        const account = await createAccount(e, { sourceId: "inbox", provider, services: [service], principalRef: "admin:operator", accountLabel: OWNER });
        // A new secret for the same app keeps every account working.
        expect((await save(provider, { client_id: "app-a", client_secret: "secret-2" })).status).toBe(200);
        expect((await getOAuthClient(e, kek, provider))!.clientSecret).toBe("secret-2");

        const refused = await save(provider, { client_id: "app-c", client_secret: "secret-3" });
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ error: "client_replace_requires_confirm", accounts: 1 });
        expect(await getOAuthClient(e, kek, provider)).toMatchObject({ clientId: "app-a", clientSecret: "secret-2" });
        expect((await save(provider, { client_id: "app-c", client_secret: "secret-3", confirm_replace: "yes" })).status).toBe(409);

        const replaced = await save(provider, { client_id: "app-c", client_secret: "secret-3", confirm_replace: true });
        expect(replaced.status).toBe(200);
        expect(await getOAuthClient(e, kek, provider)).toMatchObject({ clientId: "app-c", clientSecret: "secret-3" });
        // The account cannot renew with the new app: it waits on a reconnect now, not once its access token expires.
        expect(await getAccount(e, account.id)).toMatchObject({ status: "needs_reconnect" });
        expect((await e.query("SELECT kind FROM connector_notices WHERE account_id = $1 AND resolved_at IS NULL", [account.id])).rows)
          .toEqual([{ kind: "needs_reconnect" }]);

        // A disconnected account renews nothing: no confirmation for it.
        await setAccountStatus(e, account.id, "revoked");
        expect((await save(provider, { client_id: "app-d", client_secret: "secret-4" })).status).toBe(200);
      }
    } finally { await db.close(); }
  });

  it("ask before another tenant cuts accounts off the app they renew with, and park them once it is confirmed", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "inbox", kind: "mailbox", pathPrefix: "mail/" });
      await collect(e, "personal", ["inbox"]);
      const d = deps(db.storage, { providers: builtinProviders() });
      const save = (body: Record<string, unknown>) => call(post("/admin/api/connectors/microsoft/client", body), d);
      expect((await save({ client_id: "app-a", client_secret: "secret-1", tenant: "common" })).status).toBe(200);
      const account = await createAccount(e, { sourceId: "inbox", provider: "microsoft", services: ["outlook_mail"], principalRef: "admin:operator", accountLabel: OWNER });

      // The provider's default tenant is common, so naming it or leaving it out is the same app: a rotation.
      expect((await save({ client_id: "app-a", client_secret: "secret-2" })).status).toBe(200);
      expect((await save({ client_id: "app-a", client_secret: "secret-3", tenant: "Common" })).status).toBe(200);

      // organizations shuts personal accounts out, consumers work accounts, a directory every other organization.
      for (const tenant of ["organizations", "consumers", "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", "contoso.onmicrosoft.com"]) {
        const refused = await save({ client_id: "app-a", client_secret: "secret-3", tenant });
        expect(refused.status).toBe(409);
        expect(await refused.json()).toMatchObject({ error: "client_replace_requires_confirm", change: "tenant", accounts: 1, tenant_from: "common", tenant_to: tenant.toLowerCase() });
        expect(await getOAuthClient(e, kek, "microsoft")).toMatchObject({ clientId: "app-a", clientSecret: "secret-3", tenant: "common" });
        expect(await getAccount(e, account.id)).toMatchObject({ status: "active" });
      }

      const changed = await save({ client_id: "app-a", client_secret: "secret-3", tenant: "organizations", confirm_replace: true });
      expect(changed.status).toBe(200);
      expect(await getOAuthClient(e, kek, "microsoft")).toMatchObject({ clientId: "app-a", tenant: "organizations" });
      expect(await getAccount(e, account.id)).toMatchObject({ status: "needs_reconnect" });
      expect((await e.query("SELECT kind FROM connector_notices WHERE account_id = $1 AND resolved_at IS NULL", [account.id])).rows)
        .toEqual([{ kind: "needs_reconnect" }]);
    } finally { await db.close(); }
  });

  // Value: protects=the end date saved with the app, changed without the secret and cleared by a new secret; fails_when=a
  // past, malformed or missing date is stored, or a provider whose secrets do not end takes one; why_new=new field; seam=none
  it("keep the day a Microsoft secret ends, and take it for no provider whose secrets do not end", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      const d = deps(db.storage, { providers: builtinProviders() });
      const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
      const save = (body: Record<string, unknown>, provider = "microsoft") =>
        call(post(`/admin/api/connectors/${provider}/client`, { client_id: "app-a", client_secret: "secret-1", ...body }), d);
      const setEnds = (body: Record<string, unknown>, provider = "microsoft") => call(post(`/admin/api/connectors/${provider}/client/secret-ends`, body), d);
      const view = async () => await (await call(get("/admin/api/connectors"), d)).json() as {
        providers: Array<{ id: string; client_secret_ends?: boolean }>; clients: Array<{ provider: string; secret_ends_on: string | null }>;
      };

      expect((await setEnds({ secret_ends_on: day(100) })).status).toBe(404);
      expect((await save({ secret_ends_on: day(100) })).status).toBe(200);
      const seen = await view();
      expect(seen.providers.filter((p) => p.client_secret_ends).map((p) => p.id)).toEqual(["microsoft"]);
      expect(seen.clients).toMatchObject([{ provider: "microsoft", secret_ends_on: day(100) }]);

      expect(await (await setEnds({ secret_ends_on: day(200) })).json()).toEqual({ ok: true, secret_ends_on: day(200) });
      for (const bad of [day(-2), "2030-02-30", "16.11.2030", 20301116]) {
        expect(await (await setEnds({ secret_ends_on: bad })).json()).toEqual({ error: "invalid_secret_ends_on" });
        expect(await (await save({ secret_ends_on: bad })).json()).toEqual({ error: "invalid_secret_ends_on" });
      }
      expect((await setEnds({})).status).toBe(400);
      expect((await view()).clients).toMatchObject([{ secret_ends_on: day(200) }]);
      expect(await getOAuthClient(e, kek, "microsoft")).toMatchObject({ clientSecret: "secret-1" });
      expect((await setEnds({ secret_ends_on: null })).status).toBe(200);
      expect((await view()).clients).toMatchObject([{ secret_ends_on: null }]);
      await setEnds({ secret_ends_on: day(200) });
      expect((await save({ client_secret: "secret-2" })).status).toBe(200);
      expect((await view()).clients).toMatchObject([{ secret_ends_on: null }]);

      for (const provider of ["google", "slack"]) {
        expect(await (await save({ secret_ends_on: day(100) }, provider)).json()).toEqual({ error: "secret_ends_unsupported" });
        expect(await (await setEnds({ secret_ends_on: day(100) }, provider)).json()).toEqual({ error: "secret_ends_unsupported" });
      }
    } finally { await db.close(); }
  });

  it("ask before removing the app accounts renew with, unless the server's own app is the same one", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: "inbox", kind: "mailbox", pathPrefix: "mail/" });
      await collect(e, "personal", ["inbox"]);
      const env = { MEMRAIN_MICROSOFT_OAUTH_CLIENT_ID: "env-app", MEMRAIN_MICROSOFT_OAUTH_CLIENT_SECRET: "env-secret" };
      const d = deps(db.storage, { providers: builtinProviders(), env });
      const remove = (body: Record<string, unknown> = {}) => call(post("/admin/api/connectors/microsoft/client/delete", body), d);
      await setOAuthClient(e, kek, "microsoft", "own-app", "own-secret", "common");
      const account = await createAccount(e, { sourceId: "inbox", provider: "microsoft", services: ["outlook_mail"], principalRef: "admin:operator", accountLabel: OWNER });

      const refused = await remove();
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: "client_replace_requires_confirm", change: "remove", accounts: 1 });
      expect(await getOAuthClient(e, kek, "microsoft")).toMatchObject({ clientId: "own-app" });

      expect(await (await remove({ confirm_replace: true })).json()).toEqual({ ok: true, deleted: true });
      expect(await getOAuthClient(e, kek, "microsoft")).toBeNull();
      expect(await getAccount(e, account.id)).toMatchObject({ status: "needs_reconnect" });

      // The stored app is the server's own app under the same tenant: the accounts keep renewing.
      await setAccountStatus(e, account.id, "active");
      await setOAuthClient(e, kek, "microsoft", "env-app", "rotated", null);
      expect(await (await remove()).json()).toEqual({ ok: true, deleted: true });
      expect(await getAccount(e, account.id)).toMatchObject({ status: "active" });
    } finally { await db.close(); }
  });

  it("show which provider refused its OAuth app, and drop it once a new secret for the app is saved", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await connected(e);
      await setOAuthClient(e, kek, "test", "env-client", "expired-secret-value");
      const d = deps(db.storage);
      const refusedAt = new Date("2026-11-16T10:00:00Z");
      await recordClientRejection(e, { provider: "test", clientId: "env-client", error: new OAuthClientRejectedError("invalid_client", 7000222), now: refusedAt });
      const listed = async () => (await (await call(get("/admin/api/connectors"), d)).json()) as { providers: Array<{ id: string; client_rejected: unknown }> };
      const text = JSON.stringify(await listed());
      expect(text).not.toContain("expired-secret-value");
      expect((await listed()).providers[0]!.client_rejected).toEqual({
        reason: "invalid_client", service_code: 7000222, since: refusedAt.toISOString(), held_until: new Date(refusedAt.getTime() + 3_600_000).toISOString(),
      });

      // The same app with a new secret: no confirmation, no reconnect, and the refusal is over.
      expect((await call(post("/admin/api/connectors/test/client", { client_id: "env-client", client_secret: "fresh-secret-value" }), d)).status).toBe(200);
      expect((await listed()).providers[0]!.client_rejected).toBeNull();
    } finally { await db.close(); }
  });

  it("ask before an own app replaces the environment's app that connected accounts renew with", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await connected(e);
      const d = deps(db.storage);
      const refused = await call(post("/admin/api/connectors/test/client", { client_id: "byo-id", client_secret: "byo-secret-value" }), d);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({ error: "client_replace_requires_confirm", accounts: 1 });
      expect(await getOAuthClient(e, kek, "test")).toBeNull();
      // The environment's own app id with a stored secret is the same app.
      expect((await call(post("/admin/api/connectors/test/client", { client_id: "env-client", client_secret: "rotated" }), d)).status).toBe(200);
    } finally { await db.close(); }
  });

  it("remove a bring-your-own client, and refuse an unknown provider", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await setOAuthClient(e, kek, "test", "byo-id", "byo-secret-value");
      const d = deps(db.storage);
      const res = await call(post("/admin/api/connectors/test/client/delete"), d);
      expect(await res.json()).toEqual({ ok: true, deleted: true });
      expect(await getOAuthClient(e, kek, "test")).toBeNull();
      const again = await call(post("/admin/api/connectors/test/client/delete"), d);
      expect(await again.json()).toEqual({ ok: true, deleted: false });
      const unknown = await call(post("/admin/api/connectors/nope/client/delete"), d);
      expect(unknown.status).toBe(400);
    } finally { await db.close(); }
  });
});

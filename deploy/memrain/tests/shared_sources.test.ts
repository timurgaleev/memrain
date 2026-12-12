/**
 * Shared sources on a team brain: a source in a collection granted to a group
 * (core/collections.ts), what such a collection refuses to hold, the doctor
 * checks for groups and shared sources no member reads, and a team mailbox: a
 * connector account on a group's source syncs there, and what is derived from
 * it is read by the group's members and the owner, never by a member outside it.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { bindCredential, disableMember, type MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { getGroup } from "../src/core/groups.ts";
import { placeSource } from "../src/core/collections.ts";
import { collect, groupReads, readsExactly, TEST_COLLECTOR } from "./helpers/collections.ts";
import { provenanceBackfill, setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { checkOwnerOnlySources, checkSharedSources } from "../src/core/doctor-access.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { addFact } from "../src/core/facts.ts";
import { putPage } from "../src/core/pages.ts";
import { ConnectorClient } from "../src/core/connectors/client.ts";
import { runConnectorSync, type SyncAccount, type SyncAdapter, type SyncItem } from "../src/core/connectors/sync-engine.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import type { Storage } from "../src/core/storage.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { fakeClock, replay } from "./github-recorded.ts";
import { seedEnable, seedGroup, seedGroupLeave, seedGroupMember, seedMember } from "./helpers/member-seed.ts";

const OPS: MemberActor = { actor: "ops", via: "cli" };
const ORIGIN = ["https://api", "mail", "test"].join(".");
const ACCOUNT_ID = "4b1e6a2c-9d3f-4e5a-8b7c-6d5e4f3a2b1c";
const embedQuery = async (text: string) => deterministicEmbed(text);

/** A fake mail provider: `GET /v1/messages` answers one page of messages. */
const adapter: SyncAdapter = {
  streams: () => ["messages"],
  async page({ client }) {
    const res = await client.get("/v1/messages");
    if (res.class !== "ok") return { ok: false, response: res };
    const body = res.body as { items: Array<{ id: string; subject: string; body: string }> };
    const items: SyncItem[] = body.items.map((m) => ({
      externalId: m.id, version: "1", slug: `mail/sales/${m.id}`, type: "note", title: m.subject, body: m.body, dedupeKey: null,
    }));
    return { ok: true, items, deletions: [], checkpoint: "c1", done: true };
  },
};

async function syncTeamMailbox(storage: Storage): Promise<void> {
  await storage.engine().query(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, 'sales-mail', 'test', 'admin:operator', 'sales@example.test')`,
    [ACCOUNT_ID],
  );
  const clock = fakeClock();
  const fake = replay([{
    status: 200, headers: { "content-type": "application/json" },
    body: { items: [{ id: "m1", subject: "Acme renewal", body: "Acme renews the PELICAN_DEAL contract in March." }] },
  }]);
  const account: SyncAccount = { id: ACCOUNT_ID, sourceId: "sales-mail", provider: "test", enabled: true, status: "active", itemCapDaily: 100, spendCapUsdDaily: 1 };
  const r = await runConnectorSync(storage, account, {
    adapter,
    tokenSource: async () => ({ token: async () => "fake-token-value", refresh: async () => "fake-token-value" }),
    client: (_a, tokenSource) => new ConnectorClient({ origin: ORIGIN, tokenSource, fetch: fake.fetch, now: clock.now, sleep: clock.sleep, maxRetries: 0, maxWaitMs: 1_000 }),
    accounts: { markNeedsReconnect: async () => {} },
    embedFn: embedQuery,
    env: { MEMRAIN_CONNECTORS_ENABLED: "1" },
    holder: "test-worker",
  });
  expect(r.counts).toMatchObject({ pages_written: 1 });
}

async function memberKey(storage: Storage, name: string, source: string, member: string, reads: string[]): Promise<AuthInfo> {
  const token = `memrain_test_${name}`;
  await storage.engine().query(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb)`,
    [name, createHash("sha256").update(token).digest("hex"), { source_id: source }],
  );
  await bindCredential(storage.engine(), member, { kind: "token", id: name }, OPS);
  // The key reads what its member's groups and own collection hold, by grants on those collections.
  await readsExactly(storage.engine(), { kind: "token", id: name }, reads);
  return { ...(await new OAuthProvider({ engine: storage.engine() }).verifyAccessToken(token)), isPublic: false };
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`shared sources (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;

  beforeAll(async () => {
    db = await open();
    const e = db.storage.engine();
    for (const [id, kind] of [
      ["team-wiki", "vault"], ["sales-mail", "mailbox"], ["owner-mail", "mailbox"], ["calls", "transcript"], ["meets", "meeting"],
      ["old-archive", "vault"], ["alice-own", "vault"], ["bob-own", "vault"], ["dana-own", "vault"],
    ] as const) await registerSource(e, { id, kind, pathPrefix: `/${id}` });
    await e.query(`UPDATE sources SET archived = true WHERE id = 'old-archive'`);
    await setSourceOwnerOnly(e, "owner-mail", true);
    await seedMember(e, "ora", {}, OPS);
    await setOwner(e, "ora");
    await seedMember(e, "alice", { personalSource: "alice-own" }, OPS);
    await seedMember(e, "bob", { personalSource: "bob-own" }, OPS);
    await seedMember(e, "dana", {}, OPS);
    await e.query(
      `INSERT INTO member_handovers (id, member_id, policy, recipient_member_id, personal_source_id, group_id, plan_hash, applied_digest, actor, via)
       VALUES ('mh_00000000000000bb', 'dana', 'transfer', 'bob', 'dana-own', 'mh-00000000000000bb', $1, 'd', 'ops', 'cli')`,
      ["b".repeat(64)],
    );
  });
  afterAll(async () => { await db.close(); });

  // Value: protects=a collection a group may use refuses every source that must never be shared: the owner's brain, a
  // member's personal source (named or transferred), owner-only, archived and call transcript sources; fails_when=a
  // placement opens a member's or the owner's private data to a group.
  it("refuses personal, owner-only, archived and transcript sources, and the owner's brain, in a group's collection", async () => {
    const e = db.storage.engine();
    await seedGroup(e, "sales");
    await groupReads(e, "sales", []);
    const rev = async () => Number((await e.query<{ r: string }>(`SELECT revision::text AS r FROM access_state`)).rows[0]!.r);
    for (const src of ["default", "alice-own", "dana-own", "owner-mail", "old-archive", "calls", "meets", "nope"]) {
      await expect(placeSource(e, src, "group-sales", { dryRun: false, who: TEST_COLLECTOR, expectedRevision: await rev() })).rejects.toThrow();
    }
    expect((await getGroup(e, "sales"))!.sources).toEqual([]);
  });

  // Value: protects=a team mailbox works: the sync writes into the group-shared source, a fact derived from it on a
  // team page is read by the group's member and the owner and hidden from a member outside the group, and the
  // mailbox page itself stays with the group; a member's disable does not pause it; fails_when=lineage leaks a
  // group's mail to the rest of the team, or the owner or the group loses it.
  it("a connector on a group-shared mailbox syncs there, and its derived facts follow the group", async () => {
    const e = db.storage.engine();
    // The team reads the wiki, sales reads the mailbox: each through a collection granted to the group.
    await seedGroup(e, "team");
    for (const m of ["alice", "bob"]) await seedGroupMember(e, "team", m);
    await seedGroupMember(e, "sales", "alice");
    await groupReads(e, "team", ["team-wiki"]);
    await collect(e, "group-sales", ["sales-mail"]);
    expect((await getGroup(e, "sales"))!.sources).toEqual(["sales-mail"]);
    await syncTeamMailbox(db.storage);
    expect((await e.query<{ source_id: string }>(`SELECT source_id FROM pages WHERE slug = 'mail/sales/m1'`)).rows[0]!.source_id).toBe("sales-mail");
    await putPage(db.storage, { slug: "companies/acme", title: "Acme", markdown_body: "Acme is a customer.", source_id: "team-wiki" });
    await addFact(db.storage, { entity_slug: "companies/acme", fact: "Acme renews PELICAN_DEAL in March", source_id: "team-wiki", source_slug: "mail/sales/m1", visibility: "world" });
    await addFact(db.storage, { entity_slug: "companies/acme", fact: "Acme is based in a harbour town", source_id: "team-wiki", visibility: "world" });

    const alice = await memberKey(db.storage, "alice-key", "alice-own", "alice", ["alice-own", "sales-mail", "team-wiki"]);
    const bob = await memberKey(db.storage, "bob-key", "bob-own", "bob", ["bob-own", "team-wiki"]);
    const ora: AuthInfo = { token: "t-ora", clientId: "ora-laptop", scopes: ["read", "write"], isPublic: false, memberId: "ora" };
    expect(alice.allowedSources).toEqual(["alice-own", "sales-mail", "team-wiki"]);
    expect(bob.allowedSources).toEqual(["bob-own", "team-wiki"]);
    const call = async (tool: string, args: Record<string, unknown>, authInfo: AuthInfo) =>
      JSON.stringify(await dispatchTool(db.storage, { name: tool, arguments: args }, { authInfo, embedQuery }));

    const facts = { entity_slug: "companies/acme" };
    expect(await call("entity_facts", facts, alice)).toContain("PELICAN_DEAL");
    expect(await call("entity_facts", facts, ora)).toContain("PELICAN_DEAL");
    const outside = await call("entity_facts", facts, bob);
    expect(outside).toContain("harbour town");
    expect(outside).not.toContain("PELICAN_DEAL");
    expect(await call("page_get", { slug: "mail/sales/m1" }, alice)).toContain("PELICAN_DEAL");
    expect(await call("page_get", { slug: "mail/sales/m1" }, bob)).not.toContain("PELICAN_DEAL");

    await disableMember(e, "alice", OPS);
    expect((await e.query<{ status: string }>(`SELECT status FROM connector_accounts WHERE id = $1`, [ACCOUNT_ID])).rows[0]!.status).toBe("active");
    await seedEnable(e, "alice");
  });

  // Value: protects=doctor names a group with no enabled member and a source shared only with such groups, and a
  // group-shared mailbox is no longer reported as a personal source left open while a transcript or meeting source
  // still is; fails_when=a share nobody reads goes unnoticed, or a working team mailbox reads as a misconfiguration.
  it("doctor names empty groups and shared sources no member reads; a team mailbox is not a personal source", async () => {
    const e = db.storage.engine();
    expect((await checkSharedSources(e)).status).toBe("ok");
    await seedGroupLeave(e, "sales", "alice");
    await seedGroup(e, "empty-crew");
    const warn = await checkSharedSources(e);
    expect(warn.status).toBe("warn");
    expect(warn.detail).toContain("2 group(s) have no enabled member: empty-crew, sales");
    expect(warn.detail).toContain("no member reads them: sales-mail");
    await seedGroupMember(e, "sales", "alice");
    await provenanceBackfill(e, { apply: true });
    const owner = await checkOwnerOnlySources(e);
    expect(owner.detail).toContain("calls");
    expect(owner.detail).toContain("meets");
    expect(owner.detail).not.toContain("sales-mail");
  });
});

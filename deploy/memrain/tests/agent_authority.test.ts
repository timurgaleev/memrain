/**
 * The authority a tenant agent job runs under: the snapshot taken at submit,
 * and the live re-check that refuses it once the client row stops backing it —
 * deleted, revised, the `agent` scope or the daily cap withdrawn, the read set
 * or the bound tools narrowed. A passing check rebuilds an identity that reads
 * only the snapshot's sources and never carries a scope the token lacked.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readsExactly } from "./helpers/collections.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { registerSource } from "../src/core/sources.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import {
  AgentGrantRevoked,
  intersectBoundTools,
  parseAuthority,
  payloadSha256,
  resolveLiveAuthority,
  snapshotAuthority,
  type AgentAuthority,
} from "../src/core/agent/authority.ts";
import { OWNER_MEMBER_KEY } from "../src/core/brain-owner.ts";
import { AGENT_READ_TOOLS } from "../src/core/agent/tools.ts";

let tmp: string;
let storage: Storage;
let provider: OAuthProvider;
let clientId: string;
let auth: AuthInfo;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-agent-authority-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  await registerSource(storage.engine(), { id: "alpha", kind: "other", pathPrefix: "tenant:alpha" });
  await registerSource(storage.engine(), { id: "beta", kind: "other", pathPrefix: "tenant:beta" });
  provider = new OAuthProvider({ engine: storage.raw() });
  const reg = await provider.registerClientManual("pilot", ["client_credentials"], "agent read write", [], "alpha");
  clientId = reg.clientId;
  await provider.setClientBudget(clientId, 0.5);
  // The client reads alpha through a collection.
  await readsExactly(storage.engine(), { kind: "client", id: clientId }, ["alpha"]);
  const tokens = await provider.exchangeClientCredentials(clientId, reg.clientSecret!, "agent read");
  auth = { ...(await provider.verifyAccessToken(tokens.access_token)), isPublic: false };
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function snap(tools: readonly string[] = AGENT_READ_TOOLS): Promise<AgentAuthority> {
  const r = await storage.engine().query<{ grant_revision: number }>(
    "SELECT grant_revision FROM oauth_clients WHERE client_id = $1",
    [clientId],
  );
  return snapshotAuthority(auth, {
    grantRevision: Number(r.rows[0]!.grant_revision),
    tools,
    payload: { task: "t", max_usd: 0.1 },
  });
}

async function refusal(s: AgentAuthority): Promise<string> {
  try {
    await resolveLiveAuthority(storage.engine(), s);
  } catch (err) {
    expect(err).toBeInstanceOf(AgentGrantRevoked);
    return (err as AgentGrantRevoked).reason;
  }
  throw new Error("expected the live check to refuse");
}

describe("resolveLiveAuthority", () => {
  it("rebuilds the tenant identity from a live grant", async () => {
    const s = await snap();
    const live = await resolveLiveAuthority(storage.engine(), s);
    expect(live.clientId).toBe(clientId);
    expect(live.sourceId).toBe("alpha");
    expect(live.allowedSources).toEqual(["alpha"]);
    expect(live.token).toBe("");
    // The token asked for agent + read; the client's write scope is not added.
    expect([...live.scopes].sort()).toEqual(["agent", "read"]);
    // Left unset so the spend chokepoint reads the live cap on every call.
    expect(live.budgetUsdPerDay).toBeUndefined();
    expect(live.spendId).toBeUndefined();
  });

  it("carries a read floor set on the client after the job was queued", async () => {
    const s = await snap();
    expect((await resolveLiveAuthority(storage.engine(), s)).minTrust).toBeUndefined();
    await storage.engine().query("UPDATE oauth_clients SET min_trust = 'owner' WHERE client_id = $1", [clientId]);
    expect((await resolveLiveAuthority(storage.engine(), s)).minTrust).toBe("owner");
  });

  it("acts as the member the key belongs to, and stops when it is no longer theirs", async () => {
    const e = storage.engine();
    const ownedBy = async (id: string) => {
      await e.query("INSERT INTO members (id, display_name) VALUES ($1, $1)", [id]);
      await e.query("INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [OWNER_MEMBER_KEY, id]);
      await e.query("UPDATE oauth_clients SET member_id = $2 WHERE client_id = $1", [clientId, id]);
    };
    await ownedBy("boss");
    auth = { ...auth, memberId: "boss" };
    // The job row keeps the snapshot as JSON.
    const s = parseAuthority(JSON.parse(JSON.stringify(await snap())));
    expect((await resolveLiveAuthority(e, s)).memberId).toBe("boss");
    // The next holder reads the same sources, so only the member check can stop the job.
    await ownedBy("next");
    expect(await refusal(s)).toBe("member changed");
    // Given back to no one, a member who still holds a code of the client does not keep the job alive.
    const mine = parseAuthority({ ...s, memberId: "next" });
    expect((await resolveLiveAuthority(e, mine)).memberId).toBe("next");
    await e.query(`INSERT INTO oauth_enrollments (id, code_hash, client_id, source_id, federated_read, label, expires_at, member_id)
      VALUES ('enr-next', 'h', $1, 'alpha', '{}', 'next', now() + INTERVAL '1 day', 'next')`, [clientId]);
    await e.query("UPDATE oauth_clients SET member_id = NULL WHERE client_id = $1", [clientId]);
    expect(await refusal(mine)).toBe("member changed");
  });

  it("stops a job sent by a key of no one once a member holds the key", async () => {
    const e = storage.engine();
    const s = parseAuthority(JSON.parse(JSON.stringify(await snap())));
    expect((await resolveLiveAuthority(e, s)).memberId).toBeUndefined();
    const { memberId: _, ...queuedBefore } = s;
    await e.query("INSERT INTO members (id, display_name) VALUES ('boss', 'boss')");
    await e.query("INSERT INTO config (key, value) VALUES ($1, 'boss') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [OWNER_MEMBER_KEY]);
    await e.query("UPDATE oauth_clients SET member_id = 'boss' WHERE client_id = $1", [clientId]);
    expect(await refusal(s)).toBe("member changed");
    // A job queued before the snapshot named its member says nothing to compare.
    await expect(resolveLiveAuthority(e, parseAuthority(queuedBefore))).resolves.toBeDefined();
  });

  it("refuses a hard-deleted client", async () => {
    const s = await snap();
    await storage.engine().query("DELETE FROM oauth_clients WHERE client_id = $1", [clientId]);
    expect(await refusal(s)).toBe("client revoked");
  });

  it("refuses a soft-deleted client", async () => {
    const s = await snap();
    await storage.engine().query("UPDATE oauth_clients SET deleted_at = NOW() WHERE client_id = $1", [clientId]);
    expect(await refusal(s)).toBe("client revoked");
  });

  it("refuses once the grant revision moves, even for a no-op rescope", async () => {
    const s = await snap();
    await provider.rescopeClient(clientId, { sourceId: "alpha" }, { actor: "test", via: "cli" });
    expect(await refusal(s)).toBe("grant changed");
  });

  it("refuses once the agent scope is withdrawn", async () => {
    const s = await snap();
    await storage.engine().query("UPDATE oauth_clients SET scope = 'read write' WHERE client_id = $1", [clientId]);
    expect(await refusal(s)).toBe("agent scope withdrawn");
  });

  it("refuses once the daily cap is cleared", async () => {
    const s = await snap();
    // setClientBudget bumps the revision, which refuses first; clear the cap
    // behind its back so this check is the one that fires.
    await storage.engine().query("UPDATE oauth_clients SET budget_usd_per_day = NULL WHERE client_id = $1", [clientId]);
    expect(await refusal(s)).toBe("daily budget cleared");
  });

  it("refuses a read set changed behind the revision's back", async () => {
    const s = await snap();
    // A collection change moves what the client reads without touching its grant revision.
    await readsExactly(storage.engine(), { kind: "client", id: clientId }, ["alpha", "beta"]);
    expect(await refusal(s)).toBe("read sources changed");
  });

  it("refuses once bound_tools no longer covers the job's tools", async () => {
    const s = await snap(["search", "page_get"]);
    await storage.engine().query("UPDATE oauth_clients SET bound_tools = ARRAY['search'] WHERE client_id = $1", [clientId]);
    expect(await refusal(s)).toBe("bound tools narrowed");
  });

  it("accepts bound_tools that still cover the job's tools", async () => {
    const s = await snap(["search"]);
    await storage.engine().query(
      "UPDATE oauth_clients SET bound_tools = ARRAY['search','page_get'] WHERE client_id = $1",
      [clientId],
    );
    await expect(resolveLiveAuthority(storage.engine(), s)).resolves.toBeDefined();
  });
});

describe("snapshotAuthority", () => {
  it("refuses a caller with no read grant", () => {
    const bare: AuthInfo = { token: "t", clientId: "c", scopes: ["agent"], isPublic: false };
    expect(() => snapshotAuthority(bare, { grantRevision: 0, tools: ["search"], payload: {} })).toThrow(
      /non-empty read grant/,
    );
  });

  it("records the enrollment as the spender when there is one", () => {
    const enrolled: AuthInfo = { ...auth, spendId: "enr-1" };
    const s = snapshotAuthority(enrolled, { grantRevision: 0, tools: ["search"], payload: {} });
    expect(s.spender).toBe("enr-1");
    expect(s.clientId).toBe(clientId);
  });

  it("survives a JSON round trip through parseAuthority", async () => {
    const s = await snap();
    expect(parseAuthority(JSON.parse(JSON.stringify(s)))).toEqual(s);
  });

  it("parseAuthority refuses malformed snapshots", async () => {
    const s = await snap();
    for (const bad of [
      null,
      [],
      { ...s, v: 2 },
      { ...s, readSourceIds: [] },
      { ...s, tools: [] },
      { ...s, grantRevision: "0" },
      { ...s, payloadSha256: "abc" },
    ]) {
      expect(() => parseAuthority(bad)).toThrow(/malformed/);
    }
  });
});

describe("payloadSha256", () => {
  it("does not depend on key order", () => {
    expect(payloadSha256({ task: "a", max_usd: 0.1 })).toBe(payloadSha256({ max_usd: 0.1, task: "a" }));
    expect(payloadSha256({ task: "a" })).not.toBe(payloadSha256({ task: "b" }));
  });
});

describe("intersectBoundTools", () => {
  it("keeps the allowlist when the client binds no tools", () => {
    expect(intersectBoundTools(AGENT_READ_TOOLS, null)).toEqual([...AGENT_READ_TOOLS]);
  });

  it("narrows to the bound tools, in allowlist order, and never adds one", () => {
    expect(intersectBoundTools(AGENT_READ_TOOLS, ["page_get", "page_put", "search"])).toEqual(["search", "page_get"]);
    expect(intersectBoundTools(AGENT_READ_TOOLS, [])).toEqual([]);
  });
});

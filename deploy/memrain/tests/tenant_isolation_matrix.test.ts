/**
 * Isolation matrix — every MCP operation, every caller shape.
 *
 * `tests/fixtures/tenant_isolation_matrix.ts` holds one row per operation; this
 * suite first proves the table covers the registry exactly, then drives each
 * row through the real `dispatchTool`:
 *
 *   isolated       the operator (no authInfo) must see a tenant-B token — else
 *                  the row is VACUOUS and fails — and each tenant must see
 *                  its own data through the same read pointed at its side, so an
 *                  over-filtering read cannot pass. None of these may cross:
 *                    scalar       tenant A via sourceId, reading B's side
 *                    federated    tenant A via allowedSources only
 *                    scalar B     tenant B via sourceId, reading A's side
 *                    no grant     an authenticated caller with no source, fail-closed on
 *                    empty grant  allowedSources: [], fail-closed on
 *                    member group tenant A's token bound to a member whose group
 *                                 reads a third source, resolved by the real
 *                                 token verifier
 *   team brain     the same rows once A and B are the personal sources of two
 *                  members of a brain that serves several people, with an
 *                  owner (core/member-isolation.ts): member A never reads B's
 *                  side, member B never reads A's, and neither the owner's
 *                  unscoped credential nor an unbound unscoped key reads either
 *
 *   group mailbox  then B stops being member B's personal source and becomes a
 *                  mailbox shared with one group: a member in the group reads
 *                  it (and never A's side), a member outside the group never
 *                  reads it, and the owner reads it as any non-personal source
 *
 *   brainwide      scoped callers get an answer, never a thrown error
 *   operator_only  every token caller is refused
 *
 * A leak is any tenant-B token anywhere in the serialized envelope (content,
 * structured fields, error text), except tokens the caller itself passed in.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { addFact } from "../src/core/facts.ts";
import { dispatchTool, OPERATOR_ONLY_TOOLS, type ToolCallResult } from "../src/mcp/dispatch.ts";
import { OPERATIONS, WRITE_SCOPED_TOOLS } from "../src/mcp/operations.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { createHash } from "node:crypto";
import { registerSource } from "../src/core/sources.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { bindCredential } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { groupReads, readsExactly } from "./helpers/collections.ts";
import { settleHeldSource } from "../src/core/collection-holders.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { A, auth, B, ENTITY_SLUG, GATEWAY, KEYWORD, seedTenantContract } from "./helpers/tenant_seed.ts";
import { MATRIX, type MatrixRow, TENANT_A_TOKENS, TENANT_B_TOKENS } from "./fixtures/tenant_isolation_matrix.ts";
import { seedGroup, seedGroupMember, seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60000);

let tmp: string;
let storage: Storage;
let factIdA = 0;
let factIdB = 0;
let memberGroupA: AuthInfo;

// Chronicle reads are windowed around "now"; derive the seed dates from it.
const DAY = 86_400_000;
const recentDate = new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10);
const nextYear = new Date(`${recentDate}T00:00:00Z`);
nextYear.setUTCFullYear(nextYear.getUTCFullYear() + 1);
const nextYearDate = nextYear.toISOString().slice(0, 10);
const PLACEHOLDERS: Record<string, unknown> = { $recentDate: recentDate, $nextYearDate: nextYearDate };

const federatedA: AuthInfo = { ...auth(A), sourceId: undefined, allowedSources: [A] };
const noGrant: AuthInfo = { token: "tok-none", clientId: "client-none", scopes: ["read"], isPublic: false };
const emptyGrant: AuthInfo = {
  token: "tok-empty-grant", clientId: "client-empty-grant", scopes: ["read"], allowedSources: [], isPublic: false,
};
const embedQuery = async (text: string) => deterministicEmbed(text);

function argsFor(row: { args: Record<string, unknown> }): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row.args).map(([k, v]) => {
    if (v === "$factIdB") return [k, factIdB];
    return [k, typeof v === "string" && v in PLACEHOLDERS ? PLACEHOLDERS[v] : v];
  }));
}

// The same read pointed at tenant A's side of the seed, for the positive control.
function ownArgsFor(row: { args: Record<string, unknown> }): Record<string, unknown> {
  return Object.fromEntries(Object.entries(argsFor(row)).map(([k, v]) => {
    if (row.args[k] === "$factIdB") return [k, factIdA];
    return [k, typeof v === "string" ? v.replace("team-b/", "team-a/").replace(B, A) : v];
  }));
}

async function call(name: string, args: Record<string, unknown>, authInfo?: AuthInfo): Promise<ToolCallResult> {
  return dispatchTool(storage, { name, arguments: args }, authInfo ? { authInfo, embedQuery } : { embedQuery });
}

function leakedToken(
  result: ToolCallResult,
  args: Record<string, unknown>,
  tokens: readonly string[] = TENANT_B_TOKENS,
): string | undefined {
  const echoed = JSON.stringify(args).toLowerCase();
  const body = JSON.stringify(result).toLowerCase();
  return tokens.find(t => !echoed.includes(t.toLowerCase()) && body.includes(t.toLowerCase()));
}

async function seedMatrixExtras(): Promise<void> {
  for (const [who, tag] of [[A, "AAA"], [B, "BBB"]] as const) {
    const a = auth(who);
    const slug = who === A ? "team-a/alice" : "team-b/alice";
    await call("put_raw_data", { slug, source: "matrix", data: { note: `${tag}_RAW_note` } }, a);
    await call("log_ingest", { source_type: "matrix", source_ref: `${tag}_INGEST_ref`, summary: `${tag}_INGEST_summary` }, a);
    await call("ontology_propose", { entity: ENTITY_SLUG, dimension: "role", value: `${tag}_ONTO_first`, visibility: "world" }, a);
    await call("ontology_propose", { entity: ENTITY_SLUG, dimension: "role", value: `${tag}_ONTO_second`, visibility: "world" }, a);
    // Two notes disagree about one trait.
    await call("ontology_propose", { entity: ENTITY_SLUG, dimension: "employer", value: `${tag}_ONTO_now`, source: slug, visibility: "world" }, a);
    await call("ontology_propose", { entity: ENTITY_SLUG, dimension: "employer", value: `${tag}_ONTO_before`, source: who === A ? "hub-a" : "hub-b", valid_from: "2020-01-01", visibility: "world" }, a);
    await call("add_tag", { slug, tag: `${tag}_TAG_label` }, a);
    await call("add_timeline_event", { slug, occurred_at: `${recentDate}T12:00:00Z`, event: `${tag}_EVENT_recent` }, a);
    // A retired fact with a replacement pointer is what the supersession audit lists.
    const kept = await call("add_fact", { entity_slug: slug, fact: `${tag}_FACT_current`, visibility: "world" }, a);
    const old = await call("add_fact", { entity_slug: slug, fact: `${tag}_FACT_retired`, visibility: "world" }, a);
    const id = (r: ToolCallResult) => Number(JSON.parse(r.content[0]!.text).id);
    await storage.engine().query(
      `UPDATE entity_facts SET forgotten_at = NOW(), superseded_by = $2 WHERE id = $1`,
      [id(old), id(kept)],
    );
    // Token callers read world facts only; give each tenant one on the shared entity.
    await addFact(storage, { entity_slug: ENTITY_SLUG, fact: `${tag}_FACT_world`, source_id: who, visibility: "world" });
    await addFact(storage, { entity_slug: ENTITY_SLUG, fact: `${KEYWORD} ${tag}_QUERY_FACT`, source_id: who, visibility: "world" });
    // An open loop on each tenant's page, as the loops sweep would leave it.
    await storage.engine().query(
      `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, opened_at, last_activity_at)
       VALUES ($1, 'matrix', 'unanswered_inbound', 'deterministic', 'mail', $2, $3, NOW(), NOW())`,
      [who, slug, `Reply owed: "${tag}_LOOP_subject"`],
    );
  }
  await call("chronicle_backfill", {});
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-isolation-matrix-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  ({ factIdA, factIdB } = await seedTenantContract(storage));
  // A tenant token recalls world facts only; the seed writes them private.
  await storage.engine().query("UPDATE entity_facts SET visibility = 'world' WHERE id = ANY($1::bigint[])", [[factIdA, factIdB]]);
  await seedMatrixExtras();
  memberGroupA = await seedMemberGroupCaller();
});

// A member's token whose group may use a collection holding a third source, and
// which is granted that collection. Its AuthInfo comes from the verifier, so the
// collections read path is what is tested.
async function seedMemberGroupCaller(): Promise<AuthInfo> {
  const e = storage.engine();
  const who = { actor: "matrix", via: "cli" } as const;
  await registerSource(e, { id: "tenantShared", kind: "vault", pathPrefix: "/tenant-shared" });
  await seedMember(e, "matrix-alice", {}, who);
  await seedGroup(e, "matrix-team");
  await groupReads(e, "matrix-team", ["tenantShared"]);
  await seedGroupMember(e, "matrix-team", "matrix-alice");
  const token = "memrain_matrix_member_group_token";
  await e.query(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ('matrix-alice', $1, ARRAY['read','write'], $2::jsonb)`,
    [createHash("sha256").update(token).digest("hex"), { source_id: A }],
  );
  await bindCredential(e, "matrix-alice", { kind: "token", id: "matrix-alice" }, who);
  await readsExactly(e, { kind: "token", id: "matrix-alice" }, ["tenantShared"]);
  const info = await new OAuthProvider({ engine: e }).verifyAccessToken(token);
  // Its write source A is not read: a member's key reads its collections only.
  expect(info.allowedSources).toEqual(["tenantShared"]);
  return { ...info, isPublic: false };
}

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

afterEach(() => {
  delete process.env["MEMRAIN_TENANT_FAIL_CLOSED"];
});

describe("isolation matrix covers the registry", () => {
  it("has exactly one row per operation", () => {
    const names = MATRIX.map(r => r.name);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual(OPERATIONS.map(o => o.name).sort());
  });

  it("marks exactly the operator-only tools operator_only", () => {
    const rows = MATRIX.filter(r => r.mode === "operator_only").map(r => r.name).sort();
    expect(rows).toEqual([...OPERATOR_ONLY_TOOLS].filter(n => !WRITE_SCOPED_TOOLS.has(n)).sort());
  });

  it("marks exactly the write-scoped tools write", () => {
    const rows = MATRIX.filter(r => r.mode === "write").map(r => r.name).sort();
    expect(rows).toEqual([...WRITE_SCOPED_TOOLS].sort());
  });

  it("names an existing owner suite for every skipped row", () => {
    for (const row of MATRIX) {
      if (row.mode === "skip") expect(existsSync(join(import.meta.dir, "..", row.owner))).toBe(true);
    }
  });
});

const byMode = <M extends MatrixRow["mode"]>(mode: M) =>
  MATRIX.filter((r): r is Extract<MatrixRow, { mode: M }> => r.mode === mode);

describe("isolated operations never cross the source boundary", () => {
  for (const row of byMode("isolated")) {
    it(row.name, async () => {
      const args = argsFor(row);
      const ownArgs = ownArgsFor(row);
      const sees = async (rowArgs: Record<string, unknown>, tokens: readonly string[], authInfo?: AuthInfo) =>
        leakedToken(await call(row.name, rowArgs, authInfo), rowArgs, tokens) !== undefined;
      if (row.name === "code_blast" || row.name === "code_flow") {
        const operator = await call(row.name, args);
        const data = JSON.parse(operator.content[0]!.text);
        expect(data.result).toBe("ambiguous");
        expect(data.candidates.map((c: { def_chunk_id: string }) => c.def_chunk_id).sort()).toEqual(["ch-a-pay", "ch-b-pay"]);
      } else if (!(await sees(args, TENANT_B_TOKENS))) {
        throw new Error(`VACUOUS: the operator sees no tenant-B data through ${row.name}; fix the seed or the row`);
      }
      if (!(await sees(ownArgs, row.own ? [row.own] : TENANT_A_TOKENS, auth(A))) || !(await sees(args, TENANT_B_TOKENS, auth(B)))) {
        throw new Error(`OVER-FILTERED: a tenant sees none of its own data through ${row.name}`);
      }
      const principals: Array<[string, AuthInfo, Record<string, unknown>, readonly string[], boolean]> = [
        ["scalar", auth(A), args, TENANT_B_TOKENS, false],
        ["federated", federatedA, args, TENANT_B_TOKENS, false],
        ["scalar B", auth(B), ownArgs, TENANT_A_TOKENS, false],
        ["no grant", noGrant, args, [...TENANT_B_TOKENS, ...TENANT_A_TOKENS], true],
        ["empty grant", emptyGrant, args, [...TENANT_B_TOKENS, ...TENANT_A_TOKENS], true],
        ["member group", memberGroupA, args, TENANT_B_TOKENS, false],
      ];
      for (const [label, authInfo, rowArgs, tokens, failClosed] of principals) {
        if (failClosed) process.env["MEMRAIN_TENANT_FAIL_CLOSED"] = "1";
        else delete process.env["MEMRAIN_TENANT_FAIL_CLOSED"];
        const leaked = leakedToken(await call(row.name, rowArgs, authInfo), rowArgs, tokens);
        expect({ caller: label, leaked }).toEqual({ caller: label, leaked: undefined });
      }
    });
  }
});

describe("brainwide operations answer scoped callers", () => {
  for (const row of byMode("brainwide")) {
    it(row.name, async () => {
      for (const authInfo of [auth(A), federatedA]) {
        const res = await call(row.name, argsFor(row), authInfo);
        expect(JSON.stringify(res)).not.toContain("permission_denied");
      }
    });
  }
});

describe("operator-only operations refuse token callers", () => {
  for (const row of MATRIX.filter(r => OPERATOR_ONLY_TOOLS.has(r.name))) {
    it(row.name, async () => {
      for (const authInfo of [auth(A), federatedA]) {
        const res = await call(row.name, { id: 1, kind: "noop" }, authInfo);
        expect(res.isError).toBe(true);
        expect(JSON.stringify(res)).toContain("permission_denied");
      }
    });
  }
});

// think is write-scoped, so the fail-closed gate refuses a grantless caller
// before callThink runs; the in-handler no-grant short-circuit is the backstop.
describe("write-scoped reads refuse a grantless caller", () => {
  it("think: a grantless caller gets no synthesis and no tenant token", async () => {
    const args = { question: `what about ${KEYWORD}?` };
    const operator = JSON.parse((await call("think", args)).content[0]!.text);
    expect(operator.reason).toContain("default-OFF");

    process.env["MEMRAIN_TENANT_FAIL_CLOSED"] = "1";
    const res = await call("think", args, emptyGrant);
    expect(leakedToken(res, args, [...TENANT_B_TOKENS, ...TENANT_A_TOKENS])).toBeUndefined();
    const out = JSON.parse(res.content[0]!.text);
    expect(out.error).toBe("permission_denied");
    expect(out.synthesis).toBeUndefined();
  });
});

// Runs last: it turns the brain into a team brain whose members own A and B.
describe("team brain: members' personal sources never cross", () => {
  const who = { actor: "matrix", via: "cli" } as const;
  const memberA: AuthInfo = { ...auth(A), memberId: "member-a" };
  const memberB: AuthInfo = { ...auth(B), memberId: "member-b" };
  const owner: AuthInfo = { token: "tok-owner", clientId: "client-owner", scopes: ["read", "write"], isPublic: false, memberId: "team-owner" };
  const unbound: AuthInfo = { token: "tok-unbound", clientId: "client-unbound", scopes: ["read", "write"], isPublic: false };

  beforeAll(async () => {
    const e = storage.engine();
    await registerSource(e, { id: "owner-own", kind: "vault", pathPrefix: "/owner-own" });
    await seedMember(e, "member-a", { personalSource: A }, who);
    await seedMember(e, "member-b", { personalSource: B }, who);
    await seedMember(e, "team-owner", { personalSource: "owner-own" }, who);
    await setOwner(e, "team-owner");
  });

  for (const row of byMode("isolated")) {
    it(row.name, async () => {
      delete process.env["MEMRAIN_TENANT_FAIL_CLOSED"];
      const args = argsFor(row);
      const ownArgs = ownArgsFor(row);
      if (row.name !== "code_blast" && row.name !== "code_flow" && leakedToken(await call(row.name, ownArgs, memberA), ownArgs, row.own ? [row.own] : TENANT_A_TOKENS) === undefined) {
        throw new Error(`OVER-FILTERED: member A sees none of its own data through ${row.name} on a team brain`);
      }
      const shapes: Array<[string, AuthInfo, Record<string, unknown>, readonly string[]]> = [
        ["member A", memberA, args, TENANT_B_TOKENS],
        ["member B", memberB, ownArgs, TENANT_A_TOKENS],
        ["owner, B's side", owner, args, TENANT_B_TOKENS],
        ["owner, A's side", owner, ownArgs, TENANT_A_TOKENS],
        ["unbound key, B's side", unbound, args, TENANT_B_TOKENS],
        ["unbound key, A's side", unbound, ownArgs, TENANT_A_TOKENS],
      ];
      for (const [label, authInfo, rowArgs, tokens] of shapes) {
        const leaked = leakedToken(await call(row.name, rowArgs, authInfo), rowArgs, tokens);
        expect({ caller: label, leaked }).toEqual({ caller: label, leaked: undefined });
      }
    });
  }
});

// Runs after the team brain block: B is moved off member B and shared, as a
// team mailbox, with one group. Both keys come from the real token verifier.
describe("team brain: a group-shared mailbox is read by its group and the owner only", () => {
  const who = { actor: "matrix", via: "cli" } as const;
  const owner: AuthInfo = { token: "tok-owner", clientId: "client-owner", scopes: ["read", "write"], isPublic: false, memberId: "team-owner" };
  let inGroup: AuthInfo;
  let outside: AuthInfo;

  async function memberKey(member: string, source: string, reads: string[]): Promise<AuthInfo> {
    const e = storage.engine();
    const token = `memrain_matrix_${member}_token`;
    await e.query(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb)`,
      [member, createHash("sha256").update(token).digest("hex"), { source_id: source }],
    );
    await bindCredential(e, member, { kind: "token", id: member }, who);
    await readsExactly(e, { kind: "token", id: member }, reads);
    return { ...(await new OAuthProvider({ engine: e }).verifyAccessToken(token)), isPublic: false };
  }

  beforeAll(async () => {
    const e = storage.engine();
    for (const id of ["b-own", "in-own", "out-own"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
    // member B takes b-own as its own: B leaves its personal collection, b-own enters it, in one transaction.
    await e.transaction(async (tx) => {
      await tx.query(`UPDATE members SET personal_source_id = 'b-own' WHERE id = 'member-b'`);
      await tx.query(`UPDATE sources SET collection_id = NULL WHERE id = $1`, [B]);
      await settleHeldSource(tx, "b-own", who);
    });
    await e.query(`UPDATE sources SET kind = 'mailbox' WHERE id = $1`, [B]);
    await seedMember(e, "mail-in", { personalSource: "in-own" }, who);
    await seedMember(e, "mail-out", { personalSource: "out-own" }, who);
    await seedGroup(e, "mailbox");
    await groupReads(e, "mailbox", [B]);
    await seedGroupMember(e, "mailbox", "mail-in");
    inGroup = await memberKey("mail-in", "in-own", ["in-own", B]);
    outside = await memberKey("mail-out", "out-own", ["out-own"]);
    expect(inGroup.allowedSources).toEqual(["in-own", B]);
    expect(outside.allowedSources).toEqual(["out-own"]);
  });

  for (const row of byMode("isolated")) {
    it(row.name, async () => {
      delete process.env["MEMRAIN_TENANT_FAIL_CLOSED"];
      const args = argsFor(row);
      const ownArgs = ownArgsFor(row);
      // The graph rows start at the gateway page, which lives in A, a member's personal source: lineage closes
      // every edge touching it to everyone but member A, so only their negative shapes apply here.
      const startsInA = JSON.stringify(row.args).includes(GATEWAY);
      if (row.name !== "code_blast" && row.name !== "code_flow" && !startsInA) {
        for (const [label, authInfo] of [["member in the group", inGroup], ["owner", owner]] as const) {
          if (leakedToken(await call(row.name, args, authInfo), args, TENANT_B_TOKENS) === undefined) {
            throw new Error(`OVER-FILTERED: the ${label} sees none of the group mailbox through ${row.name}`);
          }
        }
      }
      const shapes: Array<[string, AuthInfo, Record<string, unknown>, readonly string[]]> = [
        ["member outside the group", outside, args, TENANT_B_TOKENS],
        ["member in the group, A's side", inGroup, ownArgs, TENANT_A_TOKENS],
      ];
      for (const [label, authInfo, rowArgs, tokens] of shapes) {
        const leaked = leakedToken(await call(row.name, rowArgs, authInfo), rowArgs, tokens);
        expect({ caller: label, leaked }).toEqual({ caller: label, leaked: undefined });
      }
    });
  }
});

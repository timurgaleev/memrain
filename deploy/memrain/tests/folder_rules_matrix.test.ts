/**
 * Folder rules across every MCP operation: the "folder-denied member" shape.
 *
 * The two-tenant seed (helpers/tenant_seed.ts) is read by callers whose grant
 * holds BOTH sources, and folder rules inside source B cover every slug, file
 * and document B's data lives under. So no source boundary separates the
 * callers from B's data: only the rules do. For every isolated row of the
 * isolation matrix:
 *
 *   the operator CLI sees tenant-B data (else the row is VACUOUS)
 *   member B, a listed reader, sees it too (else the rules OVER-FILTER)
 *   member A sees its own side through the same read
 *   none of these reads B's restricted data:
 *     member A, folder-denied      reads A and B, named by no rule
 *     a grouped member             in a group the rules do not name
 *     an unbound key               reads A and B, no member at all
 *     the owner                    named by no rule, owner opt-in off
 *
 * With rules switched off the same rules are stored but not enforced, and the
 * owner opt-in (`access.owner_reads_restricted`) lets the owner read them.
 * A leak is a restricted token anywhere in the serialized result, except one
 * the caller passed in itself.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { addFact } from "../src/core/facts.ts";
import { dispatchTool, type ToolCallResult } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { PROVENANCE_COMPLETE_KEY } from "../src/core/member-isolation.ts";
import { addRule, recordLineageRefs, setFolderRulesEnabled, setOwnerReadsRestricted } from "../src/core/folder-rules.ts";
import { putPage } from "../src/core/pages.ts";
import { indexPageIntoSearch } from "../src/core/page-index.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { answerReadable, recordAnswerEvidence } from "../src/core/chat/chat-access.ts";
import { appendChatMessage, createChatThread, OPERATOR_CHAT_OWNER } from "../src/core/chat/store.ts";
import { A, B, ENTITY_SLUG, seedTenantContract } from "./helpers/tenant_seed.ts";
import { MATRIX, type MatrixRow, TENANT_A_TOKENS, TENANT_B_TOKENS } from "./fixtures/tenant_isolation_matrix.ts";
import { seedGroup, seedGroupMember, seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(120000);

let tmp: string;
let storage: Storage;
let factIdA = 0;
let factIdB = 0;

const DAY = 86_400_000;
const recentDate = new Date(Date.now() - 2 * DAY).toISOString().slice(0, 10);
const nextYear = new Date(`${recentDate}T00:00:00Z`);
nextYear.setUTCFullYear(nextYear.getUTCFullYear() + 1);
const nextYearDate = nextYear.toISOString().slice(0, 10);
const PLACEHOLDERS: Record<string, unknown> = { $recentDate: recentDate, $nextYearDate: nextYearDate };

// The source itself is not restricted, only what lives under the rules: its id and root may show.
const RESTRICTED = TENANT_B_TOKENS.filter((t) => t !== "tenantB" && t !== "/tenant-b");
const OWN = TENANT_A_TOKENS.filter((t) => t !== "tenantA" && t !== "/tenant-a");

const both = { allowedSources: [A, B], sourceId: A, scopes: ["read", "write"], isPublic: false } as const;
const memberA: AuthInfo = { ...both, allowedSources: [...both.allowedSources], scopes: [...both.scopes], token: "tok-fa", clientId: "client-fa", memberId: "folder-a" };
const memberB: AuthInfo = { ...both, allowedSources: [...both.allowedSources], scopes: [...both.scopes], token: "tok-fb", clientId: "client-fb", sourceId: B, memberId: "folder-b" };
const grouped: AuthInfo = { ...both, allowedSources: [...both.allowedSources], scopes: [...both.scopes], token: "tok-fg", clientId: "client-fg", memberId: "folder-g" };
const unbound: AuthInfo = { ...both, allowedSources: [...both.allowedSources], scopes: [...both.scopes], token: "tok-fu", clientId: "client-fu" };
const owner: AuthInfo = { token: "tok-fo", clientId: "client-fo", scopes: ["read", "write"], isPublic: false, memberId: "folder-owner" };
const embedQuery = async (text: string) => deterministicEmbed(text);

// Reads whose isolation-matrix arguments return only what the caller passed in: here they ask for the content.
const ARG_OVERRIDES: Record<string, Record<string, unknown>> = {
  page_versions: { include_body: true },
};

function argsFor(row: { name: string; args: Record<string, unknown> }): Record<string, unknown> {
  return Object.fromEntries(Object.entries({ ...row.args, ...ARG_OVERRIDES[row.name] }).map(([k, v]) => {
    if (v === "$factIdB") return [k, factIdB];
    return [k, typeof v === "string" && v in PLACEHOLDERS ? PLACEHOLDERS[v] : v];
  }));
}

function ownArgsFor(row: { name: string; args: Record<string, unknown> }): Record<string, unknown> {
  return Object.fromEntries(Object.entries(argsFor(row)).map(([k, v]) => {
    if (row.args[k] === "$factIdB") return [k, factIdA];
    return [k, typeof v === "string" ? v.replace("team-b/", "team-a/").replace(B, A) : v];
  }));
}

async function call(name: string, args: Record<string, unknown>, authInfo?: AuthInfo): Promise<ToolCallResult> {
  return dispatchTool(storage, { name, arguments: args }, authInfo ? { authInfo, embedQuery } : { embedQuery });
}

function leaked(result: ToolCallResult, args: Record<string, unknown>, tokens: readonly string[]): string | undefined {
  const echoed = JSON.stringify(args).toLowerCase();
  const body = JSON.stringify(result).toLowerCase();
  return tokens.find((t) => !echoed.includes(t.toLowerCase()) && body.includes(t.toLowerCase()));
}

/** Every slug, file and document B's seeded data lives under. */
const B_FOLDERS = ["team-b/", "vault-b/", "search-b/", "people/", "shared/"];
const B_PAGES = ["hub-b", "spoke-b1", "spoke-b2", "spoke-b3", "claim-b1", "claim-b2", "notes"];

async function seedExtras(): Promise<void> {
  for (const [who, tag] of [[A, "AAA"], [B, "BBB"]] as const) {
    const writer: AuthInfo = { token: `tok-${who}`, clientId: `client-${who}`, scopes: ["read", "write"], sourceId: who, allowedSources: [who], isPublic: false };
    const slug = who === A ? "team-a/alice" : "team-b/alice";
    await call("put_raw_data", { slug, source: "matrix", data: { note: `${tag}_RAW_note` } }, writer);
    await call("log_ingest", { source_type: "matrix", source_ref: "ingest-ref", summary: "ingest summary", pages_updated: [slug] }, writer);
    await call("ontology_propose", { entity: ENTITY_SLUG, dimension: "role", value: `${tag}_ONTO_first`, visibility: "world" }, writer);
    await call("ontology_propose", { entity: ENTITY_SLUG, dimension: "role", value: `${tag}_ONTO_second`, visibility: "world" }, writer);
    // Two notes disagree about one trait.
    await call("ontology_propose", { entity: ENTITY_SLUG, dimension: "employer", value: `${tag}_ONTO_now`, source: slug, visibility: "world" }, writer);
    await call("ontology_propose", { entity: ENTITY_SLUG, dimension: "employer", value: `${tag}_ONTO_before`, source: who === A ? "hub-a" : "hub-b", valid_from: "2020-01-01", visibility: "world" }, writer);
    await call("add_tag", { slug, tag: `${tag}_TAG_label` }, writer);
    await call("add_timeline_event", { slug, occurred_at: `${recentDate}T12:00:00Z`, event: `${tag}_EVENT_recent` }, writer);
    const kept = await call("add_fact", { entity_slug: slug, fact: `${tag}_FACT_current`, visibility: "world" }, writer);
    const old = await call("add_fact", { entity_slug: slug, fact: `${tag}_FACT_retired`, visibility: "world" }, writer);
    const id = (r: ToolCallResult) => Number(JSON.parse(r.content[0]!.text).id);
    await storage.engine().query(`UPDATE entity_facts SET forgotten_at = NOW(), superseded_by = $2 WHERE id = $1`, [id(old), id(kept)]);
    await addFact(storage, { entity_slug: ENTITY_SLUG, fact: `${tag}_FACT_world`, source_id: who, visibility: "world" });
    await addFact(storage, { entity_slug: ENTITY_SLUG, fact: `kangaroo ${tag}_QUERY_FACT`, source_id: who, visibility: "world" });
    await storage.engine().query(
      `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, opened_at, last_activity_at)
       VALUES ($1, 'matrix', 'unanswered_inbound', 'deterministic', 'mail', $2, $3, NOW(), NOW())`,
      [who, slug, `Reply owed: "${tag}_LOOP_subject"`],
    );
  }
  await call("chronicle_backfill", {});
  // A page a model wrote in an open folder of B from B's restricted notes: its own place passes every rule, what
  // it was built from does not, so it and its search mirror are closed wherever team-b/alice is.
  const summary = { slug: "open-b/summary", title: "Summary", markdown_body: "BBB_MODEL_summary of the alice notes", source_id: B };
  await putPage(storage, { ...summary, written_by: "think", written_by_principal: "operator" });
  await indexPageIntoSearch(storage, summary, { embedFn: embedQuery });
  await recordLineageRefs(storage.engine(), "page", summary.slug, { pages: ["team-b/alice"], takes: [], facts: [], events: [] });
  // Links to pages that do not exist yet: B's name restricted targets from restricted pages.
  await storage.engine().query(
    `INSERT INTO wanted_links (source_id, from_slug, target_slug, surface) VALUES ($1, 'team-a/alice', 'aaa-wanted-plan', 'AAA wanted'),
       ($2, 'team-b/alice', 'team-b/bbb-wanted-plan', 'BBB wanted')`, [A, B]);
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-folder-matrix-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  ({ factIdA, factIdB } = await seedTenantContract(storage));
  await storage.engine().query("UPDATE entity_facts SET visibility = 'world' WHERE id = ANY($1::bigint[])", [[factIdA, factIdB]]);
  await seedExtras();
  const e = storage.engine();
  const who = { actor: "matrix", via: "cli" } as const;
  for (const m of ["folder-a", "folder-b", "folder-g", "folder-owner"]) await seedMember(e, m, {}, who);
  await setOwner(e, "folder-owner");
  await seedGroup(e, "outsiders");
  await seedGroupMember(e, "outsiders", "folder-g");
  // Four enabled members make a team brain; nothing here has an unrecorded origin.
  await e.query(`INSERT INTO config (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO NOTHING`, [PROVENANCE_COMPLETE_KEY]);
  const rules = { actor: "matrix", via: "cli" } as const;
  // The switch needs the internal ingress closed (core/folder-rules.ts).
  const env = { MEMRAIN_INTERNAL_TOKEN: "matrix-internal" };
  for (const prefix of B_FOLDERS) await addRule(e, { source: B, prefix, readers: ["member:folder-b"] }, rules);
  for (const slug of B_PAGES) await addRule(e, { source: B, slug, readers: ["member:folder-b"] }, rules);
  await setFolderRulesEnabled(storage.engine(), true, rules, env);
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const isolated = MATRIX.filter((r): r is Extract<MatrixRow, { mode: "isolated" }> => r.mode === "isolated");
// Rows whose only tenant-B content is the source itself (its id, its counts): the source is not restricted.
const SOURCE_LEVEL = new Set(["sources_list", "sources_status", "source_health"]);

describe("folder-denied callers read nothing under source B's rules", () => {
  for (const row of isolated) {
    it(row.name, async () => {
      const args = argsFor(row);
      const ownArgs = ownArgsFor(row);
      const sees = async (rowArgs: Record<string, unknown>, tokens: readonly string[], authInfo?: AuthInfo) =>
        leaked(await call(row.name, rowArgs, authInfo), rowArgs, tokens) !== undefined;
      const special = row.name === "code_blast" || row.name === "code_flow";
      if (!special && !SOURCE_LEVEL.has(row.name)) {
        if (!(await sees(args, RESTRICTED))) throw new Error(`VACUOUS: the operator sees no restricted data through ${row.name}`);
        if (!(await sees(args, RESTRICTED, memberB))) throw new Error(`OVER-FILTERED: member B, a listed reader, sees none of it through ${row.name}`);
        if (!(await sees(ownArgs, row.own ? [row.own] : OWN, memberA))) throw new Error(`OVER-FILTERED: member A sees none of its own data through ${row.name}`);
      }
      const shapes: Array<[string, AuthInfo]> = [
        ["folder-denied member", memberA],
        ["member in an unnamed group", grouped],
        ["unbound key", unbound],
        ["owner, opt-in off", owner],
      ];
      for (const [label, authInfo] of shapes) {
        const hit = leaked(await call(row.name, args, authInfo), args, RESTRICTED);
        expect({ caller: label, leaked: hit }).toEqual({ caller: label, leaked: undefined });
      }
      // The internal /mcp ingress reads as the owner, not as the CLI on the brain host.
      const internal = leaked(await dispatchTool(storage, { name: row.name, arguments: args }, { embedQuery, mcpIngress: true }), args, RESTRICTED);
      expect({ caller: "internal /mcp ingress", leaked: internal }).toEqual({ caller: "internal /mcp ingress", leaked: undefined });
    });
  }
});

// One row per tool is the matrix's rule; a tool that reads in a second way is checked here.
describe("the second form of a read", () => {
  const forms: Array<[string, Record<string, unknown>, Record<string, unknown> | null]> = [
    ["page_get", { slugs: ["team-b/alice", "team-a/alice"] }, { slugs: ["team-a/alice"] }],
    ["page_list", { name: "alice", limit: 50 }, { name: "alice", limit: 50 }],
    ["find_contradictions", { entity_slug: ENTITY_SLUG }, null],
  ];
  for (const [tool, args, ownArgs] of forms) {
    it(`${tool} ${JSON.stringify(args)}`, async () => {
      if (leaked(await call(tool, args), args, RESTRICTED) === undefined) throw new Error("VACUOUS: the operator sees no restricted data");
      if (leaked(await call(tool, args, memberB), args, RESTRICTED) === undefined) throw new Error("OVER-FILTERED: member B sees none of it");
      if (ownArgs && leaked(await call(tool, ownArgs, memberA), ownArgs, OWN) === undefined) throw new Error("OVER-FILTERED: member A sees none of its own");
      for (const authInfo of [memberA, grouped, unbound, owner]) {
        expect(leaked(await call(tool, args, authInfo), args, RESTRICTED)).toBeUndefined();
      }
    });
  }
});

describe("rows the isolation matrix cannot seed", () => {
  // Value: protects=wanted_pages names no target and no linking page a rule closes to the caller; fails_when=the
  // wanted-links read lacks the folder test on its from-page or its target.
  it("wanted_pages", async () => {
    const tokens = ["bbb-wanted-plan", "BBB wanted"];
    expect(leaked(await call("wanted_pages", {}), {}, tokens)).toBeDefined();
    expect(leaked(await call("wanted_pages", {}, memberB), {}, tokens)).toBeDefined();
    expect(leaked(await call("wanted_pages", {}, memberA), {}, ["aaa-wanted-plan"])).toBeDefined();
    for (const authInfo of [memberA, grouped, unbound, owner]) expect(leaked(await call("wanted_pages", {}, authInfo), {}, tokens)).toBeUndefined();
  });
});

describe("counts and stored answers under the rules", () => {
  const onlyA: AuthInfo = { ...memberA, allowedSources: [A] };
  const bRow = (r: ToolCallResult) => (JSON.parse(r.content[0]!.text).perSource as Array<{ source_id: string; document_count: number }> | undefined)
    ?.find((x) => x.source_id === B);

  // Value: protects=per-source counts and lag tell a folder-denied caller nothing about the rows the rules close to
  // it; fails_when=get_brain_identity, source_health or sources_status count covered documents, chunks or pages.
  it("get_brain_identity, source_health and sources_status count only what the caller may read", async () => {
    const counts = (r: ToolCallResult) => {
      const { documents, chunks, embeddings, pages } = JSON.parse(r.content[0]!.text);
      return { documents, chunks, embeddings, pages };
    };
    expect(counts(await call("get_brain_identity", {}, memberA))).toEqual(counts(await call("get_brain_identity", {}, onlyA)));
    expect(counts(await call("get_brain_identity", {}, memberB)).pages).toBeGreaterThan(counts(await call("get_brain_identity", {}, onlyA)).pages);
    const op = counts(await call("get_brain_identity", {}));
    expect(counts(await call("get_brain_identity", {}, owner)).pages).toBeLessThan(op.pages);
    expect(bRow(await call("source_health", {}))?.document_count ?? 0).toBeGreaterThan(0);
    expect(bRow(await call("source_health", {}, memberB))?.document_count ?? 0).toBeGreaterThan(0);
    // B's only document outside every rule is the mirror of a page built from restricted notes: it counts for
    // nobody the notes are closed to.
    for (const authInfo of [memberA, grouped, unbound]) expect(bRow(await call("source_health", {}, authInfo))?.document_count ?? 0).toBe(0);
    const search = await call("search", { q: "BBB_MODEL_summary alice notes" }, memberB);
    expect(JSON.stringify(search)).toContain("BBB_MODEL_summary");
    // An unscoped owner key gets no whole-brain roll-up under the rules.
    expect(JSON.parse((await call("source_health", {}, owner)).content[0]!.text).health).toBeUndefined();
    const status = (r: ToolCallResult) => JSON.parse(r.content[0]!.text).health?.document_count ?? 0;
    expect(status(await call("sources_status", { id: B }, memberB))).toBeGreaterThan(0);
    expect(status(await call("sources_status", { id: B }, memberA))).toBe(0);
  });

  // Value: protects=a stored answer is withheld from its owner once a folder rule closes a fact or timeline row it
  // read, as for pages and takes; fails_when=the evidence recheck tests facts and events only by source.
  it("a stored answer whose fact or timeline evidence a rule closes is withheld", async () => {
    const e = storage.engine();
    const ev = (await e.query<{ id: string }>(`SELECT id::text AS id FROM timeline_events WHERE source_id = $1 ORDER BY id LIMIT 1`, [B])).rows[0]!;
    const chatOwner = { key: OPERATOR_CHAT_OWNER, sourceId: "default", spendId: OPERATOR_CHAT_OWNER };
    const thread = await createChatThread(e, chatOwner, "evidence");
    const answerWith = async (evidence: { facts?: number[]; events?: number[] }) => {
      const id = await appendChatMessage(e, thread, { role: "assistant", content: "an answer", status: "ok" });
      await recordAnswerEvidence(e, id, { pages: [], takes: [], facts: evidence.facts ?? [], events: evidence.events ?? [] });
      return id;
    };
    const fromFact = await answerWith({ facts: [factIdB] });
    const fromEvent = await answerWith({ events: [Number(ev.id)] });
    const fromA = await answerWith({ facts: [factIdA] });
    expect(await answerReadable(e, OPERATOR_CHAT_OWNER, fromFact, [])).toBe(false);
    expect(await answerReadable(e, OPERATOR_CHAT_OWNER, fromEvent, [])).toBe(false);
    expect(await answerReadable(e, OPERATOR_CHAT_OWNER, fromA, [])).toBe(true);
    await setOwnerReadsRestricted(e, true);
    try {
      expect(await answerReadable(e, OPERATOR_CHAT_OWNER, fromFact, [])).toBe(true);
      expect(await answerReadable(e, OPERATOR_CHAT_OWNER, fromEvent, [])).toBe(true);
    } finally {
      await setOwnerReadsRestricted(e, false);
    }
  });

  // Value: protects=the internal /mcp ingress passes the rules only through the owner opt-in, while the CLI on the
  // brain host reads everything; fails_when=an internal-token peer is exempted like the host CLI.
  it("the internal /mcp ingress reads restricted folders only with the owner opt-in", async () => {
    const args = { slug: "team-b/alice" };
    const internal = () => dispatchTool(storage, { name: "page_get", arguments: args }, { embedQuery, mcpIngress: true });
    expect(leaked(await internal(), {}, ["BBB_SECRET_NOTES_BODY"])).toBeUndefined();
    expect(leaked(await call("page_get", args), {}, ["BBB_SECRET_NOTES_BODY"])).toBe("BBB_SECRET_NOTES_BODY");
    // Whole-brain counts are not served to it at all while the rules restrict it.
    for (const name of ["stats", "get_status_snapshot", "run_doctor"]) {
      const r = await dispatchTool(storage, { name, arguments: {} }, { embedQuery, mcpIngress: true });
      expect(r.content[0]!.text).toContain("permission_denied");
    }
    expect((await call("stats", {})).isError ?? false).toBe(false);
    // missing_term_pages counts pages past the rules, so it is the host CLI's alone.
    const search = async (q: string, viaIngress: boolean) => JSON.parse((viaIngress
      ? await dispatchTool(storage, { name: "search", arguments: { q } }, { embedQuery, mcpIngress: true })
      : await call("search", { q })).content[0]!.text) as Record<string, unknown>;
    const restricted = await search("BBB_SECRET_NOTES_BODY zzqqx", true);
    expect(restricted["missing_from_results"]).toContain("zzqqx");
    expect(restricted["missing_term_pages"]).toBeUndefined();
    expect((await search("zzqqx", false))["missing_term_pages"]).toEqual({ zzqqx: 0 });
    await setOwnerReadsRestricted(storage.engine(), true);
    try {
      expect(leaked(await internal(), {}, ["BBB_SECRET_NOTES_BODY"])).toBe("BBB_SECRET_NOTES_BODY");
    } finally {
      await setOwnerReadsRestricted(storage.engine(), false);
    }
  });
});

describe("the switch and the owner opt-in", () => {
  it("the owner reads restricted folders only with access.owner_reads_restricted", async () => {
    const e = storage.engine();
    const args = { slug: "team-b/alice" };
    expect(leaked(await call("page_get", args, owner), {}, ["BBB_SECRET_NOTES_BODY"])).toBeUndefined();
    await setOwnerReadsRestricted(e, true);
    try {
      expect(leaked(await call("page_get", args, owner), {}, ["BBB_SECRET_NOTES_BODY"])).toBe("BBB_SECRET_NOTES_BODY");
      // The opt-in is the owner's: a member still reads nothing under the rules.
      expect(leaked(await call("page_get", args, memberA), {}, ["BBB_SECRET_NOTES_BODY"])).toBeUndefined();
    } finally {
      await setOwnerReadsRestricted(e, false);
    }
  });

  it("rules stored while the switch is off restrict nothing", async () => {
    const who = { actor: "matrix", via: "cli" } as const;
    await setFolderRulesEnabled(storage.engine(), false, who);
    try {
      expect(leaked(await call("page_get", { slug: "team-b/alice" }, memberA), {}, ["BBB_SECRET_NOTES_BODY"])).toBe("BBB_SECRET_NOTES_BODY");
    } finally {
      await setFolderRulesEnabled(storage.engine(), true, who, { MEMRAIN_INTERNAL_TOKEN: "matrix-internal" });
    }
    expect(leaked(await call("page_get", { slug: "team-b/alice" }, memberA), {}, ["BBB_SECRET_NOTES_BODY"])).toBeUndefined();
  });
});

// Value: protects=a body written while a page lived in a closed folder stays closed after the page is moved out of it;
// fails_when=page_get {version}, page_versions {include_body} or page_revert is judged by where the page is now;
// why_new=the rows above read pages that are still in a closed folder.
describe("the history of a page moved out of a closed folder", () => {
  const slug = "open-b/moved";
  const old = "BBB_SECRET_old_body";
  const reason = "BBB_SECRET_old_reason";
  const writerB: AuthInfo = { ...memberA, sourceId: B };
  beforeAll(async () => {
    await call("page_put", { slug: "people/moved", markdown_body: old }, memberB);
    await call("page_rename", { from: "people/moved", to: slug, expected_version: 1 }, memberB);
    await call("page_put", { slug, markdown_body: "open body", reason }, memberB);
  });

  it("is listed without the reasons of its changes to a caller a rule closes", async () => {
    expect(leaked(await call("page_versions", { slug }, memberB), {}, [reason])).toBe(reason);
    for (const authInfo of [memberA, writerB, grouped, unbound, owner]) {
      const r = await call("page_versions", { slug }, authInfo);
      expect(leaked(r, {}, [reason])).toBeUndefined();
      expect(JSON.parse(r.content[0]!.text).versions.length).toBeGreaterThan(1);
    }
  });

  it("is refused to a caller a rule in that source closes, its writers included", async () => {
    const reads: Array<[string, Record<string, unknown>]> = [["page_get", { slug, version: 1 }], ["page_versions", { slug, include_body: true }]];
    for (const [name, args] of reads) {
      expect(leaked(await call(name, args), {}, [old])).toBe(old);
      expect(leaked(await call(name, args, memberB), {}, [old])).toBe(old);
      for (const authInfo of [memberA, writerB, grouped, unbound, owner]) {
        const r = await call(name, args, authInfo);
        expect(leaked(r, {}, [old])).toBeUndefined();
        expect(r.content[0]!.text).toContain("permission_denied");
      }
      const internal = await dispatchTool(storage, { name, arguments: args }, { embedQuery, mcpIngress: true });
      expect(internal.content[0]!.text).toContain("permission_denied");
    }
    expect(leaked(await call("page_get", { slug }, memberA), {}, ["open body"])).toBe("open body");
    expect((await call("page_versions", { slug }, memberA)).isError ?? false).toBe(false);
  });

  it("cannot be brought back by page_revert either", async () => {
    const r = await call("page_revert", { slug, version: 1 }, writerB);
    expect(r.content[0]!.text).toContain("permission_denied");
    expect(leaked(await call("page_get", { slug }, writerB), {}, [old])).toBeUndefined();
    expect(JSON.parse((await call("page_revert", { slug, version: 1 }, memberB)).content[0]!.text).reverted).toBe(true);
  });
});

// Value: protects=no operation of the internal /mcp ingress reads a source another member holds, with no folder rule
// in force; fails_when=the internal token reads a team brain as the host CLI; why_new=the rows above test the rules only.
describe("a member's own source on the internal /mcp ingress, rules off", () => {
  beforeAll(async () => {
    await setFolderRulesEnabled(storage.engine(), false, { actor: "matrix", via: "cli" });
    await storage.engine().query("UPDATE members SET personal_source_id = $1 WHERE id = 'folder-b'", [B]);
  });
  for (const row of isolated) {
    it(row.name, async () => {
      const args = argsFor(row);
      expect(leaked(await dispatchTool(storage, { name: row.name, arguments: args }, { embedQuery, mcpIngress: true }), args, TENANT_B_TOKENS)).toBeUndefined();
    });
  }
});

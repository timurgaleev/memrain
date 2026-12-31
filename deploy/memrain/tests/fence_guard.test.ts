/**
 * A page write of a less trusted writer never changes or drops a fact or take
 * row a more trusted one put there: the row stays, the answer names it, and a
 * proposal waits for the owner (core/fence-guard.ts, migration 261).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { deletePage, getPage, putPage, renamePage } from "../src/core/pages.ts";
import { purgeDeletedPages } from "../src/core/pages-purge.ts";
import { parseFactsFence, renderFactsFence, type ParsedFact } from "../src/core/facts-fence.ts";
import { parseTakesFence, renderTakesFence, type ParsedFenceTake } from "../src/core/synthesis/takes-fence.ts";
import { decideTrustProposal, listTrustProposals } from "../src/core/trust-proposals.ts";

const agent = { token: "t", clientId: "bot", scopes: ["read", "write"], isPublic: false, sourceId: "default", takesHolders: ["*"] };
const fact = (rowNum: number, claim: string, more: Partial<ParsedFact> = {}): ParsedFact => ({ rowNum, claim, confidence: 1, kind: "fact", active: true, ...more });
const take = (rowNum: number, claim: string, more: Partial<ParsedFenceTake> = {}): ParsedFenceTake =>
  ({ rowNum, claim, kind: "take", holder: "world", weight: 0.5, active: true, ...more });
const facts = (...rows: ParsedFact[]) => `# Page\n\n## Facts\n\n${renderFactsFence(rows)}\n`;
const takes = (...rows: ParsedFenceTake[]) => `# Page\n\n## Takes\n\n${renderTakesFence(rows)}\n`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`fence guard (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  beforeAll(async () => { db = await open(); });
  afterAll(async () => { await db.close(); });

  const call = async (tool: string, args: Record<string, unknown>, as?: typeof agent) => {
    const r = await dispatchTool(db.storage, { name: tool, arguments: args }, as ? { authInfo: as as never } : {});
    return { isError: r.isError === true, body: JSON.parse(r.content[0]!.text) };
  };
  const bodyOf = async (slug: string) => (await getPage(db.storage, slug))!.markdown_body;
  const claims = async (slug: string) => parseFactsFence(await bodyOf(slug)).map((f) => [f.rowNum, f.claim, f.active] as const);
  const stored = async (slug: string) => (await db.storage.engine().query<{ row_num: number; fact: string }>(
    "SELECT row_num, fact FROM entity_facts WHERE source_markdown_slug = $1 AND forgotten_at IS NULL ORDER BY row_num", [slug])).rows.map((r) => [r.row_num, r.fact]);
  const storedTakes = async (slug: string) => (await db.storage.engine().query<{ row_num: number; claim_text: string; active: boolean }>(
    "SELECT row_num, claim_text, active FROM synth_takes WHERE source_ref = $1 ORDER BY row_num", [slug])).rows.map((r) => [r.row_num, r.claim_text, r.active]);
  const waiting = async (slug: string) => (await listTrustProposals(db.storage.engine())).filter((p) => p.entity_slug === slug);

  it("keeps an owner's fact an agent's page_put changed, saves the rest, and a retry files nothing more", async () => {
    await call("page_put", { slug: "projects/budget", markdown_body: facts(fact(1, "Budget is 10"), fact(2, "Lead is Ana")) });
    const body = facts(fact(1, "Budget is 99"), fact(2, "Lead is Ana"), fact(3, "Kickoff was in May")).replace("# Page", "# Page\n\nNew text.");
    const first = await call("page_put", { slug: "projects/budget", markdown_body: body, force: true }, agent);
    expect(first.isError).toBe(false);
    expect(await claims("projects/budget")).toEqual([[1, "Budget is 10", true], [2, "Lead is Ana", true], [3, "Kickoff was in May", true]]);
    expect(await stored("projects/budget")).toEqual([[1, "Budget is 10"], [2, "Lead is Ana"], [3, "Kickoff was in May"]]);
    expect(await bodyOf("projects/budget")).toContain("New text.");
    const [p, ...more] = await waiting("projects/budget");
    expect(more).toEqual([]);
    expect(p).toMatchObject({ guard: "page_row", action: "supersede_fact", fence: "facts", row_num: 1, target_id: null,
      old_tier: "owner", new_tier: "agent", old_fact: "Budget is 10", new_fact: "Budget is 99", proposer_principal: "client:bot" });
    expect(first.body.kept_rows).toEqual([{ fence: "facts", row: 1, proposal_id: p!.id }]);
    expect(first.body.warnings.join()).toContain("waits for the brain owner's decision");

    const again = await call("page_put", { slug: "projects/budget", markdown_body: body, force: true }, agent);
    expect(again.body).toMatchObject({ changed: false, version_n: first.body.version_n, kept_rows: first.body.kept_rows });
    expect(await waiting("projects/budget")).toHaveLength(1);
    // The agent's own row is the agent's to change.
    const own = await call("page_put", { slug: "projects/budget", markdown_body: (await bodyOf("projects/budget")).replace("in May", "in June"), force: true }, agent);
    expect(own.body.kept_rows).toBeUndefined();
    expect((await stored("projects/budget"))[2]).toEqual([3, "Kickoff was in June"]);
  });

  it("accepting writes what the agent asked for; the owner's own edit wins at once and makes a proposal stale", async () => {
    const [p] = await waiting("projects/budget");
    expect((await decideTrustProposal(db.storage.engine(), p!.id, "accept", "operator")).status).toBe("accepted");
    expect((await stored("projects/budget"))[0]).toEqual([1, "Budget is 99"]);
    expect((await claims("projects/budget"))[0]).toEqual([1, "Budget is 99", true]);
    expect((await decideTrustProposal(db.storage.engine(), p!.id, "reject", "operator")).status).toBe("already_decided");
    const left = await db.storage.engine().query<{ proposed_row: unknown }>("SELECT proposed_row FROM trust_proposals WHERE id = $1", [p!.id]);
    expect(left.rows[0]!.proposed_row).toBeNull();

    await call("page_put", { slug: "projects/budget", markdown_body: (await bodyOf("projects/budget")).replace("is 99", "is 50"), force: true }, agent);
    const [q] = await waiting("projects/budget");
    await call("page_put", { slug: "projects/budget", markdown_body: (await bodyOf("projects/budget")).replace("is 99", "is 7") });
    expect((await stored("projects/budget"))[0]).toEqual([1, "Budget is 7"]);
    expect((await decideTrustProposal(db.storage.engine(), q!.id, "accept", "operator")).status).toBe("stale");
    expect((await stored("projects/budget"))[0]).toEqual([1, "Budget is 7"]);
  });

  it("a dropped row comes back and the drop waits; turned down, it is not asked again; accepted, the row is struck", async () => {
    await call("page_put", { slug: "projects/team", markdown_body: facts(fact(1, "Ana leads"), fact(2, "Ben tests")) });
    const without = facts(fact(2, "Ben tests"));
    await call("page_put", { slug: "projects/team", markdown_body: without, force: true }, agent);
    expect(await claims("projects/team")).toEqual([[1, "Ana leads", true], [2, "Ben tests", true]]);
    const [p] = await waiting("projects/team");
    expect(p).toMatchObject({ action: "forget", guard: "page_row", row_num: 1, old_fact: "Ana leads", new_fact: null });
    expect((await decideTrustProposal(db.storage.engine(), p!.id, "reject", "operator")).status).toBe("rejected");
    const retry = await call("page_put", { slug: "projects/team", markdown_body: without, force: true }, agent);
    expect(retry.body.kept_rows).toEqual([{ fence: "facts", row: 1, proposal_id: p!.id }]);
    expect(await waiting("projects/team")).toEqual([]);

    await call("page_put", { slug: "projects/team", markdown_body: facts(fact(1, "Ana leads"), fact(2, "Ben tests", { active: false })), force: true }, agent);
    const [strike] = await waiting("projects/team");
    expect(await stored("projects/team")).toEqual([[1, "Ana leads"], [2, "Ben tests"]]);
    expect((await decideTrustProposal(db.storage.engine(), strike!.id, "accept", "operator")).status).toBe("accepted");
    expect(await stored("projects/team")).toEqual([[1, "Ana leads"]]);
  });

  it("a proposal says that accepting removes the row, and names the cells it changes when the words stay", async () => {
    const slug = "projects/words";
    await call("page_put", { slug, markdown_body: `${facts(fact(1, "Ben tests"), fact(2, "Ana leads"), fact(3, "Old rule", { active: false }))}\n## Takes\n\n${renderTakesFence([take(1, "It will ship"), take(2, "It is late")])}\n` });
    const wish = facts(fact(1, "Ben tests", { active: false }), fact(2, "Ana leads", { validUntil: "2026-01-31", confidence: 0.4 }), fact(3, "Old rule"));
    await call("page_put", { slug, markdown_body: `${wish}\n## Takes\n\n${renderTakesFence([take(1, "It will ship", { active: false }), take(2, "It is late", { holder: "brain" })])}\n`, force: true }, agent);
    const said = (await waiting(slug)).map((p) => [p.fence, p.row_num, p.action, p.old_fact === p.new_fact, p.removes, p.changes]);
    expect(said).toEqual([
      ["facts", 1, "supersede_fact", true, true, []],
      ["facts", 2, "supersede_fact", true, false, [{ field: "confidence", from: "1", to: "0.4" }, { field: "validUntil", from: null, to: "2026-01-31" }]],
      ["facts", 3, "supersede_fact", true, false, [{ field: "active", from: "no", to: "yes" }]],
      ["takes", 1, "supersede_fact", true, true, []],
      ["takes", 2, "supersede_fact", true, false, [{ field: "holder", from: "world", to: "brain" }]],
    ]);
    // What a decided row asked for is not kept, so nothing is claimed about it.
    const id = (await waiting(slug))[0]!.id;
    await decideTrustProposal(db.storage.engine(), id, "accept", "operator");
    expect((await listTrustProposals(db.storage.engine(), { status: "all" })).find((p) => p.id === id)).toMatchObject({ status: "accepted", old_fact: null, new_fact: null, removes: false, changes: [] });
  });

  // Value: protects=a strike that also edits the row names the edit, and accepting stores exactly what was named;
  // fails_when=the new words or the changed weight are left out of the proposal.
  it("a proposal that removes a row and edits it names both, as they are stored", async () => {
    const slug = "projects/strike-edit";
    await call("page_put", { slug, markdown_body: takes(take(1, "Original text", { weight: 1 })) });
    await call("page_put", { slug, markdown_body: takes(take(1, "Replacement text", { weight: 0.3, active: false })), force: true }, agent);
    const [p] = await waiting(slug);
    expect(p).toMatchObject({ removes: true, old_fact: "Original text", new_fact: "Replacement text", changes: [{ field: "weight", from: "1", to: "0.3" }] });
    expect((await decideTrustProposal(db.storage.engine(), p!.id, "accept", "admin")).status).toBe("accepted");
    expect(parseTakesFence(await bodyOf(slug)).takes[0]).toMatchObject({ claim: "Replacement text", weight: 0.3, active: false });
  });

  it("a body without the table gets the whole table back and files nothing", async () => {
    await call("page_put", { slug: "projects/prose", markdown_body: facts(fact(1, "Owner's fact")) });
    await call("page_append", { slug: "projects/prose", content: "\nMore." }, agent);
    const r = await call("page_put", { slug: "projects/prose", markdown_body: "# Rewritten as prose", force: true }, agent);
    expect(r.body.kept_rows).toEqual([{ fence: "facts", row: 1 }]);
    expect(await bodyOf("projects/prose")).toStartWith("# Rewritten as prose");
    expect(await claims("projects/prose")).toEqual([[1, "Owner's fact", true]]);
    expect(await waiting("projects/prose")).toEqual([]);
  });

  it("refuses markup that would hide the owner's rows, and says so without quoting them", async () => {
    await call("page_put", { slug: "projects/hide", markdown_body: facts(fact(1, "Owner's fact")) });
    const before = await bodyOf("projects/hide");
    const legacy = "\n<!--- memex:facts:begin -->\n| # | claim |\n|---|---|\n| 1 | other |\n<!--- memex:facts:end -->\n";
    const tries: Array<[string, Record<string, unknown>]> = [
      ["page_append", { content: legacy }],
      ["page_append", { content: `\n${renderFactsFence([fact(1, "other")])}\n` }],
      ["page_put", { markdown_body: "# Page\n\n```\nan open code block", force: true }],
      ["page_put", { markdown_body: before.replace("Owner's fact", ""), force: true }],
      ["page_put", { markdown_body: facts(fact(1, "other"), fact(1, "Owner's fact")), force: true }],
    ];
    for (const [tool, args] of tries) {
      const r = await call(tool, { slug: "projects/hide", ...args }, agent);
      expect([tool, r.body.error]).toEqual([tool, "invalid_params"]);
      expect(JSON.stringify(r.body)).not.toContain("Owner's fact");
    }
    expect(await bodyOf("projects/hide")).toBe(before);
  });

  it("holds on revert, on a new table over rows that outlived the old one", async () => {
    await call("page_put", { slug: "projects/paths", markdown_body: "# Page" }, agent);
    await call("page_put", { slug: "projects/paths", markdown_body: facts(fact(1, "Owner's fact")) });
    const back = await call("page_revert", { slug: "projects/paths", version: 1 }, agent);
    expect(back.body.kept_rows).toEqual([{ fence: "facts", row: 1 }]);
    expect(await claims("projects/paths")).toEqual([[1, "Owner's fact", true]]);

    // The owner drops the table from the text; its facts stay live, as they always did.
    await call("page_put", { slug: "projects/paths", markdown_body: "# Page as prose" });
    expect(await stored("projects/paths")).toEqual([[1, "Owner's fact"]]);
    await call("page_append", { slug: "projects/paths", content: `\n${renderFactsFence([fact(1, "Agent's fact")])}\n` }, agent);
    expect(await stored("projects/paths")).toEqual([[1, "Owner's fact"], [2, "Agent's fact"]]);
    expect(await claims("projects/paths")).toEqual([[1, "Owner's fact", true], [2, "Agent's fact", true]]);
    expect(await waiting("projects/paths")).toEqual([]);
  });

  it("two rows with one text are two rows: the owner's copy is not the agent's because the agent wrote the first", async () => {
    await call("page_put", { slug: "projects/twins", markdown_body: facts(fact(1, "Ships in May")) }, agent);
    await call("page_put", { slug: "projects/twins", markdown_body: facts(fact(1, "Ships in May"), fact(2, "Ships in May")) });
    const changed = await call("page_put", { slug: "projects/twins", markdown_body: facts(fact(1, "Ships in June"), fact(2, "Ships in July")), force: true }, agent);
    expect(changed.body.kept_rows.map((k: { row: number }) => k.row)).toEqual([2]);
    expect(await claims("projects/twins")).toEqual([[1, "Ships in June", true], [2, "Ships in May", true]]);
    await call("page_put", { slug: "projects/twins", markdown_body: facts(fact(1, "Ships in June")), force: true }, agent);
    expect(await claims("projects/twins")).toEqual([[1, "Ships in June", true], [2, "Ships in May", true]]);
  });

  it("a new number changes no author: the owner's row stays the owner's, the agent's own row stays free", async () => {
    await call("page_put", { slug: "projects/numbers", markdown_body: facts(fact(1, "Owner's fact")) });
    // As a version older than this guard stored it: the agent moved the owner's row.
    const moved = facts(fact(2, "Owner's fact"));
    const engine = db.storage.engine();
    await engine.query("UPDATE pages SET markdown_body = $1 WHERE slug = 'projects/numbers'", [moved]);
    await engine.query(`INSERT INTO page_versions (slug, version_n, hash_new, body_snapshot, compiled_truth_snapshot, source_id, written_by_principal)
      VALUES ('projects/numbers', 2, 'h', $1, '{}'::jsonb, 'default', 'client:bot')`, [moved]);
    const put = (...rows: ParsedFact[]) => call("page_put", { slug: "projects/numbers", markdown_body: facts(...rows), force: true }, agent);
    expect((await put(fact(2, "Agent's version"))).body.kept_rows).toHaveLength(1);
    // A copy the agent adds under another number is the agent's; so is a row it moves itself.
    await put(fact(2, "Owner's fact"), fact(3, "Owner's fact"), fact(4, "Agent's fact"));
    await put(fact(2, "Owner's fact"), fact(3, "Owner's fact"), fact(5, "Agent's fact"));
    expect((await put(fact(2, "Owner's fact"), fact(3, "A changed copy"), fact(5, "A changed fact"))).body.kept_rows).toBeUndefined();
    expect(await claims("projects/numbers")).toEqual([[2, "Owner's fact", true], [3, "A changed copy", true], [5, "A changed fact", true]]);
  });

  it("a page written on a deleted name starts with its own rows only, and asks for nothing the old page was asked", async () => {
    const slug = "projects/again";
    await call("page_put", { slug, markdown_body: facts(fact(1, "Owner's fact")) + takes(take(1, "Owner's take"), take(2, "Another take")).replace("# Page\n", "") });
    await call("page_put", { slug, markdown_body: (await bodyOf(slug)).replace("Owner's fact", "Agent's wish"), force: true }, agent);
    const [asked] = await waiting(slug);
    await call("page_delete", { slug }, agent);
    // The same row again, on a new page: the old wish is not about it.
    await call("page_put", { slug, markdown_body: facts(fact(1, "Owner's fact")), force: true }, agent);
    expect(await waiting(slug)).toEqual([]);
    expect((await decideTrustProposal(db.storage.engine(), asked!.id, "accept", "operator")).status).toBe("already_decided");
    expect(await claims(slug)).toEqual([[1, "Owner's fact", true]]);
    expect((await storedTakes(slug)).filter(([, , active]) => active)).toEqual([]);
    // The new page's rows are its writer's, and a first takes table meets none of the old page's.
    const r = await call("page_put", { slug, markdown_body: facts(fact(1, "Changed")) + takes(take(1, "New take")).replace("# Page\n", ""), force: true }, agent);
    expect(r.body.kept_rows).toBeUndefined();
    expect(await stored(slug)).toEqual([[1, "Changed"]]);
    expect((await storedTakes(slug)).filter(([, , active]) => active)).toEqual([[1, "New take", true]]);
  });

  it("an importer that finds its item again writes the same page: rows, authors and open proposals are as they were", async () => {
    const slug = "import/item";
    const write = (body: string) => putPage(db.storage, { slug, markdown_body: body, outsideText: true, written_by: "connector-test" });
    await write("From outside.\n");
    await call("page_append", { slug, content: `\n## Facts\n\n${renderFactsFence([fact(1, "Owner's fact")])}\n` });
    const wish = async () => (await call("page_put", { slug, markdown_body: (await bodyOf(slug)).replace("Owner's fact", "Agent's wish"), force: true }, agent)).body.kept_rows;
    const asked = await wish();
    expect(asked).toHaveLength(1);
    await deletePage(db.storage, slug, "connector-upstream-delete");
    expect(await stored(slug)).toEqual([]);
    const back = await write("From outside, again.\n");
    expect(back.changed).toBe(true);
    expect(await claims(slug)).toEqual([[1, "Owner's fact", true]]);
    expect(await stored(slug)).toEqual([[1, "Owner's fact"]]);
    expect(await wish()).toEqual(asked);
    expect(await waiting(slug)).toHaveLength(1);
  });

  it("copies nothing of a deleted page: not the table a body left out, not the body a title-only write left out", async () => {
    for (const [slug, body] of [["projects/gone-a", "# New page"], ["projects/gone-b", undefined]] as const) {
      await call("page_put", { slug, markdown_body: facts(fact(1, "Owner's fact")) });
      await deletePage(db.storage, slug, undefined, undefined, { writtenByPrincipal: "client:bot" });
      await putPage(db.storage, { slug, title: "New", ...(body === undefined ? {} : { markdown_body: body }), written_by_principal: "client:bot" });
      expect(await bodyOf(slug)).toBe(body ?? "");
    }
  });

  it("keeps an owner's take on page_put and on the takes tools, and brings the index along", async () => {
    await call("page_put", { slug: "notes/takes", markdown_body: takes(take(1, "Ship weekly"), take(2, "Hire slowly")) });
    await call("page_put", { slug: "notes/takes", markdown_body: takes(take(1, "Ship yearly")), force: true }, agent);
    expect(await storedTakes("notes/takes")).toEqual([[1, "Ship weekly", true], [2, "Hire slowly", true]]);
    const filed = await waiting("notes/takes");
    expect(filed.map((p) => [p.fence, p.row_num, p.action, p.new_fact])).toEqual([["takes", 1, "supersede_fact", "Ship yearly"], ["takes", 2, "forget", null]]);

    const version = async () => Number((await db.storage.engine().query<{ n: number }>("SELECT MAX(version_n)::int AS n FROM page_versions WHERE slug = 'notes/takes'")).rows[0]!.n);
    const at = await version();
    const solved = await call("takes_resolve", { slug: "notes/takes", expected_version: at, row_num: 1, quality: "incorrect" }, agent);
    expect(solved.isError).toBe(false);
    expect(solved.body).toMatchObject({ changed: false, version_n: at });
    expect(solved.body.kept_rows).toHaveLength(1);
    expect(parseTakesFence(await bodyOf("notes/takes")).takes[0]!.resolvedQuality).toBeUndefined();
    const added = await call("takes_add", { slug: "notes/takes", expected_version: at, claim: "Write it down", kind: "take", holder: "world" }, agent);
    expect(added.body.row_num).toBe(3);
    expect(added.body.kept_rows).toBeUndefined();

    const resolve = (await waiting("notes/takes")).find((p) => p.id === solved.body.kept_rows[0].proposal_id)!;
    expect((await decideTrustProposal(db.storage.engine(), resolve.id, "accept", "operator")).status).toBe("accepted");
    const row = await db.storage.engine().query("SELECT resolved_quality FROM synth_takes WHERE source_ref = 'notes/takes' AND row_num = 1");
    expect(row.rows).toEqual([{ resolved_quality: "incorrect" }]);
  });

  it("a member's row stands over an agent, an owner's over a member; same tier: the later write wins", async () => {
    const put = (principal: string, ...rows: ParsedFact[]) => putPage(db.storage, { slug: "team/plan", markdown_body: facts(...rows), written_by_principal: principal });
    await put("member:ana", fact(1, "Ana's row"));
    await put("member:ben", fact(1, "Ben's row"));
    expect(await claims("team/plan")).toEqual([[1, "Ben's row", true]]);
    expect((await put("client:bot", fact(1, "Bot's row"))).kept_rows).toHaveLength(1);
    await put("operator", fact(1, "Ben's row"), fact(2, "Owner's row"));
    const r = await put("member:ana", fact(1, "Ana's row"), fact(2, "Ana's too"));
    expect(r.kept_rows?.map((k) => k.row)).toEqual([2]);
    expect(await claims("team/plan")).toEqual([[1, "Ana's row", true], [2, "Owner's row", true]]);
  });

  it("nothing of a write that fails is left: no version, no proposal; a rename and a purge take the proposals along", async () => {
    await call("page_put", { slug: "projects/fail", markdown_body: facts(fact(1, "Owner's fact")) });
    const write = (withinWrite?: () => Promise<void>) => putPage(db.storage, { slug: "projects/fail", markdown_body: facts(fact(1, "other")),
      written_by_principal: "client:bot", ...(withinWrite ? { withinWrite } : {}) });
    await expect(write(async () => { throw new Error("stopped"); })).rejects.toThrow("stopped");
    expect(await waiting("projects/fail")).toEqual([]);
    await write();
    expect((await renamePage(db.storage, "projects/fail", "projects/moved")).renamed).toBe(true);
    expect(await waiting("projects/moved")).toHaveLength(1);
    await deletePage(db.storage, "projects/moved");
    await purgeDeletedPages(db.storage.engine(), 0, undefined, { slugs: ["projects/moved"] });
    expect((await db.storage.engine().query("SELECT 1 FROM trust_proposals WHERE page_slug = 'projects/moved'")).rows).toEqual([]);
  });
});

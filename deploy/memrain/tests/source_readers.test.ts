/**
 * Who can read a source now decides what scheduled synthesis may read for a
 * page stored there, and where a saved chat answer goes: the owner's private
 * facts stay in both while nobody else can read the source, and leave both
 * once somebody can. A page written before that stays closed to a new reader,
 * and so does everything read out of it or derived from it.
 *
 * The model is a stub; nothing is spent.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readsExactly } from "./helpers/collections.ts";
import { seedMember } from "./helpers/member-seed.ts";
import { deterministicEmbedQuery } from "./det-embed.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { answerReadable, chatOwnerAccess, isolatedChatOwner, recordAnswerEvidence, savedPageReadable } from "../src/core/chat/chat-access.ts";
import { createChatThread } from "../src/core/chat/store.ts";
import { operatorOwner, runChatTurn } from "../src/core/chat/chat-service.ts";
import { saveAnswerAsPage } from "../src/core/chat/save.ts";
import { runChronicleExtract } from "../src/core/chronicle/extract-events.ts";
import { consolidateFactsPhase } from "../src/core/cycle/consolidate-facts.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import { addFact } from "../src/core/facts.ts";
import { addLink, syncWikilinksForPage } from "../src/core/links.ts";
import { PROVENANCE_COMPLETE_KEY, runWithIsolation } from "../src/core/member-isolation.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { indexPageIntoSearch } from "../src/core/page-index.ts";
import { putPage } from "../src/core/pages.ts";
import { readByOthers } from "../src/core/source-readers.ts";
import { setSlugAlias } from "../src/core/slug-aliases.ts";
import { registerSource } from "../src/core/sources.ts";
import { recordDerivationOrigins, type DerivationInputs } from "../src/core/owner-only.ts";
import { Storage } from "../src/core/storage.ts";
import { extractAtomsPhase } from "../src/core/synthesis/atoms.ts";
import { autoThinkPhase } from "../src/core/synthesis/auto-think.ts";
import { synthesizeConceptsPhase } from "../src/core/synthesis/concepts.ts";
import { runDeepSynthPhase } from "../src/core/synthesis/deep-synth.ts";
import { driftPhase } from "../src/core/synthesis/drift.ts";
import { startServer } from "../src/http/server.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";

setDefaultTimeout(120_000);

const OPS = { actor: "ops", via: "cli" } as const;
const ENV = { MEMRAIN_CHAT: "1", MEMRAIN_DAILY_BUDGET_USD: "5", MEMRAIN_THINK: "1" } as const;
const savedEnv = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));
const QUESTION = "What is Carol doing now?";

let prompt = "";
const model: SonnetFn = async (input) => {
  const text = JSON.stringify(input);
  prompt += text;
  const refs = [...new Set(text.match(/page:\/\/[\w./-]+/g) ?? [])];
  return reply(`Carol designs ${refs.map((r) => `[${r}]`).join(" ")}.`, refs);
};
const reply = (answer: string, refs: string[] = []) => ({
  text: JSON.stringify({ answer, citations: refs.map((ref) => ({ ref, kind: "page" })), gaps: [] }),
  modelId: "eu.anthropic.claude-haiku-5-5",
  usage: { inputTokens: 800, outputTokens: 100 },
});

/** A brain whose owner has no private source, with `notes` holding a page, a private fact and a world fact. */
async function brain(others: readonly string[]): Promise<{ storage: Storage; dbPath: string; close: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "memrain-source-readers-"));
  const storage = new Storage({ dbPath: join(dir, "db") });
  await storage.init();
  const e = storage.engine();
  await registerSource(e, { id: "notes", kind: "other", pathPrefix: "/notes" });
  await seedMember(e, "owner", {}, OPS);
  await setOwner(e, "owner");
  await e.query("INSERT INTO groups (id) VALUES ('guests')");
  for (const id of others) {
    await registerSource(e, { id: `person-${id}`, kind: "other", pathPrefix: `/person-${id}` });
    await seedMember(e, id, { personalSource: `person-${id}` }, OPS);
    await e.query("INSERT INTO group_members (group_id, member_id) VALUES ('guests', $1)", [id]);
  }
  await e.query("INSERT INTO config (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO NOTHING", [PROVENANCE_COMPLETE_KEY]);
  const p = { slug: "people/carol", markdown_body: "Carol works on the garden project as a designer.", title: "Carol", source_id: "notes" };
  await putPage(storage, p);
  await indexPageIntoSearch(storage, p as never, { embedFn: deterministicEmbedQuery });
  // No visibility named: the first fact is stored private.
  for (const [fact, extra] of [["PRIVATE_FACT Carol will be let go in March", {}], ["WORLD_FACT Carol leads the design team", { visibility: "world" }]] as const) {
    const r = await dispatchTool(storage, { name: "add_fact", arguments: { entity_slug: "people/carol", fact, ...extra } }, { authInfo: as("owner") });
    expect(r.isError).toBeFalsy();
  }
  // The owner's own key reads both sources and is nobody else.
  await token(storage, "owner-key", "owner");
  return { storage, dbPath: join(dir, "db"), close: async () => { await storage.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const as = (memberId: string): AuthInfo => ({
  token: `t-${memberId}`, clientId: `c-${memberId}`, scopes: ["read", "write"], sourceId: "notes",
  allowedSources: ["notes", "default"], budgetUsdPerDay: null, isPublic: false, memberId,
});

/** A live token that reads `notes` and `default`, bound to `member` or to nobody. */
async function token(storage: Storage, name: string, member: string | null): Promise<void> {
  const e = storage.engine();
  await e.query(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions, member_id) VALUES ($1, $2, ARRAY['read'], $3::jsonb, $4)`,
    [name, createHash("sha256").update(name).digest("hex"), { source_id: ["notes", "default"] }, member],
  );
  await readsExactly(e, { kind: "token", id: name }, ["notes", "default"]);
}

const RUNS: Array<[string, (slug: string) => boolean, (storage: Storage, question: string, sonnetFn: SonnetFn) => Promise<unknown>]> = [
  ["auto-think", (slug) => slug.startsWith("synthesis/") && slug.endsWith("-notes"), (storage, q, sonnetFn) => autoThinkPhase(storage, { questions: [q], sourceId: "notes", sonnetFn, cooldownHours: 0, embedFn: null })],
  ["deep synthesis", (slug) => slug.startsWith("synthesis/") && !slug.endsWith("-notes"), (storage, q, sonnetFn) => runDeepSynthPhase(storage, { questions: [q], persistSourceId: "notes", sonnetFn })],
];

/** What each scheduled run put before the model for a page in `notes`, and where a saved answer went. */
async function outcome(storage: Storage): Promise<{ synthesis: string[][]; saved: unknown }> {
  const synthesis: string[][] = [];
  for (const [, , run] of RUNS) {
    prompt = "";
    await run(storage, QUESTION, model);
    synthesis.push([...new Set(prompt.match(/(PRIVATE|WORLD)_FACT/g))].sort());
  }
  const e = storage.engine();
  const access = await chatOwnerAccess(e, "operator");
  prompt = "";
  const { message_id } = await runWithIsolation(access.isolation, access.folder, () =>
    runChatTurn({ storage, owner: isolatedChatOwner(operatorOwner(), access), sonnetFn: model, embedQuery: deterministicEmbedQuery }, { message: QUESTION }, () => {}));
  expect(prompt).toContain("PRIVATE_FACT");
  const r = await saveAnswerAsPage(storage, operatorOwner(), message_id);
  if (!r.ok) return { synthesis, saved: r.error };
  const page = await e.query<{ source_id: string }>("SELECT source_id FROM pages WHERE slug = $1", [r.slug]);
  await e.query("DELETE FROM pages WHERE slug = $1", [r.slug]);
  return { synthesis, saved: { source: page.rows[0]!.source_id, note: r.note } };
}

const KEPT = { synthesis: [["PRIVATE_FACT", "WORLD_FACT"], ["PRIVATE_FACT", "WORLD_FACT"]], saved: { source: "default", note: undefined } };
const NARROWED = { synthesis: [["WORLD_FACT"], ["WORLD_FACT"]], saved: "no_private_place" };

beforeAll(() => { Object.assign(process.env, ENV); });
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("two members, the second reading only their own source", () => {
  let storage: Storage;
  let close: () => Promise<void>;
  beforeAll(async () => { ({ storage, close } = await brain(["second"])); });
  afterAll(() => close());

  const e0 = (sql: string) => storage.engine().query(sql);
  const pagesOfRuns = async () => (await storage.engine().query<{ slug: string; markdown_body: string }>(
    "SELECT slug, markdown_body FROM pages WHERE source_id = 'notes' AND slug <> 'people/carol' ORDER BY slug")).rows;

  it("both features keep the owner's private facts", async () => {
    expect(await outcome(storage)).toEqual(KEPT);
    expect(await pagesOfRuns()).toHaveLength(2);
  });

  it("a registered client bound to nobody, whose reads are refused, changes nothing", async () => {
    await new OAuthProvider({ engine: storage.engine() }).registerClientManual("Leftover", ["client_credentials"], "read write", [], "default", ["default"]);
    expect(await outcome(storage)).toEqual(KEPT);
  });

  it.each(RUNS)("%s: an answer that rests on nothing does not replace the page that stands", async (_name, mine, run) => {
    const before = (await pagesOfRuns()).find((p) => mine(p.slug))!;
    // A search that works and finds nothing: one that failed asks no model, and there would be no answer to keep out.
    process.env["MEMRAIN_KEYWORD_ONLY"] = "1";
    await e0("UPDATE entity_facts SET entity_slug = 'people/hidden'");
    await e0("UPDATE documents SET deleted_at = NOW()");
    await e0("UPDATE pages SET deleted_at = NOW() WHERE slug = 'people/carol'");
    try {
      await run(storage, QUESTION, async () => reply("The evidence does not say."));
      expect((await pagesOfRuns()).find((p) => p.slug === before.slug)).toEqual(before);
      // With no page to lose, it is stored as it always was.
      await run(storage, "Who waters the plants?", async () => reply("The evidence does not say."));
      expect((await pagesOfRuns()).filter((p) => mine(p.slug))).toHaveLength(2);
    } finally {
      delete process.env["MEMRAIN_KEYWORD_ONLY"];
      await e0("UPDATE entity_facts SET entity_slug = 'people/carol'");
      await e0("UPDATE documents SET deleted_at = NULL");
      await e0("UPDATE pages SET deleted_at = NULL WHERE slug = 'people/carol'");
    }
  });

  it.each(RUNS)("%s: an answer that read pages but cites none replaces the page that stands", async (_name, mine, run) => {
    const slug = (await pagesOfRuns()).find((p) => mine(p.slug) && p.slug.includes("carol"))!.slug;
    await e0("UPDATE entity_facts SET entity_slug = 'people/hidden'");
    try {
      await run(storage, QUESTION, async () => reply("Carol now runs the garden project."));
      expect((await pagesOfRuns()).find((p) => p.slug === slug)!.markdown_body).toContain("runs the garden project");
    } finally {
      await e0("UPDATE entity_facts SET entity_slug = 'people/carol'");
    }
    await run(storage, QUESTION, model);
  });

  it("a source whose readers cannot be established counts as read by others", async () => {
    const real = storage.engine();
    expect(await readByOthers(real, "notes")).toBe(false);
    const broken = new Proxy(real, { get: (t, k) => k === "query" ? async (sql: string, params?: unknown[]) => {
      if (/FROM access_tokens/.test(sql)) throw new Error("not now");
      return t.query(sql, params);
    } : Reflect.get(t, k) });
    expect(await readByOthers(broken, "notes")).toBe(true);
  });

  it("once the second member may read the sources both narrow, and a page built before stays closed to them", async () => {
    const built = (await pagesOfRuns()).map((p) => p.slug).filter((s) => s.includes("carol"));
    expect(built).toHaveLength(2);
    // Both sources already sit in a collection of their own; the group is granted those. No command grants a
    // group the owner's `default`, so the rows are written directly.
    await e0("INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) SELECT collection_id, 'group', 'guests', 'ops', 'cli' FROM sources WHERE id IN ('notes', 'default')");
    const get = async (slug: string, who: string) => (await dispatchTool(storage, { name: "page_get", arguments: { slug } }, { authInfo: as(who) })).content[0]!.text;
    try {
      const { suggestion: _hint, ...missing } = JSON.parse((await get("synthesis/none", "second")).replaceAll("synthesis/none", "<p>")) as { suggestion?: string };
      const stayClosed = async () => {
        for (const slug of [...built, "synthesis/none"]) {
          const { suggestion, ...answer } = JSON.parse((await get(slug, "second")).replaceAll(slug, "<p>")) as { suggestion?: string };
          expect(answer).toEqual(missing);
          // A hint may name another page they can open, never one built before.
          const named = suggestion?.match(/`([^`]+)`/)?.[1];
          if (named) expect(JSON.parse(await get(named, "second"))).not.toHaveProperty("error");
          for (const closed of [...built, "<p>"]) expect(suggestion ?? "").not.toContain(closed);
        }
      };
      for (const slug of built) expect(await get(slug, "owner")).toContain("Carol designs");
      await stayClosed();
      expect(await get("people/carol", "second")).toContain("garden project");
      expect(await outcome(storage)).toEqual(NARROWED);
      // Its history still holds the earlier text, so a rewrite from what its readers may see does not open it.
      await stayClosed();
    } finally {
      await e0("DELETE FROM collection_grants WHERE grantee_kind = 'group'");
    }
  });

  it("a key bound to nobody that reads the sources narrows both", async () => {
    await token(storage, "shared-key", null);
    expect(await outcome(storage)).toEqual(NARROWED);
    await e0("UPDATE access_tokens SET revoked_at = now() WHERE name = 'shared-key'");
    expect(await outcome(storage)).toEqual(KEPT);
  });
});

it("a one-person brain keeps the owner's private facts, whatever unbound key it uses", async () => {
  const { storage, close } = await brain([]);
  try {
    await token(storage, "laptop", null);
    expect(await outcome(storage)).toEqual(KEPT);

    // The static public bearer is another reader once it reads bodies, and only then.
    const e = storage.engine();
    await e.query("UPDATE sources SET federated = true WHERE id = 'notes'");
    const built = (await e.query<{ slug: string }>("SELECT slug FROM pages WHERE slug LIKE '%carol%' AND slug <> 'people/carol'")).rows;
    expect(built).toHaveLength(2);
    const get = async (slug: string, opts: Parameters<typeof dispatchTool>[2]) => (await dispatchTool(storage, { name: "page_get", arguments: { slug } }, opts)).content[0]!.text;
    const laptop = { authInfo: { ...as("owner"), clientId: "laptop", memberId: undefined } as AuthInfo };
    // It never sees a page built from them, not even its title.
    const missing = (await get("synthesis/none", { isPublic: true })).replaceAll("synthesis/none", "<p>");
    for (const { slug } of built) expect((await get(slug, { isPublic: true })).replaceAll(slug, "<p>")).toBe(missing);
    // Nor does the cursor of a list name one.
    const named: string[] = [];
    for (let cursor: string | null | undefined; cursor !== null;) {
      const args = { sort: "slug", limit: 1, ...(cursor ? { cursor } : {}) };
      const text = (await dispatchTool(storage, { name: "page_list", arguments: args }, { isPublic: true })).content[0]!.text;
      const list = JSON.parse(text) as { pages: Array<{ slug: string }>; next_cursor: string | null };
      cursor = list.next_cursor;
      named.push(...list.pages.map((p) => p.slug));
      if (cursor) named.push((JSON.parse(Buffer.from(cursor, "base64url").toString()) as { slug: string }).slug);
    }
    expect(named).toContain("people/carol");
    for (const { slug } of built) expect(named).not.toContain(slug);
    process.env.MEMRAIN_PUBLIC_READ_BODIES = "1";
    try {
      expect((await outcome(storage)).synthesis).toEqual(NARROWED.synthesis);
      expect(await get("people/carol", { isPublic: true })).toContain("garden project");
      for (const { slug } of built) {
        expect(await get(slug, { isPublic: true })).not.toContain("Carol designs");
        expect(await get(slug, laptop)).toContain("Carol designs");
        expect(await get(slug, {})).toContain("Carol designs");
      }
    } finally {
      delete process.env.MEMRAIN_PUBLIC_READ_BODIES;
    }
    expect(await outcome(storage)).toEqual(KEPT);
  } finally {
    await close();
  }
});

describe("pages built from what only the owner reads, once a second member may read their source", () => {
  let storage: Storage;
  let dbPath: string;
  let rowId: number;
  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await storage.engine().query<T>(sql, params)).rows;
  const call = async (name: string, args: Record<string, unknown>, opts: Parameters<typeof dispatchTool>[2]) =>
    (await dispatchTool(storage, { name, arguments: args }, opts)).content[0]!.text;
  const second = () => ({ authInfo: as("second") });
  const READERS = (): Array<[string, Parameters<typeof dispatchTool>[2]]> => [["owner's client", { authInfo: as("owner") }], ["admin panel", { adminPanel: true }], ["CLI", {}]];

  const DEAD = 999_999;
  const CLOSED = ["from-fact", "from-take", "from-diary", "from-page", "from-row"].map((s) => `reviews/${s}`);

  /** A page in `notes` that says so, links Carol, carries a tag and records what it was built from. */
  async function built(slug: string, inputs: Partial<DerivationInputs>, body = ""): Promise<void> {
    const p = { slug, type: "note", title: slug, source_id: "notes", markdown_body: `SECRET_TEXT about [[people/carol]] #hedge ${body}` };
    const { content_hash } = await putPage(storage, { ...p, withinWrite: async (tx) => { await recordDerivationOrigins(tx, "page", slug, "notes", { pages: [], takes: [], facts: [], events: [], ...inputs }); } });
    await indexPageIntoSearch(storage, { ...p, content_hash } as never, { embedFn: deterministicEmbedQuery });
    await syncWikilinksForPage(storage, slug, p.markdown_body, "notes");
  }
  /** The page answers like a name nobody has; a hint may name an open page, never this one. */
  const closedToSecond = async (slug: string) => {
    const answer = async (asked: string, opts: Parameters<typeof dispatchTool>[2]) => (await call("page_get", { slug: asked }, opts)).replaceAll(asked, "<p>");
    const plain = (text: string) => text.replace(/"suggestion":"Did you mean [^"]*",/, "");
    const missing = await answer(`${slug}x`, second());
    expect(missing).toContain("not_found");
    expect(missing).not.toContain(slug);
    expect(plain(await answer(slug, second()))).toBe(plain(missing));
    for (const [, opts] of READERS()) expect(await answer(slug, opts)).not.toContain("not_found");
  };

  beforeAll(async () => {
    ({ storage, dbPath } = await brain(["second"]));
    const facts = await q<{ id: number; visibility: string }>("SELECT id, visibility FROM entity_facts ORDER BY id");
    const secret = Number(facts.find((f) => f.visibility === "private")!.id);
    await putPage(storage, { slug: "life/diary/2026-01-01", type: "diary", source_id: "notes", markdown_body: "A long day." });
    await q("INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, kind, weight, status, model_id, holder) VALUES ('held', 'people/carol', 'h', 'v1', 'Carol tires', 'judgment', 0.5, 'queued', 'm', 'owner')");
    await built("reviews/from-fact", { facts: [secret] });
    await built("reviews/from-take", { takes: ["held"] });
    await built("reviews/from-diary", { pages: ["life/diary/2026-01-01"] });
    await built("reviews/from-page", { pages: ["reviews/from-fact"] });
    rowId = Number((await q<{ id: number }>(
      `INSERT INTO timeline_events (slug, occurred_at, event, source_label, event_slug, source_id)
       VALUES ('people/carol', '2026-01-02T00:00:00Z', 'SECRET_ROW', 'test', 'reviews/from-fact', 'notes') RETURNING id`))[0]!.id);
    await built("reviews/from-row", { events: [rowId] });
    await built("reviews/open", { facts: [Number(facts.find((f) => f.visibility === "world")!.id)], pages: ["people/carol"] });
    // The private fact is replaced: the id the pages recorded names nothing any more.
    await q("UPDATE entity_facts SET id = id + 5000 WHERE id = $1", [secret]);
    // The owner's own chat key reads through a group like anybody else.
    await q("INSERT INTO group_members (group_id, member_id) VALUES ('guests', 'owner')");
    await q("INSERT INTO collection_grants (collection_id, grantee_kind, grantee_id, actor, via) SELECT collection_id, 'group', 'guests', 'ops', 'cli' FROM sources WHERE id IN ('notes', 'default')");
  });
  afterAll(async () => { await storage.close(); rmSync(dirname(dbPath), { recursive: true, force: true }); });

  it("no source may be registered under the name of a private origin", async () => {
    await expect(registerSource(storage.engine(), { id: "private:notes", kind: "other", pathPrefix: "/p" })).rejects.toThrow("reserved");
  });

  it("a page from world inputs is open to them", async () => {
    expect(await call("page_get", { slug: "reviews/open" }, second())).toContain("SECRET_TEXT");
  });

  it.each(CLOSED)("%s is closed to them, and open to the owner's client, the admin panel, the CLI and the chat", async (slug) => {
    await closedToSecond(slug);
    for (const [, opts] of READERS()) expect(await call("page_get", { slug }, opts)).toContain("SECRET_TEXT");
    const e = storage.engine();
    for (const key of ["operator", "member:owner"]) expect(await savedPageReadable(e, key, slug)).toBe(true);
    expect(await savedPageReadable(e, "member:second", slug)).toBe(false);
  });

  it.each([["wikilink", "people/carol"], ["tag", "hedge"]])("%s backlinks leave closed pages out before counting", async (type, name) => {
    const hits = async (opts: Parameters<typeof dispatchTool>[2], limit = 50) => JSON.parse(await call("backlinks", { name, type, limit }, opts)) as { hits: unknown[]; truncated: boolean };
    const seen = await hits(second(), 1);
    expect(JSON.stringify(seen.hits)).toContain("reviews/open");
    expect({ n: seen.hits.length, truncated: seen.truncated }).toEqual({ n: 1, truncated: false });
    for (const [, opts] of READERS()) expect((await hits(opts)).hits).toHaveLength(CLOSED.length + 1);
  });

  it("an alias of a closed page names neither it nor what links to it", async () => {
    await addLink(storage, { source_slug: "reviews/open", target_slug: "reviews/from-fact", type: "related_to", source_id: "notes" });
    await setSlugAlias(storage.engine(), { alias_slug: "plain-name", canonical_slug: "reviews/from-fact", source_id: "notes" });
    try {
      const ask = (opts: Parameters<typeof dispatchTool>[2]) => call("backlinks", { name: "plain-name" }, opts);
      expect(JSON.parse(await ask(second())).hits).toEqual([]);
      expect(await ask(second())).not.toContain("from-fact");
      for (const [, opts] of READERS()) expect(await ask(opts)).toContain("reviews/open");
    } finally {
      await q("DELETE FROM links WHERE source_slug = 'reviews/open' AND target_slug = 'reviews/from-fact'");
    }
  });

  it("a timeline row read out of a closed page is closed with it, and so is a chat answer that read the row", async () => {
    expect(await call("entity_timeline", { slug: "people/carol" }, second())).not.toContain("SECRET_ROW");
    for (const [, opts] of READERS()) expect(await call("entity_timeline", { slug: "people/carol" }, opts)).toContain("SECRET_ROW");
    const e = storage.engine();
    for (const [member, open] of [["second", false], ["owner", true]] as const) {
      const key = `member:${member}`;
      const thread = await createChatThread(e, { key, sourceId: "notes", readSources: ["notes"], spendId: `s-${member}`, fenceDiary: true }, "q");
      const m = Number((await q<{ id: number }>("INSERT INTO chat_messages (thread_id, role, content, status) VALUES ($1, 'assistant', 'a', 'ok') RETURNING id", [thread]))[0]!.id);
      await recordAnswerEvidence(e, m, { pages: [], takes: [], facts: [], events: [rowId] });
      expect(await answerReadable(e, key, m, [])).toBe(open);
    }
  });

  it("what the scheduled steps write from a closed page is closed too", async () => {
    const slug = "reviews/plan";
    await built(slug, { facts: [DEAD] }, "Carol leaves in March, we caught it at the gate. ".repeat(20));
    const before = new Set((await q<{ slug: string }>("SELECT slug FROM pages")).map((p) => p.slug));
    const doc = (await q<{ id: string }>("SELECT id FROM documents WHERE source_path LIKE '%reviews/plan' AND deleted_at IS NULL"))[0]!.id;
    await q("UPDATE documents SET deleted_at = NOW() WHERE id <> $1", [doc]);
    const e = storage.engine();
    const atom = JSON.stringify(["Carol leaves", "Her team stays"].map((title) => ({ title, atom_type: "insight", body: `${title} in March.`, concepts: ["staffing"] })));
    expect(await extractAtomsPhase(e, { storage, llmFn: async () => ({ text: atom, modelId: "m" }) })).toMatchObject({ pagesWritten: 2, errors: [] });
    await q("INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, kind, weight, status, model_id, generated_at) VALUES ('shift', $1, 'h', 'v1', 'Carol stays', 'judgment', 0.5, 'queued', 'm', now() - interval '10 days')", [doc]);
    const take = Number((await q<{ id: number }>("SELECT id FROM synth_takes WHERE take_key = 'shift'"))[0]!.id);
    await driftPhase(storage, { sourceId: "notes", sonnetFn: async () => ({ ...reply(""), text: JSON.stringify([{ take_id: take, holds: false, reason: "She leaves." }]) }) });
    await runChronicleExtract(storage, { slug, sourceId: "notes", judge: async () => ({ events: [{ when: "2026-03-01", who: [], what: "Carol leaves", kind: "meeting" }] }) });
    await synthesizeConceptsPhase(e, { storage });
    const written = (await q<{ slug: string }>("SELECT slug FROM pages ORDER BY slug")).map((p) => p.slug).filter((s) => !before.has(s));
    expect(written.map((s) => s.split("/")[0]).sort()).toEqual(["atoms", "atoms", "concepts", "drift-reports", "life"]);
    for (const s of written) await closedToSecond(s);

    // The one fact the consolidation keeps from two facts of that page.
    const embedding = JSON.stringify(Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0)));
    for (const fact of ["Carol leaves in March", "Carol goes in March"]) {
      const { id } = await addFact(storage, { entity_slug: "people/dana", fact, source_id: "notes", visibility: "world" });
      await q("UPDATE entity_facts SET source_markdown_slug = $2, embedding = $3::vector WHERE id = $1", [id, slug, embedding]);
    }
    expect((await consolidateFactsPhase(e, { minOldestAgeMs: 0, minFactsPerBucket: 2 })).takesWritten).toBe(1);
    expect(await call("entity_facts", { entity_slug: "people/dana" }, second())).not.toContain("in March");
    expect(await call("entity_facts", { entity_slug: "people/dana" }, { authInfo: as("owner") })).toContain("in March");
  });

  it("a page stored before marks existed is closed at the next start when its recorded fact is gone or its take, cited or read by the chat answer it was saved from, is restricted, and so is every page built from it", async () => {
    const [slug, cited, saved, gone] = ["reviews/legacy", "reviews/legacy-take", "reviews/legacy-chat", "reviews/legacy-chat-gone"] as const;
    const [second2, third, judged, told, dated] = ["reviews/legacy-second", "reviews/legacy-third", "reviews/legacy-judged", "reviews/legacy-told", "reviews/legacy-dated"] as const;
    const [undated, dreamt] = ["reviews/legacy-undated", "reviews/legacy-diary"] as const;
    const pages = [slug, cited, saved, gone, second2, third, judged, told, dated, undated, dreamt];
    for (const s of pages) await putPage(storage, { slug: s, type: "note", title: s, source_id: "notes", markdown_body: "SECRET_TEXT" });
    await q("INSERT INTO synthesis_evidence (synthesis_slug, ref, kind, citation_index) VALUES ($1, 'held', 'take', 0)", [cited]);
    // Built from the page above: by a citation, by a recorded input of that one, and through a take that judges it.
    await q("INSERT INTO synthesis_evidence (synthesis_slug, ref, kind, citation_index) VALUES ($1, $2, 'page', 0)", [second2, `page://${cited}`]);
    await q("INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', $1, 'ref', $2)", [third, second2]);
    await q("INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, kind, weight, status, model_id) VALUES ('on-legacy', $1, 'h', 'v1', 'So it is', 'judgment', 0.5, 'queued', 'm')", [cited]);
    await q("INSERT INTO synthesis_evidence (synthesis_slug, ref, kind, citation_index) VALUES ($1, 'on-legacy', 'take', 0)", [judged]);
    // And through an open fact and a timeline row read out of it.
    const { id: open } = await addFact(storage, { entity_slug: "people/carol", fact: "Erin stays", source_id: "notes", visibility: "world" });
    await q("UPDATE entity_facts SET source_markdown_slug = $2 WHERE id = $1", [open, cited]);
    const row = Number((await q<{ id: number }>("INSERT INTO timeline_events (slug, occurred_at, event, event_slug, source_id) VALUES ('people/carol', '2026-03-01', 'Erin stays', $1, 'notes') RETURNING id", [cited]))[0]!.id);
    await q("INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', $1, 'fact', $2), ('page', $3, 'timeline', $4), ('page', $5, 'timeline', '999999999')", [told, String(open), dated, String(row), undated]);
    await q("INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', $1, 'fact', $2)", [slug, String(DEAD)]);
    // A diary page a purge has removed since.
    await q("INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', $1, 'ref', 'life/diary/2025-12-31')", [dreamt]);
    const thread = await createChatThread(storage.engine(), { key: "member:owner", sourceId: "notes", readSources: ["notes"], spendId: "s-legacy", fenceDiary: true }, "q");
    // The second answer read a take that a cleanup has deleted since.
    for (const [s, take] of [[saved, "held"], [gone, "deleted-take"]]) {
      const m = Number((await q<{ id: number }>("INSERT INTO chat_messages (thread_id, role, content, status, saved_slug) VALUES ($1, 'assistant', 'a', 'ok', $2) RETURNING id", [thread, s]))[0]!.id);
      await recordAnswerEvidence(storage.engine(), m, { pages: [], takes: [take!], facts: [], events: [] });
    }
    // Without either marker the next start marks them again.
    await q("DELETE FROM config WHERE key = 'access.private_origins_at'");
    for (const s of pages) expect(await call("page_get", { slug: s }, second())).toContain("SECRET_TEXT");

    // A start in maintenance marks nothing, so its server answers nothing but /health until a normal start did.
    const restart = async (maintenance: boolean) => {
      await storage.close();
      storage = new Storage({ dbPath });
      const was = process.env.MEMRAIN_MAINTENANCE;
      if (maintenance) process.env.MEMRAIN_MAINTENANCE = "1";
      try { await storage.init(); } finally { if (was === undefined) delete process.env.MEMRAIN_MAINTENANCE; else process.env.MEMRAIN_MAINTENANCE = was; }
      const server = startServer({ host: "127.0.0.1", port: 0, storage, maintenance });
      try {
        return await Promise.all(["/health", "/mcp", "/admin"].map(async (p) => (await fetch(`http://127.0.0.1:${server.port}${p}`)).status === 503));
      } finally { await server.stop(); }
    };
    expect(await restart(true)).toEqual([false, true, true]);
    expect(await restart(false)).toEqual([false, false, false]);
    expect(await restart(true)).toEqual([false, false, false]);
    for (const s of pages) {
      await closedToSecond(s);
      expect(await call("page_get", { slug: s }, { authInfo: as("owner") })).toContain("SECRET_TEXT");
    }
  });
});

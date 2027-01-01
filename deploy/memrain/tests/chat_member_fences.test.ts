/**
 * What a member's chat may put before the model, and what it may save.
 *
 *   - another person's private fact on a shared page never reaches the prompt;
 *   - takes follow the same owner-only, holder and diary rules as list_takes;
 *   - an answer the brain withholds from its owner cannot be saved as a page;
 *   - a page saved from an answer, or written by scheduled synthesis, never
 *     tells its readers what they may not read themselves;
 *   - a follow-up keeps what the turns it was condensed from drew on.
 *
 * The model is a stub; nothing is spent.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { groupReads, readsExactly } from "./helpers/collections.ts";
import { seedMember } from "./helpers/member-seed.ts";
import { deterministicEmbedQuery } from "./det-embed.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { runChatTurn, operatorOwner } from "../src/core/chat/chat-service.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import { runThink, type ThinkOptions } from "../src/core/synthesis/think.ts";
import { autoThinkPhase } from "../src/core/synthesis/auto-think.ts";
import { runDeepSynthPhase } from "../src/core/synthesis/deep-synth.ts";
import { saveAnswerAsPage } from "../src/core/chat/save.ts";
import { addRule, applyPlan, previewPlan, removeRule, setFolderRulesEnabled } from "../src/core/folder-rules.ts";
import { pasteNote } from "../src/core/onboarding.ts";
import { answerReadable, chatOwnerAccess, isolatedChatOwner, memberChatOwnerFor } from "../src/core/chat/chat-access.ts";
import { PROVENANCE_COMPLETE_KEY, runWithIsolation } from "../src/core/member-isolation.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { indexPageIntoSearch } from "../src/core/page-index.ts";
import { putPage } from "../src/core/pages.ts";
import { addFact } from "../src/core/facts.ts";
import { addTimelineEvent } from "../src/core/timeline.ts";
import { registerSource } from "../src/core/sources.ts";
import { Storage } from "../src/core/storage.ts";
import { handleChatRoutes } from "../src/http/chat-api.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { RateLimiter } from "../src/mcp/rate_limit.ts";

setDefaultTimeout(120_000);

const ORIGIN = "https://acme.example.test";
const OPS = { actor: "ops", via: "cli" } as const;
const ENV = { MEMRAIN_CHAT: "1", MEMRAIN_DAILY_BUDGET_USD: "5", MEMRAIN_THINK: "1" } as const;
const savedEnv = Object.fromEntries(Object.keys(ENV).map((k) => [k, process.env[k]]));

let tmp: string;
let storage: Storage;
let prompt = "";

const model: SonnetFn = async (input) => {
  const text = JSON.stringify(input);
  prompt += text;
  const refs = [...new Set(text.match(/page:\/\/[\w./-]+/g) ?? [])];
  return {
    text: JSON.stringify({ answer: `Carol designs ${refs.map((r) => `[${r}]`).join(" ")}.`, citations: refs.map((ref) => ({ ref, kind: "page" })), gaps: [] }),
    modelId: "eu.anthropic.claude-haiku-5-5",
    usage: { inputTokens: 800, outputTokens: 100 },
  };
};

const grant = (memberId: string): AuthInfo => ({
  token: `t-${memberId}`, clientId: `c-${memberId}`, scopes: ["read", "write"], sourceId: "team-notes",
  allowedSources: ["team-notes"], budgetUsdPerDay: null, isPublic: false, memberId,
});

/** The chat routes for one member, as handleChatRoutes serves any owner under a prefix. */
async function chat(who: string, sub: string, method = "GET", body?: unknown): Promise<string> {
  const found = await memberChatOwnerFor(storage.engine(), who);
  if (!found) throw new Error(`${who} may not chat`);
  const { owner, access } = found;
  const req = new Request(`${ORIGIN}/chat${sub}`, {
    method,
    headers: { origin: ORIGIN, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await runWithIsolation(access.isolation, access.folder, () => handleChatRoutes(req, sub, {
    storage, chatModel: model, embedQuery: deterministicEmbedQuery, sendLimiter: new RateLimiter({ capacity: 5, refillPerSecond: 0 }),
  }, owner, { sourceId: owner.sourceId!, allowedSources: [...(owner.readSources ?? [])], principal: `member:${who}`, spendId: owner.spendId }));
  return res.text();
}

async function ask(who: string, message: string, threadId?: string): Promise<{ thread_id: string; message_id: number; status: string }> {
  const text = await chat(who, "", "POST", { message, ...(threadId ? { thread_id: threadId } : {}) });
  const block = text.split("\n\n").find((b) => b.startsWith("event: answer"));
  if (!block) throw new Error(`no answer: ${text.slice(0, 300)}`);
  return JSON.parse(block.split("\n").slice(1).join("\n").slice("data: ".length));
}

/** A turn as the admin route runs it: narrowed to what the owner reads. */
async function operatorAsks(message: string): Promise<{ message_id: number }> {
  const access = await chatOwnerAccess(storage.engine(), "operator");
  return runWithIsolation(access.isolation, access.folder, () =>
    runChatTurn({ storage, owner: isolatedChatOwner(operatorOwner(), access), sonnetFn: model, embedQuery: deterministicEmbedQuery }, { message }, () => {}));
}

const evidenceOf = async (messageId: number) => (await storage.engine().query<{ facts: Array<number | string> }>(
  `SELECT facts FROM chat_answer_evidence WHERE message_id = $1`, [messageId])).rows[0]!.facts.map(Number);

/** Runs `fn` with one enforced folder rule in place. */
async function withRule(source: string, prefix: string, readers: string[], fn: () => Promise<void>): Promise<void> {
  const e = storage.engine();
  await addRule(e, { source, prefix, readers }, OPS);
  await setFolderRulesEnabled(e, true, OPS, { MEMRAIN_INTERNAL_TOKEN: "x" });
  try {
    await fn();
  } finally {
    await removeRule(e, source, prefix, OPS);
    await applyPlan(e, (await previewPlan(e)).plan_hash, OPS);
    await setFolderRulesEnabled(e, false, OPS, { MEMRAIN_INTERNAL_TOKEN: "x" });
  }
}

/** Runs `fn` while every record of what a page was built from fails to store. */
async function withRefsFailing(fn: () => Promise<void>): Promise<void> {
  const e = storage.engine();
  await e.exec(`CREATE FUNCTION test_refuse_refs() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refs refused'; END $$;
    CREATE TRIGGER test_refuse_refs BEFORE INSERT ON derived_origin_refs FOR EACH ROW EXECUTE FUNCTION test_refuse_refs()`);
  try {
    await fn();
  } finally {
    await e.exec(`DROP TRIGGER test_refuse_refs ON derived_origin_refs; DROP FUNCTION test_refuse_refs()`);
  }
}

async function take(key: string, claim: string, opts: { holder?: string; origin?: string; page?: string } = {}): Promise<void> {
  const e = storage.engine();
  const row = await e.query<{ id: number }>(
    `INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, model_id${opts.holder ? ", holder" : ""})
     SELECT $1, d.id, $1, 'v1', $2, 'test'${opts.holder ? ", $4" : ""} FROM documents d WHERE d.source_path = $3 RETURNING id`,
    [key, claim, `page://team-notes/${opts.page ?? "people/carol"}`, ...(opts.holder ? [opts.holder] : [])],
  );
  expect(row.rows).toHaveLength(1);
  if (opts.origin) {
    await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('take', $1, $2)`, [String(row.rows[0]!.id), opts.origin]);
  }
}

beforeAll(async () => {
  Object.assign(process.env, ENV);
  tmp = mkdtempSync(join(tmpdir(), "memrain-chat-fences-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const e = storage.engine();
  for (const id of ["owner", "alice", "bob"]) {
    await registerSource(e, { id: `person-${id}`, kind: "other", pathPrefix: `/person-${id}` });
    await seedMember(e, id, { personalSource: `person-${id}` });
  }
  await setOwner(e, "owner");
  await registerSource(e, { id: "team-notes", kind: "other", pathPrefix: "/team-notes" });
  await registerSource(e, { id: "owner-mail", kind: "other", pathPrefix: "/owner-mail" });
  await e.query("INSERT INTO groups (id, display_name) VALUES ('team', NULL)");
  await groupReads(e, "team", ["team-notes"]);
  // An operator's saved answer lands in `default`; a key bound to nobody reads it too.
  await e.query(`INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ('shared-key', 'shared-key-hash', ARRAY['read'], '{"source_id":["default"]}'::jsonb)`);
  await readsExactly(e, { kind: "token", id: "shared-key" }, ["default"]);
  await e.query("INSERT INTO group_members (group_id, member_id) VALUES ('team','alice'),('team','bob')");
  await setSourceOwnerOnly(e, "owner-mail", true);
  await e.query("INSERT INTO config (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO NOTHING", [PROVENANCE_COMPLETE_KEY]);
  for (const [slug, body] of [["people/carol", "Carol works on the garden project as a designer."], ["life/diary/day", "A diary day."]] as const) {
    const p = { slug, markdown_body: body, title: slug, source_id: "team-notes" };
    await putPage(storage, p);
    await indexPageIntoSearch(storage, p as never, { embedFn: deterministicEmbedQuery });
  }
  // No visibility named: the fact is stored private.
  const own = await dispatchTool(storage, { name: "add_fact", arguments: { entity_slug: "people/carol", fact: "OWN_FACT Carol owes me lunch" } },
    { authInfo: { ...grant("bob"), sourceId: "person-bob", allowedSources: ["team-notes", "person-bob"] } });
  expect(own.isError).toBeFalsy();
  for (const [fact, extra] of [["PRIVATE_FACT Carol will be let go in March", {}], ["WORLD_FACT Carol leads the design team", { visibility: "world" }]] as const) {
    const r = await dispatchTool(storage, { name: "add_fact", arguments: { entity_slug: "people/carol", fact, ...extra } }, { authInfo: grant("alice") });
    expect(r.isError).toBeFalsy();
  }
  await take("t-open", "garden project TAKE_OPEN");
  await take("t-owner", "garden project TAKE_OWNER_ONLY", { origin: "owner-mail" });
  await take("t-holder", "garden project TAKE_OTHER_HOLDER", { holder: "alice" });
  await take("t-diary", "garden project TAKE_DIARY", { page: "life/diary/day" });
});
afterAll(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => { prompt = ""; });

describe("a member's chat", () => {
  it("never puts another person's private fact before the model", async () => {
    await ask("bob", "What is Carol doing now?");
    expect(prompt).toContain("WORLD_FACT");
    expect(prompt).toContain("OWN_FACT");
    expect(prompt).not.toContain("PRIVATE_FACT");
  });

  it("the operator's own chat still reads it", async () => {
    await runChatTurn({ storage, owner: operatorOwner(), sonnetFn: model, embedQuery: deterministicEmbedQuery }, { message: "What is Carol doing now?" }, () => {});
    expect(prompt).toContain("PRIVATE_FACT");
  });

  it("gathers only the takes list_takes would show the member", async () => {
    await ask("bob", "garden project");
    expect(prompt.match(/TAKE_[A-Z_]+/g)).toEqual(["TAKE_OPEN"]);
  });

  it("the owner's chat still gathers them all", async () => {
    await runChatTurn({ storage, owner: operatorOwner(), sonnetFn: model, embedQuery: deterministicEmbedQuery }, { message: "garden project" }, () => {});
    expect(prompt.match(/TAKE_[A-Z_]+/g)?.sort()).toEqual(["TAKE_DIARY", "TAKE_OPEN", "TAKE_OTHER_HOLDER", "TAKE_OWNER_ONLY"]);
  });
});

describe("saving an answer as a page", () => {
  it("is refused once the member may no longer read what the answer drew on", async () => {
    const e = storage.engine();
    const kept = await ask("bob", "Who works on the garden project?");
    const lost = await ask("bob", "What is Carol doing now?");
    const save = async (id: number) => JSON.parse(await chat("bob", `/messages/${id}/save`, "POST"));
    expect((await save(kept.message_id)).slug).toStartWith("chats/");
    await e.query("DELETE FROM group_members WHERE member_id = 'bob'");
    try {
      expect(await save(lost.message_id)).toEqual(await save(987654));
      // One saved while it was readable no longer names its page either.
      expect(await save(kept.message_id)).toEqual(await save(987654));
      const pages = await e.query("SELECT slug FROM pages WHERE source_id = 'person-bob'");
      expect(pages.rows).toHaveLength(1);
    } finally {
      await e.query("INSERT INTO group_members (group_id, member_id) VALUES ('team','bob')");
    }
  });
});

describe("where a saved answer goes", () => {
  const pageOf = async (slug: string) => (await storage.engine().query<{ source_id: string; refs: number; origins: string[] | null }>(
    `SELECT p.source_id, (SELECT count(*)::int FROM derived_origin_refs r WHERE r.row_kind = 'page' AND r.row_id = p.slug) AS refs,
            (SELECT array_agg(o.origin_source_id) FROM derived_origins o WHERE o.row_kind = 'page' AND o.row_id = p.slug) AS origins
       FROM pages p WHERE p.slug = $1`, [slug])).rows[0];

  it("a shared place takes only what its readers may read; the rest goes to the owner's own source, and says so", async () => {
    const closed = await operatorAsks("What is Carol doing now?");
    const r = await saveAnswerAsPage(storage, operatorOwner(), closed.message_id);
    expect(r).toMatchObject({ ok: true, note: expect.stringMatching(/private/i) });
    if (!r.ok) throw new Error("not saved");
    expect(await pageOf(r.slug)).toMatchObject({ source_id: "person-owner", origins: expect.arrayContaining(["private:", "private:team-notes", "team-notes"]) });
    expect((await pageOf(r.slug))!.refs).toBeGreaterThan(1);
  });

  it("an answer open to every reader is saved where it always was, without a note", async () => {
    const e = storage.engine();
    await e.query("UPDATE synth_takes SET status = 'rejected'");
    await e.query("UPDATE pages SET deleted_at = NOW() WHERE slug = 'life/diary/day'");
    await e.query("UPDATE documents SET deleted_at = NOW() WHERE source_path LIKE '%life/diary/day'");
    try {
      const open = await operatorAsks("Who designs for the project?");
      const r = await saveAnswerAsPage(storage, operatorOwner(), open.message_id);
      expect(r).toEqual({ ok: true, slug: expect.stringMatching(/^chats\//) });
      if (!r.ok) throw new Error("not saved");
      expect(await pageOf(r.slug)).toMatchObject({ source_id: "default", origins: ["team-notes"] });
    } finally {
      await e.query("UPDATE synth_takes SET status = 'queued'");
      await e.query("UPDATE pages SET deleted_at = NULL WHERE slug = 'life/diary/day'");
      await e.query("UPDATE documents SET deleted_at = NULL WHERE source_path LIKE '%life/diary/day'");
    }
  });

  it("a page whose restrictions cannot be stored is not stored either", async () => {
    const a = await ask("bob", "What is Carol doing today?");
    const save = async () => JSON.parse(await chat("bob", `/messages/${a.message_id}/save`, "POST"));
    const pages = async () => (await storage.engine().query<{ n: number }>("SELECT count(*)::int AS n FROM pages")).rows[0]!.n;
    const before = await pages();
    await withRefsFailing(async () => {
      expect((await save()).slug).toBeUndefined();
      expect(await pages()).toBe(before);
    });
    expect((await save()).slug).toStartWith("chats/");
  });

  it("a member saves and pastes into a folder that names them; a folder closed to them is refused as such, not as a taken name", async () => {
    const a = await ask("bob", "What does Carol do these days?");
    const save = async () => JSON.parse(await chat("bob", `/messages/${a.message_id}/save`, "POST"));
    const paste = () => pasteNote(storage, { memberId: "bob", sourceId: "person-bob", allowedSources: ["team-notes", "person-bob"], spendId: "memrain_chat_m_bob" }, { title: "Plan", text: "A plan." });
    await withRule("person-bob", "chats/", ["member:alice"], async () => {
      const refused = await save();
      expect(refused.error).toBe("folder_closed");
      expect(refused.message).toMatch(/folder/);
    });
    await withRule("person-bob", "notes/", ["member:alice"], async () => {
      await expect(paste()).rejects.toMatchObject({ code: "folder_closed" });
    });
    await withRule("person-bob", "chats/", ["member:bob"], async () => {
      expect((await save()).slug).toStartWith("chats/");
    });
    await withRule("person-bob", "notes/", ["member:bob"], async () => {
      expect((await paste()).slug).toStartWith("notes/");
    });
  });

  it("the saved page's name goes with the page's own visibility", async () => {
    const a = await ask("bob", "What has Carol been doing lately?");
    const save = async () => JSON.parse(await chat("bob", `/messages/${a.message_id}/save`, "POST"));
    const { slug } = await save();
    expect(slug).toStartWith("chats/");
    const shown = async () => (JSON.parse(await chat("bob", `/threads/${a.thread_id}`)).messages as Array<Record<string, unknown>>)[1]!;
    expect((await shown()).saved_slug).toBe(slug);
    await withRule("person-bob", "chats/", ["member:alice"], async () => {
      expect(await shown()).toMatchObject({ saved_slug: null });
      expect((await shown()).withheld).toBeUndefined();
      expect(JSON.stringify(await save())).not.toContain(slug);
    });
  });
});

describe("a follow-up", () => {
  // Pages saved above have no search mirror here, and an answer that read one is withheld.
  beforeEach(() => storage.engine().query("DELETE FROM pages WHERE slug LIKE 'chats/%'"));

  it("keeps the evidence of the turns it was condensed from", async () => {
    const first = await ask("bob", "What is Carol doing now?");
    const facts = await evidenceOf(first.message_id);
    expect(facts.length).toBeGreaterThan(0);
    const next = await ask("bob", "garden project", first.thread_id);
    expect(await evidenceOf(next.message_id)).toEqual(expect.arrayContaining(facts));
  });

  it("does not take a withheld answer back in through the message it replies to", async () => {
    const e = storage.engine();
    const owner = { key: "member:bob", sourceId: "person-bob", spendId: "memrain_chat_m_bob", readSources: ["person-bob"], fenceDiary: true };
    const first = await ask("bob", "What is Carol doing now?");
    const said = (await e.query<{ content: string }>("SELECT content FROM chat_messages WHERE id = $1", [first.message_id])).rows[0]!.content;
    const reply = (context: string) => runChatTurn({ storage, owner, sonnetFn: model, embedQuery: deterministicEmbedQuery }, { message: "And then?", context: `${context}\n\nSources: [1] Carol` }, () => {});
    prompt = "";
    const open = await reply(said);
    expect(prompt).toContain("Carol designs");
    expect(await evidenceOf(open.message_id)).toEqual(expect.arrayContaining(await evidenceOf(first.message_id)));
    await e.query("DELETE FROM group_members WHERE member_id = 'bob'");
    try {
      prompt = "";
      await reply(said);
      expect(prompt).not.toContain("Carol designs");
    } finally {
      await e.query("INSERT INTO group_members (group_id, member_id) VALUES ('team','bob')");
    }
  });

  it("a withheld answer in a thread gives away nothing but that it is withheld", async () => {
    const e = storage.engine();
    const a = await ask("bob", "What is Carol doing now?");
    await chat("bob", `/messages/${a.message_id}/save`, "POST");
    await e.query("UPDATE chat_messages SET gaps = '[\"GAP_TEXT\"]'::jsonb WHERE id = $1", [a.message_id]);
    await e.query("DELETE FROM group_members WHERE member_id = 'bob'");
    try {
      const m = JSON.parse(await chat("bob", `/threads/${a.thread_id}`)).messages[1];
      expect(m).toMatchObject({ withheld: true, citations: [], gaps: [], trace: [], saved_slug: null });
      expect(JSON.stringify(m)).not.toMatch(/carol|GAP_TEXT|chats\//i);
    } finally {
      await e.query("INSERT INTO group_members (group_id, member_id) VALUES ('team','bob')");
    }
  });
});

describe("scheduled synthesis", () => {
  const RUNS: Array<[string, (question: string, sourceId: string) => Promise<unknown>, string]> = [
    ["auto-think", (q, sourceId) => autoThinkPhase(storage, { questions: [q], sourceId, sonnetFn: model, cooldownHours: 0, embedFn: null }), "-team-notes"],
    ["deep synthesis", (q, sourceId) => runDeepSynthPhase(storage, { questions: [q], persistSourceId: sourceId, sonnetFn: model }), ""],
  ];
  // The saved-question step ends the page name with its source, deep synthesis does not.
  const pagesOf = async (ending: string) => (await storage.engine().query<{ slug: string; refs: number }>(
    `SELECT p.slug, (SELECT count(*)::int FROM derived_origin_refs r WHERE r.row_kind = 'page' AND r.row_id = p.slug) AS refs
       FROM pages p WHERE p.slug LIKE 'synthesis/%' AND (p.slug LIKE '%-team-notes') = ($1 <> '') ORDER BY p.slug`, [ending])).rows;

  it.each(RUNS)("%s reads for a shared page as its readers do, and stores what it read with the page", async (_name, run, ending) => {
    await run("What is Carol doing now?", "team-notes");
    expect(prompt).toContain("WORLD_FACT");
    expect(prompt).not.toMatch(/PRIVATE_FACT|OWN_FACT/);
    prompt = "";
    await run("garden project", "team-notes");
    expect([...new Set(prompt.match(/TAKE_[A-Z_]+/g))]).toEqual(["TAKE_OPEN"]);
    const pages = await pagesOf(ending);
    expect(pages).toHaveLength(2);
    for (const p of pages) expect(p.refs).toBeGreaterThan(1);
    await withRefsFailing(async () => {
      await run("Which project is Carol on now?", "team-notes");
      expect(await pagesOf(ending)).toHaveLength(2);
    });
  });

  it("deep synthesis for an owner-only source keeps everything", async () => {
    await runDeepSynthPhase(storage, { questions: ["What is Carol doing now?"], persistSourceId: "owner-mail", sonnetFn: model });
    expect(prompt).toContain("PRIVATE_FACT");
  });
});

describe("writes next to what a member may not see", () => {
  const as = (m: string, sources = ["team-notes", `person-${m}`]): AuthInfo => ({ ...grant(m), sourceId: sources[1] ?? sources[0]!, allowedSources: sources });
  const call = async (name: string, args: Record<string, unknown>, authInfo: AuthInfo) => (await dispatchTool(storage, { name, arguments: args }, { authInfo })).content[0]!.text;

  it("a member replaces a private fact of their own source", async () => {
    const first = JSON.parse(await call("add_fact", { entity_slug: "people/carol", fact: "Carol owes me a book" }, as("bob"))) as { id: number };
    expect(JSON.parse(await call("add_fact", { entity_slug: "people/carol", fact: "Carol gave the book back", replaces: first.id }, as("bob")))).toMatchObject({ replaced: true });
  });

  it("a page built from an owner-only source answers a write as a missing one", async () => {
    await putPage(storage, { slug: "team/digest", markdown_body: "Digest.", title: "Digest", source_id: "team-notes" });
    await storage.engine().query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', 'team/digest', 'owner-mail')`);
    for (const [name, args] of [["page_append", { content: "x" }], ["page_delete", {}], ["add_tag", { tag: "x" }]] as const) {
      expect((await call(name, { slug: "team/digest", ...args }, grant("alice"))).replaceAll("team/digest", "<p>"))
        .toBe((await call(name, { slug: "team/none", ...args }, grant("alice"))).replaceAll("team/none", "<p>"));
    }
    expect(await call("page_put", { slug: "team/digest", markdown_body: "x", force: true }, grant("alice"))).toContain("permission_denied");
  });

  it("another member's page, another source's page and a closed address get one answer", async () => {
    await putPage(storage, { slug: "notes/of-alice", markdown_body: "Mine.", title: "Mine", source_id: "person-alice", written_by: "c-alice", written_by_principal: "client:c-alice" });
    await putPage(storage, { slug: "notes/mine", markdown_body: "Mine.", title: "Mine", source_id: "person-bob", written_by: "c-bob", written_by_principal: "client:c-bob" });
    const bob = as("bob");
    await withRule("person-bob", "shut/", ["member:alice"], async () => {
      for (const [name, args] of [
        ["page_put", (slug: string) => ({ slug, markdown_body: "x", force: true })],
        ["page_rename", (slug: string) => ({ from: "notes/mine", to: slug, expected_version: 1 })],
      ] as const) {
        const answer = async (slug: string) => (await call(name, args(slug), bob)).replaceAll(slug, "<p>");
        const closed = await answer("shut/free");
        expect(closed).toContain("permission_denied");
        expect(await answer("notes/of-alice")).toBe(closed);
        // A page bob reads and does not own: a rename may say that it is there.
        if (name === "page_put") expect(await answer("people/carol")).toBe(closed);
      }
      for (const [name, args] of [
        ["page_append", { content: "x" }], ["page_delete", {}], ["page_restore", {}], ["add_tag", { tag: "x" }],
        ["add_timeline_event", { occurred_at: "2026-01-01T00:00:00Z", event: "x" }], ["put_raw_data", { source: "m", data: { a: 1 } }],
      ] as const) {
        expect((await call(name, { slug: "notes/of-alice", ...args }, bob)).replaceAll("notes/of-alice", "<p>"))
          .toBe((await call(name, { slug: "notes/none", ...args }, bob)).replaceAll("notes/none", "<p>"));
      }
    });
  });
});

describe("think takes", () => {
  const gathered = async (opts: Partial<ThinkOptions>, stream: "keyword" | "vector") => {
    await runThink(storage, {
      question: stream === "keyword" ? "garden project" : "an unrelated question", fenceOwnerOnly: true, sourceIds: ["team-notes"],
      sonnetFn: model, embedQuery: deterministicEmbedQuery, embedFn: stream === "vector" ? deterministicEmbedQuery : null, ...opts,
    });
    return (prompt.match(/TAKE_[A-Z_]+/g) ?? []).sort();
  };

  it.each(["keyword", "vector"] as const)("%s stream: owner-only, diary and holder rules apply", async (stream) => {
    const e = storage.engine();
    await e.query("UPDATE synth_takes SET embedding = $1::vector", [JSON.stringify(await deterministicEmbedQuery("garden project"))]);
    expect(await gathered({ takesHolders: ["world"] }, stream)).toEqual(["TAKE_OPEN"]);
    prompt = "";
    expect(await gathered({ takesHolders: ["world", "alice"] }, stream)).toEqual(["TAKE_OPEN", "TAKE_OTHER_HOLDER"]);
    prompt = "";
    expect(await gathered({ fenceOwnerOnly: false }, stream)).toHaveLength(4);
  });
});

describe("a source marked owner-only after it was shared", () => {
  beforeAll(async () => {
    const e = storage.engine();
    await registerSource(e, { id: "team-plans", kind: "other", pathPrefix: "/team-plans" });
    await groupReads(e, "team", ["team-plans"]);
    const p = { slug: "plans/orchard", markdown_body: "The orchard plan names PLAN_TEXT for spring.", title: "Orchard plan", source_id: "team-plans" };
    await putPage(storage, p);
    await indexPageIntoSearch(storage, p as never, { embedFn: deterministicEmbedQuery });
  });

  /** Whether bob's chat and digest, which share this read set, still take anything from the source. */
  const reads = async () => (await chatOwnerAccess(storage.engine(), "member:bob")).readSources!.includes("team-plans");
  const answer = async (thread: string) => (JSON.parse(await chat("bob", `/threads/${thread}`)).messages as Array<Record<string, unknown>>)[1]!;

  // Value: protects=an owner-only source leaves the read set of chat and digest, and the stored answers, of every person but the owner;
  // fails_when=the chat's read set is the grant alone; why_new=owner_only_sources.test.ts covers MCP callers only; seam=none.
  it.each([["with several people", false], ["when the brain serves one person", true]] as const)(
    "leaves the chat and stored answers of anyone but the owner %s, and comes back when the mark is lifted", async (_name, alone) => {
      const e = storage.engine();
      prompt = "";
      const a = await ask("bob", "What does the orchard plan name for spring?");
      expect(prompt).toContain("PLAN_TEXT");
      expect(await reads()).toBe(true);
      expect((await answer(a.thread_id)).withheld).toBeUndefined();
      if (alone) await e.query("UPDATE members SET status = 'disabled' WHERE id <> 'bob'");
      await setSourceOwnerOnly(e, "team-plans", true);
      try {
        expect((await chatOwnerAccess(e, "member:bob")).isolation === null).toBe(alone);
        expect(await reads()).toBe(false);
        expect(await answer(a.thread_id)).toMatchObject({ withheld: true, citations: [] });
        prompt = "";
        await ask("bob", "What does the orchard plan name for spring?");
        expect(prompt).not.toContain("PLAN_TEXT");
      } finally {
        await setSourceOwnerOnly(e, "team-plans", false);
        await e.query("UPDATE members SET status = 'enabled'");
      }
      expect(await reads()).toBe(true);
    });

  it("withholds an answer built only on a row derived from the source", async () => {
    const e = storage.engine();
    const a = await ask("bob", "What does the orchard plan name for spring?");
    await putPage(storage, { slug: "notes/orchard-log", markdown_body: "Log.", title: "Log", source_id: "person-bob" });
    const fact = await addFact(storage, { entity_slug: "people/carol", fact: "Plans an orchard", visibility: "world", source_id: "person-bob", source_slug: "plans/orchard" });
    const event = await addTimelineEvent(storage, { slug: "notes/orchard-log", occurred_at: "2026-01-02T10:00:00Z", event: "Orchard planned", source_id: "person-bob" });
    await e.query("INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('timeline', $1, 'team-plans')", [String(event.id)]);
    const built = async (facts: number[], events: number[]) => {
      await e.query("UPDATE chat_answer_evidence SET pages = '{}', takes = '{}', facts = $2::bigint[], events = $3::bigint[] WHERE message_id = $1", [a.message_id, facts, events]);
      return answerReadable(e, "member:bob", a.message_id, []);
    };
    await setSourceOwnerOnly(e, "team-plans", true);
    try {
      expect(await built([], [])).toBe(true);
      expect(await built([Number(fact.id)], [])).toBe(false);
      expect(await built([], [Number(event.id)])).toBe(false);
    } finally {
      await setSourceOwnerOnly(e, "team-plans", false);
    }
  });
});

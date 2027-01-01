/**
 * context_pack — budgeted entity cards + top facts, grant-scoped.
 *
 * Runs against a PGLite brain seeded with the two-tenant fixture plus a few
 * pages of its own; the budget cases get a separate brain with 8 entities of
 * 25 long facts each so trimming actually bites.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { addFact } from "../src/core/facts.ts";
import { estTokens } from "../src/core/search/token-budget.ts";
import { buildContextPack, type ContextPack } from "../src/core/context/context-pack.ts";
import { dispatchTool, type ToolCallResult } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import {
  A, A_FACT, auth, B, B_FACT, ENTITY_SLUG, seedTenantContract,
} from "./helpers/tenant_seed.ts";
import { TENANT_A_TOKENS, TENANT_B_TOKENS } from "./fixtures/tenant_isolation_matrix.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

setDefaultTimeout(60000);

const noGrant: AuthInfo = { token: "tok-none", clientId: "client-none", scopes: ["read"], isPublic: false };

function tmpStorage(prefix: string): { dir: string; storage: Storage } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, storage: new Storage({ dbPath: join(dir, "db") }) };
}

function packOf(r: ToolCallResult): ContextPack & { ok: boolean } {
  return JSON.parse(r.content[0]!.text);
}

function serializedCost(p: ContextPack): number {
  return estTokens(JSON.stringify({ cards: p.cards, facts: p.facts }));
}

describe("context_pack over the two-tenant brain", () => {
  let dir: string;
  let storage: Storage;
  const call = async (args: Record<string, unknown>, authInfo?: AuthInfo) =>
    packOf(await dispatchTool(storage, { name: "context_pack", arguments: args }, authInfo ? { authInfo } : {}));

  beforeAll(async () => {
    ({ dir, storage } = tmpStorage("memrain-context-pack-"));
    await storage.init();
    await seedTenantContract(storage);
    await putPage(storage, { slug: "projects/quokka", type: "note", title: "Quokka Rollout", markdown_body: "QUOKKA_BODY" });
    await addFact(storage, { entity_slug: "projects/quokka", fact: "Quokka ships in March", confidence: 0.9 });
    await putPage(storage, { slug: "projects/wombat", type: "note", title: "Wombat Migration", markdown_body: "w" });
    await addFact(storage, { entity_slug: "projects/wombat", fact: "Wombat moves to RDS", confidence: 0.8 });
    for (let i = 0; i < 12; i++) {
      await putPage(storage, { slug: `crowd/p${i}`, type: "person", title: `Crowd ${i}`, markdown_body: "c" });
    }
    // Soft-stub: facts without a page.
    await addFact(storage, { entity_slug: "people/ghost", fact: "GHOST_FACT stub only", confidence: 0.95 });
    // Tenant A: one world fact and one private fact on its own page.
    await addFact(storage, { entity_slug: "team-a/alice", fact: "AAA_WORLD visible fact", source_id: A, visibility: "world" });
    await addFact(storage, { entity_slug: "team-a/alice", fact: "AAA_PRIVATE hidden fact", source_id: A, visibility: "private" });
    await addFact(storage, { entity_slug: "team-b/alice", fact: "BBB_WORLD other tenant", source_id: B, visibility: "world" });
    // Diary content in tenant A: one by slug prefix, one by page type.
    await putPage(storage, { slug: "life/diary/2026-01-01", type: "journal", title: "Diary Day", markdown_body: "d", source_id: A, allowAdHocType: true });
    await addFact(storage, { entity_slug: "life/diary/2026-01-01", fact: "AAA_DIARY_FACT", source_id: A, visibility: "world" });
    await putPage(storage, { slug: "notes/musings", type: "journal", title: "Musings", markdown_body: "m", source_id: A, allowAdHocType: true });
    await addFact(storage, { entity_slug: "notes/musings", fact: "AAA_JOURNAL_FACT", source_id: A, visibility: "world", confidence: 0.99 });
    // A journal page with a declared alias resolves ahead of a title match.
    // A declared alias resolves ahead of a title match.
    await putPage(storage, { slug: "notes/evening-log", type: "journal", title: "Evening Log", markdown_body: "e", compiled_truth: { aliases: ["Evening Log"] }, source_id: A, allowAdHocType: true });
    await putPage(storage, { slug: "projects/koala", type: "note", title: "Koala Launch", markdown_body: "k", source_id: A });
  });

  afterAll(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  afterEach(() => {
    delete process.env["MEMRAIN_TENANT_FAIL_CLOSED"];
  });

  it("puts explicit slugs before window-resolved entities, and cards before facts", async () => {
    const p = await call({ slugs: ["projects/wombat"], window: "user: how is the Quokka Rollout going?" });
    expect(p.ok).toBe(true);
    expect(p.cards.map(c => c.slug)).toEqual(["projects/wombat", "projects/quokka"]);
    expect(p.facts.length).toBeGreaterThan(0);
    expect(Object.keys(p)).toEqual(["ok", "cards", "facts", "budget"]);
  });

  it("dedupes explicit slugs and window mentions of the same entity", async () => {
    const p = await call({
      slugs: ["projects/quokka", "projects/quokka", "projects/wombat"],
      window: "user: Quokka Rollout and Wombat Migration",
    });
    expect(p.cards.map(c => c.slug)).toEqual(["projects/quokka", "projects/wombat"]);
  });

  it("never builds more than 8 cards, even for 12 slugs and a larger max", async () => {
    const slugs = Array.from({ length: 12 }, (_, i) => `crowd/p${i}`);
    const viaTool = await call({ slugs, max_entities: 8, token_budget: 8000 });
    expect(viaTool.cards).toHaveLength(8);
    const direct = await buildContextPack(storage, { slugs, maxEntities: 50, tokenBudget: 8000 });
    expect(direct.cards.map(c => c.slug)).toEqual(slugs.slice(0, 8));
    const byDefault = await call({ slugs, token_budget: 8000 });
    expect(byDefault.cards).toHaveLength(5);
  });

  it("gives a missing slug and an out-of-grant slug byte-identical output", async () => {
    const hidden = await call({ slugs: ["team-b/alice"] }, auth(A));
    const missing = await call({ slugs: ["team-b/nobody-here"] }, auth(A));
    expect(JSON.stringify(hidden)).toBe(JSON.stringify(missing));
    expect(hidden.cards).toEqual([]);
    const malformed = await call({ slugs: ["Not A Slug!", 42] }, auth(A));
    expect(malformed.cards).toEqual([]);
  });

  it("builds no card for a soft-stub entity", async () => {
    const p = await call({ slugs: ["people/ghost"] });
    expect(p.cards).toEqual([]);
  });

  it("keeps card facts out of the brain facts", async () => {
    const p = await call({ slugs: ["people/ghost", "projects/quokka"], facts_limit: 25, token_budget: 8000 });
    const onCards = new Set(p.cards.flatMap(c => c.facts.map(f => f.id)));
    expect(onCards.size).toBeGreaterThan(0);
    for (const f of p.facts) expect(onCards.has(f.id)).toBe(false);
    expect(p.facts.some(f => f.entity_slug === "projects/quokka")).toBe(false);
  });

  it("shows the operator both tenants' facts on a shared entity", async () => {
    const p = await call({ slugs: [ENTITY_SLUG], token_budget: 8000 });
    const card = p.cards.find(c => c.slug === ENTITY_SLUG)!;
    const text = card.facts.map(f => f.fact).join(" ");
    expect(text).toContain(A_FACT);
    expect(text).toContain(B_FACT);
    expect(JSON.stringify(card)).not.toContain("markdown_body");
  });

  it("holds no tenant bytes for a caller with no grant", async () => {
    process.env["MEMRAIN_TENANT_FAIL_CLOSED"] = "1";
    const p = await call(
      { slugs: [ENTITY_SLUG, "team-a/alice", "team-b/alice"], window: "Quokka Rollout", token_budget: 8000 },
      noGrant,
    );
    expect(p.cards).toEqual([]);
    expect(p.facts).toEqual([]);
    expect(p.budget.used_tokens).toBeLessThan(20);
    const body = JSON.stringify(p).toLowerCase();
    for (const t of [...TENANT_A_TOKENS, ...TENANT_B_TOKENS]) expect(body).not.toContain(t.toLowerCase());
  });

  it("floors a remote caller to world-visible facts inside its grant", async () => {
    const p = await call({ slugs: ["team-a/alice"], facts_limit: 25, token_budget: 8000 }, auth(A));
    const body = JSON.stringify(p);
    expect(body).toContain("AAA_WORLD");
    expect(body).not.toContain("AAA_PRIVATE");
    expect(body).not.toContain(A_FACT); // seeded private
    for (const t of TENANT_B_TOKENS) expect(body.toLowerCase()).not.toContain(t.toLowerCase());
  });

  it("fences diary entities from a remote caller, by slug and by page type", async () => {
    const remote = await call(
      { slugs: ["life/diary/2026-01-01", "notes/musings"], facts_limit: 25, token_budget: 8000 },
      auth(A),
    );
    expect(remote.cards).toEqual([]);
    expect(JSON.stringify(remote)).not.toContain("AAA_DIARY_FACT");
    const missing = await call({ slugs: ["life/diary/1999-01-01", "notes/nothing"], facts_limit: 25, token_budget: 8000 }, auth(A));
    expect(JSON.stringify(remote)).toBe(JSON.stringify(missing));

    // Fenced by page type only: its world-visible facts stay out of facts[] too.
    const brain = await call({ facts_limit: 25, token_budget: 8000 }, auth(A));
    expect(brain.facts.some(f => f.entity_slug === "notes/musings")).toBe(false);
    expect(JSON.stringify(brain)).not.toContain("AAA_JOURNAL_FACT");

    const operator = await call({ slugs: ["life/diary/2026-01-01", "notes/musings"] });
    expect(operator.cards.map(c => c.slug)).toEqual(["life/diary/2026-01-01", "notes/musings"]);
  });

  it("does not let a fenced window match take an entity slot", async () => {
    const window = "user: Evening Log and Koala Launch";
    // The operator sees the journal page win the only slot.
    const operator = await call({ window, max_entities: 1, token_budget: 8000 });
    expect(operator.cards.map(c => c.slug)).toEqual(["notes/evening-log"]);
    const withJournal = await call({ window, max_entities: 1, token_budget: 8000 }, auth(A));
    const without = await call({ window: "user: Nothing Here and Koala Launch", max_entities: 1, token_budget: 8000 }, auth(A));
    expect(withJournal.cards.map(c => c.slug)).toEqual(["projects/koala"]);
    expect(JSON.stringify(withJournal)).toBe(JSON.stringify(without));
  });

  it("fills facts_limit past fenced facts", async () => {
    const p = await buildContextPack(storage, {
      factsLimit: 3,
      fenced: async slug => slug !== "projects/wombat",
    });
    expect(p.facts.map(f => f.entity_slug)).toEqual(["projects/wombat"]);
    const q = await buildContextPack(storage, { factsLimit: 5, fenced: async slug => slug === "people/ghost" });
    expect(q.facts).toHaveLength(5);
    expect(q.facts.some(f => f.entity_slug === "people/ghost")).toBe(false);
  });

  it("returns top brain facts under the budget for an empty call", async () => {
    const p = await call({});
    expect(p.cards).toEqual([]);
    expect(p.facts.length).toBeGreaterThan(0);
    expect(p.budget.token_budget).toBe(1500);
    expect(p.budget.used_tokens).toBeLessThanOrEqual(1500);
  });

  it("honors the operator MEMRAIN_FACT_DECAY default instead of forcing decay on", async () => {
    await putPage(storage, { slug: "projects/numbat", type: "note", title: "Numbat", markdown_body: "n" });
    await addFact(storage, { entity_slug: "projects/numbat", fact: "NUMBAT_EXPIRED claim", confidence: 0.9 });
    await storage.engine().query(
      "UPDATE entity_facts SET valid_until = '2000-01-01' WHERE entity_slug = $1",
      ["projects/numbat"],
    );
    const facts = async () =>
      (await call({ slugs: ["projects/numbat"], token_budget: 8000 })).cards[0]!.facts.map(f => f.fact);
    expect(await facts()).toEqual([]);
    process.env["MEMRAIN_FACT_DECAY"] = "0";
    try {
      expect(await facts()).toEqual(["NUMBAT_EXPIRED claim"]);
    } finally {
      delete process.env["MEMRAIN_FACT_DECAY"];
    }
  });

  it("takes names as one comma-separated text, as the array", async () => {
    const list = await call({ slugs: ["projects/wombat", "projects/quokka"] });
    const text = await call({ slugs: " projects/wombat, projects/quokka ," });
    expect(text.cards.map((c) => c.slug)).toEqual(["projects/wombat", "projects/quokka"]);
    expect(text.cards).toEqual(list.cards);
  });

  it("rejects a non-array `slugs`", async () => {
    const r = await dispatchTool(storage, { name: "context_pack", arguments: { slugs: { a: "projects/quokka" } } }, {});
    expect(r.isError).toBe(true);
  });
});

describe("context_pack budget", () => {
  let dir: string;
  let storage: Storage;
  const ENTITIES = Array.from({ length: 8 }, (_, i) => `people/e${i}`);
  const LONG = "x".repeat(280);

  beforeAll(async () => {
    ({ dir, storage } = tmpStorage("memrain-context-pack-budget-"));
    await storage.init();
    for (const [i, slug] of ENTITIES.entries()) {
      await putPage(storage, { slug, type: "person", title: `Entity ${i}`, markdown_body: "b" });
      for (let j = 0; j < 25; j++) {
        await addFact(storage, { entity_slug: slug, fact: `e${i} fact ${j} ${LONG}`, confidence: 0.5 + j / 100 });
      }
      await storage.engine().query(
        `INSERT INTO timeline_events (slug, occurred_at, event, detail, source_label, source_chunk_id)
         VALUES ($1, '2026-01-0${(i % 9) + 1}T00:00:00Z', $2, '', '', NULL)`,
        [slug, `event for e${i} ${LONG}`],
      );
    }
  });

  afterAll(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  for (const budget of [200, 800, 8000]) {
    it(`stays within ${budget} tokens and counts what it dropped`, async () => {
      const p = await buildContextPack(storage, { slugs: ENTITIES, maxEntities: 8, tokenBudget: budget, decay: true });
      expect(p.budget.token_budget).toBe(budget);
      expect(p.budget.used_tokens).toBeLessThanOrEqual(budget);
      expect(serializedCost(p)).toBeLessThanOrEqual(p.budget.used_tokens);
      expect(p.cards.length + p.budget.cards_dropped).toBe(8);
      expect(p.facts.length + p.budget.facts_dropped).toBe(10);
      const cardFacts = p.cards.reduce((n, c) => n + c.facts.length, 0);
      expect(cardFacts + p.budget.card_facts_dropped).toBe(5 * p.cards.length);
      const cardEvents = p.cards.reduce((n, c) => n + c.recent.length, 0);
      expect(cardEvents + p.budget.card_events_dropped).toBe(p.cards.length);
      // Facts outrank events: a card that lost a fact carries no event.
      for (const c of p.cards) if (c.facts.length < 5) expect(c.recent).toEqual([]);
      // Facts only once every card is in.
      if (p.facts.length > 0) expect(p.budget.cards_dropped).toBe(0);
      expect(p.cards.length).toBeGreaterThan(0);
    });
  }

  it("clamps the budget into 200..8000", async () => {
    const low = await buildContextPack(storage, { tokenBudget: 5 });
    expect(low.budget.token_budget).toBe(200);
    const high = await buildContextPack(storage, { tokenBudget: 1_000_000 });
    expect(high.budget.token_budget).toBe(8000);
  });
});

describe("context_pack marks what the assistant said", () => {
  let dir: string;
  let storage: Storage;

  beforeAll(async () => {
    ({ dir, storage } = tmpStorage("memrain-context-pack-speaker-"));
    await storage.init();
    await putPage(storage, { slug: "projects/numbat", type: "note", title: "Numbat", markdown_body: "n" });
    // The assistant's claim outranks the operator's on confidence alone.
    await addFact(storage, { entity_slug: "projects/numbat", fact: "Use pgvector", confidence: 0.95, attributed_to: "assistant" });
    await addFact(storage, { entity_slug: "projects/numbat", fact: "Numbat ships in May", confidence: 0.6, attributed_to: "user" });
    await addFact(storage, { entity_slug: "people/quoll", fact: "Try HNSW", confidence: 0.9, attributed_to: "assistant" });
    await addFact(storage, { entity_slug: "people/quoll", fact: "Quoll owns billing", confidence: 0.5 });
  });

  afterAll(async () => {
    await storage.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("labels assistant claims and lists them after the operator's", async () => {
    const p = await buildContextPack(storage, { slugs: ["projects/numbat"], decay: false });
    expect(p.cards[0]!.facts.map((f) => f.fact)).toEqual([
      "Numbat ships in May",
      "(assistant said) Use pgvector",
    ]);
    expect(p.facts.map((f) => f.fact)).toEqual(["Quoll owns billing", "(assistant said) Try HNSW"]);
  });

  it("still orders them on the redacted shape, which carries no text", async () => {
    const p = await buildContextPack(storage, { slugs: ["projects/numbat"], decay: false, redact: true });
    expect(p.cards[0]!.facts.map((f) => Math.round(f.confidence * 100) / 100)).toEqual([0.6, 0.95]);
  });
});

for (const spec of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`context_pack contested facts ${spec.name}`, () => {
  let db: Awaited<ReturnType<typeof spec.open>>;
  const ids: Record<string, number> = {};

  async function claim(key: string, entity: string, value: string, extra: Record<string, unknown> = {}) {
    const values = {
      entity_slug: entity, fact: `${entity} revenue ${value}`, claim_metric: "revenue", claim_value: value,
      claim_unit: "USD", claim_period: "monthly", valid_from: "2026-11-01", source_id: "default",
      visibility: "world", confidence: 0.9, ...extra,
    };
    const keys = Object.keys(values);
    ids[key] = Number((await db.storage.engine().query<{ id: string }>(
      `INSERT INTO entity_facts (${keys.join(",")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(",")}) RETURNING id::text`,
      Object.values(values),
    )).rows[0]!.id);
  }

  beforeAll(async () => {
    db = await spec.open();
    await putPage(db.storage, { slug: "projects/acme", type: "note", title: "Acme", markdown_body: "a" });
    await claim("cardA", "projects/acme", "100");
    await claim("cardB", "projects/acme", "120");
    await claim("cardPrivate", "projects/acme", "130", { visibility: "private" });
    await claim("brainA", "projects/beta", "5");
    await claim("brainB", "projects/beta", "7");
  });
  afterAll(async () => {
    await db.close();
  });

  it("flags conflicting claims on cards and in brain facts", async () => {
    const p = await buildContextPack(db.storage, { slugs: ["projects/acme"], decay: false, tokenBudget: 8000 });
    const card = new Map(p.cards[0]!.facts.map((f) => [f.id, f.contested_with]));
    expect(card.get(ids.cardA!)).toEqual([ids.cardB!, ids.cardPrivate!]);
    const brain = new Map(p.facts.map((f) => [f.id, f.contested_with]));
    expect(brain.get(ids.brainA!)).toEqual([ids.brainB!]);
  });

  it("never names a peer the remote caller cannot see", async () => {
    const p = await buildContextPack(db.storage, {
      slugs: ["projects/acme"], decay: false, tokenBudget: 8000, visibility: ["world"], remote: true, sourceIds: ["default"],
    });
    const card = new Map(p.cards[0]!.facts.map((f) => [f.id, f.contested_with]));
    expect(card.get(ids.cardA!)).toEqual([ids.cardB!]);
    expect(card.get(ids.cardB!)).toEqual([ids.cardA!]);
  });

  it("drops the peers on the redacted shape", async () => {
    const p = await buildContextPack(db.storage, { slugs: ["projects/acme"], decay: false, tokenBudget: 8000, redact: true });
    expect(JSON.stringify(p)).not.toContain("contested_with");
  });
});

for (const spec of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`context_pack core memory ${spec.name}`, () => {
  let db: Awaited<ReturnType<typeof spec.open>>;
  const LONG = "Prefers short answers. ".repeat(200);

  beforeAll(async () => {
    db = await spec.open();
    await db.storage.engine().query("INSERT INTO sources (id, kind, path_prefix) VALUES ('other', 'other', '/other/') ON CONFLICT DO NOTHING");
    await putPage(db.storage, { slug: "me/profile", type: "note", title: "About me", markdown_body: "Operator works on Memrain." });
    await putPage(db.storage, { slug: "me/style", type: "note", title: "Style", markdown_body: LONG });
    await putPage(db.storage, { slug: "me/gone", type: "note", title: "Gone", markdown_body: "GONE_BODY" });
    await db.storage.engine().query("UPDATE pages SET deleted_at = now() WHERE slug = 'me/gone'");
    await putPage(db.storage, { slug: "other/secret", type: "note", title: "Other", markdown_body: "OTHER_BODY", source_id: "other" });
    await putPage(db.storage, { slug: "life/diary/2026-11-01", type: "journal", title: "Diary", markdown_body: "DIARY_BODY", allowAdHocType: true });
    await putPage(db.storage, { slug: "me/held", type: "note", title: "Held", markdown_body: "HELD_BODY" });
    await db.storage.engine().query(`INSERT INTO documents(id,source_path,title,source_id,frontmatter)
      VALUES('core-held-doc','page://me/held','Held','default','{"quarantine":true}'::jsonb)`);
    await putPage(db.storage, { slug: "projects/acme", type: "note", title: "Acme", markdown_body: "a" });
    await putPage(db.storage, { slug: "me/log", type: "note", title: "Log", markdown_body:
      "Works on Memrain.\n\n## Timeline\n- 2026-11-01 \u2014 SHIPPED_ROW\n### 2026-11-02 \u2014 HEADER_ROW\n\n## Notes\nKeep it short.\n```\n## Timeline\n```" });
    await putPage(db.storage, { slug: "me/plan", type: "note", title: "Plan", markdown_body:
      "Roadmap.\n\n## Timeline\nQ1: ship the importer\nQ2: open the beta\n\n## Notes\nn" });
  });
  afterAll(async () => {
    await db.close();
  });
  afterEach(() => {
    delete process.env["MEMRAIN_CONTEXT_CORE_SLUGS"];
    delete process.env["MEMRAIN_CONTEXT_CORE_MAX_CHARS"];
  });

  const pack = (opts: Parameters<typeof buildContextPack>[1] = {}) =>
    buildContextPack(db.storage, { slugs: ["projects/acme"], decay: false, ...opts });

  it("is off unless core slugs are configured", async () => {
    expect(await pack()).not.toHaveProperty("core");
  });

  it("puts live core pages before the cards, capped at 2,000 characters", async () => {
    process.env["MEMRAIN_CONTEXT_CORE_SLUGS"] = "me/profile, me/style";
    process.env["MEMRAIN_CONTEXT_CORE_MAX_CHARS"] = "5000";
    const p = await pack({ tokenBudget: 8000 });
    expect(Object.keys(p).indexOf("core")).toBeLessThan(Object.keys(p).indexOf("cards"));
    expect(p.core!.pages.map((c) => c.slug)).toEqual(["me/profile", "me/style"]);
    expect(p.core!.pages[0]).toEqual({ slug: "me/profile", title: "About me", text: "Operator works on Memrain." });
    expect(p.core!.pages.reduce((n, c) => n + c.text.length, 0)).toBe(2000);
    expect(p.core!.truncated).toBe(true);
    expect(p.cards.map((c) => c.slug)).toEqual(["projects/acme"]);
  });

  it("renders the compiled truth without the timeline section", async () => {
    process.env["MEMRAIN_CONTEXT_CORE_SLUGS"] = "me/log";
    const p = await pack({ tokenBudget: 8000 });
    expect(p.core!.pages).toEqual([{ slug: "me/log", title: "Log", text: "Works on Memrain.\n\n## Notes\nKeep it short.\n```\n## Timeline\n```" }]);
    expect(p.core!.truncated).toBe(false);
  });

  // Value: protects=a prose Timeline section stays in the always-loaded block;
  // fails_when=every section titled Timeline is stripped whatever it holds.
  it("keeps a Timeline section of prose milestones", async () => {
    process.env["MEMRAIN_CONTEXT_CORE_SLUGS"] = "me/plan";
    const p = await pack({ tokenBudget: 8000 });
    expect(p.core!.pages[0]!.text).toContain("Q1: ship the importer");
  });

  it("leaves no trace of deleted, out-of-scope, fenced, quarantined or redacted core pages", async () => {
    const plain = await pack({ sourceIds: ["default"], remote: true, visibility: ["world"] });
    process.env["MEMRAIN_CONTEXT_CORE_SLUGS"] = "me/gone,other/secret,life/diary/2026-11-01,me/held,not/a-page";
    expect(await pack({ sourceIds: ["default"], remote: true, visibility: ["world"] })).toEqual(plain);
    process.env["MEMRAIN_CONTEXT_CORE_SLUGS"] = "me/profile";
    expect(await pack({ redact: true })).not.toHaveProperty("core");
  });

  it("stays inside a tiny token budget and says it was cut", async () => {
    process.env["MEMRAIN_CONTEXT_CORE_SLUGS"] = "me/style";
    const p = await pack({ tokenBudget: 200 });
    expect(p.core!.truncated).toBe(true);
    expect(estTokens(JSON.stringify({ core: p.core, cards: p.cards, facts: p.facts }))).toBeLessThanOrEqual(200);
    expect(p.budget.used_tokens).toBeLessThanOrEqual(200);
  });
});

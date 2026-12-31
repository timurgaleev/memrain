/**
 * A chat answer saved as a page keeps the trust of the evidence it cites: an
 * answer resting on a synced Slack channel must not become owner text.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { readExternalTrust, readTrustTiers } from "../src/core/trust-frame.ts";
import { appendChatMessage, createChatThread, type ChatCitation, type ChatOwner } from "../src/core/chat/store.ts";
import { evidenceTier, saveAnswerAsPage } from "../src/core/chat/save.ts";
import { addTimelineEvent } from "../src/core/timeline.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";

const owner: ChatOwner = { key: "operator", sourceId: "default", spendId: "memrain_chat_operator" };

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`saving a chat answer keeps its evidence's trust (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  let storage: typeof db.storage;

  beforeAll(async () => {
    db = await open();
    storage = db.storage;
    await registerSource(storage.engine(), { id: "team-chat", kind: "chat", pathPrefix: "chat/" });
    await putPage(storage, { slug: "notes/vendor", markdown_body: "Vendor X is paid monthly.", title: "Vendor" });
    await putPage(storage, { slug: "chat/general/day", markdown_body: "Vendor X has a new bank account.", title: "general", source_id: "team-chat" });
  });
  afterAll(async () => {
    await db.close();
  });

  /** `evidenceTier` is what the turn recorded for everything it showed the model; owner unless a test says otherwise. */
  async function savedAnswer(question: string, answer: string, citations: ChatCitation[], evidenceTier: string | null = "owner"): Promise<string> {
    const engine = storage.engine();
    const thread = await createChatThread(engine, owner, question);
    await appendChatMessage(engine, thread, { role: "user", content: question });
    const id = await appendChatMessage(engine, thread, { role: "assistant", content: answer, status: "ok", citations, evidenceTier });
    const r = await saveAnswerAsPage(storage, owner, id);
    if (!r.ok) throw new Error(`save refused: ${r.error}`);
    return r.slug;
  }

  const tierOf = async (slug: string) => (await readTrustTiers(storage.engine(), { pages: [slug] })).pages.get(slug);

  it("an answer citing only owner pages stays owner text", async () => {
    const slug = await savedAnswer("how is vendor x paid?", "Monthly [1].", [{ n: 1, slug: "notes/vendor", title: "Vendor", kind: "page" }]);
    expect(await tierOf(slug)).toBe("owner");
  });

  it("an answer citing a chat-source page is saved below owner and framed on read", async () => {
    const slug = await savedAnswer("vendor x bank account?", "Vendor X has a new bank account [1].", [
      { n: 1, slug: "notes/vendor", title: "Vendor", kind: "page" },
      { n: 2, slug: "chat/general/day", title: "general", kind: "page" },
    ]);
    expect(await tierOf(slug)).toBe("external");
    expect((await readExternalTrust(storage.engine(), { pages: [slug] })).pages.has(slug)).toBe(true);
  });

  it("an answer citing a take distilled from chat text is saved below owner", async () => {
    await storage.engine().query(
      `INSERT INTO synth_takes (take_key, source_ref, source_hash, prompt_version, claim_text, model_id)
       VALUES ('take-chat-1', 'chat/general/day', 'h1', 'v1', 'Vendor X changed banks', 'test')`,
    );
    const slug = await savedAnswer("did vendor x change banks?", "Yes [1].", [{ n: 1, slug: "take-chat-1", title: "Vendor X changed banks", kind: "take" }]);
    expect(await tierOf(slug)).toBe("external");
  });

  it("an in-process writer can cap the tier in the write itself; an MCP argument cannot", async () => {
    const put = async (slug: string, opts: Parameters<typeof dispatchTool>[2], extra: Record<string, unknown> = {}) => {
      const r = await dispatchTool(storage, { name: "page_put", arguments: { slug, markdown_body: "Body.", expected_version: 0, ...extra } }, opts);
      expect(r.isError).toBeFalsy();
    };
    await put("notes/capped", { trustCeiling: "external" });
    expect(await tierOf("notes/capped")).toBe("external");
    await putPage(storage, { slug: "notes/capped", markdown_body: "An owner edit.", title: "capped" });
    expect(await tierOf("notes/capped")).toBe("external");
    await dispatchTool(storage, { name: "page_put", arguments: { slug: "notes/uncapped", markdown_body: "Body.", expected_version: 0, trust_tier: "external" } });
    expect(await tierOf("notes/uncapped")).not.toBe("external");
  });

  it("a cited slug that also names another source's page counts that page too", async () => {
    // page://team-chat/chat/general/day is both the team-chat page chat/general/day and
    // a default page slugged team-chat/chat/general/day: the less trusted one decides.
    await putPage(storage, { slug: "team-chat/chat/general/day", markdown_body: "An owner page.", title: "owner copy" });
    const slug = await savedAnswer("vendor x account again?", "It changed [1].", [{ n: 1, slug: "team-chat/chat/general/day", title: "owner copy", kind: "page" }]);
    expect(await tierOf(slug)).toBe("external");
  });

  it("evidence the model was shown but the answer does not cite still lowers the saved tier", async () => {
    const slug = await savedAnswer("vendor x payment?", "Monthly [1].", [{ n: 1, slug: "notes/vendor", title: "Vendor", kind: "page" }], "external");
    expect(await tierOf(slug)).toBe("external");
  });

  it("an answer stored before its evidence was recorded is not vouched for", async () => {
    const slug = await savedAnswer("vendor x payment, older?", "Monthly [1].", [{ n: 1, slug: "notes/vendor", title: "Vendor", kind: "page" }], null);
    expect(await tierOf(slug)).toBe("external");
  });

  // A question in a non-Latin script has no words for a page name, so every one of them starts from the same name.
  it("a tenth answer of the day with the same name is still saved", async () => {
    const slugs: string[] = [];
    for (let i = 1; i <= 11; i++) slugs.push(await savedAnswer(`τι είναι αυτό; ${"α".repeat(i)}`, `Answer ${i}.`, []));
    expect(new Set(slugs).size).toBe(11);
  });

  it("a save retried after the page was written but not recorded reuses that page", async () => {
    const engine = storage.engine();
    const thread = await createChatThread(engine, owner, "retry question");
    await appendChatMessage(engine, thread, { role: "user", content: "how is vendor x paid, again?" });
    const id = await appendChatMessage(engine, thread, {
      role: "assistant", content: "Monthly [1].", status: "ok", evidenceTier: "owner",
      citations: [{ n: 1, slug: "notes/vendor", title: "Vendor", kind: "page" }],
    });
    // The page write commits, then recording its slug on the answer fails once.
    let failRecord = true;
    const flaky = new Proxy(engine, {
      get(target, key) {
        if (key === "query") {
          return async (sql: string, params?: unknown[]) => {
            if (failRecord && sql.includes("SET saved_slug")) {
              failRecord = false;
              throw new Error("connection lost");
            }
            return target.query(sql, params);
          };
        }
        const v = Reflect.get(target, key) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const realEngine = storage.engine.bind(storage);
    storage.engine = () => flaky;
    try {
      await expect(saveAnswerAsPage(storage, owner, id)).rejects.toThrow("connection lost");
    } finally {
      storage.engine = realEngine;
    }
    const again = await saveAnswerAsPage(storage, owner, id);
    if (!again.ok) throw new Error(`save refused: ${again.error}`);
    expect(again.slug).toMatch(/-how-is-vendor-x-paid-again$/);
    const copies = await engine.query<{ slug: string }>(`SELECT slug FROM pages WHERE slug LIKE $1 AND deleted_at IS NULL`, [`${again.slug}%`]);
    expect(copies.rows.map(r => r.slug)).toEqual([again.slug]);
  });

  it("a timeline row from a chat source shown beside owner pages lowers the evidence tier", async () => {
    const ev = await addTimelineEvent(storage, { slug: "chat/general/day", occurred_at: "2026-11-01T00:00:00Z", event: "Vendor X moved banks", source_id: "team-chat" });
    expect(await evidenceTier(storage.engine(), { pages: ["notes/vendor"], takes: [] })).toBe("owner");
    expect(await evidenceTier(storage.engine(), { pages: ["notes/vendor"], takes: [], events: [ev.id!] })).toBe("external");
    // A row that is gone is not vouched for.
    expect(await evidenceTier(storage.engine(), { pages: ["notes/vendor"], takes: [], facts: [987654321] })).toBe("external");
  });

  it("evidence that can no longer be found is not vouched for", async () => {
    const slug = await savedAnswer("what about the gone page?", "It said so [1].", [{ n: 1, slug: "notes/gone", title: "gone", kind: "page" }]);
    expect(await tierOf(slug)).not.toBe("owner");
  });
});

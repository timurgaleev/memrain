/**
 * Automated and transactional mail opens no promise to the owner and no decision (core/loops/transactional.ts,
 * extract.ts), and the cleanup closes the ones opened before that rule.
 * Value: protects=loops_list and the waiting views from "Shop will deliver on Monday" and "the password follows by
 * SMS"; fails_when=an automated thread is still sent to the model or opens a promise to the owner, a person's promise in
 * a personal mail is dropped, the owner's own promise in a shop thread is lost, a dry run writes, or the cleanup closes a
 * person's promise; why_new=the transactional rule and its cleanup are new; seam=none.
 * no_claim=the model is a stub at our LLM seam; real extraction quality is not exercised.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { renderMailThread } from "../src/core/connectors/render.ts";
import type { ConnectorContext, MailMessage } from "../src/core/connectors/model.ts";
import { recordLoopThread, reopenJudgedLoop } from "../src/core/loops/store.ts";
import { extractLoops } from "../src/core/loops/extract.ts";
import { cleanupTransactional, isTransactionalThread } from "../src/core/loops/transactional.ts";
import type { LlmFn } from "../src/core/llm/haiku.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);

const ME = "me@example.com";
const CTX: ConnectorContext = { service: "gmail", accountLabel: ME };
const SRC = "mail";
const H = 3_600_000;
let seq = 0;

function msg(from: string, to: string, ageHours: number, body: string, extra: Partial<MailMessage> = {}): MailMessage {
  seq++;
  return {
    id: `t${seq}`, messageIdHeader: null, subject: "Your order", from: { name: null, email: from }, to: [{ name: null, email: to }], cc: [],
    date: new Date(Date.now() - ageHours * H).toISOString(), bodyText: body, bodyHtml: null, attachments: [], listUnsubscribe: false, categories: [],
    ...extra,
  };
}

async function storeThread(storage: Storage, threadId: string, messages: MailMessage[], labels?: string[]): Promise<string> {
  const page = renderMailThread(CTX, { threadId, messages, ...(labels ? { labels } : {}) });
  const slug = `${SRC}/${page.slug}`;
  await putPage(storage, { slug, title: page.title, markdown_body: page.body, source_id: SRC, compiled_truth: page.truth });
  await recordLoopThread(storage.engine(), { sourceId: SRC, slug, signals: page.loop! });
  return slug;
}

function stub(answer: (user: string) => string): { fn: LlmFn; calls: string[] } {
  const calls: string[] = [];
  return { calls, fn: async (input) => { calls.push(input.user); return { text: answer(input.user), modelId: "stub", usage: { inputTokens: 500, outputTokens: 80 } }; } };
}

const owedToMe = (quote: string) => ({ direction: "owed_to_me", text: quote, counterparty_name: "Sender", counterparty_email: "", due_iso: null, quote });

describe("automated mail test", () => {
  const sig = (messages: Array<Record<string, boolean>>) => ({ messages });
  it("needs every other sender to be machine or bulk mail, or an automated provider label", () => {
    expect(isTransactionalThread(sig([{ mine: false, machine: true }]), null)).toBe(true);
    expect(isTransactionalThread(sig([{ mine: false, bulk: true }, { mine: true }]), null)).toBe(true);
    expect(isTransactionalThread(sig([{ mine: false }]), ["inbox", "category_updates"])).toBe(true);
    expect(isTransactionalThread(sig([{ mine: false, machine: true }, { mine: false }]), ["inbox"])).toBe(false);
    expect(isTransactionalThread(sig([{ mine: true }]), ["category_updates"])).toBe(false);
    expect(isTransactionalThread(JSON.stringify(sig([{ mine: false }])), JSON.stringify(["category_promotions"]))).toBe(true);
    expect(isTransactionalThread(null, null)).toBe(false);
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`transactional mail (${name})`, () => {
  it("skips an automated thread, keeps a person's promise and the owner's own one, and previews without writing", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: SRC, kind: "mailbox", pathPrefix: "/mail" });
      const delivery = await storeThread(db.storage, "th-delivery", [
        msg("orders@shop.example", ME, 3, "Shop will deliver your parcel on Monday. Thank you for your order.", { categories: ["updates"] }),
      ], ["INBOX", "CATEGORY_UPDATES"]);
      const person = await storeThread(db.storage, "th-person", [
        msg("ana@example.net", ME, 2, "We will send the signed contract next week."),
      ]);
      const returns = await storeThread(db.storage, "th-return", [
        msg(ME, "support@shop.example", 6, "I will send the return label tomorrow."),
        msg("support@shop.example", ME, 1, "We will refund you within five days."),
      ], ["INBOX", "CATEGORY_UPDATES"]);
      const answers: Record<string, unknown> = {
        "Shop will deliver": { commitments: [owedToMe("Shop will deliver your parcel on Monday.")], decisions_pending: [] },
        "signed contract": { commitments: [owedToMe("We will send the signed contract next week.")], decisions_pending: [] },
        "return label": {
          commitments: [
            { direction: "owed_by_me", text: "Send the return label", counterparty_name: "Shop", counterparty_email: "", due_iso: null, quote: "I will send the return label tomorrow." },
            owedToMe("We will refund you within five days."),
          ],
          decisions_pending: [],
        },
      };
      const llm = stub((user) => JSON.stringify(Object.entries(answers).find(([k]) => user.includes(k))?.[1] ?? { commitments: [], decisions_pending: [] }));

      const before = (await e.query(`SELECT count(*)::int AS n FROM loop_extract_scans`)).rows;
      const dry = await extractLoops(e, SRC, { llmFn: llm.fn, kinds: ["mail"], dryRun: true });
      expect(dry.transactional).toBe(2);
      expect(dry.pages!.find((p) => p.slug === delivery)).toMatchObject({ skipped: "transactional", items: [], costUsd: null });
      expect(dry.pages!.find((p) => p.slug === returns)!.items.map((i) => [i.type, i.dropped ?? null]))
        .toEqual([["commitment_owed_by_me", null], ["commitment_owed_to_me", "transactional"]]);
      expect(llm.calls.some((u) => u.includes("Shop will deliver"))).toBe(false);
      expect((await e.query(`SELECT count(*)::int AS n FROM loop_extract_scans`)).rows).toEqual(before);
      expect((await e.query(`SELECT count(*)::int AS n FROM open_loops`)).rows[0]).toEqual({ n: 0 });

      llm.calls.length = 0;
      const real = await extractLoops(e, SRC, { llmFn: llm.fn, kinds: ["mail"] });
      expect(real.transactional).toBe(2);
      expect(llm.calls.length).toBe(2);
      const rows = (await e.query<{ page_slug: string; loop_type: string }>(`SELECT page_slug, loop_type FROM open_loops WHERE status = 'open' ORDER BY page_slug, loop_type`)).rows;
      expect(rows).toEqual([
        { page_slug: person, loop_type: "commitment_owed_to_me" },
        { page_slug: returns, loop_type: "commitment_owed_by_me" },
      ].sort((a, b) => a.page_slug.localeCompare(b.page_slug)));
      // The skipped revision counts as read: the next run does not look at it again.
      expect((await e.query(`SELECT outcome FROM loop_extract_scans WHERE page_slug = $1`, [delivery])).rows).toEqual([{ outcome: "empty" }]);
      expect((await extractLoops(e, SRC, { llmFn: llm.fn, kinds: ["mail"] })).candidates).toBe(0);
    } finally {
      await db.close();
    }
  });

  it("cleans up the automated promises opened before, after a dry run that writes nothing, and they can be brought back", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: SRC, kind: "mailbox", pathPrefix: "/mail" });
      const meter = await storeThread(db.storage, "th-meter", [
        msg("service@utility.example", ME, 30, "The password for the meter interface will be sent separately by SMS.", { listUnsubscribe: true }),
      ]);
      const person = await storeThread(db.storage, "th-ana", [msg("ana@example.net", ME, 30, "I will send you the draft on Friday.")]);
      const insert = async (slug: string, key: string, type = "commitment_owed_to_me") => Number((await e.query<{ id: number }>(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, opened_at, last_activity_at)
         VALUES ($1, $2, $3, 'llm_extract', 'mail', $4, 'Promised to you', now(), now()) RETURNING id`, [SRC, key, type, slug])).rows[0]!.id);
      const a = await insert(meter, "llm:a");
      const b = await insert(meter, "llm:b", "decision_pending");
      const kept = await insert(person, "llm:c");
      const mine = await insert(meter, "llm:d", "commitment_owed_by_me");

      const snapshot = async () => (await e.query(`SELECT id, status, closed_by, updated_at FROM open_loops ORDER BY id`)).rows;
      const before = await snapshot();
      const dry = await cleanupTransactional(e, { dryRun: true });
      expect(await snapshot()).toEqual(before);
      expect(dry.closed).toBe(2);
      expect(dry.byType.map((g) => [g.loop_type, g.count])).toEqual([["commitment_owed_to_me", 1], ["decision_pending", 1]]);

      expect((await cleanupTransactional(e)).closed).toBe(2);
      const state = async (id: number) => (await e.query(`SELECT status, closed_by, reply_check_reason FROM open_loops WHERE id = $1`, [id])).rows[0];
      expect(await state(a)).toEqual({ status: "dropped", closed_by: "transactional", reply_check_reason: "automated or transactional mail" });
      expect((await state(b) as { closed_by: string }).closed_by).toBe("transactional");
      for (const id of [kept, mine]) expect((await state(id) as { status: string }).status).toBe("open");

      expect(await reopenJudgedLoop(e, undefined, a)).toMatchObject({ status: "open", closed_by: null });
      // The owner's Bring back holds: a second cleanup leaves it open.
      expect((await cleanupTransactional(e, { dryRun: true })).closed).toBe(0);
    } finally {
      await db.close();
    }
  });

  // Value: protects=a thread that becomes automated later (a label, a newer notice) losing the promise read from it
  // before; fails_when=the old loop stays open while the new revision is recorded as read, or one the owner brought back
  // is closed.
  it("closes what an earlier revision opened once the thread reads as automated, sparing a loop brought back", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await registerSource(e, { id: SRC, kind: "mailbox", pathPrefix: "/mail" });
      const first = msg("crew@meters.example", ME, 50, "We will switch the smart meter next week.");
      await storeThread(db.storage, "th-switch", [first]);
      const llm = stub(() => JSON.stringify({ commitments: [owedToMe("We will switch the smart meter next week.")], decisions_pending: [] }));
      await extractLoops(e, SRC, { llmFn: llm.fn, kinds: ["mail"] });
      const ref = (await e.query<{ thread_ref: string }>(`SELECT thread_ref FROM loop_threads`)).rows[0]!.thread_ref;
      const kept = Number((await e.query<{ id: number }>(
        `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, thread_ref, summary, opened_at, last_activity_at, kept_at)
         VALUES ($1, 'llm:kept', 'decision_pending', 'llm_extract', 'mail', $2, 'Kept by the owner', now(), now() - interval '1 day', now()) RETURNING id`,
        [SRC, ref])).rows[0]!.id);
      expect((await e.query(`SELECT status FROM open_loops WHERE detector = 'llm_extract' ORDER BY id`)).rows).toEqual([{ status: "open" }, { status: "open" }]);

      await storeThread(db.storage, "th-switch", [first, msg("crew@meters.example", ME, 2, "Reminder: the switch is on Tuesday.")], ["INBOX", "CATEGORY_UPDATES"]);
      llm.calls.length = 0;
      expect((await extractLoops(e, SRC, { llmFn: llm.fn, kinds: ["mail"] })).transactional).toBe(1);
      expect(llm.calls).toEqual([]);
      expect((await e.query(`SELECT id, status, closed_by FROM open_loops WHERE detector = 'llm_extract' ORDER BY id`)).rows.map((r) => [Number((r as { id: number }).id) === kept, (r as { status: string }).status, (r as { closed_by: string | null }).closed_by]))
        .toEqual([[false, "dropped", "transactional"], [true, "open", null]]);
    } finally {
      await db.close();
    }
  });
});

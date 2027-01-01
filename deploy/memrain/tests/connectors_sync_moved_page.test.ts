/**
 * An item that comes back under a new slug retires its old page through the
 * upstream deletion path before it settles, so a failed retirement leaves the
 * item unsettled and the next run tries again: the old page, which may hold
 * text the provider dropped, is never left live behind a settled item.
 */
import { describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { ConnectorClient } from "../src/core/connectors/client.ts";
import { accountRef } from "../src/core/connectors/model.ts";
import { softDeleteUpstreamPage } from "../src/core/connectors/retention.ts";
import { OperationError } from "../src/core/operation-error.ts";
import { splitOwnText } from "../src/core/own-text.ts";
import { appendPage } from "../src/core/pages.ts";
import { runConnectorSync, type SyncAccount, type SyncAdapter, type SyncDeps, type UpstreamDeletion } from "../src/core/connectors/sync-engine.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { fakeClock } from "./github-recorded.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { acquireWorkerLock } from "../src/core/jobs/worker-lock.ts";
import type { Storage } from "../src/core/storage.ts";

const ORIGIN = ["https://api", "provider", "test"].join(".");
const ACCOUNT_ID = "8f4b2e3c-5d6a-4b7c-8d9e-0f1a2b3c4d5e";
const SOURCE = "moves";

function adapter(slug: () => string, version: () => string): SyncAdapter {
  return {
    streams: () => ["s"],
    async page({ client }) {
      const res = await client.get("/v1/item");
      if (res.class !== "ok") return { ok: false, response: res };
      return { ok: true, items: [{ externalId: "t1", version: version(), slug: slug(), type: "connector-mail", title: "T", body: `Body at ${slug()}.\n` }], checkpoint: null, done: true };
    },
  };
}

function deps(a: SyncAdapter, onDelete: (item: UpstreamDeletion, fence: (tx: Engine) => Promise<void>) => Promise<void>): SyncDeps {
  const clock = fakeClock();
  return {
    adapter: a,
    tokenSource: async () => ({ token: async () => "tok-value-2", refresh: async () => "tok-value-2" }),
    client: (_a, tokenSource) => new ConnectorClient({
      origin: ORIGIN, tokenSource, fetch: async () => Response.json({}), now: clock.now, sleep: clock.sleep, maxRetries: 0,
    }),
    accounts: { markNeedsReconnect: async () => {} },
    onUpstreamDelete: async (_s: Storage, item, fence) => onDelete(item, fence),
    embedFn: async (t: string) => deterministicEmbed(t),
    env: { MEMRAIN_CONNECTORS_ENABLED: "1" },
  };
}

const account: SyncAccount = { id: ACCOUNT_ID, sourceId: SOURCE, provider: "test", enabled: true, status: "active", itemCapDaily: 5000, spendCapUsdDaily: 1 };

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`moved item pages (${name})`, () => {
  it("retires the old page before settling, and tries again when retiring fails", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "mailbox", pathPrefix: "mail/" });
      await e.query(`INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, $2, 'test', 'admin:operator', 'owner@example.test')`, [ACCOUNT_ID, SOURCE]);
      let slug = "mail/acct/2026-09/t1";
      let version = "1";
      const a = adapter(() => slug, () => version);
      const retired: string[] = [];
      await runConnectorSync(db.storage, account, deps(a, async () => {}));

      slug = "mail/acct/2026-11/t1";
      version = "2";
      const failing = await runConnectorSync(db.storage, account, deps(a, async () => { throw new OperationError("conflict", "busy"); }));
      expect(failing.counts.items_failed).toBe(1);
      const row = async () => (await e.query<{ page_slug: string }>(`SELECT page_slug FROM connector_items WHERE account_id = $1 AND external_id = 't1'`, [ACCOUNT_ID])).rows[0]!;
      // Not settled on the new slug: the next run still knows the old page.
      expect((await row()).page_slug).toBe("mail/acct/2026-09/t1");

      const ok = await runConnectorSync(db.storage, account, deps(a, async (item) => { retired.push(item.pageSlug ?? ""); }));
      expect(ok.counts.items_failed).toBe(0);
      expect(retired).toEqual(["mail/acct/2026-09/t1"]);
      expect((await row()).page_slug).toBe("mail/acct/2026-11/t1");
    } finally { await db.close(); }
  });

  // Value: protects=the page a newer run made current again from the run it replaced; fails_when=the old page's delete
  // commits without asking whether the run still holds the account; why_new=the checks before it can all pass first.
  it("a run that lost the account while retiring the old page takes the delete back and settles nothing", async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "mailbox", pathPrefix: "mail/" });
      await e.query(`INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, $2, 'test', 'admin:operator', 'owner@example.test')`, [ACCOUNT_ID, SOURCE]);
      const old = "mail/acct/2026-09/t1";
      await runConnectorSync(db.storage, account, deps(adapter(() => old, () => "1"), async () => {}));
      const lock = `connector-sync:${ACCOUNT_ID}`;
      const res = await runConnectorSync(db.storage, account, deps(adapter(() => "mail/acct/2026-11/t1", () => "2"), async (item, fence) => {
        await e.query(`UPDATE worker_lock SET heartbeat_at = NOW() - INTERVAL '1 day' WHERE id = $1`, [lock]);
        expect(await acquireWorkerLock(e, lock, "next-run", 900)).toBe(true);
        await e.transaction(async (tx) => {
          await tx.query(`UPDATE pages SET deleted_at = NOW() WHERE slug = $1`, [item.pageSlug]);
          await fence(tx);
        });
      }));
      expect(res.stop_reason).toBe("lock_lost");
      expect((await e.query(`SELECT 1 FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [old])).rows).toHaveLength(1);
      expect((await e.query(`SELECT page_slug, external_version FROM connector_items WHERE account_id = $1`, [ACCOUNT_ID])).rows).toEqual([{ page_slug: old, external_version: "1" }]);
    } finally { await db.close(); }
  });

  // Value: protects=a person's note on a mail or chat that moves to a new address; fails_when=the old page or a part goes with a
  // note the new one does not have; scope=the real deletion, a page and a part, a note during the indexing, a later shorter text.
  const notes = async (test: (o: { run: (slug: string, body: string, whileIndexing?: () => Promise<unknown>) => Promise<{ failed: number; embedded: number }>; note: (slug: string, text: string) => Promise<unknown>; live: () => Promise<Record<string, string>> }) => Promise<void>) => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "mailbox", pathPrefix: "mail/" });
      await e.query(`INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, $2, 'test', 'admin:operator', 'owner@example.test')`, [ACCOUNT_ID, SOURCE]);
      const scope = { sourceId: SOURCE, accountRef: accountRef("owner@example.test", "test") };
      const run = async (slug: string, body: string, whileIndexing?: () => Promise<unknown>) => {
        let embedded = 0;
        const a: SyncAdapter = { streams: () => ["s"], page: async () => ({ ok: true, checkpoint: null, done: true, items: [
          { externalId: "t1", version: `${slug}:${body.length}`, slug, type: "connector-mail", title: "T", body, truth: { origin: "connector", account: scope.accountRef } }] }) };
        const r = await runConnectorSync(db.storage, { ...account, accountLabel: "owner@example.test" }, {
          ...deps(a, async () => {}), maxPartBytes: 900,
          onUpstreamDelete: async (st, item, fence) => { await softDeleteUpstreamPage(st, scope, { ...item, slug: item.pageSlug! }, fence); },
          embedFn: async (t: string) => { embedded++; await whileIndexing?.(); return deterministicEmbed(t); },
        });
        return { failed: r.counts.items_failed, embedded };
      };
      const note = (slug: string, text: string) => appendPage(db.storage, { slug, content: `\n${text}`, source_id: SOURCE, written_by: "mcp", written_by_principal: "member:ana" });
      const live = async () => Object.fromEntries((await e.query<{ slug: string; markdown_body: string }>(`SELECT slug, markdown_body FROM pages WHERE deleted_at IS NULL ORDER BY slug`)).rows.map((p) => [p.slug, p.markdown_body]));
      await test({ run, note, live });
    } finally { await db.close(); }
  };
  const LONG = Array.from({ length: 60 }, (_, i) => `Line ${i} of the offer.`).join("\n\n");

  for (const [what, text, at] of [["page", "A short text.\n", ""], ["part", LONG, "/part-002"]] as const) it(`takes a note along that was saved on the old ${what} while the new one was being indexed`, () => notes(async ({ run, note, live }) => {
    const [jan, feb] = ["mail/acct/2027-01/t1", "mail/acct/2027-02/t1"];
    await run(jan, text);
    await note(`${jan}${at}`, "An older note.");
    let saved = false;
    const first = await run(feb, text, async () => {
      // Once the new page has taken the notes of the old one.
      if ((await live())[`${feb}${at}`] === undefined || saved) return;
      saved = true;
      await note(`${jan}${at}`, "Call the bank.");
    });
    expect(first.failed).toBe(1);
    expect((await live())[`${jan}${at}`]).toContain("Call the bank.");
    const again = await run(feb, text);
    expect(again.failed).toBe(0);
    const pages = await live();
    expect(Object.keys(pages).filter((slug) => slug.startsWith(jan))).toEqual([]);
    expect(splitOwnText(pages[`${feb}${at}`]!).notes).toBe("An older note.\n\nCall the bank.");
    // Only the page that got the note is embedded again, and only once.
    expect(again.embedded).toBe(1);
    expect(await run(feb, text)).toEqual({ failed: 0, embedded: 0 });
  }));

  it("keeps a note that moved along on a part when the text then gets shorter at the same address", () => notes(async ({ run, note, live }) => {
    const [jan, feb] = ["mail/acct/2027-01/t1", "mail/acct/2027-02/t1"];
    await run(jan, LONG);
    await note(`${jan}/part-002`, "Call the bank.");
    await run(feb, LONG);
    expect((await live())[`${feb}/part-002`]).toContain("Call the bank.");
    await run(feb, "A short text.\n");
    const pages = await live();
    expect(Object.values(pages).join("\n")).toContain("Call the bank.");
    expect(Object.keys(pages)).toEqual([feb, `${feb}/part-002`]);
  }));
});

/**
 * A connector run's page write racing what takes the account from it, on a
 * real Postgres where the two transactions do run at once (PGLite serializes
 * them). The run passed its check for the item; the write itself checks again
 * first of all in its own transaction (core/connectors/sync-engine.ts
 * Run.fenced), so it waits for an open save of the account's settings, sees
 * that another run took over, and takes the account before the source, as
 * every change of a source does.
 * Skipped unless MEMRAIN_TEST_POSTGRES_URL points at a scratch database.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import type { PostgresEngine } from "../src/core/engine/postgres.ts";
import { pgTestEngine } from "./helpers/pg-test-engine.ts";
import { hookStorageBefore, lockWaiter } from "./helpers/hook-before.ts";
import { waitFor } from "./helpers/wait-for.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { registerSource, updateSource } from "../src/core/sources.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import { Storage } from "../src/core/storage.ts";
import { setAccountConfig } from "../src/core/connectors/accounts.ts";
import { ConnectorClient } from "../src/core/connectors/client.ts";
import { answerHeld } from "./helpers/held-deletes.ts";
import { heldByKind, keepHeld } from "../src/core/connectors/sync-store.ts";
import { runConnectorSync, type SyncDeps, type SyncRunResult } from "../src/core/connectors/sync-engine.ts";

setDefaultTimeout(120_000);

const URL_ = process.env.MEMRAIN_TEST_POSTGRES_URL;
const ACCOUNT_ID = "6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2c";
const LOCK_ID = `connector-sync:${ACCOUNT_ID}`;
const SOURCE = "conn-test";
const SLUG = "test/acct/a";

interface Db { a: Storage; b: Storage; eb: PostgresEngine; close: () => Promise<void> }

async function fresh(): Promise<Db> {
  const name = `connector_fence_${process.pid}_${Math.floor(Math.random() * 1e9)}`;
  const admin = pgTestEngine({ url: URL_!, max: 1 });
  await admin.exec(`CREATE DATABASE ${name}`);
  await admin.close();
  const u = new URL(URL_!);
  u.pathname = `/${name}`;
  const ea = pgTestEngine({ url: u.toString(), max: 2 });
  const eb = pgTestEngine({ url: u.toString(), max: 2 });
  const a = new Storage(ea);
  await a.init();
  await registerSource(ea, { id: SOURCE, kind: "other", pathPrefix: "test/acct/" });
  await ea.query(
    `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, enabled) VALUES ($1, $2, 'test', 'admin:operator', 'owner@example.test', TRUE)`,
    [ACCOUNT_ID, SOURCE]);
  return {
    a, b: new Storage(eb), eb,
    close: async () => {
      await ea.close();
      await eb.close();
      const x = pgTestEngine({ url: URL_!, max: 1 });
      try {
        await x.exec(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      } finally {
        await x.close();
      }
    },
  };
}

/** A transaction on engine `b` that holds what it locked until opened. */
function gate() {
  let entered = false;
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  return { open, hold: async () => { entered = true; await opened; }, entered: () => waitFor(() => entered, { label: "the other transaction holds its lock" }) };
}

/** Run the account on engine `a`: one item, listed once `listed` returned. */
function run(db: Db, listed: () => Promise<void>, deps: Partial<SyncDeps> = {}): { done: Promise<SyncRunResult>; waits: () => Promise<void> } {
  let over = false;
  const done = runConnectorSync(db.a, {
    id: ACCOUNT_ID, sourceId: SOURCE, provider: "test", enabled: true, status: "active", itemCapDaily: 100, spendCapUsdDaily: 1,
  }, {
    adapter: {
      streams: () => ["items"],
      page: async () => {
        await listed();
        return { ok: true, items: [{ externalId: "a", version: "1", slug: SLUG, type: "note", title: "A", body: "The stale text." }], checkpoint: "c1", done: true };
      },
    },
    tokenSource: async () => ({ token: async () => "t", refresh: async () => "t" }),
    client: (_a, tokenSource) => new ConnectorClient({ origin: "https://provider.example.test", tokenSource, fetch: async () => new Response(null, { status: 500 }) }),
    accounts: { markNeedsReconnect: async () => {} },
    embedFn: async (t: string) => deterministicEmbed(t),
    env: { MEMRAIN_CONNECTORS_ENABLED: "1" },
    holder: "first-run",
    ...deps,
  }).finally(() => { over = true; });
  // A run that never waits has written; the assertions below say what.
  const waits = () => waitFor(async () => over || (await db.eb.query(
    `SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)).rows.length > 0, { label: "the run waits for a lock", timeoutMs: 20_000 });
  return { done, waits };
}

describe.skipIf(!URL_)("connector run against what takes its account (postgres)", () => {
  // Value: protects=a page a person keeps while the provider is asked about it, even when the answer is written first or
  // the Keep commits last; fails_when=the answer is written without the account's lock or without the row's state;
  // why_new=connectors_settle_held presses Keep between two statements, never while one is uncommitted; seam=none
  it("keeps the page when a Keep is open while the provider's answer is written, and refuses a Keep that comes after it", async () => {
    const db = await fresh();
    try {
      await db.eb.query(`INSERT INTO pages (slug, type, title, markdown_body, content_hash, source_id) VALUES ($1, 'note', 'A', 'Body.', 'h', $2)`, [SLUG, SOURCE]);
      await db.eb.query(
        `INSERT INTO connector_items (account_id, external_id, external_version, page_slug, held_reason, deletion_evidence, deleted_upstream_at) VALUES ($1, 'a', '1', $2, 'mass_delete', 'absent', now())`,
        [ACCOUNT_ID, SLUG]);
      const deleted: string[] = [];
      const proving = (asked: () => Promise<void>): Partial<SyncDeps> => ({
        adapter: { streams: () => [], page: async () => { throw new Error("no stream"); }, proveGone: async () => { await asked(); return { verdict: "gone" }; } },
        onUpstreamDelete: async (_s, { externalId }) => { deleted.push(externalId); },
      });
      const shown = (await heldByKind(db.eb, ACCOUNT_ID)).checking;
      const g = gate();
      let kept: Promise<unknown> = Promise.resolve();
      const { done, waits } = run(db, async () => {}, proving(async () => {
        kept = db.eb.transaction(async (tx) => { await answerHeld(tx, ACCOUNT_ID, keepHeld); await g.hold(); });
        await g.entered();
      }));
      await g.entered();
      await waits();
      g.open();
      await kept;
      expect((await done).status).toBe("nothing_new");
      expect(deleted).toEqual([]);
      const state = async () => (await db.eb.query(`SELECT held_reason, proof_state FROM connector_items`)).rows;
      expect(await state()).toEqual([{ held_reason: "mass_delete", proof_state: "kept" }]);

      await db.eb.query(`UPDATE connector_items SET proof_state = NULL`);
      await run(db, async () => {}, proving(async () => {})).done;
      expect(deleted).toEqual(["a"]);
      expect(await keepHeld(db.eb, ACCOUNT_ID, "checking", shown)).toBeNull();
    } finally { await db.close(); }
  });

  // Value: protects=a page write waiting for an open save of the account's settings and leaving nothing once it commits;
  // fails_when=the write's own check does not lock the account's row, or does not run in the page's transaction;
  // why_new=connectors_sync_engine changes the account between two statements, never while one is uncommitted.
  it("writes no page when a settings save that was open during the write commits", async () => {
    const db = await fresh();
    try {
      const g = gate();
      let saved: Promise<unknown> = Promise.resolve();
      const { done, waits } = run(db, async () => {
        saved = db.eb.transaction(async (tx) => { await setAccountConfig(tx, ACCOUNT_ID, { channels: ["other"] }); await g.hold(); });
        await g.entered();
      });
      await g.entered();
      await waits();
      g.open();
      await saved;
      expect((await done).stop_reason).toBe("settings_changed");
      expect(await getPage(db.a, SLUG)).toBeNull();
    } finally { await db.close(); }
  });

  // Value: protects=a run that waited for the page while the next run took its lock not writing over that run's newer
  // text, and the two ending without a deadlock; fails_when=the write does not check again in its own transaction;
  // why_new=as above, one connection cannot wait for another.
  it("leaves the newer text of the run that took over while it waited for the page", async () => {
    const db = await fresh();
    try {
      const g = gate();
      let newer: Promise<unknown> = Promise.resolve();
      const { done, waits } = run(db, async () => {
        newer = putPage(db.b, {
          slug: SLUG, title: "A", markdown_body: "The newer text.", source_id: SOURCE,
          beforeWrite: async (tx) => void await tx.query(`UPDATE worker_lock SET holder = 'next-run' WHERE id = $1`, [LOCK_ID]),
          withinWrite: () => g.hold(),
        });
        await g.entered();
      });
      await g.entered();
      await waits();
      g.open();
      await newer;
      expect((await done).stop_reason).toBe("lock_lost");
      expect((await getPage(db.a, SLUG))!.markdown_body).toContain("The newer text.");
    } finally { await db.close(); }
  });

  // Value: protects=a sync writing a page while its source is changed: both finish, neither with a database error;
  // fails_when=the page write takes the source before the account; why_new=no other case changes the source while a sync runs; seam=none
  it("writes its page while the kind of its source is changed", async () => {
    const db = await fresh();
    const waiter = lockWaiter(URL_!, String((await db.eb.query<{ db: string }>(`SELECT current_database() AS db`)).rows[0]!.db));
    try {
      let other: Promise<string> | undefined;
      let waited = false;
      const a = hookStorageBefore(db.a, /INSERT INTO page_versions/, async () => {
        other = updateSource(db.eb, { id: SOURCE, kind: "vault" }).then(() => "done", (e: { code?: string }) => e.code ?? String(e));
        waited = await waiter.sees("%", other);
      });
      const { done } = run({ ...db, a }, async () => {});
      expect([(await done).counts.pages_written, await other, waited]).toEqual([1, "done", true]);
    } finally {
      await waiter.end();
      await db.close();
    }
  });
});

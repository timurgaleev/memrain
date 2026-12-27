/**
 * How a deletion that waits is settled (core/connectors/settle-held.ts), run
 * by the real engine against an adapter whose answers follow from the item's
 * id: `gone:1` is gone, `here:1` is still there, `lost:1` cannot be seen any
 * more, `wait:1` gives no answer. Only what the provider shows to be gone is
 * deleted; everything else keeps its page. Both engines.
 * Value: protects=no page deleted because access was lost, and no person asked about what is really gone;
 * fails_when=a missing item is deleted unread, a refusal counts as gone, or a held row never settles; seam=none
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { answerHeld } from "./helpers/held-deletes.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { testProvider } from "./helpers/connector-test-provider.ts";
import { runConnectors } from "../src/commands/connectors.ts";
import { getAccount, storeCredential } from "../src/core/connectors/accounts.ts";
import { ProviderRegistry } from "../src/core/connectors/providers.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { deletePage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { ConnectorClient, type ConnectorResponse } from "../src/core/connectors/client.ts";
import { runConnectorSync, type PageResult, type RefetchResult, type SyncAccount, type SyncAdapter, type SyncDeps } from "../src/core/connectors/sync-engine.ts";
import { containerOpen, proofRefusal, PROVE_PER_RUN, type ContainerVerdict, type ProofContext, type ProofVerdict } from "../src/core/connectors/settle-held.ts";
import { bringBackRemoved, removedUpstream } from "../src/core/connectors/bring-back.ts";
import { confirmHeld, heldByKind, heldCounts, type HeldSet, keepHeld, LEFT_OUT_KEPT } from "../src/core/connectors/sync-store.ts";

setDefaultTimeout(120_000);

const ACCOUNT_ID = "6d2f0c1a-3b4e-4f5a-8b6c-7d8e9f0a1b2c";
const SOURCE = "conn-test";
const DAY = 86_400_000;
const OWNED = { id: ACCOUNT_ID, source_id: SOURCE, provider: "test" };
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const slug = (id: string) => `test/acct/${id.replace(":", "-")}`;
const answer = (over: Partial<ConnectorResponse>): ConnectorResponse => ({ class: "ok", status: 200, body: null, next: null, error: null, ...over });

const VERDICTS: Record<string, ProofVerdict> = {
  gone: { verdict: "gone" }, here: { verdict: "alive" }, lost: { verdict: "no_access" }, wait: { verdict: "postponed", why: "http_403" },
};

interface World {
  /** What the one listing page answers in the next run; empty by default. */
  page: Partial<Extract<PageResult, { ok: true }>>;
  /** Ids the adapter was asked to prove, and containers it was asked about. */
  asked: string[];
  containers: string[];
  contexts: ProofContext[];
  container: (ctx: ProofContext) => ContainerVerdict;
  prove: (ctx: ProofContext) => ProofVerdict | Promise<ProofVerdict>;
  refetched: string[];
  refetch: (id: string) => RefetchResult;
  deleted: string[];
  now: number;
  allowance?: number;
}

const item = (id: string) => ({ externalId: id, version: "2", slug: slug(id), type: "note", title: id, body: `Body of ${id}.` });

function world(over: Partial<World> = {}): World {
  return {
    page: {}, asked: [], containers: [], contexts: [], refetched: [], deleted: [], now: T0,
    container: () => ({ verdict: "open" }), prove: (ctx) => VERDICTS[ctx.externalId.split(":")[0]!]!, refetch: (id) => ({ kind: "item", item: item(id) }), ...over,
  };
}

function adapterOf(w: World, proves = true): SyncAdapter {
  return {
    streams: () => ["items"],
    page: async () => ({ ok: true, items: [], checkpoint: "c", done: true, ...w.page }),
    refetch: async ({ externalId }) => {
      w.refetched.push(externalId);
      return w.refetch(externalId);
    },
    ...(proves ? {
      proveContainer: async (ctx: ProofContext) => { w.containers.push(ctx.externalId); return w.container(ctx); },
      proveGone: async (ctx: ProofContext) => { w.asked.push(ctx.externalId); w.contexts.push(ctx); return w.prove(ctx); },
    } : {}),
  };
}

const ACCOUNT: SyncAccount = { id: ACCOUNT_ID, sourceId: SOURCE, provider: "test", enabled: true, status: "active", itemCapDaily: 50_000, spendCapUsdDaily: 1 };

function run(storage: Storage, w: World, env: Record<string, string> = {}, proves = true) {
  const deps: SyncDeps = {
    adapter: adapterOf(w, proves),
    tokenSource: async () => ({ token: async () => "t", refresh: async () => "t" }),
    client: (_a, tokenSource) => new ConnectorClient({
      origin: "https://provider.example.test", tokenSource, fetch: async () => new Response(null, { status: 500 }), ...(w.allowance === undefined ? {} : { requestAllowance: w.allowance }),
    }),
    accounts: { markNeedsReconnect: async (id, _reason, tx) => void await tx.query(`UPDATE connector_accounts SET status = 'needs_reconnect' WHERE id = $1`, [id]) },
    onUpstreamDelete: async (s, { externalId, pageSlug }) => {
      w.deleted.push(externalId);
      await deletePage(s, pageSlug!, "connector-delete");
      await s.engine().query(`UPDATE pages SET deleted_at = $2 WHERE slug = $1`, [pageSlug, new Date(w.now).toISOString()]);
    },
    embedFn: async (t: string) => deterministicEmbed(t),
    env: { MEMRAIN_CONNECTORS_ENABLED: "1", ...env },
    now: () => w.now,
    holder: "test-worker",
  };
  return runConnectorSync(storage, ACCOUNT, deps);
}

/** Stored items with live pages; `set` overrides columns of the item rows, in SQL. */
async function seed(e: Engine, ids: readonly string[], set?: string): Promise<void> {
  await e.query(
    `INSERT INTO pages (slug, type, title, markdown_body, content_hash, source_id, compiled_truth)
     SELECT 'test/acct/' || replace(id, ':', '-'), 'note', id, 'Body.', md5(id), $2, jsonb_build_object('last_activity_at', '2026-06-01T00:00:00.000Z') FROM unnest($1::text[]) id`, [ids, SOURCE]);
  await e.query(
    `INSERT INTO connector_items (account_id, external_id, external_version, page_slug, content_hash, first_seen_at, last_seen_at)
     SELECT $2, id, '1', 'test/acct/' || replace(id, ':', '-'), md5(id), $3, $3 FROM unnest($1::text[]) id`, [ids, ACCOUNT_ID, new Date(T0 - 30 * DAY).toISOString()]);
  if (set !== undefined) await e.query(`UPDATE connector_items SET ${set} WHERE account_id = $1 AND external_id = ANY($2::text[])`, [ACCOUNT_ID, ids]);
}

const WAITS = `held_reason = 'mass_delete', deletion_evidence = 'absent', deleted_upstream_at = '2026-11-30T00:00:00.123456Z'`;
const row = async (e: Engine, id: string) => (await e.query<Record<string, unknown>>(
  `SELECT held_reason, deletion_evidence AS evidence, proof_state AS state, proof_tries::int AS tries, deleted_upstream_at IS NULL AS live, held_until
     FROM connector_items WHERE account_id = $1 AND external_id = $2`, [ACCOUNT_ID, id])).rows[0]!;
const livePage = async (e: Engine, id: string) => (await e.query(`SELECT 1 FROM pages WHERE slug = $1 AND deleted_at IS NULL`, [slug(id)])).rows.length === 1;
const notice = async (e: Engine) => (await e.query<{ detail: string }>(
  `SELECT detail FROM connector_notices WHERE account_id = $1 AND kind = 'mass_delete_held' AND resolved_at IS NULL`, [ACCOUNT_ID])).rows[0]?.detail ?? null;
const n = (count: number, kind: string) => Array.from({ length: count }, (_, i) => `${kind}:${i}`);

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`settling held deletions (${name})`, () => {
  const test = (title: string, body: (storage: Storage, e: Engine) => Promise<void>) => it(title, async () => {
    const db = await open();
    try {
      const e = db.storage.engine();
      await registerSource(e, { id: SOURCE, kind: "other", pathPrefix: "test/acct/" });
      await e.query(`INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label) VALUES ($1, $2, 'test', 'admin:operator', 'owner@example.test')`, [ACCOUNT_ID, SOURCE]);
      await body(db.storage, e);
    } finally { await db.close(); }
  });

  test("deletes a missing item only once its provider shows it gone, and keeps every other page", async (storage, e) => {
    const ids = ["gone:1", "here:1", "lost:1", "wait:1", "here:2"];
    await seed(e, ids);
    const w = world({ page: { missing: ids.slice(0, 4) } });
    const r = await run(storage, w);
    expect(r).toMatchObject({ status: "success", counts: { deletions_seen: 4, deletions_applied: 1 } });
    expect(w.asked.sort()).toEqual(["gone:1", "here:1", "lost:1", "wait:1"]);
    // The container is asked once for all of them.
    expect(w.containers).toHaveLength(1);
    expect(w.deleted).toEqual(["gone:1"]);
    expect(await row(e, "gone:1")).toMatchObject({ held_reason: null, live: false });
    // Still there: live again, and read again by its id in the same run.
    expect(w.refetched).toEqual(["here:1"]);
    expect(await row(e, "here:1")).toEqual({ held_reason: null, evidence: null, state: null, tries: 0, live: true, held_until: null });
    expect(await row(e, "lost:1")).toMatchObject({ held_reason: "mass_delete", evidence: "absent", state: "access_lost", live: false });
    expect(await row(e, "wait:1")).toMatchObject({ held_reason: "mass_delete", state: null, tries: 1, held_until: new Date(T0 + DAY) });
    for (const id of ["here:1", "lost:1", "wait:1", "here:2"]) expect(await livePage(e, id)).toBe(true);
    expect(await notice(e)).toBe("1 item Memrain can no longer open: its page stays until you remove it or keep it; 1 item missing at the provider is being checked");
  });

  test("asks about a missing item with what is stored of it", async (storage, e) => {
    await seed(e, ["gone:1"]);
    const w = world({ page: { missing: ["gone:1"] } });
    await run(storage, w);
    expect(w.contexts[0]).toMatchObject({
      externalId: "gone:1", evidence: "absent", page: { slug: slug("gone:1"), truth: { last_activity_at: "2026-06-01T00:00:00.000Z" } }, account: { id: ACCOUNT_ID },
    });
  });

  test("deletes what the provider called deleted without asking, while few, and asks when many", async (storage, e) => {
    await seed(e, [...n(30, "gone"), "here:1", "lost:1"]);
    const few = world({ page: { deletions: ["gone:0", "gone:1"] } });
    await run(storage, few);
    expect(few.deleted.sort()).toEqual(["gone:0", "gone:1"]);
    expect(few.asked).toEqual([]);

    const many = world({ page: { deletions: [...n(30, "gone").slice(2, 14), "here:1", "lost:1"] } });
    const r = await run(storage, many, { MEMRAIN_CONNECTOR_MASS_DELETE_PCT: "5" });
    expect(many.asked).toHaveLength(14);
    expect(many.contexts.every((c) => c.evidence === "explicit")).toBe(true);
    expect(many.deleted).toHaveLength(12);
    expect(r.counts).toMatchObject({ deletions_seen: 14, deletions_applied: 12, deletions_held: 14 });
    expect(await row(e, "here:1")).toMatchObject({ held_reason: null, live: true });
    expect(await row(e, "lost:1")).toMatchObject({ evidence: "explicit", state: "access_lost" });
  });

  test("proves what an earlier version held or left pending without saying why", async (storage, e) => {
    await seed(e, ["gone:1", "lost:1"], `held_reason = 'mass_delete', deleted_upstream_at = now()`);
    await seed(e, ["gone:2", "lost:2"], `held_reason = 'delete_pending', deleted_upstream_at = now()`);
    const w = world();
    await run(storage, w);
    expect(w.contexts.map((c) => c.evidence)).toEqual([null, null, null, null]);
    expect(w.deleted.sort()).toEqual(["gone:1", "gone:2"]);
    for (const id of ["lost:1", "lost:2"]) expect(await row(e, id)).toMatchObject({ held_reason: "mass_delete", evidence: null, state: "access_lost" });
  });

  test("keeps everything for the person when the adapter cannot prove anything", async (storage, e) => {
    await seed(e, [...n(30, "here"), "gone:1"]);
    const few = world({ page: { deletions: ["here:0"], missing: ["gone:1"] } });
    await run(storage, few, {}, false);
    expect(few.deleted).toEqual(["here:0"]);
    expect(await row(e, "gone:1")).toMatchObject({ held_reason: "mass_delete", state: "access_lost" });
    const many = world({ page: { deletions: n(30, "here").slice(1, 13) } });
    await run(storage, many, {}, false);
    expect(many.deleted).toEqual([]);
    expect(await notice(e)).toStartWith("13 items Memrain can no longer open");
    expect(await confirmHeld(e, ACCOUNT_ID, "lost", (await heldByKind(e, ACCOUNT_ID)).lost)).toBe(13);
    expect(await notice(e)).toBeNull();
    const after = world();
    await run(storage, after, {}, false);
    expect(after.deleted).toHaveLength(13);
  });

  test("waits 1, 3 and 7 days for an answer, then leaves the item to the person", async (storage, e) => {
    await seed(e, ["wait:1"], WAITS);
    const w = world();
    const next = async () => { await run(storage, w); return row(e, "wait:1"); };
    for (const [tries, days] of [[1, 1], [2, 3], [3, 7]] as const) {
      expect(await next()).toMatchObject({ state: null, tries, held_until: new Date(w.now + days * DAY) });
      expect(await notice(e)).toBeNull();
      w.now += days * DAY - 1;
      await next();
      expect(w.asked).toHaveLength(tries);
      w.now += 1;
    }
    expect(await next()).toMatchObject({ held_reason: "mass_delete", state: "access_lost", held_until: null });
    expect(w.asked).toHaveLength(4);
    w.now += 400 * DAY;
    await next();
    expect(w.asked).toHaveLength(4);
    expect(await livePage(e, "wait:1")).toBe(true);
  });

  test("asks about no item of a container that does not answer", async (storage, e) => {
    await seed(e, ["gone:1", "gone:2"], WAITS);
    const w = world({ container: () => ({ verdict: "postponed", why: "http_404" }) });
    await run(storage, w);
    expect(w.asked).toEqual([]);
    expect(w.containers).toHaveLength(1);
    for (const id of ["gone:1", "gone:2"]) expect(await row(e, id)).toMatchObject({ held_reason: "mass_delete", tries: 1, live: false });
  });

  test("stops at a refusal of the whole account and changes nothing", async (storage, e) => {
    await seed(e, ["gone:1", "gone:2"], WAITS);
    const limited = world({ prove: () => ({ verdict: "stop", response: answer({ class: "rate_limited", status: 429 }) }) });
    expect(await run(storage, limited)).toMatchObject({ stop_reason: null });
    expect(limited.asked).toHaveLength(1);
    const refused = world({ prove: () => ({ verdict: "stop", response: answer({ class: "auth_required", status: 401, reauth: true, error: "expired" }) }) });
    expect(await run(storage, refused)).toMatchObject({ stop_reason: "needs_reconnect" });
    for (const id of ["gone:1", "gone:2"]) expect(await row(e, id)).toMatchObject({ held_reason: "mass_delete", state: null, tries: 0 });
  });

  test("ends the pass when the provider is down, and spends nothing past the run's allowance", async (storage, e) => {
    await seed(e, n(20, "gone"), WAITS);
    const down = world({ prove: () => proofRefusal(answer({ class: "server_error", status: 503 }))! });
    await run(storage, down);
    expect(down.asked).toHaveLength(3);
    const spent = world({ allowance: 0 });
    await run(storage, spent);
    expect(spent.asked).toEqual([]);
  });

  test("never asks about what a person, a folder choice or the age limit decides", async (storage, e) => {
    await seed(e, ["gone:kept"], `${WAITS}, proof_state = 'kept'`);
    await seed(e, ["gone:lost"], `${WAITS}, proof_state = 'access_lost'`);
    await seed(e, ["gone:out"], `${WAITS}, last_error = '${LEFT_OUT_KEPT}'`);
    await seed(e, ["gone:scope"], `${WAITS}, scope_revision = 0`);
    await seed(e, ["gone:aged"], `held_reason = 'retention_held'`);
    await seed(e, ["gone:agedkept"], `held_reason = 'retention_kept'`);
    const w = world();
    await run(storage, w);
    expect(w.asked).toEqual([]);
    expect(w.deleted).toEqual([]);
    expect(await notice(e)).toBe(
      "1 item Memrain can no longer open: its page stays until you remove it or keep it; 1 item outside the chosen folders waits for you; 1 page past the age limit waits for you");
    expect((await heldCounts(e, [ACCOUNT_ID])).get(ACCOUNT_ID)).toEqual({ items: 0, checking: 0, lost: 1, scope: 1, aged: 1 });
  });

  test("settles 10,000 held rows a hundred a run, and goes on after a run that died in the middle", async (storage, e) => {
    await seed(e, n(10_000, "gone"), WAITS);
    const dies = world();
    dies.prove = () => {
      if (dies.asked.length === 41) throw new Error("the process died");
      return { verdict: "gone" };
    };
    await expect(run(storage, dies)).rejects.toThrow("the process died");
    expect(dies.deleted).toEqual([]);
    const left = async () => (await heldCounts(e, [ACCOUNT_ID])).get(ACCOUNT_ID)!.checking;
    expect(await left()).toBe(9_960);
    const next = world();
    const r = await run(storage, next);
    expect(next.asked).toHaveLength(PROVE_PER_RUN);
    expect(next.asked).not.toContain(dies.asked[0]);
    // What the dead run had proven goes with it.
    expect(r.counts.deletions_applied).toBe(PROVE_PER_RUN + 40);
    expect(await left()).toBe(9_860);
    expect(await notice(e)).toBeNull();
  });

  test("lets a Keep pressed while the provider is asked win, and a change of the item too", async (storage, e) => {
    await seed(e, ["gone:1", "gone:2"], WAITS);
    const w = world();
    w.prove = async ({ externalId }) => {
      if (externalId === "gone:1") await answerHeld(e, ACCOUNT_ID, keepHeld);
      return { verdict: "gone" };
    };
    await run(storage, w);
    expect(w.deleted).toEqual([]);
    for (const id of ["gone:1", "gone:2"]) expect(await row(e, id)).toMatchObject({ held_reason: "mass_delete", state: "kept" });

    await seed(e, ["gone:3"], WAITS);
    const changed = world();
    changed.prove = async () => {
      await e.query(`UPDATE connector_items SET external_version = '7' WHERE external_id = 'gone:3'`);
      return { verdict: "gone" };
    };
    await run(storage, changed);
    expect(changed.deleted).toEqual([]);
    expect(await row(e, "gone:3")).toMatchObject({ held_reason: "mass_delete", state: null });
  });

  test("keeps a kept page through relistings, until the item is seen again", async (storage, e) => {
    await seed(e, ["lost:1", "lost:2"], `${WAITS}, proof_state = 'access_lost'`);
    expect(await keepHeld(e, ACCOUNT_ID, "lost", (await heldByKind(e, ACCOUNT_ID)).lost)).toBe(2);
    expect(await notice(e)).toBeNull();
    const relist = world({ page: { missing: ["lost:1"], reconcile: { prefix: "lost:", unseenSince: new Date(T0).toISOString() } } });
    expect((await run(storage, relist)).counts.deletions_seen).toBe(0);
    expect(relist.asked).toEqual([]);
    for (const id of ["lost:1", "lost:2"]) expect(await row(e, id)).toMatchObject({ state: "kept" });
    // One listed with its text, one only named by the listing.
    await run(storage, world({ page: { items: [item("lost:1")], seen: ["lost:2"] } }));
    for (const id of ["lost:1", "lost:2"]) expect(await row(e, id)).toEqual({ held_reason: null, evidence: null, state: null, tries: 0, live: true, held_until: null });
  });

  test("marks what a relisting did not show as missing, whatever its number", async (storage, e) => {
    await seed(e, ["here:1", "gone:1", "lost:1"]);
    const w = world({ page: { items: [item("here:1")], reconcile: { prefix: "", unseenSince: new Date(T0).toISOString() } } });
    w.page.reconcile!.prefix = "lost:";
    await run(storage, w);
    expect(w.deleted).toEqual([]);
    expect(await row(e, "lost:1")).toMatchObject({ evidence: "absent", state: "access_lost" });
    expect(await row(e, "gone:1")).toMatchObject({ held_reason: null, live: true });
  });

  test("keeps a page while another item stored as it still waits", async (storage, e) => {
    await seed(e, ["gone:1", "lost:1"], WAITS);
    await e.query(`UPDATE connector_items SET page_slug = $1`, [slug("gone:1")]);
    const w = world();
    await run(storage, w);
    expect(w.deleted).toEqual([]);
    expect(await livePage(e, "gone:1")).toBe(true);
    expect(await row(e, "gone:1")).toMatchObject({ held_reason: null, live: false });
  });

  // Value: protects=an age sweep asking about a shared page does not open it to its other item's deletion; fails_when=only mass_delete rows hold a page; seam=none
  test("keeps a page whose other item waits for an answer about its age", async (storage, e) => {
    await seed(e, ["gone:1", "lost:1"], WAITS);
    await e.query(`UPDATE connector_items SET page_slug = $1`, [slug("gone:1")]);
    await e.query(`UPDATE connector_items SET held_reason = 'retention_held', proof_state = 'access_lost' WHERE external_id = 'lost:1'`);
    const w = world();
    await run(storage, w);
    expect(w.deleted).toEqual([]);
    expect(await livePage(e, "gone:1")).toBe(true);
  });

  // Value: protects=an item listed again after a run stopped between marking and settling; fails_when=only held rows are cleared by `seen`; seam=none
  test("does not delete an item that is there again before its deletion was settled", async (storage, e) => {
    await seed(e, ["gone:1"], `held_reason = 'delete_pending', deletion_evidence = 'explicit', deleted_upstream_at = '2026-11-30T00:00:00Z'`);
    const w = world({ page: { seen: ["gone:1"] } });
    await run(storage, w);
    expect(w.deleted).toEqual([]);
    expect(await row(e, "gone:1")).toMatchObject({ held_reason: null, live: true });
  });

  test("ends a hold whose page is gone already", async (storage, e) => {
    await seed(e, ["gone:1"], WAITS);
    await seed(e, ["gone:2"], `${WAITS}, proof_state = 'access_lost'`);
    await e.query(`UPDATE pages SET deleted_at = now()`);
    const w = world();
    await run(storage, w);
    expect(w.asked).toEqual([]);
    for (const id of ["gone:1", "gone:2"]) expect(await row(e, id)).toMatchObject({ held_reason: null, live: false });
    expect(await notice(e)).toBeNull();
  });

  test("takes an answer about held items only for the very items it was given for", async (storage, e) => {
    await seed(e, ["wait:1", "wait:2"], WAITS);
    await seed(e, ["lost:1"], `${WAITS}, proof_state = 'access_lost'`);
    await seed(e, ["aged:1"], `held_reason = 'retention_held'`);
    const shown = await heldByKind(e, ACCOUNT_ID);
    expect(Object.fromEntries(Object.entries(shown).map(([k, v]) => [k, v.count]))).toEqual({ checking: 2, lost: 1, scope: 0, aged: 1 });
    // The same number, another item.
    await e.query(`UPDATE connector_items SET external_id = 'lost:2' WHERE external_id = 'lost:1'`);
    expect(await confirmHeld(e, ACCOUNT_ID, "lost", shown.lost)).toBeNull();
    expect(await keepHeld(e, ACCOUNT_ID, "lost", { ...(await heldByKind(e, ACCOUNT_ID)).lost, count: 2 })).toBeNull();
    expect(await row(e, "lost:2")).toMatchObject({ held_reason: "mass_delete", state: "access_lost" });

    expect(await confirmHeld(e, ACCOUNT_ID, "checking", shown.checking)).toBe(2);
    expect(await keepHeld(e, ACCOUNT_ID, "aged", shown.aged)).toBe(1);
    expect(await row(e, "aged:1")).toMatchObject({ held_reason: "retention_kept", live: true });
    const w = world();
    await run(storage, w);
    expect(w.deleted.sort()).toEqual(["wait:1", "wait:2"]);
    expect(await row(e, "lost:2")).toMatchObject({ state: "access_lost" });
  });

  test("says how many went because the provider deleted them, and until when they come back", async (storage, e) => {
    await seed(e, ["gone:1", "gone:2", "here:1", ...n(30, "here").slice(2)]);
    await seed(e, ["lost:1"], `${WAITS}, proof_state = 'access_lost'`);
    const first = world({ page: { missing: ["gone:1"] } });
    await run(storage, first);
    const second = world({ page: { missing: ["gone:2"] }, now: T0 + DAY });
    // Removed by the person's own answer, not by its deletion there.
    await confirmHeld(e, ACCOUNT_ID, "lost", (await heldByKind(e, ACCOUNT_ID)).lost);
    await run(storage, second);
    expect(second.deleted.sort()).toEqual(["gone:2", "lost:1"]);
    const at = (days: number) => removedUpstream(e, OWNED, new Date(T0 + days * DAY));
    // The one with the least time left first.
    expect(await at(1)).toMatchObject({ count: 2, until: new Date(T0 + 30 * DAY), slugs: [slug("gone:1"), slug("gone:2")] });
    expect(await at(30.5)).toMatchObject({ count: 1, until: new Date(T0 + 31 * DAY), slugs: [slug("gone:2")] });
    expect(await at(32)).toBeNull();
  });

  const bringBack = (storage: Storage, shown: HeldSet, over: Partial<Parameters<typeof bringBackRemoved>[3]> = {}) =>
    bringBackRemoved(storage, OWNED, shown, { deadline: Date.now() + 60_000, mine: async () => true, now: new Date(T0 + DAY), embedFn: async (t) => deterministicEmbed(t), ...over });

  test("brings back exactly the pages it counted, and no listing takes them away again until the item is seen", async (storage, e) => {
    await seed(e, ["gone:1", "gone:2", "gone:3", ...n(40, "here")]);
    await seed(e, ["lost:1"], `${WAITS}, proof_state = 'access_lost'`);
    // Deleted by hand before it went at the provider too: that was a person's own doing.
    await deletePage(storage, slug("gone:3"), "operator");
    await confirmHeld(e, ACCOUNT_ID, "lost", (await heldByKind(e, ACCOUNT_ID)).lost);
    const all = ["gone:1", "gone:2", "gone:3"];
    const w = world({ page: { missing: all } });
    await run(storage, w);
    await e.query(`UPDATE connector_items SET held_reason = NULL, deleted_upstream_at = now() WHERE external_id = 'gone:3'`);
    const shown = (await removedUpstream(e, OWNED, new Date(T0 + DAY)))!;
    expect(shown.slugs).toEqual([slug("gone:1"), slug("gone:2")]);
    // Not the pages shown, or no longer the caller's account: nothing comes back.
    for (const other of [{ ...shown, count: 1 }, { ...shown, digest: "0".repeat(64) }]) expect(await bringBack(storage, other)).toBeNull();
    expect(await bringBack(storage, shown, { mine: async () => false })).toMatchObject({ restored: 0, left: { count: 2, digest: shown.digest } });
    expect(await livePage(e, "gone:1")).toBe(false);

    expect(await bringBack(storage, shown)).toMatchObject({ restored: 2, left: { count: 0 } });
    expect(await Promise.all([...all, "lost:1"].map((id) => livePage(e, id)))).toEqual([true, true, false, false]);
    expect(await row(e, "gone:1")).toMatchObject({ held_reason: "mass_delete", state: "kept", live: false });
    // Search finds it again.
    expect((await e.query(`SELECT 1 FROM documents WHERE source_path LIKE $1`, [`%${slug("gone:1")}%`])).rows).toHaveLength(1);
    expect(await removedUpstream(e, OWNED, new Date(T0 + DAY))).toBeNull();

    const listed = world({ page: { missing: all, deletions: all }, now: T0 + 2 * DAY });
    await run(storage, listed);
    expect([listed.asked, listed.deleted]).toEqual([[], []]);
    expect(await livePage(e, "gone:1")).toBe(true);
    expect(await heldByKind(e, ACCOUNT_ID)).toMatchObject({ checking: { count: 0 }, lost: { count: 0 } });

    // Seen again, it is an item like any other: its next deletion counts.
    await run(storage, world({ page: { items: [item("gone:1")] }, now: T0 + 3 * DAY }));
    expect(await row(e, "gone:1")).toMatchObject({ held_reason: null, state: null, live: true });
    const again = world({ page: { missing: ["gone:1"] }, now: T0 + 4 * DAY });
    await run(storage, again);
    expect(again.deleted).toEqual(["gone:1"]);
  });

  test("brings many pages back over several requests, the soonest to expire first, and takes a stop in the middle", async (storage, e) => {
    await seed(e, n(5, "gone"), `deleted_upstream_at = '2026-11-30T00:00:00Z'`);
    for (const [i, id] of n(5, "gone").entries()) {
      await deletePage(storage, slug(id), "connector-delete");
      await e.query(`UPDATE pages SET deleted_at = $2 WHERE slug = $1`, [slug(id), new Date(T0 - i * DAY).toISOString()]);
    }
    let shown: HeldSet = (await removedUpstream(e, OWNED, new Date(T0)))!;
    // No time at all: one page a request.
    const first = (await bringBack(storage, shown, { deadline: 0 }))!;
    expect(first).toMatchObject({ restored: 1, left: { count: 4 } });
    expect(await livePage(e, "gone:4")).toBe(true);
    // The rest is what is still counted, so it goes on with what the last answer named.
    expect(await removedUpstream(e, OWNED, new Date(T0))).toMatchObject(first.left);
    let asked = 0;
    await expect(bringBack(storage, first.left, { mine: async () => { if (++asked === 1) throw new Error("the connection broke"); return true; } })).rejects.toThrow("the connection broke");
    shown = first.left;
    asked = 0;
    // Broken after the second page: those two stay, the next request takes the rest.
    const second = (await bringBack(storage, shown, { mine: async () => { if (++asked === 3) throw new Error("the connection broke"); return true; } }))!;
    expect(second).toMatchObject({ restored: 2, left: { count: 2 } });
    expect(await bringBack(storage, second.left)).toMatchObject({ restored: 2, left: { count: 0 } });
    expect(await Promise.all(n(5, "gone").map((id) => livePage(e, id)))).toEqual([true, true, true, true, true]);
  });

  test("marks a held item that a read by its id does not find as missing, not as deleted", async (storage, e) => {
    await seed(e, ["lost:1"], `held_reason = 'http_500', fail_count = 3, held_until = '2026-11-30T00:00:00Z'`);
    const w = world({ refetch: () => ({ kind: "missing" }) });
    await run(storage, w);
    expect(w.refetched).toEqual(["lost:1"]);
    expect(await row(e, "lost:1")).toMatchObject({ held_reason: "mass_delete", evidence: "absent", state: "access_lost" });
  });

  test("shows the verdicts of a dry run and writes nothing", async (storage, e) => {
    await seed(e, ["gone:1", "gone:2", "here:1", "lost:1", "wait:1", "wait:2"], WAITS);
    const kek = kekFromBytes(randomBytes(32));
    await storeCredential(e, kek, (await getAccount(e, ACCOUNT_ID))!, { access_token: ["live", "token"].join("-") }, { scopes: [], expiresAt: null });
    const before = (await e.query(`SELECT * FROM connector_items ORDER BY external_id`)).rows;
    const w = world();
    let proves = true;
    const providers = new ProviderRegistry();
    providers.register({ ...testProvider(), sync: { apiOrigin: "https://provider.example.test", adapter: () => adapterOf(w, proves) } });
    const command = async (over: Partial<Parameters<typeof runConnectors>[0]> = {}) => {
      const lines: string[] = [];
      const log = console.log;
      console.log = (line: unknown) => { lines.push(String(line)); };
      try {
        const code = await runConnectors({ sub: "deletions", action: ACCOUNT_ID, prove: true, json: true, storage, kek, providers, env: { MEMRAIN_TEST_OAUTH_CLIENT_ID: "client", MEMRAIN_TEST_OAUTH_CLIENT_SECRET: ["not", "real"].join("-") }, now: () => T0, ...over });
        return { code, out: JSON.parse(lines.join("\n")) as Record<string, unknown> };
      } finally { console.log = log; }
    };
    expect(await command()).toEqual({ code: 0, out: {
      ok: true, dry_run: true, account_id: ACCOUNT_ID, waiting: 6, asked: 6, gone: 2, alive: 1, no_access: 1, postponed: 2, reasons: { http_403: 2 }, stopped: null,
    } });
    expect((await command({ limit: "2" })).out).toMatchObject({ waiting: 6, asked: 2 });
    w.prove = () => ({ verdict: "stop", response: answer({ class: "rate_limited", status: 429, error: "HTTP 429" }) });
    expect(await command()).toMatchObject({ code: 1, out: { ok: false, asked: 0, stopped: "HTTP 429" } });
    proves = false;
    for (const over of [{}, { prove: false }, { limit: "0" }, { action: ACCOUNT_ID.replace("6d2f", "7d2f") }]) expect(await command(over)).toMatchObject({ code: 1, out: { ok: false } });
    expect((await e.query(`SELECT * FROM connector_items ORDER BY external_id`)).rows).toEqual(before);
    expect(await notice(e)).toBeNull();
  });
});

describe("what a refused proof request says", () => {
  it("never reads as gone, stops for the account's own refusals, and postpones the rest", () => {
    expect(proofRefusal(answer({}))).toBeNull();
    // The provider's own 404 or 410 is for the adapter to read; a page some proxy put there is no answer.
    for (const status of [404, 410]) {
      expect(proofRefusal(answer({ status, class: "forbidden", errorBody: { error: { code: "notFound" } } }))).toBeNull();
      expect(proofRefusal(answer({ status, class: "forbidden" }))).toEqual({ verdict: "postponed", why: "unreadable" });
    }
    expect(proofRefusal(answer({ status: 200, class: "challenge" }))).toEqual({ verdict: "postponed", why: "unreadable" });
    for (const res of [answer({ status: 401, class: "auth_required" }), answer({ status: 429, class: "rate_limited" }), answer({ status: 0, class: "rate_limited", allowanceSpent: true })]) {
      expect(proofRefusal(res)).toEqual({ verdict: "stop", response: res });
    }
    expect(proofRefusal(answer({ status: 403, class: "forbidden" }))).toEqual({ verdict: "postponed", why: "http_403" });
    expect(proofRefusal(answer({ status: 502, class: "server_error" }))).toEqual({ verdict: "postponed", why: "http_502", outage: true });
    expect(proofRefusal(answer({ status: 0, class: "server_error" }))).toEqual({ verdict: "postponed", why: "no_answer", outage: true });
    expect(containerOpen(answer({}))).toEqual({ verdict: "open" });
    expect(containerOpen(answer({ status: 404, class: "forbidden", errorBody: {} }))).toEqual({ verdict: "postponed", why: "http_404" });
  });
});

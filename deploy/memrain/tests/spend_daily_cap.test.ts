/**
 * The brain-wide and cycle daily caps at the spend chokepoint.
 *
 * Locks: with no cap configured nothing is refused, yet every priced call is
 * held before it is sent and settled after; the brain
 * cap counts every spender and refuses system calls too; the cycle cap counts
 * and binds only calls under a phase; racing calls never book past a cap; an
 * unpriced model is refused under a cap; and with no ledger, no readable limit
 * or no hold nothing is sent. The race is run once more on real Postgres connections
 * when MEMRAIN_TEST_POSTGRES_URL is set (PGLite serializes transactions).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { pgTestEngine } from "./helpers/pg-test-engine.ts";
import { runMigrations } from "../src/core/migrate.ts";
import { openPostgres119, PG_URL } from "./helpers/migration-120.ts";
import {
  BRAIN_SPEND_ID,
  DAILY_CAP_REASON,
  brainDailyCapUsd,
  brainDaySpendUsd,
  cycleDailyCapUsd,
  expireStaleReservations,
  isBudgetRefusal,
  isDailyCapRefusal,
  isRolloverDailyCapRefusal,
  releaseReservation,
  reserveSpend,
  runInWallet,
  runUnderHold,
  runWithSpendClient,
  runWithSpendTags,
  setSpendLedgerEngine,
  settleSpend,
  trackedInvoke,
  worstCaseUsd,
  type WalletRefusal,
} from "../src/core/budget.ts";
import { withSpendLedger } from "../src/commands/with-storage.ts";
import { embedText } from "../src/core/embedding.ts";
import { converseTurn } from "../src/core/llm/converse.ts";
import { callHaiku } from "../src/core/llm/haiku.ts";
import { callSonnet } from "../src/core/llm/sonnet.ts";
import { registerHandler } from "../src/core/jobs/handlers.ts";
import { Queue } from "../src/core/jobs/queue.ts";
import { Worker } from "../src/core/jobs/worker.ts";
import { applyRuntimeEnvOverlay, setRuntimeConfig } from "../src/core/runtime-config.ts";

const HAIKU = "eu.anthropic.claude-haiku-4-5-20251001-v1:0";
/** Worst case $0.02 at Haiku's $5/1M output rate. */
const TWO_CENTS = { operation: "concepts", model: HAIKU, worstCase: { input: "", maxOutputTokens: 4_000 - 13 } };
const ENV = ["MEMRAIN_DAILY_BUDGET_USD", "MEMEX_DAILY_BUDGET_USD", "MEMRAIN_CYCLE_MAX_USD_PER_DAY", "MEMRAIN_NO_DB_CONFIG", "MEMRAIN_PRICING_OVERRIDES", "MEMEX_PRICING_OVERRIDES"] as const;

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  for (const k of ENV) delete process.env[k];
  tmp = mkdtempSync(join(tmpdir(), "memrain-daily-cap-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  setSpendLedgerEngine(storage.engine());
});
afterEach(async () => {
  for (const k of ENV) delete process.env[k];
  setSpendLedgerEngine(null);
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function spent(usd: number, opts: { client?: string; phase?: string } = {}): Promise<void> {
  await storage.engine().query(
    `INSERT INTO mcp_spend_log (client_id, operation, spend_cents, model, phase) VALUES ($1, 'seed', $2, 'x', $3)`,
    [opts.client ?? null, usd * 100, opts.phase ?? null],
  );
}

async function holds(): Promise<{ client_id: string; phase: string | null; status: string }[]> {
  const r = await storage.engine().query<{ client_id: string; phase: string | null; status: string }>(
    `SELECT client_id, phase, status FROM mcp_spend_reservations ORDER BY created_at`,
  );
  return r.rows;
}

/** The open brain with every statement that matches refused, inside a transaction too. */
function failing(refuse: (sql: string) => boolean): Engine {
  const wrap = (engine: Engine): Engine => new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === "query") return (sql: string, params?: unknown[]) => refuse(sql) ? Promise.reject(new Error("db down")) : target.query(sql, params as never);
      if (prop === "transaction") return (fn: (tx: Engine) => Promise<unknown>) => target.transaction((tx) => fn(wrap(tx)));
      return Reflect.get(target, prop, receiver);
    },
  }) as Engine;
  return wrap(storage.engine());
}

const ok = (m: { report: (u: { inputTokens: number; outputTokens: number }) => void }) =>
  m.report({ inputTokens: 100, outputTokens: 100 });

describe("with no cap configured", () => {
  it("refuses nothing, and writes a call's worst case down before it is sent", async () => {
    await spent(1_000);
    let during = 0;
    await runWithSpendTags({ phase: "concepts" }, () => trackedInvoke(TWO_CENTS, async (m) => {
      during = await brainDaySpendUsd(storage.engine());
      ok(m);
    }));
    expect(during).toBeCloseTo(1_000 + worstCaseUsd(TWO_CENTS)!, 6);
    expect(await holds()).toEqual([{ client_id: BRAIN_SPEND_ID, phase: "concepts", status: "settled" }]);
    expect(await brainDaySpendUsd(storage.engine())).toBeCloseTo(1_000.0006, 6);
  });

  it("sends nothing when the worst case cannot be written down", async () => {
    setSpendLedgerEngine(failing((sql) => sql.includes("INSERT INTO mcp_spend")));
    let sent = 0;
    const err = await trackedInvoke(TWO_CENTS, async (m) => { sent++; ok(m); }).catch((x: unknown) => x);
    expect((err as WalletRefusal).scope).toBe("accounting");
    expect(sent).toBe(0);
  });

  it("keeps the answer, and the worst case in the day, when only the settlement cannot be written", async () => {
    let down = false;
    setSpendLedgerEngine(failing((sql) => down && sql.includes("mcp_spend")));
    expect(await trackedInvoke(TWO_CENTS, async (m) => { ok(m); down = true; return "answer"; })).toBe("answer");
    expect(await brainDaySpendUsd(storage.engine())).toBeCloseTo(worstCaseUsd(TWO_CENTS)!, 6);
  });

  it("reads blank, malformed and negative values as no cap", () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      for (const v of ["", "  ", "abc", "-1", "NaN"]) {
        expect(brainDailyCapUsd({ MEMRAIN_DAILY_BUDGET_USD: v })).toBeNull();
      }
    } finally {
      console.warn = warn;
    }
    expect(brainDailyCapUsd({ MEMRAIN_DAILY_BUDGET_USD: "0" })).toBe(0);
    expect(brainDailyCapUsd({ MEMRAIN_DAILY_BUDGET_USD: " 1.50 " })).toBe(1.5);
  });
});

describe("the brain-wide cap", () => {
  it("refuses a system call once every spender together has used the day", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = "0.05";
    await spent(0.02, { client: "alice" });
    await spent(0.02);
    const err = await trackedInvoke(TWO_CENTS, async (m) => ok(m)).catch((e: unknown) => e);
    expect(isDailyCapRefusal(err)).toBe(true);
    expect(isBudgetRefusal(err)).toBe(true);
    expect((err as Error).message.startsWith(`${DAILY_CAP_REASON}:`)).toBe(true);
    expect(isRolloverDailyCapRefusal(err)).toBe(true);
    const refused = await storage.engine().query(`SELECT 1 FROM mcp_spend_log WHERE outcome = 'refused'`);
    expect(refused.rows).toHaveLength(1);
  });

  it("holds a system call under the brain key and books it to no client", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = "1";
    await runWithSpendTags({ phase: "concepts" }, () => trackedInvoke(TWO_CENTS, async (m) => ok(m)));
    expect(await holds()).toEqual([{ client_id: BRAIN_SPEND_ID, phase: "concepts", status: "settled" }]);
    const log = await storage.engine().query<{ client_id: string | null }>(`SELECT client_id FROM mcp_spend_log`);
    expect(log.rows).toEqual([{ client_id: null }]);
  });

  it("binds an uncapped client too, with one hold under the client's own id", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = "0.03";
    await spent(0.02);
    await expect(
      runWithSpendClient({ clientId: "free", capUsd: null }, () => trackedInvoke(TWO_CENTS, async (m) => ok(m))),
    ).rejects.toMatchObject({ code: "budget_exhausted", reason: DAILY_CAP_REASON });
    process.env.MEMRAIN_DAILY_BUDGET_USD = "1";
    await runWithSpendClient({ clientId: "free", capUsd: null }, () => trackedInvoke(TWO_CENTS, async (m) => ok(m)));
    expect(await holds()).toEqual([{ client_id: "free", phase: null, status: "settled" }]);
  });

  it("keeps a client's own cap refusal a client refusal", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = "1";
    const err = await runWithSpendClient({ clientId: "broke", capUsd: 0 }, () =>
      trackedInvoke(TWO_CENTS, async (m) => ok(m)),
    ).catch((e: unknown) => e);
    expect(isBudgetRefusal(err)).toBe(true);
    expect(isDailyCapRefusal(err)).toBe(false);
  });

  it("books no more than the cap when calls race", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = "0.1";
    expect(worstCaseUsd(TWO_CENTS)).toBeCloseTo(0.02, 3);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => {
        const call = () =>
          trackedInvoke(TWO_CENTS, async (m) => {
            await new Promise((r) => setTimeout(r, 5));
            m.report({ inputTokens: 0, outputTokens: 4_000 - 13 });
          });
        // Half the racers are a client, half the brain itself.
        return i % 2 ? runWithSpendClient({ clientId: "racer", capUsd: null }, call) : call();
      }),
    );
    const passed = results.filter((r) => r.status === "fulfilled").length;
    expect(passed).toBeGreaterThan(0);
    expect(passed).toBeLessThan(20);
    for (const r of results) if (r.status === "rejected") expect(isDailyCapRefusal(r.reason)).toBe(true);
    expect(await brainDaySpendUsd(storage.engine())).toBeLessThanOrEqual(0.1 + 1e-9);
  });

  it("refuses a model nobody can price", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = "100";
    let sent = false;
    const err = await trackedInvoke({ ...TWO_CENTS, model: "some-unpriced-model" }, async () => {
      sent = true;
    }).catch((e: unknown) => e);
    expect(isDailyCapRefusal(err)).toBe(true);
    expect(isRolloverDailyCapRefusal(err)).toBe(false);
    expect(sent).toBe(false);
  });

  it("marks a call that alone costs more than the cap as not cleared by the day rollover", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = "0.01";
    const err = await trackedInvoke(TWO_CENTS, async (m) => ok(m)).catch((e: unknown) => e);
    expect(isDailyCapRefusal(err)).toBe(true);
    expect(isRolloverDailyCapRefusal(err)).toBe(false);
  });

  it("still applies the brain cap when the client's cap lookup fails", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = "0.03";
    await spent(0.02);
    const real = storage.engine();
    const broken = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop === "query") {
          return (sql: string, params?: unknown[]) =>
            sql.includes("FROM oauth_clients WHERE client_id")
              ? Promise.reject(new Error("db hiccup"))
              : real.query(sql, params as never);
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Engine;
    setSpendLedgerEngine(broken);
    let sent = false;
    const err = await runWithSpendClient({ clientId: "lookup-fails" }, () =>
      trackedInvoke(TWO_CENTS, async (m) => {
        sent = true;
        ok(m);
      }),
    ).catch((e: unknown) => e);
    expect(sent).toBe(false);
    expect(isDailyCapRefusal(err)).toBe(true);
  });

  it("sends nothing when the client's cap cannot be read, whoever waits for it", async () => {
    const real = storage.engine();
    setSpendLedgerEngine(new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "query") return Reflect.get(target, prop, receiver);
        return (sql: string, params?: unknown[]) =>
          sql.includes("FROM oauth_clients WHERE client_id") ? Promise.reject(new Error("db hiccup")) : real.query(sql, params as never);
      },
    }) as Engine);
    let sent = 0;
    const call = () => runWithSpendClient({ clientId: "lookup-fails" }, () => trackedInvoke(TWO_CENTS, async (m) => { sent++; ok(m); }));
    for (const run of [() => runWithSpendTags({ jobId: "job-1" }, call), call]) {
      expect(((await run().catch((x: unknown) => x)) as WalletRefusal).scope).toBe("accounting");
    }
    expect(sent).toBe(0);
  });

  /** Holds cannot be written; everything else works. */
  const noHolds = (): Engine => new Proxy(storage.engine(), {
    get(target, prop, receiver) {
      if (prop === "transaction") return () => Promise.reject(new Error("db down"));
      return Reflect.get(target, prop, receiver);
    },
  }) as Engine;

  it("stops background work when the hold cannot be written, and lets the work be retried", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = "10";
    setSpendLedgerEngine(noHolds());
    let sent = 0;
    for (const tags of [{ phase: "concepts" }, { jobId: "job-1" }]) {
      const err = await runWithSpendTags(tags, () => trackedInvoke(TWO_CENTS, async (m) => { sent++; ok(m); }))
        .catch((x: unknown) => x);
      expect(isDailyCapRefusal(err)).toBe(true);
      expect((err as WalletRefusal).scope).toBe("accounting");
    }
    expect(sent).toBe(0);

    registerHandler("unheld_probe", async () => { await trackedInvoke(TWO_CENTS, async (m) => { sent++; ok(m); }); return {}; });
    const queue = new Queue(storage.engine());
    const job = await queue.enqueue({ kind: "unheld_probe" });
    await new Worker(queue).drainOnce();
    expect(sent).toBe(0);
    expect((await queue.get(job.id))?.status).toBe("pending");
  });

  // Value: protects=an Ask turn never sends a call whose share it could not move out of the turn's hold;
  // fails_when=the turn's own hold is read as permission to send, so the turn's settlement removes the only counted amount;
  // why_new=the old test passed a hold that did not exist; seam=none
  for (const end of ["settled", "cancelled"] as const) {
    it(`sends nothing inside a turn when a call's share of its hold cannot be moved, and the day stays exact (${end})`, async () => {
      process.env.MEMRAIN_DAILY_BUDGET_USD = "10";
      const engine = storage.engine();
      const turn = await reserveSpend(engine, { clientId: "chat", capUsd: 1, estimatedUsd: 0.05, model: HAIKU, provider: "bedrock", role: "chat", brainCapUsd: 10 });
      if (!turn.reserved) throw new Error("the turn was not held");
      const inTurn = (send: () => void) => runInWallet({ role: "chat", requiresBrainCap: true, runCapUsd: 1 }, () =>
        runUnderHold(turn.reservationId, () => trackedInvoke(TWO_CENTS, async (m) => { send(); ok(m); })));
      let sent = 0;
      await inTurn(() => { sent++; });
      expect(sent).toBe(1);
      expect(await brainDaySpendUsd(engine)).toBeCloseTo(0.05 - worstCaseUsd(TWO_CENTS)! + 0.0006, 6);

      setSpendLedgerEngine(noHolds());
      const err = await inTurn(() => { sent++; }).catch((x: unknown) => x);
      expect((err as WalletRefusal).scope).toBe("accounting");
      expect(sent).toBe(1);
      if (end === "settled") await settleSpend(engine, turn.reservationId, 0.0006);
      else await releaseReservation(engine, turn.reservationId);
      expect(await brainDaySpendUsd(engine)).toBeCloseTo(0.0006, 6);
    });
  }

  it("keeps what a cancelled turn may still be billed for in the day", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = "10";
    const engine = storage.engine();
    const turn = await reserveSpend(engine, { clientId: "chat", capUsd: 1, estimatedUsd: 0.05, model: HAIKU, provider: "bedrock", role: "chat", brainCapUsd: 10 });
    if (!turn.reserved) throw new Error("the turn was not held");
    await runInWallet({ role: "chat", requiresBrainCap: true, runCapUsd: 1 }, () => runUnderHold(turn.reservationId, () =>
      trackedInvoke({ ...TWO_CENTS, maxAttempts: 1 }, async () => { throw Object.assign(new Error("stopped"), { name: "AbortError" }); }))).catch(() => undefined);
    await releaseReservation(engine, turn.reservationId);
    expect(await brainDaySpendUsd(engine)).toBeCloseTo(worstCaseUsd(TWO_CENTS)!, 6);
  });

  it("sends nothing a person waits for either when the hold cannot be written", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = "10";
    setSpendLedgerEngine(noHolds());
    let sent = 0;
    const err = await trackedInvoke(TWO_CENTS, async (m) => { sent++; ok(m); }).catch((x: unknown) => x);
    expect((err as WalletRefusal).scope).toBe("accounting");
    expect((err as WalletRefusal).suggestion).toContain("/admin#spend");
    expect(sent).toBe(0);
    expect(await holds()).toEqual([]);
  });
});

// Value: protects=no paid call leaves without a ledger and a limit that was read; fails_when=a script that skipped init, a switched-off
// settings overlay or an unreadable settings table spends past the limit the owner stored.
describe("the limit a call is held against", () => {
  let sent = 0;
  const attempt = async (): Promise<string> => {
    sent = 0;
    const err = await trackedInvoke(TWO_CENTS, async (m) => { sent++; ok(m); }).then(() => null, (x: unknown) => x);
    return err === null ? "sent" : (err as WalletRefusal).scope;
  };
  /** The brain opened by a process that never ran `Storage.init`: no settings applied, `over` in place of its queries. */
  const bare = (over?: (sql: string) => Error | null): { engine: Engine; reads: () => number } => {
    const real = storage.engine();
    let reads = 0;
    const engine = new Proxy(real, {
      get(target, prop, receiver) {
        if (prop !== "query") return Reflect.get(target, prop, receiver);
        return (sql: string, params?: unknown[]) => {
          if (sql.includes("runtime_config")) reads++;
          const failed = over?.(sql) ?? null;
          return failed ? Promise.reject(failed) : real.query(sql, params as never);
        };
      },
    }) as Engine;
    return { engine, reads: () => reads };
  };

  it("sends nothing without a ledger, with or without a limit", async () => {
    setSpendLedgerEngine(null);
    expect(await attempt()).toBe("unconfigured");
    process.env.MEMRAIN_DAILY_BUDGET_USD = "10";
    expect(await attempt()).toBe("unconfigured");
    expect(sent).toBe(0);
  });

  it("holds against the stored limit in a script that never applied the settings, under either name", async () => {
    setSpendLedgerEngine(bare().engine);
    expect(await attempt()).toBe("sent");
    await setRuntimeConfig(storage.engine(), "MEMEX_DAILY_BUDGET_USD", "0.000001");
    expect(await attempt()).toBe("brain");
    await setRuntimeConfig(storage.engine(), "MEMRAIN_DAILY_BUDGET_USD", "5");
    expect(await attempt()).toBe("sent");
    await setRuntimeConfig(storage.engine(), "MEMRAIN_DAILY_BUDGET_USD", "0");
    expect(await attempt()).toBe("brain");
    // What the environment says still wins, under its old name too.
    process.env.MEMEX_DAILY_BUDGET_USD = "5";
    expect(await attempt()).toBe("sent");
  });

  it("holds against the stored limit while the settings overlay is switched off", async () => {
    await setRuntimeConfig(storage.engine(), "MEMRAIN_DAILY_BUDGET_USD", "0.000001");
    process.env.MEMRAIN_NO_DB_CONFIG = "1";
    await applyRuntimeEnvOverlay(storage.engine());
    expect(await attempt()).toBe("brain");
    expect(sent).toBe(0);
  });

  it("reads the limit once more after a failure, and sends nothing when it stays unreadable or is no amount", async () => {
    let failures = 1;
    const flaky = bare((sql) => sql.includes("runtime_config") && failures-- > 0 ? new Error("connection reset") : null);
    setSpendLedgerEngine(flaky.engine);
    expect(await attempt()).toBe("sent");

    const down = bare((sql) => sql.includes("runtime_config") ? new Error("connection reset") : null);
    setSpendLedgerEngine(down.engine);
    expect(await attempt()).toBe("accounting");
    expect(sent).toBe(0);
    expect(down.reads()).toBe(2);

    setSpendLedgerEngine(storage.engine());
    process.env.MEMRAIN_DAILY_BUDGET_USD = "ten dollars";
    expect(await attempt()).toBe("accounting");
    delete process.env.MEMRAIN_DAILY_BUDGET_USD;
    await setRuntimeConfig(storage.engine(), "MEMRAIN_DAILY_BUDGET_USD", "ten dollars");
    await applyRuntimeEnvOverlay(storage.engine());
    expect(await attempt()).toBe("accounting");
  });

  it("starts again in the same process with what is stored now, not with what the last start wrote into the environment", async () => {
    await setRuntimeConfig(storage.engine(), "MEMRAIN_DAILY_BUDGET_USD", "1");
    await storage.init();
    expect(await attempt()).toBe("sent");
    // A running server keeps its limit until the restart, as every other setting.
    await setRuntimeConfig(storage.engine(), "MEMRAIN_DAILY_BUDGET_USD", "0");
    expect(await attempt()).toBe("sent");
    await storage.close();
    storage = new Storage({ dbPath: join(tmp, "db") });
    await storage.init();
    expect(brainDailyCapUsd()).toBe(0);
    expect(await attempt()).toBe("brain");
    expect(sent).toBe(0);
  });

  it("reads a blank row and an old name the same way with and without a start", async () => {
    const e = storage.engine();
    await e.query(`INSERT INTO runtime_config (key, value) VALUES ('MEMRAIN_DAILY_BUDGET_USD', ' '), ('MEMEX_DAILY_BUDGET_USD', '0')`);
    setSpendLedgerEngine(bare().engine);
    expect(await attempt()).toBe("brain");
    setSpendLedgerEngine(e);
    await applyRuntimeEnvOverlay(e);
    expect(await attempt()).toBe("brain");
  });

  it("asks a running server's database nothing more than before", async () => {
    const engine = bare();
    setSpendLedgerEngine(engine.engine);
    await applyRuntimeEnvOverlay(engine.engine);
    const before = engine.reads();
    expect(await attempt()).toBe("sent");
    process.env.MEMRAIN_DAILY_BUDGET_USD = "5";
    expect(await attempt()).toBe("sent");
    expect(engine.reads()).toBe(before);
  });
});

// Value: protects=an attempt that may have been billed keeps its worst case in the day, and a retry has to fit beside it;
// fails_when=a timeout is recognised by its message only, or an answer without usage settles at $0; why_new=the hold tests
// use errors the old message pattern knew; seam=none
describe("a call nobody can say was free", () => {
  const titan = "amazon.titan-embed-text-v2:0";
  const text = "x".repeat(20_000);
  const worst = () => worstCaseUsd({ operation: "embedding", model: titan, worstCase: { input: text, maxOutputTokens: 0 } })!;
  /** An amount as the ledger keeps it: up to the next $0.000001. */
  const kept = (usd: number) => Math.ceil(usd * 1e6 - 1e-6) / 1e6;
  const body = (o: object) => ({ body: new TextEncoder().encode(JSON.stringify(o)) });
  const vector = Array(1024).fill(0.1) as number[];
  const embed = (answers: (() => unknown)[]) => {
    let sent = 0;
    const client = { send: async () => answers[Math.min(sent++, answers.length - 1)]!() } as never;
    return { run: () => embedText(text, { client, modelId: titan, maxAttempts: 2 }), sent: () => sent };
  };
  const timeout = () => { throw Object.assign(new Error("request deadline exceeded"), { code: "ETIMEDOUT" }); };

  it("keeps a timed-out attempt counted, so a retry that no longer fits is not sent", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = String(worst() * 1.5);
    const e = embed([timeout, () => body({ embedding: vector, inputTextTokenCount: 10 })]);
    const err = await e.run().catch((x: unknown) => x);
    expect((err as { scope?: string }).scope).toBe("brain");
    expect(e.sent()).toBe(1);
    expect(await brainDaySpendUsd(storage.engine())).toBeCloseTo(kept(worst()), 9);
  });

  it("retries with a hold of its own while it fits, and counts both", async () => {
    process.env.MEMRAIN_DAILY_BUDGET_USD = String(worst() * 3);
    const e = embed([timeout, () => body({ embedding: vector, inputTextTokenCount: 10 })]);
    expect(await e.run()).toHaveLength(1024);
    expect(e.sent()).toBe(2);
    expect(await brainDaySpendUsd(storage.engine())).toBeCloseTo(kept(worst()) + kept((10 * 0.02) / 1e6), 9);
  });

  for (const [what, make] of [
    ["a dropped connection", () => Object.assign(new Error("write failed"), { code: "EPIPE" })],
    ["a model that ran out of time", () => Object.assign(new Error("x"), { name: "ModelTimeoutException", $metadata: { httpStatusCode: 408 } })],
    ["a failure on the service's side", () => Object.assign(new Error("x"), { name: "ServiceUnavailableException", $metadata: { httpStatusCode: 503 } })],
    ["an error without a cause", () => new Error("unexpected end of stream")],
  ] as const) {
    it(`keeps the worst case after ${what}`, async () => {
      await trackedInvoke({ ...TWO_CENTS, maxAttempts: 1 }, async () => { throw make(); }).catch(() => undefined);
      expect(await brainDaySpendUsd(storage.engine())).toBeCloseTo(worstCaseUsd(TWO_CENTS)!, 6);
    });
  }

  for (const [what, make] of [
    ["the service refused it", () => Object.assign(new Error("x"), { name: "ValidationException", $metadata: { httpStatusCode: 400 } })],
    ["it never connected", () => Object.assign(new Error("connect"), { code: "ECONNREFUSED" })],
    ["there were no credentials", () => Object.assign(new Error("x"), { name: "CredentialsProviderError" })],
  ] as const) {
    it(`gives the hold back when ${what}`, async () => {
      await trackedInvoke({ ...TWO_CENTS, maxAttempts: 1 }, async () => { throw make(); }).catch(() => undefined);
      expect(await brainDaySpendUsd(storage.engine())).toBe(0);
    });
  }

  it("returns an answer without usage and keeps its worst case, on every adapter", async () => {
    const converse = { send: async () => ({ output: { message: { role: "assistant", content: [{ text: "hi" }] } }, stopReason: "end_turn" }) } as never;
    expect(await embed([() => body({ embedding: vector })]).run()).toHaveLength(1024);
    let expected = kept(worst());
    expect(await brainDaySpendUsd(storage.engine())).toBeCloseTo(expected, 9);
    const input = { system: "s", user: "u", maxTokens: 100 };
    for (const run of [
      () => callSonnet(input, { client: converse, modelId: HAIKU }),
      () => callHaiku(input, { client: converse, modelId: HAIKU }),
      () => converseTurn({ operation: "t", system: "s", messages: [{ role: "user", content: [{ text: "u" }] }], tools: [], maxTokens: 100, client: converse, modelId: HAIKU }),
    ]) {
      await run();
      const now = await brainDaySpendUsd(storage.engine());
      expect(now - expected).toBeGreaterThan(100 * 5 / 1e6);
      expected = now;
    }
  });

  it("never sends again after an answer that arrived, usable or not", async () => {
    const e = embed([() => body({ embedding: [1] })]);
    await e.run().catch(() => undefined);
    expect(e.sent()).toBe(1);
  });

  it("counts for its whole day and not after it", async () => {
    await trackedInvoke({ ...TWO_CENTS, maxAttempts: 1 }, async () => timeout()).catch(() => undefined);
    const now = new Date();
    const lastMinute = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 23, 59, 59));
    expect(await expireStaleReservations(storage.engine(), lastMinute)).toBe(0);
    expect(await brainDaySpendUsd(storage.engine(), lastMinute)).toBeGreaterThan(0);
    const tomorrow = new Date(lastMinute.getTime() + 1_000);
    expect(await brainDaySpendUsd(storage.engine(), tomorrow)).toBe(0);
    expect(await expireStaleReservations(storage.engine(), new Date(now.getTime() + 25 * 3_600_000))).toBe(1);
  });
});

// Value: protects=a paid command with a ledger of its own neither changes nor closes the process's; fails_when=the wrapper swaps the
// process-wide ledger; why_new=no test ran a call across the wrapper's end; seam=none
describe("a command that borrows the owner's brain as its ledger", () => {
  const configPath = process.env.MEMRAIN_CONFIG_PATH;
  let owner = "";
  beforeEach(() => {
    owner = join(tmp, "owner");
    writeFileSync(join(tmp, "config.json"), JSON.stringify({
      database: { type: "pglite", path: owner }, embedding: { provider: "bedrock-titan", model: "amazon.titan-embed-text-v2:0", region: "eu-west-1" }, storage: {},
    }));
    process.env.MEMRAIN_CONFIG_PATH = join(tmp, "config.json");
  });
  afterEach(() => {
    if (configPath === undefined) delete process.env.MEMRAIN_CONFIG_PATH;
    else process.env.MEMRAIN_CONFIG_PATH = configPath;
  });
  const inOwner = async <T>(body: (e: Engine) => Promise<T>): Promise<T> => {
    const db = new Storage({ dbPath: owner });
    try {
      await db.engine().ready();
      return await body(db.engine());
    } finally {
      await db.close();
    }
  };
  const storeInOwner = async (rows: Record<string, string>): Promise<void> => {
    const db = new Storage({ dbPath: owner });
    await db.init({ scratch: true });
    for (const [key, value] of Object.entries(rows)) await setRuntimeConfig(db.engine(), key, value);
    await db.close();
  };

  it("leaves the process's ledger to the calls outside it, before, during and after", async () => {
    await storeInOwner({});
    let finish!: () => void;
    const gate = new Promise<void>((r) => (finish = r));
    let started!: () => void;
    const running = new Promise<void>((r) => (started = r));
    const outside = trackedInvoke(TWO_CENTS, async (m) => { started(); await gate; ok(m); });
    await running;
    await withSpendLedger(async () => { await trackedInvoke(TWO_CENTS, async (m) => ok(m)); });
    finish();
    await outside;
    await trackedInvoke(TWO_CENTS, async (m) => ok(m));
    expect(await brainDaySpendUsd(storage.engine())).toBeCloseTo(0.0012, 6);
    expect(await inOwner((e) => brainDaySpendUsd(e))).toBeCloseTo(0.0006, 6);
  });

  it("waits for the calls it started before it closes", async () => {
    await storeInOwner({});
    let settled = false;
    await withSpendLedger(async () => {
      void trackedInvoke(TWO_CENTS, async (m) => { await new Promise((r) => setTimeout(r, 30)); ok(m); }).then(() => { settled = true; });
      await new Promise((r) => setTimeout(r, 10));
    });
    expect(settled).toBe(true);
    expect(await inOwner((e) => brainDaySpendUsd(e))).toBeCloseTo(0.0006, 6);
  });

  it("prices its calls with the owner's stored rates, and leaves the process's prices alone", async () => {
    await storeInOwner({ MEMRAIN_DAILY_BUDGET_USD: "0.05", MEMRAIN_PRICING_OVERRIDES: JSON.stringify({ "haiku-4-5": { input: 1, output: 50 } }) });
    let sent = 0;
    const err = await withSpendLedger(async () => {
      expect(worstCaseUsd(TWO_CENTS)).toBeCloseTo(0.2, 2);
      return trackedInvoke(TWO_CENTS, async (m) => { sent++; ok(m); }).catch((x: unknown) => x);
    });
    expect((err as WalletRefusal).scope as string).toBe("brain");
    expect(sent).toBe(0);
    expect(worstCaseUsd(TWO_CENTS)).toBeCloseTo(0.02, 3);
  });

  it("sends nothing at a stored price it cannot use, and nothing over a brain that was never set up, which it leaves empty", async () => {
    let sent = 0;
    const call = () => withSpendLedger(() => trackedInvoke(TWO_CENTS, async (m) => { sent++; ok(m); }).catch((x: unknown) => x));
    // The runners' migrated template would set this brain up; it has to be an empty one.
    const template = process.env.MEMRAIN_TEST_PGLITE_TEMPLATE;
    delete process.env.MEMRAIN_TEST_PGLITE_TEMPLATE;
    try {
      expect((await call() as WalletRefusal).scope).toBe("accounting");
      expect((await inOwner((e) => e.query(`SELECT 1 FROM information_schema.tables WHERE table_schema = 'public'`))).rows).toEqual([]);
    } finally {
      if (template !== undefined) process.env.MEMRAIN_TEST_PGLITE_TEMPLATE = template;
    }
    await storeInOwner({ MEMRAIN_PRICING_OVERRIDES: "{" });
    const err = await call() as WalletRefusal;
    expect(err.scope).toBe("accounting");
    expect(err.message).toContain("MEMRAIN_PRICING_OVERRIDES");
    expect(sent).toBe(0);
  });
});

describe.skipIf(!PG_URL)("the brain-wide cap on Postgres", () => {
  it("books no more than the cap when calls race on separate connections", async () => {
    const db = (await openPostgres119(PG_URL!)) as Awaited<ReturnType<typeof openPostgres119>> & { url: string };
    await runMigrations(db.engine);
    const pool = pgTestEngine({ url: db.url, max: 10 });
    try {
      await pool.ready();
      setSpendLedgerEngine(pool);
      process.env.MEMRAIN_DAILY_BUDGET_USD = "0.1";
      const results = await Promise.allSettled(
        Array.from({ length: 20 }, (_, i) => {
          const call = () =>
            trackedInvoke(TWO_CENTS, async (m) => {
              await new Promise((r) => setTimeout(r, 5));
              m.report({ inputTokens: 0, outputTokens: 4_000 - 13 });
            });
          return i % 2 ? runWithSpendClient({ clientId: `racer-${i}`, capUsd: null }, call) : call();
        }),
      );
      const passed = results.filter((r) => r.status === "fulfilled").length;
      expect(passed).toBeGreaterThan(0);
      expect(passed).toBeLessThan(20);
      expect(await brainDaySpendUsd(pool)).toBeLessThanOrEqual(0.1 + 1e-9);
    } finally {
      setSpendLedgerEngine(null);
      await pool.close();
      await db.close();
    }
  });
});

describe("the cycle cap", () => {
  it("applies only under a phase", async () => {
    process.env.MEMRAIN_CYCLE_MAX_USD_PER_DAY = "0.3";
    expect(cycleDailyCapUsd()).toBeNull();
    await runWithSpendTags({ phase: "concepts" }, async () => {
      expect(cycleDailyCapUsd()).toBe(0.3);
    });
  });

  it("counts only phase spend and refuses only phase calls", async () => {
    process.env.MEMRAIN_CYCLE_MAX_USD_PER_DAY = "0.03";
    await spent(5); // outside any phase: not the cycle's
    await spent(0.02, { phase: "patterns" });
    const err = await runWithSpendTags({ phase: "concepts" }, () =>
      trackedInvoke(TWO_CENTS, async (m) => ok(m)),
    ).catch((e: unknown) => e);
    expect(isDailyCapRefusal(err)).toBe(true);
    expect((err as { scope?: string }).scope).toBe("cycle");
    // The same call outside a phase is not the cycle's and goes through.
    await trackedInvoke(TWO_CENTS, async (m) => ok(m));
  });

  it("counts a phase call still in flight", async () => {
    process.env.MEMRAIN_CYCLE_MAX_USD_PER_DAY = "0.03";
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const first = runWithSpendTags({ phase: "concepts" }, () =>
      trackedInvoke(TWO_CENTS, async (m) => {
        await gate;
        ok(m);
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    const second = await runWithSpendTags({ phase: "reflections" }, () =>
      trackedInvoke(TWO_CENTS, async (m) => ok(m)),
    ).catch((e: unknown) => e);
    release();
    await first;
    expect(isDailyCapRefusal(second)).toBe(true);
  });
});

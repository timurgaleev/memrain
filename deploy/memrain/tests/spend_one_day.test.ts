/**
 * What the spending ledger promises about one paid request: its worst cost is
 * committed for the UTC day it is charged to before it leaves, fits that day
 * and every enclosing budget, and is settled once; an outcome nobody knows
 * keeps its cover, one that is known to be unsent or refused does not.
 *
 * Each case runs on PGLite, and on Postgres when MEMRAIN_TEST_POSTGRES_URL is set.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import {
  brainDaySpendUsd,
  BudgetTracker,
  daySpendUsd,
  logSpend,
  pausedSpendPaths,
  reserveSpend,
  runInWallet,
  runUnderHold,
  runWithLedger,
  runWithSpendClient,
  setSpendLedgerEngine,
  settleBatchSpend,
  spendStopOf,
  trackedInvoke,
  worstCaseUsd,
  type SpendMeter,
} from "../src/core/budget.ts";
import { runInBatchScope } from "../src/core/llm/bedrock-errors.ts";
import { withInflightCap } from "../src/core/llm/gateway.ts";
import { callHaiku } from "../src/core/llm/haiku.ts";
import { callSonnet } from "../src/core/llm/sonnet.ts";
import { callWithTruncationRetry } from "../src/core/llm/truncation.ts";
import { applyRuntimeEnvOverlay, setRuntimeConfig } from "../src/core/runtime-config.ts";
import { bedrockRerank } from "../src/core/search/bedrock-rerank.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { restoreEnvAfterAll } from "./helpers/restore-env.ts";

restoreEnvAfterAll();

const LIMIT = "MEMRAIN_DAILY_BUDGET_USD";
const PRICES = "MEMRAIN_PRICING_OVERRIDES";
const MODEL = "eu.anthropic.claude-haiku-4-5";
/** Holds $0.02 and, when it reports `FULL`, costs $0.02. */
const CALL = { operation: "fixture", model: MODEL, worstCase: { input: "x", maxOutputTokens: 3_987 } };
const FULL = { inputTokens: 65, outputTokens: 3_987 };
const full = async (m: SpendMeter): Promise<string> => { m.report(FULL); return "answer"; };

const gate = (): { opened: Promise<void>; open: () => void } => {
  let open!: () => void;
  return { opened: new Promise<void>((resolve) => { open = resolve; }), open: () => open() };
};
const fault = (fields: object): Error => Object.assign(new Error("fixture"), fields);

for (const { name, open } of storageEngines(process.env["MEMRAIN_TEST_POSTGRES_URL"])) describe(`one paid request (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let e: Engine;
  beforeEach(async () => {
    for (const k of [LIMIT, PRICES, "MEMRAIN_LLM_MAX_INFLIGHT", "MEMRAIN_NO_DB_CONFIG"]) delete process.env[k];
    db = await open();
    e = db.storage.engine();
    setSpendLedgerEngine(e);
  });
  afterEach(async () => {
    for (const k of [LIMIT, PRICES, "MEMRAIN_LLM_MAX_INFLIGHT", "MEMRAIN_NO_DB_CONFIG"]) delete process.env[k];
    setSpendLedgerEngine(null);
    await db.close();
  });
  const today = (): Promise<number> => brainDaySpendUsd(e);

  /** Another operation's transaction, open until `fail` undoes it. */
  const unrelated = async (): Promise<{ fail: () => Promise<void> }> => {
    const begun = gate();
    const stop = gate();
    const done = e.transaction(async () => {
      begun.open();
      await stop.opened;
      throw new Error("unrelated");
    }).catch(() => undefined);
    await begun.opened;
    return { fail: async () => { stop.open(); await done; } };
  };

  it("is not undone with somebody else's work, neither its hold nor its charge", async () => {
    const before = await unrelated();
    const call = trackedInvoke(CALL, full);
    await Bun.sleep(20);
    await before.fail();
    expect(await call).toBe("answer");
    expect(await today()).toBeCloseTo(0.02, 6);

    const sent = gate();
    const answer = gate();
    const next = trackedInvoke(CALL, async (m) => { sent.open(); await answer.opened; m.report({ inputTokens: 100, outputTokens: 0 }); });
    await sent.opened;
    const during = await unrelated();
    answer.open();
    await Bun.sleep(20);
    await during.fail();
    await next;
    expect(await today()).toBeCloseTo(0.0201, 6);
  });

  it("does not leave from inside a transaction, whose rollback would take its hold or whose connection it would wait for", async () => {
    let sent = 0;
    const send = () => trackedInvoke(CALL, async (m) => { sent++; return full(m); });
    expect(await e.transaction(send).catch((x: unknown) => x)).toMatchObject({ scope: "accounting" });
    await expect(e.transaction((tx) => runWithLedger(tx, send))).rejects.toThrow(/open (database )?transaction/);
    // The database itself, borrowed from inside: refused before it reads anything, for a pool of one would wait for itself.
    await expect(e.transaction(() => runWithLedger(e, send))).rejects.toThrow("runWithLedger");
    expect(sent).toBe(0);
    expect((await e.query("SELECT 1 FROM mcp_spend_log")).rows).toEqual([]);
    // Work started there and finished after it is outside again.
    let later!: Promise<string>;
    const end = gate();
    await e.transaction(async () => { later = end.opened.then(send); });
    end.open();
    expect(await later).toBe("answer");
  });

  it("reads its limit as it is stored, not as somebody else's open transaction has it", async () => {
    await setRuntimeConfig(e, LIMIT, "0");
    process.env.MEMRAIN_NO_DB_CONFIG = "1";
    await applyRuntimeEnvOverlay(e);
    delete process.env.MEMRAIN_NO_DB_CONFIG;
    const changed = gate();
    const stop = gate();
    const other = e.transaction(async (tx) => {
      await setRuntimeConfig(tx, LIMIT, "1");
      changed.open();
      await stop.opened;
      throw new Error("unrelated");
    }).catch(() => undefined);
    await changed.opened;
    const call = trackedInvoke(CALL, full).catch((x: unknown) => x);
    await Bun.sleep(20);
    stop.open();
    expect(await call).toMatchObject({ scope: "brain", stop: "zero" });
    await other;
  });

  it("that waited for a free slot past midnight is held against the new day", async () => {
    process.env.MEMRAIN_LLM_MAX_INFLIGHT = "1";
    process.env[LIMIT] = "0.02";
    const midnight = new Date().setUTCHours(0, 0, 0, 0);
    try {
      setSystemTime(new Date(midnight - 1_000));
      const slot = gate();
      const busy = withInflightCap(() => slot.opened);
      let sent = 0;
      const client = { send: async () => { sent++; return { usage: FULL }; } };
      const queued = callSonnet({ system: "", user: "x", maxTokens: 3_987 }, { modelId: MODEL, client: client as never }).catch((x: unknown) => x);
      await Bun.sleep(30);
      setSystemTime(new Date(midnight + 1_000));
      await trackedInvoke(CALL, full);
      slot.open();
      await busy;
      expect(await queued).toMatchObject({ scope: "brain", stop: "day" });
      expect(sent).toBe(0);
      expect(await today()).toBeCloseTo(0.02, 6);
    } finally {
      setSystemTime();
    }
  });

  it("is charged once, to the day of its hold", async () => {
    const hold = await reserveSpend(e, { clientId: "chat", capUsd: null, estimatedUsd: 0.02, model: MODEL, provider: "bedrock" });
    if (!hold.reserved) throw new Error("no hold");
    const row = { clientId: "chat", operation: "fixture", costUsd: 0.02, model: MODEL };
    for (let i = 0; i < 2; i++) await logSpend(e, row, { holdId: hold.reservationId, actualUsd: 0.02 });
    expect(await today()).toBeCloseTo(0.02, 6);

    await trackedInvoke(CALL, async (m) => {
      await e.query("UPDATE mcp_spend_reservations SET created_at = created_at - INTERVAL '1 day' WHERE status = 'pending'");
      return full(m);
    });
    expect(await today()).toBeCloseTo(0.02, 6);
  });

  it("of a turn that began yesterday is allowed again under today's limits, its spender's own too", async () => {
    process.env[LIMIT] = "0.05";
    const yesterday = new Date(new Date().setUTCHours(0, 0, 0, 0) - 1_000);
    const hold = await reserveSpend(e, { clientId: "chat", capUsd: 0.03, estimatedUsd: 0.03, brainCapUsd: 0.05, model: MODEL, provider: "bedrock", now: yesterday, ttlMs: 2 * 86_400_000 });
    if (!hold.reserved) throw new Error("no hold");
    const ask = (): Promise<unknown> => runWithSpendClient({ clientId: "chat", capUsd: null }, () =>
      runUnderHold(hold.reservationId, () => trackedInvoke(CALL, full), 0.03)).catch((x: unknown) => x);
    expect(await ask()).toBe("answer");
    expect(await daySpendUsd(e, "chat")).toBeCloseTo(0.02, 6);
    // The spender's own $0.03 has no room for a second one, though the day's $0.05 has.
    expect(await ask()).toMatchObject({ code: "budget_exhausted" });
    await logSpend(e, { operation: "somebody else", costUsd: 0.02 });
    expect(await ask()).toMatchObject({ code: "budget_exhausted", scope: "brain" });
    expect(await today()).toBeCloseTo(0.04, 6);
  });

  it("is not repeated after an unknown outcome when the enclosing budget has no room for both", async () => {
    for (const { capUsd, sends } of [{ capUsd: 0.021, sends: 1 }, { capUsd: 0.041, sends: 2 }]) {
      let n = 0;
      const budget = new BudgetTracker(capUsd);
      const hold = budget.reserve(MODEL, FULL)!;
      await budget.track(hold, () => trackedInvoke(CALL, async (m) => {
        if (++n === 1) throw fault({ code: "ETIMEDOUT" });
        return full(m);
      })).then(() => budget.settle(hold, MODEL, FULL), () => budget.release(hold));
      expect(n).toBe(sends);
      expect(budget.totalSpent()).toBeLessThanOrEqual(capUsd);
    }
  });

  it("fits every enclosing budget at its own maximum, whatever the caller estimated", async () => {
    const estimate = { inputTokens: 1_000, outputTokens: 3_000 };
    // Up to $0.019066, estimated at $0.016.
    const ask = (send: () => Promise<unknown>) => callSonnet({ system: "s", user: "x".repeat(4_000), maxTokens: 3_000 }, { modelId: MODEL, client: { send } as never });
    let n = 0;
    const run = new BudgetTracker(0.036);
    const hold = run.reserve(MODEL, estimate)!;
    await expect(run.track(hold, () => ask(async () => {
      if (++n === 1) throw fault({ code: "ETIMEDOUT" });
      return { usage: estimate };
    }))).rejects.toThrow("$0.019066 of its $0.036 spent or held");
    run.release(hold);
    expect(n).toBe(1);
    expect(run.totalSpent()).toBeCloseTo(0.019066, 6);

    const outer = new BudgetTracker(0.017);
    const inner = new BudgetTracker(0.5);
    await expect(outer.track(outer.reserve(MODEL, estimate)!, () => inner.track(inner.reserve(MODEL, estimate)!, () => ask(async () => { n++; return { usage: estimate }; }))))
      .rejects.toMatchObject({ reason: "cost" });
    expect(n).toBe(1);
    expect(inner.totalSpent()).toBe(0);
  });

  it("stays counted in the run when the longer second try fails", async () => {
    const run = new BudgetTracker(0.021);
    const hold = run.reserve(MODEL, { inputTokens: 65, outputTokens: 1_000 })!;
    let n = 0;
    await run.track(hold, () => callWithTruncationRetry("fixture", 1_000, (cap) => callSonnet({ system: "", user: "x", maxTokens: cap }, {
      modelId: MODEL,
      client: { send: async () => {
        if (++n > 1) throw fault({ code: "ENOTFOUND" });
        return { usage: { inputTokens: 65, outputTokens: 1_000 }, stopReason: "max_tokens" };
      } } as never,
    }), (u) => run.widen(hold, MODEL, u))).catch(() => run.release(hold));
    expect(n).toBeGreaterThan(1);
    expect(run.totalSpent()).toBeCloseTo(0.005065, 6);
    expect(run.headroomUsd()).toBeCloseTo(0.021 - 0.005065, 6);
  });

  it("answered without all its counts is counted once in the run, at its maximum", async () => {
    const run = new BudgetTracker(1);
    const hold = run.reserve(MODEL, FULL)!;
    const reply = await run.track(hold, () => callSonnet({ system: "", user: "x", maxTokens: 3_987 },
      { modelId: MODEL, client: { send: async () => ({ usage: { inputTokens: 10 } }) } as never }));
    run.settle(hold, reply.modelId, reply.usage);
    expect(run.totalSpent()).toBeCloseTo(0.02, 6);
  });

  it("inside a chat turn's hold still needs room under a limit that hold did not count for", async () => {
    const turn = await reserveSpend(e, { clientId: "chat", capUsd: 0.02, estimatedUsd: 0.02, model: MODEL, provider: "bedrock" });
    if (!turn.reserved) throw new Error("no hold");
    let sent = 0;
    const ask = (dayCapUsd: number) => runInWallet({ role: "nested", dayCapUsd }, () => runWithSpendClient({ clientId: "chat", capUsd: 0.02 }, () =>
      runUnderHold(turn.reservationId, () => trackedInvoke(CALL, async (m) => { sent++; return full(m); }), 0.02))).catch((x: unknown) => x);
    expect(await ask(0)).toMatchObject({ scope: "role" });
    expect(sent).toBe(0);
    // The refusal put the turn's hold back as it was: the call fits once the path allows it.
    expect(await daySpendUsd(e, "chat")).toBeCloseTo(0.02, 6);
    expect(await ask(1)).toBe("answer");
    expect(await daySpendUsd(e, "chat")).toBeCloseTo(0.02, 6);
  });

  it("takes what is left of a chat turn's hold and asks the day only for the rest", async () => {
    const turn = await reserveSpend(e, { clientId: "chat", capUsd: 0.02, estimatedUsd: 0.02, model: MODEL, provider: "bedrock" });
    if (!turn.reserved) throw new Error("no hold");
    let sent = 0;
    // Up to $0.012, answered for $0.001.
    const ask = (dayCapUsd: number | null = null) => runInWallet({ role: "nested", dayCapUsd }, () => runWithSpendClient({ clientId: "chat", capUsd: null }, () =>
      runUnderHold(turn.reservationId, () => trackedInvoke({ ...CALL, worstCase: { input: "x".repeat(1_936), maxOutputTokens: 2_000 } },
        async (m) => { sent++; m.report({ inputTokens: 500, outputTokens: 100 }); return "answer"; }), 0.02))).catch((x: unknown) => x);
    expect(await ask()).toBe("answer");
    expect(await daySpendUsd(e, "chat")).toBeCloseTo(0.009, 6);
    // Refused, it gives back exactly what it took.
    expect(await ask(0)).toMatchObject({ scope: "role" });
    expect(await daySpendUsd(e, "chat")).toBeCloseTo(0.009, 6);
    expect(await ask()).toBe("answer");
    expect(await daySpendUsd(e, "chat")).toBeCloseTo(0.002, 6);
    // Others used the day up meanwhile: what is left of the turn does not cover the rest.
    await logSpend(e, { clientId: "chat", operation: "fixture", costUsd: 0.017 });
    expect(await ask()).toMatchObject({ code: "budget_exhausted" });
    expect(sent).toBe(2);
  });

  it("whose run was stopped while it was being held is not sent and holds nothing", async () => {
    const scope = { stopped: false, circuit: false };
    let sent = 0;
    // Stopped once its hold is written.
    setSpendLedgerEngine(new Proxy(e, { get: (t, p, r) => {
      if (p !== "query" && p !== "transaction") return Reflect.get(t, p, r) as unknown;
      return async (...args: unknown[]) => {
        const done = await (Reflect.get(t, p, r) as (...a: unknown[]) => Promise<unknown>).apply(t, args);
        scope.stopped ||= (await e.query("SELECT 1 FROM mcp_spend_reservations")).rows.length > 0;
        return done;
      };
    } }));
    await expect(runInBatchScope(scope, () => trackedInvoke(CALL, async (m) => { sent++; return full(m); }))).rejects.toMatchObject({ name: "BedrockHalted" });
    expect(sent).toBe(0);
    expect(await today()).toBe(0);
  });

  for (const [adapter, ask] of [
    ["the reasoning model", (client: never) => callSonnet({ system: "", user: "x", maxTokens: 3_987 }, { modelId: MODEL, client })],
    ["the utility model", (client: never) => callHaiku({ system: "", user: "x", cachePrefix: "a", maxTokens: 3_987 }, { modelId: MODEL, client })],
  ] as const) {
    it(`sent again without a cache marker is a new request under the limits of that moment (${adapter})`, async () => {
      process.env[LIMIT] = "0.0201";
      const midnight = new Date().setUTCHours(0, 0, 0, 0);
      try {
        setSystemTime(new Date(midnight - 1_000));
        let sent = 0;
        const client = { send: async () => {
          if (++sent > 1) return { usage: FULL };
          setSystemTime(new Date(midnight + 1_000));
          await trackedInvoke(CALL, full);
          throw fault({ name: "ValidationException", message: "no caching", $metadata: { httpStatusCode: 400 } });
        } };
        expect(await ask(client as never).catch((x: unknown) => x)).toMatchObject({ scope: "brain", stop: "day" });
        expect(sent).toBe(1);
        expect(await today()).toBeCloseTo(0.02, 6);
        // With room for it, it goes out and is charged once.
        process.env[LIMIT] = "1";
        sent = 0;
        await ask({ send: async () => {
          if (++sent > 1) return { usage: FULL };
          throw fault({ name: "ValidationException", message: "no caching", $metadata: { httpStatusCode: 400 } });
        } } as never);
        expect(sent).toBe(2);
        expect(await today()).toBeCloseTo(0.04, 6);
      } finally {
        setSystemTime();
      }
    });
  }

  it("held again after midnight is held under the limit of the new day", async () => {
    const midnight = new Date().setUTCHours(0, 0, 0, 0);
    try {
      await setRuntimeConfig(e, LIMIT, "1");
      await applyRuntimeEnvOverlay(e);
      setSystemTime(new Date(midnight - 1_000));
      // The day ends, and the limit becomes $0, while the first hold is being written.
      let first = true;
      const orig = e.transaction.bind(e);
      e.transaction = (async (fn: never) => {
        const done = await orig(fn);
        if (first) {
          first = false;
          setSystemTime(new Date(midnight + 1_000));
          await setRuntimeConfig(e, LIMIT, "0");
          await applyRuntimeEnvOverlay(e);
        }
        return done;
      }) as never;
      let sent = 0;
      expect(await trackedInvoke(CALL, async (m) => { sent++; return full(m); }).catch((x: unknown) => x)).toMatchObject({ scope: "brain", stop: "zero" });
      expect(sent).toBe(0);
      expect(await today()).toBe(0);
    } finally {
      setSystemTime();
    }
  });

  it("is not held at a short-prompt price for more than a short prompt", async () => {
    process.env[PRICES] = JSON.stringify({ "haiku-4-5": { input: 10, output: 50, long: { threshold: 100, input: 1, output: 5 } } });
    process.env[LIMIT] = "0.02";
    // Short, at most 100 tokens in: $0.006. Long, 10,064 in: $0.010564.
    const call = { operation: "fixture", model: MODEL, worstCase: { input: "x".repeat(10_000), maxOutputTokens: 100 } };
    expect(worstCaseUsd(call)).toBeCloseTo(0.010564, 9);
    expect(await trackedInvoke(call, async (m) => { m.report({ inputTokens: 3_000, outputTokens: 100 }); return "answer"; })).toBe("answer");
    // A cache write is the dearest input a short prompt can be made of.
    expect(worstCaseUsd({ ...call, worstCase: { input: "", cachedInput: "x".repeat(200), maxOutputTokens: 1_000 } })).toBeCloseTo((125 * 10 + 1_000 * 50) / 1e6, 9);
  });

  it("is held at the dearer rate when a long prompt is the cheaper one", async () => {
    process.env[PRICES] = JSON.stringify({ "haiku-4-5": { input: 10, output: 50, long: { threshold: 100, input: 1, output: 5 } } });
    process.env[LIMIT] = "0.041";
    let sent = 0;
    const call = { operation: "fixture", model: MODEL, worstCase: { input: "x".repeat(100), maxOutputTokens: 3_900 } };
    expect(await trackedInvoke(call, async (m) => { sent++; m.report({ inputTokens: 50, outputTokens: 3_900 }); }).catch((x: unknown) => x)).toMatchObject({ scope: "brain", stop: "too_large" });
    expect(sent).toBe(0);
  });

  it("whose caller gave up is not sent and holds nothing", async () => {
    let sent = 0;
    const send = async (m: SpendMeter) => { sent++; return full(m); };
    const before = new AbortController();
    before.abort();
    await expect(trackedInvoke({ ...CALL, signal: before.signal }, send)).rejects.toMatchObject({ name: "AbortError" });
    // Also while it waited for the ledger.
    const during = new AbortController();
    const other = await unrelated();
    const waiting = trackedInvoke({ ...CALL, signal: during.signal }, send).catch((x: unknown) => x);
    if (name === "PGLite") {
      await Bun.sleep(20);
      during.abort();
    }
    await other.fail();
    const end = await waiting;
    if (name === "PGLite") expect(end).toMatchObject({ name: "AbortError" });
    expect(sent).toBe(name === "PGLite" ? 0 : 1);
    expect(await today()).toBeCloseTo(name === "PGLite" ? 0 : 0.02, 6);
  });

  it("is refused with the one step that helps: raise a zero or too small limit, wait for a used-up day", async () => {
    const refused = (capUsd: number) => runWithSpendClient({ clientId: "app", capUsd }, () => trackedInvoke(CALL, full)).catch((x: Error & { suggestion?: string }) => x);
    const zero = await refused(0);
    expect(spendStopOf(zero)).toBe("zero");
    expect(zero).toMatchObject({ suggestion: "Paid calls are off for this client. Raise its daily limit to allow them." });
    expect(spendStopOf(await refused(0.01))).toBe("too_large");
    await refused(0.03);
    const used = await refused(0.03);
    expect(spendStopOf(used)).toBe("day");
    expect(used).toMatchObject({ suggestion: expect.stringContaining("Wait until midnight UTC") });
  });

  it("uses up a limit however little it costs", async () => {
    process.env[LIMIT] = "0.000005";
    const tiny = { operation: "embed", model: "amazon.titan-embed-text-v2:0", worstCase: { input: "x", maxOutputTokens: 0 } };
    let sends = 0;
    for (let i = 0; i < 20; i++) {
      await trackedInvoke(tiny, async (m) => { sends++; m.report({ inputTokens: 1, outputTokens: 0 }); }).catch(() => undefined);
    }
    // Held at $0.000002 (rounded up), charged at $0.000001: the fifth would need $0.000006.
    expect(sends).toBe(4);
    expect(await today()).toBeCloseTo(0.000004, 9);
  });

  it("gives its hold back only when it is known to be unsent or refused before it ran", async () => {
    process.env[LIMIT] = "1000";
    const once = (err: Error): Promise<unknown> => trackedInvoke({ ...CALL, maxAttempts: 1 }, async () => { throw err; }).catch(() => undefined);
    for (const f of [
      { name: "ValidationException", $metadata: { httpStatusCode: 400 } }, { name: "AccessDeniedException" },
      { name: "ResourceNotFoundException", $metadata: { httpStatusCode: 404 } }, { name: "ServiceQuotaExceededException" },
      { name: "ExpiredTokenException" }, { name: "UnrecognizedClientException" }, { name: "CredentialsProviderError" },
      { code: "ECONNREFUSED" }, { code: "EAI_AGAIN" }, { $metadata: { httpStatusCode: 429 } },
    ]) await once(fault(f));
    for (let i = 0; i < 1_000; i++) {
      await once(fault({ name: "ThrottlingException", $metadata: { httpStatusCode: 429 } }));
      await once(fault({ code: "ENOTFOUND" }));
    }
    const client = { send: async () => { throw fault({ code: "ENOTFOUND" }); } };
    await bedrockRerank("q", [{ payload: { content: "a" } }, { payload: { content: "b" } }] as never, { client: client as never });
    expect(await today()).toBe(0);

    const unknown = [{ name: "UnknownException" }, { $metadata: { httpStatusCode: 503 } }, { $metadata: { httpStatusCode: 500 } },
      { name: "ModelErrorException", $metadata: { httpStatusCode: 424 } }, { code: "ECONNRESET" }];
    for (const f of unknown) await once(fault(f));
    expect(await today()).toBeCloseTo(0.02 * unknown.length, 6);
  }, 60_000);

  it("to a model without a price is written down before it leaves", async () => {
    const rows = async (): Promise<unknown[]> => (await e.query(
      "SELECT model, status, estimated_cents::float8 AS held FROM mcp_spend_reservations")).rows;
    await trackedInvoke({ ...CALL, model: "unlisted-v2" }, async (m) => {
      expect(await rows()).toEqual([{ model: "unlisted-v2", status: "pending", held: 0 }]);
      return full(m);
    });
    expect(await rows()).toEqual([{ model: "unlisted-v2", status: "settled", held: 0 }]);
    expect((await e.query("SELECT spend_cents FROM mcp_spend_log")).rows).toEqual([{ spend_cents: null }]);
  });

  it("of a batch pauses its path in the pickup's own transaction", async () => {
    // Asked through the ledger instead, a pool of one waits for itself.
    setSpendLedgerEngine(new Proxy(e, { get: (t, p, r) => p === "query"
      ? () => Promise.reject(new Error("the pickup holds the only connection")) : Reflect.get(t, p, r) as unknown }));
    await runInWallet({ role: "conversation-facts-backfill" }, () => e.transaction((tx) =>
      settleBatchSpend(tx, CALL, null, 0.01, new Date(), FULL, 0.02)));
    expect(await pausedSpendPaths(e)).toMatchObject([{ path: "conversation-facts-backfill", heldUsd: 0.01, actualUsd: 0.02 }]);
  });
});

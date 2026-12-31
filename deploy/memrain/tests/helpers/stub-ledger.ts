import { afterAll, beforeAll } from "bun:test";
import { setSpendLedgerEngine } from "../../src/core/budget.ts";
import type { Engine } from "../../src/core/engine/interface.ts";

/**
 * A spend ledger for a test that has no database: no limit is stored and rows
 * go nowhere. `failing`: every write of a spend row throws.
 */
export function stubLedger(opts: { failing?: boolean } = {}): Engine {
  const engine = {
    kind: "pglite",
    transaction: (fn: (tx: Engine) => Promise<unknown>) => fn(engine),
    query: async (sql: string) => {
      if (opts.failing && sql.includes("mcp_spend_log")) throw new Error("fixture ledger unavailable");
      return { rows: [] };
    },
  } as unknown as Engine;
  return engine;
}

/** For a file whose fake model calls need no database: a call with no ledger open is refused. */
export function useStubLedger(): void {
  beforeAll(() => { setSpendLedgerEngine(stubLedger()); });
  afterAll(() => { setSpendLedgerEngine(null); });
}

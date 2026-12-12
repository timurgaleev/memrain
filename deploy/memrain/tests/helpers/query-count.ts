/**
 * Counts the statements one call sends to the database, transactions included:
 * PGLite hands a transaction the engine itself, Postgres a handle of its own,
 * so both `query` and the handle `transaction` gives out are wrapped. A
 * statement the engine sends on again itself (a member's single write wrapped
 * in a transaction for its member check) counts once. The engine is restored
 * when the call returns or throws.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Engine } from "../../src/core/engine/interface.ts";

export interface Counted<T> {
  result: T;
  /** Statements sent. */
  count: number;
  /** Rows those statements returned, all together. */
  rows: number;
  /** The most rows any one statement returned. */
  maxRows: number;
  sql: string[];
}

export async function countQueries<T>(engine: Engine, fn: () => Promise<T>): Promise<Counted<T>> {
  const sql: string[] = [];
  let rows = 0;
  let maxRows = 0;
  const target = engine as { query: Engine["query"]; transaction: Engine["transaction"] };
  const own = { query: Object.hasOwn(engine, "query"), transaction: Object.hasOwn(engine, "transaction") };
  const saved = { query: target.query, transaction: target.transaction };
  const query = engine.query.bind(engine);
  const transaction = engine.transaction.bind(engine);
  const sending = new AsyncLocalStorage<string>();
  const counting = (inner: Engine["query"]): Engine["query"] => (async (text: string, params?: unknown[]) => {
    if (sending.getStore() === text) return inner(text, params);
    sql.push(text.replace(/\s+/g, " ").trim());
    const r = await sending.run(text, () => inner(text, params));
    rows += r.rows.length;
    maxRows = Math.max(maxRows, r.rows.length);
    return r;
  }) as Engine["query"];
  target.query = counting(query);
  target.transaction = (async (fn2: (tx: Engine) => Promise<unknown>) => transaction(async (tx) => {
    if (tx === engine) return fn2(tx);
    const wrapped = Object.create(tx) as Engine & { query: Engine["query"] };
    wrapped.query = counting(tx.query.bind(tx));
    return fn2(wrapped);
  })) as Engine["transaction"];
  try {
    const result = await fn();
    return { result, count: sql.length, rows, maxRows, sql };
  } finally {
    if (own.query) target.query = saved.query;
    else delete (target as Partial<typeof target>).query;
    if (own.transaction) target.transaction = saved.transaction;
    else delete (target as Partial<typeof target>).transaction;
  }
}

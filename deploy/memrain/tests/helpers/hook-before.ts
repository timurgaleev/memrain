/**
 * Two ways to overlap on real Postgres: run something just before one
 * statement of the code under test, and wait until another connection really
 * waits for a lock.
 */
import postgres from "postgres";
import type { Engine } from "../../src/core/engine/interface.ts";
import type { Storage } from "../../src/core/storage.ts";

const bound = (target: object, prop: string | symbol, receiver: unknown): unknown => {
  const v = Reflect.get(target, prop, receiver) as unknown;
  return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
};

/** `engine`, with `hook` run once inside its transaction just before the statement `before` matches. */
export function hookEngineBefore(engine: Engine, before: RegExp, hook: () => Promise<void>): Engine {
  let ran = false;
  const wrapTx = (tx: Engine): Engine => new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop !== "query") return bound(target, prop, receiver);
      return async (sql: string, params?: unknown[]) => {
        if (!ran && before.test(sql)) {
          ran = true;
          await hook();
        }
        return target.query(sql, params);
      };
    },
  });
  return new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === "transaction") return (fn: (tx: Engine) => Promise<unknown>) => target.transaction((tx) => fn(wrapTx(tx)));
      return bound(target, prop, receiver);
    },
  });
}

export function hookStorageBefore(storage: Storage, before: RegExp, hook: () => Promise<void>): Storage {
  const engine = hookEngineBefore(storage.engine(), before, hook);
  return new Proxy(storage, { get: (target, prop, receiver) => prop === "engine" ? () => engine : bound(target, prop, receiver) });
}

/** Watches database `dbName` from its own connection. */
export function lockWaiter(pgUrl: string, dbName: string): { sees: (query: string, work: Promise<unknown>) => Promise<boolean>; end: () => Promise<void> } {
  const url = new URL(pgUrl);
  url.pathname = `/${dbName}`;
  const sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
  return {
    /** True once a statement LIKE `query` waits for a lock; false when `work` settles first, or after 10 seconds. */
    sees: async (query, work) => {
      let settled = false;
      void work.then(() => { settled = true; }, () => { settled = true; });
      const deadline = Date.now() + 10_000;
      while (!settled && Date.now() < deadline) {
        const w = await sql`SELECT 1 FROM pg_stat_activity WHERE datname = ${dbName} AND wait_event_type = 'Lock' AND query LIKE ${query}`;
        if (w.length > 0) return true;
        await new Promise((res) => setTimeout(res, 10));
      }
      return false;
    },
    end: () => sql.end({ timeout: 5 }),
  };
}

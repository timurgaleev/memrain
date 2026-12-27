/**
 * `storage` whose first transaction starts only after `change` ran: what a
 * route finds under its lock when someone else changed the row after the route
 * read it.
 */
import type { Engine } from "../../src/core/engine/interface.ts";
import type { Storage } from "../../src/core/storage.ts";

const over = <T extends object>(target: T, key: string, value: unknown): T => new Proxy(target, {
  get(t, k) {
    if (k === key) return value;
    const v = Reflect.get(t, k, t) as unknown;
    return typeof v === "function" ? v.bind(t) : v;
  },
});

export function changedBefore(storage: Storage, change: (e: Engine) => Promise<unknown>): Storage {
  const engine = storage.engine();
  let pending = true;
  const transaction = async (work: Parameters<Engine["transaction"]>[0]) => {
    if (pending) {
      pending = false;
      await change(engine);
    }
    return engine.transaction(work);
  };
  const changed = over(engine, "transaction", transaction);
  return over(storage, "engine", () => changed);
}

import { AsyncLocalStorage } from "node:async_hooks";
/**
 * PGLite engine — wraps `@electric-sql/pglite` with the pgvector + pg_trgm
 * extensions (the latter backs migration 033's `CREATE EXTENSION pg_trgm`,
 * used by the wikilink slug canonicalizer's `similarity()` scoring).
 *
 * Storage lives at a filesystem path (a directory). PGLite is single-process,
 * single-connection — concurrent memrain processes against the same path
 * are not supported. Per the spec, single-user / single-container is the
 * design point until swaps in real Postgres.
 */
import { PGlite } from "@electric-sql/pglite";
import { classifyPgliteError } from "./pglite-diagnose.ts";
import { acquireDataDirLock, type HeldLock } from "./pglite-lock.ts";
import { vector } from "@electric-sql/pglite/vector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import type { Engine, QueryResult, ServerNotice } from "./interface.ts";
import { assertCallerMemberEnabled, needsMemberCheck } from "../member-write-guard.ts";
import { cpSync, existsSync, statSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Test-only hook: MEMRAIN_TEST_PGLITE_TEMPLATE names an already-migrated data
 * directory, and a brand-new `dbPath` starts as a copy of it instead of
 * running every migration from an empty cluster. The sharded test runner sets
 * it; nothing in production does, and it must never go into `.env` or the
 * compose environment. Unset, this does nothing.
 */
function seedFromTestTemplate(dbPath: string): void {
  const template = process.env["MEMRAIN_TEST_PGLITE_TEMPLATE"];
  if (!template || dbPath.length === 0) return;
  if (dbPath.startsWith("memory://") || dbPath.startsWith("idb://")) return;
  if (resolve(template) === resolve(dbPath) || existsSync(dbPath)) return;
  if (!existsSync(template) || !statSync(template).isDirectory()) return;
  cpSync(template, dbPath, { recursive: true });
}

export interface PGliteEngineOptions {
  /** Filesystem path (directory) where PGLite persists. */
  dbPath: string;
}

export class PGliteEngine implements Engine {
  readonly kind = "pglite" as const;
  private db: PGlite;

  private readonly dbPath: string;
  private lock: HeldLock | null = null;

  constructor(opts: PGliteEngineOptions) {
    this.dbPath = opts.dbPath;
    seedFromTestTemplate(opts.dbPath);
    // Claim the directory BEFORE handing it to the driver. Two processes on one
    // PGLite directory corrupt it, and refusing the second is cheaper than
    // repairing what they do to each other.
    this.lock = acquireDataDirLock(opts.dbPath);
    try {
      this.db = new PGlite(opts.dbPath, { extensions: { vector, pg_trgm } });
    } catch (e) {
      this.lock.release();
      this.lock = null;
      throw e;
    }
  }

  /**
   * Open the directory, and say something useful when it will not open.
   *
   * The driver reports a refusal as whatever Emscripten threw — usually a bare
   * `Aborted()`. Passing that up verbatim was the entire diagnosis; the
   * original is kept, with a named cause and a next step in front of it.
   */
  async ready(): Promise<void> {
    try {
      await this.db.waitReady;
    } catch (e) {
      // The directory never opened, so nothing here owns it — give the lock
      // back rather than stranding it for the life of a process that catches
      // this and carries on.
      this.lock?.release();
      this.lock = null;
      const d = classifyPgliteError(e);
      const err = new Error(
        `pglite: cannot open ${this.dbPath} [${d.cause}] — ${d.message}. ${d.hint}`,
      );
      // Keep the original reachable for anyone who wants the raw failure.
      (err as Error & { cause?: unknown }).cause = e;
      throw err;
    }
  }

  async query<T = unknown>(
    sql: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> {
    // A member's write outside a transaction runs in one, for its member check.
    if (!this.inOpenTransaction() && needsMemberCheck(sql)) {
      return this.transaction((tx) => tx.query<T>(sql, params));
    }
    const r = await this.db.query<T>(sql, params);
    return { rows: r.rows };
  }

  async exec(sql: string, onNotice?: (notice: ServerNotice) => void): Promise<void> {
    await this.db.exec(sql, onNotice ? { onNotice } : undefined);
  }

  async close(): Promise<void> {
    await this.db.close();
    // Released only after the driver actually let go. Releasing in a `finally`
    // would hand the directory to another process while this one may still
    // hold it open — the lock would be advertising a guarantee it no longer
    // has. A close that throws keeps the lock, and the staleness check
    // recovers it when the process exits.
    this.lock?.release();
    this.lock = null;
  }

  /**
   * PGLite is ONE session. Two transactions started concurrently on it would
   * interleave their statements inside a single BEGIN, and the first COMMIT
   * would end both — so writes that each thought they were isolated trampled
   * one another (an append could be lost, a version number reused). Transactions
   * therefore run one at a time here; a transaction started from INSIDE another
   * joins it rather than waiting on itself. On Postgres each transaction has its
   * own pooled connection and none of this applies.
   */
  async transaction<T>(fn: (tx: Engine) => Promise<T>): Promise<T> {
    // Join only a transaction that is still open: a promise spawned inside one
    // and still running after it committed inherits the async context, and must
    // start its own transaction rather than run unguarded.
    if (this.inOpenTransaction()) return fn(this);
    const previous = this.txTail;
    let release!: () => void;
    this.txTail = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      const token = { open: true };
      return await this.inTransaction.run(token, async () => {
        await this.db.exec("BEGIN");
        try {
          await assertCallerMemberEnabled(this, { lock: true });
          const result = await fn(this);
          await this.db.exec("COMMIT");
          return result;
        } catch (e) {
          try {
            await this.db.exec("ROLLBACK");
          } catch {
            // ignore rollback errors — the original failure is what matters
          }
          throw e;
        } finally {
          token.open = false;
        }
      });
    } finally {
      release();
    }
  }

  inOpenTransaction(): boolean {
    return this.inTransaction.getStore()?.open === true;
  }

  private txTail: Promise<void> = Promise.resolve();
  private readonly inTransaction = new AsyncLocalStorage<{ open: boolean }>();

  /**
   * Escape hatch for code that genuinely needs the raw PGLite handle
   * (migrate-engine command, debug tools). Avoid in normal flow.
   */
  raw(): PGlite {
    return this.db;
  }
}

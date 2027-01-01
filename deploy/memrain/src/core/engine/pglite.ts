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
  /** How long an open transaction may send nothing before the work waiting for it gives up. Default STUCK_AFTER_MS. */
  stuckAfterMs?: number;
}

/** The same 15 s after which Postgres ends an idle transaction (engine/postgres.ts). */
const STUCK_AFTER_MS = 15_000;

/** An open transaction, as its own async context and the work waiting behind it see it. */
interface OpenTransaction {
  open: boolean;
  /** Its statements running now, and when the last one ended. */
  running: number;
  lastAt: number;
}

export class PGliteEngine implements Engine {
  readonly kind = "pglite" as const;
  private db: PGlite;

  private readonly dbPath: string;
  private readonly stuckAfterMs: number;
  private lock: HeldLock | null = null;

  constructor(opts: PGliteEngineOptions) {
    this.dbPath = opts.dbPath;
    this.stuckAfterMs = opts.stuckAfterMs ?? STUCK_AFTER_MS;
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
    const r = await this.send(() => this.db.query<T>(sql, params));
    return { rows: r.rows };
  }

  async exec(sql: string, onNotice?: (notice: ServerNotice) => void): Promise<void> {
    await this.send(() => this.db.exec(sql, onNotice ? { onNotice } : undefined));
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
   * one another (an append could be lost, a version number reused). A statement
   * from elsewhere would read what is not committed, and be undone by a rollback
   * that is not its own. So transactions and statements from outside them take
   * turns here; what is called from INSIDE a transaction joins it rather than
   * waiting on itself. On Postgres each transaction has its own pooled
   * connection and none of this applies.
   */
  async transaction<T>(fn: (tx: Engine) => Promise<T>): Promise<T> {
    // Join only a transaction that is still open: a promise spawned inside one
    // and still running after it committed inherits the async context, and must
    // start its own transaction rather than run unguarded.
    if (this.inOpenTransaction()) return fn(this);
    return this.inTurn(async () => {
      const token: OpenTransaction = { open: true, running: 0, lastAt: Date.now() };
      this.current = token;
      return await this.inTransaction.run(token, async () => {
        try {
          await this.send(() => this.db.exec("BEGIN"));
          await assertCallerMemberEnabled(this, { lock: true });
          const result = await fn(this);
          await this.send(() => this.db.exec("COMMIT"));
          return result;
        } catch (e) {
          try {
            await this.send(() => this.db.exec("ROLLBACK"));
          } catch {
            // ignore rollback errors — the original failure is what matters
          }
          throw e;
        } finally {
          token.open = false;
          this.current = null;
        }
      });
    });
  }

  /** A statement of the open transaction goes straight to the driver; any other waits for its turn. */
  private async send<T>(statement: () => Promise<T>): Promise<T> {
    const tx = this.inTransaction.getStore();
    if (!tx?.open) return this.inTurn(statement);
    tx.running++;
    try {
      return await statement();
    } finally {
      tx.running--;
      tx.lastAt = Date.now();
    }
  }

  /** Run `work` once everything that came before it has ended. */
  private async inTurn<T>(work: () => Promise<T>): Promise<T> {
    const before = this.lastTurn;
    let end!: () => void;
    this.lastTurn = new Promise<void>((resolve) => (end = resolve));
    const waits = this.turns++ > 0;
    const leave = () => {
      this.turns--;
      end();
    };
    if (waits) {
      try {
        await this.untilEnded(before);
      } catch (e) {
        // Given up, so never run; whoever came later still waits for those before.
        void before.then(leave);
        throw e;
      }
    }
    try {
      return await work();
    } finally {
      leave();
    }
  }

  /**
   * Wait for the turns before this one. A transaction that itself waits for
   * the work it holds up (a shared read somebody else began) would never end:
   * once it has sent nothing for `stuckAfterMs`, that work fails, which frees it.
   */
  private async untilEnded(before: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setInterval> | undefined;
    const stuck = new Promise<never>((_, reject) => {
      timer = setInterval(() => {
        const tx = this.current;
        if (!tx || tx.running > 0 || Date.now() - tx.lastAt < this.stuckAfterMs) return;
        reject(Object.assign(
          new Error(`pglite: waited for an open transaction that has sent nothing for ${Math.round(this.stuckAfterMs / 1000)} s; this statement was not run`),
          { code: "55P03" }, // lock_not_available, so callers treat it as a busy database
        ));
      }, Math.min(1000, this.stuckAfterMs));
    });
    try {
      await Promise.race([before, stuck]);
    } finally {
      clearInterval(timer);
    }
  }

  inOpenTransaction(): boolean {
    return this.inTransaction.getStore()?.open === true;
  }

  private lastTurn: Promise<void> = Promise.resolve();
  /** Turns not ended: the one running and those waiting. */
  private turns = 0;
  private current: OpenTransaction | null = null;
  private readonly inTransaction = new AsyncLocalStorage<OpenTransaction>();

  /**
   * Escape hatch for code that genuinely needs the raw PGLite handle
   * (migrate-engine command, debug tools). Avoid in normal flow.
   */
  raw(): PGlite {
    return this.db;
  }
}

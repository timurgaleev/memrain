/**
 * Postgres engine — wraps `postgres` (postgres-js) with TLS + pool.
 *
 * Activated when `database.type === "postgres"` in config. Connection
 * URL is read from the secret `<secrets_prefix>/memrain-postgres-url`
 * (mounted at runtime via fetch-secrets.sh) and exposed as MEMRAIN_POSTGRES_URL
 * env. RDS-managed Postgres assumed; pgvector + pg_trgm extensions must
 * be enabled at instance level (see terraform/rds.tf).
 *
 * ships the actual RDS provisioning + migrate-engine command;
 * this adapter exists earlier so the rest of the codebase can be written
 * once against the Engine interface.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import postgres, { type Sql, type TransactionSql } from "postgres";
import type { Engine, PoolerMode, QueryResult, ServerNotice } from "./interface.ts";
import { poolerMigrationRefused } from "./direct.ts";
import { assertCallerMemberEnabled, needsMemberCheck } from "../member-write-guard.ts";

export interface PostgresEngineOptions {
  /** Postgres connection URL. Should include `?sslmode=require` for RDS. */
  url: string;
  /** Pool size. Default 10 — fits a single memrain container. */
  max?: number;
  /** Per-statement timeout, ms. Default 30s. */
  statementTimeoutMs?: number;
  /** `application_name` shown in pg_stat_activity; postgres-js's default when unset. */
  applicationName?: string;
  /**
   * Role every session starts as, sent at connect: each pooled connection
   * acts as this role, and RESET ROLE returns to it.
   */
  role?: string;
  /**
   * `url` reaches the database through a transaction-mode pooler. No session
   * startup parameter but `application_name` is sent (the pooler passes none
   * through; the role carries the timeouts), and migrations and DDL go over
   * `directUrl` instead (core/engine/direct.ts).
   */
  pooler?: PoolerMode;
  /** The database itself, bypassing the pooler. Pooler mode only. */
  directUrl?: string;
  /** `false` turns postgres-js's named prepared statements off. Pooler mode only. */
  prepare?: boolean;
}

/** How the engine checks the server's TLS certificate (doctor `postgres-tls`). */
export type PgTlsMode = "disable" | "require" | "verify-full";

/**
 * The TLS mode a URL connects with. `MEMRAIN_PG_SSLMODE=verify-full` checks
 * the certificate chain against the CA bundle in `MEMRAIN_PG_SSL_ROOT_CERT`
 * (the system store when unset) and the host name; otherwise `require`
 * encrypts without checking, as always (an `sslmode` other than `disable` in
 * the URL never changed that, and still does not). `sslmode=disable` in the
 * URL keeps the connection plain, and stops the process when verify-full is
 * set, so an asked-for check never falls back to plaintext.
 */
export function pgTlsMode(url: string, env: NodeJS.ProcessEnv = process.env): PgTlsMode {
  const raw = env.MEMRAIN_PG_SSLMODE?.trim().toLowerCase();
  if (url.includes("sslmode=disable")) {
    if (raw === "verify-full") throw new Error("memrain: MEMRAIN_PG_SSLMODE=verify-full but the database URL says sslmode=disable; remove one of them");
    return "disable";
  }
  if (raw === "verify-full") return "verify-full";
  if (raw === undefined || raw === "" || raw === "require") return "require";
  throw new Error(`memrain: MEMRAIN_PG_SSLMODE must be unset, 'require' or 'verify-full', got '${env.MEMRAIN_PG_SSLMODE}'`);
}

/** The postgres-js `ssl` option for a URL; reads the CA bundle when verify-full names one. */
export function pgSslOption(url: string, env: NodeJS.ProcessEnv = process.env): false | "require" | { rejectUnauthorized: true; ca?: string } {
  const mode = pgTlsMode(url, env);
  if (mode === "disable") return false;
  if (mode === "require") return "require";
  const caFile = env.MEMRAIN_PG_SSL_ROOT_CERT?.trim();
  if (!caFile) return { rejectUnauthorized: true };
  let ca: string;
  try {
    ca = readFileSync(caFile, "utf8");
  } catch (err) {
    throw new Error(`memrain: MEMRAIN_PG_SSL_ROOT_CERT '${caFile}' could not be read (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) {
    throw new Error(`memrain: MEMRAIN_PG_SSL_ROOT_CERT '${caFile}' holds no PEM certificate`);
  }
  return { rejectUnauthorized: true, ca };
}

/**
 * postgres-js sends every timestamptz parameter through `new Date`, which drops
 * the microseconds: a value read as text and compared again never matched its
 * own row. Text that names its offset goes to the server as it is, as PGLite does.
 */
const TIMESTAMPTZ = 1184;
const HAS_OFFSET = /:\d{2}(?:\.\d+)?\s?(?:z|[+-]\d{2}(?::?\d{2}){0,2})$/i;
const exactTimestamptz = {
  to: TIMESTAMPTZ,
  from: [TIMESTAMPTZ],
  serialize: (x: string | number | Date): string => (typeof x === "string" && HAS_OFFSET.test(x) ? x : new Date(x).toISOString()),
  parse: (x: string): Date => new Date(x),
};

/** The options postgres-js receives for `opts`. */
export function buildPostgresOptions(opts: PostgresEngineOptions) {
  const max = opts.max ?? 10;
  const statementTimeout = opts.statementTimeoutMs ?? 30_000;
  const appName = opts.applicationName ? { application_name: opts.applicationName } : {};
  return {
    max,
    // RDS requires TLS; postgres-js infers `ssl: true` when the URL has
    // `sslmode=require`, but be explicit so it doesn't silently fall back
    // to plaintext when someone fat-fingers the URL. verify-full is opt-in.
    ssl: pgSslOption(opts.url),
    idle_timeout: 30,
    // Fail a connect in bounded time instead of hanging a request on a dead
    // endpoint.
    connect_timeout: 10,
    ...(opts.pooler && opts.prepare === false ? { prepare: false } : {}),
    connection: opts.pooler
      // A transaction-mode pooler refuses or drops session startup
      // parameters; the database role must carry both timeouts itself, and
      // doctor `db-connection-budget` checks they hold through the pool.
      ? appName
      : {
        // Each session inherits this; ensures a runaway query can't pin a
        // worker forever.
        statement_timeout: statementTimeout,
        // statement_timeout never fires between statements, so a transaction
        // left idle — its caller wedged mid-way — would keep its locks forever.
        // Page writes hold a per-slug advisory lock for their transaction, so
        // that would freeze every write to the slug. End such a session, well
        // before the writes waiting for it reach their own statement_timeout.
        idle_in_transaction_session_timeout: 15_000,
        // Postgres compiles a read it expects to be large, and a wrong guess
        // makes a read of a millisecond wait far longer for the compiler.
        jit: "off",
        ...appName,
        ...(opts.role ? { role: opts.role } : {}),
      },
    // Suppress the default debug logger: only a statement that asks hears its
    // notices (PostgresEngine.exec).
    onnotice: () => {},
  };
}

export class PostgresEngine implements Engine {
  readonly kind = "postgres" as const;
  readonly pooler?: PoolerMode;
  private sql: Sql;
  private readonly opts: PostgresEngineOptions;

  constructor(opts: PostgresEngineOptions) {
    if (opts.pooler && opts.role) {
      throw new Error(
        "postgres engine: a login role needs its own session, which a transaction pooler does not keep; connect directly",
      );
    }
    this.opts = opts;
    if (opts.pooler) this.pooler = opts.pooler;
    this.sql = postgres(opts.url, { ...buildPostgresOptions(opts), types: { timestamptz: exactTimestamptz }, onnotice: (n) => this.onNotice?.(n) });
  }

  /** postgres-js takes one notice handler for the whole pool, so a statement that listens sets it while it runs. */
  private onNotice: ((notice: ServerNotice) => void) | undefined;

  private async hearing(onNotice: ((notice: ServerNotice) => void) | undefined, run: () => Promise<unknown>): Promise<void> {
    if (!onNotice) {
      await run();
      return;
    }
    this.onNotice = onNotice;
    try {
      await run();
    } finally {
      this.onNotice = undefined;
    }
  }

  /** The options handed to postgres-js. */
  options(): ReturnType<typeof buildPostgresOptions> {
    return buildPostgresOptions(this.opts);
  }

  /**
   * A one-connection engine on the database itself, for migrations and DDL.
   * Refuses (`pooler_migration_refused`) when this pooled engine has no direct
   * URL. The caller closes it.
   */
  openDirect(): Engine {
    if (!this.opts.directUrl) throw poolerMigrationRefused();
    return new PostgresEngine({
      url: this.opts.directUrl,
      max: 1,
      ...(this.opts.statementTimeoutMs !== undefined ? { statementTimeoutMs: this.opts.statementTimeoutMs } : {}),
      ...(this.opts.applicationName ? { applicationName: this.opts.applicationName } : {}),
    });
  }

  async ready(): Promise<void> {
    // postgres-js connects lazily on the first query. Force a no-op round
    // trip so transient DNS / TLS failures surface at startup, not first use.
    await this.sql`SELECT 1`;
  }

  async query<T = unknown>(
    sql: string,
    params: unknown[] = [],
  ): Promise<QueryResult<T>> {
    // `unsafe` accepts a parameterised string with $1 / $2 placeholders, the
    // same shape PGLite uses. The result is array-like with a `count`
    // field — we copy the rows out so the caller sees a plain `{ rows }`.
    // A member's write outside a transaction runs in one, for its member check.
    if (needsMemberCheck(sql)) return this.transaction((tx) => tx.query<T>(sql, params));
    const r = await this.sql.unsafe<T[]>(sql, params as never[]);
    return { rows: Array.from(r) as T[] };
  }

  async exec(sql: string, onNotice?: (notice: ServerNotice) => void): Promise<void> {
    // `simple()` switches the protocol to "simple query" so multi-statement
    // SQL (BEGIN; ...; COMMIT) executes as one round trip — that matches
    // PGLite's `exec()` semantics.
    await this.hearing(onNotice, () => this.sql.unsafe(sql).simple());
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 });
  }

  async transaction<T>(fn: (tx: Engine) => Promise<T>): Promise<T> {
    // postgres-js refuses inline BEGIN/COMMIT via exec() with
    // `UNSAFE_TRANSACTION`. Its sql.begin() is the supported path.
    // We wrap the inner sub-sql in an Engine façade so callers can
    // use the same shape across both adapters.
    const token = { open: true };
    const handle = (sql: TransactionSql): Engine => ({
      kind: "postgres",
      root: this,
      async ready() {
        /* noop — already inside an open transaction */
      },
      async query<U = unknown>(
        text: string,
        params: unknown[] = [],
      ): Promise<QueryResult<U>> {
        const r = await sql.unsafe<U[]>(text, params as never[]);
        return { rows: Array.from(r) as U[] };
      },
      exec: async (text: string, onNotice?: (notice: ServerNotice) => void): Promise<void> => {
        await this.hearing(onNotice, () => sql.unsafe(text).simple());
      },
      async close() {
        /* noop — outer .end() owns the connection */
      },
      // A savepoint: the inner work is undone alone when it fails, and with the outer when that does.
      transaction: async <T2>(inner: (e: Engine) => Promise<T2>): Promise<T2> =>
        (await sql.savepoint((nested) => inner(handle(nested)))) as T2,
    });
    return this.inTransaction.run(token, () => this.sql.begin(async (sql) => {
      const tx = handle(sql);
      await assertCallerMemberEnabled(tx, { lock: true });
      return fn(tx);
    }).finally(() => { token.open = false; }) as Promise<T>);
  }

  inOpenTransaction(): boolean {
    return this.inTransaction.getStore()?.open === true;
  }

  private readonly inTransaction = new AsyncLocalStorage<{ open: boolean }>();

  /** Escape hatch — used by phase-10 migrate-engine. */
  rawSql(): Sql {
    return this.sql;
  }
}

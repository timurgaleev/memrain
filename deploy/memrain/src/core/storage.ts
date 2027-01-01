/**
 * Storage — engine-agnostic façade over the persistence layer.
 *
 * Engines (PGLite, Postgres) live in `core/engine/`. This class adds
 * lifecycle bookkeeping (init = wait-ready + run-migrations) and a couple
 * of convenience read-only queries (stats) on top of the Engine surface.
 *
 * Callers that need to issue arbitrary SQL go through `engine()` — the
 * Engine has the same `query` / `exec` / `close` shape regardless of the
 * underlying driver.
 */
import { runMigrations, type MigrationResult } from "./migrate.ts";
import type { Engine } from "./engine/interface.ts";
import { makeEngine } from "./engine/factory.ts";
import { directEngineFor } from "./engine/direct.ts";
import { forgetEmbeddingVectorType } from "./embedding-column.ts";
import type { Config } from "./config.ts";
import { applyRuntimeEnvOverlay } from "./runtime-config.ts";
import { applyFreshInstallDefaults } from "./fresh-install.ts";
import { nightNeedsNoUpdate } from "./night-at-update.ts";
import { setSpendLedgerEngine } from "./budget.ts";
import { assertNotWrapped } from "./startup-guard.ts";
import { loadSecretMarkerKey } from "./secret-marker-key.ts";
import { backfillPrivateOrigins, privateOriginsPending } from "./owner-only.ts";
import { resolveQuiescence } from "./quiescence.ts";

export interface StorageStats {
  documents: number;
  chunks: number;
  embeddings: number;
}

export class Storage {
  private _engine: Engine;
  private _config: Config | null;
  private _marksPending = false;

  constructor(engineOrConfig: Engine | Config | { dbPath: string }) {
    // Before an engine is made: a PGLite engine opens its directory on construction.
    assertNotWrapped();
    if (isEngine(engineOrConfig)) {
      this._engine = engineOrConfig;
      this._config = null;
    } else if ("database" in engineOrConfig) {
      this._engine = makeEngine(engineOrConfig);
      this._config = engineOrConfig;
    } else {
      // Legacy `{ dbPath }` shape — kept so existing tests / callers don't
      // need to know about the engine factory. PGLite-only, at a path the
      // caller chose, so it is a scratch database and never the brain.
      const cfg: Config = {
        database: { type: "pglite", path: engineOrConfig.dbPath },
        embedding: {
          provider: "bedrock-titan",
          model: "amazon.titan-embed-text-v2:0",
          region: "eu-west-1",
        },
        storage: {},
      };
      this._engine = makeEngine(cfg, { scratch: true });
      this._config = cfg;
    }
  }

  /**
   * Active runtime config, or null if Storage was constructed from a
   * raw Engine handle (tests). Optional fields like `evalCapture`
   * read off this directly.
   */
  config(): Config | null {
    return this._config;
  }

  /**
   * `beforeOverlay` runs after the migrations and before the stored settings
   * are applied; what it returns is passed to the overlay (serve's safe boot,
   * core/settings-boot.ts). `freshInstallDefaults` (serve and init only)
   * writes the new-install settings when the migrations found an empty
   * database (core/fresh-install.ts), before the overlay reads them.
   * `scratch`: a throwaway database of an eval or bench. What the run spends
   * still counts in the real brain, so it never becomes the spend ledger.
   */
  async init(opts: {
    beforeOverlay?: (engine: Engine) => Promise<{ rows?: readonly { key: string; value: string }[] }>;
    freshInstallDefaults?: boolean;
    scratch?: boolean;
  } = {}): Promise<MigrationResult> {
    assertNotWrapped();
    // Behind a transaction pooler migrations go over the direct URL; without
    // one this throws pooler_migration_refused before any SQL is sent.
    const direct = directEngineFor(this._engine);
    let result: MigrationResult;
    try {
      await this._engine.ready();
      result = await runMigrations(direct.engine);
    } finally {
      await direct.close();
    }
    // Before anything here can write: the secret scanner is synchronous and refuses to redact without it.
    await loadSecretMarkerKey(this._engine);
    // Behind a pooler the migrations ran on another engine object.
    if (result.applied.length > 0) forgetEmbeddingVectorType(this._engine);
    if (result.fresh) await nightNeedsNoUpdate(this._engine);
    if (result.fresh && opts.freshInstallDefaults) {
      const set = await applyFreshInstallDefaults(this._engine);
      if (set.settings.length + set.daemons.length > 0) {
        console.log(`[memrain] new install: turned on ${[...set.settings, ...set.daemons].join(", ")} (see All settings, Change history in the admin panel)`);
      }
    } else if (result.fresh && !opts.scratch) {
      console.error("[memrain] new database set up by a command other than serve or init: the new-install defaults were not written");
    }
    // DB-plane knob overlay (`memrain config set`, migration 088): stored
    // MEMRAIN_* keys fill env gaps the container did not set. Fail-open, env
    // wins, MEMRAIN_NO_DB_CONFIG=1 skips. See core/runtime-config.ts.
    await applyRuntimeEnvOverlay(this._engine, opts.beforeOverlay ? await opts.beforeOverlay(this._engine) : {});
    // A server in maintenance writes nothing by itself: the next normal start does it, and until then
    // the server answers no request but /health (http/server.ts) where a page waits for its mark.
    if (resolveQuiescence().maintenance) this._marksPending = await privateOriginsPending(this._engine);
    else await backfillPrivateOrigins(this._engine);
    // Give the spend chokepoint somewhere to write. Without this every paid
    // Bedrock call still routes through `trackedInvoke`, computes its cost, and
    // then drops it — the accounting would be a silent no-op on the live host,
    // which is the exact shape of defect the ledger exists to end. Same lazy
    // wiring the search telemetry writer uses.
    if (!opts.scratch) setSpendLedgerEngine(this._engine);
    return result;
  }

  /** True in maintenance while a page that must be closed is not marked so yet (core/owner-only.ts). */
  marksPending(): boolean {
    return this._marksPending;
  }

  /** Engine surface — issue arbitrary SQL via .query / .exec. */
  engine(): Engine {
    return this._engine;
  }

  /**
   * Back-compat: legacy callers used `storage.raw()` to get the underlying
   * PGLite handle. The Engine has the same `query` / `exec` shape so we
   * can return it directly. Adapters that genuinely need a raw client
   * (migrate-engine, debug) cast and import from `engine/{pglite,postgres}.ts`.
   */
  raw(): Engine {
    return this._engine;
  }

  /** Every row of `pages`, soft-deleted ones included. */
  async pageCount(): Promise<number> {
    const r = await this._engine.query<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM pages",
    );
    return r.rows[0]?.c ?? 0;
  }

  /** Pages that are not soft-deleted. */
  async livePageCount(): Promise<number> {
    const r = await this._engine.query<{ c: number }>(
      // scope: operator-only the count a deploy compares, read by the status command
      "SELECT COUNT(*)::int AS c FROM pages WHERE deleted_at IS NULL",
    );
    return r.rows[0]?.c ?? 0;
  }

  /** OAuth clients that are not soft-deleted. */
  async liveOauthClientCount(): Promise<number> {
    const r = await this._engine.query<{ c: number }>(
      "SELECT COUNT(*)::int AS c FROM oauth_clients WHERE deleted_at IS NULL",
    );
    return r.rows[0]?.c ?? 0;
  }

  async stats(): Promise<StorageStats> {
    const [docs, chs, embs] = await Promise.all([
      this._engine.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM documents",
      ),
      this._engine.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM chunks",
      ),
      this._engine.query<{ c: number }>(
        "SELECT COUNT(*)::int AS c FROM embeddings",
      ),
    ]);
    return {
      documents: docs.rows[0]?.c ?? 0,
      chunks: chs.rows[0]?.c ?? 0,
      embeddings: embs.rows[0]?.c ?? 0,
    };
  }

  async close(): Promise<void> {
    await this._engine.close();
  }
}

function isEngine(x: unknown): x is Engine {
  return (
    typeof x === "object" &&
    x !== null &&
    "kind" in x &&
    "query" in x &&
    "exec" in x &&
    "ready" in x &&
    "transaction" in x
  );
}

/** A storage whose writers join the open transaction `tx`, so several pages commit together or not at all. */
export function storageWithin(tx: Engine): Storage {
  const joined: Engine = Object.create(tx, { transaction: { value: <T>(fn: (e: Engine) => Promise<T>): Promise<T> => fn(joined) } });
  return new Storage(joined);
}

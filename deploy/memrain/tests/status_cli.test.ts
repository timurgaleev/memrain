/**
 * `memrain status` — one-shot snapshot. Runs against a fresh PGLite + temp
 * config; asserts the bundled stats/health/cache shape.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runStatus } from "../src/commands/status.ts";
import { VERSION } from "../src/version.ts";
import packageJson from "../package.json" with { type: "json" };

const tmp = mkdtempSync(join(tmpdir(), "memrain-status-test-"));
const cfgDir = join(tmp, ".memex");
const cfgPath = join(cfgDir, "config.json");

beforeAll(() => {
  mkdirSync(cfgDir, { recursive: true });
  writeFileSync(
    cfgPath,
    JSON.stringify({
      database: { type: "pglite", path: join(cfgDir, "brain.pglite") },
      embedding: {
        provider: "bedrock-titan",
        model: "amazon.titan-embed-text-v2:0",
        region: "eu-west-1",
      },
      storage: {},
    }),
  );
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("memrain status", () => {
  it("bundles stats + health + cache into one snapshot", async () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    try {
      await runStatus({ configPath: cfgPath });
    } finally {
      console.log = orig;
    }
    const parsed = JSON.parse(lines.join("\n")) as {
      ok: boolean;
      version: string;
      stats: { documents: number; chunks: number; embeddings: number };
      health: { embed_coverage_pct: number; queue_depth: number; failed_jobs_24h: number };
      cache: { total: number; fresh: number; stale: number };
      worker: { holder: string; stale: boolean } | null;
    };
    expect(parsed.ok).toBe(true);
    // The BUILD stamp, not package.json — pinned at 0.1.0, so the old
    // `\d+.\d+.\d+` assertion held on a constant that could never change.
    expect(parsed.version).toBe(VERSION);
    expect(parsed.version).not.toBe(packageJson.version);
    // Fresh brain: empty everywhere; coverage defaults to 1.0 (nothing to embed).
    expect(parsed.stats.documents).toBe(0);
    expect(parsed.health.embed_coverage_pct).toBe(1);
    expect(parsed.health.failed_jobs_24h).toBe(0);
    expect(parsed.cache.total).toBe(0);
    // No worker has acquired the lock on a fresh brain.
    expect(parsed.worker).toBeNull();
  });

  // Value: protects=deploy gates on a large brain; fails_when=--fast still runs the full-chunk health scan that hit the
  // statement timeout on prod (2026-12-21), or drops the stats.pages / oauth fields deploy.sh reads.
  it("--fast skips the health scan but keeps what the deploy gate reads", async () => {
    const lines: string[] = [];
    const orig = console.log;
    console.log = (...a: unknown[]) => lines.push(a.map(String).join(" "));
    try {
      await runStatus({ configPath: cfgPath, fast: true });
    } finally {
      console.log = orig;
    }
    const parsed = JSON.parse(lines.join("\n")) as { stats: { pages: number; live_pages: number }; health: unknown; oauth_self_issued?: unknown };
    expect(parsed.health).toBeNull();
    expect(parsed.stats.pages).toBe(0);
    expect(parsed.stats.live_pages).toBe(0);
    expect("oauth_self_issued" in parsed).toBe(true);
  });
});

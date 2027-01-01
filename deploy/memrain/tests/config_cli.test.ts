/**
 * `memrain config show|get|set|unset|effective` — the CLI wrapper over
 * runtime_config: key-alphabet gate, redacted show, --pattern bulk unset,
 * writes through the audited write path, and the effective view.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runConfig } from "../src/commands/config.ts";
import { loadConfig } from "../src/core/config.ts";
import { Storage } from "../src/core/storage.ts";
import { restoreEnvAfterAll } from "./helpers/restore-env.ts";

restoreEnvAfterAll();

const tmp = mkdtempSync(join(tmpdir(), "memrain-config-cli-"));
const cfgDir = join(tmp, ".memex");
const cfgPath = join(cfgDir, "config.json");

function capture(): { out: string[]; err: string[]; restore: () => void } {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => out.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => err.push(a.map(String).join(" "));
  return {
    out,
    err,
    restore: () => {
      console.log = origLog;
      console.error = origErr;
    },
  };
}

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
  // The Storage.init overlay may have projected the stored keys onto this
  // process's env — scrub so later test files never see them.
  for (const k of ["SEARCH_MODE", "INTERNAL_TOKEN", "WORKER_DRAIN_MS", "GRAPH_SIGNALS", "DEEP_SYNTH", "OWNER_ENTITY"]) {
    delete process.env["MEMEX_" + k];
    delete process.env[`MEMRAIN_${k}`];
  }
});

describe("memrain config CLI", () => {
  it("set + get round-trips a MEMRAIN_* key", async () => {
    const c1 = capture();
    let code: number;
    try {
      code = await runConfig({
        sub: "set",
        key: "MEMRAIN_SEARCH_MODE",
        value: "balanced",
        configPath: cfgPath,
      });
    } finally {
      c1.restore();
    }
    expect(code).toBe(0);
    const c2 = capture();
    try {
      code = await runConfig({ sub: "get", key: "MEMRAIN_SEARCH_MODE", configPath: cfgPath });
    } finally {
      c2.restore();
    }
    expect(code).toBe(0);
    expect(c2.out.join("")).toBe("balanced");
  });

  it("rejects a non-MEMEX key without --force", async () => {
    const c = capture();
    let code: number;
    try {
      code = await runConfig({
        sub: "set",
        key: "PATH",
        value: "/evil",
        configPath: cfgPath,
      });
    } finally {
      c.restore();
    }
    expect(code).toBe(2);
    expect(c.err.join("\n")).toContain("knob alphabet");
  });

  it("show redacts sensitive values", async () => {
    const c1 = capture();
    try {
      await runConfig({
        sub: "set",
        key: "MEMRAIN_INTERNAL_TOKEN",
        value: "supersecret",
        configPath: cfgPath,
      });
    } finally {
      c1.restore();
    }
    // The set confirmation itself must not echo the secret.
    expect(c1.out.join("\n")).not.toContain("supersecret");
    const c2 = capture();
    try {
      await runConfig({ sub: "show", configPath: cfgPath });
    } finally {
      c2.restore();
    }
    const shown = JSON.parse(c2.out.join("\n"));
    const row = shown.entries.find((e: { key: string }) => e.key === "MEMRAIN_INTERNAL_TOKEN");
    expect(row.value).toBe("***");
  });

  it("rejects typos, canonicalizes flags, and refuses a key the environment sets (exit 3)", async () => {
    const c = capture();
    const previous = process.env.MEMRAIN_GRAPH_SIGNALS;
    process.env.MEMRAIN_GRAPH_SIGNALS = "0";
    try {
      expect(await runConfig({ sub: "set", key: "MEMRAIN_GRAPH_SIGNAL", value: "true", configPath: cfgPath })).toBe(2);
      expect(c.err.join("\n")).toContain("did you mean MEMRAIN_GRAPH_SIGNALS");
      expect(await runConfig({ sub: "set", key: "MEMRAIN_GRAPH_SIGNALS", value: "true", configPath: cfgPath })).toBe(3);
      expect(c.err.join("\n")).toContain("environment");
      delete process.env.MEMRAIN_GRAPH_SIGNALS;
      expect(await runConfig({ sub: "set", key: "MEMRAIN_GRAPH_SIGNALS", value: "true", configPath: cfgPath })).toBe(0);
      expect(c.out.join("\n")).toContain("MEMRAIN_GRAPH_SIGNALS = 1");
      expect(c.err.join("\n")).toContain("restart");
      expect(await runConfig({ sub: "set", key: "MEMRAIN_GRAPH_SIGNALS", value: "perhaps", force: true, configPath: cfgPath })).toBe(2);
      expect(await runConfig({ sub: "set", key: "MEMRAIN_PG_POOL_MAX", value: "2.5", configPath: cfgPath })).toBe(2);
      expect(await runConfig({ sub: "set", key: "MEMRAIN_FUTURE_KNOB", value: "custom", force: true, configPath: cfgPath })).toBe(0);
      await runConfig({ sub: "show", configPath: cfgPath });
      const rows = JSON.parse(c.out.at(-1)!).entries;
      expect(rows.find((r: { key: string }) => r.key === "MEMRAIN_GRAPH_SIGNAL")).toBeUndefined();
      expect(rows.find((r: { key: string }) => r.key === "MEMRAIN_GRAPH_SIGNALS").value).toBe("1");
    } finally {
      c.restore();
      if (previous === undefined) delete process.env.MEMRAIN_GRAPH_SIGNALS;
      else process.env.MEMRAIN_GRAPH_SIGNALS = previous;
      delete process.env.MEMRAIN_FUTURE_KNOB;
    }
  });

  // Value: protects=a CLI write is audited like an admin one and `effective` names each origin;
  // fails_when=the CLI bypasses writeSettings or effective leaks a secret; why_new=config set wrote
  // no audit and nothing listed effective values; seam=none
  it("set and unset leave settings_audit rows with via=cli and the operator's name", async () => {
    const c = capture();
    const prevOp = process.env.MEMRAIN_OPERATOR;
    process.env.MEMRAIN_OPERATOR = "ops-bob";
    try {
      expect(await runConfig({ sub: "set", key: "MEMRAIN_WORKER_DRAIN_MS", value: "9000", configPath: cfgPath })).toBe(0);
      expect(await runConfig({ sub: "unset", key: "MEMRAIN_WORKER_DRAIN_MS", configPath: cfgPath })).toBe(0);
    } finally {
      c.restore();
      if (prevOp === undefined) delete process.env.MEMRAIN_OPERATOR;
      else process.env.MEMRAIN_OPERATOR = prevOp;
    }
    const s = new Storage(loadConfig(cfgPath));
    await s.init();
    try {
      const r = await s.engine().query<{ action: string; via: string; actor: string; old_redacted: string | null; new_redacted: string | null }>(
        `SELECT action, via, actor, old_redacted, new_redacted FROM settings_audit WHERE key = 'MEMRAIN_WORKER_DRAIN_MS' ORDER BY id`,
      );
      expect(r.rows).toEqual([
        { action: "set", via: "cli", actor: "ops-bob", old_redacted: null, new_redacted: "9000" },
        { action: "unset", via: "cli", actor: "ops-bob", old_redacted: "9000", new_redacted: null },
      ]);
    } finally {
      await s.close();
    }
  });

  it("effective --json lists every setting with its origin and never a secret's value", async () => {
    const prev = { bearer: process.env.MEMRAIN_PUBLIC_BEARER, rerank: process.env.MEMRAIN_RERANK };
    process.env.MEMRAIN_PUBLIC_BEARER = "S3NTINEL-CLI";
    process.env.MEMRAIN_RERANK = "";
    const c = capture();
    let code: number;
    try {
      code = await runConfig({ sub: "effective", json: true, configPath: cfgPath });
    } finally {
      c.restore();
      for (const [k, v] of [["MEMRAIN_PUBLIC_BEARER", prev.bearer], ["MEMRAIN_RERANK", prev.rerank]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    expect(code).toBe(0);
    const text = c.out.join("\n");
    expect(text).not.toContain("S3NTINEL");
    const parsed = JSON.parse(text) as { settings: Array<{ key: string; origin: string; set?: boolean }> };
    expect(parsed.settings.find((x) => x.key === "MEMRAIN_RERANK")?.origin).toBe("env_empty");
    expect(parsed.settings.find((x) => x.key === "MEMRAIN_PUBLIC_BEARER")?.set).toBe(true);
  });

  it("import-env: a dry run writes nothing and previews the cutover; --apply imports; a rerun is a no-op", async () => {
    const keys = ["MEMRAIN_DEEP_SYNTH", "MEMRAIN_OWNER_ENTITY", "MEMRAIN_PUBLIC_BEARER"] as const;
    const prev = keys.map((k) => process.env[k]);
    process.env.MEMRAIN_DEEP_SYNTH = "1";
    process.env.MEMRAIN_OWNER_ENTITY = "";
    process.env.MEMRAIN_PUBLIC_BEARER = "S3NTINEL-IMPORT";
    const run = async (opts: Partial<Parameters<typeof runConfig>[0]>) => {
      const c = capture();
      try {
        const code = await runConfig({ sub: "import-env", configPath: cfgPath, ...opts });
        return { code, json: JSON.parse(c.out.join("\n")), text: c.out.join("\n") };
      } finally {
        c.restore();
      }
    };
    const stored = async () => {
      const s = new Storage(loadConfig(cfgPath));
      await s.init();
      try {
        const r = await s.engine().query<{ key: string; value: string }>(
          `SELECT key, value FROM runtime_config WHERE key IN ('MEMRAIN_DEEP_SYNTH', 'MEMRAIN_OWNER_ENTITY', 'MEMRAIN_PUBLIC_BEARER')`);
        return r.rows;
      } finally {
        await s.close();
      }
    };
    try {
      const dry = await run({ apply: false, unpin: ["MEMRAIN_DEEP_SYNTH", "MEMRAIN_OWNER_ENTITY"] });
      expect(dry.code).toBe(0);
      expect(dry.json.applied).toBe(false);
      expect(dry.json.imported).toContainEqual({ key: "MEMRAIN_DEEP_SYNTH", value: "1" });
      expect(dry.json.cutover).toEqual({ unpinned: 2, changes: [] });
      expect(dry.text).not.toContain("S3NTINEL");
      expect(await stored()).toEqual([]);

      const applied = await run({ apply: true });
      expect(applied.code).toBe(0);
      expect(applied.json.applied).toBe(true);
      expect(await stored()).toEqual([{ key: "MEMRAIN_DEEP_SYNTH", value: "1" }]);

      const again = await run({ apply: true });
      expect(again.code).toBe(0);
      expect(again.json.imported).toEqual([]);
      expect(again.json.skippedEqual).toContain("MEMRAIN_DEEP_SYNTH");
    } finally {
      keys.forEach((k, i) => (prev[i] === undefined ? delete process.env[k] : (process.env[k] = prev[i])));
    }
  });

  it("import-env --unpin refuses a key that is not a behaviour setting (exit 2), writing nothing", async () => {
    const c = capture();
    let code: number;
    try {
      code = await runConfig({ sub: "import-env", apply: true, unpin: ["MEMRAIN_ADMIN_BOOTSTRAP"], configPath: cfgPath });
    } finally {
      c.restore();
    }
    expect(code).toBe(2);
    expect(c.err.join("\n")).toContain("MEMRAIN_ADMIN_BOOTSTRAP");
  });

  it("import-env --unpin with no key refuses (exit 2) instead of passing an empty check", async () => {
    const c = capture();
    let code: number;
    try {
      code = await runConfig({ sub: "import-env", apply: false, unpin: [], configPath: cfgPath });
    } finally {
      c.restore();
    }
    expect(code).toBe(2);
  });

  it("import-env --apply --overwrite --unpin previews against the rows the import left", async () => {
    const prev = process.env.MEMRAIN_OWNER_ENTITY;
    const run = async (value: string) => {
      process.env.MEMRAIN_OWNER_ENTITY = value;
      const c = capture();
      try {
        const code = await runConfig({ sub: "import-env", apply: true, overwrite: true, unpin: ["MEMRAIN_OWNER_ENTITY"], configPath: cfgPath });
        return { code, changes: JSON.parse(c.out.join("\n")).cutover.changes };
      } finally {
        c.restore();
      }
    };
    try {
      await run("alice");
      // The stored "alice" is replaced by "bob": the preview must not report the old row.
      expect(await run("bob")).toEqual({ code: 0, changes: [] });
    } finally {
      if (prev === undefined) delete process.env.MEMRAIN_OWNER_ENTITY;
      else process.env.MEMRAIN_OWNER_ENTITY = prev;
    }
  });

  it("import-env --unpin exits 1 and names a key whose value the cutover would change", async () => {
    const prev = process.env.MEMRAIN_DEEP_SYNTH;
    // Pinned empty, but a stored row (written above) sits behind the pin.
    process.env.MEMRAIN_DEEP_SYNTH = "";
    const c = capture();
    let code: number;
    try {
      code = await runConfig({ sub: "import-env", apply: false, unpin: ["MEMRAIN_DEEP_SYNTH"], configPath: cfgPath });
    } finally {
      c.restore();
      if (prev === undefined) delete process.env.MEMRAIN_DEEP_SYNTH;
      else process.env.MEMRAIN_DEEP_SYNTH = prev;
    }
    expect(code).toBe(1);
    expect(JSON.parse(c.out.join("\n")).cutover.changes).toEqual([
      { key: "MEMRAIN_DEEP_SYNTH", now: null, nowFrom: "default", after: "1", afterFrom: "db" },
    ]);
  });

  it("import-env --unpin previews without the import when a conflict refuses it", async () => {
    const keys = ["MEMRAIN_OWNER_ENTITY", "MEMRAIN_THINK"] as const;
    const prev = keys.map((k) => process.env[k]);
    // The stored OWNER_ENTITY ("bob", above) conflicts, so nothing is imported and THINK's pin has no row to fall back on.
    process.env.MEMRAIN_OWNER_ENTITY = "carol";
    process.env.MEMRAIN_THINK = "1";
    const c = capture();
    let code: number;
    try {
      code = await runConfig({ sub: "import-env", apply: false, unpin: ["MEMRAIN_THINK"], configPath: cfgPath });
    } finally {
      c.restore();
      keys.forEach((k, i) => (prev[i] === undefined ? delete process.env[k] : (process.env[k] = prev[i])));
    }
    expect(code).toBe(1);
    const json = JSON.parse(c.out.join("\n"));
    expect(json.conflicts).toContain("MEMRAIN_OWNER_ENTITY");
    expect(json.cutover.changes).toEqual([
      { key: "MEMRAIN_THINK", now: "1", nowFrom: "env", after: null, afterFrom: "default" },
    ]);
  });

  it("unset --pattern bulk-deletes by prefix; get on a gone key exits 1", async () => {
    const c1 = capture();
    let code: number;
    try {
      code = await runConfig({ sub: "unset", pattern: "MEMEX_", configPath: cfgPath });
    } finally {
      c1.restore();
    }
    expect(code).toBe(0);
    const deleted = JSON.parse(c1.out.join("\n"));
    expect(deleted.deleted).toBeGreaterThanOrEqual(2);
    const c2 = capture();
    try {
      code = await runConfig({ sub: "get", key: "MEMRAIN_SEARCH_MODE", configPath: cfgPath });
    } finally {
      c2.restore();
    }
    expect(code).toBe(1);
  });
});

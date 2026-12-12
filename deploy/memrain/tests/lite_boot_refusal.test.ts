/**
 * Lite refuses to start in an environment meant for a hosted, multi-tenant
 * deployment. It carries none of the gates such a deployment relies on (tenant
 * admission, a page limit inside the page write, an outside spend hold), so
 * running under MEMRAIN_TENANT_ID or MEMRAIN_CONTROL_URL would serve with all
 * of them open. Every entry point refuses instead: the CLI, Storage, the HTTP
 * server and `serve`.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNotWrapped } from "../src/core/startup-guard.ts";
import { runServe } from "../src/commands/serve.ts";
import { isEnvOnlyKey, isNeverStoredKey } from "../src/core/runtime-config.ts";
import { startServer } from "../src/http/server.ts";
import { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);

const WRAPPED: readonly Record<string, string>[] = [{ MEMRAIN_TENANT_ID: "acme" }, { MEMRAIN_CONTROL_URL: "postgres://control.invalid/x" }];

async function underEnv(env: Readonly<Record<string, string>>, fn: () => Promise<void>): Promise<void> {
  const prior = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(prior)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("lite boot refusal", () => {
  // Value: protects=a hosted deployment's env never boots Lite with its gates open;
  // fails_when=either marker is ignored, or a blank one refuses; why_new=the hosting gates were removed; seam=none
  it("refuses either hosted-only variable and ignores blank ones", () => {
    for (const env of WRAPPED) expect(() => assertNotWrapped(env)).toThrow(/refusing to start/);
    expect(() => assertNotWrapped({ MEMRAIN_TENANT_ID: "  ", MEMRAIN_CONTROL_URL: "" })).not.toThrow();
    expect(() => assertNotWrapped({})).not.toThrow();
  });

  // Value: protects=every CLI command refuses, not only serve; fails_when=the CLI entry drops the guard;
  // why_new=same; seam=none
  it("the CLI refuses any command", () => {
    for (const env of WRAPPED) {
      const child = Bun.spawnSync([process.execPath, "src/cli.ts", "status"], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, ...env },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(child.exitCode).not.toBe(0);
      expect(new TextDecoder().decode(child.stderr) + new TextDecoder().decode(child.stdout)).toContain("refusing to start");
    }
  });

  // Value: protects=no caller opens a brain's storage, PGLite included, and nothing touches the disk;
  // fails_when=the Storage constructor or init drops the guard; why_new=same; seam=none
  it("Storage refuses before touching the database, and a storage made earlier refuses to initialise", async () => {
    for (const env of WRAPPED) {
      const dir = mkdtempSync(join(tmpdir(), "memrain-boot-refusal-"));
      try {
        await underEnv(env, async () => {
          expect(() => new Storage({ dbPath: join(dir, "db") })).toThrow(/refusing to start/);
        });
        expect(readdirSync(dir)).toEqual([]);
        const storage = new Storage({ dbPath: join(dir, "db") });
        try {
          await underEnv(env, async () => {
            await expect(storage.init()).rejects.toThrow(/refusing to start/);
          });
        } finally {
          await storage.close();
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  // Value: protects=an embedder that starts the HTTP server directly is refused too;
  // fails_when=startServer drops the guard; why_new=it is exported and bypasses serve; seam=none
  it("startServer refuses", async () => {
    for (const env of WRAPPED) {
      await underEnv(env, async () => {
        expect(() => startServer({ host: "127.0.0.1", port: 0 } as never)).toThrow(/refusing to start/);
      });
    }
  });

  // Value: protects=serve refuses before it opens anything; fails_when=runServe drops the guard; why_new=same; seam=none
  it("serve refuses", async () => {
    for (const env of WRAPPED) {
      await underEnv(env, async () => {
        await expect(runServe({ http: true, host: "127.0.0.1", port: 0 })).rejects.toThrow(/refusing to start/);
      });
    }
  });

  // Value: protects=the stored config can neither set a marker nor hold the control URL;
  // fails_when=either key leaves the env-only lists; why_new=moved with the guard; seam=none
  it("the stored config can set neither marker, and never stores the control URL", () => {
    expect(isEnvOnlyKey("MEMRAIN_TENANT_ID")).toBe(true);
    expect(isEnvOnlyKey("MEMRAIN_CONTROL_URL")).toBe(true);
    expect(isNeverStoredKey("MEMRAIN_CONTROL_URL")).toBe(true);
  });
});

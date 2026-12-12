/**
 * The `member` command, run as the operator runs it (`bun run src/cli.ts …`,
 * which is what the container ships). Lite holds one member, the owner: a
 * second add is refused, and the team commands (`group`, `member offboard`,
 * `collections grant --group`, the access rule writers) are gone.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Storage } from "../src/core/storage.ts";
import { registerSource } from "../src/core/sources.ts";
import { groupReads } from "./helpers/collections.ts";
import { seedGroup } from "./helpers/member-seed.ts";

// Each step boots the CLI and its brain in a fresh process.
setDefaultTimeout(60_000);

const dir = mkdtempSync(join(tmpdir(), "member-cli-"));
const config = join(dir, "config.json");
const path = join(dir, "brain");

beforeAll(async () => {
  writeFileSync(config, JSON.stringify({ embedding: { provider: "bedrock-titan", model: "amazon.titan-embed-text-v2:0", region: "eu-west-1" }, storage: {}, database: { type: "pglite", path } }));
  const s = new Storage({ dbPath: path });
  await s.init();
  try {
    for (const id of ["alice", "sales"]) await registerSource(s.engine(), { id, kind: "other", pathPrefix: `tenant:${id}` });
    await registerSource(s.engine(), { id: "calls", kind: "transcript", pathPrefix: "tenant:calls" });
    await registerSource(s.engine(), { id: "meets", kind: "meeting", pathPrefix: "tenant:meets" });
    // A group grant as a Pro database holds it.
    await seedGroup(s.engine(), "sales-team");
    await groupReads(s.engine(), "sales-team", ["sales"]);
  } finally { await s.close(); }
}, 30_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function cli(...args: string[]): { code: number; out: string; err: string } {
  const child = Bun.spawnSync([process.execPath, "src/cli.ts", ...args], {
    cwd: join(import.meta.dir, ".."),
    env: { ...process.env, MEMRAIN_CONFIG_PATH: config, MEMRAIN_REQUIRE_POSTGRES: "0", MEMRAIN_OPERATOR: "ops" },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: child.exitCode ?? -1, out: new TextDecoder().decode(child.stdout), err: new TextDecoder().decode(child.stderr) };
}

describe("member command", () => {
  it("adds the member, gives it a key, and refuses a second member", () => {
    expect(cli("member", "add", "alice", "--name", "Alice", "--email", "alice@example.com").code).toBe(0);
    const minted = cli("auth", "create", "alice-laptop", "--source", "alice", "--profile", "writer");
    expect(minted.code).toBe(0);
    expect(JSON.parse(minted.out)).toMatchObject({ profile: "writer", scopes: ["read", "write"] });
    expect(cli("member", "bind", "alice", "--token", "alice-laptop").code).toBe(0);

    const shown = JSON.parse(cli("member", "show", "alice").out);
    expect(shown.member).toMatchObject({ id: "alice", status: "enabled", groups: [] });
    expect(shown.credentials).toEqual([{ kind: "token", id: "alice-laptop" }]);
    expect(shown.audit[0]).toMatchObject({ actor: "ops", via: "cli" });

    const second = cli("member", "add", "bob");
    expect(second.code).toBe(1);
    expect(second.err).toContain("Lite holds one member, the owner; teams need Memrain Pro");
  });

  it("disables a member and refuses a binding that names two credentials", () => {
    const disabled = cli("member", "disable", "alice");
    expect(disabled.code).toBe(0);
    expect(JSON.parse(disabled.out).member.status).toBe("disabled");
    const both = cli("member", "unbind", "--token", "alice-laptop", "--client", "x");
    expect(both.code).toBe(1);
    expect(both.err).toContain("exactly one credential");
    expect(cli("member", "frobnicate").code).toBe(1);
  });

  // Value: protects=the team commands and flags are refused, not silently ignored; fails_when=one of them comes
  // back, or a removed flag is accepted and dropped; why_new=Lite removed the team writers; seam=none
  it("refuses the removed team commands and flags", () => {
    for (const args of [
      ["group", "list"],
      ["member", "offboard", "alice"],
      ["member", "owner-reads-members", "on"],
      ["member", "add", "carl", "--personal-source", "alice"],
      ["member", "remove", "alice", "--erase-personal-source"],
      ["collections", "grant", "group-sales", "--group", "sales-team", "--dry-run"],
      ["access", "rule", "add", "alice", "--prefix", "a/", "--readers", "member:alice"],
      ["access", "folder-rules", "on"],
      ["access", "vouch", "a/b"],
    ]) {
      const r = cli(...args);
      expect({ args, code: r.code }).toEqual({ args, code: 1 });
    }
    expect(cli("collections", "grant", "group-sales-team", "--group", "sales-team", "--dry-run").err).toContain("--group is only for revoke");
    // A group grant a Pro database holds may still be revoked: that only narrows.
    const rev = (...args: string[]) => String(JSON.parse(cli(...args, "--dry-run").out).diff.revision);
    const revokeArgs = ["collections", "revoke", "group-sales-team", "--group", "sales-team"];
    expect(cli(...revokeArgs, "--expected-revision", rev(...revokeArgs)).code).toBe(0);
    expect(JSON.parse(cli("collections", "show", "group-sales-team").out).collection.grants).toEqual([]);
    // The cleanup commands for rules a Pro database holds stay.
    expect(cli("access", "rule", "list").code).toBe(0);
  });
});

describe("auth register-client --profile", () => {
  it("leaves no live client behind when recording the profile fails", async () => {
    // A brain whose oauth_clients lost tool_surface makes the profile write
    // fail after the client row exists; the operator never sees its secret.
    const own = mkdtempSync(join(tmpdir(), "member-cli-profile-"));
    const ownConfig = join(own, "config.json");
    const ownPath = join(own, "brain");
    try {
      writeFileSync(ownConfig, JSON.stringify({ embedding: { provider: "bedrock-titan", model: "amazon.titan-embed-text-v2:0", region: "eu-west-1" }, storage: {}, database: { type: "pglite", path: ownPath } }));
      const s = new Storage({ dbPath: ownPath });
      await s.init();
      try {
        await s.raw().query("ALTER TABLE oauth_clients DROP COLUMN tool_surface");
      } finally { await s.close(); }

      const child = Bun.spawnSync([process.execPath, "src/cli.ts", "auth", "register-client", "half-made", "--profile", "reader"], {
        cwd: join(import.meta.dir, ".."),
        env: { ...process.env, MEMRAIN_CONFIG_PATH: ownConfig, MEMRAIN_REQUIRE_POSTGRES: "0", MEMRAIN_OPERATOR: "ops" },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(child.exitCode).toBe(1);
      expect(new TextDecoder().decode(child.stdout)).not.toContain("client_secret");

      const after = new Storage({ dbPath: ownPath });
      await after.init();
      try {
        const live = await after.raw().query(`SELECT client_id FROM oauth_clients WHERE client_name = 'half-made' AND deleted_at IS NULL`);
        expect(live.rows).toEqual([]);
      } finally { await after.close(); }
    } finally { rmSync(own, { recursive: true, force: true }); }
  });
});

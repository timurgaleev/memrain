/**
 * deploy/docker-compose.yml sets no behaviour setting except two guards and
 * two Docker defaults. Any entry there (`- MEMRAIN_X=${MEMRAIN_X:-${MEMEX_X:-}}`, or a fixed
 * `- MEMRAIN_X=20`) puts MEMRAIN_X in the container environment, which
 * outranks the database, so the admin and `memrain config set` could never
 * change the setting.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { settingDef } from "../src/core/settings-registry.ts";

const COMPOSE = join(import.meta.dir, "..", "..", "docker-compose.yml");
const ENTRY = /^\s+- (MEMRAIN_\w+)=/;

// MEMRAIN_PUBLIC_WRITE stays in the environment: fetch-secrets.sh writes it into
// the container's env_file beside the public bearer on every deploy, and an
// environment value at 0 keeps public writes shut whatever the database holds.
// The cycle interval and the code-sweep delay are Docker defaults that differ
// from the code's (0: no cycle, no delay), which a local serve and the hosting
// tenants keep; without the compose value a new Docker install would run no cycle.
// MEMRAIN_TENANT_FAIL_CLOSED defaults to the open side, so a boot that cannot read
// the stored settings would drop it; the environment keeps it.
const KEPT = [
  "MEMRAIN_CODE_SWEEP_DELAY_MS", "MEMRAIN_DREAM_INTERVAL_S", "MEMRAIN_PUBLIC_WRITE", "MEMRAIN_TENANT_FAIL_CLOSED",
];

describe("compose environment", () => {
  it("sets no behaviour setting beyond the two guards and the Docker defaults", () => {
    const pinned = readFileSync(COMPOSE, "utf8").split("\n")
      .map((l) => ENTRY.exec(l)?.[1])
      .filter((k): k is string => k !== undefined && settingDef(k)?.class === "behaviour");
    expect(pinned.sort()).toEqual(KEPT);
  });

  it("passes no key that no code reads", () => {
    const unknown = readFileSync(COMPOSE, "utf8").split("\n")
      .map((l) => ENTRY.exec(l)?.[1])
      .filter((k): k is string => k !== undefined && !settingDef(k));
    expect(unknown).toEqual([]);
  });
});

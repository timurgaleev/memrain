/**
 * Lite ships the same schema as the Pro release it was cut from: every
 * migration and down file is byte for byte the one Pro v0.61.0 shipped (224
 * to 235 and 257 to 267, taken over later, are byte for byte Pro's too, team
 * tables included, so a brain moves between editions without a schema gap), and no
 * file is added or missing. The migrator records ids only and never compares
 * SQL (migrate.ts), so an edited file would give a Lite brain a schema a Pro
 * brain of the same migration id does not have. Only `migrations/` and
 * `migrations-down/` are compared; the hosting control plane's own migrations
 * do not ship in Lite at all.
 */
import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import manifest from "./fixtures/lite_migrations_v0.61.0.json";

const CORE = resolve(import.meta.dir, "../src/core");

function onDisk(): Record<string, string> {
  const files: Record<string, string> = {};
  for (const dir of ["migrations", "migrations-down"]) {
    for (const name of readdirSync(resolve(CORE, dir)).sort()) {
      files[`${dir}/${name}`] = createHash("sha256").update(readFileSync(resolve(CORE, dir, name))).digest("hex");
    }
  }
  return files;
}

describe("migrations identical to Pro v0.61.0", () => {
  // Value: protects=a Lite brain and a Pro brain at the same migration id hold the same schema, so either one
  // upgrades to the other; fails_when=a migration or down file is edited, added or removed; why_new=the migrator
  // compares ids only, so nothing else notices; seam=none
  it("every migration and down file matches the manifest byte for byte", () => {
    expect(manifest.tag).toBe("v0.61.0");
    expect(onDisk()).toEqual(manifest.files);
  });

  // Value: protects=Lite ships no control-plane schema; fails_when=a migrations-control directory comes back;
  // why_new=the hosting control plane was removed with its migrations; seam=none
  it("has no control-plane migrations", () => {
    expect(readdirSync(CORE).filter((name) => name.startsWith("migrations-control"))).toEqual([]);
  });
});

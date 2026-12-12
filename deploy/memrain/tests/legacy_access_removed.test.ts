/**
 * Migration 221 dropped the per-credential source lists: group_sources,
 * credential_read_shared, source_share_restrictions and its audit. Every brain
 * reads through collections (core/collection-access.ts). A reader of a dropped
 * table, or a helper of the old read path left behind, would fail on a live
 * request (relation does not exist) or bring the old widening back.
 */
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DIRS = [join(ROOT, "src"), join(ROOT, "admin", "src")];
// Migrations keep their history; 221 and its down file are the drop and its undo.
// legacy-access-switch.ts runs only inside migration 221's transaction, before the
// drop, so it is the one code path that may still read the old tables.
const SKIP = /(^|\/)src\/core\/(migrations(-down)?\/|legacy-access-switch\.ts$)/;

const TABLES = /\b(group_sources|credential_read_shared|source_share_restrictions?|source_share_restriction_audit)\b/;
const HELPERS = new RegExp(`\\b(${[
  "memberReadSet", "withReadShared", "sharedReadSources", "readSharedRows", "SHARED_ROWS_SELECT", "legacyReaders", "legacyEntriesFrom",
  "insertGroupSource", "grantGroupSource", "revokeGroupSource", "shareSource", "unshareSource", "unrestrictSource",
  "rollbackSwitch", "applySwitch", "proposeCollections", "explainSharedReads", "groupSources", "setCredentialReadShared",
  "setTokenReadShared", "readSharedState", "memberRowsSelect", "widenReadSources", "collections-migrate",
].join("|")})\\b`);

function files(dir: string): string[] {
  return readdirSync(dir).sort().flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : files(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

function offenders(re: RegExp): string[] {
  return DIRS.flatMap(files)
    .map((path) => relative(ROOT, path))
    .filter((rel) => !SKIP.test(rel))
    .flatMap((rel) => readFileSync(join(ROOT, rel), "utf8").split("\n")
      .map((line, i) => (re.test(line) ? `${rel}:${i + 1}` : null))
      .filter((x): x is string => x !== null));
}

describe("the legacy access model is gone", () => {
  // Value: protects=no request path selects from a table migration 221 dropped; fails_when=a reader of
  // group_sources, credential_read_shared or the share restrictions is left in src/ or admin/src/.
  it("no code outside the migrations names a dropped table", () => {
    expect(offenders(TABLES)).toEqual([]);
  });

  // Value: protects=the old read path (group widening, read-shared switch, the switch and its rollback) cannot come
  // back through a helper someone keeps calling; fails_when=one of its functions is still defined or called.
  it("no code calls or defines a helper of the old read path", () => {
    expect(offenders(HELPERS)).toEqual([]);
  });

  // Value: protects=the guard itself, so a moved directory cannot make it pass on nothing; fails_when=the walk finds no
  // code or no longer reaches the migrations it skips.
  it("walks real code and sees the drop migration it skips", () => {
    expect(DIRS.flatMap(files).length).toBeGreaterThan(100);
    expect(TABLES.test(readFileSync(join(ROOT, "src/core/migrations/200_credential_read_shared.sql"), "utf8"))).toBe(true);
  });
});

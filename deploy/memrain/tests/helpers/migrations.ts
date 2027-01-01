/**
 * Migration chains derived from the files on disk, so a test that takes the
 * schema back to an older migration does not have to be edited each time a
 * newer one is added.
 *
 *   revertLaterThan(e, id)   revert every migration above `id`, newest first
 *   migrationIdsFrom(id)     the ids a forward run from `id` applies, ascending
 *   addPageKinds(e)          the one table today's page writes read (288), on an older schema
 */
import { readFileSync } from "node:fs";
import type { Engine } from "../../src/core/engine/interface.ts";
import { discoverMigrations, revertMigration } from "../../src/core/migrate.ts";

export function migrationIdsFrom(id: number): number[] {
  return discoverMigrations().map(m => m.id).filter(m => m >= id).sort((a, b) => a - b);
}

export async function revertLaterThan(e: Engine, id: number): Promise<void> {
  for (const later of migrationIdsFrom(id + 1).reverse()) await revertMigration(e, later);
}

export async function addPageKinds(e: Engine): Promise<void> {
  await e.exec(readFileSync(new URL("../../src/core/migrations/288_page_kinds.sql", import.meta.url), "utf8"));
}

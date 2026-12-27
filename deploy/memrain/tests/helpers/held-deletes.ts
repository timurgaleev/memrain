/** One answer to all of an account's held deletions, as a person gives it: kind by kind, each as it is now. A folder change has its own confirm. */
import { heldByKind, type confirmHeld } from "../../src/core/connectors/sync-store.ts";
import type { Engine } from "../../src/core/engine/interface.ts";
import { deletePage, putPage } from "../../src/core/pages.ts";
import type { Storage } from "../../src/core/storage.ts";

/** `answer` is confirmHeld or keepHeld; returns how many it settled. */
export async function answerHeld(engine: Engine, accountId: string, answer: typeof confirmHeld): Promise<number> {
  let settled = 0;
  for (const kind of ["checking", "lost", "aged"] as const) {
    settled += (await answer(engine, accountId, kind, (await heldByKind(engine, accountId))[kind])) ?? 0;
  }
  return settled;
}

/** Pages of the account that went a day ago because their items were deleted at the service, as a sync leaves them. */
export async function goneUpstream(storage: Storage, accountId: string, sourceId: string, slugs: readonly string[], at = new Date(Date.now() - 24 * 3_600_000)): Promise<void> {
  const e = storage.engine();
  for (const slug of slugs) {
    await putPage(storage, { slug, type: "email", allowAdHocType: true, title: slug, markdown_body: `Body of ${slug}.`, written_by: "connector-test", source_id: sourceId, outsideText: true });
    await deletePage(storage, slug, "connector-delete");
    await e.query(`UPDATE pages SET deleted_at = $2 WHERE slug = $1`, [slug, at.toISOString()]);
    await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug, deleted_upstream_at) VALUES ($1, $2, $2, $3)`, [accountId, slug, at.toISOString()]);
  }
}

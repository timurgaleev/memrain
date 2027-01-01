/**
 * A rendered connector page as the sync engine's item. Kept apart from the
 * runtime so a provider adapter can build items without importing the wiring
 * that registers it.
 */
import type { RenderedConnectorPage } from "./render.ts";
import type { ConnectorResponse } from "./client.ts";
import type { RefetchResult, RenderedSyncItem, SyncItem } from "./sync-engine.ts";

/**
 * `version` is the provider's item version. With `enrich`, its participants
 * are linked to known people and its time put on the chronicle once it is
 * stored (enrich-deterministic.ts).
 */
export function syncItemFromPage(page: RenderedConnectorPage, version: string | null, opts: { enrich?: boolean } = {}): RenderedSyncItem {
  const earlier = page.earlier === undefined ? {} : { earlier: syncItemFromPage(page.earlier, version, opts) };
  const dedupe = page.truth["dedupe_key"];
  return {
    externalId: page.externalId,
    version,
    slug: page.slug,
    type: page.type,
    title: page.title,
    body: page.body,
    truth: page.truth,
    dedupeKey: typeof dedupe === "string" ? dedupe : null,
    ...earlier,
    ...(opts.enrich
      ? { enrich: { kind: page.kind, occurredAt: page.occurredAt, participants: page.participants, bulk: page.bulk, ...(page.loop ? { loop: page.loop } : {}) } }
      : {}),
  };
}

/** What an adapter made of one item it read, as the result of a refetch; null for one it leaves out. */
export function refetchOutcome(out: SyncItem | { deleted: string } | { response: ConnectorResponse } | null): RefetchResult {
  if (out === null) return { kind: "released" };
  if ("deleted" in out) return { kind: "deleted" };
  return "response" in out ? { kind: "failed", response: out.response } : { kind: "item", item: out };
}

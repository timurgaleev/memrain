/**
 * How much mail a longer Outlook history would load, read live from Graph
 * before anything changes: the conversations with a message in the chosen
 * folders between the wanted start and what each folder has loaded already.
 * Reads conversation ids only. Gmail's counterpart is google/gmail-widen.ts.
 */
import { costUsd } from "../../budget.ts";
import { DEFAULT_MODEL_ID } from "../../embedding.ts";
import type { Engine } from "../../engine/interface.ts";
import type { ConnectorAccount } from "../accounts.ts";
import type { ConnectorClient } from "../client.ts";
import { MAX_LIST_PAGES, type ListingWatch, type OlderMailCount } from "../google/gmail-widen.ts";
import { accountCursors, currentCursor, keepEdge, olderCursorOf } from "../older.ts";
import { toSyncAccount } from "../runtime.ts";
import { graphGet, graphLinkPath, preferHeader } from "./graph-client.ts";
import { FolderReader, outlookFolders, outlookMailStream } from "./mail-folders.ts";
import { outlookMailAdapter } from "./mail.ts";

const LIST_PAGE = 1000;
/** A pessimistic conversation page size for embedding, in tokens: the one Gmail's count uses. */
const EMBED_TOKENS_PER_CONVERSATION = 3_000;
const seconds = (ms: number): string => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

/** Counts the mail a history starting at `from` (ms) adds to what is loaded now. */
export async function countOlderOutlookMail(
  engine: Engine, client: ConnectorClient, account: ConnectorAccount, from: number, at: { env: NodeJS.ProcessEnv; now: number }, watch: ListingWatch = {},
): Promise<OlderMailCount> {
  const { older } = outlookMailAdapter(toSyncAccount(account), { env: at.env, engine, now: () => at.now });
  const cursors = await accountCursors(engine, account.id);
  const edge = keepEdge(account, "mail", at.env, at.now);
  const reader = new FolderReader(client);
  const found = new Set<string>();
  let pages = 0;
  let truncated = false;
  for (const folder of outlookFolders(account)) {
    // Before a folder's first listing is through, everything in it is still to be read.
    const stored = await olderCursorOf(cursors, outlookMailStream(folder), older!);
    const to = stored === null ? at.now : currentCursor(stored, edge, null).covered;
    if (from >= to || await reader.chosenPlace(folder) === "gone") continue;
    const filter = encodeURIComponent(`receivedDateTime ge ${seconds(from)} and receivedDateTime lt ${seconds(to + 999)}`);
    let path: string | null = `/v1.0/me/mailFolders/${encodeURIComponent(folder)}/messages?$select=conversationId&$filter=${filter}&$top=${LIST_PAGE}`;
    while (path !== null && !truncated) {
      watch.signal?.throwIfAborted();
      if (pages >= MAX_LIST_PAGES) {
        truncated = true;
        break;
      }
      const res = await graphGet(client, path, { prefer: preferHeader({ immutableIds: true }) });
      pages++;
      if (res.class !== "ok") throw new Error(`Outlook refused the listing (${res.error ?? res.class})`);
      const body = res.body as { value?: unknown; "@odata.nextLink"?: unknown } | null;
      if (!Array.isArray(body?.value)) throw new Error("Outlook answered the listing with an unexpected response");
      for (const m of body.value as Array<{ conversationId?: unknown } | null>) if (typeof m?.conversationId === "string" && m.conversationId !== "") found.add(m.conversationId);
      watch.onPage?.(found.size);
      const next = body["@odata.nextLink"];
      path = next === undefined ? null : graphLinkPath(next);
      if (next !== undefined && path === null) throw new Error("Outlook answered the listing with an unexpected next link");
    }
  }
  const ids = [...found];
  const loaded = ids.length === 0 ? 0 : Number((await engine.query<{ n: number }>(
    // scope: operator-only a count of one account's own items
    `SELECT count(*)::int AS n FROM connector_items i
       JOIN pages p ON p.slug = i.page_slug AND p.source_id = $3 AND p.deleted_at IS NULL
      WHERE i.account_id = $1 AND i.external_id = ANY($2::text[])`,
    [account.id, ids, account.source_id],
  )).rows[0]!.n);
  const usd = Number(costUsd(DEFAULT_MODEL_ID, { inputTokens: ids.length * EMBED_TOKENS_PER_CONVERSATION, outputTokens: 0 }).toFixed(6));
  return { threads: ids.length, new_threads: ids.length - loaded, est_embed_usd: usd, truncated };
}

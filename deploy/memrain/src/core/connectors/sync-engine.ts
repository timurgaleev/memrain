/**
 * The connector sync engine: one run of one connector account.
 *
 * A provider adapter turns its API into pages of already-rendered items per
 * stream (a mail history feed, a calendar, a channel). The engine owns
 * everything the providers share:
 *
 *   - gates before anything is decrypted or fetched: the global switch
 *     (MEMRAIN_CONNECTORS_ENABLED=1, off by default), the account being
 *     enabled and active, its daily item cap and its daily dollar cap, and a
 *     per-account run lock;
 *   - one fence (Run.holds) around every provider call and before every write
 *     of what it answered: the job not cancelled, the lock still this run's,
 *     the account still active and its settings those the run started with.
 *     Past it the run ends, and the next one starts with the current settings.
 *     Pages, item rows, deletion marks, cursors and a reconnect are written in
 *     one short transaction with that check;
 *   - writing: live connector tokens are swept out of the text, then each item
 *     goes through putPage as outside text (secret scan under the redact
 *     disposition whatever the operator set, gate keys stripped)
 *     into the account's source and is mirrored into search, with every paid
 *     embedding booked to `connector:<account>` under the account's cap;
 *   - cursors: a stream's cursor moves to a page's checkpoint only when every
 *     item up to it is written, unchanged, a duplicate or held, so an
 *     interrupted run resumes without skipping anything;
 *   - what is new goes first: a run reads the new part of every stream before
 *     any old one (a first listing, a relisting, a longer history; the adapter
 *     says which a page is, SyncAdapter.loadsOld), and old items leave a part
 *     of the day's caps to the new ones (backfill.ts LIVE_ITEM_SHARE), so
 *     loading them holds up nothing new;
 *   - a stream still in its first listing takes the smaller backfill caps,
 *     shared in equal turns with the account's other first listings, and is
 *     deferred while the job queue is long (backfill.ts), so a new source
 *     fills the database gradually;
 *   - holds: an item failing ITEM_HOLD_AFTER runs in a row on one version is
 *     held with a back-off and stops blocking its stream; a refusal no retry
 *     can change is held at once; when at least SOURCE_OUTAGE_MIN items of a
 *     page fail and half of them share one error, it is the source failing,
 *     and no item is blamed. Once its back-off ends, or the owner asks for a
 *     retry, a held item is fetched again by its id (SyncAdapter.refetch), as
 *     its stream's cursor is past it; it stays held until that worked. After
 *     HOLD_RETRY_MAX tries neither that nor a listing reads the same version
 *     again;
 *   - deletions: what the provider calls deleted is recorded as pending, and
 *     at the end of the run each is handed to the deletion handler one by one
 *     (the runtime's soft-deletes the page and its parts, retention.ts). Past
 *     the mass-delete guard (retention.ts massDeleteVerdict: more than 200
 *     items, or at least 10 that are more than 5% of the account's items, all
 *     configurable) they wait instead, and so does every item that is only
 *     missing: the run asks the provider about a hundred of them by their ids
 *     and hands over those it shows to be gone (settle-held.ts). With no
 *     handler wired they stay pending, and a page a duplicate still points at,
 *     live or waiting itself, is never handed over;
 *   - size: a body past the part size (2 MiB, or MEMRAIN_PAGE_MAX_BYTES when
 *     lower) is written as a contents page at the item's slug plus
 *     `<slug>/part-NNN` pages carrying the item's truth and `part_of`, so a
 *     long transcript is stored whole and deleted whole; when it shrinks,
 *     the parts the new split lacks are soft-deleted (deleteStaleParts);
 *   - links and enrichment: once an item's page is written and before its
 *     checkpoint commits, its wikilinks are synced, and an item that carries
 *     its participants (enrich) is handed to `onItemWritten`, which links the
 *     people pages the brain already has and, for an event or meeting, writes
 *     one chronicle row (enrich-deterministic.ts). Until both are done the
 *     item is not settled, and one fetched again by its id stays held and due;
 *     a failure is recorded as an item failure, so the next run does it again;
 *   - a page retention detached for a person's edit (retention.ts), or one a
 *     person purged (purged-items.ts), is never written again: its item
 *     settles on it unchanged;
 *   - retention: after the deletions, `sweepRetention` hard-deletes the
 *     account's pages whose last activity is older than their kind's window
 *     (retention.ts), at most 500 per run, past the same mass-delete guard:
 *     over it, the aged pages are held for the owner and none is deleted;
 *   - a page whose mirror into search failed is not settled: it counts as an
 *     item failure, holds the cursor, and is mirrored again next run;
 *   - a credential the provider will not renew pauses the account
 *     (`markNeedsReconnect`), opens a notice and leaves every cursor where it
 *     was, so reconnecting resumes from the same place;
 *   - an OAuth app the provider refused ends the run at the first refusal
 *     (`client_rejected`) and leaves the account as it is: no reconnect fixes
 *     an app. While the runtime holds the app (`clientHeld`), a run asks the
 *     provider nothing.
 */
import { purgedRootSql } from "../purged-root.ts";
import { storageWithin, type Storage } from "../storage.ts";
import type { Engine } from "../engine/interface.ts";
import type { EmbedFn } from "../indexer.ts";
import { lockPageSlugs, putPage, type PutResult } from "../pages.ts";
import { mirrorPage } from "../page-index.ts";
import { syncWikilinksForPage } from "../links.ts";
import { logIngest } from "../ingest-log.ts";
import { imported, lastImports } from "../own-text.ts";
import { databaseOperationError } from "../database-error.ts";
import { OperationError, operationErrorTraits, PageNotFoundError } from "../operation-error.ts";
import { getSource } from "../sources.ts";
import { DEFAULT_SPLIT_PART_BYTES, pageMaxBytes, splitLargeDocument, type PageDraft } from "../page-size.ts";
import { assertImportFits, assertImportUnedited, lastImport, restoreTableMark } from "../cut-text.ts";
import { assertPartsFree, PartAddressTakenError } from "../part-pages.ts";
import { deadlockSafeTransaction } from "../retry.ts";
import { CONNECTOR_PAGE_TYPES } from "./render.ts";
import { guardSecrets, sweepEchoes, withSecretDisposition, type SecretFinding } from "../secret-scan.ts";
import { daySpendUsd, runWithSpendClient } from "../budget.ts";
import { acquireWorkerLock, heartbeatWorkerLock, releaseWorkerLock } from "../jobs/worker-lock.ts";
import type { ConnectorClient, ConnectorResponse, TokenSource } from "./client.ts";
import { isDeterministicRefusal } from "./github.ts";
import { credentialMeta, getAccount, type ConnectorAccount, type ConnectorAccountStatus } from "./accounts.ts";
import { SENDAS_CHECKED_AT } from "./google/send-as.ts";
import { connectorWrote, deleteStaleParts, DETACHED_ORIGIN, massDeleteVerdict } from "./retention.ts";
import {
  accountRef, OAUTH_CLIENT_ID, PROVIDER_TENANT_ID, PROVIDER_USER_ID, refScope, SENDAS_ALIASES, type ConnectorDataKind, type ConnectorService, type Person,
} from "./model.ts";
import { checkedLink } from "./source-link.ts";
import { mapLoopSignalsText, type LoopSignals } from "../loops/signals.ts";
import { connectorsSwitchOn } from "./vault.ts";
import {
  addItemsTaken, BACKFILL_DONE_KEY, BACKFILL_LAST_KEY, BACKFILL_STARTED_KEY, BACKFILL_TODAY_KEY, backfillLimits, backfillStreams, backfillTurns,
  ITEMS_TODAY_KEY, itemsTakenOn, LIVE_ITEM_SHARE, liveItemsKept,
  markBackfill, markBackfillLast, OLD_TODAY_KEY, waitingJobs,
} from "./backfill.ts";
import { forgetStreams, restoreTakenBack } from "./containers.ts";
import { accountCursors, currentCursor, historyFrom, historyLow, keepEdge, nextRange, olderCursorOf, olderFirst, olderStream, type OlderItems } from "./older.ts";
import { leaveToPerson, proveHeld, recordProof, type ContainerVerdict, type ProofContext, type ProofVerdict } from "./settle-held.ts";
import { ReauthRequiredError, type ConnectorRunStatus, type ResponseClass } from "./types.ts";
import {
  DELETE_CONFIRMED,
  DELETE_PENDING,
  getItem,
  heldItemCount,
  holdPendingDeletes,
  itemsInDeletionState,
  itemsPresent,
  markDeletesPending,
  markLeftOut,
  markMissing,
  markSeen,
  markUnseenMissing,
  openNotice,
  liveCopies,
  heldWithoutPage,
  livePages,
  sharedPageCopies,
  pageSharedByLiveItem,
  readCursor,
  recordDeleteApplied,
  endHoldsWithoutPage,
  refreshHeldNotice,
  releaseScopeHolds,
  claimDelete,
  dueHeldItems,
  holdStands,
  longestWaiting,
  postponeHeldItem,
  releaseItemHolds,
  unclaimDelete,
  markScopeHeld,
  DELETE_APPLYING,
  recordItemFailure,
  recordItemEnriched,
  recordItemSettled,
  recordItemSkipped,
  endLinkFill,
  fillLinks,
  linksMissing,
  LINKS_STREAM,
  resolveNotice,
  RETENTION_STATES,
  RunEnded,
  touchItems,
  writeCursor,
  type ItemRow,
} from "./sync-store.ts";

/** What the engine needs to know about a connector account. */
export interface SyncAccount {
  id: string;
  sourceId: string;
  provider: string;
  enabled: boolean;
  /** Only `active` runs; `paused`, `needs_reconnect`, `revoked` and the rest are skipped. */
  status: ConnectorAccountStatus;
  itemCapDaily: number;
  spendCapUsdDaily: number;
  /** The provider-side identity; adapters render with it and deletion matches its hash. */
  accountLabel?: string;
  /** The provider services this account was granted (`calendar`, `gmail`, ...). */
  services?: readonly string[];
  /** The account's settings (selected calendars, history window, ...); adapters validate what they read. */
  config?: Readonly<Record<string, unknown>>;
  /** The member who connected the account; null (or absent) for the owner's. */
  memberId?: string | null;
  /** accountScope of the row this was loaded from; without it a run takes the row it finds at its start. */
  scope?: string;
}

/** Config a run writes itself; everything else in it is a setting, and an unknown key counts as one. */
const RUN_CONFIG_KEYS: ReadonlySet<string> = new Set([
  BACKFILL_DONE_KEY, BACKFILL_LAST_KEY, BACKFILL_STARTED_KEY, BACKFILL_TODAY_KEY, ITEMS_TODAY_KEY, OLD_TODAY_KEY,
  SENDAS_ALIASES, SENDAS_CHECKED_AT, PROVIDER_USER_ID, PROVIDER_TENANT_ID, OAUTH_CLIENT_ID,
]);

/** What an account may read, as one comparable text: its sync switch, its services and its settings. */
export function accountScope(a: Pick<ConnectorAccount, "enabled" | "services" | "config">): string {
  return JSON.stringify([a.enabled, a.services, Object.entries(a.config).filter(([k]) => !RUN_CONFIG_KEYS.has(k))]);
}

/** What deterministic enrichment needs from an item once its page is stored. */
export interface ItemEnrichment {
  kind: ConnectorDataKind;
  occurredAt: string;
  participants: Person[];
  bulk: boolean;
  /** Reply state the loop sweep judges (loops/signals.ts). */
  loop?: LoopSignals;
  /**
   * The account's own addresses the adapter rendered with, when it learned
   * more of them during the run (Gmail send-as aliases) than the account
   * row read at the start holds; enrichment never links these.
   */
  ownAddresses?: readonly string[];
}

/** One provider item, rendered and ready to store. */
export interface RenderedSyncItem {
  externalId: string;
  version: string | null;
  slug: string;
  type: string;
  title: string;
  body: string;
  /** Stable across providers (Message-ID, iCalUID), so one thread seen twice is stored once. */
  dedupeKey?: string | null;
  /** Compiled truth from the renderer (`origin: connector`, the account's ref); deletion is fenced by it. */
  truth?: Record<string, unknown>;
  /** Set when the item's people and time should be linked once it is stored (`onItemWritten`). */
  enrich?: ItemEnrichment;
  /**
   * The provider's link to the item as its listing gave it, null when it gave
   * none. Kept on the item's row alone (source-link.ts), checked first; it is
   * no part of the version or the page. Left out where the link is built from
   * the item's id.
   */
  sourceUrl?: string | null;
  /** The item as earlier releases rendered it, when that differs: a page that still holds it is left so (`asStored`). */
  earlier?: RenderedSyncItem;
  failure?: undefined;
  unchanged?: undefined;
  skipped?: undefined;
}

/**
 * An item the adapter found already settled at this version on this page
 * (settledOn over its stored row), sent without its body so an unchanged file
 * is not downloaded again. The engine only touches it. When the row no longer
 * says so, it fails without a hold, and the next run sends the item whole.
 */
export interface UnchangedSyncItem {
  externalId: string;
  version: string;
  slug: string;
  unchanged: true;
  failure?: undefined;
  skipped?: undefined;
}

/**
 * An item the provider holds but this connector cannot read until the item
 * itself changes (a type no extractor reads, a file over the size cap, a
 * password-protected or textless file, one its owner blocked from download):
 * recorded as seen with its reason, never as a failure or a hold, so nothing
 * retries it and it counts as no error. A new version is read again.
 * It has no page; one that had a page is the adapter's to hold instead (it
 * keeps that page), and the engine holds it too when the stored row still
 * points at a page, except generated code, whose page goes. Seeing it again clears an earlier failure or hold.
 */
export interface SkippedSyncItem {
  externalId: string;
  version: string;
  skipped: { code: string; message: string };
  failure?: undefined;
  unchanged?: undefined;
}

/**
 * An item the adapter could not read or render; counted toward its hold.
 * `holdNow` marks a failure no retry of the same version can fix: the item
 * is held at once instead of blocking its stream for ITEM_HOLD_AFTER runs.
 */
export interface FailedSyncItem {
  externalId: string;
  version: string | null;
  failure: { code: string; message: string; holdNow?: boolean };
  unchanged?: undefined;
  skipped?: undefined;
}

export type SyncItem = RenderedSyncItem | FailedSyncItem | UnchangedSyncItem | SkippedSyncItem;

/**
 * Whether a stored item row is settled on `slug`: written, not failing, not
 * held (a retention hold rides on a live item), not deleted upstream.
 */
export function settledOn(row: ItemRow | null, slug: string): row is ItemRow {
  return row !== null && row.fail_count === 0 && !row.enrich_pending
    && (row.held_reason === null || RETENTION_STATES.includes(row.held_reason))
    && row.deleted_upstream_at === null && row.page_slug === slug;
}

export type PageResult =
  | {
    ok: true;
    items: SyncItem[];
    /** External ids the provider itself calls deleted (trashed, cancelled, a `deleted` mark): deleted at the end of the run while they are few. */
    deletions?: string[];
    /** External ids that lie only where the person left out with "remove": that choice is the yes, so they go whatever their number. */
    leftOut?: string[];
    /** External ids that are only absent (a feed's `removed`, no access any more): each waits until the provider shows it gone (settle-held.ts). */
    missing?: string[];
    /** External ids the listing named but the adapter left out (older than its window): there, so no reconcile takes them for gone. */
    seen?: string[];
    /** Where the stream resumes after this page; null when this page is no resume point. */
    checkpoint: string | null;
    /** No more pages in this run. */
    done: boolean;
    /** The answer that ended this page early and ends the run (a rate limit, a refused token), once the items before it are stored. */
    stopped?: ConnectorResponse;
    /**
     * The adapter spent its own allowance for this run (Teams transcripts
     * fetched per run): no more pages now, and the stream is not finished;
     * the next run resumes from the cursor.
     */
    spent?: boolean;
    /**
     * On the last page of a full relisting: every stored item whose external
     * id starts with `prefix` and that this listing did not touch since
     * `unseenSince` (ISO) is missing, like the ids of `missing`.
     * Only honoured when the whole page settled and `done` is set. With
     * `scopeRevision` (the owner changed what the account reads) they are held
     * for the owner, tagged with it, instead (markUnseenMissing).
     */
    reconcile?: {
      prefix: string;
      /**
       * For ids that share no prefix (a mail thread's), and only then may
       * `prefix` be empty: the connector whose pages are meant, and a part the
       * item's version has to hold (the folder an Outlook conversation lies in).
       */
      within?: { connector: string; versionPart?: string };
      unseenSince: string;
      scopeRevision?: number;
      /** Where the listing's window began, when it did not ask for everything: an item last active before it was not asked about. */
      activeSince?: string;
    };
    /**
     * Items the owner's scope now leaves out (a file moved into an excluded
     * folder): held for the confirm of scope change `revision`, never deleted here.
     */
    scopeDeletions?: { ids: string[]; revision: number };
    /** Ids of holds that name no item (a calendar, a chat) and whose cause is over: they end. */
    cleared?: string[];
  }
  | { ok: false; response: ConnectorResponse };

/**
 * How many items the run may still store. The engine checks the item caps
 * before it asks for a page and settles a fetched page whole, so a run goes
 * over them by at most one page. An adapter keeps each page within
 * `remaining`, or, when the provider wants the same page size on every request
 * of a listing (a page token issued for one size), within `perRun`, so that
 * overshoot stays small.
 */
export interface ItemBudget {
  /** Items this run may still store; at least 1 whenever `page` is called. */
  remaining: number;
  /**
   * The most one run can ever store: the smaller of the per-run and the daily
   * item cap, and of the backfill caps while the stream is in its first
   * listing (backfill.ts).
   */
  perRun: number;
}

/** The streams a provider names at the start of a run, or the response that kept it from naming them. */
export type StreamDiscovery = { ok: true; streams: string[] } | { ok: false; response: ConnectorResponse };

/**
 * What fetching one held item by its id gave:
 *   item     — the item as a listing would send it now;
 *   deleted  — the provider itself calls it deleted;
 *   missing  — it is not there, and that may be for lost access (a 404);
 *   released — it is there but the account no longer reads it (outside the
 *              window, a calendar unticked): nothing to hold;
 *   failed   — the request failed.
 */
export type RefetchResult =
  | { kind: "item"; item: SyncItem }
  /** `leftOut`: by the person's own choice of folders (PageResult.leftOut). */
  | { kind: "deleted"; leftOut?: boolean }
  | { kind: "missing" }
  | { kind: "released" }
  | { kind: "failed"; response: ConnectorResponse };

export interface RefetchContext {
  client: ConnectorClient;
  account: SyncAccount;
  externalId: string;
  /** The version whose read failed; null when it has none. */
  version: string | null;
  /** The stored cursor of one of the account's streams (its window and floor). */
  cursor(stream: string): Promise<string | null>;
  /** Whether the run still holds the account under its settings, for a last look before the item's content is asked for. */
  holds(): Promise<boolean>;
}

export interface SyncAdapter {
  streams(account: SyncAccount): string[];
  /** Optional: read the news of the streams whose place has not moved for longest first, where one stream can spend a run's requests. */
  longestWaitingFirst?: boolean;
  /**
   * Optional: streams only the provider can name (the document libraries of
   * the SharePoint sites an account lists), asked once per run and synced
   * after `streams`. A failure is recorded like a failing page; the streams
   * already known still sync unless it stops the run.
   */
  discoverStreams?(ctx: { client: ConnectorClient; account: SyncAccount }): Promise<StreamDiscovery>;
  page(ctx: { client: ConnectorClient; account: SyncAccount; stream: string; cursor: string | null; page: number; budget?: ItemBudget }): Promise<PageResult>;
  /**
   * Optional: whether the next page from `cursor` (the run's page `page` of the
   * stream) reads old items: a listing of what was there before, not news.
   * Asked before every page, because the budget and the turn of the page
   * depend on it. Undefined, or without the method: old while the stream is in
   * its first listing, new after it. An adapter whose cursor mixes the two
   * reads what is new first in every run.
   */
  loadsOld?(stream: string, cursor: string | null, page: number): boolean | undefined;
  /**
   * Optional: whether a stored cursor is still in the stream's first full
   * listing. Only asked for a stream with no backfill record (synced before
   * the records existed), so such a listing keeps the backfill caps; without
   * it a stored cursor counts as past the first listing (backfill.ts).
   */
  firstListing?(cursor: string): boolean;
  /**
   * Optional: whether the stored cursor stands at, or is inside, a listing
   * that reads again files skipped before (the extractor learned a format
   * since the last one). Asked whatever the stream's backfill records say;
   * such a listing takes the backfill caps and defers under backpressure, so
   * hundreds of files read again do not land in one run.
   */
  rereadListing?(cursor: string): boolean;
  /**
   * Optional: why the full listing a stored cursor stands in does not get
   * further, however often it runs; null while it does. Asked at the end of a
   * run, which then reports it (`listing_stalled`) instead of a cap the next
   * run would move on from. Safe to print.
   */
  stalledListing?(cursor: string): string | null;
  /**
   * The rank of an item among copies of the same event (`dedupeKey`): the
   * lowest one writes their shared page. Null for a copy that is not read any
   * more, which never writes: its calendar is deselected, or could not be read
   * (`held`: the ids of the held items without a page). Without it the copy
   * that wrote the page first keeps writing it.
   */
  copyOrder?(externalId: string, held: ReadonlySet<string>): number | null;
  /**
   * Fetch one held item again by its external id, whatever the stream's
   * cursor. Null for an id that names no single item (a chat or calendar that
   * could not be read at all): its stream settles that one (`PageResult.cleared`).
   */
  refetch?(ctx: RefetchContext): Promise<RefetchResult | null>;
  /** Optional: how to read what lies before a stream's first sync, for a longer history chosen later (older.ts). */
  older?: OlderItems;
  /**
   * Optional: read one item by its id, to say whether it is gone at the
   * provider. Without it a deletion that waits is left to a person.
   * `gone` needs an answer that shows the item deleted, or absent where only a
   * deletion can make it so; when lost access looks the same, `no_access`.
   * `alive` also for an item that is there and not read any more. Any response
   * goes through proofRefusal first (settle-held.ts).
   */
  proveGone?(ctx: ProofContext): Promise<ProofVerdict>;
  /** Optional: read the item's container (its calendar, chat, drive, mailbox) once a run; no item of one that does not answer is asked about. */
  proveContainer?(ctx: ProofContext): Promise<ContainerVerdict>;
  /** Optional: the container of an item, by any name of the adapter's own; without it the account is one container. */
  containerKey?(ctx: ProofContext): string;
  /**
   * Optional: one page of the provider's own listing with nothing but ids and
   * links, for the items stored before links were kept. Asked once at the end
   * of a run while such items are left; no item is read again for it.
   */
  itemLinks?(ctx: { client: ConnectorClient; cursor: string | null }): Promise<ItemLinksPage>;
}

/**
 * `links`: item id to link, the first one named for an item stays. `next`: the
 * listing's next page, null at its end. A page that failed is asked for again
 * by the next run, from the start when its place no longer holds (`restart`).
 */
export type ItemLinksPage =
  | { ok: true; service: ConnectorService; links: ReadonlyMap<string, unknown>; next: string | null }
  | { ok: false; restart: boolean };

export interface UpstreamDeletion {
  accountId: string;
  sourceId: string;
  externalId: string;
  pageSlug: string | null;
  /** The item moved: the text hash of each page its notes were taken from. Nothing is deleted when one has another by now. */
  copied?: ReadonlyMap<string, string>;
}

export interface AccountGateway {
  /** Pause the account (status `needs_reconnect`) until its owner reconnects it, through `tx`: it has the account's row locked. */
  markNeedsReconnect(accountId: string, reason: string, tx: Engine): Promise<void>;
  /** Optional: remember the run on the account row, through `tx`: the transaction that checked the run still holds the account. */
  recordRun?(accountId: string, result: SyncRunResult, tx?: Engine): Promise<void>;
  /**
   * Optional: whether the provider refused the OAuth app this account renews
   * with, recently enough that a run would only be refused again. A held run
   * opens no credential and asks the provider nothing.
   */
  clientHeld?(account: SyncAccount): Promise<boolean>;
}

export interface SyncDeps {
  adapter: SyncAdapter;
  /**
   * Open the account's credential. Throws when it cannot (no key, no row).
   * Every token the credential holds, refresh tokens included, is handed to
   * `secret` as soon as it is read or renewed, so a synced item quoting one
   * is redacted before it is written.
   */
  tokenSource(account: SyncAccount, secret: (value: string) => void): Promise<TokenSource>;
  client(account: SyncAccount, tokenSource: TokenSource): ConnectorClient;
  accounts: AccountGateway;
  /**
   * Apply one upstream deletion to the brain. Without it a deletion is only
   * recorded on the item row and the page stays. `fence` runs last in the
   * deleting transaction, after its page locks: it throws when the run is over.
   */
  onUpstreamDelete?(storage: Storage, item: UpstreamDeletion, fence: (tx: Engine) => Promise<void>): Promise<void>;
  /**
   * Hard-delete the account's pages past their retention window, after the
   * run's own deletions; returns how many went. Skipped on a run that stopped
   * for a reconnect or a refusal, as the deletions are. `fence` guards each of
   * its writes, as in onUpstreamDelete; the sweep stops where it throws
   * RunEnded and still returns how many went before.
   */
  sweepRetention?(storage: Storage, fence: (tx: Engine) => Promise<void>): Promise<number>;
  /**
   * Called once per stored item that carries `enrich`, after its page's
   * wikilink sync (which replaces a page's wanted rows wholesale) and before
   * the page's checkpoint commits. A PageNotFoundError is skipped; any other
   * failure marks the item as failing, so the next run enriches it again.
   */
  onItemWritten?(storage: Storage, item: RenderedSyncItem & { enrich: ItemEnrichment }): Promise<void>;
  embedFn?: EmbedFn;
  now?: () => number;
  env?: Record<string, string | undefined>;
  /** This worker's name in the run lock. */
  holder?: string;
  /** The job's signal: once it aborts, the run writes nothing more. */
  signal?: AbortSignal;
  /** Largest page body before an item is split into parts; defaults as described above. */
  maxPartBytes?: number;
}

export type SyncStopReason =
  | "connectors_disabled"
  | "account_disabled"
  | "account_inactive"
  | "settings_changed"
  | "cancelled"
  | "locked"
  | "lock_lost"
  | "cap_reached"
  | "item_cap_reached"
  | "backfill_deferred"
  | "credentials_unavailable"
  | "needs_reconnect"
  | "client_rejected"
  | "forbidden"
  | "fetch_failed"
  | "source_outage"
  | "items_failed"
  | "deletions_failed"
  | "page_limit"
  | "listing_stalled"
  | "paused"
  | "run_failed";

export interface SyncCounts {
  items: number;
  pages_written: number;
  pages_unchanged: number;
  duplicates: number;
  items_failed: number;
  items_held: number;
  /** Items seen and left out with a reason (SkippedSyncItem): a type nothing reads, or a file unreadable until it changes. */
  items_skipped: number;
  items_skipped_held: number;
  deletions_seen: number;
  deletions_applied: number;
  deletions_held: number;
  /** Pages past their retention window that the run's sweep hard-deleted. */
  retention_deleted: number;
  mirror_failures: number;
}

export interface SyncStreamResult {
  stream: string;
  cursor_before: string | null;
  cursor_after: string | null;
  pages: number;
  clean: boolean;
}

export interface SyncRunResult {
  account_id: string;
  source_id: string;
  status: ConnectorRunStatus | "skipped";
  /** Why the run stopped short; null for a full run. `backfill_deferred` with a good status: everything new was read, old items wait. */
  stop_reason: SyncStopReason | null;
  counts: SyncCounts;
  streams: SyncStreamResult[];
  error_class: ResponseClass | null;
  http_status: number | null;
  /** Safe to print: built from status codes and classes, tokens scrubbed. */
  error: string | null;
}

const DEFAULT_MAX_ITEMS_PER_RUN = 500;
/** Pages per stream per run; past it the run stops partial instead of looping. */
export const MAX_PAGES_PER_STREAM = 1000;
/** Items one run may list again unchanged, over all its streams; they are free of the item caps but not of time. */
export const MAX_REPLAYS_PER_RUN = 10_000;
export const SOURCE_OUTAGE_MIN = 5;
/** Stops the next run moves on from; a stalled listing is told instead of them. */
const MOVES_ON_STOPS: ReadonlySet<SyncStopReason | null> = new Set([null, "item_cap_reached", "backfill_deferred", "page_limit"]);
/** Held items one run fetches again by id before its streams. */
export const REFETCH_PER_RUN = 50;
const RUN_LOCK_TTL_SEC = 900;
const LOG_SLUG_CAP = 500;
const WRITTEN_BY_PREFIX = "connector-";

export function syncLockId(accountId: string): string {
  return `connector-sync:${accountId}`;
}

/** The spend ledger client every paid call of this account's runs books to. */
export function connectorSpendClient(accountId: string): string {
  return `connector:${accountId}`;
}

type Env = Record<string, string | undefined>;

function positiveInt(env: Env, name: string, fallback: number): number {
  const n = Number((env[name] ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : fallback;
}


function emptyCounts(): SyncCounts {
  return {
    items: 0, pages_written: 0, pages_unchanged: 0, duplicates: 0, items_failed: 0, items_held: 0, items_skipped: 0,
    items_skipped_held: 0, deletions_seen: 0, deletions_applied: 0, deletions_held: 0, retention_deleted: 0, mirror_failures: 0,
  };
}

/** A token source that remembers every token it handed out, so none can be written into a page. */
function recordingSource(inner: TokenSource, secret: (value: string) => void): TokenSource {
  const keep = (t: string): string => {
    secret(t);
    return t;
  };
  return {
    token: async () => keep(await inner.token()),
    refresh: async (stale) => keep(await inner.refresh(stale)),
  };
}

interface PageFailure {
  externalId: string;
  version: string | null;
  code: string;
  message: string;
  deterministic: boolean;
  /** The adapter held it (FailedSyncItem.holdNow), or a page is in its way: a verdict on one item, never the source failing. */
  adapterHold?: boolean;
}

/** Driver, socket and server codes databaseOperationError does not know: the database or the network is away. */
const AWAY_CODE = /^(?:53\w{3}|57P0\d|ECONNREFUSED|ETIMEDOUT|EPIPE|ENOTFOUND|EAI_AGAIN|CONNECT_TIMEOUT|CONNECTION_DESTROYED)$/;

/** Whether the database, the network or a timeout failed, not the item being stored. */
function isInfrastructureError(e: unknown): boolean {
  if (databaseOperationError(e) !== null) return true;
  if (e instanceof OperationError) return operationErrorTraits(e.code).errorClass === "transient";
  const { code, name } = (e ?? {}) as { code?: unknown; name?: unknown };
  return name === "TimeoutError" || (typeof code === "string" && AWAY_CODE.test(code));
}

/**
 * New items the day still takes: what is left of the cap, old items counted up
 * to their own part of it only, since a page of them that went over it must
 * not take from the new ones.
 */
function liveItemsLeft(cap: number, taken: number, old: number): number {
  return cap - (taken - old) - Math.min(old, cap - liveItemsKept(cap));
}

/** The single error code shared by most of a page's failures, when the source itself is failing. */
function sourceOutage(failures: readonly PageFailure[], pageItems: number): string | null {
  if (failures.length < SOURCE_OUTAGE_MIN) return null;
  const byCode = new Map<string, number>();
  for (const f of failures) byCode.set(f.code, (byCode.get(f.code) ?? 0) + 1);
  let top: [string, number] = ["", 0];
  for (const entry of byCode) if (entry[1] > top[1]) top = entry;
  return top[1] * 2 >= pageItems ? top[0] : null;
}

export async function runConnectorSync(storage: Storage, account: SyncAccount, deps: SyncDeps): Promise<SyncRunResult> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const engine = storage.engine();
  const result: SyncRunResult = {
    account_id: account.id,
    source_id: account.sourceId,
    status: "skipped",
    stop_reason: null,
    counts: emptyCounts(),
    streams: [],
    error_class: null,
    http_status: null,
    error: null,
  };
  const skip = (reason: SyncStopReason, status: SyncRunResult["status"] = "skipped"): SyncRunResult => {
    result.status = status;
    result.stop_reason = reason;
    return result;
  };
  // Unique per run, whatever worker name is given: the worker runs jobs
  // concurrently, and the lock lets its own holder back in.
  const holder = `${deps.holder ?? `pid-${process.pid}`}:${crypto.randomUUID()}`;
  const lockId = syncLockId(account.id);
  let locked = false;
  let scope = account.scope;
  /**
   * Why the run no longer holds the account, null while it does. With `lock`, inside a transaction, neither the lock's
   * row nor the account's changes until it ends. Lock order: the run lock's row, the account's row, the source's row,
   * page locks and page rows, then items, cursors and notices. So a page write checks first, in
   * its own transaction. What has to check after a page lock (a deletion, a restore) runs again as a deadlock's victim.
   */
  const lost = async (db: Engine, lock = false): Promise<SyncStopReason | null> => {
    if (!(await heartbeatWorkerLock(db, lockId, holder))) return "lock_lost";
    const row = await getAccount(db, account.id, lock);
    if (row === null) return "account_inactive";
    const found = accountScope(row);
    scope ??= found;
    if (found !== scope) return row.enabled ? "settings_changed" : "account_disabled";
    return row.status === "active" ? null : "account_inactive";
  };
  /** Remember the run on the account, unless another run took its lock or its settings were saved since: that run's own record counts. */
  const record = async (): Promise<void> => {
    if (!locked) return deps.accounts.recordRun?.(account.id, result);
    await engine.transaction(async (tx) => {
      const why = await lost(tx, true);
      // A pause, or the reconnect this very run asked for, is no reason to forget it.
      if (why === null || why === "account_inactive") await deps.accounts.recordRun?.(account.id, result, tx);
    });
  };
  // A run its own cap or a missing credential stopped is reported to the
  // account like a finished one, so its status does not keep showing the last
  // good run. The gates before it (switch off, account off, run locked) did
  // nothing worth recording.
  const stopped = async (reason: SyncStopReason): Promise<SyncRunResult> => {
    skip(reason, "partial");
    await record();
    return result;
  };

  if (!connectorsSwitchOn(env)) return skip("connectors_disabled");
  if (!account.enabled) return skip("account_disabled");
  if (account.status !== "active") return skip("account_inactive");
  if ((await getSource(engine, account.sourceId)) === null) {
    throw new OperationError("invalid_params", `connector account ${account.id} points at unknown source '${account.sourceId}'`);
  }

  const today = new Date(now()).toISOString().slice(0, 10);
  const takenToday = await itemsTakenOn(engine, account.id, ITEMS_TODAY_KEY, today);
  const oldToday = await itemsTakenOn(engine, account.id, OLD_TODAY_KEY, today);
  if (liveItemsLeft(account.itemCapDaily, takenToday, oldToday) <= 0) return stopped("item_cap_reached");
  const spendClient = connectorSpendClient(account.id);
  const spentUsd = async (): Promise<number> => daySpendUsd(engine, spendClient, new Date(now()));
  if (account.spendCapUsdDaily <= 0 || (await spentUsd()) >= account.spendCapUsdDaily) return stopped("cap_reached");

  if (!(await acquireWorkerLock(engine, lockId, holder, RUN_LOCK_TTL_SEC))) return skip("locked");
  locked = true;
  try {
    // A reconnect stores a new consent, a renewal keeps its date.
    const consent = async (db: Engine) => (await credentialMeta(db, account.id))?.granted_at;
    const startedWith = await consent(engine);
    const parkable = async (tx: Engine): Promise<SyncStopReason | null> =>
      await lost(tx, true) ?? (await consent(tx) === startedWith ? null : "settings_changed");
    if (await deps.accounts.clientHeld?.(account)) {
      result.error = "the provider refused this account's OAuth app; sync waits until the app's current secret is saved";
      return await stopped("client_rejected");
    }
    const tokens = new Map<string, string>();
    const secret = (value: string): void => {
      if (value.length > 0) tokens.set(value, "connector-token");
    };
    let source: TokenSource;
    try {
      source = await deps.tokenSource(account, secret);
    } catch (e) {
      if (e instanceof ReauthRequiredError) return await needsReconnect(storage, account, deps, result, null, now, parkable, record);
      // A missing key or credential row is the operator's to fix, not the owner's: no pause.
      result.error = `credentials unavailable (${e instanceof Error ? e.name : "error"})`;
      return await stopped("credentials_unavailable");
    }
    const client = deps.client(account, recordingSource(source, secret));
    const run = new Run(storage, account, deps, env, now, result, tokens, takenToday, oldToday, spentUsd, lost);
    // Provider text is redacted, never refused or kept, whatever the operator's disposition.
    await withSecretDisposition("redact", () =>
      runWithSpendClient({ clientId: spendClient, capUsd: account.spendCapUsdDaily }, () => run.execute(client)));
    if (result.stop_reason === "needs_reconnect") return await needsReconnect(storage, account, deps, result, result.http_status, now, parkable, record);
    await record();
    return result;
  } catch (e) {
    // The caller decides what the error stops; the account says its run failed instead of showing the last good one.
    result.error = `the run stopped on an internal error (${e instanceof Error ? e.name : "error"})`;
    result.stop_reason = "run_failed";
    result.status = "partial";
    await record();
    throw e;
  } finally {
    await releaseWorkerLock(engine, lockId, holder);
  }
}

/**
 * Park the account until its owner reconnects it, while the run still holds it with the credential it started with
 * (`parkable`). Otherwise the refusal says nothing about the account as it is now, and the next run asks again.
 */
async function needsReconnect(
  storage: Storage,
  account: SyncAccount,
  deps: SyncDeps,
  result: SyncRunResult,
  httpStatus: number | null,
  now: () => number,
  parkable: (tx: Engine) => Promise<SyncStopReason | null>,
  record: () => Promise<void>,
): Promise<SyncRunResult> {
  const reason = result.error ?? "the provider will not renew the credential; reconnect the account";
  const lost = await storage.engine().transaction(async (tx) => {
    const why = await parkable(tx);
    if (why !== null) return why;
    await deps.accounts.markNeedsReconnect(account.id, reason, tx);
    await openNotice(
      tx,
      account.id,
      "needs_reconnect",
      `${account.provider} account for source '${account.sourceId}' needs a reconnect: sync is paused, its data and cursors are kept`,
      new Date(now()),
    );
    return null;
  });
  if (lost !== null) {
    result.status = "partial";
    result.stop_reason = lost;
    return result;
  }
  result.status = "auth_required";
  result.stop_reason = "needs_reconnect";
  result.error_class = "auth_required";
  result.http_status = httpStatus;
  result.error = reason;
  await record();
  return result;
}

/** A stored page whose wikilinks still have to be synced. */
interface LinkPage {
  slug: string;
  body: string;
}

/** One run's mutable state, split out so each step stays small. */
class Run {
  /** Slugs of the pages this run changed. */
  private readonly changed: string[] = [];
  /** Items stored but not linked and enriched yet, each with the pages whose wikilinks to sync. */
  private readonly written: Array<{ item: RenderedSyncItem; pages: LinkPage[]; refetched: boolean }> = [];
  /** Items that were work this run: new, changed or failing. Ones listed again unchanged count as replays instead. */
  private itemsThisRun = 0;
  /** Items fetched by their ids this run (REFETCH_PER_RUN). */
  private refetchedThisRun = 0;
  private replayedThisRun = 0;
  /** The held items without a page, read once (copyRank): a calendar that fails or recovers during the run counts from the next one. */
  private unreadable: ReadonlySet<string> | undefined;
  private fetchStopped = false;
  /** Why the fence ended the run (holds); null while the run may write. */
  private ended: SyncStopReason | null = null;
  /** Whether the page being read holds old items (SyncAdapter.loadsOld), and whether they count toward the backfill caps (backfill.ts). */
  private old = false;
  private backfilling = false;
  /** Old items this run took, whatever their stream. */
  private oldThisRun = 0;
  /** The limit that ended the loading of old items; no failure once every stream's new part was read (finishStatus). */
  private oldLimit: SyncStopReason | null = null;
  private oldCostReached = false;
  /** Streams whose new part this run read to its end, and those with old items to read after it. */
  private readonly liveDone = new Set<string>();
  private readonly oldDue = new Set<string>();
  /** Requests of the run's allowance the new items leave to the old ones. */
  private leave = 0;
  /** Whether the new part of every stream was read to its end. */
  private liveRead = false;
  private doneStreams: Record<string, string> | null = null;
  private startedStreams: Record<string, string> | null = null;
  /** Items backfilling streams took in this run, and on this UTC day before it (read once). */
  private backfillThisRun = 0;
  private backfillBefore: number | null = null;
  /** The waiting jobs that deferred this run's backfill, null when they did not; undefined until counted. */
  private pressure: number | null | undefined;
  /** The streams in their first listing this run, read before the first one syncs. */
  private backfillingStreams = new Set<string>();
  /** Backfilling streams of the current pass not started yet, and where the current one's share ends. */
  private backfillQueued = 0;
  private shareEnd = Number.POSITIVE_INFINITY;
  /** Backfilling streams of the current pass that spent their share with backfill budget left. */
  private shareSpent: string[] = [];
  /** Backfill items this run keeps out of the run cap for the backfilling streams; 0 when none backfill or they wait. */
  private backfillReserve = 0;
  /** The stream being synced, and the last backfilling one that took an item this run. */
  private current = "";
  private lastServed: string | null = null;
  /** Whether what is being stored comes from an older range (older.ts). */
  private loadingOlder = false;

  constructor(
    private readonly storage: Storage,
    private readonly account: SyncAccount,
    private readonly deps: SyncDeps,
    private readonly env: Env,
    private readonly now: () => number,
    private readonly result: SyncRunResult,
    private readonly tokens: Map<string, string>,
    private readonly takenToday: number,
    private readonly oldToday: number,
    private readonly spentUsd: () => Promise<number>,
    private readonly lost: (db: Engine, lock?: boolean) => Promise<SyncStopReason | null>,
  ) {}

  private get engine() {
    return this.storage.engine();
  }

  private stop(reason: SyncStopReason): void {
    // The first reason wins: it is the one that cut the run short.
    this.result.stop_reason ??= reason;
  }

  /** A limit ended what is being read: old items wait for a later run, new ones cut the run short. */
  private limit(reason: SyncStopReason): void {
    if (this.old) this.oldLimit ??= reason;
    else this.stop(reason);
  }

  /**
   * The run's fence: whether it may still ask the provider and write what it
   * answered. Read around every provider call and before every write of its
   * result: a pause, a disconnect, a disable, a saved setting, a lost
   * lock or a cancelled job ends the run there, for good. `write` commits
   * together with the check, or not at all: a run that slept past its check
   * would otherwise put it over what the run after it wrote.
   */
  private async holds(write?: (tx: Engine) => Promise<void>): Promise<boolean> {
    if (this.ended === null) {
      this.ended = write === undefined ? await this.fence(this.engine) : await this.engine.transaction(async (tx) => {
        const ended = await this.fence(tx, true);
        if (ended === null) await write(tx);
        return ended;
      });
    }
    if (this.ended === null) return true;
    this.stop(this.ended);
    this.fetchStopped = true;
    return false;
  }

  /** `write` of an item's outcome, under the fence; past it the item is left as it is (processItems). */
  private async commit(write: (tx: Engine) => Promise<void>): Promise<void> {
    if (!(await this.holds(write))) throw new RunEnded();
  }

  /** The fence inside another writer's transaction, which rolls back when the run is over. For the lock order see `lost`. */
  private readonly fenced = async (tx: Engine): Promise<void> => {
    this.ended ??= await this.fence(tx, true);
    if (this.ended !== null) throw new RunEnded();
  };

  private async fence(db: Engine, lock = false): Promise<SyncStopReason | null> {
    return this.deps.signal?.aborted ? "cancelled" : this.lost(db, lock);
  }

  /** Whether another run may be writing the account now: nothing at all is recorded any more. */
  private get superseded(): boolean {
    return this.ended === "lock_lost" || this.ended === "cancelled";
  }

  async execute(client: ConnectorClient): Promise<void> {
    // Pages of a chat or calendar read again come back before anything is read, so nothing is written twice.
    await restoreTakenBack(this.storage, this.account, {
      holds: () => this.holds(), writtenBy: `${WRITTEN_BY_PREFIX}${this.account.provider}`, ...(this.deps.embedFn ? { embedFn: this.deps.embedFn } : {}),
    });
    const streams = await this.holds() ? [...this.deps.adapter.streams(this.account)] : [];
    if (!this.fetchStopped && this.deps.adapter.discoverStreams !== undefined) {
      const found = await this.deps.adapter.discoverStreams({ client, account: this.account });
      if (found.ok) streams.push(...found.streams.filter((s) => !streams.includes(s)));
      else if (await this.holds()) this.fetchFailed(found.response);
    }
    await this.refetchHeld(client);
    try {
      for (const stream of streams) {
        if (await this.isBackfilling(stream, await readCursor(this.engine, this.account.id, stream))) this.backfillingStreams.add(stream);
      }
      if (this.backfillingStreams.size > 0 && !(await this.backfillPressured())) {
        const caps = backfillLimits(this.env);
        const { perRun } = this.runBudget();
        this.backfillReserve = Math.max(0, Math.min(caps.perRun, caps.perDay - (this.backfillBefore ?? 0), this.oldLeft(), perRun - liveItemsKept(perRun)));
      }
      const older = this.deps.adapter.older?.page === undefined ? null : this.deps.adapter.older as Required<Pick<OlderItems, "page">> & OlderItems;
      // New items go first. Where requests are limited they could take them all in every run (hundreds of chats), so
      // while a first listing waits, and in one run of a few, half stay for the old ones.
      const allowance = client.allowanceLeft?.() ?? null;
      this.leave = allowance !== null && (this.backfillingStreams.size > 0 || olderFirst(this.now())) ? Math.floor(allowance / 2) : 0;
      const live = this.deps.adapter.longestWaitingFirst === true ? await longestWaiting(this.engine, this.account.id, streams) : streams;
      await this.syncLive(client, live);
      const cut = this.leave > 0 && streams.some((st) => !this.liveDone.has(st) && !this.oldDue.has(st));
      // The backfill caps are shared: each backfilling stream gets an equal share of what is left, in turn, and
      // the streams that spent their share go round again for what the others left, until nothing is left. The
      // turns start after the stream served last in the run before, in the backfilling streams' own places.
      const due = streams.filter((st) => this.oldDue.has(st));
      const turns = backfillTurns(due.filter((st) => this.backfillingStreams.has(st)), this.account.config?.[BACKFILL_LAST_KEY]);
      let pass = due.map((st) => (this.backfillingStreams.has(st) ? turns.shift()! : st));
      while (pass.length > 0 && !this.fetchStopped) {
        this.backfillQueued = pass.filter((st) => this.backfillingStreams.has(st)).length;
        this.shareSpent = [];
        for (const stream of pass) {
          if (this.fetchStopped) break;
          await this.syncStream(client, stream, true);
        }
        pass = this.shareSpent;
      }
      if (!this.fetchStopped && older !== null) await this.loadOlder(client, streams, older);
      if (cut) {
        this.leave = 0;
        await this.syncLive(client, live);
      }
      this.liveRead = streams.every((st) => this.liveDone.has(st));
      // What follows (a shared page written again) is news.
      this.old = this.backfilling = false;
    } finally {
      await addItemsTaken(this.engine, this.account.id, BACKFILL_TODAY_KEY, this.day(), this.backfillThisRun);
      if (this.lastServed !== null) await markBackfillLast(this.engine, this.account.id, this.lastServed);
    }
    await this.refreshSharedPages(client);
    if (this.result.stop_reason !== "needs_reconnect" && this.result.stop_reason !== "forbidden" && await this.holds()) {
      await this.settleDeletions(client);
      if (this.deps.sweepRetention && await this.holds()) {
        this.result.counts.retention_deleted += await this.deps.sweepRetention(this.storage, this.fenced);
        // A sweep the fence cut short says why the run stopped.
        await this.holds();
      }
    }
    // What pages that never reached a checkpoint stored; they are read again next run.
    if (!this.superseded) {
      await this.linkStored();
      await this.updateHeldNotice();
      await refreshHeldNotice(this.engine, this.account.id, this.date());
    }
    await this.fillLinks(client);
    this.reportStalledListing();
    this.finishStatus();
    // A clean run proves the credential works again.
    if (this.result.status === "success" || this.result.status === "nothing_new") {
      await resolveNotice(this.engine, this.account.id, "needs_reconnect", this.date());
    }
    await this.logRun();
  }

  /**
   * One page of links for the items stored before links were kept, with what
   * the run left of its requests. It is a nicety: a failure is no failure of
   * the run, and its place is dated so that no stall alarm takes it for a
   * stream that moved.
   */
  private async fillLinks(client: ConnectorClient): Promise<void> {
    const { adapter } = this.deps;
    const accountId = this.account.id;
    if (adapter.itemLinks === undefined || this.fetchStopped || client.allowanceSpent() || !(await linksMissing(this.engine, accountId))) return;
    const page = await adapter.itemLinks({ client, cursor: await readCursor(this.engine, accountId, LINKS_STREAM) });
    if (!page.ok && !page.restart) return;
    await this.holds(async (tx) => {
      if (!page.ok) return forgetStreams(tx, accountId, [LINKS_STREAM]);
      const links = new Map([...page.links].flatMap(([id, raw]) => {
        const link = checkedLink(page.service, raw);
        return link === null ? [] : [[id, link] as const];
      }));
      await fillLinks(tx, accountId, links);
      if (page.next === null) await endLinkFill(tx, accountId);
      else await writeCursor(tx, accountId, LINKS_STREAM, page.next, new Date(0));
    });
  }

  /**
   * Fetch the held items that are due again by their ids: the cursor is past
   * them, so their streams may never list them. Each is settled like a listed
   * item; a failure keeps it held. A refusal waits for the owner's click. The
   * first server error ends the step: an outage blames no item, and the one it
   * hit goes behind the others.
   */
  private async refetchHeld(client: ConnectorClient): Promise<void> {
    if (this.deps.adapter.refetch === undefined || this.fetchStopped) return;
    for (const { externalId, version } of await dueHeldItems(this.engine, this.account.id, this.date())) {
      if (await this.refetchItem(client, externalId, version) === "stop") return;
    }
  }

  /**
   * A page several copies share is written again when the copy that writes it
   * changed without news of its own: the former one was deleted, or its
   * calendar was deselected or could not be read any more. The copy whose turn
   * it is may never be listed again, so it is fetched by its id. A held one is
   * left to its hold.
   */
  private async refreshSharedPages(client: ConnectorClient): Promise<void> {
    if (this.deps.adapter.copyOrder === undefined || this.deps.adapter.refetch === undefined || this.fetchStopped) return;
    const { reads, before } = await this.copyRank();
    for (const copies of await sharedPageCopies(this.engine, this.account.id)) {
      const first = copies.filter((c) => c.live && reads(c.externalId)).sort(before)[0];
      if (first === undefined || first.wrote || first.held || !copies.some((c) => c.wrote)) continue;
      // Only its write hands the page over (recordItemSettled): refused, released or deleted, a later run asks again.
      if (await this.refetchItem(client, first.externalId, first.version) === "stop") return;
    }
  }

  /** Fetch one item by its id and settle the answer; `stop` when the run must not fetch another, null when the id names no single item. */
  private async refetchItem(client: ConnectorClient, externalId: string, version: string | null): Promise<RefetchResult["kind"] | "stop" | null> {
    const accountId = this.account.id;
    if (this.refetchedThisRun >= REFETCH_PER_RUN || this.runBudget().remaining <= 0 || client.allowanceSpent()) return "stop";
    if (!(await this.holds())) return "stop";
    const got = await this.deps.adapter.refetch!({
      client, account: this.account, externalId, version, cursor: (stream) => readCursor(this.engine, accountId, stream), holds: () => this.holds(),
    });
    if (!(await this.holds())) return "stop";
    if (got === null) return null;
    this.refetchedThisRun++;
    if (got.kind === "deleted" || got.kind === "missing") {
      const mark = got.kind === "missing" ? markMissing : got.leftOut === true ? markLeftOut : markDeletesPending;
      const marked = await this.holds(async (tx) => {
        this.result.counts.deletions_seen += await mark(tx, accountId, [externalId], this.date());
      });
      if (!marked) return "stop";
    } else if (got.kind === "released") {
      if (!(await this.holds((tx) => releaseItemHolds(tx, accountId, [externalId])))) return "stop";
    } else if (got.kind === "item") {
      await this.processPage([got.item], true);
      if (this.fetchStopped || !(await this.linkStored())) return "stop";
    } else {
      const res = got.response;
      if (res.class === "auth_required" || res.class === "rate_limited") {
        this.fetchFailed(res);
        return "stop";
      }
      if (res.class !== "forbidden") {
        await postponeHeldItem(this.engine, accountId, externalId, this.date());
        return "stop";
      }
      const recorded = await this.holds(async (tx) => void await recordItemFailure(tx, {
        accountId, externalId, version, code: `http_${res.status}`,
        message: res.error ?? "the provider refused the item", now: this.date(), holdNow: true, refused: true,
      }));
      if (!recorded) return "stop";
    }
    return got.kind;
  }

  /** Whether the next page of a stream reads old items. */
  private loadsOld(stream: string, cursor: string | null, page: number): boolean {
    return this.deps.adapter.loadsOld?.(stream, cursor, page)
      ?? this.backfillingStreams.has(stream);
  }

  /** The new part of every stream not read yet in this run. */
  private async syncLive(client: ConnectorClient, streams: readonly string[]): Promise<void> {
    for (const stream of streams) {
      if (this.fetchStopped) return;
      if (!this.liveDone.has(stream) && !this.oldDue.has(stream)) await this.syncStream(client, stream, false);
    }
  }

  /** The new part of a stream, up to its first page of old items; or, with `old`, the stream from there on. */
  private async syncStream(client: ConnectorClient, stream: string, old: boolean): Promise<void> {
    const before = await readCursor(this.engine, this.account.id, stream);
    const pagesBefore = this.result.streams.find((r) => r.stream === stream)?.pages ?? 0;
    if (!old && this.loadsOld(stream, before, pagesBefore)) {
      this.oldDue.add(stream);
      return;
    }
    // A stream that goes round again for a backfill share keeps its one record.
    let s = this.result.streams.find((r) => r.stream === stream);
    if (s === undefined) {
      s = { stream, cursor_before: before, cursor_after: before, pages: 0, clean: false };
      this.result.streams.push(s);
    }
    this.current = stream;
    this.old = old;
    this.backfilling = old && this.backfillingStreams.has(stream);
    if (this.backfilling && await this.backfillDeferred()) return;
    if (this.backfilling) {
      const left = this.backfillLeft();
      this.shareEnd = this.backfillThisRun + Math.max(0, Math.ceil(left / Math.max(1, this.backfillQueued)));
      this.backfillQueued--;
    }
    let cursor = before;
    // A second pass goes on counting the stream's pages: page 0 is still its run's first, and the page limit is per run.
    for (let page = s.pages; ; page++) {
      this.old = this.loadsOld(stream, cursor, page);
      this.backfilling = this.old && this.backfillingStreams.has(stream);
      if (this.old && !old) {
        this.liveDone.add(stream);
        this.oldDue.add(stream);
        return;
      }
      if (page >= MAX_PAGES_PER_STREAM) {
        this.limit("page_limit");
        return;
      }
      if (!old && this.leave > 0 && client.allowanceLeft()! <= this.leave) return;
      // The account sent its share of a budget it shares with its organization: the run ends, nothing failed.
      if (client.allowanceSpent()) {
        this.fetchStopped = true;
        return;
      }
      if (!(await this.holds())) return;
      if (this.replayedThisRun >= MAX_REPLAYS_PER_RUN) {
        this.limit("page_limit");
        this.fetchStopped = true;
        return;
      }
      const budget = this.budget();
      // Nothing more may be stored: a page fetched now could only be dropped.
      if (budget.remaining <= 0) {
        this.capReached(stream);
        return;
      }
      const res = await this.deps.adapter.page({ client, account: this.account, stream, cursor, page, budget });
      if (!(await this.holds())) return;
      if (!res.ok) {
        this.fetchFailed(res.response);
        return;
      }
      s.pages++;
      const settled = await this.processPage(res.items);
      if (res.stopped !== undefined) this.fetchFailed(res.stopped);
      const { deletions = [], leftOut = [], missing = [], cleared = [], seen = [], scopeDeletions } = res;
      const marks = async (tx: Engine): Promise<void> => {
        this.result.counts.deletions_seen += await markDeletesPending(tx, this.account.id, deletions, this.date());
        this.result.counts.deletions_seen += await markLeftOut(tx, this.account.id, leftOut, this.date());
        this.countHeld(await markMissing(tx, this.account.id, missing, this.date()));
        await releaseItemHolds(tx, this.account.id, cleared);
        await markSeen(tx, this.account.id, seen, this.date());
        if (scopeDeletions === undefined) return;
        const held = await markScopeHeld(tx, this.account.id, scopeDeletions.ids, this.date(), scopeDeletions.revision);
        this.countHeld(held);
        if (held > 0) await refreshHeldNotice(tx, this.account.id, this.date());
      };
      const marking = deletions.length + leftOut.length + missing.length + cleared.length + seen.length > 0 || scopeDeletions !== undefined;
      if (!(await this.holds(marking ? marks : undefined))) return;
      if (!settled) return;
      if (!(await this.linkStored())) return;
      const next = res.checkpoint !== null && res.checkpoint !== cursor ? res.checkpoint : null;
      const reconcile = res.done ? res.reconcile : undefined;
      // What a relisting did not show is marked together with the cursor that moves past it.
      const commit = async (tx: Engine): Promise<void> => {
        if (reconcile !== undefined) {
          const scope = reconcile.scopeRevision;
          const retired = await markUnseenMissing(
            tx, this.account.id, reconcile.prefix, new Date(reconcile.unseenSince), this.date(), scope, reconcile.activeSince, reconcile.within,
          );
          this.countHeld(retired);
          if (scope !== undefined && retired > 0) await refreshHeldNotice(tx, this.account.id, this.date());
        }
        if (next !== null) await writeCursor(tx, this.account.id, stream, next, this.date());
      };
      if (!(await this.holds(next !== null || reconcile !== undefined ? commit : undefined))) return;
      if (next !== null) {
        cursor = next;
        s.cursor_after = cursor;
      }
      if (res.done) {
        s.clean = true;
        this.liveDone.add(stream);
        if (this.backfillingStreams.has(stream)) {
          await markBackfill(this.engine, this.account.id, BACKFILL_DONE_KEY, stream, this.date());
          this.doneStreams = { ...this.backfillDone(), [stream]: this.date().toISOString() };
        }
        return;
      }
      if (res.spent === true) return;
    }
  }

  /**
   * Load what lies before the live streams' first sync, as far back as the
   * account's chosen history asks (older.ts), with what this run and this day
   * have left of the backfill caps.
   */
  private async loadOlder(client: ConnectorClient, streams: readonly string[], older: Pick<Required<OlderItems>, "page"> & OlderItems): Promise<void> {
    this.old = true;
    this.backfilling = true;
    try {
      this.loadingOlder = true;
      await this.olderPages(client, streams, older);
    } finally {
      this.old = false;
      this.backfilling = false;
      this.loadingOlder = false;
    }
  }

  private async olderPages(client: ConnectorClient, streams: readonly string[], older: Pick<Required<OlderItems>, "page"> & OlderItems): Promise<void> {
    const low = historyLow(this.account, older.kind, this.env, this.now());
    const edge = keepEdge(this.account, older.kind, this.env, this.now());
    const cursors = await accountCursors(this.engine, this.account.id);
    this.backfillBefore ??= await itemsTakenOn(this.engine, this.account.id, BACKFILL_TODAY_KEY, this.day());
    this.shareEnd = Number.POSITIVE_INFINITY;
    let pages = 0;
    for (const stream of streams) {
      const name = olderStream(stream);
      const known = await olderCursorOf(cursors, stream, older);
      // The live stream has not read anything yet: its first sync starts at the chosen history by itself.
      if (known === null) continue;
      let cursor = nextRange(currentCursor(known, edge, historyFrom(this.account.config)), low);
      const save = (next: typeof cursor) => this.holds((tx) => writeCursor(tx, this.account.id, name, JSON.stringify(next), this.date()));
      const before = cursors.get(name) ?? null;
      // Written even when nothing is left to load: a later choice goes on from here, whatever age deleted by then.
      if (JSON.stringify(cursor) !== before && !(await save(cursor))) return;
      if (cursor.range === null) continue;
      if (await this.backfillDeferred()) return;
      const s: SyncStreamResult = { stream: name, cursor_before: before, cursor_after: JSON.stringify(cursor), pages: 0, clean: false };
      this.result.streams.push(s);
      this.current = stream;
      while (cursor.range !== null) {
        if (pages++ >= MAX_PAGES_PER_STREAM || this.replayedThisRun >= MAX_REPLAYS_PER_RUN) return this.limit("page_limit");
        if (client.allowanceSpent()) {
          this.fetchStopped = true;
          return;
        }
        if (!(await this.holds())) return;
        const budget = this.budget();
        if (budget.remaining <= 0) return this.limit("item_cap_reached");
        const { from, pos } = cursor.range;
        const res = await older.page({ client, account: this.account, stream, from, to: cursor.covered, pos, budget });
        if (!(await this.holds())) return;
        if (!res.ok) {
          this.fetchFailed(res.response);
          break;
        }
        s.pages++;
        // An item that keeps failing is held after a few runs; until then only its own stream waits for it.
        if (!(await this.processPage(res.items)) || !(await this.linkStored())) break;
        const next = res.pos === null && res.skip !== true ? nextRange({ ...cursor, covered: from, range: null }, low) : { ...cursor, range: { from, pos: res.pos } };
        if (!(await save(next))) return;
        cursor = next;
        s.cursor_after = JSON.stringify(next);
        if (res.spent === true) return;
        if (res.skip === true) break;
      }
      s.clean = cursor.range === null;
      if (this.fetchStopped) return;
    }
  }

  /** What the run may still store of new items, or of old ones (`old`): the smaller of the run's cap and the day's part for them. */
  private runBudget(old = false): ItemBudget {
    const perRun = positiveInt(this.env, "MEMRAIN_CONNECTOR_MAX_ITEMS_PER_RUN", DEFAULT_MAX_ITEMS_PER_RUN);
    const cap = this.account.itemCapDaily;
    const left = old ? this.oldLeft() : liveItemsLeft(cap, this.takenToday + this.itemsThisRun, this.oldToday + this.oldThisRun);
    return { remaining: Math.max(0, Math.min(perRun - this.itemsThisRun, left)), perRun: Math.max(1, Math.min(perRun, cap)) };
  }

  /** Old items the day still takes: the account's cap without the part kept for new items (LIVE_ITEM_SHARE). */
  private oldLeft(): number {
    if (this.oldCostReached) return 0;
    const cap = this.account.itemCapDaily;
    return Math.min(cap - this.takenToday - this.itemsThisRun, cap - liveItemsKept(cap) - this.oldToday - this.oldThisRun);
  }

  /**
   * The run's budget, narrowed while the stream is in its first listing by the
   * backfill caps, which count only items backfilling streams took.
   */
  private budget(): ItemBudget {
    const run = this.runBudget(this.old);
    // A stream past its first listing leaves the backfilling streams the part of the run's cap kept for them, never a part of the day's.
    if (!this.backfilling) return { ...run, remaining: Math.max(0, Math.min(run.remaining, run.perRun - this.itemsThisRun - Math.max(0, this.backfillReserve - this.backfillThisRun))) };
    const caps = backfillLimits(this.env);
    const remaining = Math.min(run.remaining, this.backfillLeft(), this.shareEnd - this.backfillThisRun);
    // A constant page size: a provider's continuation token or link keeps the size its listing started with.
    return { remaining: Math.max(0, remaining), perRun: Math.max(1, Math.min(run.perRun, caps.perRun, caps.perDay)) };
  }

  /** First-listing items this run may still take under the backfill caps, per run and per day, and the day's part for old items. */
  private backfillLeft(): number {
    const caps = backfillLimits(this.env);
    return Math.min(caps.perRun - this.backfillThisRun, caps.perDay - (this.backfillBefore ?? 0) - this.backfillThisRun, this.oldLeft());
  }

  /**
   * The budget ran out: a spent share waits for the next pass, a backfill cap
   * or the part kept for backfill ends only this stream, the run's own caps
   * end its fetching.
   */
  private capReached(stream: string): void {
    if (this.backfilling && this.backfillLeft() > 0 && this.runBudget(true).remaining > 0) {
      this.shareSpent.push(stream);
      return;
    }
    this.limit("item_cap_reached");
    if (this.runBudget().remaining <= 0) this.fetchStopped = true;
  }

  /** Whether the day's dollar cap ends what is being read; old items leave new ones the same share of it as of the item cap. */
  private async costReached(): Promise<boolean> {
    const cap = this.account.spendCapUsdDaily;
    if (await this.spentUsd() < (this.old ? cap * (1 - LIVE_ITEM_SHARE) : cap)) return false;
    this.limit("cap_reached");
    if (this.old) this.oldCostReached = true;
    else this.fetchStopped = true;
    return true;
  }

  private backfillDone(): Record<string, string> {
    this.doneStreams ??= backfillStreams(this.account.config, BACKFILL_DONE_KEY);
    return this.doneStreams;
  }

  /**
   * Whether the stream is in its first listing: started here without a cursor
   * and not finished, or, with a stored cursor and no record (synced before
   * the records existed), when its adapter reads that cursor as a first listing.
   */
  private async isBackfilling(stream: string, cursor: string | null): Promise<boolean> {
    if (cursor !== null && this.deps.adapter.rereadListing?.(cursor) === true) {
      this.backfillBefore ??= await itemsTakenOn(this.engine, this.account.id, BACKFILL_TODAY_KEY, this.day());
      return true;
    }
    if (stream in this.backfillDone()) return false;
    this.startedStreams ??= backfillStreams(this.account.config, BACKFILL_STARTED_KEY);
    const backfilling = stream in this.startedStreams || cursor === null || this.deps.adapter.firstListing?.(cursor) === true;
    if (cursor === null && !(stream in this.startedStreams)) {
      await markBackfill(this.engine, this.account.id, BACKFILL_STARTED_KEY, stream, this.date());
      this.startedStreams = { ...this.startedStreams, [stream]: this.date().toISOString() };
    }
    if (backfilling) this.backfillBefore ??= await itemsTakenOn(this.engine, this.account.id, BACKFILL_TODAY_KEY, this.day());
    return backfilling;
  }

  private day(): string {
    return this.date().toISOString().slice(0, 10);
  }

  /** Whether the job queue is long enough to defer this run's backfill; counted once per run. */
  private async backfillPressured(): Promise<boolean> {
    if (this.pressure === undefined) {
      const waiting = await waitingJobs(this.engine);
      this.pressure = waiting > backfillLimits(this.env).queue ? waiting : null;
      if (this.pressure !== null) console.warn(`[connector_sync] connector backfill deferred: queue ${waiting} (account ${this.account.id})`);
    }
    return this.pressure !== null;
  }

  /** Whether this run defers its backfill because the job queue is long. */
  private async backfillDeferred(): Promise<boolean> {
    if (!(await this.backfillPressured())) return false;
    this.limit("backfill_deferred");
    return true;
  }

  private fetchFailed(res: ConnectorResponse): void {
    // The run sent its allowance mid-page: it ends here, nothing failed, and the cursor stays at the last whole page.
    if (res.allowanceSpent === true) {
      this.fetchStopped = true;
      return;
    }
    this.result.error_class = res.class;
    this.result.http_status = res.status === 0 ? null : res.status;
    this.result.error = res.error;
    if (res.class === "auth_required" && res.reauth === true) {
      this.stop("needs_reconnect");
      this.fetchStopped = true;
    } else if (res.clientRejected === true) {
      // Every request would be refused the same way: the operator fixes the app, the account waits.
      this.stop("client_rejected");
      this.fetchStopped = true;
    } else if (res.class === "auth_required" || res.class === "forbidden") {
      this.stop("forbidden");
      this.fetchStopped = true;
    } else {
      this.stop("fetch_failed");
      // A rate limit is the provider's for the whole account; other failures may be one stream's.
      if (res.class === "rate_limited") this.fetchStopped = true;
    }
  }

  private date(): Date {
    return new Date(this.now());
  }

  /**
   * Process one page. True when every item on it is settled, so its checkpoint
   * may be committed. `refetched`: a held item fetched by its id, which no
   * cursor waits for, so a failure always holds it again.
   */
  private async processPage(items: readonly SyncItem[], refetched = false): Promise<boolean> {
    const taken = this.itemsThisRun;
    try {
      return await this.processItems(items, refetched);
    } finally {
      await addItemsTaken(this.engine, this.account.id, ITEMS_TODAY_KEY, this.day(), this.itemsThisRun - taken);
      if (this.old) await addItemsTaken(this.engine, this.account.id, OLD_TODAY_KEY, this.day(), this.itemsThisRun - taken);
    }
  }

  private async processItems(items: readonly SyncItem[], refetched: boolean): Promise<boolean> {
    const failures: PageFailure[] = [];
    for (const item of items) {
      // The item caps (per run, per day, backfill) are checked before a page is
      // fetched, not here: a fetched page is settled whole, overshooting them by
      // at most one page, since a stored continuation (a Graph nextLink keeps its
      // listing's page size) may hold more than they leave, and a page cut short
      // never moves its cursor.
      if (await this.costReached()) return false;
      // A page can take longer than the lock lives; a run that lost it stops
      // before writing anything else another run may now be writing too.
      if (!(await this.holds())) return false;
      this.result.counts.items++;
      let outcome: PageFailure | "replayed" | null;
      try {
        outcome = await this.processItem(item, refetched);
      } catch (e) {
        if (e instanceof RunEnded) return this.holds();
        throw e;
      }
      // What was stored before must not keep a listing that started over from reaching what is new.
      if (outcome === "replayed") {
        this.replayedThisRun++;
        continue;
      }
      this.itemsThisRun++;
      if (this.old) this.oldThisRun++;
      if (this.backfilling) {
        this.backfillThisRun++;
        this.lastServed = this.current;
      }
      if (outcome !== null) failures.push(outcome);
    }
    if (failures.length === 0) return true;

    const outageCode = sourceOutage(failures.filter(f => f.adapterHold !== true), items.length);
    if (outageCode !== null) {
      this.stop("source_outage");
      this.result.error ??= `${failures.length} of ${items.length} items failed with ${outageCode}; treated as a source failure`;
      return false;
    }
    let blocking = 0;
    const recorded = await this.holds(async (tx) => {
      for (const f of failures) {
        this.result.counts.items_failed++;
        const outcome = await recordItemFailure(tx, {
          accountId: this.account.id, externalId: f.externalId, version: f.version,
          code: f.code, message: f.message, now: this.date(), holdNow: f.deterministic || refetched,
        });
        if (outcome.held) this.result.counts.items_held++;
        else blocking++;
      }
    });
    if (!recorded) return false;
    if (blocking > 0) this.stop("items_failed");
    return blocking === 0;
  }

  /** Settle one item: the failure to count when it could not be settled, or `replayed` when nothing about it is new. */
  private async processItem(item: SyncItem, refetched: boolean): Promise<PageFailure | "replayed" | null> {
    const row = await getItem(this.engine, this.account.id, item.externalId);
    const sameVersion = row !== null && row.external_version === item.version;
    // Before the hold check, so a file held as a failure by an earlier version of the adapter is released.
    if (item.skipped !== undefined) {
      if (row !== null && row.page_slug !== null) {
        // It once had a page: held under its reason, which keeps that page (and keeps it out of a reconcile).
        const message = `${item.skipped.message}; its earlier page is kept`;
        return { externalId: item.externalId, version: item.version, code: item.skipped.code, message, deterministic: true, adapterHold: true };
      }
      const { code, message } = item.skipped;
      await this.commit((tx) => recordItemSkipped(tx, {
        accountId: this.account.id, externalId: item.externalId, version: item.version, code, message, now: this.date(),
      }));
      this.result.counts.items_skipped++;
      return sameVersion && row.held_reason === null && row.fail_count === 0 ? "replayed" : null;
    }
    if (row !== null && sameVersion && holdStands(row, this.now())) {
      // Listed, so a complete listing's reconcile must not take it for gone.
      await touchItems(this.engine, this.account.id, [item.externalId], this.date());
      this.result.counts.items_skipped_held++;
      return "replayed";
    }
    if (item.failure !== undefined) {
      const hold = item.failure.holdNow === true;
      return { externalId: item.externalId, version: item.version, code: item.failure.code, message: item.failure.message, deterministic: hold, adapterHold: hold };
    }
    if (item.unchanged === true) {
      if (sameVersion && settledOn(row, item.slug)) {
        await touchItems(this.engine, this.account.id, [item.externalId], this.date());
        this.result.counts.pages_unchanged++;
        return "replayed";
      }
      return {
        externalId: item.externalId, version: item.version, code: "unchanged_mismatch",
        message: "the item was sent as unchanged but its stored state differs; it is read again next run", deterministic: false,
      };
    }
    const settle = (pageSlug: string, contentHash: string | null, linksPending = false, takesPage = linksPending) => this.commit((tx) => recordItemSettled(tx, {
      accountId: this.account.id, externalId: item.externalId, version: item.version, pageSlug,
      contentHash, dedupeKey: item.dedupeKey ?? null, now: this.date(), linksPending, keepHold: linksPending && refetched,
      takesPage: takesPage && this.deps.adapter.copyOrder !== undefined,
      ...(item.sourceUrl !== undefined ? { sourceUrl: checkedLink(item.truth?.["connector"] as ConnectorService, item.sourceUrl) ?? "" } : {}),
    }));
    // A retention hold rides on a live, unchanged item: seeing it again keeps the hold.
    // In an older range a page that age deleted comes back: its row outlived it.
    const settled = settledOn(row, item.slug) && !(this.loadingOlder && (await livePages(this.engine, [item.slug])).size === 0);
    const writer = item.dedupeKey && row?.content_hash == null ? await this.writingCopy(item.externalId, item.dedupeKey, false) : undefined;
    // Without a version there is nothing to compare: the write below decides
    // by content hash. A copy whose writing copy is gone has never written the
    // page and does so now.
    if (settled && sameVersion && item.version !== null && writer !== null) {
      await touchItems(this.engine, this.account.id, [item.externalId], this.date());
      this.result.counts.pages_unchanged++;
      return "replayed";
    }
    if (item.dedupeKey) {
      const existing = writer !== undefined ? writer : await this.writingCopy(item.externalId, item.dedupeKey, true);
      if (existing !== null) {
        await settle(existing, null);
        this.result.counts.duplicates++;
        return null;
      }
    }
    // Retention handed this page to the brain for a person's edit, or a person
    // purged it: the item still maps to it, but no later version of it is written.
    const closed = await this.closedTo(item.slug, row?.page_slug ?? null);
    if (closed !== null) {
      // No copy writes this page any more, so none is asked to take it over.
      await settle(closed, null, false, true);
      this.result.counts.pages_unchanged++;
      return sameVersion && settledOn(row, closed) ? "replayed" : null;
    }
    let hash: string | null;
    const pages: LinkPage[] = [];
    const copied = new Map<string, string>();
    const stored = await this.asStored(item);
    try {
      hash = await this.write(stored, settled ? row.content_hash : null, pages, row?.page_slug ?? null, copied);
    } catch (e) {
      if (!(e instanceof OperationError)) throw e;
      return { externalId: item.externalId, version: item.version, code: e.code, message: e.message, deterministic: isDeterministicRefusal(e), adapterHold: e instanceof PartAddressTakenError };
    }
    // A page that is not searchable is not settled: the cursor stays before
    // it, and the next run, finding the page unchanged, mirrors it again.
    if (hash === null) {
      return { externalId: item.externalId, version: item.version, code: "mirror_failed", message: "the page was written but its mirror into search failed", deterministic: false };
    }
    // Before the item settles on its new slug: a failure leaves it unsettled,
    // so the next run, still knowing the old page, retires it again.
    if (row !== null && row.page_slug !== null && row.page_slug !== item.slug) {
      if (!(await this.holds())) throw new RunEnded();
      try {
        await this.retireMovedPage(item.externalId, row.page_slug, copied);
      } catch (e) {
        if (!(e instanceof OperationError)) throw e;
        return { externalId: item.externalId, version: item.version, code: "move_failed", message: "the item's previous page could not be retired", deterministic: false };
      }
    }
    await settle(item.slug, hash, true);
    this.written.push({ item: stored, pages, refetched });
    return null;
  }

  /**
   * One event on two calendars is two items on one page, and one of them
   * writes it, every time the same: the first in the adapter's order, then the
   * one that already wrote the page, then by id. The page of the copy that
   * writes for this item, or null when the item writes itself. A copy that is
   * not read any more never writes (SyncAdapter.copyOrder).
   */
  private async writingCopy(externalId: string, dedupeKey: string, wrote: boolean): Promise<string | null> {
    const copies = await liveCopies(this.engine, this.account.id, dedupeKey, externalId);
    if (copies.length === 0) return null;
    const { reads, before } = await this.copyRank();
    const first = copies.filter((c) => reads(c.externalId)).sort(before)[0];
    return first !== undefined && before(first, { externalId, wrote }) < 0 ? first.pageSlug : null;
  }

  /** Which copies of an event are still read, and which of two writes their page. */
  private async copyRank(): Promise<{
    reads: (externalId: string) => boolean;
    before: (a: { externalId: string; wrote: boolean }, b: { externalId: string; wrote: boolean }) => number;
  }> {
    const { adapter } = this.deps;
    if (adapter.copyOrder !== undefined) this.unreadable ??= await heldWithoutPage(this.engine, this.account.id);
    const held = this.unreadable ?? new Set<string>();
    const order = (id: string) => (adapter.copyOrder === undefined ? 0 : adapter.copyOrder(id, held));
    return {
      reads: (id) => order(id) !== null,
      before: (a, b) => (order(a.externalId) ?? Number.MAX_SAFE_INTEGER) - (order(b.externalId) ?? Number.MAX_SAFE_INTEGER)
        || Number(b.wrote) - Number(a.wrote) || (a.externalId < b.externalId ? -1 : 1),
    };
  }

  /**
   * An item now rendered under another slug (a mail thread whose first message
   * was deleted names a later month) leaves its old page behind, still holding
   * what the provider dropped. It goes through the upstream deletion path, a
   * recoverable soft delete, unless another live item still points at it. A
   * move replaces a page one for one, so the mass-delete guard does not apply.
   * A note saved on it since its notes were copied stops that: the next run copies again.
   */
  private async retireMovedPage(externalId: string, oldSlug: string, copied: ReadonlyMap<string, string>): Promise<void> {
    const handler = this.deps.onUpstreamDelete;
    if (handler === undefined || await pageSharedByLiveItem(this.engine, this.account.id, oldSlug, externalId)) return;
    await handler(this.storage, { accountId: this.account.id, sourceId: this.account.sourceId, externalId, pageSlug: oldSlug, copied }, this.fenced);
  }

  /**
   * The item as it is stored already. A new version is often only a label or a
   * read mark, and its page may hold the text as an earlier release rendered
   * it: written anew it would be embedded and read for facts again, for money.
   * A thread with a new message matches neither rendering and gets the new one.
   */
  private async asStored(item: RenderedSyncItem): Promise<RenderedSyncItem> {
    if (item.earlier === undefined) return item;
    const body = this.tokens.size > 0 ? sweepEchoes(item.earlier.body, this.tokens, []) : item.earlier.body;
    const doc = splitLargeDocument({ slug: item.slug, title: item.title, body, maxPartBytes: this.partBytes() });
    const drafts = [doc.parent, ...doc.parts];
    const { rows } = await this.engine.query<{ slug: string; body: string }>(
      `SELECT slug, markdown_body AS body FROM pages WHERE slug = ANY($1::text[]) AND source_id = $2 AND deleted_at IS NULL`,
      [drafts.map((d) => d.slug), this.account.sourceId],
    );
    // A page somebody wrote on is compared by what its last import said.
    const last = await lastImports(this.engine, drafts.map((d) => d.slug), `${WRITTEN_BY_PREFIX}${this.account.provider}`, null);
    const holds = (text: string | undefined, body: string): boolean => text !== undefined && imported(text).trim() === body;
    const now = new Map(rows.map((r) => [r.slug, r.body]));
    return drafts.every((d) => {
      const body = guardSecrets(d.body, `page '${d.slug}'`).text.trim();
      return now.has(d.slug) && (holds(now.get(d.slug), body) || holds(last.get(d.slug)?.body, body));
    }) ? item.earlier : item;
  }

  /** The page this item no longer writes: one retention detached, or one a person purged, now or at the address the item had before. */
  private async closedTo(slug: string, before: string | null): Promise<string | null> {
    const r = await this.engine.query<{ slug: string | null }>(
      `SELECT COALESCE((SELECT slug FROM pages WHERE slug = $1 AND source_id = $2 AND compiled_truth->>'origin' = $3), ${purgedRootSql("$4::text[]", "$2")}) AS slug`,
      [slug, this.account.sourceId, DETACHED_ORIGIN, before === null || before === slug ? [slug] : [slug, before]],
    );
    return r.rows[0]?.slug ?? null;
  }

  /**
   * Sync the wikilinks of each item written since the last call, then enrich
   * it (after its wikilinks, which replace a page's wanted rows wholesale).
   * Runs before a page's checkpoint commits: an item whose links or
   * enrichment fail, whatever the error, is recorded as failing, so the next
   * run, reading that page again, writes and enriches it again, and after
   * ITEM_HOLD_AFTER runs it is held like any other. False when such an item
   * blocks the checkpoint.
   */
  private async linkStored(): Promise<boolean> {
    const hook = this.deps.onItemWritten;
    let blocking = 0;
    for (let next = this.written.shift(); next !== undefined; next = this.written.shift()) {
      const { item, pages, refetched } = next;
      try {
        for (const page of pages) await syncWikilinksForPage(this.storage, page.slug, page.body, this.account.sourceId);
        if (hook !== undefined && item.enrich !== undefined) await hook(this.storage, this.swept({ ...item, enrich: item.enrich }));
      } catch (e) {
        if (!(e instanceof PageNotFoundError)) {
          // Not the item's doing, so none of its tries: a refetched one stays held for a later turn, a listed one keeps the cursor before it.
          if (isInfrastructureError(e)) {
            if (refetched && await postponeHeldItem(this.engine, this.account.id, item.externalId, this.date())) continue;
            if (!refetched) {
              this.result.error ??= `linking a stored page failed (${e instanceof Error ? e.name : "error"}); it is done again next run`;
              blocking++;
              continue;
            }
            // Refetched without a hold (refreshSharedPages): no stream lists it again, so it needs one below.
          }
          const outcome = await recordItemFailure(this.engine, {
            accountId: this.account.id, externalId: item.externalId, version: item.version, code: "enrich_failed",
            message: `linking the stored page failed (${e instanceof Error ? e.name : "error"})`, now: this.date(), holdNow: refetched,
          });
          this.result.counts.items_failed++;
          if (outcome.held) this.result.counts.items_held++;
          else blocking++;
          continue;
        }
      }
      await recordItemEnriched(this.engine, this.account.id, item.externalId);
    }
    if (blocking > 0) this.stop("items_failed");
    return blocking === 0;
  }

  /**
   * The item as enrichment sees it. Its title and names reach the chronicle
   * and wanted rows and the loop state from there, not from the page, so a live token is swept
   * out of them as it is out of the page.
   */
  private swept(item: RenderedSyncItem & { enrich: ItemEnrichment }): RenderedSyncItem & { enrich: ItemEnrichment } {
    if (this.tokens.size === 0) return item;
    const sweep = (text: string): string => sweepEchoes(text, this.tokens, []);
    const participants = item.enrich.participants.map(p => ({
      ...p,
      name: p.name === null ? null : sweep(p.name),
      email: p.email === null ? null : sweep(p.email),
    }));
    const loop = item.enrich.loop ? { loop: mapLoopSignalsText(item.enrich.loop, sweep) } : {};
    return { ...item, title: sweep(item.title), enrich: { ...item.enrich, participants, ...loop } };
  }

  /**
   * Write the page and mirror it into search. Returns the stored content hash,
   * or null when the mirror failed. An unchanged page is mirrored again unless
   * `settledHash` (the hash this item last settled with) says it already was:
   * that covers a page whose earlier mirror failed. Every page mirrored is
   * added to `pages`, for linkStored. `before`: the address the item had, whose notes come along.
   */
  private async write(item: RenderedSyncItem, settledHash: string | null, pages: LinkPage[], before: string | null, copied: Map<string, string>): Promise<string | null> {
    // A live connector token must never reach a page, whatever the scan disposition.
    const findings: SecretFinding[] = [];
    const body = this.tokens.size > 0 ? sweepEchoes(item.body, this.tokens, findings) : item.body;
    const title = this.tokens.size > 0 ? sweepEchoes(item.title, this.tokens, findings) : item.title;
    const doc = splitLargeDocument({ slug: item.slug, title, body, maxPartBytes: this.partBytes() });
    // Asked before anything of the document is written, and again under the lock of each part.
    const partsFree = (db: Engine, slugs: readonly string[]) => assertPartsFree(db, this.account.sourceId, { key: "part_of", value: item.slug }, slugs);
    await partsFree(this.engine, doc.parts.map((p) => p.slug));
    // Parts first: the contents page is what settles the item, so it is only
    // written once every part it links to is stored and searchable.
    const drafts = [
      ...doc.parts.map((draft, i) => ({ draft, truth: { ...item.truth, part_of: item.slug, part: i + 1 }, isPart: true })),
      { draft: doc.parent, truth: item.truth, isPart: false },
    ];
    const left = before === null || before === item.slug ? null : await this.leftPages(before, item.slug, doc.parts.map((p) => p.slug), copied);
    const file = item.type === CONNECTOR_PAGE_TYPES.file;
    const cut = file && item.truth?.["truncated"] === true;
    // What a person wrote on a page that holds only a part of its document is kept, whatever comes next.
    const judged = cut || (file && (await lastImport(this.engine, item.slug, this.account.sourceId))?.cut === true);
    // Judged under the locks of every page it replaces and written in the same transaction: a text saved meanwhile is
    // either seen by the check or comes after the write.
    const puts = !judged ? [] : await deadlockSafeTransaction(this.engine, async (tx) => {
      await this.fenced(tx);
      await lockPageSlugs(tx, ...drafts.map((d) => d.draft.slug));
      await assertImportFits(tx, item.slug, { text: body, cut }, this.account.sourceId);
      for (const part of doc.parts) await assertImportUnedited(tx, part.slug, this.account.sourceId, true);
      const within = storageWithin(tx);
      const written: PutResult[] = [];
      for (const d of drafts) written.push(await this.put(within, d.draft, item.type, d.truth, left, partsFree, d.isPart));
      return written;
    });
    let hash: string | null = null;
    for (const [i, d] of drafts.entries()) {
      const put = puts[i] ?? await this.put(this.storage, d.draft, item.type, d.truth, left, partsFree, d.isPart);
      hash = await this.searchable(d.draft, put, d.isPart ? null : settledHash, pages);
      if (hash === null) return null;
    }
    // Parts an earlier, longer version had: once the contents page no longer
    // links to them they would linger in search with text the item dropped.
    if (this.account.accountLabel) {
      await deleteStaleParts(this.storage, { sourceId: this.account.sourceId, accountRef: accountRef(this.account.accountLabel, this.account.provider, refScope(this.account.config)) },
        item.slug, doc.parts.map(p => p.slug), this.fenced);
    }
    return hash;
  }

  /** The page an item leaves and its parts, by the new page each of them goes to: a part with no successor, or one somebody renamed, goes to the item's page. Null when the old page is gone. `copied` gets their text hashes. */
  private async leftPages(before: string, slug: string, parts: readonly string[], copied: Map<string, string>): Promise<Map<string, string[]> | null> {
    const { rows } = await this.engine.query<{ slug: string; content_hash: string }>(
      `SELECT p.slug, p.content_hash FROM pages p WHERE p.source_id = $1 AND (p.slug = $2 OR (p.compiled_truth->>'part_of' = $2 AND ${connectorWrote})) ORDER BY p.slug COLLATE "C"`,
      [this.account.sourceId, before]);
    if (!rows.some((r) => r.slug === before)) return null;
    const to = new Map<string, string[]>();
    for (const r of rows) {
      copied.set(r.slug, r.content_hash);
      const same = r.slug.startsWith(before) ? slug + r.slug.slice(before.length) : slug;
      const at = parts.includes(same) ? same : slug;
      to.set(at, [...to.get(at) ?? [], r.slug]);
    }
    return to;
  }

  private partBytes(): number {
    return this.deps.maxPartBytes ?? Math.min(DEFAULT_SPLIT_PART_BYTES, pageMaxBytes() ?? DEFAULT_SPLIT_PART_BYTES);
  }

  private async put(storage: Storage, draft: PageDraft, type: string, truth: Record<string, unknown> | undefined, left: ReadonlyMap<string, string[]> | null,
    partsFree: (db: Engine, slugs: readonly string[]) => Promise<void>, isPart: boolean): Promise<PutResult> {
    const { slug, title, body } = draft;
    const put = await putPage(storage, {
      slug,
      type,
      sealSecrets: false,
      allowAdHocType: true,
      title,
      markdown_body: body,
      ...(truth === undefined ? {} : { compiled_truth: truth }),
      written_by: `${WRITTEN_BY_PREFIX}${this.account.provider}`,
      source_id: this.account.sourceId,
      outsideText: true,
      keepOwnText: true,
      ...(left !== null ? { movedFrom: left.get(slug) ?? [] } : {}),
      // A stretch of a document may be blank; the document as a whole is not (splitLargeDocument).
      ...(isPart ? { allowEmptyBody: true } : {}),
      beforeWrite: async (tx) => {
        await this.fenced(tx);
        if (isPart) await partsFree(tx, [slug]);
        if (type !== CONNECTOR_PAGE_TYPES.file) return;
        await lockPageSlugs(tx, slug);
        await restoreTableMark(tx, slug, this.account.sourceId);
      },
    });
    if (put.held) throw new OperationError("conflict", `Import held: ${put.held}`);
    return put;
  }

  /** Count a stored page and mirror it into search; its hash, or null when the mirror failed. */
  private async searchable({ slug, title, body }: PageDraft, put: PutResult, settledHash: string | null, pages: LinkPage[]): Promise<string | null> {
    const stored = put.outside_body ?? body;
    if (!put.changed && !put.created) {
      this.result.counts.pages_unchanged++;
      if (put.content_hash === settledHash) return put.content_hash;
    } else {
      this.result.counts.pages_written++;
      this.changed.push(slug);
    }
    pages.push({ slug, body: stored });
    const ok = await mirrorPage(
      this.storage,
      { slug, title, markdown_body: stored, content_hash: put.content_hash, source_id: this.account.sourceId },
      { remote: true, timingLabel: `connector_${this.account.provider}`, ...(this.deps.embedFn ? { embedFn: this.deps.embedFn } : {}) },
    );
    if (ok) return put.content_hash;
    this.result.counts.mirror_failures++;
    return null;
  }

  private countHeld(marked: number): void {
    this.result.counts.deletions_seen += marked;
    this.result.counts.deletions_held += marked;
  }

  /** Apply the deletions this and earlier runs recorded, and ask the provider about those that wait. */
  private async settleDeletions(client: ConnectorClient): Promise<void> {
    const engine = this.engine;
    const accountId = this.account.id;
    const sorted = await this.holds(async (tx) => {
      // Holds and claims of a superseded scope change, a claim a stopped run left included, are not deleted.
      await releaseScopeHolds(tx, accountId);
      await endHoldsWithoutPage(tx, accountId);
      this.result.counts.deletions_held += await holdPendingDeletes(tx, accountId, false);
      const called = await itemsInDeletionState(tx, accountId, DELETE_PENDING);
      // The guard wins over the delete: past it, even what the provider called deleted is asked about first.
      if (called.length > 0 && massDeleteVerdict(called.length, await itemsPresent(tx, accountId), this.env).held) {
        this.result.counts.deletions_held += await holdPendingDeletes(tx, accountId, true);
      }
    });
    if (!sorted) return;
    const found = await this.proveHeldDeletes(client);
    if (this.result.stop_reason === "needs_reconnect" || this.result.stop_reason === "forbidden") return;
    await this.apply([...await itemsInDeletionState(engine, accountId, DELETE_PENDING), ...await itemsInDeletionState(engine, accountId, DELETE_CONFIRMED)]);
    // What turned out to be still there is read again right away, as far as the run's caps go.
    if (found > 0) await this.refetchHeld(client);
  }

  /** Ask the provider about the deletions that wait (settle-held.ts), with the requests the streams left; how many items are still there. */
  private async proveHeldDeletes(client: ConnectorClient): Promise<number> {
    const { adapter } = this.deps;
    const rereads = adapter.refetch !== undefined;
    if (adapter.proveGone === undefined) {
      await this.holds((tx) => leaveToPerson(tx, this.account.id));
      return 0;
    }
    // Refused or paused in the streams already: the next run asks.
    if (this.result.error_class === "rate_limited" || this.result.stop_reason === "client_rejected" || this.result.stop_reason === "paused") return 0;
    const run = await proveHeld(this.engine, {
      adapter, account: this.account, client, now: this.date(),
      record: (row, verdict) => this.holds((tx) => recordProof(tx, this.account.id, row, verdict, this.date(), rereads)),
    });
    // A rate limit only ends the pass: the streams are through, and the rest waits for the next run.
    if (run.stopped !== null && run.stopped.class !== "rate_limited" && await this.holds()) this.fetchFailed(run.stopped);
    return run.alive;
  }

  private async apply(confirmed: ReadonlyArray<{ external_id: string; page_slug: string | null; held_reason: string | null }>): Promise<void> {
    // A run that stopped mid-delete left its claims: they are applied again.
    const rows = [...confirmed, ...await itemsInDeletionState(this.engine, this.account.id, DELETE_APPLYING)];
    const handler = this.deps.onUpstreamDelete;
    // Without a handler nothing can be deleted: the rows stay pending, so the
    // deletion still runs once one is wired, although the cursor has moved on.
    if (handler === undefined) return;
    let failed = 0;
    for (const row of rows) {
      if (!(await this.holds())) break;
      const from = row.held_reason ?? DELETE_APPLYING;
      if (!(await claimDelete(this.engine, this.account.id, row.external_id, from))) continue;
      // A page a live duplicate still points at stays; only this item's claim on it ends.
      const shared = row.page_slug !== null
        && await pageSharedByLiveItem(this.engine, this.account.id, row.page_slug, row.external_id);
      if (!shared) {
        try {
          await handler(this.storage, {
            accountId: this.account.id, sourceId: this.account.sourceId, externalId: row.external_id, pageSlug: row.page_slug,
          }, this.fenced);
        } catch (e) {
          if (e instanceof RunEnded) {
            await this.holds();
            break;
          }
          if (!(e instanceof OperationError)) throw e;
          await unclaimDelete(this.engine, this.account.id, row.external_id, from);
          failed++;
          continue;
        }
        this.result.counts.deletions_applied++;
      }
      await recordDeleteApplied(this.engine, this.account.id, row.external_id);
    }
    if (failed > 0) this.stop("deletions_failed");
  }

  private async updateHeldNotice(): Promise<void> {
    const held = await heldItemCount(this.engine, this.account.id);
    if (held > 0) {
      await openNotice(this.engine, this.account.id, "items_held", `${held} item(s) held after repeated failures`, this.date());
    } else {
      await resolveNotice(this.engine, this.account.id, "items_held", this.date());
    }
  }

  private reportStalledListing(): void {
    if (!MOVES_ON_STOPS.has(this.result.stop_reason)) return;
    for (const { cursor_after } of this.result.streams) {
      const why = cursor_after === null ? null : this.deps.adapter.stalledListing?.(cursor_after) ?? null;
      if (why === null) continue;
      this.result.stop_reason = "listing_stalled";
      this.result.error ??= why;
      return;
    }
  }

  private finishStatus(): void {
    const r = this.result;
    if (r.stop_reason === null && this.oldLimit !== null) {
      // Everything new is read: the account is up to date, and its old items go on in later runs.
      if (!this.liveRead) r.stop_reason = this.oldLimit;
      else {
        r.stop_reason = "backfill_deferred";
        r.status = r.counts.items === 0 && r.counts.deletions_seen === 0 ? "nothing_new" : "success";
        return;
      }
    }
    if (r.stop_reason === "needs_reconnect") return;
    if (r.stop_reason === "forbidden") {
      r.status = "forbidden";
      return;
    }
    if (r.stop_reason !== null) {
      r.status = "partial";
      return;
    }
    const c = r.counts;
    r.status = c.items === 0 && c.deletions_seen === 0 ? "nothing_new" : "success";
  }

  private async logRun(): Promise<void> {
    if (this.changed.length === 0) return;
    const c = this.result.counts;
    await logIngest(this.engine, {
      source_type: `connector-${this.account.provider}`,
      source_ref: this.account.id,
      pages_updated: this.changed.slice(0, LOG_SLUG_CAP),
      summary:
        `status ${this.result.status}, items ${c.items}, written ${c.pages_written}, unchanged ${c.pages_unchanged}, ` +
        `failed ${c.items_failed}, held ${c.items_held}, skipped ${c.items_skipped}, deletions applied ${c.deletions_applied}, held ${c.deletions_held}`,
      source_id: this.account.sourceId,
    });
  }
}

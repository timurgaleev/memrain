/**
 * A starting point for a new pull connector (Dropbox, Box, Notion, Confluence,
 * a CRM, a database): copy this directory, rename it, and map the provider's
 * API onto the shape below. Nothing imports this file in production and no
 * provider registers it; tests/connectors_template.test.ts runs it against a
 * fake API through the real sync engine. The recipe that goes with it is
 * docs/connectors/NEW-SOURCE-RECIPE.md.
 *
 * The API this template assumes, one stream per account:
 *
 *   GET /v1/files?limit=N[&page_token=T]
 *     { files: Entry[], next_page_token?: string, changes_cursor?: string }
 *     A full listing. The last page carries `changes_cursor`, which must
 *     replay every change made since the listing began (check the provider's
 *     docs; if it does not, take a start cursor before listing, as
 *     google/drive.ts does).
 *   GET /v1/changes?cursor=C&limit=N
 *     { changes: Entry[], next_cursor: string, has_more: boolean }
 *   410 { error: { code: "cursor_expired" } }
 *     The provider's own answer that a cursor is gone: the one case that
 *     starts a full listing again.
 *   GET /v1/files/{id}           one Entry; 404 with a JSON error for a file
 *     that is not there. The account owns every file it lists.
 *   GET /v1/files/{id}/content   the file's bytes.
 *
 *   Entry = { id, type: "file" | "folder", name, modified, size,
 *             download_blocked?: boolean, removed?: boolean }
 *
 * The rules it keeps, each learned from a review of a shipped connector:
 *
 *   - Only the provider's own word (`removed`) is a deletion. What a complete
 *     enumeration did not list is `missing`: it goes only after proveGone asked
 *     for it by its id. A failed read, a 404, a missing field or a listing with
 *     an entry it could not describe says neither; such a listing is tried
 *     again a day later, so a deletion it missed is still found.
 *   - The proof never takes lost access for a deletion: proveContainer first
 *     reads what holds the item, and proveGone goes by the status, never by
 *     the response's class, which a 404 and a refusal share.
 *   - A page of the wrong shape (no array, no next cursor, no `has_more`)
 *     fails whole; it never reads as an empty or final page.
 *   - The cursor is handed to the engine as a page's `checkpoint`; the engine
 *     moves it only once every item of the page is settled, so the adapter
 *     never writes a cursor itself.
 *   - A cursor is reset only on the provider's confirmed invalid-cursor
 *     answer. Any other error fails the page and the cursor stays.
 *   - A file that cannot be read until it changes is skipped with its reason,
 *     not failed or held; what decides the skip is part of the version, so a
 *     change re-reads it.
 *   - Every text goes through fileText, which applies the extractor's size
 *     and character caps.
 *   - GET only, against the provider's one origin (ConnectorClient refuses
 *     anything else).
 */
import type { ConnectorClient, ConnectorResponse } from "../client.ts";
import { renderDriveFile, driveFileSlug } from "../render.ts";
import { syncItemFromPage } from "../sync-item.ts";
import { getItem, oversizeSkipMessage, triesSpent } from "../sync-store.ts";
import { refScope, shortHash, type ConnectorContext, type ConnectorService } from "../model.ts";
import { settledOn, type ItemBudget, type PageResult, type SyncAccount, type SyncAdapter, type SyncItem } from "../sync-engine.ts";
import { containerOpen, proofRefusal, type ContainerVerdict, type ProofContext, type ProofVerdict } from "../settle-held.ts";
import type { AdapterContext } from "../providers.ts";
import type { Engine } from "../../engine/interface.ts";
import { extractLimitsFromEnv, type ExtractFailureCode, type ExtractLimits } from "../../file-extract.ts";
import { extractFailureIsFinal, fileText } from "../../folder-files.ts";

/**
 * REPLACE: add the new service to ConnectorService and SERVICE_PROVIDER in
 * model.ts (the compiler then lists every other per-service table). The
 * template borrows an existing one so it compiles without touching them.
 */
const TEMPLATE_SERVICE: ConnectorService = "google_drive";
export const TEMPLATE_STREAM = "files";
/** Every item id starts with it, so a full listing reconciles only this stream's items. */
export const TEMPLATE_ITEM_PREFIX = "template:";

/** Items per page: each may be downloaded before the page is handed over, so keep it small. */
const PAGE_SIZE = 20;
/** A reconcile's `since` is set a little early, so a touch stamped after a small clock step back still counts as seen. */
const RECONCILE_CLOCK_MARGIN_MS = 5 * 60_000;
/** After a relisting that could not delete, the next one comes this much later (google/drive.ts waits a day too). */
const RELIST_RETRY_MS = 86_400_000;
const ID_RE = /^[\w.-]{1,200}$/;
const UNKNOWN_ENTRY = "unknown_entry";
/** Extraction failures the same bytes always repeat: skipped until the file changes. */
const PERMANENT_EXTRACT: ReadonlySet<ExtractFailureCode> = new Set(["unsupported", "oversize", "encrypted", "empty", "cut_short"]);

type Json = Record<string, unknown>;
const isRecord = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/**
 * `mode` says which endpoint `token` belongs to. On a listing, `since` is set
 * when the listing replaces earlier state (a reset cursor), so its end may
 * delete what it did not touch; `incomplete` records that an entry could not
 * be told apart, so that end deletes nothing. On the change feed,
 * `relistAfter` is when such a listing is tried again: until a complete one
 * runs, items deleted upstream without an event stay unnoticed.
 */
export interface TemplateCursor {
  v: 1;
  mode: "list" | "changes";
  token: string | null;
  since: string | null;
  incomplete: boolean;
  relistAfter: string | null;
}

/** A cursor this version wrote, or null: an unreadable cursor starts over rather than guessing. */
export function parseTemplateCursor(cursor: string | null): TemplateCursor | null {
  if (cursor === null || cursor === "") return null;
  let raw: unknown;
  try {
    raw = JSON.parse(cursor);
  } catch {
    return null;
  }
  if (!isRecord(raw) || raw.v !== 1 || (raw.mode !== "list" && raw.mode !== "changes")) return null;
  if (raw.token !== null && typeof raw.token !== "string") return null;
  if (raw.since !== null && (typeof raw.since !== "string" || Number.isNaN(Date.parse(raw.since)))) return null;
  if (typeof raw.incomplete !== "boolean") return null;
  if (raw.mode === "changes" && raw.token === null) return null;
  const relistAfter = raw.relistAfter ?? null;
  if (relistAfter !== null && (typeof relistAfter !== "string" || Number.isNaN(Date.parse(relistAfter)))) return null;
  return { v: 1, mode: raw.mode, token: raw.token, since: raw.since, incomplete: raw.incomplete, relistAfter };
}

/** The provider said the cursor is gone. Nothing else (a 404, a 5xx, a timeout) resets it. */
function isCursorExpired(res: ConnectorResponse): boolean {
  if (res.status !== 410 || !isRecord(res.errorBody) || !isRecord(res.errorBody.error)) return false;
  return res.errorBody.error.code === "cursor_expired";
}

/** A response of the wrong shape fails the page like an error: it never reads as an empty listing. */
function invalid(res: ConnectorResponse, what: string): ConnectorResponse {
  return { ...res, class: "challenge", body: null, error: `unexpected ${what} response` };
}

type Outcome = SyncItem | { deleted: string } | { response: ConnectorResponse } | null;

class TemplateAdapter implements SyncAdapter {
  private readonly ctx: ConnectorContext;
  private readonly limits: ExtractLimits;

  constructor(private readonly account: SyncAccount, private readonly now: () => number, env: NodeJS.ProcessEnv, private readonly engine: Engine | null) {
    this.ctx = { service: TEMPLATE_SERVICE, accountLabel: account.accountLabel ?? "", refScope: refScope(account.config) };
    this.limits = extractLimitsFromEnv(env);
  }

  streams(): string[] {
    return [TEMPLATE_STREAM];
  }

  /**
   * The first listing (no earlier state to replace) takes the gentle backfill caps (backfill.ts). An adapter whose
   * listing can span runs should read what is new first in each and say which page is which (SyncAdapter.loadsOld).
   */
  firstListing(cursor: string): boolean {
    const st = parseTemplateCursor(cursor);
    return st !== null && st.mode === "list" && st.since === null;
  }

  private listing(replace: boolean): TemplateCursor {
    const since = replace ? new Date(this.now() - RECONCILE_CLOCK_MARGIN_MS).toISOString() : null;
    return { v: 1, mode: "list", token: null, since, incomplete: false, relistAfter: null };
  }

  private path(st: TemplateCursor, budget: ItemBudget | undefined): string {
    // One page size for a whole listing: some providers bind a page token to the size it was issued for.
    const limit = Math.max(1, Math.min(PAGE_SIZE, budget?.perRun ?? PAGE_SIZE));
    if (st.mode === "changes") return `/v1/changes?cursor=${encodeURIComponent(st.token ?? "")}&limit=${limit}`;
    return `/v1/files?limit=${limit}${st.token === null ? "" : `&page_token=${encodeURIComponent(st.token)}`}`;
  }

  async page({ client, cursor, budget }: Parameters<SyncAdapter["page"]>[0]): Promise<PageResult> {
    const stored = parseTemplateCursor(cursor);
    let st = stored ?? this.listing(false);
    if (stored?.mode === "changes" && stored.relistAfter !== null && this.now() >= Date.parse(stored.relistAfter)) {
      // The last relisting could not say what is gone: list everything again, replacing the stored state.
      st = this.listing(true);
    }
    let res = await client.get(this.path(st, budget));
    if (stored?.mode === "changes" && isCursorExpired(res)) {
      // Changes since the cursor are lost: list everything again; what that listing lacks is missing.
      st = this.listing(true);
      res = await client.get(this.path(st, budget));
    }
    if (res.class !== "ok") return { ok: false, response: res };
    const body = res.body;
    const entries = isRecord(body) ? body[st.mode === "list" ? "files" : "changes"] : undefined;
    if (!isRecord(body) || !Array.isArray(entries)) return { ok: false, response: invalid(res, st.mode) };

    // The same item may appear twice in one page; its last entry wins.
    const outcomes = new Map<string, Outcome>();
    let incomplete = st.incomplete;
    for (const entry of entries as unknown[]) {
      const id = isRecord(entry) ? str(entry.id) : null;
      if (!isRecord(entry) || id === null || !ID_RE.test(id)) {
        incomplete = true;
        continue;
      }
      const key = `${TEMPLATE_ITEM_PREFIX}${id}`;
      const out = await this.item(client, key, id, entry);
      if (out !== null && "failure" in out && out.failure?.code === UNKNOWN_ENTRY) incomplete = true;
      outcomes.delete(key);
      outcomes.set(key, out);
    }
    const items: SyncItem[] = [];
    const deletions: string[] = [];
    for (const out of outcomes.values()) {
      if (out === null) continue;
      if ("deleted" in out) deletions.push(out.deleted);
      else if ("response" in out) return { ok: false, response: out.response };
      else items.push(out);
    }

    if (st.mode === "changes") {
      const next = str(body.next_cursor);
      if (next === null) return { ok: false, response: invalid(res, "changes (next_cursor)") };
      // A page that does not say whether more follow must not end the run and commit its cursor.
      if (typeof body.has_more !== "boolean") return { ok: false, response: invalid(res, "changes (has_more)") };
      const checkpoint: TemplateCursor = { ...st, token: next };
      return { ok: true, items, deletions, checkpoint: JSON.stringify(checkpoint), done: !body.has_more };
    }
    const nextPage = str(body.next_page_token);
    if (nextPage !== null) {
      return { ok: true, items, deletions, checkpoint: JSON.stringify({ ...st, token: nextPage, incomplete }), done: false };
    }
    const changes = str(body.changes_cursor);
    // Without it the next run could only list everything again.
    if (changes === null) return { ok: false, response: invalid(res, "listing (changes_cursor)") };
    const doubtful = st.since !== null && incomplete;
    if (doubtful) {
      console.warn(`[connectors] template account ${this.account.id}: a full listing returned entries it did not describe; nothing was deleted for files it left out, and it is listed again in a day`);
    }
    const relistAfter = doubtful ? new Date(this.now() + RELIST_RETRY_MS).toISOString() : null;
    const rest: TemplateCursor = { v: 1, mode: "changes", token: changes, since: null, incomplete: false, relistAfter };
    // Only a listing that replaces earlier state and described every entry may say what is missing.
    const reconcile = st.since !== null && !incomplete ? { prefix: TEMPLATE_ITEM_PREFIX, unseenSince: st.since } : null;
    return { ok: true, items, deletions, checkpoint: JSON.stringify(rest), done: true, ...(reconcile ? { reconcile } : {}) };
  }

  /**
   * REPLACE with the smallest read that fails once the account has lost what
   * holds the item. With more than one drive, calendar or chat, name each in
   * containerKey, so that one that is gone does not speak for the others.
   */
  async proveContainer({ client }: ProofContext): Promise<ContainerVerdict> {
    return containerOpen(await client.get("/v1/files?limit=1"));
  }

  /**
   * Whether one missing file is gone. This API lists only the account's own
   * files, so nothing but a deletion answers 404. REPLACE where someone else
   * can take access away: there a 404 is `gone` only with `evidence`
   * "explicit", and "no_access" otherwise.
   */
  async proveGone({ client, externalId }: ProofContext): Promise<ProofVerdict> {
    const res = await client.get(`/v1/files/${encodeURIComponent(externalId.slice(TEMPLATE_ITEM_PREFIX.length))}`);
    const refused = proofRefusal(res);
    if (refused !== null) return refused;
    return { verdict: res.class !== "ok" || (isRecord(res.body) && res.body.removed === true) ? "gone" : "alive" };
  }

  /** One entry as an item: rendered, unchanged, skipped, failed, deleted, left out (null), or the response that stops the page. */
  private async item(client: ConnectorClient, externalId: string, id: string, entry: Json): Promise<Outcome> {
    if (entry.removed === true) return { deleted: externalId };
    if (entry.type === "folder") return null;
    // An entry the provider did not describe: failed without a hold (read again next run), and the listing deletes nothing.
    if (entry.type !== "file") {
      return { externalId, version: null, failure: { code: UNKNOWN_ENTRY, message: "the provider returned an entry without saying what it is; it is read again", holdNow: false } };
    }
    const name = str(entry.name) ?? "";
    const modified = str(entry.modified);
    const size = typeof entry.size === "number" ? entry.size : Number.NaN;
    const blocked = entry.download_blocked === true;
    // Everything that decides how the file is read is in the version, so a change to any of it re-reads the file.
    const version = shortHash([modified ?? "", String(size), name, blocked ? "blocked" : ""].join("|"));
    const fail = (code: string, message: string, holdNow: boolean): SyncItem => ({ externalId, version, failure: { code, message, holdNow } });
    const skip = (code: string, message: string): SyncItem => ({ externalId, version, skipped: { code, message } });

    if (modified === null || Number.isNaN(Date.parse(modified))) return fail("invalid_file", "the file has no valid modified time", true);
    if (blocked) return skip("download_blocked", "the file's owner does not allow it to be downloaded");
    const slug = driveFileSlug(this.ctx, externalId);
    if (this.engine !== null) {
      // Already stored at this version: sent without a body, so it is not downloaded again.
      const row = await getItem(this.engine, this.account.id, externalId);
      if (row !== null && row.external_version === version && settledOn(row, slug)) return { externalId, version, slug, unchanged: true };
      // Tried often enough at this version: named without its body, and the engine leaves its hold as it is.
      if (row !== null && row.external_version === version && triesSpent(row)) return fail(row.held_reason!, "the file could not be read at this version", true);
    }
    // Checked against the cap on every read, so raising the cap reads a file skipped under the old one.
    if (Number.isFinite(size) && size > this.limits.maxBytes) return skip("oversize", oversizeSkipMessage(this.limits.maxBytes));

    const res = await client.get(`/v1/files/${encodeURIComponent(id)}/content`, { binary: true, maxBytes: this.limits.maxBytes });
    // The feed still lists the file, so a failed read is not a deletion: it fails without a hold and the cursor waits.
    if (res.status === 404) return fail("not_found", "the file could not be read (HTTP 404); it is tried again", false);
    // By class, not status: a 403 that is a rate limit (classify.ts) must stop the page instead.
    if (res.status === 403 && res.class === "forbidden") return fail("forbidden", "the provider refused to read the file (HTTP 403); it is tried again", false);
    // Only a successful body past the cap says the file is too big; a capped error page says nothing about it.
    if (res.tooLarge === true && res.status >= 200 && res.status < 300) return skip("oversize", oversizeSkipMessage(this.limits.maxBytes));
    if (res.class !== "ok") return { response: res };
    if (!(res.body instanceof Uint8Array)) return { response: invalid(res, "file download") };

    const text = await fileText(res.body, name || "file.txt", this.limits);
    if (!text.ok && PERMANENT_EXTRACT.has(text.code)) return skip(`extract_${text.code}`, `the file could not be read (${text.code})`);
    if (!text.ok) return fail(`extract_${text.code}`, `the file could not be read (${text.code})`, extractFailureIsFinal(text.code));
    try {
      const page = renderDriveFile(this.ctx, {
        id: externalId, name, mimeType: "text/plain", createdTime: null, modifiedTime: modified,
        webViewLink: null, driveId: null, format: text.format, text: text.text, truncated: text.truncated === true,
      });
      return syncItemFromPage(page, version);
    } catch (e) {
      // The message can quote file text; only the error's kind is kept.
      return fail("render_failed", `the file could not be rendered (${e instanceof Error ? e.name : "error"})`, false);
    }
  }
}

export function templateAdapter(account: SyncAccount, opts: Partial<AdapterContext> = {}): SyncAdapter {
  return new TemplateAdapter(account, opts.now ?? Date.now, opts.env ?? process.env, opts.engine ?? null);
}

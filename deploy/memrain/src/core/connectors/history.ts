/**
 * How far back one account goes: what it chose, how far loading got, and what
 * a longer choice needs. The same for every service that reads by date
 * (ProviderService.history).
 *
 * The choice is stored on the account. Gmail keeps its own two settings and
 * its own loader (google/gmail-widen.ts); every other service stores the date
 * (`history_from`) and the shared loader (older.ts), or the calendars' own
 * cursors, bring the rest in. Mail older than the account's keep time would be
 * deleted again, so a longer history can also set that time (`retention_days`).
 */
import type { Engine } from "../engine/interface.ts";
import type { ConnectorAccount } from "./accounts.ts";
import { reopenDeletedMail, mailHistoryState } from "./google/gmail-widen.ts";
import { GMAIL_HISTORY_DAYS, GOOGLE_GMAIL_SERVICE, gmailHistoryDays } from "./google/gmail.ts";
import { OUTLOOK_MAIL_SERVICE } from "./microsoft/mail.ts";
import { folderOfStream, OUTLOOK_CHECK_STREAM, outlookFolderRef, parseFolderCheck } from "./microsoft/mail-folders.ts";
import { accountCursors, currentCursor, HISTORY_FROM, historyFrom, historyLow, keepEdge, olderCursorOf, olderStream } from "./older.ts";
import type { HistoryWindow, ProviderRegistry } from "./providers.ts";
import { accountKeepDays, GMAIL_RETENTION_DAYS, retentionDays } from "./retention.ts";
import type { SyncAdapter } from "./sync-engine.ts";
import { toSyncAccount } from "./runtime.ts";

const DAY_MS = 86_400_000;

export interface HistoryState {
  /** The start of the chosen history, else of what the first sync read or will read. */
  since: string;
  /** The days it was chosen or set to, for an account that has no fixed date. */
  days: number | null;
  /** Everything from this day on is loaded; null before the first sync. */
  reached: string | null;
  /** Something inside the chosen history is still to be loaded. */
  loading: boolean;
  /** Nothing older can be added to this account. */
  fixed: boolean;
  /** Days this account's items are kept after their last activity; null keeps them. */
  keep_days: number | null;
  choices: number[];
}

interface At { env: NodeJS.ProcessEnv; now: number }

/** How far back this account's service can go; null for one that reads everything at once. */
export function historyWindow(account: Pick<ConnectorAccount, "provider" | "services">, providers: ProviderRegistry): HistoryWindow | null {
  const services = (providers.get(account.provider) ?? providers.getApiKey(account.provider))?.services ?? {};
  for (const s of account.services) {
    const h = Object.hasOwn(services, s) ? services[s]!.history : "all";
    if (h !== "all") return h;
  }
  return null;
}

export const isGmail = (account: Pick<ConnectorAccount, "services">): boolean => account.services.includes(GOOGLE_GMAIL_SERVICE);

export const isOutlookMail = (account: Pick<ConnectorAccount, "services">): boolean => account.services.includes(OUTLOOK_MAIL_SERVICE);

/** Whether the mail a longer history adds is counted before it is loaded. */
export const countsMail = (account: Pick<ConnectorAccount, "services">): boolean => isGmail(account) || isOutlookMail(account);

const defaultDays = (account: ConnectorAccount, w: HistoryWindow): number => {
  const set = account.config["history_days"];
  return typeof set === "number" && Number.isInteger(set) && set > 0 ? set
    : account.member_id === null ? w.defaultDays : w.memberDefaultDays ?? w.defaultDays;
};

/** What a page of accounts shows without reading any cursor: the chosen date, else the days a first sync reads. */
export function historySetting(account: ConnectorAccount, providers: ProviderRegistry): { history_since: string | null; history_days: number } | null {
  const w = historyWindow(account, providers);
  if (w === null) return null;
  if (isGmail(account)) return { history_since: null, history_days: gmailHistoryDays(account.config) };
  const from = historyFrom(account.config);
  return { history_since: from === null ? null : new Date(from).toISOString(), history_days: defaultDays(account, w) };
}

/** The day a history of `days` starts on (ms). */
export const historyStart = (days: number, now: number): number => Math.floor((now - days * DAY_MS) / DAY_MS) * DAY_MS;

/** Whether a choice of `days` reaches further back than what the account has now. */
export function reachesFurther(account: ConnectorAccount, state: HistoryState, days: number, now: number): boolean {
  return isGmail(account) ? days > gmailHistoryDays(account.config) : historyStart(days, now) < Date.parse(state.since) - DAY_MS;
}

function adapterOf(engine: Engine, account: ConnectorAccount, providers: ProviderRegistry, { env, now }: At): SyncAdapter | null {
  const sync = toSyncAccount(account);
  const ctx = { env, engine, now: () => now };
  return providers.get(account.provider)?.sync?.adapter(sync, ctx) ?? providers.getApiKey(account.provider)?.sync.adapter(sync, ctx) ?? null;
}

/** Where everything is loaded back to (ms), and whether older items are still wanted; null before the first sync. */
async function loadedBack(engine: Engine, account: ConnectorAccount, w: HistoryWindow, providers: ProviderRegistry, at: At): Promise<{ from: number; loading: boolean } | null> {
  const adapter = adapterOf(engine, account, providers, at);
  const older = adapter?.older;
  if (adapter === null || older === undefined) return null;
  const cursors = await accountCursors(engine, account.id);
  const known = [...cursors.keys()].filter((s) => !s.startsWith(olderStream("")));
  const named = new Set(adapter.streams(toSyncAccount(account)));
  // Streams found at the provider (every Slack conversation) are known here by their cursors.
  // A chosen mail folder deleted in Outlook has nothing to wait for; it goes on if it is restored.
  const { gone } = parseFolderCheck(cursors.get(OUTLOOK_CHECK_STREAM) ?? null);
  const streams = (adapter.discoverStreams === undefined ? known.filter((s) => named.has(s)) : known)
    .filter((s) => !gone.includes(outlookFolderRef(folderOfStream(s) ?? "")));
  const low = historyLow(account, w.kind, at.env, at.now);
  const edge = keepEdge(account, w.kind, at.env, at.now);
  let from: number | null = null;
  let loading = false;
  for (const stream of streams) {
    const stored = await olderCursorOf(cursors, stream, older);
    if (stored === null) continue;
    const { covered } = currentCursor(stored, edge, null);
    from = Math.max(from ?? 0, covered);
    if (low !== null && low < covered - DAY_MS) loading = true;
  }
  return from === null ? null : { from, loading };
}

export async function historyState(engine: Engine, account: ConnectorAccount, w: HistoryWindow, providers: ProviderRegistry, at: At): Promise<HistoryState> {
  const choices = [...w.choices];
  if (isGmail(account)) {
    const mail = await mailHistoryState(engine, account, at);
    return { ...mail, since: new Date(at.now - mail.days * DAY_MS).toISOString(), choices };
  }
  const back = await loadedBack(engine, account, w, providers, at);
  const chosen = historyLow(account, w.kind, at.env, at.now);
  const days = defaultDays(account, w);
  // Without a choice the first sync read its usual days, also where the cursor cannot say so (Fireflies).
  const usual = Math.max(at.now - days * DAY_MS, keepEdge(account, w.kind, at.env, at.now));
  return {
    since: new Date(chosen ?? Math.min(back?.from ?? usual, usual)).toISOString(),
    days: chosen === null && back === null ? days : null,
    reached: back === null ? null : new Date(Math.min(back.from, at.now)).toISOString(),
    loading: back?.loading ?? false,
    fixed: false,
    keep_days: retentionDays(w.kind, accountKeepDays(w.kind, account.config), at.env),
    choices,
  };
}

/** The settings that store a history of `days`, with the keep time when it has to grow. */
export function historyPatch(account: ConnectorAccount, days: number, keep: number | null, now: number): Record<string, unknown> {
  const gmail = isGmail(account);
  return {
    ...(gmail ? { [GMAIL_HISTORY_DAYS]: days } : { [HISTORY_FROM]: new Date(historyStart(days, now)).toISOString() }),
    ...(keep === null ? {} : { [gmail ? GMAIL_RETENTION_DAYS : "retention_days"]: keep }),
  };
}

/** What has to happen to the cursors before a longer history is saved, with the account's row locked and its old settings. */
export async function beforeLonger(tx: Engine, account: ConnectorAccount, at: At): Promise<void> {
  // The shared loader keeps its cursors at the keep time's edge by itself (older.ts currentCursor).
  if (isGmail(account)) await reopenDeletedMail(tx, account, at);
}

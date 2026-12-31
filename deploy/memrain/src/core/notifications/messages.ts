/**
 * What a chat channel says about a notification: one short sentence and a
 * link into the admin. Built from labels only — a connector's name, the
 * member whose account it is, a count, hours, gigabytes — never from brain
 * content, a mailbox address, a subject or an error body. The detail stays
 * behind the link.
 */
import type { Engine } from "../engine/interface.ts";
import { getFolderSource } from "../folder-source.ts";
import { endingSecrets } from "../connectors/oauth-clients.ts";
import { activeMsBetween, alertConfig, diskFree, failedJobCount, type StatfsFn } from "./health.ts";
import type { NotificationKind } from "./store.ts";
import { absoluteNotificationLink } from "./webhook.ts";

/** The sentence for a kind when nothing more is known. */
export const KIND_LABELS: Record<NotificationKind, string> = {
  needs_reconnect: "A connector needs to be reconnected",
  deletions_held: "A connector has pages that wait to be kept or removed",
  items_held: "Some connector items are held",
  spend_path_paused: "A spend path was paused",
  daemon_auto_paused: "A daemon was paused after repeated failures",
  write_gate_hold: "Writes are held for review",
  oauth_client_rejected: "A provider refused an OAuth app",
  provider_access_open: "Access at a provider still needs to be ended",
  email_bouncing: "A digest email address keeps refusing mail and was paused",
  access_ending: "A connector's access ends soon",
  webhook_failing: "VoiceNotes meetings are not saved",
  connector_stalled: "A connector stopped syncing",
  telegram_webhook_lost: "Telegram is not delivering messages to Memrain",
  jobs_failing: "Many background jobs are failing",
  disk_low: "Server disk is almost full",
  source_unread: "A source holds documents no chat can read",
  client_secret_ending: "The client secret of an OAuth app ends soon",
  folder_stopped: "A folder on the server needs attention",
};

const RECOVERY_LABELS: Record<NotificationKind, string> = {
  needs_reconnect: "The connector is connected again",
  deletions_held: "No pages of the connector wait for an answer any more",
  items_held: "The held connector items were dealt with",
  spend_path_paused: "The paused spend path runs again",
  daemon_auto_paused: "The paused daemon runs again",
  write_gate_hold: "The held writes were reviewed",
  oauth_client_rejected: "The provider accepts the OAuth app again",
  provider_access_open: "The access at the provider was marked done",
  email_bouncing: "The paused digest email address was dealt with",
  access_ending: "The connector's access was renewed or ended by you",
  webhook_failing: "VoiceNotes meetings are saved again",
  connector_stalled: "The connector syncs again",
  telegram_webhook_lost: "Telegram delivers messages to Memrain again",
  jobs_failing: "Background jobs run normally again",
  disk_low: "Server disk has room again",
  source_unread: "Every source with documents is readable again",
  client_secret_ending: "The ending client secret was dealt with",
  folder_stopped: "The folder on the server is read normally again",
};

const PROVIDERS: Record<string, string> = { google: "Google", microsoft: "Microsoft", slack: "Slack", fireflies: "Fireflies", github: "GitHub" };
const SERVICE_NAMES: Record<string, string> = {
  "google:mailbox": "Gmail",
  "google:calendar": "Google Calendar",
  "google:drive": "Google Drive",
  "microsoft:mailbox": "Outlook mail",
  "microsoft:calendar": "Outlook calendar",
  "microsoft:drive": "OneDrive",
  "microsoft:chat": "Teams chat",
  "microsoft:meeting": "Teams transcripts",
  "slack:chat": "Slack",
};

/** "Google Drive", "Gmail", or the provider's name: what the owner calls the connector. */
export function connectorName(provider: string, sourceKind: string, services: readonly string[] = []): string {
  if (provider === "microsoft" && services.includes("sharepoint")) return services.includes("onedrive") ? "OneDrive and SharePoint" : "SharePoint";
  return SERVICE_NAMES[`${provider}:${sourceKind}`] ?? PROVIDERS[provider] ?? "A connector";
}

export interface MessageOptions {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  statfs?: StatfsFn;
}

const HOOK_WHY: Record<string, string> = {
  missing: "the bot has no webhook",
  elsewhere: "the bot's webhook points somewhere else",
  failing: "Telegram reports failed deliveries",
};

const HOUR_MS = 3_600_000;
const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);

const PLAIN_NAME = /^[\p{L}\p{N}][\p{L}\p{N} .'_-]{0,63}$/u;

interface ConnectorParts {
  name: string;
  /** The member who connected the account, by display name or id; null for the owner's own. */
  member: string | null;
  since: string | null;
  synced: boolean;
}

async function connectorParts(engine: Engine, accountId: string): Promise<ConnectorParts | null> {
  if (!/^[0-9a-f-]{36}$/i.test(accountId)) return null;
  // scope: operator-only the owner's alert names the connector by provider and kind and its member by name, never by address
  const r = await engine.query<{
    provider: string; kind: string; services: string[]; member_id: string | null; display_name: string | null; since: string | null; last_success_at: string | null;
  }>(
    `SELECT a.provider, s.kind, a.services, a.member_id, m.display_name,
            GREATEST(a.last_success_at, a.updated_at, a.created_at)::text AS since,
            a.last_success_at::text AS last_success_at
       FROM connector_accounts a JOIN sources s ON s.id = a.source_id
       LEFT JOIN members m ON m.id = a.member_id
      WHERE a.id = $1`,
    [accountId],
  );
  const row = r.rows[0];
  if (!row) return null;
  // A display name goes out to chat channels as is, so only a plain one; otherwise the member's id.
  const shown = row.display_name?.trim() ?? "";
  const member = row.member_id === null ? null : PLAIN_NAME.test(shown) ? shown : row.member_id;
  return { name: connectorName(row.provider, row.kind, row.services), member, since: row.since, synced: row.last_success_at !== null };
}

/** "Gmail", or "zoe's Gmail" for a member's account. */
const whose = (c: ConnectorParts) => (c.member === null ? c.name : `${c.member}'s ${c.name}`);

/**
 * What each of these notifications is about, in words, for the owner's own
 * list: the account by its service and member, the former member, the digest,
 * the bot, or whose private space it is. Never an address. One it has no words
 * for is left out: a task, a paid feature and a shared source are named by the
 * page, and an account that is gone has no name left.
 */
export async function notificationLabels(engine: Engine, ids: readonly number[]): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  // scope: operator-only names for the owner's own list of problems; services, kinds and members' names, no content and no address
  const r = await engine.query<{
    id: number; kind: NotificationKind; ref: string; provider: string | null; source_kind: string | null; services: string[] | null;
    member: string | null; space: string | null; bot: string | null; digest: boolean;
  }>(
    `SELECT n.id::int AS id, n.kind, n.ref, a.provider, s.kind AS source_kind, a.services,
            COALESCE(NULLIF(trim(m.display_name), ''), m.id) AS member,
            COALESCE(ms.kind, CASE WHEN own.id IS NOT NULL THEN 'private space' END) AS space,
            b.bot_username AS bot, d.id IS NOT NULL AS digest
       FROM (SELECT id, kind, ref, CASE kind WHEN 'webhook_failing' THEN substr(ref, length('voicenotes:') + 1)
                                             WHEN 'write_gate_hold' THEN ref WHEN 'source_unread' THEN ref END AS about
               FROM notifications WHERE id = ANY($1::bigint[])) n
       LEFT JOIN connector_accounts a ON a.id::text = n.ref
       LEFT JOIN sources s ON s.id = a.source_id
       LEFT JOIN digest_destinations d ON n.kind = 'email_bouncing' AND d.id::text = n.ref
       LEFT JOIN telegram_bot b ON n.kind = 'telegram_webhook_lost' AND b.bot_id::text = n.ref
       LEFT JOIN member_sources ms ON ms.source_id = n.about
       LEFT JOIN members own ON own.personal_source_id = n.about
       LEFT JOIN members m ON m.id = CASE n.kind
              WHEN 'provider_access_open' THEN regexp_replace(n.ref, '^(app:)?(.*):[^:]*$', '\\2')
              WHEN 'email_bouncing' THEN substr(d.recipient, length('member:') + 1)
              ELSE COALESCE(a.member_id, ms.member_id, own.id) END`,
    [[...ids]],
  );
  const labels = new Map<number, string>();
  for (const row of r.rows) {
    const provider = row.ref.slice(row.ref.lastIndexOf(":") + 1);
    const thing = row.provider !== null ? connectorName(row.provider, row.source_kind ?? "", row.services ?? [])
      : row.kind === "provider_access_open" ? PROVIDERS[provider] ?? provider
      : row.digest ? "morning digest"
      : row.kind === "webhook_failing" && row.member !== null ? "VoiceNotes"
      : row.space;
    if (row.bot !== null) labels.set(Number(row.id), `@${row.bot}`);
    else if (thing !== null) labels.set(Number(row.id), row.member !== null ? `${row.member}'s ${thing}` : row.digest ? "Your own morning digest" : thing);
  }
  return labels;
}

/** The sentences of a member's account that are not connector_stalled; the owner's own keep the plain labels. */
const MEMBER_ACCOUNT_SENTENCES: Partial<Record<NotificationKind, { alert: (name: string) => string; recovery: (name: string) => string }>> = {
  needs_reconnect: { alert: (n) => `${n} needs to be reconnected`, recovery: (n) => `${n} is connected again` },
  deletions_held: { alert: (n) => `${n} has pages that wait to be kept or removed`, recovery: (n) => `No pages of ${n} wait for an answer any more` },
  items_held: { alert: (n) => `Some of ${n} items are held`, recovery: (n) => `The held ${n} items were dealt with` },
  access_ending: { alert: (n) => `${n} access ends soon`, recovery: (n) => `${n} access was renewed or ended` },
};

/** The alert or recovery sentence for one notification, without the trailing period. */
export async function notificationSentence(
  engine: Engine,
  n: { kind: NotificationKind; ref: string },
  event: "alert" | "recovery",
  opts: MessageOptions = {},
): Promise<string> {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const recovery = event === "recovery";
  switch (n.kind) {
    case "webhook_failing": {
      if (recovery) return RECOVERY_LABELS.webhook_failing;
      return `VoiceNotes meetings are not saved: the last ${alertConfig(env).webhookFailingCount} recordings failed`;
    }
    case "connector_stalled": {
      const c = await connectorParts(engine, n.ref);
      if (c === null) return recovery ? RECOVERY_LABELS.connector_stalled : KIND_LABELS.connector_stalled;
      if (recovery) return `${whose(c)} sync works again`;
      const since = c.since === null ? Number.NaN : Date.parse(c.since);
      const hours = Number.isFinite(since) ? Math.floor(activeMsBetween(since, now.getTime(), 30 * 24 * HOUR_MS, env) / HOUR_MS) : null;
      if (hours === null) return `${whose(c)} sync stopped working`;
      return c.synced
        ? `${whose(c)} sync has not worked for ${hours} hours`
        : `${whose(c)} has not synced once in the ${hours} hours since it was set up`;
    }
    case "needs_reconnect":
    case "deletions_held":
    case "items_held":
    case "access_ending": {
      const c = await connectorParts(engine, n.ref);
      if (c !== null && c.member !== null) return MEMBER_ACCOUNT_SENTENCES[n.kind]![event](whose(c));
      return recovery ? RECOVERY_LABELS[n.kind] : KIND_LABELS[n.kind];
    }
    case "jobs_failing": {
      if (recovery) return RECOVERY_LABELS.jobs_failing;
      const count = await failedJobCount(engine, new Date(now.getTime() - HOUR_MS));
      return `${count} background jobs failed in the last hour`;
    }
    case "telegram_webhook_lost": {
      if (recovery) return RECOVERY_LABELS.telegram_webhook_lost;
      const r = await engine.query<{ hook_state: string | null }>(`SELECT hook_state FROM telegram_bot WHERE id = 1`);
      const why = HOOK_WHY[r.rows[0]?.hook_state ?? ""];
      return why ? `${KIND_LABELS.telegram_webhook_lost}: ${why}` : KIND_LABELS.telegram_webhook_lost;
    }
    case "disk_low": {
      const free = await diskFree(n.ref, opts.statfs);
      const tail = free === null ? "" : `: ${gb(free.free_bytes)} GB free`;
      return `${recovery ? RECOVERY_LABELS.disk_low : KIND_LABELS.disk_low}${tail}`;
    }
    case "source_unread":
      return recovery ? `An app can read source ${n.ref} again, or it was marked private` : `No app can read source ${n.ref}`;
    case "provider_access_open": {
      // `app:<member>:<provider>`: the grant an OAuth app held before a reconnect moved the account to another app. Both
      // parts are ids, never an address.
      const name = PROVIDERS[n.ref.slice(n.ref.lastIndexOf(":") + 1)] ?? n.ref.slice(n.ref.lastIndexOf(":") + 1);
      if (n.ref.startsWith("app:")) {
        return recovery ? `The old OAuth app's ${name} access was marked done` : `End an old OAuth app's ${name} access: Memrain could not do it itself`;
      }
      return recovery ? `The ${name} access was marked done` : `End a ${name} access: Memrain could not do it itself`;
    }
    case "client_secret_ending": {
      const app = `your ${PROVIDERS[n.ref] ?? "own OAuth"} app`;
      if (recovery) return `The ending client secret of ${app} was dealt with`;
      const secret = (await endingSecrets(engine, now)).find(s => s.provider === n.ref);
      if (!secret) return KIND_LABELS.client_secret_ending;
      const day = new Date(secret.ends_on).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
      return secret.ends_on > now.toISOString().slice(0, 10)
        ? `The client secret of ${app} ends on ${day}; its accounts stop syncing then`
        : `The client secret of ${app} ended on ${day}; its accounts cannot sync until you save a new one`;
    }
    case "folder_stopped": {
      const at = n.ref.indexOf(":");
      const [what, id] = [n.ref.slice(0, at), n.ref.slice(at + 1)];
      const folder = await getFolderSource(engine, id);
      if (folder === null) return recovery ? `Folder ${id} is no longer read` : KIND_LABELS.folder_stopped;
      if (what === "held") {
        if (recovery) return `The missing files of folder ${id} were dealt with`;
        const count = Number(folder.last_result?.["deletions_held"] ?? 0);
        return `${count > 0 ? count : "Many"} files are gone from folder ${id}; Memrain kept their pages`;
      }
      if (recovery) return `Folder ${id} can be read again`;
      const hours = Math.floor((now.getTime() - Date.parse(String(folder.last_result?.["offline_since"]))) / HOUR_MS);
      return `Folder ${id} on the server has not been readable${Number.isFinite(hours) ? ` for ${hours} hours` : ""}`;
    }
    default:
      return recovery ? RECOVERY_LABELS[n.kind] : KIND_LABELS[n.kind] ?? n.kind;
  }
}

/** The whole chat message: "Memrain: <sentence>." and the admin link on its own line. */
export async function notificationText(
  engine: Engine,
  n: { id: number; kind: NotificationKind; ref: string },
  event: "alert" | "recovery",
  publicUrl: string | undefined,
  opts: MessageOptions = {},
): Promise<string> {
  return `Memrain: ${await notificationSentence(engine, n, event, opts)}.\n${absoluteNotificationLink(n.id, publicUrl)}`;
}

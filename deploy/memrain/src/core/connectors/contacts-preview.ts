/**
 * What a contacts account's first sync would do, counted without writing
 * anything, and the checks a confirmation passes: one set for the command
 * line (commands/connectors-contacts.ts) and the admin (http/admin-connectors.ts).
 */
import { createHash } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import type { ConnectorAccount } from "./accounts.ts";
import type { ConnectorClient } from "./client.ts";
import { classifyContacts, listContactReviews, type ContactReview } from "./contacts.ts";
import { CONTACTS_CONFIRMED, CONTACTS_STREAM, GOOGLE_CONTACTS_SERVICE } from "./google/contacts.ts";
import { OUTLOOK_CONTACTS_SERVICE } from "./microsoft/contacts.ts";
import type { SyncAccount, SyncAdapter } from "./sync-engine.ts";

/** Listing pages read at most; past this the dry run is incomplete and cannot be applied. */
export const MAX_CONTACT_PAGES = 100;
/** Contacts looked up in the brain at a time: two statements a batch, however many contacts it holds. */
const LOOKUP_BATCH = 500;
/** The shape of `plan_hash`: what a confirmation is checked for before anything is listed. */
export const PLAN_HASH_RE = /^[0-9a-f]{16}$/;

export interface ContactsPreview {
  account_id: string;
  confirmed: boolean;
  contacts: number;
  would_create: number;
  would_update: number;
  would_link: number;
  ambiguous: number;
  no_match: number;
  no_keys: number;
  failed: number;
  /** The provider listed an entry the adapter could not name: the counts may be short. */
  incomplete: boolean;
  truncated: boolean;
  plan_hash: string;
  reviews_waiting: ContactReview[];
}

export function isContactsAccount(account: Pick<ConnectorAccount, "provider" | "services">): boolean {
  return (account.provider === "google" && account.services.includes(GOOGLE_CONTACTS_SERVICE))
    || (account.provider === "microsoft" && account.services.includes(OUTLOOK_CONTACTS_SERVICE));
}

/** List the address book through the account's own adapter and say what the first sync would do. */
export async function previewContacts(engine: Engine, adapter: SyncAdapter, client: ConnectorClient, account: SyncAccount): Promise<ContactsPreview> {
  const p: ContactsPreview = {
    account_id: account.id, confirmed: account.config?.[CONTACTS_CONFIRMED] === true, contacts: 0, would_create: 0, would_update: 0,
    would_link: 0, ambiguous: 0, no_match: 0, no_keys: 0, failed: 0, incomplete: false, truncated: true, plan_hash: "", reviews_waiting: [],
  };
  const plan: string[] = [];
  const waiting: Array<{ slug: string; title: unknown; body: unknown; emails: unknown[]; phones: unknown[] }> = [];
  const lookUp = async (batch: typeof waiting) => {
    const rows = await engine.query<{ slug: string }>(
      `SELECT slug FROM pages WHERE slug = ANY($1::text[]) AND source_id = $2 AND deleted_at IS NULL`, [batch.map((c) => c.slug), account.sourceId],
    );
    const stored = new Set(rows.rows.map((r) => r.slug));
    const verdicts = await classifyContacts(engine, batch);
    batch.forEach((c, i) => {
      const v = verdicts[i]!;
      const exists = stored.has(c.slug);
      if (exists) p.would_update++;
      else p.would_create++;
      if (v.outcome === "linked") p.would_link++;
      else if (v.outcome === "ambiguous") p.ambiguous++;
      else if (v.outcome === "none") p.no_match++;
      else p.no_keys++;
      // The page as it would be written is part of what is approved, not only its identity.
      const page = createHash("sha256").update(JSON.stringify([c.title, c.body, exists])).digest("hex");
      plan.push(JSON.stringify([c.slug, page, v.outcome, v.outcome === "linked" ? v.person : v.outcome === "ambiguous" ? v.candidates : null]));
    });
  };
  let cursor: string | null = null;
  for (let page = 0; page < MAX_CONTACT_PAGES; page++) {
    const r = await adapter.page({ client, account, stream: CONTACTS_STREAM, cursor, page });
    if (!r.ok) throw new Error(`the provider refused the listing (${r.response.error ?? `HTTP ${r.response.status}`})`);
    for (const item of r.items) {
      if (item.failure !== undefined) {
        p.failed++;
        continue;
      }
      if (item.unchanged || item.skipped !== undefined) continue;
      p.contacts++;
      const truth = item.truth ?? {};
      waiting.push({
        slug: item.slug, title: item.title, body: item.body,
        emails: Array.isArray(truth["emails"]) ? truth["emails"] : [], phones: Array.isArray(truth["phones"]) ? truth["phones"] : [],
      });
    }
    while (waiting.length >= LOOKUP_BATCH) await lookUp(waiting.splice(0, LOOKUP_BATCH));
    if (r.checkpoint !== null && (JSON.parse(r.checkpoint) as { incomplete?: unknown }).incomplete === true) p.incomplete = true;
    if (r.done) {
      p.truncated = false;
      break;
    }
    cursor = r.checkpoint;
  }
  if (waiting.length > 0) await lookUp(waiting);
  plan.sort();
  p.plan_hash = createHash("sha256").update(plan.join("\n")).digest("hex").slice(0, 16);
  p.reviews_waiting = await listContactReviews(engine, account.sourceId);
  return p;
}

/** Why a preview may not be confirmed with this hash; null when it may. */
export function confirmRefusal(p: ContactsPreview, planHash: string | undefined): { code: "too_many" | "incomplete" | "stale_plan"; message: string } | null {
  if (p.truncated) return { code: "too_many", message: `the listing is incomplete (over ${MAX_CONTACT_PAGES} pages); nothing was changed` };
  if (p.incomplete || p.failed > 0) {
    return { code: "incomplete", message: "the listing held contacts the connector could not read; nothing was changed, run the dry run again later" };
  }
  if (p.plan_hash !== planHash) return { code: "stale_plan", message: "stale plan hash: the address book or the brain changed since the dry run; run it again" };
  return null;
}

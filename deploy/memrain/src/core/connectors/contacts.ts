/**
 * Identity links for contacts sources (Google Contacts, Outlook contacts).
 *
 * Each contact is a person page of its own (render.ts renderContact), in an
 * owner-only `contacts` source (migration 234). After a contact page is
 * written, it is linked to the brain's own person page for that human, by
 * one rule only: the person page is the single live `people/` page, outside
 * any contacts source, that declares one of the contact's addresses or
 * phone numbers (as an alias, or in its `email`, `emails`, `phone` or
 * `phones` fields). Never by name.
 *
 *   - exactly one such page: the contact page gets a `same_as` link to it,
 *     owned by the contact page (`origin_slug`, `link_source = 'contacts'`)
 *     and stored in the contacts source, so only the owner reads it;
 *   - two or more: no link; the contact waits in contact_identity_reviews
 *     for the owner (`memrain connectors contacts <account>` lists them);
 *   - none: no link; the contact page stands as the person page.
 *
 * A role mailbox (info@, team@ ...) is not a key: it names a desk, not a
 * person. Rechecked on every write of the contact and after every sync of
 * its account, so a link that stopped holding goes, a match that appeared is
 * linked and a review that resolved leaves the list; a contact deleted
 * upstream loses both (onContactDeleted).
 */
import type { Engine } from "../engine/interface.ts";
import { ROLE_MAILBOXES } from "../entity-duplicates.ts";
import { phoneKey } from "./render.ts";

export const CONTACTS_LINK_SOURCE = "contacts";
export const CONTACT_LINK_TYPE = "same_as";
/** Candidates kept per review; past it the contact is still a review, its list cut. */
const MAX_CANDIDATES = 20;

export type ContactIdentity =
  | { outcome: "linked"; person: string }
  | { outcome: "ambiguous"; candidates: string[] }
  | { outcome: "none" }
  | { outcome: "no_keys" };

/** The keys a contact matches on: personal addresses, and phone keys. */
export function identityKeys(emails: readonly unknown[], phones: readonly unknown[]): { emails: string[]; phones: string[] } {
  const e = emails.filter((v): v is string => typeof v === "string").map((v) => v.trim().toLowerCase())
    .filter((v) => /^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$/.test(v) && !ROLE_MAILBOXES.has(v.slice(0, v.indexOf("@"))));
  const p = phones.filter((v): v is string => typeof v === "string").map(phoneKey).filter((v): v is string => v !== null);
  return { emails: [...new Set(e)], phones: [...new Set(p)] };
}

/** SQL: every key (`d.kind`, `d.key`) a live person page `p` declares, outside contacts sources and members' own sources. */
const DECLARED_KEYS = `FROM pages p
    CROSS JOIN LATERAL (
      SELECT 'e' AS kind, pa.alias_norm AS key FROM page_aliases pa WHERE pa.slug = p.slug AND pa.source_id = p.source_id
      UNION ALL
      SELECT 'p', regexp_replace(pa.alias_norm, '\\D', '', 'g') FROM page_aliases pa
       WHERE pa.slug = p.slug AND pa.source_id = p.source_id AND pa.alias_norm ~ '^[+0-9 ().-]+$'
      UNION ALL
      SELECT 'e', lower(btrim(p.compiled_truth->>'email'))
      UNION ALL
      SELECT 'p', regexp_replace(p.compiled_truth->>'phone', '\\D', '', 'g')
      UNION ALL
      SELECT 'e', lower(btrim(v)) FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(p.compiled_truth->'emails') = 'array' THEN p.compiled_truth->'emails' ELSE '[]'::jsonb END) v
      UNION ALL
      SELECT 'p', regexp_replace(v, '\\D', '', 'g') FROM jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(p.compiled_truth->'phones') = 'array' THEN p.compiled_truth->'phones' ELSE '[]'::jsonb END) v
    ) d
    WHERE p.deleted_at IS NULL AND p.slug LIKE 'people/%'
      AND NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND s.kind = 'contacts')
      AND NOT EXISTS (SELECT 1 FROM member_sources ms WHERE ms.source_id = p.source_id)
      AND NOT EXISTS (SELECT 1 FROM members m WHERE m.personal_source_id = p.source_id)
      AND NOT EXISTS (SELECT 1 FROM member_handovers t WHERE t.personal_source_id = p.source_id AND t.policy = 'transfer' AND t.state = 'applied')`;

/**
 * For each contact's keys, the live person pages that declare any of them,
 * outside contacts sources, sorted; at most MAX_CANDIDATES + 1 each. One
 * statement for the whole batch: callers bound it.
 */
async function candidatesFor(engine: Engine, contacts: ReadonlyArray<{ emails: string[]; phones: string[] }>): Promise<string[][]> {
  const emails = [...new Set(contacts.flatMap((c) => c.emails))];
  const phones = [...new Set(contacts.flatMap((c) => c.phones))];
  if (emails.length === 0 && phones.length === 0) return contacts.map(() => []);
  // scope: operator-only the owner's own contacts source is matched against the owner's person pages
  const r = await engine.query<{ slug: string; kind: "e" | "p"; key: string }>(
    `SELECT DISTINCT p.slug, d.kind, d.key ${DECLARED_KEYS}
        AND ((d.kind = 'e' AND d.key = ANY($1::text[])) OR (d.kind = 'p' AND d.key = ANY($2::text[])))
      ORDER BY p.slug`,
    [emails, phones],
  );
  // The slugs' own order, so a contact's candidates read the same whatever it was batched with.
  const order = new Map<string, number>();
  const declaring = new Map<string, Set<string>>();
  for (const row of r.rows) {
    if (!order.has(row.slug)) order.set(row.slug, order.size);
    const key = row.kind + row.key;
    declaring.set(key, (declaring.get(key) ?? new Set()).add(row.slug));
  }
  return contacts.map((c) => {
    const slugs = new Set([...c.emails.map((k) => `e${k}`), ...c.phones.map((k) => `p${k}`)].flatMap((k) => [...(declaring.get(k) ?? [])]));
    return [...slugs].sort((x, y) => order.get(x)! - order.get(y)!).slice(0, MAX_CANDIDATES + 1);
  });
}

/** The candidates of one contact's keys (candidatesFor). */
export async function identityCandidates(engine: Engine, keys: { emails: string[]; phones: string[] }): Promise<string[]> {
  return (await candidatesFor(engine, [keys]))[0]!;
}

/** What the rule says for each contact with these values, in one statement. Reads only. */
export async function classifyContacts(
  engine: Engine,
  contacts: ReadonlyArray<{ emails: readonly unknown[]; phones: readonly unknown[] }>,
): Promise<ContactIdentity[]> {
  const keys = contacts.map((c) => identityKeys(c.emails, c.phones));
  const found = await candidatesFor(engine, keys);
  return keys.map((k, i): ContactIdentity => {
    const candidates = found[i]!;
    if (k.emails.length === 0 && k.phones.length === 0) return { outcome: "no_keys" };
    if (candidates.length === 1) return { outcome: "linked", person: candidates[0]! };
    if (candidates.length > 1) return { outcome: "ambiguous", candidates: candidates.slice(0, MAX_CANDIDATES) };
    return { outcome: "none" };
  });
}

/**
 * Settle one contact page's identity after it was written: link, list for
 * review, or neither, replacing whatever this rule recorded for it before.
 * `fence` runs first in the transaction, and writes nothing when it throws.
 */
export async function settleContactIdentity(
  engine: Engine,
  page: { slug: string; sourceId: string; truth: Record<string, unknown> },
  fence?: (tx: Engine) => Promise<void>,
): Promise<ContactIdentity> {
  const emails = Array.isArray(page.truth["emails"]) ? page.truth["emails"] : [];
  const phones = Array.isArray(page.truth["phones"]) ? page.truth["phones"] : [];
  const verdict = (await classifyContacts(engine, [{ emails, phones }]))[0]!;
  const person = verdict.outcome === "linked" ? verdict.person : null;
  await engine.transaction(async (tx) => {
    await fence?.(tx);
    await tx.query(
      `DELETE FROM links WHERE source_slug = $1 AND source_id = $2 AND origin_slug = $1 AND link_source = '${CONTACTS_LINK_SOURCE}'
          AND ($3::text IS NULL OR target_slug <> $3)`,
      [page.slug, page.sourceId, person],
    );
    if (person !== null) {
      await tx.query(
        `INSERT INTO links (source_slug, target_slug, type, inferred_confidence, link_kind, origin_slug, origin_field,
                            resolution_type, link_source, source_id)
         VALUES ($1, $2, '${CONTACT_LINK_TYPE}', 1.0, 'plain', $1, 'emails_phones', 'qualified', '${CONTACTS_LINK_SOURCE}', $3)
         ON CONFLICT (source_slug, target_slug, type, source_id, link_source) DO NOTHING`,
        [page.slug, person, page.sourceId],
      );
    }
    if (verdict.outcome === "ambiguous") {
      await tx.query(
        `INSERT INTO contact_identity_reviews (source_id, contact_slug, candidates, updated_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (source_id, contact_slug) DO UPDATE SET candidates = EXCLUDED.candidates, updated_at = now()`,
        [page.sourceId, page.slug, verdict.candidates],
      );
    } else {
      await tx.query(`DELETE FROM contact_identity_reviews WHERE source_id = $1 AND contact_slug = $2`, [page.sourceId, page.slug]);
    }
  });
  return verdict;
}

/**
 * Settle every contact of a source again: the person pages they match may
 * have changed since the contact last did (an address removed, a page that
 * now declares it, a second page declaring it), and an unchanged contact is
 * not written again. Run after each sync of a contacts account, in slug
 * order, at most `limit` contacts a run; a new pass starts only when the
 * addresses and phones the person pages declare changed since the last began.
 * Returns how many it rechecked. `fence` is the sync run's: it is checked in
 * the transaction of every write, and throws RunEnded once the run is over.
 */
export async function resettleContactIdentities(engine: Engine, sourceId: string, fence?: (tx: Engine) => Promise<void>, limit = 2000): Promise<number> {
  const write = (sql: string, params: unknown[]) => engine.transaction(async (tx) => {
    await fence?.(tx);
    await tx.query(sql, params);
  });
  const setConfig = (values: Record<string, string>) => write(
    `INSERT INTO config (key, value, updated_at) SELECT k, v, now() FROM unnest($1::text[], $2::text[]) AS t(k, v)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [Object.keys(values), Object.values(values)],
  );
  // A contact page gone without its cleanup (a crash after the soft delete, a purge) loses its link and review here.
  await write(
    `DELETE FROM links l WHERE l.source_id = $1 AND l.link_source = '${CONTACTS_LINK_SOURCE}' AND l.origin_slug = l.source_slug
        AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.slug = l.source_slug AND p.source_id = l.source_id AND p.deleted_at IS NULL)`,
    [sourceId],
  );
  await write(
    `DELETE FROM contact_identity_reviews r WHERE r.source_id = $1
        AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.slug = r.contact_slug AND p.source_id = r.source_id AND p.deleted_at IS NULL)`,
    [sourceId],
  );
  // A larger address book is covered over several syncs: each picks up after the last slug the one before reached.
  const key = `contacts.resettle_after.${sourceId}`;
  const after = (await engine.query<{ value: string }>(`SELECT value FROM config WHERE key = $1`, [key])).rows[0]?.value ?? "";
  // A full pass is repeated only once the keys it matches against changed since the last one began: person pages are
  // written all day, and a sync every few minutes must not re-match a whole address book for nothing. The keys
  // themselves, not the newest date, so a page purged outright is noticed too.
  const markKey = `contacts.resettle_mark.${sourceId}`;
  const mark = (await engine.query<{ m: string | null }>(
    // scope: operator-only the owner's contacts are matched against the owner's person pages
    `SELECT md5(string_agg(k, chr(10) ORDER BY k)) AS m FROM (
       SELECT DISTINCT p.slug || ' ' || d.kind || d.key AS k ${DECLARED_KEYS}
          AND ((d.kind = 'e' AND d.key LIKE '%@%') OR (d.kind = 'p' AND length(d.key) >= 7))) t`,
  )).rows[0]?.m ?? "";
  const last = (await engine.query<{ value: string }>(`SELECT value FROM config WHERE key = $1`, [markKey])).rows[0]?.value;
  if (after === "") {
    if (last === mark) return 0;
    // The pass starts before the first contact's slug, not at "": cut short, it goes on next time instead of counting as done.
    await setConfig({ [key]: "people/contact-", [markKey]: mark });
  } else if (last !== mark) {
    // The keys changed in the middle of a pass: another one follows, also when they change back before it.
    await setConfig({ [markKey]: "changed" });
  }
  const r = await engine.query<{ slug: string; compiled_truth: Record<string, unknown> }>(
    `SELECT p.slug, p.compiled_truth FROM pages p
      WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.slug LIKE 'people/contact-%' AND p.slug > $2
      ORDER BY p.slug LIMIT $3`,
    [sourceId, after, limit],
  );
  for (const row of r.rows) await settleContactIdentity(engine, { slug: row.slug, sourceId, truth: row.compiled_truth ?? {} }, fence);
  const next = r.rows.length < limit ? "" : r.rows.at(-1)!.slug;
  await setConfig({ [key]: next });
  return r.rows.length;
}

/** A contact deleted upstream: its link and its review go with its page. */
export async function onContactDeleted(engine: Engine, sourceId: string, slug: string): Promise<void> {
  await engine.query(
    `DELETE FROM links WHERE source_slug = $1 AND source_id = $2 AND origin_slug = $1 AND link_source = '${CONTACTS_LINK_SOURCE}'`,
    [slug, sourceId],
  );
  await engine.query(`DELETE FROM contact_identity_reviews WHERE source_id = $1 AND contact_slug = $2`, [sourceId, slug]);
}

export interface ContactReview {
  contact_slug: string;
  title: string | null;
  candidates: string[];
  updated_at: string;
}

/** The contacts of one source waiting for the owner: slugs and titles, never an address. */
export async function listContactReviews(engine: Engine, sourceId: string, limit = 200): Promise<ContactReview[]> {
  const r = await engine.query<ContactReview>(
    `SELECT r.contact_slug, p.title, r.candidates, r.updated_at::text AS updated_at
       FROM contact_identity_reviews r
       LEFT JOIN pages p ON p.slug = r.contact_slug AND p.source_id = r.source_id AND p.deleted_at IS NULL
      WHERE r.source_id = $1
      ORDER BY r.contact_slug LIMIT $2`,
    [sourceId, limit],
  );
  return r.rows;
}

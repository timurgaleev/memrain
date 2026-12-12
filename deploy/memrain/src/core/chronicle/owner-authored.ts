/**
 * Whether a page in a shared source of a team brain carries text someone other
 * than the brain's owner wrote. The life chronicle is the owner's: such a page
 * is never mined into it, whoever queued the job (an owner title-only edit of a
 * member's page, a member rewriting the page after the owner's write was
 * queued, an operator backfill).
 *
 * Every version of the page counts, not only the live one: a version keeps the
 * body of the one before it unless the writer replaced the body. A version is
 * the owner's when its principal (page_versions.written_by_principal, set from
 * the resolved credential) is the brain's own writers (NULL), the operator, the
 * owner member, the owner's VoiceNotes webhook, or a credential bound to the
 * owner member. Anything else, an unbound credential included, is someone else.
 *
 * Only shared sources are checked here: a one-person brain has nobody else,
 * and a source a member holds is governed by the gates that queue the job.
 */
import type { Engine } from "../engine/interface.ts";
import { readBrainAccess } from "../caller-access.ts";
import { readMemberSources } from "../member-isolation.ts";
import { VOICENOTES_CLIENT_ID } from "../webhooks/voicenotes-job.ts";

export async function sharedPageHasForeignWriter(
  engine: Pick<Engine, "query">,
  slug: string,
  sourceId: string,
): Promise<boolean> {
  const brain = await readBrainAccess(engine);
  const ms = await readMemberSources(engine, brain.serves.several);
  if (!ms.team || ms.holders.has(sourceId)) return false;
  // No owner member on a team brain: nobody's writes can be told apart from the owner's.
  if (brain.ownerMember === null) return true;
  const r = await engine.query<{ foreign: boolean }>(
    // scope: operator-only reads who wrote a page's versions, never their content
    `WITH cred AS (
       SELECT k.key, CASE WHEN bool_and(k.member_id IS NOT NULL) AND min(k.member_id) = max(k.member_id)
                          THEN min(k.member_id) END AS member_id
         FROM (SELECT name AS key, member_id FROM access_tokens
               UNION ALL SELECT client_id, member_id FROM oauth_clients
               UNION ALL SELECT COALESCE(spend_id, id), member_id FROM oauth_enrollments) k
        GROUP BY k.key)
     SELECT EXISTS (
       SELECT 1 FROM page_versions pv
        WHERE pv.slug = $1 AND pv.source_id = $2
          AND NOT (COALESCE(pv.written_by_principal, '') IN ('', 'operator', $4)
                   OR pv.written_by_principal = 'member:' || $3
                   OR (starts_with(pv.written_by_principal, 'client:')
                       -- An unknown or unbound credential resolves to NULL: someone else, not unknown.
                       AND COALESCE((SELECT c.member_id FROM cred c
                                      WHERE c.key = CASE WHEN position('|enrollment:' IN pv.written_by_principal) > 0
                                                         THEN split_part(pv.written_by_principal, '|enrollment:', 2)
                                                         ELSE substr(pv.written_by_principal, 8) END) = $3, false)))
     ) AS foreign`,
    [slug, sourceId, brain.ownerMember, `client:${VOICENOTES_CLIENT_ID}`],
  );
  return r.rows[0]?.foreign === true;
}

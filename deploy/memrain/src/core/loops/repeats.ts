/**
 * One meeting recorded twice, by VoiceNotes and by Teams for example, is read
 * twice, since either recording may hold what the other missed. A promise both
 * of them hold is shown once.
 *
 * Worked out when promises are listed, never stored: no promise is changed or
 * closed for it, so when the kept one goes away (its page deleted, out of date,
 * no longer readable) the other is there. Strict on purpose: a repeat left in
 * the list costs one tap, a hidden promise costs more.
 */
import { meetingAtSql, recordedBySql } from "../meetings.ts";
import { andMemberLineage } from "../member-isolation.ts";
import { ownerOnlyLineageSql } from "../owner-only.ts";
import { andSourceScope, type SourceScope } from "../source-scope.ts";
import { handedToMemberSql, holderSql } from "../speaker-owner.ts";
import { loopFolderSql, notDiaryPageSql } from "./store.ts";

/** Two recordings are of one meeting when their times are this close: VoiceNotes gives the time a recording was sent, not when it began. */
const SAME_MEETING_HOURS = 4;

/** Closed by the person, or settled by something said later: the promise is over in both recordings. */
const OVER = "('owner', 'owner_done', 'owner_not_needed', 'llm_resolved')";

/** What stands between words. Signs that carry a meaning are not here: 100% is not $100. */
const BETWEEN = `[:space:].,;:!?''"()«»“”„‘’…–—-`;

/**
 * SQL: the telling words of loop `l`'s quote in their order, one space between
 * them: without punctuation, words of one or two letters, and "will", since
 * one recorder writes "I will" where the other writes "I'll".
 */
const wordsSql = (l: string): string =>
  `btrim(regexp_replace(lower(${l}.evidence->0->>'quote'), '([${BETWEEN}]+|\\m(will|[[:alpha:]]{1,2})\\M)+', ' ', 'g'))`;

/**
 * SQL, to append to a WHERE over loops `l` and their pages `p`: leaves out an
 * open promise that an earlier one from another recorder's meeting at the same
 * time already holds: the same person's, same kind, name, date and telling
 * words. The earlier one must be one this reader may read (`remote`: anybody
 * but the owner; `andPage`: what else the list asks of a loop's page), and it
 * answers for both: done or postponed there, it is not asked about again here.
 * A promise the person kept or postponed is itself always shown.
 *
 * A plain NOT EXISTS on equal words, so that Postgres matches them by hash and
 * not each promise with every other.
 */
export function andNotRepeatedSql(l: string, p: string, scope: SourceScope, params: unknown[], remote: boolean, andPage: (page: string) => string = () => ""): string {
  return ` AND NOT EXISTS (
         SELECT 1 FROM open_loops k JOIN pages kp ON kp.slug = k.page_slug
          WHERE ${l}.status = 'open' AND ${l}.kind = 'meeting' AND ${l}.detector = 'llm_extract' AND ${l}.kept_at IS NULL AND ${l}.snoozed_until IS NULL
            AND k.kind = 'meeting' AND k.detector = 'llm_extract' AND (k.status = 'open' OR k.closed_by IN ${OVER}) AND kp.deleted_at IS NULL
            AND ${wordsSql("k")} = ${wordsSql(l)} AND ${wordsSql("k")} LIKE '% %' AND k.loop_type = ${l}.loop_type AND k.id < ${l}.id
            AND k.due_at IS NOT DISTINCT FROM ${l}.due_at AND lower(k.counterparty_label) IS NOT DISTINCT FROM lower(${l}.counterparty_label)
            AND ${recordedBySql("kp")} <> ${recordedBySql(p)}
            AND abs(extract(epoch FROM ${meetingAtSql("kp")} - ${meetingAtSql(p)})) <= ${SAME_MEETING_HOURS * 3600}
            AND ${holderSql("k.source_id")} IS NOT DISTINCT FROM ${holderSql(`${l}.source_id`)}
            AND ${handedToMemberSql("k.source_id", "NULL")} = ${handedToMemberSql(`${l}.source_id`, "NULL")}${andSourceScope("k.source_id", scope, params)}${loopFolderSql("k")}${andMemberLineage("page", "kp.slug")}${
    remote ? ` AND ${notDiaryPageSql("kp")} AND ${ownerOnlyLineageSql("page", "kp.slug")}` : ""}${andPage("kp")})`;
}

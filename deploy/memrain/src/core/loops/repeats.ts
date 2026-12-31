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
import { meetingEndSql, meetingStartSql, recordedBySql } from "../meetings.ts";
import { andMemberLineage } from "../member-isolation.ts";
import { ownerOnlyLineageSql } from "../owner-only.ts";
import { andSourceScope, type SourceScope } from "../source-scope.ts";
import { handedToMemberSql, holderSql } from "../speaker-owner.ts";
import { voicenotesPageSql } from "../webhooks/voicenotes-map.ts";
import { loopFolderSql, notDiaryPageSql } from "./store.ts";

/** VoiceNotes gives the time a recording was sent, not when it began or ended: up to this long after the other recording's end it is still the same meeting. */
const SENT_WITHIN_MINUTES = 30;

/** Closed by the person, or settled by something said later: the promise is over in both recordings. */
const OVER = "('owner', 'owner_done', 'owner_not_needed', 'llm_resolved')";

/** What stands between words. Signs that carry a meaning are not here: 100% is not $100. */
const BETWEEN = `[:space:];!?''"()«»“”„‘’…`;
/** These stand between words too, unless they belong to a number: right before a digit (1.5 is not 15, 10:30 is not 1030), or a sign before an amount (-5 is not 5). */
const NOT_IN_NUMBER = "[.,:](?![0-9])|[–—-](?![[:space:]]*[$€£¥]?[0-9])";

/**
 * SQL: the words of loop `l`'s quote in their order, one space between them,
 * without punctuation. "I'll" is read as "I will", since one recorder writes it
 * so. Nothing is dropped: one short word tells the UK report from the US one,
 * and Will can be a name.
 */
const wordsSql = (l: string): string =>
  `btrim(regexp_replace(regexp_replace(lower(${l}.evidence->0->>'quote'), '([[:alpha:]])[''’]ll\\M', '\\1 will', 'g'), '([${BETWEEN}]|${NOT_IN_NUMBER})+', ' ', 'g'))`;

/** At least two words longer than two letters beside "will": "I'll do it" says too little to be known again. */
const TELLING = "'\\m(?!will\\M)[^ ]{3,} (.* )?(?!will\\M)[^ ]{3,}'";

/** SQL: recording `v`, one of VoiceNotes, was sent during meeting `m` or soon after it. */
const sentDuringSql = (v: string, m: string): string =>
  `(${v}.sent AND ${v}.started BETWEEN ${m}.started AND ${m}.ended + interval '${SENT_WITHIN_MINUTES} minutes')`;

/** SQL: `a` and `b` recorded one meeting: they share at least half of the shorter one. A recording whose end is not known says nothing. */
const sameMeetingSql = (a: string, b: string): string =>
  `(${sentDuringSql(a, b)} OR ${sentDuringSql(b, a)} OR (${a}.ended IS NOT NULL AND ${b}.ended IS NOT NULL
              AND LEAST(${a}.ended, ${b}.ended) - GREATEST(${a}.started, ${b}.started) >= LEAST(${a}.ended - ${a}.started, ${b}.ended - ${b}.started) / 2))`;

/**
 * SQL, to append to a WHERE over loops `l`: leaves out an
 * open promise that an earlier one from another recording of the same meeting
 * already holds: the same person's, same kind, name, date and words. The
 * earlier one must be one this reader may read (`remote`: anybody but the
 * owner; `andPage`: what else the list asks of a loop's page), and it answers
 * for both: done or postponed there, it is not asked about again here. One
 * that matches a further recording which is not of this meeting too answers for
 * neither: a call can overlap two that have no minute in common, and which of
 * them it was nobody knows. A promise the person kept or postponed is itself
 * always shown.
 *
 * The pairs are found once for the whole list, by equal words, so that Postgres
 * matches them by hash and not each promise with every other; which recordings
 * each side matches is gathered by window for the same reason, and what each
 * recording and source says is worked out once, not in every comparison. `andLoop`: what
 * the list asks of a loop that holds for its repeats too (its type, whose it
 * is), so that only those have their words worked out; never what can differ
 * between the two, as its age.
 */
export function andNotRepeatedSql(
  l: string, scope: SourceScope, params: unknown[], remote: boolean, andPage: (page: string) => string = () => "", andLoop: (loop: string) => string = () => "",
): string {
  return ` AND (${l}.kind <> 'meeting' OR ${l}.id NOT IN (
         WITH said AS MATERIALIZED (
           SELECT k.id, k.source_id, k.page_slug, k.loop_type, k.due_at, lower(k.counterparty_label) AS who, ${wordsSql("k")} AS words,
                  k.status = 'open' AND k.kept_at IS NULL AND k.snoozed_until IS NULL AS may_repeat,
                  ${voicenotesPageSql("kp")} AS sent, ${recordedBySql("kp")} AS recorder, ${meetingStartSql("kp")} AS started, ${meetingEndSql("kp")} AS ended,
                  ${holderSql("k.source_id")} AS holder, ${handedToMemberSql("k.source_id", "NULL")} AS handed
             FROM open_loops k JOIN pages kp ON kp.slug = k.page_slug
            WHERE k.kind = 'meeting' AND k.detector = 'llm_extract' AND (k.status = 'open' OR k.closed_by IN ${OVER}) AND kp.deleted_at IS NULL${andLoop("k")}${
    andSourceScope("k.source_id", scope, params)}${loopFolderSql("k")}${andMemberLineage("page", "kp.slug")}${
    remote ? ` AND ${notDiaryPageSql("kp")} AND ${ownerOnlyLineageSql("page", "kp.slug")}` : ""}${andPage("kp")}),
         pair AS MATERIALIZED (
           SELECT x.id AS again, x.page_slug AS again_page, x.may_repeat, k.id AS earlier, k.page_slug AS earlier_page
             FROM said k JOIN said x ON x.words = k.words AND x.loop_type = k.loop_type AND k.id < x.id
              AND k.due_at IS NOT DISTINCT FROM x.due_at AND k.who IS NOT DISTINCT FROM x.who
            WHERE k.words ~ ${TELLING}
              AND k.recorder <> x.recorder
              AND ${sameMeetingSql("k", "x")}
              AND k.holder IS NOT DISTINCT FROM x.holder AND k.handed = x.handed),
         match AS (
           SELECT earlier AS id, earlier_page AS page, again AS other, again_page AS other_page, may_repeat FROM pair
           UNION ALL SELECT again, again_page, earlier, earlier_page, false FROM pair)
         SELECT other FROM (
           SELECT other, other_page, may_repeat,
                  array_agg(other_page) OVER (PARTITION BY id) AS earlier_with, array_agg(page) OVER (PARTITION BY other) AS again_with
             FROM match) m
          WHERE may_repeat AND earlier_with <@ (again_with || other_page)))`;
}

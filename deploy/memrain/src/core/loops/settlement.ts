/**
 * Whether a later sentence settles a promise or decision (extract.ts): the
 * model names the pair, this decides in code. When it is not sure the item
 * stays open, since one shown too long is a smaller fault than one lost.
 *
 * All of these must hold:
 *   - the sentence stands in exactly one message, sent after the last one that
 *     says the item's own;
 *   - its writer can settle the item: whoever promised says it is done or off;
 *     the other side, where a thread has only one, says it arrived or is no
 *     longer needed. A decision is settled by the owner, whoever asked, or the
 *     only other person;
 *   - it asks nothing, puts nothing off, and denies nothing but the need;
 *   - it shares a content word with each part of the item ("the deck and the
 *     invoice" needs both), or is nothing but a plain "I have sent it", "no
 *     longer needed" where only one item of the thread is open;
 *   - where the same answer lists the item as open too, it also says so in
 *     words: done, here it is, arrived, off, agreed.
 *
 * Words are fixed lists in English, German and Russian. In any other language
 * (language.ts) the model's `how` stands for them, and only "done" or
 * "cancelled" settles: the message, its writer and the question mark are checked
 * as above, an item the same answer lists as open stays, and the sentence shares
 * a content word with the item or the item is the thread's only open one. The
 * later sentence's own language decides, whatever the item is written in, and a
 * promise to the owner is "done" only where the one who made it says so.
 *
 * shortcut: a statement about the promise's subject that says neither done nor
 * pending ("the deck is on the server") counts when the model names it as
 * settled only; ask for a word of completion there too if such a close is ever wrong.
 *
 * Deterministic and free: no model, no network.
 */
import { DECIDE_RE, has } from "./conversations.ts";
import type { LoopType } from "./detect.ts";
import { asks, hasWordRules, OTHER_COMMON, otherSigns, readsAsWordRules, readsHere, type SettledHow } from "./language.ts";
import { PROMISE_VERB_RU_RE, type MailTurn } from "./mail-attribution.ts";

/** One message or speaker turn: who wrote it and their own words. */
export type SaidTurn = Pick<MailTurn, "mine" | "at" | "from" | "text">;

const re = (alternatives: string) => new RegExp(` (?:${alternatives}) `, "u");
const list = (text: string): ReadonlySet<string> => new Set(text.split(/\s+/).filter(Boolean));

/** Put off, or not there yet. */
const LATER_RE = re("still|yet|until|till|before|if|soon|later|tomorrow|tonight|next|working|almost|nearly|delayed|noch|bis|bevor|falls|wenn|sobald|bald|sp\u00E4ter|morgen|n\u00E4chste[nrsm]?|fast|gerade dabei|\u0435\u0449\u0435|\u043F\u043E\u043A\u0430|\u0434\u043E|\u0435\u0441\u043B\u0438|\u043A\u043E\u0433\u0434\u0430|\u0441\u043A\u043E\u0440\u043E|\u043F\u043E\u0437\u0436\u0435|\u0437\u0430\u0432\u0442\u0440\u0430|\u043F\u043E\u0441\u043B\u0435\u0437\u0430\u0432\u0442\u0440\u0430|\u0441\u043B\u0435\u0434\u0443\u044E\u0449\\p{L}+|\u043F\u043E\u0447\u0442\u0438|\u0440\u0430\u0431\u043E\u0442\u0430\u044E");
/** Something to come: a promise made again is not one kept. */
const FUTURE_RE = re("will|ll|shall|going to|about to|should|must|need to|have to|has to|let me|werde|werden|wird|muss|m\u00FCssen|soll|sollte|sollten|\u0431\u0443\u0434\u0435\u0442|\u043D\u0430\u0434\u043E|\u043D\u0443\u0436\u043D\u043E|\u0434\u043E\u043B\u0436\u0435\u043D|\u0434\u043E\u043B\u0436\u043D\u0430|\u0434\u043E\u043B\u0436\u043D\u044B");
const NOT_RE = re("not|no|never|cannot|without|(?:don|doesn|didn|won|can|couldn|haven|hasn|hadn|isn|aren|wasn|weren|wouldn|shouldn) t|nicht|kein\\p{L}*|nie|ohne|\u043D\u0435|\u043D\u0435\u0442|\u043D\u0438|\u0431\u0435\u0437|\u043D\u0438\u043A\u043E\u0433\u0434\u0430");
/** The need is gone: the one denial that settles. */
const OFF_RE = re("no longer (?:need|needed|required|necessary)|(?:not|don t|doesn t) need(?:ed)? \\S+(?: \\S+){0,4} any ?more|not needed(?: any ?more)?|never ?mind|(?<! not | isn t )(?:cancelled|canceled|called off)|nicht mehr (?:n\u00F6tig|notwendig|gebraucht|erforderlich)|(?:brauche|brauchen) .{0,60} nicht mehr|hat sich (?:\\S+ )?erledigt|(?<! nicht )(?:abgesagt|storniert)|(?:\u0431\u043E\u043B\u044C\u0448\u0435|\u0443\u0436\u0435) \u043D\u0435 (?:\u043D\u0443\u0436\u043D\u043E|\u043D\u0430\u0434\u043E|\u043D\u0443\u0436\u0435\u043D|\u043D\u0443\u0436\u043D\u0430|\u043D\u0443\u0436\u043D\u044B|\u0442\u0440\u0435\u0431\u0443\u0435\u0442\u0441\u044F)|\u043D\u0435 (?:\u043D\u0443\u0436\u043D\u043E|\u043D\u0430\u0434\u043E|\u043D\u0443\u0436\u0435\u043D|\u043D\u0443\u0436\u043D\u0430|\u043D\u0443\u0436\u043D\u044B) \u0431\u043E\u043B\u044C\u0448\u0435|(?<! \u043D\u0435 )(?:\u043E\u0442\u043C\u0435\u043D\u0438\u043B\u0438|\u043E\u0442\u043C\u0435\u043D\u0435\u043D|\u043E\u0442\u043C\u0435\u043D\u0435\u043D\u0430|\u043E\u0442\u043C\u0435\u043D\u0435\u043D\u043E)");
/** It arrived, said by the one it was promised to; not that a message about it did. */
const RECEIVED_RE = re("received|got|arrived|thanks for sending|thank you for sending|erhalten|bekommen|angekommen|\u043F\u043E\u043B\u0443\u0447\u0438\u043B|\u043F\u043E\u043B\u0443\u0447\u0438\u043B\u0430|\u043F\u043E\u043B\u0443\u0447\u0438\u043B\u0438|\u043F\u0440\u0438\u0448\u043B\u043E|\u043F\u0440\u0438\u0448\u043B\u0430|\u0434\u043E\u0448\u043B\u043E|\u0434\u043E\u0448\u043B\u0430|\u0434\u043E\u0448\u0435\u043B");
const MESSAGE_RE = re("(?:your|the|deine|ihre|\u0432\u0430\u0448\u0435|\u0442\u0432\u043E\u0435) (?:e ?mail|mail|message|note|reply|question|nachricht|antwort|frage|\u043F\u0438\u0441\u044C\u043C\u043E|\u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u0435)");
/** A plain "received it": the bare word also acknowledges the promise itself. */
const RECEIVED_IT_RE = re("received (?:it|them|everything|all)|(?:it|they|everything) (?:has |have )?arrived|(?:es|alles|sie) (?:ist |sind )?(?:gut )?(?:erhalten|bekommen|angekommen)|(?:\u0432\u0441\u0435|\u0435\u0433\u043E|\u0435\u0435|\u0438\u0445) (?:\u043F\u043E\u043B\u0443\u0447\u0438\u043B|\u043F\u043E\u043B\u0443\u0447\u0438\u043B\u0430|\u043F\u043E\u043B\u0443\u0447\u0438\u043B\u0438|\u043F\u0440\u0438\u0448\u043B\u043E|\u0434\u043E\u0448\u043B\u043E)|(?:\u043F\u043E\u043B\u0443\u0447\u0438\u043B|\u043F\u043E\u043B\u0443\u0447\u0438\u043B\u0430|\u043F\u043E\u043B\u0443\u0447\u0438\u043B\u0438) (?:\u0432\u0441\u0435|\u0435\u0433\u043E|\u0435\u0435|\u0438\u0445)");
const DONE_RE = re("uploaded|submitted|shared|forwarded|transferred|published|posted|booked|ordered|updated|created|fixed|scheduled|arranged|confirmed|reviewed|handed over|hochgeladen|eingereicht|geteilt|weitergeleitet|\u00FCberwiesen|ver\u00F6ffentlicht|gebucht|bestellt|aktualisiert|erstellt|behoben|best\u00E4tigt|gepr\u00FCft|\u00FCbergeben|\u0437\u0430\u0433\u0440\u0443\u0437\u0438\u043B|\u0437\u0430\u0433\u0440\u0443\u0437\u0438\u043B\u0430|\u043F\u0435\u0440\u0435\u0441\u043B\u0430\u043B|\u043F\u0435\u0440\u0435\u0441\u043B\u0430\u043B\u0430|\u043F\u0435\u0440\u0435\u0434\u0430\u043B|\u043F\u0435\u0440\u0435\u0434\u0430\u043B\u0430|\u043F\u0435\u0440\u0435\u0432\u0435\u043B|\u043F\u0435\u0440\u0435\u0432\u0435\u043B\u0430|\u043E\u043F\u0443\u0431\u043B\u0438\u043A\u043E\u0432\u0430\u043B|\u043E\u043F\u0443\u0431\u043B\u0438\u043A\u043E\u0432\u0430\u043B\u0430|\u0437\u0430\u0431\u0440\u043E\u043D\u0438\u0440\u043E\u0432\u0430\u043B|\u0437\u0430\u0431\u0440\u043E\u043D\u0438\u0440\u043E\u0432\u0430\u043B\u0430|\u0437\u0430\u043A\u0430\u0437\u0430\u043B|\u0437\u0430\u043A\u0430\u0437\u0430\u043B\u0430|\u043E\u0431\u043D\u043E\u0432\u0438\u043B|\u043E\u0431\u043D\u043E\u0432\u0438\u043B\u0430|\u0441\u043E\u0437\u0434\u0430\u043B|\u0441\u043E\u0437\u0434\u0430\u043B\u0430|\u0438\u0441\u043F\u0440\u0430\u0432\u0438\u043B|\u0438\u0441\u043F\u0440\u0430\u0432\u0438\u043B\u0430|\u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u043B|\u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u043B\u0430|\u043F\u0440\u043E\u0432\u0435\u0440\u0438\u043B|\u043F\u0440\u043E\u0432\u0435\u0440\u0438\u043B\u0430|sent|done|finished|completed|attached|enclosed|delivered|paid|signed|here (?:it is|they are|you go)|erledigt|geschickt|gesendet|verschickt|fertig|gemacht|anbei|im anhang|bezahlt|unterschrieben|\u0433\u043E\u0442\u043E\u0432\u043E|\u043E\u0442\u043F\u0440\u0430\u0432\u0438\u043B|\u043E\u0442\u043F\u0440\u0430\u0432\u0438\u043B\u0430|\u043E\u0442\u043F\u0440\u0430\u0432\u0438\u043B\u0438|\u043F\u0440\u0438\u0441\u043B\u0430\u043B|\u043F\u0440\u0438\u0441\u043B\u0430\u043B\u0430|\u0432\u044B\u0441\u043B\u0430\u043B|\u0432\u044B\u0441\u043B\u0430\u043B\u0430|\u0441\u0434\u0435\u043B\u0430\u043B|\u0441\u0434\u0435\u043B\u0430\u043B\u0430|\u0441\u0434\u0435\u043B\u0430\u043D\u043E|\u043E\u043F\u043B\u0430\u0442\u0438\u043B|\u043E\u043F\u043B\u0430\u0442\u0438\u043B\u0430|\u043E\u043F\u043B\u0430\u0447\u0435\u043D\u043E|\u043F\u043E\u0434\u043F\u0438\u0441\u0430\u043B|\u043F\u043E\u0434\u043F\u0438\u0441\u0430\u043B\u0430|\u043F\u043E\u0434\u043F\u0438\u0441\u0430\u043D\u043E|\u0432\u043E \u0432\u043B\u043E\u0436\u0435\u043D\u0438\u0438|\u0432 \u043F\u0440\u0438\u043B\u043E\u0436\u0435\u043D\u0438\u0438");
/** Words about the item, not the item. */
const TALK_RE = re("(?:reminder|question|note|message|mail|request|reply|feedback|comments?) (?:about|on|regarding|concerning|for)|(?:erinnerung|frage|r\u00FCckfrage|anfrage|nachricht|mail|antwort) (?:zu|zum|zur|wegen|bez\u00FCglich|\u00FCber)|(?:\u043D\u0430\u043F\u043E\u043C\u0438\u043D\u0430\u043D\u0438\u0435|\u0432\u043E\u043F\u0440\u043E\u0441|\u043F\u0438\u0441\u044C\u043C\u043E|\u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u0435|\u0437\u0430\u043F\u0440\u043E\u0441|\u043E\u0442\u0432\u0435\u0442) (?:\u043E|\u043E\u0431|\u043F\u043E|\u043F\u0440\u043E|\u043D\u0430\u0441\u0447\u0435\u0442)");
/** The thing itself, handed over. */
const HERE_RE = re("here (?:is|are|s)|hier (?:ist|sind|kommt|kommen)|\u0432\u043E\u0442");
/** The answer to a decision. */
const DECIDED_RE = re("approved|agreed|go ahead|freigegeben|einverstanden|\u0441\u043E\u0433\u043B\u0430\u0441\u0435\u043D|\u0441\u043E\u0433\u043B\u0430\u0441\u043D\u0430|\u0441\u043E\u0433\u043B\u0430\u0441\u043E\u0432\u0430\u043D\u043E|\u0443\u0442\u0432\u0435\u0440\u0436\u0434\u0430\u044E");

/** The only words a plain phrase is made of, beside those above. */
const PLAIN = list(`i we it they them this that is are was were has have had been s ve re m all everything now just already here you your to for ok okay yes hi hello and
  thanks thank so much many very as promised discussed agreed go ahead find please attached enclosed below sent done finished completed delivered paid signed approved
  received arrived no not longer need needed required necessary any more anymore never mind nevermind cancelled canceled called off don t doesn
  ich wir es sie ist sind habe haben hab hat dir euch ihnen schon bereits hier das alles ja danke vielen dank wie besprochen versprochen gut im anhang anbei sich damit mehr nicht
  erledigt geschickt gesendet verschickt fertig gemacht bezahlt unterschrieben freigegeben einverstanden erhalten bekommen angekommen brauche brauchen n\u00F6tig notwendig gebraucht erforderlich abgesagt storniert
  \u044F \u043C\u044B \u044D\u0442\u043E \u0435\u0433\u043E \u0435\u0435 \u0438\u0445 \u0432\u0441\u0435 \u0443\u0436\u0435 \u0432\u043E\u0442 \u0432\u0430\u043C \u0442\u0435\u0431\u0435 \u0432\u0430\u0441 \u0434\u0430 \u043E\u043A \u043A\u0430\u043A \u0438 \u043E\u0431\u0435\u0449\u0430\u043B \u043E\u0431\u0435\u0449\u0430\u043B\u0430 \u0441\u043F\u0430\u0441\u0438\u0431\u043E \u0432\u043E \u0432\u043B\u043E\u0436\u0435\u043D\u0438\u0438 \u0432 \u043F\u0440\u0438\u043B\u043E\u0436\u0435\u043D\u0438\u0438 \u0433\u043E\u0442\u043E\u0432\u043E \u043E\u0442\u043F\u0440\u0430\u0432\u0438\u043B \u043E\u0442\u043F\u0440\u0430\u0432\u0438\u043B\u0430 \u043E\u0442\u043F\u0440\u0430\u0432\u0438\u043B\u0438 \u043F\u0440\u0438\u0441\u043B\u0430\u043B \u043F\u0440\u0438\u0441\u043B\u0430\u043B\u0430 \u0432\u044B\u0441\u043B\u0430\u043B \u0432\u044B\u0441\u043B\u0430\u043B\u0430 \u0441\u0434\u0435\u043B\u0430\u043B \u0441\u0434\u0435\u043B\u0430\u043B\u0430 \u0441\u0434\u0435\u043B\u0430\u043D\u043E
  \u043E\u043F\u043B\u0430\u0442\u0438\u043B \u043E\u043F\u043B\u0430\u0442\u0438\u043B\u0430 \u043E\u043F\u043B\u0430\u0447\u0435\u043D\u043E \u043F\u043E\u0434\u043F\u0438\u0441\u0430\u043B \u043F\u043E\u0434\u043F\u0438\u0441\u0430\u043B\u0430 \u043F\u043E\u0434\u043F\u0438\u0441\u0430\u043D\u043E \u0441\u043E\u0433\u043B\u0430\u0441\u0435\u043D \u0441\u043E\u0433\u043B\u0430\u0441\u043D\u0430 \u0441\u043E\u0433\u043B\u0430\u0441\u043E\u0432\u0430\u043D\u043E \u0443\u0442\u0432\u0435\u0440\u0436\u0434\u0430\u044E \u043F\u043E\u043B\u0443\u0447\u0438\u043B \u043F\u043E\u043B\u0443\u0447\u0438\u043B\u0430 \u043F\u043E\u043B\u0443\u0447\u0438\u043B\u0438 \u043F\u0440\u0438\u0448\u043B\u043E \u0434\u043E\u0448\u043B\u043E \u0431\u043E\u043B\u044C\u0448\u0435 \u043D\u0435 \u043D\u0443\u0436\u043D\u043E \u043D\u0430\u0434\u043E \u043E\u0442\u043C\u0435\u043D\u0438\u043B\u0438`);

/** Words that say nothing about what was promised: how, when and to whom, and the acts any promise names. */
const COMMON = list(`discussed promised agreed mentioned besprochen versprochen \u0434\u043E\u0433\u043E\u0432\u043E\u0440\u0438\u043B\u0438\u0441\u044C
  will going have been being this that these those there their them they then than with from into your yours ours about after before again also just only very more most some such what when where
  which while would could should shall might must each other same here over under back soon later today tomorrow tonight yesterday week weeks month months year years morning afternoon evening noon
  monday tuesday wednesday thursday friday saturday sunday january february march april june july august september october november december early late
  thanks thank please send sends sent sending share shared give given take taken make made done look check checked checking call called calls follow know think need needs needed want wants confirm confirmed review reviewed
  prepare prepared update updated forward forwarded reply write wrote email mail message note attached best regards hello dear everyone separately quickly able sure still first last time times thing things work working
  days hours hour minutes minute good great fine well really okay come comes keep tell told help close closes closed open opens start starts meet meeting
  werde werden wird w\u00FCrde ihnen ihre ihren ihrem ihrer eure diese diesen dieser dieses dass nicht noch auch aber oder eine einen einem einer eines kein mich dich sich mein meine meinen dein deine unser unsere haben habe hatte
  sind sein waren wurde wurden kann k\u00F6nnen k\u00F6nnte bitte danke vielen heute morgen gestern woche wochen monat monate jahr tage tagen uhr montag dienstag mittwoch donnerstag freitag samstag sonntag januar februar m\u00E4rz
  juni juli oktober dezember schicke schicken geschickt sende senden gesendet gebe geben machen mache gemacht melde melden pr\u00FCfe pr\u00FCfen gepr\u00FCft anrufen best\u00E4tige best\u00E4tigen best\u00E4tigt nachricht wieder gerne bald sp\u00E4ter
  dann wenn weil \u00FCber unter nach zwischen n\u00E4chste n\u00E4chsten letzte gr\u00FC\u00DFe hallo liebe lieber alles etwas sehr mehr schon bereits hier dort damit daf\u00FCr
  \u044D\u0442\u043E\u0442 \u044D\u0442\u0430 \u044D\u0442\u043E \u044D\u0442\u0438 \u044D\u0442\u043E\u0433\u043E \u0442\u043E\u0433\u043E \u0442\u043E\u0436\u0435 \u0442\u0430\u043A\u0436\u0435 \u0442\u043E\u043B\u044C\u043A\u043E \u0435\u0441\u043B\u0438 \u043A\u043E\u0433\u0434\u0430 \u0447\u0442\u043E\u0431\u044B \u043A\u043E\u0442\u043E\u0440\u044B\u0439 \u043A\u043E\u0442\u043E\u0440\u044B\u0435 \u0435\u0441\u0442\u044C \u0431\u044B\u043B\u0430 \u0431\u044B\u043B\u043E \u0431\u044B\u043B\u0438 \u0431\u0443\u0434\u0443 \u0431\u0443\u0434\u0435\u0442 \u0431\u0443\u0434\u0435\u043C \u043C\u0435\u043D\u044F \u0442\u0435\u0431\u044F \u043D\u0435\u0433\u043E \u043D\u0430\u043C\u0438 \u0432\u0430\u043C\u0438 \u043D\u0430\u0448\u0430 \u043D\u0430\u0448\u0435 \u0432\u0430\u0448\u0435 \u0432\u0430\u0448\u0430 \u0432\u0430\u0448\u0438 \u0441\u0432\u043E\u0439 \u0441\u0432\u043E\u0438 \u043E\u0447\u0435\u043D\u044C \u043F\u043E\u043A\u0430 \u043F\u043E\u0442\u043E\u043C \u0441\u0435\u0439\u0447\u0430\u0441 \u0441\u0435\u0433\u043E\u0434\u043D\u044F \u0437\u0430\u0432\u0442\u0440\u0430
  \u0432\u0447\u0435\u0440\u0430 \u043F\u043E\u0441\u043B\u0435\u0437\u0430\u0432\u0442\u0440\u0430 \u0443\u0442\u0440\u043E\u043C \u0432\u0435\u0447\u0435\u0440\u043E\u043C \u043D\u0435\u0434\u0435\u043B\u044F \u043D\u0435\u0434\u0435\u043B\u0435 \u043D\u0435\u0434\u0435\u043B\u044E \u043D\u0435\u0434\u0435\u043B\u0438 \u043C\u0435\u0441\u044F\u0446 \u043C\u0435\u0441\u044F\u0446\u0435 \u0434\u0435\u043D\u044C \u0434\u043D\u0435\u0439 \u0447\u0430\u0441\u043E\u0432 \u043F\u043E\u043D\u0435\u0434\u0435\u043B\u044C\u043D\u0438\u043A \u0432\u0442\u043E\u0440\u043D\u0438\u043A \u0441\u0440\u0435\u0434\u0443 \u0447\u0435\u0442\u0432\u0435\u0440\u0433 \u043F\u044F\u0442\u043D\u0438\u0446\u0443 \u0441\u0443\u0431\u0431\u043E\u0442\u0443 \u0432\u043E\u0441\u043A\u0440\u0435\u0441\u0435\u043D\u044C\u0435 \u044F\u043D\u0432\u0430\u0440\u044F \u0444\u0435\u0432\u0440\u0430\u043B\u044F \u043C\u0430\u0440\u0442\u0430 \u0430\u043F\u0440\u0435\u043B\u044F \u0438\u044E\u043D\u044F \u0438\u044E\u043B\u044F \u0430\u0432\u0433\u0443\u0441\u0442\u0430 \u0441\u0435\u043D\u0442\u044F\u0431\u0440\u044F \u043E\u043A\u0442\u044F\u0431\u0440\u044F \u043D\u043E\u044F\u0431\u0440\u044F
  \u0434\u0435\u043A\u0430\u0431\u0440\u044F \u0441\u043F\u0430\u0441\u0438\u0431\u043E \u043F\u043E\u0436\u0430\u043B\u0443\u0439\u0441\u0442\u0430 \u043F\u0440\u0438\u0432\u0435\u0442 \u0434\u043E\u0431\u0440\u044B\u0439 \u043F\u0440\u0438\u0448\u043B\u044E \u043F\u0440\u0438\u0441\u043B\u0430\u043B \u043F\u0440\u0438\u0441\u043B\u0430\u043B\u0430 \u043E\u0442\u043F\u0440\u0430\u0432\u043B\u044E \u043E\u0442\u043F\u0440\u0430\u0432\u0438\u043B \u043E\u0442\u043F\u0440\u0430\u0432\u0438\u043B\u0430 \u0432\u044B\u0448\u043B\u044E \u0432\u044B\u0441\u043B\u0430\u043B \u0432\u044B\u0441\u043B\u0430\u043B\u0430 \u043F\u0435\u0440\u0435\u0448\u043B\u044E \u043F\u043E\u0441\u043C\u043E\u0442\u0440\u044E \u043F\u0440\u043E\u0432\u0435\u0440\u044E \u0443\u0442\u043E\u0447\u043D\u044E \u0432\u0435\u0440\u043D\u0443\u0441\u044C \u043E\u0442\u043F\u0438\u0448\u0443\u0441\u044C \u043D\u0430\u043F\u0438\u0448\u0443 \u043F\u043E\u0434\u0433\u043E\u0442\u043E\u0432\u043B\u044E \u0441\u0434\u0435\u043B\u0430\u044E \u0441\u0434\u0435\u043B\u0430\u043B \u0441\u0434\u0435\u043B\u0430\u043B\u0430 \u043F\u043E\u0437\u0432\u043E\u043D\u044E \u043E\u0442\u0432\u0435\u0447\u0443
  \u043F\u0438\u0441\u044C\u043C\u043E \u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u0435 \u043C\u043E\u0436\u043D\u043E \u043D\u0443\u0436\u043D\u043E \u043D\u0430\u0434\u043E \u0445\u043E\u0440\u043E\u0448\u043E \u043B\u0430\u0434\u043D\u043E \u0431\u043E\u043B\u044C\u0448\u0435 \u043C\u0435\u043D\u044C\u0448\u0435`);

const PART_RE = /[,;]\s|\s(?:and|und|sowie|\u0438)\s/iu;
const words = (text: string): string[] => text.toLowerCase().replace(/\u0451/gu, "\u0435").match(/\p{L}+/gu) ?? [];
const party = (t: SaidTurn): string => (t.mine ? "" : (/<([^<>]+)>/.exec(t.from)?.[1] ?? t.from).trim().toLowerCase());

/** One word in two of its forms: "invoice", "invoices", and the endings German and Russian cases take. */
function sameWord(a: string, b: string): boolean {
  let n = 0;
  while (n < a.length && a[n] === b[n]) n++;
  return n >= Math.max(4, Math.min(a.length, b.length) - 1) && Math.abs(a.length - b.length) <= 3;
}

/** The words that say what a text is about. */
const content = (text: string, names?: ReadonlySet<string>): string[] => words(text).filter((w) => w.length >= 4 && !COMMON.has(w) && names?.has(w) !== true);

/** Whether two texts share a word that says what they are about, other than one of `names`. */
export function aboutTheSame(a: string, b: string, names?: ReadonlySet<string>): boolean {
  const other = content(b, names);
  return content(a, names).some((w) => other.some((x) => sameWord(w, x)));
}

/** The later message in which `by` settles the item said as `quote`; null when the page does not bear that out. `listedOpen`: the same answer lists it as open too; `model`: what it says of the sentence. */
export function settledIn(
  type: LoopType, quote: string, by: string, turns: readonly SaidTurn[], onlyOne: boolean, listedOpen: boolean,
  model: { lang: string | null; how: SettledHow | null } = { lang: null, how: null },
): SaidTurn | null {
  const flat = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const holding = (s: string) => turns.flatMap((t, i) => (flat(t.text).includes(flat(s)) ? [i] : []));
  const said = holding(quote).at(-1);
  const [at, ...others] = holding(by);
  if (said === undefined || at === undefined || others.length > 0 || at <= said) return null;
  const [asked, turn] = [turns[said]!, turns[at]!];

  if (asks(by)) return null;
  const promisor = type === "commitment_owed_to_me" ? party(asked) : "";
  const decision = type === "decision_pending";
  const onlyOther = turn.mine || new Set(turns.filter((t) => !t.mine).map(party)).size === 1;
  const own = party(turn) === promisor || (decision && (party(turn) === party(asked) || onlyOther));
  // The name of someone in the thread says nothing about the item.
  const names = new Set(turns.flatMap((t) => words(t.from)));
  // The later sentence's own language picks the rules, not the promise's: "Je reporterai le contrat" may answer an English one.
  // One too short to tell goes by its label, or by the promise when it has none, unless a word of it shows another language.
  const reads = readsHere(by, turn.text) || (otherSigns(by) === 0 && (model.lang === null ? readsAsWordRules(quote) : hasWordRules(model.lang)));
  if (!reads && model.lang !== null) {
    // "I sent the contract" and "I got the contract" are both `done`: only the one who promised it to the owner can mean the first.
    const may = own || (onlyOther && (model.how === "cancelled" || type !== "commitment_owed_to_me"));
    return (model.how === "done" || model.how === "cancelled") && !listedOpen && may && (onlyOne || aboutTheSame(quote, by, new Set([...names, ...OTHER_COMMON]))) ? turn : null;
  }

  const text = by.replace(/\u0451/giu, "\u0435");
  const says = (r: RegExp): boolean => has(r, text);
  const off = says(OFF_RE);
  if (says(LATER_RE) || (!off && says(NOT_RE))) return null;
  if ((says(FUTURE_RE) || says(PROMISE_VERB_RU_RE)) && !off && (!decision || says(DECIDE_RE))) return null;

  if (!own && !(onlyOther && (off || (!decision && says(RECEIVED_RE) && !says(MESSAGE_RE))))) return null;
  // The model names no language and the sentence does not read as one of ours: only words of completion can vouch for it.
  const inWords = listedOpen || !reads;
  if (inWords && !off && says(TALK_RE) && !has(TALK_RE, quote)) return null;
  if (inWords && !off && !says(decision ? DECIDED_RE : own ? DONE_RE : RECEIVED_RE) && !(own && !decision && says(HERE_RE))) return null;

  const parts = quote.split(PART_RE).filter((p) => content(p, names).length > 0);
  if (parts.length > 0 && parts.every((p) => aboutTheSame(p, by, names))) return turn;
  const plain = words(by).every((w) => PLAIN.has(w)) && (off || says(decision ? DECIDED_RE : own ? DONE_RE : RECEIVED_IT_RE));
  return plain && onlyOne && parts.length <= 1 ? turn : null;
}

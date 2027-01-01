/**
 * Change words in another meaning. "left", "joined", "verließ", "стал" state
 * a change of job, city or role in one sentence and a trip, a meeting or a
 * habit in the next: "left Acme", "left Monday for Porto". The phrases below
 * are the other meanings; they are taken out of a sentence before its change
 * word is looked for, so a second, real change in it still counts. What is on
 * no list keeps its effect: a change word ends the earlier value.
 */

/** Up to `n` words between two others. */
const words = (n: number): string => String.raw`(?:[^\s.!?;]{1,30}\s{1,3}){0,${n}}`;

/** "Monday.com" is a name, not a day. */
const DAY_EN = String.raw`(?:mon|tues|wednes|thurs|fri|satur|sun)day(?!\.\p{L})`;
const WHEN_EN = String.raw`(?:(?:on|this|last|next|early|late|by)\s+){0,2}(?:${DAY_EN}|morning|afternoon|evening|night|week|weekend)|yesterday|today|tonight|tomorrow|early|late|at\s+(?:\d|noon|midnight)|around\s+\d`;
const EVENT_EN = String.raw`(?:phone\s+|video\s+|zoom\s+|team\s+)?(?:call|meeting|meetup|party|event|conference|workshop|webinar|session|dinner|lunch|breakfast|chat|channel|thread|group\s+chat|room|stage|table|building|house|office|venue|gym|queue|line|discussion|conversation|standup|stand-up)`;
const MINE_EN = String.raw`(?:the|a|an|his|her|their|our|my|its|this|that|today['’]s|${DAY_EN}['’]s)`;

const EN = [
  // A departure. "left Monday to join Beta" and "left today for good" stay changes.
  String.raw`left\s+(?:${WHEN_EN})\b(?!${String.raw`[^.!?]{0,60}\b(?:to\s+(?:join|work|lead|run|start|become|found|head|live)|for\s+good|permanently)\b`})`,
  String.raw`left\s+${MINE_EN}\s+${EVENT_EN}\b`,
  String.raw`left\s+for\s+(?:lunch|dinner|work|school|home|(?:the|a|an|his|her|their)\s+(?:${words(1)})(?:day|weekend|airport|station|trip|conference|holidays?|vacation|meeting|wedding|break)|holidays?|vacation)\b`,
  String.raw`left\s+(?:work|school|to\s+(?:get|pick|catch|buy|visit|see|attend|grab|meet|fetch)|behind|open|blank|unchanged|unanswered|out|off|over|it|everything|hand|side|arm|knee|foot|leg|shoulder|ear|eye|wing|click)\b`,
  String.raw`left\s+(?:(?:him|her|me|us|them|you)\s+)?${MINE_EN}\s+${words(1)}(?:message|note|voicemail|comment|review|feedback|tip|keys?|laptop|bag|phone|wallet|jacket|umbrella|impression|mark|car)\b`,
  String.raw`(?:days?|weeks?|months?|hours?|minutes?|budget|money|time|seats?|places?|nothing|much)\s+left\b`,
  String.raw`quit\s+(?:smoking|drinking|vaping|coffee|caffeine|sugar|alcohol|gaming|${MINE_EN}\s+(?:call|app|game|meeting|diet))\b`,
  String.raw`joined\s+(?:us|him|her|me|them|you)\b(?!\s+as\b)`,
  String.raw`joined\s+(?:${MINE_EN}\s+)?${words(1)}(?:call|meeting|party|event|conference|workshop|webinar|session|dinner|lunch|breakfast|chat|channel|thread|queue|waitlist|discussion|conversation|standup|gym|book\s+club|mailing\s+list)\b`,
  String.raw`joined\s+${words(3)}(?:for|at|over)\s+(?:a\s+|the\s+)?(?:lunch|dinner|breakfast|coffee|drinks?|karaoke|walk|run|hike|call|meeting|party|wedding|concert|game|weekend)\b`,
  String.raw`moved\s+(?:${MINE_EN}\s+)${words(2)}(?:meeting|call|appointment|deadline|launch|date|file|files|ticket|card|task|money|funds|car|furniture|sofa|desk|mail|invite|reservation|booking)\b`,
  String.raw`moved\s+(?:from\s+|to\s+)?(?:${DAY_EN}|tomorrow|next\s+(?:week|month|year|quarter)|tears)\b`,
  String.raw`moved\s+(?:forward|ahead|fast|quickly|slowly|by)\b`,
  String.raw`switched\s+(?:seats|lanes|topics?|phones?|languages?|gears|places|banks?|laptops?|on|off|${MINE_EN}\s+(?:phone|laptop|topic|subject|language|light|lights|camera|computer))\b`,
  String.raw`switched\s+(?:from\s+[^\s.!?;]{1,30}\s+)?to\s+(?:decaf|tea|coffee|oat\s+milk|vegan|mac|windows|linux|android|ios|iphone|english|german|russian|french|spanish|dark\s+mode|speaker|video|a\s+new\s+(?:phone|laptop|car|bank|diet))\b`,
  String.raw`transferred\s+(?:[$€£]?\d|${MINE_EN}\s+${words(1)}(?:money|funds|payment|deposit|files?|data|domain|number|call|amount|photos?)|money|funds|files?|data)`,
  String.raw`promoted\s+${MINE_EN}\s+${words(1)}(?:event|campaign|post|product|book|song|article|show|offer|webinar|talk|podcast)\b(?!\s+(?:lead|manager|owner|director|head)\b)`,
  String.raw`retired\s+(?:the|an?|its|our)\s+`,
  String.raw`took\s+over\s+(?:the\s+)?(?:bill|check|wheel|driving|cooking|kitchen|conversation|call|dishes|slides|screen)\b`,
  String.raw`became\s+(?:(?:an?|the)\s+)?(?:(?:proud\s+)?(?:father|mother|dad|mum|mom|parents?|grandfather|grandmother|aunt|uncle|godfather|godmother|husband|wife)|friends|ill|sick|pregnant|engaged|angry|upset|tired|interested|aware|clear|obvious|vegan|vegetarian|available|unavailable|famous|employee\s+of)\b`,
  String.raw`no\s+longer\s+(?:eats?|drinks?|smokes?|needs?|wants?|likes?|drives?|plays?|attends?|interested|available|sick|ill|angry|hungry|vegan|vegetarian|necessary|possible|valid)\b`,
  String.raw`(?:is|am|are|was|were|be|gets?|got|getting|become|became)\s+used\s+to\b`,
  String.raw`used\s+to\s+(?:eat|drink|smoke|play|drive|like|love|hate|enjoy|collect|sing|swim|dance|be\s+(?:shy|afraid|vegan|vegetarian))\b(?!\s+(?:for|at)\b)`,
  String.raw`started\s+(?:at\s+(?:\d|noon|midnight)|working\s+(?:out|late|from\s+home))`,
  String.raw`stepped\s+down\s+from\s+${MINE_EN}\s+(?:stage|podium|ladder|bus|train)\b`,
].map(p => String.raw`\b${p}`);

const DAY_DE = String.raw`(?:Montag|Dienstag|Mittwoch|Donnerstag|Freitag|Samstag|Sonnabend|Sonntag)`;
const THE_DE = String.raw`(?:de[rnm]|die|das|eine[nmr]?|ein|seine[nmr]?|sein|ihre[nmr]?|ihr|unsere[nmr]?|unser)`;
const EVENT_DE = String.raw`(?:Büro|Meeting|Besprechung|Sitzung|Raum|Haus|Gebäude|Party|Feier|Chat|(?:WhatsApp-|Chat-?)Gruppe|Kanal|Veranstaltung|Konferenz|Saal|Bühne|Telefonat|Call)`;
const THING_DE = String.raw`(?:Thema|Passwort|Kennwort|Reifen|Platz|Handy|Telefon|Sprache|Nummer|Bank|Batterien?|Seite|Spur|Kleidung|Windeln?|Laptop)`;
const AWAY_DE = String.raw`(?:(?:im|in\s+den)\s+(?:${words(1)})(?:Urlaub|Ferien|Meeting|Stau|Zug|Krankenhaus)|in\s+(?:einer|einem|der|dem)\s+(?:Besprechung|Meeting|Sitzung|Konferenz|Call)|auf\s+(?:${words(1)})(?:Dienstreise|Geschäftsreise|Reisen|Reise|Konferenz|Hochzeit)|krank|unterwegs|online|offline|wach|müde|fertig|bereit|erreichbar|verfügbar|verheiratet|schwanger|zu\s+Hause|daheim)`;
/** Words up to the verb "sich" belongs to: another clause or a move ("ist nach … umgezogen") ends the search. */
const SAME_VERB = String.raw`(?:(?!(?:und|ist|nach|dann)\s)[^\s.!?;,]{1,30}\s{1,3}){0,6}`;
const NOW_DE = String.raw`(?:jetzt|nun|inzwischen|mittlerweile)`;

const DE = [
  String.raw`verlie(?:ß|ss)\s+(?:(?:am|gegen|um|heute|gestern|schon)\s+){0,2}(?:${DAY_DE}|heute|gestern|früh|spät|\d|(?:${THE_DE}\s+)${EVENT_DE})`,
  String.raw`hat\s+${words(2)}${THE_DE}\s+${EVENT_DE}\s+${words(2)}verlassen`,
  String.raw`sich\s+${words(1)}(?:auf|darauf)\s+${SAME_VERB}(?:verlassen|berufen)`,
  String.raw`sich\s+${SAME_VERB}umgezogen`,
  String.raw`(?:zog|zieht)\s+${words(2)}sich\s+${words(4)}um`,
  String.raw`${THING_DE}\s+${words(2)}gewechselt`,
  String.raw`(?:wechselte|wechselt)\s+(?:${THE_DE}\s+)?${THING_DE}`,
  String.raw`(?!Arbeits|Anstellungs|Dienst)(?:Abo|Abonnement|\p{L}{0,20}Vertrag|Versicherung|Mitgliedschaft|Konto|Newsletter|Tarif)\s+${words(3)}gekündigt`,
  String.raw`(?:Pakete?|Ware[n]?|Fracht|Güter|Passagiere|Fahrgäste|Gepäck)\s+${words(3)}befördert`,
  String.raw`(?:zum|zur)\s+\p{L}{1,30}\s+des\s+(?:Tages|Monats|Jahres)(?:\s+ernannt)?`,
  String.raw`(?:vom|von\s+${THE_DE})\s+${words(1)}(?:Kauf|Vertrag|Kaufvertrag|Angebot|Buchung|Reise|Bestellung)\s+${words(2)}(?:zurückgetreten|zurück)`,
  String.raw`übernahm\s+(?:${THE_DE}\s+)?(?:Rechnung|Kosten|Getränke|Fahrt|Steuer|Moderation|Zeche|Spülen)`,
  String.raw`wurde\s+(?:zum|zur)\s+(?:${words(1)})(?:Essen|Abendessen|Mittagessen|Gespräch|Vorstellungsgespräch|Interview|Hochzeit|Party|Feier|Geburtstag|Untersuchung|Operation|Meeting|Besprechung|Vater|Mutter|Problem|Thema)`,
  String.raw`(?:ist\s+)?${NOW_DE}\s+(?:wieder\s+|gerade\s+)?${AWAY_DE}`,
  String.raw`ist\s+${NOW_DE}\s+${words(4)}(?:für\s+${words(2)}(?:Tage?|Nächte|Nacht|Wochen?)|übers\s+Wochenende|bis\s+(?:${DAY_DE}|morgen|übermorgen))`,
  String.raw`(?:isst|raucht|trinkt|braucht|fährt|spielt|mag)\s+${words(4)}nicht\s+mehr`,
  String.raw`nicht\s+mehr\s+(?:krank|müde|nötig|möglich|gültig|verfügbar|erreichbar|so|viel|lange|ganz)`,
].map(p => String.raw`(?<![\p{L}\p{N}])${p}(?![\p{L}])`);

const DAY_RU = String.raw`(?:понедельник|вторник|среду|четверг|пятницу|субботу|воскресенье)`;
const MEET_RU = String.raw`(?:встреч|созвон|звон(?:о?к)|совещани|планёрк|планерк|собеседовани|мероприяти|концерт|при[её]м|операци|дедлайн|релиз|запуск|урок)\p{L}{0,4}`;
const AWAY_RU = String.raw`(?:в\s+(?:отпуске|командировке|дороге|пути|больнице|декрете|поездке)|на\s+(?:больничном|встрече|созвоне|связи|обеде|каникулах|конференции|свадьбе)|дома|онлайн|офлайн|свобод(?:ен|на)|занята?|замужем|женат|беременна|понятно|ясно|можно|нужно|надо|знает)`;

const RU = [
  String.raw`уш(?:[её]л|ла)\s+(?:(?:в|во)\s+(?:отпуск|магазин|кино|спортзал|декрет|${DAY_RU})|на\s+(?:обед|встречу|созвон|совещание|больничный|перерыв|прогулку|свидание)|со?\s+(?:встречи|созвона|совещания|вечеринки|урока|занятия)|домой|спать|гулять|рано|раньше|поздно|вчера|сегодня)`,
  String.raw`переш(?:[её]л|ла)\s+(?:на\s+(?:«?ты»?|«?вы»?|(?:англий|рус|немец|француз|испан|украин)с?кий(?:\s+язык)?|видео|чай|кофе)|к\s+(?:\p{L}{1,20}\s+)?(?:вопрос|дел|тем|слайд|пункт|обсуждени)\p{L}{0,3}|по\s+ссылке|дорогу|улицу|через)`,
  String.raw`покинул[аи]?\s+(?:\p{L}{1,20}\s+)?(?:чат|встречу|звонок|созвон|комнату|здание|помещение|офис|группу(?!\s+компаний)|вечеринку|совещание|заседание|зал)`,
  String.raw`присоединил(?:ся|ась)\s+(?:к\s+)?(?:нам|ним|нему|ней|мне|(?:\p{L}{1,20}\s+)?(?:звонку|созвону|встрече|ужину|обеду|завтраку|чату|беседе|разговору|совещанию|обсуждению|вечеринке|конференции))`,
  String.raw`сменил[аи]?\s+(?:\p{L}{1,20}\s+)?(?:тему|пароль|телефон|номер|прич[её]ску|фамилию|шины|резину|аватар|одежду|обувь|батарейки|замок|ноутбук|банк|тон)`,
  String.raw`повысили\s+(?:\p{L}{1,20}\s+)?(?:цен|тариф|ставк|налог|голос|стоимост|аренд|плат)\p{L}{0,3}`,
  String.raw`назначили\s+${words(1)}(?:${MEET_RU}|дату|время|лечение|анализы|на\s+(?:${DAY_RU}|завтра))`,
  String.raw`${MEET_RU}\s+${words(2)}(?:назначен[аы]?|переехал[аи]?|переш(?:[её]л|ла))`,
  String.raw`переехал[аи]?\s+на\s+(?:${DAY_RU}|завтра|следующ(?:ую|ий)\s+(?:неделю|месяц)|\d)`,
  String.raw`стала?\s+(?!(?:работать|жить|руководить|возглавлять|управлять|заведовать|вести|преподавать|служить|трудиться|представлять|отвечать)(?!\p{L}))(?:\p{L}{2,30}(?:ть|ться|чь)|отцом|матерью|мамой|папой|бабушкой|дедушкой|т[её]тей|дядей|лучше|хуже|больше|меньше|чаще|реже|известно|понятно|ясно|(?:сотрудником|сотрудницей|работником)\s+(?:месяца|года))`,
  String.raw`теперь\s+(?:\p{L}{1,20}\s+)?${AWAY_RU}`,
  String.raw`теперь\s+${words(4)}(?:на\s+(?:выходные|неделю|(?:пару|несколько|два|две|три|\d{1,2})\s+(?:дня|дней|недел\p{L}{1,3}))|до\s+(?:понедельника|вторника|среды|четверга|пятницы|субботы|воскресенья|завтра))`,
  String.raw`больше\s+не\s+(?:ест|пь[её]т|курит|нужн\p{L}{0,3}|играет|водит|болеет|любит|звонит|пишет|приходит|действует)`,
].map(p => String.raw`(?<![\p{L}\p{N}])${p}(?!\p{L})`);

/** A departure with its time, and what follows in the sentence. */
const LEFT_WHEN = new RegExp([
  String.raw`\bleft\s+(?:${WHEN_EN})`,
  String.raw`(?<![\p{L}\p{N}])verlie(?:ß|ss)\s+(?:(?:am|gegen|um|heute|gestern|schon)\s+){0,2}(?:${DAY_DE}|heute|gestern|früh|spät|\d)`,
  String.raw`(?<![\p{L}\p{N}])уш(?:[её]л|ла)\s+(?:(?:в|во)\s+${DAY_RU}|рано|раньше|поздно|вчера|сегодня)`,
].map(p => String.raw`${p}(?![\p{L}\p{N}])((?:[^.!?;]|\.(?=\p{L})){1,120})`).join("|"), "giu");
const TO_JOB = /(?:^|\s)(?:to|for|join(?:s|ed|ing)?|(?:works?|working|started|job|role|position)\s+at|zur?|nach|für|(?:arbeitet|arbeiten|beginnt|startet)\s+bei|в|во|к|на)\s+$/iu;
/** What makes the name part of another one, or of a visit: "Beta Labs", "Beta-Konferenz", "Beta sales conference". A legal form does not. */
const OTHER_NAME = new RegExp(String.raw`^(?:[\p{L}\p{N}’'-]|\.\p{L}|\s+(?!(?:GmbH|AG|SE|KG|Inc|Ltd|LLC|Corp)(?!\p{L}))(?:\p{Lu}|(?:(?!(?:and|as|at|for|from|in|on|to|with)\s)[\p{L}\p{N}&’'-]{1,30}\s+){0,3}(?:${EVENT_EN}|trip|summit|visit)(?!\p{L})))`, "u");

/** Whether `text` goes on to a job at `employer`, wherever else it names it. In doubt it does not, and the earlier employer stays. */
function toEmployer(text: string, employer: string): boolean {
  const [inText, name] = [text.toLowerCase(), employer.toLowerCase()];
  for (let at = inText.indexOf(name); at >= 0; at = inText.indexOf(name, at + 1)) {
    if (TO_JOB.test(text.slice(Math.max(0, at - 24), at)) && !OTHER_NAME.test(text.slice(at + name.length))) return true;
  }
  return false;
}

/** "left yesterday from Acme to Beta": the sentence goes on to the new employer `value`, so the time hides no trip. */
function leftForEmployer(fact: string, value: string): boolean {
  return Array.from(fact.matchAll(LEFT_WHEN)).some((m) => toEmployer((m[1] ?? m[2] ?? m[3])!, value));
}

/** Every repetition is bounded, so hostile text stays fast (tests/fact_slots.test.ts times it). */
const OTHER_MEANING = new RegExp([...EN, ...DE, ...RU].join("|"), "giu");

/** "left Berlin for Porto" is a move; "left for Porto" and "left Monday for Porto" are trips. */
// eslint-disable-next-line regexp/no-useless-assertions -- the guard in DAY_EN serves the other patterns ("monday.com")
const LEFT_FOR = new RegExp(String.raw`\bleft\s+(?:(?:${WHEN_EN})\s+)?for\s+(?!good\b)([^.!?;]{1,80})`, "giu");
const TO_STAY = /\b(?:for\s+good|permanently|forever|to\s+(?:live|stay))\b/iu;

/**
 * Whether `fact` states a change by a word of `cue`. `slot` is the slot the
 * fact carries: somebody who "left Monday for Beta" took a job there when Beta
 * is the employer, and made a trip when it is a place.
 */
export function statesChange(fact: string, cue: RegExp, slot: { dimension: string; value?: string | null }): boolean {
  if (!cue.test(fact)) return false;
  if (slot.dimension === "employer" && slot.value && leftForEmployer(fact, slot.value)) return true;
  let jobChange = false;
  const rest = fact.replace(LEFT_FOR, (whole, to: string) => {
    if (slot.dimension === "location") return TO_STAY.test(to) ? whole : " ";
    jobChange ||= Boolean(slot.value) && toEmployer(whole, slot.value!);
    return whole;
  });
  return jobChange || cue.test(rest.replace(OTHER_MEANING, " "));
}

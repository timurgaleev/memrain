/**
 * Slot history questions and the typed-fact classifier, both deterministic (no
 * model call). A question that asks for history ("who led X before", "every
 * role she held", "oldest first") and not for the current value names the
 * slot dimensions it asks about (slotHistoryDimensions); the query facts block
 * then keeps their ended values, oldest first. classifyFactType gives the
 * typed slot a stored fact's text points at, for the read-only preview.
 */
/* eslint-disable regexp/no-useless-assertions, regexp/no-useless-non-capturing-group, regexp/no-contradiction-with-assertion, regexp/no-unused-capturing-group, regexp/prefer-character-class, regexp/no-useless-escape, regexp/no-useless-character-class, regexp/no-extra-lookaround-assertions, regexp/no-dupe-characters-character-class -- the cue patterns are kept as one readable source of truth; style rewrites would only obscure them */
import { CUE_TEXT_CHARS, FACT_TYPE_DIMENSIONS } from "./fact-slots.ts";

/** Characters of a question the history cues read; several cues are quadratic in the worst case. */
const HISTORY_QUERY_CHARS = 512;

const ORDER_LIST_CUE = /\b(?:oldest|earliest|newest|latest|most\s+recent)\s+first(?!(?:-|–|—))(?=\s*(?:[,.;:?!\)\]]|$|\b(?:to|through|until|till|and|or|then|for|in|of|at|from|with|by|please|list|show|give|name|tell|where|who|what|which)\b))/i;
// eslint-disable-next-line regexp/no-super-linear-move -- input capped (HISTORY_QUERY_CHARS / CUE_TEXT_CHARS); tests/fact_types.test.ts times the worst case
const HELD_LIST_CUE = /(?<!\b(?:be|being|is|are|get|gets|getting|stay|stays|kept|keep|keeps|keeping|remain|remains|remained)\s+)\bheld(?!\s+(?:up|back|off|onto|on\s+to|responsible|accountable|liable|captive|hostage|steady|firm|constant)\b|\s+on(?=\s*[?!.;,]|$))\b/i;
const PRESENT_VENUE_HELD_RE = /\b(?:where|when)\s+(?:is|are)\b[^?!.;]{0,80}\bheld\b/i;

const EVERY_UNIT_BLOCK = '(?:day|days|week|weeks|month|months|year|years|hour|hours|minute|minutes|morning|mornings|afternoon|evening|night|weekday|weekdays|weekend|weekends|monday|tuesday|wednesday|thursday|friday|saturday|sunday|time|single|other)';
const EVERY_PAST_VERBS = String.raw`had|held|used|worked|lived|been|was|were|did|ever|over time|history|stints?|led|ran|headed|managed|directed|oversaw|supplied|contracted|resided|relocated|moved|joined|served|(?:has|have)\s+(?:ever\s+)?(?:run|overseen)`;
const EVERY_STINT_NOUNS = 'stints?|versions?|changes?|updates?|roles|titles|jobs|positions|employers|companies|cities|salaries|managers|addresses|valuations|vendors|suppliers|providers|contractors|leads|leaders|heads|firms|organizations|workplaces|places|head offices|headquarters';
const EVERY_STINT_CUE = new RegExp(
  `\\bevery\\s+(?!${EVERY_UNIT_BLOCK}\\b)[\\p{L}\\p{N}_-]+(?:\\s+[\\p{L}\\p{N}_-]+){0,4}\\b.*\\b(${EVERY_PAST_VERBS})\\b`
  + `|\\b(all|every)\\s+(?:of\\s+)?(?:the\\s+)?(?:past\\s+)?(${EVERY_STINT_NOUNS})\\b`
  + `|\\b(all|every)\\s+(?:of\\s+)?(?:the\\s+)?(?:past\\s+)?(?:people|person)\\s+who\\s+(?:has|have|had|ever|led|ran|headed|managed|directed|oversaw|worked|served)\\b`,
  'iu',
);
const PLURAL_HISTORY_NOUNS = String.raw`vendors|suppliers|providers|contractors|(?<!\b(?:sales|inbound|outbound|qualified|marketing|warm|cold|pipeline|generated|converted|prospect|customer|new|monthly|weekly|daily)\s)leads(?!\s+time\b)|leaders|heads|managers|bosses|supervisors|teams|departments|divisions|plans|tiers|subscriptions|offices|head\s+offices|headquarters|firms|organizations|workplaces|places|locations|cities|roles|titles|jobs|positions|employers|companies|salaries|valuations|budgets`;
const PERFECT_PARTICIPLES = String.raw`(?:had|been|used|worked|lived|held|led|run|ran|headed|managed|directed|overseen|oversaw|supplied|contracted|hired|resided|relocated|moved|served|joined|partnered|purchased|bought|sourced|owned|employed|occupied|operated|billed|charged|paid|received|earned|raised|changed|switched)`;
const PLURAL_PAST_CUE = new RegExp(
  String.raw`\b(?:which|what|list|name|show|give|tell\s+(?:me|us))\b[^?!.;]{0,40}\b(?:${PLURAL_HISTORY_NOUNS})\b[^?!.;]{0,80}\b(?:(?:has|have)\s+(?:[\p{L}\p{N}'’.-]+\s+){0,5}(?:ever\s+)?${PERFECT_PARTICIPLES}|had|did|was|were|ran|oversaw|worked|lived|resided|relocated|(?:who|that)\s+(?:led|ran|headed|managed|directed|oversaw|supplied|used|contracted))\b`,
  'iu',
);

/** Question cues; `_E_` stands where a caller may substitute the entity name (unused here, so those groups stay optional). */
const ENTITY_PLACEHOLDER = '_E_';
const WORK_MODE_ADV = String.raw`(?:(?:remotely|hybrid|part-time|full-time|temporarily|briefly|primarily|mostly|directly|exclusively|previously|formerly)\s+)?`;
const WORK_FROM_NON_LOC = String.raw`(?:scratch|memory|first\s+principles|the\s+ground\s+up|behind|dawn|dusk|morning|noon|night|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\b|\d`;
const WORK_OUT_OF_NON_LOC = String.raw`order|sync|curiosity|habit|necessity|spite|fear|bounds|date|luck|stock|reach|control|print|focus|touch|mind|hand|sight|tune|step|place|line|character|context|season|time|nowhere|nothing`;
const WORK_AS_ROLE_IDIOM_SHARED = String.raw`of|if|though|expected|intended|designed|planned|advertised|described|documented|specified|requested|promised|scheduled|usual|normal|follows|part\s+of|(?:well|hard|fast|quickly|closely|long|much|far|early|late|often)\s+as`;
const WORK_AS_ROLE_QUERY_CUE = String.raw`work(?:s|ed|ing)?\s+as(?!\s+(?:${WORK_AS_ROLE_IDIOM_SHARED})\b)`;
const WORK_AS_ROLE_FACT_CUE = String.raw`work(?:s|ed|ing)?\s+${WORK_MODE_ADV}as(?!\s+(?:${WORK_AS_ROLE_IDIOM_SHARED}|before)\b)`;
const LEAD_ORG_OBJECTS = '(?:operations|ops|engineering|eng|product|security|finance|accounting|marketing|infrastructure|infra|customer support|support|logistics|design|hr|people ops|human resources|comms|communications|sales|company|startup|firm|venture|practice|agency|studio|fund|shop|subsidiary|labs?|org|organization|team|division|department|group|unit|business|office|branch|site|project|program|platform)';
const LEAD_ARTIFACT_VETO = String.raw`(?!\s+(?:(?!\b(?:at|for|of|in|on|over|since|before|after|during|from|until|with|by)\b)[\p{L}\p{N}-]+\s+){0,3}(?:tests?|benchmarks?|scripts?|jobs?|pipelines?|builds?|queries|migrations?|experiments?|evals?|checks?|audits?|scans?|reports?|simulations?|drills?|workshops?|interviews?|sprints?|campaigns?|ads?|models?|servers?|nodes?|containers?|clusters?|backups?|deployments?|deploys?|suites?|runners?|tasks?|processes?|services?|workloads?|metrics?|logs?|demos?|trials?|pilots?|reviews?|sessions?|meetings?|calls?|syncs?|events?|studies|analyses|analysis)\b)`;
const LEAD_OBJECT_GUARD = String.raw`(?:(?:the|its|their|our)\s+)?${LEAD_ORG_OBJECTS}\b${LEAD_ARTIFACT_VETO}`;
const WHO_EPISTEMIC_CLAUSE = String.raw`(?:(?:did|do|does)\s+(?:i|we|you|they|he|she|people|everyone|(?:my|our|your|the)\s+(?:notes?|records?|docs?|logs?|memory))\s+(?:think|believe|know|assume|hear|understand|expect|recall|remember|suppose|say|report|mention|show|record)|(?:had|have|has)\s+(?:i|we|you|they|he|she)\s+(?:been\s+(?:told|informed|led\s+to\s+believe)|heard|thought|believed|known|assumed|understood)|(?:was|were)\s+(?:i|we|you|they|he|she)\s+(?:told|informed|led\s+to\s+believe)|(?:was|were)\s+(?:thought|believed|known|said|reported|assumed|understood|supposed)\s+to\s+(?:be|have(?:\s+been)?))`;
const RUN_DATE_FOLLOW = String.raw`(?:over|since|before|after|during|from|between|until|till|up\s+to|prior\s+to|back\s+in|historically|previously|formerly|throughout|as\s+of|at\s+th(?:e|at)\s+time|in\s+(?:\d{4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*|q[1-4])|on\s+(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4}|\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{1,2}))`;
const RUN_LEAD_LOOKAHEAD = String.raw`(?=\s+(?:(?:the|its|their|our)\s+)?(?:${ENTITY_PLACEHOLDER}(?:['’]s)?\s+|['’]s\s+)?(?:${LEAD_ORG_OBJECTS}|it|them)\b${LEAD_ARTIFACT_VETO}|\s+(?:the\s+)?${ENTITY_PLACEHOLDER}\b(?!-)(?:\s+${RUN_DATE_FOLLOW}\b|\s*[?!.;,]|$)|\s+${RUN_DATE_FOLLOW}\b|\s*[?!.;,]|$)`;

const HISTORY_CUE = /\b(before|earlier|earliest|previous(ly)?|prior|former(ly)?|used to|originally|first|history|historically|timeline|ever|over time|over the years|chronolog\w*|sequence|ago|back then|at the time|no longer|any ?more|in the past|stints?|changed|changes|changing|evolv\w*|progression|trajectory)\b/i;
const CHRONO_START_NONVERB = String.raw`(?:oldest|earliest|first|initial|beginning)`;
const CHRONO_START_ANCHOR = String.raw`(?:oldest|earliest|first|initial|start|beginning)`;
const CHRONO_END_ANCHOR = String.raw`(?:newest|latest|most\s+recent(?:ly)?|current(?:\s+one)?|(?:the\s+)?present|today|now)`;
const CHRONO_RANGE_CONNECTOR = String.raw`(?:to|through|until|till|up\s+to|and\s+ending\s+(?:with|at))`;
const CHRONO_ORDER_FIRST_BOUNDARY = String.raw`(?!(?:-|–|—))(?=\s*(?:[,.;:?!\)\]]|$|\b(?:to|through|until|till|and|or|then|for|in|of|at|from|with|by|please|list|show|give|name|tell|where|who|what|which)\b))`;
const CHRONO_POSSESSIVE = String.raw`(?:(?:the|her|his|their|its|our|my)\s+)?`;
const CHRONO_RANGE_ENDPOINT_SRC = String.raw`\b(?:(?:from|starting\s+(?:with|from|at))\s+${CHRONO_POSSESSIVE}${CHRONO_START_ANCHOR}(?:\s+[\p{L}\p{N}'’-]+){0,2}\s+${CHRONO_RANGE_CONNECTOR}\s+${CHRONO_POSSESSIVE}${CHRONO_END_ANCHOR}|${CHRONO_START_ANCHOR}(?:\s+${CHRONO_RANGE_CONNECTOR}\s+|-to-)(?:the\s+)?${CHRONO_END_ANCHOR}|(?:from\s+)?(?:the\s+)?(?:most\s+recent|latest|newest)\s+first${CHRONO_ORDER_FIRST_BOUNDARY}|from\s+(?:the\s+)?(?:most\s+recent|latest|newest|current(?:\s+one)?)\s+(?:back\s+)?to\s+(?:the\s+)?${CHRONO_START_ANCHOR}|(?:the\s+)?(?:most\s+recent|latest|newest|current(?:\s+one)?)\s+(?:back\s+to\s+(?:the\s+)?${CHRONO_START_ANCHOR}|to\s+(?:the\s+${CHRONO_START_ANCHOR}|${CHRONO_START_NONVERB})))\b`;
const CHRONO_RANGE_ENDPOINT_RE = new RegExp(CHRONO_RANGE_ENDPOINT_SRC, 'iu');
const CHRONO_RANGE_ENDPOINT_GLOBAL = new RegExp(CHRONO_RANGE_ENDPOINT_SRC, 'giu');
const CURRENT_VALUE_CUE = /\b(now|nowadays|currently|current|latest|most recent(?:ly)?|newest|today|these days|at the moment|at present|presently|as of (?:today|now))\b/i;
// eslint-disable-next-line regexp/no-super-linear-backtracking -- input capped (HISTORY_QUERY_CHARS / CUE_TEXT_CHARS); tests/fact_types.test.ts times the worst case
const PRESENT_ENDPOINT_CUE = /\b(?:(?:up\s+to|until|till|through|vs\.?|versus|compared\s+(?:to|with))\s+(?:today|now|the\s+present)|(?:(?:from|since)\s+[^?,.;]{1,40}?\s+(?:to|until|till|through)|between\s+[^?,.;]{1,40}?\s+and)\s+(?:today|now|the\s+present))\b/gi;
const PAST_REFERENCE_CUE = /\b(?:(?:before|prior\s+to|earlier\s+than|until|till)\s+(?:[^?,.;]{0,32}?\b)?(?:current|currently|latest|most\s+recent(?:ly)?|today|now|present)\b|(?:latest|most\s+recent(?:ly)?|newest)\s+[^?,.;]{1,32}?\b(?:before|prior\s+to|until|till|in|as\s+of)\s+(?:(?:19|20)\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+(?:19|20)\d{2}|q[1-4]\s+(?:19|20)\d{2})\b)/gi;

/** Whether the question asks for a current value ("now", "currently", "latest"), past-reference phrases aside. */
export function isCurrentValueQuery(query: string): boolean {
  const stripped = query.replace(PRESENT_ENDPOINT_CUE, " ").replace(PAST_REFERENCE_CUE, " ").replace(CHRONO_RANGE_ENDPOINT_GLOBAL, " ");
  return CURRENT_VALUE_CUE.test(stripped);
}

/** Whether the question asks about the past by a plain-English history or ordering cue. */
export function hasHistoryCue(query: string): boolean {
  if (isCurrentValueQuery(query)) return false;
  return HISTORY_CUE.test(query) || CHRONO_RANGE_ENDPOINT_RE.test(query);
}

/** Each entry: [dimension, question cue, plural cue that alone implies history (a slot held one at a time) or null]. */
const DIMENSION_CUES: ReadonlyArray<readonly [string, RegExp, RegExp | null]> = [
  ['role', new RegExp(String.raw`\b(roles?|titles?|jobs?|positions?|${WORK_AS_ROLE_QUERY_CUE})\b`, 'i'), /\b(roles|titles|jobs|positions)\b/i],
  ['employer', new RegExp(
    String.raw`\b(employers?|compan(?:y|ies)|workplaces?|work(?:s|ed|ing)? (?:at|for)|where\b[^?!.;]{0,80}\b(?:(?<!\b(?:the|a|an|this|that|these|those|my|your|his|her|its|our|their|some|any|no|all|more|such)\s+(?:${ENTITY_PLACEHOLDER}\s+)?)(?<!['’]s\s+(?:${ENTITY_PLACEHOLDER}\s+)?)work(?:s|ed|ing)?(?!\s+(?:from|remotely|out|off|up|through|around|well|properly|correctly|hard|late|overtime|polic(?:y|ies)|permits?|visas?|orders?|items?|logs?|schedules?|hours|done|completed|published|presented|performed)\b)|employed))\b`,
    'i',
  ), /\b(employers|companies|workplaces)\b/i],
  ['location', /\b(cit(?:y|ies)|locations?|headquarters|hq|head offices?|main offices?|home offices?|central offices?|corporate offices?|headquartered|located|lived|lives?|living|resided|residing|resides?|settled in|based in|where\b[^?!.;]{0,80}\b(?:based(?!\s+on\b)|work(?:s|ed|ing)?\s+from\b)|relocat(?:e|ed|es|ing)|moved)\b/i, /\b(cities|locations)\b/i],
  ['team', new RegExp(String.raw`\b(teams|departments?|divisions?|squads?|(?:which|what|every|each|the|his|her|their|'s)\s+(?:${ENTITY_PLACEHOLDER}\s+)?team(?!\s+leads?\b))\b`, 'i'), null],
  ['manager', /\b(managers?|boss(?:es)?|supervisors?|report(?:s|ed|ing)? to)\b/i, null],
  ['compensation', /\b(compensations?|salar(?:y|ies)|wages?|stipends?|paychecks?|pay bands?)\b/i, /\b(compensations|salaries|wages|stipends|paychecks|pay bands)\b/i],
  ['status', /\b(status(?:es)?|stages?|phases?)\b/i, null],
  ['plan', /\b(plans?|tiers?|subscriptions?|packages?)\b/i, null],
  ['valuation', /\b(valuations?|market caps?)\b/i, /\b(valuations|market caps)\b/i],
  ['budget', /\b(budgets?|spending limits?|spend caps?|spending caps?)\b/i, null],
  ['lead', new RegExp(
    String.raw`\b(lead(?!\s+time\b)|(?<!\b(?:sales|inbound|outbound|qualified|marketing|warm|cold|pipeline|generated|converted|prospect|customer|new|monthly|weekly|daily)\s)leads(?!\s+time\b)|leaders?|leadership|[\p{L}]+_leads?(?!\s+time\b)|heads? of (?:[\p{L}]+|${ENTITY_PLACEHOLDER})|at\s+the\s+helm(?:\s+of)?|(?:vp|vice\s+president|director)\s+of\s+${LEAD_OBJECT_GUARD}|responsible\s+for\s+${LEAD_OBJECT_GUARD}|who\s+(?:${WHO_EPISTEMIC_CLAUSE}\s+)?(?:(?:has|have|had)\s+(?:(?:ever|previously|formerly)\s+)?(?:been\s+)?|(?:is|are|was|were)\s+(?:(?:previously|formerly|still)\s+)?)?(?:led(?!\s+(?:to|up\s+to|into|away|astray|off|out|on)\b)|leading(?!\s+(?:to|up\s+to|into|away|astray|off|out|on)\b)|(?:headed|heading)(?!\s+(?:to|toward|towards|back|home|out|into|over|down|away|off|north|south|east|west)\b)|overseen|oversaw|overseeing|(?:run|runs|ran|running|direct|directs|directed|directing|chair|chairs|chaired|chairing|steer|steers|steered|steering)${RUN_LEAD_LOOKAHEAD}|(?:manage|manages|managed|managing)\s+${LEAD_OBJECT_GUARD})|(?:run|runs|ran|running|direct|directs|directed|directing|manage|manages|managed|managing|chair|chairs|chaired|chairing|steer|steers|steered|steering) (?:the )?(?:operations|ops|engineering|product|security|finance|accounting|marketing|infrastructure|infra|customer support|support|logistics|design|hr|people ops|human resources|comms|communications|sales) (?:at|for|of)|(?:led|headed|overseen|directed) by|in charge of|dris?)\b`,
    'iu',
  ), null],
  // eslint-disable-next-line regexp/no-super-linear-backtracking -- input capped (HISTORY_QUERY_CHARS / CUE_TEXT_CHARS); tests/fact_types.test.ts times the worst case
  ['vendor', /\b(vendors?|suppliers?|providers?|contractors?|supplied|supplying|to supply|(?:buys?|bought|buying|purchas(?:e|es|ed|ing)|sourc(?:e|es|ed|ing))\s+(?:[^?!.;,\n]{0,30}\s+)?from|contract(?:s|ed|ing)?\s+(?:with|from)|partner(?:ed|ing)\s+with|(?<!(?:\b(?:the|what|which|their|its|our|his|her|some|any|more|extra|new|spare|raw|these|those|office|medical|cleaning|school|art|craft|pet|building|emergency|lab|kitchen|shipping|packing|safety)|['’]s)\s)supplies)\b/i, null],
];

/** Fact-text cues of each typed slot. */
const DIMENSION_FACT_CUES: ReadonlyMap<string, RegExp> = new Map([
  ['role', new RegExp(String.raw`\b(roles?|titles?|jobs?|positions?|promoted|hired as|joined as|became|${WORK_AS_ROLE_FACT_CUE}|began as|started (?:out )?as|named|appointed|ceo|cto|cfo|coo|vp|director|manager|engineer|analyst|intern|lead|architect|head of|chief)\b`, 'i')],
  ['employer', new RegExp(
    String.raw`\b(employers?|compan(?:y|ies)|workplaces?|work(?:s|ed|ing)?\s+${WORK_MODE_ADV}(?:at|for)|started (?:(?:a|an|the|his|her|their)\s+(?:new\s+)?)?(?:job|position|role)\s+(?:at|with)|started\s+at(?=\s+(?!\d|[$€£¥]|(?:noon|midnight|dawn|dusk)\b)(?-i:\p{Lu}))|took (?:a|the) (?:new )?job (?:at|with)|joined|left|quit|resigned|hired(?=\s+(?:by|at|as)\b|\s+(?-i:\p{Lu}))|recruited(?=\s+(?:by|at)\b|\s+(?-i:\p{Lu}))|employed(?=\s+(?:by|at)\b|\s+(?-i:\p{Lu})))\b`,
    'iu',
  )],
  ['location', new RegExp(
    String.raw`\b(cit(?:y|ies)|locations?|headquarters|hq|head offices?|main offices?|home offices?|central offices?|corporate offices?|headquartered|located (?:in|at)|lived|lives?|living|resided|residing|resides? in|settled in|settles? in|settling in|based (?:in|out of)|work(?:s|ed|ing)?\s+(?:${WORK_MODE_ADV}from(?!\s+(?:${WORK_FROM_NON_LOC}))|${WORK_MODE_ADV}out\s+of(?!\s+(?:${WORK_OUT_OF_NON_LOC})\b)|remotely\s+in\b)|relocat(?:ed|es|ing)|moved to)\b`,
    'i',
  )],
  ['team', /\b(teams?|departments?|divisions?|squads?|orgs?|unit)\b/i],
  ['manager', /\b(managers?|boss(?:es)?|supervisors?|report(?:s|ed|ing)? to|managed by)\b/i],
  ['compensation', /\b(compensations?|salar(?:y|ies)|wages?|stipends?|paychecks?|pay bands?|bonus(?:es)?|raises?|earns?|paid|comp)\b|\$\s*\d/i],
  ['status', /\b(status(?:es)?|stages?|phases?|seed|series [a-z]|active|paused|closed|archived|beta|ga|launched|deprecated|retired|on hold)\b/i],
  ['plan', /\b(plans?|tiers?|subscriptions?|packages?|free|starter|pro|enterprise|basic|premium|upgraded|downgraded)\b/i],
  ['valuation', /\b(valuations?|valued at|market caps?|worth)\b/i],
  ['budget', /\b(budgets?|spending limits?|spend caps?|allocated|allocation)\b/i],
  ['lead', new RegExp(
    String.raw`\b(leads?(?!\s+time\b)|leaders?|leadership|[\p{L}]+_leads?(?!\s+time\b)|at\s+the\s+helm(?:\s+of)?|(?:vp|vice\s+president|director)\s+of\s+${LEAD_OBJECT_GUARD}|led by|directed\s+by|(?<![-/–])(?-i:[Ll]ed)\s+${LEAD_OBJECT_GUARD}|(?:is|are|was|were|been|started|began|to)\s+leading(?!\s+(?:to|up\s+to|into|away|astray|off|out|on)\b)|leading\s+${LEAD_OBJECT_GUARD}|headed by|(?:headed|heading)(?:\s+up)?\s+${LEAD_OBJECT_GUARD}|head of|in charge of|(?:runs?|ran|running|directs?|directed|directing|manages?|managed|managing|chairs?|chaired|chairing|steers?|steered|steering|responsible\s+for)\s+${LEAD_OBJECT_GUARD}|oversees?|oversaw|overseen|overseeing|dris?|took over|handed (?:off|over)|reassigned|appointed|named|succeeded)\b`,
    'iu',
  )],
  // eslint-disable-next-line regexp/no-super-linear-backtracking -- input capped (HISTORY_QUERY_CHARS / CUE_TEXT_CHARS); tests/fact_types.test.ts times the worst case
  ['vendor', /\b(vendors?|suppliers?|providers?|contractors?|outsourc(?:ed?|ing)|procure(?:d|ment)|contract(?:s|ed|ing)? (?:with|to|from)|(?:buys?|bought|buying|purchas(?:e|es|ed|ing)|sourc(?:e|es|ed|ing))\s+(?:[^.!?,\n]{0,30}\s+)?from|partner(?:s|ed|ing)?\s+with|moved (?:its|their|our|the) contracts?|switched (?:to|from)|migrated (?:to|from)|transitioned|swapped|replaced|supplied by|(?<!(?:\b(?:the|what|which|their|its|our|his|her|some|any|more|extra|new|spare|raw|these|those|office|medical|cleaning|school|art|craft|pet|building|emergency|lab|kitchen|shipping|packing|safety)|['’]s)\s)supplies|(?<!\b(?:a|an|the|this|that|these|those|my|your|his|her|its|our|their|some|any|no|each|every|enough|extra|more|less|much|sufficient|insufficient|additional|in|on|of|for|with|from|without|short|excess|limited|scarce|tight|ample|large|small|big|huge|massive|tiny|low|high|good|bad|new|old|full|half|whole|entire|fresh|steady|constant|reliable|backup|reserve|emergency|local|domestic|global|world|total|daily|weekly|monthly|quarterly|annual|yearly|money|power|water|food|energy|fuel|gas|air|blood|labor|labour)\s)(?<!['’]s\s)(?<![a-z0-9]-(?:day|week|month|year|hour|minute|term|time)\s)(?<!\b(?:a|an)\s+[a-z0-9-]+\s)supply(?=\s+(?!(?:of|in|on|at|for|from|by|to|about|under|over|during|since|until|before|after|through|between|into|onto|out|off|up|down|against|near|around|across|beyond|without|and|or|but|that|which|is|are|was|were|be|been|has|have|had|will|would|can|could|may|might|must|should|do|does|did|dropped|fell|rose|grew|exceeded|tightened|improved|declined|increased|decreased|remained|stayed|lasted|ran|runs|hit|reached|peaked|chain|chains|line|lines|demand|side|shock|shocks|shortage|shortages|constraint|constraints|issue|issues|problem|problems|disruption|disruptions|bottleneck|bottlenecks|depot|room|closet|store|kit|kits|drop|drops|level|levels|stock|stocks|reserve|reserves|buffer|buffers|base|network|hub|hubs|risk|risks|cost|costs|price|prices|curve|gap|deficit|surplus|glut|mix|cap|limit|limits|plan|plans|model|models|strategy|system|systems)\b)[a-z0-9])|supplied|supplying|provided by|hosts?|hosted (?:on|by)|runs? on)\b/i],
]);

function hasExplicitHistoryCue(query: string): boolean {
  return ORDER_LIST_CUE.test(query)
    || (HELD_LIST_CUE.test(query) && !PRESENT_VENUE_HELD_RE.test(query))
    || EVERY_STINT_CUE.test(query)
    || PLURAL_PAST_CUE.test(query)
    || hasHistoryCue(query);
}

/**
 * The typed slot dimensions a history question asks about, or none: a
 * current-value question, or one with neither a history cue nor a slot named
 * in the plural ("her employers").
 */
export function slotHistoryDimensions(raw: string): string[] {
  const query = raw.slice(0, HISTORY_QUERY_CHARS);
  if (isCurrentValueQuery(query)) return [];
  const matched = DIMENSION_CUES.filter(([, cue]) => cue.test(query));
  if (matched.length === 0) return [];
  if (!hasExplicitHistoryCue(query) && !matched.some(([, , plural]) => plural !== null && plural.test(query))) return [];
  return matched.map(([dimension]) => dimension).filter(d => FACT_TYPE_DIMENSIONS.has(d));
}

/**
 * The typed slots a fact's text points at, in vocabulary order (empty: none).
 * A cue match, not the tagger's verdict: the preview counts with it.
 */
export function classifyFactType(raw: string): string[] {
  const fact = raw.slice(0, CUE_TEXT_CHARS);
  return [...FACT_TYPE_DIMENSIONS].filter(d => DIMENSION_FACT_CUES.get(d)?.test(fact));
}

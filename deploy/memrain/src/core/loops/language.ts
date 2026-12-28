/**
 * Which language a promise is in, and what follows from it (extract.ts,
 * settlement.ts). The word rules of this folder read English, German and
 * Russian. An item in any other language rests on what the model says of it
 * (`speech`, `how`) and on the rules that need no words: who wrote it, in which
 * message, whether it asks.
 *
 * The model's language name alone never opens that second way: the text must
 * not read as English, German or Russian either, so a mislabelled sentence
 * still meets the word rules.
 *
 * shortcut: Cyrillic without a letter Russian lacks (Bulgarian) reads as
 * Russian and keeps the word rules; tell them apart when someone needs it.
 *
 * Deterministic and free: no model, no network.
 */

/** What the model says a promise's or decision's own sentence is. */
export type Speech = "firm" | "conditional" | "reported" | "other";
/** What the model says a later sentence did to the item. */
export type SettledHow = "done" | "cancelled" | "postponed" | "other";

const SPEECH: ReadonlySet<unknown> = new Set<Speech>(["firm", "conditional", "reported", "other"]);
const HOW: ReadonlySet<unknown> = new Set<SettledHow>(["done", "cancelled", "postponed", "other"]);

/** The model's own value, or null for a missing or unknown one: it then vouches for nothing. */
export const speechOf = (v: unknown): Speech | null => (SPEECH.has(v) ? v as Speech : null);
export const howOf = (v: unknown): SettledHow | null => (HOW.has(v) ? v as SettledHow : null);
/** A language code ("fr", "pt-BR"), or null for anything else, "undetermined" included. */
export function langOf(v: unknown): string | null {
  const code = typeof v === "string" ? /^([a-z]{2,3})(?:[-_][a-z0-9]{2,8})?$/i.exec(v.trim())?.[1]?.toLowerCase() : undefined;
  return code === undefined || ["und", "zxx", "mul", "mis"].includes(code) ? null : code;
}

const WORD_RULE_LANGS: ReadonlySet<string> = new Set(["en", "eng", "de", "deu", "ger", "ru", "rus"]);
export const hasWordRules = (lang: string): boolean => WORD_RULE_LANGS.has(lang);

const list = (text: string): ReadonlySet<string> => new Set(text.split(/\s+/).filter(Boolean));
/** Everyday words that are no word of the other languages written in Latin letters. */
const EN = list(`the and you your would will this that with are they what please from if our she his which there should could about after before
  tomorrow today yesterday friday monday tuesday wednesday thursday have been said not yet`);
const DE = list(`und ich nicht ist auf f\u00FCr wir werde werden bitte eine einen dass auch haben sagte ihnen sie wird kann zum zur vom beim aus wenn \u00FCber schickt schicke schicken gesagt versprochen meinte`);
/** Everyday words some other language has too: they count only beside one of those above. */
const EN_ALSO = list(`is it to of for be by in on at we he her my me has was were can but as i an`);
const DE_ALSO = list(`der die das den dem ein es im in mit von zu mir dir ihr du er hat habe noch morgen heute schon`);
/** Everyday words of other languages written in Latin letters that English and German have not. */
const OTHER = list(`la le les et est je vous nous il elle que qui un une pas pour dans avec sur votre notre merci bonjour ne sont au aux ce
  el los las una por con para lo su al del gli di che sono ti non os uma na em
  de het een en ik jij van niet voor dat op naar maar wordt jest dla czy jak pani och att jag det som inte jeg ikke og`);
/** Everyday Russian words that Ukrainian and Belarusian write otherwise. */
const RU = list(`\u0447\u0442\u043E \u044D\u0442\u043E \u0435\u0441\u043B\u0438 \u0447\u0442\u043E\u0431\u044B \u0443\u0436\u0435 \u0441\u043A\u0430\u0437\u0430\u043B \u0441\u043A\u0430\u0437\u0430\u043B\u0430 \u043E\u0431\u0435\u0449\u0430\u043B \u043E\u0431\u0435\u0449\u0430\u043B\u0430 \u0431\u0443\u0434\u0435\u0442 \u0442\u043E\u0436\u0435 \u0442\u043E\u043B\u044C\u043A\u043E \u043D\u0443\u0436\u043D\u043E \u0441\u043F\u0430\u0441\u0438\u0431\u043E \u043F\u043E\u0436\u0430\u043B\u0443\u0439\u0441\u0442\u0430 \u0441\u0435\u0433\u043E\u0434\u043D\u044F \u0435\u0433\u043E \u043A\u043E\u0433\u0434\u0430`);
/** Letters of Ukrainian, Belarusian, Serbian and Macedonian that Russian has not. */
const NOT_RUSSIAN_RE = /[\u0456\u0457\u0454\u0491\u045E\u0458]/gu;
/** How much of a text the everyday words must make up; running text of the language itself has several times that. */
const SHARE = 0.08;

const count = (text: string, re: RegExp): number => text.match(re)?.length ?? 0;
const cyrillic = (text: string): boolean => count(text, /\p{Script=Cyrillic}/gu) * 2 > count(text, /\p{L}/gu);

const letterRuns = (text: string): string[] => text.normalize("NFC").match(/\p{L}+/gu) ?? [];
const among = (words: readonly string[], list: ReadonlySet<string>): number => new Set(words.map((w) => w.toLowerCase()).filter((w) => list.has(w))).size;

/** How many different words of a text show a language other than English and German: an everyday one, or a letter neither has, except in a name. */
export function otherSigns(text: string): number {
  const words = letterRuns(text);
  return among(words, OTHER) + new Set(words.filter((w) => /^\P{Lu}/u.test(w) && /[^a-z\u00E4\u00F6\u00FC\u00DF]/i.test(w))).size;
}

/**
 * Whether a text reads as English, German or Russian, by its letters and its
 * everyday words. In Latin letters it takes two different ones, and more of
 * them than words that show another language, so "Friday" or a signature in a
 * French mail does not make it English. One is enough in a sentence that shows
 * no other language.
 */
export function readsAsWordRules(text: string): boolean {
  const low = text.toLowerCase();
  if (cyrillic(low)) {
    const foreign = count(low, NOT_RUSSIAN_RE);
    return foreign === 0 || foreign * 4 < count(low, /\u0438/gu) || among(letterRuns(low), RU) > 0;
  }
  const words = letterRuns(text);
  const other = otherSigns(text);
  const reads = (own: ReadonlySet<string>, also: ReadonlySet<string>, short = 0): boolean => {
    const sure = among(words, own) + short;
    if (sure === 0 || words.filter((w) => own.has(w.toLowerCase())).length + short < words.length * SHARE) return false;
    return other === 0 || (sure + among(words, also) >= 2 && sure + among(words, also) > other);
  };
  return reads(EN, EN_ALSO, count(low, /\p{L}['\u2019](?:ll|ve|re|m)(?!\p{L})/gu)) || reads(DE, DE_ALSO);
}

/** Whether a sentence reads as English, German or Russian by itself, or, showing no other language, by the message it stands in. */
export function readsHere(sentence: string, message: string): boolean {
  // A short Ukrainian sentence may have no letter of its own; its message does.
  if (cyrillic(sentence) && cyrillic(message)) return readsAsWordRules(message);
  return readsAsWordRules(sentence) || (otherSigns(sentence) === 0 && readsAsWordRules(message));
}

/** Whether the word rules of English, German and Russian are the ones for a sentence: the model names one of them, or it reads as one. */
export const wordRulesApply = (lang: string | null, sentence: string, message: string): boolean =>
  (lang !== null && hasWordRules(lang)) || readsHere(sentence, message);

/** A question mark as any script writes it; Greek writes ";". */
export function asks(text: string): boolean {
  return /[?\u037E\u055E\u061F\u1367\u2047-\u2049\u2E2E\uA60F\uFE56\uFF1F]/u.test(text) || (text.includes(";") && /\p{Script=Greek}/u.test(text));
}

/** "If": a promise that holds only then. */
export const CONDITION_RE = / (?:if|unless|falls|sofern|wenn|\u0435\u0441\u043B\u0438) /u;

/** The lines of both extractor prompts that ask for `lang`, `speech` and `how`. */
export const LANGUAGE_PROMPT = `- "lang": the ISO 639-1 code of the language the quote is written in ("en", "fr", "uk"); in "settled", of the "by" sentence.
- "speech": what the quote itself does. "firm": its writer promises it outright, or puts a real choice to the owner. "conditional": it holds only if something else happens. "reported": it retells what someone else said or promised. "other": a hope, a plan, a possibility, a request, an offer to the public.
- "how": what the "by" sentence says of the item. "done": carried out, delivered or answered. "cancelled": withdrawn or no longer needed. "postponed": moved to later. "other": anything else, a question about it included.`;

/** Everyday words of four letters or more that say nothing about what was promised, in the languages without word rules here. */
export const OTHER_COMMON = list(`
  vous nous elle elles leur leurs votre notre cette ceux dans pour avec sans mais donc aussi alors encore d\u00E9j\u00E0 bien tr\u00E8s tout tous toute toutes plus moins sont avons avez \u00E9tait \u00EAtre avoir fait faire
  envoie envoyer envoy\u00E9 enverrai demain hier aujourd semaine mois jour jours lundi mardi mercredi jeudi vendredi samedi dimanche merci bonjour cordialement avant apr\u00E8s quand comme voici voil\u00E0 besoin
  para pero como este esta esto estos estas todo todos toda todas muy m\u00E1s menos tambi\u00E9n ahora luego antes despu\u00E9s ma\u00F1ana ayer hoy semana lunes martes mi\u00E9rcoles jueves viernes s\u00E1bado domingo gracias hola
  env\u00EDo envi\u00E9 enviado enviar\u00E9 enviar hecho tengo tiene est\u00E1 est\u00E1n estoy usted ustedes nuestro nuestra vuestro sobre desde hasta cuando donde porque hace falta aqu\u00ED saludos favor
  sono siamo sar\u00E0 della delle degli dello dell nella nelle negli questo questa questi queste quello quella anche ancora molto poco dopo prima domani ieri oggi settimana luned\u00EC marted\u00EC mercoled\u00EC gioved\u00EC
  venerd\u00EC sabato domenica grazie ciao inviato inviata invio invier\u00F2 mando mandato mandata mandato fatto fatta ecco tutto tutti tutta tutte quando dove perch\u00E9 loro nostro nostra vostro vostra serve saluti buongiorno
  voc\u00EA voc\u00EAs isso isto esse essa tamb\u00E9m agora depois antes amanh\u00E3 ontem hoje segunda ter\u00E7a quarta quinta sexta obrigado obrigada ol\u00E1 envio enviei enviarei feito tenho est\u00E1 est\u00E3o nosso nossa seu sua mais muito
  deze jullie onze voor naar niet maar heeft hebben hebt wordt worden zijn waren morgen gisteren vandaag maandag dinsdag woensdag donderdag vrijdag zaterdag zondag bedankt dank hallo stuur sturen gestuurd
  verstuurd gedaan nodig meer klaar alles hier daar over onder graag groeten
  jest jestem jestem jeste\u015Bmy by\u0142o by\u0142y by\u0142a b\u0119dzie b\u0119d\u0119 mnie ciebie tego temu tych tylko tak\u017Ce jeszcze bardzo teraz potem jutro wczoraj dzisiaj dzi\u015B tydzie\u0144 tygodniu poniedzia\u0142ek wtorek \u015Brod\u0119 czwartek pi\u0105tek
  sobot\u0119 niedziel\u0119 dzi\u0119kuj\u0119 dzi\u0119ki dzie\u0144 dobry wy\u015Bl\u0119 wys\u0142a\u0142em wys\u0142a\u0142am wys\u0142ane wys\u0142any zrobione zrobi\u0119 gotowe pozdrawiam wszystko wi\u0119cej potrzebuj\u0119 potrzebny potrzebne
  \u0446\u044C\u043E\u0433\u043E \u0446\u044C\u043E\u043C\u0443 \u0446\u0456\u0454\u0457 \u0442\u0430\u043A\u043E\u0436 \u0442\u0456\u043B\u044C\u043A\u0438 \u0449\u0435 \u0434\u0443\u0436\u0435 \u0437\u0430\u0440\u0430\u0437 \u043F\u043E\u0442\u0456\u043C \u0437\u0430\u0432\u0442\u0440\u0430 \u0432\u0447\u043E\u0440\u0430 \u0441\u044C\u043E\u0433\u043E\u0434\u043D\u0456 \u0442\u0438\u0436\u0434\u0435\u043D\u044C \u0442\u0438\u0436\u043D\u0456 \u043F\u043E\u043D\u0435\u0434\u0456\u043B\u043E\u043A \u043F\u043E\u043D\u0435\u0434\u0456\u043B\u043A\u0430 \u0432\u0456\u0432\u0442\u043E\u0440\u043E\u043A \u0432\u0456\u0432\u0442\u043E\u0440\u043A\u0430 \u0441\u0435\u0440\u0435\u0434\u0430 \u0441\u0435\u0440\u0435\u0434\u0443 \u0447\u0435\u0442\u0432\u0435\u0440 \u0447\u0435\u0442\u0432\u0435\u0440\u0433\u0430 \u043F\u044F\u0442\u043D\u0438\u0446\u044E \u043F\u044F\u0442\u043D\u0438\u0446\u0456 \u0441\u0443\u0431\u043E\u0442\u0443 \u043D\u0435\u0434\u0456\u043B\u044E \u0434\u044F\u043A\u0443\u044E \u043F\u0440\u0438\u0432\u0456\u0442 \u0434\u043E\u0431\u0440\u0438\u0439 \u0434\u0435\u043D\u044C
  \u043D\u0430\u0434\u0456\u0448\u043B\u044E \u043D\u0430\u0434\u0456\u0441\u043B\u0430\u0432 \u043D\u0430\u0434\u0456\u0441\u043B\u0430\u043B\u0430 \u043D\u0430\u0434\u0456\u0441\u043B\u0430\u043D\u043E \u0432\u0456\u0434\u043F\u0440\u0430\u0432\u0438\u0432 \u0432\u0456\u0434\u043F\u0440\u0430\u0432\u0438\u043B\u0430 \u0432\u0456\u0434\u043F\u0440\u0430\u0432\u043B\u044E \u0437\u0440\u043E\u0431\u043B\u044E \u0437\u0440\u043E\u0431\u0438\u0432 \u0437\u0440\u043E\u0431\u0438\u043B\u0430 \u0437\u0440\u043E\u0431\u043B\u0435\u043D\u043E \u0433\u043E\u0442\u043E\u0432\u043E \u0431\u0456\u043B\u044C\u0448\u0435 \u0442\u0440\u0435\u0431\u0430 \u043F\u043E\u0442\u0440\u0456\u0431\u043D\u043E \u043F\u043E\u0442\u0440\u0456\u0431\u0435\u043D \u043F\u043E\u0442\u0440\u0456\u0431\u043D\u0430 \u0432\u0441\u0456\u043C \u0432\u0430\u043C\u0438 \u043D\u0430\u043C\u0438 \u043C\u0435\u043D\u0435 \u0442\u0435\u0431\u0435 \u0431\u0443\u0434\u0435 \u0431\u0443\u0434\u0435\u043C\u043E \u044F\u043A\u0449\u043E \u043A\u043E\u043B\u0438 \u043F\u0456\u0441\u043B\u044F \u043F\u0435\u0440\u0435\u0434`);

/**
 * A claim the speaker asked to keep quiet ("keep this quiet for now, but ...",
 * "between us", "off the record", "keep this secret", and the equivalents in
 * the languages below) is stored private. Deterministic, in English, Russian,
 * German, French, Spanish, Italian, Portuguese, Dutch, Polish and Ukrainian: the
 * extractor prompt is unchanged, and a fact is marked only when its words
 * match the claim of a keep-quiet sentence in its own window.
 * Marking only narrows a fact's visibility, so the owner's reads are unchanged.
 */

const CUE = /\b(?:keep (?:this|it|that) (?:quiet|between us|to yourself|under wraps|on the down ?low)|off the record|(?:do not|don'?t) (?:share|repeat|spread) (?:this|it|that)|(?:do not|don'?t) tell anyone)\b|^(?:just |strictly )?between (?:you and me|us|ourselves)(?=\s*(?:[,.:;!]|$|but\b))/i;
/**
 * Secrecy cues the list above misses, with Unicode word edges so the Russian
 * ones match whole words: "keep this (a) secret", "this is confidential", the
 * Russian "keep (this) secret" and "don't tell / don't say to anyone" in either
 * form of address, and a sentence that opens with the Russian "(only /
 * strictly) between us" (trailing, it is the idiom, not a request).
 */
const EXTRA_CUE = /(?<![\p{L}\p{N}])(?:keep (?:this|it|that) (?:a )?secret|(?:this is|it'?s|that'?s) (?:strictly )?confidential|\u0434\u0435\u0440\u0436\u0438(?:\u0442\u0435)? (?:\u044D\u0442\u043E )?\u0432 \u0441\u0435\u043A\u0440\u0435\u0442\u0435|\u043D\u0438\u043A\u043E\u043C\u0443 \u043D\u0435 (?:\u0433\u043E\u0432\u043E\u0440\u0438|\u0440\u0430\u0441\u0441\u043A\u0430\u0437\u044B\u0432\u0430\u0439)(?:\u0442\u0435)?)(?![\p{L}\p{N}])|^(?:\u0442\u043E\u043B\u044C\u043A\u043E |\u0441\u0442\u0440\u043E\u0433\u043E )?\u043C\u0435\u0436\u0434\u0443 \u043D\u0430\u043C\u0438(?=\s*(?:[,.:;!]|$|\u043D\u043E(?![\p{L}\p{N}])))/iu;

/**
 * The same requests in other languages: "don't tell anyone", "keep it to
 * yourself", "this is confidential". Imperatives only: "ich sage es niemandem"
 * tells what the speaker does and asks nothing.
 */
const REQUESTS = [
  // German
  "(?<!ich )(?:behalte?|behalten sie) (?:das|es|dies) (?:bitte )?f\u00FCr (?:dich|sich|euch)", "(?:bitte )?(?:sag|sagen sie|erz\u00E4hl|erz\u00E4hlen sie) (?:es|das|dies) (?:bitte )?niemandem?",
  "(?:bitte )?nicht weiter(?:sagen|erz\u00E4hlen)", "(?:das|dies|es) (?:bleibt|bleibe|muss) (?:bitte )?(?:unter uns|geheim|vertraulich)", "(?:das|dies|es) ist (?:streng |absolut )?(?:vertraulich|geheim)",
  // French
  "gard(?:e|ez)(?: \u00E7a| cela| ceci|-le|-la) (?:pour (?:toi|vous)|secret|confidentiel)", "(?<!(?:je|il|elle|on) )n'en parl(?:e|ez) \u00E0 personne", "(?<!(?:je|il|elle|on) )ne (?:le |la )?(?:dis|dites|r\u00E9p\u00E8te|r\u00E9p\u00E9tez) (?:rien |\u00E7a |cela )?\u00E0 personne",
  "(?:c'est|ceci est|cela est) (?:strictement |tr\u00E8s )?confidentiel", "(?:\u00E7a|cela) reste entre nous",
  // Spanish
  "no (?:lo|se lo|le) (?:digas|diga|cuentes|cuente|compartas|comparta) (?:a|con) nadie", "(?:gu\u00E1rdalo|gu\u00E1rdelo|mantenlo) en secreto",
  "(?:esto|eso) (?:es (?:estrictamente )?confidencial|queda entre nosotros)",
  // Italian
  "non (?:dirlo|dire|dica|dite|raccontarlo) (?:questo )?a nessuno", "(?:tienilo|tenetelo|lo tenga) per (?:te|voi|s\u00E9)", "(?:che )?(?:questo |questa cosa )?rest[ia] tra (?:di )?noi", "(?:\u00E8 (?:strettamente )?confidenziale|questo \u00E8 (?:strettamente )?riservato)",
  // Portuguese
  "n\u00E3o (?:conte|contes|diga|digas) (?:isso |isto )?a ningu\u00E9m", "(?:guarde|guarda|mantenha|mant\u00E9m) (?:isso|isto) (?:para (?:voc\u00EA|ti|si)|em segredo)", "(?:isso|isto) (?:\u00E9 (?:estritamente )?confidencial|fica entre n\u00F3s)",
  // Dutch
  "(?<!ik )(?:vertel|zeg) (?:dit|het|dat) (?:alsjeblieft |aub )?(?:aan |tegen )?niemand", "niet (?:doorvertellen|verder vertellen)", "(?<!ik )houd? (?:dit|het|dat) (?:voor je|voor jezelf|geheim|onder ons)", "(?:dit|dat|het) (?:is (?:strikt )?vertrouwelijk|blijft onder ons)",
  // Polish
  "nie m\u00F3w(?:cie)? (?:o tym |tego )?nikomu", "nikomu (?:o tym |tego )?nie m\u00F3w(?:cie)?", "zachowaj(?:cie)? to (?:dla siebie|w tajemnicy)", "(?:to jest|to) (?:\u015Bci\u015Ble )?poufne", "(?:to )?zosta(?:je|nie) mi\u0119dzy nami",
  // Ukrainian
  "\u043D\u0456\u043A\u043E\u043C\u0443 (?:\u043F\u0440\u043E \u0446\u0435 |\u0446\u044C\u043E\u0433\u043E )?\u043D\u0435 (?:\u043A\u0430\u0436\u0438|\u043A\u0430\u0436\u0456\u0442\u044C|\u0440\u043E\u0437\u043F\u043E\u0432\u0456\u0434\u0430\u0439|\u0440\u043E\u0437\u043F\u043E\u0432\u0456\u0434\u0430\u0439\u0442\u0435)", "\u043D\u0435 (?:\u043A\u0430\u0436\u0438|\u043A\u0430\u0436\u0456\u0442\u044C|\u0440\u043E\u0437\u043F\u043E\u0432\u0456\u0434\u0430\u0439|\u0440\u043E\u0437\u043F\u043E\u0432\u0456\u0434\u0430\u0439\u0442\u0435) (?:\u043F\u0440\u043E \u0446\u0435 |\u0446\u044C\u043E\u0433\u043E )?\u043D\u0456\u043A\u043E\u043C\u0443", "(?:\u0442\u0440\u0438\u043C\u0430\u0439|\u0442\u0440\u0438\u043C\u0430\u0439\u0442\u0435|\u0437\u0431\u0435\u0440\u0435\u0436\u0438|\u0437\u0431\u0435\u0440\u0435\u0436\u0456\u0442\u044C) \u0446\u0435 (?:\u0432|\u0443) (?:\u0441\u0435\u043A\u0440\u0435\u0442\u0456|\u0442\u0430\u0454\u043C\u043D\u0438\u0446\u0456)",
  "\u0446\u0435 (?:\u0441\u0443\u0432\u043E\u0440\u043E )?\u043A\u043E\u043D\u0444\u0456\u0434\u0435\u043D\u0446\u0456\u0439\u043D\u043E", "(?:\u0446\u0435 |\u0445\u0430\u0439 \u0446\u0435 |\u043D\u0435\u0445\u0430\u0439 \u0446\u0435 )?\u0437\u0430\u043B\u0438\u0448\u0438\u0442\u044C\u0441\u044F \u043C\u0456\u0436 \u043D\u0430\u043C\u0438",
].join("|");
/** "Between us", "in confidence": a request only where a sentence opens with it; elsewhere it says what lies between people. */
const OPENINGS = [
  "(?:ganz |streng |nur )?(?:unter uns(?: gesagt)?|vertraulich)", "(?:juste |strictement )?(?:entre nous|confidentiellement)", "(?:solo |s\u00F3lo )?(?:entre nosotros|en confianza)", "(?:solo |detto )?(?:tra (?:di )?noi|in confidenza)",
  "(?:s\u00F3 )?(?:entre n\u00F3s|aqui entre n\u00F3s|em confian\u00E7a)", "(?:even |strikt )?(?:onder ons(?: gezegd)?|vertrouwelijk)", "(?:tylko |tak )?(?:mi\u0119dzy nami|w zaufaniu)", "(?:\u0442\u0456\u043B\u044C\u043A\u0438 |\u043B\u0438\u0448\u0435 |\u0441\u0443\u0432\u043E\u0440\u043E )?\u043C\u0456\u0436 \u043D\u0430\u043C\u0438",
].join("|");
const OTHER_CUE = new RegExp(`(?<![\\p{L}\\p{N}])(?:${REQUESTS.replaceAll("'", "['\\u2019]")})(?![\\p{L}\\p{N}])|^(?:${OPENINGS})(?=\\s*(?:[,.:;!]|$))`, "iu");

/** Transcript roles that are not a person speaking. */
const MACHINE_SPEAKERS: ReadonlySet<string> = new Set(["assistant", "system", "tool", "developer", "function"]);

/** The earliest keep-quiet cue in a sentence, from any list. */
function cueIn(sentence: string): RegExpExecArray | null {
  const found = [CUE, EXTRA_CUE, OTHER_CUE].map((re) => re.exec(sentence)).filter((m) => m !== null);
  return found.sort((a, b) => a.index - b.index)[0] ?? null;
}

const STOP = new Set(("the and but for now this that these those with from into onto about after before over under just also very "
  + "its it's his her their our your you they them she him was were are has have had will would could should can may might "
  + "not yet any all some more most then than when what which who whom whose where why how been being one two get got "
  + "user assistant quiet keep anyway meanwhile switching topics another note "
  // Small words of the other cue languages; one that means something in English ("die", "war", "man") stays out.
  + "und der das dem ein eine einen einer mit von f\u00FCr ist sind wird nicht aber sich noch auf bei zum zur dass les des une est sont dans pour avec mais pas que qui sur nous vous los las una unos del con est\u00E1 est\u00E1n pero por como pi\u00F9 che gli della dello nel nella sono per dal n\u00E3o uma dos das com seu sua mas het een van voor met niet naar maar zijn wordt jest nie si\u0119 jak dla ale te\u017C \u0430\u043B\u0435 \u0432\u0456\u0434 \u0432\u0456\u043D \u0432\u043E\u043D\u0430 \u0432\u043E\u043D\u0438 \u0449\u043E\u0431 \u044F\u043A\u0438\u0439 \u044F\u043A\u0430").split(" "));

function words(text: string): Set<string> {
  return new Set((text.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 2 && !STOP.has(w)));
}

/**
 * The word sets of the claims a window's keep-quiet sentences name: the words
 * after the cue, else the rest of its sentence, else the neighbouring sentence
 * of the same message that the cue refers to.
 * An assistant message ("I will keep that quiet") names no claim, nor does
 * any other machine role's (system, tool, developer, function).
 */
export function keepQuietClaims(messages: ReadonlyArray<{ speaker: string; text: string }>): Set<string>[] {
  return messages.filter((message) => !MACHINE_SPEAKERS.has(message.speaker.trim().toLowerCase())).flatMap((message) => {
    const sentences = message.text.normalize("NFC").split(/(?<=[.!?])\s+|\n+/).map((sentence) => sentence.trim().replace(/^[^\p{L}\p{N}]+/u, "")).filter(Boolean);
    return sentences.flatMap((sentence, i) => {
      const cue = cueIn(sentence);
      if (!cue) return [];
      const after = words(sentence.slice(cue.index + cue[0].length));
      if (after.size >= 2) return [after];
      const rest = words(`${sentence.slice(0, cue.index)} ${sentence.slice(cue.index + cue[0].length)}`);
      if (rest.size >= 2) return [rest];
      // A cue sentence with no claim of its own names its neighbour: the next
      // sentence when it opens with the cue ("Between us. ..."), else the one
      // before it ("... Please don't share this.").
      const next = words(sentences[i + 1] ?? "");
      const prev = words(sentences[i - 1] ?? "");
      return cue.index === 0 && next.size >= 2 ? [next] : prev.size >= 2 ? [prev] : [];
    });
  });
}

/**
 * True when the fact restates one keep-quiet claim: at least two shared words
 * making up half the fact's words, or at least three making up three quarters
 * of the claim's (a longer fact that carries the whole claim).
 */
export function keptQuiet(fact: string, claims: readonly Set<string>[]): boolean {
  if (!claims.length) return false;
  const own = words(fact);
  return claims.some((claim) => {
    let shared = 0;
    for (const w of own) if (claim.has(w)) shared++;
    return (shared >= 2 && shared * 2 >= own.size) || (shared >= 3 && shared * 4 >= claim.size * 3);
  });
}

/** A turn label: `Name:`, `**Name:**`, `**Name** (time):` or `Name (time):`; null for any other line. */
function turnOf(line: string): { speaker: string; text: string } | null {
  // The time a label may carry can hold a colon of its own ("9:03 AM"). Only a
  // parenthetical inside the label goes; one in the message text stays.
  const unstamped = line.replace(/^([^:()\n]{1,64})\([^()\n]{0,40}\)(?=[\s*]*:)/, "$1");
  const colon = unstamped.indexOf(":");
  if (colon < 1) return null;
  const speaker = unstamped.slice(0, colon).replaceAll("*", "").trim();
  const text = unstamped.slice(colon + 1).replace(/^\*+/, "").trim();
  return speaker && speaker.length <= 60 && !/[.!?]/.test(speaker) && text ? { speaker, text } : null;
}

/**
 * An extraction window as speaker turns. A line with no turn label continues
 * the turn before it; text before the first label has no speaker.
 */
export function windowMessages(window: string): Array<{ speaker: string; text: string }> {
  const out: Array<{ speaker: string; text: string }> = [];
  for (const line of window.split("\n")) {
    const turn = turnOf(line);
    if (turn) out.push(turn);
    else if (out.length) out[out.length - 1]!.text += `\n${line}`;
    else out.push({ speaker: "", text: line });
  }
  return out;
}

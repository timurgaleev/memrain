/**
 * "Don't tell anyone" in the languages people write, not only in English and
 * Russian (fact-keep-quiet.ts).
 * Value: protects=a request for secrecy in German, French, Spanish, Italian, Portuguese, Dutch, Polish or Ukrainian
 * stores the claim private; fails_when=a language's cue is lost, a near miss (what the speaker does, a table that is
 * reserved, "between us" inside a sentence) marks an ordinary claim, or a long message makes the scan quadratic;
 * why_new=only English and Russian had cues; seam=the pure matcher the extractors call.
 */
import { describe, expect, it } from "bun:test";
import { keepQuietClaims, keptQuiet } from "../src/core/fact-keep-quiet.ts";

const JOIN = "Acme Example is joining Beta Example";
const marked = (text: string, fact = JOIN, speaker = "user") => keptQuiet(fact, keepQuietClaims([{ speaker, text }]));

/** Each names the claim after the cue, or in the sentence before it. */
const CUES: Record<string, string[]> = {
  de: ["Behalte das bitte für dich: ", "Sag es niemandem: ", "Bitte nicht weitersagen: ", "Das bleibt unter uns: ", "Das ist streng vertraulich: ", "Unter uns: ", "Vertraulich: "],
  fr: ["Garde ça pour toi : ", "N'en parle à personne : ", "N’en parlez à personne : ", "Ne dis rien à personne : ", "C’est confidentiel : ", "Entre nous, "],
  es: ["No se lo digas a nadie: ", "¡Guárdalo en secreto! ", "Esto es confidencial: ", "Entre nosotros, "],
  it: ["Non dirlo a nessuno: ", "Tienilo per te: ", "Che resti tra noi: ", "È confidenziale: ", "Tra noi, "],
  pt: ["Não conte a ninguém: ", "Guarde isso para você: ", "Isto é confidencial: ", "Aqui entre nós, "],
  nl: ["Vertel dit aan niemand: ", "Niet doorvertellen: ", "Houd dit voor je: ", "Dit is vertrouwelijk: ", "Onder ons, "],
  pl: ["Nie mów nikomu: ", "Zachowaj to dla siebie: ", "To jest poufne: ", "Między nami, "],
  uk: ["Нікому не кажи: ", "Тримай це в секреті: ", "Це конфіденційно: ", "Між нами, "],
};

const NEAR_MISSES = [
  "Ich behalte das für dich im Auge: ", "Er sagt es niemandem: ", "Unter uns Kollegen ist klar: ", "Das Gespräch unter uns war gut: ",
  "Je ne dis rien à personne : ", "Il garde le stock à jour : ", "L'accord entre nous tient : ", "La différence entre nous et eux : ",
  "El acuerdo entre nosotros sigue: ", "Entre nosotros y ellos: ", "Il tavolo è riservato a Marco: ", "L'accordo tra noi vale: ",
  "O acordo entre nós vale: ", "Ik vertel het niemand: ", "De afspraak onder ons blijft staan: ", "Umowa między nami obowiązuje: ",
  "Домовленість між нами діє: ", "Секретар надіслала звіт: ",
];

describe("keep-quiet cues beyond English and Russian", () => {
  for (const [lang, cues] of Object.entries(CUES)) {
    it(`marks the claim (${lang})`, () => {
      expect(cues.filter((cue) => !marked(`${cue}${JOIN}.`))).toEqual([]);
      expect(cues.filter((cue) => marked(`${cue}${JOIN}.`, JOIN, "assistant"))).toEqual([]);
      expect(cues.filter((cue) => marked(`${cue}${JOIN}.`, "Gamma Example opened a Porto office"))).toEqual([]);
    });
  }

  it("reads a cue typed with separate accents, and one that follows its claim", () => {
    expect(marked(`${"Não conte a ninguém".normalize("NFD")}: ${JOIN}.`)).toBe(true);
    expect(marked(`${JOIN}. Bitte nicht weitersagen.`)).toBe(true);
  });

  it("leaves near misses alone", () => {
    expect(NEAR_MISSES.filter((s) => marked(`${s}${JOIN}.`))).toEqual([]);
  });

  it("matches a fact in the claim's own language", () => {
    expect(marked("Unter uns: Acme Beispiel kauft im Mai die Beta Beispiel GmbH.", "Acme Beispiel kauft die Beta Beispiel GmbH")).toBe(true);
    expect(marked("Між нами: Акме Приклад купує Бета Приклад у травні.", "Акме Приклад купує Бета Приклад")).toBe(true);
  });

  it("stays linear on a long message without sentence ends", () => {
    const start = performance.now();
    for (const run of ["nikomu o tym ", "das bleibt ", "ne le ", "non dire questo ", "між нами", " ", "n'en ", "guárdalo en "]) {
      keepQuietClaims([{ speaker: "user", text: `entre nous${run.repeat(Math.ceil(1_000_000 / run.length))}x` }]);
    }
    expect(performance.now() - start).toBeLessThan(15_000);
  }, 60_000);
});

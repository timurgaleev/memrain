// The languages Today's priorities can be written in, by their English names. No DOM here.

const CODES = ["ar", "bg", "cs", "da", "de", "el", "en", "es", "et", "fi", "fr", "he", "hi", "hr", "hu", "id", "it", "ja", "ko", "lt", "lv", "nb", "nl", "pl", "pt", "ro", "ru", "sk", "sl", "sr", "sv", "tr", "uk", "vi", "zh"];

/** The list by name, with `current` in it even when it is not one of ours. */
export function adviceLanguages(current: string | null): Array<{ code: string; name: string }> {
  const names = new Intl.DisplayNames(["en"], { type: "language" });
  return [...new Set([...CODES, ...(current === null ? [] : [current])])]
    .map((code) => ({ code, name: names.of(code) ?? code }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

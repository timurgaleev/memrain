// The checks of the typed list of private senders. No DOM or React, so the root test runner can load it.

/** The entries of a list typed one per line, with where each stands; a comma or semicolon separates too, as no entry may hold one. */
export function listEntries(text: string): Array<{ value: string; start: number; end: number }> {
  return [...text.matchAll(/[^\n,;]+/g)].flatMap((m) => {
    const value = m[0].trim();
    if (value === "") return [];
    const start = m.index + m[0].indexOf(value);
    return [{ value, start, end: start + value.length }];
  });
}

/** Whether an entry can be a private sender, by the server's rule (core/connectors/mail-tiers.ts parsePrivateSenders). */
export const isSender = (entry: string) => /^@[^@\s]+\.[^@\s]+$|^[^@\s]+@[^@\s]+$/.test(entry);

export const notASender = (entry: string) => `“${entry}” is not an address or a domain. Write it like name@example.com or @example.com.`;

/** The entries of the list as its setting holds them: split by spaces too, and `#` starts a comment. */
export const savedSenders = (value: string) => value.replace(/#.*$/gm, "").split(/[\s,;]+/).filter((e) => e !== "");

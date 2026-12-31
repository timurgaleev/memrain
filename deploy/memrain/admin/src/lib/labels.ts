// Tag input on the labelling page. Kept free of DOM and React so the root test
// runner can load it.

/** Same grammar the server accepts: lowercase letters and digits, one optional colon. */
const TAG = /^[a-z0-9]+(?::[a-z0-9-]+)?$/;
export const MAX_TAGS = 16;

/** Split a comma or space separated list into tags, or say which one is wrong. */
export function parseTagInput(raw: string): { tags: string[]; error: string | null } {
  const tags = [...new Set(raw.split(/[\s,]+/).map((t) => t.trim().toLowerCase()).filter(Boolean))];
  const wrong = tags.find((t) => !TAG.test(t));
  if (wrong) return { tags, error: `"${wrong}" is not a tag: use letters, digits and one colon, like kind:alias` };
  if (tags.length > MAX_TAGS) return { tags, error: `at most ${MAX_TAGS} tags` };
  return { tags, error: null };
}

/** A label as a person reads it: one space or two, an accent as one sign or two, and signs nobody sees all look the same. */
export const asRead = (label: string): string => label.replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, "").normalize("NFKC").replace(/\s+/g, " ").trim();

/**
 * What to call each row: its name, and only where another row reads the same
 * also the end of its id, so nobody has to guess which of the two it is.
 * The end is six characters, or as many more as it takes until no two rows
 * read the same. `part`: what a row shows of its id at that length. `inFull`:
 * how the page writes a label where it adds to it, for instance whose app it is.
 */
export function tellApart<T extends { id: string }>(
  rows: readonly T[], name: (row: T) => string, part = (row: T, length: number) => row.id.slice(-length), inFull = (_row: T, label: string) => label,
): (row: T) => string {
  const shown = new Map<string, number>();
  const label = (r: T) => { const length = shown.get(r.id); return length === undefined ? name(r) : `${name(r)} (id ${part(r, length)})`; };
  const once = [...new Map(rows.map((r) => [r.id, r])).values()];
  for (;;) {
    const alike = new Map<string, Set<T>>();
    for (const r of once) { const full = asRead(inFull(r, label(r))); alike.set(full, (alike.get(full) ?? new Set()).add(r)); }
    // Some places write the label alone: it must not read like another row in full either.
    for (const r of once) alike.get(asRead(label(r)))?.add(r);
    let changed = false;
    for (const twins of [...alike.values()].map((rows) => [...rows])) {
      if (twins.length < 2) continue;
      const longer = twins.filter((r) => { const length = shown.get(r.id); return length !== undefined && part(r, length + 1) !== part(r, length); });
      // A row that shows its whole id already cannot say more: then the plain name it reads like shows its own.
      for (const r of longer.length > 0 ? longer : twins.filter((r) => !shown.has(r.id))) {
        shown.set(r.id, (shown.get(r.id) ?? 5) + 1);
        changed = true;
      }
    }
    if (!changed) return label;
  }
}

/** The same for rows of the spending list, which hold an app's id and name in their own fields. */
export function tellSpendersApart<T extends { client_id: string; client_name: string | null }>(rows: readonly T[]): (row: T) => string {
  const as = (r: T) => ({ id: r.client_id, name: r.client_name ?? r.client_id });
  const apart = tellApart(rows.map(as), (r) => r.name);
  return (r) => apart(as(r));
}

/** The same for lines of a log, where one app has many lines: `id` is what tells two apps apart. */
export function tellCallersApart<T>(rows: readonly T[], id: (row: T) => string, name: (row: T) => string): (row: T) => string {
  const as = (r: T) => ({ id: id(r), name: name(r) });
  // A sign-in id is long and random, so its end is enough; a key is logged by its first name, which is short.
  const apart = tellApart([...new Map(rows.map((r) => [id(r), as(r)])).values()], (r) => r.name, (r, length) => (/[0-9a-f]{16}$/.test(r.id) ? r.id.slice(-length) : r.id));
  return (r) => apart(as(r));
}

/**
 * Tracks the newest of a series of requests. `start()` begins one and returns
 * a check that stays true only until the next `start()`, so a slow response can
 * tell it has been overtaken and must not be shown.
 */
export function latestOnly(): { start: () => () => boolean } {
  let current = 0;
  return {
    start: () => {
      const mine = ++current;
      return () => mine === current;
    },
  };
}

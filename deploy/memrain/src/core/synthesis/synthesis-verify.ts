/**
 * The last deterministic check on a synthesis before it is stored as a page:
 *
 *   - an inline `[ref]` that names no page or take the run read (an invented
 *     one, or one think's validateCitations dropped) is removed from the
 *     prose, so a stored answer never points at a source it did not read;
 *   - a relative time phrase left in the answer ("last week", "recently") is
 *     anchored to the date the answer was written, since the page is read
 *     later (core/llm/date-grounding.ts).
 *
 * Pure, no model call.
 */
import { anchorRelativeDates } from "../llm/date-grounding.ts";
import { inlineRefResolves } from "./think.ts";

export interface SynthesisCheck {
  text: string;
  citationsRemoved: number;
  datesAnchored: number;
}

/** A bracketed token. Never `[[wikilinks]]` or `[text](links)`. */
const INLINE_REF_RE = /[ \t]?(?<!\[)\[([^\s[\]]{1,300})\](?![\]([])/g;

/** Shaped like a citation: a path, a file name, a `#row` ref, or a take key or its 8+ character prefix. */
function refShaped(token: string): boolean {
  return token.includes("/") || token.includes("#") || /\.[a-z][a-z0-9]{0,7}$/i.test(token) || /^[0-9a-f]{8,}$/.test(token);
}

/**
 * Removes inline citations that resolve to nothing the run read (its page
 * paths and take keys, and its validated citations), by the rule
 * validateCitations applies (think.ts inlineRefResolves): exact,
 * case-insensitive, a page path's last segments or `#row` ref, a take key's
 * 8+ character prefix.
 */
export function removeUnreadCitations(text: string, read: { pageRefs: readonly string[]; takeRefs: readonly string[] }): { text: string; removed: number } {
  let removed = 0;
  const out = text.replace(INLINE_REF_RE, (whole, token: string) => {
    if (!refShaped(token) || inlineRefResolves(token, read)) return whole;
    removed++;
    return "";
  });
  return { text: out, removed };
}

export function verifySynthesisText(
  text: string,
  opts: { pageRefs: readonly string[]; takeRefs: readonly string[]; writtenOn: string },
): SynthesisCheck {
  const cited = removeUnreadCitations(text, opts);
  const dated = anchorRelativeDates(cited.text, opts.writtenOn);
  return { text: dated.text, citationsRemoved: cited.removed, datesAnchored: dated.anchored };
}

import { buildHash } from "./route.ts";

export type SafeHref = { kind: "internal"; hash: string } | { kind: "external"; href: string } | null;

const SLUG_RE = /^[a-z0-9][\w/.-]*$/i;
const EXTERNAL_PROTOCOLS = ["http:", "https:", "mailto:"];

export function isSlug(s: string): boolean {
  return SLUG_RE.test(s) && !s.includes("//");
}

// A link target from stored page text. Slugs stay inside the panel; anything
// else must parse as an absolute URL on an allowed scheme. URL parsing with no
// base rejects protocol-relative and backslash hosts, and it normalises the
// control-character and mixed-case `javascript:` variants before the scheme
// check, so the check sees what the browser would.
export function safeHref(raw: string): SafeHref {
  const s = raw.trim();
  if (s.length === 0 || s.length > 2048) return null;
  if (isSlug(s)) return { kind: "internal", hash: buildHash({ name: "page", param: s }) };
  try {
    const u = new URL(s);
    return EXTERNAL_PROTOCOLS.includes(u.protocol) ? { kind: "external", href: u.href } : null;
  } catch {
    return null;
  }
}

/** The apps an original opens in, by the host of its link. A personal OneDrive of a company is on SharePoint's domain. */
const APPS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^mail\.google\.com$/, "Gmail"],
  [/^(calendar|www)\.google\.com$/, "Google Calendar"],
  [/^(drive|docs)\.google\.com$/, "Google Drive"],
  [/^outlook\./, "Outlook"],
  [/^(onedrive\.live\.com|1drv\.ms|[^.]+-my\.sharepoint\.com)$/, "OneDrive"],
  [/\.sharepoint\.com$/, "SharePoint"],
  [/^([^.]+\.)*slack\.com$/, "Slack"],
  [/^teams\.microsoft\.com$/, "Teams"],
  [/^app\.fireflies\.ai$/, "Fireflies"],
  [/^github\.com$/, "GitHub"],
];

/** The link to a page's original as the server gave it, when it is one to follow: https and nothing else. */
export function originalHref(raw: string | null | undefined): string | null {
  const safe = raw ? safeHref(raw) : null;
  return safe?.kind === "external" && safe.href.startsWith("https:") ? safe.href : null;
}

/** What a link to an original is called: "Open in Gmail". */
export function openLabel(href: string): string {
  const host = new URL(href).hostname;
  const app = APPS.find(([re]) => re.test(host))?.[1];
  return app ? `Open in ${app}` : "Open the original";
}

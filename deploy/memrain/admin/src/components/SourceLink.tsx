import { openLabel, originalHref } from "../lib/href.ts";

/** The link to where a page came from ("Open in Gmail"), in a new tab; nothing without one the panel can trust. */
export function SourceLink({ url, title, className = "source-link" }: { url: string | null | undefined; title?: string; className?: string }) {
  const href = originalHref(url);
  if (href === null) return null;
  const label = openLabel(href);
  return <a className={className} href={href} target="_blank" rel="noopener noreferrer" aria-label={title ? `${label}: ${title}` : undefined}>{label}</a>;
}

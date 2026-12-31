const INT = new Intl.NumberFormat("en-US");
const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

function num(n: unknown): number | null {
  const v = typeof n === "string" && n.trim() !== "" ? Number(n) : n;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function fmtInt(n: unknown): string {
  const v = num(n);
  return v === null ? "—" : INT.format(v);
}

/** A size in bytes: "640 KB", "2.1 MB". */
export const fmtSize = (bytes: number): string =>
  bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${Number((bytes / 1024 / 1024).toFixed(1))} MB`;

export function fmtUsd(n: unknown): string {
  const v = num(n);
  if (v === null) return "—";
  if (v > 0 && v < 0.01) return "<$0.01";
  return USD.format(v);
}

/** What `calls` calls cost when `unknown` of them have no known cost: never a bare amount that leaves them out. */
export function fmtKnownUsd(usd: number, calls: number, unknown: number | undefined): string {
  if (!unknown) return fmtUsd(usd);
  return usd === 0 && unknown >= calls ? "Cost unknown" : `${fmtUsd(usd)} known`;
}

export function fmtAgo(iso: string | null, now: number): string {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "—";
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** A moment in a list, short enough for a table: "9 Nov, 12:30"; another year is named. */
export function fmtTime(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "—";
  const year = d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" as const };
  return d.toLocaleString("en-GB", { day: "numeric", month: "short", ...year, hour: "2-digit", minute: "2-digit" });
}

/** A day on screen, the same everywhere: "4 Nov"; another year is named. */
export function fmtDate(iso: string, now = new Date(), timeZone?: "UTC"): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "—";
  const same = timeZone === undefined ? d.getFullYear() === now.getFullYear() : d.getUTCFullYear() === now.getUTCFullYear();
  const year = same ? {} : { year: "numeric" as const };
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", ...year, timeZone });
}

/** The day of a meeting: a day without a time ("2026-11-05") is that day for every reader. */
export const fmtHeld = (at: string, now = new Date()): string => fmtDate(at, now, at.length === 10 ? "UTC" : undefined);

/** What an account is and what it brings in; a provider with one service of the same name is said once. */
export function accountKind(provider: string, services: readonly string[]): string {
  const brings = services.join(", ");
  return brings === "" || brings.toLowerCase() === provider.toLowerCase() ? provider : `${provider} · ${brings}`;
}

/** "works_at" as "works at"; a wikilink as what it is. */
export const kindOfLink = (type: string) => (type === "wikilink" ? "link in the text" : type.replace(/[_-]+/g, " "));

/** A scheduled run's window ("2026-11-10", "2026-11-10T07:00") in the schedule's own zone, so it is read as written. */
export function fmtWindow(w: string): string {
  const m = /^(\d{4}-\d\d-\d\d)(?:T(\d\d)(?::(\d\d))?)?/.exec(w);
  if (!m) return w;
  const day = new Date(`${m[1]}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  return m[2] ? `${day}, ${m[2]}:${m[3] ?? "00"}` : day;
}

/** A due date: a value with no time (UTC midnight) is that calendar day for every reader, one with a time is local. */
export function fmtDue(iso: string, now = new Date()): string {
  return fmtDate(iso, now, new Date(iso).getTime() % 86_400_000 === 0 ? "UTC" : undefined);
}

/** The end of an app's id, to tell two apps apart that gave themselves one name; nothing where the id is the name. */
export const appIdEnd = (id: string, name: string): string | undefined => (id === name ? undefined : `id …${id.slice(-6)}`);

export function lastSegment(slug: string, max = 18): string {
  const parts = slug.split("/").filter((p) => p !== "");
  const seg = parts[parts.length - 1] ?? slug;
  return seg.length > max ? `${seg.slice(0, Math.max(1, max - 1))}…` : seg;
}

/** `lastSegment` for the dots of one graph: two pages with one name are told apart by their folder. */
export function dotLabel(slug: string, among: readonly string[], max = 18): string {
  const name = slug.split("/").at(-1);
  const folder = slug.split("/").at(-2);
  return folder && among.some((s) => s !== slug && s.split("/").at(-1) === name)
    ? `${lastSegment(folder, max)}/${lastSegment(slug, max)}`
    : lastSegment(slug, max);
}

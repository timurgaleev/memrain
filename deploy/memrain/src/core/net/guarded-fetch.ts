/**
 * GET a URL someone outside the process chose (a feed address the owner typed)
 * without letting it reach the machine's own network:
 *
 *   - http and https only, no credentials in the URL;
 *   - the host is resolved here and EVERY address it resolves to must be public
 *     (no private, loopback, link-local, shared, multicast, reserved or
 *     documentation range, IPv4 or IPv6, an IPv4 address inside IPv6 included);
 *   - the request goes to the checked address itself (TLS still verifies the
 *     name), so a second lookup cannot answer differently (DNS rebinding);
 *   - redirects are followed by hand, at most `maxRedirects`, each hop checked
 *     the same way, and https never drops to http;
 *   - one deadline covers lookups, every hop and the body, and the body is
 *     read up to `maxBytes`, uncompressed (`accept-encoding: identity`, any
 *     other encoding is refused) so the cap is the size actually held.
 *
 * Numeric spellings of an address (2130706433, 0177.0.0.1, 0x7f.1) are turned
 * into the dotted form by the URL parser before any check, and a name is judged
 * by the addresses it resolves to, so no spelling gets around the range check.
 *
 * A proxy in the environment is refused: it would make its own lookup.
 */
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export type FetchGuardCode =
  | "invalid_url"
  | "scheme"
  | "credentials"
  | "not_public"
  | "dns"
  | "redirect"
  | "too_many_redirects"
  | "too_large"
  | "encoding"
  | "timeout"
  | "proxy";

export class FetchGuardError extends Error {
  constructor(readonly code: FetchGuardCode, message: string) {
    super(message);
    this.name = "FetchGuardError";
  }
}

// ---------------------------------------------------------------- addresses

const V4_BLOCKED: readonly [string, number][] = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24],
  ["192.88.99.0", 24], // 6to4 relay
  ["192.168.0.0", 16],
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, broadcast
];

/** Inside 2000::/3 (the only global unicast block), these are still not a public host. */
const V6_BLOCKED_IN_GLOBAL: readonly [string, number][] = [
  ["2001::", 32], // Teredo (carries an IPv4 address)
  ["2001:2::", 48], // benchmarking
  ["2001:10::", 28], // ORCHID
  ["2001:20::", 28], // ORCHIDv2
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4 (carries an IPv4 address)
  ["3fff::", 20], // documentation
];

function v4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || Number(p) > 255) return null;
    n = n * 256 + Number(p);
  }
  return n;
}

function v6ToBigInt(ip: string): bigint | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  // A dotted IPv4 tail becomes two hextets.
  const lastColon = s.lastIndexOf(":");
  if (s.includes(".", lastColon)) {
    const v4 = v4ToInt(s.slice(lastColon + 1));
    if (v4 === null) return null;
    s = `${s.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...head, ...Array.from<string>({ length: halves.length === 2 ? missing : 0 }).fill("0"), ...tail];
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(Number.parseInt(g, 16));
  }
  return n;
}

function inV4(ip: number, [base, bits]: readonly [string, number]): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return ((ip & mask) >>> 0) === ((v4ToInt(base)! & mask) >>> 0);
}

function inV6(ip: bigint, [base, bits]: readonly [string, number]): boolean {
  const shift = BigInt(128 - bits);
  return ip >> shift === v6ToBigInt(base)! >> shift;
}

/** True only for an address a public host can have. Anything unparsable is not public. */
export function isPublicAddress(ip: string): boolean {
  const family = isIP(ip.split("%")[0] ?? "");
  if (family === 4) {
    const n = v4ToInt(ip);
    return n !== null && !V4_BLOCKED.some((r) => inV4(n, r));
  }
  if (family === 6) {
    const n = v6ToBigInt(ip);
    if (n === null) return false;
    // Only global unicast is public; that leaves out ::1, ::, ::ffff:a.b.c.d,
    // 64:ff9b::/96, fc00::/7, fe80::/10, fec0::/10 and ff00::/8 at once.
    if (n >> 125n !== 1n) return false;
    return !V6_BLOCKED_IN_GLOBAL.some((r) => inV6(n, r));
  }
  return false;
}

function isLoopbackAddress(ip: string): boolean {
  const n = v4ToInt(ip);
  if (n !== null) return inV4(n, ["127.0.0.0", 8]);
  return v6ToBigInt(ip) === 1n;
}

// ------------------------------------------------------------------ fetch

let loopbackForTests = false;

/**
 * Test hook: also accept loopback (127.0.0.0/8, ::1), so a fake served on
 * 127.0.0.1 can stand in for a feed. Every other non-public range stays refused.
 */
export function __allowLoopbackForTests(on: boolean): void {
  loopbackForTests = on;
}

function allowed(ip: string): boolean {
  return isPublicAddress(ip) || (loopbackForTests && isLoopbackAddress(ip));
}

type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;
const systemLookup: Lookup = (host) => dnsLookup(host, { all: true, verbatim: true });

export interface GuardedFetchOptions {
  maxBytes: number;
  timeoutMs: number;
  maxRedirects?: number;
  accept?: string;
  /** Request headers besides the ones set here (host, accept, encoding, agent). */
  headers?: Record<string, string>;
  /** Test seam: name resolution. */
  lookup?: Lookup;
}

export interface GuardedResponse {
  status: number;
  /** The URL that answered, after redirects. */
  url: string;
  contentType: string;
  body: Buffer;
}

const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];

/** Parse and check a URL's form; the address check comes after resolution. */
export function checkUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new FetchGuardError("invalid_url", "not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new FetchGuardError("scheme", "only http and https URLs are fetched");
  if (url.username || url.password) throw new FetchGuardError("credentials", "a URL with credentials is not fetched");
  return url;
}

/** The address to connect to: the host's, if every address it has is allowed. */
async function resolvePinned(url: URL, lookup: Lookup): Promise<string> {
  const host = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  let addrs: string[];
  if (isIP(host)) {
    addrs = [host];
  } else {
    try {
      addrs = (await lookup(host)).map((a) => a.address);
    } catch {
      throw new FetchGuardError("dns", `${host} did not resolve`);
    }
    if (addrs.length === 0) throw new FetchGuardError("dns", `${host} did not resolve`);
  }
  if (!addrs.every(allowed)) throw new FetchGuardError("not_public", `${host} is not a public address`);
  return addrs[0]!;
}

async function readCapped(res: Response, maxBytes: number): Promise<Buffer> {
  const encoding = (res.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
  if (encoding !== "identity" && encoding !== "") {
    await res.body?.cancel();
    throw new FetchGuardError("encoding", `content-encoding ${encoding} is not accepted`);
  }
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel();
    throw new FetchGuardError("too_large", `response is larger than ${maxBytes} bytes`);
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new FetchGuardError("too_large", `response is larger than ${maxBytes} bytes`);
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks, size);
}

export async function guardedFetch(raw: string, opts: GuardedFetchOptions): Promise<GuardedResponse> {
  if (PROXY_VARS.some((k) => process.env[k]?.trim())) {
    throw new FetchGuardError("proxy", "a proxy is set in the environment; feeds are fetched only over a direct connection");
  }
  const lookup = opts.lookup ?? systemLookup;
  const maxRedirects = opts.maxRedirects ?? 3;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    let url = checkUrl(raw);
    for (let hop = 0; ; hop++) {
      const ip = await Promise.race([
        resolvePinned(url, lookup),
        new Promise<never>((_, reject) => {
          if (controller.signal.aborted) reject(new FetchGuardError("timeout", "timed out"));
          controller.signal.addEventListener("abort", () => reject(new FetchGuardError("timeout", "timed out")), { once: true });
        }),
      ]);
      const pinned = new URL(url);
      pinned.hostname = isIP(ip) === 6 ? `[${ip}]` : ip;
      const res = await fetch(pinned, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          ...opts.headers,
          host: url.host,
          accept: opts.accept ?? "*/*",
          "accept-encoding": "identity",
          "user-agent": "memrain-feeds",
        },
        // Bun: send the name for TLS and verify the certificate against it.
        ...(url.protocol === "https:" ? { tls: { rejectUnauthorized: true, serverName: url.hostname } } : {}),
        decompress: false,
        keepalive: false,
      } as RequestInit);
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        if (hop >= maxRedirects) throw new FetchGuardError("too_many_redirects", `more than ${maxRedirects} redirects`);
        let next: URL;
        try {
          next = checkUrl(new URL(location, url).toString());
        } catch (e) {
          throw e instanceof FetchGuardError ? new FetchGuardError("redirect", `redirect refused: ${e.message}`) : e;
        }
        if (url.protocol === "https:" && next.protocol !== "https:") throw new FetchGuardError("redirect", "redirect from https to http refused");
        url = next;
        continue;
      }
      const body = res.ok ? await readCapped(res, opts.maxBytes) : (await res.body?.cancel(), Buffer.alloc(0));
      return { status: res.status, url: url.toString(), contentType: res.headers.get("content-type") ?? "", body };
    }
  } catch (e) {
    if (controller.signal.aborted && !(e instanceof FetchGuardError && e.code !== "timeout")) {
      throw new FetchGuardError("timeout", `no complete answer within ${opts.timeoutMs} ms`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

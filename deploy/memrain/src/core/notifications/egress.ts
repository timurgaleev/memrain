/**
 * Outbound notification POSTs that can only reach a public address.
 *
 * A host is resolved once, every answer is checked, and the connection goes
 * to the checked address with the URL's host kept for SNI, the certificate
 * check and the Host header, so a name that changes its answer between the
 * check and the connect (DNS rebinding) cannot steer a POST to a loopback,
 * private or link-local address. Used by the signed webhook and the Slack and
 * Teams channels.
 */
import { request as httpsRequest, type RequestOptions } from "node:https";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIPv4, isIPv6 } from "node:net";

const MAX_RESPONSE_BYTES = 64 * 1024;

function ipv4Private(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0)
    || (a === 198 && (b === 18 || b === 19));
}

/** The IPv4 address an IPv4-mapped IPv6 literal (`::ffff:…`) carries, or null. */
function mappedIpv4(ip: string): string | null {
  const m = /^::ffff:(.+)$/i.exec(ip);
  if (!m) return null;
  const tail = m[1]!;
  if (isIPv4(tail)) return tail;
  const groups = tail.split(":");
  if (groups.length !== 2 || !groups.every(g => /^[0-9a-f]{1,4}$/i.test(g))) return null;
  const n = (Number.parseInt(groups[0]!, 16) << 16 | Number.parseInt(groups[1]!, 16)) >>> 0;
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/** The eight 16-bit groups of an IPv6 literal, a trailing dotted IPv4 included; null if it does not parse. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip;
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    if (!isIPv4(dotted[2]!)) return null;
    const [a, b, c, d] = dotted[2]!.split(".").map(Number) as [number, number, number, number];
    text = `${dotted[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const part = (h: string) => (h === "" ? [] : h.split(":"));
  const head = part(halves[0]!);
  const tail = halves.length === 2 ? part(halves[1]!) : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array.from<string>({ length: fill }).fill("0"), ...tail];
  if (groups.length !== 8 || !groups.every(g => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map(g => Number.parseInt(g, 16));
}

const ipv4Of = (hi: number, lo: number) => [hi >>> 8, hi & 255, lo >>> 8, lo & 255].join(".");

function ipv6Private(ip: string): boolean {
  const lower = ip.toLowerCase();
  const mapped = mappedIpv4(lower);
  if (mapped !== null) return ipv4Private(mapped);
  const g = ipv6Groups(lower);
  // Anything that does not parse is refused rather than guessed at.
  if (g === null) return true;
  if (g.every(x => x === 0)) return true; // ::
  if (g.slice(0, 7).every(x => x === 0) && g[7] === 1) return true; // ::1
  // An IPv4 address carried inside IPv6 is judged as that IPv4 address:
  // ::a.b.c.d (IPv4-compatible), 64:ff9b::/96 (NAT64) and 2002::/16 (6to4).
  if (g.slice(0, 6).every(x => x === 0)) return ipv4Private(ipv4Of(g[6]!, g[7]!));
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) return ipv4Private(ipv4Of(g[6]!, g[7]!));
  if (g[0] === 0x2002) return ipv4Private(ipv4Of(g[1]!, g[2]!));
  const first = g[0]!;
  return (first & 0xfe00) === 0xfc00 // fc00::/7 unique local
    || (first & 0xffc0) === 0xfe80 // fe80::/10 link-local
    || (first & 0xffc0) === 0xfec0 // fec0::/10 site-local (deprecated)
    || (first & 0xff00) === 0xff00; // multicast
}

/** True for a host the webhook must never be pointed at. */
export function privateHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (isIPv4(host)) return ipv4Private(host);
  if (isIPv6(host)) return ipv6Private(host);
  return false;
}

export type AddressLookup = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export const systemLookup: AddressLookup = (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

/**
 * The address to connect to for `host`: the literal itself, or the first
 * answer of a lookup whose every answer is public. Null when any answer (or
 * the literal) is loopback, private or link-local, or there is no answer;
 * throws when the lookup fails.
 */
export async function publicAddress(host: string, lookup: AddressLookup = systemLookup): Promise<{ address: string; family: number } | null> {
  const bare = host.replace(/^\[|\]$/g, "");
  const answers = isIPv4(bare) || isIPv6(bare) ? [{ address: bare, family: isIPv4(bare) ? 4 : 6 }] : await lookup(bare);
  if (answers.length === 0 || answers.some(a => privateHost(a.address))) return null;
  return answers[0]!;
}

export interface PinnedRequest {
  url: URL;
  /** The address the host resolved to and was checked as; the connection goes here. */
  address: string;
  family: number;
  body: string;
  timeoutMs: number;
  /** Extra request headers; content type, length and user agent are always set here. */
  headers?: Record<string, string>;
}

/** POSTs a body and returns the status; throws on a network failure. A test passes a fake. */
export type PinnedTransport = (req: PinnedRequest) => Promise<number>;

/**
 * POST over https to the pinned address, with the URL's host for SNI,
 * certificate checks and the Host header. No redirect is followed (node's
 * https never does); at most MAX_RESPONSE_BYTES of the answer is read. No
 * connection is reused, so every request connects to the address it was
 * given. `tls.ca` replaces the trusted roots; only a test passes it.
 */
export function pinnedHttpsPoster(tls: { ca?: string } = {}): PinnedTransport {
  return (req) => pinnedPost(req, tls);
}

function pinnedPost(req: PinnedRequest, tls: { ca?: string }): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const fail = (name: string) => {
      const err = new Error(name);
      err.name = name;
      reject(err);
    };
    // An IP literal is checked against the certificate's IP names and gets no SNI.
    const host = req.url.hostname.replace(/^\[|\]$/g, "");
    const r = httpsRequest({
      hostname: host,
      port: req.url.port === "" ? 443 : Number(req.url.port),
      ...(isIPv4(host) || isIPv6(host) ? {} : { servername: host }),
      agent: false,
      ...(tls.ca ? { ca: tls.ca } : {}),
      path: `${req.url.pathname}${req.url.search}`,
      method: "POST",
      headers: {
        ...req.headers,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(req.body),
        "user-agent": "memrain-notify/1",
      },
      lookup: ((_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => (
        opts?.all ? cb(null, [{ address: req.address, family: req.family }]) : cb(null, req.address, req.family)
      )) as unknown as RequestOptions["lookup"],
      timeout: req.timeoutMs,
    } satisfies RequestOptions, (res) => {
      let read = 0;
      res.on("data", (chunk: Buffer) => {
        read += chunk.length;
        if (read > MAX_RESPONSE_BYTES) res.destroy();
      });
      res.on("end", () => resolve(res.statusCode ?? 0));
      res.on("close", () => resolve(res.statusCode ?? 0));
      res.on("error", () => resolve(res.statusCode ?? 0));
    });
    const timer = setTimeout(() => {
      r.destroy();
      fail("TimeoutError");
    }, req.timeoutMs);
    r.on("timeout", () => {
      r.destroy();
      fail("TimeoutError");
    });
    r.on("error", () => fail("NetworkError"));
    r.on("close", () => clearTimeout(timer));
    r.end(req.body);
  });
}

export const pinnedHttpsPost: PinnedTransport = pinnedHttpsPoster();

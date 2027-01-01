/**
 * Where a logged call came from: the address, what kind of address it is, and what the app calls itself. The server sets
 * it for the length of a request and the writer of `mcp_request_log` reads it (mcp/request-log-db.ts), so every row of an
 * app's call has it, whichever handler writes the row.
 *
 * Collected only while MEMRAIN_REQUEST_LOG_CALLERS is on (off by default). An address is personal data: it goes into the
 * log and from there to the owner's Admin, nowhere else. Not into a tool's answer, a live event, an error text, an alert
 * or an export.
 *
 * A caller must never be able to choose the address, so a forwarding header counts only from a proxy this server can
 * tell, and only the part that proxy wrote itself: read from the connection backwards, never from the front of the
 * header. Whenever that is not certain the address is unknown and is not kept.
 *
 *   the stock tunnel    the connection is the `cloudflared` container's; Cloudflare replaces Cf-Connecting-Ip
 *   the stock Caddy     the connection is the `caddy` container's; Caddy writes the last X-Forwarded-For entry
 *   another proxy       MEMRAIN_HTTP_TRUST_PROXY=1, on this machine or the container network: the last X-Forwarded-For
 *                       entry, or X-Real-IP
 *   no proxy            the connection itself
 *
 * The rate limiters keep their own, looser rule (client-key.ts): a shared bucket is the worst a forged key gets there.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { resolve4 } from "node:dns/promises";
import { existsSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { trustProxyHeaders } from "./client-key.ts";

export type AddressKind = "public" | "tailscale" | "private" | "this_computer" | "unknown";
export interface Caller { address: string | null; kind: AddressKind; app: string | null; memberId: string | null }
interface Origin { connection: string | undefined; headers: Headers }
interface Call extends Origin { app: string | null; memberId: string | null }

const MAX_APP_CHARS = 200;
const current = new AsyncLocalStorage<Call>();

export const CALLERS_KEY = "MEMRAIN_REQUEST_LOG_CALLERS";
/** What this process was told last; a write asks the stored setting itself (mcp/request-log-db.ts). */
export const callerLogEnabled = (): boolean => process.env[CALLERS_KEY] === "1";
export const currentCaller = (): Call | undefined => current.getStore();

/** Runs `run` with the request's origin at hand for the log writer; while the setting is off, without. */
export function asCaller<T>(req: Request, connection: string | undefined, memberId: string | null | undefined, run: () => T): T {
  if (!callerLogEnabled()) return run();
  // eslint-disable-next-line no-control-regex
  const app = req.headers.get("user-agent")?.replace(/[\u0000-\u001F\u007F]+/g, " ").trim().slice(0, MAX_APP_CHARS) || null;
  return current.run({ connection, headers: req.headers, app, memberId: memberId ?? null }, run);
}

/** What the log keeps of `call`; null when the setting was turned off meanwhile. A lookup that fails is an unknown address. */
export async function lastCaller(call: Call, place?: Place): Promise<Caller | null> {
  const address = await callerAddress(call, place).catch(() => null);
  return callerLogEnabled() ? { address, kind: address === null ? "unknown" : addressKind(address), app: call.app, memberId: call.memberId } : null;
}

/** What only the running server knows of its surroundings; a test brings its own. */
export interface Place {
  containerNetwork: (address: string) => boolean;
  proxyAt: (address: string) => Promise<StockProxy | null>;
}
const STOCK_PROXIES = ["cloudflared", "caddy"] as const;
type StockProxy = (typeof STOCK_PROXIES)[number];

/** `read`, asked again only once its answer is ten seconds old: a restarted proxy comes back under another address. */
export function remembered<T>(read: () => T): () => T {
  let last: { at: number; value: T } | null = null;
  return () => {
    if (last === null || Date.now() - last.at > 10_000) last = { at: Date.now(), value: read() };
    return last.value;
  };
}

async function lookUpProxies(): Promise<Map<string, StockProxy>> {
  const found = new Map<string, StockProxy>();
  await Promise.all(STOCK_PROXIES.map(async (name) => {
    // The final dot keeps the host's search domain out: only the container network itself answers for a bare name.
    for (const address of await resolve4(`${name}.`).catch(() => [])) found.set(address, name);
  }));
  return found;
}

/** The networks of this container; none outside Docker. */
function readOwnNetworks(): BlockList {
  const own = new BlockList();
  if (!existsSync("/.dockerenv")) return own;
  for (const { cidr, family } of Object.values(networkInterfaces()).flatMap((list) => list ?? [])) {
    const [net, bits] = (cidr ?? "").split("/");
    if (net && bits) own.addSubnet(net, Number(bits), family === "IPv6" ? "ipv6" : "ipv4");
  }
  return own;
}

const ownNetworks = remembered(readOwnNetworks);
const proxies = remembered(lookUpProxies);
const here: Place = {
  containerNetwork: (address) => ownNetworks().check(address, isIP(address) === 6 ? "ipv6" : "ipv4"),
  proxyAt: async (address) => (await proxies()).get(address) ?? null,
};

const RELAYED = ["cf-connecting-ip", "x-forwarded-for", "x-real-ip", "forwarded"] as const;

export async function callerAddress({ connection, headers }: Origin, place: Place = here): Promise<string | null> {
  const peer = plainAddress(connection);
  if (peer === null) return null;
  const nearest = plainAddress(headers.get("x-forwarded-for")?.split(",").at(-1));
  const inside = place.containerNetwork(peer);
  const proxy = inside ? await place.proxyAt(peer) : null;
  if (proxy === "cloudflared") return plainAddress(headers.get("cf-connecting-ip"));
  if (proxy === "caddy") return nearest;
  if (trustProxyHeaders()) {
    // Only from where the proxy can stand: any other device of the network may have written the header itself.
    if (!inside && addressKind(peer) !== "this_computer") return null;
    const real = plainAddress(headers.get("x-real-ip"));
    // One of the two is the proxy's own; where they differ nobody can say which.
    return nearest !== null && real !== null && nearest !== real ? null : nearest ?? real;
  }
  // On the container network the peer may be the host, which stands for everything that came in through it.
  return inside || RELAYED.some((name) => headers.has(name)) ? null : peer;
}

/** One spelling for each address: no port, no brackets, no zone, and IPv4 in IPv6 form as plain IPv4. Null if it is none. */
export function plainAddress(raw: string | null | undefined): string | null {
  const text = (raw ?? "").trim().replace(/^\[([^\]]*)\](?::\d+)?$/, "$1").replace(/^(\d+(?:\.\d+){3}):\d+$/, "$1").split("%")[0]!;
  if (isIP(text) !== 6) return isIP(text) === 4 ? text : null;
  const v6 = new URL(`http://[${text}]/`).hostname.slice(1, -1);
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
  return mapped ? [mapped[1]!, mapped[2]!].map((part) => Number.parseInt(part, 16)).flatMap((n) => [n >> 8, n & 255]).join(".") : v6;
}

/** `address` as plainAddress gives it. */
export function addressKind(address: string): Exclude<AddressKind, "unknown"> {
  if (isIP(address) === 6) {
    if (address === "::1") return "this_computer";
    if (address.startsWith("fd7a:115c:a1e0:")) return "tailscale";
    return /^(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/.test(address) ? "private" : "public";
  }
  const [a, b] = address.split(".").map(Number) as [number, number];
  if (a === 127) return "this_computer";
  if (a === 100 && b >= 64 && b <= 127) return "tailscale";
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) ? "private" : "public";
}

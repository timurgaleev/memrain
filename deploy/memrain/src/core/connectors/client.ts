/**
 * A fixed-origin HTTP client for a connector provider.
 *
 * It only ever talks to one origin: callers pass paths, never URLs, and a
 * pagination link is followed only when it points back at the same origin. A
 * redirect is never followed with the credential. So a crafted `Link` header
 * or a redirect cannot walk the credential to another host. The one redirect
 * it follows is a file download's (`followDownload`): Graph answers a
 * `/content` request with a 302 to a pre-authenticated URL on a storage host,
 * which is fetched once, on a host the caller allows, with no Authorization
 * header and none of the client's own headers.
 *
 * Requests are spaced by a minimum interval. A budget shared by every account
 * of one organization (`sharedLimiter`, Microsoft Graph's per app and tenant)
 * is waited for first, and a rate limit or a 503 that names a wait holds it
 * for all of them. A rate limit is waited out when
 * the provider says how long (`Retry-After`, or `X-RateLimit-Reset`) and the
 * wait fits under a cap; past the cap the client gives up with `rate_limited`
 * instead of parking the run for an hour. Server errors and network failures
 * are retried a bounded number of times with a growing back-off, or after the
 * server's own Retry-After when it names one (capped like any wait). An
 * attempt that gets no whole answer within the request timeout is aborted and
 * retried like a network failure; each attempt sent counts once against the
 * run's allowance.
 *
 * The credential is a static token (GitHub) or a token source that can renew
 * it. With a source, a 401 earns exactly one forced refresh and one retry; a
 * second 401, or a refresh the provider refuses, ends the request
 * `auth_required` with `reauth` set, which the sync engine turns into a paused
 * account waiting for its owner to reconnect. A refresh refused because of
 * the OAuth app itself ends it `auth_required` with `clientRejected` set
 * instead: the operator fixes the app, and the account stays as it is.
 *
 * A request may bound the response body (`maxBytes`): a larger body is not
 * buffered, the read stops past the bound and the request ends `challenge`
 * with `tooLarge` set, never retried, so one huge item cannot exhaust memory.
 *
 * A token lives in the Authorization header only. Error text is built from
 * status codes and classes, and anything that does quote a thrown message has
 * every token this client sent scrubbed from it first.
 */
import { classifyResponse, CLASSIFY_BODY_PREFIX } from "./classify.ts";
import type { ProviderLimiter } from "./limiter.ts";
import { AccountAppRefusedError, OAuthClientRejectedError, ReauthRequiredError, type ResponseClass } from "./types.ts";

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

/**
 * A credential that can be renewed. `token` returns the access token to send;
 * `refresh` is called with the token the provider just refused and returns a
 * fresh one. Either throws ReauthRequiredError when only a reconnect helps.
 */
export interface TokenSource {
  token(): Promise<string>;
  refresh(stale: string): Promise<string>;
}

export interface ConnectorClientOptions {
  origin: string;
  /** A static token. Exactly one of `token` and `tokenSource`. */
  token?: string;
  tokenSource?: TokenSource;
  /** Shared pacing for every client of one account; replaces `minSpacingMs`. */
  limiter?: ProviderLimiter;
  /** Pacing shared by every account of one organization, waited for before the account's own. */
  sharedLimiter?: ProviderLimiter;
  /** Requests this client may send before allowanceSpent() says so (a run's share of a shared budget). */
  requestAllowance?: number;
  /** Extra request headers (Accept, API version, User-Agent). */
  headers?: Record<string, string>;
  fetch?: FetchFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Minimum gap between two requests, in ms. */
  minSpacingMs?: number;
  /** Longest single wait for a rate limit or back-off, in ms. */
  maxWaitMs?: number;
  /** Retries after the first attempt, for server errors and rate limits. */
  maxRetries?: number;
  /**
   * Longest one attempt may take, its body included; past it the attempt is
   * aborted and retried like a network failure. connectorRequestTimeoutMs by default.
   */
  timeoutMs?: number;
}

export interface ConnectorResponse {
  class: ResponseClass;
  /** HTTP status, or 0 when no response arrived (network failure). */
  status: number;
  /** Parsed JSON body; set only when `class` is `ok`. */
  body: unknown;
  /** Path of the next page on the same origin, when the response names one. */
  next: string | null;
  /** Why the request did not end `ok`, safe to print. */
  error: string | null;
  /** Set on `auth_required` when the credential cannot be renewed: the owner has to reconnect. */
  reauth?: boolean;
  /** Set on `auth_required` when the provider refused the OAuth app itself: the operator has to fix the app. */
  clientRejected?: boolean;
  /**
   * The parsed JSON body of a response that did not end `ok`, when it had one.
   * GraphQL providers put their error code there; it is provider text, never
   * printed, and read only for that code.
   */
  errorBody?: unknown;
  /** Set when the body was larger than the request's `maxBytes` and was not read. */
  tooLarge?: boolean;
  /** Set when a download redirect was not followed: no Location, not https, or a host the caller does not allow. */
  redirectRefused?: boolean;
  /** Not sent: the run's request allowance was spent (requestAllowance). */
  allowanceSpent?: true;
  /** Set when the response came from a download redirect's target, not from the origin. */
  redirected?: boolean;
  /** A conditional request's 304: nothing changed since the ETag it sent (RequestOptions.conditional). */
  notModified?: true;
  /** The ETag of a conditional request's answer, to send next time. */
  etag?: string;
}

export interface RequestOptions {
  /** Largest response body read, in bytes; past it the request ends `tooLarge`. Default: unbounded. */
  maxBytes?: number;
  /** Headers for this request only (Graph's Prefer); the client's own and Authorization win. */
  headers?: Record<string, string>;
  /** Return a successful body as the raw string instead of parsing it as JSON (a WebVTT transcript). */
  text?: boolean;
  /**
   * Return a successful body as its bytes (a downloaded file). A 2xx is then
   * the file whatever it looks like, so an HTML file is not taken for a
   * challenge page; any other status is classified as usual.
   */
  binary?: boolean;
  /**
   * With `binary`: a 3xx answer is a download redirect to a pre-authenticated
   * URL, fetched once, without the credential, when it is https and this
   * returns true for it. A further redirect is not followed.
   */
  followDownload?: (url: URL) => boolean;
  /**
   * The request may carry If-None-Match (in `headers`): a 304 then ends `ok`
   * with `notModified` and no body, and a 2xx returns its ETag.
   */
  conditional?: boolean;
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
/** An entity tag as RFC 9110 spells it, bounded; anything else is not stored or sent back. */
export const ETAG_RE = /^(?:W\/)?"[\x21\x23-\x7E]{1,200}"$/;

/** The body past `maxBytes`: the read stopped and the stream was cancelled. */
const TOO_LARGE = Symbol("too large");

/** The body's bytes, stopping past `maxBytes` instead of buffering it whole. */
async function readBytes(res: Response, maxBytes: number | undefined): Promise<Uint8Array | typeof TOO_LARGE> {
  if (maxBytes === undefined || res.body === null) return new Uint8Array(await res.arrayBuffer());
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body.cancel().catch(() => {});
    return TOO_LARGE;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return TOO_LARGE;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** The body as text, stopping past `maxBytes` instead of buffering it whole. */
async function readBody(res: Response, maxBytes: number | undefined): Promise<string | typeof TOO_LARGE> {
  if (maxBytes === undefined || res.body === null) return res.text();
  const bytes = await readBytes(res, maxBytes);
  return bytes === TOO_LARGE ? TOO_LARGE : new TextDecoder().decode(bytes);
}

/** A response body as text, or null past `maxBytes`, read without buffering more than that. */
export async function readTextCapped(res: Response, maxBytes: number): Promise<string | null> {
  const text = await readBody(res, maxBytes);
  return text === TOO_LARGE ? null : text;
}

/** A path or pagination link the client refuses to request. */
export class ConnectorRequestError extends Error {}

const DEFAULT_SPACING_MS = 250;
const DEFAULT_MAX_WAIT_MS = 60_000;
const DEFAULT_MAX_RETRIES = 3;
/** GitHub's advice for a secondary limit that names no wait. */
const UNSPECIFIED_RATE_LIMIT_WAIT_MS = 60_000;
const BASE_BACKOFF_MS = 1_000;

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 600_000;

/** How long one attempt may take, answer and body (MEMRAIN_CONNECTOR_REQUEST_TIMEOUT_MS, 60 s by default). */
export function connectorRequestTimeoutMs(env: Record<string, string | undefined>): number {
  const raw = env["MEMRAIN_CONNECTOR_REQUEST_TIMEOUT_MS"]?.trim();
  const n = raw === undefined || raw === "" ? NaN : Number(raw);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
}

/** A signal that aborts after `ms`, and the call that stops its timer once the attempt is over. */
function deadline(ms: number): { signal: AbortSignal; done: () => void } {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error(`no answer within ${ms} ms`)), ms);
  return { signal: abort.signal, done: () => clearTimeout(timer) };
}

/**
 * The `rel="next"` target of a `Link` header, or null. Split on commas and
 * angle brackets with indexOf, so a hostile header costs one pass.
 */
export function parseNextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(",")) {
    if (!part.includes('rel="next"')) continue;
    const open = part.indexOf("<");
    const close = part.indexOf(">", open + 1);
    if (open === -1 || close === -1) return null;
    return part.slice(open + 1, close).trim();
  }
  return null;
}

export class ConnectorClient {
  private readonly origin: string;
  private readonly tokenSource: TokenSource;
  /** False for a static token: a 401 cannot be fixed by asking again. */
  private readonly renewable: boolean;
  private readonly limiter: ProviderLimiter | null;
  private readonly sharedLimiter: ProviderLimiter | null;
  private readonly requestAllowance: number | null;
  private requestsSent = 0;
  /** Every token this client has put on the wire, for scrubbing error text. */
  private readonly sent = new Set<string>();
  private readonly headers: Record<string, string>;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly minSpacingMs: number;
  private readonly maxWaitMs: number;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private lastRequestAt: number | null = null;

  constructor(opts: ConnectorClientOptions) {
    const origin = new URL(opts.origin).origin;
    if (!origin.startsWith("https://")) throw new ConnectorRequestError(`connector origin must be https (got ${origin})`);
    if ((opts.token === undefined) === (opts.tokenSource === undefined)) {
      throw new ConnectorRequestError("connector client takes exactly one of a token and a token source");
    }
    if (opts.token !== undefined && opts.token.length === 0) throw new ConnectorRequestError("connector token is empty");
    this.origin = origin;
    const fixed = opts.token;
    this.renewable = fixed === undefined;
    this.tokenSource = opts.tokenSource ?? { token: async () => fixed!, refresh: async () => fixed! };
    this.limiter = opts.limiter ?? null;
    this.sharedLimiter = opts.sharedLimiter ?? null;
    this.requestAllowance = opts.requestAllowance ?? null;
    this.headers = opts.headers ?? {};
    this.fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? realSleep;
    this.minSpacingMs = opts.minSpacingMs ?? DEFAULT_SPACING_MS;
    this.maxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.maxRetries = opts.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.timeoutMs = opts.timeoutMs ?? connectorRequestTimeoutMs(process.env);
  }

  /** Resolve a relative path against the fixed origin; anything else is refused. */
  private urlFor(path: string): string {
    if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\")) {
      throw new ConnectorRequestError(`connector requests take a path on ${this.origin}, not ${JSON.stringify(path.slice(0, 80))}`);
    }
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new ConnectorRequestError(`connector path left ${this.origin}`);
    return url.toString();
  }

  /** A pagination link as a path on the fixed origin, or a refusal. */
  private nextPath(link: string | null): string | null {
    if (link === null) return null;
    let url: URL;
    try {
      url = new URL(link);
    } catch {
      throw new ConnectorRequestError("pagination link is not a URL");
    }
    if (url.origin !== this.origin) {
      throw new ConnectorRequestError(`pagination link points off ${this.origin}; not followed`);
    }
    return `${url.pathname}${url.search}`;
  }

  private scrub(text: string): string {
    let out = text;
    for (const token of this.sent) out = out.split(token).join("[token]");
    return out;
  }

  /** Requests left of this client's allowance; null when it has none. */
  allowanceLeft(): number | null {
    return this.requestAllowance === null ? null : Math.max(0, this.requestAllowance - this.requestsSent);
  }

  /** Whether this client sent its allowance; the sync engine then ends the account's run. */
  allowanceSpent(): boolean {
    return this.requestAllowance !== null && this.requestsSent >= this.requestAllowance;
  }

  private allowanceRefusal(): ConnectorResponse {
    return { class: "rate_limited", status: 0, body: null, next: null, error: "this run's request allowance is spent; the next run goes on", allowanceSpent: true };
  }

  /** Wait for this request's slot; a reason string when it may not go at all. */
  private async space(): Promise<string | null> {
    if (this.sharedLimiter !== null) {
      const refused = await this.sharedLimiter.acquire();
      if (refused !== null) return refused;
    }
    if (this.limiter !== null) return this.limiter.acquire();
    if (this.lastRequestAt === null) return null;
    const wait = this.lastRequestAt + this.minSpacingMs - this.now();
    if (wait > 0) await this.sleep(wait);
    return null;
  }

  /** The token to send, or the response that ends the request when there is none. */
  private async currentToken(): Promise<string | ConnectorResponse> {
    try {
      const token = await this.tokenSource.token();
      if (token.length === 0) throw new ReauthRequiredError("the credential holds no access token");
      return token;
    } catch (e) {
      return this.tokenFailure(e, "token unavailable");
    }
  }

  private tokenFailure(e: unknown, what: string): ConnectorResponse {
    if (e instanceof ReauthRequiredError) {
      return {
        class: "auth_required",
        status: 0,
        body: null,
        next: null,
        // Codes only, and the one case where the owner has to look elsewhere before reconnecting.
        error: `${what}: ${e instanceof AccountAppRefusedError ? e.message : "the provider will not renew the credential; reconnect the account"}`,
        reauth: true,
      };
    }
    if (e instanceof OAuthClientRejectedError) {
      return {
        class: "auth_required",
        status: 0,
        body: null,
        next: null,
        error: `${what}: ${e.message}; save the app's current secret, or the right app`,
        clientRejected: true,
      };
    }
    // A token endpoint that is down or slow is not the owner's problem: the
    // next run tries again.
    const reason = this.scrub(e instanceof Error ? e.message : String(e));
    return { class: "server_error", status: 0, body: null, next: null, error: `${what}: ${reason}` };
  }

  /**
   * The provider says this credential's quota is spent until a reset time
   * (GitHub's x-ratelimit-remaining 0): every client sharing the budget waits
   * for the reset, or is refused by it, instead of each being refused in turn.
   */
  private holdForSpentQuota(res: Response): void {
    if (this.sharedLimiter === null || res.headers.get("x-ratelimit-remaining")?.trim() !== "0") return;
    const reset = Number(res.headers.get("x-ratelimit-reset")?.trim());
    if (Number.isFinite(reset) && reset > 0) this.sharedLimiter.hold(reset * 1000 - this.now());
  }

  /** How long the provider asked us to wait, in ms, or the default. */
  private rateLimitWait(res: Response): number {
    const retryAfter = res.headers.get("retry-after");
    if (retryAfter !== null) {
      const secs = Number(retryAfter.trim());
      if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
    }
    if (res.headers.get("x-ratelimit-remaining")?.trim() === "0") {
      const reset = Number(res.headers.get("x-ratelimit-reset")?.trim());
      if (Number.isFinite(reset) && reset > 0) return Math.max(0, reset * 1000 - this.now());
    }
    return UNSPECIFIED_RATE_LIMIT_WAIT_MS;
  }

  /**
   * Fetch a download redirect's target: once, with no credential and none of
   * the client's headers, never following it further. The URL carries its own
   * short-lived authorization, so neither it nor its query is ever put in an
   * error; only the host is named when it is refused.
   */
  private async download(location: string | null, allow: (url: URL) => boolean, maxBytes: number | undefined): Promise<ConnectorResponse> {
    const refused = (why: string): ConnectorResponse => ({
      class: "challenge", status: 0, body: null, next: null, error: `download redirect not followed: ${why}`, redirectRefused: true,
    });
    if (location === null || location === "") return refused("no Location header");
    let url: URL;
    try {
      url = new URL(location);
    } catch {
      return refused("Location is not an absolute URL");
    }
    if (url.protocol !== "https:" || url.username || url.password) return refused("not a plain https URL");
    if (!allow(url)) return refused(`${url.hostname.slice(0, 120)} is not a download host`);
    if (this.allowanceSpent()) return this.allowanceRefusal();
    const refusal = await this.space();
    if (refusal !== null) return { class: "rate_limited", status: 0, body: null, next: null, error: refusal };
    this.lastRequestAt = this.now();
    this.requestsSent++;
    let res: Response;
    let raw: Uint8Array | typeof TOO_LARGE;
    const limit = deadline(this.timeoutMs);
    try {
      res = await this.fetchFn(url.toString(), { method: "GET", redirect: "manual", headers: {}, signal: limit.signal });
      raw = await readBytes(res, maxBytes);
    } catch (e) {
      return { class: "server_error", status: 0, body: null, next: null, error: `download network error: ${this.scrub(e instanceof Error ? e.name : "error")}`, redirected: true };
    } finally {
      limit.done();
    }
    if (raw === TOO_LARGE) {
      return { class: "challenge", status: res.status, body: null, next: null, error: `download HTTP ${res.status} body larger than ${maxBytes} bytes; not read`, tooLarge: true, redirected: true };
    }
    if (res.status >= 200 && res.status < 300) return { class: "ok", status: res.status, body: raw, next: null, error: null, redirected: true };
    const cls = classifyResponse(res.status, res.headers, new TextDecoder().decode(raw.subarray(0, CLASSIFY_BODY_PREFIX)));
    return { class: cls, status: res.status, body: null, next: null, error: `download HTTP ${res.status} (${cls})`, redirected: true };
  }

  async get(path: string, opts: RequestOptions = {}): Promise<ConnectorResponse> {
    return this.request("GET", path, undefined, opts);
  }

  /** POST a JSON body to a path on the origin. */
  async post(path: string, body: unknown): Promise<ConnectorResponse> {
    return this.request("POST", path, JSON.stringify(body));
  }

  private async request(method: "GET" | "POST", path: string, body: string | undefined, opts: RequestOptions = {}): Promise<ConnectorResponse> {
    const url = this.urlFor(path);
    let refreshed = false;
    let pending = await this.currentToken();
    for (let attempt = 0; ; attempt++) {
      if (typeof pending !== "string") return pending;
      const token = pending;
      if (this.allowanceSpent()) return this.allowanceRefusal();
      const refusal = await this.space();
      if (refusal !== null) return { class: "rate_limited", status: 0, body: null, next: null, error: refusal };
      this.lastRequestAt = this.now();
      this.requestsSent++;
      this.sent.add(token);
      let res: Response;
      let read: string | typeof TOO_LARGE;
      let bytes: Uint8Array | null = null;
      // Covers the answer and the body: a provider that stops sending mid-body is cut off too.
      const limit = deadline(this.timeoutMs);
      try {
        res = await this.fetchFn(url, {
          method,
          redirect: "manual",
          signal: limit.signal,
          headers: {
            ...opts.headers,
            ...this.headers,
            ...(body === undefined ? {} : { "content-type": "application/json" }),
            Authorization: `Bearer ${token}`,
          },
          ...(body === undefined ? {} : { body }),
        });
        if (opts.binary === true && opts.followDownload !== undefined && REDIRECT_STATUSES.has(res.status)) {
          await res.body?.cancel().catch(() => {});
          return await this.download(res.headers.get("location"), opts.followDownload, opts.maxBytes);
        }
        if (opts.binary === true) {
          const raw = await readBytes(res, opts.maxBytes);
          if (raw !== TOO_LARGE) bytes = raw;
          // Only the prefix the classifier reads is decoded; the body stays bytes.
          read = raw === TOO_LARGE ? TOO_LARGE : new TextDecoder().decode(raw.subarray(0, CLASSIFY_BODY_PREFIX));
        } else {
          read = await readBody(res, opts.maxBytes);
        }
      } catch (e) {
        const reason = this.scrub(e instanceof Error ? e.message : String(e));
        if (attempt >= this.maxRetries) {
          return { class: "server_error", status: 0, body: null, next: null, error: `network error: ${reason}` };
        }
        await this.sleep(Math.min(BASE_BACKOFF_MS * 2 ** attempt, this.maxWaitMs));
        continue;
      } finally {
        limit.done();
      }
      if (read === TOO_LARGE) {
        return { class: "challenge", status: res.status, body: null, next: null, error: `HTTP ${res.status} body larger than ${opts.maxBytes} bytes; not read`, tooLarge: true };
      }
      const text = read;
      if (opts.conditional === true && res.status === 304) {
        this.holdForSpentQuota(res);
        return { class: "ok", status: 304, body: null, next: null, error: null, notModified: true };
      }

      const cls = bytes !== null && res.status >= 200 && res.status < 300
        ? "ok"
        : classifyResponse(res.status, res.headers, text.slice(0, CLASSIFY_BODY_PREFIX));
      if (cls === "auth_required" && this.renewable) {
        if (refreshed) {
          return {
            class: "auth_required",
            status: res.status,
            body: null,
            next: null,
            error: `HTTP ${res.status} after a token refresh; reconnect the account`,
            reauth: true,
          };
        }
        refreshed = true;
        try {
          pending = await this.tokenSource.refresh(token);
        } catch (e) {
          return this.tokenFailure(e, "token refresh failed");
        }
        // Asking with a renewed credential is not a retry of a flaky request.
        attempt--;
        continue;
      }
      if (cls === "ok") {
        if (bytes !== null) return { class: "ok", status: res.status, body: bytes, next: null, error: null };
        if (opts.text === true) return { class: "ok", status: res.status, body: text, next: null, error: null };
        let body: unknown;
        try {
          body = JSON.parse(text);
        } catch {
          return { class: "challenge", status: res.status, body: null, next: null, error: `HTTP ${res.status} body is not JSON` };
        }
        this.holdForSpentQuota(res);
        const etag = opts.conditional === true ? res.headers.get("etag")?.trim() ?? "" : "";
        return {
          class: "ok", status: res.status, body, next: this.nextPath(parseNextLink(res.headers.get("link"))), error: null,
          ...(ETAG_RE.test(etag) ? { etag } : {}),
        };
      }
      if (cls === "rate_limited") {
        const wait = this.rateLimitWait(res);
        this.sharedLimiter?.hold(wait);
        if (wait > this.maxWaitMs || attempt >= this.maxRetries) {
          return {
            class: "rate_limited",
            status: res.status,
            body: null,
            next: null,
            error: `HTTP ${res.status} rate limited; the provider asked for ${Math.ceil(wait / 1000)}s`,
          };
        }
        await this.sleep(wait);
        continue;
      }
      if (cls === "server_error") {
        // A 503 that says when to come back (Graph throttling) is waited out for
        // that long; past the cap it is a rate limit, not a retry to send early.
        const asked = res.headers.get("retry-after") === null ? null : this.rateLimitWait(res);
        if (asked !== null) this.sharedLimiter?.hold(asked);
        if (asked !== null && asked > this.maxWaitMs) {
          return { class: "rate_limited", status: res.status, body: null, next: null, error: `HTTP ${res.status} rate limited; the provider asked for ${Math.ceil(asked / 1000)}s` };
        }
        if (attempt < this.maxRetries) {
          await this.sleep(asked ?? Math.min(BASE_BACKOFF_MS * 2 ** attempt, this.maxWaitMs));
          continue;
        }
      }
      const errorBody = parseJson(text);
      return {
        class: cls,
        status: res.status,
        body: null,
        next: null,
        error: `HTTP ${res.status} (${cls})`,
        ...(errorBody === undefined ? {} : { errorBody }),
      };
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

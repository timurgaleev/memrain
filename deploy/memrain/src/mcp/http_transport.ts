/**
 * MCP HTTP transport — POST /mcp accepting JSON-RPC 2.0 requests.
 *
 * Supported methods:
 *   - `initialize`               handshake: capabilities, the stamped build
 *                                version and the memrain operating contract
 *   - `tools/list`               the tools this caller can call, narrowed by
 *                                tool packs (mcp/visibility.ts listedToolDefs)
 *   - `tools/call`               { name, arguments } → tool result
 *   - `prompts/list`, `prompts/get`  explicitly opted-in skill text, scoped by tool access
 *   - `ping`                     health probe (returns {})
 *
 * Anything else returns -32601 (method not found). Malformed JSON gets
 * -32700 (parse error). Spec: https://www.jsonrpc.org/specification
 *
 * MCP spec for HTTP transport allows either a single JSON-RPC object or
 * an array (batched). We handle both.
 *
 * The answer is plain JSON, except when `request_tools` changed this
 * credential's tools/list and the client accepts `text/event-stream`: then it
 * is an SSE stream of `notifications/tools/list_changed` followed by the
 * response, closed at once (the server has no standalone stream to push on).
 */
import type { Storage } from "../core/storage.ts";
import { MEMRAIN_RESPONSE_VERSION } from "./response-contract.ts";
import { dispatchTool } from "./dispatch.ts";
import { ingressRefusal, listedToolDefs, readOwnerGate, toolRefusal, visibleToolDefs } from "./visibility.ts";
import { toolPacksEnabled } from "./packs.ts";
import { packStateKey, touchPackState } from "./pack-state.ts";
import { logToolCall } from "./param-redaction.ts";
import { logToolCallToDb } from "./request-log-db.ts";
import { publishToolCallEvent } from "../http/admin-events.ts";
import { RateLimiter } from "./rate_limit.ts";
import { parseJsonBody } from "../http/body_limit.ts";
import { publicSafeErrorMessage } from "../core/public_redaction.ts";
import type { AuthInfo } from "../core/auth-info.ts";
import { resolveClientKey } from "../http/client-key.ts";
import { resolveServerInfo, resolveServerInstructions } from "./server-instructions.ts";
import { getSkillPrompt, listSkillPrompts } from "../core/skillpack/prompts.ts";

/**
 * The MCP revisions this server speaks, oldest first. Each one's required
 * server behaviour is met: 2025-06-18 adds only optional result fields
 * (structured output, resource links, `title`) plus the protocol-version
 * header checked below, and 2025-11-25's additions for this HTTP server
 * are optional too (icons, tasks, incremental consent). The JSON Schema dialect
 * change to 2020-12 is harmless: the generated inputSchemas use only keywords
 * both drafts read the same way.
 */
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
];
const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1]!;

/** The version `initialize` answers with: the client's own when supported,
 *  else the latest (lifecycle spec: the client then decides whether to stay). */
export function negotiateProtocolVersion(requested: unknown): string {
  return typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
    ? requested
    : LATEST_PROTOCOL_VERSION;
}
const SERVER_INFO = resolveServerInfo();

export interface McpHandlerOptions {
  storage: Storage;
  /**
   * Public-traffic limiter (one bucket per Cf-Connecting-Ip). Default
   * tightens to capacity=30, refill=1/s — chat-equivalent burst.
   */
  publicRateLimiter?: RateLimiter;
  /**
   * Internal-traffic limiter (a single "internal" bucket). The
   * internal callers (e.g. the bridge or future recipe workers) may
   * burst legitimately and should not share the per-IP public cap.
   * Default capacity=300, refill=10/s.
   */
  internalRateLimiter?: RateLimiter;
  /** @deprecated alias for `publicRateLimiter`; kept for tests. */
  rateLimiter?: RateLimiter;
  /** Override the IP key extraction (e.g. for tests). */
  clientKey?: (req: Request) => string;
  /** Predicate for tools that must NOT be callable from public requests
   *  (mutating ones — `index`, `log_friction`). The server route layer
   *  passes per-request `isPublic` and we cross-reference. */
  forbidPublicTool?: (toolName: string) => boolean;
  /**
   * Per-token-id limiter (one bucket per OAuth `clientId`), applied AFTER the
   * per-IP check. A single greedy OAuth client rotating egress IPs (claude.ai /
   * ChatGPT fleets do) would otherwise get a fresh per-IP bucket per IP and
   * never trip a cap. Absent → no per-token limiting (behaviour unchanged).
   * Only consulted when `ctx.authInfo.clientId` is present.
   */
  perTokenRateLimiter?: RateLimiter;
}

/** Per-request context the server passes to handleMcp. */
export interface McpRequestContext {
  isPublic: boolean;
  /**
   * Whether the caller satisfied the internal-token gate (the server
   * evaluates `MEMRAIN_INTERNAL_TOKEN` and passes the result). Only
   * consulted for write tools on the internal path — read tools and
   * public traffic are unaffected. Defaults to authorized when omitted
   * (e.g. older callers / tests) and when the token is unconfigured, so
   * this is a no-op until the operator sets the token, mirroring the
   * legacy fallthrough of the HTTP `/index` gate.
   */
  internalAuthOk?: boolean;
  /**
   * Resolved identity for OAuth/JWT callers. Present only when an OAuth
   * token was verified at the ingress; absent for static-bearer and
   * internal-token paths (those remain unscoped, preserving current
   * behavior). When set, the dispatcher uses it to scope reads to the
   * caller's granted sources and stamp writes with the caller's sourceId.
   */
  authInfo?: AuthInfo;
  /** This server's OAuth issuer, forwarded to dispatch for step-up challenges. */
  issuer?: string;
  /** The client sent `x-memrain-answer: whole`: it is a program that reads answers of any size. */
  wholeAnswers?: boolean;
}

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

const ERR_PARSE = -32700;
const ERR_INVALID_REQUEST = -32600;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INTERNAL = -32603;
const ERR_RATE_LIMITED = -32000; // server-defined band
const ERR_UNAUTHORIZED = -32001; // server-defined band — internal token

// Upper bound on JSON-RPC batch length. Each element is a full dispatch (and a
// paid embed for search-shaped tools), so an unbounded batch is a cost/DoS
// amplifier even after per-element rate-limit charging.
const MAX_BATCH_SIZE = 50;

export function makeMcpHandler(opts: McpHandlerOptions) {
  // Public and internal traffic must NOT share a limiter. A flood of
  // public requests could otherwise starve the internal caller (a
  // recipe / worker), and conversely the internal caller's burst
  // (cron-driven re-index) would trip a public-tuned per-IP cap.
  const publicLimiter =
    opts.publicRateLimiter ?? opts.rateLimiter ?? new RateLimiter();
  const internalLimiter =
    opts.internalRateLimiter ??
    new RateLimiter({ capacity: 300, refillPerSecond: 10 });
  const keyFn = opts.clientKey ?? resolveClientKey;
  const forbidPublic = opts.forbidPublicTool ?? (() => false);
  const perTokenLimiter = opts.perTokenRateLimiter;

  return async function handleMcp(
    req: Request,
    caller: McpRequestContext = { isPublic: false },
  ): Promise<Response> {
    const ctx: McpRequestContext = { ...caller, wholeAnswers: req.headers.get("x-memrain-answer") === "whole" };
    if (req.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    const limiter = ctx.isPublic ? publicLimiter : internalLimiter;
    const clientId = keyFn(req);
    if (!limiter.allow(clientId)) {
      // Fail-visible but NOT force-written: a hammering client must not turn
      // every 429 into a guaranteed DB INSERT (the limiter would stop
      // shedding DB load). Rejections land in the log only when the sink is
      // enabled via MEMRAIN_REQUEST_LOG_DB, best-effort.
      logToolCallToDb(opts.storage.engine(), {
        tool: "rate_limited",
        agentName:
          ctx.authInfo?.clientId ?? (ctx.isPublic ? "public" : "internal"),
        ...(ctx.authInfo ? { tokenName: ctx.authInfo.clientId } : {}),
        latencyMs: 0,
        ok: false,
        params: null,
        errorMessage: "rate limit exceeded",
      });
      return Response.json(
        rpcError(null, ERR_RATE_LIMITED, "rate limit exceeded"),
        {
          status: 429,
          headers: { "Retry-After": String(limiter.retryAfterSeconds(clientId)) },
        },
      );
    }
    // Per-token-id cap (post-auth): an authenticated OAuth client is capped by
    // its clientId regardless of how many IPs it rotates through. Skipped for
    // unauthenticated callers (no clientId — never collapse them into a shared
    // "undefined" bucket).
    const tokenId = ctx.authInfo?.clientId;
    if (perTokenLimiter && tokenId && !perTokenLimiter.allow(tokenId)) {
      logToolCallToDb(opts.storage.engine(), {
        tool: "rate_limited",
        agentName: tokenId,
        tokenName: tokenId,
        latencyMs: 0,
        ok: false,
        params: null,
        errorMessage: "per-token rate limit exceeded",
      });
      return Response.json(
        rpcError(null, ERR_RATE_LIMITED, "rate limit exceeded"),
        {
          status: 429,
          headers: { "Retry-After": String(perTokenLimiter.retryAfterSeconds(tokenId)) },
        },
      );
    }

    const parsedBody = await parseJsonBody<unknown>(req);
    if (!parsedBody.ok) {
      // parseJsonBody returns 400 / 413; rewrap as JSON-RPC parse error
      // so the MCP client sees the standard envelope.
      const status = parsedBody.response.status;
      return Response.json(
        rpcError(null, ERR_PARSE, status === 413 ? "body too large" : "parse error"),
        { status },
      );
    }
    const raw: unknown = parsedBody.body;

    // Since 2025-06-18 a client names the negotiated revision on every request
    // after `initialize`, and a server MUST refuse one it does not speak. An
    // absent header means 2025-03-26 and is accepted as before.
    const headerVersion = req.headers.get("mcp-protocol-version");
    if (
      headerVersion !== null &&
      !SUPPORTED_PROTOCOL_VERSIONS.includes(headerVersion) &&
      (Array.isArray(raw) || (raw as { method?: string })?.method !== "initialize")
    ) {
      return Response.json(
        rpcError(null, ERR_INVALID_REQUEST, `unsupported MCP-Protocol-Version: ${headerVersion.slice(0, 40)}`),
        { status: 400 },
      );
    }

    // A JSON-RPC notification carries no `id` and expects no response body.
    // The standard MCP post-initialize `notifications/initialized` is
    // acknowledged with an empty 204; without this it would
    // fall through to the switch default and return a -32601 method-not-found.
    if (
      !Array.isArray(raw) &&
      (raw as { method?: string })?.method === "notifications/initialized"
    ) {
      return new Response(null, { status: 204 });
    }

    if (Array.isArray(raw) && raw.length > MAX_BATCH_SIZE) {
      return Response.json(
        rpcError(null, ERR_INVALID_REQUEST, `batch too large (max ${MAX_BATCH_SIZE})`),
        { status: 400 },
      );
    }
    // The top of the request paid for one dispatch. A JSON-RPC batch runs N,
    // and a batched `add_fact` (`items`) is that many writes: charge the rest
    // up front, to every bucket the request paid, so a single POST of
    // thousands of tools/call (each a paid Bedrock embed) can't amplify past
    // either limiter's capacity.
    const extraCost = (Array.isArray(raw) ? Math.max(raw.length - 1, 0) : 0) + extraFactWrites(raw);
    for (let i = extraCost; i > 0; i--) {
      const ipOk = limiter.allow(clientId);
      if (!ipOk || (perTokenLimiter && tokenId && !perTokenLimiter.allow(tokenId))) {
        const retryAfter = ipOk ? perTokenLimiter!.retryAfterSeconds(tokenId!) : limiter.retryAfterSeconds(clientId);
        return Response.json(
          rpcError(null, ERR_RATE_LIMITED, "rate limit exceeded"),
          { status: 429, headers: { "Retry-After": String(retryAfter) } },
        );
      }
    }

    // A request_tools call that changed the listing asks for tools/list_changed;
    // it can ride only on an SSE answer, so a JSON-only client is told it was not sent.
    const acceptsSse = acceptsEventStream(req.headers.get("accept"));
    let listChanged = false;
    const notify = (): boolean => {
      if (acceptsSse) listChanged = true;
      return acceptsSse;
    };
    const body: unknown = Array.isArray(raw)
      ? await Promise.all(
        raw.map((r) =>
          handleSingle(opts.storage, r as JsonRpcRequest, ctx, forbidPublic, req.signal, notify),
        ),
      )
      : await handleSingle(opts.storage, raw as JsonRpcRequest, ctx, forbidPublic, req.signal, notify);
    return listChanged ? listChangedStream(body) : Response.json(body);
  };
}

/** True when Accept names text/event-stream without `q=0`. */
function acceptsEventStream(accept: string | null): boolean {
  return (accept ?? "").split(",").some((range) => {
    const [type, ...params] = range.split(";").map((p) => p.trim().toLowerCase());
    return type === "text/event-stream" && !params.some((p) => /^q=0(?:\.0{0,3})?$/.test(p));
  });
}

/**
 * One SSE answer: the notification first, then the response, then the stream
 * ends. MCP lets a server send notifications on a request's stream before its
 * response and asks it to close the stream once the response is out, so the
 * notification never trails the response. A batch sends one notification.
 */
function listChangedStream(body: unknown): Response {
  const event = (msg: unknown) => `event: message\ndata: ${JSON.stringify(msg)}\n\n`;
  return new Response(
    event({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }) + event(body),
    { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } },
  );
}

/** `add_fact` items past the first in each `tools/call` of a request. */
function extraFactWrites(raw: unknown): number {
  let n = 0;
  for (const r of Array.isArray(raw) ? raw : [raw]) {
    const req = r as { method?: unknown; params?: { name?: unknown; arguments?: { items?: unknown } } } | null;
    if (req?.method !== "tools/call" || req.params?.name !== "add_fact") continue;
    const items = req.params.arguments?.items;
    if (Array.isArray(items) && items.length > 1) n += items.length - 1;
  }
  return n;
}

async function handleSingle(
  storage: Storage,
  req: JsonRpcRequest,
  ctx: McpRequestContext,
  forbidPublic: (name: string) => boolean,
  signal?: AbortSignal,
  notify?: () => boolean,
): Promise<JsonRpcResponse> {
  const id = req?.id ?? null;
  if (!req || req.jsonrpc !== "2.0" || typeof req.method !== "string") {
    return rpcError(id, ERR_INVALID_REQUEST, "invalid JSON-RPC request");
  }
  // Any request counts as activity for this credential's tool packs.
  touchPackState(packStateKey(ctx));

  // Shared identity for the DB request log. `force` makes the sink
  // default-ON for OAuth-authenticated callers (fail-visible), while the
  // static-bearer / internal paths stay behind MEMRAIN_REQUEST_LOG_DB.
  const agentName =
    ctx.authInfo?.clientId ?? (ctx.isPublic ? "public" : "internal");
  const logIdentity = {
    agentName,
    ...(ctx.authInfo ? { tokenName: ctx.authInfo.clientId } : {}),
    force: ctx.authInfo !== undefined,
  };
  const promptOptions = () => {
    if (ctx.isPublic || ctx.authInfo?.isPublic) return null;
    const visible = new Set(visibleToolDefs(ctx, forbidPublic).map(tool => tool.name));
    if (!visible.has("list_skills") || !visible.has("get_skill")) return null;
    return { callable: (name: string) => visible.has(name),
      ...(process.env.MEMRAIN_SKILLS_DIR?.trim() ? { skillsDir: process.env.MEMRAIN_SKILLS_DIR } : {}) };
  };

  switch (req.method) {
    case "initialize": {
      // The contract names only tools this caller is listed, by the same
      // predicate tools/list uses (every tool it names is in core).
      const visible = new Set(listedToolDefs(ctx, forbidPublic).map((t) => t.name));
      const promptConfig = promptOptions();
      return rpcOk(id, {
        protocolVersion: negotiateProtocolVersion(req.params?.protocolVersion),
        serverInfo: SERVER_INFO,
        capabilities: {
          tools: toolPacksEnabled() ? { listChanged: true } : {},
          ...(promptConfig && listSkillPrompts(promptConfig).prompts.length ? { prompts: {} } : {}),
        },
        instructions: resolveServerInstructions(process.env, { callable: (name) => visible.has(name) }),
        // memrain's own response-shape version, distinct from the MCP protocol
        // version above: that pins the transport, this pins what memrain puts
        // inside a tool result. A client can refuse to run against a shape it
        // does not know instead of discovering the change in production.
        _meta: { memexResponseVersion: MEMRAIN_RESPONSE_VERSION },
      });
    }
    case "prompts/list": {
      const options = promptOptions();
      if (!options) return rpcError(id, ERR_METHOD_NOT_FOUND, "method not found");
      const cursor = req.params?.cursor;
      if (cursor !== undefined && (typeof cursor !== "string" || !/^[a-z0-9][\w-]{0,127}$/i.test(cursor))) {
        return rpcError(id, -32602, "Invalid prompt cursor");
      }
      return rpcOk(id, listSkillPrompts(options, cursor as string | undefined));
    }
    case "prompts/get": {
      const options = promptOptions();
      if (!options) return rpcError(id, ERR_METHOD_NOT_FOUND, "method not found");
      const args = req.params?.arguments;
      if (args !== undefined && (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length)) {
        return rpcError(id, -32602, "This prompt takes no arguments");
      }
      const name = req.params?.name;
      const prompt = typeof name === "string" ? getSkillPrompt(name, options) : null;
      return prompt ? rpcOk(id, prompt) : rpcError(id, -32602, "Prompt not found");
    }
    case "tools/list":
      // Log tools/list too — a client that only ever lists tools should
      // still be visible in the admin Request Log.
      logToolCallToDb(storage.engine(), {
        tool: "tools/list",
        ...logIdentity,
        latencyMs: 0,
        ok: true,
        params: null,
      });
      // Advertise what this caller can call (the ingress walls plus the
      // credential's scope, operator-only and tenant gates, judged by the
      // same predicate tools/call and dispatch use), narrowed to core plus the
      // tool packs this credential loaded. If the owner check cannot be read,
      // the owner-only tools are left out of the list; a call still asks dispatch.
      return rpcOk(id, {
        tools: listedToolDefs({
          ...ctx,
          ownerGate: await readOwnerGate(storage.engine(), ctx).catch(() => ({ owner: false, folderRules: true })),
        }, forbidPublic),
      });
    case "tools/call": {
      const params = (req.params ?? {}) as {
        name?: string;
        arguments?: Record<string, unknown>;
      };
      if (typeof params.name !== "string") {
        return rpcError(id, ERR_INVALID_REQUEST, "tools/call: `name` required");
      }
      const wall = ingressRefusal(params.name, ctx, forbidPublic);
      if (wall?.kind === "public_ingress") {
        logToolCallToDb(storage.engine(), {
          tool: params.name,
          ...logIdentity,
          latencyMs: 0,
          ok: false,
          params: null,
          errorMessage: `forbidden_public: tool ${params.name} is not callable from the public ingress`,
        });
        return rpcError(
          id,
          ERR_INVALID_REQUEST,
          `tool ${params.name} is not callable from the public ingress`,
        );
      }
      // Anonymous bridge path: the write tools (FORBIDDEN_MCP_TOOLS_FROM_PUBLIC)
      // require the shared internal token, closing the kill-chain where a
      // compromised sibling on the docker bridge calls `tools/call
      // name=index` to poison the RAG corpus. Read tools are unaffected,
      // so the bridge's `search` calls keep working with no token.
      //
      // An AUTHENTICATED principal (ctx.authInfo present — OAuth/PAT, never
      // the static public bearer nor a bare bridge sibling) is NOT what this
      // wall defends against; such a caller is gated on
      // scope alone. Authorization for these callers rests in dispatch — the
      // per-op scope gate, OPERATOR_ONLY_TOOLS, the token's source scoping,
      // and the public-redaction bit.
      if (wall?.kind === "internal_token") {
        logToolCallToDb(storage.engine(), {
          tool: params.name,
          ...logIdentity,
          latencyMs: 0,
          ok: false,
          params: null,
          errorMessage: `unauthorized_internal: tool ${params.name} requires the internal token`,
        });
        return rpcError(
          id,
          ERR_UNAUTHORIZED,
          `tool ${params.name} requires the internal token`,
        );
      }
      try {
        const startedAt = Date.now();
        const result = await dispatchTool(
          storage,
          { name: params.name, arguments: params.arguments },
          {
            isPublic: ctx.isPublic,
            authInfo: ctx.authInfo,
            signal,
            mcpIngress: true,
            fitAnswer: !ctx.wholeAnswers,
            sourceLinks: true,
            toolCallable: (name, ownerGate) => toolRefusal(name, { ...ctx, ...(ownerGate ? { ownerGate } : {}) }, forbidPublic) === null,
            toolPackKey: packStateKey(ctx),
            ...(notify !== undefined ? { notifyToolListChanged: notify } : {}),
            ...(ctx.issuer !== undefined ? { issuer: ctx.issuer } : {}),
          },
        );
        // Opt-in redacted request log (no-op unless MEMRAIN_LOG_REQUESTS set).
        // Names + counts + coarse size only — never raw param values.
        logToolCall(params.name, ctx.isPublic, params.arguments, !result.isError);
        // DB sink — feeds the admin Request Log page. Fire-and-forget +
        // redacted; never blocks or fails the call. On error results the
        // envelope's message/code is re-extracted so the admin reader's
        // error_message column is populated (scope rejections land here).
        const errMsg = result.isError
          ? extractErrorMessage(result.content?.[0]?.text)
          : undefined;
        logToolCallToDb(storage.engine(), {
          tool: params.name,
          ...logIdentity,
          latencyMs: Date.now() - startedAt,
          ok: !result.isError,
          params: params.arguments,
          ...(errMsg !== undefined ? { errorMessage: errMsg } : {}),
        });
        // Push a redacted event to the admin SSE feed (deferred #2). No-op when
        // no admin browser is connected; never raw params.
        publishToolCallEvent({ tool: params.name, agent: agentName, latencyMs: Date.now() - startedAt, ok: !result.isError });
        return rpcOk(id, result);
      } catch (e) {
        // Defensive: dispatchTool already catches + sanitizes, but if it
        // ever throws, don't echo raw exception text to a public caller.
        return rpcError(id, ERR_INTERNAL, publicSafeErrorMessage(e, ctx.isPublic || ctx.authInfo !== undefined));
      }
    }
    case "ping":
      return rpcOk(id, {});
    default:
      return rpcError(id, ERR_METHOD_NOT_FOUND, `method not found: ${req.method}`);
  }
}

/**
 * Best-effort short failure description from a tool result's error text.
 * The dispatcher serializes either an OperationError envelope
 * (`{error, message?, suggestion?}`) or a sanitized message string.
 */
export function extractErrorMessage(text: string | undefined): string {
  if (!text) return "op_error";
  try {
    const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
    if (typeof parsed.message === "string" && parsed.message.length > 0) {
      return parsed.message;
    }
    if (typeof parsed.error === "string" && parsed.error.length > 0) {
      return parsed.error;
    }
  } catch {
    /* not an envelope — fall through to the raw text */
  }
  return text.slice(0, 300);
}

function rpcOk(
  id: string | number | null,
  result: unknown,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  const err: JsonRpcResponse["error"] = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: "2.0", id, error: err };
}

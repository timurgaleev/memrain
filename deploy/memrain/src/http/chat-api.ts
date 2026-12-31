/**
 * http/chat-api.ts — the admin "Ask" page's API. Dispatched from
 * handleAdminApi after its admin-session, same-origin and cooldown gates.
 *
 *   POST   /admin/api/chat                      one turn, as text/event-stream
 *   GET    /admin/api/chat/models               switch, cap, priced models
 *   GET    /admin/api/chat/threads              the owner's threads
 *   GET    /admin/api/chat/threads/:id          one thread and its messages
 *   DELETE /admin/api/chat/threads/:id          delete a thread outright
 *   POST   /admin/api/chat/messages/:id/save    save an answer as a page
 *
 * The stream sends `trace` events while the answer is prepared, then one
 * `answer`, then `done`; a turn that cannot produce an answer sends `error`
 * (closed code vocabulary) then `done`. A finished answer is stored `error`
 * and marked `ok` (saveable) just before `done` is sent, and only while the
 * stream is open; a client that leaves first, or a process that dies first,
 * leaves it `error`. So `done` always means the answer can be saved. A send the server refuses before any
 * work (bad body, unknown model or thread) is a 400 whose body is that same
 * error/done pair. A thread that is not the caller's is a 404, never a 403.
 *
 * The same routes can serve a member under another prefix (handleChatRoutes),
 * with the member as owner and the member's own grant for saves.
 */
import { answerReadable, chatOwnerAccess, isolatedChatOwner, savedPageReadable, WITHHELD_ANSWER } from "../core/chat/chat-access.ts";
import { runWithIsolation } from "../core/member-isolation.ts";
import { linkReaderOf, sourceLinks } from "../core/connectors/source-link.ts";
import type { Engine } from "../core/engine/interface.ts";
import type { Storage } from "../core/storage.ts";
import type { SearchOptions } from "../core/search/hybrid.ts";
import type { SonnetFn } from "../core/llm/sonnet.ts";
import { RateLimiter } from "../mcp/rate_limit.ts";
import { readBodyWithCap } from "./body_limit.ts";
import { chatConfig } from "../core/chat/config.ts";
import { CHAT_MESSAGE_MAX_CHARS, operatorOwner, runChatTurn, type ChatAnswer, type ChatOwner, type ChatStreamEvent } from "../core/chat/chat-service.ts";
import { ChatError, chatErrorMessage, type ChatErrorCode } from "../core/chat/failures.ts";
import { OperationError } from "../core/operation-error.ts";
import { deleteChatThread, chatThreadsPage, getChatThread, isThreadId, confirmAnswer, OPERATOR_CHAT_OWNER, threadMessages, withdrawAnswer, type ChatCitation } from "../core/chat/store.ts";
import { saveAnswerAsPage, type SaveGrant } from "../core/chat/save.ts";
import { chatShareEnabled, liveShares } from "../core/chat/share.ts";
import { handleShareCreate } from "./share.ts";

export interface ChatApiDeps {
  storage: Storage;
  /** Test seam: a fake model for the turn. */
  chatModel?: SonnetFn;
  /** Test seam: a deterministic query embedder. */
  embedQuery?: SearchOptions["embedQuery"];
  /** Test seam: the per-owner send limiter (default: the process-wide one). */
  sendLimiter?: RateLimiter;
}

const BODY_CAP = 16_384;
const KEEPALIVE_MS = 15_000;
const encoder = new TextEncoder();
/** Sends per owner: a short burst, then one every six seconds. */
const sendLimiter = new RateLimiter({ capacity: 10, refillPerSecond: 1 / 6 });

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const notFound = () => json({ error: "not_found" }, 404);

function frame(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-store",
  Connection: "keep-alive",
  "X-Accel-Buffering": "no",
};

/** A refusal before any work: the error/done pair, with an HTTP status. */
function refusedStream(code: ChatErrorCode, message: string, status: number): Response {
  const body = new Uint8Array([...frame("error", { code, message }), ...frame("done", {})]);
  return new Response(body, { status, headers: SSE_HEADERS });
}

interface SendBody { message: string; threadId?: string; model?: string }

async function parseSend(req: Request): Promise<SendBody | Response> {
  const essence = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (essence !== "application/json") return json({ error: "unsupported_media_type" }, 415);
  const read = await readBodyWithCap(req, BODY_CAP);
  if (!read.ok) return read.response;
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(read.buf));
  } catch {
    return refusedStream("invalid_params", "The body is not JSON.", 400);
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return refusedStream("invalid_params", "Send a JSON object.", 400);
  const b = body as Record<string, unknown>;
  if (typeof b["message"] !== "string") return refusedStream("invalid_params", "`message` must be a string.", 400);
  if (b["thread_id"] !== undefined && b["thread_id"] !== null && typeof b["thread_id"] !== "string") {
    return refusedStream("invalid_params", "`thread_id` must be a string.", 400);
  }
  if (b["model"] !== undefined && b["model"] !== null && typeof b["model"] !== "string") {
    return refusedStream("invalid_params", "`model` must be a string.", 400);
  }
  return {
    message: b["message"],
    ...(typeof b["thread_id"] === "string" ? { threadId: b["thread_id"] } : {}),
    ...(typeof b["model"] === "string" && b["model"] ? { model: b["model"] } : {}),
  };
}

/** The refusals runChatTurn would make before any work, as a 400. */
async function precheck(storage: Storage, owner: ChatOwner, send: SendBody): Promise<Response | null> {
  const message = send.message.trim();
  if (!message || message.length > CHAT_MESSAGE_MAX_CHARS) {
    return refusedStream("invalid_params", `Ask a question of 1 to ${CHAT_MESSAGE_MAX_CHARS} characters.`, 400);
  }
  const cfg = chatConfig();
  if (cfg.enabled && send.model !== undefined && !cfg.models.some((m) => m.id === send.model)) {
    return refusedStream("invalid_params", "That model is not offered for chat.", 400);
  }
  if (send.threadId !== undefined && !(await getChatThread(storage.engine(), owner, send.threadId))) {
    return refusedStream("invalid_params", "That conversation does not exist.", 400);
  }
  return null;
}

/** Each answer's citations with the link to their original where the owner may have it: on the response only, never stored. */
export async function withSourceUrls<T extends { citations: ChatCitation[] }>(engine: Engine, owner: ChatOwner, answers: readonly T[]): Promise<T[]> {
  const slugs = answers.flatMap((a) => a.citations.flatMap((c) => (c.kind === "page" ? c.slug : [])));
  if (slugs.length === 0) return [...answers];
  try {
    const member = owner.key === OPERATOR_CHAT_OWNER ? null : owner.key.slice("member:".length);
    const access = await chatOwnerAccess(engine, owner.key);
    const found = await runWithIsolation(access.isolation, access.folder, async () => sourceLinks(engine, await linkReaderOf(engine, member), slugs));
    // A cited slug is only a name, which any document may carry: the page itself must be in a source this owner reads.
    const links = new Map([...found].filter(([, l]) => access.live && (access.readSources?.includes(l.sourceId) ?? true)));
    return answers.map((a) => ({ ...a, citations: a.citations.map((c) => (c.kind === "page" && links.has(c.slug) ? { ...c, source_url: links.get(c.slug)!.url } : c)) }));
  } catch (e) {
    console.error("[chat] links to the originals left out:", e instanceof Error ? e.message : e);
    return [...answers];
  }
}

function streamTurn(req: Request, deps: ChatApiDeps, owner: ChatOwner, send: SendBody): Response {
  const stop = new AbortController();
  const onRequestAbort = () => stop.abort();
  req.signal.addEventListener("abort", onRequestAbort, { once: true });
  let ping: ReturnType<typeof setInterval> | undefined;
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let answer: ChatAnswer | null = null;
      const write = (bytes: Uint8Array) => {
        if (!open) return;
        try {
          controller.enqueue(bytes);
        } catch {
          open = false;
          stop.abort();
        }
      };
      ping = setInterval(() => write(encoder.encode(": ping\n\n")), KEEPALIVE_MS);
      (ping as unknown as { unref?: () => void }).unref?.();
      // The answer waits for its links; whatever follows it waits for the answer.
      let sent: Promise<void> = Promise.resolve();
      const onEvent = (e: ChatStreamEvent) => {
        if (e.event === "answer") sent = withSourceUrls(deps.storage.engine(), owner, [e.data]).then(([a]) => write(frame("answer", a)));
        else write(frame(e.event, e.data));
      };
      void runChatTurn(
        {
          storage: deps.storage,
          owner,
          signal: stop.signal,
          confirmLater: true,
          ...(deps.chatModel ? { sonnetFn: deps.chatModel, embedFn: null } : {}),
          ...(deps.embedQuery ? { embedQuery: deps.embedQuery } : {}),
        },
        send,
        onEvent,
      )
        .then(async (a) => {
          await sent;
          answer = a;
        })
        .catch(async (e: unknown) => {
          await sent;
          const code: ChatErrorCode = e instanceof ChatError ? e.code : "provider_error";
          if (!(e instanceof ChatError)) console.error("[chat] turn failed:", e instanceof Error ? e.message : e);
          write(frame("error", { code, message: e instanceof ChatError ? e.message : chatErrorMessage(code) }));
        })
        .finally(async () => {
          clearInterval(ping);
          req.signal.removeEventListener("abort", onRequestAbort);
          const a = answer as ChatAnswer | null;
          if (a?.status === "ok" && open && !stop.signal.aborted) {
            const engine = deps.storage.engine();
            const logged = (e: unknown) => console.error("[chat] could not confirm an answer:", e instanceof Error ? e.message : e);
            try {
              await confirmAnswer(engine, a.message_id);
              // The client left while it was confirmed: done will not reach it.
              if (!open || stop.signal.aborted) await withdrawAnswer(engine, a.message_id).catch(logged);
            } catch (e) {
              // Unconfirmed, the answer cannot be saved, so done must not suggest it can.
              logged(e);
              write(frame("error", { code: "db_busy", message: chatErrorMessage("db_busy") }));
            }
          }
          write(frame("done", {}));
          if (open) {
            open = false;
            try {
              controller.close();
            } catch {
              // already closed by the client
            }
          }
        });
    },
    cancel() {
      // The tab closed or the user pressed stop: the turn releases its hold.
      open = false;
      clearInterval(ping);
      stop.abort();
    },
  });
  return new Response(stream, { headers: SSE_HEADERS });
}

export async function handleChatApi(req: Request, url: URL, deps: ChatApiDeps): Promise<Response | null> {
  const p = url.pathname;
  if (p !== "/admin/api/chat" && !p.startsWith("/admin/api/chat/")) return null;
  // The admin panel reads as the brain owner: on a team brain it loses the
  // members' personal sources (core/chat/chat-access.ts).
  const access = await chatOwnerAccess(deps.storage.engine(), OPERATOR_CHAT_OWNER);
  return runWithIsolation(access.isolation, access.folder, () =>
    handleChatRoutes(req, p.slice("/admin/api/chat".length), deps, isolatedChatOwner(operatorOwner(), access)));
}

/**
 * The chat routes below a prefix (`/admin/api/chat`, or a member's) for one
 * owner. `sub` is the path after the prefix. A member's save writes under the
 * member's own grant (`saveGrant`); the operator's under none.
 */
export async function handleChatRoutes(
  req: Request,
  sub: string,
  deps: ChatApiDeps,
  owner: ChatOwner,
  saveGrant?: SaveGrant,
): Promise<Response> {
  const engine = deps.storage.engine();
  const shared = await handleShareCreate(req, new URL(req.url), deps.storage, owner);
  if (shared) return shared;

  if (sub === "") {
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const send = await parseSend(req);
    if (send instanceof Response) return send;
    const refused = await precheck(deps.storage, owner, send);
    if (refused) return refused;
    if (!(deps.sendLimiter ?? sendLimiter).allow(owner.key)) return refusedStream("rate_limited", chatErrorMessage("rate_limited"), 429);
    return streamTurn(req, deps, owner, send);
  }

  if (sub === "/models" && req.method === "GET") {
    const cfg = chatConfig();
    return json({
      enabled: cfg.enabled,
      default: cfg.defaultModel,
      answer_cap_usd: cfg.answerCapUsd,
      models: cfg.models,
      ...(cfg.disabledReason ? { disabled_reason: cfg.disabledReason } : {}),
      ...(cfg.disabledCode ? { disabled_code: cfg.disabledCode } : {}),
    });
  }

  if (sub === "/threads" && req.method === "GET") {
    const q = new URL(req.url).searchParams;
    const limit = Number(q.get("limit") ?? 100);
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) return json({ error: "bad_request", message: "limit must be 1 to 500" }, 400);
    try {
      return json(await chatThreadsPage(engine, owner, {
        limit, cursor: q.get("cursor"), query: (q.get("q") ?? "").trim().slice(0, 200), order: q.get("order") === "created" ? "created" : "updated",
      }));
    } catch (e) {
      if (e instanceof OperationError) return json({ error: "bad_request", message: "The list changed. Load it again." }, 400);
      throw e;
    }
  }

  const thread = /^\/threads\/([^/]+)$/.exec(sub);
  if (thread) {
    // Thread ids are UUIDs, so the raw segment needs no decoding (a stray % would throw).
    const id = thread[1]!;
    if (!isThreadId(id)) return notFound();
    if (req.method === "GET") {
      const t = await getChatThread(engine, owner, id);
      const stored = t ? await threadMessages(engine, owner, id) : null;
      if (!t || !stored) return notFound();
      // On a team brain a stored answer shows only while its owner can still
      // read every row it cites (core/chat/chat-access.ts).
      const messages = [];
      let access: Awaited<ReturnType<typeof chatOwnerAccess>> | undefined;
      for (const m of stored) {
        if (m.role === "assistant" && m.status === "ok") access ??= await chatOwnerAccess(engine, owner.key);
        const readable = m.role !== "assistant" || m.status !== "ok" || await answerReadable(engine, owner.key, m.id, m.citations, access);
        // The trace, the gaps and the saved page's name tell what the answer drew on as well.
        if (!readable) messages.push({ ...m, content: WITHHELD_ANSWER, citations: [], gaps: [], trace: [], saved_slug: null, withheld: true });
        else if (m.saved_slug !== null && !(await savedPageReadable(engine, owner.key, m.saved_slug, access))) messages.push({ ...m, saved_slug: null });
        else messages.push(m);
      }
      const links = chatShareEnabled() ? await liveShares(engine, owner, stored.map((m) => m.id)) : null;
      const shown = await withSourceUrls(engine, owner, messages);
      return json({ thread: t, messages: shown.map((m) => (links?.has(m.id) ? { ...m, shares: links.get(m.id) } : m)) });
    }
    if (req.method === "DELETE") return (await deleteChatThread(engine, owner, id)) ? json({ ok: true }) : notFound();
    return json({ error: "method_not_allowed" }, 405);
  }

  const save = /^\/messages\/(\d{1,15})\/save$/.exec(sub);
  if (save && req.method === "POST") {
    const r = await saveAnswerAsPage(deps.storage, owner, Number(save[1]), saveGrant);
    if (r.ok) return json({ slug: r.slug, ...(r.note !== undefined ? { note: r.note } : {}) });
    return json({ error: r.error, message: r.message }, r.status);
  }

  return notFound();
}

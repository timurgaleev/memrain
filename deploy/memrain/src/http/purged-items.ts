/**
 * The pages the owner purged and lets in again (core/purged-items.ts), for the
 * admin:
 *
 *   GET  <prefix>?offset=   one page, the last purged first
 *   POST <prefix>/allow     {source_id, slug} let one in again
 *
 * Mounted at /admin/api/purged behind the admin gates, for the sources the owner
 * may change (the same scope as set-aside.ts). An item of another scope is
 * `not_found`.
 */
import type { Engine } from "../core/engine/interface.ts";
import { setAsideActor } from "../core/loops/set-aside.ts";
import { runWithIsolation } from "../core/member-isolation.ts";
import { allowAgain, listPurged } from "../core/purged-items.ts";
import { readBodyWithCap } from "./body_limit.ts";

const MAX_BODY = 4096;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** Null when `url` is not under `prefix`. */
export async function handlePurgedItems(req: Request, url: URL, prefix: string, engine: Engine): Promise<Response | null> {
  const p = url.pathname;
  if (p !== prefix && p !== `${prefix}/allow`) return null;
  if (req.method !== (p === prefix ? "GET" : "POST")) return json({ error: "not_found" }, 404);
  const actor = await setAsideActor(engine);
  const scope = actor?.writeScope ?? [];
  // Folder rules hold for the owner in /admin too.
  const asActor = <T>(fn: () => Promise<T>) => runWithIsolation(actor?.access.isolation ?? null, actor?.access.folder ?? null, fn);
  if (p === prefix) {
    const offset = Number(url.searchParams.get("offset") ?? "0");
    if (!Number.isSafeInteger(offset) || offset < 0) return json({ error: "invalid_offset" }, 400);
    return json(await asActor(() => listPurged(engine, scope, offset)));
  }
  const read = await readBodyWithCap(req, MAX_BODY);
  if (!read.ok) return read.response;
  let source: unknown;
  let slug: unknown;
  try {
    ({ source_id: source, slug } = (JSON.parse(new TextDecoder().decode(read.buf)) ?? {}) as { source_id?: unknown; slug?: unknown });
  } catch { /* refused below */ }
  if (typeof source !== "string" || typeof slug !== "string") return json({ error: "invalid_body" }, 400);
  if (!scope.includes(source) || await asActor(() => allowAgain(engine, source, slug)) === 0) return json({ error: "not_found" }, 404);
  return json({ ok: true });
}

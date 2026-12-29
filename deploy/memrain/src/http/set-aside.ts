/**
 * "What Memrain set aside" (core/loops/set-aside.ts), for the admin:
 *
 *   GET  <prefix>?kind=judge|not_needed|done|later&cursor=   one page, most recently closed first (later: the next back first)
 *   POST <prefix>/bring-back                           {id} put one loop back on the list
 *
 * Mounted at /admin/api/loops/set-aside behind the admin gates (the brain
 * owner: the owner's read set without any source someone else holds). No
 * parameter names a person. A loop outside the owner's scope is `not_found`,
 * the same as one that does not exist.
 */
import type { Engine } from "../core/engine/interface.ts";
import { bringBack, isSetAsideKind, listSetAside, setAsideActor } from "../core/loops/set-aside.ts";
import { CLOSED_CURSOR_RE } from "../core/loops/store.ts";
import { readBodyWithCap } from "./body_limit.ts";

const MAX_BODY = 256;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** Null when `url` is not under `prefix`. */
export async function handleSetAside(req: Request, url: URL, prefix: string, engine: Engine): Promise<Response | null> {
  const p = url.pathname;
  if (p !== prefix && p !== `${prefix}/bring-back`) return null;
  const actor = await setAsideActor(engine);
  if (p === prefix) {
    if (req.method !== "GET") return json({ error: "not_found" }, 404);
    const kind = url.searchParams.get("kind") ?? "judge";
    const cursor = url.searchParams.get("cursor");
    if (!isSetAsideKind(kind)) return json({ error: "invalid_kind" }, 400);
    if (cursor !== null && !CLOSED_CURSOR_RE.test(cursor)) return json({ error: "invalid_cursor" }, 400);
    if (actor === null) return json({ items: [], next_cursor: null });
    return json(await listSetAside(engine, actor, kind, { cursor }));
  }
  if (req.method !== "POST") return json({ error: "not_found" }, 404);
  const read = await readBodyWithCap(req, MAX_BODY);
  if (!read.ok) return read.response;
  let id: unknown;
  try {
    id = (JSON.parse(new TextDecoder().decode(read.buf)) as { id?: unknown } | null)?.id;
  } catch {
    id = undefined;
  }
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return json({ error: "invalid_body" }, 400);
  if (actor === null) return json({ error: "not_found" }, 404);
  const r = await bringBack(engine, actor, id);
  if (r === "reopened") return json({ ok: true });
  return json({ error: r }, r === "already_open" ? 409 : 404);
}

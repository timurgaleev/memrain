/**
 * The kinds of pages in Features (core/kinds*.ts), for the brain owner:
 *
 *   GET  /admin/api/kinds           the kinds with their page counts, words that are no kind, and what could be one
 *   POST /admin/api/kinds/preview   {changes} what they would do; writes nothing
 *   POST /admin/api/kinds           {changes, plan_hash} do what that preview showed (asks for the passkey)
 *
 * Counted over what the owner reads, changed in the sources the owner may write
 * (set-aside.ts), both under the folder rules that hold for the owner.
 */
import type { Engine } from "../core/engine/interface.ts";
import { applyKindChanges, planKindChanges, suggestKinds, type KindActor, type KindChange } from "../core/kinds-change.ts";
import { kindsReport } from "../core/kinds-report.ts";
import { setAsideActor } from "../core/loops/set-aside.ts";
import { runWithIsolation } from "../core/member-isolation.ts";
import { OperationError } from "../core/operation-error.ts";
import type { Storage } from "../core/storage.ts";
import { readBodyWithCap } from "./body_limit.ts";

const PATH = "/admin/api/kinds";
const MAX_BODY = 32_768;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** Null when the path is not one of these. */
export async function handleAdminKinds(req: Request, url: URL, storage: Storage): Promise<Response | null> {
  const p = url.pathname;
  if (p !== PATH && p !== `${PATH}/preview`) return null;
  const engine: Engine = storage.engine();
  const owner = await setAsideActor(engine);
  if (!owner) return json({ error: "not_found" }, 404);
  const { access } = owner;
  const actor: KindActor = { sources: owner.writeScope ?? [], remote: access.remote, who: "admin" };
  const asOwner = <T>(fn: () => Promise<T>) => runWithIsolation(access.isolation, access.folder, fn);
  if (req.method === "GET" && p === PATH) {
    return json(await asOwner(async () => ({
      ...await kindsReport(storage, { sourceIds: access.readSources, remote: access.remote, owner: true }), could_be_kinds: await suggestKinds(engine, actor),
    })));
  }
  if (req.method !== "POST") return json({ error: "not_found" }, 404);
  const read = await readBodyWithCap(req, MAX_BODY);
  if (!read.ok) return read.response;
  let body: { changes?: unknown; plan_hash?: unknown } = {};
  try { body = (JSON.parse(new TextDecoder().decode(read.buf)) ?? {}) as typeof body; } catch { /* refused below */ }
  const changes = body.changes as KindChange[];
  if (!Array.isArray(changes) || (p === PATH && typeof body.plan_hash !== "string")) return json({ error: "invalid_body" }, 400);
  try {
    return json(await asOwner(() => (p === PATH ? applyKindChanges(engine, changes, actor, body.plan_hash as string) : planKindChanges(engine, changes, actor))));
  } catch (e) {
    if (e instanceof OperationError) return json({ error: e.code, message: [e.message, e.suggestion].filter(Boolean).join(" ") }, e.code === "version_conflict" ? 409 : 400);
    throw e;
  }
}

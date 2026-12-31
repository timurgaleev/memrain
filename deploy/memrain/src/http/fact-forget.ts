/**
 * Forget a fact in the panel, by the withdrawal of `forget_fact`:
 *
 *   GET  /admin/api/facts/forgettable?ids=1,2   {ids}: which of these facts are in force and can be forgotten
 *   POST /admin/api/facts/:id/forget            {status: "forgotten", copies} | {status: "gone"}
 *
 * The caller has checked the session and the origin. A fact the panel would not show answers 404, as one that does not
 * exist.
 */
import { chatOwnerAccess } from "../core/chat/chat-access.ts";
import { OPERATOR_CHAT_OWNER } from "../core/chat/store.ts";
import type { Engine } from "../core/engine/interface.ts";
import { forgetFact } from "../core/facts-recall.ts";
import { invalidateHotMemoryMeta } from "../core/hot-memory-meta.ts";
import { andMemberLineage, runWithIsolation } from "../core/member-isolation.ts";
import { factSourceEligibleSql } from "../core/quarantine.ts";
import type { Storage } from "../core/storage.ts";
import { logToolCallToDb } from "../mcp/request-log-db.ts";
import { ADMIN_PANEL_AGENT } from "./admin-tool.ts";

/** As many facts as the longest list of them shows. */
const IDS_MAX = 200;
const IDS = /^\d{1,15}(?:,\d{1,15})*$/;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

/** Whether `rest`, a path after /admin/api/facts, is one of these two. */
export const isForgetPath = (rest: string): boolean => /^\/(?:forgettable|[^/]+\/forget)$/.test(rest);

/** Those of `ids` the owner reads in the panel, each with its source. */
async function readableFacts(engine: Engine, ids: readonly number[], inForce: boolean): Promise<Array<{ id: number; source_id: string }>> {
  const access = await chatOwnerAccess(engine, OPERATOR_CHAT_OWNER);
  return runWithIsolation(access.isolation, access.folder, async () => {
    const r = await engine.query<{ id: string; source_id: string }>(
      // scope: upstream the sources the owner reads in the panel
      `SELECT f.id::text AS id, f.source_id FROM entity_facts f
        WHERE f.id = ANY($1::bigint[]) AND f.dimension IS NULL${inForce ? " AND f.forgotten_at IS NULL" : ""}
          AND ($2::text[] IS NULL OR f.source_id = ANY($2::text[]))
          AND ${factSourceEligibleSql("f")}${andMemberLineage("fact", "f.id")}
        ORDER BY f.id`,
      [[...ids], access.readSources ?? null],
    );
    return r.rows.map((f) => ({ id: Number(f.id), source_id: f.source_id }));
  });
}

type ForgetOutcome = { status: "forgotten"; copies: number } | { status: "gone" };

/** Null: no such fact. `copies`: how many other copies of the same claim went with it. */
async function forget(storage: Storage, id: number): Promise<ForgetOutcome | null> {
  const [fact] = await readableFacts(storage.engine(), [id], false);
  if (!fact) return null;
  const r = await forgetFact(storage, id, { reason: "forgotten in the panel" }, [fact.source_id]);
  if (!r.found) return null;
  // One replaced or merged while the panel was open is not in force itself: its live copies go, and it is not learned again.
  if (!r.forgotten && !r.withdrawn) return { status: "gone" };
  invalidateHotMemoryMeta();
  return { status: "forgotten", copies: r.withdrawn_duplicates };
}

export async function handleFactForget(req: Request, url: URL, rest: string, storage: Storage): Promise<Response> {
  const act = /^\/([^/]+)\/forget$/.exec(rest);
  if (!act) {
    if (req.method !== "GET") return json({ error: "method_not_allowed" }, 405);
    const ids = url.searchParams.get("ids") ?? "";
    const list = IDS.test(ids) ? ids.split(",").map(Number) : [];
    if (list.length === 0 || list.length > IDS_MAX) return json({ error: "invalid_params", message: `\`ids\` is 1 to ${IDS_MAX} fact ids with a comma between them.` }, 400);
    return json({ ids: (await readableFacts(storage.engine(), list, true)).map((f) => f.id) });
  }
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const started = Date.now();
  const r = /^[1-9]\d{0,14}$/.test(act[1]!) ? await forget(storage, Number(act[1])) : null;
  logToolCallToDb(storage.engine(), { tool: "forget_fact", agentName: ADMIN_PANEL_AGENT, latencyMs: Date.now() - started, ok: r !== null, params: {}, force: true, ...(r === null ? { errorMessage: "not_found" } : {}) });
  return r === null ? json({ error: "not_found", message: "There is no such fact among those you can forget." }, 404) : json(r);
}

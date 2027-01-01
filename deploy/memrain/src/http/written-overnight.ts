/**
 * http/written-overnight.ts — "Written overnight": what the background runs wrote in the last week (core/learning/learned.ts),
 * and the owner's keep or undo of one item, for /admin (admin-approvals.ts).
 *
 *   GET   {items, total, ...}   at most 15, newest first; never the questions, which have lists of their own
 *   POST  {action: keep | undo, id, version?}   {results: [{outcome, detail?}]}; `version` is target.version of the list,
 *         without which the undo of a page the night wrote is refused
 *
 * An item outside the owner's sources is one that does not exist.
 */
import type { FolderAccess } from "../core/folder-access.ts";
import { CHANGE_KINDS, LEARNED_DEFAULT_LIMIT, learnedStands } from "../core/learning/learned.ts";
import { runWithIsolation, withIsolationScope, type MemberIsolation } from "../core/member-isolation.ts";
import type { Storage } from "../core/storage.ts";
import { callLearned } from "../mcp/dispatch.ts";
import { readBodyWithCap } from "./body_limit.ts";

export interface NightReader {
  isolation: MemberIsolation | null;
  folder: FolderAccess | null;
  /** The owner's sources; undefined when nobody else is here. */
  sources: string[] | undefined;
  /** Written beside each answer. */
  principal: string;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function writtenOvernight(req: Request, storage: Storage, who: NightReader): Promise<Response> {
  const read = <T>(fn: () => Promise<T>) => runWithIsolation(who.isolation, who.folder, fn);
  if (req.method === "GET") {
    const r = await read(() => callLearned(storage, { kinds: CHANGE_KINDS, limit: LEARNED_DEFAULT_LIMIT }, who.sources, who.principal));
    const body = JSON.parse(r.content[0]!.text) as { counts: Record<string, number> };
    return json({ ...body, total: Object.values(body.counts).reduce((n, c) => n + c, 0) });
  }
  const sent = await readBodyWithCap(req, 1024);
  if (!sent.ok) return sent.response;
  let answer: { action?: unknown; id?: unknown; version?: unknown } | null;
  try {
    answer = JSON.parse(new TextDecoder().decode(sent.buf)) as typeof answer;
  } catch {
    answer = null;
  }
  const id = Number(answer?.id);
  if ((answer?.action !== "keep" && answer?.action !== "undo") || !Number.isSafeInteger(id) || id < 1) return json({ error: "action must be keep or undo, with an id" }, 400);
  if (!(await read(() => learnedStands(storage.engine(), id, who.sources, CHANGE_KINDS, false)))) return json({ ok: true, results: [{ id, outcome: "not_found" }] });
  // Carried out as from the owner's app, under no reader's isolation: whose the item is was asked above.
  const r = await withIsolationScope(() => callLearned(storage, { action: answer.action, ids: [id], versions: { [id]: answer.version } }, who.sources, who.principal));
  return json(JSON.parse(r.content[0]!.text));
}

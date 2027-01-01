/**
 * The Predictions page (core/synthesis/predictions.ts), for the admin:
 *
 *   GET  <prefix>?state=answer|open|resolved|undated&q=&cursor=   one page
 *   GET  <prefix>/summary       how many of each, how often they were right, and the last run that judged again
 *   POST <prefix>/resolve       {id, revision: of the prediction as it was shown, quality: correct | incorrect | partial | unresolvable}
 *   POST <prefix>/dates         {plan?}: the deadlines the sentences name; it saves only with the `plan` of what it showed
 *   POST <prefix>/judge-again   {max_usd?}: the count and the most it can cost; with `max_usd`, the maximum the person agreed to, it starts
 *
 * Mounted at /admin/api/predictions. A prediction the owner may not see is
 * `not_found`. One on a page is answered as the tool takes_resolve does it, on
 * the page. Judging again costs money.
 */
import type { Storage } from "../core/storage.ts";
import { judgeAgain, judgeAgainRun, planJudgeAgain } from "../core/synthesis/take-judge-again.ts";
import {
  findDeadlines, listPredictions, ownPrediction, parsePredictionCursor, predictionSummary, PREDICTION_STATES, type PredictionState,
} from "../core/synthesis/predictions.ts";
import { runWithIsolation } from "../core/member-isolation.ts";
import { resolveTake } from "../core/synthesis/takes-canon.ts";
import { takeRevisionSql } from "../core/synthesis/takes-owner.ts";
import { parseTakesFence, type TakeQuality } from "../core/synthesis/takes-fence.ts";
import { actorFor, type Actor } from "../core/telegram/actions.ts";
import { dispatchTool } from "../mcp/dispatch.ts";
import { readBody } from "./digest-routes.ts";

const MAX_QUERY = 200;
const QUALITIES: readonly TakeQuality[] = ["correct", "incorrect", "partial", "unresolvable"];
const ROUTES: Record<string, "GET" | "POST"> = { "": "GET", "/summary": "GET", "/resolve": "POST", "/dates": "POST", "/judge-again": "POST" };
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const notFound = () => json({ error: "not_found" }, 404);
const changed = () => json({ error: "changed", message: "This prediction was changed meanwhile. Reload the page." }, 409);

/** Null when `url` is not under `prefix`. */
export async function handlePredictions(
  req: Request, url: URL, prefix: string, storage: Storage, judge: typeof judgeAgain = judgeAgain,
): Promise<Response | null> {
  if (url.pathname !== prefix && !url.pathname.startsWith(`${prefix}/`)) return null;
  const route = url.pathname.slice(prefix.length);
  if (!Object.hasOwn(ROUTES, route) || req.method !== ROUTES[route]) return notFound();
  const engine = storage.engine();
  if (route === "/judge-again") return judgeRoute(req, storage, judge);
  const actor = await actorFor(engine, null);
  if (actor === null) return notFound();
  if (route === "") {
    const state = url.searchParams.get("state");
    const q = url.searchParams.get("q") ?? "";
    const cursor = url.searchParams.get("cursor") || null;
    if (!(PREDICTION_STATES as readonly (string | null)[]).includes(state)) return json({ error: "invalid_state" }, 400);
    if (q.length > MAX_QUERY) return json({ error: "invalid_query" }, 400);
    if (cursor !== null && parsePredictionCursor(cursor) === null) return json({ error: "invalid_cursor" }, 400);
    return json(await listPredictions(engine, actor, state as PredictionState, { q, cursor }));
  }
  if (route === "/summary") return json({ ...await predictionSummary(engine, actor), paid: true, judge_again: judgeAgainRun() });
  const body = await readBody(req);
  if (body === null) return json({ error: "invalid_body" }, 400);
  if (route === "/dates") {
    if (body.plan !== undefined && typeof body.plan !== "string") return json({ error: "invalid_body" }, 400);
    const found = await findDeadlines(engine, actor, body.plan);
    return found === null ? json({ error: "changed", message: "The predictions changed meanwhile, so nothing was saved. Look again." }, 409) : json(found);
  }
  const { id, revision, quality } = body;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || typeof revision !== "string" || !QUALITIES.includes(quality as TakeQuality)) {
    return json({ error: "invalid_body" }, 400);
  }
  return resolve(storage, actor, { id, revision, quality: quality as TakeQuality });
}

async function resolve(storage: Storage, actor: Actor, asked: { id: number; revision: string; quality: TakeQuality }): Promise<Response> {
  const engine = storage.engine();
  const own = await ownPrediction(engine, actor, asked.id);
  if (own === null) return notFound();
  if (own.revision !== asked.revision) return changed();
  const now = async () => (await engine.query<{ resolved_quality: string | null; revision: string }>(
    // scope: upstream the prediction the actor was just shown to hold
    `SELECT t.resolved_quality, ${takeRevisionSql("t")} AS revision FROM synth_takes t WHERE t.take_key = $1`, [own.take_key])).rows[0];
  const saved = (revision: string | undefined) => json({ state: "resolved", quality: asked.quality, revision });
  if (own.page === null) {
    const { resolved } = await runWithIsolation(actor.access.isolation, actor.access.folder, () =>
      resolveTake(engine, own.take_key, { quality: asked.quality, resolvedBy: actor.recipient }, {
        ...(actor.writeScope === undefined ? {} : { sourceIds: [...actor.writeScope] }), excludeDiary: actor.access.remote, expectedRevision: asked.revision,
      }));
    return resolved ? saved((await now())?.revision) : changed();
  }
  const { slug, row, body, version } = own.page;
  // The row number alone could by now name another sentence.
  if (parseTakesFence(body).takes.find((t) => t.rowNum === row)?.claim !== own.claim) return changed();
  const r = await dispatchTool(storage, {
    name: "takes_resolve", arguments: { slug, row_num: row, expected_version: version, quality: asked.quality },
  }, {});
  const after = await now();
  if (r.isError !== true && after?.resolved_quality === asked.quality) return saved(after.revision);
  const text = r.content.map((c) => ("text" in c ? c.text : "")).join("");
  if (text.includes("version_conflict")) return changed();
  // The row is a more trusted writer's (core/fence-guard.ts): the answer went to the owner's Approvals instead.
  if (r.isError !== true) return json({ state: "waiting", quality: asked.quality });
  console.error("[predictions] an answer was not saved:", text.slice(0, 300));
  return json({ error: "not_saved", message: "The answer could not be written on the page. Open the page and change it there." }, 409);
}

async function judgeRoute(req: Request, storage: Storage, judge: typeof judgeAgain): Promise<Response> {
  const body = await readBody(req);
  if (body === null) return json({ error: "invalid_body" }, 400);
  const agreed = body.max_usd;
  if (agreed !== undefined && (typeof agreed !== "number" || !Number.isFinite(agreed) || agreed <= 0)) return json({ error: "invalid_body" }, 400);
  const plan = await planJudgeAgain(storage.engine());
  if (agreed === undefined) return json(plan);
  if (plan.max_usd === null) return json({ error: "no_price", message: "The chosen model has no known price, so this cannot run." }, 409);
  if (plan.max_usd > agreed) return json({ error: "price_changed", message: "More predictions are waiting now, so the price is higher.", ...plan }, 409);
  const run = await judge(storage.engine(), { takes: plan.takes, maxUsd: agreed });
  if (run === "busy") return json({ error: "busy", message: "This is already running." }, 409);
  // A run takes minutes: the page reads how it goes in the summary.
  void run.done.catch((e: unknown) => console.error("[predictions] judging again failed:", e instanceof Error ? e.message : e));
  return json({ started: true });
}

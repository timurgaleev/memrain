/**
 * The `loops_sweep`, `loops_reply_judge` and `loops_extract` job handlers behind the
 * scheduler's gate (MEMRAIN_DAEMONS, pauses, the daemon's enabled switch, and
 * for the paid judge the daemon's wallet). One run works on the one source
 * the scheduler queued it for.
 */
import type { Engine } from "../engine/interface.ts";
import { registerDaemonHandler } from "../daemons/scheduler.ts";
import { DEFAULT_DAEMON_SOURCE } from "../daemons/registry.ts";
import type { LlmFn } from "../llm/haiku.ts";
import type { SonnetFn } from "../llm/sonnet.ts";
import { LOOPS_EXTRACT_DAEMON, LOOPS_REPLY_JUDGE_DAEMON, LOOPS_SWEEP_DAEMON, replyJudgeEnabled } from "./daemon.ts";
import { extractLoops, loopsExtractEnabled } from "./extract.ts";
import { judgeReplyLoops } from "./reply-judge.ts";
import { sweepLoops } from "./store.ts";

/** Accept the `loops_sweep` kind in this process; serve calls this at boot. */
export function registerLoopsSweepDaemon(engine: Engine, opts: { env?: NodeJS.ProcessEnv; now?: () => Date } = {}): void {
  registerDaemonHandler(engine, LOOPS_SWEEP_DAEMON, async (payload) => {
    const sourceId = typeof payload.sourceId === "string" ? payload.sourceId : DEFAULT_DAEMON_SOURCE;
    return { ...await sweepLoops(engine, sourceId, opts.now ? opts.now() : new Date()) };
  }, opts.env ? { env: opts.env } : {});
}

/** Accept the `loops_reply_judge` kind in this process; serve calls this at boot. Judges nothing while MEMRAIN_LOOPS_REPLY_JUDGE is off. */
export function registerLoopsReplyJudgeDaemon(engine: Engine, opts: { env?: NodeJS.ProcessEnv; llmFn?: LlmFn } = {}): void {
  registerDaemonHandler(engine, LOOPS_REPLY_JUDGE_DAEMON, async (payload) => {
    if (!replyJudgeEnabled(opts.env ?? process.env)) return { skipped: "feature_off" };
    const sourceId = typeof payload.sourceId === "string" ? payload.sourceId : DEFAULT_DAEMON_SOURCE;
    return { ...await judgeReplyLoops(engine, sourceId, opts.llmFn ? { llmFn: opts.llmFn } : {}) };
  }, opts.env ? { env: opts.env } : {});
}

/** Accept the `loops_extract` kind in this process; serve calls this at boot. Reads nothing while MEMRAIN_LOOPS_EXTRACT is off. */
export function registerLoopsExtractDaemon(engine: Engine, opts: { env?: NodeJS.ProcessEnv; llmFn?: LlmFn; sonnetFn?: SonnetFn } = {}): void {
  registerDaemonHandler(engine, LOOPS_EXTRACT_DAEMON, async (payload) => {
    if (!loopsExtractEnabled(opts.env ?? process.env)) return { skipped: "feature_off" };
    const sourceId = typeof payload.sourceId === "string" ? payload.sourceId : DEFAULT_DAEMON_SOURCE;
    return { ...await extractLoops(engine, sourceId, { ...(opts.llmFn ? { llmFn: opts.llmFn } : {}), ...(opts.sonnetFn ? { sonnetFn: opts.sonnetFn } : {}), ...(opts.env ? { env: opts.env } : {}) }) };
  }, opts.env ? { env: opts.env } : {});
}

/**
 * Public channel history windows that people's own Slack accounts read, kept
 * per brain (its engine) so another person of the same workspace in the same
 * channel reads the window from here instead of from Slack (the workspace's
 * request budget is shared, provider.ts).
 *
 * What a reader may get from here is bounded by what Slack last confirmed for
 * her: the channel was public and she was in it when her own conversation
 * list was taken (`listedAt`). So only a window read after that list is used,
 * and only its messages posted up to that moment are copied; anything newer
 * waits for her next run, after a fresh list. A window with an older message
 * edited since is not used: she reads it with her own token. Only top-level
 * messages are shared: thread replies are always read with her own token. A
 * channel that any reader's list shows private or archived is closed: its windows are dropped and none is kept or
 * served for it until the TTL passes.
 *
 * Bounded by entries and by an estimate of their size in bytes
 * (MEMRAIN_SLACK_SHARED_WINDOW_BYTES, 64 MB by default), least recently used
 * first out. In memory only: one app container per brain.
 */
import type { Engine } from "../../engine/interface.ts";
import type { SlackApiMessage } from "./api.ts";

export const SHARED_WINDOW_TTL_MS = 15 * 60_000;
export const SHARED_WINDOW_DEFAULT_BYTES = 64 * 1024 * 1024;
const MAX_WINDOWS = 5000;
const MAX_WINDOW_MESSAGES = 2000;
const MAX_CLOSED = 10_000;

interface Window {
  at: number;
  messages: SlackApiMessage[];
  bytes: number;
}

class Store {
  private readonly windows = new Map<string, Window>();
  private readonly closed = new Map<string, number>();
  private bytes = 0;

  constructor(private readonly budget: number) {}

  /** The messages of a window read after `listedAt`, up to `listedAt`; null when there is none to use. */
  get(channelKey: string, windowKey: string, listedAt: number, now: number): SlackApiMessage[] | null {
    if (this.isClosed(channelKey, now)) return null;
    const key = `${channelKey}:${windowKey}`;
    const w = this.windows.get(key);
    if (w === undefined) return null;
    if (now - w.at >= SHARED_WINDOW_TTL_MS) {
      this.drop(key);
      return null;
    }
    if (w.at < listedAt) return null;
    const upTo = listedAt / 1000;
    const listed = w.messages.filter((m) => Number(m.ts) <= upTo);
    // Edited after her list: Slack had not shown her that yet. Left out, it would be missing for good once its day is past the lookback.
    if (listed.some((m) => m.edited?.ts !== undefined && Number(m.edited.ts) > upTo)) return null;
    // Most recently used goes last, so eviction takes the oldest use first.
    this.windows.delete(key);
    this.windows.set(key, w);
    // Posted after her list: it waits for her next run.
    return listed;
  }

  put(channelKey: string, windowKey: string, messages: SlackApiMessage[], now: number): void {
    if (this.isClosed(channelKey, now) || messages.length > MAX_WINDOW_MESSAGES) return;
    const key = `${channelKey}:${windowKey}`;
    const bytes = sizeOf(messages);
    if (bytes > this.budget) return;
    this.drop(key);
    while (this.windows.size > 0 && (this.bytes + bytes > this.budget || this.windows.size >= MAX_WINDOWS)) {
      this.drop(this.windows.keys().next().value!);
    }
    this.windows.set(key, { at: now, messages, bytes });
    this.bytes += bytes;
  }

  /** A reader's list showed the channel private or archived: nobody gets a window of it for a while. */
  close(channelKey: string, now: number): void {
    if (this.closed.size >= MAX_CLOSED) {
      for (const [k, at] of this.closed) if (now - at >= SHARED_WINDOW_TTL_MS) this.closed.delete(k);
      if (this.closed.size >= MAX_CLOSED) this.closed.delete(this.closed.keys().next().value!);
    }
    this.closed.set(channelKey, now);
    for (const key of [...this.windows.keys()]) if (key.startsWith(`${channelKey}:`)) this.drop(key);
  }

  size(): { windows: number; bytes: number } {
    return { windows: this.windows.size, bytes: this.bytes };
  }

  /** Whether a reader's list showed the channel private or archived within the TTL. */
  isClosed(channelKey: string, now: number): boolean {
    const at = this.closed.get(channelKey);
    if (at === undefined) return false;
    if (now - at < SHARED_WINDOW_TTL_MS) return true;
    this.closed.delete(channelKey);
    return false;
  }

  private drop(key: string): void {
    const w = this.windows.get(key);
    if (w === undefined) return;
    this.windows.delete(key);
    this.bytes -= w.bytes;
  }
}

/**
 * The heap a window takes, from its JSON length: three bytes a character
 * matched the measured heap of 100 windows of 300 messages (about 29 MB) where
 * two undercounted it by a third.
 */
function sizeOf(messages: readonly SlackApiMessage[]): number {
  return JSON.stringify(messages).length * 3;
}

const stores = new WeakMap<Engine, { store: Store; generation: number }>();
let generation = 0;

function budgetOf(env: NodeJS.ProcessEnv): number {
  const raw = (env["MEMRAIN_SLACK_SHARED_WINDOW_BYTES"] ?? "").trim();
  const n = Number(raw);
  // 0 turns sharing off.
  return raw !== "" && Number.isInteger(n) && n >= 0 ? n : SHARED_WINDOW_DEFAULT_BYTES;
}

/** The brain's store, made on first use with the budget its environment names. */
export function sharedWindowsOf(engine: Engine, env: NodeJS.ProcessEnv = process.env): Store {
  const held = stores.get(engine);
  if (held !== undefined && held.generation === generation) return held.store;
  const store = new Store(budgetOf(env));
  stores.set(engine, { store, generation });
  return store;
}

/** Test-only: every brain's store starts empty on next use. */
export function _resetSharedWindowsForTesting(): void {
  generation++;
}

/**
 * Request pacing shared by every client of one provider account: a minimum gap
 * between requests and, for providers that meter by the day (Fireflies counts
 * requests per API key and resets at 00:00 UTC), a daily request quota.
 *
 * A client made per run would forget the quota between runs, so callers get
 * one limiter per account from `limiterFor`, which keeps it for the process
 * until it has been idle an hour with nothing to remember (idleFor).
 * The count is a courtesy, not the enforcement: after a restart it starts at
 * zero, and the provider's own refusal is still handled by the client as a
 * rate limit.
 */

export interface ProviderLimiterOptions {
  /** Minimum gap between two requests, in ms. */
  minSpacingMs: number;
  /** Requests allowed per UTC day; omit for no daily quota. */
  dailyQuota?: number;
  /**
   * Longest a caller waits behind a hold; past it the caller is refused and
   * its run ends, instead of parking a worker until the provider's window
   * resets (GitHub's hour). Unset, a caller waits the hold out.
   */
  maxHoldWaitMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DAY_MS = 86_400_000;
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class ProviderLimiter {
  private readonly minSpacingMs: number;
  private readonly dailyQuota: number | null;
  private readonly maxHoldWaitMs: number | null;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private nextAllowedAt = 0;
  /** Nobody sends before this: the provider asked one caller to wait (hold). */
  private holdUntil = 0;
  private day = -1;
  private used = 0;
  private lastUsedAt: number;
  /** Callers inside acquire() right now. */
  private waiting = 0;

  constructor(opts: ProviderLimiterOptions) {
    if (!Number.isFinite(opts.minSpacingMs) || opts.minSpacingMs < 0) throw new Error("minSpacingMs must be >= 0");
    if (opts.dailyQuota !== undefined && (!Number.isInteger(opts.dailyQuota) || opts.dailyQuota < 1)) {
      throw new Error("dailyQuota must be a positive integer");
    }
    this.minSpacingMs = opts.minSpacingMs;
    this.dailyQuota = opts.dailyQuota ?? null;
    this.maxHoldWaitMs = opts.maxHoldWaitMs ?? null;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? realSleep;
    this.lastUsedAt = this.now();
  }

  /**
   * Wait for this request's slot. Returns null when it may go, or why it may
   * not (the daily quota is spent), safe to print.
   */
  async acquire(): Promise<string | null> {
    this.lastUsedAt = this.now();
    this.waiting++;
    try {
      return await this.take();
    } finally {
      this.waiting--;
      this.lastUsedAt = this.now();
    }
  }

  private async take(): Promise<string | null> {
    const held = this.holdRefusal();
    if (held !== null) return held;
    if (this.dailyQuota !== null) {
      const day = Math.floor(this.now() / DAY_MS);
      if (day !== this.day) {
        this.day = day;
        this.used = 0;
      }
      if (this.used >= this.dailyQuota) {
        return `daily request quota of ${this.dailyQuota} reached; it resets at 00:00 UTC`;
      }
      this.used++;
    }
    // Reserve the slot before waiting, so two callers in flight queue behind
    // each other instead of both waiting the same gap.
    let at = this.reserve(this.now());
    const wait = at - this.now();
    if (wait > 0) await this.sleep(wait);
    // A hold that landed while this caller waited moves it behind the hold, into a slot of its own there.
    while (this.holdUntil > at) {
      const longer = this.holdRefusal();
      if (longer !== null) return longer;
      const next = this.reserve(this.holdUntil);
      const extra = next - at;
      at = next;
      await this.sleep(extra);
    }
    return null;
  }

  /** Why a caller may not wait out the current hold, or null when it may. */
  private holdRefusal(): string | null {
    const left = this.holdUntil - this.now();
    if (this.maxHoldWaitMs === null || left <= this.maxHoldWaitMs) return null;
    return `the provider asked every request of this credential to wait ${Math.ceil(left / 1000)}s; the next run goes on`;
  }

  private reserve(from: number): number {
    const at = Math.max(from, this.nextAllowedAt);
    this.nextAllowedAt = at + this.minSpacingMs;
    return at;
  }

  /** Hold every caller back for `ms` from now: the provider asked one of them to wait (429, Retry-After). */
  hold(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.lastUsedAt = this.now();
    this.holdUntil = Math.max(this.holdUntil, this.now() + ms);
    this.nextAllowedAt = Math.max(this.nextAllowedAt, this.holdUntil);
  }

  /**
   * Whether forgetting this limiter loses nothing: unused for `idleMs`, no
   * caller waiting, no provider wait still running, and no request of today
   * counted against a daily quota.
   */
  idleFor(idleMs: number): boolean {
    const t = this.now();
    if (this.waiting > 0 || this.holdUntil > t || this.nextAllowedAt > t) return false;
    if (this.dailyQuota !== null && this.used > 0 && this.day === Math.floor(t / DAY_MS)) return false;
    return t - this.lastUsedAt >= idleMs;
  }
}

const LIMITERS = new Map<string, ProviderLimiter>();
/** A limiter unused this long is forgotten; 200 people's rotated keys and tokens would otherwise pile up for months. */
const IDLE_MS = 3_600_000;
const SWEEP_EVERY_MS = 60_000;
let lastSweep = 0;

function sweepIdle(at: number): void {
  if (at - lastSweep < SWEEP_EVERY_MS) return;
  lastSweep = at;
  for (const [key, limiter] of LIMITERS) if (limiter.idleFor(IDLE_MS)) LIMITERS.delete(key);
}

/** The process-wide limiter for `key` (provider plus account), made on first use. */
export function limiterFor(key: string, opts: ProviderLimiterOptions): ProviderLimiter {
  sweepIdle((opts.now ?? Date.now)());
  let limiter = LIMITERS.get(key);
  if (limiter === undefined) {
    limiter = new ProviderLimiter(opts);
    LIMITERS.set(key, limiter);
  }
  return limiter;
}

/** Test-only: forget every limiter. */
export function _resetLimitersForTesting(): void {
  LIMITERS.clear();
  lastSweep = 0;
}

/** How many limiters the process keeps (the health of the idle sweep). */
export function limiterCount(): number {
  return LIMITERS.size;
}

/** Test-only: the keys of the limiters the process keeps. */
export function limiterKeys(): string[] {
  return [...LIMITERS.keys()];
}

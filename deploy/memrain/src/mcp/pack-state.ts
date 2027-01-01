/**
 * Which tool packs and single tools each credential has loaded (mcp/packs.ts).
 *
 * The /mcp transport is stateless, so the state is keyed by the credential,
 * never by the OAuth client: people on one shared connector each keep their
 * own packs. A PAT is `pat:<id>`, an OAuth session its refresh family, a token
 * without a family its own stored hash, and the static operator bearer
 * `operator`. Anything else (the public bearer, a bridge caller without the
 * internal token, a caller no token resolved) has no key and is shown the
 * core tools only.
 *
 * In-process only: a restart, 24 h without a request, or the key cap drops a
 * credential's packs; its listing returns to core and every call still works.
 */
import type { AuthInfo } from "../core/auth-info.ts";
import { CORE_TOOLS, isToolPackName, LISTING_BUDGET_BYTES, listedNames, listingBytes, type PackName, type ToolPackName } from "./packs.ts";

export const PACK_STATE_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
export const PACK_STATE_MAX_KEYS = 10_000;

interface Entry {
  /** Loaded pack names and single tool names, least recently loaded first. No tool has a pack's name. */
  loaded: string[];
  touchedAt: number;
}

/** Map insertion order is the LRU order: a touched key is re-inserted at the end. */
const store = new Map<string, Entry>();

/** The pack-state key for one /mcp caller, or null when it gets core only. */
export function packStateKey(ctx: { isPublic: boolean; internalAuthOk?: boolean | undefined; authInfo?: AuthInfo | undefined }): string | null {
  const p = ctx.authInfo?.principal;
  if (p) return `${p.kind}:${p.id}`;
  if (ctx.authInfo === undefined && !ctx.isPublic && ctx.internalAuthOk !== false) return "operator";
  return null;
}

function live(key: string, now: number): Entry | undefined {
  const e = store.get(key);
  if (!e) return undefined;
  if (now - e.touchedAt > PACK_STATE_IDLE_TTL_MS) {
    store.delete(key);
    return undefined;
  }
  return e;
}

/** The packs and single tools `key` has loaded, oldest first; a read counts as activity. */
export function loadedItems(key: string | null, now = Date.now()): string[] {
  if (key === null) return [];
  const e = live(key, now);
  if (!e) return [];
  e.touchedAt = now;
  store.delete(key);
  store.set(key, e);
  return [...e.loaded];
}

/** The packs among them. */
export function loadedPacks(key: string | null, now = Date.now()): ToolPackName[] {
  return loadedItems(key, now).filter(isToolPackName);
}

/** Any /mcp request counts as activity, so a credential that only calls tools keeps its packs. */
export function touchPackState(key: string | null, now = Date.now()): void {
  if (key !== null) loadedItems(key, now);
}

export interface LoadResult {
  /** False only when the pack alone does not fit the budget beside core. */
  loaded: boolean;
  /** Packs and single tools dropped to make room, oldest first. */
  evicted: string[];
  /** Every pack loaded after this call, oldest first. */
  packs: ToolPackName[];
}

/**
 * `items` become the most recently loaded, and the oldest others are evicted
 * until core plus everything loaded fits the budget (measured on the full
 * definitions, so no grant can make a listing heavier than it allows).
 */
function loadItems(key: string, items: readonly string[], now: number, budget: number, start: ReadonlySet<string>): LoadResult {
  const loaded = [...loadedItems(key, now).filter((x) => !items.includes(x)), ...items];
  const evicted: string[] = [];
  while (listingBytes(listedNames(loaded, start)) > budget) evicted.push(loaded.shift()!);
  store.delete(key);
  store.set(key, { loaded, touchedAt: now });
  while (store.size > PACK_STATE_MAX_KEYS) store.delete(store.keys().next().value!);
  return { loaded: true, evicted, packs: loaded.filter(isToolPackName) };
}

/** Load a whole pack for `key`, which starts with the tools in `start`. */
export function loadPack(key: string, pack: PackName, now = Date.now(), budget = LISTING_BUDGET_BYTES, start = CORE_TOOLS): LoadResult {
  if (listingBytes(listedNames([pack], start)) > budget) return { loaded: false, evicted: [], packs: loadedPacks(key, now) };
  return loadItems(key, [pack], now, budget, start);
}

/** Load single tools for `key`; one that is listed already (from the start, or in a loaded pack) takes no room. */
export function loadTools(key: string, names: readonly string[], now = Date.now(), budget = LISTING_BUDGET_BYTES, start = CORE_TOOLS): { added: string[]; evicted: string[] } {
  const shown = listedNames(loadedItems(key, now), start);
  const fresh = names.filter((n) => !shown.has(n));
  if (fresh.length === 0) return { added: [], evicted: [] };
  const { evicted } = loadItems(key, fresh, now, budget, start);
  return { added: fresh.filter((n) => !evicted.includes(n)), evicted: evicted.filter((n) => !fresh.includes(n)) };
}

/** Test seam: forget every credential's packs (what a restart does). */
export function __resetPackStateForTests(): void {
  store.clear();
}

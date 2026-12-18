/**
 * Which tool packs each credential has loaded (mcp/packs.ts).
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
import { LISTING_BUDGET_BYTES, listedNames, listingBytes, type ToolPackName } from "./packs.ts";

export const PACK_STATE_IDLE_TTL_MS = 24 * 60 * 60 * 1000;
export const PACK_STATE_MAX_KEYS = 10_000;

interface Entry {
  /** Loaded packs, least recently loaded first. */
  packs: ToolPackName[];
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

/** The packs `key` has loaded, oldest first; a read counts as activity. */
export function loadedPacks(key: string | null, now = Date.now()): ToolPackName[] {
  if (key === null) return [];
  const e = live(key, now);
  if (!e) return [];
  e.touchedAt = now;
  store.delete(key);
  store.set(key, e);
  return [...e.packs];
}

/** Any /mcp request counts as activity, so a credential that only calls tools keeps its packs. */
export function touchPackState(key: string | null, now = Date.now()): void {
  if (key !== null) loadedPacks(key, now);
}

export interface LoadResult {
  /** False only when the pack alone does not fit the budget beside core. */
  loaded: boolean;
  /** Packs dropped to make room, oldest first. */
  evicted: ToolPackName[];
  /** Every pack loaded after this call, oldest first. */
  packs: ToolPackName[];
}

/**
 * Load `pack` for `key`: it becomes the most recently loaded, and the oldest
 * other packs are evicted until core plus every loaded pack fits
 * LISTING_BUDGET_BYTES (measured on the full definitions, so no grant can
 * make a listing heavier than the budget allows).
 */
export function loadPack(key: string, pack: ToolPackName, now = Date.now()): LoadResult {
  if (listingBytes(listedNames([pack])) > LISTING_BUDGET_BYTES) {
    return { loaded: false, evicted: [], packs: loadedPacks(key, now) };
  }
  const packs = loadedPacks(key, now).filter((p) => p !== pack);
  packs.push(pack);
  const evicted: ToolPackName[] = [];
  while (listingBytes(listedNames(packs)) > LISTING_BUDGET_BYTES) evicted.push(packs.shift()!);
  store.delete(key);
  store.set(key, { packs, touchedAt: now });
  while (store.size > PACK_STATE_MAX_KEYS) store.delete(store.keys().next().value!);
  return { loaded: true, evicted, packs: [...packs] };
}

/** Test seam: forget every credential's packs (what a restart does). */
export function __resetPackStateForTests(): void {
  store.clear();
}

// The Rules page's pure helpers: how a source's read flags read and what a
// flag change does to who reads it. No DOM, so the root test runner can load it.

import { errorSentence, sentence } from "./error-text.ts";
import { ApiError } from "./passkey-fetch.ts";

/** A short id from a name: lowercase letters, digits and dashes; empty when that leaves no valid id. */
export function idFromName(name: string): string {
  // Letters with marks lose the marks (é is e), so a name in most Latin scripts still gives a readable id.
  const id = name.toLowerCase().normalize("NFKD").replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63).replace(/-+$/, "");
  return /^[a-z0-9][a-z0-9-]{1,62}$/.test(id) ? id : "";
}

/** Creates under a free short id made from the name. The list may miss a taken one: the server says so, and the next is tried. */
export async function withFreeId<T>(name: string, kind: string, taken: Iterable<string>, create: (id: string) => Promise<T>): Promise<T> {
  const used = new Set(taken);
  const base = idFromName(name) || kind;
  for (let n = 1, left = 5; ; n += 1) {
    const id = n === 1 ? base : `${base.slice(0, 62 - String(n).length)}-${n}`;
    if (used.has(id)) continue;
    try {
      return await create(id);
    } catch (e) {
      if (left === 0 || !(e instanceof ApiError && e.code === "exists")) throw e;
      left -= 1;
    }
  }
}

export interface SharingSource {
  id: string;
  kind: string;
  federated: boolean;
  archived: boolean;
  owner_only: boolean;
  /** Holds an address book, which only the owner ever reads: owner-only cannot be turned off. */
  always_owner_only?: boolean;
  holders: string[];
}

export type SourceFlag = "owner_only" | "federated";

/** One live credential a source flag change would open or close the source to. */
export interface ReaderRef { kind: "token" | "client" | "enrollment" | "bearer"; id: string; name: string }

/** GET /admin/api/sources/:id/readers: who would start or stop reading the source. */
export interface ReaderChange {
  source_id?: string;
  known: boolean;
  unchanged: boolean;
  gain: ReaderRef[];
  lose: ReaderRef[];
  /** Names this preview when saving: the server refuses the save once it no longer holds. */
  fingerprint: string;
}

/** A flag change's effect on who reads the source, in plain lines. */
export function readerChangeText(c: Pick<ReaderChange, "known" | "unchanged" | "gain" | "lose">): string[] {
  if (c.unchanged) return ["It is already set this way; nothing changes."];
  if (!c.known) return ["Memrain could not work out who reads it; look at it again on Who can read what after saving."];
  const names = (xs: ReaderRef[]) => xs.map((x) => x.name).join(", ");
  const lines = [
    ...(c.gain.length > 0 ? [`Starts reading it: ${names(c.gain)}.`] : []),
    ...(c.lose.length > 0 ? [`Stops reading it: ${names(c.lose)}.`] : []),
  ];
  return lines.length > 0 ? lines : ["No key or app starts or stops reading it."];
}

export interface SharingView {
  sources: SharingSource[];
}

/** The server's own words for a refusal when it gave any, else its code as a sentence. */
export function accessErrorText(e: unknown): string {
  // These two keep the panel's own words even when the server sends a message.
  if (e instanceof ApiError && (e.code === "reauth_required" || e.code === "cooldown")) return sentence(e.code);
  return errorSentence(e);
}

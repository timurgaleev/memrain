// The Access page's pure helpers: how a source's read flags read and what a
// flag change does to who reads it. No DOM, so the root test runner can load it.

import { ApiError } from "./passkey-fetch.ts";

export interface SharingSource {
  id: string;
  kind: string;
  federated: boolean;
  archived: boolean;
  owner_only: boolean;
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
}

/** A flag change's effect on who reads the source, in plain lines. */
export function readerChangeText(c: Pick<ReaderChange, "known" | "unchanged" | "gain" | "lose">): string[] {
  if (c.unchanged) return ["It is already set this way; nothing changes."];
  if (!c.known) return ["Who reads it could not be worked out on this database; check Credentials after saving."];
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

export function accessErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === "reauth_required") return "Confirm with your passkey to make this change.";
    if (e.code === "cooldown") return "A passkey added in the last 24 hours cannot change access yet.";
    const message = e.body["message"];
    return typeof message === "string" && message !== "" ? message : e.code;
  }
  if (e instanceof Error) return e.message;
  return String(e);
}

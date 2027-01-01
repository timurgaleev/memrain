import { fmtInt } from "./format.ts";

/** Where calls of one app or key came from (core/request-callers.ts). `on`: whether this server keeps it at all. */
export interface CallerAddresses {
  on: boolean;
  addresses: CallerAddress[];
  /** More addresses than one answer holds. */
  more: boolean;
}
export interface CallerAddress { address: string | null; kind: string; apps: string[]; calls: number; failed: number; first_at: string; last_at: string }

const NEAR: Record<string, string> = { private: "on your own network", tailscale: "over Tailscale", this_computer: "the server itself" };

/** One address in plain words; `kind` is null for a call from before addresses were kept. */
export function callerPlace(address: string | null, kind: string | null | undefined): string {
  if (!kind) return "Not recorded";
  if (kind === "hidden") return "Not shown";
  if (address === null) return "Not certain";
  return NEAR[kind] ? `${address} (${NEAR[kind]})` : address;
}

export const callsText = (calls: number, failed: number): string =>
  `${fmtInt(calls)} ${calls === 1 ? "call" : "calls"}${failed > 0 ? `, ${fmtInt(failed)} failed` : ""}`;

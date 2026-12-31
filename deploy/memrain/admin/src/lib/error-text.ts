// Any failure as one sentence a person can act on. The server sends either a
// sentence of its own or a bare code; a code never reaches the screen alone.
// Kept free of DOM and React so the root test runner can load it.

import { ApiError } from "./passkey-fetch.ts";

const CODES: Record<string, string> = {
  unauthorized: "Your sign-in has ended. Sign in again.",
  forbidden: "You are not allowed to do this.",
  not_found: "This no longer exists. Reload the page.",
  conflict: "Someone changed this since the page loaded. Reload the page and try again.",
  grant_conflict: "Someone changed this since the page loaded. Reload the page and try again.",
  reauth_required: "Confirm with your passkey to make this change.",
  cooldown: "A passkey added in the last 24 hours cannot change access yet. Use an older passkey, or wait.",
  rate_limited: "Too many tries. Wait a minute and try again.",
  cancelled: "Cancelled. Nothing was changed.",
  passkey_failed: "The passkey was not accepted. Try again.",
  ceremony_failed: "Your device could not complete the passkey step. Try again, or use another device.",
  unsupported: "This browser cannot use passkeys here. Use Safari or Chrome.",
  passkey_unconfigured: "Passkey sign-in is not set up on this server yet.",
};

/** A bare code or status line as a sentence; a message that already is one stays as written. */
export function sentence(text: string): string {
  const key = text.toLowerCase();
  if (Object.hasOwn(CODES, key)) return CODES[key]!;
  if (/^(HTTP |http_)5\d\d$/.test(text)) return "Memrain is not answering right now. Try again in a moment.";
  if (/^(HTTP |http_)\d+$/.test(text) || /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/.test(text)) {
    return `This did not work (${text.replaceAll("_", " ")}). Try again, or ask the person who runs the server.`;
  }
  return text;
}

/** Why a message could not be sent, as part of a sentence: "http_404" reads "the other side answered with error 404". */
export function sendError(code: string): string {
  const http = /^http_(\d{3})$/.exec(code);
  return http ? `the other side answered with error ${http[1]}` : code.replaceAll("_", " ");
}

export function errorSentence(e: unknown): string {
  // fetch() rejects with a TypeError when no answer came at all.
  if (e instanceof TypeError) return "Memrain could not be reached. Check your connection and try again.";
  // An answer that is no JSON: something between the browser and Memrain sent a web page of its own.
  if (e instanceof SyntaxError) return "Memrain gave an answer this page cannot read. Reload the page.";
  const said = e instanceof ApiError ? e.body["message"] : undefined;
  if (typeof said === "string" && said !== "") return said;
  // A cancelled passkey prompt carries its code beside a message for developers.
  const code = e instanceof Error && "code" in e ? e.code : undefined;
  if (typeof code === "string") return sentence(code);
  return sentence(e instanceof Error ? e.message : String(e));
}

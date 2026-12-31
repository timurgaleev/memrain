// A file from the server, saved by the browser. Read whole before it is saved, so an answer that broke off is an
// error on the page and never a file that looks complete.
// shortcut: the file passes through the browser as a Blob, move to a one-time download link when a space outgrows about 1 GB.
import { errorSentence } from "./error-text.ts";
import { ApiError, jsonBody } from "./passkey-fetch.ts";
import { errorCodeOf } from "./passkey.ts";
import { wholeZip } from "./whole-zip.ts";

/** The file a route sends; a refusal throws with the server's words. */
async function fetchFile(path: string): Promise<Blob> {
  const res = await fetch(path, { method: "POST", credentials: "same-origin" });
  if (!res.ok) {
    const body = await jsonBody(res);
    throw new ApiError(errorCodeOf(res.status, body), res.status, body);
  }
  return res.blob();
}

function saveFile(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  // Safari reads the address after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

const BROKE_OFF = "The download stopped before it was complete, so nothing was saved. Try again.";

/** Downloads the pages as one ZIP. Resolves to why nothing was saved, or null. */
export async function downloadPages(path: string): Promise<string | null> {
  try {
    const blob = await fetchFile(path);
    if (!(await wholeZip(blob))) return BROKE_OFF;
    saveFile(blob, `memrain-pages-${new Date().toISOString().slice(0, 10)}.zip`);
    return null;
  } catch (e) {
    return e instanceof ApiError ? errorSentence(e) : BROKE_OFF;
  }
}

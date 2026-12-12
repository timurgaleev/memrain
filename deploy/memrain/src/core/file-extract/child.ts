/**
 * The extraction child started by isolate.ts: reads one request on stdin,
 * loads the parser its format needs, writes READY, converts the file in this
 * process, writes the result as JSON and exits. Unexpected errors go to
 * stderr, which the parent logs.
 */
import { extractInProcess, loadExtractorFor } from "../file-extract.ts";
import { decodeRequest, READY } from "./isolate.ts";

let ready = false;
async function signalReady(): Promise<void> {
  if (ready) return;
  ready = true;
  await Bun.write(Bun.stdout, new Uint8Array([READY]));
}

async function main(): Promise<never> {
  let result;
  try {
    const { filename, limits, bytes } = decodeRequest(await Bun.stdin.bytes());
    await loadExtractorFor(bytes);
    // From here on the parent holds this process to its memory cap.
    await signalReady();
    result = await extractInProcess(bytes, filename, limits);
  } catch (e) {
    console.error("extraction child failed:", e instanceof Error ? e.message : e);
    result = { ok: false, code: "corrupt", reason: "the file could not be read" } as const;
  }
  await signalReady();
  await Bun.write(Bun.stdout, JSON.stringify(result));
  // pdf.js may leave timers behind; the answer is written, so stop here.
  process.exit(0);
}

void main();

/**
 * Runs one document extraction in a child Bun process, so an untrusted file
 * that stalls pdf.js or swells the heap costs a killed child, not a blocked
 * event loop or an out-of-memory server.
 *
 * The parent sends the file and the limits on the child's stdin. The child
 * loads the parser the format needs, writes READY on stdout, extracts, and
 * writes one JSON result after it. The parent kills the child (SIGKILL) when
 * the wall clock passes `timeoutMs`, when the child's resident memory grows
 * more than `maxMemoryMb` past what it held at READY (polled from /proc on
 * Linux, `ps` on macOS), or when it writes more than the character cap can
 * explain. Memory is measured from READY because loading pdf.js the first
 * time, before Bun's transpiler cache holds it, briefly takes far more than
 * parsing any one file. The child's environment holds only PATH, HOME and
 * TMPDIR, so none of the server's secrets passed as environment variables
 * reach the process that parses the file.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { ExtractLimits } from "./budget.ts";
import type { ExtractResult } from "../file-extract.ts";

export const CHILD_ENTRY = fileURLToPath(new URL("./child.ts", import.meta.url));

/** The byte the child writes once its code is loaded, before it reads the file. */
export const READY = 0x06;

/** How often the child's resident memory is read. */
const MEMORY_POLL_MS = process.platform === "linux" ? 100 : 200;
/** Stderr kept from a child for the server log; the rest is drained unread. */
const STDERR_KEEP_BYTES = 4096;
/** Room for the result's JSON around the text itself. */
const RESULT_OVERHEAD_BYTES = 64 * 1024;

interface Request {
  filename: string;
  limits: ExtractLimits;
  bytes: Uint8Array;
}

/** `[u32 header length][JSON header][file bytes]`. */
export function encodeRequest(req: Request): Uint8Array {
  const header = new TextEncoder().encode(JSON.stringify({ filename: req.filename, limits: req.limits }));
  const out = new Uint8Array(4 + header.length + req.bytes.length);
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, 4);
  out.set(req.bytes, 4 + header.length);
  return out;
}

export function decodeRequest(frame: Uint8Array): Request {
  if (frame.length < 4) throw new Error("short request");
  const headerLength = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0);
  if (4 + headerLength > frame.length) throw new Error("request header past the end");
  const header = JSON.parse(new TextDecoder().decode(frame.subarray(4, 4 + headerLength))) as Omit<Request, "bytes">;
  return { filename: header.filename, limits: header.limits, bytes: frame.subarray(4 + headerLength) };
}

function failure(code: "timeout" | "oversize" | "corrupt", reason: string): ExtractResult {
  return { ok: false, code, reason };
}

/** HOME is kept for Bun's transpiler cache; without it every child would re-transpile pdf.js. */
function childEnv(): Record<string, string> {
  const env: Record<string, string> = { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" };
  for (const key of ["HOME", "TMPDIR"] as const) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}

/** The process's resident set in bytes, or null when it cannot be read here. */
async function residentBytes(pid: number): Promise<number | null> {
  try {
    if (process.platform === "linux") {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      const kb = /^VmRSS:\s+(\d+)\s+kB/m.exec(status)?.[1];
      return kb === undefined ? null : Number(kb) * 1024;
    }
    if (process.platform === "darwin") {
      const ps = Bun.spawn(["/bin/ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore", env: {} });
      const kb = Number((await new Response(ps.stdout).text()).trim());
      await ps.exited;
      return Number.isFinite(kb) && kb > 0 ? kb * 1024 : null;
    }
  } catch {
    // The child has already exited, or /proc is not mounted.
  }
  return null;
}

/**
 * Once started, polls the process's resident memory and calls `over` when it
 * grows more than `growthBytes` past the first reading. Returns a stop function.
 */
function watchMemory(pid: number, growthBytes: number, over: () => void): { start: () => void; stop: () => void } {
  let timer: ReturnType<typeof setInterval> | undefined;
  let limit: number | null = null;
  let busy = false;
  const poll = () => {
    if (busy) return;
    busy = true;
    void residentBytes(pid).then((rss) => {
      busy = false;
      if (rss === null) return;
      if (limit === null) limit = rss + growthBytes;
      else if (rss > limit) over();
    });
  };
  return {
    start: () => {
      if (timer) return;
      poll();
      timer = setInterval(poll, MEMORY_POLL_MS);
    },
    stop: () => clearInterval(timer),
  };
}

/**
 * Reads a stream to the end, keeping at most `keep` bytes; `onChunk` sees
 * every chunk and `overflow` fires once past the cap.
 */
async function readCapped(
  stream: ReadableStream<Uint8Array>,
  keep: number,
  hooks: { onChunk?: (chunk: Uint8Array) => void; overflow?: () => void } = {},
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let overflowed = false;
  for await (const chunk of stream) {
    hooks.onChunk?.(chunk);
    const room = keep - kept;
    if (room > 0) {
      const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(piece);
      kept += piece.length;
    }
    if (chunk.length > room && !overflowed) {
      overflowed = true;
      hooks.overflow?.();
    }
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function isResult(v: unknown): v is ExtractResult {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  if (r.ok === true) return typeof r.text === "string" && typeof r.format === "string" && typeof r.parts === "number" && typeof r.truncated === "boolean";
  return r.ok === false && typeof r.code === "string" && typeof r.reason === "string";
}

function parseResult(out: Uint8Array): ExtractResult | null {
  if (out[0] !== READY) return null;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(out.subarray(1)));
    return isResult(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function spawnChild(entry: string, request: Uint8Array) {
  return Bun.spawn([process.execPath, "--smol", entry], { stdin: request, stdout: "pipe", stderr: "pipe", env: childEnv() });
}

/**
 * Extract `bytes` in a child process. Never throws: a child that is killed,
 * crashes or answers nonsense comes back as `{ ok: false }`; anything it wrote
 * to stderr goes to this process's log, never into the result. `entry` is the
 * child script, replaceable only so tests can supervise a misbehaving child.
 */
export async function runIsolated(bytes: Uint8Array, filename: string, limits: ExtractLimits, entry: string = CHILD_ENTRY): Promise<ExtractResult> {
  if (!existsSync(entry)) {
    console.error(`[memrain] file-extract: the extraction child ${entry} is missing from this build`);
    return failure("corrupt", "document extraction is unavailable");
  }
  // The child's own deadline falls a little before the hard kill, so a file
  // that is merely slow is reported by the child rather than cut off.
  const childLimits = { ...limits, timeoutMs: Math.max(1, Math.floor(limits.timeoutMs * 0.9)) };
  let proc: ReturnType<typeof spawnChild>;
  try {
    proc = spawnChild(entry, encodeRequest({ filename, limits: childLimits, bytes }));
  } catch (e) {
    console.error("[memrain] file-extract: could not start the extraction child:", e instanceof Error ? e.message : e);
    return failure("corrupt", "document extraction is unavailable");
  }

  let killed: "timeout" | "memory" | "output" | null = null;
  const kill = (why: NonNullable<typeof killed>) => {
    if (killed) return;
    killed = why;
    proc.kill("SIGKILL");
  };
  const timer = setTimeout(kill, limits.timeoutMs, "timeout");
  const memory = watchMemory(proc.pid, limits.maxMemoryMb * 1024 * 1024, () => kill("memory"));
  try {
    const [out, err] = await Promise.all([
      readCapped(proc.stdout, 1 + limits.maxChars * 6 + RESULT_OVERHEAD_BYTES, { onChunk: memory.start, overflow: () => kill("output") }),
      readCapped(proc.stderr, STDERR_KEEP_BYTES),
    ]);
    const exitCode = await proc.exited;
    const log = new TextDecoder().decode(err).trim();
    if (log) console.error(`[memrain] file-extract: ${log}`);
    if (killed === "timeout") return failure("timeout", `extraction ran past ${limits.timeoutMs} ms`);
    if (killed === "memory") return failure("oversize", `reading the file needed more than ${limits.maxMemoryMb} MiB of memory`);
    const result = killed === null && exitCode === 0 ? parseResult(out) : null;
    if (result) return result;
    console.error(`[memrain] file-extract: the extraction child ended without a result (exit ${exitCode}${proc.signalCode ? `, ${proc.signalCode}` : ""}${killed ? `, killed for ${killed}` : ""})`);
    return failure("corrupt", "the file could not be read");
  } finally {
    clearTimeout(timer);
    memory.stop();
  }
}

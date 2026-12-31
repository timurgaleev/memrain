/**
 * `memrain folder push`: a folder on the customer's machine, sent to a hosted
 * brain that cannot see that disk. Runs where the folder is: walks it with the
 * same rules as a folder source, extracts text locally (folder-files.ts), and
 * sends each new or changed file's text to the brain's authenticated
 * `POST /ingest` as `text/markdown` at the file's slug. The server treats it
 * like any capture: the token's write source, its slug-prefix fence, the
 * secret scan, and page_put through the MCP dispatch (quarantine and write gate
 * included).
 *
 * A local state file (`~/.memrain/folder-push/<source>-<hash>.json`, mode 0600)
 * remembers each file's size, mtime and SHA-256, so a repeat run reads only
 * files whose stat changed and sends only files whose bytes changed. The
 * folder itself is only read.
 *
 * The page body starts with one provenance line naming the file and its mtime.
 * That also keeps a file edited back to an earlier version from colliding
 * with the earlier capture: /ingest folds identical bodies into one job.
 *
 * Not propagated: deletions. /ingest only writes, so a file removed locally
 * is reported (`gone`, with its slug) and dropped from the state; its page
 * stays until someone deletes it.
 *
 * An accepted text is not on its page yet: a job writes it. The next run asks
 * the brain what became of it (`x-memrain-check`, no text travels). It asks
 * the same about a file held back because its page was edited, which is sent
 * again only once that no longer holds, and about one whose page may hold less
 * than can be read now: its limit was raised, or an earlier version sent it
 * and did not say whether it was cut. A brain that does not answer the
 * question is sent the held and the raised ones and left alone about the rest.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { importedTextHash, withCutNote } from "./cut-text.ts";
import { capsRaised, cutNote, cutTextRefusal, extractLimitsFromEnv, isEditedPageRefusal, refusalIsStale } from "./file-extract.ts";
import {
  extractFailureIsFinal,
  fileText,
  FolderRootUnavailable,
  sha256Hex,
  slugWithSuffix,
  trimChars,
  walkFolder,
  type FolderEntry,
  type FolderRules,
} from "./folder-files.ts";

interface PushedFile {
  slug: string;
  size: number;
  mtime_ms: number;
  /** What the brain last accepted for this file; null when nothing was. */
  sha256: string | null;
  status: "sent" | "failed";
  code?: string;
  reason?: string;
  /** A failure the same bytes would meet again: not retried until the file changes. */
  final?: boolean;
  /** Whether only the first part of the text was sent. Missing on a file sent before this was kept. */
  cut?: boolean;
  /** The brain's hash of the text it accepted last, until it says that the text is on the page. */
  unconfirmed?: string;
}

interface PushState {
  version: 1;
  files: Record<string, PushedFile>;
}

export interface FolderPushOptions {
  /** The /ingest endpoint (transcripts/push.ts pushEndpoint). */
  endpoint: string;
  token: string;
  root: string;
  sourceId: string;
  rules: FolderRules;
  statePath: string;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export interface FolderPushResult {
  source_id: string;
  root: string;
  scanned: number;
  sent: number;
  unchanged: number;
  failed: number;
  failed_unchanged: number;
  gone: Array<{ path: string; slug: string }>;
  failures: Array<{ path: string; code: string; reason: string }>;
  /** Why the run stopped early (the token refused, the brain unreachable); null when it finished. */
  stopped: string | null;
}

const MAX_SLUG_LEN = 256;
const MAX_429_RETRIES = 3;
const SAVE_EVERY = 25;
const FAILURE_SAMPLE = 20;

/** The default state file for a folder pushed to one brain. */
export function defaultPushStatePath(sourceId: string, url: string, root: string, home: string = homedir()): string {
  const key = createHash("sha256").update(`${url}\n${root}`).digest("hex").slice(0, 12);
  return join(home, ".memrain", "folder-push", `${sourceId}-${key}.json`);
}

function asciiSegment(name: string): string {
  const out = trimChars(name.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^a-z0-9]+/g, "-"), "-");
  return out === "" ? "x" : out;
}

/**
 * The slug a pushed file lands at: `folders/<source>/<path>`, in ASCII because
 * it travels in an HTTP header (accents are dropped, other scripts fall away).
 * A slug another file of the state already has, or one too long, carries a
 * hash of the path; the state keeps each file's slug, so it never changes.
 */
export function pushSlug(sourceId: string, rel: string, taken: (slug: string) => boolean): string {
  const base = `folders/${sourceId}/${rel.split("/").map(asciiSegment).join("/")}`;
  if (base.length <= MAX_SLUG_LEN && !taken(base)) return base;
  return slugWithSuffix(base, createHash("sha256").update(rel, "utf8").digest("hex").slice(0, 8));
}

export function loadPushState(path: string): PushState {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return { version: 1, files: {} };
  }
  const parsed = JSON.parse(raw) as Partial<PushState>;
  if (parsed.version !== 1 || parsed.files === null || typeof parsed.files !== "object") {
    throw new Error(`${path} is not a folder push state file; move it aside to start over`);
  }
  return { version: 1, files: parsed.files };
}

function savePushState(path: string, state: PushState): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, path);
}

function provenanceLine(entry: FolderEntry): string {
  return `> Source file: \`${entry.rel.replace(/`/g, "'")}\` (modified ${new Date(entry.mtimeMs).toISOString()})`;
}

type Stop = { kind: "stop"; reason: string };
type SendOutcome = { kind: "sent"; hash: string | null } | { kind: "refused"; code: string; reason: string; nothingNew: boolean } | Stop;

/** What the brain says about the page of a file and the text it was sent last. */
interface PageState {
  kind: "page";
  /** Null when nobody noted whether the page holds the whole file. */
  storedInPart: boolean | null;
  edited: boolean;
  /** The importedTextHash of the text the page got last. */
  hash: string | null;
  sent: "waiting" | "stored" | "refused";
  code: string;
  reason: string;
}

/** `sent`: the hash of the text to ask about. Null: this brain does not know the question. */
async function askAbout(opts: FolderPushOptions, slug: string, sent = "1"): Promise<PageState | Stop | null> {
  const r = await post(opts, { "x-memrain-slug": slug, "x-memrain-check": sent }, "");
  if (r.kind === "stop") return r;
  const p = r.payload;
  if (r.status !== 200 || typeof p.edited !== "boolean") return null;
  return {
    kind: "page",
    storedInPart: typeof p.stored_in_part === "boolean" ? p.stored_in_part : null,
    edited: p.edited,
    hash: typeof p.text_hash === "string" ? p.text_hash : null,
    sent: p.sent === "waiting" || p.sent === "refused" ? p.sent : "stored",
    code: r.code,
    reason: r.reason,
  };
}

/** `again`: the page got these bytes before, so the brain writes only what it does not have. */
async function send(opts: FolderPushOptions, slug: string, entry: FolderEntry, body: string, truncated: boolean, again: boolean): Promise<SendOutcome> {
  const r = await post(opts, {
    "x-memrain-slug": slug,
    "x-memrain-source-uri": `folder:${opts.sourceId}/${encodeURIComponent(entry.rel)}`.slice(0, 1024),
    "x-memrain-truncated": truncated ? "1" : "0",
    "x-memrain-again": again ? "1" : "0",
  }, body);
  if (r.kind === "stop") return r;
  return r.status === 202 ? { kind: "sent", hash: typeof r.payload.content_hash === "string" ? r.payload.content_hash : null } : { kind: "refused", code: r.code, reason: r.reason, nothingNew: r.payload.nothing_new === true };
}

type Answer = { kind: "answer"; status: number; payload: Record<string, unknown>; code: string; reason: string };

async function post(opts: FolderPushOptions, headers: Record<string, string>, body: string): Promise<Answer | Stop> {
  const fetchFn = opts.fetchFn ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetchFn(opts.endpoint, {
        method: "POST",
        headers: {
          "authorization": `Bearer ${opts.token}`,
          "content-type": "text/markdown; charset=utf-8",
          ...headers,
        },
        body,
        // A redirect would carry the bearer to wherever it points.
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
      });
    } catch (e) {
      return { kind: "stop", reason: `cannot reach ${opts.endpoint}: ${e instanceof Error ? e.message : String(e)}` };
    }
    let payload: Record<string, unknown> = {};
    try {
      payload = (await res.json()) as Record<string, unknown>;
    } catch {
      // A proxy's HTML error page: the status says enough.
    }
    const code = typeof payload.error === "string" ? payload.error : `http_${res.status}`;
    const reason = typeof payload.message === "string" ? payload.message : `HTTP ${res.status}`;
    if (res.status === 429 && attempt < MAX_429_RETRIES) {
      const wait = Number(res.headers.get("retry-after"));
      await sleep((Number.isFinite(wait) && wait > 0 ? wait : 10) * 1000);
      continue;
    }
    if (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500) {
      return { kind: "stop", reason: `${code}: ${reason}` };
    }
    return { kind: "answer", status: res.status, payload, code, reason };
  }
}

export async function pushFolder(opts: FolderPushOptions): Promise<FolderPushResult> {
  const result: FolderPushResult = {
    source_id: opts.sourceId, root: opts.root, scanned: 0, sent: 0, unchanged: 0, failed: 0, failed_unchanged: 0,
    gone: [], failures: [], stopped: null,
  };
  const walk = await walkFolder(opts.root, opts.rules);
  const state = loadPushState(opts.statePath);
  if (walk.entries.length === 0 && Object.keys(state.files).length > 0) {
    throw new FolderRootUnavailable(opts.root, "empty; an unmounted share or drive looks like this, so nothing was changed");
  }
  const taken = new Set(Object.values(state.files).map(f => f.slug));
  const maxBytes = extractLimitsFromEnv().maxBytes;
  /** Until the brain shows that it does not know the question. */
  let answers = true;
  let unsaved = 0;
  const record = (rel: string, file: PushedFile) => {
    state.files[rel] = file;
    if (++unsaved >= SAVE_EVERY) {
      savePushState(opts.statePath, state);
      unsaved = 0;
    }
  };
  const fail = (rel: string, code: string, reason: string, file: Omit<PushedFile, "status" | "code" | "reason">) => {
    result.failed++;
    if (result.failures.length < FAILURE_SAMPLE) result.failures.push({ path: rel, code, reason });
    record(rel, { ...file, status: "failed", code, reason });
  };
  /** A file whose page has all that can be read of it. */
  const stored = (entry: FolderEntry, slug: string, sha256: string | null, cut: boolean) => {
    result.unchanged++;
    record(entry.rel, { slug, size: entry.size, mtime_ms: entry.mtimeMs, sha256, status: "sent", cut, ...(cut ? { reason: cutNote() } : {}) });
  };
  // A cut file is refused for this machine's limit, not the server's.
  const refusal = (code: string, reason: string, cut: boolean | undefined) =>
    cut && code === "page_shrink_refused" && !isEditedPageRefusal(reason) ? cutTextRefusal() : reason;

  try {
    for (const entry of walk.entries) {
      result.scanned++;
      const prev = state.files[entry.rel];
      const sameStat = prev !== undefined && prev.size === entry.size && prev.mtime_ms === entry.mtimeMs;
      const held = prev?.status === "failed" && prev.code === "page_shrink_refused" && isEditedPageRefusal(prev.reason);
      // Its text was cut under lower caps, or nobody knows whether it was.
      const maybePart = prev?.status === "sent" && (prev.cut === undefined || capsRaised(prev.reason));
      let page: PageState | null = null;
      if (answers && prev && (held || prev.unconfirmed || (sameStat && maybePart))) {
        const answer = await askAbout(opts, prev.slug, prev.unconfirmed);
        if (answer?.kind === "stop") {
          result.stopped = answer.reason;
          break;
        }
        page = answer;
        answers = page !== null;
      }
      /** The text sent last is not on the page yet, or nobody can tell. */
      const behind = prev?.unconfirmed !== undefined && (page === null || page.sent === "waiting");
      if (page && prev && (sameStat || held)) {
        if (held && page.edited) {
          result.failed_unchanged++;
          continue;
        }
        if (prev.unconfirmed && page.sent === "waiting") {
          result.unchanged++;
          continue;
        }
        if (prev.unconfirmed && page.sent === "refused") {
          if (prev.status === "sent") {
            // A held file is asked about by its page from now on, any other until somebody lets its job run again.
            const { unconfirmed, ...file } = prev;
            fail(entry.rel, page.code, refusal(page.code, page.reason, prev.cut), { ...file, final: true, ...(isEditedPageRefusal(page.reason) ? {} : { unconfirmed }) });
            continue;
          }
          if (!refusalIsStale(prev.code, prev.reason)) {
            result.failed_unchanged++;
            continue;
          }
        } else if (!held && (!maybePart || page.storedInPart === false)) {
          stored(entry, prev.slug, prev.sha256, prev.cut === true);
          continue;
        }
      }
      const readAgain = maybePart && (page !== null || capsRaised(prev?.reason));
      if (sameStat && prev.status === "sent" && !readAgain) {
        result.unchanged++;
        continue;
      }
      if (sameStat && prev.status === "failed" && prev.final && !refusalIsStale(prev.code, prev.reason)) {
        result.failed_unchanged++;
        continue;
      }
      let slug = prev?.slug;
      if (slug === undefined) {
        slug = pushSlug(opts.sourceId, entry.rel, s => taken.has(s));
        taken.add(slug);
      }
      const seen = { slug, size: entry.size, mtime_ms: entry.mtimeMs, sha256: prev?.sha256 ?? null };
      if (entry.size > maxBytes) {
        fail(entry.rel, "oversize", `the file is ${entry.size} bytes, over the ${maxBytes}-byte extraction cap`, { ...seen, final: true });
        continue;
      }
      let bytes: Uint8Array;
      try {
        bytes = await readFile(entry.abs);
      } catch (e) {
        fail(entry.rel, "read_failed", `the file could not be read (${(e as NodeJS.ErrnoException).code ?? "error"})`, { ...seen, final: false });
        continue;
      }
      const sha256 = sha256Hex(bytes);
      if (prev?.status === "sent" && prev.sha256 === sha256 && !readAgain) {
        record(entry.rel, { ...prev, size: entry.size, mtime_ms: entry.mtimeMs });
        result.unchanged++;
        continue;
      }
      const text = await fileText(bytes, basename(entry.rel));
      if (!text.ok) {
        fail(entry.rel, text.code, text.reason, { ...seen, final: extractFailureIsFinal(text.code) });
        continue;
      }
      const cut = text.truncated === true;
      const got = `${provenanceLine(entry)}\n\n${cut ? withCutNote(text.text) : text.text}`;
      const sameBytes = readAgain && prev?.sha256 === sha256;
      // The page has this text already, whatever time the file had when it was sent.
      if (sameBytes && page && (cut || page.storedInPart !== true) && importedTextHash(got) === page.hash) {
        stored(entry, slug, sha256, cut);
        continue;
      }
      const outcome = await send(opts, slug, entry, got, cut, sameBytes);
      if (outcome.kind === "stop") {
        result.stopped = outcome.reason;
        break;
      }
      if (outcome.kind === "refused") {
        // Nothing new for the page as it is now, but the text sent before it still waits: the next run looks again.
        if (outcome.nothingNew && behind) {
          result.unchanged++;
          continue;
        }
        const reason = refusal(outcome.code, outcome.reason, cut);
        // The page has this text, or more of these bytes, already.
        if (outcome.nothingNew || (sameBytes && reason !== outcome.reason)) stored(entry, slug, sha256, cut);
        else fail(entry.rel, outcome.code, reason, { ...seen, final: true });
        continue;
      }
      result.sent++;
      record(entry.rel, {
        ...seen, sha256, status: "sent", cut, ...(cut ? { reason: cutNote() } : {}), ...(outcome.hash === null ? {} : { unconfirmed: outcome.hash }),
      });
    }
    if (result.stopped === null && walk.complete) {
      const present = new Set(walk.entries.map(e => e.rel));
      for (const [rel, file] of Object.entries(state.files)) {
        if (present.has(rel)) continue;
        if (file.sha256 !== null) result.gone.push({ path: rel, slug: file.slug });
        delete state.files[rel];
      }
    }
  } finally {
    savePushState(opts.statePath, state);
  }
  return result;
}

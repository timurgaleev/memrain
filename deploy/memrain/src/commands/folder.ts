/**
 * `memrain folder <subcommand>` — folder sources (core/folder-source.ts).
 *
 *   sync <source> [--allow-mass-delete]   one full scan now; exit 1 unless every file synced
 *   status [<source>]                     root, online/offline, last scan, counts, failures and why
 *   push --url URL --token-file F --path DIR --source ID [--include G] [--exclude G]
 *                                         from the machine holding the folder: send changed
 *                                         files' text to a hosted brain's POST /ingest
 *
 * `memrain sources add --kind folder --path DIR` registers a folder source.
 */
import { isAbsolute, resolve } from "node:path";
import { Storage } from "../core/storage.ts";
import { loadConfig } from "../core/config.ts";
import { withStorage } from "./with-storage.ts";
import { OperationError } from "../core/operation-error.ts";
import { FolderRootUnavailable, parseGlobList } from "../core/folder-files.ts";
import { addFolderSource, FOLDER_SOURCE_ID_RE, folderFileSummary, getFolderSource, listFolderSources } from "../core/folder-source.ts";
import { syncFolderSource } from "../core/folder-sync.ts";
import { defaultPushStatePath, pushFolder } from "../core/folder-push.ts";
import { pushEndpoint } from "../core/transcripts/push.ts";
import { readPushToken } from "./transcripts.ts";
import { assertCollectionPlaceable, placeRegisteredSource } from "./sources.ts";
import { CollectionError } from "../core/collections.ts";

export interface FolderCmdOptions {
  sub: string | undefined;
  sourceId?: string;
  allowMassDelete?: boolean;
  url?: string;
  tokenFile?: string;
  path?: string;
  include?: string;
  exclude?: string;
  /** Test seams. */
  storage?: Storage;
  fetchFn?: typeof fetch;
  statePath?: string;
}

function print(payload: Record<string, unknown>): void {
  console.log(JSON.stringify(payload, null, 2));
}

function refuse(message: string): number {
  print({ ok: false, error: message });
  return 1;
}

export async function runFolder(opts: FolderCmdOptions): Promise<number> {
  switch (opts.sub) {
    case "sync":
    case "status":
      return runWithStorage(opts);
    case "push":
      return runPush(opts);
    default:
      console.error("memrain folder: subcommand required (sync|status|push)");
      return 1;
  }
}

async function runWithStorage(opts: FolderCmdOptions): Promise<number> {
  const storage = opts.storage ?? new Storage(loadConfig());
  return withStorage(storage, async () => {
    const engine = storage.engine();
    if (opts.sub === "status") {
      const sources = opts.sourceId
        ? [await getFolderSource(engine, opts.sourceId)].filter(s => s !== null)
        : await listFolderSources(engine);
      if (opts.sourceId && sources.length === 0) return refuse(`no folder source '${opts.sourceId}'`);
      const rows = [];
      for (const s of sources) rows.push({ ...s, files: await folderFileSummary(engine, s.source_id) });
      print({ ok: true, count: rows.length, sources: rows });
      return 0;
    }
    if (!opts.sourceId) return refuse("memrain folder sync: <source> is required");
    try {
      const result = await syncFolderSource(storage, opts.sourceId, { allowMassDelete: opts.allowMassDelete ?? false });
      print({ ok: result.status === "ok", ...result });
      return result.status === "ok" ? 0 : 1;
    } catch (e) {
      if (e instanceof OperationError) return refuse(e.message);
      throw e;
    }
  }, { owned: opts.storage === undefined });
}

async function runPush(opts: FolderCmdOptions): Promise<number> {
  if (!opts.url) return refuse("--url is required");
  if (!opts.path) return refuse("--path is required");
  if (!opts.sourceId) return refuse("--source is required");
  if (!FOLDER_SOURCE_ID_RE.test(opts.sourceId)) return refuse("--source must be lowercase letters, digits and '-' (up to 63)");
  if (!isAbsolute(opts.path)) return refuse("--path must be absolute");
  const endpoint = pushEndpoint(opts.url);
  if ("error" in endpoint) return refuse(endpoint.error);
  const tok = readPushToken(opts.tokenFile);
  if ("error" in tok) return refuse(tok.error);
  const root = resolve(opts.path);
  const statePath = opts.statePath ?? defaultPushStatePath(opts.sourceId, endpoint.url, root);
  try {
    const result = await pushFolder({
      endpoint: endpoint.url,
      token: tok.token,
      root,
      sourceId: opts.sourceId,
      rules: { include: parseGlobList(opts.include), exclude: parseGlobList(opts.exclude) },
      statePath,
      ...(opts.fetchFn ? { fetchFn: opts.fetchFn } : {}),
    });
    const ok = result.stopped === null && result.failed === 0;
    print({ ok, state_file: statePath, ...result });
    return result.stopped === null ? 0 : 1;
  } catch (e) {
    if (e instanceof FolderRootUnavailable) return refuse(`${e.message}; nothing was sent`);
    throw e;
  }
}

export interface SourcesAddOptions {
  kind?: string;
  path?: string;
  id?: string;
  include?: string;
  exclude?: string;
  /** The collection to place the new source in (collections mode only); previewed unless `apply`. */
  collection?: string;
  apply?: boolean;
  storage?: Storage;
}

/** `memrain sources add --kind folder --path DIR [--id ID] [--include G] [--exclude G]`. */
export async function runSourcesAdd(opts: SourcesAddOptions): Promise<number> {
  if (opts.kind !== "folder") {
    return refuse("memrain sources add: only --kind folder is supported; register other kinds with `sources register`");
  }
  if (!opts.path) return refuse("memrain sources add: --path is required");
  const storage = opts.storage ?? new Storage(loadConfig());
  return withStorage(storage, async () => {
    try {
      await assertCollectionPlaceable(storage.engine(), opts.collection);
      const source = await addFolderSource(storage.engine(), {
        root: opts.path!,
        ...(opts.id ? { id: opts.id } : {}),
        include: parseGlobList(opts.include),
        exclude: parseGlobList(opts.exclude),
      });
      const placement = opts.collection === undefined ? null : await placeRegisteredSource(storage.engine(), source.source_id, opts.collection, opts.apply === true);
      print({
        ok: true,
        source,
        ...(placement ? { placement } : {}),
        next: `memrain folder sync ${source.source_id}; the folder_sync daemon rescans it once enabled (memrain daemons enable folder_sync)`,
      });
      return 0;
    } catch (e) {
      if (e instanceof OperationError || e instanceof CollectionError) return refuse(e.message);
      throw e;
    }
  }, { owned: opts.storage === undefined });
}

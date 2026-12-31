/**
 * `memrain export [--dir DIR] [--source ID...]` — dump every live page to markdown
 * files (frontmatter + body), mirroring the slug directory structure. memrain's
 * substrate is DB-only, so this is the portability / backup escape hatch: an RDS
 * snapshot is not user-readable, a markdown tree is. `--source` scopes the dump
 * to one or more tenants, which doubles as a per-tenant data export.
 */
import { existsSync, lstatSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname, join } from "node:path";
import { Storage } from "../core/storage.ts";
import { withStorage } from "./with-storage.ts";
import { loadConfig } from "../core/config.ts";
import { normalizeSourceFilterParam } from "../core/source-scope.ts";
import { canonicalPath, isUnderRoot } from "../core/path_guard.ts";
import { exportChatThreads } from "../core/chat/store.ts";

export interface ExportCmdOptions {
  /** Output directory (default: ./export). */
  dir?: string;
  /** Restrict to these source ids (default: all tenants). */
  sourceIds?: string[];
  /** Restrict the chat threads to this owner (default: every owner in scope). */
  chatOwner?: string;
  /** @internal Injected Storage for hermetic tests (caller owns lifecycle). */
  storage?: Storage;
}

interface PageRow {
  slug: string;
  type: string;
  title: string | null;
  markdown_body: string | null;
  source_id: string | null;
}

/** YAML-ish header with the values that round-trip a page: title + type. The
 *  title is always quoted, so one like `true` or `42` stays text. */
export function frontmatterBlock(row: Pick<PageRow, "slug" | "type" | "title">): string {
  return (
    `---\n` +
    `title: ${JSON.stringify(row.title ?? row.slug)}\n` +
    `type: ${row.type}\n` +
    `---\n`
  );
}

/**
 * Whether a file written at `target` lands inside `root` (canonical): judged
 * by the deepest directory that exists, so a link to elsewhere left in the
 * export folder is not followed, and a link in the file's own place neither.
 */
function landsInside(root: string, target: string): boolean {
  if (lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  let dir = dirname(target);
  while (!existsSync(dir) && dirname(dir) !== dir) dir = dirname(dir);
  return isUnderRoot(canonicalPath(dir), [root]);
}

export async function runExport(opts: ExportCmdOptions = {}): Promise<void> {
  const injected = opts.storage;
  const storage = injected ?? new Storage(loadConfig());
  const outDir = resolve(opts.dir ?? "./export");
  return withStorage(storage, async () => {
    const sourceIds = normalizeSourceFilterParam(opts.sourceIds);
    const scoped = sourceIds !== undefined;
    const r = await storage.engine().query<PageRow>(
      `SELECT slug, type, title, markdown_body, source_id
         FROM pages
        WHERE deleted_at IS NULL${scoped ? ` AND source_id = ANY($1::text[])` : ""}
        ORDER BY slug`,
      scoped ? [sourceIds] : [],
    );
    mkdirSync(outDir, { recursive: true });
    const root = canonicalPath(outDir);
    let written = 0;
    for (const row of r.rows) {
      // Slug segments become nested dirs; guard against a `..` escaping outDir.
      const rel = `${row.slug}.md`.replace(/\\/g, "/");
      if (rel.split("/").includes("..")) continue;
      const target = join(outDir, rel);
      if (!landsInside(root, target)) {
        console.error(`memrain export: ${row.slug} not written: its place in ${outDir} leads outside that folder`);
        continue;
      }
      mkdirSync(dirname(target), { recursive: true });
      const body = row.markdown_body ?? "";
      writeFileSync(target, frontmatterBlock(row) + "\n" + body + "\n", { mode: 0o644 });
      written += 1;
    }
    // Chat threads go beside the pages as JSON, one file per thread, under a
    // directory no page slug can name.
    const threads = await exportChatThreads(storage.engine(), {
      ...(scoped ? { sourceIds } : {}),
      ...(opts.chatOwner ? { ownerKey: opts.chatOwner } : {}),
    });
    if (threads.length > 0) {
      if (!landsInside(root, join(outDir, "_chat", "threads.json"))) throw new Error(`memrain export: ${join(outDir, "_chat")} leads outside the export folder; no chat threads were written`);
      mkdirSync(join(outDir, "_chat"), { recursive: true });
    }
    for (const t of threads) {
      writeFileSync(join(outDir, "_chat", `${t.id}.json`), `${JSON.stringify(t, null, 2)}\n`, { mode: 0o600 });
    }
    console.log(
      JSON.stringify(
        { ok: true, dir: outDir, pages: written, chat_threads: threads.length, scoped: scoped ? opts.sourceIds : "all" },
        null,
        2,
      ),
    );
  }, { owned: !injected });
}

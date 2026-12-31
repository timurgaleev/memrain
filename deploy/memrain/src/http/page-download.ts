/**
 * http/page-download.ts — the owner takes their pages with them.
 *
 *   POST /admin/api/pages/download   every page the owner reads in Admin
 *
 * One ZIP of Markdown files, streamed in batches. Each batch goes through the page list of the panel, so a page is in
 * the archive only while the panel would show it: folder rules, what a page was made from and deleted pages are all as
 * there. The session and the read rights are read again before every batch. When they changed, or anything failed, the
 * answer breaks off without the directory a ZIP ends with, so what arrived does not open; `manifest.json`, the last
 * file, counts what a complete one holds.
 */
import { frontmatterBlock } from "../commands/export.ts";
import { chatOwnerAccess, type ChatOwnerAccess } from "../core/chat/chat-access.ts";
import { OPERATOR_CHAT_OWNER } from "../core/chat/store.ts";
import { writeCollectionAudit } from "../core/collection-holders.ts";
import type { Engine } from "../core/engine/interface.ts";
import { andFolderPage } from "../core/folder-access.ts";
import { runWithIsolation } from "../core/member-isolation.ts";
import { listPages, listPagesPage, type ListPagesOptions, type PageRow } from "../core/pages.ts";
import type { Storage } from "../core/storage.ts";
import { ZipWriter } from "../core/zip-writer.ts";

export const DOWNLOAD_ACTION = "pages_download";
const LIST_BATCH = 200;
/** Page text read at once; a longer page is read alone. */
const BATCH_BYTES = 2 * 1024 * 1024;
const NAME_BYTES = 200;
const RENAMED_MAX = 1_000;

type Rights = Pick<ChatOwnerAccess, "isolation" | "folder" | "readSources">;

/** Two reads of the rights are the same rights. */
const rightsKey = (r: Rights): string => JSON.stringify([
  r.readSources === undefined ? null : [...r.readSources].sort(),
  r.isolation && [r.isolation.readSet, [...r.isolation.ownSources].sort(), r.isolation.unrecorded], r.folder && [[...r.folder.identity].sort(), r.folder.revision],
]);

class RightsChanged extends Error {}

/** Two names a Mac or Windows takes for one are the same here; small letters alone keep ς and σ apart. */
const folded = (name: string): string => name.toLowerCase().toUpperCase().normalize("NFC");

/** File names that open on Mac, Windows and Linux, no two the same there. */
export class FileNames {
  /** The names given out, folded, each with the last number put behind it. */
  private readonly taken = new Map<string, number>();

  of(slug: string): string {
    const path = slug.normalize("NFC").split("/").map((part) => {
      // eslint-disable-next-line no-control-regex -- control characters are what Windows refuses
      let s = part.replace(/[\u0000-\u001F<>:"\\|?*.]/g, "-").trim() || "-";
      if (/^(?:con|prn|aux|nul|(?:com|lpt)[0-9\u00B9\u00B2\u00B3])$/i.test(s)) s += "-";
      while (Buffer.byteLength(s, "utf8") > NAME_BYTES) s = [...s].slice(0, -1).join("");
      return s;
    }).join("/");
    let n = this.taken.get(folded(path)) ?? 1;
    let name = path;
    while (this.taken.has(folded(name))) name = `${path}-${++n}`;
    this.taken.set(folded(path), n);
    if (name !== path) this.taken.set(folded(name), 1);
    return `${name}.md`;
  }
}

/** Postgres writes `2026-12-31 08:15:00+00`, which no Date reads. */
const writtenAt = (s: string): Date => new Date(s.replace(" ", "T").replace(/([+-]\d\d)$/, "$1:00"));

/** The pages of `slugs` that are still readable, in portions of BATCH_BYTES. */
async function portions(engine: Engine, slugs: string[]): Promise<string[][]> {
  const r = await engine.query<{ slug: string; bytes: number }>(
    // scope: upstream sizes of pages the page list has just shown this reader
    `SELECT slug, octet_length(markdown_body)::int AS bytes FROM pages WHERE slug = ANY($1::text[])${andFolderPage("slug")}`, [slugs]);
  const bytes = new Map(r.rows.map((p) => [p.slug, p.bytes]));
  const out: string[][] = [];
  let room = 0;
  for (const slug of slugs) {
    const n = bytes.get(slug) ?? 0;
    if (out.length === 0 || n > room) {
      out.push([]);
      room = BATCH_BYTES;
    }
    out.at(-1)!.push(slug);
    room -= n;
  }
  return out;
}

/** The archive, a batch at a time. `again` reads the rights anew, null once signed out; `finished` records the download once its end is made and before that is handed out. */
async function* archive(storage: Storage, first: Rights, again: () => Promise<Rights | null>, counts: { pages: number }, finished: () => Promise<void>): AsyncGenerator<Uint8Array> {
  const engine = storage.engine();
  const key = rightsKey(first);
  const zip = new ZipWriter();
  const names = new FileNames();
  const renamed: Array<{ page: string; file: string }> = [];
  let renamedTotal = 0;
  const now = async (): Promise<Rights> => {
    const r = await again();
    if (r === null || rightsKey(r) !== key) throw new RightsChanged();
    return r;
  };
  const read = <T>(r: Rights, fn: (opts: ListPagesOptions) => Promise<T>): Promise<T> =>
    runWithIsolation(r.isolation, r.folder, () => fn({ sort: "slug", ...(r.readSources === undefined ? {} : { sourceIds: r.readSources }) }));

  let cursor: string | null = null;
  do {
    const list: { next: string | null; portions: string[][] } = await read(await now(), async (opts) => {
      const page = await listPagesPage(storage, { ...opts, limit: LIST_BATCH, includeBody: false, ...(cursor === null ? {} : { cursor }) });
      return { next: page.next_cursor, portions: await portions(engine, page.pages.map((p) => p.slug)) };
    });
    for (const slugs of list.portions) {
      const rows = await read(await now(), (opts) => listPages(storage, { ...opts, limit: slugs.length, slugs }) as Promise<PageRow[]>);
      const out: Buffer[] = [];
      for (const page of rows) {
        const file = names.of(page.slug);
        if (file !== `${page.slug}.md` && ++renamedTotal <= RENAMED_MAX) renamed.push({ page: page.slug, file });
        out.push(await zip.file(file, `${frontmatterBlock(page)}\n${page.markdown_body}\n`, writtenAt(page.updated_at)));
        counts.pages++;
      }
      yield Buffer.concat(out);
    }
    cursor = list.next;
  } while (cursor !== null);
  await now();
  const at = new Date();
  const manifest = await zip.file("manifest.json", `${JSON.stringify({
    made_at: at.toISOString(), what: "Every page you read in Admin.", ...counts,
    ...(renamedTotal > 0 ? { renamed_total: renamedTotal, renamed_list_complete: renamedTotal === renamed.length, renamed } : {}),
  }, null, 2)}\n`, at);
  const end = Buffer.concat([manifest, zip.end()]);
  await finished();
  yield end;
}

// shortcut: one process, as every install runs; a second one would need a row in the database to share this.
let running = false;

const refuse = (status: number, error: string, message: string): Response => Response.json({ error, message }, { status, headers: { "cache-control": "no-store" } });

/** `signedIn` answers for the session of this request as it is now. */
export async function pageDownload(req: Request, storage: Storage, signedIn: () => boolean): Promise<Response> {
  if (req.method !== "POST") return refuse(405, "method_not_allowed", "Start the download from its button.");
  const again = async (): Promise<Rights | null> => signedIn() ? chatOwnerAccess(storage.engine(), OPERATOR_CHAT_OWNER) : null;
  const rights = await again();
  if (rights === null) return refuse(401, "unauthorized", "You are signed out. Sign in and start the download again.");
  if (running) return refuse(409, "download_running", "A download of your pages is still running. Wait until it ends, then start again.");
  running = true;
  const engine = storage.engine();
  const counts = { pages: 0 };
  // Decided before anything is recorded, so a person who closes the page while the line is written leaves one line.
  let ended: "complete" | "stopped" | null = null;
  const record = (result: "complete" | "stopped", reason?: string) => writeCollectionAudit(engine, { actor: "admin", via: "admin_api" }, {
    action: DOWNLOAD_ACTION, after: { result, ...(reason === undefined ? {} : { reason }), ...counts },
  });
  let holds = true;
  // Once: the next download may be running by the time this one ends for good.
  const release = () => {
    if (holds) running = false;
    holds = false;
  };
  const stop = async (reason: string) => {
    release();
    if (ended !== null) return;
    ended = "stopped";
    await record("stopped", reason).catch((e: unknown) => console.error("[download] not recorded:", e instanceof Error ? e.message : e));
  };
  const parts = archive(storage, rights, again, counts, async () => {
    if (ended !== null) throw new Error("the connection closed");
    ended = "complete";
    await record("complete").catch((e: unknown) => {
      ended = null;
      throw e;
    });
  });
  const broken = () => stop("connection");
  req.signal.addEventListener("abort", () => void broken(), { once: true });
  return new Response(new ReadableStream<Uint8Array>({
    async pull(out) {
      try {
        const part = await parts.next();
        if (ended === "stopped") throw new Error("the connection closed");
        if (part.done !== true) return out.enqueue(part.value);
        release();
        out.close();
      } catch (e) {
        const changed = e instanceof RightsChanged;
        if (!changed && ended === null) console.error("[download] stopped:", e instanceof Error ? e.message : e);
        await stop(changed ? "access" : "failed");
        // Bun ends the answer the ordinary way all the same, so a browser cannot tell it from a whole one: the page looks
        // for the end of the archive before it saves anything (admin/src/lib/download.ts).
        out.error(new Error("the download stopped"));
      }
    },
    cancel: broken,
  }), {
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="memrain-pages-${new Date().toISOString().slice(0, 10)}.zip"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

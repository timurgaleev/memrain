/**
 * `memrain capture [<text...>] [--stdin] [--file P] [--slug S] [--type T]
 *                [--source ID] [--title T]`
 * — one-command thought capture: turn a note into a page
 * and mirror it into search in a single shot.
 *
 * Content source (exactly one): inline positional text, `--stdin`, or
 * `--file <path>`. A PDF, Office, OpenDocument or RTF file is converted to
 * text first (core/file-extract.ts); other binary files are refused. The page
 * lands via the same putPage + search-mirror path the MCP `page_put` op uses,
 * so everything downstream (secret scan, facts fence, links, cycle) treats it
 * like any other page.
 *
 * Default slug: `capture/<YYYY-MM-DD>-<kebab-of-first-line>`; default type:
 * `note`. Idempotent per slug — recapturing the same slug updates the page.
 */
import { looksBinary } from "../core/binary-guard.ts";
import { assertImportFits, lastImport, staysUnsaid, withCutNote, withPageTables } from "../core/cut-text.ts";
import { decodeText, documentFormat, extractText } from "../core/file-extract.ts";
import { OperationError } from "../core/operation-error.ts";
import { readFileSync } from "node:fs";
import { basename, extname } from "node:path";
import { deadlockSafeTransaction } from "../core/retry.ts";
import { Storage, storageWithin } from "../core/storage.ts";
import { withStorage } from "./with-storage.ts";
import { loadConfig } from "../core/config.ts";
import { putPage, getPage } from "../core/pages.ts";
import { indexPageIntoSearch } from "../core/page-index.ts";

export interface CaptureCmdOptions {
  /** Inline note text (positional). */
  text?: string;
  /** Read the note body from stdin. */
  stdin?: boolean;
  /** Read the note body from a file. */
  file?: string;
  slug?: string;
  type?: string;
  sourceId?: string;
  title?: string;
  json?: boolean;
  configPath?: string;
  /** Participant slugs/names for the `event:` frontmatter block. */
  who?: string[];
  /** One-clause summary for the `event:` block. */
  what?: string;
  /** Location for the `event:` block. */
  where?: string;
  /** Event kind (meeting|call|…) for the `event:` block. */
  kind?: string;
  /** Depth-page slug this event came from, for the `event:` block. */
  depth?: string;
  /** Test seam — stdin reader. */
  readStdin?: () => Promise<string>;
  /** Test seam — deterministic embedder for the search mirror (no Bedrock). */
  embedFn?: (text: string) => Promise<number[]>;
}

/** Kebab a free-text line into a slug segment (bounded, filesystem-safe). */
export function captureSlugSegment(line: string): string {
  const kebab = line
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    // Measured linear through captureSlugSegment: 1.9 ms at 2 M chars of `-`
    // plus a rejecting `x`, ratio 2.00 on a doubling. `-` is itself in
    // `[^a-z0-9]`, so the collapse on the line above leaves every hyphen run
    // exactly one char long — the run this quantifier squares on cannot reach it.
    // eslint-disable-next-line regexp/no-super-linear-move
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    // Same collapse, and this one only ever sees the 60-char slice above it.
    // eslint-disable-next-line regexp/no-super-linear-move
    .replace(/-+$/g, "");
  return kebab.length > 0 ? kebab : "note";
}

/** Slug prefix for a capture type: diary/event route into the Life-Chronicle
 *  namespace so eligibility, the search boost, and the read-fence recognise
 *  them; everything else keeps the `capture/` inbox prefix. */
export function capturePrefix(type: string | undefined): string {
  if (type === "diary") return "life/diary";
  if (type === "event") return "life/events";
  return "capture";
}

export function defaultCaptureSlug(
  body: string,
  date: Date = new Date(),
  prefix = "capture",
): string {
  const firstLine =
    body
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "note";
  return `${prefix}/${date.toISOString().slice(0, 10)}-${captureSlugSegment(firstLine)}`;
}

/** Assemble the `event:` frontmatter block from the declared flags. Only keys
 *  the user supplied are set (declared keys win per-key on merge); returns null
 *  when no event flag was given. */
export function buildEventBlock(
  opts: Pick<CaptureCmdOptions, "who" | "what" | "where" | "kind" | "depth">,
): Record<string, unknown> | null {
  const event: Record<string, unknown> = {};
  if (opts.who && opts.who.length > 0) event.who = opts.who;
  if (opts.what) event.what = opts.what;
  if (opts.where) event.where = opts.where;
  if (opts.kind) event.kind = opts.kind;
  if (opts.depth) event.depth = opts.depth;
  return Object.keys(event).length > 0 ? event : null;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf-8");
}

export async function runCapture(opts: CaptureCmdOptions): Promise<number> {
  const sources = [opts.text?.trim(), opts.stdin ? "stdin" : undefined, opts.file].filter(
    (s) => s !== undefined && s !== "",
  );
  if (sources.length !== 1) {
    console.error(
      "memrain capture: provide the note exactly one way — inline text, --stdin, or --file <path>",
    );
    return 1;
  }

  let body: string;
  // A converted document is named after its file: its first line is a page marker.
  let documentName: string | undefined;
  let truncated = false;
  if (opts.file) {
    const raw = readFileSync(opts.file);
    if (documentFormat(raw, opts.file)) {
      const extracted = await extractText(raw, opts.file);
      if (!extracted.ok) {
        console.error(`memrain capture: ${opts.file}: ${extracted.reason} — nothing captured`);
        return 1;
      }
      truncated = extracted.truncated;
      body = extracted.text;
      documentName = basename(opts.file, extname(opts.file));
    } else if (looksBinary(raw)) {
      console.error(`memrain capture: ${opts.file} is a binary file, not text — nothing captured`);
      return 1;
    } else {
      body = decodeText(raw);
    }
  } else if (opts.stdin) {
    body = await (opts.readStdin ?? readAllStdin)();
  } else {
    body = opts.text!;
  }
  body = body.replace(/\r\n/g, "\n").trim();
  if (body.length === 0) {
    console.error("memrain capture: the note body is empty");
    return 1;
  }

  const slug = opts.slug ?? defaultCaptureSlug(documentName ?? body, new Date(), capturePrefix(opts.type));
  const title = opts.title ?? documentName;
  const event = buildEventBlock(opts);
  const storage = new Storage(loadConfig(opts.configPath));
  return withStorage(storage, async () => {
    let refused: string | null = null;
    const write = (within: Storage, text: string, truth: Record<string, unknown>) => putPage(within, {
      slug,
      markdown_body: text,
      written_by: "capture-cli",
      ...(opts.file === undefined ? {} : { keepOwnText: true as const }),
      ...(opts.type ? { type: opts.type } : {}),
      ...(title ? { title } : {}),
      ...(opts.sourceId ? { source_id: opts.sourceId } : {}),
      ...(Object.keys(truth).length > 0 ? { compiled_truth: truth } : {}),
    });
    // Judged under the page's lock and written in the same transaction.
    const said = event ? { event } : {};
    const put = await (opts.file === undefined ? write(storage, body, said) : deadlockSafeTransaction(storage.engine(), async (tx) => {
      await assertImportFits(tx, slug, { text: body, cut: truncated }, opts.sourceId);
      const unsaid = documentName === undefined || staysUnsaid(await lastImport(tx, slug, opts.sourceId), body);
      const text = truncated && !unsaid ? withCutNote(body) : body;
      return write(storageWithin(tx), await withPageTables(tx, slug, text, opts.sourceId), unsaid ? said : { ...said, truncated });
    })).catch((e: unknown) => {
      if (opts.file === undefined || !(e instanceof OperationError) || e.code !== "page_shrink_refused") throw e;
      refused = e.message;
      return null;
    });
    if (put === null) {
      console.error(`memrain capture: ${opts.file}: ${refused} — nothing captured`);
      return 1;
    }
    if (truncated) console.error(`memrain capture: ${opts.file} is longer than the limit; only its first part was captured`);

    // Mirror into search (best-effort — the DB-canonical page is the source
    // of truth; the cycle's mirror phase self-heals a failed projection).
    let mirrored = false;
    try {
      const page = await getPage(storage, slug);
      if (page) {
        await indexPageIntoSearch(
          storage,
          {
            slug: page.slug,
            title: page.title,
            markdown_body: page.markdown_body,
            content_hash: page.content_hash,
            source_id: page.source_id,
            compiled_truth: page.compiled_truth,
          },
          opts.embedFn ? { embedFn: opts.embedFn } : {},
        );
        mirrored = true;
      }
    } catch (e) {
      console.error(
        `[capture] search mirror failed (page saved):`,
        e instanceof Error ? e.message : e,
      );
    }

    const out = {
      ok: true,
      slug,
      created: put.created,
      changed: put.changed,
      version_n: put.version_n,
      mirrored,
      bytes: body.length,
    };
    if (opts.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(
        `Captured ${slug} (${put.created ? "created" : put.changed ? "updated" : "unchanged"}, ${body.length} bytes${mirrored ? ", searchable" : ""})`,
      );
    }
    return 0;
  });
}

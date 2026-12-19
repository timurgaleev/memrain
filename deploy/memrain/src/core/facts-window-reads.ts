/**
 * Resumable fact extraction (migration 230).
 *
 * `facts_window_reads` remembers each window of a page the extractor read
 * cleanly, by a SHA-256 of what it sent the model, so no run pays for that
 * window again: a run the cost cap cut mid-page resumes at the first unread
 * window, and an edit outside the text the extractor reads costs no call.
 * `facts_page_cuts` marks a page whose last run the cap stopped with windows
 * unread, so the backfill does not take that run's facts for "extracted".
 *
 * The key covers everything that shapes the answer: the user message the
 * extractor sends (the cleaned window text, the observation date, the entity
 * hints, the speaker the page names), the extractor version, the model, the
 * writer and the notability filter. A new model, extractor version, hint list
 * or filter reads the window again.
 *
 * Every write runs under the page's write lock and only while the page still
 * holds the body the run read. Bookkeeping never loses facts: a failed read
 * returns no memo (the run pays, as before), a failed memo write is reported
 * on stderr and dropped (the next run pays again), and a cut mark that cannot
 * be written stops the run's facts from being written at all.
 */
import { createHash } from "node:crypto";
import type { Storage } from "./storage.ts";
import type { Engine } from "./engine/interface.ts";
import { lockPageSlugs } from "./pages.ts";

export interface WindowReadContext {
  extractorVersion: string;
  modelId: string;
  /** Who the facts are written as, and which notability lands: a run that keeps fewer facts is not the same read. */
  writer: string;
  notability: string;
}

/** The memo key of one window: the user message the model is sent for it (date, hints, speaker, text), the version and the model. */
export function windowReadKey(userMessage: string, ctx: WindowReadContext): string {
  return createHash("sha256")
    .update(JSON.stringify([ctx.extractorVersion, ctx.modelId, ctx.writer, ctx.notability]))
    .update("\0")
    .update(userMessage, "utf8")
    .digest("hex");
}

/** The keys already read for this page; empty when the memo cannot be read. */
export async function loadWindowReads(storage: Storage, slug: string, sourceId: string): Promise<Set<string>> {
  try {
    const r = await storage.engine().query<{ read_key: string }>(
      `SELECT read_key FROM facts_window_reads WHERE source_id = $1 AND slug = $2`,
      [sourceId, slug],
    );
    return new Set(r.rows.map((row) => row.read_key));
  } catch (e) {
    warn(`read for ${slug}`, e);
    return new Set();
  }
}

/**
 * Under the page's write lock, run `fn` only while the page still holds the
 * body the run read; false when it moved on, is gone, or the write failed.
 */
async function whileAt(
  storage: Storage,
  page: { slug: string; sourceId: string; contentHash: string },
  what: string,
  fn: (tx: Engine) => Promise<void>,
): Promise<boolean> {
  try {
    return await storage.engine().transaction(async (tx) => {
      await lockPageSlugs(tx, page.slug);
      const at = await tx.query(
        `SELECT 1 FROM pages WHERE slug = $1 AND source_id = $2 AND content_hash = $3 AND deleted_at IS NULL`,
        [page.slug, page.sourceId, page.contentHash],
      );
      if (at.rows.length === 0) return false;
      await fn(tx);
      return true;
    });
  } catch (e) {
    warn(`${what} for ${page.slug}`, e);
    return false;
  }
}

/**
 * Mark a page whose run the cap stopped with windows unread, before that run
 * writes its facts: if the mark cannot be written, the caller writes no fact,
 * so the facts never stand without the mark that sends the backfill back.
 */
export function markPageCut(
  storage: Storage,
  page: { slug: string; sourceId: string; contentHash: string },
): Promise<boolean> {
  return whileAt(storage, page, "cut mark", async (tx) => {
    await tx.query(
      `INSERT INTO facts_page_cuts (source_id, slug, content_hash) VALUES ($1, $2, $3)
       ON CONFLICT (source_id, slug) DO UPDATE SET content_hash = EXCLUDED.content_hash, cut_at = now()`,
      [page.sourceId, page.slug, page.contentHash],
    );
  });
}

/**
 * Record the windows a run read cleanly, while the page still holds the body
 * the run read (a late run over an older body records nothing). `finished`:
 * the run read the whole stored body to the end, which clears its cut mark. `keep`, when
 * given (the run read the whole stored body), drops the keys of earlier
 * bodies so a page keeps one row per window.
 */
export async function recordWindowReads(
  storage: Storage,
  page: { slug: string; sourceId: string; contentHash: string },
  reads: ReadonlyArray<{ key: string; facts: number }>,
  outcome: { finished: boolean; keep?: readonly string[] },
): Promise<void> {
  await whileAt(storage, page, "window memo", async (tx) => {
    for (const r of reads) {
      await tx.query(
        `INSERT INTO facts_window_reads (source_id, slug, read_key, facts) VALUES ($1, $2, $3, $4)
         ON CONFLICT (source_id, slug, read_key) DO NOTHING`,
        [page.sourceId, page.slug, r.key, r.facts],
      );
    }
    if (outcome.keep) {
      await tx.query(
        `DELETE FROM facts_window_reads WHERE source_id = $1 AND slug = $2 AND NOT (read_key = ANY($3::text[]))`,
        [page.sourceId, page.slug, [...outcome.keep]],
      );
    }
    if (outcome.finished) {
      await tx.query(`DELETE FROM facts_page_cuts WHERE source_id = $1 AND slug = $2`, [page.sourceId, page.slug]);
    }
  });
}

function warn(what: string, e: unknown): void {
  process.stderr.write(`[facts-window-reads] ${what} failed: ${e instanceof Error ? e.message : String(e)}\n`);
}

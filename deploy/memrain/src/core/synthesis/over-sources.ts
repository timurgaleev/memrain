/**
 * Runs one paid nightly phase over the brain's own sources in turn. Members'
 * sources stay out: a paid pass over a person's private data needs that
 * person's switch. The caller hands every source the same budget, so the
 * night costs what it cost with one source.
 */
import { createHash } from "node:crypto";
import type { Engine } from "../engine/interface.ts";
import { phaseFenceCheck } from "../cycle/phase-context.ts";
import { ownerSourceSql } from "./enrich-thin.ts";

interface PhaseOutcome {
  ran: boolean;
  reason?: string;
  spentUsd: number;
  budgetExhausted: boolean;
  errors: string[];
}

/**
 * The sources holding pages, in the night's order: the first one moves on each
 * day, so a limit that ends the night early does not end it on the same ones.
 */
export async function nightSources(engine: Engine, nowMs = Date.now()): Promise<string[]> {
  const { rows } = await engine.query<{ id: string }>(
    `SELECT s.id FROM sources s
      WHERE EXISTS (SELECT 1 FROM pages p WHERE p.source_id = s.id AND p.deleted_at IS NULL)
        AND ${ownerSourceSql("s.id")}
      ORDER BY s.id`,
  );
  if (rows.length === 0) return ["default"];
  const ids = rows.map((r) => r.id);
  const first = Math.floor(nowMs / 86_400_000) % ids.length;
  return [...ids.slice(first), ...ids.slice(0, first)];
}

/**
 * The page name of a generated page in `sourceId`. A name belongs to one source,
 * so every source but `home` gets its id at the end of the name, with a short
 * hash when the id had to be cleaned for it: `a_b` must not end like `a-b`.
 */
export function slugInSource(slug: string, sourceId: string, home = "default"): string {
  if (sourceId === home) return slug;
  const words = sourceId.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (words.join("-") !== sourceId) words.push(createHash("sha256").update(sourceId, "utf8").digest("hex").slice(0, 8));
  const suffix = `-${words.join("-")}`;
  return slug.endsWith(suffix) ? slug : slug + suffix;
}

/**
 * Counts are added up; `ran` is true when any source ran. With none, the first
 * source's reason stands. `budgetUsd` is the whole night's: `run` gets what is
 * left of it. `sources` holds at least one.
 */
export async function overSources<R extends PhaseOutcome>(
  sources: Promise<readonly string[]>,
  budgetUsd: number,
  run: (sourceId: string, budgetUsd: number) => Promise<R>,
): Promise<R> {
  let total: R | null = null;
  for (const sourceId of await sources) {
    await phaseFenceCheck();
    const r: R = await run(sourceId, Math.max(0, budgetUsd - (total?.spentUsd ?? 0)));
    total = total === null ? r : merge(total, r);
    if (total.budgetExhausted) break;
  }
  return total!;
}

function merge<R extends PhaseOutcome>(a: R, b: R): R {
  const out: Record<string, unknown> = Object.fromEntries(Object.entries(a));
  for (const [key, value] of Object.entries(b)) {
    const had = out[key];
    if (typeof value === "number") out[key] = (typeof had === "number" ? had : 0) + value;
    else if (typeof value === "boolean") out[key] = had === true || value;
    else if (Array.isArray(value)) out[key] = [...(Array.isArray(had) ? had : []), ...(value as unknown[])];
    else if (had === undefined) out[key] = value;
  }
  // A reason says why a phase did not run; a source that did run ends it.
  if (out.ran === true) delete out.reason;
  return out as R;
}

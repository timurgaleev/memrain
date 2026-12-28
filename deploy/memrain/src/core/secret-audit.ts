/**
 * Stored-secret audit: scan text already in the brain with the CURRENT
 * scanner rules.
 *
 * Write guards keep a credential out of new text, but a row stored before a
 * rule existed (or before the guards existed at all) keeps what it carried,
 * and nothing rewrites it on its own. `memrain secrets audit` walks every store
 * that holds free text in small keyset batches and reports each hit by store,
 * row, field, secret kind, fingerprint and line — never by value or preview.
 *
 * Dry run by default. With `apply` it rewrites what it found: a live page goes
 * through putPage (a new version, written by `secrets-audit`) and is mirrored
 * again; a version snapshot is rewritten in place and stamped `scrubbed_at`
 * (its hash_new then no longer matches its body); every other row is updated
 * in place, only if it still holds the text that was scanned. Jobs are the
 * exception: payloads are counted without row details and are never rewritten.
 * With the connector key loaded, what a page or one of its versions loses goes
 * to the secret store in the same transaction, as on a page write; connector
 * pages keep none, and no other store has a place to keep one.
 * Each run leaves one `secret_audit_runs` row, counts only, which the `secret-exposure` doctor
 * check reads.
 *
 * The transcript lane (`lane: "transcripts"`) rescans live agent transcripts
 * (`transcripts/`, plus any slug prefixes the operator names) with the
 * transcript rules: cookie values, `.netrc` passwords, split labels. Connector
 * pages are never read, whatever the prefix. It reports counts by kind and the
 * page slugs only. Its apply needs the connector key: every value it redacts is
 * sealed in the secret store in the same transaction that writes the new
 * version, and a page is rewritten only when putting each original back over
 * its marker gives the stored text byte for byte.
 */
import { createHash } from "node:crypto";
import type { Engine } from "./engine/interface.ts";
import type { Storage } from "./storage.ts";
import { logIngest } from "./ingest-log.ts";
import { lockPageSlugs, putPage } from "./pages.ts";
import { mirrorPage, type MirrorPageOptions } from "./page-index.ts";
import {
  SECRET_SCAN_VERSION,
  allowedFingerprints,
  describeFindings,
  scanSecrets,
  switchedOn,
  withSecretOriginals,
  type EchoDictionary,
  type SecretFinding,
  type SecretOriginal,
} from "./secret-scan.ts";
import { MARKER_FINGERPRINT } from "./secret-marker-key.ts";
import { connectorPageSql } from "./connectors/page-kind.ts";
import { loadKek } from "./connectors/vault.ts";
import { OperationError } from "./operation-error.ts";
import { allowedSecretFingerprints, sealPageOriginals } from "./secret-store.ts";
import { carryForwardFences, OUTSIDE_NEUTRALIZED } from "./fence-carry.ts";

export const AUDIT_STORES = [
  "pages",
  "page_versions",
  "entity_facts",
  "timeline_events",
  "synth_atoms",
  "synth_takes",
  "synth_take_grades",
  "synth_concepts",
  "synth_contradictions",
  "chunks",
  "raw_data",
  "jobs",
] as const;
export type AuditStore = (typeof AUDIT_STORES)[number];

const BATCH = 200;
const DEFAULT_HIT_LIMIT = 500;

/** One credential found in a stored row. Never carries the value. */
export interface SecretAuditHit {
  kind: AuditStore;
  /** The row: a slug, `slug@vN`, a chunk id, or a numeric id. */
  ref: string;
  field: string;
  secret_kind: string;
  fingerprint: string;
  /** 1-based line in a text field; null for JSON fields. */
  line: number | null;
}

export interface SecretAuditResult {
  run_id: number | null;
  scan_version: number;
  started_at: string;
  finished_at: string;
  source_id: string | null;
  kinds: AuditStore[];
  /** Stores left out because they carry no source column and a source was given. */
  skipped_kinds: AuditStore[];
  applied: boolean;
  rows_scanned: number;
  rows_affected: number;
  hits_total: number;
  by_kind: Record<string, number>;
  by_secret_kind: Record<string, number>;
  code_chunks_affected: number;
  /** Rows rewritten under `apply`. */
  rows_rewritten: number;
  /**
   * Live pages rewritten under `apply` whose search mirror then failed: the
   * new version holds the redacted text, the search copy still the old one,
   * which the next run finds again in `chunks`. Counted in rows_rewritten too.
   */
  mirror_failed: number;
  hits: SecretAuditHit[];
  hits_truncated: boolean;
  /** Transcript lane only: the pages with a hit, by slug (hits are not listed there). */
  slugs: string[];
  /** Rows an `apply` could not rewrite, by store and ref (no text). */
  errors: string[];
  /**
   * JSON fields where a redacted object key landed on a key the object already
   * had. Both values are kept: the redacted one moves to a `~2`, `~3`... suffix.
   */
  key_collisions: Array<{ kind: AuditStore; ref: string; field: string }>;
  /** Job payloads are counted only: neither row details nor rewrites are permitted. */
  jobs: {
    rows_scanned: number; rows_affected: number; hits_total: number; hits_withheld: number;
    by_status: Record<string, number>; by_secret_kind: Record<string, number>;
  };
}

export interface SecretAuditOptions {
  sourceId?: string;
  kinds?: AuditStore[];
  apply?: boolean;
  /** Most hits listed in the result; the counts always cover every hit. Default 500. */
  limit?: number;
  now?: () => Date;
  /** Test seam for the page re-mirror. */
  mirror?: Pick<MirrorPageOptions, "embedFn" | "contextualLlmFn">;
  /** Rescan live agent transcripts only, with the transcript rules (see the module comment). */
  lane?: "transcripts";
  /** Transcript lane: the slug prefixes to read, each ending in `/`. Default `transcripts/`. */
  slugPrefixes?: string[];
}

export const TRANSCRIPT_LANE_PREFIXES: readonly string[] = ["transcripts/"];
/** Connector pages keep none: their provider's text is not the operator's. */
const NO_ORIGINALS: ReadonlyMap<string, SecretOriginal> = new Map();
/** A claimed value at least this long is redacted where the reported slug repeats it, like the scanner's echo pass. */
const SLUG_ECHO_MIN = 8;

interface StoreSpec {
  store: AuditStore;
  /** FROM clause; the audited table is aliased `t`. */
  from: string;
  /** Keyset columns, in order, as `t.<col>`. */
  keys: string[];
  text: string[];
  json: string[];
  sourceCol: string | null;
  extra?: string;
}

const SPECS: Record<AuditStore, StoreSpec> = {
  pages: {
    store: "pages",
    from: "pages t",
    keys: ["slug"],
    text: ["title", "markdown_body"],
    json: ["compiled_truth"],
    sourceCol: "source_id",
    // scope: upstream the audit scopes the page `t`; its versions share its slug
    extra: `t.type, t.source_id, t.deleted_at::text AS deleted_at, ${connectorPageSql("t")} AS is_connector,
            (SELECT COALESCE(MAX(v.version_n), 0)::int FROM page_versions v WHERE v.slug = t.slug) AS version_n`,
  },
  page_versions: {
    store: "page_versions",
    from: "page_versions t",
    keys: ["slug", "version_n"],
    text: ["body_snapshot"],
    json: ["compiled_truth_snapshot"],
    sourceCol: "source_id",
    extra: `t.source_id, EXISTS (SELECT 1 FROM pages p WHERE p.slug = t.slug AND ${connectorPageSql("p")}) AS is_connector`,
  },
  entity_facts: { store: "entity_facts", from: "entity_facts t", keys: ["id"], text: ["fact", "context"], json: [], sourceCol: "source_id" },
  timeline_events: { store: "timeline_events", from: "timeline_events t", keys: ["id"], text: ["event", "detail"], json: [], sourceCol: "source_id" },
  synth_atoms: { store: "synth_atoms", from: "synth_atoms t", keys: ["id"], text: ["title", "body", "source_quote", "lesson"], json: [], sourceCol: null },
  synth_takes: { store: "synth_takes", from: "synth_takes t", keys: ["id"], text: ["claim_text"], json: [], sourceCol: null },
  synth_take_grades: { store: "synth_take_grades", from: "synth_take_grades t", keys: ["id"], text: ["reasoning"], json: [], sourceCol: null },
  synth_concepts: { store: "synth_concepts", from: "synth_concepts t", keys: ["id"], text: ["title", "narrative"], json: [], sourceCol: null },
  synth_contradictions: { store: "synth_contradictions", from: "synth_contradictions t", keys: ["id"], text: ["a_text", "b_text"], json: [], sourceCol: "source_id" },
  chunks: {
    store: "chunks",
    from: "chunks t LEFT JOIN documents d ON d.id = t.document_id",
    keys: ["id"],
    text: ["content", "doc_comment"],
    json: [],
    sourceCol: "source_id",
    extra: `COALESCE(d.frontmatter->>'kind' = 'code', false) AS is_code`,
  },
  raw_data: { store: "raw_data", from: "raw_data t", keys: ["id"], text: [], json: ["data"], sourceCol: null },
  jobs: { store: "jobs", from: "jobs t", keys: ["id"], text: [], json: ["payload"], sourceCol: null, extra: "t.status" },
};

export function isAuditStore(value: string): value is AuditStore {
  return (AUDIT_STORES as readonly string[]).includes(value);
}

/** Group 1: the fingerprint. */
const MARKER = new RegExp(String.raw`\[REDACTED:[a-z0-9-]{1,64}:(${MARKER_FINGERPRINT})\]`, "g");

function markerCounts(line: string): Map<string, number> {
  const m = new Map<string, number>();
  for (const hit of line.matchAll(MARKER)) m.set(hit[0], (m.get(hit[0]) ?? 0) + 1);
  return m;
}

/**
 * The line each finding landed on. The scan keeps line numbers (a key block
 * becomes its marker plus the newlines it spanned), so a marker on output line
 * n that line n of the stored text did not already carry is a new hit there.
 */
function findingLines(before: string, after: string, findings: SecretFinding[]): Array<number | null> {
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length !== b.length) return findings.map(() => null);
  const queues = new Map<string, number[]>();
  for (let i = 0; i < b.length; i++) {
    if (!b[i]!.includes("[REDACTED:")) continue;
    const had = markerCounts(a[i]!);
    for (const [marker, n] of markerCounts(b[i]!)) {
      const fresh = n - (had.get(marker) ?? 0);
      for (let k = 0; k < fresh; k++) {
        const q = queues.get(marker) ?? [];
        q.push(i + 1);
        queues.set(marker, q);
      }
    }
  }
  return findings.map((f) => queues.get(`[REDACTED:${f.kind}:${f.fingerprint}]`)?.shift() ?? null);
}

interface FieldScan {
  value: unknown;
  hits: Array<{ field: string; secret_kind: string; fingerprint: string; line: number | null }>;
  /** Redacted object keys that had to be suffixed to keep another key's value. */
  keyCollisions?: number;
}

function scanTextWith(text: string, field: string, echo: EchoDictionary | false, allow: ReadonlySet<string>, highEntropy: boolean, transcriptRules = false): FieldScan {
  const r = scanSecrets(text, allow, { echo, preserveLines: true, highEntropy, transcriptRules });
  if (r.findings.length === 0) return { value: text, hits: [] };
  const lines = findingLines(text, r.text, r.findings);
  return {
    value: r.text,
    hits: r.findings.map((f, i) => ({ field, secret_kind: f.kind, fingerprint: f.fingerprint, line: lines[i] ?? null })),
  };
}

function scanJsonWith(value: unknown, field: string, echo: EchoDictionary | false, allow: ReadonlySet<string>, highEntropy: boolean, transcriptRules = false): FieldScan {
  const hits: FieldScan["hits"] = [];
  let keyCollisions = 0;
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") {
      const r = scanSecrets(v, allow, { echo, highEntropy, transcriptRules });
      for (const f of r.findings) hits.push({ field, secret_kind: f.kind, fingerprint: f.fingerprint, line: null });
      return r.text;
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") {
      const entries = Object.entries(v).map(([k, inner]) => {
        const key = walk(k) as string;
        return { key, redacted: key !== k, value: walk(inner) };
      });
      // Keys left as they were go in first, so a redacted key can never take
      // another key's slot: a redacted key that lands on a taken name gets the
      // first free `~n` suffix, and both values survive.
      const out: Record<string, unknown> = {};
      for (const e of entries) if (!e.redacted) out[e.key] = e.value;
      for (const e of entries) {
        if (!e.redacted) continue;
        let key = e.key;
        if (Object.hasOwn(out, key)) {
          keyCollisions += 1;
          let n = 2;
          while (Object.hasOwn(out, `${e.key}~${n}`)) n += 1;
          key = `${e.key}~${n}`;
        }
        out[key] = e.value;
      }
      return out;
    }
    return v;
  };
  const out = walk(value);
  return { value: hits.length > 0 ? out : value, hits, ...(keyCollisions > 0 ? { keyCollisions } : {}) };
}

function parseJson(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

type Row = Record<string, unknown>;

/** `slug` is the slug as reported: redacted when it carries a credential itself. */
function refOf(spec: StoreSpec, row: Row, slug: string | undefined): string {
  if (spec.store === "page_versions") return `${slug ?? String(row.slug)}@v${String(row.version_n)}`;
  if (slug !== undefined) return slug;
  return String(row[spec.keys[0]!]);
}

/** Error text without the message: a driver error can quote the row it failed on. */
function errorTag(e: unknown): string {
  const code = (e as { code?: unknown })?.code;
  if (typeof code === "string" && code.length > 0) return code;
  return e instanceof Error ? e.name : "error";
}

async function fetchBatch(engine: Engine, spec: StoreSpec, cursor: unknown[] | null, sourceId: string | undefined, lanePrefixes?: readonly string[]): Promise<Row[]> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (lanePrefixes) {
    params.push([...lanePrefixes]);
    where.push(`t.deleted_at IS NULL AND NOT ${connectorPageSql("t")}
      AND EXISTS (SELECT 1 FROM unnest($${params.length}::text[]) AS lp(prefix) WHERE left(t.slug, length(lp.prefix)) = lp.prefix)`);
  }
  if (cursor) {
    const placeholders = cursor.map((v) => {
      params.push(v);
      return `$${params.length}`;
    });
    where.push(`(${spec.keys.map((k) => `t.${k}`).join(", ")}) > (${placeholders.join(", ")})`);
  }
  if (sourceId !== undefined && spec.sourceCol) {
    params.push(sourceId);
    where.push(`t.${spec.sourceCol} = $${params.length}`);
  }
  const cols = [...spec.keys, ...spec.text, ...spec.json].map((c) => `t.${c}`);
  if (spec.extra) cols.push(spec.extra);
  params.push(BATCH);
  const r = await engine.query<Row>(
    `SELECT ${cols.join(", ")}
       FROM ${spec.from}
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY ${spec.keys.map((k) => `t.${k}`).join(", ")}
      LIMIT $${params.length}`,
    params,
  );
  return r.rows;
}

/**
 * Rewrite one row with its redacted fields: `rewritten`, `moved` when the row
 * changed since the scan, or `mirror_failed` when a live page got its new
 * version but its search mirror (which still holds the old text) did not.
 * `ref` is the row as reports name it, its slug redacted.
 */
async function applyRow(
  storage: Storage,
  spec: StoreSpec,
  row: Row,
  next: Record<string, unknown>,
  opts: SecretAuditOptions,
  ref: string,
  originals: ReadonlyMap<string, SecretOriginal>,
): Promise<"rewritten" | "moved" | "mirror_failed"> {
  const engine = storage.engine();
  if (spec.store === "pages" && row.deleted_at === null) {
    const truth = (next.compiled_truth ?? parseJson(row.compiled_truth) ?? {}) as Record<string, unknown>;
    const put = await putPage(storage, {
      secretOriginals: originals,
      // A neutralized page stays neutralized: the redaction changes text the importer already wrapped. Not when
      // its carried fence would bring the redacted value back: the credential goes first.
      ...(truth[OUTSIDE_NEUTRALIZED] === 1 && carriedFenceProblem(row, next, truth) === null ? { outsideText: true as const } : {}),
      slug: String(row.slug),
      type: String(row.type),
      allowAdHocType: true,
      title: (next.title ?? row.title ?? undefined) as string | undefined,
      markdown_body: String(next.markdown_body ?? row.markdown_body ?? ""),
      allowEmptyBody: true,
      compiled_truth: truth,
      written_by: "secrets-audit",
      expectedVersion: Number(row.version_n),
    });
    const mirrored = await mirrorPage(
      storage,
      {
        slug: String(row.slug),
        title: (next.title ?? row.title ?? null) as string | null,
        markdown_body: String(next.markdown_body ?? row.markdown_body ?? ""),
        content_hash: put.content_hash,
        source_id: row.source_id as string | null,
      },
      { remote: false, timingLabel: "secrets-audit", logLabel: ref, ...(opts.mirror ?? {}) },
    );
    return mirrored ? "rewritten" : "mirror_failed";
  }
  const fields = Object.keys(next);
  const params: unknown[] = [];
  const sets = fields.map((f) => {
    const isJson = spec.json.includes(f);
    params.push(isJson ? JSON.stringify(next[f]) : next[f]);
    return `${f} = $${params.length}${isJson ? "::text::jsonb" : ""}`;
  });
  if (spec.store === "page_versions") sets.push("scrubbed_at = now()");
  if (spec.store === "pages" && typeof next.markdown_body === "string") {
    params.push(createHash("sha256").update(next.markdown_body, "utf8").digest("hex"));
    sets.push(`content_hash = $${params.length}`);
  }
  const guards = spec.keys.map((k) => {
    params.push(row[k]);
    return `${k} = $${params.length}`;
  });
  // A page restored since the scan is live again: it needs a new version and
  // a re-mirror, which the next run gives it.
  if (spec.store === "pages") guards.push("deleted_at IS NOT NULL");
  // Only if the row still holds what was scanned: a concurrent edit wins.
  for (const f of fields) {
    const isJson = spec.json.includes(f);
    params.push(isJson ? JSON.stringify(parseJson(row[f])) : row[f]);
    guards.push(`${f} IS NOT DISTINCT FROM $${params.length}${isJson ? "::text::jsonb" : ""}`);
  }
  const table = spec.from.split(" ")[0]!;
  const sql = `UPDATE ${table} SET ${sets.join(", ")} WHERE ${guards.join(" AND ")}`;
  if (spec.store === "pages" || spec.store === "page_versions") {
    return engine.transaction(async (tx) => {
      await lockPageSlugs(tx, String(row.slug));
      const r = await tx.query<{ ok: number }>(`${sql} RETURNING 1 AS ok`, params);
      if (r.rows.length === 0) return "moved";
      const truth = next.compiled_truth ?? next.compiled_truth_snapshot;
      await sealPageOriginals(tx, {
        slug: String(row.slug),
        sourceId: String(row.source_id),
        fields: {
          body: String(next.markdown_body ?? next.body_snapshot ?? ""),
          title: String(next.title ?? ""),
          truth: truth === undefined ? "" : JSON.stringify(truth),
        },
      }, originals);
      return "rewritten";
    });
  }
  const r = await engine.query<{ ok: number }>(`${sql} RETURNING 1 AS ok`, params);
  return r.rows.length > 0 ? "rewritten" : "moved";
}

function lanePrefixesOf(prefixes: readonly string[] | undefined): string[] {
  const out = prefixes && prefixes.length > 0 ? [...new Set(prefixes)] : [...TRANSCRIPT_LANE_PREFIXES];
  for (const p of out) {
    if (!/^[a-z0-9][\w.-]*(?:\/[a-z0-9][\w.-]*)*\/$/i.test(p)) {
      throw new OperationError("invalid_params", `slug prefix '${p}' is not a slug path ending in '/'`, "Name prefixes such as transcripts/ or agents/.");
    }
  }
  return out.sort();
}

/**
 * Why the redacted body of a neutralized page cannot be written as one, or
 * null. Such a page is written with its fences carried forward from the stored
 * body: a fence the redaction changed would come back as it was.
 */
function carriedFenceProblem(row: Row, next: Record<string, unknown>, truth: Record<string, unknown>): string | null {
  if (typeof next.markdown_body !== "string") return null;
  try {
    const carried = carryForwardFences({ slug: String(row.slug), markdown_body: String(row.markdown_body ?? ""), compiled_truth: truth }, next.markdown_body);
    return carried === next.markdown_body ? null : "a fence it carries forward holds redacted text";
  } catch {
    return "its fences cannot be carried";
  }
}

/**
 * Why a transcript-lane rewrite is not safe, or null. Each field's new text,
 * with every new marker replaced by the original it stands for, must give the
 * stored text back exactly: then the markers cover only the values the store
 * keeps, and nothing else of the page changed.
 */
function laneUnproven(row: Row, next: Record<string, unknown>, originals: ReadonlyMap<string, SecretOriginal>, spec: StoreSpec): string | null {
  const truth = (next.compiled_truth ?? parseJson(row.compiled_truth) ?? {}) as Record<string, unknown>;
  const fence = truth[OUTSIDE_NEUTRALIZED] === 1 ? carriedFenceProblem(row, next, truth) : null;
  if (fence !== null) return fence;
  for (const [field, value] of Object.entries(next)) {
    const json = spec.json.includes(field);
    const before = json ? JSON.stringify(parseJson(row[field])) : String(row[field] ?? "");
    const after = json ? JSON.stringify(value) : String(value);
    if (json ? !jsonRestores(before, after, originals) : restoreMarkers(before, after, originals) !== before) {
      return `the redacted ${field} does not restore to the stored text`;
    }
  }
  return null;
}

/** `after` with every marker `before` did not already hold put back to its original; a key block takes back the newlines it kept. */
function restoreMarkers(before: string, after: string, originals: ReadonlyMap<string, SecretOriginal>): string {
  const held = new Set([...before.matchAll(MARKER)].map((m) => m[0]));
  const parts: string[] = [];
  let at = 0;
  for (const m of after.matchAll(MARKER)) {
    const original = originals.get(m[1]!);
    if (!original || held.has(m[0])) continue;
    let end = m.index + m[0].length;
    if (original.kind === "private-key") end += original.value.split("\n").length - 1;
    parts.push(after.slice(at, m.index), original.value);
    at = end;
  }
  parts.push(after.slice(at));
  return parts.join("");
}

/** JSON strings are compared after decoding, where a marker replaced exactly one value. */
function jsonRestores(before: string, after: string, originals: ReadonlyMap<string, SecretOriginal>): boolean {
  const walk = (b: unknown, a: unknown): boolean => {
    if (typeof b === "string" && typeof a === "string") return restoreMarkers(b, a, originals) === b;
    if (Array.isArray(b) && Array.isArray(a)) return b.length === a.length && b.every((v, i) => walk(v, a[i]));
    if (b !== null && a !== null && typeof b === "object" && typeof a === "object") {
      const bk = Object.keys(b);
      const ak = Object.keys(a);
      return bk.length === ak.length && ak.every((k, i) => restoreMarkers(bk[i]!, k, originals) === bk[i] &&
        walk((b as Record<string, unknown>)[bk[i]!], (a as Record<string, unknown>)[k]));
    }
    return b === a;
  };
  return walk(JSON.parse(before), JSON.parse(after));
}

/**
 * Scan the stored text of every selected store. Never returns, logs or stores
 * a matched value; `apply` rewrites what it found.
 */
export async function auditStoredSecrets(storage: Storage, opts: SecretAuditOptions = {}): Promise<SecretAuditResult> {
  const engine = storage.engine();
  const now = opts.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const lane = opts.lane === "transcripts";
  const lanePrefixes = lane ? lanePrefixesOf(opts.slugPrefixes) : undefined;
  if (lane && opts.apply && loadKek().kek === null) {
    throw new OperationError(
      "invalid_params",
      "the transcript audit keeps every original it redacts, and no connector key is loaded",
      "Set MEMRAIN_CONNECTOR_KEK or MEMRAIN_CONNECTOR_KEK_FILE, then run the apply again.",
    );
  }
  const laneAllow = new Map<string, Set<string>>();
  const requested = lane ? (["pages"] as AuditStore[])
    : opts.kinds && opts.kinds.length > 0 ? AUDIT_STORES.filter((k) => opts.kinds!.includes(k)) : [...AUDIT_STORES];
  const kinds = opts.sourceId === undefined ? requested : requested.filter((k) => SPECS[k].sourceCol !== null);
  const skipped = requested.filter((k) => !kinds.includes(k));
  const limit = opts.limit ?? DEFAULT_HIT_LIMIT;
  const allowEnv = allowedFingerprints();
  const highEntropy = switchedOn("MEMRAIN_SECRET_SCAN_HIGH_ENTROPY");
  const echoOn = switchedOn("MEMRAIN_SECRET_SCAN_ECHO");

  // A lane run that skips one of the default prefixes is recorded as partial,
  // so the doctor never counts it as having audited every transcript.
  const laneName = !lanePrefixes ? null
    : TRANSCRIPT_LANE_PREFIXES.every((p) => lanePrefixes.includes(p)) ? "transcripts" : "transcripts:partial";
  const run = await engine.query<{ id: number }>(
    `INSERT INTO secret_audit_runs (scan_version, started_at, source_id, kinds, applied, lane)
     VALUES ($1, $2, $3, $4::text[], $5, $6) RETURNING id`,
    [SECRET_SCAN_VERSION, startedAt, opts.sourceId ?? null, kinds, opts.apply === true, laneName],
  );
  const runId = run.rows[0]?.id !== undefined ? Number(run.rows[0].id) : null;

  const result: SecretAuditResult = {
    run_id: runId,
    scan_version: SECRET_SCAN_VERSION,
    started_at: startedAt,
    finished_at: startedAt,
    source_id: opts.sourceId ?? null,
    kinds,
    skipped_kinds: skipped,
    applied: opts.apply === true,
    rows_scanned: 0,
    rows_affected: 0,
    hits_total: 0,
    by_kind: {},
    by_secret_kind: {},
    code_chunks_affected: 0,
    rows_rewritten: 0,
    mirror_failed: 0,
    hits: [],
    hits_truncated: false,
    slugs: [],
    errors: [],
    key_collisions: [],
    jobs: { rows_scanned: 0, rows_affected: 0, hits_total: 0, hits_withheld: 0, by_status: {}, by_secret_kind: {} },
  };

  for (const store of kinds) {
    const spec = SPECS[store];
    let cursor: unknown[] | null = null;
    for (;;) {
      const rows = await fetchBatch(engine, spec, cursor, opts.sourceId, lanePrefixes);
      if (rows.length === 0) break;
      for (const row of rows) {
        cursor = spec.keys.map((k) => row[k]);
        result.rows_scanned += 1;
        if (store === "jobs") result.jobs.rows_scanned += 1;
        // One echo dictionary per row, shared by its fields, as on the write path.
        const echo: EchoDictionary | false = echoOn ? new Map() : false;
        let allow = allowEnv;
        const originals = new Map<string, SecretOriginal>();
        if (lane) {
          const src = String(row.source_id);
          if (!laneAllow.has(src)) laneAllow.set(src, new Set([...allowEnv, ...await allowedSecretFingerprints(engine, src)]));
          allow = laneAllow.get(src)!;
        }
        const scanText = (text: string, field: string, e: EchoDictionary | false, a: ReadonlySet<string>, he: boolean): FieldScan =>
          withSecretOriginals({ originals, allow: new Set() }, () => scanTextWith(text, field, e, a, he, lane));
        const scanJson = (value: unknown, field: string, e: EchoDictionary | false, a: ReadonlySet<string>, he: boolean): FieldScan =>
          withSecretOriginals({ originals, allow: new Set() }, () => scanJsonWith(value, field, e, a, he, lane));
        const next: Record<string, unknown> = {};
        const hits: FieldScan["hits"] = [];
        const collidedFields: string[] = [];
        // Echo-dictionary size when each text field was scanned: a field
        // scanned before a later field claimed a value is swept again below.
        const echoSizeAt = new Map<string, number>();
        const jsonEchoSizeAt = new Map<string, number>();
        // A slug is the row's key and every link's target: it is reported,
        // never rewritten, and the report names the row by its redacted form.
        let slugRef: string | undefined;
        let slugHit = false;
        if (spec.keys.includes("slug") && typeof row.slug === "string") {
          const s = scanText(row.slug, "slug", echo, allow, highEntropy);
          slugRef = s.value as string;
          slugHit = s.hits.length > 0;
          hits.push(...s.hits);
        }
        for (const f of spec.text) {
          const v = row[f];
          if (typeof v !== "string" || v.length === 0) continue;
          const s = scanText(v, f, echo, allow, highEntropy);
          if (s.hits.length > 0) next[f] = s.value;
          hits.push(...s.hits);
          echoSizeAt.set(f, echo ? echo.size : 0);
        }
        for (const f of spec.json) {
          const v = parseJson(row[f]);
          if (v === null || v === undefined) continue;
          // Taken before the walk: its strings are scanned one at a time, so a
          // string walked before a later one in the same field claimed a value
          // needs the second pass too.
          jsonEchoSizeAt.set(f, echo ? echo.size : 0);
          const s = scanJson(v, f, echo, allow, highEntropy);
          if (s.hits.length > 0) next[f] = s.value;
          hits.push(...s.hits);
          if (s.keyCollisions) collidedFields.push(f);
        }
        if (echo) {
          for (const [f, size] of echoSizeAt) {
            if (echo.size === size) continue;
            // Markers are never claimed again, so only the late echoes are new.
            const current = (next[f] ?? row[f]) as string;
            const s = scanText(current, f, echo, allow, highEntropy);
            if (s.hits.length > 0) next[f] = s.value;
            hits.push(...s.hits);
          }
          for (const [f, size] of jsonEchoSizeAt) {
            if (echo.size === size) continue;
            const s = scanJson(next[f] ?? parseJson(row[f]), f, echo, allow, highEntropy);
            if (s.hits.length > 0) next[f] = s.value;
            hits.push(...s.hits);
            if (s.keyCollisions && !collidedFields.includes(f)) collidedFields.push(f);
          }
        }
        // The slug was scanned first: a value a later field claimed may sit in it too. Every
        // claimed value is checked, not only the capped echo dictionary; the echo floor applies.
        if (typeof slugRef === "string") {
          for (const o of [...originals.values()].sort((x, y) => y.value.length - x.value.length)) {
            if (o.value.length < SLUG_ECHO_MIN || !slugRef.includes(o.value)) continue;
            slugRef = slugRef.split(o.value).join(`[REDACTED:${o.kind}:${o.fingerprint}]`);
            slugHit = true;
          }
        }
        if (hits.length === 0) continue;
        const ref = refOf(spec, row, slugRef);
        result.rows_affected += 1;
        result.hits_total += hits.length;
        result.by_kind[store] = (result.by_kind[store] ?? 0) + hits.length;
        if (store === "jobs") {
          result.jobs.rows_affected += 1;
          result.jobs.hits_total += hits.length;
          const status = String(row.status);
          result.jobs.by_status[status] = (result.jobs.by_status[status] ?? 0) + hits.length;
          for (const h of hits) {
            result.by_secret_kind[h.secret_kind] = (result.by_secret_kind[h.secret_kind] ?? 0) + 1;
            result.jobs.by_secret_kind[h.secret_kind] = (result.jobs.by_secret_kind[h.secret_kind] ?? 0) + 1;
          }
          if (opts.apply) result.jobs.hits_withheld += hits.length;
          continue;
        }
        if (store === "chunks" && row.is_code === true) result.code_chunks_affected += 1;
        for (const field of collidedFields) result.key_collisions.push({ kind: store, ref, field });
        for (const h of hits) {
          result.by_secret_kind[h.secret_kind] = (result.by_secret_kind[h.secret_kind] ?? 0) + 1;
          if (lane) continue;
          if (result.hits.length < limit) result.hits.push({ kind: store, ref, ...h });
          else result.hits_truncated = true;
        }
        if (lane) result.slugs.push(ref);
        if (!opts.apply) continue;
        if (slugHit) result.errors.push(`${store} ${ref}: its slug carries a credential; the audit never renames a page`);
        if (Object.keys(next).length === 0) continue;
        if (lane) {
          const unproven = laneUnproven(row, next, originals, spec);
          if (unproven !== null) {
            result.errors.push(`${store} ${ref}: ${unproven}; not rewritten`);
            continue;
          }
        }
        try {
          const outcome = await applyRow(storage, spec, row, next, opts, ref, row.is_connector === true ? NO_ORIGINALS : originals);
          if (outcome !== "moved") {
            result.rows_rewritten += 1;
            if (outcome === "mirror_failed") result.mirror_failed += 1;
            await logIngest(engine, {
              source_type: "secret-audit-redacted",
              source_ref: `${store}:${ref}`,
              summary: describeFindings(hits.map((h) => ({ kind: h.secret_kind, fingerprint: h.fingerprint }))),
              ...(typeof row.source_id === "string" && row.source_id.length > 0 ? { source_id: row.source_id } : {}),
            });
          } else {
            result.errors.push(`${store} ${ref}: changed since it was scanned; run the audit again`);
          }
        } catch (e) {
          result.errors.push(`${store} ${ref}: rewrite failed (${errorTag(e)})`);
        }
      }
      if (rows.length < BATCH) break;
    }
  }

  result.finished_at = now().toISOString();
  if (result.jobs.hits_withheld > 0) {
    result.errors.push(`jobs: ${result.jobs.hits_withheld} hit(s) withheld; payload audit is count-only and never rewrites jobs`);
  }
  if (runId !== null) {
    await engine.query(
      `UPDATE secret_audit_runs
          SET finished_at = $2, rows_scanned = $3, rows_affected = $4, hits_total = $5,
              by_kind = $6::text::jsonb, by_secret_kind = $7::text::jsonb, code_chunks_affected = $8,
              rows_rewritten = $9, errors_total = $10
        WHERE id = $1`,
      [
        runId,
        result.finished_at,
        result.rows_scanned,
        result.rows_affected,
        result.hits_total,
        JSON.stringify(result.by_kind),
        JSON.stringify(result.by_secret_kind),
        result.code_chunks_affected,
        result.rows_rewritten,
        // A failed mirror leaves the old text in search chunks: the brain is not clean yet.
        result.errors.length + result.mirror_failed,
      ],
    );
  }
  return result;
}

export interface SecretAuditRunSummary {
  id: number;
  scan_version: number;
  started_at: string;
  finished_at: string;
  source_id: string | null;
  kinds: string[];
  applied: boolean;
  rows_affected: number;
  hits_total: number;
  code_chunks_affected: number;
  /** Rows an applied run could not rewrite, or rewrote with a failed search mirror. */
  errors_total: number;
}

/**
 * The latest finished whole-brain run: every store, no source filter. A
 * narrower run leaves part of the brain unscanned, so it cannot speak for it.
 */
export async function latestSecretAuditRun(engine: Engine): Promise<SecretAuditRunSummary | null> {
  return latestRun(engine, `source_id IS NULL AND kinds @> $1::text[] AND lane IS NULL`, [[...AUDIT_STORES]]);
}

/** The last finished transcript-lane audit over every source and the default prefixes, or null. */
export async function latestTranscriptLaneRun(engine: Engine): Promise<SecretAuditRunSummary | null> {
  return latestRun(engine, `lane = 'transcripts' AND source_id IS NULL`, []);
}

async function latestRun(engine: Engine, where: string, params: unknown[]): Promise<SecretAuditRunSummary | null> {
  const r = await engine.query<Record<string, unknown>>(
    // scope: operator-only audit run summaries for the doctor, counts only
    `SELECT id, scan_version, started_at::text AS started_at, finished_at::text AS finished_at,
            source_id, kinds, applied, rows_affected, hits_total, code_chunks_affected, errors_total
       FROM secret_audit_runs
      WHERE finished_at IS NOT NULL AND ${where}
      ORDER BY finished_at DESC, id DESC
      LIMIT 1`,
    params,
  );
  const row = r.rows[0];
  if (!row) return null;
  return {
    id: Number(row.id),
    scan_version: Number(row.scan_version),
    started_at: String(row.started_at),
    finished_at: String(row.finished_at),
    source_id: (row.source_id as string | null) ?? null,
    kinds: Array.isArray(row.kinds) ? (row.kinds as string[]) : [],
    applied: row.applied === true,
    rows_affected: Number(row.rows_affected),
    hits_total: Number(row.hits_total),
    code_chunks_affected: Number(row.code_chunks_affected),
    errors_total: Number(row.errors_total),
  };
}

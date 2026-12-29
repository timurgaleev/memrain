/**
 * Which speaker on a conversation page is the brain's owner, as the importer
 * that wrote the page knew it. The importer stamps `speaker_owner` into the
 * page's compiled truth: the owner's speaker label, the signal it rests on
 * (`basis`), how many turns carry that label and, when the importer knows it,
 * the member the import ran for. Only an importer that can show the turns are
 * the owner's own stamps it; every other page stays speaker-unknown.
 *
 * Compiled truth is something any writer can set, so the marker is honored
 * only at read time and only when:
 *   - its shape is valid (a known basis, a short single-line label, a whole
 *     turn count);
 *   - the page's live version was written by a trusted internal importer (the
 *     transcripts import or a connector sync), never through a credential: a
 *     remote or operator write records its principal in written_by_principal;
 *   - its member is the member the page's source belongs to (the member who
 *     holds it for her own connectors, or whose personal source it is, else
 *     the brain's owner member, or no member on a brain without one). A marker
 *     with no member stands for the brain's owner and is refused on a source
 *     another member holds.
 */
import type { Engine } from "./engine/interface.ts";
import { ownerMemberId } from "./brain-owner.ts";

export const SPEAKER_OWNER_KEY = "speaker_owner";
export const SPEAKER_OWNER_BASES = ["is_from_me", "gmail_sent", "session_user", "export_user"] as const;
export type SpeakerOwnerBasis = typeof SPEAKER_OWNER_BASES[number];
export const SPEAKER_LABEL_MAX_CHARS = 80;

export interface SpeakerOwnerMarker {
  label: string;
  basis: SpeakerOwnerBasis;
  turns: number;
  member?: string;
}

/** page_versions.written_by values of the importers trusted to stamp the marker. */
export const SPEAKER_OWNER_WRITERS: readonly string[] = ["transcripts-ingest"];
/** Connector syncs write as `connector-<provider>`. */
export const SPEAKER_OWNER_CONNECTOR_PREFIX = "connector-";

const MEMBER_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

/** A speaker label as the page body spells it, or null when it cannot be one. */
export function speakerOwnerLabel(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const label = raw.trim();
  if (!label || [...label].length > SPEAKER_LABEL_MAX_CHARS) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001F\u007F*():]/.test(label)) return null;
  return label;
}

/** The marker, or null when the value is not a valid one. */
export function parseSpeakerOwner(value: unknown): SpeakerOwnerMarker | null {
  const v = typeof value === "string" ? (() => { try { return JSON.parse(value) as unknown; } catch { return null; } })() : value;
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const record = v as Record<string, unknown>;
  const label = speakerOwnerLabel(record.label);
  const basis = SPEAKER_OWNER_BASES.find((b) => b === record.basis);
  const turns = record.turns;
  if (!label || !basis || typeof turns !== "number" || !Number.isSafeInteger(turns) || turns < 1) return null;
  if (record.member !== undefined && (typeof record.member !== "string" || !MEMBER_RE.test(record.member))) return null;
  return { label, basis, turns, ...(typeof record.member === "string" ? { member: record.member } : {}) };
}

/** The marker an importer stamps, or null when the owner spoke no turn under a usable label. */
export function buildSpeakerOwner(label: unknown, basis: SpeakerOwnerBasis, turns: number, member: string | null): SpeakerOwnerMarker | null {
  return parseSpeakerOwner({ label, basis, turns, ...(member ? { member } : {}) });
}

/**
 * The marker for one page's turns, in page order: each turn's rendered speaker
 * label and whether the source shows the owner wrote it. Every owner turn must
 * render under one label and no other turn under that label; anything else is
 * speaker-unknown.
 */
export function speakerOwnerFromTurns(
  turns: ReadonlyArray<{ label: string; owner: boolean }>,
  basis: SpeakerOwnerBasis,
  member: string | null,
): SpeakerOwnerMarker | null {
  const owned = turns.filter((t) => t.owner);
  const labels = new Set(owned.map((t) => t.label));
  if (labels.size !== 1) return null;
  const [label] = labels;
  if (turns.some((t) => !t.owner && t.label === label)) return null;
  return buildSpeakerOwner(label, basis, owned.length, member);
}

/** The member a source belongs to: the one holding it for her own connectors, else the one whose personal source it is. */
export function holderSql(source: string): string {
  return `COALESCE((SELECT ms.member_id FROM member_sources ms WHERE ms.source_id = ${source}),
                     (SELECT m.id FROM members m WHERE m.personal_source_id = ${source} AND m.status <> 'removed' ORDER BY m.id LIMIT 1))`;
}

/** Whether a handover gave a leaver's personal source to a member other than the owner (`owner`: a placeholder): it has no holder, yet it is not the owner's. */
export function handedToMemberSql(source: string, owner: string): string {
  return `EXISTS (SELECT 1 FROM member_handovers t WHERE t.personal_source_id = ${source} AND t.policy = 'transfer' AND t.state = 'applied'
                     AND t.recipient_member_id IS DISTINCT FROM ${owner}::text)`;
}

/**
 * Whom a transcript import into `sourceId` stamps as the owner: the member the
 * source belongs to, else the brain's owner (`member: null`) on the `default`
 * source. Any other source is nobody's own (a project or team source a client
 * pushes into), so its pages get no marker: null.
 */
export async function transcriptImportOwner(engine: Pick<Engine, "query">, sourceId: string): Promise<{ member: string | null } | null> {
  const holder = await sourceHolder(engine, sourceId);
  return holder !== null ? { member: holder } : sourceId === "default" ? { member: null } : null;
}

export type SpeakerOwnerStatus = "trusted" | "absent" | "invalid" | "untrusted_writer" | "member_mismatch";
export interface SpeakerOwnerRead { slug: string; source_id: string; status: SpeakerOwnerStatus; marker: SpeakerOwnerMarker | null }

/**
 * The speaker-owner marker of one live page, with why it is or is not
 * honored. Only a `trusted` read carries a marker; every other status means
 * the page is speaker-unknown. Null when the page is not live.
 */
export async function readSpeakerOwner(engine: Pick<Engine, "query">, page: { slug: string; source_id: string }): Promise<SpeakerOwnerRead | null> {
  const r = await engine.query<{ marker: unknown; written_by: string | null; principal: string | null; holder: string | null }>(
    // scope: upstream the caller already read this page within its own scope
    `SELECT p.compiled_truth->'${SPEAKER_OWNER_KEY}' AS marker, v.written_by, v.written_by_principal AS principal,
            ${holderSql("p.source_id")} AS holder
       FROM pages p
       LEFT JOIN LATERAL (SELECT pv.written_by, pv.written_by_principal FROM page_versions pv
                           WHERE pv.slug = p.slug AND pv.source_id = p.source_id ORDER BY pv.version_n DESC LIMIT 1) v ON true
      WHERE p.slug = $1 AND p.source_id = $2 AND p.deleted_at IS NULL`,
    [page.slug, page.source_id],
  );
  const row = r.rows[0];
  if (!row) return null;
  const read = (status: SpeakerOwnerStatus, marker: SpeakerOwnerMarker | null = null): SpeakerOwnerRead =>
    ({ slug: page.slug, source_id: page.source_id, status, marker });
  if (row.marker === null || row.marker === undefined) return read("absent");
  const marker = parseSpeakerOwner(row.marker);
  if (!marker) return read("invalid");
  if (!speakerOwnerWriterTrusted(row.written_by, row.principal)) return read("untrusted_writer");
  if (!await speakerOwnerMemberHonored(engine, row.holder, marker.member ?? null)) return read("member_mismatch");
  return read("trusted", marker);
}

/** Whether a page version's writer may stamp the marker: a trusted importer, never a credential. */
export function speakerOwnerWriterTrusted(writtenBy: string | null, principal: string | null): boolean {
  const writer = writtenBy ?? "";
  return principal === null && (SPEAKER_OWNER_WRITERS.includes(writer) || writer.startsWith(SPEAKER_OWNER_CONNECTOR_PREFIX));
}

/**
 * Whether a marker for `member` (null: the brain's owner) is honored on a
 * source `holder` holds (null: no member holds it).
 */
export async function speakerOwnerMemberHonored(engine: Pick<Engine, "query">, holder: string | null, member: string | null): Promise<boolean> {
  if (holder !== null) return member === holder;
  return member === null || member === await ownerMemberId(engine);
}

/** The member a source belongs to (holderSql), or null. */
export async function sourceHolder(engine: Pick<Engine, "query">, sourceId: string): Promise<string | null> {
  // scope: upstream the caller names the source it already works in
  const r = await engine.query<{ holder: string | null }>(`SELECT ${holderSql("$1")} AS holder`, [sourceId]);
  return r.rows[0]?.holder ?? null;
}

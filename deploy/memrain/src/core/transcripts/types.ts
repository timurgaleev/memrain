/**
 * The transcript adapter seam. An adapter turns one vendor export into
 * sessions of plain messages; everything after that (secret redaction,
 * rendering, splitting, idempotent writes) is shared and format-blind.
 */
import type { SpeakerOwnerBasis } from "../speaker-owner.ts";

export const TRANSCRIPT_FORMATS = ["chatgpt", "claude-ai", "codex", "claude-code", "gemini-cli"] as const;
export type TranscriptFormat = (typeof TRANSCRIPT_FORMATS)[number];

/** Session logs written one JSON record per line, one file per session. */
export const JSONL_TRANSCRIPT_FORMATS: ReadonlySet<TranscriptFormat> = new Set(["codex", "claude-code", "gemini-cli"]);

/**
 * Session logs `transcripts push` and `POST /ingest` take. A Gemini CLI log
 * is not one: whether it is a sub-agent's shows partly in its path, which the
 * server never sees, so it is imported only by `transcripts ingest`.
 */
export const PUSH_TRANSCRIPT_FORMATS: ReadonlySet<TranscriptFormat> = new Set(["codex", "claude-code"]);

export function isTranscriptFormat(v: string): v is TranscriptFormat {
  return (TRANSCRIPT_FORMATS as readonly string[]).includes(v);
}

export interface TranscriptMessage {
  /** The vendor's own message id — provenance, never invented. */
  id: string;
  role: "user" | "assistant";
  /** Display name rendered in the turn header. */
  speaker: string;
  text: string;
  /** Epoch ms from the source, or null when the export carries none. */
  ts: number | null;
}

export interface TranscriptSession {
  format: TranscriptFormat;
  /** The vendor's conversation id. */
  id: string;
  title: string | null;
  /** Epoch ms of the conversation start from the source, or null. */
  startedAt: number | null;
  messages: TranscriptMessage[];
  /**
   * Turns the person took back (a rewind, an answer generated anew) or that
   * were never said (a summary that stood in for turns): a saved page loses
   * them. Any other turn a file no longer has stays saved.
   */
  removed?: TranscriptMessage[];
  /**
   * The session as releases before 2027 read the same file, when that differs.
   * Pages that hold it stay as they are until the conversation itself goes on:
   * written anew they would be embedded and read for facts again, for money.
   */
  earlier?: Omit<TranscriptSession, "format" | "id" | "removed" | "earlier">;
  origin?: "agent";
  /**
   * Set only when the source shows a person typed the user turns: an
   * interactive Claude Code or Codex session (`session_user`) or an
   * assistant's data export (`export_user`). The renderer then stamps
   * speaker_owner on the parts; anything driven by a program or another agent
   * leaves it unset and its pages speaker-unknown.
   */
  ownerBasis?: Extract<SpeakerOwnerBasis, "session_user" | "export_user">;
}

/**
 * Skip reason for a session log that carried assistant turns but not one user
 * turn: the shape a vendor renaming its user-turn record leaves behind. It is
 * drift, never a quiet import of half a conversation.
 */
export const USER_TURNS_MISSING = "user_turns_missing";

/**
 * Skip reason for a session log that has an id but no text turn: a session
 * opened and closed without a word, or one whose every turn was harness
 * traffic. Empty, not drift. A turn record the adapter could not read (an
 * unknown content block, an unknown Codex event kind) keeps the log drift. A
 * log whose user AND assistant record types were both renamed still looks
 * empty; {@link USER_TURNS_MISSING} catches the common partial rename.
 */
export const EMPTY_SESSION = "empty_session";

export interface SkippedSession {
  index: number;
  id?: string;
  reason: string;
}

export interface AdapterResult {
  sessions: TranscriptSession[];
  skipped: SkippedSession[];
  /** Messages dropped inside kept sessions (system, tool, hidden, empty). */
  skippedMessages: number;
}

export interface TranscriptAdapter {
  format: TranscriptFormat;
  /** Cheap shape probe over the export's conversation items. */
  detect(items: readonly unknown[]): boolean;
  parse(items: readonly unknown[]): AdapterResult;
}

export interface TranscriptDiagnostics {
  format: TranscriptFormat | null;
  /** How the format was chosen. */
  detected_by: "override" | "detection" | "none";
  bytes: number;
  /** Conversation items found in the export container. */
  items: number;
  sessions: number;
  skipped: SkippedSession[];
  skippedMessages: number;
  /** Bytes were read but nothing usable came out: the export shape moved. */
  format_drift: boolean;
  /** Turns the person typed, a turn that is only pasted content left out. */
  user_turns: number;
  /** Sessions skipped as {@link USER_TURNS_MISSING}; any is drift. */
  user_turns_missing: number;
  /** Sessions skipped as {@link EMPTY_SESSION}; never drift on their own. */
  empty_sessions: number;
  /** JSONL input only: lines that were not valid JSON. */
  malformed_lines?: number;
  /** Directory input only: session files read. */
  files?: number;
}

export function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

/** Epoch seconds, epoch ms, or an ISO string → epoch ms; anything else null. */
export function toEpochMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return v > 1e11 ? Math.round(v) : Math.round(v * 1000);
  }
  if (typeof v === "string" && v.trim()) {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

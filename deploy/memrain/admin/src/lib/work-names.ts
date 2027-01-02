// Plain names for what the server calls its work: job kinds, the features the
// spend ledger books, the tools an app calls, job states and failures. An id
// with no name here is shown as words, never hidden.
// Kept free of DOM and React so the root test runner can load it.

import { daemonLabel } from "./automation.ts";
import { FEATURE_TEXT } from "./feature-text.ts";

const NAMES: Record<string, string> = {
  // Jobs
  "jobs.smoke_noop": "Self-test",
  chronicle_extract: "Write the daily diary",
  code_sweep: "Read the code folders",
  connector_revoke: "Hand back access to an account",
  ingest_capture: "Save sent-in text",
  page_mirror: "Copy pages to files",
  remediation: "Repair",
  subagent: "Helper run",
  telegram_update: "Answer a Telegram message",
  transcripts_ingest: "Read a conversation",
  webhook_voicenotes: "Save a VoiceNotes meeting",
  // What paid calls are for
  agent: "Helper run",
  chat: "Ask",
  contextual_llm: "Add context to search text",
  concepts: "Find topics",
  contradictions: "Find facts that disagree",
  conversation_facts_backfill: "Find facts in older pages",
  drift: "Outdated opinions",
  embedding: "Make text searchable",
  facts_extract: "Find facts",
  friction_propose: "Suggest fixes",
  image_ocr: "Read text in pictures",
  intent_classify: "Understand a search",
  models_probe: "Check that a model answers",
  query_expansion: "Search with more words",
  reasoning_llm: "Longer thinking",
  rerank_bedrock: "Put search results in better order",
  rerank_two_pass: "Put search results in better order",
  skillify: "Write a skill",
  skillopt: "Improve a skill", // removed feature, still named in old spend rows
  telegram_intent: "Understand a Telegram note",
  think: "Answer a question",
  utility_llm: "Small checks",
  // Paid background steps
  auto_think: "Answer your standing questions",
  chronicle: "Build the timeline",
  connector_facts: "Find facts in connected accounts",
  deep_synth: "Think through top topics",
  edge_contradictions: FEATURE_TEXT.contradictions.name,
  enrich_thin: "Expand short pages",
  patterns: "Find recurring themes",
  people_synthesis: "Write pages about people",
  reflections: "Reflect on recent conversations",
  // Tools an app calls
  add_fact: "Save a fact",
  add_tag: "Add a tag",
  add_timeline_event: "Add a timeline event",
  context_pack: "Get context to start with",
  entity_facts: "Read facts",
  extract_facts: "Find facts",
  forget_fact: "Forget a fact",
  page_append: "Add to a page",
  page_delete: "Delete a page",
  page_edit: "Change a page",
  page_get: "Open a page",
  page_list: "List pages",
  page_put: "Save a page",
  page_rename: "Rename a page",
  query: "Ask the search",
  recall: "Look up facts",
  search: "Search",
  search_exact: "Search for exact words",
  volunteer_context: "Get related pages",
  whoami: "Check the connection",
};

/** A job, a paid feature or a tool by its plain name. */
export function workName(id: string): string {
  const batch = id.endsWith(":batch") ? id.slice(0, -":batch".length) : null;
  if (batch !== null) return `${workName(batch)} (half price)`;
  // One feature is spelled with dashes in the ledger and with underscores in a setting's name.
  const key = id.replaceAll("-", "_");
  if (Object.hasOwn(NAMES, key)) return NAMES[key]!;
  const daemon = daemonLabel(id);
  if (daemon !== id) return daemon;
  const words = id.replace(/[_:.-]+/g, " ").trim();
  return words === "" ? id : words[0]!.toUpperCase() + words.slice(1);
}

const JOB_STATES: Record<string, string> = {
  pending: "Waiting", running: "Running", succeeded: "Done", failed: "Failed", cancelled: "Cancelled",
};
export const jobStateName = (s: string) => JOB_STATES[s] ?? workName(s);

const JOB_ERRORS: Record<string, string> = {
  unrecoverable: "It cannot work as asked, so it was not tried again.",
  refused: "The server refused it.",
  no_handler: "The feature it belongs to is off.",
  timeout: "It took too long.",
  stall: "The server restarted while it ran, more than once.",
  deferred: "The AI model was not answering. It is tried again by itself.",
  worker_shutdown: "The server was restarting. It is tried again by itself.",
  credential: "The server's sign-in to the AI provider has run out.",
  access: "The AI provider does not allow this server to use the model.",
  quota: "The AI provider's quota is used up.",
  throttle: "The AI provider asked to slow down.",
  model_not_found: "The AI model does not exist or is not switched on.",
  budget: "The spending limit was reached.",
  input_too_long: "The text was too long for the model.",
  unknown: "It failed for a reason Memrain does not know. The server log has the details.",
};
export const jobErrorText = (code: string) => JOB_ERRORS[code] ?? `It failed (${code.replaceAll("_", " ")}).`;

const OUTCOMES: Record<string, string> = {
  ok: "Worked", error: "Failed", halted: "Stopped, the provider was down", refused: "Refused by a limit",
  rejected: "Turned away by the provider, not charged",
};
export const outcomeName = (id: string) => OUTCOMES[id] ?? workName(id);

const RUN_OUTCOMES: Record<string, string> = {
  ok: "Worked", succeeded: "Worked", failed: "Failed", queued: "Started", already_queued: "Already running",
  paused: "Skipped: paused", auto_paused: "Paused after repeated failures", disabled: "Skipped: off", env_disabled: "Skipped: switched off on the server",
  no_handler: "Skipped: the feature it belongs to is off", no_brain_cap: "Skipped: no daily spending limit is set",
  bad_schedule: "Skipped: its schedule cannot be read", targets_failed: "Failed for some accounts",
  no_window: "Not due yet", window_too_old: "Skipped: too late for that run",
};
/** How a background task's last run ended; a message the server wrote in words stays as it is. */
export const runOutcome = (code: string) => RUN_OUTCOMES[code] ?? code;

/** Whose spend a ledger id is; an app's own id stays as it is. */
export function spenderName(id: string): string {
  if (id === "memrain_brain") return "Background work";
  if (id === "memrain_chat_operator") return "Your questions";
  if (id === "telegram:operator") return "Your Telegram notes";
  if (id === "webhook:voicenotes") return "Your VoiceNotes";
  const member = /^(memrain_chat_m_|telegram:member:|webhook:voicenotes:member:)(.+)$/.exec(id);
  if (member) {
    const what = member[1]!.startsWith("telegram") ? "Telegram notes" : member[1]!.startsWith("webhook") ? "VoiceNotes" : "questions";
    return `${member[2]}: ${what}`;
  }
  if (id.startsWith("connector:") || id.startsWith("connector-facts:")) return "A connected account";
  return id;
}

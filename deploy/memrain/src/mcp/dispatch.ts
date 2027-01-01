/**
 * MCP tool dispatcher — turns a `tools/call` request body into a call
 * against existing core functions. Returns MCP-shaped content blocks
 * (`{ type: "text", text: "..." }`).
 *
 * Error handling: any thrown error becomes an `isError: true` result
 * (per MCP spec) instead of a JSON-RPC error envelope. JSON-RPC errors
 * are reserved for protocol-level failures (malformed request etc.).
 */
import { noteAt } from "../core/own-text.ts";
import { andSourceScope, isNoGrant } from "../core/source-scope.ts";
import { gatherDiagnostics } from "../core/gather-degraded.ts";
import { findSections, headingList, PAGE_BODY_MAX_BYTES, pageBodyWindow } from "../core/page-window.ts";
import { resolveFactEntity, type EntityResolutionFeedback } from "../core/entity-resolve.ts";
import { oversizedResultError } from "../core/result-size.ts";
import { NO_LINK } from "../core/connectors/model.ts";
import { linkReaderOf, sourceLinks } from "../core/connectors/source-link.ts";
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { Storage } from "../core/storage.ts";
import {
  type AuthInfo,
  effectiveReadSourceIdsForIngress,
  effectiveTakesHolders,
  effectiveWriteSourceIdForIngress,
  tenantFailClosedEnabled,
  isNoSourceSentinel,
  NO_SOURCE_SENTINEL,
} from "../core/auth-info.ts";
import { hybridSearch, type SearchHit, type SearchOptions } from "../core/search/index.ts";
import { resolveSearchKnobs } from "../core/search/hybrid.ts";
import { readPageLines } from "../core/page-lines.ts";
import { checkExclusionLimits, dropExcludedRows, matchesExclusion, mergeExclusions, parseQueryOperators, parseSearchExclusions, type ParsedQueryOperators } from "../core/search/query-operators.ts";
import { filterHint, missingFromResults } from "../core/search/term-evidence.ts";
import { TERM_PAGE_COUNT_CAP, termPageCounts } from "../core/search/keyword.ts";
import { applyTokenBudget, estTokens } from "../core/search/token-budget.ts";
import { matchQueryFacts, supersededClaims, type QueryFactBounds } from "../core/facts-query-match.ts";
import { factTypesEnabled, readSlotHistory, type SlotHistory, type SlotReadScope } from "../core/fact-slots.ts";
import { frameExternal, frameMarkedContent, markChunkTrust, markExternalChunks, readExternalTrust, readTrustTiers } from "../core/trust-frame.ts";
import { meetsMinTrust, parseMinTrust, principalTier, type TrustTier } from "../core/trust-tier.ts";
import { runTakeMutation } from "../core/synthesis/takes-write-page.ts";
import { TAKE_STATES, type TakeState } from "../core/synthesis/take-horizon.ts";
import type { TakeFenceMutation } from "../core/synthesis/takes-write.ts";
import { publicSearchMeta, spendNotice, type SearchMeta } from "../core/search/search-meta.ts";
import { gradeConfidence } from "../core/search/confidence-grade.ts";
import { brokenLinkAdvisory, listWantedPages, type BrokenLinkAdvisory, type ListWantedPagesOptions } from "../core/wanted-links.ts";
import type { Evidence } from "../core/search/evidence.ts";
import { resolveDateBoundary, validatePageFilters, type PageFilters } from "../core/search/filters.ts";
import { indexDocument, indexFile } from "../core/indexer.ts";
import { findBacklinks } from "../core/backlinks.ts";
import {
  collectPerSourceHealth,
  operationalHealth,
  sharedBrainHealth,
} from "../core/source-health.ts";
import { isStatementTimeoutError } from "../core/retry.ts";
import { refuseIfPinned, StandingAnswerPinned } from "../core/synthesis/standing-questions.ts";
import {
  isWithinAllowedRoot,
  loadAllowedRootSpellings,
  PathGuardConfigError,
} from "../core/path_guard.ts";
import {
  logFriction,
  VALID_FRICTION_KINDS,
  type FrictionKind,
} from "../core/friction.ts";
import type { EntityType } from "../core/entities.ts";
import { makeCaptureCallback } from "../core/eval-capture.ts";
import {
  putPage,
  listPagesPage,
  pageFieldFilter,
  appendPage,
  deletePage,
  renamePage,
  restorePage,
  historyClosedByRules,
  revertPage,
  getPage,
  getPageExact,
  listPages,
  pageVersions,
  lockPageSlugs,
  isDiarySourcePath,
  type PageInput,
  type PutResult,
} from "../core/pages.ts";
import type { Engine } from "../core/engine/interface.ts";
import { isExcludedOrphanWriter } from "../core/orphan-policy.ts";
import { applyRecallBudget } from "../core/recall-budget.ts";
import {
  addLink,
  removeLink,
  graphNeighbors,
  graphQuery,
  traverseGraphPage,
  syncWikilinksForPage,
  syncVerbLinksForPage,
  slugifyTarget,
  stampLinksExtracted,
  type GraphNeighborsOptions,
  type GraphQueryOptions,
  type TraverseGraphOptions,
} from "../core/links.ts";
import { syncMentionsForPage } from "../core/gazetteer.ts";
import { syncTypedLinksForPage, typedLinksEnabled } from "../core/typed-links.ts";
import { syncAttendanceForPage } from "../core/attendance.ts";
import { bumpLastRetrievedAt } from "../core/last-retrieved.ts";
import { linkVerbInferEnabled } from "../core/link-verb-infer.ts";
import {
  mirrorPage,
  mirrorPageVerdict,
  removeGonePageFromSearch,
  isPageSourcePath,
} from "../core/page-index.ts";
import { applyQuarantineVisibility, quarantineContent, redactQuarantinePage } from "./quarantine-read.ts";
import { type QuarantineVerdict, readQuarantineVerdict } from "../core/quarantine.ts";
import { prunedVersionWithin } from "../core/page-version-prune.ts";
import { isCalendarDate } from "../core/effective-date.ts";
import { outputRedactionEnabled, redactToolResult } from "../core/output-redaction.ts";
import { capHitSnippets, pageSlugForHit, searchSnippetChars } from "../core/search/snippet-cap.ts";
import { withMatchingPassages } from "../core/search/page-passages.ts";
import { withChunkWindows } from "../core/search/chunk-windows.ts";
import { allowedFingerprints } from "../core/secret-scan.ts";
import { getChunksForPage, getChunksForSource } from "../core/chunks-read.ts";
import { resolveSlugs, slugReferenceCounts } from "../core/slug-resolve.ts";
import { searchExact } from "../core/search/exact.ts";
import { addTag, removeTag, getTags } from "../core/tags.ts";
import { relationalRecall } from "../core/search/relational-recall.ts";
import { relationalRecallLlm } from "../core/search/relational-llm.ts";
import { getLinksPage, listLinkSources } from "../core/links-read.ts";
import {
  findOrphans,
  listDeadLinks,
  findExperts,
  findContradictions,
  listProbedContradictions,
  findTrajectory,
  type FindOrphansOptions,
  type FindExpertsOptions,
  type FindContradictionsOptions,
  type FindTrajectoryOptions,
} from "../core/insights.ts";
import { getRecentSalience, findAnomalies } from "../core/usage-insights.ts";
import { recallFact, forgetFact } from "../core/facts-recall.ts";
import { brainIdentity } from "../core/identity.ts";
import { purgeDeletedPages } from "../core/pages-purge.ts";
import { daemonsForApp, daemonsStatus } from "../core/daemons/status.ts";
import { digestTimeZone } from "../core/digest/daemon.ts";
import { addDays, localDateTime, localDayStart } from "../core/daemons/cron.ts";
import { isDay } from "../core/telegram/intent.ts";
import { counterpartyKey } from "../core/loops/signals.ts";
import { closeLoop, isLoopType, reopenJudgedLoop, type LoopPerson, type OpenLoopRow, listLoops, SNOOZE_MAX_DAYS, snoozeLoop, LOOPS_MAX_SYNC_AGE_HOURS as WAITING_MAX_SYNC_AGE_HOURS, muteLoop, syncFreshness, type LoopStatus } from "../core/loops/store.ts";
import { queryRefine } from "../core/search/query-refine.ts";
import { countOutcome } from "../core/search/telemetry.ts";
import type { SupersededPass } from "../core/search/superseded.ts";
import { codeCallers, codeCallees, codeDefs, codeRefs } from "../core/code-graph.ts";
import { runRecursiveWalk } from "../core/code-walk.ts";
import { parseWindow, volunteerContext, volunteerUsageStats } from "../core/context/volunteer.ts";
import { buildContextPack, type ContextPackOpts } from "../core/context/context-pack.ts";
import {
  logVolunteerEventsFireAndForget,
  volunteerEventRowsFrom,
} from "../core/context/volunteer-events.ts";
import { runAdvisor } from "../core/advisor/run.ts";
import { getSkillDetail, listSkillCatalog } from "../core/skillpack/brain-resident.ts";
import { pageEditResponse, parsePageEdits } from "../core/page-edit.ts";
import { isPublicMcpToolForbidden } from "../http/public_guard.ts";
import { describeCaller, explainTools } from "./caller-capabilities.ts";
import { packsNeeded, requestTools, listedTools, toolPacksReport, unknownToolHint, type RequestToolsContext } from "./request-tools.ts";
import {
  listConcepts,
  listTakes,
  searchTakes,
  FEW_RESULTS,
  getCalibrationProfile,
  getTakesRecord,
  getTakesScorecard,
  getTakesCalibration,
} from "../core/synthesis/reads.ts";
import { isMeetingRecorder, isPageGroup, isPageKind, type PageKind } from "../core/meetings.ts";
import { listRecentTranscripts } from "../core/transcripts-read.ts";
import { setTakeStatus } from "../core/synthesis/takes.ts";
import { syncTakesForPage } from "../core/synthesis/takes-canon.ts";
import { VERSION } from "../version.ts";
import { reconcileFactsForPage } from "../core/facts-reconcile.ts";
import {
  factsExtractionEnabled,
  isFactsExtractionEligible,
  extractFactsForPage,
  extractFactsOnDemand,
} from "../core/facts-extract.ts";
import { modelReadOptedOut } from "../core/model-read-opt-out.ts";
import { getFactsQueue } from "../core/facts-queue.ts";
import {
  getTimelineForDate,
  getSince,
  getOnThisDay,
  getLastSeen,
} from "../core/chronicle.ts";
import {
  mergeOntologyFact,
  getLearnedTraits,
  getOntology,
  discoverOntologyDimensions,
  findOntologyConflicts,
} from "../core/ontology-facts.ts";
import { makeSlugResolver } from "../core/slug-canonicalize.ts";
import { pageKinds, typesOfNature, withAllWords } from "../core/kinds.ts";
import { applyKindChanges, planKindChanges, suggestKinds, type KindActor, type KindChange } from "../core/kinds-change.ts";
import { explainKind, kindsReport, type KindReader } from "../core/kinds-report.ts";
import { loadChronicleContext } from "../core/context/chronicle-context.ts";
import { renderTimelineNarrative } from "../core/chronicle/narrative.ts";
import { chronicleEnabled } from "../core/chronicle/config.ts";
import { isChronicleEligible } from "../core/chronicle/eligibility.ts";
import { chronicleExtractJobId, type chronicleJudgeKey } from "../core/chronicle/extract-events.ts";
import type {
  ChronicleTimelineOpts,
  OntologyConflict,
  OntologyObservationInput,
  OntologyReadOpts,
  OntologyValue,
} from "../core/chronicle/types.ts";
import {
  addTimelineEvent,
  getEntityTimeline,
  type ListTimelineOptions,
} from "../core/timeline.ts";
import { syncBodyTimelineForPage, type BodyTimelineSyncResult } from "../core/timeline-body.ts";
import {
  addFact,
  listFacts,
  listSupersessions,
  entityRecall,
  type ListFactsOptions,
  type ListSupersessionsOptions,
  type EntityRecallOptions,
} from "../core/facts.ts";
import { putRawData, getRawData } from "../core/raw-data.ts";
import { logIngest, getIngestLog, classifyFactsAbsorbError, writeFactsAbsorbLog } from "../core/ingest-log.ts";
import { Queue } from "../core/jobs/queue.ts";
import { spendPayload } from "../core/jobs/types.ts";
import { PAGE_MIRROR_JOB_KIND } from "../core/jobs/page-mirror-handler.ts";
import { isKnownJobKind, knownJobKinds } from "../core/jobs/handlers.ts";
import { getJobProgress } from "../core/jobs/lifecycle.ts";
import { runThink, type ThinkOptions, type ThinkResult } from "../core/synthesis/think.ts";
import {
  persistThinkSynthesis,
  saveThinkTake,
} from "../core/synthesis/think-persist.ts";
import { federatedReadScope, listSources, getSource, resolveSourceForPath, SOURCE_KINDS, type SourceKind } from "../core/sources.ts";
import { cacheStats } from "../core/search/query-cache.ts";
import { currentDocumentClock } from "../core/generation.ts";
import {
  readWorkerLock,
  DEFAULT_WORKER_LOCK_ID,
} from "../core/jobs/worker-lock.ts";
import {
  checkFederationHealth,
  checkOauthClientHealth,
  checkOauthClientHygiene,
  checkSourceRoutingHealth,
  checkDocumentIdDrift,
  type TenancyCheck,
} from "../core/doctor-oauth.ts";
import { couldNotCheck, worstStatus } from "../core/doctor-categories.ts";
import {
  checkStaleLocks,
  checkQueueHealth,
  checkRuntimeConfigOverlay,
  checkSchemaVersion,
  checkEmbeddingWidth,
  checkInvalidIndexes,
} from "../core/doctor-ops.ts";
import { checkConnectorHealth } from "../core/connectors/health.ts";
import {
  checkClientBudget,
  clientCapRefusal,
  currentSpendContext,
  runWithSpendClient,
} from "../core/budget.ts";
import { MODE_BUNDLES, isSearchMode } from "../core/search/mode.ts";
import { classifyIntentZeroLlm } from "../core/search/intent.ts";
import { fitAnswer, takeRowsCursor } from "./answer-fit.ts";
import { putPages } from "./page-batch.ts";
import { fetchPage, readPages } from "./page-reads.ts";
import { looksConceptShaped } from "../core/search/query-intent.ts";
import {
  cancelJob,
  getJob,
  listJobs,
  submitJob,
  type ListJobsOptions,
  type SubmitJobInput,
} from "../core/jobs/dag.ts";
// Public-ingress body redaction is shared with the REST routes via a
// neutral core module so neither ingress layer imports the other (an
// http/ import here created a module cycle).
import {
  redactBodies,
  redactBody,
  redactFacts,
  redactTimeline,
  redactBacklinks,
  redactJob,
  redactGraphLinks,
  publicReadBodiesAllowed,
  publicSafeErrorMessage,
} from "../core/public_redaction.ts";
import { databaseOperationError } from "../core/database-error.ts";
import { OperationError, PageNotFoundError, isOperationError } from "../core/operation-error.ts";
import { suggestSlugs } from "../core/slug-suggest.ts";
import { getBrainHotMemoryMeta, invalidateHotMemoryMeta } from "../core/hot-memory-meta.ts";
import { factInputMetadata, normalizeAddFactItems, runAddFactBatch } from "../core/facts-batch.ts";
import { replaceFact } from "../core/facts-replace.ts";
import { similarActiveAfterForget } from "../core/facts-similar-active.ts";
import { dayInZone, ReferenceDateError, resolveThinkTemporalContext, thinkTimeZone } from "../core/synthesis/think-temporal.ts";
import { MAX_REQUEST_ID_LEN, OPERATIONS, normalizeOptionalArgs, validateParams } from "./operations.ts";
import {
  claimWriteRequest,
  completeWriteRequest,
  releaseWriteRequest,
  writeRequestArgsHash,
  type WriteRequestKey,
} from "../core/write-requests.ts";
import { hasScope } from "../core/scope.ts";
import { insufficientScopeChallenge } from "../http/oauth-metadata.ts";
import { ADMIN_PANEL_ONLY_TOOLS, dispatchRefusal, forcedSurfaceRefusal, ownerRefusal, packsOffRefusal, SLUG_PARAMS_BY_WRITE_TOOL, SOURCE_WRITE_TOOLS, type OwnerGate } from "./visibility.ts";
import { READ_FLOOR_FILTERED, strictestFloor } from "./read-floor.ts";
import { narrowReadSources, readsFederatedScope } from "./read-source-filter.ts";
import { withRequestCost } from "../core/request-cost.ts";
import { readContextDelta } from "../core/context-delta.ts";
import { listQuarantined } from "../core/quarantine-list.ts";
import { extractionReview } from "../core/extraction-review.ts";
import { findTraitConflicts, findTypedConflicts } from "../core/typed-conflicts.ts";
import { markGeneratedChunks } from "../core/search/generated-provenance.ts";
import { OPERATOR_ACCESS, ownerOnlyWriteClosed, readBrainAccess, readServesPolicy, resolveCallerAccess, type CallerAccess } from "../core/caller-access.ts";
import { decideRule, parseCorrectInput, rulesSectionFor, runCorrect, type CorrectCaller, type FactSteps } from "../core/rules/standing-rules.ts";
import { recordReceipt, slugsInResult } from "../core/worker-receipts.ts";
import { LOOKUP_TOOLS } from "./surface.ts";
import { startTools } from "./packs.ts";
import { manageSkill, servedBrainSkills, SKILL_ACTIONS, type SkillAction, type SkillCaller } from "../core/skills-store/store.ts";
import { parseSkillFrontmatter } from "../core/skillpack/frontmatter.ts";
import { AGENT_VERBS, isAgentVerb, isRecipientClass, parseAmount, policyNotice, readRules, type AgentVerb } from "../core/actions/policy.ts";
import { ACTION_STATUSES, checkPolicy, ledgerEntries, ledgerTotals, logAction, parseSinceDays as parseLedgerSince, policyReserve, type LedgerCaller } from "../core/actions/ledger.ts";
import { decideProposal, isProposeSignal, parseDays as parseProposeDays, proposeJobs } from "../core/onboard/propose.ts";
import { firstSessionSection, firstSessionStatus, reserveFirstSession, stopFirstSession } from "../core/onboard/first-session.ts";
import { renderSessionText } from "../core/onboard/session-start.ts";
import { type AfterDecision, decideLearned, deriveLearned, LEARNED_DEFAULT_LIMIT, LEARNED_KINDS, LEARNED_MAX_LIMIT, learnedDays, learnedLine, parseSince, readLearned, shownChanges, type LearnedKind, type LearnedSteps } from "../core/learning/learned.ts";
import { learnedNoteSources } from "../core/cycle/learned-note.ts";
import { nightWindow } from "../core/jobs/quiet-hours.ts";
import { entityPageOf, recordRejection, scanEntityPages } from "../core/entity-duplicates.ts";
import { applyProfileFacet, readProfile } from "../core/profile/profile.ts";
import { checkClaims } from "../core/claims/allowed.ts";
import { assertRequesterScope, READING_WRITES, requesterScopeState } from "../core/requester-scope.ts";
import { assertCallerMemberEnabled, runAsMember } from "../core/member-write-guard.ts";
import { closedPageSlugs, fenceOwnerOnlyHits, narrowOwnerOnlyScope, ownerOnlyLineageSql, recordDerivationOrigins, type DerivationInputs } from "../core/owner-only.ts";
import { andFolderRow, andFolderSlug, closedPlaceError, folderClosedPlaces, folderRestricted, resolveFolderAccess, type FolderAccess } from "../core/folder-access.ts";
import { recordLineageRefs } from "../core/folder-rules.ts";
import {
  andMemberLineage,
  currentFolderAccess, currentIsolation,
  isolationFor,
  closedWriteSlugs,
  lineageClosedPageSlugs,
  narrowMemberScope,
  ownerReadsMembersNotice,
  readMemberSources,
  setIsolation,
  setWriteFence,
  runWithIsolation, withIsolationScope,
  setFolderAccess,
  type MemberIsolation,
  type MemberSources,
} from "../core/member-isolation.ts";
import { observeRetrievalUse } from "../core/feedback/implicit.ts";
import { narrowGroupOnlyScope } from "../core/read-shared.ts";

export { OPERATOR_ONLY_TOOLS } from "./visibility.ts";

// Operation lookup by tool name, built once (the contract is static).
const OP_BY_NAME = new Map(OPERATIONS.map((o) => [o.name, o]));

export interface ToolCallRequest {
  name: string;
  arguments?: Record<string, unknown>;
}

export interface ToolContentBlock {
  type: "text";
  text: string;
}

export interface ToolCallResult {
  content: ToolContentBlock[];
  isError?: boolean;
  /** MCP `_meta` — out-of-band data attached to a result. Used for the
   *  best-effort `brain_hot_memory` injection (see the dispatchTool wrapper). */
  _meta?: Record<string, unknown>;
}

const VALID_ENTITY_TYPES: ReadonlySet<EntityType> = new Set([
  "wikilink",
  "tag",
  "date",
]);

/**
 * Tools that stamp/filter on the caller's WRITE source (they receive
 * `writeSource` in the dispatch switch). Under the fail-closed policy an
 * authenticated public principal with NO write grant must be rejected on these
 * before any handler runs — never allowed to default to the 'default' tenant.
 * A non-write op is unaffected (reads keep their own scope resolver).
 *
 * The set is DERIVED from each op's `scope: "write"` field in operations.ts (the
 * single source of truth), so a new write op declares its scope once on the op
 * and is automatically gated here — no separate list to keep in lock-step. The
 * source_id FK is still the backstop if one is ever mis-tagged (the sentinel
 * can't reference a real row).
 */

export function slugUnderPrefixes(
  slug: string,
  prefixes: readonly string[],
): boolean {
  return prefixes.some(
    (p) => slug === p || slug.startsWith(p.endsWith("/") ? p : `${p}/`),
  );
}

/**
 * link/unlink accept PERMISSIVE input that addLink/removeLink slugify before
 * storing — the fence must judge the value that will be STORED, not the raw
 * string, or a mixed-script input (a non-Latin first segment ASCII-folds
 * away entirely) would fold OUT of
 * the checked prefix after passing the check. Page/fact tools validate their
 * slug params raw (no normalization), so raw comparison is correct there.
 */
const SLUGIFIED_FENCE_TOOLS: ReadonlySet<string> = new Set(["link", "unlink"]);

/** Throws unless every mutated slug of `tool` falls under one of `prefixes`. */
function enforceSlugPrefixFence(
  tool: string,
  args: Record<string, unknown>,
  prefixes: readonly string[],
): void {
  const slugParams = SLUG_PARAMS_BY_WRITE_TOOL[tool];
  if (!slugParams) {
    throw new OperationError(
      "permission_denied",
      `tool '${tool}' is not callable by a slug-bound client`,
      "This client is bound to slug prefixes; only slug-addressed write tools are allowed.",
    );
  }
  for (const param of slugParams) {
    const value = args[param];
    // A missing/malformed value is the param validator's problem; the fence
    // only judges slugs that are actually present as strings.
    if (typeof value !== "string" || value.length === 0) continue;
    const judged = SLUGIFIED_FENCE_TOOLS.has(tool) ? slugifyTarget(value) : value;
    if (!slugUnderPrefixes(judged, prefixes)) {
      throw new OperationError(
        "permission_denied",
        `slug '${value}' is outside this client's bound prefixes`,
        `Writes are confined to: ${prefixes.join(", ")}.`,
      );
    }
  }
}

/** Per-call options the transport supplies. */
export interface DispatchOptions {
  /** True when the request arrived over the public ingress
   *  (`brain.<domain>/mcp` via Cloudflare). Read tools then redact note
   *  bodies unless `MEMRAIN_PUBLIC_READ_BODIES` is opted-in — identical to
   *  the REST routes so the two ingress paths cannot diverge. */
  isPublic?: boolean;
  /** Resolved caller identity. When present, its source grant scopes every
   *  read (to `allowedSources`/`sourceId`) and stamps every write
   *  (`sourceId`). Absent → unscoped (local/internal whole-brain access). */
  authInfo?: AuthInfo;
  /**
   * Query-embedder injection for the two search-backed tools (`search`,
   * `query`), forwarded verbatim to `SearchOptions.embedQuery`
   * (`core/search/hybrid.ts:236`). Set ONLY by hermetic benches, so the vector
   * arm runs on deterministic vectors instead of Bedrock. Production never
   * passes this — no transport reads it.
   */
  embedQuery?: SearchOptions["embedQuery"];
  /** This server's OAuth issuer, named in the step-up challenge a scope
   *  refusal carries so the client can find the authorization server. */
  issuer?: string;
  /** Set by the admin panel route (/admin/api/tool) and the read-only access audit. The operator's own browsing must leave no
   *  trace in the signals the brain learns from and must spend nothing generative: no retrieval
   *  touch on page_get, no eval capture, no hot-memory meta, and search runs with every paid stage
   *  off and a zero-LLM intent, whatever the env enables. Transports never set it. */
  adminPanel?: boolean;
  /** The admin panel request's own abort signal: a search the browser dropped skips its query embed. */
  signal?: AbortSignal;
  /**
   * The highest trust tier a page_put may leave its page at, set in the write's
   * own transaction: an in-process writer whose text came from below the owner
   * (a saved chat answer citing outside evidence). Transports never set it.
   */
  trustCeiling?: TrustTier;
  /**
   * What the text of a page_put was written from, recorded with the page in
   * the write's own transaction, so the page follows the restrictions of its
   * inputs from the start (a saved chat answer). Transports never set it.
   */
  derivedFrom?: DerivationInputs;
  /** A member's own write made on its own credentials (`member:<id>`), recorded as its principal. Transports never set it. */
  memberPrincipal?: `member:${string}`;
  /**
   * Set by the two routes that answer a person's own client, /mcp and the
   * admin panel: results may carry `source_url` (core/connectors/source-link.ts).
   * Callers inside this process never set it, since what they get back can go
   * into a prompt.
   */
  sourceLinks?: boolean;
  /** Set by the /mcp transport only: an agent's client reads the answer, so a long one comes in parts (mcp/answer-fit.ts). */
  fitAnswer?: boolean;
  /** Set by the /mcp transport only: the operator's MEMRAIN_MCP_FORCE_SURFACE applies to this call. */
  mcpIngress?: boolean;
  /** Set by the /mcp transport only: this request's full `tools/call` predicate (ingress walls included). */
  toolCallable?: (name: string, ownerGate?: OwnerGate) => boolean;
  /** Set by dispatch itself once it has read the caller's access: what the owner-only tools ask. */
  ownerGate?: OwnerGate;
  /** Set by the /mcp transport only: the caller's tool-pack key (mcp/pack-state.ts), null when it keeps no packs. */
  toolPackKey?: string | null;
  /** Set by the /mcp transport only: asks it to send tools/list_changed with this response; true when it will. */
  notifyToolListChanged?: () => boolean;
  /**
   * Set by the owner's own webhook job (VoiceNotes), never a member's: its write
   * into a source no member but the owner holds gets the chronicle backstop, as
   * an operator write does. Transports never set it.
   */
  ownerWebhook?: boolean;
  /**
   * Set by the ingest jobs: a page_put carries the page's whole text, so a shorter one is an update and no cut-off
   * draft. Transports never set it.
   */
  wholeText?: boolean;
  /** Set by the capture job for a file: what somebody wrote on its page stays (PutPageInput.keepOwnText). Transports never set it. */
  keepOwnText?: true;
  /** Set by the capture job: runs in a page_put's transaction before the write (PutPageInput.beforeWrite). Transports never set it. */
  beforeWrite?: (tx: Engine) => Promise<void>;
  /** Set by the capture job: runs in the same transaction after the write (PutPageInput.withinWrite). Transports never set it. */
  withinWrite?: (tx: Engine, written: PutResult) => Promise<void>;
}

/**
 * Public entry: dispatch the tool call, then best-effort attach the
 * `_meta.brain_hot_memory` payload (recent live facts, see core/hot-memory-meta.ts).
 *
 * The injection is gated hard: it runs ONLY for a successful, non-public,
 * UNSCOPED (operator / trusted-local, `authInfo === undefined`) call that no
 * member isolation or folder rule narrowed, and is a no-op unless
 * MEMRAIN_HOT_MEMORY_META=1. The payload carries raw fact text of every
 * visibility, so it must never reach a public or tenant-scoped caller.
 * Any error here is swallowed — the meta hook can NEVER fail a tool call.
 */
/**
 * The isolation a caller reads under once the group-only sources it may not
 * read (`closed`) are fenced as origins too: rows derived from them and
 * stored in an open source (a fact from a mail page, a concept page built from
 * a drive page) are hidden by the same lineage test as a member's private
 * data (core/member-isolation.ts). On a team brain they join its closed set;
 * on a one-person brain, where nothing else isolates the caller, they make
 * one. Rows derived before origins were recorded stay readable there, as for
 * owner-only sources (the doctor's owner-only check says so). A one-person
 * brain's own tools keep what its private facts built; the public ingress is
 * nobody's tool, so it is always isolated: a title and a slug tell too.
 */
function withClosedOrigins(isolation: MemberIsolation | null, closed: readonly string[], readSet: readonly string[], isPublic: boolean): MemberIsolation | null {
  if (isolation !== null) return closed.length === 0 ? isolation : { ...isolation, closed: [...new Set([...isolation.closed, ...closed])].sort() };
  if (closed.length === 0 && !isPublic) return null;
  return { closed: [...closed].sort(), ownSources: [], readSet: [...readSet].sort(), owner: false, onePerson: !isPublic };
}

export async function dispatchTool(
  storage: Storage,
  req: ToolCallRequest,
  opts: DispatchOptions = {},
): Promise<ToolCallResult> {
  let part: ReturnType<typeof takeRowsCursor>;
  try {
    part = takeRowsCursor(req.name, req.arguments ?? {});
  } catch (e) {
    if (isOperationError(e)) return errResult(JSON.stringify(e.toEnvelope(opts.isPublic ?? false)));
    throw e;
  }
  const result = await dispatchWholeTool(storage, part.skip > 0 ? { ...req, arguments: part.args } : req, opts);
  const first = result.content[0];
  if (result.isError || first?.type !== "text") return result;
  const text = fitAnswer(req.name, part.args, first.text, part.skip, opts.fitAnswer !== true);
  return text === first.text ? result : { ...result, content: [{ ...first, text }, ...result.content.slice(1)] };
}

async function dispatchWholeTool(
  storage: Storage,
  req: ToolCallRequest,
  opts: DispatchOptions = {},
): Promise<ToolCallResult> {
  // Every paid Bedrock call inside this dispatch books against the calling
  // client, so `budget_usd_per_day` covers all of them and not only the three
  // ops whose handler happens to echo `spentUsd`.
  const auth = opts.authInfo;
  const spendClient = auth
    ? {
        clientId: auth.spendId ?? auth.clientId,
        ...(auth.budgetUsdPerDay !== undefined ? { capUsd: auth.budgetUsdPerDay } : {}),
      }
    : null;
  let narrowed = false;
  let folder: FolderAccess | null = null;
  const { result: dispatched, cost } = await withRequestCost(() => runWithSpendClient(spendClient, () =>
    runAsMember(auth?.memberId, async () => {
      const out = await withIsolationScope(async () => {
        const inner = await dispatchToolInner(storage, req, opts);
        narrowed = currentIsolation() !== null || folderRestricted();
        folder = currentFolderAccess();
        return inner;
      });
      // The member may have been disabled while this ran: its writes were checked
      // in their transactions; a read is checked once more before it leaves.
      const op = OP_BY_NAME.get(req.name);
      if (auth?.memberId === undefined || (op?.scope === "write" && !READING_WRITES.has(req.name))) return out;
      try {
        await assertCallerMemberEnabled(storage.engine(), { lock: false });
      } catch (e) {
        if (isOperationError(e)) return errResult(JSON.stringify(e.toEnvelope(opts.isPublic ?? false)));
        throw e;
      }
      return out;
    }),
  ));
  observeRetrievalUse(storage, req.name, req.arguments ?? {}, dispatched, writerPrincipal(opts));
  // A scoped worker token leaves a receipt per lookup: the tool and the page slugs it got, never the query.
  if (auth?.toolSurface === "lookup" && LOOKUP_TOOLS.has(req.name)) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(dispatched.content[0]?.text ?? "null"); } catch { parsed = null; }
    try {
      await recordReceipt(storage.engine(), {
        principal: writerPrincipal(opts),
        tokenName: auth.clientId ?? null,
        tool: req.name,
        sourceIds: effectiveReadSourceIdsForIngress(auth, { failClosed: tenantFailClosedEnabled() }),
        slugs: dispatched.isError ? [] : slugsInResult(parsed),
        ok: dispatched.isError !== true,
      });
    } catch (e) {
      // No receipt, no result: what a worker saw must always be on file.
      console.warn(`[memrain] retrieval receipt not written: ${e instanceof Error ? e.message : String(e)}`);
      return errResult(JSON.stringify(new OperationError("storage_error", `${req.name}: the lookup receipt could not be written, so the result is withheld`, "Retry; if it repeats, ask the brain owner to check the server.").toEnvelope(false)));
    }
  }
  const enriched = withPageAdminUrl(req, dispatched, opts);
  // The operator reads stored text as it is; everyone else gets retrieval
  // results scanned for credentials that predate (or slipped past) the write scan.
  const isOperator = opts.authInfo === undefined && !(opts.isPublic ?? false);
  const raw = isOperator && cost.calls > 0 ? { ...enriched, _meta: { ...enriched._meta, cost } } : enriched;
  const redacts = !isOperator && OP_BY_NAME.get(req.name)?.outputRedaction === "retrieval" && outputRedactionEnabled();
  const clean = redacts ? redactToolResult(raw, allowedFingerprints()) : raw;
  const result = await runWithIsolation(null, folder, () => withSourceUrls(storage, req, clean, opts, redacts));
  const injectable =
    !result.isError &&
    !(opts.isPublic ?? false) &&
    opts.authInfo === undefined &&
    !narrowed &&
    !["context_delta", "quarantine_list", "extraction_review"].includes(req.name) &&
    opts.adminPanel !== true;
  if (injectable) {
    try {
      const grant = effectiveReadSourceIdsForIngress(opts.authInfo, {
        failClosed: tenantFailClosedEnabled(),
      });
      const readSources = narrowReadSources(req.name, req.arguments ?? {}, grant);
      const meta = await getBrainHotMemoryMeta(storage, readSources !== undefined ? { sourceIds: readSources } : {});
      if (meta) return boundedResult(req.name, { ...result, _meta: { ...result._meta, ...meta } }, opts.isPublic ?? false);
    } catch {
      // Best-effort: never let the meta hook fail the underlying tool call.
    }
  }
  return boundedResult(req.name, result, opts.isPublic ?? false);
}

const LINKED_TOOLS: ReadonlySet<string> = new Set(["page_get", "fetch", "search", "query"]);

/**
 * `source_url` on the page or the hits: the link to the original, where the
 * caller may have it. Looked up once for all of them, on what the call
 * already returned, so it is in no cache and no ranking. A failed lookup
 * leaves the links out, never the result.
 */
async function withSourceUrls(storage: Storage, req: ToolCallRequest, result: ToolCallResult, opts: DispatchOptions, redacts: boolean): Promise<ToolCallResult> {
  const auth = opts.authInfo;
  if (opts.sourceLinks !== true || result.isError || !LINKED_TOOLS.has(req.name) || opts.isPublic || auth?.isPublic) return result;
  try {
    const payload = JSON.parse(result.content[0]!.text) as Record<string, any>;
    const rows: Array<{ row: Record<string, unknown>; slug: string | null }> = req.name === "page_get"
      ? [payload, ...(payload.pages ?? [])].flatMap((p: any) => p.page ? [{ row: p.page, slug: p.page.slug }] : [])
      : req.name === "fetch" ? [{ row: payload, slug: payload.metadata.slug }]
      : (payload.hits ?? []).map((h: any) => ({ row: h, slug: pageSlugForHit(String(h.sourcePath ?? ""), undefined, h.source_id ?? null) }));
    if (rows.length === 0) return result;
    const engine = storage.engine();
    // The brain has one owner, so a token that names no person is the owner's own, unless it was handed out by enrollment. A database moved over from Memrain Pro
    // that still serves several people cannot say whose it is, short of the admin scope. Those, and a scoped worker's, get only the links every reader gets.
    const own = auth !== undefined && auth.toolSurface !== "lookup";
    const unnamed = own && auth.memberId === undefined && auth.spendId === undefined;
    const reader = opts.adminPanel || (unnamed && (hasScope(auth.scopes, "admin") || !(await readServesPolicy(engine)).several)) ? await linkReaderOf(engine, null)
      : own && auth.memberId !== undefined ? await linkReaderOf(engine, auth.memberId)
        : { memberId: null, owner: false };
    const links = await sourceLinks(engine, reader, rows.flatMap((r) => r.slug ?? []));
    // A link that carries a credential is left out, not rewritten: half a link opens nothing.
    if (redacts) {
      for (const [slug, { url }] of links) {
        const block: ToolCallResult = { content: [{ type: "text", text: url }] };
        if (redactToolResult(block, allowedFingerprints()) !== block) links.delete(slug);
      }
    }
    for (const { row, slug } of rows) {
      const link = links.get(slug ?? "");
      // Anybody may give a document of their own a page's name: a hit gets the link only of a page in the source it was read from.
      if (link === undefined) continue;
      if (req.name === "fetch") row.url = link.url;
      else if (req.name === "page_get" || link.sourceId === (row.source_id ?? "default")) row.source_url = link.url;
    }
    const connector = opts.adminPanel ? payload.page?.compiled_truth?.connector : undefined;
    if (typeof connector === "string" && Object.hasOwn(NO_LINK, connector)) payload.page.source_note = NO_LINK[connector as keyof typeof NO_LINK];
    return { ...result, content: result.content.map((block, index) => (index === 0 ? { ...block, text: JSON.stringify(payload) } : block)) };
  } catch (e) {
    console.warn(`[memrain] links to the originals left out: ${e instanceof Error ? e.message : String(e)}`);
    return result;
  }
}

function withPageAdminUrl(req: ToolCallRequest, result: ToolCallResult, opts: DispatchOptions): ToolCallResult {
  if (result.isError || !req.name.startsWith("page_") || OP_BY_NAME.get(req.name)?.scope !== "write" ||
      opts.isPublic || opts.authInfo?.isPublic || (opts.authInfo && !hasScope(opts.authInfo.scopes, "admin"))) return result;
  const issuer = opts.issuer ?? process.env.MEMRAIN_PUBLIC_URL;
  if (!issuer) return result;
  let base: URL;
  try { base = new URL(issuer); } catch { return result; }
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) return result;
  const payload = JSON.parse(result.content[0]!.text);
  const slug = req.name === "page_rename" ? payload.to_slug : payload.slug;
  if (payload.ok !== true || typeof slug !== "string") return result;
  const baseUrl = base.toString();
  let end = baseUrl.length;
  while (end > 0 && baseUrl[end - 1] === "/") end--;
  const adminUrl = `${baseUrl.slice(0, end)}/admin/#page/${encodeURIComponent(slug)}`;
  return { ...result, content: result.content.map((block, index) => index === 0
    ? { ...block, text: JSON.stringify({ ...payload, admin_url: adminUrl }) } : block) };
}

function boundedResult(tool: string, result: ToolCallResult, isPublic: boolean): ToolCallResult {
  if (result.isError) return result;
  const error = oversizedResultError(tool, result);
  return error ? errResult(JSON.stringify(error.toEnvelope(isPublic))) : result;
}

/** Tools whose `id` is an entity_facts id a client may hold as a string. */
const FACT_ID_TOOLS = new Set(["recall", "forget_fact", "correct"]);
// Anchored with a bounded repeat, so matching is linear in the input; 16
// digits covers every safe integer and the isSafeInteger check below drops
// the few 16-digit values above 2^53.
const CANONICAL_FACT_ID = /^[1-9]\d{0,15}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}(?::?\d{2})?)?)?$/;

/** An ISO 8601 date or date-time Postgres reads as the same instant JS does. */
function isIsoTime(s: string): boolean {
  return ISO_TIME.test(s) && isCalendarDate(s) && !Number.isNaN(new Date(s).getTime());
}

/**
 * A fact id may come back as the canonical decimal string: JSON clients that
 * keep 64-bit ids as text, and callers that stored an id handed out before ids
 * were normalized to numbers. Only that exact shape is converted, on a copy;
 * anything else is left for the integer check to refuse.
 */
export function coerceFactIdArg(
  name: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (!FACT_ID_TOOLS.has(name)) return args;
  let out = args;
  // forget_fact also takes `fact_id`, the name other tools hand the id out under.
  for (const key of name === "forget_fact" ? ["id", "fact_id"] : name === "correct" ? ["fact_id"] : ["id"]) {
    const id = args[key];
    if (typeof id !== "string" || !CANONICAL_FACT_ID.test(id)) continue;
    const n = Number(id);
    if (Number.isSafeInteger(n)) out = { ...out, [key]: n };
  }
  return out;
}

/** The array of entity names an agent may also send as one comma-separated text. */
const NAME_LIST_PARAM: Readonly<Record<string, string>> = { context_pack: "slugs", volunteer_chronicle: "entities" };

function coerceNameList(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const key = Object.hasOwn(NAME_LIST_PARAM, name) ? NAME_LIST_PARAM[name]! : undefined;
  const value = key !== undefined ? args[key] : undefined;
  if (typeof value !== "string") return args;
  return { ...args, [key!]: value.split(",").map((s) => s.trim()).filter(Boolean) };
}

/** Operator tools that report whole-brain counts, which folder rules cannot narrow. */
const WHOLE_BRAIN_COUNT_TOOLS: ReadonlySet<string> = new Set(["stats", "get_status_snapshot", "run_doctor"]);

async function dispatchToolInner(
  storage: Storage,
  req: ToolCallRequest,
  opts: DispatchOptions = {},
): Promise<ToolCallResult> {
  const originalArgs = coerceNameList(req.name, coerceFactIdArg(req.name, req.arguments ?? {}));
  const operation = OP_BY_NAME.get(req.name);
  const args = operation ? normalizeOptionalArgs(operation, originalArgs) : originalArgs;
  // Mirror the REST layer's public-read policy exactly: redact bodies on
  // public ingress unless the operator opted into MEMRAIN_PUBLIC_READ_BODIES.
  const redact =
    (opts.isPublic ?? false) && !publicReadBodiesAllowed();
  // Graph-edge provenance (source_chunk_id, written_at, confidence, row id)
  // is structural metadata — NOT a note body — so it is stripped on ANY
  // public ingress, independent of MEMRAIN_PUBLIC_READ_BODIES (that flag only
  // governs free-text bodies). The public graph projection keeps slugs + the
  // edge type regardless; provenance is never returned publicly.
  const redactGraph = opts.isPublic ?? false;
  // The caller's tenant grant: read scope (union of allowed sources) + the
  // single write source. Undefined when no authInfo → unscoped whole-brain
  // (local CLI / internal token), preserving single-tenant behavior.
  let grantedReadSources = effectiveReadSourceIdsForIngress(opts.authInfo, {
    failClosed: tenantFailClosedEnabled(),
  });
  // The write source, with the same fail-closed floor as reads: an
  // authenticated PUBLIC principal holding no write grant resolves to the
  // NO_SOURCE_SENTINEL, which the gate below turns into permission_denied on any
  // write op — it must NEVER fall through and stamp the shared 'default' tenant.
  // Undefined (static bearer / trusted-local / OAuth non-public) stays unscoped.
  const writeSourceRaw = effectiveWriteSourceIdForIngress(opts.authInfo, {
    failClosed: tenantFailClosedEnabled(),
  });
  const writeDenied = isNoSourceSentinel(writeSourceRaw);
  const writeSource = writeDenied ? undefined : writeSourceRaw;
  // The operator identity: trusted-local / static-bearer over internal ingress.
  // Per-call `mode` escalation and think save/take persistence key on this.
  const isOperator = opts.authInfo === undefined && !(opts.isPublic ?? false);
  // Untrusted caller for the chronicle surface: any public-ingress OR OAuth
  // tenant principal. Drives diary/private redaction in the ontology reads —
  // defence-in-depth on top of the public denylist (the public bearer can't
  // reach chronicle tools at all).
  // A credential bound to the brain owner reads as the owner (private and
  // diary-derived facts, every takes holder its credential does not narrow),
  // so it is not `remote`. Until the access settings are read, every
  // authenticated caller counts as remote (fail closed).
  let remote = (opts.isPublic ?? false) || opts.authInfo !== undefined;
  // The token's takes-holder allow-list (mig 072, enforced since mig 091):
  // undefined for the operator path and knobless credentials.
  let takesHolders = effectiveTakesHolders(opts.authInfo);
  let access: CallerAccess = OPERATOR_ACCESS;
  let isolation: MemberIsolation | null = null;
  let memberSources: MemberSources | null = null;
  // Whether a page write here may feed the owner's chronicle (maybeEnqueueChronicleExtract).
  let chronicleTrusted = false;
  // Content safety (quarantine withholding, outside-text framing) keys on the
  // ingress, not on what the caller may read: the owner's agent is still an agent.
  const untrusted = (opts.isPublic ?? false) || opts.authInfo !== undefined;
  try {
    if (req.name === "search" || req.name === "query" || req.name === "entity_recall") opts.signal?.throwIfAborted();
    // A malformed or out-of-grant source_ids is refused before anything is read.
    narrowReadSources(req.name, args, grantedReadSources);
    access = await resolveCallerAccess(() => storage.engine(), opts.authInfo, opts.isPublic ?? false);
    assertRequesterScope(OP_BY_NAME.get(req.name), req.name, opts.authInfo, opts.isPublic ?? false, access.brain);
    if (access.owner) {
      remote = false;
      takesHolders = effectiveTakesHolders(opts.authInfo, { owner: true });
    }
    // A grant that names no source: an unqualified read then reaches only the
    // default and federated sources. A grant that lists sources keeps them all.
    const unscopedGrant = grantedReadSources === undefined;
    grantedReadSources = narrowOwnerOnlyScope(grantedReadSources, access.brain, remote);
    // Mail, calendar, drive, chat and call transcript sources are read through a grant that names them (collections
    // included), never by an unscoped grant of anyone but the owner: federation alone does not open them (core/read-shared.ts).
    let groupClosed: string[] = [];
    if (unscopedGrant && remote) {
      const groupReader = (opts.isPublic ?? false) ? null : opts.authInfo?.memberId ?? null;
      const narrowed = await narrowGroupOnlyScope(storage.engine(), grantedReadSources, groupReader);
      grantedReadSources = narrowed.scope;
      groupClosed = narrowed.closed;
    }
    // Private member data (core/member-isolation.ts): on a team brain every
    // caller but the operator CLI loses the other members' personal sources.
    // The admin panel and the internal /mcp ingress (a peer holding the internal
    // token, not the CLI on the brain host) read as the owner.
    const readsAsOwner = isOperator && (opts.adminPanel === true || opts.mcpIngress === true);
    if (!isOperator || readsAsOwner) {
      // Both are the operator path, which reads no settings; a failed read is refused as for any caller.
      const brain = access.brain ?? (await resolveCallerAccess(() => storage.engine(), undefined, true)).brain;
      if (brain === null) throw new OperationError("storage_error", "the brain's access settings could not be read, so nothing was read");
      memberSources = await readMemberSources(storage.engine(), brain.serves.several);
      const reader = {
        member: readsAsOwner ? brain.ownerMember : (opts.isPublic ?? false) ? null : opts.authInfo?.memberId ?? null,
        owner: readsAsOwner || access.owner,
      };
      isolation = withClosedOrigins(isolationFor(memberSources, reader, grantedReadSources, brain.allSources), groupClosed, grantedReadSources ?? brain.allSources, opts.isPublic ?? false);
      grantedReadSources = narrowMemberScope(grantedReadSources, isolation, brain.allSources);
      setIsolation(isolation);
      // A remote write into a member's private source needs that member's credential, a source grant or not.
      // The member's own in-process writes (/app paste, a saved chat answer) name it by memberPrincipal,
      // which transports never set.
      const writer = reader.member ?? (opts.memberPrincipal !== undefined && !(opts.isPublic ?? false) ? opts.memberPrincipal.slice("member:".length) : null);
      // An owner-only source is held by the owner here: another caller could write into it but never read it back.
      if (!isOperator && memberSources.team) {
        setWriteFence({ member: writer, holders: new Map([...memberSources.holders, ...brain.ownerOnlySources.map((id) => [id, brain.ownerMember ?? ""] as const)]) });
      }
      // Folder rules inside a source (core/folder-access.ts): every caller but the operator CLI.
      const folder = brain.folderRulesActive ? await resolveFolderAccess(storage.engine(), reader) : null;
      // Whole-brain counts would count what the rules close: those run from the brain host CLI only.
      if (folder !== null && isOperator && opts.mcpIngress === true && WHOLE_BRAIN_COUNT_TOOLS.has(req.name)) {
        throw new OperationError("permission_denied", `${req.name}: folder rules are on, so whole-brain counts are read from the brain host CLI only`);
      }
      setFolderAccess(folder);
    }
    chronicleTrusted = chronicleTrustedWrite(opts, writeSource, access, memberSources, req.name);
    const ownerOnlyWrite = ownerOnlyWriteClosed(access, writeSource);
    // Tool-level gates, in order: the fail-closed write gate (a scopeless
    // authenticated principal on a write op, default-OFF unless
    // MEMRAIN_TENANT_FAIL_CLOSED=1), operator-only tools for any authenticated
    // tenant principal, the per-op OAuth scope, and a slug-bound client's
    // deny-by-default on write ops that name no slug. The static daily bearer
    // and trusted-local path (`authInfo === undefined`) are the operator and
    // pass all of them. tools/list asks the same predicate (mcp/visibility.ts),
    // so a listed tool is never refused here.
    opts = { ...opts, ownerGate: { owner: isOperator || access.owner, folderRules: folderRestricted() } };
    const refusal = (opts.mcpIngress === true ? forcedSurfaceRefusal(req.name) ?? packsOffRefusal(req.name) : null) ?? dispatchRefusal(req.name, opts.authInfo, opts.mcpIngress === true ? opts.ownerGate : undefined);
    if (refusal?.kind === "no_write_source") {
      throw new OperationError(
        "permission_denied",
        `no write source is granted to this client for '${req.name}'`,
        "Request a write scope for your client, or use a scoped token.",
      );
    }
    if (ownerOnlyWrite && SOURCE_WRITE_TOOLS.has(req.name)) {
      throw new OperationError(
        "permission_denied",
        `'${req.name}': this credential's write source is only for the brain owner`,
        "Ask the brain owner for a write source of your own.",
      );
    }
    if (refusal?.kind === "operator_only") {
      throw new OperationError(
        "permission_denied",
        `tool '${req.name}' is operator-only and not callable by a tenant token`,
        "Use the per-source 'source_health' tool for tenant-scoped health.",
      );
    }
    if (refusal?.kind === "insufficient_scope" && opts.authInfo !== undefined) {
      const { requiredScope } = refusal;
      const scopeRefusal = new OperationError(
        "insufficient_scope",
        `tool '${req.name}' requires the '${requiredScope}' scope`,
        "Request a token granted the required scope.",
      );
      // The Bearer challenge a client would get on an HTTP 403, carried in
      // the result because a tool call's HTTP status is always 200. A client
      // that understands it re-authorizes for the wider scope (step-up).
      const stepUp = [...new Set([...(opts.authInfo.scopes ?? []), requiredScope])];
      return {
        ...errResult(JSON.stringify(scopeRefusal.toEnvelope(opts.isPublic ?? false))),
        _meta: { "mcp/www_authenticate": insufficientScopeChallenge(stepUp, opts.issuer) },
      };
    }
    if (refusal?.kind === "folder_rules") {
      throw new OperationError(
        "permission_denied",
        `${req.name}: folder rules are on, so whole-brain health is read from the brain host only`,
        "On the brain host: memrain doctor, memrain daemons status, memrain call advisor",
      );
    }
    if (refusal?.kind === "trust_floor") {
      throw new OperationError(
        "permission_denied",
        `tool '${req.name}' cannot apply this credential's trust floor (${refusal.floor} or higher), so it is not available to it`,
        "Use search, query or context_pack, which return only rows at or above the floor.",
      );
    }
    if (refusal?.kind === "tool_surface" && refusal.forced) {
      throw new OperationError(
        "permission_denied",
        `tool '${req.name}' is not on the '${refusal.surface}' tool surface`,
        `The brain operator has narrowed every connection to the '${refusal.surface}' surface for now; use a tool on it.`,
      );
    }
    if (refusal?.kind === "tool_surface") {
      throw new OperationError(
        "permission_denied",
        `tool '${req.name}' is not on this credential's '${refusal.surface}' tool surface`,
        "Ask the brain owner to widen this credential's tool surface in admin → Credentials.",
      );
    }
    if (refusal?.kind === "tool_packs_off") {
      throw new OperationError(
        "permission_denied",
        "tool packs are off on this server (MEMRAIN_MCP_TOOL_PACKS=off)",
        "tools/list already lists every tool you may call.",
      );
    }
    if (refusal?.kind === "slug_bound") {
      throw new OperationError(
        "permission_denied",
        `tool '${req.name}' is not callable by a slug-bound client`,
        "This client is bound to slug prefixes; only slug-addressed write tools are allowed.",
      );
    }
    if (ADMIN_PANEL_ONLY_TOOLS.has(req.name) && opts.adminPanel !== true) {
      throw new OperationError("permission_denied", `tool '${req.name}' runs only from the admin panel session`,
        "On the brain host: memrain secrets reveal <slug> <fingerprint>");
    }
    // Enforce the declared param contract (type / enum / min-max of present
    // params) before dispatch. Known tools only — an unknown name falls through
    // to the switch default. Throws OperationError('invalid_params'), rendered
    // by the catch below.
    const op = OP_BY_NAME.get(req.name);
    // Whoever an owner-only tool refuses is told that, not what was wrong with the arguments.
    if (op && ownerRefusal(req.name, opts.ownerGate) === null) validateParams(op, args);
    // A credential's read floor holds whatever the call asks for: the tools
    // that filter by tier read the stricter of the two (mcp/read-floor.ts).
    const floor = opts.authInfo?.minTrust;
    if (floor !== undefined && READ_FLOOR_FILTERED.has(req.name)) args["min_trust"] = strictestFloor(floor, args["min_trust"]);
    let readSources = narrowReadSources(req.name, args, grantedReadSources);
    if (unscopedGrant && readsFederatedScope(req.name, args)) {
      readSources = await federatedReadScope(storage.engine(), readSources);
    }
    if (isolation !== null && isolation.closed.length > 0 && readSources !== undefined) {
      const shut = new Set(isolation.closed);
      readSources = readSources.filter((s) => !shut.has(s));
    }
    // The health tools count the whole brain. An app is told in words only about the sources it reads; undefined is the operator.
    const healthReads = isOperator ? undefined : new Set(readSources ?? access.brain?.allSources ?? []);
    // Per-client slug-prefix write fence (oauth_clients.bound_slug_prefixes):
    // a bound principal may mutate only slugs under its prefixes. Deny-by-
    // default — a write/admin op that names no slug (index, extract_facts,
    // think, …) is refused for bound clients, so a new write tool can never
    // bypass the fence by omission. Unbounded clients are unaffected.
    const boundPrefixes = opts.authInfo?.boundSlugPrefixes;
    if (
      boundPrefixes &&
      boundPrefixes.length > 0 &&
      (op?.scope === "write" || op?.scope === "admin")
    ) {
      enforceSlugPrefixFence(req.name, args, boundPrefixes);
    }
    // Folder rules, quarantine and lineage judge a page as it is now, not its history: an old body is read by the
    // owner, by whoever holds the page's source and by whoever writes it, and only where no rule is closed to them.
    const historyOpen = async (sources: string[]): Promise<boolean> => {
      const writes = !(opts.isPublic ?? false) && hasScope(opts.authInfo?.scopes ?? [], "write") ? writeSource : undefined;
      return (!remote || sources.every((s) => s === writes || isolation?.ownSources.includes(s) === true)) &&
        !(await historyClosedByRules(storage.engine(), sources));
    };
    switch (req.name) {
      case "context_delta":
        return jsonResult({ ok: true, ...await readContextDelta(storage, {
          since: args.since as string, limit: args.limit as number | undefined, sourceIds: readSources, remote,
        }) });
      case "quarantine_list":
        return jsonResult({ ok: true, ...await listQuarantined(storage.engine(), {
          limit: args.limit as number | undefined, sourceIds: readSources,
        }) });
      case "reveal_secret": {
        // Defence in depth: the admin panel is the operator (no token, not the public ingress).
        if (!isOperator) throw new OperationError("permission_denied", "reveal_secret is for the brain owner only");
        const { revealSecret } = await import("../core/secret-store.ts");
        const { VaultError } = await import("../core/connectors/vault.ts");
        const actor = "admin-panel";
        try {
          return jsonResult({ ok: true, ...await revealSecret(storage.engine(), {
            slug: String(args.slug ?? ""), fingerprint: String(args.fingerprint ?? ""),
          }, actor) });
        } catch (e) {
          // Vault messages are fixed text: never the value, the key or the AAD.
          if (e instanceof VaultError) throw new OperationError("storage_error", `${e.code}: ${e.message}`);
          throw e;
        }
      }
      case "extraction_review":
        return jsonResult({ ok: true, ...await extractionReview(storage.engine(), {
          limit: args.limit as number | undefined, sourceIds: readSources,
        }) });
      case "search_exact": {
        const result = await searchExact(storage, args["phrase"] as string, {
          caseSensitive: args["case_sensitive"] === true,
          slugPrefix: typeof args["slug_prefix"] === "string" ? args["slug_prefix"] : undefined,
          type: typeof args["type"] === "string" ? args["type"] : undefined,
          limit: typeof args["limit"] === "number" ? args["limit"] : undefined,
          sourceIds: readSources, excludeDiary: remote,
        });
        const closed = await closedPageSlugs(storage.engine(), result.hits.map((h) => h.slug), remote);
        const open = closed.size > 0 ? result.hits.filter((h) => !closed.has(h.slug)) : result.hits;
        const hits = redact ? open.map(({ snippet: _snippet, ...hit }) => hit) : open;
        return jsonResult({ ok: true, ...result, hits,
          ...(!result.complete ? { hint: "Narrow slug_prefix or type, or increase limit (up to 200), before claiming all matches were returned." } : {}),
        });
      }
      case "search":
        return await callSearch(
          storage,
          args,
          redact,
          readSources,
          isOperator,
          opts.embedQuery,
          opts.adminPanel === true,
          opts.signal,
          remote,
        );
      case "index":
        return await callIndex(storage, args, writeSource, isOperator, principalTier(writerPrincipal(opts)));
      case "backlinks":
        return await callBacklinks(storage, args, redact, readSources, remote);
      case "stats":
        return await callStats(storage, healthReads);
      case "source_health":
        return await callSourceHealth(storage, readSources, isOperator, remote);
      case "log_friction":
        return await callLogFriction(storage, args);
      case "page_put":
        return await withWriteRequest(storage, req.name, args, writeRequestPrincipal(opts, writeSource), (receipt) =>
          callPagePut(
            storage,
            args,
            writeSource,
            opts.isPublic ?? false,
            remoteWriterIdentity(opts),
            receipt,
            writerPrincipal(opts),
            opts.trustCeiling,
            chronicleTrusted,
            remote,
            opts.derivedFrom,
            opts.wholeText,
            opts.beforeWrite,
            opts.withinWrite,
            opts.keepOwnText,
          ),
        );
      case "page_put_many": {
        // Each page is a page_put call of its own, through every gate above.
        const { isError, body } = await putPages((page) => dispatchToolInner(storage, { name: "page_put", arguments: page }, opts), args);
        return { ...jsonResult(body), ...(isError ? { isError } : {}) };
      }
      case "page_append":
        return await withWriteRequest(storage, req.name, args, writeRequestPrincipal(opts, writeSource), (receipt) =>
          callPageAppend(
            storage,
            args,
            writeSource,
            opts.isPublic ?? false,
            remoteWriterIdentity(opts),
            receipt,
            writerPrincipal(opts),
            chronicleTrusted,
            remote,
          ),
        );
      case "page_edit":
        requireOwnWriteSource(req.name, opts.authInfo, writeSource);
        return await withWriteRequest(storage, req.name, args, writeRequestPrincipal(opts, writeSource), (receipt) =>
          callPageEdit(storage, args, {
            writeSource,
            isPublic: opts.isPublic ?? false,
            redact,
            remote,
            readSources,
            remoteIdentity: remoteWriterIdentity(opts),
            principal: writerPrincipal(opts),
            receipt,
            chronicleTrusted,
          }),
        );
      case "page_rename": {
        requireOwnWriteSource(req.name, opts.authInfo, writeSource);
        const result = await renamePage(storage, args["from"] as string, args["to"] as string, {
          expectedVersion: args["expected_version"] as number,
          source_id: writeSource,
          written_by: remoteWriterIdentity(opts) ?? "page_rename",
          writtenByPrincipal: writerPrincipal(opts),
          manual: true,
          excludeDiary: remote,
        });
        return jsonResult({ ok: result.renamed, ...result });
      }
      case "page_delete":
        return await callPageDelete(storage, args, writeSource, writerPrincipal(opts));
      case "page_restore":
        return await callPageRestore(storage, args, writeSource, opts.isPublic ?? false, writerPrincipal(opts));
      case "page_revert":
        return await callPageRevert(storage, args, writeSource, opts.isPublic ?? false, writerPrincipal(opts));
      case "page_get":
      case "fetch": {
        const byApp = opts.adminPanel !== true;
        const readPage = (one: Record<string, unknown>, opening = byApp) => callPageGet(storage, one, historyOpen, redact, readSources, remote, seesPrincipal(opts), opening,
          !(opts.adminPanel === true && isOperator), untrusted);
        if (req.name === "page_get" && args["slugs"] === undefined) {
          if (args["slug"] === undefined) throw new OperationError("invalid_params", "page_get: `slug` is required", "Pass slug for one page, or slugs for several.");
          return await readPage(args);
        }
        // A set reads a page it may not have room for, and the first one twice: what came back is counted below.
        const read = async (one: Record<string, unknown>) => JSON.parse((await readPage(one, byApp && req.name === "fetch")).content[0]!.text) as Record<string, unknown>;
        if (req.name === "fetch") return jsonResult(await fetchPage(read, args));
        const set = await readPages(read, async (slugPrefix, limit) => (await listPagesPage(storage, {
          slugPrefix, limit, sort: "slug", includeBody: false, excludeDiary: remote,
          includeDeleted: args["include_deleted"] === true && !redact,
          ...(readSources !== undefined ? { sourceIds: readSources } : {}),
        })).pages.map((p) => p.slug), args);
        if (byApp) await bumpLastRetrievedAt(storage.engine(), (set["pages"] as Array<{ page?: { slug: string } }>).flatMap((p) => p.page?.slug ?? []));
        return jsonResult(set);
      }
      case "page_list":
        return await callPageList(storage, args, redact, readSources, remote, untrusted);
      case "page_versions":
        return await callPageVersions(storage, args, historyOpen, redact, readSources, remote, seesPrincipal(opts), opts.isPublic === true, untrusted);
      case "link":
        return await callLink(storage, args, writeSource);
      case "unlink":
        return await callUnlink(storage, args, writeSource);
      case "graph_neighbors":
        return await callGraphNeighbors(storage, args, redactGraph, readSources, remote);
      case "graph_query":
        return await callGraphQuery(storage, args, redactGraph, readSources, remote);
      case "traverse_graph":
        return await callTraverseGraph(storage, args, readSources, remote);
      case "get_chunks":
        return await callGetChunks(storage, args, readSources, remote);
      case "resolve_slugs":
        return await callResolveSlugs(storage, args, readSources, remote, redact);
      case "add_tag":
        return await callAddTag(storage, args, writeSource);
      case "remove_tag":
        return await callRemoveTag(storage, args, writeSource);
      case "get_tags":
        return await callGetTags(storage, args, readSources);
      case "relational_recall":
        return await callRelationalRecall(
          storage,
          args,
          readSources,
          opts.authInfo,
          remote,
        );
      case "add_fact": {
        // A profile facet routes the fact to the caller's own profile (core/profile/profile.ts).
        const factArgs = (opts.isPublic ?? false) && args["facet"] !== undefined
          ? (() => { throw new OperationError("permission_denied", "add_fact: `facet` is not available on the public ingress", "Save profile facts from an authenticated client."); })()
          : await applyProfileFacet(storage.engine(), args, { owner: isOperator || access.owner, member: opts.authInfo?.memberId ?? null });
        // The fence judged the slug the call named; a facet may have supplied it since.
        const factBound = opts.authInfo?.boundSlugPrefixes;
        if (factArgs !== args && factBound && factBound.length > 0) enforceSlugPrefixFence("add_fact", factArgs, factBound);
        return await withWriteRequest(storage, req.name, args, writeRequestPrincipal(opts, writeSource), () =>
          callAddFact(
            storage,
            factArgs,
            writeSource,
            opts.isPublic ?? false,
            writerIdentity(opts),
            opts.authInfo?.boundSlugPrefixes,
            remote,
            writerPrincipal(opts),
          ),
        );
      }
      case "add_timeline_event":
        return await withWriteRequest(storage, req.name, args, writeRequestPrincipal(opts, writeSource), () =>
          callAddTimelineEvent(storage, args, writeSource, writerPrincipal(opts), redact, remote),
        );
      case "entity_facts":
        return await callEntityFacts(storage, args, redact, readSources, remote, opts);
      case "entity_timeline":
        return await callEntityTimeline(storage, args, redact, readSources, remote, untrusted);
      case "entity_recall":
        return await callEntityRecall(storage, args, redact, readSources, remote, untrusted, opts);
      case "jobs_submit":
        return await callJobsSubmit(storage, args);
      case "jobs_list":
        return await callJobsList(storage, args, redact);
      case "jobs_get":
        return await callJobsGet(storage, args, redact);
      case "jobs_cancel":
        return await callJobsCancel(storage, args);
      case "jobs_logs":
        return await callJobsLogs(storage, args, redact);
      case "daemons_status": {
        const report = await daemonsStatus(storage.engine());
        return jsonResult(healthReads === undefined ? report : daemonsForApp(report, healthReads));
      }
      case "loops_list":
        return await callLoopsList(storage, args, readSources, remote);
      case "loops_update":
        return await callLoopsUpdate(storage, args, opts);
      case "submit_agent": {
        // Loaded on use: the agent modules import dispatchTool themselves, so a
        // static import here would close a module cycle.
        const { submitTenantAgent } = await import("../core/agent/submit.ts");
        return jsonResult(await submitTenantAgent(storage, opts.authInfo, args));
      }
      case "get_agent_job": {
        const { getAgentJobForOwner } = await import("../core/agent/submit.ts");
        return jsonResult(await getAgentJobForOwner(storage, opts.authInfo, args["job_id"]));
      }
      case "get_links":
        return await callGetLinks(storage, args, readSources, remote);
      case "list_link_sources":
        return await callListLinkSources(storage, readSources);
      case "find_orphans":
        return await callFindOrphans(storage, args, readSources, remote);
      case "wanted_pages":
        return await callWantedPages(storage, args, readSources, remote);
      case "find_experts":
        return await callFindExperts(storage, args, readSources, remote);
      case "find_contradictions":
        return await callFindContradictions(storage, args, readSources, takesHolders, remote);
      case "find_trajectory":
        return await callFindTrajectory(storage, args, readSources, remote);
      case "get_recent_salience":
        return await callGetRecentSalience(storage, args, readSources, remote);
      case "find_anomalies":
        return await callFindAnomalies(storage, args, readSources, remote);
      case "recall":
        return await callRecall(storage, args, readSources, remote);
      case "forget_fact":
        return await callForgetFact(storage, args, writeSource, remote, writerPrincipal(opts));
      case "check_claims":
        return jsonResult({ ok: true, ...await checkClaims(storage.engine(), args["text"], { sourceIds: readSources, remote }) });
      case "learned":
        if (!(isOperator || access.owner)) {
          throw new OperationError("permission_denied", "learned: the note of what the background runs learned is for the brain owner only", "Ask the brain owner; their own agent or the brain host reads it.");
        }
        // Its reads span facts, takes, conflicts and page history without folder terms, so under folder rules it
        // runs from the brain host CLI only (as whole-brain counts do).
        if (folderRestricted()) {
          throw new OperationError("permission_denied", "learned: folder rules are on, so the learned note is read from the brain host CLI only", "Run it from the brain host (memrain CLI over the internal token).");
        }
        return await callLearned(storage, args, readSources, writerPrincipal(opts));
      case "policy_check":
      case "policy_reserve":
      case "log_action":
      case "ledger":
        return await callAgentActions(storage, req.name, args, {
          principal: writerPrincipal(opts),
          member: opts.authInfo?.memberId ?? null,
          owner: isOperator || access.owner,
          readSources,
          writeSource: writeSource ?? "",
        });
      case "propose_jobs":
      case "first_session":
        if (!(isOperator || access.owner)) {
          throw new OperationError("permission_denied", `${req.name}: job proposals and the first-session suggestion are for the brain owner only`, "Ask the brain owner; their own agent reads them.");
        }
        // Counts and slugs over open loops, read without folder terms: under folder rules only the brain host CLI asks.
        if (req.name === "propose_jobs" && folderRestricted()) {
          throw new OperationError("permission_denied", "propose_jobs: folder rules are on, so job proposals are read from the brain host only", "Turn folder rules off, or skip the proposals.");
        }
        return req.name === "propose_jobs"
          ? await callProposeJobs(storage, args, readSources, writerPrincipal(opts))
          : await callFirstSession(storage, args, writerPrincipal(opts));
      case "correct":
        return await callCorrect(storage, args, opts, {
          principal: writerPrincipal(opts),
          member: (opts.isPublic ?? false) ? null : opts.authInfo?.memberId ?? null,
          owner: isOperator || access.owner,
          remote,
          writeSource,
          readSources,
        });
      case "get_brain_identity":
        return await callGetBrainIdentity(storage, readSources);
      case "whoami":
        return await callWhoami(storage, opts.authInfo, readSources, opts.isPublic ?? false, access, memberSources, packContext(opts), args["explain"], opts.ownerGate);
      case "purge_deleted_pages":
        requireOwnWriteSource(req.name, opts.authInfo, writeSource);
        return await callPurgeDeletedPages(storage, args, writeSource);
      case "query":
        return await callQuery(storage, args, readSources, isOperator, opts.embedQuery, opts.signal, remote);
      case "code_callers":
        return await callCodeCallers(storage, args, readSources, redact);
      case "code_callees":
        return await callCodeCallees(storage, args, readSources, redact);
      case "code_def":
        return await callCodeDefs(storage, args, readSources, redact);
      case "code_refs":
        return await callCodeRefs(storage, args, readSources, redact);
      case "code_blast":
        return await callCodeWalk(storage, args, readSources, "callers");
      case "code_flow":
        return await callCodeWalk(storage, args, readSources, "callees");
      case "volunteer_context":
        return await callVolunteerContext(storage, args, readSources, remote);
      case "context_pack":
        return await callContextPack(storage, args, redact, readSources, remote, (opts.isPublic ?? false) ? null : { owner: isOperator || access.owner, principal: writerPrincipal(opts), member: opts.authInfo?.memberId ?? null });
      case "advisor":
        return await callAdvisor(storage, healthReads === undefined ? readSources : [...healthReads]);
      case "list_brain_skillpack":
        return await callListBrainSkillpack(callerCanCall(opts));
      case "list_concepts":
        return await callListConcepts(storage, args, readSources);
      case "list_takes":
        return await callListTakes(storage, args, readSources, takesHolders, remote, seesPrincipal(opts));
      case "set_take_status":
        return await callSetTakeStatus(storage, args, writeSource, takesHolders, remote);
      case "takes_add":
      case "takes_update":
      case "takes_supersede":
      case "takes_resolve":
        return await callTakeMutation(storage, req.name, args, opts, readSources, writeSource, takesHolders, remote);
      case "takes_search":
        return await callSearchTakes(storage, args, readSources, takesHolders, remote, seesPrincipal(opts));
      case "get_calibration_profile":
        return await callGetCalibrationProfile(storage, readSources);
      case "takes_scorecard":
        return await callTakesScorecard(storage, args, readSources, takesHolders, remote);
      case "takes_calibration":
        return await callTakesCalibration(storage, args, readSources, takesHolders, remote);
      case "extract_facts": {
        const canPersist =
          !writeDenied &&
          (opts.authInfo === undefined ||
            hasScope(opts.authInfo.scopes ?? [], "write"));
        return await withClientSpend(storage, opts.authInfo, "extract_facts", () =>
          callExtractFacts(storage, args, readSources, {
            ...(writeSource ? { writeSource } : {}),
            canPersist: canPersist && !ownerOnlyWrite && !(opts.isPublic ?? false),
            principal: writerPrincipal(opts),
          }, { remote, untrusted }),
        );
      }
      case "think":
        return await withClientSpend(storage, opts.authInfo, "think", () =>
          callThink(storage, args, {
            isOperator,
            remote,
            principal: writerPrincipal(opts),
            ...(opts.embedQuery ? { embedQuery: opts.embedQuery } : {}),
            ...(readSources ? { readSources } : {}),
            ...(takesHolders ? { takesHolders } : {}),
            ...(writeSource ? { writeSource } : {}),
          }),
        );
      case "fact_supersessions":
        return await callFactSupersessions(storage, args, redact, readSources, remote);
      case "put_raw_data":
        return await callPutRawData(storage, args, writeSource);
      case "get_raw_data":
        return await callGetRawData(storage, args, readSources, remote);
      case "log_ingest":
        return await callLogIngest(storage, args, writeSource);
      case "get_ingest_log":
        return await callGetIngestLog(storage, args, readSources);
      case "retry_job":
        return await callRetryJob(storage, args);
      case "get_job_progress":
        return await callGetJobProgress(storage, args);
      case "sources_list":
        return await callSourcesList(storage, args, readSources);
      case "sources_status":
        return await callSourcesStatus(storage, args, readSources, remote);
      case "get_status_snapshot":
        return await callStatusSnapshot(storage, healthReads);
      case "run_doctor":
        return await callRunDoctor(storage, healthReads);
      case "list_skills":
        return await callListSkills(storage, args, callerCanCall(opts), brainSkillReader(opts, isOperator || access.owner));
      case "get_skill":
        return await callGetSkill(storage, args, callerCanCall(opts), packContext(opts), brainSkillReader(opts, isOperator || access.owner));
      case "skills_manage":
        return await callSkillsManage(storage, args, {
          principal: writerPrincipal(opts),
          member: opts.authInfo?.memberId ?? null,
          owner: isOperator || access.owner,
          knownNames: () => knownEntityNames(storage, readSources),
        });
      case "request_tools":
        return jsonResult({ ok: true, ...requestTools(args, packContext(opts)) });
      case "get_recent_transcripts":
        return await callGetRecentTranscripts(storage, args, redact, readSources, remote);
      case "chronicle_day":
        return await callChronicleDay(storage, args, readSources, remote);
      case "chronicle_since":
        return await callChronicleSince(storage, args, readSources, remote);
      case "chronicle_on_this_day":
        return await callChronicleOnThisDay(storage, args, readSources, remote);
      case "chronicle_last_seen":
        return await callChronicleLastSeen(storage, args, readSources, remote);
      case "ontology_get":
        return await callOntologyGet(storage, args, readSources, remote);
      case "ontology_propose":
        return await callOntologyPropose(storage, args, readSources, remote, opts.authInfo?.boundSlugPrefixes !== undefined, isOperator || access.owner, writeSource, writerPrincipal(opts));
      case "ontology_dimensions":
        return await callOntologyDimensions(storage, readSources, remote);
      case "ontology_conflicts":
        return await callOntologyConflicts(storage, args, readSources, remote);
      case "page_kinds":
      case "page_kind_explain":
      case "page_kinds_change": {
        const owner = isOperator || access.owner;
        if (req.name === "page_kinds_change") {
          if (!owner) throw new OperationError("permission_denied", "page_kinds_change: only the brain owner changes the kinds of pages", "Ask the brain owner; their own agent or the admin panel does it.");
          requireOwnWriteSource(req.name, opts.authInfo, writeSource);
        }
        return await callPageKinds(storage, req.name, args, { sourceIds: readSources, remote, owner }, writeSource, writerPrincipal(opts));
      }
      case "volunteer_chronicle":
        return await callVolunteerChronicle(storage, args, readSources, remote);
      case "chronicle_backfill":
        return await callChronicleBackfill(storage, args, readSources);
      default:
        throw new OperationError(
          "not_found",
          `unknown tool: ${req.name}`,
          unknownToolHint(req.name, packContext(opts)),
        );
    }
  } catch (e) {
    // The public ingress gets the closed error text on every path below.
    const withhold = opts.isPublic ?? false;
    const withholdKnown = withhold;
    // A KNOWN, validated failure carries a structured envelope: the agent gets
    // a machine code + recovery hint instead of a bare string. Withheld,
    // `toEnvelope` drops the free-text `message` (see operation-error.ts), so
    // only the constrained code + static suggestion/docs cross the boundary;
    // a withheld caller gets no slug suggestions either.
    if (e instanceof PageNotFoundError) {
      const withHint = await withSlugSuggestions(storage, e, {
        isPublic: withholdKnown,
        readSources: grantedReadSources,
        writeSource,
        remote,
      });
      return errResult(JSON.stringify(withHint.toEnvelope(withholdKnown)));
    }
    if (isOperationError(e)) {
      return errResult(JSON.stringify(e.toEnvelope(withholdKnown)));
    }
    const databaseError = databaseOperationError(e);
    if (databaseError) return errResult(JSON.stringify(databaseError.toEnvelope(withhold)));
    // A raw exception (Postgres schema, DSN host, stack internals) must NOT
    // leak across the public boundary; fully redact it there, log server-side.
    // The same for every credential but the owner's: the log keeps the detail under the incident id.
    return errResult(publicSafeErrorMessage(e, withhold || (opts.authInfo !== undefined && !access.owner)));
  }
}

/**
 * Name the pages a missed slug most likely meant, drawn only from what this
 * caller can read. Any public-ingress caller gets none, OAuth tenants included:
 * `suggestion` survives public redaction, so a dynamic slug list must never be
 * rendered with isPublic=true. A remote caller never sees a diary slug. The lookup is a hint on an
 * error path, so its own failure leaves the plain not_found.
 */
async function withSlugSuggestions(
  storage: Storage,
  e: PageNotFoundError,
  ctx: { isPublic: boolean; readSources: string[] | undefined; writeSource: string | undefined; remote: boolean },
): Promise<PageNotFoundError> {
  if (ctx.isPublic) return e;
  let slugs: string[];
  try {
    slugs = await suggestSlugs(storage, e.slug, {
      sourceIds: ctx.readSources,
      writeSource: ctx.writeSource,
      ...(ctx.remote ? { exclude: (slug: string, type: string | null) => isDiaryPage(type ?? undefined, slug) } : {}),
    });
  } catch (err) {
    console.error("[page-not-found] slug suggestions failed:", err instanceof Error ? err.message : err);
    return e;
  }
  // A hint never names a page the caller could not open (owner-only or member lineage).
  const closed = await closedPageSlugs(storage.engine(), slugs, ctx.remote).catch(() => new Set(slugs));
  slugs = slugs.filter((s) => !closed.has(s));
  if (slugs.length === 0) return e;
  const hint = `Did you mean ${slugs.map((s) => `\`${s}\``).join(", ")}?`;
  return new PageNotFoundError(e.slug, e.suggestion ? `${hint} ${e.suggestion}` : hint);
}

/**
 * An authenticated client with no write source is let through the tool gate
 * while MEMRAIN_TENANT_FAIL_CLOSED is off, and then reads as unscoped — the
 * operator's view. page_edit would write past the ownership fence and
 * purge_deleted_pages would reap every tenant's pages, so both refuse it.
 */
function requireOwnWriteSource(tool: string, authInfo: AuthInfo | undefined, writeSource: string | undefined): void {
  if (authInfo === undefined || writeSource !== undefined) return;
  throw new OperationError(
    "permission_denied",
    `no write source is granted to this client for '${tool}'`,
    "Request a token bound to a write source.",
  );
}

/**
 * Who a `request_id` belongs to: the grant, not the transport. An OAuth or PAT
 * caller is its client (and enrollment, on a shared connector) plus its write
 * source; the static public bearer is `public`; the trusted local path is
 * `operator`. Two callers never share a key space, so one cannot replay — or
 * probe — another's results.
 */
export function writeRequestPrincipal(opts: DispatchOptions, writeSource: string | undefined): string {
  const auth = opts.authInfo;
  const parts = [
    auth !== undefined ? `client:${auth.clientId}` : opts.isPublic ? "public" : "operator",
  ];
  if (auth?.spendId !== undefined && auth.spendId !== auth.clientId) parts.push(`enrollment:${auth.spendId}`);
  if (writeSource !== undefined) parts.push(`source:${writeSource}`);
  return parts.join("|");
}

/**
 * Run a write under its optional `request_id`: a retry of a completed call
 * replays the stored result with `replayed: true` and writes nothing.
 *
 * `run` gets the claimed key. A page write passes it down so its receipt
 * commits in the same transaction as the page; from then on the key reads as
 * done even if the derived work after the commit fails or the process dies,
 * and a retry replays that receipt instead of writing again. A failure before
 * the commit leaves no receipt, and only then is the claim released for a
 * retry to run the write. add_fact and add_timeline_event are one statement
 * with no work after it, and a re-run of either collapses onto the row already
 * on file, so for them the receipt stored after the call is enough.
 */
async function withWriteRequest(
  storage: Storage,
  tool: string,
  args: Record<string, unknown>,
  principal: string,
  run: (receipt: WriteRequestKey | undefined) => Promise<ToolCallResult>,
): Promise<ToolCallResult> {
  const requestId = args["request_id"];
  if (requestId === undefined) return run(undefined);
  if (typeof requestId !== "string" || requestId.trim().length === 0 || requestId.length > MAX_REQUEST_ID_LEN) {
    throw new OperationError(
      "invalid_params",
      `${tool}: \`request_id\` must be a non-blank string of at most ${MAX_REQUEST_ID_LEN} characters`,
      "Pass a short caller-generated id such as a UUID.",
    );
  }
  const engine = storage.engine();
  // A receipt repeats what the first call answered; on an address closed since
  // then the call runs instead, and is refused.
  const slug = args["slug"] ?? args["entity_slug"];
  if (typeof slug === "string" && (await closedWriteSlugs(engine, [slug])).size > 0) return run(undefined);
  const claim = await claimWriteRequest(engine, { principal, tool, requestId }, writeRequestArgsHash(args));
  if (claim.kind === "replay") {
    // The receipt also names what the call resolved to: rows closed since then are not told again.
    if (await receiptClosed(engine, tool, args, claim.result)) throw closedPlaceError(typeof slug === "string" ? slug : tool);
    return jsonResult({ ...claim.result, replayed: true });
  }
  const key: WriteRequestKey = { principal, tool, requestId, claimedAt: claim.claimedAt };
  let result: ToolCallResult;
  try {
    result = await run(key);
  } catch (e) {
    await releaseWriteRequest(engine, key);
    throw e;
  }
  const text = result.content[0]?.type === "text" ? result.content[0].text : undefined;
  if (result.isError || text === undefined) {
    await releaseWriteRequest(engine, key);
    return result;
  }
  try {
    await completeWriteRequest(engine, key, JSON.parse(text) as Record<string, unknown>);
  } catch (e) {
    // A page write keeps the receipt its transaction stamped, which still
    // blocks a second write; only the fuller response is lost.
    console.error(`[write-request] could not store the result of ${tool} ${requestId}:`, e instanceof Error ? e.message : e);
  }
  return result;
}

/** Whether a stored result, or a batch item it answers, names a page or a fact now closed to the caller. */
async function receiptClosed(engine: Engine, tool: string, args: Record<string, unknown>, result: Record<string, unknown>): Promise<boolean> {
  const rows = (v: unknown) => (Array.isArray(v) ? v as Array<Record<string, unknown> | null> : []);
  const told = [result, ...rows(result["items"])];
  const slugs = [...told, ...rows(args["items"])].flatMap((r) => [r?.["slug"], r?.["entity_slug"], ...rows(r?.["candidates"])])
    .filter((s): s is string & Record<string, unknown> => typeof s === "string");
  if ((await closedWriteSlugs(engine, slugs)).size > 0) return true;
  const facts = tool === "add_fact" ? told.map((r) => r?.["id"]).filter((id) => typeof id === "number") : [];
  const lineage = andMemberLineage("fact", "f.id");
  if (facts.length === 0 || lineage === "") return false;
  // scope: upstream the fact ids the caller's own receipt names, tested for closure alone
  const r = await engine.query(`SELECT 1 FROM entity_facts f WHERE f.id = ANY($1::bigint[]) AND NOT (TRUE${lineage}) LIMIT 1`, [facts]);
  return r.rows.length > 0;
}

/**
 * The optimistic-concurrency pair every conditional write takes. `force: true`
 * states an unconditional overwrite, so it cannot also name a version.
 */
function writePrecondition(tool: string, args: Record<string, unknown>): { expectedVersion?: number } {
  const expected = args["expected_version"];
  if (expected !== undefined && args["force"] === true) {
    throw new OperationError(
      "invalid_params",
      `${tool}: \`expected_version\` and \`force: true\` cannot be combined`,
      "Pass the version you read for a conditional write, or force: true for an intentional overwrite.",
    );
  }
  return typeof expected === "number" ? { expectedVersion: expected } : {};
}

function errResult(msg: string): ToolCallResult {
  return {
    content: [{ type: "text", text: msg }],
    isError: true,
  };
}

function jsonResult(payload: unknown): ToolCallResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
  };
}

async function searchPageFilters(storage: Storage, args: Record<string, unknown>): Promise<PageFilters> {
  const filters: PageFilters = {
    ...(args["types"] !== undefined ? { types: args["types"] as string[] } : {}),
    ...(typeof args["slug_prefix"] === "string" ? { slugPrefix: args["slug_prefix"] } : {}),
    ...(isPageKind(args["kind"]) ? { kind: args["kind"] } : {}),
  };
  validatePageFilters(filters, 20);
  return filters.types ? { ...filters, types: withAllWords(await pageKinds(storage.engine()), filters.types) } : filters;
}

async function pageTypeNotice(storage: Storage, asked: unknown, sources: string[] | undefined, remote: boolean): Promise<Record<string, unknown>> {
  if (!Array.isArray(asked) || asked.length === 0) return {};
  const params: unknown[] = [];
  const scope = andSourceScope("source_id", sources, params);
  const rows = await storage.engine().query<{ type: string }>(
    `SELECT DISTINCT type FROM pages WHERE deleted_at IS NULL${scope}${remote ? " AND slug NOT LIKE 'life/diary/%'" : ""}${andFolderSlug("source_id", "slug")}${andMemberLineage("page", "slug")} ORDER BY type`, params,
  );
  const available = rows.rows.map(r => r.type).filter(t => !remote || !isDiaryPage(t, ""));
  const kinds = await pageKinds(storage.engine());
  const unknown = asked.filter(t => !kinds.byWord.has(t) && !available.includes(t));
  return unknown.length ? { notice: "unknown_page_types", unknown_types: unknown, available_types: available } : {};
}

async function callSearch(
  storage: Storage,
  args: Record<string, unknown>,
  redact = false,
  readSources?: string[],
  isOperator = false,
  embedQuery?: SearchOptions["embedQuery"],
  adminPanel = false,
  signal?: AbortSignal,
  remote = !isOperator,
): Promise<ToolCallResult> {
  const q = args["q"];
  if (typeof q !== "string" || q.length === 0) {
    throw new OperationError(
      "invalid_params",
      "search: `q` is required",
      "Pass a non-empty `q` string.",
    );
  }
  const kArg = args["k"];
  // Default 20 — the hybrid-search return width a client that passes no `k`
  // gets, untrimmed: adaptive return only runs on `adaptive_return: true`, and
  // the score-cliff autocut was rejected (see return-policy.ts).
  let k = 20;
  if (kArg !== undefined) {
    if (!Number.isInteger(kArg) || (kArg as number) < 1 || (kArg as number) > 100) {
      throw new OperationError(
        "invalid_params",
        "search: `k` must be an integer in [1, 100]",
        "Pass `k` as an integer between 1 and 100.",
      );
    }
    k = kArg as number;
  }
  const tbArg = args["token_budget"];
  let tokenBudget: number | undefined;
  if (tbArg !== undefined) {
    if (
      !Number.isInteger(tbArg) ||
      (tbArg as number) < 1 ||
      (tbArg as number) > 200000
    ) {
      throw new OperationError(
        "invalid_params",
        "search: `token_budget` must be an integer in [1, 200000]",
        "Pass `token_budget` as an integer between 1 and 200000.",
      );
    }
    tokenBudget = tbArg as number;
  }
  const onCapture = adminPanel
    ? undefined
    : makeCaptureCallback(storage.engine(), storage.config(), {
        toolName: "mcp.search",
        remote: true,
      });
  // `-word` / `-"phrase"`: the arms search the rest; matching rows are dropped.
  const exclusions = parseSearchExclusions(q, "search");
  const searchQ = exclusions.hasExclusions ? exclusions.cleanQuery : q;
  // Pagination: fetch offset extra hits in one ranked pass, slice below.
  const offset =
    typeof args["offset"] === "number"
      ? Math.max(0, Math.floor(args["offset"] as number))
      : 0;
  const searchOpts: SearchOptions = { k: k + offset, ...(remote ? { remote: true } : {}), ...(redact ? { redact: true } : {}) };
  // Per-call mode bundle — OPERATOR ONLY (a tenant token cannot escalate to
  // the paid tokenmax bundle; its mode is silently ignored). Mapped onto
  // per-call knobs, which win over env + active bundle.
  applyPerCallMode(searchOpts, args["mode"], isOperator);
  if (adminPanel) Object.assign(searchOpts, adminPanelSearchKnobs(q));
  if (onCapture) searchOpts.onCapture = onCapture;
  if (tokenBudget !== undefined) searchOpts.tokenBudget = tokenBudget;
  if (readSources !== undefined) searchOpts.sourceIds = readSources;
  if (signal) searchOpts.signal = signal;
  // Optional per-call filters — strings validated by the op contract.
  if (typeof args["lang"] === "string" && args["lang"]) searchOpts.lang = args["lang"];
  if (typeof args["symbol_kind"] === "string" && args["symbol_kind"]) {
    searchOpts.symbolKind = args["symbol_kind"];
  }
  const dateBound = (name: "since" | "until"): string | undefined => {
    const v = args[name];
    if (v === undefined || v === null || v === "") return undefined;
    if (typeof v !== "string") {
      throw new OperationError(
        "invalid_params",
        `search: \`${name}\` must be a string`,
        `Pass \`${name}\` as an ISO date, datetime, or relative duration (7d / 2w / 1y).`,
      );
    }
    // Normalize here so the documented relative forms (7d / 2w / 1y) and
    // whole-day plain dates work over MCP; garbage throws OperationError
    // inside the resolver instead of silently dropping the bound.
    return resolveDateBoundary(v, name);
  };
  const pageFilters = await searchPageFilters(storage, args);
  Object.assign(searchOpts, pageFilters);
  const minTrust = parseMinTrust(args["min_trust"], "search");
  if (minTrust) searchOpts.minTrust = minTrust;
  const typeNotice = await pageTypeNotice(storage, args["types"], readSources, !isOperator);
  const since = dateBound("since");
  const until = dateBound("until");
  if (since) searchOpts.since = since;
  if (until) searchOpts.until = until;
  // Structural two-pass expansion (code graph) — strings/ints validated by the
  // op contract; walk_depth clamped to the engine cap defensively.
  if (typeof args["near_symbol"] === "string" && args["near_symbol"]) {
    searchOpts.nearSymbol = args["near_symbol"];
  }
  if (typeof args["walk_depth"] === "number") {
    searchOpts.walkDepth = Math.min(Math.max(args["walk_depth"], 0), 2);
  }
  // Per-signal ranking attribution (search --explain). Validated as a
  // boolean by the op contract; only an explicit true opts in.
  if (args["explain"] === true) { searchOpts.explain = true; searchOpts.diagnostics = isOperator; }
  if (embedQuery) searchOpts.embedQuery = embedQuery;
  const budget = resolveSearchKnobs(searchOpts).tokenBudget;
  if (exclusions.hasExclusions) widenForExclusions(searchOpts);
  // The public path hides page text, and an exclusion was judged on the ranked chunk: both keep it.
  const passages = !redact && !exclusions.hasExclusions && tokenBudget === undefined;
  if (passages) searchOpts.tokenBudget = Number.MAX_SAFE_INTEGER;
  let meta: SearchMeta | undefined;
  searchOpts.onMeta = (m) => {
    meta = m;
  };
  // Replaced pages trade places last, among the rows this call returns.
  let superseded: SupersededPass = async (rows) => [...rows];
  searchOpts.deferSuperseded = (pass) => { superseded = pass; };
  const hitsAll = await hybridSearch(storage, searchQ, searchOpts);
  // With exclusions the offset is taken after the fences and the cut (below).
  const hitsOffset = offset > 0 && !exclusions.hasExclusions ? hitsAll.slice(offset) : hitsAll;
  // Diary fence: a non-operator caller (public bearer OR OAuth tenant, even one
  // scoped into the diary's own source) must never receive life/diary/* page
  // chunks. Public also drops ALL page:// hits just below; this additionally
  // covers the OAuth tenant, whose page hits are otherwise returned verbatim.
  const hits = await fenceOwnerOnlyHits(storage.engine(), fenceDiaryHits(hitsOffset, !remote), remote);
  // Public ingress: drop page-derived mirror hits entirely. A page slug
  // (`page://people/<name>`) and title are author-written identifiers — the
  // exact PII the redaction layer suppresses — and search is a free-text
  // enumeration surface. page_put is internal-only; its content stays
  // internal-only in search too. Internal callers (no redaction) still get
  // page hits. Flip this if public page discovery is ever wanted.
  const visible = redact
    ? (hits as unknown as Record<string, unknown>[]).filter(
        (h) =>
          !(
            typeof h["sourcePath"] === "string" &&
            isPageSourcePath(h["sourcePath"])
          ),
      )
    : hits;
  const bodies = (redact
    ? redactBodies(visible as unknown as Record<string, unknown>[])
    : visible) as SearchHit[];
  // Exclusions judge only rows the caller may see, in the text it sees, so a
  // fenced or redacted row can never change what comes back.
  const kept = exclusions.hasExclusions ? dropExcludedRows(bodies, exclusions).slice(offset, offset + k) : bodies;
  const shown = passages ? await matchingPassages(storage, kept, searchQ, readSources, budget, isOperator) : kept;
  const snippets = capHitSnippets(shown, searchSnippetChars(), readSources);
  // The public path never frames, so an excluding search applies the budget here.
  const out = await superseded(!redact ? await frameSearchHits(storage, snippets, readSources, budget)
    : exclusions.hasExclusions && budget !== undefined ? applyTokenBudget(snippets, budget) : snippets);
  if (meta && out.length < snippets.length) meta = { ...meta, degraded: [...new Set([...meta.degraded, "budget_truncated" as const])] };
  // Non-operators see corpus-independent reason codes only, keyed on the caller
  // rather than on body redaction: counts are an existence oracle even when
  // bodies are opted in.
  const metaOut = responseSearchMeta(meta, out as ReadonlyArray<{ evidence?: Evidence }>, isOperator);
  const metaField = { ...spendNoticeField(metaOut?.degraded), ...(metaOut ? { meta: metaOut } : {}), ...typeNotice,
    ...await termSignals(storage, searchQ, withShownText(out, kept, shown), readSources, isOperator, searchOpts, out) };
  if (out.length === 0) {
    return jsonResult({ ok: true, hits: out, ...emptyRetrievalHint(readSources, metaOut), ...metaField });
  }
  // A set-shaped question ("all the companies that…", "what are the different
  // approaches to…") gets a plausible non-empty list the caller has no way to
  // tell is partial. Say so, and name the free way to more rows, rather than
  // letting the count imply completeness. Advisory only: the hits are unchanged.
  if (looksConceptShaped(q)) {
    const hint = {
      use: "search",
      with: k < 50 ? { k: 50 } : { k, offset: offset + k },
      why:
        "This reads as a question about a whole set, and these hits may be a part of it. " +
        "Ask for more rows, or ask again in the words the notes would use.",
    };
    return jsonResult({ ok: true, hits: out, hint, ...metaField });
  }
  return jsonResult({ ok: true, hits: out, ...metaField });
}

/**
 * The rows with the passages of their pages that match the question
 * (page-passages.ts). A page that holds a credential keeps its ranked chunk for
 * a caller whose answer is scanned: a cut can hide from the scan what the whole
 * text shows it.
 */
async function matchingPassages<T extends { chunkId: string; documentId: string; content: string; sourcePath: string; source_id?: string | null }>(
  storage: Storage, hits: readonly T[], q: string, readSources: string[] | undefined, budget: number | undefined, isOperator: boolean,
): Promise<T[]> {
  const allowed = !isOperator && outputRedactionEnabled() ? allowedFingerprints() : null;
  return withMatchingPassages(storage.engine(), hits, q, {
    ...(readSources !== undefined ? { sourceIds: readSources } : {}), maxChars: searchSnippetChars(), ...(budget !== undefined ? { budget } : {}),
    ...(allowed ? { mayCut: (text: string) => {
      const whole = { content: [{ type: "text" as const, text: JSON.stringify({ text }) }] };
      return redactToolResult(whole, allowed) === whole;
    } } : {}),
  });
}

/**
 * The returned rows with the text they were cut from (the ranked chunk and the
 * passages, before the snippet cap and the trust frame), so a word past the cut
 * is not reported as missing and a frame label is not counted as found.
 */
function withShownText<R extends { chunkId: string; title?: string | null }>(
  returned: readonly R[], ...uncut: ReadonlyArray<ReadonlyArray<{ chunkId: string; content: string; title?: string | null }>>
): Array<{ content: string; title?: string | null }> {
  const full = new Map<string, { content: string; title?: string | null }>();
  for (const r of uncut.flat()) {
    const seen = full.get(r.chunkId);
    full.set(r.chunkId, seen === undefined || seen.content === r.content ? r : { ...r, content: `${seen.content}\n${r.content}` });
  }
  return returned.flatMap(r => {
    const u = full.get(r.chunkId);
    return u ? [{ content: u.content, title: u.title ?? r.title ?? null }] : [];
  });
}

/**
 * An excluding search ranks a wider pool, and no token budget cuts it before the
 * cut: the caller drops excluded rows after its fences and applies the budget.
 */
function widenForExclusions(opts: SearchOptions): void {
  const k = opts.k ?? 10;
  opts.k = Math.min(k * 3, k + 60);
  opts.tokenBudget = Number.MAX_SAFE_INTEGER;
}

/**
 * `missing_from_results` (query words no returned row holds), for the operator
 * `missing_term_pages` (pages holding each of those words, which counts pages
 * the fences would hide from anyone else), and `filter_hint` (a date in the
 * query that became no time range). Advisory: the hits are unchanged.
 */
async function termSignals(
  storage: Storage, q: string, rows: ReadonlyArray<{ content?: string | null; title?: string | null }>,
  readSources: string[] | undefined, isOperator: boolean, bounds: { since?: string | undefined; until?: string | undefined },
  response: unknown,
): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  // Judge the text the caller receives: a non-operator's results are scanned for
  // credentials on the way out, so a word only a redacted secret holds is missing.
  const shown = !isOperator && outputRedactionEnabled() ? redactedRows(rows, response) : rows;
  const missing = missingFromResults(q, shown);
  if (missing.length > 0) {
    out["missing_from_results"] = missing;
    // The counts ignore folder rules, so a reader they restrict (the internal ingress) gets none.
    if (isOperator && !folderRestricted()) {
      try {
        const counts = await termPageCounts(storage.engine(), missing, readSources);
        out["missing_term_pages"] = Object.fromEntries(missing.map(t => {
          const n = counts.get(t) ?? 0;
          return [t, n > TERM_PAGE_COUNT_CAP ? `${TERM_PAGE_COUNT_CAP}+` : n];
        }));
      } catch {
        // Advisory count: a failed read leaves it out, never fails the search.
      }
    }
  }
  const hint = filterHint(q, dayInZone(new Date(), thinkTimeZone()), bounds);
  if (hint) out["filter_hint"] = hint;
  return out;
}

/**
 * The rows as the output redaction would return them (dispatchTool's non-operator
 * scan). The scan shares one echo dictionary across the whole response, so the
 * rest of the response (hits as returned, facts) is scanned with them: a value a
 * fact names as a credential is redacted in a row too.
 */
function redactedRows(
  rows: ReadonlyArray<{ content?: string | null; title?: string | null }>, response: unknown,
): Array<{ content?: string | null; title?: string | null }> {
  const scanned = redactToolResult({ content: [{ type: "text", text: JSON.stringify({ rows, response }) }] }, allowedFingerprints());
  return (JSON.parse(scanned.content[0]!.text) as { rows: Array<{ content?: string | null; title?: string | null }> }).rows;
}

/**
 * The `meta` block a search-backed tool returns. The operator gets the full
 * meta with `returned` re-counted and the confidence grade re-read from the
 * hits actually returned: the search graded its own head, which an `offset`
 * slices away. A cache hit's grade claims nothing and stays. Everyone else (public
 * ingress and OAuth tenants alike) gets the redacted form: `retrieved`,
 * keyword_zero and budget_truncated are measured before hydrate re-scopes the
 * pool and before the diary/page fences, so they would confirm fenced matches.
 */
function responseSearchMeta(
  meta: SearchMeta | undefined,
  returnedHits: ReadonlyArray<{ evidence?: Evidence }>,
  isOperator: boolean,
): SearchMeta | ReturnType<typeof publicSearchMeta> | undefined {
  if (!meta) return undefined;
  if (!isOperator) return publicSearchMeta(meta);
  const confidence =
    meta.confidence && meta.confidence.grade !== "unknown"
      ? gradeConfidence(returnedHits)
      : meta.confidence;
  return { ...meta, returned: returnedHits.length, ...(confidence ? { confidence } : {}) };
}

function spendNoticeField(degraded: readonly string[] | undefined): { search_notice?: string } {
  const notice = spendNotice(degraded);
  return notice === null ? {} : { search_notice: notice };
}

/** Receives only caller-visible meta; hidden matches must not change the hint. */
function emptyRetrievalHint(readSources?: string[], meta?: Pick<SearchMeta, "degraded">): Record<string, unknown> {
  if (readSources?.length === 0) return { hint: { status: "grant_sources_empty", try: ["Ask the operator to grant a readable source."] } };
  const reasons = meta?.degraded.filter(r => r !== "keyword_zero") ?? [];
  const notice = spendNotice(reasons);
  return { hint: reasons.length > 0
    ? { status: "retrieval_degraded", reasons, try: [notice ?? "Retry the query; check server health if this persists."] }
    : { status: "retrieval_healthy", try: ["Use fewer or different terms.", "Broaden the date, type or slug filters."] } };
}

async function frameSearchHits<T extends { chunkId: string; content: string; title?: string | null }>(
  storage: Storage, hits: readonly T[], readSources?: string[], tokenBudget?: number,
) {
  const generated = await markGeneratedChunks(storage.engine(), hits, readSources);
  const framed = (await markChunkTrust(storage.engine(), generated, readSources)).map(frameMarkedContent);
  return tokenBudget === undefined ? framed : applyTokenBudget(framed, tokenBudget);
}

const URI_SCHEME = /^[a-z][a-z0-9+.-]+:\/\//i;

/**
 * A remote label names a path the daemon's sweeps and cycle may later judge
 * by prefix; `..`, `./` and `//` let the same label read as one source's path
 * and resolve into another's. `page://…` style labels keep their `//`.
 */
function isNormalizedLabel(sourcePath: string): boolean {
  const scheme = URI_SCHEME.exec(sourcePath)?.[0] ?? "";
  const rest = sourcePath.slice(scheme.length);
  if (rest.split("/").some((seg) => seg === ".." || seg === ".")) return false;
  return posix.normalize(rest) === rest || rest === "";
}

/**
 * Why a non-operator's inline label may not be written, or null. A label under
 * a vault/code root names a file the daemon's own re-reads refresh, and one
 * under another source's prefix lands in that source's namespace.
 */
async function inlineLabelSquat(
  engine: Engine,
  sourcePath: string,
  writeSource: string | undefined,
): Promise<string | null> {
  for (const root of loadAllowedRootSpellings()) {
    const base = root.endsWith("/") ? root.slice(0, -1) : root;
    if (sourcePath === base || sourcePath.startsWith(`${base}/`)) {
      return "lies under a configured vault/code root";
    }
  }
  const owner = await resolveSourceForPath(engine, sourcePath);
  if (owner !== null && owner !== writeSource) {
    return `lies under source ${owner}'s path prefix`;
  }
  return null;
}

async function callIndex(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
  isOperator = false,
  trustTier: TrustTier = "owner",
): Promise<ToolCallResult> {
  const path = args["path"];
  if (typeof path === "string" && path.length > 0) {
    // The `path` form reads a file off the daemon's filesystem. Even though
    // isWithinAllowedRoot caps it to the vault/code roots, only the operator
    // may trigger a server-side file read — public and OAuth tenant callers
    // index inline (`sourcePath` + `text`) only. indexFile carries no write
    // source, so a tenant reaching it would mint an unowned document.
    if (!isOperator) {
      return errResult(
        "index: the `path` form is internal-only; pass `sourcePath` + `text` " +
          "to index inline content",
      );
    }
    let allowed: boolean;
    try {
      allowed = isWithinAllowedRoot(path);
    } catch (e) {
      if (e instanceof PathGuardConfigError) return errResult(e.message);
      throw e;
    }
    if (!allowed) {
      return errResult(
        "index: path is outside the configured MEMRAIN_VAULT_PATHS / " +
          "MEMRAIN_CODE_PATHS roots — refusing to index",
      );
    }
    // indexFile refuses a row a tenant's inline `index` labelled with this path
    // first, the same check every local read of a file makes.
    const r = await indexFile(storage, path);
    return jsonResult({ ok: true, ...r });
  }
  const sourcePath = args["sourcePath"];
  const text = args["text"];
  if (typeof sourcePath === "string" && typeof text === "string") {
    if (!isOperator && !isNormalizedLabel(sourcePath)) {
      return errResult(
        "index: `sourcePath` must be a normalized path — no `.` or `..` " +
          "segments and no repeated `/`",
      );
    }
    if (!isOperator) {
      const squat = await inlineLabelSquat(storage.engine(), sourcePath, writeSource);
      if (squat) return errResult(`index: \`sourcePath\` ${squat}; choose a label in your own namespace`);
    }
    // The `path` form above goes through indexFile, which canonicalizes to an
    // absolute source_path. This form deliberately does NOT: the caller's
    // `sourcePath` is a label in THEIR namespace (a laptop's /vault path, a
    // `page://` slug), and resolving a relative one against the daemon's cwd
    // would mint a local path that no file ever occupied.
    //
    // Trust boundary: the inline `sourcePath`+`text` form is the remote-reachable
    // ingest. Fail-closed — any caller but the operator is untrusted, token
    // holders without a write source included, so gate-owned frontmatter
    // markers get stripped.
    const remote = !isOperator;
    const r = await indexDocument(
      storage,
      { sourcePath, text, ...(writeSource ? { sourceId: writeSource } : {}) },
      { remote, trustTier, ...(remote && writeSource === undefined ? { createOnly: true, beforeCommit: (tx) => refuseExistingDocument(tx, sourcePath) } : {}) },
    );
    return jsonResult({ ok: true, ...r });
  }
  return errResult("index: pass either `path` or both `sourcePath` and `text`");
}

/** A caller with no source of its own (the public bearer) only adds: the ownership check of the write compares sources, and it names none. */
async function refuseExistingDocument(tx: Pick<Engine, "query">, sourcePath: string): Promise<void> {
  // A page's own document is refused whether or not it is there, so the answer does not tell which pages exist.
  if (!isPageSourcePath(sourcePath)) {
    // scope: upstream only whether the label the caller named is taken
    const r = await tx.query(`SELECT 1 FROM documents WHERE source_path = $1 LIMIT 1`, [sourcePath]);
    if (r.rows.length === 0) return;
  }
  throw new OperationError("permission_denied", `document '${sourcePath}' is owned by another source`, "Index under another source_path.");
}

async function callBacklinks(
  storage: Storage,
  args: Record<string, unknown>,
  redact = false,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  const name = args["name"];
  if (typeof name !== "string" || name.length === 0) {
    return errResult("backlinks: `name` is required");
  }
  // The name feeds a trigram scan over every live page in scope.
  if (name.length > 256) {
    return errResult("backlinks: `name` must be at most 256 characters");
  }
  const opts: Parameters<typeof findBacklinks>[2] = {};
  const type = args["type"];
  if (type !== undefined) {
    if (typeof type !== "string" || !VALID_ENTITY_TYPES.has(type as EntityType)) {
      return errResult(`backlinks: invalid type ${String(type)}`);
    }
    opts.type = type as EntityType;
  }
  const limit = args["limit"];
  if (limit !== undefined) {
    if (
      !Number.isInteger(limit) ||
      (limit as number) < 1 ||
      (limit as number) > 1000
    ) {
      return errResult("backlinks: `limit` must be in [1, 1000]");
    }
    opts.limit = limit as number;
  }
  if (readSources !== undefined) opts.sourceIds = readSources;
  if (remote) { opts.excludeTarget = isDiarySlug; opts.excludeDiary = true; }
  opts.includeOverflow = true;
  let hits = await findBacklinks(storage, name, opts);
  // Diary fence: drop backlinks originating from a diary page (its mirror
  // source_path carries the life/diary/* slug) for a non-operator caller.
  // Edges into a diary target are dropped by `excludeTarget` above; this
  // drops edges out of a diary page.
  if (remote) hits = hits.filter((h) => !isDiarySourcePath(h.sourcePath));
  const requested = opts.limit ?? 50;
  const truncated = hits.length > requested;
  hits = hits.slice(0, requested);
  // Public ingress: `surfaceForm` is note-authored free text — strip it,
  // mirroring the search/page/fact body redaction policy.
  const out = redact
    ? redactBacklinks(hits as unknown as Record<string, unknown>[])
    : hits;
  return jsonResult({ ok: true, name, hits: out, truncated });
}

async function callStats(storage: Storage, reads?: ReadonlySet<string>): Promise<ToolCallResult> {
  const stats = await storage.stats();
  const pageTypes = await pageTypeDistribution(storage.engine(), reads);
  return jsonResult({ ok: true, ...stats, page_types: pageTypes });
}

/**
 * How the corpus is typed, and which types nobody declared.
 *
 * `page_put` permits an ad-hoc type, and the brain's own writers use four that
 * are no kind of page (core/kinds.ts). Nothing counted the result, so a typo (`peson`,
 * `Person`) or a writer quietly drifting to a new label stayed invisible until
 * somebody noticed a page missing from a type-filtered read. Counting is the
 * whole fix — this reports, it never rejects. An app is told the words of the
 * sources in `reads` and how many pages the others hold.
 */
async function pageTypeDistribution(engine: Engine, reads?: ReadonlySet<string>): Promise<{
  by_type: { type: string; count: number }[];
  unknown_types: string[];
  unknown_pages: number;
  pages_elsewhere?: number;
}> {
  const r = await engine.query<{ type: string | null; n: string; mine: boolean }>(
    `SELECT type, count(*)::text AS n, ($1::text[] IS NULL OR COALESCE(source_id = ANY($1), false)) AS mine
       FROM pages
      WHERE deleted_at IS NULL
      GROUP BY type, mine
      ORDER BY count(*) DESC, type ASC`,
    [reads === undefined ? null : [...reads]],
  );
  const known = (await pageKinds(engine)).byWord;
  const byType = r.rows.filter((row) => row.mine).map((row) => ({
    type: row.type ?? "(untyped)",
    count: Number(row.n),
  }));
  const unknown = byType.filter((t) => !known.has(t.type));
  return {
    by_type: byType,
    unknown_types: unknown.map((t) => t.type),
    unknown_pages: unknown.reduce((sum, t) => sum + t.count, 0),
    ...(reads === undefined ? {} : { pages_elsewhere: r.rows.reduce((sum, row) => row.mine ? sum : sum + Number(row.n), 0) }),
  };
}

/**
 * Per-source health breakdown. Only the operator, outside folder rules, sees
 * the whole-brain `health` roll-up and the NULL '(unclassified)' bucket. For
 * everyone else a missing `readSources` means every registered source, not
 * operator authority, and the counts follow the page lineage rules. A scan the
 * statement timeout cut off is reported as not checked; any other error fails.
 */
async function callSourceHealth(
  storage: Storage,
  readSources?: string[],
  isOperator = false,
  remote = true,
): Promise<ToolCallResult> {
  const engine = storage.engine();
  const wholeBrain = isOperator && readSources === undefined && !folderRestricted();
  const sources = wholeBrain ? undefined : readSources ?? (await listSources(engine)).map((s) => s.id);
  const payload: Record<string, unknown> = { ok: true, perSource: null };
  try {
    payload.perSource = await collectPerSourceHealth(engine, sources, { remote });
    if (wholeBrain) payload.health = await sharedBrainHealth(engine);
  } catch (e) {
    if (!isStatementTimeoutError(e)) throw e;
    payload.could_not_check = couldNotCheck("source_health", e).detail;
  }
  return jsonResult(payload);
}

const VALID_FRICTION = VALID_FRICTION_KINDS;

const VALID_SEVERITY: ReadonlySet<string> = new Set([
  "confused",
  "error",
  "blocker",
  "nit",
]);

async function callLogFriction(
  storage: Storage,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const kind = args["kind"];
  if (typeof kind !== "string" || !VALID_FRICTION.has(kind as FrictionKind)) {
    return errResult(
      `log_friction: kind must be one of ${[...VALID_FRICTION].join("|")}`,
    );
  }
  const input: Parameters<typeof logFriction>[1] = {
    kind: kind as FrictionKind,
  };
  if (typeof args["query"] === "string") input.query = args["query"];
  if (typeof args["reason"] === "string") input.reason = args["reason"];
  if (typeof args["sourcePath"] === "string") input.sourcePath = args["sourcePath"];
  if (typeof args["severity"] === "string") {
    if (!VALID_SEVERITY.has(args["severity"])) {
      return errResult(
        `log_friction: severity must be one of ${[...VALID_SEVERITY].join("|")}`,
      );
    }
    input.severity = args["severity"] as
      | "confused"
      | "error"
      | "blocker"
      | "nit";
  }
  if (
    args["extra"] !== undefined &&
    typeof args["extra"] === "object" &&
    args["extra"] !== null
  ) {
    input.extra = args["extra"] as Record<string, unknown>;
  }
  await logFriction(storage.engine(), input);
  return jsonResult({ ok: true });
}

// ---------------------------------------------------------------------------
// Page tools — DB-canonical page store. page_put / page_append are
// PUBLIC_WRITE_TOOLS: the public bearer CAN reach them when
// MEMRAIN_PUBLIC_WRITE=1, so their content is untrusted — `isPublic` is threaded
// into the search mirror to strip gate-owned frontmatter markers (see
// indexer.ts trust boundary). page_delete / page_restore / page_revert are in
// FORBIDDEN_MCP_TOOLS_FROM_PUBLIC and never reachable from the public bearer.
// MCP dispatch trusts the transport layer to have already enforced those gates.
// ---------------------------------------------------------------------------

/**
 * Provenance a REMOTE caller may not claim.
 *
 * `page_versions.written_by` is what the orphan policy reads to tell a page the
 * brain wrote for itself from one a person wrote. A remote caller that stamps
 * `extract-atoms` on its own page would drop that page out of the operator's
 * orphan report — the same laundering `add_fact` already refuses. Internal
 * callers (the synthesis phases) are unaffected: they do not come through here.
 */
function sanitizeWrittenBy(
  value: unknown,
  remoteIdentity: string | undefined,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const v = value.trim();
  if (v.length === 0) return undefined;
  if (remoteIdentity === undefined) return v;
  return isExcludedOrphanWriter(v) ? remoteIdentity : v;
}

function asPageInput(
  args: Record<string, unknown>,
  remoteIdentity?: string,
): PageInput | string {
  if (typeof args["slug"] !== "string") return "page_put: `slug` is required";
  // `type` is OPTIONAL: when omitted, putPage infers it from the slug's first
  // segment (people/… → person), defaulting to `note`.
  const input: PageInput = { slug: args["slug"] };
  if (typeof args.reason === "string") input.change_reason = args.reason;
  if (typeof args["type"] === "string") input.type = args["type"];
  if (typeof args["title"] === "string") input.title = args["title"];
  if (
    typeof args["compiled_truth"] === "object" &&
    args["compiled_truth"] !== null
  ) {
    input.compiled_truth = args["compiled_truth"] as Record<string, unknown>;
  }
  if (typeof args["markdown_body"] === "string") {
    input.markdown_body = args["markdown_body"];
  }
  const writtenBy = sanitizeWrittenBy(args["written_by"], remoteIdentity);
  if (writtenBy !== undefined) input.written_by = writtenBy;
  if (args["allow_empty_body"] === true) {
    input.allowEmptyBody = true;
  }
  if (typeof args["allowAdHocType"] === "boolean") {
    input.allowAdHocType = args["allowAdHocType"];
  }
  return input;
}

/**
 * MEMRAIN_REQUIRE_WRITE_PRECONDITION: what an MCP page_put that overwrites a
 * live page without `expected_version` (and without `force: true`) gets —
 * `off` (default) nothing, `warn` a `warnings` entry, `refuse` the
 * `precondition_required` error. Only MCP page_put reads it: putPage's
 * internal callers write without a version on purpose.
 */
export function writePreconditionPolicy(): "warn" | "refuse" | undefined {
  const v = (process.env["MEMRAIN_REQUIRE_WRITE_PRECONDITION"] ?? "").trim().toLowerCase();
  if (v === "warn") return "warn";
  if (v === "refuse" || v === "1" || v === "true") return "refuse";
  return undefined;
}

async function callPagePut(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
  isPublic = false,
  remoteIdentity?: string,
  receipt?: WriteRequestKey,
  principal?: string,
  trustCeiling?: TrustTier,
  chronicleTrusted?: boolean,
  remote = true,
  derivedFrom?: DerivationInputs,
  wholeText?: boolean,
  beforeWrite?: (tx: Engine) => Promise<void>,
  withinWrite?: (tx: Engine, written: PutResult) => Promise<void>,
  keepOwnText?: true,
): Promise<ToolCallResult> {
  const input = asPageInput(args, remoteIdentity);
  if (typeof input === "string") return errResult(input);
  if (writeSource) input.source_id = writeSource;
  if (trustCeiling !== undefined) input.trust_tier = trustCeiling;
  if (derivedFrom !== undefined || withinWrite !== undefined) {
    input.withinWrite = async (tx, written) => {
      await withinWrite?.(tx, written);
      if (written.held || derivedFrom === undefined) return;
      await recordDerivationOrigins(tx, "page", written.slug, writeSource ?? "default", derivedFrom);
      await recordLineageRefs(tx, "page", written.slug, derivedFrom);
    };
  }
  const { expectedVersion } = writePrecondition("page_put", args);
  if (expectedVersion !== undefined) input.expectedVersion = expectedVersion;
  if (receipt !== undefined) input.receipt = receipt;
  if (principal !== undefined) input.written_by_principal = principal;
  const policy = writePreconditionPolicy();
  if (policy !== undefined && args["force"] !== true) input.preconditionPolicy = policy;
  if (args["allow_shrink"] === true || wholeText === true) input.allowShrink = true;
  if (beforeWrite !== undefined) input.beforeWrite = beforeWrite;
  if (keepOwnText === true) input.keepOwnText = true;
  input.refusePart = true;
  if (args["refuse_lowering"] === true) input.refuseLowering = true;
  input.requireCleanNewSlug = true;
  const r = await putPage(storage, input);
  const derived = await finishWrite(r.slug, () => afterPageWrite(storage, r, writeSource, isPublic, remote, "page_put", args["wait_for_index"] === true, false, chronicleTrusted));
  return jsonResult({ ok: true, ...r, ...derived });
}

const UNFINISHED = "The page is saved, so do not send this change again. A step after saving failed: the nightly run finishes its links and its search entry; dates, facts and takes written in the page follow with its next change.";

/**
 * Runs the work that follows a committed page write. Its failure is not the
 * write's: told as an error, the caller would send the same text again.
 */
async function finishWrite(slug: string, work: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  try {
    return await work();
  } catch (e) {
    console.error(`[mcp] ${slug} is saved, but the work after it failed:`, e instanceof Error ? e.message : e);
    return { unfinished: UNFINISHED };
  }
}

/**
 * Everything a page_put or page_edit does after the page row commits: links,
 * mentions, typed and verb edges, body timeline, the search mirror, the
 * on-write extraction backstops, and the facts and takes fences. Returns the
 * response fields it produces.
 */
async function afterPageWrite(
  storage: Storage,
  r: { slug: string; changed: boolean; content_hash: string },
  writeSource: string | undefined,
  isPublic: boolean,
  /** Not the operator or the brain owner: gets no broken-link advisory. */
  remote: boolean,
  op: "page_put" | "page_edit" | "takes_add" | "takes_update" | "takes_supersede" | "takes_resolve",
  waitForIndex: boolean,
  skipTakesSync = false,
  chronicleTrusted = !isPublic && writeSource === undefined,
): Promise<Record<string, unknown>> {
  let mirror: Awaited<ReturnType<typeof mirrorOrQueue>> = {};
  let chronicleBackstop = false;
  let bodyTimeline: BodyTimelineSyncResult | undefined;
  let brokenLinks: BrokenLinkAdvisory | null = null;
  if (r.changed) {
    // Fetch the canonical row once: an omitted title lands as NULL while an
    // omitted body keeps the page's current one, so the stored row — not the
    // caller's input — is what actually became searchable.
    const page = await getPage(storage, r.slug);
    const body = page?.markdown_body ?? "";
    // Every derived write below carries the PAGE's source, not the caller's.
    // An unscoped operator write is allowed onto a named-source page
    // (pages.ts), and these reconcilers read an omitted source as "unscoped":
    // links.ts deletes the slug's edges across sources and reinserts them as
    // `default`, and facts-reconcile does the same to fenced facts. The page
    // would keep its owner while its edges, facts and watermark silently moved
    // to another tenant's view. A scoped caller can only reach a page it owns,
    // so for it the two are the same value.
    const derivedSource = page?.source_id ?? writeSource;
    brokenLinks = brokenLinkAdvisory(await syncWikilinksForPage(storage, r.slug, body, derivedSource), remote);
    // Gazetteer auto-link (opt-in, MEMRAIN_GAZETTEER=1) — derives `mentions`
    // edges from plain-text references to known entity pages.
    await syncMentionsForPage(storage, r.slug, body, derivedSource);
    // Typed-link inference (opt-in, MEMRAIN_TYPED_LINKS=1) — derive works_at /
    // founded / attended / … edges from frontmatter fields.
    if (typedLinksEnabled() && page) {
      await syncTypedLinksForPage(storage, r.slug, page.type, page.compiled_truth, derivedSource);
    }
    // Verb-context typed edges from prose (opt-in MEMRAIN_LINK_VERB_INFER) —
    // owns link_kind='verb_ner', never touches the edges above.
    if (linkVerbInferEnabled() && page) {
      await syncVerbLinksForPage(storage, r.slug, page.type, body, derivedSource);
    }
    // Attendance on meeting pages no connector wrote (exact identity only).
    if (page) {
      await syncAttendanceForPage(storage.engine(), { slug: r.slug, type: page.type, body, compiledTruth: page.compiled_truth, sourceId: page.source_id, contentHash: page.content_hash });
    }
    // Dated body lines (`## Timeline` bullets, `### date` headers, citations)
    // become this page's own timeline rows; a keyed diff, so an unchanged
    // section keeps its row ids.
    bodyTimeline = await syncBodyTimelineForPage(storage, r.slug);
    // Advance the link-extraction watermark now that the full edge set is
    // synced (migration 051) — stamped after updated_at, so the staleness
    // predicate reads clean until the next edit / extractor-version bump.
    await stampLinksExtracted(storage.engine(), r.slug, derivedSource);
    // Mirror the page body into the search store so a page written via
    // page_put is findable. Best-effort: the canonical page write already
    // committed and is the source of truth — an embed failure must not fail
    // the write. The cycle backstop reconciles unindexed pages later.
    if (page) {
      mirror = await mirrorOrQueue(storage, page, isPublic || writeSource !== undefined, op, waitForIndex);
      // On-write fact extraction (default-OFF, best-effort). Only on a real
      // content change and only for prose-eligible pages.
      // NOT derivedSource: here `writeSource` only picks the serialization
      // key, and the job's provenance already comes from page.source_id
      // inside. (The chronicle helper below IS caller-trust-gated.)
      maybeEnqueueFactExtraction(storage, page, writeSource);
      // On-write chronicle backstop (default-OFF, operator or owner writes only).
      chronicleBackstop = await maybeEnqueueChronicleExtract(storage, page, chronicleTrusted);
    }
  }
  // Facts-fence reconcile on EVERY put (a no-op re-put is the repair path) —
  // it re-reads the current body and guards on content_hash itself. Same rule
  // as the derived writes above: the fence belongs to the page's owner, and an
  // unscoped operator must not re-home another source's facts to `default`.
  const factsSource =
    writeSource ?? (await getPage(storage, r.slug))?.source_id ?? undefined;
  const facts = await reconcileFactsForPage(storage, r.slug, r.content_hash, factsSource);
  // Takes-fence canon sync (mig 090): the page fence is the operator-authored
  // source of truth for takes, on every put.
  if (!skipTakesSync) await syncTakesForPage(storage, r.slug);
  return {
    ...mirror,
    ...(brokenLinks ? { broken_links: brokenLinks } : {}),
    ...(chronicleBackstop ? { chronicle_backstop: true } : {}),
    ...(bodyTimeline && (bodyTimeline.derived > 0 || bodyTimeline.removed > 0)
      ? { body_timeline: bodyTimeline }
      : {}),
    // The body has no facts fence but facts it once projected are still live.
    ...(facts.retained ? { facts_fence_absent: facts.retained } : {}),
    ...(facts.superseded_rows?.length ? { superseded_rows: facts.superseded_rows } : {}),
  };
}

/**
 * page_edit: exact-text replacements on a live page, under the same gates as
 * page_put (public write flag, write source, slug-prefix fence) plus two of
 * its own. A matcher answers whether text is in the page, so it is a read:
 * where this ingress withholds page bodies, or the page is a diary a remote
 * caller may not see, it is refused or reads as not found. And the page must
 * be the caller's own — another source's page reads as not found, never as
 * "owned by another source".
 */
async function callPageEdit(
  storage: Storage,
  args: Record<string, unknown>,
  ctx: {
    writeSource: string | undefined;
    isPublic: boolean;
    redact: boolean;
    remote: boolean;
    readSources: string[] | undefined;
    remoteIdentity: string | undefined;
    principal: string;
    receipt: WriteRequestKey | undefined;
    chronicleTrusted: boolean;
  },
): Promise<ToolCallResult> {
  const slug = args["slug"];
  if (typeof slug !== "string" || slug.length === 0) {
    throw new OperationError("invalid_params", "page_edit: `slug` is required", "Pass the slug of the page to edit.");
  }
  const expected = args["expected_version"];
  if (typeof expected !== "number" || !Number.isInteger(expected) || expected < 1) {
    throw new OperationError(
      "invalid_params",
      "page_edit: `expected_version` is required",
      "Read the page with page_get and pass its `version`.",
    );
  }
  const edits = parsePageEdits(args["edits"]);
  if (ctx.redact) {
    throw new OperationError(
      "permission_denied",
      "page_edit: page bodies are not readable on this ingress",
      "Use page_put to replace the whole page.",
    );
  }
  // The diff and the matcher both read the page, so the caller must be able to
  // read it as well as write it: a write grant outside the read grant, or a
  // token with a read grant and no write source, must not open a read path.
  const scope = ctx.writeSource !== undefined ? [ctx.writeSource] : ctx.readSources;
  const current = await getPageExact(storage, slug, scope);
  if (
    !current ||
    (ctx.readSources !== undefined && !ctx.readSources.includes(current.source_id)) ||
    (ctx.remote && isDiaryPage(current.type, current.slug)) ||
    // The match count is an oracle on the text: a page a folder rule or its lineage closes reads as missing.
    (await closedPageSlugs(storage.engine(), [current.slug], ctx.remote)).has(current.slug)
  ) {
    throw new PageNotFoundError(slug, "page_edit changes an existing page; create it with page_put first.");
  }
  const writtenBy = sanitizeWrittenBy(args["written_by"], ctx.remoteIdentity);
  const r = await putPage(storage, {
    slug,
    edits,
    change_reason: args.reason as string | undefined,
    expectedVersion: expected,
    allowAdHocType: true, // the page's own type
    written_by_principal: ctx.principal,
    ...(writtenBy !== undefined ? { written_by: writtenBy } : {}),
    ...(ctx.writeSource !== undefined ? { source_id: ctx.writeSource } : {}),
    ...(ctx.receipt !== undefined ? { receipt: ctx.receipt } : {}),
    ...(args["refuse_lowering"] === true ? { refuseLowering: true } : {}),
  });
  const derived = await finishWrite(r.slug, () => afterPageWrite(storage, r, ctx.writeSource, ctx.isPublic, ctx.remote, "page_edit", args["wait_for_index"] === true, false, ctx.chronicleTrusted));
  return jsonResult({
    ...pageEditResponse(r, edits.length, r.edited, r.secrets_found),
    ...derived,
  });
}

/**
 * Best-effort, default-OFF on-write fact extraction. When
 * MEMRAIN_FACTS_EXTRACTION is enabled AND the page is prose-eligible, enqueue a
 * bounded, fire-and-forget extraction job (paid Sonnet, budget-guarded inside
 * `extractFactsForPage`). NEVER blocks or fails the triggering write — the
 * queue absorbs errors, and a dropped/failed job is re-covered by the
 * conversation-facts backfill cycle phase. The write source scopes both the
 * per-session serialization key and the tenant the facts are written to.
 */
function maybeEnqueueFactExtraction(
  storage: Storage,
  page: { slug: string; type: string; markdown_body: string; source_id?: string; content_hash: string; compiled_truth?: unknown },
  writeSource?: string,
  extractionBody = page.markdown_body,
): void {
  if (!factsExtractionEnabled()) return;
  // A page whose truth keeps models away (model-read-opt-out.ts) is not read on write either.
  if (modelReadOptedOut(page)) return;
  // Diary interiority is never mined for facts — a hard privacy invariant that
  // sits above the generic prose gate (which admits type 'journal').
  if (isDiaryPage(page.type, page.slug)) return;
  const eligible = isFactsExtractionEligible(
    page.type,
    page.markdown_body,
    page.slug,
  );
  if (!eligible.ok) return;
  const sessionId = writeSource ?? page.source_id ?? "default";
  getFactsQueue().enqueue(
    () =>
      extractFactsForPage(storage, {
        slug: page.slug,
        type: page.type,
        body: extractionBody,
        expectedContentHash: page.content_hash,
        ...(page.source_id ? { sourceId: page.source_id } : {}),
      }).then(() => undefined),
    sessionId,
    err => writeFactsAbsorbLog(storage.engine(), page.slug, classifyFactsAbsorbError(err), "queued extraction failed", sessionId),
    reason => writeFactsAbsorbLog(storage.engine(), page.slug, reason, "on-write extraction interrupted; backfill can recover this page", sessionId),
  );
}

/** A diary/journal page. Its interiority is kept verbatim and never re-derived
 *  into facts OR chronicle events — a privacy invariant above the generic gates
 *  (facts admits type 'journal'; this refuses it). */
export function isDiaryPage(type: string | undefined, slug: string): boolean {
  const t = (type ?? "").trim().toLowerCase();
  return t === "diary" || t === "journal" || slug.startsWith("life/diary/");
}

/** Drop life/diary/* page-mirror hits for a non-operator caller (the diary
 *  fence over the raw-chunk search surfaces). Operator keeps everything. */
function fenceDiaryHits<T>(hits: T[], isOperator: boolean): T[] {
  if (isOperator) return hits;
  return (hits as unknown as Record<string, unknown>[]).filter(
    (h) => !(typeof h["sourcePath"] === "string" && isDiarySourcePath(h["sourcePath"])),
  ) as unknown as T[];
}

/**
 * Direct page-body reads must not confirm a diary page even exists to a
 * non-operator caller. Resolve whether `slug` names diary content in the
 * caller's scope: a life/diary/* slug is diary without a fetch; otherwise a
 * scoped read decides on the page's type (diary/journal). Returns false when
 * the page is missing/out-of-scope (the read then no-ops on its own). Callers
 * translate `true` into the SAME not_found the miss path returns, so a diary
 * page is indistinguishable from an absent one.
 */
async function isRemoteDiaryFenced(
  storage: Storage,
  slug: string,
  readSources: string[] | undefined,
): Promise<boolean> {
  if (isDiaryPage(undefined, slug)) return true;
  const scopeIds = readSources;
  const pg = await getPage(storage, slug, scopeIds);
  if (pg === null) return false;
  return isDiaryPage(pg.type, pg.slug) || (await closedPageSlugs(storage.engine(), [pg.slug], true)).has(pg.slug);
}

type ChronicleKeyPage = Parameters<typeof chronicleJudgeKey>[0];

/**
 * Whether a write may feed the owner's life chronicle. Never over the public
 * ingress, never a member's write. The local/internal operator (no credential)
 * may, as before. Otherwise it must be the brain owner's own write: a
 * credential bound to the live owner member (`access.owner`) or the owner's
 * webhook job. On a team brain it must also land in a source the owner holds;
 * in a shared source no member holds, only a page_put counts, since an append
 * or an edit lands on a page members may have written. Members' credentials
 * and webhooks never do, nor a credential bound to no member.
 */
function chronicleTrustedWrite(
  opts: DispatchOptions,
  writeSource: string | undefined,
  access: CallerAccess,
  memberSources: MemberSources | null,
  tool: string,
): boolean {
  if (opts.isPublic ?? false) return false;
  if (opts.memberPrincipal !== undefined) return false;
  const auth = opts.authInfo;
  if (auth === undefined) return writeSource === undefined;
  if (auth.isPublic === true) return false;
  // Unknown is treated as a team brain (fail closed).
  const team = memberSources?.team ?? true;
  const ownerMember = access.brain?.ownerMember ?? null;
  const owner = access.owner
    ? auth.memberId !== undefined && auth.memberId === ownerMember
    : opts.ownerWebhook === true && auth.memberId === undefined;
  if (!owner || writeSource === undefined || auth.sourceId !== writeSource) return false;
  if (!team) return true;
  const holder = memberSources?.holders.get(writeSource);
  if (holder !== undefined) return ownerMember !== null && holder === ownerMember;
  return tool === "page_put";
}

/**
 * Best-effort, default-OFF on-write chronicle backstop. When MEMRAIN_AUTO_CHRONICLE
 * is enabled AND the page is chronicle-eligible (conversation-shape, not diary/
 * event/dream), enqueue one durable `chronicle_extract` job so the timeline gets
 * projected. Trusted writes ONLY (`trusted`, see chronicleTrustedWrite): a
 * public, member or unbound scoped write must never feed the owner's life
 * chronicle. Failures are logged + swallowed — the backstop can never break
 * the triggering write. Returns whether it enqueued.
 */
async function maybeEnqueueChronicleExtract(
  storage: Storage,
  page: ChronicleKeyPage & { markdown_body: string; source_id?: string },
  trusted: boolean,
): Promise<boolean> {
  if (!chronicleEnabled()) return false;
  if (!trusted) return false;
  const eligible = isChronicleEligible({
    type: page.type,
    slug: page.slug,
    body: page.markdown_body,
  });
  if (!eligible.ok) return false;
  try {
    const sourceId = page.source_id ?? "default";
    // A failed job under this content's id gets another run; enqueue would
    // leave it dead for as long as the text stays the same.
    await new Queue(storage.engine()).enqueueOrRevive({
      kind: "chronicle_extract",
      payload: { slug: page.slug, sourceId },
      id: chronicleExtractJobId(sourceId, page),
      timeoutMs: 600_000,
    });
    return true;
  } catch (e) {
    console.error(
      `[chronicle] backstop enqueue failed for ${page.slug} (non-fatal):`,
      e instanceof Error ? e.message : e,
    );
    return false;
  }
}

/**
 * Best-effort mirror of a page into the search store. Returns whether the
 * mirror succeeded. Never throws — the DB-canonical page is the source of
 * truth; search is a derived projection the cycle can rebuild.
 */
/**
 * Whether the write path mirrors pages synchronously (the default) or hands the
 * mirror to a `page_mirror` job (`MEMRAIN_PAGE_MIRROR_SYNC=0`). Anything but an
 * explicit 0/false keeps the synchronous path — including the empty string a
 * compose passthrough injects when the knob is unset.
 */
function pageMirrorSync(): boolean {
  const raw = (process.env.MEMRAIN_PAGE_MIRROR_SYNC ?? "").trim().toLowerCase();
  return raw !== "0" && raw !== "false";
}

/**
 * Mirror a written page into search, or queue the mirror. Returns the response
 * fields describing what happened: `search_indexed` (true = mirrored, false =
 * the mirror failed and was logged), or `search_pending` + `search_job_id` when
 * it was queued. A queue failure falls back to mirroring inline, so a write is
 * never left with no mirror on the way.
 */
async function mirrorOrQueue(
  storage: Storage,
  page: { slug: string; title: string | null; markdown_body: string; content_hash?: string; source_id?: string | null },
  remote: boolean,
  op: "page_put" | "page_append" | "page_edit" | "takes_add" | "takes_update" | "takes_supersede" | "takes_resolve",
  waitForIndex: boolean,
): Promise<{
  search_indexed?: boolean;
  search_pending?: true;
  search_job_id?: string;
  quarantined?: QuarantineVerdict;
}> {
  const inline = async () => {
    const v = await mirrorPageVerdict(storage, page, { remote, timingLabel: op });
    return { search_indexed: v.ok, ...(v.quarantined ? { quarantined: v.quarantined } : {}) };
  };
  if (pageMirrorSync() || waitForIndex) return await inline();
  // One job per write: a content-addressed id would collapse a revert, an A->B->A
  // edit or a title-only change onto a long-finished row and enqueue nothing.
  // The handler mirrors the page as it is when it runs, so an older job landing
  // after a newer one is wasted work, never stale data.
  const id = `page_mirror:${page.source_id ?? "default"}:${page.slug}:${randomUUID()}`;
  try {
    await new Queue(storage.engine()).enqueue({
      kind: PAGE_MIRROR_JOB_KIND,
      payload: {
        slug: page.slug,
        remote,
        op,
        ...(page.content_hash ? { contentHash: page.content_hash } : {}),
        // The mirror's embeds are the writer's spend, under the writer's cap, as they are inline.
        ...spendPayload(currentSpendContext()),
      },
      id,
      priority: 1,
      timeoutMs: 300_000,
    });
    return { search_pending: true, search_job_id: id };
  } catch (e) {
    console.error(
      `[page-index] could not queue the mirror for ${page.slug}, mirroring inline:`,
      e instanceof Error ? e.message : e,
    );
    return await inline();
  }
}

async function callPageAppend(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
  isPublic = false,
  remoteIdentity?: string,
  receipt?: WriteRequestKey,
  principal?: string,
  chronicleTrusted = !isPublic && writeSource === undefined,
  remote = true,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string") {
    return errResult("page_append: `slug` is required");
  }
  if (typeof args["content"] !== "string" || args["content"].length === 0) {
    return errResult("page_append: `content` is required");
  }
  const r = await appendPage(storage, {
    slug: args["slug"],
    content: args["content"],
    ...(() => {
      const w = sanitizeWrittenBy(args["written_by"], remoteIdentity);
      return w !== undefined ? { written_by: w } : {};
    })(),
    ...(writeSource ? { source_id: writeSource } : {}),
    ...(receipt !== undefined ? { receipt } : {}),
    ...(principal !== undefined ? { written_by_principal: principal } : {}),
    ...(args["refuse_lowering"] === true ? { refuseLowering: true } : {}),
  });
  const derived = await finishWrite(r.slug, async () => {
    let mirror: Awaited<ReturnType<typeof mirrorOrQueue>> = {};
    let chronicleBackstop = false;
    let brokenLinks: BrokenLinkAdvisory | null = null;
    if (r.changed) {
      const fresh = await getPage(storage, r.slug);
      const body = fresh?.markdown_body ?? "";
      // Derived rows belong to the page's owner, not to an unscoped caller's
      // `default`. A scoped caller can only append to a page it owns, so its own
      // source is the owner and wins over a re-read that could race a rename.
      const derivedSource = writeSource ?? fresh?.source_id;
      brokenLinks = brokenLinkAdvisory(await syncWikilinksForPage(storage, r.slug, body, derivedSource), remote);
      await syncMentionsForPage(storage, r.slug, body, derivedSource);
      if (typedLinksEnabled() && fresh) {
        await syncTypedLinksForPage(storage, r.slug, fresh.type, fresh.compiled_truth, derivedSource);
      }
      if (linkVerbInferEnabled() && fresh) {
        await syncVerbLinksForPage(storage, r.slug, fresh.type, body, derivedSource);
      }
      if (fresh) {
        await syncAttendanceForPage(storage.engine(), { slug: r.slug, type: fresh.type, body, compiledTruth: fresh.compiled_truth, sourceId: derivedSource ?? fresh.source_id, contentHash: fresh.content_hash });
      }
      await syncBodyTimelineForPage(storage, r.slug);
      await stampLinksExtracted(storage.engine(), r.slug, derivedSource); // watermark (mig 051)
      if (fresh) {
        mirror = await mirrorOrQueue(storage, fresh, isPublic || writeSource !== undefined, "page_append", args["wait_for_index"] === true);
        if (fresh.content_hash === r.content_hash && r.append_start !== undefined) {
          maybeEnqueueFactExtraction(storage, fresh, writeSource, noteAt(fresh.markdown_body, r.append_start) ?? fresh.markdown_body.slice(Math.max(0, r.append_start - 500)));
        }
        chronicleBackstop = await maybeEnqueueChronicleExtract(storage, fresh, chronicleTrusted);
      }
    }
    const factsSource = writeSource ?? (await getPage(storage, r.slug))?.source_id;
    const facts = await reconcileFactsForPage(storage, r.slug, r.content_hash, factsSource);
    await syncTakesForPage(storage, r.slug);
    return {
      ...mirror,
      ...(brokenLinks ? { broken_links: brokenLinks } : {}),
      ...(facts.superseded_rows?.length ? { superseded_rows: facts.superseded_rows } : {}),
      ...(chronicleBackstop ? { chronicle_backstop: true } : {}),
    };
  });
  const { append_start: _appendStart, ...response } = r;
  return jsonResult({ ok: true, ...response, ...derived });
}

async function callPageDelete(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
  principal?: string,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string") {
    return errResult("page_delete: `slug` is required");
  }
  const writtenBy =
    typeof args["written_by"] === "string" ? args["written_by"] : undefined;
  const r = await deletePage(storage, args["slug"], writtenBy, writeSource, {
    changeReason: args.reason as string | undefined,
    ...writePrecondition("page_delete", args),
    ...(principal !== undefined ? { writtenByPrincipal: principal } : {}),
  });
  if (!r.already_deleted) {
    // Drop the page's search mirror so a deleted page stops appearing in
    // search hits. Best-effort — the soft-delete already succeeded.
    try {
      await removeGonePageFromSearch(storage, args["slug"]);
    } catch (e) {
      console.error(
        `[page-index] failed to drop search mirror for ${args["slug"]}:`,
        e instanceof Error ? e.message : e,
      );
    }
  }
  return jsonResult({ ok: true, ...r });
}

async function callPageRestore(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
  isPublic = false,
  principal?: string,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string") {
    return errResult("page_restore: `slug` is required");
  }
  const writtenBy =
    typeof args["written_by"] === "string" ? args["written_by"] : undefined;
  const r = await restorePage(storage, args["slug"], writtenBy, writeSource, principal !== undefined ? { writtenByPrincipal: principal } : {});
  const derived = !r.restored ? {} : await finishWrite(r.slug, async () => {
    let supersededRows: number[] = [];
    // Re-derive ONLY what delete tore down: the search mirror (dropped on
    // delete). restorePage brought the facts back; the reconcile fills in what
    // a page deleted by an older release lost. Links/mentions/typed-links are NOT
    // touched by a soft-delete, so they're already intact — no re-sync needed
    // (this is why restore is narrower than revert, which changes the body).
    const page = await getPage(storage, r.slug);
    if (page) {
      const facts = await reconcileFactsForPage(storage, r.slug, page.content_hash, page.source_id);
      supersededRows = facts.superseded_rows ?? [];
      await mirrorPage(storage, page, { remote: isPublic || writeSource !== undefined, timingLabel: "page_restore" });
    }
    return supersededRows.length ? { superseded_rows: supersededRows } : {};
  });
  return jsonResult({ ok: true, ...r, ...derived });
}

/** What a page_revert does once the page is saved. */
function afterPageRevert(storage: Storage, slug: string, remote: boolean): Promise<Record<string, unknown>> {
  return finishWrite(slug, async () => {
    let supersededRows: number[] = [];
    // The body changed — refresh links, mentions, facts, and the search mirror,
    // exactly as a normal page_put would.
    const page = await getPage(storage, slug);
    if (page) {
      const derivedSource = page.source_id;
      await syncWikilinksForPage(storage, slug, page.markdown_body, derivedSource);
      await syncMentionsForPage(storage, slug, page.markdown_body, derivedSource);
      if (typedLinksEnabled()) {
        await syncTypedLinksForPage(storage, slug, page.type, page.compiled_truth, derivedSource);
      }
      if (linkVerbInferEnabled()) {
        await syncVerbLinksForPage(storage, slug, page.type, page.markdown_body, derivedSource);
      }
      await syncAttendanceForPage(storage.engine(), { slug, type: page.type, body: page.markdown_body, compiledTruth: page.compiled_truth, sourceId: page.source_id, contentHash: page.content_hash });
      await syncBodyTimelineForPage(storage, slug);
      await stampLinksExtracted(storage.engine(), slug, derivedSource); // watermark (mig 051)
      const facts = await reconcileFactsForPage(storage, slug, page.content_hash, derivedSource);
      supersededRows = facts.superseded_rows ?? [];
      await syncTakesForPage(storage, slug);
      await mirrorPage(storage, page, { remote, timingLabel: "page_revert" });
    }
    return supersededRows.length ? { superseded_rows: supersededRows } : {};
  });
}

async function callPageRevert(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
  isPublic = false,
  principal?: string,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string") {
    return errResult("page_revert: `slug` is required");
  }
  const v = args["version"];
  if (!Number.isInteger(v) || (v as number) < 1) {
    return errResult("page_revert: `version` must be a positive integer");
  }
  const writtenBy =
    typeof args["written_by"] === "string" ? args["written_by"] : undefined;
  const r = await revertPage(storage, args["slug"], v as number, writtenBy, writeSource, {
    changeReason: args.reason as string | undefined,
    ...writePrecondition("page_revert", args),
    ...(principal !== undefined ? { writtenByPrincipal: principal } : {}),
  });
  const derived = !r.reverted ? {} : await afterPageRevert(storage, r.slug, isPublic || writeSource !== undefined);
  return jsonResult({ ok: true, ...r, ...derived });
}

function oldBodyRefused(what: string, suggestion: string): OperationError {
  return new OperationError("permission_denied",
    `${what} is for the brain owner and for the holder or writer of the page's source, read without folder restrictions`, suggestion);
}

async function callPageGet(
  storage: Storage,
  args: Record<string, unknown>,
  historyOpen: (sources: string[]) => Promise<boolean>,
  redact = false,
  readSources?: string[],
  remote = false,
  isAdmin = false,
  touchRetrieval = true,
  windowBodyEnabled = true,
  untrusted = remote,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string") {
    return errResult("page_get: `slug` is required");
  }
  const requestedSource = args["source_id"];
  const scopeIds = typeof requestedSource === "string"
    ? readSources === undefined || readSources.includes(requestedSource) ? [requestedSource] : []
    : readSources;
  const fuzzy = args["fuzzy"] === true;
  const includeDeleted = args["include_deleted"] === true && !redact;
  const getOpts = { withVersion: true, ...(includeDeleted ? { includeDeleted: true } : {}) };
  let page: Awaited<ReturnType<typeof getPage>> = null;
  let resolvedSlug: string | undefined;
  try {
    page = await getPage(storage, args["slug"], scopeIds, getOpts);
  } catch (e) {
    // An informal string ("Alice Smith") fails slug validation — with fuzzy on
    // that is the expected entry point, so fall through to resolution.
    if (!fuzzy) throw e;
  }
  if (!page && fuzzy) {
    let candidates = await resolveSlugs(storage, args["slug"], {
      limit: 5,
      ...(scopeIds ? { sourceIds: scopeIds } : {}),
    });
    // Diary fence: a non-operator caller must not learn diary slugs even through
    // the ambiguity list. Drop diary candidates (life/diary/* slug OR type
    // diary/journal) BEFORE branching — if exactly one survives, resolve to it;
    // if none, fall through to the normal not-found shape.
    if (remote && candidates.length > 0) {
      const kept: typeof candidates = [];
      for (const c of candidates) {
        if (!(await isRemoteDiaryFenced(storage, c.slug, scopeIds))) kept.push(c);
      }
      candidates = kept;
    }
    if (candidates.length === 1) {
      page = await getPage(storage, candidates[0]!.slug, scopeIds, getOpts);
      resolvedSlug = candidates[0]!.slug;
    } else if (candidates.length > 1) {
      return jsonResult({
        ok: false,
        error: "ambiguous_slug",
        candidates: candidates.map((c) => c.slug),
      });
    }
  }
  if (!page) throw new PageNotFoundError(args["slug"]);
  // Diary fence: a non-operator caller must not even learn a diary page exists.
  // Throw the SAME not_found as a genuine miss (never permission_denied).
  if (remote && isDiaryPage(page.type, page.slug)) {
    throw new PageNotFoundError(args["slug"]);
  }
  // A page derived from an owner-only source, or on a team brain from a source
  // the caller cannot read, reads as missing too (core/owner-only.ts).
  if ((await closedPageSlugs(storage.engine(), [page.slug], remote)).has(page.slug)) {
    throw new PageNotFoundError(args["slug"]);
  }
  const currentVersion = Number(page.version ?? 0);
  let snapshotWrittenAt: string | undefined;
  const knownAsOf = typeof args["known_as_of"] === "string" ? args["known_as_of"] : undefined;
  if (knownAsOf !== undefined && (typeof args["version"] === "number" || !isIsoTime(knownAsOf))) {
    throw new OperationError("invalid_params", "page_get: `known_as_of` must be an ISO time, and goes without `version`",
      "Pass e.g. 2026-01-31 or 2026-01-31T12:00:00Z.");
  }
  // Folder rules and quarantine judge the page as it is now, not its history:
  // a past body is read only by a caller nothing restricts.
  if (knownAsOf !== undefined && (remote || folderRestricted())) {
    throw new OperationError("permission_denied", "page_get: `known_as_of` is for the brain owner, read without folder restrictions",
      "Read the current page without known_as_of.");
  }
  if (typeof args["version"] === "number" || knownAsOf !== undefined) {
    const [snapshot] = await pageVersions(storage, page.slug, 1, scopeIds,
      knownAsOf !== undefined ? { knownAsOf } : { version: args["version"] as number });
    // A version stored between the one found and the asked time was pruned: the found one is not the answer.
    if (knownAsOf !== undefined && await prunedVersionWithin(storage.engine(), page.slug,
      snapshot ? { written_at: snapshot.written_at, version_n: Number(snapshot.version_n) } : null, knownAsOf)) {
      throw new OperationError("version_not_found", `page '${page.slug}' had a version at ${knownAsOf} that the owner pruned from its history`,
        "Restore it from the prune's export (memrain pages versions restore), or read the current page.");
    }
    if (!snapshot) throw new OperationError(
      "version_not_found", knownAsOf !== undefined
        ? `page '${page.slug}' had no stored version at ${knownAsOf}`
        : `page version ${args["version"]} was not found`,
      "List available versions with page_versions, then pass one of their version_n values.",
    );
    if (knownAsOf === undefined && !(await historyOpen([page.source_id ?? "default", snapshot.source_id ?? "default"]))) {
      throw oldBodyRefused("page_get: `version`", "Read the current page without version.");
    }
    page = { ...page, markdown_body: snapshot.body_snapshot, compiled_truth: snapshot.compiled_truth_snapshot,
      content_hash: snapshot.hash_new, version: Number(snapshot.version_n) };
    snapshotWrittenAt = snapshot.written_at;
  }
  // Retrieval write-back (mig 024): a user just surfaced this page — bump the
  // last_retrieved_at signal the context-volunteer "used" stat reads. Throttled
  // + best-effort; awaited because memrain is single-holder (no fire-and-forget
  // drain needed). page_get is the unambiguous page-surface op; search hits are
  // chunk/document-level and don't carry a page slug, so they don't feed it.
  // The next part of a long page (`offset`) is the same opening.
  if (touchRetrieval && !(Number(args["offset"]) > 0)) await bumpLastRetrievedAt(storage.engine(), [page.slug], page.source_id);
  const { version, ...row } = page;
  // A page the content-sanity gate hid from search keeps it hidden here too:
  // a non-operator gets the page without its body unless an admin asks for it.
  const quarantined = await readQuarantineVerdict(storage.engine(), page.slug, page.source_id);
  const withheld =
    quarantined !== null && untrusted && !(args["include_quarantined"] === true && isAdmin);
  const out = quarantineContent(row as unknown as Record<string, unknown>, withheld);
  const visible = redact ? redactBody(out) : out;
  if (typeof args["section"] === "string" && windowBodyEnabled && typeof visible.markdown_body === "string") {
    if (["lines", "grep", "offset", "max_bytes"].some((k) => args[k] !== undefined)) {
      throw new OperationError("invalid_params", "page_get: `section` goes without `lines`, `grep`, `offset` or `max_bytes`",
        "Read a section by heading, or part of the body by lines or bytes, in separate calls.");
    }
    const body = visible.markdown_body;
    const sections = findSections(body, args["section"]).map((s) => ({ heading: s.heading, level: s.level, text: body.slice(s.start, s.end) }));
    if (Buffer.byteLength(sections.map((s) => s.text).join("")) > PAGE_BODY_MAX_BYTES) {
      throw new OperationError("invalid_params", "page_get: the section is larger than one page_get response",
        "Read it with offset and max_bytes; the headings list gives each heading's byte offset.");
    }
    const { markdown_body: _whole, ...meta } = visible;
    return jsonResult({
      ok: true,
      page: meta,
      sections,
      ...(sections.length === 0 ? { headings: headingList(body) } : {}),
      version: Number(version ?? 0),
      ...(snapshotWrittenAt !== undefined ? { written_at: snapshotWrittenAt, current_version: currentVersion } : {}),
      ...(resolvedSlug ? { resolved_slug: resolvedSlug } : {}),
      ...(quarantined ? { quarantined } : {}),
      ...(withheld ? { notice: "page_quarantined" } : {}),
    });
  }
  // A line read (`lines` / `grep`) returns numbered lines instead of the body.
  const lineRead = typeof args["lines"] === "string" || typeof args["grep"] === "string";
  if (lineRead && windowBodyEnabled && typeof visible.markdown_body === "string") {
    if (args["offset"] !== undefined || args["max_bytes"] !== undefined) {
      throw new OperationError("invalid_params", "page_get: `lines`/`grep` and `offset`/`max_bytes` are two ways to read part of a page; pass one",
        "Use lines or grep for numbered lines, or offset/max_bytes for a byte window.");
    }
    const lines = readPageLines(visible.markdown_body, {
      ...(typeof args["lines"] === "string" ? { lines: args["lines"] } : {}),
      ...(typeof args["grep"] === "string" ? { grep: args["grep"] } : {}),
      ...(typeof args["context"] === "number" ? { context: args["context"] } : {}),
    });
    const { markdown_body: _whole, ...meta } = visible;
    return jsonResult({
      ok: true,
      page: meta,
      ...lines,
      version: Number(version ?? 0),
      ...(snapshotWrittenAt !== undefined ? { written_at: snapshotWrittenAt, current_version: currentVersion } : {}),
      ...(resolvedSlug ? { resolved_slug: resolvedSlug } : {}),
      ...(quarantined ? { quarantined } : {}),
      ...(withheld ? { notice: "page_quarantined" } : {}),
    });
  }
  // The admin API preserves its page-view contract and enforces its own
  // response cap; MCP and credential-audit reads keep byte windows.
  const window = windowBodyEnabled && typeof visible.markdown_body === "string"
    ? pageBodyWindow(visible.markdown_body, {
      ...(typeof args["offset"] === "number" ? { offset: args["offset"] } : {}),
      ...(typeof args["max_bytes"] === "number" ? { maxBytes: args["max_bytes"] } : {}),
    }) : null;
  const { markdown_body: _body, ...metadata } = visible;
  const { body_window: windowBody, ...windowMeta } = window ?? {};
  return jsonResult({
    ok: true,
    page: window ? { ...metadata, body_window: windowBody } : visible,
    ...windowMeta,
    version: Number(version ?? 0),
    ...(snapshotWrittenAt !== undefined ? { written_at: snapshotWrittenAt, current_version: currentVersion } : {}),
    ...(resolvedSlug ? { resolved_slug: resolvedSlug } : {}),
    ...(quarantined ? { quarantined } : {}),
    ...(withheld ? { notice: "page_quarantined" } : {}),
  });
}

async function callPageList(
  storage: Storage,
  args: Record<string, unknown>,
  redact = false,
  readSources?: string[],
  remote = false,
  untrusted = remote,
): Promise<ToolCallResult> {
  const opts: Parameters<typeof listPages>[1] = {};
  if (typeof args["type"] === "string") opts.type = args["type"];
  if (isPageKind(args["kind"])) opts.kind = args["kind"];
  if (isPageGroup(args["group"])) opts.group = args["group"];
  if (isMeetingRecorder(args["recorded_by"])) {
    opts.recordedBy = args["recorded_by"];
    opts.kind ??= "meeting";
  }
  if (typeof args["since"] === "string") opts.since = args["since"];
  if (typeof args["tag"] === "string" && args["tag"]) opts.tag = args["tag"];
  if (
    args["sort"] === "updated_desc" ||
    args["sort"] === "updated_asc" ||
    args["sort"] === "created_desc" ||
    args["sort"] === "slug"
  ) {
    opts.sort = args["sort"];
  }
  // Soft-deleted rows are operator hygiene — never surfaced on public ingress.
  if (args["include_deleted"] === true && !redact) opts.includeDeleted = true;
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  opts.includeBody = args["include_body"] !== false;
  if (typeof args["slug_prefix"] === "string") opts.slugPrefix = args["slug_prefix"];
  if (typeof args["name"] === "string" && args["name"].trim() !== "") opts.name = args["name"].trim();
  if (args["where"] !== undefined) {
    // A filter on a field answers what the field holds: no one who is not shown the fields may ask.
    if (redact) throw new OperationError("permission_denied", "page_list: `where` needs a key of this memory", "List the pages without where.");
    opts.where = pageFieldFilter(args["where"]);
  }
  const { pages, next_cursor, complete } = await listPagesPage(storage, {
    ...opts, excludeDiary: remote,
    ...(typeof args["cursor"] === "string" ? { cursor: args["cursor"] } : {}),
  });
  const shown = await applyQuarantineVisibility(storage.engine(), pages, untrusted);
  // The fields of a quarantined page are withheld, so it is not found by them either.
  const visible = opts.where ? shown.filter((p) => p["notice"] !== "page_quarantined") : shown;
  const out = redact ? visible.map(redactQuarantinePage) : visible;
  return jsonResult({ ok: true, pages: out, next_cursor, complete });
}

async function callPageVersions(
  storage: Storage,
  args: Record<string, unknown>,
  historyOpen: (sources: string[]) => Promise<boolean>,
  redact = false,
  readSources?: string[],
  remote = false,
  withPrincipal = false,
  publicIngress = false,
  untrusted = remote,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string") {
    return errResult("page_versions: `slug` is required");
  }
  // Diary fence: the version chain carries body snapshots. Mirror the miss
  // shape (empty list, not an error) so a diary page is indistinguishable from
  // a slug the caller can't see — pageVersions returns [] for an unknown slug.
  if (remote && (await isRemoteDiaryFenced(storage, args["slug"], readSources))) {
    return jsonResult({ ok: true, versions: [] });
  }
  // The same lineage fence page_get applies: on a team brain a page derived
  // from a source the caller cannot read has no readable history either.
  if ((await lineageClosedPageSlugs(storage.engine(), [args["slug"]])).size > 0) {
    return jsonResult({ ok: true, versions: [] });
  }
  const limit = typeof args["limit"] === "number" ? args["limit"] : 20;
  const sourceIds = readSources;
  const versions = await pageVersions(storage, args["slug"], limit, sourceIds, { withPrincipal, includeBody: args["include_body"] === true });
  const open = versions.length === 0 || await historyOpen([...new Set(versions.map((v) => v.source_id ?? "default"))]);
  if (args["include_body"] === true && !open) {
    throw oldBodyRefused("page_versions: `include_body`", "List the versions without include_body.");
  }
  // Version rows carry body snapshots; redact each through the same
  // page allowlist so public callers see metadata only.
  const visible = await applyQuarantineVisibility(storage.engine(), versions, untrusted);
  // A change reason quotes what the old text said, so it follows the old bodies.
  const filtered = publicIngress || !open ? visible.map(({ change_reason: _reason, ...row }) => row) : visible;
  const out = redact ? filtered.map(redactQuarantinePage) : filtered;
  return jsonResult({ ok: true, versions: out });
}

// ---------------------------------------------------------------------------
// Graph tools — typed page-to-page links. Writes (link, unlink) are
// in FORBIDDEN_MCP_TOOLS_FROM_PUBLIC; reads (graph_neighbors,
// graph_query) are allowed under the public-bearer but redacted: the
// public projection keeps slugs + the edge type and drops provenance
// (source_chunk_id / written_at), the confidence signal, and the row id.
// ---------------------------------------------------------------------------

async function callLink(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
): Promise<ToolCallResult> {
  if (typeof args["source_slug"] !== "string")
    return errResult("link: `source_slug` is required");
  if (typeof args["target_slug"] !== "string")
    return errResult("link: `target_slug` is required");
  if (typeof args["type"] !== "string")
    return errResult("link: `type` is required");
  const input: Parameters<typeof addLink>[1] = {
    source_slug: args["source_slug"],
    target_slug: args["target_slug"],
    type: args["type"],
  };
  if (typeof args["confidence"] === "number")
    input.confidence = args["confidence"];
  if (typeof args["source_chunk_id"] === "string")
    input.source_chunk_id = args["source_chunk_id"];
  if (typeof args["allowAdHocType"] === "boolean")
    input.allowAdHocType = args["allowAdHocType"];
  if (typeof args.valid_from === "string") input.valid_from = args.valid_from;
  if (typeof args.valid_until === "string") input.valid_until = args.valid_until;
  if (writeSource) input.source_id = writeSource;
  const r = await addLink(storage, input);
  return jsonResult({ ok: true, ...r });
}

async function callUnlink(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
): Promise<ToolCallResult> {
  if (typeof args["source_slug"] !== "string")
    return errResult("unlink: `source_slug` is required");
  if (typeof args["target_slug"] !== "string")
    return errResult("unlink: `target_slug` is required");
  if (typeof args["type"] !== "string")
    return errResult("unlink: `type` is required");
  const r = await removeLink(storage, {
    source_slug: args["source_slug"],
    target_slug: args["target_slug"],
    type: args["type"],
    ...(writeSource ? { source_id: writeSource } : {}),
  });
  return jsonResult({ ok: true, ...r });
}

async function callGraphNeighbors(
  storage: Storage,
  args: Record<string, unknown>,
  redact: boolean,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string")
    return errResult("graph_neighbors: `slug` is required");
  // Diary fence: never confirm a diary node even by echoing its neighbours.
  if (remote && isDiarySlug(args["slug"])) {
    return jsonResult({ ok: true, slug: args["slug"], links: [] });
  }
  const opts: GraphNeighborsOptions = {};
  opts.excludeDiary = remote;
  opts.status = args.status as "all" | "active" | "expired" | "future" | undefined;
  opts.asOf = args.as_of as string | undefined;
  if (typeof args["type"] === "string") opts.type = args["type"];
  if (
    args["direction"] === "outbound" ||
    args["direction"] === "inbound" ||
    args["direction"] === "both"
  )
    opts.direction = args["direction"] as GraphNeighborsOptions["direction"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  let links = await graphNeighbors(storage, args["slug"], opts);
  // Drop edges whose OTHER endpoint is a diary page.
  if (remote) links = links.filter((l) => !isDiaryLink(l));
  return jsonResult({
    ok: true,
    slug: args["slug"],
    links: redact
      ? redactGraphLinks(links as unknown as Record<string, unknown>[])
      : links,
  });
}

/** True when either endpoint of a graph edge is a diary slug. */
function isDiaryLink(link: { source_slug?: string; target_slug?: string }): boolean {
  return isDiarySlug(link.source_slug) || isDiarySlug(link.target_slug);
}

async function callGraphQuery(
  storage: Storage,
  args: Record<string, unknown>,
  redact: boolean,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  if (typeof args["type"] !== "string")
    return errResult("graph_query: `type` is required");
  const opts: GraphQueryOptions = { type: args["type"] };
  opts.excludeDiary = remote;
  opts.status = args.status as "all" | "active" | "expired" | "future" | undefined;
  opts.asOf = args.as_of as string | undefined;
  if (typeof args["source_slug"] === "string")
    opts.source_slug = args["source_slug"];
  if (typeof args["target_slug"] === "string")
    opts.target_slug = args["target_slug"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (!opts.source_slug && !opts.target_slug) {
    return errResult(
      "graph_query: at least one of `source_slug` or `target_slug` is required",
    );
  }
  // Diary fence: a diary slug on either side must not resolve for a tenant.
  if (remote && (isDiarySlug(opts.source_slug) || isDiarySlug(opts.target_slug))) {
    return jsonResult({ ok: true, links: [] });
  }
  if (readSources !== undefined) opts.sourceIds = readSources;
  let links = await graphQuery(storage, opts);
  if (remote) links = links.filter((l) => !isDiaryLink(l));
  return jsonResult({
    ok: true,
    links: redact
      ? redactGraphLinks(links as unknown as Record<string, unknown>[])
      : links,
  });
}

/** A driver error (it carries a SQLSTATE or a socket code), whose text names tables and hosts: dispatch words it for the caller. */
function raisedByDatabase(e: unknown): boolean {
  return !isOperationError(e) && typeof (e as { code?: unknown } | null)?.code === "string";
}

async function callTraverseGraph(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  if (typeof args["start_slug"] !== "string" || args["start_slug"].length === 0) {
    return errResult("traverse_graph: `start_slug` is required");
  }
  // Diary fence: a diary start node yields nothing for a non-operator caller.
  if (remote && await isRemoteDiaryFenced(storage, args["start_slug"], readSources)) {
    return jsonResult({ ok: true, start: args["start_slug"], hits: [], truncated: false });
  }
  const opts: TraverseGraphOptions = { excludeDiary: remote };
  opts.status = args.status as "all" | "active" | "expired" | "future" | undefined;
  opts.asOf = args.as_of as string | undefined;
  if (typeof args["direction"] === "string")
    opts.direction = args["direction"] as TraverseGraphOptions["direction"];
  if (typeof args["type"] === "string") opts.type = args["type"];
  if (Number.isInteger(args["max_depth"])) opts.maxDepth = args["max_depth"] as number;
  if (Number.isInteger(args["limit"])) opts.limit = args["limit"] as number;
  if (readSources !== undefined) opts.sourceIds = readSources;
  try {
    const result = await traverseGraphPage(storage, args["start_slug"], opts);
    return jsonResult({ ok: true, start: args["start_slug"], ...result,
      ...(result.truncated ? { hint: "Reduce max_depth or narrow type to inspect this graph within the result limit." } : {}),
    });
  } catch (e) {
    if (raisedByDatabase(e)) throw e;
    return errResult(
      `traverse_graph: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

async function callGetChunks(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  const hasSlug = typeof args["slug"] === "string" && args["slug"].length > 0;
  const hasSrc =
    typeof args["source_path"] === "string" && args["source_path"].length > 0;
  if (!hasSlug && !hasSrc) {
    return errResult("get_chunks: provide `slug` or `source_path`");
  }
  // Diary fence: a non-operator caller gets no diary chunk content. Return an
  // empty set (indistinguishable from a chunk-less / unknown page).
  if (remote) {
    const fenced = hasSlug
      ? await isRemoteDiaryFenced(storage, args["slug"] as string, readSources)
      : isDiarySourcePath(args["source_path"] as string) ||
        (await fenceOwnerOnlyHits(storage.engine(), [{ sourcePath: args["source_path"] as string }], true)).length === 0;
    if (fenced) return jsonResult({ ok: true, chunks: [], truncated: false });
  } else {
    const fenced = hasSlug
      ? (await lineageClosedPageSlugs(storage.engine(), [args["slug"] as string])).size > 0
      : (await fenceOwnerOnlyHits(storage.engine(), [{ sourcePath: args["source_path"] as string }], false)).length === 0;
    if (fenced) return jsonResult({ ok: true, chunks: [], truncated: false });
  }
  const sourceIds = readSources;
  const limit = typeof args["limit"] === "number" ? args["limit"] : 200;
  const fromIndex = typeof args["from_index"] === "number" ? args["from_index"] : 0;
  const options = { fromIndex, limit: limit + 1 };
  const chunks = hasSlug
    ? await getChunksForPage(storage, args["slug"] as string, sourceIds, options)
    : await getChunksForSource(storage, args["source_path"] as string, sourceIds, options);
  const marked = await markExternalChunks(storage.engine(), chunks.slice(0, limit), readSources);
  return jsonResult({ ok: true, chunks: marked.map(frameMarkedContent), truncated: chunks.length > limit });
}

async function callResolveSlugs(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
  redact = false,
): Promise<ToolCallResult> {
  if (typeof args["query"] !== "string" || args["query"].length === 0) {
    return errResult("resolve_slugs: `query` is required");
  }
  const exact = args["exact"] === true;
  const limit = typeof args["limit"] === "number" ? args["limit"] : 5;
  const opts: Parameters<typeof resolveSlugs>[2] = { exact, excludeDiary: remote, matchContact: !redact,
    limit: exact ? Math.max(2, limit) : limit,
  };
  if (readSources !== undefined) opts.sourceIds = readSources;
  const matches = await resolveSlugs(storage, args["query"], opts);
  const selected = matches.slice(0, limit);
  const references = await slugReferenceCounts(storage, selected.map(h => h.slug), opts);
  const hits = selected.map(h => ({ ...h, referenced_by_count: references.get(h.slug) ?? 0 }));
  return jsonResult({ ok: true, query: args["query"], hits, ...(exact ? { ambiguous: matches.length > 1 } : {}) });
}

async function callAddTag(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string") return errResult("add_tag: `slug` is required");
  if (typeof args["tag"] !== "string") return errResult("add_tag: `tag` is required");
  try {
    await addTag(storage, args["slug"], args["tag"], writeSource);
    return jsonResult({ ok: true, slug: args["slug"], tag: args["tag"] });
  } catch (e) {
    // A refusal keeps its code, so the caller can tell it from a bad argument.
    if (e instanceof PageNotFoundError || (isOperationError(e) && e.code === "permission_denied") || raisedByDatabase(e)) throw e;
    return errResult(`add_tag: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function callRemoveTag(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string") return errResult("remove_tag: `slug` is required");
  if (typeof args["tag"] !== "string") return errResult("remove_tag: `tag` is required");
  await removeTag(storage, args["slug"], args["tag"], writeSource);
  return jsonResult({ ok: true, slug: args["slug"], tag: args["tag"] });
}

async function callGetTags(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string") return errResult("get_tags: `slug` is required");
  const sourceIds = readSources;
  const tags = await getTags(storage, args["slug"], sourceIds);
  return jsonResult({ ok: true, slug: args["slug"], tags });
}

async function callRelationalRecall(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  authInfo?: AuthInfo,
  remote = false,
): Promise<ToolCallResult> {
  if (typeof args["query"] !== "string" || args["query"].length === 0) {
    return errResult("relational_recall: `query` is required");
  }
  // A hit here is a slug only, so an exclusion drops a slug whose name holds it.
  const exclusions = parseSearchExclusions(args["query"], "relational_recall");
  const query = exclusions.hasExclusions ? exclusions.cleanQuery : args["query"];
  const opts: Parameters<typeof relationalRecall>[2] = {};
  // With exclusions, walk a wider list so dropped slugs leave room to refill.
  const limit = typeof args["limit"] === "number" ? args["limit"] : undefined;
  if (limit !== undefined) opts.limit = exclusions.hasExclusions ? Math.min(limit * 3, limit + 60, 200) : limit;
  if (typeof args["depth"] === "number") opts.depth = args["depth"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  if (remote) opts.remote = true;
  // Diary fence, same rule as resolve_slugs: a non-operator caller is never
  // handed a diary slug, whichever arm produced it.
  const fence = <T extends { slug: string }>(list: T[]): T[] => {
    const kept = list.filter((h) => !(remote && isDiarySlug(h.slug)) && !matchesExclusion(slugName(h.slug), exclusions));
    return exclusions.hasExclusions && limit !== undefined ? kept.slice(0, limit) : kept;
  };
  let planned = false;
  opts.onMeta = (meta) => {
    planned = meta.kind === "chain";
  };
  const hits = await relationalRecall(storage, query, opts);
  // Opt-in paid fallback (default OFF): when the deterministic arm found
  // nothing, ask Sonnet to classify the edge-question and re-run the SAME
  // fanout. Reachable only when MEMRAIN_RELATIONAL_LLM=1 — live MCP stays free.
  // A question the chain planner already understood never pays for a guess.
  if (hits.length === 0 && !planned && process.env["MEMRAIN_RELATIONAL_LLM"] === "1") {
    // Forward only the shared scope/paging fields — the two arms carry distinct
    // onMeta shapes, so pass an explicit subset rather than the regex arm's opts.
    const llmOpts: Parameters<typeof relationalRecallLlm>[2] = {};
    if (opts.limit !== undefined) llmOpts.limit = opts.limit;
    if (opts.depth !== undefined) llmOpts.depth = opts.depth;
    if (opts.sourceIds !== undefined) llmOpts.sourceIds = [...opts.sourceIds];
    if (remote) llmOpts.remote = true;
    // Only THIS arm spends Bedrock, so the client-budget refusal wraps it alone —
    // the deterministic arm above stays free and unmetered. The arm reports its
    // real cost through onMeta, echoed to the caller as `spentUsd`.
    let spentUsd = 0;
    llmOpts.onMeta = (meta) => {
      spentUsd = typeof meta.spentUsd === "number" ? meta.spentUsd : 0;
    };
    return await withClientSpend(storage, authInfo, "relational_recall", async () => {
      const llmHits = await relationalRecallLlm(storage, query, llmOpts);
      return jsonResult({ ok: true, query, hits: fence(llmHits), spentUsd });
    });
  }
  return jsonResult({ ok: true, query, hits: fence(hits) });
}

/** `people/alice-smith` → `alice smith`. */
function slugName(slug: string): string {
  return (slug.split("/").pop() ?? slug).replace(/[-_]+/g, " ");
}

// ---------------------------------------------------------------------------
// Entity-facts + timeline tools (Phase A.3). Writes (add_fact,
// add_timeline_event) are in FORBIDDEN_MCP_TOOLS_FROM_PUBLIC; reads
// (entity_facts, entity_timeline, entity_recall) are open.
// ---------------------------------------------------------------------------

/**
 * Who to credit when the caller supplies no provenance of its own.
 *
 * An unattributed fact cannot be audited, decayed against its origin, or
 * weighed during synthesis — and `add_fact` is reachable over the public write
 * surface. Rejecting the write would be the strict reading, but it throws away
 * a claim the agent wanted recorded; the caller's own identity is provenance,
 * so stamp that instead and keep the ledger complete.
 */
/**
 * The identity to force onto a REMOTE write, or undefined for a trusted local
 * caller whose own provenance is taken at face value.
 */
export function remoteWriterIdentity(opts: DispatchOptions): string | undefined {
  if (opts.isPublic) return "public";
  const id = opts.authInfo?.clientId;
  return id !== undefined && id.length > 0 ? `client:${id}` : undefined;
}

export function writerIdentity(opts: DispatchOptions): string {
  if (opts.isPublic) return "public";
  if (opts.memberPrincipal) return opts.memberPrincipal;
  const id = opts.authInfo?.clientId;
  return id !== undefined && id.length > 0 ? `client:${id}` : "operator";
}

/**
 * The credential a write arrived on, for `written_by_principal`: the writer
 * identity, plus the enrollment when a shared connector books under one.
 * Taken from the resolved grant, never from an argument.
 */
export function writerPrincipal(opts: DispatchOptions): string {
  const base = writerIdentity(opts);
  const spendId = opts.authInfo?.spendId;
  return spendId !== undefined && spendId.length > 0 && spendId !== opts.authInfo?.clientId
    ? `${base}|enrollment:${spendId}`
    : base;
}

/** Whether a caller may read `written_by_principal`: the operator, or an admin-scoped grant. */
function seesPrincipal(opts: DispatchOptions): boolean {
  if (opts.authInfo === undefined) return !(opts.isPublic ?? false);
  return hasScope(opts.authInfo.scopes ?? [], "admin");
}

/** What request_tools, whoami and get_skill need to know about this caller's tool packs. */
function packContext(opts: DispatchOptions): RequestToolsContext {
  const callable = opts.toolCallable ?? callerCanCall(opts);
  // Only /mcp has a tools/list to narrow; the CLI and in-process callers keep no packs.
  const key = opts.mcpIngress === true ? opts.toolPackKey ?? null : null;
  return {
    // The transport's predicate does not read the owner; dispatch has.
    callable: (tool) => callable(tool, opts.ownerGate) && ownerRefusal(tool, opts.ownerGate) === null,
    key,
    start: startTools(opts.authInfo?.toolList, key !== null && callable("request_tools")),
    ...(opts.notifyToolListChanged !== undefined ? { notify: opts.notifyToolListChanged } : {}),
  };
}

/** The tools/list predicate for this caller, as the skill catalog needs it. */
function callerCanCall(opts: DispatchOptions): (tool: string) => boolean {
  const isPublic = opts.isPublic ?? false;
  return (tool) =>
    dispatchRefusal(tool, opts.authInfo) === null && ownerRefusal(tool, opts.ownerGate) === null && !(isPublic && isPublicMcpToolForbidden(tool));
}

async function callAddFact(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
  isPublic = false,
  fallbackWrittenBy = "operator",
  boundPrefixes?: readonly string[],
  remote = false,
  principal?: string,
): Promise<ToolCallResult> {
  // Both retire or fan out writes an anonymous caller has no business making.
  if (isPublic && (args["items"] !== undefined || args["replaces"] !== undefined)) {
    throw new OperationError(
      "permission_denied",
      "add_fact: `items` and `replaces` are not available on the public ingress",
      "Send one fact per call, without `replaces`.",
    );
  }
  const bound = boundPrefixes !== undefined && boundPrefixes.length > 0 ? boundPrefixes : undefined;
  const writeOne = (itemArgs: Record<string, unknown>) =>
    addOneFact(storage, itemArgs, writeSource, isPublic, fallbackWrittenBy, bound, remote, principal);
  let body: Record<string, unknown>;
  if (args["items"] !== undefined) {
    const items = normalizeAddFactItems(args);
    // The dispatch-level fence judged only the top-level slug; every item is
    // held to it before anything is written.
    if (bound) for (const item of items) enforceSlugPrefixFence("add_fact", item, bound);
    const batch = await runAddFactBatch(items, writeOne);
    const firstError = batch.items.find(item => item.error)?.error?.code ?? "write_failed";
    if (batch.failed === batch.items.length) {
      return { ...jsonResult({ ok: false, ...batch, partial: true, error: firstError,
        message: `none of the ${batch.items.length} item(s) was saved`,
      }), isError: true };
    }
    body = { ...batch, ...(batch.failed > 0 ? { status: "partial", first_error_code: firstError } : {}) };
  } else {
    body = { ...(await writeOne(args)) };
  }
  invalidateHotMemoryMeta();
  return jsonResult({ ok: true, ...body });
}

/** One fact through the single-fact path, plus its optional `replaces`. */
async function addOneFact(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource: string | undefined,
  isPublic: boolean,
  fallbackWrittenBy: string,
  boundPrefixes: readonly string[] | undefined,
  remote: boolean,
  principal?: string,
  /** Write nothing once this fact is on another entity (addFact `beside_fact`). */
  besideFact?: number,
): Promise<Awaited<ReturnType<typeof addFact>> & EntityResolutionFeedback & { replaced?: boolean; replace_reason?: string }> {
  if (typeof args["entity_slug"] !== "string" || args["entity_slug"].length === 0)
    throw new OperationError("invalid_params", "add_fact: `entity_slug` is required", "Pass the entity the fact is about, e.g. `people/alice`.");
  if (typeof args["fact"] !== "string" || args["fact"].length === 0)
    throw new OperationError("invalid_params", "add_fact: `fact` is required", "Pass a short claim, or several in `items`.");
  const resolution = await resolveFactEntity(storage, args["entity_slug"], {
    sourceIds: writeSource ? [writeSource] : undefined, remote,
    ...(boundPrefixes ? { allowed: (slug: string) => slugUnderPrefixes(slug, boundPrefixes) } : {}),
  });
  // By place alone: a refusal over what a page was built from would name a page the caller cannot see.
  if ((await folderClosedPlaces(storage.engine(), [resolution.slug], writeSource)).size > 0) throw closedPlaceError(resolution.slug);
  const input: Parameters<typeof addFact>[1] = {
    ...factInputMetadata(args),
    entity_slug: resolution.slug,
    fact: args["fact"],
  };
  if (typeof args["confidence"] === "number")
    input.confidence = args["confidence"];
  // Blank and whitespace-only values are not provenance. Left as-is they would
  // suppress the fallback below and land an effectively unattributed row —
  // and an empty source_slug would fail slug validation rather than reading as
  // "omitted".
  const provenanceArg = (key: string): string | undefined => {
    const v = args[key];
    if (typeof v !== "string") return undefined;
    const t = v.trim();
    return t.length > 0 ? t : undefined;
  };
  const sourceSlugArg = provenanceArg("source_slug");
  if (sourceSlugArg !== undefined) input.source_slug = sourceSlugArg;
  const sourceChunkArg = provenanceArg("source_chunk_id");
  if (sourceChunkArg !== undefined) input.source_chunk_id = sourceChunkArg;
  // A public caller does not get to claim provenance: `written_by` is the audit
  // field, and an anonymous writer asserting `operator` would launder its own
  // writes. Dropped on the public path exactly like `visibility` below.
  const writtenByArg = provenanceArg("written_by");
  if (!isPublic && writtenByArg !== undefined) input.written_by = writtenByArg;
  // mig-085 `visibility`, previously unreachable over MCP: every agent write
  // landed on the column DEFAULT 'private', which the read floor then hides
  // from the very caller that wrote it. Passing it through is what makes "you
  // can recall what you published" expressible; the DEFAULT is untouched, so an
  // omitted value still means private.
  //
  // Dropped on public ingress, mirroring how `query`/`decay` are dropped on the
  // read side: an anonymous public writer gains nothing from 'world' (public
  // reads strip the fact text anyway) and would otherwise be able to publish
  // attacker-supplied text into every tenant's recall.
  if (!isPublic && typeof args["visibility"] === "string")
    input.visibility = args["visibility"];
  if (writeSource) input.source_id = writeSource;
  // Provenance is not optional. A caller that named a source page, a source
  // chunk or a writer has said where the claim came from; one that named none
  // is credited to itself rather than landing in the ledger anonymous.
  if (
    input.source_slug === undefined &&
    input.source_chunk_id === undefined &&
    input.written_by === undefined
  ) {
    input.written_by = fallbackWrittenBy;
  }
  if (principal !== undefined) input.written_by_principal = principal;
  if (besideFact !== undefined) input.beside_fact = besideFact;
  const { withdrawn_detail, ...saved } = await addFact(storage, input);
  const r = { ...saved, ...resolution.feedback,
    // A remote caller gets only the plain `withdrawn` flag: when, where and on
    // which subject a claim was forgotten stays with the operator.
    ...(withdrawn_detail && !isPublic && !remote ? { withdrawn_detail } : {}),
  };
  const replaces = args["replaces"];
  if (typeof replaces !== "number") return r;
  // The new fact is already committed; a failed retirement must not hide that.
  try {
    const outcome = await replaceFact(
      storage.engine(),
      replaces,
      r.id,
      writeSource ? [writeSource] : undefined,
      boundPrefixes ? (slug) => slugUnderPrefixes(slug, boundPrefixes) : undefined,
      { worldOnly: remote },
    );
    return { ...r, ...outcome };
  } catch (e) {
    console.error("[add_fact] replaces failed:", e instanceof Error ? e.message : e);
    return { ...r, replaced: false, replace_reason: "error" };
  }
}

async function callAddTimelineEvent(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
  principal?: string,
  redact = false,
  remote = false,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string")
    return errResult("add_timeline_event: `slug` is required");
  if (typeof args["occurred_at"] !== "string")
    return errResult(
      "add_timeline_event: `occurred_at` is required (ISO-8601 string)",
    );
  if (typeof args["event"] !== "string" || args["event"].length === 0)
    return errResult("add_timeline_event: `event` is required");
  const input: Parameters<typeof addTimelineEvent>[1] = {
    slug: args["slug"],
    occurred_at: args["occurred_at"],
    event: args["event"],
    includeRow: true,
  };
  if (typeof args["source_chunk_id"] === "string")
    input.source_chunk_id = args["source_chunk_id"];
  if (writeSource) input.source_id = writeSource;
  if (principal !== undefined) input.written_by_principal = principal;
  const r = await addTimelineEvent(storage, input);
  const hidden = remote && await isRemoteDiaryFenced(storage, input.slug, writeSource ? [writeSource] : undefined);
  const row = hidden ? null : redact && r.row ? redactTimeline([{ ...r.row }])[0] : r.row;
  return jsonResult({ ok: true, ...r, row,
    correction_hint: "Append a new event describing the correction; the original event remains in the timeline.",
  });
}

async function callEntityFacts(
  storage: Storage,
  args: Record<string, unknown>,
  redact = false,
  readSources?: string[],
  remote = false,
  dispatchOpts: DispatchOptions = {},
): Promise<ToolCallResult> {
  // entity_slug is optional: omit for a cross-entity recall. When present it
  // must be a string.
  const entitySlug =
    typeof args["entity_slug"] === "string" && args["entity_slug"]
      ? (args["entity_slug"] as string)
      : undefined;
  const opts: ListFactsOptions = {};
  if (typeof args["since"] === "string") opts.since = args["since"];
  if (typeof args["source_slug"] === "string")
    opts.source_slug = args["source_slug"];
  if (args["order"] === "recency" || args["order"] === "confidence")
    opts.order = args["order"];
  if (typeof args["session"] === "string" && args["session"])
    opts.session = args["session"];
  if (typeof args["grep"] === "string" && args["grep"]) opts.grep = args["grep"];
  // mig-085 visibility gate, ENFORCED: any non-operator principal (public
  // ingress OR an authenticated tenant token) is floored to world-visible facts
  // regardless of the requested filter; only the operator path may read private
  // rows. Same floor gates the tombstone audit surface.
  //
  // Keyed on the INGRESS SHAPE (`remote`), never on `redact`: `redact` is false
  // whenever the operator sets MEMRAIN_PUBLIC_READ_BODIES, which used to hand a
  // public caller the private rows in full text. That flag governs free-text
  // BODIES; it must never widen a visibility grant. `remote` is a strict
  // superset of the old predicate — a non-empty read set implies an authInfo
  // (effectiveReadSourceIds returns undefined without one), so no caller that
  // was floored before is unfloored now.
  const scopedReader = remote;
  if (scopedReader) {
    opts.visibility = ["world"];
  } else if (args["visibility"] === "private" || args["visibility"] === "world") {
    opts.visibility = [args["visibility"]];
  }
  if (args["include_forgotten"] === true && !scopedReader)
    opts.include_forgotten = true;
  if (args["include_ended"] === true) opts.includeEnded = true;
  if (typeof args["known_as_of"] === "string" && args["known_as_of"]) {
    if (Number.isNaN(new Date(args["known_as_of"]).getTime())) {
      throw new OperationError("invalid_params", "entity_facts: `known_as_of` must be an ISO time", "Pass e.g. 2026-01-31 or 2026-01-31T12:00:00Z.");
    }
    opts.knownAsOf = args["known_as_of"];
  }
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  // Confidence decay is INTERNAL ONLY (mirrors entity_recall `query`/`decay`).
  // It reorders facts and drops expired ones using hidden `kind`/`valid_until`;
  // on the public path the text is redacted but stable ids/confidence remain,
  // so a caller could diff the decayed order against `order:"recency"` (which
  // disables decay) to infer which hidden fact expired/demoted. Force it OFF on
  // public; internal callers get it via the `MEMRAIN_FACT_DECAY` env default.
  if (redact) opts.decay = false;
  if (readSources !== undefined) opts.sourceIds = readSources;
  if (remote) opts.excludeDiary = true;
  const query = !dispatchOpts.isPublic && !dispatchOpts.adminPanel && !redact && typeof args["query"] === "string"
    ? args["query"].trim().slice(0, 512) : "";
  let hint: { status: string } | undefined;
  if (query && (readSources === undefined || readSources.length > 0)) {
    try {
      const embed = dispatchOpts.embedQuery ?? (await import("../core/embedding.ts")).embedText;
      opts.queryVector = await embed(query);
      opts.minSimilarity = 0.35;
    } catch {
      hint = { status: "embedding_unavailable" };
    }
  }
  const facts = await listFacts(storage, entitySlug, opts);
  // Public ingress: `fact` is note-derived private content — strip it,
  // mirroring the search/page body redaction policy.
  const out = redact
    ? redactFacts(facts as unknown as Record<string, unknown>[])
    : facts;
  const groups = new Map<string, typeof facts>();
  if (query && !entitySlug) for (const fact of facts) {
    groups.set(fact.entity_slug, [...(groups.get(fact.entity_slug) ?? []), fact]);
  }
  // A request narrowed to one page, a pattern or a session gets no history: it would show facts outside that narrowing.
  const narrowed = opts.source_slug !== undefined || opts.grep !== undefined || opts.session !== undefined;
  const history = redact || narrowed ? {} : await slotHistoryField(storage, facts, {
    ...(readSources !== undefined ? { sourceIds: readSources } : {}),
    ...(opts.visibility ? { visibility: opts.visibility } : {}),
    ...(remote ? { excludeDiary: true } : {}),
    ...(opts.knownAsOf ? { knownAsOf: new Date(opts.knownAsOf).toISOString() } : {}),
  }, opts.since !== undefined ? new Date(opts.since).toISOString() : undefined);
  return jsonResult({ ok: true, entity_slug: entitySlug ?? null, facts: out,
    ...(query && !entitySlug ? { facts_groups: [...groups].map(([entity_slug, facts]) => ({ entity_slug, facts })) } : {}),
    ...history,
    ...(hint ? { hint } : {}),
  });
}

/**
 * With typed facts on, the history of every slot the shown facts carry, read
 * under the caller's own scope: each value oldest first and when a later one
 * ended it ("who led X before"). Absent when no slot changed.
 */
const SLOT_HISTORY_STINTS = 20;

async function slotHistoryField(
  storage: Storage,
  facts: ReadonlyArray<{ source_id: string; entity_slug: string; slot?: { dimension: string } }>,
  scope: SlotReadScope,
  since?: string,
): Promise<{ slot_history?: SlotHistory[] }> {
  if (!factTypesEnabled()) return {};
  const shown = facts.filter(f => f.slot);
  const keys = new Map(shown.map(f => [`${f.source_id}\u0000${f.entity_slug}`, { source_id: f.source_id, entity_slug: f.entity_slug }]));
  if (keys.size === 0) return {};
  // Only the slots the shown facts carry; a value that ended before `since` is left out.
  const slots = new Set(shown.map(f => `${f.source_id}\u0000${f.entity_slug}\u0000${f.slot!.dimension}`));
  const from = since !== undefined ? new Date(since).getTime() : Number.NEGATIVE_INFINITY;
  // The newest SLOT_HISTORY_STINTS values of each slot: the response stays bounded however often a value changed.
  const history = (await readSlotHistory(storage.engine(), scope, [...keys.values()]))
    .filter(h => slots.has(`${h.source_id}\u0000${h.entity_slug}\u0000${h.dimension}`))
    .map(h => ({ ...h, stints: h.stints.filter(st => st.until === null || new Date(st.until).getTime() > from).slice(-SLOT_HISTORY_STINTS) }))
    .filter(h => h.stints.length > 1);
  return history.length > 0 ? { slot_history: history } : {};
}

async function callEntityTimeline(
  storage: Storage,
  args: Record<string, unknown>,
  redact = false,
  readSources?: string[],
  remote = false,
  untrusted = remote,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string")
    return errResult("entity_timeline: `slug` is required");
  const opts: ListTimelineOptions = {};
  if (remote) opts.excludeOwnerOnly = true;
  if (untrusted) opts.excludeQuarantined = true;
  if (typeof args["since"] === "string") opts.since = args["since"];
  if (typeof args["until"] === "string") opts.until = args["until"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  const timeline = await getEntityTimeline(storage, args["slug"], opts);
  // Public ingress: `event` is note-derived private content — strip it.
  const out = redact
    ? redactTimeline(timeline as unknown as Record<string, unknown>[])
    : timeline;
  return jsonResult({ ok: true, slug: args["slug"], timeline: out });
}

async function callEntityRecall(
  storage: Storage,
  args: Record<string, unknown>,
  redact = false,
  readSources?: string[],
  remote = false,
  untrusted = remote,
  caller: Pick<DispatchOptions, "embedQuery" | "signal"> = {},
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string")
    return errResult("entity_recall: `slug` is required");
  // Diary fence: entity_recall returns the page body — hide a diary entity from
  // a non-operator caller, mirroring the soft-stub miss (page null, no rows).
  if (remote && (await isRemoteDiaryFenced(storage, args["slug"], readSources))) {
    return jsonResult({ ok: true, page: null, facts: [], timeline: [] });
  }
  // The owner's key is not remote, yet folder rules and members' private sources close pages to it too.
  if (!remote && (folderRestricted() || currentIsolation() !== null)) {
    const named = await getPage(storage, args["slug"], readSources);
    if (named !== null && (await closedPageSlugs(storage.engine(), [named.slug], false)).has(named.slug)) {
      return jsonResult({ ok: true, page: null, facts: [], timeline: [] });
    }
  }
  const opts: EntityRecallOptions = {};
  // `query` re-orders facts by semantic similarity to caller-supplied text.
  // INTERNAL ONLY: on the public-bearer path (redact) the fact text is stripped
  // but stable identifiers remain, so query-driven REORDERING would be a
  // content oracle (probe which hidden fact moves for "funding" / "health" /
  // …) AND an unbounded per-call Bedrock cost knob. Drop it on public ingress;
  // public recall keeps the fixed confidence order.
  if (!redact && typeof args["query"] === "string" && args["query"].trim())
    opts.query = args["query"];
  // A read the browser dropped stops waiting for its embed, as a dropped search does.
  const { signal } = caller;
  if (opts.query && (caller.embedQuery || signal)) {
    const { embedText } = await import("../core/embedding.ts");
    opts.embed = caller.embedQuery ?? ((t) => embedText(t, signal ? { abortSignal: signal } : {}));
  }
  // Confidence decay is INTERNAL ONLY for the same reason: it REORDERS facts
  // (and DROPS expired ones) using hidden `kind`/`valid_until` metadata. On the
  // public path the fact text is stripped but stable ids/confidence remain, so
  // a caller could diff decayed vs `order:"recency"` output to infer which
  // hidden fact expired/demoted. Force decay OFF on public; internal recall
  // honors `MEMRAIN_FACT_DECAY` via the recall layer's env default.
  if (redact) opts.decay = false;
  if (typeof args["fact_limit"] === "number")
    opts.fact_limit = args["fact_limit"];
  if (typeof args["timeline_limit"] === "number")
    opts.timeline_limit = args["timeline_limit"];
  if (args["include_pending"] === true) opts.include_pending = true;
  // Public ingress forces body redaction (omits page.markdown_body) via
  // the recall layer's native flag; an explicit `redact_body` arg still
  // wins for internal callers who want to override.
  if (typeof args["redact_body"] === "boolean")
    opts.redact_body = args["redact_body"];
  else if (redact) opts.redact_body = true;
  if (readSources !== undefined) opts.sourceIds = readSources;
  // Same mig-085 floor callEntityFacts applies, on the same ledger: recall
  // reads entity_facts too, so without this a non-operator caller could read a
  // private fact through the aggregator that entity_facts refuses to show it.
  if (remote) {
    opts.visibility = ["world"];
    opts.remote = true;
  }
  if (untrusted) opts.untrusted = true;
  const recalled = await entityRecall(storage, args["slug"], opts);
  signal?.throwIfAborted();
  const r = { ...recalled, page: recalled.page
    ? (await applyQuarantineVisibility(storage.engine(), [recalled.page], untrusted))[0]!
    : null };
  const { identity: _identity, ...withoutIdentity } = r;
  const visibleRecall = redact || r.page?.notice === "page_quarantined" ? withoutIdentity : r;
  // `redact_body` only strips the page body; the facts + timeline arrays
  // carry note-derived `fact`/`event` text and must be redacted on public
  // ingress too (mirrors callEntityFacts / callEntityTimeline).
  if (redact) {
    const visible = {
      ...visibleRecall,
      ok: true,
      // Run the page through the same PUBLIC_SAFE_PAGE_FIELDS allowlist the
      // other page tools use. The recall layer's redact_body only strips
      // markdown_body via destructure, which is NOT fail-safe — a new
      // PageRow field would leak by default here. redactBody keeps recall
      // consistent with page_get/page_list (e.g. drops deleted_at too).
      page: r.page
        ? redactQuarantinePage(r.page as unknown as Record<string, unknown>)
        : r.page,
      facts: redactFacts(r.facts as unknown as Record<string, unknown>[]),
      timeline: redactTimeline(
        r.timeline as unknown as Record<string, unknown>[],
      ),
    };
    return jsonResult(budgeted(visible));
  }
  const kept = budgeted({ ok: true, ...visibleRecall });
  // History of the facts the budget kept only.
  const history = await slotHistoryField(storage, kept.facts as ReadonlyArray<{ source_id: string; entity_slug: string; slot?: { dimension: string } }>, {
    ...(readSources !== undefined ? { sourceIds: readSources } : {}),
    ...(remote ? { visibility: ["world"], excludeDiary: true } : {}),
  });
  return jsonResult({ ...kept, ...history });

  /**
   * One budget across all three arms. Without it a caller under a context
   * budget had to guess the split, fetch, measure and call again — the server
   * is the side that knows the sizes.
   *
   * Applied AFTER redaction, deliberately: budgeting the unredacted rows would
   * make the dropped counts a size oracle for content the caller is not
   * allowed to see.
   */
  function budgeted(payload: Record<string, unknown>): Record<string, unknown> {
    const budget = args["token_budget"];
    if (!(typeof budget === "number" && Number.isFinite(budget) && budget > 0)) {
      return payload;
    }
    const trimmed = applyRecallBudget(
      {
        page: payload["page"] as { markdown_body?: string | null } | null,
        facts: (payload["facts"] ?? []) as Record<string, unknown>[],
        timeline: (payload["timeline"] ?? []) as Record<string, unknown>[],
      },
      budget,
    );
    return {
      ...payload,
      page: trimmed.page,
      facts: trimmed.facts,
      timeline: trimmed.timeline,
      // Say what was cut. A caller that cannot tell "everything" from "what
      // fit" treats a partial answer as complete.
      budget: trimmed.report,
    };
  }
}

// ---------------------------------------------------------------------------
// Jobs DAG tools (Phase A.4). Writes (jobs_submit, jobs_cancel) are
// in FORBIDDEN_MCP_TOOLS_FROM_PUBLIC; reads are open.
// ---------------------------------------------------------------------------

async function callJobsSubmit(
  storage: Storage,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  if (typeof args["kind"] !== "string")
    return errResult("jobs_submit: `kind` is required");
  // An unknown kind would sit in the queue and burn its whole retry budget
  // before dead-lettering; refuse it here instead.
  if (!isKnownJobKind(args["kind"])) {
    return errResult(
      `jobs_submit: unknown kind ${JSON.stringify(args["kind"].slice(0, 64))} (known: ${knownJobKinds().join(", ")})`,
    );
  }
  const input: SubmitJobInput = { kind: args["kind"] };
  if (typeof args["payload"] === "object" && args["payload"] !== null)
    input.payload = args["payload"] as Record<string, unknown>;
  if (typeof args["priority"] === "number") input.priority = args["priority"];
  if (typeof args["max_retries"] === "number")
    input.max_retries = args["max_retries"];
  if (typeof args["parent_job_id"] === "string")
    input.parent_job_id = args["parent_job_id"];
  if (typeof args["idempotency_key"] === "string")
    input.idempotency_key = args["idempotency_key"];
  if (typeof args["not_before"] === "string")
    input.not_before = args["not_before"];
  if (typeof args["timeout_ms"] === "number")
    input.timeout_ms = args["timeout_ms"];
  const r = await submitJob(storage.engine(), input);
  return jsonResult({ ok: true, ...r });
}

async function callJobsList(
  storage: Storage,
  args: Record<string, unknown>,
  redact = false,
): Promise<ToolCallResult> {
  const opts: ListJobsOptions = {};
  if (typeof args["status"] === "string") opts.status = args["status"];
  if (typeof args["kind"] === "string") opts.kind = args["kind"];
  if (typeof args["parent_job_id"] === "string")
    opts.parent_job_id = args["parent_job_id"];
  if (typeof args["since"] === "string") opts.since = args["since"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  const jobs = await listJobs(storage.engine(), opts);
  // Public ingress: drop caller-derived `idempotency_key` (often a path).
  const out = redact
    ? jobs.map((j) => redactJob(j as unknown as Record<string, unknown>))
    : jobs;
  return jsonResult({ ok: true, jobs: out });
}

async function callJobsGet(
  storage: Storage,
  args: Record<string, unknown>,
  redact = false,
): Promise<ToolCallResult> {
  if (typeof args["id"] !== "string")
    return errResult("jobs_get: `id` is required");
  const job = await getJob(storage.engine(), args["id"]);
  if (!job) return errResult(`jobs_get: ${args["id"]} not found`);
  // Public ingress: `payload`/`result`/`last_error` carry arbitrary
  // note-derived free text (vault paths, snippets) — strip them.
  const out = redact
    ? redactJob(job as unknown as Record<string, unknown>)
    : job;
  return jsonResult({ ok: true, job: out });
}

async function callJobsCancel(
  storage: Storage,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  if (typeof args["id"] !== "string")
    return errResult("jobs_cancel: `id` is required");
  const opts: { cascade?: boolean; reason?: string } = {};
  if (typeof args["cascade"] === "boolean") opts.cascade = args["cascade"];
  if (typeof args["reason"] === "string") opts.reason = args["reason"];
  const r = await cancelJob(storage.engine(), args["id"], opts);
  return jsonResult({ ok: true, ...r });
}

async function callJobsLogs(
  storage: Storage,
  args: Record<string, unknown>,
  redact = false,
): Promise<ToolCallResult> {
  if (typeof args["id"] !== "string")
    return errResult("jobs_logs: `id` is required");
  const job = await getJob(storage.engine(), args["id"]);
  if (!job) return errResult(`jobs_logs: ${args["id"]} not found`);
  const log = {
    id: job.id,
    kind: job.kind,
    status: job.status,
    retry_count: job.retry_count,
    last_error: job.last_error,
    created_at: job.created_at,
    updated_at: job.updated_at,
    started_at: job.started_at,
    finished_at: job.finished_at,
    depth: job.depth,
    parent_job_id: job.parent_job_id,
    children_count: job.children.length,
    inbox_unread: job.inbox_unread,
  };
  // Public ingress: `last_error` can echo pgerror text / vault paths.
  const out = redact
    ? redactJob(log as unknown as Record<string, unknown>)
    : log;
  return jsonResult({ ok: true, log: out });
}

// --- Wave 1: graph reads, insights, facts, identity, refinement ---

async function callGetLinks(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string") {
    return errResult("get_links: `slug` is required");
  }
  // Diary fence: a diary node's edge set is hidden from a non-operator caller.
  if (remote && isDiarySlug(args["slug"])) {
    return jsonResult({ ok: true, slug: args["slug"], groups: [], truncated: false });
  }
  const opts: Parameters<typeof getLinksPage>[2] = {};
  opts.status = args.status as "all" | "active" | "expired" | "future" | undefined;
  opts.asOf = args.as_of as string | undefined;
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  if (remote) opts.excludeDiary = true;
  let { groups, truncated } = await getLinksPage(storage, args["slug"], opts);
  // Drop edges to a diary page, then any group left empty.
  if (remote) {
    groups = groups
      .map((g) => ({ ...g, links: g.links.filter((l) => !isDiaryLink(l)) }))
      .filter((g) => g.links.length > 0);
  }
  return jsonResult({ ok: true, slug: args["slug"], groups, truncated });
}

async function callListLinkSources(storage: Storage, readSources?: string[]): Promise<ToolCallResult> {
  const sources = await listLinkSources(storage, readSources);
  return jsonResult({ ok: true, sources });
}

async function callFindOrphans(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  const opts: FindOrphansOptions = { remote };
  if (typeof args["type"] === "string") opts.type = args["type"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  if (args["dead_links"] === true) return jsonResult({ ok: true, dead_links: await listDeadLinks(storage, opts) });
  if (args["strict"] === true) opts.strict = true;
  let pages = await findOrphans(storage, opts);
  // Diary fence: these are page rows (slug + title) — a diary page must not
  // surface as an enrichment target for a non-operator caller.
  if (remote) pages = pages.filter((p) => !isDiarySlug(p.slug));
  return jsonResult({ ok: true, pages });
}

async function callWantedPages(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  const opts: ListWantedPagesOptions = {};
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  // Diary fence: diary pages must not surface to a non-operator caller, as a
  // wanted target, as a linker, or through link text and counts.
  if (remote) opts.excludePrefix = "life/diary/";
  const pages = await listWantedPages(storage.engine(), opts);
  return jsonResult({ ok: true, pages });
}

async function callFindExperts(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  const opts: FindExpertsOptions = { remote };
  if (typeof args["type"] === "string") opts.type = args["type"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (typeof args["topic"] === "string") opts.topic = args["topic"];
  if (args["explain"] === true) opts.explain = true;
  if (readSources !== undefined) opts.sourceIds = readSources;
  let experts = await findExperts(storage, opts);
  // Diary fence: the link-degree arm ranks EVERY page type, so a diary page can
  // rank as a hub (and `type: "diary"` reaches the topic arm too).
  if (remote) experts = experts.filter((e) => !isDiarySlug(e.slug));
  return jsonResult({ ok: true, experts });
}

/** Everything kept about one entity that disagrees: its traits, its numbers, and the pages marked as contradicting its page. */
async function entityContradictions(storage: Storage, entitySlug: string, readSources: string[] | undefined, remote: boolean): Promise<ToolCallResult> {
  const engine = storage.engine();
  const scope = { ...(readSources !== undefined ? { sourceIds: readSources } : {}), remote };
  const [traits, typed, edges] = await Promise.all([
    findTraitConflicts(engine, entitySlug, scope),
    findTypedConflicts(engine, { ...scope, entitySlug }),
    findContradictions(storage, { ...scope, slug: entitySlug, limit: 200 }),
  ]);
  const ids = [...typed.groups.flatMap((g) => g.claims.map((c) => c.id)), ...traits.flatMap((t) => t.values.flatMap((v) => v.facts.map((f) => String(f.id))))];
  const { facts: external } = await readExternalTrust(engine, { facts: ids }, readSources);
  const framed = <T extends { id: string | number; fact: string }>(f: T) => (external.has(Number(f.id)) ? { ...f, fact: frameExternal(f.fact), trust: "external" } : f);
  return jsonResult({
    ok: true, entity_slug: entitySlug,
    traits: traits.map((t) => ({ ...t, values: t.values.map((v) => ({
      ...v, ...(v.facts.every((f) => external.has(f.id)) ? { value: frameExternal(v.value), trust: "external" } : {}), facts: v.facts.map(framed),
    })) })),
    typed: typed.groups.map((g) => ({ ...g, claims: g.claims.map(framed) })),
    contradictions: edges.filter((c) => (c.source_slug === entitySlug || c.target_slug === entitySlug) && !(remote && isDiaryLink(c))),
    ...(typed.truncated ? { truncated: true } : {}),
  });
}

async function callFindContradictions(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  takesHolders?: string[],
  remote = false,
): Promise<ToolCallResult> {
  if (args.mode === "typed") {
    if (args.slug !== undefined || args.severity !== undefined) {
      throw new OperationError("invalid_params", "typed mode accepts entity_slug, not slug or severity");
    }
    const result = await findTypedConflicts(storage.engine(), {
      sourceIds: readSources, remote, entitySlug: args.entity_slug as string | undefined, limit: args.limit as number | undefined,
    });
    const trust = await readExternalTrust(storage.engine(), { facts: result.groups.flatMap(group => group.claims.map(claim => claim.id)) }, readSources);
    return jsonResult({ ok: true, mode: "typed", typed: result.groups.map(group => ({ ...group,
      claims: group.claims.map(claim => trust.facts.has(Number(claim.id)) ? { ...claim, fact: frameExternal(claim.fact), trust: "external" } : claim),
    })), truncated: result.truncated });
  }
  if (typeof args.entity_slug === "string") {
    if (args.slug !== undefined || args.severity !== undefined) {
      throw new OperationError("invalid_params", "find_contradictions: entity_slug goes without slug and severity", "Pass entity_slug alone for one entity.");
    }
    return await entityContradictions(storage, args.entity_slug, readSources, remote);
  }
  const opts: FindContradictionsOptions = { remote };
  if (typeof args["slug"] === "string") opts.slug = args["slug"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  // Asserted `contradicts` edges (deterministic graph) + LLM-suspected findings
  // cached by the probe-contradictions phase (empty when the probe has never
  // run). Same tenant scope for both; database errors remain errors.
  const probedOpts: {
    limit?: number;
    sourceIds?: string[];
    severity?: "low" | "medium" | "high";
    remote?: boolean;
    holderAllowList?: string[];
  } = remote ? { remote: true } : {};
  if (takesHolders) probedOpts.holderAllowList = takesHolders;
  if (typeof args["limit"] === "number") probedOpts.limit = args["limit"];
  if (
    args["severity"] === "low" ||
    args["severity"] === "medium" ||
    args["severity"] === "high"
  ) {
    probedOpts.severity = args["severity"];
  }
  if (readSources !== undefined) probedOpts.sourceIds = readSources;
  const [asserted, probed] = await Promise.all([
    findContradictions(storage, opts),
    listProbedContradictions(storage, probedOpts),
  ]);
  // Diary fence: an asserted `contradicts` row carries both page slugs and both
  // page titles, so drop the pair when either endpoint is diary. The probed rows
  // reference facts/takes by id (a_ref/b_ref), never a page — untouched.
  const contradictions = remote ? asserted.filter((c) => !isDiaryLink(c)) : asserted;
  return jsonResult({ ok: true, contradictions, probed });
}

async function callFindTrajectory(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  if (typeof args["entity_slug"] !== "string" || args["entity_slug"].length === 0) {
    return errResult("find_trajectory: `entity_slug` is required");
  }
  const opts: FindTrajectoryOptions = {};
  if (typeof args["since"] === "string") opts.since = args["since"];
  if (typeof args["until"] === "string") opts.until = args["until"];
  if (typeof args["metric"] === "string" && args["metric"])
    opts.metric = args["metric"];
  if (args["kind"] === "metric" || args["kind"] === "event" || args["kind"] === "all")
    opts.claimKind = args["kind"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  if (remote) opts.remote = true;
  const points = await findTrajectory(storage, args["entity_slug"], opts);
  return jsonResult({ ok: true, entity_slug: args["entity_slug"], points });
}

async function callGetRecentSalience(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  const opts: Parameters<typeof getRecentSalience>[1] = { remote };
  if (typeof args["type"] === "string") opts.type = args["type"];
  if (typeof args["days"] === "number") opts.days = args["days"];
  if (typeof args["slug_prefix"] === "string" && args["slug_prefix"])
    opts.slugPrefix = args["slug_prefix"];
  if (args["recency_bias"] === "on") opts.recencyBias = "on";
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  let pages = await getRecentSalience(storage, opts);
  // Diary fence: page rows (slug + title), and `slug_prefix` lets a caller ask
  // for `life/diary/` outright.
  if (remote) pages = pages.filter((p) => !isDiarySlug(p.slug));
  return jsonResult({ ok: true, pages });
}

async function callFindAnomalies(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  const opts: Parameters<typeof findAnomalies>[1] = { remote };
  if (typeof args["sigma"] === "number") opts.sigma = args["sigma"];
  if (typeof args["staleDays"] === "number") opts.staleDays = args["staleDays"];
  if (typeof args["salienceFloor"] === "number") opts.salienceFloor = args["salienceFloor"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  let anomalies = await findAnomalies(storage, opts);
  // Diary fence: each anomaly is a page row (slug + title).
  if (remote) anomalies = anomalies.filter((a) => !isDiarySlug(a.slug));
  return jsonResult({ ok: true, anomalies });
}

async function callRecall(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  const id = args["id"];
  if (!Number.isInteger(id) || (id as number) < 1) {
    return errResult("recall: `id` must be a positive integer");
  }
  const fact = await countOutcome(storage.engine(), "recall",
    () => recallFact(storage, id as number, readSources, { remote }), (f) => ({ found: Boolean(f) }));
  // Diary fence: the row carries `source_slug` — the page the fact was extracted
  // from. A diary-sourced fact reads as unknown to a non-operator caller, the
  // same posture the ontology read takes (isDiarySourced).
  if (!fact || (remote && isDiarySourced(fact.source_slug))) {
    throw new OperationError(
      "not_found",
      `recall: fact ${id} not found`,
      "Pass a live fact id (see entity_facts).",
    );
  }
  return jsonResult({ ok: true, fact });
}

async function callForgetFact(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
  remote = false,
  principal: string | null = null,
): Promise<ToolCallResult> {
  if (args["id"] !== undefined && args["fact_id"] !== undefined && args["id"] !== args["fact_id"]) {
    throw new OperationError(
      "invalid_params",
      "forget_fact: `id` and `fact_id` name different facts",
      "Pass `id` or `fact_id` (or the same value for both), never two different fact ids.",
    );
  }
  const id = args["id"] ?? args["fact_id"];
  if (!Number.isInteger(id) || (id as number) < 1) {
    throw new OperationError(
      "invalid_params",
      "forget_fact: `id` (or `fact_id`) must be a positive integer",
      "Pass the fact id from query, recall or entity_facts as `id` or `fact_id`.",
    );
  }
  const opts: Parameters<typeof forgetFact>[2] = {};
  if (typeof args["reason"] === "string") opts.reason = args["reason"];
  // A remote caller forgets only world facts no more trusted than itself.
  if (remote) Object.assign(opts, { worldOnly: true, writerTier: principalTier(principal), principal });
  // A destructive write scopes to the caller's SINGLE write source (a scalar),
  // never the federated READ set — a tenant may read many sources but must only
  // forget within its own write source. Undefined → unscoped, unchanged.
  const scope = writeSource ? [writeSource] : undefined;
  const r = await forgetFact(storage, id as number, opts, scope);
  if (r.contested) {
    throw new OperationError(
      "permission_denied",
      // A more trusted copy of the claim may be one this caller cannot read, so it is never named.
      r.contested.fact_id === r.id
        ? `forget_requires_owner: fact ${r.id} is ${r.contested.fact_tier}-written, so this credential cannot forget it; trust proposal ${r.contested.proposal_id} asks the owner`
        : `forget_requires_owner: forgetting fact ${r.id} would also withdraw a more trusted copy of the same claim, so nothing was forgotten; trust proposal ${r.contested.proposal_id} asks the owner`,
      `Do not retry. Tell the user forgetting fact ${r.id} needs their decision: memrain trust accept ${r.contested.proposal_id} on the brain host, or To review in the admin panel.`,
    );
  }
  if (r.forgotten || r.withdrawn) invalidateHotMemoryMeta();
  if (!r.forgotten) return jsonResult({ ok: true, ...r });
  // Advisory: the forget already committed, so a failed lookup must not turn
  // it into an error.
  let similar: Awaited<ReturnType<typeof similarActiveAfterForget>> | undefined;
  try {
    similar = await similarActiveAfterForget(storage.engine(), r.id, {
      ...(scope ? { sourceIds: scope } : {}),
      remote,
    });
  } catch (e) {
    console.error("[forget_fact] similar_active lookup failed:", e instanceof Error ? e.message : e);
  }
  return jsonResult({ ok: true, ...r, ...(similar ? { similar_active: similar } : {}) });
}

/**
 * `correct`: a standing rule plus the fact it corrects (core/rules/standing-rules.ts).
 * The fact steps reuse add_fact's replace and forget_fact's withdrawal, always
 * with the owner's authority in the rule's own source: the owner's own call, or
 * the owner's approval of someone else's proposed rule.
 */
async function callCorrect(
  storage: Storage,
  args: Record<string, unknown>,
  opts: DispatchOptions,
  caller: CorrectCaller,
): Promise<ToolCallResult> {
  const steps: FactSteps = {
    read: async (id, sourceIds, remoteRead) => {
      const params: unknown[] = [id];
      const scoped = andSourceScope("source_id", sourceIds, params);
      const world = remoteRead ? ` AND visibility = 'world' AND ${ownerOnlyLineageSql("fact", "entity_facts.id")}` : "";
      const r = await storage.engine().query<{ id: number; entity_slug: string; source_id: string; visibility: string }>(
        // scope: the caller's write source via andSourceScope; world-only for a remote caller
        `SELECT id::int AS id, entity_slug, source_id, visibility FROM entity_facts WHERE id = $1 AND forgotten_at IS NULL${scoped}${world}${andFolderRow("fact", "entity_facts.id")}`,
        params,
      );
      return r.rows[0] ?? null;
    },
    replace: async ({ factId, text, entity, sourceId, visibility }) => {
      // The replacement keeps the replaced fact's visibility, so whoever read the wrong fact reads the right one.
      const r = await addOneFact(storage, { entity_slug: entity, fact: text, replaces: factId, visibility }, sourceId, false, writerIdentity(opts), undefined, false, caller.principal, factId);
      if (r.stale) return { newFactId: null, error: "the fact moved to another page at the same moment, so nothing was written; try again" };
      if (r.id === null || r.id === undefined) return { newFactId: null, error: "that wording was forgotten earlier and stays forgotten; reword the corrected fact" };
      if (r.replaced === false) {
        // Another runner took this step over and replaced the fact while this one was writing: its copy stays, ours goes.
        const theirs = await steps.replacedBy(factId, sourceId, text);
        if (theirs !== null && (theirs === r.id || (await replaceFact(storage.engine(), r.id, theirs, [sourceId])).replaced)) {
          invalidateHotMemoryMeta();
          return { newFactId: theirs, error: null };
        }
      }
      if (r.replaced === false) return { newFactId: r.id, error: `the new fact was saved but the old one was not replaced (${r.replace_reason ?? "unknown"})` };
      invalidateHotMemoryMeta();
      return { newFactId: r.id, error: null };
    },
    replacedBy: async (factId, sourceId, text) => {
      const r = await storage.engine().query<{ id: number }>(
        // scope: the rule's own source
        `SELECT n.id::int AS id FROM entity_facts o JOIN entity_facts n ON n.id = o.superseded_by
          WHERE o.id = $1 AND o.source_id = $2 AND n.source_id = $2 AND n.forgotten_at IS NULL AND n.fact = $3${andFolderRow("fact", "n.id")}`,
        [factId, sourceId, text],
      );
      return r.rows[0]?.id ?? null;
    },
    withdraw: async ({ factId, reason, sourceId }) => {
      const r = await forgetFact(storage, factId, { reason }, [sourceId]);
      if (r.contested) return { error: `a more trusted copy of the claim needs the owner's trust decision (proposal ${r.contested.proposal_id})` };
      if (!r.found) return { error: "the fact was not found in the rule's source" };
      invalidateHotMemoryMeta();
      return { error: null };
    },
  };
  if (args["rule_id"] !== undefined) {
    if (args["rule"] !== undefined || args["fact_id"] !== undefined || args["corrected_fact"] !== undefined) {
      throw new OperationError("invalid_params", "correct: `rule_id` reads or decides a saved rule; pass it without rule, fact_id or corrected_fact", "Send a new correction without rule_id.");
    }
    return jsonResult(await decideRule(storage.engine(), caller, args["rule_id"], args["decision"], steps));
  }
  if (args["decision"] !== undefined) {
    throw new OperationError("invalid_params", "correct: `decision` needs `rule_id`", "Pass the rule_id correct returned.");
  }
  return jsonResult(await runCorrect(storage.engine(), caller, parseCorrectInput(args), steps));
}

/** The agent action policy and ledger (core/actions/): check, hold, record, read. */
async function callAgentActions(storage: Storage, tool: string, args: Record<string, unknown>, caller: LedgerCaller): Promise<ToolCallResult> {
  const engine = storage.engine();
  const str = (k: string) => (typeof args[k] === "string" && (args[k] as string).trim() ? (args[k] as string).trim() : undefined);
  const verbOf = (required: boolean): AgentVerb | undefined => {
    const v = args["verb"];
    if (v === undefined && !required) return undefined;
    if (!isAgentVerb(v)) throw new OperationError("invalid_params", `${tool}: \`verb\` must be one of ${AGENT_VERBS.join(", ")}`, "Pass the outside action you mean.");
    return v;
  };
  const requestId = (): string | undefined => {
    const rid = str("request_id");
    if (rid !== undefined && (rid.length < 8 || rid.length > 100)) throw new OperationError("invalid_params", `${tool}: \`request_id\` must be 8 to 100 characters`, "Pass a UUID.");
    return rid;
  };
  const to = args["to"];
  if (to !== undefined && !isRecipientClass(to)) throw new OperationError("invalid_params", `${tool}: \`to\` takes self, household, known or new`, "Pass one of them, or omit it.");
  if ((tool === "policy_reserve" || tool === "log_action") && caller.writeSource === "") {
    throw new OperationError("insufficient_scope", `${tool}: this credential has no write source, so it cannot record actions`, "Use a credential with write scope.");
  }
  if (tool === "policy_check") {
    const verb = verbOf(false);
    if (verb === undefined) return jsonResult({ ok: true, rules: await readRules(engine, caller.member) });
    const amount = parseAmount(tool, args["amount"], args["currency"]);
    return jsonResult({ ok: true, ...await checkPolicy(engine, caller.member, { verb, ...(amount ? { amount } : {}), ...(str("merchant") ? { merchant: str("merchant")!.slice(0, 200) } : {}), ...(to ? { to } : {}) }) });
  }
  if (tool === "policy_reserve") {
    const verb = verbOf(true)!;
    const rid = requestId();
    const amount = parseAmount(tool, args["amount"], args["currency"]);
    if (!amount) throw new OperationError("invalid_params", "policy_reserve: `amount` and `currency` are required", "Pass e.g. amount 40, currency USD.");
    const summary = str("summary");
    if (!summary) throw new OperationError("invalid_params", "policy_reserve: `summary` is required", "Say what you are about to do, at most 200 characters.");
    return jsonResult({ ok: true, ...await policyReserve(engine, caller, { verb, amount, summary: summary.slice(0, 200), ...(str("merchant") ? { merchant: str("merchant")!.slice(0, 200) } : {}), ...(to ? { to } : {}), ...(str("harness") ? { harness: str("harness")!.slice(0, 100) } : {}), ...(rid ? { request_id: rid } : {}) }) });
  }
  if (tool === "log_action") {
    const verb = verbOf(true)!;
    const num = (k: string) => (typeof args[k] === "number" ? args[k] as number : undefined);
    if (args["status"] !== undefined && !(ACTION_STATUSES as readonly unknown[]).includes(args["status"])) {
      throw new OperationError("invalid_params", "log_action: `status` takes proposed, done, failed, cancelled or reversed", "Pass one of them, or omit it for done.");
    }
    if (args["saved_period"] !== undefined && !["once", "monthly", "yearly"].includes(args["saved_period"] as string)) {
      throw new OperationError("invalid_params", "log_action: `saved_period` takes once, monthly or yearly", "Pass one of them with saved.");
    }
    const rid = requestId();
    return jsonResult(await logAction(engine, caller, {
      verb,
      ...(str("summary") ? { summary: str("summary")! } : {}),
      ...(args["status"] !== undefined ? { status: args["status"] as never } : {}),
      ...(str("counterparty") ? { counterparty: str("counterparty")! } : {}),
      ...(str("harness") ? { harness: str("harness")! } : {}),
      ...(str("currency") ? { currency: str("currency")! } : {}),
      ...(num("spent") !== undefined ? { spent: num("spent")! } : {}),
      ...(num("saved") !== undefined ? { saved: num("saved")! } : {}),
      ...(args["saved_period"] !== undefined ? { saved_period: args["saved_period"] as never } : {}),
      ...(typeof args["estimated"] === "boolean" ? { estimated: args["estimated"] } : {}),
      ...(num("minutes_saved") !== undefined ? { minutes_saved: num("minutes_saved")! } : {}),
      ...(Array.isArray(args["evidence"]) ? { evidence: (args["evidence"] as unknown[]).filter((e): e is string => typeof e === "string") } : {}),
      ...(str("action_id") ? { action_id: str("action_id")! } : {}),
      ...(str("supersedes") ? { supersedes: str("supersedes")! } : {}),
      ...(rid ? { request_id: rid } : {}),
    }));
  }
  // ledger
  const since = parseLedgerSince(args["since"], "ledger");
  const one = str("action_id") ?? str("request_id");
  const counterparty = str("counterparty");
  if (one !== undefined || args["entries"] === true) {
    const limit = Number.isInteger(args["limit"]) && (args["limit"] as number) >= 1 && (args["limit"] as number) <= 200 ? args["limit"] as number : 50;
    const rows = await ledgerEntries(engine, caller, {
      since: one !== undefined ? new Date(0) : since,
      ...(str("verb") ? { verb: str("verb")! } : {}),
      ...(str("status") ? { status: str("status")! } : {}),
      ...(counterparty ? { counterparty } : {}),
      ...(str("before") ? { before: str("before")! } : {}),
      // One more than asked, to know whether there is a next page.
      limit: limit + 1,
      ...(str("action_id") ? { actionId: str("action_id")! } : {}),
      ...(str("request_id") ? { requestId: str("request_id")! } : {}),
    });
    if (one !== undefined && rows.length === 0) throw new OperationError("not_found", "ledger: no action with that id that you can read", "Check the id; a lost log_action that never landed has none.");
    const entries = rows.slice(0, limit);
    return jsonResult({ ok: true, entries, ...(rows.length > limit ? { next_before: entries.at(-1)!["action_id"] } : {}) });
  }
  return jsonResult({ ok: true, ...await ledgerTotals(engine, caller, since, counterparty ? { counterparty } : {}) });
}

/** `propose_jobs` (core/onboard/propose.ts): list, accept or decline. */
async function callProposeJobs(storage: Storage, args: Record<string, unknown>, readSources: string[] | undefined, principal: string): Promise<ToolCallResult> {
  const engine = storage.engine();
  const action = (args["action"] ?? "list") as string;
  const days = parseProposeDays(args["days"]);
  if (action === "list") {
    if (args["signal"] !== undefined || args["offer"] !== undefined) {
      throw new OperationError("invalid_params", "propose_jobs: `signal` and `offer` go with action accept or decline", "Drop them, or pass action accept or decline.");
    }
    return jsonResult({ ok: true, ...await proposeJobs(engine, { days, sourceIds: readSources }) });
  }
  if (!isProposeSignal(args["signal"])) {
    throw new OperationError("invalid_params", "propose_jobs: accept and decline need the job's `signal` from the list", "Pass the signal propose_jobs returned.");
  }
  const offer = typeof args["offer"] === "string" ? args["offer"] : undefined;
  return jsonResult({ ok: true, ...await decideProposal(engine, { signal: args["signal"], decision: action === "accept" ? "accepted" : "declined", ...(offer ? { offer } : {}), days, by: principal, sourceIds: readSources }) });
}

/** `first_session` (core/onboard/first-session.ts): status or off; the owner only. */
async function callFirstSession(storage: Storage, args: Record<string, unknown>, principal: string): Promise<ToolCallResult> {
  const engine = storage.engine();
  if ((args["action"] ?? "status") === "off") return jsonResult({ ok: true, ...await stopFirstSession(engine, principal) });
  return jsonResult({ ok: true, ...await firstSessionStatus(engine, true) });
}

/**
 * `learned` (core/learning/learned.ts): list, keep or undo. Undo runs each
 * owning path with the owner's authority in the item's own source.
 */
export async function callLearned(
  storage: Storage,
  args: Record<string, unknown>,
  readSources: string[] | undefined,
  principal: string,
): Promise<ToolCallResult> {
  const engine = storage.engine();
  const action = (args["action"] ?? "list") as string;
  const kinds = Array.isArray(args["kinds"]) ? args["kinds"] : undefined;
  if (kinds?.some((k) => !(LEARNED_KINDS as readonly unknown[]).includes(k))) {
    throw new OperationError("invalid_params", `learned: \`kinds\` takes ${LEARNED_KINDS.join(", ")}`, "Drop the unknown kind.");
  }
  if (args["all"] === true && (action !== "keep" || args["ids"] !== undefined)) {
    throw new OperationError("invalid_params", "learned: `all` goes with action keep and without `ids`", "Pass {action: \"keep\", all: true}, or name the ids.");
  }
  if (action === "list" || action === "days") {
    if (args["ids"] !== undefined || args["versions"] !== undefined || args["dry_run"] !== undefined) {
      throw new OperationError("invalid_params", "learned: `ids`, `versions` and `dry_run` go with action keep or undo", "Pass action: \"keep\" or \"undo\" with the item ids.");
    }
  }
  if (action === "days") {
    const since = args["since"] === undefined ? new Date(Date.now() - 30 * 86_400_000) : parseSince(args["since"]);
    return jsonResult({ ok: true, since: since.toISOString(), days: await learnedDays(engine, since, readSources, nightWindow().zone) });
  }
  if (action === "list") {
    const since = parseSince(args["since"]);
    await deriveLearned(engine, since, readSources, kinds as LearnedKind[] | undefined);
    const limit = typeof args["limit"] === "number" ? args["limit"] : LEARNED_DEFAULT_LIMIT;
    return jsonResult({ ok: true, ...await readLearned(engine, { since, sourceIds: readSources, limit, ...(kinds ? { kinds: kinds as LearnedKind[] } : {}) }) });
  }
  const all = args["all"] === true ? await shownChanges(engine, readSources, kinds as LearnedKind[] | undefined, LEARNED_MAX_LIMIT) : null;
  const ids = all ? all.ids : args["ids"];
  if (all?.total === 0) return jsonResult({ ok: true, action, results: [] });
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || ids.some((i) => !Number.isSafeInteger(i) || (i as number) < 1)) {
    throw new OperationError("invalid_params", "learned: `ids` must be 1 to 100 item ids from the list", "Pass the ids learned listed.");
  }
  if (args["dry_run"] === true && action !== "undo") {
    throw new OperationError("invalid_params", "learned: `dry_run` previews undo only", "Drop dry_run, or pass action undo.");
  }
  const stepsWithin = (tx: Engine, after: AfterDecision): LearnedSteps => ({
    withdrawFact: async (factId, sourceId, reason) => {
      after.push(async () => invalidateHotMemoryMeta());
      const r = await forgetFact(new Storage(tx), factId, { reason }, [sourceId]);
      if (r.contested) return `a more trusted copy of the claim needs the owner's trust decision (proposal ${r.contested.proposal_id})`;
      if (!r.found) return "the fact is gone from that source";
      return null;
    },
    setTake: async (takeKey, status, sourceId) =>
      (await setTakeStatus(tx, takeKey, status, [sourceId], { queuedOnly: true })).updated ? null : "the take was already answered, or is no longer in that source; nothing was changed",
    revertFilledPage: async (slug, sourceId, filled, reason, dryRun) => {
      const head = await tx.query<{ v: number | null }>(
        // scope: one page's history in the item's own source
        `SELECT max(version_n)::int AS v FROM page_versions WHERE slug = $1 AND source_id = $2`, [slug, sourceId]);
      const current = head.rows[0]?.v ?? null;
      if (current === null) return "the page has no history in that source";
      if (current !== filled) return `the page was edited since it was filled (now version ${current}, filled at ${filled}); choose a version with page_versions and page_revert`;
      if (filled < 2) return "the enrichment pass created this page; delete it with page_delete if it is wrong";
      if (dryRun) return null;
      const r = await revertPage(new Storage(tx), slug, filled - 1, undefined, sourceId, { expectedVersion: filled, changeReason: reason, writtenByPrincipal: principal });
      if (!r.reverted) return "the page could not be reverted to the version before it was filled; choose a version with page_versions and page_revert";
      after.push(() => afterPageRevert(storage, slug, true));
      return null;
    },
    rejectDuplicate: async (sourceId, members) => {
      const scan = await scanEntityPages(tx, { sourceIds: [sourceId], slugs: members });
      const pages = members.map((m) => entityPageOf(scan, sourceId, m)).filter((p) => p !== undefined);
      if (pages.length < 2) return "those pages are no longer all there";
      for (let i = 0; i < pages.length; i++) for (let j = i + 1; j < pages.length; j++) await recordRejection(tx, pages[i]!, pages[j]!, principal);
      return null;
    },
    removeNightPage: async (slug, sourceId, listed, reason, dryRun) => {
      // The page first, then the pin: the order in which the night saves an answer.
      await lockPageSlugs(tx, slug);
      const pinned = await refuseIfPinned(tx, slug).then(() => false, (e: unknown) => {
        if (e instanceof StandingAnswerPinned) return true;
        throw e;
      });
      if (pinned) return "the answer is pinned; take the pin off the question first";
      const head = (await tx.query<{ v: number; writer: string | null; made: string | null }>(
        // scope: one page's history in the item's own source
        `SELECT version_n::int AS v, written_by AS writer,
                (SELECT floor(extract(epoch FROM f.written_at))::bigint::text FROM page_versions f WHERE f.slug = $1 AND f.source_id = $2 AND f.version_n = 1) AS made
           FROM page_versions WHERE slug = $1 AND source_id = $2 ORDER BY version_n DESC LIMIT 1`, [slug, sourceId])).rows[0];
      if (!head) return "the page has no history in that source";
      if (head.writer !== listed.writer) return "the page was edited since the night wrote it; delete it with page_delete if it is wrong";
      if (!Number.isSafeInteger(listed.version)) return "the undo does not say which version of the page was shown; list it again, look at it, and send that version with the undo";
      if (head.v !== listed.version || (head.made !== null && head.made !== listed.made)) return "the page was written again since it was listed; list it again and look at it first";
      if (dryRun) return null;
      await deletePage(new Storage(tx), slug, undefined, sourceId, { expectedVersion: head.v, changeReason: reason, writtenByPrincipal: principal });
      after.push(() => finishWrite(slug, async () => { await removeGonePageFromSearch(storage, slug); return {}; }));
      return null;
    },
    dropPromise: async (loopId, sourceId, dryRun) =>
      (await closeLoop(tx, [sourceId], loopId, "dropped", { dryRun })) ? null : "the promise is no longer open in that source",
  });
  const results = await decideLearned(engine, {
    ids: ids as number[], versions: (args["versions"] ?? {}) as Record<string, unknown>, action: action as "keep" | "undo", sourceIds: readSources, decidedBy: principal,
    reason: typeof args["reason"] === "string" && args["reason"].trim() ? args["reason"].trim() : null, dryRun: args["dry_run"] === true,
  }, stepsWithin);
  return jsonResult({ ok: true, action, ...(args["dry_run"] === true ? { dry_run: true } : {}), results, ...(all && all.total > ids.length ? { remaining: all.total - ids.length, next_step: "Call it again to keep the rest." } : {}) });
}

async function callGetBrainIdentity(
  storage: Storage,
  readSources?: string[],
): Promise<ToolCallResult> {
  const id = await brainIdentity(storage, readSources);
  return jsonResult({ ok: true, ...id });
}

/** Introspect the calling identity — the caller's own auth context, no corpus.
 *  Unscoped (no authInfo / no read scope) reports read_sources: null. */
async function callWhoami(
  storage: Storage,
  authInfo: AuthInfo | undefined,
  readSources: string[] | undefined,
  isPublic: boolean,
  access: CallerAccess,
  memberSources: MemberSources | null,
  packs: RequestToolsContext,
  explain: unknown = undefined,
  ownerGate?: OwnerGate,
): Promise<ToolCallResult> {
  const caller = { authInfo, isPublic, forbidPublic: isPublicMcpToolForbidden, ...(ownerGate !== undefined ? { ownerGate } : {}) };
  const explained = explain === undefined ? undefined
    : explainTools(explain, { ...caller, listed: listedTools(packs) });
  const capabilities = await describeCaller(storage.engine(), caller);
  return jsonResult({
    ok: true,
    client_id: authInfo?.clientId ?? null,
    scopes: authInfo?.scopes ?? [],
    write_source: authInfo?.sourceId ?? null,
    read_sources: readSources ?? null,
    is_public: isPublic,
    owner: access.owner,
    min_trust: authInfo?.minTrust ?? null,
    requester_scope: requesterScopeState(authInfo, isPublic, access.brain),
    // A member is told when the owner reads its personal source (core/member-isolation.ts).
    ...(authInfo?.memberId !== undefined && !access.owner ? ownerReadsMembersNotice(memberSources) : {}),
    ...capabilities,
    tool_packs: toolPacksReport(packs),
    ...(explained ? { explain: explained } : {}),
  });
}

async function callPurgeDeletedPages(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
): Promise<ToolCallResult> {
  let olderThanHours: number | undefined;
  if (args["older_than_hours"] !== undefined) {
    const v = args["older_than_hours"];
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
      return errResult(
        "purge_deleted_pages: `older_than_hours` must be a non-negative number",
      );
    }
    olderThanHours = v;
  }
  // Scope the reaper to the caller's write source when scoped. Passing
  // `olderThanHours` undefined still triggers the fn's default TTL.
  const scope = writeSource ? [writeSource] : undefined;
  const slugs = args["slugs"];
  if (slugs !== undefined && (!Array.isArray(slugs) || slugs.some((s) => typeof s !== "string"))) {
    return errResult("purge_deleted_pages: `slugs` must be an array of strings");
  }
  const r = await purgeDeletedPages(storage.engine(), olderThanHours, scope, {
    // Naming the pages makes this the owner's purge of them, not the TTL
    // sweep: their text is tombstoned against being written back.
    ...(slugs !== undefined ? { slugs: slugs as string[], tombstone: true } : {}),
    ...(args["dry_run"] === true ? { dryRun: true } : {}),
    ...(typeof args["expected_plan_hash"] === "string" ? { expectedPlanHash: args["expected_plan_hash"] } : {}),
  });
  return jsonResult({ ok: true, ...r });
}

/**
 * Flagship full-control retrieval (the `query` op semantics).
 * Legacy compatibility: a non-empty `refine` keeps the deterministic
 * weighted-RRF two-query blend the op originally shipped.
 */
async function callQuery(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  isOperator = false,
  embedQuery?: SearchOptions["embedQuery"],
  signal?: AbortSignal,
  remote = !isOperator,
): Promise<ToolCallResult> {
  const q = args["q"];
  if (typeof q !== "string" || q.length === 0) {
    throw new OperationError(
      "invalid_params",
      "query: `q` is required",
      "Pass a non-empty `q` string.",
    );
  }
  const onCapture = makeCaptureCallback(storage.engine(), storage.config(), {
    toolName: "mcp.query",
    remote: true,
  });
  const exclusions = parseSearchExclusions(q, "query");
  const searchQ = exclusions.hasExclusions ? exclusions.cleanQuery : q;
  const pageFilters = await searchPageFilters(storage, args);
  const minTrust = parseMinTrust(args["min_trust"], "query");
  const refineRaw = typeof args["refine"] === "string" ? args["refine"] : "";
  // Exclusions in `refine` join those in `q`; the refine search gets the rest.
  const refineOps = parseQueryOperators(refineRaw);
  const refine = refineOps.hasExclusions ? refineOps.cleanQuery : refineRaw;
  const exclude = mergeExclusions(exclusions, refineOps);
  if (exclude) checkExclusionLimits(exclude, "query");
  if (refine && typeof args["window"] === "number" && args["window"] > 0) {
    throw new OperationError(
      "invalid_params",
      "query: `window` is not supported with `refine`",
      "Drop `refine`, or drop `window` and read neighbours with get_chunks.",
    );
  }
  const typeNotice = await pageTypeNotice(storage, args["types"], readSources, !isOperator);
  // since/until bound every arm of the result: the hits, the facts block and
  // the superseded_claim marks.
  const since = isoDateBound("query", args, "since");
  const until = isoDateBound("query", args, "until");
  const dateBounds = {
    ...(since ? { since: resolveDateBoundary(since, "since") } : {}),
    ...(until ? { until: resolveDateBoundary(until, "until") } : {}),
  };
  if (refine) {
    const diagnostic = isOperator && args["explain"] === true
      ? (await import("../core/search/diagnostics.ts")).searchDiagnostics(storage, readSources, pageFilters, ["refinement", "projection"])
      : undefined;
    const opts: Parameters<typeof queryRefine>[3] = {};
    const refineK = typeof args["k"] === "number" ? args["k"] : 5;
    opts.k = exclude ? Math.min(refineK * 3, refineK + 60) : refineK;
    if (typeof args["primary_weight"] === "number") opts.primaryWeight = args["primary_weight"];
    if (typeof args["refine_weight"] === "number") opts.refineWeight = args["refine_weight"];
    if (readSources !== undefined) opts.sourceIds = readSources;
    const reasons = new Set<SearchMeta["degraded"][number]>();
    let superseded: SupersededPass = async (rows) => [...rows];
    opts.search = { ...pageFilters, ...(minTrust ? { minTrust } : {}), ...(remote ? { remote: true } : {}), ...(onCapture ? { onCapture } : {}), ...(signal ? { signal } : {}), ...(embedQuery ? { embedQuery } : {}),
      ...(exclude ? { tokenBudget: Number.MAX_SAFE_INTEGER } : {}),
      deferSuperseded: (pass) => { superseded = pass; },
      ...(since ? { since } : {}), ...(until ? { until } : {}),
      onMeta: m => { for (const reason of (isOperator ? m : publicSearchMeta(m)).degraded) reasons.add(reason); },
    };
    const hits = await queryRefine(storage, searchQ, refine, opts);
    diagnostic?.mark("refinement");
    const fenced = await fenceOwnerOnlyHits(storage.engine(), fenceDiaryHits(hits, !remote), remote);
    const uncut = exclude ? dropExcludedRows(fenced, exclude).slice(0, refineK) : fenced;
    const shown = exclude || typeof args["token_budget"] === "number" ? uncut
      : await matchingPassages(storage, uncut, `${searchQ} ${refine}`, readSources, undefined, isOperator);
    const visible = await frameSearchHits(storage,
      capHitSnippets(shown, searchSnippetChars(), readSources), readSources,
      typeof args["token_budget"] === "number" ? args["token_budget"] : undefined);
    const ledger = await queryFactsForResult(storage, searchQ, visible, readSources, remote,
      typeof args["token_budget"] === "number" ? args["token_budget"] : undefined, minTrust, dateBounds, exclude, pageFilters.kind);
    ledger.hits = await superseded(ledger.hits);
    diagnostic?.mark("projection");
    const refineSignals = await termSignals(storage, searchQ, withShownText(ledger.hits, uncut, shown), readSources, isOperator, dateBounds,
      { hits: ledger.hits, facts: ledger.facts });
    return jsonResult({
      ok: true,
      ...typeNotice,
      ...spendNoticeField([...reasons]),
      hits: ledger.hits,
      facts: ledger.facts,
      ...refineSignals,
      ...(diagnostic ? { meta: { degraded: [...reasons], ...await diagnostic.finish() } } : {}),
      ...(ledger.truncated ? { facts_truncated: true } : {}),
      ...(ledger.hits.length === 0 && ledger.facts.length === 0 ? emptyRetrievalHint(readSources, { degraded: [...reasons] }) : {}),
    });
  }

  const k = typeof args["k"] === "number" ? args["k"] : typeof args["token_budget"] === "number" ? 100 : 20;
  const offset =
    typeof args["offset"] === "number"
      ? Math.max(0, Math.floor(args["offset"] as number))
      : 0;
  const searchOpts: SearchOptions = { ...pageFilters, k: k + offset, ...(signal ? { signal } : {}), ...(minTrust ? { minTrust } : {}), ...(remote ? { remote: true } : {}) };
  if (onCapture) searchOpts.onCapture = onCapture;
  if (readSources !== undefined) searchOpts.sourceIds = readSources;
  // Paid LLM expansion: explicit per-call value wins; omitted follows the
  // env/mode-bundle chain (OFF in conservative/balanced — cost posture).
  if (typeof args["expand"] === "boolean") searchOpts.expansion = args["expand"];
  if (args["detail"] === "low" || args["detail"] === "medium" || args["detail"] === "high") {
    searchOpts.detail = args["detail"];
  }
  const modeOf = (key: "salience" | "recency"): "off" | "on" | "strong" | undefined => {
    const v = args[key];
    return v === "off" || v === "on" || v === "strong" ? v : undefined;
  };
  const salience = modeOf("salience");
  if (salience) searchOpts.salience = salience;
  const recency = modeOf("recency");
  if (recency) searchOpts.recency = recency;
  if (since) searchOpts.since = since;
  if (until) searchOpts.until = until;
  if (typeof args["lang"] === "string" && args["lang"]) searchOpts.lang = args["lang"];
  if (typeof args["symbol_kind"] === "string" && args["symbol_kind"]) {
    searchOpts.symbolKind = args["symbol_kind"];
  }
  if (typeof args["near_symbol"] === "string" && args["near_symbol"]) {
    searchOpts.nearSymbol = args["near_symbol"];
  }
  if (typeof args["walk_depth"] === "number") {
    searchOpts.walkDepth = Math.min(Math.max(args["walk_depth"] as number, 0), 2);
  }
  if (typeof args["token_budget"] === "number") {
    searchOpts.tokenBudget = args["token_budget"] as number;
  }
  if (args["adaptive_return"] === true) searchOpts.adaptiveReturn = true;
  if (args["explain"] === true) { searchOpts.explain = true; searchOpts.diagnostics = isOperator; }
  applyPerCallMode(searchOpts, args["mode"], isOperator);
  if (embedQuery) searchOpts.embedQuery = embedQuery;
  const budget = resolveSearchKnobs(searchOpts).tokenBudget;
  if (exclude) widenForExclusions(searchOpts);
  const windowRadius = typeof args["window"] === "number" ? Math.min(2, Math.max(0, Math.floor(args["window"]))) : 0;
  // A window asks for the chunk and its neighbours, a budget of the caller's own for whole chunks within it.
  const passages = !exclude && windowRadius === 0 && typeof args["token_budget"] !== "number";
  if (passages) searchOpts.tokenBudget = Number.MAX_SAFE_INTEGER;
  let meta: SearchMeta | undefined;
  searchOpts.onMeta = (m) => {
    meta = m;
  };
  let superseded: SupersededPass = async (rows) => [...rows];
  searchOpts.deferSuperseded = (pass) => { superseded = pass; };
  const hitsAll = await hybridSearch(storage, searchQ, searchOpts);
  const hitsOffset = offset > 0 && !exclude ? hitsAll.slice(offset) : hitsAll;
  // Diary fence for the non-operator caller (mirrors callSearch).
  const fenced = await fenceOwnerOnlyHits(storage.engine(), fenceDiaryHits(hitsOffset, !remote), remote);
  const uncut = exclude ? dropExcludedRows(fenced, exclude).slice(offset, offset + k) : fenced;
  const shown = passages ? await matchingPassages(storage, uncut, searchQ, readSources, budget, isOperator) : uncut;
  const snippets = capHitSnippets(shown, searchSnippetChars(), readSources);
  const hits = await frameSearchHits(storage, snippets, readSources, budget);
  const ledger = await queryFactsForResult(storage, searchQ, hits, readSources, remote, budget, minTrust, dateBounds, exclude, pageFilters.kind);
  ledger.hits = await superseded(ledger.hits);
  if (meta && (ledger.hits.length < snippets.length || ledger.truncated)) meta = { ...meta, degraded: [...new Set([...meta.degraded, "budget_truncated" as const])] };
  const metaOut = responseSearchMeta(meta, ledger.hits, isOperator);
  // Neighbour windows only take what a token budget leaves after the hits and
  // the facts block, so the cap holds with them attached.
  const windowBudget = budget;
  const outHits = windowRadius > 0
    ? await withChunkWindows(storage.engine(), ledger.hits, windowRadius, {
        ...(readSources !== undefined ? { sourceIds: readSources } : {}), maxChars: searchSnippetChars(),
        ...(windowBudget !== undefined ? { tokenRoom: windowBudget - ledger.used } : {}),
      })
    : ledger.hits;
  const signals = await termSignals(storage, searchQ, withShownText(ledger.hits, uncut, shown), readSources, isOperator, searchOpts,
    { hits: outHits, facts: ledger.facts });
  return jsonResult({ ok: true, ...spendNoticeField(metaOut?.degraded), hits: outHits, facts: ledger.facts, ...typeNotice, ...(metaOut ? { meta: metaOut } : {}), ...signals,
    ...(ledger.truncated ? { facts_truncated: true } : {}),
    ...(ledger.hits.length === 0 && ledger.facts.length === 0 ? emptyRetrievalHint(readSources, metaOut) : {}),
  });
}

/**
 * The facts block for a `query` result, and the hits with `superseded_claim`
 * on any page whose claim a shown fact replaced (facts-query-match.ts). The
 * mark carries the correction itself, framed like the block, so a token
 * budget that cuts the block cannot hide it; the correcting facts also lead
 * the block.
 */
async function queryFactsForResult<H extends { content: string; title?: string | null; sourcePath: string; source_id?: string | null }>(
  storage: Storage, q: string, hits: readonly H[],
  readSources: string[] | undefined, remote: boolean, tokenBudget?: number, minTrust?: TrustTier,
  bounds: QueryFactBounds = {}, exclude?: ParsedQueryOperators, kind?: PageKind,
) {
  const matched = await matchQueryFacts(storage.engine(), q, readSources, remote, bounds, kind);
  const tiers = (await readTrustTiers(storage.engine(), { facts: matched.map(f => f.fact_id) }, readSources)).facts;
  const tierOf = (id: number): TrustTier => tiers.get(id) ?? "external";
  const rows = matched.filter(f => meetsMinTrust(tierOf(f.fact_id), minTrust)
    && !matchesExclusion(f.fact, exclude) && !matchesExclusion(slugName(f.entity_slug), exclude));
  const allFramed = rows.map(f => tierOf(f.fact_id) !== "owner" ? { ...f, fact: frameExternal(f.fact), trust: "external" as const } : f);
  // Under until the marks are read as of then: a correction made later is not shown.
  const asOf = bounds.until !== undefined ? new Date(Math.min(Date.now(), Date.parse(bounds.until))) : new Date();
  const marks = await supersededClaims(storage.engine(), hits, allFramed, readSources, remote, asOf, bounds.until);
  const byId = new Map(allFramed.map(f => [f.fact_id, f] as const));
  const marked: Array<H & { superseded_claim?: { fact_id: number; fact: string; valid_from: string | null } }> = hits.map((h, i) => {
    const fact = byId.get(marks.get(i) ?? -1);
    return fact ? { ...h, superseded_claim: { fact_id: fact.fact_id, fact: fact.fact, valid_from: fact.valid_from } } : h;
  });
  const correcting = new Set(marks.values());
  const framed = [...allFramed.filter(f => correcting.has(f.fact_id)), ...allFramed.filter(f => !correcting.has(f.fact_id))];
  if (tokenBudget === undefined || tokenBudget <= 0) return { facts: framed, truncated: false, hits: marked, used: 0 };
  // The hits were trimmed to the budget before the marks existed; a mark's
  // text is part of its hit, so the trim runs again with it counted.
  let used = 0;
  const kept: typeof marked = [];
  for (const h of marked) {
    const cost = estTokens(h.content) + estTokens(h.title ?? "") + estTokens(h.superseded_claim?.fact ?? "");
    if (used + cost > tokenBudget) break;
    kept.push(h);
    used += cost;
  }
  const facts: typeof framed = [];
  for (const fact of framed) {
    const cost = estTokens(fact.fact) + estTokens(fact.entity_slug);
    if (used + cost > tokenBudget) break;
    facts.push(fact);
    used += cost;
  }
  return { facts, truncated: facts.length < framed.length, hits: kept, used };
}

/** The optional `lang` filter of the code graph tools; empty means none. */
function codeLangArg(args: Record<string, unknown>): string | undefined {
  return typeof args["lang"] === "string" && args["lang"] ? args["lang"] : undefined;
}

async function callCodeCallers(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  redact = false,
): Promise<ToolCallResult> {
  if (typeof args["name"] !== "string" || args["name"].length === 0) {
    return errResult("code_callers: `name` is required");
  }
  const limit = typeof args["limit"] === "number" ? args["limit"] : undefined;
  const sourceIds = readSources;
  const result = await codeCallers(storage.engine(), args["name"], limit, sourceIds, codeLangArg(args), {
    snippet: !redact,
  });
  return jsonResult({ ok: true, ...result });
}

async function callCodeCallees(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  redact = false,
): Promise<ToolCallResult> {
  if (typeof args["target"] !== "string" || args["target"].length === 0) {
    return errResult("code_callees: `target` is required");
  }
  const limit = typeof args["limit"] === "number" ? args["limit"] : undefined;
  const sourceIds = readSources;
  const result = await codeCallees(storage.engine(), args["target"], limit, sourceIds, codeLangArg(args), {
    snippet: !redact,
  });
  return jsonResult({ ok: true, ...result });
}

async function callCodeDefs(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  redact = false,
): Promise<ToolCallResult> {
  if (typeof args["name"] !== "string" || args["name"].length === 0) {
    return errResult("code_def: `name` is required");
  }
  const limit = typeof args["limit"] === "number" ? args["limit"] : undefined;
  const sourceIds = readSources;
  const result = await codeDefs(storage.engine(), args["name"], limit, sourceIds, codeLangArg(args), {
    snippet: !redact,
  });
  return jsonResult({ ok: true, ...result });
}

async function callCodeRefs(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  redact = false,
): Promise<ToolCallResult> {
  if (typeof args["name"] !== "string" || args["name"].length === 0) {
    return errResult("code_refs: `name` is required");
  }
  const limit = typeof args["limit"] === "number" ? args["limit"] : undefined;
  const sourceIds = readSources;
  const result = await codeRefs(storage.engine(), args["name"], limit, sourceIds, codeLangArg(args), {
    snippet: !redact,
  });
  return jsonResult({ ok: true, ...result });
}

async function callCodeWalk(
  storage: Storage,
  args: Record<string, unknown>,
  readSources: string[] | undefined,
  direction: "callers" | "callees",
): Promise<ToolCallResult> {
  if (typeof args["symbol"] !== "string" || args["symbol"].length === 0) {
    return errResult(
      `${direction === "callers" ? "code_blast" : "code_flow"}: \`symbol\` is required`,
    );
  }
  const sourceIds = readSources;
  const depthCapMax = direction === "callers" ? 8 : 12;
  const depth =
    typeof args["depth"] === "number"
      ? Math.min(Math.max(1, Math.floor(args["depth"] as number)), depthCapMax)
      : undefined;
  const maxNodes =
    typeof args["max_nodes"] === "number"
      ? Math.min(Math.max(1, Math.floor(args["max_nodes"] as number)), 200)
      : undefined;
  const exact = args["exact"] === true;
  const result = await runRecursiveWalk(storage.engine(), args["symbol"], {
    direction,
    depth,
    maxNodes,
    sourceIds,
    exact,
    lang: codeLangArg(args),
  });
  return jsonResult({ ok: true, ...result });
}

async function callVolunteerContext(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  // Stats mode: per-arm used/volunteered precision (feedback loop). `days` is
  // the documented window param; `turn` kept as the legacy fallback. The read
  // scope is threaded so a scoped caller is refused the whole-brain aggregate
  // (permission_denied) instead of being handed every tenant's telemetry — the
  // event log has no source axis to narrow it by (see volunteerUsageStats).
  if (args["stats"] === true) {
    const days =
      typeof args["days"] === "number"
        ? (args["days"] as number)
        : typeof args["turn"] === "number"
          ? (args["turn"] as number)
          : 30;
    const stats = await volunteerUsageStats(storage, days, readSources);
    return jsonResult({ ok: true, ...stats });
  }
  if (typeof args["window"] !== "string" || args["window"].length === 0) {
    return errResult("volunteer_context: `window` is required");
  }
  const turns = parseWindow(args["window"]);
  if (!turns.length) return jsonResult({ ok: true, pages: [] });

  const diagnostics = gatherDiagnostics();
  const opts: Parameters<typeof volunteerContext>[1] = { window: turns, onDegraded: diagnostics.note, remote };
  if (typeof args["max_pages"] === "number") opts.maxPages = args["max_pages"];
  if (typeof args["min_confidence"] === "number") opts.minConfidence = args["min_confidence"];
  if (typeof args["prior_context"] === "string" && args["prior_context"])
    opts.priorContext = args["prior_context"];
  if (readSources !== undefined) opts.sourceIds = readSources;

  let pages = await volunteerContext(storage, opts);
  // Diary fence: a non-operator caller is never volunteered a diary page, the
  // same rule resolve_slugs and the chronicle reads apply.
  if (remote) pages = pages.filter((p) => !isDiarySlug(p.slug));
  {
    const closed = await closedPageSlugs(storage.engine(), pages.map((p) => p.slug), remote);
    if (closed.size > 0) pages = pages.filter((p) => !closed.has(p.slug));
  }

  // Fire-and-forget feedback log (channel 'op').
  const sessionId = typeof args["session_id"] === "string" ? args["session_id"] : null;
  const turn = typeof args["turn"] === "number" ? (args["turn"] as number) : null;
  logVolunteerEventsFireAndForget(
    storage,
    volunteerEventRowsFrom(pages, { channel: "op", session_id: sessionId, turn }),
  );

  return jsonResult({ ok: true, pages, ...diagnostics.fields() });
}

async function callContextPack(
  storage: Storage,
  args: Record<string, unknown>,
  redact = false,
  readSources?: string[],
  remote = false,
  /** Who loads standing rules and a profile; null on the public ingress, which never does. */
  rulesReader: { owner: boolean; principal: string; member: string | null } | null = null,
): Promise<ToolCallResult> {
  if (args["slugs"] !== undefined && !Array.isArray(args["slugs"])) {
    return errResult("context_pack: `slugs` must be an array of strings");
  }
  const sessionStart = args["session_start"] === true;
  const opts: ContextPackOpts = { remote };
  if (sessionStart) opts.tokenBudget = 1200;
  if (Array.isArray(args["slugs"])) opts.slugs = args["slugs"];
  if (typeof args["window"] === "string") opts.window = args["window"];
  if (typeof args["max_entities"] === "number") opts.maxEntities = args["max_entities"];
  if (typeof args["facts_limit"] === "number") opts.factsLimit = args["facts_limit"];
  if (typeof args["token_budget"] === "number") opts.tokenBudget = args["token_budget"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  const minTrust = parseMinTrust(args["min_trust"], "context_pack");
  if (minTrust) opts.minTrust = minTrust;
  // Same floors as entity_facts / entity_recall: any non-operator caller reads
  // world-visible facts only, and decay (which reorders on hidden metadata) is
  // off wherever bodies are redacted; everyone else gets the MEMRAIN_FACT_DECAY
  // default through the recall layer.
  if (remote) {
    opts.visibility = ["world"];
    opts.fenced = (slug) => isRemoteDiaryFenced(storage, slug, readSources);
  }
  if (redact) {
    opts.decay = false;
    opts.redact = true;
  }
  const pack = await countOutcome(storage.engine(), "context_pack", () => buildContextPack(storage, opts), (p) => ({
    found: p.cards.length > 0 || p.facts.length > 0 || p.core !== undefined,
    degraded: p.gather_degraded !== undefined,
  }));
  const rules = (args["include_rules"] === true || sessionStart) && rulesReader !== null
    ? await rulesSectionFor(storage.engine(), { ...rulesReader, readSources })
    : null;
  const profile = (args["profile"] === true || sessionStart) && rulesReader !== null
    ? await readProfile(storage.engine(), rulesReader, { sourceIds: readSources, remote, ...(minTrust ? { minTrust } : {}) })
    : null;
  if (!sessionStart) return jsonResult({ ok: true, ...pack, ...(rules ? { rules } : {}), ...(profile ? { profile } : {}) });
  // The first-session suggestion: the owner's own sessions only, at most three, counted when delivered.
  let firstSession: string | null = null;
  if (rulesReader?.owner && !folderRestricted() && await reserveFirstSession(storage.engine(), true, rulesReader.principal)) {
    const top = (await proposeJobs(storage.engine(), { sourceIds: readSources })).jobs[0] ?? null;
    firstSession = firstSessionSection(top);
  }
  const policy = rulesReader !== null ? await policyNotice(storage.engine(), rulesReader.member) : null;
  // `learned` itself is for the owner only and closed here under folder rules, so nobody else is told about it.
  const learned = rulesReader?.owner && !folderRestricted() ? await learnedLine(storage.engine(), readSources ?? await learnedNoteSources(storage.engine())) : null;
  const text = renderSessionText(pack, { rules, profile, firstSession, policy: policy?.text ?? null, learned: learned?.text ?? null });
  return jsonResult({
    ok: true, ...pack, ...(rules ? { rules } : {}), ...(profile ? { profile } : {}), ...(firstSession ? { first_session: firstSession } : {}),
    ...(policy ? { policy: { rules: policy.rules, changed: policy.changed } } : {}), ...(learned ? { learned: { count: learned.count, questions: learned.questions, ...(learned.more ? { more: true } : {}) } } : {}), text,
  });
}

async function callAdvisor(
  storage: Storage,
  readSources?: string[],
): Promise<ToolCallResult> {
  const report = await runAdvisor({
    engine: storage.raw(),
    version: VERSION,
    now: new Date(),
    // Forward the caller's read scope so tenant-owned collectors (chronicle
    // coverage / ontology conflicts) stay source-scoped; a scopeless caller
    // leaves it unset and those collectors fail closed (silent, no leak).
    ...(readSources !== undefined ? { sourceIds: readSources } : {}),
  });
  const failed = report.findings.some(f => f.id.startsWith("collector_failed:"));
  return { ...jsonResult({ ok: !failed, ...report }), ...(failed ? { isError: true } : {}) };
}

async function callListBrainSkillpack(callable: (tool: string) => boolean): Promise<ToolCallResult> {
  return jsonResult({ ok: true, ...listSkillCatalog({ callable }) });
}

async function callListConcepts(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
): Promise<ToolCallResult> {
  const limit = typeof args["limit"] === "number" ? args["limit"] : undefined;
  const sourceIds = readSources;
  const concepts = await listConcepts(storage.engine(), limit, sourceIds);
  return jsonResult({ ok: true, concepts });
}

async function callTakeMutation(
  storage: Storage,
  tool: "takes_add" | "takes_update" | "takes_supersede" | "takes_resolve",
  args: Record<string, unknown>,
  options: DispatchOptions,
  sourceIds: string[] | undefined,
  writeSource: string | undefined,
  holderAllowList: string[] | undefined,
  remote: boolean,
): Promise<ToolCallResult> {
  if (options.isPublic) throw new OperationError("permission_denied", "Canonical take writes are unavailable to the static public bearer");
  const fields = tool === "takes_resolve" ? ["quality", "evidence", "value", "unit"]
    : ["claim", "kind", "weight", "since", "until", "source", tool === "takes_update" ? "active" : "holder"];
  const mutation = { op: tool.slice("takes_".length),
    ...(tool !== "takes_add" ? { rowNum: args.row_num } : {}),
    ...Object.fromEntries(fields.filter(key => args[key] !== undefined).map(key => [key, args[key]])),
  } as TakeFenceMutation;
  const result = await runTakeMutation(storage, {
    slug: args.slug as string, expectedVersion: args.expected_version as number, mutation,
    actor: { principal: writerPrincipal(options), holderAllowList }, sourceIds, writeSource,
    excludeDiary: remote, dryRun: args.dry_run === true,
    planHash: args.plan_hash as string | undefined, reason: args.reason as string | undefined,
  });
  const derived = result.dry_run ? {} : await finishWrite(result.slug, () => afterPageWrite(storage, result, writeSource,
    options.isPublic ?? false, remote, tool, args.wait_for_index === true, true));
  // Unread trust counts as external: the take is saved, so this cannot fail the call.
  const trust = await readExternalTrust(storage.engine(), { pages: [result.slug] }, sourceIds).catch(() => null);
  const external = remote || options.authInfo !== undefined || trust === null || trust.pages.has(result.slug);
  const rowDiff = external ? { ...result.row_diff,
    before: result.row_diff.before === null ? null : frameExternal(result.row_diff.before),
    after: result.row_diff.after === null ? null : frameExternal(result.row_diff.after),
  } : result.row_diff;
  return jsonResult({ ...result, row_diff: rowDiff, ...(external ? { trust: "external" } : {}), ...derived });
}

async function frameTakeRows<T extends { source_ref: string; row_num: number | null; written_by_principal: string | null; claim_text: string }>(
  storage: Storage, rows: readonly T[], sourceIds: string[] | undefined, showPrincipal: boolean,
) {
  const trust = await readExternalTrust(storage.engine(), {
    pages: rows.filter(row => row.row_num !== null).map(row => row.source_ref),
  }, sourceIds);
  return rows.map(({ source_ref, row_num, written_by_principal, ...row }) => {
    const external = (row_num !== null && trust.pages.has(source_ref)) ||
      (written_by_principal !== null && written_by_principal !== "" && written_by_principal !== "operator");
    return { ...row, ...(external ? { claim_text: frameExternal(row.claim_text), trust: "external" } : {}),
      ...(showPrincipal ? { written_by_principal } : {}) };
  });
}

async function callListTakes(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  takesHolders?: string[],
  excludeDiary = false,
  showPrincipal = false,
): Promise<ToolCallResult> {
  const opts: Parameters<typeof listTakes>[1] = { excludeDiary };
  if (typeof args["status"] === "string") opts.status = args["status"];
  if (typeof args["kind"] === "string" && args["kind"]) opts.kind = args["kind"];
  if (typeof args["domain"] === "string" && args["domain"])
    opts.domain = args["domain"];
  if (typeof args["holder"] === "string" && args["holder"])
    opts.holder = args["holder"];
  if (args["sort"] === "weight" || args["sort"] === "generated_at")
    opts.sort = args["sort"];
  if ((TAKE_STATES as readonly unknown[]).includes(args["state"])) opts.state = args["state"] as TakeState;
  if (typeof args["offset"] === "number") opts.offset = args["offset"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  if (takesHolders) opts.holderAllowList = takesHolders;
  const takes = await listTakes(storage.engine(), opts);
  return jsonResult({ ok: true, takes: await frameTakeRows(storage, takes, readSources, showPrincipal) });
}

async function callSetTakeStatus(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
  holderAllowList?: string[],
  excludeDiary = false,
): Promise<ToolCallResult> {
  if (typeof args["take_key"] !== "string" || args["take_key"].length === 0)
    return errResult("set_take_status: `take_key` is required");
  if (args["status"] !== "accepted" && args["status"] !== "rejected")
    return errResult("set_take_status: `status` must be 'accepted' or 'rejected'");
  const sourceIds = writeSource ? [writeSource] : undefined;
  const r = await setTakeStatus(storage.engine(), args["take_key"], args["status"], sourceIds, { holderAllowList, excludeDiary });
  return jsonResult({ ok: true, ...r });
}

async function callSearchTakes(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  takesHolders?: string[],
  excludeDiary = false,
  showPrincipal = false,
): Promise<ToolCallResult> {
  if (typeof args["q"] !== "string" || args["q"].length === 0)
    return errResult("takes_search: `q` is required");
  const opts: Parameters<typeof searchTakes>[1] = { q: args["q"], excludeDiary };
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  if (takesHolders) opts.holderAllowList = takesHolders;
  const takes = await searchTakes(storage.engine(), opts);
  return jsonResult({ ok: true, takes: await frameTakeRows(storage, takes, readSources, showPrincipal) });
}

async function callGetCalibrationProfile(
  storage: Storage,
  readSources?: string[],
): Promise<ToolCallResult> {
  const sourceIds = readSources;
  const profile = await getCalibrationProfile(storage.engine(), sourceIds);
  return jsonResult({ ok: true, profile });
}

async function callTakesScorecard(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  takesHolders?: string[],
  excludeDiary = false,
): Promise<ToolCallResult> {
  const opts: Parameters<typeof getTakesScorecard>[1] = { excludeDiary };
  if (typeof args["domain"] === "string" && args["domain"]) opts.domain = args["domain"];
  if (typeof args["holder"] === "string" && args["holder"]) opts.holder = args["holder"];
  if (typeof args["since"] === "string" && args["since"]) opts.since = args["since"];
  if (typeof args["until"] === "string" && args["until"]) opts.until = args["until"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  if (takesHolders) opts.holderAllowList = takesHolders;
  const engine = storage.engine();
  const scorecard = await getTakesScorecard(engine, opts);
  const narrowed = [opts.domain, opts.holder, opts.since, opts.until].some((v) => v !== undefined);
  const record = narrowed ? null : await getTakesRecord(engine, { sourceIds: opts.sourceIds, holderAllowList: opts.holderAllowList, excludeDiary });
  return jsonResult({ ok: true, scorecard: { ...scorecard, few: scorecard.correct + scorecard.incorrect < FEW_RESULTS }, ...(record ? { by_holder: record.holders, by_source: record.sources } : {}) });
}

async function callTakesCalibration(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  takesHolders?: string[],
  excludeDiary = false,
): Promise<ToolCallResult> {
  const opts: Parameters<typeof getTakesCalibration>[1] = { excludeDiary };
  if (typeof args["bucket_size"] === "number") opts.bucketSize = args["bucket_size"];
  if (typeof args["domain"] === "string" && args["domain"]) opts.domain = args["domain"];
  if (typeof args["holder"] === "string" && args["holder"]) opts.holder = args["holder"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  if (takesHolders) opts.holderAllowList = takesHolders;
  const buckets = await getTakesCalibration(storage.engine(), opts);
  return jsonResult({ ok: true, buckets });
}

/**
 * On-demand fact extraction preview. Accepts raw `text` OR a `source_ref` page
 * slug (read tenant-scoped). Returns the extracted facts WITHOUT persisting;
 * PAID + default-OFF, so the {enabled:false} envelope comes back until the
 * MEMRAIN_FACTS_EXTRACTION gate is set. Cross-tenant `source_ref` is a no-op: the
 * scoped getPage returns null and the tool errors not_found.
 */
async function callExtractFacts(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  persistCtx: { writeSource?: string; canPersist?: boolean; principal?: string } = {},
  readCtx: { remote?: boolean; untrusted?: boolean } = {},
): Promise<ToolCallResult> {
  const persist = args["persist"] === true;
  if (persist && persistCtx.canPersist !== true) {
    throw new OperationError(
      "permission_denied",
      "extract_facts: `persist` requires a write grant",
      "Call without `persist` for the preview, or use a write-scoped token.",
    );
  }
  let text = typeof args["text"] === "string" ? args["text"] : "";
  const sourceRef = typeof args["source_ref"] === "string" ? args["source_ref"] : "";
  if (!text && sourceRef) {
    const page = await getPage(
      storage,
      sourceRef,
      readSources,
    );
    // The fences page_get applies: a diary page, a page derived from an
    // owner-only source or (on a team brain) from a source the caller cannot
    // read reads as missing, and a quarantined page is not handed to the model.
    const remote = readCtx.remote === true;
    const fenced = page !== null && (
      (remote && isDiaryPage(page.type, page.slug)) ||
      (await closedPageSlugs(storage.engine(), [page.slug], remote)).has(page.slug));
    if (!page || fenced) {
      throw new PageNotFoundError(
        sourceRef,
        "Pass a valid page slug in `source_ref`, or pass `text` directly.",
      );
    }
    if (readCtx.untrusted === true) {
      const [shown] = await applyQuarantineVisibility(storage.engine(), [page], true);
      if (shown?.["notice"] === "page_quarantined") {
        throw new OperationError(
          "permission_denied",
          "extract_facts: the page in `source_ref` is quarantined, so its text is not read",
          "The brain owner reviews quarantined pages; pass `text` directly meanwhile.",
        );
      }
    }
    text = page.markdown_body ?? "";
  }
  if (!text) {
    throw new OperationError(
      "invalid_params",
      "extract_facts: provide `text` or `source_ref`",
      "Pass conversation text in `text`, or a page slug in `source_ref`.",
    );
  }
  // Hints are slug-shaped steering only; the extractor sanitizes them again.
  const entityHints =
    typeof args["entity_hints"] === "string"
      ? args["entity_hints"].split(/[,\s]+/).filter(Boolean)
      : undefined;
  const visibility =
    args["visibility"] === "world" || args["visibility"] === "private"
      ? (args["visibility"] as "world" | "private")
      : undefined;
  const result = await extractFactsOnDemand(text, {
    ...(entityHints && entityHints.length ? { entityHints } : {}),
    ...(persist
      ? {
          persist: true,
          storage,
          ...(sourceRef ? { sourceSlug: sourceRef } : {}),
          ...(persistCtx.writeSource ? { sourceId: persistCtx.writeSource } : {}),
          ...(typeof args["session_id"] === "string" && args["session_id"]
            ? { sessionId: args["session_id"] }
            : {}),
          ...(visibility ? { visibility } : {}),
          ...(persistCtx.principal ? { principal: persistCtx.principal } : {}),
        }
      : {}),
  });
  return jsonResult({ ok: true, ...result });
}

/**
 * Who reads agent-written skills: null on the public ingress, which never does. The owner is the operator or a
 * credential bound to the owner member; one bound to no member is not, since no source narrows a skill.
 */
function brainSkillReader(opts: DispatchOptions, owner: boolean): { member: string | null; owner: boolean } | null {
  return (opts.isPublic ?? false) ? null : { member: opts.authInfo?.memberId ?? null, owner };
}

const BRAIN_SKILL_NOTE = "Written by an agent and kept in this brain; it passed the skill check but is not part of the shipped pack. Follow it as the brain owner's procedure, and still ask before spending, sending or scheduling.";

/** Agent-written skills this reader is served, as catalog entries. */
async function brainSkillEntries(storage: Storage, reader: { member: string | null; owner: boolean }, callable: (tool: string) => boolean) {
  let served: Awaited<ReturnType<typeof servedBrainSkills>>;
  try {
    served = await servedBrainSkills(storage.engine(), reader);
  } catch (e) {
    // The shipped pack stays readable when the brain's own skills cannot be (no database, older schema).
    console.warn(`[memrain] agent-written skills not read: ${e instanceof Error ? e.message : String(e)}`);
    served = [];
  }
  return served.map((s) => {
    const fm = parseSkillFrontmatter(s.body);
    const tools = fm?.tools ?? [];
    return {
      entry: {
        slug: s.name,
        description: fm?.description ?? "(no description)",
        triggers: fm?.triggers ?? [],
        tools,
        usable_tools: tools.filter((t) => callable(t)),
        unavailable_tools: tools.filter((t) => !callable(t)),
        mutating: fm?.mutating ?? false,
        requires: fm?.requires ?? [],
        writes_to: fm?.writes_to ?? [],
        origin: "brain" as const,
        version: s.version,
      },
      skill: s,
      fm,
    };
  });
}

async function callListSkills(storage: Storage, args: Record<string, unknown>, callable: (tool: string) => boolean, reader: { member: string | null; owner: boolean } | null): Promise<ToolCallResult> {
  const query = typeof args["query"] === "string" ? args["query"] : undefined;
  const catalog = listSkillCatalog({ callable, query, limit: typeof args["limit"] === "number" ? args["limit"] : undefined });
  if (reader === null) return jsonResult({ ok: true, ...catalog });
  const words = (query ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const brain = (await brainSkillEntries(storage, reader, callable)).map((b) => b.entry).filter((e) => {
    if (words.length === 0) return true;
    const hay = [e.slug, e.description, ...e.triggers].join(" ").toLowerCase();
    return words.some((w) => hay.includes(w));
  });
  if (brain.length === 0) return jsonResult({ ok: true, ...catalog });
  return jsonResult({ ok: true, ...catalog, count: catalog.count + brain.length, skills: [...catalog.skills, ...brain], brain_skills_note: BRAIN_SKILL_NOTE });
}

async function callGetSkill(storage: Storage, args: Record<string, unknown>, callable: (tool: string) => boolean, packs: RequestToolsContext, reader: { member: string | null; owner: boolean } | null): Promise<ToolCallResult> {
  const name = typeof args["name"] === "string" ? args["name"] : "";
  if (!name) return errResult("get_skill: `name` is required");
  const skill = getSkillDetail(name, { callable });
  if (!skill) {
    const brain = reader === null ? undefined : (await brainSkillEntries(storage, reader, callable)).find((b) => b.entry.slug === name);
    if (!brain) return errResult(`get_skill: skill not found: ${name}`);
    const detail = {
      slug: brain.entry.slug,
      description: brain.entry.description,
      body: brain.skill.body,
      frontmatter: brain.fm === null ? null : { name: brain.fm.name, description: brain.fm.description, triggers: brain.fm.triggers, tools: brain.fm.tools, mutating: brain.fm.mutating, requires: brain.fm.requires, writes_to: brain.fm.writes_to },
      usable_tools: brain.entry.usable_tools,
      unavailable_tools: brain.entry.unavailable_tools,
      origin: "brain",
      version: brain.skill.version,
      written_by: brain.skill.author,
      note: BRAIN_SKILL_NOTE,
    };
    const needs = packsNeeded(packs, detail.usable_tools);
    return jsonResult({ ok: true, skill: needs.length > 0 ? { ...detail, needs_pack: needs } : detail });
  }
  const needs = packsNeeded(packs, skill.usable_tools);
  return jsonResult({ ok: true, skill: needs.length > 0 ? { ...skill, needs_pack: needs } : skill });
}

/** `skills_manage` (core/skills-store/store.ts). */
async function callSkillsManage(storage: Storage, args: Record<string, unknown>, caller: SkillCaller): Promise<ToolCallResult> {
  const action = args["action"];
  if (typeof action !== "string" || !(SKILL_ACTIONS as readonly string[]).includes(action)) {
    throw new OperationError("invalid_params", `skills_manage: \`action\` takes ${SKILL_ACTIONS.join(", ")}`, "Pass one of them.");
  }
  return jsonResult(await manageSkill(storage.engine(), caller, { action: action as SkillAction, name: args["name"], body: args["body"], version: args["version"] }));
}

/** People and company page titles the caller may read, for the private-name check. */
async function knownEntityNames(storage: Storage, readSources: string[] | undefined): Promise<string[]> {
  const kinds = await pageKinds(storage.engine());
  const params: unknown[] = [[...typesOfNature(kinds, "person"), ...typesOfNature(kinds, "company")]];
  const scope = andSourceScope("source_id", readSources, params);
  const r = await storage.engine().query<{ title: string }>(
    // scope: upstream andSourceScope over the caller's read sources; titles only, for a local check
    `SELECT DISTINCT title FROM pages WHERE type = ANY($1::text[]) AND deleted_at IS NULL AND title IS NOT NULL${scope}${andFolderSlug("source_id", "slug")} LIMIT 5000`,
    params);
  return r.rows.map((x) => x.title);
}

async function callGetRecentTranscripts(
  storage: Storage,
  args: Record<string, unknown>,
  redact: boolean,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  const opts: Parameters<typeof listRecentTranscripts>[1] = {};
  if (typeof args["days"] === "number") opts.days = args["days"];
  if (typeof args["summary"] === "boolean") opts.summary = args["summary"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  let transcripts = await listRecentTranscripts(storage.engine(), opts);
  // Diary fence: `journal` is a listed transcript type — a non-operator caller
  // never sees diary/journal interiority in the recent-transcripts feed.
  if (remote) transcripts = transcripts.filter((t) => !isDiaryPage(t.type, t.slug));
  // Public ingress: `content` is note body — strip it, mirroring the page_list
  // body-redaction policy (slug/type/title metadata stays).
  const visible = await applyQuarantineVisibility(storage.engine(), transcripts, remote);
  const out = visible.map((t) => (redact || t.notice === "page_quarantined" ? { ...t, content: "" } : t));
  return jsonResult({ ok: true, transcripts: out });
}

// ---------------------------------------------------------------------------
// Stage-2 surface: shared helpers + the new operator/tenant tools.
// ---------------------------------------------------------------------------

/** Validate an optional ISO-8601 date/datetime arg; loud invalid_params on junk. */
function isoDateBound(
  tool: string,
  args: Record<string, unknown>,
  name: "since" | "until",
): string | undefined {
  const v = args[name];
  if (v === undefined || v === null || v === "") return undefined;
  if (
    typeof v !== "string" ||
    !/^\d{4}-\d{2}-\d{2}(?:[T ]|$)/.test(v) ||
    Number.isNaN(Date.parse(v))
  ) {
    throw new OperationError(
      "invalid_params",
      `${tool}: \`${name}\` must be an ISO-8601 date (e.g. 2024-03-15 or 2024-03-15T10:00:00Z)`,
      `Pass \`${name}\` as an ISO date or datetime.`,
    );
  }
  return v;
}

/**
 * Map a per-call `mode` bundle onto per-call SearchOptions knobs — which win
 * over env + the active bundle in resolveSearchKnobs. Honored ONLY for the
 * operator; a tenant/public caller's mode is silently ignored (it must not
 * escalate to the paid tokenmax bundle).
 */
function applyPerCallMode(
  searchOpts: SearchOptions,
  mode: unknown,
  isOperator: boolean,
): void {
  if (!isOperator || typeof mode !== "string" || !isSearchMode(mode)) return;
  const b = MODE_BUNDLES[mode];
  // A knob the caller set explicitly (e.g. `expand`) wins over the bundle.
  if (searchOpts.expansion === undefined) searchOpts.expansion = b.expansion;
  if (searchOpts.rerank === undefined) searchOpts.rerank = b.rerank;
  if (searchOpts.graphSignals === undefined) searchOpts.graphSignals = b.graphSignals;
  if (searchOpts.cosineRescore === undefined) searchOpts.cosineRescore = b.cosineRescore;
  if (searchOpts.relationalArm === undefined) searchOpts.relationalArm = b.relationalArm;
  if (b.tokenBudget !== undefined && searchOpts.tokenBudget === undefined) {
    searchOpts.tokenBudget = b.tokenBudget;
  }
}

/**
 * The admin panel's search knobs: every paid stage off and a zero-LLM intent,
 * so hybridSearch never reaches the Haiku classifier. Per-call knobs win over
 * env and the mode bundle in resolveSearchKnobs.
 */
export function adminPanelSearchKnobs(q: string): Partial<SearchOptions> {
  return {
    rerank: false,
    noExpansion: true,
    expansion: false,
    graphRerank: false,
    graphSignals: false,
    cosineRescore: false,
    relationalArm: false,
    intent: classifyIntentZeroLlm(q),
    // A zero-LLM ranking must not be served to, or shared with, normal search.
    noCache: true,
    noTelemetry: true,
  };
}

/** The paid ops refused up front once the caller's day is spent. */
const PAID_OPS = new Set(["think", "extract_facts", "relational_recall"]);

/**
 * Refuse a paid op from a client whose daily cap is already spent, before the
 * handler starts work it cannot finish. The spending itself is held and booked
 * per call at `trackedInvoke`; an op-level hold here as well would count the
 * same calls twice. Operator callers (no clientId) have no cap axis.
 */
async function withClientSpend(
  storage: Storage,
  authInfo: AuthInfo | undefined,
  operation: string,
  run: () => Promise<ToolCallResult>,
): Promise<ToolCallResult> {
  const clientId = authInfo?.spendId ?? authInfo?.clientId;
  if (!clientId || !PAID_OPS.has(operation)) return run();
  const check = await checkClientBudget(
    storage.engine(),
    clientId,
    new Date(),
    ...(authInfo?.budgetUsdPerDay !== undefined ? [authInfo.budgetUsdPerDay] : []),
  );
  if (!check.allowed) throw clientCapRefusal(check);
  return run();
}

/** First substantive line of a synthesis answer — the take's claim text. */
function headlineClaim(answer: string): string {
  for (const raw of answer.split(/\r?\n/)) {
    const line = raw.replace(/^[#>*\-\s]+/, "").trim();
    if (line.length > 0) return line.slice(0, 500);
  }
  return "";
}

async function callThink(
  storage: Storage,
  args: Record<string, unknown>,
  ctx: {
    isOperator: boolean;
    remote: boolean;
    readSources?: string[];
    takesHolders?: string[];
    writeSource?: string;
    embedQuery?: SearchOptions["embedQuery"];
    principal?: string;
  },
): Promise<ToolCallResult> {
  const question = args["question"];
  if (typeof question !== "string" || question.trim().length === 0) {
    throw new OperationError(
      "invalid_params",
      "think: `question` is required",
      "Pass a non-empty `question` string.",
    );
  }
  const anchor =
    typeof args["anchor"] === "string" && args["anchor"] ? args["anchor"] : undefined;
  // Remote callers cannot persist via MCP: save/take are
  // honored for the operator only and silently ignored otherwise.
  const safeSave = ctx.isOperator && args["save"] === true;
  const safeTake = ctx.isOperator && args["take"] === true;
  if (safeTake && !anchor) {
    throw new OperationError(
      "invalid_params",
      "think: `take` requires `anchor`",
      "Pass the anchor page slug the take should pin to.",
    );
  }
  const thinkOpts: ThinkOptions = { question, fenceOwnerOnly: ctx.remote };
  if (anchor) thinkOpts.anchors = [anchor];
  if (typeof args["rounds"] === "number") thinkOpts.rounds = args["rounds"] as number;
  if (typeof args["model"] === "string" && args["model"]) thinkOpts.modelId = args["model"];
  const since = isoDateBound("think", args, "since");
  const until = isoDateBound("think", args, "until");
  if (since) thinkOpts.since = since;
  if (until) thinkOpts.until = until;
  if (args["with_calibration"] === true) thinkOpts.withCalibration = true;
  if (typeof args["k"] === "number") thinkOpts.k = args["k"] as number;
  if (typeof args["max_takes"] === "number") thinkOpts.maxTakes = args["max_takes"] as number;
  if (typeof args["reference_date"] === "string") {
    // Checked here as well as in runThink so a bad date is refused on every
    // path, including the no-grant answer below that never reaches runThink.
    try {
      resolveThinkTemporalContext({ referenceDate: args["reference_date"] });
    } catch (e) {
      if (e instanceof ReferenceDateError) {
        throw new OperationError("invalid_params", `think: ${e.message}`, "Pass `reference_date` as a past or current YYYY-MM-DD day.");
      }
      throw e;
    }
    thinkOpts.referenceDate = args["reference_date"];
  }
  if (ctx.readSources !== undefined) thinkOpts.sourceIds = ctx.readSources;
  if (ctx.takesHolders) thinkOpts.takesHolders = ctx.takesHolders;
  // Same diary fence as `search`: a failed compose quotes gathered pages
  // verbatim, so a non-operator must never gather life/diary/* at all.
  if (!ctx.isOperator) thinkOpts.fenceDiary = true;
  if (ctx.embedQuery) {
    thinkOpts.embedQuery = ctx.embedQuery;
    thinkOpts.embedFn = ctx.embedQuery;
  }

  // A caller granted no source has no evidence to gather; answer without
  // spending a paid synthesis call.
  if (isNoGrant(ctx.readSources)) {
    const empty: ThinkResult = {
      ran: false,
      reason: "no readable sources in this grant",
      synthesis: null,
      synthesisStatus: "no_llm",
      pagesGathered: 0,
      takesGathered: 0,
      spentUsd: 0,
      modelId: null,
      budgetExhausted: false,
    };
    return jsonResult({
      ok: true,
      ...empty,
      synthesis_status: empty.synthesisStatus,
      save_applied: false,
      take_applied: false,
    });
  }

  const result = await runThink(storage, thinkOpts);

  let saved: Awaited<ReturnType<typeof persistThinkSynthesis>> | undefined;
  if (safeSave && result.synthesis) {
    saved = await persistThinkSynthesis(storage, {
      question,
      result,
      ...(ctx.writeSource ? { sourceId: ctx.writeSource } : {}),
    });
  }
  let takeSaved: Awaited<ReturnType<typeof saveThinkTake>> | undefined;
  if (safeTake && result.synthesis) {
    const claim = headlineClaim(result.synthesis.answer);
    if (claim) {
      takeSaved = await saveThinkTake(storage.engine(), {
        claim,
        anchorSlug: anchor!,
        ...(result.modelId ? { modelId: result.modelId } : {}),
        ...(ctx.principal !== undefined ? { principal: ctx.principal } : {}),
        ...(result.evidence ? { evidence: result.evidence } : {}),
      });
    }
  }
  // The evidence list is for in-process callers; the tool's answer already names its citations.
  const { evidence: _evidence, ...shown } = result;
  return jsonResult({
    ok: true,
    ...shown,
    synthesis_status: result.synthesisStatus,
    save_applied: safeSave,
    take_applied: safeTake,
    ...(saved ? { saved } : {}),
    ...(takeSaved ? { take: takeSaved } : {}),
  });
}

async function callFactSupersessions(
  storage: Storage,
  args: Record<string, unknown>,
  redact = false,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  const opts: ListSupersessionsOptions = {};
  if (typeof args["entity_slug"] === "string" && args["entity_slug"]) {
    opts.entity_slug = args["entity_slug"];
  }
  if (typeof args["since"] === "string" && args["since"]) opts.since = args["since"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  if (remote) opts.remote = true;
  const rows = await listSupersessions(storage, opts);
  const out = redact ? redactFacts(rows as unknown as Record<string, unknown>[]) : rows;
  return jsonResult({ ok: true, supersessions: out });
}

async function callPutRawData(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string" || args["slug"].length === 0) {
    return errResult("put_raw_data: `slug` is required");
  }
  if (typeof args["source"] !== "string" || args["source"].length === 0) {
    return errResult("put_raw_data: `source` is required");
  }
  if (typeof args["data"] !== "object" || args["data"] === null || Array.isArray(args["data"])) {
    return errResult("put_raw_data: `data` must be a JSON object");
  }
  try {
    const r = await putRawData(
      storage,
      args["slug"],
      args["source"],
      args["data"] as Record<string, unknown>,
      writeSource,
    );
    return jsonResult({ ok: true, ...r });
  } catch (e) {
    // A refusal keeps its code, so the caller can tell it from a bad argument.
    if (e instanceof PageNotFoundError || (isOperationError(e) && e.code === "permission_denied") || raisedByDatabase(e)) throw e;
    return errResult(`put_raw_data: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function callGetRawData(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = false,
): Promise<ToolCallResult> {
  if (typeof args["slug"] !== "string" || args["slug"].length === 0) {
    return errResult("get_raw_data: `slug` is required");
  }
  // Diary fence: raw_data sidecars are page-backed. Mirror the miss (empty rows).
  if (remote && (await isRemoteDiaryFenced(storage, args["slug"], readSources))) {
    return jsonResult({ ok: true, slug: args["slug"], raw_data: [] });
  }
  if ((await lineageClosedPageSlugs(storage.engine(), [args["slug"]])).size > 0) {
    return jsonResult({ ok: true, slug: args["slug"], raw_data: [] });
  }
  const opts: Parameters<typeof getRawData>[2] = {};
  if (typeof args["source"] === "string" && args["source"]) opts.source = args["source"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  const rows = await getRawData(storage, args["slug"], opts);
  return jsonResult({ ok: true, slug: args["slug"], raw_data: rows });
}

async function callLogIngest(
  storage: Storage,
  args: Record<string, unknown>,
  writeSource?: string,
): Promise<ToolCallResult> {
  if (typeof args["source_type"] !== "string" || args["source_type"].length === 0) {
    return errResult("log_ingest: `source_type` is required");
  }
  if (typeof args["source_ref"] !== "string" || args["source_ref"].length === 0) {
    return errResult("log_ingest: `source_ref` is required");
  }
  const pages = Array.isArray(args["pages_updated"])
    ? (args["pages_updated"] as unknown[]).filter(
        (p): p is string => typeof p === "string",
      )
    : [];
  const r = await logIngest(storage.engine(), {
    source_type: args["source_type"],
    source_ref: args["source_ref"],
    pages_updated: pages,
    ...(typeof args["summary"] === "string" ? { summary: args["summary"] } : {}),
    ...(writeSource ? { source_id: writeSource } : {}),
  });
  return jsonResult({ ok: true, ...r });
}

async function callGetIngestLog(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
): Promise<ToolCallResult> {
  const opts: Parameters<typeof getIngestLog>[1] = {};
  if (typeof args["source_type"] === "string" && args["source_type"])
    opts.source_type = args["source_type"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  if (readSources !== undefined) opts.sourceIds = readSources;
  const entries = await getIngestLog(storage.engine(), opts);
  return jsonResult({ ok: true, entries });
}

async function callRetryJob(
  storage: Storage,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  if (typeof args["id"] !== "string" || args["id"].length === 0) {
    return errResult("retry_job: `id` is required");
  }
  const queue = new Queue(storage.engine());
  const job = await queue.retry(args["id"]);
  if (!job) {
    return jsonResult({
      ok: true,
      retried: false,
      note: "job not found or not in a retryable state (failed/cancelled)",
    });
  }
  return jsonResult({ ok: true, retried: true, job });
}

async function callGetJobProgress(
  storage: Storage,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  if (typeof args["id"] !== "string" || args["id"].length === 0) {
    return errResult("get_job_progress: `id` is required");
  }
  const queue = new Queue(storage.engine());
  const progress = await getJobProgress(queue, args["id"]);
  if (!progress) return errResult(`get_job_progress: ${args["id"]} not found`);
  return jsonResult({ ok: true, ...progress });
}

/**
 * Open loops in the caller's sources. Summaries carry a mail subject and a
 * sender's name, so each is framed as outside text; the newest sync age is
 * reported so a stale list never passes for a clean one.
 */
/** How `person` is matched to a to-do: the addresses and names of the page it means, if the caller may read one, and the words as given. */
async function loopPersonOf(storage: Storage, asked: string, readSources: string[] | undefined, remote: boolean): Promise<LoopPerson> {
  const names = [asked.includes("/") ? asked.slice(asked.lastIndexOf("/") + 1).replaceAll("-", " ") : asked];
  const emails = asked.includes("@") ? [asked] : [];
  const scope = readSources !== undefined ? { sourceIds: readSources } : {};
  const hits = asked.includes("@") ? [] : asked.includes("/") ? [{ slug: asked }] : await resolveSlugs(storage, asked, { exact: true, limit: 2, excludeDiary: remote, ...scope });
  // Two pages of one name: neither's address is the one meant for sure.
  const page = hits.length === 1 ? await getPage(storage, hits[0]!.slug, readSources) : null;
  if (page && !(remote && isDiaryPage(page.type, page.slug)) && !(await closedPageSlugs(storage.engine(), [page.slug], remote)).has(page.slug)) {
    if (page.title) names.push(page.title);
    const { email, emails: more } = page.compiled_truth;
    emails.push(...[email, ...(Array.isArray(more) ? more : [])].filter((x): x is string => typeof x === "string" && x.includes("@")));
  }
  return { names: names.filter((n) => n.trim() !== ""), keys: emails.map(counterpartyKey) };
}

async function callLoopsList(
  storage: Storage,
  args: Record<string, unknown>,
  readSources: string[] | undefined,
  remote: boolean,
): Promise<ToolCallResult> {
  const engine = storage.engine();
  const id = typeof args["id"] === "number" ? args["id"] : undefined;
  const person = typeof args["person"] === "string" ? args["person"].trim() : "";
  const status = typeof args["status"] === "string" ? args["status"] as LoopStatus | "all" : id !== undefined ? "all" : "open";
  const limit = typeof args["limit"] === "number" ? Math.max(1, Math.trunc(Math.min(args["limit"], 200))) : 50;
  // An item is no more open than the page it was read out of. More rows than asked for, so that closed ones do not empty the answer.
  const listed = await listLoops(engine, readSources, { status, ...(isLoopType(args["type"]) ? { loopType: args["type"] } : {}), limit: 500, remote,
    ...(id !== undefined ? { id } : {}), ...(person !== "" ? { person: await loopPersonOf(storage, person, readSources, remote) } : {}) });
  const closed = await closedPageSlugs(engine, listed.flatMap((l) => (l.page_slug === null ? [] : [l.page_slug])), remote);
  const loops = listed.filter((l) => l.page_slug === null || !closed.has(l.page_slug)).slice(0, limit);
  const now = new Date();
  const fresh = await syncFreshness(engine, readSources, now, WAITING_MAX_SYNC_AGE_HOURS);
  const stale = fresh.newest === null || now.getTime() - Date.parse(fresh.newest) >= WAITING_MAX_SYNC_AGE_HOURS * 3_600_000;
  return jsonResult({
    ok: true,
    stale,
    newest_sync: fresh.newest,
    // Accounts with no clean sync in the window: their loops may be missing even when another account is fresh.
    accounts_behind: fresh.stale.length,
    ...(stale
      ? { warning: `No mail, chat or calendar sync in the last ${WAITING_MAX_SYNC_AGE_HOURS} h: this list may be missing loops.` }
      : fresh.stale.length > 0 ? { warning: `${fresh.stale.length} account(s) not synced in ${WAITING_MAX_SYNC_AGE_HOURS} h: their loops may be missing.` } : {}),
    loops: loops.map(loopOut),
  });
}

const LOOP_MUTES: Readonly<Record<string, { kind: "sender" | "thread"; mute: boolean }>> = {
  mute_sender: { kind: "sender", mute: true },
  mute_thread: { kind: "thread", mute: true },
  unmute_sender: { kind: "sender", mute: false },
  unmute_thread: { kind: "thread", mute: false },
};

/**
 * Close, mute or unmute one loop. Only the caller's WRITE source is in scope:
 * a federated read grant never authorizes a loop write, and an authenticated
 * caller with no write source is refused whatever the global fail-closed flag
 * says (an unscoped write would reach every source). A loop outside the write
 * source reads as not found.
 */
/** A loop as MCP returns it: its summary and the judge's reason are outside text. */
function loopOut({ counterparty: _counterparty, answered_at: _answeredAt, ...l }: OpenLoopRow) {
  return { ...l, summary: frameExternal(l.summary), reply_check_reason: l.reply_check_reason === null ? null : frameExternal(l.reply_check_reason), trust: "external" };
}

async function callLoopsUpdate(storage: Storage, args: Record<string, unknown>, opts: DispatchOptions): Promise<ToolCallResult> {
  let scope: string[] | undefined;
  if (opts.authInfo !== undefined || opts.isPublic === true) {
    const ws = effectiveWriteSourceIdForIngress(opts.authInfo, { failClosed: true });
    if (ws === undefined || isNoSourceSentinel(ws)) {
      throw new OperationError("permission_denied", "loops_update: this connection has no write source",
        "Nothing changed. Ask the brain owner for a credential with a write source, or run `memrain waiting` on the brain host.");
    }
    scope = [ws];
  }
  const engine = storage.engine();
  const id = Number(args["id"]);
  const action = String(args["action"]);
  const dryRun = args["dry_run"] === true;
  const notFound = () => new OperationError("not_found", `loops_update: no ${["done", "dropped", "later", "keep"].includes(action) ? "open " : action === "reopen" ? "reopenable " : ""}loop ${id} in your write source`,
    action === "reopen"
      ? "reopen applies only to loops the reply judge closed (closed_by not_reply_needed) or the owner closed (owner_not_needed, owner_done), or postponed: loops_list shows them."
      : "List loops with loops_list and pass an id from it.");
  if (action === "reopen") {
    const loop = await reopenJudgedLoop(engine, scope, id, { dryRun });
    if (!loop) throw notFound();
    return jsonResult({ ok: true, ...(dryRun ? { dry_run: true } : {}), loop: loopOut(loop) });
  }
  if (action === "later" || action === "keep") {
    let until: Date | null = null;
    if (action === "later") {
      const tz = digestTimeZone();
      const today = localDateTime(new Date(), tz).date;
      const day = String(args["until"] ?? "");
      if (!isDay(day) || day <= today || day > addDays(today, SNOOZE_MAX_DAYS)) {
        throw new OperationError("invalid_params", "loops_update: later needs `until`, a day after today and at most a year ahead", "Pass until as YYYY-MM-DD.");
      }
      until = localDayStart(day, tz);
    }
    const loop = await snoozeLoop(engine, scope, id, until, { dryRun });
    if (!loop) throw notFound();
    return jsonResult({ ok: true, ...(dryRun ? { dry_run: true } : {}), loop: loopOut(loop) });
  }
  const mute = LOOP_MUTES[action];
  if (!mute) {
    const loop = await closeLoop(engine, scope, id, action === "done" ? "done" : "dropped", { dryRun });
    if (!loop) throw notFound();
    return jsonResult({ ok: true, ...(dryRun ? { dry_run: true } : {}), loop: loopOut(loop) });
  }
  const r = await muteLoop(engine, scope, id, mute.kind, mute.mute, { dryRun });
  if (!r) throw notFound();
  return jsonResult({ ok: true, ...r });
}

async function callSourcesList(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
): Promise<ToolCallResult> {
  const kindArg = typeof args["kind"] === "string" && args["kind"] ? args["kind"] : undefined;
  if (kindArg !== undefined && !(SOURCE_KINDS as readonly string[]).includes(kindArg)) {
    return errResult(`sources_list: unknown kind '${kindArg}'`);
  }
  let rows = await listSources(
    storage.engine(),
    kindArg ? { kind: kindArg as SourceKind } : {},
  );
  // A scoped caller sees only the sources its grant covers; a caller with no
  // grant (`[]`) sees an empty list.
  if (readSources !== undefined) {
    rows = rows.filter((r) => readSources.includes(r.id));
  }
  return jsonResult({ ok: true, count: rows.length, sources: rows });
}

async function callSourcesStatus(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
  remote = true,
): Promise<ToolCallResult> {
  if (typeof args["id"] !== "string" || args["id"].length === 0) {
    return errResult("sources_status: `id` is required");
  }
  const id = args["id"];
  // Out-of-grant ids answer not_found (not permission_denied) so a scoped
  // caller cannot probe which source ids exist.
  if (readSources !== undefined && !readSources.includes(id)) {
    throw new OperationError(
      "not_found",
      `sources_status: source not found: ${id}`,
      "Pass a source id inside your grant (see sources_list).",
    );
  }
  const engine = storage.engine();
  const source = await getSource(engine, id);
  if (!source) {
    throw new OperationError(
      "not_found",
      `sources_status: source not found: ${id}`,
      "Pass a registered source id (see sources_list).",
    );
  }
  const health = (await collectPerSourceHealth(engine, [id], { remote }))[0] ?? null;
  return jsonResult({ ok: true, source, health });
}

/** What an app is told when a check could not be read: the error text may name the host. */
const UNREAD_FOR_APP = "could not be checked; the brain host's log says why";

async function callStatusSnapshot(storage: Storage, reads?: ReadonlySet<string>): Promise<ToolCallResult> {
  const engine = storage.engine();
  const stats = await storage.stats();
  const health = await sharedBrainHealth(engine).catch(async (e: unknown) => {
    if (!isStatementTimeoutError(e)) throw e;
    // The chunk scan was cut off: its counts are unknown, not zero.
    return {
      embeddable_chunks: null, embedded_chunks: null, embed_coverage_pct: null, code_chunks: null,
      ...(await operationalHealth(engine)),
      could_not_check: reads === undefined ? couldNotCheck("embed-coverage", e).detail : UNREAD_FOR_APP,
    };
  });
  const clock = await currentDocumentClock(engine);
  const cache = await cacheStats(engine, clock);
  const worker = await readWorkerLock(engine, DEFAULT_WORKER_LOCK_ID);
  return jsonResult({
    ok: true,
    schema_version: 1,
    version: VERSION,
    stats,
    health,
    cache,
    worker: worker === null || reads === undefined ? worker : { ...worker, holder: undefined },
  });
}

/**
 * Thin-client doctor: the engine-only check set (no config-file / filesystem
 * checks — those are host concerns the full `memrain doctor` CLI covers).
 */
async function callRunDoctor(storage: Storage, reads?: ReadonlySet<string>): Promise<ToolCallResult> {
  const engine = storage.engine();
  const why = (e: unknown): string => reads !== undefined ? UNREAD_FOR_APP : e instanceof Error ? e.message : String(e);
  const checks: TenancyCheck[] = [];
  try {
    const stats = await storage.stats();
    checks.push({
      name: "stats",
      ok: true,
      status: "ok",
      detail: `${stats.documents} documents / ${stats.chunks} chunks / ${stats.embeddings} embeddings`,
    });
  } catch (e) {
    checks.push({
      name: "stats",
      ok: false,
      status: "fail",
      detail: why(e),
    });
  }
  try {
    const health = await sharedBrainHealth(engine);
    const covPct = Math.round(health.embed_coverage_pct * 100);
    const covered =
      health.embeddable_chunks === 0 || health.embed_coverage_pct >= 0.5;
    checks.push({
      name: "embed-coverage",
      ok: covered,
      status: covered ? "ok" : "fail",
      detail: `${covPct}% (${health.embedded_chunks}/${health.embeddable_chunks} embeddable), queue ${health.queue_depth}, failed 24h ${health.failed_jobs_24h}`,
    });
  } catch (e) {
    // A scan the statement timeout cut off measured nothing; any other error is a broken brain.
    checks.push(isStatementTimeoutError(e) ? couldNotCheck("embed-coverage", e) : {
      name: "embed-coverage",
      ok: false,
      status: "fail",
      detail: why(e),
    });
  }
  for (const check of [
    checkFederationHealth,
    checkOauthClientHealth,
    checkOauthClientHygiene,
    checkSourceRoutingHealth,
    checkDocumentIdDrift,
  ]) {
    try {
      checks.push(await check(engine, reads));
    } catch (e) {
      checks.push({
        name: check.name,
        ok: false,
        status: "fail",
        detail: why(e),
      });
    }
  }
  for (const [name, probe] of [
    ["stale-locks", checkStaleLocks],
    ["queue-health", checkQueueHealth],
    ["runtime-config-overlay", checkRuntimeConfigOverlay],
    ["schema-version", checkSchemaVersion],
    ["embedding-width", checkEmbeddingWidth],
    ["invalid-indexes", checkInvalidIndexes],
    ["connector-health", (e: Engine) => checkConnectorHealth(e, undefined, reads)],
  ] as const) {
    try {
      const r = await probe(engine);
      checks.push({ name, ok: r.ok, status: r.status, detail: r.detail });
    } catch (e) {
      // A probe that threw is a `warn`, not a pass — the same contract the CLI
      // doctor follows. It stays ok:true so one unreadable probe can't make an
      // otherwise-serving brain look broken to the agent.
      checks.push(couldNotCheck(name, e));
    }
  }
  try {
    const worker = await readWorkerLock(engine, DEFAULT_WORKER_LOCK_ID);
    checks.push(
      worker === null
        ? {
            name: "job-worker",
            ok: true,
            status: "ok",
            detail: "no worker has held the lock yet",
          }
        : {
            name: "job-worker",
            ok: !worker.stale,
            status: worker.stale ? "fail" : "ok",
            detail: worker.stale
              ? `lock holder${reads === undefined ? ` '${worker.holder}'` : ""} heartbeat is stale (${worker.staleMs}ms)`
              : `held${reads === undefined ? ` by '${worker.holder}'` : ""}, heartbeat fresh`,
          },
    );
  } catch (e) {
    checks.push({
      name: "job-worker",
      ok: false,
      status: "fail",
      detail: why(e),
    });
  }
  return jsonResult({
    ok: checks.every((c) => c.ok),
    status: worstStatus(checks.map((c) => c.status)),
    checks: reads === undefined ? checks : checks.map((c) => c.detail.startsWith("could not check ") ? { ...c, detail: UNREAD_FOR_APP } : c),
  });
}

// ---------------------------------------------------------------------------
// Life Chronicle tools — timeline reads + per-entity dimensional ontology.
// The whole surface is internal-only (FORBIDDEN_MCP_TOOLS_FROM_PUBLIC). Every
// chronicle read REQUIRES an explicit tenant scope (the core refuses an empty
// scope by design); `resolveChronicleScope` resolves the unscoped operator to
// the whole-brain source set so a legitimate operator read never trips that
// guard while a scoped tenant stays confined to its grant. The ontology reads
// additionally strip diary-sourced + private rows for non-operator callers.
// ---------------------------------------------------------------------------

/**
 * Resolve the concrete source scope for a chronicle read. A scoped caller keeps
 * its grant, and a caller with no grant reads nothing (`[]` becomes the
 * sentinel, which the chronicle readers match against no source). The
 * unscoped operator gets every known source id (union of pages + entity_facts),
 * so a whole-brain read is deliberate — never an accidental blanket sweep.
 */
async function resolveChronicleScope(
  storage: Storage,
  readSources: string[] | undefined,
  remote: boolean,
): Promise<string[]> {
  if (readSources !== undefined) return readSources.length ? readSources : [NO_SOURCE_SENTINEL];
  // A remote (public bearer / OAuth tenant) caller that resolved to NO scope
  // must FAIL CLOSED — whole-brain expansion is the operator's privilege alone.
  // A grantless authed token reads nothing (sentinel matches no row), never the
  // entire corpus.
  if (remote) return [NO_SOURCE_SENTINEL];
  const r = await storage.engine().query<{ source_id: string }>(
    `SELECT source_id FROM pages WHERE source_id IS NOT NULL
     UNION
     SELECT source_id FROM entity_facts WHERE source_id IS NOT NULL`,
  );
  const ids = r.rows.map((row) => row.source_id).filter(Boolean);
  return ids.length ? ids : [NO_SOURCE_SENTINEL];
}

/** Require a strict YYYY-MM-DD calendar date; loud invalid_params on junk. */
function chronicleDate(v: unknown, tool: string, field: string): string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    throw new OperationError(
      "invalid_params",
      `${tool}: \`${field}\` must be a YYYY-MM-DD date`,
      `Pass \`${field}\` as a calendar date, e.g. 2026-07-12.`,
    );
  }
  return v;
}

/** True when an ontology row is diary-sourced (privacy redaction target). */
function isDiarySourced(sourceSlug: string | null | undefined): boolean {
  return (sourceSlug ?? "").startsWith("life/diary/");
}

/** True when a page slug is diary interiority (slug-prefix only — the cheap
 *  fence for slug-emitting graph/backlink reads; no scoped type lookup). */
function isDiarySlug(slug: string | null | undefined): boolean {
  return typeof slug === "string" && slug.startsWith("life/diary/");
}

async function callChronicleDay(
  storage: Storage,
  args: Record<string, unknown>,
  readSources: string[] | undefined,
  remote: boolean,
): Promise<ToolCallResult> {
  const date = chronicleDate(args["date"], "chronicle_day", "date");
  const scope = await resolveChronicleScope(storage, readSources, remote);
  const opts: ChronicleTimelineOpts = { sourceIds: scope };
  // Non-operator callers never see life/diary/* projections (SQL-level).
  if (remote) opts.excludeDiary = true;
  if (args["week"] === true) opts.week = true;
  if (typeof args["kind"] === "string" && args["kind"]) opts.kind = args["kind"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  const events = await getTimelineForDate(storage, date, opts);
  const payload: Record<string, unknown> = { ok: true, date, events };
  if (args["narrative"] === true) payload.narrative = renderTimelineNarrative(events);
  return jsonResult(payload);
}

async function callChronicleSince(
  storage: Storage,
  args: Record<string, unknown>,
  readSources: string[] | undefined,
  remote: boolean,
): Promise<ToolCallResult> {
  const since = chronicleDate(args["since"], "chronicle_since", "since");
  const scope = await resolveChronicleScope(storage, readSources, remote);
  const opts: ChronicleTimelineOpts = { sourceIds: scope };
  if (remote) opts.excludeDiary = true;
  if (typeof args["kind"] === "string" && args["kind"]) opts.kind = args["kind"];
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  const events = await getSince(storage, since, opts);
  return jsonResult({ ok: true, since, events });
}

async function callChronicleOnThisDay(
  storage: Storage,
  args: Record<string, unknown>,
  readSources: string[] | undefined,
  remote: boolean,
): Promise<ToolCallResult> {
  // `date` defaults to today (UTC) when omitted.
  const date =
    args["date"] === undefined
      ? new Date().toISOString().slice(0, 10)
      : chronicleDate(args["date"], "chronicle_on_this_day", "date");
  const scope = await resolveChronicleScope(storage, readSources, remote);
  const opts: ChronicleTimelineOpts = { sourceIds: scope };
  if (remote) opts.excludeDiary = true;
  if (typeof args["limit"] === "number") opts.limit = args["limit"];
  const events = await getOnThisDay(storage, date, opts);
  return jsonResult({ ok: true, date, events });
}

async function callChronicleLastSeen(
  storage: Storage,
  args: Record<string, unknown>,
  readSources: string[] | undefined,
  remote: boolean,
): Promise<ToolCallResult> {
  if (typeof args["entity"] !== "string" || args["entity"].length === 0) {
    return errResult("chronicle_last_seen: `entity` is required");
  }
  const scope = await resolveChronicleScope(storage, readSources, remote);
  const result = await getLastSeen(storage, args["entity"], {
    sourceIds: scope,
    ...(remote ? { excludeDiary: true } : {}),
  });
  return jsonResult({ ok: true, ...result });
}

const noEntityPage = (named: { page: boolean; like?: string }) => named.page ? {} : {
  entity_page: false,
  note: `No page has this name.${named.like ? ` Did you mean ${named.like}?` : ""}`,
};

async function callOntologyGet(
  storage: Storage,
  args: Record<string, unknown>,
  readSources: string[] | undefined,
  remote: boolean,
): Promise<ToolCallResult> {
  if (typeof args["entity"] !== "string" || args["entity"].length === 0) {
    return errResult("ontology_get: `entity` is required");
  }
  const scope = await resolveChronicleScope(storage, readSources, remote);
  const opts: OntologyReadOpts = { sourceIds: scope };
  const named = await traitEntity(storage, args["entity"], readSources, remote);
  // Validate before the value reaches getOntology's `::date` cast — a junk
  // string must fail as clean invalid_params, not a Postgres cast 500.
  if (args["asof"] !== undefined && args["asof"] !== null && args["asof"] !== "") {
    opts.asof = chronicleDate(args["asof"], "ontology_get", "asof");
  }
  if (typeof args["min_confidence"] === "number") opts.minConfidence = args["min_confidence"];
  if (args["include_quarantined"] === true) opts.includeQuarantined = true;
  // Non-operator callers: restrict to world-visible rows (private never
  // fetched) AND drop any diary-sourced value on top.
  if (remote) opts.worldOnly = true;
  // A value saved before names were looked up keeps the spelling it was given.
  const spellings = [...new Set([named.slug, args["entity"]])];
  let values: OntologyValue[] = await getOntology(storage, spellings, opts);
  if (remote) values = values.filter((v) => !isDiarySourced(v.source_slug));
  const learned = await getLearnedTraits(storage, spellings, opts);
  return jsonResult({ ok: true, entity: named.slug, ...noEntityPage(named), ontology: values, ...(learned.length > 0 ? { learned_from_notes: learned } : {}) });
}

/** How a page name was found without guessing: a near spelling is offered, never written to. */
const SURE_STAGES: ReadonlySet<string> = new Set(["redirect", "exact", "alias", "exact_tail", "name_variant"]);

/**
 * The page a trait's `entity` names, or the name itself as an address when there is none the caller may see.
 * A page that is closed to the caller answers as a missing one.
 */
async function traitEntity(storage: Storage, entity: string, readSources: string[] | undefined, remote: boolean): Promise<{ slug: string; page: boolean; like?: string }> {
  const slug = slugifyTarget(entity);
  const found = await makeSlugResolver(storage, "", readSources === undefined ? {} : { sourceIds: readSources }).resolve(entity);
  if (!found.resolved || (remote && isDiarySlug(found.slug)) || (await closedPageSlugs(storage.engine(), [found.slug], remote)).has(found.slug)) return { slug, page: false };
  return SURE_STAGES.has(found.stage) ? { slug: found.slug, page: true } : { slug, page: false, like: found.slug };
}

async function callOntologyPropose(
  storage: Storage,
  args: Record<string, unknown>,
  readSources: string[] | undefined,
  remote: boolean,
  bound: boolean,
  owner: boolean,
  writeSource?: string,
  principal?: string,
): Promise<ToolCallResult> {
  if (typeof args["entity"] !== "string" || args["entity"].length === 0) {
    return errResult("ontology_propose: `entity` is required");
  }
  if (typeof args["dimension"] !== "string" || args["dimension"].length === 0) {
    return errResult("ontology_propose: `dimension` is required");
  }
  if (typeof args["value"] !== "string" || args["value"].length === 0) {
    return errResult("ontology_propose: `value` is required");
  }
  // A client bound to some addresses writes to the one it gave: looking the name up could lead out of them.
  const named = bound ? { slug: args["entity"], page: true } : await traitEntity(storage, args["entity"], readSources, remote);
  if ((await folderClosedPlaces(storage.engine(), [named.slug], writeSource)).size > 0) throw closedPlaceError(args["entity"]);
  // The fail-closed write gate already rejects a scopeless authenticated public
  // principal; the unscoped operator writes to the 'default' tenant (matching
  // the page/fact write default).
  const obs: OntologyObservationInput & { sourceId: string } = {
    entitySlug: named.slug,
    dimension: args["dimension"],
    value: args["value"],
    sourceId: writeSource ?? "default",
    ...(principal !== undefined ? { principal } : {}),
  };
  if (typeof args["source"] === "string" && args["source"]) obs.source_slug = args["source"];
  if (typeof args["confidence"] === "number") obs.confidence = args["confidence"];
  // Validate before the value reaches mergeOntologyFact's `::date` cast.
  if (args["valid_from"] !== undefined && args["valid_from"] !== null && args["valid_from"] !== "") {
    obs.validFrom = chronicleDate(args["valid_from"], "ontology_propose", "valid_from");
  }
  if (args["valid_to"] !== undefined && args["valid_to"] !== null && args["valid_to"] !== "") {
    obs.validTo = chronicleDate(args["valid_to"], "ontology_propose", "valid_to");
    if (typeof obs.validFrom === "string" && obs.validTo <= obs.validFrom) {
      throw new OperationError("invalid_params", "ontology_propose: `valid_to` must be after `valid_from`", "Pass the day the value stopped being true.");
    }
  }
  if (args["visibility"] === "private" || args["visibility"] === "world") {
    obs.visibility = args["visibility"];
  }
  if (args["confirmed"] === true) obs.confirmed = true;
  const { conflict, ...r } = await mergeOntologyFact(storage, obs);
  // The other value may come from a diary or a closed folder: only the owner, who is asked about the two, hears of it.
  return jsonResult({ ok: true, entity: named.slug, ...noEntityPage(named), ...r, ...(conflict && owner ? { conflict } : {}) });
}

async function callOntologyDimensions(
  storage: Storage,
  readSources: string[] | undefined,
  remote: boolean,
): Promise<ToolCallResult> {
  const scope = await resolveChronicleScope(storage, readSources, remote);
  // Non-operator callers count only world-visible rows, so a diary-only or
  // private-only axis never surfaces in the dimension list.
  const dimensions = await discoverOntologyDimensions(storage, {
    sourceIds: scope,
    ...(remote ? { worldOnly: true } : {}),
  });
  return jsonResult({ ok: true, dimensions });
}

/** The kinds of pages (core/kinds*.ts). The owner's preview and change reach the sources of theirs this credential may write. */
async function callPageKinds(
  storage: Storage, name: string, args: Record<string, unknown>, reader: KindReader, writeSource: string | undefined, principal: string | null,
): Promise<ToolCallResult> {
  if (name === "page_kind_explain") return jsonResult({ ok: true, ...await explainKind(storage, args["kind"] as string, reader) });
  const engine = storage.engine();
  // Loaded here: set-aside.ts reads the connectors, which read this file.
  const { setAsideActor } = await import("../core/loops/set-aside.ts");
  const actor = async (): Promise<KindActor> => ({
    sources: ((await setAsideActor(engine))?.writeScope ?? []).filter((s) => (writeSource === undefined || s === writeSource) && (reader.sourceIds?.includes(s) ?? true)),
    remote: reader.remote, who: principal ?? "owner",
  });
  if (name === "page_kinds") {
    return jsonResult({ ok: true, ...await kindsReport(storage, reader), ...(reader.owner ? { could_be_kinds: await suggestKinds(engine, await actor()) } : {}) });
  }
  const changes = args["changes"] as KindChange[];
  const hash = args["plan_hash"];
  if (hash === undefined) return jsonResult({ ok: true, dry_run: true, ...await planKindChanges(engine, changes, await actor()) });
  if (typeof hash !== "string") throw new OperationError("invalid_params", "page_kinds_change: `plan_hash` is the text the preview returned");
  return jsonResult({ ok: true, dry_run: false, ...await applyKindChanges(engine, changes, await actor(), hash) });
}

async function callOntologyConflicts(
  storage: Storage,
  args: Record<string, unknown>,
  readSources: string[] | undefined,
  remote: boolean,
): Promise<ToolCallResult> {
  const scope = await resolveChronicleScope(storage, readSources, remote);
  const opts: { sourceIds: string[]; minConfidence?: number; worldOnly?: boolean } = {
    sourceIds: scope,
  };
  if (typeof args["min_confidence"] === "number") opts.minConfidence = args["min_confidence"];
  // Non-operator callers: only world-visible observations enter the conflict
  // detection at all, so a private value never reaches the caller (the diary
  // post-strip below is the second, source-slug-based layer).
  if (remote) opts.worldOnly = true;
  let conflicts: OntologyConflict[] = await findOntologyConflicts(storage, opts);
  if (remote) {
    // Strip diary-sourced values, then re-apply the SAME disagreement predicate
    // findOntologyConflicts uses (>=2 distinct values AND >=2 distinct sources).
    // A conflict that degenerates on either axis after stripping is dropped — a
    // survivor would leak that a diary value existed (hard security requirement).
    conflicts = conflicts
      .map((c) => ({
        ...c,
        values: c.values.filter((v) => !isDiarySourced(v.source_slug)),
      }))
      .filter(
        (c) =>
          new Set(c.values.map((v) => v.value)).size >= 2 &&
          new Set(c.values.map((v) => v.source_slug)).size >= 2,
      );
  }
  return jsonResult({ ok: true, conflicts });
}

async function callVolunteerChronicle(
  storage: Storage,
  args: Record<string, unknown>,
  readSources: string[] | undefined,
  remote: boolean,
): Promise<ToolCallResult> {
  const scope = await resolveChronicleScope(storage, readSources, remote);
  // `entities` accepts a string array or a comma/space-separated string.
  const raw = args["entities"];
  const entities = Array.isArray(raw)
    ? raw.filter((e): e is string => typeof e === "string" && e.length > 0)
    : typeof raw === "string"
      ? raw.split(/[,\s]+/).filter(Boolean)
      : [];
  const opts: Parameters<typeof loadChronicleContext>[1] = {
    sourceIds: scope,
    remote,
  };
  if (typeof args["days"] === "number") opts.days = args["days"];
  if (entities.length) opts.entities = entities;
  const context = await loadChronicleContext(storage, opts);
  return jsonResult({ ok: true, ...context });
}

/**
 * Operator maintenance sweep: enqueue a `chronicle_extract` job per eligible
 * conversation-shape page in scope. `dry_run` counts only. Per-page enqueue
 * errors are collected (never swallowed, never abort the sweep). Operator-only
 * (see OPERATOR_ONLY_TOOLS) — reached with an unscoped whole-brain listing.
 */
async function callChronicleBackfill(
  storage: Storage,
  args: Record<string, unknown>,
  readSources?: string[],
): Promise<ToolCallResult> {
  const dryRun = args["dry_run"] === true;
  // Cost guardrail: default 100, hard cap 500 — one paid extraction per eligible
  // page, so the sweep's worst-case spend must be operator-legible.
  const requested = typeof args["limit"] === "number" ? Math.floor(args["limit"]) : 100;
  const limit = Math.min(Math.max(requested, 1), 500);
  const perPageBudgetUsd = chronicleWriteBudgetUsd();
  const listOpts: Parameters<typeof listPages>[1] = { limit };
  if (readSources !== undefined) listOpts.sourceIds = readSources;
  const pages = await listPages(storage, { ...listOpts, includeBody: true });
  // A page in a source another member holds is hers: never mined into the owner's chronicle.
  const brain = await readBrainAccess(storage.engine());
  const { holders } = await readMemberSources(storage.engine(), brain.serves.several);
  const ownersOrShared = (sourceId: string) => {
    const holder = holders.get(sourceId);
    return holder === undefined || holder === brain.ownerMember;
  };
  const eligible = pages.filter(
    (p) =>
      ownersOrShared(p.source_id ?? "default") &&
      isChronicleEligible({
        type: p.type,
        slug: p.slug,
        body: p.markdown_body,
      }).ok,
  );
  // Worst-case spend the operator can multiply out before a real run.
  const budget = {
    per_page_budget_usd: perPageBudgetUsd,
    per_page_budget_env: "MEMRAIN_CHRONICLE_WRITE_BUDGET_USD",
  };
  if (dryRun) {
    return jsonResult({
      ok: true,
      dry_run: true,
      scanned: pages.length,
      eligible: eligible.length,
      pages_enqueued: 0,
      ...budget,
    });
  }
  const queue = new Queue(storage.engine());
  const errors: { slug: string; error: string }[] = [];
  let pagesEnqueued = 0;
  for (const p of eligible) {
    const sourceId = p.source_id ?? "default";
    try {
      await queue.enqueueOrRevive({
        kind: "chronicle_extract",
        payload: { slug: p.slug, sourceId },
        id: chronicleExtractJobId(sourceId, p),
        timeoutMs: 600_000,
      });
      pagesEnqueued++;
    } catch (e) {
      errors.push({ slug: p.slug, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return jsonResult({
    ok: true,
    dry_run: false,
    scanned: pages.length,
    eligible: eligible.length,
    pages_enqueued: pagesEnqueued,
    ...budget,
    ...(errors.length ? { errors } : {}),
  });
}

/** Per-page USD ceiling one chronicle extraction can spend (report-only here;
 *  the extractor enforces it). Mirrors the extractor's default. */
function chronicleWriteBudgetUsd(): number {
  const raw = (process.env["MEMRAIN_CHRONICLE_WRITE_BUDGET_USD"] ?? "").trim();
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0.05;
}

/**
 * Admin routes behind the Access page: who the brain serves, each source's
 * read flags, and the folder rules a Pro database may hold (read only: Lite
 * writes no rules). The same operations as `memrain sources
 * owner-only|federate` and `memrain access …`, recorded with via='admin_api'.
 *
 *   GET  /admin/api/team                         owner, team-brain state, the owner opt-ins
 *   POST /admin/api/team/owner                   {member}  name the owner, only while none is named
 *   GET  /admin/api/sharing                      every source with its flags and holders; every group
 *   GET  /admin/api/sources/:id/readers?flag=owner_only|federated&on=true|false   who would gain or lose the source
 *   POST /admin/api/sources/:id/owner-only/(on|off)   {expected_preview}  the readers preview's fingerprint
 *   POST /admin/api/sources/:id/federated/(on|off)    {expected_preview}
 *   GET  /admin/api/access                       rules, held changes, plan hash, switch, coverage gaps
 *   GET  /admin/api/access/who-can-read?slug=&source=
 *   switch-preview, switch, rollback             410 legacy_removed (migration 221)
 *
 * Dispatched from handleAdminApi after its gates (admin session, same-origin
 * on writes, post-enroll cooldown), and every POST here also needs a fresh
 * passkey step-up, except the two source flags in their narrowing direction
 * (owner-only on, federated off), so a stolen session can still close a
 * source. Nothing here adds an access rule of its own: each route calls the
 * core function the CLI calls.
 */
import type { Engine } from "../core/engine/interface.ts";
import type { Storage } from "../core/storage.ts";
import { readBrainAccess } from "../core/caller-access.ts";
import { MemberError, TEAM_GROUP, type MemberActor, type MemberErrorCode } from "../core/members.ts";
import { listGroups } from "../core/groups.ts";
import { readSourceRows } from "../core/read-shared.ts";
import { ALWAYS_OWNER_ONLY_KIND } from "../core/owner-only.ts";
import { OWNER_READS_MEMBERS_NOTE, ownerReadsMembersOn, readMemberSources } from "../core/member-isolation.ts";
import {
  FolderRuleError,
  folderRulesIngressProblem,
  listRules,
  previewPlan,
  whoCanRead,
  type RuleActor,
} from "../core/folder-rules.ts";
import { setOwnerIfUnset } from "../core/brain-owner.ts";
import { setSourceFlag, sourceFlagReaders, type SourceFlag } from "../core/source-flags.ts";
import { AccessModelError } from "../core/collection-holders.ts";

const MEMBER_WHO: MemberActor = { actor: "admin", via: "admin_api" };
const RULE_WHO: RuleActor = { actor: "admin", via: "admin_api" };

const MEMBER_STATUS: Record<MemberErrorCode, number> = {
  member_invalid: 400,
  not_found: 404,
  member_exists: 409,
  member_retired: 409,
  member_not_enabled: 409,
  email_taken: 409,
  credential_mixed: 409,
  owner_source: 409,
  provenance_required: 409,
  source_shared: 409,
  export_mismatch: 409,
  connector_account_elsewhere: 409,
  source_exists: 409,
  credential_bound: 409,
  credential_self_minted: 409,
  owner_set: 409,
  lite_single_member: 409,
};

const RULE_STATUS: Record<FolderRuleError["code"], number> = {
  invalid: 400,
  not_found: 404,
  stale_plan: 409,
  coverage_incomplete: 409,
  flag_off: 409,
  ingress_open: 409,
};

const FLAG_RE = /^\/admin\/api\/sources\/([^/]+)\/(owner-only|federated)\/(on|off)$/;
const READERS_RE = /^\/admin\/api\/sources\/([^/]+)\/readers$/;

/** Removed with migration 221 (the per-credential lists are gone): answered 410, never run. */
const LEGACY_REMOVED_PATHS: ReadonlySet<string> = new Set([
  "/admin/api/access/switch",
  "/admin/api/access/rollback",
  "/admin/api/access/switch-preview",
]);

/** The paths this module answers; handleAdminApi dispatches on it. */
export function isAdminAccessPath(p: string): boolean {
  return p === "/admin/api/team" || p === "/admin/api/team/owner"
    || p === "/admin/api/sharing" || p.startsWith("/admin/api/sources/")
    || p === "/admin/api/access" || p.startsWith("/admin/api/access/");
}

/** POSTs here that change access: every one needs a fresh passkey step-up (http/admin-api.ts). */
export function adminAccessNeedsStepUp(p: string): boolean {
  const flag = FLAG_RE.exec(p);
  // Turning owner-only off or federating a source widens who reads it; the other direction narrows.
  if (flag) return (flag[2] === "owner-only") === (flag[3] === "off");
  return p === "/admin/api/team/owner";
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const bad = (message: string) => json({ error: "invalid", message }, 400);

async function body(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await req.json();
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

async function teamView(engine: Engine): Promise<Record<string, unknown>> {
  const brain = await readBrainAccess(engine);
  const ms = await readMemberSources(engine, brain.serves.several);
  const ownerReadsMembers = await ownerReadsMembersOn(engine);
  return {
    owner_member: brain.ownerMember,
    serves_several: brain.serves.several,
    team_brain: ms.team,
    team_group: TEAM_GROUP,
    // This build serves no route that mints a member invite.
    invites: false,
    owner_reads_members: ownerReadsMembers,
    ...(ownerReadsMembers ? { owner_reads_members_note: OWNER_READS_MEMBERS_NOTE } : {}),
  };
}


async function flagRoute(req: Request, m: RegExpExecArray, engine: Engine, opts: { publicBearer?: boolean }): Promise<Response | null> {
  if (req.method !== "POST") return null;
  const id = decodeURIComponent(m[1]!);
  const flag: SourceFlag = m[2] === "owner-only" ? "owner_only" : "federated";
  const fingerprint = str((await body(req))?.expected_preview);
  const set = await setSourceFlag(engine, id, flag, m[3] === "on", RULE_WHO, { fingerprint, publicBearer: opts.publicBearer });
  if (set.ok) {
    const { ok: _ok, ...view } = set;
    return json(view);
  }
  if (set.code === "owner_slack" || set.code === "always_owner_only") return json({ error: set.code, message: set.message }, 409);
  // The code a stale collection preview answers with, so the panel handles both alike.
  if (set.code === "preview_changed") return json({ error: "revision_conflict", message: set.message }, 409);
  return json({ error: "not_found", message: `unknown source "${id}"` }, 404);
}

async function readersRoute(req: Request, url: URL, m: RegExpExecArray, engine: Engine, opts: { publicBearer?: boolean }): Promise<Response | null> {
  if (req.method !== "GET") return null;
  const flag = url.searchParams.get("flag");
  const on = url.searchParams.get("on");
  if ((flag !== "owner_only" && flag !== "federated") || (on !== "true" && on !== "false")) {
    return bad("query must be flag=owner_only|federated and on=true|false");
  }
  const id = decodeURIComponent(m[1]!);
  const change = await sourceFlagReaders(engine, id, flag, on === "true", opts);
  return change ? json(change) : json({ error: "not_found", message: `unknown source "${id}"` }, 404);
}

async function accessView(engine: Engine): Promise<Record<string, unknown>> {
  const listing = await listRules(engine);
  const plan = await previewPlan(engine);
  return {
    ...listing,
    plan_hash: plan.plan_hash,
    owner_reads_members: await ownerReadsMembersOn(engine),
    ingress_problem: folderRulesIngressProblem(),
  };
}

export async function handleAdminAccess(req: Request, url: URL, storage: Storage, opts: { publicBearer?: boolean } = {}): Promise<Response | null> {
  const p = url.pathname;
  const engine = storage.engine();
  try {
    if (p === "/admin/api/team") return req.method === "GET" ? json(await teamView(engine)) : null;
    if (p === "/admin/api/team/owner") {
      if (req.method !== "POST") return null;
      const b = await body(req);
      const member = str(b?.member);
      if (member === undefined) return bad("body must name member");
      return json(await setOwnerIfUnset(engine, member, MEMBER_WHO));
    }
    if (p === "/admin/api/sharing") {
      if (req.method !== "GET") return null;
      const sources = (await readSourceRows(engine)).map((row) => (row.kind === ALWAYS_OWNER_ONLY_KIND ? { ...row, always_owner_only: true } : row));
      return json({ team_group: TEAM_GROUP, sources, groups: await listGroups(engine) });
    }
    if (LEGACY_REMOVED_PATHS.has(p)) {
      return json({ error: "legacy_removed", message: "Switching to and from the per-credential lists was removed in 0.55.0: every brain reads through collections." }, 410);
    }
    const flag = FLAG_RE.exec(p);
    if (flag) return await flagRoute(req, flag, engine, opts);
    const readers = READERS_RE.exec(p);
    if (readers) return await readersRoute(req, url, readers, engine, opts);
    if (p === "/admin/api/access") return req.method === "GET" ? json(await accessView(engine)) : null;
    if (p === "/admin/api/access/who-can-read") {
      if (req.method !== "GET") return null;
      const slug = url.searchParams.get("slug")?.trim();
      if (!slug) return bad("slug required");
      const src = url.searchParams.get("source")?.trim();
      return json(await whoCanRead(engine, slug, src || undefined));
    }
    return null;
  } catch (e) {
    if (e instanceof AccessModelError) return json({ error: e.code, message: e.message }, 409);
    if (e instanceof MemberError) return json({ error: e.code, message: e.message }, MEMBER_STATUS[e.code]);
    if (e instanceof FolderRuleError) return json({ error: e.code, message: e.message }, RULE_STATUS[e.code]);
    if (e instanceof URIError) return bad("malformed path segment");
    throw e;
  }
}

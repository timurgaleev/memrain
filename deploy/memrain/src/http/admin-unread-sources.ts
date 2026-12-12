/**
 * Sources no chat can read, and the explicit step that opens one
 * (core/unread-sources.ts). Behind handleAdminApi's session and same-origin
 * gates; opening a source widens a grant, so an apply also needs a fresh
 * passkey step-up. Nothing is opened unless the owner picks the credential.
 *
 *   GET    /admin/api/sources/unread           the unread sources, each with the owner's candidate credentials,
 *                                              and the sources marked private
 *   POST   /admin/api/sources/:id/grant        {credentials:[{kind,id,expected_revision}], dry_run?}
 *   POST   /admin/api/sources/:id/private-ok   the source is private on purpose
 *   DELETE /admin/api/sources/:id/private-ok   take the mark back
 *   POST   /admin/api/sources/:id/place        {collection_id: id | null, dry_run?, expected_revision?}
 *
 * Once the brain reads through collections the listing is the sources in no
 * collection (and those in a collection no chat holds), with the collections
 * to place them in, and a source is opened by placing it: a dry run names
 * every credential that gains it, an apply needs the revision that preview
 * showed and, when anyone gains, a fresh step-up. /app never serves these.
 */
import type { Engine } from "../core/engine/interface.ts";
import { getSource } from "../core/sources.ts";
import { GrantConflictError, GrantNotFoundError, GrantPlanChangedError, GrantReauthRequiredError, GrantValidationError } from "../core/oauth-provider.ts";
import { AccessModelError, readAccessState } from "../core/collection-holders.ts";
import { CollectionError, listCollections, placeSource, type CollectionErrorCode } from "../core/collections.ts";
import { grantCandidates, grantSource, GrantSourceError, markSourcePrivate, privateSources, unmarkSourcePrivate, unreadSources, type GrantChoice } from "../core/unread-sources.ts";

const GRANT_RE = /^\/admin\/api\/sources\/([^/]+)\/grant$/;
const PRIVATE_RE = /^\/admin\/api\/sources\/([^/]+)\/private-ok$/;
const PLACE_RE = /^\/admin\/api\/sources\/([^/]+)\/place$/;
const MAX_CREDENTIALS = 200;

export function isUnreadSourcesPath(p: string): boolean {
  return p === "/admin/api/sources/unread" || GRANT_RE.test(p) || PRIVATE_RE.test(p) || PLACE_RE.test(p);
}

export interface UnreadSourcesDeps {
  sessionFresh?: (req: Request) => Promise<boolean>;
  signGrantPlan?: (canonical: string) => string;
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const bad = (message: string) => json({ error: "invalid", message }, 400);

function sourceIdOf(re: RegExp, p: string): string | null {
  const m = re.exec(p);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]!);
  } catch {
    return null;
  }
}

function parseCredentials(raw: unknown): GrantChoice[] | string {
  if (!Array.isArray(raw) || raw.length === 0) return "credentials must be a non-empty array of {kind, id}";
  if (raw.length > MAX_CREDENTIALS) return `at most ${MAX_CREDENTIALS} credentials`;
  const out: GrantChoice[] = [];
  for (const c of raw) {
    const { kind, id, expected_revision: rev } = (c ?? {}) as { kind?: unknown; id?: unknown; expected_revision?: unknown };
    if ((kind !== "token" && kind !== "oauth") || typeof id !== "string" || id.length === 0) {
      return "each credential is {kind: \"token\" | \"oauth\", id, expected_revision}";
    }
    if (rev !== undefined && (typeof rev !== "number" || !Number.isInteger(rev) || rev < 0)) return "expected_revision must be a non-negative integer";
    out.push({ kind, id, ...(rev === undefined ? {} : { expected_revision: rev as number }) });
  }
  return out;
}

/** The HTTP status of a collections refusal; shared by every admin route that places or grants. */
export function collectionErrorResponse(e: CollectionError): Response {
  const status: Record<CollectionErrorCode, number> = {
    access_model_legacy: 409, invalid: 400, not_found: 404, exists: 409, refused: 400, reauth_required: 403,
    revision_required: 400, revision_conflict: 409, preview_unknown: 409, collection_required: 400,
  };
  return json({ error: e.code, message: e.message }, status[e.code]);
}

async function readBodyObject(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await req.json();
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

async function place(req: Request, engine: Engine, sourceId: string, deps: UnreadSourcesDeps): Promise<Response> {
  const body = await readBodyObject(req);
  if (!body) return bad("invalid JSON body");
  const collection = body.collection_id;
  if (collection !== null && (typeof collection !== "string" || collection.length === 0 || collection.length > 63)) {
    return bad("collection_id is a collection id, or null to take the source out of every collection");
  }
  if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") return bad("dry_run must be a boolean");
  const rev = body.expected_revision;
  if (rev !== undefined && (typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 0)) return bad("expected_revision must be a non-negative integer");
  if (!(await getSource(engine, sourceId))) return json({ error: "not_found" }, 404);
  const dryRun = body.dry_run === true;
  try {
    const diff = await placeSource(engine, sourceId, collection, {
      dryRun,
      who: { actor: "admin", via: "admin_api" },
      ...(dryRun ? {} : { stepUpFresh: (await deps.sessionFresh?.(req)) ?? false }),
      ...(rev === undefined ? {} : { expectedRevision: rev }),
    });
    return json({ ok: true, source_id: sourceId, collection_id: collection, dry_run: dryRun, diff });
  } catch (e) {
    if (e instanceof CollectionError) return collectionErrorResponse(e);
    throw e;
  }
}

export async function handleUnreadSources(req: Request, url: URL, engine: Engine, deps: UnreadSourcesDeps): Promise<Response | null> {
  const p = url.pathname;
  if (p === "/admin/api/sources/unread" && req.method === "GET") {
    const state = await readAccessState(engine).catch(() => null);
    if (state?.model === "collections") {
      // Placing replaces the per-credential choice: no candidates, the collections to place in instead.
      const found = await unreadSources(engine);
      const collections = (await listCollections(engine)).map(({ id, display_name, visibility, personal_member_id }) => ({ id, display_name, visibility, personal_member_id }));
      return json({
        model: "collections", sources: found ?? [], collections, private: await privateSources(engine),
        ...(found === null ? { unknown: true } : {}),
      });
    }
    const found = await unreadSources(engine);
    const sources = [];
    for (const s of found ?? []) sources.push({ ...s, ...(await grantCandidates(engine, s.id)) });
    return json({ sources, private: await privateSources(engine), ...(found === null ? { unknown: true } : {}) });
  }

  const privateId = sourceIdOf(PRIVATE_RE, p);
  if (privateId !== null && req.method === "POST") {
    if (!(await getSource(engine, privateId))) return json({ error: "not_found" }, 404);
    await markSourcePrivate(engine, privateId);
    return json({ ok: true, source_id: privateId, private_ok: true });
  }
  if (privateId !== null && req.method === "DELETE") {
    if (!(await unmarkSourcePrivate(engine, privateId))) return json({ error: "not_found" }, 404);
    return json({ ok: true, source_id: privateId, private_ok: false });
  }

  const placeId = sourceIdOf(PLACE_RE, p);
  if (placeId !== null) return req.method === "POST" ? place(req, engine, placeId, deps) : null;

  const grantId = sourceIdOf(GRANT_RE, p);
  if (grantId === null || req.method !== "POST") return null;
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = await req.json();
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return bad("invalid JSON body");
    body = parsed as Record<string, unknown>;
  } catch {
    return bad("invalid JSON body");
  }
  if (body.dry_run !== undefined && typeof body.dry_run !== "boolean") return bad("dry_run must be a boolean");
  const credentials = parseCredentials(body.credentials);
  if (typeof credentials === "string") return bad(credentials);
  if (!(await getSource(engine, grantId))) return json({ error: "not_found" }, 404);
  const dryRun = body.dry_run === true;
  try {
    const diff = await grantSource(engine, grantId, credentials, {
      dryRun,
      who: { actor: "admin", via: "admin_api" },
      stepUpFresh: dryRun ? undefined : ((await deps.sessionFresh?.(req)) ?? false),
      ...(deps.signGrantPlan ? { signPlan: deps.signGrantPlan } : {}),
    });
    return json({ ok: true, source_id: grantId, dry_run: dryRun, credentials: diff });
  } catch (e) {
    if (e instanceof GrantSourceError) {
      if (e.code === "reauth_required") return json({ error: "reauth_required" }, 403);
      if (e.code === "no_signer") throw e;
      if (e.code === "revision_required") return bad(e.message);
      return json({ error: e.code, message: e.message }, 400);
    }
    if (e instanceof AccessModelError) return json({ error: e.code, message: e.message }, 409);
    if (e instanceof GrantReauthRequiredError) return json({ error: "reauth_required" }, 403);
    if (e instanceof GrantConflictError || e instanceof GrantPlanChangedError || e instanceof GrantNotFoundError) return json({ error: "grant_conflict" }, 409);
    if (e instanceof GrantValidationError) return json({ error: "invalid_grant", reasons: e.reasons }, 400);
    throw e;
  }
}

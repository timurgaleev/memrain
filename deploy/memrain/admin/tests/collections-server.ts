// The Collections routes the UI checks drive (src/http/admin-collections.ts): a
// brain with an open Personal, a restricted Work and alice's personal
// collection; or one whose access model could not be read.

type Json = Record<string, unknown>;

export interface CollectionsState {
  overview: Json;
  posts: Array<{ path: string; body: Json }>;
}

const CRED = (over: Json) => ({ kind: "token", unscoped: false, grants: [], reads: [], ...over });

const CLI = { kind: "token", id: "cli", name: "cli", member: "tom" };

export function switchedScenario(): Json {
  return {
    model: "collections", revision: 7, known: true, owner: "tom", owner_reads_members: false,
    collections: [
      { id: "personal", display_name: "Personal", visibility: "open", personal_member_id: null,
        sources: [{ id: "default", kind: "other" }, { id: "me-mail", kind: "mailbox" }], groups: [],
        readers: [{ kind: "token", id: "chatgpt", name: "chatgpt", member: "tom", via: "open" }, { kind: "token", id: "claude-web", name: "claude-web", member: "tom", via: "open" }] },
      { id: "personal-alice", display_name: "Alice's own", visibility: "restricted", personal_member_id: "alice",
        sources: [{ id: "person-alice", kind: "other" }], groups: [], readers: [{ kind: "token", id: "alice-claude", name: "alice-claude", member: "alice", via: "grant" }] },
      { id: "work", display_name: "Work", visibility: "restricted", personal_member_id: null,
        sources: [{ id: "work-sharepoint", kind: "drive" }], groups: [], readers: [{ kind: "token", id: "claude-web", name: "claude-web", member: "tom", via: "grant" }] },
    ],
    sources: [
      { id: "default", kind: "other", collection_id: "personal", also: [CLI] }, { id: "me-mail", kind: "mailbox", collection_id: "personal", also: [CLI] },
      { id: "person-alice", kind: "other", collection_id: "personal-alice", also: [] }, { id: "work-sharepoint", kind: "drive", collection_id: "work", also: [CLI] },
      { id: "inbox", kind: "mailbox", collection_id: null, also: [CLI] },
    ],
    groups: [{ id: "team", display_name: "Everyone" }],
    members: [{ id: "alice", display_name: "Alice" }, { id: "tom", display_name: "Tom" }],
    credentials: [
      CRED({ id: "alice-claude", name: "alice-claude", member: "alice", mode: "selected", grants: ["personal-alice"], ceiling: ["personal-alice"],
        reads: [{ collection: "personal-alice", via: "grant" }] }),
      CRED({ id: "chatgpt", name: "chatgpt", member: "tom", mode: "all_open", ceiling: ["personal", "work"], reads: [{ collection: "personal", via: "open" }] }),
      CRED({ id: "claude-web", name: "claude-web", member: "tom", mode: "all_open", grants: ["work"], ceiling: ["personal", "work"],
        reads: [{ collection: "personal", via: "open" }, { collection: "work", via: "grant" }] }),
      CRED({ id: "cli", name: "cli", member: null, unscoped: true, mode: null, ceiling: ["personal", "work"] }),
      CRED({ id: "empty-key", name: "empty-key", member: "tom", mode: "selected", ceiling: ["personal", "work"] }),
      CRED({ id: "no-scope", name: "no-scope", member: "tom", mode: null, grants: ["work"], ceiling: ["personal", "work"] }),
    ],
    last_change: { actor: "admin", via: "admin_api", action: "grant", at: "2026-11-09 11:58:00+00" },
  };
}

export const legacyScenario = (): Json => ({ ...switchedScenario(), model: "legacy", collections: [], credentials: [] });

export const collections: CollectionsState & { reset(overview: Json): void } = {
  overview: legacyScenario(),
  posts: [],
  reset(overview: Json) {
    this.overview = overview;
    this.posts = [];
  },
};

const GRANT_RE = /^\/admin\/api\/collections\/([^/]+)\/(grant|revoke|visibility)$/;

/** Answers a Collections route, or null for a path it does not own. */
export async function collectionsRoute(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === "/admin/api/collections" && request.method === "GET") return Response.json(collections.overview);
  const who = /^\/admin\/api\/sources\/([^/]+)\/who-can-read$/.exec(path);
  if (who) {
    return Response.json(who[1] === "work-sharepoint"
      ? { source_id: "work-sharepoint", model: "collections", known: true, collection: "work",
        members: [{ id: "tom", via: "owner", groups: [] }], credentials: [{ kind: "token", id: "claude-web", name: "claude-web", member: "tom", via: "grant" }] }
      : { source_id: who[1], model: "collections", known: true, collection: null, members: [], credentials: [] });
  }
  const owned = path === "/admin/api/collections" || GRANT_RE.test(path) || path.startsWith("/admin/api/credentials/");
  if (!owned || request.method !== "POST") return null;
  const body = (await request.json().catch(() => ({}))) as Json;
  collections.posts.push({ path, body });
  const grant = GRANT_RE.exec(path);
  const target = grant?.[1] === "work" ? "work-sharepoint" : "default";
  const grantee = (body.grantee ?? {}) as Json;
  const reader = grantee.kind === "group" ? { kind: "member", id: "alice", member: "alice" } : { kind: grantee.kind ?? "token", id: grantee.id ?? "chatgpt", member: "tom" };
  const diff = { revision: 7, known: true, gain: grant?.[2] === "revoke" ? [] : [{ ...reader, sources: [target] }], lose: grant?.[2] === "revoke" ? [{ ...reader, sources: [target] }] : [] };
  return Response.json({ ok: true, dry_run: body.dry_run === true, diff });
}

import { ApiError, expectOk, passkeyFetch } from "./lib/passkey-fetch.ts";

// Calls behind the Collections page, a credential's "Reads" section, a
// source's collection chip and "Who can read" drawer
// (src/http/admin-collections.ts, src/http/admin-access.ts). A change is
// always previewed first (dry_run) and applied at the revision the preview
// returned; one that widens a read needs a step-up: wrap it in withReauth.

export type CredentialKind = "token" | "client" | "enrollment";
export type GranteeKind = "group" | CredentialKind;
export type ScopeMode = "all_open" | "selected";

export interface CollectionView {
  id: string;
  display_name: string;
  visibility: "open" | "restricted";
  personal_member_id: string | null;
  sources: Array<{ id: string; kind: string }>;
  groups: string[];
  readers: Array<{ kind: CredentialKind; id: string; name: string; via: "open" | "grant" }>;
}

export interface CredentialReadsView {
  kind: CredentialKind;
  id: string;
  name: string;
  member: string | null;
  /** Its grant names no source: outside collections, it reads everything. */
  unscoped: boolean;
  /** null: no scope row, so it reads nothing through collections. */
  mode: ScopeMode | null;
  grants: string[];
  /** The collections its member may read; nothing outside it can be granted. */
  ceiling: string[];
  reads: Array<{ collection: string; via: "open" | "grant" }>;
}

export interface CollectionsOverview {
  model: "legacy" | "collections";
  revision: number;
  known: boolean;
  reason?: string;
  owner: string | null;
  owner_reads_members: boolean;
  collections: CollectionView[];
  sources: Array<{ id: string; kind: string; collection_id: string | null }>;
  groups: Array<{ id: string; display_name: string | null }>;
  members: Array<{ id: string; display_name: string | null }>;
  credentials: CredentialReadsView[];
  last_change: { actor: string; via: string; action: string; at: string } | null;
}

/** One reader a change widens or narrows: a credential, or a member's own app and chat. */
export interface ReaderChangeRef {
  kind: CredentialKind | "member";
  id: string;
  member: string | null;
  sources: string[];
}

export interface AccessDiff {
  revision: number;
  known: boolean;
  /** The change widens by intent (a grant, an opening): applying asks for the passkey even when nobody gains today. */
  widens?: true;
  gain: ReaderChangeRef[];
  lose: ReaderChangeRef[];
}

export interface WhoCanReadView {
  source_id: string;
  model: "legacy" | "collections";
  known: boolean;
  reason?: string;
  collection?: string | null;
  members?: Array<{ id: string; via: "owner" | "personal" | "group"; groups: string[] }>;
  credentials?: Array<{ kind: CredentialKind; id: string; name: string; member: string | null; via: "open" | "grant" }>;
  /** Keys whose grant names no source: outside collections, they may read every source. */
  unscoped?: string[];
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await passkeyFetch<T>(path, init);
  if (r.status === 401) {
    window.location.hash = "#login";
    throw new ApiError("unauthorized", 401, r.body as Record<string, unknown>);
  }
  return expectOk(r);
}

const post = (body: unknown): RequestInit => ({ method: "POST", body: JSON.stringify(body) });
const seg = encodeURIComponent;

/** A change the page previews and then applies: the same body, dry run first, then at the preview's revision. */
export interface CollectionChange {
  path: string;
  body: Record<string, unknown>;
}

export const collectionsApi = {
  overview: () => call<CollectionsOverview>("/admin/api/collections"),
  create: (id: string, displayName: string, visibility: "open" | "restricted") =>
    call<unknown>("/admin/api/collections", post({ id, display_name: displayName, visibility })),
  whoCanRead: (sourceId: string) => call<WhoCanReadView>(`/admin/api/sources/${seg(sourceId)}/who-can-read`),
  preview: (c: CollectionChange) => call<{ diff: AccessDiff }>(c.path, post({ ...c.body, dry_run: true })).then((r) => r.diff),
  apply: (c: CollectionChange, revision: number) => call<{ diff: AccessDiff }>(c.path, post({ ...c.body, expected_revision: revision })).then((r) => r.diff),

};

export const changes = {
  visibility: (collection: string, visibility: "open" | "restricted"): CollectionChange =>
    ({ path: `/admin/api/collections/${seg(collection)}/visibility`, body: { visibility } }),
  grant: (collection: string, kind: GranteeKind, id: string, on: boolean): CollectionChange =>
    ({ path: `/admin/api/collections/${seg(collection)}/${on ? "grant" : "revoke"}`, body: { grantee: { kind, id } } }),
  reads: (kind: CredentialKind, id: string, mode: ScopeMode, collections: string[]): CollectionChange =>
    ({ path: `/admin/api/credentials/${kind}/${seg(id)}/mode`, body: { mode, collections } }),
  place: (sourceId: string, collection: string | null): CollectionChange =>
    ({ path: `/admin/api/sources/${seg(sourceId)}/place`, body: { collection_id: collection } }),
};

/** How a reader is named in a preview: "claude-web (tom's chat)" or "alice's own Memrain app and chat". */
export function readerLabel(r: ReaderChangeRef, names: ReadonlyMap<string, string> = new Map()): string {
  if (r.kind === "member") return `${r.id}'s own Memrain app and chat`;
  const name = names.get(`${r.kind}:${r.id}`) ?? r.id;
  return r.member === null ? name : `${name} (${r.member}'s chat)`;
}

/**
 * The words the owner sees for who sees a collection: an open one is
 * "Automatic" (every chat set to see all automatic collections, whose member
 * may use it, sees it, now and later; the owner's new chats start that way), a restricted one "Only
 * chats I pick" (chats it is ticked for). Not "all chats": a chat set to
 * ticked collections only does not see an open one.
 */
export const AUTOMATIC = "Automatic";
export const PICKED_CHATS = "Only chats I pick";
export const visibilityText = (v: CollectionView["visibility"]) => (v === "open" ? AUTOMATIC : PICKED_CHATS);

/** "1 source" / "9 sources". */
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The error a collections change can end with, in words; a moved revision is the caller's to explain. */
export function collectionsErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === "reauth_required") return "Confirm with your passkey to make this change.";
    if (e.code === "cooldown") return "A passkey added in the last 24 hours cannot change access yet.";
    if (e.code === "access_model_legacy") return "Memrain could not read how this brain shares sources, so nothing was changed.";
    if (e.code === "preview_unknown") return "Memrain could not check who this affects, so nothing was changed. Try again.";
    const message = e.body["message"];
    return typeof message === "string" && message !== "" ? message : e.code;
  }
  return e instanceof Error ? e.message : String(e);
}

export const isMoved = (e: unknown) => e instanceof ApiError && e.status === 409 && e.code === "revision_conflict";

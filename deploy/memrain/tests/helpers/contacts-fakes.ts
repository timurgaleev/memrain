/**
 * Recorded address books for the contacts connector tests: Google's People
 * API (`people.connections.list` with `pageToken`, `syncToken`, a deleted
 * contact as `metadata.deleted`, and an expired token as 410 or as 400 with
 * reason EXPIRED_SYNC_TOKEN) and Graph's `GET /me/contacts` paged by
 * `@odata.nextLink`, shaped after the documented resources. OAuth, userinfo
 * and Graph /me are answered by the existing fakes. Nothing leaves the
 * process; every request is recorded.
 */
import type { FetchFn } from "../../src/core/connectors/client.ts";
import { googleFetch, type GoogleWorld } from "./google-calendar-fake.ts";
import { GRAPH_ACCESS_TOKEN, graphFetch, type GraphWorld } from "./graph-calendar-fake.ts";
import { GOOGLE_ACCESS_TOKEN } from "./google-calendar-fake.ts";

type Json = Record<string, unknown>;

export interface FakePerson {
  id: string;
  name?: string;
  emails?: string[];
  phones?: string[];
  org?: string;
  deleted?: boolean;
  /** When the card last changed. */
  updated?: string;
  /** An address the card only inherits from a linked Google account. */
  linkedEmail?: string;
}

export function person(p: FakePerson): Json {
  return {
    resourceName: `people/${p.id}`,
    etag: `%E${p.id}${(p.emails ?? []).join("")}${p.deleted ? "x" : ""}`,
    metadata: { sources: [{ type: "CONTACT", id: p.id, updateTime: p.updated ?? "2026-12-01T10:00:00Z" }], ...(p.deleted ? { deleted: true } : {}) },
    ...(p.name ? { names: [{ displayName: p.name, metadata: { primary: true } }] } : {}),
    emailAddresses: [
      ...(p.emails ?? []).map((value) => ({ value, metadata: { source: { type: "CONTACT" } } })),
      ...(p.linkedEmail ? [{ value: p.linkedEmail, metadata: { source: { type: "PROFILE" } } }] : []),
    ],
    phoneNumbers: (p.phones ?? []).map((value) => ({ value, metadata: { source: { type: "CONTACT" } } })),
    ...(p.org ? { organizations: [{ name: p.org, metadata: { primary: true } }] } : {}),
  };
}

export interface PeopleWorld {
  /** Answer for one `connections.list` request, given its query. */
  connections: (query: URLSearchParams) => { status: number; body: Json };
  /** Answer for `people.get`; by default Google has no such contact. */
  person?: (resourceName: string) => { status: number; body: Json };
  grantedScope?: string;
  calls: Array<{ url: URL }>;
}

export const EXPIRED_410 = { status: 410, body: { error: { code: 410, message: "Sync token is expired. Clear local cache and retry call without the sync token.", status: "GONE" } } };
export const EXPIRED_400 = {
  status: 400,
  body: { error: { code: 400, message: "Sync token is expired.", status: "FAILED_PRECONDITION",
    details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "EXPIRED_SYNC_TOKEN", domain: "people.googleapis.com" }] } },
};

export function peopleFetch(world: PeopleWorld): FetchFn {
  const oauth = googleFetch({ calls: [], events: () => "eventsDelta", ...(world.grantedScope ? { grantedScope: world.grantedScope } : {}) } as GoogleWorld);
  return async (raw, init) => {
    const url = new URL(raw);
    if (url.origin !== "https://people.googleapis.com") return oauth(raw, init);
    world.calls.push({ url });
    if (new Headers(init.headers).get("authorization") !== `Bearer ${GOOGLE_ACCESS_TOKEN}`) return Response.json({ error: { code: 401 } }, { status: 401 });
    const a = url.pathname === "/v1/people/me/connections"
      ? world.connections(url.searchParams)
      : world.person?.(url.pathname.slice("/v1/".length)) ?? { status: 404, body: { error: { code: 404, status: "NOT_FOUND" } } };
    return Response.json(a.body, { status: a.status });
  };
}

export interface FakeGraphContact {
  id: string;
  name?: string;
  emails?: string[];
  mobile?: string;
  business?: string[];
  company?: string;
}

export function graphContact(c: FakeGraphContact): Json {
  return {
    id: c.id,
    changeKey: `ck-${c.id}-${(c.emails ?? []).join("")}`,
    displayName: c.name ?? null,
    emailAddresses: (c.emails ?? []).map((address) => ({ name: c.name ?? null, address })),
    businessPhones: c.business ?? [],
    homePhones: [],
    mobilePhone: c.mobile ?? null,
    companyName: c.company ?? null,
    jobTitle: null,
    lastModifiedDateTime: "2026-12-01T10:00:00Z",
  };
}

export interface GraphContactsWorld {
  /** Answer for `GET /v1.0/me/contacts`, given its query (a next link carries `$skip`). */
  contacts: (query: URLSearchParams) => { status: number; body: Json };
  grantedScope?: string;
  calls: Array<{ url: URL }>;
}

export function graphContactsFetch(world: GraphContactsWorld): FetchFn {
  const base = graphFetch({ calls: [], delta: () => ({ status: 404, body: {} }), ...(world.grantedScope ? { grantedScope: world.grantedScope } : {}) } as GraphWorld);
  return async (raw, init) => {
    const url = new URL(raw);
    if (url.origin !== "https://graph.microsoft.com" || url.pathname !== "/v1.0/me/contacts") return base(raw, init);
    world.calls.push({ url });
    if (new Headers(init.headers).get("authorization") !== `Bearer ${GRAPH_ACCESS_TOKEN}`) return Response.json({ error: { code: "InvalidAuthenticationToken" } }, { status: 401 });
    const a = world.contacts(url.searchParams);
    return Response.json(a.body, { status: a.status });
  };
}

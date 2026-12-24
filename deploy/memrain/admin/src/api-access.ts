import { ApiError, expectOk, passkeyFetch } from "./lib/passkey-fetch.ts";
import type { ReaderChange, SharingView, SourceFlag } from "./lib/access.ts";

// Calls behind the Access page. A 401 goes to sign-in like every panel call;
// any other refusal keeps its code and body (ApiError), so withReauth can
// answer reauth_required and the page can show the server's own message.
async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await passkeyFetch<T>(path, init);
  if (r.status === 401) {
    window.location.hash = "#login";
    throw new ApiError("unauthorized", 401, r.body as Record<string, unknown>);
  }
  return expectOk(r);
}

const post = (body: unknown = {}): RequestInit => ({ method: "POST", body: JSON.stringify(body) });
const source = (id: string, action: string) => `/admin/api/sources/${encodeURIComponent(id)}/${action}`;

export const accessApi = {
  sharing: () => call<SharingView>("/admin/api/sharing"),
  /** Who would start or stop reading the source if the flag were set to `on`. */
  readers: (sourceId: string, flag: SourceFlag, on: boolean) =>
    call<ReaderChange>(`${source(sourceId, "readers")}?flag=${flag}&on=${String(on)}`),
  /**
   * Owner-only off and federated on need a passkey step-up: run inside withReauth. `preview` is the fingerprint the
   * readers preview returned: a save whose preview no longer holds is refused (409 revision_conflict).
   */
  setFlag: (sourceId: string, flag: SourceFlag, on: boolean, preview: string) =>
    call<unknown>(source(sourceId, `${flag === "owner_only" ? "owner-only" : "federated"}/${on ? "on" : "off"}`), post({ expected_preview: preview })),
  /** The sources marked private on purpose. */
  privateSources: () => call<{ private: Array<{ id: string; kind: string }> }>("/admin/api/sources/unread"),
  setPrivate: (sourceId: string, on: boolean) => call<unknown>(source(sourceId, "private-ok"), on ? post() : { method: "DELETE" }),
};

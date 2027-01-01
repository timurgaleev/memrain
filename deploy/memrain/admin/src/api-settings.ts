import { ApiError, expectOk, passkeyFetch } from "./lib/passkey-fetch.ts";
import { adminSession } from "./lib/return-to.ts";
import type { SettingChangeBody, SettingsAuditEntry, SettingsReport, SettingWriteResult } from "./lib/settings.ts";

// Calls behind the Settings page (http/admin-settings.ts).
async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await passkeyFetch<T>(path, init);
  if (r.status === 401) {
    adminSession.ended();
    throw new ApiError("unauthorized", 401, r.body as Record<string, unknown>);
  }
  return expectOk(r);
}

export interface SaveOutcome {
  ok: boolean;
  results: SettingWriteResult[];
  /** Saved, but something that goes with it did not happen yet. */
  warning?: string;
}

export const settingsApi = {
  list: (signal?: AbortSignal) => call<SettingsReport>("/admin/api/settings", signal ? { signal } : undefined),
  /**
   * One all-or-nothing batch. A refused batch (400/409 with per-key results)
   * resolves with ok false; reauth_required, cooldown and other failures throw
   * typed, so withReauth can step up and retry.
   */
  save: async (changes: SettingChangeBody[]): Promise<SaveOutcome> => {
    const r = await passkeyFetch<SaveOutcome>("/admin/api/settings", { method: "POST", body: JSON.stringify({ changes }) });
    if (r.status === 401) {
      adminSession.ended();
      throw new ApiError("unauthorized", 401, r.body as unknown as Record<string, unknown>);
    }
    if ((r.status === 400 || r.status === 409) && Array.isArray(r.body.results)) return r.body;
    return expectOk(r);
  },
  /** Restart Memrain (step-up). Refusals throw ApiError with the code and retry_after_s in the body. */
  restart: () =>
    call<{ request_id: string; pending: string[] }>("/admin/api/system/restart", { method: "POST", body: "{}" }),
  audit: (opts: { cursor?: string | null; key?: string }, signal?: AbortSignal) => {
    const q = new URLSearchParams();
    if (opts.cursor) q.set("cursor", opts.cursor);
    if (opts.key) q.set("key", opts.key);
    const qs = q.toString();
    return call<{ entries: SettingsAuditEntry[]; next_cursor: string | null }>(
      `/admin/api/settings/audit${qs ? `?${qs}` : ""}`,
      signal ? { signal } : undefined,
    );
  },
};

/**
 * The admin Settings page's data and writes, behind handleAdminApi's operator
 * session, same-origin check and cooldown.
 *
 *   GET  /admin/api/settings        every setting with its effective value and origin
 *                                   (core/settings-effective.ts); secrets as set/unset only.
 *                                   Lists a cap for every paid daemon and paid path even when
 *                                   unset, and the version stamp and safe-boot state for the
 *                                   page's System block
 *   POST /admin/api/settings        {changes: [{key, value|null, expected_revision}]}: one
 *                                   all-or-nothing batch through core/settings-write.ts.
 *                                   A batch with any key that costs money, picks a model or
 *                                   guards security needs a fresh passkey step-up, decided
 *                                   here from the registry, never from the request.
 *   GET  /admin/api/settings/audit  the change history, newest first (?cursor=&key=)
 *   GET  /admin/api/system          when this process started and whether a supervisor restarts it
 *   POST /admin/api/system/restart  restart Memrain (core/settings-boot.ts): a fresh passkey step-up
 *                                   (admin-api.ts), a supervisor to bring it back, and at most one per
 *                                   2 minutes and six per hour. 202 {request_id, pending}, then the
 *                                   process drains and exits; 409 not_supervised | in_flight, 429 +
 *                                   Retry-After rate_limited.
 */
import type { Engine } from "../core/engine/interface.ts";
import { canonicalKey, isRuntimeConfigKey, type RuntimeConfigRow } from "../core/runtime-config.ts";
import { bootState, dbConfigDisabled, loadRuntimeRows, resolveEffectiveSettings, runningStored } from "../core/settings-effective.ts";
import { listSettingsAudit, settingsStepUp, writeSettings, type SettingChange } from "../core/settings-write.ts";
import { requestRestart, requestSelfRestart, RESTART_EXIT_DELAY_MS, safeBootState, type SafeBootState } from "../core/settings-boot.ts";
import { listDaemons } from "../core/daemons/registry.ts";
import { daemonCapKey } from "../core/daemons/caps.ts";
import { PAID_PATH_ROLES, spendPathCapKey } from "../core/budget.ts";
import { keysAtInstallDefault } from "../core/fresh-install.ts";

// Every paid daemon's and paid path's cap, each with the default it runs at when unset.
function capDefaults(): Map<string, string> {
  const usd = (n: number | undefined) => (n === undefined ? "off" : String(n));
  const out = new Map<string, string>();
  for (const d of listDaemons().filter((x) => x.paid)) {
    out.set(daemonCapKey(d.name, "DAY"), usd(d.defaultCapUsdPerDay));
    out.set(daemonCapKey(d.name, "RUN"), usd(d.defaultCapUsdPerRun));
  }
  for (const role of PAID_PATH_ROLES) out.set(spendPathCapKey(role), "off");
  return out;
}

export function isAdminSettingsPath(p: string): boolean {
  return p === "/admin/api/settings" || p === "/admin/api/settings/audit" || p === "/admin/api/system" || p === "/admin/api/system/restart";
}

export interface AdminSettingsDeps {
  /** Whether the session holds a fresh passkey step-up (http/admin.ts). Unset: every step-up key is refused. */
  sessionFresh?: (req: Request) => Promise<boolean>;
  /** Signals this process to restart (default: requestSelfRestart). Tests pass a spy. */
  restartProcess?: () => void;
}

const MAX_CHANGES = 50;

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const notAllowed = (allow: string) => Response.json({ error: "method_not_allowed" }, { status: 405, headers: { allow } });

/** The request's changes, or a reason it is malformed. Every change must name the revision it was made against. */
function parseChanges(body: unknown): SettingChange[] | string {
  const raw = body && typeof body === "object" ? (body as { changes?: unknown }).changes : undefined;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_CHANGES) return `changes must list 1 to ${MAX_CHANGES} settings`;
  const out: SettingChange[] = [];
  for (const c of raw as unknown[]) {
    const o = c && typeof c === "object" ? c as Record<string, unknown> : {};
    const rev = o.expected_revision;
    if (typeof o.key !== "string" || (typeof o.value !== "string" && o.value !== null)) return "each change needs a key and a value (null to reset)";
    if (rev !== null && !(typeof rev === "number" && Number.isSafeInteger(rev) && rev >= 0)) {
      return "each change needs expected_revision: the revision it was made against, or null for no stored value";
    }
    out.push({ key: o.key, value: o.value, expectedRevision: rev });
  }
  if (new Set(out.map((c) => (isRuntimeConfigKey(c.key) ? canonicalKey(c.key) : c.key))).size !== out.length) return "a setting appears twice";
  return out;
}

async function postSettings(req: Request, engine: Engine, deps: AdminSettingsDeps): Promise<Response> {
  const changes = parseChanges(await req.json().catch(() => null));
  if (typeof changes === "string") return json({ error: "bad_request", message: changes }, 400);
  if (settingsStepUp(changes.map((c) => c.key)) && !((await deps.sessionFresh?.(req)) ?? false)) {
    return json({ error: "reauth_required" }, 403);
  }
  const out = await writeSettings(engine, changes, { via: "admin", who: "admin" });
  if (out.ok) return json(out);
  const status = out.results.some((r) => !r.ok && (r.error === "invalid" || r.error === "unknown")) ? 400 : 409;
  return json(out, status);
}

async function postRestart(engine: Engine, deps: AdminSettingsDeps): Promise<Response> {
  const boot = bootState();
  let pending: string[] = [];
  try {
    pending = resolveEffectiveSettings(boot.realEnv, await loadRuntimeRows(engine), runningStored(boot)).filter((s) => s.pendingRestart).map((s) => s.key);
  } catch {
    // The pending list only annotates the audit row.
  }
  const r = await requestRestart(engine, { supervised: boot.supervised, pending });
  if (!r.ok) {
    const headers: Record<string, string> = { "cache-control": "no-store" };
    if (r.retryAfterS !== undefined) headers["retry-after"] = String(r.retryAfterS);
    return Response.json({ error: r.error, ...(r.retryAfterS !== undefined ? { retry_after_s: r.retryAfterS } : {}) }, {
      status: r.error === "rate_limited" ? 429 : 409,
      headers,
    });
  }
  console.log(`[admin] restart requested (${r.requestId}); shutting down in ${RESTART_EXIT_DELAY_MS} ms`);
  const res = json({ request_id: r.requestId, pending }, 202);
  // The response leaves first; the drain then lets it finish.
  setTimeout(deps.restartProcess ?? requestSelfRestart, RESTART_EXIT_DELAY_MS);
  return res;
}

export async function handleAdminSettings(req: Request, url: URL, engine: Engine, deps: AdminSettingsDeps = {}): Promise<Response | null> {
  if (!isAdminSettingsPath(url.pathname)) return null;
  if (url.pathname === "/admin/api/system/restart") return req.method === "POST" ? postRestart(engine, deps) : notAllowed("POST");
  if (url.pathname === "/admin/api/settings" && req.method === "POST") return postSettings(req, engine, deps);
  if (req.method !== "GET") return notAllowed(url.pathname === "/admin/api/settings" ? "GET, POST" : "GET");
  const boot = bootState();
  if (url.pathname === "/admin/api/system") {
    return json({ started_at: boot.startedAt, boot_id: boot.bootId, supervised: boot.supervised, version: boot.realEnv.MEMRAIN_VERSION || "dev" });
  }
  if (url.pathname === "/admin/api/settings/audit") {
    const q = url.searchParams;
    return json(await listSettingsAudit(engine, {
      ...(q.get("cursor") ? { cursor: q.get("cursor")! } : {}),
      ...(q.get("key") ? { key: q.get("key")! } : {}),
    }));
  }
  let rows: RuntimeConfigRow[] | null = null;
  try {
    rows = await loadRuntimeRows(engine);
  } catch (e) {
    const raw = e && typeof e === "object" && "code" in e ? String(e.code) : "";
    console.error(`[admin] settings: stored settings unreadable (SQLSTATE ${/^[0-9A-Z]{5}$/.test(raw) ? raw : "unknown"}); answering from the environment and boot state`);
  }
  const caps = capDefaults();
  // Only labels a stored value: an unreadable history leaves the plain "changed here".
  const atInstall = rows === null ? new Set<string>() : await keysAtInstallDefault(engine).catch(() => new Set<string>());
  const settings = resolveEffectiveSettings(boot.realEnv, rows, runningStored(boot), [...caps.keys()])
    .map((s) => (caps.has(s.key) ? { ...s, default: caps.get(s.key)! } : s))
    .map((s) => (s.dbValue !== null && atInstall.has(s.key) ? { ...s, setAtInstall: true } : s));
  const database = rows === null ? "unavailable" : dbConfigDisabled(boot.realEnv) ? "disabled" : "ok";
  let safeBoot: SafeBootState | null = null;
  if (rows !== null) safeBoot = await safeBootState(engine).catch(() => null);
  return json({
    settings,
    pending: settings.filter((s) => s.pendingRestart).map((s) => s.key),
    process: { started_at: boot.startedAt, supervised: boot.supervised, version: boot.realEnv.MEMRAIN_VERSION || "dev" },
    database,
    safe_boot: safeBoot === null ? null : { safe_mode: safeBoot.safeMode, known_good_at: safeBoot.knownGoodAt, known_good_revision: safeBoot.knownGoodRevision },
  });
}

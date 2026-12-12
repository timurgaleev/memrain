/**
 * Lite carries no hosting code and no team management. The hosted build's
 * layers (the cloud entry point, the control plane, the extension hooks,
 * tenant admission and the page-room limit, the control-plane migrations) and
 * the team surfaces (offboarding and handover, invites, member passkeys and
 * web sessions, fact sharing, the team preflight, per-person spend, the member
 * admin routes and the member app under /app) are deleted, and nothing in the
 * server or the admin SPA may import them again. The member data layer and
 * every read-isolation module stay. The environment that only a hosted
 * deployment sets is read by the startup guard alone, which refuses to start
 * under it (tests/lite_boot_refusal.test.ts).
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const PKG = join(import.meta.dir, "..");
const SRC = join(PKG, "src");
const ADMIN_SRC = join(PKG, "admin", "src");

/** Hosting modules that must not exist, relative to src/. */
const DELETED = [
  "cloud", "control", "core/migrations-control", "core/migrations-control-down", "core/extension.ts",
  "core/tenant-guard.ts", "core/page-room.ts", "core/llm/bedrock-credentials.ts", "commands/tenant.ts",
];

/** Team modules that must not exist, relative to src/. */
const TEAM_DELETED = [
  "core/member-handover.ts", "core/member-offboarding.ts", "core/member-offboard-job.ts", "core/member-invites.ts",
  "core/member-passkeys.ts", "core/member-sessions.ts", "core/member-fact-share.ts", "core/team-preflight.ts",
  "core/spend-people.ts", "http/admin-members.ts",
];

/** An import specifier that reaches one of them, from anywhere. */
const FORBIDDEN_SPECIFIER = /(?:^|\/)(?:cloud|control)\/|(?:^|\/)(?:extension|tenant-guard|page-room)(?:\.ts)?$|migrations-control/;

/** An import specifier that reaches a team module or the member app (http/app.ts, http/app-*.ts). */
const FORBIDDEN_TEAM_SPECIFIER =
  /(?:^|\/)(?:member-handover|member-offboarding|member-offboard-job|member-invites|member-passkeys|member-sessions|member-fact-share|team-preflight|spend-people|admin-members)(?:\.ts)?$|(?:^|\/)http\/app(?:-[a-z-]+)?(?:\.ts)?$|^\.\/app(?:-[a-z-]+)?(?:\.ts)?$/;

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g;

/** The hosted-only variables; only the startup guard reads them. */
const HOSTED_ENV = /\bMEMRAIN_(?:TENANT_ID|CONTROL_URL)\b/;
const HOSTED_ENV_READ = /\benv(?:\??\.|\s*\[\s*["'])MEMRAIN_(?:TENANT_ID|CONTROL_URL)\b/;
const GUARD = "core/startup-guard.ts";
/** Files that only declare the names (env-only and never-stored lists, the key schema, generated docs). */
const DECLARES = new Set(["core/runtime-config.ts", "core/runtime-config-schema.ts", "core/settings-docs.generated.ts"]);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : /\.tsx?$/.test(p) ? [p] : [];
  });
}

const files = [...walk(SRC), ...walk(ADMIN_SRC)].map((p) => ({ path: p, rel: relative(SRC, p), text: readFileSync(p, "utf8") }));

describe("lite import gate", () => {
  // Value: protects=the hosting layers stay out of Lite; fails_when=one of them is restored;
  // why_new=Lite is cut from Pro minus hosting; seam=none
  it("every hosting module is gone", () => {
    expect(DELETED.filter((p) => existsSync(join(SRC, p)))).toEqual([]);
  });

  // Value: protects=no kept module or admin file reaches into hosting code; fails_when=an import names
  // cloud/, control/, the extension registry, tenant-guard, page-room or the control migrations;
  // why_new=those modules were deleted and their hooks inlined; seam=none
  it("no file under src/ or admin/src imports hosting code", () => {
    const violations = files.flatMap((f) =>
      [...f.text.matchAll(SPECIFIER)].map((m) => m[1]!).filter((s) => FORBIDDEN_SPECIFIER.test(s)).map((s) => `${f.rel} -> ${s}`));
    expect(violations).toEqual([]);
  });

  // Value: protects=the team surfaces stay out of Lite; fails_when=one of them, or any member-app route
  // module, is restored; why_new=Lite holds one member and keeps only the member data layer; seam=none
  it("every team module and the member app are gone", () => {
    expect(TEAM_DELETED.filter((p) => existsSync(join(SRC, p)))).toEqual([]);
    expect(readdirSync(join(SRC, "http")).filter((n) => /^app(?:-[a-z-]+)?\.ts$/.test(n))).toEqual([]);
  });

  // Value: protects=no kept module reaches into a team module or the member app; fails_when=an import names
  // one of them; why_new=those modules were deleted with their callers; seam=none
  it("no file under src/ imports a team module or the member app", () => {
    const violations = files.flatMap((f) =>
      [...f.text.matchAll(SPECIFIER)].map((m) => m[1]!)
        .filter((s) => FORBIDDEN_TEAM_SPECIFIER.test(s) && (f.rel.startsWith("http/") || !s.startsWith("./app")))
        .map((s) => `${f.rel} -> ${s}`));
    expect(violations).toEqual([]);
  });

  // Value: protects=a hosted deployment's variables can only refuse startup, never switch hosting
  // behaviour back on; fails_when=a module other than the guard reads MEMRAIN_TENANT_ID or
  // MEMRAIN_CONTROL_URL; why_new=the hosting code that read them was deleted; seam=none
  it("only the startup guard reads the hosted-only variables", () => {
    const named = files.filter((f) => f.rel !== GUARD && HOSTED_ENV.test(f.text));
    expect(named.filter((f) => !DECLARES.has(f.rel)).map((f) => f.rel)).toEqual([]);
    expect(named.filter((f) => HOSTED_ENV_READ.test(f.text)).map((f) => f.rel)).toEqual([]);
    expect(HOSTED_ENV.test(readFileSync(join(SRC, GUARD), "utf8"))).toBe(true);
  });
});

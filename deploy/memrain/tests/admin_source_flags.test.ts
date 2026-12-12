/**
 * A source's owner-only and federated flags, set from the admin's Access page:
 * the same core functions as `memrain sources owner-only|federate|unfederate`,
 * a preview of which live credentials gain or lose the source, a passkey
 * step-up for the widening direction, and an audit row.
 *
 * Value: protects=a stolen admin session can only narrow who reads a source (owner-only on, unfederate), the preview
 * names the credentials the verifier would actually stop or start serving the source to, and every change is
 * audited; fails_when=owner-only off or federate passes without a fresh passkey, the preview counts the owner's own key
 * as losing an owner-only source or misses an unscoped key, or a change leaves no audit row; why_new=no admin route set
 * these before; seam=handleAdminApi over PGLite with sessionFresh controlled per request; no_claim=the read paths'
 * own enforcement of the flags (tests/owner_only_sources.test.ts, tests/sources_federated.test.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { registerSource, setSourceFederated } from "../src/core/sources.ts";
import { addMember, bindCredential, type MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { adminAccessNeedsStepUp } from "../src/http/admin-access.ts";
import { readsExactly } from "./helpers/collections.ts";

const ORIGIN = "https://brain.example.test";
const OPS: MemberActor = { actor: "ops", via: "cli" };

let tmp: string;
let storage: Storage;

async function token(name: string, grant?: string[]): Promise<string> {
  const r = await storage.engine().query<{ id: number | string }>(
    `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ($1, $2, ARRAY['read','write'], $3::jsonb) RETURNING id`,
    [name, createHash("sha256").update(randomBytes(16)).digest("hex"), grant === undefined ? {} : { source_id: grant }],
  );
  return String(r.rows[0]!.id);
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-admin-source-flags-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const e = storage.engine();
  await registerSource(e, { id: "notes", kind: "other", pathPrefix: "notes/" });
  await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "mail/" });
  await setSourceFederated(e, "notes", false);
  // A key with no grant reads the default source only; a client whose grant names no source reads the federated ones.
  await token("laptop");
  const agent = (await new OAuthProvider({ engine: e }).registerClientManual("agent", ["client_credentials"], "read write")).clientId;
  await e.query(`UPDATE oauth_clients SET source_id = NULL, federated_read = '{}' WHERE client_id = $1`, [agent]);
  await token("scoped", ["notes"]);
  await token("work", ["mail"]);
  await token("phone", ["mail"]);
  await addMember(e, "owner", {}, OPS);
  await setOwner(e, "owner");
  await bindCredential(e, "owner", { kind: "token", id: "phone" }, OPS);
  // Each scoped key reads through collections exactly what its grant names.
  await readsExactly(e, { kind: "token", id: "scoped" }, ["notes"]);
  await readsExactly(e, { kind: "token", id: "work" }, ["mail"]);
  await readsExactly(e, { kind: "token", id: "phone" }, ["mail"]);
});
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function admin(method: string, path: string, fresh = true, opts: { publicBearer?: boolean } = {}): Promise<Response> {
  const req = new Request(`${ORIGIN}${path}`, {
    method,
    headers: { origin: ORIGIN, "content-type": "application/json" },
    ...(method === "POST" ? { body: "{}" } : {}),
  });
  const res = await handleAdminApi(req, new URL(req.url), {
    storage, publicUrl: ORIGIN, adminSessionId: () => "sess-1", requireAdmin: () => true, sessionFresh: async () => fresh, ...opts,
  });
  if (!res) throw new Error(`not handled: ${method} ${path}`);
  return res;
}

type Preview = { known: boolean; unchanged: boolean; gain: Array<{ name: string }>; lose: Array<{ name: string }> };
const names = (xs: Array<{ name: string }>) => xs.map((x) => x.name).sort();
async function preview(source: string, flag: string, on: boolean): Promise<Preview> {
  const res = await admin("GET", `/admin/api/sources/${source}/readers?flag=${flag}&on=${on}`);
  expect(res.status).toBe(200);
  return await res.json() as Preview;
}

async function flags(id: string): Promise<{ owner_only: boolean; federated: boolean }> {
  const r = await storage.engine().query<{ owner_only: boolean; federated: boolean }>(`SELECT owner_only, federated FROM sources WHERE id = $1`, [id]);
  return r.rows[0]!;
}

async function audit(source: string): Promise<unknown[]> {
  const r = await storage.engine().query<{ detail: unknown; via: string }>(
    `SELECT detail, via FROM access_rule_audit WHERE action = 'flag' AND source_id = $1 ORDER BY id`, [source]);
  return r.rows.map((x) => ({ via: x.via, ...(typeof x.detail === "string" ? JSON.parse(x.detail) : x.detail) as object }));
}

describe("source flags from the admin", () => {
  it("previews who gains and who loses a source when it is federated or not", async () => {
    const on = await preview("notes", "federated", true);
    expect(on).toMatchObject({ known: true, unchanged: false });
    // The client that names no source reads the federated sources; the key that names notes reads it either way.
    expect(names(on.gain)).toEqual(["agent"]);
    expect(on.lose).toEqual([]);
    expect((await preview("notes", "federated", false)).unchanged).toBe(true);
  });

  it("federates only with a fresh passkey, unfederates without one, and audits both", async () => {
    expect((await admin("POST", "/admin/api/sources/notes/federated/on", false)).status).toBe(403);
    expect((await flags("notes")).federated).toBe(false);
    const on = await admin("POST", "/admin/api/sources/notes/federated/on");
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ source_id: "notes", federated: true });
    expect(names((await preview("notes", "federated", false)).lose)).toEqual(["agent"]);
    expect((await admin("POST", "/admin/api/sources/notes/federated/off", false)).status).toBe(200);
    expect((await flags("notes")).federated).toBe(false);
    expect(await audit("notes")).toEqual([
      { via: "admin_api", setting: "federated", from: false, to: true },
      { via: "admin_api", setting: "federated", from: true, to: false },
    ]);
  });

  it("previews owner-only as closing the source to every key but the owner's", async () => {
    const on = await preview("mail", "owner_only", true);
    // The client that names no source never read the mailbox: federation does not open one to anyone but the owner.
    expect(names(on.lose)).toEqual(["work"]);
    expect(on.gain).toEqual([]);
  });

  it("turns owner-only on without a step-up and off only with one", async () => {
    expect((await admin("POST", "/admin/api/sources/mail/owner-only/on", false)).status).toBe(200);
    expect((await flags("mail")).owner_only).toBe(true);
    expect(names((await preview("mail", "owner_only", false)).gain)).toEqual(["work"]);
    expect((await admin("POST", "/admin/api/sources/mail/owner-only/off", false)).status).toBe(403);
    expect((await flags("mail")).owner_only).toBe(true);
    const off = await admin("POST", "/admin/api/sources/mail/owner-only/off");
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ source_id: "mail", owner_only: false });
    expect(await audit("mail")).toEqual([
      { via: "admin_api", setting: "owner_only", from: false, to: true },
      { via: "admin_api", setting: "owner_only", from: true, to: false },
    ]);
  });

  it("answers 404 for an unknown source and 400 for an unknown flag", async () => {
    expect((await admin("GET", "/admin/api/sources/nope/readers?flag=federated&on=true")).status).toBe(404);
    expect((await admin("POST", "/admin/api/sources/nope/owner-only/on")).status).toBe(404);
    expect((await admin("POST", "/admin/api/sources/nope/federated/off")).status).toBe(404);
    expect((await admin("GET", "/admin/api/sources/mail/readers?flag=archived&on=true")).status).toBe(400);
    expect((await admin("GET", "/admin/api/sources/mail/readers?flag=federated&on=maybe")).status).toBe(400);
  });

  it("counts the public bearer among those a federated source opens to", async () => {
    const e = storage.engine();
    await registerSource(e, { id: "wiki", kind: "other", pathPrefix: "wiki/" });
    await setSourceFederated(e, "wiki", false);
    expect(names((await preview("wiki", "federated", true)).gain)).toEqual(["agent"]);
    const res = await admin("GET", "/admin/api/sources/wiki/readers?flag=federated&on=true", true, { publicBearer: true });
    expect(names(((await res.json()) as Preview).gain)).toEqual(["agent", "public bearer"]);
  });

  it("counts no credential that names no source as a reader when the brain fails closed", async () => {
    const saved = process.env.MEMRAIN_TENANT_FAIL_CLOSED;
    process.env.MEMRAIN_TENANT_FAIL_CLOSED = "1";
    try {
      expect(names((await preview("wiki", "federated", true)).gain)).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.MEMRAIN_TENANT_FAIL_CLOSED;
      else process.env.MEMRAIN_TENANT_FAIL_CLOSED = saved;
    }
  });

  it("refuses owner-only off while the owner's own Slack reads into the source, and audits the refusal", async () => {
    const e = storage.engine();
    await registerSource(e, { id: "dm", kind: "chat", pathPrefix: "dm/" });
    await e.query(`UPDATE sources SET owner_only = true WHERE id = 'dm'`);
    await e.query(
      `INSERT INTO connector_accounts (id, source_id, provider, services, principal_ref, account_label, enabled)
       VALUES (gen_random_uuid(), 'dm', 'slack', ARRAY['slack_user'], 'admin:operator', 'me@example.test', true)`,
    );
    const res = await admin("POST", "/admin/api/sources/dm/owner-only/off");
    expect(res.status).toBe(409);
    expect((await flags("dm")).owner_only).toBe(true);
    const rows = await e.query<{ outcome: string }>(`SELECT outcome FROM access_rule_audit WHERE action = 'flag' AND source_id = 'dm'`);
    expect(rows.rows.map((r) => r.outcome)).toEqual(["refused"]);
  });

  it("asks for a step-up only in the widening direction", () => {
    expect(adminAccessNeedsStepUp("/admin/api/sources/mail/owner-only/off")).toBe(true);
    expect(adminAccessNeedsStepUp("/admin/api/sources/mail/federated/on")).toBe(true);
    expect(adminAccessNeedsStepUp("/admin/api/sources/mail/owner-only/on")).toBe(false);
    expect(adminAccessNeedsStepUp("/admin/api/sources/mail/federated/off")).toBe(false);
  });
});

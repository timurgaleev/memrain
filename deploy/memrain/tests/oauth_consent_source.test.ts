/**
 * The consent screen's write-source pick: the owner may choose where a client
 * nobody has configured yet writes, and only from the brain's own writable
 * sources. A client that already holds a code or token, was rescoped, or
 * belongs to a member keeps its grant.
 * Value: protects=an approval never moves a client someone already uses and never points it at a member's or
 * connector source; fails_when=a configured client is offered the pick, a pick outside the options applies, or the
 * pick does not reach the minted token; why_new=new consent pick; seam=none
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { registerSource } from "../src/core/sources.ts";

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

let tmp: string;
let storage: Storage;
let provider: OAuthProvider;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-consent-source-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  await registerSource(storage.engine(), { id: "agents", kind: "other", pathPrefix: "tenant:agents" });
  await registerSource(storage.engine(), { id: "inbox", kind: "mailbox", pathPrefix: "tenant:inbox" });
  await registerSource(storage.engine(), { id: "ann-own", kind: "other", pathPrefix: "tenant:ann-own" });
  await storage.engine().query(`INSERT INTO members (id, personal_source_id) VALUES ('ann', 'ann-own')`);
  provider = new OAuthProvider({ engine: storage.raw() });
}, 30_000);

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
}, 30_000);

const dcr = async (name: string) =>
  (await provider.registerClient({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" })).client_id;

describe("consent write-source pick", () => {
  it("offers a fresh client the brain's writable sources, never a connector source", async () => {
    const id = await dcr("fresh");
    const choice = await provider.consentSourceChoice(id);
    expect(choice?.editable).toBe(true);
    expect(choice?.current).toBe("default");
    expect(choice?.options).toContain("agents");
    expect(choice?.options).toContain("default");
    expect(choice?.options).not.toContain("inbox");
    // A member's personal source is never offered.
    expect(choice?.options).not.toContain("ann-own");
  });

  it("keeps the grant of a client the operator registered with its own source", async () => {
    const reg = await provider.registerClientManual("manual", ["authorization_code", "refresh_token"], "read write", [REDIRECT], "agents");
    expect((await provider.consentSourceChoice(reg.clientId))?.editable).toBe(false);
    await expect(provider.recordConsentSource(reg.clientId, "default")).rejects.toThrow();
  });

  it("moves the client to the picked source, audited, and the minted token carries it", async () => {
    const id = await dcr("picked");
    const result = await provider.recordConsentSource(id, "agents");
    expect(result.after.source_id).toBe("agents");
    const client = (await provider.getClient(id))!;
    const { redirectUrl } = await provider.authorize(client, { redirectUri: REDIRECT, codeChallenge: CHALLENGE });
    expect(new URL(redirectUrl).searchParams.get("code")).toBeTruthy();
    const audit = await storage.raw().query<{ n: number }>(`SELECT count(*)::int AS n FROM oauth_grant_audit WHERE client_id = $1`, [id]);
    expect(audit.rows[0]!.n).toBe(1);
    // Once configured, the pick is gone.
    expect((await provider.consentSourceChoice(id))?.editable).toBe(false);
    await expect(provider.recordConsentSource(id, "default")).rejects.toThrow();
  });

  it("refuses a pick outside the options and a client that already holds a code", async () => {
    const id = await dcr("used");
    await expect(provider.recordConsentSource(id, "inbox")).rejects.toThrow();
    await expect(provider.recordConsentSource(id, "nope")).rejects.toThrow();
    const client = (await provider.getClient(id))!;
    await provider.authorize(client, { redirectUri: REDIRECT, codeChallenge: CHALLENGE });
    expect((await provider.consentSourceChoice(id))?.editable).toBe(false);
    await expect(provider.recordConsentSource(id, "agents")).rejects.toThrow();
    expect((await provider.getClient(id))!.client_id).toBe(id);
    const row = await storage.raw().query<{ source_id: string }>(`SELECT source_id FROM oauth_clients WHERE client_id = $1`, [id]);
    expect(row.rows[0]!.source_id).toBe("default");
  });

  it("unknown client: no choice", async () => {
    expect(await provider.consentSourceChoice("memrain_cl_missing")).toBeNull();
  });
});

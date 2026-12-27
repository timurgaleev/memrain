/**
 * Fact extraction and the daily caps on a connector account, set from the
 * admin panel: the price preview, the CLI's refusals, a mandatory cap, the
 * passkey step-up for anything that can spend more, and the audit.
 *
 * Value: protects=paid extraction is switched on from the admin only behind the same guards as
 * `memrain connectors facts --enable` (quarantine gate, brain budget, priced model, non-calendar, external tier),
 * always with a cap in (0, 20], only after a fresh passkey, and never on a member's account; fails_when=the admin
 * skips a refusal the CLI enforces, accepts a missing or out-of-range cap, lets a stolen session turn extraction on
 * or raise a cap, or leaves no audit row; why_new=no admin route set these before; seam=handleAdminApi over PGLite
 * with sessionFresh controlled per request; no_claim=the cycle's own enforcement of the cap
 * (tests/connector_facts_phase.test.ts).
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { createAccount } from "../src/core/connectors/accounts.ts";
import { addMember } from "../src/core/members.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { setConnectorFacts } from "../src/core/connector-facts-settings.ts";

const ORIGIN = "https://brain.example.test";
const SAFE_ENV: Record<string, string> = { MEMRAIN_WRITE_GATE_ROWS: "quarantine", MEMRAIN_DAILY_BUDGET_USD: "3" };
const ENV_KEYS = ["MEMRAIN_WRITE_GATE_ROWS", "MEMRAIN_WRITE_GATE_EXTERNAL", "MEMRAIN_DAILY_BUDGET_USD", "MEMRAIN_FACTS_EXTRACTION"];
const BODY = "From: Alice Example. Acme Example signs the lease in May and opens a Lisbon office next spring. ".repeat(2);

let tmp: string;
let storage: Storage;
let saved: Record<string, string | undefined>;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-admin-facts-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const e = storage.engine();
  await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "/mail" });
  await registerSource(e, { id: "cal", kind: "calendar", pathPrefix: "/cal" });
  await registerSource(e, { id: "code", kind: "github", pathPrefix: "/code" });
  await registerSource(e, { id: "people", kind: "contacts", pathPrefix: "/people" });
  await registerSource(e, { id: "files", kind: "drive", pathPrefix: "/files" });
});
afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  Object.assign(process.env, SAFE_ENV);
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

async function admin(method: string, path: string, body?: unknown, fresh = true): Promise<Response> {
  const req = new Request(`${ORIGIN}${path}`, {
    method,
    headers: { origin: ORIGIN, "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const res = await handleAdminApi(req, new URL(req.url), {
    storage, publicUrl: ORIGIN, adminSessionId: () => "sess-1", requireAdmin: () => true, sessionFresh: async () => fresh,
  });
  if (!res) throw new Error(`not handled: ${method} ${path}`);
  return res;
}

let n = 0;
async function account(source = "mail", services = source === "files" ? ["drive"] : ["gmail"]): Promise<string> {
  n += 1;
  const a = await createAccount(storage.engine(), {
    sourceId: source, provider: services[0] === "sharepoint" ? "microsoft" : "google", services, principalRef: "admin:operator", accountLabel: `facts-${n}@example.test`,
  });
  return a.id;
}

async function mailPage(slug: string, accountId: string): Promise<void> {
  await putPage(storage, { slug, type: "connector-mail", allowAdHocType: true, markdown_body: `${BODY}Thread ${slug}.`, source_id: "mail" });
  await storage.engine().query(`INSERT INTO connector_items (account_id, external_id, page_slug) VALUES ($1, $2, $3)`, [accountId, `ext-${slug}`, slug]);
}

async function row(id: string): Promise<{ on: boolean; cap: number; spend: number; items: number }> {
  const r = await storage.engine().query<{ on: boolean; cap: string | number; spend: string | number; items: number }>(
    `SELECT facts_extraction AS on, facts_cap_usd_daily AS cap, spend_cap_usd_daily AS spend, item_cap_daily AS items
       FROM connector_accounts WHERE id = $1`, [id]);
  const x = r.rows[0]!;
  return { on: x.on, cap: Number(x.cap), spend: Number(x.spend), items: Number(x.items) };
}

async function audit(id: string, action: string): Promise<Array<Record<string, unknown>>> {
  const r = await storage.engine().query<{ detail: unknown }>(
    `SELECT detail FROM connector_audit WHERE account_id = $1 AND action = $2 ORDER BY id`, [id, action]);
  return r.rows.map((x) => (typeof x.detail === "string" ? JSON.parse(x.detail) : x.detail) as Record<string, unknown>);
}

const facts = (id: string) => `/admin/api/connectors/accounts/${id}/facts`;

describe("fact extraction on a connector account", () => {
  it("previews the price of a full pass and the refusal, and writes nothing", async () => {
    const id = await account();
    await mailPage(`mail/p-${id}-1`, id);
    await mailPage(`mail/p-${id}-2`, id);
    const res = await admin("GET", facts(id));
    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      account_id: id, facts_extraction: false, facts_cap_usd_daily: 0, member_owned: false, refusal: null, max_cap_usd: 20,
      spend_cap_usd_daily: 1, item_cap_daily: 5000,
    });
    const est = body.estimate as Record<string, number>;
    expect(est.eligible_pages).toBe(2);
    expect(est.est_usd_typical).toBeGreaterThan(0);
    expect(est.est_usd_worst).toBeGreaterThan(est.est_usd_typical!);
    expect(await row(id)).toMatchObject({ on: false, cap: 0 });

    delete process.env.MEMRAIN_DAILY_BUDGET_USD;
    expect(((await (await admin("GET", facts(id))).json()) as { refusal: string }).refusal).toContain("MEMRAIN_DAILY_BUDGET_USD");
  });

  it("needs a cap above 0 and at most 20 to turn on", async () => {
    const id = await account();
    for (const bad of [{ enable: true }, { enable: true, cap_usd: 0 }, { enable: true, cap_usd: 20.5 }, { enable: true, cap_usd: "1" },
      { enable: true, cap_usd: 0.123456 }, { enable: "yes", cap_usd: 1 }, {}]) {
      expect({ bad, status: (await admin("POST", facts(id), bad)).status }).toEqual({ bad, status: 400 });
    }
    expect(await row(id)).toMatchObject({ on: false, cap: 0 });
  });

  it("refuses to turn on without a fresh passkey", async () => {
    const id = await account();
    const res = await admin("POST", facts(id), { enable: true, cap_usd: 0.5 }, false);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "reauth_required" });
    expect(await row(id)).toMatchObject({ on: false, cap: 0 });
  });

  it("gives the CLI's refusals: no budget, outside rows not quarantined, a calendar account", async () => {
    const id = await account();
    delete process.env.MEMRAIN_DAILY_BUDGET_USD;
    let res = await admin("POST", facts(id), { enable: true, cap_usd: 1 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "refused" });
    process.env.MEMRAIN_DAILY_BUDGET_USD = "3";
    process.env.MEMRAIN_WRITE_GATE_EXTERNAL = "flag";
    res = await admin("POST", facts(id), { enable: true, cap_usd: 1 });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { refusal: string }).refusal).toContain("MEMRAIN_WRITE_GATE_ROWS=quarantine");
    delete process.env.MEMRAIN_WRITE_GATE_EXTERNAL;
    const cal = await account("cal");
    res = await admin("POST", facts(cal), { enable: true, cap_usd: 1 });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { refusal: string }).refusal).toContain("calendar");
    expect(await row(id)).toMatchObject({ on: false, cap: 0 });
    expect(await row(cal)).toMatchObject({ on: false, cap: 0 });
  });

  // Value: protects=a file account is offered facts like a mailbox is; fails_when=the panel or the list still refuses it.
  it("offers a file account the switch", async () => {
    const id = await account("files");
    expect(await (await admin("GET", facts(id))).json()).toMatchObject({ refusal: null, facts_extraction: false });
    const list = await (await admin("GET", "/admin/api/connectors?q=facts-")).json() as { accounts: Array<{ id: string; facts_unavailable: string | null }> };
    expect(list.accounts.find((a) => a.id === id)!.facts_unavailable).toBeNull();
    expect((await admin("POST", facts(id), { enable: true, cap_usd: 1, documents: true })).status).toBe(200);
    expect(await row(id)).toMatchObject({ on: true, cap: 1 });
  });

  // Value: protects=SharePoint documents are not offered for facts while an unticked site cannot be told; fails_when=
  // the switch turns on and reads nothing, or the reason is missing.
  it("does not offer an account that reads only SharePoint", async () => {
    const id = await account("files", ["sharepoint"]);
    expect(((await (await admin("GET", facts(id))).json()) as { refusal: string }).refusal).toContain("SharePoint");
    expect((await admin("POST", facts(id), { enable: true, cap_usd: 1, documents: true })).status).toBe(409);
    expect((await row(id)).on).toBe(false);
  });

  // Value: protects=an account whose items are never read for facts says so instead of offering a paid switch;
  // fails_when=a GitHub or contacts account shows the switch, or can be turned on; why_new=only calendars and
  // SharePoint were covered; seam=none
  it("does not offer a GitHub or a contacts account", async () => {
    for (const [source, services, why] of [
      ["code", ["github"], "issues and pull requests are not read for facts; they stay searchable"],
      ["people", ["google_contacts"], "contacts are not read for facts; they stay searchable"],
    ] as const) {
      const id = await account(source, [...services]);
      const list = await (await admin("GET", "/admin/api/connectors?q=facts-")).json() as { accounts: Array<{ id: string; facts_unavailable: string | null }> };
      expect(list.accounts.find((a) => a.id === id)!.facts_unavailable).toBe(why);
      expect((await admin("POST", facts(id), { enable: true, cap_usd: 1 })).status).toBe(409);
      expect((await row(id)).on).toBe(false);
    }
  });

  // Value: protects=an approval given for messages never turns on reading documents, nor the other way round;
  // fails_when=a dialog left open while the account's source changed kind still switches it on.
  it("refuses an approval given for what the account no longer holds", async () => {
    const files = await account("files");
    const mail = await account();
    expect(await (await admin("GET", facts(files))).json()).toMatchObject({ documents: true });
    expect(await (await admin("GET", facts(mail))).json()).toMatchObject({ documents: false });
    for (const [id, body] of [[files, {}], [files, { documents: false }], [mail, { documents: true }]] as const) {
      const res = await admin("POST", facts(id), { enable: true, cap_usd: 1, ...body });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { refusal: string }).refusal).toContain("open it again");
      expect((await row(id)).on).toBe(false);
    }
  });

  it("turns on with a cap, audits it, and turns off without a step-up", async () => {
    const id = await account();
    const on = await admin("POST", facts(id), { enable: true, cap_usd: 0.5 });
    expect(on.status).toBe(200);
    expect(await on.json()).toMatchObject({ ok: true, facts_extraction: true, facts_cap_usd_daily: 0.5 });
    expect(await row(id)).toMatchObject({ on: true, cap: 0.5 });

    // Lowering the cap narrows spend: no step-up. Raising it does need one.
    expect((await admin("POST", facts(id), { enable: true, cap_usd: 0.25 }, false)).status).toBe(200);
    expect((await admin("POST", facts(id), { enable: true, cap_usd: 2 }, false)).status).toBe(403);
    expect(await row(id)).toMatchObject({ on: true, cap: 0.25 });

    const off = await admin("POST", facts(id), { enable: false }, false);
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({ ok: true, facts_extraction: false });
    expect((await row(id)).on).toBe(false);

    expect(await audit(id, "account_facts")).toEqual([
      { provider: "google", facts_extraction: { from: false, to: true }, facts_cap_usd_daily: { from: 0, to: 0.5 } },
      { provider: "google", facts_extraction: { from: true, to: true }, facts_cap_usd_daily: { from: 0.5, to: 0.25 } },
      { provider: "google", facts_extraction: { from: true, to: false }, facts_cap_usd_daily: { from: 0.25, to: 0.25 } },
    ]);
  });

  it("does not turn extraction on for a member's account, but turns it off", async () => {
    await addMember(storage.engine(), "alice", {}, { actor: "test", via: "cli" });
    const id = await account();
    await storage.engine().query(`UPDATE connector_accounts SET member_id = 'alice', facts_extraction = true, facts_cap_usd_daily = 1 WHERE id = $1`, [id]);
    const view = await (await admin("GET", facts(id))).json() as Record<string, unknown>;
    expect(view.member_owned).toBe(true);
    const res = await admin("POST", facts(id), { enable: true, cap_usd: 1 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "member_source" });
    expect((await admin("POST", facts(id), { enable: false })).status).toBe(200);
    expect(await row(id)).toMatchObject({ on: false });
  });

  it("answers 404 for an unknown account and 400 for a malformed id", async () => {
    expect((await admin("GET", facts(crypto.randomUUID()))).status).toBe(404);
    expect((await admin("POST", facts(crypto.randomUUID()), { enable: false })).status).toBe(404);
    expect((await admin("GET", facts("not-a-uuid"))).status).toBe(400);
  });

  it("lists each account's fact extraction state with the accounts", async () => {
    const id = await account();
    await admin("POST", facts(id), { enable: true, cap_usd: 1.5 });
    const list = await (await admin("GET", "/admin/api/connectors")).json() as { accounts: Array<Record<string, unknown>> };
    expect(list.accounts.find((a) => a.id === id)).toMatchObject({ facts_extraction: true, facts_cap_usd_daily: 1.5 });
  });
});

describe("the facts switch decides against the locked row", () => {
  const who = { actor: "admin", via: "admin_api" } as const;
  it("refuses to widen without a fresh passkey, judged on the row as it is when written", async () => {
    const id = await account();
    expect(await setConnectorFacts(storage, id, { enable: true, capUsd: 1 }, who, process.env, { fresh: false }))
      .toEqual({ ok: false, code: "reauth_required" });
    await storage.engine().query(`UPDATE connector_accounts SET facts_extraction = true, facts_cap_usd_daily = 2 WHERE id = $1`, [id]);
    expect(await setConnectorFacts(storage, id, { enable: true, capUsd: 1 }, who, process.env, { fresh: false })).toMatchObject({ ok: true });
    // Lowered meanwhile to 1: putting it back to 2 is a raise again.
    expect(await setConnectorFacts(storage, id, { enable: true, capUsd: 2 }, who, process.env, { fresh: false }))
      .toEqual({ ok: false, code: "reauth_required" });
    expect(await row(id)).toMatchObject({ on: true, cap: 1 });
  });

  it("refuses to turn a member's account on when asked to", async () => {
    const id = await account();
    await storage.engine().query(`UPDATE connector_accounts SET member_id = 'alice' WHERE id = $1`, [id]);
    expect(await setConnectorFacts(storage, id, { enable: true, capUsd: 1 }, who, process.env, { fresh: true, refuseMemberOwned: true }))
      .toEqual({ ok: false, code: "member_source" });
    expect((await row(id)).on).toBe(false);
  });
});

describe("daily caps on a connector account", () => {
  it("raising a cap needs a fresh passkey; lowering one does not", async () => {
    const id = await account();
    const caps = `/admin/api/connectors/${id}/caps`;
    expect((await admin("PATCH", caps, { spend_cap_usd_daily: 2 }, false)).status).toBe(403);
    expect((await admin("PATCH", caps, { item_cap_daily: 6000 }, false)).status).toBe(403);
    expect(await row(id)).toMatchObject({ spend: 1, items: 5000 });
    expect((await admin("PATCH", caps, { spend_cap_usd_daily: 0.5, item_cap_daily: 100 }, false)).status).toBe(200);
    expect((await admin("PATCH", caps, { spend_cap_usd_daily: 2 })).status).toBe(200);
    expect(await row(id)).toMatchObject({ spend: 2, items: 100 });
  });
});

describe("admin mail tiers control", () => {
  // Value: protects=the Connections page's bulk mail control saves through the account's config and the account list
  // shows it; fails_when=the route stops validating the value, writes to a non-mail account or one a Pro member connected, or the list
  // stops reporting the setting; why_new=the setting is new; seam=none (the real admin API handler).
  it("saves record or none on the owner's mail account and shows it in the account list", async () => {
    const id = await account();
    const path = `/admin/api/connectors/accounts/${id}/mail-tiers`;
    expect(await (await admin("GET", path)).json()).toEqual({ account_id: id, mail_tiers: "record" });
    expect((await admin("POST", path, { mail_tiers: "drop" })).status).toBe(400);
    const saved = await admin("POST", path, { mail_tiers: "none" });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ ok: true, account_id: id, mail_tiers: "none" });
    const cfg = (await storage.engine().query<{ v: string }>(`SELECT config->>'mail_tiers' AS v FROM connector_accounts WHERE id = $1`, [id])).rows[0];
    expect(cfg?.v).toBe("none");
    const list = await (await admin("GET", "/admin/api/connectors?limit=200")).json() as { accounts: Array<{ id: string; mail_tiers?: string }> };
    expect(list.accounts.find((a) => a.id === id)?.mail_tiers).toBe("none");
  });

  it("refuses an account without mail, and one a member connected on a brain moved from Pro", async () => {
    const cal = (await createAccount(storage.engine(), {
      sourceId: "cal", provider: "google", services: ["calendar"], principalRef: "admin:operator", accountLabel: "tiers-cal@example.test",
    })).id;
    expect((await admin("POST", `/admin/api/connectors/accounts/${cal}/mail-tiers`, { mail_tiers: "none" })).status).toBe(400);
    // Lite adds no second member; a brain moved from Pro can still hold one, written here as Pro wrote it.
    const id = await account();
    await storage.engine().query(`INSERT INTO members (id) VALUES ('bea')`);
    await storage.engine().query(`UPDATE connector_accounts SET member_id = 'bea' WHERE id = $1`, [id]);
    expect((await admin("POST", `/admin/api/connectors/accounts/${id}/mail-tiers`, { mail_tiers: "none" })).status).toBe(409);
  });
});

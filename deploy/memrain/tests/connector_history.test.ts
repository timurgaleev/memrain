/**
 * "How far back" for every service that reads by date, in the admin: the
 * same state, the same rules, one store.
 *
 * Value: protects=a choice reads more only with the passkey, and is never deleted again by a shorter keep time nobody
 * mentioned; fails_when=a longer history saves without the passkey, revision or named keep time, or a service is left
 * without the choice; seam=handleAdminConnectors over the shipped provider registry;
 * no_claim=the loading itself (connectors_older.test.ts and each adapter's tests).
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAccount, getAccount, setAccountConfig, storeCredential } from "../src/core/connectors/accounts.ts";
import { accountRef } from "../src/core/connectors/model.ts";
import { olderStream } from "../src/core/connectors/older.ts";
import { builtinProviders } from "../src/core/connectors/providers.ts";
import { connectorRuntime, toSyncAccount } from "../src/core/connectors/runtime.ts";
import { writeCursor } from "../src/core/connectors/sync-store.ts";
import { kekFromBytes } from "../src/core/connectors/vault.ts";
import { addMember } from "../src/core/members.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { Storage } from "../src/core/storage.ts";
import { handleAdminConnectors } from "../src/http/admin-connectors.ts";
import { saveHistory } from "../src/http/connector-history.ts";

setDefaultTimeout(60_000);
const ORIGIN = "https://brain.example.test";
const DAY = 86_400_000;
const kek = kekFromBytes(randomBytes(32));
const providers = builtinProviders();
const status = () => ({ enabled: true, reason: null, kekId: kek.id }) as never;
const day = (iso: unknown) => String(iso).slice(0, 10);
const back = (days: number) => new Date(Date.now() - days * DAY).toISOString().slice(0, 10);

let tmp: string;
let storage: Storage;
let n = 0;

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-history-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});
afterAll(async () => { await storage.close(); rmSync(tmp, { recursive: true, force: true }); });

async function account(provider: string, service: string): Promise<string> {
  const e = storage.engine();
  const kind = (providers.get(provider) ?? providers.getApiKey(provider))!.services[service]!.sourceKinds[0]!;
  const source = `s${++n}`;
  await registerSource(e, { id: source, kind, pathPrefix: `${source}/` });
  const a = await createAccount(e, { sourceId: source, provider, services: [service], principalRef: "admin:operator", accountLabel: `${source}@example.test` });
  await storeCredential(e, kek, a, { access_token: "at", refresh_token: "rt" }, { scopes: [], expiresAt: new Date(Date.now() + 3_000_000) });
  return a.id;
}
type Answer = { status: number; body: Record<string, unknown> };
async function owner(id: string, body?: unknown, o: { fresh?: boolean; path?: string } = {}): Promise<Answer> {
  const req = new Request(`${ORIGIN}/admin/api/connectors/accounts/${id}/history${o.path ?? ""}`, {
    method: body === undefined ? "GET" : "POST", ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const res = (await handleAdminConnectors(req, new URL(req.url), { storage, adminSessionId: () => "s", status, kek: () => kek, providers, env: {}, sessionFresh: async () => o.fresh ?? true }))!;
  return { status: res.status, body: await res.json() as Record<string, unknown> };
}
const config = async (id: string) => (await getAccount(storage.engine(), id))!.config;

const BY_DATE: ReadonlyArray<[string, string]> = [
  ["google", "gmail"], ["google", "calendar"], ["microsoft", "outlook_mail"], ["microsoft", "outlook_calendar"],
  ["microsoft", "teams_chat"], ["microsoft", "teams_transcripts"], ["slack", "slack"], ["slack", "slack_user"], ["fireflies", "fireflies"],
];

describe("how far back: every service", () => {
  it("offers the choice for each service that reads by date, and says why not for the rest", async () => {
    const offered: string[] = [];
    const all: string[] = [];
    for (const p of [...providers.list(), ...providers.listApiKey()]) {
      for (const [s, def] of Object.entries(p.services)) (def.history === "all" ? all : offered).push(`${p.id}:${s}`);
    }
    expect(offered.filter((s) => s !== "slack:slack_private").sort()).toEqual(BY_DATE.map(([p, s]) => `${p}:${s}`).sort());
    expect(all.sort()).toEqual(["github:github", "google:contacts", "google:drive", "microsoft:onedrive", "microsoft:outlook_contacts", "microsoft:sharepoint"]);
    expect((await owner(await account("google", "drive"))).body.error).toBe("no_history");
  });

  // The mail services are saved from their count: admin_mail_history and connectors_outlook_folders.
  for (const [p, s] of BY_DATE.filter(([, name]) => name !== "gmail" && name !== "outlook_mail")) it(`${p} ${s}: the owner's longer choice needs the passkey, the settings it was made from and a named keep time`, async () => {
    const id = await account(p, s);
    const now = (await owner(id)).body;
    expect(now).toMatchObject({ counted: false, loading: false, fixed: false, reached: null });
    const days = (now.choices as number[]).at(-1)!;
    const { revision } = now;
    expect((await owner(id, { days, keep_days: days })).status).toBe(400);
    expect(await owner(id, { days, revision, keep_days: days }, { fresh: false })).toMatchObject({ status: 403, body: { error: "reauth_required" } });
    expect((await owner(id, { days: 17, revision })).body.error).toBe("invalid_days");
    if ((now.keep_days as number) < days) {
      expect(await owner(id, { days, revision })).toMatchObject({ status: 409, body: { error: "keep_too_short", keep_days: now.keep_days } });
    }
    expect(await config(id)).toEqual({});
    expect(await owner(id, { days, revision, keep_days: days })).toMatchObject({ status: 200, body: { ok: true, days } });
    expect(day((await config(id)).history_from)).toBe(back(days));
    const after = (await owner(id)).body;
    expect(Date.parse(String(after.since))).toBeLessThan(Date.now() - (days - 2) * DAY);
    expect(await owner(id, { days, revision, keep_days: days })).toMatchObject({ status: 409, body: { error: "account_changed" } });
    // Shorter again: no passkey, and the keep time stays, so nothing stored is deleted by it.
    const keep = (await config(id)).retention_days;
    expect((await owner(id, { days: (now.choices as number[])[0] }, { fresh: false })).status).toBe(200);
    expect((await config(id)).retention_days).toBe(keep);
  });

  it("says how far loading got", async () => {
    const e = storage.engine();
    const id = await account("microsoft", "teams_chat");
    await writeCursor(e, id, "teams_chats", "{}", new Date());
    const stream = (await e.query<{ stream: string }>(`SELECT stream FROM connector_cursors WHERE account_id = $1`, [id])).rows[0]!.stream;
    const adapter = providers.get("microsoft")!.sync!.adapter(toSyncAccount((await getAccount(e, id))!), { env: {}, engine: e });
    const [live] = [...adapter.streams(toSyncAccount((await getAccount(e, id))!))];
    await e.query(`UPDATE connector_cursors SET stream = $2 WHERE account_id = $1 AND stream = $3`, [id, live, stream]);
    await writeCursor(e, id, olderStream(live!), JSON.stringify({ v: 1, covered: Date.now() - 60 * DAY, range: null }), new Date());
    await setAccountConfig(e, id, { history_from: new Date(Date.now() - 365 * DAY).toISOString(), retention_days: 365 });
    const { body } = await owner(id);
    expect(body.loading).toBe(true);
    expect(day(body.reached)).toBe(back(60));
    expect((await owner(id, { days: 365 }, { path: "/preview" })).body.error).toBe("not_counted");
  });
});

describe("how far back: what it keeps", () => {
  it("saves nothing for an account that is gone meanwhile", async () => {
    const id = await account("microsoft", "outlook_mail");
    const res = await saveHistory((await getAccount(storage.engine(), id))!, { storage, status, kek: () => kek, providers, env: {} }, { days: 90 },
      { fresh: true, lock: async () => null, audit: async () => { throw new Error("nothing to record"); } });
    expect(res.status).toBe(404);
    expect(await config(id)).toEqual({});
  });

  it("deletes by the account's own keep time, not by the brain's shorter one", async () => {
    const e = storage.engine();
    const id = await account("microsoft", "outlook_mail");
    const { source_id, account_label } = (await getAccount(e, id))!;
    const slug = `${source_id}/old`;
    const last = new Date(Date.now() - 400 * DAY).toISOString();
    await putPage(storage, { slug, title: "Old", markdown_body: "Old mail.", source_id, compiled_truth: { origin: "connector", account: accountRef(account_label, "microsoft"), kind: "mail", last_activity_at: last } });
    await e.query(`INSERT INTO connector_items (account_id, external_id, page_slug, external_version, first_seen_at, last_seen_at) VALUES ($1, 'x', $2, '1', now(), now())`, [id, slug]);
    const sweep = async (retention_days: number) => {
      await setAccountConfig(e, id, { retention_days });
      const stored = toSyncAccount((await getAccount(e, id))!);
      return connectorRuntime(storage, { kek, providers, env: {} }).depsFor(stored).sweepRetention!(storage, async () => {});
    };
    expect(await sweep(1095)).toBe(0);
    expect(await sweep(180)).toBe(1);
  });

  // A brain that came from the team edition can hold accounts members connected.
  it("leaves an account a member connected to them", async () => {
    const e = storage.engine();
    const id = await account("microsoft", "outlook_calendar");
    await addMember(e, "ann", {}, { actor: "ops", via: "cli" });
    await e.query(`UPDATE connector_accounts SET member_id = 'ann' WHERE id = $1`, [id]);
    expect(await owner(id, { days: 90 })).toMatchObject({ status: 409, body: { error: "member_source" } });
  });
});

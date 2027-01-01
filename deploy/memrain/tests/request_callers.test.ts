/**
 * Where calls come from, from the request to the page (http/request-caller.ts, core/request-callers.ts): kept only while
 * the setting is on, never from a header the caller wrote, shown in the Admin only while it is on, and emptied when it is
 * turned off.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { storageEngines } from "./helpers/storage-engines.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { purgePhase } from "../src/core/cycle/purge.ts";
import { writeSettings } from "../src/core/settings-write.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { asCaller } from "../src/http/request-caller.ts";
import { startServer, type ServerHandle } from "../src/http/server.ts";
import { writeRequestLog } from "../src/mcp/request-log-db.ts";

setDefaultTimeout(60_000);

const KEY = "MEMRAIN_REQUEST_LOG_CALLERS";
const on = () => { process.env[KEY] = "1"; };
afterEach(() => { delete process.env[KEY]; });

interface Kept { client_address: string | null; client_address_kind: string | null; client_app: string | null; member_id: string | null }

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`where calls come from (${engine.name})`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  let server: ServerHandle;
  let base: string;
  const e = () => db.storage.engine();
  const kept = async (): Promise<Kept[]> =>
    (await e().query<Kept>(`SELECT client_address, client_address_kind, client_app, member_id FROM mcp_request_log ORDER BY id`)).rows;
  const clear = () => e().query(`DELETE FROM mcp_request_log`);

  const assumed = process.env["MEMRAIN_ASSUME_PUBLIC"];
  beforeAll(async () => {
    // Every request comes from outside, as behind a proxy, also one without Cloudflare's header.
    process.env["MEMRAIN_ASSUME_PUBLIC"] = "1";
    db = await engine.open();
    await e().query(
      `INSERT INTO access_tokens (name, token_hash, scopes) VALUES ('alice-key', $1, ARRAY['read', 'write'])`,
      [createHash("sha256").update("memrain_alice").digest("hex")],
    );
    server = startServer({ host: "127.0.0.1", port: 0, storage: db.storage, publicBearerToken: "pub", oauthProvider: new OAuthProvider({ engine: db.storage.raw() }) });
    base = `http://127.0.0.1:${server.port}`;
  });
  afterAll(async () => {
    await server.stop();
    await db.close();
    if (assumed === undefined) delete process.env["MEMRAIN_ASSUME_PUBLIC"];
    else process.env["MEMRAIN_ASSUME_PUBLIC"] = assumed;
  });

  /** One call by an app, and the row it left. */
  async function callAs(headers: Record<string, string>): Promise<{ text: string; row: Kept }> {
    await clear();
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer memrain_alice", "user-agent": "Editor/2.0", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "whoami", arguments: {} } }),
    });
    const text = await res.text();
    expect(res.status).toBe(200);
    for (let i = 0; i < 400 && (await kept()).length === 0; i++) await Bun.sleep(5);
    const rows = await kept();
    expect(rows).toHaveLength(1);
    return { text, row: rows[0]! };
  }

  // Value: protects=an address is personal data nobody agreed to keep until the switch is on; fails_when=any of it is written while off.
  it("keeps nothing while the setting is off", async () => {
    expect((await callAs({})).row).toEqual({ client_address: null, client_address_kind: null, client_app: null, member_id: null });
  });

  it("keeps the connection's address and the app's own name, and tells the app none of it", async () => {
    on();
    const { row, text } = await callAs({});
    expect(row).toEqual({ client_address: "127.0.0.1", client_address_kind: "this_computer", client_app: "Editor/2.0", member_id: null });
    expect(text).not.toContain("127.0.0.1");
    expect(text).not.toContain("Editor/2.0");
  });

  // Value: protects=a caller cannot write its own address into the log; fails_when=a forwarding header is believed without a known proxy.
  it("keeps no address when a forwarding header came with the call", async () => {
    on();
    for (const header of ["x-forwarded-for", "cf-connecting-ip", "x-real-ip", "forwarded"]) {
      const { row } = await callAs({ [header]: header === "forwarded" ? "for=203.0.113.9" : "203.0.113.9" });
      expect({ header, ...row }).toMatchObject({ header, client_address: null, client_address_kind: "unknown", client_app: "Editor/2.0" });
    }
  });

  // Value: protects=a capture's job outlives the log, so an address in it would stay after the switch is off; fails_when=the event carries one again.
  it("a text sent to /ingest carries no address and no app name into its job", async () => {
    await clear();
    const res = await fetch(`${base}/ingest`, { method: "POST", headers: { "content-type": "text/plain", authorization: "Bearer memrain_alice", "user-agent": "Editor/2.0" }, body: "a note" });
    expect(res.status).toBe(202);
    const jobs = (await e().query<{ p: string }>(`SELECT payload::text AS p FROM jobs WHERE kind = 'ingest_capture'`)).rows.map((r) => r.p).join();
    expect(jobs).toContain("a note");
    for (const word of ["127.0.0.1", "Editor/2.0", "user_agent"]) expect(jobs).not.toContain(word);
  });

  const admin = async (path: string) => {
    const url = new URL(`http://brain${path}`);
    return (await (await handleAdminApi(new Request(url.href), url, { storage: db.storage, requireAdmin: () => true }))!.json()) as {
      on?: boolean; callers?: boolean; hidden_calls?: number; rows: Kept[]; addresses: Array<{ address: string | null; kind: string; apps: string[]; calls: number; failed: number }>;
    };
  };
  const call = (token: string, address: string | null, app: string, status = "success") =>
    e().query(
      `INSERT INTO mcp_request_log (token_name, agent_name, operation, latency_ms, status, client_address, client_address_kind, client_app) VALUES ($1, $1, 'search', 1, $2, $3, $4, $5)`,
      [token, status, address, address === null ? "unknown" : "public", app],
    );
  async function fill(): Promise<void> {
    await clear();
    await call("laptop", "198.51.100.2", "Editor/1.0");
    await call("laptop", "198.51.100.2", "Editor/2.0", "error");
    await call("laptop", null, "Editor/2.0");
    await call("phone", "198.51.100.6", "Phone app");
  }

  it("shows each call's address in the list, and one entry per address for an app", async () => {
    await fill();
    on();
    const list = await admin("/admin/api/requests?page=1");
    expect(list.callers).toBe(true);
    expect(list.rows.map((r) => [r.client_address, r.client_address_kind, r.client_app])).toEqual([
      ["198.51.100.6", "public", "Phone app"], [null, "unknown", "Editor/2.0"], ["198.51.100.2", "public", "Editor/2.0"], ["198.51.100.2", "public", "Editor/1.0"],
    ]);
    const laptop = await admin("/admin/api/requests/addresses?agent=laptop");
    expect(laptop).toMatchObject({ on: true, hidden_calls: 0 });
    expect(laptop.addresses.map(({ address, kind, apps, calls, failed }) => ({ address, kind, apps, calls, failed })).sort((a, b) => b.calls - a.calls)).toEqual([
      { address: "198.51.100.2", kind: "public", apps: ["Editor/1.0", "Editor/2.0"], calls: 2, failed: 1 },
      { address: null, kind: "unknown", apps: ["Editor/2.0"], calls: 1, failed: 0 },
    ]);
  });

  it("answers nothing of it while the setting is off, even before the rows are emptied", async () => {
    await fill();
    const seen = JSON.stringify([await admin("/admin/api/requests?page=1"), await admin("/admin/api/requests/addresses?agent=phone")]);
    for (const word of ["198.51.100", "client_a", "Phone app"]) expect(seen).not.toContain(word);
  });

  const save = (value: string | null) => writeSettings(e(), [{ key: KEY, value }], { via: "admin", who: "admin" }, { env: {} });
  /** One call's log row, written through `engine`. */
  const logOne = (engine: Pick<Engine, "query">, operation: string) =>
    asCaller(new Request("http://brain/mcp", { headers: { "user-agent": "Editor/2.0" } }), "127.0.0.1", null, () =>
      writeRequestLog(engine as Engine, { tokenName: "laptop", agentName: "laptop", operation, latencyMs: 1, ok: true, params: {} }));
  const rowsOf = async (operation: string, engine: Engine = e()) =>
    (await engine.query<Kept>(`SELECT client_address, client_address_kind, client_app, member_id FROM mcp_request_log WHERE operation = $1`, [operation])).rows;
  const landed = async (operation: string, engine?: Engine) => {
    for (let i = 0; i < 400 && (await rowsOf(operation, engine)).length === 0; i++) await Bun.sleep(5);
    return rowsOf(operation, engine);
  };
  const nothing = { client_address: null, client_address_kind: null, client_app: null, member_id: null };

  // Value: protects=off means no address is left, also of a call under way; fails_when=its row is written with one after the cleanup.
  it("a call whose row is written after the setting was turned off keeps no address", async () => {
    await clear();
    expect((await save("1")).ok).toBe(true);
    let release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    logOne({ query: async (sql, params) => { await held; return e().query(sql, params); } }, "late");
    await Bun.sleep(20);
    expect((await save("0")).ok).toBe(true);
    release();
    expect(await landed("late")).toEqual([nothing]);
  });

  // Value: protects=the same for a row being written at that very moment, by any process; fails_when=the cleanup runs before the row can be seen.
  it("turning it off waits for a row being written and empties that too", async () => {
    await clear();
    expect((await save("1")).ok).toBe(true);
    let commit = () => {};
    const held = new Promise<void>((done) => { commit = done; });
    let written = () => {};
    const inside = new Promise<void>((done) => { written = done; });
    const open = e().transaction(async (tx) => {
      logOne(tx, "open");
      expect(await landed("open", tx)).toMatchObject([{ client_address: "127.0.0.1" }]);
      written();
      await held;
    });
    await inside;
    const off = save("0");
    await Bun.sleep(150);
    commit();
    await open;
    expect((await off).ok).toBe(true);
    expect(await rowsOf("open")).toEqual([nothing]);
  });

  // Value: protects=a deletion that failed is neither hidden nor forgotten; fails_when=the owner reads "deleted", or a later "on" shows the old addresses again.
  it("says when what was kept could not be deleted, and deletes it before it is ever turned on again", async () => {
    expect((await save("1")).ok).toBe(true);
    await fill();
    await e().exec(`CREATE FUNCTION refuse_callers() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RAISE EXCEPTION 'disk full'; END $f$;
      CREATE TRIGGER refuse_callers BEFORE UPDATE ON mcp_request_log FOR EACH ROW EXECUTE FUNCTION refuse_callers()`);
    try {
      const off = await save("0");
      expect(off).toMatchObject({ ok: true, warning: expect.stringContaining("could not be deleted yet") });
      expect(process.env[KEY]).toBe("0");
      await expect(save("1")).rejects.toThrow("disk full");
      expect(process.env[KEY]).toBe("0");
    } finally {
      await e().exec(`DROP TRIGGER refuse_callers ON mcp_request_log; DROP FUNCTION refuse_callers()`);
    }
    const again = await save("1");
    expect(again.ok).toBe(true);
    expect(again).not.toHaveProperty("warning");
    expect((await kept()).filter((r) => r.client_address_kind !== null)).toHaveLength(0);
    // Saving "on" while it is on deletes nothing.
    await fill();
    expect((await save("1")).ok).toBe(true);
    expect((await kept()).filter((r) => r.client_address_kind !== null)).toHaveLength(4);
    await save("0");
  });

  // Value: protects=an app that only sends conversations is in the list of calls too; fails_when=its push leaves no row, or the row holds its words.
  it("a pushed conversation is a call like the others, with counts and no words", async () => {
    await clear();
    on();
    const body = readFileSync(join(import.meta.dir, "fixtures", "transcripts", "claude-code-session.jsonl"), "utf8");
    const res = await fetch(`${base}/ingest`, { method: "POST", headers: { "content-type": "application/x-memrain-transcript+jsonl", authorization: "Bearer memrain_alice", "user-agent": "Editor/2.0" }, body });
    expect(res.status).toBe(202);
    expect(await landed("webhook_ingest")).toMatchObject([{ client_address: "127.0.0.1", client_app: "Editor/2.0" }]);
    const row = (await e().query<{ token_name: string; params: Record<string, unknown> }>(`SELECT token_name, params FROM mcp_request_log`)).rows[0]!;
    expect(row.token_name).toBe("alice-key");
    expect(row.params).toMatchObject({ bytes: Buffer.byteLength(body), sessions: 1, parts: 1 });
    expect(Object.keys(row.params).sort()).toEqual(["bytes", "content_hash", "content_type", "job_id", "parts", "sessions"]);
  });

  // Value: protects=turning it off takes back what was kept; fails_when=the addresses stay, or the calls go with them.
  it("turning the setting off empties what was kept and leaves the calls", async () => {
    for (const off of ["0", null]) {
      expect((await save("1")).ok).toBe(true);
      expect(process.env[KEY]).toBe("1");
      await fill();
      expect((await save(off)).ok).toBe(true);
      const rows = await kept();
      expect(rows).toHaveLength(4);
      expect(new Set(rows.flatMap((r) => Object.values(r)))).toEqual(new Set([null]));
    }
  });

  it("the nightly cleanup empties them while the setting is off, and only then", async () => {
    await fill();
    on();
    await purgePhase(db.storage.engine());
    expect((await kept()).filter((r) => r.client_address_kind !== null)).toHaveLength(4);
    delete process.env[KEY];
    await purgePhase(db.storage.engine());
    expect((await kept()).filter((r) => r.client_address_kind !== null)).toHaveLength(0);
    expect(await kept()).toHaveLength(4);
  });
});

/**
 * `memrain waiting` — the operator's list of who is waiting on whom. It
 * refuses, with the reason and the fix, when no mail, chat or calendar sync is
 * fresh: a stale list that looks clean is worse than none. The owner's
 * controls close, drop, mute and unmute by loop id; `sweep` runs the sweep now.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { registerSource } from "../src/core/sources.ts";
import { putPage } from "../src/core/pages.ts";
import { renderMailThread } from "../src/core/connectors/render.ts";
import { recordLoopThread } from "../src/core/loops/store.ts";
import { runWaiting } from "../src/commands/waiting.ts";

const H = 3_600_000;
const NOW = new Date("2026-11-15T12:00:00Z");
let tmp: string;
let storage: Storage;

function capture(): { out: string[]; err: string[]; restore: () => void } {
  const out: string[] = [];
  const err: string[] = [];
  const [log, error] = [console.log, console.error];
  console.log = (...a: unknown[]) => out.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => err.push(a.map(String).join(" "));
  return { out, err, restore: () => { console.log = log; console.error = error; } };
}

async function run(opts: Omit<Parameters<typeof runWaiting>[0], "storage" | "now">) {
  const c = capture();
  try {
    const code = await runWaiting({ ...opts, storage, now: () => NOW });
    return { code, out: c.out.join("\n"), err: c.err.join("\n") };
  } finally { c.restore(); }
}

const ACCOUNT = "00000000-0000-4000-8000-0000000000aa";

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-waiting-cli-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const e = storage.engine();
  await registerSource(e, { id: "mail", kind: "mailbox", pathPrefix: "mail/" });
  const page = renderMailThread({ service: "gmail", accountLabel: "me@example.com" }, {
    threadId: "t1",
    messages: [{
      id: "m1", messageIdHeader: null, subject: "Budget", from: { name: "Bob", email: "bob@example.com" }, to: [{ name: null, email: "me@example.com" }], cc: [],
      date: new Date(NOW.getTime() - 48 * H).toISOString(), bodyText: "Can you approve?", bodyHtml: null, attachments: [], listUnsubscribe: false, categories: [],
    }],
  });
  await putPage(storage, { slug: `mail/${page.slug}`, markdown_body: page.body, source_id: "mail" });
  await recordLoopThread(e, { sourceId: "mail", slug: `mail/${page.slug}`, signals: page.loop! });
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("memrain waiting", () => {
  it("refuses when no mail, chat or calendar connector has synced", async () => {
    const r = await run({ sub: undefined });
    expect(r.code).toBe(1);
    expect(r.err).toContain("no mail, chat or calendar connector has synced yet");
  });

  it("refuses when the newest sync is older than 24 hours, naming it and the fix", async () => {
    await storage.engine().query(
      `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, enabled, status, last_success_at)
       VALUES ($1, 'mail', 'google', 'admin:operator', 'me@example.com', TRUE, 'needs_reconnect', $2)`,
      [ACCOUNT, new Date(NOW.getTime() - 30 * H).toISOString()],
    );
    const r = await run({ sub: undefined });
    expect(r.code).toBe(1);
    expect(r.err).toContain("the newest mail, chat or calendar sync is 30 h old");
    expect(r.err).toContain("mail (google): needs_reconnect");
    expect(r.err).toContain("Connected accounts in the admin panel");
    // --stale shows the list anyway, marked as such.
    const stale = await run({ sub: "sweep" });
    expect(stale.code).toBe(0);
    const forced = await run({ sub: undefined, stale: true, json: true });
    expect(forced.code).toBe(0);
    expect(JSON.parse(forced.out)).toMatchObject({ ok: true, stale: true });
  });

  it("lists open loops once a sync is fresh", async () => {
    await storage.engine().query(`UPDATE connector_accounts SET status = 'active', last_success_at = $1`, [new Date(NOW.getTime() - H).toISOString()]);
    const r = await run({ sub: undefined, json: true });
    expect(r.code).toBe(0);
    const body = JSON.parse(r.out) as { ok: boolean; stale: boolean; loops: Array<{ id: number; loop_type: string; summary: string }> };
    expect(body.stale).toBe(false);
    expect(body.loops.map(l => l.loop_type)).toEqual(["unanswered_inbound"]);
    expect(body.loops[0]!.summary).toBe(`Reply owed to Bob <bob@example.com>: "Budget"`);
    const text = await run({ sub: undefined });
    expect(text.out).toContain("Reply owed to Bob <bob@example.com>");
  });

  it("names an account that is behind even when another one is fresh", async () => {
    await registerSource(storage.engine(), { id: "chat", kind: "chat", pathPrefix: "chat/" });
    await storage.engine().query(
      `INSERT INTO connector_accounts (id, source_id, provider, principal_ref, account_label, enabled, status, last_success_at)
       VALUES ('00000000-0000-4000-8000-0000000000bb', 'chat', 'slack', 'admin:operator', 'acme', TRUE, 'error', $1)`,
      [new Date(NOW.getTime() - 50 * H).toISOString()],
    );
    const r = await run({ sub: undefined, json: true });
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ stale: false, stale_accounts: [{ source_id: "chat", provider: "slack", status: "error" }] });
    const text = await run({ sub: undefined });
    expect(text.out).toContain("behind: chat (slack): error");
    await storage.engine().query(`DELETE FROM connector_accounts WHERE source_id = 'chat'`);
  });

  // Value: protects=the CLI shows which loops a mute closes and an unmute brings back, and --dry-run writes nothing;
  // fails_when=the CLI and MCP disagree on the shared store result or a preview plants a suppression.
  it("mute --dry-run previews, mute prints the loops it closed, unmute the ones it reopened", async () => {
    const [loop] = (JSON.parse((await run({ sub: undefined, json: true })).out) as { loops: Array<{ id: number }> }).loops;
    const preview = await run({ sub: "mute", target: "sender", id: String(loop!.id), dryRun: true, json: true });
    expect(JSON.parse(preview.out)).toMatchObject({ ok: true, dry_run: true, would_close: [loop!.id] });
    expect((await storage.engine().query(`SELECT 1 FROM loop_suppressions`)).rows).toEqual([]);
    expect((await run({ sub: "mute", target: "sender", id: String(loop!.id) })).out).toBe(`muted the sender of #${loop!.id}; closed: #${loop!.id}`);
    expect((await run({ sub: "unmute", target: "sender", id: String(loop!.id) })).out).toBe(`unmuted the sender of #${loop!.id}; reopened: #${loop!.id}`);
  });

  // Value: protects=a preview flag never runs a write; fails_when=done --dry-run closes or sweep --dry-run sweeps.
  it("done --dry-run previews without closing, and --dry-run on sweep or the list refuses", async () => {
    const [loop] = (JSON.parse((await run({ sub: undefined, json: true })).out) as { loops: Array<{ id: number }> }).loops;
    const preview = await run({ sub: "done", id: String(loop!.id), dryRun: true });
    expect(preview.out).toBe(`would close as done: #${loop!.id}`);
    expect((JSON.parse((await run({ sub: undefined, json: true })).out) as { loops: unknown[] }).loops).toHaveLength(1);
    for (const sub of ["sweep", undefined]) {
      const refused = await run({ sub, dryRun: true });
      expect(refused.code).toBe(1);
      expect(refused.err).toContain("--dry-run applies to done, drop, reopen, mute, unmute, freshness and cleanup-transactional");
    }
  });

  it("mutes, unmutes, drops and refuses unknown ids", async () => {
    const [loop] = (JSON.parse((await run({ sub: undefined, json: true })).out) as { loops: Array<{ id: number }> }).loops;
    expect((await run({ sub: "mute", target: "sender", id: String(loop!.id) })).code).toBe(0);
    expect((await storage.engine().query(`SELECT kind FROM loop_suppressions`)).rows).toEqual([{ kind: "sender" }]);
    expect((await run({ sub: "unmute", target: "sender", id: String(loop!.id) })).code).toBe(0);
    expect((await run({ sub: "mute", target: "everyone", id: String(loop!.id) })).code).toBe(1);
    expect((await run({ sub: "drop", id: String(loop!.id) })).code).toBe(0);
    expect((JSON.parse((await run({ sub: undefined, json: true })).out) as { loops: unknown[] }).loops).toEqual([]);
    const again = await run({ sub: "done", id: String(loop!.id) });
    expect(again.code).toBe(1);
    expect(again.err).toContain(`no open loop ${loop!.id}`);
    expect((await run({ sub: "done", id: "abc" })).code).toBe(1);
  });

  // Value: protects=preview before data changes for the freshness close and the automated-mail cleanup; fails_when=a
  // dry run closes a loop or prints no counts, or the real run does not close what the preview counted.
  it("freshness and cleanup-transactional preview with --dry-run, writing nothing, then close", async () => {
    const e = storage.engine();
    const slug = (await e.query<{ page_slug: string }>(`SELECT page_slug FROM loop_threads LIMIT 1`)).rows[0]!.page_slug;
    await e.query(
      `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, opened_at, last_activity_at)
       VALUES ('mail', 'llm:old', 'commitment_owed_by_me', 'llm_extract', 'meeting', $1, 'Answer Erik about the agent', $2::timestamptz, $2::timestamptz)`,
      [slug, new Date(NOW.getTime() - 20 * 24 * H).toISOString()]);
    const snapshot = async () => (await e.query(`SELECT id, status, closed_by, updated_at FROM open_loops ORDER BY id`)).rows;
    const before = await snapshot();
    const dry = await run({ sub: "freshness", dryRun: true });
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("dry run: nothing is written");
    expect(dry.out).toContain("mail: 1 would close as stale (older than 7 days with no follow-up)");
    expect(dry.out).toContain("commitment_owed_by_me [meeting]: 1");
    expect(dry.out).toContain("Answer Erik about the agent");
    expect(await snapshot()).toEqual(before);
    const json = JSON.parse((await run({ sub: "freshness", dryRun: true, json: true })).out) as { dry_run: boolean; would_close: number };
    expect(json).toMatchObject({ dry_run: true, would_close: 1 });
    expect((await run({ sub: "freshness" })).out).toContain("closed: 1");
    expect((await e.query(`SELECT status, closed_by FROM open_loops WHERE dedup_key = 'llm:old'`)).rows).toEqual([{ status: "stale", closed_by: "staleness" }]);

    const cleanup = await run({ sub: "cleanup-transactional", dryRun: true });
    expect(cleanup.code).toBe(0);
    expect(cleanup.out).toContain("would close as transactional: 0");
    expect((await run({ sub: "cleanup-transactional" })).out).toContain("closed as transactional: 0");
  });
});

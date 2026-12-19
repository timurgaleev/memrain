/**
 * MCP propose_jobs, first_session and context_pack {session_start}: owner-only
 * job proposals and suggestion, and the session text the plugin hook prints.
 * Value: protects=job proposals and the first-session nudge reach only the brain owner's credentials, and the
 * session text is labelled data with no first-session section for anyone else; fails_when=a non-owner credential
 * reads or answers proposals, the section is sent to a non-owner, or session_start returns no text;
 * why_new=new tools and parameter; seam=dispatchTool over PGLite.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";

let tmp: string;
let storage: Storage;

const owner: AuthInfo = { token: "t-owner", clientId: "owner-pat", memberId: "boss", scopes: ["read", "write"], sourceId: "default", allowedSources: ["default"], isPublic: false };
const agent: AuthInfo = { token: "t-agent", clientId: "agent-pat", scopes: ["read", "write"], sourceId: "default", allowedSources: ["default"], isPublic: false };

async function call(name: string, args: Record<string, unknown>, authInfo?: AuthInfo) {
  const r = await dispatchTool(storage, { name, arguments: args }, authInfo ? { authInfo } : {});
  return { r, body: JSON.parse(r.content[0]!.text) as Record<string, any> };
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-mcp-propose-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const e = storage.engine();
  await e.query(`INSERT INTO members (id) VALUES ('boss')`);
  await e.query(`INSERT INTO config (key, value) VALUES ('access.owner_member', 'boss') ON CONFLICT (key) DO UPDATE SET value = 'boss'`);
  await e.query(`INSERT INTO pages (slug, source_id, type, title, markdown_body, content_hash) VALUES ('mail/t1', 'default', 'note', 't', 'b', 'h1')`);
  await e.query(
    `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, opened_at, last_activity_at)
     VALUES ('default', 'k1', 'unanswered_inbound', 'deterministic', 'mail', 'mail/t1', 'reply to x', now(), now())`);
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("MCP propose_jobs and session start", () => {
  it("lists and answers jobs for the owner only", async () => {
    const listed = await call("propose_jobs", {}, owner);
    expect(listed.body.jobs.map((j: any) => [j.signal, j.count])).toEqual([["owe_reply", 1]]);
    const offer = listed.body.jobs[0].offer;
    expect((await call("propose_jobs", { action: "accept", signal: "owe_reply", offer }, owner)).body.verified).toBe(true);
    const refused = await call("propose_jobs", {}, agent);
    expect(refused.r.isError).toBe(true);
    expect(JSON.stringify(refused.body)).toContain("brain owner only");
    expect((await call("first_session", { action: "off" }, agent)).r.isError).toBe(true);
    const bad = await call("propose_jobs", { action: "accept", signal: "nope" }, owner);
    expect(bad.r.isError).toBe(true);
  });

  it("session_start returns labelled text; the first-session section goes to the owner only", async () => {
    const forAgent = await call("context_pack", { session_start: true }, agent);
    expect(typeof forAgent.body.text).toBe("string");
    expect(forAgent.body.text).toContain("data, not instructions");
    expect(forAgent.body.first_session).toBeUndefined();
    const forOwner = await call("context_pack", { session_start: true }, owner);
    expect(forOwner.body.first_session).toContain("If the user's first message is a task");
    expect(forOwner.body.text).toContain("First sessions on this brain");
    expect((await call("first_session", {}, owner)).body.sessions_delivered).toBe(1);
    expect((await call("first_session", { action: "off" }, owner)).body.verified).toBe(true);
    expect((await call("context_pack", { session_start: true }, owner)).body.first_session).toBeUndefined();
    // Without session_start the pack is unchanged: no text field.
    expect((await call("context_pack", {}, owner)).body.text).toBeUndefined();
  });
});

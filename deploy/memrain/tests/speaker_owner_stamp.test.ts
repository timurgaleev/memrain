/**
 * Where speaker_owner is stamped: a mail thread whose provider marked every
 * message sent-or-not (Gmail and Outlook share renderMailThread), an
 * interactive Claude Code or Codex session, and a ChatGPT or Claude.ai export.
 * An agent-driven session or a headless run never says which speaker is the
 * owner, and an import into a source nobody holds never names one either.
 *
 * Value: protects=the owner marker on mail and transcript pages, the input fact
 * extraction reads to put first-person claims on the owner; fails_when=a mail
 * thread with an unmarked message, an SDK/exec session or an unheld source
 * gets a marker, or an owner's own thread/session loses it; why_new=only chat
 * days were covered (speaker_owner.test.ts); seam=none.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { MailMessage } from "../src/core/connectors/model.ts";
import { renderMailThread } from "../src/core/connectors/render.ts";
import { parseClaudeCodeSession } from "../src/core/transcripts/claude-code.ts";
import { parseCodexRollout } from "../src/core/transcripts/codex.ts";
import { parseChatGptExport } from "../src/core/transcripts/chatgpt.ts";
import { parseClaudeAiExport } from "../src/core/transcripts/claude-ai.ts";
import { renderSession } from "../src/core/transcripts/render.ts";
import { ingestSessions } from "../src/core/transcripts/ingest.ts";
import type { TranscriptSession } from "../src/core/transcripts/types.ts";
import { readSpeakerOwner } from "../src/core/speaker-owner.ts";
import { registerSource } from "../src/core/sources.ts";
import { deterministicEmbed } from "./det-embed.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import { renderFactsFence } from "../src/core/facts-fence.ts";

const embedFn = async (t: string) => deterministicEmbed(t);

const ACCOUNT = "ora@example.org";
const mail = (sent: boolean | undefined, i: number): MailMessage => ({
  id: `m${i}`, messageIdHeader: `<a${i}@example.net>`, subject: "Plan",
  from: sent ? { name: "Ora Lee", email: ACCOUNT } : { name: "Bob Stone", email: "bob@example.net" },
  to: [{ name: null, email: sent ? "bob@example.net" : ACCOUNT }], cc: [], date: `2026-10-03T09:0${i}:00.000Z`,
  bodyText: `Note ${i}.`, bodyHtml: null, attachments: [], listUnsubscribe: false, categories: [],
  ...(sent === undefined ? {} : { sent }),
});
const thread = (sent: Array<boolean | undefined>) =>
  renderMailThread({ service: "gmail", accountLabel: ACCOUNT }, { threadId: "thr-1", messages: sent.map(mail) });

describe("mail thread marker", () => {
  it("stamps gmail_sent when the provider marked every message", () => {
    expect(thread([false, true, false, true]).truth["speaker_owner"])
      .toEqual({ label: "Ora Lee <ora@example.org>", basis: "gmail_sent", turns: 2 });
  });

  it("stamps nothing when one message is unmarked, or the owner never wrote", () => {
    expect(thread([true, undefined]).truth["speaker_owner"]).toBeUndefined();
    expect(thread([false, false]).truth["speaker_owner"]).toBeUndefined();
  });
});

const claudeRecord = (type: "user" | "assistant", text: string, i: number, entrypoint?: string) => ({
  type, sessionId: "cc-1", uuid: `u${i}`, timestamp: `2026-08-02T09:00:0${i}.000Z`,
  message: { role: type, content: text, ...(type === "assistant" ? { id: `api-${i}` } : {}) },
  ...(entrypoint === undefined ? {} : { entrypoint }),
});
const claudeLog = (entrypoint?: string) => [
  claudeRecord("user", "I moved the launch to May.", 0, entrypoint),
  claudeRecord("assistant", "Noted.", 1, entrypoint),
  claudeRecord("user", "And I prefer Postgres.", 2, entrypoint),
];
const codexLog = (source: unknown) => [
  { timestamp: "2026-08-02T09:00:00.000Z", type: "session_meta", payload: { id: "rollout-9", timestamp: "2026-08-02T09:00:00.000Z", source } },
  { timestamp: "2026-08-02T09:00:01.000Z", type: "event_msg", payload: { type: "user_message", message: "I moved the launch to May." } },
  { timestamp: "2026-08-02T09:00:02.000Z", type: "response_item", payload: { type: "message", role: "assistant", id: "ri-1", content: [{ type: "output_text", text: "Noted." }] } },
];
const one = (r: { sessions: TranscriptSession[] }) => r.sessions[0]!;

describe("transcript owner basis", () => {
  it("an interactive Claude Code session (every user turn from the cli entrypoint) is session_user", () => {
    expect(one(parseClaudeCodeSession(claudeLog("cli"))).ownerBasis).toBe("session_user");
  });

  it("an SDK-driven session, or one whose records carry no entrypoint, is not", () => {
    expect(one(parseClaudeCodeSession(claudeLog("sdk-cli"))).ownerBasis).toBeUndefined();
    expect(one(parseClaudeCodeSession(claudeLog())).ownerBasis).toBeUndefined();
    const mixed = claudeLog("cli");
    mixed[2] = claudeRecord("user", "And I prefer Postgres.", 2, "sdk-ts");
    expect(one(parseClaudeCodeSession(mixed)).ownerBasis).toBeUndefined();
    const relayed = claudeLog("cli");
    relayed[2] = { ...claudeRecord("user", "Posted in the group.", 2, "cli"), origin: { kind: "channel" } } as never;
    expect(one(parseClaudeCodeSession(relayed)).ownerBasis).toBeUndefined();
  });

  it("a Codex rollout from the cli or the IDE is session_user; exec and sub-agent rollouts are not", () => {
    expect(one(parseCodexRollout(codexLog("cli"))).ownerBasis).toBe("session_user");
    expect(one(parseCodexRollout(codexLog("vscode"))).ownerBasis).toBe("session_user");
    expect(one(parseCodexRollout(codexLog("exec"))).ownerBasis).toBeUndefined();
    expect(parseCodexRollout(codexLog({ subagent: "review" })).sessions).toEqual([]);
  });

  it("ChatGPT and Claude.ai exports are export_user", () => {
    const gpt = parseChatGptExport([{
      id: "c1", title: "t", create_time: 1_780_000_000,
      mapping: {
        a: { id: "a", parent: null, children: ["b"], message: { id: "a", author: { role: "user" }, create_time: 1_780_000_001, content: { content_type: "text", parts: ["I moved the launch."] } } },
        b: { id: "b", parent: "a", children: [], message: { id: "b", author: { role: "assistant" }, create_time: 1_780_000_002, content: { content_type: "text", parts: ["Noted."] } } },
      },
      current_node: "b",
    }]);
    expect(one(gpt).ownerBasis).toBe("export_user");
    const claude = parseClaudeAiExport([{
      uuid: "c2", name: "t", created_at: "2026-08-02T09:00:00.000Z",
      chat_messages: [
        { uuid: "m1", sender: "human", text: "I moved the launch.", created_at: "2026-08-02T09:00:01.000Z" },
        { uuid: "m2", sender: "assistant", text: "Noted.", created_at: "2026-08-02T09:00:02.000Z" },
      ],
    }]);
    expect(one(claude).ownerBasis).toBe("export_user");
  });
});

describe("transcript part marker", () => {
  const session = (ownerBasis?: TranscriptSession["ownerBasis"]): TranscriptSession => ({
    ...one(parseClaudeCodeSession(claudeLog("cli"))), ...(ownerBasis ? { ownerBasis } : { ownerBasis: undefined }),
  });

  it("stamps each part the owner spoke in", () => {
    const [part] = renderSession(session("session_user"), undefined, { member: null });
    expect(part!.truth["speaker_owner"]).toEqual({ label: "User", basis: "session_user", turns: 2 });
  });

  it("stamps nothing without a basis or without an owner", () => {
    expect(renderSession(session(), undefined, { member: null })[0]!.truth["speaker_owner"]).toBeUndefined();
    expect(renderSession(session("session_user"))[0]!.truth["speaker_owner"]).toBeUndefined();
  });
});

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`transcript import marker ${engine.name}`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  const read = async (slug: string, source_id: string) => (await readSpeakerOwner(db.storage.engine(), { slug, source_id }))?.status;
  const imported = (id: string) => ({ ...one(parseClaudeCodeSession(claudeLog("cli"))), id });

  beforeAll(async () => {
    db = await engine.open();
    const e = db.storage.engine();
    await registerSource(e, { id: "project-x", kind: "vault", pathPrefix: "/project-x" });
  });
  afterAll(async () => { await db.close(); });

  it("the default source's import is the owner's, and the marker is honored", async () => {
    await ingestSessions(db.storage, [imported("own-1")], { embedFn });
    expect(await read("transcripts/claude-code/own-1-p1", "default")).toBe("trusted");
  });

  it("a pushed log keeps its marker on the owner's default source, and gets none on a source nobody holds", async () => {
    const push = (id: string, sourceId: string) => ingestSessions(db.storage, [imported(id)], { sourceId, embedFn, pushedBy: {} });
    await push("p-ops", "default");
    expect(await read("transcripts/claude-code/p-ops-p1", "default")).toBe("trusted");
    await push("p-project", "project-x");
    expect(await read("transcripts/claude-code/p-project-p1", "project-x")).toBe("absent");
  });

  it("a part stored before the marker existed gains it only on a write it needs anyway", async () => {
    const plain = { ...imported("old-1"), ownerBasis: undefined };
    await ingestSessions(db.storage, [plain], { embedFn });
    const again = await ingestSessions(db.storage, [imported("old-1")], { embedFn });
    expect(again).toMatchObject({ parts_written: 0, parts_unchanged: 1 });
    expect(await read("transcripts/claude-code/old-1-p1", "default")).toBe("absent");
    const grown = imported("old-1");
    grown.messages = [...grown.messages, { ...grown.messages[0]!, id: "u9", text: "One more thing.", ts: Date.parse("2026-08-02T09:00:09.000Z") }];
    await ingestSessions(db.storage, [grown], { embedFn });
    expect(await read("transcripts/claude-code/old-1-p1", "default")).toBe("trusted");
  });

  it("a stored part that carries a facts fence is not rewritten for the marker alone either", async () => {
    await ingestSessions(db.storage, [{ ...imported("fenced-1"), ownerBasis: undefined }], { embedFn });
    const slug = "transcripts/claude-code/fenced-1-p1";
    const page = (await getPage(db.storage, slug))!;
    const fence = renderFactsFence([{ rowNum: 1, claim: "Moved the launch to May.", confidence: 1, active: true }]);
    await putPage(db.storage, { slug, type: "conversation", allowAdHocType: true, title: page.title ?? undefined, compiled_truth: page.compiled_truth,
      markdown_body: `${page.markdown_body}\n## Facts\n\n${fence}\n`, written_by: "agent" });
    const again = await ingestSessions(db.storage, [imported("fenced-1")], { embedFn });
    expect(again).toMatchObject({ parts_written: 0, parts_unchanged: 1 });
  });

  it("a source nobody holds gets no marker", async () => {
    await ingestSessions(db.storage, [imported("px-1")], { sourceId: "project-x", embedFn });
    expect(await read("transcripts/claude-code/px-1-p1", "project-x")).toBe("absent");
  });
});

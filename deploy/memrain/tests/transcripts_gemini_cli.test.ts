/**
 * Gemini CLI session logs: the streaming JSONL with its edit operations
 * ($set, $patch, $rewindTo), the legacy single-JSON file, detection beside
 * the other adapters, sub-agent sessions never stamped as the person's, and
 * the CLI refusing a symlinked session or a session under a symlinked folder.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTranscriptFile, runTranscripts } from "../src/commands/transcripts.ts";
import { parseTranscriptExport, parseTranscriptJsonl } from "../src/core/transcripts/detect.ts";
import { geminiSessionRefusal, isGeminiSubagentPath, parseGeminiCliSession } from "../src/core/transcripts/gemini-cli.ts";
import { parseJsonlRecords } from "../src/core/transcripts/jsonl.ts";
import { sessionsFromPayload } from "../src/core/transcripts/push.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "transcripts");
const sessionRaw = readFileSync(join(FIXTURES, "gemini-cli-session.jsonl"), "utf-8");
const legacyRaw = readFileSync(join(FIXTURES, "gemini-cli-legacy.json"), "utf-8");
const subagentRaw = readFileSync(join(FIXTURES, "gemini-cli-subagent.jsonl"), "utf-8");

describe("gemini-cli adapter", () => {
  it("applies $rewindTo and $patch, drops thinking, chatter and tool-only turns", () => {
    const { sessions, skipped } = parseGeminiCliSession(parseJsonlRecords(sessionRaw).records);
    expect(skipped).toEqual([]);
    const s = sessions[0]!;
    expect(s.format).toBe("gemini-cli");
    expect(s.id).toBe("gem-sess-1");
    expect(s.startedAt).toBe(Date.parse("2026-12-09T10:00:00.000Z"));
    expect(s.title).toBe("Which vendor did we pick for the widget-co pilot?");
    expect(s.messages.map((m) => [m.id, m.role, m.speaker, m.text])).toEqual([
      ["m1", "user", "User", "Which vendor did we pick for the widget-co pilot?"],
      ["m2", "assistant", "Gemini", "You picked Acme Rentals for the pilot."],
      ["m6", "user", "User", "Remind me to follow up on Thursday"],
      ["m7", "assistant", "Gemini", "Noted: follow up with Acme on Thursday."],
    ]);
    const all = s.messages.map((m) => m.text).join("\n");
    expect(all).not.toContain("Checking the notes");
    expect(all).not.toContain("dropped by the rewind");
    expect(all).not.toContain("Draft a reply");
    expect(s.ownerBasis).toBe("session_user");
  });

  it("reads the legacy single-JSON file through the export path", () => {
    const parsed = parseTranscriptExport(JSON.parse(legacyRaw), legacyRaw.length);
    expect(parsed.diagnostics).toMatchObject({ format: "gemini-cli", detected_by: "detection", sessions: 1, format_drift: false });
    expect(parsed.sessions[0]!.messages.map((m) => m.text)).toEqual(["What is the launch date?", "The launch is set for March 3."]);
    expect(parsed.sessions[0]!.startedAt).toBe(Date.parse("2026-10-01T08:00:00.000Z"));
  });

  it("never stamps a sub-agent session as the person's", () => {
    const { sessions } = parseGeminiCliSession(parseJsonlRecords(subagentRaw).records);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.ownerBasis).toBeUndefined();
  });

  it("keeps a session a sub-agent's once a later $set says so", () => {
    const raw = [
      JSON.stringify({ sessionId: "g4", startTime: "2026-12-09T10:00:00Z", kind: "main" }),
      JSON.stringify({ id: "a", type: "user", content: "find the loader" }),
      JSON.stringify({ $set: { kind: "subagent" } }),
      JSON.stringify({ id: "b", type: "gemini", content: "src/config.ts" }),
    ].join("\n");
    expect(parseTranscriptJsonl(raw, raw.length).sessions[0]!.ownerBasis).toBeUndefined();
  });

  it("never lets displayContent turn a thinking or tool-only turn into text", () => {
    const raw = [
      JSON.stringify({ sessionId: "g5", startTime: "2026-12-09T10:00:00Z" }),
      JSON.stringify({ id: "a", type: "user", content: "hello" }),
      JSON.stringify({ id: "b", type: "gemini", content: [{ text: "private reasoning", thought: true }], displayContent: "shown reasoning" }),
      JSON.stringify({ id: "c", type: "gemini", content: [{ functionCall: { name: "ls" } }], displayContent: "Running ls" }),
      JSON.stringify({ id: "d", type: "user", displayContent: "typed via display only" }),
    ].join("\n");
    expect(parseTranscriptJsonl(raw, raw.length).sessions[0]!.messages.map((m) => m.text)).toEqual(["hello", "typed via display only"]);
  });

  it("is detected from JSONL and not confused with the other session logs", () => {
    expect(parseTranscriptJsonl(sessionRaw, sessionRaw.length).diagnostics.format).toBe("gemini-cli");
    for (const f of ["codex-rollout.jsonl", "claude-code-session.jsonl", "codex-subagent-rollout.jsonl"]) {
      const raw = readFileSync(join(FIXTURES, f), "utf-8");
      expect(parseTranscriptJsonl(raw, raw.length).diagnostics.format).not.toBe("gemini-cli");
    }
  });

  it("treats a log with only gemini turns as drift, and one with no text as empty", () => {
    const geminiOnly = [
      JSON.stringify({ sessionId: "g2", startTime: "2026-12-09T10:00:00Z" }),
      JSON.stringify({ id: "a", type: "gemini", content: "an answer with no question" }),
    ].join("\n");
    expect(parseTranscriptJsonl(geminiOnly, geminiOnly.length).diagnostics).toMatchObject({ user_turns_missing: 1, format_drift: true });
    const empty = JSON.stringify({ sessionId: "g3", startTime: "2026-12-09T10:00:00Z" });
    expect(parseTranscriptJsonl(empty, empty.length).diagnostics).toMatchObject({ empty_sessions: 1, format_drift: false });
  });

  it("is not a format `transcripts push` or POST /ingest takes", () => {
    const { sessions } = parseGeminiCliSession(parseJsonlRecords(sessionRaw).records);
    expect(sessionsFromPayload(JSON.parse(JSON.stringify(sessions)))).toBe("a pushed session must be a codex or claude-code log");
  });
});

// Value: protects=what was said in a chat the CLI shortened for its model; fails_when=an edit of what the model is sent counts as
// a turn taken back, or a summary or a copied turn counts as said.
describe("gemini-cli history the model is sent", () => {
  const START = Date.parse("2026-12-09T10:00:00Z");
  const at = (ms: number) => new Date(START + ms).toISOString();
  const said = (id: string, type: "user" | "gemini", content: string, ms: number) => ({ id, type, content, timestamp: at(ms) });
  const minute = 60_000;
  const old = [
    said("t1", "user", "first question", 0), said("t2", "gemini", "first answer", minute),
    said("t3", "user", "second question", 2 * minute), said("t4", "gemini", "second answer", 3 * minute),
  ];
  const summary = (n: number, ms: number) => [
    said(`s${n}`, "user", `<state_snapshot>summary ${n}</state_snapshot>`, ms),
    said(`k${n}`, "gemini", "Got it. Thanks for the additional context!", ms + 1),
  ];
  const copies = (n: number, ms: number) => [said(`c${n}a`, "user", "second question", ms + 2), said(`c${n}b`, "gemini", "second answer", ms + 3)];
  const removeIds = (...ids: string[]) => ({ $patch: { removeIds: ids } });
  const parse = (...records: unknown[]) => parseGeminiCliSession([{ sessionId: "g", startTime: at(0), kind: "main" }, ...records]).sessions[0]!;
  const texts = (...records: unknown[]) => parse(...records).messages.map((m) => m.text);
  const WHOLE = ["first question", "first answer", "second question", "second answer"];
  const shortened = [...old, ...summary(1, 4 * minute), ...copies(1, 4 * minute), removeIds("t1", "t2", "t3", "t4")];

  it("keeps the turns a summary replaced, once, and not the summary", () => {
    const s = parse(...shortened, said("t5", "user", "third question", 5 * minute));
    expect(s.messages.map((m) => [m.id, m.text])).toEqual([["t1", WHOLE[0]!], ["t2", WHOLE[1]!], ["t3", WHOLE[2]!], ["t4", WHOLE[3]!], ["t5", "third question"]]);
    expect(s.title).toBe("first question");
    // A page saved from this log before shows them: they are named, so it loses them.
    expect(s.removed!.map((m) => m.text)).toEqual(expect.arrayContaining(["<state_snapshot>summary 1</state_snapshot>", "Got it. Thanks for the additional context!", "second question"]));
  });

  it("does the same for a whole list, for a second summary and for a history written anew", () => {
    expect(texts(...old, { $set: { messages: [...summary(1, 4 * minute), ...copies(1, 4 * minute)] } })).toEqual(WHOLE);
    expect(texts(...old, { $set: { messages: [old[2], old[3], ...summary(1, 4 * minute)] } })).toEqual(WHOLE);
    expect(texts(...shortened, ...summary(2, 6 * minute), ...copies(2, 6 * minute), removeIds("s1", "k1", "c1a", "c1b"))).toEqual(WHOLE);
    expect(texts(...old, ...old.map((m, i) => ({ ...m, id: `n${i}`, timestamp: at(5 * minute + i) })), removeIds("t1", "t2", "t3", "t4"))).toEqual(WHOLE);
  });

  it("keeps a question asked again after the summary", () => {
    expect(texts(...shortened, said("t5", "user", "first question", 6 * minute))).toEqual([...WHOLE, "first question"]);
  });

  it("keeps the longer text of a turn a list carries shortened", () => {
    const cut = { ...old[1]!, content: "first" };
    expect(texts(...old, { $set: { messages: [old[0], cut, old[2], old[3]] } })).toEqual(WHOLE);
  });

  // Value: protects=a correction by the person; fails_when=the longer text before it is read as what was said.
  it("reads the text a message was replaced with, also through a copy and when it is shorter", () => {
    const s = parse(...old, { $patch: { updates: [{ id: "t3", content: "stop" }] } });
    expect(s.messages.map((m) => m.text)).toEqual(["first question", "first answer", "stop", "second answer"]);
    expect(s.removed!.map((m) => [m.id, m.text])).toEqual([["t3", "second question"]]);
    expect(texts(...shortened, { $patch: { updates: [{ id: "c1a", content: "stop" }] } })).toEqual(["first question", "first answer", "stop", "second answer"]);
    expect(texts(...old, { $patch: { updates: [{ id: "t3", content: "" }] } })).toEqual(WHOLE);
  });

  // Value: protects=an import of a very long log; fails_when=each removed message is looked for among all others.
  it("stays quick with many removals and a large summary", () => {
    const n = 20_000;
    const later = Array.from({ length: n }, (_, i) => said(`l${i}`, "user", `later ${i}`, (i + 2) * minute));
    const one = Array.from({ length: n }, (_, i) => [said(`x${i}`, "user", `question ${i}`, i * minute), removeIds(`x${i}`)]).flat();
    const many = Array.from({ length: n }, (_, i) => said(`o${i}`, i % 2 ? "gemini" : "user", `line ${i}`, i));
    const again = many.slice().reverse().map((m, i) => ({ ...m, id: `n${i}`, timestamp: at((n + 1) * minute + 2) }));
    const from = performance.now();
    // The same removal written again and again, a long chat behind it.
    expect(parse(said("gone", "user", "first", minute), removeIds("gone"), ...later, ...Array.from({ length: n }, () => removeIds("gone"))).messages).toHaveLength(n + 1);
    expect(parse(...one).messages).toHaveLength(n);
    expect(parse(...many, ...summary(1, (n + 1) * minute), ...again, removeIds(...many.map((m) => m.id))).messages).toHaveLength(n);
    expect(performance.now() - from).toBeLessThan(3_000);
  });

  it("takes back what the user rewound to, also through a copy", () => {
    expect(texts(...old, { $rewindTo: "t3" }, said("t5", "user", "other question", 5 * minute))).toEqual(["first question", "first answer", "other question"]);
    const s = parse(...shortened, said("t5", "user", "third question", 5 * minute), { $rewindTo: "c1a" });
    expect(s.messages.map((m) => m.text)).toEqual(["first question", "first answer"]);
    expect(s.removed!.map((m) => m.text)).toContain("third question");
  });

  it("keeps a request that was cancelled", () => {
    const asked = said("t5", "user", "a cancelled question", 5 * minute);
    expect(texts(...old, asked, { $rewindTo: "t5" }, { $set: { lastUpdated: at(6 * minute) } })).toEqual([...WHOLE, "a cancelled question"]);
    expect(texts(...old, asked, removeIds("t5"))).toEqual([...WHOLE, "a cancelled question"]);
  });

  it("does not show a summary without the turns it stands for as the person's words", () => {
    const s = parse(...summary(1, 0), said("t5", "user", "third question", 5 * minute));
    expect(s.messages.map((m) => m.speaker)).toEqual(["Gemini", "Gemini", "User"]);
    expect(s.title).toBe("third question");
  });
});

describe("memrain transcripts ingest (gemini-cli)", () => {
  const root = mkdtempSync(join(tmpdir(), "memrain-gemini-cli-"));
  const cfgPath = join(root, ".memrain", "config.json");
  const chats = join(root, ".gemini", "tmp", "proj-hash", "chats");
  const outside = join(root, "outside");
  let log: ReturnType<typeof spyOn>;

  beforeAll(() => {
    mkdirSync(join(root, ".memrain"), { recursive: true });
    writeFileSync(cfgPath, JSON.stringify({
      database: { type: "pglite", path: join(root, ".memrain", "brain.pglite") },
      embedding: { provider: "bedrock-titan", model: "amazon.titan-embed-text-v2:0", region: "eu-west-1" },
      storage: {},
    }));
    mkdirSync(join(chats, "gem-sess-1"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(chats, "session-a.jsonl"), sessionRaw);
    writeFileSync(join(chats, "session-legacy.json"), legacyRaw);
    // A sub-agent log with no `kind` field: only its path says what it is.
    writeFileSync(join(chats, "gem-sess-1", "child.jsonl"), subagentRaw.replace(',"kind":"subagent"', ""));
    writeFileSync(join(outside, "secret.jsonl"), sessionRaw);
    symlinkSync(join(outside, "secret.jsonl"), join(chats, "session-link.jsonl"));
    mkdirSync(join(root, ".gemini", "tmp", "linked-proj"), { recursive: true });
    symlinkSync(outside, join(root, ".gemini", "tmp", "linked-proj", "chats"));
  });
  beforeEach(() => {
    log = spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => log.mockRestore());
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const lastJson = () => JSON.parse(String(log.mock.calls.at(-1)![0]));

  it("refuses a symlinked session file, before or after detection", async () => {
    expect(geminiSessionRefusal(join(chats, "session-link.jsonl"))).toContain("symlink");
    expect(await runTranscripts({ sub: "ingest", file: join(chats, "session-link.jsonl"), dryRun: true, json: true, configPath: cfgPath })).toBe(1);
    expect(lastJson().error).toContain("symlink");
    expect(await runTranscripts({ sub: "ingest", file: join(chats, "session-link.jsonl"), format: "gemini-cli", dryRun: true, json: true, configPath: cfgPath })).toBe(1);
  });

  it("refuses a session under a symlinked chats folder", async () => {
    const file = join(root, ".gemini", "tmp", "linked-proj", "chats", "secret.jsonl");
    expect(await runTranscripts({ sub: "ingest", file, dryRun: true, json: true, configPath: cfgPath })).toBe(1);
    expect(lastJson().error).toContain("symlink");
  });

  it("refuses a link/.. step that leaves the chats tree", async () => {
    mkdirSync(join(outside, "deep"), { recursive: true });
    writeFileSync(join(outside, "escaped.jsonl"), sessionRaw);
    // The same name inside chats/: a lexical check alone would pass the path.
    writeFileSync(join(chats, "escaped.jsonl"), sessionRaw);
    symlinkSync(join(outside, "deep"), join(chats, "hop"));
    const file = `${chats}/hop/../escaped.jsonl`;
    expect(await runTranscripts({ sub: "ingest", file, dryRun: true, json: true, configPath: cfgPath })).toBe(1);
    expect(lastJson().error).toContain('".." step');
    rmSync(join(chats, "hop"));
    rmSync(join(chats, "escaped.jsonl"));
  });

  it("checks every folder below chats/, however deep, and leaves a deep log unstamped", async () => {
    mkdirSync(join(chats, "parent"), { recursive: true });
    mkdirSync(join(outside, "nested"), { recursive: true });
    writeFileSync(join(outside, "nested", "session.jsonl"), sessionRaw);
    symlinkSync(join(outside, "nested"), join(chats, "parent", "nested"));
    expect(await runTranscripts({ sub: "ingest", file: join(chats, "parent", "nested", "session.jsonl"), dryRun: true, json: true, configPath: cfgPath })).toBe(1);
    expect(lastJson().error).toContain("symlink");
    rmSync(join(chats, "parent"), { recursive: true });
  });

  it("imports nothing from a log with a torn edit line", () => {
    const file = join(chats, "torn.jsonl");
    writeFileSync(file, sessionRaw.replace('{"$rewindTo":"m4"}', '{"$rewindTo":"m'));
    const r = readTranscriptFile(file, undefined);
    if (typeof r === "string") throw new Error(r);
    expect(r.sessions).toEqual([]);
    expect(r.diagnostics).toMatchObject({ format_drift: true, skipped: [{ reason: "malformed lines" }] });
    rmSync(file);
  });

  it("is refused by `transcripts push` before anything is sent", async () => {
    expect(await runTranscripts({ sub: "push", file: join(chats, "session-a.jsonl"), pushRoots: [root], dryRun: true, json: true, configPath: cfgPath })).toBe(1);
    expect(lastJson().error).toContain("imported with `transcripts ingest`, not pushed");
  });

  it("reads a single session and the legacy JSON with --format gemini-cli", async () => {
    expect(await runTranscripts({ sub: "ingest", file: join(chats, "session-a.jsonl"), dryRun: true, json: true, configPath: cfgPath })).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, diagnostics: { format: "gemini-cli", detected_by: "detection", sessions: 1 } });
    expect(await runTranscripts({ sub: "ingest", file: join(chats, "session-legacy.json"), format: "gemini-cli", dryRun: true, json: true, configPath: cfgPath })).toBe(0);
    expect(lastJson()).toMatchObject({ ok: true, diagnostics: { format: "gemini-cli", detected_by: "override", sessions: 1 } });
  });

  it("walks the chats folder, skips the link, and leaves the sub-agent path unstamped", async () => {
    expect(isGeminiSubagentPath(join(chats, "gem-sess-1", "child.jsonl"))).toBe(true);
    expect(isGeminiSubagentPath(join(chats, "session-a.jsonl"))).toBe(false);
    expect(await runTranscripts({ sub: "ingest", file: chats, format: "gemini-cli", dryRun: true, json: true, configPath: cfgPath })).toBe(0);
    expect(lastJson().diagnostics).toMatchObject({ files: 3, sessions: 3, format_drift: false });
    const child = readTranscriptFile(join(chats, "gem-sess-1", "child.jsonl"), undefined);
    if (typeof child === "string") throw new Error(child);
    expect(child.sessions[0]!.ownerBasis).toBeUndefined();
    const main = readTranscriptFile(join(chats, "session-a.jsonl"), undefined);
    if (typeof main === "string") throw new Error(main);
    expect(main.sessions[0]!.ownerBasis).toBe("session_user");
  });
});

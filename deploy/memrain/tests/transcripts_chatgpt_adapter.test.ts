/**
 * The ChatGPT adapter follows the branch the user last saw: `current_node`
 * up through parent pointers. Abandoned regenerations never reach a session.
 */
import { describe, expect, it } from "bun:test";
import { parseChatGptExport } from "../src/core/transcripts/chatgpt.ts";

type N = { id: string; parent: string | null; children: string[]; message: unknown };

function msg(id: string, role: string, text: string, t: number | null, extra: Record<string, unknown> = {}) {
  return {
    id,
    author: { role },
    create_time: t,
    content: { content_type: "text", parts: [text] },
    recipient: "all",
    ...extra,
  };
}

function conv(nodes: N[], current: string | null, extra: Record<string, unknown> = {}) {
  const mapping: Record<string, N> = {};
  for (const n of nodes) mapping[n.id] = n;
  return { id: "c-1", title: "Regenerated", create_time: 1_700_000_000, mapping, current_node: current, ...extra };
}

const T = 1_700_000_000;

/** root → question → two answers (the second a regeneration) → follow-up on the second. */
function regenerated(current: string | null) {
  return conv(
    [
      { id: "root", parent: null, children: ["q"], message: null },
      { id: "q", parent: "root", children: ["a1", "a2"], message: msg("q", "user", "What is RRF?", T + 1) },
      { id: "a1", parent: "q", children: [], message: msg("a1", "assistant", "ABANDONED first answer", T + 2) },
      { id: "a2", parent: "q", children: ["f"], message: msg("a2", "assistant", "Chosen second answer", T + 3) },
      { id: "f", parent: "a2", children: [], message: msg("f", "user", "Thanks", T + 4) },
    ],
    current,
  );
}

describe("parseChatGptExport", () => {
  // Value: protects=an import of a long spoken message; fails_when=each spoken part is compared with every part.
  it("stays quick for a message of many spoken parts", () => {
    const parts = Array.from({ length: 100_000 }, (_, i) => ({ content_type: "audio_transcription", direction: "in", text: `part ${i}` }));
    const from = performance.now();
    const r = parseChatGptExport([conv([{ id: "q", parent: null, children: [], message: msg("q", "user", "", T, { content: { content_type: "multimodal_text", parts } }) }], "q")]);
    expect(r.sessions[0]!.messages).toHaveLength(1);
    expect(performance.now() - from).toBeLessThan(1_500);
  });

  it("keeps only the branch current_node points at", () => {
    const r = parseChatGptExport([regenerated("f")]);
    expect(r.sessions).toHaveLength(1);
    const s = r.sessions[0]!;
    expect(s.messages.map((m) => m.id)).toEqual(["q", "a2", "f"]);
    expect(s.messages.map((m) => m.text).join("\n")).not.toContain("ABANDONED");
    expect(s.messages[1]!.speaker).toBe("ChatGPT");
    expect(s.messages[0]!.ts).toBe((T + 1) * 1000);
    expect(s.startedAt).toBe(T * 1000);
  });

  it("names the abandoned answer as taken back, so a saved page loses it", () => {
    expect(parseChatGptExport([regenerated("f")]).sessions[0]!.removed!.map((m) => m.text)).toEqual(["ABANDONED first answer"]);
  });

  it("falls back to the newest leaf when current_node is missing or dangling", () => {
    for (const current of [null, "no-such-node"]) {
      const s = parseChatGptExport([regenerated(current)]).sessions[0]!;
      expect(s.messages.map((m) => m.id)).toEqual(["q", "a2", "f"]);
    }
  });

  it("stops at an orphan parent pointer without throwing", () => {
    const c = conv(
      [
        { id: "a", parent: "gone", children: ["b"], message: msg("a", "user", "orphaned start", T) },
        { id: "b", parent: "a", children: [], message: msg("b", "assistant", "reply", T + 1) },
      ],
      "b",
    );
    expect(parseChatGptExport([c]).sessions[0]!.messages.map((m) => m.id)).toEqual(["a", "b"]);
  });

  it("terminates on a parent cycle", () => {
    const c = conv(
      [
        { id: "x", parent: "y", children: ["y"], message: msg("x", "user", "x", T) },
        { id: "y", parent: "x", children: ["x"], message: msg("y", "assistant", "y", T + 1) },
      ],
      "y",
    );
    expect(parseChatGptExport([c]).sessions[0]!.messages.map((m) => m.id)).toEqual(["x", "y"]);
  });

  it("skips and counts system, tool, hidden and non-text messages", () => {
    const c = conv(
      [
        { id: "s", parent: null, children: ["h"], message: msg("s", "system", "You are helpful", T) },
        {
          id: "h",
          parent: "s",
          children: ["u"],
          message: msg("h", "user", "context", T, { metadata: { is_visually_hidden_from_conversation: true } }),
        },
        { id: "u", parent: "h", children: ["call"], message: msg("u", "user", "run it", T + 1) },
        { id: "call", parent: "u", children: ["tool"], message: msg("call", "assistant", "{\"q\":1}", T + 2, { recipient: "python" }) },
        { id: "tool", parent: "call", children: ["code"], message: msg("tool", "tool", "42", T + 3) },
        {
          id: "code",
          parent: "tool",
          children: ["ans"],
          message: { ...msg("code", "assistant", "", T + 4), content: { content_type: "code", text: "print(1)" } },
        },
        { id: "ans", parent: "code", children: [], message: msg("ans", "assistant", "It is 42", T + 5) },
      ],
      "ans",
    );
    const r = parseChatGptExport([c]);
    expect(r.sessions[0]!.messages.map((m) => m.id)).toEqual(["u", "ans"]);
    expect(r.skippedMessages).toBe(5);
  });

  it("never invents a time for a message that has none", () => {
    const c = conv(
      [
        { id: "a", parent: null, children: ["b"], message: msg("a", "user", "no clock", null) },
        { id: "b", parent: "a", children: [], message: msg("b", "assistant", "still none", null) },
      ],
      "b",
      { create_time: null },
    );
    const s = parseChatGptExport([c]).sessions[0]!;
    expect(s.messages.map((m) => m.ts)).toEqual([null, null]);
    expect(s.startedAt).toBeNull();
  });

  it("reports conversations it cannot read instead of failing", () => {
    const r = parseChatGptExport([{ title: "no mapping" }, conv([], null)]);
    expect(r.sessions).toHaveLength(0);
    expect(r.skipped.map((s) => s.reason)).toEqual(["no mapping", "no messages"]);
  });

  /** One conversation of messages in a row. */
  const row = (...messages: Array<Record<string, unknown>>) => parseChatGptExport([conv(
    messages.map((m, i) => ({ id: `n${i}`, parent: i === 0 ? null : `n${i - 1}`, children: i + 1 < messages.length ? [`n${i + 1}`] : [], message: m })),
    `n${messages.length - 1}`,
  )]);
  const audio = (text: string, direction: string) => ({ content_type: "audio_transcription", text, direction });
  const voice = (id: string, role: string, parts: unknown[]) => msg(id, role, "", T, { content: { content_type: "multimodal_text", parts } });

  // Value: protects=a conversation held by voice; fails_when=only typed parts are read, so the chat is empty, or ChatGPT's words become the person's.
  it("keeps what was said aloud, under who said it", () => {
    const r = row(
      voice("a", "user", [audio("Where do we moor tonight?", "in"), { content_type: "real_time_user_audio_video_asset_pointer" }]),
      voice("b", "assistant", [audio("In the old harbour.", "out"), { content_type: "audio_asset_pointer" }]),
      voice("c", "user", [audio("Anything else?", "in"), audio("Bring a rope.", "out")]),
      voice("d", "user", ["typed and said", audio("typed and said", "in")]),
    );
    expect(r.sessions[0]!.messages.map((m) => [m.speaker, m.text])).toEqual([
      ["User", "Where do we moor tonight?"], ["ChatGPT", "In the old harbour."],
      ["User", "Anything else?"], ["ChatGPT", "Bring a rope."], ["User", "typed and said"],
    ]);
    expect(r.skippedMessages).toBe(0);
  });

  // Value: protects=a document written in a canvas; fails_when=the call that carries it counts as tool traffic, or its JSON is shown raw.
  // Value: protects=an export with many answers generated anew; fails_when=the turns before them are read once per answer.
  it("reads the turns that many branches share once", () => {
    let reads = 0;
    const trunk: N[] = Array.from({ length: 200 }, (_, i) => ({
      id: `t${i}`, parent: i === 0 ? null : `t${i - 1}`, children: i < 199 ? [`t${i + 1}`] : Array.from({ length: 50 }, (_x, k) => `a${k}`),
      get message() { reads++; return msg(`t${i}`, i % 2 ? "assistant" : "user", `turn ${i}`, T + i); },
    }));
    const answers: N[] = Array.from({ length: 50 }, (_, k) => ({ id: `a${k}`, parent: "t199", children: [], message: msg(`a${k}`, "assistant", `answer ${k}`, T + 300) }));
    const s = parseChatGptExport([conv([...trunk, ...answers], "a49")]).sessions[0]!;
    expect([s.messages.length, s.removed?.length]).toEqual([201, 49]);
    expect(reads).toBeLessThan(200 * 5);
  });

  // Value: protects=pages stored before an update (embedding cost); fails_when=the earlier reading holds what older releases left out.
  it("gives the earlier reading without what was said aloud", () => {
    const spoken = { ...msg("v", "user", "", T + 2), content: { content_type: "multimodal_text", parts: [{ content_type: "audio_transcription", direction: "in", text: "And aloud" }] } };
    const s = parseChatGptExport([conv([
      { id: "q", parent: null, children: ["v"], message: msg("q", "user", "Hello", T + 1) },
      { id: "v", parent: "q", children: ["a"], message: spoken },
      { id: "a", parent: "v", children: [], message: msg("a", "assistant", "Hi", T + 3) },
    ], "a")]).sessions[0]!;
    expect(s.messages.map((m) => m.text)).toEqual(["Hello", "And aloud", "Hi"]);
    expect(s.earlier!.messages.map((m) => m.text)).toEqual(["Hello", "Hi"]);
    expect(parseChatGptExport([regenerated("f")]).sessions[0]!.earlier).toBeUndefined();
  });

  it("keeps a canvas document as text and leaves edits of a passage out", () => {
    const call = (id: string, tool: string, payload: unknown) =>
      msg(id, "assistant", "", T, { recipient: `canmore.${tool}`, content: { content_type: "code", text: typeof payload === "string" ? payload : JSON.stringify(payload) } });
    const r = row(
      msg("q", "user", "Write the packing list", T),
      call("c1", "create_textdoc", { name: "Packing\nlist", type: "document", content: "# List\n\n- rope" }),
      call("c2", "update_textdoc", { updates: [{ pattern: "rope", replacement: "two ropes" }] }),
      call("c3", "update_textdoc", { updates: [{ pattern: ".*", multiple: true, replacement: "# List\n\n- anchor" }] }),
      call("c4", "comment_textdoc", { comments: [{ pattern: "anchor", comment: "heavy" }] }),
      call("c5", "create_textdoc", "{broken"),
      call("c6", "create_textdoc", { name: "tide.py", type: "code/python", content: "print('```')\n" }),
    );
    expect(r.sessions[0]!.messages.map((m) => m.text)).toEqual([
      "Write the packing list", "Canvas: Packing list\n\n# List\n\n- rope", "Canvas: Packing list (edited)\n\n# List\n\n- anchor",
      "Canvas: tide.py\n\n````python\nprint('```')\n````",
    ]);
    expect(r.skippedMessages).toBe(3);
  });
});

// A page of two megabytes for the panel, cut by the server's own code (http/admin-tool.ts).
import { pagePart } from "../../src/http/admin-tool.ts";

export const LONG_SLUG = "notes/long-day";
/** Stands once, about two thirds into the page. */
export const DEEP_QUOTE = "The lease for the north harbour starts on the first of March";
const DEEP = `**The lease** for the north harbour starts on the first of March, and Cora signs it.`;

/** One hour of a day's talk: prose, a list, a table and a fence, with letters of two, three and four bytes. */
const hour = (n: number) => [
  `## Part ${n}`,
  ...Array.from({ length: 12 }, (_, i) => `**Speaker ${(i % 3) + 1}:** ${`We went through point ${n}.${i} of the plan, Καλημέρα and 👩‍👩‍👧 to everybody who joined late. `.repeat(5)}`),
  `- keep the date of part ${n}\n- ask about the [plan](https://example.test/plan/${n})`,
  `| Task | Who | When |\n| --- | --- | --- |\n${Array.from({ length: 12 }, (_, i) => `| Step ${n}.${i} | Speaker ${(i % 3) + 1} | in ${i + 1} weeks |`).join("\n")}`,
  `\`\`\`ts\n${Array.from({ length: 10 }, (_, i) => `const step${i} = plan.next(${n}, ${i});`).join("\n")}\n\`\`\``,
].join("\n\n");

function day(): string {
  const parts: string[] = [];
  let bytes = 0;
  for (let n = 1; bytes < 2 * 1024 * 1024; n++) {
    const text = n === 170 ? `${hour(n)}\n\n${DEEP}` : hour(n);
    parts.push(text);
    bytes += Buffer.byteLength(text);
  }
  return `${parts.join("\n\n")}\n\nThe last words of the day.`;
}

const TEXT = day();
export const longPage = {
  body: TEXT,
  /** Every page_get of it since the reset, and the sizes of the answers. */
  asked: [] as Record<string, unknown>[],
  sent: [] as number[],
  /** Answers instead of the page from this many requests on. */
  after: Infinity,
  refusal: { error: "tool_error" } as Record<string, unknown>,
  reset(body = TEXT) { this.body = body; this.asked = []; this.sent = []; this.after = Infinity; this.refusal = { error: "tool_error" }; },
};

/** Finds the long page, as the search index holds it: the title above a piece of the text. */
const HITS: Record<string, string> = { "cora harbour": `# A long day of talks\n\n${DEEP}`, "day of talks": "# A long day of talks" };

/** Null when another page was asked for. */
export function longPageRoute(name: string, args: Record<string, unknown>): Response | null {
  const hit = name === "search" ? HITS[String(args["q"])] : undefined;
  if (hit !== undefined) return Response.json({ ok: true, data: { hits: [{ chunkId: 1, sourcePath: `page://${LONG_SLUG}`, title: "A long day of talks", content: hit }] } });
  if (name !== "page_get" || args["slug"] !== LONG_SLUG) return null;
  if (longPage.asked.push(args) > longPage.after) return Response.json({ ok: false, ...longPage.refusal }, { status: 422 });
  const hash = String(Bun.hash(longPage.body));
  if (args["expect_hash"] !== undefined && args["expect_hash"] !== hash) return Response.json({ ok: false, error: "page_changed", message: "This page was changed while you were reading it." }, { status: 409 });
  const whole = { ok: true, version: 2, page: { slug: LONG_SLUG, type: "note", title: "A long day of talks", source_id: "default", updated_at: "2026-11-09T08:10:00Z", content_hash: hash, markdown_body: longPage.body } };
  const answer = JSON.stringify({ ok: true, data: args["max_bytes"] === undefined ? whole : pagePart(JSON.stringify(whole), args) ?? whole });
  longPage.sent.push(Buffer.byteLength(answer));
  return new Response(answer, { headers: { "content-type": "application/json" } });
}

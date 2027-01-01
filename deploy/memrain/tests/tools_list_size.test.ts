import { afterEach, expect, it } from "bun:test";
import { TOOL_DEFS } from "../src/mcp/tool_defs.ts";
import { CORE_TOOLS, LISTING_BUDGET_BYTES, listedNames, listingBytes, TOOL_PACK_NAMES, type ToolPackName } from "../src/mcp/packs.ts";
import { __resetPackStateForTests, loadPack } from "../src/mcp/pack-state.ts";

// The session context cap a listing must stay under; LISTING_BUDGET_BYTES keeps 1,000 B of it free.
const HARD_CAP = 95000;
// What every connected app pays in every conversation.
const CORE_CAP = 40000;
// One tool may not take the room of five; query, the heaviest, has 30 parameters.
const TOOL_CAP = 3000;
// Words about our own machinery: an agent cannot act on them, and they push out when to use the tool.
const INTERNAL_WORDS = /Bedrock|Titan|Sonnet|pg_trgm|MEMRAIN_|\bFK\b|thin-client|tenant|\bno LLM|zero LLM|internal-only|internal token|static public|public (?:forbidden|bearer|ingress)/i;

/** Every text an agent reads in a tool definition: the tool's own and each parameter's, nested ones too. */
function textsOf(schema: unknown, path: string, out: Array<[string, string]>): Array<[string, string]> {
  if (schema === null || typeof schema !== "object") return out;
  const s = schema as { description?: unknown; properties?: Record<string, unknown>; items?: unknown };
  if (typeof s.description === "string") out.push([path, s.description]);
  for (const [name, sub] of Object.entries(s.properties ?? {})) textsOf(sub, `${path}.${name}`, out);
  return textsOf(s.items, `${path}[]`, out);
}

afterEach(() => __resetPackStateForTests());

it("keeps the budget 1,000 B under the session context cap", () => {
  expect(LISTING_BUDGET_BYTES).toBe(HARD_CAP - 1000);
});

// Value: protects=no single tool grows unseen, and its text speaks to the agent; fails_when=a tool passes 3,000 B, a parameter text
// passes 200 characters, or a text names our machinery; why_new=only the whole list had a limit; seam=none
it("keeps each tool small and its words free of our machinery", () => {
  for (const tool of TOOL_DEFS) {
    expect(Buffer.byteLength(JSON.stringify(tool)), tool.name).toBeLessThanOrEqual(TOOL_CAP);
    for (const [path, text] of textsOf(tool.inputSchema, tool.name, [])) {
      expect(text.length, path).toBeLessThanOrEqual(200);
      expect(text, path).not.toMatch(INTERNAL_WORDS);
    }
    expect(tool.description, tool.name).not.toMatch(INTERNAL_WORDS);
  }
});

it("measures a listing exactly as tools/list serialises it", () => {
  const names = [...CORE_TOOLS];
  const defs = TOOL_DEFS.filter((t) => CORE_TOOLS.has(t.name));
  expect(listingBytes(names)).toBe(Buffer.byteLength(JSON.stringify({ tools: defs })));
});

// Value: protects=the default listing stays small enough for every session; fails_when=a tool joins core or grows;
// why_new=packs replaced the single full-list cap; no_claim=the 40 KB line itself is a policy choice.
it("keeps the core listing under 40 KB", () => {
  const bytes = listingBytes(CORE_TOOLS);
  console.log(`core listing: ${bytes} B (cap ${CORE_CAP})`);
  expect(bytes).toBeLessThanOrEqual(CORE_CAP);
});

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
}

// Value: protects=every listing a caller can reach stays under the budget; fails_when=eviction stops before the budget;
// why_new=the cumulative budget is enforced by loadPack, not by a fixed sum; no_claim=listings narrowed by a grant are smaller still.
it("keeps core plus every pack combination the budget allows under 94,000 B, in any load order", () => {
  for (const order of permutations(TOOL_PACK_NAMES)) {
    __resetPackStateForTests();
    let packs: ToolPackName[] = [];
    for (const pack of order) {
      const r = loadPack("pat:1", pack);
      expect(r.loaded).toBe(true);
      packs = r.packs;
      expect(packs.at(-1)).toBe(pack);
      expect(listingBytes(listedNames(packs))).toBeLessThanOrEqual(LISTING_BUDGET_BYTES);
    }
  }
  // Eight packs are 40,320 load orders: several seconds on a loaded machine.
}, 60_000);

it("reports the kill-switch listing (every tool), which may pass the budget as the rollback state", () => {
  const bytes = Buffer.byteLength(JSON.stringify({ tools: TOOL_DEFS }));
  console.log(`MEMRAIN_MCP_TOOL_PACKS=off listing upper bound: ${bytes} B`);
  expect(bytes).toBeGreaterThan(listingBytes(CORE_TOOLS));
});

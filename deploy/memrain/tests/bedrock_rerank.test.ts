/**
 * Cross-encoder rerank on the Bedrock Rerank API: deterministic order, fail-open
 * with a recorded reason, a deadline, and every call booked in the spend ledger.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BedrockAgentRuntimeClient } from "@aws-sdk/client-bedrock-agent-runtime";
import { Storage } from "../src/core/storage.ts";
import { brainDaySpendUsd, priceFor, setSpendLedgerEngine } from "../src/core/budget.ts";
import { bedrockRerank, orderByRelevance, rerankProvider, searchUnits } from "../src/core/search/bedrock-rerank.ts";
import { rankingSignature } from "../src/core/search/query-cache.ts";

let tmp: string;
let storage: Storage;
const prevAudit = process.env.MEMRAIN_AUDIT_DIR;

const hits = ["a", "b", "c"].map((id, i) => ({
  chunkId: id,
  documentId: `doc-${id}`,
  score: 3 - i,
  payload: { content: `text ${id}`, title: id.toUpperCase(), sourcePath: `${id}.md` },
}));

function stub(send: () => Promise<unknown>): BedrockAgentRuntimeClient {
  return { send: mock(send) } as unknown as BedrockAgentRuntimeClient;
}

async function ledger(): Promise<{ operation: string; spend_cents: number; model: string }[]> {
  const r = await storage.engine().query<{ operation: string; spend_cents: number; model: string }>(
    `SELECT operation, spend_cents::float8 AS spend_cents, model FROM mcp_spend_log ORDER BY id`,
  );
  return r.rows;
}

function auditLines(): Record<string, unknown>[] {
  const dir = join(tmp, "audit");
  return readdirSync(dir)
    .filter((f) => f.startsWith("rerank-failures-"))
    .flatMap((f) => readFileSync(join(dir, f), "utf8").trim().split("\n"))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-bedrock-rerank-"));
  process.env.MEMRAIN_AUDIT_DIR = join(tmp, "audit");
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  setSpendLedgerEngine(storage.engine());
});

afterEach(async () => {
  setSpendLedgerEngine(null);
  await storage.close();
  if (prevAudit === undefined) delete process.env.MEMRAIN_AUDIT_DIR;
  else process.env.MEMRAIN_AUDIT_DIR = prevAudit;
  rmSync(tmp, { recursive: true, force: true });
});

describe("bedrockRerank", () => {
  it("orders by relevance and books one search unit at $1 per 1,000", async () => {
    const client = stub(async () => ({
      results: [
        { index: 0, relevanceScore: 0.1 },
        { index: 2, relevanceScore: 0.9 },
        { index: 1, relevanceScore: 0.5 },
      ],
    }));
    const out = await bedrockRerank("q", hits, { client });
    expect(out.map((h) => h.chunkId)).toEqual(["c", "b", "a"]);
    expect(out.map((h) => h.score)).toEqual([3, 2, 1]);
    // The model's own scores stay readable for the stage that weighs them.
    expect(out.map((h) => h.relevance)).toEqual([0.9, 0.5, 0.1]);
    const rows = await ledger();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.operation).toBe("rerank-bedrock");
    expect(rows[0]!.model).toBe("amazon.rerank-v1:0");
    expect(rows[0]!.spend_cents).toBeCloseTo(0.1, 6);
  });

  it("sends the model ARN in its own region", async () => {
    const client = stub(async () => ({ results: [] }));
    await bedrockRerank("q", hits, { client, region: "eu-central-1" });
    const cmd = (client.send as ReturnType<typeof mock>).mock.calls[0]![0] as { input: Record<string, any> };
    expect(cmd.input.rerankingConfiguration.bedrockRerankingConfiguration.modelConfiguration.modelArn).toBe(
      "arn:aws:bedrock:eu-central-1::foundation-model/amazon.rerank-v1:0",
    );
    expect(cmd.input.sources).toHaveLength(3);
  });

  it("an upstream error returns the input order, records why and still books the call", async () => {
    const client = stub(async () => {
      throw new Error("AccessDeniedException");
    });
    const out = await bedrockRerank("secret query", hits, { client });
    expect(out.map((h) => h.chunkId)).toEqual(["a", "b", "c"]);
    const [line] = auditLines();
    expect(line).toMatchObject({ reason: "upstream", model: "amazon.rerank-v1:0", doc_count: 3 });
    expect(JSON.stringify(line)).not.toContain("secret query");
    expect((await ledger()).map((r) => r.operation)).toEqual(["rerank-bedrock"]);
  });

  it("a transport failure after sending keeps the call's worst case set aside for the day", async () => {
    const client = stub(async () => {
      throw new Error("fetch failed");
    });
    await bedrockRerank("q", hits, { client });
    expect(await ledger()).toMatchObject([{ spend_cents: 0 }]);
    expect(await brainDaySpendUsd(storage.engine())).toBeCloseTo(0.001, 8);
  });

  it("an error the service returned is not billed", async () => {
    const client = stub(async () => {
      throw Object.assign(new Error("Too many requests"), { name: "ThrottlingException", $metadata: { httpStatusCode: 429 } });
    });
    await bedrockRerank("q", hits, { client });
    expect((await ledger())[0]!.spend_cents).toBe(0);
  });

  it("the failure audit never carries the provider's message, which may quote the query", async () => {
    const client = stub(async () => {
      throw Object.assign(new Error("invalid query: my private question"), { name: "ValidationException", $metadata: { httpStatusCode: 400 } });
    });
    await bedrockRerank("my private question", hits, { client });
    const [line] = auditLines();
    expect(JSON.stringify(line)).not.toContain("private question");
    expect(line).toMatchObject({ error_summary: "ValidationException" });
  });

  it("a call past its deadline returns the input order as a timeout", async () => {
    const client = stub(() => new Promise(() => {}));
    const out = await bedrockRerank("q", hits, { client, timeoutMs: 30 });
    expect(out.map((h) => h.chunkId)).toEqual(["a", "b", "c"]);
    expect(auditLines()[0]).toMatchObject({ reason: "timeout" });
  });

  // Value: protects=a paid call that ranked nothing is told apart from a reranked window;
  // fails_when=an empty answer counts as a success and its search is cached.
  it("an answer without results is a failure and keeps the hits as they were", async () => {
    const reasons: string[] = [];
    const out = await bedrockRerank("q", hits, { client: stub(async () => ({ results: [] })), onFailure: (r) => { reasons.push(String(r)); } });
    expect(out).toEqual(hits);
    expect(reasons).toHaveLength(1);
  });

  it("one hit makes no call", async () => {
    const client = stub(async () => ({ results: [] }));
    await bedrockRerank("q", hits.slice(0, 1), { client });
    expect(client.send).not.toHaveBeenCalled();
  });
});

describe("orderByRelevance", () => {
  it("breaks ties by input position, skips bad rows and appends what is missing", () => {
    const order = orderByRelevance(hits, [
      { index: 2, relevanceScore: 0.5 },
      { index: 1, relevanceScore: 0.5 },
      { index: 9, relevanceScore: 1 },
      { index: 1, relevanceScore: 0.99 },
      { index: 0, relevanceScore: Number.NaN },
    ]);
    expect(order.map((h) => h.chunkId)).toEqual(["b", "c", "a"]);
  });

  it("reports a response with no usable row", () => {
    const bad: string[] = [];
    orderByRelevance(hits, [{ index: -1, relevanceScore: 1 }], (w) => bad.push(w));
    expect(bad).toHaveLength(1);
  });
});

describe("rerank provider setting", () => {
  it("defaults to haiku; only bedrock switches", () => {
    expect(rerankProvider({})).toBe("haiku");
    expect(rerankProvider({ MEMRAIN_RERANK_PROVIDER: " Bedrock " })).toBe("bedrock");
    expect(rerankProvider({ MEMRAIN_RERANK_PROVIDER: "cohere" })).toBe("haiku");
  });

  // Value: protects=an order one model made is never served after another was chosen;
  // fails_when=the cache key names the provider and not its model.
  it("keys the query cache by the model that ranks", () => {
    const NAMES = ["MEMRAIN_RERANK_PROVIDER", "MEMRAIN_RERANK_MODEL", "MEMRAIN_RERANK_BEDROCK_MODEL"] as const;
    const prev = NAMES.map((n) => process.env[n]);
    const signature = (env: Partial<Record<(typeof NAMES)[number], string>>) => {
      for (const n of NAMES) {
        if (env[n] === undefined) delete process.env[n];
        else process.env[n] = env[n];
      }
      return rankingSignature();
    };
    try {
      const base = signature({});
      expect(signature({ MEMRAIN_RERANK_PROVIDER: "haiku" })).toBe(base);
      const others = [
        signature({ MEMRAIN_RERANK_MODEL: "eu.anthropic.other-haiku" }),
        signature({ MEMRAIN_RERANK_PROVIDER: "bedrock" }),
        signature({ MEMRAIN_RERANK_PROVIDER: "bedrock", MEMRAIN_RERANK_BEDROCK_MODEL: "cohere.rerank-v3-5:0" }),
      ];
      expect(new Set([base, ...others]).size).toBe(4);
    } finally {
      NAMES.forEach((n, i) => {
        if (prev[i] === undefined) delete process.env[n];
        else process.env[n] = prev[i];
      });
    }
  });

  it("prices Amazon Rerank per unit and leaves other rerank models unpriced", () => {
    expect(priceFor("amazon.rerank-v1:0")).toEqual({ inputPer1M: 0, outputPer1M: 1000 });
    expect(priceFor("cohere.rerank-v3-5:0")).toBeNull();
  });

  it("counts search units per 100 document chunks", () => {
    expect(searchUnits("q", Array(30).fill("x".repeat(600)))).toBe(1);
    expect(searchUnits("q", Array(101).fill("x"))).toBe(2);
    expect(searchUnits("q", ["x".repeat(1100)])).toBe(1);
  });
});

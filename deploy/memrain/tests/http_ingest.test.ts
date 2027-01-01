/**
 * POST /ingest webhook capture endpoint + the `ingest_capture` job handler.
 * Covers: OAuth write-scope gate, byte cap, content-type allowlist,
 * content-hash idempotent job submission (202 + job_id), rate limiting,
 * and the worker handler landing the capture as an inbox page stamped
 * with the caller's write source.
 */
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { getPage } from "../src/core/pages.ts";
import { getHandler, _resetHandlersForTesting } from "../src/core/jobs/handlers.ts";
import type { JobRow } from "../src/core/jobs/types.ts";
import {
  handleIngestRoute,
  registerIngestCaptureHandler,
  defaultSlugForEvent,
  resolveIngestContentType,
  INGEST_CAPTURE_JOB_KIND,
  type IngestionEvent,
} from "../src/http/ingest.ts";
import { mintIngestPat } from "./helpers/ingest-principal.ts";
import { makeCfb } from "./helpers/cfb.ts";
import { makeZip } from "./helpers/zip.ts";

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-ingest-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});
afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
  delete process.env.MEMRAIN_INGEST_MAX_BYTES;
  delete process.env.MEMRAIN_INGEST_EXTRACT_MAX_INFLIGHT;
  _resetHandlersForTesting();
});

const writeAuth: AuthInfo = {
  token: "t",
  clientId: "shortcuts-client",
  scopes: ["write"],
  sourceId: "default",
  isPublic: false,
};

function ingestReq(
  body: string,
  headers: Record<string, string> = { "content-type": "text/markdown" },
): Request {
  return new Request("http://test/ingest", { method: "POST", headers, body });
}

function deps(auth?: AuthInfo, allow = true) {
  return {
    storage,
    ...(auth !== undefined ? { authInfo: auth } : {}),
    allowRequest: () => allow,
  };
}

async function jobRows(): Promise<Array<{ id: string; kind: string }>> {
  const r = await storage
    .engine()
    .query<{ id: string; kind: string }>("SELECT id, kind FROM jobs ORDER BY created_at");
  return r.rows;
}

/** Wait for a detached insert into `table` to land, rather than sleeping a fixed guess. */
async function landed(table: "mcp_request_log" | "ingest_log"): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const hit = await storage.engine().query(`SELECT 1 FROM ${table} LIMIT 1`);
    if (hit.rows.length > 0) return;
    await new Promise((r) => setTimeout(r, 5));
  }
}

describe("POST /ingest route", () => {
  it("rejects unauthenticated callers with 401", async () => {
    const res = await handleIngestRoute(ingestReq("# hi"), deps(undefined));
    expect(res.status).toBe(401);
  });

  it("rejects read-only OAuth tokens with 403", async () => {
    const res = await handleIngestRoute(
      ingestReq("# hi"),
      deps({ ...writeAuth, scopes: ["read"] }),
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("insufficient_scope");
  });

  it("rejects rate-limited callers with 429", async () => {
    const res = await handleIngestRoute(ingestReq("# hi"), deps(writeAuth, false));
    expect(res.status).toBe(429);
  });

  it("answers 400 invalid_content, not 500, on a NUL past the binary probe", async () => {
    const res = await handleIngestRoute(ingestReq(`${"a".repeat(9_000)}\u0000tail`), deps(writeAuth));
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("invalid_content");
    expect(await jobRows()).toHaveLength(0);
  });

  it("rejects binary content types with 415", async () => {
    const res = await handleIngestRoute(
      ingestReq("...", { "content-type": "image/png" }),
      deps(writeAuth),
    );
    expect(res.status).toBe(415);
  });

  describe("documents", () => {
    const docs = join(import.meta.dir, "fixtures", "documents");
    const docReq = (bytes: Uint8Array, type: string) =>
      new Request("http://test/ingest", { method: "POST", headers: { "content-type": type }, body: bytes });
    const queuedEvents = async () =>
      (await storage.engine().query<{ payload: unknown }>("SELECT payload FROM jobs ORDER BY created_at")).rows.map((row) =>
        ((typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload) as { event: IngestionEvent }).event);

    it("converts a declared PDF to markdown text before queueing it", async () => {
      const res = await handleIngestRoute(docReq(readFileSync(join(docs, "quarterly.pdf")), "application/pdf"), deps(writeAuth));
      expect(res.status).toBe(202);
      const [event] = await queuedEvents();
      expect(event?.content_type).toBe("text/markdown");
      expect(event?.content).toStartWith("## Page 1\n\nQuarterly review");
      expect(event?.metadata.document_format).toBe("pdf");
    });

    it("runs the secret scan over the converted text", async () => {
      const pat = `memrain_${"cd34".repeat(16)}`;
      const docx = makeZip({ "word/document.xml": `<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>token ${pat}</w:t></w:r></w:p></w:body></w:document>` });
      const type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      const res = await handleIngestRoute(docReq(docx, type), deps(writeAuth));
      expect(res.status).toBe(202);
      const [event] = await queuedEvents();
      expect(event?.content).not.toContain(pat);
      expect(event?.content).toContain("[REDACTED:memrain-pat:");
    });

    it("converts a declared Outlook message and runs the secret scan over its text", async () => {
      const pat = `memrain_${"ef56".repeat(16)}`;
      const msg = makeCfb({
        "__properties_version1.0": new Uint8Array(32),
        "__substg1.0_0037001F": new Uint8Array(Buffer.from("Access for the build box\0", "utf16le")),
        "__substg1.0_1000001F": new Uint8Array(Buffer.from(`Use the token ${pat} until Friday.`, "utf16le")),
      });
      const res = await handleIngestRoute(docReq(msg, "application/vnd.ms-outlook"), deps(writeAuth));
      expect(res.status).toBe(202);
      const [event] = await queuedEvents();
      expect(event?.metadata.document_format).toBe("msg");
      expect(event?.content).toStartWith("Subject: Access for the build box\n\nUse the token ");
      expect(event?.content).not.toContain(pat);
      expect(event?.content).toContain("[REDACTED:memrain-pat:");
    });

    it("answers 422 with the reason for a document it cannot read, and queues nothing", async () => {
      const res = await handleIngestRoute(docReq(readFileSync(join(docs, "quarterly-locked.pdf")), "application/pdf"), deps(writeAuth));
      expect(res.status).toBe(422);
      const body = (await res.json()) as { error: string; message: string };
      expect(body.error).toBe("unextractable_document");
      expect(body.message).toContain("password-protected");
      expect(await jobRows()).toHaveLength(0);
    });

    it("answers a fixed message, not the extractor's reason, which can quote the file", async () => {
      const docx = makeZip({
        "_rels/.rels": `<Relationships><Relationship Type="x/officeDocument" Target="word/zz-quoted-name.xml"/></Relationships>`,
        "word/zz-quoted-name.xml": new Uint8Array(70 * 1024 * 1024),
      });
      const type = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
      const res = await handleIngestRoute(docReq(docx, type), deps(writeAuth));
      expect(res.status).toBe(422);
      const body = (await res.json()) as { error: string; reason: string; message: string };
      expect([body.error, body.reason, body.message]).toEqual(["unextractable_document", "oversize", "the document is too large to convert"]);
      expect(JSON.stringify(body)).not.toContain("zz-quoted-name");
    });

    it("converts one document per client at a time, and at most MEMRAIN_INGEST_EXTRACT_MAX_INFLIGHT in all", async () => {
      const pdf = readFileSync(join(docs, "quarterly.pdf"));
      const sameClient = await Promise.all([
        handleIngestRoute(docReq(pdf, "application/pdf"), deps(writeAuth)),
        handleIngestRoute(docReq(pdf, "application/pdf"), deps(writeAuth)),
      ]);
      expect(sameClient.map((r) => r.status).sort()).toEqual([202, 429]);
      const refused = sameClient.find((r) => r.status === 429)!;
      expect(refused.headers.get("Retry-After")).toBe("5");
      expect(((await refused.json()) as { error: string }).error).toBe("extraction_in_flight");

      process.env.MEMRAIN_INGEST_EXTRACT_MAX_INFLIGHT = "1";
      const otherClient: AuthInfo = { ...writeAuth, clientId: "other-client" };
      const twoClients = await Promise.all([
        handleIngestRoute(docReq(pdf, "application/pdf"), deps(writeAuth)),
        handleIngestRoute(docReq(pdf, "application/pdf"), deps(otherClient)),
      ]);
      expect(twoClients.map((r) => r.status).sort()).toEqual([202, 429]);
      const busy = twoClients.find((r) => r.status === 429)!;
      expect(((await busy.json()) as { error: string }).error).toBe("extraction_busy");

      // Slots are given back: the next upload converts.
      expect((await handleIngestRoute(docReq(pdf, "application/pdf"), deps(otherClient))).status).toBe(202);
    });

    it("keeps refusing other binaries: a declared document that is not one, and binary under a text type", async () => {
      const png = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13]);
      const asPdf = await handleIngestRoute(docReq(png, "application/pdf"), deps(writeAuth));
      expect(asPdf.status).toBe(415);
      expect(((await asPdf.json()) as { error: string }).error).toBe("unsupported_document");
      const asText = await handleIngestRoute(docReq(readFileSync(join(docs, "quarterly.pdf")), "text/markdown"), deps(writeAuth));
      expect(asText.status).toBe(415);
      expect(((await asText.json()) as { error: string }).error).toBe("binary_content");
      expect(await jobRows()).toHaveLength(0);
    });
  });

  it("rejects bodies over the byte cap with 413", async () => {
    process.env.MEMRAIN_INGEST_MAX_BYTES = "10";
    const res = await handleIngestRoute(
      ingestReq("this body is longer than ten bytes"),
      deps(writeAuth),
    );
    expect(res.status).toBe(413);
  });

  it("rejects an empty body with 400", async () => {
    const res = await handleIngestRoute(ingestReq(""), deps(writeAuth));
    expect(res.status).toBe(400);
  });

  it("queues an idempotent ingest_capture job and returns 202 + job_id", async () => {
    const res = await handleIngestRoute(ingestReq("# captured note"), deps(writeAuth));
    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      job_id: string;
      content_hash: string;
      source_id: string;
    };
    expect(body.job_id).toContain("ingest:webhook:shortcuts-client:");
    expect(body.content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(body.source_id).toBe("default");

    // Same content from the same client → the SAME durable job.
    const res2 = await handleIngestRoute(ingestReq("# captured note"), deps(writeAuth));
    expect(res2.status).toBe(202);
    const body2 = (await res2.json()) as { job_id: string };
    expect(body2.job_id).toBe(body.job_id);

    const rows = await jobRows();
    expect(rows.length).toBe(1);
    expect(rows[0]?.kind).toBe(INGEST_CAPTURE_JOB_KIND);

    // Different content → a different job.
    const res3 = await handleIngestRoute(ingestReq("# other note"), deps(writeAuth));
    expect(res3.status).toBe(202);
    expect((await jobRows()).length).toBe(2);
  });

  it("logs a webhook_ingest row to mcp_request_log", async () => {
    await handleIngestRoute(ingestReq("# captured"), deps(writeAuth));
    await landed("mcp_request_log");
    const r = await storage
      .engine()
      .query<{ operation: string; token_name: string }>(
        "SELECT operation, token_name FROM mcp_request_log WHERE operation = 'webhook_ingest'",
      );
    expect(r.rows.length).toBe(1);
    expect(r.rows[0]?.token_name).toBe("shortcuts-client");
  });

  it("refuses a client with no write grant before scanning, and audits nothing", async () => {
    const saved = {
      f: process.env.MEMRAIN_TENANT_FAIL_CLOSED,
      d: process.env.MEMRAIN_SECRET_SCAN_DISPOSITION,
    };
    process.env.MEMRAIN_TENANT_FAIL_CLOSED = "1";
    process.env.MEMRAIN_SECRET_SCAN_DISPOSITION = "reject";
    try {
      const { sourceId: _granted, ...noGrant } = writeAuth;
      const key = ["AK", "IA", "Q3EXAMPLE7WXYZ12"].join("");
      const res = await handleIngestRoute(ingestReq(`key ${key}`), deps(noGrant));
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe("permission_denied");
      await new Promise((r) => setTimeout(r, 50)); // any detached audit insert
      const audit = await storage.engine().query(`SELECT 1 FROM ingest_log`);
      expect(audit.rows).toHaveLength(0);
    } finally {
      for (const [k, v] of [["MEMRAIN_TENANT_FAIL_CLOSED", saved.f], ["MEMRAIN_SECRET_SCAN_DISPOSITION", saved.d]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("audits a granted client's rejected body under its own source", async () => {
    const saved = process.env.MEMRAIN_SECRET_SCAN_DISPOSITION;
    process.env.MEMRAIN_SECRET_SCAN_DISPOSITION = "reject";
    try {
      await storage.engine().query(
        `INSERT INTO sources (id, kind, path_prefix) VALUES ('tenant-a', 'other', 'tenant:tenant-a')
         ON CONFLICT DO NOTHING`,
      );
      const key = ["AK", "IA", "Q3EXAMPLE7WXYZ12"].join("");
      const res = await handleIngestRoute(ingestReq(`key ${key}`), deps({ ...writeAuth, sourceId: "tenant-a" }));
      expect(res.status).toBe(400);
      await landed("ingest_log");
      const audit = await storage.engine().query<{ source_id: string }>(
        `SELECT source_id FROM ingest_log WHERE source_type = 'secret-rejected'`,
      );
      expect(audit.rows.map((r) => r.source_id)).toEqual(["tenant-a"]);
    } finally {
      if (saved === undefined) delete process.env.MEMRAIN_SECRET_SCAN_DISPOSITION;
      else process.env.MEMRAIN_SECRET_SCAN_DISPOSITION = saved;
    }
  });

  it("keeps one job per requested slug: the same bytes sent to two slugs are two captures", async () => {
    const send = (slug?: string) => handleIngestRoute(
      ingestReq("# same bytes", { "content-type": "text/markdown", ...(slug ? { "x-memex-slug": slug } : {}) }), deps(writeAuth));
    const ids: string[] = [];
    for (const slug of ["notes/first", "notes/second", "notes/first", undefined]) {
      const res = await send(slug);
      expect(res.status).toBe(202);
      ids.push(((await res.json()) as { job_id: string }).job_id);
    }
    expect(ids[1]).not.toBe(ids[0]);
    expect(ids[2]).toBe(ids[0]);
    expect(new Set(ids).size).toBe(3);
    // Without a slug the page is named after the day, so the id names it too: credential, submitter, content hash, day.
    expect(ids[3]).toMatch(/^ingest:webhook:shortcuts-client:[^:]+:[0-9a-f]{64}:\d{4}-\d{2}-\d{2}$/);
    expect((await jobRows()).length).toBe(3);
  });

  it("keeps the same short text sent on two days as two notes, and sent twice in one day as one", async () => {
    const answers: Array<{ job_id: string; queued: boolean }> = [];
    const addresses = async () =>
      (await storage.engine().query<{ address: string }>(`SELECT payload->>'address' AS address FROM jobs ORDER BY 1`)).rows.map((r) => r.address);
    try {
      for (const at of ["2026-03-01T09:00:00Z", "2026-03-01T18:00:00Z", "2026-03-02T09:00:00Z"]) {
        setSystemTime(new Date(at));
        const res = await handleIngestRoute(ingestReq("call the office back"), deps(writeAuth));
        expect(res.status).toBe(202);
        answers.push((await res.json()) as { job_id: string; queued: boolean });
      }
    } finally {
      setSystemTime();
    }
    expect(answers.map((a) => a.queued)).toEqual([true, false, true]);
    expect(answers[1]!.job_id).toBe(answers[0]!.job_id);
    const named = await addresses();
    expect(named).toHaveLength(2);
    expect(named[0]).toMatch(/^inbox\/2026-03-01-/);
    expect(named[1]).toMatch(/^inbox\/2026-03-02-/);
  });

  it("rejects an invalid X-Memex-Slug with 400", async () => {
    const res = await handleIngestRoute(
      ingestReq("# hi", { "content-type": "text/markdown", "x-memex-slug": "Bad Slug!" }),
      deps(writeAuth),
    );
    expect(res.status).toBe(400);
  });
});

describe("content-type resolution", () => {
  it("maps the taxonomy + degrades unknown text/*", () => {
    expect(resolveIngestContentType("text/markdown; charset=utf-8")).toBe("text/markdown");
    expect(resolveIngestContentType("text/html")).toBe("text/html");
    expect(resolveIngestContentType("application/json")).toBe("application/json");
    expect(resolveIngestContentType("text/csv")).toBe("text/plain");
    expect(resolveIngestContentType("application/pdf")).toBeNull();
    expect(resolveIngestContentType("")).toBeNull();
  });
});

describe("ingest_capture job handler", () => {
  function eventFor(content: string): IngestionEvent {
    return {
      source_id: "default",
      source_kind: "webhook",
      source_uri: "test:uri",
      received_at: new Date().toISOString(),
      content_type: "text/markdown",
      content,
      content_hash: new Bun.CryptoHasher("sha256").update(content).digest("hex"),
      untrusted_payload: true,
      metadata: { client_id: "shortcuts-client" },
    };
  }

  it("lands the capture as an inbox page via page_put", async () => {
    registerIngestCaptureHandler(storage);
    const handler = getHandler(INGEST_CAPTURE_JOB_KIND);
    expect(handler).toBeDefined();
    const event = eventFor("# hello from a webhook");
    const { auth } = await mintIngestPat(storage.engine());
    const result = (await handler!({ event, principal: auth.principal }, { job: {} as JobRow })) as Record<string, unknown>;
    const slug = defaultSlugForEvent(event);
    expect(result.slug).toBe(slug);
    expect(result.untrusted_payload).toBe(true);
    const page = await getPage(storage, slug);
    expect(page?.markdown_body).toBe("# hello from a webhook");
    expect(page?.source_id).toBe("default");
  });

  it("aims the default slug at the submitting source and the day the capture arrived", () => {
    const event = { ...eventFor("identical bytes"), received_at: "2026-01-02T23:59:00.000Z" };
    const other = { ...event, source_id: "tenant_b" };
    expect(defaultSlugForEvent(event)).toMatch(/^inbox\/2026-01-02-[0-9a-f]{6}$/);
    expect(defaultSlugForEvent(other)).toMatch(/^inbox\/2026-01-02-[0-9a-f]{6}$/);
    expect(defaultSlugForEvent(other)).not.toBe(defaultSlugForEvent(event));
    expect(defaultSlugForEvent({ ...event })).toBe(defaultSlugForEvent(event));
  });

  it("honors a caller-provided slug", async () => {
    registerIngestCaptureHandler(storage);
    const handler = getHandler(INGEST_CAPTURE_JOB_KIND)!;
    const event = eventFor("captured with a slug");
    const { auth } = await mintIngestPat(storage.engine());
    await handler({ event, slug: "notes/from-webhook", principal: auth.principal }, { job: {} as JobRow });
    const page = await getPage(storage, "notes/from-webhook");
    expect(page?.markdown_body).toBe("captured with a slug");
  });

  it("an aborted attempt writes no page", async () => {
    registerIngestCaptureHandler(storage);
    const handler = getHandler(INGEST_CAPTURE_JOB_KIND)!;
    const abort = new AbortController();
    abort.abort(new Error("lost its claim"));
    const { auth } = await mintIngestPat(storage.engine());
    await expect(
      handler({ event: eventFor("abandoned capture"), slug: "notes/abandoned", principal: auth.principal }, { job: {} as JobRow, signal: abort.signal }),
    ).rejects.toThrow("lost its claim");
    expect(await getPage(storage, "notes/abandoned")).toBeNull();
  });

  it("throws on a malformed event (fails the job)", async () => {
    registerIngestCaptureHandler(storage);
    const handler = getHandler(INGEST_CAPTURE_JOB_KIND)!;
    const bad = { ...eventFor("x"), content_hash: "nope" };
    await expect(handler({ event: bad }, { job: {} as JobRow })).rejects.toThrow(
      /invalid event/,
    );
  });
});

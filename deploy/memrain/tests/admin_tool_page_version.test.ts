/**
 * The admin brain explorer's page_get: `version` picks the stored body of that
 * version, and a page too long for one answer comes in parts.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { ADMIN_TOOL_RESPONSE_CAP, handleAdminTool, PAGE_PART_BYTES, sanitizeAdminToolArgs } from "../src/http/admin-tool.ts";

setDefaultTimeout(30000);

let tmp: string;
let storage: Storage;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-admin-tool-version-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
});

afterEach(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

const ask = (args: Record<string, unknown>) => handleAdminTool(
  new Request("http://x/admin/api/tool", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "page_get", arguments: args }),
  }),
  { storage },
);
const pageGet = async (args: Record<string, unknown>) => {
  const res = await ask(args);
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: { page: { markdown_body: string } } }).data.page;
};

describe("admin page_get version", () => {
  // Value: protects=viewing an old version in the panel shows that version's text;
  // fails_when=the admin argument allowlist drops `version` again and the call reads the
  // current body; why_new=the allowlist silently dropped it; seam=none
  it("returns the stored body of the requested version, not the current one", async () => {
    await putPage(storage, { slug: "notes/history", markdown_body: "first body\n" });
    await putPage(storage, { slug: "notes/history", markdown_body: "second body\n" });

    expect((await pageGet({ slug: "notes/history" })).markdown_body).toContain("second body");
    expect((await pageGet({ slug: "notes/history", version: 1 })).markdown_body).toContain("first body");
  });

  // Value: protects=the clamp keeps a hostile version inside the tool's schema range;
  // fails_when=the rule is loosened to an unbounded number; why_new=same; seam=none
  it("clamps version into the tool's range", () => {
    const out = sanitizeAdminToolArgs("page_get", { slug: "a", version: 0 });
    expect(out).toEqual({ ok: true, args: { slug: "a", version: 1 } });
  });
});

interface Part {
  page: { title?: string; content_hash: string; markdown_body?: string; body_window?: string; compiled_truth?: Record<string, unknown> };
  total_bytes?: number; next_offset?: number | null; version: number;
}

/** Reads a page the way the panel does, and every part's size as it left the server. */
async function readAll(slug: string, extra: Record<string, unknown> = {}): Promise<{ text: string; parts: Part[]; longest: number }> {
  const parts: Part[] = [];
  let text = "";
  let longest = 0;
  for (let offset: number | null = 0; offset !== null;) {
    const res = await ask({ slug, max_bytes: PAGE_PART_BYTES, ...extra, ...(parts.length === 0 ? {} : { offset, expect_hash: parts[0]!.page.content_hash }) });
    const raw = await res.text();
    expect([res.status, raw.slice(0, 200)]).toEqual([200, expect.any(String)]);
    longest = Math.max(longest, raw.length);
    const part = (JSON.parse(raw) as { data: Part }).data;
    parts.push(part);
    text += part.page.markdown_body ?? part.page.body_window ?? "";
    offset = part.next_offset ?? null;
  }
  return { text, parts, longest };
}

const MB2 = 2 * 1024 * 1024;
/** Filled with `unit` until it is past two megabytes. */
const long = (unit: string) => unit.repeat(Math.ceil(MB2 / Buffer.byteLength(unit)));

describe("a page too long for one answer", () => {
  // Value: protects=every long page a person opens arrives whole, in parts that fit the panel's answer;
  // fails_when=the route drops the part arguments, a part splits a character, or a text full of quotes and control
  // characters outgrows the answer once it is JSON; why_new=the panel answered response_too_large; seam=none
  const bodies: Array<[string, string]> = [
    ["long lines", long(`${"The meeting went on about the budget. ".repeat(400)}\n\n`)],
    ["no line break at all", long("word ")],
    ["emoji and Cyrillic", long("Привет 👩‍👩‍👧 мир 🇩🇪 é ")],
    ["quotes and backslashes", long("\"\\\n")],
    ["control characters", long("\u0001")],
  ];
  for (const [name, body] of bodies) {
    it(`reads two megabytes of ${name} without losing a character`, async () => {
      await putPage(storage, { slug: "notes/long", markdown_body: body });
      const { text, parts, longest } = await readAll("notes/long");
      expect(text === body).toBe(true);
      expect(parts[0]!.total_bytes).toBe(Buffer.byteLength(body));
      expect(parts.length).toBe(Math.ceil(Buffer.byteLength(body) / PAGE_PART_BYTES));
      expect(longest).toBeLessThan(ADMIN_TOOL_RESPONSE_CAP);
    });
  }

  it("sends a page of ordinary size whole, in one answer, as a reader without parts gets it", async () => {
    await putPage(storage, { slug: "notes/short", markdown_body: "word ".repeat(39_000) });
    const [asked, plain] = await Promise.all([ask({ slug: "notes/short", max_bytes: PAGE_PART_BYTES }), ask({ slug: "notes/short" })]);
    expect(await asked.json()).toEqual(await plain.json());
  });

  it("opens a page whose stored details alone would fill the answer", async () => {
    const huge = { connector: "notion", voicenotes_id: "v1", blob: "x".repeat(ADMIN_TOOL_RESPONSE_CAP) };
    await putPage(storage, { slug: "notes/details", markdown_body: "short text", compiled_truth: huge });
    const { text, parts } = await readAll("notes/details");
    expect(text).toBe("short text");
    expect(parts[0]!.page.compiled_truth).toEqual({ connector: "notion", voicenotes_id: "v1" });
  });

  // Value: protects=a page opens whatever an importer or an app left in its details; fails_when=a detail the panel
  // shows is copied into every part however long it is, or whatever type it has; why_new=only the other details were
  // left out; seam=none
  it("opens a page whose title, connector or recording id would fill the answer or is no text", async () => {
    const huge = "x".repeat(1_050_000);
    for (const truth of [{ connector: huge }, { voicenotes_id: huge }, { connector: { deep: huge }, voicenotes_id: [huge] }]) {
      await putPage(storage, { slug: "notes/odd", title: "Odd", markdown_body: long("\u0001"), compiled_truth: truth });
      const { parts, longest } = await readAll("notes/odd");
      expect(parts[0]!.page.compiled_truth).toEqual({});
      expect(longest).toBeLessThan(ADMIN_TOOL_RESPONSE_CAP);
    }
    // The index on titles takes no longer one; a quote counts double in JSON.
    await putPage(storage, { slug: "notes/titled", title: `Start ${"\"".repeat(200_000)}`, markdown_body: long("\u0001") });
    const { title } = (await readAll("notes/titled")).parts[0]!.page;
    expect([title!.startsWith('Start "'), title!.length]).toEqual([true, 2_000]);
  });

  // Value: protects=a caller that asks for the text from a place gets it from there; fails_when=`offset` is dropped
  // without a word and the whole page comes back from its start; why_new=the cut hung on max_bytes alone; seam=none
  it("cuts from `offset` with the usual part size when no size is named", async () => {
    const body = "0123456789".repeat(40_000);
    await putPage(storage, { slug: "notes/offset", markdown_body: body });
    const { data } = (await (await ask({ slug: "notes/offset", offset: 200_005 })).json()) as { data: Part };
    expect([data.page.body_window === body.slice(200_005, 200_005 + PAGE_PART_BYTES), data.next_offset]).toEqual([true, 200_005 + PAGE_PART_BYTES]);
  });

  // Value: protects=a credential's marker is read whole though a part ends inside it, and no part shows more than the
  // stored text; fails_when=a part drops or repeats a byte at such a border; why_new=never tested; seam=none
  it("joins a marker for a removed credential that lies across the end of a part", async () => {
    const marker = "[REDACTED:generic-api-key:k:0123456789abcdef]";
    for (const inside of [1, 10, marker.length - 1]) {
      const body = `${"é".repeat((PAGE_PART_BYTES - inside - 1) / 2)}${"-".repeat((PAGE_PART_BYTES - inside) % 2 === 0 ? 2 : 1)}${marker} and more. ${"word ".repeat(50_000)}`;
      await putPage(storage, { slug: "notes/marker", markdown_body: body });
      const stored = await pageGet({ slug: "notes/marker" });
      const { text, parts } = await readAll("notes/marker");
      expect(parts[0]!.page.body_window!.endsWith("]")).toBe(false);
      expect(parts[0]!.page.body_window!.lastIndexOf("[")).toBeGreaterThan(0);
      expect(text === stored.markdown_body).toBe(true);
      expect(text.split(marker)).toHaveLength(2);
    }
  });

  it("reads an earlier version in parts too", async () => {
    const old = long("The first text. ");
    await putPage(storage, { slug: "notes/history", markdown_body: old });
    await putPage(storage, { slug: "notes/history", markdown_body: "The second text." });
    expect((await readAll("notes/history", { version: 1 })).text === old).toBe(true);
  });

  // Value: protects=a person never reads the start of one text joined to the end of another; fails_when=the hash of
  // the text the reader began with is not compared; why_new=parts are new to the panel; seam=none
  it("says that the page changed between two parts, also when it was deleted and written anew", async () => {
    await putPage(storage, { slug: "notes/edited", markdown_body: long("before ") });
    const first = ((await (await ask({ slug: "notes/edited", max_bytes: PAGE_PART_BYTES })).json()) as { data: Part }).data;
    const next = { slug: "notes/edited", max_bytes: PAGE_PART_BYTES, offset: first.next_offset, expect_hash: first.page.content_hash };
    expect((await ask(next)).status).toBe(200);
    // A new title leaves the text as it was.
    await putPage(storage, { slug: "notes/edited", title: "New title" });
    expect((await ask(next)).status).toBe(200);
    await putPage(storage, { slug: "notes/edited", markdown_body: long("after ") });
    const changed = await ask(next);
    expect(changed.status).toBe(409);
    expect(await changed.json()).toEqual({ ok: false, error: "page_changed", message: "This page was changed while you were reading it." });
    await storage.engine().query(`UPDATE pages SET deleted_at = now() WHERE slug = 'notes/edited'`);
    expect(await (await ask(next)).json()).toMatchObject({ ok: false, error: "not_found" });
  });

  it("holds the part arguments to what the answer can carry", () => {
    expect(sanitizeAdminToolArgs("page_get", { slug: "a", offset: -5, max_bytes: 1e9, expect_hash: "h" }))
      .toEqual({ ok: true, args: { slug: "a", offset: 0, max_bytes: PAGE_PART_BYTES, expect_hash: "h" } });
  });
});

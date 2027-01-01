import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { getPage, pageVersions, putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { dispatchTool, type DispatchOptions } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { junkPatternsOn } from "./helpers/junk-patterns.ts";

junkPatternsOn();

const auth: AuthInfo = { token: "test", clientId: "test", scopes: ["read", "write"],
  sourceId: "version-a", allowedSources: ["version-a"], isPublic: false };
for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`historical page read (${name})`, () => {
  let db: Awaited<ReturnType<typeof open>>;
  const read = (args: Record<string, unknown>, opts: DispatchOptions = {}) =>
    dispatchTool(db.storage, { name: "page_get", arguments: args }, opts);
  beforeAll(async () => {
    db = await open();
    for (const id of ["version-a", "version-b"]) await registerSource(db.storage.engine(), { id, kind: "vault", pathPrefix: `/${id}` });
    for (const body of ["Old content", "Current content"]) await putPage(db.storage, {
      slug: "notes/history", source_id: "version-a", title: "Current title", markdown_body: body, compiled_truth: { summary: body },
    });
    await putPage(db.storage, { slug: "notes/large-history", source_id: "version-a", markdown_body: "# Old heading\n" + "Large original body.\n".repeat(16000) });
    await putPage(db.storage, { slug: "notes/large-history", source_id: "version-a", markdown_body: "Small current body." });
    await putPage(db.storage, { slug: "notes/held-history", source_id: "version-a", markdown_body: "# Private old heading\nOld held content" });
    const held = await dispatchTool(db.storage, { name: "page_put", arguments: {
      slug: "notes/held-history", markdown_body: "Checking your browser before accessing example.com. Cloudflare Ray ID: 8badf00d",
    } }, { authInfo: auth });
    expect(held.isError).toBeFalsy();
    await putPage(db.storage, { slug: "life/diary/history", source_id: "version-a", markdown_body: "Diary content" });
  });
  afterAll(async () => { await db.close(); });

  it("returns the requested snapshot and distinguishes it from the current version", async () => {
    const result = await read({ slug: "notes/history", version: 1 }, { authInfo: auth });
    expect(result.isError).toBeFalsy();
    const r = JSON.parse(result.content[0]!.text);
    const old = (await pageVersions(db.storage, "notes/history"))[1]!;
    expect(r).toMatchObject({ version: 1, current_version: 2, written_at: old.written_at,
      page: { markdown_body: "Old content", compiled_truth: { summary: "Old content" }, content_hash: old.hash_new, title: "Current title" } });
    expect((await getPage(db.storage, "notes/history"))!.markdown_body).toBe("Current content");
  });

  it("reports a missing version only after the caller can read the page", async () => {
    const missing = await read({ slug: "notes/history", version: 99 }, { authInfo: auth });
    expect(missing.isError).toBe(true);
    expect(JSON.parse(missing.content[0]!.text).error).toBe("version_not_found");
    const foreign = await read({ slug: "notes/history", version: 99 }, {
      authInfo: { ...auth, sourceId: "version-b", allowedSources: ["version-b"] },
    });
    expect(JSON.parse(foreign.content[0]!.text).error).toBe("not_found");
    const diary = await read({ slug: "life/diary/history", version: 1 }, { authInfo: auth });
    expect(JSON.parse(diary.content[0]!.text).error).toBe("not_found");
  });

  it("known_as_of reads the version stored at that time, for an unrestricted reader only", async () => {
    const e = db.storage.engine();
    await e.query(`UPDATE page_versions SET written_at = CASE version_n WHEN 1 THEN '2026-01-01T00:00:00Z'::timestamptz
                     ELSE '2026-02-01T00:00:00Z'::timestamptz END WHERE slug = 'notes/history'`);
    const at = async (known_as_of: string, opts: DispatchOptions = {}) => JSON.parse((await read({ slug: "notes/history", known_as_of }, opts)).content[0]!.text);
    expect(await at("2026-01-15")).toMatchObject({ version: 1, current_version: 2, page: { markdown_body: "Old content" } });
    expect(await at("2026-03-01T00:00:00Z")).toMatchObject({ version: 2, page: { markdown_body: "Current content" } });
    const before = await at("2025-12-31");
    expect(before.error).toBe("version_not_found");
    expect(before.message).toContain("had no stored version at 2025-12-31");
    // A credential that is not the owner: today's folder and quarantine verdicts say nothing about an old body.
    const member = await at("2026-01-15", { authInfo: auth });
    expect(member.error).toBe("permission_denied");
    expect(JSON.stringify(member)).not.toContain("Old content");
    expect((await at("2026-01-15", { isPublic: true })).error).toBe("permission_denied");
    expect((await at("not a date")).error).toBe("invalid_params");
    // JS Date reads these, Postgres does not: refused as bad input, never a failed cast.
    for (const bad of ["1", "2026", "2026-02-31", "January 5, 2026"]) expect((await at(bad)).error).toBe("invalid_params");
    expect((await at("2026-01-15T10:00:00+02:00")).version).toBe(1);
    expect(JSON.parse((await read({ slug: "notes/history", known_as_of: "2026-01-15", version: 1 })).content[0]!.text).error).toBe("invalid_params");
  });

  it("known_as_of refuses a time whose stored version was pruned, instead of an older body", async () => {
    const e = db.storage.engine();
    // v1 written 2026-01-01, v2 2026-02-01 (the test above); a version written 2026-01-20 was pruned.
    const prune = await e.query<{ id: string }>(`INSERT INTO page_version_prunes (pages, versions, bytes, plan_hash, export_file, export_sha256)
      VALUES (1, 1, 1, 'h', '/x.jsonl', $1) RETURNING id::text AS id`, ["b".repeat(64)]);
    await e.query(`INSERT INTO page_version_pruned_hashes (slug, content_hash, written_at, version_n, prune_id) VALUES ('notes/history', 'gone', '2026-01-20T00:00:00Z', 7, $1)`,
      [prune.rows[0]!.id]);
    const at = async (known_as_of: string) => JSON.parse((await read({ slug: "notes/history", known_as_of })).content[0]!.text);
    expect(await at("2026-01-15")).toMatchObject({ version: 1, page: { markdown_body: "Old content" } });
    const gone = await at("2026-01-25");
    expect(gone.error).toBe("version_not_found");
    expect(gone.message).toContain("pruned");
    expect(JSON.stringify(gone)).not.toContain("Old content");
    expect(await at("2026-03-01")).toMatchObject({ version: 2 });
    // A pruned later version written in the same instant as the one found (one transaction).
    await e.query(`INSERT INTO page_version_pruned_hashes (slug, content_hash, written_at, version_n, prune_id) VALUES ('notes/history', 'same', '2026-01-01T00:00:00Z', 8, $1)`,
      [prune.rows[0]!.id]);
    expect((await at("2026-01-15")).error).toBe("version_not_found");
    await e.query(`DELETE FROM page_version_prunes`);
  });

  it("withholds historical bodies and headings under current quarantine", async () => {
    const held = await read({ slug: "notes/held-history", version: 1, max_bytes: 10 }, { authInfo: auth });
    expect(held.isError).toBeFalsy();
    const r = JSON.parse(held.content[0]!.text);
    expect(r.notice).toBe("page_quarantined");
    expect(r.headings).toBeUndefined();
    expect(JSON.stringify(r)).not.toContain("Private old heading");
    expect(r.page.markdown_body).toBeUndefined();
  });

  // Value: protects=an old body is read only by a caller that owns or writes its source; fails_when=any grant that
  // reads the page today reads its history; why_new=known_as_of above is refused to every remote caller.
  it("refuses an old body and the reasons of changes to a remote caller that does not write the page's source", async () => {
    await db.storage.engine().query("UPDATE page_versions SET change_reason = 'dropped the old figure' WHERE slug = 'notes/history'");
    const callers: DispatchOptions[] = [
      { authInfo: { ...auth, scopes: ["read"] } },
      { authInfo: { ...auth, sourceId: "version-b", allowedSources: ["version-a", "version-b"] } },
      { authInfo: { token: "t", clientId: "unscoped", scopes: ["read", "write"], isPublic: false } },
      { isPublic: true },
    ];
    for (const opts of callers) {
      const old = await read({ slug: "notes/history", version: 1 }, opts);
      expect(old.content[0]!.text).toContain("permission_denied");
      expect(old.content[0]!.text).not.toContain("Old content");
      const versions = async (args: Record<string, unknown>) =>
        (await dispatchTool(db.storage, { name: "page_versions", arguments: { slug: "notes/history", ...args } }, opts)).content[0]!.text;
      expect(await versions({ include_body: true })).toContain("permission_denied");
      expect(JSON.parse(await versions({})).versions).toHaveLength(2);
      expect(await versions({})).not.toContain("dropped the old figure");
    }
    const own = await dispatchTool(db.storage, { name: "page_versions", arguments: { slug: "notes/history", include_body: true } }, { authInfo: auth });
    expect(own.content[0]!.text).toContain("Old content");
    expect(own.content[0]!.text).toContain("dropped the old figure");
  });

  it("windows a large historical body while retaining the current stored page", async () => {
    const result = await read({ slug: "notes/large-history", version: 1 });
    expect(result.isError).toBeFalsy();
    const r = JSON.parse(result.content[0]!.text);
    expect(r.partial).toBe(true);
    expect("markdown_body" in r.page).toBe(false);
    expect(r.page.body_window.startsWith("# Old heading\n")).toBe(true);
    expect(Buffer.byteLength(r.page.body_window)).toBeLessThanOrEqual(262144);
    expect((await getPage(db.storage, "notes/large-history"))!.markdown_body).toBe("Small current body.");
  });
});

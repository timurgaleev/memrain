/**
 * On a team brain a remote caller writes a page in a member's personal or
 * connector source only when it is bound to that member. The source fence in
 * putPage only judges a caller that names a write source, so a key with no
 * write source (an unbound PAT, the owner's unscoped key, the public bearer)
 * used to overwrite, append to, delete, restore and revert a member's page it
 * cannot even read. Such a key now has no page write at all. The local operator
 * path (no authInfo) keeps writing.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { registerSource } from "../src/core/sources.ts";
import { deletePage, putPage } from "../src/core/pages.ts";
import { disableMember, type MemberActor } from "../src/core/members.ts";
import { ensureMemberSource } from "../src/core/member-sources.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { addTag, removeTag } from "../src/core/tags.ts";
import { addTimelineEvent } from "../src/core/timeline.ts";
import { putRawData } from "../src/core/raw-data.ts";
import { addLink, removeLink } from "../src/core/links.ts";
import { setWriteFence, withIsolationScope } from "../src/core/member-isolation.ts";
import { seedMember } from "./helpers/member-seed.ts";

const OPS: MemberActor = { actor: "ops", via: "cli" };
const SLUG = "notes/zoe-secret";
const CONNECTOR_SLUG = "mail/zoe-inbox";
let connectorSource = "";

const cred = (clientId: string, extra: Partial<AuthInfo> = {}): AuthInfo => ({
  token: `t-${clientId}`, clientId, scopes: ["read", "write"], isPublic: false, ...extra,
});
const unbound = cred("old-pat");
const ownerUnscoped = cred("tom-laptop", { memberId: "tom" });
const ownerDefault = cred("claude-web", { memberId: "tom", sourceId: "default", allowedSources: ["default"] });
const zoeScoped = cred("zoe-laptop", { memberId: "zoe", sourceId: "person-zoe", allowedSources: ["person-zoe"] });

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`member write fence (${engine.name})`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  type Opts = Parameters<typeof dispatchTool>[2];
  const call = async (name: string, args: Record<string, unknown>, opts: Opts) => {
    const r = await dispatchTool(db.storage, { name, arguments: args }, opts);
    const text = r.content[0]!.text;
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(text) as Record<string, unknown>; } catch { body = { raw: text }; }
    return { isError: r.isError === true, body };
  };
  const row = async (slug = SLUG) => (await db.storage.engine().query<{ source_id: string; markdown_body: string; deleted: boolean }>(
    `SELECT source_id, markdown_body, deleted_at IS NOT NULL AS deleted FROM pages WHERE slug = $1`, [slug])).rows[0];
  const refused = (r: { isError: boolean; body: Record<string, unknown> }) => {
    expect(r.isError).toBe(true);
    expect(r.body.error).toBe("permission_denied");
  };
  /** The answer on the member's page is the one a page that was never written gives. */
  const asMissing = async (name: string, args: (slug: string) => Record<string, unknown>, opts: Opts) => {
    const answer = async (slug: string) => JSON.stringify(await call(name, args(slug), opts)).replaceAll(slug, "<page>");
    expect(await answer(SLUG)).toBe(await answer("notes/never-written"));
  };

  beforeEach(async () => {
    db = await engine.open();
    const e = db.storage.engine();
    for (const id of ["person-tom", "person-zoe"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
    await seedMember(e, "tom", { personalSource: "person-tom" }, OPS);
    await seedMember(e, "zoe", { personalSource: "person-zoe" }, OPS);
    await setOwner(e, "tom");
    connectorSource = await e.transaction((tx) => ensureMemberSource(tx, "zoe", "mailbox"));
    await putPage(db.storage, { slug: SLUG, markdown_body: "ORIGINAL", source_id: "person-zoe" });
    await putPage(db.storage, { slug: CONNECTOR_SLUG, markdown_body: "INBOX", source_id: connectorSource });
  });
  afterEach(async () => {
    delete process.env.MEMRAIN_PUBLIC_WRITE;
    await db.close();
  });

  it("refuses an unbound key's put, append, edit, delete, rename on a member's page", async () => {
    refused(await call("page_put", { slug: SLUG, markdown_body: "OVERWRITTEN" }, { authInfo: unbound }));
    await asMissing("page_append", (slug) => ({ slug, content: "APPENDED" }), { authInfo: unbound });
    await asMissing("page_edit", (slug) => ({ slug, expected_version: 1, edits: [{ old_text: "ORIGINAL", new_text: "EDITED" }] }), { authInfo: unbound });
    await asMissing("page_delete", (slug) => ({ slug }), { authInfo: unbound });
    await asMissing("page_rename", (from) => ({ from, to: "notes/stolen", expected_version: 1 }), { authInfo: unbound });
    expect(await row()).toEqual({ source_id: "person-zoe", markdown_body: "ORIGINAL", deleted: false });
    expect(await row("notes/stolen")).toBeUndefined();
  });

  it("refuses an unbound key's restore and revert of a member's page", async () => {
    await putPage(db.storage, { slug: SLUG, markdown_body: "SECOND", source_id: "person-zoe" });
    await asMissing("page_revert", (slug) => ({ slug, version: 1 }), { authInfo: unbound });
    expect((await row())?.markdown_body).toBe("SECOND");
    await deletePage(db.storage, SLUG, "ops", "person-zoe");
    await asMissing("page_restore", (slug) => ({ slug }), { authInfo: unbound });
    expect((await row())?.deleted).toBe(true);
  });

  it("refuses a connector source page too, and the tags, links, timeline and raw data on it", async () => {
    refused(await call("page_put", { slug: CONNECTOR_SLUG, markdown_body: "OVERWRITTEN" }, { authInfo: unbound }));
    await asMissing("add_tag", (slug) => ({ slug, tag: "pwned" }), { authInfo: unbound });
    await asMissing("add_timeline_event", (slug) => ({ slug, occurred_at: "2026-12-01", event: "pwned" }), { authInfo: unbound });
    await asMissing("put_raw_data", (slug) => ({ slug, source: "x", data: { a: 1 } }), { authInfo: unbound });
    await asMissing("link", (source_slug) => ({ source_slug, target_slug: CONNECTOR_SLUG, type: "mentions" }), { authInfo: unbound });
    expect((await row(CONNECTOR_SLUG))?.markdown_body).toBe("INBOX");
    const hung = await db.storage.engine().query(
      `SELECT slug FROM tags WHERE slug = $1 UNION ALL SELECT slug FROM timeline_events WHERE slug = $1
       UNION ALL SELECT slug FROM raw_data WHERE slug = $1 UNION ALL SELECT source_slug FROM links WHERE source_slug = $1`, [SLUG]);
    expect(hung.rows).toHaveLength(0);
  });

  it("refuses a link whose target slugifies into a member's page", async () => {
    await putPage(db.storage, { slug: "notes/shared", markdown_body: "SHARED" });
    refused(await call("link", { source_slug: "notes/shared", target_slug: "Notes/Zoe Secret", type: "mentions" }, { authInfo: unbound }));
    const links = async () => (await db.storage.engine().query(`SELECT 1 FROM links WHERE target_slug = $1`, [SLUG])).rows;
    expect(await links()).toHaveLength(0);
    // One the operator made stays: a key with no write source has no unlink.
    await addLink(db.storage, { source_slug: "notes/shared", target_slug: SLUG, type: "mentions" });
    const un = await call("unlink", { source_slug: "notes/shared", target_slug: "Notes/Zoe Secret", type: "mentions" }, { authInfo: unbound });
    refused(un);
    expect(await links()).toHaveLength(1);
  });

  it("refuses page-row writes in the write path itself, not only at dispatch", async () => {
    await putPage(db.storage, { slug: "notes/shared", markdown_body: "SHARED" });
    const holders = new Map([["person-tom", "tom"], ["person-zoe", "zoe"], [connectorSource, "zoe"]]);
    const fenced = <T>(fn: () => Promise<T>) => withIsolationScope(() => {
      setWriteFence({ member: null, holders });
      return fn();
    });
    const denied = async (p: Promise<unknown>, code = "not_found") => {
      const e = await p.then(() => null, (err: unknown) => err as { code?: string });
      expect(e?.code).toBe(code);
    };
    await denied(fenced(() => addTag(db.storage, SLUG, "pwned")));
    // Removing a tag from a missing page is a quiet no-op, so here too; the tag stays.
    await addTag(db.storage, SLUG, "kept");
    await fenced(() => removeTag(db.storage, SLUG, "kept"));
    expect((await db.storage.engine().query(`SELECT 1 FROM tags WHERE slug = $1 AND tag = 'kept'`, [SLUG])).rows).toHaveLength(1);
    await denied(fenced(() => addTimelineEvent(db.storage, { slug: SLUG, occurred_at: "2026-12-01", event: "pwned" })));
    await denied(fenced(() => putRawData(db.storage, SLUG, "x", { a: 1 })));
    await denied(fenced(() => addLink(db.storage, { source_slug: "notes/shared", target_slug: "Notes/Zoe Secret", type: "mentions" })), "permission_denied");
    await addLink(db.storage, { source_slug: SLUG, target_slug: "notes/shared", type: "mentions" });
    expect(await fenced(() => removeLink(db.storage, { source_slug: SLUG, target_slug: "notes/shared", type: "mentions" }))).toMatchObject({ removed: 0 });
    // Bound to the holder, the same writes go through.
    const own = <T>(fn: () => Promise<T>) => withIsolationScope(() => {
      setWriteFence({ member: "zoe", holders });
      return fn();
    });
    await own(() => addTag(db.storage, SLUG, "mine"));
    await own(() => addTimelineEvent(db.storage, { slug: SLUG, occurred_at: "2026-12-01", event: "mine" }));
    await own(() => addLink(db.storage, { source_slug: SLUG, target_slug: CONNECTOR_SLUG, type: "mentions" }));
    await own(() => removeTag(db.storage, SLUG, "mine"));
    await own(() => removeLink(db.storage, { source_slug: SLUG, target_slug: CONNECTOR_SLUG, type: "mentions" }));
  });

  it("refuses the owner's unscoped and default-scoped keys", async () => {
    refused(await call("page_put", { slug: SLUG, markdown_body: "BY-OWNER" }, { authInfo: ownerUnscoped }));
    await asMissing("page_append", (slug) => ({ slug, content: "BY-OWNER" }), { authInfo: ownerUnscoped });
    refused(await call("page_put", { slug: SLUG, markdown_body: "BY-OWNER" }, { authInfo: ownerDefault }));
    expect((await row())?.markdown_body).toBe("ORIGINAL");
  });

  it("refuses the public bearer even with public writes on", async () => {
    process.env.MEMRAIN_PUBLIC_WRITE = "1";
    const r = await call("page_put", { slug: SLUG, markdown_body: "BY-PUBLIC" }, { isPublic: true });
    expect(r.isError).toBe(true);
    expect((await row())?.markdown_body).toBe("ORIGINAL");
  });

  it("refuses an unbound key after the member was disabled", async () => {
    await disableMember(db.storage.engine(), "zoe", OPS);
    refused(await call("page_put", { slug: SLUG, markdown_body: "AFTER-DISABLE" }, { authInfo: unbound }));
    expect((await row())?.markdown_body).toBe("ORIGINAL");
  });

  it("refuses a new page in a member source the key is not bound to", async () => {
    const loose = cred("loose-zoe", { sourceId: "person-zoe", allowedSources: ["person-zoe"] });
    const zoeIntoTom = cred("zoe-odd", { memberId: "zoe", sourceId: "person-tom", allowedSources: ["person-tom"] });
    const tomIntoZoe = cred("tom-odd", { memberId: "tom", sourceId: "person-zoe", allowedSources: ["person-zoe"] });
    refused(await call("page_put", { slug: "notes/new-a", markdown_body: "NEW" }, { authInfo: loose }));
    refused(await call("page_put", { slug: "notes/new-b", markdown_body: "NEW" }, { authInfo: zoeIntoTom }));
    refused(await call("page_put", { slug: "notes/new-c", markdown_body: "NEW" }, { authInfo: tomIntoZoe }));
    for (const slug of ["notes/new-a", "notes/new-b", "notes/new-c"]) expect(await row(slug)).toBeUndefined();
    const own = await call("page_put", { slug: "notes/new-own", markdown_body: "NEW" }, { authInfo: zoeScoped });
    expect(own.isError).toBe(false);
    expect((await row("notes/new-own"))?.source_id).toBe("person-zoe");
  });

  it("refuses a purge of a member's deleted page by a key not bound to her", async () => {
    const admin = ["read", "write", "admin"];
    const loose = cred("loose-zoe", { scopes: admin, sourceId: "person-zoe", allowedSources: ["person-zoe"] });
    const zoeAdmin = { ...zoeScoped, scopes: admin };
    await deletePage(db.storage, SLUG, "ops", "person-zoe");
    refused(await call("purge_deleted_pages", { slugs: [SLUG], older_than_hours: 0 }, { authInfo: loose }));
    refused(await call("purge_deleted_pages", { older_than_hours: 0 }, { authInfo: loose }));
    expect((await row())?.deleted).toBe(true);
    const own = await call("purge_deleted_pages", { slugs: [SLUG], older_than_hours: 0 }, { authInfo: zoeAdmin });
    expect(own.isError).toBe(false);
    expect(own.body.slugs).toEqual([SLUG]);
    expect(await row()).toBeUndefined();
    await deletePage(db.storage, CONNECTOR_SLUG, "ops", connectorSource);
    const local = await call("purge_deleted_pages", { slugs: [CONNECTOR_SLUG], older_than_hours: 0 }, {});
    expect(local.isError).toBe(false);
    expect(await row(CONNECTOR_SLUG)).toBeUndefined();
  });

  it("lets the member's own keys write its pages", async () => {
    const put = await call("page_put", { slug: SLUG, markdown_body: "BY-ZOE" }, { authInfo: zoeScoped });
    expect(put.isError).toBe(false);
    const append = await call("page_append", { slug: CONNECTOR_SLUG, content: "MORE" },
      { authInfo: cred("zoe-mail", { memberId: "zoe", sourceId: connectorSource, allowedSources: [connectorSource] }) });
    expect(append.isError).toBe(false);
    const scoped = await call("page_append", { slug: SLUG, content: "SCOPED" }, { authInfo: zoeScoped });
    expect(scoped.isError).toBe(false);
    expect((await row())?.markdown_body).toContain("BY-ZOE");
    expect((await row())?.markdown_body).toContain("SCOPED");
  });

  it("leaves an unbound key's writes to shared pages alone", async () => {
    const put = await call("page_put", { slug: "notes/shared", markdown_body: "SHARED" }, { authInfo: { ...unbound, sourceId: "default" } });
    expect(put.isError).toBe(false);
    expect((await row("notes/shared"))?.source_id).toBe("default");
  });

  it("keeps the local operator path writing member pages", async () => {
    const put = await call("page_put", { slug: SLUG, markdown_body: "BY-OPERATOR" }, {});
    expect(put.isError).toBe(false);
    await putPage(db.storage, { slug: SLUG, markdown_body: "BY-SYNC" });
    const del = await call("page_delete", { slug: SLUG }, {});
    expect(del.isError).toBe(false);
    const restore = await call("page_restore", { slug: SLUG }, {});
    expect(restore.isError).toBe(false);
    expect(await row()).toEqual({ source_id: "person-zoe", markdown_body: "BY-SYNC", deleted: false });
  });
});

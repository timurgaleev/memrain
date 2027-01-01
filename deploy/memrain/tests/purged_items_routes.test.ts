/**
 * The list of purged pages and Allow again behind the admin (http/purged-items.ts).
 * Value: protects=the owner letting a purged page in again from the panel, and only a page that was purged;
 * fails_when=the route is not mounted, answers a malformed request, or says yes to a page nobody purged.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { Storage } from "../src/core/storage.ts";
import { deletePage, putPage } from "../src/core/pages.ts";
import { FOLDER_RULES_FLAG_KEY } from "../src/core/folder-access.ts";
import { addRule } from "../src/core/folder-rules.ts";
import { purgeDeletedPages } from "../src/core/pages-purge.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";

setDefaultTimeout(60_000);
const HOST = "https://brain.example.test";

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`purged items routes (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  const admin = async (path: string, body?: unknown) => {
    const r = new Request(`${HOST}/admin/api/purged${path}`, {
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }), headers: { origin: HOST },
    });
    return (await handleAdminApi(r, new URL(r.url), { storage: db.storage, requireAdmin: () => true }))!;
  };
  const slugs = async () => ((await (await admin("")).json()) as { items: Array<{ slug: string }> }).items.map((i) => i.slug);

  beforeAll(async () => {
    db = await open();
    await putPage(db.storage, { slug: "mail/a", markdown_body: "a mail" });
    await deletePage(db.storage, "mail/a");
    await purgeDeletedPages(db.storage.engine(), 0, undefined, { slugs: ["mail/a"], tombstone: true });
  });
  afterAll(async () => { await db.close(); });

  it("lists a purged page and lets it in again", async () => {
    expect(await slugs()).toEqual(["mail/a"]);
    expect((await admin("/allow", { source_id: "default", slug: "mail/b" })).status).toBe(404);
    expect((await admin("/allow", { slug: 1 })).status).toBe(400);
    expect((await admin("/allow", { source_id: "default", slug: "mail/a" })).status).toBe(200);
    expect(await slugs()).toEqual([]);
  });

  it("keeps the owner in the admin to the folder rules too", async () => {
    const e = db.storage.engine();
    const both = ["closed/own", "open/own"];
    for (const slug of both) {
      await putPage(db.storage, { slug, markdown_body: `text of ${slug}` });
      await deletePage(db.storage, slug);
    }
    await purgeDeletedPages(e, 0, undefined, { slugs: both, tombstone: true });
    await addRule(e, { source: "default", prefix: "closed/", readers: ["member:bob"] }, { actor: "ops", via: "cli" });
    await e.query(`INSERT INTO config (key, value) VALUES ($1, '1') ON CONFLICT (key) DO UPDATE SET value = '1'`, [FOLDER_RULES_FLAG_KEY]);
    expect(await slugs()).toEqual(["open/own"]);
    expect((await admin("/allow", { source_id: "default", slug: "closed/own" })).status).toBe(404);
    expect((await admin("/allow", { source_id: "default", slug: "open/own" })).status).toBe(200);
  });
});

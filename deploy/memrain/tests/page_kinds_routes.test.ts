/**
 * The card "Kinds of pages" (http/admin-kinds.ts) and the names it gives the page list.
 * Value: protects=no bulk change without the passkey, and the names following the list; fails_when=the route drops out
 * of STEP_UP_REQUIRED or the numbers stop carrying the names; why_new=first bulk change of pages from the panel; seam=none
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { putPage } from "../src/core/pages.ts";
import type { Storage } from "../src/core/storage.ts";
import { handleAdminApi } from "../src/http/admin-api.ts";
import { storageEngines } from "./helpers/storage-engines.ts";

const HOST = "https://brain.example.test";

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`kinds of pages routes (${name})`, () => {
  let db: { storage: Storage; close: () => Promise<void> };
  let fresh = true;
  const admin = async (path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const r = new Request(`${HOST}/admin/api/${path}`, { headers: { origin: HOST }, ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }) });
    const res = (await handleAdminApi(r, new URL(r.url), { storage: db.storage, requireAdmin: () => true, sessionFresh: () => Promise.resolve(fresh) }))!;
    return { status: res.status, body: await res.json() };
  };
  const typeOf = async (slug: string) => (await db.storage.engine().query<{ type: string }>("SELECT type FROM pages WHERE slug = $1", [slug])).rows[0]!.type;

  beforeAll(async () => {
    db = await open();
    for (let i = 0; i < 5; i++) await putPage(db.storage, { slug: `contracts/a-${i}`, title: `a-${i}`, markdown_body: "text" });
  }, 60_000);
  afterAll(() => db.close());

  const changes = [{ op: "add", one: "Contract", many: "Deals and contracts", folders: ["contracts"], move_pages: true }];

  it("offers a folder, shows without the passkey and changes only with it", async () => {
    const { body } = await admin("kinds");
    expect(body.could_be_kinds[0]).toEqual({ from: "folder", kind: { name: "contract", one: "Contract", many: "Contracts", nature: "page", expert: false, folders: ["contracts"] }, pages: 5 });
    expect((await admin("numbers")).body.names).toEqual({});
    fresh = false;
    const shown = await admin("kinds/preview", { changes });
    expect([shown.status, shown.body.moves[0].pages]).toEqual([200, 5]);
    expect(await admin("kinds", { changes, plan_hash: shown.body.plan_hash })).toEqual({ status: 403, body: { error: "reauth_required" } });
    expect(await typeOf("contracts/a-0")).toBe("note");
    fresh = true;
    expect((await admin("kinds", { changes, plan_hash: "old" })).status).toBe(409);
    expect((await admin("kinds", { changes })).status).toBe(400);
    expect((await admin("kinds", { changes, plan_hash: shown.body.plan_hash })).status).toBe(200);
    expect(await typeOf("contracts/a-0")).toBe("contract");
    expect((await admin("numbers")).body.names).toEqual({ contract: ["Contract", "Deals and contracts"] });
    const refused = await admin("kinds/preview", { changes: [{ op: "add", one: "Diary" }] });
    expect([refused.status, refused.body.message]).toEqual([400, expect.stringContaining("keeps pages private")]);
  });
});

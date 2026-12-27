/**
 * OneDrive and SharePoint folders an account leaves out, through the owner's
 * routes and real syncs against a small recorded Graph, on both engines: a
 * save lists every drive it touches again, holds what lies under a left-out
 * folder at any depth, and removes it only by the confirm of exactly what was
 * shown, once every such drive finished; a folder taken back is read again; a
 * folder that moves in or out takes its files with it; a run that writes an
 * older cursor back, fetched pages at the moment of the save, and a parent
 * Graph will not show store nothing. No request leaves the process.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { connectedAccount } from "./helpers/connected-account.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";
import { microsoftScopeSeenSince, ONEDRIVE_STREAM, parseGraphDriveCursor, sharepointStream } from "../src/core/connectors/microsoft/drive.ts";
import { readCursor, writeCursor } from "../src/core/connectors/sync-store.ts";
import type { Storage } from "../src/core/storage.ts";

setDefaultTimeout(60_000);

type Json = Record<string, unknown>;
const ME = "b!meDrive0001";
const LIB = "b!libraryAlpha01";
const SITE = "contoso.sharepoint.com,11111111-1111-4111-8111-aaaaaaaaaaa1,22222222-2222-4222-8222-bbbbbbbbbbb2";
const WHEN = "2026-11-01T09:00:00Z";

interface Node {
  name: string;
  parent: string;
  folder?: boolean;
  /** Raised by a change of its content. */
  rev?: number;
}

/** A Graph of whole drives: a delta from no token lists everything, three entries a page; one from a token, what changed since. */
class Drives {
  readonly calls: string[] = [];
  readonly log: Record<string, string[]> = { [ME]: [], [LIB]: [] };
  /** Requests answered with a failure: those whose path and query hold the text. */
  readonly down = new Map<string, number>();
  readonly tree: Record<string, Record<string, Node>> = {
    [ME]: { MR: { name: "root", parent: "" }, M1: { name: "mine.txt", parent: "MR" } },
    [LIB]: {
      ROOT: { name: "root", parent: "" },
      PRIV: { name: "Private", parent: "ROOT", folder: true }, DEEP: { name: "Deep", parent: "PRIV", folder: true }, OPEN: { name: "Open", parent: "ROOT", folder: true },
      F1: { name: "open.txt", parent: "OPEN" }, F2: { name: "private.txt", parent: "PRIV" }, F3: { name: "deep.txt", parent: "DEEP" }, F4: { name: "top.txt", parent: "ROOT" },
    },
  };

  change(drive: string, id: string, node: Partial<Node>): void {
    this.tree[drive]![id] = { ...this.tree[drive]![id], ...node } as Node;
    this.log[drive]!.push(id);
  }

  private item(drive: string, id: string): Json {
    const n = this.tree[drive]![id]!;
    if (n.parent === "") return { id, name: n.name, root: {}, folder: {}, parentReference: { driveId: drive } };
    const kind = n.folder ? { folder: { childCount: Object.values(this.tree[drive]!).filter((c) => c.parent === id).length } }
      : { size: 20, file: { mimeType: "text/plain", hashes: { quickXorHash: `h-${id}-${n.rev ?? 0}` } } };
    return { id, name: n.name, createdDateTime: WHEN, lastModifiedDateTime: WHEN, parentReference: { driveId: drive, id: n.parent }, ...kind };
  }

  readonly fetch: FetchFn = async (raw) => {
    const url = new URL(raw);
    const at = decodeURIComponent(`${url.pathname}${url.search}`);
    this.calls.push(at);
    for (const [text, status] of this.down) if (at.includes(text)) return Response.json({ error: { code: "itemNotFound" } }, { status });
    if (url.hostname === "contoso.sharepoint.com") return new Response(`Text of ${url.searchParams.get("of")}`);
    if (url.pathname === "/v1.0/me/drive") return Response.json({ id: ME });
    if (url.pathname === `/v1.0/sites/${SITE}`) return Response.json({ id: SITE, displayName: "Team Alpha" });
    if (url.pathname === `/v1.0/sites/${SITE}/drives`) return Response.json({ value: [{ id: LIB, name: "Documents", driveType: "documentLibrary" }] });
    const m = /^\/v1\.0\/(?:me\/drive|drives\/([^/]+))\/(.+)$/.exec(url.pathname);
    const drive = m?.[1] === undefined ? ME : decodeURIComponent(m[1]);
    const rest = m?.[2] ?? "";
    if (rest === "root/delta") {
      const token = url.searchParams.get("token") ?? "p0";
      const all = token.startsWith("p") ? Object.keys(this.tree[drive]!) : [...new Set(this.log[drive]!.slice(Number(token.slice(1))))];
      const from = token.startsWith("p") ? Number(token.slice(1)) : 0;
      const more = token.startsWith("p") && from + 3 < all.length;
      const link = `https://graph.microsoft.com${url.pathname}?token=${more ? `p${from + 3}` : `t${this.log[drive]!.length}`}`;
      return Response.json({ value: (token.startsWith("p") ? all.slice(from, from + 3) : all).map((id) => this.item(drive, id)), [more ? "@odata.nextLink" : "@odata.deltaLink"]: link });
    }
    const children = /^(?:root|items\/([^/]+))\/children$/.exec(rest);
    if (children) {
      const parent = children[1] ?? Object.entries(this.tree[drive]!).find(([, n]) => n.parent === "")![0];
      return Response.json({ value: Object.keys(this.tree[drive]!).filter((id) => this.tree[drive]![id]!.parent === parent).map((id) => this.item(drive, id)) });
    }
    const one = /^items\/([^/]+)(\/content)?$/.exec(rest);
    if (one === null || this.tree[drive]?.[one[1]!] === undefined) return Response.json({ error: { code: "itemNotFound" } }, { status: 404 });
    if (one[2]) return new Response(null, { status: 302, headers: { location: `https://contoso.sharepoint.com/download?of=${one[1]}` } });
    return Response.json(this.item(drive, one[1]!));
  };
}

const key = (id: string, drive = LIB) => `${drive}:${id}`;
const lib = (id: string) => `sharepoint:${LIB}:${id}`;

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`microsoft folders left out (${name})`, () => {
  async function start(storage: Storage, config: Json = {}) {
    const world = new Drives();
    const t = await connectedAccount(storage, {
      provider: "microsoft", services: ["onedrive", "sharepoint"], source: { id: "src", kind: "drive", pathPrefix: "files/" },
      scopes: ["Files.Read.All", "Sites.Read.All", "User.Read", "offline_access"], secret: { access_token: ["acc", "ess-scope"].join(""), refresh_token: ["ref", "resh-scope"].join("") },
      config: { sharepoint_sites: [SITE], ...config }, fetch: () => world.fetch, readsB: (url) => url.hostname === "contoso.sharepoint.com" && url.searchParams.get("of") === "F3",
    });
    const cursor = async (stream: string) => parseGraphDriveCursor(await readCursor(t.e, t.id, stream))!;
    /** The files whose pages are live, by id; and the ones held for the folder choice. */
    const files = async () => (await t.items()).filter((i) => i.page).map((i) => i.external_id.split(":").at(-1));
    const held = async () => (await t.e.query<{ external_id: string }>(
      `SELECT external_id FROM connector_items WHERE account_id = $1 AND held_reason = 'mass_delete' AND scope_revision IS NOT NULL ORDER BY 1`, [t.id])).rows.map((r) => r.external_id);
    const seen = async () => microsoftScopeSeenSince(await t.row(), t.e);
    return { ...t, world, cursor, files, held, seen };
  }

  // Value: protects=the two steps of leaving a folder out: everything under it, at any depth, is held, shown and removed
  // only by the matching confirm; fails_when=a nested file stays readable, a hold is settled without the confirm, or the
  // confirm opens before every drive listed; seam=none
  it("holds everything under the folder and removes it only by the confirm of what was shown", async () => {
    const db = await open();
    try {
      const t = await start(db.storage);
      await t.sync();
      expect(await t.files()).toEqual(["M1", "F1", "F2", "F3", "F4"]);
      expect(await t.seen()).toBe("-infinity");
      const age = async () => (await t.e.query<{ stream: string; at: string }>(`SELECT stream, updated_at::text AS at FROM connector_cursors WHERE account_id = $1 ORDER BY 1`, [t.id])).rows;
      const before = await age();

      expect(await t.post("ms-folders", { folders: [key("PRIV")] })).toMatchObject({ status: 200, body: { ok: true, changed: true, revision: 1 } });
      expect(await t.post("ms-folders", { folders: [key("PRIV")] })).toMatchObject({ status: 200, body: { changed: false, revision: 1 } });
      expect(await age()).toEqual(before);
      expect(await t.seen()).toBe("infinity");
      expect((await t.get("ms-scope")).body).toMatchObject({ ready: false, held: 0, digest: null });

      // The library cannot be listed yet: nothing is ready, though OneDrive was read.
      t.world.down.set(`/drives/${LIB}/root/delta`, 500);
      await t.sync();
      expect((await t.get("ms-scope")).body).toMatchObject({ ready: false });
      expect(await t.post("ms-scope/confirm", { revision: 1, count: 0, digest: "0".repeat(64) })).toMatchObject({ status: 409, body: { error: "stale_preview" } });
      t.world.down.clear();
      t.world.calls.length = 0;
      await t.sync();
      // Only the drive with the folder was listed again, and nothing of the folder was downloaded.
      expect(t.world.calls.some((c) => c.startsWith("/v1.0/me/drive/root/delta") && !c.includes("token=t"))).toBe(false);
      expect(t.world.calls.some((c) => c.includes("/content") || c.includes("download"))).toBe(false);
      expect(await t.held()).toEqual([lib("F2"), lib("F3")]);
      expect(await t.files()).toHaveLength(5);
      expect(await t.seen()).toBe("-infinity");

      const shown = (await t.get("ms-scope")).body;
      expect(shown).toMatchObject({ revision: 1, ready: true, held: 2, excluded: [key("PRIV")] });
      for (const wrong of [{ count: 1 }, { digest: "0".repeat(64) }, { revision: 2 }]) {
        expect((await t.post("ms-scope/confirm", { revision: 1, count: 2, digest: shown.digest, ...wrong })).status).toBe(409);
      }
      await t.sync();
      expect(await t.files()).toHaveLength(5);
      expect(await t.post("ms-scope/confirm", { revision: 1, count: 2, digest: shown.digest })).toMatchObject({ status: 200, body: { ok: true, confirmed: 2 } });
      await t.sync();
      expect(await t.files()).toEqual(["M1", "F1", "F4"]);
    } finally { await db.close(); }
  });

  // Value: protects=a folder taken back is read whole again, once; fails_when=its files stay out, or come back as second
  // pages, whether or not they had been removed; seam=none
  it("reads a folder again when it is taken back, before or after the removal", async () => {
    const db = await open();
    try {
      const t = await start(db.storage);
      await t.sync();
      const pages = await t.live();
      await t.post("ms-folders", { folders: [key("PRIV")] });
      await t.sync();
      await t.post("ms-folders", { folders: [] });
      expect(await t.held()).toEqual([]);
      await t.sync();
      expect(await t.live()).toEqual(pages);

      await t.post("ms-folders", { folders: [key("PRIV")] });
      await t.sync();
      const { revision, held: count, digest } = (await t.get("ms-scope")).body;
      await t.post("ms-scope/confirm", { revision, count, digest });
      await t.sync();
      expect(await t.live()).toHaveLength(3);
      await t.post("ms-folders", { folders: [] });
      await t.sync();
      expect(await t.live()).toEqual(pages);
      expect((await t.items()).every((i) => i.there && i.page)).toBe(true);
    } finally { await db.close(); }
  });

  // Value: protects=OneDrive's folders count too, though its drive is asked for without its id; fails_when=a OneDrive
  // folder is matched by the drive id alone and read on; seam=none
  it("leaves a OneDrive folder out by its item id", async () => {
    const db = await open();
    try {
      const t = await start(db.storage);
      t.world.change(ME, "MP", { name: "Own", parent: "MR", folder: true });
      t.world.change(ME, "M2", { name: "own.txt", parent: "MP" });
      await t.sync();
      t.world.calls.length = 0;
      await t.post("ms-folders", { folders: [key("mp", ME)] });
      await t.sync();
      expect(await t.held()).toEqual(["onedrive:M2"]);
      expect(t.world.calls.some((c) => c.startsWith(`/v1.0/drives/${LIB}/root/delta`) && !c.includes("token=t"))).toBe(false);
    } finally { await db.close(); }
  });

  // Value: protects=risk "a run under way writes its old cursor back": the revision in the cursor catches it;
  // fails_when=the drive goes on from the old cursor, so the folder's files are never held and the confirm opens; seam=none
  it("lists the drive again when a cursor of an earlier revision comes back", async () => {
    const db = await open();
    try {
      const t = await start(db.storage);
      await t.sync();
      const old = (await readCursor(t.e, t.id, sharepointStream(LIB)))!;
      await t.post("ms-folders", { folders: [key("PRIV")] });
      await writeCursor(t.e, t.id, sharepointStream(LIB), old);
      expect(await t.seen()).toBe("infinity");
      expect((await t.get("ms-scope")).body).toMatchObject({ ready: false });
      await t.sync();
      expect(await t.held()).toEqual([lib("F2"), lib("F3")]);
      expect((await t.get("ms-scope")).body).toMatchObject({ ready: true, held: 2 });
    } finally { await db.close(); }
  });

  // Value: protects=risk "left out while a run holds what it fetched"; fails_when=a file of the folder is stored after
  // the save; seam=none
  it("writes nothing of a folder left out while a run holds what it fetched", async () => {
    const db = await open();
    try {
      const t = await start(db.storage);
      let saved = 0;
      t.hook.before = async () => { saved = (await t.post("ms-folders", { folders: [key("PRIV")] })).status; };
      await t.sync();
      expect(saved).toBe(200);
      const inside = async () => (await t.items()).filter((i) => i.external_id === lib("F3"));
      expect(await inside()).toEqual([]);
      await t.sync();
      expect(await inside()).toEqual([]);
      expect(await t.files()).toEqual(expect.arrayContaining(["M1", "F1", "F4"]));
    } finally { await db.close(); }
  });

  // Value: protects=a folder that moves takes its files with it, though Graph names only the folder; fails_when=files
  // under a folder moved into a left-out one stay readable, or ones moved out never come; seam=none
  it("follows a folder that moves into or out of a left-out one", async () => {
    const db = await open();
    try {
      const t = await start(db.storage);
      await t.sync();
      await t.post("ms-folders", { folders: [key("PRIV")] });
      await t.sync();
      t.world.change(LIB, "OPEN", { parent: "DEEP" });
      await t.sync();
      expect(await t.held()).toEqual([lib("F1"), lib("F2"), lib("F3")]);
      expect((await t.get("ms-scope")).body).toMatchObject({ ready: true, held: 3 });
      t.world.change(LIB, "DEEP", { parent: "ROOT" });
      await t.sync();
      expect(await t.held()).toEqual([lib("F2")]);
      expect((await t.items()).filter((i) => !i.there).map((i) => i.external_id)).toEqual([lib("F2")]);
      // An ordinary change under the drive's top lists nothing again.
      t.world.calls.length = 0;
      t.world.change(LIB, "F4", { rev: 1 });
      await t.sync();
      expect(t.world.calls.filter((c) => c.startsWith(`/v1.0/drives/${LIB}/root/delta`))).toHaveLength(1);
    } finally { await db.close(); }
  });

  // Value: protects=a file whose folders cannot be read is not taken for one in scope, and folders are read once a run;
  // fails_when=its content is stored, or each file asks for the same parents again; seam=none
  it("holds a new file whose folder Graph will not show, and asks for each folder once", async () => {
    const db = await open();
    try {
      const t = await start(db.storage);
      await t.sync();
      await t.post("ms-folders", { folders: [key("PRIV")] });
      await t.sync();
      t.world.change(LIB, "N1", { name: "new-one.txt", parent: "DEEP" });
      t.world.change(LIB, "N2", { name: "new-two.txt", parent: "DEEP" });
      t.world.change(LIB, "N3", { name: "new-three.txt", parent: "GONE" });
      t.world.calls.length = 0;
      await t.sync();
      expect(t.world.calls.filter((c) => c.startsWith(`/v1.0/drives/${LIB}/items/DEEP?`))).toHaveLength(1);
      expect(t.world.calls.some((c) => c.includes("/content"))).toBe(false);
      const row = (await t.e.query<{ external_id: string; page_slug: string | null; last_error: string }>(
        `SELECT external_id, page_slug, last_error FROM connector_items WHERE account_id = $1 AND external_id ~ ':N[0-9]$'`, [t.id])).rows;
      expect(row.map((r) => [r.external_id, r.page_slug])).toEqual([[lib("N3"), null]]);
      expect(row[0]!.last_error).toContain("folder");
      // Once the folder shows, the file is read.
      t.world.change(LIB, "GONE", { name: "Back", parent: "ROOT", folder: true });
      t.world.change(LIB, "N3", { rev: 1 });
      await t.sync(Date.now() + 86_400_000);
      expect(await t.files()).toContain("N3");
    } finally { await db.close(); }
  });

  // Value: protects=the facts phase reads only what the running listing has shown to be in scope; fails_when=the time is
  // open while a drive waits, or a drive of a site no longer listed blocks it for good; seam=none
  it("says since when a file must have been seen, over the drives still read", async () => {
    const db = await open();
    try {
      const t = await start(db.storage);
      await t.sync();
      await t.post("ms-folders", { folders: [key("PRIV")] });
      // The listing stops after its first page.
      t.world.down.set("token=p3", 500);
      const began = Date.now();
      await t.sync();
      expect(Date.parse(await t.seen())).toBeGreaterThanOrEqual(began);
      expect(await t.cursor(sharepointStream(LIB))).toMatchObject({ scope: 1, retire: 1, begun: true, full: true });
      expect(await t.cursor(ONEDRIVE_STREAM)).toMatchObject({ scope: 1, full: false });
      await t.e.query(`UPDATE connector_accounts SET config = config || '{"sharepoint_sites": []}'::jsonb WHERE id = $1`, [t.id]);
      expect(await t.seen()).toBe("-infinity");
      expect((await t.get("ms-scope")).body).toMatchObject({ ready: true });
    } finally { await db.close(); }
  });

  // Value: protects=two libraries of the same name can be told apart by their sites; fails_when=the list leaves the site's
  // name out, or fails as a whole when Graph does not say it, or a sync asks for names it does not use; seam=none
  it("names the site of each library, and lists a library whose site has no name to show", async () => {
    const db = await open();
    try {
      const t = await start(db.storage);
      await t.sync();
      const names = () => t.world.calls.filter((c) => c.includes("displayName"));
      expect(names()).toEqual([]);
      const library = { key: key("root"), name: "Documents", service: "sharepoint" };
      expect(((await t.get("ms-folders")).body as { drives: Json[] }).drives[1]).toEqual({ ...library, site: "Team Alpha" });
      t.world.down.set(`/sites/${SITE}?`, 403);
      expect(((await t.get("ms-folders")).body as { drives: Json[] }).drives[1]).toEqual(library);
      expect(names()).toHaveLength(2);
    } finally { await db.close(); }
  });

  it("lists the drives and the folders under them, and refuses what is no folder", async () => {
    const db = await open();
    try {
      const t = await start(db.storage);
      expect((await t.get("ms-folders")).body).toMatchObject({
        drives: [{ key: key("root", ME), name: "OneDrive", service: "onedrive" }, { key: key("root"), name: "Documents", service: "sharepoint" }], excluded: [], revision: 0,
      });
      await t.post("ms-folders", { folders: [key("OPEN")] });
      const at = (parent: string) => t.get(`ms-folders?parent=${encodeURIComponent(parent)}`);
      expect((await at(key("root"))).body).toMatchObject({ complete: true, folders: [{ key: key("OPEN"), name: "Open", excluded: true }, { key: key("PRIV"), name: "Private", excluded: false }] });
      expect((await at(key("PRIV"))).body).toMatchObject({ folders: [{ key: key("DEEP"), name: "Deep" }] });
      expect((await at("no key")).status).toBe(400);
      for (const folders of [undefined, "x", [key("root")], ["PRIV"], [`${LIB}:..`], Array.from({ length: 201 }, (_, i) => key(`F${i}`))]) {
        expect({ folders, status: (await t.post("ms-folders", { folders })).status }).toEqual({ folders, status: 400 });
      }
    } finally { await db.close(); }
  });
});

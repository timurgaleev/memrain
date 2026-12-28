/**
 * Google Drive folder exclusion in the adapter: a file is out of scope when
 * every chain of its parents reaches an excluded folder. The listing leaves it
 * out and the change feed holds it for the scope change's confirm. Parents are looked up once per
 * folder per run and count against the run's request allowance; a file whose
 * folders Google does not describe is held unread. A changed
 * drive_scope_revision turns the stream into a relist whose reconcile carries
 * the revision, also across an incomplete listing. No request leaves the
 * process.
 */
import { describe, expect, it } from "bun:test";
import { ConnectorClient, type FetchFn } from "../src/core/connectors/client.ts";
import { DRIVE_STREAM, googleDriveAdapter, parseDriveCursor, scopeRelistCursor } from "../src/core/connectors/google/drive.ts";
import type { PageResult, SyncAccount } from "../src/core/connectors/sync-engine.ts";
import { EXTRACT_FORMATS_REVISION } from "../src/core/file-extract.ts";

type Json = Record<string, unknown>;
const T0 = new Date("2026-12-07T10:00:00Z").getTime();
const DAY = 86_400_000;
const DOC = "application/vnd.google-apps.document";

interface World {
  files: Json[];
  /** Each folder's parents, as files.get answers them. */
  folders: Record<string, string[]>;
  /** Folders whose lookup Google refuses. */
  refused?: Set<string>;
  changes?: Json;
  incomplete?: boolean;
  /** Google no longer takes the change token. */
  tokenRefused?: boolean;
  lookups: string[];
}

function fetchFor(w: World): FetchFn {
  return async (raw) => {
    const url = new URL(raw);
    const p = url.pathname;
    if (p === "/drive/v3/changes/startPageToken") return Response.json({ startPageToken: "tok-1" });
    if (p === "/drive/v3/files") return Response.json({ files: w.files, incompleteSearch: w.incomplete === true });
    if (p === "/drive/v3/changes" && w.tokenRefused === true) return Response.json({ error: { code: 400, errors: [{ location: "pageToken" }] } }, { status: 400 });
    if (p === "/drive/v3/changes") return Response.json(w.changes ?? { newStartPageToken: "tok-2", changes: [] });
    const m = /^\/drive\/v3\/files\/([^/]+)(\/export)?$/.exec(p);
    if (m?.[2]) return new Response(`Body of ${m[1]}`, { headers: { "content-type": "text/plain" } });
    if (m) {
      const id = decodeURIComponent(m[1]!);
      w.lookups.push(id);
      expect(url.searchParams.get("fields")).toBe("id,parents");
      if (w.refused?.has(id)) return Response.json({ error: { code: 403, errors: [{ reason: "insufficientFilePermissions" }] } }, { status: 403 });
      const parents = w.folders[id];
      return parents === undefined ? Response.json({ error: { code: 404, errors: [{ reason: "notFound" }] } }, { status: 404 }) : Response.json({ id, parents });
    }
    return new Response("not found", { status: 404 });
  };
}

const doc = (id: string, parents?: string[], extra: Json = {}): Json => ({
  id, name: `Doc ${id}`, mimeType: DOC, modifiedTime: "2026-11-01T09:00:00.000Z", ...(parents ? { parents } : {}), ...extra,
});

function account(config: Json): SyncAccount {
  return {
    id: "00000000-0000-4000-8000-0000000000aa", sourceId: "gdrive", provider: "google", enabled: true, status: "active",
    itemCapDaily: 5000, spendCapUsdDaily: 1, accountLabel: "owner@example.test", services: ["drive"], config,
  };
}

/** The run's first page; with `relist` its second one, as a listing follows the change feed. */
async function page(w: World, config: Json, opts: { cursor?: string | null; at?: number; allowance?: number; relist?: true } = {}): Promise<PageResult> {
  const client = new ConnectorClient({
    origin: "https://www.googleapis.com", token: "tok", fetch: fetchFor(w), sleep: async () => {}, maxRetries: 0,
    ...(opts.allowance !== undefined ? { requestAllowance: opts.allowance } : {}),
  });
  const acct = account(config);
  const adapter = googleDriveAdapter(acct, { now: () => opts.at ?? T0, env: {} });
  const first = await adapter.page({ client, account: acct, stream: DRIVE_STREAM, cursor: opts.cursor ?? null, page: 0 });
  if (opts.relist !== true || !first.ok) return first;
  expect(first.done).toBe(false);
  return adapter.page({ client, account: acct, stream: DRIVE_STREAM, cursor: first.checkpoint, page: 1 });
}

const listed = (r: PageResult) => (r.ok ? r.items.map(i => i.externalId).sort() : []);
const ok = (r: PageResult) => {
  if (!r.ok) throw new Error(`page failed: ${r.response.error}`);
  return r;
};

describe("google drive folder exclusion", () => {
  // Value: protects=the ancestor walk deciding which files leave; fails_when=a nested file, a file reached only
  // through excluded chains, or a cycle is judged wrongly, or a folder is looked up more than once a run.
  it("leaves out files under excluded folders, directly or nested, keeps the rest, and looks each folder up once", async () => {
    const w: World = {
      lookups: [],
      folders: { code: ["root0"], src: ["code"], lib: ["src"], docs: ["root0"], root0: [], c1: ["c2"], c2: ["c1"] },
      files: [
        doc("direct", ["code"]),
        doc("nested1", ["lib"]),
        doc("nested2", ["lib"]),
        doc("kept", ["docs"]),
        doc("both", ["lib", "docs"]),
        doc("twice", ["lib", "code"]),
        doc("cycle", ["c1"]),
        doc("orphan"),
      ],
    };
    const r = ok(await page(w, { drive_excluded_folders: ["code"] }));
    // A file also placed in a folder that is read stays; one whose every chain is excluded goes.
    expect(listed(r)).toEqual(["gdrive:both", "gdrive:cycle", "gdrive:kept", "gdrive:orphan"]);
    expect(w.lookups.filter(id => id === "lib")).toEqual(["lib"]);
    expect(w.lookups.filter(id => id === "src")).toEqual(["src"]);
    // The excluded folder itself is never looked up.
    expect(w.lookups).not.toContain("code");
  });

  // Value: protects=a file of which it is not known whether it lies in an excluded folder being listed, so nothing takes
  // it for gone, and not read; fails_when=a refused, missing or malformed folder drops the file or counts as the top of
  // a drive, one chain that is read does not decide, or an account without exclusions is held up.
  it("lists a file whose folders cannot be read as held, in a listing and in the change feed, unless another folder of it is read", async () => {
    const files = [
      doc("behind-refused", ["inner"]), doc("behind-missing", ["gone"]), doc("again", ["gone"]), doc("half-excluded", ["code", "gone"]),
      doc("malformed", undefined, { parents: "?" }), doc("also-read", ["gone", "docs"]), doc("top"),
    ];
    const world = (): World => ({
      lookups: [], refused: new Set(["locked"]), folders: { inner: ["locked"], docs: [] }, files,
      changes: { newStartPageToken: "tok-2", changes: files.map((f) => ({ changeType: "file", fileId: f.id, file: f })) },
    });
    const delta = JSON.stringify({ v: 1, mode: "delta", token: "tok-1", pageToken: null, since: null, listedAt: new Date(T0).toISOString(), incomplete: false, formats: EXTRACT_FORMATS_REVISION });
    for (const cursor of [null, delta]) {
      const w = world();
      const r = ok(await page(w, { drive_excluded_folders: ["code"] }, { cursor }));
      expect(r.items.map((i) => [i.externalId, "failure" in i ? i.failure?.code : "read"])).toEqual([
        ["gdrive:behind-refused", "folder_unread"], ["gdrive:behind-missing", "folder_unread"], ["gdrive:again", "folder_unread"],
        ["gdrive:half-excluded", "folder_unread"], ["gdrive:malformed", "folder_unread"], ["gdrive:also-read", "read"], ["gdrive:top", "read"],
      ]);
      expect(r.deletions ?? []).toEqual([]);
      expect(w.lookups).toEqual(["inner", "locked", "gone", "docs"]);

      const all = world();
      expect(ok(await page(all, {}, { cursor })).items.every((i) => !("failure" in i))).toBe(true);
      expect(all.lookups).toEqual([]);
    }
  });

  // Value: protects=a listed folder's parents being taken from the listing; fails_when=every folder is looked up
  // again although the listing already said where it is.
  it("uses a folder's parents from the listing, and leaves shortcuts out without a record", async () => {
    const w: World = {
      lookups: [], folders: {},
      files: [
        { id: "sub", name: "sub", mimeType: "application/vnd.google-apps.folder", parents: ["code"] },
        doc("deep", ["sub"]),
        { id: "short", name: "link", mimeType: "application/vnd.google-apps.shortcut", parents: ["root0"] },
      ],
    };
    const r = ok(await page(w, { drive_excluded_folders: ["code"] }));
    expect(listed(r)).toEqual([]);
    expect(w.lookups).toEqual(["root0"]);
  });

  // Value: protects=the lookups counting against the run's allowance; fails_when=a spent allowance is read as a
  // refused lookup, which holds the file and counts a try.
  it("stops the page when the run's request allowance is spent on lookups", async () => {
    const w: World = { lookups: [], folders: { a: ["b"], b: ["code"] }, files: [doc("x", ["a"])] };
    // startPageToken, the listing and one lookup.
    const r = await page(w, { drive_excluded_folders: ["code"] }, { allowance: 3 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.allowanceSpent).toBe(true);
  });

  // Value: protects=the per-run lookup cap; fails_when=a drive with more folders than the cap is walked without bound.
  it("stops after the run's folder lookup cap", async () => {
    const files = Array.from({ length: 1001 }, (_, i) => ({ id: `s${i}`, name: "link", mimeType: "application/vnd.google-apps.shortcut", parents: [`f${i}`] }));
    const w: World = { lookups: [], folders: Object.fromEntries(files.map((_, i) => [`f${i}`, []])), files };
    const r = await page(w, { drive_excluded_folders: ["code"] });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.allowanceSpent).toBe(true);
    expect(w.lookups.length).toBe(1000);
  });

  // Value: protects=the change feed holding a file moved into an excluded folder (also through a folder moved in
  // on the same page) for the owner's confirm, and bringing back one moved out; fails_when=a move is ignored,
  // reads as a plain update, or counts as a deletion or a missing file: it is there.
  it("holds files moved into excluded folders for the scope change's confirm and reads files moved out", async () => {
    const delta = JSON.stringify({ v: 1, mode: "delta", token: "tok-1", pageToken: null, since: null, listedAt: new Date(T0).toISOString(), incomplete: false, formats: EXTRACT_FORMATS_REVISION });
    const w: World = {
      lookups: [], folders: { docs: [], moved: ["docs"] },
      changes: {
        newStartPageToken: "tok-2",
        changes: [
          { changeType: "file", fileId: "in", file: doc("in", ["code"]) },
          { changeType: "file", fileId: "out", file: doc("out", ["docs"]) },
          // The folder moved under the excluded one, then a file inside it changed.
          { changeType: "file", fileId: "moved", file: { id: "moved", name: "moved", mimeType: "application/vnd.google-apps.folder", parents: ["code"] } },
          { changeType: "file", fileId: "inside", file: doc("inside", ["moved"]) },
        ],
      },
      files: [],
    };
    const r = ok(await page(w, { drive_excluded_folders: ["code"] }, { cursor: delta }));
    expect(listed(r)).toEqual(["gdrive:out"]);
    // The folder is named too, as driveAllowed does; it never had an item, so the engine ignores it.
    // Folders are never excluded without a scope change; with none to confirm, the files stay as they are.
    expect([...(r.seen ?? [])].sort()).toEqual(["gdrive:in", "gdrive:inside", "gdrive:moved"]);
    expect([r.deletions, r.missing, r.scopeDeletions]).toEqual([[], [], undefined]);
    expect(w.lookups).not.toContain("moved");

    // Under a scope change, they are held for its confirm.
    const held = ok(await page(w, { drive_excluded_folders: ["code"], drive_scope_revision: 4 }, { cursor: JSON.stringify({ ...JSON.parse(delta), scope: 4 }) }));
    expect([held.deletions, held.missing]).toEqual([[], []]);
    expect(held.scopeDeletions!.revision).toBe(4);
    expect([...held.scopeDeletions!.ids].sort()).toEqual(["gdrive:in", "gdrive:inside", "gdrive:moved"]);
  });

  // Value: protects=a changed scope revision restarting the stream as a relist that tags its reconcile; fails_when=
  // a cursor from before the change (written back by a run in flight) keeps reading changes and nothing retires.
  it("relists on a scope revision the cursor does not carry, and tags the reconcile with it", async () => {
    const delta = JSON.stringify({ v: 1, mode: "delta", token: "tok-9", pageToken: null, since: null, listedAt: new Date(T0).toISOString(), incomplete: false, formats: EXTRACT_FORMATS_REVISION });
    const w: World = { lookups: [], folders: { docs: [] }, files: [doc("a", ["docs"]), doc("b", ["code"])] };
    const r = ok(await page(w, { drive_excluded_folders: ["code"], drive_scope_revision: 2 }, { cursor: delta, at: T0 + 3_600_000, relist: true }));
    expect(listed(r)).toEqual(["gdrive:a"]);
    expect(r.done).toBe(true);
    expect(r.reconcile).toEqual({ prefix: "gdrive:", unseenSince: new Date(T0 + 3_600_000).toISOString(), scopeRevision: 2 });
    const rest = parseDriveCursor(r.checkpoint)!;
    expect(rest).toMatchObject({ mode: "delta", token: "tok-2", scope: 2 });
    expect(rest.retire).toBeUndefined();
    // The same revision again reads changes, no relist.
    const next = ok(await page(w, { drive_excluded_folders: ["code"], drive_scope_revision: 2 }, { cursor: r.checkpoint, at: T0 + 7_200_000 }));
    expect(next.reconcile).toBeUndefined();
  });

  // Value: protects=the strict start also on the listing that replaces a change token Google no longer takes; fails_when=
  // an open scope change's files seen in the last five minutes count as listed there.
  it("starts strictly when an open scope change's change token is refused", async () => {
    const st = { v: 1, mode: "delta", token: "gone", pageToken: null, since: null, listedAt: new Date(T0).toISOString(), incomplete: false, formats: EXTRACT_FORMATS_REVISION, scope: 2, retire: 2 };
    const w: World = { lookups: [], folders: { docs: [] }, files: [doc("a", ["docs"])], tokenRefused: true };
    const r = ok(await page(w, { drive_excluded_folders: ["code"], drive_scope_revision: 2 }, { cursor: JSON.stringify(st), at: T0 + 1000, relist: true }));
    expect(r.reconcile).toEqual({ prefix: "gdrive:", unseenSince: new Date(T0 + 1000).toISOString(), scopeRevision: 2 });
  });

  // Value: protects=a relist an earlier version began not vouching for files seen under the former folders; fails_when=
  // it goes on from its page instead of starting over, or one this version began starts over on every page.
  it("starts a scope change's relist over when an earlier version began it", async () => {
    const st = { v: 1, mode: "full", token: "tok-9", pageToken: "p7", since: new Date(T0 - 3_600_000).toISOString(), listedAt: null, incomplete: true, scope: 2, retire: 2, listed: 140 };
    const config = { drive_excluded_folders: ["code"], drive_scope_revision: 2 };
    expect(parseDriveCursor(JSON.stringify(st))).toMatchObject({ pageToken: null, incomplete: false });
    expect(parseDriveCursor(JSON.stringify(st))!.listed).toBeUndefined();
    const w: World = { lookups: [], folders: { docs: [] }, files: [doc("a", ["docs"])] };
    const r = ok(await page(w, config, { cursor: JSON.stringify(st), at: T0, relist: true }));
    expect(r.reconcile).toEqual({ prefix: "gdrive:", unseenSince: new Date(T0).toISOString(), scopeRevision: 2 });
    expect(parseDriveCursor(JSON.stringify({ ...st, exact: true }))).toMatchObject({ pageToken: "p7", since: st.since, exact: true, listed: 140 });
  });

  // Value: protects=a scope change whose relist Google answered incompletely retiring nothing then, and carrying
  // its tag to the next relist; fails_when=an incomplete listing reconciles, or the retry drops the scope tag and
  // its deletions slip past the owner untagged.
  it("carries the scope tag across an incomplete listing to the next relist", async () => {
    const delta = JSON.stringify({ v: 1, mode: "delta", token: "tok-9", pageToken: null, since: null, listedAt: new Date(T0).toISOString(), incomplete: false, formats: EXTRACT_FORMATS_REVISION });
    const relist = scopeRelistCursor(delta, 1, T0);
    expect(parseDriveCursor(relist)).toMatchObject({ mode: "full", scope: 1, retire: 1, token: "tok-9" });
    const config = { drive_excluded_folders: ["code"], drive_scope_revision: 1 };
    const w: World = { lookups: [], folders: { docs: [] }, files: [doc("a", ["docs"])], incomplete: true };
    const first = ok(await page(w, config, { cursor: relist, relist: true }));
    expect(first.reconcile).toBeUndefined();
    expect(parseDriveCursor(first.checkpoint)).toMatchObject({ mode: "delta", scope: 1, retire: 1 });

    w.incomplete = false;
    const again = ok(await page(w, config, { cursor: first.checkpoint, at: T0 + DAY, relist: true }));
    expect(again.reconcile).toMatchObject({ prefix: "gdrive:", scopeRevision: 1 });
    expect(parseDriveCursor(again.checkpoint)!.retire).toBeUndefined();
  });

  // Value: protects=the first listing honouring the exclusions with nothing to retire; fails_when=a fresh account
  // ingests excluded files or its first listing reads as a scope change.
  it("leaves excluded files out of a first listing, which reconciles nothing", async () => {
    const w: World = { lookups: [], folders: { docs: [] }, files: [doc("a", ["docs"]), doc("b", ["code"])] };
    const r = ok(await page(w, { drive_excluded_folders: ["code"], drive_scope_revision: 3 }));
    expect(listed(r)).toEqual(["gdrive:a"]);
    expect(r.reconcile).toBeUndefined();
    expect(parseDriveCursor(r.checkpoint)).toMatchObject({ mode: "delta", scope: 3 });
    expect(scopeRelistCursor(null, 3, T0)).toBeNull();
  });
});

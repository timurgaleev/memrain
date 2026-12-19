/**
 * The save response names the links of the page just written that no page
 * answers: page_put, page_edit and page_append carry `broken_links` (count and
 * the link text as written), for the operator and the brain owner only.
 * Resolution sees every page of the source, hidden ones too (owner-only
 * lineage, quarantine, folder rules), so whether a name resolves could tell
 * any other caller that a hidden page exists.
 * Value: protects=writers learn of broken links at once without a side channel on hidden pages;
 * fails_when=a broken link is not reported to the owner, a resolving link is, or a non-owner writer gets an advisory;
 * why_new=the save response said nothing about broken links; seam=none
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { PROVENANCE_COMPLETE_KEY } from "../src/core/member-isolation.ts";
import { addRule, setFolderRulesEnabled } from "../src/core/folder-rules.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";

setDefaultTimeout(120_000);

let tmp: string;
let storage: Storage;
const T = "team";
const writer = (memberId: string): AuthInfo => ({ token: `tok-${memberId}`, clientId: `client-${memberId}`, scopes: ["read", "write"], sourceId: T, allowedSources: [T], isPublic: false, memberId });

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-broken-links-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const e = storage.engine();
  const who = { actor: "test", via: "cli" } as const;
  await registerSource(e, { id: T, kind: "vault", pathPrefix: "/team" });
  // Lite adds one member; a database moved over from a team brain can hold several.
  await e.query(`INSERT INTO members (id) SELECT unnest($1::text[])`, [["reader-x", "outsider-x", "owner-x"]]);
  await setOwner(e, "owner-x");
  // A page derived from an owner-only source: no caller but the owner may learn it exists.
  await e.query(`INSERT INTO sources (id, kind, path_prefix, owner_only) VALUES ('dm', 'other', '/dm', true)`);
  await putPage(storage, { slug: "secret/owner-plan", title: "Owner plan", markdown_body: "plan", source_id: T });
  await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', 'secret/owner-plan', 'dm')`);
  await e.query(`INSERT INTO config (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO NOTHING`, [PROVENANCE_COMPLETE_KEY]);
  await putPage(storage, { slug: "secret/plan", title: "Plan", markdown_body: "plan", source_id: T });
  await save("docs/known", "known", writer("reader-x"));
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

async function save(slug: string, body: string, auth?: AuthInfo): Promise<Record<string, unknown>> {
  const r = await dispatchTool(storage, { name: "page_put", arguments: { slug, markdown_body: body } }, auth ? { authInfo: auth } : {});
  return JSON.parse(r.content[0]!.text) as Record<string, unknown>;
}

const BODY = "See [[secret/plan]], [[docs/known]] and [[Nobody Here]].";

describe("broken links in the save response", () => {
  it("names the targets no page answers, and nothing for a link that resolves", async () => {
    const out = await save("notes/owner", BODY, writer("owner-x"));
    expect(out.ok).toBe(true);
    expect(out.broken_links).toEqual({ count: 1, names: ["Nobody Here"] });
    expect((await save("notes/operator", "See [[Nobody Here]].")).broken_links).toEqual({ count: 1, names: ["Nobody Here"] });
    expect((await save("notes/clean", "Only [[docs/known]].", writer("owner-x"))).broken_links).toBeUndefined();
  });

  it("carries the advisory on page_append too", async () => {
    const r = await dispatchTool(storage, { name: "page_append", arguments: { slug: "notes/clean", content: "\n\nAnd [[Gone Page]]." } }, { authInfo: writer("owner-x") });
    expect(JSON.parse(r.content[0]!.text).broken_links).toEqual({ count: 1, names: ["Gone Page"] });
  });

  it("gives a non-owner remote writer no advisory, so a page it cannot read is not revealed", async () => {
    const out = await save("notes/outsider", "See [[secret/owner-plan]] and [[Nobody Here]].", writer("outsider-x"));
    expect(out.ok).toBe(true);
    expect(out.broken_links).toBeUndefined();
    const r = await dispatchTool(storage, { name: "page_append", arguments: { slug: "notes/outsider", content: "\n\nAnd [[Gone Page]]." } }, { authInfo: writer("outsider-x") });
    expect(JSON.parse(r.content[0]!.text).broken_links).toBeUndefined();
  });

  it("gives a writer who reads under folder rules no advisory at all", async () => {
    const e = storage.engine();
    const who = { actor: "test", via: "cli" } as const;
    await addRule(e, { source: T, prefix: "secret/", readers: ["member:reader-x"] }, who);
    await setFolderRulesEnabled(e, true, who, { MEMRAIN_INTERNAL_TOKEN: "test-internal" });
    for (const m of ["outsider-x", "reader-x"]) {
      const out = await save(`notes/after-${m}`, BODY, writer(m));
      expect(out.ok).toBe(true);
      expect(out.broken_links).toBeUndefined();
    }
  });
});

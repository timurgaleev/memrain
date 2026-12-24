/**
 * Atom pages follow the folder rules of the note they were extracted from.
 *
 * Value: protects=an atom restates its source note, so a member the note's folder rule closes to reads none of
 * the atom through page_get, page_list, search or backlinks, while a listed reader and the operator read it, also
 * when the same source holds another rule that reader does not pass; fails_when=extract-atoms writes the atom page
 * without recording its source note as its input, so it is judged by every rule of the source (a listed reader is
 * shut out) or, once vouched, by none (a closed member reads it).
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Storage } from "../src/core/storage.ts";
import { extractAtomsPhase } from "../src/core/synthesis/atoms.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { PROVENANCE_COMPLETE_KEY } from "../src/core/member-isolation.ts";
import { addRule, applyAtomLineage, FolderRuleError, previewAtomLineage, setFolderRulesEnabled } from "../src/core/folder-rules.ts";
import { indexPageIntoSearch } from "../src/core/page-index.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { addLink } from "../src/core/links.ts";
import { dispatchTool, type ToolCallResult } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import type { LlmFn } from "../src/core/llm/haiku.ts";
import { deterministicEmbed } from "./det-embed.ts";

setDefaultTimeout(120000);

const TOKEN = "zebraquartz";
const ATOM = JSON.stringify([{
  title: "Quiet launches",
  atom_type: "insight",
  body: `The ${TOKEN} launch went out quietly and nobody noticed for a week.`,
  concepts: ["launches"],
}]);
const fakeLlm: LlmFn = async () => ({ text: ATOM, modelId: "fake-haiku" });
const embedQuery = async (text: string) => deterministicEmbed(text);

const base = { allowedSources: ["default"], sourceId: "default", scopes: ["read", "write"], isPublic: false } as const;
const reader: AuthInfo = { ...base, allowedSources: ["default"], scopes: ["read", "write"], token: "tok-alice", clientId: "c-alice", memberId: "alice-r" };
const closed: AuthInfo = { ...base, allowedSources: ["default"], scopes: ["read", "write"], token: "tok-bob", clientId: "c-bob", memberId: "bob-r" };

let tmp: string;
let storage: Storage;
let atomSlug = "";

async function call(name: string, args: Record<string, unknown>, authInfo?: AuthInfo): Promise<string> {
  const r: ToolCallResult = await dispatchTool(storage, { name, arguments: args }, authInfo ? { authInfo, embedQuery } : { embedQuery });
  return JSON.stringify(r).toLowerCase();
}

beforeAll(async () => {
  tmp = mkdtempSync(join(tmpdir(), "memrain-atom-privacy-"));
  storage = new Storage({ dbPath: join(tmp, "db") });
  await storage.init();
  const e = storage.engine();
  const who = { actor: "test", via: "cli" } as const;
  // Lite adds one member; a database moved over from a team brain can hold several.
  await e.query(`INSERT INTO members (id) SELECT unnest($1::text[])`, [["alice-r", "bob-r", "carol-r", "owner-r"]]);
  await setOwner(e, "owner-r");
  await e.query(`INSERT INTO config (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO NOTHING`, [PROVENANCE_COMPLETE_KEY]);

  // The note lives under vault/ (its place in the default source is its path without the extension).
  await e.query(`INSERT INTO documents (id, source_path, title, source_id) VALUES ('note-1', '/vault/launch.md', 'launch', 'default')`);
  await e.query(`INSERT INTO chunks (id, document_id, chunk_index, content) VALUES ('note-1c0', 'note-1', 0, $1)`,
    [`${"Launch notes. ".repeat(40)}\nThe ${TOKEN} launch went out quietly.`]);
  const r = await extractAtomsPhase(e, { llmFn: fakeLlm, storage });
  expect(r.pagesWritten).toBe(1);
  atomSlug = (await e.query<{ slug: string }>(`SELECT slug FROM pages WHERE slug LIKE 'atoms/%'`)).rows[0]!.slug;
  const atom = (await e.query<{ title: string; markdown_body: string }>(`SELECT title, markdown_body FROM pages WHERE slug = $1`, [atomSlug])).rows[0]!;
  await indexPageIntoSearch(storage, { slug: atomSlug, title: atom.title, markdown_body: atom.markdown_body, source_id: "default" }, { embedFn: embedQuery });
  // An open page the atom links to, so the atom shows up as one of its backlinks.
  await putPage(storage, { slug: "topics/launches", title: "Launches", markdown_body: "Open topic page.", source_id: "default" });
  await e.query(`INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', 'topics/launches', 'none', '')`);
  await addLink(storage, { source_slug: atomSlug, target_slug: "topics/launches", type: "mentions", source_id: "default" });

  // alice reads the note's folder; another folder of the same source is carol's alone.
  await addRule(e, { source: "default", prefix: "vault/", readers: ["member:alice-r"] }, who);
  await addRule(e, { source: "default", prefix: "hr/", readers: ["member:carol-r"] }, who);
  await setFolderRulesEnabled(e, true, who, { MEMRAIN_INTERNAL_TOKEN: "atom-privacy-internal" });
});

afterAll(async () => {
  await storage.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("atom pages under the source note's folder rules", () => {
  it("the operator reads the atom page (not vacuous)", async () => {
    expect(await call("page_get", { slug: atomSlug })).toContain(TOKEN);
    expect(await call("search", { q: `${TOKEN} launch`, k: 20 })).toContain(atomSlug);
  });

  it("a member the note's folder is closed to reads none of it", async () => {
    expect(await call("page_get", { slug: atomSlug }, closed)).not.toContain(TOKEN);
    expect(await call("page_list", { slug_prefix: "atoms/", limit: 50 }, closed)).not.toContain(atomSlug);
    expect(await call("search", { q: `${TOKEN} launch`, k: 20 }, closed)).not.toContain(atomSlug);
    expect(await call("page_get", { slug: "topics/launches" }, closed)).toContain("open topic page");
    expect(await call("backlinks", { name: "topics/launches" }, closed)).not.toContain(atomSlug);
  });

  it("a listed reader of the note's folder reads the atom, despite another rule in the source", async () => {
    expect(await call("page_get", { slug: atomSlug }, reader)).toContain(TOKEN);
    expect(await call("page_list", { slug_prefix: "atoms/", limit: 50 }, reader)).toContain(atomSlug);
    expect(await call("search", { q: `${TOKEN} launch`, k: 20 }, reader)).toContain(atomSlug);
    expect(await call("backlinks", { name: "topics/launches" }, reader)).toContain(atomSlug);
  });
});

describe("atom pages written before atoms recorded their note", () => {
  // Value: protects=older atom pages widen to their note's readers only after the operator previews the count and
  // applies that exact plan; fails_when=the backfill records lineage without a matching plan hash, or misses a page.
  it("previews, refuses a stale hash, then lets the note's readers read them", async () => {
    const e = storage.engine();
    await e.query(`DELETE FROM derived_origin_refs WHERE row_kind = 'page' AND row_id = $1`, [atomSlug]);
    expect(await call("page_get", { slug: atomSlug }, reader)).not.toContain(TOKEN);
    // An atom-shaped page another writer wrote names an origin nobody can vouch for: never backfilled.
    await putPage(storage, { slug: "atoms/2026-01-01/claimed-abcdef12", type: "atom", allowAdHocType: true, title: "Claimed",
      markdown_body: "Claims to come from the note.", compiled_truth: { atom_origin: { source_ref: "note-1" } }, source_id: "default", written_by: "agent" });
    const plan = await previewAtomLineage(e);
    expect(plan.pages).toBe(1);
    expect(plan.sample).toEqual([atomSlug]);
    const who = { actor: "test", via: "cli" } as const;
    await expect(applyAtomLineage(e, "0".repeat(64), who)).rejects.toBeInstanceOf(FolderRuleError);
    expect(await call("page_get", { slug: atomSlug }, reader)).not.toContain(TOKEN);
    // The note moved after the preview: the approved plan no longer describes it.
    await e.query(`UPDATE documents SET source_path = '/vault/launch-moved.md' WHERE id = 'note-1'`);
    await expect(applyAtomLineage(e, plan.plan_hash, who)).rejects.toBeInstanceOf(FolderRuleError);
    await e.query(`UPDATE documents SET source_path = '/vault/launch.md' WHERE id = 'note-1'`);
    expect(await applyAtomLineage(e, plan.plan_hash, who)).toEqual({ pages: 1 });
    expect(await call("page_get", { slug: atomSlug }, reader)).toContain(TOKEN);
    expect(await call("page_get", { slug: atomSlug }, closed)).not.toContain(TOKEN);
    expect((await previewAtomLineage(e)).pages).toBe(0);
  });
});

describe("an atom page whose note is gone", () => {
  // Value: protects=an atom page stays closed when the note it restates is deleted (a vault file removed, a
  // connector retention purge that keeps an edited atom page); fails_when=a recorded input that resolves to nothing
  // stops counting, so the page is judged by its own place under atoms/ alone and a closed member reads it.
  it("stays closed to everyone a rule of its source refuses", async () => {
    const e = storage.engine();
    expect(await call("page_get", { slug: atomSlug }, reader)).toContain(TOKEN);
    // A soft-deleted note is gone too.
    await e.query(`UPDATE documents SET deleted_at = now() WHERE id = 'note-1'`);
    expect(await call("page_get", { slug: atomSlug }, reader)).not.toContain(TOKEN);
    await e.query(`UPDATE documents SET deleted_at = NULL WHERE id = 'note-1'`);
    expect(await call("page_get", { slug: atomSlug }, reader)).toContain(TOKEN);
    await e.query(`DELETE FROM chunks WHERE document_id = 'note-1'`);
    await e.query(`DELETE FROM documents WHERE id = 'note-1'`);
    // Another source reusing the note's id as a path does not stand in for it.
    await registerSource(e, { id: "elsewhere", kind: "vault", pathPrefix: "/elsewhere" });
    await e.query(`INSERT INTO documents (id, source_path, title, source_id) VALUES ('other-doc', 'note-1', 'x', 'elsewhere')`);
    // Nor does a page of another source whose slug spells the note's id.
    await putPage(storage, { slug: "note-1", title: "Unrelated", markdown_body: "Another source's page.", source_id: "elsewhere" });
    expect(await call("page_get", { slug: atomSlug }, closed)).not.toContain(TOKEN);
    expect(await call("page_list", { slug_prefix: "atoms/", limit: 50 }, closed)).not.toContain(atomSlug);
    // The reader of the vanished note fails the source's other rule, so it is closed to them as well.
    expect(await call("page_get", { slug: atomSlug }, reader)).not.toContain(TOKEN);
    expect(await call("page_get", { slug: atomSlug })).toContain(TOKEN);
  });
});

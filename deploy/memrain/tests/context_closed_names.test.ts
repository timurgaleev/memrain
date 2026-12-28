/**
 * Names in a conversation, for a caller some pages are closed to.
 *
 * Value: protects=volunteer_context and context_pack say nothing of a page a folder rule or an owner-only source
 * closes to the caller, by a name typed with or without capitals or by an alias, and such a page never takes the
 * place of an open one of the same name; fails_when=the name lookup judges a page by its own place alone, the
 * closed page is dropped only from the finished answer, or the pack fences remote callers but not the owner's key.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { seedMember } from "./helpers/member-seed.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { PROVENANCE_COMPLETE_KEY } from "../src/core/member-isolation.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { addRule, setFolderRulesEnabled } from "../src/core/folder-rules.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { addLink } from "../src/core/links.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";

setDefaultTimeout(120000);

const WHO = { actor: "test", via: "cli" } as const;

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`closed pages behind names ${engine.name}`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  const auth = (memberId: string): AuthInfo => ({
    token: `t-${memberId}`, clientId: `c-${memberId}`, memberId, scopes: ["read"], isPublic: false, sourceId: "default",
    allowedSources: memberId === "owner-r" ? ["default", "me-mail"] : ["default"],
  });
  const call = async (name: string, args: Record<string, unknown>, memberId?: string): Promise<string> => {
    const r = await dispatchTool(db.storage, { name, arguments: args }, memberId ? { authInfo: auth(memberId) } : {});
    expect(r.isError ?? false).toBe(false);
    return r.content[0]!.text;
  };
  const page = async (slug: string, title: string, aliases: string[] = [], body = `${title} notes.`) => {
    await putPage(db.storage, { slug, type: "person", title, markdown_body: body, source_id: "default", ...(aliases.length ? { compiled_truth: { aliases } } : {}) });
    await db.storage.engine().query(`INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', $1, 'none', '') ON CONFLICT DO NOTHING`, [slug]);
  };
  const derivedFrom = (slug: string, input: string) => db.storage.engine().query(
    `INSERT INTO derived_origin_refs (row_kind, row_id, ref_kind, ref_id) VALUES ('page', $1, 'ref', $2)`, [slug, input]);

  beforeAll(async () => {
    db = await engine.open();
    const e = db.storage.engine();
    for (const m of ["alice-r", "bob-r", "owner-r"]) await seedMember(e, m, {}, WHO);
    await setOwner(e, "owner-r");
    await e.query(`INSERT INTO config (key, value) VALUES ($1, now()::text) ON CONFLICT (key) DO NOTHING`, [PROVENANCE_COMPLETE_KEY]);
    await page("hr/pay-review", "Pay review");
    // Open by its own place, closed by the note it was built from.
    await page("people/quill-harrow", "Quill Harrow", ["quilly"], "Quill Harrow asked for a raise.");
    await derivedFrom("people/quill-harrow", "hr/pay-review");
    await call("add_fact", { entity_slug: "people/quill-harrow", fact: "Quill wants a raise" });
    await call("add_timeline_event", { slug: "people/quill-harrow", occurred_at: "2026-05-02T09:00:00Z", event: "raise talk" });
    await call("add_fact", { entity_slug: "hr/pay-review", fact: "Review wants a raise" });
    await call("add_timeline_event", { slug: "hr/pay-review", occurred_at: "2026-05-02T09:00:00Z", event: "raise talk" });
    // Two pages of one name: the closed one sorts first and would be the one picked.
    await page("people/a-tamsin-vole", "Tamsin Vole", ["tammy"]);
    await derivedFrom("people/a-tamsin-vole", "hr/pay-review");
    await page("people/b-tamsin-vole", "Tamsin Vole", ["tammy"]);
    await addLink(db.storage, { source_slug: "people/quill-harrow", target_slug: "people/b-tamsin-vole", type: "mentions", source_id: "default" });
    await e.query(`UPDATE pages SET updated_at = now() + interval '1 hour' WHERE slug = 'people/quill-harrow'`);
    // A page an owner-only source was read for.
    await registerSource(e, { id: "me-mail", kind: "mailbox", pathPrefix: "mail:me" });
    await setSourceOwnerOnly(e, "me-mail", true);
    await page("people/orrin-fenwick", "Orrin Fenwick", ["orrie"], "Orrin Fenwick is moving away.");
    await e.query(`INSERT INTO derived_origins (row_kind, row_id, origin_source_id) VALUES ('page', 'people/orrin-fenwick', 'me-mail')`);
    await addRule(e, { source: "default", prefix: "hr/", readers: ["member:alice-r"] }, WHO);
    await setFolderRulesEnabled(e, true, WHO, { MEMRAIN_INTERNAL_TOKEN: "closed-names-internal" });
  });
  afterAll(async () => { await db.close(); });

  const forms = { "typed with capitals": "Quill Harrow", "typed in lowercase": "quill harrow", "by its alias": "quilly", "by a capitalised alias": "Quilly" };
  for (const [form, name] of Object.entries(forms)) {
    const window = `User: any news about ${name}?`;
    // The owner's key passes only the folder rules that name the owner.
    for (const who of ["bob-r", "owner-r"]) it(`${form}, a page built from a closed note is unknown to ${who}`, async () => {
      expect(await call("volunteer_context", { window }, who)).not.toContain("quill-harrow");
      expect(await call("context_pack", { window }, who)).not.toContain("quill-harrow");
    });
    it(`${form}, its readers and the operator are told of it`, async () => {
      for (const who of ["alice-r", undefined]) {
        expect(await call("volunteer_context", { window }, who)).toContain("people/quill-harrow");
        expect(await call("context_pack", { window }, who)).toContain("people/quill-harrow");
      }
    });
  }

  for (const who of ["bob-r", "owner-r"]) {
    it(`asked for by slug, the pack of ${who} has no card for it, and names it nowhere on another card`, async () => {
      expect(JSON.parse(await call("context_pack", { slugs: ["people/quill-harrow"] }, who)).cards).toEqual([]);
      const open = await call("context_pack", { slugs: ["people/b-tamsin-vole"] }, who);
      expect(open).toContain("people/b-tamsin-vole");
      expect(open).not.toContain("quill-harrow");
      expect(await call("context_pack", { slugs: ["people/b-tamsin-vole"] }, "alice-r")).toContain("people/quill-harrow");
    });

    for (const name of ["Tamsin Vole", "tamsin vole", "Tammy"]) it(`a closed page also called ${name} does not hide the open one from ${who}`, async () => {
      const window = `User: any news about ${name}?`;
      for (const tool of ["volunteer_context", "context_pack"]) {
        const said = await call(tool, { window }, who);
        expect(said).toContain("people/b-tamsin-vole");
        expect(said).not.toContain("a-tamsin-vole");
      }
    });
  }

  // Read by its slug, with every tool that answers with text of one page. A fact or an event typed onto the page
  // built from a closed note is judged by its own origin; one on a page in a closed folder goes with the folder.
  for (const [slug, tools] of [
    ["people/quill-harrow", ["page_get", "entity_recall", "get_chunks", "page_versions"]],
    ["hr/pay-review", ["page_get", "entity_recall", "entity_facts", "entity_timeline", "get_chunks", "page_versions"]],
  ] as const) for (const tool of tools) {
    const read = async (who?: string): Promise<string> => (await dispatchTool(
      db.storage, { name: tool, arguments: { [tool === "entity_facts" ? "entity_slug" : "slug"]: slug } }, who ? { authInfo: auth(who) } : {},
    )).content[0]!.text;
    for (const who of ["bob-r", "owner-r"]) it(`${tool} gives ${who} no text of ${slug}`, async () => {
      expect(await read(who)).not.toMatch(/a raise|raise talk|review notes/i);
    });
    if (tool === "page_get" || tool === "entity_recall") it(`${tool} gives its reader the text of ${slug}`, async () => {
      expect(await read("alice-r")).toMatch(/a raise|review notes/i);
    });
  }

  for (const name of ["Orrin Fenwick", "orrin fenwick", "orrie"]) for (const tool of ["volunteer_context", "context_pack"]) {
    const window = `User: any news about ${name}?`;
    it(`${tool}: a page an owner-only source was read for is unknown to a member asking for ${name}`, async () => {
      expect(await call(tool, { window }, "alice-r")).not.toContain("orrin-fenwick");
    });
    it(`${tool}: the owner asking for ${name} is told of it`, async () => {
      expect(await call(tool, { window }, "owner-r")).toContain("people/orrin-fenwick");
    });
  }
});

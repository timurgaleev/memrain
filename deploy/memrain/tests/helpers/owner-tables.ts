/** The facts and takes tables an owner added to an importer's page, and what of them is on the page and in the ledger. */
import { dispatchTool } from "../../src/mcp/dispatch.ts";
import { parseFactsFence, renderFactsFence } from "../../src/core/facts-fence.ts";
import { parseTakesFence, renderTakesFence } from "../../src/core/synthesis/takes-fence.ts";
import type { Storage } from "../../src/core/storage.ts";

export async function addOwnerTables(storage: Storage, slug: string): Promise<void> {
  const tables = `\n\n## Facts\n\n${renderFactsFence([{ rowNum: 1, claim: "Owner's fact", confidence: 1, kind: "fact", active: true }])}`
    + `\n\n## Takes\n\n${renderTakesFence([{ rowNum: 1, claim: "Owner's take", kind: "take", holder: "world", weight: 0.5, active: true }])}\n`;
  const r = await dispatchTool(storage, { name: "page_append", arguments: { slug, content: tables } }, {});
  if (r.isError) throw new Error(r.content[0]!.text);
}

/** Null when the page is not live. */
export async function ownerTables(storage: Storage, slug: string): Promise<Record<string, string[]> | null> {
  const e = storage.engine();
  const page = (await e.query<{ markdown_body: string }>("SELECT markdown_body FROM pages WHERE slug = $1 AND deleted_at IS NULL", [slug])).rows[0];
  if (page === undefined) return null;
  const col = async (sql: string) => (await e.query<{ t: string }>(sql, [slug])).rows.map((r) => r.t);
  return {
    factRows: parseFactsFence(page.markdown_body).map((f) => f.claim),
    takeRows: parseTakesFence(page.markdown_body).takes.map((t) => t.claim),
    facts: await col("SELECT fact AS t FROM entity_facts WHERE source_markdown_slug = $1 AND forgotten_at IS NULL"),
    takes: await col("SELECT claim_text AS t FROM synth_takes WHERE source_ref = $1 AND active AND row_num IS NOT NULL"),
  };
}

export const OWNER_TABLES = { factRows: ["Owner's fact"], takeRows: ["Owner's take"], facts: ["Owner's fact"], takes: ["Owner's take"] };
export const NO_TABLES = { factRows: [], takeRows: [], facts: [], takes: [] };

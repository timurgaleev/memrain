/**
 * The owner's side of agent-written skills, on the brain host:
 *
 *   memrain skills list [--json]
 *   memrain skills show <name> [--skill-version N] [--json]   the text and its check report
 *   memrain skills enable <name> --skill-version N [--json] put the checked version you read live
 *   memrain skills rollback|retire <name> [--json]
 *
 * Agents draft and check over MCP (skills_manage); putting a version live is a
 * human decision taken here, after reading the report.
 */
import { loadConfig } from "../core/config.ts";
import { Storage } from "../core/storage.ts";
import { withStorage } from "./with-storage.ts";
import { manageSkill, type SkillAction } from "../core/skills-store/store.ts";

const ACTIONS = ["list", "show", "enable", "rollback", "retire"] as const;

export async function runSkills(positional: readonly string[], opts: { version?: string; json?: boolean; storage?: Storage }): Promise<number> {
  const sub = positional[0] ?? "list";
  if (!(ACTIONS as readonly string[]).includes(sub)) {
    console.error(`memrain skills: unknown subcommand '${sub}' (${ACTIONS.join(", ")})`);
    return 1;
  }
  const name = positional[1];
  if (sub !== "list" && !name) {
    console.error(`memrain skills ${sub}: name the skill`);
    return 1;
  }
  const version = opts.version === undefined ? undefined : Number(opts.version);
  if (version !== undefined && (!Number.isInteger(version) || version < 1)) {
    console.error("memrain skills: --skill-version must be a whole number from 1");
    return 1;
  }
  if (sub === "enable" && version === undefined) {
    // The version is the one the owner read with `show`: a draft an agent adds meanwhile never goes live by default.
    console.error(`memrain skills enable: name the version you read: --skill-version N (memrain skills show ${name})`);
    return 1;
  }
  const storage = opts.storage ?? new Storage(loadConfig());
  return withStorage(storage, async () => {
    const e = storage.engine();
    if (sub === "show") {
      const r = await e.query<{ version: number; state: string; shared: boolean; body: string; report: unknown; author: string }>(
        `SELECT version, state, shared, body, report, author FROM brain_skills WHERE name = $1 ${version === undefined ? "" : "AND version = $2"} ORDER BY version DESC LIMIT 1`,
        version === undefined ? [name] : [name, version]);
      const row = r.rows[0];
      if (!row) {
        console.error(`memrain skills show: no ${name}${version ? ` version ${version}` : ""}`);
        return 1;
      }
      if (opts.json) console.log(JSON.stringify({ ok: true, name, ...row }, null, 2));
      else console.log(`${name} v${row.version} (${row.state}${row.shared ? ", shared" : ""}) written by ${row.author}\n\nCheck report:\n${JSON.stringify(row.report, null, 2)}\n\n${row.body}`);
      return 0;
    }
    // The owner's host checks private names over the whole brain.
    const knownNames = async () => (await e.query<{ title: string }>(
      `SELECT DISTINCT title FROM pages WHERE type IN ('person', 'company') AND deleted_at IS NULL AND title IS NOT NULL`)).rows.map((r) => r.title);
    const out = await manageSkill(e, { principal: "host-cli", member: null, owner: true, knownNames }, {
      action: sub as SkillAction, name, ...(version !== undefined ? { version } : {}), humanApproved: true,
    });
    console.log(opts.json ? JSON.stringify(out, null, 2) : JSON.stringify(out, null, 2));
    return 0;
  });
}

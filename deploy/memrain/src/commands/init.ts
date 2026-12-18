/**
 * `memrain init [--pglite]` — bootstraps a fresh memrain instance.
 *
 * Creates the config dir (mode 0700; see `resolveConfigDir`), writes
 * config.json (plus a memrain.yml overlay turning on self-issued auth when the
 * directory holds no overlay yet), opens the PGLite database, and applies
 * initial migrations.
 * Idempotent: if config.json already exists, prints a notice and exits 0
 * without touching anything.
 */
import {
  mkdirSync,
  writeFileSync,
  existsSync,
  chmodSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Storage } from "../core/storage.ts";
import type { MigrationResult } from "../core/migrate.ts";
import { closeQuietly } from "./with-storage.ts";
import {
  configPathOverride,
  defaultConfigPath,
  LEGACY_CONFIG_DIR_NAME,
  LEGACY_YAML_NAME,
  YAML_NAME,
  type Config,
} from "../core/config.ts";
import { requirePostgres } from "../core/engine/factory.ts";
import { awsRegion } from "../core/llm/gateway.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = resolve(__dirname, "..", "..", "templates");

/**
 * Copy each `<name>.md.template` from templates/ into the config dir
 * as `<name>.md`, substituting {{NOW}} with the current ISO timestamp.
 * Idempotent — files that already exist are left untouched.
 */
function seedTemplates(configDir: string): string[] {
  if (!existsSync(TEMPLATES_DIR)) return [];
  const now = new Date().toISOString();
  const files = readdirSync(TEMPLATES_DIR).filter((f) => f.endsWith(".md.template"));
  const written: string[] = [];
  for (const f of files) {
    const target = join(configDir, f.replace(".md.template", ".md"));
    if (existsSync(target)) continue;
    const tpl = readFileSync(join(TEMPLATES_DIR, f), "utf8").replaceAll(
      "{{NOW}}",
      now,
    );
    writeFileSync(target, tpl);
    chmodSync(target, 0o600);
    written.push(target);
  }
  return written;
}

/** The overlay a fresh install starts with: self-issued auth on, so the
 *  tokens `memrain auth create` and `auth register-client` mint are accepted. */
export const FRESH_YAML = `# memrain.yml — runtime overlay written by \`memrain init\` on a fresh install.
# See memrain.yml.example for every option. Self-issued auth is on so the
# personal access tokens and OAuth clients minted by \`memrain auth\` work.
auth:
  selfIssued:
    enabled: true
`;

/**
 * Write memrain.yml for a fresh install, unless an overlay already sits in the
 * directory: a new memrain.yml would shadow the legacy overlay. Returns the
 * path written, or null.
 */
export function seedFreshYaml(configDir: string): string | null {
  const target = join(configDir, YAML_NAME);
  if (existsSync(join(configDir, LEGACY_YAML_NAME))) return null;
  // "wx" creates the file or fails if anything (a file or a symlink) already
  // holds the name, so the check and the write cannot race.
  try {
    writeFileSync(target, FRESH_YAML, { mode: 0o600, flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw e;
  }
  chmodSync(target, 0o600);
  return target;
}

export interface InitOptions {
  /** Local PGLite backend (the default for laptop installs). */
  pglite: boolean;
  /**
   * Postgres backend: writes `database.type=postgres` and lets the URL come
   * from `MEMRAIN_POSTGRES_URL` env at serve time (migrations run at server
   * boot). Without this, a fresh volume gets a pglite config and the env URL
   * is silently ignored — the engine factory only consults it when the
   * config already says postgres.
   */
  postgres?: boolean;
  /** Optional override of the config dir (testing). */
  configDir?: string;
  /** Home directory the config dir is resolved under (testing). */
  home?: string;
}

/** Two paths that name one directory (same device and inode). */
function sameDirectory(a: string, b: string): boolean {
  const sa = statSync(a, { throwIfNoEntry: false });
  const sb = statSync(b, { throwIfNoEntry: false });
  return sa !== undefined && sb !== undefined && sa.dev === sb.dev && sa.ino === sb.ino;
}

/**
 * Refusal text when init would start a new brain in `configDir` while the
 * legacy config directory still holds an install, else null. One directory
 * reached through both names (the container's compat bind) is not a split.
 */
export function legacyDirSplit(configDir: string, home: string): string | null {
  if (existsSync(join(configDir, "config.json"))) return null;
  const legacy = join(home, LEGACY_CONFIG_DIR_NAME);
  let entries: string[];
  try {
    entries = readdirSync(legacy);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw e;
  }
  if (entries.length === 0 || sameDirectory(configDir, legacy)) return null;
  return (
    `memrain init: ${legacy} holds an existing install and ${configDir} has no config.json; ` +
    `refusing to start a second brain beside it. Move it instead: mv ${legacy} ${configDir}`
  );
}

export async function runInit(opts: InitOptions): Promise<void> {
  if (opts.pglite === Boolean(opts.postgres)) {
    throw new Error("memrain init: pass exactly one of --pglite or --postgres");
  }
  if (opts.pglite && requirePostgres()) {
    throw new Error("memrain init: MEMRAIN_REQUIRE_POSTGRES=1 refuses --pglite; set the Postgres URL and use --postgres");
  }

  const home = opts.home ?? homedir();
  const configPath = opts.configDir
    ? join(opts.configDir, "config.json")
    : defaultConfigPath(process.env, home);
  const configDir = dirname(configPath);
  const dbPath = join(configDir, "brain.pglite");

  // Only a directory init picked by itself can split an install; an explicit
  // directory or config-path override is the operator's choice.
  if (!opts.configDir && !configPathOverride()) {
    const split = legacyDirSplit(configDir, home);
    if (split) throw new Error(split);
  }

  if (existsSync(configPath)) {
    // Postgres mode heals a pglite config left by an earlier init: the
    // operator's intent (MEMRAIN_POSTGRES_URL / --postgres) must win, or the
    // brain keeps writing to the local dev database while RDS sits empty —
    // the silent-wrong-engine trap this flag exists to close.
    if (opts.postgres) {
      const existing = JSON.parse(readFileSync(configPath, "utf8")) as {
        database?: { type?: string };
      };
      const priorType = existing.database?.type ?? "unset";
      if (priorType !== "postgres") {
        existing.database = { type: "postgres" };
        writeFileSync(configPath, JSON.stringify(existing, null, 2) + "\n");
        console.log(
          `[memrain] switched database.type to postgres at ${configPath} ` +
            `(was ${priorType} — --postgres/MEMRAIN_POSTGRES_URL wins)`,
        );
      }
    }
    // Idempotent: still seed any new templates that didn't exist before
    // (so adding a new template ships its instance on next container
    // start without needing a full re-init).
    const seeded = seedTemplates(configDir);
    console.log(`[memrain] already initialized at ${configPath}`);
    if (seeded.length > 0) {
      console.log(`  templates seeded: ${seeded.length}`);
      for (const t of seeded) console.log(`              + ${t}`);
    }
    return;
  }

  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  // mkdirSync may not apply mode on existing dirs; force it.
  chmodSync(configDir, 0o700);

  const config: Config = {
    database: opts.postgres
      ? // URL deliberately omitted: MEMRAIN_POSTGRES_URL env is the canonical
        // source on a server (populated by fetch-secrets.sh) and the engine
        // factory prefers it. Migrations run at serve boot.
        { type: "postgres" }
      : { type: "pglite", path: dbPath },
    embedding: {
      provider: "bedrock-titan",
      model: "amazon.titan-embed-text-v2:0",
      region: awsRegion(),
    },
    storage: {},
  } as Config;
  writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  const yamlWritten = seedFreshYaml(configDir);

  let migrationsLine = "deferred to serve boot (postgres)";
  if (!opts.postgres) {
    // Open the PGLite db once to apply migrations, then close. The close sits
    // in a finally so a failed migration cannot strand the engine, and it is
    // tolerant because a directory that would not open throws again on
    // teardown — which would replace init()'s diagnosis with `Aborted()`.
    const storage = new Storage({ dbPath });
    let result: MigrationResult;
    let initialized = false;
    try {
      result = await storage.init({ freshInstallDefaults: true });
      initialized = true;
    } finally {
      // Quiet ONLY when init already failed — there the close error is the
      // second symptom of the same fault and would bury the diagnosis. Once
      // init has succeeded, a close that fails (an unflushed write, a lock the
      // process still holds) must not be reported as a clean `initialized`.
      if (initialized) await storage.close();
      else await closeQuietly(storage);
    }
    migrationsLine = `${result.applied.length} applied, ${result.skipped} skipped`;
    for (const m of result.applied) {
      migrationsLine += `\n              + ${String(m.id).padStart(3, "0")}_${m.name}`;
    }
  }

  const seeded = seedTemplates(configDir);

  console.log(`[memrain] initialized:`);
  console.log(`  config:     ${configPath}`);
  if (yamlWritten) console.log(`  overlay:    ${yamlWritten} (auth.selfIssued.enabled: true)`);
  console.log(`  db:         ${opts.postgres ? "postgres (URL from MEMRAIN_POSTGRES_URL env)" : dbPath}`);
  console.log(`  migrations: ${migrationsLine}`);
  if (seeded.length > 0) {
    console.log(`  templates:  ${seeded.length} seeded`);
    for (const t of seeded) console.log(`              + ${t}`);
  }
}

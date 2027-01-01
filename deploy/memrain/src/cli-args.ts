/**
 * CLI argument parsing.
 *
 * The old inline parser got two things wrong, and both turned a typo into a
 * silent, wrong — sometimes expensive — run:
 *
 *   1. A boolean flag consumed the next token whenever that token was not
 *      `--`-prefixed. `memrain embed --dry-run <slug>` therefore lost BOTH the
 *      slug and the dry-run and started a real, paid whole-corpus backfill.
 *      `VALUELESS_FLAGS` settles it by name, not by position: a boolean is a
 *      boolean wherever it sits on the line.
 *   2. `--key=value` arrives as ONE token and was never split, so
 *      `memrain search --k=5 hello` searched with the default k and
 *      `memrain apply-migrations --dry-run=true` really applied.
 *
 * Adding a new boolean flag to a command means adding it to VALUELESS_FLAGS
 * too — otherwise it eats the next positional. The test asserts that.
 *
 * Validation is then keyed PER COMMAND (`COMMAND_FLAGS`), not against one
 * global vocabulary. A global set is wrong in both directions: it rejected
 * `memrain doctor --remediate` — a flag doctor really reads, which made the whole
 * self-heal surface unreachable — while accepting `memrain reindex --stale`,
 * which reindex never reads and therefore silently dropped. "Does THIS command
 * read THIS flag" is the only question whose answer is useful to the caller.
 */
import { nearest } from "./core/did-you-mean.ts";

/**
 * Flags that never take a value — one entry per boolean the command cases in
 * cli.ts read out of `flags`. Matching is exact, so the value-taking
 * near-twins (`--stale-days`, `--pglite-path`, `--postgres-url`) are
 * untouched. `--limit` is deliberately absent: it TAKES a value, so a bare
 * `--limit` is a missing value, which `validateFlags` refuses.
 */
export const VALUELESS_FLAGS: ReadonlySet<string> = new Set([
  "--enforce", "--entries", "--without-asking", "--undone",
  "--all",
  "--allow-dropped-columns",
  "--resume",
  "--allow-mass-delete",
  "--allow-errors",
  "--accept-dropped",
  "--accept-no-open-collection",
  "--accept-unbound-owner-ceiling",
  "--apply",
  "--bench",
  "--custodian",
  "--sealed",
  "--by-kind",
  "--calls",
  "--catch-up",
  "--clear",
  "--code",
  "--contextual",
  "--cosine-rescore",
  "--disable",
  "--documents",
  "--dry-run",
  "--open",
  "--restricted",
  "--enable",
  "--execute",
  "--expand",
  "--expect-operator",
  "--explain",
  "--facts",
  "--fix",
  "--force",
  "--forget",
  "--full",
  "--graph-signals",
  "--help",
  "--hook-stdin",
  "--http",
  "--include-flagged",
  "--json",
  "--k12",
  "--live",
  "--max-pool",
  "--no-embed",
  "--no-expand",
  "--no-redact",
  "--overwrite",
  "--no-respect-quiet-hours",
  "--per-source",
  "--fast",
  "--pglite",
  "--postgres",
  "--preview",
  "--prove",
  "--probe",
  "--promote",
  "--purge",
  "--quiescent",
  "--rechunk-stale",
  "--reconcile-deletes",
  "--record",
  "--relational-arm",
  "--remediate",
  "--remediation-plan",
  "--rerank",
  "--respect-quiet-hours",
  "--retrieval-only",
  "--save",
  "--stale",
  "--stdin",
  "--strict",
  "--team",
  "--transcripts",
  "--undo",
  "--verify-only",
  "--wait",
  "--with-calibration",
  "--write-baseline",
  "--write-snapshot",
  "--yes",
]);

/**
 * `--flag=<literal>` forms a boolean accepts.
 *
 * A bare `--flag=` is an ERROR, not ON. Shells expand an unset variable to
 * nothing, so `memrain reindex --force=$MODE` arrives as `--force=` — and the
 * destructive booleans (`--apply`, `--force`, `--fix`) are exactly the ones
 * where guessing ON turns a typo into data loss. Refusing is the only reading
 * that cannot silently destroy something.
 */
const TRUE_LITERALS: ReadonlySet<string> = new Set(["true", "1", "yes"]);
const FALSE_LITERALS: ReadonlySet<string> = new Set(["false", "0", "no"]);

/**
 * Every flag that takes a value, across all commands. Derived from the
 * `values.get("--x")` reads in src/ — a flag missing here is rejected as a
 * typo, so adding a new value-taking flag means adding it here too.
 */
export const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--fact-ids", "--deleted-pages", "--source-ref", "--completed-hash", "--export", "--keep", "--before", "--counterparty", "--minutes",
  "--access-ttl", "--anchor", "--answer-model", "--args", "--baseline", "--batch-size", "--boost-weight", "--candidate",
  "--bound-slug-prefixes", "--budget", "--cap", "--client", "--client-file", "--collection", "--config-a",
  "--config-b", "--corpus", "--rds-instance", "--efs-id", "--copy-report",
  "--date-context", "--days", "--dedup-type-ratio", "--depth", "--description", "--epsilon",
  "--dir", "--down", "--email", "--exclude", "--include", "--path", "--enrollment", "--example-limit", "--expect", "--expect-source", "--expect-version",
  "--expected-doc", "--include-closed", "--expected-revision", "--expected-top1", "--expected-version", "--family",
  "--federated-read", "--file", "--format", "--group", "--id-field",
  "--filter", "--from", "--grant", "--grant-types", "--host", "--id", "--indexed-policy",
  "--input", "--issuer", "--judge-model", "--merchant", "--note", "--skill-version", "--k", "--keep-days", "--kind", "--kinds", "--label", "--limit", "--max-drop",
  "--new-file", "--old-file",
  "--max-cost-usd", "--max-jobs", "--max-latency-x", "--max-pages", "--max-retries", "--max-usd",
  "--member", "--min-confidence", "--min-recall", "--min-trust", "--model", "--modes", "--name", "--notes",
  "--older-than-days", "--oracle-hash", "--out", "--owner", "--path-prefix", "--paths", "--pattern",
  "--payload", "--pglite-path", "--phases", "--plan-hash", "--port", "--postgres-url", "--profile",
  "--prereg", "--priority", "--qrels", "--query", "--question", "--rate-limit-per-minute",
  "--reads", "--reason", "--redirect-uris", "--refresh-ttl", "--repeats", "--replaces", "--rounds", "--rrf-k", "--sample", "--scopes", "--settle",
  "--via", "--sealed-fraction", "--search-mode", "--seed", "--severity", "--since", "--skill", "--slug", "--slugs", "--split",
  "--slug-prefixes", "--source", "--source-id", "--source-path", "--source-slug", "--stale-days",
  "--status", "--sweep", "--sync-policy", "--tag", "--take", "--takes-holders",
  "--tables", "--target", "--tenant-mode", "--threshold", "--title", "--to", "--unpin",
  "--to-pglite-path", "--token",
  "--token-endpoint-auth-method", "--token-file", "--tool-name", "--top-skills", "--ttl",
  "--type",
  "--until", "--url", "--usd", "--vault", "--what", "--where", "--who", "--window-turns",
  "--written-by", "--in", "--conversations", "--dataset",
]);

/** Union of every flag the CLI understands. Anything else is a typo. */
export const KNOWN_FLAGS: ReadonlySet<string> = new Set([
  ...VALUELESS_FLAGS,
  ...VALUE_FLAGS,
]);

/**
 * Commands whose `--json` output is guarded (cli-json.ts): stdout is exactly
 * one JSON object whatever the command prints, errors included. They accept
 * `--json` even when their case never reads it, because main() reads it for
 * them. Streaming commands (`watch`, `serve`) must never join: the guard holds
 * stdout until the command returns.
 */
export const JSON_GUARDED_COMMANDS: ReadonlySet<string> = new Set([
  "call", "connectors", "daemons", "doctor", "engine", "eval", "export", "models",
  "pages", "search", "secrets", "sources", "spend", "status", "version", "waiting",
]);

/** Answered by every command, so no command lists it. */
const UNIVERSAL_FLAGS: ReadonlySet<string> = new Set(["--help"]);

/**
 * What each command actually reads — one entry per `case` label in cli.ts, and
 * the flag set is exactly the flags that case's body pulls out of `flags` /
 * `values`. The test derives the same thing from cli.ts and demands equality,
 * so a flag added to a command without an entry here fails the suite instead of
 * failing the operator.
 *
 * Two commands do their own parsing and so have no reads in the switch:
 * `doctor` reads its remediation flags straight off `process.argv` inside
 * runDoctor, and `auth` re-parses the raw tail with its own `parseFlags`. Their
 * rows come from those modules, and the test reads them from there.
 */
export const COMMAND_FLAGS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["aliases", new Set(["--source", "--limit", "--json"])],
  ["connect", new Set(["--issuer", "--token-file", "--json"])],
  ["policy", new Set(["--merchant", "--to", "--cap", "--usd", "--budget", "--note", "--enforce", "--without-asking", "--json"])],
  ["ledger", new Set(["--since", "--limit", "--entries", "--counterparty", "--before", "--minutes", "--undone", "--json"])],
  ["value", new Set(["--json"])],
  ["skills", new Set(["--skill-version", "--json"])],
  ["models", new Set(["--probe", "--json", "--max-cost-usd"])],
  ["engine", new Set(["--probe", "--json"])],
  ["backup", new Set(["--rds-instance", "--efs-id", "--copy-report"])],
  ["import", new Set(["--dir", "--source", "--apply", "--dry-run", "--plan-hash", "--calls"])],
  ["mirror-adopt", new Set(["--source", "--limit", "--apply", "--plan-hash"])],
  ["atoms-retire", new Set(["--source-ref", "--completed-hash", "--apply", "--plan-hash"])],
  ["purge-leftovers", new Set(["--apply", "--plan-hash", "--export", "--from"])],
  ["unpurge", new Set(["--source"])],
  ["erase", new Set(["--source", "--fact-ids", "--deleted-pages", "--apply", "--plan-hash", "--owner"])],
  ["init", new Set(["--pglite", "--postgres"])],
  ["serve", new Set(["--host", "--http", "--port"])],
  ["index", new Set<string>()],
  [
    "reindex",
    new Set([
      "--all", "--allow-mass-delete", "--contextual", "--dry-run", "--force", "--limit", "--paths",
      "--max-cost-usd", "--plan-hash", "--rechunk-stale", "--reconcile-deletes", "--source", "--vault",
    ]),
  ],
  ["code", new Set(["--allow-mass-delete", "--apply", "--limit", "--paths", "--sweep"])],
  ["code-def", new Set(["--json"])],
  ["code-refs", new Set(["--json"])],
  ["code-callers", new Set(["--json"])],
  ["code-callees", new Set(["--json"])],
  [
    "doctor",
    new Set([
      "--execute", "--max-jobs", "--max-usd", "--priority", "--remediate",
      "--remediation-plan", "--yes",
    ]),
  ],
  ["hnsw", new Set(["--force"])],
  ["status", new Set(["--per-source", "--quiescent", "--fast"])],
  ["integrity", new Set(["--vault"])],
  [
    "eval",
    new Set([
      "--allow-errors", "--answer-model", "--baseline", "--config-a", "--config-b", "--cosine-rescore",
      "--dedup-type-ratio", "--dir", "--dry-run", "--expand", "--expected-top1", "--graph-signals", "--input",
      "--json", "--judge-model", "--k", "--limit", "--max-drop", "--max-latency-x", "--max-pool", "--max-usd",
      "--min-recall", "--modes", "--no-expand", "--out", "--prereg", "--qrels", "--record",
      "--relational-arm", "--rerank", "--rrf-k", "--sealed-fraction", "--seed", "--settle",
      "--split", "--usd", "--via", "--write-baseline", "--k12", "--write-snapshot", "--bench",
      "--retrieval-only",
      "--in", "--conversations", "--dataset", "--custodian", "--sealed",
    ]),
  ],
  ["eval-probe", new Set(["--limit", "--max-usd"])],
  ["bench", new Set(["--corpus", "--family", "--json", "--live"])],
  ["backlinks", new Set(["--limit", "--type"])],
  ["merge", new Set(["--source", "--written-by"])],
  ["dedupe", new Set(["--preview", "--json", "--source", "--kind", "--id-field", "--group", "--apply", "--expect", "--sample", "--seed"])],
  ["salience", new Set(["--days", "--limit", "--type"])],
  [
    "watch",
    new Set(["--json", "--max-pages", "--min-confidence", "--window-turns"]),
  ],
  ["cycle", new Set(["--phases", "--stale-days"])],
  [
    "extract",
    new Set([
      "--all", "--catch-up", "--dry-run", "--json", "--source-id", "--stale",
      "--vault",
    ]),
  ],
  [
    "extract-conversation-facts",
    new Set(["--budget", "--date-context", "--file", "--json", "--source-slug"]),
  ],
  [
    "think",
    new Set([
      "--anchor", "--budget", "--json", "--k", "--model", "--question",
      "--rounds", "--save", "--since", "--take", "--until",
      "--with-calibration",
    ]),
  ],
  ["reconcile-links", new Set(["--limit"])],
  [
    "friction",
    new Set([
      "--example-limit", "--kind", "--limit", "--no-redact", "--query",
      "--reason", "--severity", "--since", "--skill", "--source-path",
      "--top-skills",
    ]),
  ],
  ["eval-export", new Set(["--limit", "--out", "--since", "--source"])],
  ["export", new Set(["--dir", "--source", "--owner"])],
  ["eval-prune", new Set(["--apply", "--keep-days", "--tool-name"])],
  ["apply-migrations", new Set(["--down", "--dry-run", "--yes"])],
  ["cache", new Set<string>()],
  [
    "embed",
    new Set(["--all", "--apply", "--code", "--dry-run", "--limit", "--max-usd", "--slugs", "--source", "--stale"]),
  ],
  ["call", new Set(["--args"])],
  [
    "sources",
    new Set([
      "--boost-weight", "--description", "--indexed-policy", "--kind",
      "--no-respect-quiet-hours", "--path-prefix", "--rate-limit-per-minute",
      "--respect-quiet-hours", "--sync-policy", "--apply",
      "--path", "--id", "--include", "--exclude", "--collection",
    ]),
  ],
  ["folder", new Set(["--allow-mass-delete", "--exclude", "--include", "--path", "--source", "--token-file", "--url"])],
  [
    "eval-replay",
    new Set([
      "--expected-doc", "--k", "--limit", "--notes", "--promote", "--query",
      "--search-mode", "--source", "--tag",
    ]),
  ],
  [
    "jobs",
    new Set([
      "--by-kind", "--dry-run", "--id", "--kind", "--limit", "--max-retries",
      "--older-than-days", "--payload", "--priority", "--status",
    ]),
  ],
  ["skillify", new Set(["--dry-run", "--out", "--slug", "--strict"])],
  ["check-resolvable", new Set(["--limit", "--strict", "--threshold"])],
  ["orphans", new Set<string>()],
  ["rename", new Set(["--expected-version", "--source"])],
  [
    "page-retype",
    new Set([
      "--apply", "--from", "--json", "--path-prefix", "--slugs", "--source-id",
      "--to",
    ]),
  ],
  ["pages", new Set(["--filter", "--limit", "--keep", "--before", "--preview", "--apply", "--expect", "--export", "--from", "--json"])],
  ["lint", new Set(["--dry-run", "--fix"])],
  ["reports", new Set(["--since"])],
  ["spend", new Set(["--days"])],
  ["agent", new Set(["--max-usd", "--wait"])],
  [
    "skillopt",
    new Set(["--candidate", "--epsilon", "--max-usd", "--repeats", "--skill", "--split"]),
  ],
  ["skillpack", new Set(["--dir", "--fix", "--json", "--out", "--strict"])],
  [
    "migrate-engine",
    new Set([
      "--allow-dropped-columns", "--batch-size", "--dry-run", "--from", "--pglite-path", "--postgres-url",
      "--resume", "--tables", "--to", "--to-pglite-path", "--verify-only",
    ]),
  ],
  ["admin", new Set(["--json", "--ttl"])],
  [
    "auth",
    new Set([
      "--access-ttl", "--bound-slug-prefixes", "--client", "--client-file", "--dry-run",
      "--expect-operator", "--expect-source", "--expect-version",
      "--expected-revision", "--federated-read", "--grant", "--grant-types", "--id", "--json",
      "--label", "--limit", "--member", "--min-trust", "--profile", "--purge", "--reads", "--redirect-uris", "--refresh-ttl", "--replaces", "--scopes", "--since", "--source",
      "--takes-holders", "--tenant-mode", "--token",
      "--token-endpoint-auth-method", "--token-file", "--ttl",
    ]),
  ],
  [
    "search",
    new Set(["--apply", "--days", "--explain", "--json", "--k", "--limit", "--source", "--target"]),
  ],
  ["config", new Set(["--apply", "--dry-run", "--force", "--json", "--overwrite", "--pattern", "--unpin"])],
  [
    "capture",
    new Set([
      "--depth", "--file", "--json", "--kind", "--slug", "--source", "--stdin",
      "--title", "--type", "--what", "--where", "--who",
    ]),
  ],
  [
    "quarantine",
    new Set(["--apply", "--force", "--include-flagged", "--json", "--limit"]),
  ],
  ["works", new Set(["--all", "--json", "--limit", "--query", "--yes"])],
  ["write-gate", new Set(["--all", "--json", "--dry-run", "--documents"])],
  ["trust", new Set(["--all", "--json"])],
  ["member", new Set(["--all", "--clear", "--client", "--email", "--enrollment", "--name", "--token"])],
  ["identity", new Set(["--json", "--member"])],
  ["speaker", new Set(["--preview", "--apply", "--expect", "--json"])],
  ["attendance", new Set(["--preview", "--apply", "--expect", "--json"])],
  ["edge-contradictions", new Set(["--limit"])],
  ["standing", new Set<string>()],
  ["people", new Set(["--limit"])],
  ["mentions", new Set(["--preview", "--apply", "--expect", "--json", "--source"])],
  ["facts", new Set(["--preview", "--apply", "--expect", "--undo", "--json"])],
  ["collections", new Set(["--accept-dropped", "--accept-no-open-collection", "--accept-unbound-owner-ceiling", "--apply", "--client", "--dry-run", "--enrollment", "--expected-revision", "--group", "--json", "--name", "--open", "--oracle-hash", "--restricted", "--token"])],
  ["access", new Set(["--expect", "--source", "--yes"])],
  ["secrets", new Set(["--apply", "--dir", "--json", "--kinds", "--limit", "--plan-hash", "--slug", "--slug-prefixes", "--source", "--transcripts", "--yes"])],
  [
    "transcripts",
    new Set([
      "--apply", "--dry-run", "--facts", "--format", "--hook-stdin", "--json", "--max-cost-usd", "--no-embed", "--since",
      "--source", "--token-file", "--url", "--plan-hash",
    ]),
  ],
  ["connectors", new Set(["--apply", "--cap", "--days", "--disable", "--dry-run", "--enable", "--expect", "--export", "--forget", "--full", "--json", "--limit", "--new-file", "--old-file", "--plan-hash", "--preview", "--prove", "--source", "--token-file", "--yes"])],
  ["daemons", new Set(["--json", "--reason", "--source"])],
  ["waiting", new Set(["--dry-run", "--include-closed", "--json", "--kind", "--limit", "--source", "--stale", "--type"])],
  ["version", new Set(["--json"])],
  ["help", new Set<string>()],
]);

/**
 * Flags that carry intent about whether real work happens, mapped to the
 * commands that actually honour them.
 *
 * A misspelled flag is caught by KNOWN_FLAGS, but a correctly spelled one on a
 * command that ignores it is the worse bug: `--dry-run` on a command with no
 * dry-run support reads as "preview" and mutates. The fallback for every one of
 * these is the mutating or paid path, so silence is the expensive answer.
 */
export const SAFETY_FLAG_COMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [
    "--dry-run",
    new Set([
      "apply-migrations", "auth", "collections", "config", "embed", "eval", "extract", "jobs", "lint",
      "connectors", "import", "migrate-engine", "reindex", "skillify", "transcripts", "waiting", "write-gate",
    ]),
  ],
  ["--apply", new Set(["code", "collections", "config", "embed", "import", "mirror-adopt", "erase", "atoms-retire", "purge-leftovers", "eval-prune", "page-retype", "quarantine", "search", "secrets", "transcripts", "connectors", "sources", "speaker", "attendance", "facts", "dedupe", "mentions", "pages"])],
  ["--fix", new Set(["lint", "skillpack"])],
]);

export interface ParsedArgs {
  cmd: string | undefined;
  flags: Set<string>;
  values: Map<string, string>;
  positional: string[];
}

export interface ParseArgsOptions {
  /**
   * Reject flags the CLI does not define, and safety flags on commands that
   * ignore them. Default ON: a dropped `--dry-run` costs money, and a dropped
   * `--limit` costs a whole-corpus pass.
   */
  strict?: boolean;
}

/**
 * Thrown for a flag the command cannot use — unknown to it, misplaced, or
 * given no value. The CLI prints the message and exits non-zero.
 */
export class UnknownFlagError extends Error {}

/**
 * Flags of a command that only one of its subcommands reads; the others would
 * ignore them. validateFlags refuses them there, and the skill lint follows suit.
 */
export const SUBCOMMAND_FLAGS: ReadonlyMap<string, ReadonlyMap<string, string>> = new Map([
  ["skillpack", new Map([["--fix", "check"], ["--strict", "check"]])],
  ["jobs", new Map([["--dry-run", "prune"], ["--kind", "list"], ["--limit", "list"]])],
  ["config", new Map([["--apply", "import-env"], ["--dry-run", "import-env"], ["--overwrite", "import-env"], ["--unpin", "import-env"], ["--pattern", "unset"]])],
  ["works", new Map([["--all", "refresh"], ["--yes", "refresh"], ["--query", "list"], ["--limit", "list"]])],
  ["connectors", new Map([["--preview", "tiers"], ["--expect", "tiers"], ["--prove", "deletions"], ["--limit", "deletions"]])],
]);

/**
 * Whether `cmd` accepts `flag`, by the same rules `validateFlags` applies;
 * undefined when the command has no row of its own. The skill pack lint asks
 * this of every flag a skill writes, so a skill passes exactly when the
 * dispatcher would accept the flag. `sub` is the first positional; a flag
 * that only one subcommand reads (SUBCOMMAND_FLAGS) is refused on the others.
 */
export function commandAcceptsFlag(cmd: string, flag: string, sub: string | null = null): boolean | undefined {
  const accepted = COMMAND_FLAGS.get(cmd);
  if (accepted === undefined) return undefined;
  if (UNIVERSAL_FLAGS.has(flag)) return true;
  if (flag === "--json" && JSON_GUARDED_COMMANDS.has(cmd)) return true;
  const only = SUBCOMMAND_FLAGS.get(cmd)?.get(flag);
  if (only !== undefined && only !== sub) return false;
  return accepted.has(flag);
}

/** How many words each subcommand of these commands reads after its own name. */
const SUBCOMMAND_WORDS: ReadonlyMap<string, ReadonlyMap<string, number>> = new Map([
  ["jobs", new Map([["list", 0], ["stats", 0], ["prune", 0], ["smoke", 0], ["show", 1], ["retry", 1], ["cancel", 1], ["progress", 1], ["remove", 1], ["submit", 1]])],
  ["config", new Map([["show", 0], ["effective", 0], ["import-env", 0], ["get", 1], ["unset", 1], ["set", 2]])],
]);

/**
 * Refuse a word the subcommand would drop: `config set K two words` stored only
 * the first. The word itself is not repeated, it may be part of a secret.
 */
export function refuseExtraWords({ cmd, positional }: ParsedArgs): void {
  const [sub, ...words] = positional;
  const most = SUBCOMMAND_WORDS.get(cmd ?? "")?.get(sub ?? "");
  if (most === undefined || words.length <= most) return;
  throw new UnknownFlagError(
    `memrain ${cmd} ${sub}: takes ${most === 0 ? "no words" : most === 1 ? "one word" : `${most} words`} after '${sub}', got ${words.length}` +
      (most === 0 ? "" : ". Put a value with spaces in quotes"),
  );
}

/** Validate the parsed flags against the vocabulary of the command being run. */
export function validateFlags(parsed: ParsedArgs): void {
  const { cmd } = parsed;
  // An unrecognised command has no vocabulary of its own — fall back to the
  // global one so a typo'd flag still gets a hint, and let cli.ts report the
  // command itself.
  const accepted = cmd === undefined ? undefined : COMMAND_FLAGS.get(cmd);

  // The safety flags keep their own louder refusal: a correctly spelled
  // `--dry-run` on a command that ignores it reads as "preview" and mutates,
  // which deserves more than "unknown flag".
  if (cmd !== undefined) {
    for (const [flag, commands] of SAFETY_FLAG_COMMANDS) {
      if ((parsed.flags.has(flag) || parsed.values.has(flag)) && !commands.has(cmd)) {
        throw new UnknownFlagError(
          `memrain: ${flag} is not supported by '${cmd}' — refusing to run, ` +
            `because ignoring it would do the opposite of what it asks for`,
        );
      }
    }
  }

  const seen = [...parsed.flags, ...parsed.values.keys()];
  const sub = parsed.positional[0] ?? null;
  for (const flag of seen) {
    const ok = (cmd === undefined ? undefined : commandAcceptsFlag(cmd, flag, sub)) ?? KNOWN_FLAGS.has(flag);
    if (ok) continue;
    const only = cmd === undefined ? undefined : SUBCOMMAND_FLAGS.get(cmd)?.get(flag);
    if (only !== undefined) {
      throw new UnknownFlagError(`memrain ${cmd}: ${flag} is only read by '${cmd} ${only}'`);
    }
    // Suggest only flags the CURRENT command accepts: suggesting a flag that
    // would itself be refused is worse than suggesting nothing.
    const hint = nearest(flag, accepted ?? KNOWN_FLAGS);
    const guess = hint ? ` — did you mean ${hint}?` : "";
    const takes =
      accepted === undefined
        ? ""
        : accepted.size === 0
          ? ` ('${cmd}' takes no flags)`
          : ` ('${cmd}' accepts: ${[...accepted].sort().join(", ")})`;
    throw new UnknownFlagError(`memrain: unknown flag '${flag}'${guess}${takes}`);
  }

  // A value-taking flag given nothing to take lands in `flags` (the parser
  // refuses to eat the next positional). Reading that as a bare boolean is how
  // `memrain reindex --vault --all` silently reindexed the default vault, so it
  // is an error here rather than a default three layers down.
  for (const flag of parsed.flags) {
    if (VALUE_FLAGS.has(flag)) {
      throw new UnknownFlagError(
        `memrain${cmd !== undefined ? ` ${cmd}` : ""}: ${flag} requires a value`,
      );
    }
  }
}

export function parseArgs(raw: readonly string[], opts: ParseArgsOptions = {}): ParsedArgs {
  const flags = new Set<string>();
  const values = new Map<string, string>();
  const positional: string[] = [];
  const cmd = raw[0];
  for (let i = 1; i < raw.length; i++) {
    const token = raw[i];
    if (!token) continue;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    // `--key=value` is a single token. Split on the FIRST '=' only, so a value
    // may contain more of them (JSON payloads and URLs do).
    const eq = token.indexOf("=");
    if (eq > 2) {
      const key = token.slice(0, eq);
      const value = token.slice(eq + 1);
      if (VALUELESS_FLAGS.has(key)) {
        const literal = value.toLowerCase();
        if (TRUE_LITERALS.has(literal)) {
          flags.add(key);
        } else if (!FALSE_LITERALS.has(literal)) {
          throw new Error(
            `memrain: ${key} is a boolean flag — got '${token}' (use ${key}, ${key}=true or ${key}=false)`,
          );
        }
      } else {
        values.set(key, value);
      }
      continue;
    }
    // A boolean never consumes the next token, whatever follows it.
    if (VALUELESS_FLAGS.has(token)) {
      flags.add(token);
      continue;
    }
    const next = raw[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      values.set(token, next);
      i++;
    } else {
      // A value-taking flag with nothing to take lands in `flags`, where
      // validateFlags rejects it by name instead of guessing a default.
      flags.add(token);
    }
  }
  const parsed = { cmd, flags, values, positional };
  if (opts.strict !== false) {
    validateFlags(parsed);
    refuseExtraWords(parsed);
  }
  return parsed;
}

/** Where `serve` listens. An environment value left empty (a blank line in .env) counts as not set. */
export function serveAddress(given: { host?: string | undefined; port?: string | undefined }, env: Readonly<Record<string, string | undefined>>): { host: string; port: string } {
  return {
    host: given.host ?? (env.MEMRAIN_HOST?.trim() || "127.0.0.1"),
    port: given.port ?? (env.BRAIN_PORT?.trim() || "18790"),
  };
}

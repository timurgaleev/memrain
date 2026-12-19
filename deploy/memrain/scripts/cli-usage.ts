/**
 * `memrain --help` as text, from a child process: the usage lines live in
 * cli.ts, which runs its command on import.
 */
import { join } from "node:path";

export function cliUsageText(): string {
  const run = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli.ts"), "--help"], {
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (run.exitCode !== 0) throw new Error(`memrain --help exited ${run.exitCode}: ${run.stderr.toString()}`);
  return run.stdout.toString();
}

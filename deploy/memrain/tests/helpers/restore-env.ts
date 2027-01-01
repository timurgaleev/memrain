/**
 * Call at the top of a test file whose tests save settings: a saved setting is
 * also set in this process, where the next test file would see it.
 */
import { afterAll } from "bun:test";

export function restoreEnvAfterAll(): void {
  const before = { ...process.env };
  afterAll(() => {
    for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
    Object.assign(process.env, before);
  });
}

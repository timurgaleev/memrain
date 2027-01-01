import { afterAll, beforeAll } from "bun:test";

/** The built-in junk patterns, off by default, are on for every test of the calling file. */
export function junkPatternsOn(): void {
  beforeAll(() => { process.env.MEMRAIN_CONTENT_SANITY_JUNK_PATTERNS = "1"; });
  afterAll(() => { delete process.env.MEMRAIN_CONTENT_SANITY_JUNK_PATTERNS; });
}

/** The shared test wait: returns once the condition holds, fails with its label otherwise. */
import { afterEach, describe, expect, it } from "bun:test";
import { testWaitMs, waitFor, waitForValue } from "./helpers/wait-for.ts";

afterEach(() => { delete process.env.MEMRAIN_TEST_WAIT_MULTIPLIER; });

describe("waitFor", () => {
  // Value: protects=a timed-out wait names its condition; fails_when=the helper swallows the timeout; why_new=new helper
  it("returns once the condition holds and throws a labeled error when it never does", async () => {
    let n = 0;
    await waitFor(() => ++n >= 3, { intervalMs: 1 });
    expect(n).toBe(3);
    await expect(waitFor(() => false, { timeoutMs: 20, intervalMs: 5, label: "never" })).rejects.toThrow(/waitFor: never: condition still false/);
    expect(await waitForValue(() => (n++ > 4 ? "v" : null), { intervalMs: 1 })).toBe("v");
  });

  it("scales deadlines by the multiplier and refuses a bad one", () => {
    process.env.MEMRAIN_TEST_WAIT_MULTIPLIER = "2";
    expect(testWaitMs(1000)).toBe(2000);
    process.env.MEMRAIN_TEST_WAIT_MULTIPLIER = "9";
    expect(() => testWaitMs(1000)).toThrow(/from 1 to 4/);
  });
});

// The live table on Status: calls by apps and runs of background tasks, newest first.
// Kept free of DOM and React so the root test runner can load it.
import type { FeedEvent } from "../admin-types.ts";

const KEEP = 100;

/** A task runs over and over, so only its latest news is listed and it never crowds the apps out. */
export function addEvent(list: readonly FeedEvent[], e: FeedEvent): FeedEvent[] {
  const rest = e.kind === "job" ? list.filter((x) => x.kind !== "job" || x.agent !== e.agent || x.operation !== e.operation) : list;
  return [e, ...rest].slice(0, KEEP);
}

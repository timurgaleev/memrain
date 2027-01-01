import { expect, test } from "bun:test";
import type { FeedEvent } from "../admin/src/admin-types.ts";
import { addEvent } from "../admin/src/lib/live-feed.ts";

const ev = (over: Partial<FeedEvent>): FeedEvent => ({ agent: "a", operation: "search", latency_ms: 1, status: "success", timestamp: "", kind: "tool", phase: "end", ...over });

// Value: protects=the live table of Status; fails_when=a task that runs every minute pushes the calls by apps out, or its end is listed beside its start.
test("a task is listed once with its latest news, every call by an app stays", () => {
  const job = { kind: "job", agent: "connector_sync", operation: "connector_sync" } as const;
  let list = [ev({}), ev({})];
  for (let i = 0; i < 200; i++) list = addEvent(addEvent(list, ev({ ...job, phase: "start", status: "running" })), ev(job));
  list = addEvent(list, ev({ ...job, agent: "worker", operation: "telegram_update", phase: "start", status: "running" }));
  expect(list.map((e) => `${e.operation} ${e.status}`)).toEqual(["telegram_update running", "connector_sync success", "search success", "search success"]);
  for (let i = 0; i < 200; i++) list = addEvent(list, ev({}));
  expect(list.length).toBe(100);
});

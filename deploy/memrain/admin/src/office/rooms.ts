export type RoomId =
  | "reception"
  | "archive"
  | "writing"
  | "mailroom"
  | "library"
  | "night_shift"
  | "waiting_board"
  | "post_office"
  | "assistant_desk"
  | "back_office"
  | "break_room";

// Where a job's figure works. A task without a room here goes to the back office; its name
// comes from the list the rest of the panel uses, so a new task needs no change in Office.
const JOB_ROOM: Record<string, RoomId> = {
  connector_sync: "mailroom",
  cycle: "night_shift",
  loops_sweep: "waiting_board",
  loops_reply_judge: "waiting_board",
  loops_extract: "waiting_board",
  notifications: "post_office",
  digest: "post_office",
  digest_advice: "post_office",
  assistant: "assistant_desk",
  worker: "library",
  dedupe_auto: "library",
  folder_sync: "library",
  published_works: "library",
};

/** `writes` is the server's own word on whether the tool changes memory. */
export function roomFor(e: { kind: "tool" | "job"; agent: string; operation: string; writes?: boolean }): RoomId {
  if (e.kind === "job") return JOB_ROOM[e.agent] ?? "back_office";
  return e.writes ? "writing" : "archive";
}

// What an app is doing, by where it is; a task is described by its name.
export const ROOM_PHRASE: Partial<Record<RoomId, string>> = {
  reception: "arriving at reception",
  archive: "searching memory",
  writing: "writing to memory",
  break_room: "idle",
};

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import type { FeedEvent, OfficeSnapshot } from "../admin/src/admin-types.ts";
import {
  STALE_JOB_MS,
  applyEvent,
  applySnapshot,
  describe as describeCharacter,
  drawn,
  initialState,
  labelFor,
  lineFor,
  namesFromSnapshot,
  tick,
  type Character,
  type OfficeState,
  variantFor,
} from "../admin/src/office/model.ts";
import { emptyAmbient, facingProp, planAmbient, targetFor } from "../admin/src/office/ambient.ts";
import { ROOM_PHRASE, roomFor, type RoomId } from "../admin/src/office/rooms.ts";
import { AMBIENT_SPOTS, CHAT_SPOTS, OFFICE_MAP, PROPS, WALL_DECOR, roomAt, seatFor, spotFor } from "../admin/src/office/map.ts";
import { MAX_STEP_MS, stepCharacter, type Pose } from "../admin/src/office/motion.ts";
import { findPath } from "../admin/src/office/path.ts";
import { facingToYaw, tileToWorld } from "../admin/src/office/world.ts";
import { spreadLabels, type LabelBox } from "../admin/src/office/labels.ts";
import { animPose, clipFor, clipsForPose, nextClips, syncCharacters, type ClipName } from "../admin/src/office/anim.ts";
import { buildPlacements, buildSeats, floorBoxes } from "../admin/src/office/layout3d.ts";
import { buildWhiteboard } from "../admin/src/office/whiteboard3d.ts";
import { listDaemons } from "../src/core/daemons/registry.ts";
import { parseHash } from "../admin/src/lib/route.ts";
import { assignSeats, freeSeat, type Seat } from "../admin/src/office/seats.ts";
import { CHARACTER_CLIPS, CHARACTER_FILES, MODEL_FILES, PROCEDURAL_MODELS, SIDE_FILES, sideFileOf, type ModelId } from "../admin/src/office/asset-names.ts";
import { modelsOverBudget, staticClosure, threeInStaticClosure, type Manifest } from "../admin/scripts/check-office-chunks.ts";

const NOW = 1_000_000;
const ASSET_DIR = join(import.meta.dir, "../admin/src/assets/office3d");
const empty: OfficeState = { characters: new Map(), recent: [] };
const none = new Map<string, string>();
const W = (name: string) => `worker:${name}`;
const C = (id: string) => `client:${id}`;

function ev(p: Partial<FeedEvent> & { agent: string }): FeedEvent {
  return { operation: "search", latency_ms: 1, status: "success", timestamp: "", ...p };
}

describe("roomFor", () => {
  it("routes tools and jobs", () => {
    expect(roomFor({ kind: "tool", agent: "x", operation: "search" })).toBe("archive");
    expect(roomFor({ kind: "tool", agent: "x", operation: "page_put", writes: true })).toBe("writing");
    expect(roomFor({ kind: "job", agent: "connector_sync", operation: "other" })).toBe("mailroom");
    expect(roomFor({ kind: "job", agent: "brand_new_daemon", operation: "other" })).toBe("back_office");
  });
});

describe("applyEvent", () => {
  it("does not mutate its input", () => {
    const st = applyEvent(empty, ev({ agent: "a" }), NOW, none);
    const before = structuredClone(st);
    applyEvent(st, ev({ agent: "a", operation: "page_put" }), NOW + 1, none);
    expect(st).toEqual(before);
  });

  it("ignores admin-panel", () => {
    expect(applyEvent(empty, ev({ agent: "admin-panel" }), NOW, none).characters.size).toBe(0);
  });

  it("keeps one character and a capped feed for many events", () => {
    let st = empty;
    for (let i = 0; i < 1000; i++) st = applyEvent(st, ev({ agent: "a" }), NOW + i, none);
    expect(st.characters.size).toBe(1);
    expect(st.recent.length).toBeLessThanOrEqual(20);
  });

  it("labels an unknown app generically, never by its id", () => {
    const st = applyEvent(empty, ev({ agent: "abcdef123456" }), NOW, none);
    const c = st.characters.get(C("abcdef123456"))!;
    expect(c.label).toBe("New app");
    expect(describeCharacter(c)).not.toContain("abcdef");
    expect(st.recent[0]!.text).not.toContain("abcdef");
  });

  it("records the error window on a failed job end", () => {
    const st = applyEvent(empty, ev({ agent: "cycle", kind: "job", phase: "end", status: "error" }), NOW, none);
    expect(st.characters.get(W("cycle"))?.errorUntil).toBe(NOW + 3000);
  });

  it("restarts startedAt on a repeated job start", () => {
    let st = applyEvent(empty, ev({ agent: "cycle", kind: "job", phase: "start", status: "running" }), NOW, none);
    st = applyEvent(st, ev({ agent: "cycle", kind: "job", phase: "start", status: "running" }), NOW + 5, none);
    expect(st.characters.size).toBe(1);
    expect(st.characters.get(W("cycle"))?.startedAt).toBe(NOW + 5);
  });
});

describe("tick", () => {
  it("keeps a long job busy and drops it past the stale cap", () => {
    const st = applyEvent(empty, ev({ agent: "cycle", kind: "job", phase: "start", status: "running" }), NOW, none);
    expect(tick(st, NOW + 61_000).characters.get(W("cycle"))?.room).toBe("night_shift");
    expect(tick(st, NOW + STALE_JOB_MS + 1).characters.get(W("cycle"))?.room).toBe("break_room");
  });

  it("prunes a client idle in the break room for over 24h", () => {
    let st = applyEvent(empty, ev({ agent: "a" }), NOW, none);
    st = tick(st, NOW + 5_000);
    expect(st.characters.get(C("a"))?.room).toBe("break_room");
    expect(tick(st, NOW + 25 * 3600_000).characters.has(C("a"))).toBe(false);
  });

  it("holds a tool visit for 4s", () => {
    const st = applyEvent(empty, ev({ agent: "a" }), NOW, none);
    expect(tick(st, NOW + 3_999).characters.get(C("a"))?.room).toBe("archive");
    expect(tick(st, NOW + 4_001).characters.get(C("a"))?.room).toBe("break_room");
  });
});

describe("initialState", () => {
  const snap: OfficeSnapshot = {
    workers: [
      { name: "cycle", enabled: true, running: true },
      { name: "worker", enabled: false, running: false },
    ],
    clients: [
      { id: "c1", display_name: "Claude Code", last_seen: new Date(NOW - 3600_000).toISOString() },
      { id: "c2", display_name: "Old", last_seen: new Date(NOW - 48 * 3600_000).toISOString() },
      { id: "c3", display_name: "Never", last_seen: null },
    ],
  };

  it("seeds workers and recent clients only", () => {
    const st = initialState(snap, NOW);
    expect([...st.characters.keys()].sort()).toEqual([C("c1"), W("cycle"), W("worker")]);
    expect(st.characters.get(W("cycle"))?.room).toBe("night_shift");
    expect(st.characters.get(W("cycle"))?.busyUntil).toBe(Infinity);
    expect(st.characters.get(W("worker"))?.room).toBe("break_room");
    expect(st.characters.get(W("worker"))?.enabled).toBe(false);
  });

  it("describes characters from labels and rooms", () => {
    const names = namesFromSnapshot(snap);
    expect(names.get(C("c1"))).toBe("Claude Code");
    const st = applyEvent(initialState(snap, NOW), ev({ agent: "c1" }), NOW, names);
    expect(describeCharacter(st.characters.get(C("c1"))!)).toBe("Claude Code is searching memory");
    expect(describeCharacter(initialState(snap, NOW).characters.get(W("worker"))!)).toBe("Background worker is idle");
  });
});

describe("event rules", () => {
  it("marks a failed tool call", () => {
    const st = applyEvent(empty, ev({ agent: "a", status: "error" }), NOW, none);
    expect(st.characters.get(C("a"))?.errorUntil).toBe(NOW + 3000);
  });

  it("sends a tool call from an app named like a worker to the app, not the worker", () => {
    const st = applyEvent(empty, ev({ agent: "cycle", kind: "job", phase: "start", status: "running" }), NOW, none);
    const after = applyEvent(st, ev({ agent: "cycle" }), NOW + 10, none);
    expect(after.characters.get(W("cycle"))).toEqual(st.characters.get(W("cycle")));
    expect(after.characters.get(C("cycle"))).toMatchObject({ kind: "client", room: "archive", label: "New app" });
  });

  it("calls a tool a write when the server says so", () => {
    const names = new Map([[C("a"), "Laptop"]]);
    const st = applyEvent(empty, ev({ agent: "a", operation: "loops_update", writes: true }), NOW, names);
    expect(describeCharacter(st.characters.get(C("a"))!)).toBe("Laptop is writing to memory");
    expect(roomFor({ kind: "tool", agent: "x", operation: "loops_update" })).toBe("archive");
  });
});

describe("applySnapshot", () => {
  const snap = (workers: OfficeSnapshot["workers"], clients: OfficeSnapshot["clients"] = []): OfficeSnapshot => ({
    workers,
    clients,
  });

  it("refreshes a running worker and updates enabled", () => {
    const st = initialState(snap([{ name: "cycle", enabled: true, running: true }]), NOW);
    const out = applySnapshot(st, snap([{ name: "cycle", enabled: false, running: true }]), NOW + 119_000, NOW + 120_000);
    const c = out.characters.get(W("cycle"))!;
    expect(c.startedAt).toBe(NOW + 120_000);
    expect(c.busyUntil).toBe(Infinity);
    expect(c.enabled).toBe(false);
  });

  it("ends a job whose end was lost", () => {
    const st = initialState(snap([{ name: "cycle", enabled: true, running: true }]), NOW);
    const out = applySnapshot(st, snap([{ name: "cycle", enabled: true, running: false }]), NOW + 1000, NOW + 2000);
    expect(out.characters.get(W("cycle"))?.busyUntil).toBe(NOW + 2000);
    expect(tick(out, NOW + 2000).characters.get(W("cycle"))?.room).toBe("break_room");
  });

  it("ignores a running snapshot requested before a job ended", () => {
    const run = ev({ agent: "cycle", kind: "job", phase: "start", status: "running" });
    let st = applyEvent(empty, run, NOW, none);
    st = applyEvent(st, { ...run, phase: "end", status: "success" }, NOW + 2000, none);
    const out = applySnapshot(st, snap([{ name: "cycle", enabled: true, running: true }]), NOW + 1000, NOW + 3000);
    expect(out.characters.get(W("cycle"))?.busyUntil).toBe(NOW + 5000);
    expect(tick(out, NOW + 5000).characters.get(W("cycle"))?.room).toBe("break_room");
  });

  it("leaves a start that arrived after the query", () => {
    const st = applyEvent(empty, ev({ agent: "cycle", kind: "job", phase: "start", status: "running" }), NOW + 500, none);
    const out = applySnapshot(st, snap([{ name: "cycle", enabled: true, running: false }]), NOW, NOW + 1000);
    expect(out.characters.get(W("cycle"))?.busyUntil).toBe(Infinity);
  });

  it("adds new workers and recent clients, and refreshes labels", () => {
    const st = initialState(
      snap([], [{ id: "c1", display_name: "Old", last_seen: new Date(NOW).toISOString() }]),
      NOW,
    );
    const out = applySnapshot(
      st,
      snap(
        [{ name: "notifications", enabled: true, running: false }],
        [
          { id: "c1", display_name: "New", last_seen: null },
          { id: "c9", display_name: "Fresh", last_seen: new Date(NOW - 60_000).toISOString() },
          { id: "c8", display_name: "Stale", last_seen: new Date(NOW - 25 * 3600_000).toISOString() },
          { id: "c7", display_name: "Never", last_seen: null },
        ],
      ),
      NOW,
      NOW,
    );
    expect(out.characters.has(W("notifications"))).toBe(true);
    expect(out.characters.get(C("c1"))?.label).toBe("New");
    const fresh = out.characters.get(C("c9"))!;
    expect(fresh).toMatchObject({ kind: "client", label: "Fresh", room: "break_room", busyUntil: 0 });
    expect(out.characters.has(C("c8"))).toBe(false);
    expect(out.characters.has(C("c7"))).toBe(false);
  });

  it("names an app that first showed up through a live event", () => {
    const st = applyEvent(empty, ev({ agent: "c5" }), NOW, none);
    const out = applySnapshot(st, snap([], [{ id: "c5", display_name: "Desk app", last_seen: new Date(NOW).toISOString() }]), NOW, NOW);
    expect(out.characters.get(C("c5"))?.label).toBe("Desk app");
  });
});

describe("an office with many apps", () => {
  const seen = new Date(NOW).toISOString();
  const client = (id: string, display_name: string) => ({ id, display_name, last_seen: seen });

  it("tells two apps of one name apart, in the figure and in a later event", () => {
    const s: OfficeSnapshot = { workers: [], clients: [client("aaaa-1", "Claude"), client("bbbb-2", "Claude")] };
    const st = initialState(s, NOW);
    const labels = [...st.characters.values()].map((c) => c.label);
    expect(new Set(labels).size).toBe(2);
    for (const l of labels) expect(l).toStartWith("Claude (id ");
    const again = applySnapshot(st, s, NOW, NOW);
    expect([...again.characters.values()].map((c) => c.label)).toEqual(labels);
    expect(namesFromSnapshot(s).get(C("bbbb-2"))).toBe(labels[1]!);
  });

  it("draws 24 figures, the busy ones first, and keeps everyone in the state", () => {
    const s: OfficeSnapshot = { workers: [], clients: Array.from({ length: 200 }, (_, i) => ({ ...client(`c${i}`, `App ${i}`), last_seen: new Date(NOW - i * 1000).toISOString() })) };
    const quiet = initialState(s, NOW);
    expect([...drawn(quiet).characters.keys()]).toEqual(Array.from({ length: 24 }, (_, i) => C(`c${i}`)));
    const st = applyEvent(quiet, ev({ agent: "c199" }), NOW, namesFromSnapshot(s));
    expect(st.characters.size).toBe(200);
    expect(drawn(st).characters.size).toBe(24);
    expect(drawn(st).characters.has(C("c199"))).toBe(true);
    const small = initialState({ workers: [], clients: s.clients.slice(0, 24) }, NOW);
    expect(drawn(small)).toBe(small);
  });
});

describe("findPath", () => {
  const W = 5;
  const H = 5;
  // Wall column at x=2, open only at the bottom row.
  const detour = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && !(x === 2 && y < 4);

  it("walks around a wall column", () => {
    const path = findPath({ x: 0, y: 0 }, { x: 4, y: 0 }, detour, W, H);
    expect(path).toHaveLength(12);
    expect(path.at(-1)).toEqual({ x: 4, y: 0 });
    expect(path[0]).not.toEqual({ x: 0, y: 0 });
    let prev = { x: 0, y: 0 };
    for (const step of path) {
      expect(Math.abs(step.x - prev.x) + Math.abs(step.y - prev.y)).toBe(1);
      expect(detour(step.x, step.y)).toBe(true);
      prev = step;
    }
  });

  it("returns [] when the target is walled off", () => {
    const sealed = (x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && x !== 2;
    expect(findPath({ x: 0, y: 0 }, { x: 4, y: 0 }, sealed, W, H)).toEqual([]);
  });

  it("returns [] for a target that is not walkable", () => {
    expect(findPath({ x: 0, y: 0 }, { x: 2, y: 0 }, detour, W, H)).toEqual([]);
  });
});

describe("OFFICE_MAP", () => {
  const rooms = Object.keys(OFFICE_MAP.seats) as RoomId[];

  it("has a room for every RoomId with enough seats", () => {
    expect([...rooms].sort()).toEqual(
      ([
        "archive", "assistant_desk", "back_office", "break_room", "library", "mailroom",
        "night_shift", "post_office", "reception", "waiting_board", "writing",
      ] satisfies RoomId[]).sort(),
    );
    for (const r of rooms) expect(OFFICE_MAP.seats[r].length).toBeGreaterThanOrEqual(4);
    expect(OFFICE_MAP.seats.break_room.length).toBeGreaterThanOrEqual(8);
  });

  it("puts every seat on a walkable tile reachable from the break room", () => {
    const home = OFFICE_MAP.seats.break_room[0]!;
    for (const r of rooms) {
      for (const seat of OFFICE_MAP.seats[r]) {
        expect(OFFICE_MAP.walkable(seat.x, seat.y)).toBe(true);
        if (seat.x === home.x && seat.y === home.y) continue;
        const path = findPath(home, seat, OFFICE_MAP.walkable, OFFICE_MAP.width, OFFICE_MAP.height);
        expect(path.length).toBeGreaterThan(0);
      }
    }
  });

  it("never shares a seat between rooms or within one", () => {
    const seen = new Set<string>();
    for (const r of rooms) {
      for (const s of OFFICE_MAP.seats[r]) {
        const key = `${s.x},${s.y}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
    }
  });

  it("seatFor wraps the index", () => {
    const n = OFFICE_MAP.seats.archive.length;
    expect(seatFor("archive", 0)).toEqual(OFFICE_MAP.seats.archive[0]!);
    expect(seatFor("archive", n + 1)).toEqual(OFFICE_MAP.seats.archive[1]!);
  });
});

describe("stepCharacter", () => {
  const start = OFFICE_MAP.seats.break_room[0]!;
  const target = OFFICE_MAP.seats.archive[0]!;
  const pose: Pose = { x: start.x, y: start.y, path: [], facing: "down", frame: 0 };

  it("jumps straight to the target under reduced motion", () => {
    const next = stepCharacter(pose, target, 16, { reducedMotion: true });
    expect({ x: next.x, y: next.y }).toEqual(target);
    expect(next.path).toEqual([]);
  });

  it("moves at most 3 tiles per second and does not mutate the pose", () => {
    const before = structuredClone(pose);
    const next = stepCharacter(pose, target, 1000, { reducedMotion: false });
    expect(pose).toEqual(before);
    const moved = Math.abs(next.x - start.x) + Math.abs(next.y - start.y);
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThanOrEqual(3 + 1e-9);
  });

  it("arrives after enough small steps", () => {
    let p = pose;
    for (let i = 0; i < 2000 && (p.x !== target.x || p.y !== target.y); i++) {
      p = stepCharacter(p, target, 50, { reducedMotion: false });
      expect(OFFICE_MAP.walkable(Math.round(p.x), Math.round(p.y))).toBe(true);
    }
    expect({ x: p.x, y: p.y }).toEqual(target);
    expect(p.path).toEqual([]);
  });
});

describe("stepCharacter limits", () => {
  const start = OFFICE_MAP.seats.break_room[0]!;
  const pose: Pose = { x: start.x, y: start.y, path: [], facing: "down", frame: 0 };
  const desk = PROPS.find((p) => p.solid)!;

  it("stays put when the target is a wall or a desk", () => {
    expect(stepCharacter(pose, { x: 0, y: 0 }, 100, { reducedMotion: false })).toEqual(pose);
    expect(stepCharacter(pose, { x: desk.x, y: desk.y }, 100, { reducedMotion: false })).toEqual(pose);
  });

  it("does not jump onto a wall or a desk under reduced motion", () => {
    expect(stepCharacter(pose, { x: 0, y: 0 }, 16, { reducedMotion: true })).toEqual(pose);
    expect(stepCharacter(pose, { x: desk.x, y: desk.y }, 16, { reducedMotion: true })).toEqual(pose);
  });

  it("caps one step so a long pause does not skip the walk", () => {
    const target = OFFICE_MAP.seats.archive[0]!;
    const next = stepCharacter(pose, target, 60_000, { reducedMotion: false });
    const moved = Math.abs(next.x - start.x) + Math.abs(next.y - start.y);
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThanOrEqual((3 * MAX_STEP_MS) / 1000 + 1e-9);
    expect(MAX_STEP_MS).toBe(250);
  });
});

describe("office route", () => {
  it("opens the Office page from its hash", () => {
    expect(parseHash("#office").name).toBe("office");
  });
});

describe("assignSeats", () => {
  const person = (id: string, room: RoomId) => ({ id, room });

  it("keeps a seat while the character stays in the room", () => {
    const a = assignSeats(new Map(), [person("a", "archive"), person("b", "archive")]);
    const b = assignSeats(a, [person("b", "archive")]);
    expect(b.get("b")).toEqual(a.get("b"));
  });

  it("reuses a freed seat instead of stacking a newcomer on someone", () => {
    let seats: Map<string, Seat> = new Map();
    const n = OFFICE_MAP.seats.archive.length;
    const ids = Array.from({ length: n }, (_, i) => `p${i}`);
    seats = assignSeats(seats, ids.map((id) => person(id, "archive")));
    // p1 walks off to write, then a newcomer arrives in the archive.
    const moved = ids.map((id) => person(id, id === "p1" ? "writing" : "archive"));
    seats = assignSeats(seats, [...moved, person("new", "archive")]);
    expect(seats.get("new")).toEqual({ room: "archive", index: 1 });
    const spots = [...seats.values()].filter((s) => s.room === "archive").map((s) => seatFor("archive", s.index));
    expect(new Set(spots.map((t) => `${t.x},${t.y}`)).size).toBe(spots.length);
  });

  it("forgets characters that left the office", () => {
    const a = assignSeats(new Map(), [person("a", "archive"), person("b", "library")]);
    const b = assignSeats(a, [person("b", "library")]);
    expect([...b.keys()]).toEqual(["b"]);
  });

  it("finds the lowest free seat in a room", () => {
    const seats = assignSeats(new Map(), [person("a", "reception"), person("b", "reception")]);
    expect(freeSeat(seats, "reception")).toBe(2);
    expect(freeSeat(assignSeats(seats, [person("b", "reception")]), "reception")).toBe(0);
  });
});

describe("spotFor", () => {
  const floorIn = (room: RoomId) => {
    let n = 0;
    for (let y = 0; y < OFFICE_MAP.height; y++) {
      for (let x = 0; x < OFFICE_MAP.width; x++) if (OFFICE_MAP.walkable(x, y) && roomAt(x, y)?.id === room) n++;
    }
    return n;
  };

  it("uses the room's seats first", () => {
    OFFICE_MAP.seats.archive.forEach((seat, i) => expect(spotFor("archive", i)).toEqual(seat));
  });

  it("stands a 7th archive visitor on a free floor tile inside the archive", () => {
    const seats = OFFICE_MAP.seats.archive.length;
    const extra = spotFor("archive", seats);
    expect(OFFICE_MAP.walkable(extra.x, extra.y)).toBe(true);
    expect(roomAt(extra.x, extra.y)?.id).toBe("archive");
    expect(OFFICE_MAP.seats.archive.some((t) => t.x === extra.x && t.y === extra.y)).toBe(false);
  });

  it("gives every floor tile of a room before it wraps", () => {
    const rooms = Object.keys(OFFICE_MAP.seats) as RoomId[];
    for (const room of rooms) {
      const n = floorIn(room);
      const spots = Array.from({ length: n }, (_, i) => spotFor(room, i));
      for (const t of spots) {
        expect(OFFICE_MAP.walkable(t.x, t.y)).toBe(true);
        expect(roomAt(t.x, t.y)?.id).toBe(room);
      }
      expect(new Set(spots.map((t) => `${t.x},${t.y}`)).size).toBe(n);
      expect(spotFor(room, n)).toEqual(spotFor(room, 0));
    }
  });
});

describe("clients and workers with the same name", () => {
  const recent = new Date(NOW - 60_000).toISOString();
  const snap: OfficeSnapshot = {
    workers: [
      { name: "worker", enabled: true, running: false },
      { name: "cycle", enabled: true, running: false },
    ],
    clients: [
      { id: "worker", display_name: "worker", last_seen: recent },
      { id: "cycle", display_name: "cycle", last_seen: recent },
    ],
  };

  it("keeps a PAT named worker and the background worker as two figures", () => {
    const st = initialState(snap, NOW);
    expect(st.characters.get(W("worker"))).toMatchObject({ kind: "worker", label: "Background worker", agent: "worker" });
    expect(st.characters.get(C("worker"))).toMatchObject({ kind: "client", label: "worker", agent: "worker" });
    const names = namesFromSnapshot(snap);
    expect(names.get(W("worker"))).toBe("Background worker");
    expect(names.get(C("worker"))).toBe("worker");
  });

  it("moves each one only on its own events", () => {
    const names = namesFromSnapshot(snap);
    let st = applyEvent(initialState(snap, NOW), ev({ agent: "worker" }), NOW, names);
    expect(st.characters.get(C("worker"))?.room).toBe("archive");
    expect(st.characters.get(W("worker"))?.room).toBe("break_room");
    st = applyEvent(st, ev({ agent: "worker", kind: "job", phase: "start", status: "running" }), NOW + 1, names);
    expect(st.characters.get(W("worker"))?.room).toBe("library");
    expect(st.characters.get(C("worker"))?.room).toBe("archive");
  });

  it("moves the app when a PAT named cycle calls a tool, not the regular upkeep", () => {
    const names = namesFromSnapshot(snap);
    const before = initialState(snap, NOW);
    const st = applyEvent(before, ev({ agent: "cycle", operation: "page_put", writes: true }), NOW, names);
    expect(st.characters.get(C("cycle"))).toMatchObject({ room: "writing", label: "cycle" });
    expect(st.characters.get(W("cycle"))).toEqual(before.characters.get(W("cycle")));
    expect(st.characters.get(W("cycle"))?.label).toBe("Regular upkeep");
  });

  it("never gives an unnamed app a worker's label", () => {
    const st = applyEvent(empty, ev({ agent: "cycle" }), NOW, none);
    expect(st.characters.get(C("cycle"))?.label).toBe("New app");
  });
});

describe("overlapping jobs of one worker", () => {
  const start = ev({ agent: "worker", kind: "job", phase: "start", status: "running", operation: "page_mirror" });
  const end = { ...start, phase: "end" as const, status: "success" };

  it("stays busy while another job still runs", () => {
    let st = applyEvent(empty, start, NOW, none);
    st = applyEvent(st, start, NOW + 10, none);
    st = applyEvent(st, end, NOW + 20, none);
    const later = tick(st, NOW + 60_000);
    expect(later.characters.get(W("worker"))?.room).toBe("library");
  });

  it("goes idle after the hold once the last job ends", () => {
    let st = applyEvent(empty, start, NOW, none);
    st = applyEvent(st, start, NOW + 10, none);
    st = applyEvent(st, end, NOW + 20, none);
    st = applyEvent(st, end, NOW + 30, none);
    expect(tick(st, NOW + 30 + 2_999).characters.get(W("worker"))?.room).toBe("library");
    expect(tick(st, NOW + 30 + 3_001).characters.get(W("worker"))?.room).toBe("break_room");
  });

  it("shows a failed end even while another job runs", () => {
    let st = applyEvent(empty, start, NOW, none);
    st = applyEvent(st, start, NOW + 10, none);
    st = applyEvent(st, { ...end, status: "error" }, NOW + 20, none);
    const w = st.characters.get(W("worker"))!;
    expect(w.errorUntil).toBe(NOW + 20 + 3000);
    expect(tick(st, NOW + 60_000).characters.get(W("worker"))?.room).toBe("library");
  });

  it("forgets a stuck count when a later snapshot finds nothing running", () => {
    let st = applyEvent(empty, start, NOW, none);
    st = applyEvent(st, start, NOW + 10, none);
    st = applySnapshot(st, { workers: [{ name: "worker", enabled: true, running: false }], clients: [] }, NOW + 1000, NOW + 2000);
    expect(st.characters.get(W("worker"))?.inFlight).toBe(0);
    st = tick(st, NOW + 2000);
    st = applyEvent(st, start, NOW + 3000, none);
    st = applyEvent(st, end, NOW + 4000, none);
    expect(tick(st, NOW + 4000 + 3_001).characters.get(W("worker"))?.room).toBe("break_room");
  });

  it("forgets a stuck count at the stale cap", () => {
    let st = applyEvent(empty, start, NOW, none);
    st = applyEvent(st, start, NOW + 10, none);
    const at = NOW + 10 + STALE_JOB_MS + 1;
    st = tick(st, at);
    expect(st.characters.get(W("worker"))).toMatchObject({ room: "break_room", inFlight: 0 });
    st = applyEvent(st, start, at + 1000, none);
    st = applyEvent(st, end, at + 2000, none);
    expect(tick(st, at + 2000 + 3_001).characters.get(W("worker"))?.room).toBe("break_room");
  });
});

describe("lineFor", () => {
  const snap: OfficeSnapshot = {
    workers: [{ name: "cycle", enabled: false, running: false }],
    clients: [{ id: "c1", display_name: "Laptop", last_seen: new Date(NOW).toISOString() }],
  };

  it("says an idle switched-off worker is off", () => {
    expect(lineFor(initialState(snap, NOW).characters.get(W("cycle"))!)).toBe("Regular upkeep is off");
  });

  it("says what a switched-off worker is doing while it still works", () => {
    const st = applyEvent(initialState(snap, NOW), ev({ agent: "cycle", kind: "job", phase: "start", status: "running", operation: "cycle" }), NOW, none);
    expect(lineFor(st.characters.get(W("cycle"))!)).toBe("Regular upkeep is running");
  });

  it("describes apps and running workers as usual", () => {
    expect(lineFor(initialState(snap, NOW).characters.get(C("c1"))!)).toBe("Laptop is idle");
  });
});

describe("figure labels", () => {
  const snap: OfficeSnapshot = {
    workers: [{ name: "worker", enabled: true, running: true }, { name: "cycle", enabled: false, running: false }],
    clients: [{ id: "c1", display_name: "Laptop", last_seen: new Date(NOW).toISOString() }],
  };

  it("adds the room's phrase while a figure is busy", () => {
    const st = applyEvent(initialState(snap, NOW), ev({ agent: "c1", kind: "tool", operation: "search" }), NOW, namesFromSnapshot(snap));
    expect(labelFor(st.characters.get(C("c1"))!)).toBe(`Laptop · ${ROOM_PHRASE.archive}`);
    expect(labelFor(st.characters.get(W("worker"))!)).toBe("Background worker · running");
  });

  it("shows only the name while a figure is idle or off", () => {
    const st = initialState(snap, NOW);
    expect(labelFor(st.characters.get(C("c1"))!)).toBe("Laptop");
    expect(labelFor(st.characters.get(W("cycle"))!)).toBe("Regular upkeep");
  });

  it("gives every place an app goes to, but the break room, its phrase", () => {
    const base = initialState(snap, NOW).characters.get(C("c1"))!;
    for (const room of Object.keys(ROOM_PHRASE) as RoomId[]) {
      const want = room === "break_room" ? "Laptop" : `Laptop · ${ROOM_PHRASE[room]}`;
      expect(labelFor({ ...base, room })).toBe(want);
    }
  });
});

describe("honest names", () => {
  it("gives every registered background task its own name", () => {
    const names = listDaemons().map((d) => {
      const c = initialState({ workers: [{ name: d.name, enabled: true, running: true }], clients: [] }, NOW).characters.get(W(d.name))!;
      expect(c.label).not.toBe("Background worker");
      expect(describeCharacter(c)).toBe(`${c.label} is running`);
      return c.label;
    });
    expect(names.length).toBeGreaterThan(10);
    expect(new Set(names).size).toBe(names.length);
  });

  it("says what another job does, and nothing invented when its kind is unknown", () => {
    const job = ev({ agent: "worker", kind: "job", phase: "start", status: "running", operation: "telegram_update" });
    const st = applyEvent(empty, job, NOW, none);
    expect(st.recent[0]!.text).toBe("Background worker: Answer a Telegram message");
    expect(labelFor(st.characters.get(W("worker"))!)).toBe("Background worker · Answer a Telegram message");
    const other = applyEvent(empty, { ...job, operation: "other" }, NOW, none);
    expect(other.recent[0]!.text).toBe("Background worker is running");
  });
});

describe("unknown workers", () => {
  const snap: OfficeSnapshot = { workers: [{ name: "nightly_reindex_v2", enabled: true, running: true }], clients: [] };

  it("never shows a snapshot worker's raw name", () => {
    const c = initialState(snap, NOW).characters.get(W("nightly_reindex_v2"))!;
    expect(c.label).toBe("Background worker");
    expect(labelFor(c)).toBe("Background worker · running");
    expect(namesFromSnapshot(snap).get(W("nightly_reindex_v2"))).toBe("Background worker");
    const later = applySnapshot(initialState({ workers: [], clients: [] }, NOW), snap, NOW, NOW + 1);
    expect(later.characters.get(W("nightly_reindex_v2"))!.label).toBe("Background worker");
  });

  it("never shows an event worker's raw name, with or without the snapshot's names", () => {
    const start = ev({ agent: "nightly_reindex_v2", kind: "job", phase: "start", status: "running", operation: "reindex" });
    for (const names of [none, namesFromSnapshot(snap)]) {
      const st = applyEvent(empty, start, NOW, names);
      const c = st.characters.get(W("nightly_reindex_v2"))!;
      expect(c.label).toBe("Background worker");
      expect(st.recent[0]!.text).not.toContain("nightly_reindex_v2");
    }
  });

  it("keeps the friendly names of known workers", () => {
    const st = applyEvent(empty, ev({ agent: "worker", kind: "job", phase: "start", status: "running", operation: "embed" }), NOW, none);
    expect(st.characters.get(W("worker"))!.label).toBe("Background worker");
  });
});

describe("spreadLabels", () => {
  const STAGE = 1000;
  const box = (id: string, x: number, y: number, keep = false): LabelBox => ({ id, x, y, w: 60, h: 16, keep });
  type Spot = { x: number; lift: number } | null | undefined;
  const overlaps = (a: LabelBox, pa: Spot, b: LabelBox, pb: Spot) =>
    !!pa && !!pb && Math.abs(pa.x - pb.x) < (a.w + b.w) / 2
    && a.y - pa.lift - a.h < b.y - pb.lift && b.y - pb.lift - b.h < a.y - pa.lift;

  it("leaves labels that do not touch where they are", () => {
    const spots = spreadLabels([box("a", 50, 100), box("b", 200, 100), box("c", 50, 300)], 40, STAGE);
    expect(Object.fromEntries(spots)).toEqual({ a: { x: 50, lift: 0 }, b: { x: 200, lift: 0 }, c: { x: 50, lift: 0 } });
  });

  it("stacks a label behind above the one in front", () => {
    const front = box("front", 100, 120);
    const back = box("back", 110, 110);
    const spots = spreadLabels([back, front], 40, STAGE);
    expect(spots.get("front")).toEqual({ x: 100, lift: 0 });
    expect(spots.get("back")!.lift).toBeGreaterThan(0);
    expect(overlaps(front, spots.get("front"), back, spots.get("back"))).toBe(false);
  });

  it("gives a busy label its own spot before any idle one", () => {
    const idle = box("idle", 100, 130);
    const busy = box("busy", 100, 120, true);
    const spots = spreadLabels([idle, busy], 40, STAGE);
    expect(spots.get("busy")).toEqual({ x: 100, lift: 0 });
    expect(overlaps(busy, spots.get("busy"), idle, spots.get("idle"))).toBe(false);
  });

  it("hides idle labels in a crowd but never a busy one", () => {
    const crowd = [0, 1, 2, 3, 4, 5].map((i) => box(`idle${i}`, 100, 200 + i));
    const spots = spreadLabels([...crowd, box("busy", 100, 150, true), box("busy2", 100, 150, true)], 40, STAGE);
    expect(spots.get("busy")).not.toBeNull();
    expect(spots.get("busy2")).not.toBeNull();
    expect([...spots.values()].filter((p) => p !== null).length).toBeLessThan(8);
    for (const [id, p] of spots) {
      if (!p) continue;
      expect(p.lift).toBeGreaterThanOrEqual(0);
      if (id.startsWith("idle")) expect(p.lift).toBeLessThanOrEqual(40);
    }
  });

  it("never lets two shown labels overlap", () => {
    const boxes = Array.from({ length: 10 }, (_, i) => box(`l${i}`, 100 + (i % 3) * 20, 200 - i * 3, i === 4));
    const spots = spreadLabels(boxes, 200, STAGE);
    for (const a of boxes) {
      for (const b of boxes) if (a !== b) expect(overlaps(a, spots.get(a.id), b, spots.get(b.id))).toBe(false);
    }
  });

  it("keeps busy labels inside the stage top by stepping them sideways", () => {
    const boxes = [box("b1", 300, 20, true), box("b2", 300, 20, true), box("b3", 305, 22, true)];
    const spots = spreadLabels(boxes, 40, STAGE);
    for (const b of boxes) {
      const p = spots.get(b.id)!;
      expect(b.y - p.lift).toBeGreaterThanOrEqual(b.h);
      expect(p.x - b.w / 2).toBeGreaterThanOrEqual(0);
      expect(p.x + b.w / 2).toBeLessThanOrEqual(STAGE);
    }
    for (const a of boxes) {
      for (const b of boxes) if (a !== b) expect(overlaps(a, spots.get(a.id), b, spots.get(b.id))).toBe(false);
    }
  });

  it("pins a busy label inside the stage top when no sideways spot is free", () => {
    const narrow = 60;
    const boxes = [box("b1", 30, 20, true), box("b2", 30, 20, true), box("b3", 30, 24, true)];
    const spots = spreadLabels(boxes, 40, narrow);
    for (const b of boxes) {
      const p = spots.get(b.id)!;
      expect(p).not.toBeNull();
      expect(b.y - p.lift).toBeGreaterThanOrEqual(b.h);
    }
  });

  it("hides an idle label rather than push it above the stage", () => {
    const spots = spreadLabels([box("busy", 100, 20, true), box("idle", 100, 25)], 40, STAGE);
    expect(spots.get("busy")).toEqual({ x: 100, lift: 0 });
    expect(spots.get("idle")).toBeNull();
  });
});

describe("figure looks", () => {
  const ids = [...["worker", "cycle", "connector_sync", "loops_sweep", "notifications", "assistant"].map(W), C("c1"), C("c2"), C("c3")];

  it("keeps one look per id", () => {
    for (const id of ids) expect(variantFor(id)).toBe(variantFor(id));
  });

  it("returns a non-negative whole number", () => {
    for (const id of ids) {
      expect(Number.isInteger(variantFor(id))).toBe(true);
      expect(variantFor(id)).toBeGreaterThanOrEqual(0);
    }
  });

  it("spreads the cast over several of the looks the scene ships", () => {
    expect(new Set(ids.map((id) => variantFor(id) % CHARACTER_FILES.length)).size).toBeGreaterThanOrEqual(4);
  });
});

describe("3D office assets", () => {
  const ids: ModelId[] = ["desk", "chair", "shelf", "cabinet", "plant", "sofa", "coffee_machine", "counter", "whiteboard", "board", "lamp", "rug", "monitor", "character"];

  it("has a model file on disk for every model id, except those built in code", () => {
    for (const id of ids) {
      if (PROCEDURAL_MODELS.includes(id)) continue;
      const file = MODEL_FILES[id as keyof typeof MODEL_FILES];
      expect(file).toMatch(/\.(glb|gltf)$/);
      expect(existsSync(join(ASSET_DIR, file))).toBe(true);
    }
  });

  it("builds the whiteboard in code, with no file for it", () => {
    expect(PROCEDURAL_MODELS).toEqual(["whiteboard"]);
    expect(Object.keys(MODEL_FILES)).not.toContain("whiteboard");
    expect(existsSync(join(ASSET_DIR, "bathroomMirror.glb"))).toBe(false);
  });

  it("gives the whiteboard a real shape: a board on legs with a white face", () => {
    const root = buildWhiteboard();
    // Extent of the parts' boxes; the tilted strokes sit well inside the frame.
    const lo = [Infinity, Infinity, Infinity];
    const hi = [-Infinity, -Infinity, -Infinity];
    for (const c of root.children) {
      const at = [c.position.x, c.position.y, c.position.z];
      const sz = [c.scale.x, c.scale.y, c.scale.z];
      for (let i = 0; i < 3; i++) {
        lo[i] = Math.min(lo[i]!, at[i]! - sz[i]! / 2);
        hi[i] = Math.max(hi[i]!, at[i]! + sz[i]! / 2);
      }
    }
    const size = { x: hi[0]! - lo[0]!, y: hi[1]! - lo[1]!, z: hi[2]! - lo[2]! };
    expect(lo[1]).toBeCloseTo(0, 3);
    expect(root.children.length).toBeGreaterThan(10);
    expect(size.x).toBeGreaterThan(0.25);
    expect(size.y).toBeGreaterThan(0.4);
    expect(size.z).toBeGreaterThan(0.1);
    const widest = root.children.reduce((a, c) => (c.scale.x * c.scale.y > a.scale.x * a.scale.y ? c : a));
    expect(widest.scale.x).toBeGreaterThan(widest.scale.y);
  });

  it("stands the whiteboards on the floor, facing the spots where people use them", () => {
    const placed = buildPlacements(() => ({ x: 0.3, y: 0.435, z: 0.14 }), []).filter((p) => p.kind === "whiteboard");
    expect(placed.length).toBe(WALL_DECOR.filter((p) => p.kind === "whiteboard").length);
    for (const p of placed) {
      expect(p.y).toBe(0);
      const spots = AMBIENT_SPOTS.whiteboard.map((t) => tileToWorld(t));
      const near = spots.reduce((a, b) => (Math.hypot(b.x - p.x, b.z - p.z) < Math.hypot(a.x - p.x, a.z - p.z) ? b : a));
      expect(Math.sin(p.yaw) * (near.x - p.x) + Math.cos(p.yaw) * (near.z - p.z)).toBeGreaterThan(0);
    }
  });

  it("offers at least six distinct people", () => {
    expect(new Set(CHARACTER_FILES).size).toBe(CHARACTER_FILES.length);
    expect(CHARACTER_FILES.length).toBeGreaterThanOrEqual(6);
    for (const file of CHARACTER_FILES) {
      expect(file).toMatch(/\.gltf$/);
      expect(existsSync(join(ASSET_DIR, file))).toBe(true);
    }
  });

  it("imports every file it names with ?url, so the build hashes and serves it", () => {
    const source = readFileSync(join(import.meta.dir, "../admin/src/office/assets3d.ts"), "utf8");
    for (const file of [...Object.values(MODEL_FILES), ...CHARACTER_FILES, ...SIDE_FILES]) {
      expect(source).toContain(`"../assets/office3d/${file}?url"`);
      expect(source).toContain(`["${file}", `);
    }
  });

  it("lists every buffer and texture a person model names as a side file", () => {
    for (const file of CHARACTER_FILES) {
      const gltf = JSON.parse(readFileSync(join(ASSET_DIR, file), "utf8")) as { buffers?: { uri?: string }[]; images?: { uri?: string }[] };
      for (const { uri } of [...(gltf.buffers ?? []), ...(gltf.images ?? [])]) {
        if (uri) expect(SIDE_FILES).toContain(uri);
      }
    }
    for (const file of SIDE_FILES) expect(existsSync(join(ASSET_DIR, file))).toBe(true);
  });

  it("recognises the side files a model asks for and nothing else", () => {
    expect(sideFileOf("/admin/assets/colormap.png")).toBe("colormap.png");
    expect(sideFileOf("/admin/assets/other-Ab12.png")).toBeNull();
    expect(sideFileOf("/admin/assets/desk-Ab12.glb")).toBeNull();
    for (const person of ["male-a", "male-b", "male-d", "female-b", "female-d", "female-f"]) {
      expect(sideFileOf(`/admin/assets/character-${person}.bin`)).toBe(`character-${person}.bin`);
    }
  });
});

describe("office chunk check", () => {
  const office = { file: "assets/Office-1.js", src: "src/pages/Office.tsx", isDynamicEntry: true, imports: ["_three-1.js"] };
  const three = { file: "assets/three-1.js", name: "three" };

  it("lets three load through a dynamic import", () => {
    const manifest: Manifest = {
      "index.html": { file: "assets/index-1.js", isEntry: true, imports: ["_vendor-1.js"], dynamicImports: ["src/pages/Office.tsx"] },
      "_vendor-1.js": { file: "assets/vendor-1.js" },
      "src/pages/Office.tsx": office,
      "_three-1.js": three,
    };
    expect([...staticClosure(manifest, "index.html")].sort()).toEqual(["_vendor-1.js", "index.html"]);
    expect(threeInStaticClosure(manifest, "index.html")).toBe(false);
  });

  it("catches three pulled statically two imports deep", () => {
    const manifest: Manifest = {
      "index.html": { file: "assets/index-1.js", isEntry: true, imports: ["_a-1.js"] },
      "_a-1.js": { file: "assets/a-1.js", imports: ["_b-1.js"] },
      "_b-1.js": { file: "assets/b-1.js", imports: ["_three-1.js"] },
      "_three-1.js": three,
    };
    expect(staticClosure(manifest, "index.html").has("_three-1.js")).toBe(true);
    expect(threeInStaticClosure(manifest, "index.html")).toBe(true);
  });

  it("knows three by its source path as well as its chunk name", () => {
    const manifest: Manifest = {
      "index.html": { file: "assets/index-1.js", isEntry: true, imports: ["node_modules/three/build/three.module.js"] },
      "node_modules/three/build/three.module.js": { file: "assets/three.module-1.js", src: "node_modules/three/build/three.module.js" },
    };
    expect(threeInStaticClosure(manifest, "index.html")).toBe(true);
  });

  it("holds the models to 1,500,000 bytes", () => {
    expect(modelsOverBudget(1_500_000)).toBe(false);
    expect(modelsOverBudget(1_500_001)).toBe(true);
  });
});

describe("3D world mapping", () => {
  const home = OFFICE_MAP.seats.break_room[0]!;
  const reachable = (t: { x: number; y: number }) =>
    OFFICE_MAP.walkable(t.x, t.y) &&
    (findPath(home, t, OFFICE_MAP.walkable, OFFICE_MAP.width, OFFICE_MAP.height).length > 0 ||
      (t.x === home.x && t.y === home.y));

  it("gives every prop a known model kind", () => {
    const known = new Set<string>([...Object.keys(MODEL_FILES), ...PROCEDURAL_MODELS]);
    for (const p of [...PROPS, ...WALL_DECOR]) expect(p.kind === null || known.has(p.kind)).toBe(true);
  });

  it("keeps every ambient spot walkable and reachable", () => {
    for (const tiles of Object.values(AMBIENT_SPOTS)) for (const t of tiles) expect(reachable(t)).toBe(true);
    expect(AMBIENT_SPOTS.sofa.length).toBeGreaterThanOrEqual(4);
    for (const k of ["coffee", "whiteboard", "water_plants"] as const) {
      expect(AMBIENT_SPOTS[k].length).toBeGreaterThanOrEqual(2);
    }
  });

  it("pairs chat spots on adjacent walkable tiles", () => {
    expect(CHAT_SPOTS.length).toBeGreaterThanOrEqual(4);
    for (const [a, b] of CHAT_SPOTS) {
      expect(Math.abs(a.x - b.x) + Math.abs(a.y - b.y)).toBe(1);
      expect(reachable(a)).toBe(true);
      expect(reachable(b)).toBe(true);
    }
  });

  it("puts every ambient spot beside a prop of its own kind", () => {
    const wanted = { coffee: "coffee_machine", whiteboard: "whiteboard", water_plants: "plant", sofa: "sofa" } as const;
    for (const [k, tiles] of Object.entries(AMBIENT_SPOTS) as [keyof typeof wanted, readonly { x: number; y: number }[]][]) {
      for (const t of tiles) {
        const beside = [...PROPS, ...WALL_DECOR].some(
          (p) => p.kind === wanted[k] && Math.abs(p.x - t.x) + Math.abs(p.y - t.y) === 1,
        );
        expect(beside).toBe(true);
      }
    }
  });

  it("leaves the piano without a 3D model", () => {
    const piano = PROPS.filter((p) => p.y === 19 && p.x >= 31);
    expect(piano.length).toBe(2);
    expect(piano.every((p) => p.kind === null)).toBe(true);
  });

  it("keeps ambient and chat tiles off every seat", () => {
    const seats = new Set<string>();
    for (const room of Object.keys(OFFICE_MAP.seats) as RoomId[]) {
      for (let i = 0; i < OFFICE_MAP.seats[room].length; i++) {
        const t = seatFor(room, i);
        seats.add(`${t.x},${t.y}`);
      }
    }
    const tiles = [...Object.values(AMBIENT_SPOTS).flat(), ...CHAT_SPOTS.flat()];
    for (const t of tiles) expect(seats.has(`${t.x},${t.y}`)).toBe(false);
  });

  it("centres the scene on the origin", () => {
    const mid = tileToWorld({ x: OFFICE_MAP.width / 2 - 0.5, y: OFFICE_MAP.height / 2 - 0.5 });
    expect(mid.x).toBeCloseTo(0);
    expect(mid.z).toBeCloseTo(0);
    const c = tileToWorld({ x: 0, y: 0 });
    expect(c.x).toBeCloseTo(-OFFICE_MAP.width / 2 + 0.5);
    expect(c.z).toBeCloseTo(-OFFICE_MAP.height / 2 + 0.5);
  });

  it("turns the four facings into distinct yaws", () => {
    const yaws = (["up", "down", "left", "right"] as const).map(facingToYaw);
    expect(new Set(yaws).size).toBe(4);
  });
});

describe("ambient life", () => {
  const seeded = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const person = (id: string, over: Partial<Character> = {}): Character => ({
    id: `client:${id}`, agent: id, label: id, kind: "client", enabled: true, room: "break_room",
    activity: null, busyUntil: 0, startedAt: null, endedAt: null, errorUntil: 0, arrivedAt: 0, lastSeen: 0, inFlight: 0, ...over,
  });
  const stateOf = (cs: Character[]): OfficeState => ({ characters: new Map(cs.map((c) => [c.id, c])), recent: [] });
  const crowd = (n: number) => Array.from({ length: n }, (_, i) => person(`p${i}`));
  const opts = { reducedMotion: false };

  it("gives activities only to idle, enabled characters in the break room", () => {
    const st = stateOf([
      person("a"),
      person("off", { kind: "worker", id: "worker:off", enabled: false }),
      person("busy", { busyUntil: 99_999, room: "writing" }),
      person("busyhere", { busyUntil: 99_999 }),
    ]);
    const amb = planAmbient(st, emptyAmbient(), 1000, seeded(1), opts);
    expect([...amb.activities.keys()]).toEqual(["client:a"]);
  });

  it("drops an activity the same tick a character turns busy", () => {
    const idle = stateOf(crowd(3));
    const amb = planAmbient(idle, emptyAmbient(), 1000, seeded(2), opts);
    expect(amb.activities.size).toBeGreaterThan(0);
    const id = [...amb.activities.keys()][0]!;
    const c = { ...idle.characters.get(id)!, busyUntil: 5000 };
    const busy = stateOf([...idle.characters.values()].map((x) => (x.id === id ? c : x)));
    expect(planAmbient(busy, amb, 1100, seeded(3), opts).activities.has(id)).toBe(false);
    const t = targetFor(c, amb, { x: 1, y: 1 }, 1100);
    expect(t.pose).toBe("work");
    expect(t.tile).toEqual({ x: 1, y: 1 });
  });

  it("pairs two distinct characters for a chat, facing each other", () => {
    for (let seed = 1; seed < 60; seed++) {
      const amb = planAmbient(stateOf(crowd(6)), emptyAmbient(), 0, seeded(seed), opts);
      for (const [id, a] of amb.activities) {
        if (a.kind !== "chat") continue;
        const b = amb.activities.get(a.partner!)!;
        expect(a.partner).not.toBe(id);
        expect(b.partner).toBe(id);
        expect(b.until).toBe(a.until);
        const opposite = { left: "right", right: "left", up: "down", down: "up" } as const;
        expect(b.facing).toBe(opposite[a.facing!]);
      }
    }
  });

  it("never plans a chat for one idle character", () => {
    for (let seed = 1; seed < 80; seed++) {
      const amb = planAmbient(stateOf(crowd(1)), emptyAmbient(), 0, seeded(seed), opts);
      for (const a of amb.activities.values()) expect(a.kind).not.toBe("chat");
    }
  });

  it("never shares a target tile and never targets a seat", () => {
    const seats = new Set(Object.values(OFFICE_MAP.seats).flat().map((t) => `${t.x},${t.y}`));
    for (let seed = 1; seed < 40; seed++) {
      const amb = planAmbient(stateOf(crowd(12)), emptyAmbient(), 0, seeded(seed), opts);
      const tiles = [...amb.activities.values()].map((a) => `${a.target.x},${a.target.y}`);
      expect(new Set(tiles).size).toBe(tiles.length);
      for (const t of tiles) expect(seats.has(t)).toBe(false);
    }
  });

  it("changes each character's activity at most once per call after a long gap", () => {
    const st = stateOf(crowd(5));
    const first = planAmbient(st, emptyAmbient(), 0, seeded(4), opts);
    const later = planAmbient(st, first, 600_000, seeded(5), opts);
    for (const [id, a] of later.activities) {
      const was = first.activities.get(id);
      expect(a.until).toBeGreaterThan(600_000);
      expect(was === undefined || was.until <= 600_000).toBe(true);
    }
  });

  it("is empty under reduced motion", () => {
    const amb = planAmbient(stateOf(crowd(4)), emptyAmbient(), 0, seeded(6), { reducedMotion: true });
    expect(amb.activities.size).toBe(0);
  });

  it("is deterministic for a seed", () => {
    const a = planAmbient(stateOf(crowd(8)), emptyAmbient(), 0, seeded(7), opts);
    const b = planAmbient(stateOf(crowd(8)), emptyAmbient(), 0, seeded(7), opts);
    expect([...a.activities]).toEqual([...b.activities]);
  });

  it("targetFor sits in the break room and idles elsewhere", () => {
    const seat = { x: 3, y: 3 };
    expect(targetFor(person("a"), emptyAmbient(), seat, 0).pose).toBe("sit");
    expect(targetFor(person("a", { room: "writing" }), emptyAmbient(), seat, 0).pose).toBe("idle");
  });

  it("faces the matching prop from every ambient spot", () => {
    const want = { coffee: "coffee_machine", whiteboard: "whiteboard", water_plants: "plant", sofa: "sofa" } as const;
    const dir = { up: [0, -1], right: [1, 0], down: [0, 1], left: [-1, 0] } as const;
    for (const [kind, spots] of Object.entries(AMBIENT_SPOTS) as [keyof typeof want, { x: number; y: number }[]][]) {
      for (const t of spots) {
        const f = facingProp(kind, t);
        expect(f).toBeDefined();
        const [dx, dy] = dir[f!];
        const hit = [...PROPS, ...WALL_DECOR].some((p) => p.kind === want[kind] && p.x === t.x + dx && p.y === t.y + dy);
        expect(hit).toBe(true);
      }
    }
  });
});

describe("3D animation helpers", () => {
  const kinds = ["walk", "idle", "sit", "work", "wander", "coffee", "chat", "whiteboard", "water_plants", "sofa"] as const;

  it("keeps the hand-made sway small and deterministic", () => {
    for (const k of kinds) {
      for (const t of [0, 0.25, 0.5, 1, 10]) {
        const p = animPose(k, t);
        expect(Object.keys(p).sort()).toEqual(["bob", "lean"]);
        expect(Math.abs(p.bob)).toBeLessThanOrEqual(0.05);
        expect(Math.abs(p.lean)).toBeLessThanOrEqual(0.35);
        expect(animPose(k, t)).toEqual(p);
      }
    }
    expect(animPose("water_plants", 1).lean).toBeGreaterThan(0.15);
  });

  it("maps every pose to a clip the people carry", () => {
    const carried = new Set<string>(CHARACTER_CLIPS);
    for (const k of kinds) {
      for (const moving of [false, true]) {
        for (const seated of [false, true]) {
          for (const ms of [0, 1000, 3000, 6000]) {
            const clip = clipFor(k, moving, seated, ms, 0.4);
            if (clip === "type") expect(k === "work" && seated && !moving).toBe(true);
            else expect(carried.has(clip)).toBe(true);
          }
        }
      }
    }
    expect(clipFor("idle", true, true, 0, 0)).toBe("walk");
    expect(clipFor("work", false, true, 0, 0)).toBe("type");
    expect(clipFor("sofa", false, true, 0, 0)).toBe("sit");
    expect(clipFor("whiteboard", false, false, 0, 0)).toBe("interact-right");
    expect(clipFor("coffee", false, false, 500, 0)).toBe("interact-right");
    expect(clipFor("coffee", false, false, 9000, 0)).toBe("idle");
    const chat = new Set([0, 700, 1500, 2600, 4000].map((ms) => clipFor("chat", false, false, ms, 0)));
    expect(chat).toEqual(new Set(["emote-yes", "idle"]));
  });

  it("plays idle when a model lacks any clip a pose needs", () => {
    const all = new Set<string>(CHARACTER_CLIPS);
    const without = (name: string) => new Set([...all].filter((c) => c !== name));
    const names: ClipName[] = ["idle", "walk", "sit", "interact-right", "pick-up", "emote-yes", "type"];
    for (const n of names) expect(clipsForPose(n, all)).not.toEqual(n === "idle" ? [] : ["idle"]);
    expect(clipsForPose("type", all)).toEqual(["sit", "interact-right"]);
    expect(clipsForPose("type", without("sit"))).toEqual(["idle"]);
    expect(clipsForPose("type", without("interact-right"))).toEqual(["idle"]);
    expect(clipsForPose("walk", all)).toEqual(["walk"]);
    expect(clipsForPose("walk", without("walk"))).toEqual(["idle"]);
    expect(clipsForPose("idle", all)).toEqual(["idle"]);
  });

  it("hands over from the clip that really played", () => {
    const all = new Set<string>(CHARACTER_CLIPS);
    const noSit = new Set([...all].filter((c) => c !== "sit"));
    expect(nextClips(null, "walk", all)).toEqual({ played: "walk", fadeOut: [], fadeIn: ["walk"] });
    expect(nextClips("walk", "type", all)).toEqual({ played: "type", fadeOut: ["walk"], fadeIn: ["sit-lower", "interact-right"] });
    expect(nextClips("type", "interact-right", all)).toEqual({ played: "interact-right", fadeOut: ["sit-lower"], fadeIn: [] });
    // Typing falls back to idle on a model without the sit clip; the idle must go when walking starts.
    const fallback = nextClips("walk", "type", noSit);
    expect(fallback).toEqual({ played: "idle", fadeOut: ["walk"], fadeIn: ["idle"] });
    expect(nextClips(fallback.played, "walk", noSit)).toEqual({ played: "walk", fadeOut: ["idle"], fadeIn: ["walk"] });
  });

  it("ships every clip in every person's model", () => {
    for (const file of CHARACTER_FILES) {
      const gltf = JSON.parse(readFileSync(join(ASSET_DIR, file), "utf8")) as { animations: { name: string }[] };
      const names = new Set(gltf.animations.map((a) => a.name));
      for (const clip of CHARACTER_CLIPS) expect(names.has(clip)).toBe(true);
    }
  });

  it("diffs the people on screen against the wanted ones", () => {
    const set = (...ids: string[]) => new Set(ids);
    expect(syncCharacters(set(), set("a", "b"))).toEqual({ add: ["a", "b"], remove: [] });
    expect(syncCharacters(set("a", "b"), set())).toEqual({ add: [], remove: ["a", "b"] });
    expect(syncCharacters(set("a", "b"), set("b", "c"))).toEqual({ add: ["c"], remove: ["a"] });
    expect(syncCharacters(set("a", "b"), set("a", "b"))).toEqual({ add: [], remove: [] });
  });
});

describe("3D office layout", () => {
  const { seats, sofaSpots, chairs } = buildSeats();

  it("seats everyone on the sofa from every sofa spot", () => {
    for (const t of AMBIENT_SPOTS.sofa) {
      const seat = sofaSpots.get(`${t.x},${t.y}`);
      expect(seat).toBeDefined();
      const sofa = tileToWorld({ x: t.x + Math.sign(seat!.x - tileToWorld(t).x), y: t.y + Math.sign(seat!.z - tileToWorld(t).z) });
      expect(PROPS.some((p) => p.kind === "sofa" && tileToWorld(p).x === sofa.x && tileToWorld(p).z === sofa.z)).toBe(true);
    }
  });

  it("puts a chair at every seat beside a desk, facing it, with a seat to sit on", () => {
    const step = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] } as const;
    for (const c of chairs) {
      expect(seats.has(`${c.tile.x},${c.tile.y}`)).toBe(true);
      const [dx, dy] = step[c.facing];
      const ahead = PROPS.find((p) => p.x === c.tile.x + dx && p.y === c.tile.y + dy);
      if (ahead) expect(ahead.kind === "desk" || ahead.kind === "counter").toBe(true);
    }
    for (const t of Object.values(OFFICE_MAP.seats).flat()) {
      const besideDesk = PROPS.some((p) => p.kind === "desk" && Math.abs(p.x - t.x) + Math.abs(p.y - t.y) === 1);
      if (besideDesk) expect(chairs.some((c) => c.tile.x === t.x && c.tile.y === t.y)).toBe(true);
    }
  });

  it("covers the floor inside the outer walls and places every model kind it loads", () => {
    const quarters = floorBoxes();
    expect(quarters.length).toBe((OFFICE_MAP.width * 2 - 2) * (OFFICE_MAP.height * 2 - 2));
    const placed = buildPlacements(() => ({ x: 1, y: 1, z: 1 }), chairs);
    for (const k of ["desk", "chair", "monitor", "sofa", "whiteboard", "coffee_machine", "rug"]) {
      expect(placed.some((p) => p.kind === k)).toBe(true);
    }
  });
});

/**
 * What a revert keeps of the page it replaces. Facts, takes and dated entries
 * stand in tables and lists inside the page's text, so going back to an older
 * text took away every one saved since. They record what was saved, the text
 * around them what somebody wrote: the text goes back, they stay. One that only
 * the older text has comes back too.
 */
import { appendBlock, KINDS, readFence, renderFence, type FenceRow } from "./fence-guard.ts";
import type { FenceKind } from "./fence-shared.ts";
import { OperationError } from "./operation-error.ts";
import { datedBlocks, timelineAt } from "./timeline-body.ts";

/** What the older version did not have: row numbers of facts and takes, and how many dated entries. */
export interface SavedSince { facts?: number[]; takes?: number[]; dated_entries?: number }

/** One row whatever was decided about it since: a fact struck out later stays struck out. */
const keyOf = (r: FenceRow): string => "holder" in r ? `${r.claim}\0${r.kind}\0${r.holder}` : r.claim;

/** The older body `older` with the rows and dated entries of `now`, and which of them it did not have. */
export function revertKeepingRows(now: string, older: string): { body: string; saved: SavedSince } {
  let body = older;
  const saved: SavedSince = {};
  for (const kind of KINDS) {
    const kept = keepRows(now, body, kind);
    if (kept === null) continue;
    body = kept.body;
    saved[kind] = kept.rows;
  }
  const dated = keepDated(now, body);
  return dated === null ? { body, saved } : { body: dated.body, saved: { ...saved, dated_entries: dated.count } };
}

function keepRows(now: string, older: string, kind: FenceKind): { body: string; rows: number[] } | null {
  const cur = readFence(now, kind);
  if (cur.block === null || cur.rows.length === 0) return null;
  const old = readFence(older, kind);
  // Each row stands for one row of the other version, the one with its own number first: two rows may say the same.
  const had = new Map<FenceRow, FenceRow>();
  const held = new Map<FenceRow, number>();
  for (const key of [(r: FenceRow) => `${r.rowNum}\0${keyOf(r)}`, keyOf]) {
    const free = new Map<string, FenceRow[]>();
    for (const o of [...old.rows].reverse()) {
      if (held.has(o)) continue;
      const same = free.get(key(o));
      if (same) same.push(o);
      else free.set(key(o), [o]);
    }
    for (const r of cur.rows) {
      const o = had.has(r) ? undefined : free.get(key(r))?.pop();
      if (o === undefined) continue;
      had.set(r, o);
      held.set(o, r.rowNum);
    }
  }
  const rows = cur.rows.filter((r) => !had.has(r)).map((r) => r.rowNum);
  // The same rows, one of them struck out or settled since, are a difference too.
  if (rows.length === 0 && cur.rows.every((r) => JSON.stringify({ ...r, rowNum: 0 }) === JSON.stringify({ ...had.get(r)!, rowNum: 0 }))) return null;
  if (old.present && old.block === null) {
    throw new OperationError("invalid_params", `the ${kind} table of that version has lost one of its markers, so the rows saved since cannot be kept; nothing was written`,
      "Read that version with page_get and write the text you want with page_edit.");
  }
  const used = new Set(cur.rows.map((r) => r.rowNum));
  let next = Math.max(...used, ...old.rows.map((r) => r.rowNum));
  const moved = new Map<number, number>();
  const back: FenceRow[] = [];
  for (const r of old.rows) {
    const rowNum = held.get(r) ?? (used.has(r.rowNum) ? ++next : r.rowNum);
    moved.set(r.rowNum, rowNum);
    if (!held.has(r)) back.push({ ...r, rowNum });
  }
  const renamed = back.map((r) => r.source === undefined ? r
    : { ...r, source: r.source.replace(/superseded by #(\d+)/i, (cell, n: string) => moved.has(Number(n)) ? `superseded by #${moved.get(Number(n))}` : cell) });
  const block = back.length === 0 && cur.readable ? cur.block.text
    : renderFence(kind, [...cur.rows, ...renamed].sort((a, b) => a.rowNum - b.rowNum), cur.block.brand);
  return { rows, body: old.block === null ? appendBlock(older, kind, block) : older.slice(0, old.block.start) + block + older.slice(old.block.end) };
}

/** The page's dated entries, which stand in the older text's timeline or under a heading of their own. */
function keepDated(now: string, older: string): { body: string; count: number } | null {
  const lines = older.split("\n");
  const [had, hadRead, nowRead] = [new Set(datedBlocks(lines)), new Set(datedBlocks(lines, true)), new Set(datedBlocks(now.split("\n"), true))];
  // An entry the page's timeline is read from is kept as one, also when the older text has its words elsewhere.
  const saved = datedBlocks(now.split("\n")).filter((e) => !(nowRead.has(e) ? hadRead : had).has(e));
  if (saved.length === 0) return null;
  const at = timelineAt(lines);
  if (at === undefined) return { count: saved.length, body: `${older.trimEnd()}${older.trim() === "" ? "" : "\n\n"}## Timeline\n\n${saved.join("\n")}\n` };
  const section = lines.slice(at.start, at.end);
  const end = section.length - [...section].reverse().findIndex((l) => l.trim() !== "");
  return { count: saved.length, body: [...lines.slice(0, at.start + end), ...(end === 1 ? [""] : []), ...saved, ...lines.slice(at.start + end)].join("\n") };
}

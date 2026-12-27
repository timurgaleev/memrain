/** The held deletions of one account as both fake servers answer them (src/http/connector-account-actions.ts). */
export interface HeldFake { checking?: number; lost?: number; scope?: number; aged?: number; removed?: { count: number; until: string } | null }
type Kind = "checking" | "lost" | "scope" | "aged";

const set = (held: HeldFake | undefined, kind: Kind) => ({ count: held?.[kind] ?? 0, digest: `${kind}-${held?.[kind] ?? 0}` });

const goneDigest = (n: number) => `removed-${n}`;

/** GET deletions. */
export const heldAnswer = (held: HeldFake | undefined) => ({
  checking: set(held, "checking"), lost: set(held, "lost"), scope: set(held, "scope"), aged: set(held, "aged"), removed: held?.removed ? { ...held.removed, digest: goneDigest(held.removed.count) } : null,
});

/** The account as the list has it: with the number that waits for a person. */
export const heldListed = <T extends { held?: HeldFake; held_deletes?: number }>({ held, ...a }: T) =>
  ({ ...a, held_deletes: (held?.lost ?? 0) + (held?.scope ?? 0) + (held?.aged ?? 0) });

/** POST deletions/confirm and deletions/reject. */
export function settleHeld(a: { held?: HeldFake }, body: Record<string, unknown>, as: "confirmed" | "kept"): Response {
  const kind = body["kind"] as Exclude<Kind, "scope">;
  if (!["checking", "lost", "aged"].includes(kind)) return Response.json({ error: "invalid_body" }, { status: 400 });
  const now = set(a.held, kind);
  if (body["count"] !== now.count || body["digest"] !== now.digest) return Response.json({ error: "stale_preview", message: "server words", count: now.count }, { status: 409 });
  a.held = { ...a.held, [kind]: 0 };
  return Response.json({ ok: true, [as]: now.count });
}

/** POST deletions/restore: `RESTORE_BATCH` pages a request, as the server stops after a while and leaves the rest to the next one. */
const RESTORE_BATCH = 4;
export function bringBackHeld(a: { held?: HeldFake }, body: Record<string, unknown>): Response {
  const gone = a.held?.removed ?? null, n = gone?.count ?? 0;
  if (n === 0 || body["count"] !== n || body["digest"] !== goneDigest(n)) return Response.json({ error: "stale_preview", message: "server words", count: n }, { status: 409 });
  const restored = Math.min(n, RESTORE_BATCH), remaining = n - restored;
  a.held = { ...a.held, removed: remaining === 0 ? null : { ...gone!, count: remaining } };
  return Response.json({ ok: true, restored, remaining, digest: goneDigest(remaining) });
}

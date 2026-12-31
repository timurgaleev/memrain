// The route of the Rules page the UI checks drive: every source, and which of them only you read. A check that saves a
// flag answers that route itself; a change nobody expected is recorded and refused.

export interface SharingState { sources: Array<Record<string, unknown>> }

export const sharingScenario = (): SharingState => ({
  sources: [{ id: "docs", kind: "other", federated: true, archived: false, owner_only: false, holders: [] }],
});

export const sharing = {
  state: sharingScenario(),
  posts: [] as Array<{ path: string; body: Record<string, unknown> }>,
  reset(next: SharingState) {
    this.state = next;
    this.posts = [];
  },
};

/** Answers a sharing route, or null for a path it does not own. */
export async function sharingRoute(request: Request): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (path === "/admin/api/sharing" && request.method === "GET") return Response.json(sharing.state);
  if (!path.startsWith("/admin/api/sources/") || request.method === "GET") return null;
  sharing.posts.push({ path, body: (await request.json().catch(() => ({}))) as Record<string, unknown> });
  return Response.json({ error: "unexpected", message: `no fixture for ${path}` }, { status: 500 });
}

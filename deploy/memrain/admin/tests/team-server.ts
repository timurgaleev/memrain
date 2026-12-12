// The Members, Groups and Access routes the UI checks drive: a two-member
// team brain with a disabled leaver, one folder rule and one held change; or
// the operator's personal brain just before a second member, with two
// credentials bound to nobody.

const HASH = "a".repeat(8) + "0".repeat(48) + "b".repeat(8);

export interface TeamState {
  team: Record<string, unknown>;
  members: Array<Record<string, unknown>>;
  access: Record<string, unknown>;
  credentials: Array<Record<string, unknown>>;
  preflight: { becomes_team: boolean; owner_member: string | null; unbound: Array<Record<string, unknown>>; plan_hash: string };
  /** The Groups page's groups and sources; the default is one team-wide source and no group. */
  sharing?: Record<string, unknown>;
  /** The queued offboarding: the status reads walk it queued -> running -> done (or `fail` it). */
  offboard?: { polls: number; fail?: { error: string; message: string } };
}

export function teamScenario(): TeamState {
  return {
    team: { owner_member: "owner", serves_several: true, team_brain: true, team_group: "team", invites: true, owner_reads_members: false },
    members: [
      { id: "owner", display_name: "Owner", email: null, status: "enabled", state: "active", personal_source_id: "person-owner", groups: ["team"], created_at: null, removed_at: null },
      { id: "bob", display_name: "Bob", email: null, status: "enabled", state: "invited", personal_source_id: "person-bob", groups: ["team"], created_at: null, removed_at: null },
      { id: "alice", display_name: "Alice <b>", email: null, status: "disabled", state: "disabled", personal_source_id: "person-alice", groups: ["sales"], created_at: null, removed_at: null },
    ],
    access: {
      enforced: false, owner_reads_restricted: true, owner_reads_members: false, coverage_gaps: [], ingress_problem: null,
      rules: [{ source_id: "docs", rule_id: "hr", prefix: "hr/", readers: ["member:bob"] }],
      held: [{ source_id: "docs", rule_id: "hr", prefix: "hr/", kind: "readers_added", narrowing: false, readers: ["group:sales"] }],
      plan_hash: HASH,
    },
    credentials: [],
    preflight: { becomes_team: false, owner_member: "owner", unbound: [], plan_hash: HASH },
  };
}

/** The operator's brain with one member and no owner named yet. */
export function ownerlessScenario(): TeamState {
  const base = personalScenario();
  return {
    ...base,
    team: { ...base.team, owner_member: null },
    credentials: [],
    preflight: { becomes_team: true, owner_member: null, unbound: [], plan_hash: HASH },
  };
}

export function personalScenario(): TeamState {
  const base = teamScenario();
  return {
    ...base,
    team: { ...base.team, serves_several: false, team_brain: false },
    members: [base.members[0]!],
    credentials: [
      { kind: "token", id: "laptop", label: "laptop", member_id: "owner", team_effect: "not_owner" },
      { kind: "token", id: "script", label: "script", member_id: null, team_effect: "refused" },
      { kind: "client", id: "cl-web", label: "claude-web", member_id: null, team_effect: "not_owner" },
    ],
    preflight: {
      becomes_team: true, owner_member: "owner", plan_hash: HASH,
      unbound: [
        { kind: "token", id: "script", label: "script", effect: "refused", bind_to_owner: true },
        { kind: "client", id: "cl-web", label: "claude-web", effect: "not_owner", bind_to_owner: true },
      ],
    },
  };
}

export const team = {
  state: teamScenario(),
  posts: [] as Array<{ path: string; body: Record<string, unknown> }>,
  reset(next: TeamState) {
    this.state = next;
    this.posts = [];
  },
};

const PLAN = {
  member_id: "alice", member_status: "disabled", policy: "keep", recipient: null, personal_source_id: "person-alice", groups: ["sales"],
  rows: { pages: 4, entity_facts: 9 }, fingerprint: null, chat: { threads: 2, messages: 7 },
  connector_accounts: [{ id: "c1", provider: "google", status: "paused", enabled: false, has_credential: true }],
  credentials: { tokens: 0, enrollments: 0, sessions: 0, invites: 0, passkeys: 0, clients: 0 },
  shared_uses: [], references: { derived_rows: 0, links_in: 0 }, unscoped_readers: [], refusals: [], plan_hash: HASH,
};

const OWNED = ["/admin/api/team", "/admin/api/members", "/admin/api/groups", "/admin/api/sharing", "/admin/api/sources/", "/admin/api/access"];

function offboardOp(member: string, status: string, fail?: { error: string; message: string }): Record<string, unknown> {
  return {
    operation_id: "op-1", member_id: member, action: "apply", status,
    result: status === "done" ? { handover_id: "mh_0123456789abcdef", plan: PLAN } : null,
    error: status === "failed" ? fail ?? null : null,
  };
}

/** Answers a team route, or null for a path it does not own. */
export async function teamRoute(request: Request): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const st = team.state;
  if (!OWNED.some((p) => path.startsWith(p))) return null;
  if (request.method === "GET") {
    if (path === "/admin/api/team") return Response.json(st.team);
    if (path === "/admin/api/team/credentials") return Response.json({ credentials: st.credentials });
    if (path === "/admin/api/team/preflight") return Response.json(st.preflight);
    if (path === "/admin/api/members") {
      // The search the Members and Access pages send: id, name or email contains q.
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const hit = (m: Record<string, unknown>) => ["id", "display_name", "email"].some((k) => String(m[k] ?? "").toLowerCase().includes(q));
      return Response.json({ members: q === "" ? st.members : st.members.filter(hit) });
    }
    if (path === "/admin/api/groups") return Response.json({ groups: st.sharing?.groups ?? [] });
    if (path === "/admin/api/sharing") {
      if (st.sharing) return Response.json(st.sharing);
      return Response.json({ team_group: "team", groups: [], sources: [
        { id: "docs", kind: "other", federated: true, archived: false, owner_only: false, holders: [] },
      ] });
    }
    if (path === "/admin/api/access") return Response.json(st.access);
    const status = /^\/admin\/api\/members\/([^/]+)\/offboard\/status$/.exec(path);
    if (status && st.offboard) {
      st.offboard.polls += 1;
      const step = st.offboard.polls < 2 ? "running" : st.offboard.fail ? "failed" : "done";
      return Response.json(offboardOp(decodeURIComponent(status[1]!), step, st.offboard.fail));
    }
    return null;
  }
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  team.posts.push({ path, body });
  if (path.endsWith("/offboard/undo/preview")) {
    return Response.json({ plan: {
      handover_id: "mh_0123456789abcdef", member_id: "carl", recipient: "bob", personal_source_id: "person-carl", group_id: null,
      group_action: "none", restore_groups: ["sales"], gone_groups: [], fingerprint: "f",
      readers: [{ reader: "app:bob", gains: [], loses: ["person-carl"] }, { reader: "app:carl", gains: ["person-carl"], loses: [] }],
      refusals: [], plan_hash: HASH,
    } });
  }
  if (path.endsWith("/offboard/preview")) {
    const transfer = typeof body.personal === "string" && body.personal.startsWith("transfer:");
    return Response.json({ plan: { ...PLAN, policy: transfer ? "transfer" : body.personal, ...(transfer ? {
      recipient: body.personal.slice("transfer:".length),
      readers: [{ reader: "app:alice", gains: [], loses: ["person-alice"] }, { reader: "app:bob", gains: ["person-alice"], loses: [] }],
    } : {}) } });
  }
  const bind = /^\/admin\/api\/members\/([^/]+)\/bind$/.exec(path);
  if (bind) {
    const holder = decodeURIComponent(bind[1]!);
    st.credentials = st.credentials.map((c) => (c.kind === body.kind && c.id === body.id ? { ...c, member_id: holder } : c));
    st.preflight = { ...st.preflight, unbound: st.preflight.unbound.filter((u) => !(u.kind === body.kind && u.id === body.id)) };
    return Response.json({ binding: { kind: body.kind, id: body.id, member_id: holder } });
  }
  if (path === "/admin/api/team/owner") {
    st.team = { ...st.team, owner_member: body.member };
    st.preflight = { ...st.preflight, owner_member: String(body.member) };
    return Response.json({ owner: body.member, bound_credentials: [] });
  }
  if (/^\/admin\/api\/members\/[^/]+\/unbind$/.test(path)) {
    st.credentials = st.credentials.map((c) => (c.kind === body.kind && c.id === body.id ? { ...c, member_id: null } : c));
    return Response.json({ binding: { kind: body.kind, id: body.id, member_id: null } });
  }
  if (path === "/admin/api/members") {
    const member = {
      id: body.id, display_name: null, email: null, status: "enabled", state: "invited",
      personal_source_id: body.create_personal_source ? `person-${String(body.id)}` : null, groups: [], created_at: null, removed_at: null,
    };
    st.members = [...st.members, member];
    return Response.json({ member }, { status: 201 });
  }
  const apply = /^\/admin\/api\/members\/([^/]+)\/offboard\/(?:undo\/)?apply$/.exec(path);
  if (apply) {
    st.offboard = { polls: 0, ...(st.offboard?.fail ? { fail: st.offboard.fail } : {}) };
    return Response.json({ ...offboardOp(decodeURIComponent(apply[1]!), "queued"), queued: true }, { status: 202 });
  }
  if (path === "/admin/api/access/apply") {
    st.access = { ...st.access, held: [], rules: [{ source_id: "docs", rule_id: "hr", prefix: "hr/", readers: ["group:sales", "member:bob"] }] };
    return Response.json({ applied: [{}], revision: 2, enforced: false });
  }
  if (path === "/admin/api/access/owner-reads") {
    st.access = { ...st.access, owner_reads_restricted: false };
    return Response.json({ setting: body.setting, on: false });
  }
  return Response.json({ error: "unexpected", message: `no fixture for ${path}` }, { status: 500 });
}

/**
 * doctor `connector-accounts`: are connectors on, can the key open what is
 * stored, which accounts cannot sync, and whether the accounts members
 * connected still match their members and sources. Accounts are named by
 * provider and id prefix only — never by mailbox address or token.
 */
import type { Engine } from "../engine/interface.ts";
import type { OpsCheckResult } from "../doctor-ops.ts";
import { connectorsStatus } from "./vault.ts";
import { revocationCounts } from "./revocations.ts";

const NAMED = 5;

export async function checkConnectorAccounts(engine: Engine, env: NodeJS.ProcessEnv = process.env): Promise<OpsCheckResult> {
  const st = connectorsStatus(env);
  // scope: operator-only doctor reports every account (run_doctor is operator-only)
  const accounts = await engine.query<{ id: string; provider: string; status: string; status_reason: string | null }>(
    `SELECT id::text AS id, provider, status, status_reason FROM connector_accounts ORDER BY created_at, id`,
  );
  const total = accounts.rows.length;
  const problems: string[] = [];

  if (st.kekId !== null) {
    // scope: operator-only doctor counts rows sealed under another key, brain-wide
    const foreign = await engine.query<{ credentials: number; clients: number; states: number; revocations: number }>(
      `SELECT (SELECT count(*) FROM connector_credentials WHERE kek_id <> $1)::int AS credentials,
              (SELECT count(*) FROM connector_oauth_clients WHERE kek_id <> $1)::int AS clients,
              (SELECT count(*) FROM connector_oauth_states
                WHERE kek_id <> $1 AND consumed_at IS NULL AND expires_at > NOW())::int AS states,
              (SELECT count(*) FROM connector_revocations WHERE state = 'pending' AND kek_id <> $1)::int AS revocations`,
      [st.kekId],
    );
    const f = foreign.rows[0];
    const parts = [
      [Number(f?.credentials ?? 0), "credential(s)"],
      [Number(f?.clients ?? 0), "oauth client(s)"],
      [Number(f?.states ?? 0), "pending connect(s)"],
      [Number(f?.revocations ?? 0), "queued revoke(s)"],
    ].filter(([n]) => (n as number) > 0).map(([n, what]) => `${n} ${what}`);
    if (parts.length > 0) {
      problems.push(`${parts.join(", ")} sealed by another key; load that key or run connectors rotate-kek`);
    }
  }

  problems.push(...await memberAccountProblems(engine));
  problems.push(...await unknownIdentityProblems(engine));
  const rv = await revocationCounts(engine);
  if (rv.failed > 0) problems.push(`${rv.failed} old OAuth app token(s) could not be revoked at the provider for a day and were deleted; end that access at the provider (memrain connectors revocations)`);
  if (rv.manual > 0) problems.push(`${rv.manual} old OAuth app grant(s) to end by hand at the provider (memrain connectors revocations)`);
  if (rv.overdue > 0) problems.push(`${rv.overdue} revoke(s) of old OAuth app tokens pending past their time: is the job worker running, and does the connector key load?`);
  if (rv.stuck > 0) problems.push(`${rv.stuck} revoke(s) of old OAuth app tokens still pending a day after they were queued: the connector key cannot open them (load the key they were sealed under) or the revoke job keeps failing (memrain connectors revocations run shows which), so those tokens are kept until it succeeds`);

  if (total === 0 && problems.length === 0) {
    const flagSet = (env.MEMRAIN_CONNECTORS_ENABLED ?? "").trim() !== "";
    if (st.enabled) return { ok: true, status: "ok", detail: "connectors on, no account connected" };
    return flagSet
      ? { ok: true, status: "warn", detail: `connectors requested but closed: ${st.reason}` }
      : { ok: true, status: "ok", detail: st.reason ?? "connectors off" };
  }

  if (!st.enabled && total > 0) problems.unshift(`${total} connector account(s) cannot sync: ${st.reason}`);
  const parked = accounts.rows.filter((a) => a.status !== "active");
  if (parked.length > 0) {
    const named = parked.slice(0, NAMED).map((a) => `${a.provider}/${a.id.slice(0, 8)}: ${a.status}${a.status_reason ? ` (${a.status_reason})` : ""}`);
    const more = parked.length > NAMED ? ` and ${parked.length - NAMED} more` : "";
    problems.push(`${named.join("; ")}${more}`);
  }
  // A grant still live a day on, with nothing able to end it until the key loads, fails doctor.
  if (rv.stuck > 0) return { ok: false, status: "fail", detail: problems.join("; ") };
  if (problems.length === 0) return { ok: true, status: "ok", detail: `${total} connector account(s), all active` };
  return { ok: true, status: "warn", detail: problems.join("; ") };
}

/**
 * Live accounts of a provider that combines grants (Google) whose provider
 * user id is not recorded yet: while any is left, a refused grant of that
 * provider is never revoked, since it may be that account's. Each learns its
 * id at its next token renewal; one that never renews (paused, parked) keeps
 * it unknown until it is reconnected.
 */
async function unknownIdentityProblems(engine: Engine): Promise<string[]> {
  const r = await engine.query<{ provider: string; n: number | string }>(
    // scope: operator-only doctor counts accounts brain-wide, never reads them
    `SELECT provider, count(*) AS n FROM connector_accounts
      WHERE provider = 'google' AND status <> 'revoked' AND NOT (config ? 'provider_user_id')
      GROUP BY provider ORDER BY provider`,
  );
  return r.rows.map((row) => `${Number(row.n)} ${row.provider} account(s) have no provider user id yet (learned at the next token renewal, or by a reconnect); until then a refused ${row.provider} connect is not revoked`);
}

function named<T extends { id: string; provider: string }>(rows: T[], why: (row: T) => string): string {
  const shown = rows.slice(0, NAMED).map((a) => `${a.provider}/${a.id.slice(0, 8)} ${why(a)}`);
  return `${shown.join("; ")}${rows.length > NAMED ? ` and ${rows.length - NAMED} more` : ""}`;
}

/**
 * What a member's own connections should never be: active for a member who
 * is disabled or removed (the lifecycle pauses or disconnects them), on a
 * source that is not one of that member's connector sources, or held for a
 * source that no longer exists.
 */
async function memberAccountProblems(engine: Engine): Promise<string[]> {
  const problems: string[] = [];
  const orphaned = await engine.query<{ id: string; provider: string; member_id: string; member_status: string | null }>(
    // scope: operator-only doctor checks every member-connected account against its member, brain-wide
    `SELECT a.id::text AS id, a.provider, a.member_id, m.status AS member_status
       FROM connector_accounts a LEFT JOIN members m ON m.id = a.member_id
      WHERE a.member_id IS NOT NULL AND a.status = 'active' AND m.status IS DISTINCT FROM 'enabled'
      ORDER BY a.created_at, a.id`,
  );
  if (orphaned.rows.length > 0) {
    problems.push(`${named(orphaned.rows, (a) => `of member ${a.member_id} (${a.member_status ?? "missing"})`)} still active; disable the member again or disconnect the account`);
  }
  const misplaced = await engine.query<{ id: string; provider: string; member_id: string }>(
    // scope: operator-only doctor checks every member-connected account's source, brain-wide
    `SELECT a.id::text AS id, a.provider, a.member_id FROM connector_accounts a
      WHERE a.member_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM member_sources ms WHERE ms.member_id = a.member_id AND ms.source_id = a.source_id)
      ORDER BY a.created_at, a.id`,
  );
  if (misplaced.rows.length > 0) {
    problems.push(`${named(misplaced.rows, (a) => `of member ${a.member_id}`)} not on that member's own source; disconnect it`);
  }
  const sourceless = await engine.query<{ source_id: string; member_id: string }>(
    // scope: operator-only doctor checks every member connector source exists, brain-wide
    `SELECT ms.source_id, ms.member_id FROM member_sources ms
      WHERE NOT EXISTS (SELECT 1 FROM sources s WHERE s.id = ms.source_id) ORDER BY ms.source_id`,
  );
  if (sourceless.rows.length > 0) {
    problems.push(`member connector source(s) missing: ${sourceless.rows.map((r) => `${r.source_id} (member ${r.member_id})`).join(", ")}`);
  }
  return problems;
}

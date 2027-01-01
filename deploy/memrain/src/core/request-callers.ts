/**
 * Where one app's or key's calls came from, one entry per address (written by http/request-caller.ts while
 * MEMRAIN_REQUEST_LOG_CALLERS is on). Whoever asks says whose calls may not be shown; those are only counted.
 */
import type { Engine } from "./engine/interface.ts";
import type { AddressKind } from "../http/request-caller.ts";

export interface CallerAddress {
  /** Null together with the kind `unknown`: the server could not be certain of it. */
  address: string | null;
  kind: AddressKind;
  /** What the apps called themselves, five at most. */
  apps: string[];
  calls: number;
  failed: number;
  first_at: string;
  last_at: string;
}

const MAX_ADDRESSES = 200;

/**
 * `tokenName` as the log has it: a key's name or an app's client id. `hidden` is SQL over mcp_request_log, true for a call
 * to count and not show, its parameters from $3 on.
 */
export async function readCallerAddresses(
  engine: Engine,
  tokenName: string,
  opts: { hidden?: { sql: string; params: readonly unknown[] } } = {},
): Promise<{ addresses: CallerAddress[]; more: boolean; hidden_calls: number }> {
  const r = await engine.query<{ addresses: CallerAddress[] | null; hidden_calls: number }>(
    // Both names are the same for a call with a credential; the log's index is on agent_name.
    `WITH calls AS MATERIALIZED (
       SELECT client_address, client_address_kind, client_app, status, created_at, ${opts.hidden?.sql ?? "FALSE"} AS hidden
         FROM mcp_request_log
        WHERE agent_name = $1 AND token_name = $1 AND client_address_kind IS NOT NULL
     ), places AS (
       SELECT client_address AS address, client_address_kind AS kind,
              COALESCE((array_agg(DISTINCT client_app) FILTER (WHERE client_app IS NOT NULL))[1:5], '{}') AS apps,
              count(*)::int AS calls, (count(*) FILTER (WHERE status <> 'success'))::int AS failed,
              to_char(min(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS first_at,
              to_char(max(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last_at
         FROM calls WHERE NOT hidden
        GROUP BY 1, 2 ORDER BY max(created_at) DESC, 1 LIMIT $2
     )
     SELECT (SELECT json_agg(p ORDER BY p.last_at DESC, p.address) FROM places p) AS addresses,
            (SELECT count(*)::int FROM calls WHERE hidden) AS hidden_calls`,
    [tokenName, MAX_ADDRESSES + 1, ...(opts.hidden?.params ?? [])],
  );
  const all = r.rows[0]?.addresses ?? [];
  return { addresses: all.slice(0, MAX_ADDRESSES), more: all.length > MAX_ADDRESSES, hidden_calls: r.rows[0]?.hidden_calls ?? 0 };
}

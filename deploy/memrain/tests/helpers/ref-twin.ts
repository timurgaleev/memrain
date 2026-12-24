import type { Engine } from "../../src/core/engine/interface.ts";
import { registerSource, type SourceKind } from "../../src/core/sources.ts";
import { createAccount, type ConnectorAccount } from "../../src/core/connectors/accounts.ts";

/**
 * A second source of the account's kind holding an account of the same address
 * under the same plain ref, as two connects before any sync once left them.
 */
export async function plainRefTwin(e: Engine, account: ConnectorAccount): Promise<void> {
  const kind = (await e.query<{ kind: SourceKind }>(`SELECT kind FROM sources WHERE id = $1`, [account.source_id])).rows[0]!.kind;
  await registerSource(e, { id: "ref-twin", kind, pathPrefix: "/ref-twin" });
  const twin = await createAccount(e, {
    sourceId: "ref-twin", provider: account.provider, services: account.services, principalRef: "admin:operator", accountLabel: account.account_label,
  });
  await e.query(`UPDATE connector_accounts SET config = config - 'ref_scope' WHERE id = $1`, [twin.id]);
}

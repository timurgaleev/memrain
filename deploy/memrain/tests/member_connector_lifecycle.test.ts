/**
 * A member's connector sources (member_sources: the mail, calendar and files
 * it connected itself) through the member lifecycle: a disable pauses their
 * accounts and an enable resumes them.
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { disableMember, enableMember, listMemberAudit, type MemberActor } from "../src/core/members.ts";
import { ensureMemberSource } from "../src/core/member-sources.ts";
import { createAccount } from "../src/core/connectors/accounts.ts";
import type { Engine } from "../src/core/engine/interface.ts";
import type { Storage } from "../src/core/storage.ts";
import { seedMember } from "./helpers/member-seed.ts";

setDefaultTimeout(60000);

const OPS: MemberActor = { actor: "ops", via: "cli" };

interface Accounts { personal: string; mailbox: string; calendar: string }

async function connect(e: Engine, sourceId: string, label: string, memberId: string | null): Promise<string> {
  const acct = await createAccount(e, { sourceId, provider: "test", services: ["mail"], principalRef: "p", accountLabel: label });
  await e.query(`UPDATE connector_accounts SET member_id = $2, status = 'active', enabled = TRUE WHERE id = $1`, [acct.id, memberId]);
  await e.query(`INSERT INTO connector_credentials (account_id, kek_id, nonce, ciphertext) VALUES ($1, 'k', 'n', 'c')`, [acct.id]);
  return acct.id;
}

/**
 * alice (leaving) with a personal source and her own mailbox and calendar,
 * each with a page and an account; bob (staying) with his own source. Two
 * enabled members make it a team brain, so a disable pauses connectors.
 */
async function team(storage: Storage): Promise<{ e: Engine; accounts: Accounts }> {
  const e = storage.engine();
  await registerSource(e, { id: "person-alice", kind: "other", pathPrefix: "/person-alice" });
  await registerSource(e, { id: "person-bob", kind: "other", pathPrefix: "/person-bob" });
  await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
  await seedMember(e, "bob", { personalSource: "person-bob" }, OPS);
  await e.transaction(async (tx) => {
    await ensureMemberSource(tx, "alice", "mailbox");
    await ensureMemberSource(tx, "alice", "calendar");
  });
  await putPage(storage, { slug: "notes/alice-plan", markdown_body: "Alice's plan.", title: "Plan", source_id: "person-alice" });
  await putPage(storage, { slug: "mail/alice-offer", markdown_body: "An offer for Alice.", title: "Offer", source_id: "m-alice-mailbox" });
  await putPage(storage, { slug: "calendar/alice-dentist", markdown_body: "Dentist at nine.", title: "Dentist", source_id: "m-alice-calendar" });
  const accounts = {
    // The operator connected this one to alice's personal source.
    personal: await connect(e, "person-alice", "operator-made", null),
    mailbox: await connect(e, "m-alice-mailbox", "alice-mail", "alice"),
    calendar: await connect(e, "m-alice-calendar", "alice-calendar", "alice"),
  };
  return { e, accounts };
}

async function accountState(e: Engine, ids: string[]): Promise<Array<{ status: string; reason: string | null; token: boolean }>> {
  const r = await e.query<{ id: string; status: string; status_reason: string | null; token: boolean }>(
    `SELECT a.id::text AS id, a.status, a.status_reason, EXISTS (SELECT 1 FROM connector_credentials c WHERE c.account_id = a.id) AS token
       FROM connector_accounts a WHERE a.id::text = ANY($1::text[])`,
    [ids],
  );
  const byId = new Map(r.rows.map((x) => [x.id, x]));
  return ids.map((id) => {
    const x = byId.get(id);
    return x ? { status: x.status, reason: x.status_reason, token: x.token } : { status: "gone", reason: null, token: false };
  });
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`member connector sources through the lifecycle (${name})`, () => {
  // Value: protects=a disable stops the sync of the accounts a member connected itself, and an enable resumes only
  // what the disable paused; fails_when=the member's own mailbox keeps syncing while it is disabled, or an enable
  // resumes an account paused for another reason.
  it("disable pauses and enable resumes the member's connector accounts", async () => {
    const db = await open();
    try {
      const { e, accounts } = await team(db.storage);
      const ids = [accounts.personal, accounts.mailbox, accounts.calendar];
      await disableMember(e, "alice", OPS);
      expect((await accountState(e, ids)).map((a) => `${a.status}:${a.reason}`)).toEqual(["paused:member_disabled", "paused:member_disabled", "paused:member_disabled"]);
      const audit = (await listMemberAudit(e, { memberId: "alice" })).find((a) => a.action === "disable");
      expect((audit?.detail as { connector_accounts_paused: string[] }).connector_accounts_paused).toEqual([...ids].sort());

      await e.query(`UPDATE connector_accounts SET status_reason = 'operator_paused' WHERE id = $1`, [accounts.calendar]);
      // Lite enables a member only while no other is enabled.
      await disableMember(e, "bob", OPS);
      await enableMember(e, "alice", OPS);
      expect((await accountState(e, ids)).map((a) => a.status)).toEqual(["active", "active", "paused"]);
    } finally { await db.close(); }
  });
});

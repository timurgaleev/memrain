/**
 * A member's request that is still running when the member is disabled writes
 * nothing more: every transaction it opens checks the member row again (FOR
 * SHARE), a single write statement is run in one, and a disable waits for a
 * write already past the check. An MCP read is checked once more before its
 * result leaves. Requests without a member are not affected.
 */
import { describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { disableMember, type MemberActor } from "../src/core/members.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import { isWriteStatement, runAsMember } from "../src/core/member-write-guard.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import { OperationError } from "../src/core/operation-error.ts";
import { seedMember } from "./helpers/member-seed.ts";

const OPS: MemberActor = { actor: "ops", via: "cli" };

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    if (e instanceof OperationError) return e.code;
    throw e;
  }
  return "no error";
}

describe("isWriteStatement", () => {
  // Value: protects=every row-changing statement is recognised and reads and request logs are not;
  // fails_when=a write slips past the member check or a read pays for a transaction.
  it("knows writes from reads", () => {
    for (const sql of ["INSERT INTO pages VALUES (1)", "  -- note\n update pages set x = 1", "/* a */ DELETE FROM tags", "WITH d AS (DELETE FROM tags RETURNING 1) SELECT 1", "merge into t using s on true when matched then delete"]) {
      expect({ sql, w: isWriteStatement(sql) }).toEqual({ sql, w: true });
    }
    for (const sql of ["SELECT 1", "SELECT * FROM pages FOR UPDATE", "WITH x AS (SELECT 1) SELECT * FROM x", "INSERT INTO mcp_request_log (a) VALUES (1)"]) {
      expect({ sql, w: isWriteStatement(sql) }).toEqual({ sql, w: false });
    }
  });
});

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`member write guard (${name})`, () => {
  // Value: protects=a write authorised before a disable cannot commit after it; fails_when=the in-flight
  // request writes once the member is disabled.
  it("refuses a write that started before the disable and runs after it", async () => {
    const db = await open();
    const storage = db.storage;
    const e = storage.engine();
    try {
      await seedMember(e, "alice", {}, OPS);
      const authorised = gate();
      const write = runAsMember("alice", async () => {
        await authorised.wait;
        return putPage(storage, { slug: "notes/late", markdown_body: "Too late.", title: "Late" });
      });
      await disableMember(e, "alice", OPS);
      authorised.open();
      expect(await code(write)).toBe("permission_denied");
      // A single statement outside a transaction is checked too.
      expect(await code(runAsMember("alice", () => e.query(`INSERT INTO tags (slug, tag) VALUES ('notes/x', 'x')`)))).toBe("permission_denied");
      expect(await getPage(storage, "notes/late")).toBeNull();
      // The operator, and a request without a member, write as before.
      await putPage(storage, { slug: "notes/ops", markdown_body: "Operator.", title: "Ops" });
      expect(await getPage(storage, "notes/ops")).not.toBeNull();
    } finally { await db.close(); }
  });

  // Value: protects=a disable waits for a member write already past its check, so the write is ordered
  // before it; fails_when=the disable commits while that write is still open.
  it("a disable waits for a member write already inside its transaction", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await seedMember(e, "bob", {}, OPS);
      const inside = gate();
      const finish = gate();
      const write = runAsMember("bob", () => e.transaction(async (tx) => {
        inside.open();
        await finish.wait;
        await tx.query(`INSERT INTO tags (slug, tag) VALUES ('notes/bob', 'b')`);
      }));
      await inside.wait;
      let disabled = false;
      const disable = disableMember(e, "bob", OPS).then(() => { disabled = true; });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(disabled).toBe(false);
      finish.open();
      await write;
      await disable;
      expect((await e.query(`SELECT 1 FROM tags WHERE slug = 'notes/bob'`)).rows.length).toBe(1);
      expect(await code(runAsMember("bob", () => e.query(`INSERT INTO tags (slug, tag) VALUES ('notes/bob2', 'b')`)))).toBe("permission_denied");
    } finally { await db.close(); }
  });

  // Value: protects=an MCP read of a member disabled meanwhile returns no result, and an MCP write of one
  // writes nothing; fails_when=dispatch returns data or writes for a member that is no longer enabled.
  it("dispatch refuses a disabled member's read and write", async () => {
    const db = await open();
    const storage = db.storage;
    try {
      await seedMember(storage.engine(), "cy", {}, OPS);
      await putPage(storage, { slug: "notes/shared", markdown_body: "Shared text.", title: "Shared" });
      const authInfo = { token: "t", clientId: "cy-key", scopes: ["read", "write"], memberId: "cy", isPublic: false };
      expect((await dispatchTool(storage, { name: "page_get", arguments: { slug: "notes/shared" } }, { authInfo })).isError).toBeFalsy();
      // The verifier passed earlier; the member is disabled before the call ends.
      await disableMember(storage.engine(), "cy", OPS);
      const read = await dispatchTool(storage, { name: "page_get", arguments: { slug: "notes/shared" } }, { authInfo });
      expect(read.isError).toBe(true);
      expect(JSON.stringify(read)).toContain("permission_denied");
      expect(JSON.stringify(read)).not.toContain("Shared text.");
      const write = await dispatchTool(storage, { name: "page_put", arguments: { slug: "notes/cy", markdown_body: "Cy.", title: "Cy" } }, { authInfo });
      expect(write.isError).toBe(true);
      expect(await getPage(storage, "notes/cy")).toBeNull();
    } finally { await db.close(); }
  });
});

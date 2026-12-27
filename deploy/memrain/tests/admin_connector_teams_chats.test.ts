/**
 * The owner's list of an account's Teams chats, by name, and leaving chats out
 * of it, through the admin routes against a recorded Graph. What happens to a
 * left-out chat's pages is in connector_containers.test.ts.
 */
import { describe, expect, it } from "bun:test";
import { connectedAccount } from "./helpers/connected-account.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import type { FetchFn } from "../src/core/connectors/client.ts";

type Json = Record<string, unknown>;
const TOPIC = "19:topic@thread.v2";
const PAIR = "19:pair@unq.gbl.spaces";
const GROUP = "19:group@thread.v2";
const SELF = "user-self";
const member = (userId: string, displayName: string) => ({ userId, displayName });

function chats(): { fetch: FetchFn; list: Json[]; calls: string[]; refuse: { status: number } | null } {
  const world = {
    calls: [] as string[],
    refuse: null as { status: number } | null,
    list: [
      { id: GROUP, chatType: "group", topic: null, lastMessagePreview: { createdDateTime: "2026-11-01T09:00:00Z", from: { user: { id: SELF, displayName: "Owner" } } } },
      { id: TOPIC, chatType: "group", topic: "Launch plan", lastMessagePreview: { createdDateTime: "2026-11-03T09:00:00Z" } },
      { id: PAIR, chatType: "oneOnOne", topic: null, lastMessagePreview: { createdDateTime: "2026-11-02T09:00:00Z", from: { user: { id: "user-ada", displayName: "Ada" } } } },
    ] as Json[],
    fetch: (async (raw) => {
      const path = decodeURIComponent(new URL(raw).pathname);
      world.calls.push(path);
      if (world.refuse) return Response.json({ error: { code: "Forbidden" } }, { status: world.refuse.status });
      if (path === "/v1.0/me/chats") return Response.json({ value: world.list });
      if (path === `/v1.0/chats/${GROUP}/members`) return Response.json({ value: [member(SELF, "Owner"), member("user-bob", "Bob"), member("user-cy", "Cy")] });
      return Response.json({ error: { code: "NotFound" } }, { status: 404 });
    }) as FetchFn,
  };
  return world;
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`admin teams chats (${name})`, () => {
  // Value: protects=the picker names every chat so a person knows what she leaves out, and a save changes only what she
  // ticked; fails_when=a chat without a topic shows only its id, a chat the listing lacks is read again unasked, or an
  // id the account does not have is stored; seam=none
  it("lists the chats by name once in ten minutes, and saves the ones left out", async () => {
    const db = await open();
    try {
      const world = chats();
      const t = await connectedAccount(db.storage, {
        provider: "microsoft", services: ["teams_chat"], source: { id: "src", kind: "chat", pathPrefix: "chat/" }, scopes: ["Chat.Read", "User.Read", "offline_access"],
        secret: { access_token: ["acc", "ess-chats"].join(""), refresh_token: ["ref", "resh-chats"].join("") }, config: { provider_user_id: SELF, exclude_chats: ["19:left@thread.v2"] }, fetch: () => world.fetch,
      });
      world.refuse = { status: 403 };
      expect(await t.get("teams-chats")).toMatchObject({ status: 409, body: { error: "missing_scope" } });
      world.refuse = null;

      const listed = (await t.get("teams-chats")).body;
      expect((listed.chats as Json[]).map((c) => [c.id, c.name, c.type, c.listed, c.excluded])).toEqual([
        [TOPIC, "Launch plan", "group", true, false], [PAIR, "Ada", "oneOnOne", true, false], [GROUP, "Bob, Cy", "group", true, false], ["19:left@thread.v2", null, null, false, true],
      ]);
      expect(listed.complete).toBe(true);
      world.calls.length = 0;
      await t.get("teams-chats");
      expect(await t.post("teams-chats", { exclude: ["19:other@thread.v2"] })).toMatchObject({ status: 400, body: { error: "unknown_chat" } });
      expect(await t.post("teams-chats", { exclude: [PAIR] })).toMatchObject({ status: 200, body: { ok: true } });
      expect(world.calls).toEqual([]);
      expect((await t.row()).config.exclude_chats).toEqual([PAIR, "19:left@thread.v2"]);
      expect((await t.post("teams-chats", { exclude: [], untick: ["19:left@thread.v2"] })).status).toBe(200);
      expect((await t.row()).config.exclude_chats).toEqual([]);
      for (const body of [{}, { exclude: "x" }, { exclude: [7] }, { exclude: [], untick: 3 }]) expect((await t.post("teams-chats", body)).status).toBe(400);
    } finally { await db.close(); }
  });
});

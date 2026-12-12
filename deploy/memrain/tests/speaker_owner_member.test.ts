/**
 * I12: on a chat or meeting a member connected herself, the speaker the
 * provider marks as the account's own is that member, never the brain's
 * owner. The connector render stamps the member the account belongs to, and
 * readSpeakerOwner finds the holder of a member's own connector source as it
 * finds the holder of a personal source.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import type { MemberActor } from "../src/core/members.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { ensureMemberSource } from "../src/core/member-sources.ts";
import { createAccount, getAccount } from "../src/core/connectors/accounts.ts";
import { toSyncAccount } from "../src/core/connectors/runtime.ts";
import { renderChatDay } from "../src/core/connectors/render.ts";
import type { ConnectorContext } from "../src/core/connectors/model.ts";
import { readSpeakerOwner } from "../src/core/speaker-owner.ts";
import { seedMember } from "./helpers/member-seed.ts";

const OPS: MemberActor = { actor: "ops", via: "cli" };

function chatDay(ctx: ConnectorContext) {
  return renderChatDay(ctx, {
    workspace: "teams", channelId: "c1", channelName: "Bob", day: "2026-11-02", direct: true,
    messages: [true, false, true].map((self, i) => ({
      id: `m${i}`, author: { name: self ? "Alice" : "Bob", email: null }, ts: `2026-11-02T10:0${i}:00.000Z`, text: `hello ${i}`, threadId: null, fromSelf: self,
    })),
  } as never);
}

describe("a member's chat day names her as its speaker owner", () => {
  // Value: protects=the marker a member's own chat day carries names that member; fails_when=the render stamps no
  // member, which readSpeakerOwner then takes for the brain's owner.
  it("stamps the member the account belongs to, and none for the owner's account", () => {
    expect(chatDay({ service: "teams_chat", accountLabel: "alice@example.test", member: "alice" }).truth["speaker_owner"])
      .toEqual({ label: "Alice", basis: "is_from_me", turns: 2, member: "alice" });
    expect(chatDay({ service: "slack", accountLabel: "alice@example.test", member: "alice" }).truth["speaker_owner"])
      .toEqual({ label: "Alice", basis: "is_from_me", turns: 2, member: "alice" });
    expect(chatDay({ service: "teams_chat", accountLabel: "ora@example.test", member: null }).truth["speaker_owner"])
      .toEqual({ label: "Alice", basis: "is_from_me", turns: 2 });
  });
});

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`speaker owner on a member's own sources (${engine.name})`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  const read = async (slug: string, source_id: string) => (await readSpeakerOwner(db.storage.engine(), { slug, source_id }))?.status;
  const synced = (slug: string, source_id: string, marker: Record<string, unknown>) => putPage(db.storage, {
    slug, markdown_body: "Alice: hi\nBob: hello", compiled_truth: { speaker_owner: { label: "Alice", basis: "is_from_me", turns: 1, ...marker } },
    written_by: "connector-microsoft", source_id,
  });

  beforeAll(async () => {
    db = await engine.open();
    const e = db.storage.engine();
    for (const id of ["person-alice", "person-ora"]) await registerSource(e, { id, kind: "vault", pathPrefix: `/${id}` });
    await seedMember(e, "alice", { personalSource: "person-alice" }, OPS);
    await seedMember(e, "ora", { personalSource: "person-ora" }, OPS);
    await setOwner(e, "ora");
    await e.transaction(async (tx) => {
      await ensureMemberSource(tx, "alice", "chat");
      await ensureMemberSource(tx, "alice", "meeting");
    });
  });
  afterAll(async () => { await db.close(); });

  // Value: protects=I12 on the read side: a marker on a member's own chat or meeting source is honored only when it
  // names her; fails_when=the holder is looked up through the personal source alone, so her own marker is refused and
  // a marker naming nobody (or the owner) is honored as the owner's lines.
  it("honors only a marker that names the source's holder", async () => {
    for (const source of ["m-alice-chat", "m-alice-meeting"]) {
      await synced(`chat/${source}/own`, source, { member: "alice" });
      expect({ source, status: await read(`chat/${source}/own`, source) }).toEqual({ source, status: "trusted" });
      await synced(`chat/${source}/nobody`, source, {});
      expect({ source, status: await read(`chat/${source}/nobody`, source) }).toEqual({ source, status: "member_mismatch" });
      await synced(`chat/${source}/owner`, source, { member: "ora" });
      expect({ source, status: await read(`chat/${source}/owner`, source) }).toEqual({ source, status: "member_mismatch" });
    }
  });

  // Value: protects=the sync account carries the member the account belongs to, so every connector render can stamp
  // it; fails_when=toSyncAccount drops member_id and a member's render stamps the owner.
  it("hands the account's member to the sync", async () => {
    const e = db.storage.engine();
    const mine = await createAccount(e, { sourceId: "m-alice-chat", provider: "microsoft", services: ["teams_chat"], principalRef: "member:alice", accountLabel: "alice@example.test" });
    await e.query(`UPDATE connector_accounts SET member_id = 'alice' WHERE id = $1`, [mine.id]);
    expect(toSyncAccount((await getAccount(e, mine.id))!).memberId).toBe("alice");
    await registerSource(e, { id: "work-chat", kind: "chat", pathPrefix: "/work-chat" });
    const owners = await createAccount(e, { sourceId: "work-chat", provider: "microsoft", services: ["teams_chat"], principalRef: "admin:operator", accountLabel: "ora@example.test" });
    expect(toSyncAccount(owners).memberId).toBeNull();
  });
});

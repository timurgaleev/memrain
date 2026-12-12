/**
 * The brain owner: a credential bound to the member named owner reads the
 * brain as its owner (private facts, diary-derived facts, private takes),
 * while every other caller keeps today's visibility. The owner is named
 * explicitly by the operator, never guessed.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readsExactly } from "./helpers/collections.ts";
import { createHash, randomBytes } from "node:crypto";
import { storageEngines } from "./helpers/storage-engines.ts";
import { addFact } from "../src/core/facts.ts";
import { replaceFact } from "../src/core/facts-replace.ts";
import { putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { bindCredential, disableMember, type MemberActor } from "../src/core/members.ts";
import { clearOwner, ownerMemberId, ownerView, setOwner } from "../src/core/brain-owner.ts";
import { OAuthProvider } from "../src/core/oauth-provider.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import { seedEnable, seedMember } from "./helpers/member-seed.ts";

const OPS: MemberActor = { actor: "ops", via: "cli" };

for (const engine of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`brain owner ${engine.name}`, () => {
  let db: Awaited<ReturnType<typeof engine.open>>;
  const base: AuthInfo = { token: "t", clientId: "laptop", scopes: ["read", "write"], isPublic: false };
  const facts = async (opts: Parameters<typeof dispatchTool>[2]) => {
    const r = await dispatchTool(db.storage, { name: "entity_facts", arguments: { entity_slug: "people/me" } }, opts);
    expect(r.isError).toBeFalsy();
    return (JSON.parse(r.content[0]!.text).facts as Array<{ fact: string }>).map((f) => f.fact).sort();
  };
  // A credential naming a member that is not enabled (the verifier refuses it; a request already running when
  // the member is disabled gets this far) reads nothing at all.
  const refused = async (opts: Parameters<typeof dispatchTool>[2]) => {
    const r = await dispatchTool(db.storage, { name: "entity_facts", arguments: { entity_slug: "people/me" } }, opts);
    return r.isError === true && r.content[0]!.text.includes("permission_denied") && !r.content[0]!.text.includes("world fact");
  };
  const whoami = async (opts: Parameters<typeof dispatchTool>[2]) => {
    const r = await dispatchTool(db.storage, { name: "whoami", arguments: {} }, opts);
    expect(r.isError).toBeFalsy();
    return JSON.parse(r.content[0]!.text);
  };

  beforeAll(async () => {
    db = await engine.open();
    await registerSource(db.storage.engine(), { id: "home", kind: "vault", pathPrefix: "/home" });
    await putPage(db.storage, { slug: "life/diary/2026-11-01", type: "diary", markdown_body: "Diary", source_id: "default" });
    await addFact(db.storage, { entity_slug: "people/me", fact: "world fact", visibility: "world" });
    await addFact(db.storage, { entity_slug: "people/me", fact: "private fact", visibility: "private" });
    await addFact(db.storage, { entity_slug: "people/me", fact: "diary fact", visibility: "world", source_slug: "life/diary/2026-11-01" });
    for (const id of ["ora", "alice"]) await seedMember(db.storage.engine(), id, {}, OPS);
  });
  afterAll(async () => { await db.close(); });

  it("names an enabled member as owner and refuses anything else", async () => {
    const engine = db.storage.engine();
    expect(await ownerMemberId(engine)).toBeNull();
    await expect(setOwner(engine, "nobody")).rejects.toThrow(/no member/);
    await expect(setOwner(engine, "Bad Id")).rejects.toThrow(/not a valid member id/);
    await disableMember(engine, "alice", OPS);
    await expect(setOwner(engine, "alice")).rejects.toThrow(/enabled/);
    await seedEnable(engine, "alice");
    expect((await setOwner(engine, "ora")).owner).toBe("ora");
    expect(await ownerMemberId(engine)).toBe("ora");
  });

  it("the owner's credential reads private and diary-derived facts", async () => {
    expect(await facts({ authInfo: { ...base, memberId: "ora" } })).toEqual(["diary fact", "private fact", "world fact"]);
  });

  it("every other caller keeps world-only visibility", async () => {
    expect(await facts({ authInfo: { ...base, memberId: "alice" } })).toEqual(["world fact"]);
    // The owner flag never comes from the caller: only the stored member id counts, and no member is named "ora ".
    expect(await refused({ authInfo: { ...base, memberId: "ora ", clientId: "ora" } })).toBe(true);
    // With one person enabled, an unbound key and the public ingress read world facts only.
    await disableMember(db.storage.engine(), "alice", OPS);
    try {
      expect(await facts({ authInfo: base })).toEqual(["world fact"]);
      // The public ingress redacts fact text, so only the count is compared.
      expect(await facts({ isPublic: true })).toHaveLength(1);
    } finally {
      await seedEnable(db.storage.engine(), "alice");
    }
  });

  it("the trusted operator path is unchanged", async () => {
    expect(await facts({})).toEqual(["diary fact", "private fact", "world fact"]);
  });

  it("an owner that is no longer enabled reads nothing extra", async () => {
    const engine = db.storage.engine();
    await disableMember(engine, "ora", OPS);
    const view = await ownerView(engine);
    expect(view.owner).toBeNull();
    expect(view.inactive?.value).toBe("ora");
    expect(await refused({ authInfo: { ...base, memberId: "ora" } })).toBe(true);
    await seedEnable(engine, "ora");
    expect((await ownerView(engine)).owner).toBe("ora");
  });

  it("whoami says whether the caller reads as the owner", async () => {
    expect((await whoami({ authInfo: { ...base, memberId: "ora" } })).owner).toBe(true);
    expect((await whoami({ authInfo: { ...base, memberId: "alice" } })).owner).toBe(false);
    expect((await whoami({ authInfo: base })).owner).toBe(false);
  });

  it("the verifier carries the bound member onto the credential", async () => {
    const token = "memrain_" + randomBytes(24).toString("hex");
    const hash = createHash("sha256").update(token).digest("hex");
    await db.storage.raw().query(
      `INSERT INTO access_tokens (name, token_hash, scopes, permissions) VALUES ('owner-laptop', $1, ARRAY['read','write'], '{}'::jsonb)`,
      [hash],
    );
    const provider = new OAuthProvider({ engine: db.storage.raw() });
    expect((await provider.verifyAccessToken(token)).memberId).toBeUndefined();
    await bindCredential(db.storage.engine(), "ora", { kind: "token", id: "owner-laptop" }, OPS);
    // The key (pinned to default) reads the owner's brain through a collection.
    await readsExactly(db.storage.engine(), { kind: "token", id: "owner-laptop" }, ["default"]);
    const info = await provider.verifyAccessToken(token);
    expect(info.memberId).toBe("ora");
    expect(await facts({ authInfo: { ...info, isPublic: false } })).toEqual(["diary fact", "private fact", "world fact"]);
  });

  it("recall by id, find_trajectory and fact_supersessions show private and diary facts to the owner only", async () => {
    const add = async (fact: string, visibility: string, source_slug?: string) =>
      (await addFact(db.storage, { entity_slug: "people/history", fact, visibility, ...(source_slug ? { source_slug } : {}) })).id!;
    const ids = {
      world: await add("world claim", "world"),
      private: await add("private claim", "private"),
      diary: await add("diary claim", "world", "life/diary/2026-11-01"),
    };
    for (const [old, label] of [[ids.world, "world"], [ids.private, "private"], [ids.diary, "diary"]] as const) {
      const fresh = await add(`${label} replacement`, label === "private" ? "private" : "world", label === "diary" ? "life/diary/2026-11-01" : undefined);
      expect(await replaceFact(db.storage.engine(), old, fresh, ["default"])).toEqual({ replaced: true });
    }
    const live = {
      world: await add("world now", "world"),
      private: await add("private now", "private"),
      diary: await add("diary now", "world", "life/diary/2026-11-01"),
    };
    const call = async (name: string, args: Record<string, unknown>, opts: Parameters<typeof dispatchTool>[2]) => {
      const r = await dispatchTool(db.storage, { name, arguments: args }, opts);
      return { isError: r.isError === true, body: JSON.parse(r.content[0]!.text) };
    };
    const view = async (opts: Parameters<typeof dispatchTool>[2]) => ({
      recall: await Promise.all(Object.values(live).map(async (id) => !(await call("recall", { id }, opts)).isError)),
      trajectory: ((await call("find_trajectory", { entity_slug: "people/history" }, opts)).body.points as Array<{ text: string }>)
        .map((p) => p.text).filter((t) => /claim|now/.test(t)).sort(),
      supersessions: ((await call("fact_supersessions", { entity_slug: "people/history" }, opts)).body.supersessions as Array<{ fact: string }>)
        .map((f) => f.fact).sort(),
    });
    const all = { recall: [true, true, true], trajectory: ["diary claim", "diary now", "private claim", "private now", "world claim", "world now"],
      supersessions: ["diary claim", "private claim", "world claim"] };
    expect(await view({ authInfo: { ...base, memberId: "ora" } })).toEqual(all);
    expect(await view({})).toEqual(all);
    expect(await view({ authInfo: { ...base, memberId: "alice" } })).toEqual({
      recall: [true, false, false], trajectory: ["world claim", "world now"], supersessions: ["world claim"],
    });
  });

  it("clearing the owner turns the owner's credential back into an ordinary one", async () => {
    await clearOwner(db.storage.engine());
    expect(await facts({ authInfo: { ...base, memberId: "ora" } })).toEqual(["world fact"]);
    await setOwner(db.storage.engine(), "ora");
  });
});

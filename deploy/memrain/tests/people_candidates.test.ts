/**
 * People from the owner's mail and chat: candidates, approval, private pages.
 *
 * Value: protects=only people named in the owner's own mail or chat are proposed (never from a member's mailbox),
 * nothing is written without the owner's approval, the paid step is off, capped and writes only into an owner-only
 * source no member can read; fails_when=a member's mail ranks or names candidates, an unapproved or rejected person
 * gets a page, the page lands in a shared source, or the model is called while off, without a private source, or
 * past the day cap.
 */
import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { Storage } from "../src/core/storage.ts";
import { storageEngines } from "./helpers/storage-engines.ts";
import { getPage, putPage } from "../src/core/pages.ts";
import { registerSource } from "../src/core/sources.ts";
import { setOwner } from "../src/core/brain-owner.ts";
import { setSourceOwnerOnly } from "../src/core/owner-only.ts";
import { logSpend } from "../src/core/budget.ts";
import { dispatchTool } from "../src/mcp/dispatch.ts";
import type { AuthInfo } from "../src/core/auth-info.ts";
import type { SonnetFn } from "../src/core/llm/sonnet.ts";
import {
  approvePeopleCandidates,
  listPeopleCandidates,
  listPeopleDecisions,
  PEOPLE_SYNTH_ROLE,
  peopleSynthDailyCapUsd,
  peopleSynthEnabled,
  rejectPeopleCandidates,
  runPeopleSynthPhase,
} from "../src/core/synthesis/people.ts";

setDefaultTimeout(120000);

let storage: Storage;
let calls = 0;
const sonnet: SonnetFn = async () => {
  calls++;
  return { text: JSON.stringify({ markdown: "Dana Fox runs procurement at the supplier [[mail-o/t1]]." }), modelId: "eu.anthropic.claude-sonnet-4-6", usage: { inputTokens: 300, outputTokens: 80 } };
};
const ENV = { MEMRAIN_PEOPLE_SYNTH_SOURCE: "private-people" };

async function thread(source: string, slug: string, names: Array<[string, string]>): Promise<void> {
  await putPage(storage, { slug, type: "note", title: slug, markdown_body: `Thread with ${names.map((n) => n[1]).join(", ")} about the supplier order.`, source_id: source });
  for (const [target, surface] of names) {
    await storage.engine().query(`INSERT INTO wanted_links (source_id, from_slug, target_slug, surface) VALUES ($1, $2, $3, $4)`, [source, slug, target, surface]);
  }
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(name, () => {
  let db: Awaited<ReturnType<typeof open>>;

  beforeEach(async () => {
    db = await open();
    storage = db.storage;
    calls = 0;
    const e = storage.engine();
    const who = { actor: "test", via: "cli" } as const;
    await registerSource(e, { id: "mail-o", kind: "mailbox", pathPrefix: "/mail-o" });
    await registerSource(e, { id: "mail-k", kind: "mailbox", pathPrefix: "/mail-k" });
    await registerSource(e, { id: "private-people", kind: "vault", pathPrefix: "/private-people" });
    await registerSource(e, { id: "shared", kind: "vault", pathPrefix: "/shared" });
    await setSourceOwnerOnly(e, "private-people", true);
    // Lite adds one member; a database moved over from a team brain can hold several.
  await e.query(`INSERT INTO members (id) SELECT unnest($1::text[])`, [["owner-p", "kim-p"]]);
    await setOwner(e, "owner-p");
    await e.query(`INSERT INTO member_sources (source_id, member_id, kind) VALUES ('mail-k', 'kim-p', 'mailbox')`);
    await thread("mail-o", "mail-o/t1", [["people/dana-fox", "Dana Fox"], ["people/solo", "Solo"]]);
    await thread("mail-o", "mail-o/t2", [["people/dana-fox", "Dana Fox"]]);
    for (let i = 0; i < 3; i++) await thread("mail-k", `mail-k/t${i}`, [["people/zed", "Zed"]]);
  });

  afterEach(async () => {
    await db.close();
  });

  describe("people candidates", () => {
    it("lists people named twice or more in the owner's own mail, never a member's", async () => {
      expect(await listPeopleCandidates(storage.engine())).toEqual([{ slug: "people/dana-fox", name: "Dana Fox", mentions: 2 }]);
    });

    it("approves only current candidates, and a rejection is never proposed again", async () => {
      expect(await approvePeopleCandidates(storage.engine(), ["people/zed", "people/solo", "people/dana-fox"])).toEqual(["people/dana-fox"]);
      expect(await listPeopleCandidates(storage.engine())).toEqual([]);
      expect(await rejectPeopleCandidates(storage.engine(), ["people/dana-fox"])).toEqual(["people/dana-fox"]);
      expect(await listPeopleCandidates(storage.engine())).toEqual([]);
      expect(await listPeopleDecisions(storage.engine())).toEqual([{ slug: "people/dana-fox", status: "rejected", attempts: 0 }]);
      const r = await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: ENV });
      expect(r.approved).toBe(0);
      expect(calls).toBe(0);
    });
  });

  describe("people synthesis", () => {
    it("is off and capped by default", () => {
      expect(peopleSynthEnabled({})).toBe(false);
      expect(peopleSynthDailyCapUsd({})).toBe(0.2);
    });

    it("refuses without an owner-only target source", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      for (const env of [{}, { MEMRAIN_PEOPLE_SYNTH_SOURCE: "shared" }]) {
        const r = await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env });
        expect(r.reason).toContain("owner-only");
      }
      expect(calls).toBe(0);
      expect(await getPage(storage, "people/dana-fox")).toBeNull();
    });

    it("writes an approved person's page into the owner-only source, closed to a member", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      const r = await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: ENV });
      expect(r).toMatchObject({ approved: 1, written: 1, errors: [] });
      const row = (await storage.engine().query<{ source_id: string }>(`SELECT source_id FROM pages WHERE slug = 'people/dana-fox'`)).rows[0];
      expect(row?.source_id).toBe("private-people");
      expect(await listPeopleDecisions(storage.engine())).toEqual([{ slug: "people/dana-fox", status: "written", attempts: 1 }]);
      const kim: AuthInfo = { token: "tok-kim", clientId: "c-kim", scopes: ["read"], isPublic: false, memberId: "kim-p", sourceId: "shared", allowedSources: ["shared", "private-people", "mail-o"] };
      const read = JSON.stringify(await dispatchTool(storage, { name: "page_get", arguments: { slug: "people/dana-fox" } }, { authInfo: kim }));
      expect(read).not.toContain("procurement");
      const own: AuthInfo = { ...kim, token: "tok-own", clientId: "c-own", memberId: "owner-p" };
      expect(JSON.stringify(await dispatchTool(storage, { name: "page_get", arguments: { slug: "people/dana-fox" } }, { authInfo: own }))).toContain("procurement");
      // Nothing more to do on the next run.
      expect((await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: ENV })).approved).toBe(0);
      expect(calls).toBe(1);
    });

    it("an approved person without usable evidence leaves the run after three tries instead of holding a slot", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      await storage.engine().query(`DELETE FROM wanted_links WHERE target_slug = 'people/dana-fox'`);
      for (let i = 0; i < 3; i++) expect((await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: ENV })).skippedNoEvidence).toBe(1);
      expect((await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: ENV })).approved).toBe(0);
      expect(await listPeopleDecisions(storage.engine())).toEqual([{ slug: "people/dana-fox", status: "approved", attempts: 3 }]);
      expect(calls).toBe(0);
    });

    it("writes nothing when the owner withdraws the approval during the model call, and it stays rejected", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      const rejecting: SonnetFn = async (input) => {
        await rejectPeopleCandidates(storage.engine(), ["people/dana-fox"]);
        return sonnet(input);
      };
      const r = await runPeopleSynthPhase(storage, { sonnetFn: rejecting, env: ENV });
      expect(r.written).toBe(0);
      expect(await getPage(storage, "people/dana-fox")).toBeNull();
      expect((await listPeopleDecisions(storage.engine()))[0]?.status).toBe("rejected");
    });

    it("writes nothing when the target source stops being owner-only during the model call", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      const sharing: SonnetFn = async (input) => {
        await setSourceOwnerOnly(storage.engine(), "private-people", false);
        return sonnet(input);
      };
      const r = await runPeopleSynthPhase(storage, { sonnetFn: sharing, env: ENV });
      expect(r.written).toBe(0);
      expect(r.errors.join(" ")).toContain("no longer owner-only");
      expect(await getPage(storage, "people/dana-fox")).toBeNull();
      expect((await listPeopleDecisions(storage.engine()))[0]?.status).toBe("approved");
    });

    it("fences the mail text as data and keeps the instructions in the system prompt", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      let seen = { system: "", user: "" };
      const capture: SonnetFn = async (input) => { seen = { system: input.system ?? "", user: input.user }; return sonnet(input); };
      await runPeopleSynthPhase(storage, { sonnetFn: capture, env: ENV });
      expect(seen.system).toContain("<data>");
      expect(seen.system).toContain("Return ONLY a JSON object");
      expect(seen.user).toContain("<data>");
      expect(seen.user).not.toContain("Return ONLY");
      expect(seen.user).toContain("supplier order");
    });

    it("makes no call once the day's spend reached its cap", async () => {
      await approvePeopleCandidates(storage.engine(), ["people/dana-fox"]);
      await logSpend(storage.engine(), { operation: "people", costUsd: 0.2, role: PEOPLE_SYNTH_ROLE, outcome: "ok" });
      const r = await runPeopleSynthPhase(storage, { sonnetFn: sonnet, env: ENV });
      expect(r.budgetExhausted).toBe(true);
      expect(calls).toBe(0);
    });
  });
});

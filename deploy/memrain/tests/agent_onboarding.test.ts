/**
 * Job proposals and the first-session suggestion: ranking on fixtures, the
 * offer binding an answer to the job as offered, declined jobs leaving the
 * list, the source scope, and the bounded, stoppable first-session section.
 * Value: protects=the owner's agent offers only jobs backed by open loops it may read, ranked by stated minutes,
 * and the first-session nudge stops after three sessions or on request; fails_when=a job counts another source's
 * loops, an accept binds to a changed job, a declined job returns, or the suggestion is delivered past its bound;
 * why_new=new ops; seam=none
 */
import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { storageEngines } from "./helpers/storage-engines.ts";
import { decideProposal, proposeJobs } from "../src/core/onboard/propose.ts";
import { firstSessionSection, firstSessionStatus, reserveFirstSession, stopFirstSession, FIRST_SESSION_MAX_SESSIONS } from "../src/core/onboard/first-session.ts";
import type { Engine } from "../src/core/engine/interface.ts";

setDefaultTimeout(60_000);

let seq = 0;
async function loop(e: Engine, source: string, type: string, slug: string | null = null) {
  seq++;
  if (slug) {
    await e.query(`INSERT INTO pages (slug, source_id, type, title, markdown_body, content_hash) VALUES ($1, $2, 'note', 't', 'b', $3) ON CONFLICT DO NOTHING`, [slug, source, `h${seq}`]);
  }
  await e.query(
    `INSERT INTO open_loops (source_id, dedup_key, loop_type, detector, kind, page_slug, summary, opened_at, last_activity_at)
     VALUES ($1, $2, $3, 'deterministic', 'mail', $4, 'secret subject text', now(), now())`,
    [source, `k${seq}`, type, slug],
  );
}

for (const { name, open } of storageEngines(process.env.MEMRAIN_TEST_POSTGRES_URL)) describe(`agent onboarding (${name})`, () => {
  it("ranks jobs by stated minutes, scopes by source, binds answers to the offer", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      await e.query(`INSERT INTO sources (id, kind, path_prefix) VALUES ('mail-a', 'mailbox', '/mail-a/'), ('mail-b', 'mailbox', '/mail-b/')`);
      for (let i = 0; i < 3; i++) await loop(e, "mail-a", "unanswered_inbound", `mail/t${i}`);
      await loop(e, "mail-a", "commitment_owed_by_me", "mail/p1");
      for (let i = 0; i < 6; i++) await loop(e, "mail-a", "unanswered_outbound");
      for (let i = 0; i < 9; i++) await loop(e, "mail-b", "decision_pending");

      const r = await proposeJobs(e, { sourceIds: ["mail-a"] });
      expect(r.jobs.map((j) => [j.signal, j.count, j.estimate.minutes])).toEqual([
        ["owe_reply", 3, 12],
        ["chase_replies", 6, 12],
        ["waiting_on_you", 1, 6],
      ]);
      expect(r.jobs[0]!.rank).toBe(1);
      expect(r.jobs[0]!.cites.map((c) => c.slug).sort()).toEqual(["mail/t0", "mail/t1", "mail/t2"]);
      // Counts only: no loop text leaves the brain in a job.
      expect(JSON.stringify(r)).not.toContain("secret subject");
      // The other source's nine decisions are not counted for this caller.
      expect((await proposeJobs(e, { sourceIds: ["mail-b"] })).jobs.map((j) => [j.signal, j.count])).toEqual([["waiting_on_you", 9]]);
      expect((await proposeJobs(e, { sourceIds: [] })).jobs).toEqual([]);

      const owe = r.jobs[0]!;
      await expect(decideProposal(e, { signal: "owe_reply", decision: "accepted", offer: "aaaaaaaaaaaa", by: "t", sourceIds: ["mail-a"] })).rejects.toThrow("changed");
      expect((await decideProposal(e, { signal: "owe_reply", decision: "accepted", offer: owe.offer, by: "t", sourceIds: ["mail-a"] })).verified).toBe(true);
      // A new loop changes the job, so the old offer no longer binds.
      await loop(e, "mail-a", "unanswered_inbound", "mail/t9");
      await expect(decideProposal(e, { signal: "owe_reply", decision: "accepted", offer: owe.offer, by: "t", sourceIds: ["mail-a"] })).rejects.toThrow("changed");
      expect((await decideProposal(e, { signal: "chase_replies", decision: "declined", by: "t", sourceIds: ["mail-a"] })).verified).toBe(true);
      const after = await proposeJobs(e, { sourceIds: ["mail-a"] });
      expect(after.declined).toEqual(["chase_replies"]);
      expect(after.jobs.find((j) => j.signal === "owe_reply")?.decision?.decision).toBe("accepted");
      expect(after.jobs.some((j) => j.signal === "chase_replies")).toBe(false);
    } finally {
      await db.close();
    }
  });

  it("delivers the first-session section at most three times to the owner, and stops on request", async () => {
    const db = await open();
    const e = db.storage.engine();
    try {
      expect((await firstSessionStatus(e, false)).reason).toBe("not_owner");
      expect(await reserveFirstSession(e, false, "member")).toBe(false);
      expect((await firstSessionStatus(e, true)).armed).toBe(true);
      const got = await Promise.all(Array.from({ length: FIRST_SESSION_MAX_SESSIONS + 2 }, () => reserveFirstSession(e, true, "owner")));
      expect(got.filter(Boolean).length).toBe(FIRST_SESSION_MAX_SESSIONS);
      expect((await firstSessionStatus(e, true)).reason).toBe("sessions_exhausted");
      const stop = await stopFirstSession(e, "owner");
      expect(stop.verified).toBe(true);
      expect((await firstSessionStatus(e, true)).reason).toBe("stopped");
      // An old brain is never armed.
      const later = new Date(Date.now() + 30 * 86_400_000);
      await e.query(`DELETE FROM agent_onboarding`);
      expect((await firstSessionStatus(e, true, later)).reason).toBe("not_new_install");
      expect(firstSessionSection({ sentence: "You owe a reply on 3 threads.", cites: [{ slug: "mail/t0" }] })).toContain("(see mail/t0)");
    } finally {
      await db.close();
    }
  });
});
